import { Fragment, useCallback, useEffect, useRef, type CSSProperties } from 'react'
import {
  Activity,
  AlertTriangle,
  BadgeCheck,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  FileText,
  FlaskConical,
  GitBranch,
  GitCompare,
  Info,
  Layers,
  Link as LinkIcon,
  List,
  Lock,
  Map as MapIcon,
  MessagesSquare,
  Network,
  Pencil,
  Route,
  ShieldCheck,
  Sparkles,
  Wrench,
  X,
  type LucideIcon,
} from 'lucide-react'
import type {
  ConversationProjection,
  DeliveryRevision,
  HarnessBinding,
  RunAttempt,
  WorkConversationPlanStep,
} from '../../types'
import { targetInitials } from '../types'
import type { StudioConversationView, StudioLens } from '../types'
import { useProjects, useStudio, useStudioActions } from '../store'
import { requestBenchFocus } from '../bench/benchFocus'
import { requestDiffFocus } from '../reviewNotesApi'
import {
  DecisionsSection,
  EmptyCard,
  LocalTime,
  ProjectChip,
  RunControls,
  SectionCard,
  ToneBadge,
} from './SharedBits'
import StarPanorama from './StarPanorama'
import {
  clearTeamSelection,
  projectNodeKey,
  selectTeamNode,
  useTeamSelection,
} from './teamSelection'
import {
  acceptanceStateLabel,
  acceptanceStateTone,
  accessLabel,
  activeAttempts,
  activeDelivery,
  attemptDuration,
  attemptOutcomeLabel,
  attemptOutcomeTone,
  attemptTitle,
  attemptsForNode,
  authorLabel,
  bindingForProject,
  changeEvidenceForAttempt,
  decisionActionLabel,
  deliveryGateBlockers,
  formatClock,
  formatDateTime,
  itemKindLabel,
  itemKindTone,
  itemProjectCode,
  jointStateLabel,
  jointStateTone,
  memberStateLabel,
  planProgress,
  projectNodeStatus,
  projectNodes,
  shortHash,
  shortId,
  sortedAttempts,
  sortedDeliveries,
  sortedDeliveryDecisions,
  sortedSteps,
  stepStateLabel,
  stepStateTone,
  stepsForProject,
  type ProjectLookup,
  type ProjectNode,
  type Tone,
} from './viewUtils'

const PRIMARY_BENCH_TABS = ['details', 'diff', 'file', 'trace', 'checks']

const LENS_OPTIONS: Array<{ key: StudioLens; label: string; Icon: LucideIcon }> = [
  { key: 'star', label: '星图', Icon: Network },
  { key: 'swarm', label: '蜂群泳道', Icon: Layers },
  { key: 'communication', label: '通信', Icon: MessagesSquare },
  { key: 'list', label: '列表', Icon: List },
]

type MxTone = 'idle' | 'active' | 'warn' | 'done'

function useInspectTeamNode(conversationId: string): (nodeKey: string) => void {
  const actions = useStudioActions()
  const benchOpen = useStudio((state) => state.benchOpen)
  const benchTab = useStudio((state) => state.benchTab)
  return useCallback(
    (nodeKey: string) => {
      selectTeamNode(conversationId, nodeKey)
      if (!benchOpen) actions.toggleBench(true)
      if (!PRIMARY_BENCH_TABS.includes(benchTab)) actions.setBenchTab('details')
    },
    [actions, benchOpen, benchTab, conversationId],
  )
}

function toMxTone(tone: Tone): MxTone {
  if (tone === 'active') return 'active'
  if (tone === 'ok') return 'done'
  if (tone === 'warn' || tone === 'error') return 'warn'
  return 'idle'
}

interface GateDisplay {
  tone: Tone
  mxTone: MxTone
  label: string
  detail: string
}

function gateDisplay(projection: ConversationProjection): GateDisplay {
  const delivery = activeDelivery(projection)
  const gate = projection.deliveryGate
  const gateBlockers = deliveryGateBlockers(gate)
  const joint = projection.jointTest
  if (!delivery) {
    return {
      tone: 'idle',
      mxTone: 'idle',
      label: '待交付',
      detail: `阶段 · ${projection.phaseLabel || projection.phase}`,
    }
  }
  if (delivery.state === 'accepted') {
    return { tone: 'ok', mxTone: 'done', label: '已签收', detail: `交付 v${delivery.revision}` }
  }
  if (delivery.state === 'rework_requested') {
    return { tone: 'warn', mxTone: 'warn', label: '已请求返工', detail: `交付 v${delivery.revision}` }
  }
  if (delivery.state === 'superseded') {
    return { tone: 'idle', mxTone: 'idle', label: '已被取代', detail: `交付 v${delivery.revision}` }
  }
  if (gateBlockers.length > 0) {
    return {
      tone: 'warn',
      mxTone: 'warn',
      label: `待验证 · ${gateBlockers.length} 项阻塞`,
      detail: joint?.state ? `联调 ${jointStateLabel(joint.state)}` : gateBlockers[0] || '交付门禁未满足',
    }
  }
  return {
    tone: 'active',
    mxTone: 'active',
    label: '待签收',
    detail:
      gate?.enabled === true
        ? `交付 v${delivery.revision} · 门禁通过`
        : gate
          ? `交付 v${delivery.revision} · 门禁未启用`
          : `交付 v${delivery.revision}`,
  }
}

interface BridgeDisplay {
  label: string
  status: string
  detail: string
  tone: Tone
  mxTone: MxTone
  contracts: DeliveryRevision['evidence']['contracts']
}

function contractStateLabel(state: string | null | undefined): { label: string; tone: Tone } {
  const value = (state || '').toLowerCase()
  if (['verified', 'passed', 'approved', 'delivered', 'accepted', 'done', 'completed'].includes(value)) {
    return { label: '已交接', tone: 'ok' }
  }
  if (['failed', 'rejected', 'mismatch', 'broken'].includes(value)) {
    return { label: '需核对', tone: 'warn' }
  }
  if (['active', 'pending', 'running', 'draft'].includes(value)) {
    return { label: state || '待确认', tone: 'active' }
  }
  return { label: state || '待确认', tone: 'idle' }
}

function bridgeDisplay(projection: ConversationProjection): BridgeDisplay {
  const plan = projection.plan ?? null
  const latestDelivery = activeDelivery(projection) ?? sortedDeliveries(projection)[0] ?? null
  const contracts = latestDelivery?.evidence?.contracts ?? []
  const primary = contracts[0]
  if (primary) {
    const mapped = contractStateLabel(primary.state)
    return {
      label: primary.topic || '契约',
      status: mapped.label,
      detail:
        primary.deliveryEvidence ||
        `v${primary.version} · ${primary.fromProjectCode} → ${primary.toProjectCode} · ${primary.state || '—'}`,
      tone: mapped.tone,
      mxTone: toMxTone(mapped.tone),
      contracts,
    }
  }
  const authorized = Boolean(plan?.authorized)
  return {
    label: '协作分工',
    status: authorized ? '已授权' : plan ? '待授权' : '待分工',
    detail:
      plan?.summary ||
      `${projection.phaseLabel || projection.phase} · 尚无跨项目契约`,
    tone: authorized ? 'ok' : plan ? 'active' : 'idle',
    mxTone: authorized ? 'done' : plan ? 'active' : 'idle',
    contracts,
  }
}

function inkClass(index: number): 'blue' | 'lilac' {
  return index % 2 === 0 ? 'blue' : 'lilac'
}

function mapNodeYPercent(index: number, count: number): number {
  if (count <= 1) return 50
  if (count === 2) return index === 0 ? 28 : 72
  return 16 + (index * 68) / (count - 1)
}

function ItemKindIcon({ kind }: { kind: string }) {
  switch (kind) {
    case 'plan':
      return <FileText size={14} />
    case 'change':
      return <GitCompare size={14} />
    case 'test':
      return <FlaskConical size={14} />
    case 'delivery':
      return <ShieldCheck size={14} />
    case 'activity':
      return <Activity size={14} />
    case 'collaboration':
      return <MessagesSquare size={14} />
    case 'decision':
      return <BadgeCheck size={14} />
    case 'recovery':
      return <Wrench size={14} />
    case 'system':
      return <Info size={14} />
    default:
      return <MessagesSquare size={14} />
  }
}

export function LensTabs({
  lens,
  projectCount,
  agentCount,
}: {
  lens: StudioLens
  projectCount: number
  agentCount: number
}) {
  const actions = useStudioActions()
  const storeLens = useStudio((state) => state.lens)
  const active = lens || storeLens
  const pressed = active === 'map' ? 'star' : active
  return (
    <div className="between lenses ev-lenses" role="presentation">
      <div className="row ev-lens-tabs" role="tablist" aria-label="协作视图">
        {LENS_OPTIONS.map(({ key, label, Icon }) => (
          <button
            key={key}
            type="button"
            role="tab"
            className="ev-lens-tab"
            data-lens={key}
            aria-selected={pressed === key}
            aria-pressed={pressed === key}
            onClick={() => actions.setLens(key)}
            title={`切换到${label}`}
          >
            <Icon size={15} />
            <span>{label}</span>
          </button>
        ))}
      </div>
      {projectCount > 0 ? (
        <small className="ev-lenses-count">
          {projectCount} 个项目 · {agentCount} 个智能体
        </small>
      ) : null}
    </div>
  )
}

export interface TeamViewProps {
  view: StudioConversationView
  lens: StudioLens
  projection: ConversationProjection | null
  conversationId: string | null
  onChanged: () => void
}

export default function TeamView({ view, lens, projection, conversationId, onChanged }: TeamViewProps) {
  const actions = useStudioActions()
  const { codeOf, nameOf } = useProjects()
  const lookup: Partial<ProjectLookup> = { codeOf, nameOf }
  const nodes = projection ? projectNodes(projection, lookup) : []
  const cid = conversationId ?? projection?.conversation.id ?? null
  const activeLens: StudioLens = lens || (view === 'swarm' ? 'swarm' : 'star')
  const agentCount = projection ? projection.members.length + (projection.members.length > 1 ? 1 : 0) : 0

  useEffect(() => {
    clearTeamSelection(cid ?? undefined)
  }, [view, activeLens, cid])

  useEffect(
    () => () => {
      clearTeamSelection(cid ?? undefined)
    },
    [cid],
  )

  return (
    <div className="ev-root ev-team-root" data-view={view} data-lens={activeLens}>
      <LensTabs lens={activeLens} projectCount={nodes.length} agentCount={agentCount} />
      {!projection || !cid ? (
        <EmptyCard
          icon={<Network size={20} />}
          title="协作视图等待会话"
          hint="选择或发送一条需要多个项目协作的任务后，这里会展示项目成员、执行尝试、契约交接与交付门禁。"
        />
      ) : (
        <>
          <div className="ev-lens-stage" key={activeLens}>
            {activeLens === 'star' ? <StarLens projection={projection} nodes={nodes} /> : null}
            {activeLens === 'swarm' ? <SwarmLens projection={projection} nodes={nodes} /> : null}
            {activeLens === 'communication' ? (
              <CommunicationLens
                projection={projection}
                conversationId={cid}
                onChanged={onChanged}
                lookup={lookup}
              />
            ) : null}
            {activeLens === 'list' ? (
              <ListLens
                projection={projection}
                nodes={nodes}
                conversationId={cid}
                onChanged={onChanged}
                lookup={lookup}
              />
            ) : null}
            {activeLens === 'map' ? (
              <MapLens
                projection={projection}
                nodes={nodes}
                conversationId={cid}
                onChanged={onChanged}
              />
            ) : null}
          </div>
          {activeLens !== 'communication' ? (
            <TeamSummary projection={projection} onOpenCommunication={() => actions.setLens('communication')} />
          ) : null}
          <RunControls projection={projection} conversationId={cid} onChanged={onChanged} compact />
        </>
      )}
    </div>
  )
}

// ------------------------------------------------------------------ Star lens

function StarLens({
  projection,
  nodes,
}: {
  projection: ConversationProjection
  nodes: ProjectNode[]
}) {
  const actions = useStudioActions()
  const inspect = useInspectTeamNode(projection.conversation.id)
  const selection = useTeamSelection()
  const plan = projection.plan ?? null
  const progress = planProgress(plan)
  const activeIds = new Set(projection.activeAttemptIds ?? [])
  const statuses = nodes.map((node) => ({ node, status: projectNodeStatus(node, projection, activeIds) }))
  const gate = gateDisplay(projection)
  const bridge = bridgeDisplay(projection)
  const live = activeAttempts(projection).length > 0
  const extraProjects = statuses.slice(2)
  const extraContracts = bridge.contracts.slice(1)
  const motionKey = `${projection.conversation.id}:${live ? 'live' : 'idle'}`
  const selectedKey =
    selection?.conversationId === projection.conversation.id ? selection.nodeKey : null

  return (
    <div className="ev-star-wrap">
      <StarPanorama
        nodes={statuses.slice(0, 2).map((entry, index) => ({
          node: entry.node,
          status: {
            tone: entry.status.tone,
            label: entry.status.label,
            detail: entry.status.detail,
            access: entry.status.access,
          },
          ink: inkClass(index),
        }))}
        bridge={{
          label: bridge.label,
          status: bridge.status,
          detail: bridge.detail,
          tone: bridge.mxTone,
        }}
        gate={{ tone: gate.mxTone, label: gate.label, detail: gate.detail }}
        coordinator={{
          status: projection.phaseLabel || projection.phase,
          detail: `计划 ${progress.done}/${progress.total}`,
          name:
            projection.coordinatorInfo?.name ??
            projection.coordinator?.coordinator?.name ??
            'Matrix',
        }}
        live={live}
        motionKey={motionKey}
        selectedKey={selectedKey}
        onSelect={inspect}
        onOpenTrace={() => {
          const selected = statuses.find(({ node }) => projectNodeKey(node.projectId) === selectedKey)
          if (selected) {
            requestBenchFocus({
              kind: 'trace',
              conversationId: projection.conversation.id,
              projectId: selected.node.projectId,
              attemptId: selected.status.latestAttempt?.id,
            })
          }
          clearTeamSelection()
          actions.setBenchTab('trace')
        }}
      />
      {extraProjects.length || extraContracts.length ? (
        <div className="ev-star-extra" role="group" aria-label="其余项目与依赖">
          {extraProjects.map(({ node, status }) => (
            <button
              key={node.key}
              type="button"
              className="ev-star-extra-chip"
              aria-pressed={selectedKey === projectNodeKey(node.projectId)}
              onClick={() => inspect(projectNodeKey(node.projectId))}
              title={`${node.projectCode} · ${node.projectName} · ${node.displayName} · ${status.detail}`}
            >
              <b>{node.projectCode}</b>
              <span className="ellipsis">{node.displayName} · {node.roleLabel}</span>
              <span className={`ev-tone-text--${status.tone}`}>{status.label}</span>
              <ChevronRight size={13} />
            </button>
          ))}
          {extraContracts.map((contract) => {
            const state = contractStateLabel(contract.state)
            return (
              <button key={contract.id} type="button" onClick={() => inspect('contract')} title={contract.topic}>
                <LinkIcon size={13} />
                <b>{contract.fromProjectCode} → {contract.toProjectCode}</b>
                <span className="ellipsis">{contract.topic}</span>
                <span className={`ev-tone-text--${state.tone}`}>{state.label}</span>
                <ChevronRight size={13} />
              </button>
            )
          })}
        </div>
      ) : null}
      {nodes.length === 0 ? (
        <p className="ev-star-empty-tip">
          <Info size={13} />
          把项目加入会话或生成方案后，星图会按真实成员显示分工、绑定与执行状态。
        </p>
      ) : null}
    </div>
  )
}

// ------------------------------------------------------------ team inspector

export function TeamNodeInspector({
  nodeKey,
  projection,
  onClose,
  onOpenTab,
}: {
  nodeKey: string
  projection: ConversationProjection
  onClose: () => void
  onOpenTab: (tab: 'diff' | 'file' | 'trace' | 'checks') => void
}) {
  const selection = useTeamSelection()
  const actions = useStudioActions()
  const benchOpen = useStudio((state) => state.benchOpen)
  const closeRef = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (benchOpen) closeRef.current?.focus()
  }, [selection, benchOpen])

  const close = () => {
    const trigger = selection?.trigger
    onClose()
    if (!trigger?.isConnected) return
    if (trigger.closest('[inert]')) actions.toggleBench(false)
    requestAnimationFrame(() => trigger.focus({ preventScroll: true }))
  }

  const { codeOf, nameOf } = useProjects()
  const lookup: Partial<ProjectLookup> = { codeOf, nameOf }
  const nodes = projectNodes(projection, lookup)
  const activeIds = new Set(projection.activeAttemptIds ?? [])
  const statuses = nodes.map((node) => ({ node, status: projectNodeStatus(node, projection, activeIds) }))
  const gate = gateDisplay(projection)
  const bridge = bridgeDisplay(projection)
  const plan = projection.plan ?? null
  const progress = planProgress(plan)
  const gateBlockers = deliveryGateBlockers(projection.deliveryGate)

  const coordinatorName =
    projection.coordinatorInfo?.name ??
    projection.coordinator?.coordinator?.name ??
    'Matrix'
  let title = coordinatorName
  let eyebrow = '协调员'
  let tone: Tone = 'idle'
  let statusLabel = projection.phaseLabel || projection.phase
  let detail = plan?.summary || projection.conversation.title || '协调多个项目成员推进当前任务。'
  let meta = `${projection.members.length} 个项目成员 · 计划 ${progress.done}/${progress.total}`
  let avatarText = coordinatorName.slice(0, 1).toUpperCase() || 'M'
  let avatarClass = ''
  let node: ProjectNode | null = null
  let runs: RunAttempt[] = []
  const nodeSteps: WorkConversationPlanStep[] = []
  let binding: HarnessBinding | null = null
  let contracts = bridge.contracts

  if (nodeKey.startsWith('project:')) {
    const projectId = nodeKey.slice('project:'.length)
    const found = statuses.find((entry) => entry.node.projectId === projectId) ?? null
    if (found) {
      node = found.node
      const { status } = found
      title = `${node.displayName} · ${node.projectCode}`
      eyebrow = '项目成员'
      tone = status.tone
      statusLabel = status.label
      detail = status.detail
      const steps = status.steps
      const projectBinding = bindingForProject(projection.bindings, node.projectId)
      meta = `${node.projectName} · ${node.roleLabel}`
      avatarText = targetInitials(node.displayName || node.projectCode)
      avatarClass = `ev-avatar--${statuses.indexOf(found) % 2 === 0 ? 'blue' : 'lilac'}`
      runs = sortedAttempts(attemptsForNode(node, projection.attempts, steps))
      nodeSteps.push(...steps)
      binding = projectBinding
    }
  } else if (nodeKey === 'contract') {
    eyebrow = '项目协作'
    title = bridge.label || '协作分工'
    tone = bridge.tone
    statusLabel = bridge.status
    detail = contracts.length ? '' : bridge.detail
    contracts = bridge.contracts
    meta = contracts.length ? `${contracts.length} 个跨项目契约` : '跨项目交接与协作边界'
    avatarText = '契'
  } else if (nodeKey === 'gate') {
    eyebrow = '交付检查'
    title = '交付门禁'
    tone = gate.tone
    statusLabel = gate.label
    detail = gateBlockers.length ? '' : gate.detail
    meta = projection.currentDelivery
      ? `交付 v${projection.currentDelivery.revision} · 报告 #${projection.currentDelivery.reportSeq ?? '—'}`
      : '等待交付修订'
    avatarText = '门'
  }

  const latestRun = runs[0]
  const diffRun = runs.find((run) => changeEvidenceForAttempt(projection, run.id))
  const openRun = (tab: 'diff' | 'trace', attempt?: RunAttempt) => {
    if (!attempt) return
    const target = {
      conversationId: projection.conversation.id,
      projectId: attempt.projectId,
      attemptId: attempt.id,
    }
    if (tab === 'diff') requestDiffFocus(target)
    else requestBenchFocus({ kind: 'trace', ...target })
    onOpenTab(tab)
  }

  return (
    <section
      className="inspector ev-team-inspector"
      aria-label={`${title} 详情`}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing) return
        event.preventDefault()
        close()
      }}
    >
      <header className="ev-inspector-head">
        <div className="ev-inspector-title">
          <span className={`ev-avatar ${avatarClass}`} aria-hidden="true">
            {avatarText}
          </span>
          <div className="ev-stack">
            <small className="ev-muted">{eyebrow}</small>
            <h2>{title}</h2>
          </div>
        </div>
        <button
          type="button"
          className="icon ev-inspector-close"
          ref={closeRef}
          onClick={close}
          title="关闭详情"
          aria-label="关闭详情"
        >
          <X size={16} aria-hidden="true" />
        </button>
      </header>

      <p className="ev-inspector-meta meta">{meta}</p>
      <span className={`ev-inspector-state ev-tone-text--${tone}`}>
        <i className={`ev-status-dot is-${tone === 'error' ? 'error' : tone === 'ok' ? 'ok' : tone === 'warn' ? 'warn' : tone === 'active' ? 'active' : 'idle'}`} />
        {statusLabel}
      </span>
      {detail ? <p className="ev-inspector-desc">{detail}</p> : null}

      {node ? (
        <div className="ev-inspector-facts">
          {binding ? (
            <div>
              <span className="ev-field-label">独立工作树</span>
              <span className="ev-row ev-wrap">
                <GitBranch size={13} aria-hidden="true" />
                <code>{binding.branch || '—'}</code>
                <ToneBadge tone={binding.state === 'active' ? 'ok' : 'warn'}>
                  {{ active: '使用中', retired: '已停用', incompatible: '不兼容', lost: '已失联' }[binding.state]}
                </ToneBadge>
              </span>
              <small className="ev-muted">{binding.harness} · {shortHash(binding.baseCommit)} → {shortHash(binding.headCommit)}</small>
            </div>
          ) : null}
          {nodeSteps.length > 0 ? (
            <div>
              <span className="ev-field-label">计划步骤</span>
              <ul className="ev-inspector-steps">
                {nodeSteps.map((step) => (
                  <li key={step.id}>
                    <ToneBadge tone={stepStateTone(step.state)}>{stepStateLabel(step.state)}</ToneBadge>
                    <span>{step.title || step.id}</span>
                    <small className="ev-muted">{accessLabel(step.access)}</small>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      ) : null}

      {nodeKey === 'contract' && contracts.length > 0 ? (
        <div className="ev-inspector-evidence">
          <h3>跨项目契约</h3>
          <ul className="ev-inspector-contracts">
            {contracts.map((contract) => {
              const mapped = contractStateLabel(contract.state)
              return (
                <li key={contract.id}>
                  <div className="ev-row ev-wrap">
                    <strong>{contract.topic || contract.id}</strong>
                    <ToneBadge tone={mapped.tone}>{mapped.label}</ToneBadge>
                    <span className="ev-muted">v{contract.version}</span>
                  </div>
                  <div className="ev-row ev-wrap ev-inspector-contract-route">
                    <ProjectChip code={contract.fromProjectCode} tone="blue" />
                    <ChevronRight size={12} aria-hidden="true" />
                    <ProjectChip code={contract.toProjectCode} tone="lilac" />
                    <code className="ev-muted">{shortHash(contract.checksum, 10)}</code>
                  </div>
                  {contract.deliveryEvidence ? <p>{contract.deliveryEvidence}</p> : null}
                </li>
              )
            })}
          </ul>
        </div>
      ) : null}

      {nodeKey === 'gate' ? (
        <div className="ev-inspector-evidence">
          <h3>门禁与验证</h3>
          {gateBlockers.length > 0 ? (
            <ul className="ev-blocker-list">
              {gateBlockers.map((blocker, index) => (
                <li key={`inspect-blocker-${index}`} className="ev-blocker">
                  <AlertTriangle size={13} aria-hidden="true" />
                  <span>{blocker}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="ev-ok-text">
              <CheckCircle2 size={14} aria-hidden="true" />
              {projection.deliveryGate?.enabled === false ? '交付门禁未启用。' : '当前没有门禁阻塞。'}
            </p>
          )}
          {projection.currentDelivery?.evidence?.verification ? (
            <p className="ev-inspector-summary">
              验证结果：{projection.currentDelivery.evidence.verification.passed} 通过 ·{' '}
              {projection.currentDelivery.evidence.verification.failed} 失败
            </p>
          ) : null}
          {projection.jointTest ? (
            <p className="ev-inspector-summary">
              联调：{jointStateLabel(projection.jointTest.state)}
            </p>
          ) : null}
        </div>
      ) : null}

      {runs.length > 0 ? (
        <div className="ev-inspector-evidence">
          <h3>执行记录</h3>
          <ul className="ev-inspector-runs">
            {runs.slice(0, 5).map((attempt) => {
              const runTitle = attemptTitle(attempt, projection)
              const running = attempt.outcome === 'pending' || activeIds.has(attempt.id)
              return (
                <li key={attempt.id}>
                  <button
                    type="button"
                    className="ev-result"
                    onClick={() => openRun('trace', attempt)}
                    title={`查看 ${node?.projectCode} #${attempt.attemptNo} 执行轨迹 · ${runTitle}`}
                  >
                    <span className="ev-mono">#{attempt.attemptNo}</span>
                    <span className="ev-result-main">{runTitle}</span>
                    <ToneBadge tone={running ? 'active' : attemptOutcomeTone(attempt.outcome)}>
                      {running ? '运行中' : attemptOutcomeLabel(attempt.outcome)}
                    </ToneBadge>
                    <ChevronRight size={13} aria-hidden="true" />
                  </button>
                </li>
              )
            })}
          </ul>
        </div>
      ) : null}

      {!node && nodeKey === 'lead' && projection.members.length > 0 ? (
        <div className="ev-inspector-evidence">
          <h3>项目成员</h3>
          <ul className="ev-inspector-runs">
            {nodes.map((memberNode) => (
              <li key={memberNode.key}>
                <span className="ev-inspector-member">
                  <span className="ev-dot" />
                  <strong>{memberNode.displayName}</strong>
                  <ProjectChip code={memberNode.projectCode} />
                  <span className="ev-muted">{memberNode.roleLabel}</span>
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <div className="ev-inspector-actions">
        {nodeKey === 'contract' ? (
          <button type="button" className="btn" onClick={() => onOpenTab('diff')}>
            <GitCompare size={14} aria-hidden="true" />
            查看 Diff
          </button>
        ) : null}
        {nodeKey === 'gate' ? (
          <button type="button" className="btn" onClick={() => onOpenTab('checks')}>
            <ShieldCheck size={14} aria-hidden="true" />
            查看检查
          </button>
        ) : null}
        {node ? (
          <>
            <button
              type="button"
              className="btn"
              disabled={!diffRun}
              title={diffRun ? `${node.projectCode} 最近有改动的执行记录 #${diffRun.attemptNo}` : '该项目暂无差异'}
              onClick={() => openRun('diff', diffRun)}
            >
              <GitCompare size={14} aria-hidden="true" />
              {diffRun ? `查看 Diff · #${diffRun.attemptNo}` : '暂无差异'}
            </button>
            <button
              type="button"
              className="btn"
              disabled={!latestRun}
              title={latestRun ? `${node.projectCode} 最近的执行记录 #${latestRun.attemptNo}` : '该项目尚未执行'}
              onClick={() => openRun('trace', latestRun)}
            >
              <Activity size={14} aria-hidden="true" />
              {latestRun ? `执行轨迹 · #${latestRun.attemptNo}` : '尚未执行'}
            </button>
          </>
        ) : null}
      </div>
    </section>
  )
}

// ----------------------------------------------------------------- Swarm lens

function SwarmLens({ projection, nodes }: { projection: ConversationProjection; nodes: ProjectNode[] }) {
  const actions = useStudioActions()
  const inspect = useInspectTeamNode(projection.conversation.id)
  const activeIds = new Set(projection.activeAttemptIds ?? [])
  const bridge = bridgeDisplay(projection)
  const gate = gateDisplay(projection)
  const usableAttempts = (projection.attempts ?? []).filter((attempt) => {
    const time = attempt.startedAt ? new Date(attempt.startedAt).getTime() : NaN
    return Number.isFinite(time)
  })
  const starts = [...new Set(usableAttempts.map((attempt) => new Date(attempt.startedAt).getTime()))].toSorted(
    (left, right) => left - right,
  )
  const columnOf = (startMs: number) => starts.indexOf(startMs) + 2
  const gateToneClass = gate.tone === 'ok' ? 'ok' : gate.tone === 'warn' || gate.tone === 'error' ? 'warn' : gate.tone === 'active' ? 'active' : 'idle'

  if (nodes.length === 0) {
    return (
      <section className="ev-card ev-swarm">
        <header className="ev-card-head">
          <div className="ev-card-title">
            <span className="ev-card-icon">
              <Layers size={15} />
            </span>
            <h3>蜂群泳道</h3>
          </div>
        </header>
        <div className="ev-card-body">
          <p className="ev-muted ev-inline-empty">尚无项目成员，无法绘制泳道。</p>
        </div>
      </section>
    )
  }

  const laneOptions = Math.max(starts.length, 1)
  const firstExtra = nodes[1] && sortedAttempts(
    attemptsForNode(nodes[1], usableAttempts, stepsForProject(projection.plan, nodes[1].projectId)),
  ).at(-1)
  const dependencyStart = (() => {
    if (!firstExtra?.startedAt) return 2
    const startMs = new Date(firstExtra.startedAt).getTime()
    if (!Number.isFinite(startMs)) return 2
    const col = columnOf(startMs)
    return Math.max(2, Math.min(col, starts.length + 1))
  })()

  return (
    <div className="ev-swarm-wrap">
      <div
        className="lanes ev-proto-lanes"
        style={{ '--columns': laneOptions } as CSSProperties}
        role="list"
        aria-label="蜂群执行泳道"
      >
        <div className="mx-axis" role="presentation">
          <span>执行成员 · 按开始顺序</span>
          {starts.length > 0 ? (
            starts.map((startMs) => (
              <time key={startMs} dateTime={new Date(startMs).toISOString()}>
                {formatClock(new Date(startMs).toISOString())}
              </time>
            ))
          ) : (
            <span>只读准备</span>
          )}
        </div>

        {nodes.map((node, index) => {
          const status = projectNodeStatus(node, projection, activeIds)
          const steps = status.steps
          const nodeAttempts = sortedAttempts(attemptsForNode(node, usableAttempts, steps)).toReversed()
          const ink = inkClass(index)
          const laneLive = status.tone === 'active'
          return (
            <Fragment key={node.key}>
              <div
                className={`lane ev-ink--${ink}`}
                data-ink={ink}
                data-live={laneLive ? 'true' : undefined}
                role="listitem"
              >
                <button
                  type="button"
                  className="mx-owner"
                  onClick={() => inspect(projectNodeKey(node.projectId))}
                  title={`查看 ${node.displayName} · ${node.projectCode} 详情`}
                >
                  <span>
                    <span className={`ev-avatar ev-avatar--${ink}`} aria-hidden="true">
                      {targetInitials(node.displayName || node.projectCode)}
                    </span>
                    <strong>
                      {node.displayName} · {node.projectCode}
                    </strong>
                  </span>
                  <small className={`ev-tone-text--${status.tone}`}>{status.label}</small>
                  <span className="ev-owner-detail" title={status.detail}>{status.detail}</span>
                </button>

                {nodeAttempts.length > 0 ? (
                  nodeAttempts.map((attempt) => {
                    const startMs = new Date(attempt.startedAt).getTime()
                    const endMs = attempt.endedAt ? new Date(attempt.endedAt).getTime() : Infinity
                    const span = Math.max(
                      1,
                      starts.filter((start) => start >= startMs && start < endMs).length || 1,
                    )
                    const running = attempt.outcome === 'pending' || activeIds.has(attempt.id)
                    const toneClass = running
                      ? 'mx-current'
                      : attempt.outcome === 'failed'
                        ? 'mx-warn'
                        : 'mx-past'
                    const title = attemptTitle(attempt, projection)
                    return (
                      <button
                        key={attempt.id}
                        type="button"
                        className={`mx-run ${toneClass}`}
                        data-ink={ink}
                        data-live={running ? 'true' : undefined}
                        style={{ gridColumn: `${columnOf(startMs)} / span ${span}` }}
                        title={`${node.projectCode} #${attempt.attemptNo} · ${title} · ${attemptOutcomeLabel(attempt.outcome)} · ${formatDateTime(attempt.startedAt)}${attempt.endedAt ? ` → ${formatDateTime(attempt.endedAt)}` : ''}`}
                        onClick={() => {
                          requestBenchFocus({
                            kind: 'trace',
                            conversationId: projection.conversation.id,
                            projectId: node.projectId,
                            attemptId: attempt.id,
                          })
                          clearTeamSelection()
                          actions.setBenchTab('trace')
                        }}
                      >
                        <span>
                          <code>#{attempt.attemptNo}</code>
                          <span className="ev-run-title">{title}</span>
                        </span>
                        <span>
                          {running ? '执行中' : attemptOutcomeLabel(attempt.outcome)}
                          <ChevronRight size={13} aria-hidden="true" />
                        </span>
                        <small>{formatClock(attempt.startedAt)} · {attemptDuration(attempt)}</small>
                      </button>
                    )
                  })
                ) : (
                  <span className="mx-wait">
                    <Clock size={15} aria-hidden="true" />
                    {status.detail}
                  </span>
                )}
              </div>

              {index === 0 && nodes.length > 1 ? (
                <div className="mx-dependency" role="presentation">
                  <button
                    type="button"
                    style={{ gridColumn: `${dependencyStart} / -1` }}
                    onClick={() => inspect('contract')}
                    title={bridge.detail}
                  >
                    <LinkIcon size={15} aria-hidden="true" />
                    {bridge.label} · {bridge.status}
                    <ChevronDown size={13} aria-hidden="true" />
                  </button>
                </div>
              ) : null}
            </Fragment>
          )
        })}
      </div>

      <div className="node-list ev-node-list">
        <button type="button" onClick={() => inspect('gate')} title={gate.detail}>
          <ShieldCheck size={18} aria-hidden="true" />
          <strong>交付门禁</strong>
          <span className="flex ellipsis">{gate.detail}</span>
          <span className={`ev-tone-text--${gate.tone}`}>{gate.label}</span>
          <ChevronRight size={13} aria-hidden="true" />
        </button>
      </div>
      {nodes.length > 0 && gateToneClass === 'warn' ? (
        <p className="ev-swarm-gate-note">
          <AlertTriangle size={13} aria-hidden="true" />
          交付门禁仍有阻塞，详情见右侧检查与交付审阅。
        </p>
      ) : null}
    </div>
  )
}

// ----------------------------------------------------------- Communication lens

function CommunicationLens({
  projection,
  conversationId,
  onChanged,
  lookup,
}: {
  projection: ConversationProjection
  conversationId: string
  onChanged: () => void
  lookup: Partial<ProjectLookup>
}) {
  const items = [...(projection.items ?? [])]
    .filter((item) => (item.body ?? '').trim().length > 0)
    .toReversed()
    .slice(0, 80)
  const deliveryDecisions = sortedDeliveryDecisions(projection)

  return (
    <div className="ev-comms">
      <DecisionsSection projection={projection} conversationId={conversationId} onChanged={onChanged} />
      <SectionCard
        title="协作消息与活动"
        icon={<MessagesSquare size={15} />}
        extra={items.length ? `最近 ${items.length} 条` : undefined}
      >
        {items.length === 0 ? (
          <p className="ev-muted ev-inline-empty">暂无协作消息与活动记录。</p>
        ) : (
          <ol className="ev-feed">
            {items.map((item) => {
              const code = itemProjectCode(item, projection, lookup)
              return (
                <li key={item.id ?? `seq-${item.seq}`} className={`ev-feed-item ev-feed-item--${itemKindTone(item.kind)}`}>
                  <span className="ev-feed-icon">
                    <ItemKindIcon kind={item.kind} />
                  </span>
                  <div className="ev-feed-main">
                    <div className="ev-feed-head">
                      <strong>{authorLabel(item.authorRef, projection.members)}</strong>
                      <ToneBadge tone={itemKindTone(item.kind)}>{itemKindLabel(item.kind)}</ToneBadge>
                      {code ? <ProjectChip code={code} /> : null}
                      <LocalTime value={item.createdAt} />
                    </div>
                    <p>{item.body}</p>
                  </div>
                </li>
              )
            })}
          </ol>
        )}
      </SectionCard>
      <SectionCard
        title="交付决定记录"
        icon={<BadgeCheck size={15} />}
        extra={deliveryDecisions.length ? `${deliveryDecisions.length} 条` : undefined}
      >
        {deliveryDecisions.length === 0 ? (
          <p className="ev-muted ev-inline-empty">尚无交付决定记录。</p>
        ) : (
          <ul className="ev-decision-history">
            {deliveryDecisions.map((decision) => (
              <li key={decision.id}>
                <div className="ev-row ev-wrap">
                  <ToneBadge
                    tone={
                      decision.action === 'accepted'
                        ? 'ok'
                        : decision.action === 'rework'
                          ? 'warn'
                          : 'info'
                    }
                  >
                    {decisionActionLabel(decision.action)}
                  </ToneBadge>
                  {decision.stepId ? <code className="ev-muted">{shortId(decision.stepId, 12)}</code> : null}
                  <LocalTime value={decision.createdAt} />
                </div>
                <p>{decision.reason || '（无说明）'}</p>
                <small className="ev-muted">
                  {decision.actor || 'user'} · 报告 #{decision.reportSeq ?? '—'} · {shortHash(decision.revisionDigest)}
                </small>
              </li>
            ))}
          </ul>
        )}
      </SectionCard>
    </div>
  )
}

// ------------------------------------------------------------------ List lens

function ListLens({
  projection,
  nodes,
  conversationId,
  onChanged,
  lookup,
}: {
  projection: ConversationProjection
  nodes: ProjectNode[]
  conversationId: string
  onChanged: () => void
  lookup: Partial<ProjectLookup>
}) {
  const plan = projection.plan ?? null
  const steps = sortedSteps(plan)
  const progress = planProgress(plan)
  const attempts = sortedAttempts(projection.attempts)
  const activeIds = new Set(projection.activeAttemptIds ?? [])
  const activeCount = activeAttempts(projection).length
  const deliveries = sortedDeliveries(projection)
  const inspect = useInspectTeamNode(projection.conversation.id)
  const bridge = bridgeDisplay(projection)
  const gate = gateDisplay(projection)
  const statusByKey = new globalThis.Map(
    nodes.map((node) => [node.key, projectNodeStatus(node, projection, activeIds)]),
  )

  return (
    <div className="ev-list-view">
      <div className="node-list ev-node-list" role="list" aria-label="协作成员与门禁列表">
        {nodes.map((node, index) => {
          const status = statusByKey.get(node.key)
          if (!status) return null
          return (
            <button
              key={node.key}
              type="button"
              role="listitem"
              onClick={() => inspect(projectNodeKey(node.projectId))}
              title={`查看 ${node.displayName} · ${node.projectCode} 详情`}
            >
              <span className={`ev-avatar ev-avatar--${inkClass(index)}`} aria-hidden="true">
                {targetInitials(node.displayName || node.projectCode)}
              </span>
              <strong>
                {node.displayName} · {node.projectCode}
              </strong>
              <span className="flex ellipsis">{status.detail}</span>
              <span className={`ev-node-state ev-tone-text--${status.tone}`}>{status.label}</span>
              <ChevronRight size={13} aria-hidden="true" />
            </button>
          )
        })}
        <button type="button" role="listitem" onClick={() => inspect('contract')} title={bridge.detail}>
          <LinkIcon size={18} aria-hidden="true" />
          <strong>{bridge.label}</strong>
          <span className="flex ellipsis">{bridge.detail}</span>
          <span className={`ev-node-state ev-tone-text--${bridge.tone}`}>{bridge.status}</span>
          <ChevronRight size={13} aria-hidden="true" />
        </button>
        <button type="button" role="listitem" onClick={() => inspect('gate')} title={gate.detail}>
          <ShieldCheck size={18} aria-hidden="true" />
          <strong>交付门禁</strong>
          <span className="flex ellipsis">{gate.detail}</span>
          <span className={`ev-node-state ev-tone-text--${gate.tone}`}>{gate.label}</span>
          <ChevronRight size={13} aria-hidden="true" />
        </button>
        <button
          type="button"
          role="listitem"
          onClick={() => inspect('lead')}
          title={`查看协调员 ${projection.coordinatorInfo?.name ?? 'Matrix'} 详情`}
        >
          <Sparkles size={18} aria-hidden="true" />
          <strong>协调员 {projection.coordinatorInfo?.name ?? 'Matrix'}</strong>
          <span className="flex ellipsis">
            {projection.members.map((member) => member.displayName).join('　') || projection.phaseLabel}
          </span>
          <span className="ev-node-state ev-tone-text--idle">{projection.phaseLabel || projection.phase}</span>
          <ChevronRight size={13} aria-hidden="true" />
        </button>
      </div>

      <div className="ev-stats">
        <div className="ev-stat">
          <span className="ev-stat-value">{nodes.length}</span>
          <span className="ev-stat-label">项目成员</span>
        </div>
        <div className="ev-stat">
          <span className="ev-stat-value">{attempts.length}</span>
          <span className="ev-stat-label">执行尝试 · {activeCount} 在途</span>
        </div>
        <div className="ev-stat">
          <span className="ev-stat-value">
            {progress.done}/{progress.total}
          </span>
          <span className="ev-stat-label">计划步骤完成</span>
        </div>
        <div className="ev-stat">
          <span className="ev-stat-value">{deliveries.length}</span>
          <span className="ev-stat-label">交付修订</span>
        </div>
      </div>

      <SectionCard
        title="计划步骤"
        icon={<FileText size={15} />}
        extra={plan ? `v${plan.version} · ${stepStateLabel(plan.state)}` : '尚无方案'}
      >
        {steps.length === 0 ? (
          <p className="ev-muted ev-inline-empty">当前会话没有工程方案步骤。</p>
        ) : (
          <ol className="ev-list-rows">
            {steps.map((step) => (
              <li key={step.id} className="ev-list-row">
                <span className="ev-list-order">{(step.orderIndex ?? 0) + 1}</span>
                <ProjectChip code={step.projectCode || shortId(step.projectId, 6)} tone="blue" />
                <div className="ev-list-main">
                  <strong>{step.title || step.id}</strong>
                  {step.blockedBy?.length ? (
                    <small className="ev-warn-text">
                      阻塞：{step.blockedBy.map((block) => block.reason).join('；')}
                    </small>
                  ) : step.description ? (
                    <small className="ev-muted">{step.description}</small>
                  ) : null}
                </div>
                <div className="ev-row ev-wrap ev-list-tags">
                  <ToneBadge tone={step.access === 'write' ? 'warn' : 'info'}>
                    {step.access === 'write' ? <Pencil size={11} /> : <Lock size={11} />}
                    {accessLabel(step.access)}
                  </ToneBadge>
                  <ToneBadge tone={stepStateTone(step.state)}>{stepStateLabel(step.state)}</ToneBadge>
                  {step.acceptanceState ? (
                    <ToneBadge tone={acceptanceStateTone(step.acceptanceState)}>
                      验收 · {acceptanceStateLabel(step.acceptanceState)}
                    </ToneBadge>
                  ) : null}
                </div>
              </li>
            ))}
          </ol>
        )}
      </SectionCard>

      <SectionCard
        title="执行尝试"
        icon={<Activity size={15} />}
        extra={attempts.length ? `${attempts.length} 次` : undefined}
      >
        {attempts.length === 0 ? (
          <p className="ev-muted ev-inline-empty">尚无执行尝试。</p>
        ) : (
          <ul className="ev-attempt-rows">
            {attempts.map((attempt) => {
              const member = (projection.members ?? []).find(
                (entry) => entry.id === attempt.memberId || entry.projectId === attempt.projectId,
              )
              const code = member?.projectCode || lookup.codeOf?.(attempt.projectId) || shortId(attempt.projectId, 6)
              const title = attemptTitle(attempt, projection)
              const running = attempt.outcome === 'pending' || activeIds.has(attempt.id)
              return (
                <li key={attempt.id} className="ev-attempt-row">
                  <div className="ev-attempt-head">
                    <ProjectChip code={code} tone="lilac" />
                    <strong className="ev-mono">#{attempt.attemptNo}</strong>
                    <ToneBadge tone={running ? 'active' : attemptOutcomeTone(attempt.outcome)}>
                      {running ? '运行中' : attemptOutcomeLabel(attempt.outcome)}
                    </ToneBadge>
                    <span className="ev-attempt-step ellipsis" title={title}>{title}</span>
                  </div>
                  <div className="ev-attempt-meta">
                    <span>{member ? `${member.displayName} · ${member.roleLabel}` : '未分配成员'}</span>
                    <span>执行器 {attempt.harness || '—'}</span>
                    <span>
                      {formatDateTime(attempt.startedAt) || '—'}
                      {attempt.endedAt ? ` → ${formatDateTime(attempt.endedAt)}` : ''}
                      {attemptDuration(attempt) ? ` · ${attemptDuration(attempt)}` : ''}
                    </span>
                    <span className="ev-mono">
                      {shortHash(attempt.baseCommit)} → {shortHash(attempt.headCommit)}
                    </span>
                    <code className="ev-muted" title={attempt.id}>
                      {shortId(attempt.id, 12)}
                    </code>
                  </div>
                </li>
              )
            })}
          </ul>
        )}
      </SectionCard>

      <SectionCard
        title="成员与绑定"
        icon={<Network size={15} />}
        extra={nodes.length ? `${nodes.length} 个成员` : undefined}
      >
        {nodes.length === 0 ? (
          <p className="ev-muted ev-inline-empty">尚无项目成员。</p>
        ) : (
          <div className="ev-member-grid">
            {nodes.map((node, index) => {
              const binding = bindingForProject(projection.bindings, node.projectId)
              const memberSteps = stepsForProject(projection.plan, node.projectId)
              const ink = inkClass(index)
              return (
                <article key={node.key} className={`ev-member-card ev-ink--${ink}`}>
                  <header className="ev-row">
                    <span className={`ev-avatar ev-avatar--${ink}`}>{targetInitials(node.displayName || node.projectCode)}</span>
                    <div className="ev-stack">
                      <strong>{node.displayName}</strong>
                      <small>
                        {node.projectCode} · {node.projectName}
                      </small>
                    </div>
                    <ToneBadge tone="neutral" className="ev-push-right">
                      {node.roleLabel}
                    </ToneBadge>
                  </header>
                  <div className="ev-member-meta">
                    <span>{memberSteps.length} 个步骤</span>
                    <span>状态 · {memberStateLabel(node.state)}</span>
                    {binding ? <span>harness · {binding.harness}</span> : <span>尚无绑定</span>}
                  </div>
                  {binding ? (
                    <div className="ev-binding-line">
                      <GitBranch size={12} />
                      <code>{binding.branch || '—'}</code>
                      <ToneBadge tone={binding.state === 'active' ? 'ok' : 'warn'}>{binding.state}</ToneBadge>
                      <small className="ev-muted ellipsis" title={binding.worktreePath || ''}>
                        {binding.worktreePath || '独立工作树'}
                      </small>
                    </div>
                  ) : null}
                </article>
              )
            })}
          </div>
        )}
      </SectionCard>

      <DecisionsSection projection={projection} conversationId={conversationId} onChanged={onChanged} />
    </div>
  )
}

// ------------------------------------------------------------------- Map lens

function MapLens({
  projection,
  nodes,
  conversationId,
  onChanged,
}: {
  projection: ConversationProjection
  nodes: ProjectNode[]
  conversationId: string
  onChanged: () => void
}) {
  const plan = projection.plan ?? null
  const progress = planProgress(plan)
  const activeIds = new Set(projection.activeAttemptIds ?? [])
  const delivery = activeDelivery(projection)
  const latestDelivery = delivery ?? sortedDeliveries(projection)[0] ?? null
  const contracts = latestDelivery?.evidence?.contracts ?? []
  const bindings = projection.bindings ?? []
  const takeoverTargets = projection.takeoverTargets ?? []
  const gateBlockers = deliveryGateBlockers(projection.deliveryGate)
  const joint = projection.jointTest
  const gateLabel = delivery
    ? delivery.state === 'accepted'
      ? '已签收'
      : delivery.state === 'pending'
        ? gateBlockers.length
          ? `待验证 · ${gateBlockers.length} 项阻塞`
          : '待签收'
        : delivery.state === 'rework_requested'
          ? '已请求返工'
          : '已被取代'
    : '待交付'
  const gateTone: Tone = delivery
    ? delivery.state === 'accepted'
      ? 'ok'
      : delivery.state === 'pending'
        ? gateBlockers.length
          ? 'warn'
          : 'active'
        : delivery.state === 'rework_requested'
          ? 'warn'
          : 'idle'
    : 'idle'
  const stageHeight = Math.max(330, nodes.length * 118 + 70)
  const nodeStatuses = nodes.map((node) => projectNodeStatus(node, projection, activeIds))

  return (
    <div className="ev-map-view">
      <section className="ev-card ev-topology">
        <header className="ev-card-head">
          <div className="ev-card-title">
            <span className="ev-card-icon">
              <MapIcon size={15} />
            </span>
            <h3>协作拓扑地图</h3>
            <span className="ev-card-extra">
              {nodes.length} 个项目 · {contracts.length} 个契约 · {bindings.length} 个绑定
            </span>
          </div>
        </header>
        <div className="ev-card-body">
          <div className="ev-topology-stage" style={{ minHeight: stageHeight }}>
            <svg className="ev-map-svg" viewBox="0 0 1000 500" preserveAspectRatio="none" aria-hidden="true">
              {nodes.map((_, index) => {
                const yPercent = mapNodeYPercent(index, nodes.length)
                const y = yPercent * 5
                const ink = inkClass(index)
                const live = nodeStatuses[index]?.tone === 'active'
                const edgePath = `M 120 250 C 230 250, 270 ${y}, 360 ${y}`
                const outputPath = `M 640 ${y} C 730 ${y}, 770 250, 880 250`
                return (
                  <g key={`map-edge-${index}`} className={`ev-edge-group ev-ink--${ink}${live ? ' is-live' : ''}`}>
                    <path className="ev-edge" d={edgePath} />
                    {live ? <path className="ev-edge ev-edge-pulse" d={edgePath} pathLength={100} /> : null}
                    <path className="ev-edge ev-edge--dashed" d={outputPath} />
                    {live ? <path className="ev-edge ev-edge-pulse" d={outputPath} pathLength={100} /> : null}
                  </g>
                )
              })}
              {nodes.map((_, index) => {
                const fromPos = contracts
                  .map((contract) => ({ contract, fromIndex: nodes.findIndex((entry) => entry.projectCode === contract.fromProjectCode), toIndex: nodes.findIndex((entry) => entry.projectCode === contract.toProjectCode) }))
                  .filter((entry) => entry.fromIndex >= 0 && entry.toIndex >= 0)
                return fromPos
                  .filter((entry) => entry.fromIndex === index && entry.toIndex !== index)
                  .map(({ contract, toIndex }) => {
                    const y1 = mapNodeYPercent(index, nodes.length) * 5
                    const y2 = mapNodeYPercent(toIndex, nodes.length) * 5
                    return (
                      <g key={`map-contract-${contract.id}`} className="ev-edge-group ev-edge-group--contract">
                        <path className="ev-edge ev-edge--dashed" d={`M 500 ${y1} C 680 ${y1}, 680 ${y2}, 500 ${y2}`} />
                      </g>
                    )
                  })
              })}
            </svg>

            <div className="ev-map-node ev-map-hub" style={{ left: '12%', top: '50%' }}>
              <span className="ev-hub-orb ev-hub-orb--sm">
                <Sparkles size={18} />
              </span>
              <strong>{projection.coordinatorInfo?.name ?? 'Matrix'}</strong>
              <small>{projection.phaseLabel || projection.phase}</small>
              <span className="ev-star-meta">
                计划 {progress.done}/{progress.total}
              </span>
            </div>

            <div className={`ev-map-node ev-map-gate ev-tone-card--${gateTone}`} style={{ left: '88%', top: '50%' }}>
              <span className="ev-gate-shield ev-gate-shield--sm">
                <ShieldCheck size={18} />
              </span>
              <strong>交付门禁</strong>
              <small>{gateLabel}</small>
              {joint ? (
                <span className={`ev-map-gate-joint ev-tone-text--${jointStateTone(joint.state)}`}>
                  联调 · {jointStateLabel(joint.state)}
                </span>
              ) : null}
            </div>

            {nodes.length === 0 ? (
              <div className="ev-star-hint" style={{ left: '50%', top: '50%' }}>
                <span className="ev-star-hint-icon">
                  <Route size={18} />
                </span>
                <strong>尚无协作拓扑</strong>
                <small>添加项目或生成方案后，这里会显示项目、契约与绑定关系。</small>
              </div>
            ) : null}

            {nodes.map((node, index) => {
              const yPercent = mapNodeYPercent(index, nodes.length)
              const status = nodeStatuses[index]!
              const binding = bindingForProject(projection.bindings, node.projectId)
              const ink = inkClass(index)
              const stepCount = status.steps.length
              return (
                <div
                  key={node.key}
                  className={`ev-map-node ev-map-project ev-ink--${ink}`}
                  data-live={status.tone === 'active' ? 'true' : undefined}
                  style={{ left: '50%', top: `${yPercent}%` }}
                >
                  <div className="ev-row ev-wrap">
                    <code className="ev-map-code">{node.projectCode}</code>
                    <strong>{node.projectName}</strong>
                    {status.access ? (
                      <span className={`ev-mini-tag ev-mini-tag--${status.access === 'write' ? 'write' : 'read'}`}>
                        {status.access === 'write' ? <Pencil size={10} /> : <Lock size={10} />}
                        {accessLabel(status.access)}
                      </span>
                    ) : null}
                  </div>
                  <small>
                    {node.displayName} · {node.roleLabel} · {stepCount} 步
                  </small>
                  <div className="ev-row ev-wrap ev-map-node-foot">
                    <span className={`ev-tone-text--${status.tone} ev-row-inline`}>
                      <i className={`ev-status-dot is-${status.tone}`} />
                      {status.label}
                    </span>
                    {binding ? (
                      <span className="ev-row-inline ev-muted">
                        <GitBranch size={11} />
                        {binding.branch || binding.state}
                      </span>
                    ) : (
                      <span className="ev-muted">未绑定</span>
                    )}
                  </div>
                  <span className="ev-map-detail ellipsis" title={status.detail}>
                    {status.detail}
                  </span>
                </div>
              )
            })}
          </div>
        </div>
      </section>

      <div className="ev-two-col">
        <SectionCard
          title="契约与交接"
          icon={<LinkIcon size={15} />}
          extra={contracts.length ? `${contracts.length} 个` : undefined}
        >
          {contracts.length === 0 ? (
            <p className="ev-muted ev-inline-empty">当前交付证据里还没有跨项目契约。</p>
          ) : (
            <ul className="ev-contract-list">
              {contracts.map((contract) => (
                <li key={contract.id}>
                  <div className="ev-row ev-wrap">
                    <strong>{contract.topic || contract.id}</strong>
                    <ToneBadge tone={contract.state === 'verified' || contract.state === 'passed' ? 'ok' : contract.state === 'failed' ? 'error' : 'info'}>
                      {contract.state || '—'}
                    </ToneBadge>
                    <span className="ev-muted">v{contract.version}</span>
                  </div>
                  <div className="ev-contract-route">
                    <ProjectChip code={contract.fromProjectCode} tone="blue" />
                    <ChevronRight size={12} />
                    <ProjectChip code={contract.toProjectCode} tone="lilac" />
                    <code className="ev-muted" title={contract.checksum}>
                      {shortHash(contract.checksum, 10)}
                    </code>
                  </div>
                  {contract.deliveryEvidence ? (
                    <p className="ev-contract-evidence">{contract.deliveryEvidence}</p>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </SectionCard>

        <SectionCard
          title="执行绑定"
          icon={<GitBranch size={15} />}
          extra={bindings.length ? `${bindings.length} 个` : undefined}
        >
          {bindings.length === 0 ? (
            <p className="ev-muted ev-inline-empty">尚无执行绑定，执行开始后会在此显示工作树与分支。</p>
          ) : (
            <ul className="ev-binding-list">
              {bindings.map((binding) => (
                <BindingRow key={binding.id} binding={binding} nodes={nodes} />
              ))}
            </ul>
          )}
        </SectionCard>
      </div>

      {takeoverTargets.length > 0 ? (
        <SectionCard title="接管目标" icon={<Wrench size={15} />} extra={`${takeoverTargets.length} 个项目`}>
          <div className="ev-row ev-wrap">
            {takeoverTargets.map((target) => (
              <span key={target.projectId} className="ev-contract-chip">
                <ProjectChip code={target.projectCode || shortId(target.projectId, 6)} />
                {target.projectName} · {target.displayName || '—'}
                {target.activeTakeoverId ? ' · 接管中' : ''}
              </span>
            ))}
          </div>
        </SectionCard>
      ) : null}

      <DecisionsSection projection={projection} conversationId={conversationId} onChanged={onChanged} />
    </div>
  )
}

function BindingRow({ binding, nodes }: { binding: HarnessBinding; nodes: ProjectNode[] }) {
  const code = nodes.find((node) => node.projectId === binding.projectId)?.projectCode ?? shortId(binding.projectId, 6)
  return (
    <li className="ev-binding-row">
      <div className="ev-row ev-wrap">
        <ProjectChip code={code} tone="blue" />
        <strong>harness {binding.harness}</strong>
        <ToneBadge tone={binding.state === 'active' ? 'ok' : 'warn'}>{binding.state}</ToneBadge>
      </div>
      <div className="ev-row ev-wrap ev-binding-meta">
        <span className="ev-row-inline">
          <GitBranch size={12} />
          <code>{binding.branch || '—'}</code>
        </span>
        <span className="ev-muted ellipsis" title={binding.worktreePath || ''}>
          {binding.worktreePath || '独立工作树'}
        </span>
        <span className="ev-muted ev-mono">
          {shortHash(binding.baseCommit)} → {shortHash(binding.headCommit)}
        </span>
      </div>
    </li>
  )
}

// ----------------------------------------------------------------- team summary

function TeamSummary({
  projection,
  onOpenCommunication,
}: {
  projection: ConversationProjection
  onOpenCommunication: () => void
}) {
  const plan = projection.plan
  const members = projection.members ?? []
  const topic = plan?.summary || projection.conversation.title || '当前协作'
  const brief = members
    .map((member) => {
      const steps = stepsForProject(plan, member.projectId)
      const step = steps[0]
      return `${member.displayName} · ${step?.title || member.roleLabel}`
    })
    .join('　')
  return (
    <section className="handoffs map-updates ev-team-summary">
      <div className="between">
        <h3>当前分工</h3>
        <button type="button" className="ev-link-btn muted" onClick={onOpenCommunication}>
          查看消息
          <ChevronRight size={12} aria-hidden="true" />
        </button>
      </div>
      <div className="team-brief">
        <span title={topic}>{topic}</span>
        {brief ? (
          <details>
            <summary><ChevronRight size={12} aria-hidden="true" />成员分工 · {members.length}</summary>
            <small>{brief}</small>
          </details>
        ) : null}
      </div>
    </section>
  )
}
