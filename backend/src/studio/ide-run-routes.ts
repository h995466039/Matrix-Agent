/**
 * Matrix Studio controlled IDE test / debug execution API.
 *
 * Routes (all under the API prefix, project-scoped like the workbench):
 *   GET  /studio/projects/:projectId/ide/config?conversationId=&worktreeId=
 *   PUT  /studio/projects/:projectId/ide/config        (+ Idempotency-Key, operator)
 *   POST /studio/projects/:projectId/ide/runs          (+ Idempotency-Key, operator)
 *   GET  /studio/projects/:projectId/ide/runs?limit=&kind=&conversationId=
 *   GET  /studio/projects/:projectId/ide/runs/:runId?after=
 *   POST /studio/projects/:projectId/ide/runs/:runId/cancel (+ Idempotency-Key, operator)
 *   GET  /studio/projects/:projectId/ide/runs/:runId/debug (operator)
 *   POST /studio/projects/:projectId/ide/runs/:runId/debug/actions (+ Idempotency-Key, operator)
 *
 * This surface is operator/UI initiated only. It is never registered as a
 * model/MCP tool. Commands are detected from real project files or stored as
 * explicit executable+argv arrays (no shell strings are interpreted):
 *   - package.json scripts.test / test:*  -> npm run <script> (shell false)
 *   - pyproject.toml / pytest.ini / tests -> python -m pytest
 *   - go.mod                              -> go test ./...
 *   - Cargo.toml                          -> cargo test
 *   - custom commands stored per project  -> explicit executable + args
 *
 * Debug sessions are real Node Inspector child processes
 * (`node --inspect-brk=127.0.0.1:<port> <entry>`). They expose stdout/stderr
 * and the inspector ws:// endpoint. The operator-only debug routes under
 * `/runs/:runId/debug` attach the embedded CDP-over-WebSocket debugger
 * (see ide-debug.ts) for breakpoints, pause/resume, stepping, call stacks,
 * scopes and expression evaluation. This is Node Inspector/CDP, not DAP.
 *
 * Process safety:
 *   - cwd is the project root or a controlled linked worktree that belongs to
 *     the project and lives inside the project's worktree_root.
 *   - env is filtered through sanitizeChildProcessEnv() so control-plane
 *     tokens, Studio provider keys and secret-looking variables never leak.
 *   - output is bounded (tail retention) with incremental `after` offsets.
 *   - every child process tree is terminated on cancel, timeout and shutdown.
 */
import fs from 'node:fs'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import type { ChildProcess } from 'node:child_process'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import crossSpawn from 'cross-spawn'
import { z } from 'zod'
import type { RelayDatabase } from '../db.js'
import { resolveHarnessCommand } from '../command-resolver.js'
import { ApiError, notFound } from '../errors.js'
import { sanitizeChildProcessEnv, terminateProcessTree } from '../process.js'
import { ok, parseWith } from '../routes/helpers.js'
import type { RelayServices } from '../routes/types.js'
import { countTestCases, parseTestCases } from '../test-parser.js'
import { isInside, makeId, nowIso, parseJson, sha256 } from '../util.js'
import { requireStudioConversationRow, withStudioIdempotency } from './http.js'
import { conversationProject } from './conversation-worktree.js'
import {
  IDE_DEBUG_LIMITATIONS,
  StudioIdeDebugManager,
  ideDebugActionSchema,
  type IdeDebugTarget,
} from './ide-debug.js'
import { readGitWorktreeList, sameWorktreePath, worktreeIdForPath } from './worktree-routes.js'

export const IDE_RUN_LIMITS = {
  defaultTimeoutMs: 300_000,
  debugDefaultTimeoutMs: 3_600_000,
  minTimeoutMs: 100,
  maxTimeoutMs: 3_600_000,
  defaultMaxOutputBytes: 256 * 1024,
  maxActiveRunsPerProject: 4,
  maxActiveRunsTotal: 8,
  defaultHistoryLimit: 20,
  maxHistoryLimit: 50,
  maxCustomCommands: 20,
  maxConfigFileBytes: 512 * 1024,
} as const

const MAX_OUTPUT_RENDER_CHARS = 240_000
const MAX_CONFIG_SCAN_FILES = 300
const ANSI_PATTERN = /\u001b\[[0-9;?]*[ -/]*[@-~]/g

const DEBUG_LIMITATIONS = IDE_DEBUG_LIMITATIONS

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

/** Additive tables owned by the IDE runner; safe to call on every startup/test. */
export function ensureStudioIdeSchema(db: RelayDatabase): void {
  db.exec(`
CREATE TABLE IF NOT EXISTS studio_ide_test_runs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  conversation_id TEXT,
  worktree_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('test','debug')),
  source TEXT NOT NULL DEFAULT 'detected',
  candidate_id TEXT,
  label TEXT NOT NULL,
  command TEXT NOT NULL,
  args_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL CHECK (status IN ('queued','running','passed','failed','canceled','timed_out')),
  exit_code INTEGER,
  signal TEXT,
  output TEXT NOT NULL DEFAULT '',
  output_dropped_chars INTEGER NOT NULL DEFAULT 0,
  output_total_chars INTEGER NOT NULL DEFAULT 0,
  output_truncated INTEGER NOT NULL DEFAULT 0,
  summary_json TEXT,
  inspector_json TEXT,
  duration_ms INTEGER,
  timeout_ms INTEGER NOT NULL,
  error_message TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  ended_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_studio_ide_runs_project_created
  ON studio_ide_test_runs(project_id, created_at DESC, id);
CREATE INDEX IF NOT EXISTS idx_studio_ide_runs_conversation
  ON studio_ide_test_runs(conversation_id, created_at DESC, id);
CREATE INDEX IF NOT EXISTS idx_studio_ide_runs_status
  ON studio_ide_test_runs(status);

CREATE TABLE IF NOT EXISTS studio_ide_project_configs (
  project_id TEXT PRIMARY KEY,
  custom_commands_json TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL
);
`)
}

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type IdeRunKind = 'test' | 'debug'
export type IdeRunStatus = 'queued' | 'running' | 'passed' | 'failed' | 'canceled' | 'timed_out'

export interface IdeTestCandidate {
  id: string
  source: string
  label: string
  command: string
  args: string[]
  scriptName?: string
}

export interface IdeDebugCandidate {
  id: string
  source: string
  label: string
  runtime: 'node-inspector'
  entry: string
  argsPreview: string[]
}

export interface IdeCustomCommand {
  id: string
  name: string
  command: string
  args: string[]
}

export interface IdeRootView {
  kind: 'project' | 'worktree'
  worktreeId: string | null
  label: string
}

export interface IdeProjectConfigView {
  projectId: string
  root: IdeRootView
  testCandidates: IdeTestCandidate[]
  debugCandidates: IdeDebugCandidate[]
  customCommands: IdeCustomCommand[]
  detection: {
    languages: string[]
    files: string[]
  }
  limits: {
    defaultTimeoutMs: number
    debugDefaultTimeoutMs: number
    maxTimeoutMs: number
    maxOutputBytes: number
  }
  debug: {
    runtime: 'node-inspector'
    limitations: string[]
  }
}

export interface IdeTestSummary {
  passed: number
  failed: number
  skipped: number
  total: number
  source: 'cases' | 'summary'
}

export interface IdeInspectorInfo {
  host: string
  port: number
  url: string
  protocol: 'inspector'
}

export interface IdeRunSnapshot {
  id: string
  projectId: string
  conversationId: string | null
  worktreeId: string | null
  root: IdeRootView
  kind: IdeRunKind
  source: string
  candidateId: string | null
  label: string
  command: string
  args: string[]
  displayCommand: string
  status: IdeRunStatus
  exitCode: number | null
  signal: string | null
  durationMs: number | null
  timeoutMs: number
  createdAt: string
  startedAt: string | null
  endedAt: string | null
  /** Full capped output, or the delta after `after` when that query was supplied. */
  output: string
  /** Pass this as `after` on the next poll. */
  nextOffset: number
  /** True when the client must replace its local buffer with `output`. */
  reset: boolean
  truncated: boolean
  outputTotalChars: number
  summary: IdeTestSummary | null
  inspector: IdeInspectorInfo | null
  errorMessage: string | null
  limitations: string[]
}

export interface IdeRunManagerOptions {
  maxOutputBytes?: number
  defaultTimeoutMs?: number
  debugDefaultTimeoutMs?: number
  maxTimeoutMs?: number
  maxActiveRunsPerProject?: number
  maxActiveRunsTotal?: number
}

export interface IdeGetRunOptions {
  after?: number
}

// ---------------------------------------------------------------------------
// Internal types
// ---------------------------------------------------------------------------

interface ProjectRow {
  id: string
  code: string
  name: string
  path: string
  worktree_root: string | null
}

interface ResolvedRoot {
  project: ProjectRow
  projectRoot: string
  worktreeId: string | null
  rootReal: string
  rootLabel: string
}

type StoredCustomCommand = IdeCustomCommand

interface PackageInfo {
  scripts: Array<{ name: string }>
  main: string | null
}

interface RunRow {
  id: string
  project_id: string
  conversation_id: string | null
  worktree_id: string | null
  kind: string
  source: string
  candidate_id: string | null
  label: string
  command: string
  args_json: string
  status: string
  exit_code: number | null
  signal: string | null
  output: string
  output_dropped_chars: number
  output_total_chars: number
  output_truncated: number
  summary_json: string | null
  inspector_json: string | null
  duration_ms: number | null
  timeout_ms: number
  error_message: string | null
  created_at: string
  started_at: string | null
  ended_at: string | null
}

interface ActiveRun {
  id: string
  projectId: string
  conversationId: string | null
  worktreeId: string | null
  rootReal: string
  kind: IdeRunKind
  source: string
  candidateId: string | null
  label: string
  command: string
  args: string[]
  status: IdeRunStatus
  exitCode: number | null
  signal: string | null
  durationMs: number | null
  timeoutMs: number
  createdAt: string
  startedAt: string
  endedAt: string | null
  summary: IdeTestSummary | null
  inspector: IdeInspectorInfo | null
  errorMessage: string | null
  output: TailCharBuffer
  decoders: { stdout: StringDecoder; stderr: StringDecoder }
  inspectorProbe: string
  child: ChildProcess | null
  timer: NodeJS.Timeout | null
  cancelRequested: boolean
  timedOut: boolean
  shutdownRequested: boolean
  finished: boolean
  completion: Promise<void>
  resolveCompletion: () => void
}

function isActiveStatus(status: string): boolean {
  return status === 'queued' || status === 'running'
}

// ---------------------------------------------------------------------------
// Bounded output buffer (tail retention with monotonic character offsets)
// ---------------------------------------------------------------------------

/**
 * Keeps the last `maxBytes` UTF-8 bytes of combined output. `droppedChars` is
 * the number of characters evicted from the front and `emittedChars` is the
 * total number of characters ever appended. Stream coordinates are
 * [droppedChars, emittedChars); a client offset older than droppedChars gets a
 * reset with the whole current tail.
 */
export class TailCharBuffer {
  private text = ''
  private droppedChars = 0
  private emittedChars = 0
  private byteLength = 0

  constructor(private readonly maxBytes: number) {}

  append(chunk: string): void {
    if (!chunk) return
    this.text += chunk
    this.emittedChars += chunk.length
    this.byteLength += Buffer.byteLength(chunk, 'utf8')
    if (this.byteLength <= this.maxBytes) return
    const excess = this.byteLength - this.maxBytes
    let dropChars = 0
    let removedBytes = 0
    while (dropChars < this.text.length && removedBytes < excess) {
      const code = this.text.charCodeAt(dropChars)
      let width = 1
      if (code >= 0xd800 && code <= 0xdbff && dropChars + 1 < this.text.length) width = 2
      const piece = this.text.slice(dropChars, dropChars + width)
      removedBytes += Buffer.byteLength(piece, 'utf8')
      dropChars += width
    }
    this.text = this.text.slice(dropChars)
    this.droppedChars += dropChars
    this.byteLength = Math.max(0, this.byteLength - removedBytes)
  }

  get buffer(): string {
    return this.text
  }

  get dropped(): number {
    return this.droppedChars
  }

  get emitted(): number {
    return this.emittedChars
  }

  get truncated(): boolean {
    return this.droppedChars > 0
  }

  get bytes(): number {
    return this.byteLength
  }

  fullText(): string {
    return this.text
  }

  view(after?: number): { output: string; nextOffset: number; reset: boolean } {
    const end = this.emittedChars
    if (after === undefined) {
      return { output: this.text, nextOffset: end, reset: false }
    }
    if (after > end || after < this.droppedChars) {
      return { output: this.text, nextOffset: end, reset: true }
    }
    return {
      output: this.text.slice(after - this.droppedChars),
      nextOffset: end,
      reset: false,
    }
  }

  static fromPersisted(text: string, droppedChars: number, totalChars: number): TailCharBuffer {
    const buffer = new TailCharBuffer(Math.max(1, Buffer.byteLength(text, 'utf8')))
    buffer.text = text
    const dropped = Math.max(0, Math.trunc(droppedChars))
    buffer.droppedChars = dropped
    buffer.emittedChars = Math.max(dropped + text.length, Math.trunc(totalChars))
    buffer.byteLength = Buffer.byteLength(text, 'utf8')
    return buffer
  }
}

// ---------------------------------------------------------------------------
// Summary parsing
// ---------------------------------------------------------------------------

/** Parse structured pass/fail counts from common JS/Python test runner output. */
export function summarizeTestOutput(output: string): IdeTestSummary | null {
  const clean = output.replace(ANSI_PATTERN, '')
  const lines = clean.split(/\r?\n/).map((line) => line.trim())
  const tail = lines.slice(-80)

  // node:test TAP footer (`# tests 5` / `# pass 4`) and spec reporter (`ℹ tests 5`).
  {
    const counts: Record<string, number> = {}
    for (const line of tail) {
      const match = /^(?:#|ℹ)\s+(tests|pass|fail|cancelled|skipped|todo)\s+(\d+)\s*$/.exec(line)
      if (match) counts[match[1]!] = Number(match[2])
    }
    if (counts.tests !== undefined && (counts.pass !== undefined || counts.fail !== undefined)) {
      const failed = counts.fail ?? 0
      const skipped = (counts.skipped ?? 0) + (counts.cancelled ?? 0) + (counts.todo ?? 0)
      const total = counts.tests
      const passed = counts.pass ?? Math.max(0, total - failed - skipped)
      return { passed, failed, skipped, total, source: 'summary' }
    }
  }

  // Jest / Vitest: `Tests: 1 failed, 2 passed, 3 total`
  for (let index = tail.length - 1; index >= 0; index -= 1) {
    const line = tail[index]!
    if (!/^Tests:/.test(line)) continue
    const parsed = new Map<string, number>()
    const pattern = /(\d+)\s+(failed|passed|skipped|todo|total)/g
    let match: RegExpExecArray | null
    while ((match = pattern.exec(line)) !== null) {
      parsed.set(match[2]!, Number(match[1]))
    }
    if (parsed.size > 0 && (parsed.has('failed') || parsed.has('passed'))) {
      const failed = parsed.get('failed') ?? 0
      const passed = parsed.get('passed') ?? 0
      const skipped = (parsed.get('skipped') ?? 0) + (parsed.get('todo') ?? 0)
      const total = parsed.get('total') ?? passed + failed + skipped
      return { passed, failed, skipped, total, source: 'summary' }
    }
  }

  // Mocha: `2 passing` / `1 failing` / `1 pending`
  {
    let passed: number | null = null
    let failed: number | null = null
    let skipped: number | null = null
    for (const line of tail) {
      let match = /^(\d+)\s+passing\b/.exec(line)
      if (match) passed = Number(match[1])
      match = /^(\d+)\s+failing\b/.exec(line)
      if (match) failed = Number(match[1])
      match = /^(\d+)\s+pending\b/.exec(line)
      if (match) skipped = Number(match[1])
    }
    if (passed !== null || failed !== null) {
      const p = passed ?? 0
      const f = failed ?? 0
      const s = skipped ?? 0
      return { passed: p, failed: f, skipped: s, total: p + f + s, source: 'summary' }
    }
  }

  // pytest summary: `=== 1 failed, 2 passed in 0.12s ===` or `1 passed in 0.01s`
  for (let index = tail.length - 1; index >= 0; index -= 1) {
    const line = tail[index]!
    if (!/\bin\s+[\d.]+\s*s\b/.test(line)) continue
    if (!/(?:passed|failed|errors?|skipped|xfailed|xpassed)/.test(line)) continue
    const parsed = new Map<string, number>()
    const pattern = /(\d+)\s+(passed|failed|skipped|errors?|xfailed|xpassed)\b/g
    let match: RegExpExecArray | null
    while ((match = pattern.exec(line)) !== null) {
      const key = match[2]!.replace(/s$/, '')
      parsed.set(key, Number(match[1]))
    }
    if (parsed.size === 0) continue
    const failed = (parsed.get('failed') ?? 0) + (parsed.get('error') ?? 0)
    const passed = (parsed.get('passed') ?? 0) + (parsed.get('xpassed') ?? 0)
    const skipped = (parsed.get('skipped') ?? 0) + (parsed.get('xfailed') ?? 0)
    if (failed + passed + skipped === 0) continue
    return { passed, failed, skipped, total: passed + failed + skipped, source: 'summary' }
  }

  // Fall back to individual test-case lines (TAP, go test -v, cargo test, ...).
  const cases = parseTestCases(clean.split(/\r?\n/))
  if (cases.length > 0) {
    const counts = countTestCases(cases)
    return {
      passed: counts.passed,
      failed: counts.failed,
      skipped: counts.skipped,
      total: cases.length,
      source: 'cases',
    }
  }
  return null
}

// ---------------------------------------------------------------------------
// Detection helpers
// ---------------------------------------------------------------------------

const SCRIPT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,63}$/

const BLOCKED_EXECUTABLES = new Set([
  'cmd',
  'cmd.exe',
  'powershell',
  'powershell.exe',
  'pwsh',
  'pwsh.exe',
  'bash',
  'bash.exe',
  'sh',
  'sh.exe',
  'zsh',
  'fish',
  'wscript',
  'wscript.exe',
  'cscript',
  'cscript.exe',
  'mshta',
  'mshta.exe',
  'rundll32',
  'rundll32.exe',
  'regsvr32',
  'regsvr32.exe',
  'certutil',
  'certutil.exe',
  'bitsadmin',
  'bitsadmin.exe',
  'conhost',
  'conhost.exe',
])

const EXECUTABLE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

const PYTHON_TEST_FILE = /^(?:test_.+|.+_test)\.py$/
const JS_ENTRY_EXTENSIONS = ['.js', '.mjs', '.cjs']

function readInsideText(rootReal: string, relative: string): string | null {
  const normalized = normalizeRelativePath(relative)
  if (!normalized) return null
  const candidate = path.resolve(rootReal, ...normalized.split('/'))
  if (!isInside(rootReal, candidate)) return null
  try {
    const lstat = fs.lstatSync(candidate)
    if (!lstat.isFile() && !lstat.isSymbolicLink()) return null
    const real = fs.realpathSync.native(candidate)
    if (!isInside(rootReal, real)) return null
    const stat = fs.statSync(real)
    if (!stat.isFile() || stat.size > IDE_RUN_LIMITS.maxConfigFileBytes) return null
    return fs.readFileSync(real, 'utf8')
  } catch {
    return null
  }
}

function fileExistsInside(rootReal: string, relative: string): boolean {
  const normalized = normalizeRelativePath(relative)
  if (!normalized) return false
  const candidate = path.resolve(rootReal, ...normalized.split('/'))
  if (!isInside(rootReal, candidate)) return false
  try {
    const real = fs.realpathSync.native(candidate)
    if (!isInside(rootReal, real)) return false
    const stat = fs.statSync(real)
    return stat.isFile()
  } catch {
    return false
  }
}

function directoryExistsInside(rootReal: string, relative: string): boolean {
  const normalized = normalizeRelativePath(relative)
  if (!normalized) return false
  const candidate = path.resolve(rootReal, ...normalized.split('/'))
  if (!isInside(rootReal, candidate)) return false
  try {
    const lstat = fs.lstatSync(candidate)
    if (!lstat.isDirectory() || lstat.isSymbolicLink()) return false
    const real = fs.realpathSync.native(candidate)
    return isInside(rootReal, real)
  } catch {
    return false
  }
}

/** Normalize a repo-relative path to POSIX form; reject absolute paths and `..`. */
function normalizeRelativePath(raw: string): string | null {
  let value = raw.trim().replace(/\\/g, '/')
  if (!value || value.length > 300 || value.includes('\0')) return null
  if (value.startsWith('./')) value = value.slice(2)
  if (!value || value.startsWith('/') || value.startsWith('~') || /^[A-Za-z]:/.test(value)) return null
  const segments = value.split('/')
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..' || /[\x00-\x1f]/.test(segment)) return null
  }
  return segments.join('/')
}

function readPackageInfo(rootReal: string): PackageInfo {
  const text = readInsideText(rootReal, 'package.json')
  if (!text) return { scripts: [], main: null }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { scripts: [], main: null }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { scripts: [], main: null }
  const record = parsed as Record<string, unknown>
  const scripts: Array<{ name: string }> = []
  if (record.scripts && typeof record.scripts === 'object' && !Array.isArray(record.scripts)) {
    for (const name of Object.keys(record.scripts as Record<string, unknown>)) {
      if (name.length > 64 || !SCRIPT_NAME_PATTERN.test(name) || name.includes('..')) continue
      if (name === 'test' || name.startsWith('test:')) scripts.push({ name })
    }
  }
  scripts.sort((left, right) => {
    if (left.name === right.name) return 0
    if (left.name === 'test') return -1
    if (right.name === 'test') return 1
    return left.name.localeCompare(right.name)
  })
  const main = typeof record.main === 'string' ? record.main : null
  return { scripts, main }
}

function hasPythonTestFiles(rootReal: string): boolean {
  if (!directoryExistsInside(rootReal, 'tests')) return false
  const base = path.join(rootReal, 'tests')
  const queue: Array<{ dir: string; depth: number }> = [{ dir: base, depth: 0 }]
  let visited = 0
  while (queue.length > 0 && visited < MAX_CONFIG_SCAN_FILES) {
    const current = queue.shift()!
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(current.dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      visited += 1
      if (visited > MAX_CONFIG_SCAN_FILES) break
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        if (current.depth >= 4) continue
        if (entry.name.startsWith('.') || entry.name === '__pycache__' || entry.name === 'node_modules') continue
        queue.push({ dir: path.join(current.dir, entry.name), depth: current.depth + 1 })
      } else if (entry.isFile() && PYTHON_TEST_FILE.test(entry.name)) {
        return true
      }
    }
  }
  return false
}

function validateCustomCommands(
  raw: Array<{ name: string; command: string; args?: string[] }>,
): StoredCustomCommand[] {
  if (raw.length > IDE_RUN_LIMITS.maxCustomCommands) {
    throw new ApiError(
      400,
      'VALIDATION_ERROR',
      `自定义命令最多 ${IDE_RUN_LIMITS.maxCustomCommands} 条。`,
      `At most ${IDE_RUN_LIMITS.maxCustomCommands} custom commands are allowed.`,
      { field: 'customCommands' },
    )
  }
  const seenIds = new Set<string>()
  const commands: StoredCustomCommand[] = []
  for (const entry of raw) {
    const name = entry.name.trim()
    const command = entry.command.trim()
    const args = (entry.args ?? []).map((arg) => String(arg))
    if (!name || name.length > 80 || /[\x00-\x1f]/.test(name)) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        '自定义命令名称必须是 1-80 个字符的可见文本。',
        'A custom command name must be 1-80 visible characters.',
        { field: 'customCommands.name' },
      )
    }
    if (!EXECUTABLE_PATTERN.test(command) || BLOCKED_EXECUTABLES.has(command.toLowerCase())) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        '自定义命令只能使用裸可执行文件名（如 node、npm、pytest），不允许路径、shell 或脚本宿主。',
        'Custom commands must use a bare executable name (e.g. node, npm, pytest); paths, shells and script hosts are rejected.',
        { field: 'customCommands.command', command },
      )
    }
    if (args.length > 32) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        '自定义命令最多 32 个参数。',
        'Custom commands accept at most 32 arguments.',
        { field: 'customCommands.args' },
      )
    }
    for (const arg of args) {
      if (arg.length > 400 || /[\x00\r\n]/.test(arg)) {
        throw new ApiError(
          400,
          'VALIDATION_ERROR',
          '自定义命令参数不能包含控制字符或换行，且每个参数不超过 400 个字符。',
          'Custom command arguments must not contain control characters or newlines and are limited to 400 characters.',
          { field: 'customCommands.args' },
        )
      }
    }
    const id = `custom-${sha256(JSON.stringify([name, command, args])).slice(0, 10)}`
    if (seenIds.has(id)) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        '自定义命令重复，请修改名称或参数。',
        'Duplicate custom command; change the name or arguments.',
        { field: 'customCommands' },
      )
    }
    seenIds.add(id)
    commands.push({ id, name, command, args })
  }
  return commands
}

function buildTestCandidates(
  rootReal: string,
  customCommands: StoredCustomCommand[],
): {
  candidates: IdeTestCandidate[]
  languages: string[]
  files: string[]
} {
  const candidates: IdeTestCandidate[] = []
  const languages: string[] = []
  const files: string[] = []
  const seenIds = new Set<string>()
  const push = (candidate: IdeTestCandidate): void => {
    if (seenIds.has(candidate.id)) return
    seenIds.add(candidate.id)
    candidates.push(candidate)
  }

  const pkg = readPackageInfo(rootReal)
  if (fileExistsInside(rootReal, 'package.json')) {
    files.push('package.json')
    if (pkg.scripts.length > 0) {
      languages.push('node')
      // Limit fan-out so a pathological package.json cannot flood the picker.
      for (const script of pkg.scripts.slice(0, 24)) {
        push({
          id: `npm:${script.name}`,
          source: 'package.json',
          label: `npm run ${script.name}`,
          command: 'npm',
          args: ['run', script.name],
          scriptName: script.name,
        })
      }
    }
  }

  const pyproject = readInsideText(rootReal, 'pyproject.toml')
  const pytestIni = readInsideText(rootReal, 'pytest.ini')
  const toxIni = readInsideText(rootReal, 'tox.ini')
  let pythonSource: string | null = null
  if (pytestIni !== null) {
    pythonSource = 'pytest.ini'
    files.push('pytest.ini')
  } else if (pyproject !== null) {
    files.push('pyproject.toml')
    pythonSource = 'pyproject.toml'
  } else if (toxIni !== null && /^\s*\[pytest\]/m.test(toxIni)) {
    pythonSource = 'tox.ini'
    files.push('tox.ini')
  } else if (hasPythonTestFiles(rootReal)) {
    pythonSource = 'tests/'
    files.push('tests/')
  }
  if (pythonSource) {
    if (!languages.includes('python')) languages.push('python')
    push({
      id: 'pytest',
      source: pythonSource,
      label: 'python -m pytest',
      command: 'python',
      args: ['-m', 'pytest'],
    })
  }

  if (fileExistsInside(rootReal, 'go.mod')) {
    files.push('go.mod')
    languages.push('go')
    push({
      id: 'go:test',
      source: 'go.mod',
      label: 'go test ./...',
      command: 'go',
      args: ['test', './...'],
    })
  }

  if (fileExistsInside(rootReal, 'Cargo.toml')) {
    files.push('Cargo.toml')
    languages.push('rust')
    push({
      id: 'cargo:test',
      source: 'Cargo.toml',
      label: 'cargo test',
      command: 'cargo',
      args: ['test'],
    })
  }

  for (const custom of customCommands) {
    push({
      id: `custom:${custom.id}`,
      source: 'custom',
      label: custom.name,
      command: custom.command,
      args: [...custom.args],
    })
  }

  return { candidates, languages, files }
}

function resolveMainEntry(rootReal: string, main: string | null): string | null {
  if (!main) return null
  const base = normalizeRelativePath(main)
  if (!base) return null
  const tries = [base]
  if (!path.posix.extname(base)) {
    tries.push(`${base}.js`, `${base}/index.js`)
  }
  for (const candidate of tries) {
    const ext = path.posix.extname(candidate).toLowerCase()
    if (!JS_ENTRY_EXTENSIONS.includes(ext)) continue
    if (candidate.startsWith('-') || candidate.split('/').some((segment) => segment.startsWith('-'))) continue
    if (fileExistsInside(rootReal, candidate)) return candidate
  }
  return null
}

function buildDebugCandidates(rootReal: string): IdeDebugCandidate[] {
  const pkg = readPackageInfo(rootReal)
  const candidates: IdeDebugCandidate[] = []
  const seenEntries = new Set<string>()
  const push = (entry: string, source: string): void => {
    if (seenEntries.has(entry)) return
    seenEntries.add(entry)
    candidates.push({
      id: `debug:${entry}`,
      source,
      label: `node --inspect-brk ${entry}`,
      runtime: 'node-inspector',
      entry,
      argsPreview: ['--inspect-brk=127.0.0.1:<port>', entry],
    })
  }

  // Only scripts that are exactly `node <file.js|mjs|cjs>` are mapped to an
  // explicit Node entry + `--inspect-brk`; arbitrary shell scripts are ignored.
  if (fileExistsInside(rootReal, 'package.json')) {
    const text = readInsideText(rootReal, 'package.json')
    const parsed = parseJson<Record<string, unknown> | null>(text, null)
    const scripts =
      parsed && typeof parsed.scripts === 'object' && parsed.scripts !== null && !Array.isArray(parsed.scripts)
        ? (parsed.scripts as Record<string, unknown>)
        : {}
    for (const name of Object.keys(scripts)) {
      const value = scripts[name]
      if (typeof value !== 'string') continue
      const match = /^node\s+([A-Za-z0-9_./\\-]+\.(?:js|mjs|cjs))\s*$/.exec(value.trim())
      if (!match) continue
      const entry = normalizeRelativePath(match[1]!)
      // Entry paths are passed to Node as argv, so never allow a leading dash
      // that Node could interpret as another option.
      if (!entry || entry.split('/').some((segment) => segment.startsWith('-'))) continue
      if (!fileExistsInside(rootReal, entry)) continue
      push(entry, `package.json scripts.${name}`)
      if (candidates.length >= 12) break
    }
  }

  const mainEntry = resolveMainEntry(rootReal, pkg.main)
  if (mainEntry) push(mainEntry, 'package.json main')

  for (const entry of [
    'index.js',
    'server.js',
    'app.js',
    'main.js',
    'src/index.js',
    'src/server.js',
    'src/app.js',
    'src/main.js',
    'dist/index.js',
    'dist/server.js',
    'dist/main.js',
    'build/index.js',
    'build/server.js',
  ]) {
    if (candidates.length >= 16) break
    if (fileExistsInside(rootReal, entry)) push(entry, 'detected entry')
  }

  return candidates
}

/** Detect test and debug candidates from real files in `rootReal`. */
export function detectProjectIdeConfig(
  rootReal: string,
  customCommands: StoredCustomCommand[] = [],
): {
  testCandidates: IdeTestCandidate[]
  debugCandidates: IdeDebugCandidate[]
  languages: string[]
  files: string[]
} {
  const tests = buildTestCandidates(rootReal, customCommands)
  return {
    testCandidates: tests.candidates,
    debugCandidates: buildDebugCandidates(rootReal),
    languages: tests.languages,
    files: tests.files,
  }
}

// ---------------------------------------------------------------------------
// Display helpers
// ---------------------------------------------------------------------------

function quoteDisplayArg(value: string): string {
  if (value === '') return '""'
  if (/^[A-Za-z0-9_./:=@%+-]+$/.test(value)) return value
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

export function formatDisplayCommand(command: string, args: string[]): string {
  return [command, ...args].map(quoteDisplayArg).join(' ')
}

function rootView(worktreeId: string | null, project: ProjectRow): IdeRootView {
  return worktreeId
    ? { kind: 'worktree', worktreeId, label: `worktree ${worktreeId}` }
    : { kind: 'project', worktreeId: null, label: `project ${project.code}` }
}

function parseInspectorUrl(text: string): IdeInspectorInfo | null {
  const match = /Debugger listening on (ws:\/\/[^\s]+)/.exec(text)
  if (!match) return null
  const rawUrl = match[1]!.replace(/[),.;]+$/, '')
  try {
    const parsed = new URL(rawUrl)
    const port = Number(parsed.port)
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return null
    const host = parsed.hostname
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]' && host !== '::1') return null
    return { host, port, url: rawUrl, protocol: 'inspector' }
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// Repository / worktree scoping
// ---------------------------------------------------------------------------

function readDbEnv(services: RelayServices): { worktreesRoot: string; allowedWorktreeRoots: string[] } {
  const raw = (services as { env?: Partial<RelayServices['env']> }).env
  const worktreesRoot = path.resolve(raw?.worktreesRoot ?? path.join(process.cwd(), '.relay-worktrees'))
  const configured = (raw?.allowedWorktreeRoots ?? []).map((entry) => path.resolve(entry))
  const allowedWorktreeRoots = configured.length > 0 ? configured : [worktreesRoot]
  if (!allowedWorktreeRoots.some((entry) => sameWorktreePath(entry, worktreesRoot))) {
    allowedWorktreeRoots.push(worktreesRoot)
  }
  return { worktreesRoot, allowedWorktreeRoots }
}

function canonicalizeLenient(value: string): string {
  try {
    return fs.realpathSync.native(path.resolve(value))
  } catch {
    return path.resolve(value)
  }
}

function loadProject(db: RelayDatabase, projectId: string): { project: ProjectRow; projectRoot: string } {
  const project = db
    .prepare('SELECT id, code, name, path, worktree_root FROM projects WHERE id = ?')
    .get(projectId) as unknown as ProjectRow | undefined
  if (!project) throw notFound('项目', projectId)
  let projectRoot: string
  try {
    projectRoot = fs.realpathSync.native(path.resolve(project.path))
    if (!fs.statSync(projectRoot).isDirectory()) throw new Error('not a directory')
  } catch {
    throw new ApiError(
      404,
      'RESOURCE_NOT_FOUND',
      `项目 ${project.code} 的本地路径不存在或不可用。`,
      `The local path for project ${project.code} is missing or unavailable.`,
      { projectId: project.id },
    )
  }
  return { project, projectRoot }
}

function worktreePathNotAllowed(
  message: string,
  messageEn: string,
  details: Record<string, unknown>,
): ApiError {
  return new ApiError(403, 'PATH_NOT_ALLOWED', message, messageEn, details)
}

function requireConversationScope(
  db: RelayDatabase,
  conversationId: string,
  projectId: string,
  options: { requireWritable?: boolean } = {},
): void {
  const conversation = requireStudioConversationRow(db, conversationId)
  const member = db
    .prepare(
      'SELECT 1 AS ok FROM work_conversation_members WHERE work_conversation_id = ? AND project_id = ?',
    )
    .get(conversationId, projectId) as { ok: number } | undefined
  if (!member) {
    throw new ApiError(
      422,
      'TARGET_SCOPE_MISMATCH',
      `项目 ${projectId} 不在会话 ${conversationId} 的范围内。`,
      `Project ${projectId} is outside conversation ${conversationId}.`,
      { conversationId, projectId },
    )
  }
  if (options.requireWritable && conversation.state !== 'active' && conversation.state !== 'paused') {
    throw new ApiError(
      409,
      'CONVERSATION_READ_ONLY',
      '会话已取消或归档，不能启动测试或调试运行。',
      'The conversation is read-only and cannot start test or debug runs.',
      { conversationId, state: conversation.state },
    )
  }
}

async function resolveControlledRoot(
  db: RelayDatabase,
  services: RelayServices,
  projectId: string,
  input: { conversationId?: string; worktreeId?: string },
  options: { requireWritableConversation?: boolean } = {},
): Promise<ResolvedRoot> {
  const { project, projectRoot } = loadProject(db, projectId)
  const conversationId = input.conversationId?.trim() || undefined
  if (conversationId) {
    requireConversationScope(db, conversationId, projectId, {
      requireWritable: options.requireWritableConversation === true,
    })
  }
  const rawWorktreeId = input.worktreeId?.trim() ||
    (conversationId ? conversationProject(db, conversationId, projectId).worktreeId : '')
  if (!rawWorktreeId || rawWorktreeId === 'main') {
    return {
      project,
      projectRoot,
      worktreeId: null,
      rootReal: projectRoot,
      rootLabel: rootView(null, project).label,
    }
  }
  if (rawWorktreeId.length > 128 || /[\\/]/.test(rawWorktreeId) || rawWorktreeId.includes('..') || rawWorktreeId.includes('\0')) {
    throw worktreePathNotAllowed(
      'worktreeId 不是有效的受控工作树标识。',
      'worktreeId is not a valid controlled worktree identifier.',
      { projectId, worktreeId: rawWorktreeId },
    )
  }

  let candidate: string | null = null
  if (conversationId) {
    const binding = db
      .prepare(
        `SELECT worktree_path FROM harness_bindings
         WHERE id = ? AND work_conversation_id = ? AND project_id = ?
           AND worktree_path IS NOT NULL AND worktree_path <> ''`,
      )
      .get(rawWorktreeId, conversationId, projectId) as { worktree_path: string } | undefined
    if (binding?.worktree_path) candidate = binding.worktree_path
    if (!candidate) {
      const run = db
        .prepare(
          `SELECT worktree FROM runs
           WHERE id = ? AND project_id = ? AND worktree <> ''
             AND (work_conversation_id = ? OR id IN (
               SELECT run_id FROM run_attempts WHERE work_conversation_id = ?
             ))
           LIMIT 1`,
        )
        .get(rawWorktreeId, projectId, conversationId, conversationId) as { worktree: string } | undefined
      if (run?.worktree) candidate = run.worktree
    }
    if (!candidate) {
      const attempt = db
        .prepare(
          `SELECT worktree FROM run_attempts
           WHERE id = ? AND project_id = ? AND work_conversation_id = ? AND worktree <> ''
           LIMIT 1`,
        )
        .get(rawWorktreeId, projectId, conversationId) as { worktree: string } | undefined
      if (attempt?.worktree) candidate = attempt.worktree
    }
  }
  if (!candidate) {
    // Only linked worktrees reported by the real `git worktree list` of this
    // project are discoverable; arbitrary paths are never taken from requests.
    let entry: { realPath: string; exists: boolean; bare: boolean; prunable: boolean; isMain: boolean } | undefined
    try {
      const entries = await readGitWorktreeList(projectRoot)
      entry = entries.find((item) => !item.isMain && worktreeIdForPath(item.realPath) === rawWorktreeId)
    } catch {
      entry = undefined
    }
    if (
      !entry ||
      !entry.exists ||
      entry.bare ||
      entry.prunable ||
      entry.isMain ||
      !fs.existsSync(path.join(entry.realPath, '.git'))
    ) {
      throw worktreePathNotAllowed(
        '工作树不在当前项目的受控范围内。',
        'The worktree is not controlled by this project.',
        { projectId, worktreeId: rawWorktreeId },
      )
    }
    candidate = entry.realPath
  }

  let real: string
  try {
    real = fs.realpathSync.native(path.resolve(candidate))
    if (!fs.statSync(real).isDirectory()) throw new Error('not a directory')
  } catch {
    throw worktreePathNotAllowed(
      '受控工作树目录不存在或不可用。',
      'The controlled worktree directory is missing or unavailable.',
      { projectId, worktreeId: rawWorktreeId },
    )
  }

  const env = readDbEnv(services)
  const rawRoot = project.worktree_root?.trim()
  const allowedRootValue = rawRoot || env.worktreesRoot
  let allowedRoot: string | null = null
  try {
    allowedRoot = fs.realpathSync.native(path.resolve(allowedRootValue))
  } catch {
    allowedRoot = null
  }
  const envAllowed = env.allowedWorktreeRoots.some((root) => {
    const rootReal = canonicalizeLenient(root)
    return isInside(rootReal, real) && !sameWorktreePath(rootReal, real)
  })
  if (
    !allowedRoot ||
    !isInside(allowedRoot, real) ||
    sameWorktreePath(allowedRoot, real) ||
    sameWorktreePath(projectRoot, real) ||
    isInside(projectRoot, real) ||
    !envAllowed
  ) {
    throw worktreePathNotAllowed(
      '受控工作树必须位于项目 worktree_root 之内，且不能是项目根目录。',
      'The controlled worktree must be inside the project worktree_root and cannot be the project root.',
      { projectId, worktreeId: rawWorktreeId },
    )
  }

  return {
    project,
    projectRoot,
    worktreeId: rawWorktreeId,
    rootReal: real,
    rootLabel: rootView(rawWorktreeId, project).label,
  }
}

// ---------------------------------------------------------------------------
// Run manager
// ---------------------------------------------------------------------------

interface ResolvedLimits {
  maxOutputBytes: number
  defaultTimeoutMs: number
  debugDefaultTimeoutMs: number
  maxTimeoutMs: number
  maxActivePerProject: number
  maxActiveTotal: number
}

function resolveLimits(options: IdeRunManagerOptions): ResolvedLimits {
  const clamp = (value: number | undefined, fallback: number, min: number, max: number): number =>
    typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.trunc(value))) : fallback
  const maxTimeoutMs = clamp(options.maxTimeoutMs, IDE_RUN_LIMITS.maxTimeoutMs, 1000, 24 * 60 * 60_000)
  return {
    maxOutputBytes: clamp(options.maxOutputBytes, IDE_RUN_LIMITS.defaultMaxOutputBytes, 64, 4 * 1024 * 1024),
    defaultTimeoutMs: clamp(options.defaultTimeoutMs, IDE_RUN_LIMITS.defaultTimeoutMs, 100, maxTimeoutMs),
    debugDefaultTimeoutMs: clamp(
      options.debugDefaultTimeoutMs,
      Math.min(IDE_RUN_LIMITS.debugDefaultTimeoutMs, maxTimeoutMs),
      100,
      maxTimeoutMs,
    ),
    maxTimeoutMs,
    maxActivePerProject: clamp(options.maxActiveRunsPerProject, IDE_RUN_LIMITS.maxActiveRunsPerProject, 1, 32),
    maxActiveTotal: clamp(options.maxActiveRunsTotal, IDE_RUN_LIMITS.maxActiveRunsTotal, 1, 64),
  }
}

export class StudioIdeRunManager {
  readonly limits: ResolvedLimits
  private readonly active = new Map<string, ActiveRun>()
  private readonly env: { worktreesRoot: string; allowedWorktreeRoots: string[] }
  private debug: StudioIdeDebugManager | null = null

  constructor(
    private readonly db: RelayDatabase,
    private readonly services: RelayServices,
    options: IdeRunManagerOptions = {},
  ) {
    this.limits = resolveLimits(options)
    this.env = readDbEnv(services)
    ensureStudioIdeSchema(db)
    this.recoverInterruptedRuns()
  }

  /** Attach the embedded CDP debugger manager (called by the route registrar). */
  setDebugManager(debug: StudioIdeDebugManager | null): void {
    this.debug = debug
  }

  private recoverInterruptedRuns(): void {
    try {
      const rows = this.db
        .prepare("SELECT id, started_at FROM studio_ide_test_runs WHERE status IN ('queued','running')")
        .all() as unknown as Array<{ id: string; started_at: string | null }>
      if (rows.length === 0) return
      const now = nowIso()
      const update = this.db.prepare(
        `UPDATE studio_ide_test_runs
         SET status = 'failed', ended_at = ?, duration_ms = ?, error_message = 'server_restarted'
         WHERE id = ? AND status IN ('queued','running')`,
      )
      for (const row of rows) {
        let durationMs: number | null = null
        if (row.started_at) {
          const started = Date.parse(row.started_at)
          const ended = Date.parse(now)
          if (Number.isFinite(started) && Number.isFinite(ended)) durationMs = Math.max(0, ended - started)
        }
        update.run(now, durationMs, row.id)
      }
    } catch {
      // Recovery is best-effort; a fresh schema has no stale rows.
    }
  }

  private loadCustomCommands(projectId: string): StoredCustomCommand[] {
    const row = this.db
      .prepare('SELECT custom_commands_json FROM studio_ide_project_configs WHERE project_id = ?')
      .get(projectId) as { custom_commands_json: string } | undefined
    if (!row) return []
    const parsed = parseJson<unknown>(row.custom_commands_json, [])
    if (!Array.isArray(parsed)) return []
    const commands: StoredCustomCommand[] = []
    for (const entry of parsed) {
      if (!entry || typeof entry !== 'object') continue
      const record = entry as Record<string, unknown>
      if (
        typeof record.id !== 'string' ||
        typeof record.name !== 'string' ||
        typeof record.command !== 'string' ||
        !Array.isArray(record.args)
      ) {
        continue
      }
      const args = record.args.filter((arg): arg is string => typeof arg === 'string')
      commands.push({ id: record.id, name: record.name, command: record.command, args })
    }
    return commands
  }

  async config(
    projectId: string,
    input: { conversationId?: string; worktreeId?: string } = {},
  ): Promise<IdeProjectConfigView> {
    const root = await resolveControlledRoot(this.db, this.services, projectId, input)
    const customCommands = this.loadCustomCommands(projectId)
    const detected = detectProjectIdeConfig(root.rootReal, customCommands)
    return {
      projectId: root.project.id,
      root: rootView(root.worktreeId, root.project),
      testCandidates: detected.testCandidates,
      debugCandidates: detected.debugCandidates,
      customCommands,
      detection: {
        languages: detected.languages,
        files: detected.files,
      },
      limits: {
        defaultTimeoutMs: this.limits.defaultTimeoutMs,
        debugDefaultTimeoutMs: this.limits.debugDefaultTimeoutMs,
        maxTimeoutMs: this.limits.maxTimeoutMs,
        maxOutputBytes: this.limits.maxOutputBytes,
      },
      debug: {
        runtime: 'node-inspector',
        limitations: [...DEBUG_LIMITATIONS],
      },
    }
  }

  updateConfig(
    projectId: string,
    input: { customCommands: Array<{ name: string; command: string; args?: string[] }> },
  ): { projectId: string; customCommands: IdeCustomCommand[] } {
    const { project } = loadProject(this.db, projectId)
    const commands = validateCustomCommands(input.customCommands)
    this.db
      .prepare(
        `INSERT INTO studio_ide_project_configs(project_id, custom_commands_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(project_id) DO UPDATE SET custom_commands_json = excluded.custom_commands_json, updated_at = excluded.updated_at`,
      )
      .run(project.id, JSON.stringify(commands), nowIso())
    return { projectId: project.id, customCommands: commands }
  }

  private assertCapacity(projectId: string): void {
    let total = 0
    let forProject = 0
    for (const run of this.active.values()) {
      if (run.finished) continue
      total += 1
      if (run.projectId === projectId) forProject += 1
    }
    if (forProject >= this.limits.maxActivePerProject) {
      throw new ApiError(
        409,
        'RESOURCE_IN_USE',
        '该项目同时运行中的测试/调试会话已达上限，请先取消或等待完成。',
        'This project already has the maximum number of active test/debug sessions.',
        { projectId, active: forProject, maxActive: this.limits.maxActivePerProject },
      )
    }
    if (total >= this.limits.maxActiveTotal) {
      throw new ApiError(
        409,
        'RESOURCE_IN_USE',
        '测试/调试运行总数已达上限，请先取消或等待完成。',
        'The maximum number of active test/debug sessions has been reached.',
        { active: total, maxActive: this.limits.maxActiveTotal },
      )
    }
  }

  async startRun(
    projectId: string,
    input: {
      kind: IdeRunKind
      candidateId: string
      conversationId?: string
      worktreeId?: string
      timeoutMs?: number
      inspectorPort?: number
    },
  ): Promise<IdeRunSnapshot> {
    if (input.kind === 'test' && input.inspectorPort !== undefined) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        'inspectorPort 仅适用于调试运行。',
        'inspectorPort only applies to debug runs.',
        { field: 'inspectorPort' },
      )
    }
    const root = await resolveControlledRoot(this.db, this.services, projectId, input, {
      requireWritableConversation: true,
    })
    const customCommands = this.loadCustomCommands(projectId)
    const detected = detectProjectIdeConfig(root.rootReal, customCommands)

    let command: string
    let args: string[]
    let label: string
    let source: string
    let candidateId: string
    if (input.kind === 'test') {
      const candidate = detected.testCandidates.find((item) => item.id === input.candidateId)
      if (!candidate) {
        throw new ApiError(
          400,
          'VALIDATION_ERROR',
          `未找到测试命令 ${input.candidateId}；请刷新检测结果后重试。`,
          `Test command ${input.candidateId} was not found; refresh detection and try again.`,
          { field: 'candidateId', candidateId: input.candidateId },
        )
      }
      command = candidate.command
      args = [...candidate.args]
      label = candidate.label
      source = candidate.source
      candidateId = candidate.id
    } else {
      const candidate = detected.debugCandidates.find((item) => item.id === input.candidateId)
      if (!candidate) {
        throw new ApiError(
          400,
          'VALIDATION_ERROR',
          `未找到调试入口 ${input.candidateId}；请刷新检测结果后重试。`,
          `Debug entry ${input.candidateId} was not found; refresh detection and try again.`,
          { field: 'candidateId', candidateId: input.candidateId },
        )
      }
      const port = input.inspectorPort ?? 0
      command = 'node'
      args = [`--inspect-brk=127.0.0.1:${port}`, candidate.entry]
      label = candidate.label
      source = candidate.source
      candidateId = candidate.id
    }

    const defaultTimeout = input.kind === 'debug' ? this.limits.debugDefaultTimeoutMs : this.limits.defaultTimeoutMs
    const timeoutMs = input.timeoutMs ?? defaultTimeout
    if (!Number.isInteger(timeoutMs) || timeoutMs < IDE_RUN_LIMITS.minTimeoutMs || timeoutMs > this.limits.maxTimeoutMs) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        `timeoutMs 必须在 ${IDE_RUN_LIMITS.minTimeoutMs}-${this.limits.maxTimeoutMs} 毫秒之间。`,
        `timeoutMs must be between ${IDE_RUN_LIMITS.minTimeoutMs} and ${this.limits.maxTimeoutMs} ms.`,
        { field: 'timeoutMs', timeoutMs, maxTimeoutMs: this.limits.maxTimeoutMs },
      )
    }
    this.assertCapacity(projectId)

    const now = nowIso()
    const runId = makeId('IRUN')
    let resolveCompletion!: () => void
    const completion = new Promise<void>((resolve) => {
      resolveCompletion = resolve
    })
    const run: ActiveRun = {
      id: runId,
      projectId: root.project.id,
      conversationId: input.conversationId?.trim() || null,
      worktreeId: root.worktreeId,
      rootReal: root.rootReal,
      kind: input.kind,
      source,
      candidateId,
      label,
      command,
      args,
      status: 'queued',
      exitCode: null,
      signal: null,
      durationMs: null,
      timeoutMs,
      createdAt: now,
      startedAt: now,
      endedAt: null,
      summary: null,
      inspector: null,
      errorMessage: null,
      output: new TailCharBuffer(this.limits.maxOutputBytes),
      decoders: { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') },
      inspectorProbe: '',
      child: null,
      timer: null,
      cancelRequested: false,
      timedOut: false,
      shutdownRequested: false,
      finished: false,
      completion,
      resolveCompletion,
    }
    this.active.set(runId, run)
    this.insertRun(run)
    try {
      this.spawnRun(run, root.rootReal)
    } catch (error) {
      this.finishRun(run, null, null, {
        errorMessage: error instanceof Error ? error.message : String(error),
      })
    }
    return this.snapshotActive(run)
  }

  private insertRun(run: ActiveRun): void {
    this.db
      .prepare(
        `INSERT INTO studio_ide_test_runs(
          id, project_id, conversation_id, worktree_id, kind, source, candidate_id, label,
          command, args_json, status, timeout_ms, created_at, started_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)`,
      )
      .run(
        run.id,
        run.projectId,
        run.conversationId,
        run.worktreeId,
        run.kind,
        run.source,
        run.candidateId,
        run.label,
        run.command,
        JSON.stringify(run.args),
        run.timeoutMs,
        run.createdAt,
        run.startedAt,
      )
  }

  private persistRun(run: ActiveRun): void {
    try {
      this.db
        .prepare(
          `UPDATE studio_ide_test_runs SET
             status = ?, exit_code = ?, signal = ?,
             output = ?, output_dropped_chars = ?, output_total_chars = ?, output_truncated = ?,
             summary_json = ?, inspector_json = ?, duration_ms = ?, error_message = ?, ended_at = ?
           WHERE id = ?`,
        )
        .run(
          run.status,
          run.exitCode,
          run.signal,
          run.output.fullText(),
          run.output.dropped,
          run.output.emitted,
          run.output.truncated ? 1 : 0,
          run.summary ? JSON.stringify(run.summary) : null,
          run.inspector ? JSON.stringify(run.inspector) : null,
          run.durationMs,
          run.errorMessage,
          run.endedAt,
          run.id,
        )
    } catch {
      // History persistence must never crash the runner.
    }
  }

  private persistInspector(run: ActiveRun): void {
    try {
      this.db
        .prepare('UPDATE studio_ide_test_runs SET inspector_json = ? WHERE id = ?')
        .run(run.inspector ? JSON.stringify(run.inspector) : null, run.id)
    } catch {
      // Best-effort while running.
    }
  }

  private markRunning(run: ActiveRun): void {
    run.status = 'running'
    try {
      this.db.prepare("UPDATE studio_ide_test_runs SET status = 'running' WHERE id = ?").run(run.id)
    } catch {
      // In-memory state remains authoritative for the live run.
    }
  }

  private spawnRun(run: ActiveRun, rootReal: string): void {
    const env = sanitizeChildProcessEnv(process.env)
    // Re-add explicit, non-secret defaults after sanitization (which drops any
    // inherited NODE_OPTIONS / control-plane tokens).
    env.CI = '1'
    env.FORCE_COLOR = '0'
    if (run.kind === 'debug') {
      delete env.CI
      // The Inspector is enabled explicitly on the command line, never via
      // inherited NODE_OPTIONS from the host environment.
      env.NODE_OPTIONS = ''
    } else {
      env.NO_COLOR = '1'
    }

    const executable = resolveHarnessCommand(run.command)
    this.markRunning(run)
    const child = crossSpawn(executable, run.args, {
      cwd: rootReal,
      env,
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    run.child = child

    child.stdout?.on('data', (chunk: Buffer) => {
      const text = run.decoders.stdout.write(chunk)
      if (text) run.output.append(text)
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      const text = run.decoders.stderr.write(chunk)
      if (!text) return
      run.output.append(text)
      if (run.kind === 'debug' && !run.inspector) {
        run.inspectorProbe = (run.inspectorProbe + text).slice(-1024)
        const inspector = parseInspectorUrl(run.inspectorProbe)
        if (inspector) {
          run.inspector = inspector
          this.persistInspector(run)
        }
      }
    })
    child.stdout?.on('error', () => {
      // Stream errors are surfaced through the child 'error'/'close' events.
    })
    child.stderr?.on('error', () => {
      // Stream errors are surfaced through the child 'error'/'close' events.
    })
    child.once('error', (error: NodeJS.ErrnoException) => {
      this.finishRun(run, null, null, {
        errorMessage: `无法启动命令 ${run.command}: ${error.code ?? error.message}`,
      })
    })
    child.once('close', (code, signal) => {
      this.finishRun(run, code, signal ?? null)
    })

    run.timer = setTimeout(() => {
      if (run.finished) return
      run.timedOut = true
      void terminateProcessTree(child.pid, {
        platform: process.platform,
        processGroup: process.platform !== 'win32',
        graceMs: 500,
      })
    }, run.timeoutMs)
    run.timer.unref?.()
  }

  private finishRun(
    run: ActiveRun,
    code: number | null,
    signal: string | null,
    options: { errorMessage?: string } = {},
  ): void {
    if (run.finished) return
    run.finished = true
    // Close any attached CDP session before finalizing so no socket or timer
    // survives the run.
    this.debug?.closeRun(run.id)
    if (run.timer) clearTimeout(run.timer)
    run.timer = null
    // Flush any trailing multi-byte characters held by the decoders.
    const stdoutTail = run.decoders.stdout.end()
    if (stdoutTail) run.output.append(stdoutTail)
    const stderrTail = run.decoders.stderr.end()
    if (stderrTail) run.output.append(stderrTail)
    if (run.kind === 'debug' && !run.inspector && stderrTail) {
      run.inspectorProbe = (run.inspectorProbe + stderrTail).slice(-1024)
      const inspector = parseInspectorUrl(run.inspectorProbe)
      if (inspector) run.inspector = inspector
    }

    const endedAt = nowIso()
    run.endedAt = endedAt
    const started = Date.parse(run.startedAt)
    const ended = Date.parse(endedAt)
    run.durationMs = Number.isFinite(started) && Number.isFinite(ended) ? Math.max(0, ended - started) : null
    run.exitCode = code
    run.signal = signal

    if (options.errorMessage) {
      run.status = 'failed'
      run.errorMessage = options.errorMessage
      run.output.append(`\n[runner] ${options.errorMessage}\n`)
    } else if (run.cancelRequested) {
      run.status = 'canceled'
      if (run.shutdownRequested) run.errorMessage = 'server_shutdown'
    } else if (run.timedOut) {
      run.status = 'timed_out'
      run.errorMessage = `timeout_after_${run.timeoutMs}ms`
    } else if (code === 0) {
      run.status = 'passed'
    } else {
      run.status = 'failed'
    }

    if (run.kind === 'test' && (run.status === 'passed' || run.status === 'failed')) {
      run.summary = summarizeTestOutput(run.output.fullText())
    }

    this.persistRun(run)
    this.active.delete(run.id)
    run.resolveCompletion()
  }

  private snapshotActive(run: ActiveRun, after?: number): IdeRunSnapshot {
    const view = run.output.view(after)
    const project = this.db
      .prepare('SELECT id, code FROM projects WHERE id = ?')
      .get(run.projectId) as { id: string; code: string } | undefined
    return {
      id: run.id,
      projectId: run.projectId,
      conversationId: run.conversationId,
      worktreeId: run.worktreeId,
      root: run.worktreeId
        ? { kind: 'worktree', worktreeId: run.worktreeId, label: `worktree ${run.worktreeId}` }
        : { kind: 'project', worktreeId: null, label: `project ${project?.code ?? run.projectId}` },
      kind: run.kind,
      source: run.source,
      candidateId: run.candidateId,
      label: run.label,
      command: run.command,
      args: [...run.args],
      displayCommand: formatDisplayCommand(run.command, run.args),
      status: run.status,
      exitCode: run.exitCode,
      signal: run.signal,
      durationMs: run.durationMs,
      timeoutMs: run.timeoutMs,
      createdAt: run.createdAt,
      startedAt: run.startedAt,
      endedAt: run.endedAt,
      output: view.output,
      nextOffset: view.nextOffset,
      reset: view.reset,
      truncated: run.output.truncated,
      outputTotalChars: run.output.emitted,
      summary: run.summary,
      inspector: run.inspector,
      errorMessage: run.errorMessage,
      limitations: run.kind === 'debug' ? [...DEBUG_LIMITATIONS] : [],
    }
  }

  private rowSnapshot(row: RunRow, after?: number): IdeRunSnapshot {
    const project = this.db
      .prepare('SELECT id, code FROM projects WHERE id = ?')
      .get(row.project_id) as { id: string; code: string } | undefined
    const args = parseJson<unknown>(row.args_json, [])
    const safeArgs = Array.isArray(args) ? args.filter((arg): arg is string => typeof arg === 'string') : []
    const buffer = TailCharBuffer.fromPersisted(row.output, row.output_dropped_chars, row.output_total_chars)
    const view = buffer.view(after)
    const summary = row.summary_json ? parseJson<IdeTestSummary | null>(row.summary_json, null) : null
    const inspector = row.inspector_json ? parseJson<IdeInspectorInfo | null>(row.inspector_json, null) : null
    const kind: IdeRunKind = row.kind === 'debug' ? 'debug' : 'test'
    return {
      id: row.id,
      projectId: row.project_id,
      conversationId: row.conversation_id,
      worktreeId: row.worktree_id,
      root: row.worktree_id
        ? { kind: 'worktree', worktreeId: row.worktree_id, label: `worktree ${row.worktree_id}` }
        : { kind: 'project', worktreeId: null, label: `project ${project?.code ?? row.project_id}` },
      kind,
      source: row.source,
      candidateId: row.candidate_id,
      label: row.label,
      command: row.command,
      args: safeArgs,
      displayCommand: formatDisplayCommand(row.command, safeArgs),
      status: row.status as IdeRunStatus,
      exitCode: row.exit_code,
      signal: row.signal,
      durationMs: row.duration_ms,
      timeoutMs: row.timeout_ms,
      createdAt: row.created_at,
      startedAt: row.started_at,
      endedAt: row.ended_at,
      output: view.output,
      nextOffset: view.nextOffset,
      reset: view.reset,
      truncated: row.output_truncated === 1 || row.output_dropped_chars > 0,
      outputTotalChars: buffer.emitted,
      summary,
      inspector,
      errorMessage: row.error_message,
      limitations: kind === 'debug' ? [...DEBUG_LIMITATIONS] : [],
    }
  }

  private loadRow(projectId: string, runId: string): RunRow | undefined {
    return this.db
      .prepare('SELECT * FROM studio_ide_test_runs WHERE id = ? AND project_id = ?')
      .get(runId, projectId) as unknown as RunRow | undefined
  }

  getRun(projectId: string, runId: string, options: IdeGetRunOptions = {}): IdeRunSnapshot {
    const active = this.active.get(runId)
    if (active && active.projectId === projectId) return this.snapshotActive(active, options.after)
    const row = this.loadRow(projectId, runId)
    if (!row) throw notFound('运行', runId)
    return this.rowSnapshot(row, options.after)
  }

  /** Resolve the project-scoped debug target for the embedded debugger routes. */
  getDebugTarget(projectId: string, runId: string): IdeDebugTarget | null {
    const active = this.active.get(runId)
    if (active && active.projectId === projectId) {
      return {
        runId: active.id,
        projectId: active.projectId,
        conversationId: active.conversationId,
        worktreeId: active.worktreeId,
        kind: active.kind,
        status: active.status,
        active: !active.finished,
        inspector: active.inspector,
        rootReal: active.rootReal,
      }
    }
    const row = this.loadRow(projectId, runId)
    if (!row) return null
    const inspector = row.inspector_json ? parseJson<IdeInspectorInfo | null>(row.inspector_json, null) : null
    const kind: IdeRunKind = row.kind === 'debug' ? 'debug' : 'test'
    return {
      runId: row.id,
      projectId: row.project_id,
      conversationId: row.conversation_id,
      worktreeId: row.worktree_id,
      kind,
      status: row.status as IdeRunStatus,
      active: false,
      inspector,
      rootReal: null,
    }
  }

  listRuns(
    projectId: string,
    query: { limit?: number; kind?: IdeRunKind; conversationId?: string } = {},
  ): { projectId: string; items: IdeRunSnapshot[] } {
    loadProject(this.db, projectId)
    if (query.conversationId) requireConversationScope(this.db, query.conversationId, projectId)
    const limit = Math.min(
      IDE_RUN_LIMITS.maxHistoryLimit,
      Math.max(1, query.limit ?? IDE_RUN_LIMITS.defaultHistoryLimit),
    )
    const clauses = ['project_id = ?']
    const params: Array<string | number> = [projectId]
    if (query.kind) {
      clauses.push('kind = ?')
      params.push(query.kind)
    }
    if (query.conversationId) {
      clauses.push('conversation_id = ?')
      params.push(query.conversationId)
    }
    params.push(limit)
    const rows = this.db
      .prepare(
        `SELECT id FROM studio_ide_test_runs
         WHERE ${clauses.join(' AND ')}
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(...params) as unknown as Array<{ id: string }>
    const items: IdeRunSnapshot[] = []
    for (const entry of rows) {
      // List items omit output bodies so polling history stays light.
      const active = this.active.get(entry.id)
      if (active) {
        const snapshot = this.snapshotActive(active)
        items.push({ ...snapshot, output: '' })
        continue
      }
      const row = this.loadRow(projectId, entry.id)
      if (row) items.push({ ...this.rowSnapshot(row), output: '' })
    }
    return { projectId, items }
  }

  async cancel(projectId: string, runId: string): Promise<IdeRunSnapshot> {
    const active = this.active.get(runId)
    if (active && active.projectId === projectId) {
      if (!active.timedOut) active.cancelRequested = true
      this.debug?.closeRun(runId)
      const pid = active.child?.pid
      if (pid) {
        await terminateProcessTree(pid, {
          platform: process.platform,
          processGroup: process.platform !== 'win32',
          graceMs: 500,
        })
      }
      await Promise.race([
        active.completion,
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 6000)
          timer.unref?.()
        }),
      ])
      // If the child never emitted close after the tree kill, finalize anyway
      // so the run cannot stay stuck in `running`.
      if (this.active.has(runId)) this.finishRun(active, null, 'SIGKILL')
      return this.getRun(projectId, runId)
    }
    const row = this.loadRow(projectId, runId)
    if (!row) throw notFound('运行', runId)
    // Canceling an already finished run is an idempotent no-op.
    return this.rowSnapshot(row)
  }

  async shutdown(): Promise<void> {
    const runs = [...this.active.values()]
    if (runs.length === 0) return
    const waits: Array<Promise<void>> = []
    for (const run of runs) {
      run.cancelRequested = true
      run.shutdownRequested = true
      this.debug?.closeRun(run.id)
      const pid = run.child?.pid
      if (pid) {
        void terminateProcessTree(pid, {
          platform: process.platform,
          processGroup: process.platform !== 'win32',
          graceMs: 300,
        }).catch(() => undefined)
      }
      waits.push(run.completion)
    }
    await Promise.race([
      Promise.all(waits),
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 8000)
        timer.unref?.()
      }),
    ])
    for (const run of [...this.active.values()]) {
      this.finishRun(run, null, 'SIGKILL')
    }
    if (this.debug) await this.debug.shutdown()
  }
}

// ---------------------------------------------------------------------------
// Route schemas
// ---------------------------------------------------------------------------

const projectParamsSchema = z.object({ projectId: z.string().trim().min(1).max(128) }).strict()
const runParamsSchema = z
  .object({ projectId: z.string().trim().min(1).max(128), runId: z.string().trim().min(1).max(128) })
  .strict()

const configQuerySchema = z
  .object({
    conversationId: z.string().trim().min(1).max(128).optional(),
    worktreeId: z.string().trim().min(1).max(128).optional(),
  })
  .strict()

const customCommandInputSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    command: z.string().trim().min(1).max(64),
    args: z.array(z.string().max(400)).max(32).optional(),
  })
  .strict()

const putConfigSchema = z
  .object({
    customCommands: z.array(customCommandInputSchema).max(IDE_RUN_LIMITS.maxCustomCommands),
  })
  .strict()

const startRunSchema = z
  .object({
    kind: z.enum(['test', 'debug']),
    candidateId: z.string().trim().min(1).max(200),
    conversationId: z.string().trim().min(1).max(128).optional(),
    worktreeId: z.string().trim().min(1).max(128).optional(),
    timeoutMs: z.coerce.number().int().min(IDE_RUN_LIMITS.minTimeoutMs).max(IDE_RUN_LIMITS.maxTimeoutMs).optional(),
    inspectorPort: z.coerce.number().int().min(1024).max(65535).optional(),
  })
  .strict()

const listRunsQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(IDE_RUN_LIMITS.maxHistoryLimit).optional(),
    kind: z.enum(['test', 'debug']).optional(),
    conversationId: z.string().trim().min(1).max(128).optional(),
  })
  .strict()

const getRunQuerySchema = z
  .object({
    after: z.coerce.number().int().nonnegative().optional(),
  })
  .strict()

function requireOperator(request: FastifyRequest): void {
  if (request.relayAuth?.role === 'operator') return
  throw new ApiError(
    403,
    'PATH_NOT_ALLOWED',
    '仅本地操作员可以启动、取消、配置或调试 IDE 测试与调试运行。',
    'Only the local operator can start, cancel, configure or debug IDE test and debug runs.',
  )
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export function registerStudioIdeRunRoutes(
  app: FastifyInstance,
  services: RelayServices,
  prefix: string,
  options: IdeRunManagerOptions = {},
): StudioIdeRunManager {
  const manager = new StudioIdeRunManager(services.db, services, options)
  const debugManager = new StudioIdeDebugManager({
    resolveTarget: (projectId, runId) => manager.getDebugTarget(projectId, runId),
  })
  manager.setDebugManager(debugManager)
  const base = `${prefix}/studio/projects/:projectId/ide`

  app.get(`${base}/config`, async (request, reply) => {
    const { projectId } = parseWith(projectParamsSchema, request.params)
    const query = parseWith(configQuerySchema, request.query ?? {})
    reply.header('Cache-Control', 'no-store')
    return ok(await manager.config(projectId, query))
  })

  app.put(`${base}/config`, async (request, reply) => {
    requireOperator(request)
    const { projectId } = parseWith(projectParamsSchema, request.params)
    return withStudioIdempotency(request, reply, services.db, 200, () => {
      const body = parseWith(putConfigSchema, request.body ?? {})
      return manager.updateConfig(projectId, body)
    })
  })

  app.post(`${base}/runs`, async (request, reply) => {
    requireOperator(request)
    const { projectId } = parseWith(projectParamsSchema, request.params)
    return withStudioIdempotency(request, reply, services.db, 201, () => {
      const body = parseWith(startRunSchema, request.body ?? {})
      return manager.startRun(projectId, body)
    })
  })

  app.get(`${base}/runs`, async (request, reply) => {
    const { projectId } = parseWith(projectParamsSchema, request.params)
    const query = parseWith(listRunsQuerySchema, request.query ?? {})
    reply.header('Cache-Control', 'no-store')
    return ok(manager.listRuns(projectId, query))
  })

  app.get(`${base}/runs/:runId`, async (request, reply) => {
    const { projectId, runId } = parseWith(runParamsSchema, request.params)
    const query = parseWith(getRunQuerySchema, request.query ?? {})
    reply.header('Cache-Control', 'no-store')
    return ok(manager.getRun(projectId, runId, query))
  })

  app.post(`${base}/runs/:runId/cancel`, async (request, reply) => {
    requireOperator(request)
    const { projectId, runId } = parseWith(runParamsSchema, request.params)
    return withStudioIdempotency(request, reply, services.db, 200, () =>
      manager.cancel(projectId, runId),
    )
  })

  app.get(`${base}/runs/:runId/debug`, async (request, reply) => {
    requireOperator(request)
    const { projectId, runId } = parseWith(runParamsSchema, request.params)
    reply.header('Cache-Control', 'no-store')
    return ok(await debugManager.getSnapshot(projectId, runId))
  })

  app.post(`${base}/runs/:runId/debug/actions`, async (request, reply) => {
    requireOperator(request)
    const { projectId, runId } = parseWith(runParamsSchema, request.params)
    return withStudioIdempotency(request, reply, services.db, 200, () => {
      const action = parseWith(ideDebugActionSchema, request.body ?? {})
      return debugManager.action(projectId, runId, action)
    })
  })

  app.addHook('onClose', async () => {
    await manager.shutdown()
  })

  return manager
}
