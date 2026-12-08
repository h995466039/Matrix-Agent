import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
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
  decideApproval as apiDecideApproval,
  deleteAgent as apiDeleteAgent,
  dispatchRun as apiDispatchRun,
  type CreateAgentPayload,
  type DispatchRunPayload,
  type UpdateAgentPayload,
  getBootstrap,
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
import { AgentStudio } from './pages/AgentStudio'
import { Artifacts } from './pages/Artifacts'
import { Approvals } from './pages/Approvals'
import { Collaboration } from './pages/Collaboration'
import { Inbox } from './pages/Inbox'
import { Missions } from './pages/Missions'
import { Projects } from './pages/Projects'
import { Runs } from './pages/Runs'
import { Settings } from './pages/Settings'
import { CommandPalette } from './components/CommandPalette'
import { CommandCenter } from './components/CommandCenter'
import { DesktopContextMenu } from './components/DesktopContextMenu'
import { DesktopTitleBar } from './components/DesktopTitleBar'
import { ConfirmProvider, useConfirm } from './components/ui/ConfirmDialog'
import { NewMissionDialog } from './components/NewMissionDialog'
import type { NewMissionPayload } from './components/NewMissionDialog'
import { RegisterProjectDialog } from './components/RegisterProjectDialog'
import type { RegisterProjectPayload } from './api'
import { DispatchRunDialog } from './components/DispatchRunDialog'
import { PageTabs } from './components/PageTabs'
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
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [apiProblem, setApiProblem] = useState<{ zh: string; en: string } | null>(null)
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false)
  const [newMissionOpen, setNewMissionOpen] = useState(false)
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

  useEffect(() => {
    if (!selectedMissionId) return
    try {
      window.localStorage.setItem('relay.missionId', selectedMissionId)
    } catch {
      // Local persistence is best-effort.
    }
  }, [selectedMissionId])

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
    const unsubscribe = subscribeToEvents({
      onEvent: (type) => {
        // Raw log chunks are consumed by the RunDrawer; refreshing the whole
        // bootstrap for every terminal line would create a request storm.
        if (type === 'run.log.chunk') return
        if (refreshTimerRef.current !== null) {
          window.clearTimeout(refreshTimerRef.current)
        }
        refreshTimerRef.current = window.setTimeout(() => {
          refreshTimerRef.current = null
          void refreshAll(true)
        }, 300)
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

  const selectedMission =
    missionList.find((mission) => mission.id === selectedMissionId) ?? missionList[0]
  const selectedRun =
    selectedRunId && selectedMission
      ? runList.find(
          (run) => run.id === selectedRunId && run.missionId === selectedMission.id,
        )
      : undefined
  const selectedProject = selectedRun
    ? projectList.find((project) => project.id === selectedRun.projectId)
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
      ? `${selectedRun.projectCode} · ${selectedRun.id}`
      : route === 'runs' && selectedRun
        ? `${selectedRun.projectCode} · ${selectedRun.id}`
        : selectedMission
          ? selectedMission.code
          : undefined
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
    setNewMissionOpen(true)
    setCommandPaletteOpen(false)
    setDrawerOpen(false)
    setMobileNavOpen(false)
  }

  const handleOpenMission = (missionId: string) => {
    setSelectedMissionId(missionId)
    setSelectedRunId(null)
    setDrawerOpen(false)
    setCommandPaletteOpen(false)
    setMobileNavOpen(false)
    setRoute('collaboration')
  }

  const handleSelectMission = (missionId: string) => {
    setSelectedMissionId(missionId)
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

  const handleDispatchRun = async (payload: DispatchRunPayload) => {
    if (!selectedMission) {
      throw new Error('请先选择一个协作任务。')
    }
    const result = await apiDispatchRun(selectedMission.id, payload)
    setDispatchRunOpen(false)
    setSelectedRunId(result.run.id)
    setSelectedMissionId(result.run.missionId)
    setDrawerOpen(true)
    await refreshAll(true)
    setToast({
      title: `${result.run.id} 已派发`,
      titleEn: `${result.run.id} dispatched`,
      detail: result.lockAcquired
        ? '写锁已取得，执行引擎已启动或进入队列。'
        : '仓库写锁被占用，运行已进入队列。',
      detailEn: result.lockAcquired
        ? 'Writer lock acquired; the harness is starting or running.'
        : 'Repository writer lock is busy; the run was queued.',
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
    patch: Partial<Pick<Project, 'allowedHarnesses' | 'autoCrossReview' | 'worktreeRoot'>>,
  ) => {
    setProjectList((current) =>
      current.map((project) =>
        project.id === projectId ? { ...project, ...patch } : project,
      ),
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
          missions={missionList}
          projects={projectList}
          selectedMissionId={selectedMissionId}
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
          missions={missionList}
          projects={projectList}
          selectedMissionId={selectedMissionId}
          runs={runList}
          agents={agentList}
          onSelectMission={handleSelectMission}
          onOpenRun={handleOpenRun}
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
          onOpenRun={handleOpenRun}
          onUnlockProject={handleUnlockProject}
          onRegisterProject={handleOpenRegisterProject}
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
          mission={selectedMission}
          missions={missionList}
          selectedMissionId={selectedMissionId}
          approvalsCount={pendingApprovals.length}
          inboxCount={inboxCount}
          activeRuns={activeRunCount}
          runners={sidebarRunners}
          mobileOpen={mobileNavOpen}
          onNavigate={handleNavigate}
          onSelectMission={handleSelectMission}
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
            {renderPage()}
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
        run={selectedRun ?? null}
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
