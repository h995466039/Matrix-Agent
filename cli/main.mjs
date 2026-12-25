import fs from 'node:fs'
import { parseArgv, hasFlag, singleFlag } from './args.mjs'
import { MatrixClient } from './client.mjs'
import { CliError, UsageError } from './errors.mjs'
import { redactString, sanitizeValue } from './redact.mjs'
import { helpFor } from './help.mjs'
import {
  cmdApprovals,
  cmdAutomations,
  cmdChat,
  cmdConversations,
  cmdGit,
  cmdProjectActions,
  cmdProjects,
  cmdSessionPermission,
  cmdStatus,
  cmdTask,
  cmdToolApprovals,
  cmdWorktrees,
} from './commands.mjs'
import { cmdAgents } from './agents.mjs'
import { cmdBrowser } from './browser.mjs'
import { cmdCollab } from './collab.mjs'
import { cmdFleet } from './fleet.mjs'
import { cmdPlugin } from './plugin.mjs'

const DEFAULT_BASE_URL = 'http://127.0.0.1:4080'
const DEFAULT_TIMEOUT_SEC = 60
const DEFAULT_POLL_MS = 250

export function getCliVersion() {
  try {
    const raw = fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')
    const parsed = JSON.parse(raw)
    return typeof parsed.version === 'string' && parsed.version ? parsed.version : '0.0.0'
  } catch {
    return '0.0.0'
  }
}

function normalizeBaseUrl(raw) {
  const value = String(raw ?? '').trim()
  if (!value) throw new UsageError('--base-url 不能为空')
  let url
  try {
    url = new URL(value)
  } catch {
    throw new UsageError('--base-url 不是有效 URL')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new UsageError('--base-url 仅支持 http 或 https')
  }
  url.username = ''
  url.password = ''
  url.search = ''
  url.hash = ''
  return url.toString().replace(/\/+$/, '')
}

function parseTimeout(flags) {
  const raw = singleFlag(flags, '--timeout')
  if (raw === undefined) return DEFAULT_TIMEOUT_SEC
  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 0) {
    throw new UsageError('--timeout 必须是大于 0 的秒数')
  }
  return value
}

function parsePollMs(env) {
  const raw = env.MATRIX_CLI_POLL_MS
  if (raw === undefined || raw === '') return DEFAULT_POLL_MS
  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_POLL_MS
  return Math.max(10, Math.min(5000, Math.round(value)))
}

function reportError(error, { json, token, stderr }) {
  const cliError =
    error instanceof CliError
      ? error
      : new CliError(error instanceof Error ? error.message : String(error), {
          exitCode: 1,
          code: 'INTERNAL_ERROR',
        })
  const sanitized = sanitizeValue(
    {
      code: cliError.code ?? 'CLI_ERROR',
      message: cliError.message || '未知错误',
      ...(cliError.status !== undefined ? { status: cliError.status } : {}),
      ...(cliError.details !== undefined ? { details: cliError.details } : {}),
    },
    token,
  )
  if (json) {
    stderr.write(`${JSON.stringify({ ok: false, error: sanitized }, null, 2)}\n`)
    return
  }
  let line = `错误[${sanitized.code}]: ${sanitized.message}`
  if (sanitized.status !== undefined) line += `（HTTP ${sanitized.status}）`
  const details = sanitized.details
  const hints = []
  if (details && typeof details === 'object' && !Array.isArray(details)) {
    if (details.conversationId) hints.push(`会话=${details.conversationId}`)
    if (details.generationId) hints.push(`生成=${details.generationId}`)
    if (details.state) hints.push(`状态=${details.state}`)
    if (typeof details.retryable === 'boolean') hints.push(`可重试=${String(details.retryable)}`)
  }
  if (hints.length > 0) line += `\n${hints.join(' · ')}`
  stderr.write(`${redactString(line, token)}\n`)
}

export async function main(argv = process.argv.slice(2), io = {}) {
  const stdout = io.stdout ?? process.stdout
  const stderr = io.stderr ?? process.stderr
  const env = io.env ?? process.env
  const stdin = io.stdin ?? process.stdin
  const fetchImpl = io.fetchImpl ?? globalThis.fetch
  const rawJson = argv.includes('--json')
  let json = rawJson
  let token = ''

  try {
    const { flags, positionals } = parseArgv(argv)
    json = hasFlag(flags, '--json')

    if (hasFlag(flags, '--version') || hasFlag(flags, '-V')) {
      stdout.write(`matrix ${getCliVersion()}\n`)
      return 0
    }
    const command = positionals[0]
    if (hasFlag(flags, '--help') || hasFlag(flags, '-h') || command === 'help') {
      const topic = command === 'help' ? positionals[1] : command
      stdout.write(helpFor(topic))
      return 0
    }
    if (!command) {
      stdout.write(helpFor(null))
      return 0
    }

    const tokenFlag = singleFlag(flags, '--token')
    const agentSessionId =
      typeof env.MATRIX_AGENT_SESSION_ID === 'string'
        ? env.MATRIX_AGENT_SESSION_ID.trim()
        : ''
    const agentToken =
      typeof env.MATRIX_AGENT_TOKEN === 'string' ? env.MATRIX_AGENT_TOKEN.trim() : ''
    const agentMode = tokenFlag === undefined && Boolean(agentSessionId && agentToken)
    const baseUrlRaw =
      singleFlag(flags, '--base-url') ??
      (agentMode
        ? env.MATRIX_STUDIO_URL || env.MATRIX_API_BASE || DEFAULT_BASE_URL
        : env.MATRIX_API_BASE || DEFAULT_BASE_URL)
    const baseUrl = normalizeBaseUrl(baseUrlRaw)
    token =
      tokenFlag !== undefined
        ? tokenFlag
        : agentMode
          ? agentToken
          : env.MATRIX_API_TOKEN || env.RELAY_AUTH_TOKEN || ''
    const timeoutSec = parseTimeout(flags)
    const timeoutMs = Math.round(timeoutSec * 1000)
    const pollMs = parsePollMs(env)

    const controller = new AbortController()
    const onCancel = () => controller.abort()
    process.once('SIGINT', onCancel)
    process.once('SIGTERM', onCancel)
    try {
      const client = new MatrixClient({
        baseUrl,
        token,
        timeoutMs,
        signal: controller.signal,
        fetchImpl,
      })
      const ctx = {
        client,
        flags,
        positionals: positionals.slice(1),
        json,
        token,
        agentMode,
        agentSessionId: agentMode ? agentSessionId : '',
        timeoutSec,
        timeoutMs,
        pollMs,
        signal: controller.signal,
        stdout,
        stderr,
        stdin,
        env,
        cliVersion: getCliVersion(),
      }
      let result
      switch (command) {
        case 'status':
          result = await cmdStatus(ctx)
          break
        case 'projects':
          result = await cmdProjects(ctx)
          break
        case 'conversations':
          result = await cmdConversations(ctx)
          break
        case 'chat':
          result = await cmdChat(ctx)
          break
        case 'task':
          result = await cmdTask(ctx)
          break
        case 'approvals':
          result = await cmdApprovals(ctx)
          break
        case 'worktrees':
          result = await cmdWorktrees(ctx)
          break
        case 'git':
          result = await cmdGit(ctx)
          break
        case 'automations':
          result = await cmdAutomations(ctx)
          break
        case 'project-actions':
          result = await cmdProjectActions(ctx)
          break
        case 'session-permission':
          result = await cmdSessionPermission(ctx)
          break
        case 'tool-approvals':
          result = await cmdToolApprovals(ctx)
          break
        case 'agents':
          result = await cmdAgents(ctx)
          break
        case 'fleet':
          result = await cmdFleet(ctx)
          break
        case 'collab':
          result = await cmdCollab(ctx)
          break
        case 'browser':
          result = await cmdBrowser(ctx)
          break
        case 'plugin':
          result = await cmdPlugin(ctx)
          break
        default:
          throw new UsageError(`未知命令 ${command}；运行 matrix --help 查看用法`)
      }

      if (json) {
        stdout.write(
          `${JSON.stringify({ ok: true, data: sanitizeValue(result.data ?? null, token) }, null, 2)}\n`,
        )
      } else if (result.streamed) {
        // 流式回答已由命令写入 stdout
      } else if (typeof result.human === 'string') {
        stdout.write(`${redactString(result.human, token).trimEnd()}\n`)
      } else if (result.data !== undefined) {
        stdout.write(`${JSON.stringify(sanitizeValue(result.data, token), null, 2)}\n`)
      }
      return 0
    } finally {
      process.removeListener('SIGINT', onCancel)
      process.removeListener('SIGTERM', onCancel)
    }
  } catch (error) {
    reportError(error, { json, token, stderr })
    return error instanceof CliError ? error.exitCode : 1
  }
}
