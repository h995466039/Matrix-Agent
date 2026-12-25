/* Shared JSON/HTTP helper for the v31 Fleet / Agents / Collab API clients.
 * Self-contained (no imports from src/api.ts or private feature helpers) so
 * these modules can be shipped and tested independently. All paths are
 * relative to the `/api/v1` base and unwrap the `{ok, data, error}` envelope. */

const ENV = (import.meta as unknown as { env?: Record<string, string | undefined> }).env ?? {}

export const STUDIO_API_BASE = (ENV.VITE_API_BASE ?? '/api/v1').replace(/\/+$/, '')

const TOKEN_KEY = 'relay.token'
const ENV_TOKEN = (ENV.VITE_RELAY_TOKEN ?? '').trim()

export function getRelayToken(): string {
  if (ENV_TOKEN) return ENV_TOKEN
  try {
    return window.localStorage.getItem(TOKEN_KEY) ?? ''
  } catch {
    return ''
  }
}

export function newStudioIdempotencyKey(prefix = 'studio-v31'): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `${prefix}-${crypto.randomUUID()}`
    }
  } catch {
    // fall through to time/random key
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
}

export function newStudioClientId(prefix = 'client'): string {
  return newStudioIdempotencyKey(prefix)
}

export interface StudioApiFailure {
  code?: string
  message?: string
  messageEn?: string
  details?: unknown
}

export class StudioApiError extends Error {
  readonly status: number
  readonly code: string
  readonly messageEn?: string
  readonly details?: unknown

  constructor(status: number, failure: StudioApiFailure) {
    super(failure.message ?? failure.messageEn ?? failure.code ?? `HTTP ${status}`)
    this.name = 'StudioApiError'
    this.status = status
    this.code = failure.code ?? 'UNKNOWN_ERROR'
    this.messageEn = failure.messageEn
    this.details = failure.details
  }
}

export function isStudioApiError(error: unknown): error is StudioApiError {
  return error instanceof StudioApiError
}

function errorCodeOf(error: unknown): string | null {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string' && code) return code
  }
  return null
}

export function studioErrorCode(error: unknown): string | null {
  return errorCodeOf(error)
}

/** Bilingual (Chinese + English) human-readable API error text. */
export function studioErrorText(error: unknown, locale: 'zh' | 'en' = 'zh'): string {
  if (error instanceof StudioApiError) {
    const primary = locale === 'en' ? error.messageEn ?? error.message : error.message
    const secondary = locale === 'en' ? error.message : error.messageEn
    const head =
      error.status > 0 ? `HTTP ${error.status} · ${error.code}` : error.code
    const parts: string[] = [head]
    if (primary) parts.push(primary)
    if (secondary && secondary !== primary) parts.push(secondary)
    return parts.join(' · ')
  }
  if (error && typeof error === 'object') {
    const anyError = error as {
      status?: unknown
      code?: unknown
      message?: unknown
      messageEn?: unknown
    }
    const status = typeof anyError.status === 'number' ? anyError.status : 0
    const code = typeof anyError.code === 'string' ? anyError.code : ''
    const zh = typeof anyError.message === 'string' ? anyError.message : ''
    const en = typeof anyError.messageEn === 'string' ? anyError.messageEn : ''
    if (code || status) {
      const head = status > 0 ? `HTTP ${status} · ${code || 'UNKNOWN_ERROR'}` : code
      const primary = locale === 'en' ? en || zh : zh || en
      const secondary = locale === 'en' ? zh : en
      const parts = [head, primary].filter(Boolean) as string[]
      if (secondary && secondary !== primary) parts.push(secondary)
      return parts.join(' · ')
    }
    if (zh) return zh
  }
  if (error instanceof Error) return error.message || error.name
  if (typeof error === 'string') return error
  return locale === 'en' ? 'Request failed.' : '请求失败。'
}

export function studioErrorSummary(error: unknown): string {
  if (error instanceof StudioApiError) return error.message || error.code
  if (error instanceof Error) return error.message || error.name
  return typeof error === 'string' ? error : '请求失败'
}

interface Envelope<T> {
  ok?: boolean
  data?: T
  error?: StudioApiFailure
}

async function failureFromResponse(response: Response): Promise<StudioApiError> {
  let failure: StudioApiFailure = {}
  try {
    const text = await response.text()
    if (text) {
      try {
        const parsed = JSON.parse(text) as Envelope<unknown> & { message?: string }
        if (parsed?.error) failure = parsed.error
        else if (parsed && typeof parsed === 'object' && 'ok' in parsed) {
          failure = {
            code: 'UNKNOWN_ERROR',
            message: (parsed as { message?: string }).message,
          }
        } else {
          failure = { message: text.slice(0, 300) }
        }
      } catch {
        failure = { message: text.slice(0, 300) }
      }
    }
  } catch {
    // body unreadable
  }
  if (!failure.code && !failure.message && !failure.messageEn) {
    const detail = `HTTP ${response.status} ${response.statusText}`.trim()
    failure = {
      code: `HTTP_${response.status}`,
      message: `请求失败（${detail}）。`,
      messageEn: `Request failed (${detail}).`,
    }
  }
  return new StudioApiError(response.status, failure)
}

function authHeaders(): Record<string, string> {
  const token = getRelayToken()
  return token ? { Authorization: `Bearer ${token}` } : {}
}

export async function apiRequest<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response
  try {
    response = await fetch(`${STUDIO_API_BASE}${path}`, {
      ...init,
      headers: {
        Accept: 'application/json',
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
        ...authHeaders(),
        ...init?.headers,
      },
    })
  } catch (error) {
    throw new StudioApiError(0, {
      code: 'NETWORK_ERROR',
      message: `无法连接本机控制面：${error instanceof Error ? error.message : String(error)}`,
      messageEn: 'Unable to reach the local control plane.',
    })
  }
  if (!response.ok) throw await failureFromResponse(response)
  const text = await response.text()
  if (!text.trim()) return undefined as T
  let payload: unknown
  try {
    payload = JSON.parse(text)
  } catch {
    throw new StudioApiError(response.status, {
      code: 'INVALID_RESPONSE',
      message: `后端返回了非 JSON 响应（HTTP ${response.status}）。`,
      messageEn: `Backend returned a non-JSON response (HTTP ${response.status}).`,
    })
  }
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    const envelope = payload as Envelope<T>
    if (envelope.ok === false) {
      throw new StudioApiError(
        response.status,
        envelope.error ?? {
          code: 'UNKNOWN_ERROR',
          message: '请求失败。',
          messageEn: 'Request failed.',
        },
      )
    }
    if (envelope.ok === true) return envelope.data as T
    if ('data' in envelope && !('items' in envelope) && !('ok' in envelope)) {
      return envelope.data as T
    }
  }
  // Tolerate an unwrapped response shape defensively.
  return payload as T
}

export function apiWrite<T>(
  method: 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  path: string,
  body?: unknown,
  options: { idempotencyKey?: string } = {},
): Promise<T> {
  return apiRequest<T>(path, {
    method,
    headers: {
      'Idempotency-Key': options.idempotencyKey ?? newStudioIdempotencyKey(),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
}

type QueryValue = string | number | boolean | undefined | null

export function qs(params: Record<string, QueryValue>): string {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue
    search.set(key, String(value))
  }
  const text = search.toString()
  return text ? `?${text}` : ''
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {}
}

export function asArray<T = unknown>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : []
}

/** Unwrap list responses of the form `{items}` or plain arrays defensively. */
export function listFrom<T>(raw: unknown): T[] {
  if (Array.isArray(raw)) return raw as T[]
  if (isRecord(raw)) {
    if (Array.isArray(raw.items)) return raw.items as T[]
    if (Array.isArray(raw.data)) return raw.data as T[]
  }
  return []
}

export function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

export function nullableStr(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

export function numOrNull(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) {
    return Number(value)
  }
  return null
}

export function boolOr(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

export function unwrapEntity<T>(raw: unknown, key: string): T {
  if (isRecord(raw) && raw[key] !== undefined && raw[key] !== null) {
    return raw[key] as T
  }
  return raw as T
}
