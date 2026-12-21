import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import {
  Activity, AlertTriangle, Check, ChevronRight, CircleAlert, Clock3, FileText,
  GitBranch, List, Maximize2, MessageSquare, Minus, Network, Plus, ShieldAlert, X,
} from 'lucide-react'
import type {
  ConversationProjection,
  Locale,
  RunAttempt,
  WorkConversationItem,
} from '../../types'
import {
  askTargetForNode,
  askTargetLabel,
  blockerText,
  collabStatusLabel,
  collabStatusTone,
  collaborationActivitySummary,
  evidenceHeadline,
  evidenceSnippet,
  findCollabNode,
  moveListSelection,
  type CollabLens,
  type CollabModel,
  type CollabNode,
  type CollabStepNode,
  type CollabUiState,
} from './collabModel'

interface CollaborationWorkspaceProps {
  locale: Locale
  view: ConversationProjection
  model: CollabModel
  ui: CollabUiState
  readOnly?: boolean
  onUiChange: (next: CollabUiState) => void
  onAskNode: (node: CollabNode, action?: 'ask' | 'modify') => void
  onOpenTimeline: (seq?: number) => void
}

type NodeFilter = 'all' | 'blocked' | 'members'

function t(locale: Locale, zh: string, en: string): string {
  return locale === 'zh' ? zh : en
}

function timeLabel(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.valueOf())) return iso
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

function planStateLabel(state: string | null, locale: Locale): string {
  if (!state) return t(locale, '未记录', 'Not recorded')
  const map: Record<string, [string, string]> = {
    proposed: ['待授权', 'Awaiting authorization'],
    authorized: ['已授权', 'Authorized'],
    executing: ['执行中', 'Executing'],
    verifying: ['验证中', 'Verifying'],
    completed: ['已完成', 'Completed'],
    passed: ['已通过', 'Passed'],
    blocked: ['受阻', 'Blocked'],
    superseded: ['已替代', 'Superseded'],
  }
  return (map[state] ?? [state, state])[locale === 'en' ? 1 : 0]
}

function accessLabel(access: CollabStepNode['access'], locale: Locale): string {
  if (access === 'write') return t(locale, '可写', 'Write')
  if (access === 'read') return t(locale, '只读', 'Read only')
  return t(locale, '权限未记录', 'Access not recorded')
}

function attemptOutcomeLabel(outcome: RunAttempt['outcome'], locale: Locale): string {
  const map: Record<RunAttempt['outcome'], [string, string]> = {
    pending: ['执行中', 'Running'],
    completed: ['已完成', 'Completed'],
    passed: ['已通过', 'Passed'],
    failed: ['未完成', 'Failed'],
    canceled: ['已停止', 'Canceled'],
  }
  return map[outcome][locale === 'en' ? 1 : 0]
}

function attemptConfigSummary(attempt: RunAttempt): string[] {
  const config = attempt.configSnapshot ?? {}
  const entries: string[] = []
  for (const key of ['provider', 'model', 'reasoningEffort', 'reasoning']) {
    const value = config[key]
    if (typeof value === 'string' && value.trim()) entries.push(value.trim())
  }
  if (typeof config.stepId === 'string' && config.stepId) entries.push(`step ${config.stepId}`)
  return entries
}

function coordinatorJobKindLabel(
  kind: NonNullable<ConversationProjection['coordinator']>['jobs'][number]['kind'],
  locale: Locale,
): string {
  if (kind === 'route') return t(locale, '自动选仓', 'Auto routing')
  if (kind === 'investigate') return t(locale, '逐仓调查', 'Repository investigation')
  if (kind === 'plan') return t(locale, '方案起草', 'Plan drafting')
  return t(locale, '调查汇总', 'Investigation summary')
}

function coordinatorStatusLabel(status: string, locale: Locale): string {
  const labels: Record<string, [string, string]> = {
    queued: ['排队中', 'Queued'],
    running: ['进行中', 'Running'],
    completed: ['已完成', 'Completed'],
    failed: ['已失败', 'Failed'],
    canceled: ['已取消', 'Canceled'],
    pending: ['待开始', 'Pending'],
    active: ['进行中', 'Active'],
  }
  const entry = labels[status] ?? [status, status]
  return entry[locale === 'en' ? 1 : 0]
}

function CoordinatorSummary({
  locale,
  coordinator,
}: {
  locale: Locale
  coordinator: NonNullable<ConversationProjection['coordinator']>
}) {
  const phaseLabel =
    locale === 'en' ? coordinator.phaseLabelEn : coordinator.phaseLabel
  const tone =
    coordinator.state === 'failed'
      ? 'danger'
      : coordinator.state === 'canceled'
        ? 'muted'
        : coordinator.state === 'completed' || coordinator.phase === 'done'
          ? 'success'
          : 'running'
  const currentJob = coordinator.currentJob
  return (
    <section
      className="v5-coordinator-strip"
      data-tone={tone}
      data-state={coordinator.state}
      data-phase={coordinator.phase}
      aria-label={t(
        locale,
        `自动协调状态：${phaseLabel}`,
        `Automatic coordination status: ${phaseLabel}`,
      )}
    >
      <div className="v5-coordinator-head">
        <span className="v5-coordinator-mark" aria-hidden="true">
          <Network size={14} />
        </span>
        <div className="v5-coordinator-title">
          <strong>
            {t(locale, '自动协调', 'Auto coordination')} · {phaseLabel}
          </strong>
          <span>
            {coordinator.summary ||
              t(
                locale,
                '协调员按最少必要仓库判断范围，所有写入都必须等待显式授权。',
                'The coordinator selects only necessary repositories; every write waits for explicit authorization.',
              )}
          </span>
        </div>
        <div className="v5-coordinator-counts" aria-label={t(locale, '选仓计数', 'Repository selection counts')}>
          <span data-kind="selected">
            {t(locale, '纳入', 'Selected')} <b>{coordinator.selected.length}</b>
          </span>
          <span data-kind="excluded">
            {t(locale, '暂不纳入', 'Excluded')} <b>{coordinator.excluded.length}</b>
          </span>
        </div>
      </div>

      {(coordinator.selected.length > 0 || coordinator.excluded.length > 0) && (
        <div className="v5-coordinator-projects">
          {coordinator.selected.map((item) => (
            <article
              key={`selected:${item.projectId}`}
              className="v5-coordinator-project"
              data-kind="selected"
              data-status={item.status}
              title={`${item.projectCode} · ${item.reason}${item.focus ? ` · ${t(locale, '关注', 'Focus')}：${item.focus}` : ''}`}
            >
              <div className="v5-coordinator-project-head">
                <code>{item.projectCode}</code>
                <span>{coordinatorStatusLabel(item.status, locale)}</span>
              </div>
              <p>{item.reason}</p>
              <small>
                {item.focus && `${t(locale, '关注', 'Focus')}：${item.focus}`}
                {item.summary && `${item.focus ? ' · ' : ''}${item.summary}`}
              </small>
              {item.evidenceSeqs.length > 0 && (
                <small className="v5-coordinator-evidence">
                  {t(locale, '证据', 'Evidence')} {item.evidenceSeqs.map((seq) => `#${seq}`).join(' ')}
                </small>
              )}
            </article>
          ))}
          {coordinator.excluded.map((item) => (
            <article
              key={`excluded:${item.projectId}`}
              className="v5-coordinator-project"
              data-kind="excluded"
              title={`${item.projectCode} · ${item.reason}`}
            >
              <div className="v5-coordinator-project-head">
                <code>{item.projectCode}</code>
                <span>{t(locale, '未纳入本轮', 'Not selected')}</span>
              </div>
              <p>{item.reason}</p>
            </article>
          ))}
        </div>
      )}

      {(currentJob || coordinator.error || coordinator.planId) && (
        <div className="v5-coordinator-current">
          {currentJob && (
            <span>
              <b>{t(locale, '当前作业', 'Current job')}</b>{' '}
              {coordinatorJobKindLabel(currentJob.kind, locale)}
              {currentJob.projectCode ? ` · ${currentJob.projectCode}` : ''}
              {currentJob.focus ? ` · ${currentJob.focus}` : ''}
              {' · '}
              {coordinatorStatusLabel(currentJob.state, locale)}
            </span>
          )}
          {coordinator.planId && (
            <span>
              <b>{t(locale, '方案', 'Plan')}</b>{' '}
              {coordinator.phase === 'awaiting_authorization'
                ? t(locale, '已生成，等待显式授权', 'Ready, awaiting explicit authorization')
                : coordinator.phase === 'executing'
                  ? t(locale, '已授权，正在执行', 'Authorized and executing')
                  : t(locale, '已关联当前协作方案', 'Linked to the current collaboration plan')}
            </span>
          )}
          {coordinator.error && (
            <span className="v5-coordinator-error" role="alert">
              <AlertTriangle size={12} /> {coordinator.error}
            </span>
          )}
        </div>
      )}
    </section>
  )
}

function nodeTitle(node: CollabNode): string {
  return node.kind === 'member' ? `${node.projectCode} · ${node.title}` : node.title
}

function nodeProjectId(node: CollabNode): string {
  return node.projectId
}

function nodeMatchesFilter(node: CollabNode, filter: NodeFilter, projectId: string): boolean {
  if (projectId && nodeProjectId(node) !== projectId) return false
  if (filter === 'blocked') return node.kind === 'member' ? node.blockedSteps > 0 : node.blocked
  if (filter === 'members') return node.kind === 'member'
  return true
}

export function CollaborationPulse({
  locale,
  view,
  model,
  active,
  onOpen,
}: {
  locale: Locale
  view: ConversationProjection
  model: CollabModel
  active: boolean
  onOpen: () => void
}) {
  const running = view.activeAttemptIds.length
  const blocked = model.counts.blocked
  const label = collaborationActivitySummary(model, view, locale)
  return (
    <button
      className="v5-collab-pulse"
      data-active={active}
      onClick={onOpen}
      aria-label={t(locale, `协作脉搏：${label}，打开星图`, `Collaboration pulse: ${label}. Open star map`)}
    >
      <span className="v5-pulse-map" aria-hidden="true">
        <i className="is-core" />
        <i className={running ? 'is-running' : ''} />
        <i className={blocked ? 'is-blocked' : ''} />
        <i />
      </span>
      <span className="v5-pulse-copy">
        <strong>{t(locale, '协作脉搏', 'Collaboration pulse')}</strong>
        <small>{label}</small>
      </span>
    </button>
  )
}

export function CollaborationWorkspace({
  locale,
  view,
  model,
  ui,
  readOnly = false,
  onUiChange,
  onAskNode,
  onOpenTimeline,
}: CollaborationWorkspaceProps) {
  const [filter, setFilter] = useState<NodeFilter>('all')
  const [projectId, setProjectId] = useState('')
  const selected = findCollabNode(model, ui.nodeId)
  const selectedMissing = Boolean(ui.nodeId && !selected)
  const selectedVisible = selected ? nodeMatchesFilter(selected, filter, projectId) : false
  const visibleNodeCount = model.nodes.filter((node) => nodeMatchesFilter(node, filter, projectId)).length
  const hiddenCount = model.nodes.length - visibleNodeCount
  const active = view.activeAttemptIds.length
  const lensOptions: Array<{ id: CollabLens; label: string; icon: typeof Network }> = [
    { id: 'star', label: t(locale, '星图', 'Star map'), icon: Network },
    { id: 'swarm', label: t(locale, '蜂群', 'Swarm'), icon: Activity },
    { id: 'list', label: t(locale, '列表', 'List'), icon: List },
  ]
  const projectOptions = useMemo(
    () => model.memberNodes.map((node) => ({ id: node.projectId, code: node.projectCode, name: node.projectName })),
    [model.memberNodes],
  )

  const selectNode = (nodeId: string | null) => {
    onUiChange({ ...ui, nodeId })
  }

  return (
    <section className="v5-collab-workspace" aria-label={t(locale, '多项目协作工作面', 'Multi-project collaboration workspace')}>
      <div className="v5-collab-toolbar">
        <div className="v5-lens-tabs" role="tablist" aria-label={t(locale, '协作镜头', 'Collaboration lens')}>
          {lensOptions.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              role="tab"
              aria-selected={ui.lens === id}
              className="v5-lens-tab"
              data-active={ui.lens === id}
              onClick={() => onUiChange({ ...ui, lens: id })}
            >
              <Icon size={14} /> {label}
            </button>
          ))}
        </div>
        <div className="v5-collab-filters" role="group" aria-label={t(locale, '节点筛选', 'Node filters')}>
          <button className="v5-filter-chip" data-active={filter === 'all'} onClick={() => setFilter('all')}>
            {t(locale, '全部节点', 'All nodes')} <b>{model.nodes.length}</b>
          </button>
          <button className="v5-filter-chip" data-active={filter === 'blocked'} data-warn={model.counts.blocked > 0} onClick={() => setFilter('blocked')}>
            {t(locale, '只看阻塞', 'Blocked only')} <b>{model.counts.blocked}</b>
          </button>
          <button className="v5-filter-chip" data-active={filter === 'members'} onClick={() => setFilter('members')}>
            {t(locale, '仓库成员', 'Members')} <b>{model.counts.members}</b>
          </button>
          {projectOptions.length > 1 && (
            <label className="v5-project-filter">
              <span className="sr-only">{t(locale, '按仓库筛选', 'Filter by repository')}</span>
              <select aria-label={t(locale, '按仓库筛选', 'Filter by repository')} value={projectId} onChange={(event) => setProjectId(event.target.value)}>
                <option value="">{t(locale, '全部仓库', 'All repositories')}</option>
                {projectOptions.map((project) => (
                  <option key={project.id} value={project.id}>{project.code} · {project.name}</option>
                ))}
              </select>
            </label>
          )}
        </div>
        <div className="v5-collab-plan-context">
          <strong>
            {model.planVersion
              ? t(locale, `方案 v${model.planVersion} · ${planStateLabel(model.planState, locale)}`, `Plan v${model.planVersion} · ${planStateLabel(model.planState, locale)}`)
              : t(locale, '尚无方案', 'No plan yet')}
          </strong>
          <span>
            {t(locale, `${model.counts.steps} 步 · ${active} 路执行中 · ${hiddenCount} 个节点被筛选隐藏`, `${model.counts.steps} steps · ${active} active · ${hiddenCount} nodes hidden by filters`)}
          </span>
        </div>
      </div>

      {model.coordinator && (
        <CoordinatorSummary locale={locale} coordinator={model.coordinator} />
      )}

      {selectedMissing && (
        <div className="v5-selection-note" role="status">
          <CircleAlert size={13} />
          <span>
            {t(
              locale,
              `节点 ${ui.nodeId} 已不在当前投影中；未自动改选其他节点。`,
              `Node ${ui.nodeId} is no longer in the current projection; no other node was selected automatically.`,
            )}
          </span>
          <button className="v5-text-button" onClick={() => selectNode(null)}>
            {t(locale, '清除选择', 'Clear selection')}
          </button>
        </div>
      )}

      <div className="v5-collab-body">
        <div className="v5-collab-stage" data-lens={ui.lens}>
          {ui.lens === 'star' && (
            <StarGraph
              locale={locale}
              view={view}
              model={model}
              selectedId={ui.nodeId}
              filter={filter}
              projectId={projectId}
              onSelect={selectNode}
              readOnly={readOnly}
              onAskNode={(node) => onAskNode(node)}
            />
          )}
          {ui.lens === 'swarm' && (
            <SwarmRunView
              locale={locale}
              view={view}
              model={model}
              selectedId={ui.nodeId}
              filter={filter}
              projectId={projectId}
              onSelect={selectNode}
            />
          )}
          {ui.lens === 'list' && (
            <CollaborationList
              locale={locale}
              model={model}
              selectedId={ui.nodeId}
              filter={filter}
              projectId={projectId}
              onSelect={selectNode}
              readOnly={readOnly}
              onAskNode={(node) => onAskNode(node)}
            />
          )}
        </div>

        {!selected && ui.lens === 'list' && (
          <p className="v5-list-hint">
            {t(locale, '↑ ↓ 浏览节点，Enter 查看详情；追问需单独确认。', 'Use ↑ ↓ to browse nodes and Enter to inspect; asking requires a separate confirmation.')}
          </p>
        )}
        {selected && !selectedVisible && (
          <p className="v5-filter-note" role="status">
            {t(locale, '当前选中的节点已被筛选隐藏；检查器仍显示该节点。', 'The selected node is hidden by filters; the inspector still shows it.')}
          </p>
        )}

        {selected && (
          <NodeInspector
            locale={locale}
            view={view}
            model={model}
            node={selected}
            lens={ui.lens}
            onClose={() => selectNode(null)}
            readOnly={readOnly}
            onAskNode={onAskNode}
            onOpenTimeline={onOpenTimeline}
            onFocusStar={() => onUiChange({ ...ui, lens: 'star' })}
          />
        )}
      </div>
    </section>
  )
}

function StarGraph({
  locale,
  view,
  model,
  selectedId,
  filter,
  projectId,
  onSelect,
  readOnly,
  onAskNode,
}: {
  locale: Locale
  view: ConversationProjection
  model: CollabModel
  selectedId: string | null
  filter: NodeFilter
  projectId: string
  onSelect: (nodeId: string | null) => void
  readOnly: boolean
  onAskNode: (node: CollabNode) => void
}) {
  const [zoom, setZoom] = useState(1)
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const layout = useMemo(() => buildStarLayout(model), [model])
  const visibleIds = new Set(
    model.nodes.filter((node) => nodeMatchesFilter(node, filter, projectId)).map((node) => node.id),
  )
  const visibleNodes = model.nodes.filter((node) => visibleIds.has(node.id))
  const visibleEdges = model.edges.filter((edge) => visibleIds.has(edge.fromNodeId) && visibleIds.has(edge.toNodeId))
  const collaborationItems = view.items
    .filter((item) => item.kind === 'collaboration')
    .toSorted((left, right) => right.seq - left.seq)
  const testItems = view.items
    .filter((item) => item.kind === 'test')
    .toSorted((left, right) => right.seq - left.seq)
  const latestTest = testItems[0]

  const fitZoom = () => {
    const element = viewportRef.current
    if (!element || !element.clientWidth || !element.clientHeight) return 1
    const widthRatio = (element.clientWidth - 28) / layout.width
    const heightRatio = (element.clientHeight - 28) / layout.height
    return Math.max(0.55, Math.min(1.05, Math.min(widthRatio, heightRatio)))
  }

  const fit = () => {
    const element = viewportRef.current
    if (!element) return
    setZoom(fitZoom())
    element.scrollLeft = 0
    element.scrollTop = 0
  }

  useEffect(() => {
    const element = viewportRef.current
    if (!element) return
    const applyFit = () => {
      setZoom(fitZoom())
    }
    applyFit()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(applyFit)
    observer.observe(element)
    return () => observer.disconnect()
  }, [layout.width, layout.height])

  return (
    <div className="v5-star-wrap">
      <div className="v5-star-toolbar">
        <span className="v5-live-caption"><i className="v5-live-dot" /> {t(locale, '协作现场 · 当前投影', 'Collaboration field · current projection')}</span>
        <div className="v5-zoom-controls" role="group" aria-label={t(locale, '画布缩放', 'Canvas zoom')}>
          <button aria-label={t(locale, '缩小画布', 'Zoom out')} onClick={() => setZoom((value) => Math.max(0.55, Number((value - 0.1).toFixed(2))))}><Minus size={13} /></button>
          <span>{Math.round(zoom * 100)}%</span>
          <button aria-label={t(locale, '放大画布', 'Zoom in')} onClick={() => setZoom((value) => Math.min(1.5, Number((value + 0.1).toFixed(2))))}><Plus size={13} /></button>
          <button onClick={fit}><Maximize2 size={13} /> {t(locale, '适应', 'Fit')}</button>
        </div>
      </div>
      <div className="v5-star-viewport" ref={viewportRef} tabIndex={0} aria-label={t(locale, '协作星图画布，可滚动查看全部节点', 'Collaboration star map, scrollable to inspect all nodes')}>
        <div
          className="v5-star-canvas"
          style={{ width: layout.width * zoom, height: layout.height * zoom }}
        >
          <div
            className="v5-star-plane"
            style={{ width: layout.width, height: layout.height, transform: `scale(${zoom})` }}
          >
            <svg className="v5-star-edges" viewBox={`0 0 ${layout.width} ${layout.height}`} aria-hidden="true">
              <defs>
                <marker id="v5-arrow-muted" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                  <path d="M 1.6 1.5 8.5 5 1.6 8.5" className="v5-arrow-muted" />
                </marker>
                <marker id="v5-arrow-ok" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                  <path d="M 1.6 1.5 8.5 5 1.6 8.5" className="v5-arrow-ok" />
                </marker>
                <marker id="v5-arrow-blocked" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                  <path d="M 1.6 1.5 8.5 5 1.6 8.5" className="v5-arrow-blocked" />
                </marker>
              </defs>
              {layout.links.map((link) => {
                if (!visibleIds.has(link.toNodeId) || (link.fromNodeId !== 'core' && !visibleIds.has(link.fromNodeId))) return null
                return (
                  <path
                    key={`member-${link.fromNodeId}-${link.toNodeId}`}
                    d={link.path}
                    className="v5-star-edge is-member"
                  />
                )
              })}
              {visibleEdges.map((edge) => {
                const from = layout.positions.get(edge.fromNodeId)
                const to = layout.positions.get(edge.toNodeId)
                if (!from || !to) return null
                const x1 = from.x + from.width / 2
                const y1 = from.y + from.height
                const x2 = to.x + to.width / 2
                const y2 = to.y
                const vertical = Math.abs(x2 - x1) < 24
                const bend = vertical ? 0 : Math.max(42, Math.abs(y2 - y1) * 0.36)
                const midX = (x1 + x2) / 2
                const path = `M ${x1} ${y1} C ${x1} ${y1 + bend}, ${x2} ${y2 - bend}, ${x2} ${y2 - 5}`
                const state = edge.blocked ? 'blocked' : edge.downstreamDone ? 'done' : edge.upstreamDone ? 'ready' : 'pending'
                const label = edge.blocked
                  ? t(locale, '阻塞', 'Blocked')
                  : edge.downstreamDone
                    ? t(locale, '已完成', 'Done')
                    : edge.upstreamDone
                      ? t(locale, '可继续', 'Ready')
                      : t(locale, '依赖', 'Depends')
                return (
                  <g key={edge.id} className="v5-star-edge-group" data-state={state}>
                    <path d={path} className="v5-star-edge" data-state={state} markerEnd={`url(#v5-arrow-${state === 'blocked' ? 'blocked' : state === 'done' ? 'ok' : 'muted'})`} />
                    <text x={vertical ? x1 + 28 : midX} y={(y1 + y2) / 2 + 4} textAnchor="middle" className="v5-star-edge-label">{label}</text>
                    <title>{`${edge.fromTitle} → ${edge.toTitle} · ${label}`}</title>
                  </g>
                )
              })}
            </svg>

            <div className="v5-star-core" style={{ left: layout.core.x, top: layout.core.y, width: layout.core.width, height: layout.core.height }}>
              <span className="v5-core-mark" aria-hidden="true"><Network size={16} /></span>
              <div>
                <strong>Matrix · {t(locale, '协调员', 'Coordinator')}</strong>
                <small
                  title={
                    model.coordinator
                      ? `${locale === 'en' ? model.coordinator.phaseLabelEn : model.coordinator.phaseLabel}${model.planVersion ? ` · ${t(locale, `方案 v${model.planVersion}`, `Plan v${model.planVersion}`)}` : ''}`
                      : undefined
                  }
                >
                  {model.coordinator
                    ? `${locale === 'en' ? model.coordinator.phaseLabelEn : model.coordinator.phaseLabel}${model.planVersion ? ` · ${t(locale, `方案 v${model.planVersion}`, `Plan v${model.planVersion}`)}` : ''}`
                    : model.planVersion
                      ? t(locale, `方案 v${model.planVersion} · ${planStateLabel(model.planState, locale)}`, `Plan v${model.planVersion} · ${planStateLabel(model.planState, locale)}`)
                      : t(locale, '尚无计划步骤', 'No plan steps yet')}
                </small>
              </div>
            </div>

            {visibleNodes.map((node) => {
              const position = layout.positions.get(node.id)
              if (!position) return null
              return (
                <StarNodeCard
                  key={node.id}
                  locale={locale}
                  node={node}
                  selected={selectedId === node.id}
                  style={{ left: position.x, top: position.y, width: position.width, height: position.height }}
                  onSelect={() => onSelect(node.id)}
                  readOnly={readOnly}
                  onAsk={() => onAskNode(node)}
                />
              )
            })}
          </div>
        </div>
      </div>

      <div className="v5-star-foot">
        <div className="v5-star-artifacts" aria-label={t(locale, '协作证据摘要', 'Collaboration evidence summary')}>
          <span className="v5-artifact-card">
            <ShieldAlert size={14} />
            <div>
              <strong>{t(locale, '共享契约', 'Shared contracts')}</strong>
              <small>
                {collaborationItems.length
                  ? collaborationItems[0]!.body || t(locale, '已记录协作事项', 'Collaboration record present')
                  : t(locale, '未记录', 'Not recorded')}
              </small>
            </div>
          </span>
          <span className="v5-artifact-card">
            <Check size={14} />
            <div>
              <strong>{t(locale, '验证门禁', 'Verification gate')}</strong>
              <small>
                {latestTest
                  ? evidenceHeadline({ itemId: latestTest.id, seq: latestTest.seq, kind: latestTest.kind, sourceType: latestTest.sourceType, sourceId: latestTest.sourceId, body: latestTest.body ?? '', createdAt: latestTest.createdAt, attemptId: null, stepId: null, item: latestTest }, locale)
                  : t(locale, '待验证 · 尚无当前验证记录', 'Pending · no current verification record')}
              </small>
            </div>
          </span>
        </div>
        <div className="v5-star-legend">
          <span><i data-state="pending" /> {t(locale, '依赖', 'Dependency')}</span>
          <span><i data-state="ready" /> {t(locale, '可继续', 'Ready')}</span>
          <span><i data-state="blocked" /> {t(locale, '阻塞', 'Blocked')}</span>
        </div>
      </div>
    </div>
  )
}

interface StarLayout {
  width: number
  height: number
  core: { x: number; y: number; width: number; height: number }
  positions: Map<string, { x: number; y: number; width: number; height: number }>
  links: Array<{ fromNodeId: string; toNodeId: string; path: string }>
}

function buildStarLayout(model: CollabModel): StarLayout {
  const columnWidth = 314
  const nodeWidth = 278
  const memberHeight = 124
  const stepHeight = 134
  const rowGap = 18
  const memberY = 104
  const stepStartY = 252
  const columns: Array<{ member: CollabModel['memberNodes'][number] | null; steps: CollabStepNode[] }> = model.memberNodes.map((member) => ({
    member,
    steps: model.stepNodes.filter((step) => step.memberId === member.member.id),
  }))
  const assigned = new Set(columns.flatMap((column) => column.steps.map((step) => step.id)))
  const orphanSteps = model.stepNodes.filter((step) => !assigned.has(step.id))
  if (orphanSteps.length) columns.push({ member: null, steps: orphanSteps })
  const columnCount = Math.max(1, columns.length)
  const maxSteps = Math.max(1, ...columns.map((column) => column.steps.length))
  const contentWidth = columnCount * columnWidth
  const width = Math.max(960, 168 + contentWidth)
  const height = Math.max(450, stepStartY + maxSteps * (stepHeight + rowGap) + 34)
  const startX = (width - contentWidth) / 2
  const positions = new Map<string, { x: number; y: number; width: number; height: number }>()
  columns.forEach((column, columnIndex) => {
    const x = startX + columnIndex * columnWidth + (columnWidth - nodeWidth) / 2
    if (column.member) {
      positions.set(column.member.id, { x, y: memberY, width: nodeWidth, height: memberHeight })
    }
    column.steps.forEach((step, stepIndex) => {
      positions.set(step.id, {
        x,
        y: stepStartY + stepIndex * (stepHeight + rowGap),
        width: nodeWidth,
        height: stepHeight,
      })
    })
  })
  const coreWidth = 256
  const core = { x: width / 2 - coreWidth / 2, y: 16, width: coreWidth, height: 72 }
  const links: StarLayout['links'] = []
  for (const member of model.memberNodes) {
    const position = positions.get(member.id)
    if (!position) continue
    const x1 = core.x + core.width / 2
    const y1 = core.y + core.height
    const x2 = position.x + position.width / 2
    const y2 = position.y
    const midY = (y1 + y2) / 2
    links.push({
      fromNodeId: 'core',
      toNodeId: member.id,
      path: `M ${x1} ${y1} C ${x1} ${midY}, ${x2} ${midY}, ${x2} ${y2 - 5}`,
    })
    for (const step of model.stepNodes) {
      if (step.memberId !== member.member.id) continue
      const stepPos = positions.get(step.id)
      if (!stepPos) continue
      const sx = position.x + position.width / 2
      const sy = position.y + position.height
      const tx = stepPos.x + stepPos.width / 2
      const ty = stepPos.y
      links.push({
        fromNodeId: member.id,
        toNodeId: step.id,
        path: `M ${sx} ${sy} L ${tx} ${ty - 4}`,
      })
    }
  }
  return { width, height, core, positions, links }
}

function StarNodeCard({
  locale,
  node,
  selected,
  style,
  onSelect,
  readOnly,
  onAsk,
}: {
  locale: Locale
  node: CollabNode
  selected: boolean
  style: { left: number; top: number; width: number; height: number }
  onSelect: () => void
  readOnly: boolean
  onAsk: () => void
}) {
  const tone = collabStatusTone(node.status)
  return (
    <article className="v5-star-node" data-kind={node.kind} data-tone={tone} data-selected={selected} style={style}>
      <button className="v5-star-node-main" onClick={onSelect} aria-pressed={selected} aria-label={`${nodeTitle(node)} · ${collabStatusLabel(node.status, locale)}`}>
        <span className="v5-star-node-head">
          <span className="v5-repo-code"><i />{node.projectCode}</span>
          <span className="v5-status-pill" data-tone={tone}>{collabStatusLabel(node.status, locale)}</span>
        </span>
        <strong className="v5-star-node-title">{nodeTitle(node)}</strong>
        {node.kind === 'member' ? (
          <>
            <span className="v5-star-node-sub">
              {node.currentStep
                ? node.currentStep.title
                : node.steps.length
                  ? t(locale, `${node.steps.length} 个步骤 · 当前无执行`, `${node.steps.length} steps · none running`)
                  : t(locale, '尚无计划步骤', 'No plan steps yet')}
            </span>
            <span className="v5-star-node-foot">
              <span>{node.latestAttempt ? `${node.latestAttempt.harness} · #${node.latestAttempt.attemptNo}` : t(locale, '尚无尝试', 'No attempt yet')}</span>
              {node.blockedSteps > 0 && <b>{t(locale, `${node.blockedSteps} 阻塞`, `${node.blockedSteps} blocked`)}</b>}
            </span>
          </>
        ) : (
          <>
            <span className="v5-star-node-sub">
              {node.blocked && node.blockers[0]
                ? blockerText(node.blockers[0], locale)
                : node.description || t(locale, '未记录步骤说明', 'No step description recorded')}
            </span>
            <span className="v5-star-node-foot">
              <span>{node.accessRecorded ? accessLabel(node.access, locale) : t(locale, '权限未记录', 'Access not recorded')} · {node.dependenciesRecorded ? t(locale, `${node.dependsOn.length} 个依赖`, `${node.dependsOn.length} deps`) : t(locale, '依赖未记录', 'Deps not recorded')}</span>
            </span>
          </>
        )}
      </button>
      {node.kind !== 'member' && (
        <button
          className="v5-star-ask"
          onClick={onAsk}
          disabled={readOnly}
          title={readOnly ? t(locale, '历史回放只读', 'Read-only history replay') : undefined}
          aria-label={t(locale, `追问 ${node.title}`, `Ask about ${node.title}`)}
        >
          <MessageSquare size={11} />
        </button>
      )}
    </article>
  )
}

function SwarmRunView({
  locale,
  view,
  model,
  selectedId,
  filter,
  projectId,
  onSelect,
}: {
  locale: Locale
  view: ConversationProjection
  model: CollabModel
  selectedId: string | null
  filter: NodeFilter
  projectId: string
  onSelect: (nodeId: string) => void
}) {
  const visibleMembers = model.memberNodes.filter((member) => nodeMatchesFilter(member, filter, projectId))
  const unassignedSteps = model.stepNodes.filter((step) => !step.memberId && nodeMatchesFilter(step, filter, projectId))
  const collaborationItems = view.items
    .filter((item) => ['collaboration', 'test'].includes(item.kind))
    .toSorted((left, right) => right.seq - left.seq)
    .slice(0, 4)

  if (visibleMembers.length === 0 && unassignedSteps.length === 0) {
    return (
      <div className="v5-collab-empty">
        <Activity size={22} />
        <p>{t(locale, '当前筛选下没有成员或步骤。调整筛选查看真实投影。', 'No members or steps match the current filter.')}</p>
      </div>
    )
  }

  return (
    <div className="v5-swarm-view">
      {model.coordinator && (
        <section className="v5-swarm-coordinator" aria-label={t(locale, '自动协调选仓摘要', 'Automatic coordination selection summary')}>
          <strong>
            {t(locale, '自动协调', 'Auto coordination')} ·{' '}
            {locale === 'en' ? model.coordinator.phaseLabelEn : model.coordinator.phaseLabel}
          </strong>
          <div>
            <b>{t(locale, '纳入', 'Selected')}</b>
            <span>
              {model.coordinator.selected.length
                ? model.coordinator.selected
                    .map((item) => `${item.projectCode}（${item.reason}）`)
                    .join('；')
                : t(locale, '尚未完成选仓', 'Routing not completed yet')}
            </span>
          </div>
          {model.coordinator.excluded.length > 0 && (
            <div>
              <b>{t(locale, '暂不纳入', 'Excluded')}</b>
              <span>
                {model.coordinator.excluded
                  .map((item) => `${item.projectCode}（${item.reason}）`)
                  .join('；')}
              </span>
            </div>
          )}
        </section>
      )}
      <div className="v5-swarm-summary">
        <div>
          <span className="v5-eyebrow">{t(locale, '并行执行现场', 'Parallel execution field')}</span>
          <h2>{t(locale, `${visibleMembers.length} 路成员 · ${view.activeAttemptIds.length} 个尝试执行中`, `${visibleMembers.length} members · ${view.activeAttemptIds.length} attempts active`)}</h2>
        </div>
        <div className="v5-swarm-totals">
          <span><b>{model.counts.completedSteps}</b> {t(locale, '步骤完成', 'steps done')}</span>
          <span><b>{model.counts.blocked}</b> {t(locale, '步骤阻塞', 'blocked')}</span>
          <span><b>{model.counts.failedSteps}</b> {t(locale, '步骤失败', 'failed')}</span>
        </div>
      </div>

      <div className="v5-swarm-grid">
        {visibleMembers.map((member) => {
          const tone = collabStatusTone(member.status)
          const latestAttempt = member.latestAttempt
          const evidence = member.evidence.slice(0, 4)
          return (
            <article key={member.id} className="v5-swarm-card" data-tone={tone} data-selected={selectedId === member.id}>
              <button className="v5-swarm-card-head" onClick={() => onSelect(member.id)} aria-pressed={selectedId === member.id}>
                <span className="v5-swarm-avatar">{member.projectCode.slice(0, 2).toUpperCase()}</span>
                <span className="v5-swarm-identity">
                  <strong>{member.projectCode} · {member.member.displayName}</strong>
                  <small>{member.member.roleLabel} · {member.member.projectName}</small>
                </span>
                <span className="v5-status-pill" data-tone={tone}>{collabStatusLabel(member.status, locale)}</span>
              </button>
              <div className="v5-swarm-current">
                <span>{t(locale, '当前步骤', 'Current step')}</span>
                <strong>{member.currentStep?.title ?? (member.steps.length ? t(locale, '当前无执行步骤', 'No step currently running') : t(locale, '尚无计划步骤', 'No plan steps yet'))}</strong>
                {member.currentStep && (
                  <small>
                    {member.currentStep.accessRecorded ? accessLabel(member.currentStep.access, locale) : t(locale, '权限未记录', 'Access not recorded')}
                    {member.currentStep.blocked && member.currentStep.blockers[0]
                      ? ` · ${blockerText(member.currentStep.blockers[0], locale)}`
                      : ''}
                  </small>
                )}
              </div>
              {member.steps.length > 0 && (
                <div className="v5-swarm-steps" role="group" aria-label={t(locale, `${member.projectCode} 步骤`, `${member.projectCode} steps`)}>
                  {member.steps.map((step) => (
                    <button
                      key={step.id}
                      className="v5-swarm-step"
                      data-tone={collabStatusTone(step.status)}
                      data-selected={selectedId === step.id}
                      onClick={() => onSelect(step.id)}
                      aria-pressed={selectedId === step.id}
                      title={`${step.title} · ${collabStatusLabel(step.status, locale)}`}
                    >
                      <span>{step.planIndex}</span>
                      <strong>{step.title}</strong>
                    </button>
                  ))}
                </div>
              )}
              <div className="v5-swarm-attempt">
                {latestAttempt ? (
                  <>
                    <div>
                      <strong>{latestAttempt.harness} {latestAttempt.engineVersion}</strong>
                      <span data-outcome={latestAttempt.outcome}>{attemptOutcomeLabel(latestAttempt.outcome, locale)}</span>
                    </div>
                    <small>
                      {t(locale, `尝试 #${latestAttempt.attemptNo}`, `Attempt #${latestAttempt.attemptNo}`)}
                      {` · ${latestAttempt.id}`}
                      {attemptConfigSummary(latestAttempt).length ? ` · ${attemptConfigSummary(latestAttempt).join(' / ')}` : ''}
                    </small>
                    {latestAttempt.worktree && (
                      <small className="v5-mono"><GitBranch size={11} /> {latestAttempt.worktree.split(/[\\/]/).slice(-2).join('/')}</small>
                    )}
                  </>
                ) : (
                  <small>{t(locale, '尚无执行尝试记录', 'No attempt recorded')}</small>
                )}
              </div>
              <ol className="v5-swarm-stream">
                {evidence.length === 0 ? (
                  <li className="is-empty">{t(locale, '尚无公开活动记录', 'No public activity recorded')}</li>
                ) : evidence.map((entry) => (
                  <li key={entry.itemId} data-kind={entry.kind}>
                    <i />
                    <span>
                      <strong>{evidenceHeadline(entry, locale)}</strong>
                      <small>{evidenceSnippet(entry, 76) || t(locale, '无正文摘要', 'No text summary')}</small>
                    </span>
                    <time>{timeLabel(entry.createdAt)}</time>
                  </li>
                ))}
              </ol>
            </article>
          )
        })}

        {unassignedSteps.map((step) => (
          <article key={step.id} className="v5-swarm-card" data-tone={collabStatusTone(step.status)} data-selected={selectedId === step.id}>
            <button className="v5-swarm-card-head" onClick={() => onSelect(step.id)} aria-pressed={selectedId === step.id}>
              <span className="v5-swarm-avatar"><CircleAlert size={14} /></span>
              <span className="v5-swarm-identity">
                <strong>{step.projectCode} · {step.title}</strong>
                <small>{t(locale, '未分配成员步骤', 'Unassigned step')}</small>
              </span>
              <span className="v5-status-pill" data-tone={collabStatusTone(step.status)}>{collabStatusLabel(step.status, locale)}</span>
            </button>
          </article>
        ))}
      </div>

      <section className="v5-swarm-handoffs" aria-label={t(locale, '交接与验证记录', 'Handoff and verification records')}>
        <span className="v5-eyebrow">{t(locale, '交接与验证', 'Handoff & verification')}</span>
        {collaborationItems.length === 0 ? (
          <p className="v5-muted-line">{t(locale, '尚未记录共享契约或验证结论；这里不会预填未来进度。', 'No shared contract or verification record yet; future progress is never fabricated.')}</p>
        ) : (
          <ul>
            {collaborationItems.map((item: WorkConversationItem) => (
              <li key={item.id}>
                <span className="v5-kind-tag">{item.kind === 'test' ? t(locale, '验证', 'Verification') : t(locale, '协作', 'Collaboration')}</span>
                <strong>{item.body || t(locale, '无正文摘要', 'No text summary')}</strong>
                <time>{timeLabel(item.createdAt)}</time>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  )
}

function CollaborationList({
  locale,
  model,
  selectedId,
  filter,
  projectId,
  onSelect,
  readOnly,
  onAskNode,
}: {
  locale: Locale
  model: CollabModel
  selectedId: string | null
  filter: NodeFilter
  projectId: string
  onSelect: (nodeId: string) => void
  readOnly: boolean
  onAskNode: (node: CollabNode) => void
}) {
  const listRef = useRef<HTMLDivElement | null>(null)
  const groups = model.listGroups
    .map((group) => ({
      ...group,
      nodes: group.nodes.filter((node) => nodeMatchesFilter(node, filter, projectId)),
    }))
    .filter((group) => group.nodes.length > 0)
  const visibleIds = groups.flatMap((group) => group.nodes.map((node) => node.id))

  const move = (direction: 'up' | 'down' | 'home' | 'end') => {
    const next = moveListSelection(
      { ...model, listNodeIds: visibleIds },
      selectedId,
      direction,
    )
    if (!next) return
    onSelect(next)
    const index = visibleIds.indexOf(next)
    window.requestAnimationFrame(() => {
      const target = listRef.current?.querySelector<HTMLElement>(`[data-list-index="${index}"]`)
      target?.focus()
    })
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      move('down')
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      move('up')
    } else if (event.key === 'Home') {
      event.preventDefault()
      move('home')
    } else if (event.key === 'End') {
      event.preventDefault()
      move('end')
    } else if (event.key === 'Enter' && selectedId) {
      event.preventDefault()
      onSelect(selectedId)
    }
  }

  if (groups.length === 0) {
    return (
      <div className="v5-collab-empty">
        <List size={22} />
        <p>{t(locale, '当前筛选下没有节点。', 'No nodes match the current filter.')}</p>
      </div>
    )
  }

  return (
    <div className="v5-collab-list" ref={listRef} role="listbox" aria-label={t(locale, '协作节点列表', 'Collaboration node list')} onKeyDown={onKeyDown}>
      {groups.map((group) => (
        <section key={group.id} className="v5-list-group" role="presentation">
          <header className="v5-list-group-head">
            <span className="v5-repo-code"><i />{group.projectCode ?? t(locale, '未分配', 'Unassigned')}</span>
            <strong>{group.member?.member.displayName ?? t(locale, '无归属步骤', 'Unassigned steps')}</strong>
            <small>{group.projectName ?? t(locale, '尚未绑定成员', 'No member bound')} · {group.nodes.length}</small>
          </header>
          <div className="v5-list-rows">
            {group.nodes.map((node) => {
              const index = visibleIds.indexOf(node.id)
              const selected = selectedId === node.id
              const tone = collabStatusTone(node.status)
              const blockedStep = node.kind === 'member'
                ? node.steps.find((step) => step.blocked)
                : node.blocked
                  ? node
                  : undefined
              let dependencyLabel = t(locale, '当前未记录阻塞', 'No recorded blocker')
              if (blockedStep) {
                dependencyLabel = t(
                  locale,
                  `阻塞：${blockedStep.blockers[0] ? blockerText(blockedStep.blockers[0], locale) : '投影标记为受阻，但未记录原因'}`,
                  `Blocked: ${blockedStep.blockers[0] ? blockerText(blockedStep.blockers[0], locale) : 'marked blocked without a recorded reason'}`,
                )
              } else if (node.kind === 'step' && !node.dependenciesRecorded) {
                dependencyLabel = t(locale, '依赖未记录', 'Dependencies not recorded')
              }
              const latest = node.evidence[0] ?? null
              return (
                <div
                  key={node.id}
                  role="option"
                  aria-selected={selected}
                  tabIndex={selected || (!selectedId && index === 0) ? 0 : -1}
                  data-list-index={index}
                  data-node-id={node.id}
                  className="v5-list-row"
                  data-kind={node.kind}
                  data-tone={tone}
                  data-selected={selected}
                  onClick={() => onSelect(node.id)}
                  onFocus={() => { if (!selected) onSelect(node.id) }}
                >
                  <span className="v5-list-row-main">
                    <span className="v5-list-row-title">
                      <span className="v5-list-step-dot">{node.kind === 'member' ? node.projectCode.slice(0, 1) : node.planIndex}</span>
                      <strong>{nodeTitle(node)}</strong>
                    </span>
                    <span className="v5-status-pill" data-tone={tone}>{collabStatusLabel(node.status, locale)}</span>
                    <span className="v5-list-activity">
                      {latest ? evidenceSnippet({ ...latest, body: latest.body || evidenceHeadline(latest, locale) }, 120) : t(locale, '尚无公开活动', 'No public activity yet')}
                    </span>
                    <span className="v5-list-dependency" data-blocked={!!blockedStep}>{dependencyLabel}</span>
                  </span>
                  <span className="v5-list-row-actions">
                    <button
                      className="v5-text-button"
                      disabled={readOnly}
                      title={readOnly ? t(locale, '历史回放只读', 'Read-only history replay') : undefined}
                      onClick={(event) => { event.stopPropagation(); onAskNode(node) }}
                    >
                      {t(locale, '追问', 'Ask')} <ChevronRight size={12} />
                    </button>
                  </span>
                </div>
              )
            })}
          </div>
        </section>
      ))}
    </div>
  )
}

function NodeInspector({
  locale,
  view,
  model,
  node,
  lens,
  onClose,
  readOnly,
  onAskNode,
  onOpenTimeline,
  onFocusStar,
}: {
  locale: Locale
  view: ConversationProjection
  model: CollabModel
  node: CollabNode
  lens: CollabLens
  onClose: () => void
  readOnly: boolean
  onAskNode: (node: CollabNode, action?: 'ask' | 'modify') => void
  onOpenTimeline: (seq?: number) => void
  onFocusStar: () => void
}) {
  const tone = collabStatusTone(node.status)
  const target = askTargetForNode(node, model.conversationId, model, locale)
  const member = node.kind === 'member'
    ? node.member
    : model.members.find((entry) => entry.id === node.memberId) ?? null
  const attempts = node.attempts.slice(0, 4)
  const evidence = node.evidence.slice(0, 5)
  const blockers = node.kind === 'step'
    ? node.blockers
    : node.steps.flatMap((step) => step.blockers)
  const stageLabel = node.kind === 'member'
    ? t(locale, '仓库成员', 'Repository member')
    : t(locale, '计划步骤', 'Plan step')

  return (
    <aside className="v5-inspector" aria-label={t(locale, `${nodeTitle(node)} 节点检查器`, `${nodeTitle(node)} node inspector`)}>
      <header className="v5-inspector-head">
        <span>{t(locale, '节点检查器 · 仅查看', 'Node inspector · read only')}</span>
        <button className="v5-icon-button" aria-label={t(locale, '关闭检查器', 'Close inspector')} onClick={onClose}><X size={15} /></button>
      </header>
      <div className="v5-inspector-body">
        <div className="v5-inspect-identity">
          <span className="v5-inspect-emblem" data-tone={tone}>{node.projectCode.slice(0, 2).toUpperCase()}</span>
          <div>
            <span className="v5-eyebrow">{stageLabel}{node.kind === 'step' ? ` · ${node.planIndex}` : ''}</span>
            <h2>{nodeTitle(node)}</h2>
            <p>
              {member ? `${member.displayName} · ${member.roleLabel}` : t(locale, '未绑定成员', 'No member bound')}
              {` · ${node.projectCode}`}
            </p>
          </div>
          <span className="v5-status-pill" data-tone={tone}>{collabStatusLabel(node.status, locale)}</span>
        </div>

        {blockers.length > 0 && (
          <div className="v5-inspect-blockers" role="note">
            <strong><AlertTriangle size={14} /> {t(locale, `${blockers.length} 项阻塞`, `${blockers.length} blockers`)}</strong>
            <ul>
              {blockers.slice(0, 4).map((blocker, index) => (
                <li key={`${blocker.code}-${blocker.sourceId ?? index}`}>{blockerText(blocker, locale)}</li>
              ))}
            </ul>
          </div>
        )}

        {node.kind === 'step' && (
          <section className="v5-inspect-section">
            <div className="v5-inspect-section-head">
              <span>{t(locale, '步骤约定', 'Step contract')}</span>
              <small>{node.accessRecorded ? accessLabel(node.access, locale) : t(locale, '权限未记录', 'Access not recorded')}</small>
            </div>
            <dl className="v5-inspect-facts">
              <div><dt>{t(locale, '说明', 'Description')}</dt><dd>{node.description || t(locale, '未记录', 'Not recorded')}</dd></div>
              <div><dt>{t(locale, '依赖', 'Dependencies')}</dt><dd>{node.dependenciesRecorded ? (node.dependsOn.length ? node.dependsOn.join(' / ') : t(locale, '明确无依赖', 'Explicitly none')) : t(locale, '未记录', 'Not recorded')}</dd></div>
              <div><dt>{t(locale, '验收', 'Acceptance')}</dt><dd>{!node.acceptanceRecorded ? t(locale, '未记录', 'Not recorded') : node.acceptance.length ? node.acceptance.join('；') : t(locale, '明确为空', 'Explicitly empty')}</dd></div>
              <div><dt>{t(locale, '验收状态', 'Acceptance state')}</dt><dd>{node.acceptanceStateRecorded ? (node.acceptanceState || t(locale, '明确未设置', 'Explicitly unset')) : t(locale, '未记录', 'Not recorded')}</dd></div>
              <div><dt>{t(locale, '步骤尝试', 'Step attempt')}</dt><dd>{node.attemptMissing && node.attemptId ? t(locale, `${node.attemptId}（投影引用的尝试未找到）`, `${node.attemptId} (referenced attempt is missing)`) : node.attemptId || node.latestAttempt?.id || t(locale, '未记录', 'Not recorded')}</dd></div>
            </dl>
            {node.step.blockedBy && node.step.blockedBy.length > 0 && node.blockers.length === 0 && (
              <ul className="v5-inspect-blockers-list">
                {node.step.blockedBy.map((entry, index) => (
                  <li key={`${entry.reason}-${index}`}>{entry.reason}{entry.resolveWhen ? ` · ${entry.resolveWhen}` : ''}</li>
                ))}
              </ul>
            )}
          </section>
        )}

        {node.kind === 'member' && (
          <section className="v5-inspect-section">
            <div className="v5-inspect-section-head">
              <span>{t(locale, '成员与步骤', 'Member & steps')}</span>
              <small>{node.steps.length} {t(locale, '步', 'steps')}</small>
            </div>
            {node.steps.length === 0 ? (
              <p className="v5-muted-line">{t(locale, '尚无归属于该成员的计划步骤。', 'No plan steps assigned to this member yet.')}</p>
            ) : (
              <ol className="v5-inspect-step-list">
                {node.steps.map((step) => (
                  <li key={step.id} data-tone={collabStatusTone(step.status)} data-current={node.currentStep?.id === step.id}>
                    <span>{step.planIndex}</span>
                    <div>
                      <strong>{step.title}</strong>
                      <small>{collabStatusLabel(step.status, locale)} · {step.accessRecorded ? accessLabel(step.access, locale) : t(locale, '权限未记录', 'Access not recorded')}</small>
                    </div>
                  </li>
                ))}
              </ol>
            )}
          </section>
        )}

        <section className="v5-inspect-section">
          <div className="v5-inspect-section-head">
            <span>{t(locale, '执行尝试', 'Attempts')}</span>
            <small>{node.attempts.length ? `${node.attempts.length}` : t(locale, '未记录', 'Not recorded')}</small>
          </div>
          {attempts.length === 0 ? (
            <p className="v5-muted-line">{t(locale, '尚无执行尝试；不会显示模拟运行进度。', 'No attempt recorded; simulated progress is never shown.')}</p>
          ) : (
            <div className="v5-inspect-attempts">
              {attempts.map((attempt) => (
                <article key={attempt.id}>
                  <div>
                    <strong>{attempt.harness} {attempt.engineVersion}</strong>
                    <span data-outcome={attempt.outcome}>{attemptOutcomeLabel(attempt.outcome, locale)}</span>
                  </div>
                  <code>{attempt.id}</code>
                  <small>
                    {attempt.protocol || '—'} · {t(locale, `尝试 #${attempt.attemptNo}`, `Attempt #${attempt.attemptNo}`)}
                    {attempt.recoveryState !== 'none' ? ` · recovery ${attempt.recoveryState}` : ''}
                    {attemptConfigSummary(attempt).length ? ` · ${attemptConfigSummary(attempt).join(' / ')}` : ''}
                  </small>
                  {attempt.worktree && <small className="v5-mono"><GitBranch size={11} /> {attempt.worktree.split(/[\\/]/).slice(-2).join('/')}</small>}
                </article>
              ))}
            </div>
          )}
        </section>

        <section className="v5-inspect-section">
          <div className="v5-inspect-section-head">
            <span>{t(locale, '已有证据', 'Evidence')}</span>
            <small>{evidence.length ? t(locale, `${node.evidence.length} 项`, `${node.evidence.length} items`) : t(locale, '未记录', 'Not recorded')}</small>
          </div>
          {evidence.length === 0 ? (
            <p className="v5-muted-line">{t(locale, '尚无与该节点关联的公开证据。', 'No public evidence linked to this node yet.')}</p>
          ) : (
            <ol className="v5-inspect-evidence">
              {evidence.map((entry) => (
                <li key={entry.itemId}>
                  <span className="v5-evidence-icon" aria-hidden="true"><FileText size={13} /></span>
                  <div>
                    <strong>{evidenceHeadline(entry, locale)}</strong>
                    <small>{evidenceSnippet(entry, 104) || t(locale, '无正文摘要', 'No text summary')}</small>
                    <footer>
                      <span>#{entry.seq} · {timeLabel(entry.createdAt)}</span>
                      <button className="v5-text-button" onClick={() => onOpenTimeline(entry.seq)}>{t(locale, '定位会话', 'Open in conversation')}</button>
                    </footer>
                  </div>
                </li>
              ))}
            </ol>
          )}
        </section>

        <div className="v5-inspect-meta">
          <span>{t(locale, `会话 ${view.conversation.code}`, `Conversation ${view.conversation.code}`)}</span>
          <span>·</span>
          <span>{model.planVersion ? t(locale, `方案 v${model.planVersion}`, `Plan v${model.planVersion}`) : t(locale, '方案未记录', 'No plan')}</span>
        </div>
      </div>

      <footer className="v5-inspector-actions">
        <button
          className="v5-primary"
          disabled={!target || readOnly}
          title={readOnly ? t(locale, '历史回放只读', 'Read-only history replay') : undefined}
          onClick={() => onAskNode(node, 'ask')}
          aria-describedby="v5-inspect-ask-hint"
        >
          <MessageSquare size={14} />
          {target
            ? t(locale, `追问 ${askTargetLabel(target, model.members, locale)}`, `Ask ${askTargetLabel(target, model.members, locale)}`)
            : t(locale, '无法追问', 'Cannot ask')}
        </button>
        <p id="v5-inspect-ask-hint" className="v5-inspect-hint">
          {t(locale, '只在共享输入区预填收件人与引用，不会直接发送。', 'Prefills recipient and references in the shared composer; never sends directly.')}
        </p>
        <div className="v5-inspect-secondary">
          {lens !== 'star' && (
            <button className="v5-outline-button" onClick={onFocusStar}><Network size={13} /> {t(locale, '在星图中聚焦', 'Focus in star map')}</button>
          )}
          {evidence[0] && (
            <button className="v5-outline-button" onClick={() => onOpenTimeline(evidence[0]!.seq)}><Clock3 size={13} /> {t(locale, '定位到会话', 'Open conversation')}</button>
          )}
          <button className="v5-outline-button" disabled={readOnly} onClick={() => onAskNode(node, 'modify')}><ShieldAlert size={13} /> {t(locale, '请求调整方案', 'Request plan change')}</button>
        </div>
      </footer>
    </aside>
  )
}
