// Pure model layer for the Nexus star map: domain types, layout math and the
// snapshot -> nodes/edges projection. No React, no DOM, no i18n hooks.
import type { Approval, CollaborationSnapshot, CustomAgent, Mission, MissionDecision, MissionEdge, MissionInterface, MissionMemoryEntry, MissionMessage, MissionRelation, MissionStep, MissionThread, MissionVerification, Project, RelationType, RepoAnalysis, Run } from '../../types'
import { plainDecisionCategory, plainInterfaceState, plainMessageType, plainState, runSummary } from './plainLanguage'
import type { MergeCar, MergeCarStatus } from './mergeTrain'
import { pickLatestRun } from './orbitLayout'
import { pendingDecisions } from '../../state/workspace'

export type NexusTone = 'live' | 'warn' | 'danger' | 'done' | 'idle'

export type NexusKind =
  | 'core'
  | 'repo'
  | 'step'
  | 'interface'
  | 'decision'
  | 'analysis'
  | 'verification'
  | 'tests'
  | 'evidence'
  | 'memory'

export type NexusEdgeKind =
  | 'dispatch'
  | 'relation'
  | 'schedule'
  | 'contract'
  | 'step'
  | 'depends'
  | 'recon'
  | 'verify'
  | 'tests'
  | 'evidence'
  | 'decision'
  | 'memory'
  | 'flow'

export interface EvidenceSummary {
  files: number
  insertions: number
  deletions: number
  testsPassed: number
  testsFailed: number
  artifacts: Array<{ id: string; name: string; kind: string; size: string }>
  diffFiles: Array<{
    path: string
    additions: number
    deletions: number
    status: string
  }>
  latestRun?: Run
}

export interface TestCaseSummary {
  id: string
  suite: string
  name: string
  status: 'passed' | 'failed' | 'skipped'
  durationMs: number
  errorTrace?: string
  runs: number
  passes: number
  failures: number
  flaky: boolean
}

export interface NexusNode {
  id: string
  kind: NexusKind
  title: string
  subtitle: string
  stateLabel: string
  tone: NexusTone
  code?: string
  projectCode?: string
  engine?: string
  progress?: number
  activity?: string
  badges?: string[]
  project?: Project
  thread?: MissionThread
  run?: Run
  step?: MissionStep
  iface?: MissionInterface
  decision?: MissionDecision
  approval?: Approval
  escalation?: MissionMessage
  analysis?: RepoAnalysis
  verification?: MissionVerification
  evidence?: EvidenceSummary
  tests?: TestCaseSummary[]
  memory?: MissionMemoryEntry
}

export interface NexusEdge {
  id: string
  from: string
  to: string
  kind: NexusEdgeKind
  label?: string
  tone: NexusTone
  detail?: string
  relation?: MissionRelation
  schedule?: MissionEdge
  message?: MissionMessage
}

export interface NexusModel {
  nodes: NexusNode[]
  edges: NexusEdge[]
}

export interface NexusLayers {
  structure: boolean
  execution: boolean
  contracts: boolean
  risks: boolean
  recon: boolean
  verify: boolean
  tests: boolean
  evidence: boolean
  memory: boolean
  flow: boolean
}

export interface Point {
  x: number
  y: number
}

export interface Viewport {
  scale: number
  tx: number
  ty: number
}

export interface LinkPrompt {
  fromId: string
  toId: string
}

export const WORLD = { width: 2400, height: 1440 }

export const MIN_SCALE = 0.28

export const MAX_SCALE = 2.4

export const DEFAULT_LAYERS: NexusLayers = {
  structure: true,
  execution: true,
  contracts: true,
  risks: true,
  recon: false,
  verify: false,
  tests: false,
  evidence: false,
  memory: true,
  flow: false,
}

export const KIND_ORDER: Record<NexusKind, number> = {
  core: 0,
  repo: 1,
  interface: 2,
  decision: 3,
  step: 4,
  analysis: 5,
  verification: 6,
  tests: 7,
  evidence: 8,
  memory: 9,
}

export const RELATION_LABEL: Record<RelationType, [string, string]> = {
  hierarchy: ['层级包含', 'Hierarchy'],
  authority: ['指挥关系', 'Authority'],
  dependency: ['实现依赖', 'Dependency'],
  interface: ['接口契约', 'Interface'],
}

export const STATUS_TONE: Record<string, NexusTone> = {
  running: 'live',
  queued: 'live',
  active: 'live',
  proposed: 'warn',
  pending: 'idle',
  ready: 'warn',
  review: 'warn',
  waiting: 'warn',
  waiting_reply: 'warn',
  waiting_dependency: 'warn',
  blocked: 'warn',
  escalated: 'warn',
  conflict: 'danger',
  failed: 'danger',
  passed: 'done',
  done: 'done',
  completed: 'done',
  aligned: 'done',
  frozen: 'done',
  accepted: 'done',
  canceled: 'idle',
  idle: 'idle',
  skipped: 'idle',
}

export function toneFor(state: string | undefined): NexusTone {
  if (!state) return 'idle'
  return STATUS_TONE[state] ?? 'idle'
}

export function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, value))
}

export function hash(value: string): number {
  let out = 0
  for (let i = 0; i < value.length; i += 1) {
    out = (out * 31 + value.charCodeAt(i)) >>> 0
  }
  return out
}

export function readPositions(key: string): Record<string, Point> {
  try {
    const raw = window.localStorage.getItem(key)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as Record<string, unknown>
    const out: Record<string, Point> = {}
    for (const [id, value] of Object.entries(parsed)) {
      if (!value || typeof value !== 'object') continue
      const point = value as { x?: unknown; y?: unknown }
      if (typeof point.x === 'number' && typeof point.y === 'number') {
        if (Number.isFinite(point.x) && Number.isFinite(point.y)) {
          out[id] = { x: point.x, y: point.y }
        }
      }
    }
    return out
  } catch {
    return {}
  }
}

export function writePositions(key: string, positions: Record<string, Point>) {
  try {
    window.localStorage.setItem(key, JSON.stringify(positions))
  } catch {
    // Local persistence is best-effort.
  }
}

export function buildLayout(nodes: NexusNode[]): Record<string, Point> {
  const out: Record<string, Point> = {}
  const core = { x: WORLD.width / 2, y: WORLD.height / 2 - 20 }
  out.core = core

  const repos = nodes.filter((node) => node.kind === 'repo')
  const repoAngles = new Map<string, number>()
  // Keep the default map legible without zooming out for hidden evidence.
  const compact = repos.length <= 4
  const anchors = [
    [], [[310, 0]], [[-320, 0], [320, 0]],
    [[0, -205], [342, 56], [-342, 56]],
    [[-320, -120], [320, -120], [320, 120], [-320, 120]],
  ]
  repos.forEach((repo, index) => {
    const angle = -Math.PI / 2 + (index / repos.length) * Math.PI * 2
    const [dx, dy] = compact ? anchors[repos.length][index] : [Math.cos(angle) * 500, Math.sin(angle) * 335]
    repoAngles.set(repo.id, Math.atan2(dy, dx))
    out[repo.id] = { x: core.x + dx, y: core.y + dy }
  })

  const satellites = new Map<string, NexusNode[]>()
  for (const node of nodes) {
    if (!['step', 'analysis', 'verification', 'evidence', 'tests'].includes(node.kind)) continue
    const repoId = node.projectCode ? `repo:${node.projectCode}` : ''
    if (!repoId) continue
    const list = satellites.get(repoId) ?? []
    list.push(node)
    satellites.set(repoId, list)
  }

  for (const [repoId, list] of satellites) {
    const base = out[repoId]
    if (!base) continue
    const angle0 = repoAngles.get(repoId) ?? 0
    list.sort((left, right) => {
      const order = KIND_ORDER[left.kind] - KIND_ORDER[right.kind]
      if (order !== 0) return order
      return left.id.localeCompare(right.id)
    })
    list.forEach((node, index) => {
      if (compact) {
        // Stack each project's supporting documents near its own card. A top
        // project gets a lateral lane instead, so steps do not extend the map.
        const top = repos.length === 3 && base.x === core.x
        const sign = base.y < core.y ? -1 : 1
        out[node.id] = top
          ? { x: base.x + (index % 2 ? -226 : 226), y: base.y - Math.floor(index / 2) * 78 }
          : { x: base.x, y: base.y + sign * (130 + index * 78) }
        return
      }
      const total = list.length
      const spread = Math.min(2.65, 0.5 + total * 0.26)
      const offset = total === 1 ? 0 : (index / (total - 1) - 0.5) * spread
      const ring = Math.floor(index / 8)
      const radius = 158 + ring * 88 + (index % 2) * 42
      const angle = angle0 + offset
      const x = base.x + Math.cos(angle) * radius
      const y = base.y + Math.sin(angle) * radius * 0.9
      out[node.id] = {
        x: clamp(x, 130, WORLD.width - 130),
        y: clamp(y, 130, WORLD.height - 130),
      }
    })
  }

  const interfaces = nodes.filter((node) => node.kind === 'interface')
  const pairCount = new Map<string, number>()
  for (const node of interfaces) {
    const from = node.iface ? `repo:${node.iface.fromProjectCode.toUpperCase()}` : ''
    const to = node.iface ? `repo:${node.iface.toProjectCode.toUpperCase()}` : ''
    const a = out[from]
    const b = out[to]
    if (!a || !b) {
      const fallbackAngle = -Math.PI / 4 + hash(node.id) * 0.0001
      out[node.id] = {
        x: core.x + Math.cos(fallbackAngle) * 250,
        y: core.y + Math.sin(fallbackAngle) * 220,
      }
      continue
    }
    const key = from < to ? `${from}|${to}` : `${to}|${from}`
    const count = pairCount.get(key) ?? 0
    pairCount.set(key, count + 1)
    const dx = b.x - a.x
    const dy = b.y - a.y
    const length = Math.hypot(dx, dy) || 1
    const nx = -dy / length
    const ny = dx / length
    const side = hash(node.id) % 2 === 0 ? 1 : -1
    const offset = side * (54 + count * 26)
    out[node.id] = {
      x: (a.x + b.x) / 2 + nx * offset,
      y: (a.y + b.y) / 2 + ny * offset,
    }
  }

  const decisions = nodes.filter((node) => node.kind === 'decision')
  decisions.forEach((node, index) => {
    const code = node.projectCode?.toUpperCase()
    const angle = code && repoAngles.has(`repo:${code}`)
      ? repoAngles.get(`repo:${code}`)!
      : -Math.PI / 2 + (index / Math.max(1, decisions.length)) * Math.PI * 2
    const radius = 238 + (index % 3) * 46
    out[node.id] = {
      x: core.x + Math.cos(angle) * radius,
      y: core.y + Math.sin(angle) * radius * 0.9,
    }
  })

  const orphans = nodes.filter((node) => !out[node.id])
  orphans.forEach((node, index) => {
    const angle = -Math.PI / 2 + (index / Math.max(1, orphans.length)) * Math.PI * 2
    const radius = 176 + (index % 3) * 42
    out[node.id] = {
      x: core.x + Math.cos(angle) * radius,
      y: core.y + Math.sin(angle) * radius * 0.9,
    }
  })

  return separateCards(nodes, out)
}

// Reserve footprints in display order. Prefer the anchor, then the closest
// free slot on a compact grid. This also handles several contracts per pair.
function separateCards(nodes: NexusNode[], layout: Record<string, Point>) {
  const occupied: Array<Point & { w: number; h: number }> = []
  const ordered = nodes.toSorted((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind])
  for (const node of ordered) {
    const anchor = layout[node.id]
    const w = node.kind === 'core' ? 112 : 102
    const h = node.kind === 'core' ? 112 : node.kind === 'repo' ? 72 : 32
    const x = clamp(anchor.x, w + 14, WORLD.width - w - 14)
    const y = clamp(anchor.y, h + 14, WORLD.height - h - 14)
    const free = (cx: number, cy: number) => !occupied.some(card =>
      Math.abs(cx - card.x) < w + card.w + 12 && Math.abs(cy - card.y) < h + card.h + 10)
    let point = { x, y }
    if (!free(x, y)) {
      let best = Infinity
      for (let cy = 52; cy < WORLD.height - h; cy += 76) {
        if (cy < h || (y - cy) ** 2 > best) continue
        for (let cx = 120; cx < WORLD.width - w; cx += 110) {
          const distance = (cx - x) ** 2 + (cy - y) ** 2
          if (distance >= best || !free(cx, cy)) continue
          point = { x: cx, y: cy }
          best = distance
        }
      }
    }
    layout[node.id] = point
    occupied.push({ ...point, w, h })
  }
  return layout
}

export function nodeKindLabel(kind: NexusKind, locale: 'zh' | 'en'): string {
  const labels: Record<NexusKind, [string, string]> = {
    core: ['协调中枢', 'Coordinator'],
    repo: ['仓库智能体', 'Repository agent'],
    step: ['执行步骤', 'Step'],
    interface: ['接口契约', 'Contract'],
    decision: ['待裁决', 'Decision'],
    analysis: ['侦察报告', 'Recon report'],
    verification: ['验证证据', 'Verification'],
    tests: ['测试矩阵', 'Test matrix'],
    evidence: ['交付证据', 'Evidence'],
    memory: ['任务记忆', 'Mission memory'],
  }
  return locale === 'zh' ? labels[kind][0] : labels[kind][1]
}

export function edgeKindLabel(kind: NexusEdgeKind, locale: 'zh' | 'en'): string {
  const labels: Record<NexusEdgeKind, [string, string]> = {
    dispatch: ['协调派发', 'Dispatch'],
    relation: ['仓库关系', 'Relation'],
    schedule: ['排程门禁', 'Schedule gate'],
    contract: ['接口契约', 'Interface'],
    step: ['步骤归属', 'Step owner'],
    depends: ['步骤依赖', 'Step dependency'],
    recon: ['侦察发现', 'Recon'],
    verify: ['验证结果', 'Verification'],
    tests: ['测试归属', 'Test matrix'],
    evidence: ['交付证据', 'Evidence'],
    decision: ['需要裁决', 'Decision'],
    memory: ['共享记忆', 'Memory'],
    flow: ['协作消息', 'Message'],
  }
  return locale === 'zh' ? labels[kind][0] : labels[kind][1]
}

export function mergeStatusLabel(status: MergeCarStatus, locale: 'zh' | 'en'): string {
  const labels: Record<MergeCarStatus, [string, string]> = {
    ready: ['可合并', 'Ready'],
    review: ['待验收', 'In review'],
    running: ['执行中', 'Running'],
    blocked: ['受阻', 'Blocked'],
    idle: ['未开始', 'Idle'],
  }
  return locale === 'zh' ? labels[status][0] : labels[status][1]
}

export function mergeBlockerLabel(blocker: MergeCar['blockers'][number], locale: 'zh' | 'en'): string {
  const zh = locale === 'zh'
  if (blocker.type === 'dependency') {
    return zh ? `等待 ${blocker.label} 验收` : `Waiting for ${blocker.label}`
  }
  if (blocker.type === 'contract') {
    return zh ? `契约门禁：${blocker.label}` : `Contract gate: ${blocker.label}`
  }
  if (blocker.type === 'failed') {
    return zh ? `执行失败：${blocker.label}` : `Run failed: ${blocker.label}`
  }
  if (blocker.type === 'review') return zh ? '等待验收' : 'Awaiting review'
  if (blocker.type === 'running') return zh ? '仍在执行' : 'Still running'
  return zh ? '未开始' : 'Not started'
}

export function buildModel(
  mission: Mission,
  snapshot: CollaborationSnapshot,
  projects: Project[],
  agents: CustomAgent[],
  runs: Run[],
  pendingApprovals: Approval[],
  locale: 'zh' | 'en',
): NexusModel {
  const nodes: NexusNode[] = []
  const edges: NexusEdge[] = []
  const threadByCode = new Map(
    snapshot.threads.map((thread) => [thread.projectCode.toUpperCase(), thread]),
  )
  const projectById = new Map(projects.map((project) => [project.id, project]))
  const projectByCode = new Map(
    projects.map((project) => [project.code.toUpperCase(), project]),
  )
  const allCodes = new Set<string>()
  for (const projectId of mission.projectIds) {
    const project = projectById.get(projectId)
    if (project) allCodes.add(project.code.toUpperCase())
  }
  for (const thread of snapshot.threads) allCodes.add(thread.projectCode.toUpperCase())
  for (const report of snapshot.mission.analysis?.reports ?? []) {
    allCodes.add(report.projectCode.toUpperCase())
  }

  const missionRuns = runs.filter((run) => run.missionId === mission.id)
  const reportByCode = new Map(
    (snapshot.mission.analysis?.reports ?? []).map((report) => [
      report.projectCode.toUpperCase(),
      report,
    ]),
  )
  const approvalsByCode = new Map<string, Approval[]>()
  for (const approval of pendingApprovals) {
    if (approval.missionId && approval.missionId !== mission.id) continue
    const code = approval.projectCode.toUpperCase()
    approvalsByCode.set(code, [...(approvalsByCode.get(code) ?? []), approval])
  }
  const escalationsByCode = new Map<string, MissionMessage[]>()
  for (const escalation of snapshot.escalations) {
    if (escalation.state !== 'pending') continue
    const code = escalation.threadId
      ? snapshot.threads.find((thread) => thread.id === escalation.threadId)?.projectCode
      : undefined
    if (!code) continue
    const key = code.toUpperCase()
    escalationsByCode.set(key, [...(escalationsByCode.get(key) ?? []), escalation])
  }

  nodes.push({
    id: 'core',
    kind: 'core',
    title: locale === 'zh' ? mission.name : mission.nameEn || mission.name,
    subtitle: plainState(snapshot.mission.phase, locale),
    stateLabel: plainState(snapshot.mission.phase, locale),
    tone:
      snapshot.mission.phase === 'completed'
        ? 'done'
        : snapshot.mission.phase === 'reworking'
          ? 'warn'
          : 'live',
    badges: [mission.code],
  })

  const sortedCodes = [...allCodes].toSorted()
  for (const code of sortedCodes) {
    const project = projectByCode.get(code)
    const thread = threadByCode.get(code)
    const repoRuns = missionRuns
      .filter((run) => run.projectCode.toUpperCase() === code)
      .toSorted((left, right) => left.startedAt.localeCompare(right.startedAt))
    const run = pickLatestRun(repoRuns, snapshot.mission.phase === 'completed')
    const agent = agents.find(
      (candidate) =>
        candidate.id === (run?.agentId ?? thread?.agentId ?? project?.agentId),
    )
    const state = run?.state ?? thread?.state ?? 'idle'
    const repoSteps = snapshot.steps.filter(
      (step) => step.projectCode.toUpperCase() === code,
    )
    const doneSteps = repoSteps.filter((step) => step.state === 'done').length
    const alertCount =
      (approvalsByCode.get(code)?.length ?? 0) + (escalationsByCode.get(code)?.length ?? 0)
    const activity =
      (run && runSummary(run, locale)) ||
      thread?.currentGoal ||
      thread?.initialTask ||
      (locale === 'zh' ? '等待协调中枢安排工作' : 'Waiting for the coordinator')
    const diffs =
      (run?.evidence.insertions ?? 0) > 0 || (run?.evidence.deletions ?? 0) > 0
        ? `+${run?.evidence.insertions ?? 0}/-${run?.evidence.deletions ?? 0}`
        : repoSteps.length > 0
          ? `${doneSteps}/${repoSteps.length}`
          : ''
    nodes.push({
      id: `repo:${code}`,
      kind: 'repo',
      title: project
        ? locale === 'zh'
          ? project.name
          : project.nameEn || project.name
        : code,
      subtitle: activity,
      stateLabel: alertCount > 0
        ? locale === 'zh'
          ? `${alertCount} 件事等你`
          : `${alertCount} waiting`
        : plainState(state, locale),
      tone: alertCount > 0 ? 'warn' : toneFor(state),
      code,
      projectCode: code,
      engine: run?.harness ?? thread?.harness ?? project?.allowedHarnesses[0] ?? 'AI',
      progress:
        repoSteps.length > 0 ? Math.round((doneSteps / repoSteps.length) * 100) : undefined,
      activity,
      badges: [agent?.name ?? '', diffs].filter(Boolean),
      project,
      thread,
      run,
      analysis: reportByCode.get(code),
    })
  }

  for (const step of snapshot.steps) {
    const code = step.projectCode.toUpperCase()
    if (!allCodes.has(code)) continue
    nodes.push({
      id: `step:${step.id}`,
      kind: 'step',
      title: step.title,
      subtitle:
        step.description ||
        (step.acceptance.length > 0
          ? `${step.acceptance.length} ${locale === 'zh' ? '项验收' : 'checks'}`
          : ''),
      stateLabel:
        step.state === 'review' && step.acceptanceState === 'accepted'
          ? locale === 'zh'
            ? '已验收'
            : 'Accepted'
          : plainState(step.state, locale),
      tone: toneFor(step.state),
      code,
      projectCode: code,
      progress: step.progress,
      step,
      badges: step.acceptanceState === 'rework' ? [locale === 'zh' ? '返工' : 'Rework'] : [],
    })
    edges.push({
      id: `step-owner:${step.id}`,
      from: `repo:${code}`,
      to: `step:${step.id}`,
      kind: 'step',
      tone: 'idle',
    })
    for (const dependency of step.dependsOn) {
      if (!snapshot.steps.some((candidate) => candidate.id === dependency)) continue
      edges.push({
        id: `step-dep:${dependency}:${step.id}`,
        from: `step:${dependency}`,
        to: `step:${step.id}`,
        kind: 'depends',
        tone: 'idle',
        label: locale === 'zh' ? '依赖' : 'depends',
      })
    }
  }

  for (const iface of snapshot.interfaces) {
    const from = iface.fromProjectCode.toUpperCase()
    const to = iface.toProjectCode.toUpperCase()
    nodes.push({
      id: `iface:${iface.id}`,
      kind: 'interface',
      title: iface.topic,
      subtitle: `${from} ↔ ${to}${iface.contractRef ? ` · ${iface.contractRef}` : ''}`,
      stateLabel: plainInterfaceState(iface.state, locale),
      tone: toneFor(iface.state),
      code: `${from}/${to}`,
      projectCode: from,
      iface,
      badges: [`v${iface.version}`],
    })
    if (allCodes.has(from)) {
      edges.push({
        id: `iface-from:${iface.id}`,
        from: `repo:${from}`,
        to: `iface:${iface.id}`,
        kind: 'contract',
        tone: toneFor(iface.state),
      })
    }
    if (allCodes.has(to)) {
      edges.push({
        id: `iface-to:${iface.id}`,
        from: `iface:${iface.id}`,
        to: `repo:${to}`,
        kind: 'contract',
        tone: toneFor(iface.state),
      })
    }
  }

  for (const relation of snapshot.relations) {
    const from = relation.fromProjectCode.toUpperCase()
    const to = relation.toProjectCode.toUpperCase()
    if (!allCodes.has(from) || !allCodes.has(to)) continue
    edges.push({
      id: `rel:${relation.id}`,
      from: `repo:${from}`,
      to: `repo:${to}`,
      kind: 'relation',
      tone:
        relation.state === 'conflict'
          ? 'danger'
          : relation.state === 'confirmed'
            ? 'done'
            : 'warn',
      label: locale === 'zh' ? RELATION_LABEL[relation.type][0] : RELATION_LABEL[relation.type][1],
      detail: relation.topic || relation.detail,
      relation,
    })
  }

  for (const edge of snapshot.edges) {
    const from = edge.fromProjectCode.toUpperCase()
    const to = edge.toProjectCode.toUpperCase()
    if (!allCodes.has(from) || !allCodes.has(to)) continue
    edges.push({
      id: `edge:${edge.id}`,
      from: `repo:${from}`,
      to: `repo:${to}`,
      kind: 'schedule',
      tone: edge.state === 'completed' ? 'done' : edge.state === 'blocked' ? 'warn' : 'live',
      label: edge.gate === 'interface'
        ? locale === 'zh' ? '接口门禁' : 'Interface gate'
        : locale === 'zh' ? '上游门禁' : 'Upstream gate',
      schedule: edge,
    })
  }

  for (const code of sortedCodes) {
    edges.push({
      id: `dispatch:${code}`,
      from: 'core',
      to: `repo:${code}`,
      kind: 'dispatch',
      tone: 'idle',
    })

    const report = reportByCode.get(code)
    if (report) {
      nodes.push({
        id: `analysis:${code}`,
        kind: 'analysis',
        title:
          locale === 'zh'
            ? `${code} 侦察报告`
            : `${code} recon`,
        subtitle: report.summary || report.scope.join(', '),
        stateLabel:
          report.involved === false
            ? locale === 'zh'
              ? '判定不参与'
              : 'Not involved'
            : report.confidence
              ? `${report.confidence} ${locale === 'zh' ? '置信' : 'confidence'}`
              : report.state,
        tone:
          report.state === 'failed'
            ? 'danger'
            : report.involved === false
              ? 'idle'
              : report.state === 'reported'
                ? 'done'
                : 'warn',
        code,
        projectCode: code,
        analysis: report,
        badges: report.risks.length
          ? [`${report.risks.length} ${locale === 'zh' ? '风险' : 'risks'}`]
          : [],
      })
      edges.push({
        id: `analysis:${code}`,
        from: `repo:${code}`,
        to: `analysis:${code}`,
        kind: 'recon',
        tone: report.state === 'failed' ? 'danger' : 'idle',
      })
    }

    const current = new Set(snapshot.steps.filter(step => step.projectCode.toUpperCase() === code).map(step => step.runId))
    const repoRuns = missionRuns.filter(run => run.projectCode.toUpperCase() === code && (!current.size || current.has(run.id)))
    if (repoRuns.length > 0) {
      const evidence = repoRuns.reduce<EvidenceSummary>(
        (summary, run) => ({
          files: summary.files + run.evidence.filesTouched,
          insertions: summary.insertions + run.evidence.insertions,
          deletions: summary.deletions + run.evidence.deletions,
          testsPassed: summary.testsPassed + run.evidence.testsPassed,
          testsFailed: summary.testsFailed + run.evidence.testsFailed,
          artifacts: [
            ...summary.artifacts,
            ...run.evidence.artifacts.map((artifact) => ({
              id: artifact.id,
              name: artifact.name,
              kind: artifact.kind,
              size: artifact.size,
            })),
          ],
          diffFiles: [
            ...summary.diffFiles.filter(
              (existing) =>
                !run.evidence.diffFiles.some((file) => file.path === existing.path),
            ),
            ...run.evidence.diffFiles.map((file) => ({
              path: file.path,
              additions: file.additions,
              deletions: file.deletions,
              status: file.status,
            })),
          ],
          latestRun: run,
        }),
        {
          files: 0,
          insertions: 0,
          deletions: 0,
          testsPassed: 0,
          testsFailed: 0,
          artifacts: [],
          diffFiles: [],
          latestRun: undefined,
        },
      )
      const repoNode = nodes.find((candidate) => candidate.id === `repo:${code}`)
      if (repoNode) repoNode.evidence = evidence
      if (
        evidence.files > 0 ||
        evidence.testsPassed > 0 ||
        evidence.testsFailed > 0 ||
        evidence.artifacts.length > 0
      ) {
        nodes.push({
          id: `evidence:${code}`,
          kind: 'evidence',
          title: `${code} ${locale === 'zh' ? '交付证据' : 'evidence'}`,
          subtitle: `+${evidence.insertions}/-${evidence.deletions} · ${evidence.testsPassed} ${
            locale === 'zh' ? '测试通过' : 'tests'
          }`,
          stateLabel:
            evidence.testsFailed > 0
              ? `${evidence.testsFailed} ${locale === 'zh' ? '失败' : 'failed'}`
              : locale === 'zh'
                ? '证据已归档'
                : 'Archived',
          tone: evidence.testsFailed > 0 ? 'danger' : 'done',
          code,
          projectCode: code,
          evidence,
          badges: [
            `${evidence.files} ${locale === 'zh' ? '文件' : 'files'}`,
            `${evidence.artifacts.length} ${locale === 'zh' ? '产物' : 'artifacts'}`,
          ],
        })
        edges.push({
          id: `evidence:${code}`,
          from: `repo:${code}`,
          to: `evidence:${code}`,
          kind: 'evidence',
          tone: evidence.testsFailed > 0 ? 'danger' : 'done',
        })
      }
    }
  }

  for (const code of sortedCodes) {
    const testMap = new Map<string, TestCaseSummary>()
    const repoRuns = missionRuns
      .filter((run) => run.projectCode.toUpperCase() === code)
      .toSorted((left, right) => left.startedAt.localeCompare(right.startedAt))
    for (const run of repoRuns) {
      for (const test of run.result.testCases) {
        const key = `${test.suite}::${test.name}`
        const previous = testMap.get(key)
        testMap.set(key, {
          id: test.id,
          suite: test.suite,
          name: test.name,
          status: test.status,
          durationMs: test.durationMs,
          ...(test.errorTrace ? { errorTrace: test.errorTrace } : {}),
          runs: (previous?.runs ?? 0) + 1,
          passes:
            (previous?.passes ?? 0) + (test.status === 'passed' ? 1 : 0),
          failures:
            (previous?.failures ?? 0) + (test.status === 'failed' ? 1 : 0),
          flaky:
            (previous?.passes ?? 0) + (test.status === 'passed' ? 1 : 0) > 0 &&
            (previous?.failures ?? 0) + (test.status === 'failed' ? 1 : 0) > 0,
        })
      }
    }
    const tests = [...testMap.values()]
    if (tests.length > 0) {
      const failed = tests.filter((test) => test.status === 'failed').length
      const passed = tests.filter((test) => test.status === 'passed').length
      const skipped = tests.filter((test) => test.status === 'skipped').length
      const flaky = tests.filter((test) => test.flaky).length
      const suites = new Set(tests.map((test) => test.suite))
      nodes.push({
        id: `tests:${code}`,
        kind: 'tests',
        title: `${code} ${locale === 'zh' ? '测试矩阵' : 'test matrix'}`,
        subtitle: `${passed}/${tests.length} ${locale === 'zh' ? '通过' : 'passed'}${
          failed > 0 ? ` · ${failed} ${locale === 'zh' ? '失败' : 'failed'}` : ''
        }${flaky > 0 ? ` · ${flaky} ${locale === 'zh' ? '不稳定' : 'flaky'}` : ''}`,
        stateLabel:
          failed > 0
            ? `${failed} ${locale === 'zh' ? '失败' : 'failed'}`
            : flaky > 0
              ? `${flaky} ${locale === 'zh' ? '不稳定' : 'flaky'}`
              : locale === 'zh'
                ? '全部通过'
                : 'All passed',
        tone: failed > 0 ? 'danger' : flaky > 0 ? 'warn' : tests.length > 0 ? 'done' : 'idle',
        code,
        projectCode: code,
        tests,
        badges: [
          `${suites.size} ${locale === 'zh' ? '套件' : 'suites'}`,
          skipped > 0 ? `${skipped} skipped` : '',
          tests.some((test) => test.flaky)
            ? `${tests.filter((test) => test.flaky).length} ${locale === 'zh' ? '不稳定' : 'flaky'}`
            : '',
        ].filter(Boolean) as string[],
      })
      edges.push({
        id: `tests:${code}`,
        from: `repo:${code}`,
        to: `tests:${code}`,
        kind: 'tests',
        tone: failed > 0 ? 'danger' : 'done',
      })
    }
  }

  for (const entry of snapshot.memory) {
    if (entry.state !== 'open' && !entry.pinned) continue
    const owner = entry.ownerProjectCode?.toUpperCase()
    const tone: NexusTone =
      entry.kind === 'question' || entry.kind === 'hypothesis'
        ? 'warn'
        : entry.kind === 'finding'
          ? 'live'
          : entry.kind === 'decision' || entry.kind === 'constraint'
            ? 'done'
            : 'idle'
    nodes.push({
      id: `memory:${entry.id}`,
      kind: 'memory',
      title: entry.title,
      subtitle: entry.body,
      stateLabel:
        entry.state === 'open'
          ? locale === 'zh'
            ? '待确认'
            : 'Open'
          : locale === 'zh'
            ? '已确认'
            : 'Confirmed',
      tone,
      ...(owner && allCodes.has(owner) ? { code: owner, projectCode: owner } : {}),
      memory: entry,
      badges: [
        entry.kind,
        `${Math.round(entry.confidence * 100)}%`,
        entry.source,
      ],
    })
    edges.push({
      id: `memory:${entry.id}`,
      from: owner && allCodes.has(owner) ? `repo:${owner}` : 'core',
      to: `memory:${entry.id}`,
      kind: 'memory',
      tone,
    })
  }

  for (const verification of snapshot.verifications) {
    const subject = verification.subject.toUpperCase()
    const iface = snapshot.interfaces.find(
      (candidate) =>
        candidate.id === verification.subject ||
        candidate.topic === verification.subject ||
        `${candidate.fromProjectCode}/${candidate.toProjectCode}` === subject,
    )
    const target = iface
      ? `iface:${iface.id}`
      : allCodes.has(subject)
        ? `repo:${subject}`
        : 'core'
    nodes.push({
      id: `verify:${verification.id}`,
      kind: 'verification',
      title: verification.subject,
      subtitle: verification.summary || verification.checks.map((check) => check.label).join(' · '),
      stateLabel: plainState(verification.state, locale),
      tone: toneFor(verification.state),
      code: allCodes.has(subject) ? subject : undefined,
      projectCode: allCodes.has(subject) ? subject : undefined,
      verification,
      badges: [
        verification.scope,
        `${verification.checks.filter((check) => check.state === 'passed').length}/${verification.checks.length}`,
      ],
    })
    edges.push({
      id: `verify-edge:${verification.id}`,
      from: target,
      to: `verify:${verification.id}`,
      kind: 'verify',
      tone: toneFor(verification.state),
    })
  }

  const decisionNodes: NexusNode[] = []
  for (const decision of pendingDecisions(snapshot, [...escalationsByCode.values()].flat())) {
    let code: string | undefined
    if (decision.subjectType === 'thread' && decision.subjectId) {
      code = snapshot.threads
        .find((thread) => thread.id === decision.subjectId)
        ?.projectCode.toUpperCase()
    } else if (decision.subjectType === 'interface' && decision.subjectId) {
      const iface = snapshot.interfaces.find((item) => item.id === decision.subjectId)
      code = iface?.fromProjectCode.toUpperCase()
    } else if (decision.subjectId) {
      const candidate = decision.subjectId.toUpperCase()
      if (allCodes.has(candidate)) code = candidate
      else {
        const project = projectById.get(decision.subjectId)
        if (project) code = project.code.toUpperCase()
      }
    }
    const node: NexusNode = {
      id: `decision:${decision.id}`,
      kind: 'decision',
      title: plainDecisionCategory(decision.category, locale),
      subtitle: decision.reason,
      stateLabel:
        locale === 'zh'
          ? `置信 ${Math.round(decision.confidence * 100)}%`
          : `${Math.round(decision.confidence * 100)}% conf.`,
      tone: decision.confidence < 0.5 ? 'danger' : 'warn',
      code,
      projectCode: code,
      decision,
    }
    decisionNodes.push(node)
    nodes.push(node)
  }

  for (const code of sortedCodes) {
    for (const approval of approvalsByCode.get(code) ?? []) {
      const node: NexusNode = {
        id: `approval:${approval.id}`,
        kind: 'decision',
        title: locale === 'zh' ? approval.title : approval.titleEn || approval.title,
        subtitle: locale === 'zh' ? approval.rationale : approval.rationaleEn || approval.rationale,
        stateLabel: locale === 'zh' ? '等待批准' : 'Approval',
        tone: 'warn',
        code,
        projectCode: code,
        approval,
      }
      decisionNodes.push(node)
      nodes.push(node)
    }
    for (const escalation of escalationsByCode.get(code) ?? []) {
      const node: NexusNode = {
        id: `escalation:${escalation.id}`,
        kind: 'decision',
        title: locale === 'zh' ? 'Agent 向你求助' : 'Agent escalation',
        subtitle: escalation.body,
        stateLabel: locale === 'zh' ? '等待你的答复' : 'Needs reply',
        tone: 'warn',
        code,
        projectCode: code,
        escalation,
      }
      decisionNodes.push(node)
      nodes.push(node)
    }
  }

  for (const node of decisionNodes) {
    const target =
      node.projectCode && allCodes.has(node.projectCode)
        ? `repo:${node.projectCode}`
        : 'core'
    edges.push({
      id: `decision-edge:${node.id}`,
      from: target,
      to: node.id,
      kind: 'decision',
      tone: node.tone,
    })
  }

  const latestByRoute = new Map<string, MissionMessage>()
  for (const message of snapshot.messages) {
    const fromCode = message.threadId
      ? snapshot.threads
          .find((thread) => thread.id === message.threadId)
          ?.projectCode.toUpperCase()
      : undefined
    const toCode =
      message.toProjectCode?.toUpperCase() ??
      (message.toThreadId
        ? snapshot.threads
            .find((thread) => thread.id === message.toThreadId)
            ?.projectCode.toUpperCase()
        : undefined)
    if (!fromCode && !toCode) continue
    if (fromCode && !allCodes.has(fromCode)) continue
    if (toCode && !allCodes.has(toCode)) continue
    const key = `${fromCode ?? 'core'}>${toCode ?? 'core'}`
    latestByRoute.set(key, message)
  }
  for (const [route, message] of latestByRoute) {
    const [fromCode, toCode] = route.split('>')
    const from = fromCode === 'core' ? 'core' : `repo:${fromCode}`
    const to = toCode === 'core' ? 'core' : `repo:${toCode}`
    if (from === to) continue
    edges.push({
      id: `flow:${message.id}`,
      from,
      to,
      kind: 'flow',
      tone:
        message.type === 'escalation' || message.requiresHuman
          ? 'warn'
          : message.type === 'question'
            ? 'warn'
            : 'live',
      label: plainMessageType(message.type, locale),
      detail: message.topic || message.body,
      message,
    })
  }

  return { nodes, edges }
}

export function nodeVisible(node: NexusNode, layers: NexusLayers): boolean {
  if (node.kind === 'core' || node.kind === 'repo') return true
  if (node.kind === 'step') return layers.execution
  if (node.kind === 'interface') return layers.contracts
  if (node.kind === 'decision') return layers.risks
  if (node.kind === 'analysis') return layers.recon
  if (node.kind === 'verification') return layers.verify
  if (node.kind === 'tests') return layers.tests
  if (node.kind === 'evidence') return layers.evidence
  if (node.kind === 'memory') return layers.memory
  return true
}

export function edgeVisible(edge: NexusEdge, layers: NexusLayers): boolean {
  if (edge.kind === 'flow') return layers.flow
  if (edge.kind === 'step' || edge.kind === 'depends') return layers.execution
  if (edge.kind === 'contract') return layers.contracts
  if (edge.kind === 'decision') return layers.risks
  if (edge.kind === 'recon') return layers.recon
  if (edge.kind === 'verify') return layers.verify
  if (edge.kind === 'tests') return layers.tests
  if (edge.kind === 'evidence') return layers.evidence
  if (edge.kind === 'memory') return layers.memory
  return layers.structure
}
