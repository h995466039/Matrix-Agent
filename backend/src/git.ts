import fs from 'node:fs'
import path from 'node:path'
import type { DiffFile, RunEvidence } from './types.js'
import { ApiError } from './errors.js'
import { runCommandCapture } from './process.js'
import {
  assertAbsolute,
  canonicalizeExisting,
  isInside,
  parseJson,
} from './util.js'
import { assertDirectPathNotSymlink, validateAndCreateWorktreeRoot } from './safety.js'

const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_TERMINAL_PROMPT: '0',
  GIT_OPTIONAL_LOCKS: '0',
  LC_ALL: 'C',
}

export interface ProjectGitInfo {
  path: string
  branch: string
  commit: string
}

export interface DiffSnapshot {
  filesTouched: number
  insertions: number
  deletions: number
  diffFiles: DiffFile[]
  patch: string
}

async function git(
  cwd: string,
  args: string[],
  options: { timeoutMs?: number; maxOutputBytes?: number } = {},
) {
  return runCommandCapture('git', ['-C', cwd, ...args], {
    timeoutMs: options.timeoutMs ?? 30_000,
    maxOutputBytes: options.maxOutputBytes ?? 32 * 1024 * 1024,
    env: GIT_ENV,
  })
}

async function requireGit(
  cwd: string,
  args: string[],
  purpose: string,
  options: { timeoutMs?: number; maxOutputBytes?: number } = {},
): Promise<string> {
  const result = await git(cwd, args, options)
  if (result.exitCode !== 0) {
    throw new ApiError(
      409,
      'INVALID_STATE_TRANSITION',
      `Git 操作失败：${purpose}。`,
      `Git operation failed: ${purpose}.`,
      {
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        stderr: result.stderr.trim().slice(0, 1000),
      },
    )
  }
  return result.stdout
}

export async function inspectProjectRepository(pathValue: string): Promise<ProjectGitInfo> {
  const absolute = assertAbsolute(pathValue, 'path')
  let stat: fs.Stats
  try {
    stat = fs.lstatSync(absolute)
  } catch {
    throw new ApiError(400, 'VALIDATION_ERROR', '项目路径不存在。', 'The project path does not exist.', {
      path: absolute,
    })
  }
  if (stat.isSymbolicLink()) {
    throw new ApiError(
      400,
      'PATH_NOT_ALLOWED',
      '项目路径不能是符号链接。',
      'The project path must not be a symbolic link.',
      { path: absolute },
    )
  }
  if (!stat.isDirectory()) {
    throw new ApiError(400, 'VALIDATION_ERROR', '项目路径必须是目录。', 'The project path must be a directory.', {
      path: absolute,
    })
  }
  const realPath = canonicalizeExisting(absolute)
  assertDirectPathNotSymlink(absolute)

  const top = await git(realPath, ['rev-parse', '--show-toplevel'])
  if (top.exitCode !== 0) {
    throw new ApiError(
      400,
      'NOT_A_GIT_REPO',
      '项目路径不是 Git 工作树。',
      'The project path is not a Git worktree.',
      { path: realPath },
    )
  }
  const gitRoot = canonicalizeExisting(top.stdout.trim())
  if (gitRoot !== realPath) {
    throw new ApiError(
      400,
      'VALIDATION_ERROR',
      '请注册 Git 仓库根目录，而不是子目录。',
      'Register the Git repository root, not a subdirectory.',
      { path: realPath, gitRoot },
    )
  }
  const branchResult = await git(realPath, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
  const branch =
    branchResult.exitCode === 0 && branchResult.stdout.trim()
      ? branchResult.stdout.trim()
      : 'detached'
  const commitResult = await git(realPath, ['rev-parse', 'HEAD'])
  if (commitResult.exitCode !== 0) {
    throw new ApiError(
      400,
      'VALIDATION_ERROR',
      'Git 仓库必须至少有一个提交。',
      'The Git repository must have at least one commit.',
      { path: realPath },
    )
  }
  return {
    path: realPath,
    branch,
    commit: commitResult.stdout.trim(),
  }
}

export async function readProjectGitState(
  pathValue: string,
): Promise<{ branch: string; commit: string } | null> {
  try {
    const info = await inspectProjectRepository(pathValue)
    return { branch: info.branch, commit: info.commit }
  } catch {
    return null
  }
}

export function sanitizeBranchToken(value: string, fallback = 'x', maxLength = 48): string {
  const normalized = value
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, maxLength)
  return normalized || fallback
}

/**
 * Sanitize an entire ref name while preserving explicitly supplied path
 * separators. Every component is independently constrained so the result is a
 * safe argument to `git worktree add`, never a shell fragment.
 */
export function sanitizeBranchName(value: string): string {
  const parts = value
    .normalize('NFKD')
    .replace(/\r?\n/g, '-')
    .replace(/\\/g, '/')
    .replace(/[^A-Za-z0-9._/-]+/g, '-')
    .split('/')
    .map((part) =>
      part
        .replace(/\.{2,}/g, '.')
        .replace(/-+/g, '-')
        .replace(/^\.+|\.+$/g, '')
        .replace(/\.lock$/i, '-lock')
        .replace(/^@+/, '')
        .slice(0, 64),
    )
    .filter(Boolean)
  let branch = parts.join('/').replace(/^\/+|\/+$/g, '')
  if (!branch) branch = 'relay/run'
  if (branch.startsWith('-')) branch = `relay-${branch.replace(/^-+/, '')}`
  if (branch.length > 180) {
    const hash = Buffer.from(value).toString('base64url').slice(-10)
    branch = `${branch.slice(0, 168)}-${hash}`
  }
  return branch
}

export interface RenderBranchInput {
  template: string
  requested?: string
  type: string
  mission: string
  project: string
  task: string
  runId: string
}

export function renderBranch(input: RenderBranchInput): string {
  if (input.requested?.trim()) return sanitizeBranchName(input.requested.trim())
  const values: Record<string, string> = {
    type: sanitizeBranchToken(input.type),
    mission: sanitizeBranchToken(input.mission),
    project: sanitizeBranchToken(input.project),
    task: sanitizeBranchToken(input.task),
    runId: sanitizeBranchToken(input.runId),
  }
  const rendered = input.template.replace(/\{([^}]+)\}/g, (match, key: string) =>
    key in values ? values[key]! : match,
  )
  return sanitizeBranchName(rendered)
}

export class WorktreeManager {
  constructor(
    private readonly defaultWorktreeRoot: string,
    private readonly allowedWorktreeRoots: string[],
  ) {}

  async createOrReuseWorktree(input: {
    runId: string
    projectId: string
    projectCode: string
    projectPath: string
    projectWriterRoot: string
    branch: string
    baseCommit: string
  }): Promise<{ worktree: string; branch: string; created: boolean }> {
    const projectPath = canonicalizeExisting(input.projectPath)
    const selectedRoot = input.projectWriterRoot || this.defaultWorktreeRoot
    const root = validateAndCreateWorktreeRoot(
      selectedRoot,
      this.allowedWorktreeRoots,
      projectPath,
    )
    const projectSegment = sanitizeBranchToken(input.projectCode, 'project', 40)
    const runSegment = sanitizeBranchToken(input.runId, input.runId, 64)
    const worktree = path.resolve(root, projectSegment, runSegment)
    if (!isInside(root, worktree) || isInside(projectPath, worktree)) {
      throw new ApiError(
        400,
        'PATH_NOT_ALLOWED',
        'Worktree 路径不安全。',
        'The worktree path is unsafe.',
        { worktree, root },
      )
    }

    if (fs.existsSync(worktree)) {
      const stat = fs.lstatSync(worktree)
      if (!stat.isDirectory()) {
        throw new ApiError(
          409,
          'INVALID_STATE_TRANSITION',
          'Worktree 目标路径已存在且不是目录。',
          'The worktree target exists but is not a directory.',
          { worktree },
        )
      }
      const gitMarker = path.join(worktree, '.git')
      if (!fs.existsSync(gitMarker)) {
        throw new ApiError(
          409,
          'INVALID_STATE_TRANSITION',
          'Worktree 目标目录已存在但不是 Git Worktree。',
          'The worktree target exists but is not a Git worktree.',
          { worktree },
        )
      }
      return { worktree, branch: input.branch, created: false }
    }

    fs.mkdirSync(path.dirname(worktree), { recursive: true, mode: 0o700 })
    const branchCheck = await git(projectPath, [
      'show-ref',
      '--verify',
      '--quiet',
      `refs/heads/${input.branch}`,
    ])
    const branchExists = branchCheck.exitCode === 0
    const args = branchExists
      ? ['worktree', 'add', worktree, input.branch]
      : ['worktree', 'add', '-b', input.branch, worktree, input.baseCommit]
    const result = await git(projectPath, args, { timeoutMs: 60_000 })
    if (result.exitCode !== 0) {
      throw new ApiError(
        409,
        'INVALID_STATE_TRANSITION',
        '无法创建 Git Worktree。',
        'Unable to create the Git worktree.',
        {
          exitCode: result.exitCode,
          stderr: result.stderr.trim().slice(0, 1200),
          branch: input.branch,
        },
      )
    }
    const realWorktree = canonicalizeExisting(worktree)
    if (!isInside(root, realWorktree) || isInside(projectPath, realWorktree)) {
      throw new ApiError(
        403,
        'PATH_NOT_ALLOWED',
        'Worktree 的 realpath 逃逸出允许目录。',
        'The worktree realpath escapes its allowed root.',
        { worktree: realWorktree, root },
      )
    }
    return { worktree: realWorktree, branch: input.branch, created: true }
  }

  async collectDiff(worktreePath: string, baseCommit?: string): Promise<DiffSnapshot> {
    try {
      const resolved = canonicalizeExisting(worktreePath)
      if (!fs.existsSync(path.join(resolved, '.git'))) {
        return emptyDiff()
      }
      const tracked = await git(resolved, [
        'diff',
        '--no-color',
        '--no-ext-diff',
        '--unified=3',
        baseCommit?.trim() || 'HEAD',
        '--',
      ])
      if (tracked.exitCode !== 0) return emptyDiff()
      const parsed = parseUnifiedDiff(tracked.stdout)
      const untrackedResult = await git(resolved, [
        'ls-files',
        '--others',
        '--exclude-standard',
        '-z',
      ])
      const untrackedPaths =
        untrackedResult.exitCode === 0
          ? untrackedResult.stdout.split('\0').filter(Boolean)
          : []
      const untracked: DiffFile[] = []
      let untrackedPatch = ''
      for (const relativePath of untrackedPaths) {
        const entry = await buildUntrackedDiff(resolved, relativePath)
        if (!entry) continue
        untracked.push(entry.file)
        untrackedPatch += entry.patch
      }
      const diffFiles = [...parsed.files, ...untracked]
      const patch = `${tracked.stdout}${tracked.stdout && untrackedPatch && !tracked.stdout.endsWith('\n') ? '\n' : ''}${untrackedPatch}`
      return {
        filesTouched: diffFiles.length,
        insertions: diffFiles.reduce((sum, file) => sum + file.additions, 0),
        deletions: diffFiles.reduce((sum, file) => sum + file.deletions, 0),
        diffFiles,
        patch,
      }
    } catch {
      return emptyDiff()
    }
  }

  async headCommit(worktreePath: string): Promise<string> {
    try {
      const output = await git(worktreePath, ['rev-parse', 'HEAD'])
      return output.exitCode === 0 ? output.stdout.trim() : ''
    } catch {
      return ''
    }
  }

  async ensureRelayExcluded(worktreePath: string): Promise<void> {
    try {
      const result = await git(worktreePath, ['rev-parse', '--git-path', 'info/exclude'])
      if (result.exitCode !== 0) return
      const reported = result.stdout.trim()
      if (!reported) return
      const excludePath = path.isAbsolute(reported) ? reported : path.resolve(worktreePath, reported)
      fs.mkdirSync(path.dirname(excludePath), { recursive: true })
      const current = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf8') : ''
      // `.relay/` holds handoffs/outbox/control-plane metadata. The PI project
      // skill is generated per run and must never be committed either: it can
      // expose the control-plane endpoint to the repository.
      const patterns = ['.relay/', '.pi/skills/relay-control/']
      const missing = patterns.filter((pattern) => {
        const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        return !new RegExp(`(^|\\n)${escaped}(\\n|$)`).test(current)
      })
      if (!missing.length) return
      const prefix = current && !current.endsWith('\n') ? '\n' : ''
      fs.writeFileSync(excludePath, `${current}${prefix}${missing.join('\n')}\n`, 'utf8')
    } catch {
      // Exclusion is best effort; .relay is also filtered by the caller.
    }
  }

  async commitAll(worktreePath: string, message: string): Promise<RunEvidence['commit']> {
    try {
      await this.ensureRelayExcluded(worktreePath)
      const add = await git(worktreePath, ['add', '-A'])
      if (add.exitCode !== 0) return this.latestCommit(worktreePath)
      const staged = await git(worktreePath, ['diff', '--cached', '--quiet'])
      if (staged.exitCode === 0) return this.latestCommit(worktreePath)
      const commit = await git(worktreePath, ['commit', '-m', message, '--no-verify'])
      if (commit.exitCode !== 0) return this.latestCommit(worktreePath)
      return this.latestCommit(worktreePath)
    } catch {
      return this.latestCommit(worktreePath)
    }
  }

  async latestCommit(worktreePath: string): Promise<RunEvidence['commit']> {
    const fallback: RunEvidence['commit'] = {
      sha: '',
      message: 'No checkpoint commit',
      messageEn: 'No checkpoint commit',
      time: '',
    }
    try {
      const output = await git(worktreePath, ['log', '-1', '--format=%H%x00%s%x00%cI'])
      if (output.exitCode !== 0) return fallback
      const [sha = '', message = '', time = ''] = output.stdout.trim().split('\0')
      return {
        sha,
        message,
        messageEn: message,
        time,
      }
    } catch {
      return fallback
    }
  }
}

function emptyDiff(): DiffSnapshot {
  return { filesTouched: 0, insertions: 0, deletions: 0, diffFiles: [], patch: '' }
}

function decodeGitQuotedPath(value: string): string {
  if (!value.startsWith('"') || !value.endsWith('"')) return value
  const inner = value.slice(1, -1)
  return inner.replace(/\\([\\"'\sabfnrtv]|[0-7]{1,3})/g, (_match, escape: string) => {
    if (/^[0-7]{1,3}$/.test(escape)) return String.fromCharCode(Number.parseInt(escape, 8))
    const map: Record<string, string> = {
      a: '\x07',
      b: '\b',
      f: '\f',
      n: '\n',
      r: '\r',
      t: '\t',
      v: '\v',
      '\\': '\\',
      '"': '"',
      ' ': ' ',
      "'": "'",
    }
    return map[escape] ?? escape
  })
}

function extractDiffPath(line: string, prefix: 'a/' | 'b/'): string {
  let raw = line.slice(4).trim()
  if (raw.startsWith(prefix)) raw = raw.slice(prefix.length)
  return decodeGitQuotedPath(raw)
}

export function parseUnifiedDiff(patch: string): { files: DiffFile[]; insertions: number; deletions: number } {
  const files: DiffFile[] = []
  if (!patch.trim()) return { files, insertions: 0, deletions: 0 }
  const chunks = patch
    .split(/^diff --git /m)
    .slice(1)
    .map((chunk) => `diff --git ${chunk}`)
  for (const chunk of chunks) {
    const lines = chunk.split(/\r?\n/)
    const minusHeader = lines.find((line) => line.startsWith('--- '))
    const plusHeader = lines.find((line) => line.startsWith('+++ '))
    let filePath = ''
    if (plusHeader && !plusHeader.startsWith('+++ /dev/null')) {
      filePath = extractDiffPath(plusHeader, 'b/')
    } else if (minusHeader && !minusHeader.startsWith('--- /dev/null')) {
      filePath = extractDiffPath(minusHeader, 'a/')
    }
    if (!filePath) continue
    const status: DiffFile['status'] = chunk.includes('\nnew file mode ')
      ? 'added'
      : chunk.includes('\ndeleted file mode ')
        ? 'deleted'
        : 'modified'
    let additions = 0
    let deletions = 0
    const firstHunk = lines.findIndex((line) => line.startsWith('@@ '))
    for (const line of lines.slice(Math.max(0, firstHunk))) {
      if (line.startsWith('+') && !line.startsWith('+++ ')) additions += 1
      else if (line.startsWith('-') && !line.startsWith('--- ')) deletions += 1
    }
    const hunks = firstHunk >= 0 ? lines.slice(firstHunk).join('\n').replace(/\n+$/, '') : ''
    files.push({ path: filePath, additions, deletions, status, hunks })
  }
  return {
    files,
    insertions: files.reduce((sum, file) => sum + file.additions, 0),
    deletions: files.reduce((sum, file) => sum + file.deletions, 0),
  }
}

async function buildUntrackedDiff(
  worktree: string,
  relativePath: string,
): Promise<{ file: DiffFile; patch: string } | null> {
  if (!relativePath || relativePath.includes('\0')) return null
  const absolute = path.resolve(worktree, relativePath)
  if (!isInside(worktree, absolute)) return null
  let stat: fs.Stats
  try {
    stat = fs.lstatSync(absolute)
  } catch {
    return null
  }
  const safePath = relativePath.replace(/\\/g, '/')
  if (stat.isSymbolicLink()) {
    return {
      file: { path: safePath, additions: 0, deletions: 0, status: 'added', hunks: '' },
      patch: `diff --git a/${safePath} b/${safePath}\nnew file mode 120000\n--- /dev/null\n+++ b/${safePath}\n@@ -0,0 +1 @@\n+[symbolic link not followed]\n`,
    }
  }
  if (!stat.isFile()) return null
  if (stat.size > 5 * 1024 * 1024) {
    return {
      file: { path: safePath, additions: 0, deletions: 0, status: 'added', hunks: '' },
      patch: `diff --git a/${safePath} b/${safePath}\nnew file mode 100644\n--- /dev/null\n+++ b/${safePath}\nBinary files /dev/null and b/${safePath} differ (file exceeds diff limit)\n`,
    }
  }
  const content = fs.readFileSync(absolute)
  if (content.includes(0)) {
    return {
      file: { path: safePath, additions: 0, deletions: 0, status: 'added', hunks: '' },
      patch: `diff --git a/${safePath} b/${safePath}\nnew file mode 100644\n--- /dev/null\n+++ b/${safePath}\nBinary files /dev/null and b/${safePath} differ\n`,
    }
  }
  const text = content.toString('utf8')
  const normalized = text.replace(/\r\n/g, '\n')
  const rawLines = normalized.length === 0 ? [] : normalized.replace(/\n$/, '').split('\n')
  const hunkBody = rawLines.map((line) => `+${line}`).join('\n')
  const count = rawLines.length
  const header = `diff --git a/${safePath} b/${safePath}\nnew file mode 100644\n--- /dev/null\n+++ b/${safePath}\n`
  const hunk = count > 0 ? `@@ -0,0 +1,${count} @@\n${hunkBody}\n` : ''
  return {
    file: {
      path: safePath,
      additions: count,
      deletions: 0,
      status: 'added',
      hunks: count > 0 ? `@@ -0,0 +1,${count} @@\n${hunkBody}` : '',
    },
    patch: `${header}${hunk}`,
  }
}

/**
 * A line is treated as a test summary only when it is machine-generated.
 * Agent prose often contains the word "failed" ("the sandbox failed with
 * Win32 5"), which must not become a fake test failure count.
 */
function isMachineTestSummary(rawLine: string): boolean {
  const line = rawLine.trim().toLowerCase()
  if (!line) return false
  if (
    line.startsWith('tests') ||
    line.startsWith('test result') ||
    line.startsWith('ran ') ||
    line === 'ok' ||
    line.startsWith('ok (') ||
    line.startsWith('failed (') ||
    line.startsWith('passed!') ||
    line.startsWith('failed!')
  ) {
    return true
  }
  const tokens = line.split(/\s+/).filter(Boolean)
  if (tokens.length === 0 || tokens.length > 10) return false
  const allowed = new Set([
    'passed',
    'failed',
    'skipped',
    'total',
    'tests',
    'test',
    'ignored',
    'passing',
    'failing',
    'errors',
    'error',
    'failures',
    'failure',
    'ok',
    'in',
    'ms',
    's',
  ])
  return tokens.every((token) => {
    const core = token.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '')
    return /^\d+$/.test(core) || allowed.has(core)
  })
}

export function parseTestSummary(lines: string[]): {
  testsPassed: number
  testsFailed: number
  testsSkipped: number
  detected: boolean
  explanation: string
} {
  let nodeBlock: { tests?: number; pass?: number; fail?: number; skipped?: number } = {}
  let djangoRan = 0
  let latest: {
    testsPassed: number
    testsFailed: number
    testsSkipped: number
    detected: boolean
    explanation: string
  } = {
    testsPassed: 0,
    testsFailed: 0,
    testsSkipped: 0,
    detected: false,
    explanation: 'No recognized test summary was found.',
  }

  for (const rawLine of lines) {
    const line = rawLine.replace(/\\[rn]/g, ' ').trim()
    let match = line.match(/^Ran\s+(\d+)\s+tests?\b/i)
    if (match) {
      djangoRan = Number(match[1])
      continue
    }
    if (djangoRan > 0 && /^OK\b/i.test(line)) {
      latest = {
        testsPassed: djangoRan,
        testsFailed: 0,
        testsSkipped: 0,
        detected: true,
        explanation: 'Parsed Django test summary.',
      }
      continue
    }
    match = line.match(/^FAILED\s*\((.*)\)/i)
    if (match && djangoRan > 0) {
      const failures = Number(match[1]?.match(/failures=(\d+)/i)?.[1] ?? 0)
      const errors = Number(match[1]?.match(/errors=(\d+)/i)?.[1] ?? 0)
      const failed = failures + errors
      latest = {
        testsPassed: Math.max(0, djangoRan - failed),
        testsFailed: failed,
        testsSkipped: 0,
        detected: true,
        explanation: 'Parsed Django test summary.',
      }
      continue
    }
    match = line.match(/^# tests\s+(\d+)/i)
    if (match) {
      nodeBlock = { tests: Number(match[1]) }
      continue
    }
    match = line.match(/^# pass\s+(\d+)/i)
    if (match) {
      nodeBlock.pass = Number(match[1])
      latest = {
        testsPassed: nodeBlock.pass,
        testsFailed: nodeBlock.fail ?? 0,
        testsSkipped: nodeBlock.skipped ?? 0,
        detected: true,
        explanation: 'Parsed node:test TAP summary (# tests/# pass/# fail).',
      }
      continue
    }
    match = line.match(/^# fail\s+(\d+)/i)
    if (match) {
      nodeBlock.fail = Number(match[1])
      latest = {
        testsPassed: nodeBlock.pass ?? 0,
        testsFailed: nodeBlock.fail,
        testsSkipped: nodeBlock.skipped ?? 0,
        detected: true,
        explanation: 'Parsed node:test TAP summary (# tests/# pass/# fail).',
      }
      continue
    }
    match = line.match(/^# skipped\s+(\d+)/i)
    if (match) {
      nodeBlock.skipped = Number(match[1])
      latest = {
        testsPassed: nodeBlock.pass ?? 0,
        testsFailed: nodeBlock.fail ?? 0,
        testsSkipped: nodeBlock.skipped,
        detected: true,
        explanation: 'Parsed node:test TAP summary (# tests/# pass/# fail).',
      }
      continue
    }

    if (!isMachineTestSummary(line)) continue

    match = line.match(
      /Tests?\s+(?:(\d+)\s+failed\s*\|\s*)?(\d+)\s+passed(?:\s*\|\s*(\d+)\s+skipped)?\s*\((\d+)\)/i,
    )
    if (match) {
      latest = {
        testsPassed: Number(match[2]),
        testsFailed: Number(match[1] ?? 0),
        testsSkipped: Number(match[3] ?? 0),
        detected: true,
        explanation: 'Parsed Vitest summary.',
      }
      continue
    }

    match = line.match(
      /Tests:\s+(?:(\d+)\s+failed,\s*)?(?:(\d+)\s+passed,\s*)?(?:(\d+)\s+skipped,\s*)?(\d+)\s+total/i,
    )
    if (match) {
      latest = {
        testsPassed: Number(match[2] ?? 0),
        testsFailed: Number(match[1] ?? 0),
        testsSkipped: Number(match[3] ?? 0),
        detected: true,
        explanation: 'Parsed Jest summary.',
      }
      continue
    }

    match = line.match(
      /(?:^|\s)(\d+)\s+passed(?:,\s*(\d+)\s+failed)?(?:,\s*(\d+)\s+skipped)?(?:\s+in\s+[\d.]+s)?/i,
    )
    if (match) {
      latest = {
        testsPassed: Number(match[1]),
        testsFailed: Number(match[2] ?? 0),
        testsSkipped: Number(match[3] ?? 0),
        detected: true,
        explanation: 'Parsed pytest-style summary.',
      }
    }
  }
  return latest
}

export function safeJson<T>(value: string, fallback: T): T {
  return parseJson(value, fallback)
}
