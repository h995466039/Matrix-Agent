import {
  STUDIO_SEARCH_DEFAULT_LIMIT,
  buildStudioSearchPath,
  isStudioSearchResponse,
  type StudioSearchResponse,
} from './searchModel'

/* Matrix Studio QuickSwitch search client. Read-only GET; no model/ACP calls. */

const API_BASE = ((import.meta.env.VITE_API_BASE as string | undefined) ?? '/api/v1').replace(/\/+$/, '')
const TOKEN_KEY = 'relay.token'
const ENV_TOKEN = ((import.meta.env.VITE_RELAY_TOKEN as string | undefined) ?? '').trim()

function getToken(): string {
  if (ENV_TOKEN) return ENV_TOKEN
  try {
    return window.localStorage.getItem(TOKEN_KEY) ?? ''
  } catch {
    return ''
  }
}

export class StudioSearchError extends Error {
  readonly status: number
  readonly code: string
  readonly messageEn?: string
  readonly details?: unknown

  constructor(
    status: number,
    failure: { code?: string; message?: string; messageEn?: string; details?: unknown },
  ) {
    super(failure.message ?? failure.code ?? `HTTP ${status}`)
    this.name = 'StudioSearchError'
    this.status = status
    this.code = failure.code ?? 'UNKNOWN_ERROR'
    this.messageEn = failure.messageEn
    this.details = failure.details
  }
}

export function isStudioSearchAbort(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === 'AbortError') ||
    (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError'))
  )
}

export function studioSearchErrorText(error: unknown): string {
  if (error instanceof StudioSearchError) {
    if (error.status > 0) {
      return `搜索服务返回错误（HTTP ${error.status} · ${error.code}）：${error.message}`
    }
    return error.message
  }
  if (error instanceof Error) {
    if (isStudioSearchAbort(error)) return '搜索已取消。'
    return error.message || error.name
  }
  if (typeof error === 'string' && error.trim()) return error
  return '搜索服务暂时不可用。'
}

interface Envelope<T> {
  ok?: boolean
  data?: T
  error?: { code?: string; message?: string; messageEn?: string; details?: unknown }
}

export interface SearchStudioOptions {
  limit?: number
  signal?: AbortSignal
}

export async function searchStudio(
  q: string,
  options: SearchStudioOptions = {},
): Promise<StudioSearchResponse> {
  const term = q.trim()
  const limit = options.limit ?? STUDIO_SEARCH_DEFAULT_LIMIT
  if (!term) return { limit, total: 0, groups: [] }

  const token = getToken()
  let response: Response
  try {
    response = await fetch(`${API_BASE}${buildStudioSearchPath(term, limit)}`, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      signal: options.signal,
    })
  } catch (error) {
    if (isStudioSearchAbort(error)) throw error
    throw new StudioSearchError(0, {
      code: 'NETWORK_ERROR',
      message: '无法连接搜索服务，请确认本机后端正在运行后重试。',
      messageEn: 'Unable to reach the Studio search service. Check that the local backend is running.',
    })
  }

  let text: string
  try {
    text = await response.text()
  } catch (error) {
    if (isStudioSearchAbort(error)) throw error
    throw new StudioSearchError(0, {
      code: 'NETWORK_ERROR',
      message: '读取搜索结果失败，请重试。',
      messageEn: 'The search response could not be read. Try again.',
    })
  }

  let payload: Envelope<StudioSearchResponse>
  try {
    payload = JSON.parse(text) as Envelope<StudioSearchResponse>
  } catch {
    throw new StudioSearchError(response.status, {
      code: 'INVALID_RESPONSE',
      message: `搜索服务返回了非 JSON 响应（HTTP ${response.status}）。`,
      messageEn: `The search service returned a non-JSON response (HTTP ${response.status}).`,
    })
  }

  if (!payload || payload.ok !== true) {
    throw new StudioSearchError(
      response.status,
      payload?.error ?? {
        code: 'SEARCH_FAILED',
        message: `搜索失败（HTTP ${response.status}）。`,
        messageEn: `Search failed (HTTP ${response.status}).`,
      },
    )
  }
  if (!isStudioSearchResponse(payload.data)) {
    throw new StudioSearchError(response.status, {
      code: 'INVALID_RESPONSE',
      message: '搜索服务返回的数据格式无法识别。',
      messageEn: 'The search service returned an unexpected payload.',
    })
  }
  return payload.data
}
