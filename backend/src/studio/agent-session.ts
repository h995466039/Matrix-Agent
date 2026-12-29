import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { StringDecoder } from 'node:string_decoder'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import crossSpawn from 'cross-spawn'
import type { RelayDatabase } from '../db.js'
import type { RuntimeEnvironment } from '../env.js'
import { ApiError, invalidState, notFound } from '../errors.js'
import { clampInt, makeId, nowIso, parseJson } from '../util.js'
import { sanitizeChildProcessEnv, terminateProcessTree } from '../process.js'
import type { StudioEventStore } from './events.js'
import {
  normalizeCapabilities,
  type AgentCapabilities,
  type AgentLaunchSpec,
  type AgentProfileView,
  type AgentRuntimeService,
} from './agent-runtime.js'
import type { WorkspaceFleetService } from './workspace-fleet.js'
import type {
  AgentSessionMode,
  AgentSessionPort,
  AgentSessionState,
  SessionStateChangeEvent,
} from './contracts.js'
import { issueSessionControlToken, revokeSessionTokens } from './agent-token.js'

export interface AgentSessionRuntimeDeps {
  db: RelayDatabase
  env: RuntimeEnvironment
  events: StudioEventStore
  runtime: AgentRuntimeService
  workspaces: WorkspaceFleetService
  logger?: {
    info: (obj: unknown, message?: string) => void
    warn: (obj: unknown, message?: string) => void
    error: (obj: unknown, message?: string) => void
  }
}

export interface AgentSessionView {
  id: string
  spaceId: string | null
  projectId: string | null
  worktreePath: string | null
  worktreeId: string | null
  conversationId: string | null
  agentId: string
  profileId: string | null
  mode: AgentSessionMode
  title: string
  state: AgentSessionState
  externalSessionId: string | null
  model: string | null
  effort: string | null
  pid: number | null
  launchArgv: string[]
  envKeys: string[]
  capabilities: AgentCapabilities
  lastActivityAt: string | null
  lastReadSeq: number
  createdAt: string
  updatedAt: string
  endedAt: string | null
  exitCode: number | null
  error: unknown
  backend: 'pty' | 'pipe' | null
  cols: number
  rows: number
  live: boolean
  runId: string | null
  role: string | null
}

export interface AgentMessageView {
  id: string
  sessionId: string
  clientId: string
  clientRequestId: string
  direction: 'in' | 'out'
  body: string
  attachments: unknown[]
  state: 'queued' | 'delivered' | 'applied' | 'failed'
  error: unknown
  createdAt: string
  deliveredAt: string | null
  appliedAt: string | null
}

export interface AgentSessionEventView {
  seq: number
  kind: string
  role: string
  payload: Record<string, unknown>
  createdAt: string
}

export interface AgentTerminalSnapshot {
  sessionId: string
  agentId: string
  mode: AgentSessionMode
  state: AgentSessionState
  backend: 'pty' | 'pipe' | null
  cols: number
  rows: number
  cursor: number
  nextCursor: number
  after: number
  output: string
  chunks: Array<{ seq: number; data: string }>
  truncated: boolean
  reset: boolean
  droppedBefore: number
  earliestSeq: number | null
  bufferBytes: number
  pid: number | null
  exitCode: number | null
}

interface SessionRow {
  id: string
  space_id: string | null
  project_id: string | null
  worktree_path: string | null
  worktree_id: string | null
  conversation_id: string | null
  agent_id: string
  profile_id: string | null
  mode: string
  title: string
  state: string
  external_session_id: string | null
  model: string | null
  effort: string | null
  pid: number | null
  launch_argv_json: string
  env_keys_json: string
  capabilities_json: string
  control_token_hash: string | null
  last_activity_at: string | null
  last_read_seq: number | bigint
  created_at: string
  updated_at: string
  ended_at: string | null
  exit_code: number | null
  error_json: string | null
}

interface MessageRow {
  id: string
  session_id: string
  client_request_id: string
  direction: string
  body: string
  attachments_json: string
  state: string
  error_json: string | null
  created_at: string
  delivered_at: string | null
  applied_at: string | null
}

interface EventRow {
  id: number | bigint
  session_id: string
  kind: string
  role: string
  payload_json: string
  created_at: string
}

interface OutputChunk {
  seq: number
  data: string
  bytes: number
  lines: number
}

interface QueuedMessage {
  messageId: string
  body: string
  eventId: number
  payload: Record<string, unknown>
}

interface PtyDisposable {
  dispose(): void
}

interface PtyProcess {
  pid: number
  write(data: string): void
  resize(cols: number, rows: number): void
  kill(signal?: string): void
  onData(listener: (data: string) => void): PtyDisposable
  onExit(listener: (event: { exitCode: number; signal?: number | string | null }) => void): PtyDisposable
}

interface NodePtyModule {
  spawn(
    file: string,
    args: string[],
    options: { name: string; cols: number; rows: number; cwd: string; env: Record<string, string> },
  ): PtyProcess
}

let cachedNodePty: NodePtyModule | null | undefined

function loadNodePty(): NodePtyModule | null {
  if (cachedNodePty !== undefined) return cachedNodePty
  try {
    const require = createRequire(import.meta.url)
    const loaded = require('node-pty') as Partial<NodePtyModule> | null
    cachedNodePty = loaded && typeof loaded.spawn === 'function' ? (loaded as NodePtyModule) : null
  } catch {
    cachedNodePty = null
  }
  return cachedNodePty
}

function waitForPtyPid(pty: PtyProcess, timeoutMs = 1500): Promise<void> {
  if (pty.pid > 0) return Promise.resolve()
  return new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs
    const timer = setInterval(() => {
      if (pty.pid > 0 || Date.now() >= deadline) {
        clearInterval(timer)
        resolve()
      }
    }, 10)
    timer.unref?.()
  })
}

function waitForChildSpawn(child: ChildProcessWithoutNullStreams, timeoutMs = 5000): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false
    const onSpawn = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.removeListener('error', onError)
      resolve()
    }
    const onError = (error: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.removeListener('spawn', onSpawn)
      reject(error)
    }
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.removeListener('spawn', onSpawn)
      child.removeListener('error', onError)
      reject(new Error('spawn timeout'))
    }, timeoutMs)
    timer.unref?.()
    child.once('spawn', onSpawn)
    child.once('error', onError)
  })
}

function waitForPromise(promise: Promise<void>, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      resolve(false)
    }, Math.max(1, timeoutMs))
    timer.unref?.()
    void promise.then(() => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(true)
    })
  })
}

function envInt(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return fallback
  const value = Number.parseInt(raw, 10)
  if (!Number.isFinite(value)) return fallback
  return Math.max(min, Math.min(max, value))
}

function validationError(message: string, messageEn: string, details?: unknown): ApiError {
  return new ApiError(400, 'VALIDATION_ERROR', message, messageEn, details)
}

function isTerminalState(state: string): boolean {
  return state === 'exited' || state === 'failed' || state === 'stopped' || state === 'unknown'
}

function isActiveState(state: string): boolean {
  return state === 'starting' || state === 'running' || state === 'idle' || state === 'stopping'
}

function sessionNotRunning(row: Pick<SessionRow, 'id' | 'state'>): ApiError {
  return new ApiError(
    409,
    'AGENT_SESSION_NOT_RUNNING',
    `Agent 会话 ${row.id} 当前状态为 ${row.state}，不能执行该操作。`,
    `Agent session ${row.id} is ${row.state} and is not running.`,
    { sessionId: row.id, state: row.state },
  )
}

function validateOptionalText(
  raw: unknown,
  field: string,
  maxLength: number,
  options: { allowNewlines?: boolean } = {},
): string | null {
  if (raw === undefined || raw === null) return null
  if (typeof raw !== 'string') {
    throw validationError(`${field} 必须是字符串。`, `${field} must be a string.`, { field })
  }
  const value = raw.trim()
  if (!value) return null
  if (value.length > maxLength) {
    throw validationError(`${field} 长度不能超过 ${maxLength} 字符。`, `${field} cannot exceed ${maxLength} characters.`, {
      field,
    })
  }
  const invalid = options.allowNewlines ? /\0/.test(value) : /[\0\r\n]/.test(value)
  if (invalid) {
    throw validationError(`${field} 包含无效控制字符。`, `${field} contains invalid control characters.`, { field })
  }
  return value
}

function validateModelField(raw: unknown, field: 'model' | 'effort'): string | null {
  const value = validateOptionalText(raw, field, 200)
  if (value !== null && field === 'effort' && !['low', 'medium', 'high'].includes(value)) {
    throw validationError('effort 仅支持 low / medium / high。', 'effort only supports low / medium / high.', {
      field,
      value,
    })
  }
  return value
}

function validatePrompt(raw: unknown): string {
  if (raw === undefined || raw === null) return ''
  if (typeof raw !== 'string') {
    throw validationError('prompt 必须是字符串。', 'prompt must be a string.', { field: 'prompt' })
  }
  if (raw.length > 40_000) {
    throw validationError('prompt 长度不能超过 40000 字符。', 'prompt cannot exceed 40000 characters.', {
      field: 'prompt',
    })
  }
  if (raw.includes('\0')) {
    throw validationError('prompt 不能包含空字符。', 'prompt must not contain NUL characters.', { field: 'prompt' })
  }
  return raw
}

function validateClientId(raw: unknown): string {
  if (typeof raw !== 'string' || !/^[\x21-\x7e]{1,128}$/.test(raw.trim())) {
    throw validationError(
      'clientId 必须是 1–128 个可见 ASCII 字符。',
      'clientId must be 1–128 visible ASCII characters.',
      { field: 'clientId' },
    )
  }
  return raw.trim()
}

function validateMessageBody(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw validationError('body 必须是字符串。', 'body must be a string.', { field: 'body' })
  }
  if (raw.length < 1 || raw.length > 40_000) {
    throw validationError('body 长度必须为 1–40000 字符。', 'body length must be 1–40000 characters.', {
      field: 'body',
      length: raw.length,
    })
  }
  if (raw.includes('\0')) {
    throw validationError('body 不能包含空字符。', 'body must not contain NUL characters.', { field: 'body' })
  }
  return raw
}

function validateAttachments(raw: unknown): unknown[] {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) {
    throw validationError('attachments 必须是数组。', 'attachments must be an array.', { field: 'attachments' })
  }
  if (raw.length > 20) {
    throw validationError('attachments 最多 20 项。', 'attachments can contain at most 20 entries.', {
      field: 'attachments',
    })
  }
  let serialized: string
  try {
    serialized = JSON.stringify(raw)
  } catch {
    throw validationError('attachments 必须是可序列化的 JSON 数据。', 'attachments must be JSON-serializable.', {
      field: 'attachments',
    })
  }
  if (serialized.length > 64_000) {
    throw validationError('attachments 序列化后不能超过 64000 字符。', 'attachments cannot exceed 64000 characters.', {
      field: 'attachments',
    })
  }
  return JSON.parse(serialized) as unknown[]
}

function validateTiming(raw: unknown): 'auto' | 'after_turn' | 'steer' {
  if (raw === undefined || raw === null || raw === '') return 'auto'
  if (raw !== 'auto' && raw !== 'after_turn' && raw !== 'steer') {
    throw validationError('timing 仅支持 auto / after_turn / steer。', 'timing only supports auto / after_turn / steer.', {
      field: 'timing',
    })
  }
  return raw
}

function validateIntField(raw: unknown, field: string, min: number, max: number): number {
  const value =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && raw.trim() !== ''
        ? Number(raw)
        : Number.NaN
  if (!Number.isInteger(value) || value < min || value > max) {
    throw validationError(`${field} 必须是 ${min}–${max} 的整数。`, `${field} must be an integer in ${min}–${max}.`, {
      field,
      value: raw,
    })
  }
  return value
}

function validateRole(raw: unknown): 'coordinator' | 'worker' | 'observer' | null {
  if (raw === undefined || raw === null || raw === '') return null
  if (raw !== 'coordinator' && raw !== 'worker' && raw !== 'observer') {
    throw validationError('role 仅支持 coordinator / worker / observer。', 'role only supports coordinator / worker / observer.', {
      field: 'role',
    })
  }
  return raw
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`)
}

function encodeCursor(updatedAt: string, id: string): string {
  return Buffer.from(JSON.stringify({ u: updatedAt, i: id }), 'utf8').toString('base64url')
}

function decodeCursor(raw: string): { updatedAt: string; id: string } {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as { u?: unknown; i?: unknown }
    if (typeof parsed?.u === 'string' && typeof parsed?.i === 'string') {
      return { updatedAt: parsed.u, id: parsed.i }
    }
  } catch {
    // fall through to validation error
  }
  throw validationError('cursor 无效。', 'cursor is invalid.', { field: 'cursor' })
}

const PRINT_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/
const PRINT_TURN_CAPTURE_LIMIT = 100_000
const PRINT_STDERR_CAPTURE_LIMIT = 20_000
const PRINT_SESSION_ID_KEYS = ['session_id', 'sessionId', 'sessionID'] as const

interface ParsedPrintOutput {
  body: string
  externalSessionId: string | null
  structured: boolean
  isError: boolean
  errorMessage: string | null
}

function findSessionIdRecursive(value: unknown, depth = 0): string | null {
  if (!value || typeof value !== 'object' || depth > 8) return null
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = findSessionIdRecursive(entry, depth + 1)
      if (found) return found
    }
    return null
  }
  const record = value as Record<string, unknown>
  for (const key of PRINT_SESSION_ID_KEYS) {
    const candidate = record[key]
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim()
  }
  for (const child of Object.values(record)) {
    const found = findSessionIdRecursive(child, depth + 1)
    if (found) return found
  }
  return null
}

function collectOpenCodeText(value: unknown, partMap: Map<string, string>, loose: string[], depth = 0): void {
  if (!value || typeof value !== 'object' || depth > 8) return
  if (Array.isArray(value)) {
    for (const entry of value) collectOpenCodeText(entry, partMap, loose, depth + 1)
    return
  }
  const record = value as Record<string, unknown>
  if (record.type === 'text' && typeof record.text === 'string') {
    const id =
      typeof record.id === 'string'
        ? record.id
        : typeof record.partId === 'string'
          ? record.partId
          : typeof record.partID === 'string'
            ? record.partID
            : null
    if (id) partMap.set(id, record.text)
    else loose.push(record.text)
    return
  }
  for (const child of Object.values(record)) {
    collectOpenCodeText(child, partMap, loose, depth + 1)
  }
}

function parsePrintOutput(format: 'text' | 'claude-json' | 'opencode-json', stdout: string): ParsedPrintOutput {
  const trimmed = stdout.trim()
  if (!trimmed) {
    return { body: '', externalSessionId: null, structured: false, isError: false, errorMessage: null }
  }
  if (format === 'claude-json') {
    let parsed: unknown = null
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      for (const line of trimmed.split(/\r?\n/).reverse()) {
        const candidate = line.trim()
        if (!candidate.startsWith('{')) continue
        try {
          parsed = JSON.parse(candidate)
          break
        } catch {
          // try previous line
        }
      }
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>
      const externalSessionId = findSessionIdRecursive(record)
      const isError =
        record.is_error === true ||
        record.type === 'error' ||
        record.subtype === 'error' ||
        (typeof record.subtype === 'string' && record.subtype.startsWith('error'))
      let body = ''
      if (typeof record.result === 'string') body = record.result
      else if (typeof record.text === 'string') body = record.text
      else if (typeof record.message === 'string') body = record.message
      else if (typeof record.content === 'string') body = record.content
      else if (Array.isArray(record.content)) {
        body = record.content
          .map((block) => {
            if (typeof block === 'string') return block
            if (block && typeof block === 'object' && typeof (block as Record<string, unknown>).text === 'string') {
              return String((block as Record<string, unknown>).text)
            }
            return ''
          })
          .join('')
      }
      if (!body && isError) {
        if (typeof record.error === 'string') body = record.error
        else if (record.error && typeof record.error === 'object' && typeof (record.error as Record<string, unknown>).message === 'string') {
          body = String((record.error as Record<string, unknown>).message)
        }
      }
      return {
        body: body.trim(),
        externalSessionId,
        structured: !isError,
        isError,
        errorMessage: isError ? body.trim() || 'Print adapter reported an error.' : null,
      }
    }
    return { body: trimmed, externalSessionId: null, structured: false, isError: false, errorMessage: null }
  }
  if (format === 'opencode-json') {
    const events: unknown[] = []
    let parsedWhole = false
    try {
      const whole = JSON.parse(trimmed)
      parsedWhole = true
      if (Array.isArray(whole)) events.push(...whole)
      else if (whole && typeof whole === 'object') events.push(whole)
    } catch {
      for (const line of trimmed.split(/\r?\n/)) {
        const candidate = line.trim()
        if (!candidate.startsWith('{') && !candidate.startsWith('[')) continue
        try {
          const parsed = JSON.parse(candidate)
          if (Array.isArray(parsed)) events.push(...parsed)
          else if (parsed && typeof parsed === 'object') events.push(parsed)
        } catch {
          // ignore non-JSON diagnostic lines mixed into stdout
        }
      }
    }
    if (events.length === 0 && !parsedWhole) {
      return { body: trimmed, externalSessionId: null, structured: false, isError: false, errorMessage: null }
    }
    let externalSessionId: string | null = null
    const partMap = new Map<string, string>()
    const loose: string[] = []
    let isError = false
    let errorMessage: string | null = null
    for (const event of events) {
      if (!externalSessionId) externalSessionId = findSessionIdRecursive(event)
      if (event && typeof event === 'object' && !Array.isArray(event)) {
        const record = event as Record<string, unknown>
        if (record.type === 'error' && !isError) {
          isError = true
          if (typeof record.message === 'string') errorMessage = record.message
          else if (typeof record.error === 'string') errorMessage = record.error
          else if (record.error && typeof record.error === 'object') {
            const nested = record.error as Record<string, unknown>
            if (typeof nested.message === 'string') errorMessage = nested.message
          }
        }
      }
      collectOpenCodeText(event, partMap, loose)
    }
    let body = partMap.size > 0 ? [...partMap.values()].filter(Boolean).join('\n') : loose.join('\n')
    body = body.trim()
    if (!body && !isError) {
      return { body: trimmed, externalSessionId, structured: false, isError: false, errorMessage: null }
    }
    return {
      body,
      externalSessionId,
      structured: !isError,
      isError,
      errorMessage: isError ? errorMessage || 'Print adapter reported an error.' : null,
    }
  }
  return { body: trimmed, externalSessionId: null, structured: false, isError: false, errorMessage: null }
}

function mapMessageRow(row: MessageRow): AgentMessageView {
  const parsedAttachments = parseJson<unknown>(row.attachments_json, [])
  return {
    id: row.id,
    sessionId: row.session_id,
    clientId: row.client_request_id,
    clientRequestId: row.client_request_id,
    direction: row.direction === 'out' ? 'out' : 'in',
    body: row.body,
    attachments: Array.isArray(parsedAttachments) ? parsedAttachments : [],
    state: row.state as AgentMessageView['state'],
    error: parseJson<unknown>(row.error_json, null),
    createdAt: row.created_at,
    deliveredAt: row.delivered_at,
    appliedAt: row.applied_at,
  }
}

class LiveSession {
  state: AgentSessionState = 'starting'
  runId: string | null = null
  role: string | null = null
  taskId: string | null = null
  dispatchId: string | null = null
  alive = false
  processEpoch = 0
  exitedEpoch = 0
  backend: 'pty' | 'pipe' = 'pipe'
  child: ChildProcessWithoutNullStreams | null = null
  ptyProcess: PtyProcess | null = null
  dataSub: PtyDisposable | null = null
  exitSub: PtyDisposable | null = null
  stdoutDecoder: StringDecoder | null = null
  stderrDecoder: StringDecoder | null = null
  pid: number | null = null
  cols: number
  rows: number
  chunks: OutputChunk[] = []
  totalBytes = 0
  totalLines = 0
  nextSeq = 1
  lastSeqSent = 0
  droppedBefore = 0
  overflowed = false
  queued: QueuedMessage[] = []
  turnOutput = ''
  turnOutputTruncated = false
  turnStdout = ''
  turnStderr = ''
  turnStdoutTruncated = false
  turnStderrTruncated = false
  turnCounter = 0
  turnActive = false
  turnInterrupted = false
  externalSessionId: string | null = null
  externalSessionEstablished = false
  controlToken: string | null = null
  idleTimer: NodeJS.Timeout | undefined
  idleGeneration = 0
  exitPromise: Promise<void>
  resolveExit!: () => void
  intentionalStop = false
  restarting = false
  stopReason: string | null = null
  launch: AgentLaunchSpec | null = null

  constructor(
    readonly sessionId: string,
    readonly mode: AgentSessionMode,
  ) {
    this.exitPromise = Promise.resolve()
    this.resetExitPromise()
    this.cols = 120
    this.rows = 32
  }

  resetExitPromise(): void {
    this.exitPromise = new Promise<void>((resolve) => {
      this.resolveExit = resolve
    })
  }
}

/** PTY-backed Agent Session lifecycle, messages, output ring buffer and events. */
export class AgentSessionRuntime implements AgentSessionPort {
  private readonly listeners = new Set<(event: SessionStateChangeEvent) => void>()
  private readonly live = new Map<string, LiveSession>()
  private readonly locks = new Map<string, Promise<void>>()
  private readonly idleDebounceMs: number
  private readonly stopGraceMs: number
  private readonly maxOutputBytes: number
  private readonly maxOutputLines: number
  private closePromise: Promise<void> | null = null

  constructor(readonly deps: AgentSessionRuntimeDeps) {
    this.idleDebounceMs = envInt('MATRIX_AGENT_IDLE_DEBOUNCE_MS', 1200, 5, 60_000)
    this.stopGraceMs = envInt('MATRIX_AGENT_STOP_GRACE_MS', 5000, 20, 60_000)
    this.maxOutputBytes = envInt('MATRIX_AGENT_MAX_OUTPUT_BYTES', 2 * 1024 * 1024, 256, 256 * 1024 * 1024)
    this.maxOutputLines = envInt('MATRIX_AGENT_MAX_OUTPUT_LINES', 20_000, 1, 1_000_000)
  }

  private get db(): RelayDatabase {
    return this.deps.db
  }

  // ---- Row helpers --------------------------------------------------------

  private readRow(sessionId: string): SessionRow | undefined {
    return this.db.prepare('SELECT * FROM studio_agent_sessions WHERE id = ?').get(sessionId) as
      | SessionRow
      | undefined
  }

  private requireRow(sessionId: string): SessionRow {
    const row = this.readRow(sessionId)
    if (!row) throw notFound('Agent session', sessionId)
    return row
  }

  private setRowFields(sessionId: string, fields: Record<string, string | number | null>): void {
    const entries = Object.entries(fields)
    if (entries.length === 0) return
    const assignments = entries.map(([column]) => `${column} = ?`).join(', ')
    const values = entries.map(([, value]) => value)
    this.db.prepare(`UPDATE studio_agent_sessions SET ${assignments} WHERE id = ?`).run(...values, sessionId)
  }

  private lookupRunContext(sessionId: string): { runId: string | null; role: string | null } {
    const participant = this.db
      .prepare(
        `SELECT run_id, role FROM studio_collab_participants
         WHERE session_id = ? AND left_at IS NULL
         ORDER BY joined_at DESC LIMIT 1`,
      )
      .get(sessionId) as { run_id: string; role: string } | undefined
    if (participant) return { runId: participant.run_id, role: participant.role }
    const token = this.db
      .prepare(
        `SELECT run_id FROM studio_agent_session_tokens
         WHERE session_id = ? AND run_id IS NOT NULL
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(sessionId) as { run_id: string | null } | undefined
    return { runId: token?.run_id ?? null, role: null }
  }

  private parseRowCapabilities(raw: string): AgentCapabilities {
    try {
      return normalizeCapabilities(parseJson<unknown>(raw, {}))
    } catch {
      return normalizeCapabilities(undefined)
    }
  }

  private isPrintLive(live: LiveSession | null | undefined): boolean {
    return Boolean(live && live.mode === 'chat' && live.launch?.chatStrategy === 'print')
  }

  private rowToView(row: SessionRow, live?: LiveSession): AgentSessionView {
    const launchArgvRaw = parseJson<unknown>(row.launch_argv_json, [])
    const envKeysRaw = parseJson<unknown>(row.env_keys_json, [])
    let ctx = live && (live.runId !== null || live.role !== null) ? { runId: live.runId, role: live.role } : null
    if (!ctx) ctx = this.lookupRunContext(row.id)
    const pid = live?.alive && live.pid ? live.pid : row.pid ?? live?.pid ?? null
    return {
      id: row.id,
      spaceId: row.space_id ?? null,
      projectId: row.project_id ?? null,
      worktreePath: row.worktree_path ?? null,
      worktreeId: row.worktree_id ?? null,
      conversationId: row.conversation_id ?? null,
      agentId: row.agent_id,
      profileId: row.profile_id ?? null,
      mode: row.mode === 'terminal' ? 'terminal' : 'chat',
      title: row.title,
      state: row.state as AgentSessionState,
      externalSessionId: row.external_session_id ?? null,
      model: row.model ?? null,
      effort: row.effort ?? null,
      pid,
      launchArgv: Array.isArray(launchArgvRaw)
        ? launchArgvRaw.filter((entry): entry is string => typeof entry === 'string')
        : [],
      envKeys: Array.isArray(envKeysRaw)
        ? envKeysRaw.filter((entry): entry is string => typeof entry === 'string')
        : [],
      capabilities: this.parseRowCapabilities(row.capabilities_json),
      lastActivityAt: row.last_activity_at ?? null,
      lastReadSeq: Number(row.last_read_seq ?? 0),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      endedAt: row.ended_at ?? null,
      exitCode: row.exit_code === null || row.exit_code === undefined ? null : Number(row.exit_code),
      error: parseJson<unknown>(row.error_json, null),
      backend: live?.backend ?? null,
      cols: live?.cols ?? 120,
      rows: live?.rows ?? 32,
      live: Boolean(live?.alive),
      runId: ctx.runId ?? null,
      role: ctx.role ?? null,
    }
  }

  private view(sessionId: string): AgentSessionView {
    const row = this.requireRow(sessionId)
    return this.rowToView(row, this.live.get(sessionId))
  }

  // ---- Event helpers ------------------------------------------------------

  private appendEvent(
    sessionId: string,
    kind: 'state' | 'message' | 'tool' | 'output' | 'status' | 'usage' | 'error' | 'hook',
    role: 'user' | 'assistant' | 'system' | 'agent' | 'tool',
    payload: Record<string, unknown>,
  ): number {
    const result = this.db
      .prepare(
        `INSERT INTO studio_agent_session_events(session_id, kind, role, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(sessionId, kind, role, JSON.stringify(payload), nowIso())
    return Number(result.lastInsertRowid)
  }

  private updateEventPayload(eventId: number, payload: Record<string, unknown>): void {
    try {
      this.db
        .prepare('UPDATE studio_agent_session_events SET payload_json = ? WHERE id = ?')
        .run(JSON.stringify(payload), eventId)
    } catch {
      // Event payload refresh must never break message delivery.
    }
  }

  private emitStudioEvent(
    type: string,
    row: SessionRow,
    live: LiveSession | null | undefined,
    payload: Record<string, unknown>,
    runIdOverride?: string | null,
  ): void {
    try {
      const runId =
        runIdOverride !== undefined
          ? runIdOverride
          : live && live.runId !== null
            ? live.runId
            : this.lookupRunContext(row.id).runId
      this.deps.events.emit(type, payload, {
        workspaceId: row.space_id ?? null,
        runId,
        sessionId: row.id,
      })
    } catch {
      // Event emission is best-effort and must never break the primary flow.
    }
  }

  private notifyStateChange(event: SessionStateChangeEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event)
      } catch {
        // Listener failures are isolated.
      }
    }
  }

  // ---- State machine ------------------------------------------------------

  private validateTransition(
    current: AgentSessionState,
    next: AgentSessionState,
    opts: { restart?: boolean; close?: boolean },
  ): void {
    if (current === next) return
    if (isTerminalState(current)) {
      if (next === 'starting' && opts.restart) return
      if (next === 'stopped' && opts.close) return
      throw invalidState(
        `Agent 会话状态不能从 ${current} 转为 ${next}。`,
        `Agent session state cannot transition from ${current} to ${next}.`,
        { from: current, to: next },
      )
    }
    if (next === 'starting') {
      if (opts.restart && (current === 'stopping' || isActiveState(current))) return
      throw invalidState(`Agent 会话状态不能从 ${current} 转为 starting。`, `Agent session state cannot start from ${current}.`, {
        from: current,
        to: next,
      })
    }
    if (next === 'running') {
      if (current === 'starting' || current === 'idle' || current === 'running') return
      throw invalidState(
        `Agent 会话状态不能从 ${current} 转为 running。`,
        `Agent session state cannot transition from ${current} to running.`,
        { from: current, to: next },
      )
    }
    if (next === 'idle') {
      if (current === 'running') return
      throw invalidState(`Agent 会话状态不能从 ${current} 转为 idle。`, `Agent session state cannot transition from ${current} to idle.`, {
        from: current,
        to: next,
      })
    }
    if (next === 'stopping') {
      if (isActiveState(current)) return
      throw invalidState(
        `Agent 会话状态不能从 ${current} 转为 stopping。`,
        `Agent session state cannot transition from ${current} to stopping.`,
        { from: current, to: next },
      )
    }
    if (next === 'stopped') {
      if (current === 'stopping' || isActiveState(current) || (opts.close && (current === 'running' || current === 'idle'))) return
      throw invalidState(`Agent 会话状态不能从 ${current} 转为 stopped。`, `Agent session state cannot transition from ${current} to stopped.`, {
        from: current,
        to: next,
      })
    }
    if (next === 'exited' || next === 'failed' || next === 'unknown') {
      if (isActiveState(current) || current === 'stopping') return
      throw invalidState(
        `Agent 会话状态不能从 ${current} 转为 ${next}。`,
        `Agent session state cannot transition from ${current} to ${next}.`,
        { from: current, to: next },
      )
    }
    throw invalidState(`未知的 Agent 会话状态：${next}。`, `Unknown agent session state: ${next}.`, {
      from: current,
      to: next,
    })
  }

  private transitionState(
    sessionId: string,
    nextState: AgentSessionState,
    opts: {
      live?: LiveSession | null
      reason?: string
      exitCode?: number | null
      errorJson?: unknown
      endedAt?: string
      pid?: number | null
      clearEnd?: boolean
      restart?: boolean
      close?: boolean
      force?: boolean
      skipRevoke?: boolean
      touch?: boolean
      details?: Record<string, unknown>
    } = {},
  ): void {
    const row = this.requireRow(sessionId)
    const current = row.state as AgentSessionState
    if (current === nextState && !opts.force && !opts.restart) return
    this.validateTransition(current, nextState, { restart: opts.restart, close: opts.close })
    const live = opts.live ?? this.live.get(sessionId) ?? null
    const now = nowIso()
    const fields: Record<string, string | number | null> = {
      state: nextState,
      updated_at: now,
    }
    if (opts.touch !== false) fields.last_activity_at = now
    const terminal = isTerminalState(nextState)
    if (terminal) {
      fields.ended_at = opts.endedAt ?? row.ended_at ?? now
      if (opts.exitCode !== undefined) fields.exit_code = opts.exitCode
      if (opts.errorJson !== undefined) {
        fields.error_json = opts.errorJson === null ? null : JSON.stringify(opts.errorJson)
      }
    } else if (nextState === 'starting' && opts.restart) {
      fields.ended_at = null
      fields.exit_code = null
      fields.error_json = null
    }
    if (opts.pid !== undefined) fields.pid = opts.pid
    this.setRowFields(sessionId, fields)
    if (live) {
      live.state = nextState
      if (terminal) {
        live.intentionalStop = false
        if (live.idleTimer) clearTimeout(live.idleTimer)
        live.idleTimer = undefined
        live.idleGeneration += 1
      }
    }
    const eventPayload: Record<string, unknown> = {
      state: nextState,
      previousState: current,
      ...(opts.reason ? { reason: opts.reason } : {}),
      ...(opts.exitCode !== undefined && opts.exitCode !== null ? { exitCode: opts.exitCode } : {}),
      ...(opts.restart ? { restart: true } : {}),
      ...(opts.details ?? {}),
    }
    try {
      this.appendEvent(sessionId, 'state', 'system', eventPayload)
    } catch {
      // best-effort persistence
    }
    const updatedRow = this.readRow(sessionId) ?? row
    const runId = live && live.runId !== null ? live.runId : this.lookupRunContext(sessionId).runId
    this.emitStudioEvent(
      'studio.agent.session',
      updatedRow,
      live,
      {
        sessionId,
        state: nextState,
        previousState: current,
        agentId: updatedRow.agent_id,
        mode: updatedRow.mode,
        title: updatedRow.title,
        worktreePath: updatedRow.worktree_path,
        model: updatedRow.model,
        ...(opts.reason ? { reason: opts.reason } : {}),
        ...(opts.exitCode !== undefined && opts.exitCode !== null ? { exitCode: opts.exitCode } : {}),
      },
      runId,
    )
    this.notifyStateChange({
      sessionId,
      state: nextState,
      previousState: current,
      exitCode: opts.exitCode ?? updatedRow.exit_code ?? null,
      runId,
      at: now,
    })
    if (terminal) {
      if (!opts.skipRevoke) {
        try {
          revokeSessionTokens(this.db, sessionId)
        } catch {
          // token revocation is idempotent
        }
      }
      if (live) this.failQueued(live, nextState, opts.reason ?? nextState)
    }
  }

  // ---- Output ring buffer & chat turn finalization ------------------------

  private appendOutputChunk(live: LiveSession, text: string): void {
    if (!text) return
    const data = text
    const lines = (data.match(/\n/g) ?? []).length
    const bytes = Buffer.byteLength(data, 'utf8')
    const seq = live.nextSeq
    live.nextSeq += 1
    live.lastSeqSent = seq
    live.chunks.push({ seq, data, bytes, lines })
    live.totalBytes += bytes
    live.totalLines += lines
    this.trimRing(live)
  }

  private trimRing(live: LiveSession): void {
    while (live.totalBytes > this.maxOutputBytes || live.totalLines > this.maxOutputLines) {
      const oldest = live.chunks[0]
      if (!oldest) break
      if (live.totalBytes > this.maxOutputBytes) {
        const excess = live.totalBytes - this.maxOutputBytes
        if (live.chunks.length > 1 && oldest.bytes <= excess) {
          live.chunks.shift()
          live.totalBytes -= oldest.bytes
          live.totalLines -= oldest.lines
          if (oldest.seq > live.droppedBefore) live.droppedBefore = oldest.seq
          live.overflowed = true
          continue
        }
        // Keep the most recent bytes by trimming the head of the oldest chunk.
        const buffer = Buffer.from(oldest.data, 'utf8')
        let cut = Math.min(excess, buffer.length)
        while (cut < buffer.length && (buffer[cut]! & 0xc0) === 0x80) cut += 1
        const nextData = buffer.subarray(cut).toString('utf8')
        const nextBytes = Buffer.byteLength(nextData, 'utf8')
        const nextLines = (nextData.match(/\n/g) ?? []).length
        live.totalBytes -= oldest.bytes - nextBytes
        live.totalLines -= oldest.lines - nextLines
        oldest.data = nextData
        oldest.bytes = nextBytes
        oldest.lines = nextLines
        if (oldest.seq > live.droppedBefore) live.droppedBefore = oldest.seq
        live.overflowed = true
        if (nextBytes === 0 && nextLines === 0 && live.chunks.length > 1) {
          live.chunks.shift()
        }
        continue
      }
      const excessLines = live.totalLines - this.maxOutputLines
      if (live.chunks.length > 1 && oldest.lines <= excessLines) {
        live.chunks.shift()
        live.totalBytes -= oldest.bytes
        live.totalLines -= oldest.lines
        if (oldest.seq > live.droppedBefore) live.droppedBefore = oldest.seq
        live.overflowed = true
        continue
      }
      let offset = 0
      let removedLines = 0
      while (removedLines < excessLines) {
        const newline = oldest.data.indexOf('\n', offset)
        if (newline === -1) break
        offset = newline + 1
        removedLines += 1
      }
      if (offset === 0) {
        live.overflowed = true
        break
      }
      const nextData = oldest.data.slice(offset)
      const nextBytes = Buffer.byteLength(nextData, 'utf8')
      const nextLines = (nextData.match(/\n/g) ?? []).length
      live.totalBytes -= oldest.bytes - nextBytes
      live.totalLines -= oldest.lines - nextLines
      oldest.data = nextData
      oldest.bytes = nextBytes
      oldest.lines = nextLines
      if (oldest.seq > live.droppedBefore) live.droppedBefore = oldest.seq
      live.overflowed = true
      if (nextBytes === 0 && live.chunks.length > 1) live.chunks.shift()
    }
  }

  private hasVisibleText(raw: string): boolean {
    const stripped = raw
      .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
      .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
      .replace(/\x1b[@-_]/g, '')
      .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
    return stripped.trim().length > 0
  }

  private scheduleIdle(live: LiveSession): void {
    if (!live.alive || this.isPrintLive(live)) return
    if (live.idleTimer) clearTimeout(live.idleTimer)
    const generation = live.idleGeneration + 1
    live.idleGeneration = generation
    live.idleTimer = setTimeout(() => {
      live.idleTimer = undefined
      if (generation !== live.idleGeneration || !live.alive) return
      try {
        this.handleIdle(live)
      } catch (error) {
        this.deps.logger?.warn?.({ err: String(error) }, 'Agent session idle handling failed')
      }
    }, this.idleDebounceMs)
    live.idleTimer.unref?.()
  }

  private handleIdle(live: LiveSession): void {
    if (!live.alive || this.isPrintLive(live)) return
    const row = this.readRow(live.sessionId)
    if (!row || row.state !== 'running' || live.state !== 'running') return
    this.finalizeChatTurn(live, row)
    const fresh = this.readRow(live.sessionId)
    if (!fresh || fresh.state !== 'running') return
    try {
      this.transitionState(live.sessionId, 'idle', { live, reason: 'idle_debounce' })
    } catch {
      return
    }
    if (live.alive && live.queued.length > 0) {
      const next = live.queued.shift()
      if (next) this.deliverQueuedMessage(live, next)
    }
  }

  private handleData(live: LiveSession, epoch: number, text: string): void {
    if (live.processEpoch !== epoch || live.exitedEpoch === epoch || !text) return
    this.appendOutputChunk(live, text)
    if (live.mode === 'chat') {
      const remaining = 100_000 - live.turnOutput.length
      if (remaining > 0) live.turnOutput += text.slice(0, remaining)
      if (text.length > remaining) live.turnOutputTruncated = true
    }
    const now = nowIso()
    try {
      this.setRowFields(live.sessionId, { last_activity_at: now, updated_at: now })
    } catch {
      // row may be mid-transition
    }
    const row = this.readRow(live.sessionId)
    if (live.alive && row && live.state === 'idle' && row.state === 'idle') {
      try {
        this.transitionState(live.sessionId, 'running', { live, reason: 'output' })
      } catch {
        // state may have been updated concurrently
      }
    }
    if (live.alive) this.scheduleIdle(live)
  }

  private finalizeChatTurn(live: LiveSession, row: SessionRow): void {
    if (live.mode !== 'chat' || this.isPrintLive(live)) return
    const raw = live.turnOutput
    const rawTruncated = live.turnOutputTruncated
    live.turnOutput = ''
    live.turnOutputTruncated = false
    if (!raw || !this.hasVisibleText(raw)) return
    const truncated = rawTruncated || raw.length > 40_000
    const body = raw.length > 40_000 ? raw.slice(0, 40_000) : raw
    const now = nowIso()
    live.turnCounter += 1
    const messageId = makeId('MSG')
    const clientId = `out:${live.sessionId}:${live.turnCounter}:${live.processEpoch}`
    try {
      this.db
        .prepare(
          `INSERT INTO studio_agent_messages(
            id, session_id, client_request_id, direction, body, attachments_json, state, error_json, created_at, delivered_at, applied_at
          ) VALUES (?, ?, ?, 'out', ?, '[]', 'delivered', NULL, ?, ?, NULL)`,
        )
        .run(messageId, live.sessionId, clientId, body, now, now)
      const payload: Record<string, unknown> = {
        messageId,
        clientId,
        direction: 'out',
        state: 'delivered',
        body,
        attachments: [],
        source: 'pty',
        raw: true,
        truncated,
        createdAt: now,
        deliveredAt: now,
      }
      this.appendEvent(live.sessionId, 'message', 'assistant', payload)
      this.setRowFields(live.sessionId, { last_activity_at: now, updated_at: now })
      this.emitStudioEvent('studio.agent.message', row, live, {
        sessionId: live.sessionId,
        messageId,
        direction: 'out',
        state: 'delivered',
        source: 'pty',
        preview: body.slice(0, 200),
        createdAt: now,
      })
    } catch (error) {
      this.deps.logger?.warn?.({ err: String(error) }, 'Failed to persist assistant chat turn')
    }
  }

  // ---- Print-strategy turn execution --------------------------------------

  private printTurnEnv(
    live: LiveSession,
    launch: AgentLaunchSpec,
  ): { env: Record<string, string>; envKeys: string[] } {
    if (!live.controlToken) {
      throw new Error('Agent session control token is unavailable for print turn.')
    }
    return this.buildChildEnv(launch, live.controlToken, {
      sessionId: live.sessionId,
      runId: live.runId,
      role: live.role,
      taskId: live.taskId,
      dispatchId: live.dispatchId,
    })
  }

  private startPrintTurn(live: LiveSession, row: SessionRow, prompt: string): AgentLaunchSpec {
    if (!live.alive) {
      throw sessionNotRunning(row)
    }
    if (live.turnActive || live.child) {
      throw new ApiError(409, 'INVALID_STATE_TRANSITION', 'Agent 会话正在执行轮次。', 'Agent session already has an active turn.', {
        sessionId: live.sessionId,
      })
    }
    const profile = row.profile_id ? this.deps.runtime.getProfile(row.profile_id) : null
    const previousLaunch = live.launch
    const launch = this.deps.runtime.buildLaunch(row.agent_id, {
      mode: 'chat',
      model: row.model,
      effort: row.effort,
      prompt,
      profile,
      profileId: row.profile_id,
      cwd: row.worktree_path ?? previousLaunch?.cwd ?? null,
      externalSessionId: live.externalSessionId ?? row.external_session_id ?? null,
      resumeExternalSession: live.externalSessionEstablished,
    })
    if (launch.chatStrategy !== 'print' || !launch.print) {
      throw new Error('Adapter does not support print chat turns.')
    }
    const childEnv = this.printTurnEnv(live, launch)
    const now = nowIso()
    const generatedExternal = launch.print.externalSessionId
    if (generatedExternal && generatedExternal !== (live.externalSessionId ?? null)) {
      live.externalSessionId = generatedExternal
      try {
        this.setRowFields(live.sessionId, { external_session_id: generatedExternal, updated_at: now })
      } catch {
        // row is present in normal flow
      }
    }
    live.processEpoch += 1
    const epoch = live.processEpoch
    live.exitedEpoch = 0
    live.turnActive = true
    live.turnInterrupted = false
    live.backend = 'pipe'
    live.child = null
    live.ptyProcess = null
    live.dataSub = null
    live.exitSub = null
    live.stdoutDecoder = null
    live.stderrDecoder = null
    live.pid = null
    live.turnStdout = ''
    live.turnStderr = ''
    live.turnStdoutTruncated = false
    live.turnStderrTruncated = false
    live.turnOutput = ''
    live.turnOutputTruncated = false
    live.launch = launch
    live.resetExitPromise()

    let child: ChildProcessWithoutNullStreams
    try {
      child = crossSpawn(launch.executable, launch.args, {
        cwd: launch.cwd,
        env: childEnv.env,
        shell: false,
        windowsHide: true,
        stdio: 'pipe',
        detached: process.platform !== 'win32',
      }) as unknown as ChildProcessWithoutNullStreams
    } catch (error) {
      live.turnActive = false
      live.launch = previousLaunch
      throw error
    }
    live.child = child
    live.pid = typeof child.pid === 'number' && child.pid > 0 ? child.pid : null
    live.stdoutDecoder = new StringDecoder('utf8')
    live.stderrDecoder = new StringDecoder('utf8')
    child.stdout?.on('data', (chunk: Buffer) => {
      if (live.processEpoch !== epoch) return
      const text = live.stdoutDecoder?.write(chunk) ?? ''
      if (text) this.handlePrintOutput(live, epoch, 'stdout', text)
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      if (live.processEpoch !== epoch) return
      const text = live.stderrDecoder?.write(chunk) ?? ''
      if (text) this.handlePrintOutput(live, epoch, 'stderr', text)
    })
    child.stdin?.on('error', () => {
      // EPIPE races with process exit; close/error is the source of truth.
    })
    if (launch.print.promptTransport === 'stdin') {
      try {
        child.stdin?.end(launch.print.stdin ?? '', 'utf8')
      } catch {
        // stdin may already be closed by an immediately-exiting CLI
      }
    } else {
      try {
        child.stdin?.end()
      } catch {
        // ignore
      }
    }
    child.on('error', (error: Error) => {
      if (live.processEpoch !== epoch) return
      this.handlePrintTurnExit(live, epoch, null, null, { errorMessage: error.message })
    })
    child.on('close', (code, signal) => {
      if (live.processEpoch !== epoch) return
      const outTail = live.stdoutDecoder?.end() ?? ''
      if (outTail) this.handlePrintOutput(live, epoch, 'stdout', outTail)
      const errTail = live.stderrDecoder?.end() ?? ''
      if (errTail) this.handlePrintOutput(live, epoch, 'stderr', errTail)
      this.handlePrintTurnExit(live, epoch, typeof code === 'number' ? code : null, signal ?? null)
    })
    try {
      this.setRowFields(live.sessionId, {
        pid: live.pid,
        env_keys_json: JSON.stringify(childEnv.envKeys),
        last_activity_at: now,
        updated_at: now,
      })
    } catch {
      // row is present in normal flow
    }
    return launch
  }

  private handlePrintOutput(live: LiveSession, epoch: number, stream: 'stdout' | 'stderr', text: string): void {
    if (live.processEpoch !== epoch || !text) return
    this.appendOutputChunk(live, text)
    if (stream === 'stdout') {
      const remaining = PRINT_TURN_CAPTURE_LIMIT - live.turnStdout.length
      if (remaining > 0) live.turnStdout += text.slice(0, remaining)
      if (text.length > remaining) live.turnStdoutTruncated = true
    } else {
      const remaining = PRINT_STDERR_CAPTURE_LIMIT - live.turnStderr.length
      if (remaining > 0) live.turnStderr += text.slice(0, remaining)
      if (text.length > remaining) live.turnStderrTruncated = true
    }
    const now = nowIso()
    try {
      this.setRowFields(live.sessionId, { last_activity_at: now, updated_at: now })
    } catch {
      // row may be mid-transition
    }
    try {
      this.appendEvent(live.sessionId, 'output', stream === 'stdout' ? 'assistant' : 'system', {
        stream,
        text: text.slice(0, 4000),
        truncated: text.length > 4000,
        strategy: 'print',
      })
    } catch {
      // best effort
    }
  }

  private persistPrintAssistantMessage(
    live: LiveSession,
    row: SessionRow,
    parsed: ParsedPrintOutput,
    truncatedInput: boolean,
  ): void {
    const rawBody = parsed.body
    if (!rawBody || !this.hasVisibleText(rawBody)) return
    const truncated = truncatedInput || rawBody.length > 40_000
    const body = rawBody.length > 40_000 ? rawBody.slice(0, 40_000) : rawBody
    const now = nowIso()
    live.turnCounter += 1
    const messageId = makeId('MSG')
    const clientId = `out:${live.sessionId}:${live.turnCounter}:${live.processEpoch}`
    const source = parsed.structured ? 'structured' : 'print'
    try {
      this.db
        .prepare(
          `INSERT INTO studio_agent_messages(
            id, session_id, client_request_id, direction, body, attachments_json, state, error_json, created_at, delivered_at, applied_at
          ) VALUES (?, ?, ?, 'out', ?, '[]', 'delivered', NULL, ?, ?, NULL)`,
        )
        .run(messageId, live.sessionId, clientId, body, now, now)
      const payload: Record<string, unknown> = {
        messageId,
        clientId,
        direction: 'out',
        state: 'delivered',
        body,
        attachments: [],
        source,
        strategy: 'print',
        format: parsed.structured ? 'json' : 'text',
        raw: !parsed.structured,
        truncated,
        createdAt: now,
        deliveredAt: now,
      }
      this.appendEvent(live.sessionId, 'message', 'assistant', payload)
      this.setRowFields(live.sessionId, { last_activity_at: now, updated_at: now })
      this.emitStudioEvent('studio.agent.message', row, live, {
        sessionId: live.sessionId,
        messageId,
        direction: 'out',
        state: 'delivered',
        source,
        strategy: 'print',
        preview: body.slice(0, 200),
        createdAt: now,
      })
    } catch (error) {
      this.deps.logger?.warn?.({ err: String(error) }, 'Failed to persist print chat turn')
    }
  }

  private finishPrintTurnIdle(live: LiveSession, row: SessionRow, reason: string): void {
    if (!live.alive) return
    const fresh = this.readRow(live.sessionId) ?? row
    if (fresh.state === 'running' && live.state === 'running') {
      try {
        this.transitionState(live.sessionId, 'idle', { live, reason })
      } catch (error) {
        this.deps.logger?.warn?.({ err: String(error) }, 'Print turn idle transition failed')
      }
    }
    if (!live.alive) return
    const latest = this.readRow(live.sessionId)
    if (latest?.state === 'idle') this.flushNextPrintQueued(live)
  }

  private handlePrintTurnExit(
    live: LiveSession,
    epoch: number,
    code: number | null,
    signal: string | null,
    opts: { errorMessage?: string } = {},
  ): void {
    if (live.processEpoch !== epoch || live.exitedEpoch === epoch) return
    live.exitedEpoch = epoch
    live.turnActive = false
    live.child = null
    live.pid = null
    live.stdoutDecoder = null
    live.stderrDecoder = null
    try {
      live.resolveExit()
    } catch {
      // ignore
    }
    const row = this.readRow(live.sessionId)
    if (!row) return
    if (live.restarting) {
      live.alive = false
      return
    }
    if (live.intentionalStop || row.state === 'stopping') {
      live.alive = false
      return
    }
    try {
      this.setRowFields(live.sessionId, { pid: null })
    } catch {
      // ignore
    }
    const stdout = live.turnStdout
    const stderr = live.turnStderr
    const stdoutTruncated = live.turnStdoutTruncated
    const interrupted = live.turnInterrupted
    const launch = live.launch
    live.turnStdout = ''
    live.turnStderr = ''
    live.turnStdoutTruncated = false
    live.turnStderrTruncated = false
    live.turnOutput = ''
    live.turnOutputTruncated = false
    live.turnInterrupted = false
    const sessionId = live.sessionId

    if (opts.errorMessage) {
      try {
        this.appendEvent(sessionId, 'error', 'system', {
          code: 'TURN_SPAWN_FAILED',
          message: opts.errorMessage.slice(0, 500),
          exitCode: null,
          signal: null,
          strategy: 'print',
        })
      } catch {
        // best effort
      }
      live.alive = false
      try {
        this.transitionState(sessionId, 'failed', {
          live,
          reason: 'turn_spawn_failed',
          errorJson: { kind: 'process_error', message: opts.errorMessage.slice(0, 500) },
        })
      } catch (error) {
        this.deps.logger?.warn?.({ err: String(error) }, 'Print turn spawn failure transition failed')
      }
      return
    }

    if (interrupted) {
      try {
        this.appendEvent(sessionId, 'error', 'system', {
          code: 'TURN_INTERRUPTED',
          interrupted: true,
          message: 'Print turn interrupted by operator.',
          exitCode: code,
          signal,
          stderr: stderr.slice(-1000),
          strategy: 'print',
        })
      } catch {
        // best effort
      }
      this.finishPrintTurnIdle(live, row, 'turn_interrupted')
      return
    }

    if (code === 0 && !signal) {
      const format = launch?.print?.outputFormat ?? 'text'
      const parsed = parsePrintOutput(format, stdout)
      if (parsed.externalSessionId && PRINT_SESSION_ID_RE.test(parsed.externalSessionId)) {
        if (parsed.externalSessionId !== (row.external_session_id ?? null)) {
          live.externalSessionId = parsed.externalSessionId
          try {
            this.setRowFields(sessionId, { external_session_id: parsed.externalSessionId, updated_at: nowIso() })
          } catch {
            // ignore
          }
        }
        live.externalSessionEstablished = true
      } else if (launch?.print?.externalSessionId) {
        live.externalSessionEstablished = true
      }
      if (parsed.isError) {
        try {
          this.appendEvent(sessionId, 'error', 'system', {
            code: 'TURN_FAILED',
            message: parsed.errorMessage ?? 'Print adapter reported an error.',
            exitCode: 0,
            signal: null,
            stderr: stderr.slice(-1000),
            strategy: 'print',
          })
        } catch {
          // best effort
        }
      } else {
        this.persistPrintAssistantMessage(live, row, parsed, stdoutTruncated)
      }
      this.finishPrintTurnIdle(live, row, 'turn_completed')
      return
    }

    if (launch?.print?.resumeMode === 'resume' && !live.externalSessionEstablished) {
      live.externalSessionId = null
      try {
        this.setRowFields(sessionId, { external_session_id: null })
      } catch {
        // ignore
      }
    }
    const message =
      code !== null
        ? `Print turn exited with code ${code}.`
        : `Print turn terminated by signal ${signal ?? 'unknown'}.`
    try {
      this.appendEvent(sessionId, 'error', 'system', {
        code: 'TURN_FAILED',
        message,
        exitCode: code,
        signal,
        stderr: stderr.slice(-2000),
        strategy: 'print',
      })
    } catch {
      // best effort
    }
    this.finishPrintTurnIdle(live, row, 'turn_failed')
  }

  private deliverIncomingPrint(
    sessionId: string,
    row: SessionRow,
    live: LiveSession,
    clientId: string,
    body: string,
    attachments: unknown[],
    timing: 'auto' | 'after_turn' | 'steer',
    extra: { steering?: boolean },
  ): {
    message: AgentMessageView
    state: AgentMessageView['state']
    sessionState: AgentSessionState
    idempotentReplay: boolean
    steering?: boolean
  } {
    let launch: AgentLaunchSpec
    try {
      launch = this.startPrintTurn(live, row, body)
    } catch (error) {
      const now = nowIso()
      const errorJson = { code: 'DELIVERY_FAILED', message: (error as Error).message.slice(0, 300) }
      const messageId = makeId('MSG')
      this.db
        .prepare(
          `INSERT INTO studio_agent_messages(
            id, session_id, client_request_id, direction, body, attachments_json, state, error_json, created_at, delivered_at, applied_at
          ) VALUES (?, ?, ?, 'in', ?, ?, 'failed', ?, ?, NULL, NULL)`,
        )
        .run(messageId, sessionId, clientId, body, JSON.stringify(attachments), JSON.stringify(errorJson), now)
      this.appendEvent(sessionId, 'message', 'user', {
        messageId,
        clientId,
        direction: 'in',
        state: 'failed',
        body,
        attachments,
        timing,
        error: errorJson,
        createdAt: now,
      })
      this.appendEvent(sessionId, 'error', 'system', { message: errorJson.message, messageId })
      throw error instanceof ApiError
        ? error
        : new ApiError(422, 'CAPABILITY_UNSUPPORTED', `无法启动 Agent 轮次：${errorJson.message}`, 'Failed to start agent turn.', {
            sessionId,
            messageId,
          })
    }
    void launch
    const now = nowIso()
    const messageId = makeId('MSG')
    this.db
      .prepare(
        `INSERT INTO studio_agent_messages(
          id, session_id, client_request_id, direction, body, attachments_json, state, error_json, created_at, delivered_at, applied_at
        ) VALUES (?, ?, ?, 'in', ?, ?, 'delivered', NULL, ?, ?, NULL)`,
      )
      .run(messageId, sessionId, clientId, body, JSON.stringify(attachments), now, now)
    const payload: Record<string, unknown> = {
      messageId,
      clientId,
      direction: 'in',
      state: 'delivered',
      body,
      attachments,
      timing,
      ...(extra.steering ? { steer: true } : {}),
      createdAt: now,
      deliveredAt: now,
    }
    this.appendEvent(sessionId, 'message', 'user', payload)
    this.setRowFields(sessionId, { last_activity_at: now, updated_at: now })
    const current = this.readRow(sessionId) ?? row
    let sessionState = current.state as AgentSessionState
    if (current.state === 'idle') {
      try {
        this.transitionState(sessionId, 'running', {
          live,
          reason: extra.steering ? 'steer' : 'message',
        })
        sessionState = 'running'
      } catch {
        sessionState = (this.readRow(sessionId)?.state ?? current.state) as AgentSessionState
      }
    }
    const updatedRow = this.readRow(sessionId) ?? row
    this.emitStudioEvent('studio.agent.message', updatedRow, live, {
      sessionId,
      messageId,
      direction: 'in',
      state: 'delivered',
      preview: body.slice(0, 200),
      ...(extra.steering ? { steer: true } : {}),
    })
    const inserted = this.db
      .prepare('SELECT * FROM studio_agent_messages WHERE id = ?')
      .get(messageId) as unknown as MessageRow
    return {
      message: mapMessageRow(inserted),
      state: 'delivered',
      sessionState,
      idempotentReplay: false,
      ...(extra.steering ? { steering: true } : {}),
    }
  }

  private deliverInitialPrintPrompt(live: LiveSession, prompt: string): void {
    const row = this.requireRow(live.sessionId)
    let launch: AgentLaunchSpec
    try {
      launch = this.startPrintTurn(live, row, prompt)
    } catch (error) {
      const now = nowIso()
      const errorJson = { kind: 'write_failed', message: (error as Error).message.slice(0, 300) }
      const messageId = makeId('MSG')
      const clientId = `initial:${live.sessionId}:${live.processEpoch}`
      try {
        this.db
          .prepare(
            `INSERT INTO studio_agent_messages(
              id, session_id, client_request_id, direction, body, attachments_json, state, error_json, created_at, delivered_at, applied_at
            ) VALUES (?, ?, ?, 'in', ?, '[]', 'failed', ?, ?, NULL, NULL)`,
          )
          .run(messageId, live.sessionId, clientId, prompt, JSON.stringify(errorJson), now)
        this.appendEvent(live.sessionId, 'message', 'user', {
          messageId,
          clientId,
          direction: 'in',
          state: 'failed',
          body: prompt,
          attachments: [],
          timing: 'auto',
          source: 'initial',
          error: errorJson,
          createdAt: now,
        })
        this.appendEvent(live.sessionId, 'error', 'system', { message: errorJson.message, messageId })
      } catch {
        // ignore
      }
      const fresh = this.readRow(live.sessionId)
      if (fresh?.state === 'running' && live.state === 'running') {
        try {
          this.transitionState(live.sessionId, 'idle', { live, reason: 'initial_failed' })
        } catch {
          // ignore
        }
      }
      return
    }
    const now = nowIso()
    const messageId = makeId('MSG')
    const clientId = `initial:${live.sessionId}:${live.processEpoch}`
    void launch
    try {
      this.db
        .prepare(
          `INSERT INTO studio_agent_messages(
            id, session_id, client_request_id, direction, body, attachments_json, state, error_json, created_at, delivered_at, applied_at
          ) VALUES (?, ?, ?, 'in', ?, '[]', 'delivered', NULL, ?, ?, NULL)`,
        )
        .run(messageId, live.sessionId, clientId, prompt, now, now)
      this.appendEvent(live.sessionId, 'message', 'user', {
        messageId,
        clientId,
        direction: 'in',
        state: 'delivered',
        body: prompt,
        attachments: [],
        timing: 'auto',
        source: 'initial',
        createdAt: now,
        deliveredAt: now,
      })
      this.setRowFields(live.sessionId, { last_activity_at: now, updated_at: now })
      const fresh = this.readRow(live.sessionId)
      if (fresh) {
        this.emitStudioEvent('studio.agent.message', fresh, live, {
          sessionId: live.sessionId,
          messageId,
          direction: 'in',
          state: 'delivered',
          preview: prompt.slice(0, 200),
        })
      }
    } catch (error) {
      this.deps.logger?.warn?.({ err: String(error) }, 'Failed to persist initial print prompt')
    }
  }

  private deliverQueuedPrint(live: LiveSession, item: QueuedMessage): boolean {
    const row = this.readRow(live.sessionId)
    if (!row || !live.alive) {
      this.failQueuedItem(live, item, 'stopped', 'session_not_alive')
      return false
    }
    try {
      this.startPrintTurn(live, row, item.body)
    } catch (error) {
      const errorJson = { code: 'DELIVERY_FAILED', message: (error as Error).message.slice(0, 300) }
      try {
        this.db
          .prepare(
            `UPDATE studio_agent_messages SET state = 'failed', error_json = ? WHERE id = ? AND state = 'queued'`,
          )
          .run(JSON.stringify(errorJson), item.messageId)
        this.updateEventPayload(item.eventId, { ...item.payload, state: 'failed', error: errorJson })
        this.appendEvent(live.sessionId, 'error', 'system', { message: errorJson.message, messageId: item.messageId })
        const latest = this.readRow(live.sessionId)
        if (latest) {
          this.emitStudioEvent('studio.agent.message', latest, live, {
            sessionId: live.sessionId,
            messageId: item.messageId,
            direction: 'in',
            state: 'failed',
            preview: item.body.slice(0, 200),
          })
        }
      } catch {
        // best effort
      }
      return false
    }
    const now = nowIso()
    try {
      this.db
        .prepare(
          `UPDATE studio_agent_messages
           SET state = 'delivered', delivered_at = ?
           WHERE id = ? AND state = 'queued'`,
        )
        .run(now, item.messageId)
      const payload = { ...item.payload, state: 'delivered', deliveredAt: now }
      this.updateEventPayload(item.eventId, payload)
      this.setRowFields(live.sessionId, { last_activity_at: now, updated_at: now })
      const current = this.readRow(live.sessionId) ?? row
      if (current.state === 'idle') {
        this.transitionState(live.sessionId, 'running', { live, reason: 'queued_message' })
      }
      const latest = this.readRow(live.sessionId)
      if (latest) {
        this.emitStudioEvent('studio.agent.message', latest, live, {
          sessionId: live.sessionId,
          messageId: item.messageId,
          direction: 'in',
          state: 'delivered',
          preview: item.body.slice(0, 200),
        })
      }
    } catch (error) {
      this.deps.logger?.warn?.({ err: String(error) }, 'Queued print message delivery persistence failed')
    }
    return true
  }

  private flushNextPrintQueued(live: LiveSession): void {
    while (live.alive && !live.turnActive && live.queued.length > 0) {
      const next = live.queued.shift()
      if (!next) break
      const started = this.deliverQueuedPrint(live, next)
      if (started) break
    }
  }

  private async interruptPrintTurn(sessionId: string, live: LiveSession): Promise<Record<string, unknown>> {
    const active = Boolean(live.turnActive && live.child)
    const epoch = live.processEpoch
    const pid = live.pid ?? undefined
    const mode = 'process-tree-signal'
    if (active) {
      live.turnInterrupted = true
      if (process.platform === 'win32') {
        if (pid) await terminateProcessTree(pid, { platform: 'win32' })
      } else {
        if (pid) {
          try {
            process.kill(-pid, 'SIGINT')
          } catch {
            try {
              process.kill(pid, 'SIGINT')
            } catch {
              // already gone
            }
          }
        }
        const exited = await waitForPromise(live.exitPromise, Math.min(this.stopGraceMs, 1500))
        if (!exited && live.turnActive && live.processEpoch === epoch && pid) {
          await terminateProcessTree(pid, { platform: process.platform, processGroup: true, graceMs: 250 })
          const exited2 = await waitForPromise(live.exitPromise, 1200)
          if (!exited2 && live.turnActive && live.processEpoch === epoch) {
            this.handlePrintTurnExit(live, epoch, null, null, {})
          }
        }
      }
    }
    const now = nowIso()
    this.appendEvent(sessionId, 'status', 'system', {
      action: 'interrupt',
      mode,
      active,
      createdAt: now,
    })
    try {
      this.setRowFields(sessionId, { last_activity_at: now, updated_at: now })
    } catch {
      // ignore
    }
    return { session: this.view(sessionId), action: 'interrupt', applied: true, mode }
  }

  private failQueuedItem(live: LiveSession, item: QueuedMessage, state: string, reason: string): void {
    const error = { code: 'SESSION_ENDED', state, reason }
    try {
      this.db
        .prepare(
          `UPDATE studio_agent_messages
           SET state = 'failed', error_json = ?
           WHERE id = ? AND state = 'queued'`,
        )
        .run(JSON.stringify(error), item.messageId)
      this.updateEventPayload(item.eventId, { ...item.payload, state: 'failed', error })
      const row = this.readRow(live.sessionId)
      if (row) {
        this.emitStudioEvent('studio.agent.message', row, live, {
          sessionId: live.sessionId,
          messageId: item.messageId,
          direction: 'in',
          state: 'failed',
          preview: item.body.slice(0, 200),
        })
      }
    } catch {
      // best effort
    }
  }

  private failQueued(live: LiveSession, state: string, reason: string): void {
    while (live.queued.length > 0) {
      const item = live.queued.shift()
      if (!item) continue
      this.failQueuedItem(live, item, state, reason)
    }
  }

  // ---- Process helpers ----------------------------------------------------

  private buildChildEnv(
    launch: AgentLaunchSpec,
    rawToken: string,
    info: {
      sessionId: string
      runId: string | null
      role: string | null
      taskId: string | null
      dispatchId: string | null
    },
  ): { env: Record<string, string>; envKeys: string[] } {
    const allowed = new Set(launch.envKeys)
    const sanitized = sanitizeChildProcessEnv(process.env, { allow: launch.envKeys })
    const env: Record<string, string> = {}
    for (const [key, value] of Object.entries(sanitized)) {
      if (typeof value !== 'string') continue
      const upper = key.toUpperCase()
      if (
        upper.startsWith('MATRIX_AGENT_') ||
        upper.startsWith('MATRIX_STUDIO_') ||
        upper.startsWith('MATRIX_COLLAB_') ||
        upper.startsWith('RELAY_')
      ) {
        continue
      }
      env[key] = value
    }
    for (const [key, value] of Object.entries(launch.env)) {
      if (allowed.has(key) && typeof value === 'string') env[key] = value
    }
    const authToken = this.deps.env.authToken?.trim()
    if (authToken && authToken.length >= 4) {
      const preserve = new Set([
        'PATH',
        'PATHEXT',
        'SYSTEMROOT',
        'WINDIR',
        'COMSPEC',
        'HOME',
        'USERPROFILE',
        'APPDATA',
        'LOCALAPPDATA',
        'TEMP',
        'TMP',
        'SYSTEMDRIVE',
        'PROGRAMFILES',
        'PROGRAMFILES(X86)',
        'PROGRAMDATA',
        'OS',
        'HOMEDRIVE',
        'HOMEPATH',
      ])
      for (const [key, value] of Object.entries(env)) {
        if (preserve.has(key.toUpperCase())) continue
        if (value === authToken || (authToken.length >= 8 && value.includes(authToken))) delete env[key]
      }
    }
    const port = this.deps.env.port > 0 ? this.deps.env.port : 4080
    env.MATRIX_STUDIO_URL = `http://127.0.0.1:${port}`
    env.MATRIX_AGENT_SESSION_ID = info.sessionId
    env.MATRIX_AGENT_TOKEN = rawToken
    if (info.runId) env.MATRIX_COLLAB_RUN_ID = info.runId
    if (info.role) env.MATRIX_COLLAB_ROLE = info.role
    if (info.taskId) env.MATRIX_COLLAB_TASK_ID = info.taskId
    if (info.dispatchId) env.MATRIX_COLLAB_DISPATCH_ID = info.dispatchId
    const envKeys = new Set<string>()
    for (const key of launch.envKeys) if (key in env) envKeys.add(key)
    envKeys.add('MATRIX_STUDIO_URL')
    envKeys.add('MATRIX_AGENT_SESSION_ID')
    envKeys.add('MATRIX_AGENT_TOKEN')
    if (info.runId) envKeys.add('MATRIX_COLLAB_RUN_ID')
    if (info.role) envKeys.add('MATRIX_COLLAB_ROLE')
    if (info.taskId) envKeys.add('MATRIX_COLLAB_TASK_ID')
    if (info.dispatchId) envKeys.add('MATRIX_COLLAB_DISPATCH_ID')
    return { env, envKeys: [...envKeys].sort() }
  }

  private async spawnLiveProcess(
    live: LiveSession,
    launch: AgentLaunchSpec,
    childEnv: Record<string, string>,
    cols: number,
    rows: number,
  ): Promise<void> {
    live.processEpoch += 1
    const epoch = live.processEpoch
    live.exitedEpoch = 0
    live.alive = true
    live.backend = 'pipe'
    live.child = null
    live.ptyProcess = null
    live.dataSub = null
    live.exitSub = null
    live.stdoutDecoder = null
    live.stderrDecoder = null
    live.pid = null
    live.cols = cols
    live.rows = rows
    live.launch = launch
    live.resetExitPromise()

    const executable = launch.executable
    const args = launch.args
    const canonicalExecutable = path.isAbsolute(executable) ? executable : executable
    const allowPty =
      process.env.MATRIX_AGENT_DISABLE_PTY !== '1' &&
      !(process.platform === 'win32' && /\.(cmd|bat)$/i.test(canonicalExecutable))

    let pty: PtyProcess | null = null
    if (allowPty) {
      const module = loadNodePty()
      if (module) {
        try {
          pty = module.spawn(executable, args, {
            name: 'xterm-256color',
            cols,
            rows,
            cwd: launch.cwd,
            env: childEnv,
          })
        } catch {
          pty = null
        }
      }
    }

    if (pty) {
      live.backend = 'pty'
      live.ptyProcess = pty
      live.pid = typeof pty.pid === 'number' && pty.pid > 0 ? pty.pid : null
      live.dataSub = pty.onData((data) => this.handleData(live, epoch, data))
      live.exitSub = pty.onExit((event) => {
        const code = typeof event.exitCode === 'number' ? event.exitCode : null
        const rawSignal = event.signal
        const signal =
          rawSignal === undefined || rawSignal === null || rawSignal === 0 || rawSignal === '0'
            ? null
            : String(rawSignal)
        this.handleExit(live, epoch, code, signal)
      })
      if (!live.pid) await waitForPtyPid(pty, 1500)
      live.pid = typeof pty.pid === 'number' && pty.pid > 0 ? pty.pid : live.pid
    } else {
      let child: ChildProcessWithoutNullStreams
      try {
        child = crossSpawn(executable, args, {
          cwd: launch.cwd,
          env: childEnv,
          shell: false,
          windowsHide: true,
          stdio: 'pipe',
          detached: process.platform !== 'win32',
        }) as unknown as ChildProcessWithoutNullStreams
      } catch (error) {
        live.alive = false
        throw error
      }
      live.backend = 'pipe'
      live.child = child
      live.pid = typeof child.pid === 'number' && child.pid > 0 ? child.pid : null
      live.stdoutDecoder = new StringDecoder('utf8')
      live.stderrDecoder = new StringDecoder('utf8')
      child.stdout?.on('data', (chunk: Buffer) => {
        const text = live.stdoutDecoder?.write(chunk) ?? ''
        if (text) this.handleData(live, epoch, text)
      })
      child.stderr?.on('data', (chunk: Buffer) => {
        const text = live.stderrDecoder?.write(chunk) ?? ''
        if (text) this.handleData(live, epoch, text)
      })
      child.stdin?.on('error', () => {
        // EPIPE races with process exit; exit/close is the source of truth.
      })
      try {
        await waitForChildSpawn(child)
      } catch (error) {
        live.alive = false
        live.child = null
        live.pid = null
        try {
          child.stdout?.removeAllListeners()
          child.stderr?.removeAllListeners()
        } catch {
          // ignore
        }
        throw error
      }
      if (live.processEpoch !== epoch) return
      child.on('error', (error: Error) => {
        if (live.processEpoch !== epoch) return
        this.handleExit(live, epoch, null, null, { errorMessage: error.message })
      })
      child.on('close', (code, signal) => {
        if (live.processEpoch !== epoch) return
        const outTail = live.stdoutDecoder?.end() ?? ''
        if (outTail) this.handleData(live, epoch, outTail)
        const errTail = live.stderrDecoder?.end() ?? ''
        if (errTail) this.handleData(live, epoch, errTail)
        this.handleExit(live, epoch, typeof code === 'number' ? code : null, signal ?? null)
      })
    }
    if (live.processEpoch !== epoch) return
    try {
      this.setRowFields(live.sessionId, { pid: live.pid, updated_at: nowIso() })
    } catch {
      // row still there in normal flow
    }
  }

  private handleExit(
    live: LiveSession,
    epoch: number,
    code: number | null,
    signal: string | null,
    opts: { errorMessage?: string } = {},
  ): void {
    if (live.processEpoch !== epoch || live.exitedEpoch === epoch) return
    live.exitedEpoch = epoch
    live.alive = false
    if (live.idleTimer) clearTimeout(live.idleTimer)
    live.idleTimer = undefined
    live.idleGeneration += 1
    const pty = live.ptyProcess
    const dataSub = live.dataSub
    const exitSub = live.exitSub
    live.ptyProcess = null
    live.child = null
    live.dataSub = null
    live.exitSub = null
    if (pty) {
      try {
        exitSub?.dispose()
      } catch {
        // ignore
      }
      try {
        dataSub?.dispose()
      } catch {
        // ignore
      }
      try {
        pty.kill()
      } catch {
        // already gone; releases ConPTY handles when exiting naturally
      }
    }
    try {
      live.resolveExit()
    } catch {
      // ignore
    }
    const row = this.readRow(live.sessionId)
    if (!row) return
    if (live.restarting) return
    this.finalizeChatTurn(live, row)
    let nextState: AgentSessionState
    let errorJson: unknown = null
    let reason = 'process_exit'
    if (live.intentionalStop || row.state === 'stopping') {
      nextState = 'stopped'
      reason = live.stopReason ?? 'stopped'
      errorJson = null
    } else if (opts.errorMessage) {
      nextState = 'failed'
      reason = 'process_error'
      errorJson = { kind: 'process_error', message: opts.errorMessage.slice(0, 500) }
    } else if (code === 0 && !signal) {
      nextState = 'exited'
      reason = 'process_exit'
      errorJson = null
    } else {
      nextState = 'failed'
      reason = 'process_exit_failure'
      const message =
        code !== null
          ? `Agent 进程异常退出（exit=${code}）。`
          : `Agent 进程被信号 ${signal ?? 'unknown'} 终止。`
      errorJson = { kind: 'process_exit', exitCode: code, signal, message }
    }
    try {
      if (nextState === 'failed') {
        this.appendEvent(live.sessionId, 'error', 'system', {
          message:
            opts.errorMessage?.slice(0, 500) ??
            `进程退出（exit=${String(code)}, signal=${String(signal)}）。`,
          exitCode: code,
          signal,
        })
      }
      this.transitionState(live.sessionId, nextState, {
        live,
        reason,
        exitCode: code,
        errorJson,
        endedAt: nowIso(),
        ...(signal ? { details: { signal } } : {}),
      })
    } catch (error) {
      this.deps.logger?.warn?.({ err: String(error) }, 'Agent session exit transition failed')
    }
  }

  private messageInputData(live: LiveSession, body: string): string {
    const normalized = body.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
    if (live.backend === 'pty') {
      const converted = normalized.replace(/\n/g, '\r')
      return normalized.endsWith('\n') ? converted : `${converted}\r`
    }
    return `${normalized}\n`
  }

  private writeToProcess(live: LiveSession, data: string): void {
    if (!live.alive) {
      const row = this.readRow(live.sessionId)
      throw sessionNotRunning(row ?? { id: live.sessionId, state: 'stopped' })
    }
    if (live.backend === 'pty' && live.ptyProcess) {
      try {
        live.ptyProcess.write(data)
        return
      } catch (error) {
        throw new ApiError(
          409,
          'AGENT_SESSION_NOT_RUNNING',
          `写入 Agent 会话失败：${(error as Error).message}`,
          `Failed to write to agent session: ${(error as Error).message}`,
          { sessionId: live.sessionId },
        )
      }
    }
    const stdin = live.child?.stdin
    if (!stdin || !stdin.writable) {
      throw new ApiError(
        409,
        'AGENT_SESSION_NOT_RUNNING',
        'Agent 会话标准输入已关闭。',
        'Agent session stdin is closed.',
        { sessionId: live.sessionId },
      )
    }
    try {
      stdin.write(data, 'utf8')
    } catch (error) {
      throw new ApiError(
        409,
        'AGENT_SESSION_NOT_RUNNING',
        `写入 Agent 会话失败：${(error as Error).message}`,
        `Failed to write to agent session: ${(error as Error).message}`,
        { sessionId: live.sessionId },
      )
    }
  }

  private markActivity(live: LiveSession, opts: { reason?: string } = {}): void {
    const now = nowIso()
    try {
      this.setRowFields(live.sessionId, { last_activity_at: now, updated_at: now })
    } catch {
      // ignore
    }
    if (this.isPrintLive(live)) return
    const row = this.readRow(live.sessionId)
    if (live.alive && row && live.state === 'idle' && row.state === 'idle') {
      try {
        this.transitionState(live.sessionId, 'running', { live, reason: opts.reason ?? 'input' })
      } catch {
        // ignore transition race
      }
    }
    if (live.alive) this.scheduleIdle(live)
  }

  private deliverQueuedMessage(live: LiveSession, item: QueuedMessage): void {
    if (!live.alive) {
      this.failQueuedItem(live, item, 'stopped', 'session_not_alive')
      return
    }
    if (this.isPrintLive(live)) {
      this.deliverQueuedPrint(live, item)
      return
    }
    try {
      this.writeToProcess(live, this.messageInputData(live, item.body))
    } catch (error) {
      const now = nowIso()
      const errorJson = { code: 'DELIVERY_FAILED', message: (error as Error).message.slice(0, 300) }
      try {
        this.db
          .prepare(
            `UPDATE studio_agent_messages SET state = 'failed', error_json = ? WHERE id = ? AND state = 'queued'`,
          )
          .run(JSON.stringify(errorJson), item.messageId)
        this.updateEventPayload(item.eventId, { ...item.payload, state: 'failed', error: errorJson })
        this.appendEvent(live.sessionId, 'error', 'system', { message: errorJson.message, messageId: item.messageId })
      } catch {
        // ignore
      }
      return
    }
    const now = nowIso()
    try {
      this.db
        .prepare(
          `UPDATE studio_agent_messages
           SET state = 'delivered', delivered_at = ?
           WHERE id = ? AND state = 'queued'`,
        )
        .run(now, item.messageId)
      const payload = { ...item.payload, state: 'delivered', deliveredAt: now }
      this.updateEventPayload(item.eventId, payload)
      this.setRowFields(live.sessionId, { last_activity_at: now, updated_at: now })
      if (live.state === 'idle') {
        const row = this.readRow(live.sessionId)
        if (row?.state === 'idle') {
          this.transitionState(live.sessionId, 'running', { live, reason: 'queued_message' })
        }
      }
      const row = this.readRow(live.sessionId)
      if (row) {
        this.emitStudioEvent('studio.agent.message', row, live, {
          sessionId: live.sessionId,
          messageId: item.messageId,
          direction: 'in',
          state: 'delivered',
          preview: item.body.slice(0, 200),
        })
      }
    } catch (error) {
      this.deps.logger?.warn?.({ err: String(error) }, 'Queued message delivery persistence failed')
    }
    if (live.alive) this.scheduleIdle(live)
  }

  private async stopLive(live: LiveSession, reason: string, opts: { restart?: boolean } = {}): Promise<void> {
    const row = this.readRow(live.sessionId)
    if (!live.alive) {
      if (row && isActiveState(row.state) && !opts.restart) {
        try {
          this.transitionState(live.sessionId, 'stopped', { live, reason, close: true })
        } catch {
          // best effort
        }
      }
      return
    }
    const print = this.isPrintLive(live)
    live.intentionalStop = true
    live.stopReason = reason
    if (opts.restart) live.restarting = true
    const currentRow = this.readRow(live.sessionId)
    if (currentRow && !print) this.finalizeChatTurn(live, currentRow)
    if (row && row.state !== 'stopping' && !isTerminalState(row.state)) {
      try {
        this.transitionState(live.sessionId, 'stopping', { live, reason })
      } catch {
        // continue stopping regardless
      }
    }
    const epoch = live.processEpoch
    const pid = live.pid ?? undefined
    if (print) {
      if (live.turnActive && live.child) {
        if (process.platform === 'win32') {
          if (pid) await terminateProcessTree(pid, { platform: 'win32' })
          const exited = await waitForPromise(live.exitPromise, 1500)
          if (!exited && live.turnActive && live.processEpoch === epoch) {
            this.handlePrintTurnExit(live, epoch, null, null, {})
          }
        } else {
          if (pid) {
            try {
              process.kill(-pid, 'SIGTERM')
            } catch {
              try {
                process.kill(pid, 'SIGTERM')
              } catch {
                // already gone
              }
            }
          }
          const exited = await waitForPromise(live.exitPromise, this.stopGraceMs)
          if (!exited && live.turnActive && live.processEpoch === epoch) {
            if (pid) await terminateProcessTree(pid, { platform: process.platform, processGroup: true, graceMs: 250 })
            const exited2 = await waitForPromise(live.exitPromise, 1200)
            if (!exited2 && live.turnActive && live.processEpoch === epoch) {
              this.handlePrintTurnExit(live, epoch, null, null, {})
            }
          }
        }
      }
      live.turnActive = false
      live.child = null
      live.pid = null
      live.stdoutDecoder = null
      live.stderrDecoder = null
      live.alive = false
    } else if (live.backend === 'pty' && live.ptyProcess) {
      try {
        live.ptyProcess.kill()
      } catch {
        // ignore
      }
      const exited = await waitForPromise(live.exitPromise, this.stopGraceMs)
      if (!exited && live.alive && live.processEpoch === epoch) {
        await terminateProcessTree(pid, { platform: process.platform, processGroup: process.platform !== 'win32', graceMs: 250 })
        try {
          live.ptyProcess?.kill()
        } catch {
          // ignore
        }
        const exited2 = await waitForPromise(live.exitPromise, 1200)
        if (!exited2 && live.alive && live.processEpoch === epoch) {
          this.handleExit(live, epoch, null, null, {})
        }
      }
    } else if (process.platform === 'win32') {
      // Windows pipe child (often cmd.exe wrapper for .cmd fixtures): taskkill /T /F
      // is the only reliable way to avoid orphaned grandchildren.
      await terminateProcessTree(pid, { platform: 'win32' })
      const exited = await waitForPromise(live.exitPromise, 1500)
      if (!exited && live.alive && live.processEpoch === epoch) {
        this.handleExit(live, epoch, null, null, {})
      }
    } else {
      if (pid) {
        try {
          process.kill(-pid, 'SIGTERM')
        } catch {
          try {
            process.kill(pid, 'SIGTERM')
          } catch {
            // already gone
          }
        }
      }
      const exited = await waitForPromise(live.exitPromise, this.stopGraceMs)
      if (!exited && live.alive && live.processEpoch === epoch) {
        await terminateProcessTree(pid, { platform: process.platform, processGroup: true, graceMs: 250 })
        const exited2 = await waitForPromise(live.exitPromise, 1200)
        if (!exited2 && live.alive && live.processEpoch === epoch) {
          this.handleExit(live, epoch, null, null, {})
        }
      }
    }
    if (!opts.restart) {
      const latest = this.readRow(live.sessionId)
      if (latest && !isTerminalState(latest.state)) {
        try {
          this.transitionState(live.sessionId, 'stopped', { live, reason })
        } catch {
          // ignore
        }
      }
    }
  }

  private async withLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(sessionId) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = previous.then(() => gate)
    this.locks.set(sessionId, tail)
    await previous.catch(() => undefined)
    try {
      return await fn()
    } finally {
      release()
      if (this.locks.get(sessionId) === tail) this.locks.delete(sessionId)
    }
  }

  // ---- Session creation ---------------------------------------------------

  private validateConversationForProject(conversationId: string, projectId: string | null): void {
    const conversation = this.db
      .prepare('SELECT id, primary_project_id FROM work_conversations WHERE id = ?')
      .get(conversationId) as { id: string; primary_project_id: string | null } | undefined
    if (!conversation) throw notFound('Conversation', conversationId)
    if (!projectId) return
    const member = this.db
      .prepare('SELECT 1 AS ok FROM work_conversation_members WHERE work_conversation_id = ? AND project_id = ?')
      .get(conversationId, projectId) as { ok: number } | undefined
    if (member?.ok) return
    if (conversation.primary_project_id && conversation.primary_project_id !== projectId) {
      throw new ApiError(
        409,
        'CONVERSATION_MODE_MISMATCH',
        `项目 ${projectId} 不是会话 ${conversationId} 的成员项目。`,
        `Project ${projectId} is not a member project of conversation ${conversationId}.`,
        { conversationId, projectId },
      )
    }
  }

  private markCreateFailed(sessionId: string, live: LiveSession | null, error: ApiError): void {
    if (live) live.alive = false
    try {
      this.appendEvent(sessionId, 'error', 'system', {
        code: error.code,
        message: error.message.slice(0, 500),
      })
    } catch {
      // ignore
    }
    try {
      const row = this.readRow(sessionId)
      if (row && !isTerminalState(row.state)) {
        this.transitionState(sessionId, 'failed', {
          live,
          reason: 'startup_failed',
          errorJson: { kind: 'startup_failed', code: error.code, message: error.message.slice(0, 500) },
        })
      }
    } catch {
      // ignore
    }
    try {
      revokeSessionTokens(this.db, sessionId)
    } catch {
      // ignore
    }
  }

  private isDirectory(value: string): boolean {
    try {
      return fs.statSync(value).isDirectory()
    } catch {
      return false
    }
  }

  async createSession(rawInput: any): Promise<{ session: AgentSessionView; worktreeCreated: boolean }> {
    if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
      throw validationError('请求体必须是对象。', 'Request body must be an object.')
    }
    const input = rawInput as Record<string, unknown>
    const agentIdRaw = typeof input.agentId === 'string' ? input.agentId.trim() : ''
    if (!agentIdRaw) {
      throw validationError('agentId 必填。', 'agentId is required.', { field: 'agentId' })
    }
    const spaceId =
      input.spaceId === undefined || input.spaceId === null || input.spaceId === ''
        ? null
        : validateOptionalText(input.spaceId, 'spaceId', 128)
    const projectId =
      input.projectId === undefined || input.projectId === null || input.projectId === ''
        ? null
        : validateOptionalText(input.projectId, 'projectId', 128)
    if (!spaceId && !projectId) {
      throw validationError('projectId 或 spaceId 至少需要一个。', 'At least one of projectId or spaceId is required.')
    }
    const modeRaw = input.mode === undefined || input.mode === null ? 'chat' : input.mode
    if (modeRaw !== 'chat' && modeRaw !== 'terminal') {
      throw validationError('mode 仅支持 chat / terminal。', 'mode only supports chat / terminal.', { field: 'mode' })
    }
    const mode = modeRaw as AgentSessionMode
    const worktreeModeRaw = input.worktreeMode
    if (worktreeModeRaw !== undefined && worktreeModeRaw !== 'reuse' && worktreeModeRaw !== 'new') {
      throw validationError('worktreeMode 仅支持 reuse / new。', 'worktreeMode only supports reuse / new.', {
        field: 'worktreeMode',
      })
    }
    const worktreePathInput = validateOptionalText(input.worktreePath, 'worktreePath', 2048)
    const branch = validateOptionalText(input.branch, 'branch', 200)
    const baseRef = validateOptionalText(input.baseRef, 'baseRef', 200)
    const conversationId = validateOptionalText(input.conversationId, 'conversationId', 128)
    const profileId = validateOptionalText(input.profileId, 'profileId', 128)
    const runId = validateOptionalText(input.runId, 'runId', 128)
    const taskId = validateOptionalText(input.taskId, 'taskId', 128)
    const dispatchId = validateOptionalText(input.dispatchId, 'dispatchId', 128)
    const role = validateRole(input.role)
    const model = validateModelField(input.model, 'model')
    const effort = validateModelField(input.effort, 'effort')
    const prompt = validatePrompt(input.prompt)
    const titleRaw = input.title === undefined || input.title === null ? '' : input.title
    if (typeof titleRaw !== 'string') {
      throw validationError('title 必须是字符串。', 'title must be a string.', { field: 'title' })
    }
    const title = titleRaw.trim()
    if (title.length > 200 || /[\0\r\n]/.test(title)) {
      throw validationError('title 长度不能超过 200 字符。', 'title cannot exceed 200 characters.', { field: 'title' })
    }
    const cols = input.cols === undefined ? 120 : validateIntField(input.cols, 'cols', 1, 500)
    const rows = input.rows === undefined ? 32 : validateIntField(input.rows, 'rows', 1, 200)
    const dedicatedWorktree = input.dedicatedWorktree === true

    if (conversationId) this.validateConversationForProject(conversationId, projectId)

    const runtime = await this.deps.runtime.resolveRuntime(agentIdRaw)
    if (!runtime.enabled) {
      throw new ApiError(409, 'AGENT_DISABLED', `Agent ${runtime.displayName} 已被禁用。`, `Agent ${runtime.displayName} is disabled.`, {
        agentId: runtime.agentId,
      })
    }
    if (!runtime.installed || !runtime.executablePath) {
      throw new ApiError(
        422,
        'CAPABILITY_UNSUPPORTED',
        `Agent ${runtime.displayName} 未安装或不可用。`,
        `Agent ${runtime.displayName} is not installed or unavailable.`,
        { agentId: runtime.agentId, remediation: runtime.remediation, error: runtime.error },
      )
    }
    if (mode === 'terminal' && !runtime.capabilities.terminal) {
      throw new ApiError(
        422,
        'CAPABILITY_UNSUPPORTED',
        `Agent ${runtime.displayName} 不支持 terminal 模式。`,
        `Agent ${runtime.displayName} does not support terminal mode.`,
        { agentId: runtime.agentId, mode },
      )
    }

    let profile: AgentProfileView | null = null
    if (profileId) {
      const found = this.deps.runtime.getProfile(profileId)
      if (!found) throw notFound('Agent profile', profileId)
      if (found.agentId !== runtime.agentId) {
        throw validationError(
          `Profile ${profileId} 不属于 Agent ${runtime.agentId}。`,
          `Profile ${profileId} does not belong to agent ${runtime.agentId}.`,
          { field: 'profileId', profileId, agentId: runtime.agentId },
        )
      }
      profile = found
    } else {
      const profiles = this.deps.runtime.listProfiles(runtime.agentId)
      profile = profiles.find((entry) => entry.isDefault) ?? null
    }

    const sessionId = makeId('AGS')
    const now = nowIso()
    const displayTitle = title || `${runtime.displayName} 会话`
    this.db
      .prepare(
        `INSERT INTO studio_agent_sessions(
          id, space_id, project_id, worktree_path, worktree_id, conversation_id, agent_id, profile_id,
          mode, title, state, external_session_id, model, effort, pid, launch_argv_json, env_keys_json,
          capabilities_json, control_token_hash, last_activity_at, last_read_seq, created_at, updated_at,
          ended_at, exit_code, error_json
        ) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, 'starting', NULL, ?, ?, NULL, '[]', '[]', ?, NULL, ?, 0, ?, ?, NULL, NULL, NULL)`,
      )
      .run(
        sessionId,
        spaceId,
        projectId,
        worktreePathInput,
        conversationId,
        runtime.agentId,
        profile?.id ?? null,
        mode,
        displayTitle,
        model,
        effort,
        JSON.stringify(runtime.capabilities),
        now,
        now,
        now,
      )
    const insertedRow = this.readRow(sessionId)!
    this.appendEvent(sessionId, 'state', 'system', {
      state: 'starting',
      previousState: null,
      agentId: runtime.agentId,
      mode,
    })
    this.emitStudioEvent(
      'studio.agent.session',
      insertedRow,
      null,
      {
        sessionId,
        state: 'starting',
        previousState: null,
        agentId: runtime.agentId,
        mode,
        title: displayTitle,
        model,
      },
      runId,
    )
    this.notifyStateChange({
      sessionId,
      state: 'starting',
      previousState: null,
      exitCode: null,
      runId,
      at: now,
    })

    let prepared: Awaited<ReturnType<WorkspaceFleetService['prepareSessionWorktree']>>
    try {
      prepared = await this.deps.workspaces.prepareSessionWorktree({
        spaceId,
        projectId,
        sessionId,
        worktreePath: worktreePathInput,
        worktreeMode: worktreeModeRaw ?? (dedicatedWorktree ? 'new' : 'reuse'),
        ...(branch ? { branch } : {}),
        ...(baseRef ? { baseRef } : {}),
        dedicatedWorktree,
        title: displayTitle,
      })
    } catch (error) {
      const apiError =
        error instanceof ApiError
          ? error
          : new ApiError(
              400,
              'VALIDATION_ERROR',
              `无法准备工作树：${(error as Error).message}`,
              `Failed to prepare worktree: ${(error as Error).message}`,
            )
      this.markCreateFailed(sessionId, null, apiError)
      throw apiError
    }

    const resolvedProjectId = prepared?.projectId ?? projectId
    const worktreePath = prepared?.worktreePath ? String(prepared.worktreePath) : worktreePathInput
    const worktreeId = prepared?.worktreeId ?? null
    if (!worktreePath || !path.isAbsolute(worktreePath) || !this.isDirectory(worktreePath)) {
      const apiError = new ApiError(
        422,
        'CAPABILITY_UNSUPPORTED',
        '无法解析有效的工作树目录。',
        'Could not resolve a valid worktree directory.',
        { worktreePath: worktreePath ?? null, projectId: resolvedProjectId, spaceId },
      )
      this.markCreateFailed(sessionId, null, apiError)
      throw apiError
    }
    this.setRowFields(sessionId, {
      project_id: resolvedProjectId,
      worktree_path: worktreePath,
      worktree_id: worktreeId,
      updated_at: nowIso(),
    })

    let launch: AgentLaunchSpec
    try {
      launch = this.deps.runtime.buildLaunch(runtime.agentId, {
        mode,
        model,
        effort,
        prompt,
        profile,
        profileId: profile?.id ?? null,
        cwd: worktreePath,
      })
      if (launch.chatStrategy === 'print' && prompt.length > 0) {
        // Keep the persisted launch argv free of prompt text; the initial
        // prompt is delivered as the first print turn below.
        launch = this.deps.runtime.buildLaunch(runtime.agentId, {
          mode,
          model,
          effort,
          prompt: '',
          profile,
          profileId: profile?.id ?? null,
          cwd: worktreePath,
        })
      }
    } catch (error) {
      const apiError =
        error instanceof ApiError
          ? error
          : new ApiError(500, 'INTERNAL_ERROR', '构建启动参数失败。', 'Failed to build launch plan.')
      this.markCreateFailed(sessionId, null, apiError)
      throw apiError
    }

    const printMode = launch.chatStrategy === 'print' && mode === 'chat'
    const live = new LiveSession(sessionId, mode)
    live.runId = runId
    live.role = role
    live.taskId = taskId
    live.dispatchId = dispatchId
    live.cols = cols
    live.rows = rows
    live.launch = launch
    live.state = 'starting'
    if (printMode) {
      live.alive = true
      live.backend = 'pipe'
      live.pid = null
      live.externalSessionId = launch.print?.externalSessionId ?? null
      live.externalSessionEstablished = false
    }
    this.live.set(sessionId, live)

    const token = issueSessionControlToken(this.db, {
      sessionId,
      ...(runId ? { runId } : {}),
      scopes: ['self'],
    })
    live.controlToken = token.rawToken
    const childEnv = this.buildChildEnv(launch, token.rawToken, {
      sessionId,
      runId: live.runId,
      role: live.role,
      taskId: live.taskId,
      dispatchId: live.dispatchId,
    })
    this.setRowFields(sessionId, {
      launch_argv_json: JSON.stringify(launch.argv),
      env_keys_json: JSON.stringify(childEnv.envKeys),
      capabilities_json: JSON.stringify(launch.capabilities),
      model: launch.model,
      effort: launch.effort,
      ...(printMode
        ? { external_session_id: live.externalSessionId, pid: null }
        : {}),
      updated_at: nowIso(),
    })
    if (!printMode) {
      try {
        await this.spawnLiveProcess(live, launch, childEnv.env, cols, rows)
      } catch (error) {
        live.alive = false
        const apiError =
          error instanceof ApiError
            ? error
            : new ApiError(
                422,
                'CAPABILITY_UNSUPPORTED',
                `无法启动 Agent 进程：${(error as Error).message}`,
                `Failed to start agent process: ${(error as Error).message}`,
                { agentId: runtime.agentId },
              )
        this.markCreateFailed(sessionId, live, apiError)
        throw apiError
      }
    }
    if (live.alive && live.state === 'starting') {
      this.transitionState(sessionId, 'running', {
        live,
        reason: printMode ? 'process_ready' : 'process_started',
      })
    }
    if (printMode) {
      const currentState = this.readRow(sessionId)?.state
      if (live.alive && currentState === 'running') {
        if (prompt.length > 0) {
          this.deliverInitialPrompt(live, prompt)
        } else {
          this.transitionState(sessionId, 'idle', { live, reason: 'ready' })
        }
      }
    } else {
      this.scheduleIdle(live)
      if (live.alive && launch.initialInput) {
        this.deliverInitialPrompt(live, prompt)
      }
    }
    return {
      session: this.view(sessionId),
      worktreeCreated: Boolean(prepared?.created),
    }
  }

  private deliverInitialPrompt(live: LiveSession, prompt: string): void {
    if (this.isPrintLive(live)) {
      this.deliverInitialPrintPrompt(live, prompt)
      return
    }
    const now = nowIso()
    const messageId = makeId('MSG')
    const clientId = `initial:${live.sessionId}:${live.processEpoch}`
    try {
      this.writeToProcess(live, this.messageInputData(live, prompt))
    } catch (error) {
      const errorJson = { kind: 'write_failed', message: (error as Error).message.slice(0, 300) }
      try {
        this.db
          .prepare(
            `INSERT INTO studio_agent_messages(
              id, session_id, client_request_id, direction, body, attachments_json, state, error_json, created_at, delivered_at, applied_at
            ) VALUES (?, ?, ?, 'in', ?, '[]', 'failed', ?, ?, NULL, NULL)`,
          )
          .run(messageId, live.sessionId, clientId, prompt, JSON.stringify(errorJson), now)
        this.appendEvent(live.sessionId, 'message', 'user', {
          messageId,
          clientId,
          direction: 'in',
          state: 'failed',
          body: prompt,
          attachments: [],
          timing: 'auto',
          source: 'initial',
          error: errorJson,
          createdAt: now,
        })
      } catch {
        // ignore
      }
      return
    }
    try {
      this.db
        .prepare(
          `INSERT INTO studio_agent_messages(
            id, session_id, client_request_id, direction, body, attachments_json, state, error_json, created_at, delivered_at, applied_at
          ) VALUES (?, ?, ?, 'in', ?, '[]', 'delivered', NULL, ?, ?, NULL)`,
        )
        .run(messageId, live.sessionId, clientId, prompt, now, now)
      this.appendEvent(live.sessionId, 'message', 'user', {
        messageId,
        clientId,
        direction: 'in',
        state: 'delivered',
        body: prompt,
        attachments: [],
        timing: 'auto',
        source: 'initial',
        createdAt: now,
        deliveredAt: now,
      })
      this.markActivity(live, { reason: 'initial_prompt' })
      const row = this.readRow(live.sessionId)
      if (row) {
        this.emitStudioEvent('studio.agent.message', row, live, {
          sessionId: live.sessionId,
          messageId,
          direction: 'in',
          state: 'delivered',
          preview: prompt.slice(0, 200),
        })
      }
    } catch (error) {
      this.deps.logger?.warn?.({ err: String(error) }, 'Failed to persist initial prompt')
    }
  }

  // ---- Public queries -----------------------------------------------------

  async getSession(sessionId: string): Promise<{ session: AgentSessionView }> {
    return { session: this.view(sessionId) }
  }

  getSessionRow(sessionId: string): AgentSessionView | null {
    const row = this.readRow(sessionId)
    if (!row) return null
    return this.rowToView(row, this.live.get(sessionId))
  }

  listSessions(query: any = {}): { items: AgentSessionView[]; nextCursor: string | null } {
    const input = query && typeof query === 'object' ? (query as Record<string, unknown>) : {}
    const clauses: string[] = []
    const params: Array<string | number> = []
    const addText = (field: string, column: string) => {
      const raw = input[field]
      if (typeof raw === 'string' && raw.trim() !== '') {
        clauses.push(`${column} = ?`)
        params.push(raw.trim())
      }
    }
    addText('spaceId', 's.space_id')
    addText('projectId', 's.project_id')
    addText('worktreePath', 's.worktree_path')
    addText('agentId', 's.agent_id')
    if (typeof input.state === 'string' && input.state.trim() !== '') {
      const states = input.state
        .split(',')
        .map((entry) => entry.trim())
        .filter(Boolean)
      if (states.length > 0) {
        clauses.push(`s.state IN (${states.map(() => '?').join(', ')})`)
        params.push(...states)
      }
    }
    if (typeof input.q === 'string' && input.q.trim() !== '') {
      clauses.push("s.title LIKE ? ESCAPE '\\'")
      params.push(`%${escapeLike(input.q.trim().slice(0, 200))}%`)
    }
    if (typeof input.runId === 'string' && input.runId.trim() !== '') {
      const runId = input.runId.trim()
      clauses.push(
        `(EXISTS (SELECT 1 FROM studio_collab_participants p WHERE p.session_id = s.id AND p.run_id = ?)
          OR EXISTS (SELECT 1 FROM studio_agent_session_tokens t WHERE t.session_id = s.id AND t.run_id = ?))`,
      )
      params.push(runId, runId)
    }
    const limit = clampInt(input.limit, 50, 1, 200)
    let cursor: { updatedAt: string; id: string } | null = null
    if (typeof input.cursor === 'string' && input.cursor.trim() !== '') {
      cursor = decodeCursor(input.cursor.trim())
    }
    if (cursor) {
      clauses.push('(s.updated_at < ? OR (s.updated_at = ? AND s.id < ?))')
      params.push(cursor.updatedAt, cursor.updatedAt, cursor.id)
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = this.db
      .prepare(
        `SELECT s.* FROM studio_agent_sessions s ${where}
         ORDER BY s.updated_at DESC, s.id DESC LIMIT ?`,
      )
      .all(...params, limit + 1) as unknown as SessionRow[]
    const hasMore = rows.length > limit
    const page = hasMore ? rows.slice(0, limit) : rows
    const items = page.map((row) => this.rowToView(row, this.live.get(row.id)))
    const nextCursor =
      hasMore && page.length > 0
        ? encodeCursor(page[page.length - 1]!.updated_at, page[page.length - 1]!.id)
        : null
    return { items, nextCursor }
  }

  searchSessions(query: any = {}): { items: AgentSessionView[]; nextCursor: null } {
    const input = query && typeof query === 'object' ? (query as Record<string, unknown>) : {}
    const q = typeof input.q === 'string' ? input.q.trim().slice(0, 200) : ''
    if (!q) return { items: [], nextCursor: null }
    const limit = clampInt(input.limit, 50, 1, 200)
    const pattern = `%${escapeLike(q)}%`
    const rows = this.db
      .prepare(
        `SELECT DISTINCT s.* FROM studio_agent_sessions s
         LEFT JOIN studio_agent_messages m ON m.session_id = s.id
         LEFT JOIN studio_agent_session_events e ON e.session_id = s.id
         WHERE s.title LIKE ? ESCAPE '\\'
            OR m.body LIKE ? ESCAPE '\\'
            OR (e.kind IN ('message','status','error','tool','usage') AND e.payload_json LIKE ? ESCAPE '\\')
         ORDER BY s.updated_at DESC, s.id DESC
         LIMIT ?`,
      )
      .all(pattern, pattern, pattern, limit) as unknown as SessionRow[]
    return {
      items: rows.map((row) => this.rowToView(row, this.live.get(row.id))),
      nextCursor: null,
    }
  }

  getEvents(
    sessionId: string,
    query: any = {},
  ): { items: AgentSessionEventView[]; nextAfter: number; hasMore: boolean } {
    this.requireRow(sessionId)
    const input = query && typeof query === 'object' ? (query as Record<string, unknown>) : {}
    const afterRaw = input.after === undefined || input.after === null || input.after === '' ? 0 : input.after
    const after = validateIntField(afterRaw, 'after', 0, Number.MAX_SAFE_INTEGER)
    let limit = 50
    if (input.limit !== undefined && input.limit !== null && input.limit !== '') {
      const parsed = validateIntField(input.limit, 'limit', 1, 1_000_000)
      limit = Math.min(parsed, 200)
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM studio_agent_session_events
         WHERE session_id = ? AND id > ?
         ORDER BY id ASC LIMIT ?`,
      )
      .all(sessionId, after, limit + 1) as unknown as EventRow[]
    const hasMore = rows.length > limit
    const page = hasMore ? rows.slice(0, limit) : rows
    const items: AgentSessionEventView[] = page.map((row) => ({
      seq: Number(row.id),
      kind: row.kind,
      role: row.role,
      payload: parseJson<Record<string, unknown>>(row.payload_json, {}),
      createdAt: row.created_at,
    }))
    const nextAfter = items.length > 0 ? items[items.length - 1]!.seq : after
    return { items, nextAfter, hasMore }
  }

  getTerminal(sessionId: string, query: any = {}): AgentTerminalSnapshot {
    const row = this.readRow(sessionId)
    if (!row) throw notFound('Agent session', sessionId)
    const input = query && typeof query === 'object' ? (query as Record<string, unknown>) : {}
    if (
      input.after !== undefined &&
      input.cursor !== undefined &&
      Number(input.after) !== Number(input.cursor)
    ) {
      throw validationError('after 与 cursor 不能同时给出不同的值。', 'after and cursor cannot disagree when both are provided.')
    }
    const rawAfter = input.after ?? input.cursor ?? 0
    const after =
      rawAfter === '' || rawAfter === undefined || rawAfter === null
        ? 0
        : validateIntField(rawAfter, 'after', 0, Number.MAX_SAFE_INTEGER)
    const live = this.live.get(sessionId)
    const base = {
      sessionId: row.id,
      agentId: row.agent_id,
      mode: (row.mode === 'terminal' ? 'terminal' : 'chat') as AgentSessionMode,
      state: row.state as AgentSessionState,
      exitCode: row.exit_code === null || row.exit_code === undefined ? null : Number(row.exit_code),
      after,
    }
    if (!live) {
      return {
        ...base,
        backend: null,
        cols: 120,
        rows: 32,
        cursor: 0,
        nextCursor: 0,
        output: '',
        chunks: [],
        truncated: false,
        reset: after > 0,
        droppedBefore: 0,
        earliestSeq: null,
        bufferBytes: 0,
        pid: row.pid ?? null,
      }
    }
    const cursor = live.lastSeqSent
    const selected = live.chunks.filter((chunk) => chunk.seq > after)
    const truncated = live.overflowed || after < live.droppedBefore
    return {
      ...base,
      backend: live.backend,
      cols: live.cols,
      rows: live.rows,
      cursor,
      nextCursor: cursor,
      output: selected.map((chunk) => chunk.data).join(''),
      chunks: selected.map((chunk) => ({ seq: chunk.seq, data: chunk.data })),
      truncated,
      reset: after > cursor,
      droppedBefore: live.droppedBefore,
      earliestSeq: live.chunks[0]?.seq ?? null,
      bufferBytes: live.totalBytes,
      pid: live.alive && live.pid ? live.pid : row.pid ?? live.pid ?? null,
    }
  }

  // ---- Messages -----------------------------------------------------------

  async sendMessage(sessionId: string, rawInput: any): Promise<{
    message: AgentMessageView
    state: AgentMessageView['state']
    sessionState: AgentSessionState
    idempotentReplay: boolean
    steering?: boolean
  }> {
    if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
      throw validationError('请求体必须是对象。', 'Request body must be an object.')
    }
    const input = rawInput as Record<string, unknown>
    const clientId = validateClientId(input.clientId)
    const body = validateMessageBody(input.body)
    const attachments = validateAttachments(input.attachments)
    const timing = validateTiming(input.timing)
    return this.withLock(sessionId, async () => {
      const row = this.requireRow(sessionId)
      const existing = this.db
        .prepare('SELECT * FROM studio_agent_messages WHERE session_id = ? AND client_request_id = ?')
        .get(sessionId, clientId) as MessageRow | undefined
      if (existing) {
        return {
          message: mapMessageRow(existing),
          state: existing.state as AgentMessageView['state'],
          sessionState: row.state as AgentSessionState,
          idempotentReplay: true,
        }
      }
      if (isTerminalState(row.state) || row.state === 'stopping') {
        throw sessionNotRunning(row)
      }
      const currentLive = this.live.get(sessionId)
      if (this.isPrintLive(currentLive) && currentLive?.turnActive) {
        return this.queueIncoming(sessionId, row, clientId, body, attachments, timing)
      }
      if (row.state === 'idle' && timing !== 'steer') {
        return this.deliverIncomingNow(sessionId, row, clientId, body, attachments, timing, {})
      }
      if (row.state === 'running' && timing === 'steer' && !this.isPrintLive(currentLive)) {
        return this.deliverIncomingNow(sessionId, row, clientId, body, attachments, timing, { steering: true })
      }
      return this.queueIncoming(sessionId, row, clientId, body, attachments, timing)
    })
  }

  private deliverIncomingNow(
    sessionId: string,
    row: SessionRow,
    clientId: string,
    body: string,
    attachments: unknown[],
    timing: 'auto' | 'after_turn' | 'steer',
    extra: { steering?: boolean },
  ): {
    message: AgentMessageView
    state: AgentMessageView['state']
    sessionState: AgentSessionState
    idempotentReplay: boolean
    steering?: boolean
  } {
    const live = this.live.get(sessionId)
    if (!live?.alive) throw sessionNotRunning(row)
    if (this.isPrintLive(live)) {
      return this.deliverIncomingPrint(sessionId, row, live, clientId, body, attachments, timing, extra)
    }
    try {
      this.writeToProcess(live, this.messageInputData(live, body))
    } catch (error) {
      const now = nowIso()
      const errorJson = { code: 'DELIVERY_FAILED', message: (error as Error).message.slice(0, 300) }
      const messageId = makeId('MSG')
      this.db
        .prepare(
          `INSERT INTO studio_agent_messages(
            id, session_id, client_request_id, direction, body, attachments_json, state, error_json, created_at, delivered_at, applied_at
          ) VALUES (?, ?, ?, 'in', ?, ?, 'failed', ?, ?, NULL, NULL)`,
        )
        .run(messageId, sessionId, clientId, body, JSON.stringify(attachments), JSON.stringify(errorJson), now)
      const payload = {
        messageId,
        clientId,
        direction: 'in',
        state: 'failed',
        body,
        attachments,
        timing,
        error: errorJson,
        createdAt: now,
      }
      this.appendEvent(sessionId, 'message', 'user', payload)
      this.appendEvent(sessionId, 'error', 'system', { message: errorJson.message, messageId })
      throw error instanceof ApiError
        ? error
        : new ApiError(409, 'AGENT_SESSION_NOT_RUNNING', errorJson.message, 'Message delivery failed.', {
            sessionId,
            messageId,
          })
    }
    const now = nowIso()
    const messageId = makeId('MSG')
    this.db
      .prepare(
        `INSERT INTO studio_agent_messages(
          id, session_id, client_request_id, direction, body, attachments_json, state, error_json, created_at, delivered_at, applied_at
        ) VALUES (?, ?, ?, 'in', ?, ?, 'delivered', NULL, ?, ?, NULL)`,
      )
      .run(messageId, sessionId, clientId, body, JSON.stringify(attachments), now, now)
    const payload: Record<string, unknown> = {
      messageId,
      clientId,
      direction: 'in',
      state: 'delivered',
      body,
      attachments,
      timing,
      ...(extra.steering ? { steer: true } : {}),
      createdAt: now,
      deliveredAt: now,
    }
    this.appendEvent(sessionId, 'message', 'user', payload)
    this.markActivity(live, { reason: extra.steering ? 'steer' : 'message' })
    const updatedRow = this.readRow(sessionId) ?? row
    this.emitStudioEvent('studio.agent.message', updatedRow, live, {
      sessionId,
      messageId,
      direction: 'in',
      state: 'delivered',
      preview: body.slice(0, 200),
      ...(extra.steering ? { steer: true } : {}),
    })
    const inserted = this.db
      .prepare('SELECT * FROM studio_agent_messages WHERE id = ?')
      .get(messageId) as unknown as MessageRow
    return {
      message: mapMessageRow(inserted),
      state: 'delivered',
      sessionState: updatedRow.state as AgentSessionState,
      idempotentReplay: false,
      ...(extra.steering ? { steering: true } : {}),
    }
  }

  private queueIncoming(
    sessionId: string,
    row: SessionRow,
    clientId: string,
    body: string,
    attachments: unknown[],
    timing: 'auto' | 'after_turn' | 'steer',
  ): {
    message: AgentMessageView
    state: AgentMessageView['state']
    sessionState: AgentSessionState
    idempotentReplay: boolean
  } {
    const live = this.live.get(sessionId)
    if (!live?.alive) throw sessionNotRunning(row)
    const now = nowIso()
    const messageId = makeId('MSG')
    this.db
      .prepare(
        `INSERT INTO studio_agent_messages(
          id, session_id, client_request_id, direction, body, attachments_json, state, error_json, created_at, delivered_at, applied_at
        ) VALUES (?, ?, ?, 'in', ?, ?, 'queued', NULL, ?, NULL, NULL)`,
      )
      .run(messageId, sessionId, clientId, body, JSON.stringify(attachments), now)
    const payload: Record<string, unknown> = {
      messageId,
      clientId,
      direction: 'in',
      state: 'queued',
      body,
      attachments,
      timing,
      createdAt: now,
      deliveredAt: null,
    }
    const eventId = this.appendEvent(sessionId, 'message', 'user', payload)
    live.queued.push({ messageId, body, eventId, payload })
    this.setRowFields(sessionId, { last_activity_at: now, updated_at: now })
    this.emitStudioEvent('studio.agent.message', row, live, {
      sessionId,
      messageId,
      direction: 'in',
      state: 'queued',
      preview: body.slice(0, 200),
    })
    const inserted = this.db
      .prepare('SELECT * FROM studio_agent_messages WHERE id = ?')
      .get(messageId) as unknown as MessageRow
    return {
      message: mapMessageRow(inserted),
      state: 'queued',
      sessionState: row.state as AgentSessionState,
      idempotentReplay: false,
    }
  }

  // ---- Actions ------------------------------------------------------------

  async action(sessionId: string, rawInput: any): Promise<Record<string, unknown>> {
    if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
      throw validationError('请求体必须是对象。', 'Request body must be an object.')
    }
    const input = rawInput as Record<string, unknown>
    const actionName = input.action
    if (
      actionName !== 'interrupt' &&
      actionName !== 'stop' &&
      actionName !== 'resize' &&
      actionName !== 'restart' &&
      actionName !== 'close' &&
      actionName !== 'input'
    ) {
      throw validationError('未知的会话动作。', 'Unknown session action.', { field: 'action', value: actionName })
    }
    if (actionName === 'input') {
      if (typeof input.data !== 'string') {
        throw validationError('input 动作需要字符串 data。', 'The input action requires string data.', { field: 'data' })
      }
      if (Buffer.byteLength(input.data, 'utf8') > 8192) {
        throw validationError('input data 不能超过 8192 字节。', 'input data cannot exceed 8192 bytes.', { field: 'data' })
      }
    }
    if (actionName === 'resize') {
      if (input.cols === undefined && input.rows === undefined) {
        throw validationError('resize 动作需要 cols 或 rows。', 'The resize action requires cols or rows.')
      }
    }
    return this.withLock(sessionId, async () => {
      const row = this.requireRow(sessionId)
      const live = this.live.get(sessionId) ?? null
      if (actionName === 'input') {
        if (!live?.alive) throw sessionNotRunning(row)
        if (this.isPrintLive(live)) {
          throw new ApiError(
            409,
            'CAPABILITY_UNSUPPORTED',
            '按轮次执行的 Chat 会话不支持直接写入标准输入。',
            'Print-strategy chat sessions do not support raw stdin input.',
            { sessionId, strategy: 'print' },
          )
        }
        this.writeToProcess(live, input.data as string)
        const now = nowIso()
        const payload: Record<string, unknown> = {
          action: 'input',
          bytes: Buffer.byteLength(input.data as string, 'utf8'),
          createdAt: now,
        }
        this.appendEvent(sessionId, 'status', 'system', payload)
        this.markActivity(live, { reason: 'input' })
        return { session: this.view(sessionId), action: 'input', applied: true, bytes: payload.bytes }
      }
      if (actionName === 'interrupt') {
        if (!live?.alive) throw sessionNotRunning(row)
        if (this.isPrintLive(live)) {
          return await this.interruptPrintTurn(sessionId, live)
        }
        const mode = live.backend === 'pty' ? 'ctrl-c' : 'process-tree-signal'
        if (live.backend === 'pty' && live.ptyProcess) {
          try {
            live.ptyProcess.write('\x03')
          } catch {
            // ignore
          }
        } else if (process.platform === 'win32') {
          await terminateProcessTree(live.pid ?? undefined, { platform: 'win32' })
        } else if (live.pid) {
          try {
            process.kill(-live.pid, 'SIGINT')
          } catch {
            try {
              process.kill(live.pid, 'SIGINT')
            } catch {
              // already gone
            }
          }
        }
        this.appendEvent(sessionId, 'status', 'system', { action: 'interrupt', mode, createdAt: nowIso() })
        if (live.alive) this.markActivity(live, { reason: 'interrupt' })
        return { session: this.view(sessionId), action: 'interrupt', applied: true, mode }
      }
      if (actionName === 'resize') {
        if (!live?.alive) throw sessionNotRunning(row)
        const cols =
          input.cols === undefined ? live.cols : validateIntField(input.cols, 'cols', 1, 500)
        const rows =
          input.rows === undefined ? live.rows : validateIntField(input.rows, 'rows', 1, 200)
        live.cols = cols
        live.rows = rows
        let applied = false
        if (live.backend === 'pty' && live.ptyProcess) {
          try {
            live.ptyProcess.resize(cols, rows)
            applied = true
          } catch {
            applied = false
          }
        }
        const now = nowIso()
        this.setRowFields(sessionId, { updated_at: now, last_activity_at: now })
        if (live.alive) this.scheduleIdle(live)
        return {
          session: this.view(sessionId),
          action: 'resize',
          applied: true,
          resize: { applied, cols, rows, supported: applied },
          cols,
          rows,
        }
      }
      if (actionName === 'stop') {
        if (isTerminalState(row.state) && !live?.alive) {
          return { session: this.view(sessionId), action: 'stop', applied: false }
        }
        if (live) {
          await this.stopLive(live, 'stop')
        } else {
          try {
            this.transitionState(sessionId, 'stopped', { reason: 'stop', close: true })
          } catch {
            // already terminal
          }
        }
        return { session: this.view(sessionId), action: 'stop', applied: true }
      }
      if (actionName === 'close') {
        const wasActive = !isTerminalState(row.state) || Boolean(live?.alive) || row.state === 'unknown'
        const result = await this.closeSessionInternal(sessionId)
        return { session: result.session, action: 'close', applied: wasActive, closed: true }
      }
      // restart
      await this.restartSessionInternal(sessionId)
      return { session: this.view(sessionId), action: 'restart', applied: true }
    })
  }

  private async closeSessionInternal(sessionId: string): Promise<{ session: AgentSessionView; closed: true }> {
    const row = this.requireRow(sessionId)
    const live = this.live.get(sessionId)
    if (live?.alive) {
      await this.stopLive(live, 'close')
    } else if (!isTerminalState(row.state) || row.state === 'unknown') {
      try {
        this.transitionState(sessionId, 'stopped', { live, reason: 'close', close: true })
      } catch {
        // state may already be terminal
      }
    }
    try {
      revokeSessionTokens(this.db, sessionId)
    } catch {
      // ignore
    }
    return { session: this.view(sessionId), closed: true }
  }

  async closeSession(sessionId: string): Promise<{ session: AgentSessionView; closed: true }> {
    return this.withLock(sessionId, async () => this.closeSessionInternal(sessionId))
  }

  private async restartSessionInternal(sessionId: string): Promise<void> {
    const row = this.requireRow(sessionId)
    const runtime = await this.deps.runtime.resolveRuntime(row.agent_id)
    if (!runtime.enabled) {
      throw new ApiError(409, 'AGENT_DISABLED', `Agent ${runtime.displayName} 已被禁用。`, `Agent ${runtime.displayName} is disabled.`, {
        agentId: runtime.agentId,
      })
    }
    if (!runtime.installed || !runtime.executablePath) {
      throw new ApiError(
        422,
        'CAPABILITY_UNSUPPORTED',
        `Agent ${runtime.displayName} 未安装或不可用。`,
        `Agent ${runtime.displayName} is not installed or unavailable.`,
        { agentId: runtime.agentId, remediation: runtime.remediation, error: runtime.error },
      )
    }
    let profile: AgentProfileView | null = null
    if (row.profile_id) {
      const found = this.deps.runtime.getProfile(row.profile_id)
      if (!found) throw notFound('Agent profile', row.profile_id)
      if (found.agentId !== runtime.agentId) {
        throw validationError(
          `Profile ${row.profile_id} 不属于 Agent ${runtime.agentId}。`,
          `Profile ${row.profile_id} does not belong to agent ${runtime.agentId}.`,
        )
      }
      profile = found
    }
    const cwd = row.worktree_path
    if (!cwd || !path.isAbsolute(cwd) || !this.isDirectory(cwd)) {
      throw new ApiError(
        409,
        'INVALID_STATE_TRANSITION',
        '会话工作树目录不存在，无法重启。',
        'The session worktree directory is missing; cannot restart.',
        { sessionId, worktreePath: cwd ?? null },
      )
    }
    const launch = this.deps.runtime.buildLaunch(runtime.agentId, {
      mode: row.mode === 'terminal' ? 'terminal' : 'chat',
      model: row.model,
      effort: row.effort,
      profile,
      profileId: profile?.id ?? null,
      cwd,
    })

    let live = this.live.get(sessionId)
    if (!live) {
      live = new LiveSession(sessionId, row.mode === 'terminal' ? 'terminal' : 'chat')
      const ctx = this.lookupRunContext(sessionId)
      live.runId = ctx.runId
      live.role = ctx.role
      this.live.set(sessionId, live)
    }
    if (live.alive) {
      await this.stopLive(live, 'restart', { restart: true })
    } else {
      if (live.idleTimer) clearTimeout(live.idleTimer)
      live.idleTimer = undefined
      live.idleGeneration += 1
      live.restarting = false
      live.intentionalStop = false
      live.stopReason = null
    }
    // Preserve partial chat output as a turn before resetting buffers.
    this.finalizeChatTurn(live, row)
    revokeSessionTokens(this.db, sessionId)

    live.restarting = false
    live.intentionalStop = false
    live.stopReason = null
    live.alive = false
    live.child = null
    live.ptyProcess = null
    live.dataSub = null
    live.exitSub = null
    live.stdoutDecoder = null
    live.stderrDecoder = null
    live.pid = null
    live.backend = 'pipe'
    live.exitedEpoch = 0
    live.chunks = []
    live.totalBytes = 0
    live.totalLines = 0
    live.droppedBefore = Math.max(live.droppedBefore, live.lastSeqSent)
    live.nextSeq = Math.max(live.nextSeq, live.lastSeqSent + 1)
    live.overflowed = false
    live.turnOutput = ''
    live.turnOutputTruncated = false
    live.turnStdout = ''
    live.turnStderr = ''
    live.turnStdoutTruncated = false
    live.turnStderrTruncated = false
    live.turnActive = false
    live.turnInterrupted = false
    live.externalSessionId = launch.print?.externalSessionId ?? null
    live.externalSessionEstablished = false
    live.controlToken = null
    live.launch = launch
    live.cols = live.cols || 120
    live.rows = live.rows || 32
    this.live.set(sessionId, live)

    this.transitionState(sessionId, 'starting', {
      live,
      restart: true,
      reason: 'restart',
      skipRevoke: true,
    })
    const now = nowIso()
    this.setRowFields(sessionId, {
      model: launch.model,
      effort: launch.effort,
      launch_argv_json: JSON.stringify(launch.argv),
      env_keys_json: JSON.stringify([]),
      capabilities_json: JSON.stringify(launch.capabilities),
      pid: null,
      ...(launch.chatStrategy === 'print' ? { external_session_id: launch.print?.externalSessionId ?? null } : {}),
      ended_at: null,
      exit_code: null,
      error_json: null,
      updated_at: now,
    })
    const token = issueSessionControlToken(this.db, {
      sessionId,
      ...(live.runId ? { runId: live.runId } : {}),
      scopes: ['self'],
    })
    live.controlToken = token.rawToken
    const childEnv = this.buildChildEnv(launch, token.rawToken, {
      sessionId,
      runId: live.runId,
      role: live.role,
      taskId: live.taskId,
      dispatchId: live.dispatchId,
    })
    this.setRowFields(sessionId, {
      env_keys_json: JSON.stringify(childEnv.envKeys),
      updated_at: nowIso(),
    })
    if (launch.chatStrategy === 'print') {
      live.alive = true
      live.backend = 'pipe'
      live.pid = null
      live.turnActive = false
      if (live.state === 'starting') {
        this.transitionState(sessionId, 'running', { live, reason: 'process_ready' })
      }
      if (live.alive && live.state === 'running') {
        this.transitionState(sessionId, 'idle', { live, reason: 'ready' })
      }
      if (live.alive) this.flushNextPrintQueued(live)
      return
    }
    try {
      await this.spawnLiveProcess(live, launch, childEnv.env, live.cols, live.rows)
    } catch (error) {
      live.alive = false
      revokeSessionTokens(this.db, sessionId)
      const apiError =
        error instanceof ApiError
          ? error
          : new ApiError(
              422,
              'CAPABILITY_UNSUPPORTED',
              `无法重启 Agent 会话：${(error as Error).message}`,
              `Failed to restart agent session: ${(error as Error).message}`,
              { sessionId },
            )
      try {
        this.appendEvent(sessionId, 'error', 'system', {
          code: apiError.code,
          message: apiError.message.slice(0, 500),
        })
      } catch {
        // ignore
      }
      try {
        this.transitionState(sessionId, 'failed', {
          live,
          reason: 'spawn_failed',
          errorJson: { kind: 'startup_failed', code: apiError.code, message: apiError.message.slice(0, 500) },
        })
      } catch {
        // ignore
      }
      throw apiError
    }
    if (live.alive && live.state === 'starting') {
      this.transitionState(sessionId, 'running', { live, reason: 'process_started' })
    }
    if (live.alive) this.scheduleIdle(live)
  }

  // ---- Lifecycle ----------------------------------------------------------

  start(): void {
    const rows = this.db
      .prepare(
        "SELECT * FROM studio_agent_sessions WHERE state IN ('starting','running','idle','stopping')",
      )
      .all() as unknown as SessionRow[]
    for (const row of rows) {
      const live = this.live.get(row.id)
      if (live?.alive) continue
      try {
        this.transitionState(row.id, 'unknown', {
          live: live ?? null,
          reason: 'server_restart_recovery',
          errorJson: {
            kind: 'recovery',
            message: '服务重启后未找到活跃进程，会话已标记为 unknown；不会自动重放 prompt。',
            previousState: row.state,
          },
        })
      } catch (error) {
        this.deps.logger?.warn?.({ err: String(error), sessionId: row.id }, 'Failed to mark stale agent session unknown')
        try {
          revokeSessionTokens(this.db, row.id)
        } catch {
          // ignore
        }
      }
    }
  }

  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise
    this.closePromise = (async () => {
      const lives = [...this.live.values()]
      await Promise.allSettled(
        lives.map(async (live) => {
          await this.withLock(live.sessionId, async () => {
            if (live.alive) {
              try {
                await this.stopLive(live, 'server_shutdown')
              } catch {
                // continue cleanup
              }
            }
            try {
              revokeSessionTokens(this.db, live.sessionId)
            } catch {
              // ignore
            }
          })
        }),
      )
      const activeRows = this.db
        .prepare("SELECT id FROM studio_agent_sessions WHERE state IN ('starting','running','idle','stopping')")
        .all() as Array<{ id: string }>
      for (const row of activeRows) {
        try {
          revokeSessionTokens(this.db, row.id)
        } catch {
          // ignore
        }
      }
      this.live.clear()
    })()
    return this.closePromise
  }

  onStateChange(listener: (event: SessionStateChangeEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
}
