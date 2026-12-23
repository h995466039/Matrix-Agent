import { useState } from 'react'
import {
  Activity,
  BadgeCheck,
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
  Map,
  MessagesSquare,
  Network,
  Pencil,
  Route,
  ShieldCheck,
  Sparkles,
  Wrench,
  type LucideIcon,
} from 'lucide-react'
import type {
  ConversationProjection,
  HarnessBinding,
  RunAttempt,
  WorkConversationPlanStep,
} from '../../types'
import { targetInitials } from '../types'
import type { StudioConversationView, StudioLens } from '../types'
import { useProjects, useStudio, useStudioActions } from '../store'
import {
  DecisionsSection,
  EmptyCard,
  ProgressBar,
  ProjectChip,
  RunControls,
  SectionCard,
  ToneBadge,
} from './SharedBits'
import {
  acceptanceStateLabel,
  acceptanceStateTone,
  accessLabel,
  activeAttempts,
  activeDelivery,
  attemptDuration,
  attemptOutcomeLabel,
  attemptOutcomeTone,
  attemptStep,
  attemptsForNode,
  authorLabel,
  bindingForProject,
  decisionActionLabel,
  formatClock,
  formatDateTime,
  itemKindLabel,
  itemKindTone,
  itemProjectCode,
  isStepDone,
  jointStateLabel,
  jointStateTone,
  memberStateLabel,
  planProgress,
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

const LENS_OPTIONS: Array<{ key: StudioLens; label: string; Icon: LucideIcon }> = [
  { key: 'star', label: '星图', Icon: Network },
  { key: 'swarm', label: '蜂群泳道', Icon: Layers },
  { key: 'communication', label: '通信', Icon: MessagesSquare },
  { key: 'list', label: '列表', Icon: List },
  { key: 'map', label: '地图', Icon: Map },
]

interface NodeStatus {
  tone: Tone
  label: string
  detail: string
  access: 'read' | 'write' | null
  activeAttempt: RunAttempt | null
  latestAttempt: RunAttempt | null
  steps: WorkConversationPlanStep[]
  doneSteps: number
}

function computeNodeStatus(
  node: ProjectNode,
  projection: ConversationProjection,
  activeIds: Set<string>,
): NodeStatus {
  const steps = stepsForProject(projection.plan, node.projectId)
  const attempts = sortedAttempts(attemptsForNode(node, projection.attempts, steps))
  const activeAttempt =
    attempts.find((attempt) => attempt.outcome === 'pending' || activeIds.has(attempt.id)) ?? null
  const latestAttempt = attempts[0] ?? null
  const access: 'read' | 'write' | null = steps.some((step) => step.access === 'write')
    ? 'write'
    : steps.length > 0
      ? 'read'
      : null
  const doneSteps = steps.filter(isStepDone).length
  const base = { access, activeAttempt, latestAttempt, steps, doneSteps }

  if (activeAttempt) {
    const step = attemptStep(activeAttempt, projection.plan)
    return {
      ...base,
      tone: 'active',
      label: `运行中 · #${activeAttempt.attemptNo}`,
      detail: step?.title || `${activeAttempt.harness || 'agent'} 执行中`,
    }
  }
  if (latestAttempt?.outcome === 'failed') {
    const step = attemptStep(latestAttempt, projection.plan)
    return {
      ...base,
      tone: 'warn',
      label: `失败待处理 · #${latestAttempt.attemptNo}`,
      detail: step?.title || '执行失败，等待重试或返工',
    }
  }
  const failingStep = steps.find(
    (step) =>
      ['failed', 'blocked'].includes(step.state ?? '') ||
      ['failed', 'rejected', 'rework'].includes(step.acceptanceState ?? ''),
  )
  if (failingStep) {
    return {
      ...base,
      tone: 'warn',
      label: stepStateLabel(failingStep.state),
      detail: failingStep.title,
    }
  }
  const runningStep = steps.find((step) => ['running', 'executing', 'in_progress'].includes(step.state ?? ''))
  if (runningStep) {
    return { ...base, tone: 'active', label: '执行中', detail: runningStep.title }
  }
  if (steps.length > 0 && doneSteps === steps.length) {
    return { ...base, tone: 'ok', label: '已完成', detail: `${steps.length} 步已验收` }
  }
  const pendingStep = steps.find((step) => !isStepDone(step))
  const idleLabel = memberStateLabel(node.state)
  return {
    ...base,
    tone: 'idle',
    label: steps.length > 0 ? (idleLabel === '待命' ? '等待执行' : idleLabel) : idleLabel,
    detail: pendingStep?.title || (node.memberId ? '等待任务派发' : '尚未分配执行成员'),
  }
}

function inkClass(index: number): 'blue' | 'lilac' {
  return index % 2 === 0 ? 'blue' : 'lilac'
}

function edgePath(x1: number, y1: number, x2: number, y2: number): string {
  return `M ${x1} ${y1} C ${x1 + 130} ${y1}, ${x2 - 130} ${y2}, ${x2} ${y2}`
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
  memberCount,
}: {
  lens: StudioLens
  projectCount: number
  memberCount: number
}) {
  const actions = useStudioActions()
  const storeLens = useStudio((state) => state.lens)
  const active = lens || storeLens
  return (
    <div className="ev-lenses">
      <div className="ev-lens-tabs" role="tablist" aria-label="协作视图">
        {LENS_OPTIONS.map(({ key, label, Icon }) => (
          <button
            key={key}
            type="button"
            role="tab"
            className="ev-lens-tab"
            data-lens={key}
            aria-selected={active === key}
            aria-pressed={active === key}
            onClick={() => actions.setLens(key)}
            title={`切换到${label}`}
          >
            <Icon size={15} />
            <span>{label}</span>
          </button>
        ))}
      </div>
      <small className="ev-lenses-count">
        {projectCount} 个项目 · {memberCount} 成员
      </small>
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
  const activeLens: StudioLens = lens || 'star'

  return (
    <div className="ev-root" data-view={view} data-lens={activeLens}>
      <LensTabs lens={activeLens} projectCount={nodes.length} memberCount={projection?.members.length ?? 0} />
      {!projection || !cid ? (
        <EmptyCard
          icon={<Network size={20} />}
          title="协作视图等待会话"
          hint="选择或发送一条需要多个项目协作的任务后，这里会展示项目成员、执行尝试、契约交接与交付门禁。"
        />
      ) : (
        <>
          <RunControls projection={projection} conversationId={cid} onChanged={onChanged} />
          {activeLens === 'star' ? (
            <StarLens projection={projection} nodes={nodes} lookup={lookup} />
          ) : null}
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
          {activeLens !== 'communication' ? (
            <TeamSummary projection={projection} onOpenCommunication={() => actions.setLens('communication')} />
          ) : null}
        </>
      )}
    </div>
  )
}

// ------------------------------------------------------------------ Star lens

function StarLens({
  projection,
  nodes,
  lookup,
}: {
  projection: ConversationProjection
  nodes: ProjectNode[]
  lookup: Partial<ProjectLookup>
}) {
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const plan = projection.plan ?? null
  const progress = planProgress(plan)
  const activeIds = new Set(projection.activeAttemptIds ?? [])
  const statuses = nodes.map((node) => ({ node, status: computeNodeStatus(node, projection, activeIds) }))
  const selected = statuses.find((entry) => entry.node.key === selectedKey) ?? null
  const delivery = activeDelivery(projection)
  const gateBlockers = projection.deliveryGate?.blockers ?? []
  const joint = projection.jointTest

  const gate: { tone: Tone; label: string; detail: string } = (() => {
    if (!delivery) {
      return { tone: 'idle', label: '待交付', detail: `阶段 · ${projection.phaseLabel || projection.phase}` }
    }
    if (delivery.state === 'accepted') {
      return { tone: 'ok', label: '已签收', detail: `交付 v${delivery.revision}` }
    }
    if (delivery.state === 'rework_requested') {
      return { tone: 'warn', label: '已请求返工', detail: `交付 v${delivery.revision}` }
    }
    if (delivery.state === 'superseded') {
      return { tone: 'idle', label: '已被取代', detail: `交付 v${delivery.revision}` }
    }
    if (gateBlockers.length > 0) {
      return {
        tone: 'warn',
        label: `待验证 · ${gateBlockers.length} 项阻塞`,
        detail: joint?.state ? `联调 ${jointStateLabel(joint.state)}` : gateBlockers[0] || '交付门禁未满足',
      }
    }
    return { tone: 'active', label: '待签收', detail: `交付 v${delivery.revision} · 门禁通过` }
  })()

  const stageHeight = Math.max(390, statuses.length * 132 + 70)
  const hubPoint = { x: 150, y: 250 }
  const gatePoint = { x: 850, y: 250 }
  const positions = statuses.map((entry, index) => {
    const count = statuses.length
    const yPercent =
      count === 1 ? 50 : count === 2 ? (index === 0 ? 27 : 73) : 16 + (index * 68) / (count - 1)
    return {
      ...entry,
      index,
      ink: inkClass(index),
      xPercent: 47,
      yPercent,
      svgX: 470,
      svgY: yPercent * 5,
    }
  })

  const latestDelivery = delivery ?? sortedDeliveries(projection)[0] ?? null
  const contracts = latestDelivery?.evidence?.contracts ?? []
  const contractLines = contracts
    .map((contract) => {
      const from = positions.find((entry) => entry.node.projectCode === contract.fromProjectCode)
      const to = positions.find((entry) => entry.node.projectCode === contract.toProjectCode)
      if (!from || !to) return null
      return { contract, from, to }
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null)

  return (
    <div className="ev-star-wrap">
      <section className="ev-star-panel" aria-label="协作星图">
        <div className="ev-star-stage" style={{ minHeight: stageHeight }}>
        <svg
          className="ev-star-svg"
          viewBox="0 0 1000 500"
          preserveAspectRatio="none"
          aria-hidden="true"
        >
          {positions.map((pos) => {
            const live = pos.status.activeAttempt !== null
            const path = edgePath(hubPoint.x, hubPoint.y, pos.svgX, pos.svgY)
            return (
              <g key={`hub-edge-${pos.node.key}`} className={`ev-edge-group ev-ink--${pos.ink}${live ? ' is-live' : ''}`}>
                <path className="ev-edge-haze" d={path} />
                <path className="ev-edge" d={path} />
                <path className="ev-edge-pulse" d={path} pathLength={100} />
              </g>
            )
          })}
          {positions.map((pos) => {
            const live = pos.status.activeAttempt !== null
            const path = edgePath(pos.svgX, pos.svgY, gatePoint.x, gatePoint.y)
            return (
              <g key={`gate-edge-${pos.node.key}`} className={`ev-edge-group ev-edge-group--gate${live ? ' is-live' : ''}`}>
                <path className="ev-edge" d={path} />
                <path className="ev-edge-pulse" d={path} pathLength={100} />
              </g>
            )
          })}
          {contractLines.map(({ contract, from, to }) => {
            const midX = 640
            const path = `M ${from.svgX} ${from.svgY} C ${midX} ${from.svgY}, ${midX} ${to.svgY}, ${to.svgX} ${to.svgY}`
            return (
              <g key={`contract-edge-${contract.id}`} className="ev-edge-group ev-edge-group--contract">
                <path className="ev-edge" d={path} />
              </g>
            )
          })}
        </svg>
          <div className="ev-star-node ev-star-hub" style={{ left: '15%', top: '50%' }}>
            <span className="ev-hub-orb">
              <Sparkles size={22} />
            </span>
            <strong>协调员 Matrix</strong>
            <small>{projection.phaseLabel || projection.phase}</small>
            <span className="ev-star-meta">
              计划 {progress.done}/{progress.total}
            </span>
          </div>

          <div className={`ev-star-node ev-star-gate ev-tone-card--${gate.tone}`} style={{ left: '85%', top: '50%' }}>
            <span className="ev-gate-shield">
              <ShieldCheck size={22} />
            </span>
            <strong>交付门禁</strong>
            <small>{gate.label}</small>
            <span className="ev-star-meta" title={gate.detail}>
              {gate.detail}
            </span>
          </div>

          {positions.length === 0 ? (
            <div className="ev-star-hint" style={{ left: '47%', top: '50%' }}>
              <span className="ev-star-hint-icon">
                <Route size={18} />
              </span>
              <strong>尚未添加项目成员</strong>
              <small>把项目加入会话后，成员与执行状态会出现在星图上。</small>
            </div>
          ) : null}

          {positions.map((pos) => {
            const { node, status, ink } = pos
            const isSelected = selectedKey === node.key
            return (
              <button
                key={node.key}
                type="button"
                className={`ev-star-node ev-star-project ev-ink--${ink}${isSelected ? ' is-selected' : ''}${status.activeAttempt ? ' is-live' : ''}`}
                style={{ left: `${pos.xPercent}%`, top: `${pos.yPercent}%` }}
                aria-pressed={isSelected}
                onClick={() => setSelectedKey(isSelected ? null : node.key)}
                title={`${node.projectCode} · ${node.projectName} — 点击查看详情`}
              >
                <span className="ev-star-project-head">
                  <code className="ev-star-code">{node.projectCode}</code>
                  {status.access ? (
                    <span className={`ev-mini-tag ev-mini-tag--${status.access === 'write' ? 'write' : 'read'}`}>
                      {status.access === 'write' ? <Pencil size={10} /> : <Lock size={10} />}
                      {accessLabel(status.access)}
                    </span>
                  ) : null}
                </span>
                <span className="ev-star-project-name">{node.projectName}</span>
                <span className="ev-star-person">
                  {node.displayName}
                  <small>{node.roleLabel}</small>
                </span>
                <span className={`ev-star-state ev-tone-text--${status.tone}`}>
                  <i className={`ev-status-dot is-${status.tone}`} />
                  {status.label}
                </span>
                <span className="ev-star-detail" title={status.detail}>
                  {status.detail}
                </span>
              </button>
            )
          })}
        </div>

        <footer className="ev-star-foot">
          <div className="ev-star-foot-main">
            <span className="ev-field-label">当前分工</span>
            <span className="ellipsis">{plan?.summary || projection.conversation.title || '等待分工'}</span>
          </div>
          <div className="ev-row ev-wrap">
            {contractLines.length > 0
              ? contracts.map((contract) => (
                  <span key={contract.id} className="ev-contract-chip" title={contract.deliveryEvidence || contract.topic}>
                    <LinkIcon size={12} />
                    {contract.topic || contract.id} v{contract.version} · {contract.state}
                  </span>
                ))
              : positions.length > 0
                ? positions.map((pos) => (
                    <span key={`foot-${pos.node.key}`} className={`ev-contract-chip ev-ink--${pos.ink}`}>
                      <span className="ev-dot" />
                      {pos.node.projectCode} · {pos.status.label}
                    </span>
                  ))
                : null}
          </div>
        </footer>
      </section>

      {selected ? (
        <StarInspector entry={selected} projection={projection} lookup={lookup} />
      ) : (
        <p className="ev-star-tip">
          <Info size={13} />
          点击星图中的项目节点查看成员、绑定、步骤与最新尝试详情。
        </p>
      )}
    </div>
  )
}

function StarInspector({
  entry,
  projection,
  lookup,
}: {
  entry: { node: ProjectNode; status: NodeStatus }
  projection: ConversationProjection
  lookup: Partial<ProjectLookup>
}) {
  const { node, status } = entry
  const binding = bindingForProject(projection.bindings, node.projectId)
  const code = node.projectCode || lookup.codeOf?.(node.projectId) || shortId(node.projectId, 6)
  return (
    <section className={`ev-inspector-strip ev-ink--${status.access === 'write' ? 'lilac' : 'blue'}`}>
      <header className="between">
        <div className="ev-row ev-wrap">
          <ProjectChip code={code} tone="blue" />
          <strong>{node.projectName}</strong>
          <span className="ev-muted">
            {node.displayName} · {node.roleLabel}
          </span>
          <ToneBadge tone={status.tone}>{status.label}</ToneBadge>
          {status.access ? (
            <ToneBadge tone={status.access === 'write' ? 'warn' : 'info'}>
              {status.access === 'write' ? <Pencil size={11} /> : <Lock size={11} />}
              {accessLabel(status.access)}
            </ToneBadge>
          ) : null}
        </div>
        <small className="ev-muted">
          {status.doneSteps}/{status.steps.length} 步完成
        </small>
      </header>
      <div className="ev-inspector-grid">
        <div>
          <span className="ev-field-label">最新执行</span>
          {status.activeAttempt || status.latestAttempt ? (
            <div className="ev-stack">
              <span className="ev-mono">
                #{status.latestAttempt?.attemptNo} · {attemptOutcomeLabel(status.latestAttempt?.outcome)}
              </span>
              <small className="ev-muted">
                {status.latestAttempt?.harness || 'agent'} · {formatDateTime(status.latestAttempt?.startedAt)}
                {status.latestAttempt?.endedAt ? ` → ${formatDateTime(status.latestAttempt.endedAt)}` : ''}
                {attemptDuration(status.latestAttempt) ? ` · ${attemptDuration(status.latestAttempt)}` : ''}
              </small>
            </div>
          ) : (
            <span className="ev-muted">尚无执行尝试</span>
          )}
        </div>
        <div>
          <span className="ev-field-label">绑定</span>
          {binding ? (
            <div className="ev-stack">
              <span className="ev-row ev-wrap">
                <GitBranch size={12} />
                <span className="ev-mono">{binding.branch || '—'}</span>
                <ToneBadge tone={binding.state === 'active' ? 'ok' : 'warn'}>{binding.state}</ToneBadge>
              </span>
              <small className="ev-muted ellipsis" title={binding.worktreePath || ''}>
                {binding.harness} · {binding.worktreePath || '独立工作树'} · {shortHash(binding.headCommit)}
              </small>
            </div>
          ) : (
            <span className="ev-muted">尚无执行绑定</span>
          )}
        </div>
        <div>
          <span className="ev-field-label">步骤</span>
          {status.steps.length === 0 ? (
            <span className="ev-muted">尚无计划步骤</span>
          ) : (
            <div className="ev-row ev-wrap">
              {status.steps.map((step) => (
                <ToneBadge key={step.id} tone={stepStateTone(step.state)} title={step.description || step.title}>
                  {step.orderIndex != null ? `${step.orderIndex + 1}. ` : ''}
                  {step.title || step.id}
                </ToneBadge>
              ))}
            </div>
          )}
        </div>
      </div>
      {status.steps.some((step) => step.blockedBy?.length) ? (
        <div className="ev-inspector-blocks">
          {status.steps.flatMap((step) =>
            (step.blockedBy ?? []).map((block, index) => (
              <span key={`${step.id}-${index}`} className="ev-blocked-inline">
                <span className="ev-warn-text">{step.title}：</span>
                {block.reason}
              </span>
            )),
          )}
        </div>
      ) : null}
    </section>
  )
}

// ----------------------------------------------------------------- Swarm lens

function SwarmLens({ projection, nodes }: { projection: ConversationProjection; nodes: ProjectNode[] }) {
  const activeIds = new Set(projection.activeAttemptIds ?? [])
  const activeCount = activeAttempts(projection).length

  return (
    <section className="ev-card ev-swarm">
      <header className="ev-card-head">
        <div className="ev-card-title">
          <span className="ev-card-icon">
            <Layers size={15} />
          </span>
          <h3>蜂群泳道</h3>
          <span className="ev-card-extra">
            {nodes.length} 条泳道 · {activeCount} 路在途
          </span>
        </div>
      </header>
      <div className="ev-card-body">
        {nodes.length === 0 ? (
          <p className="ev-muted ev-inline-empty">尚无项目成员，无法绘制泳道。</p>
        ) : (
          <div className="ev-lanes">
            {nodes.map((node, index) => {
              const steps = stepsForProject(projection.plan, node.projectId)
              const status = computeNodeStatus(node, projection, activeIds)
              const attempts = attemptsForNode(node, projection.attempts, steps).sort((left, right) => {
                const lt = left.startedAt ? new Date(left.startedAt).getTime() : 0
                const rt = right.startedAt ? new Date(right.startedAt).getTime() : 0
                return lt - rt
              })
              const ink = inkClass(index)
              return (
                <div key={node.key} className={`ev-lane ev-ink--${ink}`}>
                  <div className="ev-lane-owner">
                    <div className="ev-lane-person">
                      <span className={`ev-avatar ev-avatar--${ink}`}>{targetInitials(node.displayName || node.projectCode)}</span>
                      <div className="ev-stack">
                        <strong>
                          {node.projectCode} · {node.projectName}
                        </strong>
                        <small>
                          {node.displayName} · {node.roleLabel}
                        </small>
                      </div>
                    </div>
                    <div className="ev-row ev-wrap ev-lane-meta">
                      <ToneBadge tone={status.tone}>{status.label}</ToneBadge>
                      {status.access ? (
                        <ToneBadge tone={status.access === 'write' ? 'warn' : 'info'}>
                          {status.access === 'write' ? <Pencil size={11} /> : <Lock size={11} />}
                          {accessLabel(status.access)}
                        </ToneBadge>
                      ) : null}
                    </div>
                    <small className="ev-muted">
                      {status.doneSteps}/{steps.length} 步完成 · {attempts.length} 次尝试
                    </small>
                  </div>
                  <div className="ev-lane-track">
                    {attempts.length === 0 ? (
                      <span className="ev-lane-wait">
                        <Clock size={14} />
                        {status.detail}
                      </span>
                    ) : (
                      attempts.map((attempt) => {
                        const step = attemptStep(attempt, projection.plan)
                        const running = attempt.outcome === 'pending' || activeIds.has(attempt.id)
                        const tone: 'active' | 'error' | 'idle' | 'ok' = running
                          ? 'active'
                          : attempt.outcome === 'failed'
                            ? 'error'
                            : attempt.outcome === 'canceled'
                              ? 'idle'
                              : 'ok'
                        const duration = attemptDuration(attempt)
                        return (
                          <article key={attempt.id} className={`ev-run ev-run--${tone}`}>
                            <header className="ev-run-head">
                              <span className="ev-run-no">#{attempt.attemptNo}</span>
                              <strong className="ev-run-title">{step?.title || '执行尝试'}</strong>
                              <ToneBadge tone={running ? 'active' : attemptOutcomeTone(attempt.outcome)}>
                                {running ? '运行中' : attemptOutcomeLabel(attempt.outcome)}
                              </ToneBadge>
                            </header>
                            <ProgressBar
                              value={100}
                              tone={tone}
                              animated={running}
                              label={`尝试 #${attempt.attemptNo} 进度`}
                            />
                            <footer className="ev-run-foot">
                              <span className="ev-row-inline">
                                <Clock size={12} />
                                {formatClock(attempt.startedAt) || '—'}
                                {attempt.endedAt ? ` → ${formatClock(attempt.endedAt)}` : running ? ' → 运行中' : ''}
                                {duration ? ` · ${duration}` : ''}
                              </span>
                              <span className="ev-mono">
                                {shortHash(attempt.baseCommit)} → {shortHash(attempt.headCommit)}
                              </span>
                            </footer>
                            <small className="ev-muted ev-run-id">
                              {attempt.harness || 'agent'} · {shortId(attempt.id, 12)}
                            </small>
                          </article>
                        )
                      })
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        )}
        {nodes.length > 0 ? (
          <div className="ev-swarm-steps">
            {nodes.map((node, index) => {
              const steps = stepsForProject(projection.plan, node.projectId)
              if (steps.length === 0) return null
              return (
                <div key={`swarm-steps-${node.key}`} className="ev-swarm-step-row">
                  <ProjectChip code={node.projectCode} tone={inkClass(index)} />
                  <div className="ev-row ev-wrap">
                    {steps.map((step) => (
                      <ToneBadge key={step.id} tone={stepStateTone(step.state)} title={step.description || step.title}>
                        {step.orderIndex != null ? `${step.orderIndex + 1}. ` : ''}
                        {step.title || step.id} · {stepStateLabel(step.state)}
                      </ToneBadge>
                    ))}
                  </div>
                </div>
              )
            })}
          </div>
        ) : null}
      </div>
    </section>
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
    .reverse()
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
                      <time className="ev-muted">{formatDateTime(item.createdAt)}</time>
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
                  <time className="ev-muted">{formatDateTime(decision.createdAt)}</time>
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

  return (
    <div className="ev-list-view">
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
              const step = attemptStep(attempt, projection.plan)
              const running = attempt.outcome === 'pending' || activeIds.has(attempt.id)
              return (
                <li key={attempt.id} className="ev-attempt-row">
                  <div className="ev-attempt-head">
                    <ProjectChip code={code} tone="lilac" />
                    <strong className="ev-mono">#{attempt.attemptNo}</strong>
                    <ToneBadge tone={running ? 'active' : attemptOutcomeTone(attempt.outcome)}>
                      {running ? '运行中' : attemptOutcomeLabel(attempt.outcome)}
                    </ToneBadge>
                    <span className="ev-attempt-step ellipsis">{step?.title || '执行尝试'}</span>
                  </div>
                  <div className="ev-attempt-meta">
                    <span>{member ? `${member.displayName} · ${member.roleLabel}` : '未分配成员'}</span>
                    <span>harness {attempt.harness || '—'}</span>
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
  const gateBlockers = projection.deliveryGate?.blockers ?? []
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

  return (
    <div className="ev-map-view">
      <section className="ev-card ev-topology">
        <header className="ev-card-head">
          <div className="ev-card-title">
            <span className="ev-card-icon">
              <Map size={15} />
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
                return (
                  <g key={`map-edge-${index}`} className={`ev-edge-group ev-ink--${ink}`}>
                    <path className="ev-edge" d={`M 120 250 C 230 250, 270 ${y}, 360 ${y}`} />
                    <path className="ev-edge ev-edge--dashed" d={`M 640 ${y} C 730 ${y}, 770 250, 880 250`} />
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
              <strong>Matrix</strong>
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
              const status = computeNodeStatus(node, projection, activeIds)
              const binding = bindingForProject(projection.bindings, node.projectId)
              const ink = inkClass(index)
              const stepCount = status.steps.length
              return (
                <div
                  key={node.key}
                  className={`ev-map-node ev-map-project ev-ink--${ink}`}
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
  return (
    <section className="ev-team-summary">
      <div className="between">
        <h3>当前分工</h3>
        <button type="button" className="ev-link-btn" onClick={onOpenCommunication}>
          查看消息
          <ChevronRight size={13} />
        </button>
      </div>
      <p className="ev-team-topic">{topic}</p>
      <div className="ev-team-brief">
        {members.length === 0 ? (
          <span className="ev-muted">尚无成员分工。</span>
        ) : (
          members.map((member, index) => {
            const steps = stepsForProject(plan, member.projectId)
            const step = steps[0]
            return (
              <span key={member.id} className="ev-brief-item">
                <ProjectChip code={member.projectCode} tone={inkClass(index)} />
                <strong>{member.displayName}</strong>
                <span className="ev-muted">
                  {member.roleLabel}
                  {step?.title ? ` · ${step.title}` : ''}
                </span>
              </span>
            )
          })
        )}
      </div>
    </section>
  )
}
