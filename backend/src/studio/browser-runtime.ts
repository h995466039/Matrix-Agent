/**
 * Real embedded browser runtime for Matrix Studio.
 *
 * Launches a locally installed headless Edge/Chrome/Chromium with an isolated
 * temporary profile per session and talks to it through the Chrome DevTools
 * Protocol over Node's built-in WebSocket/fetch. No page state, screenshot or
 * Console/Network record in this module is synthesized: everything comes from
 * the live browser.
 */
import { spawn, execFileSync, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { RelayDatabase } from '../db.js'
import { makeId, nowIso } from '../util.js'

export const BROWSER_MAX_URL_LENGTH = 2048
export const BROWSER_MAX_TEXT_LENGTH = 4_000
export const BROWSER_MAX_RECORDS = 500
export const BROWSER_DEFAULT_VIEWPORT = { width: 1280, height: 800 } as const

export type BrowserRuntimeErrorCode =
  | 'VALIDATION_ERROR'
  | 'RESOURCE_NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'INVALID_STATE_TRANSITION'
  | 'ACTION_NOT_AVAILABLE'
  | 'RESOURCE_IN_USE'
  | 'REQUEST_TOO_LARGE'
  | 'INTERNAL_ERROR'

export class BrowserRuntimeError extends Error {
  readonly statusCode: number
  readonly code: BrowserRuntimeErrorCode
  readonly messageEn: string
  readonly details?: Record<string, unknown>

  constructor(
    statusCode: number,
    code: BrowserRuntimeErrorCode,
    message: string,
    messageEn: string,
    details?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'BrowserRuntimeError'
    this.statusCode = statusCode
    this.code = code
    this.messageEn = messageEn
    this.details = details
  }
}

// ---------------------------------------------------------------------------
// URL policy
// ---------------------------------------------------------------------------

/**
 * Only http, https and about:blank are accepted. Local/privileged schemes such
 * as file:, javascript:, data:, filesystem:, chrome:, view-source: and ftp:
 * are rejected before they can reach the browser.
 */
export function normalizeBrowserUrl(raw: string): string {
  const value = typeof raw === 'string' ? raw.trim() : ''
  if (!value) {
    throw new BrowserRuntimeError(400, 'VALIDATION_ERROR', 'URL 不能为空。', 'URL must not be empty.', {
      field: 'url',
    })
  }
  if (value.length > BROWSER_MAX_URL_LENGTH) {
    throw new BrowserRuntimeError(
      400,
      'VALIDATION_ERROR',
      `URL 过长，最多允许 ${BROWSER_MAX_URL_LENGTH} 个字符。`,
      `URL is too long; the maximum is ${BROWSER_MAX_URL_LENGTH} characters.`,
      { field: 'url', maxLength: BROWSER_MAX_URL_LENGTH },
    )
  }
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    throw new BrowserRuntimeError(400, 'VALIDATION_ERROR', 'URL 包含控制字符。', 'URL contains control characters.', {
      field: 'url',
    })
  }
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw new BrowserRuntimeError(400, 'VALIDATION_ERROR', 'URL 格式不合法。', 'URL is not valid.', {
      field: 'url',
    })
  }
  const protocol = parsed.protocol.toLowerCase()
  if (protocol === 'about:') {
    if (parsed.href.toLowerCase() !== 'about:blank') {
      throw new BrowserRuntimeError(
        400,
        'VALIDATION_ERROR',
        'about: 仅允许 about:blank。',
        'Only about:blank is allowed for the about: scheme.',
        { field: 'url', protocol },
      )
    }
    return 'about:blank'
  }
  if (protocol !== 'http:' && protocol !== 'https:') {
    throw new BrowserRuntimeError(
      400,
      'VALIDATION_ERROR',
      `不支持的 URL 协议 ${protocol}；仅允许 http、https 和 about:blank。`,
      `Unsupported URL scheme ${protocol}; only http, https and about:blank are allowed.`,
      { field: 'url', protocol },
    )
  }
  if (parsed.username || parsed.password) {
    throw new BrowserRuntimeError(
      400,
      'VALIDATION_ERROR',
      'URL 不允许内嵌用户名或密码。',
      'URLs with embedded credentials are not allowed.',
      { field: 'url' },
    )
  }
  if (!parsed.hostname) {
    throw new BrowserRuntimeError(400, 'VALIDATION_ERROR', 'URL 缺少主机名。', 'URL is missing a hostname.', {
      field: 'url',
    })
  }
  const normalized = parsed.href
  if (normalized.length > BROWSER_MAX_URL_LENGTH) {
    throw new BrowserRuntimeError(
      400,
      'VALIDATION_ERROR',
      `URL 过长，最多允许 ${BROWSER_MAX_URL_LENGTH} 个字符。`,
      `URL is too long; the maximum is ${BROWSER_MAX_URL_LENGTH} characters.`,
      { field: 'url', maxLength: BROWSER_MAX_URL_LENGTH },
    )
  }
  return normalized
}

function isAllowedRuntimeUrl(value: string): boolean {
  try {
    const protocol = new URL(value).protocol.toLowerCase()
    return protocol === 'http:' || protocol === 'https:' || value.toLowerCase() === 'about:blank'
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// Executable discovery
// ---------------------------------------------------------------------------

export type BrowserExecutableName = 'edge' | 'chrome' | 'chromium' | 'browser'

export interface BrowserExecutable {
  path: string
  name: BrowserExecutableName
  explicit: boolean
}

export type BrowserDiscovery =
  | { available: true; executable: BrowserExecutable }
  | { available: false; reason: 'override-not-found' | 'not-found'; configuredPath?: string }

function isFile(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile()
  } catch {
    return false
  }
}

function inferExecutableName(filePath: string): BrowserExecutableName {
  const base = path.basename(filePath).toLowerCase()
  if (base.includes('msedge') || base.includes('edge')) return 'edge'
  if (base.includes('chrome')) return 'chrome'
  if (base.includes('chromium')) return 'chromium'
  return 'browser'
}

function unquote(value: string): string {
  const trimmed = value.trim()
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

function registryAppPath(exeName: string): string | null {
  if (process.platform !== 'win32') return null
  const keys = [
    `HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exeName}`,
    `HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exeName}`,
  ]
  for (const key of keys) {
    try {
      const output = execFileSync('reg', ['query', key, '/ve'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
        timeout: 1500,
      })
      const match = output.match(/REG_SZ\s+(.+)$/m)
      if (match?.[1]) {
        const candidate = unquote(match[1])
        if (candidate && isFile(candidate)) return candidate
      }
    } catch {
      // Key missing or reg.exe unavailable; continue with other candidates.
    }
  }
  return null
}

function pathCandidates(names: string[], env: NodeJS.ProcessEnv): string[] {
  const rawPath = env.PATH ?? env.Path ?? process.env.PATH ?? process.env.Path ?? ''
  const dirs = rawPath.split(path.delimiter).filter(Boolean)
  const results: string[] = []
  const extensions =
    process.platform === 'win32'
      ? (env.PATHEXT ?? process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM')
          .split(';')
          .filter(Boolean)
          .map((ext) => (ext.startsWith('.') ? ext : `.${ext}`))
      : ['']
  for (const name of names) {
    for (const dir of dirs) {
      results.push(path.join(dir, name))
      if (process.platform === 'win32' && !path.extname(name)) {
        for (const ext of extensions) results.push(path.join(dir, `${name}${ext}`))
      }
    }
  }
  return results
}

function candidatePaths(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): Array<{ path: string; name: BrowserExecutableName }> {
  const out: Array<{ path: string; name: BrowserExecutableName }> = []
  if (platform === 'win32') {
    const pf = env.ProgramFiles ?? process.env.ProgramFiles ?? 'C:\\Program Files'
    const pf86 = env['ProgramFiles(x86)'] ?? process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'
    const local = env.LOCALAPPDATA ?? process.env.LOCALAPPDATA ?? ''
    // Windows priority: installed Edge first, then Chrome, then Chromium.
    out.push(
      { path: path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), name: 'edge' },
      { path: path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), name: 'edge' },
      ...(local ? [{ path: path.join(local, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), name: 'edge' as const }] : []),
    )
    const edgeFromRegistry = registryAppPath('msedge.exe')
    if (edgeFromRegistry) out.push({ path: edgeFromRegistry, name: 'edge' })

    out.push(
      { path: path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'), name: 'chrome' },
      { path: path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'), name: 'chrome' },
      ...(local ? [{ path: path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'), name: 'chrome' as const }] : []),
    )
    const chromeFromRegistry = registryAppPath('chrome.exe')
    if (chromeFromRegistry) out.push({ path: chromeFromRegistry, name: 'chrome' })

    if (local) out.push({ path: path.join(local, 'Chromium', 'Application', 'chrome.exe'), name: 'chromium' })
    return out
  }
  if (platform === 'darwin') {
    const home = env.HOME ?? os.homedir()
    const apps = ['/Applications', path.join(home, 'Applications')]
    for (const root of apps) {
      out.push(
        { path: path.join(root, 'Microsoft Edge.app', 'Contents', 'MacOS', 'Microsoft Edge'), name: 'edge' },
        { path: path.join(root, 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'), name: 'chrome' },
        { path: path.join(root, 'Chromium.app', 'Contents', 'MacOS', 'Chromium'), name: 'chromium' },
      )
    }
    return out
  }
  // Linux / other POSIX.
  const fixed: Array<{ path: string; name: BrowserExecutableName }> = [
    { path: '/usr/bin/microsoft-edge', name: 'edge' },
    { path: '/usr/bin/microsoft-edge-stable', name: 'edge' },
    { path: '/usr/bin/google-chrome', name: 'chrome' },
    { path: '/usr/bin/google-chrome-stable', name: 'chrome' },
    { path: '/usr/bin/chromium', name: 'chromium' },
    { path: '/usr/bin/chromium-browser', name: 'chromium' },
    { path: '/snap/bin/chromium', name: 'chromium' },
  ]
  for (const item of fixed) if (isFile(item.path)) out.push(item)
  for (const candidate of pathCandidates(
    ['microsoft-edge', 'microsoft-edge-stable', 'google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'],
    env,
  )) {
    out.push({ path: candidate, name: inferExecutableName(candidate) })
  }
  return out
}

export function discoverBrowserExecutable(
  options: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform } = {},
): BrowserDiscovery {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const configured = env.MATRIX_BROWSER_EXECUTABLE?.trim()
  if (configured) {
    const executablePath = unquote(configured)
    if (isFile(executablePath)) {
      return {
        available: true,
        executable: {
          path: path.resolve(executablePath),
          name: inferExecutableName(executablePath),
          explicit: true,
        },
      }
    }
    return { available: false, reason: 'override-not-found', configuredPath: executablePath }
  }
  const seen = new Set<string>()
  for (const candidate of candidatePaths(env, platform)) {
    const key = platform === 'win32' ? candidate.path.toLowerCase() : candidate.path
    if (seen.has(key)) continue
    seen.add(key)
    if (isFile(candidate.path)) {
      return {
        available: true,
        executable: { path: path.resolve(candidate.path), name: candidate.name, explicit: false },
      }
    }
  }
  return { available: false, reason: 'not-found' }
}

// ---------------------------------------------------------------------------
// Public data shapes
// ---------------------------------------------------------------------------

export interface BrowserViewport {
  width: number
  height: number
}

export type BrowserSessionState = 'open' | 'closed'

export interface BrowserView {
  browserId: string
  pageRevision: number
  title: string
  url: string
  loading: boolean
  state: BrowserSessionState
  canGoBack: boolean
  canGoForward: boolean
  viewport: BrowserViewport
  error: string | null
  createdAt: string
  updatedAt: string
  closedAt: string | null
}

export type BrowserConsoleLevel = 'debug' | 'log' | 'info' | 'warning' | 'error'

export interface BrowserConsoleRecord {
  seq: number
  kind: 'console'
  pageRevision: number
  level: BrowserConsoleLevel
  text: string
  url: string | null
  lineNumber: number | null
  source: 'console' | 'exception' | 'log'
  timestamp: string
}

export interface BrowserNetworkRecord {
  seq: number
  kind: 'network'
  pageRevision: number
  url: string
  method: string
  resourceType: string | null
  status: number | null
  statusText: string | null
  mimeType: string | null
  durationMs: number | null
  failed: boolean
  errorText: string | null
  redirected: boolean
  timestamp: string
}

export type BrowserRecord = BrowserConsoleRecord | BrowserNetworkRecord

export interface BrowserRecordsQuery {
  after?: number
  kind?: 'all' | 'console' | 'network'
  limit?: number
}

export interface BrowserRecordsResult {
  records: BrowserRecord[]
  nextAfter: number
  latestSeq: number
  dropped: number
}

export type BrowserSessionAction = Exclude<BrowserActionInput, { action: 'close' }>

export type BrowserActionInput =
  | { action: 'navigate'; url: string; pageRevision?: number }
  | { action: 'back'; pageRevision?: number }
  | { action: 'forward'; pageRevision?: number }
  | { action: 'reload'; pageRevision?: number }
  | { action: 'click'; x: number; y: number; button?: 'left' | 'right' | 'middle'; pageRevision?: number }
  | { action: 'dblclick'; x: number; y: number; button?: 'left' | 'right' | 'middle'; pageRevision?: number }
  | { action: 'type'; text: string; pageRevision?: number }
  | { action: 'key'; key: string; pageRevision?: number }
  | { action: 'shortcut'; key: string; pageRevision?: number }
  | { action: 'scroll'; x?: number; y?: number; deltaX?: number; deltaY?: number; pageRevision?: number }
  | { action: 'close'; pageRevision?: number }

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

function capText(value: string, max = BROWSER_MAX_TEXT_LENGTH): string {
  return value.length > max ? `${value.slice(0, max)}…` : value
}

function isoFromTimestamp(timestamp: unknown): string {
  if (typeof timestamp === 'number' && Number.isFinite(timestamp) && timestamp > 0) {
    // Runtime.Timestamp is milliseconds since epoch; Network timestamps are seconds.
    const ms = timestamp > 1e11 ? timestamp : timestamp * 1000
    const date = new Date(ms)
    if (!Number.isNaN(date.getTime())) return date.toISOString()
  }
  return nowIso()
}

function remoteObjectText(raw: unknown): string {
  if (raw === null) return 'null'
  if (typeof raw !== 'object') return String(raw)
  const obj = raw as Record<string, unknown>
  if ('value' in obj) {
    const value = obj.value
    if (typeof value === 'string') return value
    if (value === undefined) return 'undefined'
    if (value === null) return 'null'
    try {
      return typeof value === 'object' ? JSON.stringify(value) : String(value)
    } catch {
      return String(value)
    }
  }
  if (typeof obj.unserializableValue === 'string') return obj.unserializableValue
  if (typeof obj.description === 'string' && obj.description) return obj.description
  if (obj.type === 'undefined') return 'undefined'
  return typeof obj.type === 'string' ? obj.type : ''
}

function processAlive(child: ChildProcess | null): boolean {
  if (!child) return false
  return child.exitCode === null && child.signalCode === null
}

async function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (!processAlive(child)) return true
  return new Promise<boolean>((resolve) => {
    let settled = false
    const finish = (value: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.off('exit', onExit)
      resolve(value)
    }
    const onExit = () => finish(true)
    const timer = setTimeout(() => finish(!processAlive(child)), timeoutMs)
    child.once('exit', onExit)
  })
}

/** Forcefully kills the browser process and every child renderer/GPU process. */
export async function killBrowserProcessTree(child: ChildProcess | null): Promise<void> {
  if (!child || !child.pid || !processAlive(child)) return
  const pid = child.pid
  if (process.platform === 'win32') {
    await new Promise<void>((resolve) => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(finish, 4_000)
      try {
        const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
        })
        killer.once('error', () => {
          try {
            child.kill('SIGKILL')
          } catch {
            // ignore
          }
          finish()
        })
        killer.once('exit', finish)
      } catch {
        try {
          child.kill('SIGKILL')
        } catch {
          // ignore
        }
        finish()
      }
    })
  } else {
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {
      try {
        child.kill('SIGKILL')
      } catch {
        // ignore
      }
    }
  }
  const exited = await waitForExit(child, 4_000)
  if (!exited) {
    try {
      child.kill('SIGKILL')
    } catch {
      // ignore
    }
    await waitForExit(child, 1_500)
  }
}

async function removeProfileDirectory(dir: string | null): Promise<void> {
  if (!dir) return
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      await fs.promises.rm(dir, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 120,
      })
    } catch {
      // Retry below; Windows can hold profile locks for a moment after exit.
    }
    if (!fs.existsSync(dir)) return
    await delay(180)
  }
}

// ---------------------------------------------------------------------------
// Minimal Chrome DevTools Protocol client (Node built-in WebSocket)
// ---------------------------------------------------------------------------

interface CdpPending {
  resolve: (value: any) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
  method: string
}

class CdpClient {
  private readonly pending = new Map<number, CdpPending>()
  private readonly listeners = new Map<string, Set<(params: any) => void>>()
  private readonly closeListeners = new Set<() => void>()
  private nextId = 1
  private closed = false
  private readonly ws: WebSocket

  private constructor(ws: WebSocket) {
    this.ws = ws
  }

  static connect(url: string, timeoutMs = 10_000): Promise<CdpClient> {
    return new Promise<CdpClient>((resolve, reject) => {
      let socket: WebSocket
      try {
        socket = new WebSocket(url)
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)))
        return
      }
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        try {
          socket.close()
        } catch {
          // ignore
        }
        reject(new Error(`连接浏览器 DevTools 超时（${timeoutMs}ms）。`))
      }, timeoutMs)
      const onOpen = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        socket.removeEventListener('error', onError)
        resolve(new CdpClient(socket))
      }
      const onError = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(new Error('无法连接浏览器 DevTools WebSocket。'))
      }
      socket.addEventListener('open', onOpen)
      socket.addEventListener('error', onError)
    })
  }

  attach(): void {
    this.ws.addEventListener('message', (event) => {
      const raw =
        typeof event.data === 'string'
          ? event.data
          : event.data instanceof ArrayBuffer
            ? Buffer.from(event.data).toString('utf8')
            : Buffer.from(event.data as ArrayBufferLike).toString('utf8')
      let message: any
      try {
        message = JSON.parse(raw)
      } catch {
        return
      }
      if (typeof message.id === 'number') {
        const pending = this.pending.get(message.id)
        if (!pending) return
        this.pending.delete(message.id)
        clearTimeout(pending.timer)
        if (message.error) {
          const detail = message.error.message ?? 'unknown CDP error'
          pending.reject(new Error(`CDP ${pending.method} 失败：${detail}`))
        } else {
          pending.resolve(message.result ?? {})
        }
        return
      }
      if (typeof message.method === 'string') {
        const handlers = this.listeners.get(message.method)
        if (handlers) {
          for (const handler of [...handlers]) {
            try {
              handler(message.params ?? {})
            } catch {
              // Handler failures must never take down the CDP reader.
            }
          }
        }
      }
    })
    this.ws.addEventListener('close', () => {
      this.closed = true
      for (const [, pending] of this.pending) {
        clearTimeout(pending.timer)
        pending.reject(new Error(`CDP 连接已关闭（${pending.method}）。`))
      }
      this.pending.clear()
      for (const listener of [...this.closeListeners]) {
        try {
          listener()
        } catch {
          // ignore
        }
      }
    })
    this.ws.addEventListener('error', () => {
      // The close event that follows performs the cleanup.
    })
  }

  send<T = any>(method: string, params: Record<string, unknown> = {}, timeoutMs = 10_000): Promise<T> {
    if (this.closed || this.ws.readyState !== 1) {
      return Promise.reject(new Error(`CDP 连接不可用（${method}）。`))
    }
    const id = this.nextId
    this.nextId += 1
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP ${method} 超时（${timeoutMs}ms）。`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer, method })
      try {
        this.ws.send(JSON.stringify({ id, method, params }))
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  on(method: string, handler: (params: any) => void): () => void {
    let set = this.listeners.get(method)
    if (!set) {
      set = new Set()
      this.listeners.set(method, set)
    }
    set.add(handler)
    return () => {
      set?.delete(handler)
    }
  }

  onClose(handler: () => void): void {
    this.closeListeners.add(handler)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    try {
      this.ws.close()
    } catch {
      // ignore
    }
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer)
      pending.reject(new Error(`CDP 连接已关闭（${pending.method}）。`))
    }
    this.pending.clear()
  }
}

// ---------------------------------------------------------------------------
// Keyboard shortcuts
// ---------------------------------------------------------------------------

interface KeyDefinition {
  key: string
  code: string
  vk: number
  text?: string
}

const NAMED_KEYS: Record<string, KeyDefinition> = {
  enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  return: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  tab: { key: 'Tab', code: 'Tab', vk: 9 },
  escape: { key: 'Escape', code: 'Escape', vk: 27 },
  esc: { key: 'Escape', code: 'Escape', vk: 27 },
  backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  delete: { key: 'Delete', code: 'Delete', vk: 46 },
  insert: { key: 'Insert', code: 'Insert', vk: 45 },
  space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
  spacebar: { key: ' ', code: 'Space', vk: 32, text: ' ' },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  up: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  down: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  left: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  right: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  home: { key: 'Home', code: 'Home', vk: 36 },
  end: { key: 'End', code: 'End', vk: 35 },
  pageup: { key: 'PageUp', code: 'PageUp', vk: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', vk: 34 },
}

for (let index = 1; index <= 12; index += 1) {
  NAMED_KEYS[`f${index}`] = { key: `F${index}`, code: `F${index}`, vk: 111 + index }
}

const SHIFTED_SYMBOLS: Record<string, string> = {
  '1': '!',
  '2': '@',
  '3': '#',
  '4': '$',
  '5': '%',
  '6': '^',
  '7': '&',
  '8': '*',
  '9': '(',
  '0': ')',
  '-': '_',
  '=': '+',
  '[': '{',
  ']': '}',
  '\\': '|',
  ';': ':',
  "'": '"',
  ',': '<',
  '.': '>',
  '/': '?',
  '`': '~',
}

const MODIFIER_BITS = { alt: 1, ctrl: 2, meta: 4, shift: 8 } as const

const MODIFIER_ALIASES: Record<string, keyof typeof MODIFIER_BITS> = {
  alt: 'alt',
  option: 'alt',
  control: 'ctrl',
  ctrl: 'ctrl',
  meta: 'meta',
  cmd: 'meta',
  command: 'meta',
  super: 'meta',
  win: 'meta',
  shift: 'shift',
}

interface ParsedShortcut {
  key: string
  code: string
  vk: number
  text?: string
  modifiers: number
}

export function parseKeyboardShortcut(expression: string): ParsedShortcut {
  const raw = typeof expression === 'string' ? expression.trim() : ''
  if (!raw) {
    throw new BrowserRuntimeError(400, 'VALIDATION_ERROR', '快捷键不能为空。', 'Shortcut must not be empty.', {
      field: 'key',
    })
  }
  if (raw.length > 100) {
    throw new BrowserRuntimeError(400, 'VALIDATION_ERROR', '快捷键过长。', 'Shortcut is too long.', {
      field: 'key',
    })
  }
  let modifiers = 0
  let keyToken = raw
  if (raw.length > 1) {
    const parts = raw.split('+')
    if (parts.some((part) => part.length === 0)) {
      // Allow a trailing literal "+" (e.g. "Ctrl++") by trimming the last empty part once.
      if (raw.endsWith('++') && parts.length >= 2) {
        parts.pop()
        parts[parts.length - 1] = '+'
      } else {
        throw new BrowserRuntimeError(
          400,
          'VALIDATION_ERROR',
          `无法解析快捷键 ${raw}。`,
          `Unable to parse shortcut ${raw}.`,
          { field: 'key', value: raw },
        )
      }
    }
    if (parts.length > 1) {
      const last = parts[parts.length - 1] ?? ''
      keyToken = last
      for (const token of parts.slice(0, -1)) {
        const mod = MODIFIER_ALIASES[token.toLowerCase()]
        if (!mod) {
          throw new BrowserRuntimeError(
            400,
            'VALIDATION_ERROR',
            `不支持的修饰键 ${token}。`,
            `Unsupported modifier key ${token}.`,
            { field: 'key', value: raw },
          )
        }
        modifiers |= MODIFIER_BITS[mod]
      }
      if (modifiers === 0) {
        throw new BrowserRuntimeError(
          400,
          'VALIDATION_ERROR',
          `无法解析快捷键 ${raw}。`,
          `Unable to parse shortcut ${raw}.`,
          { field: 'key', value: raw },
        )
      }
    }
  }
  const lower = keyToken.toLowerCase()
  const named = NAMED_KEYS[lower]
  const ctrlLike = (modifiers & (MODIFIER_BITS.ctrl | MODIFIER_BITS.meta | MODIFIER_BITS.alt)) !== 0
  if (named) {
    const def: ParsedShortcut = {
      key: named.key,
      code: named.code,
      vk: named.vk,
      modifiers,
    }
    if (named.text !== undefined && !ctrlLike) def.text = named.text
    return def
  }
  if ([...keyToken].length === 1) {
    const shift = (modifiers & MODIFIER_BITS.shift) !== 0
    let char = keyToken
    let code = ''
    let vk = 0
    if (/[a-z]/i.test(char)) {
      const upper = char.toUpperCase()
      code = `Key${upper}`
      vk = upper.charCodeAt(0)
      char = shift ? upper : char.toLowerCase()
    } else if (/[0-9]/.test(char)) {
      code = `Digit${char}`
      vk = char.charCodeAt(0)
      if (shift) {
        const shiftedDigit = SHIFTED_SYMBOLS[char]
        if (typeof shiftedDigit === 'string') char = shiftedDigit
      }
    } else {
      const shifted = shift ? SHIFTED_SYMBOLS[char] : undefined
      if (typeof shifted === 'string') char = shifted
    }
    const def: ParsedShortcut = { key: char, code, vk, modifiers }
    if (!ctrlLike) def.text = char
    return def
  }
  throw new BrowserRuntimeError(
    400,
    'VALIDATION_ERROR',
    `不支持的按键 ${raw}。`,
    `Unsupported key ${raw}.`,
    { field: 'key', value: raw },
  )
}

// ---------------------------------------------------------------------------
// Browser session
// ---------------------------------------------------------------------------

export interface BrowserSessionOptions {
  id: string
  conversationId: string
  executable: BrowserExecutable
  profileRoot: string
  viewport?: BrowserViewport
  launchTimeoutMs?: number
  actionTimeoutMs?: number
  loadWaitTimeoutMs?: number
  onUpdate?: (session: BrowserSession) => void
  onUnexpectedClose?: (session: BrowserSession) => void
}

interface PendingNetwork {
  record: BrowserNetworkRecord
  startedAt: number
}

export interface BrowserSessionSnapshot {
  view: BrowserView
  records: BrowserRecord[]
  nextSeq: number
  droppedRecords: number
}

const CLICK_BUTTONS: Record<'left' | 'right' | 'middle', number> = { left: 1, right: 2, middle: 4 }

export class BrowserSession {
  readonly id: string
  readonly conversationId: string
  readonly executable: BrowserExecutable
  readonly viewport: BrowserViewport
  readonly createdAt: string
  readonly profileDir: string | null = null
  readonly profileRoot: string

  private readonly launchTimeoutMs: number
  private readonly actionTimeoutMs: number
  private readonly loadWaitTimeoutMs: number
  private readonly onUpdate?: (session: BrowserSession) => void
  private readonly onUnexpectedClose?: (session: BrowserSession) => void

  private profileDirectory: string | null = null
  private child: ChildProcess | null = null
  private cdp: CdpClient | null = null
  private browserWsUrl: string | null = null
  private state: BrowserSessionState = 'closed'
  private url = 'about:blank'
  private title = ''
  private loading = false
  private pageRevision = 1
  private canGoBack = false
  private canGoForward = false
  private error: string | null = null
  private updatedAt: string
  private closedAt: string | null = null
  private mainFrameId: string | null = null
  private loadStartedCounter = 0
  private closing = false
  private closePromise: Promise<void> | null = null
  private actionQueue: Promise<void> = Promise.resolve()

  private logRecords: BrowserRecord[] = []
  private nextSeq = 1
  private droppedRecords = 0
  private pendingNetwork = new Map<string, PendingNetwork>()

  constructor(options: BrowserSessionOptions) {
    this.id = options.id
    this.conversationId = options.conversationId
    this.executable = options.executable
    this.profileRoot = options.profileRoot
    this.viewport = options.viewport ?? { ...BROWSER_DEFAULT_VIEWPORT }
    this.launchTimeoutMs = options.launchTimeoutMs ?? 15_000
    this.actionTimeoutMs = options.actionTimeoutMs ?? 10_000
    this.loadWaitTimeoutMs = options.loadWaitTimeoutMs ?? 12_000
    this.onUpdate = options.onUpdate
    this.onUnexpectedClose = options.onUnexpectedClose
    this.createdAt = nowIso()
    this.updatedAt = this.createdAt
  }

  get isOpen(): boolean {
    return this.state === 'open' && !this.closing
  }

  get isClosed(): boolean {
    return this.state === 'closed'
  }

  /** Started browser process id (exposed for cleanup diagnostics/tests). */
  get pid(): number | null {
    return this.child?.pid ?? null
  }

  get activeProfileDirectory(): string | null {
    return this.profileDirectory
  }

  get debugPort(): number | null {
    if (!this.browserWsUrl) return null
    try {
      const parsed = new URL(this.browserWsUrl)
      return parsed.port ? Number(parsed.port) : null
    } catch {
      return null
    }
  }

  // ----- launch ------------------------------------------------------------

  async start(): Promise<void> {
    if (this.state === 'open') return
    let directory: string | null = null
    try {
      await fs.promises.mkdir(this.profileRoot, { recursive: true })
      directory = await fs.promises.mkdtemp(path.join(this.profileRoot, 'matrix-browser-'))
      this.profileDirectory = directory
      await this.launch()
      this.state = 'open'
      this.error = null
      this.updatedAt = nowIso()
      this.notifyUpdate()
    } catch (error) {
      await this.disposeResources()
      this.closing = true
      this.state = 'closed'
      this.closedAt = nowIso()
      if (error instanceof BrowserRuntimeError) throw error
      throw new BrowserRuntimeError(
        500,
        'INTERNAL_ERROR',
        `浏览器启动失败：${error instanceof Error ? error.message : String(error)}`,
        `Browser launch failed: ${error instanceof Error ? error.message : String(error)}`,
        { stage: 'launch', executable: this.executable.name },
      )
    }
  }

  private buildArgs(userDataDir: string): string[] {
    const args = [
      '--headless=new',
      '--disable-gpu',
      '--hide-scrollbars',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--disable-extensions',
      '--disable-default-apps',
      '--disable-notifications',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-features=Translate,MediaRouter,OptimizationHints,msEdgeTranslate',
      '--metrics-recording-only',
      '--mute-audio',
      '--password-store=basic',
      '--use-mock-keychain',
      `--window-size=${this.viewport.width},${this.viewport.height}`,
      `--user-data-dir=${userDataDir}`,
      // Port 0 asks Chromium for a random free DevTools port. The actual URL
      // is printed on stderr and parsed before any connection is made.
      '--remote-debugging-port=0',
      '--remote-allow-origins=*',
      'about:blank',
    ]
    if (process.platform === 'linux') args.unshift('--disable-dev-shm-usage')
    return args
  }

  private async launch(): Promise<void> {
    if (!this.profileDirectory) throw new Error('缺少隔离 profile 目录。')
    const args = this.buildArgs(this.profileDirectory)
    // The initial about:blank tab is prepared by buildArgs; the requested URL
    // is validated and applied through CDP after domain enablement so early
    // console/network events are captured.
    const child = spawn(this.executable.path, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
      env: { ...process.env },
    })
    this.child = child
    child.stdout?.resume()

    const browserWsUrl = await new Promise<string>((resolve, reject) => {
      let settled = false
      let stderr = ''
      let stdout = ''
      const finish = (error: Error | null, value?: string) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        child.stderr?.off('data', onStderr)
        child.stdout?.off('data', onStdout)
        child.off('error', onError)
        child.off('exit', onExit)
        if (error) reject(error)
        else resolve(value ?? '')
      }
      const scan = () => {
        const combined = `${stderr}\n${stdout}`
        const match = combined.match(/DevTools listening on (ws:\/\/[^\s]+)/)
        if (match?.[1]) finish(null, match[1])
      }
      const onStderr = (chunk: Buffer) => {
        stderr = `${stderr}${chunk.toString('utf8')}`.slice(-16_000)
        scan()
      }
      const onStdout = (chunk: Buffer) => {
        stdout = `${stdout}${chunk.toString('utf8')}`.slice(-8_000)
        scan()
      }
      const onError = (error: Error) => {
        finish(new Error(`无法启动浏览器进程 ${this.executable.path}：${error.message}`))
      }
      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        const tail = stderr.trim().split(/\r?\n/).slice(-3).join(' | ')
        finish(
          new Error(
            `浏览器进程在 DevTools 就绪前退出（code=${code ?? 'null'}, signal=${signal ?? 'null'}）。${tail ? `输出：${capText(tail, 600)}` : ''}`,
          ),
        )
      }
      const timer = setTimeout(() => {
        finish(new Error(`浏览器启动超时（${this.launchTimeoutMs}ms）。`))
      }, this.launchTimeoutMs)
      child.stderr?.on('data', onStderr)
      if (child.stdout) child.stdout.on('data', onStdout)
      child.once('error', onError)
      child.once('exit', onExit)
    })
    this.browserWsUrl = browserWsUrl

    const endpoint = new URL(browserWsUrl)
    const debugPort = Number(endpoint.port)
    if (!Number.isFinite(debugPort) || debugPort <= 0) {
      throw new Error('浏览器 DevTools 地址缺少端口。')
    }
    const httpBase = `http://127.0.0.1:${debugPort}`
    const target = await this.findPageTarget(httpBase, debugPort)
    const cdp = await CdpClient.connect(target, 10_000)
    cdp.attach()
    this.cdp = cdp
    this.registerEventHandlers(cdp)

    await cdp.send('Page.enable', {}, this.actionTimeoutMs)
    await cdp.send('Runtime.enable', {}, this.actionTimeoutMs)
    await cdp.send('Log.enable', {}, this.actionTimeoutMs)
    await cdp.send('Network.enable', {}, this.actionTimeoutMs)
    await cdp.send(
      'Emulation.setDeviceMetricsOverride',
      {
        width: this.viewport.width,
        height: this.viewport.height,
        deviceScaleFactor: 1,
        mobile: false,
      },
      this.actionTimeoutMs,
    )
    try {
      await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }, 2_000)
    } catch {
      // Older Chromium builds may not support focus emulation; inputs still work.
    }
    const frameTree = await cdp.send<{ frameTree?: { frame?: { id?: string; url?: string } } }>(
      'Page.getFrameTree',
      {},
      this.actionTimeoutMs,
    )
    this.mainFrameId = frameTree.frameTree?.frame?.id ?? null
    this.url = 'about:blank'
    this.title = ''
    this.loading = false
    this.loadStartedCounter = 0
    this.notifyUpdate()
  }

  private async findPageTarget(httpBase: string, port: number): Promise<string> {
    const deadline = Date.now() + 6_000
    while (Date.now() < deadline) {
      try {
        const response = await fetch(`${httpBase}/json/list`, { signal: AbortSignal.timeout(1_500) })
        if (response.ok) {
          const list = (await response.json()) as Array<{ type?: string; url?: string; webSocketDebuggerUrl?: string }>
          const page = list.find((entry) => entry.type === 'page' && typeof entry.webSocketDebuggerUrl === 'string')
          if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl
        }
      } catch {
        // Browser HTTP endpoint may not be ready for a few milliseconds.
      }
      await delay(80)
    }
    throw new Error(`浏览器 DevTools 页面目标未就绪（端口 ${port}）。`)
  }

  // ----- CDP event handlers ------------------------------------------------

  private registerEventHandlers(cdp: CdpClient): void {
    cdp.onClose(() => {
      if (this.closing || this.closePromise) return
      void this.close('浏览器连接意外断开。').then(() => {
        this.onUnexpectedClose?.(this)
      })
    })
    cdp.on('Runtime.consoleAPICalled', (params: any) => this.handleConsoleApi(params))
    cdp.on('Runtime.exceptionThrown', (params: any) => this.handleException(params))
    cdp.on('Log.entryAdded', (params: any) => this.handleLogEntry(params))
    cdp.on('Network.requestWillBeSent', (params: any) => this.handleRequestWillBeSent(params))
    cdp.on('Network.responseReceived', (params: any) => this.handleResponseReceived(params))
    cdp.on('Network.loadingFinished', (params: any) => this.handleLoadingFinished(params))
    cdp.on('Network.loadingFailed', (params: any) => this.handleLoadingFailed(params))
    cdp.on('Page.frameStartedLoading', (params: any) => {
      if (params?.frameId && this.mainFrameId && params.frameId === this.mainFrameId) {
        this.loadStartedCounter += 1
        this.loading = true
        this.touch()
      }
    })
    cdp.on('Page.frameStoppedLoading', (params: any) => {
      if (params?.frameId && this.mainFrameId && params.frameId === this.mainFrameId) {
        if (this.loading) {
          this.loading = false
          this.touch()
        }
      }
    })
    cdp.on('Page.loadEventFired', () => {
      if (this.loading) {
        this.loading = false
        this.touch()
      }
    })
    cdp.on('Page.frameNavigated', (params: any) => {
      const frame = params?.frame
      if (!frame || frame.parentId) return
      if (typeof frame.url === 'string' && isAllowedRuntimeUrl(frame.url)) {
        this.url = frame.url
        this.touch()
      }
    })
    cdp.on('Page.navigatedWithinDocument', (params: any) => {
      if (params?.frameId !== this.mainFrameId) return
      if (typeof params.url === 'string' && isAllowedRuntimeUrl(params.url)) this.url = params.url
      if (this.loading) this.loading = false
      this.touch()
    })
    cdp.on('Inspector.targetCrashed', () => {
      if (this.closing || this.closePromise) return
      void this.close('页面进程已崩溃。').then(() => {
        this.onUnexpectedClose?.(this)
      })
    })
  }

  private touch(): void {
    this.updatedAt = nowIso()
    this.notifyUpdate()
  }

  private notifyUpdate(): void {
    try {
      this.onUpdate?.(this)
    } catch {
      // Persistence/observer failures must not affect the live browser.
    }
  }

  private pushRecord(record: BrowserRecord): BrowserRecord {
    this.logRecords.push(record)
    if (this.logRecords.length > BROWSER_MAX_RECORDS) {
      const removed = this.logRecords.splice(0, this.logRecords.length - BROWSER_MAX_RECORDS)
      this.droppedRecords += removed.length
    }
    this.touch()
    return record
  }

  private handleConsoleApi(params: any): void {
    const type = typeof params?.type === 'string' ? params.type : 'log'
    const levelMap: Record<string, BrowserConsoleLevel> = {
      log: 'log',
      debug: 'debug',
      info: 'info',
      warning: 'warning',
      warn: 'warning',
      error: 'error',
      assert: 'error',
      trace: 'debug',
      dir: 'log',
      dirxml: 'log',
      table: 'log',
      clear: 'log',
      count: 'log',
      timeEnd: 'log',
      group: 'log',
      groupCollapsed: 'log',
      groupEnd: 'log',
    }
    const args: unknown[] = Array.isArray(params?.args) ? params.args : []
    const text = capText(args.map((arg) => remoteObjectText(arg)).join(' '))
    const frame = params?.stackTrace?.callFrames?.[0]
    const record: BrowserConsoleRecord = {
      seq: this.nextSeq++,
      kind: 'console',
      pageRevision: this.pageRevision,
      level: levelMap[type] ?? 'log',
      text,
      url: typeof frame?.url === 'string' ? capText(frame.url, BROWSER_MAX_URL_LENGTH) : null,
      lineNumber: typeof frame?.lineNumber === 'number' ? frame.lineNumber + 1 : null,
      source: 'console',
      timestamp: isoFromTimestamp(params?.timestamp),
    }
    this.pushRecord(record)
  }

  private handleException(params: any): void {
    const details = params?.exceptionDetails ?? {}
    const exception = details.exception ?? {}
    const text = capText(
      remoteObjectText(exception) || String(details.text ?? 'Uncaught exception'),
    )
    const record: BrowserConsoleRecord = {
      seq: this.nextSeq++,
      kind: 'console',
      pageRevision: this.pageRevision,
      level: 'error',
      text,
      url: typeof details.url === 'string' ? capText(details.url, BROWSER_MAX_URL_LENGTH) : null,
      lineNumber: typeof details.lineNumber === 'number' ? details.lineNumber + 1 : null,
      source: 'exception',
      timestamp: isoFromTimestamp(params?.timestamp ?? details.timestamp),
    }
    this.pushRecord(record)
  }

  private handleLogEntry(params: any): void {
    const entry = params?.entry ?? {}
    const levelMap: Record<string, BrowserConsoleLevel> = {
      verbose: 'debug',
      info: 'info',
      warning: 'warning',
      error: 'error',
    }
    const level = levelMap[String(entry.level ?? 'info')] ?? 'info'
    const record: BrowserConsoleRecord = {
      seq: this.nextSeq++,
      kind: 'console',
      pageRevision: this.pageRevision,
      level,
      text: capText(String(entry.text ?? '')),
      url: typeof entry.url === 'string' ? capText(entry.url, BROWSER_MAX_URL_LENGTH) : null,
      lineNumber: typeof entry.lineNumber === 'number' ? entry.lineNumber + 1 : null,
      source: 'log',
      timestamp: isoFromTimestamp(entry.timestamp),
    }
    this.pushRecord(record)
  }

  private handleRequestWillBeSent(params: any): void {
    const request = params?.request
    const requestId = typeof params?.requestId === 'string' ? params.requestId : ''
    if (!request || !requestId || typeof request.url !== 'string') return
    const startedAt = typeof params.timestamp === 'number' ? params.timestamp : Date.now() / 1000
    const existing = this.pendingNetwork.get(requestId)
    if (existing) {
      const redirect = params.redirectResponse
      if (redirect && typeof redirect === 'object') {
        if (typeof redirect.status === 'number') existing.record.status = redirect.status
        if (typeof redirect.statusText === 'string') existing.record.statusText = redirect.statusText
        if (typeof redirect.mimeType === 'string') existing.record.mimeType = redirect.mimeType
        existing.record.redirected = true
        existing.record.durationMs = Math.max(0, Math.round((startedAt - existing.startedAt) * 1000))
      } else {
        existing.record.durationMs = Math.max(0, Math.round((startedAt - existing.startedAt) * 1000))
      }
    }
    const record: BrowserNetworkRecord = {
      seq: this.nextSeq++,
      kind: 'network',
      pageRevision: this.pageRevision,
      url: capText(String(request.url), BROWSER_MAX_URL_LENGTH),
      method: typeof request.method === 'string' ? request.method : 'GET',
      resourceType: typeof params.type === 'string' ? params.type : null,
      status: null,
      statusText: null,
      mimeType: null,
      durationMs: null,
      failed: false,
      errorText: null,
      redirected: false,
      timestamp: isoFromTimestamp(typeof params.wallTime === 'number' ? params.wallTime : startedAt),
    }
    this.pendingNetwork.set(requestId, { record, startedAt })
    this.pushRecord(record)
  }

  private handleResponseReceived(params: any): void {
    const pending = this.pendingNetwork.get(String(params?.requestId ?? ''))
    const response = params?.response
    if (!pending || !response) return
    if (typeof response.status === 'number') pending.record.status = response.status
    if (typeof response.statusText === 'string') pending.record.statusText = response.statusText
    if (typeof response.mimeType === 'string') pending.record.mimeType = response.mimeType
    if (typeof params?.type === 'string') pending.record.resourceType = params.type
    this.touch()
  }

  private handleLoadingFinished(params: any): void {
    const requestId = String(params?.requestId ?? '')
    const pending = this.pendingNetwork.get(requestId)
    if (!pending) return
    const finishedAt = typeof params?.timestamp === 'number' ? params.timestamp : Date.now() / 1000
    pending.record.durationMs = Math.max(0, Math.round((finishedAt - pending.startedAt) * 1000))
    this.pendingNetwork.delete(requestId)
    this.touch()
  }

  private handleLoadingFailed(params: any): void {
    const requestId = String(params?.requestId ?? '')
    const pending = this.pendingNetwork.get(requestId)
    if (!pending) return
    const finishedAt = typeof params?.timestamp === 'number' ? params.timestamp : Date.now() / 1000
    pending.record.failed = true
    pending.record.errorText = capText(String(params?.errorText ?? '网络请求失败'), 500)
    pending.record.durationMs = Math.max(0, Math.round((finishedAt - pending.startedAt) * 1000))
    this.pendingNetwork.delete(requestId)
    this.touch()
  }

  // ----- views & metadata --------------------------------------------------

  publicView(): BrowserView {
    return {
      browserId: this.id,
      pageRevision: this.pageRevision,
      title: this.title,
      url: this.url,
      loading: this.loading,
      state: this.state,
      canGoBack: this.canGoBack,
      canGoForward: this.canGoForward,
      viewport: { ...this.viewport },
      error: this.error,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      closedAt: this.closedAt,
    }
  }

  snapshot(): BrowserSessionSnapshot {
    return {
      view: this.publicView(),
      records: this.logRecords.map((record) => ({ ...record })),
      nextSeq: this.nextSeq,
      droppedRecords: this.droppedRecords,
    }
  }

  private async refreshMetadata(): Promise<void> {
    const cdp = this.cdp
    if (!cdp || this.closing || this.state !== 'open') return
    try {
      const evaluation = await cdp.send<{
        result?: { value?: { url?: unknown; title?: unknown } | string }
      }>(
        'Runtime.evaluate',
        {
          expression: '({ url: location.href, title: document.title })',
          returnByValue: true,
        },
        2_500,
      )
      let value = evaluation.result?.value
      if (typeof value === 'string') {
        try {
          value = JSON.parse(value) as { url?: unknown; title?: unknown }
        } catch {
          value = undefined
        }
      }
      if (value && typeof value === 'object') {
        const rawUrl = typeof value.url === 'string' ? value.url : null
        const rawTitle = typeof value.title === 'string' ? value.title : null
        if (rawUrl !== null && isAllowedRuntimeUrl(rawUrl)) {
          this.url = rawUrl
          if (rawTitle !== null) this.title = capText(rawTitle, 500)
        } else if (rawUrl !== null) {
          // Defense in depth: if a page managed to reach a disallowed scheme
          // (file:, chrome:, view-source:, ...) reset to about:blank and keep
          // the session inside the http/https/about:blank policy.
          this.url = 'about:blank'
          this.title = ''
          this.loading = false
          this.error = '已阻止不受支持的页面协议，仅允许 http、https 与 about:blank。'
          try {
            await cdp.send('Page.navigate', { url: 'about:blank' }, 2_000)
          } catch {
            // ignore reset failure
          }
        } else if (rawTitle !== null) {
          this.title = capText(rawTitle, 500)
        }
      }
    } catch {
      // A context can disappear during navigation; the next refresh will catch up.
    }
    try {
      const history = await cdp.send<{ currentIndex?: number; entries?: unknown[] }>(
        'Page.getNavigationHistory',
        {},
        2_500,
      )
      const index = typeof history.currentIndex === 'number' ? history.currentIndex : 0
      const count = Array.isArray(history.entries) ? history.entries.length : 0
      this.canGoBack = index > 0
      this.canGoForward = index >= 0 && index < count - 1
    } catch {
      // Keep previous history affordances if the history call fails transiently.
    }
  }

  async view(refresh = true): Promise<BrowserView> {
    if (refresh && this.isOpen) await this.refreshMetadata()
    return this.publicView()
  }

  getRecords(query: BrowserRecordsQuery = {}): BrowserRecordsResult {
    const after = typeof query.after === 'number' && Number.isFinite(query.after) ? Math.max(0, Math.trunc(query.after)) : 0
    const kind = query.kind ?? 'all'
    const limit =
      typeof query.limit === 'number' && Number.isFinite(query.limit)
        ? Math.min(BROWSER_MAX_RECORDS, Math.max(1, Math.trunc(query.limit)))
        : BROWSER_MAX_RECORDS
    const filtered = this.logRecords.filter(
      (record) => record.seq > after && (kind === 'all' || record.kind === kind),
    )
    const page = filtered.slice(0, limit)
    return {
      records: page.map((record) => ({ ...record })),
      nextAfter: page.length > 0 ? page[page.length - 1]!.seq : after,
      latestSeq: this.nextSeq - 1,
      dropped: this.droppedRecords,
    }
  }

  // ----- actions -----------------------------------------------------------

  async act(input: BrowserSessionAction): Promise<BrowserView> {
    const run = this.actionQueue.then(
      () => this.runAction(input),
      () => this.runAction(input),
    )
    this.actionQueue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  private ensureOpen(): void {
    if (!this.isOpen) {
      throw new BrowserRuntimeError(
        409,
        'INVALID_STATE_TRANSITION',
        '浏览器已关闭，不能继续操作。',
        'The browser is closed and cannot perform this action.',
        { browserId: this.id },
      )
    }
    if (!this.cdp) {
      throw new BrowserRuntimeError(
        503,
        'ACTION_NOT_AVAILABLE',
        '浏览器连接尚未就绪。',
        'The browser connection is not ready.',
        { browserId: this.id },
      )
    }
  }

  private checkRevision(pageRevision: number | undefined): void {
    if (pageRevision === undefined) return
    if (!Number.isInteger(pageRevision) || pageRevision !== this.pageRevision) {
      throw new BrowserRuntimeError(
        409,
        'VERSION_CONFLICT',
        '浏览器页面修订已过期，请刷新后重试。',
        'The browser page revision is stale; refresh and try again.',
        {
          browserId: this.id,
          expectedPageRevision: pageRevision,
          currentPageRevision: this.pageRevision,
        },
      )
    }
  }

  private wrapCdpError(error: unknown, stage: string): BrowserRuntimeError {
    if (error instanceof BrowserRuntimeError) return error
    const message = error instanceof Error ? error.message : String(error)
    const timedOut = /超时|timed out|timeout/i.test(message)
    return new BrowserRuntimeError(
      timedOut ? 504 : 502,
      'INTERNAL_ERROR',
      `浏览器${stage}失败：${capText(message, 600)}`,
      `Browser ${stage} failed: ${capText(message, 600)}`,
      { browserId: this.id, stage },
    )
  }

  private async runAction(input: BrowserSessionAction): Promise<BrowserView> {
    this.ensureOpen()
    this.checkRevision(input.pageRevision)
    const cdp = this.cdp
    if (!cdp) this.ensureOpen()
    const client = this.cdp as CdpClient
    try {
      switch (input.action) {
        case 'navigate': {
          const url = normalizeBrowserUrl(input.url)
          const startCounter = this.loadStartedCounter
          this.pageRevision += 1
          this.error = null
          this.touch()
          const result = await client.send<{ errorText?: string }>(
            'Page.navigate',
            { url },
            this.actionTimeoutMs,
          )
          if (typeof result.errorText === 'string' && result.errorText.length > 0) {
            // Chromium commits an internal error page on failed navigations.
            // Reset to about:blank so the session never reports an internal URL.
            this.loading = false
            try {
              await client.send('Page.navigate', { url: 'about:blank' }, this.actionTimeoutMs)
            } catch {
              // ignore reset failure
            }
            this.url = 'about:blank'
            this.title = ''
            await this.refreshMetadata()
            this.touch()
            throw new BrowserRuntimeError(
              502,
              'INTERNAL_ERROR',
              `页面导航失败：${result.errorText}`,
              `Page navigation failed: ${result.errorText}`,
              { browserId: this.id, stage: 'navigate', navError: result.errorText },
            )
          }
          await this.waitForLoadCycle(startCounter)
          await this.refreshMetadata()
          this.touch()
          break
        }
        case 'back':
        case 'forward': {
          const history = await client.send<{
            currentIndex?: number
            entries?: Array<{ id?: number; url?: string }>
          }>('Page.getNavigationHistory', {}, this.actionTimeoutMs)
          const index = typeof history.currentIndex === 'number' ? history.currentIndex : 0
          const entries = Array.isArray(history.entries) ? history.entries : []
          if (input.action === 'back' && index <= 0) {
            throw new BrowserRuntimeError(
              409,
              'INVALID_STATE_TRANSITION',
              '没有可后退的历史记录。',
              'There is no history entry to go back to.',
              { browserId: this.id },
            )
          }
          if (input.action === 'forward' && index >= entries.length - 1) {
            throw new BrowserRuntimeError(
              409,
              'INVALID_STATE_TRANSITION',
              '没有可前进的历史记录。',
              'There is no history entry to go forward to.',
              { browserId: this.id },
            )
          }
          const startCounter = this.loadStartedCounter
          this.pageRevision += 1
          this.error = null
          this.touch()
          await client.send(
            'Runtime.evaluate',
            {
              expression: input.action === 'back' ? 'history.back()' : 'history.forward()',
              userGesture: true,
            },
            this.actionTimeoutMs,
          )
          await this.waitForLoadCycle(startCounter)
          await this.refreshMetadata()
          this.touch()
          break
        }
        case 'reload': {
          const startCounter = this.loadStartedCounter
          this.pageRevision += 1
          this.error = null
          this.touch()
          await client.send('Page.reload', {}, this.actionTimeoutMs)
          await this.waitForLoadCycle(startCounter)
          await this.refreshMetadata()
          this.touch()
          break
        }
        case 'click':
        case 'dblclick': {
          this.validatePoint(input.x, input.y)
          const button = input.button ?? 'left'
          const mask = CLICK_BUTTONS[button]
          this.pageRevision += 1
          this.error = null
          await client.send('Input.dispatchMouseEvent', {
            type: 'mouseMoved',
            x: input.x,
            y: input.y,
            button: 'none',
            buttons: 0,
          })
          const counts = input.action === 'dblclick' ? [1, 2] : [1]
          for (const count of counts) {
            await client.send('Input.dispatchMouseEvent', {
              type: 'mousePressed',
              x: input.x,
              y: input.y,
              button,
              buttons: mask,
              clickCount: count,
            })
            await client.send('Input.dispatchMouseEvent', {
              type: 'mouseReleased',
              x: input.x,
              y: input.y,
              button,
              buttons: 0,
              clickCount: count,
            })
          }
          await delay(60)
          await this.refreshMetadata()
          this.touch()
          break
        }
        case 'type': {
          const text = typeof input.text === 'string' ? input.text : ''
          if (!text) {
            throw new BrowserRuntimeError(400, 'VALIDATION_ERROR', '输入文本不能为空。', 'Text must not be empty.', {
              field: 'text',
            })
          }
          if (text.length > BROWSER_MAX_TEXT_LENGTH) {
            throw new BrowserRuntimeError(
              413,
              'REQUEST_TOO_LARGE',
              `输入文本过长，最多允许 ${BROWSER_MAX_TEXT_LENGTH} 个字符。`,
              `Text is too long; the maximum is ${BROWSER_MAX_TEXT_LENGTH} characters.`,
              { field: 'text', maxLength: BROWSER_MAX_TEXT_LENGTH },
            )
          }
          this.pageRevision += 1
          this.error = null
          await client.send('Input.insertText', { text }, this.actionTimeoutMs)
          await delay(60)
          await this.refreshMetadata()
          this.touch()
          break
        }
        case 'key':
        case 'shortcut': {
          const parsed = parseKeyboardShortcut(input.key)
          this.pageRevision += 1
          this.error = null
          const common = {
            modifiers: parsed.modifiers,
            key: parsed.key,
            code: parsed.code,
            windowsVirtualKeyCode: parsed.vk,
            nativeVirtualKeyCode: parsed.vk,
          }
          if (parsed.text !== undefined) {
            await client.send('Input.dispatchKeyEvent', {
              type: 'keyDown',
              ...common,
              text: parsed.text,
              unmodifiedText: parsed.text,
            })
          } else {
            await client.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...common })
          }
          await client.send('Input.dispatchKeyEvent', { type: 'keyUp', ...common })
          await delay(60)
          await this.refreshMetadata()
          this.touch()
          break
        }
        case 'scroll': {
          const deltaX = input.deltaX ?? 0
          const deltaY = input.deltaY ?? 0
          if (!Number.isFinite(deltaX) || !Number.isFinite(deltaY)) {
            throw new BrowserRuntimeError(400, 'VALIDATION_ERROR', '滚动增量必须是数字。', 'Scroll deltas must be finite numbers.', {
              field: 'deltaX',
            })
          }
          if (deltaX === 0 && deltaY === 0) {
            throw new BrowserRuntimeError(400, 'VALIDATION_ERROR', '滚动增量不能同时为 0。', 'Scroll deltas must not both be zero.', {
              field: 'deltaY',
            })
          }
          const x = input.x ?? Math.round(this.viewport.width / 2)
          const y = input.y ?? Math.round(this.viewport.height / 2)
          this.validatePoint(x, y)
          this.pageRevision += 1
          this.error = null
          await client.send('Input.dispatchMouseEvent', {
            type: 'mouseWheel',
            x,
            y,
            deltaX,
            deltaY,
            modifiers: 0,
            pointerType: 'mouse',
          })
          await delay(80)
          await this.refreshMetadata()
          this.touch()
          break
        }
        default: {
          const exhaustive: never = input
          void exhaustive
          throw new BrowserRuntimeError(400, 'VALIDATION_ERROR', '不支持的浏览器动作。', 'Unsupported browser action.')
        }
      }
    } catch (error) {
      if (error instanceof BrowserRuntimeError) throw error
      throw this.wrapCdpError(error, '操作')
    }
    return this.publicView()
  }

  private validatePoint(x: unknown, y: unknown): void {
    if (
      typeof x !== 'number' ||
      typeof y !== 'number' ||
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      x < 0 ||
      y < 0 ||
      x >= this.viewport.width ||
      y >= this.viewport.height
    ) {
      throw new BrowserRuntimeError(
        400,
        'VALIDATION_ERROR',
        `坐标超出页面视口（${this.viewport.width}×${this.viewport.height}）。`,
        `Coordinates are outside the page viewport (${this.viewport.width}×${this.viewport.height}).`,
        { field: 'x', viewport: this.viewport },
      )
    }
  }

  private async waitForLoadCycle(startCounter: number): Promise<void> {
    // Wait briefly for a main-frame load to start (same-document navigations do
    // not start one), then wait for it to finish or until the timeout elapses.
    const startDeadline = Date.now() + 350
    while (
      this.loadStartedCounter === startCounter &&
      !this.loading &&
      Date.now() < startDeadline &&
      this.isOpen
    ) {
      await delay(20)
    }
    if (this.loadStartedCounter === startCounter && !this.loading) return
    const deadline = Date.now() + this.loadWaitTimeoutMs
    while (this.loading && this.isOpen && Date.now() < deadline) {
      await delay(30)
    }
  }

  // ----- screenshot --------------------------------------------------------

  async screenshot(): Promise<{ data: Buffer; revision: number }> {
    const run = this.actionQueue.then(
      () => this.capture(),
      () => this.capture(),
    )
    this.actionQueue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  private async capture(): Promise<{ data: Buffer; revision: number }> {
    this.ensureOpen()
    const client = this.cdp as CdpClient
    try {
      const result = await client.send<{ data?: string }>(
        'Page.captureScreenshot',
        { format: 'png', fromSurface: true, captureBeyondViewport: false },
        this.actionTimeoutMs,
      )
      if (!result.data) {
        throw new BrowserRuntimeError(
          502,
          'INTERNAL_ERROR',
          '浏览器没有返回截图数据。',
          'The browser returned no screenshot data.',
          { browserId: this.id, stage: 'screenshot' },
        )
      }
      return { data: Buffer.from(result.data, 'base64'), revision: this.pageRevision }
    } catch (error) {
      throw this.wrapCdpError(error, '截图')
    }
  }

  // ----- teardown ----------------------------------------------------------

  /**
   * Closes the browser process tree, removes the isolated profile and keeps
   * already-captured records available for inspection. Idempotent.
   */
  close(errorMessage: string | null = null): Promise<void> {
    if (this.closePromise) return this.closePromise
    this.closing = true
    if (errorMessage) this.error = errorMessage
    this.loading = false
    this.state = 'closed'
    this.closedAt = this.closedAt ?? nowIso()
    this.updatedAt = nowIso()
    this.closePromise = (async () => {
      try {
        this.cdp?.close()
      } catch {
        // ignore
      }
      this.cdp = null
      this.pendingNetwork.clear()
      try {
        await killBrowserProcessTree(this.child)
      } finally {
        this.child = null
        await removeProfileDirectory(this.profileDirectory)
        this.profileDirectory = null
        this.updatedAt = nowIso()
        this.notifyUpdate()
      }
    })()
    return this.closePromise
  }

  private async disposeResources(): Promise<void> {
    try {
      this.cdp?.close()
    } catch {
      // ignore
    }
    this.cdp = null
    try {
      await killBrowserProcessTree(this.child)
    } finally {
      this.child = null
      await removeProfileDirectory(this.profileDirectory)
      this.profileDirectory = null
    }
  }
}

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

interface BrowserSessionRow {
  id: string
  cid: string
  state: string
  url: string
  title: string
  loading: number
  page_revision: number
  can_go_back: number
  can_go_forward: number
  width: number
  height: number
  error: string | null
  records_json: string
  next_seq: number
  dropped_records: number
  created_at: string
  updated_at: string
  closed_at: string | null
}

export function ensureStudioBrowserSchema(db: RelayDatabase): void {
  db.exec(`
CREATE TABLE IF NOT EXISTS studio_browser_sessions (
  id TEXT PRIMARY KEY,
  cid TEXT NOT NULL,
  state TEXT NOT NULL,
  url TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  loading INTEGER NOT NULL DEFAULT 0,
  page_revision INTEGER NOT NULL DEFAULT 1,
  can_go_back INTEGER NOT NULL DEFAULT 0,
  can_go_forward INTEGER NOT NULL DEFAULT 0,
  width INTEGER NOT NULL DEFAULT 1280,
  height INTEGER NOT NULL DEFAULT 800,
  error TEXT,
  records_json TEXT NOT NULL DEFAULT '[]',
  next_seq INTEGER NOT NULL DEFAULT 1,
  dropped_records INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  closed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_studio_browser_sessions_cid
  ON studio_browser_sessions(cid, created_at, id);
`)
}

function rowToView(row: BrowserSessionRow): BrowserView {
  return {
    browserId: row.id,
    pageRevision: Number(row.page_revision),
    title: row.title ?? '',
    url: row.url,
    loading: Boolean(row.loading),
    state: row.state === 'open' ? 'open' : 'closed',
    canGoBack: Boolean(row.can_go_back),
    canGoForward: Boolean(row.can_go_forward),
    viewport: { width: Number(row.width) || BROWSER_DEFAULT_VIEWPORT.width, height: Number(row.height) || BROWSER_DEFAULT_VIEWPORT.height },
    error: row.error ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    closedAt: row.closed_at ?? null,
  }
}

function parseStoredRecords(raw: string): BrowserRecord[] {
  try {
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? (parsed as BrowserRecord[]) : []
  } catch {
    return []
  }
}

// ---------------------------------------------------------------------------
// Runtime manager
// ---------------------------------------------------------------------------

export interface BrowserRuntimeOptions {
  db?: RelayDatabase | null
  env?: NodeJS.ProcessEnv
  executable?: string | null
  profileRoot?: string
  maxSessions?: number
  viewport?: BrowserViewport
  launchTimeoutMs?: number
  actionTimeoutMs?: number
  loadWaitTimeoutMs?: number
  persistDelayMs?: number
}

export class BrowserRuntime {
  private readonly db: RelayDatabase | null
  private readonly discovery: BrowserDiscovery
  private readonly profileRoot: string
  private readonly maxSessions: number
  private readonly viewport: BrowserViewport
  private readonly launchTimeoutMs: number
  private readonly actionTimeoutMs: number
  private readonly loadWaitTimeoutMs: number
  private readonly persistDelayMs: number
  private readonly sessions = new Map<string, BrowserSession>()
  private readonly persistTimers = new Map<string, NodeJS.Timeout>()
  private closingRuntime = false
  private closePromise: Promise<void> | null = null

  constructor(options: BrowserRuntimeOptions = {}) {
    this.db = options.db ?? null
    if (options.executable) {
      const configured = options.executable.trim()
      if (configured && fs.existsSync(configured) && isFile(configured)) {
        this.discovery = {
          available: true,
          executable: {
            path: path.resolve(unquote(configured)),
            name: inferExecutableName(configured),
            explicit: true,
          },
        }
      } else {
        this.discovery = { available: false, reason: 'override-not-found', configuredPath: configured }
      }
    } else {
      this.discovery = discoverBrowserExecutable({ env: options.env ?? process.env })
    }
    this.profileRoot = options.profileRoot ?? os.tmpdir()
    this.maxSessions = options.maxSessions ?? 6
    this.viewport = options.viewport ?? { ...BROWSER_DEFAULT_VIEWPORT }
    this.launchTimeoutMs = options.launchTimeoutMs ?? 15_000
    this.actionTimeoutMs = options.actionTimeoutMs ?? 10_000
    this.loadWaitTimeoutMs = options.loadWaitTimeoutMs ?? 12_000
    this.persistDelayMs = options.persistDelayMs ?? 300
    if (this.db) {
      ensureStudioBrowserSchema(this.db)
      // Any session recorded as open belongs to a previous process; browsers do
      // not survive a control-plane restart, so mark those rows closed honestly.
      const now = nowIso()
      this.db
        .prepare(
          `UPDATE studio_browser_sessions
           SET state = 'closed', loading = 0,
               error = COALESCE(error, '浏览器运行时已重启，先前会话已关闭。'),
               closed_at = COALESCE(closed_at, ?), updated_at = ?
           WHERE state != 'closed'`,
        )
        .run(now, now)
    }
  }

  get available(): boolean {
    return this.discovery.available
  }

  get executableName(): string | null {
    return this.discovery.available ? this.discovery.executable.name : null
  }

  /** Number of sessions with a live browser process. */
  get activeCount(): number {
    let count = 0
    for (const session of this.sessions.values()) if (session.isOpen) count += 1
    return count
  }

  get discoveryInfo(): BrowserDiscovery {
    return this.discovery
  }

  private requireExecutable(): BrowserExecutable {
    if (this.discovery.available) return this.discovery.executable
    if (this.discovery.reason === 'override-not-found') {
      throw new BrowserRuntimeError(
        409,
        'ACTION_NOT_AVAILABLE',
        `环境变量 MATRIX_BROWSER_EXECUTABLE 指向的浏览器不存在：${this.discovery.configuredPath ?? ''}`,
        'MATRIX_BROWSER_EXECUTABLE points to a browser executable that does not exist.',
        {
          capability: 'browser',
          executor: 'unavailable',
          reason: 'override-not-found',
          configuredPath: this.discovery.configuredPath ?? null,
        },
      )
    }
    throw new BrowserRuntimeError(
      409,
      'ACTION_NOT_AVAILABLE',
      '未找到可用的 Microsoft Edge 或 Google Chrome；请安装浏览器或设置 MATRIX_BROWSER_EXECUTABLE。',
      'No installed Microsoft Edge or Google Chrome was found; install one or set MATRIX_BROWSER_EXECUTABLE.',
      { capability: 'browser', executor: 'unavailable', reason: 'executable-not-found' },
    )
  }

  async create(conversationId: string, rawUrl: string): Promise<BrowserView> {
    if (this.closingRuntime) {
      throw new BrowserRuntimeError(
        503,
        'ACTION_NOT_AVAILABLE',
        '浏览器运行时正在关闭。',
        'The browser runtime is shutting down.',
      )
    }
    const initialUrl = normalizeBrowserUrl(rawUrl)
    const executable = this.requireExecutable()
    if (this.activeCount >= this.maxSessions) {
      throw new BrowserRuntimeError(
        409,
        'RESOURCE_IN_USE',
        `同时运行的浏览器会话已达上限（${this.maxSessions} 个），请先关闭不用的会话。`,
        `The maximum number of concurrent browser sessions (${this.maxSessions}) has been reached; close unused sessions first.`,
        { maxSessions: this.maxSessions },
      )
    }
    const id = makeId('BRW')
    const session = new BrowserSession({
      id,
      conversationId,
      executable,
      profileRoot: this.profileRoot,
      viewport: this.viewport,
      launchTimeoutMs: this.launchTimeoutMs,
      actionTimeoutMs: this.actionTimeoutMs,
      loadWaitTimeoutMs: this.loadWaitTimeoutMs,
      onUpdate: (changed) => {
        // Only persisted sessions enter the map; ignore callbacks fired while a
        // brand-new session is still starting or rolling back.
        if (this.sessions.get(changed.id) === changed) this.schedulePersist(changed)
      },
      onUnexpectedClose: (closed) => this.handleUnexpectedClose(closed),
    })
    try {
      await session.start()
      if (this.closingRuntime) {
        await session.close(null)
        throw new BrowserRuntimeError(
          503,
          'ACTION_NOT_AVAILABLE',
          '浏览器运行时正在关闭。',
          'The browser runtime is shutting down.',
        )
      }
      if (initialUrl !== 'about:blank') {
        try {
          await session.act({ action: 'navigate', url: initialUrl })
        } catch (error) {
          // Keep the session open on a real navigation failure? No: the create
          // request failed, so tear the new browser down to avoid an orphan.
          await session.close(error instanceof Error ? error.message : '初始页面加载失败。')
          await removeProfileless(session)
          throw error
        }
      }
      if (this.closingRuntime) {
        await session.close(null)
        throw new BrowserRuntimeError(
          503,
          'ACTION_NOT_AVAILABLE',
          '浏览器运行时正在关闭。',
          'The browser runtime is shutting down.',
        )
      }
    } catch (error) {
      if (!session.isClosed) await session.close()
      await removeProfileless(session)
      if (error instanceof BrowserRuntimeError) throw error
      throw new BrowserRuntimeError(
        500,
        'INTERNAL_ERROR',
        `浏览器启动失败：${error instanceof Error ? error.message : String(error)}`,
        `Browser launch failed: ${error instanceof Error ? error.message : String(error)}`,
        { capability: 'browser', stage: 'launch' },
      )
    }
    this.sessions.set(id, session)
    this.flushPersist(session)
    return session.publicView()
  }

  private findSession(conversationId: string, browserId: string): BrowserSession | null {
    const session = this.sessions.get(browserId)
    if (!session) return null
    if (session.conversationId !== conversationId) {
      throw new BrowserRuntimeError(
        404,
        'RESOURCE_NOT_FOUND',
        `浏览器 ${browserId} 不存在。`,
        `Browser ${browserId} was not found.`,
        { id: browserId },
      )
    }
    return session
  }

  private selectRow(browserId: string): BrowserSessionRow | undefined {
    if (!this.db) return undefined
    return this.db
      .prepare('SELECT * FROM studio_browser_sessions WHERE id = ?')
      .get(browserId) as unknown as BrowserSessionRow | undefined
  }

  private requireRowForConversation(conversationId: string, browserId: string): BrowserSessionRow {
    const row = this.selectRow(browserId)
    if (!row || row.cid !== conversationId) {
      throw new BrowserRuntimeError(
        404,
        'RESOURCE_NOT_FOUND',
        `浏览器 ${browserId} 不存在。`,
        `Browser ${browserId} was not found.`,
        { id: browserId },
      )
    }
    return row
  }

  /** Diagnostics for tests/health checks; never exposed as an HTTP payload. */
  diagnostics(browserId: string): {
    pid: number | null
    debugPort: number | null
    profileDir: string | null
    open: boolean
  } | null {
    const session = this.sessions.get(browserId)
    if (!session) return null
    return {
      pid: session.pid,
      debugPort: session.debugPort,
      profileDir: session.activeProfileDirectory,
      open: session.isOpen,
    }
  }

  async get(conversationId: string, browserId: string): Promise<BrowserView> {
    const session = this.findSession(conversationId, browserId)
    if (session) return session.view(true)
    const row = this.requireRowForConversation(conversationId, browserId)
    return rowToView(row)
  }

  async act(conversationId: string, browserId: string, input: BrowserActionInput): Promise<BrowserView> {
    if (input.action === 'close') {
      return this.closeSession(conversationId, browserId)
    }
    const session = this.findSession(conversationId, browserId)
    if (!session) {
      // Ensure 404 for unknown ids and a real state error for persisted closed sessions.
      this.requireRowForConversation(conversationId, browserId)
      throw new BrowserRuntimeError(
        409,
        'INVALID_STATE_TRANSITION',
        '浏览器已关闭，不能继续操作。',
        'The browser is closed and cannot perform this action.',
        { browserId },
      )
    }
    try {
      const view = await session.act(input)
      this.flushPersist(session)
      return view
    } catch (error) {
      this.flushPersist(session)
      throw error
    }
  }

  async screenshot(conversationId: string, browserId: string): Promise<{ data: Buffer; revision: number }> {
    const session = this.findSession(conversationId, browserId)
    if (!session) {
      this.requireRowForConversation(conversationId, browserId)
      throw new BrowserRuntimeError(
        409,
        'INVALID_STATE_TRANSITION',
        '浏览器已关闭，无法截图。',
        'The browser is closed and cannot capture a screenshot.',
        { browserId },
      )
    }
    try {
      return await session.screenshot()
    } catch (error) {
      this.flushPersist(session)
      throw error
    }
  }

  records(conversationId: string, browserId: string, query: BrowserRecordsQuery = {}): BrowserRecordsResult {
    const session = this.findSession(conversationId, browserId)
    if (session) return session.getRecords(query)
    const row = this.requireRowForConversation(conversationId, browserId)
    const all = parseStoredRecords(row.records_json)
    const after = typeof query.after === 'number' && Number.isFinite(query.after) ? Math.max(0, Math.trunc(query.after)) : 0
    const kind = query.kind ?? 'all'
    const limit =
      typeof query.limit === 'number' && Number.isFinite(query.limit)
        ? Math.min(BROWSER_MAX_RECORDS, Math.max(1, Math.trunc(query.limit)))
        : BROWSER_MAX_RECORDS
    const filtered = all.filter((record) => record.seq > after && (kind === 'all' || record.kind === kind))
    const page = filtered.slice(0, limit)
    const latestSeq = all.reduce((max, record) => Math.max(max, record.seq), 0)
    return {
      records: page,
      nextAfter: page.length > 0 ? page[page.length - 1]!.seq : after,
      latestSeq: Math.max(latestSeq, Number(row.next_seq) - 1),
      dropped: Number(row.dropped_records) || 0,
    }
  }

  async closeSession(conversationId: string, browserId: string): Promise<BrowserView> {
    const session = this.findSession(conversationId, browserId)
    if (!session) {
      const row = this.requireRowForConversation(conversationId, browserId)
      return rowToView(row)
    }
    await session.close(null)
    this.flushPersist(session)
    return session.publicView()
  }

  // ----- persistence -------------------------------------------------------

  private schedulePersist(session: BrowserSession): void {
    if (!this.db) return
    if (this.persistTimers.has(session.id)) return
    const timer = setTimeout(() => {
      this.persistTimers.delete(session.id)
      this.writeSession(session)
    }, this.persistDelayMs)
    timer.unref?.()
    this.persistTimers.set(session.id, timer)
  }

  private flushPersist(session: BrowserSession): void {
    if (!this.db) return
    const timer = this.persistTimers.get(session.id)
    if (timer) {
      clearTimeout(timer)
      this.persistTimers.delete(session.id)
    }
    this.writeSession(session)
  }

  private writeSession(session: BrowserSession): void {
    if (!this.db) return
    try {
      const snapshot = session.snapshot()
      const view = snapshot.view
      this.db
        .prepare(
          `INSERT INTO studio_browser_sessions(
             id, cid, state, url, title, loading, page_revision, can_go_back, can_go_forward,
             width, height, error, records_json, next_seq, dropped_records, created_at, updated_at, closed_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             state = excluded.state, url = excluded.url, title = excluded.title,
             loading = excluded.loading, page_revision = excluded.page_revision,
             can_go_back = excluded.can_go_back, can_go_forward = excluded.can_go_forward,
             error = excluded.error, records_json = excluded.records_json,
             next_seq = excluded.next_seq, dropped_records = excluded.dropped_records,
             updated_at = excluded.updated_at, closed_at = excluded.closed_at`,
        )
        .run(
          view.browserId,
          session.conversationId,
          view.state,
          view.url,
          view.title,
          view.loading ? 1 : 0,
          view.pageRevision,
          view.canGoBack ? 1 : 0,
          view.canGoForward ? 1 : 0,
          view.viewport.width,
          view.viewport.height,
          view.error,
          JSON.stringify(snapshot.records),
          snapshot.nextSeq,
          snapshot.droppedRecords,
          view.createdAt,
          view.updatedAt,
          view.closedAt,
        )
    } catch {
      // Never fail a live browser action because metadata persistence failed.
    }
  }

  private handleUnexpectedClose(session: BrowserSession): void {
    if (this.sessions.get(session.id) === session) {
      this.flushPersist(session)
      // Keep the closed session inspectable; release memory for oldest closed sessions.
      this.pruneClosedSessions()
    }
  }

  private pruneClosedSessions(limit = 50): void {
    const closed = [...this.sessions.values()].filter((session) => session.isClosed)
    while (closed.length > limit) {
      const oldest = closed.shift()
      if (oldest) this.sessions.delete(oldest.id)
    }
  }

  // ----- shutdown ----------------------------------------------------------

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise
    this.closingRuntime = true
    this.closePromise = (async () => {
      const open = [...this.sessions.values()].filter((session) => !session.isClosed)
      await Promise.allSettled(
        open.map(async (session) => {
          await session.close(null)
          this.flushPersist(session)
        }),
      )
      for (const session of this.sessions.values()) {
        this.flushPersist(session)
      }
    })()
    return this.closePromise
  }
}

/** Removes any profile directory left on a session that never entered the map. */
async function removeProfileless(session: BrowserSession): Promise<void> {
  const dir = session.activeProfileDirectory
  if (dir) await removeProfileDirectory(dir)
}
