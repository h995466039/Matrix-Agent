import { lstat, mkdtemp, realpath, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { AdapterRegistry } from '../adapters.js'
import { resolveHarnessCommand } from '../command-resolver.js'
import type { ConfigService } from '../config-service.js'
import { PublicOutputCapture } from '../conversation/public-output.js'
import { redactPublicText } from '../conversation/public-text.js'
import type { RelayDatabase } from '../db.js'
import type { RuntimeEnvironment } from '../env.js'
import type { RunManager } from '../run-manager.js'
import { opencodeDenyAllEnv } from '../opencode-permissions.js'
import { effectiveHarness } from '../routes/types.js'
import type { CoordinatorConfig, Harness } from '../types.js'
import { isInside, makeId } from '../util.js'

const MAX_PUBLIC_BYTES = 1024 * 1024
const ENGINE_TIMEOUT_MS = 120_000
const runtimeKeys = new Set([
  'PATH', 'PATHEXT', 'COMSPEC', 'SYSTEMROOT', 'WINDIR', 'HOME', 'USER', 'USERNAME', 'USERPROFILE',
  'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME',
  'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS',
])

function coordinatorEnv(harness: Harness, directory: string, authToken: string, roots: string[]): NodeJS.ProcessEnv {
  const child: NodeJS.ProcessEnv = { TMP: directory, TEMP: directory, TMPDIR: directory }
  for (const [key, value] of Object.entries(process.env)) {
    if (!value || (authToken && value.includes(authToken))) continue
    if (key.toUpperCase() === 'PATH') {
      child[key] = value.split(path.delimiter).filter(entry => path.isAbsolute(entry) &&
        !roots.some(root => isInside(root, entry))).join(path.delimiter)
      continue
    }
    if (path.isAbsolute(value) && roots.some(root => isInside(root, value))) continue
    if (runtimeKeys.has(key.toUpperCase()) ||
        /^(OPENAI|DEEPSEEK|ANTHROPIC|GEMINI|GOOGLE|OPENROUTER|AZURE_OPENAI|MISTRAL|GROQ|XAI|OPENCODE)_(API_KEY|BASE_URL|AUTH_TOKEN)$/.test(key) ||
        (harness === 'PI' && key === 'PI_CODING_AGENT_DIR') ||
        (harness === 'DSH' && key === 'DSH_HOME')) child[key] = value
  }
  if (harness === 'OPENCODE') {
    const permissionEnv = opencodeDenyAllEnv({})
    for (const key of [
      'OPENCODE_PERMISSION',
      'OPENCODE_CONFIG_CONTENT',
      'OPENCODE_DISABLE_PROJECT_CONFIG',
      'OPENCODE_DISABLE_EXTERNAL_SKILLS',
      'OPENCODE_DISABLE_DEFAULT_PLUGINS',
      'OPENCODE_DISABLE_AUTOUPDATE',
    ]) {
      const value = permissionEnv[key]
      if (value !== undefined) child[key] = value
    }
  }
  return child
}

export class CoordinatorBusyError extends Error {
  constructor(harness: Harness) {
    super(`${harness} 正忙，协调员等待可用名额。`)
    this.name = 'CoordinatorBusyError'
  }
}

class CoordinatorFailure extends Error {}

type CoordinatorEngineServices = {
  db: RelayDatabase
  env: RuntimeEnvironment
  config: ConfigService
  runs: RunManager
}

export class CoordinatorEngine {
  private readonly adapters: AdapterRegistry

  constructor(private readonly services: CoordinatorEngineServices) {
    this.adapters = new AdapterRegistry(services.env)
  }

  async run(
    config: CoordinatorConfig,
    prompt: string,
    signal: AbortSignal,
    options: { requireEnabled?: boolean } = {},
  ): Promise<string> {
    if (options.requireEnabled !== false && !this.services.env.coordinatorEnabled) {
      throw new Error('协调员未启用。')
    }
    if (!config.enabled) throw new Error('协调员未启用。')
    if (signal.aborted) throw new Error('协调员回合已取消。')
    const result = await this.services.runs.runCoordinator(config.harness, async shutdown => {
      const timeout = AbortSignal.timeout(ENGINE_TIMEOUT_MS)
      const cancellation = AbortSignal.any([signal, shutdown, timeout])
      try {
        cancellation.throwIfAborted()
        const parent = await realpath(os.tmpdir())
        const { db, env } = this.services
        const projects = db.prepare('SELECT path, worktree_root FROM projects').all()
        const roots = [env.backendRoot, env.dataDir, env.worktreesRoot, ...projects.flatMap(row => [String(row.path), String(row.worktree_root)])]
        if (roots.some(root => isInside(root, parent))) throw new CoordinatorFailure('协调员临时目录不能位于项目或运行数据目录内。')
        const directory = await mkdtemp(path.join(parent, 'relay-coordinator-'))
        try {
          cancellation.throwIfAborted()
          return await this.invoke(config, prompt, directory, roots, cancellation)
        } finally {
          if (path.dirname(directory) !== parent || !path.basename(directory).startsWith('relay-coordinator-') ||
              (await lstat(directory)).isSymbolicLink() || await realpath(directory) !== directory) {
            throw new CoordinatorFailure('协调员临时目录异常，已停止清理。')
          }
          await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
        }
      } catch (error) {
        if (timeout.aborted) throw new Error('协调员回合超时，未采用本次输出。')
        if (cancellation.aborted) throw new Error('协调员回合已取消。')
        if (error instanceof CoordinatorFailure) throw error
        throw new Error(`${config.harness} 协调员调用失败，请检查引擎与模型配置。`)
      }
    })
    if (result === undefined) throw new CoordinatorBusyError(config.harness)
    if (signal.aborted) throw new Error('协调员回合已取消。')
    return result
  }

  private async invoke(config: CoordinatorConfig, prompt: string, directory: string, roots: string[], cancellation: AbortSignal): Promise<string> {
    const { env } = this.services
    const { harness } = config
    const engine = effectiveHarness(this.services.config.harness(harness))
    const rejected = new AbortController()
    const signal = AbortSignal.any([cancellation, rejected.signal])
    let bytes = 0
    let group = 0
    let text = ''
    let complete = false
    const capture = new PublicOutputCapture(harness, (_part, body, state, message) => {
      if (group !== message) text = ''
      group = message
      text += body
      complete = state === 'final'
    }, env.authToken, () => rejected.abort('协调员答复解析失败。'))
    const handle = await this.adapters.get(harness).startRun({
      runId: makeId('PM'), attempt: 1, cwd: directory, tempDir: directory,
      coordinatorEnv: coordinatorEnv(harness, directory, env.authToken, roots),
      prompt: redactPublicText(prompt, env.authToken),
      command: resolveHarnessCommand(env.commandOverrides[harness] ?? engine.endpoint),
      config: engine,
      provider: config.provider.trim() || engine.provider,
      model: config.model.trim() || engine.defaultModel,
      reasoningEffort: config.reasoningEffort.trim() || engine.reasoningEffort,
      maxLineBytes: env.maxProtocolLineBytes,
      onProtocolRecord: record => {
        if (signal.aborted) return
        const kind = record.type ?? record.event
        if (harness === 'PI' && kind === 'message_end') {
          const message = record.message as { role?: string; stopReason?: string; content?: Array<{ type?: string }> } | undefined
          if (message?.role === 'assistant') {
            if (Array.isArray(message.content) && message.content.some(part => part?.type === 'toolCall')) {
              return rejected.abort('协调员不得直接使用工具，本次答复已拒绝。')
            }
            if (message.stopReason && message.stopReason !== 'stop') return rejected.abort('协调员未正常完成答复。')
          }
        }
        if (harness === 'OPENCODE' && ['step_finish', 'step-finish', 'final', 'result', 'done'].includes(String(kind))) {
          const reason = record.reason ?? (record.part as { reason?: string } | undefined)?.reason
          if (reason && !/^(completed?|success|succeeded|done|finished|end_turn|stop)$/i.test(String(reason))) {
            return rejected.abort('协调员未正常完成答复。')
          }
        }
        if (harness === 'PI' ? kind !== 'message_end' : !['text', 'result', 'final', 'done'].includes(String(kind))) return
        bytes += Buffer.byteLength(JSON.stringify(record))
        if (bytes > MAX_PUBLIC_BYTES) rejected.abort('协调员输出过长，未采用本次答复。')
        else capture.accept(record)
      },
      onEvent: event => {
        if (event.kind === 'tool_call' || event.kind === 'tool_result') rejected.abort('协调员不得直接使用工具，本次答复已拒绝。')
        if (event.kind === 'error') rejected.abort(`${harness} 报告错误，未采用本次答复。`)
      },
      onSessionId: () => {}, onProcessSpawned: () => {}, onLog: () => {},
    })
    const cancel = () => { void handle.cancel().catch(() => {}) }
    signal.addEventListener('abort', cancel, { once: true })
    if (signal.aborted) cancel()
    try {
      const completion = await handle.completion
      cancellation.throwIfAborted()
      if (rejected.signal.aborted) throw new CoordinatorFailure(rejected.signal.reason)
      if (completion.outcome !== 'success' || !completion.protocolFinal) {
        throw new CoordinatorFailure(`${harness} 未正常完成协调员回合，请检查引擎与模型配置。`)
      }
      capture.finish(true)
      if (!complete || !text.trim()) throw new CoordinatorFailure(`${harness} 未返回可用的协调员公开答复。`)
      return text.trim()
    } finally {
      signal.removeEventListener('abort', cancel)
      capture.finish(false)
    }
  }
}
