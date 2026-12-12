import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ConfirmProvider, useConfirm } from './components/ui/ConfirmDialog'
import { DesktopTitleBar } from './components/DesktopTitleBar'
import { NewSpaceDialog } from './components/NewSpaceDialog'
import { RegisterProjectDialog } from './components/RegisterProjectDialog'
import { Toast } from './components/Toast'
import { ManageModals, type ManageModalKind } from './components/warroom/ManageModals'
import { PageErrorBoundary } from './components/PageErrorBoundary'
import { PortfolioGraph } from './components/warroom/PortfolioGraph'
import { WarRoomCanvas } from './components/warroom/WarRoomCanvas'
import { WarRoomDrawer, type DrawerMode } from './components/warroom/WarRoomDrawer'
import { WarRoomSidebar } from './components/warroom/WarRoomSidebar'
import {
  acceptEvidence as apiAcceptEvidence,
  acceptMissionStep,
  apiErrorMessage,
  approveMissionPlan,
  askRepoThread as apiAskRepoThread,
  cancelMission,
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
  getCollaboration,
  getCollaborationSummary,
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
  reworkMissionStep,
  saveConfig as apiSaveConfig,
  sendMessage,
  startMissionAnalysis,
  startMissionImplementation,
  subscribeToEvents,
  unlockProject as apiUnlockProject,
  updateAgent as apiUpdateAgent,
  updateMissionMemory as apiUpdateMissionMemory,
  updateProject as apiUpdateProject,
  updateSpace as apiUpdateSpace,
  type CreateAgentPayload,
  type CreateSpacePayload,
  type RegisterProjectPayload,
  type UpdateAgentPayload,
} from './api'
import {
  applyUiScale,
  desktopBridge,
  installDesktopShell,
  nextUiScale,
  readStoredUiScale,
  resetUiScale,
} from './desktop'
import { getCopy } from './i18n'
import { LocaleProvider, useLocale } from './LocaleContext'
import type {
  Approval,
  CollaborationSnapshot,
  CustomAgent,
  Locale,
  Mission,
  MissionAction,
  MissionIntent,
  PlatformConfig,
  Project,
  Run,
  RunState,
  Runner,
  Space,
  ThemeMode,
  ToastMessage,
} from './types'

const ACTIVE_RUN_STATES = new Set<RunState>([
  'running',
  'paused',
  'waiting',
  'blocked',
  'queued',
])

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

function readStoredTheme(): ThemeMode {
  try {
    return window.localStorage.getItem('relay.theme') === 'light' ? 'light' : 'dark'
  } catch {
    return 'dark'
  }
}

function normalizeSnapshot(raw: CollaborationSnapshot): CollaborationSnapshot {
  return {
    ...raw,
    threads: raw.threads ?? [],
    edges: raw.edges ?? [],
    messages: raw.messages ?? [],
    turns: raw.turns ?? [],
    escalations: raw.escalations ?? [],
    steps: raw.steps ?? [],
    acks: raw.acks ?? [],
    interfaces: raw.interfaces ?? [],
    relations: raw.relations ?? [],
    decisions: raw.decisions ?? [],
    progress: raw.progress ?? [],
    verifications: raw.verifications ?? [],
    memory: raw.memory ?? [],
    actions: raw.actions ?? [],
    actionLog: raw.actionLog ?? [],
    budget: raw.budget ?? { maxTurnsPerThread: 20, defaultRoundBudget: 4 },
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

  const [theme, setTheme] = useState<ThemeMode>(readStoredTheme)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    try {
      return window.innerWidth < 900
    } catch {
      return false
    }
  })
  const [uiScale, setUiScale] = useState(readStoredUiScale)

  const [spaces, setSpaces] = useState<Space[]>([])
  const [missions, setMissions] = useState<Mission[]>([])
  const [runs, setRuns] = useState<Run[]>([])
  const [approvals, setApprovals] = useState<Approval[]>([])
  const [projects, setProjects] = useState<Project[]>([])
  const [agents, setAgents] = useState<CustomAgent[]>([])
  const [config, setConfig] = useState<PlatformConfig>(EMPTY_CONFIG)

  const [selectedSpaceId, setSelectedSpaceId] = useState('')
  const [selectedMissionId, setSelectedMissionId] = useState(() => {
    try {
      return window.localStorage.getItem('relay.missionId') ?? ''
    } catch {
      return ''
    }
  })
  const [snapshot, setSnapshot] = useState<CollaborationSnapshot | null>(null)
  const [composeNewTaskMode, setComposeNewTaskMode] = useState(false)

  const [drawerMode, setDrawerMode] = useState<DrawerMode>(null)
  const [selectedNodeCode, setSelectedNodeCode] = useState<string | null>(null)
  const [manageModal, setManageModal] = useState<ManageModalKind>(null)

  const [spaceDialogOpen, setSpaceDialogOpen] = useState(false)
  const [editingSpace, setEditingSpace] = useState<Space | null>(null)
  const [registerRepoOpen, setRegisterRepoOpen] = useState(false)
  const [portfolioOpen, setPortfolioOpen] = useState(false)

  const [busy, setBusy] = useState(false)
  const [streamConnected, setStreamConnected] = useState(true)
  const [toast, setToast] = useState<ToastMessage | null>(null)

  const refreshTimerRef = useRef<number | null>(null)
  const snapshotTimerRef = useRef<number | null>(null)
  const snapshotRequestRef = useRef(0)
  const refreshPromiseRef = useRef<Promise<void> | null>(null)
  const lastAlertSignatureRef = useRef('')

  const notify = useCallback((title: string, detail?: string) => {
    setToast({ title, detail })
  }, [])

  const applyBootstrap = useCallback(
    (data: Awaited<ReturnType<typeof getBootstrap>>) => {
      const sortedMissions = [...data.missions].sort((a, b) =>
        (b.updated ?? '').localeCompare(a.updated ?? ''),
      )
      setMissions(sortedMissions)
      setRuns(data.runs)
      setApprovals(data.approvals)
      setProjects(data.projects)
      setConfig(data.config)
      if (data.agents) setAgents(data.agents)
      if (data.spaces) {
        setSpaces(data.spaces)
        setSelectedSpaceId((curr) =>
          data.spaces!.some((s) => s.id === curr) ? curr : data.spaces![0]?.id ?? '',
        )
      }
      setSelectedMissionId((curr) => {
        if (sortedMissions.some((m) => m.id === curr)) return curr
        return sortedMissions[0]?.id ?? ''
      })
    },
    [],
  )

  const refreshAll = useCallback(
    async (quiet = false): Promise<void> => {
      if (refreshPromiseRef.current) return refreshPromiseRef.current
      const task = (async () => {
        try {
          const data = await getBootstrap()
          applyBootstrap(data)
        } catch (error) {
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

  const selectedSpace = useMemo(() => {
    const explicitlySelected = missions.find((m) => m.id === selectedMissionId)
    if (explicitlySelected && !explicitlySelected.spaceId) return undefined
    return spaces.find((s) => s.id === selectedSpaceId) ?? spaces[0]
  }, [missions, selectedMissionId, selectedSpaceId, spaces])
  const scopedMissions = useMemo(
    () =>
      selectedSpace
        ? missions.filter((m) => m.spaceId === selectedSpace.id)
        : missions,
    [missions, selectedSpace],
  )
  const selectedMission =
    scopedMissions.find((m) => m.id === selectedMissionId) ?? scopedMissions[0]

  const loadSnapshot = useCallback(async (missionId: string | undefined) => {
    if (!missionId) {
      snapshotRequestRef.current += 1
      setSnapshot(null)
      return
    }
    const requestId = ++snapshotRequestRef.current
    try {
      const data = normalizeSnapshot(await getCollaboration(missionId))
      if (requestId === snapshotRequestRef.current) setSnapshot(data)
    } catch {
      // ignore transient fetch errors
    }
  }, [])

  const loadMissionProgressive = useCallback(async (missionId: string | undefined) => {
    if (!missionId) {
      snapshotRequestRef.current += 1
      setSnapshot(null)
      return
    }
    const requestId = ++snapshotRequestRef.current
    try {
      const summary = normalizeSnapshot(await getCollaborationSummary(missionId))
      if (requestId !== snapshotRequestRef.current) return
      setSnapshot(summary)
      await new Promise<void>((resolve) => {
        window.requestAnimationFrame(() => resolve())
      })
      const full = normalizeSnapshot(await getCollaboration(missionId))
      if (requestId === snapshotRequestRef.current) setSnapshot(full)
    } catch {
      // Summary is an optimization; fall back to the full snapshot.
      try {
        const full = normalizeSnapshot(await getCollaboration(missionId))
        if (requestId === snapshotRequestRef.current) setSnapshot(full)
      } catch {
        // ignore transient fetch errors
      }
    }
  }, [])

  useEffect(() => {
    void loadMissionProgressive(selectedMission?.id)
  }, [loadMissionProgressive, selectedMission?.id])

  useEffect(() => {
    if (!selectedMission?.id) return
    try {
      window.localStorage.setItem('relay.missionId', selectedMission.id)
    } catch {
      // ignore
    }
  }, [selectedMission?.id])

  useEffect(() => {
    document.documentElement.dataset.theme = theme
    try {
      window.localStorage.setItem('relay.theme', theme)
    } catch {
      // ignore
    }
  }, [theme])

  useEffect(() => {
    applyUiScale(uiScale)
  }, [uiScale])

  useEffect(() => {
    // The fixed sidebar would eat the whole canvas on a phone-sized window, so
    // narrow viewports start collapsed and reopen only on explicit request.
    if (typeof window.matchMedia !== 'function') return
    const query = window.matchMedia('(max-width: 900px)')
    const handleChange = (event: MediaQueryListEvent) => {
      if (event.matches) setSidebarCollapsed(true)
    }
    query.addEventListener('change', handleChange)
    return () => query.removeEventListener('change', handleChange)
  }, [])

  useEffect(() => {
    if (!toast) return
    const timer = window.setTimeout(() => setToast(null), 4200)
    return () => window.clearTimeout(timer)
  }, [toast])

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

  const hasActiveRuns = runs.some((r) => ACTIVE_RUN_STATES.has(r.state))
  useEffect(() => {
    if (!hasActiveRuns) return
    const timer = window.setInterval(() => {
      void refreshAll(true)
      if (selectedMission?.id) void loadSnapshot(selectedMission.id)
    }, 6_000)
    return () => window.clearInterval(timer)
  }, [hasActiveRuns, loadSnapshot, refreshAll, selectedMission?.id])

  useEffect(() => {
    const scheduleRefresh = (delay: number) => {
      if (refreshTimerRef.current !== null) window.clearTimeout(refreshTimerRef.current)
      refreshTimerRef.current = window.setTimeout(() => {
        refreshTimerRef.current = null
        void refreshAll(true)
      }, delay)
    }

    const scheduleSnapshot = (delay: number) => {
      if (!selectedMission?.id) return
      if (snapshotTimerRef.current !== null) window.clearTimeout(snapshotTimerRef.current)
      snapshotTimerRef.current = window.setTimeout(() => {
        snapshotTimerRef.current = null
        void loadSnapshot(selectedMission.id)
      }, delay)
    }

    const unsubscribe = subscribeToEvents({
      onOpen: () => {
        setStreamConnected(true)
        scheduleRefresh(150)
        scheduleSnapshot(200)
      },
      onError: () => {
        setStreamConnected(false)
      },
      onEvent: (type, payload) => {
        if (type === 'run.log.chunk') return
        if (type === 'run.updated' && payload && typeof payload === 'object') {
          const ev = payload as { runId?: string; patch?: Partial<Run> }
          if (ev.runId && ev.patch) {
            setRuns((curr) =>
              curr.map((r) => (r.id === ev.runId ? { ...r, ...ev.patch } : r)),
            )
            return
          }
        }
        if (type === 'run.event.appended' && payload && typeof payload === 'object') {
          const ev = payload as {
            runId?: string
            event?: { text?: string; textEn?: string }
          }
          if (ev.runId && ev.event?.text) {
            setRuns((curr) =>
              curr.map((r) =>
                r.id === ev.runId
                  ? {
                      ...r,
                      lastEvent: ev.event!.text!,
                      lastEventEn: ev.event!.textEn ?? ev.event!.text!,
                      currentActivity: ev.event!.text!,
                      currentActivityEn: ev.event!.textEn ?? ev.event!.text!,
                    }
                  : r,
              ),
            )
            return
          }
        }
        scheduleRefresh(700)
        scheduleSnapshot(700)
      },
    })

    return () => {
      unsubscribe()
      if (refreshTimerRef.current !== null) window.clearTimeout(refreshTimerRef.current)
      if (snapshotTimerRef.current !== null) window.clearTimeout(snapshotTimerRef.current)
    }
  }, [loadSnapshot, refreshAll, selectedMission?.id])

  const runAction = async (fn: () => Promise<unknown>, successTitle?: string) => {
    setBusy(true)
    try {
      await fn()
      if (successTitle) notify(successTitle)
      await refreshAll(true)
      if (selectedMission?.id) await loadSnapshot(selectedMission.id)
    } catch (error) {
      notify(t('操作失败', 'Action failed'), apiErrorMessage(error, locale))
    } finally {
      setBusy(false)
    }
  }

  const pendingApprovals = approvals.filter((a) => a.state === 'pending')
  const pendingEscalationsCount = (snapshot?.escalations ?? []).filter(
    (e) => e.state === 'pending',
  ).length
  const openDecisionsCount = (snapshot?.decisions ?? []).filter(
    (d) => d.state === 'needs_human',
  ).length
  const pendingDecisionsCount =
    pendingApprovals.length + pendingEscalationsCount + openDecisionsCount

  const activeRunCount = runs.filter((r) => ACTIVE_RUN_STATES.has(r.state)).length

  useEffect(() => {
    const sig = `${selectedMission?.id ?? ''}:${selectedMission?.phase ?? ''}:${pendingDecisionsCount}`
    if (sig === lastAlertSignatureRef.current) return
    lastAlertSignatureRef.current = sig
    if (!document.hidden || !selectedMission) return

    const bridge = desktopBridge()
    if (pendingDecisionsCount > 0) {
      bridge?.notify?.(
        t('有事项等你拍板', 'Decision needed'),
        `${selectedMission.name} · ${t(`${pendingDecisionsCount} 项待处理`, `${pendingDecisionsCount} pending`)}`,
      )
    } else if (selectedMission.phase === 'completed') {
      bridge?.notify?.(t('需求已交付完成', 'Mission completed'), selectedMission.name)
    }
  }, [pendingDecisionsCount, selectedMission, t])

  const runners: Runner[] = config.harnesses.map((h) => ({
    harness: h.harness,
    status: h.enabled ? h.status : 'offline',
    latency: `${h.latencyMs} ms`,
    queue: h.queue,
  }))

  const handlePrimaryAction = () => {
    if (!selectedMission) return
    const activePhase = snapshot?.mission.phase ?? selectedMission.phase ?? 'draft'
    const planState = snapshot?.plan?.state
    if (
      planState === 'aligned' &&
      !['implementing', 'verifying', 'completed', 'canceled'].includes(activePhase)
    ) {
      void runAction(
        () => startMissionImplementation(selectedMission.id),
        t('已启动并发实现', 'Implementation started'),
      )
      return
    }
    if (snapshot?.plan && planState !== 'aligned' && planState !== 'superseded') {
      void runAction(async () => {
        await approveMissionPlan(selectedMission.id)
        await startMissionImplementation(selectedMission.id)
      }, t('方案已确认，各仓库开始并发干活', 'Plan approved & started'))
      return
    }
    if (activePhase === 'draft') {
      void runAction(
        () => startMissionAnalysis(selectedMission.id),
        t('已启动仓库分析', 'Repository analysis started'),
      )
    }
  }

  const handleExecuteMissionAction = async (action: MissionAction) => {
    if (!selectedMission) return
    await runAction(
      () => apiExecuteMissionAction(selectedMission.id, action.id, action.kind),
      action.label,
    )
  }

  const handleLogMissionAction = (action: MissionAction) => {
    if (!selectedMission) return
    void apiExecuteMissionAction(selectedMission.id, action.id, action.kind)
      .then((result) => {
        setSnapshot((current) =>
          current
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
  ) => {
    if (asNewTask || !selectedMission) {
      if (!selectedSpace) return
      await runAction(async () => {
        const title = text.length > 36 ? `${text.slice(0, 35).trimEnd()}…` : text
        const created = await apiCreateSpaceTask(selectedSpace.id, {
          name: title,
          brief: text,
          intent,
        })
        setSelectedMissionId(created.id)
        await loadSnapshot(created.id)
      }, intent === 'ask'
        ? t('新问题已创建，正在收齐仓库回复', 'Question created; collecting repo replies')
        : t('新需求已创建并启动分析', 'Task created & analyzing'))
      return
    }

    if (targetCode !== 'ALL') {
      const targetRun = runs.find(
        (r) =>
          r.missionId === selectedMission.id &&
          r.projectCode.toUpperCase() === targetCode.toUpperCase() &&
          ACTIVE_RUN_STATES.has(r.state),
      )
      if (targetRun) {
        await runAction(
          () => apiGuideRun(targetRun.id, text),
          t(`已发送引导至 ${targetCode}`, `Guided ${targetCode}`),
        )
        return
      }
      const targetThread = (snapshot?.threads ?? []).find(
        (th) => th.projectCode.toUpperCase() === targetCode.toUpperCase(),
      )
      await runAction(
        () =>
          sendMessage(selectedMission.id, {
            ...(targetThread ? { toThreadId: targetThread.id } : {}),
            type: 'note',
            body: text,
          }),
        t(`消息已发送至 ${targetCode}`, `Sent to ${targetCode}`),
      )
      return
    }

    await runAction(
      () => sendMessage(selectedMission.id, { type: 'note', body: text }),
      t('已广播至作战室', 'Broadcast sent'),
    )
  }

  const handleSaveSpace = async (payload: CreateSpacePayload) => {
    if (editingSpace) {
      const updated = await apiUpdateSpace(editingSpace.id, payload)
      setSelectedSpaceId(updated.id)
      setSpaceDialogOpen(false)
      setEditingSpace(null)
      await refreshAll(true)
      notify(t(`空间「${updated.name}」已更新`, 'Space updated'))
    } else {
      const created = await apiCreateSpace(payload)
      setSelectedSpaceId(created.id)
      setSelectedMissionId('')
      setSpaceDialogOpen(false)
      await refreshAll(true)
      notify(t(`空间「${created.name}」已创建`, 'Space created'))
    }
  }

  const handleRegisterRepo = async (payload: RegisterProjectPayload) => {
    const project = await apiRegisterProject(payload)
    setRegisterRepoOpen(false)
    await refreshAll(true)
    notify(t('仓库已注册', 'Repository registered'), `${project.code} · ${project.path}`)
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

  return (
    <div
      className="wr-root"
      data-theme={theme}
      data-motion={config.motionMode}
      data-drawer={drawerMode ? 'true' : undefined}
    >
      <DesktopTitleBar
        activeRuns={activeRunCount}
        onRequestClose={() => void requestDesktopClose()}
      />

      <div className="wr-shell">
        <WarRoomSidebar
          collapsed={sidebarCollapsed}
          spaces={spaces}
          missions={missions}
          selectedSpaceId={selectedSpace?.id ?? ''}
          selectedMissionId={selectedMission?.id ?? ''}
          pendingDecisionsCount={pendingDecisionsCount}
          runners={runners}
          theme={theme}
          locale={locale}
          onToggleCollapse={() => setSidebarCollapsed(true)}
          onSelectSpace={(spaceId) => {
            setSelectedSpaceId(spaceId)
            const first = missions.find((m) => m.spaceId === spaceId)
            setSelectedMissionId(first?.id ?? '')
            setComposeNewTaskMode(false)
            setDrawerMode(null)
            setSelectedNodeCode(null)
          }}
          onSelectMission={(missionId) => {
            const target = missions.find((m) => m.id === missionId)
            setSelectedSpaceId(target?.spaceId ?? '')
            setSelectedMissionId(missionId)
            setComposeNewTaskMode(false)
            setDrawerMode(null)
            setSelectedNodeCode(null)
          }}
          onCreateSpace={() => {
            setEditingSpace(null)
            setSpaceDialogOpen(true)
          }}
          onEditSpace={(space) => {
            setEditingSpace(space)
            setSpaceDialogOpen(true)
          }}
          onQuickNewTask={(spaceId) => {
            setSelectedSpaceId(spaceId)
            setComposeNewTaskMode(true)
            setDrawerMode(null)
          }}
          onOpenDecisions={() => {
            setSelectedNodeCode(null)
            setDrawerMode('decisions')
          }}
          onOpenRepos={() => setManageModal('repos')}
          onOpenAgents={() => setManageModal('agents')}
          onOpenSettings={() => setManageModal('settings')}
          onOpenPortfolio={() => setPortfolioOpen(true)}
          onToggleTheme={() => setTheme((c) => (c === 'dark' ? 'light' : 'dark'))}
          onToggleLocale={() => onLocaleChange(locale === 'zh' ? 'en' : 'zh')}
        />

        <PageErrorBoundary resetKey={`canvas:${selectedMission?.id ?? 'none'}`}>
          <WarRoomCanvas
            sidebarCollapsed={sidebarCollapsed}
            streamConnected={streamConnected}
            space={selectedSpace}
            mission={selectedMission}
            snapshot={snapshot}
            projects={projects}
            runs={runs}
            agents={agents}
            pendingApprovals={pendingApprovals}
            selectedNodeCode={drawerMode === 'node' ? selectedNodeCode : null}
            busy={busy}
            composeNewTaskMode={composeNewTaskMode}
            onExpandSidebar={() => setSidebarCollapsed(false)}
            onSelectNode={(code) => {
              setSelectedNodeCode(code)
              setDrawerMode('node')
            }}
            onOpenCoordinator={() => {
              setSelectedNodeCode(null)
              setDrawerMode('coordinator')
            }}
            onOpenMessages={() => {
              setSelectedNodeCode(null)
              setDrawerMode('messages')
            }}
            onOpenRepoChat={(code) => {
              setSelectedNodeCode(code)
              setDrawerMode('chat')
            }}
            onOpenDecisions={() => {
              setSelectedNodeCode(null)
              setDrawerMode('decisions')
            }}
            onCreateSpace={() => {
              setEditingSpace(null)
              setSpaceDialogOpen(true)
            }}
            onRegisterRepo={() => setRegisterRepoOpen(true)}
            onPrimaryAction={handlePrimaryAction}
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
            onSetComposeNewTaskMode={setComposeNewTaskMode}
            onNotify={notify}
          />
        </PageErrorBoundary>
      </div>

      <WarRoomDrawer
        mode={drawerMode}
        nodeCode={selectedNodeCode}
        mission={selectedMission}
        snapshot={snapshot}
        projects={projects}
        runs={runs}
        pendingApprovals={pendingApprovals}
        busy={busy}
        onClose={() => {
          setDrawerMode(null)
          setSelectedNodeCode(null)
        }}
        onOpenRepoChat={(code) => {
          setSelectedNodeCode(code)
          setDrawerMode('chat')
        }}
        onGuideRun={(runId, msg) =>
          runAction(() => apiGuideRun(runId, msg), t('引导已发送', 'Guidance sent'))
        }
        onSendMessage={(toThreadId, body) =>
          selectedMission
            ? runAction(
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
            ? runAction(
                () => apiAskRepoThread(selectedMission.id, threadId, body),
                t('已发送，等待仓库回答', 'Sent; waiting for the repository'),
              )
            : Promise.resolve()
        }
        onTogglePause={async (runId) => {
          const target = runs.find((r) => r.id === runId)
          if (!target) return
          await runAction(
            () =>
              target.state === 'paused'
                ? apiResumeRun(runId)
                : apiPauseRun(runId, '操作员暂停'),
            target.state === 'paused' ? t('已恢复', 'Resumed') : t('已暂停', 'Paused'),
          )
        }}
        onCancelRun={(runId) =>
          runAction(() => apiCancelRun(runId, '操作员终止'), t('已终止运行', 'Run stopped'))
        }
        onRetryRun={(runId) =>
          runAction(() => apiRetryRun(runId), t('已重新入队', 'Retry queued'))
        }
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
                () => startMissionImplementation(selectedMission.id),
                t('并发实现已启动', 'Implementation started'),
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
            ? runAction(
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
        onResolveDecision={(decisionId) =>
          selectedMission
            ? runAction(() => resolveDecision(selectedMission.id, decisionId, '已处理'), t('决策已处理', 'Decision resolved'))
            : Promise.resolve()
        }
        onDecideApproval={(approvalId, decision) =>
          runAction(
            () => apiDecideApproval(approvalId, decision),
            decision === 'approved' ? t('已批准', 'Approved') : t('已驳回', 'Rejected'),
          )
        }
        onDecideEscalation={(messageId, decision, body) =>
          runAction(() => decideInbox(messageId, { decision, body }), t('已答复升级请求', 'Escalation answered'))
        }
      />

      {portfolioOpen ? (
        <PortfolioGraph
          spaces={spaces}
          missions={missions}
          projects={projects}
          agents={agents}
          runs={runs}
          approvals={approvals}
          onClose={() => setPortfolioOpen(false)}
          onSelectMission={(missionId) => {
            const target = missions.find((mission) => mission.id === missionId)
            setSelectedSpaceId(target?.spaceId ?? '')
            setSelectedMissionId(missionId)
            setComposeNewTaskMode(false)
            setDrawerMode(null)
            setSelectedNodeCode(null)
            setPortfolioOpen(false)
          }}
          onSelectSpace={(spaceId) => {
            setSelectedSpaceId(spaceId)
            const first = missions.find((mission) => mission.spaceId === spaceId)
            setSelectedMissionId(first?.id ?? '')
            setComposeNewTaskMode(false)
            setDrawerMode(null)
            setSelectedNodeCode(null)
            setPortfolioOpen(false)
          }}
        />
      ) : null}

      <ManageModals
        kind={manageModal}
        projects={projects}
        agents={agents}
        config={config}
        theme={theme}
        onClose={() => setManageModal(null)}
        onOpenRegisterRepo={() => setRegisterRepoOpen(true)}
        onUnlockRepo={(projectId) =>
          runAction(() => apiUnlockProject(projectId, { force: true }), t('写锁已释放', 'Lock released'))
        }
        onBindRepoAgent={(projectId, agentId) =>
          runAction(() => apiUpdateProject(projectId, { agentId }), t('默认 Agent 已更新', 'Agent updated'))
        }
        onCreateAgent={(payload: CreateAgentPayload) =>
          runAction(() => apiCreateAgent(payload), t('Agent 已创建', 'Agent created'))
        }
        onUpdateAgent={(agentId: string, patch: UpdateAgentPayload) =>
          runAction(() => apiUpdateAgent(agentId, patch), t('Agent 已更新', 'Agent updated'))
        }
        onDeleteAgent={(agentId: string) =>
          runAction(() => apiDeleteAgent(agentId), t('Agent 已删除', 'Agent deleted'))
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
          runAction(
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
          onClose={() => setToast(null)}
        />
      ) : null}
    </div>
  )
}
