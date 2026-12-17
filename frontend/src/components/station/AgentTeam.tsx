import { useState, type KeyboardEvent } from 'react'
import { ArrowUpRight, Clock3, Cpu, FolderGit2, RadioTower, Scan, Settings2, UsersRound } from 'lucide-react'
import { useLocale } from '../../LocaleContext'
import type { StationRoute } from '../../state/stationRoute'
import type { CockpitRun, CockpitSnapshot, CustomAgent, Project } from '../../types'
import { formatTimestamp } from '../../utils'
import { AgentBadge } from '../AgentBadge'
import { plainState, plainTurn } from '../warroom/plainLanguage'
import './station-optics.css'

interface TeamProps {
  cockpit: CockpitSnapshot | null
  agents: CustomAgent[]
  projects: Project[]
  stale: boolean
  route: StationRoute
  onNavigate: (route: StationRoute) => void
  onManage: () => void
  onOpenRun: (run: CockpitRun) => void
}

export function AgentTeam({ cockpit, agents, projects, route, stale, onNavigate, onOpenRun, onManage }: TeamProps) {
  const { t: text, locale } = useLocale()
  const runs = (cockpit?.runs ?? []).filter(run => !route.space || run.spaceId === route.space)
  const selected = agents.find(agent => agent.id === route.agent)
  const matches = runs.filter(run => !route.agent || run.agentId === route.agent)
  const scope = { page: 'team' as const, space: route.space }
  const profileName = (agent: CustomAgent) => text(agent.name, agent.nameEn || agent.name)
  const [preview, setPreview] = useState('')
  const profile = agents.find(agent => agent.id === preview) ?? selected
  const previewing = profile !== selected
  const counts = new Map<string, number>()
  for (const run of runs) {
    if (run.agentId) counts.set(run.agentId, (counts.get(run.agentId) ?? 0) + 1)
  }
  const browse = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.metaKey || event.ctrlKey || event.nativeEvent.isComposing) return
    if (event.key === 'Escape') return setPreview('')
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    const buttons = Array.from(event.currentTarget.querySelectorAll('button'))
    const position = buttons.findIndex(button => button === event.target)
    if (position < 0) return
    event.preventDefault()
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
      : (position + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length
    buttons[next]?.focus()
  }
  const choose = (agent?: string) => {
    setPreview('')
    onNavigate({ ...scope, agent })
  }
  return <div className="desk-scroll station-scroll optic-station"><section className="station-page desk-enter">
    <header className="station-title"><div><small>02 / CREW</small><h1>{text('Agent 团队', 'Agent team')}</h1></div>
      <button className="desk-outlined" onClick={onManage}><Settings2 size={16} />{text('管理档案', 'Edit profiles')}</button></header>
    <div className="station-layout crew-layout">
      <div className="station-picker" role="group" aria-label={text('按执行者筛选', 'Filter by operator')}
        onKeyDown={browse} onPointerLeave={() => setPreview('')} onBlur={event => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setPreview('')
        }}>
        <button aria-pressed={!route.agent} onClick={() => choose()} onPointerEnter={() => setPreview('')}>
          <UsersRound size={19} />{text('全部执行者', 'All operators')}<b>{runs.length}</b></button>
        {agents.map(agent => <button key={agent.id} aria-pressed={route.agent === agent.id} onClick={() => choose(agent.id)}
          data-preview={previewing && profile?.id === agent.id}
          onPointerEnter={event => { if (event.pointerType === 'mouse') setPreview(agent.id) }}
          onFocus={event => { if (event.currentTarget.matches(':focus-visible')) setPreview(agent.id) }}>
          <AgentBadge name={profileName(agent)} agentId={agent.id} icon={agent.icon} accent={agent.accent} showCopy={false} />
          <span className="line-title"><strong>{profileName(agent)}</strong><small>{text(agent.role, agent.roleEn || agent.role)} · {agent.harness}</small></span>
          <b>{counts.get(agent.id) ?? 0}</b>
        </button>)}
      </div>
      <div className="station-detail">
        {profile && <section className="station-profile" key={profile.id} data-preview={previewing}>
          <div className="crew-lens" aria-hidden="true">
            <AgentBadge name={profileName(profile)} agentId={profile.id} icon={profile.icon} accent={profile.accent} size="lg" showCopy={false} />
          </div>
          <div className="crew-identity">
            <code>{profile.id}</code>
            <h2>{profileName(profile)}</h2>
            <span>{text(profile.role, profile.roleEn || profile.role)}</span>
            <small>{previewing ? text('预览 · 选择后筛选调用', 'Preview · Select to filter calls') : profile.enabled ? text('档案已启用', 'Enabled profile') : text('档案已停用', 'Disabled profile')}</small>
          </div>
          {profile.description && <p>{text(profile.description, profile.descriptionEn || profile.description)}</p>}
          <dl>
            <div><dt><Cpu size={14} />{text('默认引擎', 'Default engine')}</dt><dd>{profile.harness} · {profile.model || text('跟随本机配置', 'Local defaults')}</dd></div>
            <div><dt><FolderGit2 size={14} />{text('默认仓库', 'Default for')}</dt><dd>{projects.filter(project => project.agentId === profile.id).map(project => project.code).join(' / ') || '—'}</dd></div>
            <div><dt><Clock3 size={14} />{text('上次调用', 'Last invocation')}</dt><dd>{profile.lastInvokedAt ? formatTimestamp(profile.lastInvokedAt, locale) : text('未记录', 'Not recorded')}</dd></div>
          </dl>
        </section>}
        {!profile && !route.agent && !!agents.length && <section className="crew-overview">
          <div className="crew-stack" aria-hidden="true">{agents.slice(0, 4).map(agent =>
            <AgentBadge key={agent.id} name={profileName(agent)} agentId={agent.id} icon={agent.icon} accent={agent.accent} showCopy={false} />)}</div>
          <div><h2>{text('已启用档案', 'Enabled profiles')} · {agents.filter(agent => agent.enabled).length} / {agents.length}</h2>
            <p><Scan size={15} />{text('选择档案，查看职责与调用。', 'Select a profile to inspect its role and calls.')}</p></div>
        </section>}
        {route.agent && !selected && <p>{text('档案已不可用，仅显示实际调用。', 'Profile unavailable. Showing recorded calls only.')}</p>}
        <header className="station-sub"><RadioTower size={17} /><h2>{text('在途调用', 'Active calls')} · {matches.length}</h2>
          {previewing && <code>{selected ? profileName(selected) : route.agent || text('全部执行者', 'All operators')}</code>}
          {route.space && <button className="desk-link" onClick={() => onNavigate({ ...route, space: undefined })}>{text('查看全部空间', 'All spaces')}</button>}
        </header>
        <p>{stale && cockpit ? text('上次同步记录', 'Last known state') : text('按回合和尝试区分调用。档案启用不代表在线。', 'Each call identifies a turn and attempt. An enabled profile does not imply presence.')}</p>
        {matches.map(run => <button className="station-call" key={`${run.id}:${run.attempt}`} onClick={() => onOpenRun(run)}>
          <Cpu size={17} /><span><strong>{run.agentName || run.agentId || text('未记录执行者', 'Agent not recorded')} · {run.projectCode}</strong>
            <small>{text(run.missionName, run.missionNameEn || run.missionName)} · {plainTurn(run.turnKind, locale)} · {run.harness}</small><code>{run.id} / {run.attempt}</code></span>
          <em data-state={run.state}>{plainState(run.state, locale)}</em><ArrowUpRight size={16} />
        </button>)}
        {!matches.length && <div className="station-blank">{text('当前范围暂无在途调用', 'No active calls in this scope')}</div>}
      </div>
    </div>
  </section></div>
}
