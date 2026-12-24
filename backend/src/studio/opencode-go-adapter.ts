import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import crossSpawn from 'cross-spawn'
import { sanitizeChildProcessEnv } from '../process.js'
import { LfLineDecoder, terminateProcessTree } from '../process.js'
import type { StudioReasoningEffort, StudioUsage } from '../types/studio.js'
import {
  OPENCODE_GO_MODEL_ID,
  OPENCODE_GO_PROVIDER,
  OPENCODE_GO_REASONING_OPTIONS,
  OPENCODE_GO_REMOTE_MODEL,
} from './opencode-go.js'
import {
  buildRoleSystemMessage,
  normalizeRoleInstructions,
  ReplyAdapterError,
  type ReplyAdapter,
  type ReplyAdapterRequest,
  type ReplyAdapterResult,
} from './reply-adapter.js'

export {
  OPENCODE_GO_MODEL_ID,
  OPENCODE_GO_PROVIDER,
  OPENCODE_GO_REASONING_OPTIONS,
  OPENCODE_GO_REMOTE_MODEL,
} from './opencode-go.js'

export const OPENCODE_GO_MODEL_REF = `${OPENCODE_GO_PROVIDER}/${OPENCODE_GO_REMOTE_MODEL}`
export const OPENCODE_GO_AGENT_ID = 'studio-text-chat'
export const OPENCODE_TEMP_UNAVAILABLE_CODE = 'OPENCODE_TEMP_UNAVAILABLE'
export const OPENCODE_TEMP_UNAVAILABLE_MESSAGE =
  '无法创建 OpenCode 临时工作目录，请检查应用数据目录/临时目录写入权限或磁盘空间'

const OPENCODE_GO_BINARY = 'opencode'
// Fixed invocation: never accepts user-configured binaries or arbitrary flags.
// Prompt content is written to stdin and never passed as an argument, and
// --auto / --session / --continue / --file are deliberately absent.
const OPENCODE_GO_MODEL_VARIANTS: Record<'low' | 'medium' | 'high', string> = {
  low: 'low',
  medium: 'high',
  high: 'max',
}

function opencodeGoModelRefFor(effort: StudioReasoningEffort | null | undefined): string {
  if (effort === undefined || effort === null || effort === 'auto') return OPENCODE_GO_MODEL_REF
  const variant = OPENCODE_GO_MODEL_VARIANTS[effort]
  return `${OPENCODE_GO_MODEL_REF}#${variant}`
}

function buildOpencodeGoArgs(modelRef: string): string[] {
  return [
    'run',
    '--standalone',
    '--archived',
    '--model',
    modelRef,
    '--agent',
    OPENCODE_GO_AGENT_ID,
    '--format',
    'json',
  ]
}

const DEFAULT_TIMEOUT_MS = 60_000
const MAX_LINE_BYTES = 1024 * 1024
const MAX_TEXT_CHARS = 4 * 1024 * 1024
const MAX_STDERR_BYTES = 64 * 1024
const MAX_REQUEST_ID_CHARS = 256

const TEXT_ONLY_SYSTEM_PROMPT =
  'You are a text-only assistant. No tools, files, repositories, or external services are available. Answer the user message directly in plain text.'

function buildOpencodeConfig(roleInstructions: string | null): Record<string, unknown> {
  return {
    default_agent: OPENCODE_GO_AGENT_ID,
    agents: {
      [OPENCODE_GO_AGENT_ID]: {
        description: 'Studio fixed text-only assistant',
        mode: 'primary',
        // Platform boundaries stay first; optional Bot role instructions are
        // clearly delimited user configuration and cannot change permissions.
        system: roleInstructions
          ? `${TEXT_ONLY_SYSTEM_PROMPT}\n\n${buildRoleSystemMessage(roleInstructions)}`
          : TEXT_ONLY_SYSTEM_PROMPT,
        permissions: [{ action: '*', resource: '*', effect: 'deny' }],
      },
    },
    permissions: [{ action: '*', resource: '*', effect: 'deny' }],
    policies: [
      { action: 'tool.use', resource: '*', effect: 'deny' },
      { action: 'mcp.use', resource: '*', effect: 'deny' },
      { action: 'skill.use', resource: '*', effect: 'deny' },
      { action: 'plugin.use', resource: '*', effect: 'deny' },
    ],
    instructions: [],
    snapshots: false,
  }
}

type SpawnImpl = (command: string, args: string[], options: SpawnOptions) => ChildProcess

export interface OpenCodeGoLogger {
  warn: (obj: unknown, message?: string) => void
}

export interface OpenCodeGoReplyAdapterOptions {
  requestTimeoutMs?: number
  /** App-controlled data directory; its tmp subdirectory is the preferred temp root. */
  dataDir?: string
  /** Optional logger; temp-root failures are logged with sanitized reason codes only. */
  logger?: OpenCodeGoLogger
  /** Internal test seam only; production always invokes the fixed opencode CLI. */
  spawnProcess?: SpawnImpl
}

interface PreparedPrompt {
  prompt: string
  modelRef: string
}

interface TempWorkspace {
  root: string
  configDir: string
  workDir: string
  tmpDir: string
}

interface TempCandidate {
  source: 'dataDir' | 'os.tmpdir'
  dir: string
}

interface ExitInfo {
  code: number | null
  signal: NodeJS.Signals | null
  spawnError?: NodeJS.ErrnoException
  forced?: boolean
}

interface ParsedUsage {
  inputTokens: number | null
  outputTokens: number | null
  cachedInputTokens: number | null
  sawUsage: boolean
}

/**
 * Dedicated adapter for the one fixed OpenCode Go text model. It uses the
 * locally logged-in official OpenCode CLI in an isolated, empty temporary
 * workspace with a temporary config that denies every tool, MCP server, skill,
 * plugin and permission prompt. No credentials are read or copied by Studio.
 */
export class OpenCodeGoReplyAdapter implements ReplyAdapter {
  readonly name = 'opencode-go'
  private readonly timeoutMs: number
  private readonly spawnProcess: SpawnImpl
  private readonly dataDir: string | undefined
  private readonly logger: OpenCodeGoLogger | undefined

  constructor(options: OpenCodeGoReplyAdapterOptions = {}) {
    const timeout = options.requestTimeoutMs
    this.timeoutMs =
      typeof timeout === 'number' && Number.isFinite(timeout) && timeout > 0
        ? timeout
        : DEFAULT_TIMEOUT_MS
    this.spawnProcess =
      options.spawnProcess ??
      ((command, args, spawnOptions) => crossSpawn(command, args, spawnOptions))
    this.dataDir =
      typeof options.dataDir === 'string' && options.dataDir.trim()
        ? path.resolve(options.dataDir.trim())
        : undefined
    this.logger = options.logger
  }

  async generate(
    request: ReplyAdapterRequest,
    signal: AbortSignal,
    onDelta: (text: string) => void | Promise<void>,
  ): Promise<ReplyAdapterResult> {
    const prepared = preparePrompt(request)
    const roleInstructions = normalizeRoleInstructions(request)
    if (signal.aborted) throw abortError()
    const startedAt = Date.now()
    const configJson = `${JSON.stringify(buildOpencodeConfig(roleInstructions), null, 2)}\n`
    const workspace = await this.createTempWorkspace(configJson)
    try {
      if (signal.aborted) throw abortError()
      return await this.runCli(
        workspace,
        prepared.modelRef,
        prepared.prompt,
        request,
        signal,
        onDelta,
        startedAt,
      )
    } finally {
      await fs.promises
        .rm(workspace.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
        .catch(() => {})
    }
  }

  private tempCandidates(): TempCandidate[] {
    const candidates: TempCandidate[] = []
    const seen = new Set<string>()
    const add = (source: TempCandidate['source'], dir: string) => {
      const resolved = path.resolve(dir)
      if (seen.has(resolved)) return
      seen.add(resolved)
      candidates.push({ source, dir: resolved })
    }
    if (this.dataDir) add('dataDir', path.join(this.dataDir, 'tmp'))
    try {
      const systemTemp = os.tmpdir()
      if (typeof systemTemp === 'string' && systemTemp.trim()) {
        add('os.tmpdir', systemTemp.trim())
      }
    } catch {
      // os.tmpdir itself is best-effort; dataDir remains the preferred root.
    }
    return candidates
  }

  private async createTempWorkspace(configJson: string): Promise<TempWorkspace> {
    for (const candidate of this.tempCandidates()) {
      let root: string | undefined
      try {
        if (candidate.source === 'dataDir') {
          await fs.promises.mkdir(candidate.dir, { recursive: true, mode: 0o700 })
          await fs.promises.chmod(candidate.dir, 0o700).catch(() => {})
        } else {
          const stat = await fs.promises.stat(candidate.dir)
          if (!stat.isDirectory()) {
            throw Object.assign(new Error('not a directory'), { code: 'ENOTDIR' })
          }
        }
        root = await fs.promises.mkdtemp(path.join(candidate.dir, 'matrix-opencode-go-'))
        await fs.promises.chmod(root, 0o700).catch(() => {})
        const configDir = path.join(root, 'config')
        const workDir = path.join(root, 'work')
        const tmpDir = path.join(root, 'tmp')
        await fs.promises.mkdir(configDir, { recursive: true, mode: 0o700 })
        await fs.promises.mkdir(workDir, { recursive: true, mode: 0o700 })
        await fs.promises.mkdir(tmpDir, { recursive: true, mode: 0o700 })
        await fs.promises.chmod(tmpDir, 0o700).catch(() => {})
        await fs.promises.writeFile(
          path.join(configDir, 'opencode.json'),
          configJson,
          { encoding: 'utf8', mode: 0o600 },
        )
        return { root, configDir, workDir, tmpDir }
      } catch (error) {
        if (root) {
          await fs.promises
            .rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
            .catch(() => {})
        }
        // Never log raw paths or OS messages; only a normalized reason code.
        this.logger?.warn(
          { candidate: candidate.source, code: safeFsErrorCode(error) },
          'OpenCode Go temporary directory unavailable',
        )
      }
    }
    throw new ReplyAdapterError(
      OPENCODE_TEMP_UNAVAILABLE_CODE,
      OPENCODE_TEMP_UNAVAILABLE_MESSAGE,
      true,
    )
  }

  private async runCli(
    dirs: TempWorkspace,
    modelRef: string,
    prompt: string,
    request: ReplyAdapterRequest,
    signal: AbortSignal,
    onDelta: (text: string) => void | Promise<void>,
    startedAt: number,
  ): Promise<ReplyAdapterResult> {
    let child: ChildProcess
    try {
      child = this.spawnProcess(OPENCODE_GO_BINARY, buildOpencodeGoArgs(modelRef), {
        cwd: dirs.workDir,
        env: buildCliEnvironment(dirs.configDir, dirs.tmpDir),
        shell: false,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: 'pipe',
      })
    } catch (error) {
      throw spawnFailure(error)
    }

    const usage: ParsedUsage = {
      inputTokens: null,
      outputTokens: null,
      cachedInputTokens: null,
      sawUsage: false,
    }
    const partTexts = new Map<string, string>()
    let text = ''
    let requestId: string | undefined
    let failure: unknown = null
    let timedOut = false
    let aborted = false
    let terminating = false
    let forceTimer: NodeJS.Timeout | undefined
    let stderrBytes = 0
    let exitInfo: ExitInfo | undefined
    let resolveExit!: (info: ExitInfo) => void
    const exitPromise = new Promise<ExitInfo>((resolve) => {
      resolveExit = resolve
    })
    const finishExit = (info: ExitInfo) => {
      if (exitInfo) return
      exitInfo = info
      resolveExit(info)
    }
    const terminate = () => {
      if (terminating || exitInfo) return
      terminating = true
      if (forceTimer) clearTimeout(forceTimer)
      forceTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // Process may already be gone.
        }
        finishExit({ code: null, signal: 'SIGKILL', forced: true })
      }, 3_000)
      forceTimer.unref?.()
      void terminateProcessTree(child.pid, {
        platform: process.platform,
        processGroup: process.platform !== 'win32',
        graceMs: 250,
      }).catch(() => {})
    }
    const fail = (error: unknown) => {
      if (!failure) failure = error
      terminate()
    }
    const timeoutTimer = setTimeout(() => {
      timedOut = true
      fail(new ReplyAdapterError('PROVIDER_TIMEOUT', '模型服务响应超时。', true))
    }, this.timeoutMs)
    timeoutTimer.unref?.()
    const onAbort = () => {
      aborted = true
      terminate()
    }
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()

    child.once('error', (error: NodeJS.ErrnoException) => {
      finishExit({ code: null, signal: null, spawnError: error })
    })
    child.once('close', (code, closeSignal) => {
      finishExit({ code, signal: closeSignal as NodeJS.Signals | null })
    })

    const stdoutDecoder = new LfLineDecoder(MAX_LINE_BYTES)
    const stderrDecoder = new LfLineDecoder(MAX_LINE_BYTES)
    let processing: Promise<void> = Promise.resolve()
    const processLine = async (line: string): Promise<void> => {
      if (failure) return
      const trimmed = line.replace(/^\uFEFF/, '').trim()
      if (!trimmed) return
      let event: unknown
      try {
        event = JSON.parse(trimmed) as unknown
      } catch {
        throw new ReplyAdapterError('PROVIDER_PROTOCOL_ERROR', '模型服务返回了无效的流式数据。', true)
      }
      if (!isRecord(event)) {
        throw new ReplyAdapterError('PROVIDER_PROTOCOL_ERROR', '模型服务返回了无效的流式数据。', true)
      }
      if (typeof event.sessionID === 'string' && event.sessionID.trim() && !requestId) {
        requestId = event.sessionID.trim().slice(0, MAX_REQUEST_ID_CHARS)
      }
      const type = typeof event.type === 'string' ? event.type : ''
      if (type === 'error') {
        throw new ReplyAdapterError('OPENCODE_CLI_FAILED', '本机 OpenCode 生成失败。', false)
      }
      if (type === 'tool_use' || type === 'tool') {
        throw new ReplyAdapterError(
          'OPENCODE_CLI_TOOL_BLOCKED',
          '当前模型为纯文本对话，已拒绝工具调用。',
          false,
        )
      }
      if (type === 'reasoning') return
      if (type === 'step_finish') {
        applyStepUsage(usage, event.part)
        return
      }
      if (type !== 'text') return
      const part = isRecord(event.part) ? event.part : null
      if (!part || typeof part.text !== 'string') {
        throw new ReplyAdapterError('PROVIDER_PROTOCOL_ERROR', '模型服务返回了无效的文本事件。', true)
      }
      const partId = typeof part.id === 'string' && part.id ? part.id : undefined
      const previous = partId ? partTexts.get(partId) ?? '' : ''
      let delta = part.text
      if (partId) {
        if (part.text === previous) return
        if (part.text.startsWith(previous)) delta = part.text.slice(previous.length)
        partTexts.set(partId, part.text)
      }
      if (!delta) return
      if (text.length + delta.length > MAX_TEXT_CHARS) {
        throw new ReplyAdapterError('PROVIDER_RESPONSE_TOO_LARGE', '模型服务响应内容超过大小限制。', false)
      }
      text += delta
      try {
        await onDelta(delta)
      } catch (error) {
        fail(error)
      }
    }
    const handleOverflow = (bytes: number) => {
      void bytes
      fail(
        new ReplyAdapterError('PROVIDER_RESPONSE_TOO_LARGE', '模型服务响应内容超过大小限制。', false),
      )
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      if (failure) return
      const decoded = stdoutDecoder.push(chunk)
      if (decoded.overflows.length > 0) {
        handleOverflow(decoded.overflows.reduce((sum, item) => sum + item.bytes, 0))
        return
      }
      for (const line of decoded.lines) {
        processing = processing.then(() => processLine(line)).catch((error) => fail(error))
      }
    })
    child.stdout?.on('end', () => {
      const tail = stdoutDecoder.end()
      if (tail.overflows.length > 0) {
        handleOverflow(tail.overflows.reduce((sum, item) => sum + item.bytes, 0))
      }
      for (const line of tail.lines) {
        processing = processing.then(() => processLine(line)).catch((error) => fail(error))
      }
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      // Stderr is intentionally never persisted or surfaced: it may contain
      // provider bodies, account details or other sensitive diagnostics.
      const remaining = MAX_STDERR_BYTES - stderrBytes
      if (remaining > 0) {
        stderrBytes += Math.min(remaining, chunk.length)
      }
      const decoded = stderrDecoder.push(chunk)
      for (const _line of decoded.lines) {
        // Discard.
      }
    })
    child.stderr?.on('end', () => {
      stderrDecoder.end()
    })
    child.stdin?.on('error', () => {
      // EPIPE is expected when the CLI exits before consuming stdin.
    })
    child.stdin?.end(prompt, 'utf8')

    const exit = await exitPromise
    await processing
    clearTimeout(timeoutTimer)
    if (forceTimer) clearTimeout(forceTimer)
    signal.removeEventListener('abort', onAbort)

    if (failure) {
      if (failure instanceof ReplyAdapterError) throw failure
      if (aborted || signal.aborted) throw abortError()
      if (timedOut) throw new ReplyAdapterError('PROVIDER_TIMEOUT', '模型服务响应超时。', true)
      throw new ReplyAdapterError('OPENCODE_CLI_FAILED', '本机 OpenCode 生成失败。', false)
    }
    if (aborted || signal.aborted) throw abortError()
    if (timedOut) throw new ReplyAdapterError('PROVIDER_TIMEOUT', '模型服务响应超时。', true)
    if (exit.spawnError) throw spawnFailure(exit.spawnError)
    if (exit.forced || exit.signal || exit.code !== 0) {
      throw new ReplyAdapterError('OPENCODE_CLI_FAILED', '本机 OpenCode 生成失败。', false)
    }
    if (!text) {
      throw new ReplyAdapterError('PROVIDER_EMPTY_RESPONSE', '模型服务返回了空响应。', true)
    }
    const studioUsage: StudioUsage = {
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cachedInputTokens: usage.cachedInputTokens,
      generationMs: Math.max(1, Date.now() - startedAt),
      contextWindow: request.model.contextWindow ?? null,
      source: usage.sawUsage ? 'provider' : 'unknown',
    }
    return {
      text,
      ...(requestId ? { requestId } : {}),
      usage: studioUsage,
    }
  }
}

function preparePrompt(request: ReplyAdapterRequest): PreparedPrompt {
  if (request.model?.id !== OPENCODE_GO_MODEL_ID) {
    throw new ReplyAdapterError('INVALID_REQUEST', '该适配器仅支持固定的开放代码 Go 文本模型。', false)
  }
  if (Array.isArray(request.attachments) && request.attachments.length > 0) {
    throw new ReplyAdapterError(
      'CAPABILITY_UNSUPPORTED',
      '当前模型仅支持纯文本对话，不支持附件或图片输入。',
      false,
    )
  }
  const effort = request.reasoningEffort
  if (
    effort !== undefined &&
    effort !== null &&
    effort !== 'auto' &&
    effort !== 'low' &&
    effort !== 'medium' &&
    effort !== 'high'
  ) {
    throw new ReplyAdapterError('INVALID_REQUEST', '不支持的推理强度。', false)
  }
  if (typeof request.body !== 'string' || !request.body.trim()) {
    throw new ReplyAdapterError('INVALID_REQUEST', '消息内容不能为空。', false)
  }
  const history: Array<{ role: 'user' | 'assistant'; text: string }> = []
  for (const entry of Array.isArray(request.history) ? request.history : []) {
    if (!entry || typeof entry.text !== 'string' || entry.text.length === 0) continue
    if (entry.role !== 'user' && entry.role !== 'assistant') continue
    history.push({ role: entry.role, text: entry.text })
  }
  const modelRef = opencodeGoModelRefFor(effort)
  if (history.length === 0) return { prompt: request.body, modelRef }
  const lines = [
    '以下是一个会话中已完成的历史对话，仅作为上下文参考。',
    '请直接回答最后一条用户消息，只输出给用户的纯文本内容，不要调用任何工具。',
    '',
    '--- 历史对话开始 ---',
  ]
  for (const entry of history) {
    lines.push(entry.role === 'user' ? '用户：' : '助手：')
    lines.push(entry.text)
  }
  lines.push('--- 历史对话结束 ---', '', '当前用户消息：', request.body)
  return { prompt: lines.join('\n'), modelRef }
}

const PRIVATE_ENV_NAMES = new Set([
  'OPENCODE_CONFIG',
  'OPENCODE_CONFIG_CONTENT',
  'OPENCODE_CONFIG_DIR',
  'OPENCODE_PERMISSION',
  'RELAY_AUTH_TOKEN',
])
const PRIVATE_ENV_PREFIXES = ['MATRIX_STUDIO_KEY_', 'MATRIX_STUDIO_URL_']

function shouldRemovePrivateEnv(name: string): boolean {
  const upper = name.toUpperCase()
  return (
    PRIVATE_ENV_NAMES.has(upper) ||
    PRIVATE_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))
  )
}

const CLI_TEMP_ENV_NAMES = new Set(['TEMP', 'TMP', 'TMPDIR'])

function buildCliEnvironment(configDir: string, tempDir: string): NodeJS.ProcessEnv {
  // Drop inherited control-plane tokens, Studio secrets and generic secrets,
  // while preserving HOME/APPDATA/etc. so the locally logged-in OpenCode CLI
  // can find its own existing login state.
  const env: NodeJS.ProcessEnv = sanitizeChildProcessEnv(process.env)
  for (const name of Object.keys(env)) {
    const upper = name.toUpperCase()
    if (shouldRemovePrivateEnv(name) || CLI_TEMP_ENV_NAMES.has(upper)) delete env[name]
  }
  // Never inherit a broken parent TEMP/TMP/TMPDIR (for example, a path that
  // points at a regular file). Always point the CLI at the controlled,
  // writable workspace temp directory instead.
  env.TEMP = tempDir
  env.TMP = tempDir
  env.TMPDIR = tempDir
  env.OPENCODE_CONFIG_DIR = configDir
  env.OPENCODE_DISABLE_PROJECT_CONFIG = '1'
  env.OPENCODE_DISABLE_AUTOUPDATE = '1'
  env.OPENCODE_DISABLE_CLAUDE_CODE = '1'
  env.OPENCODE_DISABLE_EXTERNAL_SKILLS = '1'
  return env
}

function applyStepUsage(usage: ParsedUsage, rawPart: unknown): void {
  if (!isRecord(rawPart) || !isRecord(rawPart.tokens)) return
  const tokens = rawPart.tokens
  const input = readTokenCount(tokens.input)
  const output = readTokenCount(tokens.output)
  const cache = isRecord(tokens.cache) ? tokens.cache : null
  const cached = cache ? readTokenCount(cache.read) : null
  if (input !== null) {
    usage.inputTokens = (usage.inputTokens ?? 0) + input
    usage.sawUsage = true
  }
  if (output !== null) {
    usage.outputTokens = (usage.outputTokens ?? 0) + output
    usage.sawUsage = true
  }
  if (cached !== null) {
    usage.cachedInputTokens = (usage.cachedInputTokens ?? 0) + cached
    usage.sawUsage = true
  }
}

function readTokenCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.min(Math.trunc(value), Number.MAX_SAFE_INTEGER)
    : null
}

function spawnFailure(error: unknown): ReplyAdapterError {
  if (isRecord(error) && error.code === 'ENOENT') {
    return new ReplyAdapterError(
      'OPENCODE_CLI_NOT_FOUND',
      '未找到本机已登录的 OpenCode CLI。',
      false,
    )
  }
  return new ReplyAdapterError('OPENCODE_CLI_START_FAILED', '无法启动本机 OpenCode CLI。', false)
}

function safeFsErrorCode(error: unknown): string {
  if (isRecord(error) && typeof error.code === 'string') {
    const code = error.code.toUpperCase()
    if (/^[A-Z0-9_]{2,40}$/.test(code)) return code
  }
  return 'UNKNOWN'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function abortError(): Error {
  const error = new Error('Aborted')
  error.name = 'AbortError'
  return error
}
