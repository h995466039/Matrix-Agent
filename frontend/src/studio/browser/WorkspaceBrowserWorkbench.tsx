import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react'
import {
  ArrowLeft,
  ArrowRight,
  Camera,
  CircleAlert,
  Download,
  Globe,
  Keyboard,
  LoaderCircle,
  Monitor,
  Network,
  Plus,
  Power,
  RefreshCw,
  RotateCw,
  ScanSearch,
  Terminal,
  Trash,
  X,
} from 'lucide-react'
import { studioErrorCode, studioErrorText } from '../apiCore'
import { CfError, CfLoading, CfPill } from '../components/ui'
import { studioEventSource } from '../events'
import { workspaceBrowserApi } from './workspaceBrowserApi'
import {
  buildBrowserActionBody,
  describeActivityEvent,
  describeRuntimeBadge,
  downloadDisplayName,
  downloadStateLabel,
  downloadStateTone,
  filterSnapshotNodes,
  findSnapshotNode,
  flattenSnapshotNodes,
  formatActionOutcome,
  formatActor,
  formatBytes,
  localPreviewOriginOf,
  mapClientPointToViewport,
  normalizeBrowserAddress,
  summarizeDownloads,
  type FlatSnapshotNode,
  type WorkspaceBrowserActionPayload,
  type WorkspaceBrowserActivityEvent,
  type WorkspaceBrowserAnnotation,
  type WorkspaceBrowserConsoleRecord,
  type WorkspaceBrowserDownload,
  type WorkspaceBrowserNetworkRecord,
  type WorkspaceBrowserProfile,
  type WorkspaceBrowserRecord,
  type WorkspaceBrowserRuntimeStatus,
  type WorkspaceBrowserSnapshot,
  type WorkspaceBrowserView,
} from './workspaceBrowserModel'
import './workspaceBrowser.css'

type PanelTab =
  | 'snapshot'
  | 'console'
  | 'network'
  | 'annotations'
  | 'downloads'
  | 'activity'
  | 'runtime'
type StreamState = 'idle' | 'connecting' | 'live' | 'snapshot' | 'paused' | 'error'
type GetWhat = 'text' | 'value' | 'html' | 'url' | 'title'

const PANEL_TABS: Array<{ id: PanelTab; label: string; icon: typeof ScanSearch }> = [
  { id: 'snapshot', label: '快照', icon: ScanSearch },
  { id: 'console', label: '控制台', icon: Terminal },
  { id: 'network', label: '网络', icon: Network },
  { id: 'annotations', label: '标注', icon: Globe },
  { id: 'downloads', label: '下载', icon: Download },
  { id: 'activity', label: '活动', icon: Monitor },
  { id: 'runtime', label: '运行时', icon: Power },
]

const SNAPSHOT_DEPTH_OPTIONS = [6, 10, 12, 15, 20]
const SNAPSHOT_MAX_NODE_OPTIONS = [200, 500, 800, 1000]
const MAX_BROWSER_TABS = 20
const MAX_ERROR_LOG = 20

function clampNumber(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function shortTime(timestamp: string): string {
  if (!timestamp) return '—'
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleTimeString('zh-CN', { hour12: false })
}

function tabLabel(title: string, url: string): string {
  if (title.trim()) return title.trim()
  if (!url || url === 'about:blank') return '新标签页'
  return url
}

function profileScopeLabel(scope: string): string {
  if (scope === 'project') return '项目'
  if (scope === 'workspace') return '工作区'
  if (scope === 'conversation' || scope === 'session') return '当前会话'
  return scope
}

function networkStatusLabel(record: WorkspaceBrowserNetworkRecord): string {
  if (record.status !== null) return String(record.status)
  if (record.failed) return '失败'
  return '进行中'
}

function networkStatusClass(record: WorkspaceBrowserNetworkRecord): string {
  if (record.failed || (record.status !== null && record.status >= 400)) return 'is-error'
  if (record.status !== null) return 'is-ok'
  return 'is-pending'
}

function streamStateLabel(state: StreamState): string {
  switch (state) {
    case 'live':
      return '实时画面'
    case 'snapshot':
      return '截图回退'
    case 'connecting':
      return '连接画面…'
    case 'paused':
      return '已暂停'
    case 'error':
      return '画面错误'
    default:
      return '空闲'
  }
}

function browserStateMeta(view: WorkspaceBrowserView): { className: string; label: string } {
  if (view.state === 'closed') return { className: 'is-closed', label: '已关闭' }
  if (view.error) return { className: 'is-error', label: '页面错误' }
  if (view.loading) return { className: 'is-loading', label: '加载中' }
  return { className: 'is-open', label: '打开中' }
}

export interface WorkspaceBrowserWorkbenchProps {
  browserId: string
  workspaceId?: string | null
  onClosed?: () => void
  onTitleChange?: (title: string) => void
}

/**
 * Workspace-scoped embedded browser workbench (SPEC §7.5). Talks only to the
 * `/studio/browsers/:bid` APIs so it works for browsers without a
 * conversationId and stays shared with Agent sessions in the same workspace.
 */
export default function WorkspaceBrowserWorkbench({
  browserId,
  workspaceId,
  onClosed,
  onTitleChange,
}: WorkspaceBrowserWorkbenchProps) {
  const [reloadSeq, setReloadSeq] = useState(0)
  const [session, setSession] = useState<WorkspaceBrowserView | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [topError, setTopError] = useState<string | null>(null)
  const [errorLog, setErrorLog] = useState<Array<{ id: number; at: string; text: string }>>([])
  const [notice, setNotice] = useState<string | null>(null)
  const [address, setAddress] = useState('')
  const [previewApproved, setPreviewApproved] = useState(false)
  const [panelTab, setPanelTab] = useState<PanelTab>('snapshot')
  const [confirmClose, setConfirmClose] = useState(false)
  const [keepProfileOnClose, setKeepProfileOnClose] = useState(true)
  const [closeError, setCloseError] = useState<string | null>(null)

  const [frameUrl, setFrameUrl] = useState<string | null>(null)
  const [frameLoading, setFrameLoading] = useState(false)
  const [streamState, setStreamState] = useState<StreamState>('idle')
  const [liveError, setLiveError] = useState<string | null>(null)
  const [frameSeq, setFrameSeq] = useState(0)

  const [snapshot, setSnapshot] = useState<WorkspaceBrowserSnapshot | null>(null)
  const [snapshotLoading, setSnapshotLoading] = useState(false)
  const [snapshotError, setSnapshotError] = useState<string | null>(null)
  const [snapshotDepth, setSnapshotDepth] = useState(12)
  const [snapshotMaxNodes, setSnapshotMaxNodes] = useState(500)
  const [nodeQuery, setNodeQuery] = useState('')
  const [selectedRef, setSelectedRef] = useState<string | null>(null)
  const [fillValue, setFillValue] = useState('')
  const [getWhat, setGetWhat] = useState<GetWhat>('text')
  const [evalExpression, setEvalExpression] = useState('document.title')
  const [lastResult, setLastResult] = useState<string | null>(null)
  const [typeText, setTypeText] = useState('')
  const [keyValue, setKeyValue] = useState('Enter')

  const [records, setRecords] = useState<WorkspaceBrowserRecord[]>([])
  const [droppedRecords, setDroppedRecords] = useState(0)
  const [recordsError, setRecordsError] = useState<string | null>(null)

  const [annotations, setAnnotations] = useState<WorkspaceBrowserAnnotation[]>([])
  const [annotationsError, setAnnotationsError] = useState<string | null>(null)
  const [annotationBody, setAnnotationBody] = useState('')
  const [annotationIncludeRef, setAnnotationIncludeRef] = useState(true)
  const [annotationSaving, setAnnotationSaving] = useState(false)
  const [annotationBusyId, setAnnotationBusyId] = useState<string | null>(null)

  const [activity, setActivity] = useState<WorkspaceBrowserActivityEvent[]>([])
  const [activityError, setActivityError] = useState<string | null>(null)

  const [downloads, setDownloads] = useState<WorkspaceBrowserDownload[]>([])
  const [downloadsError, setDownloadsError] = useState<string | null>(null)
  const [downloadsLoading, setDownloadsLoading] = useState(false)

  const [runtime, setRuntime] = useState<WorkspaceBrowserRuntimeStatus | null>(null)
  const [runtimeLoading, setRuntimeLoading] = useState(false)
  const [runtimeError, setRuntimeError] = useState<string | null>(null)

  const [profiles, setProfiles] = useState<WorkspaceBrowserProfile[]>([])
  const [profilesLoading, setProfilesLoading] = useState(false)
  const [profilesError, setProfilesError] = useState<string | null>(null)
  const [profileName, setProfileName] = useState('')
  const [profileScopeChoice, setProfileScopeChoice] = useState<'workspace' | 'project'>('workspace')
  const [profileCreateBusy, setProfileCreateBusy] = useState(false)
  const [profileBusyId, setProfileBusyId] = useState<string | null>(null)
  const [profileConfirmDeleteId, setProfileConfirmDeleteId] = useState<string | null>(null)
  const [confirmClearProfile, setConfirmClearProfile] = useState(false)
  const [profileClearBusy, setProfileClearBusy] = useState(false)

  const mountedRef = useRef(true)
  const sessionRef = useRef<WorkspaceBrowserView | null>(null)
  const busyRef = useRef(false)
  const addressFocusedRef = useRef(false)
  const recordsSeqRef = useRef(0)
  const recordsLoadingRef = useRef(false)
  const liveSeqRef = useRef(0)
  const liveEtagRef = useRef<string | null>(null)
  const liveKickRef = useRef<(() => void) | null>(null)
  const liveResetKeyRef = useRef<string | null>(null)
  const frameUrlsRef = useRef<Set<string>>(new Set())
  const frameUrlRef = useRef<string | null>(null)
  const framePruneTimerRef = useRef<number | null>(null)
  const shotAbortRef = useRef<AbortController | null>(null)
  const shotTokenRef = useRef(0)
  const streamStateRef = useRef<StreamState>('idle')
  const pollBusyRef = useRef(false)
  const snapshotRef = useRef<WorkspaceBrowserSnapshot | null>(null)
  const snapshotSeqRef = useRef(0)
  const errorSeqRef = useRef(0)
  const frameImgRef = useRef<HTMLImageElement | null>(null)
  const closeButtonRef = useRef<HTMLButtonElement | null>(null)
  const closeConfirmRef = useRef<HTMLDivElement | null>(null)
  const closeRetryRef = useRef<HTMLButtonElement | null>(null)
  const confirmCloseRef = useRef(false)
  const clickTimerRef = useRef<number | null>(null)
  const wheelTimerRef = useRef<number | null>(null)
  const wheelAccumRef = useRef({ dx: 0, dy: 0, x: 0, y: 0, has: false })

  const loadRecordsRef = useRef<(reset?: boolean) => Promise<void>>(async () => {})
  const loadSnapshotRef = useRef<(quiet?: boolean) => Promise<void>>(async () => {})
  const loadAnnotationsRef = useRef<() => Promise<void>>(async () => {})
  const loadActivityRef = useRef<() => Promise<void>>(async () => {})
  const loadDownloadsRef = useRef<(quiet?: boolean) => Promise<void>>(async () => {})
  const loadRuntimeRef = useRef<(probe?: boolean) => Promise<void>>(async () => {})

  const open = session?.state === 'open'
  const activeTabId = session?.activeTabId ?? null
  const activeTab = useMemo(
    () => session?.tabs.find((tab) => tab.tabId === activeTabId) ?? null,
    [session, activeTabId],
  )
  const effectiveWorkspaceId = workspaceId ?? session?.workspaceId ?? null
  const previewCandidateOrigin = useMemo(() => localPreviewOriginOf(address), [address])
  const runtimeBadge = useMemo(() => describeRuntimeBadge(runtime, session), [runtime, session])
  const flatSnapshot = useMemo(() => (snapshot ? flattenSnapshotNodes(snapshot.nodes) : []), [snapshot])
  const filteredNodes = useMemo(
    () => (snapshot ? filterSnapshotNodes(snapshot.nodes, nodeQuery) : []),
    [snapshot, nodeQuery],
  )
  const consoleRecords = useMemo(
    () => records.filter((record): record is WorkspaceBrowserConsoleRecord => record.kind === 'console'),
    [records],
  )
  const networkRecords = useMemo(
    () => records.filter((record): record is WorkspaceBrowserNetworkRecord => record.kind === 'network'),
    [records],
  )
  const orderedActivity = useMemo(() => activity.toReversed(), [activity])
  const downloadSummary = useMemo(() => summarizeDownloads(downloads), [downloads])
  const hasActiveDownloads = downloadSummary.active > 0
  const currentProfile = useMemo(() => {
    if (!session) return null
    const named = session.profileId
      ? profiles.find((profile) => profile.id === session.profileId) ?? null
      : null
    const label = named
      ? `${named.name} · ${profileScopeLabel(named.scope)}`
      : session.profileId
        ? `命名 Profile ${session.profileId}`
        : session.profile.persistent
          ? `持久 Profile（${profileScopeLabel(session.profile.scope)}）`
          : '临时 Profile（关闭即清理）'
    return { named, label }
  }, [session, profiles])

  const busy = busyAction !== null
  const actionBlocked = !open || busy

  const reportError = useCallback((caught: unknown, prefix?: string): string => {
    const text = studioErrorText(caught)
    const full = prefix ? `${prefix}：${text}` : text
    if (mountedRef.current) {
      setTopError(full)
      errorSeqRef.current += 1
      const entry = { id: errorSeqRef.current, at: new Date().toISOString(), text: full }
      setErrorLog((previous) => [entry, ...previous].slice(0, MAX_ERROR_LOG))
    }
    return full
  }, [])

  const applyView = useCallback((view: WorkspaceBrowserView) => {
    sessionRef.current = view
    if (!mountedRef.current) return
    setSession(view)
    if (!addressFocusedRef.current) setAddress(view.url || 'about:blank')
    // Once the close confirmation is open, its retention choice belongs to
    // this pending close. Background polling must not overwrite it.
    if (view.profile.persistent && !confirmCloseRef.current) {
      setKeepProfileOnClose(view.profile.keepOnClose)
    }
  }, [])

  useEffect(() => {
    if (!confirmClose) return
    const target =
      closeConfirmRef.current?.querySelector<HTMLElement>(
        'input[type="checkbox"], button:not(:disabled)',
      ) ?? null
    if (target && !closeError) target.focus({ preventScroll: true })
  }, [confirmClose, closeError])

  useEffect(() => {
    if (closeError) closeRetryRef.current?.focus({ preventScroll: true })
  }, [closeError])

  const updateStreamState = useCallback((next: StreamState) => {
    streamStateRef.current = next
    if (mountedRef.current) setStreamState(next)
  }, [])

  const releaseFrames = useCallback((clearState = true) => {
    if (framePruneTimerRef.current !== null) {
      window.clearTimeout(framePruneTimerRef.current)
      framePruneTimerRef.current = null
    }
    for (const url of frameUrlsRef.current) URL.revokeObjectURL(url)
    frameUrlsRef.current.clear()
    frameUrlRef.current = null
    if (clearState && mountedRef.current) setFrameUrl(null)
  }, [])

  const replaceFrame = useCallback(
    (blob: Blob) => {
      const next = URL.createObjectURL(blob)
      frameUrlsRef.current.add(next)
      const previous = frameUrlRef.current
      frameUrlRef.current = next
      if (mountedRef.current) setFrameUrl(next)
      if (previous && previous !== next) {
        if (framePruneTimerRef.current !== null) window.clearTimeout(framePruneTimerRef.current)
        framePruneTimerRef.current = window.setTimeout(() => {
          framePruneTimerRef.current = null
          const current = frameUrlRef.current
          for (const url of frameUrlsRef.current) {
            if (url === current) continue
            frameUrlsRef.current.delete(url)
            URL.revokeObjectURL(url)
          }
        }, 1200)
      }
      if (frameUrlsRef.current.size > 8) {
        for (const url of frameUrlsRef.current) {
          if (url === next) continue
          frameUrlsRef.current.delete(url)
          URL.revokeObjectURL(url)
        }
      }
    },
    [],
  )

  // ----- loaders ------------------------------------------------------------

  const loadRuntime = useCallback(async (probe = false) => {
    if (mountedRef.current) {
      setRuntimeLoading(true)
      setRuntimeError(null)
    }
    try {
      const status = probe ? await workspaceBrowserApi.probeRuntime() : await workspaceBrowserApi.getRuntimeStatus()
      if (!mountedRef.current) return
      setRuntime(status)
    } catch (caught) {
      if (mountedRef.current) setRuntimeError(studioErrorText(caught))
    } finally {
      if (mountedRef.current) setRuntimeLoading(false)
    }
  }, [])
  loadRuntimeRef.current = loadRuntime

  const loadProfiles = useCallback(
    async (wsId: string, projectId: string | null, quiet = false) => {
      if (!mountedRef.current) return
      if (!quiet) setProfilesLoading(true)
      try {
        const items = await workspaceBrowserApi.listProfiles({
          workspaceId: wsId,
          ...(projectId ? { projectId } : {}),
        })
        if (!mountedRef.current) return
        setProfiles(items)
        setProfilesError(null)
      } catch (caught) {
        if (mountedRef.current) setProfilesError(studioErrorText(caught))
      } finally {
        if (mountedRef.current) setProfilesLoading(false)
      }
    },
    [],
  )

  const loadRecords = useCallback(
    async (reset = false) => {
      const current = sessionRef.current
      if (!current || current.state !== 'open') return
      if (!reset && recordsLoadingRef.current) return
      if (reset) {
        recordsSeqRef.current = 0
        if (mountedRef.current) {
          setRecords([])
          setDroppedRecords(0)
        }
      }
      recordsLoadingRef.current = true
      try {
        const data = await workspaceBrowserApi.records(browserId, {
          after: reset ? 0 : recordsSeqRef.current,
          kind: 'all',
          limit: 200,
        })
        if (!mountedRef.current || sessionRef.current?.browserId !== browserId) return
        const next = data.records
        const maxSeq = next.reduce((max, record) => Math.max(max, record.seq), recordsSeqRef.current)
        recordsSeqRef.current = Math.max(recordsSeqRef.current, data.nextAfter, maxSeq)
        if (reset) {
          setRecords(next.toSorted((left, right) => left.seq - right.seq))
        } else if (next.length > 0) {
          setRecords((previous) => {
            const merged = new Map<number, WorkspaceBrowserRecord>()
            for (const record of previous) merged.set(record.seq, record)
            for (const record of next) merged.set(record.seq, record)
            return [...merged.values()].toSorted((left, right) => left.seq - right.seq).slice(-500)
          })
        }
        setDroppedRecords(data.dropped)
        setRecordsError(null)
      } catch (caught) {
        if (mountedRef.current) setRecordsError(studioErrorText(caught))
      } finally {
        recordsLoadingRef.current = false
      }
    },
    [browserId],
  )
  loadRecordsRef.current = loadRecords

  const loadSnapshot = useCallback(
    async (quiet = false) => {
      const current = sessionRef.current
      if (!current || current.state !== 'open') return
      const seq = ++snapshotSeqRef.current
      if (!quiet && mountedRef.current) setSnapshotLoading(true)
      if (!quiet && mountedRef.current) setSnapshotError(null)
      try {
        const result = await workspaceBrowserApi.snapshot(browserId, {
          ...(current.activeTabId ? { tabId: current.activeTabId } : {}),
          depth: snapshotDepth,
          maxNodes: snapshotMaxNodes,
        })
        if (!mountedRef.current || seq !== snapshotSeqRef.current) return
        snapshotRef.current = result
        setSnapshot(result)
        setSnapshotError(null)
        setSelectedRef((previous) => {
          if (!previous) return null
          return findSnapshotNode(result.nodes, previous) ? previous : null
        })
      } catch (caught) {
        if (!mountedRef.current || seq !== snapshotSeqRef.current) return
        setSnapshotError(studioErrorText(caught))
      } finally {
        if (mountedRef.current && seq === snapshotSeqRef.current) setSnapshotLoading(false)
      }
    },
    [browserId, snapshotDepth, snapshotMaxNodes],
  )
  loadSnapshotRef.current = loadSnapshot

  const loadAnnotations = useCallback(async () => {
    const current = sessionRef.current
    if (!current || current.state !== 'open' || !current.activeTabId) {
      if (mountedRef.current) setAnnotations([])
      return
    }
    const tabId = current.activeTabId
    try {
      const items = await workspaceBrowserApi.listAnnotations(browserId, tabId)
      if (!mountedRef.current || sessionRef.current?.activeTabId !== tabId) return
      setAnnotations(items)
      setAnnotationsError(null)
    } catch (caught) {
      if (mountedRef.current) setAnnotationsError(studioErrorText(caught))
    }
  }, [browserId])
  loadAnnotationsRef.current = loadAnnotations

  const loadActivity = useCallback(async () => {
    try {
      const items = await workspaceBrowserApi.activity(browserId, { limit: 25 })
      if (!mountedRef.current) return
      setActivity(items)
      setActivityError(null)
    } catch (caught) {
      if (mountedRef.current) setActivityError(studioErrorText(caught))
    }
  }, [browserId])
  loadActivityRef.current = loadActivity

  const loadDownloads = useCallback(
    async (quiet = false) => {
      if (!quiet && mountedRef.current) {
        setDownloadsLoading(true)
        setDownloadsError(null)
      }
      try {
        const items = await workspaceBrowserApi.listDownloads(browserId)
        if (!mountedRef.current) return
        setDownloads(items)
        setDownloadsError(null)
      } catch (caught) {
        if (mountedRef.current) setDownloadsError(studioErrorText(caught))
      } finally {
        if (!quiet && mountedRef.current) setDownloadsLoading(false)
      }
    },
    [browserId],
  )
  loadDownloadsRef.current = loadDownloads

  const loadScreenshot = useCallback(
    async (manual = false) => {
      const current = sessionRef.current
      if (!current || current.state !== 'open') return
      shotAbortRef.current?.abort()
      const controller = new AbortController()
      shotAbortRef.current = controller
      const token = ++shotTokenRef.current
      const liveSeqAtStart = liveSeqRef.current
      if (mountedRef.current) setFrameLoading(true)
      try {
        const shot = await workspaceBrowserApi.screenshot(browserId, controller.signal)
        if (!mountedRef.current || token !== shotTokenRef.current) return
        const latest = sessionRef.current
        if (!latest || latest.browserId !== browserId || latest.state !== 'open') return
        if (!manual && liveSeqRef.current > liveSeqAtStart) return
        if (shot.blob.size > 0) {
          replaceFrame(shot.blob)
          if (
            streamStateRef.current === 'connecting' ||
            streamStateRef.current === 'idle' ||
            streamStateRef.current === 'error'
          ) {
            updateStreamState('snapshot')
          }
          if (streamStateRef.current === 'error') setLiveError(null)
        }
      } catch (caught) {
        if (caught instanceof DOMException && caught.name === 'AbortError') return
        if (!mountedRef.current || token !== shotTokenRef.current) return
        if (manual) {
          reportError(caught, '截图失败')
        } else {
          setLiveError(studioErrorText(caught))
        }
      } finally {
        if (mountedRef.current && token === shotTokenRef.current) setFrameLoading(false)
      }
    },
    [browserId, replaceFrame, reportError, updateStreamState],
  )

  const refreshFrame = useCallback(() => {
    const current = sessionRef.current
    if (!current || current.state !== 'open') return
    if (liveKickRef.current) liveKickRef.current()
    void loadScreenshot(true)
  }, [loadScreenshot])

  const refreshSession = useCallback(async (): Promise<WorkspaceBrowserView | null> => {
    try {
      const view = await workspaceBrowserApi.get(browserId)
      if (!mountedRef.current) return null
      applyView(view)
      return view
    } catch {
      return null
    }
  }, [browserId, applyView])

  const pollOnce = useCallback(async () => {
    const current = sessionRef.current
    if (!current || current.state !== 'open' || pollBusyRef.current) return
    pollBusyRef.current = true
    try {
      const view = await workspaceBrowserApi.get(browserId)
      if (!mountedRef.current || sessionRef.current?.browserId !== browserId) return
      const previous = sessionRef.current
      applyView(view)
      if (view.state !== 'open') {
        setConfirmClose(false)
        return
      }
      const activeChanged = view.activeTabId !== previous?.activeTabId
      const revisionChanged = view.pageRevision !== previous?.pageRevision
      const annotationsChanged =
        activeChanged || view.annotationsCount !== previous?.annotationsCount
      if (activeChanged) {
        setSelectedRef(null)
        snapshotRef.current = null
        setSnapshot(null)
        setAnnotations([])
        setLastResult(null)
        liveKickRef.current?.()
        void loadSnapshotRef.current(true)
        void loadAnnotationsRef.current()
      } else {
        if (annotationsChanged) void loadAnnotationsRef.current()
        if (revisionChanged && snapshotRef.current) void loadSnapshotRef.current(true)
        if (
          revisionChanged ||
          view.url !== previous?.url ||
          view.title !== previous?.title ||
          view.lastActor !== previous?.lastActor ||
          view.loading !== previous?.loading
        ) {
          liveKickRef.current?.()
        }
      }
    } catch (caught) {
      if (studioErrorCode(caught) === 'RESOURCE_NOT_FOUND') {
        if (mountedRef.current) {
          sessionRef.current = null
          setSession(null)
          setLoading(false)
          setLoadError(studioErrorText(caught))
        }
      }
    } finally {
      pollBusyRef.current = false
    }
  }, [browserId, applyView])

  const runAction = useCallback(
    async (label: string, payload: WorkspaceBrowserActionPayload): Promise<boolean> => {
      const current = sessionRef.current
      if (!current || current.state !== 'open' || busyRef.current) return false
      busyRef.current = true
      if (mountedRef.current) {
        setBusyAction(label)
        setTopError(null)
        setNotice(null)
      }
      try {
        const snapshotRevision = payload.elementRef ? snapshotRef.current?.snapshotRevision ?? null : null
        const body = buildBrowserActionBody(payload, {
          pageRevision: current.pageRevision,
          snapshotRevision,
        })
        const outcome = await workspaceBrowserApi.action(browserId, body)
        if (!mountedRef.current || sessionRef.current?.browserId !== browserId) return true
        const previous = sessionRef.current
        applyView(outcome.browser)
        const activeChanged = previous?.activeTabId !== outcome.browser.activeTabId
        if (outcome.snapshot) {
          snapshotRef.current = outcome.snapshot
          setSnapshot(outcome.snapshot)
          setSnapshotError(null)
          setSelectedRef((prev) =>
            prev && findSnapshotNode(outcome.snapshot!.nodes, prev) ? prev : null,
          )
        }
        if (outcome.result !== undefined) {
          setLastResult(formatActionOutcome(payload.action, outcome.result))
        }
        if (activeChanged) {
          setSelectedRef(null)
          setAnnotations([])
          void loadAnnotationsRef.current()
          if (!outcome.snapshot) {
            snapshotRef.current = null
            setSnapshot(null)
            void loadSnapshotRef.current(true)
          }
        } else if (!outcome.snapshot) {
          void loadSnapshotRef.current(true)
        }
        if (
          payload.action === 'navigate' ||
          payload.action === 'back' ||
          payload.action === 'forward' ||
          payload.action === 'reload' ||
          payload.action === 'newTab' ||
          payload.action === 'switchTab' ||
          payload.action === 'closeTab'
        ) {
          addressFocusedRef.current = false
          setAddress(outcome.browser.url || 'about:blank')
        }
        liveKickRef.current?.()
        if (streamStateRef.current === 'error') void loadScreenshot(false)
        void loadRecordsRef.current()
        void loadActivityRef.current()
        void loadDownloadsRef.current(true)
        return true
      } catch (caught) {
        if (!mountedRef.current) return false
        reportError(caught, `${label}失败`)
        const code = studioErrorCode(caught)
        if (code === 'VERSION_CONFLICT') {
          const view = await refreshSession()
          if (view?.state === 'open') {
            liveKickRef.current?.()
            void loadSnapshotRef.current(true)
          }
        } else if (code === 'ELEMENT_REF_STALE') {
          await refreshSession()
          void loadSnapshotRef.current(true)
        } else if (code === 'INVALID_STATE_TRANSITION') {
          await refreshSession()
        }
        return false
      } finally {
        busyRef.current = false
        if (mountedRef.current) setBusyAction(null)
      }
    },
    [browserId, applyView, loadScreenshot, refreshSession, reportError],
  )

  // ----- initial load + initial runtime/profile requests --------------------

  useEffect(() => {
    mountedRef.current = true
    let cancelled = false
    setLoading(true)
    setLoadError(null)
    setTopError(null)
    setErrorLog([])
    setNotice(null)
    setSession(null)
    sessionRef.current = null
    setSnapshot(null)
    snapshotRef.current = null
    setSelectedRef(null)
    setSnapshotError(null)
    setLastResult(null)
    setRecords([])
    setDroppedRecords(0)
    setRecordsError(null)
    recordsSeqRef.current = 0
    setAnnotations([])
    setAnnotationsError(null)
    setActivity([])
    setActivityError(null)
    setDownloads([])
    setDownloadsError(null)
    setDownloadsLoading(false)
    setConfirmClose(false)
    setConfirmClearProfile(false)
    setProfileConfirmDeleteId(null)
    resetLiveRefsAndFrames()
    void loadRuntimeRef.current(false)

    const load = async () => {
      try {
        const view = await workspaceBrowserApi.get(browserId)
        if (cancelled || !mountedRef.current) return
        applyView(view)
        setLoading(false)
        void loadDownloadsRef.current(false)
        if (view.state === 'open') {
          updateStreamState('connecting')
          void loadSnapshotRef.current(true)
          void loadAnnotationsRef.current()
          void loadRecordsRef.current(true)
          void loadActivityRef.current()
        }
      } catch (caught) {
        if (cancelled || !mountedRef.current) return
        setLoading(false)
        setLoadError(studioErrorText(caught))
      }
    }
    void load()

    return () => {
      cancelled = true
    }
    // resetLiveRefsAndFrames is stable (refs + state setters); loaders are read via refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [browserId, reloadSeq, applyView, updateStreamState])

  function resetLiveRefsAndFrames(): void {
    liveSeqRef.current = 0
    liveEtagRef.current = null
    liveResetKeyRef.current = null
    shotTokenRef.current += 1
    shotAbortRef.current?.abort()
    releaseFrames()
    if (mountedRef.current) {
      setFrameSeq(0)
      setLiveError(null)
      setFrameLoading(false)
    }
    updateStreamState('idle')
  }

  // Profiles follow the workspace/project of the loaded browser.
  useEffect(() => {
    if (!effectiveWorkspaceId) {
      setProfiles([])
      return
    }
    void loadProfiles(effectiveWorkspaceId, session?.projectId ?? null)
  }, [effectiveWorkspaceId, session?.projectId, loadProfiles])

  useEffect(() => {
    if (onTitleChange && session?.title) onTitleChange(session.title)
  }, [session?.title, onTitleChange])

  // Snapshot depth / maxNodes changes reload quietly when a snapshot exists.
  useEffect(() => {
    if (sessionRef.current?.state === 'open' && snapshotRef.current) {
      void loadSnapshotRef.current(true)
    }
  }, [snapshotDepth, snapshotMaxNodes])

  // Annotations follow the active tab.
  useEffect(() => {
    if (open && activeTabId) void loadAnnotationsRef.current()
  }, [open, activeTabId])

  // ----- unmount cleanup ----------------------------------------------------

  useEffect(() => {
    return () => {
      mountedRef.current = false
      shotTokenRef.current += 1
      shotAbortRef.current?.abort()
      if (framePruneTimerRef.current !== null) window.clearTimeout(framePruneTimerRef.current)
      if (clickTimerRef.current !== null) window.clearTimeout(clickTimerRef.current)
      if (wheelTimerRef.current !== null) window.clearTimeout(wheelTimerRef.current)
      for (const url of frameUrlsRef.current) URL.revokeObjectURL(url)
      frameUrlsRef.current.clear()
      frameUrlRef.current = null
    }
  }, [])

  // Release frames/stream state whenever the browser is not open.
  useEffect(() => {
    if (open) return
    shotTokenRef.current += 1
    shotAbortRef.current?.abort()
    releaseFrames()
    liveSeqRef.current = 0
    liveEtagRef.current = null
    liveResetKeyRef.current = null
    updateStreamState('idle')
    setFrameLoading(false)
    setSnapshot(null)
    snapshotRef.current = null
    setSelectedRef(null)
    setAnnotations([])
  }, [open, releaseFrames, updateStreamState])

  // ----- adaptive live frame polling + screenshot fallback ------------------

  useEffect(() => {
    if (!open || !activeTabId) {
      liveKickRef.current = null
      return
    }
    const key = `${browserId}:${activeTabId}`
    if (liveResetKeyRef.current !== key) {
      liveResetKeyRef.current = key
      liveSeqRef.current = 0
      liveEtagRef.current = null
      if (mountedRef.current) {
        setFrameSeq(0)
        setLiveError(null)
      }
      releaseFrames()
      updateStreamState('connecting')
    }

    let cancelled = false
    let timer: number | null = null
    let controller: AbortController | null = null
    let requestInFlight = false
    let failures = 0
    let emptyResponses = 0
    let epoch = 0

    const stillCurrent = (): boolean => {
      const latest = sessionRef.current
      return (
        !cancelled &&
        mountedRef.current &&
        latest?.browserId === browserId &&
        latest.state === 'open' &&
        latest.activeTabId === activeTabId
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
      let nextDelay = 100
      try {
        const result = await workspaceBrowserApi.live(browserId, {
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
            replaceFrame(result.blob)
          }
          updateStreamState('live')
          if (mountedRef.current) setLiveError(null)
          nextDelay = 90
        } else if (result.kind === 'unchanged') {
          if (result.sequence !== null && result.sequence > 0) {
            liveSeqRef.current = Math.max(liveSeqRef.current, result.sequence)
            if (result.etag) liveEtagRef.current = result.etag
          }
          if (liveSeqRef.current > 0 && frameUrlRef.current) {
            emptyResponses = 0
            updateStreamState('live')
            if (mountedRef.current) setLiveError(null)
          } else {
            emptyResponses += 1
            if (emptyResponses >= 3) void loadScreenshot(false)
          }
          nextDelay = 100
        } else {
          emptyResponses += 1
          if (emptyResponses >= 3 && (!frameUrlRef.current || emptyResponses % 8 === 0)) {
            void loadScreenshot(false)
          }
          nextDelay = 140
        }
      } catch (caught) {
        if (caught instanceof DOMException && caught.name === 'AbortError') return
        if (cancelled || tickEpoch !== epoch) return
        failures += 1
        updateStreamState('error')
        if (mountedRef.current) setLiveError(studioErrorText(caught))
        if (!frameUrlRef.current) void loadScreenshot(false)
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
      failures = 0
      if (streamStateRef.current === 'paused') {
        updateStreamState(liveSeqRef.current > 0 ? 'live' : 'connecting')
      }
      schedule(0)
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
  }, [open, browserId, activeTabId, loadScreenshot, replaceFrame, releaseFrames, updateStreamState])

  // ----- metadata/records polling + SSE hints -------------------------------

  useEffect(() => {
    if (!open) return
    const tick = () => {
      if (document.visibilityState !== 'visible') return
      void pollOnce()
      void loadRecordsRef.current()
    }
    const timer = window.setInterval(tick, 1000)
    document.addEventListener('visibilitychange', tick)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', tick)
    }
  }, [open, browserId, pollOnce])

  useEffect(() => {
    if (!open) return
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void loadActivityRef.current()
    }, 5000)
    return () => window.clearInterval(timer)
  }, [open, browserId])

  // Downloads: refresh when the panel opens, poll while pending/approved or while visible.
  useEffect(() => {
    if (panelTab === 'downloads') void loadDownloadsRef.current(true)
  }, [panelTab, browserId])

  useEffect(() => {
    if (!open) return
    if (panelTab !== 'downloads' && !hasActiveDownloads) return
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void loadDownloadsRef.current(true)
    }, panelTab === 'downloads' ? 1500 : 2000)
    return () => window.clearInterval(timer)
  }, [panelTab, hasActiveDownloads, open, browserId])

  useEffect(() => {
    if (!open) return
    let throttle: number | null = null
    const schedule = () => {
      if (throttle !== null) return
      throttle = window.setTimeout(() => {
        throttle = null
        void pollOnce()
        void loadActivityRef.current()
        void loadDownloadsRef.current(true)
      }, 220)
    }
    const unsubscribe = studioEventSource.subscribe(
      (frame) => {
        if (frame.browserId && frame.browserId !== browserId) return
        schedule()
      },
      {
        browserId,
        types: [
          'studio.browser.session',
          'studio.browser.tab',
          'studio.browser.annotation',
          'studio.browser.download',
        ],
        onOpen: (reconnected) => {
          if (reconnected) schedule()
        },
        onResync: () => schedule(),
      },
    )
    return () => {
      unsubscribe()
      if (throttle !== null) window.clearTimeout(throttle)
    }
  }, [open, browserId, pollOnce])

  // ----- frame mouse / wheel forwarding -------------------------------------

  useEffect(() => {
    const image = frameImgRef.current
    if (!image || !frameUrl) return
    const onWheel = (event: WheelEvent) => {
      const current = sessionRef.current
      if (!current || current.state !== 'open' || busyRef.current) return
      event.preventDefault()
      const rect = image.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return
      const point = mapClientPointToViewport(event.clientX, event.clientY, rect, current.viewport)
      if (!point) return
      const scaleX = current.viewport.width / rect.width
      const scaleY = current.viewport.height / rect.height
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rect.height : 1
      const acc = wheelAccumRef.current
      acc.dx += event.deltaX * unit * scaleX
      acc.dy += event.deltaY * unit * scaleY
      acc.x = point.x
      acc.y = point.y
      acc.has = true
      if (wheelTimerRef.current !== null) window.clearTimeout(wheelTimerRef.current)
      wheelTimerRef.current = window.setTimeout(() => {
        wheelTimerRef.current = null
        const pending = wheelAccumRef.current
        wheelAccumRef.current = { dx: 0, dy: 0, x: 0, y: 0, has: false }
        if (!pending.has || !mountedRef.current) return
        const latest = sessionRef.current
        if (!latest || latest.state !== 'open') return
        const deltaX = Math.round(clampNumber(pending.dx, -100_000, 100_000) * 100) / 100
        const deltaY = Math.round(clampNumber(pending.dy, -100_000, 100_000) * 100) / 100
        if (deltaX === 0 && deltaY === 0) return
        void runAction('滚动', { action: 'scroll', x: pending.x, y: pending.y, deltaX, deltaY })
      }, 150)
    }
    image.addEventListener('wheel', onWheel, { passive: false })
    return () => image.removeEventListener('wheel', onWheel)
  }, [frameUrl, runAction])

  const framePointFromEvent = (
    event: ReactMouseEvent<HTMLImageElement>,
  ): { x: number; y: number } | null => {
    const current = sessionRef.current
    if (!current) return null
    return mapClientPointToViewport(
      event.clientX,
      event.clientY,
      event.currentTarget.getBoundingClientRect(),
      current.viewport,
    )
  }

  const handleFrameClick = (event: ReactMouseEvent<HTMLImageElement>) => {
    if (event.button !== 0) return
    const current = sessionRef.current
    if (!current || current.state !== 'open' || busyRef.current) return
    const point = framePointFromEvent(event)
    if (!point) return
    if (clickTimerRef.current !== null) window.clearTimeout(clickTimerRef.current)
    clickTimerRef.current = window.setTimeout(() => {
      clickTimerRef.current = null
      if (!mountedRef.current) return
      void runAction('点击', { action: 'click', x: point.x, y: point.y })
    }, 220)
  }

  const handleFrameDoubleClick = (event: ReactMouseEvent<HTMLImageElement>) => {
    event.preventDefault()
    if (clickTimerRef.current !== null) {
      window.clearTimeout(clickTimerRef.current)
      clickTimerRef.current = null
    }
    const current = sessionRef.current
    if (!current || current.state !== 'open' || busyRef.current) return
    const point = framePointFromEvent(event)
    if (!point) return
    void runAction('双击', { action: 'dblclick', x: point.x, y: point.y })
  }

  // ----- toolbar handlers ---------------------------------------------------

  const handleNavigate = async (event: FormEvent) => {
    event.preventDefault()
    const current = sessionRef.current
    if (!current || current.state !== 'open' || busyRef.current) return
    const target = normalizeBrowserAddress(address)
    const candidate = localPreviewOriginOf(address)
    const allowLocalPreview = candidate !== null && previewApproved
    const ok = await runAction('导航', {
      action: 'navigate',
      url: target,
      ...(allowLocalPreview ? { allowLocalPreview: true } : {}),
    })
    if (ok) {
      setPreviewApproved(false)
      if (mountedRef.current) {
        addressFocusedRef.current = false
        setAddress(sessionRef.current?.url || target)
      }
    }
  }

  const handleNavigateBack = () => {
    void runAction('后退', { action: 'back' })
  }
  const handleNavigateForward = () => {
    void runAction('前进', { action: 'forward' })
  }
  const handleReloadPage = () => {
    void runAction('刷新页面', { action: 'reload' })
  }
  const handleNewTab = () => {
    void runAction('新建标签', { action: 'newTab' })
  }
  const handleSwitchTab = (tabId: string) => {
    const current = sessionRef.current
    if (!current || current.activeTabId === tabId) return
    void runAction('切换标签', { action: 'switchTab', tabId })
  }
  const handleCloseTab = (tabId: string) => {
    const current = sessionRef.current
    if (!current || current.tabs.length <= 1) return
    void runAction('关闭标签', { action: 'closeTab', tabId })
  }

  const handleCloseBrowser = async () => {
    const current = sessionRef.current
    if (!current || current.state !== 'open' || busyRef.current) return
    busyRef.current = true
    if (mountedRef.current) {
      setBusyAction('关闭浏览器')
      setTopError(null)
      setNotice(null)
      setCloseError(null)
    }
    try {
      const result = await workspaceBrowserApi.close(
        browserId,
        current.profile.persistent ? { keepProfile: keepProfileOnClose } : {},
      )
      if (!mountedRef.current) return
      applyView(result.browser)
      confirmCloseRef.current = false
      setConfirmClose(false)
      setCloseError(null)
      setConfirmClearProfile(false)
      setNotice(
        current.profile.persistent
          ? keepProfileOnClose
            ? '浏览器会话已结束 · Profile 数据已保留'
            : '浏览器会话已结束 · Profile 数据已清除'
          : '浏览器会话已结束 · 临时 Profile 已清理',
      )
      void loadActivityRef.current()
      onClosed?.()
    } catch (caught) {
      const message = reportError(caught, '关闭浏览器失败')
      if (mountedRef.current) setCloseError(message)
    } finally {
      busyRef.current = false
      if (mountedRef.current) setBusyAction(null)
    }
  }

  const openCloseConfirm = () => {
    const current = sessionRef.current
    if (!current || current.state !== 'open' || busyRef.current) return
    confirmCloseRef.current = true
    setKeepProfileOnClose(current.profile.persistent ? current.profile.keepOnClose : true)
    setCloseError(null)
    setTopError(null)
    setConfirmClose(true)
  }

  const cancelCloseConfirm = () => {
    confirmCloseRef.current = false
    setConfirmClose(false)
    setCloseError(null)
    window.requestAnimationFrame(() => closeButtonRef.current?.focus({ preventScroll: true }))
  }

  const handleRefreshAll = () => {
    const current = sessionRef.current
    if (!current || current.state !== 'open') return
    void pollOnce()
    void loadSnapshotRef.current(true)
    void loadAnnotationsRef.current()
    void loadRecordsRef.current()
    void loadActivityRef.current()
    void loadDownloadsRef.current(true)
    refreshFrame()
  }

  // ----- snapshot / element actions -----------------------------------------

  const handleClickSelected = () => {
    if (!selectedRef) return
    void runAction('点击选中元素', { action: 'click', elementRef: selectedRef })
  }

  const handleFillSelected = async () => {
    if (!selectedRef || fillValue.length === 0) return
    const ok = await runAction('填充', { action: 'fill', elementRef: selectedRef, value: fillValue })
    if (ok && mountedRef.current) setFillValue('')
  }

  const handleGet = () => {
    const what = getWhat
    const payload: WorkspaceBrowserActionPayload = { action: 'get', what }
    if (what !== 'url' && what !== 'title') {
      if (!selectedRef) return
      payload.elementRef = selectedRef
    }
    void runAction(`读取 ${what}`, payload)
  }

  const handleIsVisible = () => {
    if (!selectedRef) return
    void runAction('状态查询', { action: 'is', what: 'visible', elementRef: selectedRef })
  }

  const handleEvalSubmit = (event: FormEvent) => {
    event.preventDefault()
    const expression = evalExpression.trim()
    if (!expression) return
    void runAction('执行脚本', { action: 'eval', expression })
  }

  const handleTypeSubmit = async (event: FormEvent) => {
    event.preventDefault()
    if (!typeText || busyRef.current) return
    const payload: WorkspaceBrowserActionPayload = { action: 'type', text: typeText }
    if (selectedRef) payload.elementRef = selectedRef
    const ok = await runAction('输入文本', payload)
    if (ok && mountedRef.current) setTypeText('')
  }

  const handleKeySubmit = (event: FormEvent) => {
    event.preventDefault()
    const key = keyValue.trim()
    if (!key || busyRef.current) return
    void runAction('按键', { action: 'key', key })
  }

  const handleRefreshSnapshot = () => {
    void loadSnapshot(false)
  }

  // ----- annotation handlers ------------------------------------------------

  const handleAddAnnotation = async (event: FormEvent) => {
    event.preventDefault()
    const current = sessionRef.current
    const tabId = current?.activeTabId
    const body = annotationBody.trim()
    if (!current || current.state !== 'open' || !tabId || !body || annotationSaving) return
    setAnnotationSaving(true)
    setAnnotationsError(null)
    try {
      const refToAttach = annotationIncludeRef && selectedRef ? selectedRef : undefined
      await workspaceBrowserApi.createAnnotation(browserId, tabId, {
        body,
        ...(refToAttach ? { selectedRef: refToAttach } : {}),
      })
      if (!mountedRef.current) return
      setAnnotationBody('')
      await loadAnnotationsRef.current()
      await refreshSession()
      void loadActivityRef.current()
    } catch (caught) {
      if (mountedRef.current) {
        setAnnotationsError(reportError(caught, '添加标注失败'))
      }
    } finally {
      if (mountedRef.current) setAnnotationSaving(false)
    }
  }

  const handleDeleteAnnotation = async (annotationId: string) => {
    if (annotationBusyId) return
    setAnnotationBusyId(annotationId)
    setAnnotationsError(null)
    try {
      await workspaceBrowserApi.deleteAnnotation(browserId, annotationId)
      if (!mountedRef.current) return
      await loadAnnotationsRef.current()
      await refreshSession()
      void loadActivityRef.current()
    } catch (caught) {
      if (mountedRef.current) {
        setAnnotationsError(reportError(caught, '删除标注失败'))
      }
    } finally {
      if (mountedRef.current) setAnnotationBusyId(null)
    }
  }

  // ----- profile handlers ---------------------------------------------------

  const handleCreateProfile = async (event: FormEvent) => {
    event.preventDefault()
    const name = profileName.trim()
    if (profileCreateBusy) return
    if (!name) {
      setProfilesError('请输入 Profile 名称。')
      return
    }
    const scopeId =
      profileScopeChoice === 'workspace' ? effectiveWorkspaceId : session?.projectId ?? null
    if (!scopeId) {
      setProfilesError('缺少工作区或项目 ID，无法创建命名 Profile。')
      return
    }
    setProfileCreateBusy(true)
    try {
      await workspaceBrowserApi.createProfile({ name, scope: profileScopeChoice, scopeId })
      if (!mountedRef.current) return
      setProfileName('')
      if (effectiveWorkspaceId) {
        await loadProfiles(effectiveWorkspaceId, session?.projectId ?? null, true)
      }
      setProfilesError(null)
    } catch (caught) {
      if (mountedRef.current) setProfilesError(reportError(caught, '创建 Profile 失败'))
    } finally {
      if (mountedRef.current) setProfileCreateBusy(false)
    }
  }

  const handleCloneProfile = async (profileId: string) => {
    if (profileBusyId) return
    setProfileBusyId(profileId)
    try {
      await workspaceBrowserApi.cloneProfile(profileId)
      if (!mountedRef.current) return
      if (effectiveWorkspaceId) {
        await loadProfiles(effectiveWorkspaceId, session?.projectId ?? null, true)
      }
      setProfilesError(null)
    } catch (caught) {
      if (mountedRef.current) setProfilesError(reportError(caught, '克隆 Profile 失败'))
    } finally {
      if (mountedRef.current) setProfileBusyId(null)
    }
  }

  const handleDeleteProfile = async (profileId: string) => {
    if (profileBusyId) return
    setProfileBusyId(profileId)
    setProfileConfirmDeleteId(null)
    try {
      await workspaceBrowserApi.deleteProfile(profileId)
      if (!mountedRef.current) return
      if (effectiveWorkspaceId) {
        await loadProfiles(effectiveWorkspaceId, session?.projectId ?? null, true)
      }
      setProfilesError(null)
    } catch (caught) {
      if (mountedRef.current) setProfilesError(reportError(caught, '删除 Profile 失败'))
    } finally {
      if (mountedRef.current) setProfileBusyId(null)
    }
  }

  const handleClearProfileData = async () => {
    if (profileClearBusy || busyRef.current) return
    busyRef.current = true
    setProfileClearBusy(true)
    setConfirmClearProfile(false)
    if (mountedRef.current) {
      setBusyAction('清除 Profile 数据')
      setTopError(null)
      setNotice(null)
    }
    try {
      await workspaceBrowserApi.clearProfile(browserId)
      if (!mountedRef.current) return
      setNotice('已清除该浏览器的 Profile 数据（Cookies、localStorage 等）。')
      await refreshSession()
      liveKickRef.current?.()
      void loadActivityRef.current()
    } catch (caught) {
      if (mountedRef.current) reportError(caught, '清除 Profile 数据失败')
    } finally {
      busyRef.current = false
      if (mountedRef.current) {
        setProfileClearBusy(false)
        setBusyAction(null)
      }
    }
  }

  // ----- panel tab keyboard navigation --------------------------------------

  const handlePanelTabKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (
      event.key !== 'ArrowLeft' &&
      event.key !== 'ArrowRight' &&
      event.key !== 'Home' &&
      event.key !== 'End'
    ) {
      return
    }
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
    const currentIndex = PANEL_TABS.findIndex((entry) => entry.id === panelTab)
    if (currentIndex < 0 || buttons.length === 0) return
    event.preventDefault()
    let nextIndex = currentIndex
    if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % PANEL_TABS.length
    else if (event.key === 'ArrowLeft') nextIndex = (currentIndex - 1 + PANEL_TABS.length) % PANEL_TABS.length
    else if (event.key === 'Home') nextIndex = 0
    else nextIndex = PANEL_TABS.length - 1
    setPanelTab(PANEL_TABS[nextIndex]!.id)
    buttons[nextIndex]?.focus()
  }

  // ----- render -------------------------------------------------------------

  if (loading && !session) {
    return (
      <div className="wbw wbw--center" aria-label="工作区浏览器工作台">
        <div className="wbw-center-card" role="status">
          <LoaderCircle size={22} className="wbw-spin" aria-hidden="true" />
          <strong>正在连接工作区浏览器…</strong>
          <span>加载会话、标签页与运行状态。</span>
        </div>
      </div>
    )
  }

  if (!session) {
    return (
      <div className="wbw wbw--center" aria-label="工作区浏览器工作台">
        <div className="wbw-center-card" role="alert">
          <CircleAlert size={22} aria-hidden="true" />
          <strong>无法加载浏览器会话</strong>
          <span>{loadError ?? '浏览器会话不存在或已不可用。'}</span>
          <button type="button" className="wbw-btn" onClick={() => setReloadSeq((value) => value + 1)}>
            <RefreshCw size={13} aria-hidden="true" />
            重试
          </button>
        </div>
      </div>
    )
  }

  const stateMeta = browserStateMeta(session)
  const effectiveTitle = session.title || activeTab?.title || activeTab?.url || '工作区浏览器'
  const tabs = session.tabs
  const activeAnnotationsForRef = selectedRef
  const profileLabel = currentProfile?.label ?? '临时 Profile'
  const agentActor = session.lastActor?.startsWith('agent:') ? formatActor(session.lastActor) : null
  const runtimeUnavailable = runtime !== null && !runtime.available
  const canCreateProfile = Boolean(effectiveWorkspaceId)

  return (
    <div className="wbw" aria-label="工作区浏览器工作台">
      {topError ? (
        <div className="wbw-alert" role="alert">
          <CircleAlert size={15} aria-hidden="true" />
          <span className="wbw-alert-text">{topError}</span>
          <button
            type="button"
            className="wbw-icon-btn"
            onClick={() => setTopError(null)}
            aria-label="关闭错误提示"
            title="关闭"
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      ) : null}
      {notice ? (
        <div className="wbw-notice" role="status">
          <span>{notice}</span>
          <button
            type="button"
            className="wbw-icon-btn"
            onClick={() => setNotice(null)}
            aria-label="关闭提示"
            title="关闭"
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      ) : null}
      {runtimeUnavailable ? (
        <div className="wbw-notice wbw-notice--warn" role="status">
          <span>
            托管 Chromium 运行时不可用：{runtime?.remediation ?? runtime?.reason ?? '请检查运行时配置。'}
          </span>
          <button
            type="button"
            className="wbw-link-btn"
            onClick={() => setPanelTab('runtime')}
          >
            查看运行时
          </button>
        </div>
      ) : null}

      <header className="wbw-header">
        <div className="wbw-head-row">
          <div className="wbw-identity">
            <span className={`wbw-state ${stateMeta.className}`}>{stateMeta.label}</span>
            <div className="wbw-title-block">
              <strong className="wbw-title" title={effectiveTitle}>
                {effectiveTitle}
              </strong>
              <code className="wbw-url" title={session.url}>
                {session.url || 'about:blank'}
              </code>
            </div>
          </div>
          <div className="wbw-head-actions">
            <button
              type="button"
              className={`wbw-runtime wbw-runtime--${runtimeBadge.tone}`}
              onClick={() => setPanelTab('runtime')}
              title={runtimeBadge.detail}
            >
              <Power size={12} aria-hidden="true" />
              <span>{runtimeBadge.label}</span>
            </button>
            <button
              type="button"
              className="wbw-btn"
              onClick={handleRefreshAll}
              disabled={actionBlocked}
              title="刷新会话、快照、记录与画面"
            >
              <RefreshCw size={13} aria-hidden="true" />
              刷新
            </button>
            <button
              ref={closeButtonRef}
              type="button"
              className="wbw-btn wbw-btn--danger"
              onClick={openCloseConfirm}
              disabled={actionBlocked}
              aria-expanded={confirmClose}
              aria-controls="wbw-close-confirm"
            >
              <Power size={13} aria-hidden="true" />
              关闭浏览器
            </button>
          </div>
        </div>

        {confirmClose ? (
          <div
            ref={closeConfirmRef}
            id="wbw-close-confirm"
            className="wbw-confirm"
            role="group"
            aria-labelledby="wbw-close-confirm-title"
            onKeyDown={(event) => {
              if (event.key === 'Escape' && !busy) {
                event.preventDefault()
                event.stopPropagation()
                cancelCloseConfirm()
              }
            }}
          >
            <strong id="wbw-close-confirm-title" className="wbw-confirm__title">
              将结束当前浏览器的 {session.tabs.length} 个标签页
            </strong>
            {session.profile.persistent ? (
              <>
                <span className="wbw-confirm__data">
                  Profile · {profileLabel}
                </span>
                <label className="wbw-check wbw-confirm__check">
                  <input
                    type="checkbox"
                    checked={keepProfileOnClose}
                    onChange={(event) => setKeepProfileOnClose(event.target.checked)}
                    disabled={busy}
                  />
                  保留此 Profile 的 Cookies、localStorage 与登录状态
                </label>
              </>
            ) : (
              <span className="wbw-confirm__data">临时 Profile 会随会话结束一起清理。</span>
            )}
            {closeError ? (
              <div className="wbw-confirm__error" role="alert">
                <CircleAlert size={14} aria-hidden="true" />
                <span>{closeError}</span>
              </div>
            ) : null}
            <div className="wbw-confirm__actions">
              <button
                ref={closeRetryRef}
                type="button"
                className="wbw-btn wbw-btn--danger"
                onClick={() => void handleCloseBrowser()}
                disabled={busy}
              >
                {busy ? <LoaderCircle size={13} className="wbw-spin" aria-hidden="true" /> : null}
                {busy
                  ? '正在结束…'
                  : closeError
                    ? '重试关闭'
                    : session.profile.persistent
                      ? keepProfileOnClose
                        ? '结束并保留'
                        : '结束并清除'
                      : '结束会话'}
              </button>
              <button
                type="button"
                className="wbw-btn"
                onClick={cancelCloseConfirm}
                disabled={busy}
              >
                取消
              </button>
            </div>
          </div>
        ) : null}

        <form className="wbw-address-row" onSubmit={(event) => void handleNavigate(event)}>
          <div className="wbw-nav-buttons">
            <button
              type="button"
              className="wbw-icon-btn"
              onClick={handleNavigateBack}
              disabled={actionBlocked || !session.canGoBack}
              aria-label="后退"
              title={session.canGoBack ? '后退' : '没有可后退的历史'}
            >
              <ArrowLeft size={15} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="wbw-icon-btn"
              onClick={handleNavigateForward}
              disabled={actionBlocked || !session.canGoForward}
              aria-label="前进"
              title={session.canGoForward ? '前进' : '没有可前进的历史'}
            >
              <ArrowRight size={15} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="wbw-icon-btn"
              onClick={handleReloadPage}
              disabled={actionBlocked}
              aria-label="刷新页面"
              title="刷新页面"
            >
              <RotateCw size={14} aria-hidden="true" />
            </button>
          </div>
          <div className="wbw-address-field">
            <Globe size={14} aria-hidden="true" />
            <input
              className="wbw-input wbw-input--address"
              value={address}
              onChange={(event) => setAddress(event.target.value)}
              onFocus={() => {
                addressFocusedRef.current = true
              }}
              onBlur={() => {
                addressFocusedRef.current = false
              }}
              placeholder="https://example.com 或 about:blank"
              aria-label="地址栏"
              spellCheck={false}
              autoComplete="off"
              disabled={actionBlocked}
            />
          </div>
          <button
            type="submit"
            className="wbw-btn wbw-btn--primary"
            disabled={actionBlocked || !address.trim()}
          >
            前往
          </button>
          <button
            type="button"
            className="wbw-btn"
            onClick={() => void loadScreenshot(true)}
            disabled={actionBlocked || frameLoading}
            title="刷新当前画面（截图）"
          >
            {frameLoading ? (
              <LoaderCircle size={13} className="wbw-spin" aria-hidden="true" />
            ) : (
              <Camera size={13} aria-hidden="true" />
            )}
            截图
          </button>
        </form>

        {previewCandidateOrigin ? (
          <label className="wbw-check wbw-preview">
            <input
              type="checkbox"
              checked={previewApproved}
              onChange={(event) => setPreviewApproved(event.target.checked)}
              disabled={actionBlocked}
            />
            允许精确本地预览来源 <code>{previewCandidateOrigin}</code>（仅本次导航；后端仍会校验 URL 策略）
          </label>
        ) : null}

        <p className="wbw-security-note">
          <CircleAlert size={12} aria-hidden="true" />
          仅允许 http / https / about:blank；控制面端口（4080）、私网 / 回环与元数据地址默认阻止，重定向后同样校验。
        </p>

        <div className="wbw-profile-line">
          <span className="wbw-profile-label">Profile</span>
          <span className="wbw-profile-value" title={session.profileId ?? session.profile.key ?? ''}>
            {profileLabel}
          </span>
          <button
            type="button"
            className="wbw-link-btn"
            onClick={() => setPanelTab('runtime')}
          >
            管理 Profile
          </button>
          <span className="wbw-actor">最后操作：{formatActor(session.lastActor)}</span>
          {agentActor ? (
            <span className="wbw-agent-note">
              {agentActor} 最近操作同一会话；你的操作会与 Agent 共享此浏览器
            </span>
          ) : null}
        </div>

        <div className="wbw-tabs" role="tablist" aria-label="浏览器标签页">
          {tabs.length === 0 ? <span className="wbw-muted">无标签页</span> : null}
          {tabs.map((tab) => {
            const active = tab.tabId === activeTabId
            const label = tabLabel(tab.title, tab.url)
            return (
              <div key={tab.tabId} className={`wbw-tab ${active ? 'is-active' : ''}`}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className="wbw-tab-main"
                  onClick={() => handleSwitchTab(tab.tabId)}
                  disabled={actionBlocked}
                  title={`${label}\n${tab.url}`}
                >
                  {tab.loading ? (
                    <LoaderCircle size={11} className="wbw-spin" aria-hidden="true" />
                  ) : null}
                  <span className="wbw-tab-title">{label}</span>
                  {tab.annotationsCount > 0 ? (
                    <span className="wbw-tab-badge" title={`${tab.annotationsCount} 条标注`}>
                      {tab.annotationsCount}
                    </span>
                  ) : null}
                </button>
                {tabs.length > 1 ? (
                  <button
                    type="button"
                    className="wbw-tab-close"
                    aria-label={`关闭标签 ${label}`}
                    title="关闭标签"
                    onClick={() => handleCloseTab(tab.tabId)}
                    disabled={actionBlocked}
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                ) : null}
              </div>
            )
          })}
          <button
            type="button"
            className="wbw-newtab"
            onClick={handleNewTab}
            disabled={actionBlocked || tabs.length >= MAX_BROWSER_TABS}
            title={tabs.length >= MAX_BROWSER_TABS ? `标签页上限为 ${MAX_BROWSER_TABS} 个` : '新建标签页'}
          >
            <Plus size={13} aria-hidden="true" />
            新标签
          </button>
        </div>
      </header>

      <div className="wbw-main">
        <section className="wbw-stage-pane" aria-label="浏览器实时画面">
          <div className="wbw-stage-toolbar">
            <span className={`wbw-stream wbw-stream--${streamState}`}>{streamStateLabel(streamState)}</span>
            <span className="wbw-mono wbw-muted">
              视口 {session.viewport.width}×{session.viewport.height}
              {frameSeq > 0 ? ` · 帧 #${frameSeq}` : ''}
            </span>
            {busyAction ? (
              <span className="wbw-busy-label" role="status">
                <LoaderCircle size={12} className="wbw-spin" aria-hidden="true" />
                {busyAction}…
              </span>
            ) : (
              <span className="wbw-muted wbw-hide-sm">点击 / 双击 / 滚轮会按视口比例转发</span>
            )}
          </div>
          <div className="wbw-stage">
            {!open ? (
              <div className="wbw-frame-empty" role="status">
                <Power size={22} aria-hidden="true" />
                <strong>浏览器会话已关闭</strong>
                {session.profile.retained || session.profile.persistent ? (
                  <span>Profile 数据保留状态：{session.profile.retained ? '已保留' : '未保留'}</span>
                ) : null}
                <span>可在运行时面板查看 Profile 信息，或关闭此对话框。</span>
              </div>
            ) : frameUrl ? (
              <img
                ref={frameImgRef}
                className="wbw-frame"
                src={frameUrl}
                alt="浏览器实时画面"
                draggable={false}
                onClick={handleFrameClick}
                onDoubleClick={handleFrameDoubleClick}
              />
            ) : (
              <div className="wbw-frame-empty" role="status">
                {frameLoading ? (
                  <LoaderCircle size={22} className="wbw-spin" aria-hidden="true" />
                ) : (
                  <Globe size={22} aria-hidden="true" />
                )}
                <strong>等待页面画面…</strong>
                <span>实时帧不可用时会自动回退到截图刷新。</span>
                <button
                  type="button"
                  className="wbw-btn"
                  onClick={() => void loadScreenshot(true)}
                  disabled={frameLoading || busy}
                >
                  <Camera size={13} aria-hidden="true" />
                  刷新截图
                </button>
              </div>
            )}
          </div>
          <div className="wbw-input-bar">
            <form className="wbw-inline-form" onSubmit={(event) => void handleTypeSubmit(event)}>
              <label className="wbw-sr-only" htmlFor="wbw-type-text">
                输入文本
              </label>
              <input
                id="wbw-type-text"
                className="wbw-input"
                value={typeText}
                onChange={(event) => setTypeText(event.target.value)}
                placeholder={
                  selectedRef ? `向选中元素 ${selectedRef} 输入文本…` : '向当前焦点输入文本…'
                }
                disabled={actionBlocked}
                autoComplete="off"
              />
              <button
                type="submit"
                className="wbw-btn"
                disabled={actionBlocked || typeText.length === 0}
              >
                <Keyboard size={13} aria-hidden="true" />
                输入
              </button>
            </form>
            <form className="wbw-inline-form wbw-inline-form--key" onSubmit={handleKeySubmit}>
              <label className="wbw-sr-only" htmlFor="wbw-key-input">
                发送按键
              </label>
              <input
                id="wbw-key-input"
                className="wbw-input wbw-mono"
                value={keyValue}
                onChange={(event) => setKeyValue(event.target.value)}
                placeholder="Enter / Tab / Control+A"
                disabled={actionBlocked}
                autoComplete="off"
              />
              <button
                type="submit"
                className="wbw-btn"
                disabled={actionBlocked || keyValue.trim().length === 0}
              >
                按键
              </button>
            </form>
          </div>
          {liveError ? (
            <p className="wbw-live-error" role="status">
              实时画面：{liveError}
            </p>
          ) : null}
        </section>

        <section className="wbw-panel" aria-label="浏览器信息面板">
          <div
            className="wbw-panel-tabs"
            role="tablist"
            aria-label="浏览器面板"
            onKeyDown={handlePanelTabKeyDown}
          >
            {PANEL_TABS.map((entry) => {
              const Icon = entry.icon
              const selected = panelTab === entry.id
              return (
                <button
                  key={entry.id}
                  type="button"
                  role="tab"
                  id={`wbw-panel-tab-${entry.id}`}
                  aria-selected={selected}
                  aria-controls={`wbw-panel-${entry.id}`}
                  tabIndex={selected ? 0 : -1}
                  className={`wbw-panel-tab ${selected ? 'is-active' : ''}`}
                  onClick={() => setPanelTab(entry.id)}
                >
                  <Icon size={13} aria-hidden="true" />
                  <span>{entry.label}</span>
                  {entry.id === 'annotations' && annotations.length > 0 ? (
                    <span className="wbw-count">{annotations.length}</span>
                  ) : null}
                  {entry.id === 'downloads' && downloadSummary.active > 0 ? (
                    <span className="wbw-count">{downloadSummary.active}</span>
                  ) : null}
                </button>
              )
            })}
          </div>

          <div
            className="wbw-panel-body"
            role="tabpanel"
            id={`wbw-panel-${panelTab}`}
            aria-labelledby={`wbw-panel-tab-${panelTab}`}
          >
            {panelTab === 'snapshot' ? (
              <div className="wbw-panel-section">
                <div className="wbw-panel-toolbar">
                  <div className="wbw-panel-title-row">
                    <strong>页面快照</strong>
                    {snapshot ? (
                      <>
                        <CfPill tone="muted">rev {snapshot.snapshotRevision}</CfPill>
                        {snapshot.truncated ? (
                          <CfPill tone="warn">
                            已截断{snapshot.nextDepth !== null ? ` · 下一深度 ${snapshot.nextDepth}` : ''}
                          </CfPill>
                        ) : null}
                      </>
                    ) : null}
                  </div>
                  <div className="wbw-row-wrap">
                    <label className="wbw-mini-field">
                      深度
                      <select
                        className="wbw-select"
                        value={snapshotDepth}
                        onChange={(event) => setSnapshotDepth(Number(event.target.value))}
                        disabled={!open}
                        aria-label="快照深度"
                      >
                        {SNAPSHOT_DEPTH_OPTIONS.map((value) => (
                          <option key={value} value={value}>
                            {value}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="wbw-mini-field">
                      上限
                      <select
                        className="wbw-select"
                        value={snapshotMaxNodes}
                        onChange={(event) => setSnapshotMaxNodes(Number(event.target.value))}
                        disabled={!open}
                        aria-label="快照节点上限"
                      >
                        {SNAPSHOT_MAX_NODE_OPTIONS.map((value) => (
                          <option key={value} value={value}>
                            {value}
                          </option>
                        ))}
                      </select>
                    </label>
                    <button
                      type="button"
                      className="wbw-btn wbw-btn--sm"
                      onClick={handleRefreshSnapshot}
                      disabled={actionBlocked || snapshotLoading}
                    >
                      {snapshotLoading ? (
                        <LoaderCircle size={12} className="wbw-spin" aria-hidden="true" />
                      ) : (
                        <ScanSearch size={12} aria-hidden="true" />
                      )}
                      刷新快照
                    </button>
                  </div>
                </div>
                {snapshotError ? <CfError message={snapshotError} /> : null}
                {lastResult !== null ? (
                  <div className="wbw-result" role="status">
                    <div className="wbw-result-head">
                      <b>最近结果</b>
                      <button
                        type="button"
                        className="wbw-link-btn"
                        onClick={() => setLastResult(null)}
                      >
                        清除
                      </button>
                    </div>
                    <pre className="wbw-result-pre">{lastResult}</pre>
                  </div>
                ) : null}
                {activeAnnotationsForRef ? (
                  <p className="wbw-muted wbw-selected-hint">
                    已选择元素 <code>{activeAnnotationsForRef}</code>；填充 / 点击 / 读取 / 输入将作用于该元素。
                  </p>
                ) : null}
                <div className="wbw-action-card">
                  <div className="wbw-inline-form">
                    <input
                      className="wbw-input"
                      value={fillValue}
                      onChange={(event) => setFillValue(event.target.value)}
                      placeholder="填充值（fill）"
                      aria-label="填充值"
                      disabled={actionBlocked}
                    />
                    <button
                      type="button"
                      className="wbw-btn wbw-btn--sm"
                      onClick={() => void handleFillSelected()}
                      disabled={actionBlocked || !selectedRef || fillValue.length === 0}
                    >
                      填充
                    </button>
                    <button
                      type="button"
                      className="wbw-btn wbw-btn--sm"
                      onClick={handleClickSelected}
                      disabled={actionBlocked || !selectedRef}
                    >
                      点击选中
                    </button>
                  </div>
                  <div className="wbw-inline-form">
                    <select
                      className="wbw-select"
                      value={getWhat}
                      onChange={(event) => setGetWhat(event.target.value as GetWhat)}
                      aria-label="读取类型"
                      disabled={actionBlocked}
                    >
                      <option value="text">text</option>
                      <option value="value">value</option>
                      <option value="html">html</option>
                      <option value="url">url</option>
                      <option value="title">title</option>
                    </select>
                    <button
                      type="button"
                      className="wbw-btn wbw-btn--sm"
                      onClick={handleGet}
                      disabled={
                        actionBlocked ||
                        (getWhat !== 'url' && getWhat !== 'title' && !selectedRef)
                      }
                    >
                      读取 get
                    </button>
                    <button
                      type="button"
                      className="wbw-btn wbw-btn--sm"
                      onClick={handleIsVisible}
                      disabled={actionBlocked || !selectedRef}
                      title="检查选中元素是否可见"
                    >
                      is visible
                    </button>
                  </div>
                  <div className="wbw-inline-form">
                    <button
                      type="button"
                      className="wbw-btn wbw-btn--sm"
                      onClick={() => selectedRef && void runAction('聚焦', { action: 'focus', elementRef: selectedRef })}
                      disabled={actionBlocked || !selectedRef}
                    >
                      focus
                    </button>
                    <button
                      type="button"
                      className="wbw-btn wbw-btn--sm"
                      onClick={() => selectedRef && void runAction('清空', { action: 'clear', elementRef: selectedRef })}
                      disabled={actionBlocked || !selectedRef}
                    >
                      clear
                    </button>
                    <button
                      type="button"
                      className="wbw-btn wbw-btn--sm"
                      onClick={() => selectedRef && void runAction('勾选', { action: 'check', elementRef: selectedRef })}
                      disabled={actionBlocked || !selectedRef}
                    >
                      check
                    </button>
                    <button
                      type="button"
                      className="wbw-btn wbw-btn--sm"
                      onClick={() => selectedRef && void runAction('取消勾选', { action: 'uncheck', elementRef: selectedRef })}
                      disabled={actionBlocked || !selectedRef}
                    >
                      uncheck
                    </button>
                    <button
                      type="button"
                      className="wbw-btn wbw-btn--sm"
                      onClick={() => selectedRef && void runAction('滚动到元素', { action: 'scrollIntoView', elementRef: selectedRef })}
                      disabled={actionBlocked || !selectedRef}
                      title="将选中元素滚动到视口中央"
                    >
                      scrollIntoView
                    </button>
                    <button
                      type="button"
                      className="wbw-btn wbw-btn--sm"
                      onClick={() => selectedRef && fillValue.length > 0 && void runAction('选择选项', { action: 'select', elementRef: selectedRef, value: fillValue })}
                      disabled={actionBlocked || !selectedRef || fillValue.length === 0}
                      title="用上方“填充值”选择 select 选项"
                    >
                      select
                    </button>
                  </div>
                  <form className="wbw-inline-form" onSubmit={handleEvalSubmit}>
                    <input
                      className="wbw-input wbw-mono"
                      value={evalExpression}
                      onChange={(event) => setEvalExpression(event.target.value)}
                      placeholder="eval 表达式，如 document.title"
                      aria-label="eval 表达式"
                      spellCheck={false}
                      disabled={actionBlocked}
                    />
                    <button
                      type="submit"
                      className="wbw-btn wbw-btn--sm"
                      disabled={actionBlocked || evalExpression.trim().length === 0}
                    >
                      执行 eval
                    </button>
                  </form>
                </div>
                <div className="wbw-inline-form">
                  <input
                    className="wbw-input"
                    value={nodeQuery}
                    onChange={(event) => setNodeQuery(event.target.value)}
                    placeholder="筛选 role / name / value / @ref…"
                    aria-label="筛选快照节点"
                    disabled={!snapshot}
                  />
                  {nodeQuery ? (
                    <button
                      type="button"
                      className="wbw-link-btn"
                      onClick={() => setNodeQuery('')}
                    >
                      清空筛选
                    </button>
                  ) : null}
                </div>
                {snapshotLoading && !snapshot ? (
                  <CfLoading label="正在获取可访问性快照…" />
                ) : snapshot ? (
                  <>
                    {filteredNodes.length === 0 ? (
                      <p className="wbw-muted">
                        {nodeQuery ? '没有匹配的节点。' : '快照没有可交互节点。'}
                      </p>
                    ) : (
                      <div
                        className="wbw-snapshot-list"
                        role="list"
                        aria-label="可访问性快照节点"
                      >
                        {filteredNodes.map((item: FlatSnapshotNode) => {
                          const node = item.node
                          const selected = node.ref === selectedRef
                          return (
                            <button
                              key={node.ref || `${item.depth}-${item.parentRef ?? 'root'}-${node.role}`}
                              type="button"
                              className={`wbw-node ${selected ? 'is-selected' : ''} ${
                                node.disabled ? 'is-disabled' : ''
                              }`}
                              style={{ paddingLeft: `${8 + item.depth * 12}px` }}
                              aria-pressed={selected}
                              onClick={() => setSelectedRef(node.ref)}
                              title={`${node.ref} · ${node.role}${
                                node.description ? ` · ${node.description}` : ''
                              }`}
                            >
                              <code className="wbw-node-ref">{node.ref || '—'}</code>
                              <span className="wbw-node-role">{node.role}</span>
                              <span className="wbw-node-name">
                                {node.name || node.value || node.description || '（空）'}
                              </span>
                              {node.focused ? <span className="wbw-node-flag">聚焦</span> : null}
                              {node.disabled ? <span className="wbw-node-flag">禁用</span> : null}
                              {node.checked === true ? (
                                <span className="wbw-node-flag">已选</span>
                              ) : node.checked === 'mixed' ? (
                                <span className="wbw-node-flag">半选</span>
                              ) : null}
                            </button>
                          )
                        })}
                      </div>
                    )}
                    <p className="wbw-muted wbw-snapshot-foot">
                      共 {flatSnapshot.length} 个节点
                      {snapshot.truncated
                        ? '（结果已截断：可减小深度/上限，或继续使用下一深度）'
                        : ''}
                      {' · '}标签 {snapshot.tabId || activeTabId || '—'}
                    </p>
                  </>
                ) : (
                  <p className="wbw-muted">
                    {open ? '尚未获取快照，点击“刷新快照”加载页面可访问性树。' : '浏览器已关闭，无可用快照。'}
                  </p>
                )}
              </div>
            ) : null}

            {panelTab === 'console' ? (
              <div className="wbw-panel-section">
                <div className="wbw-panel-toolbar">
                  <div className="wbw-panel-title-row">
                    <strong>控制台</strong>
                    <CfPill tone="muted">{consoleRecords.length} 条</CfPill>
                    {droppedRecords > 0 ? (
                      <CfPill tone="warn">已丢弃 {droppedRecords} 条</CfPill>
                    ) : null}
                  </div>
                  <button
                    type="button"
                    className="wbw-btn wbw-btn--sm"
                    onClick={() => void loadRecordsRef.current()}
                    disabled={!open}
                  >
                    <RefreshCw size={12} aria-hidden="true" />
                    刷新
                  </button>
                </div>
                {recordsError ? <CfError message={recordsError} /> : null}
                {consoleRecords.length === 0 ? (
                  <p className="wbw-muted">暂无 Console / 异常记录。</p>
                ) : (
                  <div className="wbw-record-list" role="log" aria-label="控制台记录">
                    {consoleRecords.slice(-300).map((record) => (
                      <div
                        key={`console-${record.seq}`}
                        className={`wbw-record wbw-record--console wbw-level--${record.level} ${
                          record.source === 'exception' ? 'is-exception' : ''
                        }`}
                      >
                        <div className="wbw-record-head">
                          <span className="wbw-record-level">{record.level}</span>
                          {record.source === 'exception' ? (
                            <span className="wbw-record-tag">exception</span>
                          ) : null}
                          {record.tabId && record.tabId !== activeTabId ? (
                            <span className="wbw-record-tag">其他标签</span>
                          ) : null}
                          <time className="wbw-record-time">{shortTime(record.timestamp)}</time>
                        </div>
                        <div className="wbw-record-text">{record.text}</div>
                        {record.url ? (
                          <div className="wbw-record-meta" title={record.url}>
                            {record.url}
                            {record.lineNumber !== null ? `:${record.lineNumber}` : ''}
                          </div>
                        ) : null}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ) : null}

            {panelTab === 'network' ? (
              <div className="wbw-panel-section">
                <div className="wbw-panel-toolbar">
                  <div className="wbw-panel-title-row">
                    <strong>网络</strong>
                    <CfPill tone="muted">{networkRecords.length} 条</CfPill>
                  </div>
                  <button
                    type="button"
                    className="wbw-btn wbw-btn--sm"
                    onClick={() => void loadRecordsRef.current()}
                    disabled={!open}
                  >
                    <RefreshCw size={12} aria-hidden="true" />
                    刷新
                  </button>
                </div>
                {networkRecords.length === 0 ? (
                  <p className="wbw-muted">暂无网络请求记录。</p>
                ) : (
                  <div className="wbw-record-list" role="log" aria-label="网络记录">
                    {networkRecords.slice(-300).map((record) => (
                      <div
                        key={`network-${record.seq}`}
                        className={`wbw-record wbw-network ${networkStatusClass(record)}`}
                      >
                        <div className="wbw-network-head">
                          <span className="wbw-net-method">{record.method}</span>
                          <span className="wbw-net-status">{networkStatusLabel(record)}</span>
                          <span className="wbw-net-type">
                            {record.resourceType ?? 'other'}
                          </span>
                          <time className="wbw-record-time">{shortTime(record.timestamp)}</time>
                        </div>
                        <div className="wbw-net-url" title={record.url}>
                          {record.url || '（未知地址）'}
                        </div>
                        <div className="wbw-record-meta">
                          {record.durationMs !== null ? `${Math.round(record.durationMs)} ms` : ''}
                          {record.mimeType ? ` · ${record.mimeType}` : ''}
                          {record.redirected ? ' · 重定向' : ''}
                          {record.failed && record.errorText ? ` · ${record.errorText}` : ''}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ) : null}

            {panelTab === 'annotations' ? (
              <div className="wbw-panel-section">
                <div className="wbw-panel-toolbar">
                  <div className="wbw-panel-title-row">
                    <strong>标签标注</strong>
                    <CfPill tone="muted">{annotations.length} 条</CfPill>
                  </div>
                  <button
                    type="button"
                    className="wbw-btn wbw-btn--sm"
                    onClick={() => void loadAnnotationsRef.current()}
                    disabled={!open || !activeTabId}
                  >
                    <RefreshCw size={12} aria-hidden="true" />
                    刷新
                  </button>
                </div>
                {annotationsError ? <CfError message={annotationsError} /> : null}
                <form className="wbw-annotation-form" onSubmit={(event) => void handleAddAnnotation(event)}>
                  <label className="wbw-sr-only" htmlFor="wbw-annotation-body">
                    标注内容
                  </label>
                  <textarea
                    id="wbw-annotation-body"
                    className="wbw-textarea"
                    value={annotationBody}
                    onChange={(event) => setAnnotationBody(event.target.value)}
                    placeholder={`为当前标签 ${activeTab ? tabLabel(activeTab.title, activeTab.url) : ''} 添加标注…`}
                    rows={2}
                    maxLength={4000}
                    disabled={actionBlocked || !activeTabId}
                  />
                  <div className="wbw-row-wrap">
                    {selectedRef ? (
                      <label className="wbw-check">
                        <input
                          type="checkbox"
                          checked={annotationIncludeRef}
                          onChange={(event) => setAnnotationIncludeRef(event.target.checked)}
                          disabled={actionBlocked}
                        />
                        附带选中元素 <code>{selectedRef}</code>
                      </label>
                    ) : (
                      <span className="wbw-muted">未选择元素（可先在快照中选择 @ref）</span>
                    )}
                    <button
                      type="submit"
                      className="wbw-btn wbw-btn--sm wbw-btn--primary"
                      disabled={
                        actionBlocked || !activeTabId || annotationSaving || !annotationBody.trim()
                      }
                    >
                      {annotationSaving ? (
                        <LoaderCircle size={12} className="wbw-spin" aria-hidden="true" />
                      ) : (
                        <Plus size={12} aria-hidden="true" />
                      )}
                      添加标注
                    </button>
                  </div>
                </form>
                <p className="wbw-muted wbw-small">
                  标注不会自动发送到聊天；Agent 读取快照/动作时会收到当前标签的标注摘要。
                </p>
                {annotations.length === 0 ? (
                  <p className="wbw-muted">
                    {activeTabId ? '当前标签暂无标注。' : '没有活动标签页。'}
                  </p>
                ) : (
                  <div className="wbw-annotation-list">
                    {annotations.map((annotation) => (
                      <article key={annotation.id} className="wbw-annotation">
                        <div className="wbw-annotation-head">
                          <span className="wbw-annotation-actor">
                            {formatActor(annotation.createdBy)}
                          </span>
                          {annotation.selectedRef ? (
                            <code className="wbw-node-ref">{annotation.selectedRef}</code>
                          ) : null}
                          <time className="wbw-record-time">{shortTime(annotation.createdAt)}</time>
                          <button
                            type="button"
                            className="wbw-icon-btn wbw-icon-btn--danger"
                            onClick={() => void handleDeleteAnnotation(annotation.id)}
                            disabled={actionBlocked || annotationBusyId !== null}
                            aria-label={`删除标注 ${annotation.id}`}
                            title="删除标注"
                          >
                            {annotationBusyId === annotation.id ? (
                              <LoaderCircle size={12} className="wbw-spin" aria-hidden="true" />
                            ) : (
                              <Trash size={12} aria-hidden="true" />
                            )}
                          </button>
                        </div>
                        <p className="wbw-annotation-body">{annotation.body}</p>
                        {annotation.url ? (
                          <div className="wbw-record-meta" title={annotation.url}>
                            {annotation.url}
                          </div>
                        ) : null}
                      </article>
                    ))}
                  </div>
                )}
              </div>
            ) : null}

            {panelTab === 'downloads' ? (
              <div className="wbw-panel-section">
                <div className="wbw-panel-toolbar">
                  <div className="wbw-panel-title-row">
                    <strong>下载</strong>
                    <CfPill tone="muted">共 {downloadSummary.total} 条</CfPill>
                    {downloadSummary.active > 0 ? (
                      <CfPill tone="info">进行中 {downloadSummary.active}</CfPill>
                    ) : null}
                    {downloadSummary.completed > 0 ? (
                      <CfPill tone="ok">已完成 {downloadSummary.completed}</CfPill>
                    ) : null}
                    {downloadSummary.failed > 0 ? (
                      <CfPill tone="danger">失败 {downloadSummary.failed}</CfPill>
                    ) : null}
                    {downloadSummary.canceled > 0 ? (
                      <CfPill tone="muted">已取消 {downloadSummary.canceled}</CfPill>
                    ) : null}
                  </div>
                  <button
                    type="button"
                    className="wbw-btn wbw-btn--sm"
                    onClick={() => void loadDownloadsRef.current(false)}
                    disabled={downloadsLoading}
                  >
                    {downloadsLoading ? (
                      <LoaderCircle size={12} className="wbw-spin" aria-hidden="true" />
                    ) : (
                      <RefreshCw size={12} aria-hidden="true" />
                    )}
                    刷新
                  </button>
                </div>
                {downloadsError ? <CfError message={downloadsError} /> : null}
                <p className="wbw-muted wbw-small">
                  下载文件保存在应用受控目录；此面板只显示状态与安全返回的路径信息，不会自动打开或执行下载文件。
                </p>
                {downloads.length === 0 ? (
                  <p className="wbw-muted">
                    {downloadsLoading ? '正在读取下载记录…' : '暂无下载记录。'}
                  </p>
                ) : (
                  <div className="wbw-download-list" role="list" aria-label="浏览器下载记录">
                    {downloads.map((download) => {
                      const pending = download.state === 'pending' || download.state === 'approved'
                      const name = downloadDisplayName(download)
                      const tabTitle =
                        download.tabId && download.tabId !== activeTabId
                          ? session.tabs.find((entry) => entry.tabId === download.tabId)?.title
                          : null
                      return (
                        <article key={download.id} className="wbw-download-item" role="listitem">
                          <div className="wbw-download-head">
                            <span className="wbw-download-icon" aria-hidden="true">
                              {pending ? (
                                <LoaderCircle size={14} className="wbw-spin" />
                              ) : (
                                <Download size={14} />
                              )}
                            </span>
                            <b className="wbw-download-name" title={name}>
                              {name}
                            </b>
                            <CfPill tone={downloadStateTone(download.state)}>
                              {downloadStateLabel(download.state)}
                            </CfPill>
                          </div>
                          <div className="wbw-download-meta">
                            <span>大小 {formatBytes(download.bytes)}</span>
                            <span>创建 {shortTime(download.createdAt)}</span>
                            {download.updatedAt && download.updatedAt !== download.createdAt ? (
                              <span>更新 {shortTime(download.updatedAt)}</span>
                            ) : null}
                            <span className="wbw-mono">{download.id}</span>
                            {download.tabId ? (
                              <span title={tabTitle ?? download.tabId}>
                                标签 {tabTitle || download.tabId}
                              </span>
                            ) : null}
                          </div>
                          {download.url ? (
                            <div className="wbw-download-row">
                              <span className="wbw-download-label">来源</span>
                              <code className="wbw-download-url" title={download.url}>
                                {download.url}
                              </code>
                            </div>
                          ) : null}
                          <div className="wbw-download-row">
                            <span className="wbw-download-label">保存位置</span>
                            {download.targetPath ? (
                              <code className="wbw-download-path" title={download.targetPath}>
                                {download.targetPath}
                              </code>
                            ) : (
                              <span className="wbw-muted">
                                {download.state === 'completed'
                                  ? '服务端未返回目标路径（可能不在受控下载目录内）'
                                  : download.state === 'failed' || download.state === 'canceled'
                                    ? '未保存文件'
                                    : '完成后由服务端返回受控目录内的路径'}
                              </span>
                            )}
                          </div>
                          {download.state === 'failed' ? (
                            <p className="wbw-download-note">下载失败；可在页面中重试或检查网络/权限。</p>
                          ) : null}
                        </article>
                      )
                    })}
                  </div>
                )}
              </div>
            ) : null}

            {panelTab === 'activity' ? (
              <div className="wbw-panel-section">
                <div className="wbw-panel-toolbar">
                  <div className="wbw-panel-title-row">
                    <strong>最近活动</strong>
                    <CfPill tone="muted">{activity.length} 条</CfPill>
                  </div>
                  <button
                    type="button"
                    className="wbw-btn wbw-btn--sm"
                    onClick={() => void loadActivityRef.current()}
                  >
                    <RefreshCw size={12} aria-hidden="true" />
                    刷新
                  </button>
                </div>
                {activityError ? <CfError message={activityError} /> : null}
                {orderedActivity.length === 0 ? (
                  <p className="wbw-muted">
                    暂无浏览器事件记录。操作员与 Agent 的会话 / 标签 / 标注 / 下载事件会显示在这里。
                  </p>
                ) : (
                  <div className="wbw-activity-list" role="log" aria-label="浏览器活动">
                    {orderedActivity.map((event, index) => {
                      const description = describeActivityEvent(event)
                      return (
                        <div
                          key={`${event.id}-${event.type}-${index}`}
                          className="wbw-activity-item"
                        >
                          <div className="wbw-activity-head">
                            <b>{description.title}</b>
                            <time className="wbw-record-time">{shortTime(event.createdAt)}</time>
                          </div>
                          {description.detail ? (
                            <div className="wbw-activity-detail">{description.detail}</div>
                          ) : null}
                          <div className="wbw-activity-meta">
                            <span>{formatActor(description.actor)}</span>
                            <code>{event.type}</code>
                          </div>
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>
            ) : null}

            {panelTab === 'runtime' ? (
              <div className="wbw-panel-section">
                <div className="wbw-panel-toolbar">
                  <div className="wbw-panel-title-row">
                    <strong>运行时与 Profile</strong>
                  </div>
                  <button
                    type="button"
                    className="wbw-btn wbw-btn--sm"
                    onClick={() => void loadRuntimeRef.current(true)}
                    disabled={runtimeLoading}
                  >
                    {runtimeLoading ? (
                      <LoaderCircle size={12} className="wbw-spin" aria-hidden="true" />
                    ) : (
                      <RefreshCw size={12} aria-hidden="true" />
                    )}
                    重新探测运行时
                  </button>
                </div>
                {runtimeError ? <CfError message={runtimeError} /> : null}
                <div className="wbw-kv-card">
                  <div className="wbw-kv-row">
                    <span>运行时徽标</span>
                    <span className={`wbw-runtime wbw-runtime--${runtimeBadge.tone}`}>
                      {runtimeBadge.label}
                    </span>
                  </div>
                  <div className="wbw-kv-row">
                    <span>运行时详情</span>
                    <span>{runtimeBadge.detail}</span>
                  </div>
                  {runtime ? (
                    <>
                      <div className="wbw-kv-row">
                        <span>可用性</span>
                        <span>
                          {runtime.available ? '可用' : '不可用'}
                          {runtime.degraded ? ' · 降级' : ''}
                        </span>
                      </div>
                      <div className="wbw-kv-row">
                        <span>版本 / 平台</span>
                        <span>
                          {runtime.version ?? session.runtimeVersion ?? '—'}
                          {runtime.platform ? ` · ${runtime.platform}` : ''}
                          {runtime.executableName ? ` · ${runtime.executableName}` : ''}
                        </span>
                      </div>
                      {runtime.executablePath ? (
                        <div className="wbw-kv-row">
                          <span>可执行文件</span>
                          <code className="wbw-break">{runtime.executablePath}</code>
                        </div>
                      ) : null}
                      {runtime.reason || runtime.remediation || runtime.managedFailure ? (
                        <div className="wbw-kv-row">
                          <span>诊断</span>
                          <span>
                            {[runtime.reason, runtime.remediation, runtime.managedFailure]
                              .filter(Boolean)
                              .join(' · ')}
                          </span>
                        </div>
                      ) : null}
                      <div className="wbw-kv-row">
                        <span>探测时间</span>
                        <span>{runtime.checkedAt ? shortTime(runtime.checkedAt) : '—'}</span>
                      </div>
                    </>
                  ) : (
                    <div className="wbw-kv-row">
                      <span>状态</span>
                      <span>{runtimeLoading ? '正在探测…' : '尚未获取运行时状态'}</span>
                    </div>
                  )}
                  <div className="wbw-kv-row">
                    <span>当前会话</span>
                    <span>
                      {session.runtimeKind === 'system' ? '系统浏览器' : '托管 Chromium'}
                      {session.runtimeVersion ? ` · v${session.runtimeVersion}` : ''}
                    </span>
                  </div>
                  <div className="wbw-kv-row">
                    <span>归属</span>
                    <span>
                      工作区 {session.workspaceId ?? effectiveWorkspaceId ?? '—'}
                      {session.projectId ? ` · 项目 ${session.projectId}` : ''}
                      {session.ownerSessionId ? ` · Owner ${session.ownerSessionId}` : ''}
                    </span>
                  </div>
                </div>

                <div className="wbw-subcard">
                  <div className="wbw-subcard-head">
                    <strong>当前 Profile</strong>
                    <span className="wbw-muted">
                      {session.profile.persistent ? '持久 Profile' : '临时 Profile'} ·{' '}
                      {profileScopeLabel(session.profile.scope)}
                    </span>
                  </div>
                  <div className="wbw-kv-row">
                    <span>Profile</span>
                    <span>{profileLabel}</span>
                  </div>
                  <div className="wbw-kv-row">
                    <span>持久化</span>
                    <span>
                      {session.profile.persistent ? '持久' : '临时'}
                      {session.profile.persistent
                        ? ` · ${session.profile.keepOnClose ? '关闭时保留 Cookies / localStorage' : '关闭时清除'} · 数据${
                            session.profile.retained ? '已保留' : '未保留'
                          }`
                        : ' · 关闭即清理'}
                    </span>
                  </div>
                  <div className="wbw-kv-row">
                    <span>切换 Profile</span>
                    <span className="wbw-muted">
                      当前会话的 Profile 在创建时确定；如需切换，请新建浏览器并选择命名 Profile。
                    </span>
                  </div>
                  {confirmClearProfile ? (
                    <div className="wbw-inline-confirm" role="group" aria-label="确认清除 Profile 数据">
                      <span>确认清除当前浏览器的 Profile 数据（Cookies、localStorage 等）？</span>
                      <div className="wbw-row-wrap">
                        <button
                          type="button"
                          className="wbw-btn wbw-btn--sm wbw-btn--danger"
                          onClick={() => void handleClearProfileData()}
                          disabled={actionBlocked || profileClearBusy}
                        >
                          确认清除
                        </button>
                        <button
                          type="button"
                          className="wbw-btn wbw-btn--sm"
                          onClick={() => setConfirmClearProfile(false)}
                          disabled={profileClearBusy}
                        >
                          取消
                        </button>
                      </div>
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="wbw-btn wbw-btn--sm"
                      onClick={() => setConfirmClearProfile(true)}
                      disabled={actionBlocked}
                      title={open ? '清除当前浏览器 Profile 数据' : '浏览器已关闭，无法清除'}
                    >
                      <Trash size={12} aria-hidden="true" />
                      清除当前 Profile 数据
                    </button>
                  )}
                </div>

                <div className="wbw-subcard">
                  <div className="wbw-subcard-head">
                    <strong>命名 Profile 管理</strong>
                    <span className="wbw-muted">{effectiveWorkspaceId ? '当前工作区 / 项目' : '缺少工作区 ID'}</span>
                  </div>
                  {profilesError ? <CfError message={profilesError} /> : null}
                  <form className="wbw-inline-form" onSubmit={(event) => void handleCreateProfile(event)}>
                    <input
                      className="wbw-input"
                      value={profileName}
                      onChange={(event) => setProfileName(event.target.value)}
                      placeholder="新 Profile 名称"
                      aria-label="新 Profile 名称"
                      maxLength={120}
                      disabled={profileCreateBusy || !canCreateProfile}
                    />
                    <select
                      className="wbw-select"
                      value={profileScopeChoice}
                      onChange={(event) =>
                        setProfileScopeChoice(event.target.value === 'project' ? 'project' : 'workspace')
                      }
                      aria-label="Profile 作用域"
                      disabled={profileCreateBusy || !canCreateProfile}
                    >
                      <option value="workspace">工作区作用域</option>
                      <option value="project" disabled={!session.projectId}>
                        项目作用域{session.projectId ? '' : '（需绑定项目）'}
                      </option>
                    </select>
                    <button
                      type="submit"
                      className="wbw-btn wbw-btn--sm"
                      disabled={profileCreateBusy || !canCreateProfile || !profileName.trim()}
                    >
                      {profileCreateBusy ? (
                        <LoaderCircle size={12} className="wbw-spin" aria-hidden="true" />
                      ) : (
                        <Plus size={12} aria-hidden="true" />
                      )}
                      创建 Profile
                    </button>
                  </form>
                  {!canCreateProfile ? (
                    <p className="wbw-muted wbw-small">该浏览器缺少工作区归属，无法创建命名 Profile。</p>
                  ) : null}
                  {profilesLoading && profiles.length === 0 ? (
                    <CfLoading label="加载 Profile 列表…" />
                  ) : profiles.length === 0 ? (
                    <p className="wbw-muted">该工作区 / 项目暂无命名 Profile。</p>
                  ) : (
                    <div className="wbw-profile-list">
                      {profiles.map((profile) => {
                        const inUse = session.profileId === profile.id
                        const rowBusy = profileBusyId === profile.id
                        return (
                          <div key={profile.id} className="wbw-profile-item">
                            <div className="wbw-profile-main">
                              <b>{profile.name}</b>
                              <small className="wbw-muted">
                                {profile.id} · {profileScopeLabel(profile.scope)}
                                {profile.scopeId ? ` · ${profile.scopeId}` : ''}
                                {inUse ? ' · 当前会话使用中' : ''}
                                {profile.lastUsedAt ? ` · 最近使用 ${shortTime(profile.lastUsedAt)}` : ''}
                              </small>
                            </div>
                            <div className="wbw-row-wrap">
                              <button
                                type="button"
                                className="wbw-btn wbw-btn--sm"
                                onClick={() => void handleCloneProfile(profile.id)}
                                disabled={profileBusyId !== null}
                                title="克隆 Profile"
                              >
                                克隆
                              </button>
                              {profileConfirmDeleteId === profile.id ? (
                                <>
                                  <button
                                    type="button"
                                    className="wbw-btn wbw-btn--sm wbw-btn--danger"
                                    onClick={() => void handleDeleteProfile(profile.id)}
                                    disabled={profileBusyId !== null}
                                  >
                                    确认删除
                                  </button>
                                  <button
                                    type="button"
                                    className="wbw-btn wbw-btn--sm"
                                    onClick={() => setProfileConfirmDeleteId(null)}
                                    disabled={profileBusyId !== null}
                                  >
                                    取消
                                  </button>
                                </>
                              ) : (
                                <button
                                  type="button"
                                  className="wbw-btn wbw-btn--sm wbw-btn--danger"
                                  onClick={() => setProfileConfirmDeleteId(profile.id)}
                                  disabled={profileBusyId !== null || inUse}
                                  title={inUse ? '使用中的 Profile 需先关闭浏览器' : '删除 Profile'}
                                >
                                  {rowBusy ? (
                                    <LoaderCircle size={12} className="wbw-spin" aria-hidden="true" />
                                  ) : (
                                    <Trash size={12} aria-hidden="true" />
                                  )}
                                  删除
                                </button>
                              )}
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>

                <div className="wbw-subcard">
                  <div className="wbw-subcard-head">
                    <strong>错误记录</strong>
                    <CfPill tone={errorLog.length > 0 ? 'danger' : 'muted'}>
                      {errorLog.length} 条
                    </CfPill>
                  </div>
                  {errorLog.length === 0 ? (
                    <p className="wbw-muted">暂无错误记录。</p>
                  ) : (
                    <div className="wbw-error-list" role="log" aria-label="错误记录">
                      {errorLog.map((entry) => (
                        <div key={entry.id} className="wbw-error-item">
                          <time className="wbw-record-time">{shortTime(entry.at)}</time>
                          <span>{entry.text}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            ) : null}
          </div>
        </section>
      </div>
    </div>
  )
}
