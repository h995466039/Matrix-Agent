import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowDown, ArrowUpRight, ArrowUp, BookOpenText, Download, HardDrive, History, RefreshCw } from 'lucide-react'
import { downloadArtifactFile } from '../../api'
import { saveBlob } from '../../desktop'
import { useLocale } from '../../LocaleContext'
import { conversationRows } from '../../state/conversationHistory'
import { useConversationHistory } from '../../state/useConversationHistory'
import type { CollaborationSnapshot, ConversationEntry, MessageType, Mission, MissionStatus, RunFinalizationState } from '../../types'
import { formatTimestamp, getMissionStatusLabel } from '../../utils'
import { finalizationLabel, pendingFinalizations } from './finalizationModel'
import { messageTopic, plainMessageType, plainState } from './plainLanguage'
import { MissionReplayPanel } from './MissionReplayPanel'
import { caseEventName, replayRowEnds } from './replayModel'
import './mission-conversation.css'

interface ConversationProps {
  mission: Mission
  snapshot: CollaborationSnapshot | null
  onOpenRoom: () => void
  onSelectNode: (projectCode: string, runId: string, attempt: number) => void
}

function RecordedArtifact({ sourceId, body }: ConversationEntry) {
  const { t: translate } = useLocale()
  const [status, setStatus] = useState<'ready' | 'downloading' | 'failed'>('ready')
  if (!sourceId) return <p>{body}</p>
  const download = async (id: string) => {
    setStatus('downloading')
    try {
      const file = await downloadArtifactFile(id)
      setStatus(saveBlob(file.name || id, file.blob) ? 'ready' : 'failed')
    } catch {
      setStatus('failed')
    }
  }
  return <>
    <button className="journal-download" disabled={status === 'downloading'} onClick={() => void download(sourceId)}>
      <Download size={16} />{body}
    </button>
    {status === 'failed' && <small role="alert">{translate('下载失败，文件可能已不可用。', 'Download failed. This file may no longer be available.')}</small>}
  </>
}

export function ConversationRecord({ entry, parent, onSelectNode, onReplay }: Pick<ConversationProps, 'onSelectNode'> & {
  entry: ConversationEntry
  parent?: ConversationEntry
  onReplay?: () => void
}) {
  const { t: translate, locale } = useLocale()
  const [expanded, setExpanded] = useState(false)
  const { actor, author, kind, state, body, projectCode, toProjectCode, runId, attempt, topic, sourceId } = entry
  const actorName = actor === 'system' ? translate('系统记录', 'System') : actor === 'human' ? translate('用户', 'User')
    : actor === 'coordinator' ? translate('协调员', 'Coordinator') : author || translate('项目智能体', 'Project agent')
  const source = actor === 'agent' && projectCode ? projectCode : actorName
  const title = () => {
    switch (kind) {
      case 'goal': return translate('任务目标', 'Goal')
      case 'mission': return translate('任务阶段', 'Mission phase')
      case 'approval': return state === 'approved' ? translate('已批准', 'Approved') : state === 'rejected'
        ? translate('已驳回', 'Rejected') : translate('待审批', 'Awaiting approval')
      case 'step': return state === 'running' ? translate('步骤推进中', 'Step in progress')
        : `${translate('计划步骤', 'Plan step')} · ${plainState(state, locale)}`
      case 'run': return `${translate('回合', 'Turn')} · ${state === 'waiting' ? translate('等待处理', 'Waiting') : plainState(state, locale)}`
      case 'artifact': return translate('产物', 'Artifact')
      case 'message': return state === 'answer' ? translate('答复', 'Answer')
        : state === 'ask' ? translate('追问', 'Follow-up') : state === 'route' ? translate('参与范围', 'Project selection')
        : state === 'report' ? translate('汇报', 'Report') : state === 'retry' ? translate('重试', 'Retry')
        : state === 'authorize' ? translate('计划授权', 'Plan authorization') : state === 'error' ? translate('调用失败', 'Call failed')
        : caseEventName(state, locale) ?? plainMessageType(state as MessageType, locale)
      case 'output': return state === 'partial' ? translate('已保存片段', 'Saved fragment') : body ? translate('公开回复', 'Public response') : translate('本条回复已结束', 'Response finished')
      case 'finalization': return finalizationLabel(state as RunFinalizationState, locale)
      case 'delivery': return state === 'accepted' ? translate('用户签收', 'Signed off') : state === 'rework'
        ? translate('退回返工', 'Rework requested') : translate('交付记录', 'Delivery record')
    }
  }
  const text = kind === 'mission'
    ? [state && plainState(state, locale), body !== state && (getMissionStatusLabel(body as MissionStatus, locale) || body)].filter(Boolean).join(' · ')
    : body
  const heading = kind === 'delivery' && topic ? `${translate('交付修订', 'Delivery revision')} · ${topic}`
    : kind !== 'step' ? messageTopic(topic, locale) : topic === 'pending' ? translate('尚未验收', 'Unchecked')
      : topic === 'accepted' ? translate('验收通过', 'Accepted') : topic === 'rework' ? translate('要求返工', 'Rework requested')
        : topic === 'waived' ? translate('豁免验收', 'Acceptance waived') : topic
  const fold = text.length > 680 || text.split('\n', 11).length > 10
  const showSource = projectCode && runId && attempt
  return <li className="journal-entry" data-kind={kind} data-state={state} data-actor={actor} data-seq={entry.seq}>
    <header>
      <strong>{source}{toProjectCode && <> → {toProjectCode}</>}</strong>
      <span>{title()}</span>
      <time dateTime={entry.createdAt} title={entry.createdAt}>{formatTimestamp(entry.createdAt, locale)}</time>
    </header>
    {entry.parentId && <blockquote>{parent ? `${translate('引用', 'Reference')} #${parent.seq} · ${parent.body.slice(0, 150)}${parent.body.length > 150 ? '…' : ''}`
      : translate(`引用 ${entry.parentId} · 原文不在已载入的记录中`, `Reference ${entry.parentId} · Original outside loaded history`)}</blockquote>}
    {heading && heading !== text && <h3>{heading}</h3>}
    {kind === 'artifact' ? <RecordedArtifact {...entry} /> : text && <p>{fold && !expanded ? `${text.slice(0, 680).split('\n', 10).join('\n')}…` : text}</p>}
    {entry.originalBody && entry.originalBody !== body && <details>
      <summary>{translate('已改写 · 核对原文', 'Restated · View original')}</summary><p>{entry.originalBody}</p>
    </details>}
    {fold && kind !== 'artifact' && <button className="desk-link" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? translate('收起', 'Collapse') : translate('展开全文', 'Show full text')}
    </button>}
    <footer>
      <span>#{entry.seq}</span>
      {source !== actorName && <span>{actorName}</span>}
      {projectCode && source !== projectCode && <span>{projectCode}</span>}
      {sourceId && ['message', 'approval', 'step'].includes(kind) && <span>{sourceId}</span>}
      {showSource ? <button className="desk-link" onClick={() => onSelectNode(projectCode, runId, attempt)}>
        {translate('来源回合', 'Source turn')} · {runId} / {attempt}<ArrowUpRight size={13} />
      </button> : runId && <span>{runId}</span>}
      {onReplay && <button className="desk-link journal-replay" onClick={onReplay}><History size={14} />{translate('回放至此', 'Replay to here')}</button>}
    </footer>
  </li>
}

const emptyEntries: ConversationEntry[] = []

export function MissionConversation({ mission, snapshot, onOpenRoom, onSelectNode }: ConversationProps) {
  const { t: translate, locale } = useLocale()
  const { history, loading, failed, load } = useConversationHistory(mission.id)
  const [filter, setFilter] = useState<'all' | 'message' | 'output' | 'artifact'>('all')
  const [reading, setReading] = useState(false)
  const [replay, setReplay] = useState<{ missionId: string; at: number; live: number; scroll: number }>()
  const restore = useRef<number | undefined>(undefined)
  const viewport = useRef<HTMLDivElement>(null)
  const previous = useRef<{ first: number; filter: string; offset: number }>(null)
  const entries = history?.entries ?? emptyEntries
  const rows = useMemo(() => conversationRows(entries), [entries])
  const rowEnds = useMemo(() => replayRowEnds(entries, rows), [entries, rows])
  const sources = useMemo(() => new Map(entries.filter(entry => entry.sourceId && entry.kind === 'message')
    .map(entry => [entry.sourceId!, entry])), [entries])
  const visible = useMemo(() => filter === 'all' ? rows : rows.filter(row => row.kind === filter), [rows, filter])
  const filters = { all: translate('全部', 'All'), message: translate('协作消息', 'Messages'), output: translate('公开输出', 'Responses'), artifact: translate('产物', 'Artifacts') }
  const archive = history?.archive
  const last = entries.at(-1)
  const delivery = snapshot?.delivery?.state ?? mission.deliveryState
  const finalizing = pendingFinalizations(snapshot?.turns ?? [])[0]
  const phase = mission.status === 'canceled' ? translate('任务已取消', 'Mission canceled')
    : finalizing?.finalization ? finalizationLabel(finalizing.finalization.state, locale)
    : mission.status === 'blocked' ? translate('任务受阻', 'Blocked')
    : delivery === 'accepted' ? translate('用户已签收', 'Signed off')
    : delivery === 'pending' ? translate('执行结束，待签收', 'Execution ended · Awaiting sign-off')
    : mission.intent === 'build' && mission.phase === 'completed' ? translate('执行结束，未确认交付', 'Execution ended · Delivery unconfirmed')
    : plainState(mission.phase, locale)
  const questions = snapshot?.pendingQuestions ?? []
  const waitingFor = questions[0]
  const from = snapshot?.threads.find(thread => thread.id === waitingFor?.threadId)?.projectCode
  const to = waitingFor?.toProjectCode
  const waitingLabel = from && to ? `${from} → ${to}` : translate('待答问题', 'Open questions')

  useLayoutEffect(() => {
    const list = viewport.current
    if (!list) return
    const prior = previous.current
    const first = list.querySelector<HTMLElement>('[data-seq]')
    if (restore.current !== undefined) {
      list.scrollTop = restore.current
      restore.current = undefined
    } else if (prior && first && Number(first.dataset.seq) < prior.first && filter === prior.filter) {
      const anchor = list.querySelector<HTMLElement>(`[data-seq="${prior.first}"]`)
      if (anchor) list.scrollTop += anchor.offsetTop - prior.offset
    } else if (!reading || prior?.filter !== filter) {
      list.scrollTop = list.scrollHeight
    }
    previous.current = first ? { first: Number(first.dataset.seq), filter, offset: first.offsetTop } : null
  }, [entries, reading, filter, replay])

  if (replay && replay.missionId === mission.id) return <MissionReplayPanel missionId={mission.id} start={replay.at}
    updates={entries.filter(item => item.seq > replay.live).length} onExit={() => {
      restore.current = replay.scroll
      setReplay(undefined)
    }} />

  return <section className="mission-journal" aria-label={translate('任务会话记录', 'Task conversation')}>
    <header className="journal-head">
      <div className="journal-heading"><BookOpenText size={19} />
        <h1>{translate(mission.name, mission.nameEn || mission.name)}</h1>
        <span>{phase}</span>
        <button disabled={!!loading} onClick={() => load('latest')} aria-label={translate('刷新会话记录', 'Refresh conversation')}><RefreshCw size={16} /></button>
      </div>
      {(mission.dispatchHold || waitingFor) && <div className="journal-conditions">
        {mission.dispatchHold && <span>{translate('已暂缓新执行与验证', 'New work and verification on hold')}</span>}
        {waitingFor && <button onClick={onOpenRoom}>
          <span>{waitingLabel} · {translate(`${questions.length} 项待答`, `${questions.length} unanswered`)} · {messageTopic(waitingFor.topic, locale) || translate('查看问题', 'View question')}</span>
          <ArrowUpRight size={14} />
        </button>}
      </div>}
      <div className="journal-filters" role="group" aria-label={translate('筛选已载入的记录', 'Filter loaded entries')}>
        {(Object.keys(filters) as Array<keyof typeof filters>).map(kind => <button key={kind} aria-pressed={filter === kind}
          onClick={() => setFilter(kind)}>{filters[kind]}</button>)}
        {last && <small>{translate('已载入', 'Loaded')} #{entries[0].seq} – #{last.seq}</small>}
      </div>
      {history?.coverage === 'partial' && <small className="journal-notice">{translate('早期记录不完整，仅显示有来源的内容。', 'Earlier history is incomplete. Only sourced entries are shown.')}</small>}
      {failed && <div role="alert">{failed === 'latest' ? translate('同步失败，当前记录可能已过期。', 'Sync failed. Records may be stale.') : translate('读取早期记录失败。', 'Could not load earlier records.')}
        <button className="desk-link" disabled={!!loading} onClick={() => load(failed)}>{translate('重试', 'Retry')}</button>
      </div>}
    </header>
    <div className="journal-scroll desk-scroll" ref={viewport} onScroll={event => {
      const list = event.currentTarget
      setReading(list.scrollHeight - list.scrollTop - list.clientHeight > 24)
    }}>
      {history?.hasMore && <button className="journal-earlier desk-link" disabled={!!loading} onClick={() => load('earlier')}>
        <ArrowUp size={15} />{loading === 'earlier' ? translate('正在加载…', 'Loading…') : translate('加载更早记录', 'Load earlier records')}
      </button>}
      {!history && !failed && <p role="status">{translate('正在读取会话…', 'Loading conversation…')}</p>}
      {history && !visible.length && <p role="status">{translate('已载入的记录中暂无此类内容。', 'No matching entries in the loaded history.')}</p>}
      <ol>{visible.map(entry => <ConversationRecord key={entry.seq} entry={entry} parent={entry.parentId ? sources.get(entry.parentId) : undefined}
        onSelectNode={onSelectNode} onReplay={() => setReplay({ missionId: mission.id, at: rowEnds.get(entry.seq) ?? entry.seq,
          live: last?.seq ?? entry.seq, scroll: viewport.current?.scrollTop ?? 0 })} />)}</ol>
    </div>
    <footer className="journal-status">
      {archive && <span data-state={archive.state}><HardDrive size={15} />{archive.state === 'current' ? translate('离线档案已同步', 'Offline archive synced')
        : archive.state === 'retrying' ? translate('离线归档失败，重试中', 'Archive failed · Retrying') : translate('离线档案待同步', 'Offline archive pending')}
        {!!archive.throughSeq && <> · #{archive.throughSeq}</>}
        {archive.syncedAt && <time dateTime={archive.syncedAt}>{formatTimestamp(archive.syncedAt, locale)}</time>}
      </span>}
      {reading && <button className="desk-link" onClick={() => setReading(false)}><ArrowDown size={15} />{translate('回到最新', 'Latest')}</button>}
    </footer>
  </section>
}
