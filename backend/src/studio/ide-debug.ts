/**
 * Embedded Node Inspector (Chrome DevTools Protocol over WebSocket) debugger
 * for Studio IDE debug runs.
 *
 * This is a real CDP client attached to the child process started by
 * StudioIdeRunManager (`node --inspect-brk=127.0.0.1:<port> <entry>`). It is
 * NOT a DAP implementation and only supports Node's Inspector protocol.
 *
 * Routes (registered by ide-run-routes):
 *   GET  /studio/projects/:projectId/ide/runs/:runId/debug
 *   POST /studio/projects/:projectId/ide/runs/:runId/debug/actions
 *        (+ Idempotency-Key, operator only)
 *
 * Safety / bounds:
 *   - no arbitrary shell execution; the only side effects are CDP commands
 *     sent to the already-running debug child's loopback Inspector socket
 *   - breakpoint paths/URLs are resolved strictly inside the run's root
 *   - call frames, scopes, variables, breakpoints and output are bounded
 *   - token/secret/password-looking values are redacted in scope variables
 *     and evaluation results
 *   - every socket, pending request timer and wait timer is cleaned up when a
 *     run finishes, is canceled, times out, disconnects or the server closes.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { z } from 'zod'
import { ApiError, notFound } from '../errors.js'
import { isInside, nowIso } from '../util.js'
import type { IdeInspectorInfo, IdeRunKind, IdeRunStatus } from './ide-run-routes.js'

export const IDE_DEBUG_LIMITATIONS = [
  '调试会话是真实的 Node Inspector 子进程（node --inspect-brk=127.0.0.1:<port> <entry>），进程启动时会停在入口等待调试器。',
  '内置调试器通过 Node Inspector 的 Chrome DevTools Protocol（CDP over WebSocket）附加，支持断点、暂停/继续、单步、调用栈、作用域变量查看与表达式求值；它不是 DAP 调试适配器，也不支持 Node Inspector 之外的运行时。',
  '仅支持显式 JavaScript 入口文件（.js/.mjs/.cjs）；未编译的 TypeScript 入口、npm 脚本自动附加 Inspector、源码映射（source maps）以及子进程/Worker 自动附加不在支持范围内。',
  '作用域变量按有界深度与数量读取并截断，令牌/密钥/密码等敏感值会被脱敏；表达式求值会真实执行任意 JavaScript，仅限操作员在本地调试会话中使用。',
]

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface IdeDebugTarget {
  runId: string
  projectId: string
  conversationId: string | null
  worktreeId: string | null
  kind: IdeRunKind
  status: IdeRunStatus
  active: boolean
  inspector: IdeInspectorInfo | null
  rootReal: string | null
}

export interface IdeDebugVariable {
  name: string
  type: string
  value: string
  redacted?: boolean
}

export interface IdeDebugScope {
  type: string
  name: string
  variables: IdeDebugVariable[]
  variablesTruncated?: boolean
}

export interface IdeDebugCallFrame {
  functionName: string
  url: string
  file: string | null
  /** 1-based line number. */
  lineNumber: number
  /** 1-based column number. */
  columnNumber: number
  scopes: IdeDebugScope[]
}

export interface IdeDebugBreakpointLocation {
  scriptId: string
  /** 1-based line number. */
  lineNumber: number
  /** 1-based column number. */
  columnNumber: number
}

export interface IdeDebugBreakpoint {
  breakpointId: string
  url: string
  file: string | null
  /** Requested 1-based line number. */
  lineNumber: number
  columnNumber: number | null
  locations: IdeDebugBreakpointLocation[]
  createdAt: string
}

export interface IdeDebugOutputEntry {
  kind: 'console' | 'evaluation' | 'exception' | 'debugger'
  level: string
  text: string
  at: string
}

export interface IdeDebugSnapshot {
  runId: string
  projectId: string
  runStatus: IdeRunStatus
  runActive: boolean
  kind: 'debug'
  inspector: IdeInspectorInfo | null
  connected: boolean
  connecting: boolean
  paused: boolean
  /** Pause reason reported by `Debugger.paused` while paused, else null. */
  reason: string | null
  pauseReason: string | null
  callFrames: IdeDebugCallFrame[]
  breakpoints: IdeDebugBreakpoint[]
  recentOutput: IdeDebugOutputEntry[]
  error: string | null
  limitations: string[]
}

export interface IdeDebugManagerOptions {
  resolveTarget: (projectId: string, runId: string) => IdeDebugTarget | null
}

// ---------------------------------------------------------------------------
// Bounds
// ---------------------------------------------------------------------------

const MAX_CALL_FRAMES = 12
const MAX_SCOPES_PER_FRAME = 4
const MAX_VARIABLES_PER_SCOPE = 40
const MAX_VALUE_CHARS = 240
const MAX_NAME_CHARS = 120
const MAX_URL_CHARS = 500
const MAX_RECENT_OUTPUT = 30
const MAX_OUTPUT_ENTRY_CHARS = 1600
const MAX_OUTPUT_TOTAL_CHARS = 24_000
const MAX_BREAKPOINTS = 50
const MAX_EXPRESSION_CHARS = 2000
const MAX_ERROR_CHARS = 400
const COMMAND_TIMEOUT_MS = 6000
const CONNECT_TIMEOUT_MS = 6000
const CONNECT_PAUSE_WAIT_MS = 1200
const PAUSE_WAIT_MS = 5000
const SNAPSHOT_PAUSE_WAIT_MS = 1500
const CLOSE_WAIT_MS = 1200

// ---------------------------------------------------------------------------
// Minimal local WebSocket typing (backend tsconfig has lib ES2023 + @types/node,
// so the DOM WebSocket type is not in scope; Node 24+ exposes a global one).
// ---------------------------------------------------------------------------

interface InspectorSocket {
  readonly readyState: number
  onopen: ((event: unknown) => void) | null
  onmessage: ((event: { data: unknown }) => void) | null
  onerror: ((event: unknown) => void) | null
  onclose: ((event: { code?: number; reason?: string }) => void) | null
  send(data: string): void
  close(code?: number, reason?: string): void
}

type InspectorSocketCtor = new (url: string) => InspectorSocket

function getWebSocketCtor(): InspectorSocketCtor | null {
  const ctor = (globalThis as unknown as { WebSocket?: InspectorSocketCtor }).WebSocket
  return typeof ctor === 'function' ? ctor : null
}

// ---------------------------------------------------------------------------
// Internal session types
// ---------------------------------------------------------------------------

interface PendingCommand {
  method: string
  resolve: (result: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

class CdpClosedError extends Error {
  constructor() {
    super('Node Inspector connection is closed.')
    this.name = 'CdpClosedError'
  }
}

class CdpTimeoutError extends Error {
  constructor(readonly method: string) {
    super(`Debugger command ${method} timed out.`)
    this.name = 'CdpTimeoutError'
  }
}

class CdpCommandError extends Error {
  constructor(
    readonly method: string,
    readonly cdpCode: number,
    message: string,
  ) {
    super(message)
    this.name = 'CdpCommandError'
  }
}

interface DebugSession {
  runId: string
  projectId: string
  rootReal: string
  url: string
  ws: InspectorSocket | null
  connected: boolean
  connecting: boolean
  closing: boolean
  connectPromise: Promise<void> | null
  closePromise: Promise<void> | null
  cancelConnect: ((error: Error) => void) | null
  nextId: number
  pending: Map<number, PendingCommand>
  paused: boolean
  pauseReason: string | null
  callFrameId: string | null
  callFrames: IdeDebugCallFrame[]
  scripts: Map<string, string>
  pauseSeq: number
  pauseReady: Promise<void> | null
  pauseWaiters: Set<(paused: boolean) => void>
  breakpoints: Map<string, IdeDebugBreakpoint>
  recentOutput: IdeDebugOutputEntry[]
  outputChars: number
  lastError: string | null
}

function createSession(runId: string, projectId: string, rootReal: string, url: string): DebugSession {
  return {
    runId,
    projectId,
    rootReal,
    url,
    ws: null,
    connected: false,
    connecting: false,
    closing: false,
    connectPromise: null,
    closePromise: null,
    cancelConnect: null,
    nextId: 1,
    pending: new Map(),
    paused: false,
    pauseReason: null,
    callFrameId: null,
    callFrames: [],
    scripts: new Map(),
    pauseSeq: 0,
    pauseReady: null,
    pauseWaiters: new Set(),
    breakpoints: new Map(),
    recentOutput: [],
    outputChars: 0,
    lastError: null,
  }
}

// ---------------------------------------------------------------------------
// Formatting / redaction helpers
// ---------------------------------------------------------------------------

function truncate(text: string, max: number): string {
  if (text.length <= max) return text
  if (max <= 1) return text.slice(0, Math.max(0, max))
  return `${text.slice(0, max - 1)}…`
}

function asText(value: unknown): string {
  return typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value)
}

function looksSecretName(rawName: string): boolean {
  if (!rawName) return false
  const spaced = rawName.replace(/([a-z0-9])([A-Z])/g, '$1_$2')
  const parts = spaced
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((part) => part.length > 0)
  for (const part of parts) {
    if (
      part === 'token' ||
      part === 'tokens' ||
      part === 'secret' ||
      part === 'secrets' ||
      part === 'password' ||
      part === 'passwd' ||
      part === 'passphrase' ||
      part === 'authorization' ||
      part === 'cookie' ||
      part === 'cookies' ||
      part === 'credential' ||
      part === 'credentials' ||
      part === 'apikey' ||
      part === 'bearer' ||
      part === 'jwt' ||
      part === 'auth'
    ) {
      return true
    }
    if (
      part.endsWith('token') ||
      part.endsWith('secret') ||
      part.endsWith('password') ||
      part.endsWith('passwd') ||
      part.endsWith('apikey')
    ) {
      return true
    }
  }
  const joined = parts.join('_')
  return /(?:api|access|private|secret|auth|client|session|signing|encryption)_(?:key|key_id|secret|token|id)$/.test(
    joined,
  )
}

const SECRET_VALUE_PATTERNS: RegExp[] = [
  /^bearer\s+\S+/i,
  /^basic\s+[A-Za-z0-9+/=]{8,}/i,
  /^(?:sk|pk|rk|ghp|gho|ghu|ghs|ghr|glpat|xox[baprs]|AKIA)[-_A-Za-z0-9]{8,}/,
  /^eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
]

function looksSecretValue(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return false
  for (const pattern of SECRET_VALUE_PATTERNS) {
    if (pattern.test(trimmed)) return true
  }
  // Long opaque single tokens (no path separators/whitespace) with mixed
  // letters and digits, e.g. generated API tokens or hex keys.
  if (trimmed.length >= 32 && trimmed.length <= 200 && /^[A-Za-z0-9+/=_-]+$/.test(trimmed)) {
    if (/[A-Za-z]/.test(trimmed) && /\d/.test(trimmed)) {
      const hexish = /^[0-9a-fA-F]+$/.test(trimmed)
      if (!hexish || trimmed.length >= 32) return true
    }
  }
  return false
}

function summarizeFunction(remote: Record<string, unknown>): string {
  const description = typeof remote.description === 'string' ? remote.description : ''
  const match =
    /^(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)?/.exec(description) ??
    /^class\s+([A-Za-z_$][\w$]*)/.exec(description)
  const name = match?.[1] ?? (typeof remote.name === 'string' ? remote.name : '')
  return name ? `[Function ${truncate(name, 80)}]` : '[Function]'
}

function formatRemoteValue(
  remote: unknown,
  options: { secretName?: boolean } = {},
): { value: string; type: string; redacted?: boolean } {
  const object = remote && typeof remote === 'object' ? (remote as Record<string, unknown>) : null
  const type = typeof object?.type === 'string' ? object.type : 'unknown'
  if (options.secretName) return { value: '[REDACTED]', type, redacted: true }
  if (!object) return { value: 'undefined', type }

  let text: string
  if (typeof object.unserializableValue === 'string') {
    text = object.unserializableValue
  } else if (object.type === 'string' && typeof object.value === 'string') {
    text = object.value
  } else if (object.type === 'undefined') {
    text = 'undefined'
  } else if (object.type === 'function') {
    // V8's function description is the full source text, which can embed
    // literal secrets; never expose it, only a bounded function name.
    text = summarizeFunction(object)
  } else if ('value' in object) {
    const value = object.value
    if (value === null) text = 'null'
    else if (typeof value === 'string') text = value
    else if (typeof value === 'object') text = asText(object.description) || JSON.stringify(value) || 'Object'
    else text = String(value)
  } else if (typeof object.description === 'string' && object.description.length > 0) {
    text = object.description
  } else {
    text = type
  }

  if (looksSecretValue(text)) return { value: '[REDACTED]', type, redacted: true }
  return { value: truncate(text, MAX_VALUE_CHARS), type }
}

function describeProperty(name: string, property: Record<string, unknown>): IdeDebugVariable {
  const safeName = truncate(name, MAX_NAME_CHARS)
  const secret = looksSecretName(name)
  if (property.value && typeof property.value === 'object') {
    const formatted = formatRemoteValue(property.value, { secretName: secret })
    return {
      name: safeName,
      type: formatted.type,
      value: formatted.value,
      ...(formatted.redacted ? { redacted: true } : {}),
    }
  }
  const getter = typeof property.get === 'function' || (property.get && typeof property.get === 'object')
  const setter = typeof property.set === 'function' || (property.set && typeof property.set === 'object')
  if (getter || setter) {
    return {
      name: safeName,
      type: 'accessor',
      value: getter && setter ? '[Getter/Setter]' : getter ? '[Getter]' : '[Setter]',
    }
  }
  return { name: safeName, type: 'unknown', value: '[Unavailable]' }
}

function formatConsoleArgument(remote: unknown): string {
  if (remote === null || remote === undefined) return String(remote)
  if (typeof remote !== 'object') return String(remote)
  const object = remote as Record<string, unknown>
  const type = typeof object.type === 'string' ? object.type : ''
  let text: string
  if (type === 'string' && typeof object.value === 'string') {
    text = object.value
  } else if (typeof object.unserializableValue === 'string') {
    text = object.unserializableValue
  } else if (type === 'undefined') {
    text = 'undefined'
  } else if (type === 'function') {
    text = summarizeFunction(object)
  } else if ('value' in object) {
    const value = object.value
    if (value === null) text = 'null'
    else if (typeof value === 'string') text = value
    else if (typeof value === 'object') text = asText(object.description) || JSON.stringify(value) || 'Object'
    else text = String(value)
  } else if (typeof object.description === 'string' && object.description.length > 0) {
    text = object.description
  } else {
    text = type || 'unknown'
  }
  return truncate(text, 300)
}

function recordOutput(session: DebugSession, entry: IdeDebugOutputEntry): void {
  const bounded: IdeDebugOutputEntry = {
    kind: entry.kind,
    level: truncate(entry.level, 40),
    text: truncate(entry.text, MAX_OUTPUT_ENTRY_CHARS),
    at: entry.at,
  }
  session.recentOutput.push(bounded)
  session.outputChars += bounded.text.length
  while (
    session.recentOutput.length > MAX_RECENT_OUTPUT ||
    (session.outputChars > MAX_OUTPUT_TOTAL_CHARS && session.recentOutput.length > 1)
  ) {
    const removed = session.recentOutput.shift()
    if (!removed) break
    session.outputChars -= removed.text.length
  }
}

// ---------------------------------------------------------------------------
// Path / URL helpers
// ---------------------------------------------------------------------------

function normalizeRelativeInputPath(raw: string): string | null {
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

function relativeFileFromUrl(rawUrl: unknown, rootReal: string): string | null {
  if (typeof rawUrl !== 'string' || !/^file:/i.test(rawUrl)) return null
  try {
    const resolved = path.resolve(fileURLToPath(rawUrl))
    const candidates = [resolved]
    try {
      candidates.push(fs.realpathSync.native(resolved))
    } catch {
      // The file may be virtual or not exist on disk.
    }
    for (const candidate of candidates) {
      if (!isInside(rootReal, candidate)) continue
      const relative = path.relative(rootReal, candidate).split(path.sep).join('/')
      if (relative && relative !== '..' && !relative.startsWith('../')) return relative
    }
  } catch {
    // Non-file URLs (node:internal, eval, etc.) have no project-relative path.
  }
  return null
}

function resolveBreakpointTarget(
  rootReal: string,
  input: { path?: string; url?: string },
): { url: string; file: string; filePath: string } {
  let filePath: string
  if (input.url !== undefined) {
    if (!/^file:/i.test(input.url)) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        '断点 URL 仅支持项目内的 file:// 地址。',
        'Breakpoint URLs must be file:// URLs inside the project.',
        { field: 'url' },
      )
    }
    try {
      filePath = path.resolve(fileURLToPath(input.url))
    } catch {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        '断点 URL 无法解析。',
        'The breakpoint file URL could not be parsed.',
        { field: 'url' },
      )
    }
  } else if (input.path !== undefined) {
    const normalized = normalizeRelativeInputPath(input.path)
    if (!normalized) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        '断点路径必须是项目内的相对路径（不能是绝对路径或包含 ..）。',
        'Breakpoint paths must be project-relative without .. segments.',
        { field: 'path' },
      )
    }
    filePath = path.resolve(rootReal, ...normalized.split('/'))
  } else {
    throw new ApiError(
      400,
      'VALIDATION_ERROR',
      '设置断点需要提供 path 或 url。',
      'Setting a breakpoint requires path or url.',
      { field: 'path' },
    )
  }

  if (!isInside(rootReal, filePath)) {
    throw new ApiError(
      403,
      'PATH_NOT_ALLOWED',
      '断点文件不在当前调试运行的项目/工作树根目录内。',
      'The breakpoint file is outside this debug run project/worktree root.',
      {},
    )
  }
  let canonical = filePath
  try {
    canonical = fs.realpathSync.native(filePath)
  } catch {
    try {
      const parentReal = fs.realpathSync.native(path.dirname(filePath))
      canonical = path.join(parentReal, path.basename(filePath))
    } catch {
      canonical = filePath
    }
  }
  if (!isInside(rootReal, canonical)) {
    throw new ApiError(
      403,
      'PATH_NOT_ALLOWED',
      '断点文件经符号链接解析后不在当前调试运行的项目/工作树根目录内。',
      'The breakpoint file resolves outside this debug run project/worktree root.',
      {},
    )
  }
  const relative = path.relative(rootReal, canonical).split(path.sep).join('/')
  if (!relative || relative === '..' || relative.startsWith('../')) {
    throw new ApiError(
      403,
      'PATH_NOT_ALLOWED',
      '断点文件不在当前调试运行的项目/工作树根目录内。',
      'The breakpoint file is outside this debug run project/worktree root.',
      {},
    )
  }
  return {
    url: pathToFileURL(canonical).href,
    file: relative,
    filePath: canonical,
  }
}

// ---------------------------------------------------------------------------
// CDP primitives
// ---------------------------------------------------------------------------

function sendCommand(
  session: DebugSession,
  method: string,
  params?: Record<string, unknown>,
  timeoutMs = COMMAND_TIMEOUT_MS,
): Promise<unknown> {
  if (!session.ws || !session.connected || session.closing) {
    return Promise.reject(new CdpClosedError())
  }
  const id = session.nextId
  session.nextId += 1
  return new Promise<unknown>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (!session.pending.delete(id)) return
      reject(new CdpTimeoutError(method))
    }, timeoutMs)
    session.pending.set(id, { method, resolve, reject, timer })
    try {
      session.ws!.send(JSON.stringify(params === undefined ? { id, method } : { id, method, params }))
    } catch (error) {
      clearTimeout(timer)
      session.pending.delete(id)
      reject(error instanceof Error ? error : new Error(String(error)))
    }
  })
}

function rejectAllPending(session: DebugSession, error: Error = new CdpClosedError()): void {
  const pending = [...session.pending.values()]
  session.pending.clear()
  for (const item of pending) {
    clearTimeout(item.timer)
    item.reject(error)
  }
}

function notifyPauseWaiters(session: DebugSession, paused: boolean): void {
  const waiters = [...session.pauseWaiters]
  session.pauseWaiters.clear()
  for (const waiter of waiters) {
    try {
      waiter(paused)
    } catch {
      // Waiter bookkeeping must never break event handling.
    }
  }
}

function clearPause(session: DebugSession): void {
  session.pauseSeq += 1
  session.paused = false
  session.pauseReason = null
  session.callFrameId = null
  session.pauseReady = null
  session.callFrames = []
  notifyPauseWaiters(session, false)
}

function waitForPause(session: DebugSession, timeoutMs: number): Promise<boolean> {
  if (session.paused) return Promise.resolve(true)
  return new Promise<boolean>((resolve) => {
    let settled = false
    let timer: NodeJS.Timeout | undefined
    const finish = (value: boolean): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      session.pauseWaiters.delete(finish)
      resolve(value)
    }
    timer = setTimeout(() => finish(false), timeoutMs)
    session.pauseWaiters.add(finish)
  })
}

function waitPauseReady(session: DebugSession, timeoutMs: number): Promise<void> {
  const ready = session.pauseReady
  if (!ready) return Promise.resolve()
  return new Promise<void>((resolve) => {
    let settled = false
    let timer: NodeJS.Timeout | undefined
    const done = (): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve()
    }
    timer = setTimeout(done, timeoutMs)
    ready.then(done, done)
  })
}

function toLineNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) + 1 : 1
}

function toColumnNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) + 1 : 1
}

function mapLocation(raw: unknown): IdeDebugBreakpointLocation | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  return {
    scriptId: typeof record.scriptId === 'string' ? truncate(record.scriptId, 64) : '',
    lineNumber: toLineNumber(record.lineNumber),
    columnNumber: toColumnNumber(record.columnNumber),
  }
}

async function enrichFrame(
  session: DebugSession,
  rawFrame: Record<string, unknown> | null,
  frameIndex: number,
  seq: number,
): Promise<void> {
  if (seq !== session.pauseSeq || !session.paused) return
  const chain = Array.isArray(rawFrame?.scopeChain)
    ? (rawFrame.scopeChain as unknown[]).slice(0, MAX_SCOPES_PER_FRAME)
    : []
  const scopes: IdeDebugScope[] = chain.map((scope) => {
    const record = scope && typeof scope === 'object' ? (scope as Record<string, unknown>) : null
    return {
      type: truncate(typeof record?.type === 'string' ? record.type : 'unknown', 40),
      name: truncate(typeof record?.name === 'string' ? record.name : '', 80),
      variables: [],
    }
  })
  const frame = session.callFrames[frameIndex]
  if (frame) frame.scopes = scopes

  await Promise.all(
    chain.map(async (scope, scopeIndex) => {
      if (seq !== session.pauseSeq || !session.paused) return
      const record = scope && typeof scope === 'object' ? (scope as Record<string, unknown>) : null
      const scopeType = typeof record?.type === 'string' ? record.type : 'unknown'
      // The global object on Node exposes hundreds of bindings; skip fetching
      // it to keep pauses fast and snapshots small.
      if (scopeType === 'global') return
      const scopeObject = record?.object && typeof record.object === 'object' ? (record.object as Record<string, unknown>) : null
      const objectId = typeof scopeObject?.objectId === 'string' ? scopeObject.objectId : ''
      if (!objectId) return
      try {
        const response = (await sendCommand(session, 'Runtime.getProperties', {
          objectId,
          ownProperties: true,
          generatePreview: false,
        })) as Record<string, unknown>
        if (seq !== session.pauseSeq || !session.paused) return
        const properties = Array.isArray(response?.result) ? (response.result as unknown[]) : []
        const variables: IdeDebugVariable[] = []
        for (const property of properties) {
          if (!property || typeof property !== 'object') continue
          const prop = property as Record<string, unknown>
          const name = typeof prop.name === 'string' ? prop.name : ''
          if (!name) continue
          variables.push(describeProperty(name, prop))
          if (variables.length >= MAX_VARIABLES_PER_SCOPE) break
        }
        const targetScope = scopes[scopeIndex]
        if (targetScope) {
          targetScope.variables = variables
          if (properties.length > MAX_VARIABLES_PER_SCOPE) targetScope.variablesTruncated = true
        }
      } catch {
        // Scope objects can disappear when execution resumes or a context closes.
      }
    }),
  )
}

async function enrichPause(session: DebugSession, rawFrames: Array<Record<string, unknown> | null>, seq: number): Promise<void> {
  const count = Math.min(rawFrames.length, MAX_CALL_FRAMES)
  const tasks: Array<Promise<void>> = []
  for (let index = 0; index < count; index += 1) {
    tasks.push(enrichFrame(session, rawFrames[index] ?? null, index, seq))
  }
  try {
    await Promise.all(tasks)
  } catch {
    // Best-effort enrichment; shallow call frames remain usable.
  }
}

function handlePausedEvent(session: DebugSession, params: Record<string, unknown>): void {
  const rawFrames = Array.isArray(params.callFrames)
    ? (params.callFrames as unknown[]).slice(0, MAX_CALL_FRAMES).map((frame) =>
        frame && typeof frame === 'object' ? (frame as Record<string, unknown>) : null,
      )
    : []
  session.paused = true
  session.pauseReason = truncate(
    typeof params.reason === 'string' && params.reason.length > 0 ? params.reason : 'other',
    120,
  )
  session.pauseSeq += 1
  const seq = session.pauseSeq
  const firstFrame = rawFrames[0] ?? null
  session.callFrameId = typeof firstFrame?.callFrameId === 'string' ? firstFrame.callFrameId : null
  session.callFrames = rawFrames.map((raw) => {
    const location = raw?.location && typeof raw.location === 'object' ? (raw.location as Record<string, unknown>) : null
    const scriptId = typeof location?.scriptId === 'string' ? location.scriptId : ''
    // V8 sometimes reports an empty `url` on wrapper/timer call frames even
    // though the location refers to a parsed script; recover it via scriptId.
    const explicitUrl = typeof raw?.url === 'string' && raw.url.length > 0 ? raw.url : ''
    const rawUrl = explicitUrl || (scriptId ? session.scripts.get(scriptId) ?? '' : '')
    return {
      functionName: truncate(typeof raw?.functionName === 'string' ? raw.functionName : '', 120),
      url: truncate(rawUrl, MAX_URL_CHARS),
      file: relativeFileFromUrl(rawUrl, session.rootReal),
      lineNumber: toLineNumber(location?.lineNumber),
      columnNumber: toColumnNumber(location?.columnNumber),
      scopes: [],
    }
  })
  session.lastError = null
  const ready = enrichPause(session, rawFrames, seq)
  session.pauseReady = ready
  notifyPauseWaiters(session, true)
}

function handleSocketEvent(session: DebugSession, method: string, params: Record<string, unknown>): void {
  switch (method) {
    case 'Debugger.scriptParsed': {
      const scriptId = typeof params.scriptId === 'string' ? params.scriptId : ''
      const url = typeof params.url === 'string' ? params.url : ''
      if (scriptId && url) {
        // Remember parsed script URLs so empty call-frame urls can be mapped
        // back through their location.scriptId. Bound the map.
        if (session.scripts.size >= 1024) {
          const oldest = session.scripts.keys().next().value
          if (typeof oldest === 'string') session.scripts.delete(oldest)
        }
        session.scripts.set(scriptId, url)
      }
      break
    }
    case 'Debugger.paused': {
      handlePausedEvent(session, params)
      break
    }
    case 'Debugger.resumed': {
      clearPause(session)
      break
    }
    case 'Runtime.consoleAPICalled': {
      const level = typeof params.type === 'string' ? params.type : 'log'
      const args = Array.isArray(params.args) ? (params.args as unknown[]).slice(0, 12) : []
      const text = args.map((arg) => formatConsoleArgument(arg)).join(' ')
      recordOutput(session, {
        kind: 'console',
        level,
        text: text || '(empty console message)',
        at: nowIso(),
      })
      break
    }
    case 'Runtime.exceptionThrown': {
      const details =
        params.exceptionDetails && typeof params.exceptionDetails === 'object'
          ? (params.exceptionDetails as Record<string, unknown>)
          : null
      const exception =
        details?.exception && typeof details.exception === 'object'
          ? (details.exception as Record<string, unknown>)
          : null
      const description =
        typeof exception?.description === 'string'
          ? exception.description
          : typeof details?.text === 'string'
            ? details.text
            : 'Uncaught exception'
      recordOutput(session, {
        kind: 'exception',
        level: 'error',
        text: description,
        at: nowIso(),
      })
      break
    }
    case 'Debugger.breakpointResolved': {
      const breakpointId = typeof params.breakpointId === 'string' ? params.breakpointId : ''
      const breakpoint = breakpointId ? session.breakpoints.get(breakpointId) : undefined
      const location = mapLocation(params.location)
      if (breakpoint && location) {
        const exists = breakpoint.locations.some(
          (item) =>
            item.scriptId === location.scriptId &&
            item.lineNumber === location.lineNumber &&
            item.columnNumber === location.columnNumber,
        )
        if (!exists) {
          breakpoint.locations = [...breakpoint.locations.slice(-7), location]
          if (breakpoint.columnNumber === null) breakpoint.columnNumber = location.columnNumber
        }
      }
      break
    }
    default:
      break
  }
}

function mapCommandError(error: unknown): ApiError {
  if (error instanceof ApiError) return error
  if (error instanceof CdpClosedError) {
    return new ApiError(
      409,
      'HARNESS_UNAVAILABLE',
      '与 Node Inspector 的连接已断开，调试进程可能已退出。',
      'The Node Inspector connection is closed; the debug process may have exited.',
    )
  }
  if (error instanceof CdpTimeoutError) {
    return new ApiError(
      504,
      'RETRY_LATER',
      `调试器命令 ${error.method} 超时。`,
      `Debugger command ${error.method} timed out.`,
      { method: error.method },
    )
  }
  if (error instanceof CdpCommandError) {
    return new ApiError(
      409,
      'INVALID_STATE_TRANSITION',
      `调试器命令 ${error.method} 失败：${error.message}`,
      `Debugger command ${error.method} failed: ${error.message}`,
      { method: error.method, cdpCode: error.cdpCode },
    )
  }
  return new ApiError(
    502,
    'INTERNAL_ERROR',
    error instanceof Error ? error.message : String(error),
    error instanceof Error ? error.message : String(error),
  )
}

function mapConnectFailure(error: unknown): ApiError {
  if (error instanceof ApiError) return error
  if (error instanceof CdpTimeoutError) return mapCommandError(error)
  if (error instanceof CdpClosedError) {
    return new ApiError(
      409,
      'HARNESS_UNAVAILABLE',
      '与 Node Inspector 的连接在初始化期间已断开。',
      'The Node Inspector connection closed during initialization.',
    )
  }
  if (error instanceof CdpCommandError) return mapCommandError(error)
  const message = error instanceof Error ? error.message : String(error)
  if (message === 'connect_timeout') {
    return new ApiError(
      504,
      'RETRY_LATER',
      '连接 Node Inspector WebSocket 超时。',
      'Timed out connecting to the Node Inspector WebSocket.',
    )
  }
  return new ApiError(
    502,
    'HARNESS_UNAVAILABLE',
    `无法连接 Node Inspector（${truncate(message, 160)}）。`,
    `Could not connect to the Node Inspector (${truncate(message, 160)}).`,
  )
}

async function evaluateExpression(
  session: DebugSession,
  expression: string,
): Promise<{ text: string; level: string }> {
  const baseParams: Record<string, unknown> = {
    expression,
    objectGroup: 'studio-debug-eval',
    includeCommandLineAPI: true,
    silent: false,
    generatePreview: false,
  }
  let response: Record<string, unknown>
  if (session.paused && session.callFrameId) {
    response = (await sendCommand(session, 'Debugger.evaluateOnCallFrame', {
      ...baseParams,
      callFrameId: session.callFrameId,
    })) as Record<string, unknown>
  } else {
    response = (await sendCommand(session, 'Runtime.evaluate', {
      ...baseParams,
      awaitPromise: false,
    })) as Record<string, unknown>
  }

  if (response?.exceptionDetails && typeof response.exceptionDetails === 'object') {
    const details = response.exceptionDetails as Record<string, unknown>
    const exception =
      details.exception && typeof details.exception === 'object'
        ? (details.exception as Record<string, unknown>)
        : null
    const description =
      typeof exception?.description === 'string'
        ? exception.description
        : exception && 'value' in exception
          ? asText(exception.value)
          : typeof details.text === 'string'
            ? details.text
            : 'Error'
    return { text: truncate(`Uncaught ${description}`, MAX_OUTPUT_ENTRY_CHARS), level: 'error' }
  }

  const secretExpression = looksSecretName(expression)
  const formatted = formatRemoteValue(response?.result, { secretName: secretExpression })
  return {
    text: truncate(`=> ${formatted.value}`, MAX_OUTPUT_ENTRY_CHARS),
    level: formatted.redacted ? 'redacted' : 'result',
  }
}

function cloneCallFrames(frames: IdeDebugCallFrame[]): IdeDebugCallFrame[] {
  return frames.map((frame) => ({
    ...frame,
    scopes: frame.scopes.map((scope) => ({
      ...scope,
      variables: scope.variables.map((variable) => ({ ...variable })),
    })),
  }))
}

function cloneBreakpoints(breakpoints: Map<string, IdeDebugBreakpoint>): IdeDebugBreakpoint[] {
  return [...breakpoints.values()].slice(0, MAX_BREAKPOINTS).map((breakpoint) => ({
    ...breakpoint,
    locations: breakpoint.locations.map((location) => ({ ...location })),
  }))
}

function buildSnapshot(target: IdeDebugTarget, session: DebugSession | null): IdeDebugSnapshot {
  if (!target.active || !session) {
    return {
      runId: target.runId,
      projectId: target.projectId,
      runStatus: target.status,
      runActive: target.active,
      kind: 'debug',
      inspector: target.inspector,
      connected: false,
      connecting: false,
      paused: false,
      reason: null,
      pauseReason: null,
      callFrames: [],
      breakpoints: [],
      recentOutput: [],
      error: null,
      limitations: [...IDE_DEBUG_LIMITATIONS],
    }
  }
  const paused = session.connected && session.paused
  return {
    runId: target.runId,
    projectId: target.projectId,
    runStatus: target.status,
    runActive: target.active,
    kind: 'debug',
    inspector: target.inspector,
    connected: session.connected,
    connecting: session.connecting,
    paused,
    reason: paused ? session.pauseReason : null,
    pauseReason: paused ? session.pauseReason : null,
    callFrames: paused ? cloneCallFrames(session.callFrames) : [],
    breakpoints: cloneBreakpoints(session.breakpoints),
    recentOutput: session.recentOutput.map((entry) => ({ ...entry })),
    error: session.lastError,
    limitations: [...IDE_DEBUG_LIMITATIONS],
  }
}

// ---------------------------------------------------------------------------
// Action schema (strict)
// ---------------------------------------------------------------------------

const setBreakpointActionSchema = z
  .object({
    action: z.literal('set_breakpoint'),
    path: z.string().trim().min(1).max(300).optional(),
    url: z.string().trim().min(1).max(1000).optional(),
    lineNumber: z.number().int().min(1).max(1_000_000),
  })
  .strict()

const baseDebugActionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('connect') }).strict(),
  z.object({ action: z.literal('pause') }).strict(),
  z.object({ action: z.literal('resume') }).strict(),
  z.object({ action: z.literal('step_over') }).strict(),
  z.object({ action: z.literal('step_into') }).strict(),
  z.object({ action: z.literal('step_out') }).strict(),
  z
    .object({
      action: z.literal('remove_breakpoint'),
      breakpointId: z.string().trim().min(1).max(500),
    })
    .strict(),
  z
    .object({
      action: z.literal('evaluate'),
      expression: z.string().trim().min(1).max(MAX_EXPRESSION_CHARS),
    })
    .strict(),
  setBreakpointActionSchema,
])

export const ideDebugActionSchema = baseDebugActionSchema.superRefine((value, ctx) => {
  if (value.action !== 'set_breakpoint') return
  const hasPath = value.path !== undefined
  const hasUrl = value.url !== undefined
  if (hasPath === hasUrl) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'set_breakpoint requires exactly one of path or url.',
      path: ['path'],
    })
  }
})

export type IdeDebugAction = z.infer<typeof baseDebugActionSchema>

// ---------------------------------------------------------------------------
// Debug manager
// ---------------------------------------------------------------------------

export class StudioIdeDebugManager {
  private readonly sessions = new Map<string, DebugSession>()
  private readonly closing = new Set<Promise<void>>()

  constructor(private readonly options: IdeDebugManagerOptions) {}

  private requireTarget(projectId: string, runId: string): IdeDebugTarget {
    const target = this.options.resolveTarget(projectId, runId)
    if (!target) throw notFound('运行', runId)
    if (target.kind !== 'debug') {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        '只有调试运行支持内置调试器。',
        'Only debug runs support the embedded debugger.',
        { runId, kind: target.kind },
      )
    }
    return target
  }

  async getSnapshot(projectId: string, runId: string): Promise<IdeDebugSnapshot> {
    let target = this.requireTarget(projectId, runId)
    if (!target.active) {
      this.closeRun(runId)
      return buildSnapshot(target, null)
    }
    const session = this.sessions.get(runId)
    if (session && target.inspector && session.url !== target.inspector.url) {
      this.closeRun(runId)
      return buildSnapshot(target, null)
    }
    if (session && session.paused) {
      await waitPauseReady(session, SNAPSHOT_PAUSE_WAIT_MS)
    }
    target = this.requireTarget(projectId, runId)
    if (!target.active) {
      this.closeRun(runId)
      return buildSnapshot(target, null)
    }
    return buildSnapshot(target, this.sessions.get(runId) ?? null)
  }

  async action(projectId: string, runId: string, action: IdeDebugAction): Promise<IdeDebugSnapshot> {
    const target = this.requireTarget(projectId, runId)
    if (!target.active) {
      throw new ApiError(
        409,
        'INVALID_STATE_TRANSITION',
        '调试运行已结束，不能再执行调试器操作。',
        'The debug run is no longer active; debugger actions are unavailable.',
        { runId, status: target.status },
      )
    }

    switch (action.action) {
      case 'connect': {
        await this.ensureConnected(target)
        return this.getSnapshot(projectId, runId)
      }
      case 'pause': {
        const session = await this.ensureConnected(target)
        if (session.paused) return this.getSnapshot(projectId, runId)
        try {
          await sendCommand(session, 'Debugger.pause')
        } catch (error) {
          throw mapCommandError(error)
        }
        const paused = await waitForPause(session, PAUSE_WAIT_MS)
        if (!paused || !session.paused) {
          throw new ApiError(
            504,
            'RETRY_LATER',
            '调试器未在预期时间内暂停。',
            'The debugger did not pause within the expected time.',
            { runId },
          )
        }
        await waitPauseReady(session, PAUSE_WAIT_MS)
        return this.getSnapshot(projectId, runId)
      }
      case 'resume': {
        const session = await this.ensureConnected(target)
        if (!session.paused) return this.getSnapshot(projectId, runId)
        clearPause(session)
        try {
          await sendCommand(session, 'Debugger.resume')
        } catch (error) {
          throw mapCommandError(error)
        }
        return this.getSnapshot(projectId, runId)
      }
      case 'step_over':
      case 'step_into':
      case 'step_out': {
        const session = await this.ensureConnected(target)
        if (!session.paused) {
          throw new ApiError(
            409,
            'ACTION_NOT_AVAILABLE',
            '当前调试会话未处于暂停状态，无法执行单步。',
            'The debugger is not paused; stepping is unavailable.',
            { runId, action: action.action },
          )
        }
        clearPause(session)
        const method =
          action.action === 'step_over'
            ? 'Debugger.stepOver'
            : action.action === 'step_into'
              ? 'Debugger.stepInto'
              : 'Debugger.stepOut'
        try {
          await sendCommand(session, method)
        } catch (error) {
          throw mapCommandError(error)
        }
        return this.getSnapshot(projectId, runId)
      }
      case 'set_breakpoint': {
        const session = await this.ensureConnected(target)
        const resolved = resolveBreakpointTarget(session.rootReal, {
          ...(action.path !== undefined ? { path: action.path } : {}),
          ...(action.url !== undefined ? { url: action.url } : {}),
        })
        if (session.breakpoints.size >= MAX_BREAKPOINTS) {
          throw new ApiError(
            400,
            'VALIDATION_ERROR',
            `断点数量已达上限（${MAX_BREAKPOINTS} 个），请先移除部分断点。`,
            `At most ${MAX_BREAKPOINTS} breakpoints can be active per session.`,
            { maxBreakpoints: MAX_BREAKPOINTS },
          )
        }
        let response: Record<string, unknown>
        try {
          response = (await sendCommand(session, 'Debugger.setBreakpointByUrl', {
            lineNumber: action.lineNumber - 1,
            url: resolved.url,
          })) as Record<string, unknown>
        } catch (error) {
          throw mapCommandError(error)
        }
        const breakpointId = typeof response?.breakpointId === 'string' ? response.breakpointId : ''
        if (!breakpointId) {
          throw new ApiError(
            502,
            'INTERNAL_ERROR',
            'Node Inspector 未返回断点标识。',
            'Node Inspector did not return a breakpoint id.',
          )
        }
        const rawLocations = Array.isArray(response?.locations) ? (response.locations as unknown[]) : []
        const locations = rawLocations
          .map((location) => mapLocation(location))
          .filter((location): location is IdeDebugBreakpointLocation => location !== null)
          .slice(0, 8)
        session.breakpoints.set(breakpointId, {
          breakpointId,
          url: resolved.url,
          file: resolved.file,
          lineNumber: action.lineNumber,
          columnNumber: locations[0]?.columnNumber ?? null,
          locations,
          createdAt: nowIso(),
        })
        return this.getSnapshot(projectId, runId)
      }
      case 'remove_breakpoint': {
        const session = await this.ensureConnected(target)
        if (!session.breakpoints.has(action.breakpointId)) {
          throw new ApiError(
            404,
            'RESOURCE_NOT_FOUND',
            `断点 ${action.breakpointId} 不存在。`,
            `Breakpoint ${action.breakpointId} was not found.`,
            { breakpointId: action.breakpointId },
          )
        }
        try {
          await sendCommand(session, 'Debugger.removeBreakpoint', { breakpointId: action.breakpointId })
        } catch (error) {
          throw mapCommandError(error)
        }
        session.breakpoints.delete(action.breakpointId)
        return this.getSnapshot(projectId, runId)
      }
      case 'evaluate': {
        const session = await this.ensureConnected(target)
        let result: { text: string; level: string }
        try {
          result = await evaluateExpression(session, action.expression)
        } catch (error) {
          throw mapCommandError(error)
        }
        recordOutput(session, {
          kind: 'evaluation',
          level: result.level,
          text: `${truncate(action.expression, 400)} ${result.text}`,
          at: nowIso(),
        })
        return this.getSnapshot(projectId, runId)
      }
      default: {
        const neverAction: never = action
        throw new ApiError(
          400,
          'VALIDATION_ERROR',
          '不支持的调试器操作。',
          'Unsupported debugger action.',
          { action: neverAction },
        )
      }
    }
  }

  private async ensureConnected(target: IdeDebugTarget): Promise<DebugSession> {
    if (!target.active) {
      throw new ApiError(
        409,
        'INVALID_STATE_TRANSITION',
        '调试运行已结束，不能连接调试器。',
        'The debug run is no longer active; the debugger cannot connect.',
        { runId: target.runId, status: target.status },
      )
    }
    if (!target.inspector || !target.rootReal) {
      throw new ApiError(
        409,
        'HARNESS_UNAVAILABLE',
        'Node Inspector 地址尚未就绪，请稍后重试。',
        'The Node Inspector endpoint is not available yet; retry shortly.',
        { runId: target.runId },
      )
    }
    const inspectorUrl = target.inspector.url
    const rootReal = target.rootReal
    let session = this.sessions.get(target.runId)
    if (session && (session.projectId !== target.projectId || session.url !== inspectorUrl)) {
      this.closeRun(target.runId)
      session = undefined
    }
    if (session?.closing) {
      await session.closePromise
      session = this.sessions.get(target.runId)
    }
    if (!session) {
      session = createSession(target.runId, target.projectId, rootReal, inspectorUrl)
      this.sessions.set(target.runId, session)
    }
    if (session.connected) return session
    if (session.connectPromise) {
      await session.connectPromise
      return session
    }
    const promise = this.connectSession(session, inspectorUrl)
    session.connectPromise = promise
    try {
      await promise
    } finally {
      if (session.connectPromise === promise) session.connectPromise = null
    }
    return session
  }

  private async connectSession(session: DebugSession, url: string): Promise<void> {
    const Ctor = getWebSocketCtor()
    if (!Ctor) {
      const error = new ApiError(
        503,
        'HARNESS_UNAVAILABLE',
        '当前 Node 运行时不支持全局 WebSocket，无法连接内置调试器。',
        'This Node runtime does not provide global WebSocket; the embedded debugger is unavailable.',
      )
      session.lastError = error.message
      throw error
    }
    session.connecting = true
    session.lastError = null
    let ws: InspectorSocket
    try {
      ws = new Ctor(url)
    } catch (error) {
      session.connecting = false
      const mapped = mapConnectFailure(error)
      session.lastError = mapped.message
      throw mapped
    }
    session.ws = ws
    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false
        let timer: NodeJS.Timeout | undefined
        const finish = (error?: Error): void => {
          if (settled) return
          settled = true
          if (timer) clearTimeout(timer)
          if (session.cancelConnect === cancel) session.cancelConnect = null
          if (error) reject(error)
          else resolve()
        }
        const cancel = (error: Error): void => finish(error)
        session.cancelConnect = cancel
        timer = setTimeout(() => finish(new Error('connect_timeout')), CONNECT_TIMEOUT_MS)
        ws.onopen = () => finish()
        ws.onerror = () => finish(new Error('connect_failed'))
        ws.onclose = (event) => finish(new Error(`connect_closed_${event?.code ?? 0}`))
      })
      if (session.ws !== ws || session.closing) throw new Error('connect_aborted')

      session.connected = true
      ws.onopen = null
      ws.onerror = () => undefined
      ws.onmessage = (event) => {
        if (session.ws === ws) this.handleSocketMessage(session, event?.data)
      }
      ws.onclose = (event) => {
        if (session.ws === ws) this.handleSocketClosed(session, ws, event)
      }

      await sendCommand(session, 'Runtime.enable')
      await sendCommand(session, 'Debugger.enable')
      // Node-only domain: tells us when the program has finished and is only
      // kept alive waiting for the debugger to disconnect. Without this the
      // child would hang forever on "Waiting for the debugger to disconnect...".
      try {
        await sendCommand(session, 'NodeRuntime.enable')
        await sendCommand(session, 'NodeRuntime.notifyWhenWaitingForDisconnect', { enabled: true })
      } catch {
        // Older/other Inspector implementations may not expose NodeRuntime.
      }
      try {
        await sendCommand(session, 'Runtime.runIfWaitingForDebugger')
      } catch {
        // The process was not waiting for the debugger; keep debugging live.
      }
      session.connecting = false
      const paused = await waitForPause(session, CONNECT_PAUSE_WAIT_MS)
      if (paused) await waitPauseReady(session, CONNECT_PAUSE_WAIT_MS)
    } catch (error) {
      session.connecting = false
      session.cancelConnect = null
      if (session.ws === ws) {
        session.ws = null
        ws.onopen = null
        ws.onmessage = null
        ws.onerror = null
        ws.onclose = null
        try {
          ws.close()
        } catch {
          // Socket was already closed.
        }
      }
      session.connected = false
      clearPause(session)
      rejectAllPending(session, new CdpClosedError())
      const mapped = mapConnectFailure(error)
      session.lastError = truncate(mapped.message, MAX_ERROR_CHARS)
      throw mapped
    }
  }

  private handleSocketMessage(session: DebugSession, data: unknown): void {
    let text: string
    if (typeof data === 'string') {
      text = data
    } else if (data instanceof ArrayBuffer) {
      text = Buffer.from(data).toString('utf8')
    } else if (ArrayBuffer.isView(data)) {
      text = Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8')
    } else {
      text = String(data ?? '')
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return
    }
    if (!parsed || typeof parsed !== 'object') return
    const message = parsed as Record<string, unknown>
    if (typeof message.id === 'number') {
      const pending = session.pending.get(message.id)
      if (!pending) return
      session.pending.delete(message.id)
      clearTimeout(pending.timer)
      if (message.error && typeof message.error === 'object') {
        const errorRecord = message.error as Record<string, unknown>
        pending.reject(
          new CdpCommandError(
            pending.method,
            typeof errorRecord.code === 'number' ? errorRecord.code : -32000,
            typeof errorRecord.message === 'string' ? errorRecord.message : 'CDP command failed',
          ),
        )
      } else {
        pending.resolve(
          message.result && typeof message.result === 'object'
            ? (message.result as Record<string, unknown>)
            : {},
        )
      }
      return
    }
    if (message.method === 'NodeRuntime.waitingForDisconnect') {
      // The program has finished; disconnect so Node can exit cleanly.
      this.closeRun(session.runId)
      return
    }
    if (typeof message.method === 'string') {
      const params =
        message.params && typeof message.params === 'object'
          ? (message.params as Record<string, unknown>)
          : {}
      handleSocketEvent(session, message.method, params)
    }
  }

  private handleSocketClosed(
    session: DebugSession,
    ws: InspectorSocket,
    event?: { code?: number; reason?: string },
  ): void {
    if (session.ws !== ws) return
    session.ws = null
    session.connected = false
    session.connecting = false
    ws.onopen = null
    ws.onmessage = null
    ws.onerror = null
    ws.onclose = null
    clearPause(session)
    rejectAllPending(session, new CdpClosedError())
    session.breakpoints.clear()
    session.cancelConnect?.(new CdpClosedError())
    session.cancelConnect = null
    if (!session.closing) {
      const code = event?.code
      session.lastError = truncate(
        `与 Node Inspector 的连接已断开（调试进程可能已退出${code ? `，code ${code}` : ''}）。`,
        MAX_ERROR_CHARS,
      )
    }
  }

  private closeSession(session: DebugSession, reason: string): Promise<void> {
    if (session.closePromise) return session.closePromise
    session.closing = true
    const ws = session.ws
    session.ws = null
    session.connected = false
    session.connecting = false
    session.cancelConnect?.(new CdpClosedError())
    session.cancelConnect = null
    clearPause(session)
    rejectAllPending(session, new CdpClosedError())
    session.breakpoints.clear()
    session.closePromise = new Promise<void>((resolve) => {
      let settled = false
      let timer: NodeJS.Timeout | undefined
      const done = (): void => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        resolve()
      }
      if (!ws) {
        done()
        return
      }
      ws.onopen = null
      ws.onmessage = null
      ws.onerror = null
      ws.onclose = () => done()
      timer = setTimeout(done, CLOSE_WAIT_MS)
      timer.unref?.()
      try {
        ws.close(1000, reason.slice(0, 100))
      } catch {
        done()
      }
    })
    return session.closePromise
  }

  /** Close and forget the debugger session for a run (run finished/canceled/timed out). */
  closeRun(runId: string): void {
    const session = this.sessions.get(runId)
    if (!session) return
    this.sessions.delete(runId)
    const promise = this.closeSession(session, 'run_finished')
    this.closing.add(promise)
    void promise.then(
      () => this.closing.delete(promise),
      () => this.closing.delete(promise),
    )
  }

  async shutdown(): Promise<void> {
    for (const runId of [...this.sessions.keys()]) this.closeRun(runId)
    await Promise.allSettled([...this.closing])
  }
}
