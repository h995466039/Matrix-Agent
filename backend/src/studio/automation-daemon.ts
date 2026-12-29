import fs from 'node:fs'
import path from 'node:path'
import { spawn, type SpawnOptions } from 'node:child_process'
import type { RuntimeEnvironment } from '../env.js'
import { nowIso } from '../util.js'

export const STUDIO_DAEMON_ENV = 'RELAY_STUDIO_DAEMON'
export const STUDIO_DAEMON_PORT_ENV = 'RELAY_STUDIO_DAEMON_PORT'
export const STUDIO_RESIDENT_DAEMON_SETTING = 'automation_resident_daemon_enabled'
export const STUDIO_DAEMON_DEFAULT_PORT = 4089

export interface ResidentDaemonStatus {
  enabled: boolean
  running: boolean
  pid: number | null
  port: number | null
  startedAt: string | null
  stateFile: string
  logFile: string
  lastError: string | null
  isDaemonProcess: boolean
}

interface DaemonStateFile {
  pid: number
  port: number
  startedAt: string
  logFile?: string
}

interface DaemonChild {
  pid?: number
  unref: () => void
  once?: (event: string, listener: (...args: unknown[]) => void) => unknown
  kill?: (signal?: NodeJS.Signals | number) => boolean
}

export interface StudioAutomationDaemonOptions {
  env: Pick<
    RuntimeEnvironment,
    | 'backendRoot'
    | 'dataDir'
    | 'databasePath'
    | 'logsDir'
    | 'worktreesRoot'
    | 'artifactsDir'
    | 'tempDir'
    | 'webDir'
    | 'authToken'
  >
  /** Test seams. */
  spawnProcess?: (command: string, args: string[], options: SpawnOptions) => DaemonChild
  isAlive?: (pid: number) => boolean
  killProcess?: (pid: number, signal: NodeJS.Signals) => void
  healthCheck?: (port: number) => Promise<boolean>
  now?: () => string
  startupWaitMs?: number
  pollIntervalMs?: number
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function defaultIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

function defaultKill(pid: number, signal: NodeJS.Signals): void {
  process.kill(pid, signal)
}

async function defaultHealthCheck(port: number): Promise<boolean> {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return false
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/v1/health`, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(600),
    })
    await response.body?.cancel().catch(() => {})
    return response.ok
  } catch {
    return false
  }
}

function resolveDaemonPort(envPort?: number): number {
  const raw = process.env[STUDIO_DAEMON_PORT_ENV]
  const parsed = raw !== undefined && raw.trim() !== '' ? Number(raw) : NaN
  if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 65535) return Math.trunc(parsed)
  if (Number.isFinite(envPort) && envPort && envPort >= 1 && envPort <= 65535) {
    return envPort === STUDIO_DAEMON_DEFAULT_PORT
      ? STUDIO_DAEMON_DEFAULT_PORT + 1
      : STUDIO_DAEMON_DEFAULT_PORT
  }
  return STUDIO_DAEMON_DEFAULT_PORT
}

function resolveServerEntry(backendRoot: string): { command: string; args: string[] } | null {
  const distEntry = path.join(backendRoot, 'dist', 'server.js')
  if (fs.existsSync(distEntry)) return { command: process.execPath, args: [distEntry] }
  const srcEntry = path.join(backendRoot, 'src', 'server.ts')
  if (fs.existsSync(srcEntry)) {
    return { command: process.execPath, args: ['--import', 'tsx', srcEntry] }
  }
  return null
}

export function isStudioDaemonProcess(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env[STUDIO_DAEMON_ENV] ?? '').trim() === '1'
}

/**
 * Controls the optional detached automation daemon. The daemon is a separate
 * Matrix backend process bound to a dedicated loopback port that shares the
 * same SQLite database, so scheduled automations keep running after the desktop
 * window/backend exits. DB-level dispatch claims keep the UI process and the
 * daemon from launching the same scheduled run twice.
 */
export class StudioAutomationDaemonController {
  private readonly env: StudioAutomationDaemonOptions['env']
  private readonly spawnProcess: NonNullable<StudioAutomationDaemonOptions['spawnProcess']>
  private readonly isAlive: NonNullable<StudioAutomationDaemonOptions['isAlive']>
  private readonly killProcess: NonNullable<StudioAutomationDaemonOptions['killProcess']>
  private readonly healthCheck: NonNullable<StudioAutomationDaemonOptions['healthCheck']>
  private readonly now: () => string
  private readonly startupWaitMs: number
  private readonly pollIntervalMs: number
  private readonly stateFile: string
  private readonly logFile: string
  private lastError: string | null = null

  constructor(options: StudioAutomationDaemonOptions) {
    this.env = options.env
    this.spawnProcess =
      options.spawnProcess ??
      ((command, args, spawnOptions) => spawn(command, args, spawnOptions))
    this.isAlive = options.isAlive ?? defaultIsAlive
    this.killProcess = options.killProcess ?? defaultKill
    this.healthCheck = options.healthCheck ?? defaultHealthCheck
    this.now = options.now ?? nowIso
    this.startupWaitMs = options.startupWaitMs ?? 6_000
    this.pollIntervalMs = options.pollIntervalMs ?? 120
    this.stateFile = path.join(this.env.dataDir, 'studio-automation-daemon.json')
    this.logFile = path.join(this.env.logsDir, 'studio-automation-daemon.log')
  }

  private daemonPort(): number {
    return resolveDaemonPort()
  }

  private readState(): DaemonStateFile | null {
    try {
      const raw = fs.readFileSync(this.stateFile, 'utf8')
      const parsed = JSON.parse(raw) as Partial<DaemonStateFile>
      if (
        !parsed ||
        typeof parsed.pid !== 'number' ||
        !Number.isInteger(parsed.pid) ||
        parsed.pid <= 0 ||
        typeof parsed.port !== 'number' ||
        !Number.isInteger(parsed.port) ||
        parsed.port <= 0 ||
        typeof parsed.startedAt !== 'string'
      ) {
        return null
      }
      return {
        pid: parsed.pid,
        port: parsed.port,
        startedAt: parsed.startedAt,
        ...(typeof parsed.logFile === 'string' ? { logFile: parsed.logFile } : {}),
      }
    } catch {
      return null
    }
  }

  private removeState(): void {
    try {
      fs.rmSync(this.stateFile, { force: true })
    } catch {
      // Best effort cleanup.
    }
  }

  status(enabled: boolean): ResidentDaemonStatus {
    const state = this.readState()
    const alive = state ? this.isAlive(state.pid) : false
    if (state && !alive) this.removeState()
    return {
      enabled,
      running: Boolean(state && alive),
      pid: state && alive ? state.pid : null,
      port: state && alive ? state.port : null,
      startedAt: state && alive ? state.startedAt : null,
      stateFile: this.stateFile,
      logFile: this.logFile,
      lastError: this.lastError,
      isDaemonProcess: isStudioDaemonProcess(),
    }
  }

  private async waitHealthy(port: number, pid: number | null): Promise<boolean> {
    const deadline = Date.now() + this.startupWaitMs
    for (;;) {
      if (await this.healthCheck(port)) return true
      if (pid !== null && !this.isAlive(pid)) return false
      if (Date.now() >= deadline) return false
      await sleep(this.pollIntervalMs)
    }
  }

  async start(enabled = true): Promise<ResidentDaemonStatus> {
    if (isStudioDaemonProcess()) return this.status(enabled)
    const existing = this.status(enabled)
    if (existing.running) return existing
    this.lastError = null
    const entry = resolveServerEntry(this.env.backendRoot)
    if (!entry) {
      this.lastError = '无法定位后端服务入口（请先构建 backend/dist/server.js）。'
      return this.status(enabled)
    }
    const port = this.daemonPort()
    const startedAt = this.now()
    try {
      fs.mkdirSync(this.env.dataDir, { recursive: true })
      fs.mkdirSync(this.env.logsDir, { recursive: true })
    } catch {
      // Directory preparation failures surface through spawn/health below.
    }
    let logFd: number | null = null
    try {
      logFd = fs.openSync(this.logFile, 'a')
    } catch {
      logFd = null
    }
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      [STUDIO_DAEMON_ENV]: '1',
      [STUDIO_DAEMON_PORT_ENV]: String(port),
      RELAY_HOST: '127.0.0.1',
      RELAY_PORT: String(port),
      RELAY_DATA_DIR: this.env.dataDir,
      RELAY_DB_PATH: this.env.databasePath,
      RELAY_ARTIFACTS_DIR: this.env.artifactsDir,
      RELAY_LOGS_DIR: this.env.logsDir,
      RELAY_TMP_DIR: this.env.tempDir,
      RELAY_WORKTREES_ROOT: this.env.worktreesRoot,
      RELAY_WEB_DIR: this.env.webDir,
    }
    if (this.env.authToken) childEnv.RELAY_AUTH_TOKEN = this.env.authToken
    let child: DaemonChild
    try {
      child = this.spawnProcess(entry.command, entry.args, {
        cwd: this.env.backendRoot,
        env: childEnv,
        detached: true,
        stdio: ['ignore', logFd ?? 'ignore', logFd ?? 'ignore'],
        windowsHide: true,
      })
    } catch (error) {
      this.lastError = `启动后台守护进程失败：${error instanceof Error ? error.message : String(error)}`
      if (logFd !== null) {
        try {
          fs.closeSync(logFd)
        } catch {
          // ignore
        }
      }
      return this.status(enabled)
    }
    if (logFd !== null) {
      try {
        fs.closeSync(logFd)
      } catch {
        // The child retains its duplicated handle.
      }
    }
    const pid = typeof child.pid === 'number' && child.pid > 0 ? child.pid : null
    child.once?.('error', () => {
      this.lastError = '后台守护进程启动出错，请查看日志。'
    })
    try {
      child.unref()
    } catch {
      // ignore
    }
    if (pid === null) {
      this.lastError = '后台守护进程未返回有效 PID。'
      return this.status(enabled)
    }
    const state: DaemonStateFile = {
      pid,
      port,
      startedAt,
      logFile: this.logFile,
    }
    try {
      fs.writeFileSync(this.stateFile, JSON.stringify(state, null, 2), 'utf8')
    } catch {
      this.lastError = '无法写入后台守护进程状态文件。'
      this.tryKill(pid)
      return this.status(enabled)
    }
    const healthy = await this.waitHealthy(port, pid)
    if (!healthy) {
      this.lastError = '后台守护进程未在预期时间内就绪，请查看守护日志。'
      this.tryKill(pid)
      this.removeState()
    }
    return this.status(enabled)
  }

  private tryKill(pid: number): void {
    try {
      this.killProcess(pid, 'SIGTERM')
    } catch {
      // Process may already be gone.
    }
  }

  async stop(enabled = false): Promise<ResidentDaemonStatus> {
    if (isStudioDaemonProcess()) return this.status(enabled)
    const state = this.readState()
    if (!state) return this.status(enabled)
    if (this.isAlive(state.pid)) {
      this.tryKill(state.pid)
      const deadline = Date.now() + 2_000
      while (this.isAlive(state.pid) && Date.now() < deadline) {
        await sleep(this.pollIntervalMs)
      }
      if (this.isAlive(state.pid)) {
        try {
          this.killProcess(state.pid, 'SIGKILL')
        } catch {
          // ignore
        }
      }
    }
    this.removeState()
    this.lastError = null
    return this.status(enabled)
  }

  async applySetting(enabled: boolean): Promise<ResidentDaemonStatus> {
    if (enabled) return this.start(true)
    return this.stop(false)
  }
}
