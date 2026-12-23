import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  ArrowLeft, ArrowRight, ArrowUpRight, ChevronDown, CircleCheckBig, Clock3, GitFork, Inbox,
  Layers, List, LockKeyhole, Network, Plus, ScanLine, Split, SquareTerminal,
} from 'lucide-react'
import { useLocale } from '../../LocaleContext'
import { turnKey, type CockpitView } from '../../state/useCockpitView'
import type { CockpitRequest, CockpitRun, CockpitSnapshot, Mission } from '../../types'
import { formatClock, formatElapsed, formatTimestamp } from '../../utils'
import { AgentBadge } from '../AgentBadge'
import { SignalLinks } from '../station/SignalLinks'
import { TurnLocator } from '../station/TurnLocator'
import { plainState, plainTurn } from './plainLanguage'
import { RunFinalizationBadge } from './RunFinalizationStatus'

interface StageProps {
  cockpit: CockpitSnapshot | null
  stale: boolean
  missions: Mission[]
  view: CockpitView
  launch: () => void
  onOpenRun: (run: CockpitRun) => void
  onOpenRequest: (item: CockpitRequest) => void
  onOpenRepos: () => void
  onSelectMission: (missionId: string) => void
  children: (activeMissionId?: string) => ReactNode
  pending: number
  onOpenDecisions: () => void
  orbit: ReactNode
  onBlueprint: () => void
  onTeam: () => void
  admin: ReactNode
}

function useLabels() {
  const { locale, t } = useLocale()
  const gate = {
    assignment: t('分工待确认', 'Confirm assignment'),
    writer_lock: t('等待写锁', 'Writer lock'), capacity: t('等待槽位', 'Engine full'),
    upstream: t('等待上游', 'Upstream'), dispatch_hold: t('调度暂缓', 'On hold'),
    engine_disabled: t('引擎停用', 'Engine off'), approval: t('等待审批', 'Approval'),
    mission_canceled: t('等待停止', 'Stopping'), escalation: t('等待裁决', 'Decision'),
    takeover: t('项目已接管', 'Project takeover'),
  }
  const state = (run: CockpitRun) => run.gate ? gate[run.gate.kind] : plainState(run.state, locale)
  const agent = (run: CockpitRun) => run.agentName || run.agentId || t('未记录执行者', 'Agent not recorded')
  const mission = (run: CockpitRun) => t(run.missionName, run.missionNameEn || run.missionName)
  const space = (run: CockpitRun) => run.spaceName ? t(run.spaceName, run.spaceNameEn || run.spaceName) : t('其他任务', 'Other tasks')
  return { agent, mission, space, state, t, locale }
}

function elapsed(run: CockpitRun, at: string) {
  const seconds = run.state === 'queued' ? Math.floor((Date.parse(at) - Date.parse(run.queuedSince ?? '')) / 1000) : run.elapsedSeconds
  if (!Number.isFinite(seconds) || seconds < 0) return '—'
  return formatElapsed(seconds).replace(/^00:/, '')
}

function Portrait({ run, large = false }: { run: CockpitRun; large?: boolean }) {
  return <AgentBadge name={run.agentName ?? run.agentId ?? ''} agentId={run.agentId} icon={run.agentIcon}
    accent={run.agentAccent} showCopy={false} size={large ? 'lg' : 'md'} />
}

function TurnState({ run }: { run: CockpitRun }) {
  const { state } = useLabels()
  return <span className="turn-state" data-state={run.state}>
    {run.gate?.kind === 'writer_lock' ? <LockKeyhole size={12} /> : <i />}{state(run)}
  </span>
}

function TurnOptics({ targetKey, fallbackKey, layout, previewing }: { targetKey: string; fallbackKey: string; layout: string; previewing: boolean }) {
  const frame = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const overlay = frame.current
    const surface = overlay?.parentElement
    const nodes = surface ? Array.from(surface.querySelectorAll<HTMLElement>('.turn-node')) : []
    const node = nodes.find(item => item.dataset.turnKey === targetKey)
      ?? nodes.find(item => item.dataset.turnKey === fallbackKey)
      ?? surface?.querySelector<HTMLElement>('.turn-node[aria-pressed=true]')
    if (!overlay || !surface || !node) return
    const align = () => {
      const surfaceRect = surface.getBoundingClientRect()
      const nodeRect = node.getBoundingClientRect()
      const left = nodeRect.left - surfaceRect.left - 5
      const top = nodeRect.top - surfaceRect.top - 5
      const width = nodeRect.width + 10
      const height = nodeRect.height + 10
      overlay.style.transform = `translate(${left}px, ${top}px)`
      overlay.style.width = `${width}px`
      overlay.style.height = `${height}px`
    }
    align()
    const observer = new ResizeObserver(align)
    observer.observe(surface)
    observer.observe(node)
    return () => observer.disconnect()
  }, [fallbackKey, layout, targetKey])
  return <div className="turn-optics" data-preview={previewing} ref={frame} aria-hidden="true" hidden={!targetKey}>
    <i /><i /><i /><i />
  </div>
}

export function RequestQueue({ cockpit, missions, onOpenRequest, pending, onOpenDecisions }: Pick<StageProps,
  'cockpit' | 'missions' | 'onOpenRequest' | 'pending' | 'onOpenDecisions'>) {
  const { t } = useLocale()
  const [expanded, setExpanded] = useState(false)
  const items = cockpit?.requests ?? []
  if (!items.length && !pending) return null
  const byId = new Map(missions.map(item => [item.id, item]))
  const previewLimit = 2
  const kinds = {
    approval: t('查看审批', 'Review approval'), escalation: t('答复问题', 'Reply'),
    decision: t('查看裁决', 'Review decision'), delivery: t('核对交付', 'Review delivery'),
  }
  return <section className="cockpit-request-list" aria-labelledby="queue-heading">
    <header>
      <h2 id="queue-heading"><Inbox size={16} />{t('全局待办', 'Global inbox')}</h2>
      <span className="desk-number">{pending || items.length}</span>
      <button className="desk-link" onClick={onOpenDecisions}>{t('打开待处理', 'Open inbox')}<ArrowRight size={14} /></button>
    </header>
    {items.slice(0, expanded ? undefined : previewLimit).map(request => {
      const source = byId.get(request.missionId)
      const title = t(request.title, request.titleEn || request.title)
      const task = source ? t(source.name, source.nameEn || source.name) : request.missionId
      return <button key={request.kind + ':' + request.id} className="cockpit-request" onClick={() => onOpenRequest(request)} title={title}>
        <span className="line-title"><strong>{task}</strong>{title !== task && <small>{title}</small>}</span>
        <span className="cockpit-request__kind">{kinds[request.kind]}</span>
        <ArrowUpRight size={15} />
      </button>
    })}
    {items.length > previewLimit && <button className="desk-link" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? t('收起待办', 'Show fewer') : t(`查看全部 ${items.length} 项待办`, `Show all ${items.length} requests`)}<ChevronDown size={14} />
    </button>}
  </section>
}

interface InspectorProps extends Pick<StageProps, 'onOpenRun' | 'onOpenRequest' | 'onOpenRepos' | 'onSelectMission' | 'stale'> {
  cockpit: CockpitSnapshot
  run: CockpitRun
  holder?: CockpitRun
}

function TurnInspector({ cockpit, stale, run, holder, onOpenRun, onOpenRequest, onOpenRepos, onSelectMission }: InspectorProps) {
  const { agent, mission, space, state, t, locale } = useLabels()
  const engine = cockpit.resources.engines.find(item => item.harness === run.harness)
  const lock = cockpit.resources.locks.find(item => item.holderRunId === run.id && item.holderAttempt === run.attempt)
  const check = run.gate?.checkedAt ?? cockpit.generatedAt
  const request = cockpit.requests.find(item => item.runId === run.id || (run.gate?.approvalId && item.id === run.gate.approvalId))
  const waiting = run.state === 'queued'
  const activity = t(run.currentActivity, run.currentActivityEn || run.currentActivity)
  const title = holder ? t(`等待 ${run.projectCode} 写锁`, `Waiting for ${run.projectCode} lock`)
    : lock ? t(`持有 ${lock.projectCode} 写锁`, `Holds ${lock.projectCode} lock`) : state(run)
  return <section className="turn-inspector" data-state={run.state} aria-label={t('回合详情', 'Turn details')}>
    <h2><ScanLine size={16} />{t('回合详情', 'Turn details')}<small>{plainTurn(run.turnKind, locale)}</small></h2>
    <div className="turn-scan" key={turnKey(run)} aria-hidden="true" />
    <div className="turn-identity"><Portrait run={run} large />
      <span className="line-title"><strong title={agent(run)}>{agent(run)}</strong><small>{space(run)} · {run.harness}</small></span>
      <TurnState run={run} />
      <RunFinalizationBadge run={run} />
    </div>
    <dl>
      <dt>{t('任务', 'Task')}</dt><dd><button onClick={() => onSelectMission(run.missionId)}>{mission(run)} <ArrowUpRight size={13} /></button></dd>
      <dt>{t('仓库', 'Repo')}</dt><dd>{run.projectCode}</dd>
      <dt>{t('回合 / 尝试', 'Turn / try')}</dt><dd>{run.id} / {run.attempt}</dd>
      <dt>{waiting ? t('排队时长', 'Queued for') : t('历时', 'Elapsed')}</dt>
      <dd>{waiting && !run.queuedSince ? t('未记录', 'Not recorded') : elapsed(run, cockpit.generatedAt)}</dd>
    </dl>
    <div className="turn-diagnosis" data-wait={!!run.gate}>
      <strong>{holder || lock ? <LockKeyhole size={15} /> : <SquareTerminal size={15} />}{title}</strong>
      {stale ? <p>{t('以上为上次记录，请同步后再核对调度结果。', 'Last recorded state. Sync before acting on it.')}</p> : holder ? <p>{t(`${space(holder)}的「${mission(holder)}」持有写锁。`, `${mission(holder)} in ${space(holder)} holds the writer lock.`)}
        {engine && engine.running < engine.maxConcurrency && t(` ${engine.harness} 仍有空位，不需要增加并发。`, ` ${engine.harness} has spare slots.`)}</p>
        : <p>{activity || t('暂无活动记录', 'No recorded activity')}</p>}
      {!stale && lock && lock.waitingRunIds.length > 0 && <p>{t(`${lock.waitingRunIds.length} 个回合正在等待此锁。`, `${lock.waitingRunIds.length} turns waiting for this lock.`)}</p>}
      {holder && <button onClick={() => onOpenRun(holder)}><ArrowRight size={15} />{t('查看持锁回合', 'Inspect lock holder')}</button>}
      {!holder && request && <button onClick={() => onOpenRequest(request)}><Inbox size={15} />{t('查看待办', 'View request')}</button>}
      {!holder && lock && !request && !stale && <button onClick={onOpenRepos}><Layers size={15} />{t('管理仓库写锁', 'Manage repository lock')}</button>}
    </div>
    <div className="turn-facts">
      <strong>{t('调度依据', 'Dispatch facts')}</strong>
      {holder && <p>{t('持有者', 'Holder')} · {holder.id} / {holder.attempt}</p>}
      {engine && <p>{engine.harness} · {t(`全局槽位 ${engine.running}/${engine.maxConcurrency}`, `${engine.running}/${engine.maxConcurrency} global slots`)}</p>}
      <time dateTime={check} title={formatTimestamp(check, locale)}>{t('核对时间', 'Checked')} · {formatClock(new Date(check))}</time>
    </div>
    <button className="desk-outlined" onClick={() => onOpenRun(run)}>{t('打开回合记录', 'Open turn record')}<ArrowUpRight size={15} /></button>
  </section>
}

export function CockpitStage(props: StageProps) {
  const { cockpit, stale, view, launch, onOpenRun, children, admin } = props
  const { agent, mission, space, t } = useLabels()
  const { turns, summary, filter, selection, setSelection, mode, setMode, limit, setLimit } = view
  const inspector = useRef<HTMLDivElement>(null)
  const [automatic, setAutomatic] = useState('')
  const [candidate, setCandidate] = useState('')
  const [hovered, setHovered] = useState('')
  const holders = useMemo(() => {
    const found = new Map<string, CockpitRun>()
    if (!cockpit || stale) return found
    const byId = new Map([...cockpit.runs, ...cockpit.externalHolders].map(run => [run.id, run]))
    for (const lock of cockpit.resources.locks) {
      const owner = byId.get(lock.holderRunId)
      if (!owner || owner.attempt !== lock.holderAttempt || owner.projectId !== lock.projectId) continue
      for (const id of lock.waitingRunIds) {
        const waiter = byId.get(id)
        if (waiter?.gate?.kind === 'writer_lock' && waiter.gate.holderRunId === owner.id &&
          waiter.gate.holderAttempt === owner.attempt && waiter.projectId === lock.projectId) found.set(id, owner)
      }
    }
    return found
  }, [cockpit, stale])
  const turnIds = new Set(turns.map(run => run.id))
  const first = turns.find(run => run.gate?.kind === 'approval' || run.gate?.kind === 'escalation')
    ?? turns.find(run => holders.has(run.id))
    ?? turns.find(run => run.state === 'running') ?? turns[0]
  const selected = turns.find(run => turnKey(run) === (selection || automatic)) ?? (selection ? undefined : first)
  const preview = turns.find(run => turnKey(run) === (hovered || candidate))
  const probe = (run?: CockpitRun) => {
    setHovered('')
    setCandidate(run ? turnKey(run) : '')
  }
  useEffect(() => {
    setCandidate('')
    setHovered('')
  }, [filter, view.spaceId, selection, mode])
  useEffect(() => {
    if (!selection && selected && !stale) setAutomatic(turnKey(selected))
    if (!selected) setAutomatic('')
  }, [selected, selection, stale])
  const select = (run: CockpitRun) => {
    setCandidate('')
    setHovered('')
    setSelection(turnKey(run))
    if (view.surface.current && view.surface.current.clientWidth < 865) inspector.current?.scrollIntoView({ block: 'nearest' })
  }
  const holder = selected && holders.get(selected.id)
  const waiter = selected && (holder ? selected : turns.find(run => holders.get(run.id)?.id === selected.id))
  const owner = waiter && holders.get(waiter.id)
  const rest = turns.filter(run => run.id !== waiter?.id && run.id !== owner?.id)
  const graphLimit = owner ? 6 : 8
  const visible = rest.slice(0, graphLimit)
  if (selected && !owner && !visible.includes(selected)) visible[graphLimit - 1] = selected
  const previewProps = (run: CockpitRun) => ({
    'data-preview': preview === run && selected !== run,
    onPointerEnter: (event: React.PointerEvent) => { if (event.pointerType === 'mouse') setHovered(turnKey(run)) },
    onPointerLeave: () => setHovered(''),
    onFocus: (event: React.FocusEvent) => { if (event.target.matches(':focus-visible')) setHovered(turnKey(run)) },
    onBlur: () => setHovered(''),
  })
  const node = (run: CockpitRun) => {
    const external = !turnIds.has(run.id)
    return <button key={turnKey(run)} className="turn-node" data-turn={run.id} data-turn-key={turnKey(run)} data-state={run.state}
      {...(!external && previewProps(run))} aria-pressed={selected === run} onClick={() => external ? onOpenRun(run) : select(run)}>
      <span className="turn-reticle" aria-hidden="true" />
      <span className="turn-card-title"><Portrait run={run} />
        <span className="line-title"><strong>{agent(run)}</strong><small>{mission(run)}</small></span>
        {external && <ArrowUpRight size={14} />}
      </span>
      <span className="turn-card-meta"><TurnState run={run} /><small>{run.projectCode} · {run.harness}</small></span>
      <RunFinalizationBadge run={run} />
      <span className="turn-code" aria-hidden="true">{run.id} / {run.attempt}</span>
      {external && <small>{t('筛选外持有者', 'Holder outside scope')} · {space(run)}</small>}
    </button>
  }
  const filtering = filter !== 'all' || !!view.spaceId
  const filters = { all: t('全部', 'All'), waiting: t('等待', 'Waiting'), paused: t('暂停', 'Paused'), blocked: t('阻塞', 'Blocked') }
  const hasGraph = mode === 'graph' && turns.length > 0
  const locator = turns.length > 1 && <TurnLocator turns={turns} selected={selected} preview={preview} onPreview={probe} onSelect={select}
    label={run => `${agent(run)} · ${mission(run)} · ${run.projectCode} · ${run.id} / ${run.attempt}`} />
  return <div className="cockpit-stage" data-graph={hasGraph}>
    <div className="cockpit-heading">
      <h1>{t('协作总览', 'Mission control')}</h1>
      {!!summary.all && <div className="cockpit-modes" role="group" aria-label={t('回合视图', 'Turn view')}>
        <button aria-pressed={mode === 'graph'} onClick={() => setMode('graph')}><GitFork size={15} />{t('关系图', 'Graph')}</button>
        <button aria-pressed={mode === 'list'} onClick={() => setMode('list')}><List size={15} />{t('列表', 'List')}</button>
      </div>}
      <button className="desk-outlined stage-plan" onClick={props.onBlueprint}><Layers size={15} />{t('拟分工', 'Plan')}</button>
      <button className="desk-primary" onClick={launch}><Plus size={16} />{t('新建任务', 'New task')}</button>
    </div>
    <div className="cockpit-main">
      <RequestQueue {...props} />
      {hasGraph && <section className="turn-graph" aria-label={t('协作现场', 'Collaboration map')}>
        <TurnOptics targetKey={preview ? turnKey(preview) : selected ? turnKey(selected) : ''}
          fallbackKey={selected ? turnKey(selected) : ''} previewing={!!preview && preview !== selected}
          layout={[owner?.id, waiter?.id, ...visible.map(run => run.id)].join(':')} />
        <header><Network size={16} /><h2>{t('协作现场', 'Collaboration map')}</h2>
          {cockpit && <small><Clock3 size={13} />{stale ? t('上次同步', 'Last synced') : t('快照', 'Snapshot')} {formatClock(new Date(cockpit.generatedAt))}</small>}
        </header>
        {owner && waiter && <div className="turn-pair">
          {node(owner)}
          <button className="turn-edge" onClick={() => select(waiter)}>
            <ArrowLeft size={19} /><span><LockKeyhole size={13} />{t(`等 ${waiter.projectCode} 写锁`, `${waiter.projectCode} lock`)}</span>
          </button>
          {node(waiter)}
        </div>}
        {!!visible.length && <div className="turn-nodes">{visible.map(node)}</div>}
        {locator}
        <footer><Split size={14} />{owner ? t('等待方 → 持锁方', 'Waiter → holder') : t('按实际回合展示', 'Recorded turns')}
          {rest.length > graphLimit && <button onClick={() => setMode('list')}>{t(`另有 ${rest.length - graphLimit} 个回合`, `${rest.length - graphLimit} more turns`)}<ArrowRight size={14} /></button>}
          {rest.length <= graphLimit && <button onClick={props.onTeam}>{t('查看团队', 'View team')}<ArrowRight size={14} /></button>}
        </footer>
      </section>}
      {!selected && (selection || filtering || !cockpit) && <div className="turn-empty">
        <CircleCheckBig size={17} />
        {!cockpit ? t('尚无可用的调度快照', 'No dispatch snapshot available')
          : selection ? t('所选回合已结束或离开当前筛选范围。', 'Selected turn ended or left this scope.')
            : filtering ? t('当前范围没有匹配的回合。', 'No turns match this scope.') : t('暂无在途回合', 'No active turns')}
        {selection && <button className="desk-link" onClick={() => setSelection('')}>{first ? t('查看当前回合', 'Inspect current turn') : t('清除选择', 'Clear selection')}</button>}
        {filtering && <button className="desk-link" onClick={() => view.setSpace('')}>{t('清除回合筛选', 'Clear turn filters')}</button>}
      </div>}
      {cockpit && !!summary.all && mode === 'list' && <section className="turn-list" aria-label={t('在途回合', 'Active turns')}>
        <header><h2>{t('在途工作', 'In-flight work')} <small>/ {turns.length}</small></h2>
          <div>{(['all', 'waiting', 'paused', 'blocked'] as const).map(key => (summary[key] > 0 || key === filter) &&
            <button key={key} aria-pressed={filter === key} onClick={() => view.chooseFilter(key === filter ? 'all' : key)}>{filters[key]} {summary[key]}</button>)}</div>
        </header>
        {!!turns.length && <div className="turn-table">
          <div className="turn-labels"><span>{t('执行者 / 仓库', 'Agent / repo')}</span><span>{t('任务 / 空间', 'Task / space')}</span><span>{t('回合状态', 'Status')}</span><span>{t('历时', 'Elapsed')}</span></div>
          {turns.slice(0, limit).map(run => <button key={turnKey(run)} data-turn={run.id} className="turn-row" data-state={run.state} {...previewProps(run)} aria-pressed={selected === run} onClick={() => select(run)}>
            <span className="turn-card-title"><Portrait run={run} /><span className="line-title"><strong>{agent(run)}</strong><small>{run.projectCode} · {run.harness}</small></span></span>
            <span className="line-title"><strong>{mission(run)}</strong><small>{space(run)}</small></span>
            <span><TurnState run={run} /><RunFinalizationBadge run={run} /></span><time>{elapsed(run, cockpit.generatedAt)}</time>
          </button>)}
          {turns.length > limit && <button className="desk-configure" onClick={() => setLimit(limit + 24)}>{t('更多回合', 'More turns')}<ChevronDown size={14} /></button>}
        </div>}
        {locator}
      </section>}
      <div className="cockpit-tasks">{children(selected?.missionId)}</div>
      {selected && !stale && <SignalLinks key={turnKey(selected)} run={selected} onOpenMission={props.onSelectMission} />}
    </div>
    <div className="cockpit-side">
      <div ref={inspector} className="turn-focus">
        {selected && cockpit && <TurnInspector {...props} cockpit={cockpit} run={selected} holder={holder} />}
      </div>
      {props.orbit}
      {admin}
    </div>
  </div>
}
