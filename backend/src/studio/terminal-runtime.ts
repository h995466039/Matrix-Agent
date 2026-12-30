import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import type { RelayDatabase } from '../db.js'
import type { EventBus } from '../events.js'
import { ApiError, invalidState, notFound } from '../errors.js'
import { isInside, makeId, nowIso } from '../util.js'
import { terminateProcessTree } from '../process.js'
import { requireStudioConversationRow } from './http.js'
import { checkWorkspaceLocation, conversationProject, requireMemberProject } from './conversation-worktree.js'
import {
  readGitWorktreeList,
  worktreeIdForPath,
  type GitWorktreeEntry,
} from './worktree-routes.js'

/**
 * Real local terminal runtime for the human Studio workbench.
 *
 * - Uses node-pty when it is already installed and loadable (PTY resize and
 *   Ctrl+C are forwarded to the process). Otherwise it falls back to a real
 *   shell child process over pipes. The fallback never pretends to be a PTY:
 *   resize is reported as unsupported and interrupt terminates the process tree.
 * - The working directory defaults to the local user home directory without a
 *   project binding, or can be bound to a conversation member project or a
 *   worktree owned by this conversation/project. Request paths cannot escape
 *   the selected root.
 * - Output is kept in a bounded in-memory ring buffer with monotonic chunk
 *   cursors, and every child process tree is terminated on close, timeout and
 *   server shutdown.
 * - This module is only wired to human HTTP UI routes. It is not registered as
 *   an MCP tool or exposed to model tool calling.
 */

export type TerminalState = 'starting' | 'running' | 'exiting' | 'exited' | 'closed'
export type TerminalShell = 'powershell' | 'pwsh' | 'cmd' | 'bash' | 'sh' | 'zsh'
export type TerminalActionName = 'input' | 'resize' | 'interrupt' | 'close'
export type TerminalBackend = 'pty' | 'pipe'

export interface TerminalScope {
  conversationId: string
  spaceId?: string
  projectId?: string
  worktreeId?: string
}

export interface CreateTerminalInput {
  useProjectRoot?: boolean
  expectedLocationId?: string
  scope?: TerminalScope
  projectId?: string
  worktreeId?: string
  shell?: string
  hostId?: string
  cols?: number
  rows?: number
  cwd?: string
}

export interface TerminalActionInput {
  seq: number
  action: TerminalActionName
  data?: string
  cols?: number
  rows?: number
}

export interface TerminalGetInput {
  after?: number
  cursor?: number
}

export interface TerminalRuntimeOptions {
  idleTimeoutMs?: number
  maxLifetimeMs?: number
  maxOutputBytes?: number
  maxChunks?: number
  maxActiveSessions?: number
  disablePty?: boolean
}

export interface TerminalCapabilities {
  pty: boolean
  backend: TerminalBackend
  /** Why the runtime fell back to pipes instead of a PTY, or null for a real PTY. */
  fallbackReason: string | null
  streaming: true
  stdin: true
  resize: {
    supported: boolean
    mode: 'pty-resize' | 'unsupported'
    signals: string[]
    signal: 'SIGWINCH'
    note: string
  }
  interrupt: {
    supported: true
    mode: 'ctrl-c' | 'process-tree-signal'
    signals: string[]
    note: string
  }
}

export interface TerminalOutputChunk {
  seq: number
  data: string
}

export interface TerminalSnapshot {
  terminalId: string
  conversationId: string
  projectId: string | null
  worktreeId: string | null
  scope: TerminalScope
  shell: TerminalShell
  backend: TerminalBackend
  pty: boolean
  state: TerminalState
  seq: number
  cursor: number
  nextCursor: number
  after: number
  output: string
  chunks: TerminalOutputChunk[]
  truncated: boolean
  reset: boolean
  droppedBefore: number
  earliestSeq: number | null
  bufferBytes: number
  cumulativeOutputBytes: number
  cols: number
  rows: number
  cwd: string
  cwdRelative: string
  pid: number | null
  createdAt: string
  startedAt: string
  updatedAt: string
  lastActivityAt: string
  exitedAt: string | null
  closedAt: string | null
  exitCode: number | null
  signal: string | null
  exitReason: string | null
  errorMessage: string | null
  stale: boolean
  capabilities: TerminalCapabilities
}

export interface TerminalActionResult {
  terminalId: string
  conversationId: string
  action: TerminalActionName
  applied: boolean
  state: TerminalState
  seq: number
  cursor: number
  nextCursor: number
  cols: number
  rows: number
  pty: boolean
  capabilities: TerminalCapabilities
  exitCode: number | null
  signal: string | null
  exitReason: string | null
  closedAt: string | null
  resize?: {
    applied: boolean
    supported: boolean
    signals: string[]
    note: string
  }
  interrupt?: {
    applied: boolean
    mode: string
    signal: string | null
    signals: string[]
    note: string
  }
}

interface StudioTerminalRow {
  id: string
  cid: string
  scope_json: string
  shell: string
  host_id: string | null
  state: string
  seq: number
  cols: number
  rows: number
  buffer: string
  created_at: string
  updated_at: string
  closed_at: string | null
}

interface ProjectRow {
  id: string
  code: string
  name: string
  path: string
  worktree_root: string | null
}

interface ResolvedBinding {
  conversationId: string
  spaceId: string | null
  projectId: string | null
  worktreeId: string | null
  /** Canonical root the shell is bound to (home, project root or controlled worktree). */
  baseRoot: string
  /** Canonical working directory, guaranteed inside baseRoot. */
  cwd: string
  cwdRelative: string
  scope: TerminalScope
}

interface ResolvedShell {
  shell: TerminalShell
  executable: string
  args: string[]
}

interface OutputChunk {
  seq: number
  data: string
  bytes: number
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

const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60_000
const DEFAULT_MAX_LIFETIME_MS = 60 * 60_000
const DEFAULT_MAX_OUTPUT_BYTES = 256 * 1024
const DEFAULT_MAX_CHUNKS = 2000
const DEFAULT_MAX_ACTIVE_SESSIONS = 16
const MAX_INPUT_BYTES = 8192
const KNOWN_SHELLS: TerminalShell[] = ['powershell', 'pwsh', 'cmd', 'bash', 'sh', 'zsh']

let cachedNodePty: NodePtyModule | null | undefined
let cachedNodePtyReason: string | null = null

function loadNodePty(disable: boolean): { module: NodePtyModule | null; reason: string | null } {
  if (disable) return { module: null, reason: 'PTY 已由终端运行时配置禁用（disablePty）。' }
  if (process.env.RELAY_STUDIO_TERMINAL_DISABLE_PTY === '1') {
    return { module: null, reason: 'PTY 已由环境变量 RELAY_STUDIO_TERMINAL_DISABLE_PTY=1 禁用。' }
  }
  if (cachedNodePty !== undefined) return { module: cachedNodePty, reason: cachedNodePtyReason }
  try {
    const require = createRequire(import.meta.url)
    const loaded = require('node-pty') as Partial<NodePtyModule> | null
    cachedNodePty = loaded && typeof loaded.spawn === 'function' ? (loaded as NodePtyModule) : null
    cachedNodePtyReason = cachedNodePty
      ? null
      : '已安装的 node-pty 模块没有可用的 spawn() 导出。'
  } catch (error) {
    cachedNodePty = null
    cachedNodePtyReason = `node-pty 不可用：${(error as Error).message}`
  }
  return { module: cachedNodePty, reason: cachedNodePtyReason }
}

function envPositiveInt(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name]
  if (!raw) return fallback
  const value = Number.parseInt(raw, 10)
  if (!Number.isFinite(value)) return fallback
  return Math.max(min, Math.min(max, value))
}

function decodeShellName(raw: string | undefined, platform: NodeJS.Platform): TerminalShell | null {
  if (!raw || !raw.trim()) return null
  let value = raw.trim().toLowerCase()
  if (value.endsWith('.exe')) value = value.slice(0, -4)
  if (!(KNOWN_SHELLS as string[]).includes(value)) {
    throw new ApiError(
      400,
      'VALIDATION_ERROR',
      `不支持的 shell：${raw}。仅支持 ${KNOWN_SHELLS.join(' / ')}。`,
      `Unsupported shell: ${raw}. Allowed values: ${KNOWN_SHELLS.join(' / ')}.`,
      { field: 'shell', value: raw, allowed: KNOWN_SHELLS },
    )
  }
  const allowed = platform === 'win32' ? ['powershell', 'pwsh', 'cmd'] : ['bash', 'sh', 'zsh']
  if (!allowed.includes(value)) {
    throw new ApiError(
      422,
      'CAPABILITY_UNSUPPORTED',
      `当前平台不支持 shell ${value}。`,
      `Shell ${value} is not available on this platform.`,
      { platform, shell: value, allowed },
    )
  }
  return value as TerminalShell
}

function resolveShell(raw: string | undefined, platform: NodeJS.Platform): ResolvedShell {
  let shell = decodeShellName(raw, platform)
  if (!shell) {
    if (platform === 'win32') shell = 'powershell'
    else shell = fs.existsSync('/bin/bash') || fs.existsSync('/usr/bin/bash') ? 'bash' : 'sh'
  }
  if (platform === 'win32') {
    const systemRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows'
    if (shell === 'powershell') {
      const full = path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      return {
        shell,
        executable: fs.existsSync(full) ? full : 'powershell.exe',
        args: ['-NoLogo', '-NoProfile'],
      }
    }
    if (shell === 'pwsh') {
      return { shell, executable: 'pwsh.exe', args: ['-NoLogo', '-NoProfile'] }
    }
    const cmd = path.win32.join(systemRoot, 'System32', 'cmd.exe')
    return {
      shell: 'cmd',
      executable: fs.existsSync(cmd) ? cmd : process.env.ComSpec || 'cmd.exe',
      args: ['/Q', '/D'],
    }
  }
  const candidates = [`/bin/${shell}`, `/usr/bin/${shell}`, `/usr/local/bin/${shell}`]
  const executable = candidates.find((candidate) => fs.existsSync(candidate)) ?? shell
  if (shell === 'bash') return { shell, executable, args: ['--noprofile', '--norc'] }
  if (shell === 'zsh') return { shell, executable, args: ['-f'] }
  return { shell, executable, args: [] }
}

function validationError(message: string, messageEn: string, details?: unknown): ApiError {
  return new ApiError(400, 'VALIDATION_ERROR', message, messageEn, details)
}

function versionConflict(message: string, messageEn: string, details?: unknown): ApiError {
  return new ApiError(409, 'VERSION_CONFLICT', message, messageEn, details)
}

function terminalPathError(message: string, messageEn: string, details?: unknown): ApiError {
  return new ApiError(403, 'PATH_NOT_ALLOWED', message, messageEn, details)
}

function positiveInt(value: number | undefined, fallback: number, min: number, max: number, field: string): number {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value < min || value > max) {
    throw validationError(`${field} 必须是 ${min}–${max} 的整数。`, `${field} must be an integer in ${min}–${max}.`, {
      field,
      value,
    })
  }
  return value
}

function samePath(left: string, right: string, platform: NodeJS.Platform): boolean {
  if (platform === 'win32') return left.toLowerCase() === right.toLowerCase()
  return left === right
}

function buildCapabilities(
  backend: TerminalBackend,
  platform: NodeJS.Platform,
  fallbackReason: string | null = null,
): TerminalCapabilities {
  const pty = backend === 'pty'
  const fallbackSuffix = !pty && fallbackReason ? ` 原因：${fallbackReason}` : ''
  return {
    pty,
    backend,
    fallbackReason: pty ? null : fallbackReason,
    streaming: true,
    stdin: true,
    resize: {
      supported: pty,
      mode: pty ? 'pty-resize' : 'unsupported',
      signals: pty ? ['SIGWINCH'] : [],
      signal: 'SIGWINCH',
      note: pty
        ? `原生 PTY 会话（${platform === 'win32' ? 'ConPTY' : 'POSIX PTY'}）：resize 透传给伪终端并触发 SIGWINCH。`
        : `无 PTY（管道 fallback）：resize 不会送达 SIGWINCH，仅在服务端记录 cols/rows，全屏程序无法重排。${fallbackSuffix}`,
    },
    interrupt: {
      supported: true,
      mode: pty ? 'ctrl-c' : 'process-tree-signal',
      signals: pty
        ? ['SIGINT']
        : platform === 'win32'
          ? ['CTRL_C_EVENT', 'SIGTERM', 'taskkill /T /F']
          : ['SIGINT', 'SIGTERM', 'SIGKILL'],
      note: pty
        ? 'PTY 会话：interrupt 向伪终端写入 Ctrl+C，shell 保持交互。'
        : platform === 'win32'
          ? `无 PTY（Windows 管道 fallback）：interrupt 使用 taskkill /T /F 终止进程树，当前会话随之结束。${fallbackSuffix}`
          : `无 PTY（管道 fallback）：interrupt 向进程组发送 SIGINT，超时后升级 SIGTERM/SIGKILL，当前会话可能结束。${fallbackSuffix}`,
    },
  }
}

function buildChildEnv(backend: TerminalBackend): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === 'string') env[key] = value
  }
  env.RELAY_STUDIO_TERMINAL = '1'
  if (backend === 'pty') env.TERM = 'xterm-256color'
  return env
}

function waitForSpawn(child: ChildProcessWithoutNullStreams): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false
    const onSpawn = () => {
      if (settled) return
      settled = true
      child.removeListener('error', onError)
      resolve()
    }
    const onError = (error: Error) => {
      if (settled) return
      settled = true
      child.removeListener('spawn', onSpawn)
      reject(error)
    }
    child.once('spawn', onSpawn)
    child.once('error', onError)
  })
}

/**
 * node-pty on Windows finishes wiring ConPTY asynchronously and only exposes
 * the real shell pid once the data pipe is ready. Wait briefly so snapshots,
 * resize and cleanup always carry the real pid.
 */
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

function resolveRelativeCwd(baseRoot: string, raw: string | undefined): { cwd: string; relative: string } {
  if (raw === undefined || raw.trim() === '') return { cwd: baseRoot, relative: '' }
  const value = raw.trim()
  if (value.length > 500 || value.includes('\0')) {
    throw validationError('cwd 不是有效的相对路径。', 'cwd is not a valid relative path.', { field: 'cwd' })
  }
  if (path.isAbsolute(value) || path.win32.isAbsolute(value) || value.startsWith('~')) {
    throw terminalPathError('cwd 必须是项目或受控工作树内的相对路径。', 'cwd must be relative to the bound project or worktree.', {
      field: 'cwd',
      value,
    })
  }
  if (process.platform === 'win32' && /[:]/.test(value)) {
    throw terminalPathError('cwd 不能包含盘符或 ADS 冒号。', 'cwd must not contain a drive letter or ADS colon.', {
      field: 'cwd',
      value,
    })
  }
  const trimmed = value.replace(/[\\/]+$/, '')
  if (!trimmed) {
    throw validationError('cwd 不是有效的相对路径。', 'cwd is not a valid relative path.', { field: 'cwd' })
  }
  const segments = trimmed.split(/[\\/]/)
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..') {
      throw terminalPathError('cwd 不能包含 . / .. 或空路径段。', 'cwd must not contain ., .. or empty segments.', {
        field: 'cwd',
        value,
      })
    }
  }
  const candidate = path.resolve(baseRoot, ...segments)
  if (!isInside(baseRoot, candidate)) {
    throw terminalPathError('cwd 越出了绑定的项目或工作树。', 'cwd escapes the bound project or worktree.', {
      field: 'cwd',
      value,
    })
  }
  let real: string
  try {
    real = fs.realpathSync.native(candidate)
  } catch {
    throw validationError('cwd 目录不存在。', 'The cwd directory does not exist.', { field: 'cwd', value })
  }
  if (!isInside(baseRoot, real)) {
    throw terminalPathError('cwd 不能通过符号链接逃出绑定的项目或工作树。', 'cwd must not escape the bound root through a symlink.', {
      field: 'cwd',
      value,
    })
  }
  let stat: fs.Stats
  try {
    stat = fs.statSync(real)
  } catch {
    throw validationError('cwd 目录不存在。', 'The cwd directory does not exist.', { field: 'cwd', value })
  }
  if (!stat.isDirectory()) {
    throw validationError('cwd 必须是目录。', 'cwd must be a directory.', { field: 'cwd', value })
  }
  const relative = path.relative(baseRoot, real).split(path.sep).join('/')
  return { cwd: real, relative }
}

class TerminalSession {
  readonly id: string
  readonly conversationId: string
  readonly projectId: string | null
  readonly worktreeId: string | null
  readonly scope: TerminalScope
  readonly shell: TerminalShell
  readonly backend: TerminalBackend
  readonly executable: string
  readonly args: string[]
  readonly cwd: string
  readonly cwdRelative: string
  readonly startedAt: string
  readonly createdAt: string
  readonly ready: Promise<void>

  state: TerminalState = 'running'
  actionSeq = 0
  cols: number
  rows: number
  lastActivityAt: string
  updatedAt: string
  exitedAt: string | null = null
  closedAt: string | null = null
  exitCode: number | null = null
  signal: string | null = null
  exitReason: string | null = null
  errorMessage: string | null = null

  private readonly child: ChildProcessWithoutNullStreams | null
  private readonly ptyProcess: PtyProcess | null
  private readonly stdoutDecoder: StringDecoder | null = null
  private readonly stderrDecoder: StringDecoder | null = null
  private dataSub: PtyDisposable | null = null
  private exitSub: PtyDisposable | null = null
  private readonly chunks: OutputChunk[] = []
  private totalBytes = 0
  private cumulativeBytes = 0
  private droppedBefore = 0
  private nextChunkSeq = 1
  private lastSeqSent = 0
  private finalized = false
  private closing = false
  private ptyReleased = false
  private pendingExitReason: string | null = null
  private idleTimer: NodeJS.Timeout | undefined
  private lifetimeTimer: NodeJS.Timeout | undefined
  private readonly finalizedPromise: Promise<void>
  private resolveFinalized!: () => void
  private readonly idleTimeoutMs: number
  private readonly maxLifetimeMs: number
  private readonly maxOutputBytes: number
  private readonly maxChunks: number
  private readonly platform: NodeJS.Platform
  readonly fallbackReason: string | null

  onFinalized: ((session: TerminalSession) => void) | null = null

  constructor(options: {
    id: string
    conversationId: string
    projectId: string | null
    worktreeId: string | null
    scope: TerminalScope
    shell: TerminalShell
    executable: string
    args: string[]
    cwd: string
    cwdRelative: string
    cols: number
    rows: number
    backend: TerminalBackend
    fallbackReason?: string | null
    child: ChildProcessWithoutNullStreams | null
    ptyProcess: PtyProcess | null
    idleTimeoutMs: number
    maxLifetimeMs: number
    maxOutputBytes: number
    maxChunks: number
    platform?: NodeJS.Platform
  }) {
    this.id = options.id
    this.conversationId = options.conversationId
    this.projectId = options.projectId
    this.worktreeId = options.worktreeId
    this.scope = options.scope
    this.shell = options.shell
    this.backend = options.backend
    this.executable = options.executable
    this.args = options.args
    this.cwd = options.cwd
    this.cwdRelative = options.cwdRelative
    this.cols = options.cols
    this.rows = options.rows
    this.createdAt = nowIso()
    this.startedAt = this.createdAt
    this.updatedAt = this.createdAt
    this.lastActivityAt = this.createdAt
    this.idleTimeoutMs = options.idleTimeoutMs
    this.maxLifetimeMs = options.maxLifetimeMs
    this.maxOutputBytes = options.maxOutputBytes
    this.maxChunks = options.maxChunks
    this.platform = options.platform ?? process.platform
    this.fallbackReason = options.fallbackReason ?? null
    this.child = options.child
    this.ptyProcess = options.ptyProcess
    this.finalizedPromise = new Promise((resolve) => {
      this.resolveFinalized = resolve
    })

    if (this.backend === 'pty' && this.ptyProcess) {
      const pty = this.ptyProcess
      this.ready = waitForPtyPid(pty)
      this.dataSub = pty.onData((data) => this.appendOutput(data))
      this.exitSub = pty.onExit((event) => {
        const signal = event.signal === undefined || event.signal === null ? null : String(event.signal)
        this.finish(event.exitCode ?? null, signal, this.pendingExitReason ?? 'process_exit')
        // Release node-pty's ConPTY worker/threads after a natural shell exit.
        this.releasePty()
      })
    } else {
      const child = this.child
      if (!child) throw new Error('pipe terminal requires a child process')
      this.stdoutDecoder = new StringDecoder('utf8')
      this.stderrDecoder = new StringDecoder('utf8')
      this.ready = waitForSpawn(child)
      child.stdout.on('data', (chunk: Buffer) => {
        const text = this.stdoutDecoder?.write(chunk) ?? ''
        if (text) this.appendOutput(text)
      })
      child.stderr.on('data', (chunk: Buffer) => {
        const text = this.stderrDecoder?.write(chunk) ?? ''
        if (text) this.appendOutput(text)
      })
      child.stdin.on('error', () => {
        // Writes racing with process exit surface as EPIPE; the exit handler
        // is the source of truth for terminal state.
      })
      child.on('error', (error: Error) => {
        this.errorMessage = error.message
        this.finish(null, null, 'spawn_error')
      })
      child.on('close', (code, signal) => {
        const outTail = this.stdoutDecoder?.end() ?? ''
        if (outTail) this.appendOutput(outTail)
        const errTail = this.stderrDecoder?.end() ?? ''
        if (errTail) this.appendOutput(errTail)
        this.finish(typeof code === 'number' ? code : null, signal ?? null, this.pendingExitReason ?? 'process_exit')
      })
    }

    this.startTimers()
  }

  get pid(): number | null {
    const ptyPid = this.ptyProcess?.pid
    if (typeof ptyPid === 'number' && ptyPid > 0) return ptyPid
    const childPid = this.child?.pid
    return typeof childPid === 'number' && childPid > 0 ? childPid : null
  }

  private startTimers(): void {
    if (this.idleTimeoutMs > 0) this.resetIdleTimer()
    if (this.maxLifetimeMs > 0) {
      this.lifetimeTimer = setTimeout(() => {
        void this.terminateForReason('max_lifetime')
      }, this.maxLifetimeMs)
      this.lifetimeTimer.unref?.()
    }
  }

  private resetIdleTimer(): void {
    if (this.idleTimeoutMs <= 0) return
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => {
      void this.terminateForReason('idle_timeout')
    }, this.idleTimeoutMs)
    this.idleTimer.unref?.()
  }

  private clearTimers(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    if (this.lifetimeTimer) clearTimeout(this.lifetimeTimer)
    this.idleTimer = undefined
    this.lifetimeTimer = undefined
  }

  private touch(): void {
    this.lastActivityAt = nowIso()
    this.updatedAt = this.lastActivityAt
    this.resetIdleTimer()
  }

  private appendOutput(data: string): void {
    if (!data) return
    this.lastActivityAt = nowIso()
    this.updatedAt = this.lastActivityAt
    if (!this.finalized) this.resetIdleTimer()
    let text = data
    let bytes = Buffer.byteLength(text, 'utf8')
    if (bytes > this.maxOutputBytes) {
      const buffer = Buffer.from(text, 'utf8')
      text = buffer.subarray(buffer.length - this.maxOutputBytes).toString('utf8')
      bytes = Buffer.byteLength(text, 'utf8')
    }
    const seq = this.nextChunkSeq
    this.nextChunkSeq += 1
    this.lastSeqSent = seq
    this.chunks.push({ seq, data: text, bytes })
    this.totalBytes += bytes
    this.cumulativeBytes += bytes
    while (this.chunks.length > 1 && (this.totalBytes > this.maxOutputBytes || this.chunks.length > this.maxChunks)) {
      const removed = this.chunks.shift()
      if (!removed) break
      this.totalBytes -= removed.bytes
      if (removed.seq > this.droppedBefore) this.droppedBefore = removed.seq
    }
  }

  private finish(exitCode: number | null, signal: string | null, reason: string): void {
    if (this.finalized) return
    this.finalized = true
    this.clearTimers()
    const now = nowIso()
    this.exitCode = exitCode
    this.signal = signal
    this.exitedAt = now
    this.updatedAt = now
    if (this.closing) {
      this.state = 'closed'
      this.exitReason = this.pendingExitReason ?? reason
      this.closedAt = now
    } else {
      this.state = 'exited'
      this.exitReason = this.pendingExitReason ?? reason
    }
    this.pendingExitReason = null
    try {
      this.dataSub?.dispose()
      this.exitSub?.dispose()
    } catch {
      // ignore disposal races
    }
    if (this.child) {
      try {
        this.child.stdin.destroy()
      } catch {
        // ignore
      }
      try {
        this.child.stdout.destroy()
      } catch {
        // ignore
      }
      try {
        this.child.stderr.destroy()
      } catch {
        // ignore
      }
    }
    this.resolveFinalized()
    const callback = this.onFinalized
    if (callback) {
      try {
        callback(this)
      } catch {
        // Persistence/event callbacks must never crash the runtime.
      }
    }
  }

  private releasePty(): void {
    if (this.ptyReleased || !this.ptyProcess) return
    this.ptyReleased = true
    try {
      this.ptyProcess.kill()
    } catch {
      // PTY already gone.
    }
  }

  private waitForFinalized(timeoutMs: number): Promise<boolean> {
    if (this.finalized) return Promise.resolve(true)
    return new Promise((resolve) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        resolve(false)
      }, timeoutMs)
      timer.unref?.()
      void this.finalizedPromise.then(() => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(true)
      })
    })
  }

  private async terminateTree(signal: NodeJS.Signals = 'SIGTERM'): Promise<void> {
    const pid = this.pid
    if (!pid || pid <= 0) {
      if (!this.finalized) this.finish(null, null, this.pendingExitReason ?? 'terminated')
      return
    }
    if (this.platform === 'win32') {
      // Kill the tree while the shell is still alive: ending stdin first can make
      // PowerShell exit on EOF and orphan its descendants before taskkill runs.
      await terminateProcessTree(pid, { platform: 'win32' })
      // Close the ConPTY handles as well; node-pty does not release conhost
      // or its worker thread until kill() is called, which would keep the
      // server process alive.
      this.releasePty()
      await this.waitForFinalized(1600)
      return
    }
    if (this.ptyProcess) {
      try {
        this.ptyProcess.kill()
      } catch {
        // continue with tree cleanup
      }
    }
    const send = (target: number, sig: NodeJS.Signals) => {
      try {
        process.kill(target, sig)
      } catch {
        // already gone
      }
    }
    send(-pid, signal)
    let exited = await this.waitForFinalized(500)
    if (!exited) {
      // Fall back to direct pid in case the child was not a group leader.
      send(pid, signal)
      exited = await this.waitForFinalized(300)
    }
    if (!exited) {
      send(-pid, 'SIGKILL')
      send(pid, 'SIGKILL')
      await this.waitForFinalized(1500)
    }
  }

  private async terminateForReason(reason: string): Promise<void> {
    if (this.finalized || this.closing || this.state !== 'running') return
    this.pendingExitReason = reason
    this.state = 'exiting'
    this.updatedAt = nowIso()
    try {
      await this.terminateTree('SIGTERM')
    } finally {
      if (!this.finalized) this.finish(null, null, reason)
    }
  }

  private ensureRunning(): void {
    if (this.state !== 'running') {
      throw invalidState(
        `终端当前状态为 ${this.state}，不能执行该操作。`,
        `The terminal is ${this.state} and cannot accept this action.`,
      )
    }
  }

  write(data: string): void {
    this.ensureRunning()
    if (this.backend === 'pty' && this.ptyProcess) {
      try {
        this.ptyProcess.write(data)
      } catch (error) {
        throw invalidState(
          `终端写入失败：${(error as Error).message}`,
          'Writing to the terminal failed.',
        )
      }
      this.touch()
      return
    }
    const stdin = this.child?.stdin
    if (!stdin || !stdin.writable) {
      throw invalidState('终端标准输入已关闭。', 'The terminal stdin is closed.')
    }
    try {
      stdin.write(data, 'utf8')
    } catch (error) {
      throw invalidState(
        `终端写入失败：${(error as Error).message}`,
        'Writing to the terminal failed.',
      )
    }
    this.touch()
  }

  resize(cols: number, rows: number): boolean {
    this.ensureRunning()
    this.cols = cols
    this.rows = rows
    this.updatedAt = nowIso()
    if (this.backend === 'pty' && this.ptyProcess) {
      try {
        this.ptyProcess.resize(cols, rows)
        this.touch()
        return true
      } catch {
        return false
      }
    }
    this.touch()
    return false
  }

  async interrupt(): Promise<{ applied: boolean; mode: string; signal: string | null; state: TerminalState }> {
    this.ensureRunning()
    if (this.backend === 'pty' && this.ptyProcess) {
      this.ptyProcess.write('\x03')
      this.touch()
      return {
        applied: true,
        mode: 'ctrl-c',
        signal: 'SIGINT',
        state: this.state,
      }
    }
    this.pendingExitReason = 'interrupted'
    this.state = 'exiting'
    this.updatedAt = nowIso()
    const pid = this.pid
    if (this.platform === 'win32') {
      if (pid && pid > 0) {
        await terminateProcessTree(pid, { platform: 'win32' })
        await this.waitForFinalized(800)
      }
    } else if (pid && pid > 0) {
      try {
        process.kill(-pid, 'SIGINT')
      } catch {
        try {
          process.kill(pid, 'SIGINT')
        } catch {
          // already gone
        }
      }
      const exited = await this.waitForFinalized(350)
      if (!exited) await this.terminateTree('SIGTERM')
    }
    if (!this.finalized) this.finish(null, null, 'interrupted')
    return {
      applied: true,
      mode: 'process-tree-signal',
      signal: this.platform === 'win32' ? 'taskkill /T /F' : 'SIGINT',
      state: this.state,
    }
  }

  async close(reason = 'closed'): Promise<void> {
    if (this.state === 'closed') return
    this.closing = true
    this.pendingExitReason = reason
    if (this.finalized) {
      const now = nowIso()
      this.state = 'closed'
      this.exitReason = reason
      this.closedAt = now
      this.updatedAt = now
      return
    }
    this.state = 'exiting'
    this.updatedAt = nowIso()
    // Do not close stdin before killing the tree on Windows: EOF can make the
    // shell exit first and orphan descendants before taskkill /T traverses it.
    await this.terminateTree('SIGTERM')
    if (!this.finalized) this.finish(null, null, reason)
  }

  bumpSeq(): number {
    this.actionSeq += 1
    this.updatedAt = nowIso()
    return this.actionSeq
  }

  isFinalized(): boolean {
    return this.finalized
  }

  lastCursor(): number {
    return Math.max(0, this.lastSeqSent)
  }

  bufferTail(): string {
    const text = this.chunks.map((chunk) => chunk.data).join('')
    const bytes = Buffer.byteLength(text, 'utf8')
    if (bytes <= this.maxOutputBytes) return text
    const buffer = Buffer.from(text, 'utf8')
    return buffer.subarray(buffer.length - this.maxOutputBytes).toString('utf8')
  }

  readOutput(after: number): {
    chunks: TerminalOutputChunk[]
    output: string
    cursor: number
    nextCursor: number
    truncated: boolean
    reset: boolean
    droppedBefore: number
    earliestSeq: number | null
  } {
    const cursor = Math.max(0, this.lastSeqSent)
    const earliestSeq = this.chunks[0]?.seq ?? null
    const selected = this.chunks.filter((chunk) => chunk.seq > after)
    const truncated = after < this.droppedBefore
    const reset = after > cursor
    return {
      chunks: selected.map((chunk) => ({ seq: chunk.seq, data: chunk.data })),
      output: selected.map((chunk) => chunk.data).join(''),
      cursor,
      nextCursor: cursor,
      truncated,
      reset,
      droppedBefore: this.droppedBefore,
      earliestSeq,
    }
  }

  snapshot(after: number): TerminalSnapshot {
    const out = this.readOutput(after)
    const capabilities = buildCapabilities(this.backend, this.platform, this.fallbackReason)
    return {
      terminalId: this.id,
      conversationId: this.conversationId,
      projectId: this.projectId,
      worktreeId: this.worktreeId,
      scope: this.scope,
      shell: this.shell,
      backend: this.backend,
      pty: this.backend === 'pty',
      state: this.state,
      seq: this.actionSeq,
      cursor: out.cursor,
      nextCursor: out.nextCursor,
      after,
      output: out.output,
      chunks: out.chunks,
      truncated: out.truncated,
      reset: out.reset,
      droppedBefore: out.droppedBefore,
      earliestSeq: out.earliestSeq,
      bufferBytes: this.totalBytes,
      cumulativeOutputBytes: this.cumulativeBytes,
      cols: this.cols,
      rows: this.rows,
      cwd: this.cwd,
      cwdRelative: this.cwdRelative,
      pid: this.pid,
      createdAt: this.createdAt,
      startedAt: this.startedAt,
      updatedAt: this.updatedAt,
      lastActivityAt: this.lastActivityAt,
      exitedAt: this.exitedAt,
      closedAt: this.closedAt,
      exitCode: this.exitCode,
      signal: this.signal,
      exitReason: this.exitReason,
      errorMessage: this.errorMessage,
      stale: false,
      capabilities,
    }
  }
}

export class StudioTerminalRuntime {
  private readonly db: RelayDatabase
  private readonly events: Pick<EventBus, 'emit'> | undefined
  private readonly options: Required<Omit<TerminalRuntimeOptions, 'disablePty'>> & { disablePty: boolean }
  private readonly sessions = new Map<string, TerminalSession>()
  private shuttingDown = false
  private shutdownPromise: Promise<void> | null = null

  constructor(deps: {
    db: RelayDatabase
    events?: Pick<EventBus, 'emit'>
    options?: TerminalRuntimeOptions
  }) {
    this.db = deps.db
    this.events = deps.events
    const options = deps.options ?? {}
    this.options = {
      idleTimeoutMs:
        options.idleTimeoutMs ??
        envPositiveInt('RELAY_STUDIO_TERMINAL_IDLE_TIMEOUT_MS', DEFAULT_IDLE_TIMEOUT_MS, 0, 24 * 60 * 60_000),
      maxLifetimeMs:
        options.maxLifetimeMs ??
        envPositiveInt('RELAY_STUDIO_TERMINAL_MAX_LIFETIME_MS', DEFAULT_MAX_LIFETIME_MS, 0, 24 * 60 * 60_000),
      maxOutputBytes:
        options.maxOutputBytes ??
        envPositiveInt('RELAY_STUDIO_TERMINAL_MAX_OUTPUT_BYTES', DEFAULT_MAX_OUTPUT_BYTES, 1024, 8 * 1024 * 1024),
      maxChunks: options.maxChunks ?? DEFAULT_MAX_CHUNKS,
      maxActiveSessions: options.maxActiveSessions ?? DEFAULT_MAX_ACTIVE_SESSIONS,
      disablePty: options.disablePty ?? false,
    }
  }

  async create(conversationId: string, input: CreateTerminalInput): Promise<TerminalSnapshot> {
    if (this.shuttingDown) {
      throw new ApiError(
        503,
        'SERVICE_SHUTTING_DOWN',
        '服务正在关闭，不能新建终端。',
        'The service is shutting down and cannot create a terminal.',
      )
    }
    const binding = await this.resolveBinding(conversationId, input)
    if (input.hostId) this.rejectSshHost(input.hostId)
    const shell = resolveShell(input.shell, process.platform)
    const cols = positiveInt(input.cols, 100, 1, 500, 'cols')
    const rows = positiveInt(input.rows, 30, 1, 200, 'rows')
    const cwdInfo = resolveRelativeCwd(binding.baseRoot, input.cwd)
    const activeCount = [...this.sessions.values()].filter(
      (session) => session.state === 'running' || session.state === 'exiting',
    ).length
    if (activeCount >= this.options.maxActiveSessions) {
      throw new ApiError(
        409,
        'RESOURCE_IN_USE',
        `同时运行中的终端已达上限（${this.options.maxActiveSessions}）。请先关闭不用的终端。`,
        `The active terminal limit (${this.options.maxActiveSessions}) has been reached.`,
        { maxActiveSessions: this.options.maxActiveSessions },
      )
    }

    const id = makeId('TRM')
    const scope: TerminalScope = {
      conversationId,
      ...(binding.spaceId ? { spaceId: binding.spaceId } : {}),
      ...(binding.projectId ? { projectId: binding.projectId } : {}),
      ...(binding.worktreeId ? { worktreeId: binding.worktreeId } : {}),
    }
    const env = buildChildEnv('pipe')
    const ptyLookup = loadNodePty(this.options.disablePty)
    const ptyModule = ptyLookup.module
    let fallbackReason: string | null = ptyModule ? null : ptyLookup.reason
    let backend: TerminalBackend = 'pipe'
    let ptyProcess: PtyProcess | null = null
    let child: ChildProcessWithoutNullStreams | null = null
    let spawnError: Error | null = null

    if (ptyModule) {
      try {
        const ptyEnv = buildChildEnv('pty')
        ptyProcess = ptyModule.spawn(shell.executable, shell.args, {
          name: 'xterm-256color',
          cols,
          rows,
          cwd: cwdInfo.cwd,
          env: ptyEnv,
        })
        backend = 'pty'
      } catch (error) {
        fallbackReason = `node-pty 启动失败：${(error as Error).message}`
        ptyProcess = null
      }
    }
    if (!ptyProcess) {
      try {
        child = spawn(shell.executable, shell.args, {
          cwd: cwdInfo.cwd,
          env,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          shell: false,
          detached: process.platform !== 'win32',
        }) as ChildProcessWithoutNullStreams
      } catch (error) {
        spawnError = error as Error
      }
    }
    if (spawnError || (!child && !ptyProcess)) {
      throw new ApiError(
        422,
        'CAPABILITY_UNSUPPORTED',
        `无法启动 shell ${shell.shell}：${spawnError?.message ?? '未知错误'}`,
        `Failed to start shell ${shell.shell}.`,
        { shell: shell.shell, executable: shell.executable },
      )
    }

    const session = new TerminalSession({
      id,
      conversationId,
      projectId: binding.projectId,
      worktreeId: binding.worktreeId,
      scope,
      shell: shell.shell,
      executable: shell.executable,
      args: shell.args,
      cwd: cwdInfo.cwd,
      cwdRelative: cwdInfo.relative,
      cols,
      rows,
      backend,
      fallbackReason,
      child,
      ptyProcess,
      idleTimeoutMs: this.options.idleTimeoutMs,
      maxLifetimeMs: this.options.maxLifetimeMs,
      maxOutputBytes: this.options.maxOutputBytes,
      maxChunks: this.options.maxChunks,
    })

    try {
      await session.ready
    } catch (error) {
      await session.close('spawn_error').catch(() => undefined)
      throw new ApiError(
        422,
        'CAPABILITY_UNSUPPORTED',
        `无法启动 shell ${shell.shell}：${(error as Error).message}`,
        `Failed to start shell ${shell.shell}: ${(error as Error).message}`,
        { shell: shell.shell, executable: shell.executable },
      )
    }
    if (this.shuttingDown) {
      await session.close('server_shutdown').catch(() => undefined)
      throw new ApiError(
        503,
        'SERVICE_SHUTTING_DOWN',
        '服务正在关闭，终端未保留。',
        'The service is shutting down; the terminal was not kept.',
      )
    }

    const now = nowIso()
    try {
      this.db
        .prepare(
          `INSERT INTO studio_terminals(
            id, cid, scope_json, shell, host_id, state, seq, cols, rows, buffer, created_at, updated_at, closed_at
          ) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          conversationId,
          JSON.stringify(scope),
          shell.shell,
          session.state,
          session.actionSeq,
          session.cols,
          session.rows,
          session.bufferTail(),
          session.createdAt,
          now,
          session.closedAt,
        )
    } catch (error) {
      await session.close('persistence_error').catch(() => undefined)
      throw error
    }
    this.sessions.set(id, session)
    session.onFinalized = (finished) => {
      this.persist(finished)
      this.emitToolUpdated(finished)
    }
    if (session.state !== 'running') {
      this.persist(session)
      this.emitToolUpdated(session)
    } else {
      this.emitToolUpdated(session)
    }
    return session.snapshot(0)
  }

  get(conversationId: string, terminalId: string, query: TerminalGetInput = {}): TerminalSnapshot {
    requireStudioConversationRow(this.db, conversationId)
    if (query.after !== undefined && query.cursor !== undefined && query.after !== query.cursor) {
      throw validationError(
        'after 与 cursor 不能同时给出不同的值。',
        'after and cursor cannot disagree when both are provided.',
      )
    }
    const after = query.after ?? query.cursor ?? 0
    if (!Number.isInteger(after) || after < 0) {
      throw validationError('after 必须是非负整数。', 'after must be a non-negative integer.', { after })
    }
    const session = this.sessions.get(terminalId)
    if (session) {
      if (session.conversationId !== conversationId) throw notFound('终端', terminalId)
      return session.snapshot(after)
    }
    const row = this.db
      .prepare('SELECT * FROM studio_terminals WHERE id = ? AND cid = ?')
      .get(terminalId, conversationId) as unknown as StudioTerminalRow | undefined
    if (!row) throw notFound('终端', terminalId)
    // A row without an in-memory process is either from a previous server
    // lifetime or otherwise unreachable. Never claim it is running.
    const capabilities = buildCapabilities('pipe', process.platform, '该句柄来自已结束或无活动进程的历史记录。')
    return {
      terminalId: row.id,
      conversationId: row.cid,
      projectId: this.scopeProjectId(row.scope_json),
      worktreeId: this.scopeWorktreeId(row.scope_json),
      scope: this.parseScope(row.scope_json, row.cid),
      shell: row.shell as TerminalShell,
      backend: 'pipe',
      pty: false,
      state: 'closed',
      seq: Number(row.seq),
      cursor: 0,
      nextCursor: 0,
      after,
      output: '',
      chunks: [],
      truncated: false,
      reset: after > 0,
      droppedBefore: 0,
      earliestSeq: null,
      bufferBytes: 0,
      cumulativeOutputBytes: 0,
      cols: Number(row.cols),
      rows: Number(row.rows),
      cwd: '',
      cwdRelative: '',
      pid: null,
      createdAt: row.created_at,
      startedAt: row.created_at,
      updatedAt: row.updated_at,
      lastActivityAt: row.updated_at,
      exitedAt: row.closed_at,
      closedAt: row.closed_at,
      exitCode: null,
      signal: null,
      exitReason: 'session_unavailable',
      errorMessage: null,
      stale: true,
      capabilities,
    }
  }

  async action(conversationId: string, terminalId: string, input: TerminalActionInput): Promise<TerminalActionResult> {
    requireStudioConversationRow(this.db, conversationId)
    const session = this.requireSession(conversationId, terminalId)
    if (!Number.isInteger(input.seq) || input.seq < 0) {
      throw validationError('seq 必须是非负整数。', 'seq must be a non-negative integer.', { seq: input.seq })
    }
    if (input.seq !== session.actionSeq) {
      throw versionConflict('终端输入序号已过期。', 'The terminal sequence is stale.', {
        terminalId,
        expectedSeq: input.seq,
        currentSeq: session.actionSeq,
      })
    }

    if (input.action === 'input') {
      if (typeof input.data !== 'string') {
        throw validationError('input 动作需要 data。', 'The input action requires data.', { field: 'data' })
      }
      if (Buffer.byteLength(input.data, 'utf8') > MAX_INPUT_BYTES) {
        throw validationError('input data 超过 8192 字节上限。', 'input data exceeds the 8192 byte limit.', {
          field: 'data',
        })
      }
      if (session.state !== 'running') {
        throw invalidState('终端已结束或正在关闭，不能继续输入。', 'The terminal is not running and cannot accept input.', {
          terminalId,
          state: session.state,
        })
      }
      session.write(input.data)
      session.bumpSeq()
      this.persist(session)
      this.emitToolUpdated(session)
      return this.actionResult(session, input, true)
    }

    if (input.action === 'resize') {
      if (input.cols === undefined && input.rows === undefined) {
        throw validationError('resize 动作需要 cols 或 rows。', 'The resize action requires cols or rows.')
      }
      if (session.state !== 'running') {
        throw invalidState('终端已结束或正在关闭，不能调整大小。', 'The terminal is not running and cannot be resized.', {
          terminalId,
          state: session.state,
        })
      }
      const cols = positiveInt(input.cols, session.cols, 1, 500, 'cols')
      const rows = positiveInt(input.rows, session.rows, 1, 200, 'rows')
      const applied = session.resize(cols, rows)
      session.bumpSeq()
      this.persist(session)
      this.emitToolUpdated(session)
      const capabilities = buildCapabilities(session.backend, process.platform, session.fallbackReason)
      const result = this.actionResult(session, input, true)
      result.resize = {
        applied,
        supported: capabilities.resize.supported,
        signals: capabilities.resize.signals,
        note: capabilities.resize.note,
      }
      return result
    }

    if (input.action === 'interrupt') {
      if (session.state !== 'running') {
        throw invalidState('终端已结束或正在关闭，不能中断。', 'The terminal is not running and cannot be interrupted.', {
          terminalId,
          state: session.state,
        })
      }
      session.bumpSeq()
      const handled = await session.interrupt()
      // A finalized child already triggered onFinalized (persist + event).
      if (!session.isFinalized()) {
        this.persist(session)
        this.emitToolUpdated(session)
      }
      const capabilities = buildCapabilities(session.backend, process.platform, session.fallbackReason)
      const result = this.actionResult(session, input, handled.applied)
      result.interrupt = {
        applied: handled.applied,
        mode: handled.mode,
        signal: handled.signal,
        signals: capabilities.interrupt.signals,
        note: capabilities.interrupt.note,
      }
      return result
    }

    if (input.action === 'close') {
      if (session.state === 'closed') {
        return this.actionResult(session, input, false)
      }
      const wasFinalized = session.isFinalized()
      session.bumpSeq()
      await session.close('closed')
      if (wasFinalized) {
        this.persist(session)
        this.emitToolUpdated(session)
      }
      return this.actionResult(session, input, true)
    }

    throw validationError('未知的终端动作。', 'Unknown terminal action.', { action: input.action })
  }

  async close(conversationId: string, terminalId: string, expectedSeq?: number): Promise<TerminalActionResult> {
    requireStudioConversationRow(this.db, conversationId)
    const session = this.sessions.get(terminalId)
    if (!session) {
      const row = this.db
        .prepare('SELECT * FROM studio_terminals WHERE id = ? AND cid = ?')
        .get(terminalId, conversationId) as unknown as StudioTerminalRow | undefined
      if (!row) throw notFound('终端', terminalId)
      if (expectedSeq !== undefined && expectedSeq !== Number(row.seq)) {
        throw versionConflict('终端输入序号已过期。', 'The terminal sequence is stale.', {
          terminalId,
          expectedSeq,
          currentSeq: Number(row.seq),
        })
      }
      if (row.state !== 'closed') {
        const now = nowIso()
        this.db
          .prepare('UPDATE studio_terminals SET state = ?, updated_at = ?, closed_at = ? WHERE id = ? AND cid = ?')
          .run('closed', now, now, terminalId, conversationId)
      }
      return {
        terminalId,
        conversationId,
        action: 'close',
        applied: false,
        state: 'closed',
        seq: Number(row.seq),
        cursor: 0,
        nextCursor: 0,
        cols: Number(row.cols),
        rows: Number(row.rows),
        pty: false,
        capabilities: buildCapabilities('pipe', process.platform, '该句柄来自已结束或无活动进程的历史记录。'),
        exitCode: null,
        signal: null,
        exitReason: 'session_unavailable',
        closedAt: row.closed_at ?? nowIso(),
      }
    }
    if (session.conversationId !== conversationId) throw notFound('终端', terminalId)
    if (expectedSeq !== undefined && expectedSeq !== session.actionSeq) {
      throw versionConflict('终端输入序号已过期。', 'The terminal sequence is stale.', {
        terminalId,
        expectedSeq,
        currentSeq: session.actionSeq,
      })
    }
    if (session.state === 'closed') {
      return this.actionResult(session, { seq: expectedSeq ?? session.actionSeq, action: 'close' }, false)
    }
    const wasFinalized = session.isFinalized()
    session.bumpSeq()
    await session.close('closed')
    if (wasFinalized) {
      this.persist(session)
      this.emitToolUpdated(session)
    }
    return this.actionResult(session, { seq: expectedSeq ?? session.actionSeq, action: 'close' }, true)
  }

  async shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise
    this.shuttingDown = true
    this.shutdownPromise = (async () => {
      const running = [...this.sessions.values()]
      await Promise.allSettled(
        running.map(async (session) => {
          if (session.state === 'closed') return
          await session.close('server_shutdown')
          this.persist(session)
        }),
      )
    })()
    return this.shutdownPromise
  }

  private requireSession(conversationId: string, terminalId: string): TerminalSession {
    const session = this.sessions.get(terminalId)
    if (!session) {
      const row = this.db
        .prepare('SELECT id FROM studio_terminals WHERE id = ? AND cid = ?')
        .get(terminalId, conversationId) as { id: string } | undefined
      if (!row) throw notFound('终端', terminalId)
      throw invalidState('终端会话已结束或不可用，请重新创建终端。', 'This terminal session is no longer available; create a new terminal.', {
        terminalId,
      })
    }
    if (session.conversationId !== conversationId) throw notFound('终端', terminalId)
    return session
  }

  private actionResult(
    session: TerminalSession,
    input: TerminalActionInput,
    applied: boolean,
  ): TerminalActionResult {
    const capabilities = buildCapabilities(session.backend, process.platform, session.fallbackReason)
    const cursor = session.lastCursor()
    return {
      terminalId: session.id,
      conversationId: session.conversationId,
      action: input.action,
      applied,
      state: session.state,
      seq: session.actionSeq,
      cursor,
      nextCursor: cursor,
      cols: session.cols,
      rows: session.rows,
      pty: session.backend === 'pty',
      capabilities,
      exitCode: session.exitCode,
      signal: session.signal,
      exitReason: session.exitReason,
      closedAt: session.closedAt,
    }
  }

  private rejectSshHost(hostId: string): void {
    const table = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'studio_ssh_hosts'")
      .get() as { name: string } | undefined
    if (table) {
      const host = this.db.prepare('SELECT id FROM studio_ssh_hosts WHERE id = ?').get(hostId) as
        | { id: string }
        | undefined
      if (!host) throw notFound('SSH 主机', hostId)
    }
    throw new ApiError(
      422,
      'CAPABILITY_UNSUPPORTED',
      '暂不支持 SSH 终端；当前仅支持本机本地终端（默认主目录，或绑定会话成员项目/受控工作树）。',
      'SSH terminals are not supported; only local terminals (home by default, or a conversation project/controlled worktree) are available.',
      { hostId },
    )
  }

  private async resolveBinding(conversationId: string, input: CreateTerminalInput): Promise<ResolvedBinding> {
    requireStudioConversationRow(this.db, conversationId)
    const conversation = this.db
      .prepare('SELECT id, state FROM work_conversations WHERE id = ?')
      .get(conversationId) as { id: string; state: string } | undefined
    if (!conversation) throw notFound('会话', conversationId)
    if (conversation.state !== 'active' && conversation.state !== 'paused') {
      throw new ApiError(
        409,
        'CONVERSATION_READ_ONLY',
        '会话已取消或归档，不能创建终端。',
        'The conversation is read-only and cannot create a terminal.',
        { conversationId, state: conversation.state },
      )
    }
    if (input.scope && input.scope.conversationId !== conversationId) {
      throw validationError(
        'scope.conversationId 与请求路径中的会话不一致。',
        'scope.conversationId does not match the conversation in the request path.',
        { conversationId, scopeConversationId: input.scope.conversationId },
      )
    }
    const scopeProjectId = input.scope?.projectId
    if (scopeProjectId && input.projectId && scopeProjectId !== input.projectId) {
      throw validationError('scope.projectId 与 projectId 不一致。', 'scope.projectId and projectId disagree.')
    }
    const projectId = scopeProjectId ?? input.projectId
    const scopeWorktreeId = input.scope?.worktreeId
    if (scopeWorktreeId && input.worktreeId && scopeWorktreeId !== input.worktreeId) {
      throw validationError('scope.worktreeId 与 worktreeId 不一致。', 'scope.worktreeId and worktreeId disagree.')
    }
    const worktreeId = scopeWorktreeId ?? input.worktreeId ?? null
    const spaceId = input.scope?.spaceId ?? null

    if (input.useProjectRoot && worktreeId) {
      throw validationError('请只选择一个工作树。', 'Specify either useProjectRoot or a worktreeId.')
    }
    if (!projectId) {
      if (worktreeId || input.useProjectRoot) {
        throw validationError(
          '绑定工作树时必须指定 projectId。',
          'projectId is required when binding a worktree.',
          { field: 'projectId' },
        )
      }
      let homeRoot: string
      try {
        homeRoot = fs.realpathSync.native(path.resolve(os.homedir()))
        if (!fs.statSync(homeRoot).isDirectory()) throw new Error('not a directory')
      } catch {
        throw new ApiError(
          422,
          'CAPABILITY_UNSUPPORTED',
          '无法解析本机主目录，不能启动本机终端。请选择会话成员项目。',
          'The local home directory is unavailable; select a conversation member project instead.',
          { field: 'projectId' },
        )
      }
      const scope: TerminalScope = {
        conversationId,
        ...(spaceId ? { spaceId } : {}),
      }
      return {
        conversationId,
        spaceId,
        projectId: null,
        worktreeId: null,
        baseRoot: homeRoot,
        cwd: homeRoot,
        cwdRelative: '',
        scope,
      }
    }

    const { project } = requireMemberProject(this.db, conversationId, projectId)
    const checkout = worktreeId || input.useProjectRoot ? null : conversationProject(this.db, conversationId, projectId)
    if (checkout) checkWorkspaceLocation(checkout, input.expectedLocationId)
    const selectedId = worktreeId ?? (checkout?.rootKind === 'project_root' ? null : checkout?.worktreeId)

    let projectRoot: string
    try {
      projectRoot = fs.realpathSync.native(path.resolve(project.path))
      if (!fs.statSync(projectRoot).isDirectory()) throw new Error('not a directory')
    } catch {
      throw new ApiError(
        422,
        'CAPABILITY_UNSUPPORTED',
        '会话成员项目的目录不存在或不可用。',
        'The conversation member project directory is missing or unavailable.',
        { conversationId, projectId },
      )
    }

    let baseRoot = projectRoot
    let boundWorktreeId: string | null = null
    if (selectedId) {
      const resolved = await this.resolveControlledWorktree(
        conversationId,
        projectId,
        selectedId,
        project,
        projectRoot,
      )
      baseRoot = resolved.root
      boundWorktreeId = selectedId
      if (checkout) checkWorkspaceLocation(conversationProject(this.db, conversationId, projectId), checkout.locationId)
    }
    const scope: TerminalScope = {
      conversationId,
      ...(spaceId ? { spaceId } : {}),
      projectId,
      ...(boundWorktreeId ? { worktreeId: boundWorktreeId } : {}),
    }
    return {
      conversationId,
      spaceId,
      projectId,
      worktreeId: boundWorktreeId,
      baseRoot,
      cwd: baseRoot,
      cwdRelative: '',
      scope,
    }
  }

  private async resolveControlledWorktree(
    conversationId: string,
    projectId: string,
    worktreeId: string,
    project: ProjectRow,
    projectRoot: string,
  ): Promise<{ root: string }> {
    let candidate: string | null = null
    const binding = this.db
      .prepare(
        `SELECT worktree_path FROM harness_bindings
         WHERE id = ? AND work_conversation_id = ? AND project_id = ?
           AND worktree_path IS NOT NULL AND worktree_path <> ''`,
      )
      .get(worktreeId, conversationId, projectId) as { worktree_path: string } | undefined
    if (binding?.worktree_path) candidate = binding.worktree_path
    if (!candidate) {
      const run = this.db
        .prepare(
          `SELECT worktree FROM runs
           WHERE id = ? AND project_id = ? AND worktree <> ''
             AND (work_conversation_id = ? OR id IN (
               SELECT run_id FROM run_attempts WHERE work_conversation_id = ?
             ))
           LIMIT 1`,
        )
        .get(worktreeId, projectId, conversationId, conversationId) as { worktree: string } | undefined
      if (run?.worktree) candidate = run.worktree
    }
    if (!candidate) {
      const attempt = this.db
        .prepare(
          `SELECT worktree FROM run_attempts
           WHERE id = ? AND project_id = ? AND work_conversation_id = ? AND worktree <> ''
           LIMIT 1`,
        )
        .get(worktreeId, projectId, conversationId) as { worktree: string } | undefined
      if (attempt?.worktree) candidate = attempt.worktree
    }
    if (!candidate) {
      // Studio local worktree management exposes linked worktrees discovered
      // from the real `git worktree list`. Only those listed, controlled paths
      // are accepted; arbitrary paths are never resolved from the request.
      let entry: GitWorktreeEntry | undefined
      try {
        const entries = await readGitWorktreeList(projectRoot)
        entry = entries.find(
          (item) => !item.isMain && worktreeIdForPath(item.realPath) === worktreeId,
        )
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
        throw terminalPathError('工作树不在当前会话的受控范围内。', 'The worktree is not controlled by this conversation.', {
          conversationId,
          projectId,
          worktreeId,
        })
      }
      candidate = entry.realPath
    }
    let real: string
    try {
      real = fs.realpathSync.native(path.resolve(candidate))
      if (!fs.statSync(real).isDirectory()) throw new Error('not a directory')
    } catch {
      throw terminalPathError('受控工作树目录不存在或不可用。', 'The controlled worktree directory is missing or unavailable.', {
        conversationId,
        projectId,
        worktreeId,
      })
    }
    const rawRoot = project.worktree_root?.trim()
    let allowedRoot: string | null = null
    if (rawRoot) {
      try {
        allowedRoot = fs.realpathSync.native(path.resolve(rawRoot))
      } catch {
        allowedRoot = null
      }
    }
    if (
      !allowedRoot ||
      !isInside(allowedRoot, real) ||
      samePath(allowedRoot, real, process.platform) ||
      samePath(projectRoot, real, process.platform) ||
      isInside(projectRoot, real)
    ) {
      throw terminalPathError('受控工作树必须位于项目 worktree_root 之内，且不能是项目根目录。', 'The controlled worktree must be inside the project worktree_root and cannot be the project root.', {
        conversationId,
        projectId,
        worktreeId,
      })
    }
    return { root: real }
  }

  private persist(session: TerminalSession): void {
    try {
      this.db
        .prepare(
          `UPDATE studio_terminals
           SET scope_json = ?, shell = ?, state = ?, seq = ?, cols = ?, rows = ?, buffer = ?, updated_at = ?, closed_at = ?
           WHERE id = ? AND cid = ?`,
        )
        .run(
          JSON.stringify(session.scope),
          session.shell,
          session.state,
          session.actionSeq,
          session.cols,
          session.rows,
          session.bufferTail(),
          nowIso(),
          session.closedAt,
          session.id,
          session.conversationId,
        )
    } catch {
      // Persistence is best-effort while a live session is authoritative.
    }
  }

  private emitToolUpdated(session: TerminalSession): void {
    try {
      this.events?.emit(
        'studio.tool.updated',
        {
          conversationId: session.conversationId,
          toolId: session.id,
          state: session.state,
          revision: session.actionSeq,
        },
        { conversationId: session.conversationId },
      )
    } catch {
      // Event delivery must not break terminal operations.
    }
  }

  private parseScope(json: string, conversationId: string): TerminalScope {
    try {
      const parsed = JSON.parse(json) as Partial<TerminalScope>
      return {
        conversationId: typeof parsed.conversationId === 'string' ? parsed.conversationId : conversationId,
        ...(typeof parsed.spaceId === 'string' ? { spaceId: parsed.spaceId } : {}),
        ...(typeof parsed.projectId === 'string' ? { projectId: parsed.projectId } : {}),
        ...(typeof parsed.worktreeId === 'string' ? { worktreeId: parsed.worktreeId } : {}),
      }
    } catch {
      return { conversationId }
    }
  }

  private scopeProjectId(json: string): string | null {
    try {
      const parsed = JSON.parse(json) as { projectId?: unknown }
      return typeof parsed.projectId === 'string' && parsed.projectId ? parsed.projectId : null
    } catch {
      return null
    }
  }

  private scopeWorktreeId(json: string): string | null {
    try {
      const parsed = JSON.parse(json) as { worktreeId?: unknown }
      return typeof parsed.worktreeId === 'string' ? parsed.worktreeId : null
    } catch {
      return null
    }
  }
}

/** Additive table used by the terminal runtime when tools.ts has not created it yet. */
export function ensureStudioTerminalSchema(db: RelayDatabase): void {
  db.exec(`
CREATE TABLE IF NOT EXISTS studio_terminals (
  id TEXT PRIMARY KEY,
  cid TEXT NOT NULL,
  scope_json TEXT NOT NULL,
  shell TEXT NOT NULL,
  host_id TEXT,
  state TEXT NOT NULL,
  seq INTEGER NOT NULL DEFAULT 0,
  cols INTEGER NOT NULL DEFAULT 80,
  rows INTEGER NOT NULL DEFAULT 24,
  buffer TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  closed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_studio_terminals_cid
  ON studio_terminals(cid, created_at, id);
`)
}
