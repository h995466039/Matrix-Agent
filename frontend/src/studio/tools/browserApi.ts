/* Independent client for the Matrix Studio embedded browser runtime.
 * Self-contained: does not import the private request() in src/api.ts or the
 * P2 API helper. All paths are relative to the /api/v1 base. */

const API_BASE = (
  (import.meta.env.VITE_API_BASE as string | undefined) ?? '/api/v1'
).replace(/\/+$/, '')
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

export function newBrowserIdempotencyKey(prefix = 'browser'): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `${prefix}-${crypto.randomUUID()}`
    }
  } catch {
    // fall through to time/random key
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
}

export interface BrowserApiFailure {
  code?: string
  message?: string
  messageEn?: string
  details?: unknown
}

export class BrowserApiError extends Error {
  readonly status: number
  readonly code: string
  readonly messageEn?: string
  readonly details?: unknown

  constructor(status: number, failure: BrowserApiFailure) {
    super(failure.message ?? failure.code ?? `HTTP ${status}`)
    this.name = 'BrowserApiError'
    this.status = status
    this.code = failure.code ?? 'UNKNOWN_ERROR'
    this.messageEn = failure.messageEn
    this.details = failure.details
  }
}

export function browserErrorText(error: unknown): string {
  if (error instanceof BrowserApiError) {
    const head = `HTTP ${error.status} · ${error.code}`
    return [head, error.message].filter((part) => part.length > 0).join(' · ')
  }
  if (error instanceof Error) return error.message || error.name
  if (typeof error === 'string') return error
  return '浏览器请求失败。'
}

export function isBrowserUnavailableError(error: unknown): boolean {
  if (!(error instanceof BrowserApiError)) return false
  if (error.code === 'ACTION_NOT_AVAILABLE') return true
  const details = error.details
  return (
    typeof details === 'object' &&
    details !== null &&
    (details as { capability?: unknown }).capability === 'browser' &&
    (details as { executor?: unknown }).executor === 'unavailable'
  )
}

export type BrowserSessionState = 'open' | 'closed'
export type BrowserProfileMode = 'ephemeral' | 'persistent'
export type BrowserProfileScope = 'conversation' | 'project'

export interface BrowserViewport {
  width: number
  height: number
}

export interface BrowserTabView {
  tabId: string
  title: string
  url: string
  loading: boolean
  canGoBack: boolean
  canGoForward: boolean
  active: boolean
  createdAt: string
}

export interface BrowserProfileView {
  mode: BrowserProfileMode
  scope: BrowserProfileScope
  key: string | null
  persistent: boolean
  keepOnClose: boolean
  retained: boolean
}

export interface BrowserElementBox {
  x: number
  y: number
  width: number
  height: number
}

export interface BrowserElementSnapshot {
  tabId: string
  url: string
  title: string
  tag: string
  text: string
  outerHTML: string
  attributes: Record<string, string>
  boundingBox: BrowserElementBox
  capturedAt: string
}

export interface BrowserView {
  browserId: string
  pageRevision: number
  title: string
  url: string
  loading: boolean
  state: BrowserSessionState
  canGoBack: boolean
  canGoForward: boolean
  viewport: BrowserViewport
  error: string | null
  createdAt: string
  updatedAt: string
  closedAt: string | null
  tabs: BrowserTabView[]
  activeTabId: string | null
  profile: BrowserProfileView
  selectedElement: BrowserElementSnapshot | null
  localPreviewOrigin: string | null
}

export type BrowserConsoleLevel = 'debug' | 'log' | 'info' | 'warning' | 'error'

export interface BrowserConsoleRecord {
  seq: number
  kind: 'console'
  pageRevision: number
  tabId?: string
  level: BrowserConsoleLevel
  text: string
  url: string | null
  lineNumber: number | null
  source: 'console' | 'exception' | 'log'
  timestamp: string
}

export interface BrowserNetworkRecord {
  seq: number
  kind: 'network'
  pageRevision: number
  tabId?: string
  url: string
  method: string
  resourceType: string | null
  status: number | null
  statusText: string | null
  mimeType: string | null
  durationMs: number | null
  failed: boolean
  errorText: string | null
  redirected: boolean
  timestamp: string
}

export type BrowserRecord = BrowserConsoleRecord | BrowserNetworkRecord

export interface BrowserRecordsResult {
  records: BrowserRecord[]
  nextAfter: number
  latestSeq: number
  dropped: number
}

export type BrowserActionPayload =
  | { action: 'navigate'; url: string; allowLocalPreview?: boolean }
  | { action: 'back' }
  | { action: 'forward' }
  | { action: 'reload' }
  | { action: 'click'; x: number; y: number; button?: 'left' | 'right' | 'middle' }
  | { action: 'dblclick'; x: number; y: number; button?: 'left' | 'right' | 'middle' }
  | { action: 'drag'; x: number; y: number; toX: number; toY: number; button?: 'left' | 'right' | 'middle' }
  | { action: 'type'; text: string }
  | { action: 'key'; key: string }
  | { action: 'scroll'; x?: number; y?: number; deltaX?: number; deltaY?: number }
  | { action: 'inspect'; x: number; y: number }
  | { action: 'newTab'; url?: string; allowLocalPreview?: boolean }
  | { action: 'switchTab'; tabId: string }
  | { action: 'closeTab'; tabId?: string }

export type BrowserActionRequest = BrowserActionPayload & { pageRevision: number }

export interface BrowserCreateOptions {
  profileMode?: BrowserProfileMode
  profileScope?: BrowserProfileScope
  projectId?: string
  keepProfileOnClose?: boolean
  allowLocalPreview?: boolean
}

interface Envelope<T> {
  ok?: boolean
  data?: T
  error?: BrowserApiFailure
}

async function failureFromResponse(response: Response): Promise<BrowserApiError> {
  let failure: BrowserApiFailure = {}
  try {
    const text = await response.text()
    const parsed = JSON.parse(text) as Envelope<unknown>
    if (parsed?.error) failure = parsed.error
    else if (text) failure = { message: text.slice(0, 300) }
  } catch {
    failure = { message: `HTTP ${response.status} ${response.statusText}`.trim() }
  }
  if (!failure.code && !failure.message) {
    failure = { message: `HTTP ${response.status} ${response.statusText}`.trim() }
  }
  return new BrowserApiError(response.status, failure)
}

function authHeaders(): Record<string, string> {
  const token = getToken()
  return token ? { Authorization: `Bearer ${token}` } : {}
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response
  try {
    response = await fetch(`${API_BASE}${path}`, {
      ...init,
      headers: {
        Accept: 'application/json',
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
        ...authHeaders(),
        ...init?.headers,
      },
    })
  } catch (error) {
    throw new BrowserApiError(0, {
      code: 'NETWORK_ERROR',
      message: `无法连接控制面：${error instanceof Error ? error.message : String(error)}`,
      messageEn: 'Unable to reach the control plane.',
    })
  }
  if (!response.ok) throw await failureFromResponse(response)
  const text = await response.text()
  let payload: Envelope<T>
  try {
    payload = JSON.parse(text) as Envelope<T>
  } catch {
    throw new BrowserApiError(response.status, {
      code: 'INVALID_RESPONSE',
      message: `后端返回了非 JSON 响应（HTTP ${response.status}）。`,
      messageEn: `Backend returned a non-JSON response (HTTP ${response.status}).`,
    })
  }
  if (!payload || payload.ok !== true) {
    throw new BrowserApiError(response.status, payload?.error ?? { code: 'UNKNOWN_ERROR' })
  }
  return payload.data as T
}

function write<T>(
  method: 'POST' | 'DELETE',
  path: string,
  body?: unknown,
): Promise<T> {
  return request<T>(path, {
    method,
    headers: { 'Idempotency-Key': newBrowserIdempotencyKey() },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
}

function qs(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === '') continue
    search.set(key, String(value))
  }
  const text = search.toString()
  return text ? `?${text}` : ''
}

const enc = encodeURIComponent

function conversationBase(conversationId: string): string {
  return `/studio/conversations/${enc(conversationId)}/browsers`
}

export interface BrowserScreenshot {
  blob: Blob
  revision: number | null
}

export interface BrowserLiveFrame {
  kind: 'frame'
  blob: Blob
  sequence: number
  revision: number | null
  etag: string | null
  tabId: string | null
  capturedAt: string | null
}

export interface BrowserLiveUnchanged {
  kind: 'unchanged'
  sequence: number | null
  revision: number | null
  etag: string | null
}

export interface BrowserLiveEmpty {
  kind: 'empty'
  sequence: number | null
  revision: number | null
}

export type BrowserLiveResult = BrowserLiveFrame | BrowserLiveUnchanged | BrowserLiveEmpty

function parseOptionalNumber(value: string | null): number | null {
  if (value === null || value.trim() === '') return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

export const browserApi = {
  list(conversationId: string): Promise<{ items: BrowserView[] }> {
    return request<{ items: BrowserView[] }>(
      `/studio/conversations/${encodeURIComponent(conversationId)}/browsers`,
    )
  },
  create(conversationId: string, url: string, options: BrowserCreateOptions = {}): Promise<BrowserView> {
    const payload: Record<string, unknown> = { url }
    if (options.profileMode) payload.profileMode = options.profileMode
    if (options.profileScope) payload.profileScope = options.profileScope
    if (options.keepProfileOnClose !== undefined) payload.keepProfileOnClose = options.keepProfileOnClose
    if (options.allowLocalPreview !== undefined) payload.allowLocalPreview = options.allowLocalPreview
    if (options.profileScope === 'project' || options.projectId) {
      payload.scope = {
        conversationId,
        ...(options.projectId ? { projectId: options.projectId } : {}),
      }
    }
    return write<BrowserView>('POST', conversationBase(conversationId), payload)
  },

  get(conversationId: string, browserId: string): Promise<BrowserView> {
    return request<BrowserView>(`${conversationBase(conversationId)}/${enc(browserId)}`)
  },

  action(conversationId: string, browserId: string, body: BrowserActionRequest): Promise<BrowserView> {
    return write<BrowserView>(
      'POST',
      `${conversationBase(conversationId)}/${enc(browserId)}/actions`,
      body,
    )
  },

  close(
    conversationId: string,
    browserId: string,
    options: { keepProfile?: boolean } = {},
  ): Promise<BrowserView> {
    const query = options.keepProfile === undefined ? '' : qs({ keepProfile: options.keepProfile ? '1' : '0' })
    return write<BrowserView>('DELETE', `${conversationBase(conversationId)}/${enc(browserId)}${query}`)
  },

  clearProfileData(conversationId: string, browserId: string): Promise<BrowserView> {
    return write<BrowserView>(
      'DELETE',
      `${conversationBase(conversationId)}/${enc(browserId)}/profile`,
    )
  },

  records(
    conversationId: string,
    browserId: string,
    query: { after?: number; kind?: 'all' | 'console' | 'network'; limit?: number } = {},
  ): Promise<BrowserRecordsResult> {
    return request<BrowserRecordsResult>(
      `${conversationBase(conversationId)}/${enc(browserId)}/records${qs({
        after: query.after,
        kind: query.kind,
        limit: query.limit,
      })}`,
    )
  },

  async screenshot(
    conversationId: string,
    browserId: string,
    signal?: AbortSignal,
  ): Promise<BrowserScreenshot> {
    let response: Response
    try {
      response = await fetch(
        `${API_BASE}${conversationBase(conversationId)}/${enc(browserId)}/screenshot`,
        {
          method: 'GET',
          cache: 'no-store',
          signal,
          headers: { Accept: 'image/png', ...authHeaders() },
        },
      )
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') throw error
      throw new BrowserApiError(0, {
        code: 'NETWORK_ERROR',
        message: `无法获取页面截图：${error instanceof Error ? error.message : String(error)}`,
        messageEn: 'Unable to fetch the page screenshot.',
      })
    }
    if (!response.ok) throw await failureFromResponse(response)
    const header = response.headers.get('x-browser-revision')
    const parsed = header === null ? NaN : Number(header)
    return {
      blob: await response.blob(),
      revision: Number.isFinite(parsed) ? parsed : null,
    }
  },

  async live(
    conversationId: string,
    browserId: string,
    options: { since?: number; etag?: string | null; signal?: AbortSignal } = {},
  ): Promise<BrowserLiveResult> {
    const since = options.since !== undefined && options.since > 0 ? options.since : undefined
    let response: Response
    try {
      response = await fetch(
        `${API_BASE}${conversationBase(conversationId)}/${enc(browserId)}/live${qs({ since })}`,
        {
          method: 'GET',
          cache: 'no-store',
          signal: options.signal,
          headers: {
            Accept: 'image/jpeg, image/png, */*',
            ...(options.etag ? { 'If-None-Match': options.etag } : {}),
            ...authHeaders(),
          },
        },
      )
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') throw error
      throw new BrowserApiError(0, {
        code: 'NETWORK_ERROR',
        message: `无法获取实时画面：${error instanceof Error ? error.message : String(error)}`,
        messageEn: 'Unable to fetch the live page frame.',
      })
    }
    if (response.status === 304) {
      return {
        kind: 'unchanged',
        sequence: parseOptionalNumber(response.headers.get('x-browser-frame-sequence')),
        revision: parseOptionalNumber(response.headers.get('x-browser-revision')),
        etag: response.headers.get('etag'),
      }
    }
    if (response.status === 204) {
      return {
        kind: 'empty',
        sequence: parseOptionalNumber(response.headers.get('x-browser-frame-sequence')),
        revision: parseOptionalNumber(response.headers.get('x-browser-revision')),
      }
    }
    if (!response.ok) throw await failureFromResponse(response)
    const header = response.headers.get('x-browser-frame-sequence')
    const sequence = parseOptionalNumber(header)
    if (sequence === null) {
      throw new BrowserApiError(response.status, {
        code: 'INVALID_RESPONSE',
        message: '实时画面响应缺少帧序号。',
        messageEn: 'The live frame response is missing a frame sequence.',
      })
    }
    const blob = await response.blob()
    if (blob.size === 0) {
      return {
        kind: 'empty',
        sequence,
        revision: parseOptionalNumber(response.headers.get('x-browser-revision')),
      }
    }
    return {
      kind: 'frame',
      blob,
      sequence,
      revision: parseOptionalNumber(response.headers.get('x-browser-revision')),
      etag: response.headers.get('etag'),
      tabId: response.headers.get('x-browser-frame-tab'),
      capturedAt: response.headers.get('x-browser-frame-timestamp'),
    }
  },
}
