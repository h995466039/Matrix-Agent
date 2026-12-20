import { useState } from 'react'
import { ArrowUp, ArrowUpRight, FileSearch, Layers, ListChecks, Pencil, Plus, RefreshCw } from 'lucide-react'
import { useLocale } from '../../LocaleContext'
import { canSendSpace } from '../../state/managedSession'
import { useSpaceSession } from '../../state/useManagedSession'
import type { Mission, Space, SpaceEntry } from '../../types'
import { formatTimestamp } from '../../utils'
import { CoordinatorDock, useTimelineViewport } from './CoordinatorSession'
import { plainState } from './plainLanguage'
import './managed-conversation.css'

interface SpaceProps {
  space: Space
  missions: Mission[]
  onOpenMission: (id: string) => void
  onNewTask: () => void
  onEditSpace: () => void
}

function SpaceMessage({ entry, missions, onOpenMission }: Pick<SpaceProps, 'missions' | 'onOpenMission'> & { entry: SpaceEntry }) {
  const { t: translate, locale } = useLocale()
  const { actor, seq, createdAt, state, body, evidence } = entry
  const name = actor === 'human' ? translate('你', 'You') : actor === 'coordinator' ? translate('空间协调员', 'Space coordinator') : translate('系统记录', 'System')
  return <li className="pm-entry" data-actor={actor} data-state={state} data-seq={seq}>
    <header><strong>{name}</strong><time dateTime={createdAt}>{formatTimestamp(createdAt, locale)}</time><code>#{seq}</code></header>
    {entry.topic && <h3>{entry.topic}</h3>}
    <p>{body}</p>
    {!!evidence?.length && <div className="pm-space-evidence">
      <strong><FileSearch size={15} />{translate('引用任务记录', 'Cited task records')}</strong>
      {evidence.map(source => <details key={`${source.missionId}:${source.seq}`}>
        <summary>{source.missionName} · #{source.seq}</summary>
        <time dateTime={source.createdAt}>{formatTimestamp(source.createdAt, locale)}</time>
        <p>{source.body}</p>
        {missions.some(mission => mission.id === source.missionId) && <button className="desk-link" onClick={() => onOpenMission(source.missionId)}>
          {translate('打开来源任务', 'Open source task')}<ArrowUpRight size={14} />
        </button>}
      </details>)}
    </div>}
  </li>
}

export function SpaceConversation({ space, missions, onOpenMission, onEditSpace, onNewTask }: SpaceProps) {
  const { t: translate, locale } = useLocale()
  const { session, loading, failed, sending, send, error, load } = useSpaceSession(space.id)
  const [showTasks, setShowTasks] = useState(false)
  const { viewport, reading, onScroll, latest } = useTimelineViewport(`space:${space.id}`, session?.entries, `${session?.job?.state}:${showTasks}`)
  const enabled = space.coordinator.enabled
  const busy = !enabled || !session || failed === 'latest' || sending
  const label = translate(space.name, space.nameEn || space.name)
  return <section className="pm-workspace" aria-label={translate('空间协调员会话', 'Space coordinator conversation')} data-projects={showTasks}>
    <div className="pm-columns">
      <div className="pm-center">
        <header className="pm-heading">
          <div><img width="40" height="40" src="/matrix-agent-mark.svg" alt="" />
            <h1>{translate('空间协调员', 'Space coordinator')} · {label}</h1>
            <button className="desk-icon" disabled={!!loading || sending} aria-label={translate('刷新空间会话', 'Refresh space conversation')}
              onClick={() => load('latest')}><RefreshCw size={16} /></button>
          </div>
          <div className="pm-meta">
            {session && <code>{session.harness} · {session.harness === 'DSH' ? translate('本机配置', 'Local profile') : session.model || translate('默认模型', 'Default model')}</code>}
            <span>{translate('跨任务问答', 'Cross-task Q&A')}</span>
            <button className="desk-link pm-toggle" aria-expanded={showTasks} onClick={() => setShowTasks(!showTasks)}>
              <Layers size={15} />{showTasks ? translate('回到对话', 'Return to chat') : translate('空间任务', 'Tasks')}
            </button>
          </div>
          {failed && <p role="alert">{failed === 'latest' ? translate('空间会话同步失败，已保留上次记录。', 'Sync failed. Showing last known records.') : translate('读取早期记录失败。', 'Could not load previous messages.')}
            <button className="desk-link" disabled={!!loading} onClick={() => load(failed)}>{translate('重试', 'Retry')}</button>
          </p>}
        </header>
        <div className="pm-history desk-scroll" ref={viewport} onScroll={onScroll}>
          {!session && !failed && <p role="status">{translate('正在读取空间会话…', 'Loading space conversation…')}</p>}
          {session?.hasMore && <button className="desk-link pm-earlier" disabled={!!loading || sending} onClick={() => load('earlier')}>
            <ArrowUp size={15} />{translate('加载更早对话', 'Load earlier messages')}
          </button>}
          {session && !session.entries.length && <section className="pm-intro">
            <Layers size={22} /><h2>{translate('从整个空间了解任务进展', 'Check progress across the space')}</h2>
            <p>{translate('可以询问哪些任务受阻、项目之间有哪些依赖，或有哪些交付等待签收。', 'Ask which tasks are blocked, how projects depend on one another, or which deliveries need review.')}</p>
            <p>{translate('空间问答只查阅本空间的记录。不会改变任务或通知项目。', 'Answers use records in this space. Questions do not change tasks or contact projects.')}</p>
          </section>}
          <ol className="pm-timeline">{session?.entries.map(entry => <SpaceMessage key={entry.seq} entry={entry} missions={missions} onOpenMission={onOpenMission} />)}</ol>
        </div>
        <CoordinatorDock space draftKey={`space:${space.id}:coordinator-draft`} busy={busy} sending={sending} error={error}
          job={session?.job} reading={reading} onLatest={latest} canSend={command => canSendSpace(command, space.id, session)} onSend={send}
          readOnly={enabled ? undefined : translate('空间协调员已停用，请在编辑空间中启用。', 'Coordinator disabled. Enable it in space settings.')} />
      </div>
      <aside className="pm-situation desk-scroll" aria-label={translate('空间任务', 'Space tasks')}>
        <header><ListChecks size={17} /><h2>{translate('空间任务', 'Space tasks')}</h2><span>{missions.length}</span></header>
        <nav>
          <button className="desk-link" onClick={onNewTask}><Plus size={15} />{translate('新建任务', 'New task')}</button>
          <button className="desk-link" onClick={onEditSpace}><Pencil size={15} />{translate('编辑空间设置', 'Edit space settings')}</button>
        </nav>
        {missions.map(mission => <button className="pm-space-task" key={mission.id} onClick={() => onOpenMission(mission.id)}>
          <strong>{translate(mission.name, mission.nameEn || mission.name)}</strong>
          <small>{mission.code} · {mission.deliveryState === 'pending' ? translate('待签收', 'Awaiting sign-off') : mission.status === 'blocked'
            ? translate('受阻', 'Blocked') : plainState(mission.phase, locale)}</small>
        </button>)}
      </aside>
    </div>
  </section>
}
