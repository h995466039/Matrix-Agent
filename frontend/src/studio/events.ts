/* Unified Studio event stream (SPEC §10).
 *
 * One EventSource per browser tab over `/api/v1/studio/stream`, shared by
 * Fleet, Agents, Collab and the workspace pages. Reconnect uses exponential
 * backoff 1s → 10s with `since=<lastEventId>` so `studio_events` replay fills
 * the gap; when the tab is hidden the stream is closed and re-opened on
 * visibility. This stream is independent from the legacy V5 `/events/stream`.
 */

const ENV = (import.meta as unknown as { env?: Record<string, string | undefined> }).env ?? {}
const API_BASE = (ENV.VITE_API_BASE ?? '/api/v1').replace(/\/+$/, '')
const TOKEN_KEY = 'relay.token'
const ENV_TOKEN = (ENV.VITE_RELAY_TOKEN ?? '').trim()

export const STUDIO_EVENT_TYPES = [
  'studio.system_one.settings',
  'studio.system_one.decision',
  'studio.agent.session',
  'studio.agent.message',
  'studio.agent.request',
  'studio.workspace.updated',
  'studio.fleet.updated',
  'studio.collab.run',
  'studio.collab.task',
  'studio.collab.message',
  'studio.collab.dispatch',
  'studio.collab.gate',
  'studio.browser.session',
  'studio.browser.tab',
  'studio.browser.annotation',
  'studio.browser.download',
] as const

export interface StudioEventFrame {
  id: number | null
  type: string
  workspaceId: string | null
  runId: string | null
  sessionId: string | null
  browserId: string | null
  payload: Record<string, unknown>
  createdAt: string | null
}

export interface StudioResyncInfo {
  resyncRequired: boolean
  nextAfter: number | null
}

export interface StudioSubscriptionFilter {
  /** Exact event types to receive (empty/undefined = all studio events). */
  types?: string[]
  /** Event type prefixes to receive (e.g. `['studio.collab.']`). */
  prefixes?: string[]
  workspaceId?: string
  runId?: string
  sessionId?: string
  browserId?: string
  /** Called on every stream open; `reconnected` is true after a previous open. */
  onOpen?: (reconnected: boolean) => void
  onError?: () => void
  /** Server signalled replay overflow / retention gap: consumers must resync. */
  onResync?: (info: StudioResyncInfo) => void
}

type FrameListener = (frame: StudioEventFrame) => void

interface Subscription {
  listener: FrameListener
  filter: StudioSubscriptionFilter
}

export class StudioEventSource {
  private subscriptions = new Set<Subscription>()
  private source: EventSource | null = null
  private retryTimer: number | null = null
  private retryDelay = 1000
  private lastEventId: number | null = null
  private openedOnce = false
  private connected = false
  private visibilityBound = false

  isSupported(): boolean {
    return typeof EventSource !== 'undefined'
  }

  isConnected(): boolean {
    return this.connected
  }

  getSubscriberCount(): number {
    return this.subscriptions.size
  }

  getLastEventId(): number | null {
    return this.lastEventId
  }

  /**
   * Subscribe to studio events. Returns an idempotent unsubscribe function.
   * The shared connection is opened only while at least one subscriber exists
   * and the document is visible.
   */
  subscribe(listener: FrameListener, filter: StudioSubscriptionFilter = {}): () => void {
    const subscription: Subscription = { listener, filter }
    this.subscriptions.add(subscription)
    this.bindVisibility()
    if (this.subscriptions.size === 1) {
      this.ensureConnection()
    } else if (filter.onOpen && this.connected) {
      // Existing stream already open: notify late subscribers immediately so
      // they can load their initial data without waiting for the next event.
      try {
        filter.onOpen(true)
      } catch {
        // listener failures are isolated
      }
    }
    let active = true
    return () => {
      if (!active) return
      active = false
      this.subscriptions.delete(subscription)
      if (this.subscriptions.size === 0) this.close()
    }
  }

  /** Force a reconnect (e.g. after an auth token change). */
  reconnect(): void {
    if (this.subscriptions.size === 0) return
    this.closeSource()
    this.retryDelay = 1000
    this.clearRetry()
    this.ensureConnection()
  }

  private isHidden(): boolean {
    return typeof document !== 'undefined' && document.hidden === true
  }

  private bindVisibility(): void {
    if (this.visibilityBound || typeof document === 'undefined') return
    this.visibilityBound = true
    document.addEventListener('visibilitychange', () => {
      if (this.subscriptions.size === 0) return
      if (document.hidden) {
        this.closeSource()
        this.clearRetry()
      } else {
        this.retryDelay = 1000
        this.ensureConnection()
      }
    })
  }

  private ensureConnection(): void {
    if (this.source || this.retryTimer != null) return
    if (this.subscriptions.size === 0) return
    if (this.isHidden()) return
    if (!this.isSupported()) return
    this.openSource()
  }

  private streamUrl(): string {
    const params = new URLSearchParams()
    let token = ENV_TOKEN
    if (!token) {
      try {
        token = window.localStorage.getItem(TOKEN_KEY) ?? ''
      } catch {
        token = ''
      }
    }
    if (token) params.set('token', token)
    if (this.lastEventId != null) params.set('since', String(this.lastEventId))
    const query = params.toString()
    return `${API_BASE}/studio/stream${query ? `?${query}` : ''}`
  }

  private openSource(): void {
    this.clearRetry()
    if (!this.isSupported()) return
    let source: EventSource
    try {
      source = new EventSource(this.streamUrl())
    } catch {
      this.scheduleReconnect()
      return
    }
    this.source = source
    this.connected = false

    source.addEventListener('open', () => {
      if (this.source !== source) return
      const reconnected = this.openedOnce
      this.openedOnce = true
      this.connected = true
      this.retryDelay = 1000
      for (const sub of Array.from(this.subscriptions)) {
        if (!this.subscriptions.has(sub)) continue
        try {
          sub.filter.onOpen?.(reconnected)
        } catch {
          // isolate listener failures
        }
      }
    })

    source.addEventListener('error', () => {
      if (this.source !== source) return
      this.connected = false
      for (const sub of Array.from(this.subscriptions)) {
        try {
          sub.filter.onError?.()
        } catch {
          // isolate listener failures
        }
      }
      this.closeSource()
      this.scheduleReconnect()
    })

    const handleFrame = (event: Event, fallbackType?: string) => {
      if (this.source !== source) return
      const message = event as MessageEvent<string>
      let parsed: unknown = null
      try {
        parsed = JSON.parse(message.data)
      } catch {
        return
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
      const record = parsed as Record<string, unknown>
      const type =
        typeof record.type === 'string' && record.type
          ? record.type
          : (fallbackType ?? '')
      if (!type) return
      if (type === 'studio.resync') {
        const info: StudioResyncInfo = {
          resyncRequired: true,
          nextAfter:
            typeof record.nextAfter === 'number' && Number.isFinite(record.nextAfter)
              ? record.nextAfter
              : null,
        }
        for (const sub of Array.from(this.subscriptions)) {
          try {
            sub.filter.onResync?.(info)
          } catch {
            // isolate listener failures
          }
        }
        return
      }
      const rawId = record.id ?? message.lastEventId
      const numericId =
        typeof rawId === 'number'
          ? rawId
          : typeof rawId === 'string' && /^\d+$/.test(rawId)
            ? Number(rawId)
            : null
      if (numericId != null && Number.isFinite(numericId) && numericId > 0) {
        if (this.lastEventId == null || numericId > this.lastEventId) {
          this.lastEventId = numericId
        }
      }
      const payload =
        record.payload && typeof record.payload === 'object' && !Array.isArray(record.payload)
          ? (record.payload as Record<string, unknown>)
          : {}
      const frame: StudioEventFrame = {
        id: numericId,
        type,
        workspaceId: typeof record.workspaceId === 'string' ? record.workspaceId : null,
        runId: typeof record.runId === 'string' ? record.runId : null,
        sessionId: typeof record.sessionId === 'string' ? record.sessionId : null,
        browserId: typeof record.browserId === 'string' ? record.browserId : null,
        payload,
        createdAt: typeof record.createdAt === 'string' ? record.createdAt : null,
      }
      this.dispatch(frame)
    }

    for (const type of STUDIO_EVENT_TYPES) {
      source.addEventListener(type, (event) => handleFrame(event, type))
    }
    source.addEventListener('studio.resync', (event) => handleFrame(event, 'studio.resync'))
    // Also accept unnamed data frames defensively (JSON payload carries `type`).
    source.addEventListener('message', (event) => handleFrame(event))
  }

  private dispatch(frame: StudioEventFrame): void {
    for (const sub of Array.from(this.subscriptions)) {
      if (!this.subscriptions.has(sub)) continue
      if (!matchesFilter(frame, sub.filter)) continue
      try {
        sub.listener(frame)
      } catch {
        // isolate listener failures
      }
    }
  }

  private scheduleReconnect(): void {
    if (this.subscriptions.size === 0 || this.isHidden() || !this.isSupported()) return
    if (this.retryTimer != null) return
    const delay = this.retryDelay
    this.retryDelay = Math.min(10_000, this.retryDelay * 2)
    this.retryTimer = window.setTimeout(() => {
      this.retryTimer = null
      this.ensureConnection()
    }, delay)
  }

  private clearRetry(): void {
    if (this.retryTimer != null) {
      window.clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
  }

  private closeSource(): void {
    const source = this.source
    this.source = null
    this.connected = false
    if (source) {
      try {
        source.close()
      } catch {
        // ignore close failures
      }
    }
  }

  private close(): void {
    this.clearRetry()
    this.closeSource()
  }
}

function matchesFilter(frame: StudioEventFrame, filter: StudioSubscriptionFilter): boolean {
  if (filter.types && filter.types.length > 0 && !filter.types.includes(frame.type)) {
    return false
  }
  if (
    filter.prefixes &&
    filter.prefixes.length > 0 &&
    !filter.prefixes.some((prefix) => frame.type.startsWith(prefix))
  ) {
    return false
  }
  if (filter.workspaceId && frame.workspaceId && frame.workspaceId !== filter.workspaceId) {
    return false
  }
  if (filter.runId && frame.runId && frame.runId !== filter.runId) {
    return false
  }
  if (filter.sessionId && frame.sessionId && frame.sessionId !== filter.sessionId) {
    return false
  }
  if (filter.browserId && frame.browserId && frame.browserId !== filter.browserId) {
    return false
  }
  return true
}

let singleton: StudioEventSource | null = null

/** Shared StudioEventSource singleton (single SSE connection per tab). */
export function getStudioEventSource(): StudioEventSource {
  if (!singleton) singleton = new StudioEventSource()
  return singleton
}

export const studioEventSource = getStudioEventSource()
