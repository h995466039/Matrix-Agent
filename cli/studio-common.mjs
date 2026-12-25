import crypto from 'node:crypto'
import { CliError, UsageError } from './errors.mjs'
import { hasFlag, multiFlag, singleFlag } from './args.mjs'

export const TERMINAL_SESSION_STATES = new Set(['exited', 'failed', 'stopped', 'unknown'])

export function enc(value) {
  return encodeURIComponent(String(value))
}

export function newIdempotencyKey() {
  return crypto.randomUUID()
}

export function newClientId(prefix = 'cli') {
  return `${prefix}-${crypto.randomUUID()}`
}

export function requireNoExtra(rest, label) {
  if (rest.length > 0) throw new UsageError(`${label} 不接受多余参数：${rest.join(' ')}`)
}

export function requirePositional(rest, index, label) {
  const value = rest[index]
  if (value === undefined || value === '') throw new UsageError(`缺少参数 ${label}`)
  return value
}

export function parseIntegerFlag(flags, name, options = {}) {
  const raw = singleFlag(flags, name)
  if (raw === undefined) {
    if (options.required) throw new UsageError(`缺少必需选项 ${name}`)
    return options.defaultValue
  }
  const text = String(raw).trim()
  if (!/^-?\d+$/.test(text)) throw new UsageError(`${name} 必须是整数`)
  const value = Number(text)
  const min = options.min ?? Number.MIN_SAFE_INTEGER
  const max = options.max ?? Number.MAX_SAFE_INTEGER
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new UsageError(`${name} 必须在 ${min}–${max} 之间`)
  }
  return value
}

export function parseUnsignedFlag(flags, name, options = {}) {
  return parseIntegerFlag(flags, name, { min: 0, ...options })
}

export function parseEnumFlag(flags, name, allowed, options = {}) {
  const raw = singleFlag(flags, name)
  if (raw === undefined) {
    if (options.required) throw new UsageError(`缺少必需选项 ${name}`)
    return options.defaultValue
  }
  const value = String(raw).trim()
  if (!allowed.includes(value)) {
    throw new UsageError(`${name} 仅支持 ${allowed.join('、')}`)
  }
  return value
}

export function parseCsvFlag(flags, name) {
  const values = multiFlag(flags, name)
    .flatMap((entry) => String(entry).split(','))
    .map((entry) => entry.trim())
    .filter(Boolean)
  return [...new Set(values)]
}

export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new CliError('已取消', { exitCode: 130, code: 'CANCELLED' }))
      return
    }
    let timer
    const onAbort = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      reject(new CliError('已取消', { exitCode: 130, code: 'CANCELLED' }))
    }
    timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, Math.max(0, ms))
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export function itemsFrom(data) {
  if (Array.isArray(data)) return data
  if (data && typeof data === 'object' && Array.isArray(data.items)) return data.items
  return []
}

export function unwrapEntity(data, key) {
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    if (data[key] && typeof data[key] === 'object' && !Array.isArray(data[key])) {
      return data[key]
    }
    return data
  }
  return data
}

export function unwrapSession(data) {
  const session = unwrapEntity(data, 'session')
  return session && typeof session === 'object' && !Array.isArray(session) ? session : null
}

export function isTerminalSessionState(state) {
  return TERMINAL_SESSION_STATES.has(String(state ?? ''))
}

export function selectedRunId(ctx, { positional } = {}) {
  if (positional !== undefined && positional !== null && String(positional) !== '') {
    return { runId: String(positional), source: 'argument' }
  }
  const flag = singleFlag(ctx.flags, '--run')
  if (flag !== undefined) {
    const value = String(flag).trim()
    if (!value) throw new UsageError('--run 不能为空')
    return { runId: value, source: 'flag' }
  }
  const envValue =
    typeof ctx.env?.MATRIX_COLLAB_RUN_ID === 'string' ? ctx.env.MATRIX_COLLAB_RUN_ID.trim() : ''
  if (envValue) return { runId: envValue, source: 'env' }
  return { runId: undefined, source: 'none' }
}

export function requireRunId(ctx, options = {}) {
  const selected = selectedRunId(ctx, options)
  if (!selected.runId) {
    throw new UsageError(
      `${options.label ?? '该命令'} 需要 Collab Run：请传 --run <runId> 或设置环境变量 MATRIX_COLLAB_RUN_ID`,
    )
  }
  return selected
}

export function agentForbidden(action) {
  return new CliError(`Agent 会话模式不支持${action}（仅 operator 可执行）`, {
    exitCode: 1,
    code: 'FORBIDDEN',
  })
}

export async function fetchSession(ctx, sessionId, options = {}) {
  const data = await ctx.client.get(`/studio/agent-sessions/${enc(sessionId)}`, {
    ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
  })
  const session = unwrapSession(data)
  if (!session) {
    throw new CliError(`会话响应无效：${sessionId}`, {
      exitCode: 1,
      code: 'INVALID_RESPONSE',
      status: 200,
    })
  }
  return { ...session, id: session.id ?? sessionId }
}

export async function waitSession(ctx, sessionId, options = {}) {
  const until = options.until ?? 'idle'
  const timeoutMs =
    options.timeoutMs !== undefined ? Math.max(1, Math.round(options.timeoutMs)) : ctx.timeoutMs
  const deadline = Date.now() + timeoutMs
  let last = null

  while (true) {
    if (ctx.signal?.aborted) {
      throw new CliError('已取消', { exitCode: 130, code: 'CANCELLED' })
    }
    const remaining = deadline - Date.now()
    if (last && remaining <= 0) {
      return { status: 'timeout', session: last, state: String(last.state ?? 'unknown') }
    }
    const requestTimeout = Math.max(50, Math.min(ctx.timeoutMs, Math.max(50, remaining || 50)))
    try {
      last = await fetchSession(ctx, sessionId, { timeoutMs: requestTimeout })
    } catch (error) {
      if (
        error instanceof CliError &&
        error.code === 'REQUEST_TIMEOUT' &&
        Date.now() >= deadline
      ) {
        return {
          status: 'timeout',
          session: last,
          state: String(last?.state ?? 'unknown'),
        }
      }
      throw error
    }
    const state = String(last.state ?? 'unknown')
    if (until === 'exit') {
      if (isTerminalSessionState(state)) return { status: 'ok', session: last, state }
    } else {
      if (state === 'idle') return { status: 'ok', session: last, state }
      if (isTerminalSessionState(state)) return { status: 'ended', session: last, state }
    }
    const left = deadline - Date.now()
    if (left <= 0) return { status: 'timeout', session: last, state }
    await sleep(Math.min(ctx.pollMs, left), ctx.signal)
  }
}

export function waitTimeoutMs(ctx, defaultMs = ctx.timeoutMs) {
  const raw = singleFlag(ctx.flags, '--timeout')
  if (raw === undefined) return defaultMs
  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 0) {
    throw new UsageError('--timeout 必须是大于 0 的毫秒数')
  }
  return Math.max(1, Math.round(value))
}

export function parseWaitSeconds(flags, { max = 25 } = {}) {
  const raw = singleFlag(flags, '--wait')
  if (raw === undefined) return 0
  if (raw === 'true') {
    throw new UsageError('--wait 需要秒数，例如 --wait 10')
  }
  if (raw === 'false') return 0
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 0) {
    throw new UsageError('--wait 必须是非负秒数')
  }
  return Math.min(max, value)
}

export async function fetchAgentSelf(ctx) {
  const data = await ctx.client.get('/studio/agent-control/self')
  const self = data && typeof data === 'object' && !Array.isArray(data) ? data : {}
  const session =
    self.session && typeof self.session === 'object' && !Array.isArray(self.session)
      ? self.session
      : null
  return {
    raw: self,
    session,
    sessionId: session?.id ?? self.sessionId ?? ctx.agentSessionId ?? null,
    runId: self.runId ?? session?.runId ?? null,
    role: self.role ?? null,
    workspaceId: self.workspaceId ?? session?.spaceId ?? null,
    scopes: self.scopes ?? null,
    permissions: self.permissions ?? null,
  }
}

export function hasFlagValue(flags, name) {
  return hasFlag(flags, name)
}
