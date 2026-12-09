import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { getCopy } from './i18n'
import { LocaleProvider, useLocale } from './LocaleContext'
import type {
  Approval,
  CustomAgent,
  Harness,
  Locale,
  Mission,
  PlatformConfig,
  Project,
  Route,
  Run,
  RunState,
  Runner,
  Space,
  ThemeMode,
  TickerEvent,
  ToastMessage,
} from './types'
import {
  acceptEvidence as apiAcceptEvidence,
  apiErrorMessage,
  cancelRun as apiCancelRun,
  createAgent as apiCreateAgent,
  createMission as apiCreateMission,
  createSpace as apiCreateSpace,
  createSpaceTask as apiCreateSpaceTask,
  decideApproval as apiDecideApproval,
  updateSpace as apiUpdateSpace,
  deleteAgent as apiDeleteAgent,
  dispatchProjects as apiDispatchProjects,
  type CreateAgentPayload,
  type CreateSpacePayload,
  type CreateSpaceTaskPayload,
  type DispatchRunPayload,
  type UpdateAgentPayload,
  getBootstrap,
  getRun,
  guideRun as apiGuideRun,
  pauseRun as apiPauseRun,
  probeHarnesses,
  reassignRun as apiReassignRun,
  registerProject as apiRegisterProject,
  resetConfig as apiResetConfig,
  resumeRun as apiResumeRun,
  retryRun as apiRetryRun,
  saveConfig as apiSaveConfig,
  subscribeToEvents,
  unlockProject as apiUnlockProject,
  updateAgent as apiUpdateAgent,
  updateProject as apiUpdateProject,
} from './api'
import { CommandPalette } from './components/CommandPalette'
import { DesktopContextMenu } from './components/DesktopContextMenu'
import { DesktopTitleBar } from './components/DesktopTitleBar'
import { ConfirmProvider, useConfirm } from './components/ui/ConfirmDialog'
import { NewMissionDialog } from './components/NewMissionDialog'
import type { NewMissionPayload } from './components/NewMissionDialog'
import { NewSpaceDialog } from './components/NewSpaceDialog'
import { NewSpaceTaskDialog } from './components/NewSpaceTaskDialog'
import { RegisterProjectDialog } from './components/RegisterProjectDialog'
import type { RegisterProjectPayload } from './api'
import { DispatchRunDialog } from './components/DispatchRunDialog'
import { PageTabs } from './components/PageTabs'
import { PageErrorBoundary } from './components/PageErrorBoundary'
import { RunDrawer } from './components/RunDrawer'
import { Sidebar } from './components/Sidebar'
import { Toast } from './components/Toast'
import { Topbar } from './components/Topbar'
import {
  applyUiScale,
  desktopBridge,
  installDesktopShell,
  nextUiScale,
  notifyHuman,
  readStoredUiScale,
  resetUiScale,
} from './desktop'

// Route-level code splitting keeps the initial shell small. Heavy pages are
// fetched only when the operator enters that surface.
const CommandCenter = lazy(() =>
  import('./components/CommandCenter').then((module) => ({
    default: module.CommandCenter,
  })),
)
const AgentStudio = lazy(() =>
  import('./pages/AgentStudio').then((module) => ({ default: module.AgentStudio })),
)
const Artifacts = lazy(() =>
  import('./pages/Artifacts').then((module) => ({ default: module.Artifacts })),
)
const Approvals = lazy(() =>
  import('./pages/Approvals').then((module) => ({ default: module.Approvals })),
)
const Collaboration = lazy(() =>
  import('./pages/Collaboration').then((module) => ({
    default: module.Collaboration,
  })),
)
const Inbox = lazy(() =>
  import('./pages/Inbox').then((module) => ({ default: module.Inbox })),
)
const Missions = lazy(() =>
  import('./pages/Missions').then((module) => ({ default: module.Missions })),
)
const Spaces = lazy(() =>
  import('./pages/Spaces').then((module) => ({ default: module.Spaces })),
)
const Projects = lazy(() =>
  import('./pages/Projects').then((module) => ({ default: module.Projects })),
)
const Runs = lazy(() =>
  import('./pages/Runs').then((module) => ({ default: module.Runs })),
)
const Settings = lazy(() =>
  import('./pages/Settings').then((module) => ({ default: module.Settings })),
)

const activeRunStates = new Set<RunState>(['running', 'paused', 'waiting', 'blocked', 'queued'])
const terminalRunStates = new Set<RunState>(['passed', 'failed', 'canceled', 'completed'])
const retryableRunStates = new Set<RunState>(['blocked', 'failed', 'canceled'])
const reassignableRunStates = new Set<RunState>([
  'waiting',
  'blocked',
  'paused',
  'failed',
  'canceled',
  'queued',
])
const zhCopy = getCopy('zh')
const enCopy = getCopy('en')

type ShellToast = ToastMessage & {
  titleEn?: string
  detailEn?: string
}

function readStoredLocale(): Locale {
  try {
    return window.localStorage.getItem('relay.locale') === 'en' ? 'en' : 'zh'
  } catch {
    return 'zh'
  }
}

function readStoredTheme(): ThemeMode {
  try {
    return window.localStorage.getItem('relay.theme') === 'light' ? 'light' : 'dark'
  } catch {
    return 'dark'
  }
}

function truncate(value: string, limit: number) {
  return value.length > limit ? `${value.slice(0, limit - 1).trimEnd()}…` : value
}

const EMPTY_CONFIG: PlatformConfig = {
  autonomyLevel: 'approve-critical',
  oneWriterPerRepo: true,
  requireCrossReview: true,
  autoContextCapsule: true,
  worktreeRoot: '',
  branchTemplate: 'relay/{mission}/{project}/{task}/{runId}',
  liveSimulation: false,
  density: 'comfortable',
  motionMode: 'full',
  approvalTriggers: {
    lockRelease: true,
    contractChange: false,
    stagePromote: false,
    externalPush: false,
  },
  harnesses: [],
}

export default function App() {
  const [locale, setLocale] = useState<Locale>(readStoredLocale)

  useEffect(() => {
    document.documentElement.lang = locale === 'zh' ? 'zh-CN' : 'en'
    document.title = getCopy(locale).meta.documentTitle
  }, [locale])

  const handleLocaleChange = (nextLocale: Locale) => {
    setLocale(nextLocale)
    try {
      window.localStorage.setItem('relay.locale', nextLocale)
    } catch {
      // Local persistence is best-effort; the in-memory locale remains authoritative.
    }
  }

  return (
    <LocaleProvider locale={locale}>
      <ConfirmProvider>
        <AppShell onLocaleChange={handleLocaleChange} />
      </ConfirmProvider>
    </LocaleProvider>
  )
}

function AppShell({ onLocaleChange }: { onLocaleChange: (locale: Locale) => void }) {
  const { locale, t } = useLocale()
  const [route, setRoute] = useState<Route>('overview')
  const [theme, setTheme] = useState<ThemeMode>(readStoredTheme)
  const [theater, setTheater] = useState(false)
  const [missionList, setMissions] = useState<Mission[]>([])
  const [spaceList, setSpaces] = useState<Space[]>([])
  const [selectedSpaceId, setSelectedSpaceId] = useState('')
  const [runList, setRuns] = useState<Run[]>([])
  const [approvalList, setApprovals] = useState<Approval[]>([])
  const [projectList, setProjectList] = useState<Project[]>([])
  const [agentList, setAgents] = useState<CustomAgent[]>([])
  const [config, setConfig] = useState<PlatformConfig>(EMPTY_CONFIG)
  const [ticker, setTicker] = useState<TickerEvent[]>([])
  const [inboxCount, setInboxCount] = useState(0)
  const [selectedMissionId, setSelectedMissionId] = useState(() => {
    try {
      return window.localStorage.getItem('relay.missionId') ?? ''
    } catch {
      return ''
    }
  })
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null)
  const [runDetail, setRunDetail] = useState<Run | null>(null)
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [apiProblem, setApiProblem] = useState<{ zh: string; en: string } | null>(null)
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false)
  const [newMissionOpen, setNewMissionOpen] = useState(false)
  const [createSpaceOpen, setCreateSpaceOpen] = useState(false)
  const [createSpaceTaskOpen, setCreateSpaceTaskOpen] = useState(false)
  const [sidebarTaskSpaceId, setSidebarTaskSpaceId] = useState('')
  const [registerProjectOpen, setRegisterProjectOpen] = useState(false)
  const [dispatchRunOpen, setDispatchRunOpen] = useState(false)
  const [dispatchAgentId, setDispatchAgentId] = useState<string | undefined>(undefined)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [mobileNavOpen, setMobileNavOpen] = useState(false)
  const [toast, setToast] = useState<ShellToast | null>(null)
  const [uiScale, setUiScale] = useState(readStoredUiScale)
  const refreshTimerRef = useRef<number | null>(null)
  const refreshPromiseRef = useRef<Promise<void> | null>(null)
  const previousInboxRef = useRef(inboxCount)
  const confirm = useConfirm()

  const applyBootstrap = useCallback(
    (data: Awaited<ReturnType<typeof getBootstrap>>) => {
      const missions = [...data.missions].sort((left, right) =>
        (right.updated ?? '').localeCompare(left.updated ?? ''),
      )
      setMissions(missions)
      setRuns(data.runs)
      setApprovals(data.approvals)
      setProjectList(data.projects)
      setConfig(data.config)
      setTicker(data.ticker)
      setInboxCount(data.inbox?.length ?? 0)
      if (data.agents) setAgents(data.agents)
      if (data.spaces) {
        setSpaces(data.spaces)
        setSelectedSpaceId((current) => {
          if (data.spaces!.some((space) => space.id === current)) return current
          return data.spaces![0]?.id ?? ''
        })
      }
      setSelectedMissionId((current) => {
        if (missions.some((mission) => mission.id === current)) return current
        let stored = ''
        try {
          stored = window.localStorage.getItem('relay.missionId') ?? ''
        } catch {
          stored = ''
        }
        if (missions.some((mission) => mission.id === stored)) return stored
        return missions[0]?.id ?? ''
      })
      setSelectedRunId((current) =>
        current && data.runs.some((run) => run.id === current) ? current : null,
      )
    },
    [],
  )

  const refreshAll = useCallback(
    async (quiet = false): Promise<void> => {
      if (refreshPromiseRef.current) return refreshPromiseRef.current

      const task = (async () => {
        setRefreshing(true)
        try {
          const data = await getBootstrap()
          applyBootstrap(data)
          setApiProblem(null)
        } catch (error) {
          const problem = {
            zh: apiErrorMessage(error, 'zh'),
            en: apiErrorMessage(error, 'en'),
          }
          setApiProblem(problem)
          if (!quiet) {
            setToast({
              title: '控制平面连接失败',
              titleEn: 'Control-plane connection failed',
              detail: problem.zh,
              detailEn: problem.en,
            })
          }
        } finally {
          setLoading(false)
          setRefreshing(false)
          refreshPromiseRef.current = null
        }
      })()

      refreshPromiseRef.current = task
      return task
    },
    [applyBootstrap],
  )

  useEffect(() => {
    void refreshAll()
  }, [refreshAll])

  const hasActiveRuns = runList.some((run) => activeRunStates.has(run.state))
  useEffect(() => {
    if (!hasActiveRuns) return
    // Run patches update rows immediately; this slower sweep refreshes mission
    // status, inbox and approval projections while work is still in flight.
    const timer = window.setInterval(() => void refreshAll(true), 8_000)
    return () => window.clearInterval(timer)
  }, [hasActiveRuns, refreshAll])

  useEffect(() => {
    if (!selectedMissionId) return
    try {
      window.localStorage.setItem('relay.missionId', selectedMissionId)
    } catch {
      // Local persistence is best-effort.
    }
  }, [selectedMissionId])

  useEffect(() => {
    if (!drawerOpen || !selectedRunId) {
      setRunDetail(null)
      return
    }
    let cancelled = false
    // Bootstrap carries run summaries; the drawer needs the full prompt,
    // event history and raw log tail only for the one run being inspected.
    void getRun(selectedRunId)
      .then((detail) => {
        if (!cancelled) setRunDetail(detail)
      })
      .catch(() => {
        if (!cancelled) setRunDetail(null)
      })
    return () => {
      cancelled = true
    }
  }, [drawerOpen, selectedRunId])

  useEffect(() => {
    document.documentElement.dataset.theme = theme
    try {
      window.localStorage.setItem('relay.theme', theme)
    } catch {
      // Theme persistence is best-effort.
    }
  }, [theme])

  const handleToggleTheme = () => {
    setTheme((current) => (current === 'dark' ? 'light' : 'dark'))
  }

  const handleToggleTheater = () => {
    setTheater((current) => {
      if (!current) {
        setRoute('overview')
        setCommandPaletteOpen(false)
        setDispatchRunOpen(false)
      }
      return !current
    })
  }

  useEffect(() => {
    const scheduleRefresh = (delay: number) => {
      if (refreshTimerRef.current !== null) {
        window.clearTimeout(refreshTimerRef.current)
      }
      refreshTimerRef.current = window.setTimeout(() => {
        refreshTimerRef.current = null
        void refreshAll(true)
      }, delay)
    }

    const unsubscribe = subscribeToEvents({
      onEvent: (type, payload) => {
        // Raw log chunks are consumed by the RunDrawer. High-frequency run
        // patches are applied in place; only structural events trigger a
        // bootstrap, and even then with a much longer debounce.
        if (type === 'run.log.chunk') return
        if (type === 'run.updated') {
          const event = payload as {
            runId?: string
            patch?: Partial<Run> & { state?: RunState }
          }
          if (event.runId && event.patch) {
            const patch = event.patch
            const runId = event.runId
            setRuns((current) =>
              current.map((run) =>
                run.id === runId
                  ? {
                      ...run,
                      ...patch,
                      ...(patch.state ? { state: patch.state } : {}),
                    }
                  : run,
              ),
            )
            return
          }
        }
        if (type === 'run.event.appended') {
          const event = payload as {
            runId?: string
            event?: { text?: string; textEn?: string }
          }
          if (event.runId && event.event?.text) {
            setRuns((current) =>
              current.map((run) =>
                run.id === event.runId
                  ? {
                      ...run,
                      lastEvent: event.event!.text!,
                      lastEventEn: event.event!.textEn ?? event.event!.text!,
                      currentActivity: event.event!.text!,
                      currentActivityEn: event.event!.textEn ?? event.event!.text!,
                    }
                  : run,
              ),
            )
            return
          }
        }
        if (type === 'run.step.updated' || type === 'run.diff.updated') {
          // The drawer owns these; list rows do not render them.
          return
        }
        scheduleRefresh(900)
      },
      onOpen: () => {
        // Reconnects may miss transient events (including log chunks) and the
        // server may have restarted while the console stayed open.
        scheduleRefresh(150)
      },
    })

    return () => {
      unsubscribe()
      if (refreshTimerRef.current !== null) {
        window.clearTimeout(refreshTimerRef.current)
        refreshTimerRef.current = null
      }
    }
  }, [refreshAll])

  const selectedSpace = spaceList.find((space) => space.id === selectedSpaceId)
  // Tasks are always read through their space. A task created before spaces
  // existed remains visible only when no space is selected.
  const scopedMissions = selectedSpace
    ? missionList.filter((mission) => mission.spaceId === selectedSpace.id)
    : missionList.filter((mission) => !mission.spaceId)
  const selectedMission =
    scopedMissions.find((mission) => mission.id === selectedMissionId) ??
    scopedMissions[0] ??
    (selectedSpace ? undefined : missionList.find((mission) => mission.id === selectedMissionId) ?? missionList[0])
  const selectedRun =
    selectedRunId && selectedMission
      ? runList.find(
          (run) => run.id === selectedRunId && run.missionId === selectedMission.id,
        )
      : undefined
  const drawerRun =
    selectedRun && runDetail?.id === selectedRun.id
      ? {
          ...selectedRun,
          ...runDetail,
          // Keep list-maintained projections current while retaining fields
          // that only the detail endpoint returns.
          state: selectedRun.state,
          phase: selectedRun.phase,
          phaseEn: selectedRun.phaseEn,
          currentActivity: selectedRun.currentActivity,
          currentActivityEn: selectedRun.currentActivityEn,
          lastEvent: selectedRun.lastEvent,
          lastEventEn: selectedRun.lastEventEn,
          elapsedSeconds: selectedRun.elapsedSeconds,
          result: {
            ...selectedRun.result,
            rawLogs: runDetail.result.rawLogs,
          },
        }
      : selectedRun
  const selectedProject = drawerRun
    ? projectList.find((project) => project.id === drawerRun.projectId)
    : undefined
  const pendingApprovals = approvalList.filter((approval) => approval.state === 'pending')
  const allArtifacts = useMemo(
    () => runList.flatMap((run) => run.evidence.artifacts),
    [runList],
  )

  const sidebarRunners: Runner[] = config.harnesses.map((harness) => ({
    harness: harness.harness,
    status: harness.enabled ? harness.status : 'offline',
    latency: `${harness.latencyMs} ms`,
    queue: harness.queue,
  }))

  const topbarContext =
    drawerOpen && selectedRun
      ? `${selectedSpace?.code ?? 'LEGACY'} · ${selectedRun.projectCode} · ${selectedRun.id}`
      : route === 'runs' && selectedRun
        ? `${selectedSpace?.code ?? 'LEGACY'} · ${selectedRun.projectCode} · ${selectedRun.id}`
        : selectedMission
          ? `${selectedSpace?.code ?? 'LEGACY'} / ${selectedMission.code}`
          : selectedSpace?.code
  const activeRunCount = runList.filter((run) =>
    activeRunStates.has(run.state),
  ).length

  useEffect(() => {
    if (!toast) return
    const timer = window.setTimeout(() => setToast(null), 5000)
    return () => window.clearTimeout(timer)
  }, [toast])

  useEffect(() => {
    applyUiScale(uiScale)
  }, [uiScale])

  useEffect(
    () =>
      installDesktopShell({
        onFind: () => {
          setCommandPaletteOpen(true)
          setNewMissionOpen(false)
          setMobileNavOpen(false)
        },
        onZoomIn: () => setUiScale((current) => nextUiScale(current, 1)),
        onZoomOut: () => setUiScale((current) => nextUiScale(current, -1)),
        onZoomReset: () => setUiScale(resetUiScale()),
      }),
    [],
  )

  useEffect(() => {
    let timer: number | null = null
    const handleScroll = (event: Event) => {
      const target =
        event.target === document ? document.documentElement : event.target
      if (!(target instanceof HTMLElement)) return
      target.classList.add('is-scrolling')
      if (timer !== null) window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        target.classList.remove('is-scrolling')
        timer = null
      }, 700)
    }
    document.addEventListener('scroll', handleScroll, true)
    return () => {
      document.removeEventListener('scroll', handleScroll, true)
      if (timer !== null) window.clearTimeout(timer)
    }
  }, [])

  useEffect(() => {
    const previous = previousInboxRef.current
    previousInboxRef.current = inboxCount
    if (inboxCount > previous && document.visibilityState === 'hidden') {
      notifyHuman(
        t('RELAY 需要人工裁决', 'RELAY needs a human decision'),
        t(
          `${inboxCount - previous} 项新的待确认事项已进入收件箱。`,
          `${inboxCount - previous} new decision${inboxCount - previous === 1 ? '' : 's'} entered the inbox.`,
        ),
      )
    }
  }, [inboxCount, t])

  const requestDesktopClose = async () => {
    const bridge = desktopBridge()
    if (!bridge) return
    if (bridge.confirmClose) {
      if (!(await bridge.confirmClose())) return
    } else if (activeRunStates.size > 0) {
      const active = runList.filter((run) => activeRunStates.has(run.state)).length
      if (active > 0) {
        const confirmed = await confirm({
          title: t('仍有运行中的节点', 'Runs are still active'),
          body: t(
            `关闭窗口会结束当前界面；${active} 个活动节点可能继续在后台运行。确定关闭吗？`,
            `Closing the window ends this console; ${active} active run${active === 1 ? '' : 's'} may continue in the background. Close anyway?`,
          ),
          confirmLabel: t('关闭窗口', 'Close window'),
          cancelLabel: t('继续查看', 'Keep watching'),
          danger: true,
        })
        if (!confirmed) return
      }
    }
    bridge.close()
  }

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) return

      const target = event.target
      const isEditable =
        target instanceof HTMLElement &&
        Boolean(target.closest('input, textarea, select, [contenteditable="true"]'))

      if (
        event.shiftKey &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        event.key.toLowerCase() === 'f' &&
        !isEditable
      ) {
        event.preventDefault()
        setTheater((current) => {
          if (!current) {
            setRoute('overview')
            setCommandPaletteOpen(false)
            setDispatchRunOpen(false)
          }
          return !current
        })
        return
      }

      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        setCommandPaletteOpen(true)
        setNewMissionOpen(false)
        setMobileNavOpen(false)
        return
      }

      if (event.key !== 'Escape') return

      if (commandPaletteOpen) {
        event.preventDefault()
        setCommandPaletteOpen(false)
      } else if (newMissionOpen) {
        event.preventDefault()
        setNewMissionOpen(false)
      } else if (registerProjectOpen) {
        event.preventDefault()
        setRegisterProjectOpen(false)
      } else if (dispatchRunOpen) {
        event.preventDefault()
        setDispatchRunOpen(false)
      } else if (drawerOpen) {
        event.preventDefault()
        setDrawerOpen(false)
      } else if (mobileNavOpen) {
        event.preventDefault()
        setMobileNavOpen(false)
      } else if (theater) {
        event.preventDefault()
        setTheater(false)
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [
    commandPaletteOpen,
    dispatchRunOpen,
    drawerOpen,
    mobileNavOpen,
    newMissionOpen,
    registerProjectOpen,
    theater,
  ])

  const handleNavigate = (nextRoute: Route) => {
    setRoute(nextRoute)
    setCommandPaletteOpen(false)
    setMobileNavOpen(false)
    setDrawerOpen(false)
  }

  const handleOpenRun = (runId: string) => {
    const run = runList.find((candidate) => candidate.id === runId)
    if (!run) return

    setSelectedRunId(run.id)
    setSelectedMissionId(run.missionId)
    const runMission = missionList.find((mission) => mission.id === run.missionId)
    setSelectedSpaceId(runMission?.spaceId ?? '')
    setDrawerOpen(true)
    setCommandPaletteOpen(false)
    setNewMissionOpen(false)
    setMobileNavOpen(false)
  }

  const handleOpenPalette = () => {
    setCommandPaletteOpen(true)
    setNewMissionOpen(false)
    setMobileNavOpen(false)
  }

  const handleOpenNewMission = () => {
    setCommandPaletteOpen(false)
    setDrawerOpen(false)
    setMobileNavOpen(false)
    // Once a collaboration space exists, new work must be created inside a
    // space so it inherits the repository roster and coordinator.
    if (spaceList.length > 0) {
      const target = selectedSpace ?? spaceList[0]
      setSidebarTaskSpaceId(target.id)
      setCreateSpaceTaskOpen(true)
      return
    }
    setNewMissionOpen(true)
  }

  const handleOpenMission = (missionId: string) => {
    const mission = missionList.find((item) => item.id === missionId)
    setSelectedMissionId(missionId)
    setSelectedSpaceId(mission?.spaceId ?? '')
    setSelectedRunId(null)
    setDrawerOpen(false)
    setCommandPaletteOpen(false)
    setMobileNavOpen(false)
    setRoute('collaboration')
  }

  const handleSelectMission = (missionId: string) => {
    const mission = missionList.find((item) => item.id === missionId)
    setSelectedMissionId(missionId)
    setSelectedSpaceId(mission?.spaceId ?? '')
    setSelectedRunId((currentId) => {
      const currentRun = runList.find((run) => run.id === currentId)
      if (currentRun?.missionId === missionId) return currentId

      const nextRun =
        runList.find(
          (run) => run.missionId === missionId && activeRunStates.has(run.state),
        ) ?? runList.find((run) => run.missionId === missionId)

      return nextRun?.id ?? null
    })
    setDrawerOpen(false)
  }

  const showActionError = (title: string, titleEn: string, error: unknown) => {
    setToast({
      title,
      titleEn,
      detail: apiErrorMessage(error, 'zh'),
      detailEn: apiErrorMessage(error, 'en'),
    })
  }

  const handleGuide = async (runId: string, message: string) => {
    const cleanMessage = message.trim()
    if (!cleanMessage) return
    try {
      await apiGuideRun(runId, cleanMessage)
      setToast({
        title: `引导已发送至 ${runId}`,
        titleEn: `Guidance sent to ${runId}`,
        detail: truncate(cleanMessage, 140),
        detailEn: truncate(cleanMessage, 140),
      })
      await refreshAll(true)
    } catch (error) {
      showActionError('引导发送失败', 'Guidance rejected', error)
    }
  }

  const handleTogglePause = async (runId: string) => {
    const run = runList.find((candidate) => candidate.id === runId)
    if (!run) return
    if (!run.capabilities.includes('pause') || !['running', 'paused'].includes(run.state)) {
      setToast({
        title: '暂停操作不可用',
        titleEn: 'Pause unavailable',
        detail: `${run.id} 当前为${zhCopy.states.run[run.state]}，其执行引擎不支持运行中暂停。`,
        detailEn: `${run.id} is ${enCopy.states.run[run.state].toLowerCase()} and its harness does not support in-run pause.`,
      })
      return
    }
    try {
      if (run.state === 'paused') {
        await apiResumeRun(runId)
      } else {
        await apiPauseRun(runId, '操作员从控制平面暂停。')
      }
      await refreshAll(true)
    } catch (error) {
      showActionError('暂停/恢复失败', 'Pause/resume rejected', error)
    }
  }

  const handleCancel = async (runId: string) => {
    const run = runList.find((candidate) => candidate.id === runId)
    if (!run || terminalRunStates.has(run.state)) return
    try {
      await apiCancelRun(runId, '操作员从控制平面终止。')
      setToast({
        title: `${runId} 已终止`,
        titleEn: `${runId} canceled`,
        detail: '运行进程已终止，日志与已有产物均被保留。',
        detailEn: 'The process was stopped and its logs and artifacts were preserved.',
      })
      await refreshAll(true)
    } catch (error) {
      showActionError('终止失败', 'Cancel rejected', error)
    }
  }

  const handleDecide = async (
    approvalId: string,
    decision: 'approved' | 'rejected',
  ) => {
    try {
      await apiDecideApproval(approvalId, decision)
      setToast({
        title: `${approvalId} ${decision === 'approved' ? '已批准' : '已驳回'}`,
        titleEn: `${approvalId} ${decision === 'approved' ? 'approved' : 'rejected'}`,
        detail: '审批状态、运行状态与写锁已完成事务联动。',
        detailEn: 'Approval, run state, and writer lock were reconciled atomically.',
      })
      await refreshAll(true)
    } catch (error) {
      showActionError('审批裁决失败', 'Approval decision failed', error)
    }
  }

  const handleRetry = async (runId: string) => {
    const run = runList.find((candidate) => candidate.id === runId)
    if (!run || !retryableRunStates.has(run.state)) return
    try {
      await apiRetryRun(runId)
      setToast({
        title: `${runId} 已开始重试`,
        titleEn: `${runId} retry started`,
        detail: '新尝试已入队，此前事件与产物仍保留。',
        detailEn: 'A fresh attempt was queued; prior events and artifacts are retained.',
      })
      await refreshAll(true)
    } catch (error) {
      showActionError('重试失败', 'Retry rejected', error)
    }
  }

  const handleReassign = async (runId: string, harness: Harness) => {
    const run = runList.find((candidate) => candidate.id === runId)
    if (!run || !reassignableRunStates.has(run.state) || run.harness === harness) return
    try {
      await apiReassignRun(runId, harness)
      setToast({
        title: `${runId} 已切换至 ${harness}`,
        titleEn: `${runId} reassigned to ${harness}`,
        detail: '执行引擎与上下文胶囊已交接。',
        detailEn: 'Harness and handoff capsule were updated.',
      })
      await refreshAll(true)
    } catch (error) {
      showActionError('切换执行引擎失败', 'Harness reassignment failed', error)
    }
  }

  const handleAcceptEvidence = async (runId: string) => {
    try {
      await apiAcceptEvidence(runId, '操作员从控制平面验收。')
      setToast({
        title: `${runId} 证据已验收`,
        titleEn: `${runId} evidence accepted`,
        detail: '通过测试与代码变更已记录为验收检查点。',
        detailEn: 'Passing tests and code changes were recorded as the acceptance checkpoint.',
      })
      await refreshAll(true)
    } catch (error) {
      showActionError('证据验收失败', 'Evidence acceptance failed', error)
    }
  }

  const handleCreateMission = async (payload: NewMissionPayload) => {
    const mission = await apiCreateMission({
      name: payload.name,
      owner: payload.owner.trim() || t('陈玛雅', 'Maya Chen'),
      projectIds: payload.projectIds,
      brief: payload.brief.trim() || payload.name,
    })
    setSelectedMissionId(mission.id)
    setSelectedSpaceId('')
    setSelectedRunId(null)
    setDrawerOpen(false)
    setNewMissionOpen(false)
    setRoute('missions')
    await refreshAll(true)
    setToast({
      title: '协作任务已创建',
      titleEn: 'Mission created',
      detail: `${mission.name} 已写入控制平面，可继续派发运行。`,
      detailEn: `${mission.nameEn || mission.name} was persisted and is ready for dispatch.`,
    })
  }

  const handleCreateSpace = async (payload: CreateSpacePayload) => {
    const space = await apiCreateSpace(payload)
    setSelectedSpaceId(space.id)
    setSelectedMissionId('')
    setRoute('spaces')
    await refreshAll(true)
    setToast({
      title: `协作空间「${space.name}」已创建`,
      titleEn: `Space "${space.nameEn || space.name}" created`,
      detail: `${space.projectIds.length} 个仓库已加入协作清单。`,
      detailEn: `${space.projectIds.length} repositories joined the collaboration roster.`,
    })
  }

  const handleCreateSpaceFromSidebar = async (payload: CreateSpacePayload) => {
    await handleCreateSpace(payload)
    setCreateSpaceOpen(false)
  }

  const handleUpdateSpace = async (
    spaceId: string,
    payload: CreateSpacePayload,
  ) => {
    const space = await apiUpdateSpace(spaceId, payload)
    await refreshAll(true)
    setToast({
      title: `协作空间「${space.name}」已更新`,
      titleEn: `Space "${space.nameEn || space.name}" updated`,
      detail: '仓库清单变更只影响之后创建的任务。',
      detailEn: 'Roster changes apply to tasks created from now on.',
    })
  }

  const handleCreateSpaceTask = async (
    spaceId: string,
    payload: CreateSpaceTaskPayload,
  ) => {
    const mission = await apiCreateSpaceTask(spaceId, payload)
    setSelectedMissionId(mission.id)
    setSelectedSpaceId(spaceId)
    setSelectedRunId(null)
    setDrawerOpen(false)
    setRoute('collaboration')
    await refreshAll(true)
    setToast({
      title: `任务「${mission.name}」已创建`,
      titleEn: `Task "${mission.nameEn || mission.name}" created`,
      detail: '协调员正在分发仓库分析；各仓库将自行判断是否参与与对接。',
      detailEn:
        'The coordinator is fanning out repository analysis; each repository decides involvement and interfaces.',
    })
  }

  const handleCreateSpaceTaskFromSidebar = async (
    spaceId: string,
    payload: CreateSpaceTaskPayload,
  ) => {
    await handleCreateSpaceTask(spaceId, payload)
    setCreateSpaceTaskOpen(false)
  }

  const handleSelectSpace = (spaceId: string) => {
    setSelectedSpaceId(spaceId)
    const nextMission = missionList.find((mission) => mission.spaceId === spaceId)
    setSelectedMissionId(nextMission?.id ?? '')
    setSelectedRunId(null)
    setDrawerOpen(false)
    setRoute('spaces')
  }

  const handleDispatchRun = async (payload: DispatchRunPayload) => {
    if (!selectedMission) {
      throw new Error('请先选择一个协作任务。')
    }
    const result = await apiDispatchProjects(selectedMission.id, payload)
    setDispatchRunOpen(false)
    const first = result.runs[0]
    if (first) {
      setSelectedRunId(first.id)
      setSelectedMissionId(first.missionId)
      setDrawerOpen(true)
    }
    await refreshAll(true)
    setToast({
      title: `${result.runs.length} 个仓库已接收协作回合`,
      titleEn: `${result.runs.length} repositories received a turn`,
      detail: result.errors.length
        ? `另有 ${result.errors.length} 个仓库派发失败：${result.errors
            .map((item) => item.projectId)
            .join('、')}`
        : '多仓库回合已创建，写锁可用时立即启动。',
      detailEn: result.errors.length
        ? `${result.errors.length} repositories failed to dispatch: ${result.errors
            .map((item) => item.projectId)
            .join(', ')}`
        : 'Multi-repository turns were created and will start when writer locks are available.',
    })
  }

  const handleRegisterProject = async (payload: RegisterProjectPayload) => {
    const project = await apiRegisterProject(payload)
    setRegisterProjectOpen(false)
    await refreshAll(true)
    setToast({
      title: '仓库已注册',
      titleEn: 'Repository registered',
      detail: `${project.code} · ${project.path}`,
      detailEn: `${project.code} · ${project.path}`,
    })
  }

  const handleSaveConfig = async (nextConfig: PlatformConfig) => {
    try {
      const saved = await apiSaveConfig(nextConfig)
      setConfig(saved)
      setToast({
        title: '平台配置已保存',
        titleEn: 'Platform config saved',
        detail: '后端已应用新的引擎、并发与工作区策略。',
        detailEn: 'The backend applied the new harness, concurrency, and workspace policy.',
      })
      await refreshAll(true)
      return true
    } catch (error) {
      showActionError('配置保存失败', 'Config save failed', error)
      return false
    }
  }

  const handleResetConfig = async () => {
    try {
      const reset = await apiResetConfig()
      setConfig(reset)
      setToast({
        title: '已恢复默认配置',
        titleEn: 'Default config restored',
        detail: '后端配置已重置。',
        detailEn: 'Backend configuration was reset.',
      })
      await refreshAll(true)
      return true
    } catch (error) {
      showActionError('配置重置失败', 'Config reset failed', error)
      return false
    }
  }

  const handleProbe = async (target: Harness | 'all'): Promise<boolean> => {
    try {
      const payload = await probeHarnesses(target === 'all' ? undefined : target)
      if ('harnesses' in payload) {
        setConfig((current) => ({ ...current, harnesses: payload.harnesses }))
      } else {
        const probed = payload.harness
        setConfig((current) => ({
          ...current,
          harnesses: current.harnesses.map((item) =>
            item.harness === probed.harness ? probed : item,
          ),
        }))
      }
      await refreshAll(true)
      return true
    } catch (error) {
      showActionError('能力探针失败', 'Harness probe failed', error)
      return false
    }
  }

  const handleProjectRoutingChange = async (
    projectId: string,
    patch: Partial<
      Pick<Project, 'allowedHarnesses' | 'autoCrossReview' | 'worktreeRoot'> & {
        agentId: string | null
      }
    >,
  ) => {
    setProjectList((current) =>
      current.map((project) => {
        if (project.id !== projectId) return project
        const next: Project = { ...project }
        if (patch.allowedHarnesses !== undefined) next.allowedHarnesses = patch.allowedHarnesses
        if (patch.autoCrossReview !== undefined) next.autoCrossReview = patch.autoCrossReview
        if (patch.worktreeRoot !== undefined) next.worktreeRoot = patch.worktreeRoot
        if (patch.agentId !== undefined) {
          if (patch.agentId === null) delete next.agentId
          else next.agentId = patch.agentId
        }
        return next
      }),
    )
    try {
      const updated = await apiUpdateProject(projectId, patch)
      setProjectList((current) =>
        current.map((project) => (project.id === projectId ? updated : project)),
      )
    } catch (error) {
      await refreshAll(true)
      showActionError('仓库路由保存失败', 'Project routing update failed', error)
    }
  }

  const handleUnlockProject = async (projectId: string) => {
    try {
      const result = await apiUnlockProject(projectId, {
        force: true,
        reason: '操作员从仓库注册表申请强制释放写锁。',
      })
      await refreshAll(true)
      setToast(
        result.approvalCreated
          ? {
              title: '已创建解锁审批',
              titleEn: 'Unlock approval created',
              detail: `运行 ${result.project.writerLock ?? ''} 持有写锁，审批通过后释放。`,
              detailEn: `Run ${result.project.writerLock ?? ''} holds the lock; it will release after approval.`,
            }
          : {
              title: '仓库写锁已释放',
              titleEn: 'Writer lock released',
              detail: result.project.code,
              detailEn: result.project.code,
            },
      )
    } catch (error) {
      showActionError('写锁释放失败', 'Writer lock release failed', error)
    }
  }

  const handleOpenRegisterProject = () => {
    setRegisterProjectOpen(true)
    setCommandPaletteOpen(false)
    setNewMissionOpen(false)
    setDrawerOpen(false)
    setMobileNavOpen(false)
  }

  const handleOpenDispatchRun = (agentId?: string) => {
    setDispatchAgentId(agentId)
    setDispatchRunOpen(true)
    setCommandPaletteOpen(false)
    setNewMissionOpen(false)
    setDrawerOpen(false)
    setMobileNavOpen(false)
  }

  const handleCreateAgent = async (payload: CreateAgentPayload) => {
    const agent = await apiCreateAgent(payload)
    await refreshAll(true)
    setToast({
      title: `Agent「${agent.name}」已创建`,
      titleEn: `Agent "${agent.nameEn || agent.name}" created`,
      detail: '档案已加入可复用名册，可在指挥台直接派发。',
      detailEn: 'The profile joined the reusable roster and can be dispatched from the command center.',
    })
  }

  const handleUpdateAgent = async (agentId: string, patch: UpdateAgentPayload) => {
    const agent = await apiUpdateAgent(agentId, patch)
    await refreshAll(true)
    if (typeof patch.enabled === 'boolean') {
      setToast({
        title: `${agent.name} 已${agent.enabled ? '启用' : '停用'}`,
        titleEn: `${agent.nameEn || agent.name} ${agent.enabled ? 'enabled' : 'disabled'}`,
        detail: agent.enabled
          ? '该档案已可被派发与线程绑定。'
          : '已有运行保留快照，新派发会返回 AGENT_DISABLED。',
        detailEn: agent.enabled
          ? 'The profile is selectable for dispatch and thread binding.'
          : 'Existing runs keep snapshots; new dispatches return AGENT_DISABLED.',
      })
    }
  }

  const handleDeleteAgent = async (agentId: string) => {
    await apiDeleteAgent(agentId)
    await refreshAll(true)
    setToast({
      title: 'Agent 档案已删除',
      titleEn: 'Agent profile deleted',
      detail: '历史运行快照与线程绑定已按后端规则处理。',
      detailEn: 'Historical run snapshots and thread bindings were handled by the backend.',
    })
  }

  const renderPage = () => {
    if (route === 'overview') {
      return (
        <CommandCenter
          mission={selectedMission}
          runs={runList}
          projects={projectList}
          approvals={approvalList}
          inboxCount={inboxCount}
          ticker={ticker}
          agents={agentList}
          theater={theater}
          onToggleTheater={handleToggleTheater}
          onNavigate={handleNavigate}
          onOpenRun={handleOpenRun}
          onNewMission={handleOpenNewMission}
          onDispatch={(agentId) => handleOpenDispatchRun(agentId)}
        />
      )
    }

    if (route === 'spaces') {
      return (
        <Spaces
          spaces={spaceList}
          projects={projectList}
          missions={missionList}
          agents={agentList}
          runs={runList}
          selectedSpaceId={selectedSpaceId}
          onSelectSpace={handleSelectSpace}
          onCreateSpace={handleCreateSpace}
          onUpdateSpace={handleUpdateSpace}
          onCreateTask={handleCreateSpaceTask}
          onOpenMission={handleOpenMission}
        />
      )
    }

    if (route === 'agents') {
      return (
        <AgentStudio
          agents={agentList}
          onCreate={handleCreateAgent}
          onUpdate={handleUpdateAgent}
          onDelete={handleDeleteAgent}
        />
      )
    }

    if (route === 'missions') {
      return (
        <Missions
          missions={scopedMissions}
          projects={projectList}
          space={selectedSpace}
          selectedMissionId={selectedMission?.id ?? ''}
          runs={runList}
          onSelectMission={handleSelectMission}
          onOpenRun={handleOpenRun}
          onNewMission={handleOpenNewMission}
          onDispatchRun={() => handleOpenDispatchRun()}
        />
      )
    }

    if (route === 'runs') {
      return <Runs runs={runList} onOpenRun={handleOpenRun} />
    }

    if (route === 'collaboration') {
      return (
        <Collaboration
          missions={scopedMissions}
          projects={projectList}
          space={selectedSpace}
          selectedMissionId={selectedMission?.id ?? ''}
          runs={runList}
          agents={agentList}
          onSelectMission={handleSelectMission}
          onOpenRun={handleOpenRun}
          onBackToSpace={() => handleNavigate('spaces')}
          onChanged={() => refreshAll(true)}
        />
      )
    }

    if (route === 'artifacts') {
      return (
        <Artifacts
          artifacts={allArtifacts}
          projects={projectList}
          runs={runList}
          onOpenRun={handleOpenRun}
        />
      )
    }

    if (route === 'approvals') {
      return (
        <Approvals
          approvals={approvalList}
          runs={runList}
          onDecide={handleDecide}
          onOpenRun={handleOpenRun}
        />
      )
    }

    if (route === 'inbox') {
      return (
        <Inbox
          onOpenMission={handleOpenMission}
          onChanged={() => void refreshAll(true)}
        />
      )
    }

    if (route === 'projects') {
      return (
        <Projects
          projects={projectList}
          runs={runList}
          agents={agentList}
          onOpenRun={handleOpenRun}
          onUnlockProject={handleUnlockProject}
          onRegisterProject={handleOpenRegisterProject}
          onBindAgent={async (projectId, agentId) => {
            await handleProjectRoutingChange(projectId, { agentId })
          }}
        />
      )
    }

    return (
      <Settings
        config={config}
        projects={projectList}
        locale={locale}
        onConfigChange={setConfig}
        onSaveConfig={handleSaveConfig}
        onResetConfig={handleResetConfig}
        onProbe={handleProbe}
        onProjectRoutingChange={handleProjectRoutingChange}
        onLocaleChange={onLocaleChange}
        onToast={setToast}
      />
    )
  }

  const localizedToastTitle = toast
    ? locale === 'zh'
      ? toast.title
      : toast.titleEn ?? toast.title
    : ''
  const localizedToastDetail = toast
    ? locale === 'zh'
      ? toast.detail
      : toast.detailEn ?? toast.detail
    : undefined

  return (
    <>
      <a className="skip-link" href="#main-content">
        {t('跳至主要内容', 'Skip to main content')}
      </a>

      <div
        className="app-shell"
        data-density={config.density}
        data-motion={config.motionMode}
        data-theme={theme}
        data-theater={theater ? 'true' : undefined}
      >
        <DesktopTitleBar
          activeRuns={activeRunCount}
          onRequestClose={() => void requestDesktopClose()}
        />
        <Sidebar
          route={route}
          missions={missionList}
          missionsWithoutSpace={missionList.filter((mission) => !mission.spaceId)}
          spaces={spaceList}
          selectedSpaceId={selectedSpaceId}
          selectedMissionId={selectedMission?.id ?? ''}
          approvalsCount={pendingApprovals.length}
          inboxCount={inboxCount}
          activeRuns={activeRunCount}
          runners={sidebarRunners}
          mobileOpen={mobileNavOpen}
          onNavigate={handleNavigate}
          onSelectMission={handleSelectMission}
          onSelectSpace={handleSelectSpace}
          onCreateSpace={() => setCreateSpaceOpen(true)}
          onCreateTask={(spaceId) => {
            setSidebarTaskSpaceId(spaceId)
            setCreateSpaceTaskOpen(true)
          }}
          onCloseMobile={() => setMobileNavOpen(false)}
        />

        <div className="app-frame">
          <Topbar
            route={route}
            context={topbarContext}
            inboxCount={inboxCount}
            theme={theme}
            theater={theater}
            onOpenInbox={() => handleNavigate('inbox')}
            onOpenPalette={handleOpenPalette}
            onNewMission={handleOpenNewMission}
            onOpenMobileNav={() => setMobileNavOpen(true)}
            onLocaleChange={onLocaleChange}
            onToggleTheme={handleToggleTheme}
            onToggleTheater={handleToggleTheater}
          />

          <PageTabs
            route={route}
            approvalsCount={pendingApprovals.length}
            inboxCount={inboxCount}
            activeRuns={activeRunCount}
            onNavigate={handleNavigate}
          />

          <main
            className="app-main"
            id="main-content"
            tabIndex={-1}
            aria-busy={loading || refreshing}
          >
            {loading ? (
              <div className="control-banner control-banner--loading" role="status">
                <span className="dot dot--online" aria-hidden="true" />
                <span>{t('正在连接本机控制平面…', 'Connecting to the local control plane…')}</span>
              </div>
            ) : apiProblem ? (
              <div className="control-banner control-banner--error" role="alert">
                <span>{locale === 'zh' ? apiProblem.zh : apiProblem.en}</span>
                <button
                  type="button"
                  className="button button--ghost button--sm"
                  onClick={() => void refreshAll()}
                >
                  {t('重试连接', 'Retry')}
                </button>
              </div>
            ) : null}
            <PageErrorBoundary key={route} resetKey={route}>
              <Suspense
                fallback={
                  <div
                    className="control-banner control-banner--loading page-suspense"
                    data-testid="page-loading"
                    role="status"
                  >
                    <span className="dot dot--online" aria-hidden="true" />
                    <span>{t('正在载入页面…', 'Loading page…')}</span>
                  </div>
                }
              >
                {renderPage()}
              </Suspense>
            </PageErrorBoundary>
          </main>
        </div>
      </div>

      {toast ? (
        <Toast
          title={localizedToastTitle}
          detail={localizedToastDetail}
          onClose={() => setToast(null)}
        />
      ) : null}

      <DesktopContextMenu />

      <RunDrawer
        open={drawerOpen}
        run={drawerRun ?? null}
        project={selectedProject}
        onClose={() => setDrawerOpen(false)}
        onGuide={handleGuide}
        onTogglePause={handleTogglePause}
        onCancel={handleCancel}
        onRetry={handleRetry}
        onReassign={handleReassign}
        onAcceptEvidence={handleAcceptEvidence}
        onOpenCollaboration={handleOpenMission}
      />

      <CommandPalette
        open={commandPaletteOpen}
        runs={runList}
        selectedRunId={selectedRunId}
        onClose={() => setCommandPaletteOpen(false)}
        onNavigate={handleNavigate}
        onNewMission={handleOpenNewMission}
        onOpenRun={handleOpenRun}
      />

      <NewMissionDialog
        open={newMissionOpen}
        projects={projectList}
        onClose={() => setNewMissionOpen(false)}
        onCreate={handleCreateMission}
      />

      <NewSpaceDialog
        open={createSpaceOpen}
        projects={projectList}
        onClose={() => setCreateSpaceOpen(false)}
        onCreate={handleCreateSpaceFromSidebar}
      />

      <NewSpaceTaskDialog
        open={createSpaceTaskOpen}
        space={
          spaceList.find((space) => space.id === sidebarTaskSpaceId) ??
          selectedSpace ??
          null
        }
        projects={projectList}
        onClose={() => setCreateSpaceTaskOpen(false)}
        onCreate={handleCreateSpaceTaskFromSidebar}
      />

      <RegisterProjectDialog
        open={registerProjectOpen}
        onClose={() => setRegisterProjectOpen(false)}
        onRegister={handleRegisterProject}
      />

      <DispatchRunDialog
        open={dispatchRunOpen}
        mission={selectedMission}
        projects={projectList}
        agents={agentList}
        initialAgentId={dispatchAgentId}
        onClose={() => {
          setDispatchRunOpen(false)
          setDispatchAgentId(undefined)
        }}
        onDispatch={handleDispatchRun}
      />
    </>
  )
}
