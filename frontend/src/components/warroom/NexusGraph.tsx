import {
  Activity,
  AlertTriangle,
  BookOpen,
  Bot,
  Boxes,
  Brain,
  Check,
  CheckCircle2,
  ChevronRight,
  CircleDot,
  Clock,
  Copy,
  Cpu,
  FileText,
  FlaskConical,
  Focus,
  GitBranch,
  GitMerge,
  HelpCircle,
  Layers,
  Lightbulb,
  Link2,
  ListChecks,
  Maximize2,
  MessageSquare,
  Microscope,
  MousePointer2,
  Network,
  Pin,
  PinOff,
  Plus,
  Radar,
  RefreshCw,
  RotateCcw,
  ScanEye,
  ShieldAlert,
  ShieldCheck,
  Snowflake,
  Terminal,
  TestTube2,
  Trash2,
  X,
  XCircle,
  ZoomIn,
  ZoomOut,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from 'react'
import { useLocale } from '../../LocaleContext'
import { getRunDiff } from '../../api'
import type {
  Approval,
  CollaborationSnapshot,
  CustomAgent,
  Mission,
  MissionDecision,
  MissionEdge,
  MissionInterface,
  MissionMemoryEntry,
  MissionMemoryKind,
  MissionMemoryState,
  MissionMessage,
  MissionRelation,
  MissionStep,
  MissionThread,
  MissionVerification,
  Project,
  RelationType,
  RepoAnalysis,
  Run,
} from '../../types'
import { formatClock } from '../../utils'
import { agentPortrait } from '../AgentBadge'
import {
  plainDecisionCategory,
  plainInterfaceState,
  plainMessageType,
  plainState,
} from './plainLanguage'
import { buildContractTestPlan } from './contractTests'
import { buildMergeTrain, type MergeCar, type MergeCarStatus } from './mergeTrain'
import {
  buildContractFieldImpacts,
  fieldImpactSummary,
  type ContractFieldImpact,
} from './fieldImpact'
import { flakyMemoryDraft, triageFlakyTest } from './testTriage'
import {
  NEXUS_COMMAND_SUGGESTIONS,
  parseNexusCommand,
  type NexusCommand,
  type NexusPreset,
} from './nexusCommands'

type NexusTone = 'live' | 'warn' | 'danger' | 'done' | 'idle'

type NexusKind =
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

type NexusEdgeKind =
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

interface EvidenceSummary {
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

interface TestCaseSummary {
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

interface NexusNode {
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

interface NexusEdge {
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

interface NexusModel {
  nodes: NexusNode[]
  edges: NexusEdge[]
}

interface NexusLayers {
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

interface Point {
  x: number
  y: number
}

interface Viewport {
  scale: number
  tx: number
  ty: number
}

interface LinkPrompt {
  fromId: string
  toId: string
}

const WORLD = { width: 2400, height: 1440 }
const MIN_SCALE = 0.28
const MAX_SCALE = 2.4

const DEFAULT_LAYERS: NexusLayers = {
  structure: true,
  execution: true,
  contracts: true,
  risks: true,
  recon: true,
  verify: true,
  tests: true,
  evidence: true,
  memory: true,
  flow: false,
}

const KIND_ORDER: Record<NexusKind, number> = {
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

const RELATION_LABEL: Record<RelationType, [string, string]> = {
  hierarchy: ['层级包含', 'Hierarchy'],
  authority: ['指挥关系', 'Authority'],
  dependency: ['实现依赖', 'Dependency'],
  interface: ['接口契约', 'Interface'],
}

const STATUS_TONE: Record<string, NexusTone> = {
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

function toneFor(state: string | undefined): NexusTone {
  if (!state) return 'idle'
  return STATUS_TONE[state] ?? 'idle'
}

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, value))
}

function hash(value: string): number {
  let out = 0
  for (let i = 0; i < value.length; i += 1) {
    out = (out * 31 + value.charCodeAt(i)) >>> 0
  }
  return out
}

function readPositions(key: string): Record<string, Point> {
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

function writePositions(key: string, positions: Record<string, Point>) {
  try {
    window.localStorage.setItem(key, JSON.stringify(positions))
  } catch {
    // Local persistence is best-effort.
  }
}

function buildLayout(nodes: NexusNode[]): Record<string, Point> {
  const out: Record<string, Point> = {}
  const core = { x: WORLD.width / 2, y: WORLD.height / 2 - 20 }
  out.core = core

  const repos = nodes.filter((node) => node.kind === 'repo')
  const repoAngles = new Map<string, number>()
  const ringX = repos.length > 7 ? 560 : 500
  const ringY = repos.length > 7 ? 390 : 350

  repos.forEach((repo, index) => {
    const angle = -Math.PI / 2 + (index / Math.max(1, repos.length)) * Math.PI * 2
    repoAngles.set(repo.id, angle)
    out[repo.id] = {
      x: core.x + Math.cos(angle) * ringX,
      y: core.y + Math.sin(angle) * ringY,
    }
  })

  const satellites = new Map<string, NexusNode[]>()
  for (const node of nodes) {
    if (!['step', 'analysis', 'verification', 'evidence'].includes(node.kind)) continue
    const repoId = node.projectCode ? `repo:${node.projectCode}` : ''
    if (!repoId) continue
    const list = satellites.get(repoId) ?? []
    list.push(node)
    satellites.set(repoId, list)
  }

  for (const [repoId, list] of satellites) {
    const base = out[repoId]
    const angle0 = repoAngles.get(repoId) ?? 0
    list.sort((left, right) => {
      const order = KIND_ORDER[left.kind] - KIND_ORDER[right.kind]
      if (order !== 0) return order
      return left.id.localeCompare(right.id)
    })
    list.forEach((node, index) => {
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

  return out
}

function nodeKindLabel(kind: NexusKind, locale: 'zh' | 'en'): string {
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

function edgeKindLabel(kind: NexusEdgeKind, locale: 'zh' | 'en'): string {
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

function mergeStatusLabel(status: MergeCarStatus, locale: 'zh' | 'en'): string {
  const labels: Record<MergeCarStatus, [string, string]> = {
    ready: ['可合并', 'Ready'],
    review: ['待验收', 'In review'],
    running: ['执行中', 'Running'],
    blocked: ['受阻', 'Blocked'],
    idle: ['未开始', 'Idle'],
  }
  return locale === 'zh' ? labels[status][0] : labels[status][1]
}

function mergeBlockerLabel(blocker: MergeCar['blockers'][number], locale: 'zh' | 'en'): string {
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

function buildModel(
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

  const sortedCodes = [...allCodes].sort()
  for (const code of sortedCodes) {
    const project = projectByCode.get(code)
    const thread = threadByCode.get(code)
    const repoRuns = missionRuns
      .filter((run) => run.projectCode.toUpperCase() === code)
      .sort((left, right) => left.startedAt.localeCompare(right.startedAt))
    const activeRun = repoRuns.find((run) =>
      ['running', 'queued', 'waiting', 'paused', 'blocked'].includes(run.state),
    )
    const run = activeRun ?? repoRuns[repoRuns.length - 1]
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
      (locale === 'zh'
        ? run?.currentActivity || run?.lastEvent || run?.result.summary
        : run?.currentActivityEn || run?.lastEventEn || run?.result.summaryEn) ||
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
      label: edge.gate === 'interface' ? 'interface gate' : 'upstream gate',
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

    const repoRuns = missionRuns.filter((run) => run.projectCode.toUpperCase() === code)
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
      .sort((left, right) => left.startedAt.localeCompare(right.startedAt))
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
  for (const decision of snapshot.decisions) {
    if (decision.state !== 'needs_human') continue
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

function nodeVisible(node: NexusNode, layers: NexusLayers): boolean {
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

function edgeVisible(edge: NexusEdge, layers: NexusLayers): boolean {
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

export interface NexusGraphProps {
  mission: Mission
  snapshot: CollaborationSnapshot
  projects: Project[]
  agents: CustomAgent[]
  runs: Run[]
  pendingApprovals: Approval[]
  activeRepoCode: string | null
  busy: boolean
  onSelectRepo: (code: string) => void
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
    patch: {
      state?: MissionMemoryState
      title?: string
      body?: string
      pinned?: boolean
    },
  ) => Promise<void>
  onDeleteMemory: (memoryId: string) => Promise<void>
  onRequestReview: (runId: string) => Promise<void>
  onNotify: (title: string, detail?: string) => void
}

export function NexusGraph({
  mission,
  snapshot,
  projects,
  agents,
  runs,
  pendingApprovals,
  activeRepoCode,
  busy,
  onSelectRepo,
  onOpenCoordinator,
  onOpenMessages,
  onOpenRepoChat,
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
  onNotify,
}: NexusGraphProps) {
  const { locale, t } = useLocale()
  const [layers, setLayers] = useState<NexusLayers>(DEFAULT_LAYERS)
  const [positions, setPositions] = useState<Record<string, Point>>({})
  const [viewport, setViewport] = useState<Viewport>({ scale: 0.68, tx: 0, ty: 0 })
  const [stageSize, setStageSize] = useState({ width: 1100, height: 700 })
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null)
  const [hoverId, setHoverId] = useState<string | null>(null)
  const [linkMode, setLinkMode] = useState(false)
  const [linkSource, setLinkSource] = useState<string | null>(null)
  const [linkPrompt, setLinkPrompt] = useState<LinkPrompt | null>(null)
  const [linkBusy, setLinkBusy] = useState(false)
  const [cursor, setCursor] = useState<Point | null>(null)
  const [isPanning, setIsPanning] = useState(false)
  const [memoryOpen, setMemoryOpen] = useState(false)
  const [memoryFilter, setMemoryFilter] = useState<'active' | 'all'>('active')
  const [memoryKind, setMemoryKind] = useState<MissionMemoryKind>('fact')
  const [memoryTitle, setMemoryTitle] = useState('')
  const [memoryBody, setMemoryBody] = useState('')
  const [memoryOwner, setMemoryOwner] = useState('')
  const [memorySaving, setMemorySaving] = useState(false)
  const [timelineOpen, setTimelineOpen] = useState(false)
  const [timeAt, setTimeAt] = useState<number | null>(null)
  const [mergeOpen, setMergeOpen] = useState(false)
  const [commandOpen, setCommandOpen] = useState(false)
  const [commandValue, setCommandValue] = useState('')
  const [commandFeedback, setCommandFeedback] = useState<string | null>(null)
  const [contractPlanId, setContractPlanId] = useState<string | null>(null)
  const [contractPlanCopied, setContractPlanCopied] = useState(false)
  const [contractSaving, setContractSaving] = useState(false)
  const [reviewBusy, setReviewBusy] = useState(false)
  const [fieldImpacts, setFieldImpacts] = useState<ContractFieldImpact[]>([])
  const [fieldImpactLoading, setFieldImpactLoading] = useState(false)
  const [triageBusyId, setTriageBusyId] = useState<string | null>(null)

  const stageRef = useRef<HTMLDivElement>(null)
  const viewportRef = useRef<HTMLDivElement>(null)
  const commandInputRef = useRef<HTMLInputElement>(null)
  const positionsRef = useRef<Record<string, Point>>({})
  const viewportStateRef = useRef(viewport)
  const stageSizeRef = useRef(stageSize)
  const dragRef = useRef<{
    id: string
    pointerId: number
    startX: number
    startY: number
    origin: Point
    moved: boolean
  } | null>(null)
  const panRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    tx: number
    ty: number
  } | null>(null)
  const suppressClickRef = useRef(false)
  const layoutKeyRef = useRef('')
  const shouldFitRef = useRef(true)
  const prevMessageRef = useRef<string | null>(null)
  const [pulseKey, setPulseKey] = useState(0)

  const storageKey = `relay.nexus.${mission.id}`

  const timelinePoints = useMemo(
    () =>
      snapshot.messages
        .map((message) => Date.parse(message.createdAt))
        .filter((value) => Number.isFinite(value))
        .sort((left, right) => left - right),
    [snapshot.messages],
  )
  const timelineStart = timelinePoints[0] ?? 0
  const timelineEnd = timelinePoints[timelinePoints.length - 1] ?? 0
  const timelineReady = timelinePoints.length >= 2 && timelineEnd > timelineStart

  const scopedSnapshot = useMemo(() => {
    if (timeAt === null) return snapshot
    const within = (value: string | undefined) => {
      if (!value) return true
      const parsed = Date.parse(value)
      return !Number.isFinite(parsed) || parsed <= timeAt
    }
    const reports = snapshot.mission.analysis?.reports.filter((report) =>
      within(report.createdAt),
    )
    return {
      ...snapshot,
      mission: snapshot.mission.analysis
        ? {
            ...snapshot.mission,
            analysis: {
              ...snapshot.mission.analysis,
              reports: reports ?? [],
            },
          }
        : snapshot.mission,
      messages: snapshot.messages.filter((message) => within(message.createdAt)),
      turns: snapshot.turns.filter((run) => within(run.startedAt)),
      steps: snapshot.steps.filter((step) => within(step.createdAt)),
      interfaces: snapshot.interfaces.filter((item) => within(item.createdAt)),
      relations: snapshot.relations.filter((item) => within(item.createdAt)),
      decisions: snapshot.decisions.filter((item) => within(item.createdAt)),
      verifications: snapshot.verifications.filter((item) => within(item.createdAt)),
      memory: snapshot.memory.filter((item) => within(item.createdAt)),
      edges: snapshot.edges.filter((item) => within(item.createdAt)),
      escalations: snapshot.escalations.filter((item) => within(item.createdAt)),
    }
  }, [snapshot, timeAt])

  const scopedRuns = useMemo(
    () =>
      timeAt === null
        ? runs
        : runs.filter((run) => {
            const started = Date.parse(run.startedAt)
            return !Number.isFinite(started) || started <= timeAt
          }),
    [runs, timeAt],
  )

  const model = useMemo(
    () =>
      buildModel(
        mission,
        scopedSnapshot,
        projects,
        agents,
        scopedRuns,
        pendingApprovals,
        locale,
      ),
    [agents, locale, mission, pendingApprovals, projects, scopedRuns, scopedSnapshot],
  )

  const mergeTrain = useMemo(
    () => buildMergeTrain(scopedSnapshot, scopedRuns),
    [scopedRuns, scopedSnapshot],
  )

  const baseLayout = useMemo(() => buildLayout(model.nodes), [model.nodes])

  useEffect(() => {
    setPositions((current) => {
      const sameMission = layoutKeyRef.current === storageKey
      const saved = sameMission ? {} : readPositions(storageKey)
      const next: Record<string, Point> = sameMission ? { ...current } : { ...saved }
      const liveIds = new Set(model.nodes.map((node) => node.id))
      let changed = !sameMission
      for (const node of model.nodes) {
        if (!next[node.id]) {
          next[node.id] = baseLayout[node.id] ?? {
            x: WORLD.width / 2,
            y: WORLD.height / 2,
          }
          changed = true
        }
      }
      for (const id of Object.keys(next)) {
        if (!liveIds.has(id)) {
          delete next[id]
          changed = true
        }
      }
      layoutKeyRef.current = storageKey
      if (changed) shouldFitRef.current = true
      return changed ? next : current
    })
  }, [baseLayout, model.nodes, storageKey])

  useEffect(() => {
    positionsRef.current = positions
  }, [positions])

  useEffect(() => {
    viewportStateRef.current = viewport
  }, [viewport])

  useEffect(() => {
    stageSizeRef.current = stageSize
  }, [stageSize])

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

  const fitView = useCallback(() => {
    const pos = positionsRef.current
    const ids = Object.keys(pos)
    if (ids.length === 0) return
    let minX = Number.POSITIVE_INFINITY
    let minY = Number.POSITIVE_INFINITY
    let maxX = Number.NEGATIVE_INFINITY
    let maxY = Number.NEGATIVE_INFINITY
    for (const id of ids) {
      const point = pos[id]
      if (!point) continue
      minX = Math.min(minX, point.x)
      minY = Math.min(minY, point.y)
      maxX = Math.max(maxX, point.x)
      maxY = Math.max(maxY, point.y)
    }
    if (!Number.isFinite(minX)) return
    const pad = 150
    const width = Math.max(320, maxX - minX + pad * 2)
    const height = Math.max(320, maxY - minY + pad * 2)
    const size = stageSizeRef.current
    const inspectorInset = selectedId ? Math.min(380, Math.max(0, size.width - 520)) : 0
    // Keep nodes clear of the floating overlays: layers panel (left), top
    // toggle bar, command dock and minimap (bottom).
    const leftInset = 248
    const topInset = 104
    const bottomInset = 132
    const availableWidth = Math.max(240, size.width - inspectorInset - leftInset)
    const availableHeight = Math.max(240, size.height - topInset - bottomInset)
    const scale = clamp(
      Math.min(availableWidth / width, availableHeight / height, 1.15),
      MIN_SCALE,
      MAX_SCALE,
    )
    const tx = leftInset + (availableWidth - width * scale) / 2 - (minX - pad) * scale
    const ty = topInset + (availableHeight - height * scale) / 2 - (minY - pad) * scale
    setViewport({ scale, tx, ty })
  }, [selectedId])

  useEffect(() => {
    if (!shouldFitRef.current) return
    shouldFitRef.current = false
    const frame = requestAnimationFrame(() => fitView())
    return () => cancelAnimationFrame(frame)
  }, [fitView, positions])

  useEffect(() => {
    setSelectedId(null)
    setSelectedEdgeId(null)
    setLinkMode(false)
    setLinkSource(null)
    setLinkPrompt(null)
    setTimelineOpen(false)
    setTimeAt(null)
    setSimulatedOffline(new Set())
    setSimulatedCuts(new Set())
    setImpactIds(null)
    shouldFitRef.current = true
  }, [mission.id])

  useEffect(() => {
    const latest = snapshot.messages[snapshot.messages.length - 1]
    if (!latest) return
    if (prevMessageRef.current === null) {
      prevMessageRef.current = latest.id
      return
    }
    if (prevMessageRef.current === latest.id) return
    prevMessageRef.current = latest.id
    setPulseKey(Date.now())
  }, [snapshot.messages])

  useEffect(() => {
    if (!commandOpen) return
    const handle = window.setTimeout(() => commandInputRef.current?.focus(), 20)
    return () => window.clearTimeout(handle)
  }, [commandOpen])

  useEffect(() => {
    const element = viewportRef.current
    if (!element) return
    const handleWheel = (event: WheelEvent) => {
      event.preventDefault()
      const rect = element.getBoundingClientRect()
      const px = event.clientX - rect.left
      const py = event.clientY - rect.top
      const current = viewportStateRef.current
      const factor = Math.exp(-event.deltaY * 0.0015)
      const nextScale = clamp(current.scale * factor, MIN_SCALE, MAX_SCALE)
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
      if (event.key === 'Escape') {
        setLinkMode(false)
        setLinkSource(null)
        setLinkPrompt(null)
        setSelectedEdgeId(null)
        setMemoryOpen(false)
        setMergeOpen(false)
        setCommandOpen(false)
      }
      const target = event.target as HTMLElement | null
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable)
      ) {
        return
      }
      if (event.key === '/') {
        event.preventDefault()
        setCommandOpen(true)
        setCommandFeedback(null)
      }
      if (event.key === '+' || event.key === '=') {
        event.preventDefault()
        zoomBy(1.18)
      }
      if (event.key === '-' || event.key === '_') {
        event.preventDefault()
        zoomBy(1 / 1.18)
      }
      if (event.key === '0') {
        event.preventDefault()
        fitView()
      }
    }
    document.addEventListener('keydown', handleKey)
    return () => document.removeEventListener('keydown', handleKey)
    // zoomBy is intentionally stable through viewportStateRef.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fitView])

  const visibleNodes = useMemo(
    () => model.nodes.filter((node) => nodeVisible(node, layers)),
    [layers, model.nodes],
  )
  const renderedNodes = useMemo(() => {
    const NODE_BUDGET = 72
    const SATELLITE_BUDGET_PER_REPO = 8
    if (visibleNodes.length <= NODE_BUDGET) return visibleNodes
    const keep = new Set<string>()
    const perRepo = new Map<string, number>()
    for (const node of visibleNodes) {
      if (node.kind === 'core' || node.kind === 'repo' || node.id === selectedId || node.id === hoverId) {
        keep.add(node.id)
        continue
      }
    }
    for (const node of visibleNodes) {
      if (keep.has(node.id)) continue
      if (!node.projectCode) {
        keep.add(node.id)
        continue
      }
      const count = perRepo.get(node.projectCode) ?? 0
      if (count >= SATELLITE_BUDGET_PER_REPO) continue
      perRepo.set(node.projectCode, count + 1)
      keep.add(node.id)
    }
    return visibleNodes.filter((node) => keep.has(node.id))
  }, [hoverId, selectedId, visibleNodes])
  const hiddenNodeCount = visibleNodes.length - renderedNodes.length
  const visibleNodeIds = useMemo(
    () => new Set(renderedNodes.map((node) => node.id)),
    [renderedNodes],
  )
  const visibleEdges = useMemo(
    () =>
      model.edges.filter(
        (edge) =>
          visibleNodeIds.has(edge.from) &&
          visibleNodeIds.has(edge.to) &&
          edgeVisible(edge, layers),
      ),
    [layers, model.edges, visibleNodeIds],
  )

  useEffect(() => {
    if (selectedId && !visibleNodeIds.has(selectedId)) setSelectedId(null)
    if (selectedEdgeId && !visibleEdges.some((edge) => edge.id === selectedEdgeId)) {
      setSelectedEdgeId(null)
    }
  }, [selectedEdgeId, selectedId, visibleEdges, visibleNodeIds])

  const nodeById = useMemo(
    () => new Map(renderedNodes.map((node) => [node.id, node])),
    [renderedNodes],
  )
  const relatedIds = useMemo(() => {
    const focus = selectedId ?? hoverId
    if (!focus) return new Set<string>()
    const out = new Set<string>([focus])
    for (const edge of visibleEdges) {
      if (edge.from === focus) out.add(edge.to)
      if (edge.to === focus) out.add(edge.from)
    }
    return out
  }, [hoverId, selectedId, visibleEdges])

  const layerCounts = useMemo(
    () => ({
      structure: model.edges.filter((edge) => edge.kind === 'relation' || edge.kind === 'schedule')
        .length,
      execution: model.nodes.filter((node) => node.kind === 'step').length,
      contracts: model.nodes.filter((node) => node.kind === 'interface').length,
      risks: model.nodes.filter((node) => node.kind === 'decision').length,
      recon: model.nodes.filter((node) => node.kind === 'analysis').length,
      verify: model.nodes.filter((node) => node.kind === 'verification').length,
      tests: model.nodes.filter((node) => node.kind === 'tests').length,
      evidence: model.nodes.filter((node) => node.kind === 'evidence').length,
      memory: model.nodes.filter((node) => node.kind === 'memory').length,
      flow: model.edges.filter((edge) => edge.kind === 'flow').length,
    }),
    [model.edges, model.nodes],
  )

  const selectedNode = selectedId ? nodeById.get(selectedId) ?? null : null
  const selectedEdge = selectedEdgeId
    ? visibleEdges.find((edge) => edge.id === selectedEdgeId) ?? null
    : null

  const mergeCar = useMemo(() => {
    if (!selectedNode || selectedNode.kind !== 'repo' || !selectedNode.code) return null
    return (
      mergeTrain.cars.find(
        (car) => car.repoCode === selectedNode.code!.toUpperCase(),
      ) ?? null
    )
  }, [mergeTrain, selectedNode])

  const reviewTarget = useMemo(() => {
    if (!selectedNode || selectedNode.kind !== 'repo' || !selectedNode.code) return null
    const code = selectedNode.code.toUpperCase()
    return (
      [...scopedRuns]
        .filter(
          (run) =>
            run.projectCode.toUpperCase() === code &&
            (!run.turnKind || run.turnKind === 'work') &&
            ['passed', 'completed', 'failed'].includes(run.state),
        )
        .sort((left, right) => right.startedAt.localeCompare(left.startedAt))[0] ?? null
    )
  }, [scopedRuns, selectedNode])

  const reviewInFlight = reviewTarget?.result.crossReview.state === 'reviewing'

  const diffTarget = useMemo(() => {
    if (!selectedNode || selectedNode.kind !== 'repo' || !selectedNode.code) return null
    const code = selectedNode.code.toUpperCase()
    return (
      [...scopedRuns]
        .filter(
          (run) =>
            run.projectCode.toUpperCase() === code &&
            (!run.turnKind || run.turnKind === 'work'),
        )
        .sort((left, right) => right.startedAt.localeCompare(left.startedAt))[0] ?? null
    )
  }, [scopedRuns, selectedNode])

  const repoContractCount = useMemo(() => {
    if (!selectedNode || selectedNode.kind !== 'repo' || !selectedNode.code) return 0
    const code = selectedNode.code.toUpperCase()
    return snapshot.interfaces.filter((iface) => {
      return (
        iface.fromProjectCode.toUpperCase() === code ||
        iface.toProjectCode.toUpperCase() === code ||
        iface.ownerProjectCode.toUpperCase() === code
      )
    }).length
  }, [snapshot.interfaces, selectedNode])

  const interfaceSignature = useMemo(
    () =>
      snapshot.interfaces
        .map((iface) => `${iface.id}:${iface.state}:${iface.contractChecksum}`)
        .join('|'),
    [snapshot.interfaces],
  )

  const diffRunId = diffTarget?.id ?? null
  const selectedRepoCode =
    selectedNode?.kind === 'repo' ? (selectedNode.code?.toUpperCase() ?? null) : null

  useEffect(() => {
    if (!diffRunId || !selectedRepoCode || repoContractCount === 0) {
      setFieldImpacts([])
      setFieldImpactLoading(false)
      return
    }
    let cancelled = false
    setFieldImpactLoading(true)
    void getRunDiff(diffRunId)
      .then((payload) => {
        if (cancelled) return
        setFieldImpacts(
          buildContractFieldImpacts(snapshot.interfaces, selectedRepoCode, payload.diffFiles),
        )
      })
      .catch(() => {
        if (!cancelled) setFieldImpacts([])
      })
      .finally(() => {
        if (!cancelled) setFieldImpactLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [diffRunId, selectedRepoCode, repoContractCount, interfaceSignature])

  const contractPlan = useMemo(() => {
    if (!contractPlanId) return null
    const iface = snapshot.interfaces.find((candidate) => candidate.id === contractPlanId)
    return iface ? buildContractTestPlan(iface, locale) : null
  }, [contractPlanId, locale, snapshot.interfaces])

  const [impactIds, setImpactIds] = useState<Set<string> | null>(null)
  const [simulatedOffline, setSimulatedOffline] = useState<Set<string>>(new Set())
  const [simulatedCuts, setSimulatedCuts] = useState<Set<string>>(new Set())

  const computeImpactForCode = useCallback(
    (rawCode: string) => {
      const code = rawCode.toUpperCase()
      const start = `repo:${code}`
      const adjacency = new Map<string, Set<string>>()
      const link = (from: string, to: string) => {
        if (!from.startsWith('repo:') || !to.startsWith('repo:')) return
        const set = adjacency.get(from) ?? new Set<string>()
        set.add(to)
        adjacency.set(from, set)
      }
      for (const edge of model.edges) {
        if (edge.kind === 'relation' || edge.kind === 'schedule') {
          if (simulatedCuts.has(edge.id)) continue
          link(edge.from, edge.to)
        }
      }
      for (const iface of scopedSnapshot.interfaces) {
        const from = `repo:${iface.fromProjectCode.toUpperCase()}`
        const to = `repo:${iface.toProjectCode.toUpperCase()}`
        link(from, to)
        link(to, from)
      }
      const reached = new Set<string>([start])
      const queue = [start]
      while (queue.length > 0) {
        const current = queue.shift()!
        for (const next of adjacency.get(current) ?? []) {
          if (reached.has(next)) continue
          reached.add(next)
          queue.push(next)
        }
      }
      const codes = new Set(
        [...reached]
          .filter((id) => id.startsWith('repo:'))
          .map((id) => id.slice(5).toUpperCase()),
      )
      codes.delete(code)
      const ids = new Set<string>([start])
      const repoIds = [...reached].filter((id) => nodeById.has(id))
      repoIds.forEach((id) => ids.add(id))
      const steps = model.nodes.filter(
        (node) =>
          node.kind === 'step' &&
          node.projectCode &&
          codes.has(node.projectCode.toUpperCase()),
      )
      steps.forEach((node) => ids.add(node.id))
      const contracts = model.nodes.filter(
        (node) =>
          node.kind === 'interface' &&
          node.iface &&
          (codes.has(node.iface.fromProjectCode.toUpperCase()) ||
            codes.has(node.iface.toProjectCode.toUpperCase())),
      )
      contracts.forEach((node) => ids.add(node.id))
      const decisions = model.nodes.filter(
        (node) =>
          node.kind === 'decision' &&
          node.projectCode &&
          codes.has(node.projectCode.toUpperCase()),
      )
      decisions.forEach((node) => ids.add(node.id))
      return {
        ids,
        repos: codes.size,
        steps: steps.length,
        contracts: contracts.length,
        decisions: decisions.length,
      }
    },
    [model.edges, model.nodes, nodeById, scopedSnapshot.interfaces, simulatedCuts],
  )

  const impact = useMemo(() => {
    if (!selectedNode || selectedNode.kind !== 'repo' || !selectedNode.code) return null
    return computeImpactForCode(selectedNode.code)
  }, [computeImpactForCode, selectedNode])

  const simulatedImpact = useMemo(() => {
    if (simulatedOffline.size === 0) return null
    const ids = new Set<string>()
    const codes = new Set<string>()
    let steps = 0
    let contracts = 0
    let decisions = 0
    for (const code of simulatedOffline) {
      const current = computeImpactForCode(code)
      current.ids.forEach((id) => ids.add(id))
      ids.add(`repo:${code}`)
      codes.add(code)
      steps += current.steps
      contracts += current.contracts
      decisions += current.decisions
    }
    return { ids, repos: codes.size, steps, contracts, decisions }
  }, [computeImpactForCode, simulatedOffline])

  useEffect(() => {
    setImpactIds(null)
  }, [selectedId])

  const selectedRelations = useMemo(() => {
    if (!selectedId) return []
    return visibleEdges.filter((edge) => edge.from === selectedId || edge.to === selectedId)
  }, [selectedId, visibleEdges])

  const memoryEntries = scopedSnapshot.memory
  const memoryActive = memoryEntries.filter(
    (entry) => entry.state === 'open' || entry.state === 'confirmed',
  )
  const memoryVisible = memoryFilter === 'all' ? memoryEntries : memoryActive
  const openQuestionCount = memoryEntries.filter(
    (entry) =>
      entry.state === 'open' &&
      (entry.kind === 'question' || entry.kind === 'hypothesis'),
  ).length
  const repoCodes = useMemo(
    () =>
      [
        ...new Set(
          model.nodes
            .filter((node) => node.kind === 'repo' && node.code)
            .map((node) => node.code!),
        ),
      ].sort(),
    [model.nodes],
  )

  const stats = useMemo(() => {
    const repos = model.nodes.filter((node) => node.kind === 'repo')
    const steps = model.nodes.filter((node) => node.kind === 'step')
    const decisions = model.nodes.filter((node) => node.kind === 'decision')
    const tests = model.nodes.reduce(
      (sum, node) => sum + (node.evidence?.testsPassed ?? 0),
      0,
    )
    return {
      repos: repos.length,
      active: repos.filter((node) => node.tone === 'live' || node.tone === 'warn').length,
      stepsDone: steps.filter((node) => node.tone === 'done').length,
      stepsTotal: steps.length,
      decisions: decisions.length,
      tests,
      testMatrices: model.nodes.filter((node) => node.kind === 'tests').length,
      memory: model.nodes.filter((node) => node.kind === 'memory').length,
    }
  }, [model.nodes])

  const zoomBy = (factor: number) => {
    const size = stageSizeRef.current
    setViewport((current) => {
      const nextScale = clamp(current.scale * factor, MIN_SCALE, MAX_SCALE)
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

  const resetLayout = () => {
    try {
      window.localStorage.removeItem(storageKey)
    } catch {
      // ignore
    }
    setPositions(baseLayout)
    setSelectedId(null)
    setSelectedEdgeId(null)
    shouldFitRef.current = true
    requestAnimationFrame(() => fitView())
    onNotify(t('星图布局已重置', 'Nexus layout reset'))
  }

  const applyPreset = useCallback((preset: NexusPreset) => {
    const presets: Record<NexusPreset, NexusLayers> = {
      all: {
        structure: true,
        execution: true,
        contracts: true,
        risks: true,
        recon: true,
        verify: true,
        tests: true,
        evidence: true,
        memory: true,
        flow: true,
      },
      build: {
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
      },
      recon: {
        structure: true,
        execution: false,
        contracts: false,
        risks: true,
        recon: true,
        verify: false,
        tests: false,
        evidence: false,
        memory: true,
        flow: true,
      },
      test: {
        structure: true,
        execution: true,
        contracts: true,
        risks: true,
        recon: false,
        verify: true,
        tests: true,
        evidence: true,
        memory: false,
        flow: false,
      },
    }
    setLayers(presets[preset])
  }, [])

  const focusRepo = useCallback(
    (rawCode: string) => {
      const code = rawCode.replace(/^repo:/i, '').toUpperCase()
      const id = `repo:${code}`
      const point = positionsRef.current[id]
      if (!point) {
        onNotify(t(`找不到仓库 ${code}`, `Repository ${code} not found`))
        return false
      }
      const size = stageSizeRef.current
      const scale = Math.max(viewportStateRef.current.scale, 0.86)
      setViewport({
        scale,
        tx: size.width / 2 - point.x * scale,
        ty: size.height / 2 - point.y * scale,
      })
      setSelectedId(id)
      setSelectedEdgeId(null)
      setMemoryOpen(false)
      setMergeOpen(false)
      return true
    },
    [onNotify, t],
  )

  const runCommand = async (raw: string) => {
    const command: NexusCommand = parseNexusCommand(raw)
    if (command.kind === 'unknown') {
      setCommandFeedback(
        t(
          `没有识别「${command.raw || raw}」；试试 /help 查看全部指令。`,
          `Unknown command "${command.raw || raw}". Try /help.`,
        ),
      )
      return
    }
    if (command.kind === 'help') {
      setCommandFeedback(
        t(
          '选择下方指令，或输入 /focus API、/link API WEB 这样的参数指令。',
          'Pick a command below, or type parameterized ones such as /focus API or /link API WEB.',
        ),
      )
      return
    }
    setCommandOpen(false)
    setCommandValue('')
    setCommandFeedback(null)
    if (command.kind === 'preset') {
      applyPreset(command.preset)
      onNotify(t('信息层已切换', 'Graph preset applied'))
      return
    }
    if (command.kind === 'memory') {
      setMemoryOpen(true)
      setTimelineOpen(false)
      setMergeOpen(false)
      setSelectedId(null)
      setSelectedEdgeId(null)
      return
    }
    if (command.kind === 'timeline') {
      if (!timelineReady) {
        onNotify(t('时间线需要至少两条消息', 'Timeline needs at least two messages'))
        return
      }
      setTimelineOpen((open) => !open)
      setTimeAt(timelineEnd)
      setMemoryOpen(false)
      setMergeOpen(false)
      return
    }
    if (command.kind === 'merge') {
      setMergeOpen((open) => !open)
      setMemoryOpen(false)
      setTimelineOpen(false)
      return
    }
    if (command.kind === 'fit') {
      fitView()
      return
    }
    if (command.kind === 'reset') {
      resetLayout()
      return
    }
    if (command.kind === 'offline-clear') {
      setSimulatedOffline(new Set())
      setImpactIds(null)
      onNotify(t('已结束掉线演习', 'Offline drill cleared'))
      return
    }
    if (command.kind === 'focus') {
      focusRepo(command.code)
      return
    }
    if (command.kind === 'impact') {
      if (!focusRepo(command.code)) return
      const result = computeImpactForCode(command.code)
      setImpactIds(result.ids)
      onNotify(
        t(
          `${command.code} 影响 ${result.steps} 个步骤、${result.contracts} 个契约`,
          `${command.code} impacts ${result.steps} steps and ${result.contracts} contracts`,
        ),
      )
      return
    }
    if (command.kind === 'whatif') {
      if (!focusRepo(command.code)) return
      setSimulatedOffline((current) => {
        const next = new Set(current)
        next.add(command.code)
        return next
      })
      onNotify(
        t(
          `演习：${command.code} 模拟掉线，仅本地推演`,
          `Drill: ${command.code} simulated offline, local only`,
        ),
      )
      return
    }
    if (command.kind === 'link') {
      if (busy) {
        onNotify(t('当前有操作进行中', 'Another action is in progress'))
        return
      }
      const fromId = `repo:${command.from}`
      const toId = `repo:${command.to}`
      if (!model.nodes.some((node) => node.id === fromId) || !model.nodes.some((node) => node.id === toId)) {
        onNotify(t('连接失败：仓库不在当前星图', 'Link failed: repository not in this graph'))
        return
      }
      try {
        await onCreateRelation(command.from, command.to, command.relation)
        onNotify(
          t(`${command.from} → ${command.to} 已连接`, `Linked ${command.from} → ${command.to}`),
          command.relation,
        )
      } catch (error) {
        onNotify(
          t('连接失败', 'Link failed'),
          error instanceof Error ? error.message : String(error),
        )
      }
    }
  }

  const copyText = async (text: string, successMessage: string) => {
    try {
      await navigator.clipboard.writeText(text)
      onNotify(successMessage)
      return true
    } catch {
      onNotify(t('复制失败，请手动选择文本', 'Copy failed; select the text manually'))
      return false
    }
  }

  const requestReview = async () => {
    if (!reviewTarget || reviewBusy) return
    if (reviewTarget.result.crossReview.state === 'reviewing') return
    setReviewBusy(true)
    try {
      await onRequestReview(reviewTarget.id)
    } finally {
      setReviewBusy(false)
    }
  }

  const saveFlakyFinding = async (test: TestCaseSummary, repoCode: string) => {
    if (triageBusyId) return
    setTriageBusyId(test.id)
    try {
      const draft = flakyMemoryDraft(test, repoCode, locale)
      await onCreateMemory({
        kind: 'finding',
        title: draft.title,
        body: draft.body,
        ownerProjectCode: repoCode,
        state: 'open',
      })
    } finally {
      setTriageBusyId(null)
    }
  }

  const toWorld = (clientX: number, clientY: number): Point => {
    const rect = viewportRef.current?.getBoundingClientRect()
    if (!rect) return { x: 0, y: 0 }
    const current = viewportStateRef.current
    return {
      x: (clientX - rect.left - current.tx) / current.scale,
      y: (clientY - rect.top - current.ty) / current.scale,
    }
  }

  const handleViewportPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    const target = event.target as HTMLElement
    if (target.closest('.wr-nx-node, .wr-nx-core, .wr-nx-edge-hit, .wr-nx-inspector, .wr-nx-memory-panel, .wr-nx-merge-panel, .wr-nx-command, .wr-nx-timeline, .wr-nx-hud, .wr-nx-layers, .wr-nx-toolbar, .wr-nx-minimap, .wr-nx-linkmenu, .wr-nx-link-hint, .wr-nx-sim-bar')) {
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
    setSelectedEdgeId(null)
  }

  const handleViewportPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (linkSource) setCursor(toWorld(event.clientX, event.clientY))
    const pan = panRef.current
    if (!pan || pan.pointerId !== event.pointerId) return
    setViewport((current) => ({
      ...current,
      tx: pan.tx + (event.clientX - pan.startX),
      ty: pan.ty + (event.clientY - pan.startY),
    }))
  }

  const handleViewportPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (panRef.current?.pointerId === event.pointerId) {
      panRef.current = null
      setIsPanning(false)
    }
  }

  const handleViewportClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement
    if (target.closest('.wr-nx-node, .wr-nx-core, .wr-nx-edge-hit, .wr-nx-inspector, .wr-nx-memory-panel, .wr-nx-merge-panel, .wr-nx-command, .wr-nx-timeline, .wr-nx-hud, .wr-nx-layers, .wr-nx-toolbar, .wr-nx-minimap, .wr-nx-linkmenu, .wr-nx-link-hint, .wr-nx-sim-bar')) {
      return
    }
    setSelectedId(null)
    setSelectedEdgeId(null)
  }

  const handleNodePointerDown = (
    event: ReactPointerEvent<HTMLDivElement>,
    node: NexusNode,
  ) => {
    if (event.button !== 0 || linkMode) return
    event.stopPropagation()
    const point = positionsRef.current[node.id]
    if (!point) return
    dragRef.current = {
      id: node.id,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      origin: point,
      moved: false,
    }
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  const handleNodePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    const dx = (event.clientX - drag.startX) / viewportStateRef.current.scale
    const dy = (event.clientY - drag.startY) / viewportStateRef.current.scale
    if (Math.hypot(dx, dy) > 3) drag.moved = true
    const next = {
      x: clamp(drag.origin.x + dx, 80, WORLD.width - 80),
      y: clamp(drag.origin.y + dy, 80, WORLD.height - 80),
    }
    setPositions((current) => ({ ...current, [drag.id]: next }))
  }

  const handleNodePointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    dragRef.current = null
    suppressClickRef.current = drag.moved
    if (drag.moved) {
      writePositions(storageKey, positionsRef.current)
    }
  }

  const selectNode = (node: NexusNode) => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false
      return
    }
    if (linkMode) {
      if (node.kind !== 'repo') {
        onNotify(t('只能连接两个仓库', 'Connect two repositories'))
        return
      }
      if (!linkSource) {
        setLinkSource(node.id)
        return
      }
      if (linkSource === node.id) {
        setLinkSource(null)
        return
      }
      setLinkPrompt({ fromId: linkSource, toId: node.id })
      return
    }
    setSelectedId(node.id)
    setSelectedEdgeId(null)
    setMemoryOpen(false)
  }

  const resolveRepoCode = (nodeId: string | undefined) => {
    if (!nodeId) return ''
    const node = model.nodes.find((candidate) => candidate.id === nodeId)
    return node?.code?.toUpperCase() ?? ''
  }

  const closeLinking = () => {
    setLinkMode(false)
    setLinkSource(null)
    setLinkPrompt(null)
    setCursor(null)
  }

  const applyRelation = async (type: RelationType) => {
    if (!linkPrompt) return
    const from = resolveRepoCode(linkPrompt.fromId)
    const to = resolveRepoCode(linkPrompt.toId)
    if (!from || !to) return
    setLinkBusy(true)
    try {
      await onCreateRelation(from, to, type)
      closeLinking()
    } finally {
      setLinkBusy(false)
    }
  }

  const applySchedule = async () => {
    if (!linkPrompt) return
    const from = resolveRepoCode(linkPrompt.fromId)
    const to = resolveRepoCode(linkPrompt.toId)
    const fromThread = snapshot.threads.find(
      (thread) => thread.projectCode.toUpperCase() === from,
    )
    const toThread = snapshot.threads.find(
      (thread) => thread.projectCode.toUpperCase() === to,
    )
    if (!fromThread || !toThread) {
      onNotify(t('这两个仓库还没有可排程的会话', 'No schedulable threads for these repositories'))
      return
    }
    setLinkBusy(true)
    try {
      await onCreateScheduleEdge(fromThread.id, toThread.id)
      closeLinking()
    } finally {
      setLinkBusy(false)
    }
  }

  const removeSelectedEdge = async () => {
    if (!selectedEdge) return
    if (selectedEdge.relation?.source === 'human') {
      await onDeleteRelation(selectedEdge.relation.id)
      setSelectedEdgeId(null)
      return
    }
    if (selectedEdge.schedule) {
      await onDeleteScheduleEdge(selectedEdge.schedule.id)
      setSelectedEdgeId(null)
    }
  }

  const submitMemory = async () => {
    const title = memoryTitle.trim()
    if (!title || memorySaving) return
    setMemorySaving(true)
    try {
      await onCreateMemory({
        kind: memoryKind,
        title,
        body: memoryBody.trim() || undefined,
        ownerProjectCode: memoryOwner || undefined,
        state:
          memoryKind === 'question' || memoryKind === 'hypothesis' ? 'open' : 'confirmed',
      })
      setMemoryTitle('')
      setMemoryBody('')
      setMemoryOwner('')
    } finally {
      setMemorySaving(false)
    }
  }

  const memoryKindOptions: Array<{
    value: MissionMemoryKind
    zh: string
    en: string
  }> = [
    { value: 'fact', zh: '事实', en: 'Fact' },
    { value: 'decision', zh: '决策', en: 'Decision' },
    { value: 'constraint', zh: '约束', en: 'Constraint' },
    { value: 'question', zh: '未知数', en: 'Open question' },
    { value: 'hypothesis', zh: '假设', en: 'Hypothesis' },
    { value: 'finding', zh: '发现', en: 'Finding' },
  ]

  const minimapViewport = useMemo(() => {
    const current = viewport
    const x = -current.tx / current.scale
    const y = -current.ty / current.scale
    const width = stageSize.width / current.scale
    const height = stageSize.height / current.scale
    return { x, y, width, height }
  }, [stageSize, viewport])

  const renderNodeBody = (node: NexusNode) => {
    if (node.kind === 'repo') {
      const portrait = agentPortrait(
        agents.find((agent) => agent.id === (node.run?.agentId ?? node.thread?.agentId ?? node.project?.agentId))?.id,
      )
      const agent = agents.find(
        (candidate) =>
          candidate.id === (node.run?.agentId ?? node.thread?.agentId ?? node.project?.agentId),
      )
      return (
        <>
          <div className="wr-nx-repo__head">
            <span className={`wr-nx-repo__avatar ${agent ? `is-${agent.accent}` : ''}`}>
              {portrait ? (
                <img src={portrait} alt="" loading="lazy" />
              ) : (
                <span className="mono">{node.code?.slice(0, 2)}</span>
              )}
              <i className={`wr-dot wr-dot--${node.tone}`} aria-hidden="true" />
            </span>
            <span className="wr-nx-repo__code mono">{node.code}</span>
            <span className="wr-nx-repo__engine mono">{node.engine}</span>
          </div>
          <div className="wr-nx-repo__name">{node.title}</div>
          <div className="wr-nx-repo__activity">{node.activity}</div>
          <div className="wr-nx-repo__foot">
            <span>{node.stateLabel}</span>
            <span className="mono">{node.badges?.[1] ?? ''}</span>
          </div>
          {typeof node.progress === 'number' && node.progress > 0 ? (
            <span className="wr-nx-repo__progress">
              <i style={{ width: `${node.progress}%` }} />
            </span>
          ) : null}
        </>
      )
    }
    if (node.kind === 'core') {
      return (
        <>
          <span className="wr-nx-core__halo" aria-hidden="true" />
          <span className="wr-nx-core__ring" aria-hidden="true" />
          <img src="/art/coordinator-core.png" alt="" className="wr-nx-core__img" />
          <span className="wr-nx-core__title">{node.title}</span>
          <span className="wr-nx-core__state">{node.subtitle}</span>
          {pulseKey ? <span key={pulseKey} className="wr-nx-core__pulse" aria-hidden="true" /> : null}
        </>
      )
    }
    const Icon =
      node.kind === 'step'
        ? Activity
        : node.kind === 'interface'
          ? GitBranch
          : node.kind === 'decision'
            ? AlertTriangle
            : node.kind === 'analysis'
              ? Microscope
              : node.kind === 'verification'
                ? ShieldCheck
                : node.kind === 'tests'
                  ? FlaskConical
                  : node.kind === 'memory'
                    ? node.memory?.kind === 'question'
                      ? HelpCircle
                      : node.memory?.kind === 'hypothesis'
                        ? Lightbulb
                        : BookOpen
                    : FileText
    return (
      <>
        <span className="wr-nx-chip__icon">
          <Icon size={12} />
        </span>
        <span className="wr-nx-chip__copy">
          <strong>{node.title}</strong>
          <span>{node.subtitle || node.stateLabel}</span>
        </span>
        <span className="wr-nx-chip__state">{node.stateLabel}</span>
      </>
    )
  }

  const renderInspector = () => {
    if (selectedEdge) {
      const canDelete =
        selectedEdge.relation?.source === 'human' || Boolean(selectedEdge.schedule)
      return (
        <>
          <header className="wr-nx-inspector__head">
            <div>
              <span className="mono-label">
                {t('连接', 'Connection')} · {edgeKindLabel(selectedEdge.kind, locale)}
              </span>
              <h3>{selectedEdge.label ?? edgeKindLabel(selectedEdge.kind, locale)}</h3>
            </div>
            <button
              type="button"
              className="wr-icon-btn wr-icon-btn--sm"
              onClick={() => setSelectedEdgeId(null)}
              aria-label={t('关闭', 'Close')}
            >
              <X size={14} />
            </button>
          </header>
          <div className="wr-nx-inspector__body">
            <div className="wr-nx-inspector__route mono">
              {nodeById.get(selectedEdge.from)?.code ?? selectedEdge.from}
              <ChevronRight size={12} />
              {nodeById.get(selectedEdge.to)?.code ?? selectedEdge.to}
            </div>
            {selectedEdge.detail ? (
              <p className="wr-nx-inspector__copy">{selectedEdge.detail}</p>
            ) : null}
            {selectedEdge.relation ? (
              <div className="wr-nx-inspector__facts">
                <span>{t('来源', 'Source')}</span>
                <strong>
                  {selectedEdge.relation.source === 'human'
                    ? t('人工绘制', 'Human')
                    : selectedEdge.relation.source}
                </strong>
                <span>{t('状态', 'State')}</span>
                <strong>{selectedEdge.relation.state}</strong>
                <span>{t('置信度', 'Confidence')}</span>
                <strong>{Math.round(selectedEdge.relation.confidence * 100)}%</strong>
              </div>
            ) : null}
            {selectedEdge.schedule ? (
              <div className="wr-nx-inspector__facts">
                <span>{t('门禁', 'Gate')}</span>
                <strong>{selectedEdge.schedule.gate}</strong>
                <span>{t('状态', 'State')}</span>
                <strong>{selectedEdge.schedule.state}</strong>
                {selectedEdge.schedule.handoffTitle ? (
                  <>
                    <span>{t('交接', 'Handoff')}</span>
                    <strong>{selectedEdge.schedule.handoffTitle}</strong>
                  </>
                ) : null}
              </div>
            ) : null}
            {selectedEdge.kind === 'relation' || selectedEdge.kind === 'schedule' ? (
              <div className="wr-nx-inspector__block">
                <span className="mono-label">{t('What-if 演习', 'What-if drill')}</span>
                <button
                  type="button"
                  className={`button button--ghost button--sm ${
                    simulatedCuts.has(selectedEdge.id) ? 'is-active' : ''
                  }`}
                  onClick={() => {
                    setSimulatedCuts((current) => {
                      const next = new Set(current)
                      if (next.has(selectedEdge.id)) next.delete(selectedEdge.id)
                      else next.add(selectedEdge.id)
                      return next
                    })
                    setImpactIds(null)
                  }}
                >
                  {simulatedCuts.has(selectedEdge.id) ? (
                    <RefreshCw size={12} />
                  ) : (
                    <Link2 size={12} />
                  )}
                  {simulatedCuts.has(selectedEdge.id)
                    ? t('恢复这条连接', 'Restore connection')
                    : t('模拟断开', 'Simulate cut')}
                </button>
                <p className="muted" style={{ fontSize: 10.5 }}>
                  {t(
                    '只在本机推演，不写数据库；断开后影响面会按剩余连接重新计算。',
                    'Local drill only; nothing is written. The blast radius recomputes from the remaining links.',
                  )}
                </p>
              </div>
            ) : null}
            {canDelete ? (
              <button
                type="button"
                className="button button--danger button--sm"
                disabled={busy}
                onClick={() => void removeSelectedEdge()}
              >
                <Trash2 size={12} />
                {t('断开这条连接', 'Remove connection')}
              </button>
            ) : (
              <p className="muted" style={{ fontSize: 12 }}>
                {t('这条连接由协调内核或接口契约维护。', 'Maintained by the coordinator or contract.')}
              </p>
            )}
          </div>
        </>
      )
    }
    if (!selectedNode) return null
    const node = selectedNode
    return (
      <>
        <header className="wr-nx-inspector__head">
          <div>
            <span className="mono-label">
              {nodeKindLabel(node.kind, locale)}
              {node.code ? ` · ${node.code}` : ''}
            </span>
            <h3>{node.title}</h3>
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
        <div className="wr-nx-inspector__body">
          <div className="wr-nx-inspector__status">
            <span className={`wr-dot wr-dot--${node.tone}`} />
            <span>{node.stateLabel}</span>
            {node.badges?.filter(Boolean).map((badge) => (
              <span key={badge} className="chip">
                {badge}
              </span>
            ))}
          </div>

          {node.kind === 'repo' ? (
            <>
              <p className="wr-nx-inspector__copy">{node.activity}</p>
              <div className="wr-nx-inspector__facts">
                <span>{t('引擎', 'Engine')}</span>
                <strong>{node.engine}</strong>
                <span>{t('分支', 'Branch')}</span>
                <strong className="mono">{node.run?.branch ?? node.thread?.branch ?? '—'}</strong>
                <span>{t('改动', 'Changes')}</span>
                <strong className="mono">
                  +{node.evidence?.insertions ?? node.run?.evidence.insertions ?? 0}/-
                  {node.evidence?.deletions ?? node.run?.evidence.deletions ?? 0}
                </strong>
                <span>{t('测试', 'Tests')}</span>
                <strong className="mono">
                  {node.evidence?.testsPassed ?? node.run?.evidence.testsPassed ?? 0}{' '}
                  {t('通过', 'passed')}
                  {(node.evidence?.testsFailed ?? node.run?.evidence.testsFailed ?? 0) > 0
                    ? ` · ${node.evidence?.testsFailed ?? node.run?.evidence.testsFailed} ${t('失败', 'failed')}`
                    : ''}
                </strong>
              </div>
              {(() => {
                const conflictByPath = new Map(
                  (mergeCar?.files ?? []).map((file) => [file.path, file.otherRepos]),
                )
                const files = (
                  node.evidence?.diffFiles.length
                    ? node.evidence.diffFiles
                    : (mergeCar?.files ?? [])
                ).map((file) => ({
                  ...file,
                  otherRepos: conflictByPath.get(file.path) ?? [],
                }))
                if (files.length === 0) return null
                return (
                  <div className="wr-nx-inspector__block">
                    <span className="mono-label">{t('改动文件', 'Changed files')}</span>
                    <ul className="wr-nx-file-list">
                      {files.slice(0, 10).map((file) => (
                        <li key={file.path} className={file.otherRepos.length > 0 ? 'is-conflict' : ''}>
                          <span className="mono">{file.path}</span>
                          {file.otherRepos.length > 0 ? (
                            <em className="wr-nx-file-conflict mono">
                              × {file.otherRepos.join('/')}
                            </em>
                          ) : (
                            <em className="mono">
                              +{file.additions}/-{file.deletions}
                            </em>
                          )}
                        </li>
                      ))}
                    </ul>
                  </div>
                )
              })()}
              {mergeCar ? (
                <div className="wr-nx-inspector__block">
                  <span className="mono-label">{t('合并列车', 'Merge train')}</span>
                  <div className="wr-nx-merge-brief">
                    <span className={`wr-dot wr-dot--${
                      mergeCar.status === 'ready'
                        ? 'done'
                        : mergeCar.status === 'blocked'
                          ? 'danger'
                          : mergeCar.status === 'idle'
                            ? 'idle'
                            : 'warn'
                    }`} />
                    <strong>{mergeStatusLabel(mergeCar.status, locale)}</strong>
                    <span className="mono">#{mergeCar.order}</span>
                    <button
                      type="button"
                      className="text-button"
                      onClick={() => {
                        setMergeOpen(true)
                        setMemoryOpen(false)
                        setTimelineOpen(false)
                      }}
                    >
                      {t('查看整列车', 'Open train')}
                      <ChevronRight size={11} />
                    </button>
                  </div>
                  {mergeCar.blockers.length > 0 ? (
                    <ul className="wr-nx-merge-car__blockers">
                      {mergeCar.blockers.slice(0, 3).map((blocker, index) => (
                        <li key={`${blocker.type}-${blocker.label}-${index}`}>
                          <AlertTriangle size={10} />
                          {mergeBlockerLabel(blocker, locale)}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              ) : null}
              {reviewTarget ? (
                <div className="wr-nx-inspector__block">
                  <span className="mono-label">{t('异构审查', 'Heterogeneous review')}</span>
                  <div className="wr-nx-inspector__actions">
                    <button
                      type="button"
                      className="button button--ghost button--sm"
                      disabled={busy || reviewBusy || reviewInFlight}
                      onClick={() => void requestReview()}
                      title={t(
                        '交给另一个引擎做对抗式审查',
                        'Send to a different harness for adversarial review',
                      )}
                    >
                      {reviewBusy || reviewInFlight ? (
                        <RefreshCw size={12} className="spin" />
                      ) : (
                        <ShieldAlert size={12} />
                      )}
                      {reviewInFlight
                        ? t('审查中', 'Reviewing')
                        : t('对抗审查', 'Challenge review')}
                    </button>
                    <span className="mono-label">
                      {reviewInFlight
                        ? t(
                            `由 ${reviewTarget.result.crossReview.reviewer} 审查中`,
                            `Reviewing with ${reviewTarget.result.crossReview.reviewer}`,
                          )
                        : `${reviewTarget.harness} · ${plainState(reviewTarget.state, locale)}`}
                    </span>
                  </div>
                </div>
              ) : null}
              {mergeCar && mergeCar.interfaces.length > 0 ? (
                <div className="wr-nx-inspector__block">
                  <span className="mono-label">{t('接口影响', 'Contract impact')}</span>
                  <div className="wr-nx-iface-refs">
                    {mergeCar.interfaces.slice(0, 6).map((iface) => (
                      <button
                        key={`${iface.id}-${iface.role}`}
                        type="button"
                        onClick={() => {
                          setSelectedId(`iface:${iface.id}`)
                          setSelectedEdgeId(null)
                          setContractPlanId(null)
                        }}
                      >
                        <GitBranch size={11} />
                        <span>{iface.topic}</span>
                        <em className="mono">
                          {iface.role === 'producer' ? t('生产', 'producer') : t('消费', 'consumer')} ·{' '}
                          {iface.peerCode} · {iface.state}
                        </em>
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}
              {repoContractCount > 0 || fieldImpactLoading ? (
                <div className="wr-nx-inspector__block">
                  <div className="wr-nx-field-impact__head">
                    <span className="mono-label">
                      {t('字段级契约影响', 'Field-level contract impact')}
                    </span>
                    {fieldImpactLoading ? (
                      <span className="mono-label">
                        <RefreshCw size={11} className="spin" />
                        {t('读取改动', 'Reading diff')}
                      </span>
                    ) : fieldImpacts.length > 0 ? (
                      <button
                        type="button"
                        className="text-button"
                        onClick={() =>
                          void copyText(
                            fieldImpactSummary(fieldImpacts, node.code!, locale),
                            t('字段影响已复制', 'Field impact copied'),
                          )
                        }
                      >
                        <Copy size={11} />
                        {t('复制', 'Copy')}
                      </button>
                    ) : null}
                  </div>
                  {fieldImpacts.length > 0 ? (
                    <ul className="wr-nx-field-impact">
                      {fieldImpacts.map((fieldImpact) => (
                        <li key={fieldImpact.interfaceId} className={`is-${fieldImpact.severity}`}>
                          <div className="wr-nx-field-impact__title">
                            <button
                              type="button"
                              className="text-button"
                              onClick={() => {
                                setSelectedId(`iface:${fieldImpact.interfaceId}`)
                                setSelectedEdgeId(null)
                                setContractPlanId(null)
                              }}
                            >
                              {fieldImpact.topic}
                            </button>
                            <span
                              className={`pill ${
                                fieldImpact.severity === 'high'
                                  ? 'pill--danger'
                                  : fieldImpact.severity === 'medium'
                                    ? 'pill--warn'
                                    : 'pill--ok'
                              }`}
                            >
                              {fieldImpact.role === 'producer'
                                ? t('生产', 'producer')
                                : fieldImpact.role === 'consumer'
                                  ? t('消费', 'consumer')
                                  : t('归属', 'owner')}
                            </span>
                          </div>
                          <div className="wr-nx-field-impact__fields">
                            {fieldImpact.touched.length > 0 ? (
                              fieldImpact.touched.slice(0, 10).map((field) => (
                                <code key={field} className="is-touched">
                                  {field}
                                </code>
                              ))
                            ) : (
                              <span className="muted">
                                {fieldImpact.contractFileTouched
                                  ? t('契约文件有改动，但未命中声明字段', 'Contract file changed; no declared field matched')
                                  : t('最近改动未触及声明字段', 'Latest diff does not touch declared fields')}
                              </span>
                            )}
                          </div>
                          <small className="wr-nx-field-impact__note">
                            {fieldImpact.touched.length > 0
                              ? t(
                                  `${fieldImpact.touched.length}/${fieldImpact.fields.length} 个字段出现在改动中 · ${fieldImpact.state}`,
                                  `${fieldImpact.touched.length}/${fieldImpact.fields.length} fields in diff · ${fieldImpact.state}`,
                                )
                              : t(`契约状态 ${fieldImpact.state}`, `Contract state ${fieldImpact.state}`)}
                          </small>
                        </li>
                      ))}
                    </ul>
                  ) : !fieldImpactLoading ? (
                    <p className="muted">
                      {t('未发现可解析的契约字段。', 'No parseable contract fields found.')}
                    </p>
                  ) : null}
                </div>
              ) : null}
              {node.analysis ? (
                <div className="wr-nx-inspector__block">
                  <span className="mono-label">{t('侦察摘要', 'Recon summary')}</span>
                  <p>{node.analysis.summary}</p>
                  {node.analysis.risks.length ? (
                    <div className="wr-nx-inspector__tags">
                      {node.analysis.risks.slice(0, 4).map((risk) => (
                        <span key={risk} className="pill pill--warn">
                          {risk}
                        </span>
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : null}
              {impact ? (
                <div className="wr-nx-inspector__block">
                  <span className="mono-label">{t('影响面雷达', 'Blast radius')}</span>
                  <div className="wr-nx-impact-grid">
                    <span><strong>{impact.repos}</strong>{t('下游仓库', 'repos')}</span>
                    <span><strong>{impact.steps}</strong>{t('受阻步骤', 'steps')}</span>
                    <span><strong>{impact.contracts}</strong>{t('关联契约', 'contracts')}</span>
                    <span><strong>{impact.decisions}</strong>{t('待裁决', 'decisions')}</span>
                  </div>
                  <div className="wr-nx-impact-actions">
                    <button
                      type="button"
                      className={`button button--ghost button--sm ${impactIds ? 'is-active' : ''}`}
                      onClick={() =>
                        setImpactIds((current) => (current ? null : impact.ids))
                      }
                    >
                      <Radar size={13} />
                      {impactIds ? t('退出影响面', 'Clear impact view') : t('突出影响面', 'Highlight radius')}
                    </button>
                    <button
                      type="button"
                      className={`button button--ghost button--sm ${simulatedOffline.has(node.code!.toUpperCase()) ? 'is-simulated' : ''}`}
                      onClick={() =>
                        setSimulatedOffline((current) => {
                          const next = new Set(current)
                          const code = node.code!.toUpperCase()
                          if (next.has(code)) next.delete(code)
                          else next.add(code)
                          return next
                        })
                      }
                    >
                      <ShieldAlert size={13} />
                      {simulatedOffline.has(node.code!.toUpperCase())
                        ? t('恢复在线', 'Bring online')
                        : t('模拟掉线', 'Simulate offline')}
                    </button>
                  </div>
                  {simulatedOffline.has(node.code!.toUpperCase()) ? (
                    <p className="wr-nx-sim-note">
                      {t('仅本地推演，不写数据库。', 'Local simulation only; nothing is written.')}
                    </p>
                  ) : null}
                </div>
              ) : null}
              <div className="wr-nx-inspector__actions">
                <button
                  type="button"
                  className="button button--primary button--sm"
                  onClick={() => node.code && onSelectRepo(node.code)}
                >
                  <ScanEye size={13} />
                  {t('打开节点详情', 'Open repo inspector')}
                </button>
                <button
                  type="button"
                  className="button button--ghost button--sm"
                  onClick={() => node.code && onOpenRepoChat(node.code)}
                >
                  <MessageSquare size={13} />
                  {t('单独对话', 'Repo chat')}
                </button>
                <button
                  type="button"
                  className="button button--ghost button--sm"
                  onClick={onOpenCoordinator}
                >
                  <Network size={13} />
                  {t('看整体方案', 'Plan')}
                </button>
              </div>
            </>
          ) : null}

          {node.kind === 'core' ? (
            <>
              <p className="wr-nx-inspector__copy">
                {scopedSnapshot.plan?.summary ??
                  t('协调中枢负责分发、对齐和验收，不直接写代码。', 'The coordinator routes work; it does not write code.')}
              </p>
              <div className="wr-nx-inspector__actions">
                <button type="button" className="button button--primary button--sm" onClick={onOpenCoordinator}>
                  <Network size={13} />
                  {t('打开协调方案', 'Open plan')}
                </button>
                <button type="button" className="button button--ghost button--sm" onClick={onOpenMessages}>
                  <MessageSquare size={13} />
                  {t('全部消息', 'Messages')}
                </button>
              </div>
            </>
          ) : null}

          {node.kind === 'step' && node.step ? (
            <>
              <p className="wr-nx-inspector__copy">{node.step.description || node.step.title}</p>
              <div className="wr-nx-inspector__facts">
                <span>{t('所属仓库', 'Repository')}</span>
                <strong className="mono">{node.step.projectCode}</strong>
                <span>{t('验收状态', 'Acceptance')}</span>
                <strong>{node.step.acceptanceState}</strong>
                <span>{t('进度', 'Progress')}</span>
                <strong>{node.step.progress}%</strong>
              </div>
              {node.step.acceptanceChecks.length ? (
                <div className="wr-nx-inspector__block">
                  <span className="mono-label">{t('验收清单', 'Acceptance checks')}</span>
                  <ul className="wr-nx-check-list">
                    {node.step.acceptanceChecks.map((check) => (
                      <li key={check.label} className={`is-${check.state}`}>
                        {check.state === 'passed' ? <Check size={12} /> : <CircleDot size={12} />}
                        <span>{check.label}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
              <button type="button" className="button button--ghost button--sm" onClick={onOpenCoordinator}>
                <Activity size={13} />
                {t('在方案中处理', 'Handle in plan')}
              </button>
            </>
          ) : null}

          {node.kind === 'interface' && node.iface ? (
            <>
              <p className="wr-nx-inspector__copy">{node.iface.proposal}</p>
              <div className="wr-nx-inspector__facts">
                <span>{t('Owner', 'Owner')}</span>
                <strong className="mono">{node.iface.ownerProjectCode}</strong>
                <span>{t('版本', 'Version')}</span>
                <strong>v{node.iface.version}</strong>
                <span>{t('校验和', 'Checksum')}</span>
                <strong className="mono">{node.iface.contractChecksum.slice(0, 12)}</strong>
              </div>
              {node.iface.contractContent ? (
                <pre className="wr-nx-contract">{node.iface.contractContent}</pre>
              ) : null}
              <div className="wr-nx-contract-tools">
                <button
                  type="button"
                  className="button button--ghost button--sm"
                  onClick={() => {
                    setContractPlanCopied(false)
                    setContractPlanId((current) =>
                      current === node.iface!.id ? null : node.iface!.id,
                    )
                  }}
                >
                  <TestTube2 size={13} />
                  {contractPlanId === node.iface.id
                    ? t('收起测试计划', 'Hide test plan')
                    : t('生成契约测试', 'Generate contract tests')}
                </button>
              </div>
              {contractPlan && contractPlan.interfaceId === node.iface.id ? (
                <div className="wr-nx-contract-plan">
                  <div className="wr-nx-contract-plan__head">
                    <span className="mono-label">{t('契约测试计划', 'Contract test plan')}</span>
                    <button
                      type="button"
                      className="text-button"
                      onClick={() => {
                        void copyText(
                          contractPlan.markdown,
                          t('测试计划已复制', 'Test plan copied'),
                        ).then((copied) => {
                          if (copied) setContractPlanCopied(true)
                        })
                      }}
                    >
                      {contractPlanCopied ? <Check size={11} /> : <Copy size={11} />}
                      {contractPlanCopied ? t('已复制', 'Copied') : t('复制', 'Copy')}
                    </button>
                  </div>
                  <ul className="wr-nx-contract-cases">
                    {contractPlan.cases.map((testCase) => (
                      <li key={testCase.id} className={`is-${testCase.kind}`}>
                        <ListChecks size={11} />
                        <div>
                          <strong>{testCase.name}</strong>
                          <span>{testCase.detail}</span>
                        </div>
                      </li>
                    ))}
                  </ul>
                  <pre className="wr-nx-contract wr-nx-contract--plan">{contractPlan.markdown}</pre>
                  <button
                    type="button"
                    className="button button--secondary button--sm"
                    disabled={busy || contractSaving}
                    onClick={() => {
                      setContractSaving(true)
                      void onCreateMemory({
                        kind: 'finding',
                        title: contractPlan.title,
                        body: contractPlan.cases
                          .map((testCase) => `- ${testCase.name}: ${testCase.detail}`)
                          .join('\n'),
                        ownerProjectCode: node.iface!.ownerProjectCode,
                        state: 'confirmed',
                      })
                        .then(() =>
                          onNotify(
                            t('测试计划已写入任务记忆', 'Test plan saved to mission memory'),
                          ),
                        )
                        .catch((error: unknown) =>
                          onNotify(
                            t('写入记忆失败', 'Unable to save memory'),
                            error instanceof Error ? error.message : String(error),
                          ),
                        )
                        .finally(() => setContractSaving(false))
                    }}
                  >
                    {contractSaving ? <RefreshCw size={12} className="spin" /> : <Brain size={12} />}
                    {t('写入任务记忆', 'Save to memory')}
                  </button>
                </div>
              ) : null}
              {node.iface.state !== 'frozen' && node.iface.contractChecksum ? (
                <button
                  type="button"
                  className="button button--secondary button--sm"
                  disabled={busy}
                  onClick={() => onFreezeInterface(node.iface!.id)}
                >
                  <Snowflake size={13} />
                  {t('锁定契约', 'Freeze contract')}
                </button>
              ) : null}
            </>
          ) : null}

          {node.kind === 'decision' ? (
            <>
              <p className="wr-nx-inspector__copy">
                {node.decision?.reason ??
                  node.approval?.rationale ??
                  node.escalation?.body ??
                  node.subtitle}
              </p>
              <div className="wr-nx-inspector__facts">
                <span>{t('类型', 'Type')}</span>
                <strong>
                  {node.decision?.category ??
                    (node.approval ? 'approval' : node.escalation ? 'escalation' : 'decision')}
                </strong>
                {node.decision ? (
                  <>
                    <span>{t('来源', 'Source')}</span>
                    <strong>{node.decision.source}</strong>
                    <span>{t('置信度', 'Confidence')}</span>
                    <strong>{Math.round(node.decision.confidence * 100)}%</strong>
                  </>
                ) : null}
              </div>
              <button type="button" className="button button--primary button--sm" onClick={onOpenDecisions}>
                <AlertTriangle size={13} />
                {t('去裁决', 'Decide now')}
              </button>
            </>
          ) : null}

          {node.kind === 'analysis' && node.analysis ? (
            <>
              <p className="wr-nx-inspector__copy">{node.analysis.summary}</p>
              <div className="wr-nx-inspector__facts">
                <span>{t('参与', 'Involved')}</span>
                <strong>{node.analysis.involved ? t('是', 'Yes') : t('否', 'No')}</strong>
                <span>{t('置信度', 'Confidence')}</span>
                <strong>{node.analysis.confidence}</strong>
                <span>{t('状态', 'State')}</span>
                <strong>{node.analysis.state}</strong>
              </div>
              {node.analysis.scope.length ? (
                <div className="wr-nx-inspector__tags">
                  {node.analysis.scope.slice(0, 6).map((scope) => (
                    <span key={scope} className="chip">{scope}</span>
                  ))}
                </div>
              ) : null}
              {node.analysis.questions.length ? (
                <div className="wr-nx-inspector__block">
                  <span className="mono-label">{t('待确认', 'Open questions')}</span>
                  <ul className="wr-nx-note-list">
                    {node.analysis.questions.slice(0, 4).map((question) => (
                      <li key={question}>{question}</li>
                    ))}
                  </ul>
                </div>
              ) : null}
              <button
                type="button"
                className="button button--ghost button--sm"
                onClick={() => node.projectCode && onSelectRepo(node.projectCode)}
              >
                <ScanEye size={13} />
                {t('查看仓库详情', 'Open repo')}
              </button>
            </>
          ) : null}

          {node.kind === 'verification' && node.verification ? (
            <>
              <p className="wr-nx-inspector__copy">{node.verification.summary}</p>
              <ul className="wr-nx-check-list">
                {node.verification.checks.map((check) => (
                  <li key={check.label} className={`is-${check.state}`}>
                    {check.state === 'passed' ? <Check size={12} /> : <Clock size={12} />}
                    <span>{check.label}</span>
                    {check.detail ? <em>{check.detail}</em> : null}
                  </li>
                ))}
              </ul>
              {node.projectCode ? (
                <button
                  type="button"
                  className="button button--ghost button--sm"
                  onClick={() => onSelectRepo(node.projectCode!)}
                >
                  <ScanEye size={13} />
                  {t('查看仓库详情', 'Open repo')}
                </button>
              ) : null}
            </>
          ) : null}

          {node.kind === 'tests' && node.tests ? (
            <>
              <div className="wr-nx-inspector__facts">
                <span>{t('测试项', 'Tests')}</span>
                <strong>{node.tests.length}</strong>
                <span>{t('通过', 'Passed')}</span>
                <strong>{node.tests.filter((test) => test.status === 'passed').length}</strong>
                <span>{t('失败', 'Failed')}</span>
                <strong>{node.tests.filter((test) => test.status === 'failed').length}</strong>
                <span>{t('跳过', 'Skipped')}</span>
                <strong>{node.tests.filter((test) => test.status === 'skipped').length}</strong>
                <span>{t('不稳定', 'Flaky')}</span>
                <strong>{node.tests.filter((test) => test.flaky).length}</strong>
              </div>
              {(() => {
                const flakyTests = node.tests.filter((test) => test.flaky)
                if (flakyTests.length === 0) return null
                return (
                  <div className="wr-nx-inspector__block">
                    <span className="mono-label">{t('Flaky 分诊', 'Flaky triage')}</span>
                    <ul className="wr-nx-flaky-list">
                      {flakyTests.slice(0, 6).map((test) => {
                        const triage = triageFlakyTest(test.errorTrace)
                        const pillClass =
                          triage.tone === 'danger'
                            ? 'pill--danger'
                            : triage.tone === 'warn'
                              ? 'pill--warn'
                              : ''
                        return (
                          <li key={`${test.id}-triage`}>
                            <div className="wr-nx-flaky-list__head">
                              <strong>{test.name}</strong>
                              <span className={`pill ${pillClass}`}>
                                {locale === 'zh' ? triage.label : triage.labelEn}
                              </span>
                            </div>
                            <em className="mono">
                              {test.suite} · {test.passes} {t('次通过', 'pass')} /{' '}
                              {test.failures} {t('次失败', 'fail')}
                            </em>
                            <p>{locale === 'zh' ? triage.reason : triage.reasonEn}</p>
                            <small>
                              {locale === 'zh' ? triage.suggestion : triage.suggestionEn}
                            </small>
                            {test.errorTrace ? (
                              <code>{test.errorTrace.slice(0, 220)}</code>
                            ) : null}
                            <button
                              type="button"
                              className="text-button"
                              disabled={busy || triageBusyId !== null || !node.projectCode}
                              onClick={() =>
                                node.projectCode &&
                                void saveFlakyFinding(test, node.projectCode)
                              }
                            >
                              {triageBusyId === test.id ? (
                                <RefreshCw size={11} className="spin" />
                              ) : (
                                <Brain size={11} />
                              )}
                              {t('记入任务记忆', 'Save to mission memory')}
                            </button>
                          </li>
                        )
                      })}
                    </ul>
                  </div>
                )
              })()}
              <div className="wr-nx-inspector__block">
                <span className="mono-label">{t('最近测试结果', 'Latest test results')}</span>
                <ul className="wr-nx-test-list">
                  {node.tests.slice(0, 24).map((test) => (
                    <li key={test.id} className={`is-${test.status}`}>
                      {test.status === 'passed' ? (
                        <CheckCircle2 size={12} />
                      ) : test.status === 'failed' ? (
                        <XCircle size={12} />
                      ) : (
                        <CircleDot size={12} />
                      )}
                      <span>
                        <strong>{test.name}</strong>
                        <em className="mono">
                          {test.suite} · {test.durationMs}ms · {test.runs} runs
                        </em>
                        {test.flaky ? (
                          <small className="is-flaky">
                            {t('不稳定：', 'Flaky: ')}
                            {test.passes} {t('次通过', 'pass')} / {test.failures} {t('次失败', 'fail')}
                          </small>
                        ) : null}
                        {test.errorTrace ? <small>{test.errorTrace.slice(0, 180)}</small> : null}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
              {node.projectCode ? (
                <button
                  type="button"
                  className="button button--ghost button--sm"
                  onClick={() => onSelectRepo(node.projectCode!)}
                >
                  <ScanEye size={13} />
                  {t('查看仓库详情', 'Open repo')}
                </button>
              ) : null}
            </>
          ) : null}

          {node.kind === 'memory' && node.memory ? (
            <>
              <div className="wr-nx-inspector__facts">
                <span>{t('类型', 'Kind')}</span>
                <strong>{node.memory.kind}</strong>
                <span>{t('状态', 'State')}</span>
                <strong>{node.memory.state}</strong>
                <span>{t('来源', 'Source')}</span>
                <strong>{node.memory.source}</strong>
                <span>{t('置信度', 'Confidence')}</span>
                <strong>{Math.round(node.memory.confidence * 100)}%</strong>
                {node.memory.ownerProjectCode ? (
                  <>
                    <span>{t('归属', 'Owner')}</span>
                    <strong className="mono">{node.memory.ownerProjectCode}</strong>
                  </>
                ) : null}
              </div>
              {node.memory.body ? (
                <p className="wr-nx-inspector__copy">{node.memory.body}</p>
              ) : null}
              <div className="wr-nx-inspector__actions">
                {node.memory.state === 'open' ? (
                  <button
                    type="button"
                    className="button button--primary button--sm"
                    disabled={busy}
                    onClick={() =>
                      void onUpdateMemory(node.memory!.id, { state: 'confirmed' })
                    }
                  >
                    <Check size={13} />
                    {t('确认', 'Confirm')}
                  </button>
                ) : null}
                {node.memory.state !== 'resolved' ? (
                  <button
                    type="button"
                    className="button button--secondary button--sm"
                    disabled={busy}
                    onClick={() =>
                      void onUpdateMemory(node.memory!.id, { state: 'resolved' })
                    }
                  >
                    <CheckCircle2 size={13} />
                    {t('已解决', 'Resolve')}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="button button--ghost button--sm"
                  disabled={busy}
                  onClick={() =>
                    void onUpdateMemory(node.memory!.id, { pinned: !node.memory!.pinned })
                  }
                >
                  {node.memory.pinned ? <PinOff size={13} /> : <Pin size={13} />}
                  {node.memory.pinned ? t('取消置顶', 'Unpin') : t('置顶', 'Pin')}
                </button>
                <button
                  type="button"
                  className="button button--danger button--sm"
                  disabled={busy}
                  onClick={() => void onDeleteMemory(node.memory!.id)}
                >
                  <Trash2 size={13} />
                  {t('删除', 'Delete')}
                </button>
              </div>
            </>
          ) : null}

          {node.kind === 'evidence' && node.evidence ? (
            <>
              <div className="wr-nx-inspector__facts">
                <span>{t('文件', 'Files')}</span>
                <strong>{node.evidence.files}</strong>
                <span>{t('增删', 'Lines')}</span>
                <strong className="mono">+{node.evidence.insertions}/-{node.evidence.deletions}</strong>
                <span>{t('测试', 'Tests')}</span>
                <strong>
                  {node.evidence.testsPassed} {t('通过', 'passed')} · {node.evidence.testsFailed}{' '}
                  {t('失败', 'failed')}
                </strong>
              </div>
              {node.evidence.artifacts.length ? (
                <div className="wr-nx-inspector__block">
                  <span className="mono-label">{t('产物', 'Artifacts')}</span>
                  <ul className="wr-nx-artifact-list">
                    {node.evidence.artifacts.slice(0, 8).map((artifact) => (
                      <li key={artifact.id}>
                        <FileText size={12} />
                        <span>{artifact.name}</span>
                        <em className="mono">{artifact.kind} · {artifact.size}</em>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
              {node.projectCode ? (
                <button
                  type="button"
                  className="button button--ghost button--sm"
                  onClick={() => onSelectRepo(node.projectCode!)}
                >
                  <ScanEye size={13} />
                  {t('查看仓库详情', 'Open repo')}
                </button>
              ) : null}
            </>
          ) : null}

          {selectedRelations.length > 0 ? (
            <div className="wr-nx-inspector__block">
              <span className="mono-label">{t('关联节点', 'Connected')}</span>
              <div className="wr-nx-related">
                {selectedRelations.slice(0, 10).map((edge) => {
                  const otherId = edge.from === node.id ? edge.to : edge.from
                  const other = nodeById.get(otherId)
                  if (!other) return null
                  return (
                    <button
                      key={edge.id}
                      type="button"
                      className="wr-nx-related__item"
                      onClick={() => {
                        setSelectedId(other.id)
                        setSelectedEdgeId(null)
                      }}
                    >
                      <span className={`wr-dot wr-dot--${other.tone}`} />
                      <span>{other.title}</span>
                      <em>{edgeKindLabel(edge.kind, locale)}</em>
                    </button>
                  )
                })}
              </div>
            </div>
          ) : null}

          {node.kind === 'repo' && node.code ? (
            <button
              type="button"
              className={`button button--ghost button--sm ${activeRepoCode === node.code ? 'is-active' : ''}`}
              onClick={() => onSelectRepo(node.code!)}
            >
              <Bot size={13} />
              {t('完整运行详情', 'Full run detail')}
            </button>
          ) : null}
        </div>
      </>
    )
  }

  const nodeClass = (node: NexusNode) => {
    const classes = ['wr-nx-node', `wr-nx-node--${node.kind}`, `is-${node.tone}`]
    if (node.kind === 'core') classes.push('wr-nx-core')
    if (selectedId === node.id) classes.push('is-selected')
    if (selectedId && relatedIds.has(node.id) && selectedId !== node.id) classes.push('is-related')
    if (selectedId && !relatedIds.has(node.id)) classes.push('is-dim')
    if (!selectedId && hoverId && relatedIds.has(node.id) && hoverId !== node.id) classes.push('is-related')
    if (!selectedId && hoverId && !relatedIds.has(node.id)) classes.push('is-dim')
    if (linkSource === node.id) classes.push('is-link-source')
    if (linkMode && node.kind === 'repo') classes.push('is-linkable')
    if (activeRepoCode && node.code === activeRepoCode) classes.push('is-active-repo')
    if (impactIds) {
      classes.push(impactIds.has(node.id) ? 'is-related' : 'is-dim')
    }
    if (node.kind === 'repo' && simulatedOffline.has(node.code?.toUpperCase() ?? '')) {
      classes.push('is-simulated')
    }
    if (simulatedImpact) {
      classes.push(simulatedImpact.ids.has(node.id) ? 'is-simulated-impact' : 'is-dim')
    }
    return classes.join(' ')
  }

  const edgeClass = (edge: NexusEdge) => {
    const classes = ['wr-nx-edge', `is-${edge.kind}`, `is-${edge.tone}`]
    if (selectedEdgeId === edge.id) classes.push('is-selected')
    if (simulatedCuts.has(edge.id)) classes.push('is-simulated-cut')
    if (
      (selectedId && (edge.from === selectedId || edge.to === selectedId)) ||
      (hoverId && (edge.from === hoverId || edge.to === hoverId))
    ) {
      classes.push('is-hot')
    } else if (selectedId || hoverId) {
      classes.push('is-dim')
    }
    if (impactIds) {
      classes.push(
        impactIds.has(edge.from) || impactIds.has(edge.to) ? 'is-hot' : 'is-dim',
      )
    }
    if (simulatedImpact) {
      classes.push(
        simulatedImpact.ids.has(edge.from) || simulatedImpact.ids.has(edge.to)
          ? 'is-simulated-impact'
          : 'is-dim',
      )
    }
    return classes.join(' ')
  }

  const renderEdgePath = (edge: NexusEdge) => {
    const from = positions[edge.from]
    const to = positions[edge.to]
    if (!from || !to) return null
    const dx = to.x - from.x
    const dy = to.y - from.y
    const length = Math.hypot(dx, dy) || 1
    const nx = -dy / length
    const ny = dx / length
    const bend = (hash(edge.id) % 2 === 0 ? 1 : -1) * Math.min(120, 28 + length * 0.08)
    const cx = (from.x + to.x) / 2 + nx * bend
    const cy = (from.y + to.y) / 2 + ny * bend
    const d = `M ${from.x} ${from.y} Q ${cx} ${cy} ${to.x} ${to.y}`
    const labelX = from.x * 0.25 + cx * 0.5 + to.x * 0.25
    const labelY = from.y * 0.25 + cy * 0.5 + to.y * 0.25
    const showLabel =
      Boolean(edge.label) &&
      ['relation', 'schedule', 'decision', 'flow', 'depends', 'verify'].includes(edge.kind)
    const focusState =
      (selectedId && (edge.from === selectedId || edge.to === selectedId)) ||
      (hoverId && (edge.from === hoverId || edge.to === hoverId))
        ? 'is-hot'
        : selectedId || hoverId
          ? 'is-dim'
          : ''
    return (
      <g key={edge.id}>
        <path d={d} className={edgeClass(edge)} />
        <path
          d={d}
          className="wr-nx-edge-hit"
          data-edge-id={edge.id}
          onClick={(event) => {
            event.stopPropagation()
            setSelectedEdgeId(edge.id)
            setSelectedId(null)
          }}
        />
        {showLabel ? (
          <text x={labelX} y={labelY} className={`wr-nx-edge-label ${focusState}`}>
            {edge.label}
            {simulatedCuts.has(edge.id)
              ? locale === 'zh'
                ? ' · 演习断开'
                : ' · drill cut'
              : ''}
          </text>
        ) : null}
      </g>
    )
  }

  const previewPoint = linkSource ? positions[linkSource] : null

  return (
    <div className="wr-nexus" ref={stageRef}>
      <div
        className={`wr-nexus__viewport ${isPanning ? 'is-panning' : ''} ${linkMode ? 'is-linking' : ''}`}
        ref={viewportRef}
        onPointerDown={handleViewportPointerDown}
        onPointerMove={handleViewportPointerMove}
        onPointerUp={handleViewportPointerUp}
        onPointerCancel={handleViewportPointerUp}
        onClick={handleViewportClick}
      >
        <div
          className={`wr-nexus__world ${
            viewport.scale < 0.55 ? 'is-far' : viewport.scale < 0.95 ? 'is-mid' : 'is-near'
          }`}
          style={{
            transform: `translate(${viewport.tx}px, ${viewport.ty}px) scale(${viewport.scale})`,
          }}
        >
          <svg
            className="wr-nexus__svg"
            viewBox={`0 0 ${WORLD.width} ${WORLD.height}`}
            aria-hidden="true"
          >
            <defs>
              <filter id="wr-nx-glow" x="-40%" y="-40%" width="180%" height="180%">
                <feGaussianBlur stdDeviation="4" result="blur" />
                <feMerge>
                  <feMergeNode in="blur" />
                  <feMergeNode in="SourceGraphic" />
                </feMerge>
              </filter>
              <linearGradient id="wr-nx-flow" x1="0" y1="0" x2="1" y2="0">
                <stop offset="0%" stopColor="var(--accent-cyan)" stopOpacity="0" />
                <stop offset="50%" stopColor="var(--accent-cyan)" stopOpacity="0.8" />
                <stop offset="100%" stopColor="var(--accent-violet)" stopOpacity="0" />
              </linearGradient>
            </defs>
            {visibleEdges.map(renderEdgePath)}
            {previewPoint && cursor ? (
              <path
                className="wr-nx-edge-preview"
                d={`M ${previewPoint.x} ${previewPoint.y} L ${cursor.x} ${cursor.y}`}
              />
            ) : null}
          </svg>

          {renderedNodes.map((node) => {
            const point = positions[node.id]
            if (!point) return null
            if (node.kind === 'core') {
              return (
                <div
                  key={node.id}
                  className={nodeClass(node)}
                  style={{ left: point.x, top: point.y }}
                  role="button"
                  tabIndex={0}
                  onPointerDown={(event) => handleNodePointerDown(event, node)}
                  onPointerMove={handleNodePointerMove}
                  onPointerUp={handleNodePointerUp}
                  onPointerCancel={handleNodePointerUp}
                  onClick={() => selectNode(node)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault()
                      selectNode(node)
                    }
                  }}
                  onMouseEnter={() => setHoverId(node.id)}
                  onMouseLeave={() => setHoverId(null)}
                >
                  {renderNodeBody(node)}
                </div>
              )
            }
            return (
              <div
                key={node.id}
                className={nodeClass(node)}
                style={{ left: point.x, top: point.y }}
                role="button"
                tabIndex={0}
                onPointerDown={(event) => handleNodePointerDown(event, node)}
                onPointerMove={handleNodePointerMove}
                onPointerUp={handleNodePointerUp}
                onPointerCancel={handleNodePointerUp}
                onClick={() => selectNode(node)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault()
                    selectNode(node)
                  }
                }}
                onMouseEnter={() => setHoverId(node.id)}
                onMouseLeave={() => setHoverId(null)}
              >
                {node.kind === 'repo' ? (
                  <span className="wr-nx-node__handle" aria-hidden="true">
                    <MousePointer2 size={9} />
                  </span>
                ) : null}
                {renderNodeBody(node)}
              </div>
            )
          })}
        </div>

        <div className="wr-nx-hud">
          <div className="wr-nx-hud__badge">
            <span className={`wr-dot ${timeAt !== null ? 'wr-dot--warn' : 'wr-dot--live'}`} />
            <span className="mono">NEXUS</span>
            <span>
              {timeAt !== null
                ? t('历史快照', 'History snapshot')
                : t('任务全景', 'Mission graph')}
            </span>
          </div>
          <div className="wr-nx-hud__stats">
            <span><strong>{stats.repos}</strong> {t('仓库', 'repos')}</span>
            <span><strong>{stats.active}</strong> {t('活跃', 'active')}</span>
            <span><strong>{stats.stepsDone}/{stats.stepsTotal}</strong> {t('步骤', 'steps')}</span>
            <span><strong>{stats.decisions}</strong> {t('待裁决', 'decisions')}</span>
            <span><strong>{openQuestionCount}</strong> {t('未知数', 'unknowns')}</span>
            {stats.testMatrices > 0 ? (
              <span><strong>{stats.testMatrices}</strong> {t('测试矩阵', 'test sets')}</span>
            ) : stats.tests > 0 ? (
              <span><strong>{stats.tests}</strong> {t('测试通过', 'tests')}</span>
            ) : null}
            {hiddenNodeCount > 0 ? (
              <span title={t('为保证流畅已折叠次要节点，点击仓库查看详情', 'Minor nodes are collapsed for performance; open a repo for details')}>
                <strong>{hiddenNodeCount}</strong> {t('已折叠', 'collapsed')}
              </span>
            ) : null}
          </div>
        </div>

        {simulatedOffline.size > 0 || simulatedCuts.size > 0 ? (
          <div className="wr-nx-sim-bar">
            <ShieldAlert size={13} />
            <span>
              {simulatedOffline.size > 0
                ? t(
                    `演习：${simulatedOffline.size} 个仓库掉线，${simulatedCuts.size} 条连接断开${
                      simulatedImpact ? `，${simulatedImpact.steps} 个步骤受影响` : ''
                    }`,
                    `Drill: ${simulatedOffline.size} offline, ${simulatedCuts.size} cut${
                      simulatedImpact ? `, ${simulatedImpact.steps} steps impacted` : ''
                    }`,
                  )
                : t(
                    `演习：${simulatedCuts.size} 条连接断开`,
                    `Drill: ${simulatedCuts.size} connection cut`,
                  )}
            </span>
            <button
              type="button"
              className="text-button"
              onClick={() => {
                setSimulatedOffline(new Set())
                setSimulatedCuts(new Set())
                setImpactIds(null)
              }}
            >
              {t('结束推演', 'End drill')}
            </button>
          </div>
        ) : null}

        <div className="wr-nx-layers">
          <span className="wr-nx-layers__title">
            <Layers size={12} />
            {t('信息层', 'Layers')}
          </span>
          <div className="wr-nx-presets">
            <button
              type="button"
              className="wr-nx-preset is-all"
              onClick={() =>
                setLayers({
                  structure: true,
                  execution: true,
                  contracts: true,
                  risks: true,
                  recon: true,
                  verify: true,
                  tests: true,
                  evidence: true,
                  memory: true,
                  flow: true,
                })
              }
            >
              {t('全景', 'All')}
            </button>
            <button
              type="button"
              className="wr-nx-preset"
              onClick={() =>
                setLayers({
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
                })
              }
            >
              {t('开发', 'Build')}
            </button>
            <button
              type="button"
              className="wr-nx-preset"
              onClick={() =>
                setLayers({
                  structure: true,
                  execution: false,
                  contracts: false,
                  risks: true,
                  recon: true,
                  verify: false,
                  tests: false,
                  evidence: false,
                  memory: true,
                  flow: true,
                })
              }
            >
              {t('调查', 'Recon')}
            </button>
            <button
              type="button"
              className="wr-nx-preset"
              onClick={() =>
                setLayers({
                  structure: true,
                  execution: true,
                  contracts: true,
                  risks: true,
                  recon: false,
                  verify: true,
                  tests: true,
                  evidence: true,
                  memory: false,
                  flow: false,
                })
              }
            >
              {t('测试', 'Test')}
            </button>
          </div>
          {(
            [
              ['structure', t('结构', 'Structure'), Network],
              ['execution', t('执行', 'Execution'), Activity],
              ['contracts', t('接口', 'Contracts'), GitBranch],
              ['recon', t('侦察', 'Recon'), Microscope],
              ['verify', t('验证', 'Verify'), ShieldCheck],
              ['tests', t('测试', 'Tests'), FlaskConical],
              ['evidence', t('证据', 'Evidence'), FileText],
              ['memory', t('记忆', 'Memory'), Brain],
              ['risks', t('风险', 'Risks'), AlertTriangle],
              ['flow', t('消息', 'Messages'), MessageSquare],
            ] as const
          ).map(([key, label, Icon]) => (
            <button
              key={key}
              type="button"
              className={`wr-nx-layer ${layers[key] ? 'is-on' : ''}`}
              onClick={() => setLayers((current) => ({ ...current, [key]: !current[key] }))}
              title={`${label} · ${layerCounts[key]}`}
            >
              <Icon size={11} />
              <span>{label}</span>
              <em className="mono">{layerCounts[key]}</em>
            </button>
          ))}
        </div>

        <div className="wr-nx-toolbar">
          <button
            type="button"
            className={`wr-nx-tool ${commandOpen ? 'is-active' : ''}`}
            onClick={() => {
              setCommandOpen(true)
              setCommandFeedback(null)
            }}
            title={t('打开指令面板（快捷键 /）', 'Open command palette (/)')}
          >
            <Terminal size={14} />
            <span>{t('指令', 'Command')}</span>
          </button>
          <button
            type="button"
            className={`wr-nx-tool ${mergeOpen ? 'is-active' : ''}`}
            onClick={() => {
              setMergeOpen((open) => !open)
              setMemoryOpen(false)
              setTimelineOpen(false)
              setSelectedId(null)
              setSelectedEdgeId(null)
            }}
            title={t('合并列车：按依赖查看仓库合并顺序与冲突', 'Merge train: merge order, gates and file conflicts')}
          >
            <GitMerge size={14} />
            <span>{t('列车', 'Train')}</span>
            {mergeTrain.blocked > 0 ? (
              <em className="wr-nx-tool__badge mono">{mergeTrain.blocked}</em>
            ) : null}
          </button>
          <button
            type="button"
            className={`wr-nx-tool ${memoryOpen ? 'is-active' : ''}`}
            onClick={() => {
              setMemoryOpen((open) => !open)
              setMergeOpen(false)
              setSelectedId(null)
              setSelectedEdgeId(null)
            }}
            title={t('打开任务记忆与未知数看板', 'Open mission memory & unknowns')}
          >
            <Brain size={14} />
            <span>{t('记忆', 'Memory')}</span>
            {memoryActive.length > 0 ? (
              <em className="wr-nx-tool__badge mono">{memoryActive.length}</em>
            ) : null}
          </button>
          <button
            type="button"
            className={`wr-nx-tool ${timelineOpen ? 'is-active' : ''}`}
            disabled={!timelineReady}
            onClick={() => {
              setTimelineOpen((open) => !open)
              setTimeAt(timelineReady ? timelineEnd : null)
              setMemoryOpen(false)
              setMergeOpen(false)
            }}
            title={t('时间刮擦：回看当时的节点与边', 'Time scrub: replay the graph at an earlier moment')}
          >
            <Clock size={14} />
            <span>{t('时间线', 'Timeline')}</span>
          </button>
          <button
            type="button"
            className={`wr-nx-tool ${linkMode ? 'is-active' : ''}`}
            onClick={() => {
              if (linkMode) closeLinking()
              else {
                setLinkMode(true)
                setLinkSource(selectedNode?.kind === 'repo' ? selectedNode.id : null)
                setSelectedEdgeId(null)
                setMemoryOpen(false)
                setMergeOpen(false)
              }
            }}
            title={t('连接两个仓库', 'Connect repositories')}
          >
            <Link2 size={14} />
            <span>{t('关联', 'Link')}</span>
          </button>
          <button type="button" className="wr-nx-tool" onClick={() => zoomBy(1.18)} title={t('放大', 'Zoom in')}>
            <ZoomIn size={14} />
          </button>
          <button type="button" className="wr-nx-tool" onClick={() => zoomBy(1 / 1.18)} title={t('缩小', 'Zoom out')}>
            <ZoomOut size={14} />
          </button>
          <button type="button" className="wr-nx-tool" onClick={fitView} title={t('适应画布', 'Fit')}>
            <Maximize2 size={14} />
          </button>
          <button type="button" className="wr-nx-tool" onClick={resetLayout} title={t('重置布局', 'Reset layout')}>
            <RotateCcw size={14} />
          </button>
        </div>

        {commandOpen ? (
          <div className="wr-nx-command" onClick={(event) => event.stopPropagation()}>
            <div className="wr-nx-command__bar">
              <Terminal size={14} />
              <input
                ref={commandInputRef}
                value={commandValue}
                onChange={(event) => {
                  setCommandValue(event.target.value)
                  setCommandFeedback(null)
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    void runCommand(commandValue)
                  }
                  if (event.key === 'Escape') {
                    event.preventDefault()
                    setCommandOpen(false)
                  }
                }}
                placeholder={t(
                  '输入指令，例如 /impact API、/merge、/focus WEB…',
                  'Type a command, e.g. /impact API, /merge, /focus WEB…',
                )}
                aria-label={t('星图指令', 'Nexus command')}
              />
              <kbd>ESC</kbd>
            </div>
            {commandFeedback ? (
              <p className="wr-nx-command__feedback">{commandFeedback}</p>
            ) : null}
            <div className="wr-nx-command__suggestions">
              {NEXUS_COMMAND_SUGGESTIONS.map((suggestion) => (
                <button
                  key={suggestion.command}
                  type="button"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    setCommandValue(suggestion.command)
                    void runCommand(suggestion.command)
                  }}
                >
                  <code>{suggestion.command}</code>
                  <span>{locale === 'zh' ? suggestion.zh : suggestion.en}</span>
                </button>
              ))}
            </div>
          </div>
        ) : null}

        {mergeOpen ? (
          <aside className="wr-nx-merge-panel" onClick={(event) => event.stopPropagation()}>
            <header className="wr-nx-merge-panel__head">
              <div>
                <span className="mono-label">{t('只读推演', 'Read-only plan')}</span>
                <h3>{t('合并列车', 'Merge train')}</h3>
              </div>
              <button
                type="button"
                className="wr-icon-btn wr-icon-btn--sm"
                onClick={() => setMergeOpen(false)}
                aria-label={t('关闭', 'Close')}
              >
                <X size={14} />
              </button>
            </header>
            <div className="wr-nx-merge-panel__summary">
              <span><strong>{mergeTrain.ready}</strong> {t('可合并', 'ready')}</span>
              <span><strong>{mergeTrain.review}</strong> {t('待验收', 'review')}</span>
              <span><strong>{mergeTrain.blocked}</strong> {t('受阻', 'blocked')}</span>
              <span><strong>{mergeTrain.conflicts}</strong> {t('文件冲突', 'conflicts')}</span>
              <span><strong>{mergeTrain.contractGates}</strong> {t('契约门禁', 'gates')}</span>
            </div>
            <div className="wr-nx-merge-panel__list">
              {mergeTrain.cars.length === 0 ? (
                <p className="wr-nx-memory-panel__empty">
                  {t(
                    '还没有可编排的仓库。等任务计划生成后，列车会按依赖自动排队。',
                    'No repositories to line up yet. Once a plan exists, cars queue by dependency.',
                  )}
                </p>
              ) : null}
              {mergeTrain.cars.map((car) => (
                <article className={`wr-nx-merge-car is-${car.status}`} key={car.repoCode}>
                  <span className="wr-nx-merge-car__order mono">{String(car.order).padStart(2, '0')}</span>
                  <div className="wr-nx-merge-car__body">
                    <header>
                      <strong className="mono">{car.repoCode}</strong>
                      <span
                        className={`pill ${
                          car.status === 'ready'
                            ? 'pill--ok'
                            : car.status === 'blocked'
                              ? 'pill--danger'
                              : car.status === 'idle'
                                ? ''
                                : 'pill--warn'
                        }`}
                      >
                        {mergeStatusLabel(car.status, locale)}
                      </span>
                    </header>
                    {car.stepTitle ? <span className="wr-nx-merge-car__title">{car.stepTitle}</span> : null}
                    <div className="wr-nx-merge-car__meta mono">
                      {car.branch ? <span>{car.branch}</span> : null}
                      {car.commit ? <span>{car.commit.slice(0, 7)}</span> : null}
                      <span>{car.files.length} {t('文件', 'files')}</span>
                      <span>+{car.insertions}/-{car.deletions}</span>
                      {car.testsPassed + car.testsFailed > 0 ? (
                        <span>
                          {car.testsPassed}/{car.testsPassed + car.testsFailed} {t('测试', 'tests')}
                        </span>
                      ) : null}
                    </div>
                    {car.blockers.length > 0 ? (
                      <ul className="wr-nx-merge-car__blockers">
                        {car.blockers.slice(0, 4).map((blocker, index) => (
                          <li key={`${blocker.type}-${blocker.label}-${index}`}>
                            <AlertTriangle size={10} />
                            {mergeBlockerLabel(blocker, locale)}
                          </li>
                        ))}
                      </ul>
                    ) : null}
                    {car.files.some((file) => file.otherRepos.length > 0) ? (
                      <div className="wr-nx-merge-car__conflicts">
                        {car.files
                          .filter((file) => file.otherRepos.length > 0)
                          .slice(0, 5)
                          .map((file) => (
                            <div key={file.path}>
                              <span className="mono">{file.path}</span>
                              <em>{file.otherRepos.join(' / ')}</em>
                            </div>
                          ))}
                      </div>
                    ) : null}
                    {car.interfaces.length > 0 ? (
                      <div className="wr-nx-merge-car__contracts">
                        {car.interfaces.slice(0, 4).map((iface) => (
                          <button
                            key={`${iface.id}-${iface.role}`}
                            type="button"
                            className="wr-nx-merge-car__contract"
                            onClick={() => {
                              setSelectedId(`iface:${iface.id}`)
                              setSelectedEdgeId(null)
                              setMergeOpen(false)
                            }}
                          >
                            <GitBranch size={10} />
                            <span>{iface.topic}</span>
                            <em>{iface.role === 'producer' ? t('生产', 'producer') : t('消费', 'consumer')}</em>
                          </button>
                        ))}
                      </div>
                    ) : null}
                    <div className="wr-nx-merge-car__actions">
                      <button
                        type="button"
                        className="text-button"
                        onClick={() => {
                          focusRepo(car.repoCode)
                          setMergeOpen(false)
                        }}
                      >
                        <Focus size={11} />
                        {t('定位', 'Focus')}
                      </button>
                      <button
                        type="button"
                        className="text-button"
                        onClick={() => {
                          onSelectRepo(car.repoCode)
                          setMergeOpen(false)
                        }}
                      >
                        <ScanEye size={11} />
                        {t('仓库详情', 'Repo')}
                      </button>
                    </div>
                  </div>
                </article>
              ))}
            </div>
            <footer className="wr-nx-merge-panel__foot">
              {t(
                '列车顺序来自计划依赖、排程门禁和契约状态；文件冲突按最近一次运行的 Diff 计算。',
                'Order comes from plan dependencies, schedule gates and contracts. Conflicts come from the latest diff per repo.',
              )}
            </footer>
          </aside>
        ) : null}

        {memoryOpen ? (
          <aside className="wr-nx-memory-panel" onClick={(event) => event.stopPropagation()}>
            <header className="wr-nx-memory-panel__head">
              <div>
                <span className="mono-label">{t('共享黑板', 'Shared blackboard')}</span>
                <h3>{t('任务记忆与未知数', 'Mission memory & unknowns')}</h3>
              </div>
              <button
                type="button"
                className="wr-icon-btn wr-icon-btn--sm"
                onClick={() => setMemoryOpen(false)}
                aria-label={t('关闭', 'Close')}
              >
                <X size={14} />
              </button>
            </header>
            <div className="wr-nx-memory-panel__summary">
              <span><strong>{memoryActive.length}</strong> {t('活跃', 'active')}</span>
              <span><strong>{openQuestionCount}</strong> {t('未知数', 'questions')}</span>
              <span><strong>{memoryEntries.length}</strong> {t('全部', 'total')}</span>
              <div className="wr-nx-memory-filter">
                <button
                  type="button"
                  className={memoryFilter === 'active' ? 'is-active' : ''}
                  onClick={() => setMemoryFilter('active')}
                >
                  {t('活跃', 'Active')}
                </button>
                <button
                  type="button"
                  className={memoryFilter === 'all' ? 'is-active' : ''}
                  onClick={() => setMemoryFilter('all')}
                >
                  {t('全部', 'All')}
                </button>
              </div>
            </div>
            <div className="wr-nx-memory-panel__list">
              {memoryVisible.length === 0 ? (
                <p className="wr-nx-memory-panel__empty">
                  {t(
                    '还没有记忆。把事实、决策、约束或未知数写下来，所有仓库回合都会围绕同一份上下文协作。',
                    'No memory yet. Record facts, decisions, constraints or open questions so every repository works from one context.',
                  )}
                </p>
              ) : null}
              {memoryVisible.map((entry) => (
                <article className={`wr-nx-memory-card is-${entry.kind} is-${entry.state}`} key={entry.id}>
                  <header>
                    <span className="wr-nx-memory-card__kind">
                      {entry.kind === 'question' ? (
                        <HelpCircle size={12} />
                      ) : entry.kind === 'hypothesis' ? (
                        <Lightbulb size={12} />
                      ) : entry.kind === 'finding' ? (
                        <Microscope size={12} />
                      ) : (
                        <BookOpen size={12} />
                      )}
                      {memoryKindOptions.find((item) => item.value === entry.kind)?.[locale === 'zh' ? 'zh' : 'en']}
                    </span>
                    {entry.ownerProjectCode ? (
                      <span className="mono">{entry.ownerProjectCode}</span>
                    ) : null}
                    {entry.pinned ? <Pin size={11} /> : null}
                  </header>
                  <strong>{entry.title}</strong>
                  {entry.body ? <p>{entry.body}</p> : null}
                  <footer>
                    <span className={`pill ${entry.state === 'open' ? 'pill--warn' : 'pill--ok'}`}>
                      {entry.state === 'open'
                        ? t('待确认', 'Open')
                        : entry.state === 'confirmed'
                          ? t('已确认', 'Confirmed')
                          : entry.state === 'resolved'
                            ? t('已解决', 'Resolved')
                            : t('已忽略', 'Dismissed')}
                    </span>
                    <div>
                      {entry.state === 'open' ? (
                        <button
                          type="button"
                          className="text-button"
                          disabled={busy}
                          onClick={() => void onUpdateMemory(entry.id, { state: 'confirmed' })}
                        >
                          <Check size={11} />
                          {t('确认', 'Confirm')}
                        </button>
                      ) : null}
                      {entry.state !== 'resolved' ? (
                        <button
                          type="button"
                          className="text-button"
                          disabled={busy}
                          onClick={() => void onUpdateMemory(entry.id, { state: 'resolved' })}
                        >
                          <CheckCircle2 size={11} />
                          {t('解决', 'Resolve')}
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="text-button"
                        disabled={busy}
                        onClick={() => void onUpdateMemory(entry.id, { pinned: !entry.pinned })}
                      >
                        {entry.pinned ? <PinOff size={11} /> : <Pin size={11} />}
                      </button>
                      <button
                        type="button"
                        className="text-button"
                        disabled={busy}
                        onClick={() => void onDeleteMemory(entry.id)}
                      >
                        <Trash2 size={11} />
                      </button>
                    </div>
                  </footer>
                </article>
              ))}
            </div>
            <form
              className="wr-nx-memory-form"
              onSubmit={(event) => {
                event.preventDefault()
                void submitMemory()
              }}
            >
              <div className="wr-nx-memory-form__row">
                <select
                  className="input"
                  value={memoryKind}
                  onChange={(event) => setMemoryKind(event.target.value as MissionMemoryKind)}
                >
                  {memoryKindOptions.map((item) => (
                    <option key={item.value} value={item.value}>
                      {locale === 'zh' ? item.zh : item.en}
                    </option>
                  ))}
                </select>
                <select
                  className="input mono"
                  value={memoryOwner}
                  onChange={(event) => setMemoryOwner(event.target.value)}
                >
                  <option value="">{t('全局 / 协调中枢', 'Global / coordinator')}</option>
                  {repoCodes.map((code) => (
                    <option key={code} value={code}>{code}</option>
                  ))}
                </select>
              </div>
              <input
                className="input"
                value={memoryTitle}
                onChange={(event) => setMemoryTitle(event.target.value)}
                placeholder={t('一句话写清楚事实、决策或未知数…', 'One clear fact, decision or open question…')}
              />
              <textarea
                className="textarea"
                rows={2}
                value={memoryBody}
                onChange={(event) => setMemoryBody(event.target.value)}
                placeholder={t('补充证据、影响范围或需要谁确认…', 'Evidence, impact or who should confirm…')}
              />
              <button
                type="submit"
                className="button button--primary button--sm"
                disabled={memorySaving || !memoryTitle.trim()}
              >
                {memorySaving ? <RefreshCw size={12} className="spin" /> : <Plus size={12} />}
                {t('写入共享记忆', 'Add to memory')}
              </button>
            </form>
          </aside>
        ) : null}

        <div
          className="wr-nx-minimap"
          aria-hidden="true"
          onPointerDown={(event) => {
            event.stopPropagation()
            const rect = event.currentTarget.getBoundingClientRect()
            const wx = ((event.clientX - rect.left) / Math.max(1, rect.width)) * WORLD.width
            const wy = ((event.clientY - rect.top) / Math.max(1, rect.height)) * WORLD.height
            setViewport((current) => ({
              ...current,
              tx: stageSize.width / 2 - wx * current.scale,
              ty: stageSize.height / 2 - wy * current.scale,
            }))
          }}
        >
          <svg viewBox={`0 0 ${WORLD.width} ${WORLD.height}`} preserveAspectRatio="xMidYMid meet">
            {renderedNodes.map((node) => {
              const point = positions[node.id]
              if (!point) return null
              return (
                <circle
                  key={node.id}
                  cx={point.x}
                  cy={point.y}
                  r={node.kind === 'core' ? 34 : node.kind === 'repo' ? 24 : 14}
                  className={`wr-nx-minimap__dot is-${node.tone}`}
                />
              )
            })}
            <rect
              x={minimapViewport.x}
              y={minimapViewport.y}
              width={Math.max(20, minimapViewport.width)}
              height={Math.max(20, minimapViewport.height)}
              className="wr-nx-minimap__view"
            />
          </svg>
          <span className="mono">{Math.round(viewport.scale * 100)}%</span>
        </div>

        {timelineOpen && timelineReady ? (
          <div className="wr-nx-timeline" onClick={(event) => event.stopPropagation()}>
            <Clock size={13} />
            <span className="mono wr-nx-timeline__clock">
              {formatClock(new Date(timeAt ?? timelineEnd))}
            </span>
            <input
              type="range"
              min={timelineStart}
              max={timelineEnd}
              step={1000}
              value={timeAt ?? timelineEnd}
              onChange={(event) => setTimeAt(Number(event.target.value))}
              aria-label={t('时间线位置', 'Timeline position')}
            />
            <button
              type="button"
              className={`wr-nx-timeline__live ${timeAt === null ? 'is-active' : ''}`}
              onClick={() => setTimeAt(null)}
            >
              {t('实时', 'Live')}
            </button>
            <button
              type="button"
              className="wr-icon-btn wr-icon-btn--sm"
              onClick={() => {
                setTimelineOpen(false)
                setTimeAt(null)
              }}
              aria-label={t('关闭时间线', 'Close timeline')}
            >
              <X size={13} />
            </button>
          </div>
        ) : null}

        {linkMode ? (
          <div className={`wr-nx-link-hint ${linkSource ? 'is-source' : ''}`}>
            <Link2 size={13} />
            <span>
              {linkSource
                ? t('再点一个仓库建立连接，Esc 取消', 'Pick a target repository · Esc to cancel')
                : t('先点一个仓库作为起点，或拖动节点', 'Pick a source repository · or drag nodes')}
            </span>
            {linkSource ? (
              <button type="button" className="text-button" onClick={() => setLinkSource(null)}>
                {t('重选', 'Reset')}
              </button>
            ) : null}
          </div>
        ) : null}

        {linkPrompt ? (
          <div className="wr-nx-linkmenu" onClick={(event) => event.stopPropagation()}>
            <div className="wr-nx-linkmenu__head">
              <span className="mono-label">{t('建立连接', 'Create connection')}</span>
              <strong className="mono">
                {resolveRepoCode(linkPrompt.fromId)} → {resolveRepoCode(linkPrompt.toId)}
              </strong>
            </div>
            <div className="wr-nx-linkmenu__grid">
              {(['hierarchy', 'authority', 'dependency', 'interface'] as RelationType[]).map((type) => (
                <button
                  key={type}
                  type="button"
                  className="wr-nx-linkmenu__item"
                  disabled={linkBusy}
                  title={
                    type === 'hierarchy'
                      ? t('起点包含终点', 'Source contains target')
                      : type === 'authority'
                        ? t('起点指挥终点', 'Source directs target')
                        : type === 'dependency'
                          ? t('起点依赖终点提供成果', 'Source depends on target')
                          : t('双方共享一份接口约定', 'Both share one interface contract')
                  }
                  onClick={() => void applyRelation(type)}
                >
                  <RouteIcon type={type} />
                  <span>{locale === 'zh' ? RELATION_LABEL[type][0] : RELATION_LABEL[type][1]}</span>
                </button>
              ))}
              <button
                type="button"
                className="wr-nx-linkmenu__item is-schedule"
                disabled={linkBusy}
                title={t('起点完成前，终点不能开工', 'Target waits for source completion')}
                onClick={() => void applySchedule()}
              >
                <Activity size={13} />
                <span>{t('排程门禁', 'Schedule gate')}</span>
              </button>
            </div>
            <button type="button" className="text-button" onClick={closeLinking}>
              {t('取消', 'Cancel')}
            </button>
          </div>
        ) : null}

        {selectedNode || selectedEdge ? (
          <aside className="wr-nx-inspector" onClick={(event) => event.stopPropagation()}>
            {renderInspector()}
          </aside>
        ) : linkMode || timelineOpen ? null : (
          <div className="wr-nx-dockhint">
            <span><MousePointer2 size={12} /> {t('拖动节点 · 滚轮缩放 · 空白处平移', 'Drag nodes · wheel to zoom · drag canvas to pan')}</span>
            <span><Link2 size={12} /> {t('「关联」可手工建立仓库关系或排程边', 'Use Link to create relations or schedule gates')}</span>
            <span><Focus size={12} /> {t('点任意节点会浮出相关信息', 'Click any node to reveal its context')}</span>
          </div>
        )}
      </div>

      <div className="wr-nx-legend">
        <span><i className="is-live" />{t('进行中', 'Live')}</span>
        <span><i className="is-warn" />{t('等你确认', 'Waiting')}</span>
        <span><i className="is-done" />{t('完成', 'Done')}</span>
        <span><i className="is-danger" />{t('冲突 / 失败', 'Conflict')}</span>
        <span><i className="is-idle" />{t('待命', 'Idle')}</span>
      </div>
    </div>
  )
}

function RouteIcon({ type }: { type: RelationType }) {
  if (type === 'hierarchy') return <Boxes size={13} />
  if (type === 'authority') return <Cpu size={13} />
  if (type === 'dependency') return <GitBranch size={13} />
  return <Link2 size={13} />
}
