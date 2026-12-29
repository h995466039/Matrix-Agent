import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import {
  ArrowLeft,
  ArrowRight,
  Camera,
  Check,
  CircleAlert,
  Copy,
  Globe,
  Keyboard,
  LoaderCircle,
  MousePointer2,
  Network,
  Play,
  Plus,
  Power,
  RefreshCw,
  RotateCw,
  ScanSearch,
  Terminal,
  Trash,
  WifiOff,
  Wrench,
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
import { ConfirmDialog } from '../components/ui'
import { useStudio } from '../store'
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

const LOCAL_PREVIEW_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

/**
 * Mirrors the backend local-preview rule for UI gating only: the exact
 * loopback origin (host + port) is shown and confirmed; the backend remains
 * the authority and rejects private networks, metadata and the control plane.
 */
function localPreviewOriginOf(raw: string): string | null {
  const value = raw.trim()
  if (!value || /^about:blank$/i.test(value)) return null
  let parsed: URL
  try {
    parsed = new URL(normalizeAddress(value))
  } catch {
    return null
  }
  const protocol = parsed.protocol.toLowerCase()
  if (protocol !== 'http:' && protocol !== 'https:') return null
  if (parsed.username || parsed.password) return null
  if (!LOCAL_PREVIEW_HOSTS.has(parsed.hostname.toLowerCase())) return null
  const port = parsed.port ? Number(parsed.port) : protocol === 'https:' ? 443 : 80
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) return null
  if (port === 4080) return null
  return parsed.origin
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

function tabLabel(title: string, url: string): string {
  if (title.trim()) return title.trim()
  if (!url || url === 'about:blank') return '新标签页'
  return url
}

function elementExcerptText(element: NonNullable<BrowserView['selectedElement']>): string {
  const box = element.boundingBox
  return [
    `[浏览器元素摘录] <${element.tag}>`,
    `页面：${element.title || '（无标题）'} · ${element.url}`,
    `位置：x=${box.x}, y=${box.y}, ${box.width}×${box.height}`,
    `文本：${element.text || '（无文本）'}`,
    `HTML：${element.outerHTML}`,
  ].join('\n')
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // fall back to a temporary readonly textarea below
  }
  try {
    const area = document.createElement('textarea')
    area.value = text
    area.setAttribute('readonly', 'readonly')
    area.style.position = 'fixed'
    area.style.left = '-9999px'
    document.body.appendChild(area)
    area.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(area)
    return ok
  } catch {
    return false
  }
}

interface ErrorNotice {
  text: string
  unavailable: boolean
}

type StreamState = 'idle' | 'connecting' | 'live' | 'snapshot' | 'paused' | 'error'
type DevtoolsTab = 'console' | 'network' | 'element' | 'tools'

const DEVTOOLS_TABS: readonly DevtoolsTab[] = ['console', 'network', 'element', 'tools']
const MAX_PAGE_TEXT_LENGTH = 4_000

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
  const projects = useStudio((state) => state.projects)
  const [pendingRemoval, setPendingRemoval] = useState<{
    action: 'clear' | 'close'
    target: BrowserView
  } | null>(null)
  const [restoring, setRestoring] = useState<boolean>(true)
  const [starting, setStarting] = useState(false)
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [address, setAddress] = useState('')
  const [notice, setNotice] = useState<ErrorNotice | null>(null)
  const [info, setInfo] = useState<string | null>(null)
  const [textInput, setTextInput] = useState('')
  const [shortcut, setShortcut] = useState('')
  const [records, setRecords] = useState<BrowserRecord[]>([])
  const [dropped, setDropped] = useState(0)
  const [tab, setTab] = useState<DevtoolsTab>('console')
  const [devtoolsOpen, setDevtoolsOpen] = useState(false)
  const [shotUrl, setShotUrl] = useState<string | null>(null)
  const [shotLoading, setShotLoading] = useState(false)
  const [streamState, setStreamState] = useState<StreamState>('idle')
  const [liveError, setLiveError] = useState<string | null>(null)
  const [frameSeq, setFrameSeq] = useState(0)
  const [pickMode, setPickMode] = useState(false)
  const [copiedExcerpt, setCopiedExcerpt] = useState(false)
  const [profileMode, setProfileMode] = useState<'ephemeral' | 'persistent'>('ephemeral')
  const [profileScope, setProfileScope] = useState<'conversation' | 'project'>('conversation')
  const [profileProjectId, setProfileProjectId] = useState('')
  const [keepOnClose, setKeepOnClose] = useState(true)
  const [confirmedPreviewOrigin, setConfirmedPreviewOrigin] = useState<string | null>(null)
  const textOverBy = Math.max(0, textInput.length - MAX_PAGE_TEXT_LENGTH)

  const mountedRef = useRef(true)
  const sessionRef = useRef<BrowserView | null>(null)
  const addressFocusedRef = useRef(false)
  const busyRef = useRef(false)
  const startingRef = useRef(false)
  const recordsSeqRef = useRef(0)
  const recordsLoadingRef = useRef(false)
  const pollBusyRef = useRef(false)
  const shotUrlRef = useRef<string | null>(null)
  const liveUrlsRef = useRef<Set<string>>(new Set())
  const urlPruneTimerRef = useRef<number | null>(null)
  const shotAbortRef = useRef<AbortController | null>(null)
  const shotTokenRef = useRef(0)
  const streamStateRef = useRef<StreamState>('idle')
  const liveSeqRef = useRef(0)
  const liveEtagRef = useRef<string | null>(null)
  const liveKickRef = useRef<(() => void) | null>(null)
  const liveResetKeyRef = useRef<string | null>(null)
  const canvasRef = useRef<HTMLImageElement | null>(null)
  const dragRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    fromX: number
    fromY: number
    moved: boolean
  } | null>(null)
  const suppressClickRef = useRef(false)
  const clickTimerRef = useRef<number | null>(null)
  const followUpTimerRef = useRef<number | null>(null)
  const wheelTimerRef = useRef<number | null>(null)
  const wheelAccumRef = useRef({ dx: 0, dy: 0, x: 0, y: 0, has: false })
  const copyTimerRef = useRef<number | null>(null)
  const wrenchButtonRef = useRef<HTMLButtonElement>(null)

  const setError = useCallback((text: string, unavailable = false) => {
    if (mountedRef.current) setNotice({ text, unavailable })
  }, [])

  const clearError = useCallback(() => {
    if (mountedRef.current) setNotice(null)
  }, [])

  const previewCandidateOrigin = useMemo(() => localPreviewOriginOf(address), [address])
  const sessionPreviewOrigin = session?.localPreviewOrigin ?? null
  const localPreviewApprovedInSession =
    session?.state === 'open' &&
    previewCandidateOrigin !== null &&
    sessionPreviewOrigin === previewCandidateOrigin
  const localPreviewConfirmed =
    previewCandidateOrigin !== null &&
    (confirmedPreviewOrigin === previewCandidateOrigin || sessionPreviewOrigin === previewCandidateOrigin)

  useEffect(() => {
    setConfirmedPreviewOrigin((current) =>
      current && current === previewCandidateOrigin ? current : null,
    )
  }, [previewCandidateOrigin])

  const toggleLocalPreview = useCallback(
    (checked: boolean) => {
      setConfirmedPreviewOrigin(checked && previewCandidateOrigin ? previewCandidateOrigin : null)
    },
    [previewCandidateOrigin],
  )

  const applyView = useCallback((view: BrowserView) => {
    sessionRef.current = view
    if (mountedRef.current) setSession(view)
  }, [])

  const updateStreamState = useCallback((next: StreamState) => {
    streamStateRef.current = next
    if (mountedRef.current) setStreamState(next)
  }, [])

  const syncAddress = useCallback((view: BrowserView, force = false) => {
    if (!mountedRef.current) return
    if (force || !addressFocusedRef.current) setAddress(view.url)
  }, [])

  const pruneShotUrls = useCallback((keep: string | null) => {
    for (const url of liveUrlsRef.current) {
      if (url === keep) continue
      liveUrlsRef.current.delete(url)
      URL.revokeObjectURL(url)
    }
  }, [])

  const releaseAllShotUrls = useCallback(() => {
    if (urlPruneTimerRef.current !== null) {
      window.clearTimeout(urlPruneTimerRef.current)
      urlPruneTimerRef.current = null
    }
    for (const url of liveUrlsRef.current) URL.revokeObjectURL(url)
    liveUrlsRef.current.clear()
    shotUrlRef.current = null
    if (mountedRef.current) setShotUrl(null)
  }, [])

  const replaceShotUrl = useCallback(
    (blob: Blob) => {
      const nextUrl = URL.createObjectURL(blob)
      liveUrlsRef.current.add(nextUrl)
      const previous = shotUrlRef.current
      shotUrlRef.current = nextUrl
      if (mountedRef.current) setShotUrl(nextUrl)
      if (previous && previous !== nextUrl) {
        if (urlPruneTimerRef.current !== null) window.clearTimeout(urlPruneTimerRef.current)
        urlPruneTimerRef.current = window.setTimeout(() => {
          urlPruneTimerRef.current = null
          pruneShotUrls(shotUrlRef.current)
        }, 1200)
      }
      if (liveUrlsRef.current.size > 8) pruneShotUrls(nextUrl)
    },
    [pruneShotUrls],
  )

  const resetLiveStreamRefs = useCallback(() => {
    liveSeqRef.current = 0
    liveEtagRef.current = null
    if (mountedRef.current) {
      setFrameSeq(0)
      setLiveError(null)
    }
  }, [])

  const revokeShot = useCallback(() => {
    releaseAllShotUrls()
  }, [releaseAllShotUrls])

  const loadScreenshot = useCallback(
    async (manual = false) => {
      const current = sessionRef.current
      if (!current || current.state !== 'open') return
      shotAbortRef.current?.abort()
      const controller = new AbortController()
      shotAbortRef.current = controller
      const token = ++shotTokenRef.current
      const liveSeqAtStart = liveSeqRef.current
      if (mountedRef.current) setShotLoading(true)
      try {
        const shot = await browserApi.screenshot(conversationId, current.browserId, controller.signal)
        if (!mountedRef.current || token !== shotTokenRef.current) return
        const latest = sessionRef.current
        if (!latest || latest.browserId !== current.browserId || latest.state !== 'open') return
        if (!manual && liveSeqRef.current > liveSeqAtStart) return
        replaceShotUrl(shot.blob)
        if (
          streamStateRef.current === 'connecting' ||
          streamStateRef.current === 'idle' ||
          streamStateRef.current === 'snapshot'
        ) {
          updateStreamState('snapshot')
        }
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
    },
    [conversationId, replaceShotUrl, setError, updateStreamState],
  )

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
      if (view.state === 'closed') {
        clearStoredId(conversationId)
        setPickMode(false)
      }
      return view
    } catch {
      return null
    }
  }, [applyView, conversationId])

  const pollOnce = useCallback(async () => {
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
          view.loading !== current.loading ||
          view.activeTabId !== current.activeTabId ||
          view.tabs.length !== current.tabs.length
        if (changed) {
          syncAddress(view)
          liveKickRef.current?.()
        }
        if (view.error && view.error !== current.error) setError(view.error)
      } else {
        clearStoredId(conversationId)
        setPickMode(false)
        setConfirmedPreviewOrigin(null)
        releaseAllShotUrls()
        resetLiveStreamRefs()
        updateStreamState('idle')
        void loadRecords()
        if (view.error) setError(view.error)
      }
    } catch (error) {
      if (error instanceof Error && 'status' in error && (error as { status?: number }).status === 404) {
        if (mountedRef.current) {
          sessionRef.current = null
          setSession(null)
          clearStoredId(conversationId)
          releaseAllShotUrls()
          resetLiveStreamRefs()
          updateStreamState('idle')
          setError('浏览器会话已不存在，已结束。')
        }
      }
    } finally {
      pollBusyRef.current = false
    }
  }, [
    conversationId,
    loadRecords,
    releaseAllShotUrls,
    resetLiveStreamRefs,
    setError,
    syncAddress,
    updateStreamState,
  ])

  const scheduleFollowUp = useCallback(() => {
    if (followUpTimerRef.current !== null) window.clearTimeout(followUpTimerRef.current)
    followUpTimerRef.current = window.setTimeout(() => {
      followUpTimerRef.current = null
      if (!mountedRef.current) return
      const current = sessionRef.current
      if (!current || current.state !== 'open') return
      void pollOnce()
      liveKickRef.current?.()
      void loadRecords()
    }, 400)
  }, [loadRecords, pollOnce])

  const runAction = useCallback(
    async (label: string, payload: BrowserActionPayload): Promise<boolean> => {
      const current = sessionRef.current
      if (!current || current.state !== 'open' || busyRef.current) return false
      busyRef.current = true
      if (mountedRef.current) {
        setBusyAction(label)
        setNotice(null)
        setInfo(null)
      }
      try {
        const request = { ...payload, pageRevision: current.pageRevision } as BrowserActionRequest
        const view = await browserApi.action(conversationId, current.browserId, request)
        if (!mountedRef.current || sessionRef.current?.browserId !== current.browserId) return true
        applyView(view)
        setCopiedExcerpt(false)
        if (
          payload.action === 'navigate' ||
          payload.action === 'back' ||
          payload.action === 'forward' ||
          payload.action === 'reload' ||
          payload.action === 'newTab' ||
          payload.action === 'switchTab' ||
          payload.action === 'closeTab'
        ) {
          syncAddress(view, true)
        }
        // The live screencast picks up the rendered result; kick it immediately
        // instead of forcing a slow captureScreenshot on every action.
        liveKickRef.current?.()
        if (streamStateRef.current === 'error') void loadScreenshot()
        void loadRecords()
        if (
          payload.action === 'click' ||
          payload.action === 'dblclick' ||
          payload.action === 'drag' ||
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
          if (view && view.state === 'open') liveKickRef.current?.()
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
      const projectId = profileProjectId.trim()
      if (profileMode === 'persistent' && profileScope === 'project' && !projectId) {
        setError('按项目持久化 Profile 时需要填写项目 ID。')
        return
      }
      startingRef.current = true
      if (mountedRef.current) {
        setStarting(true)
        setNotice(null)
        setInfo(null)
        setShotLoading(false)
      }
      shotTokenRef.current += 1
      shotAbortRef.current?.abort()
      try {
        const allowLocalPreview =
          previewCandidateOrigin !== null && confirmedPreviewOrigin === previewCandidateOrigin
        const view = await browserApi.create(conversationId, normalizeAddress(rawAddress), {
          profileMode,
          ...(profileMode === 'persistent'
            ? {
                profileScope,
                keepProfileOnClose: keepOnClose,
                ...(profileScope === 'project' ? { projectId } : {}),
              }
            : {}),
          ...(allowLocalPreview ? { allowLocalPreview: true } : {}),
        })
        if (!mountedRef.current) {
          // The panel went away while launching: close the new browser so no
          // orphan process or profile is left behind.
          void browserApi.close(conversationId, view.browserId, {
            keepProfile: view.profile.persistent,
          }).catch(() => undefined)
          return
        }
        storeId(conversationId, view.browserId)
        applyView(view)
        syncAddress(view, true)
        setConfirmedPreviewOrigin(null)
        setKeepOnClose(view.profile.persistent ? view.profile.keepOnClose : true)
        setPickMode(false)
        setCopiedExcerpt(false)
        revokeShot()
        resetLiveStreamRefs()
        updateStreamState('connecting')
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
    [
      applyView,
      confirmedPreviewOrigin,
      conversationId,
      keepOnClose,
      loadRecords,
      loadScreenshot,
      previewCandidateOrigin,
      profileMode,
      profileProjectId,
      profileScope,
      resetLiveStreamRefs,
      revokeShot,
      setError,
      syncAddress,
      updateStreamState,
    ],
  )

  const closeBrowser = useCallback(async (removedScope?: string) => {
    const current = sessionRef.current
    if (!current || current.state !== 'open' || busyRef.current) return
    busyRef.current = true
    if (mountedRef.current) {
      setBusyAction('关闭')
      setNotice(null)
      setInfo(null)
    }
    shotTokenRef.current += 1
    shotAbortRef.current?.abort()
    try {
      const view = await browserApi.close(
        conversationId,
        current.browserId,
        current.profile.persistent ? { keepProfile: keepOnClose } : {},
      )
      clearStoredId(conversationId)
      if (!mountedRef.current) return
      applyView(view)
      setPickMode(false)
      setConfirmedPreviewOrigin(null)
      if (view.profile.persistent) setKeepOnClose(view.profile.keepOnClose)
      revokeShot()
      resetLiveStreamRefs()
      updateStreamState('idle')
      setShotLoading(false)
      if (view.error) setError(view.error)
      else if (removedScope && !view.profile.retained) setInfo(`已关闭浏览器并清除${removedScope}。`)
      void loadRecords()
    } catch (error) {
      if (mountedRef.current) setError(browserErrorText(error))
    } finally {
      busyRef.current = false
      if (mountedRef.current) setBusyAction(null)
    }
  }, [
    applyView,
    conversationId,
    keepOnClose,
    loadRecords,
    resetLiveStreamRefs,
    revokeShot,
    setError,
    updateStreamState,
  ])

  const clearProfileData = useCallback(async (scope: string) => {
    const current = sessionRef.current
    if (!current || busyRef.current) return
    busyRef.current = true
    if (mountedRef.current) {
      setBusyAction('清除数据')
      setNotice(null)
      setInfo(null)
    }
    shotTokenRef.current += 1
    shotAbortRef.current?.abort()
    try {
      const view = await browserApi.clearProfileData(conversationId, current.browserId)
      clearStoredId(conversationId)
      if (!mountedRef.current) return
      applyView(view)
      setPickMode(false)
      setCopiedExcerpt(false)
      setConfirmedPreviewOrigin(null)
      revokeShot()
      resetLiveStreamRefs()
      updateStreamState('idle')
      setShotLoading(false)
      if (view.error) setError(view.error)
      else setInfo(`已清除${scope}。`)
      void loadRecords()
    } catch (error) {
      if (mountedRef.current) setError(browserErrorText(error))
    } finally {
      busyRef.current = false
      if (mountedRef.current) setBusyAction(null)
    }
  }, [
    applyView,
    conversationId,
    loadRecords,
    resetLiveStreamRefs,
    revokeShot,
    setError,
    updateStreamState,
  ])

  const restartBrowser = useCallback(() => {
    if (busyRef.current || startingRef.current) return
    revokeShot()
    resetLiveStreamRefs()
    updateStreamState('idle')
    shotTokenRef.current += 1
    shotAbortRef.current?.abort()
    sessionRef.current = null
    setSession(null)
    clearStoredId(conversationId)
    setNotice(null)
    setInfo(null)
    setRecords([])
    setDropped(0)
    recordsSeqRef.current = 0
    setShotLoading(false)
    setPickMode(false)
    setCopiedExcerpt(false)
    setConfirmedPreviewOrigin(null)
  }, [conversationId, resetLiveStreamRefs, revokeShot, updateStreamState])

  // ----- restore a live session for this conversation after remount ---------
  useEffect(() => {
    mountedRef.current = true
    let cancelled = false
    const stored = readStoredId(conversationId)
    setRestoring(true)
    const adopt = (view: BrowserView) => {
      if (cancelled || !mountedRef.current) return
      storeId(conversationId, view.browserId)
      applyView(view)
      syncAddress(view, true)
      setKeepOnClose(view.profile.persistent ? view.profile.keepOnClose : true)
      void loadScreenshot()
      void loadRecords(true)
    }
    const restore = async () => {
      let view: BrowserView | null = null
      if (stored) {
        try {
          const candidate = await browserApi.get(conversationId, stored)
          if (candidate.state === 'open') view = candidate
          else clearStoredId(conversationId)
        } catch {
          clearStoredId(conversationId)
        }
      }
      if (!view) {
        try {
          const data = await browserApi.list(conversationId)
          const open = (data.items ?? []).find((item) => item.state === 'open') ?? null
          if (open) view = open
        } catch {
          // Listing is best-effort; the manual start controls stay available.
        }
      }
      if (view?.state === 'open') adopt(view)
    }
    void restore().finally(() => {
      if (!cancelled && mountedRef.current) setRestoring(false)
    })
    return () => {
      cancelled = true
    }
  }, [conversationId, applyView, loadRecords, loadScreenshot, syncAddress])

  // ----- adopt an AI-opened browser while this workbench stays mounted -------
  useEffect(() => {
    let cancelled = false
    const timer = window.setInterval(() => {
      if (cancelled || !mountedRef.current || startingRef.current) return
      if (sessionRef.current?.state === 'open') return
      void browserApi
        .list(conversationId)
        .then((data) => {
          if (cancelled || !mountedRef.current || sessionRef.current?.state === 'open') return
          const open = (data.items ?? []).find((item) => item.state === 'open')
          if (!open) return
          storeId(conversationId, open.browserId)
          applyView(open)
          syncAddress(open, true)
          setKeepOnClose(open.profile.persistent ? open.profile.keepOnClose : true)
          void loadScreenshot()
          void loadRecords(true)
        })
        .catch(() => {
          // Ignore transient listing failures; the next poll retries.
        })
    }, 1500)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [conversationId, session?.state, applyView, loadRecords, loadScreenshot, syncAddress])

  // ----- timers, object URLs and screenshot requests on unmount -------------
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      shotTokenRef.current += 1
      shotAbortRef.current?.abort()
      if (urlPruneTimerRef.current !== null) window.clearTimeout(urlPruneTimerRef.current)
      if (clickTimerRef.current !== null) window.clearTimeout(clickTimerRef.current)
      if (followUpTimerRef.current !== null) window.clearTimeout(followUpTimerRef.current)
      if (wheelTimerRef.current !== null) window.clearTimeout(wheelTimerRef.current)
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
      for (const url of liveUrlsRef.current) URL.revokeObjectURL(url)
      liveUrlsRef.current.clear()
      shotUrlRef.current = null
    }
  }, [])

  const open = session?.state === 'open'
  const closed = session?.state === 'closed'
  const browserId = session?.browserId ?? null
  const activeTabId = session?.activeTabId ?? null

  // Release every object URL as soon as the browser closes or is replaced.
  useEffect(() => {
    if (open) return
    shotTokenRef.current += 1
    shotAbortRef.current?.abort()
    releaseAllShotUrls()
    resetLiveStreamRefs()
    liveResetKeyRef.current = null
    updateStreamState('idle')
    setShotLoading(false)
  }, [open, releaseAllShotUrls, resetLiveStreamRefs, updateStreamState])

  // Reset stream sequence/etag on browser or active-tab changes.
  useEffect(() => {
    const key = open && browserId ? `${browserId}:${activeTabId ?? ''}` : null
    if (liveResetKeyRef.current === key) return
    liveResetKeyRef.current = key
    liveSeqRef.current = 0
    liveEtagRef.current = null
    if (mountedRef.current) setFrameSeq(0)
    if (key) {
      updateStreamState('connecting')
      if (mountedRef.current) setLiveError(null)
    } else {
      updateStreamState('idle')
    }
  }, [open, browserId, activeTabId, updateStreamState])

  // ----- adaptive live screencast polling (paused when hidden) --------------
  useEffect(() => {
    if (!open || !browserId || !activeTabId) {
      liveKickRef.current = null
      return
    }
    const loopBrowserId = browserId
    const loopTabId = activeTabId
    let cancelled = false
    let timer: number | null = null
    let controller: AbortController | null = null
    let requestInFlight = false
    let failures = 0
    let emptyResponses = 0
    let snapshotRequested = false
    let epoch = 0

    const stillCurrent = (): boolean => {
      const latest = sessionRef.current
      return (
        !cancelled &&
        mountedRef.current &&
        latest?.browserId === loopBrowserId &&
        latest.state === 'open' &&
        latest.activeTabId === loopTabId
      )
    }

    const schedule = (delay: number) => {
      if (cancelled) return
      if (timer !== null) window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        timer = null
        void tick()
      }, Math.max(0, delay))
    }

    const tick = async (): Promise<void> => {
      if (cancelled || requestInFlight) return
      if (!stillCurrent()) return
      if (document.visibilityState !== 'visible') {
        updateStreamState('paused')
        return
      }
      requestInFlight = true
      const tickEpoch = epoch
      const localController = new AbortController()
      controller = localController
      const startedAt = performance.now()
      let nextDelay = 90
      try {
        const result = await browserApi.live(conversationId, loopBrowserId, {
          since: liveSeqRef.current,
          etag: liveEtagRef.current,
          signal: localController.signal,
        })
        if (cancelled || tickEpoch !== epoch || !stillCurrent()) return
        failures = 0
        if (result.kind === 'frame') {
          emptyResponses = 0
          if (result.sequence > liveSeqRef.current) {
            liveSeqRef.current = result.sequence
            liveEtagRef.current = result.etag
            if (mountedRef.current) setFrameSeq(result.sequence)
            replaceShotUrl(result.blob)
          }
          updateStreamState('live')
          if (mountedRef.current) setLiveError(null)
          nextDelay = 80
        } else if (result.kind === 'unchanged') {
          emptyResponses = 0
          if (result.sequence !== null && result.sequence > 0) {
            liveSeqRef.current = Math.max(liveSeqRef.current, result.sequence)
            if (result.etag) liveEtagRef.current = result.etag
          }
          if (liveSeqRef.current > 0) {
            updateStreamState('live')
            if (mountedRef.current) setLiveError(null)
          }
          nextDelay = 90
        } else {
          emptyResponses += 1
          if (emptyResponses >= 4 && !snapshotRequested && liveSeqRef.current === 0) {
            snapshotRequested = true
            void loadScreenshot()
          }
          nextDelay = 110
        }
      } catch (error) {
        if (error instanceof DOMException && error.name === 'AbortError') return
        if (cancelled || tickEpoch !== epoch) return
        failures += 1
        updateStreamState('error')
        if (mountedRef.current) setLiveError(browserErrorText(error))
        nextDelay = Math.min(1200, 250 * 2 ** Math.min(Math.max(failures - 1, 0), 3))
      } finally {
        if (tickEpoch === epoch) {
          if (controller === localController) controller = null
          requestInFlight = false
          if (!cancelled && stillCurrent() && document.visibilityState === 'visible') {
            const elapsed = performance.now() - startedAt
            schedule(Math.max(25, nextDelay - Math.min(elapsed, nextDelay)))
          }
        }
      }
    }

    const onVisibility = () => {
      if (cancelled) return
      if (document.visibilityState === 'hidden') {
        epoch += 1
        if (timer !== null) {
          window.clearTimeout(timer)
          timer = null
        }
        controller?.abort()
        controller = null
        requestInFlight = false
        updateStreamState('paused')
        return
      }
      if (document.visibilityState === 'visible') {
        if (streamStateRef.current === 'paused') {
          updateStreamState(liveSeqRef.current > 0 ? 'live' : 'connecting')
        }
        failures = 0
        schedule(0)
      }
    }

    liveKickRef.current = () => {
      if (cancelled || document.visibilityState !== 'visible') return
      if (requestInFlight) return
      schedule(0)
    }
    document.addEventListener('visibilitychange', onVisibility)
    if (document.visibilityState === 'visible') {
      schedule(0)
    } else {
      updateStreamState('paused')
    }
    return () => {
      cancelled = true
      epoch += 1
      if (timer !== null) window.clearTimeout(timer)
      controller?.abort()
      document.removeEventListener('visibilitychange', onVisibility)
      liveKickRef.current = null
    }
  }, [open, browserId, activeTabId, conversationId, loadScreenshot, replaceShotUrl, updateStreamState])

  // ----- lightweight metadata/records polling while the session is open ----
  useEffect(() => {
    if (!open || !browserId) return
    const tick = () => {
      if (document.visibilityState === 'visible') void pollOnce()
    }
    const timer = window.setInterval(tick, 700)
    const onVisibility = () => {
      if (document.visibilityState === 'visible') void pollOnce()
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibility)
    }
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
  const selectedElement = session?.selectedElement ?? null
  const excerptText = useMemo(
    () => (selectedElement ? elementExcerptText(selectedElement) : ''),
    [selectedElement],
  )

  const busy = starting || busyAction !== null

  const switchBrowserTab = (tabId: string) => {
    const current = sessionRef.current
    if (!current || current.state !== 'open' || busy || current.activeTabId === tabId) return
    void runAction('切换标签', { action: 'switchTab', tabId })
  }

  const newBrowserTab = () => {
    if (busy) return
    void runAction('新建标签', { action: 'newTab' })
  }

  const closeBrowserTab = (tabId: string) => {
    const current = sessionRef.current
    if (!current || current.state !== 'open' || busy || current.tabs.length <= 1) return
    void runAction('关闭标签', { action: 'closeTab', tabId })
  }

  const handleCopyExcerpt = async () => {
    if (!excerptText) return
    const ok = await copyTextToClipboard(excerptText)
    if (!ok) {
      setError('无法写入剪贴板，请手动选择并复制只读摘录。')
      return
    }
    if (!mountedRef.current) return
    setCopiedExcerpt(true)
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null
      if (mountedRef.current) setCopiedExcerpt(false)
    }, 1800)
  }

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
    const allowLocalPreview =
      previewCandidateOrigin !== null && confirmedPreviewOrigin === previewCandidateOrigin
    void runAction('navigate', {
      action: 'navigate',
      url: normalizeAddress(address),
      ...(allowLocalPreview ? { allowLocalPreview: true } : {}),
    })
  }

  const confirmPreviewAndNavigate = () => {
    const current = sessionRef.current
    if (!current || current.state !== 'open' || busyRef.current || !previewCandidateOrigin) return
    setConfirmedPreviewOrigin(previewCandidateOrigin)
    void runAction('navigate', {
      action: 'navigate',
      url: normalizeAddress(address),
      allowLocalPreview: true,
    })
  }

  const handleTypeSubmit = async (event: FormEvent) => {
    event.preventDefault()
    if (!textInput || textOverBy > 0) return
    const submittedLength = textInput.length
    const ok = await runAction('type', { action: 'type', text: textInput })
    if (ok && mountedRef.current) {
      setTextInput('')
      setInfo(`已向页面输入 ${submittedLength.toLocaleString('zh-CN')} 个字符。`)
    }
  }

  const handleShortcutSubmit = async (event: FormEvent) => {
    event.preventDefault()
    const value = shortcut.trim()
    if (!value) return
    const ok = await runAction('key', { action: 'key', key: value })
    if (ok && mountedRef.current) setShortcut('')
  }

  const closeDevtoolsAndFocusToggle = () => {
    setDevtoolsOpen(false)
    setPickMode(false)
    window.requestAnimationFrame(() => wrenchButtonRef.current?.focus({ preventScroll: true }))
  }

  const handleDevtoolsTabKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      closeDevtoolsAndFocusToggle()
      return
    }
    if (
      event.key !== 'ArrowLeft' &&
      event.key !== 'ArrowRight' &&
      event.key !== 'Home' &&
      event.key !== 'End'
    ) {
      return
    }
    const buttons = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    )
    if (buttons.length !== DEVTOOLS_TABS.length) return
    const focusedTab =
      event.target instanceof Element
        ? event.target.closest<HTMLButtonElement>('[role="tab"]')
        : null
    const focusedIndex = focusedTab ? buttons.indexOf(focusedTab) : -1
    const currentIndex =
      focusedIndex >= 0 ? focusedIndex : Math.max(0, DEVTOOLS_TABS.indexOf(tab))
    event.preventDefault()
    let nextIndex = currentIndex
    if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % DEVTOOLS_TABS.length
    else if (event.key === 'ArrowLeft') {
      nextIndex = (currentIndex - 1 + DEVTOOLS_TABS.length) % DEVTOOLS_TABS.length
    } else if (event.key === 'Home') nextIndex = 0
    else nextIndex = DEVTOOLS_TABS.length - 1
    setTab(DEVTOOLS_TABS[nextIndex]!)
    buttons[nextIndex]?.focus()
  }

  // ----- live canvas mouse / pointer / drag handlers ------------------------
  const pointFromClient = (
    clientX: number,
    clientY: number,
    element: HTMLElement,
  ): { x: number; y: number } | null => {
    const current = sessionRef.current
    if (!current) return null
    const rect = element.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return null
    const normalizedX = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width))
    const normalizedY = Math.min(1, Math.max(0, (clientY - rect.top) / rect.height))
    const x = Math.min(current.viewport.width - 1, Math.round(normalizedX * current.viewport.width * 100) / 100)
    const y = Math.min(current.viewport.height - 1, Math.round(normalizedY * current.viewport.height * 100) / 100)
    return { x: Math.max(0, x), y: Math.max(0, y) }
  }

  const pointFromEvent = (
    event: ReactMouseEvent<HTMLImageElement>,
  ): { x: number; y: number } | null => pointFromClient(event.clientX, event.clientY, event.currentTarget)

  const handleCanvasPointerDown = (event: ReactPointerEvent<HTMLImageElement>) => {
    if (event.button !== 0 || pickMode) return
    const current = sessionRef.current
    if (!current || current.state !== 'open' || busyRef.current) return
    const point = pointFromClient(event.clientX, event.clientY, event.currentTarget)
    if (!point) return
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      fromX: point.x,
      fromY: point.y,
      moved: false,
    }
    try {
      event.currentTarget.setPointerCapture(event.pointerId)
    } catch {
      // Pointer capture is best-effort; dragging still works inside the canvas.
    }
  }

  const handleCanvasPointerMove = (event: ReactPointerEvent<HTMLImageElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    if (Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) > 4) {
      drag.moved = true
    }
  }

  const handleCanvasPointerUp = (event: ReactPointerEvent<HTMLImageElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    dragRef.current = null
    try {
      event.currentTarget.releasePointerCapture(event.pointerId)
    } catch {
      // ignore
    }
    if (!drag.moved) return
    suppressClickRef.current = true
    window.setTimeout(() => {
      suppressClickRef.current = false
    }, 80)
    if (clickTimerRef.current !== null) {
      window.clearTimeout(clickTimerRef.current)
      clickTimerRef.current = null
    }
    const current = sessionRef.current
    if (!current || current.state !== 'open' || busyRef.current) return
    const point = pointFromClient(event.clientX, event.clientY, event.currentTarget)
    if (!point) return
    void runAction('drag', {
      action: 'drag',
      x: drag.fromX,
      y: drag.fromY,
      toX: point.x,
      toY: point.y,
    })
  }

  const handleCanvasPointerCancel = () => {
    dragRef.current = null
  }

  const handleCanvasClick = (event: ReactMouseEvent<HTMLImageElement>) => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false
      return
    }
    if (event.button !== 0) return
    const current = sessionRef.current
    if (!current || current.state !== 'open' || busyRef.current) return
    const point = pointFromEvent(event)
    if (!point) return
    if (pickMode) {
      if (clickTimerRef.current !== null) {
        window.clearTimeout(clickTimerRef.current)
        clickTimerRef.current = null
      }
      void runAction('选取元素', { action: 'inspect', x: point.x, y: point.y }).then((ok) => {
        if (ok && mountedRef.current) {
          setPickMode(false)
          setTab('element')
        }
      })
      return
    }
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
    if (pickMode) {
      void runAction('选取元素', { action: 'inspect', x: point.x, y: point.y }).then((ok) => {
        if (ok && mountedRef.current) {
          setPickMode(false)
          setTab('element')
        }
      })
      return
    }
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
          <form className="bw-start bw-newtab" onSubmit={handleStartSubmit}>
            <div className="bw-start-head">
              <span className="bw-start-icon">
                <Globe size={24} aria-hidden="true" />
              </span>
              <div>
                <strong>浏览器</strong>
                <span>输入网址或本地地址开始浏览</span>
              </div>
            </div>
            <div className="bw-start-row bw-omnibox-row">
              <div className="bw-omnibox">
                <Globe size={15} className="bw-address-icon" aria-hidden="true" />
                <input
                  id="bw-start-url"
                  className="bw-input bw-omnibox-input"
                  value={address}
                  onChange={(event) => setAddress(event.target.value)}
                  onFocus={() => {
                    addressFocusedRef.current = true
                  }}
                  onBlur={() => {
                    addressFocusedRef.current = false
                  }}
                  placeholder="输入网址，例如 https://example.com"
                  aria-label="起始地址"
                  spellCheck={false}
                  autoComplete="off"
                  disabled={starting}
                />
              </div>
              <button className="bw-btn bw-btn-primary bw-start-go" type="submit" disabled={starting}>
                {starting ? (
                  <LoaderCircle size={14} className="bw-spin" aria-hidden="true" />
                ) : (
                  <ArrowRight size={15} aria-hidden="true" />
                )}
                {starting ? '正在打开…' : '打开'}
              </button>
            </div>
            {previewCandidateOrigin && (
              <div className="bw-control-row bw-preview-consent">
                <label className="bw-check" title={`仅放行精确来源 ${previewCandidateOrigin}`}>
                  <input
                    type="checkbox"
                    checked={confirmedPreviewOrigin === previewCandidateOrigin}
                    onChange={(event) => toggleLocalPreview(event.target.checked)}
                    disabled={starting}
                    aria-label="允许本地预览此来源"
                  />
                  允许本地预览此来源
                </label>
                <span className="bw-control-tip">仅放行精确来源 {previewCandidateOrigin}</span>
              </div>
            )}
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
            <details className="bw-start-advanced">
              <summary>高级选项</summary>
              <div className="bw-advanced-body">
                <span className="bw-field-label">Profile 数据</span>
                <div className="bw-start-profile">
                  <select
                    className="bw-select"
                    aria-label="浏览器 Profile 模式"
                    value={profileMode}
                    onChange={(event) =>
                      setProfileMode(event.target.value === 'persistent' ? 'persistent' : 'ephemeral')
                    }
                    disabled={starting}
                  >
                    <option value="ephemeral">临时隔离（关闭即清理）</option>
                    <option value="persistent">持久 Profile（保留数据）</option>
                  </select>
                  {profileMode === 'persistent' && (
                    <>
                      <select
                        className="bw-select"
                        aria-label="Profile 作用域"
                        value={profileScope}
                        onChange={(event) =>
                          setProfileScope(event.target.value === 'project' ? 'project' : 'conversation')
                        }
                        disabled={starting}
                      >
                        <option value="conversation">按当前会话</option>
                        <option value="project">按项目</option>
                      </select>
                      {profileScope === 'project' && (
                        <input
                          className="bw-input bw-input-profile-key"
                          value={profileProjectId}
                          onChange={(event) => setProfileProjectId(event.target.value)}
                          placeholder="项目 ID"
                          aria-label="Profile 项目 ID"
                          maxLength={128}
                          spellCheck={false}
                          autoComplete="off"
                          disabled={starting}
                        />
                      )}
                      <label className="bw-check">
                        <input
                          type="checkbox"
                          checked={keepOnClose}
                          onChange={(event) => setKeepOnClose(event.target.checked)}
                          disabled={starting}
                        />
                        关闭浏览器时保留 Cookies / localStorage
                      </label>
                    </>
                  )}
                </div>
                <p className="bw-hint">
                  仅允许 http、https 与 about:blank；file://、javascript: 等协议、私网/云元数据地址与控制面
                  127.0.0.1:4080 都会被拒绝。本地预览需在上方明确允许，仅精确放行该 localhost / 127.0.0.1 /
                  [::1] 来源。下载与弹窗默认拦截；临时 profile 关闭后清理，持久 profile 保存在数据目录受控路径中。
                </p>
                <ul className="bw-start-points">
                  <li>地址栏、标签页、前进/后退/刷新均由本机无头 Edge / Chrome 经 CDP 真实驱动。</li>
                  <li>页面画布支持点击、双击、拖动、滚轮与元素选取；Console/Network 仅展示真实记录。</li>
                  <li>点击工具栏右侧的工具按钮可打开 Console、Network、元素与高级控制面板。</li>
                </ul>
              </div>
            </details>
          </form>
        </div>
      </div>
    )
  }

  const titleText = session.title || (session.url === 'about:blank' ? '新标签页（about:blank）' : '（无标题）')
  const shared = session.profile.persistent && session.profile.scope === 'project'
  const projectId = session.profile.key
  const projectName = shared ? projects.find((project) => project.id === projectId)?.name : null
  const projectLabel = projectName ? `${projectName}（${projectId}）` : projectId
  const scope = shared
    ? `项目${projectLabel ? `「${projectLabel}」` : ''}共享的浏览数据`
    : session.profile.persistent ? '本会话的浏览数据' : '本次浏览的临时数据'
  const clearLabel = shared ? '清除项目共享的浏览数据' : `清除${scope}`
  const removingOnClose = session.profile.persistent && !keepOnClose

  const confirmRemoval = () => {
    if (!pendingRemoval || busyRef.current) return
    setPendingRemoval(null)
    const { action, target } = pendingRemoval
    const current = sessionRef.current
    if (
      !current || current.browserId !== target.browserId || current.state !== target.state ||
      current.profile.key !== target.profile.key || current.profile.scope !== target.profile.scope ||
      current.profile.persistent !== target.profile.persistent || current.tabs.length !== target.tabs.length
    ) {
      setError('浏览器或标签页已变化，请重新核对清除范围。')
      return
    }
    if (action === 'close') void closeBrowser(scope)
    else void clearProfileData(scope)
  }

  return (
    <div className="mt bw bw--session" aria-label="浏览器工作台">
      {pendingRemoval && (
        <ConfirmDialog
          title={`${clearLabel}？`}
          tone="danger"
          message={`将清除${scope}，包括所有站点的 Cookie、登录状态和本地存储。`}
          confirmLabel={shared ? '确认清除项目共享数据' : '确认清除'}
          busy={busy}
          onClose={() => setPendingRemoval(null)}
          onConfirm={confirmRemoval}
        >
          {shared && <p>使用此项目共享配置的其他会话也会失去这些数据。</p>}
          <p>{open ? `当前浏览器的 ${session.tabs.length} 个标签页将一并关闭。` : ''}清除后无法撤销。</p>
        </ConfirmDialog>
      )}
      <div className="bw-browser-bar">
        {session.tabs.length > 0 && (
          <div className="bw-pagetabs" role="tablist" aria-label="浏览器标签页">
            {session.tabs.map((browserTab) => {
              const active = browserTab.tabId === session.activeTabId
              const label = tabLabel(browserTab.title, browserTab.url)
              return (
                <div className={`bw-pagetab${active ? ' is-active' : ''}`} key={browserTab.tabId}>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={active}
                    className="bw-pagetab-main"
                    onClick={() => switchBrowserTab(browserTab.tabId)}
                    disabled={!open || busy}
                    title={`${label}\n${browserTab.url}`}
                  >
                    {browserTab.loading ? (
                      <LoaderCircle size={11} className="bw-spin" aria-hidden="true" />
                    ) : (
                      <Globe size={11} aria-hidden="true" />
                    )}
                    <span className="bw-pagetab-title">{label}</span>
                  </button>
                  <button
                    type="button"
                    className="bw-pagetab-close"
                    onClick={() => closeBrowserTab(browserTab.tabId)}
                    disabled={!open || busy || session.tabs.length <= 1}
                    aria-label={`关闭标签页 ${label}`}
                    title="关闭标签页"
                  >
                    <X size={11} aria-hidden="true" />
                  </button>
                </div>
              )
            })}
            <button
              type="button"
              className="bw-newtab-btn"
              onClick={newBrowserTab}
              disabled={!open || busy}
              aria-label="新建标签页"
              title="新建标签页"
            >
              <Plus size={14} aria-hidden="true" />
            </button>
          </div>
        )}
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
              <ArrowLeft size={16} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="bw-icon-btn"
              onClick={() => void runAction('forward', { action: 'forward' })}
              disabled={!open || busy || !session.canGoForward}
              aria-label="前进"
              title="前进"
            >
              <ArrowRight size={16} aria-hidden="true" />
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
              placeholder="搜索或输入网址"
              aria-label="地址栏"
              spellCheck={false}
              autoComplete="off"
              disabled={!open}
            />
            <button
              type="submit"
              className="bw-address-go"
              disabled={!open || busy}
              aria-label="前往"
              title="前往"
            >
              <ArrowRight size={14} aria-hidden="true" />
            </button>
          </form>
          <div className="bw-status" aria-live="polite">
            {open && session.loading && (
              <span className="bw-status-loading">
                <LoaderCircle size={13} className="bw-spin" aria-hidden="true" />
                加载中…
              </span>
            )}
            {open && !session.loading && busyAction === null && (
              <span className="bw-status-ready">已就绪</span>
            )}
            {busyAction !== null && (
              <span className="bw-status-busy">
                <LoaderCircle size={13} className="bw-spin" aria-hidden="true" />
                {busyAction}…
              </span>
            )}
            {closed && <span className="bw-status-closed">已关闭</span>}
          </div>
          <div className="bw-toolbar-actions">
            <button
              type="button"
              ref={wrenchButtonRef}
              className={`bw-icon-btn${devtoolsOpen ? ' is-active' : ''}`}
              onClick={() =>
                setDevtoolsOpen((value) => {
                  if (value) setPickMode(false)
                  return !value
                })
              }
              disabled={!session}
              aria-pressed={devtoolsOpen}
              aria-expanded={devtoolsOpen}
              aria-controls="bw-devtools"
              aria-label="开发者工具"
              title="开发者工具（Console / Network / 元素 / 工具）"
            >
              <Wrench size={15} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="bw-icon-btn bw-icon-btn--danger"
              onClick={() => {
                if (removingOnClose) setPendingRemoval({ action: 'close', target: session })
                else void closeBrowser()
              }}
              disabled={!open || busy}
              aria-label="关闭浏览器"
              title={
                session.profile.persistent
                  ? keepOnClose
                    ? '关闭浏览器并保留该持久 profile 的 Cookies/localStorage'
                    : `关闭浏览器并清除${scope}`
                  : '关闭浏览器并清理进程与临时 profile'
              }
            >
              <Power size={15} aria-hidden="true" />
            </button>
          </div>
        </div>
      </div>

      {notice && (
        <div className="bw-alert bw-alert-bar" role="alert">
          <CircleAlert size={15} aria-hidden="true" />
          <span className="bw-alert-text">{notice.text}</span>
          {open && previewCandidateOrigin && !localPreviewApprovedInSession && (
            <label className="bw-check bw-alert-preview">
              <input
                type="checkbox"
                aria-label="在错误提示中允许本地预览此来源"
                checked={localPreviewConfirmed}
                onChange={(event) => toggleLocalPreview(event.target.checked)}
                disabled={busy}
              />
              允许本地预览
            </label>
          )}
          {open && previewCandidateOrigin && !localPreviewApprovedInSession && (
            <button
              type="button"
              className="bw-btn bw-btn-primary bw-alert-btn"
              onClick={confirmPreviewAndNavigate}
              disabled={busy}
            >
              允许并前往
            </button>
          )}
          <button type="button" className="bw-alert-close" onClick={clearError} aria-label="关闭错误提示">
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      )}
      {open && streamState === 'error' && liveError && (
        <div className="bw-alert bw-alert-bar bw-live-alert" role="alert">
          <CircleAlert size={15} aria-hidden="true" />
          <span className="bw-alert-text">实时画面连接中断：{liveError}</span>
          <button
            type="button"
            className="bw-btn bw-alert-btn"
            onClick={() => liveKickRef.current?.()}
          >
            重试实时
          </button>
          <button
            type="button"
            className="bw-alert-close"
            onClick={() => setLiveError(null)}
            aria-label="关闭实时画面错误提示"
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      )}
      {info && (
        <div className="bw-info bw-alert-bar" role="status">
          <Check size={15} aria-hidden="true" />
          <span className="bw-alert-text">{info}</span>
          <button type="button" className="bw-alert-close" onClick={() => setInfo(null)} aria-label="关闭提示">
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      )}

      <div className={`bw-body${devtoolsOpen ? ' has-devtools' : ''}`}>
        <div className="bw-main">
          <div
            className={`bw-stage${open ? '' : ' is-closed'}${open && pickMode ? ' is-picking' : ''}`}
            aria-label="页面截图区域"
          >
            <div className="bw-page-viewport">
            {open && shotUrl ? (
              <img
                ref={canvasRef}
                className={`bw-canvas${pickMode ? ' is-picking' : ''}`}
                src={shotUrl}
                alt={`浏览器页面截图：${titleText}`}
                draggable={false}
                data-frame-sequence={frameSeq > 0 ? frameSeq : undefined}
                data-live-state={streamState}
                onLoad={() => pruneShotUrls(shotUrlRef.current)}
                onPointerDown={handleCanvasPointerDown}
                onPointerMove={handleCanvasPointerMove}
                onPointerUp={handleCanvasPointerUp}
                onPointerCancel={handleCanvasPointerCancel}
                onClick={handleCanvasClick}
                onDoubleClick={handleCanvasDoubleClick}
                onContextMenu={(event) => event.preventDefault()}
                onDragStart={(event) => event.preventDefault()}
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
                      onClick={() => void loadScreenshot(true)}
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
                  {session.profile.retained
                    ? '页面进程已结束，持久 profile 已保留 Cookies/localStorage'
                    : '页面进程与隔离 profile 已清理'}
                  {session.closedAt ? `（${shortTime(session.closedAt)}）` : ''}；下方保留已真实抓取到的 Console/Network 记录。
                </span>
                <button type="button" className="bw-btn bw-btn-primary" onClick={restartBrowser} disabled={busy}>
                  <Play size={13} aria-hidden="true" />
                  重新启动
                </button>
              </div>
            )}
            </div>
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
                onClick={() => void loadScreenshot(true)}
                disabled={busy || shotLoading}
                title="重新捕获当前页面的真实截图"
              >
                <Camera size={13} aria-hidden="true" />
                {shotLoading ? '捕获中…' : '刷新截图'}
              </button>
            )}
            {open && streamState !== 'idle' && (
              <div
                className={`bw-stage-status is-${streamState}`}
                data-live-state={streamState}
                role="status"
                title={
                  streamState === 'error'
                    ? liveError ?? '实时画面连接中断'
                    : streamState === 'live'
                      ? `实时画面（LIVE）${frameSeq > 0 ? ` · 帧 #${frameSeq}` : ''}`
                      : streamState === 'snapshot'
                        ? '快照模式（SNAPSHOT）：当前画面来自手动/回退截图'
                        : streamState === 'paused'
                          ? '页面不可见，实时画面已暂停'
                          : '正在连接实时画面'
                }
              >
                <span className="bw-live-dot" aria-hidden="true" />
                {streamState === 'live'
                  ? '实时 LIVE'
                  : streamState === 'snapshot'
                    ? '快照 SNAPSHOT'
                    : streamState === 'paused'
                      ? '实时已暂停'
                      : streamState === 'error'
                        ? '实时连接中断'
                        : '连接实时画面…'}
              </div>
            )}
          </div>
        </div>

        {devtoolsOpen && (
          <aside
            id="bw-devtools"
            className="bw-side"
            aria-label="开发者工具"
            onKeyDown={(event) => {
              if (
                event.key !== 'Escape' ||
                event.defaultPrevented ||
                event.target instanceof HTMLInputElement ||
                event.target instanceof HTMLTextAreaElement ||
                event.target instanceof HTMLSelectElement
              ) {
                return
              }
              event.preventDefault()
              closeDevtoolsAndFocusToggle()
            }}
          >
          <div className="bw-tabs-shell">
            <div
              className="bw-tabs"
              role="tablist"
              aria-label="侧栏类型"
              aria-orientation="horizontal"
              onKeyDown={handleDevtoolsTabKeyDown}
            >
              <button
                id="bw-tab-console"
                type="button"
                role="tab"
                aria-selected={tab === 'console'}
                aria-controls="bw-tabpanel"
                tabIndex={tab === 'console' ? 0 : -1}
                className={`bw-tab${tab === 'console' ? ' is-active' : ''}`}
                onClick={() => setTab('console')}
              >
                <Terminal size={13} aria-hidden="true" />
                Console
                <span className="bw-count">{consoleRecords.length}</span>
              </button>
              <button
                id="bw-tab-network"
                type="button"
                role="tab"
                aria-selected={tab === 'network'}
                aria-controls="bw-tabpanel"
                tabIndex={tab === 'network' ? 0 : -1}
                className={`bw-tab${tab === 'network' ? ' is-active' : ''}`}
                onClick={() => setTab('network')}
              >
                <Network size={13} aria-hidden="true" />
                Network
                <span className="bw-count">{networkRecords.length}</span>
              </button>
              <button
                id="bw-tab-element"
                type="button"
                role="tab"
                aria-selected={tab === 'element'}
                aria-controls="bw-tabpanel"
                tabIndex={tab === 'element' ? 0 : -1}
                className={`bw-tab${tab === 'element' ? ' is-active' : ''}`}
                onClick={() => setTab('element')}
              >
                <MousePointer2 size={13} aria-hidden="true" />
                元素
                {selectedElement && <span className="bw-count">1</span>}
              </button>
              <button
                id="bw-tab-tools"
                type="button"
                role="tab"
                aria-selected={tab === 'tools'}
                aria-controls="bw-tabpanel"
                tabIndex={tab === 'tools' ? 0 : -1}
                className={`bw-tab${tab === 'tools' ? ' is-active' : ''}`}
                onClick={() => setTab('tools')}
              >
                <Wrench size={13} aria-hidden="true" />
                工具
              </button>
            </div>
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
            id="bw-tabpanel"
            className="bw-records"
            role="tabpanel"
            aria-labelledby={`bw-tab-${tab}`}
            tabIndex={0}
            aria-label={
              tab === 'console'
                ? 'Console 记录'
                : tab === 'network'
                  ? 'Network 记录'
                  : tab === 'tools'
                    ? '浏览器工具'
                    : '页面元素快照'
            }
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
            ) : tab === 'network' ? (
              networkRecords.length === 0 ? (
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
              )
            ) : tab === 'tools' ? (
              <div className="bw-tools-panel">
          <div className="bw-controls">
            <div className="bw-control-row">
              <span className="bw-control-label">
                <MousePointer2 size={13} aria-hidden="true" />
                画布交互
              </span>
              <span className="bw-control-tip">
                {pickMode
                  ? '选取元素模式：点击截图中的页面元素，通过 CDP 读取真实标签、文本、HTML 摘要与边界框'
                  : `单击点击 · 双击双击 · 按住拖动 · 滚轮滚动 · 坐标按 ${session.viewport.width}×${session.viewport.height} 视口换算`}
              </span>
              <button
                type="button"
                className={`bw-btn${pickMode ? ' bw-btn-primary' : ''}`}
                onClick={() => setPickMode((value) => !value)}
                disabled={!open || busy || shotLoading}
                aria-pressed={pickMode}
                title="选取真实页面元素并在侧栏显示快照"
              >
                <ScanSearch size={13} aria-hidden="true" />
                {pickMode ? '取消选取' : '选取元素'}
              </button>
            </div>
            <div className="bw-control-row bw-profile-row">
              <span className="bw-control-label">
                <Globe size={13} aria-hidden="true" />
                Profile
              </span>
              <span className="bw-profile-badge">
                {session.profile.persistent
                  ? `持久 · ${shared ? '项目共享' : '本会话'}`
                  : '临时隔离'}
              </span>
              <label className="bw-check">
                <input
                  type="checkbox"
                  checked={session.profile.persistent ? keepOnClose : false}
                  onChange={(event) => setKeepOnClose(event.target.checked)}
                  disabled={!open || busy || !session.profile.persistent}
                />
                关闭时保留 Cookies / localStorage
              </label>
              <button
                type="button"
                className="bw-btn bw-btn-danger"
                onClick={() => setPendingRemoval({ action: 'clear', target: session })}
                disabled={busy || (!open && !session.profile.retained)}
                title={`清除${scope}，包括 Cookie 和本地存储`}
              >
                <Trash size={13} aria-hidden="true" />
                {clearLabel}
              </button>
            </div>
            <form className="bw-control-row bw-inline-form" onSubmit={handleTypeSubmit}>
              <span className="bw-control-label">
                <Keyboard size={13} aria-hidden="true" />
                输入文字
                <span
                  id="bw-type-limit"
                  className={`bw-char-count${textOverBy > 0 ? ' is-over' : ''}`}
                  aria-live="polite"
                  role={textOverBy > 0 ? 'alert' : undefined}
                >
                  {textOverBy > 0
                    ? `已超出 ${textOverBy.toLocaleString('zh-CN')} 字，请分段输入`
                    : `${textInput.length.toLocaleString('zh-CN')}/4,000`}
                </span>
              </span>
              <input
                className="bw-input bw-input-sm"
                value={textInput}
                onChange={(event) => setTextInput(event.target.value)}
                placeholder="先点击页面输入框，再输入文字"
                aria-label="输入到页面的文字"
                aria-invalid={textOverBy > 0}
                aria-describedby="bw-type-limit"
                disabled={!open || busy}
                spellCheck={false}
                autoComplete="off"
              />
              <button
                type="submit"
                className="bw-btn"
                disabled={!open || busy || textInput.length === 0 || textOverBy > 0}
              >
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
            ) : !selectedElement ? (
              <div className="bw-records-empty">
                <ScanSearch size={18} aria-hidden="true" />
                <span>尚未选取页面元素</span>
                <small>点击“选取元素”后在页面截图上点击真实元素，即可读取标签、文本、HTML 摘要与边界框。</small>
              </div>
            ) : (
              <div className="bw-element-panel">
                <div className="bw-element-head">
                  <span className="bw-element-tag">&lt;{selectedElement.tag}&gt;</span>
                  <span className="bw-element-time">{shortTime(selectedElement.capturedAt)}</span>
                </div>
                <div className="bw-element-meta">
                  <span className="bw-element-url" title={`${selectedElement.title}\n${selectedElement.url}`}>
                    {selectedElement.title || '（无标题）'} · {selectedElement.url}
                  </span>
                </div>
                <div className="bw-element-box">
                  <span>边界框</span>
                  <code>
                    x={selectedElement.boundingBox.x} · y={selectedElement.boundingBox.y} ·{' '}
                    {selectedElement.boundingBox.width}×{selectedElement.boundingBox.height}
                  </code>
                </div>
                <div className="bw-element-section">
                  <span className="bw-element-label">文本</span>
                  <div className="bw-element-text">{selectedElement.text || '（无文本）'}</div>
                </div>
                <div className="bw-element-section">
                  <span className="bw-element-label">HTML 摘要（已脱敏、限长）</span>
                  <pre className="bw-element-html">{selectedElement.outerHTML || '（空）'}</pre>
                </div>
                {Object.keys(selectedElement.attributes).length > 0 && (
                  <div className="bw-element-section">
                    <span className="bw-element-label">属性</span>
                    <div className="bw-element-attrs">
                      {Object.entries(selectedElement.attributes).map(([name, value]) => (
                        <span className="bw-element-attr" key={name}>
                          <code>{name}</code>
                          <span>{value || '（空）'}</span>
                        </span>
                      ))}
                    </div>
                  </div>
                )}
                <div className="bw-element-section">
                  <span className="bw-element-label">只读元素摘录</span>
                  <textarea
                    className="bw-excerpt"
                    readOnly
                    value={excerptText}
                    rows={4}
                    aria-label="只读浏览器元素摘录"
                    onFocus={(event) => event.currentTarget.select()}
                  />
                </div>
                <div className="bw-element-actions">
                  <button
                    type="button"
                    className="bw-btn bw-btn-primary"
                    onClick={() => void handleCopyExcerpt()}
                  >
                    {copiedExcerpt ? (
                      <Check size={13} aria-hidden="true" />
                    ) : (
                      <Copy size={13} aria-hidden="true" />
                    )}
                    {copiedExcerpt ? '已复制到摘录' : '引用到浏览器摘录'}
                  </button>
                  <span className="bw-control-tip">只读复制到剪贴板，不改写页面内容。</span>
                </div>
              </div>
            )}
          </div>
        </aside>
        )}
      </div>
    </div>
  )
}
