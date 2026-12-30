import crossSpawn from 'cross-spawn'
import type { ChildProcess } from 'node:child_process'

const SECRET_ENV_NAME = /(^|_)(?:API_?KEY|APIKEY|TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE_?KEY|ACCESS_?KEY|SECRET_?KEY|CREDENTIALS?|COOKIE|AUTHORIZATION)(_|$)/i
const DROPPED_ENV_PREFIXES = ['RELAY_', 'MATRIX_STUDIO_', 'MCP_', 'NPM_PACKAGE_']
const DROPPED_ENV_EXACT = new Set([
  'INIT_CWD',
  'NODE_OPTIONS',
  'NODE_PATH',
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_PAGER',
  'GIT_ASKPASS',
  'SSH_ASKPASS',
])

/**
 * Build the environment for an engine/helper subprocess. Control-plane tokens,
 * Studio provider credentials and generic secret-looking variables are never
 * inherited; credentials must come from the CLI's own local login/profile.
 * Test fixtures use the non-secret RELAY_FAKE_* tracing seam and keep it.
 */
export function sanitizeChildProcessEnv(
  source: NodeJS.ProcessEnv = process.env,
  options: { allow?: readonly string[] } = {},
): NodeJS.ProcessEnv {
  const allow = new Set((options.allow ?? []).map((key) => key.toUpperCase()))
  const secretValues = new Set<string>()
  for (const [key, value] of Object.entries(source)) {
    if (!value || value.length < 4) continue
    const upper = key.toUpperCase()
    if (upper.startsWith('RELAY_FAKE_')) continue
    const secretKey =
      upper.startsWith('MATRIX_STUDIO_KEY_') ||
      upper.startsWith('MATRIX_STUDIO_URL_') ||
      upper.startsWith('MATRIX_STUDIO_SYSTEM_ONE_URL_') ||
      SECRET_ENV_NAME.test(upper)
    if (secretKey) secretValues.add(value)
  }
  const child: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue
    const upper = key.toUpperCase()
    if (!allow.has(upper)) {
      if (DROPPED_ENV_EXACT.has(upper)) continue
      if (DROPPED_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix)) && !upper.startsWith('RELAY_FAKE_')) {
        continue
      }
      if (SECRET_ENV_NAME.test(upper)) continue
      if ([...secretValues].some((secret) => value.includes(secret))) continue
    }
    child[key] = value
  }
  return child
}

export interface KillPlanWindows {
  kind: 'windows-taskkill'
  command: 'taskkill'
  args: string[]
}

export interface KillPlanPosix {
  kind: 'posix-signal'
  pid: number
  signal: NodeJS.Signals
  processGroup: boolean
}

export type KillPlan = KillPlanWindows | KillPlanPosix

/**
 * Pure kill-plan builder used by both the runtime and unit tests. On Windows we
 * always delegate to `taskkill /T /F`; process.kill(-pid) is never used there.
 */
export function buildKillPlan(
  pid: number,
  platform: NodeJS.Platform = process.platform,
  signal: NodeJS.Signals = 'SIGTERM',
  processGroup = true,
): KillPlan {
  if (platform === 'win32') {
    return {
      kind: 'windows-taskkill',
      command: 'taskkill',
      args: ['/PID', String(pid), '/T', '/F'],
    }
  }
  return {
    kind: 'posix-signal',
    pid: processGroup ? -pid : pid,
    signal,
    processGroup,
  }
}

export async function terminateProcessTree(
  pid: number | undefined,
  options: {
    platform?: NodeJS.Platform
    processGroup?: boolean
    graceMs?: number
  } = {},
): Promise<void> {
  if (!pid || pid <= 0) return
  const platform = options.platform ?? process.platform
  const processGroup = options.processGroup ?? true
  const plan = buildKillPlan(pid, platform, 'SIGTERM', processGroup)
  if (plan.kind === 'windows-taskkill') {
    await new Promise<void>((resolve) => {
      const killer = crossSpawn(plan.command, plan.args, {
        shell: false,
        windowsHide: true,
        stdio: 'ignore',
      })
      const timeout = setTimeout(resolve, 4000)
      killer.once('error', () => {
        clearTimeout(timeout)
        resolve()
      })
      killer.once('close', () => {
        clearTimeout(timeout)
        resolve()
      })
    })
    return
  }

  try {
    process.kill(plan.pid, plan.signal)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
      // Continue to the escalate attempt; a process that no longer exists is fine.
    }
  }
  await new Promise((resolve) => setTimeout(resolve, Math.min(options.graceMs ?? 750, 5000)))
  const forcePlan = buildKillPlan(pid, platform, 'SIGKILL', processGroup)
  if (forcePlan.kind === 'posix-signal') {
    try {
      process.kill(forcePlan.pid, forcePlan.signal)
    } catch {
      // Already gone.
    }
  }
}

export interface LfDecoderOverflow {
  bytes: number
}

export class LfLineDecoder {
  private buffer = Buffer.alloc(0)
  private dropping = false
  private droppedBytes = 0

  constructor(private readonly maxLineBytes: number) {}

  push(chunk: Buffer): { lines: string[]; overflows: LfDecoderOverflow[] } {
    const lines: string[] = []
    const overflows: LfDecoderOverflow[] = []
    let remaining = chunk

    while (remaining.length > 0) {
      if (this.dropping) {
        const newline = remaining.indexOf(0x0a)
        if (newline === -1) {
          this.droppedBytes += remaining.length
          return { lines, overflows }
        }
        this.droppedBytes += newline
        remaining = remaining.subarray(newline + 1)
        overflows.push({ bytes: this.droppedBytes })
        this.droppedBytes = 0
        this.dropping = false
        continue
      }

      const newline = remaining.indexOf(0x0a)
      if (newline === -1) {
        this.buffer = Buffer.concat([this.buffer, remaining])
        if (this.buffer.length > this.maxLineBytes) {
          this.droppedBytes += this.buffer.length
          this.buffer = Buffer.alloc(0)
          this.dropping = true
        }
        return { lines, overflows }
      }

      const part = remaining.subarray(0, newline)
      remaining = remaining.subarray(newline + 1)
      const combined = this.buffer.length ? Buffer.concat([this.buffer, part]) : part
      this.buffer = Buffer.alloc(0)
      if (combined.length > this.maxLineBytes) {
        overflows.push({ bytes: combined.length })
        continue
      }
      lines.push(this.decodeLine(combined))
    }
    return { lines, overflows }
  }

  end(): { lines: string[]; overflows: LfDecoderOverflow[] } {
    const lines: string[] = []
    const overflows: LfDecoderOverflow[] = []
    if (this.dropping) {
      overflows.push({ bytes: this.droppedBytes })
      this.droppedBytes = 0
      this.dropping = false
      return { lines, overflows }
    }
    if (this.buffer.length > 0) {
      if (this.buffer.length <= this.maxLineBytes) lines.push(this.decodeLine(this.buffer))
      else overflows.push({ bytes: this.buffer.length })
      this.buffer = Buffer.alloc(0)
    }
    return { lines, overflows }
  }

  private decodeLine(buffer: Buffer): string {
    let line = buffer.toString('utf8')
    if (line.endsWith('\r')) line = line.slice(0, -1)
    return line
  }
}

export interface ManagedProcessExit {
  exitCode: number | null
  signal: NodeJS.Signals | null
  spawnErrorCode?: string
  spawnErrorMessage?: string
  stalled: boolean
  canceled: boolean
  lineOverflows: number
}

export interface ManagedProcessOptions {
  command: string
  args: string[]
  cwd: string
  env?: NodeJS.ProcessEnv
  stdin?: string
  stallTimeoutMs: number
  maxLineBytes: number
  onStdoutLine?: (line: string) => void
  onStderrLine?: (line: string) => void
  onLogLine?: (stream: 'stdout' | 'stderr', line: string) => void
  onLineOverflow?: (stream: 'stdout' | 'stderr', bytes: number) => void
}

export class ManagedProcess {
  readonly child: ChildProcess
  readonly completion: Promise<ManagedProcessExit>
  readonly pid: number | undefined

  private resolveCompletion!: (value: ManagedProcessExit) => void
  private finished = false
  private exitCode: number | null = null
  private signal: NodeJS.Signals | null = null
  private spawnErrorCode: string | undefined
  private spawnErrorMessage: string | undefined
  private stalled = false
  private canceled = false
  private lineOverflows = 0
  private stallTimer: NodeJS.Timeout | undefined
  private forceTimer: NodeJS.Timeout | undefined
  private readonly stdoutDecoder: LfLineDecoder
  private readonly stderrDecoder: LfLineDecoder

  constructor(private readonly options: ManagedProcessOptions) {
    this.stdoutDecoder = new LfLineDecoder(options.maxLineBytes)
    this.stderrDecoder = new LfLineDecoder(options.maxLineBytes)
    this.completion = new Promise((resolve) => {
      this.resolveCompletion = resolve
    })

    this.child = crossSpawn(options.command, options.args, {
      cwd: options.cwd,
      env: sanitizeChildProcessEnv(options.env ?? process.env),
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: 'pipe',
    })
    this.pid = this.child.pid

    this.armStallTimer()
    this.child.stdout?.on('data', (chunk: Buffer) => {
      this.armStallTimer()
      const decoded = this.stdoutDecoder.push(chunk)
      this.emitOverflows('stdout', decoded.overflows)
      for (const line of decoded.lines) {
        this.options.onLogLine?.('stdout', line)
        this.options.onStdoutLine?.(line)
      }
    })
    this.child.stderr?.on('data', (chunk: Buffer) => {
      this.armStallTimer()
      const decoded = this.stderrDecoder.push(chunk)
      this.emitOverflows('stderr', decoded.overflows)
      for (const line of decoded.lines) {
        this.options.onLogLine?.('stderr', line)
        this.options.onStderrLine?.(line)
      }
    })
    this.child.once('error', (error: NodeJS.ErrnoException) => {
      this.spawnErrorCode = error.code
      this.spawnErrorMessage = error.message
      // A spawn failure normally has no stdio streams and may not emit close on
      // every platform. Resolve on the next turn if close is absent.
      setTimeout(() => this.finish(null, null), 0)
    })
    this.child.once('close', (code, signal) => {
      this.finish(code, signal as NodeJS.Signals | null)
    })

    if (options.stdin !== undefined) {
      this.child.stdin?.on('error', () => {
        // EPIPE is expected when a CLI exits before consuming stdin.
      })
      this.child.stdin?.end(options.stdin)
    } else {
      this.child.stdin?.end()
    }
  }

  cancel(): Promise<void> {
    this.canceled = true
    this.clearStallTimer()
    return terminateProcessTree(this.pid, {
      platform: process.platform,
      processGroup: process.platform !== 'win32',
      graceMs: 500,
    })
  }

  private armStallTimer(): void {
    if (this.finished) return
    if (this.stallTimer) clearTimeout(this.stallTimer)
    this.stallTimer = setTimeout(() => {
      if (this.finished) return
      this.stalled = true
      void terminateProcessTree(this.pid, {
        platform: process.platform,
        processGroup: process.platform !== 'win32',
        graceMs: 500,
      })
    }, Math.max(25, this.options.stallTimeoutMs))
  }

  private clearStallTimer(): void {
    if (this.stallTimer) clearTimeout(this.stallTimer)
    this.stallTimer = undefined
    if (this.forceTimer) clearTimeout(this.forceTimer)
    this.forceTimer = undefined
  }

  private emitOverflows(stream: 'stdout' | 'stderr', overflows: LfDecoderOverflow[]): void {
    for (const overflow of overflows) {
      this.lineOverflows += 1
      this.options.onLineOverflow?.(stream, overflow.bytes)
    }
  }

  private finish(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.finished) return
    this.finished = true
    this.exitCode = code
    this.signal = signal
    this.clearStallTimer()
    const stdoutTail = this.stdoutDecoder.end()
    const stderrTail = this.stderrDecoder.end()
    this.emitOverflows('stdout', stdoutTail.overflows)
    this.emitOverflows('stderr', stderrTail.overflows)
    for (const line of stdoutTail.lines) {
      this.options.onLogLine?.('stdout', line)
      this.options.onStdoutLine?.(line)
    }
    for (const line of stderrTail.lines) {
      this.options.onLogLine?.('stderr', line)
      this.options.onStderrLine?.(line)
    }
    this.resolveCompletion({
      exitCode: code,
      signal,
      ...(this.spawnErrorCode ? { spawnErrorCode: this.spawnErrorCode } : {}),
      ...(this.spawnErrorMessage ? { spawnErrorMessage: this.spawnErrorMessage } : {}),
      stalled: this.stalled,
      canceled: this.canceled,
      lineOverflows: this.lineOverflows,
    })
  }
}

export interface CommandCaptureResult {
  exitCode: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
  timedOut: boolean
  errorCode?: string
  errorMessage?: string
  truncated: boolean
}

export function runCommandCapture(
  command: string,
  args: string[],
  options: {
    cwd?: string
    timeoutMs?: number
    maxOutputBytes?: number
    env?: NodeJS.ProcessEnv
    onSpawn?: (pid: number) => void
  } = {},
): Promise<CommandCaptureResult> {
  return new Promise((resolve) => {
    const timeoutMs = options.timeoutMs ?? 10_000
    const maxBytes = options.maxOutputBytes ?? 4 * 1024 * 1024
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let truncated = false
    let timedOut = false
    let settled = false
    let errorCode: string | undefined
    let errorMessage: string | undefined
    const child = crossSpawn(command, args, {
      ...(options.cwd ? { cwd: options.cwd } : {}),
      env: sanitizeChildProcessEnv(options.env ?? process.env),
      shell: false,
      windowsHide: true,
      stdio: 'pipe',
    })
    if (child.pid) {
      try {
        options.onSpawn?.(child.pid)
      } catch {
        // Observability hooks must never prevent the child from running.
      }
    }

    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({
        exitCode: code,
        signal,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
        timedOut,
        ...(errorCode ? { errorCode } : {}),
        ...(errorMessage ? { errorMessage } : {}),
        truncated,
      })
    }

    const timer = setTimeout(() => {
      timedOut = true
      void terminateProcessTree(child.pid, {
        platform: process.platform,
        processGroup: false,
        graceMs: 250,
      })
    }, Math.max(25, timeoutMs))
    timer.unref?.()

    child.stdout?.on('data', (chunk: Buffer) => {
      const remaining = maxBytes - stdoutBytes
      if (remaining <= 0) {
        truncated = true
        return
      }
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk
      if (slice.length < chunk.length) truncated = true
      stdout.push(slice)
      stdoutBytes += slice.length
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      const remaining = maxBytes - stderrBytes
      if (remaining <= 0) {
        truncated = true
        return
      }
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk
      if (slice.length < chunk.length) truncated = true
      stderr.push(slice)
      stderrBytes += slice.length
    })
    child.once('error', (error: NodeJS.ErrnoException) => {
      errorCode = error.code
      errorMessage = error.message
      finish(null, null)
    })
    child.once('close', (code, signal) => finish(code, signal as NodeJS.Signals | null))
  })
}
