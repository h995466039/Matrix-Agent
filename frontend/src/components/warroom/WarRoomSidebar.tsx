import {
  Bot, ChevronRight, CircleCheck, CircleDashed, CircleDot, CirclePause, FolderGit2,
  FolderOpen, Inbox, LayoutDashboard, Moon, Network, PanelLeftClose, Pencil, Plus,
  Search, Settings2, Sun, X,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useLocale } from '../../LocaleContext'
import type { CockpitSnapshot, Mission, Space, ThemeMode } from '../../types'
import { BrandMark } from '../BrandMark'

interface WarRoomSidebarProps {
  cockpit: CockpitSnapshot | null
  collapsed: boolean
  home: boolean
  spaces: Space[]
  missions: Mission[]
  selectedSpaceId: string
  selectedMissionId: string
  pendingDecisionsCount: number
  theme: ThemeMode
  onToggleCollapse: () => void
  onHome: () => void
  onSelectSpace: (spaceId: string) => void
  onSelectMission: (missionId: string) => void
  onCreateSpace: () => void
  onEditSpace: (space: Space) => void
  onQuickNewTask: (spaceId: string) => void
  onOpenDecisions: () => void
  onOpenRepos: () => void
  onOpenAgents: () => void
  onOpenSettings: () => void
  onOpenPortfolio: () => void
  onToggleTheme: () => void
  onToggleLocale: () => void
}

export function TaskIcon({ mission }: { mission: Mission }) {
  if (mission.phase === 'canceled' || mission.status === 'canceled') return <X size={15} />
  if (mission.dispatchHold || mission.deliveryState === 'pending') return <CirclePause className="is-waiting" size={15} />
  if (mission.phase === 'completed' || mission.status === 'completed') return <CircleCheck className="is-good" size={15} />
  if (mission.status === 'blocked' || mission.phase === 'reworking') return <CirclePause className="is-waiting" size={15} />
  if (mission.runningTurns) return <CircleDot className="is-working" size={15} />
  if (mission.queuedTurns) return <CircleDashed className="is-waiting" size={15} />
  return <CircleDashed size={15} />
}

const mobile = () => window.matchMedia('(max-width: 900px)').matches

export function WarRoomSidebar(props: WarRoomSidebarProps) {
  const { home, collapsed, spaces, missions, selectedSpaceId, selectedMissionId, pendingDecisionsCount } = props
  const { t, locale } = useLocale()
  const [query, setQuery] = useState('')
  const [expanded, setExpanded] = useState(() => new Set<string>())
  const aside = useRef<HTMLElement>(null)
  const close = useRef<HTMLButtonElement>(null)
  const normalized = query.trim().toLowerCase()
  const matches = (item: Mission | Space) => [item.name, item.nameEn, item.code].some(s => s?.toLowerCase().includes(normalized))
  const title = (item: Mission | Space) => locale === 'en' && item.nameEn ? item.nameEn : item.name
  const closeAfter = (fn: () => void) => () => {
    if (mobile()) props.onToggleCollapse()
    fn()
  }

  useEffect(() => {
    if (selectedSpaceId) setExpanded(prev => new Set(prev).add(selectedSpaceId))
  }, [selectedSpaceId, selectedMissionId])

  useEffect(() => {
    if (collapsed || !mobile()) return
    const trigger = document.activeElement
    close.current?.focus()
    return () => { if (trigger instanceof HTMLElement) trigger.focus() }
  }, [collapsed])

  const taskRow = (mission: Mission) => (
    <button key={mission.id} className="rail-task" title={`${mission.code} · ${title(mission)}`}
      aria-current={!home && mission.id === selectedMissionId ? 'page' : undefined}
      onClick={closeAfter(() => props.onSelectMission(mission.id))}>
      <TaskIcon mission={mission} /><span>{title(mission)}</span>
    </button>
  )
  const unassigned = missions.filter(m => !m.spaceId && matches(m))
  const groups = spaces.map(space => ({ space, tasks: missions.filter(m => m.spaceId === space.id && (matches(space) || matches(m))) }))
    .filter(({ space, tasks }) => matches(space) || tasks.length > 0)
  const newSpace = t('新建协作空间', 'New space')
  const collapse = t('收起侧边栏', 'Collapse sidebar')
  const toggleTheme = t('切换主题', 'Switch theme')
  const toggleLanguage = t('切换语言', 'Switch language')

  return <>
    {!collapsed && <button className="rail-shade" tabIndex={-1} onClick={props.onToggleCollapse} aria-label={collapse} />}
    <aside ref={aside} className="relay-rail" inert={collapsed} data-hidden={collapsed}
      aria-label={t('协作空间导航', 'Workspace navigation')}
      onKeyDown={event => {
        if (event.key === 'Escape') {
          if (query) setQuery('')
          else if (mobile()) props.onToggleCollapse()
        }
        if (event.key !== 'Tab' || !mobile()) return
        const items = aside.current?.querySelectorAll<HTMLElement>('button:not(:disabled),input')
        if (!items?.length) return
        const from = event.shiftKey ? items[0] : items[items.length - 1]
        if (event.target === from) {
          event.preventDefault()
          items[event.shiftKey ? items.length - 1 : 0]?.focus()
        }
      }}>
      <div className="rail-body">
        <div className="rail-brand">
          <button className="relay-logo" onClick={closeAfter(props.onHome)}><BrandMark size={35} />Relay</button>
          <button ref={close} className="desk-icon" onClick={props.onToggleCollapse} title={collapse} aria-label={collapse}><PanelLeftClose size={17} /></button>
        </div>
        <nav className="rail-links">
          <button aria-current={home ? 'page' : undefined} onClick={closeAfter(props.onHome)}><LayoutDashboard />{t('工作台', 'Workspace')}</button>
          <button onClick={closeAfter(props.onOpenDecisions)}><Inbox />{t('待处理', 'Inbox')}<span className={pendingDecisionsCount ? 'has-items' : ''}>{pendingDecisionsCount}</span></button>
          <button onClick={closeAfter(props.onOpenPortfolio)}><Network />{t('空间全景', 'Space map')}</button>
        </nav>
        <div className="rail-label">{t('协作空间', 'Spaces')}
          <button className="desk-icon" title={newSpace} aria-label={newSpace} onClick={closeAfter(props.onCreateSpace)}><Plus size={17} /></button>
        </div>
        <div className="rail-tree">
          {(missions.length > 0 || spaces.length > 1) && <label className="rail-filter"><Search size={14} />
            <input type="search" aria-label={t('搜索空间或任务', 'Search spaces or tasks')} placeholder={t('搜索空间或任务', 'Search spaces or tasks')} value={query} onChange={e => setQuery(e.target.value)} />
          </label>}
          {!spaces.length && !missions.length && <button className="rail-create" onClick={closeAfter(props.onCreateSpace)}><Plus size={15} />{t('新建空间', 'New space')}</button>}
          {!groups.length && !unassigned.length && normalized && <p>{t('没有匹配项', 'No matches')}</p>}
          {groups.map(({ space, tasks }) => {
            const open = expanded.has(space.id) || !!normalized
            const current = !home && space.id === selectedSpaceId
            const edit = t('编辑空间仓库', 'Edit space roster')
            const create = t('在此空间新建任务', 'New task in space')
            return <div key={space.id} className="rail-group">
              <div className="rail-space" data-current={current}>
                <button aria-expanded={open} title={t('展开或收起空间', 'Toggle space')} aria-label={t('展开或收起空间', 'Toggle space')} onClick={() => setExpanded(prev => {
                  const next = new Set(prev)
                  if (next.has(space.id)) next.delete(space.id)
                  else next.add(space.id)
                  return next
                })}><ChevronRight size={14} /></button>
                <button className="rail-space-name" title={title(space)} onClick={closeAfter(() => props.onSelectSpace(space.id))}><FolderOpen size={16} /><span>{title(space)}</span></button>
                <button title={edit} aria-label={edit} onClick={closeAfter(() => props.onEditSpace(space))}><Pencil size={13} /></button>
                <button title={create} aria-label={create} onClick={closeAfter(() => props.onQuickNewTask(space.id))}><Plus size={15} /></button>
              </div>
              {open && <div className="rail-children">{tasks.map(taskRow)}
                {!tasks.length && <button className="rail-task" onClick={closeAfter(() => props.onQuickNewTask(space.id))}><Plus size={14} />{t('新建任务', 'New task')}</button>}
              </div>}
            </div>
          })}
          {unassigned.length > 0 && <><div className="rail-label">{t('其他任务', 'Other tasks')}</div>{unassigned.map(taskRow)}</>}
        </div>
        {props.cockpit && <button className="rail-capacity" onClick={closeAfter(props.onOpenSettings)}>
          <strong>{t('全局引擎槽位', 'Global engine slots')}</strong>
          {props.cockpit.resources.engines.map(engine => <span key={engine.harness}>
            {engine.harness === 'OPENCODE' ? 'OpenCode' : engine.harness}
            <meter min={0} max={Math.max(1, engine.maxConcurrency)} value={engine.running} />
            <small>{engine.enabled || engine.running ? `${engine.running}/${engine.maxConcurrency}` : t('停用', 'Off')}</small>
          </span>)}
        </button>}
        <div className="rail-links rail-resources">
          <button onClick={closeAfter(props.onOpenRepos)}><FolderGit2 />{t('仓库管理', 'Repositories')}</button>
          <button onClick={closeAfter(props.onOpenAgents)}><Bot />{t('公共智能体', 'Shared agents')}</button>
        </div>
        <footer className="rail-footer">
          <button onClick={closeAfter(props.onOpenSettings)}><Settings2 size={17} />{t('设置', 'Settings')}</button>
          <button title={toggleLanguage} aria-label={toggleLanguage} className="desk-icon" onClick={props.onToggleLocale}>{locale === 'zh' ? 'EN' : '中'}</button>
          <button title={toggleTheme} aria-label={toggleTheme} className="desk-icon" onClick={props.onToggleTheme}>{props.theme === 'dark' ? <Sun size={17} /> : <Moon size={17} />}</button>
        </footer>
      </div>
    </aside>
  </>
}
