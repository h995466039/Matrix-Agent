import { useEffect, useLayoutEffect, useState, type ReactNode } from 'react'
import {
  Activity, ArrowDownUp, ArrowRight, ArrowUpRight, Bell, Check, ChevronDown, ChevronRight,
  CircleAlert, CircleCheckBig, Cpu, FolderGit2, GitBranch, Inbox, Layers, LayoutDashboard,
  ListChecks, ListPlus, LoaderCircle, Network, PanelLeftOpen, Pencil, Plus, Radar, Radio,
  Search, Settings2, Terminal, WifiOff, X, type LucideIcon,
} from 'lucide-react'
import { useDialog } from '../../hooks'
import type { CockpitRequest, CockpitRun, CockpitSnapshot, ThreadHealth } from '../../types'
import type { CockpitView, TaskFilter } from '../../state/useCockpitView'
import { CockpitStage } from './CockpitStage'
import { OperationsWatch } from './OperationsWatch'
import type { EngineCapacity } from '../../api'
import { useLocale } from '../../LocaleContext'
import { engineStatus, engineStatusLabel, isClosed, isRunning } from '../../state/workspace'
import type { HarnessConfig, Mission, Project, Space } from '../../types'
import { formatClock, formatTimestamp } from '../../utils'
import { plainState } from './plainLanguage'
import { TaskIcon } from './WarRoomSidebar'
import { EngineOrbit } from '../station/EngineOrbit'
import type { FlightFrame } from '../../state/flightRecorder'

interface HeaderProps {
  shortcuts: ReactNode
  station: boolean
  cockpit: CockpitSnapshot | null
  view: CockpitView
  spaces: Space[]
  hasMissions: boolean
  home: boolean
  collapsed: boolean
  connected: boolean
  space?: Space
  composing: boolean
  pending: number
  onExpand: () => void
  onHome: () => void
  onEditSpace: (space: Space) => void
  onOpenDecisions: () => void
  onNewTask: () => void
}

export function WorkspaceHeader({ shortcuts, home, station, space, collapsed, connected, pending, composing, onExpand, onHome, onEditSpace, onOpenDecisions, onNewTask, cockpit, spaces, view, hasMissions }: HeaderProps) {
  const { t, locale } = useLocale()
  const expand = t('展开侧边栏', 'Expand sidebar')
  const inbox = t('查看待处理事项', 'Open inbox')
  const connection = connected ? t('服务已连接', 'Connected') : t('正在重新连接', 'Reconnecting')
  const scope = home ? view.spaceId : station ? '' : space?.id ?? ''
  const counts = home ? view.summary : cockpit?.runs.filter(run => !scope || run.spaceId === scope)
    .reduce((totals, run) => {
      if (run.state === 'queued' || run.state === 'running') totals[run.state]++
      return totals
    }, { running: 0, queued: 0 })
  return <header className="desk-header" data-hud={hasMissions}>
    {collapsed && <button className="desk-icon" onClick={onExpand} aria-label={expand} title={expand}><PanelLeftOpen size={18} /></button>}
    {home && hasMissions ? <label className="board-select cockpit-scope"><Layers size={16} />
      <select aria-label={t('按空间筛选', 'Filter by space')} value={view.spaceId} onChange={event => view.setSpace(event.target.value)}>
        <option value="">{t('全部空间', 'All spaces')}</option>
        {spaces.map(item => <option key={item.id} value={item.id}>{t(item.name, item.nameEn || item.name)}</option>)}
      </select><ChevronDown size={14} />
    </label> : <div className="desk-crumbs">
      <button onClick={onHome} aria-label={t('工作台', 'Workspace')} disabled={home}><LayoutDashboard size={17} /><span>{t('工作台', 'Workspace')}</span></button>
      {!home && !station && <><ChevronRight size={14} />{space ? <button className="desk-context" onClick={() => onEditSpace(space)} title={t('编辑空间仓库', 'Edit space roster')}>
        <span>{locale === 'zh' ? space.name : space.nameEn || space.name}</span><Pencil size={12} />
      </button> : t('其他任务', 'Other tasks')}</>}
    </div>}
    {hasMissions && <div className="cockpit-hud" role="group" aria-label={t('回合与待办', 'Turns and inbox')}>
      {(['running', 'queued'] as const).map(state => <button key={state} data-state={state} disabled={!cockpit}
        aria-pressed={home && view.filter === state} onClick={() => {
          view.chooseFilter(home && view.filter === state ? 'all' : state, scope)
          if (!home) onHome()
        }}>
        <i />{state === 'running' ? t('运行中', 'Running') : t('排队中', 'Queued')} <b>{cockpit ? counts?.[state] : '—'}</b>
      </button>)}
      <button data-state="inbox" aria-label={inbox} title={t('全部空间的待处理事项', 'Pending across all spaces')} onClick={onOpenDecisions}>
        <i />{scope ? t('全局待办', 'Global inbox') : t('待我处理', 'Inbox')} <b>{pending}</b>
      </button>
    </div>}
    <div className="desk-tools">
      {shortcuts}
      {home && hasMissions && <button className="desk-icon cockpit-find" aria-label={t('搜索任务', 'Find tasks')} title={t('搜索任务 Ctrl K', 'Find tasks Ctrl K')} onClick={() => view.search.current?.focus()}><Search size={17} /></button>}
      <span className="desk-signal" data-connected={connected} title={connection} aria-label={connection}>
        {connected ? <i /> : <WifiOff size={14} />}<span>{connection}</span>
      </span>
      {cockpit && <time className="cockpit-sync" title={t('最后同步', 'Last synced')} dateTime={cockpit.generatedAt}>{formatClock(new Date(cockpit.generatedAt))}</time>}
      {!hasMissions && <button className="desk-icon" aria-label={inbox} title={t(`${pending} 项待处理 · 全部空间`, `${pending} pending across all spaces`)} onClick={onOpenDecisions}>
        <Bell size={18} />{pending > 0 && <b>{pending}</b>}
      </button>}
      {!home && !station && !composing && <button className="desk-primary" onClick={onNewTask}><Plus size={16} />{t('新建任务', 'New task')}</button>}
    </div>
  </header>
}

interface HomeProps {
  flightLog: FlightFrame[]
  onBlueprint: () => void
  onTeam: () => void
  onOpenRequest: (item: CockpitRequest) => void
  loadState: 'loading' | 'ready' | 'failed'
  projects: Project[]
  spaces: Space[]
  missions: Mission[]
  engines: HarnessConfig[]
  capacity: EngineCapacity[]
  threadHealth: ThreadHealth[]
  cockpit: CockpitSnapshot | null
  view: CockpitView
  stale: boolean
  onOpenRun: (run: Pick<CockpitRun, 'id' | 'attempt' | 'missionId' | 'projectId' | 'projectCode'>) => void
  pending: number
  onRetry: () => void
  onOpenSettings: () => void
  onOpenRepos: () => void
  onOpenDecisions: () => void
  onOpenPortfolio: () => void
  onProbe: () => Promise<void>
  onRegisterRepo: () => void
  onCreateSpace: () => void
  onEditSpace: (space: Space) => void
  onSelectMission: (id: string) => void
  onNewTask: (id: string) => void
}

function EnginePanel({ engines, capacity, onProbe, onOpenSettings }: Pick<HomeProps, 'capacity' | 'engines' | 'onProbe' | 'onOpenSettings'>) {
  const { t, locale } = useLocale()
  const [probing, setProbing] = useState(false)
  const probe = async () => {
    setProbing(true)
    try { await onProbe() } finally { setProbing(false) }
  }
  const names = { DSH: 'DeepSeek Harness', PI: 'PI Agent', OPENCODE: 'OpenCode' }
  return <section className="control-panel engines-panel">
    <header><Cpu size={18} /><h2>{t('执行引擎', 'Engines')}</h2>
      <button className="desk-icon" aria-label={t('引擎设置', 'Engine settings')} title={t('引擎设置', 'Engine settings')} onClick={onOpenSettings}><Settings2 size={17} /></button>
    </header>
    {engines.map(engine => {
      const usage = capacity.find(item => item.harness === engine.harness)
      const occupied = usage?.running ?? 0
      return <button key={engine.harness} className="engine-line" onClick={onOpenSettings} title={engine.lastProbeAt ? formatTimestamp(engine.lastProbeAt, locale) : t('还没有探测记录', 'No probe yet')}>
      <span className="engine-mark" data-engine={engine.harness} aria-hidden="true">{engine.harness === 'DSH' ? 'D' : engine.harness === 'PI' ? 'π' : <Terminal size={18} />}</span>
      <span className="line-title"><strong>{names[engine.harness]}</strong><small>{engine.defaultModel || t('跟随本机配置', 'Local defaults')}</small></span>
      <span className="engine-usage"><span className="desk-state" data-state={engineStatus(engine)}><i />{engineStatusLabel(engine, locale)}</span>
        <small>{t(`并发 ${occupied}/${engine.maxConcurrency}`, `Slots ${occupied}/${engine.maxConcurrency}`)}{usage?.queued ? t(` · ${usage.queued} 排队`, ` · ${usage.queued} queued`) : ''}</small></span>
    </button>})}
    {engines.some(e => e.enabled && e.maxConcurrency < 3) && <button className="slot-hint" onClick={onOpenSettings}>{t('部分引擎低于 3 路，可在设置中调整', 'Some limits are below 3. Adjust settings')}<ArrowUpRight size={13} /></button>}
    <button className="desk-configure" disabled={probing || !engines.some(engine => engine.enabled)} onClick={() => void probe()}>
      {probing ? <LoaderCircle size={16} className="spin" /> : <Radar size={16} />}{probing ? t('探测中…', 'Probing…') : t('探测全部引擎', 'Probe all engines')}
    </button>
  </section>
}

function SpacePicker({ spaces, onPick, onClose }: { spaces: Space[]; onPick: (id: string) => void; onClose: () => void }) {
  const { t } = useLocale()
  const dialog = useDialog(true, onClose)
  return <dialog ref={dialog} className="space-picker" aria-labelledby="choose-space">
    <header><h2 id="choose-space">{t('选择任务空间', 'Choose a space')}</h2><button className="desk-icon" onClick={onClose} aria-label={t('关闭', 'Close')}><X size={17} /></button></header>
    {spaces.map(space => <button className="space-line" key={space.id} onClick={() => onPick(space.id)}>
      <Layers size={18} /><span className="line-title"><strong>{t(space.name, space.nameEn || space.name)}</strong><small>{space.code} · {space.projectIds.length} {t('个仓库', 'repositories')}</small></span><ArrowRight size={16} />
    </button>)}
  </dialog>
}

function needsAttention(m: Mission) {
  return m.deliveryState === 'pending' || (!isClosed(m) && (!!m.dispatchHold || !!m.openQuestions || m.blockedItems > 0 || m.status === 'blocked' || m.phase === 'planned' || m.phase === 'reworking'))
}

function matchesFilter(m: Mission, filter: TaskFilter) {
  switch (filter) {
    case 'live': return isRunning(m)
    case 'attention': return needsAttention(m)
    case 'done': return m.phase === 'completed' && m.deliveryState !== 'pending'
    default: return true
  }
}

function TaskBoard({ missions, spaces, projects, view, onSelectMission, onNewTask }: Pick<HomeProps, 'missions' | 'spaces' | 'projects' | 'view' | 'onSelectMission' | 'onNewTask'>) {
  const { t, locale } = useLocale()
  const { spaceId, search, updateBoard, board: { repoId, filter, oldest, limit, query } } = view
  const space = spaces.find(item => item.id === spaceId)
  const name = (item: Mission | Project | Space) => locale === 'en' && item.nameEn ? item.nameEn : item.name
  const parents = new Map(spaces.map(s => [s.id, s]))
  const candidates = missions.filter(m => !space || m.spaceId === space.id)
  // A historic task can reference a repo that has since left this space.
  const ids = new Set([...(space?.projectIds ?? []), ...candidates.flatMap(m => m.projectIds)])
  const roster = space ? projects.filter(p => ids.has(p.id)) : projects
  const needle = query.trim().toLowerCase()
  const repoMatches = new Set(roster.filter(repo => [repo.name, repo.nameEn, repo.code].some(value => value?.toLowerCase().includes(needle))).map(repo => repo.id))
  const subset = candidates.filter(m => (!repoId || m.projectIds.includes(repoId)) && (!needle ||
    [m.name, m.nameEn, m.code, m.brief, parents.get(m.spaceId ?? '')?.name].some(value => value?.toLowerCase().includes(needle)) || m.projectIds.some(id => repoMatches.has(id))))
  const result = subset.filter(m => matchesFilter(m, filter))
  if (oldest) result.reverse()
  const options: [TaskFilter, string][] = [['all', t('全部', 'All')], ['live', t('运行中', 'Running')], ['attention', t('需关注', 'Attention')], ['done', t('已完成', 'Done')]]
  const reset = () => { view.setSpace(''); updateBoard({ repoId: '', query: '', filter: 'all' }) }
  useEffect(() => {
    const focus = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k' && !document.querySelector('dialog[open], [role="dialog"]')) {
        event.preventDefault()
        search.current?.focus()
      }
    }
    document.addEventListener('keydown', focus)
    return () => document.removeEventListener('keydown', focus)
  }, [search])
  const phase = (m: Mission) => m.dispatchHold ? t('已暂缓', 'On hold') : m.deliveryState === 'pending' ? t('待确认交付', 'Sign-off') : m.deliveryState === 'accepted' ? t('已接受', 'Accepted')
    : m.status === 'blocked' && !isClosed(m) ? t('已阻塞', 'Blocked') : m.queuedTurns && !m.runningTurns ? t('排队中', 'Queued') : plainState(m.phase, locale)
  return <section className="control-panel board-panel" aria-label={t('任务中心', 'Task center')}>
    <header><ListChecks size={18} /><h2>{t('任务中心', 'Task center')}</h2><span className="desk-number">{result.length}</span>
      <button className="desk-icon" title={oldest ? t('最早更新在前', 'Oldest first') : t('最近更新在前', 'Latest first')} aria-label={t('切换时间排序', 'Toggle time order')} aria-pressed={oldest} onClick={() => updateBoard({ oldest: !oldest })}><ArrowDownUp size={16} /></button>
    </header>
    <div className="board-filters">
      <label className="board-search"><Search size={15} /><input ref={search} type="search" value={query} placeholder={t('搜索任务或仓库', 'Search tasks or repos')} aria-label={t('搜索任务或仓库', 'Search tasks or repos')} onChange={event => updateBoard({ query: event.target.value })} />{!query && <kbd>Ctrl K</kbd>}</label>
      <label className="board-select"><select value={repoId} aria-label={t('按仓库筛选', 'Filter by repository')} onChange={event => updateBoard({ repoId: event.target.value })}>
        <option value="">{t('全部仓库', 'All repos')}</option>{roster.map(p => <option key={p.id} value={p.id}>{name(p)}</option>)}
      </select><ChevronDown size={14} /></label>
    </div>
    <div className="board-tabs" role="group" aria-label={t('筛选任务状态', 'Filter by state')}>
      {options.map(([key, label]) => <button key={key} aria-pressed={filter === key} onClick={() => updateBoard({ filter: key })}>{label}<small>{subset.filter(m => matchesFilter(m, key)).length}</small></button>)}
    </div>
    {!result.length && <div className="board-empty"><Search size={21} />{t('没有符合条件的任务', 'No matching tasks')}<button className="desk-link" onClick={reset}>{t('清除筛选', 'Clear filters')}</button></div>}
    {result.slice(0, limit).map(m => {
      const parent = parents.get(m.spaceId ?? '')
      return <button key={m.id} className="board-line" onClick={() => onSelectMission(m.id)} title={m.brief || m.name}>
        <TaskIcon mission={m} />
        <span className="line-title"><strong>{name(m)}</strong><small>{parent ? name(parent) : m.code} <b>·</b> {m.projectIds.length} {t('个仓库', 'repos')}{!!m.openQuestions && !isClosed(m) && <> <b>·</b> {t(`${m.openQuestions} 个问题待答`, `${m.openQuestions} open questions`)}</>}</small></span>
        <span className="board-phase" data-tone={needsAttention(m) ? 'attention' : isRunning(m) ? 'live' : m.phase}>{phase(m)}</span>
        <time dateTime={m.updated} title={formatTimestamp(m.updated, locale)}>{formatTimestamp(m.updated, locale).slice(0, 5)}</time><ChevronRight size={15} />
      </button>
    })}
    {result.length > limit && <button className="desk-configure" onClick={() => updateBoard({ limit: limit + 12 })}>{t('加载更多任务', 'Load more')}<ChevronDown size={14} /></button>}
    {space && <button className="desk-link scoped-add" onClick={() => onNewTask(space.id)}><Plus size={14} />{t(`在「${name(space)}」新建任务`, `New task in ${name(space)}`)}</button>}
  </section>
}

function Setup({ projects, spaces, onCreateSpace, onOpenRepos, onRegisterRepo, launch }: Pick<HomeProps, 'spaces' | 'projects' | 'onCreateSpace' | 'onOpenRepos' | 'onRegisterRepo'> & { launch: () => void }) {
  const { t } = useLocale()
  const progress = spaces.length ? 2 : projects.length ? 1 : 0
  const steps = [
    { icon: FolderGit2, title: t('接入本机仓库', 'Connect a repository'), hint: projects.length ? t(`已注册 ${projects.length} 个 Git 仓库`, `${projects.length} Git repositories`) : t('选择本机 Git 仓库，配置可用的执行引擎。', 'Select a local Git repository and its engines.'), action: projects.length ? onOpenRepos : onRegisterRepo },
    { icon: Layers, title: t('创建协作空间', 'Create a space'), hint: spaces.length ? t(`已创建 ${spaces.length} 个协作空间`, `${spaces.length} spaces`) : t('将需要一起开发的项目放在同一个空间。', 'Group repositories that work together.'), action: onCreateSpace },
    { icon: ListPlus, title: t('发起第一个任务', 'Start your first task'), hint: t('描述目标，让协调员分配任务并跟踪进度。', 'Describe the goal, then follow the work across repositories.'), action: launch },
  ]
  return <section className="control-panel setup-panel">
    <header><ListChecks size={19} /><h2>{t('快速接入', 'Quick start')}</h2>
      <div className="desk-setup-progress"><span>{progress} / 3</span>{steps.map((s, i) => <i key={s.title} data-filled={i < progress} />)}</div>
    </header>
    <ol className="start-list">{steps.map(({ icon: Icon, title, hint, action }, i) => <li key={title}>
      <button data-step={i === progress ? 'active' : i < progress ? 'done' : 'next'} disabled={i > progress} onClick={action}>
        <span className="start-icon">{i < progress ? <Check size={20} /> : <Icon size={20} />}</span>
        <span className="line-title"><strong>{title}</strong><small>{hint}</small></span>
        {i === progress ? <ArrowRight size={19} /> : i < progress ? <ChevronRight size={17} /> : <span className="step-no">0{i + 1}</span>}
      </button>
    </li>)}</ol>
  </section>
}

function ResourcePanel({ spaces, projects, onOpenRepos, onEditSpace, onNewTask, onCreateSpace, onRegisterRepo }: HomeProps) {
  const { t } = useLocale()
  const [view, setView] = useState<'spaces' | 'repos'>(spaces.length ? 'spaces' : 'repos')
  const showSpaces = view === 'spaces'
  return <section className="control-panel resources-panel">
    <header><Layers size={18} /><h2>{t('项目资源', 'Resources')}</h2>
      <div className="resource-tabs"><button aria-pressed={showSpaces} onClick={() => setView('spaces')}>{t('空间', 'Spaces')}</button><button aria-pressed={!showSpaces} onClick={() => setView('repos')}>{t('仓库', 'Repos')}</button></div>
      <button className="desk-icon" title={showSpaces ? t('创建空间', 'Create space') : t('注册仓库', 'Register repository')} aria-label={showSpaces ? t('创建空间', 'Create space') : t('注册仓库', 'Register repository')} onClick={showSpaces ? onCreateSpace : onRegisterRepo}><Plus size={17} /></button>
    </header>
    {showSpaces ? spaces.map((s, i) => <div className="resource-line" key={s.id}>
      <button onClick={() => onEditSpace(s)} title={t('编辑空间仓库', 'Edit space roster')}><span className="repo-icon" data-tint={i % 4}><Layers size={16} /></span>
        <span className="line-title"><strong>{t(s.name, s.nameEn || s.name)}</strong><small>{s.projectIds.length} {t('个仓库', 'repos')} · {s.taskCount} {t('个任务', 'tasks')}</small></span></button>
      <button className="desk-icon" onClick={() => onNewTask(s.id)} aria-label={t(`在${s.name}新建任务`, `New task in ${s.name}`)} title={t('新建任务', 'New task')}><ListPlus size={17} /></button>
    </div>) : projects.map((repo, i) => <div className="resource-line" key={repo.id}>
      <button onClick={onOpenRepos} title={repo.path}><span className="repo-icon" data-tint={i % 4}><FolderGit2 size={16} /></span>
        <span className="line-title"><strong>{t(repo.name, repo.nameEn || repo.name)}</strong><small><GitBranch size={11} /> {repo.branch} · {repo.allowedHarnesses.join(' / ')}</small></span>
        {repo.writerLock && <span className="board-phase" data-tone="attention">{t('写锁', 'Locked')}</span>}<ChevronRight size={14} /></button>
    </div>)}
    {showSpaces && !spaces.length && <button className="desk-configure" onClick={onCreateSpace}>{t('创建空间', 'Create space')}<ArrowUpRight size={14} /></button>}
  </section>
}

export function WorkspaceHome(props: HomeProps) {
  const { projects, spaces, missions, loadState, pending, onRetry, onNewTask, onCreateSpace, onRegisterRepo, onOpenRepos, onOpenDecisions, onOpenPortfolio } = props
  const { t } = useLocale()
  const [choosing, setChoosing] = useState(false)
  const { scroll, surface, spaceId } = props.view
  useLayoutEffect(() => {
    if (loadState === 'ready') surface.current?.scrollTo(0, scroll.current)
  }, [loadState, scroll, surface])
  const running = missions.filter(isRunning).length
  const ready = spaces.length > 0
  const orbit = <EngineOrbit history={props.flightLog} stale={!!missions.length && props.stale}
    engines={props.cockpit?.resources.engines ?? props.engines.map(engine => {
      const slots = props.capacity.find(entry => entry.harness === engine.harness)
      return { harness: engine.harness, enabled: engine.enabled, maxConcurrency: engine.maxConcurrency, running: slots?.running ?? 0, queued: slots?.queued ?? 0 }
    })} onOpenRun={missions.length ? props.onOpenRun : undefined} onSettings={props.onOpenSettings} />
  const launch = () => {
    if (!projects.length) return onRegisterRepo()
    if (!ready) return onCreateSpace()
    if (spaces.length > 1) return setChoosing(true)
    onNewTask(spaces[0]!.id)
  }
  const metrics: { title: string; count: number; Icon: LucideIcon; action: () => void }[] = [
    { title: t('协作空间', 'Spaces'), count: spaces.length, Icon: Layers, action: onOpenPortfolio },
    { title: t('项目仓库', 'Repositories'), count: projects.length, Icon: FolderGit2, action: onOpenRepos },
    { title: t('运行中任务', 'Running tasks'), count: running, Icon: Activity, action: launch },
    { title: t('待处理事项', 'Inbox'), count: pending, Icon: Inbox, action: onOpenDecisions },
  ]
  const step = !projects.length ? 1 : !ready ? 2 : 3
  if (loadState === 'failed') return <div className="desk-fallback" role="alert">
    <CircleAlert size={28} /><h2>{t('无法连接本机服务', 'Local service unavailable')}</h2>
    <p>{t('请检查后端服务是否已启动，再重新连接。', 'Check that the backend is running, then reconnect.')}</p>
    <button className="desk-primary" onClick={onRetry}>{t('重新连接', 'Reconnect')}</button>
  </div>
  if (loadState === 'loading') return <div className="desk-fallback" role="status"><LoaderCircle size={20} className="spin" /> {t('正在载入工作台…', 'Loading workspace…')}</div>
  if (missions.length) {
    const scope = new Set(missions.filter(mission => !spaceId || mission.spaceId === spaceId).map(mission => mission.id))
    return <div className="desk-scroll control-scroll cockpit-scroll" ref={surface} onScroll={event => { scroll.current = event.currentTarget.scrollTop }}>
      <CockpitStage {...props} launch={launch}
        orbit={orbit}
        admin={<><EnginePanel {...props} capacity={props.cockpit?.resources.engines ?? props.capacity} /><ResourcePanel {...props} /></>}>
        <TaskBoard {...props} />
        <OperationsWatch rows={props.threadHealth.filter(row => scope.has(row.missionId))} missions={missions} onOpen={props.onSelectMission} />
        <div className="board-note"><CircleCheckBig size={14} />{t('已接受的交付仅记录决定，不会自动合并分支。', 'Accepting a delivery records the decision without merging branches.')}</div>
      </CockpitStage>
      {choosing && <SpacePicker spaces={spaces} onPick={onNewTask} onClose={() => setChoosing(false)} />}
    </div>
  }
  return <div className="desk-scroll control-scroll">
    <div className="control-home desk-enter">
      <section className="orbit-hero">
        <div className="orbit-copy">
          <div className="orbit-kicker"><Radio size={15} />MATRIX AGENT / RELAY CONTROL</div>
          <h1>{t('协作驾驶舱', 'Mission control')}</h1>
          <p>{!ready ? t('连接本地代码仓库，开启多项目协作。', 'Connect local Git repositories and coordinate work across projects.')
            : t('从交付目标拟定分工，或直接发起任务。', 'Plan a handoff or start a task directly.')}</p>
          <div className="hero-actions">
            <button className="desk-primary" onClick={launch}><Plus size={17} />{ready ? t('新建任务', 'New task') : projects.length ? t('创建协作空间', 'Create a space') : t('接入本机仓库', 'Connect a repository')}</button>
            {projects.length > 0 && !ready ? <button className="desk-quiet" onClick={onRegisterRepo}><FolderGit2 size={16} />{t('继续添加仓库', 'Add another repo')}</button>
              : <button className="desk-quiet" onClick={ready ? props.onBlueprint : onOpenPortfolio}>{ready ? <Layers size={16} /> : <Network size={16} />}{ready ? t('先拟分工', 'Draft a blueprint') : t('查看空间全景', 'Space map')}</button>}
          </div>
          <ol className="home-steps" aria-label={t('首次接入步骤', 'Getting started steps')}>
            <li data-active={step === 1}><b>1</b><button type="button" onClick={onRegisterRepo} disabled={step !== 1}>{t('接入仓库', 'Connect repositories')}</button></li>
            <li data-active={step === 2}><b>2</b><button type="button" onClick={onCreateSpace} disabled={step !== 2}>{t('创建协作空间', 'Create a space')}</button></li>
            <li data-active={step === 3}><b>3</b><button type="button" onClick={launch} disabled={step !== 3}>{t('发起任务', 'Start a task')}</button></li>
          </ol>
          <div className="home-demo" aria-label={t('接力线示意', 'Relay line example')}>
            <em>{t('示意', 'Example')}</em>
            <span className="relay-tag relay-tag--demo">
              <span className="relay-glyph is-hollow" aria-hidden="true"><i className="relay-glyph__from" /><span className="relay-glyph__wire" /><i className="relay-glyph__to" /></span>
              <span className="relay-tag__route">WEB <b aria-hidden="true">→</b> API</span>
              <span className="relay-tag__phrase">{t('确认续期方式', 'Confirm renewal')}</span>
              <span className="relay-tag__status">{t('待答复', 'Awaiting reply')}</span>
            </span>
            <span className="home-demo__note">{t('真实项目中，只有实际发送才会出现定向信号。', 'In a real task, a directed signal appears only after an actual send.')}</span>
          </div>
        </div>
      </section>
      {metrics.some(item => item.count > 0) && <div className="telemetry">
        {metrics.filter(item => item.count > 0).map(({ title, count, Icon, action }, index) => <button key={title} onClick={action} data-index={index}>
          <span className="metric-glyph"><Icon size={20} /></span><span><small>{title}</small><strong>{count}</strong></span><ArrowUpRight size={15} />
        </button>)}
      </div>}
      <div className="control-columns">
        <div>
          <OperationsWatch rows={props.threadHealth} missions={missions} onOpen={props.onSelectMission} />
          <Setup {...props} launch={launch} />
        </div>
        <div className="control-stack"><EnginePanel {...props} />{projects.length > 0 && <ResourcePanel {...props} />}</div>
      </div>
    </div>
    {choosing && <SpacePicker spaces={spaces} onPick={onNewTask} onClose={() => setChoosing(false)} />}
  </div>
}
