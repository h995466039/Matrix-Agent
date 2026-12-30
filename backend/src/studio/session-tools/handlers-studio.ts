import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { redactRuntimeText } from '../../logs.js'
import { parseJson } from '../../util.js'
import { conversationCheckoutView } from '../conversation-worktree.js'
import {
  A,
  B,
  E,
  HARNESSES,
  I,
  O,
  S,
  StudioToolError,
  TARGET_KINDS,
  TREE_MODES,
  capText,
  defineTool,
  hasArg,
  nullable,
  sanitizeSummaryText,
  summarizeArgs,
  targetKeySchema,
  trimmedStringArg,
  type StudioToolSpec,
  type ToolArgs,
  type ToolRuntime,
} from './executor.js'

const LOCATION_ID = S('可选：工作树标识，使用读取文件或目录时返回的 workspace.locationId。', {
  pattern: '^[0-9a-f]{64}$',
})

function enc(value: string): string {
  return encodeURIComponent(value)
}

export function summarizeWorkspace(workspace: unknown): Record<string, unknown> | undefined {
  if (!workspace || typeof workspace !== 'object') return undefined
  const raw = workspace as Record<string, unknown>
  return {
    projectId: raw.projectId,
    projectCode: raw.projectCode,
    projectName: raw.projectName,
    branch: raw.branch,
    rootKind: raw.rootKind,
    worktreeId: raw.worktreeId,
    locationId: raw.locationId,
    rootLabel: raw.rootLabel,
  }
}

function trimProject(input: unknown): Record<string, unknown> | undefined {
  if (!input || typeof input !== 'object') return undefined
  const project = input as Record<string, unknown>
  return {
    id: project.id,
    code: project.code,
    name: project.name,
    ...(typeof project.nameEn === 'string' && project.nameEn ? { nameEn: project.nameEn } : {}),
    path: project.path,
    branch: project.branch,
    allowedHarnesses: Array.isArray(project.allowedHarnesses) ? project.allowedHarnesses : [],
    ...(typeof project.agentId === 'string' && project.agentId ? { agentId: project.agentId } : {}),
    ...(typeof project.worktreeRoot === 'string' && project.worktreeRoot
      ? { worktreeRoot: project.worktreeRoot }
      : {}),
    autoCrossReview: Boolean(project.autoCrossReview),
    ...(typeof project.policy === 'string' ? { policy: project.policy } : {}),
    ...(typeof project.policyEn === 'string' ? { policyEn: project.policyEn } : {}),
    ...(typeof project.writerLock === 'string' && project.writerLock ? { writerLock: project.writerLock } : {}),
  }
}

function trimTarget(input: unknown): Record<string, unknown> | undefined {
  if (!input || typeof input !== 'object') return undefined
  const target = input as Record<string, unknown>
  const availability = target.availability as Record<string, unknown> | undefined
  const models = Array.isArray(target.models) ? target.models : []
  return {
    kind: target.kind,
    id: target.id,
    version: target.version,
    name: target.name,
    ...(typeof target.harness === 'string' && target.harness ? { harness: target.harness } : {}),
    routes: Array.isArray(target.routes) ? target.routes : [],
    ...(typeof target.permission === 'string' && target.permission ? { permission: target.permission } : {}),
    ...(typeof target.defaultModelId === 'string' && target.defaultModelId
      ? { defaultModelId: target.defaultModelId }
      : {}),
    ...(availability
      ? {
          availability: {
            state: availability.state,
            reason: availability.reason ?? null,
          },
        }
      : {}),
    ...(models.length > 0
      ? {
          models: models.slice(0, 20).map((entry) => {
            const model = entry as Record<string, unknown>
            return {
              id: model.id,
              name: model.name,
              version: model.version,
              ...(Array.isArray(model.routes) ? { routes: model.routes } : {}),
            }
          }),
        }
      : {}),
  }
}

function trimWorkflowSummary(input: unknown): Record<string, unknown> {
  const item = (input ?? {}) as Record<string, unknown>
  const steps = Array.isArray(item.steps) ? item.steps : []
  return {
    id: item.id,
    name: item.name,
    version: item.version,
    state: item.state,
    owner: item.owner ?? null,
    spaceId: item.spaceId ?? null,
    projectIds: Array.isArray(item.projectIds) ? item.projectIds : [],
    goal: item.goal ?? null,
    stepCount: steps.length,
    steps: steps.slice(0, 100).map((entry) => {
      const step = (entry ?? {}) as Record<string, unknown>
      return {
        id: step.id,
        title: step.title,
        projectId: step.projectId,
        owner: step.owner,
        dependsOn: Array.isArray(step.dependsOn) ? step.dependsOn : [],
        ...(step.gate !== undefined ? { gate: step.gate } : {}),
      }
    }),
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  }
}

function trimAutomationSummary(input: unknown): Record<string, unknown> {
  const item = (input ?? {}) as Record<string, unknown>
  const instruction = typeof item.instruction === 'string' ? capText(item.instruction, 400) : { text: '', truncated: false }
  return {
    id: item.id,
    name: item.name,
    enabled: Boolean(item.enabled),
    schedule: item.schedule,
    at: item.at,
    weekday: item.weekday ?? null,
    timeZone: item.timeZone,
    owner: item.owner ?? null,
    spaceId: item.spaceId ?? null,
    projectIds: Array.isArray(item.projectIds) ? item.projectIds : [],
    instruction: instruction.text,
    ...(instruction.truncated ? { instructionTruncated: true } : {}),
    version: item.version,
    nextRunAt: item.nextRunAt ?? null,
    lastRunAt: item.lastRunAt ?? null,
  }
}

function summarizeMemberList(input: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(input)) return []
  return input.map((entry) => {
    const member = (entry ?? {}) as Record<string, unknown>
    return {
      projectId: member.projectId,
      projectCode: member.projectCode,
      projectName: member.projectName,
      state: member.state,
    }
  })
}

function summarizeReceipt(input: unknown): Record<string, unknown> | null {
  if (!input || typeof input !== 'object') return null
  const receipt = input as Record<string, unknown>
  return {
    route: receipt.route,
    conversationId: receipt.conversationId,
    conversationRevision: receipt.conversationRevision,
    clientId: receipt.clientId,
    turnId: receipt.turnId,
    userItemId: receipt.userItemId,
    userSeq: receipt.userSeq,
    ...(typeof receipt.generationId === 'string' ? { generationId: receipt.generationId } : {}),
    ...(typeof receipt.inputId === 'string' ? { inputId: receipt.inputId } : {}),
    state: receipt.state,
    ...(receipt.recipient !== undefined ? { recipient: receipt.recipient } : {}),
    ...(receipt.effectiveTiming !== undefined ? { effectiveTiming: receipt.effectiveTiming } : {}),
    target: receipt.target,
    projectIds: receipt.projectIds,
    ...(receipt.harness !== undefined ? { harness: receipt.harness } : {}),
    modelId: receipt.modelId ?? null,
    ...(receipt.reasoningEffort !== undefined ? { reasoningEffort: receipt.reasoningEffort } : {}),
    intent: receipt.intent,
    acceptedAt: receipt.acceptedAt,
  }
}

const MAX_READ_FILE_CHARS = 60_000
const MAX_TREE_ENTRIES_RETURNED = 200

interface SpaceMemberInput {
  projectId: string
  target: { kind: string; id: string; version: number }
  treeMode: 'base' | 'space'
}

const spaceMemberSchema = O(
  '空间成员：项目 + 该项目的 Agent/引擎目标 + 树模式（默认 base；当前后端仅支持 base，显式 space 会被后端拒绝）。',
  {
    projectId: S('项目 ID。', { minLength: 1, maxLength: 128 }),
    target: targetKeySchema('成员目标：仅允许已启用且开放 task 路线的 agent 或 engine。'),
    treeMode: E(TREE_MODES, '树模式，默认 base（当前仅 base 受支持）。'),
  },
  ['projectId', 'target'],
)

function normalizeSpaceMembers(raw: unknown): SpaceMemberInput[] {
  if (!Array.isArray(raw)) return []
  return raw.map((entry) => {
    const member = entry as Record<string, unknown>
    const target = member.target as Record<string, unknown>
    return {
      projectId: String(member.projectId).trim(),
      target: {
        kind: String(target.kind),
        id: String(target.id).trim(),
        version: Number(target.version),
      },
      treeMode: member.treeMode === 'space' ? 'space' : 'base',
    }
  })
}

function uniqueProjectIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  for (const entry of raw) {
    const id = String(entry).trim()
    if (id) seen.add(id)
  }
  return [...seen]
}

function sameProjectSet(left: string[], right: string[]): boolean {
  const a = [...new Set(left)].sort()
  const b = [...new Set(right)].sort()
  return a.length === b.length && a.every((value, index) => value === b[index])
}

interface ProjectForSpaceRow {
  id: string
  code: string
  allowed_harnesses_json: string | null
  default_agent_id: string | null
}

interface CatalogTargetLike {
  kind: string
  id: string
  version: number
  name?: string
  routes?: unknown
  harness?: unknown
}

function targetSupportsTask(target: CatalogTargetLike): boolean {
  const routes = Array.isArray(target.routes)
    ? target.routes.filter((entry): entry is string => typeof entry === 'string')
    : []
  return routes.length === 0 || routes.includes('task')
}

function resolveSpaceMemberTarget(
  rt: ToolRuntime,
  project: ProjectForSpaceRow,
  targets: CatalogTargetLike[],
): { kind: string; id: string; version: number } {
  const allowedHarnesses = parseJson<string[]>(project.allowed_harnesses_json, []).filter(
    (entry): entry is string => typeof entry === 'string',
  )
  const candidates = targets.filter(
    (target) => (target.kind === 'agent' || target.kind === 'engine') && targetSupportsTask(target),
  )
  const agentEnabled = (id: string): boolean => {
    const row = rt.db.prepare('SELECT enabled FROM custom_agents WHERE id = ?').get(id) as
      | { enabled: number | bigint }
      | undefined
    return !row || Number(row.enabled) === 1
  }
  const toKey = (target: CatalogTargetLike) => ({
    kind: target.kind,
    id: target.id,
    version: Number(target.version),
  })
  if (project.default_agent_id) {
    const preferred = candidates.find(
      (target) =>
        target.kind === 'agent' &&
        target.id === project.default_agent_id &&
        agentEnabled(target.id),
    )
    if (preferred) return toKey(preferred)
  }
  for (const kind of ['agent', 'engine'] as const) {
    for (const target of candidates) {
      if (target.kind !== kind) continue
      if (kind === 'agent') {
        if (project.default_agent_id && project.default_agent_id !== target.id) continue
        if (!agentEnabled(target.id)) continue
        return toKey(target)
      }
      const harness = typeof target.harness === 'string' ? target.harness.trim() : ''
      if (!harness) continue
      if (allowedHarnesses.length > 0 && !allowedHarnesses.includes(harness)) continue
      return toKey(target)
    }
  }
  throw new StudioToolError(
    422,
    'TARGET_SCOPE_MISMATCH',
    `项目 ${project.code || project.id} 没有可用的任务型 Agent/引擎目标，无法自动解析空间成员；请显式提供 members。`,
    {
      messageEn: `Project ${project.code || project.id} has no enabled task-capable agent/engine target for automatic space membership; provide members explicitly.`,
      details: { projectId: project.id, allowedHarnesses },
    },
  )
}

export const studioTools: StudioToolSpec[] = [
  defineTool({
    name: 'get_overview',
    title: '获取工作台概览',
    description:
      '只读获取当前会话的工作台概览：会话标题/状态/绑定空间、成员项目、可发现的全部项目、协作空间、可用目标（含版本/能力/可用性）、Workflow 与 Automation 摘要。仅在用户明确要求了解工作台、可用能力、项目或目标状态，或任务确实需要探索当前 Studio 状态时调用；简短问候、寒暄或测试消息（如“1”“你好”）不要调用此工具。',
    category: 'read',
    properties: {},
    required: [],
    summarize: () => '查看当前会话工作台概览',
    async handler(_args, rt) {
      const conversation = rt.db
        .prepare(
          `SELECT id, title, state, revision, kind, space_id, active_mission_id, updated_at
           FROM work_conversations WHERE id = ?`,
        )
        .get(rt.conversationId) as
        | {
            id: string
            title: string
            state: string
            revision: number | bigint
            kind: string
            space_id: string | null
            active_mission_id: string | null
            updated_at: string
          }
        | undefined
      if (!conversation) {
        throw new StudioToolError(404, 'RESOURCE_NOT_FOUND', `会话 ${rt.conversationId} 不存在。`, {
          details: { conversationId: rt.conversationId },
        })
      }
      const memberRows = rt.memberProjects().map((project) => ({
        id: project.projectId,
        ...conversationCheckoutView(rt.db, rt.conversationId, project.projectId),
        code: project.code,
        name: project.name,
      }))
      let boundSpace: Record<string, unknown> | null = null
      try {
        const bound = rt.db
          .prepare(
            `SELECT s.id, s.name, s.version, s.exchange_dir, s.archived_at,
                    (SELECT COUNT(*) FROM studio_space_members sm WHERE sm.space_id = s.id) AS member_count
             FROM studio_conversation_spaces b
             JOIN studio_spaces s ON s.id = b.space_id
             WHERE b.conversation_id = ?`,
          )
          .get(rt.conversationId) as
          | {
              id: string
              name: string
              version: number | bigint
              exchange_dir: string
              archived_at: string | null
              member_count: number | bigint
            }
          | undefined
        if (bound) {
          boundSpace = {
            id: bound.id,
            name: bound.name,
            version: Number(bound.version),
            exchangeDir: bound.exchange_dir,
            archivedAt: bound.archived_at ?? null,
            memberCount: Number(bound.member_count),
          }
        } else if (conversation.space_id) {
          const row = rt.db
            .prepare(
              `SELECT id, name, version, exchange_dir, archived_at
               FROM studio_spaces WHERE id = ?`,
            )
            .get(conversation.space_id) as
            | {
                id: string
                name: string
                version: number | bigint
                exchange_dir: string
                archived_at: string | null
              }
              | undefined
          if (row) {
            boundSpace = {
              id: row.id,
              name: row.name,
              version: Number(row.version),
              exchangeDir: row.exchange_dir,
              archivedAt: row.archived_at ?? null,
            }
          }
        }
      } catch {
        boundSpace = null
      }

      const [projectsData, spacesData, targetsData, workflowsData, automationsData] = await Promise.all([
        rt.request<{ items: unknown[] }>('GET', '/projects'),
        rt.request<{ items: unknown[]; nextCursor: null }>('GET', '/studio/spaces'),
        rt.request<{ items: unknown[]; nextCursor: string | null; catalogRevision: number }>('GET', '/studio/targets', {
          query: { conversationId: rt.conversationId, limit: 100 },
        }),
        rt.request<{ items: unknown[]; nextCursor: string | null }>('GET', '/studio/workflows', {
          query: { limit: 50 },
        }),
        rt.request<{ items: unknown[]; nextCursor: string | null }>('GET', '/studio/automations', {
          query: { limit: 50 },
        }),
      ])

      return {
        conversation: {
          id: conversation.id,
          cid: conversation.id,
          title: conversation.title,
          state: conversation.state,
          revision: Number(conversation.revision),
          kind: conversation.kind,
          spaceId: conversation.space_id ?? null,
          updatedAt: conversation.updated_at,
        },
        members: memberRows,
        space: boundSpace,
        projects: (projectsData.items ?? []).map(trimProject).filter(Boolean),
        spaces: (spacesData.items ?? []).map((entry) => {
          const space = (entry ?? {}) as Record<string, unknown>
          const members = Array.isArray(space.members) ? space.members : []
          return {
            id: space.id,
            name: space.name,
            version: space.version,
            exchangeDir: space.exchangeDir,
            archivedAt: space.archivedAt ?? null,
            memberCount: members.length,
            projectIds: members
              .map((member) => (member as Record<string, unknown>).projectId)
              .filter((value): value is string => typeof value === 'string'),
          }
        }),
        targets: (targetsData.items ?? []).map(trimTarget).filter(Boolean),
        workflows: {
          items: (workflowsData.items ?? []).map(trimWorkflowSummary),
          nextCursor: workflowsData.nextCursor ?? null,
        },
        automations: {
          items: (automationsData.items ?? []).map(trimAutomationSummary),
          nextCursor: automationsData.nextCursor ?? null,
        },
      }
    },
  }),

  defineTool({
    name: 'search',
    title: '全局搜索',
    description:
      '只读调用 Studio 全局搜索（会话、项目、目标、技能、定时任务、工作流、运行、空间等公开元数据）。q 必填，limit 默认 10（1–20）。结果已由后端脱敏并限制条数。',
    category: 'read',
    properties: {
      q: S('搜索关键词（1–100 字符）。', { minLength: 1, maxLength: 100 }),
      limit: I('每个分组最多返回条数，默认 10。', { minimum: 1, maximum: 20, default: 10 }),
    },
    required: ['q'],
    summarize: (args) => `搜索「${summarizeArgs(args, ['q'], 80)}」`,
    async handler(args, rt) {
      const q = trimmedStringArg(args, 'q')
      if (!q) throw new StudioToolError(400, 'TOOL_ARGUMENT_INVALID', 'q 不能为空。')
      const limit = typeof args.limit === 'number' ? args.limit : 10
      return rt.request('GET', '/studio/search', { query: { q, limit } })
    },
  }),

  defineTool({
    name: 'list_projects',
    title: '列出已注册项目',
    description:
      '只读列出所有已注册本地 Git 项目（id、code、name、path、branch、allowedHarnesses、默认 agent、worktreeRoot 等）。项目路径必须是已存在且经过后端校验的 Git 仓库。',
    category: 'read',
    properties: {},
    required: [],
    summarize: () => '列出已注册项目',
    async handler(_args, rt) {
      const data = await rt.request<{ items: unknown[] }>('GET', '/projects')
      return { items: (data.items ?? []).map(trimProject).filter(Boolean) }
    },
  }),

  defineTool({
    name: 'list_targets',
    title: '列出可用目标',
    description:
      '只读列出当前会话可用的 Studio 目标（模型/引擎/Agent/Bot/Team），包含 kind、id、version、name、harness、routes、permission、可用性及模型摘要。默认最多 100 条。',
    category: 'read',
    properties: {
      kind: E(TARGET_KINDS, '可选：按目标类型过滤。'),
      q: S('可选：按名称/ID/简介过滤（最多 100 字符）。', { minLength: 1, maxLength: 100 }),
      limit: I('最多返回目标数（1–100），默认 100。', { minimum: 1, maximum: 100, default: 100 }),
    },
    required: [],
    summarize: (args) => `列出目标 ${summarizeArgs(args, ['kind', 'q', 'limit'])}`.trim(),
    async handler(args, rt) {
      const query: Record<string, string | number | undefined> = {
        conversationId: rt.conversationId,
        limit: typeof args.limit === 'number' ? args.limit : 100,
      }
      if (typeof args.kind === 'string') query.kind = args.kind
      if (typeof args.q === 'string' && args.q.trim()) query.q = args.q.trim()
      const data = await rt.request<{
        catalogRevision: number
        items: unknown[]
        nextCursor: string | null
      }>('GET', '/studio/targets', { query })
      return {
        catalogRevision: data.catalogRevision,
        items: (data.items ?? []).map(trimTarget).filter(Boolean),
        nextCursor: data.nextCursor ?? null,
      }
    },
  }),

  defineTool({
    name: 'list_spaces',
    title: '列出协作空间',
    description: '只读列出所有未归档的协作空间及其成员（项目、目标、treeMode）与交换目录信息。',
    category: 'read',
    properties: {},
    required: [],
    summarize: () => '列出协作空间',
    async handler(_args, rt) {
      return rt.request('GET', '/studio/spaces')
    },
  }),

  defineTool({
    name: 'get_space',
    title: '读取协作空间详情',
    description: '只读获取指定协作空间的定义：name、version、exchangeDir/exchangeParentDir、members（projectId、target、treeMode）。',
    category: 'read',
    properties: {
      spaceId: S('协作空间 ID。', { minLength: 1, maxLength: 128 }),
    },
    required: ['spaceId'],
    summarize: (args) => `读取空间 ${summarizeArgs(args, ['spaceId'], 80)}`,
    async handler(args, rt) {
      const spaceId = trimmedStringArg(args, 'spaceId')
      if (!spaceId) throw new StudioToolError(400, 'TOOL_ARGUMENT_INVALID', 'spaceId 不能为空。')
      const item = await rt.getSpaceItem(spaceId)
      return { space: item, id: item.id, name: item.name, version: item.version, exchangeDir: item.exchangeDir }
    },
  }),

  defineTool({
    name: 'list_workflows',
    title: '列出工作流定义',
    description:
      '只读列出已注册的 Workflow 定义摘要（id、name、version、state、owner、spaceId、projectIds、goal、步骤摘要）。支持 limit（1–100）与 cursor（数字字符串分页游标）。',
    category: 'read',
    properties: {
      limit: I('每页数量（1–100）。', { minimum: 1, maximum: 100 }),
      cursor: S('分页游标（上一页返回的 nextCursor，纯数字字符串）。', { minLength: 1, maxLength: 20, pattern: '^\\d+$' }),
    },
    required: [],
    summarize: (args) => `列出工作流 ${summarizeArgs(args, ['limit', 'cursor'], 60)}`.trim(),
    async handler(args, rt) {
      const query: Record<string, string | number | undefined> = {}
      if (typeof args.limit === 'number') query.limit = args.limit
      if (typeof args.cursor === 'string') query.cursor = args.cursor
      const data = await rt.request<{ items: unknown[]; nextCursor: string | null }>('GET', '/studio/workflows', {
        query,
      })
      return {
        items: (data.items ?? []).map(trimWorkflowSummary),
        nextCursor: data.nextCursor ?? null,
      }
    },
  }),

  defineTool({
    name: 'list_automations',
    title: '列出定时任务',
    description:
      '只读列出已注册的 Automation 定时任务（id、name、enabled、schedule、at、timeZone、owner、projectIds、instruction 摘要、version、nextRunAt 等）。支持 limit（1–100）与 cursor。',
    category: 'read',
    properties: {
      limit: I('每页数量（1–100）。', { minimum: 1, maximum: 100 }),
      cursor: S('分页游标（上一页返回的 nextCursor，纯数字字符串）。', { minLength: 1, maxLength: 20, pattern: '^\\d+$' }),
    },
    required: [],
    summarize: (args) => `列出定时任务 ${summarizeArgs(args, ['limit', 'cursor'], 60)}`.trim(),
    async handler(args, rt) {
      const query: Record<string, string | number | undefined> = {}
      if (typeof args.limit === 'number') query.limit = args.limit
      if (typeof args.cursor === 'string') query.cursor = args.cursor
      const data = await rt.request<{ items: unknown[]; nextCursor: string | null }>('GET', '/studio/automations', {
        query,
      })
      return {
        items: (data.items ?? []).map(trimAutomationSummary),
        nextCursor: data.nextCursor ?? null,
      }
    },
  }),

  defineTool({
    name: 'list_git_worktrees',
    title: '列出项目 Git 工作树',
    description:
      '只读列出当前会话成员项目的本地 Git 工作树（含主工作区 main 与受控 linked worktrees），返回 id、path、branch、head、是否干净、是否可删除等真实状态。projectId 可选：仅当会话只有一个成员项目时自动取。不会返回未授权项目的工作树。',
    category: 'read',
    properties: {
      projectId: S('可选：会话成员项目 ID；仅有一个成员项目时可省略。', { minLength: 1, maxLength: 128 }),
    },
    required: [],
    summarize: (args) => `列出工作树 ${summarizeArgs(args, ['projectId'], 80)}`.trim(),
    async handler(args, rt) {
      const projectId = rt.resolveProjectId(args.projectId)
      const data = await rt.request<Record<string, unknown>>(
        'GET',
        `/studio/projects/${enc(projectId)}/worktrees`,
        { query: { conversationId: rt.conversationId } },
      )
      return data
    },
  }),

  defineTool({
    name: 'create_project',
    title: '注册本地 Git 项目',
    description:
      '在 Matrix Relay 注册一个已存在的本地 Git 仓库项目（POST /projects）。path 必须已存在且是真实 Git 仓库（后端校验，不会替你创建目录）。allowedHarnesses 默认 ["PI","DSH","OPENCODE"]。创建后默认（attachToConversation !== false）自动把新项目关联到当前会话；即使关联失败项目也已创建，返回 attached:false 与 warning。',
    category: 'create',
    properties: {
      code: S('项目唯一代码（2–32 位大写字母/数字/下划线/连字符，后端转大写校验）。', {
        minLength: 2,
        maxLength: 32,
      }),
      name: S('可选：项目显示名称。', { minLength: 1, maxLength: 200 }),
      nameEn: S('可选：英文名称。', { minLength: 1, maxLength: 200 }),
      path: S('已存在的绝对路径，必须是 Git 仓库根目录。', { minLength: 1, maxLength: 2000 }),
      allowedHarnesses: A(E(HARNESSES, '允许的引擎。'), '允许的 Harness 列表，默认 ["PI","DSH","OPENCODE"]。', {
        minItems: 1,
        maxItems: 3,
      }),
      worktreeRoot: S('可选：允许创建 linked worktree 的绝对根目录（后端白名单校验）。', {
        minLength: 1,
        maxLength: 2000,
      }),
      autoCrossReview: B('可选：是否自动交叉评审。'),
      policy: S('可选：项目策略说明。', { maxLength: 4000 }),
      policyEn: S('可选：英文策略说明。', { maxLength: 4000 }),
      attachToConversation: B('是否自动关联到当前会话，默认 true。设为 false 时仅注册项目。', {
        default: true,
      }),
    },
    required: ['code', 'path'],
    summarize: (args) =>
      `注册项目 ${summarizeArgs(args, ['code', 'path'], 120)}`,
    async handler(args, rt) {
      const payload: Record<string, unknown> = {
        code: String(args.code),
        path: String(args.path),
        allowedHarnesses:
          Array.isArray(args.allowedHarnesses) && args.allowedHarnesses.length > 0
            ? args.allowedHarnesses
            : ['PI', 'DSH', 'OPENCODE'],
      }
      if (typeof args.name === 'string') payload.name = args.name
      if (typeof args.nameEn === 'string') payload.nameEn = args.nameEn
      if (typeof args.worktreeRoot === 'string') payload.worktreeRoot = args.worktreeRoot
      if (typeof args.autoCrossReview === 'boolean') payload.autoCrossReview = args.autoCrossReview
      if (typeof args.policy === 'string') payload.policy = args.policy
      if (typeof args.policyEn === 'string') payload.policyEn = args.policyEn
      const data = await rt.request<{ project: Record<string, unknown> }>('POST', '/projects', { body: payload })
      const project = data.project
      const projectId = typeof project?.id === 'string' ? project.id : ''
      let attached = false
      let addedProjectIds: string[] | undefined
      let conversationRevision: number | undefined
      let warning: string | undefined
      let attachError: { code: string; message: string } | undefined
      const shouldAttach = args.attachToConversation !== false
      if (shouldAttach && projectId) {
        const conversationExists = Boolean(
          rt.db.prepare('SELECT 1 AS ok FROM studio_conversations WHERE cid = ?').get(rt.conversationId),
        )
        if (!conversationExists) {
          warning = `当前会话 ${rt.conversationId} 不存在或不是 Studio 会话，未自动关联新项目。`
        } else {
          try {
            const revision = await rt.getConversationRevision(rt.conversationId)
            const attach = await rt.request<{
              conversation?: { revision?: number }
              addedProjectIds?: string[]
            }>('POST', `/studio/conversations/${enc(rt.conversationId)}/projects`, {
              body: {
                expectedConversationRevision: revision,
                projectIds: [projectId],
                purpose: 'AI 创建并关联项目',
              },
            })
            attached = true
            addedProjectIds = Array.isArray(attach.addedProjectIds) ? attach.addedProjectIds : []
            if (typeof attach.conversation?.revision === 'number') {
              conversationRevision = attach.conversation.revision
            }
          } catch (error) {
            if (error instanceof StudioToolError) {
              const safeMessage = redactRuntimeText(error.message, rt.authToken)
              warning = `项目已注册，但自动关联到当前会话失败：${safeMessage}`
              attachError = { code: error.code, message: safeMessage }
            } else {
              const message = redactRuntimeText(
                error instanceof Error ? error.message : String(error),
                rt.authToken,
              )
              warning = `项目已注册，但自动关联到当前会话失败：${message}`
              attachError = { code: 'ATTACH_FAILED', message }
            }
          }
        }
      }
      return {
        project: trimProject(project) ?? project,
        attached,
        ...(addedProjectIds !== undefined ? { addedProjectIds } : {}),
        ...(conversationRevision !== undefined ? { conversationRevision } : {}),
        ...(warning ? { warning } : {}),
        ...(attachError ? { attachError } : {}),
      }
    },
  }),

  defineTool({
    name: 'update_project',
    title: '更新项目配置',
    description:
      '更新任意已注册项目的可编辑元数据（PATCH /projects/:id）：allowedHarnesses、autoCrossReview、worktreeRoot、policy、policyEn、agentId。需要审批门保护；至少提供一个要修改的字段。',
    category: 'edit',
    properties: {
      projectId: S('项目 ID。', { minLength: 1, maxLength: 128 }),
      allowedHarnesses: A(E(HARNESSES, '允许的引擎。'), '新的允许引擎列表（至少 1 项）。', {
        minItems: 1,
        maxItems: 3,
      }),
      autoCrossReview: B('是否自动交叉评审。'),
      worktreeRoot: S('新的 worktree 根目录（绝对路径，受白名单校验）。', { minLength: 1, maxLength: 2000 }),
      policy: S('项目策略说明。', { maxLength: 4000 }),
      policyEn: S('英文策略说明。', { maxLength: 4000 }),
      agentId: nullable(S('默认 Agent ID；传 null 解除绑定。', { minLength: 1, maxLength: 128 })),
    },
    required: ['projectId'],
    summarize: (args) => `更新项目 ${summarizeArgs(args, ['projectId'], 80)}`,
    async handler(args, rt) {
      const projectId = trimmedStringArg(args, 'projectId')
      if (!projectId) throw new StudioToolError(400, 'TOOL_ARGUMENT_INVALID', 'projectId 不能为空。')
      const payload: Record<string, unknown> = {}
      if (hasArg(args, 'allowedHarnesses')) payload.allowedHarnesses = args.allowedHarnesses
      if (hasArg(args, 'autoCrossReview')) payload.autoCrossReview = args.autoCrossReview
      if (hasArg(args, 'worktreeRoot')) payload.worktreeRoot = args.worktreeRoot
      if (hasArg(args, 'policy')) payload.policy = args.policy
      if (hasArg(args, 'policyEn')) payload.policyEn = args.policyEn
      if (hasArg(args, 'agentId')) payload.agentId = args.agentId
      if (Object.keys(payload).length === 0) {
        throw new StudioToolError(400, 'TOOL_ARGUMENT_INVALID', '至少提供一个要更新的字段。')
      }
      const data = await rt.request<{ project: unknown }>('PATCH', `/projects/${enc(projectId)}`, {
        body: payload,
      })
      return { project: trimProject(data.project) ?? data.project }
    },
  }),

  defineTool({
    name: 'create_space',
    title: '创建协作空间',
    description:
      '创建协作空间（POST /studio/spaces）。name 必填。projectIds 可选（默认当前会话成员项目；也可使用任意已注册项目；无项目时报错）。members 可选：显式指定每个项目的 target（agent/engine）与 treeMode（默认 base；默认 base；space 会创建真实独立 linked worktree 并在成员 worktree 字段返回路径与分支）。未提供 members 时自动为每个项目解析目标：优先 project.default_agent_id 对应的启用 agent 目标，其次启用的 agent/engine 目标（需允许 task 路线、引擎 harness 在项目允许列表内）。exchangeParentDir 可选，默认 <dataDir>/space-exchange（必须为绝对路径且不能与仓库/工作树/其他空间重叠）。',
    category: 'create',
    properties: {
      name: S('协作空间名称（1–120 字符）。', { minLength: 1, maxLength: 120 }),
      projectIds: A(S('项目 ID。', { minLength: 1, maxLength: 128 }), '空间包含的项目 ID；省略时默认当前会话成员项目。', {
        minItems: 1,
        maxItems: 20,
      }),
      exchangeParentDir: S('可选：交换目录的绝对父路径（默认 <dataDir>/space-exchange）。', {
        minLength: 1,
        maxLength: 2000,
      }),
      members: A(spaceMemberSchema, '可选：显式成员列表（最多 20 项）；省略时自动解析每个项目的目标。', {
        minItems: 1,
        maxItems: 20,
      }),
    },
    required: ['name'],
    summarize: (args) => {
      const projectCount = Array.isArray(args.projectIds)
        ? args.projectIds.length
        : Array.isArray(args.members)
          ? args.members.length
          : 0
      return `创建协作空间「${sanitizeSummaryText(args.name, 60)}」${projectCount ? `（${projectCount} 个项目）` : ''}`
    },
    async handler(args, rt) {
      const name = trimmedStringArg(args, 'name')
      if (!name) throw new StudioToolError(400, 'TOOL_ARGUMENT_INVALID', 'name 不能为空。')
      const explicitMembers = normalizeSpaceMembers(args.members)
      const argProjectIds = uniqueProjectIds(args.projectIds)
      let members: SpaceMemberInput[]
      if (explicitMembers.length > 0) {
        const memberProjectIds = uniqueProjectIds(explicitMembers.map((member) => member.projectId))
        if (memberProjectIds.length !== explicitMembers.length) {
          throw new StudioToolError(400, 'TOOL_ARGUMENT_INVALID', 'members 中存在重复的 projectId。')
        }
        if (argProjectIds.length > 0 && !sameProjectSet(argProjectIds, memberProjectIds)) {
          throw new StudioToolError(400, 'TOOL_ARGUMENT_INVALID', 'projectIds 与 members 中的项目不一致。')
        }
        members = explicitMembers
      } else {
        const projectIds = argProjectIds.length > 0 ? argProjectIds : rt.memberProjectIds()
        if (projectIds.length === 0) {
          throw new StudioToolError(
            400,
            'TOOL_ARGUMENT_INVALID',
            '未提供 projectIds，且当前会话没有关联任何成员项目。',
          )
        }
        if (projectIds.length > 20) {
          throw new StudioToolError(400, 'TOOL_ARGUMENT_INVALID', '一个协作空间最多包含 20 个项目。')
        }
        const targetsData = await rt.request<{ items: CatalogTargetLike[] }>('GET', '/studio/targets', {
          query: { limit: 100 },
        })
        const targets = Array.isArray(targetsData.items) ? targetsData.items : []
        const projectStatement = rt.db.prepare(
          'SELECT id, code, allowed_harnesses_json, default_agent_id FROM projects WHERE id = ?',
        )
        members = projectIds.map((projectId) => {
          const project = projectStatement.get(projectId) as ProjectForSpaceRow | undefined
          if (!project) {
            throw new StudioToolError(422, 'TARGET_SCOPE_MISMATCH', `项目 ${projectId} 不存在。`, {
              details: { projectId },
            })
          }
          return {
            projectId: project.id,
            target: resolveSpaceMemberTarget(rt, project, targets),
            treeMode: 'base' as const,
          }
        })
      }
      const exchangeParentDir =
        typeof args.exchangeParentDir === 'string' && args.exchangeParentDir.trim()
          ? args.exchangeParentDir.trim()
          : path.resolve(rt.services.env.dataDir, 'space-exchange')
      if (!path.isAbsolute(exchangeParentDir)) {
        throw new StudioToolError(400, 'PATH_NOT_ALLOWED', 'exchangeParentDir 必须是绝对路径。', {
          details: { exchangeParentDir },
        })
      }
      const data = await rt.request<{ item: Record<string, unknown> }>('POST', '/studio/spaces', {
        body: { name, exchangeParentDir, members },
      })
      const item = data.item
      return { space: item, id: item.id, version: item.version, exchangeDir: item.exchangeDir, members: item.members }
    },
  }),

  defineTool({
    name: 'update_space',
    title: '更新协作空间',
    description:
      '更新协作空间名称或成员（PATCH /studio/spaces/:id）。可修改 name 和/或 members；至少提供其一。expectedVersion 可选：省略时先读取当前空间 version 再提交，若版本冲突会返回真实 VERSION_CONFLICT。members 的 treeMode 默认 base；space 会创建/复用真实独立 linked worktree（切换回 base 或移除成员时会清理未被会话绑定且干净的 worktree）。',
    category: 'edit',
    properties: {
      spaceId: S('协作空间 ID。', { minLength: 1, maxLength: 128 }),
      name: S('新的空间名称（1–120 字符）。', { minLength: 1, maxLength: 120 }),
      members: A(spaceMemberSchema, '新的完整成员列表（会整体替换原成员，至少 1 项）。', {
        minItems: 1,
        maxItems: 20,
      }),
      expectedVersion: I('可选：期望的空间版本号；省略时读取当前版本。', { minimum: 1 }),
    },
    required: ['spaceId'],
    summarize: (args) => `更新协作空间 ${summarizeArgs(args, ['spaceId', 'name'], 80)}`,
    async handler(args, rt) {
      const spaceId = trimmedStringArg(args, 'spaceId')
      if (!spaceId) throw new StudioToolError(400, 'TOOL_ARGUMENT_INVALID', 'spaceId 不能为空。')
      const hasName = typeof args.name === 'string'
      const hasMembers = Array.isArray(args.members)
      if (!hasName && !hasMembers) {
        throw new StudioToolError(400, 'TOOL_ARGUMENT_INVALID', '至少提供 name 或 members 之一。')
      }
      let expectedVersion = typeof args.expectedVersion === 'number' ? args.expectedVersion : undefined
      if (expectedVersion === undefined) {
        const current = await rt.getSpaceItem(spaceId)
        expectedVersion = Number(current.version)
      }
      const body: Record<string, unknown> = { expectedVersion }
      if (hasName) body.name = trimmedStringArg(args, 'name')
      if (hasMembers) body.members = normalizeSpaceMembers(args.members)
      const data = await rt.request<{ item: Record<string, unknown> }>(
        'PATCH',
        `/studio/spaces/${enc(spaceId)}`,
        { body },
      )
      const item = data.item
      return { space: item, id: item.id, version: item.version, exchangeDir: item.exchangeDir, members: item.members }
    },
  }),

  defineTool({
    name: 'delete_space',
    title: '归档协作空间',
    description:
      '归档（删除）协作空间（DELETE /studio/spaces/:id）。expectedVersion 可选：省略时先读取当前 version。仍有会话绑定该空间时后端会返回 RESOURCE_IN_USE，不会强行归档。此操作有破坏性，需审批。',
    category: 'destructive',
    properties: {
      spaceId: S('协作空间 ID。', { minLength: 1, maxLength: 128 }),
      expectedVersion: I('可选：期望的空间版本号；省略时读取当前版本。', { minimum: 1 }),
    },
    required: ['spaceId'],
    summarize: (args) => `归档协作空间 ${summarizeArgs(args, ['spaceId'], 80)}`,
    async handler(args, rt) {
      const spaceId = trimmedStringArg(args, 'spaceId')
      if (!spaceId) throw new StudioToolError(400, 'TOOL_ARGUMENT_INVALID', 'spaceId 不能为空。')
      let expectedVersion = typeof args.expectedVersion === 'number' ? args.expectedVersion : undefined
      if (expectedVersion === undefined) {
        const current = await rt.getSpaceItem(spaceId)
        expectedVersion = Number(current.version)
      }
      const data = await rt.request<{ removed: boolean; item?: Record<string, unknown> }>(
        'DELETE',
        `/studio/spaces/${enc(spaceId)}`,
        { body: { expectedVersion } },
      )
      return { removed: Boolean(data.removed), spaceId, ...(data.item ? { space: data.item } : {}) }
    },
  }),

  defineTool({
    name: 'attach_project',
    title: '关联项目到当前会话',
    description:
      '把已注册项目加入当前会话成员（POST /studio/conversations/:cid/projects）。使用 projectIds 数组或单个 projectId，purpose 可选（默认「AI 关联项目」）。执行器会先读取会话当前 revision 再提交，避免版本冲突。该操作会改变会话项目范围，需审批。',
    category: 'edit',
    properties: {
      projectIds: A(S('项目 ID。', { minLength: 1, maxLength: 128 }), '要加入当前会话的项目 ID 列表（1–20 个）。', {
        minItems: 1,
        maxItems: 20,
      }),
      projectId: S('单个项目 ID（与 projectIds 二选一）。', { minLength: 1, maxLength: 128 }),
      purpose: S('加入项目的目的说明（默认「AI 关联项目」）。', { minLength: 1, maxLength: 2000 }),
    },
    required: [],
    summarize: (args) =>
      `关联项目到会话 ${summarizeArgs(args, ['projectIds', 'projectId'], 100)}`,
    async handler(args, rt) {
      const fromArray = uniqueProjectIds(args.projectIds)
      const fromSingle =
        typeof args.projectId === 'string' && args.projectId.trim() ? [args.projectId.trim()] : []
      if (fromArray.length > 0 && fromSingle.length > 0) {
        throw new StudioToolError(400, 'TOOL_ARGUMENT_INVALID', 'projectIds 与 projectId 只能提供一个。')
      }
      const projectIds = fromArray.length > 0 ? fromArray : fromSingle
      if (projectIds.length === 0) {
        throw new StudioToolError(400, 'TOOL_ARGUMENT_INVALID', '必须提供 projectIds 或 projectId。')
      }
      const purpose =
        typeof args.purpose === 'string' && args.purpose.trim() ? args.purpose.trim() : 'AI 关联项目'
      const revision = await rt.getConversationRevision(rt.conversationId)
      const data = await rt.request<{
        conversation?: Record<string, unknown>
        members?: unknown
        addedProjectIds?: string[]
      }>('POST', `/studio/conversations/${enc(rt.conversationId)}/projects`, {
        body: { expectedConversationRevision: revision, projectIds, purpose },
      })
      return {
        conversation: data.conversation,
        members: summarizeMemberList(data.members),
        addedProjectIds: Array.isArray(data.addedProjectIds) ? data.addedProjectIds : [],
      }
    },
  }),

  defineTool({
    name: 'create_conversation',
    title: '创建新会话',
    description:
      '创建一个新的 Studio 会话（POST /studio/conversations）。可选 title、projectIds（已注册项目，最多 20 个）、spaceId。startWith 可选：创建时提交首条输入（target 必填、body 必填、route 默认 reply，可选 intent/projectIds/reasoningEffort）；task 路线与 reply 路线限制以后端校验为准，失败返回真实错误。如提供 spaceId，创建后会读取空间版本并用最新会话 revision 绑定空间（PUT /studio/conversations/:newId/space）；绑定失败不会丢失已创建会话，会返回 spaceBinding.bound:false 与 warning。',
    category: 'create',
    properties: {
      title: S('可选：会话标题（1–200 字符）。', { minLength: 1, maxLength: 200 }),
      projectIds: A(S('项目 ID。', { minLength: 1, maxLength: 128 }), '创建时关联的项目 ID（1–20 个）。', {
        minItems: 1,
        maxItems: 20,
      }),
      spaceId: S('可选：创建后绑定到的协作空间 ID。', { minLength: 1, maxLength: 128 }),
      startWith: O(
        '可选：随会话创建一起提交的首条输入。',
        {
          target: O(
            '输入使用的目标引用（版本化）。',
            {
              kind: E(TARGET_KINDS, '目标类型。'),
              id: S('目标 ID。', { minLength: 1, maxLength: 128 }),
              version: I('目标版本号（正整数）。', { minimum: 1 }),
              modelId: S('可选：给 agent/engine 目标指定模型 ID。', { minLength: 1, maxLength: 128 }),
            },
            ['kind', 'id', 'version'],
          ),
          body: S('用户输入正文（1–40000 字符）。', { minLength: 1, maxLength: 40000 }),
          route: E(['reply', 'task'], '路线，默认 reply。task 路线需要受控调度器可用，否则返回真实错误。'),
          intent: E(['auto', 'ask', 'inspect', 'plan'], '意图；reply 路线仅接受 ask / plan。'),
          projectIds: A(S('项目 ID。', { minLength: 1, maxLength: 128 }), '本轮输入使用的项目 ID；必须是会话成员项目。', {
            minItems: 1,
            maxItems: 20,
          }),
          reasoningEffort: S(
            '推理强度；可用 auto 或模型配置的档位（例如 minimal / low / medium / high / xhigh / max 或自定义 token）。',
            { minLength: 1, maxLength: 32, pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$' },
          ),
        },
        ['target', 'body'],
      ),
    },
    required: [],
    summarize: (args) =>
      `创建会话 ${summarizeArgs(args, ['title', 'spaceId', 'projectIds'], 120)}`.trim(),
    async handler(args, rt) {
      const effectiveProjectIds = uniqueProjectIds([
        ...(Array.isArray(args.projectIds) ? args.projectIds : []),
        ...(args.startWith &&
        typeof args.startWith === 'object' &&
        Array.isArray((args.startWith as Record<string, unknown>).projectIds)
          ? ((args.startWith as Record<string, unknown>).projectIds as unknown[])
          : []),
      ])
      const startWith =
        args.startWith && typeof args.startWith === 'object'
          ? (args.startWith as Record<string, unknown>)
          : undefined
      const payload: Record<string, unknown> = {}
      if (typeof args.title === 'string' && args.title.trim()) {
        payload.title = args.title.trim()
      } else if (startWith && typeof startWith.body === 'string' && startWith.body.trim()) {
        payload.title = startWith.body.trim().slice(0, 40)
      }
      if (effectiveProjectIds.length > 0) payload.projectIds = effectiveProjectIds

      // Create the conversation first (without input) so space binding can run
      // before any in-flight input exists. The input is submitted afterwards via
      // the real inputs route using the latest conversation revision.
      const data = await rt.request<{
        conversation: Record<string, unknown>
        members?: unknown
        receipt?: unknown
      }>('POST', '/studio/conversations', { body: payload })
      let conversation = { ...data.conversation }
      const conversationId = String(conversation.id)
      let spaceBinding: Record<string, unknown> | undefined
      let warning: string | undefined
      if (typeof args.spaceId === 'string' && args.spaceId.trim()) {
        const spaceId = args.spaceId.trim()
        try {
          const space = await rt.getSpaceItem(spaceId)
          const spaceVersion = Number(space.version)
          const revision = await rt.getConversationRevision(conversationId)
          const bind = await rt.request<{
            conversation?: Record<string, unknown>
            space?: Record<string, unknown> | null
          }>('PUT', `/studio/conversations/${enc(conversationId)}/space`, {
            body: {
              expectedConversationRevision: revision,
              space: { id: spaceId, version: spaceVersion },
            },
          })
          if (bind.conversation) conversation = { ...conversation, ...bind.conversation }
          spaceBinding = {
            bound: true,
            spaceId,
            spaceVersion,
            ...(typeof bind.conversation?.revision === 'number' || typeof bind.conversation?.revision === 'bigint'
              ? { conversationRevision: Number(bind.conversation.revision) }
              : {}),
          }
        } catch (error) {
          if (error instanceof StudioToolError) {
            const safeMessage = redactRuntimeText(error.message, rt.authToken)
            warning = `会话 ${conversationId} 已创建，但绑定协作空间 ${spaceId} 失败：${safeMessage}`
            spaceBinding = {
              bound: false,
              spaceId,
              error: { code: error.code, message: safeMessage, ...(error.details !== undefined ? { details: error.details } : {}) },
            }
          } else {
            const message = redactRuntimeText(
              error instanceof Error ? error.message : String(error),
              rt.authToken,
            )
            warning = `会话 ${conversationId} 已创建，但绑定协作空间 ${spaceId} 失败：${message}`
            spaceBinding = { bound: false, spaceId, error: { code: 'SPACE_BIND_FAILED', message } }
          }
        }
      }

      let receipt = data.receipt
      if (startWith) {
        const target = startWith.target as Record<string, unknown>
        const route = typeof startWith.route === 'string' ? startWith.route : 'reply'
        let explicitInputProjects = Array.isArray(startWith.projectIds)
          ? uniqueProjectIds(startWith.projectIds)
          : uniqueProjectIds(Array.isArray(args.projectIds) ? args.projectIds : [])
        if (explicitInputProjects.length === 0 && route === 'task') {
          // Task inputs require 1–20 projects; default to the conversation's
          // current members (including members added by space binding).
          explicitInputProjects = rt.memberProjectIds()
        }
        try {
          const currentRevision = await rt.getConversationRevision(conversationId)
          const submitted = await rt.request<{ receipt?: unknown }>(
            'POST',
            `/studio/conversations/${enc(conversationId)}/inputs`,
            {
              body: {
                expectedConversationRevision: currentRevision,
                input: {
                  clientId: `tool-${randomUUID()}`,
                  body: String(startWith.body),
                  target: {
                    kind: target.kind,
                    id: String(target.id).trim(),
                    version: Number(target.version),
                    ...(typeof target.modelId === 'string' ? { modelId: target.modelId } : {}),
                  },
                  projectIds: explicitInputProjects,
                  route,
                  ...(typeof startWith.intent === 'string' ? { intent: startWith.intent } : {}),
                  ...(typeof startWith.reasoningEffort === 'string'
                    ? { reasoningEffort: startWith.reasoningEffort }
                    : {}),
                },
              },
            },
          )
          receipt = submitted.receipt
          const receiptRevision =
            receipt && typeof receipt === 'object'
              ? (receipt as Record<string, unknown>).conversationRevision
              : undefined
          if (typeof receiptRevision === 'number' || typeof receiptRevision === 'bigint') {
            conversation = { ...conversation, revision: Number(receiptRevision) }
          } else {
            conversation = {
              ...conversation,
              revision: await rt.getConversationRevision(conversationId),
            }
          }
        } catch (error) {
          if (error instanceof StudioToolError) {
            throw new StudioToolError(
              error.statusCode,
              error.code,
              `${error.rawMessage}（会话 ${conversationId} 已创建，但提交首条输入失败）`,
              {
                messageEn: error.messageEn,
                details: {
                  conversationId,
                  ...(error.details !== undefined ? { cause: error.details } : {}),
                  ...(spaceBinding ? { spaceBinding } : {}),
                },
              },
            )
          }
          throw error
        }
      }

      return {
        conversation: {
          id: conversation.id,
          title: conversation.title,
          state: conversation.state,
          revision: conversation.revision,
          kind: conversation.kind,
          spaceId: conversation.spaceId ?? conversation.space_id ?? null,
        },
        conversationId,
        revision: conversation.revision,
        members: summarizeMemberList(data.members),
        receipt: summarizeReceipt(receipt),
        ...(spaceBinding ? { spaceBinding } : {}),
        ...(warning ? { warning } : {}),
      }
    },
  }),

  // -------------------------------------------------------------------------
  // Workspace file editor
  // -------------------------------------------------------------------------

  defineTool({
    name: 'workspace_tree',
    title: '查看工作区文件树',
    description:
      '读取当前会话成员项目工作区的目录树（GET /studio/conversations/:cid/workspace/tree）。projectId 可选：仅一个成员项目时自动取。path 可选（相对路径，空为项目根；绝对路径/.. /受保护目录由后端拒绝）。返回精简目录条目，最多 200 项并如实标记 truncated。',
    category: 'read',
    properties: {
      projectId: S('可选：会话成员项目 ID；仅一个成员项目时可省略。', { minLength: 1, maxLength: 128 }),
      path: S('可选：工作区内的相对目录路径（空表示根目录）。', { maxLength: 1024 }),
    },
    required: [],
    summarize: (args) => `查看文件树 ${summarizeArgs(args, ['projectId', 'path'], 100)}`.trim(),
    async handler(args, rt) {
      const projectId = rt.resolveProjectId(args.projectId)
      const query: Record<string, string> = { projectId }
      if (typeof args.path === 'string' && args.path.length > 0) query.path = args.path
      const data = await rt.request<{
        workspace?: unknown
        path?: string
        entries?: unknown[]
        truncated?: boolean
      }>('GET', `/studio/conversations/${enc(rt.conversationId)}/workspace/tree`, { query })
      const entries = Array.isArray(data.entries) ? data.entries : []
      const sliced = entries.slice(0, MAX_TREE_ENTRIES_RETURNED).map((entry) => {
        const item = (entry ?? {}) as Record<string, unknown>
        return {
          name: item.name,
          path: item.path,
          kind: item.kind,
          ...(typeof item.size === 'number' ? { size: item.size } : {}),
          ...(typeof item.supported === 'boolean' ? { supported: item.supported } : {}),
        }
      })
      const truncated = Boolean(data.truncated) || entries.length > MAX_TREE_ENTRIES_RETURNED
      return {
        workspace: summarizeWorkspace(data.workspace),
        path: data.path ?? '',
        entries: sliced,
        truncated,
      }
    },
  }),

  defineTool({
    name: 'read_file',
    title: '读取工作区文件',
    description:
      '读取当前会话成员项目内的文本文件（GET /studio/conversations/:cid/workspace/file），返回内容、sha256 等。projectId 可选（单成员自动取）；path 为工作区相对路径。受保护/敏感文件（.env、密钥等）与二进制文件由后端拒绝。返回内容超过 60000 字符会截断并标记 truncated；修改文件前请先用本工具获取 sha256（即使内容被截断 sha256 仍是完整文件的真实摘要）。',
    category: 'read',
    properties: {
      projectId: S('可选：会话成员项目 ID；仅一个成员项目时可省略。', { minLength: 1, maxLength: 128 }),
      path: S('工作区内的相对文件路径。', { minLength: 1, maxLength: 1024 }),
    },
    required: ['path'],
    summarize: (args) => `读取文件 ${summarizeArgs(args, ['path', 'projectId'], 120)}`,
    async handler(args, rt) {
      const projectId = rt.resolveProjectId(args.projectId)
      const filePath = String(args.path)
      const data = await rt.request<{
        workspace?: unknown
        path: string
        content: string
        encoding?: string
        eol?: string
        sha256: string
        size?: number
        bytes?: number
        modifiedAt?: string
      }>('GET', `/studio/conversations/${enc(rt.conversationId)}/workspace/file`, {
        query: { projectId, path: filePath },
      })
      const capped = capText(data.content, MAX_READ_FILE_CHARS)
      return {
        workspace: summarizeWorkspace(data.workspace),
        path: data.path,
        content: capped.text,
        truncated: capped.truncated,
        ...(capped.truncated
          ? {
              note: `文件内容超过 ${MAX_READ_FILE_CHARS} 字符，已截断。请使用 search_files 定位片段；write_file 需要完整内容，不要直接回写截断后的内容。`,
            }
          : {}),
        sha256: data.sha256,
        size: data.size ?? data.bytes,
        bytes: data.bytes ?? data.size,
        encoding: data.encoding ?? 'utf8',
        ...(data.eol ? { eol: data.eol } : {}),
        ...(data.modifiedAt ? { modifiedAt: data.modifiedAt } : {}),
      }
    },
  }),

  defineTool({
    name: 'search_files',
    title: '按文件名搜索工作区文件',
    description:
      '在当前会话成员项目工作区中按文件名/路径模糊搜索（GET .../workspace/search），不搜索文件内容。projectId 可选（单成员自动取）；q 必填（1–120 字符）；limit 可选（1–50，默认 30）。返回匹配项与 truncated/scanned。',
    category: 'read',
    properties: {
      projectId: S('可选：会话成员项目 ID；仅一个成员项目时可省略。', { minLength: 1, maxLength: 128 }),
      q: S('搜索关键词（匹配文件/路径名，1–120 字符）。', { minLength: 1, maxLength: 120 }),
      limit: I('最多返回结果数（1–50，默认 30）。', { minimum: 1, maximum: 50 }),
    },
    required: ['q'],
    summarize: (args) => `搜索文件 ${summarizeArgs(args, ['q', 'projectId'], 100)}`,
    async handler(args, rt) {
      const projectId = rt.resolveProjectId(args.projectId)
      const q = trimmedStringArg(args, 'q')
      if (!q) throw new StudioToolError(400, 'TOOL_ARGUMENT_INVALID', 'q 不能为空。')
      const query: Record<string, string | number> = { projectId, q }
      if (typeof args.limit === 'number') query.limit = args.limit
      const data = await rt.request<{
        workspace?: unknown
        query?: string
        items?: unknown[]
        truncated?: boolean
        scanned?: number
      }>('GET', `/studio/conversations/${enc(rt.conversationId)}/workspace/search`, { query })
      return {
        workspace: summarizeWorkspace(data.workspace),
        query: data.query ?? q,
        items: (Array.isArray(data.items) ? data.items : []).slice(0, 50).map((entry) => {
          const item = (entry ?? {}) as Record<string, unknown>
          return {
            path: item.path,
            name: item.name,
            ...(typeof item.size === 'number' ? { size: item.size } : {}),
          }
        }),
        truncated: Boolean(data.truncated),
        scanned: data.scanned,
      }
    },
  }),

  defineTool({
    name: 'write_file',
    title: '写入工作区文件',
    description:
      '覆盖保存当前会话成员项目内的已存在文本文件（PUT .../workspace/file）。必须先调用 read_file 获取原始文件的 sha256 并作为 expectedSha256 传入（并发冲突保护，必填 64 位十六进制）；若文件已被其他操作修改，后端返回 VERSION_CONFLICT 并不会覆盖。projectId 可选（单成员自动取）。只能写编辑器支持的文件，不能创建新文件（请用 create_entry）。',
    category: 'edit',
    properties: {
      projectId: S('可选：会话成员项目 ID；仅一个成员项目时可省略。', { minLength: 1, maxLength: 128 }),
      path: S('工作区内的相对文件路径。', { minLength: 1, maxLength: 1024 }),
      content: S('完整的新文件内容（UTF-8 文本，最大 512 KiB）。', { maxLength: 600_000 }),
      expectedLocationId: LOCATION_ID,
      expectedSha256: S('当前文件的完整 SHA-256（64 位十六进制，来自 read_file 的 sha256）。', {
        minLength: 64,
        maxLength: 64,
        pattern: '^[0-9a-fA-F]{64}$',
      }),
    },
    required: ['path', 'content', 'expectedSha256'],
    summarize: (args) =>
      `写入文件 ${summarizeArgs(args, ['path', 'expectedSha256'], 110)}`,
    async handler(args, rt) {
      const projectId = rt.resolveProjectId(args.projectId)
      const data = await rt.request<{
        workspace?: unknown
        path: string
        encoding?: string
        sha256: string
        size?: number
        bytes?: number
        modifiedAt?: string
        savedAt?: string
      }>('PUT', `/studio/conversations/${enc(rt.conversationId)}/workspace/file`, {
        body: {
          projectId,
          path: String(args.path),
          content: String(args.content),
          expectedSha256: String(args.expectedSha256),
          expectedLocationId: rt.expectedLocationId(args),
        },
      })
      return {
        workspace: summarizeWorkspace(data.workspace),
        path: data.path,
        sha256: data.sha256,
        size: data.size ?? data.bytes,
        bytes: data.bytes ?? data.size,
        encoding: data.encoding ?? 'utf8',
        ...(data.savedAt ? { savedAt: data.savedAt } : {}),
        ...(data.modifiedAt ? { modifiedAt: data.modifiedAt } : {}),
      }
    },
  }),

  defineTool({
    name: 'create_entry',
    title: '新建文件或目录',
    description:
      '在当前会话成员项目工作区创建新文件或目录（POST .../workspace/entries）。projectId 可选（单成员自动取）；path 为工作区相对路径，父目录必须已存在；kind=file 可带 content（UTF-8 文本），kind=directory 不能带 content。目标已存在会返回 VERSION_CONFLICT。敏感文件/目录名由后端拒绝。',
    category: 'edit',
    properties: {
      projectId: S('可选：会话成员项目 ID；仅一个成员项目时可省略。', { minLength: 1, maxLength: 128 }),
      path: S('工作区内的相对新路径。', { minLength: 1, maxLength: 1024 }),
      expectedLocationId: LOCATION_ID,
      kind: E(['file', 'directory'], '创建类型：file 或 directory。'),
      content: S('可选：kind=file 时的初始文本内容（默认空文件）。', { maxLength: 600_000 }),
    },
    required: ['path', 'kind'],
    summarize: (args) => `创建${args.kind === 'directory' ? '目录' : '文件'} ${summarizeArgs(args, ['path'], 100)}`,
    async handler(args, rt) {
      const projectId = rt.resolveProjectId(args.projectId)
      const kind = String(args.kind)
      if (kind === 'directory' && typeof args.content === 'string' && args.content.length > 0) {
        throw new StudioToolError(400, 'TOOL_ARGUMENT_INVALID', '创建目录时不能提供非空 content。')
      }
      const body: Record<string, unknown> = {
        projectId,
        path: String(args.path),
        kind,
        expectedLocationId: rt.expectedLocationId(args),
      }
      if (typeof args.content === 'string') body.content = args.content
      const data = await rt.request<{
        workspace?: unknown
        path: string
        kind: string
        size?: number
        sha256?: string | null
        createdAt?: string
      }>('POST', `/studio/conversations/${enc(rt.conversationId)}/workspace/entries`, { body })
      return {
        workspace: summarizeWorkspace(data.workspace),
        path: data.path,
        kind: data.kind,
        size: data.size ?? 0,
        sha256: data.sha256 ?? null,
        ...(data.createdAt ? { createdAt: data.createdAt } : {}),
      }
    },
  }),

  defineTool({
    name: 'rename_entry',
    title: '重命名或移动工作区条目',
    description:
      '重命名/移动当前会话成员项目工作区内的文件或目录（PATCH .../workspace/entries）。projectId 可选（单成员自动取）；path 为原相对路径，newPath 为目标相对路径（目标父目录必须存在且目标不能已存在）。可选 expectedSha256：修改文件时若提供会校验当前内容未变。目录不能移动到自身子目录。',
    category: 'edit',
    properties: {
      projectId: S('可选：会话成员项目 ID；仅一个成员项目时可省略。', { minLength: 1, maxLength: 128 }),
      path: S('原相对路径。', { minLength: 1, maxLength: 1024 }),
      expectedLocationId: LOCATION_ID,
      newPath: S('新相对路径。', { minLength: 1, maxLength: 1024 }),
      expectedSha256: S('可选：原文件的 SHA-256（64 位十六进制），用于并发保护。', {
        minLength: 64,
        maxLength: 64,
        pattern: '^[0-9a-fA-F]{64}$',
      }),
    },
    required: ['path', 'newPath'],
    summarize: (args) => `重命名 ${summarizeArgs(args, ['path', 'newPath'], 110)}`,
    async handler(args, rt) {
      const projectId = rt.resolveProjectId(args.projectId)
      const body: Record<string, unknown> = {
        projectId,
        path: String(args.path),
        newPath: String(args.newPath),
        expectedLocationId: rt.expectedLocationId(args),
      }
      if (typeof args.expectedSha256 === 'string') body.expectedSha256 = args.expectedSha256
      const data = await rt.request<{
        workspace?: unknown
        path: string
        previousPath?: string
        kind?: string
        size?: number
        sha256?: string | null
        renamedAt?: string
      }>('PATCH', `/studio/conversations/${enc(rt.conversationId)}/workspace/entries`, { body })
      return {
        workspace: summarizeWorkspace(data.workspace),
        path: data.path,
        previousPath: data.previousPath,
        kind: data.kind,
        size: data.size,
        sha256: data.sha256 ?? null,
        ...(data.renamedAt ? { renamedAt: data.renamedAt } : {}),
      }
    },
  }),

  defineTool({
    name: 'delete_entry',
    title: '删除工作区文件或目录',
    description:
      '删除当前会话成员项目工作区内的文件或目录（DELETE .../workspace/entries）。projectId 可选（单成员自动取）；path 为相对路径，非空目录必须显式 recursive:true（并且不能包含符号链接或敏感文件）。可选 expectedSha256 用于并发保护。此操作有破坏性，需审批。',
    category: 'destructive',
    properties: {
      projectId: S('可选：会话成员项目 ID；仅一个成员项目时可省略。', { minLength: 1, maxLength: 128 }),
      path: S('要删除的相对路径。', { minLength: 1, maxLength: 1024 }),
      expectedLocationId: LOCATION_ID,
      expectedSha256: S('可选：要删除文件的 SHA-256（64 位十六进制），用于并发保护。', {
        minLength: 64,
        maxLength: 64,
        pattern: '^[0-9a-fA-F]{64}$',
      }),
      recursive: B('删除目录时必须为 true 才能递归删除（默认 false）。'),
    },
    required: ['path'],
    summarize: (args) => `删除 ${summarizeArgs(args, ['path', 'recursive'], 100)}`,
    async handler(args, rt) {
      const projectId = rt.resolveProjectId(args.projectId)
      const body: Record<string, unknown> = {
        projectId,
        path: String(args.path),
        expectedLocationId: rt.expectedLocationId(args),
      }
      if (typeof args.expectedSha256 === 'string') body.expectedSha256 = args.expectedSha256
      if (typeof args.recursive === 'boolean') body.recursive = args.recursive
      const data = await rt.request<{
        workspace?: unknown
        path?: string
        kind?: string
        deleted?: boolean
        deletedFiles?: number
        deletedDirectories?: number
        sha256?: string | null
        deletedAt?: string
      }>('DELETE', `/studio/conversations/${enc(rt.conversationId)}/workspace/entries`, { body })
      return {
        workspace: summarizeWorkspace(data.workspace),
        path: data.path,
        kind: data.kind,
        deleted: data.deleted ?? true,
        deletedFiles: data.deletedFiles,
        deletedDirectories: data.deletedDirectories,
        sha256: data.sha256 ?? null,
        ...(data.deletedAt ? { deletedAt: data.deletedAt } : {}),
      }
    },
  }),
]
