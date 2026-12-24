import fs from 'node:fs'
import path from 'node:path'
import crossSpawn from 'cross-spawn'
import type { ChildProcess } from 'node:child_process'
import type {
  AdapterCompletion,
  Harness,
  HarnessConfigRuntime,
  NormalizedAdapterEvent,
} from '../types.js'
import { dshRunArgs, formatDshFailureReason } from '../dsh-command.js'
import { LfLineDecoder, sanitizeChildProcessEnv, terminateProcessTree } from '../process.js'
import { redactRuntimeText } from '../logs.js'
import { truncateText } from '../util.js'

type ProtocolRecord = Record<string, unknown>

export interface V5AttemptStartInput {
  attemptId: string
  runId: string
  prompt: string
  cwd: string
  tempDir: string
  command: string
  harness: Harness
  config: HarnessConfigRuntime
  provider: string
  model: string
  reasoningEffort: string
  readOnly: boolean
  toolMode?: 'none' | 'readonly' | 'write'
  sessionId?: string
  /** True when the binding/harness can natively continue a previous session. */
  nativeSession: boolean
  maxLineBytes: number
  onProtocolRecord?: (record: ProtocolRecord) => void
  onEvent: (event: NormalizedAdapterEvent) => void
  onSessionId: (sessionId: string) => void
  onLog: (stream: 'stdout' | 'stderr', line: string) => void
  onProcessSpawned: (pid: number) => void
}

export interface V5CommandResult {
  ok: boolean
  error?: string
  data?: unknown
}

export interface V5DriverHandle {
  readonly pid: number | undefined
  readonly sessionId: string | undefined
  readonly completion: Promise<AdapterCompletion>
  steer(message: string): Promise<V5CommandResult>
  followUp(message: string): Promise<V5CommandResult>
  abort(): Promise<V5CommandResult>
  cancel(): Promise<void>
}

function asRecord(value: unknown): ProtocolRecord | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as ProtocolRecord)
    : undefined
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return undefined
}

function deepText(value: unknown, depth = 0): string | undefined {
  if (depth > 4) return undefined
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    const parts = value.map((entry) => deepText(entry, depth + 1)).filter(Boolean)
    return parts.length ? parts.join('\n') : undefined
  }
  const record = asRecord(value)
  if (!record) return undefined
  return (
    firstString(record.text, record.content, record.delta, record.output, record.message) ??
    deepText(record.content, depth + 1) ??
    deepText(record.message, depth + 1)
  )
}

function stableDetail(value: unknown): string | undefined {
  if (value === undefined) return undefined
  try {
    return truncateText(JSON.stringify(value), 6000)
  } catch {
    return String(value).slice(0, 6000)
  }
}

export function piRpcArgs(input: {
  readOnly: boolean
  toolMode?: 'none' | 'readonly' | 'write'
  provider: string
  model: string
  reasoningEffort: string
  sessionId?: string
  nativeSession: boolean
}): string[] {
  const args = ['--mode', 'rpc']
  if (input.nativeSession && input.sessionId) args.push('--session-id', input.sessionId)
  else args.push('--no-session')
  args.push(
    '--no-extensions',
    '--no-mcp',
    '--no-skills',
    '--no-context-files',
    '--no-prompt-templates',
  )
  if (input.toolMode === 'none') args.push('--no-tools')
  else if (input.toolMode === 'readonly' || (input.toolMode === undefined && input.readOnly)) {
    args.push('--tools', 'read,grep,find,ls')
  } else if (input.toolMode === 'write') {
    // Authorized write steps need an explicit writable tool set; do not rely
    // on user-level defaultTools or a resumed read-only session state.
    args.push('--tools', 'read,write,edit,grep,find,ls,bash,powershell')
  }
  if (input.provider && input.model) args.push('--provider', input.provider, '--model', input.model)
  else if (input.model) args.push('--model', input.model)
  if (input.reasoningEffort && input.reasoningEffort !== 'default') {
    args.push('--thinking', input.reasoningEffort)
  }
  return args
}

function opencodePermissionEnv(): NodeJS.ProcessEnv {
  const permission = {
    '*': 'deny',
    read: 'allow',
    grep: 'allow',
    glob: 'allow',
    list: 'allow',
  }
  return {
    OPENCODE_PERMISSION: JSON.stringify(permission),
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      permission,
      share: 'disabled',
      snapshot: false,
    }),
    OPENCODE_DISABLE_PROJECT_CONFIG: '1',
    OPENCODE_DISABLE_EXTERNAL_SKILLS: '1',
    OPENCODE_DISABLE_DEFAULT_PLUGINS: '1',
  }
}

function driverArgs(input: V5AttemptStartInput): { args: string[]; stdin?: string; cleanup?: () => void; env?: NodeJS.ProcessEnv } {
  if (input.harness === 'PI') {
    return {
      args: piRpcArgs({
        readOnly: input.readOnly,
        toolMode: input.toolMode,
        provider: input.provider,
        model: input.model,
        reasoningEffort: input.reasoningEffort,
        sessionId: input.sessionId,
        nativeSession: input.nativeSession,
      }),
    }
  }
  if (input.harness === 'DSH') {
    return {
      args: dshRunArgs(input.command, {
        readOnly: input.readOnly,
        nativeSession: input.nativeSession,
        sessionId: input.sessionId,
      }),
      stdin: input.prompt,
    }
  }
  const promptPath = path.resolve(input.tempDir, `${input.attemptId}.opencode-prompt.md`)
  fs.mkdirSync(input.tempDir, { recursive: true, mode: 0o700 })
  fs.writeFileSync(promptPath, input.prompt, { mode: 0o600, flag: 'w' })
  const args = ['run', '--format', 'json']
  if (!input.readOnly) args.push('--auto')
  if (input.model) {
    const base = input.provider ? `${input.provider}/${input.model}` : input.model
    const modelRef =
      input.reasoningEffort && input.reasoningEffort !== 'default'
        ? `${base}#${input.reasoningEffort}`
        : base
    args.push('--model', modelRef)
  }
  args.push(promptPath)
  return {
    args,
    ...(input.readOnly ? { env: { ...process.env, ...opencodePermissionEnv() } } : {}),
    cleanup: () => {
      try {
        fs.rmSync(promptPath, { force: true })
      } catch {
        // Best effort cleanup.
      }
    },
  }
}

class PiRpcDriver implements V5DriverHandle {
  readonly completion: Promise<AdapterCompletion>
  private readonly child: ChildProcess
  private readonly decoder: LfLineDecoder
  private readonly pending = new Map<string, (record: ProtocolRecord) => void>()
  private requestCounter = 0
  private sawProtocol = false
  private sawFinal = false
  private sawError = false
  private protocolError: string | undefined
  private aborted = false
  private canceled = false
  private settled = false
  private closed = false
  private stdoutBuffer = ''
  private readonly timers = new Set<NodeJS.Timeout>()
  private killTimer: NodeJS.Timeout | undefined
  private stallTimer: NodeJS.Timeout | undefined
  private resolveCompletion!: (result: AdapterCompletion) => void
  private _sessionId: string | undefined

  constructor(private readonly input: V5AttemptStartInput) {
    this.decoder = new LfLineDecoder(input.maxLineBytes)
    this._sessionId = input.sessionId
    const styled = driverArgs({ ...input, harness: 'PI' })
    this.child = crossSpawn(input.command, styled.args, {
      cwd: input.cwd,
      env: sanitizeChildProcessEnv(process.env),
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: 'pipe',
    })
    if (this.child.pid) input.onProcessSpawned(this.child.pid)
    this.completion = new Promise((resolve) => {
      this.resolveCompletion = resolve
    })
    this.armStallTimer()
    this.child.stdout?.on('data', (chunk: Buffer) => {
      this.armStallTimer()
      const decoded = this.decoder.push(chunk)
      for (const line of decoded.lines) this.handleLine(line)
    })
    this.child.stderr?.on('data', (chunk: Buffer) => {
      this.armStallTimer()
      for (const line of chunk.toString('utf8').split(/\r?\n/)) {
        if (line.trim()) input.onLog('stderr', line)
      }
    })
    this.child.once('error', (error) => {
      this.sawError = true
      this.protocolError = `Unable to start PI RPC: ${error.message}`
      this.finish(null, null)
    })
    this.child.once('close', (code, signal) => this.finish(code, signal as NodeJS.Signals | null))
    this.child.stdin?.on('error', () => undefined)
    this.sendPrompt()
  }

  get pid(): number | undefined {
    return this.child.pid
  }

  get sessionId(): string | undefined {
    return this._sessionId
  }

  private later(fn: () => void, ms: number): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer)
      fn()
    }, ms)
    timer.unref?.()
    this.timers.add(timer)
  }

  private armStallTimer(): void {
    if (this.closed) return
    if (this.stallTimer) clearTimeout(this.stallTimer)
    this.stallTimer = setTimeout(() => {
      if (this.closed) return
      this.sawError = true
      this.protocolError = `PI produced no output for ${this.input.config.stallTimeoutSec}s and was terminated.`
      void this.cancel()
    }, Math.max(50, Math.max(1, this.input.config.stallTimeoutSec) * 1000))
    this.stallTimer.unref?.()
  }

  private write(record: ProtocolRecord): boolean {
    try {
      this.child.stdin?.write(`${JSON.stringify(record)}\n`)
      return true
    } catch {
      return false
    }
  }

  private command(type: string, fields: ProtocolRecord = {}, timeoutMs = 15_000): Promise<V5CommandResult> {
    if (this.closed || !this.child.stdin) return Promise.resolve({ ok: false, error: 'PI RPC process is not running.' })
    const id = `v5-${type}-${++this.requestCounter}`
    return new Promise((resolve) => {
      let done = false
      const timer = setTimeout(() => {
        if (done) return
        done = true
        this.pending.delete(id)
        resolve({ ok: false, error: `PI RPC ${type} command timed out.` })
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(id, (record) => {
        if (done) return
        done = true
        clearTimeout(timer)
        this.pending.delete(id)
        resolve({
          ok: record.success === true,
          data: record.data,
          ...(record.success === true ? {} : { error: String(record.error ?? `${type} failed`) }),
        })
      })
      this.write({ id, type, ...fields })
    })
  }

  private sendPrompt(): void {
    const id = `v5-prompt-${++this.requestCounter}`
    this.pending.set(id, (record) => {
      if (record.success === true) {
        const disposition = asRecord(record.data)?.disposition
        if (disposition === 'handled') {
          this.sawError = true
          this.protocolError = 'PI handled the prompt without starting a run.'
        } else {
          this.sawProtocol = true
        }
      } else {
        this.sawError = true
        this.protocolError = String(record.error ?? 'PI rejected the prompt.')
      }
    })
    this.write({ id, type: 'prompt', message: this.input.prompt })
  }

  private handleLine(line: string): void {
    if (!line.trim()) return
    let record: ProtocolRecord
    try {
      const parsed = JSON.parse(line) as unknown
      const object = asRecord(parsed)
      if (!object) return
      record = object
    } catch {
      return
    }
    const type = firstString(record.type)?.toLowerCase() ?? ''
    if (type === 'response') {
      const id = firstString(record.id)
      const handler = id ? this.pending.get(id) : undefined
      if (handler) {
        this.pending.delete(id!)
        handler(record)
      }
      return
    }
    this.input.onProtocolRecord?.(record)
    this.handleRecord(record, type)
  }

  private handleRecord(record: ProtocolRecord, type: string): void {
    const sessionId = firstString(record.sessionId, record.session_id, record.id)
    if (type === 'session') {
      this.sawProtocol = true
      const id = firstString(record.id, record.sessionId)
      if (id) {
        this._sessionId = id
        this.input.onSessionId(id)
      }
      this.emit({ kind: 'session', text: 'PI session started.', textEn: 'PI session started.' })
      return
    }
    if (sessionId && /session/.test(type)) {
      this._sessionId = sessionId
      this.input.onSessionId(sessionId)
    }
    if (type === 'agent_settled') {
      this.sawProtocol = true
      if (record.aborted === true) {
        if (this.aborted) {
          this.sawFinal = true
        } else {
          this.sawError = true
          this.protocolError = 'PI run settled as aborted.'
          this.emit({ kind: 'error', text: this.protocolError, textEn: this.protocolError, data: record })
        }
      } else {
        this.sawFinal = true
        this.emit({ kind: 'final', text: 'PI agent settled.', textEn: 'PI agent settled.', data: record })
      }
      this.settled = true
      try {
        this.child.stdin?.end()
      } catch {
        // Already closed.
      }
      this.killTimer = setTimeout(() => {
        if (!this.closed) void this.cancel()
      }, 2_000)
      this.killTimer.unref?.()
      return
    }
    if (type === 'tool_execution_start') {
      this.sawProtocol = true
      const tool = firstString(record.toolName, record.tool, record.name)
      this.emit({
        kind: 'tool_call',
        text: tool ? `Tool: ${tool}` : 'Tool call',
        textEn: tool ? `Tool: ${tool}` : 'Tool call',
        detail: stableDetail(record.args ?? record.arguments ?? record.input),
        ...(tool ? { tool } : {}),
      })
      return
    }
    if (type === 'tool_execution_update') return
    if (type === 'tool_execution_end') {
      this.sawProtocol = true
      const tool = firstString(record.toolName, record.tool, record.name)
      const resultText = deepText(record.result) ?? deepText(record.output) ?? 'Tool result'
      this.emit({
        kind: 'tool_result',
        text: truncateText(resultText, 8000),
        textEn: truncateText(resultText, 8000),
        detail: stableDetail(record.result ?? record),
        ...(tool ? { tool } : {}),
      })
      return
    }
    if (type === 'message_update') {
      this.sawProtocol = true
      const update = asRecord(record.assistantMessageEvent)
      const updateType = firstString(update?.type)?.toLowerCase() ?? ''
      if (record.usage) {
        this.emit({ kind: 'usage', text: 'Usage updated', textEn: 'Usage updated', detail: stableDetail(record.usage) })
      }
      if (updateType === 'error') {
        const message = deepText(update?.error ?? update?.message) ?? 'PI reported an error event.'
        this.sawError = true
        this.protocolError = message
        this.emit({ kind: 'error', text: message, textEn: message, detail: stableDetail(update) })
      }
      return
    }
    if (type === 'message_end') {
      this.sawProtocol = true
      const message = asRecord(record.message)
      const stopReason = firstString(message?.stopReason, record.stopReason)?.toLowerCase()
      const errorMessage = firstString(message?.errorMessage, record.errorMessage)
      if (stopReason === 'error' || errorMessage) {
        this.sawError = true
        this.protocolError = errorMessage ?? 'PI reported a failed message.'
        this.emit({ kind: 'error', text: this.protocolError, textEn: this.protocolError, detail: stableDetail(message ?? record) })
        return
      }
      const role = firstString(message?.role)?.toLowerCase()
      if (role === 'assistant' || role === undefined) {
        const content = deepText(message?.content ?? record.content)?.trim()
        if (content) this.emit({ kind: 'text', text: truncateText(content, 8000), textEn: truncateText(content, 8000) })
      }
      return
    }
    if (type === 'agent_end' || type === 'turn_end') {
      this.sawProtocol = true
      this.emit({ kind: 'status', text: type === 'agent_end' ? 'PI agent run ended.' : 'PI turn ended.' })
      return
    }
    if (/error|fatal/.test(type)) {
      this.sawProtocol = true
      this.sawError = true
      this.protocolError = deepText(record.error ?? record.message) ?? 'PI reported an error event.'
      this.emit({ kind: 'error', text: this.protocolError, textEn: this.protocolError, detail: stableDetail(record) })
    }
  }

  private emit(event: NormalizedAdapterEvent): void {
    this.input.onEvent({
      ...event,
      text: redactRuntimeText(event.text),
      ...(event.textEn === undefined ? {} : { textEn: redactRuntimeText(event.textEn) }),
      ...(event.detail === undefined ? {} : { detail: redactRuntimeText(event.detail) }),
    })
  }

  steer(message: string): Promise<V5CommandResult> {
    if (this.closed || this.settled) return Promise.resolve({ ok: false, error: 'Current attempt is no longer accepting steering.' })
    return this.command('steer', { message })
  }

  followUp(message: string): Promise<V5CommandResult> {
    if (this.closed || this.settled) return Promise.resolve({ ok: false, error: 'Current attempt is no longer accepting follow-up.' })
    return this.command('follow_up', { message })
  }

  abort(): Promise<V5CommandResult> {
    if (this.closed) return Promise.resolve({ ok: true })
    this.aborted = true
    return this.command('abort', {}, 5_000)
  }

  async cancel(): Promise<void> {
    this.canceled = true
    if (this.closed) return
    await terminateProcessTree(this.child.pid, {
      platform: process.platform,
      processGroup: process.platform !== 'win32',
      graceMs: 400,
    })
  }

  private finish(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.closed) return
    this.closed = true
    if (this.stallTimer) clearTimeout(this.stallTimer)
    if (this.killTimer) clearTimeout(this.killTimer)
    for (const timer of this.timers) clearTimeout(timer)
    this.timers.clear()
    for (const resolve of this.pending.values()) {
      resolve({ type: 'response', success: false, error: 'PI RPC process closed.' })
    }
    this.pending.clear()
    try {
      this.input.onEvent({
        kind: this.aborted ? 'status' : 'status',
        text: this.aborted ? 'PI RPC attempt aborted.' : 'PI RPC process closed.',
      })
    } catch {
      // Listener errors must not block completion.
    }
    try {
      driverArgs({ ...this.input, harness: 'PI' }).cleanup?.()
    } catch {
      // ignore
    }
    let outcome: 'success' | 'failure' = 'failure'
    let reason = 'PI RPC process failed.'
    if (this.canceled) reason = 'PI RPC attempt was canceled.'
    else if (this.aborted) {
      reason = 'PI RPC attempt was aborted.'
    } else if (this.sawError) {
      reason = this.protocolError ?? 'PI RPC reported an error.'
    } else if (!this.sawProtocol) {
      reason = 'PI produced no JSON RPC protocol output.'
    } else if (!this.sawFinal) {
      reason = 'PI RPC exited without agent_settled.'
    } else {
      outcome = 'success'
      reason = 'PI agent settled successfully.'
    }
    this.resolveCompletion({
      exitCode: code,
      signal,
      outcome,
      reason: redactRuntimeText(reason),
      protocolFinal: this.sawFinal,
      ...(this._sessionId ? { sessionId: this._sessionId } : {}),
    })
  }
}

class JsonCliDriver implements V5DriverHandle {
  readonly completion: Promise<AdapterCompletion>
  private readonly child: ChildProcess
  private readonly decoder: LfLineDecoder
  private readonly styled: ReturnType<typeof driverArgs>
  private sawProtocol = false
  private sawFinal = false
  private sawError = false
  private protocolError: string | undefined
  private canceled = false
  private closed = false
  private _sessionId: string | undefined
  private stallTimer: NodeJS.Timeout | undefined
  private resolveCompletion!: (result: AdapterCompletion) => void
  private readonly stderrTail: string[] = []

  constructor(private readonly input: V5AttemptStartInput) {
    this.decoder = new LfLineDecoder(input.maxLineBytes)
    this.styled = driverArgs(input)
    this.child = crossSpawn(input.command, this.styled.args, {
      cwd: input.cwd,
      env: sanitizeChildProcessEnv(this.styled.env ?? process.env),
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: 'pipe',
    })
    if (this.child.pid) input.onProcessSpawned(this.child.pid)
    this.completion = new Promise((resolve) => {
      this.resolveCompletion = resolve
    })
    this.armStallTimer()
    this.child.stdout?.on('data', (chunk: Buffer) => {
      this.armStallTimer()
      const decoded = this.decoder.push(chunk)
      for (const line of decoded.lines) this.handleLine(line)
    })
    this.child.stderr?.on('data', (chunk: Buffer) => {
      this.armStallTimer()
      for (const line of chunk.toString('utf8').split(/\r?\n/)) {
        if (!line.trim()) continue
        this.stderrTail.push(line)
        if (this.stderrTail.length > 20) this.stderrTail.shift()
        input.onLog('stderr', line)
      }
    })
    this.child.once('error', (error) => {
      this.sawError = true
      this.protocolError = `Unable to start ${input.harness} CLI: ${error.message}`
      this.finish(null, null)
    })
    this.child.once('close', (code, signal) => this.finish(code, signal as NodeJS.Signals | null))
    this.child.stdin?.on('error', () => undefined)
    if (this.styled.stdin !== undefined) this.child.stdin?.end(this.styled.stdin)
    else this.child.stdin?.end()
  }

  get pid(): number | undefined {
    return this.child.pid
  }

  get sessionId(): string | undefined {
    return this._sessionId
  }

  private armStallTimer(): void {
    if (this.closed) return
    if (this.stallTimer) clearTimeout(this.stallTimer)
    this.stallTimer = setTimeout(() => {
      if (this.closed) return
      this.sawError = true
      this.protocolError = `${this.input.harness} produced no output for ${this.input.config.stallTimeoutSec}s and was terminated.`
      void this.cancel()
    }, Math.max(50, Math.max(1, this.input.config.stallTimeoutSec) * 1000))
    this.stallTimer.unref?.()
  }

  private handleLine(line: string): void {
    if (!line.trim()) return
    let record: ProtocolRecord
    try {
      const parsed = JSON.parse(line) as unknown
      const object = asRecord(parsed)
      if (!object) return
      record = object
    } catch {
      return
    }
    this.input.onProtocolRecord?.(record)
    this.handleRecord(record)
  }

  private handleRecord(record: ProtocolRecord): void {
    const type = firstString(record.type, record.event)?.toLowerCase() ?? ''
    if (this.input.harness === 'DSH') {
      const sessionId = firstString(record.sessionId, record.session_id)
      if (sessionId && sessionId !== this._sessionId) {
        this._sessionId = sessionId
        this.input.onSessionId(sessionId)
      }
      if (type === 'session' || /session/.test(type)) {
        this.sawProtocol = true
        this.emit({ kind: 'session', text: 'DSH session started.', textEn: 'DSH session started.' })
        return
      }
      if (type === 'final' || /final|complete/.test(type)) {
        this.sawProtocol = true
        this.sawFinal = true
        const reasonRecord = asRecord(record.reason)
        const embeddedError = reasonRecord?.error ?? record.error
        if (embeddedError !== undefined && embeddedError !== null) {
          this.sawError = true
          this.protocolError = this.formatDshReason(
            deepText(embeddedError) ?? 'DSH final event reported an error.',
          )
          this.emit({ kind: 'error', text: this.protocolError, textEn: this.protocolError })
          return
        }
        const reason = firstString(record.reason, reasonRecord?.kind, reasonRecord?.status, record.status) ?? ''
        if (!/^(completed?|complete|success|succeeded|done|finished|end_turn|stop)$/i.test(reason)) {
          this.sawError = true
          this.protocolError = this.formatDshReason(
            `DSH final.reason was not successful: ${reason || 'unknown'}`,
          )
          this.emit({ kind: 'error', text: this.protocolError, textEn: this.protocolError })
          return
        }
        this.emit({
          kind: 'final',
          text: deepText(record.text ?? record.message) ?? `DSH final: ${reason}`,
          textEn: deepText(record.text ?? record.message) ?? `DSH final: ${reason}`,
        })
        return
      }
      if (type === 'error' || /error|fatal/.test(type)) {
        this.sawProtocol = true
        this.sawError = true
        this.protocolError = this.formatDshReason(
          deepText(record.error ?? record.message) ?? 'DSH reported an error event.',
        )
        this.emit({ kind: 'error', text: this.protocolError, textEn: this.protocolError })
        return
      }
      if (type === 'tool_call' || /tool_call|tool_use/.test(type)) {
        this.sawProtocol = true
        const tool = firstString(record.tool, record.name, record.toolName, asRecord(record.tool)?.name)
        this.emit({
          kind: 'tool_call',
          text: tool ? `Tool: ${tool}` : 'Tool call',
          textEn: tool ? `Tool: ${tool}` : 'Tool call',
          detail: stableDetail(record.input ?? record.args ?? record),
          ...(tool ? { tool } : {}),
        })
        return
      }
      if (type === 'tool_result' || /tool_result/.test(type)) {
        this.sawProtocol = true
        this.emit({
          kind: 'tool_result',
          text: this.formatDshReason(
            deepText(record.output ?? record.result ?? record.content) ?? 'Tool result',
          ),
          detail: stableDetail(record),
          tool: firstString(record.tool, record.name),
        })
        return
      }
      if (type === 'text' || type === 'message' || /text|message/.test(type)) {
        this.sawProtocol = true
        const text = deepText(record.text ?? record.content ?? record.message) ?? ''
        if (text) this.emit({ kind: 'text', text, textEn: text })
        return
      }
      if (type === 'status' || /status/.test(type)) {
        this.sawProtocol = true
        this.emit({ kind: 'status', text: deepText(record.message ?? record.status) ?? 'DSH status' })
      }
      return
    }
    // OPENCODE
    const part = asRecord(record.part) ?? asRecord(record.data)
    const sessionId = firstString(record.sessionId, record.session_id, part?.sessionId, part?.sessionID)
    if (sessionId) {
      this.sawProtocol = true
      this._sessionId = sessionId
      this.input.onSessionId(sessionId)
    }
    if (type === 'error' || type.includes('error') || part?.type === 'error') {
      this.sawProtocol = true
      this.sawError = true
      this.protocolError =
        deepText(record.error ?? record.message ?? part?.error ?? part?.message) ?? 'OPENCODE reported an error event.'
      this.emit({ kind: 'error', text: this.protocolError, textEn: this.protocolError })
      return
    }
    if (type === 'result' || type === 'final' || type === 'done' || type === 'message_complete') {
      this.sawProtocol = true
      this.sawFinal = true
      this.emit({
        kind: 'final',
        text: deepText(record.text ?? part?.text ?? record.message) ?? 'OPENCODE completed.',
        textEn: deepText(record.text ?? part?.text ?? record.message) ?? 'OPENCODE completed.',
      })
      return
    }
    if (type === 'step_finish' || type === 'step-finish') {
      this.sawProtocol = true
      const reason = firstString(record.reason, part?.reason) ?? ''
      if (/error|fail|abort|cancel|timeout/i.test(reason)) {
        this.sawError = true
        this.protocolError = `OPENCODE step_finish reason=${reason}`
        this.emit({ kind: 'error', text: this.protocolError, textEn: this.protocolError })
      } else {
        this.sawFinal = true
      }
      return
    }
    if (/tool_use|tool_call|tool-start|tool_start/.test(type) || part?.type === 'tool') {
      this.sawProtocol = true
      const tool = firstString(record.tool, record.name, part?.tool, part?.name, asRecord(part?.state)?.title)
      this.emit({
        kind: 'tool_call',
        text: tool ? `Tool: ${tool}` : 'Tool call',
        textEn: tool ? `Tool: ${tool}` : 'Tool call',
        detail: stableDetail(record.input ?? part?.input ?? part?.state ?? record),
        ...(tool ? { tool } : {}),
      })
      return
    }
    if (/tool_result|tool-result/.test(type)) {
      this.sawProtocol = true
      this.emit({
        kind: 'tool_result',
        text: deepText(record.output ?? part?.output ?? part?.text) ?? 'Tool result',
        detail: stableDetail(record),
        tool: firstString(record.tool, part?.tool),
      })
      return
    }
    if (type === 'text' || part?.type === 'text' || /assistant|message/.test(type)) {
      const text = deepText(record.text ?? part?.text ?? record.content ?? part?.content) ?? ''
      if (text) {
        this.sawProtocol = true
        this.emit({ kind: 'text', text, textEn: text })
      }
      return
    }
    if (/thinking|reasoning/.test(type)) {
      this.sawProtocol = true
      const text = deepText(record.text ?? part?.text ?? record.content) ?? ''
      if (text) this.emit({ kind: 'thinking', text, textEn: text })
    }
  }

  private formatDshReason(reason: string): string {
    if (this.input.harness !== 'DSH') return reason
    return formatDshFailureReason(reason, { writeMode: !this.input.readOnly })
  }

  private emit(event: NormalizedAdapterEvent): void {
    this.input.onEvent({
      ...event,
      text: redactRuntimeText(event.text),
      ...(event.textEn === undefined ? {} : { textEn: redactRuntimeText(event.textEn) }),
      ...(event.detail === undefined ? {} : { detail: redactRuntimeText(event.detail) }),
    })
  }

  steer(): Promise<V5CommandResult> {
    return Promise.resolve({ ok: false, error: `${this.input.harness} CLI mode does not support native steering.` })
  }

  followUp(): Promise<V5CommandResult> {
    return Promise.resolve({ ok: false, error: `${this.input.harness} CLI mode does not support native follow-up.` })
  }

  abort(): Promise<V5CommandResult> {
    void this.cancel()
    return Promise.resolve({ ok: true })
  }

  async cancel(): Promise<void> {
    this.canceled = true
    if (this.closed) return
    await terminateProcessTree(this.child.pid, {
      platform: process.platform,
      processGroup: process.platform !== 'win32',
      graceMs: 400,
    })
  }

  private finish(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.closed) return
    this.closed = true
    if (this.stallTimer) clearTimeout(this.stallTimer)
    try {
      this.styled.cleanup?.()
    } catch {
      // ignore
    }
    let outcome: 'success' | 'failure' = 'failure'
    let reason = `${this.input.harness} CLI failed.`
    const stderrDetail = this.stderrTail.join('\n').trim()
    if (this.canceled) reason = `${this.input.harness} attempt was canceled.`
    else if (this.sawError) reason = this.formatDshReason(this.protocolError ?? `${this.input.harness} reported an error.`)
    else if (!this.sawProtocol) {
      reason = this.formatDshReason(
        `${this.input.harness} emitted no recognized JSON protocol output.${stderrDetail ? ` ${stderrDetail}` : ''}`,
      )
    } else if (!this.sawFinal) {
      reason = this.formatDshReason(
        `${this.input.harness} exited without a recognized completion event.${stderrDetail ? ` ${stderrDetail}` : ''}`,
      )
    } else {
      outcome = 'success'
      reason = `${this.input.harness} completed successfully.`
    }
    this.resolveCompletion({
      exitCode: code,
      signal,
      outcome,
      reason: redactRuntimeText(reason),
      protocolFinal: this.sawFinal,
      ...(this._sessionId ? { sessionId: this._sessionId } : {}),
    })
  }
}

export function startV5Attempt(input: V5AttemptStartInput): V5DriverHandle {
  return input.harness === 'PI' ? new PiRpcDriver(input) : new JsonCliDriver(input)
}
