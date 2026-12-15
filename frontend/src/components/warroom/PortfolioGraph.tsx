import {
  Activity,
  AlertTriangle,
  Boxes,
  ChevronRight,
  CircleDot,
  FolderGit2,
  Layers,
  Maximize2,
  MousePointer2,
  Network,
  RotateCcw,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent } from 'react'
import { useLocale } from '../../LocaleContext'
import type {
  Approval,
  CustomAgent,
  Mission,
  Project,
  Run,
  Space,
} from '../../types'
import { plainState } from './plainLanguage'
import { useFocusTrap } from '../../hooks'

type PfKind = 'space' | 'mission' | 'repo'
type PfTone = 'live' | 'warn' | 'danger' | 'done' | 'idle'
type PortfolioRun = Pick<Run, 'id' | 'attempt' | 'missionId' | 'projectId' | 'projectCode' | 'state' | 'agentId' | 'agentName' | 'harness'>

interface ActivitySummary {
  turns: PortfolioRun[]
  running: number
  queued: number
  label: string
  risk: boolean
}

interface PfNode {
  id: string
  kind: PfKind
  title: string
  subtitle: string
  stateLabel: string
  tone: PfTone
  code?: string
  meta?: string[]
  space?: Space
  mission?: Mission
  project?: Project
  activity: ActivitySummary
  missionCount?: number
  projectCount?: number
  pendingApprovals?: number
}

interface PfEdge {
  id: string
  from: string
  to: string
  kind: 'contain' | 'assign' | 'relation'
}

interface Point {
  x: number
  y: number
}

interface PfViewport {
  scale: number
  tx: number
  ty: number
}

const WORLD_WIDTH = 2600
const ROW_HEIGHT = 132
const MIN_SCALE = 0.25
const MAX_SCALE = 1.8

function missionPhase(mission: Mission, locale: 'zh' | 'en') {
  if (mission.deliveryState === 'pending') return locale === 'zh' ? '待确认交付' : 'Awaiting sign-off'
  if (mission.deliveryState === 'accepted') return locale === 'zh' ? '已接受交付' : 'Accepted'
  if (mission.phase === 'implementing') return locale === 'zh' ? '实施阶段' : 'Implementation phase'
  if (mission.phase === 'analyzing') return locale === 'zh' ? '分析阶段' : 'Analysis phase'
  if (mission.phase === 'aligning') return locale === 'zh' ? '对齐阶段' : 'Alignment phase'
  if (mission.phase === 'verifying') return locale === 'zh' ? '验证阶段' : 'Verification phase'
  if (mission.phase === 'reworking') return locale === 'zh' ? '返工阶段' : 'Rework phase'
  return plainState(mission.phase, locale)
}

function summarize(turns: PortfolioRun[], locale: 'zh' | 'en', risk = false): ActivitySummary {
  const running = turns.filter(turn => turn.state === 'running').length
  const queued = turns.filter(turn => turn.state === 'queued').length
  const label = locale === 'zh' ? `运行 ${running} · 排队 ${queued}` : `${running} running · ${queued} queued`
  return { turns, running, queued, label, risk: risk || running + queued < turns.length }
}

function activityTone(activity: ActivitySummary, mission?: Mission): PfTone {
  if (activity.risk) return 'warn'
  if (activity.running) return 'live'
  if (activity.queued) return 'warn'
  if (mission?.status === 'completed' || mission?.phase === 'completed') return 'done'
  return 'idle'
}

function needsAttention(mission: Mission) {
  return mission.deliveryState === 'pending' || mission.status === 'blocked' || mission.phase === 'reworking' || !!mission.dispatchHold
}

function runIdentity(turn: PortfolioRun, agents: CustomAgent[]) {
  const agent = turn.agentName || (turn.agentId && (agents.find(candidate => candidate.id === turn.agentId)?.name || turn.agentId))
  return agent ? `${agent} · ${turn.harness}` : turn.harness
}

function buildModel(
  spaces: Space[],
  missions: Mission[],
  projects: Project[],
  runs: PortfolioRun[],
  approvals: Approval[],
  locale: 'zh' | 'en',
) {
  const nodes: PfNode[] = []
  const edges: PfEdge[] = []
  const projectById = new Map(projects.map((project) => [project.id, project]))
  const missionById = new Map(missions.map((mission) => [mission.id, mission]))
  const allSpaces = [...spaces]
  const orphanMissions = missions.filter((mission) => !mission.spaceId)
  if (orphanMissions.length > 0) {
    allSpaces.push({
      id: '__orphan__',
      code: '—',
      name: locale === 'zh' ? '未归属空间' : 'Unassigned',
      nameEn: 'Unassigned',
      brief: '',
      briefEn: '',
      projectIds: [],
      coordinator: missions[0]?.coordinator ?? {
        mode: 'rules',
        autoAccept: false,
      },
      taskCount: 0,
      activeTaskCount: 0,
      createdAt: '',
      updatedAt: '',
    } as unknown as Space)
  }

  const current = [...new Map(runs.map(turn => [turn.id, turn])).values()]
    .filter(turn => ['running', 'queued', 'waiting', 'paused', 'blocked'].includes(turn.state))
  const byMission = new Map<string, PortfolioRun[]>()
  const byProject = new Map<string, PortfolioRun[]>()
  for (const turn of current) {
    if (!byMission.has(turn.missionId)) byMission.set(turn.missionId, [])
    if (!byProject.has(turn.projectId)) byProject.set(turn.projectId, [])
    byMission.get(turn.missionId)!.push(turn)
    byProject.get(turn.projectId)!.push(turn)
  }

  const missionCodes = new Map<string, Set<string>>()
  for (const mission of missions) {
    const codes = new Set<string>()
    for (const projectId of mission.projectIds) {
      const project = projectById.get(projectId)
      if (project) codes.add(project.code.toUpperCase())
    }
    for (const turn of byMission.get(mission.id) ?? []) codes.add(turn.projectCode.toUpperCase())
    missionCodes.set(mission.id, codes)
  }

  const projectCodes = new Set<string>()
  for (const codes of missionCodes.values()) {
    codes.forEach((code) => projectCodes.add(code))
  }
  for (const space of allSpaces) {
    for (const projectId of space.projectIds) {
      const project = projectById.get(projectId)
      if (project) projectCodes.add(project.code.toUpperCase())
    }
  }

  for (const space of allSpaces) {
    const spaceMissions = missions.filter((mission) =>
      space.id === '__orphan__' ? !mission.spaceId : mission.spaceId === space.id,
    )
    const pending = approvals.filter(
      (approval) =>
        approval.state === 'pending' &&
        spaceMissions.some((mission) => mission.id === approval.missionId),
    ).length
    const activity = summarize(spaceMissions.flatMap(mission => byMission.get(mission.id) ?? []), locale,
      pending > 0 || spaceMissions.some(needsAttention))
    nodes.push({
      id: `space:${space.id}`,
      kind: 'space',
      title: locale === 'zh' ? space.name : space.nameEn || space.name,
      subtitle:
        locale === 'zh'
          ? `${spaceMissions.length} 个任务 · ${space.projectIds.length} 个仓库`
          : `${spaceMissions.length} tasks · ${space.projectIds.length} repos`,
      stateLabel: activity.label,
      tone: activityTone(activity),
      space,
      missionCount: spaceMissions.length,
      projectCount: space.projectIds.length,
      activity,
      pendingApprovals: pending,
    })
    for (const mission of spaceMissions) {
      edges.push({
        id: `contain:${space.id}:${mission.id}`,
        from: `space:${space.id}`,
        to: `mission:${mission.id}`,
        kind: 'contain',
      })
    }
  }

  for (const mission of missions) {
    const projectCodesForMission = missionCodes.get(mission.id) ?? new Set()
    const pending = approvals.filter(
      (approval) => approval.state === 'pending' && approval.missionId === mission.id,
    ).length
    const activity = summarize(byMission.get(mission.id) ?? [], locale, pending > 0 || needsAttention(mission))
    nodes.push({
      id: `mission:${mission.id}`,
      kind: 'mission',
      title: locale === 'zh' ? mission.name : mission.nameEn || mission.name,
      subtitle:
        locale === 'zh'
          ? `${projectCodesForMission.size} 个仓库 · ${missionPhase(mission, locale)}`
          : `${projectCodesForMission.size} repos · ${missionPhase(mission, locale)}`,
      stateLabel:
        pending > 0
          ? locale === 'zh'
            ? `${pending} 个审批`
            : `${pending} approvals`
          : missionPhase(mission, locale),
      tone: activityTone(activity, mission),
      mission,
      activity,
      pendingApprovals: pending,
      code: mission.code,
      meta: [...projectCodesForMission],
    })
    for (const code of projectCodesForMission) {
      edges.push({
        id: `assign:${mission.id}:${code}`,
        from: `mission:${mission.id}`,
        to: `repo:${code}`,
        kind: 'assign',
      })
    }
    const relationKeys = new Set<string>()
    for (const relation of mission.relations ?? []) {
      const from = relation.fromProjectCode.toUpperCase()
      const to = relation.toProjectCode.toUpperCase()
      if (!projectCodesForMission.has(from) || !projectCodesForMission.has(to)) continue
      const key = `${from}:${to}:${relation.type}`
      if (relationKeys.has(key)) continue
      relationKeys.add(key)
      edges.push({
        id: `relation:${mission.id}:${key}`,
        from: `repo:${from}`,
        to: `repo:${to}`,
        kind: 'relation',
      })
    }
  }

  const sortedCodes = [...projectCodes].toSorted()
  for (const code of sortedCodes) {
    const project = projects.find((item) => item.code.toUpperCase() === code)
    const activity = summarize(project ? byProject.get(project.id) ?? [] : current.filter(turn => turn.projectCode.toUpperCase() === code), locale)
    const relatedMissions = missions.filter((mission) =>
      (missionCodes.get(mission.id) ?? new Set()).has(code),
    )
    nodes.push({
      id: `repo:${code}`,
      kind: 'repo',
      title: project
        ? locale === 'zh'
          ? project.name
          : project.nameEn || project.name
        : code,
      subtitle:
        locale === 'zh'
          ? `${relatedMissions.length} 个任务`
          : `${relatedMissions.length} tasks`,
      stateLabel: activity.label,
      tone: activityTone(activity),
      code,
      project,
      activity,
      missionCount: relatedMissions.length,
      meta: relatedMissions.slice(0, 4).map((mission) => mission.code),
    })
  }

  // Keep the overview readable when a project appears in several missions:
  // assignment edges are deduped by mission+repo, relation edges by pair/type.
  const seen = new Set<string>()
  const dedupedEdges = edges.filter((edge) => {
    if (seen.has(edge.id)) return false
    seen.add(edge.id)
    return true
  })
  return { nodes, edges: dedupedEdges, missionById, activity: summarize(current, locale) }
}

export interface PortfolioGraphProps {
  spaces: Space[]
  missions: Mission[]
  projects: Project[]
  agents: CustomAgent[]
  runs: PortfolioRun[]
  approvals: Approval[]
  onClose: () => void
  onSelectMission: (missionId: string) => void
  onSelectSpace: (spaceId: string) => void
}

export function PortfolioGraph({
  spaces,
  missions,
  projects,
  agents,
  runs,
  approvals,
  onClose,
  onSelectMission,
  onSelectSpace,
}: PortfolioGraphProps) {
  const { locale, t } = useLocale()
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [listMode, setListMode] = useState(false)
  const modalRef = useRef<HTMLElement>(null)
  useFocusTrap(true, modalRef, () => selectedId ? setSelectedId(null) : onClose())
  const [filter, setFilter] = useState<'all' | 'running' | 'queued' | 'blocked'>('all')
  const [viewport, setViewport] = useState<PfViewport>({ scale: 0.55, tx: 0, ty: 0 })
  const [stageSize, setStageSize] = useState({ width: 1200, height: 800 })
  const [positions, setPositions] = useState<Record<string, Point>>({})
  const [isPanning, setIsPanning] = useState(false)
  const stageRef = useRef<HTMLDivElement>(null)
  const viewportRef = useRef<HTMLDivElement>(null)
  const positionsRef = useRef<Record<string, Point>>({})
  const viewportStateRef = useRef(viewport)
  const stageSizeRef = useRef(stageSize)
  const dragRef = useRef<{
    id: string
    pointerId: number
    startWorld: Point
    origin: Point
  } | null>(null)
  const panRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    tx: number
    ty: number
  } | null>(null)
  const didFitRef = useRef(false)

  const model = useMemo(
    () => buildModel(spaces, missions, projects, runs, approvals, locale),
    [approvals, locale, missions, projects, runs, spaces],
  )
  const nodeById = useMemo(
    () => new Map(model.nodes.map((node) => [node.id, node])),
    [model.nodes],
  )
  const nodeSignature = model.nodes.map((node) => node.id).join('|')

  const layout = useMemo(() => {
    const out: Record<string, Point> = {}
    const top = 150
    const spaceNodes = model.nodes.filter(node => node.kind === 'space')
    const missionNodes = model.nodes.filter(node => node.kind === 'mission')
    const repoNodes = model.nodes.filter(node => node.kind === 'repo')
    const rows = Math.max(1, spaceNodes.length, missionNodes.length, repoNodes.length)
    const worldHeight = rows * ROW_HEIGHT + 2 * top
    // Center the three columns independently. Spaces with overlapping task
    // ranges must never land on the same coordinate.
    for (const [column, nodes] of [spaceNodes, missionNodes, repoNodes].entries()) {
      const offset = (rows - nodes.length) * ROW_HEIGHT / 2
      nodes.forEach((node, index) => {
        out[node.id] = { x: 320 + column * 410, y: top + offset + index * ROW_HEIGHT }
      })
    }
    return { positions: out, height: worldHeight }
  }, [model.nodes, nodeSignature])

  useEffect(() => {
    setPositions(layout.positions)
    positionsRef.current = layout.positions
    didFitRef.current = false
  }, [nodeSignature])

  useEffect(() => {
    const element = stageRef.current
    if (!element) return
    const update = () => {
      const rect = element.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0) {
        setStageSize({ width: rect.width, height: rect.height })
      }
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    viewportStateRef.current = viewport
  }, [viewport])
  useEffect(() => {
    stageSizeRef.current = stageSize
  }, [stageSize])
  useEffect(() => {
    positionsRef.current = positions
  }, [positions])

  const fitView = useCallback(() => {
    const points = Object.values(positionsRef.current)
    if (points.length === 0) return
    let minX = Number.POSITIVE_INFINITY
    let minY = Number.POSITIVE_INFINITY
    let maxX = Number.NEGATIVE_INFINITY
    let maxY = Number.NEGATIVE_INFINITY
    for (const point of points) {
      minX = Math.min(minX, point.x)
      minY = Math.min(minY, point.y)
      maxX = Math.max(maxX, point.x)
      maxY = Math.max(maxY, point.y)
    }
    const pad = 154
    const width = Math.max(400, maxX - minX + pad * 2)
    const height = Math.max(400, maxY - minY + pad * 2)
    const size = stageSizeRef.current
    const scale = Math.max(
      MIN_SCALE,
      Math.min(MAX_SCALE, Math.min(size.width / width, size.height / height, 1)),
    )
    setViewport({
      scale,
      tx: (size.width - width * scale) / 2 - (minX - pad) * scale,
      ty: (size.height - height * scale) / 2 - (minY - pad) * scale,
    })
  }, [])

  useEffect(() => {
    if (didFitRef.current || Object.keys(positions).length === 0) return
    didFitRef.current = true
    requestAnimationFrame(() => fitView())
  }, [fitView, positions])

  useEffect(() => {
    const element = stageRef.current
    if (!element) return
    const handleWheel = (event: WheelEvent) => {
      event.preventDefault()
      const rect = element.getBoundingClientRect()
      const px = event.clientX - rect.left
      const py = event.clientY - rect.top
      const current = viewportStateRef.current
      const factor = Math.exp(-event.deltaY * 0.0014)
      const nextScale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, current.scale * factor))
      const ratio = nextScale / current.scale
      setViewport({
        scale: nextScale,
        tx: px - (px - current.tx) * ratio,
        ty: py - (py - current.ty) * ratio,
      })
    }
    element.addEventListener('wheel', handleWheel, { passive: false })
    return () => element.removeEventListener('wheel', handleWheel)
  }, [])

  useEffect(() => {
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === '0') {
        event.preventDefault()
        fitView()
      }
    }
    document.addEventListener('keydown', handleKey)
    return () => document.removeEventListener('keydown', handleKey)
  }, [fitView, onClose, selectedId])

  const toWorld = (clientX: number, clientY: number): Point => {
    const rect = stageRef.current?.getBoundingClientRect()
    if (!rect) return { x: 0, y: 0 }
    const current = viewportStateRef.current
    return {
      x: (clientX - rect.left - current.tx) / current.scale,
      y: (clientY - rect.top - current.ty) / current.scale,
    }
  }

  const zoomBy = (factor: number) => {
    const size = stageSizeRef.current
    setViewport((current) => {
      const nextScale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, current.scale * factor))
      const ratio = nextScale / current.scale
      const cx = size.width / 2
      const cy = size.height / 2
      return {
        scale: nextScale,
        tx: cx - (cx - current.tx) * ratio,
        ty: cy - (cy - current.ty) * ratio,
      }
    })
  }

  const handleViewportPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    const target = event.target as HTMLElement
    if (target.closest('.wr-pf-node, .wr-pf-inspector, .wr-pf-header, .wr-pf-toolbar, .wr-pf-filters')) {
      return
    }
    const current = viewportStateRef.current
    panRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      tx: current.tx,
      ty: current.ty,
    }
    event.currentTarget.setPointerCapture(event.pointerId)
    setIsPanning(true)
    setSelectedId(null)
  }

  const handleViewportPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const pan = panRef.current
    if (pan && pan.pointerId === event.pointerId) {
      setViewport((current) => ({
        ...current,
        tx: pan.tx + (event.clientX - pan.startX),
        ty: pan.ty + (event.clientY - pan.startY),
      }))
    }
    const drag = dragRef.current
    if (drag && drag.pointerId === event.pointerId) {
      const point = toWorld(event.clientX, event.clientY)
      setPositions((current) => ({
        ...current,
        [drag.id]: {
          x: Math.max(
            80,
            Math.min(WORLD_WIDTH - 80, drag.origin.x + (point.x - drag.startWorld.x)),
          ),
          y: Math.max(80, drag.origin.y + (point.y - drag.startWorld.y)),
        },
      }))
    }
  }

  const handleViewportPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (panRef.current?.pointerId === event.pointerId) {
      panRef.current = null
      setIsPanning(false)
    }
    if (dragRef.current?.pointerId === event.pointerId) dragRef.current = null
  }

  const handleNodePointerDown = (
    event: ReactPointerEvent<HTMLDivElement>,
    node: PfNode,
  ) => {
    if (event.button !== 0) return
    event.stopPropagation()
    const point = positionsRef.current[node.id]
    if (!point) return
    dragRef.current = {
      id: node.id,
      pointerId: event.pointerId,
      startWorld: toWorld(event.clientX, event.clientY),
      origin: point,
    }
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  const visibleNodes = useMemo(() => {
    if (filter === 'all') return model.nodes
    return model.nodes.filter(node => filter === 'blocked' ? node.activity.risk : node.activity[filter] > 0)
  }, [filter, model.nodes])
  const visibleIds = useMemo(() => new Set(visibleNodes.map((node) => node.id)), [visibleNodes])
  const visibleEdges = useMemo(
    () =>
      model.edges.filter((edge) => visibleIds.has(edge.from) && visibleIds.has(edge.to)),
    [model.edges, visibleIds],
  )
  const related = useMemo(() => {
    if (!selectedId) return new Set<string>()
    const out = new Set<string>([selectedId])
    for (const edge of visibleEdges) {
      if (edge.from === selectedId) out.add(edge.to)
      if (edge.to === selectedId) out.add(edge.from)
    }
    return out
  }, [selectedId, visibleEdges])

  const selectedNode = selectedId && visibleIds.has(selectedId) ? nodeById.get(selectedId) ?? null : null
  const relatedNodes = selectedId
    ? visibleNodes.filter((node) => node.id !== selectedId && related.has(node.id))
    : []
  const pendingApprovals = approvals.filter((approval) => approval.state === 'pending').length

  const mobileGroups = useMemo(() => {
    const groups = spaces.map((space) => ({
      id: space.id,
      title: locale === 'zh' ? space.name : space.nameEn || space.name,
      code: space.code,
      missions: missions.filter((mission) => mission.spaceId === space.id),
    }))
    const orphan = missions.filter((mission) => !mission.spaceId)
    if (orphan.length > 0) {
      groups.push({
        id: '__orphan__',
        title: locale === 'zh' ? '未归属空间' : 'Unassigned',
        code: '—',
        missions: orphan,
      })
    }
    return groups
  }, [locale, missions, spaces])

  const edgePath = (edge: PfEdge) => {
    const from = positions[edge.from]
    const to = positions[edge.to]
    if (!from || !to) return null
    const mx = (from.x + to.x) / 2
    const my = (from.y + to.y) / 2
    const dy = to.y - from.y
    const dx = to.x - from.x
    const length = Math.hypot(dx, dy) || 1
    const bend = Math.min(80, length * 0.1) * (edge.kind === 'relation' ? 0.5 : 1)
    const nx = -dy / length
    const ny = dx / length
    return {
      d: `M ${from.x} ${from.y} Q ${mx + nx * bend} ${my + ny * bend} ${to.x} ${to.y}`,
      kind: edge.kind,
    }
  }

  return (
    <div className="wr-pf-backdrop" onClick={onClose}>
      <section
        ref={modalRef}
        className="wr-pf-modal"
        data-list={listMode}
        aria-label={t('空间全景', 'Space map')}
        role="dialog"
        aria-modal="true"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="wr-pf-header">
          <div>
            <h2>{t('空间全景', 'Space map')}</h2>
          </div>
          <div className="pf-mode">
            <button aria-pressed={!listMode} onClick={() => setListMode(false)}>{t('关系图', 'Graph')}</button>
            <button aria-pressed={listMode} onClick={() => { setSelectedId(null); setListMode(true) }}>{t('列表', 'List')}</button>
          </div>
          <div className="wr-pf-header__stats">
            <span><Boxes size={13} />{spaces.length} {t('空间', 'spaces')}</span>
            <span><Network size={13} />{missions.length} {t('任务', 'tasks')}</span>
            <span><Activity size={13} />{model.activity.label}</span>
            <span><AlertTriangle size={13} />{pendingApprovals} {t('待审批', 'approvals')}</span>
            <button type="button" className="wr-icon-btn" onClick={onClose} aria-label={t('关闭', 'Close')}>
              <X size={16} />
            </button>
          </div>
        </header>

        <div className="wr-pf-body">
          {!model.nodes.length && <div className="pf-empty">{t('创建空间后，即可在这里查看任务和仓库之间的关系。', 'Create a space to see its tasks and repositories here.')}</div>}
          <div className="wr-pf-mobile-list">
            {mobileGroups.map((group) => (
              <section key={group.id} className="wr-pf-mobile-group">
                <header>
                  <div>
                    <span className="mono">{group.code}</span>
                    <strong>{group.title}</strong>
                  </div>
                  <span>{nodeById.get(`space:${group.id}`)?.activity.label}</span>
                </header>
                {group.missions.length === 0 ? (
                  <p>{t('这个空间还没有任务。', 'No tasks in this space yet.')}</p>
                ) : null}
                {group.missions.map((mission) => (
                  <button
                    key={mission.id}
                    type="button"
                    className={`wr-pf-mobile-mission is-${nodeById.get(`mission:${mission.id}`)?.tone}`}
                    onClick={() => onSelectMission(mission.id)}
                  >
                    <span className={`wr-dot wr-dot--${nodeById.get(`mission:${mission.id}`)?.tone}`} />
                    <span className="wr-pf-mobile-mission__copy">
                      <em className="mono">{mission.code}</em>
                      <strong>
                        {locale === 'zh' ? mission.name : mission.nameEn || mission.name}
                      </strong>
                      <small>
                        {missionPhase(mission, locale)} · <span>{nodeById.get(`mission:${mission.id}`)?.activity.label}</span>
                      </small>
                    </span>
                    <ChevronRight size={13} />
                  </button>
                ))}
                {group.id !== '__orphan__' ? (
                  <button
                    type="button"
                    className="text-button"
                    onClick={() => onSelectSpace(group.id)}
                  >
                    {t('进入空间', 'Open space')}
                  </button>
                ) : null}
              </section>
            ))}
          </div>
          <div
            className={`wr-pf-canvas ${isPanning ? 'is-panning' : ''}`}
            ref={stageRef}
            onPointerDown={handleViewportPointerDown}
            onPointerMove={handleViewportPointerMove}
            onPointerUp={handleViewportPointerUp}
            onPointerCancel={handleViewportPointerUp}
            onClick={(event) => {
              if ((event.target as HTMLElement).closest('.wr-pf-node, .wr-pf-canvas')) return
            }}
          >
            <div
              className="wr-pf-world"
              ref={viewportRef}
              style={{
                transform: `translate(${viewport.tx}px, ${viewport.ty}px) scale(${viewport.scale})`,
                height: layout.height,
              }}
            >
              <svg
                className="wr-pf-svg"
                viewBox={`0 0 ${WORLD_WIDTH} ${layout.height}`}
                aria-hidden="true"
              >
                {visibleEdges.map((edge) => {
                  const path = edgePath(edge)
                  if (!path) return null
                  return (
                    <path
                      key={edge.id}
                      d={path.d}
                      className={`wr-pf-edge is-${path.kind} ${
                        selectedId && related.has(edge.from) && related.has(edge.to)
                          ? 'is-hot'
                          : selectedId
                            ? 'is-dim'
                            : ''
                      }`}
                    />
                  )
                })}
              </svg>
              {visibleNodes.map((node) => {
                const point = positions[node.id]
                if (!point) return null
                const selected = node.id === selectedId
                const dim = selectedId !== null && !related.has(node.id)
                return (
                  <div
                    key={node.id}
                    className={`wr-pf-node wr-pf-node--${node.kind} is-${node.tone} ${
                      selected ? 'is-selected' : ''
                    } ${dim ? 'is-dim' : ''}`}
                    style={{ left: point.x, top: point.y }}
                    role="button"
                    tabIndex={0}
                    onPointerDown={(event) => handleNodePointerDown(event, node)}
                    onClick={(event) => {
                      event.stopPropagation()
                      setSelectedId(node.id)
                    }}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault()
                        setSelectedId(node.id)
                      }
                    }}
                  >
                    {renderPortfolioNode(node, agents)}
                  </div>
                )
              })}
            </div>

            {model.nodes.length > 0 && visibleNodes.length === 0 && <div className="pf-empty">{t('没有符合条件的节点', 'No matching nodes')}</div>}
            <div className="wr-pf-toolbar">
              <button type="button" onClick={() => zoomBy(1.18)} title={t('放大', 'Zoom in')}>
                <ZoomIn size={14} />
              </button>
              <button type="button" onClick={() => zoomBy(1 / 1.18)} title={t('缩小', 'Zoom out')}>
                <ZoomOut size={14} />
              </button>
              <button type="button" onClick={fitView} title={t('适应', 'Fit')}>
                <Maximize2 size={14} />
              </button>
              <button
                type="button"
                onClick={() => {
                  setPositions(layout.positions)
                  didFitRef.current = false
                  requestAnimationFrame(() => fitView())
                }}
                title={t('重置布局', 'Reset layout')}
              >
                <RotateCcw size={14} />
              </button>
            </div>

            <div className="wr-pf-filters">
              {(
                [
                  ['all', t('全部', 'All')],
                  ['running', t('运行', 'Running')],
                  ['queued', t('排队', 'Queued')],
                  ['blocked', t('风险', 'At risk')],
                ] as const
              ).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  className={filter === value ? 'is-active' : ''}
                  aria-pressed={filter === value}
                  onClick={() => { setFilter(value); setSelectedId(null) }}
                >
                  {label}
                </button>
              ))}
            </div>

            {selectedNode ? (
              <aside className="wr-pf-inspector">
                <header>
                  <div>
                    <span className="mono-label">
                      {selectedNode.kind === 'space'
                        ? t('协作空间', 'Space')
                        : selectedNode.kind === 'mission'
                          ? t('任务', 'Task')
                          : t('仓库', 'Repository')}
                      {selectedNode.code ? ` · ${selectedNode.code}` : ''}
                    </span>
                    <h3>{selectedNode.title}</h3>
                  </div>
                  <button
                    type="button"
                    className="wr-icon-btn wr-icon-btn--sm"
                    onClick={() => setSelectedId(null)}
                    aria-label={t('关闭', 'Close')}
                  >
                    <X size={14} />
                  </button>
                </header>
                <div className="wr-pf-inspector__body">
                  <div className="wr-pf-inspector__status">
                    <span className={`wr-dot wr-dot--${selectedNode.tone}`} />
                    <span>{selectedNode.activity.label}</span>
                  </div>
                  <p>{selectedNode.subtitle}</p>
                  {selectedNode.kind === 'mission' && selectedNode.mission ? (
                    <>
                      <div className="wr-pf-facts">
                        <span>{t('阶段', 'Phase')}</span>
                        <strong>{missionPhase(selectedNode.mission, locale)}</strong>
                        <span>{t('阻塞项', 'Blocked')}</span>
                        <strong>{selectedNode.mission.blockedItems}</strong>
                        <span>{t('待审批', 'Approvals')}</span>
                        <strong>{selectedNode.pendingApprovals ?? 0}</strong>
                      </div>
                      <button
                        type="button"
                        className="button button--primary button--sm"
                        onClick={() => onSelectMission(selectedNode.mission!.id)}
                      >
                        <ChevronRight size={13} />
                        {t('查看任务概览', 'Open task overview')}
                      </button>
                    </>
                  ) : null}
                  {selectedNode.kind === 'space' && selectedNode.space ? (
                    <>
                      <div className="wr-pf-facts">
                        <span>{t('任务', 'Tasks')}</span>
                        <strong>{selectedNode.missionCount ?? 0}</strong>
                        <span>{t('仓库', 'Repos')}</span>
                        <strong>{selectedNode.projectCount ?? 0}</strong>
                        <span>{t('待审批', 'Approvals')}</span>
                        <strong>{selectedNode.pendingApprovals ?? 0}</strong>
                      </div>
                      {selectedNode.space.id !== '__orphan__' ? (
                        <button
                          type="button"
                          className="button button--primary button--sm"
                          onClick={() => onSelectSpace(selectedNode.space!.id)}
                        >
                          <FolderGit2 size={13} />
                          {t('进入协作空间', 'Open space')}
                        </button>
                      ) : null}
                    </>
                  ) : null}
                  {selectedNode.kind === 'repo' && selectedNode.project ? (
                    <>
                      <div className="wr-pf-facts">
                        <span>{t('允许的引擎', 'Allowed engines')}</span>
                        <strong className="mono">
                          {selectedNode.project.allowedHarnesses.join(' · ')}
                        </strong>
                        <span>{t('任务数', 'Tasks')}</span>
                        <strong>{selectedNode.missionCount ?? 0}</strong>
                      </div>
                    </>
                  ) : null}

                  {selectedNode.activity.turns.length > 0 && <section className="pf-current-turns">
                    <h4>{t('当前回合', 'Current turns')}</h4>
                    {selectedNode.activity.turns.map(turn => {
                      const owner = model.missionById.get(turn.missionId)
                      return <button type="button" key={turn.id} disabled={!owner} onClick={() => onSelectMission(turn.missionId)}>
                        <strong>{turn.projectCode} · {plainState(turn.state, locale)}</strong>
                        <span>{owner ? t(owner.name, owner.nameEn || owner.name) : turn.missionId}</span>
                        <span>{runIdentity(turn, agents)}</span>
                        <code>{turn.id}{turn.attempt !== undefined && ` #${turn.attempt}`}</code>
                      </button>
                    })}
                  </section>}

                  {relatedNodes.length ? (
                    <div className="wr-pf-related">
                      <span className="mono-label">{t('关联节点', 'Connected')}</span>
                      {relatedNodes.slice(0, 10).map((node) => (
                        <button
                          key={node.id}
                          type="button"
                          onClick={() => setSelectedId(node.id)}
                        >
                          <span className={`wr-dot wr-dot--${node.tone}`} />
                          <span>{node.title}</span>
                          <em>{node.kind === 'repo' ? t('仓库', 'Repo') : node.kind === 'space' ? t('空间', 'Space') : t('任务', 'Task')}</em>
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>
              </aside>
            ) : null}

            <div className="wr-pf-hint">
              <MousePointer2 size={12} />
              {t('拖动节点或画布 · 滚轮缩放 · 选择节点查看详情', 'Drag to move · Scroll to zoom · Select for details')}
            </div>
          </div>
        </div>
      </section>
    </div>
  )
}

function renderPortfolioNode(
  node: PfNode,
  agents: CustomAgent[],
) {
  if (node.kind === 'space') {
    return (
      <>
        <div className="wr-pf-space__head">
          <span className="wr-pf-space__icon"><Layers size={14} /></span>
          <span className="mono">{node.space?.code}</span>
        </div>
        <strong>{node.title}</strong>
        <span className="wr-pf-node__sub">{node.subtitle}</span>
        <div className="wr-pf-space__foot">
          <span>{node.activity.label}</span>
        </div>
      </>
    )
  }
  if (node.kind === 'mission') {
    return (
      <>
        <div className="wr-pf-mission__head">
          <span className="mono">{node.code}</span>
          <span className={`pill ${node.tone === 'warn' ? 'pill--warn' : node.tone === 'done' ? 'pill--ok' : 'pill--cyan'}`}>
            {node.stateLabel}
          </span>
        </div>
        <strong>{node.title}</strong>
        <span className="wr-pf-node__sub">{node.subtitle}</span>
        <div className="wr-pf-mission__foot">
          <span>{node.activity.label}</span>
          {node.pendingApprovals ? (
            <span className="is-warn"><AlertTriangle size={10} /> {node.pendingApprovals}</span>
          ) : null}
        </div>
      </>
    )
  }
  const onlyTurn = node.activity.turns.length === 1 ? node.activity.turns[0] : undefined
  return (
    <>
      <div className="wr-pf-repo__head">
        <span className="wr-pf-repo__avatar">
          <FolderGit2 size={14} />
        </span>
        <span className="mono">{node.code}</span>
      </div>
      <strong>{node.title}</strong>
      <span className="wr-pf-node__sub">{onlyTurn ? runIdentity(onlyTurn, agents) : node.subtitle}</span>
      <div className="wr-pf-repo__foot">
        <span><CircleDot size={10} />{node.activity.label}</span>
      </div>
    </>
  )
}
