import fs from 'node:fs'
import path from 'node:path'
import type {
  AdapterCompletion,
  AdapterProbeResult,
  Harness,
  HarnessConfigRuntime,
  NormalizedAdapterEvent,
} from './types.js'
import type { RuntimeEnvironment } from './env.js'
import { resolveHarnessCommand } from './command-resolver.js'
import { dshRunArgs, dshVersionArgs, formatDshFailureReason } from './dsh-command.js'
import { ApiError } from './errors.js'
import { ManagedProcess, runCommandCapture } from './process.js'
import { redactRuntimeText } from './logs.js'
import { makeId, truncateText } from './util.js'

export interface AdapterRunContext {
  runId: string
  attempt: number
  cwd: string
  prompt: string
  command: string
  config: HarnessConfigRuntime
  provider: string
  model: string
  reasoningEffort: string
  sessionId?: string
  maxLineBytes: number
  tempDir: string
  coordinatorEnv?: NodeJS.ProcessEnv
  onProtocolRecord?: (record: Record<string, unknown>) => void
  onEvent: (event: NormalizedAdapterEvent) => void
  onSessionId: (sessionId: string) => void
  onLog: (stream: 'stdout' | 'stderr', line: string) => void
  onProcessSpawned: (pid: number) => void
}

export interface AdapterRunHandle {
  readonly pid: number | undefined
  readonly sessionId: string | undefined
  readonly completion: Promise<AdapterCompletion>
  cancel(): Promise<void>
}

export interface HarnessAdapter {
  readonly harness: Harness
  probe(
    config: HarnessConfigRuntime,
    command: string,
    timeoutMs: number,
  ): Promise<AdapterProbeResult>
  startRun(context: AdapterRunContext): Promise<AdapterRunHandle>
}

interface ParserState {
  sawProtocol: boolean
  sawJson: boolean
  sawFinal: boolean
  sawError: boolean
  protocolError?: string
  finalReason?: string
  sessionId?: string
  nonJsonLines: number
  readOnly?: boolean
}

interface StartProcessOptions {
  context: AdapterRunContext
  harness?: Harness
  args: string[]
  stdin?: string
  initialState?: Partial<ParserState>
  parseLine: (
    parsed: Record<string, unknown>,
    state: ParserState,
    emit: (event: NormalizedAdapterEvent) => void,
  ) => void
  classify: (state: ParserState) => { outcome: 'success' | 'failure'; reason: string }
  cleanup?: () => Promise<void> | void
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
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
    deepText(record.message, depth + 1) ??
    deepText(record.part, depth + 1)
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

function extractSessionId(parsed: Record<string, unknown>): string | undefined {
  const session = asRecord(parsed.session) ?? asRecord(parsed.data)
  return firstString(
    parsed.sessionId,
    parsed.session_id,
    parsed.sessionID,
    session?.id,
    session?.sessionId,
  )
}

function parseJsonLine(line: string): Record<string, unknown> | undefined {
  try {
    return asRecord(JSON.parse(line))
  } catch {
    return undefined
  }
}

async function startParsedProcess(options: StartProcessOptions): Promise<AdapterRunHandle> {
  const { context } = options
  const state: ParserState = {
    sawProtocol: false,
    sawJson: false,
    sawFinal: false,
    sawError: false,
    sessionId: context.sessionId,
    nonJsonLines: 0,
    ...options.initialState,
  }
  let managed: ManagedProcess | undefined
  let sessionId = state.sessionId
  const stderrTail: string[] = []

  managed = new ManagedProcess({
    command: context.command,
    args: options.args,
    cwd: context.cwd,
    ...(context.coordinatorEnv ? { env: context.coordinatorEnv } : {}),
    ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
    stallTimeoutMs: Math.max(1, context.config.stallTimeoutSec) * 1000,
    maxLineBytes: context.maxLineBytes,
    onLogLine: (stream, line) => {
      if (stream === 'stderr' && line.trim()) {
        stderrTail.push(line)
        if (stderrTail.length > 20) stderrTail.shift()
      }
      context.onLog(stream, line)
    },
    onLineOverflow: (stream, bytes) => {
      state.sawError = true
      state.protocolError = `${stream} emitted a protocol line longer than the configured limit (${bytes} bytes).`
      context.onLog('stderr', `[relay] ${state.protocolError}`)
    },
    onStdoutLine: (line) => {
      if (!line.trim()) return
      const parsed = parseJsonLine(line)
      if (!parsed) {
        state.nonJsonLines += 1
        return
      }
      state.sawJson = true
      const previousSession = state.sessionId
      try {
        context.onProtocolRecord?.(parsed)
        // Keep the original event so the step tracker can derive exactly the
        // steps the engine reported, not a fixed template.
        options.parseLine(parsed, state, (event) =>
          context.onEvent({
            ...event,
            text: redactRuntimeText(event.text),
            ...(event.textEn === undefined ? {} : { textEn: redactRuntimeText(event.textEn) }),
            ...(event.detail === undefined ? {} : { detail: redactRuntimeText(event.detail) }),
            raw: parsed,
          }),
        )
      } catch (error) {
        state.sawError = true
        state.protocolError =
          error instanceof Error ? `Protocol parser error: ${error.message}` : 'Protocol parser error.'
        return
      }
      if (state.sessionId && state.sessionId !== previousSession) {
        sessionId = state.sessionId
        context.onSessionId(state.sessionId)
      }
    },
  })
  if (managed.pid) context.onProcessSpawned(managed.pid)

  const completion = managed.completion.then((exit) => {
    let outcome: 'success' | 'failure' = 'failure'
    let reason = 'Process failed.'
    if (exit.spawnErrorCode) {
      reason = `Unable to start CLI (${exit.spawnErrorCode}): ${exit.spawnErrorMessage ?? 'spawn failed'}`
    } else if (exit.stalled) {
      reason = `CLI produced no output for ${context.config.stallTimeoutSec}s and was terminated.`
    } else if (exit.canceled) {
      reason = 'CLI was canceled.'
    } else if (exit.lineOverflows > 0) {
      reason = 'CLI emitted an oversized protocol line and the attempt was rejected.'
    } else if (exit.exitCode !== 0) {
      reason = `CLI exited non-zero (code ${exit.exitCode})${exit.signal ? ` (signal ${exit.signal})` : ''}.`
      const detail = stderrTail.join('\n').trim()
      if (detail) reason = `${reason} ${detail}`
    } else if (state.sawError) {
      reason = state.protocolError ?? state.finalReason ?? 'CLI reported an error.'
    } else {
      const classification = options.classify(state)
      outcome = classification.outcome
      reason = classification.reason
    }
    if (options.harness === 'DSH') {
      reason = formatDshFailureReason(reason, { writeMode: !state.readOnly })
    }
    reason = redactRuntimeText(reason)
    return {
      exitCode: exit.exitCode,
      signal: exit.signal,
      outcome,
      reason,
      protocolFinal: state.sawFinal,
      ...(sessionId ? { sessionId } : {}),
    } satisfies AdapterCompletion
  })

  void completion.finally(async () => {
    try {
      await options.cleanup?.()
    } catch {
      // Temporary protocol files are best-effort cleanup only.
    }
  })

  return {
    pid: managed.pid,
    get sessionId() {
      return sessionId
    },
    completion,
    cancel: () => managed!.cancel(),
  }
}

function completionFailureReason(state: ParserState): string | undefined {
  if (state.sawError) return state.protocolError ?? 'CLI protocol reported an error.'
  return undefined
}

abstract class BaseAdapter implements HarnessAdapter {
  abstract readonly harness: Harness

  async probe(
    _config: HarnessConfigRuntime,
    command: string,
    timeoutMs: number,
  ): Promise<AdapterProbeResult> {
    return probeCommand(command, timeoutMs)
  }

  abstract startRun(context: AdapterRunContext): Promise<AdapterRunHandle>
}

export class PiAdapter extends BaseAdapter {
  readonly harness = 'PI' as const

  async startRun(context: AdapterRunContext): Promise<AdapterRunHandle> {
    const sessionId = context.sessionId ?? `relay-${context.runId.toLowerCase()}-${context.attempt}`
    const promptPath = path.resolve(context.tempDir, `${context.runId}-${context.attempt}.pi-prompt.md`)
    fs.mkdirSync(context.tempDir, { recursive: true, mode: 0o700 })
    fs.writeFileSync(promptPath, context.prompt, { mode: 0o600, flag: 'w' })
    const args = ['--mode', 'json']
    if (context.coordinatorEnv) {
      args.push('--no-tools', '--no-extensions', '--no-mcp', '--no-skills', '--no-context-files', '--no-prompt-templates', '--no-session')
    } else {
      args.push('--session-id', sessionId, '--approve')
    }
    if (context.provider && context.model) {
      args.push('--provider', context.provider, '--model', context.model)
    } else if (context.model) {
      args.push('--model', context.model)
    }
    if (context.reasoningEffort && context.reasoningEffort !== 'default') {
      args.push('--thinking', context.reasoningEffort)
    }
    args.push('-p', `@${promptPath}`)
    return startParsedProcess({
      context,
      args,
      initialState: { sessionId },
      parseLine: parsePiLine,
      classify: (state) => {
        const error = completionFailureReason(state)
        if (error) return { outcome: 'failure', reason: error }
        if (!state.sawJson) {
          return { outcome: 'failure', reason: 'PI produced no JSON protocol output.' }
        }
        if (!state.sawFinal) {
          return { outcome: 'failure', reason: 'PI exited without an agent_settled event.' }
        }
        return { outcome: 'success', reason: 'PI agent settled successfully.' }
      },
      cleanup: async () => {
        await fs.promises.rm(promptPath, { force: true })
      },
    })
  }
}

function parsePiLine(
  parsed: Record<string, unknown>,
  state: ParserState,
  emit: (event: NormalizedAdapterEvent) => void,
): void {
  const type = firstString(parsed.type, parsed.event, parsed.kind)?.toLowerCase() ?? ''
  const sessionId = extractSessionId(parsed)
  if (type === 'session') {
    state.sawProtocol = true
    const session = firstString(parsed.id, sessionId)
    if (session) state.sessionId = session
    emit({ kind: 'session', text: 'PI session started.', textEn: 'PI session started.' })
    return
  }
  if (sessionId && /session/.test(type)) state.sessionId = sessionId
  if (/agent_settled|agent\.settled|session_settled/.test(type)) {
    state.sawProtocol = true
    state.sawFinal = true
    if (parsed.aborted === true) {
      state.sawError = true
      state.protocolError = 'PI run settled as aborted.'
      emit({ kind: 'error', text: state.protocolError, textEn: state.protocolError, data: parsed })
      return
    }
    state.finalReason = 'agent_settled'
    emit({ kind: 'final', text: 'PI agent settled.', textEn: 'PI agent settled.', data: parsed })
    return
  }
  if (type === 'tool_execution_start') {
    state.sawProtocol = true
    const tool = firstString(parsed.toolName, parsed.tool, parsed.name)
    emit({
      kind: 'tool_call',
      text: tool ? `Tool: ${tool}` : 'Tool call',
      textEn: tool ? `Tool: ${tool}` : 'Tool call',
      detail: stableDetail(parsed.args ?? parsed.arguments ?? parsed.input),
      ...(tool ? { tool } : {}),
    })
    return
  }
  if (type === 'tool_execution_update') {
    state.sawProtocol = true
    return
  }
  if (type === 'tool_execution_end') {
    state.sawProtocol = true
    const tool = firstString(parsed.toolName, parsed.tool, parsed.name)
    const resultText = deepText(parsed.result) ?? deepText(parsed.output) ?? 'Tool result'
    emit({
      kind: 'tool_result',
      text: truncateText(resultText, 8000),
      textEn: truncateText(resultText, 8000),
      detail: stableDetail(parsed.result ?? parsed),
      ...(tool ? { tool } : {}),
    })
    return
  }
  if (type === 'toolcall_end') {
    state.sawProtocol = true
    return
  }
  if (type === 'message_update') {
    state.sawProtocol = true
    const update = asRecord(parsed.assistantMessageEvent)
    const updateType = firstString(update?.type)?.toLowerCase() ?? ''
    if (parsed.usage) {
      emit({
        kind: 'usage',
        text: 'Usage updated',
        textEn: 'Usage updated',
        detail: stableDetail(parsed.usage),
      })
    }
    if (updateType === 'error') {
      const message = deepText(update?.error ?? update?.message) ?? 'PI reported an error event.'
      state.sawError = true
      state.protocolError = message
      emit({ kind: 'error', text: message, textEn: message, detail: stableDetail(update) })
      return
    }
    if (updateType === 'thinking_end') {
      const thinking = deepText(update?.content ?? update?.text) ?? ''
      if (thinking) emit({ kind: 'thinking', text: truncateText(thinking, 8000), textEn: truncateText(thinking, 8000) })
    }
    return
  }
  if (type === 'message_end') {
    state.sawProtocol = true
    const message = asRecord(parsed.message)
    const stopReason = firstString(message?.stopReason, parsed.stopReason)?.toLowerCase()
    const errorMessage = firstString(message?.errorMessage, parsed.errorMessage)
    if (stopReason === 'error' || errorMessage) {
      state.sawError = true
      state.protocolError = errorMessage ?? 'PI reported a failed message.'
      emit({
        kind: 'error',
        text: state.protocolError,
        textEn: state.protocolError,
        detail: stableDetail(message ?? parsed),
      })
      return
    }
    const role = firstString(message?.role)?.toLowerCase()
    if (role === 'assistant' || role === undefined) {
      const content = deepText(message?.content ?? parsed.content)?.trim()
      if (content) {
        emit({
          kind: 'text',
          text: truncateText(content, 8000),
          textEn: truncateText(content, 8000),
        })
      }
      const usage = asRecord(message?.usage) ?? asRecord(parsed.usage)
      if (usage) {
        emit({
          kind: 'usage',
          text: 'Usage updated',
          textEn: 'Usage updated',
          detail: stableDetail(usage),
        })
      }
    }
    return
  }
  if (type === 'agent_end' || type === 'turn_end') {
    state.sawProtocol = true
    emit({
      kind: 'status',
      text: type === 'agent_end' ? 'PI agent run ended.' : 'PI turn ended.',
      textEn: type === 'agent_end' ? 'PI agent run ended.' : 'PI turn ended.',
    })
    return
  }
  if (/compaction|auto_retry|summarization_retry/.test(type)) {
    state.sawProtocol = true
    emit({
      kind: 'status',
      text: `PI ${type.replace(/_/g, ' ')}`,
      textEn: `PI ${type.replace(/_/g, ' ')}`,
      detail: stableDetail(parsed),
    })
    return
  }
  if (type === 'extension_error') {
    state.sawProtocol = true
    emit({
      kind: 'error',
      text: deepText(parsed.error) ?? 'PI extension error.',
      textEn: deepText(parsed.error) ?? 'PI extension error.',
      detail: stableDetail(parsed),
    })
    return
  }
  if (/error|fatal/.test(type)) {
    state.sawProtocol = true
    state.sawError = true
    state.protocolError = deepText(parsed.error ?? parsed.message) ?? 'PI reported an error event.'
    emit({
      kind: 'error',
      text: state.protocolError,
      textEn: state.protocolError,
      detail: stableDetail(parsed),
    })
    return
  }
  if (/tool_result|tool\.result|tool_end/.test(type)) {
    state.sawProtocol = true
    emit({
      kind: 'tool_result',
      text: deepText(parsed.output ?? parsed.result ?? parsed.content) ?? 'Tool result',
      detail: stableDetail(parsed),
      tool: firstString(parsed.tool, parsed.toolName, parsed.name),
    })
    return
  }
  if (/tool_call|tool\.call|tool_start|tool_use/.test(type)) {
    state.sawProtocol = true
    const tool = firstString(
      parsed.tool,
      parsed.toolName,
      parsed.name,
      asRecord(parsed.tool)?.name,
    )
    emit({
      kind: 'tool_call',
      text: tool ? `Tool: ${tool}` : 'Tool call',
      textEn: tool ? `Tool: ${tool}` : 'Tool call',
      detail: stableDetail(parsed.input ?? parsed.arguments ?? parsed.args ?? parsed),
      ...(tool ? { tool } : {}),
    })
    return
  }
  if (/usage/.test(type) || parsed.usage) {
    state.sawProtocol = true
    emit({
      kind: 'usage',
      text: 'Usage updated',
      textEn: 'Usage updated',
      detail: stableDetail(parsed.usage ?? parsed),
    })
    return
  }
  if (/thinking/.test(type)) {
    state.sawProtocol = true
    const text = deepText(parsed.text ?? parsed.content ?? parsed.delta) ?? ''
    if (text) emit({ kind: 'thinking', text, textEn: text })
    return
  }
  if (/message|text|agent|assistant|content/.test(type)) {
    state.sawProtocol = true
    const text = deepText(parsed.text ?? parsed.content ?? parsed.delta ?? parsed.message) ?? ''
    if (text) emit({ kind: 'text', text, textEn: text })
    else emit({ kind: 'status', text: `PI ${type || 'event'}`, textEn: `PI ${type || 'event'}` })
    return
  }
  if (/status/.test(type)) {
    state.sawProtocol = true
    emit({ kind: 'status', text: deepText(parsed.message ?? parsed.status) ?? 'PI status' })
  }
}

export class DshAdapter extends BaseAdapter {
  readonly harness = 'DSH' as const

  override async probe(
    _config: HarnessConfigRuntime,
    command: string,
    timeoutMs: number,
  ): Promise<AdapterProbeResult> {
    return probeCommand(command, timeoutMs, dshVersionArgs(command, 'runtime'))
  }

  async startRun(context: AdapterRunContext): Promise<AdapterRunHandle> {
    let overlay: string | undefined
    if (context.coordinatorEnv) {
      overlay = path.join(context.tempDir, 'coordinator.patch.yml')
      const disabled = [
        'tool-bash', 'tool-pwsh', 'tool-jobs', 'tool-fs', 'tool-fs-search', 'tool-skill', 'tool-agent-team',
        'tool-subagent', 'tool-subagent-fork', 'tool-subagent-control', 'tool-workflow', 'tool-web', 'tool-todo', 'tool-goal',
      ].map(id => ({ id, disabled: true }))
      const selection = context.model && context.provider ? [{
        id: 'agent-default-model',
        config: {
          provider: context.provider,
          model: context.model,
          ...(context.reasoningEffort && context.reasoningEffort !== 'default' ? { reasoningEffort: context.reasoningEffort } : {}),
        },
      }] : []
      fs.writeFileSync(overlay, JSON.stringify([...disabled, ...selection]), { mode: 0o600, flag: 'wx' })
    }
    const args = dshRunArgs(context.command, {
      readOnly: !!context.coordinatorEnv,
      patch: overlay,
    })
    return startParsedProcess({
      context,
      harness: 'DSH',
      args,
      stdin: context.prompt,
      initialState: { readOnly: !!context.coordinatorEnv },
      parseLine: parseDshLine,
      classify: (state) => {
        const error = completionFailureReason(state)
        if (error) return { outcome: 'failure', reason: error }
        if (!state.sawJson) {
          return { outcome: 'failure', reason: 'DSH produced no JSON protocol output.' }
        }
        if (!state.sawFinal) {
          return { outcome: 'failure', reason: 'DSH exited 0 without a final event.' }
        }
        const reason = state.finalReason?.trim().toLowerCase()
        if (!reason) {
          return { outcome: 'failure', reason: 'DSH final event had no reason field.' }
        }
        if (!['completed', 'complete', 'success', 'succeeded', 'done', 'finished', 'end_turn', 'stop'].includes(reason)) {
          return {
            outcome: 'failure',
            reason: `DSH final.reason was not successful: ${state.finalReason}`,
          }
        }
        return { outcome: 'success', reason: `DSH completed with final.reason=${state.finalReason}.` }
      },
    })
  }
}

function parseDshLine(
  parsed: Record<string, unknown>,
  state: ParserState,
  emit: (event: NormalizedAdapterEvent) => void,
): void {
  const type = firstString(parsed.type, parsed.event)?.toLowerCase() ?? ''
  const sessionId = extractSessionId(parsed)
  if (sessionId) state.sessionId = sessionId
  if (type === 'session' || /session/.test(type)) {
    state.sawProtocol = true
    emit({ kind: 'session', text: 'DSH session started.', textEn: 'DSH session started.' })
    return
  }
  if (type === 'final' || /final|complete/.test(type)) {
    state.sawProtocol = true
    state.sawFinal = true
    const reasonRecord = asRecord(parsed.reason)
    const embeddedError = reasonRecord?.error ?? parsed.error
    if (embeddedError !== undefined && embeddedError !== null) {
      state.sawError = true
      state.protocolError = formatDshFailureReason(
        deepText(embeddedError) ?? 'DSH final event reported an error.',
        { writeMode: !state.readOnly },
      )
      emit({
        kind: 'error',
        text: state.protocolError,
        textEn: state.protocolError,
        detail: stableDetail(parsed),
      })
      return
    }
    state.finalReason = firstString(parsed.reason, reasonRecord?.kind, reasonRecord?.status, parsed.status)
    emit({
      kind: 'final',
      text: deepText(parsed.text ?? parsed.message) ?? `DSH final: ${state.finalReason ?? 'unknown'}`,
      textEn: deepText(parsed.text ?? parsed.message) ?? `DSH final: ${state.finalReason ?? 'unknown'}`,
      detail: stableDetail(parsed),
    })
    return
  }
  if (type === 'error' || /error|fatal/.test(type)) {
    state.sawProtocol = true
    state.sawError = true
    state.protocolError = formatDshFailureReason(
      deepText(parsed.error ?? parsed.message) ?? 'DSH reported an error event.',
      { writeMode: !state.readOnly },
    )
    emit({
      kind: 'error',
      text: state.protocolError,
      textEn: state.protocolError,
      detail: stableDetail(parsed),
    })
    return
  }
  if (type === 'tool_call' || /tool_call|tool_use/.test(type)) {
    state.sawProtocol = true
    const tool = firstString(parsed.tool, parsed.name, parsed.toolName, asRecord(parsed.tool)?.name)
    emit({
      kind: 'tool_call',
      text: tool ? `Tool: ${tool}` : 'Tool call',
      textEn: tool ? `Tool: ${tool}` : 'Tool call',
      detail: stableDetail(parsed.input ?? parsed.args ?? parsed.arguments ?? parsed),
      ...(tool ? { tool } : {}),
    })
    return
  }
  if (type === 'tool_result' || /tool_result/.test(type)) {
    state.sawProtocol = true
    const resultText = formatDshFailureReason(
      deepText(parsed.output ?? parsed.result ?? parsed.content) ?? 'Tool result',
      { writeMode: !state.readOnly },
    )
    emit({
      kind: 'tool_result',
      text: resultText,
      textEn: resultText,
      detail: stableDetail(parsed),
      tool: firstString(parsed.tool, parsed.name),
    })
    return
  }
  if (type === 'thinking' || /thinking/.test(type)) {
    state.sawProtocol = true
    const text = deepText(parsed.text ?? parsed.content) ?? ''
    if (text) emit({ kind: 'thinking', text, textEn: text })
    return
  }
  if (type === 'text' || type === 'message' || /text|message/.test(type)) {
    state.sawProtocol = true
    const text = deepText(parsed.text ?? parsed.content ?? parsed.message) ?? ''
    if (text) emit({ kind: 'text', text, textEn: text })
    return
  }
  if (type === 'status' || /status/.test(type)) {
    state.sawProtocol = true
    emit({
      kind: 'status',
      text: deepText(parsed.message ?? parsed.status) ?? 'DSH status',
      detail: stableDetail(parsed),
    })
  }
}

const MAX_OPENCODE_PROMPT_BYTES = process.platform === 'win32' ? 24_000 : 60_000

export function assertPromptLengthSupported(harness: Harness, prompt: string): void {
  if (harness !== 'OPENCODE') return
  const bytes = Buffer.byteLength(prompt, 'utf8')
  if (bytes > MAX_OPENCODE_PROMPT_BYTES) {
    throw new ApiError(
      422,
      'CAPABILITY_UNSUPPORTED',
      `OPENCODE CLI 模式通过单个 argv 传入任务；当前提示 ${bytes} 字节，超过安全上限 ${MAX_OPENCODE_PROMPT_BYTES} 字节。请缩短任务或等待后续 stdin/API 接入。`,
      `OPENCODE CLI mode passes the task as one argv value; ${bytes} bytes exceeds the safe ${MAX_OPENCODE_PROMPT_BYTES}-byte limit. Shorten the task or wait for stdin/API integration.`,
      { harness, promptBytes: bytes, limit: MAX_OPENCODE_PROMPT_BYTES },
    )
  }
}

export class OpenCodeAdapter extends BaseAdapter {
  readonly harness = 'OPENCODE' as const

  async startRun(context: AdapterRunContext): Promise<AdapterRunHandle> {
    // The prompt is handed over through a file, so newlines and argv length
    // cannot break the Windows command line. The path (not the prompt text) is
    // the final argv value, matching the documented CLI form.
    const promptPath = path.resolve(
      context.tempDir,
      `${context.runId}-${context.attempt}.opencode-prompt.md`,
    )
    // Coordinator runs rely on inline deny-all permissions; OpenCode v2 only
    // applies OPENCODE_CONFIG_CONTENT to a private --standalone server.
    const args = context.coordinatorEnv
      ? ['--standalone', 'run', '--format', 'json']
      : ['run', '--format', 'json']
    if (!context.coordinatorEnv) {
      fs.mkdirSync(context.tempDir, { recursive: true, mode: 0o700 })
      fs.writeFileSync(promptPath, context.prompt, { mode: 0o600, flag: 'w' })
      args.push('--auto')
    }
    if (context.model) {
      const base = context.provider
        ? `${context.provider}/${context.model}`
        : context.model
      const modelRef =
        context.reasoningEffort && context.reasoningEffort !== 'default'
          ? `${base}#${context.reasoningEffort}`
          : base
      args.push('--model', modelRef)
    }
    if (!context.coordinatorEnv) args.push(promptPath)
    return startParsedProcess({
      context,
      args,
      ...(context.coordinatorEnv ? { stdin: context.prompt } : {}),
      parseLine: parseOpenCodeLine,
      cleanup: async () => {
        if (!context.coordinatorEnv) await fs.promises.rm(promptPath, { force: true })
      },
      classify: (state) => {
        const error = completionFailureReason(state)
        if (error) return { outcome: 'failure', reason: error }
        if (!state.sawProtocol) {
          return {
            outcome: 'failure',
            reason: 'OPENCODE emitted no recognized JSON protocol fields; success is not inferred.',
          }
        }
        if (!state.sawFinal) {
          return {
            outcome: 'failure',
            reason: 'OPENCODE exited 0 without a recognized completion event.',
          }
        }
        return { outcome: 'success', reason: 'OPENCODE completed with a recognized final event.' }
      },
    })
  }
}

function parseOpenCodeLine(
  parsed: Record<string, unknown>,
  state: ParserState,
  emit: (event: NormalizedAdapterEvent) => void,
): void {
  const type = firstString(parsed.type, parsed.event)?.toLowerCase() ?? ''
  const part = asRecord(parsed.part) ?? asRecord(parsed.data)
  const sessionId = extractSessionId(parsed) ?? firstString(part?.sessionId, part?.sessionID)
  if (sessionId) {
    state.sessionId = sessionId
    state.sawProtocol = true
  }
  if (type === 'error' || type.includes('error') || part?.type === 'error') {
    state.sawProtocol = true
    state.sawError = true
    state.protocolError =
      deepText(parsed.error ?? parsed.message ?? part?.error ?? part?.message) ??
      'OPENCODE reported an error event.'
    emit({ kind: 'error', text: state.protocolError, textEn: state.protocolError, detail: stableDetail(parsed) })
    return
  }
  if (
    type === 'result' ||
    type === 'final' ||
    type === 'done' ||
    type === 'message_complete' ||
    type.includes('session.idle')
  ) {
    state.sawProtocol = true
    state.sawFinal = true
    state.finalReason = firstString(parsed.reason, part?.reason, type) ?? type
    emit({
      kind: 'final',
      text: deepText(parsed.text ?? part?.text ?? parsed.message) ?? 'OPENCODE completed.',
      textEn: deepText(parsed.text ?? part?.text ?? parsed.message) ?? 'OPENCODE completed.',
      detail: stableDetail(parsed),
    })
    return
  }
  if (type === 'step_finish' || type === 'step-finish') {
    state.sawProtocol = true
    const reason = firstString(parsed.reason, part?.reason) ?? ''
    if (/error|fail|abort|cancel|timeout/i.test(reason)) {
      state.sawError = true
      state.protocolError = `OPENCODE step_finish reason=${reason}`
      emit({ kind: 'error', text: state.protocolError, textEn: state.protocolError })
    } else {
      state.sawFinal = true
      state.finalReason = reason || 'step_finish'
    }
    return
  }
  if (/tool_use|tool_call|tool-start|tool_start/.test(type) || part?.type === 'tool') {
    state.sawProtocol = true
    const tool = firstString(
      parsed.tool,
      parsed.name,
      part?.tool,
      part?.name,
      asRecord(part?.state)?.title,
    )
    emit({
      kind: 'tool_call',
      text: tool ? `Tool: ${tool}` : 'Tool call',
      textEn: tool ? `Tool: ${tool}` : 'Tool call',
      detail: stableDetail(parsed.input ?? part?.input ?? part?.state ?? parsed),
      ...(tool ? { tool } : {}),
    })
    return
  }
  if (/tool_result|tool-result/.test(type)) {
    state.sawProtocol = true
    emit({
      kind: 'tool_result',
      text: deepText(parsed.output ?? part?.output ?? part?.text) ?? 'Tool result',
      detail: stableDetail(parsed),
      tool: firstString(parsed.tool, part?.tool),
    })
    return
  }
  if (type === 'text' || part?.type === 'text' || /assistant|message/.test(type)) {
    const text = deepText(parsed.text ?? part?.text ?? parsed.content ?? part?.content) ?? ''
    if (text) {
      state.sawProtocol = true
      emit({ kind: 'text', text, textEn: text })
    }
    return
  }
  if (/thinking|reasoning/.test(type)) {
    state.sawProtocol = true
    const text = deepText(parsed.text ?? part?.text ?? parsed.content) ?? ''
    if (text) emit({ kind: 'thinking', text, textEn: text })
    return
  }
  if (/usage|tokens/.test(type)) {
    state.sawProtocol = true
    emit({ kind: 'usage', text: 'Usage updated', textEn: 'Usage updated', detail: stableDetail(parsed) })
  }
}

export async function probeCommand(
  command: string,
  timeoutMs: number,
  args: string[] = ['--version'],
): Promise<AdapterProbeResult> {
  const startedAt = Date.now()
  const result = await runCommandCapture(command, args, {
    timeoutMs,
    maxOutputBytes: 64 * 1024,
  })
  const latencyMs = Date.now() - startedAt
  const lastProbeAt = new Date().toISOString()
  const output = `${result.stdout}\n${result.stderr}`.trim()
  const firstLine = output.split(/\r?\n/, 1)[0]?.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 240) ?? ''
  const version = output.match(/v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/)?.[1] ?? ''
  if (result.errorCode) {
    return {
      status: 'offline',
      latencyMs,
      version: '',
      lastProbeAt,
      probeError: redactRuntimeText(`${result.errorCode}: ${result.errorMessage ?? 'spawn failed'}`),
      resolvedCommand: command,
    }
  }
  if (result.timedOut) {
    return {
      status: 'offline',
      latencyMs,
      version,
      lastProbeAt,
      probeError: `Probe timed out after ${timeoutMs}ms`,
      resolvedCommand: command,
    }
  }
  if (result.exitCode !== 0) {
    return {
      status: 'offline',
      latencyMs,
      version,
      lastProbeAt,
      probeError: redactRuntimeText(
        `--version exited ${result.exitCode}${firstLine ? `: ${firstLine}` : ''}`,
      ),
      resolvedCommand: command,
    }
  }
  return {
    status: version ? 'online' : 'degraded',
    latencyMs,
    version,
    lastProbeAt,
    ...(version
      ? {}
      : { probeError: redactRuntimeText(firstLine || 'No semver found in --version output') }),
    resolvedCommand: command,
  }
}

export class AdapterRegistry {
  private readonly adapters = new Map<Harness, HarnessAdapter>()

  constructor(private readonly env: RuntimeEnvironment) {
    for (const adapter of [new DshAdapter(), new OpenCodeAdapter(), new PiAdapter()]) {
      this.adapters.set(adapter.harness, adapter)
    }
  }

  get(harness: Harness): HarnessAdapter {
    const adapter = this.adapters.get(harness)
    if (!adapter) throw new ApiError(404, 'RESOURCE_NOT_FOUND', '未知 Harness。', 'Unknown harness.', { harness })
    return adapter
  }

  async probe(
    harness: Harness,
    config: HarnessConfigRuntime,
    timeoutMs: number,
  ): Promise<AdapterProbeResult> {
    const command = resolveHarnessCommand(
      this.env.commandOverrides[harness] ?? config.endpoint,
    )
    return this.get(harness).probe(config, command, timeoutMs)
  }

  createSessionToken(runId: string): string {
    return `relay-${runId.toLowerCase()}-${makeId('S').toLowerCase()}`
  }
}
