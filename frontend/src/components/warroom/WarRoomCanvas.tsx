import {
  AlertTriangle,
  ArrowUp,
  AtSign,
  CheckCircle2,
  ChevronDown,
  Copy,
  Download,
  FolderGit2,
  Loader2,
  MessageSquare,
  Network,
  Orbit,
  PanelLeftOpen,
  Pause,
  Play,
  Plus,
  Radio,
  Rewind,
  ScanEye,
  Send,
  ShieldCheck,
  Snowflake,
  Sparkles,
  Users,
  WifiOff,
  X,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, FormEvent, KeyboardEvent, MouseEvent as ReactMouseEvent } from 'react'
import { copyText, saveTextFile } from '../../desktop'
import { useLocale } from '../../LocaleContext'
import type {
  Approval,
  CollaborationSnapshot,
  CustomAgent,
  Mission,
  MissionAction,
  MissionIntent,
  MissionInterface,
  MissionMemoryKind,
  MissionMemoryState,
  MissionMessage,
  MissionThread,
  Project,
  RelationType,
  Run,
  Space,
} from '../../types'
import { formatClock } from '../../utils'
import { agentPortrait } from '../AgentBadge'
import { NexusGraph } from './NexusGraph'
import {
  plainInterfaceState,
  plainMessageType,
  plainState,
  summarizeForPill,
} from './plainLanguage'

interface WarRoomCanvasProps {
  sidebarCollapsed: boolean
  streamConnected: boolean
  space?: Space
  mission?: Mission
  snapshot: CollaborationSnapshot | null
  projects: Project[]
  runs: Run[]
  agents: CustomAgent[]
  pendingApprovals: Approval[]
  selectedNodeCode: string | null
  busy: boolean
  composeNewTaskMode: boolean
  onExpandSidebar: () => void
  onSelectNode: (projectCode: string) => void
  onOpenCoordinator: () => void
  onOpenMessages: () => void
  onOpenRepoChat: (code: string) => void
  onOpenDecisions: () => void
  onCreateSpace: () => void
  onRegisterRepo: () => void
  onPrimaryAction: () => void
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
  onSubmitCommand: (text: string, targetCode: string, asNewTask: boolean, intent: MissionIntent) => Promise<void>
  onExecuteMissionAction: (action: MissionAction) => Promise<void>
  onLogMissionAction: (action: MissionAction) => void
  onSetComposeNewTaskMode: (value: boolean) => void
  onNotify: (title: string, detail?: string) => void
}

interface PositionedNode {
  code: string
  name: string
  project?: Project
  thread?: MissionThread
  run?: Run
  agent?: CustomAgent
  xPct: number
  yPct: number
  tone: 'live' | 'warn' | 'danger' | 'done' | 'idle'
  statusLabel: string
  activity: string
  alertCount: number
  progressPct: number
  diffSummary: string
  arriving: boolean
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

interface TickerItem {
  id: string
  route: string
  text: string
  warn: boolean
}

const PHASES = [
  { key: 'analyzing', zh: '分析', en: 'Analyze' },
  { key: 'aligning', zh: '对齐', en: 'Align' },
  { key: 'implementing', zh: '执行', en: 'Execute' },
  { key: 'verifying', zh: '验证', en: 'Verify' },
  { key: 'completed', zh: '交付', en: 'Deliver' },
] as const

const ACTIVE_RUN_STATES = new Set(['running', 'queued', 'waiting', 'paused', 'blocked'])
const REPLAY_DURATION_MS = 26_000
const VIEW_MODE_KEY = 'relay.viewMode'
const CINEMATIC_KEY = 'relay.cinematic'

type CanvasViewMode = 'orbit' | 'nexus'

function readViewMode(): CanvasViewMode {
  try {
    return window.localStorage.getItem(VIEW_MODE_KEY) === 'orbit' ? 'orbit' : 'nexus'
  } catch {
    return 'nexus'
  }
}

function readCinematic(): boolean {
  try {
    return window.localStorage.getItem(CINEMATIC_KEY) === 'on'
  } catch {
    return false
  }
}

function phaseIndex(phase: string | undefined): number {
  if (phase === 'aligning') return 1
  if (phase === 'planned' || phase === 'implementing' || phase === 'reworking') return 2
  if (phase === 'verifying') return 3
  if (phase === 'completed' || phase === 'canceled') return 4
  return 0
}

function toMillis(value: string | undefined): number {
  if (!value) return Number.NaN
  return Date.parse(value)
}

function computeOrbitPosition(index: number, total: number): { xPct: number; yPct: number } {
  if (total === 1) return { xPct: 50, yPct: 22 }
  if (total === 2) return index === 0 ? { xPct: 21, yPct: 50 } : { xPct: 79, yPct: 50 }
  if (total === 3) {
    return [
      { xPct: 22, yPct: 26 },
      { xPct: 78, yPct: 26 },
      { xPct: 50, yPct: 82 },
    ][index]!
  }
  if (total === 4) {
    return [
      { xPct: 20, yPct: 26 },
      { xPct: 80, yPct: 26 },
      { xPct: 20, yPct: 76 },
      { xPct: 80, yPct: 76 },
    ][index]!
  }
  const angle = -Math.PI / 2 + (index / total) * Math.PI * 2
  const rx = total >= 7 ? 41 : 36
  const ry = total >= 7 ? 38 : 34
  return {
    xPct: 50 + Math.cos(angle) * rx,
    yPct: 50 + Math.sin(angle) * ry,
  }
}

function computeBezierGeometry(
  x1Pct: number,
  y1Pct: number,
  x2Pct: number,
  y2Pct: number,
  avoidCenter: boolean,
) {
  const mx = (x1Pct + x2Pct) / 2
  const my = (y1Pct + y2Pct) / 2
  const dx = x2Pct - x1Pct
  const dy = y2Pct - y1Pct

  let cx = mx - dy * 0.14
  let cy = my + dx * 0.14

  if (avoidCenter) {
    const distToCenter = Math.hypot(mx - 50, my - 50)
    if (distToCenter < 15) {
      const len = Math.hypot(dx, dy) || 1
      const nx = -dy / len
      const ny = dx / len
      const push = 30
      cx = mx + nx * push
      cy = my + ny * push
    }
  }

  return { cx, cy }
}

function bezierPoint(
  t: number,
  x1: number,
  y1: number,
  cx: number,
  cy: number,
  x2: number,
  y2: number,
): { x: number; y: number } {
  const it = 1 - t
  return {
    x: it * it * x1 + 2 * it * t * cx + t * t * x2,
    y: it * it * y1 + 2 * it * t * cy + t * t * y2,
  }
}

interface Rect {
  x: number
  y: number
  w: number
  h: number
}

function overlap(a: Rect, b: Rect, pad: number): boolean {
  return !(
    a.x + a.w + pad < b.x ||
    b.x + b.w + pad < a.x ||
    a.y + a.h + pad < b.y ||
    b.y + b.h + pad < a.y
  )
}

function clampPct(val: number, min: number, max: number) {
  return Math.max(min, Math.min(max, val))
}

function pickLatestRun(runs: Run[]): Run | undefined {
  const active = runs.find((run) => ACTIVE_RUN_STATES.has(run.state))
  return active ?? runs[runs.length - 1]
}

function nodeToneFromState(state: string): PositionedNode['tone'] {
  if (state === 'running' || state === 'active' || state === 'queued') return 'live'
  if (
    state === 'waiting' ||
    state === 'review' ||
    state === 'blocked' ||
    state === 'escalated' ||
    state === 'waiting_reply'
  ) {
    return 'warn'
  }
  if (state === 'failed') return 'danger'
  if (state === 'passed' || state === 'completed') return 'done'
  return 'idle'
}

function nodeWidthPx(count: number): number {
  return count >= 7 ? 176 : count >= 5 ? 206 : 252
}

function nodeHeightPx(count: number): number {
  return count >= 7 ? 108 : count >= 5 ? 118 : 128
}

/**
 * Pick a point on the curve for a floating label so it never lands on a repo
 * card, the coordinator core, or another label. Falls back to the candidate
 * with the largest clearance when every slot is tight.
 */
function placeLabel(
  from: { x: number; y: number },
  to: { x: number; y: number },
  control: { x: number; y: number },
  labelChars: number,
  map: { width: number; height: number },
  obstacles: Rect[],
  occupied: Rect[],
  range: [number, number],
): { xPct: number; yPct: number; rect: Rect } {
  const width = Math.min(200, Math.max(84, labelChars * 6.6 + 34))
  const height = 24
  const candidates = [0.5, 0.42, 0.58, 0.34, 0.66, 0.26, 0.74].map((t) =>
    clampPct(t, range[0], range[1]),
  )

  let best: { xPct: number; yPct: number; rect: Rect; clearance: number } | null = null
  const isClear = (rect: Rect) =>
    !obstacles.some((item) => overlap(rect, item, 8)) &&
    !occupied.some((item) => overlap(rect, item, 6))

  for (const t of candidates) {
    const p = bezierPoint(t, from.x, from.y, control.x, control.y, to.x, to.y)
    const rect: Rect = {
      x: (p.x / 100) * map.width - width / 2,
      y: (p.y / 100) * map.height - height / 2,
      w: width,
      h: height,
    }
    const clearance = [...obstacles, ...occupied].reduce((min, item) => {
      const dx = Math.max(item.x - (rect.x + rect.w), rect.x - (item.x + item.w), 0)
      const dy = Math.max(item.y - (rect.y + rect.h), rect.y - (item.y + item.h), 0)
      return Math.min(min, Math.hypot(dx, dy))
    }, Number.POSITIVE_INFINITY)
    const candidate = { xPct: p.x, yPct: p.y, rect, clearance }
    if (isClear(rect)) return candidate
    if (!best || candidate.clearance > best.clearance) best = candidate
  }

  // Every point on the curve is crowded: walk outward from the best candidate
  // until the pill finds clear air around the core and the repo cards.
  if (best) {
    for (let radius = 16; radius <= 160; radius += 16) {
      for (let step = 0; step < 16; step += 1) {
        const angle = (step / 16) * Math.PI * 2
        const xPct = best.xPct + ((Math.cos(angle) * radius) / map.width) * 100
        const yPct = best.yPct + ((Math.sin(angle) * radius) / map.height) * 100
        if (xPct < 12 || xPct > 88 || yPct < 14 || yPct > 86) continue
        const rect: Rect = {
          x: (xPct / 100) * map.width - width / 2,
          y: (yPct / 100) * map.height - height / 2,
          w: width,
          h: height,
        }
        if (isClear(rect)) return { xPct, yPct, rect }
      }
    }
    return best
  }
  return { xPct: from.x, yPct: from.y, rect: { x: 0, y: 0, w: 0, h: 0 } }
}

export function WarRoomCanvas({
  sidebarCollapsed,
  streamConnected,
  space,
  mission,
  snapshot,
  projects,
  runs,
  agents,
  pendingApprovals,
  selectedNodeCode,
  busy,
  composeNewTaskMode,
  onExpandSidebar,
  onSelectNode,
  onOpenCoordinator,
  onOpenMessages,
  onOpenRepoChat,
  onOpenDecisions,
  onCreateSpace,
  onRegisterRepo,
  onPrimaryAction,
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
}: WarRoomCanvasProps) {
  const { locale, t } = useLocale()
  const [viewMode, setViewMode] = useState<CanvasViewMode>(readViewMode)
  const [cinematic, setCinematic] = useState(readCinematic)
  const [cinematicBoot, setCinematicBoot] = useState(false)
  const [clockLabel, setClockLabel] = useState('')
  const [command, setCommand] = useState('')
  const [targetCode, setTargetCode] = useState('ALL')
  const [newTaskIntent, setNewTaskIntent] = useState<MissionIntent>('build')
  const [sending, setSending] = useState(false)
  const [popover, setPopover] = useState<EdgePopoverState | null>(null)
  const [popoverReply, setPopoverReply] = useState('')
  const [showStandbyRepos, setShowStandbyRepos] = useState(false)
  const [hoverCode, setHoverCode] = useState<string | null>(null)
  const [audienceOpen, setAudienceOpen] = useState(false)
  const [caretPos, setCaretPos] = useState(0)
  const [mentionIndex, setMentionIndex] = useState(0)
  const [tickerIndex, setTickerIndex] = useState(0)
  const [tickerHeld, setTickerHeld] = useState(false)

  useEffect(() => {
    if (!audienceOpen) return
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null
      if (target?.closest('.wr-audience')) return
      setAudienceOpen(false)
    }
    document.addEventListener('pointerdown', handlePointerDown)
    return () => document.removeEventListener('pointerdown', handlePointerDown)
  }, [audienceOpen])

  const [replayAt, setReplayAt] = useState<number | null>(null)
  const [replayPlaying, setReplayPlaying] = useState(false)
  const [replaySpeed, setReplaySpeed] = useState(1)
  const replayAtRef = useRef<number | null>(null)

  const mapRef = useRef<HTMLDivElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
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
  }, [space?.id, mission?.id, composeNewTaskMode])

  useEffect(() => {
    const ta = textareaRef.current
    if (!ta) return
    ta.style.height = 'auto'
    ta.style.height = `${Math.min(120, Math.max(32, ta.scrollHeight))}px`
  }, [command])

  useEffect(() => {
    setReplayAt(null)
    setReplayPlaying(false)
  }, [mission?.id])

  useEffect(() => {
    try {
      window.localStorage.setItem(VIEW_MODE_KEY, viewMode)
    } catch {
      // Best-effort preference only.
    }
  }, [viewMode])

  useEffect(() => {
    try {
      window.localStorage.setItem(CINEMATIC_KEY, cinematic ? 'on' : 'off')
    } catch {
      // Best-effort preference only.
    }
  }, [cinematic])

  useEffect(() => {
    if (!cinematic) {
      setClockLabel('')
      setCinematicBoot(false)
      return
    }
    setCinematicBoot(true)
    const bootTimer = window.setTimeout(() => setCinematicBoot(false), 1300)
    const tick = () =>
      setClockLabel(
        new Date().toLocaleTimeString([], {
          hour12: false,
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
        }),
      )
    tick()
    const timer = window.setInterval(tick, 1000)
    return () => {
      window.clearInterval(timer)
      window.clearTimeout(bootTimer)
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
    if (!audienceOpen) return
    const handleKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') setAudienceOpen(false)
    }
    document.addEventListener('keydown', handleKey)
    return () => document.removeEventListener('keydown', handleKey)
  }, [audienceOpen])

  useEffect(() => {
    replayAtRef.current = replayAt
  }, [replayAt])

  const livePhase = snapshot?.mission.phase ?? mission?.phase ?? 'draft'
  const threads = snapshot?.threads ?? []
  const messages = snapshot?.messages ?? []
  const interfaces = snapshot?.interfaces ?? []
  const escalations = snapshot?.escalations ?? []
  const steps = snapshot?.steps ?? []
  const decisions = snapshot?.decisions ?? []
  const openDecisions = decisions.filter((d) => d.state === 'needs_human')

  const timeline = useMemo(
    () =>
      messages
        .map((message) => ({ id: message.id, at: toMillis(message.createdAt), message }))
        .filter((item) => Number.isFinite(item.at))
        .sort((a, b) => a.at - b.at),
    [messages],
  )
  const replayStart = timeline[0]?.at ?? 0
  const replayEnd = timeline[timeline.length - 1]?.at ?? 0
  const replayable = timeline.length >= 2 && replayEnd > replayStart
  const replaying = replayAt !== null && replayable

  useEffect(() => {
    const handleKey = (event: globalThis.KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'k') return
      event.preventDefault()
      textareaRef.current?.focus()
    }
    document.addEventListener('keydown', handleKey)
    return () => document.removeEventListener('keydown', handleKey)
  }, [])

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
    if (visibleRuns.some((run) => ACTIVE_RUN_STATES.has(run.state))) return 'implementing'
    if (visibleRuns.some((run) => run.state === 'waiting')) return 'verifying'
    return 'completed'
  }, [livePhase, replaying, visibleRuns])

  const activePhase = replayPhase
  const activeIdx = phaseIndex(activePhase)

  const { nodes, hiddenStandbyCount } = useMemo(() => {
    const projectById = new Map(projects.map((p) => [p.id, p]))
    const projectByCode = new Map(projects.map((p) => [p.code.toUpperCase(), p]))
    const threadByCode = new Map(threads.map((th) => [th.projectCode.toUpperCase(), th]))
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

    const sortedAll = [...allCodes].sort()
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
    const arrivingId = visibleMessages[visibleMessages.length - 1]?.id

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
              .sort((a, b) => a.startedAt.localeCompare(b.startedAt))
          : []
      const run = pickLatestRun(repoRuns)
      const agent = agents.find(
        (candidate) => candidate.id === (run?.agentId ?? thread?.agentId ?? project?.agentId),
      )
      const state = run?.state ?? thread?.state ?? 'idle'
      const tone = nodeToneFromState(state)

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
      const progressPct =
        repoSteps.length > 0
          ? Math.round((doneSteps / repoSteps.length) * 100)
          : tone === 'done'
            ? 100
            : tone === 'live'
              ? 45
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

      const repoMessages = composeNewTaskMode
        ? []
        : visibleMessages.filter((m) => {
            const fromCode = m.threadId ? threadByCode.get(m.threadId)?.projectCode : undefined
            const toCode =
              m.toProjectCode?.toUpperCase() ??
              (m.toThreadId ? threadByCode.get(m.toThreadId)?.projectCode : undefined)
            if (fromCode && toCode && fromCode.toUpperCase() !== toCode.toUpperCase()) {
              return false
            }
            return (
              (m.threadId ? threadByCode.get(m.threadId)?.projectCode.toUpperCase() : '') === code ||
              toCode?.toUpperCase() === code
            )
          })

      const replayMessage = replaying ? repoMessages[repoMessages.length - 1] : undefined
      const replaySummary = replayMessage
        ? summarizeForPill(
            replayMessage.topic,
            replayMessage.body,
            plainMessageType(replayMessage.type, locale),
            46,
          )
        : undefined

      const activity =
        replaySummary ||
        (locale === 'zh'
          ? run?.currentActivity || run?.lastEvent || run?.result.summary
          : run?.currentActivityEn || run?.lastEventEn || run?.result.summaryEn) ||
        thread?.currentGoal ||
        thread?.initialTask ||
        (mission && !composeNewTaskMode
          ? t('等协调中枢安排活…', 'Waiting for coordinator…')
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
        tone: alertCount > 0 ? 'warn' : tone,
        statusLabel: plainState(state, locale),
        activity,
        alertCount,
        progressPct,
        diffSummary,
        arriving: repoMessages[repoMessages.length - 1]?.id === arrivingId,
      }
    })

    return { nodes: positioned, hiddenStandbyCount: standbyCount }
  }, [
    agents,
    composeNewTaskMode,
    locale,
    mission,
    pendingApprovals,
    projects,
    showStandbyRepos,
    snapshot?.mission.analysis?.reports,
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
              latestMsg.topic,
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
          sender: msg.authorType === 'system' ? t('协调中枢', 'Coordinator') : msg.authorName,
          badge: plainMessageType(msg.type, locale),
          body: msg.body,
          isCoordinator: msg.authorType !== 'agent',
          warn: msg.type === 'escalation' || msg.state === 'pending',
        }))
        if (items.length === 0 && activeStep) {
          items.push({
            id: activeStep.id,
            sender: t('协调中枢安排', 'Coordinator task'),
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
          arriving: Boolean(
            latestMsg && latestMsg.id === visibleMessages[visibleMessages.length - 1]?.id,
          ),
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
        arriving: Boolean(
          latestMsg && latestMsg.id === visibleMessages[visibleMessages.length - 1]?.id,
        ),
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
    visibleInterfaces,
    visibleMessages,
    visibleSteps,
  ])

  const tickerItems = useMemo<TickerItem[]>(() => {
    const items = visibleMessages.slice(-6).map((message) => {
      const fromCode = message.threadId ? threadCodeById.get(message.threadId) : undefined
      const sender =
        message.authorType === 'system' ? t('协调中枢', 'Coordinator') : fromCode || message.authorName
      const toCode =
        message.toProjectCode?.toUpperCase() ??
        (message.toThreadId ? threadCodeById.get(message.toThreadId) : undefined)
      return {
        id: message.id,
        route: toCode ? `${sender} → ${toCode}` : sender,
        text: summarizeForPill(
          message.topic,
          message.body,
          plainMessageType(message.type, locale),
          72,
        ),
        warn: message.type === 'escalation' && message.state === 'pending',
      }
    })
    items.reverse()
    if (items.length > 0) return items
    const latestDecision = decisions[0]
    if (latestDecision) {
      return [
        {
          id: latestDecision.id,
          route: t('协调中枢', 'Coordinator'),
          text: summarizeForPill(undefined, latestDecision.reason, latestDecision.decision, 72),
          warn: latestDecision.state === 'needs_human',
        },
      ]
    }
    return []
  }, [decisions, locale, t, threadCodeById, visibleMessages])

  useEffect(() => {
    setTickerIndex(0)
  }, [tickerItems[0]?.id])

  useEffect(() => {
    if (replaying || tickerHeld || tickerItems.length < 2) return
    const timer = window.setInterval(
      () => setTickerIndex((index) => (index + 1) % tickerItems.length),
      5400,
    )
    return () => window.clearInterval(timer)
  }, [replaying, tickerHeld, tickerItems.length, tickerItems[0]?.id])

  const ticker = tickerItems[tickerIndex] ?? null

  // New-message pulse for the coordinator core: a single expanding ring each
  // time a transmission lands, so the room visibly reacts to collaboration.
  const previousMessageRef = useRef<string | null>(null)
  const [pulse, setPulse] = useState<{ key: number; tone: 'cyan' | 'amber' } | null>(null)
  useEffect(() => {
    const latest = visibleMessages[visibleMessages.length - 1]
    if (!latest) return
    if (previousMessageRef.current === null) {
      previousMessageRef.current = latest.id
      return
    }
    if (previousMessageRef.current === latest.id) return
    previousMessageRef.current = latest.id
    if (replaying) return
    setPulse({
      key: Date.now(),
      tone:
        latest.type === 'escalation' || latest.requiresHuman || latest.state === 'pending'
          ? 'amber'
          : 'cyan',
    })
  }, [replaying, visibleMessages])

  const activeRunsCount = nodes.filter((n) => n.tone === 'live').length
  const failedCount = nodes.filter((n) => n.tone === 'danger').length
  const warnCount = nodes.filter((n) => n.tone === 'warn').length
  const attentionCount =
    pendingApprovals.length +
    visibleEscalations.filter((e) => e.state === 'pending').length +
    openDecisions.length

  const analysisState = snapshot?.mission.analysis?.state ?? mission?.analysis?.state ?? 'idle'
  const analysisRunning = analysisState === 'planning' || analysisState === 'running'
  const planState = snapshot?.plan?.state
  const canStartImplement =
    Boolean(mission) &&
    planState === 'aligned' &&
    !['implementing', 'verifying', 'completed', 'canceled'].includes(activePhase)
  const canApprovePlan =
    Boolean(mission) &&
    Boolean(snapshot?.plan) &&
    planState !== 'aligned' &&
    planState !== 'superseded'
  const canStartAnalyze = Boolean(mission) && activePhase === 'draft' && !analysisRunning

  const primaryActionLabel = canApprovePlan
    ? t('确认并立即开工', 'Approve & start')
    : canStartImplement
      ? t('开始并发干活', 'Start implementation')
      : canStartAnalyze
        ? t('开始分析需求', 'Start analysis')
        : null
  const coordinatorActions = snapshot?.actions ?? []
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

  const missionRuns = mission ? visibleRuns.filter((r) => r.missionId === mission.id) : []
  const totalFiles = missionRuns.reduce((sum, r) => sum + r.evidence.filesTouched, 0)
  const totalIns = missionRuns.reduce((sum, r) => sum + r.evidence.insertions, 0)
  const totalDel = missionRuns.reduce((sum, r) => sum + r.evidence.deletions, 0)
  const totalPassed = missionRuns.reduce((sum, r) => sum + r.evidence.testsPassed, 0)

  const donePct =
    nodes.length > 0
      ? Math.round((nodes.filter((n) => n.tone === 'done').length / nodes.length) * 100)
      : 0
  const liveCodes = nodes.filter((n) => n.tone === 'live' || n.tone === 'warn').map((n) => n.code)

  const submitCommand = async () => {
    const clean = command.trim()
    if (!clean || sending) return
    setSending(true)
    try {
      await onSubmitCommand(clean, targetCode, isNewTaskMode, newTaskIntent)
      setCommand('')
      if (composeNewTaskMode) onSetComposeNewTaskMode(false)
    } finally {
      setSending(false)
    }
  }

  const mentionMatch =
    caretPos >= 0 ? /(^|\s)@([a-z0-9_-]*)$/i.exec(command.slice(0, caretPos)) : null
  const mentionQuery = mentionMatch ? mentionMatch[2].toLowerCase() : null
  const mentionOptions =
    mentionQuery === null
      ? []
      : nodes.filter((node) => node.code.toLowerCase().startsWith(mentionQuery)).slice(0, 6)

  const applyMention = (code: string) => {
    if (!mentionMatch) return
    const start = caretPos - mentionMatch[2].length - 1
    const next = `${command.slice(0, start)}@${code} ${command.slice(caretPos)}`
    setCommand(next)
    setTargetCode(code)
    setCaretPos(start + code.length + 2)
    setMentionIndex(0)
    requestAnimationFrame(() => {
      const ta = textareaRef.current
      if (!ta) return
      ta.focus()
      ta.setSelectionRange(start + code.length + 2, start + code.length + 2)
    })
  }

  const handleFormSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    void submitCommand()
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (mentionOptions.length > 0) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        const delta = event.key === 'ArrowDown' ? 1 : -1
        setMentionIndex((index) => (index + delta + mentionOptions.length) % mentionOptions.length)
        return
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault()
        const option = mentionOptions[Math.min(mentionIndex, mentionOptions.length - 1)]
        if (option) applyMention(option.code)
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        setCaretPos(-1)
        return
      }
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      void submitCommand()
    }
  }

  const handlePopoverReply = async (event: FormEvent) => {
    event.preventDefault()
    const clean = popoverReply.trim()
    if (!clean || !popover?.replyTargetCode) return
    await onSubmitCommand(clean, popover.replyTargetCode, false, 'build')
    setPopoverReply('')
    setPopover(null)
  }

  const runMissionAction = (action: MissionAction) => {
    if (!action.enabled) return
    const serverKinds = new Set([
      'start_analysis',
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
      `- ${t('涉及仓库', 'Repositories')}: ${nodes.map((n) => n.code).join(', ')}`,
      `- ${t('改动统计', 'Changes')}: ${totalFiles} ${t('个文件', 'files')} (+${totalIns} / -${totalDel})`,
      `- ${t('测试通过', 'Tests passed')}: ${totalPassed}`,
      '',
      `## ${t('仓库分支与结果', 'Branches & outcomes')}`,
      ...nodes.map(
        (n) =>
          `- **${n.code}** (${n.statusLabel})${n.run?.branch ? ` \`${n.run.branch}\`` : ''}: ${n.activity}`,
      ),
    ]
    const saved = await saveTextFile(`${mission.code || 'mission'}-brief.md`, lines.join('\n'))
    if (saved) onNotify(t('协作简报已导出', 'Brief exported'))
  }

  const startReplay = () => {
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
    ? summarizeForPill(replayMessage.topic, replayMessage.body, plainMessageType(replayMessage.type, locale), 96)
    : t('各仓库陆续加入', 'Repositories are joining')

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
      : analysisRunning
        ? t('正在看各仓库代码…', 'Checking repos…')
        : failedCount > 0
          ? t(`${failedCount} 个仓库出错了`, `${failedCount} repo failed`)
          : warnCount > 0
            ? t(`${warnCount} 个仓库等你确认`, `${warnCount} waiting on you`)
            : activeRunsCount > 0
              ? t(`正在协调 ${activeRunsCount} 个仓库`, `Coordinating ${activeRunsCount}`)
              : activePhase === 'completed'
                ? t('全部做完了', 'All done')
                : t('点我查看整体方案', 'Click for plan')

  const toPxX = (pct: number) => (pct / 100) * mapSize.width
  const toPxY = (pct: number) => (pct / 100) * mapSize.height
  const compactLayout =
    !isNewTaskMode && viewportWidth - (sidebarCollapsed ? 0 : 256) < 560

  const renderNodeCard = (node: PositionedNode, stacked = false) => {
    const selected = selectedNodeCode === node.code
    const engineLabel =
      node.run?.harness ?? node.thread?.harness ?? node.project?.allowedHarnesses[0] ?? 'AI'
    const portrait = agentPortrait(node.agent?.id)
    const agentName = node.agent
      ? locale === 'zh'
        ? node.agent.name
        : node.agent.nameEn || node.agent.name
      : undefined

    return (
      <button
        key={node.code}
        type="button"
        className={`wr-node ${densityClass} is-${node.tone} ${selected ? 'is-selected' : ''} ${
          node.arriving ? 'is-arriving' : ''
        } ${stacked ? 'is-stacked' : ''} ${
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
        title={`${node.code} · ${node.name}`}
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

  return (
    <section
      className={`wr-stage ${replaying ? 'is-replaying' : ''} ${cinematic ? 'is-cinematic' : ''}`}
      aria-label={t('作战空间画布', 'War room canvas')}
    >
      <div className="wr-stage__bg" aria-hidden="true" />
      <div className="wr-stage__aurora" aria-hidden="true" />
      <div className="wr-stage__grid" aria-hidden="true" />
      <div className="wr-stage__scan" aria-hidden="true" />
      <div className="wr-stage__vignette" aria-hidden="true" />
      {cinematicBoot ? (
        <div className="wr-cinema-boot" aria-hidden="true">
          <div className="wr-cinema-boot__ring" />
          <span className="mono-label">HOLOGRAPHIC LINK</span>
          <strong>{mission?.code ?? 'RELAY'}</strong>
          <div className="wr-cinema-boot__bar">
            <i />
          </div>
          <small>同步拓扑 · 校准信号 · 建立链路</small>
        </div>
      ) : null}

      <header className="wr-topbar">
        <div className="wr-topbar__left">
          {sidebarCollapsed ? (
            <button
              type="button"
              className="wr-status-pill"
              onClick={onExpandSidebar}
              aria-label={t('展开侧边栏', 'Expand sidebar')}
            >
              <PanelLeftOpen size={15} />
            </button>
          ) : null}
          {space || mission ? (
            <div className="wr-mission-crumb">
              <span>{space ? space.code : mission?.code}</span>
              <strong>
                {mission && !composeNewTaskMode
                  ? locale === 'zh'
                    ? mission.name
                    : mission.nameEn || mission.name
                  : locale === 'zh'
                    ? space?.name
                    : space?.nameEn || space?.name}
              </strong>
            </div>
          ) : null}
        </div>

        {mission && !composeNewTaskMode && !replaying ? (
          <button
            type="button"
            className="wr-phase-bar"
            onClick={onOpenCoordinator}
            title={t('点击查看整体方案和进度', 'Open plan & progress')}
          >
            {PHASES.map((phase, idx) => (
              <span key={phase.key} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <span
                  className={`wr-phase-step ${
                    idx < activeIdx ? 'is-done' : idx === activeIdx ? 'is-active' : ''
                  }`}
                >
                  <span className="wr-phase-step__dot" aria-hidden="true" />
                  {t(phase.zh, phase.en)}
                </span>
                {idx < PHASES.length - 1 ? <span className="wr-phase-sep" /> : null}
              </span>
            ))}
          </button>
        ) : null}

        <div className="wr-topbar__right">
          {!streamConnected ? (
            <span className="wr-status-pill" style={{ color: 'var(--accent-amber)' }}>
              <WifiOff size={13} />
              <span>{t('连接重连中…', 'Reconnecting…')}</span>
            </span>
          ) : null}

          {replaying ? (
            <span className="wr-status-pill wr-status-pill--replay">
              <Rewind size={13} />
              <span className="mono">{formatClock(new Date(replayAt!))}</span>
              <span>{t('回放中', 'Replay')}</span>
            </span>
          ) : null}

          {cinematic ? (
            <span className="wr-hud-signal" aria-label={t('沉浸模式已开启', 'Cinema mode on')}>
              <span className="wr-hud-signal__wave" aria-hidden="true" />
              <span className="mono">{clockLabel}</span>
              <span className="wr-hud-signal__label">LINK STABLE</span>
            </span>
          ) : null}

          {mission && !composeNewTaskMode && !replaying && !compactLayout ? (
            <div className="wr-view-switch" role="group" aria-label={t('画布视图', 'Canvas view')}>
              <button
                type="button"
                className={viewMode === 'nexus' ? 'is-active' : ''}
                onClick={() => setViewMode('nexus')}
                title={t('星图：一个图查看所有协作信息', 'Nexus: one graph for all collaboration context')}
              >
                <Network size={12} />
                <span>{t('星图', 'Nexus')}</span>
              </button>
              <button
                type="button"
                className={viewMode === 'orbit' ? 'is-active' : ''}
                onClick={() => setViewMode('orbit')}
                title={t('轨道视图：仓库节点环绕协调中枢', 'Orbit: repositories around the coordinator')}
              >
                <Orbit size={12} />
                <span>{t('轨道', 'Orbit')}</span>
              </button>
            </div>
          ) : null}

          {!replaying ? (
            <button
              type="button"
              className={`wr-status-pill wr-cinema-toggle ${cinematic ? 'is-active' : ''}`}
              onClick={() => setCinematic((value) => !value)}
              title={t(
                '沉浸模式：强化星图光效、扫描线和节点层次',
                'Cinema mode: stronger graph glow, scanlines and depth',
              )}
              aria-pressed={cinematic}
            >
              <ScanEye size={14} />
              <span>{t('沉浸', 'Cinema')}</span>
            </button>
          ) : null}

          {primaryActionLabel && coordinatorActions.length === 0 && !composeNewTaskMode && !replaying ? (
            <button
              type="button"
              className="button button--primary button--sm"
              disabled={busy}
              onClick={onPrimaryAction}
            >
              {busy ? <Loader2 size={13} className="spin" /> : <Play size={13} />}
              <span>{primaryActionLabel}</span>
            </button>
          ) : null}

          {mission && !composeNewTaskMode ? (
            <button
              type="button"
              className="wr-status-pill"
              onClick={onOpenMessages}
              title={t('查看全部沟通记录', 'Open message stream')}
            >
              <MessageSquare size={13} />
              <span className="mono">{messages.length}</span>
            </button>
          ) : null}

          <button
            type="button"
            className="wr-status-pill"
            onClick={attentionCount > 0 ? onOpenDecisions : onOpenCoordinator}
          >
            <span
              className={`wr-dot ${
                failedCount > 0
                  ? 'wr-dot--danger'
                  : attentionCount > 0
                    ? 'wr-dot--warn'
                    : activeRunsCount > 0
                      ? 'wr-dot--live'
                      : 'wr-dot--done'
              }`}
            />
            <span>
              {failedCount > 0
                ? t(`${failedCount} 个仓库出错了`, `${failedCount} failed`)
                : attentionCount > 0
                  ? t(`${attentionCount} 件事等你拍板`, `${attentionCount} need you`)
                  : activeRunsCount > 0
                    ? t(`${activeRunsCount} 个仓库在干活`, `${activeRunsCount} active`)
                    : t('全部就绪', 'Ready')}
            </span>
          </button>
        </div>
      </header>

      {mission && !composeNewTaskMode && !replaying && coordinatorActions.length > 0 ? (
        <div className="wr-action-bar">
          <div className="wr-action-bar__title">
            <Sparkles size={13} />
            <span>{t('协调员下一步', 'Coordinator next')}</span>
            <span className="pill">{intentLabel}</span>
          </div>
          <div className="wr-action-bar__items">
            {coordinatorActions.map((action) => (
              <button
                key={action.id}
                type="button"
                className={`wr-action-btn is-${action.tone}`}
                disabled={!action.enabled || busy}
                title={locale === 'zh' ? action.reason : action.reasonEn}
                onClick={() => runMissionAction(action)}
              >
                {locale === 'zh' ? action.label : action.labelEn}
              </button>
            ))}
          </div>
        </div>
      ) : null}

      {mission && !composeNewTaskMode && replaying ? null : mission &&
        !composeNewTaskMode &&
        canApprovePlan &&
        snapshot?.plan &&
        coordinatorActions.length === 0 ? (
        <div className="wr-float-banner">
          <div className="wr-float-banner__copy">
            <strong>{t('方案已生成，确认后将同时通知各仓库开工', 'Plan ready to start')}</strong>
            <p>{snapshot.plan.summary}</p>
          </div>
          <button
            type="button"
            className="button button--primary button--sm"
            disabled={busy}
            onClick={onPrimaryAction}
          >
            <ShieldCheck size={14} />
            {t('确认并立即开工', 'Approve & start')}
          </button>
        </div>
      ) : null}

      {mission && !composeNewTaskMode && activePhase === 'completed' && !replaying && coordinatorActions.length === 0 ? (
        <div className="wr-float-banner is-done">
          <div className="wr-float-banner__copy">
            <strong style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <CheckCircle2 size={15} style={{ color: 'var(--accent-emerald)' }} />
              {t('需求已交付完成', 'Mission delivered')}
            </strong>
            <p>
              {[
                t(`共涉及 ${nodes.length} 个仓库`, `${nodes.length} repos`),
                t(
                  `修改 ${totalFiles} 个文件 (+${totalIns}/-${totalDel})`,
                  `${totalFiles} files (+${totalIns}/-${totalDel})`,
                ),
                totalPassed > 0
                  ? t(`通过 ${totalPassed} 项测试`, `${totalPassed} tests passed`)
                  : t('未解析到测试摘要', 'no test summary parsed'),
                t('点击任意节点可看代码差异', 'click any node for the diff'),
              ].join(' · ')}
            </p>
          </div>
          <div style={{ display: 'flex', gap: 6, flexShrink: 0, flexWrap: 'wrap' }}>
            {nodes.some((n) => n.run?.branch) ? (
              <button
                type="button"
                className="button button--ghost button--sm"
                onClick={() => {
                  const branches = nodes
                    .map((n) => (n.run?.branch ? `${n.code}: ${n.run.branch}` : ''))
                    .filter(Boolean)
                    .join('\n')
                  void copyText(branches).then(() =>
                    onNotify(t('分支名已复制', 'Branches copied')),
                  )
                }}
              >
                <Copy size={12} />
                {t('复制分支', 'Copy branches')}
              </button>
            ) : null}
            <button
              type="button"
              className="button button--ghost button--sm"
              onClick={() => void exportDeliveryBrief()}
            >
              <Download size={12} />
              {t('导出简报', 'Export MD')}
            </button>
            {replayable ? (
              <button type="button" className="button button--secondary button--sm" onClick={startReplay}>
                <Rewind size={12} />
                {t('回放协作', 'Replay')}
              </button>
            ) : null}
            <button
              type="button"
              className="button button--secondary button--sm"
              onClick={() => onSetComposeNewTaskMode(true)}
            >
              <Plus size={13} />
              {t('发起新需求', 'New task')}
            </button>
          </div>
        </div>
      ) : null}

      {mission &&
      !composeNewTaskMode &&
      ticker &&
      !canApprovePlan &&
      activePhase !== 'completed' &&
      !replaying ? (
        <button
          type="button"
          className={`wr-live-ticker ${ticker.warn ? 'is-warn' : ''}`}
          onClick={ticker.warn ? onOpenDecisions : onOpenMessages}
          onMouseEnter={() => setTickerHeld(true)}
          onMouseLeave={() => setTickerHeld(false)}
          title={t('点击查看完整沟通记录', 'Click to view full conversation')}
        >
          <Radio
            size={13}
            style={{
              color: ticker.warn ? 'var(--accent-amber)' : 'var(--accent-cyan)',
              flexShrink: 0,
            }}
          />
          <span className="wr-live-ticker__route">{ticker.route}</span>
          <span className="wr-live-ticker__text" key={ticker.id} aria-live="polite">
            {ticker.text}
          </span>
          {tickerItems.length > 1 ? (
            <span className="wr-live-ticker__count mono">
              {(tickerIndex % tickerItems.length) + 1}/{tickerItems.length}
            </span>
          ) : null}
        </button>
      ) : null}

      <div
        className={`wr-canvas-wrap ${
          viewMode === 'nexus' &&
          mission &&
          snapshot &&
          !composeNewTaskMode &&
          !replaying &&
          !compactLayout
            ? 'is-nexus'
            : ''
        }`}
        onClick={() => setPopover(null)}
      >
        {viewMode === 'nexus' &&
        mission &&
        snapshot &&
        !composeNewTaskMode &&
        !replaying &&
        !compactLayout ? (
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
        ) : !space && !mission ? (
          <div className="wr-empty-hero">
            <div className="wr-empty-hero__visual" aria-hidden="true">
              <span className="wr-empty-hero__ring is-outer" />
              <span className="wr-empty-hero__ring is-inner" />
              <img src="/art/coordinator-core.png" alt="" />
            </div>
            <h2>{t('欢迎进入多智能体作战室', 'Welcome to the Agent War Room')}</h2>
            <p>
              {t(
                '先建一个协作空间选好参与仓库，之后像聊天一样在底部说出你的需求，各仓库 Agent 会自动分工配合。',
                'Create a space with your repositories, then describe your goal below and the agents will coordinate automatically.',
              )}
            </p>
            <ol className="wr-empty-hero__steps">
              <li>
                <span className="mono">01</span>
                {t('选一组需要协作的仓库', 'Pick the repos that collaborate')}
              </li>
              <li>
                <span className="mono">02</span>
                {t('说出目标，协调中枢拆解分发', 'Describe the goal, the coordinator dispatches')}
              </li>
              <li>
                <span className="mono">03</span>
                {t('看谁在做什么，只处理要你拍板的事', 'Watch the work and only handle decisions')}
              </li>
            </ol>
            <div className="wr-empty-hero__actions">
              <button type="button" className="button button--primary" onClick={onCreateSpace}>
                <Plus size={15} />
                {t('创建协作空间', 'Create space')}
              </button>
              {projects.length === 0 ? (
                <button type="button" className="button button--ghost" onClick={onRegisterRepo}>
                  <FolderGit2 size={15} />
                  {t('添加本机仓库', 'Register repo')}
                </button>
              ) : null}
            </div>
          </div>
        ) : compactLayout ? (
          <div className="wr-mobile-stack">
            <button type="button" className="wr-mobile-core" onClick={onOpenCoordinator}>
              <img src="/art/coordinator-core.png" alt="" />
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
                    {isLive || isWarn || node.arriving ? (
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
                        <path
                          d={d}
                          className={`wr-beam-flow ${
                            isWarn ? 'wr-beam-flow--amber' : 'wr-beam-flow--cyan'
                          }`}
                        />
                        <circle
                          r="4.2"
                          className={`wr-particle ${
                            isWarn ? 'wr-particle--amber' : 'wr-particle--cyan'
                          }`}
                          filter="url(#wr-beam-glow)"
                        >
                          <animateMotion
                            dur={isWarn ? '2.3s' : '1.7s'}
                            repeatCount="indefinite"
                            path={d}
                          />
                        </circle>
                        <circle
                          r="2.4"
                          opacity="0.65"
                          className={`wr-particle ${
                            isWarn ? 'wr-particle--amber' : 'wr-particle--cyan'
                          }`}
                        >
                          <animateMotion
                            dur={isWarn ? '2.3s' : '1.7s'}
                            begin="0.28s"
                            repeatCount="indefinite"
                            path={d}
                          />
                        </circle>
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
                const hasActiveChat = link.messages.length > 0 || link.warn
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
                    <path
                      d={d}
                      className={`wr-peer-line ${hasActiveChat ? 'is-active' : ''} ${
                        link.arriving ? 'is-arriving' : ''
                      }`}
                      filter={hasActiveChat ? 'url(#wr-beam-glow)' : undefined}
                    />
                    {hasActiveChat ? (
                      <circle
                        r="3.6"
                        className={`wr-particle ${
                          link.warn ? 'wr-particle--amber' : 'wr-particle--violet'
                        }`}
                        filter="url(#wr-beam-glow)"
                      >
                        <animateMotion
                          dur={link.warn ? '2.1s' : '2.5s'}
                          repeatCount="indefinite"
                          path={d}
                        />
                      </circle>
                    ) : null}
                  </g>
                )
              })}
            </svg>

            <button
              type="button"
              className={`wr-core ${!isNewTaskMode && (activeRunsCount > 0 || analysisRunning) ? 'is-live' : ''} ${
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
              {pulse ? (
                <span
                  key={pulse.key}
                  className={`wr-core__pulse ${pulse.tone === 'amber' ? 'is-warn' : ''}`}
                  aria-hidden="true"
                />
              ) : null}
              <img src="/art/coordinator-core.png" alt="" className="wr-core__img" />
              <span className="wr-core__title">{t('协调中枢', 'Coordinator')}</span>
              <span className="wr-core__sub">{coreSubText}</span>
            </button>

            {hubLinks.map((link) => (
              <button
                key={`hub-${link.code}`}
                type="button"
                className={`wr-hub-pill ${link.warn ? 'is-warn' : ''} ${
                  link.arriving ? 'is-arriving' : ''
                } ${hoverCode && hoverCode !== link.code ? 'is-faded' : ''}`}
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
                <span className={`wr-dot ${link.warn ? 'wr-dot--warn' : 'wr-dot--live'}`} />
                <span>{link.label}</span>
              </button>
            ))}

            {peerLinks.map((link) => (
              <button
                key={`pill-${link.id}`}
                type="button"
                className={`wr-edge-pill ${link.warn ? 'is-warn' : ''} ${
                  link.arriving ? 'is-arriving' : ''
                } ${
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
                      sender: `${fromCode || msg.authorName} → ${msg.toProjectCode || ''}`,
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
                        ? t(`共 ${link.messages.length} 条仓库间沟通`, `${link.messages.length} peer messages`)
                        : t('接口配合约定', 'Interface agreement'),
                    replyTargetCode: link.latestTo.code,
                    items,
                    interfaceItem: link.interfaces.find((i) => i.state !== 'frozen'),
                  })
                }}
              >
                <span className={`wr-dot ${link.warn ? 'wr-dot--warn' : 'wr-dot--live'}`} />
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

                {popover.replyTargetCode ? (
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
                  {popover.interfaceItem &&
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

      {hiddenStandbyCount > 0 || showStandbyRepos ? (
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
        <div className="wr-replay" role="region" aria-label={t('协作回放', 'Collaboration replay')}>
          <div className="wr-replay__caption">
            <span className={`wr-dot ${replayMessage && replayMessage.type === 'escalation' && replayMessage.state === 'pending' ? 'wr-dot--warn' : 'wr-dot--live'}`} />
            <span className="wr-replay__route mono">{replayRoute}</span>
            <span className="wr-replay__text" key={replayMessage?.id ?? 'start'}>
              {replayText}
            </span>
            <span className="wr-replay__clock mono">{formatClock(new Date(replayAt!))}</span>
          </div>
          <div className="wr-replay__controls">
            <button
              type="button"
              className="wr-replay__play"
              onClick={() => {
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
              aria-label={replayPlaying ? t('暂停回放', 'Pause replay') : t('继续回放', 'Resume replay')}
            >
              {replayPlaying ? <Pause size={14} /> : <Play size={14} />}
            </button>
            <div
              className="wr-replay__track"
              role="slider"
              tabIndex={0}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(replayPct)}
              aria-label={t('回放进度', 'Replay position')}
              onClick={seekReplay}
              onKeyDown={(event) => {
                if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
                event.preventDefault()
                const step = ((replayEnd - replayStart) / 40) * (event.key === 'ArrowRight' ? 1 : -1)
                const next = clampPct(replayAt! + step, replayStart, replayEnd)
                replayAtRef.current = next
                setReplayAt(next)
                setReplayPlaying(false)
              }}
            >
              <span className="wr-replay__fill" style={{ width: `${replayPct}%` }} />
              {timeline.length <= 90
                ? timeline.map((item) => (
                    <i
                      key={item.id}
                      className="wr-replay__tick"
                      style={{
                        left: `${((item.at - replayStart) / (replayEnd - replayStart)) * 100}%`,
                      }}
                    />
                  ))
                : null}
              <span className="wr-replay__thumb" style={{ left: `${replayPct}%` }} />
            </div>
            <span className="wr-replay__count mono">
              {replayVisibleCount}/{messages.length}
            </span>
            <button
              type="button"
              className="wr-replay__speed mono"
              onClick={() => setReplaySpeed((speed) => (speed === 1 ? 2 : speed === 2 ? 4 : 1))}
              title={t('切换回放速度', 'Replay speed')}
            >
              {replaySpeed}×
            </button>
            <button
              type="button"
              className="wr-icon-btn wr-icon-btn--sm"
              onClick={exitReplay}
              aria-label={t('退出回放', 'Exit replay')}
            >
              <X size={14} />
            </button>
          </div>
        </div>
      ) : space || mission ? (
        <div className="wr-command-dock">
          <div className="wr-command-chips">
            {mission && !composeNewTaskMode ? (
              <button
                type="button"
                className="wr-quick-chip"
                onClick={() => onSetComposeNewTaskMode(true)}
              >
                <Plus size={12} />
                {t('发新需求', 'New task')}
              </button>
            ) : mission && composeNewTaskMode ? (
              <button
                type="button"
                className="wr-quick-chip wr-quick-chip--accent"
                onClick={() => onSetComposeNewTaskMode(false)}
              >
                <Sparkles size={12} />
                {t('正在发起新需求 · 点此回到当前任务', 'New task mode · Back to current')}
              </button>
            ) : null}

            {mission && !composeNewTaskMode && replayable && activePhase !== 'completed' ? (
              <button type="button" className="wr-quick-chip" onClick={startReplay}>
                <Rewind size={12} />
                {t('回放这次协作', 'Replay collaboration')}
              </button>
            ) : null}

            {isNewTaskMode ? (
              <div className="wr-intent-chips">
                <span className="mono-label">{t('任务意图', 'Intent')}</span>
                {(
                  [
                    ['ask', t('问答', 'Ask'), t('只回复，不读代码', 'Reply only; no code scan')],
                    ['research', t('调研', 'Research'), t('只读代码，不改文件', 'Read-only investigation')],
                    ['build', t('开发', 'Build'), t('分析、实现、验证', 'Analyze, implement, verify')],
                    ['test', t('测试', 'Test'), t('复现与验证', 'Reproduce and verify')],
                    ['review', t('审查', 'Review'), t('检查改动与风险', 'Review changes and risk')],
                  ] as Array<[MissionIntent, string, string]>
                ).map(([value, label, hint]) => (
                  <button
                    key={value}
                    type="button"
                    className={`wr-intent-chip ${newTaskIntent === value ? 'is-active' : ''}`}
                    onClick={() => setNewTaskIntent(value)}
                    title={hint}
                  >
                    <strong>{label}</strong>
                    <small>{hint}</small>
                  </button>
                ))}
              </div>
            ) : null}

            {isNewTaskMode && !command.trim() ? (
              <>
                {[
                  t('前后端联调新增接口并补齐单测', 'Add API endpoint and frontend integration with tests'),
                  t('跨仓库排查并修复当前链路报错', 'Trace and fix cross-repo error'),
                  t('重构核心模块并补充边界测试', 'Refactor core module and add edge-case tests'),
                ].map((tpl) => (
                  <button
                    key={tpl}
                    type="button"
                    className="wr-quick-chip"
                    onClick={() => {
                      setCommand(tpl)
                      textareaRef.current?.focus()
                    }}
                  >
                    <Sparkles size={11} />
                    {tpl}
                  </button>
                ))}
              </>
            ) : null}

            {!isNewTaskMode && activePhase === 'completed' ? (
              <>
                {[
                  t('请补充更多边界测试用例', 'Add more edge-case tests'),
                  t('再检查一遍各仓库接口兼容与报错处理', 'Double-check interface compatibility and error handling'),
                ].map((followUp) => (
                  <button
                    key={followUp}
                    type="button"
                    className="wr-quick-chip"
                    onClick={() => {
                      setCommand(followUp)
                      textareaRef.current?.focus()
                    }}
                  >
                    {followUp}
                  </button>
                ))}
              </>
            ) : null}

            {attentionCount > 0 && !composeNewTaskMode ? (
              <button
                type="button"
                className="wr-quick-chip wr-quick-chip--warn"
                onClick={onOpenDecisions}
              >
                <AlertTriangle size={12} />
                {t(`${attentionCount} 件事等你拍板 · 点此处理`, `${attentionCount} decisions waiting`)}
              </button>
            ) : null}
          </div>

          <form className="wr-command-bar" onSubmit={handleFormSubmit}>
            {!isNewTaskMode && nodes.length > 0 ? (
              <div className="wr-audience">
                <button
                  type="button"
                  className={`wr-audience__trigger ${audienceOpen ? 'is-open' : ''}`}
                  onClick={() => setAudienceOpen((open) => !open)}
                  aria-haspopup="listbox"
                  aria-expanded={audienceOpen}
                  aria-label={t('选择接收方', 'Choose audience')}
                >
                  {targetCode === 'ALL' ? <Users size={13} /> : <AtSign size={13} />}
                  <span>{targetCode === 'ALL' ? t('全体', 'All') : `@${targetCode}`}</span>
                  <ChevronDown size={12} />
                </button>
                {audienceOpen ? (
                  <div className="wr-audience__menu" role="listbox">
                    <button
                      type="button"
                      role="option"
                      aria-selected={targetCode === 'ALL'}
                      className={`wr-audience__option ${targetCode === 'ALL' ? 'is-active' : ''}`}
                      onClick={() => {
                        setTargetCode('ALL')
                        setAudienceOpen(false)
                        textareaRef.current?.focus()
                      }}
                    >
                      <span className="wr-audience__mark is-all">
                        <Users size={13} />
                      </span>
                      <span className="wr-audience__copy">
                        <strong>{t('全体仓库', 'Everyone')}</strong>
                        <span>{t('广播给所有 Agent', 'Broadcast to all agents')}</span>
                      </span>
                    </button>
                    {nodes.map((node) => {
                      const portrait = agentPortrait(node.agent?.id)
                      return (
                        <button
                          key={node.code}
                          type="button"
                          role="option"
                          aria-selected={targetCode === node.code}
                          className={`wr-audience__option ${
                            targetCode === node.code ? 'is-active' : ''
                          }`}
                          onClick={() => {
                            setTargetCode(node.code)
                            setAudienceOpen(false)
                            textareaRef.current?.focus()
                          }}
                        >
                          <span
                            className={`wr-audience__mark ${
                              node.agent ? `is-${node.agent.accent}` : 'is-all'
                            }`}
                          >
                            {portrait ? <img src={portrait} alt="" /> : node.code.slice(0, 2)}
                          </span>
                          <span className="wr-audience__copy">
                            <strong className="mono">@{node.code}</strong>
                            <span>{node.statusLabel}</span>
                          </span>
                          <span className={`wr-dot wr-dot--${node.tone}`} aria-hidden="true" />
                        </button>
                      )
                    })}
                  </div>
                ) : null}
              </div>
            ) : (
              <span className="pill pill--cyan wr-command-new" style={{ flexShrink: 0 }}>
                <Sparkles size={11} />
                {t('新需求', 'New')}
              </span>
            )}

            <textarea
              ref={textareaRef}
              rows={1}
              className="wr-command-textarea"
              value={command}
              onChange={(event) => {
                setCommand(event.target.value)
                setCaretPos(event.target.selectionStart ?? event.target.value.length)
                setMentionIndex(0)
              }}
              onKeyUp={(event) =>
                setCaretPos(event.currentTarget.selectionStart ?? event.currentTarget.value.length)
              }
              onClick={(event) =>
                setCaretPos(event.currentTarget.selectionStart ?? event.currentTarget.value.length)
              }
              onKeyDown={handleKeyDown}
              placeholder={
                isNewTaskMode
                  ? compactLayout
                    ? t('描述新需求…', 'Describe a requirement…')
                    : t(
                        `在「${space?.name ?? ''}」描述新需求（Enter 发送，Shift+Enter 换行）…`,
                        `Describe a requirement in ${space?.nameEn || space?.name || ''}…`,
                      )
                  : targetCode === 'ALL'
                    ? compactLayout
                      ? t('说句话，或用 @ 指派仓库…', 'Message the room or @ a repo…')
                      : t(
                          '跟大家说句话，@ 某个仓库可单独指派（Enter 发送）…',
                          'Send guidance or broadcast, @ a repo to target it…',
                        )
                    : t(`直接告诉 @${targetCode} 怎么调整…`, `Guide @${targetCode} directly…`)
              }
              disabled={sending}
              aria-autocomplete="list"
              aria-expanded={mentionOptions.length > 0}
            />

            {mentionOptions.length > 0 ? (
              <div className="wr-mention" role="listbox">
                <div className="wr-mention__hint mono-label">
                  {t('指派给仓库', 'Mention a repo')}
                </div>
                {mentionOptions.map((node, index) => {
                  const portrait = agentPortrait(node.agent?.id)
                  return (
                    <button
                      key={node.code}
                      type="button"
                      role="option"
                      aria-selected={index === mentionIndex}
                      className={`wr-mention__option ${index === mentionIndex ? 'is-active' : ''}`}
                      onMouseDown={(event) => {
                        event.preventDefault()
                        applyMention(node.code)
                      }}
                      onMouseEnter={() => setMentionIndex(index)}
                    >
                      <span className={`wr-audience__mark ${node.agent ? `is-${node.agent.accent}` : 'is-all'}`}>
                        {portrait ? <img src={portrait} alt="" /> : node.code.slice(0, 2)}
                      </span>
                      <strong className="mono">@{node.code}</strong>
                      <span className="wr-mention__state">{node.statusLabel}</span>
                      <span className={`wr-dot wr-dot--${node.tone}`} aria-hidden="true" />
                    </button>
                  )
                })}
              </div>
            ) : null}

            <button
              type="submit"
              className={`wr-send-btn ${command.trim() ? 'is-ready' : ''}`}
              disabled={sending || !command.trim()}
              aria-label={t('发送', 'Send')}
            >
              {sending ? <Loader2 size={15} className="spin" /> : <ArrowUp size={16} />}
            </button>
          </form>
        </div>
      ) : null}
    </section>
  )
}
