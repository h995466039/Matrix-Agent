import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { mergeMissionRuns, pendingDecisions, resolveRunTarget, type RunTarget } from './state/workspace'
import { ConfirmProvider, useConfirm } from './components/ui/ConfirmDialog'
import { DesktopTitleBar } from './components/DesktopTitleBar'
import { NewSpaceDialog } from './components/NewSpaceDialog'
import { RegisterProjectDialog } from './components/RegisterProjectDialog'
import { Toast } from './components/Toast'
import { ManageModals } from './components/warroom/ManageModals'
import { PageErrorBoundary } from './components/PageErrorBoundary'
import { WorkspaceHeader, WorkspaceHome } from './components/warroom/WorkspaceHome'
import { WarRoomDrawer } from './components/warroom/WarRoomDrawer'
import { WarRoomSidebar } from './components/warroom/WarRoomSidebar'
import { StationDock } from './components/station/StationDock'
import { CommandRing } from './components/station/CommandRing'
import { ConversationPage } from './features/conversations/ConversationPage'
import {
  acceptEvidence as apiAcceptEvidence,
  acceptMissionStep,
  apiErrorMessage,
  approveMissionPlan,
  askRepoThread as apiAskRepoThread,
  cancelMission,
  controlMission,
  replyToMessage,
  cancelRun as apiCancelRun,
  createAgent as apiCreateAgent,
  createEdge as apiCreateEdge,
  createMissionMemory as apiCreateMissionMemory,
  createMissionRelation as apiCreateMissionRelation,
  createSpace as apiCreateSpace,
  createSpaceTask as apiCreateSpaceTask,
  decideApproval as apiDecideApproval,
  decideInbox,
  deleteAgent as apiDeleteAgent,
  deleteEdge as apiDeleteEdge,
  deleteMissionMemory as apiDeleteMissionMemory,
  deleteMissionRelation as apiDeleteMissionRelation,
  executeMissionAction as apiExecuteMissionAction,
  freezeMissionInterface,
  getBootstrap,
  getCockpit,
  guideRun as apiGuideRun,
  pauseRun as apiPauseRun,
  probeHarnesses,
  registerProject as apiRegisterProject,
  requestAdversarialReview as apiRequestAdversarialReview,
  resetConfig as apiResetConfig,
  resolveDecision,
  resumeRun as apiResumeRun,
  retryMissionStep,
  retryRun as apiRetryRun,
  retryRunFinalization as apiRetryRunFinalization,
  reworkMissionStep,
  saveConfig as apiSaveConfig,
  sendMessage,
  skipMissionStep,
  startMissionAnalysis,
  startMissionImplementation,
  unlockProject as apiUnlockProject,
  updateAgent as apiUpdateAgent,
  updateMissionMemory as apiUpdateMissionMemory,
  updateProject as apiUpdateProject,
  updateSpace as apiUpdateSpace,
  type EngineCapacity,
  type CreateAgentPayload,
  type CreateSpacePayload,
  type RegisterProjectPayload,
  type UpdateAgentPayload,
} from './api'
import {
  desktopBridge,
  installDesktopShell,
  nextUiScale,
  resetUiScale,
} from './desktop'
import { getCopy } from './i18n'
import { useEventStream } from './state/useEventStream'
import { useCockpitView } from './state/useCockpitView'
import { recordDispatch, type FlightFrame } from './state/flightRecorder'
import { useMissionSnapshot } from './state/missionSnapshot'
import { useMissionSelection } from './state/useMissionSelection'
import type { RequestTarget, StationRoute } from './state/stationRoute'
import { useOverlayState } from './state/useOverlayState'
import { usePreferences } from './state/usePreferences'
import { useToast } from './state/useToast'
import { LocaleProvider, useLocale } from './LocaleContext'
import type {
  Approval,
  CockpitRun,
  CockpitSnapshot,
  CustomAgent,
  Locale,
  Mission,
  MissionAction,
  MissionIntent,
  MissionMessage,
  PlatformConfig,
  Project,
  Run,
  InboxItem,
  Space,
  ThreadHealth,
} from './types'

const PortfolioGraph = lazy(() => import('./components/warroom/PortfolioGraph').then(module => ({ default: module.PortfolioGraph })))

const WarRoomCanvas = lazy(() => import('./components/warroom/WarRoomCanvas').then(module => ({ default: module.WarRoomCanvas })))
const SpaceConversation = lazy(() => import('./components/warroom/SpaceConversation').then(module => ({ default: module.SpaceConversation })))
const BlueprintStudio = lazy(() => import('./components/blueprint/BlueprintStudio').then(module => ({ default: module.BlueprintStudio })))
const AgentTeam = lazy(() => import('./components/station/AgentTeam').then(module => ({ default: module.AgentTeam })))
const DeliveryCenter = lazy(() => import('./components/station/DeliveryCenter').then(module => ({ default: module.DeliveryCenter })))

const EMPTY_CONFIG: PlatformConfig = {
  autonomyLevel: 'approve-critical',
  oneWriterPerRepo: true,
  requireCrossReview: true,
  autoContextCapsule: true,
  answerMode: 'engine',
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

function readStoredLocale(): Locale {
  try {
    return window.localStorage.getItem('relay.locale') === 'en' ? 'en' : 'zh'
  } catch {
    return 'zh'
  }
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
      // ignore storage errors
    }
  }

  return (
    <LocaleProvider locale={locale}>
      <ConfirmProvider>
        <WarRoomApp onLocaleChange={handleLocaleChange} />
      </ConfirmProvider>
    </LocaleProvider>
  )
}

function WarRoomApp({
  onLocaleChange,
}: {
  onLocaleChange: (locale: Locale) => void
}) {
  const { locale, t } = useLocale()
  const confirm = useConfirm()

  const { theme, setTheme, sidebarCollapsed, setSidebarCollapsed, setUiScale } =
    usePreferences()

  const [spaces, setSpaces] = useState<Space[]>([])
  const [missions, setMissions] = useState<Mission[]>([])
  const [runs, setRuns] = useState<Run[]>([])
  const [approvals, setApprovals] = useState<Approval[]>([])
  const [capacity, setCapacity] = useState<EngineCapacity[]>([])
  const [cockpit, setCockpit] = useState<CockpitSnapshot | null>(null)
  const [flightLog, setFlightLog] = useState<FlightFrame[]>([])
  const [syncFailed, setSyncFailed] = useState(false)
  const [expired, setExpired] = useState(false)
  const cockpitStale = !cockpit || cockpit.coverage !== 'complete' || expired || syncFailed
  const [threadHealth, setThreadHealth] = useState<ThreadHealth[]>([])
  const [inbox, setInbox] = useState<InboxItem[]>([])
  const [projects, setProjects] = useState<Project[]>([])
  const [agents, setAgents] = useState<CustomAgent[]>([])
  const [config, setConfig] = useState<PlatformConfig>(EMPTY_CONFIG)

  const { route, go, closeInbox, selectedSpace, selectedMission } = useMissionSelection({ missions, spaces })
  const cockpitView = useCockpitView(cockpit, spaces, route, go)
  const {
    drawerMode: localDrawer,
    setDrawerMode,
    selectedNodeCode,
    setSelectedNodeCode,
    manageModal,
    setManageModal,
    spaceDialogOpen,
    setSpaceDialogOpen,
    editingSpace,
    setEditingSpace,
    registerRepoOpen,
    setRegisterRepoOpen,
    portfolioOpen,
    setPortfolioOpen,
  } = useOverlayState()

  const [inspectRun, setInspectRun] = useState<RunTarget>()
  const [returnToHome, setReturnToHome] = useState(false)
  const composeNewTaskMode = route.page === 'compose'
  const [loadState, setLoadState] = useState<'loading' | 'ready' | 'failed'>('loading')
  const [busy, setBusy] = useState(false)
  const showHome = route.page === 'now'
  const inTask = route.page === 'missions' || composeNewTaskMode
  const linkedRun = useMemo(() => route.page === 'missions' && route.run && route.attempt && route.mission && route.project
    ? { id: route.run, attempt: route.attempt, missionId: route.mission, projectId: route.project } : undefined,
  [route.page, route.run, route.attempt, route.mission, route.project])
  const linkedProject = linkedRun && projects.find(project => project.id === linkedRun.projectId)
  const invalidTarget = loadState === 'ready' && (route.invalid || (route.mission && !selectedMission) ||
    (linkedRun && (!linkedProject || !selectedMission?.projectIds.includes(linkedRun.projectId))) ||
    (route.space && selectedSpace?.id !== route.space) || (inTask && !selectedSpace && !selectedMission))
  const globalInbox = loadState === 'ready' && !!route.inbox
  const pinnedRun = loadState === 'ready' && !invalidTarget ? linkedRun : undefined
  const drawerMode = globalInbox ? 'decisions' : pinnedRun ? 'node' : localDrawer
  const targetRun = resolveRunTarget(pinnedRun, inspectRun)
  const nodeCode = pinnedRun ? linkedProject?.code ?? null : selectedNodeCode
  const changeRun = useCallback((run: RunTarget | undefined) => {
    setInspectRun(run)
    if (run?.attempt && route.page === 'missions') {
      go({ page: 'missions', mission: run.missionId, project: run.projectId, run: run.id, attempt: run.attempt }, true)
      return
    }
    if (pinnedRun) {
      go({ page: 'missions', mission: pinnedRun.missionId }, true)
      setSelectedNodeCode(nodeCode)
      setDrawerMode('node')
    }
  }, [route.page, go, pinnedRun, nodeCode, setDrawerMode, setSelectedNodeCode])
  useEffect(() => {
    if (loadState !== 'ready') return
    try {
      sessionStorage.setItem('relay.page', inTask ? 'task' : 'home')
      sessionStorage.setItem('relay.missionId', composeNewTaskMode ? '' : selectedMission?.id ?? '')
      sessionStorage.setItem('relay.spaceId', selectedSpace?.id ?? '')
    } catch { /* optional preference */ }
  }, [inTask, loadState, composeNewTaskMode, selectedMission?.id, selectedSpace?.id])
  const { toast, notify, dismiss } = useToast()
  const lastCockpit = useRef<CockpitSnapshot | null>(null)
  useEffect(() => {
    const previous = lastCockpit.current
    lastCockpit.current = cockpit
    if (!cockpit || cockpit.coverage !== 'complete' || previous?.coverage !== 'complete' || !showHome) return
    const waiting = new Map(previous.runs.filter(run => run.state === 'queued' && run.gate?.kind === 'writer_lock').map(run => [run.id, run]))
    if (!waiting.size) return
    const changed = cockpit.runs.find(run => {
      const original = waiting.get(run.id)
      return original && run.attempt === original.attempt && run.projectId === original.projectId &&
        (!cockpitView.spaceId || run.spaceId === cockpitView.spaceId) && (run.state === 'running' ||
          (run.state === 'queued' && !cockpit.resources.locks.some(lock => lock.projectId === run.projectId &&
            lock.holderRunId === original.gate?.holderRunId && lock.holderAttempt === original.gate?.holderAttempt)))
    })
    if (changed) notify(changed.state === 'running' ? t('原回合已补位', 'Queued turn is running')
      : t('原锁已释放，等待重新调度', 'Previous lock released. Awaiting dispatch.'),
      `${t(changed.missionName, changed.missionNameEn || changed.missionName)} · ${changed.id}`)
  }, [cockpit, cockpitView.spaceId, notify, showHome, t])

  const refreshPromiseRef = useRef<Promise<void> | null>(null)
  const lastAlertSignatureRef = useRef('')

  const applyBootstrap = useCallback(
    (data: Awaited<ReturnType<typeof getBootstrap>>) => {
      const sortedMissions = data.missions.toSorted((a, b) =>
        (b.updated ?? '').localeCompare(a.updated ?? ''),
      )
      setLoadState('ready')
      setMissions(sortedMissions)
      setRuns(data.runs)
      setApprovals(data.approvals)
      setInbox(data.inbox ?? [])
      setCapacity(data.capacity ?? [])
      setThreadHealth(data.threadHealth ?? [])
      setProjects(data.projects)
      setConfig(data.config)
      if (data.agents) setAgents(data.agents)
      // Selection resolves stale IDs against the current list. Do not clear a new
      // space just because an older bootstrap response was still in flight.
      if (data.spaces) setSpaces(data.spaces)
    },
    [],
  )

  const refreshAll = useCallback(
    async (quiet = false): Promise<void> => {
      // A mutation may finish during an SSE refresh that still holds old data.
      // Queue one trailing read instead of silently acknowledging the old response.
      if (refreshPromiseRef.current) {
        await refreshPromiseRef.current
        if (refreshPromiseRef.current) return refreshPromiseRef.current
      }
      const task = (async () => {
        try {
          const data = await getBootstrap()
          applyBootstrap(data)
          try {
            const next = data.missions.length ? await getCockpit() : null
            setCockpit(next)
            setFlightLog(previous => next ? recordDispatch(previous, next) : [])
            setExpired(false)
            setSyncFailed(false)
          } catch {
            setSyncFailed(true)
          }
        } catch (error) {
          setSyncFailed(true)
          setLoadState(previous => previous === 'ready' ? previous : 'failed')
          if (!quiet) {
            notify(
              t('控制平面连接失败', 'Control-plane connection failed'),
              apiErrorMessage(error, locale),
            )
          }
        } finally {
          refreshPromiseRef.current = null
        }
      })()
      refreshPromiseRef.current = task
      return task
    },
    [applyBootstrap, locale, notify, t],
  )

  useEffect(() => {
    void refreshAll()
  }, [refreshAll])

  useEffect(() => {
    if (!cockpit) return
    const timer = window.setTimeout(() => setExpired(true), 30_000)
    return () => window.clearTimeout(timer)
  }, [cockpit])


  const viewMissionId = route.page === 'missions' || route.page === 'deliveries' ? selectedMission?.id : undefined
  const { snapshot: latest, setSnapshot, reload: loadSnapshot, failed: snapshotFailed } = useMissionSnapshot(viewMissionId)
  const snapshot = latest?.mission.id === viewMissionId ? latest : null
  const missionRuns = useMemo(() => mergeMissionRuns(snapshot, runs), [snapshot, runs])
  const activeMission = useRef(selectedMission?.id)
  useEffect(() => { activeMission.current = selectedMission?.id }, [selectedMission?.id])


  useEffect(() => {
    // The fixed sidebar would eat the whole canvas on a phone-sized window, so
    // narrow viewports start collapsed and reopen only on explicit request.
    if (typeof window.matchMedia !== 'function') return
    const query = window.matchMedia('(max-width: 900px)')
    const handleChange = (event: MediaQueryListEvent) => setSidebarCollapsed(event.matches)
    query.addEventListener('change', handleChange)
    return () => query.removeEventListener('change', handleChange)
  }, [])

  useEffect(() => {
    if (!toast) return
    const timer = window.setTimeout(() => dismiss(), 4200)
    return () => window.clearTimeout(timer)
  }, [toast, dismiss])

  useEffect(
    () =>
      installDesktopShell({
        onFind: () => setDrawerMode('messages'),
        onZoomIn: () => setUiScale((c) => nextUiScale(c, 1)),
        onZoomOut: () => setUiScale((c) => nextUiScale(c, -1)),
        onZoomReset: () => setUiScale(resetUiScale()),
      }),
    [],
  )

  const hasActiveRuns = missions.some(m => m.activeRuns > 0) || !!cockpit?.runs.length
  const hasMissions = missions.length > 0
  useEffect(() => {
    if (!hasMissions) return
    const sync = () => {
      void refreshAll(true)
      if (viewMissionId) void loadSnapshot(viewMissionId)
    }
    const timer = window.setInterval(sync, hasActiveRuns || syncFailed ? 6_000 : 20_000)
    const onVisible = () => { if (!document.hidden) sync() }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [hasActiveRuns, hasMissions, syncFailed, loadSnapshot, refreshAll, viewMissionId])

  const streamConnected = useEventStream({
    missionId: viewMissionId,
    trackManagedDelivery: !!selectedMission?.managed && (selectedMission.deliveryState === 'pending' || snapshot?.delivery?.state === 'pending'),
    snapshotSeq: cockpit?.snapshotSeq,
    refreshAll,
    loadSnapshot,
    setRuns,
  })

  const submitForm = async (fn: () => Promise<unknown>, successTitle?: string) => {
    setBusy(true)
    try {
      await fn()
      if (successTitle) notify(successTitle)
      await refreshAll(true)
      if (activeMission.current) await loadSnapshot(activeMission.current)
    } finally {
      setBusy(false)
    }
  }

  // Forms handle a rejected request inline, so they retain the user's text.
  // One-click actions have no local error area and use the workspace toast.
  const runAction = async (fn: () => Promise<unknown>, successTitle?: string) => {
    try {
      await submitForm(fn, successTitle)
    } catch (error) {
      notify(t('操作失败', 'Action failed'), apiErrorMessage(error, locale))
    }
  }

  const submit = async (send: () => Promise<unknown>, title: string) => {
    try {
      await submitForm(send, title)
      return true
    } catch (error) {
      notify(t('操作失败', 'Action failed'), apiErrorMessage(error, locale))
      return false
    }
  }

  const pendingApprovals = approvals.filter(item => item.state === 'pending')
  const inboxMessages = useMemo(() => {
    const merged = new Map<string, MissionMessage>(inbox.map(item => [item.id, item]))
    for (const item of snapshot?.escalations ?? []) if (item.state === 'pending') merged.set(item.id, item)
    return [...merged.values()]
  }, [inbox, snapshot])
  const pendingDecisionsCount = cockpit?.summary.pendingActions ?? (pendingApprovals.length + inboxMessages.length +
    pendingDecisions(snapshot, inboxMessages).length + missions.filter(m => m.deliveryState === 'pending').length)

  const activeRunCount = missions.reduce((total, m) => total + m.activeRuns, 0)

  useEffect(() => {
    const sig = `${selectedMission?.id ?? ''}:${selectedMission?.phase ?? ''}:${pendingDecisionsCount}`
    if (sig === lastAlertSignatureRef.current) return
    lastAlertSignatureRef.current = sig
    if (!document.hidden || !selectedMission) return

    const bridge = desktopBridge()
    if (pendingDecisionsCount > 0) {
      bridge?.notify?.(
        t('有事项等你拍板', 'Decision needed'),
        t(`全部空间 · ${pendingDecisionsCount} 项待处理`, `All spaces · ${pendingDecisionsCount} pending`),
      )
    } else if (selectedMission.phase === 'completed') {
      bridge?.notify?.(t('任务执行完成', 'Mission completed'), selectedMission.name)
    }
  }, [pendingDecisionsCount, selectedMission, t])

  const handleExecuteMissionAction = async (action: MissionAction, rework?: { stepId: string; reason: string }) => {
    if (!selectedMission) return false
    const ok = await submit(
      () => apiExecuteMissionAction(selectedMission.id, action.id, action.kind, rework, snapshot?.assignment),
      action.kind === 'approve_plan' || action.kind === 'start_implementation'
        ? t('已提交执行，请查看各回合的调度状态', 'Execution requested. Check each turn for dispatch status.')
        : t(action.label, action.labelEn),
    )
    if (!ok && activeMission.current === selectedMission.id) void loadSnapshot(selectedMission.id)
    return ok
  }

  const handleLogMissionAction = (action: MissionAction) => {
    if (!selectedMission) return
    void apiExecuteMissionAction(selectedMission.id, action.id, action.kind)
      .then((result) => {
        setSnapshot((current) =>
          current?.mission.id === selectedMission.id
            ? {
                ...current,
                actionLog: [result.log, ...(current.actionLog ?? [])].slice(0, 30),
              }
            : current,
        )
      })
      .catch(() => undefined)
  }

  const handleSubmitCommand = async (
    text: string,
    targetCode: string,
    asNewTask: boolean,
    intent: MissionIntent = 'build',
    managedKey?: string,
  ) => {
    if (asNewTask || !selectedMission) {
      if (!selectedSpace) return false
      return submit(async () => {
        const title = text.length > 36 ? `${text.slice(0, 35).trimEnd()}…` : text
        const created = await apiCreateSpaceTask(selectedSpace.id, {
          name: title,
          brief: text,
          intent,
          ...(managedKey ? { managed: true } : {}),
        }, managedKey)
        go({ page: 'missions', mission: created.id }, true)
      }, intent === 'ask'
        ? t('问题已发送', 'Question sent')
        : t('任务已创建', 'Task created'))
    }

    if (targetCode !== 'ALL') {
      const targetThread = (snapshot?.threads ?? []).find(
        (th) => th.projectCode.toUpperCase() === targetCode.toUpperCase(),
      )
      if (!targetThread) {
        notify(t('仓库线程不可用，请重新选择接收方', 'Thread unavailable. Choose another recipient.'))
        return false
      }
      return submit(
        () =>
          sendMessage(selectedMission.id, {
            toThreadId: targetThread.id,
            type: 'note',
            body: text,
          }),
        t(`已记录给 ${targetCode} 的留言，不会打断当前回合`, `Note saved for ${targetCode}. No turn was interrupted.`),
      )
    }

    return submit(
      () => sendMessage(selectedMission.id, { type: 'note', body: text }),
      t('已广播留言，不会强制中断执行', 'Broadcast recorded without interrupting turns'),
    )
  }

  const handleSaveSpace = async (payload: CreateSpacePayload) => {
    if (editingSpace) {
      const updated = await apiUpdateSpace(editingSpace.id, payload)
      setSpaceDialogOpen(false)
      setEditingSpace(null)
      await refreshAll(true)
      notify(t(`空间「${updated.name}」已更新`, 'Space updated'))
    } else {
      const created = await apiCreateSpace(payload)
      setReturnToHome(true)
      go({ page: route.page === 'blueprint' ? 'blueprint' : 'compose', space: created.id })
      setSpaceDialogOpen(false)
      await refreshAll(true)
      notify(t(`空间「${created.name}」已创建`, 'Space created'))
    }
  }

  const handleRegisterRepo = async (payload: RegisterProjectPayload) => {
    const project = await apiRegisterProject(payload)
    setRegisterRepoOpen(false)
    await refreshAll(true)
    if (!spaceDialogOpen && !manageModal) notify(t('仓库已注册', 'Repository registered'), project.code)
  }

  const requestDesktopClose = async () => {
    const bridge = desktopBridge()
    if (!bridge) return
    if (bridge.confirmClose) {
      if (!(await bridge.confirmClose())) return
    } else if (activeRunCount > 0) {
      const ok = await confirm({
        title: t('仍有运行中的节点', 'Runs are still active'),
        body: t(
          `当前有 ${activeRunCount} 个节点在后台运行，确定关闭窗口吗？`,
          `${activeRunCount} runs are active. Close window anyway?`,
        ),
        confirmLabel: t('关闭', 'Close'),
        cancelLabel: t('取消', 'Cancel'),
        danger: true,
      })
      if (!ok) return
    }
    bridge.close()
  }

  const navigate = (target: StationRoute) => {
    setInspectRun(undefined)
    go(target)
    setDrawerMode(null)
    setSelectedNodeCode(null)
    setPortfolioOpen(false)
  }
  const openMission = (id: string) => navigate({ page: 'missions', mission: id })
  const openSpace = (id: string) => {
    const first = missions.find(mission => mission.spaceId === id)
    if (first) openMission(first.id)
    else navigate({ page: 'compose', space: id })
  }
  const openRun = (run: Pick<CockpitRun, 'id' | 'attempt' | 'missionId' | 'projectId' | 'projectCode'>) => {
    navigate({ page: 'missions', mission: run.missionId, project: run.projectId, run: run.id, attempt: run.attempt })
  }
  const openHome = () => navigate({ page: 'now' })
  const openBlueprint = () => navigate({ page: 'blueprint', space: inTask ? selectedSpace?.id : cockpitView.spaceId,
    mission: snapshot?.assignment ? selectedMission?.id : undefined })
  const openTeam = () => navigate({ page: 'team', space: cockpitView.spaceId })
  const openDeliveries = () => navigate({ page: 'deliveries' })
  const newSpace = () => { setEditingSpace(null); setSpaceDialogOpen(true) }
  const newTask = (spaceId: string) => {
    if (!spaceId) return newSpace()
    setReturnToHome(!inTask)
    navigate({ page: 'compose', space: spaceId, mission: inTask && selectedSpace?.id === spaceId ? selectedMission?.id : undefined })
  }
  const editSpace = (space: Space) => { setEditingSpace(space); setSpaceDialogOpen(true) }
  const openInbox = (target?: RequestTarget) => {
    setDrawerMode(null)
    setSelectedNodeCode(null)
    const background: StationRoute = invalidTarget ? { page: 'now' } : route
    go({ ...background, inbox: target ? { kind: target.kind, id: target.id } : 'all' }, !!route.inbox)
  }
  const openDelivery = (mission: string) => navigate({ page: 'deliveries', mission })
  const openSettings = () => setManageModal('settings')
  const stationNav = { page: route.page, onHome: openHome, onBlueprint: openBlueprint, onTeam: openTeam,
    onDeliveries: openDeliveries, onOpenDecisions: () => openInbox(), pendingDecisionsCount }
  useEffect(() => {
    const closeOverlays = () => { setDrawerMode(null); setSelectedNodeCode(null); setPortfolioOpen(false); setInspectRun(undefined) }
    window.addEventListener('hashchange', closeOverlays)
    return () => window.removeEventListener('hashchange', closeOverlays)
  }, [setDrawerMode, setSelectedNodeCode, setPortfolioOpen])

  if (route.page === 'conversations') {
    return (
      <div
        className="wr-root v5-root"
        data-theme={theme}
        data-motion={config.motionMode}
        data-page="conversations"
      >
        <DesktopTitleBar
          activeRuns={activeRunCount}
          onRequestClose={() => void requestDesktopClose()}
        />
        <ConversationPage
          locale={locale}
          projects={projects}
          conversationId={route.conversation}
          route={route}
          onNavigate={(id, next) => {
            if (next) go(next, true)
            else go(id ? { page: 'conversations', conversation: id } : { page: 'conversations' })
          }}
          onRegisterRepo={() => setRegisterRepoOpen(true)}
          onRefreshProjects={() => void refreshAll(true)}
          onOpenLegacy={() => navigate({ page: 'now' })}
        />
        <RegisterProjectDialog
          open={registerRepoOpen}
          onClose={() => setRegisterRepoOpen(false)}
          onRegister={handleRegisterRepo}
        />
        {toast ? (
          <Toast
            title={toast.title}
            detail={toast.detail}
            onClose={dismiss}
          />
        ) : null}
      </div>
    )
  }

  return (
    <div
      className="wr-root"
      data-theme={theme}
      data-motion={config.motionMode}
      data-density={config.density}
      data-page={route.page}
      data-drawer={drawerMode ? 'true' : undefined}
    >
      <DesktopTitleBar
        activeRuns={activeRunCount}
        onRequestClose={() => void requestDesktopClose()}
      />

      <div className="wr-shell">
        <WarRoomSidebar
          {...stationNav}
          collapsed={sidebarCollapsed}
          cockpit={cockpit}
          spaces={spaces}
          missions={missions}
          selectedSpaceId={selectedSpace?.id ?? ''}
          selectedMissionId={route.page === 'missions' ? selectedMission?.id ?? '' : ''}
          home={showHome}
          theme={theme}
          onToggleCollapse={() => setSidebarCollapsed(true)}
          onSelectSpace={openSpace}
          onSpaceCoordinator={space => navigate({ page: 'coordinator', space })}
          onSelectMission={openMission}
          onCreateSpace={newSpace}
          onEditSpace={editSpace}
          onQuickNewTask={newTask}
          onOpenRepos={() => setManageModal('repos')}
          onOpenAgents={() => setManageModal('agents')}
          onOpenSettings={openSettings}
          onOpenPortfolio={() => setPortfolioOpen(true)}
          onToggleTheme={() => setTheme((c) => (c === 'dark' ? 'light' : 'dark'))}
          onToggleLocale={() => onLocaleChange(locale === 'zh' ? 'en' : 'zh')}
        />

        <main className="workspace">
          <WorkspaceHeader
            shortcuts={<CommandRing {...stationNav} onPortfolio={() => setPortfolioOpen(true)}
              deliveries={cockpit?.requests.filter(request => request.kind === 'delivery').length ?? 0}
              running={cockpit?.summary.running} queued={cockpit?.summary.queued} />}
            home={showHome}
            station={!inTask && !showHome && route.page !== 'coordinator'}
            cockpit={cockpit}
            view={cockpitView}
            spaces={spaces}
            hasMissions={hasMissions}
            space={selectedSpace}
            composing={composeNewTaskMode || !selectedMission}
            connected={streamConnected}
            collapsed={sidebarCollapsed}
            onExpand={() => setSidebarCollapsed(false)}
            onHome={openHome}
            onEditSpace={editSpace}
            onOpenDecisions={() => openInbox()}
            pending={pendingDecisionsCount}
            onNewTask={() => newTask(selectedSpace?.id ?? spaces[0]?.id ?? '')}
          />
          {hasMissions && (syncFailed || expired || (cockpit && cockpit.coverage !== 'complete')) && <div className="cockpit-warning" role="alert">
            {expired || cockpit?.coverage === 'stale' ? t('调度快照已过期', 'Dispatch snapshot expired')
              : syncFailed ? t('调度同步失败', 'Dispatch sync failed') : t('调度记录不完整', 'Incomplete dispatch data')}
            {t('，写锁操作已暂停。', '. Lock changes are disabled.')}
            <button className="desk-link" onClick={() => void refreshAll(true)}>{t('重新同步', 'Sync again')}</button>
          </div>}
          <PageErrorBoundary resetKey={`workspace:${route.page}:${selectedMission?.id ?? 'none'}`}>
          {snapshotFailed && <div role="alert" className="inline-alert is-danger">
            {t('任务详情同步失败，当前记录可能不完整。', 'Task sync failed. History may be incomplete.')}
            <button className="desk-link" onClick={() => void loadSnapshot(viewMissionId)}>{t('重试', 'Retry')}</button>
          </div>}
          <Suspense fallback={<div className="desk-fallback" role="status">{t('正在加载任务…', 'Loading task…')}</div>}>
          {invalidTarget ? <div className="desk-fallback" role="status">
            <p>{t('链接中的对象已不可用。', 'The linked object is unavailable.')}</p>
            <button className="desk-primary" onClick={openHome}>{t('返回工作台', 'Back to workspace')}</button>
          </div> : showHome || loadState !== 'ready' ? <WorkspaceHome
            loadState={loadState}
            onRetry={() => { setLoadState('loading'); void refreshAll() }}
            projects={projects}
            spaces={spaces}
            missions={missions}
            engines={config.harnesses}
            capacity={capacity}
            threadHealth={threadHealth}
            cockpit={cockpit}
            stale={cockpitStale}
            view={cockpitView}
            onOpenRun={openRun}
            flightLog={flightLog}
            onBlueprint={openBlueprint}
            onTeam={openTeam}
            onOpenRequest={item => item.kind === 'delivery' ? openDelivery(item.missionId) : openInbox(item)}
            pending={pendingDecisionsCount}
            onOpenDecisions={() => openInbox()}
            onOpenPortfolio={() => setPortfolioOpen(true)}
            onProbe={() => runAction(() => probeHarnesses(), t('引擎探测完成', 'Probe complete'))}
            onEditSpace={editSpace}
            onOpenSettings={openSettings}
            onRegisterRepo={() => setRegisterRepoOpen(true)}
            onCreateSpace={newSpace}
            onSelectMission={openMission}
            onNewTask={newTask}
            onOpenRepos={() => setManageModal('repos')}
          /> : route.page === 'coordinator' && selectedSpace ? <SpaceConversation key={selectedSpace.id}
            space={selectedSpace} missions={missions.filter(item => item.spaceId === selectedSpace.id)} onOpenMission={openMission}
            onEditSpace={() => editSpace(selectedSpace)} onNewTask={() => newTask(selectedSpace.id)} />
          : route.page === 'blueprint' ? <BlueprintStudio
            route={route} onNavigate={go} spaces={spaces} projects={projects} missions={missions} agents={agents}
            initialSpaceId={selectedSpace?.id} initialMissionId={route.mission} onOpenMission={openMission} onQuickTask={newTask}
            onRefresh={refreshAll} onCreateSpace={newSpace} />
          : route.page === 'team' ? <AgentTeam cockpit={cockpit} agents={agents} route={route} stale={cockpitStale}
            projects={projects} onNavigate={navigate} onOpenRun={openRun} onManage={() => setManageModal('agents')} />
          : route.page === 'deliveries' ? <DeliveryCenter missions={missions} route={route} snapshot={snapshot}
            busy={busy || cockpitStale || snapshotFailed} execute={handleExecuteMissionAction} onNavigate={navigate}
            onOpenMission={openMission} onOpenRun={openRun} />
          : <>
          {(snapshot?.assignment || composeNewTaskMode) && <div className="station-assignment">
            {composeNewTaskMode ? t('发起任务会调用引擎。开发任务需确认后才会开工。', 'Starting a task may invoke engines. Development requires authorization.')
              : snapshot?.assignment?.confirmation?.state === 'bound' ? t('已确认分工', 'Assignment confirmed') : t('请核对分工与当前计划', 'Review the assignment against the current plan')}
            <button className="desk-link" onClick={openBlueprint}>{composeNewTaskMode ? t('先拟分工', 'Draft a blueprint') : t('查看任务蓝图', 'Review blueprint')}</button>
          </div>}
          <WarRoomCanvas
            key={composeNewTaskMode || !selectedMission ? `space:${selectedSpace?.id}` : selectedMission.id}
            sidebarCollapsed={sidebarCollapsed}
            space={selectedSpace}
            mission={selectedMission}
            snapshot={snapshot}
            stale={snapshotFailed || cockpitStale || !streamConnected}
            projects={projects}
            runs={missionRuns}
            agents={agents}
            pendingApprovals={pendingApprovals.filter(item => item.missionId === selectedMission?.id)}
            selectedNodeCode={drawerMode === 'node' ? nodeCode : null}
            busy={busy}
            composeNewTaskMode={composeNewTaskMode}
            onControl={async input => {
              if (!selectedMission) return false
              const ok = await submit(() => controlMission(selectedMission.id, input), input.action === 'hold'
                ? t('已暂缓新的执行与验证', 'New work and verification are on hold')
                : input.action === 'resume' ? t('已解除暂缓，未开工的计划仍需确认', 'Hold lifted. New plans still need confirmation.') : t('已同步方向并置顶到任务记忆', 'Direction shared and pinned'))
              if (!ok) void loadSnapshot(selectedMission.id)
              return ok
            }}
            onReply={async (messageId, text) => {
              const ok = await submit(() => replyToMessage(messageId, text), t('已答复原问题', 'Reply recorded'))
              if (!ok && viewMissionId && activeMission.current === viewMissionId) await loadSnapshot(viewMissionId)
              return ok
            }}
            onEditSpace={editSpace}
            onBack={selectedMission && !returnToHome ? () => openMission(selectedMission.id) : openHome}
            onSelectNode={(code, runId, attempt) => {
              const latestRun = cockpit?.runs.find(item => item.id === runId) ?? missionRuns.find(item => item.id === runId)
              changeRun(runId ? {
                id: runId, attempt: attempt ?? latestRun?.attempt, missionId: selectedMission?.id ?? '',
                projectId: projects.find(item => item.code.toUpperCase() === code.toUpperCase())?.id ?? '',
              } : undefined)
              setSelectedNodeCode(code)
              setDrawerMode('node')
            }}
            onOpenCoordinator={() => {
              setSelectedNodeCode(null)
              setDrawerMode('coordinator')
            }}
            linkedView={route.page === 'missions' ? route.view : undefined}
            onViewChange={(nextView) => {
              if (selectedMission) navigate({ page: 'missions', mission: selectedMission.id, view: nextView })
            }}
            onOpenMessages={() => {
              setSelectedNodeCode(null)
              setDrawerMode('messages')
            }}
            onOpenRepoChat={(code) => {
              setSelectedNodeCode(code)
              setDrawerMode('chat')
            }}
            onOpenDecisions={() => { setSelectedNodeCode(null); setDrawerMode('decisions') }}
            onFreezeInterface={(interfaceId) => {
              if (!selectedMission) return
              void runAction(
                () => freezeMissionInterface(selectedMission.id, interfaceId),
                t('接口契约已冻结', 'Interface frozen'),
              )
            }}
            onCreateRelation={(from, to, type) => {
              if (!selectedMission) return Promise.resolve()
              return runAction(
                () =>
                  apiCreateMissionRelation(selectedMission.id, {
                    fromProjectCode: from,
                    toProjectCode: to,
                    type,
                    topic: t('人工关联', 'Manual relation'),
                  }),
                t('仓库关联已建立', 'Relation created'),
              )
            }}
            onDeleteRelation={(relationId) => {
              if (!selectedMission) return Promise.resolve()
              return runAction(
                () => apiDeleteMissionRelation(selectedMission.id, relationId),
                t('仓库关联已移除', 'Relation removed'),
              )
            }}
            onCreateScheduleEdge={(fromThreadId, toThreadId) => {
              if (!selectedMission) return Promise.resolve()
              return runAction(
                () => apiCreateEdge(selectedMission.id, fromThreadId, toThreadId),
                t('排程门禁已建立', 'Schedule gate created'),
              )
            }}
            onDeleteScheduleEdge={(edgeId) => {
              if (!selectedMission) return Promise.resolve()
              return runAction(
                () => apiDeleteEdge(selectedMission.id, edgeId),
                t('排程门禁已移除', 'Schedule gate removed'),
              )
            }}
            onCreateMemory={(payload) => {
              if (!selectedMission) return Promise.resolve()
              return runAction(
                () => apiCreateMissionMemory(selectedMission.id, payload),
                t('已写入任务记忆', 'Memory added'),
              )
            }}
            onUpdateMemory={(memoryId, patch) => {
              if (!selectedMission) return Promise.resolve()
              return runAction(
                () => apiUpdateMissionMemory(selectedMission.id, memoryId, patch),
                t('任务记忆已更新', 'Memory updated'),
              )
            }}
            onDeleteMemory={(memoryId) => {
              if (!selectedMission) return Promise.resolve()
              return runAction(
                () => apiDeleteMissionMemory(selectedMission.id, memoryId),
                t('任务记忆已删除', 'Memory deleted'),
              )
            }}
            onRequestReview={(runId) => {
              if (!selectedMission) return Promise.resolve()
              return runAction(
                () => apiRequestAdversarialReview(selectedMission.id, runId),
                t('对抗审查已入队', 'Adversarial review queued'),
              )
            }}
            onSubmitCommand={handleSubmitCommand}
            onExecuteMissionAction={handleExecuteMissionAction}
            onLogMissionAction={handleLogMissionAction}
            onSetComposeNewTaskMode={() => newTask(selectedSpace?.id ?? '')}
            onNotify={notify}
          /></>}
          </Suspense>
          </PageErrorBoundary>
          {!inTask && <StationDock {...stationNav} />}
        </main>
      </div>

      <WarRoomDrawer
        mode={drawerMode}
        nodeCode={nodeCode}
        inspectRun={targetRun}
        currentRun={targetRun && cockpit?.runs.find(item => item.id === targetRun.id)}
        onChangeRun={changeRun}
        mission={snapshot?.mission ?? selectedMission}
        snapshot={snapshot}
        projects={projects}
        runs={missionRuns}
        pendingApprovals={pendingApprovals}
        inbox={inboxMessages}
        missions={missions}
        globalInbox={globalInbox}
        globalRequests={cockpit?.requests ?? (hasMissions ? undefined : [])}
        requestTarget={route.inbox === 'all' ? undefined : route.inbox}
        onFocusRequest={openInbox}
        onDelivery={openDelivery}
        onRefreshRequests={() => void refreshAll(true)}
        lockActionsDisabled={cockpitStale}
        onOpenMission={openMission}
        busy={busy}
        onClose={() => {
          if (globalInbox) closeInbox()
          else if (pinnedRun) go({ page: 'missions', mission: pinnedRun.missionId }, true)
          setInspectRun(undefined)
          setDrawerMode(null)
          setSelectedNodeCode(null)
        }}
        onOpenRepoChat={(code) => {
          if (pinnedRun) go({ page: 'missions', mission: pinnedRun.missionId }, true)
          setSelectedNodeCode(code)
          setDrawerMode('chat')
        }}
        onGuideRun={(runId, msg) =>
          submitForm(() => apiGuideRun(runId, msg), t('引导已发送', 'Guidance sent'))
        }
        onSendMessage={(toThreadId, body) =>
          selectedMission
            ? submitForm(
                () =>
                  sendMessage(selectedMission.id, {
                    ...(toThreadId ? { toThreadId } : {}),
                    type: 'note',
                    body,
                  }),
                t('消息已发送', 'Message sent'),
              )
            : Promise.resolve()
        }
        onAskRepo={(threadId, body) =>
          selectedMission
            ? submitForm(
                () => apiAskRepoThread(selectedMission.id, threadId, body),
                t('已发送，等待仓库回答', 'Sent; waiting for the repository'),
              )
            : Promise.resolve()
        }
        onTogglePause={async (runId, state) => {
          await runAction(
            () =>
              state === 'paused'
                ? apiResumeRun(runId)
                : apiPauseRun(runId, '操作员暂停'),
            state === 'paused' ? t('已恢复', 'Resumed') : t('已暂停', 'Paused'),
          )
        }}
        onCancelRun={(runId) =>
          runAction(() => apiCancelRun(runId, '操作员终止'), t('已终止运行', 'Run stopped'))
        }
        onRetryRun={(runId) =>
          runAction(() => apiRetryRun(runId), t('已重新入队', 'Retry queued'))
        }
        onRetryRunFinalization={async (runId) => {
          setBusy(true)
          try {
            const { run } = await apiRetryRunFinalization(runId)
            if (run.finalization?.state === 'completed') {
              notify(t('结果归档已完成', 'Result finalized'), run.id)
            } else if (run.finalization?.state === 'retrying') {
              notify(
                t('结果归档仍未完成', 'Result handoff still incomplete'),
                run.finalization.lastError || t('系统会继续自动重试。', 'Matrix Agent will keep retrying automatically.'),
              )
            } else {
              notify(
                t('结果归档处理中', 'Result handoff is still processing'),
                t('归档任务仍在执行，状态会自动更新。', 'The finalization job is still running; status will update automatically.'),
              )
            }
            await refreshAll(true)
            if (activeMission.current) await loadSnapshot(activeMission.current)
          } catch (error) {
            notify(t('重试结果归档失败', 'Unable to retry finalization'), apiErrorMessage(error, locale))
            throw error
          } finally {
            setBusy(false)
          }
        }}
        onAcceptEvidence={(runId) =>
          runAction(() => apiAcceptEvidence(runId, '作战室验收'), t('证据已验收', 'Evidence accepted'))
        }
        onApprovePlan={() =>
          selectedMission
            ? runAction(() => approveMissionPlan(selectedMission.id), t('计划已批准', 'Plan approved'))
            : Promise.resolve()
        }
        onStartAnalysis={() =>
          selectedMission
            ? runAction(() => startMissionAnalysis(selectedMission.id), t('分析已启动', 'Analysis started'))
            : Promise.resolve()
        }
        onStartImplementation={() =>
          selectedMission
            ? runAction(
                () => startMissionImplementation(selectedMission.id, snapshot?.assignment),
                t('已提交执行，请查看各回合的调度状态', 'Execution requested. Check each turn for dispatch status.'),
              )
            : Promise.resolve()
        }
        onCancelMission={() =>
          selectedMission
            ? runAction(
                () => cancelMission(selectedMission.id, '操作员取消任务'),
                t('任务已取消', 'Mission canceled'),
              )
            : Promise.resolve()
        }
        onAcceptStep={(stepId) =>
          selectedMission
            ? runAction(() => acceptMissionStep(selectedMission.id, stepId), t('步骤已接受', 'Step accepted'))
            : Promise.resolve()
        }
        onReworkStep={(stepId, reason) =>
          selectedMission
            ? submitForm(
                () => reworkMissionStep(selectedMission.id, stepId, reason),
                t('已退回返工', 'Returned for rework'),
              )
            : Promise.resolve()
        }
        onRetryStep={(stepId) =>
          selectedMission
            ? runAction(() => retryMissionStep(selectedMission.id, stepId), t('已重试步骤', 'Step retried'))
            : Promise.resolve()
        }
        onSkipStep={(stepId) =>
          selectedMission
            ? runAction(() => skipMissionStep(selectedMission.id, stepId), t('已记录步骤豁免', 'Step waiver recorded'))
            : Promise.resolve()
        }
        onReanalyze={() =>
          selectedMission
            ? runAction(
                () => startMissionAnalysis(selectedMission.id),
                t('已重新启动仓库分析', 'Re-analysis started'),
              )
            : Promise.resolve()
        }
        onFreezeInterface={(interfaceId) =>
          selectedMission
            ? runAction(() => freezeMissionInterface(selectedMission.id, interfaceId), t('接口已冻结', 'Interface frozen'))
            : Promise.resolve()
        }
        onResolveDecision={(missionId, decisionId) =>
          runAction(() => resolveDecision(missionId, decisionId, '已处理'), t('决策已处理', 'Decision resolved'))
        }
        onDecideApproval={async (approvalId, decision) => {
          const approval = pendingApprovals.find(item => item.id === approvalId)
          if (!approval) return
          const approve = decision === 'approved'
          if (approval.triggerType !== 'lockRelease') {
            return runAction(
              () => apiDecideApproval(approvalId, decision),
              approve ? t('已批准', 'Approved') : t('已驳回', 'Rejected'),
            )
          }
          const matchesApproval = (projection: CockpitSnapshot | null) => {
            const lock = projection?.resources.locks.find(item => item.projectCode === approval.projectCode)
            return projection?.coverage === 'complete' && approval.holderAttempt && lock?.holderRunId === approval.runId
              && lock.holderAttempt === approval.holderAttempt
              && projection.requests.some(item => item.kind === 'approval' && item.id === approvalId && item.runId === approval.runId)
          }
          const unavailable = t('无法核对持锁回合，请刷新后重试', 'Cannot verify lock holder. Refresh and retry.')
          if (cockpitStale || !matchesApproval(cockpit)) {
            notify(unavailable)
            await refreshAll(true)
            return
          }
          const confirmed = await confirm({
            title: approve ? t('核对并批准解锁', 'Review and approve unlock') : t('驳回解锁申请？', 'Reject unlock request?'),
            body: `${approval.projectCode} · ${approval.runId} #${approval.holderAttempt} · ${approve
              ? t('回合将被取消，写锁将释放。等待者是否开始运行以调度结果为准。', 'Cancel this run and release the lock. The scheduler decides when waiters can start.')
              : t('持锁回合将保持停止，仓库写锁不会释放。', 'The holder will remain stopped and retain the lock.')}`,
            confirmLabel: approve ? t('批准解锁', 'Approve unlock') : t('驳回并保持写锁', 'Reject and keep lock'),
            cancelLabel: t('取消', 'Cancel'),
            danger: true,
          })
          if (!confirmed) return
          await runAction(async () => {
            try {
              if (!matchesApproval(await getCockpit())) throw new Error(unavailable)
              const result = await apiDecideApproval(approvalId, decision)
              if (result.approval.state === 'approved' && result.project?.writerLock === null) {
                notify(t('审批已批准，写锁已释放', 'Approved. Lock released.'))
              } else if (result.approval.state === 'rejected' && result.project?.writerLock === approval.runId) {
                notify(t('已驳回，仍持锁，回合未恢复', 'Rejected. Run remains stopped and locked.'))
              } else {
                notify(t('审批已处理，正在更新写锁状态', 'Decision recorded. Updating lock status.'))
              }
            } catch (error) {
              await refreshAll(true)
              throw error
            }
          })
        }}
        onDecideEscalation={(messageId, decision, body) =>
          submitForm(() => decideInbox(messageId, { decision, body }), t('已答复升级请求', 'Escalation answered'))
        }
      />

      {portfolioOpen ? (
        <Suspense fallback={<div className="desk-fallback" role="status">{t('正在加载全景…', 'Loading map…')}</div>}>
        <PortfolioGraph
          spaces={spaces}
          missions={missions}
          projects={projects}
          agents={agents}
          runs={cockpit?.runs ?? runs}
          approvals={approvals}
          onClose={() => setPortfolioOpen(false)}
          onSelectMission={openMission}
          onSelectSpace={openSpace}
        />
        </Suspense>
      ) : null}

      <ManageModals
        kind={manageModal}
        projects={projects}
        agents={agents}
        config={config}
        theme={theme}
        onClose={() => setManageModal(null)}
        onOpenRegisterRepo={() => setRegisterRepoOpen(true)}
        approvals={pendingApprovals}
        cockpit={cockpit}
        cockpitStale={cockpitStale}
        onOpenApproval={(approvalId) => {
          setManageModal(null)
          openInbox({ kind: 'approval', id: approvalId })
        }}
        onUnlockRepo={(projectId, target) => submitForm(async () => {
          try {
            const { project, approvalCreated } = await apiUnlockProject(projectId, { force: true, ...target })
            if (approvalCreated) {
              setApprovals(current => [approvalCreated, ...current.filter(item => item.id !== approvalCreated.id)])
              notify(t('已申请解锁，仍持锁，等待审批。', 'Unlock requested. Lock retained pending approval.'), approvalCreated.id)
            } else if (project.writerLock === null) {
              notify(t('写锁已释放', 'Lock released'), project.code)
            } else {
              notify(t('写锁持有者已变化，请重新核对', 'Lock holder changed. Verify again.'), project.writerLock)
            }
          } catch (error) {
            await refreshAll(true)
            throw error
          }
        })}
        onBindRepoAgent={(projectId, agentId) =>
          submitForm(() => apiUpdateProject(projectId, { agentId }), t('默认 Agent 已更新', 'Agent updated'))
        }
        onCreateAgent={(payload: CreateAgentPayload) =>
          submitForm(() => apiCreateAgent(payload), t('Agent 已创建', 'Agent created'))
        }
        onUpdateAgent={(agentId: string, patch: UpdateAgentPayload) =>
          submitForm(() => apiUpdateAgent(agentId, patch), t('Agent 已更新', 'Agent updated'))
        }
        onDeleteAgent={(agentId: string) =>
          submitForm(() => apiDeleteAgent(agentId), t('Agent 已删除', 'Agent deleted'))
        }
        onSaveConfig={async (nextConfig) => {
          try {
            const saved = await apiSaveConfig(nextConfig)
            setConfig(saved)
            notify(t('平台配置已保存', 'Config saved'))
            return true
          } catch (error) {
            notify(t('配置保存失败', 'Save failed'), apiErrorMessage(error, locale))
            return false
          }
        }}
        onResetConfig={async () => {
          try {
            const reset = await apiResetConfig()
            setConfig(reset)
            await refreshAll(true)
            notify(t('平台配置已恢复默认', 'Config reset'))
            return true
          } catch (error) {
            notify(t('恢复默认失败', 'Reset failed'), apiErrorMessage(error, locale))
            return false
          }
        }}
        onUpdateProject={(projectId, patch) =>
          submitForm(
            () => apiUpdateProject(projectId, patch),
            t('项目路由已更新', 'Project routing updated'),
          )
        }
        onToggleTheme={() => setTheme((c) => (c === 'dark' ? 'light' : 'dark'))}
        onToggleLocale={() => onLocaleChange(locale === 'zh' ? 'en' : 'zh')}
        onProbe={async (target) => {
          try {
            await probeHarnesses(target === 'all' ? undefined : target)
            await refreshAll(true)
            notify(t('引擎探测完成', 'Probe complete'))
            return true
          } catch (error) {
            notify(t('引擎探测失败', 'Probe failed'), apiErrorMessage(error, locale))
            return false
          }
        }}
        onNotify={notify}
      />

      <NewSpaceDialog
        open={spaceDialogOpen}
        projects={projects}
        space={editingSpace}
        onClose={() => {
          setSpaceDialogOpen(false)
          setEditingSpace(null)
        }}
        onCreate={handleSaveSpace}
        onOpenRegisterRepo={() => setRegisterRepoOpen(true)}
      />

      <RegisterProjectDialog
        open={registerRepoOpen}
        onClose={() => setRegisterRepoOpen(false)}
        onRegister={handleRegisterRepo}
      />

      {toast ? (
        <Toast
          title={toast.title}
          detail={toast.detail}
          onClose={dismiss}
        />
      ) : null}
    </div>
  )
}
