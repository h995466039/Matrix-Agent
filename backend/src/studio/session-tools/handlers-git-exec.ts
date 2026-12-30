import fs from 'node:fs'
import crossSpawn from 'cross-spawn'
import { redactRuntimeText } from '../../logs.js'
import { sanitizeChildProcessEnv, terminateProcessTree } from '../../process.js'
import { checkWorkspaceLocation, conversationProject } from '../conversation-worktree.js'
import {
  A,
  B,
  E,
  I,
  S,
  StudioToolError,
  capRedactedText,
  capText,
  defineTool,
  summarizeArgs,
  type StudioToolSpec,
  type ToolArgs,
  type ToolRuntime,
} from './executor.js'

function enc(value: string): string {
  return encodeURIComponent(value)
}

const MAX_DIFF_CHARS = 60_000
const MAX_GIT_FILES = 200
const MAX_CAPTURE_BYTES = 60_000

function shellTarget(rt: ToolRuntime, projectId: string, args: ToolArgs) {
  const worktreeId = typeof args.worktreeId === 'string' ? args.worktreeId.trim() : ''
  const approved = rt.context.approvedLocationId
  if (worktreeId && !approved) return { worktreeId, checkout: null }
  const checkout = conversationProject(rt.db, rt.conversationId, projectId)
  checkWorkspaceLocation(checkout, approved)
  if (worktreeId && worktreeId !== checkout.worktreeId) {
    throw new StudioToolError(409, 'VERSION_CONFLICT', '工作树与审批位置不一致，请重新核对。')
  }
  return { worktreeId: checkout.worktreeId, checkout }
}

function gitScopeQuery(rt: ToolRuntime, projectId: string, args: ToolArgs): Record<string, string> {
  const query: Record<string, string> = { projectId }
  if (typeof args.worktreeId === 'string' && args.worktreeId.trim()) {
    query.worktreeId = args.worktreeId.trim()
  }
  if (rt.context.spaceId) query.spaceId = rt.context.spaceId
  return query
}

function trimGitFiles(raw: unknown): { files: unknown[]; filesTruncated: boolean } {
  const files = Array.isArray(raw) ? raw : []
  return {
    files: files.slice(0, MAX_GIT_FILES),
    filesTruncated: files.length > MAX_GIT_FILES,
  }
}

function trimTerminalSnapshot(snapshot: Record<string, unknown>): Record<string, unknown> {
  return {
    terminalId: snapshot.terminalId,
    state: snapshot.state,
    seq: snapshot.seq,
    cursor: snapshot.cursor,
    nextCursor: snapshot.nextCursor,
    shell: snapshot.shell,
    backend: snapshot.backend,
    pty: snapshot.pty,
    projectId: snapshot.projectId,
    worktreeId: snapshot.worktreeId ?? null,
    cwdRelative: snapshot.cwdRelative ?? '',
    ...(snapshot.exitCode !== undefined ? { exitCode: snapshot.exitCode } : {}),
    ...(snapshot.exitReason !== undefined ? { exitReason: snapshot.exitReason } : {}),
  }
}

function trimTerminalAction(result: Record<string, unknown>): Record<string, unknown> {
  return {
    terminalId: result.terminalId,
    action: result.action,
    applied: Boolean(result.applied),
    state: result.state,
    seq: result.seq,
    cursor: result.cursor,
    nextCursor: result.nextCursor,
    ...(result.exitCode !== undefined ? { exitCode: result.exitCode } : {}),
    ...(result.signal !== undefined ? { signal: result.signal } : {}),
    ...(result.exitReason !== undefined ? { exitReason: result.exitReason } : {}),
    ...(result.closedAt !== undefined ? { closedAt: result.closedAt } : {}),
  }
}

interface BoundedCollector {
  push(chunk: Buffer): void
  text(): string
  isTruncated(): boolean
}

function createBoundedCollector(maxBytes: number): BoundedCollector {
  const chunks: Buffer[] = []
  let total = 0
  let truncated = false
  return {
    push(chunk: Buffer) {
      if (total >= maxBytes) {
        truncated = true
        return
      }
      const remaining = maxBytes - total
      if (chunk.length > remaining) {
        chunks.push(chunk.subarray(0, remaining))
        total += remaining
        truncated = true
      } else {
        chunks.push(chunk)
        total += chunk.length
      }
    },
    text() {
      return Buffer.concat(chunks).toString('utf8')
    },
    isTruncated() {
      return truncated
    },
  }
}

const SHELL_VALUES = ['powershell', 'pwsh', 'cmd', 'sh', 'bash'] as const
const TERMINAL_SHELL_VALUES = ['powershell', 'pwsh', 'cmd', 'bash', 'sh', 'zsh'] as const

export const gitExecTools: StudioToolSpec[] = [
  defineTool({
    name: 'git_status',
    title: '查看 Git 状态',
    description:
      '读取当前会话成员项目的真实 Git 状态（GET .../git/status）：当前分支、HEAD、索引摘要 indexDigest、是否干净以及变更文件列表。projectId 可选（仅一个成员项目时自动取）。非成员项目会被拒绝。',
    category: 'read',
    properties: {
      projectId: S('可选：会话成员项目 ID；仅一个成员项目时可省略。', { minLength: 1, maxLength: 128 }),
      worktreeId: S('可选：当前会话的工作树 ID，填写时必须与 git_status 中的 worktreeId 一致。', { minLength: 1, maxLength: 128 }),
    },
    required: [],
    summarize: (args) => `查看 Git 状态 ${summarizeArgs(args, ['projectId'], 80)}`.trim(),
    async handler(args, rt) {
      const projectId = rt.resolveProjectId(args.projectId)
      const data = await rt.request<Record<string, unknown>>(
        'GET',
        `/studio/conversations/${enc(rt.conversationId)}/git/status`,
        { query: gitScopeQuery(rt, projectId, args) },
      )
      const files = trimGitFiles(data.files)
      return {
        branch: data.branch,
        worktreeId: data.worktreeId,
        locationId: data.locationId,
        rootKind: data.rootKind,
        head: data.head,
        indexDigest: data.indexDigest,
        clean: data.clean,
        dirty: data.dirty,
        files: files.files,
        ...(files.filesTruncated ? { filesTruncated: true } : {}),
      }
    },
  }),

  defineTool({
    name: 'git_diff',
    title: '查看 Git 差异',
    description:
      '读取当前会话成员项目相对 HEAD 的真实 Git diff（GET .../git/diff），返回分支/HEAD/indexDigest、文件变更统计与补丁文本。projectId 可选（单成员自动取）；path 可选：只看工作区内某个相对路径。补丁超过 60000 字符会截断并标记 truncated，文件列表最多 200 项。',
    category: 'read',
    properties: {
      projectId: S('可选：会话成员项目 ID；仅一个成员项目时可省略。', { minLength: 1, maxLength: 128 }),
      worktreeId: S('可选：当前会话的工作树 ID，填写时必须与 git_status 中的 worktreeId 一致。', { minLength: 1, maxLength: 128 }),
      path: S('可选：限定相对路径（文件或目录）。', { minLength: 1, maxLength: 500 }),
    },
    required: [],
    summarize: (args) => `查看 Git diff ${summarizeArgs(args, ['projectId', 'path'], 100)}`.trim(),
    async handler(args, rt) {
      const projectId = rt.resolveProjectId(args.projectId)
      const query: Record<string, string> = gitScopeQuery(rt, projectId, args)
      if (typeof args.path === 'string' && args.path.trim()) query.path = args.path.trim()
      const data = await rt.request<Record<string, unknown>>(
        'GET',
        `/studio/conversations/${enc(rt.conversationId)}/git/diff`,
        { query },
      )
      const diff = capText(typeof data.diff === 'string' ? data.diff : '', MAX_DIFF_CHARS)
      const files = trimGitFiles(data.files)
      return {
        branch: data.branch,
        worktreeId: data.worktreeId,
        locationId: data.locationId,
        rootKind: data.rootKind,
        head: data.head,
        indexDigest: data.indexDigest,
        diff: diff.text,
        diffTruncated: diff.truncated,
        truncated: diff.truncated,
        files: files.files,
        ...(files.filesTruncated ? { filesTruncated: true } : {}),
      }
    },
  }),

  defineTool({
    name: 'git_history',
    title: '查看 Git 提交历史',
    description:
      '读取当前会话成员项目的真实 Git 提交历史（GET .../git/history）。projectId 可选（单成员自动取）；limit 可选（1–100，默认 20）。返回 branch、head、indexDigest 与 commits（hash/author/time/subject）。',
    category: 'read',
    properties: {
      projectId: S('可选：会话成员项目 ID；仅一个成员项目时可省略。', { minLength: 1, maxLength: 128 }),
      worktreeId: S('可选：当前会话的工作树 ID，填写时必须与 git_status 中的 worktreeId 一致。', { minLength: 1, maxLength: 128 }),
      limit: I('最多返回提交数（1–100，默认 20）。', { minimum: 1, maximum: 100, default: 20 }),
    },
    required: [],
    summarize: (args) => `查看 Git 历史 ${summarizeArgs(args, ['projectId', 'limit'], 80)}`.trim(),
    async handler(args, rt) {
      const projectId = rt.resolveProjectId(args.projectId)
      const query: Record<string, string | number> = gitScopeQuery(rt, projectId, args)
      query.limit = typeof args.limit === 'number' ? args.limit : 20
      const data = await rt.request<{
        branch?: string
        head?: string
        indexDigest?: string
        commits?: unknown[]
      }>('GET', `/studio/conversations/${enc(rt.conversationId)}/git/history`, { query })
      return {
        branch: data.branch,
        head: data.head,
        indexDigest: data.indexDigest,
        commits: Array.isArray(data.commits) ? data.commits.slice(0, 100) : [],
      }
    },
  }),

  defineTool({
    name: 'git_remote',
    title: '读取 Git 远程信息',
    description:
      '只读读取当前会话成员项目的 Git 远程配置摘要（GET .../git/remote）：远端主机/仓库路径（已脱敏，不含凭据）、当前分支、upstream、ahead/behind，不会访问网络或执行 fetch/push。projectId 可选（单成员自动取）。',
    category: 'read',
    properties: {
      projectId: S('可选：会话成员项目 ID；仅一个成员项目时可省略。', { minLength: 1, maxLength: 128 }),
      worktreeId: S('可选：当前会话的工作树 ID，填写时必须与 git_status 中的 worktreeId 一致。', { minLength: 1, maxLength: 128 }),
    },
    required: [],
    summarize: (args) => `读取 Git remote ${summarizeArgs(args, ['projectId'], 80)}`.trim(),
    async handler(args, rt) {
      const projectId = rt.resolveProjectId(args.projectId)
      return rt.request('GET', `/studio/conversations/${enc(rt.conversationId)}/git/remote`, {
        query: gitScopeQuery(rt, projectId, args),
      })
    },
  }),

  defineTool({
    name: 'git_action',
    title: '执行受控 Git 操作',
    description:
      '在当前会话成员项目执行后端白名单内的受控 Git 操作（POST .../git/actions）：action 仅支持 create_branch / stage / unstage / commit / switch_tree / switch_branch；不暴露任意 git 命令，也不支持 discard/reset 等破坏性操作。参数要求：create_branch/switch_branch 需要 branch；stage/unstage 需要 paths；commit 需要 message 且只能提交已暂存改动。expectedHead/indexDigest 可选：省略时执行器会先读取 git_status 自动填入；提供时若已过期后端返回 VERSION_CONFLICT。',
    category: 'edit',
    properties: {
      projectId: S('可选：会话成员项目 ID；仅一个成员项目时可省略。', { minLength: 1, maxLength: 128 }),
      worktreeId: S('可选：当前会话的工作树 ID，填写时必须与 git_status 中的 worktreeId 一致。', { minLength: 1, maxLength: 128 }),
      action: E(
        ['create_branch', 'stage', 'unstage', 'commit', 'switch_tree', 'switch_branch'],
        '受控 Git 动作。',
      ),
      expectedLocationId: S('可选：从 git_status 读取的 locationId，用于确认工作树和分支。', { minLength: 64, maxLength: 64 }),
      expectedHead: S('可选：期望的 HEAD 提交（省略时自动读取当前 HEAD）。', { minLength: 1, maxLength: 128 }),
      indexDigest: S('可选：期望的 Git 索引摘要（省略时自动读取当前 indexDigest）。', {
        minLength: 1,
        maxLength: 128,
      }),
      paths: A(S('相对路径。', { minLength: 1, maxLength: 500 }), 'stage/unstage 的文件相对路径列表（1–100 项）。', {
        minItems: 1,
        maxItems: 100,
      }),
      branch: S('分支名（create_branch / switch_branch / switch_tree 需要）。', { minLength: 1, maxLength: 120 }),
      message: S('提交信息（commit 必填，1–4000 字符）。', { minLength: 1, maxLength: 4000 }),
      patchHash: S('可选：补丁哈希（透传给后端 schema）。', { minLength: 1, maxLength: 128 }),
      hunkIds: A(S('hunk ID。', { minLength: 1, maxLength: 128 }), '可选：hunk ID 列表。', {
        minItems: 1,
        maxItems: 100,
      }),
    },
    required: ['action'],
    summarize: (args) =>
      `Git ${summarizeArgs(args, ['action', 'branch', 'paths', 'message'], 120)}`.trim(),
    async handler(args, rt) {
      const projectId = rt.resolveProjectId(args.projectId)
      const action = String(args.action)
      if ((action === 'create_branch' || action === 'switch_branch') && !(typeof args.branch === 'string' && args.branch.trim())) {
        throw new StudioToolError(400, 'TOOL_ARGUMENT_INVALID', `动作 ${action} 需要提供 branch。`)
      }
      if ((action === 'stage' || action === 'unstage') && !(Array.isArray(args.paths) && args.paths.length > 0)) {
        throw new StudioToolError(400, 'TOOL_ARGUMENT_INVALID', `动作 ${action} 需要提供 paths。`)
      }
      if (action === 'commit' && !(typeof args.message === 'string' && args.message.trim())) {
        throw new StudioToolError(400, 'TOOL_ARGUMENT_INVALID', '动作 commit 需要提供 message。')
      }
      let expectedLocationId = rt.expectedLocationId(args)
      let expectedHead = typeof args.expectedHead === 'string' ? args.expectedHead.trim() : undefined
      let indexDigest = typeof args.indexDigest === 'string' ? args.indexDigest.trim() : undefined
      if (!expectedHead || !indexDigest) {
        const status = await rt.request<{ head?: string; indexDigest?: string; locationId?: string }>(
          'GET',
          `/studio/conversations/${enc(rt.conversationId)}/git/status`,
          { query: gitScopeQuery(rt, projectId, args) },
        )
        expectedLocationId ??= status.locationId
        if (!expectedHead) expectedHead = typeof status.head === 'string' ? status.head : ''
        if (!indexDigest) indexDigest = typeof status.indexDigest === 'string' ? status.indexDigest : ''
      }
      if (!expectedHead) {
        throw new StudioToolError(409, 'ACTION_NOT_READY', '仓库尚无 HEAD 提交，无法执行该 Git 动作。')
      }
      if (!indexDigest) {
        throw new StudioToolError(502, 'TOOL_UNEXPECTED_RESPONSE', '无法读取当前 Git 索引摘要。')
      }
      const scope: Record<string, string> = { conversationId: rt.conversationId, projectId }
      if (typeof args.worktreeId === 'string' && args.worktreeId.trim()) scope.worktreeId = args.worktreeId.trim()
      if (rt.context.spaceId) scope.spaceId = rt.context.spaceId
      const body: Record<string, unknown> = { scope, action, expectedHead, indexDigest, expectedLocationId }
      if (Array.isArray(args.paths)) body.paths = args.paths
      if (typeof args.branch === 'string') body.branch = args.branch.trim()
      if (typeof args.message === 'string') body.message = args.message
      if (typeof args.patchHash === 'string') body.patchHash = args.patchHash
      if (Array.isArray(args.hunkIds)) body.hunkIds = args.hunkIds
      const data = await rt.request<Record<string, unknown>>(
        'POST',
        `/studio/conversations/${enc(rt.conversationId)}/git/actions`,
        { body },
      )
      return data
    },
  }),

  defineTool({
    name: 'git_worktree_create',
    title: '创建本地 Git 工作树',
    description:
      '为当前会话成员项目创建一个受控的本地 linked worktree（POST /studio/projects/:projectId/worktrees）。name 或 branch 至少提供一个（name 会派生 wt/<name> 分支），base 可选（默认 HEAD）；会同时创建新分支。工作树位于项目 worktree_root 白名单内，不覆盖已有分支/目录。conversationId 自动使用当前会话（用于成员校验）。',
    category: 'create',
    properties: {
      projectId: S('可选：会话成员项目 ID；仅一个成员项目时可省略。', { minLength: 1, maxLength: 128 }),
      name: S('可选：工作树名称（1–48 位字母/数字/._-，用于目录与分支名）。', { minLength: 1, maxLength: 48 }),
      branch: S('可选：新分支名（1–120 字符，安全 Git 分支名）。', { minLength: 1, maxLength: 120 }),
      base: S('可选：基础提交或引用（默认 HEAD）。', { minLength: 1, maxLength: 128 }),
    },
    required: [],
    summarize: (args) => `创建工作树 ${summarizeArgs(args, ['projectId', 'name', 'branch'], 100)}`.trim(),
    async handler(args, rt) {
      const projectId = rt.resolveProjectId(args.projectId)
      const body: Record<string, unknown> = { conversationId: rt.conversationId }
      if (rt.context.approvedLocationId) body.expectedLocationId = rt.context.approvedLocationId
      if (typeof args.name === 'string' && args.name.trim()) body.name = args.name.trim()
      if (typeof args.branch === 'string' && args.branch.trim()) body.branch = args.branch.trim()
      if (typeof args.base === 'string' && args.base.trim()) body.base = args.base.trim()
      if (!body.name && !body.branch) {
        throw new StudioToolError(400, 'TOOL_ARGUMENT_INVALID', '创建本地工作树需要提供 name 或 branch。')
      }
      const data = await rt.request<Record<string, unknown>>(
        'POST',
        `/studio/projects/${enc(projectId)}/worktrees`,
        { body },
      )
      return data
    },
  }),

  defineTool({
    name: 'git_worktree_delete',
    title: '删除本地 Git 工作树',
    description:
      '删除当前会话成员项目的一个受控 linked worktree（DELETE /studio/projects/:projectId/worktrees/:id）。必须提供 expectedHead（读取工作树列表获取真实 HEAD，防误删已变化的工作树）；执行器在审批通过后会自动填入 confirm:true。默认不强制：工作树有未提交改动时后端拒绝；只有模型显式传 force:true 才会强删并永久丢弃未提交改动。此操作有破坏性，需审批；不会删除分支。',
    category: 'destructive',
    properties: {
      projectId: S('可选：会话成员项目 ID；仅一个成员项目时可省略。', { minLength: 1, maxLength: 128 }),
      worktreeId: S('工作树 ID（来自 list_git_worktrees / git_worktree_create，例如 wt-xxxx 或 main）。', {
        minLength: 1,
        maxLength: 128,
      }),
      expectedHead: S('期望的工作树 HEAD 提交（必填，来自工作树列表）。', { minLength: 1, maxLength: 128 }),
      force: B('是否强制删除（默认 false）。true 会永久丢弃工作树中未提交的改动，仅在明确确认风险时使用。', {
        default: false,
      }),
    },
    required: ['worktreeId', 'expectedHead'],
    summarize: (args) =>
      `删除工作树 ${summarizeArgs(args, ['worktreeId', 'projectId'], 80)}${args.force === true ? '（强制，丢弃未提交改动）' : ''}`,
    async handler(args, rt) {
      const projectId = rt.resolveProjectId(args.projectId)
      const worktreeId = String(args.worktreeId).trim()
      const expectedHead = String(args.expectedHead).trim()
      if (!worktreeId) throw new StudioToolError(400, 'TOOL_ARGUMENT_INVALID', 'worktreeId 不能为空。')
      if (!expectedHead) throw new StudioToolError(400, 'TOOL_ARGUMENT_INVALID', 'expectedHead 不能为空。')
      // The approval gate has already approved/auto-approved this call; fill binding confirmation here.
      const body: Record<string, unknown> = {
        expectedHead,
        confirm: true,
        ...(args.force === true ? { force: true } : {}),
      }
      const data = await rt.request<Record<string, unknown>>(
        'DELETE',
        `/studio/projects/${enc(projectId)}/worktrees/${enc(worktreeId)}`,
        { body },
      )
      return data
    },
  }),

  defineTool({
    name: 'run_command',
    title: '在项目/工作树执行本地命令',
    description:
      '在当前会话的项目工作树中执行一次性 shell 命令，默认与文件编辑器、Git 使用同一位置。projectId 可选（单成员自动取）；worktreeId 可选（必须是通过工作树列表验证属于该项目的受控工作树，不能传任意 cwd/path）。command 必填；timeoutMs 默认 30000（1000–120000）；shell 可选：Windows 支持 powershell（默认）/pwsh/cmd，POSIX 支持 sh（默认）/bash。stdout/stderr 各最多截取 60000 字节并脱敏，超时会终止整个进程树。返回真实 exitCode/signal/timedOut/durationMs/stdout/stderr，不伪造成功。',
    category: 'execute',
    properties: {
      projectId: S('可选：会话成员项目 ID；仅一个成员项目时可省略。', { minLength: 1, maxLength: 128 }),
      worktreeId: S('可选：受控工作树 ID（来自 list_git_worktrees），省略时跟随会话工作树。', {
        minLength: 1,
        maxLength: 128,
      }),
      command: S('要执行的命令文本（1–16000 字符），按所选 shell 语法解释。', {
        minLength: 1,
        maxLength: 16_000,
      }),
      timeoutMs: I('超时时间毫秒（1000–120000，默认 30000）。', {
        minimum: 1_000,
        maximum: 120_000,
        default: 30_000,
      }),
      shell: E(SHELL_VALUES, '可选 shell：Windows 支持 powershell/pwsh/cmd，POSIX 支持 sh/bash；默认 Windows=powershell，POSIX=sh。'),
    },
    required: ['command'],
    summarize: (args) => `执行命令 ${summarizeArgs(args, ['worktreeId', 'command'], 140)}`,
    async handler(args, rt) {
      const projectId = rt.resolveProjectId(args.projectId)
      const project = rt.requireMemberProject(projectId)
      const command = String(args.command)
      const timeoutMs = typeof args.timeoutMs === 'number' ? args.timeoutMs : 30_000
      const shellArg = typeof args.shell === 'string' ? args.shell : process.platform === 'win32' ? 'powershell' : 'sh'
      let executable: string
      let spawnArgs: string[]
      let shellName: string
      if (process.platform === 'win32') {
        if (shellArg === 'powershell') {
          executable = 'powershell.exe'
          spawnArgs = ['-NoProfile', '-NonInteractive', '-Command', command]
          shellName = 'powershell'
        } else if (shellArg === 'pwsh') {
          executable = 'pwsh'
          spawnArgs = ['-NoProfile', '-NonInteractive', '-Command', command]
          shellName = 'pwsh'
        } else if (shellArg === 'cmd') {
          executable = 'cmd.exe'
          spawnArgs = ['/d', '/s', '/c', command]
          shellName = 'cmd'
        } else {
          throw new StudioToolError(400, 'TOOL_ARGUMENT_INVALID', `Windows 下 shell 仅支持 powershell/pwsh/cmd，收到 ${shellArg}。`)
        }
      } else {
        if (shellArg === 'sh') {
          executable = '/bin/sh'
          spawnArgs = ['-lc', command]
          shellName = 'sh'
        } else if (shellArg === 'bash') {
          executable = 'bash'
          spawnArgs = ['-lc', command]
          shellName = 'bash'
        } else {
          throw new StudioToolError(400, 'TOOL_ARGUMENT_INVALID', `当前平台 shell 仅支持 sh/bash，收到 ${shellArg}。`)
        }
      }

      const { worktreeId, checkout } = shellTarget(rt, projectId, args)
      let cwdRaw: string
      if (checkout) {
        cwdRaw = checkout.path
      } else {
        const list = await rt.request<{ items?: Array<Record<string, unknown>> }>(
          'GET',
          `/studio/projects/${enc(projectId)}/worktrees`,
          { query: { conversationId: rt.conversationId } },
        )
        const worktree = (list.items ?? []).find((item) => item.id === worktreeId)
        if (!worktree) {
          throw new StudioToolError(404, 'RESOURCE_NOT_FOUND', `工作树 ${worktreeId} 不属于项目 ${project.code}。`, {
            details: { projectId, worktreeId },
          })
        }
        if (worktree.exists === false || worktree.bare === true || worktree.prunable === true) {
          throw new StudioToolError(409, 'ACTION_NOT_READY', `工作树 ${worktreeId} 不存在或不可用。`, {
            details: { projectId, worktreeId },
          })
        }
        if (worktree.isMain !== true && worktree.managed !== true) {
          throw new StudioToolError(403, 'PATH_NOT_ALLOWED', `工作树 ${worktreeId} 不受项目 worktree_root 管理。`, {
            details: { projectId, worktreeId },
          })
        }
        cwdRaw = typeof worktree.path === 'string' ? worktree.path : ''
      }
      let cwd: string
      try {
        const stat = fs.statSync(cwdRaw)
        if (!stat.isDirectory()) throw new Error('not a directory')
        cwd = fs.realpathSync.native(cwdRaw)
      } catch {
        throw new StudioToolError(404, 'RESOURCE_NOT_FOUND', `项目 ${project.code} 的工作目录不存在或不可用。`, {
          details: { projectId, ...(worktreeId ? { worktreeId } : {}) },
        })
      }

      const startedAt = Date.now()
      const outcome = await new Promise<{
        exitCode: number | null
        signal: string | null
        timedOut: boolean
        durationMs: number
        stdout: string
        stderr: string
        stdoutTruncated: boolean
        stderrTruncated: boolean
      }>((resolve, reject) => {
        let child
        try {
          child = crossSpawn(executable, spawnArgs, {
            cwd,
            env: sanitizeChildProcessEnv(process.env),
            shell: false,
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
            detached: process.platform !== 'win32',
          })
        } catch (error) {
          reject(
            new StudioToolError(
              500,
              'TOOL_COMMAND_FAILED',
              `无法启动命令：${error instanceof Error ? error.message : String(error)}`,
              { details: { shell: shellName } },
            ),
          )
          return
        }
        const stdoutCollector = createBoundedCollector(MAX_CAPTURE_BYTES)
        const stderrCollector = createBoundedCollector(MAX_CAPTURE_BYTES)
        let settled = false
        let timedOut = false
        let timer: NodeJS.Timeout | undefined
        let fallbackTimer: NodeJS.Timeout | undefined
        const finish = (exitCode: number | null, signal: string | null) => {
          if (settled) return
          settled = true
          if (timer) clearTimeout(timer)
          if (fallbackTimer) clearTimeout(fallbackTimer)
          const stdout = redactRuntimeText(stdoutCollector.text(), rt.authToken)
          const stderr = redactRuntimeText(stderrCollector.text(), rt.authToken)
          resolve({
            exitCode,
            signal,
            timedOut,
            durationMs: Date.now() - startedAt,
            stdout,
            stderr,
            stdoutTruncated: stdoutCollector.isTruncated(),
            stderrTruncated: stderrCollector.isTruncated(),
          })
        }
        child.stdout?.on('data', (chunk: Buffer | string) => {
          stdoutCollector.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
        })
        child.stderr?.on('data', (chunk: Buffer | string) => {
          stderrCollector.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
        })
        child.once('error', (error) => {
          if (settled) return
          settled = true
          if (timer) clearTimeout(timer)
          if (fallbackTimer) clearTimeout(fallbackTimer)
          reject(
            new StudioToolError(
              500,
              'TOOL_COMMAND_FAILED',
              `无法启动命令 ${executable}：${redactRuntimeText(error.message, rt.authToken)}`,
              { details: { shell: shellName } },
            ),
          )
        })
        child.once('close', (code, signal) => {
          finish(typeof code === 'number' ? code : null, typeof signal === 'string' ? signal : null)
        })
        timer = setTimeout(() => {
          if (settled) return
          timedOut = true
          void terminateProcessTree(child.pid, {
            processGroup: process.platform !== 'win32',
            graceMs: 250,
          })
            .catch(() => undefined)
            .finally(() => {
              if (settled) return
              fallbackTimer = setTimeout(() => {
                if (settled) return
                try {
                  child.stdout?.destroy()
                  child.stderr?.destroy()
                } catch {
                  // Streams may already be closed.
                }
                finish(null, 'SIGKILL')
              }, 2_500)
              fallbackTimer.unref?.()
            })
        }, timeoutMs)
        timer.unref?.()
      })

      return {
        ...outcome,
        ok: outcome.exitCode === 0 && !outcome.timedOut,
      }
    },
  }),

  defineTool({
    name: 'terminal_open',
    title: '打开交互终端',
    description:
      '在当前会话成员项目或受控 worktree 中启动一个真实的交互式终端会话（POST .../terminals）。projectId 可选（单成员自动取）；worktreeId 可选（受控工作树）；shell 可选（powershell/pwsh/cmd/bash/sh/zsh，由后端按平台解析）；cols/rows 可选。initialCommand 可选：创建后立即通过终端 input 动作发送 initialCommand + 回车（\\r）。返回 terminalId、state、seq、shell、cursor 等，供 terminal_send / terminal_read / terminal_close 使用。',
    category: 'execute',
    properties: {
      projectId: S('可选：会话成员项目 ID；仅一个成员项目时可省略。', { minLength: 1, maxLength: 128 }),
      worktreeId: S('可选：受控工作树 ID。', { minLength: 1, maxLength: 128 }),
      shell: E(TERMINAL_SHELL_VALUES, '可选终端 shell（由后端按平台解析）。'),
      cols: I('终端列数（1–500，默认由后端决定）。', { minimum: 1, maximum: 500 }),
      rows: I('终端行数（1–200，默认由后端决定）。', { minimum: 1, maximum: 200 }),
      initialCommand: S('可选：创建后立即发送的初始命令（不含结尾回车，执行器会追加 \\r；最多 8000 字符）。', {
        minLength: 1,
        maxLength: 8_000,
      }),
    },
    required: [],
    summarize: (args) =>
      `打开终端 ${summarizeArgs(args, ['projectId', 'worktreeId', 'shell', 'initialCommand'], 120)}`.trim(),
    async handler(args, rt) {
      const projectId = rt.resolveProjectId(args.projectId)
      const body: Record<string, unknown> = { projectId }
      const { worktreeId, checkout } = shellTarget(rt, projectId, args)
      if (checkout) body.expectedLocationId = checkout.locationId
      else if (worktreeId === 'main') body.useProjectRoot = true
      else body.worktreeId = worktreeId
      if (typeof args.shell === 'string') body.shell = args.shell
      if (typeof args.cols === 'number') body.cols = args.cols
      if (typeof args.rows === 'number') body.rows = args.rows
      const snapshot = await rt.request<Record<string, unknown>>(
        'POST',
        `/studio/conversations/${enc(rt.conversationId)}/terminals`,
        { body },
      )
      const terminalId = String(snapshot.terminalId ?? '')
      const summary = trimTerminalSnapshot(snapshot)
      if (typeof args.initialCommand === 'string' && args.initialCommand.length > 0) {
        try {
          const action = await rt.request<Record<string, unknown>>(
            'POST',
            `/studio/conversations/${enc(rt.conversationId)}/terminals/${enc(terminalId)}/actions`,
            {
              body: {
                seq: Number(snapshot.seq ?? 0),
                action: 'input',
                data: `${args.initialCommand}\r`,
              },
            },
          )
          return {
            ...summary,
            state: action.state ?? summary.state,
            seq: action.seq ?? summary.seq,
            cursor: action.cursor ?? summary.cursor,
            nextCursor: action.nextCursor ?? summary.nextCursor,
            initialCommandSent: Boolean(action.applied),
          }
        } catch (error) {
          if (error instanceof StudioToolError) {
            throw new StudioToolError(
              error.statusCode,
              error.code,
              `终端 ${terminalId} 已创建，但发送初始命令失败：${error.rawMessage}`,
              {
                messageEn: error.messageEn,
                details: {
                  terminalId,
                  ...(error.details !== undefined ? { cause: error.details } : {}),
                },
              },
            )
          }
          throw error
        }
      }
      return summary
    },
  }),

  defineTool({
    name: 'terminal_send',
    title: '向终端发送输入',
    description:
      '向当前会话中已打开的终端发送原始输入（POST .../terminals/:tid/actions，action:"input"）。data 必填（最多 8192 字节），原样写入 shell 标准输入——要执行命令请自行在末尾包含换行/回车（例如 "dir\\r" 或 "ls\\n"）。seq 可选：省略时执行器先读取终端当前 seq；若提供过期 seq 后端返回 VERSION_CONFLICT。',
    category: 'execute',
    properties: {
      terminalId: S('终端 ID（来自 terminal_open）。', { minLength: 1, maxLength: 128 }),
      data: S('要发送给终端的原始文本（最多 8192 字符/字节）。', { minLength: 1, maxLength: 8192 }),
      seq: I('可选：终端动作序号；省略时自动读取当前 seq。', { minimum: 0 }),
    },
    required: ['terminalId', 'data'],
    summarize: (args) => `终端输入 ${summarizeArgs(args, ['terminalId', 'data'], 120)}`,
    async handler(args, rt) {
      const terminalId = String(args.terminalId).trim()
      let seq = typeof args.seq === 'number' ? args.seq : undefined
      if (seq === undefined) {
        const snapshot = await rt.request<Record<string, unknown>>(
          'GET',
          `/studio/conversations/${enc(rt.conversationId)}/terminals/${enc(terminalId)}`,
          { query: {} },
        )
        seq = Number(snapshot.seq ?? 0)
      }
      const result = await rt.request<Record<string, unknown>>(
        'POST',
        `/studio/conversations/${enc(rt.conversationId)}/terminals/${enc(terminalId)}/actions`,
        { body: { seq, action: 'input', data: String(args.data) } },
      )
      return trimTerminalAction(result)
    },
  }),

  defineTool({
    name: 'terminal_read',
    title: '读取终端输出',
    description:
      '读取当前会话中某个终端的真实状态与输出（GET .../terminals/:tid?after=）。after 可选：只读取该游标之后的输出（非负整数）。返回 state、seq、cursor/nextCursor、输出文本（超过 60000 字符截断并脱敏）、truncated、退出码等。可用 nextCursor 作为下一次 after。',
    category: 'read',
    properties: {
      terminalId: S('终端 ID（来自 terminal_open）。', { minLength: 1, maxLength: 128 }),
      after: I('可选：输出游标，只返回此序号之后的输出。', { minimum: 0 }),
    },
    required: ['terminalId'],
    summarize: (args) => `读取终端 ${summarizeArgs(args, ['terminalId', 'after'], 80)}`,
    async handler(args, rt) {
      const terminalId = String(args.terminalId).trim()
      const query: Record<string, number> = {}
      if (typeof args.after === 'number') query.after = args.after
      const snapshot = await rt.request<Record<string, unknown>>(
        'GET',
        `/studio/conversations/${enc(rt.conversationId)}/terminals/${enc(terminalId)}`,
        { query },
      )
      const output = capRedactedText(snapshot.output, 60_000, rt.authToken)
      return {
        terminalId: snapshot.terminalId,
        state: snapshot.state,
        seq: snapshot.seq,
        cursor: snapshot.cursor,
        nextCursor: snapshot.nextCursor,
        output: output.text,
        truncated: Boolean(snapshot.truncated) || output.truncated,
        reset: Boolean(snapshot.reset),
        shell: snapshot.shell,
        projectId: snapshot.projectId,
        worktreeId: snapshot.worktreeId ?? null,
        cwdRelative: snapshot.cwdRelative ?? '',
        ...(snapshot.exitCode !== undefined ? { exitCode: snapshot.exitCode } : {}),
        ...(snapshot.signal !== undefined ? { signal: snapshot.signal } : {}),
        ...(snapshot.exitReason !== undefined ? { exitReason: snapshot.exitReason } : {}),
      }
    },
  }),

  defineTool({
    name: 'terminal_close',
    title: '关闭终端',
    description:
      '关闭当前会话中的一个终端并终止其进程树（DELETE .../terminals/:tid?seq=）。seq 可选：提供时必须与当前动作序号一致，否则返回 VERSION_CONFLICT。属于可执行清理动作，不标记为破坏性。',
    category: 'execute',
    properties: {
      terminalId: S('终端 ID（来自 terminal_open）。', { minLength: 1, maxLength: 128 }),
      seq: I('可选：期望的终端动作序号。', { minimum: 0 }),
    },
    required: ['terminalId'],
    summarize: (args) => `关闭终端 ${summarizeArgs(args, ['terminalId'], 80)}`,
    async handler(args, rt) {
      const terminalId = String(args.terminalId).trim()
      const query: Record<string, number> = {}
      if (typeof args.seq === 'number') query.seq = args.seq
      const result = await rt.request<Record<string, unknown>>(
        'DELETE',
        `/studio/conversations/${enc(rt.conversationId)}/terminals/${enc(terminalId)}`,
        { query },
      )
      return trimTerminalAction(result)
    },
  }),
]
