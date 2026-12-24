import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react'
import {
  ArrowLeft,
  ArrowRight,
  Camera,
  CircleAlert,
  Globe,
  Keyboard,
  LoaderCircle,
  Monitor,
  MousePointer2,
  Network,
  Play,
  Power,
  RefreshCw,
  RotateCw,
  Terminal,
  WifiOff,
  X,
} from 'lucide-react'
import {
  browserApi,
  browserErrorText,
  isBrowserUnavailableError,
  type BrowserActionPayload,
  type BrowserActionRequest,
  type BrowserConsoleRecord,
  type BrowserNetworkRecord,
  type BrowserRecord,
  type BrowserView,
} from './browserApi'
import './browserWorkbench.css'

const STORAGE_PREFIX = 'relay.studio.browser.'

function storageKey(conversationId: string): string {
  return `${STORAGE_PREFIX}${conversationId}`
}

function readStoredId(conversationId: string): string | null {
  try {
    return window.sessionStorage.getItem(storageKey(conversationId))
  } catch {
    return null
  }
}

function storeId(conversationId: string, browserId: string): void {
  try {
    window.sessionStorage.setItem(storageKey(conversationId), browserId)
  } catch {
    // Session storage can be unavailable in private modes; resume is optional.
  }
}

function clearStoredId(conversationId: string): void {
  try {
    window.sessionStorage.removeItem(storageKey(conversationId))
  } catch {
    // ignore
  }
}

/**
 * Convenience normalization only; the backend remains the authority on the URL
 * policy (http/https/about:blank) and rejects every other scheme.
 */
function normalizeAddress(raw: string): string {
  const value = raw.trim()
  if (!value) return 'about:blank'
  if (/^about:blank$/i.test(value)) return 'about:blank'
  if (value.startsWith('//')) return `https:${value}`
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(value)) return value
  if (/^(about|javascript|data|file|ftp|chrome|chrome-extension|view-source|blob|filesystem|mailto|tel):/i.test(value)) {
    return value
  }
  if (/^(localhost|\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-f:]+\])(?::\d+)?(?:\/|$)/i.test(value)) {
    return `http://${value}`
  }
  return `https://${value}`
}

function shortTime(timestamp: string): string {
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleTimeString('zh-CN', { hour12: false })
}

function formatDuration(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return ''
  return `${Math.round(value)} ms`
}

function networkStatusLabel(record: BrowserNetworkRecord): string {
  if (record.status !== null) return String(record.status)
  if (record.failed) return '失败'
  return '进行中'
}

function networkStatusClass(record: BrowserNetworkRecord): string {
  if (record.failed || (record.status !== null && record.status >= 400)) return 'is-error'
  if (record.status !== null) return 'is-ok'
  return 'is-pending'
}

function clampNumber(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

interface ErrorNotice {
  text: string
  unavailable: boolean
}

export default function BrowserWorkbench({ conversationId }: { conversationId: string | null }) {
  if (!conversationId) {
    return (
      <div className="mt bw bw-hint" aria-label="浏览器工作台">
        <div className="bw-start-wrap">
          <div className="bw-empty" role="status">
            <span className="bw-empty-icon">
              <Globe size={22} aria-hidden="true" />
            </span>
            <strong>当前没有打开的会话</strong>
            <span>打开一个会话后即可启动内嵌真实浏览器并查看页面与记录。</span>
          </div>
        </div>
      </div>
    )
  }
  return <BrowserWorkbenchSession key={conversationId} conversationId={conversationId} />
}

function BrowserWorkbenchSession({ conversationId }: { conversationId: string }) {
  const [session, setSession] = useState<BrowserView | null>(null)
  const [restoring, setRestoring] = useState<boolean>(() => Boolean(readStoredId(conversationId)))
  const [starting, setStarting] = useState(false)
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [address, setAddress] = useState('about:blank')
  const [notice, setNotice] = useState<ErrorNotice | null>(null)
  const [textInput, setTextInput] = useState('')
  const [shortcut, setShortcut] = useState('')
  const [records, setRecords] = useState<BrowserRecord[]>([])
  const [dropped, setDropped] = useState(0)
  const [tab, setTab] = useState<'console' | 'network'>('console')
  const [shotUrl, setShotUrl] = useState<string | null>(null)
  const [shotLoading, setShotLoading] = useState(false)

  const mountedRef = useRef(true)
  const sessionRef = useRef<BrowserView | null>(null)
  const addressFocusedRef = useRef(false)
  const busyRef = useRef(false)
  const startingRef = useRef(false)
  const recordsSeqRef = useRef(0)
  const recordsLoadingRef = useRef(false)
  const pollBusyRef = useRef(false)
  const shotUrlRef = useRef<string | null>(null)
  const shotAbortRef = useRef<AbortController | null>(null)
  const shotTokenRef = useRef(0)
  const canvasRef = useRef<HTMLImageElement | null>(null)
  const clickTimerRef = useRef<number | null>(null)
  const followUpTimerRef = useRef<number | null>(null)
  const wheelTimerRef = useRef<number | null>(null)
  const wheelAccumRef = useRef({ dx: 0, dy: 0, x: 0, y: 0, has: false })

  const setError = useCallback((text: string, unavailable = false) => {
    if (mountedRef.current) setNotice({ text, unavailable })
  }, [])

  const clearError = useCallback(() => {
    if (mountedRef.current) setNotice(null)
  }, [])

  const applyView = useCallback((view: BrowserView) => {
    sessionRef.current = view
    if (mountedRef.current) setSession(view)
  }, [])

  const syncAddress = useCallback((view: BrowserView, force = false) => {
    if (!mountedRef.current) return
    if (force || !addressFocusedRef.current) setAddress(view.url)
  }, [])

  const revokeShot = useCallback(() => {
    const previous = shotUrlRef.current
    shotUrlRef.current = null
    if (previous) URL.revokeObjectURL(previous)
    if (mountedRef.current) setShotUrl(null)
  }, [])

  const loadScreenshot = useCallback(async () => {
    const current = sessionRef.current
    if (!current || current.state !== 'open') return
    shotAbortRef.current?.abort()
    const controller = new AbortController()
    shotAbortRef.current = controller
    const token = ++shotTokenRef.current
    if (mountedRef.current) setShotLoading(true)
    try {
      const shot = await browserApi.screenshot(conversationId, current.browserId, controller.signal)
      if (!mountedRef.current || token !== shotTokenRef.current) return
      const latest = sessionRef.current
      if (!latest || latest.browserId !== current.browserId || latest.state !== 'open') return
      const nextUrl = URL.createObjectURL(shot.blob)
      const previous = shotUrlRef.current
      shotUrlRef.current = nextUrl
      setShotUrl(nextUrl)
      if (previous) URL.revokeObjectURL(previous)
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return
      if (!mountedRef.current || token !== shotTokenRef.current) return
      if (error instanceof Error && 'code' in error && (error as { code?: string }).code === 'INVALID_STATE_TRANSITION') {
        return
      }
      setError(`截图失败：${browserErrorText(error)}`)
    } finally {
      if (mountedRef.current && token === shotTokenRef.current) setShotLoading(false)
    }
  }, [conversationId, setError])

  const loadRecords = useCallback(
    async (reset = false) => {
      const current = sessionRef.current
      if (!current) return
      if (!reset && recordsLoadingRef.current) return
      if (reset) {
        recordsSeqRef.current = 0
        if (mountedRef.current) {
          setRecords([])
          setDropped(0)
        }
      }
      recordsLoadingRef.current = true
      try {
        const data = await browserApi.records(conversationId, current.browserId, {
          after: reset ? 0 : recordsSeqRef.current,
          kind: 'all',
        })
        if (!mountedRef.current) return
        if (sessionRef.current?.browserId !== current.browserId) return
        const next = Array.isArray(data.records) ? data.records : []
        const maxSeq =
          next.length > 0
            ? Math.max(recordsSeqRef.current, ...next.map((record) => record.seq))
            : recordsSeqRef.current
        recordsSeqRef.current = Math.max(recordsSeqRef.current, data.nextAfter ?? 0, maxSeq)
        if (reset) {
          setRecords(next.toSorted((left, right) => left.seq - right.seq))
        } else if (next.length > 0) {
          setRecords((previous) => {
            const merged = new Map<number, BrowserRecord>()
            for (const record of previous) merged.set(record.seq, record)
            for (const record of next) merged.set(record.seq, record)
            return [...merged.values()].toSorted((left, right) => left.seq - right.seq).slice(-500)
          })
        }
        setDropped(typeof data.dropped === 'number' ? data.dropped : 0)
      } catch {
        // Polling record failures are transient; the next refresh retries. The
        // UI never invents records to cover a failed read.
      } finally {
        recordsLoadingRef.current = false
      }
    },
    [conversationId],
  )

  const refreshSession = useCallback(async (): Promise<BrowserView | null> => {
    const current = sessionRef.current
    if (!current) return null
    try {
      const view = await browserApi.get(conversationId, current.browserId)
      if (!mountedRef.current || sessionRef.current?.browserId !== current.browserId) return null
      applyView(view)
      if (view.state === 'closed') clearStoredId(conversationId)
      return view
    } catch {
      return null
    }
  }, [applyView, conversationId])

  const pollOnce = useCallback(
    async (forceScreenshot = false) => {
      const current = sessionRef.current
      if (!current || current.state !== 'open' || pollBusyRef.current) return
      pollBusyRef.current = true
      try {
        const view = await browserApi.get(conversationId, current.browserId)
        if (!mountedRef.current || sessionRef.current?.browserId !== current.browserId) return
        sessionRef.current = view
        if (mountedRef.current) setSession(view)
        if (view.state === 'open') {
          void loadRecords()
          const changed =
            view.pageRevision !== current.pageRevision ||
            view.url !== current.url ||
            view.title !== current.title ||
            view.loading !== current.loading
          if (forceScreenshot || changed) void loadScreenshot()
        } else {
          clearStoredId(conversationId)
          void loadRecords()
          if (view.error) setError(view.error)
        }
      } catch (error) {
        if (error instanceof Error && 'status' in error && (error as { status?: number }).status === 404) {
          if (mountedRef.current) {
            sessionRef.current = null
            setSession(null)
            clearStoredId(conversationId)
            setError('浏览器会话已不存在，已结束。')
          }
        }
      } finally {
        pollBusyRef.current = false
      }
    },
    [conversationId, loadRecords, loadScreenshot, setError],
  )

  const scheduleFollowUp = useCallback(() => {
    if (followUpTimerRef.current !== null) window.clearTimeout(followUpTimerRef.current)
    followUpTimerRef.current = window.setTimeout(() => {
      followUpTimerRef.current = null
      if (!mountedRef.current) return
      const current = sessionRef.current
      if (!current || current.state !== 'open') return
      void pollOnce(true)
      void loadRecords()
    }, 500)
  }, [loadRecords, pollOnce])

  const runAction = useCallback(
    async (label: string, payload: BrowserActionPayload): Promise<boolean> => {
      const current = sessionRef.current
      if (!current || current.state !== 'open' || busyRef.current) return false
      busyRef.current = true
      if (mountedRef.current) {
        setBusyAction(label)
        setNotice(null)
      }
      try {
        const request = { ...payload, pageRevision: current.pageRevision } as BrowserActionRequest
        const view = await browserApi.action(conversationId, current.browserId, request)
        if (!mountedRef.current || sessionRef.current?.browserId !== current.browserId) return true
        applyView(view)
        if (
          payload.action === 'navigate' ||
          payload.action === 'back' ||
          payload.action === 'forward' ||
          payload.action === 'reload'
        ) {
          syncAddress(view, true)
        }
        // Let the browser paint the result before capturing the next real frame.
        void loadScreenshot()
        void loadRecords()
        if (
          payload.action === 'click' ||
          payload.action === 'dblclick' ||
          payload.action === 'type' ||
          payload.action === 'key' ||
          payload.action === 'scroll'
        ) {
          scheduleFollowUp()
        }
        return true
      } catch (error) {
        if (!mountedRef.current) return false
        const code = error instanceof Error && 'code' in error ? (error as { code?: string }).code : undefined
        if (code === 'VERSION_CONFLICT') {
          setError('页面状态已更新，已刷新会话状态，请重试刚才的操作。')
          const view = await refreshSession()
          if (view && view.state === 'open') void loadScreenshot()
        } else if (code === 'INVALID_STATE_TRANSITION') {
          setError(browserErrorText(error))
          await refreshSession()
        } else {
          setError(browserErrorText(error))
        }
        return false
      } finally {
        busyRef.current = false
        if (mountedRef.current) setBusyAction(null)
      }
    },
    [applyView, conversationId, loadRecords, loadScreenshot, refreshSession, scheduleFollowUp, setError, syncAddress],
  )

  const startBrowser = useCallback(
    async (rawAddress: string) => {
      if (startingRef.current || busyRef.current) return
      startingRef.current = true
      if (mountedRef.current) {
        setStarting(true)
        setNotice(null)
        setShotLoading(false)
      }
      shotTokenRef.current += 1
      shotAbortRef.current?.abort()
      try {
        const view = await browserApi.create(conversationId, normalizeAddress(rawAddress))
        if (!mountedRef.current) {
          // The panel went away while launching: close the new browser so no
          // orphan process or profile is left behind.
          void browserApi.close(conversationId, view.browserId).catch(() => undefined)
          return
        }
        storeId(conversationId, view.browserId)
        applyView(view)
        syncAddress(view, true)
        revokeShot()
        recordsSeqRef.current = 0
        setRecords([])
        setDropped(0)
        setShotLoading(false)
        void loadScreenshot()
        void loadRecords(true)
      } catch (error) {
        if (!mountedRef.current) return
        setError(browserErrorText(error), isBrowserUnavailableError(error))
      } finally {
        startingRef.current = false
        if (mountedRef.current) setStarting(false)
      }
    },
    [applyView, conversationId, loadRecords, loadScreenshot, revokeShot, setError, syncAddress],
  )

  const closeBrowser = useCallback(async () => {
    const current = sessionRef.current
    if (!current || current.state !== 'open' || busyRef.current) return
    busyRef.current = true
    if (mountedRef.current) {
      setBusyAction('关闭')
      setNotice(null)
    }
    shotTokenRef.current += 1
    shotAbortRef.current?.abort()
    try {
      const view = await browserApi.close(conversationId, current.browserId)
      clearStoredId(conversationId)
      if (!mountedRef.current) return
      applyView(view)
      revokeShot()
      setShotLoading(false)
      if (view.error) setError(view.error)
      void loadRecords()
    } catch (error) {
      if (mountedRef.current) setError(browserErrorText(error))
    } finally {
      busyRef.current = false
      if (mountedRef.current) setBusyAction(null)
    }
  }, [applyView, conversationId, loadRecords, revokeShot, setError])

  const restartBrowser = useCallback(() => {
    if (busyRef.current || startingRef.current) return
    revokeShot()
    shotTokenRef.current += 1
    shotAbortRef.current?.abort()
    sessionRef.current = null
    setSession(null)
    clearStoredId(conversationId)
    setNotice(null)
    setRecords([])
    setDropped(0)
    recordsSeqRef.current = 0
    setShotLoading(false)
  }, [conversationId, revokeShot])

  // ----- restore a live session for this conversation after remount ---------
  useEffect(() => {
    mountedRef.current = true
    let cancelled = false
    const stored = readStoredId(conversationId)
    if (!stored) {
      setRestoring(false)
      return () => {
        cancelled = true
        mountedRef.current = false
      }
    }
    setRestoring(true)
    browserApi
      .get(conversationId, stored)
      .then((view) => {
        if (cancelled || !mountedRef.current) return
        if (view.state === 'open') {
          applyView(view)
          syncAddress(view, true)
          void loadScreenshot()
          void loadRecords(true)
        } else {
          clearStoredId(conversationId)
        }
      })
      .catch(() => {
        if (!cancelled) clearStoredId(conversationId)
      })
      .finally(() => {
        if (!cancelled && mountedRef.current) setRestoring(false)
      })
    return () => {
      cancelled = true
    }
  }, [conversationId, applyView, loadRecords, loadScreenshot, syncAddress])

  // ----- timers, object URLs and screenshot requests on unmount -------------
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      shotTokenRef.current += 1
      shotAbortRef.current?.abort()
      if (clickTimerRef.current !== null) window.clearTimeout(clickTimerRef.current)
      if (followUpTimerRef.current !== null) window.clearTimeout(followUpTimerRef.current)
      if (wheelTimerRef.current !== null) window.clearTimeout(wheelTimerRef.current)
      const previous = shotUrlRef.current
      shotUrlRef.current = null
      if (previous) URL.revokeObjectURL(previous)
    }
  }, [])

  // ----- lightweight live polling while the session is open ----------------
  const open = session?.state === 'open'
  const closed = session?.state === 'closed'
  const browserId = session?.browserId ?? null

  useEffect(() => {
    if (!open || !browserId) return
    const timer = window.setInterval(() => {
      void pollOnce()
    }, 1200)
    return () => window.clearInterval(timer)
  }, [open, browserId, pollOnce])

  // ----- wheel scrolling on the real screenshot canvas ----------------------
  useEffect(() => {
    const image = canvasRef.current
    if (!image || !shotUrl) return
    const onWheel = (event: WheelEvent) => {
      const current = sessionRef.current
      if (!current || current.state !== 'open') return
      event.preventDefault()
      const rect = image.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return
      const scaleX = current.viewport.width / rect.width
      const scaleY = current.viewport.height / rect.height
      const acc = wheelAccumRef.current
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rect.height : 1
      acc.dx += event.deltaX * unit * scaleX
      acc.dy += event.deltaY * unit * scaleY
      acc.x = Math.min(current.viewport.width - 1, Math.max(0, (event.clientX - rect.left) * scaleX))
      acc.y = Math.min(current.viewport.height - 1, Math.max(0, (event.clientY - rect.top) * scaleY))
      acc.has = true
      if (wheelTimerRef.current !== null) window.clearTimeout(wheelTimerRef.current)
      wheelTimerRef.current = window.setTimeout(() => {
        wheelTimerRef.current = null
        const pending = wheelAccumRef.current
        wheelAccumRef.current = { dx: 0, dy: 0, x: 0, y: 0, has: false }
        if (!pending.has) return
        const latest = sessionRef.current
        if (!latest || latest.state !== 'open') return
        const deltaX = clampNumber(Math.round(pending.dx * 100) / 100, -100_000, 100_000)
        const deltaY = clampNumber(Math.round(pending.dy * 100) / 100, -100_000, 100_000)
        if (deltaX === 0 && deltaY === 0) return
        void runAction('scroll', {
          action: 'scroll',
          x: Math.round(clampNumber(pending.x, 0, latest.viewport.width - 1) * 100) / 100,
          y: Math.round(clampNumber(pending.y, 0, latest.viewport.height - 1) * 100) / 100,
          deltaX,
          deltaY,
        })
      }, 150)
    }
    image.addEventListener('wheel', onWheel, { passive: false })
    return () => image.removeEventListener('wheel', onWheel)
  }, [shotUrl, runAction])

  const consoleRecords = useMemo(
    () => records.filter((record): record is BrowserConsoleRecord => record.kind === 'console'),
    [records],
  )
  const networkRecords = useMemo(
    () => records.filter((record): record is BrowserNetworkRecord => record.kind === 'network'),
    [records],
  )

  const busy = starting || busyAction !== null

  // ----- form handlers ------------------------------------------------------
  const handleStartSubmit = (event: FormEvent) => {
    event.preventDefault()
    if (starting) return
    void startBrowser(address)
  }

  const handleAddressSubmit = (event: FormEvent) => {
    event.preventDefault()
    const current = sessionRef.current
    if (!current || current.state !== 'open' || busy) return
    void runAction('navigate', { action: 'navigate', url: normalizeAddress(address) })
  }

  const handleTypeSubmit = async (event: FormEvent) => {
    event.preventDefault()
    if (!textInput) return
    const ok = await runAction('type', { action: 'type', text: textInput })
    if (ok && mountedRef.current) setTextInput('')
  }

  const handleShortcutSubmit = async (event: FormEvent) => {
    event.preventDefault()
    const value = shortcut.trim()
    if (!value) return
    const ok = await runAction('key', { action: 'key', key: value })
    if (ok && mountedRef.current) setShortcut('')
  }

  // ----- screenshot canvas mouse handlers -----------------------------------
  const pointFromEvent = (
    event: ReactMouseEvent<HTMLImageElement>,
  ): { x: number; y: number } | null => {
    const current = sessionRef.current
    if (!current) return null
    const rect = event.currentTarget.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return null
    const normalizedX = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width))
    const normalizedY = Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height))
    const x = Math.min(current.viewport.width - 1, Math.round(normalizedX * current.viewport.width * 100) / 100)
    const y = Math.min(current.viewport.height - 1, Math.round(normalizedY * current.viewport.height * 100) / 100)
    return { x: Math.max(0, x), y: Math.max(0, y) }
  }

  const handleCanvasClick = (event: ReactMouseEvent<HTMLImageElement>) => {
    if (event.button !== 0) return
    const current = sessionRef.current
    if (!current || current.state !== 'open' || busyRef.current) return
    const point = pointFromEvent(event)
    if (!point) return
    if (clickTimerRef.current !== null) window.clearTimeout(clickTimerRef.current)
    clickTimerRef.current = window.setTimeout(() => {
      clickTimerRef.current = null
      void runAction('click', { action: 'click', x: point.x, y: point.y })
    }, 230)
  }

  const handleCanvasDoubleClick = (event: ReactMouseEvent<HTMLImageElement>) => {
    event.preventDefault()
    if (clickTimerRef.current !== null) {
      window.clearTimeout(clickTimerRef.current)
      clickTimerRef.current = null
    }
    const current = sessionRef.current
    if (!current || current.state !== 'open' || busyRef.current) return
    const point = pointFromEvent(event)
    if (!point) return
    void runAction('dblclick', { action: 'dblclick', x: point.x, y: point.y })
  }

  // ----- render -------------------------------------------------------------
  if (restoring && !session) {
    return (
      <div className="mt bw" aria-label="浏览器工作台">
        <div className="bw-start-wrap">
          <div className="bw-empty" role="status">
            <LoaderCircle size={22} className="bw-spin" aria-hidden="true" />
            <strong>正在恢复浏览器会话…</strong>
            <span>尝试重新连接该会话未关闭的隔离浏览器。</span>
          </div>
        </div>
      </div>
    )
  }

  if (!session) {
    return (
      <div className="mt bw" aria-label="浏览器工作台">
        <div className="bw-start-wrap">
          <form className="bw-start" onSubmit={handleStartSubmit}>
            <div className="bw-start-head">
              <span className="bw-start-icon">
                <Globe size={22} aria-hidden="true" />
              </span>
              <div>
                <strong>内嵌真实浏览器</strong>
                <span>本机无头 Edge / Chrome · 每个会话独立临时 profile 与随机 DevTools 端口</span>
              </div>
            </div>
            <label className="bw-field-label" htmlFor="bw-start-url">
              起始地址
            </label>
            <div className="bw-start-row">
              <input
                id="bw-start-url"
                className="bw-input"
                value={address}
                onChange={(event) => setAddress(event.target.value)}
                onFocus={() => {
                  addressFocusedRef.current = true
                }}
                onBlur={() => {
                  addressFocusedRef.current = false
                }}
                placeholder="https://example.com 或 about:blank"
                aria-label="起始地址"
                spellCheck={false}
                autoComplete="off"
                disabled={starting}
              />
              <button className="bw-btn bw-btn-primary" type="submit" disabled={starting}>
                {starting ? (
                  <LoaderCircle size={14} className="bw-spin" aria-hidden="true" />
                ) : (
                  <Play size={14} aria-hidden="true" />
                )}
                {starting ? '正在启动…' : '启动浏览器'}
              </button>
            </div>
            <p className="bw-hint">
              仅允许 http、https 与 about:blank；file://、javascript: 等本地协议会被拒绝。关闭会话或停止服务时，会结束后台浏览器进程树并清理临时 profile。
            </p>
            {notice?.unavailable && (
              <div className="bw-unavailable" role="alert">
                <div className="bw-unavailable-head">
                  <WifiOff size={16} aria-hidden="true" />
                  <strong>浏览器执行器不可用</strong>
                </div>
                <span className="bw-unavailable-detail">{notice.text}</span>
                <span>
                  请安装 Microsoft Edge 或 Google Chrome，或为后端设置环境变量 MATRIX_BROWSER_EXECUTABLE
                  后重试。不可用期间不会显示任何伪造的页面、截图或 Console/Network 记录。
                </span>
              </div>
            )}
            {notice && !notice.unavailable && (
              <div className="bw-alert" role="alert">
                <CircleAlert size={15} aria-hidden="true" />
                <span>{notice.text}</span>
              </div>
            )}
            <ul className="bw-start-points">
              <li>地址栏导航、后退/前进/刷新都通过真实 CDP 驱动本机浏览器。</li>
              <li>在截图画布上点击或双击、滚轮滚动，并发送键盘输入与快捷键。</li>
              <li>Console 与 Network 仅展示浏览器真实上报的事件，抓不到时保持为空。</li>
            </ul>
          </form>
        </div>
      </div>
    )
  }

  const titleText = session.title || (session.url === 'about:blank' ? '新标签页（about:blank）' : '（无标题）')

  return (
    <div className="mt bw" aria-label="浏览器工作台">
      <div className="bw-toolbar">
        <div className="bw-nav" role="group" aria-label="页面导航">
          <button
            type="button"
            className="bw-icon-btn"
            onClick={() => void runAction('back', { action: 'back' })}
            disabled={!open || busy || !session.canGoBack}
            aria-label="后退"
            title="后退"
          >
            <ArrowLeft size={15} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="bw-icon-btn"
            onClick={() => void runAction('forward', { action: 'forward' })}
            disabled={!open || busy || !session.canGoForward}
            aria-label="前进"
            title="前进"
          >
            <ArrowRight size={15} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="bw-icon-btn"
            onClick={() => void runAction('reload', { action: 'reload' })}
            disabled={!open || busy}
            aria-label="刷新页面"
            title="刷新页面"
          >
            <RotateCw size={15} aria-hidden="true" />
          </button>
        </div>
        <form className="bw-address" onSubmit={handleAddressSubmit}>
          <Globe size={14} className="bw-address-icon" aria-hidden="true" />
          <input
            className="bw-address-input"
            value={address}
            onChange={(event) => setAddress(event.target.value)}
            onFocus={() => {
              addressFocusedRef.current = true
            }}
            onBlur={() => {
              addressFocusedRef.current = false
            }}
            placeholder="输入网址，例如 https://example.com 或 about:blank"
            aria-label="地址栏"
            spellCheck={false}
            autoComplete="off"
            disabled={!open}
          />
          <button type="submit" className="bw-btn bw-btn-primary" disabled={!open || busy}>
            前往
          </button>
        </form>
        <div className="bw-status" aria-live="polite">
          {open && session.loading && (
            <span className="bw-status-loading">
              <LoaderCircle size={13} className="bw-spin" aria-hidden="true" />
              加载中…
            </span>
          )}
          {open && !session.loading && busyAction === null && <span className="bw-status-ready">已就绪</span>}
          {busyAction !== null && (
            <span className="bw-status-busy">
              <LoaderCircle size={13} className="bw-spin" aria-hidden="true" />
              {busyAction}…
            </span>
          )}
          {closed && <span className="bw-status-closed">已关闭</span>}
        </div>
        <button
          type="button"
          className="bw-btn bw-btn-danger"
          onClick={() => void closeBrowser()}
          disabled={!open || busy}
          title="关闭浏览器并清理进程与临时 profile"
        >
          <Power size={13} aria-hidden="true" />
          关闭
        </button>
      </div>

      {notice && (
        <div className="bw-alert bw-alert-bar" role="alert">
          <CircleAlert size={15} aria-hidden="true" />
          <span className="bw-alert-text">{notice.text}</span>
          <button type="button" className="bw-alert-close" onClick={clearError} aria-label="关闭错误提示">
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      )}

      <div className="bw-body">
        <div className="bw-main">
          <div className="bw-pageinfo">
            <Monitor size={13} aria-hidden="true" />
            <span className="bw-page-title" title={titleText}>
              {titleText}
            </span>
            <span className="bw-page-dims">
              {session.viewport.width}×{session.viewport.height}
            </span>
          </div>

          <div className={`bw-stage${open ? '' : ' is-closed'}`} aria-label="页面截图区域">
            {open && shotUrl ? (
              <img
                ref={canvasRef}
                className="bw-canvas"
                src={shotUrl}
                alt={`浏览器页面截图：${titleText}`}
                draggable={false}
                onClick={handleCanvasClick}
                onDoubleClick={handleCanvasDoubleClick}
                onContextMenu={(event) => event.preventDefault()}
              />
            ) : open ? (
              <div className="bw-stage-empty" role="status">
                {shotLoading ? (
                  <>
                    <LoaderCircle size={22} className="bw-spin" aria-hidden="true" />
                    <span>正在获取页面截图…</span>
                  </>
                ) : (
                  <>
                    <Camera size={22} aria-hidden="true" />
                    <span>暂无页面截图</span>
                    <button
                      type="button"
                      className="bw-btn"
                      onClick={() => void loadScreenshot()}
                      disabled={busy || shotLoading}
                    >
                      <Camera size={13} aria-hidden="true" />
                      捕获截图
                    </button>
                  </>
                )}
              </div>
            ) : (
              <div className="bw-stage-empty bw-stage-closed" role="status">
                <Power size={24} aria-hidden="true" />
                <strong>浏览器已关闭</strong>
                <span>
                  页面进程与隔离 profile 已清理
                  {session.closedAt ? `（${shortTime(session.closedAt)}）` : ''}；下方保留已真实抓取到的 Console/Network 记录。
                </span>
                <button type="button" className="bw-btn bw-btn-primary" onClick={restartBrowser} disabled={busy}>
                  <Play size={13} aria-hidden="true" />
                  重新启动
                </button>
              </div>
            )}
            {open && session.loading && (
              <div className="bw-stage-badge" role="status">
                <LoaderCircle size={14} className="bw-spin" aria-hidden="true" />
                页面加载中…
              </div>
            )}
            {open && !session.loading && busyAction !== null && (
              <div className="bw-stage-badge" role="status">
                <LoaderCircle size={14} className="bw-spin" aria-hidden="true" />
                {busyAction}…
              </div>
            )}
            {open && shotUrl && (
              <button
                type="button"
                className="bw-stage-refresh"
                onClick={() => void loadScreenshot()}
                disabled={busy || shotLoading}
                title="重新捕获当前页面的真实截图"
              >
                <Camera size={13} aria-hidden="true" />
                {shotLoading ? '捕获中…' : '刷新截图'}
              </button>
            )}
          </div>

          <div className="bw-controls">
            <div className="bw-control-row">
              <span className="bw-control-label">
                <MousePointer2 size={13} aria-hidden="true" />
                画布交互
              </span>
              <span className="bw-control-tip">
                单击点击 · 双击双击 · 滚轮滚动 · 坐标按 {session.viewport.width}×{session.viewport.height} 视口换算
              </span>
            </div>
            <form className="bw-control-row bw-inline-form" onSubmit={handleTypeSubmit}>
              <span className="bw-control-label">
                <Keyboard size={13} aria-hidden="true" />
                输入文字
              </span>
              <input
                className="bw-input bw-input-sm"
                value={textInput}
                onChange={(event) => setTextInput(event.target.value)}
                placeholder="先点击页面输入框，再输入文字"
                aria-label="输入到页面的文字"
                maxLength={4000}
                disabled={!open || busy}
                spellCheck={false}
                autoComplete="off"
              />
              <button type="submit" className="bw-btn" disabled={!open || busy || textInput.length === 0}>
                发送输入
              </button>
            </form>
            <form className="bw-control-row bw-inline-form" onSubmit={handleShortcutSubmit}>
              <span className="bw-control-label">
                <Keyboard size={13} aria-hidden="true" />
                快捷键
              </span>
              <input
                className="bw-input bw-input-sm bw-input-key"
                value={shortcut}
                onChange={(event) => setShortcut(event.target.value)}
                placeholder="Enter / Tab / Control+A"
                aria-label="发送到页面的按键或快捷键"
                maxLength={100}
                disabled={!open || busy}
                spellCheck={false}
                autoComplete="off"
              />
              <button type="submit" className="bw-btn" disabled={!open || busy || shortcut.trim().length === 0}>
                发送按键
              </button>
              <div className="bw-quick-keys" role="group" aria-label="常用按键">
                {['Enter', 'Tab', 'Escape', 'Backspace', 'Control+A', 'Control+Z'].map((keyName) => (
                  <button
                    key={keyName}
                    type="button"
                    className="bw-chip"
                    onClick={() => void runAction('key', { action: 'key', key: keyName })}
                    disabled={!open || busy}
                  >
                    {keyName}
                  </button>
                ))}
              </div>
            </form>
          </div>
        </div>

        <aside className="bw-side" aria-label="Console 与 Network 记录">
          <div className="bw-tabs" role="tablist" aria-label="记录类型">
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'console'}
              className={`bw-tab${tab === 'console' ? ' is-active' : ''}`}
              onClick={() => setTab('console')}
            >
              <Terminal size={13} aria-hidden="true" />
              Console
              <span className="bw-count">{consoleRecords.length}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'network'}
              className={`bw-tab${tab === 'network' ? ' is-active' : ''}`}
              onClick={() => setTab('network')}
            >
              <Network size={13} aria-hidden="true" />
              Network
              <span className="bw-count">{networkRecords.length}</span>
            </button>
            <button
              type="button"
              className="bw-tab-action"
              onClick={() => void loadRecords()}
              disabled={!session}
              title="刷新记录"
              aria-label="刷新 Console 与 Network 记录"
            >
              <RefreshCw size={13} aria-hidden="true" />
            </button>
          </div>
          {dropped > 0 && (
            <div className="bw-dropped">记录数量超过上限，较早的 {dropped} 条记录已丢弃。</div>
          )}
          <div
            className="bw-records"
            role="tabpanel"
            aria-label={tab === 'console' ? 'Console 记录' : 'Network 记录'}
          >
            {tab === 'console' ? (
              consoleRecords.length === 0 ? (
                <div className="bw-records-empty">
                  <Terminal size={18} aria-hidden="true" />
                  <span>暂无 Console 记录</span>
                  <small>页面调用 console 输出或抛出异常后，才会出现真实的 Console 记录。</small>
                </div>
              ) : (
                consoleRecords.map((record) => (
                  <div className={`bw-log-row is-${record.level}`} key={record.seq}>
                    <span className="bw-seq">#{record.seq}</span>
                    <span className={`bw-level is-${record.level}`}>{record.level}</span>
                    <span className="bw-log-body">
                      <span className="bw-log-text" title={record.text}>
                        {record.text || '（空输出）'}
                      </span>
                      {(record.url || record.lineNumber !== null) && (
                        <span className="bw-log-meta">
                          {record.source === 'exception' ? 'exception' : record.source}
                          {record.url ? ` · ${record.url}` : ''}
                          {record.lineNumber !== null ? `:${record.lineNumber}` : ''}
                        </span>
                      )}
                    </span>
                    <span className="bw-time">{shortTime(record.timestamp)}</span>
                  </div>
                ))
              )
            ) : networkRecords.length === 0 ? (
              <div className="bw-records-empty">
                <Network size={18} aria-hidden="true" />
                <span>暂无 Network 记录</span>
                <small>页面发起真实网络请求后，才会出现请求方法、状态码与耗时。</small>
              </div>
            ) : (
              networkRecords.map((record) => (
                <div
                  className={`bw-net-row ${networkStatusClass(record)}`}
                  key={record.seq}
                  title={record.errorText ? `${record.url}\n${record.errorText}` : record.url}
                >
                  <span className="bw-seq">#{record.seq}</span>
                  <span className="bw-method">{record.method}</span>
                  <span className={`bw-net-status ${networkStatusClass(record)}`}>{networkStatusLabel(record)}</span>
                  <span className="bw-net-body">
                    <span className="bw-net-url">{record.url}</span>
                    <span className="bw-net-meta">
                      {record.resourceType ?? '请求'}
                      {record.mimeType ? ` · ${record.mimeType}` : ''}
                      {record.durationMs !== null ? ` · ${formatDuration(record.durationMs)}` : ''}
                      {record.redirected ? ' · 重定向' : ''}
                      {record.failed && record.errorText ? ` · ${record.errorText}` : ''}
                    </span>
                  </span>
                  <span className="bw-time">{shortTime(record.timestamp)}</span>
                </div>
              ))
            )}
          </div>
        </aside>
      </div>
    </div>
  )
}
