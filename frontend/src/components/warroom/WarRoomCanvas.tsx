import {
  BookOpenText, Bot, CheckCheck, Ellipsis, LayoutList, MessageSquare, Radio, Network, Orbit, Rewind, ScanEye, Send, Snowflake, X,
} from 'lucide-react'
import {
  type PositionedNode,
  REPLAY_DURATION_MS,
  CINEMATIC_KEY,
  readCinematic,
  toMillis,
  computeOrbitPosition,
  computeBezierGeometry,
  type Rect,
  clampPct,
  pickLatestRun,
  nodeToneFromState,
  nodeWidthPx,
  nodeHeightPx,
  placeLabel,
} from './orbitLayout'
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, FormEvent, MouseEvent as ReactMouseEvent } from 'react'
import { saveTextFile } from '../../desktop'
import { getMissionConversation } from '../../api'
import { useLocale } from '../../LocaleContext'
import { TaskOverview } from './TaskOverview'
import { MissionConversation } from './MissionConversation'
import { MissionReplayPanel } from './MissionReplayPanel'
import { answerRoundRows, answerTargetLabel, finalizationLabel, pendingFinalizations } from './finalizationModel'
import { stepLabel } from './MissionDispatch'
import { CollaborationRoom, type InterventionProps } from './CollaborationRoom'
import type { ExecuteAction } from './MissionProgress'
import { pendingDecisions } from '../../state/workspace'
import { CommandBar } from './CommandBar'
import type { SendCommand } from '../../state/useCommandComposer'
import { useIntervention } from '../../state/useIntervention'
import { useTabState } from '../../state/useTabState'
import type { ManagedView } from '../../state/stationRoute'
import { ReplayControls } from './ReplayControls'
import './mission-optics.css'
import './warroom-cinema.css'
import type {
  Approval,
  CollaborationSnapshot,
  CustomAgent,
  Mission,
  MissionAction,
  MissionInterface,
  MissionMemoryKind,
  MissionMemoryState,
  MissionMessage,
  Project,
  RelationType,
  Run,
  Space,
} from '../../types'
import { formatClock } from '../../utils'
import { agentPortrait } from '../AgentBadge'
import {
  plainInterfaceState,
  plainMessageType,
  plainState,
  messageTopic,
  runSummary,
  summarizeForPill,
} from './plainLanguage'

const NexusGraph = lazy(() => import('./NexusGraph').then(module => ({ default: module.NexusGraph })))
const ManagedConversation = lazy(() => import('./ManagedConversation').then(module => ({ default: module.ManagedConversation })))
const RelayStage = lazy(() => import('./RelayStage').then(module => ({ default: module.RelayStage })))
const ManagedDeliveryView = lazy(() => import('./ManagedDeliveryView').then(module => ({ default: module.ManagedDeliveryView })))

interface WarRoomCanvasProps extends InterventionProps {
  sidebarCollapsed: boolean
  space?: Space
  mission?: Mission
  snapshot: CollaborationSnapshot | null
  stale: boolean
  projects: Project[]
  runs: Run[]
  agents: CustomAgent[]
  pendingApprovals: Approval[]
  selectedNodeCode: string | null
  busy: boolean
  composeNewTaskMode: boolean
  onEditSpace: (space: Space) => void
  onBack: () => void
  onSelectNode: (projectCode: string, runId?: string, attempt?: number) => void
  onOpenCoordinator: () => void
  onOpenMessages: () => void
  onOpenRepoChat: (code: string) => void
  onOpenDecisions: () => void
  onFreezeInterface: (interfaceId: string) => void
  onCreateRelation: (from: string, to: string, type: RelationType) => Promise<void>
  onDeleteRelation: (relationId: string) => Promise<void>
  onCreateScheduleEdge: (fromThreadId: string, toThreadId: string) => Promise<void>
  onDeleteScheduleEdge: (edgeId: string) => Promise<void>
  onCreateMemory: (payload: {
    kind?: MissionMemoryKind
    title: string
    body?: string
    ownerProjectCode?: string
    state?: MissionMemoryState
  }) => Promise<void>
  onUpdateMemory: (
    memoryId: string,
    patch: { state?: MissionMemoryState; title?: string; body?: string; pinned?: boolean },
  ) => Promise<void>
  onDeleteMemory: (memoryId: string) => Promise<void>
  onRequestReview: (runId: string) => Promise<void>
  onSubmitCommand: SendCommand
  onExecuteMissionAction: ExecuteAction
  onLogMissionAction: (action: MissionAction) => void
  onSetComposeNewTaskMode: (value: boolean) => void
  onNotify: (title: string, detail?: string) => void
  linkedView?: ManagedView
  onViewChange?: (view: ManagedView) => void
}

interface PopoverChatItem {
  id: string
  sender: string
  badge: string
  body: string
  isCoordinator?: boolean
  warn?: boolean
}

interface EdgePopoverState {
  id: string
  xPct: number
  yPct: number
  title: string
  subtitle: string
  replyTargetCode?: string
  items: PopoverChatItem[]
  interfaceItem?: MissionInterface
}

export function WarRoomCanvas({
  sidebarCollapsed,
  space,
  mission,
  snapshot,
  stale,
  projects,
  runs,
  agents,
  pendingApprovals,
  selectedNodeCode,
  busy,
  composeNewTaskMode,
  onEditSpace,
  onBack,
  onSelectNode,
  onOpenCoordinator,
  onOpenMessages,
  onOpenRepoChat,
  onControl,
  onReply,
  onOpenDecisions,
  onFreezeInterface,
  onCreateRelation,
  onDeleteRelation,
  onCreateScheduleEdge,
  onDeleteScheduleEdge,
  onCreateMemory,
  onUpdateMemory,
  onDeleteMemory,
  onRequestReview,
  onSubmitCommand,
  onExecuteMissionAction,
  onLogMissionAction,
  onSetComposeNewTaskMode,
  onNotify,
  linkedView,
  onViewChange,
}: WarRoomCanvasProps) {
  const { locale, t } = useLocale()
  const [viewMode, setViewMode] = useTabState<'managed' | 'overview' | 'conversation' | 'nexus' | 'orbit' | 'room' | 'delivery'>(`mission:${mission?.id}:view`, mission?.managed ? 'managed' : 'overview')
  const [moreOpen, setMoreOpen] = useState(false)
  const intervention = useIntervention(mission?.id ?? '')
  const [cinematic, setCinematic] = useState(readCinematic)
  const [popover, setPopover] = useState<EdgePopoverState | null>(null)
  const [popoverReply, setPopoverReply] = useState('')
  const [showStandbyRepos, setShowStandbyRepos] = useState(false)
  const [hoverCode, setHoverCode] = useState<string | null>(null)
  const [replayAt, setReplayAt] = useState<number | null>(null)
  const [replayPlaying, setReplayPlaying] = useState(false)
  const [replaySpeed, setReplaySpeed] = useState(1)
  const [managedReplay, setManagedReplay] = useState<{ missionId: string; at: number; baseline: number } | null>(null)
  const replayAtRef = useRef<number | null>(null)

  const mapRef = useRef<HTMLDivElement>(null)
  const [mapSize, setMapSize] = useState({ width: 1000, height: 620 })
  const [viewportWidth, setViewportWidth] = useState(() =>
    typeof window === 'undefined' ? 1440 : window.innerWidth,
  )

  useEffect(() => {
    const onResize = () => setViewportWidth(window.innerWidth)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  useEffect(() => {
    const el = mapRef.current
    if (!el) return
    const update = () => {
      const rect = el.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0) {
        setMapSize({ width: rect.width, height: rect.height })
      }
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(el)
    return () => observer.disconnect()
  }, [space?.id, mission?.id, composeNewTaskMode, viewMode, replayAt !== null, viewportWidth, sidebarCollapsed, !!snapshot])

  useEffect(() => {
    setReplayAt(null)
    setReplayPlaying(false)
    setManagedReplay(null)
  }, [mission?.id])

  useEffect(() => {
    if (!mission?.managed || !linkedView) return
    setViewMode(linkedView === 'chat' ? 'managed' : linkedView === 'site' ? 'room' : 'delivery')
  }, [linkedView, mission?.id, mission?.managed, setViewMode])

  useEffect(() => {
    try {
      window.localStorage.setItem(CINEMATIC_KEY, cinematic ? 'on' : 'off')
    } catch {
      // Best-effort preference only.
    }
  }, [cinematic])

  useEffect(() => {
    if (!popover) return
    const handleKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') setPopover(null)
    }
    document.addEventListener('keydown', handleKey)
    return () => document.removeEventListener('keydown', handleKey)
  }, [popover])

  useEffect(() => {
    if (!moreOpen) return
    const close = (event: globalThis.KeyboardEvent) => { if (event.key === 'Escape') setMoreOpen(false) }
    document.addEventListener('keydown', close)
    return () => document.removeEventListener('keydown', close)
  }, [moreOpen])

  useEffect(() => {
    replayAtRef.current = replayAt
  }, [replayAt])

  const livePhase = snapshot?.mission.phase ?? mission?.phase ?? 'draft'
  const threads = snapshot?.threads ?? []
  const messages = snapshot?.messages ?? []
  const interfaces = snapshot?.interfaces ?? []
  const escalations = snapshot?.escalations ?? []
  const steps = snapshot?.steps ?? []
  const openDecisions = pendingDecisions(snapshot, escalations)

  const timeline = useMemo(
    () =>
      messages
        .map((message) => ({ id: message.id, at: toMillis(message.createdAt), message }))
        .filter((item) => Number.isFinite(item.at))
        .toSorted((a, b) => a.at - b.at),
    [messages],
  )
  const replayStart = timeline[0]?.at ?? 0
  const replayEnd = timeline[timeline.length - 1]?.at ?? 0
  const replayable = timeline.length >= 2 && replayEnd > replayStart
  const replaying = replayAt !== null && replayable

  useEffect(() => {
    if (!replaying) return
    const handleKey = (event: globalThis.KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable)
      ) {
        return
      }
      if (event.key === ' ') {
        event.preventDefault()
        setReplayPlaying((playing) => !playing)
      }
    }
    document.addEventListener('keydown', handleKey)
    return () => document.removeEventListener('keydown', handleKey)
  }, [replaying])

  useEffect(() => {
    if (!replayPlaying || replayAt === null) return
    let frame = 0
    let last = performance.now()
    const span = Math.max(1, replayEnd - replayStart)
    const rate = span / REPLAY_DURATION_MS
    const tick = (now: number) => {
      const delta = now - last
      last = now
      const current = replayAtRef.current
      if (current === null) return
      const next = current + delta * rate * replaySpeed
      if (next >= replayEnd) {
        replayAtRef.current = replayEnd
        setReplayAt(replayEnd)
        setReplayPlaying(false)
        return
      }
      replayAtRef.current = next
      setReplayAt(next)
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [replayPlaying, replaySpeed, replayStart, replayEnd])

  const visibleMessages = useMemo(
    () =>
      replaying
        ? messages.filter((message) => {
            const at = toMillis(message.createdAt)
            return !Number.isFinite(at) || at <= replayAt!
          })
        : messages,
    [messages, replayAt, replaying],
  )
  const visibleRuns = useMemo(
    () =>
      replaying
        ? runs.filter((run) => {
            const at = toMillis(run.startedAt)
            return !Number.isFinite(at) || at <= replayAt!
          })
        : runs,
    [replayAt, replaying, runs],
  )
  const visibleSteps = useMemo(
    () =>
      replaying
        ? steps.filter((step) => {
            const at = toMillis(step.createdAt)
            return !Number.isFinite(at) || at <= replayAt!
          })
        : steps,
    [replayAt, replaying, steps],
  )
  const visibleInterfaces = useMemo(
    () =>
      replaying
        ? interfaces.filter((item) => {
            const at = toMillis(item.createdAt)
            return !Number.isFinite(at) || at <= replayAt!
          })
        : interfaces,
    [interfaces, replayAt, replaying],
  )
  const visibleEscalations = useMemo(
    () =>
      replaying
        ? escalations.filter((item) => {
            const at = toMillis(item.createdAt)
            return !Number.isFinite(at) || at <= replayAt!
          })
        : escalations,
    [escalations, replayAt, replaying],
  )

  const replayPhase = useMemo(() => {
    if (!replaying) return livePhase
    if (visibleRuns.length === 0) return 'analyzing'
    if (replayAt === replayEnd) return livePhase
    if (visibleRuns.some(run => run.turnKind === 'verify')) return 'verifying'
    if (visibleRuns.some(run => run.turnKind === 'work')) return 'implementing'
    if (visibleRuns.some(run => run.turnKind === 'align')) return 'aligning'
    return 'analyzing'
  }, [livePhase, replayAt, replayEnd, replaying, visibleRuns])

  const activePhase = replayPhase
  const site = viewMode === 'room' && !replaying && !!mission?.managed
  const room = viewMode === 'room' && !replaying && !mission?.managed
  const conversation = viewMode === 'conversation' && !replaying
  const managed = mission?.managed && viewMode === 'managed' && !replaying
  const delivery = mission?.managed && viewMode === 'delivery' && !replaying
  const overview = viewMode === 'overview' && !replaying

  const { nodes, hiddenStandbyCount } = useMemo(() => {
    const projectById = new Map(projects.map((p) => [p.id, p]))
    const projectByCode = new Map(projects.map((p) => [p.code.toUpperCase(), p]))
    const threadByCode = new Map(threads.map((th) => [th.projectCode.toUpperCase(), th]))
    const threadById = new Map(threads.map(th => [th.id, th]))
    const reports = snapshot?.mission.analysis?.reports ?? []
    const notInvolvedSet = new Set(
      reports.filter((r) => r.involved === false).map((r) => r.projectCode.toUpperCase()),
    )

    const allCodes = new Set<string>()
    if (mission && !composeNewTaskMode) {
      for (const pid of mission.projectIds) {
        const p = projectById.get(pid)
        if (p) allCodes.add(p.code.toUpperCase())
      }
      for (const th of threads) allCodes.add(th.projectCode.toUpperCase())
    } else if (space) {
      for (const pid of space.projectIds) {
        const p = projectById.get(pid)
        if (p) allCodes.add(p.code.toUpperCase())
      }
    }

    const sortedAll = [...allCodes].toSorted()
    const activeCodes = sortedAll.filter((code) => {
      if (showStandbyRepos || !mission || composeNewTaskMode || notInvolvedSet.size === 0) return true
      if (!notInvolvedSet.has(code)) return true
      const hasRun = visibleRuns.some(
        (r) => r.missionId === mission.id && r.projectCode.toUpperCase() === code,
      )
      const hasStep = visibleSteps.some((s) => s.projectCode.toUpperCase() === code)
      return hasRun || hasStep
    })
    const visibleCodes = activeCodes.length > 0 ? activeCodes : sortedAll
    const standbyCount = Math.max(0, sortedAll.length - visibleCodes.length)

    const positioned: PositionedNode[] = visibleCodes.map((code, index) => {
      const project = projectByCode.get(code)
      const thread = composeNewTaskMode ? undefined : threadByCode.get(code)
      const repoRuns =
        mission && !composeNewTaskMode
          ? visibleRuns
              .filter(
                (run) =>
                  run.missionId === mission.id && run.projectCode.toUpperCase() === code,
              )
              .toSorted((a, b) => a.startedAt.localeCompare(b.startedAt))
          : []
      const run = pickLatestRun(repoRuns, activePhase === 'completed')
      const agent = agents.find(
        (candidate) => candidate.id === (composeNewTaskMode ? project?.agentId : run?.agentId),
      )
      const state = thread?.state === 'waiting_reply' || thread?.state === 'escalated' ? thread.state : run?.state ?? thread?.state ?? 'idle'
      const tone = state === 'queued' ? 'warn' : state === 'active' ? 'idle' : nodeToneFromState(state)

      const repoApprovals = composeNewTaskMode
        ? 0
        : pendingApprovals.filter((a) => a.projectCode.toUpperCase() === code).length
      const repoEscalations = composeNewTaskMode
        ? 0
        : visibleEscalations.filter((m) => m.state === 'pending' && m.threadId === thread?.id)
            .length
      const alertCount = repoApprovals + repoEscalations

      const repoSteps = composeNewTaskMode
        ? []
        : visibleSteps.filter((s) => s.projectCode.toUpperCase() === code)
      const doneSteps = repoSteps.filter((s) => s.state === 'done').length
      // A successful analysis run does not imply that implementation finished.
      const unfinished = repoSteps.filter(s => s.state !== 'done')
      const nextStep = unfinished.find(s => s.state === 'failed' || s.state === 'blocked')
        ?? unfinished.find(s => s.state === 'running' || s.state === 'review')
        ?? unfinished[0]
      const awaitingWork = tone === 'done' && nextStep && activePhase !== 'canceled' && activePhase !== 'completed'
      const displayState = awaitingWork ? nextStep.state : state
      const displayTone = awaitingWork ? displayState === 'running' ? 'idle' : nodeToneFromState(displayState) : tone
      const statusLabel = awaitingWork ? stepLabel(nextStep, replaying ? null : snapshot, locale)
        : state === 'active' ? t('已分配', 'Assigned') : plainState(displayState, locale)
      const progressPct =
        repoSteps.length > 0
          ? Math.round((doneSteps / repoSteps.length) * 100)
          : tone === 'done'
            ? 100
            : 0

      const ins = run?.evidence.insertions ?? 0
      const del = run?.evidence.deletions ?? 0
      const diffSummary =
        ins > 0 || del > 0
          ? `+${ins}/-${del}`
          : repoSteps.length > 0
            ? `${doneSteps}/${repoSteps.length}`
            : ''

      const pos = computeOrbitPosition(index, visibleCodes.length)

      const repoMessages = composeNewTaskMode || !replaying
        ? []
        : visibleMessages.filter((m) => {
            const fromCode = m.threadId ? threadById.get(m.threadId)?.projectCode : undefined
            const toCode =
              m.toProjectCode?.toUpperCase() ??
              (m.toThreadId ? threadById.get(m.toThreadId)?.projectCode : undefined)
            if (fromCode && toCode && fromCode.toUpperCase() !== toCode.toUpperCase()) {
              return false
            }
            return (
              (m.threadId ? threadById.get(m.threadId)?.projectCode.toUpperCase() : '') === code ||
              toCode?.toUpperCase() === code
            )
          })

      const replayMessage = replaying ? repoMessages[repoMessages.length - 1] : undefined
      const replaySummary = replayMessage
        ? summarizeForPill(
            messageTopic(replayMessage.topic, locale),
            replayMessage.body,
            plainMessageType(replayMessage.type, locale),
            46,
          )
        : undefined

      const activity =
        replaySummary ||
        (run && runSummary(run, locale)) ||
        thread?.currentGoal ||
        thread?.initialTask ||
        (mission && !composeNewTaskMode
          ? t('等待分配', 'Awaiting assignment')
          : t('已就绪，输入需求就能开工', 'Ready for your prompt'))

      return {
        code,
        name: locale === 'zh' ? project?.name ?? code : project?.nameEn ?? project?.name ?? code,
        project,
        thread,
        run,
        agent,
        xPct: pos.xPct,
        yPct: pos.yPct,
        tone: alertCount > 0 ? 'warn' : displayTone,
        statusLabel,
        activity: awaitingWork ? nextStep.title : activity,
        alertCount,
        progressPct,
        diffSummary,
      }
    })

    return { nodes: positioned, hiddenStandbyCount: standbyCount }
  }, [
    activePhase,
    agents,
    composeNewTaskMode,
    locale,
    mission,
    pendingApprovals,
    projects,
    showStandbyRepos,
    replaying,
    snapshot,
    space,
    t,
    threads,
    visibleEscalations,
    visibleMessages,
    visibleRuns,
    visibleSteps,
  ])

  const nodeByCode = useMemo(() => new Map(nodes.map((node) => [node.code, node])), [nodes])
  const threadCodeById = useMemo(
    () => new Map(threads.map((th) => [th.id, th.projectCode.toUpperCase()])),
    [threads],
  )

  const labelObstacles = useMemo(() => {
    const width = nodeWidthPx(nodes.length)
    const height = nodeHeightPx(nodes.length)
    const rects: Rect[] = nodes.map((node) => ({
      x: (node.xPct / 100) * mapSize.width - width / 2,
      y: (node.yPct / 100) * mapSize.height - height / 2,
      w: width,
      h: height,
    }))
    rects.push({
      x: mapSize.width / 2 - 92,
      y: mapSize.height / 2 - 92,
      w: 184,
      h: 184,
    })
    return rects
  }, [mapSize.height, mapSize.width, nodes])

  const { hubLinks, peerLinks } = useMemo(() => {
    if (overview || room || conversation || managed || composeNewTaskMode) return { hubLinks: [], peerLinks: [] }
    const occupied: Rect[] = []
    const hubLabels = composeNewTaskMode
      ? []
      : nodes
      .map((node) => {
        const repoMsgs = visibleMessages.filter((m) => {
          const fromCode = m.threadId ? threadCodeById.get(m.threadId) : undefined
          const toCode =
            m.toProjectCode?.toUpperCase() ??
            (m.toThreadId ? threadCodeById.get(m.toThreadId) : undefined)
          const isPeer = Boolean(fromCode && toCode && fromCode !== toCode)
          if (isPeer) return false
          return fromCode === node.code || toCode === node.code
        })
        const repoSteps = visibleSteps.filter((s) => s.projectCode.toUpperCase() === node.code)
        const latestMsg = repoMsgs[repoMsgs.length - 1]
        const activeStep =
          repoSteps.find((s) => ['running', 'review', 'blocked', 'failed'].includes(s.state)) ??
          repoSteps[repoSteps.length - 1]

        if (!latestMsg && !activeStep) return null

        const geom = computeBezierGeometry(50, 50, node.xPct, node.yPct, false)
        const label = latestMsg
          ? summarizeForPill(
              messageTopic(latestMsg.topic, locale),
              latestMsg.body,
              plainMessageType(latestMsg.type, locale),
              18,
            )
          : summarizeForPill(
              activeStep!.title,
              activeStep!.description,
              plainState(activeStep!.state, locale),
              18,
            )
        const placed = placeLabel(
          { x: 50, y: 50 },
          { x: node.xPct, y: node.yPct },
          { x: geom.cx, y: geom.cy },
          label.length,
          mapSize,
          labelObstacles,
          occupied,
          [0.44, 0.82],
        )
        occupied.push(placed.rect)

        const items: PopoverChatItem[] = repoMsgs.slice(-6).map((msg) => ({
          id: msg.id,
          sender: msg.authorType === 'system' ? t('系统记录', 'System record') : msg.authorName,
          badge: plainMessageType(msg.type, locale),
          body: msg.body,
          isCoordinator: msg.authorType !== 'agent',
          warn: msg.type === 'escalation' || msg.state === 'pending',
        }))
        if (items.length === 0 && activeStep) {
          items.push({
            id: activeStep.id,
            sender: t('计划步骤', 'Plan step'),
            badge: plainState(activeStep.state, locale),
            body: activeStep.description || activeStep.title,
            isCoordinator: true,
            warn: activeStep.state === 'blocked' || activeStep.state === 'failed',
          })
        }

        return {
          code: node.code,
          geom,
          labelX: placed.xPct,
          labelY: placed.yPct,
          label,
          warn:
            node.tone === 'warn' ||
            repoMsgs.some((m) => m.type === 'escalation' && m.state === 'pending'),
          items,
        }
      })
      .filter((item): item is NonNullable<typeof item> => Boolean(item))

    const peerLabels = composeNewTaskMode
      ? []
      : (() => {
    const pairMap = new Map<
      string,
      {
        id: string
        a: PositionedNode
        b: PositionedNode
        latestFrom: PositionedNode
        latestTo: PositionedNode
        messages: MissionMessage[]
        interfaces: MissionInterface[]
        warn: boolean
        label: string
      }
    >()

    const ensurePair = (c1: string, c2: string) => {
      const [left, right] = c1 < c2 ? [c1, c2] : [c2, c1]
      const key = `${left}--${right}`
      let entry = pairMap.get(key)
      if (!entry) {
        const a = nodeByCode.get(left)
        const b = nodeByCode.get(right)
        if (!a || !b) return null
        entry = {
          id: key,
          a,
          b,
          latestFrom: a,
          latestTo: b,
          messages: [],
          interfaces: [],
          warn: false,
          label: '',
        }
        pairMap.set(key, entry)
      }
      return entry
    }

    for (const iface of visibleInterfaces) {
      const from = iface.fromProjectCode.toUpperCase()
      const to = iface.toProjectCode.toUpperCase()
      if (from === to) continue
      const entry = ensurePair(from, to)
      if (!entry) continue
      entry.interfaces.push(iface)
      if (iface.state === 'conflict') entry.warn = true
    }

    for (const msg of visibleMessages) {
      if (msg.authorType !== 'agent') continue
      const fromCode = msg.threadId ? threadCodeById.get(msg.threadId) : undefined
      const toCode =
        msg.toProjectCode?.toUpperCase() ??
        (msg.toThreadId ? threadCodeById.get(msg.toThreadId) : undefined)
      if (!fromCode || !toCode || fromCode === toCode) continue
      const entry = ensurePair(fromCode, toCode)
      if (!entry) continue
      entry.messages.push(msg)
      const fromNode = nodeByCode.get(fromCode)
      const toNode = nodeByCode.get(toCode)
      if (fromNode && toNode) {
        entry.latestFrom = fromNode
        entry.latestTo = toNode
      }
      if (msg.type === 'question' && msg.state === 'pending') entry.warn = true
    }

    return [...pairMap.values()].map((entry) => {
      const latestMsg = entry.messages[entry.messages.length - 1]
      const primaryIface = entry.interfaces[0]
      const label = latestMsg
        ? `${entry.latestFrom.code}→${entry.latestTo.code} · ${summarizeForPill(
            latestMsg.topic,
            latestMsg.body,
            plainMessageType(latestMsg.type, locale),
            16,
          )}`
        : primaryIface
          ? summarizeForPill(primaryIface.topic, primaryIface.proposal, t('接口对接', 'Interface'), 18)
          : t('仓库沟通', 'Sync')
      const geom = computeBezierGeometry(
        entry.latestFrom.xPct,
        entry.latestFrom.yPct,
        entry.latestTo.xPct,
        entry.latestTo.yPct,
        true,
      )
      const placed = placeLabel(
        { x: entry.latestFrom.xPct, y: entry.latestFrom.yPct },
        { x: entry.latestTo.xPct, y: entry.latestTo.yPct },
        { x: geom.cx, y: geom.cy },
        label.length,
        mapSize,
        labelObstacles,
        occupied,
        [0.3, 0.7],
      )
      occupied.push(placed.rect)
      return {
        ...entry,
        label,
        geom,
        labelX: placed.xPct,
        labelY: placed.yPct,
      }
    })
    })()

    return { hubLinks: hubLabels, peerLinks: peerLabels }
  }, [
    composeNewTaskMode,
    labelObstacles,
    locale,
    mapSize,
    nodeByCode,
    nodes,
    t,
    threadCodeById,
    overview,
    conversation,
    managed,
    room,
    visibleInterfaces,
    visibleMessages,
    visibleSteps,
  ])

  const runningCount = visibleRuns.filter(turn => turn.state === 'running').length
  const queuedCount = visibleRuns.filter(turn => turn.state === 'queued').length
  const failedCount = nodes.filter((n) => n.tone === 'danger').length
  const attentionCount =
    pendingApprovals.length +
    visibleEscalations.filter((e) => e.state === 'pending').length +
    openDecisions.length

  const analysisState = snapshot?.mission.analysis?.state ?? mission?.analysis?.state ?? 'idle'
  const analysisRunning = analysisState === 'planning' || analysisState === 'running'
  const intentLabel =
    mission?.intent === 'ask'
      ? t('问答', 'Ask')
      : mission?.intent === 'research'
        ? t('调研', 'Research')
        : mission?.intent === 'test'
          ? t('测试', 'Test')
          : mission?.intent === 'review'
            ? t('审查', 'Review')
            : mission?.intent === 'coordinate'
              ? t('协调', 'Coordinate')
              : t('开发', 'Build')

  const isNewTaskMode = !mission || composeNewTaskMode
  const densityClass = nodes.length >= 7 ? 'is-dense' : nodes.length >= 5 ? 'is-compact' : ''

  const currentRunIds = new Set(steps.map(step => step.runId).filter(Boolean))
  const missionRuns = mission ? visibleRuns.filter(r => r.missionId === mission.id &&
    (!steps.length || currentRunIds.has(r.id))) : []
  const totalFiles = missionRuns.reduce((sum, r) => sum + r.evidence.filesTouched, 0)
  const totalIns = missionRuns.reduce((sum, r) => sum + r.evidence.insertions, 0)
  const totalDel = missionRuns.reduce((sum, r) => sum + r.evidence.deletions, 0)
  const totalPassed = missionRuns.reduce((sum, r) => sum + r.evidence.testsPassed, 0)

  const donePct =
    nodes.length > 0
      ? Math.round((nodes.filter((n) => n.tone === 'done').length / nodes.length) * 100)
      : 0
  const liveCodes = nodes.filter((n) => n.tone === 'live' || n.tone === 'warn').map((n) => n.code)


  const handlePopoverReply = async (event: FormEvent) => {
    event.preventDefault()
    const clean = popoverReply.trim()
    if (!clean || !popover?.replyTargetCode) return
    if (!await onSubmitCommand(clean, popover.replyTargetCode, false, 'build')) return
    setPopoverReply('')
    setPopover(null)
  }

  const runMissionAction = (action: MissionAction) => {
    if (!action.enabled) return
    const serverKinds = new Set([
      'start_analysis',
      'resume_analysis',
      'retry_answers',
      'continue_mission',
      'start_research',
      'approve_plan',
      'start_implementation',
    ])
    if (serverKinds.has(action.kind)) {
      void onExecuteMissionAction(action)
      return
    }
    onLogMissionAction(action)
    switch (action.kind) {
      case 'open_messages':
        onOpenMessages()
        return
      case 'export_brief':
        void exportDeliveryBrief()
        return
      case 'replay':
        startReplay()
        return
      case 'new_task':
        onSetComposeNewTaskMode(true)
        return
      case 'open_repo_chat':
        if (action.targetCode) onOpenRepoChat(action.targetCode)
        return
      default:
        onNotify(t('该动作暂未开放', 'This action is not available yet'))
    }
  }

  const exportDeliveryBrief = async () => {
    if (!mission) return
    const lines = [
      `# ${mission.name}`,
      '',
      `- ${t('任务编号', 'Task')}: ${mission.code}`,
      `- ${t('阶段', 'Phase')}: ${plainState(livePhase, locale)}`,
      ...(snapshot?.delivery ? [`- ${t('交付决定', 'Sign-off')}: ${snapshot.delivery.state} ${snapshot.delivery.decidedAt ?? ''}`] : []),
      `- ${t('涉及仓库', 'Repositories')}: ${nodes.map((n) => n.code).join(', ')}`,
      `- ${t('改动统计', 'Changes')}: ${totalFiles} ${t('个文件', 'files')} (+${totalIns} / -${totalDel})`,
      `- ${t('测试通过 / 失败', 'Tests passed / failed')}: ${totalPassed} / ${missionRuns.reduce((sum, r) => sum + r.evidence.testsFailed, 0)}`,
      ...(missionRuns.length < currentRunIds.size ? [t('> 部分步骤不在当前快照中，以上仅统计已载入的回合。', '> Totals cover only the loaded turns.')] : []),
      '',
      `## ${t('仓库分支与结果', 'Branches & outcomes')}`,
      ...nodes.map(
        (n) =>
          `- **${n.code}** (${n.statusLabel})${n.run?.branch ? ` \`${n.run.branch}\`` : ''}: ${n.activity}`,
      ),
    ]
    const pending = pendingFinalizations(snapshot?.turns ?? [])
    if (pending.length) {
      lines.push('', `## ${t('尚未归档', 'Pending finalization')}`)
      for (const run of pending) lines.push(`- ${run.projectCode} · ${run.id} / ${run.attempt}: ${finalizationLabel(run.finalization!.state, locale)} ${run.finalization?.lastError ?? ''}`)
    }
    if (snapshot?.answerRound) {
      lines.push('', `## ${t('首轮回复', 'First-round replies')}`)
      for (const { target, response, reason } of answerRoundRows(snapshot.answerRound, snapshot.turns, locale)) {
        lines.push('', `### ${target.projectCode} · ${answerTargetLabel(target.state, locale)}`, response || reason)
      }
    }
    if (snapshot?.mission.analysis.candidates.length) {
      const analysis = snapshot.mission.analysis
      lines.push('', `## ${t('仓库分析结果', 'Repository findings')}`)
      for (const candidate of analysis.candidates) {
        const report = analysis.reports.find(item => item.projectCode.toUpperCase() === candidate.projectCode.toUpperCase())
        lines.push('', `### ${candidate.projectCode}`, report?.summary || t('尚未收到报告', 'No report received yet'))
        if (report) lines.push(...[...report.risks, ...report.questions].map(detail => `- ${detail}`))
      }
    }
    if (steps.length) {
      lines.push('', `## ${t('执行证据', 'Evidence')}`)
      for (const step of steps) {
        const run = missionRuns.find(item => item.id === step.runId)
        lines.push(`- **${step.projectCode}** · ${step.title} · ${plainState(step.state, locale)} · ${step.acceptanceState}`)
        if (!run) continue
        lines.push(`  - ${run.id} · ${run.branch} · ${run.checkpointCommit || run.evidence.commit.sha || '—'}`)
        if (run.engineResult) lines.push(`  - ${run.engineResult}`)
        for (const item of run.evidence.artifacts) lines.push(`  - ${item.name} · SHA-256: ${item.checksum}`)
      }
    }
    if (snapshot?.verifications.length) {
      lines.push('', `## ${t('协同验证', 'Verification')}`)
      for (const v of snapshot.verifications) lines.push(`- ${v.subject} · ${plainState(v.state, locale)}: ${v.summary}`)
    }
    const decisions = snapshot?.decisions.filter(d => d.subjectType === 'delivery') ?? []
    if (decisions.length) lines.push('', `## ${t('交付记录', 'Delivery history')}`,
      ...decisions.map(d => `- ${d.createdAt} · ${d.decision}: ${d.reason}`))
    const saved = await saveTextFile(`${mission.code || 'mission'}-brief.md`, lines.join('\n'))
    if (saved) onNotify(t('协作简报已导出', 'Brief exported'))
  }

  const startReplay = () => {
    if (mission?.managed) {
      const missionId = mission.id
      const controller = new AbortController()
      void getMissionConversation(missionId, undefined, controller.signal).then(page => {
        if (page.missionId !== missionId) return
        const anchor = page.entries.at(-1)
        if (!anchor) {
          onNotify(t('暂无可回放的记录', 'No persisted records to replay'))
          return
        }
        setManagedReplay({ missionId, at: anchor.seq, baseline: messages.length })
        setPopover(null)
      }).catch(() => onNotify(t('无法读取历史回放', 'Could not load persisted replay')))
      return
    }
    if (!replayable) return
    replayAtRef.current = replayStart
    setReplayAt(replayStart)
    setReplayPlaying(true)
    setPopover(null)
  }

  const exitReplay = () => {
    setReplayPlaying(false)
    replayAtRef.current = null
    setReplayAt(null)
    setManagedReplay(null)
  }

  const replayPct =
    replaying && replayEnd > replayStart
      ? clampPct(((replayAt! - replayStart) / (replayEnd - replayStart)) * 100, 0, 100)
      : 0
  const replayVisibleCount = visibleMessages.length
  const replayMessage = replaying ? visibleMessages[visibleMessages.length - 1] : null
  const replayRoute = replayMessage
    ? `${
        replayMessage.authorType === 'system'
          ? t('协调中枢', 'Coordinator')
          : (replayMessage.threadId ? threadCodeById.get(replayMessage.threadId) : undefined) ||
            replayMessage.authorName
      }${
        (replayMessage.toProjectCode ??
          (replayMessage.toThreadId ? threadCodeById.get(replayMessage.toThreadId) : undefined))
          ? ` → ${
              replayMessage.toProjectCode ??
              threadCodeById.get(replayMessage.toThreadId!)
            }`
          : ''
      }`
    : t('协作开始', 'Collaboration starts')
  const replayText = replayMessage
    ? summarizeForPill(messageTopic(replayMessage.topic, locale), replayMessage.body, plainMessageType(replayMessage.type, locale), 96)
    : t('正在连接仓库', 'Repositories are joining')

  const seekReplay = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (!replayable) return
    const rect = event.currentTarget.getBoundingClientRect()
    const ratio = clampPct((event.clientX - rect.left) / Math.max(1, rect.width), 0, 1)
    const next = replayStart + ratio * (replayEnd - replayStart)
    replayAtRef.current = next
    setReplayAt(next)
  }

  const coreSubText = isNewTaskMode
    ? t('待命中', 'Standby')
    : replaying
      ? t('正在回放这次协作', 'Replaying collaboration')
      : runningCount || queuedCount
        ? t(`运行 ${runningCount} · 排队 ${queuedCount}`, `${runningCount} running · ${queuedCount} queued`)
        : failedCount > 0
          ? t(`${failedCount} 个仓库出错了`, `${failedCount} repo failed`)
          : attentionCount > 0
            ? t(`${attentionCount} 项待处理`, `${attentionCount} pending`)
            : analysisRunning
              ? t('分析阶段', 'Analysis phase')
              : activePhase === 'completed'
                ? t('已完成', 'All done')
                : t('查看整体方案', 'Click for plan')

  const toPxX = (pct: number) => (pct / 100) * mapSize.width
  const toPxY = (pct: number) => (pct / 100) * mapSize.height
  const compactLayout =
    viewportWidth - (sidebarCollapsed || viewportWidth <= 900 ? 0 : 236) < 740

  const renderNodeCard = (node: PositionedNode, stacked = false) => {
    const selected = selectedNodeCode === node.code
    const engineLabel = node.run?.harness ?? '—'
    const portrait = agentPortrait(node.agent?.id)
    const agentName = node.run?.agentName || (node.agent
      ? locale === 'zh'
        ? node.agent.name
        : node.agent.nameEn || node.agent.name
      : node.run?.agentId)

    return (
      <button
        key={node.code}
        type="button"
        className={`wr-node ${densityClass} is-${node.tone} ${selected ? 'is-selected' : ''} ${stacked ? 'is-stacked' : ''} ${
          !stacked && hoverCode && hoverCode !== node.code ? 'is-faded' : ''
        }`}
        style={stacked ? undefined : { left: `${node.xPct}%`, top: `${node.yPct}%` }}
        onMouseEnter={() => setHoverCode(node.code)}
        onMouseLeave={() => setHoverCode((current) => (current === node.code ? null : current))}
        onFocus={() => setHoverCode(node.code)}
        onBlur={() => setHoverCode((current) => (current === node.code ? null : current))}
        onClick={(event) => {
          event.stopPropagation()
          setPopover(null)
          if (replaying) setReplayPlaying(false)
          onSelectNode(node.code)
        }}
        title={`${node.code} · ${node.name} · ${t('点击查看详情', 'Open details')}`}
      >
        {node.alertCount > 0 ? (
          <span className="wr-node__alert">
            {node.alertCount} {t('等你拍板', 'alert')}
          </span>
        ) : null}

        <div className="wr-node__head">
          <div className="wr-node__id">
            <span
              className={`wr-node__avatar ${
                node.agent ? `is-${node.agent.accent}` : 'is-none'
              }`}
            >
              {portrait ? (
                <img src={portrait} alt="" loading="lazy" />
              ) : (
                <span className="mono">{node.code.slice(0, 2)}</span>
              )}
              <i className={`wr-node__avatar-dot is-${node.tone}`} aria-hidden="true" />
            </span>
            <span className="wr-node__code">{node.code}</span>
          </div>
          <span className="wr-node__engine">{engineLabel}</span>
        </div>

        <div className="wr-node__name">{node.name}</div>
        <div className="wr-node__activity">
          {node.activity}
          {node.tone === 'live' ? <span className="wr-caret" aria-hidden="true" /> : null}
        </div>

        <div className="wr-node__foot">
          <span className="wr-node__state">
            {node.statusLabel}
            {agentName ? ` · ${agentName}` : ''}
          </span>
          <div className="wr-node__metrics">
            {node.diffSummary ? <span>{node.diffSummary}</span> : null}
            {node.progressPct > 0 ? (
              <span className="wr-node__progress">
                <i style={{ width: `${node.progressPct}%` }} />
              </span>
            ) : null}
          </div>
        </div>
      </button>
    )
  }

  if (isNewTaskMode && space) {
    return <CommandBar draftKey={`space:${space.id}`} nodes={nodes} busy={busy}
      newIn={space} onSubmitCommand={onSubmitCommand} onEditSpace={onEditSpace} onBack={onBack} />
  }
  if (!mission) return null
  if (mission.managed && managedReplay?.missionId === mission.id) {
    return <section className="task-workspace" aria-label={t('任务工作区', 'Task workspace')}>
      <MissionReplayPanel missionId={mission.id} start={managedReplay.at}
        updates={Math.max(0, messages.length - managedReplay.baseline)} onExit={exitReplay} />
    </section>
  }
  const showGraph = viewMode === 'nexus' && !!snapshot && !compactLayout && !replaying
  const mapView = !room && !overview && !conversation && !managed
  const goTo = (view: typeof viewMode) => {
    setPopover(null)
    setMoreOpen(false)
    setViewMode(view)
    if (mission?.managed && view === 'managed') onViewChange?.('chat')
    else if (mission?.managed && view === 'room') onViewChange?.('site')
    else if (mission?.managed && view === 'delivery') onViewChange?.('delivery')
  }
  const showMessages = () => {
    const action = snapshot?.actions?.find(a => a.kind === 'open_messages' && a.enabled)
    if (action) onLogMissionAction(action)
    onOpenMessages()
  }
  return (
    <section className="task-workspace" aria-label={t('任务工作区', 'Task workspace')}>
      <div className="task-tabs" role="group" aria-label={t('任务视图', 'Task view')} onKeyDown={event => {
        const tabs = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled')]
        const index = tabs.indexOf(event.target as HTMLButtonElement)
        if (index < 0 || event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return
        const next = { ArrowRight: (index + 1) % tabs.length, ArrowLeft: (index + tabs.length - 1) % tabs.length,
          Home: 0, End: tabs.length - 1 }[event.key]
        if (next === undefined) return
        event.preventDefault()
        tabs[next].focus()
      }}>
        {replaying ? <strong><Rewind size={15} />{t('回放中', 'Replaying')} · {formatClock(new Date(replayAt!))}</strong> : mission.managed ? <>
          <button aria-pressed={managed} onClick={() => goTo('managed')}><Bot size={16} />{t('对话', 'Chat')}</button>
          <button aria-pressed={site} aria-label={t('现场', 'Live site')} onClick={() => goTo('room')}><Radio size={16} />{t('现场', 'Site')}
            {!!snapshot?.pendingQuestions?.length && <span className="room-count">{snapshot.pendingQuestions.length}</span>}
          </button>
          <button aria-pressed={delivery} onClick={() => goTo('delivery')}><CheckCheck size={16} />{t('交付', 'Delivery')}</button>
          <div className="task-more">
            <button type="button" aria-haspopup="menu" aria-expanded={moreOpen} onClick={() => setMoreOpen(v => !v)}><Ellipsis size={16} />{t('更多', 'More')}</button>
            {moreOpen && <div className="task-more__menu" role="menu" aria-label={t('更多任务视图', 'More task views')}>
              <button type="button" role="menuitem" onClick={() => goTo('overview')}><LayoutList size={15} />{t('概览', 'Overview')}</button>
              <button type="button" role="menuitem" onClick={() => goTo('conversation')}><BookOpenText size={15} />{t('会话记录', 'Conversation')}</button>
              <button type="button" role="menuitem" disabled={!snapshot} onClick={() => goTo('nexus')}><Network size={15} />{t('星图', 'Nexus')}</button>
              <button type="button" role="menuitem" onClick={() => goTo('orbit')}><Orbit size={15} />{t('轨道', 'Orbit')}</button>
            </div>}
          </div>
        </> : <>
          <button aria-pressed={overview} onClick={() => goTo('overview')}><LayoutList size={16} />{t('概览', 'Overview')}</button>
          <button aria-pressed={conversation} onClick={() => goTo('conversation')}><BookOpenText size={16} />{t('会话记录', 'Conversation')}</button>
          <button aria-pressed={room} aria-label={t('协作现场', 'Live room')} onClick={() => goTo('room')}><Radio size={16} />{t('协作现场', 'Live room')}
            {!!snapshot?.pendingQuestions?.length && <span className="room-count">{snapshot.pendingQuestions.length}</span>}
          </button>
          {!compactLayout && <button aria-pressed={showGraph} disabled={!snapshot} onClick={() => goTo('nexus')}><Network size={16} />{t('星图', 'Nexus')}</button>}
          <button aria-pressed={mapView && !showGraph} onClick={() => goTo('orbit')}><Orbit size={16} />{compactLayout ? t('仓库', 'Repos') : t('轨道', 'Orbit')}</button>
          {mapView && !compactLayout && <button aria-pressed={cinematic} onClick={() => setCinematic(v => !v)}><ScanEye size={16} />{t('沉浸', 'Cinema')}</button>}
        </>}
        <button className="task-history" onClick={showMessages}><MessageSquare size={15} />{t('消息', 'Messages')}<span>{messages.length}{snapshot?.hasEarlierMessages ? '+' : ''}</span></button>
      </div>
      {managed ? <Suspense fallback={<div className="desk-fallback" role="status">{t('加载协调员会话…', 'Loading coordinator…')}</div>}>
        <ManagedConversation key={mission.id} mission={snapshot?.mission ?? mission} snapshot={snapshot} stale={stale}
          busy={busy} approvals={pendingApprovals.length} onOpenDecisions={onOpenDecisions}
          onOpenJournal={() => goTo('conversation')} onOpenRoom={() => goTo('room')} onSelectNode={onSelectNode}
          onPlan={onOpenCoordinator} execute={onExecuteMissionAction} onControl={onControl} onAction={runMissionAction} />
      </Suspense> : delivery ? (snapshot ? <Suspense fallback={<div className="desk-fallback" role="status">{t('加载交付视图…', 'Loading delivery…')}</div>}>
        <ManagedDeliveryView snapshot={snapshot} busy={busy} execute={onExecuteMissionAction} onPlan={() => goTo('managed')} />
      </Suspense> : <div className="desk-fallback" role="status">{t('正在核对交付证据…', 'Loading delivery evidence…')}</div>)
      : site ? (snapshot ? <Suspense fallback={<div className="desk-fallback" role="status">{t('加载接力现场…', 'Loading relay site…')}</div>}>
        <RelayStage mission={snapshot.mission} snapshot={snapshot} busy={busy} onSelectNode={onSelectNode}
          onOpenJournal={() => goTo('conversation')} onOpenCoordinator={() => goTo('managed')} />
      </Suspense> : <div className="desk-fallback" role="status">{t('正在同步项目现场…', 'Loading live site…')}</div>)
      : conversation ? <MissionConversation key={mission.id} mission={snapshot?.mission ?? mission} snapshot={snapshot}
        onOpenRoom={() => goTo('room')} onSelectNode={onSelectNode} />
      : room ? <CollaborationRoom mission={snapshot?.mission ?? mission} space={space} snapshot={snapshot} projects={projects}
        intervention={intervention} onAction={runMissionAction}
        busy={busy} onControl={onControl} onReply={onReply} onOpenMessages={showMessages} onOpenDecisions={mission.managed ? () => goTo('managed') : onOpenDecisions}
        onSelectNode={onSelectNode} onOpenRepoChat={onOpenRepoChat} onNotify={onNotify} /> : overview ? <TaskOverview
        mission={snapshot?.mission ?? mission} snapshot={snapshot} nodes={nodes} intentLabel={intentLabel}
        busy={busy} onControl={onControl} attention={attentionCount} onOpenRoom={() => goTo('room')}
        onAction={runMissionAction} execute={onExecuteMissionAction} onOpenCoordinator={onOpenCoordinator} onOpenMessages={onOpenMessages}
        onOpenDecisions={onOpenDecisions} onOpenRepoChat={onOpenRepoChat} onSelectNode={onSelectNode}
        onNotify={onNotify} onExport={exportDeliveryBrief} onReplay={replayable ? startReplay : undefined}
      /> : <div className={`wr-stage task-map ${replaying ? 'is-replaying' : ''} ${cinematic ? 'is-cinematic' : ''}`}>
        {cinematic && <div className="wr-stage__grid" aria-hidden="true" />}
        <div className={`wr-canvas-wrap ${showGraph ? 'is-nexus' : ''}`} onClick={() => setPopover(null)}>
        {showGraph && snapshot ? (
          <Suspense fallback={<div className="desk-fallback" role="status">{t('加载星图…', 'Loading graph…')}</div>}>
          <NexusGraph
            mission={mission}
            snapshot={snapshot}
            projects={projects}
            agents={agents}
            runs={runs}
            pendingApprovals={pendingApprovals}
            activeRepoCode={selectedNodeCode}
            busy={busy}
            onSelectRepo={onSelectNode}
            onOpenCoordinator={onOpenCoordinator}
            onOpenMessages={onOpenMessages}
            onOpenRepoChat={onOpenRepoChat}
            onOpenDecisions={onOpenDecisions}
            onFreezeInterface={onFreezeInterface}
            onCreateRelation={onCreateRelation}
            onDeleteRelation={onDeleteRelation}
            onCreateScheduleEdge={onCreateScheduleEdge}
            onDeleteScheduleEdge={onDeleteScheduleEdge}
            onCreateMemory={onCreateMemory}
            onUpdateMemory={onUpdateMemory}
            onDeleteMemory={onDeleteMemory}
            onRequestReview={onRequestReview}
            onNotify={onNotify}
          />
          </Suspense>
        ) : compactLayout ? (
          <div className="wr-mobile-stack">
            <button type="button" className="wr-mobile-core" onClick={onOpenCoordinator}>
              <img src="/matrix-agent-mark.svg" alt="" />
              <span className="wr-mobile-core__copy">
                <strong>{t('协调中枢', 'Coordinator')}</strong>
                <span>{coreSubText}</span>
              </span>
              <span className="wr-mobile-core__pct mono">{donePct}%</span>
            </button>
            {nodes.map((node) => renderNodeCard(node, true))}
          </div>
        ) : (
          <div className="wr-map" ref={mapRef}>
            <svg className="wr-map__svg" viewBox={`0 0 ${mapSize.width} ${mapSize.height}`}>
              <defs>
                <filter id="wr-beam-glow" x="-25%" y="-25%" width="150%" height="150%">
                  <feGaussianBlur stdDeviation="3" result="blur" />
                  <feMerge>
                    <feMergeNode in="blur" />
                    <feMergeNode in="SourceGraphic" />
                  </feMerge>
                </filter>
              </defs>

              {nodes.map((node) => {
                const geom = computeBezierGeometry(50, 50, node.xPct, node.yPct, false)
                const d = `M ${toPxX(50)} ${toPxY(50)} Q ${toPxX(geom.cx)} ${toPxY(geom.cy)} ${toPxX(
                  node.xPct,
                )} ${toPxY(node.yPct)}`
                const isLive = node.tone === 'live'
                const isWarn = node.tone === 'warn'
                const beamClass =
                  node.tone === 'live'
                    ? 'wr-beam-glow--cyan'
                    : node.tone === 'warn'
                      ? 'wr-beam-glow--amber'
                      : node.tone === 'done'
                        ? 'wr-beam-glow--emerald'
                        : node.tone === 'danger'
                          ? 'wr-beam-glow--rose'
                          : 'wr-beam-glow--idle'

                return (
                  <g
                    key={`beam-${node.code}`}
                    className={hoverCode && hoverCode !== node.code ? 'is-faded' : undefined}
                  >
                    <path d={d} className="wr-beam-base" />
                    {isLive || isWarn ? (
                      <>
                        <path
                          d={d}
                          className={`wr-beam-under ${
                            isWarn ? 'wr-beam-under--amber' : 'wr-beam-under--cyan'
                          }`}
                        />
                        <path
                          d={d}
                          className={`wr-beam-glow ${beamClass}`}
                          filter="url(#wr-beam-glow)"
                        />
                      </>
                    ) : (
                      <path d={d} className={`wr-beam-glow ${beamClass}`} />
                    )}
                  </g>
                )
              })}

              {peerLinks.map((link) => {
                const d = `M ${toPxX(link.latestFrom.xPct)} ${toPxY(link.latestFrom.yPct)} Q ${toPxX(
                  link.geom.cx,
                )} ${toPxY(link.geom.cy)} ${toPxX(link.latestTo.xPct)} ${toPxY(link.latestTo.yPct)}`
                return (
                  <g
                    key={`peer-${link.id}`}
                    className={
                      hoverCode &&
                      hoverCode !== link.a.code &&
                      hoverCode !== link.b.code
                        ? 'is-faded'
                        : undefined
                    }
                  >
                    <path d={d} className={`wr-peer-line ${link.warn ? 'is-warn' : ''}`} />
                  </g>
                )
              })}
            </svg>

            <button
              type="button"
              className={`wr-core ${!isNewTaskMode && runningCount > 0 ? 'is-live' : ''} ${
                !isNewTaskMode && attentionCount > 0 ? 'is-warn' : ''
              } ${replaying ? 'is-replay' : ''}`}
              onClick={(event) => {
                event.stopPropagation()
                onOpenCoordinator()
              }}
              title={t('点击查看整体方案与分工', 'Click to inspect coordinator plan')}
            >
              <span className="wr-core__halo" aria-hidden="true" />
              <span
                className="wr-core__gauge"
                aria-hidden="true"
                style={{ '--core-progress': `${donePct}%` } as CSSProperties}
              />
              {liveCodes.slice(0, 6).map((code, index, list) => (
                <span
                  key={code}
                  className={`wr-core__satellite ${
                    nodes.find((n) => n.code === code)?.tone === 'warn' ? 'is-warn' : ''
                  }`}
                  aria-hidden="true"
                  style={
                    {
                      '--start-angle': `${(360 / list.length) * index}deg`,
                    } as CSSProperties
                  }
                />
              ))}
              <img src="/matrix-agent-mark.svg" alt="" className="wr-core__img" />
              <span className="wr-core__title">{t('协调中枢', 'Coordinator')}</span>
              <span className="wr-core__sub">{coreSubText}</span>
            </button>

            {hubLinks.map((link) => (
              <button
                key={`hub-${link.code}`}
                type="button"
                className={`wr-hub-pill ${link.warn ? 'is-warn' : ''} ${hoverCode && hoverCode !== link.code ? 'is-faded' : ''}`}
                style={{ left: `${link.labelX}%`, top: `${link.labelY}%` }}
                onClick={(event) => {
                  event.stopPropagation()
                  setPopover({
                    id: `hub-${link.code}`,
                    xPct: clampPct(link.labelX, 18, 82),
                    yPct: clampPct(link.labelY, 22, 76),
                    title: `${t('协调中枢', 'Coordinator')} ↔ ${link.code}`,
                    subtitle: t('最新沟通与安排', 'Latest sync'),
                    replyTargetCode: link.code,
                    items: link.items,
                  })
                }}
              >
                <span className="wr-dot" />
                <span>{link.label}</span>
              </button>
            ))}

            {peerLinks.map((link) => (
              <button
                key={`pill-${link.id}`}
                type="button"
                className={`wr-edge-pill ${link.warn ? 'is-warn' : ''} ${
                  hoverCode && hoverCode !== link.a.code && hoverCode !== link.b.code
                    ? 'is-faded'
                    : ''
                }`}
                style={{ left: `${link.labelX}%`, top: `${link.labelY}%` }}
                onClick={(event) => {
                  event.stopPropagation()
                  const items: PopoverChatItem[] = []
                  for (const iface of link.interfaces) {
                    items.push({
                      id: `iface-${iface.id}`,
                      sender: `${iface.fromProjectCode} ↔ ${iface.toProjectCode}`,
                      badge: plainInterfaceState(iface.state, locale),
                      body: iface.contractContent || iface.proposal || iface.topic,
                      warn: iface.state === 'conflict',
                    })
                  }
                  for (const msg of link.messages.slice(-8)) {
                    const fromCode = msg.threadId ? threadCodeById.get(msg.threadId) : undefined
                    items.push({
                      id: msg.id,
                      sender: `${fromCode || msg.authorName} → ${msg.toProjectCode || threadCodeById.get(msg.toThreadId ?? '') || '—'}`,
                      badge: plainMessageType(msg.type, locale),
                      body: msg.body,
                      warn: msg.type === 'question' && msg.state === 'pending',
                    })
                  }
                  setPopover({
                    id: link.id,
                    xPct: clampPct(link.labelX, 18, 82),
                    yPct: clampPct(link.labelY, 22, 76),
                    title: `${link.a.code} ↔ ${link.b.code}`,
                    subtitle:
                      link.messages.length > 0
                        ? t(`已载入 ${link.messages.length} 条仓库间沟通`, `${link.messages.length} peer messages loaded`)
                        : t('接口配合约定', 'Interface agreement'),
                    replyTargetCode: link.latestTo.code,
                    items,
                    interfaceItem: link.interfaces.find((i) => i.state !== 'frozen'),
                  })
                }}
              >
                <span className="wr-dot" />
                <span>{link.label}</span>
              </button>
            ))}

            {nodes.map((node) => renderNodeCard(node))}

            {popover ? (
              <div
                className="wr-popover"
                style={{ left: `${popover.xPct}%`, top: `${popover.yPct}%` }}
                onClick={(event) => event.stopPropagation()}
              >
                <div className="wr-popover__head">
                  <div>
                    <div className="mono-label">{popover.title}</div>
                    <strong>{popover.subtitle}</strong>
                  </div>
                  <button
                    type="button"
                    className="wr-icon-btn wr-icon-btn--sm"
                    onClick={() => setPopover(null)}
                    aria-label={t('关闭', 'Close')}
                  >
                    <X size={14} />
                  </button>
                </div>

                <div className="wr-popover__body">
                  {popover.items.map((item) => (
                    <div
                      key={item.id}
                      className={`wr-chat-bubble ${item.isCoordinator ? 'is-coordinator' : ''} ${
                        item.warn ? 'is-warn' : ''
                      }`}
                    >
                      <div className="wr-chat-bubble__meta">
                        <strong>{item.sender}</strong>
                        <span>{item.badge}</span>
                      </div>
                      <div>{item.body}</div>
                    </div>
                  ))}
                </div>

                {!mission.managed && !replaying && popover.replyTargetCode ? (
                  <form className="wr-popover__reply" onSubmit={(e) => void handlePopoverReply(e)}>
                    <input
                      className="input"
                      value={popoverReply}
                      onChange={(e) => setPopoverReply(e.target.value)}
                      placeholder={t(`插话给 @${popover.replyTargetCode}…`, `Reply to @${popover.replyTargetCode}…`)}
                    />
                    <button
                      type="submit"
                      className="button button--primary button--sm"
                      disabled={busy || !popoverReply.trim()}
                    >
                      <Send size={12} />
                    </button>
                  </form>
                ) : null}

                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                  {!replaying && popover.interfaceItem &&
                  popover.interfaceItem.state !== 'frozen' &&
                  popover.interfaceItem.contractChecksum ? (
                    <button
                      type="button"
                      className="button button--secondary button--sm"
                      disabled={busy}
                      onClick={() => {
                        onFreezeInterface(popover.interfaceItem!.id)
                        setPopover(null)
                      }}
                    >
                      <Snowflake size={12} />
                      {t('锁定这个约定', 'Lock agreement')}
                    </button>
                  ) : (
                    <span />
                  )}
                  <button
                    type="button"
                    className="text-button"
                    onClick={() => {
                      setPopover(null)
                      onOpenMessages()
                    }}
                  >
                    <MessageSquare size={12} />
                    {t('看完整对话', 'All messages')}
                  </button>
                </div>
              </div>
            ) : null}
          </div>
        )}
      </div>
      </div>}

      {!managed && !conversation && (hiddenStandbyCount > 0 || showStandbyRepos) ? (
        <div className="wr-standby-dock">
          <button
            type="button"
            className="wr-quick-chip"
            onClick={() => setShowStandbyRepos((v) => !v)}
          >
            {showStandbyRepos
              ? t('收起未参与仓库', 'Hide standby repos')
              : t(`+${hiddenStandbyCount} 个未参与仓库`, `+${hiddenStandbyCount} standby repos`)}
          </button>
        </div>
      ) : null}

      {replaying ? (
        <ReplayControls
          message={replayMessage}
          route={replayRoute}
          text={replayText}
          at={replayAt ?? replayStart}
          pct={replayPct}
          start={replayStart}
          end={replayEnd}
          visibleCount={replayVisibleCount}
          messageCount={messages.length}
          timeline={timeline}
          speed={replaySpeed}
          playing={replayPlaying}
          onPlayToggle={() => {
            if (replayPlaying) {
              setReplayPlaying(false)
              return
            }
            if (replayAt !== null && replayAt >= replayEnd) {
              replayAtRef.current = replayStart
              setReplayAt(replayStart)
            }
            setReplayPlaying(true)
          }}
          onTrackClick={seekReplay}
          onTrackKeyDown={(event) => {
            if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
            event.preventDefault()
            const step = ((replayEnd - replayStart) / 40) * (event.key === 'ArrowRight' ? 1 : -1)
            const next = clampPct(replayAt! + step, replayStart, replayEnd)
            replayAtRef.current = next
            setReplayAt(next)
            setReplayPlaying(false)
          }}
          onCycleSpeed={() => setReplaySpeed((speed) => (speed === 1 ? 2 : speed === 2 ? 4 : 1))}
          onExit={exitReplay}
        />
      ) : mission.managed || conversation || (room && intervention.active) ? null : <CommandBar draftKey={`mission:${mission.id}`} nodes={nodes} busy={busy} onSubmitCommand={onSubmitCommand} />}
    </section>
  )
}
