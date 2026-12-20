import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import {
  ArrowRight, ArrowUpRight, Check, ChevronDown, CircleHelp, Clipboard, CornerDownRight, FileText,
  FolderSync, GitBranch, MessageCircle, MessagesSquare, Radio, RefreshCw, Reply,
  Signpost, X,
} from 'lucide-react'
import { apiErrorMessage, getExchangeFiles, readExchangeFile, type DispatchControl } from '../../api'
import { copyText } from '../../desktop'
import { useLocale } from '../../LocaleContext'
import { interventionKey, type Intervention, type InterventionState } from '../../state/useIntervention'
import { useTabState } from '../../state/useTabState'
import { isClosed } from '../../state/workspace'
import type { CollaborationSnapshot, Mission, MissionAction, MissionMessage, MissionThread, Project, Space, SpaceExchangeFile } from '../../types'
import { formatClock, formatTimestamp } from '../../utils'
import { deliveryNote, headline, messageContext, messageMediation, messageStyle, publicMessages, route, shortBody } from './conversation'
import { messageTopic, plainState, plainTurn, runSummary } from './plainLanguage'
import { DirectionEditor, DirectionReceipts } from './DirectionPanel'
import { MissionDispatch } from './MissionDispatch'
import { RunFinalizationBadge } from './RunFinalizationStatus'
import '../../styles/oversight.css'
import '../../styles/collaboration.css'

export interface InterventionProps {
  onControl: (input: DispatchControl) => Promise<boolean>
  onReply: (id: string, text: string) => Promise<boolean>
}

interface Props extends InterventionProps {
  mission: Mission
  snapshot: CollaborationSnapshot | null
  space?: Space
  projects: Project[]
  busy: boolean
  intervention: InterventionState
  onAction: (action: MissionAction) => void
  onOpenDecisions: () => void
  onOpenMessages: () => void
  onSelectNode: (code: string, runId?: string) => void
  onOpenRepoChat: (code: string) => void
  onNotify: (title: string) => void
}

type Filter = 'all' | 'peer' | 'open' | 'decision' | 'files'

export function RoomSummary({ snapshot, open }: { snapshot: CollaborationSnapshot | null; open: () => void }) {
  const { t, locale } = useLocale()
  if (!snapshot) return null
  const messages = publicMessages(snapshot)
  const threads = new Map(snapshot.threads.map(thread => [thread.id, thread]))
  const openItems = messages.filter(item => item.state === 'pending')
  const last = openItems[0] ?? messages.find(item => route(item, threads, locale).peer || messageContext(item).origin) ?? messages[0]
  const hold = snapshot.mission.dispatchHold
  const direction = snapshot.memory.find(item => item.pinned && item.kind === 'decision' && item.state === 'confirmed' && item.source === 'human')
  const sender = last && route(last, threads, locale)
  return <button className="room-summary" data-alert={!!hold || !!openItems.length} onClick={open}>
    <span className="room-signal"><Radio size={17} />{t('协作现场', 'Live room')}</span>
    <span className="room-summary-copy">
      {hold && <strong>{t('已暂缓新执行与验证', 'Work and verification on hold')} · {hold.reason}</strong>}
      {direction && <strong>{t('当前方向', 'Direction')} · {direction.body || direction.title}</strong>}
      {last && sender ? <span><b>{sender.author} → {sender.target}</b> · {headline(last, locale)} · {shortBody(last)}</span>
        : <span>{t('暂无公开消息，查看各仓库的进度和共享资料', 'No public messages yet. Inspect progress and shared files.')}</span>}
    </span>
    {!!openItems.length && <span className="room-count">{t(`${openItems.length} 项待答`, `${openItems.length} open`)}</span>}
    <ArrowUpRight size={16} />
  </button>
}

function CopyPath({ value, onNotify }: { value: string; onNotify: Props['onNotify'] }) {
  const { t } = useLocale()
  return <button className="room-path" title={value} onClick={() => void copyText(value)
    .then(() => onNotify(t('路径已复制', 'Path copied')))
    .catch(() => onNotify(t('复制失败，请手动选择路径', 'Select the path to copy it manually')))}>
    <code>{value}</code><Clipboard size={13} aria-label={t('复制路径', 'Copy path')} />
  </button>
}

function ExchangePreview({ spaceId, file }: { spaceId: string; file: SpaceExchangeFile }) {
  const { t, locale } = useLocale()
  const [content, setContent] = useState<string>()
  const [error, setError] = useState('')
  useEffect(() => {
    let active = true
    void readExchangeFile(spaceId, file).then(result => {
      if (!active) return
      if (result.file.updatedAt !== file.updatedAt) setError(t('资料已更新，请刷新列表。', 'File changed. Refresh the list.'))
      else setContent(result.content)
    }).catch(cause => { if (active) setError(apiErrorMessage(cause, locale)) })
    return () => { active = false }
  }, [spaceId, file, locale, t])
  if (error) return <p role="alert">{error}</p>
  return content === undefined ? <p role="status">{t('读取中…', 'Loading…')}</p> : <pre>{content}</pre>
}

function ExchangePanel({ space, mission, snapshot, onNotify, onSelectNode }: Pick<Props, 'space' | 'mission' | 'snapshot' | 'onNotify' | 'onSelectNode'>) {
  const { t, locale } = useLocale()
  const [items, setItems] = useState<SpaceExchangeFile[]>([])
  const [selected, setSelected] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [attempt, setAttempt] = useState(0)
  const spaceId = space?.id
  const latest = snapshot?.messages.findLast(item => messageContext(item).origin === 'exchange')?.id
  useEffect(() => {
    if (!spaceId || mission.intent === 'ask') return
    let current = true
    setLoading(true)
    setError('')
    void getExchangeFiles(spaceId, mission.id).then(result => {
      if (current) setItems(result.items.toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt)))
    }).catch(cause => { if (current) setError(apiErrorMessage(cause, locale)) })
      .finally(() => { if (current) setLoading(false) })
    return () => { current = false }
  }, [spaceId, mission.id, mission.intent, latest, attempt, locale])
  if (!space || mission.intent === 'ask') return null
  return <section className="room-exchange">
    <header><FolderSync size={17} /><h2>{t('共享资料', 'Shared files')}</h2><button className="desk-icon" onClick={() => setAttempt(n => n + 1)} disabled={loading} aria-label={t('刷新资料', 'Refresh files')}><RefreshCw size={15} /></button></header>
    {space.exchangeDir && <CopyPath value={space.exchangeDir} onNotify={onNotify} />}
    <p>{t('仅显示本任务已发布的文件。各仓库仍在各自的工作区开发。', 'Published files for this task only. Development stays in each repository’s worktree.')}</p>
    <details><summary>{t('如何交换资料？', 'How sharing works')}</summary>
      <p>{t('让仓库把接口示例、说明或测试数据写入自己的 .relay/share/。成功回合结束后，Matrix Agent 按任务和来源仓库归档。其他仓库在下轮从 .relay/shared/ 获取只读副本。', 'Ask an agent to write examples or notes to .relay/share/. After a successful turn Matrix Agent archives them by task and source repo. Others get read-only copies in .relay/shared/ on their next turn.')}</p>
      <p>{t('单仓单任务最多 16 份 UTF-8 文本，每份不超过 64 KiB。支持 Markdown、TXT、JSON、CSV、YAML。请勿放入密钥。', 'Up to 16 UTF-8 files per repository per task, 64 KiB each: Markdown, TXT, JSON, CSV or YAML. No secrets.')}</p>
    </details>
    {error ? <p role="alert">{error}</p> : loading ? <p role="status">{t('同步中…', 'Syncing…')}</p> : !items.length ? <p className="room-empty">{t('还没有仓库发布资料。', 'Nothing published yet.')}</p>
      : items.map(file => {
        const key = `${file.projectId}/${file.name}`
        return <div className="room-file" key={key}>
          <button aria-expanded={selected === key} onClick={() => setSelected(selected === key ? '' : key)}>
            <FileText size={17} /><span><strong>{file.name}</strong><small>{file.projectCode} · {file.sizeBytes} B · {formatTimestamp(file.updatedAt, locale)}</small></span><ChevronDown size={14} />
          </button>
          {selected === key && <><ExchangePreview key={file.updatedAt} spaceId={space.id} file={file} />
            <button className="desk-link" onClick={() => onSelectNode(file.projectCode, file.runId)}>{t('查看来源回合', 'Inspect source')}<ArrowUpRight size={14} /></button></>}
        </div>
      })}
  </section>
}

function ConversationItem({ item, threads, parent, busy, managed, editable, edit, onOpenDecisions, onSelectNode, showFiles, onPreview, previewed }: {
  item: MissionMessage; threads: Map<string, MissionThread>; parent?: MissionMessage; busy: boolean; managed?: boolean; editable: boolean
  edit: (action: Intervention) => void; onOpenDecisions: Props['onOpenDecisions']; onSelectNode: Props['onSelectNode']; showFiles: () => void
  onPreview: (id: string) => void; previewed: boolean
}) {
  const { t, locale } = useLocale()
  const [expanded, setExpanded] = useState(false)
  const { from, author, target, peer } = route(item, threads, locale)
  const { origin, runId } = messageContext(item)
  const pending = item.state === 'pending'
  const short = shortBody(item)
  const role = headline(item, locale)
  const subject = messageTopic(item.topic, locale)
  const topic = subject && !short.startsWith(subject) && subject !== role && !/^(plan-aligned:|analysis-plan|[a-z_-]+-report|[A-Z]{3}-[A-Z0-9]+)/.test(subject)
  const receipt = deliveryNote(item, [...threads.values()], locale)
  const style = messageStyle(item)
  const mediation = messageMediation(item)
  const waiting = item.type === 'question' && pending && item.authorType === 'agent'
  return <li className="room-event" data-tone={pending ? 'wait' : item.authorType === 'human' ? 'human' : peer ? 'peer' : 'normal'}
    data-preview={previewed} onPointerEnter={() => onPreview(item.id)} onPointerLeave={() => onPreview('')}
    onFocus={() => onPreview(item.id)} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) onPreview('') }}>
    <span className="room-marker">{pending ? <CircleHelp size={16} /> : item.type === 'answer' ? <Check size={15} /> : <MessageCircle size={15} />}</span>
    <article>
      <header><strong>{author}</strong><ArrowRight size={13} /><strong>{target}</strong><span>{role}</span>
        <time dateTime={item.createdAt} title={formatTimestamp(item.createdAt, locale)}>{formatClock(new Date(item.createdAt))}</time></header>
      {parent && <blockquote><CornerDownRight size={13} />{shortBody(parent)}</blockquote>}
      {topic && <h3>{subject}</h3>}
      <p>{expanded ? item.body : short}</p>
      {!!mediation?.facts?.length && <ul className="room-facts">{mediation.facts.map((fact, i) => <li key={i}><code>{fact}</code></li>)}</ul>}
      <footer>
        {origin === 'proposal' && <small>{t('来自分析报告', 'From analysis')}</small>}
        {receipt && <small title={t('回执表示已进入该仓库结束的回合上下文，不代表对方认可或已执行。', 'A receipt means included in a completed turn, not agreement or execution.')}>{receipt}</small>}
        {mediation ? <small className="room-soft" title={t('协作核心把原文改写成白话，术语与路径原样列在要点里，原文可展开核对。', 'The collaboration core restated the message. Identifiers stay verbatim in the key points, and the original is one click away.')}>{t('已改写为白话', 'Restated plainly')}</small>
          : style?.removedCode && <small className="room-style" title={t('系统只删除代码、堆栈和日志，不改写原意。', 'Only code, stack traces and logs are removed; wording is never rewritten.')}>{t('已删代码/日志', 'Code removed')}</small>}
        {!mediation && !!style?.jargon?.length && <small className="room-style" title={t('这些词没有换成日常说法，因为自动改写可能改变原意。', 'These words were not auto-rewritten, because that could change the meaning.')}>
          {t(`仍有技术词：${style.jargon.slice(0, 3).join('、')}`, `Technical wording: ${style.jargon.slice(0, 3).join(', ')}`)}
        </small>}
        {short !== item.body && <button onClick={() => setExpanded(!expanded)}>{expanded ? t('收起', 'Collapse') : t('原文', 'Original')}</button>}
        {origin === 'exchange' && <button onClick={showFiles}>{t('查看资料', 'Files')}</button>}
        {from && runId && <button onClick={() => onSelectNode(from, runId)}>{t('来源回合', 'Source turn')}</button>}
        {pending && (item.type === 'escalation' || item.requiresHuman) && <button className="room-act" onClick={onOpenDecisions}>{t('处理裁决', 'Resolve')}</button>}
        {!managed && waiting && !item.requiresHuman && <button className="room-act" disabled={busy} onClick={() => edit({ kind: 'reply', messageId: item.id })}><Reply size={13} />{t('我来答复', 'Answer')}</button>}
        {mediation && <button onClick={() => setExpanded(!expanded)}>{expanded ? t('收起原文', 'Hide original') : t('原文', 'Original')}</button>}
        {mediation?.original && expanded && <blockquote className="room-original">{mediation.original}</blockquote>}
        {editable && <button disabled={busy} onClick={() => edit({ kind: 'direct', messageId: item.id })}>{t('引用并纠偏', 'Steer from this')}</button>}
      </footer>
    </article>
  </li>
}

function ReplyEditor({ intervention, item, threads, busy, onReply, onSent, snapshot }: Pick<Props, 'intervention' | 'busy' | 'onReply' | 'snapshot'> & {
  item?: MissionMessage; threads: Map<string, MissionThread>; onSent: () => void
}) {
  const { t, locale } = useLocale()
  const { active, close, discard, draft: { text }, save } = intervention
  const field = useRef<HTMLTextAreaElement>(null)
  useEffect(() => { field.current?.focus() }, [])
  const recipient = item && route(item, threads, locale).from
  const unavailable = !snapshot ? t('正在核对原问题…', 'Checking the original question…')
    : !item ? t('当前记录中找不到原问题，草稿已保留。', 'Original question unavailable. Draft retained.')
    : item.state !== 'pending' ? t('原问题已解决，草稿已保留，不会改发留言。', 'Already resolved. Your draft is kept and will not be sent as a note.')
    : item.requiresHuman || item.authorType !== 'agent' || item.type !== 'question' || !recipient
      ? t('原问题或接收方已变更，无法代答。', 'The question or recipient has changed. Reply disabled.') : ''
  const send = async (event: FormEvent) => {
    event.preventDefault()
    if (!text.trim() || busy || unavailable || !item || active?.kind !== 'reply' || item.id !== active.messageId) return
    if (await onReply(item.id, text.trim())) {
      discard()
      onSent()
    }
  }
  return <form className="room-editor reply-editor" onSubmit={event => void send(event)}>
    <header><strong>{recipient ? t(`答复提问仓库 · ${recipient}`, `Reply to ${recipient}`) : t('答复原问题', 'Reply to question')}</strong>
      <button type="button" className="desk-icon" disabled={busy} aria-label={t('关闭编辑', 'Close editor')} onClick={close}><X size={15} /></button></header>
    <small className="room-source-id">{t('原问题', 'Question')} · {active?.messageId}</small>
    {item && <blockquote>{shortBody(item)}</blockquote>}
    <textarea className="textarea" ref={field} rows={3} value={text} maxLength={800} readOnly={busy} required aria-label={t('介入内容', 'Intervention')}
      placeholder={t('说明决定、原因和下一步…', 'State the decision, reason and next step…')} onChange={event => save({ text: event.target.value })} />
    {unavailable && <p role="status" className="dir-alert">{unavailable}</p>}
    <footer><small>{t('只关闭原问题，不恢复调度、不开工。', 'Closes only this question. Does not resume or start work.')}</small>
      {text && <button className="desk-quiet" type="button" disabled={busy} onClick={discard}>{t('放弃草稿', 'Discard draft')}</button>}
      <button className="desk-primary" disabled={busy || !text.trim() || !!unavailable}>{t('发送答复', 'Send reply')}</button></footer>
  </form>
}

export function CollaborationRoom(props: Props) {
  const { snapshot, mission, space, busy, onControl, onReply, onSelectNode, onOpenDecisions, onOpenMessages, onNotify, intervention, onAction } = props
  const { t, locale } = useLocale()
  const [filter, setFilter] = useState<Filter>('all')
  const [selected, setSelected] = useState('')
  const [preview, setPreview] = useState('')
  const [recipient] = useTabState(`mission:${mission.id}:recipient`, 'ALL')
  const [limit, setLimit] = useState(25)
  const { select: setEdit, others } = intervention
  const edit = mission.managed ? undefined : intervention.active
  const filterBar = useRef<HTMLDivElement>(null)
  const editor = useRef<HTMLDivElement>(null)
  const feed = useMemo(() => publicMessages(snapshot), [snapshot])
  const byId = new Map(feed.map(item => [item.id, item]))
  const threads = new Map(snapshot?.threads.map(thread => [thread.id, thread]))
  const editable = mission.intent === 'build' && !isClosed(mission)
  const steerable = !mission.managed && (editable || snapshot?.delivery?.state === 'pending')
  const source = edit?.messageId ? byId.get(edit.messageId) : undefined
  const pinned = snapshot?.memory.filter(m => m.pinned && m.kind === 'decision' && m.state === 'confirmed' && m.source === 'human') ?? []
  const scoped = feed.filter(m => !selected || m.threadId === selected || m.toThreadId === selected || !m.toThreadId)
  const peer = scoped.filter(m => route(m, threads, locale).peer)
  const open = scoped.filter(m => m.state === 'pending')
  const decisions = scoped.filter(m => m.type === 'decision' || m.type === 'escalation' || ['hold', 'resume'].includes(messageContext(m).origin ?? ''))
  const filters: [Filter, string, MissionMessage[]][] = [['all', t('全部', 'All'), scoped], ['peer', t('仓库对话', 'Peer chat'), peer], ['open', t('待答复', 'Open'), open], ['decision', t('决策', 'Decisions'), decisions]]
  const list = filters.find(([key]) => key === filter)?.[2] ?? []
  const visible = list.slice(0, limit)
  const highlighted = visible.find(item => item.id === preview)
  const link = highlighted && route(highlighted, threads, locale)
  const showFilter = (key: Filter) => {
    setPreview('')
    setFilter(key)
    setLimit(25)
    requestAnimationFrame(() => filterBar.current?.scrollIntoView({ block: 'start' }))
  }
  const showFiles = () => showFilter('files')
  const returnToEditor = () => {
    editor.current?.scrollIntoView({ block: 'start' })
    editor.current?.querySelector('textarea')?.focus({ preventScroll: true })
  }
  const begin = (action: Intervention) => {
    setEdit(action)
    requestAnimationFrame(returnToEditor)
  }
  return <div className="desk-scroll room-scroll">
    <div className="room-content desk-enter">
      <header className="room-heading">
        <div><span className="desk-eyebrow"><Radio size={15} />{t('协作现场', 'Live collaboration')} · {mission.code}</span><h1>{t(mission.name, mission.nameEn || mission.name)}</h1></div>
        {steerable && !edit && <div>
          <button className="desk-outlined" disabled={busy} onClick={() => begin({ kind: 'direct' })}><Signpost size={16} />{t('调整方向', 'Set direction')}</button>
        </div>}
      </header>
      {!edit && <MissionDispatch mission={mission} snapshot={snapshot} busy={busy} onControl={onControl} onAction={onAction} />}
      {edit && <div key={interventionKey(edit)} ref={editor} className="room-intervention">
        {edit.kind === 'reply' ? <ReplyEditor intervention={intervention} snapshot={snapshot} item={source} threads={threads} busy={busy} onReply={onReply}
          onSent={() => { setFilter('all'); setSelected('') }} />
          : <DirectionEditor missionId={mission.id} threads={snapshot?.threads ?? []} item={source} busy={busy} onControl={onControl}
            requireReview={!editable} intervention={intervention} unavailable={!snapshot ? t('正在同步任务…', 'Syncing task…')
              : !steerable ? t('当前任务不能调整方向，草稿已保留。', 'This task cannot be steered now. Draft retained.')
              : edit.messageId && !source ? t('找不到引用消息，草稿已保留。', 'Referenced message unavailable. Draft retained.') : undefined} />}
      </div>}
      {!mission.managed && others.length > 0 && <div className="room-drafts"><small>{t('未发送草稿', 'Unsent drafts')}</small>
        {others.map(draft => <button key={interventionKey(draft)} className="desk-link" disabled={busy}
          onClick={() => begin(draft)}>
          {draft.kind === 'reply' ? t('继续答复', 'Resume reply') : t('继续调整方向', 'Resume direction')}
          {draft.messageId && <code>{draft.messageId}</code>}
        </button>)}
      </div>}
      {!!snapshot?.directions?.length && <DirectionReceipts directions={snapshot.directions} onInspect={onSelectNode} />}
      {!snapshot?.directions?.length && pinned.length > 0 && <div className="room-direction"><Signpost size={17} /><div><strong>{t('当前方向', 'Current direction')}</strong><p>{pinned[0].body || pinned[0].title}</p>
        {pinned.length > 1 && <details><summary>{t(`其他已确认决定 · ${pinned.length - 1}`, `Other confirmed decisions · ${pinned.length - 1}`)}</summary>{pinned.slice(1).map(m => <p key={m.id}>{m.body || m.title}</p>)}</details>}</div></div>}
      <div className="room-grid">
        <section className="room-panel">
          <header className="room-title"><MessagesSquare size={18} /><h2>{t('沟通记录', 'Discussion')}</h2>
            <button className="desk-link" onClick={onOpenMessages}>{t('全部消息', 'All messages')}<ArrowUpRight size={14} /></button></header>
          <div className="room-filters" ref={filterBar}>
            {filters.map(([key, label, items]) => <button key={key} aria-pressed={filter === key} onClick={() => showFilter(key)}>{label}<small>{items.length}</small></button>)}
            {space && mission.intent !== 'ask' && <button aria-pressed={filter === 'files'} onClick={showFiles}>{t('资料', 'Files')}</button>}
            {edit && <button className="desk-link" onClick={returnToEditor}>{edit.kind === 'reply' ? t('回到答复', 'Back to reply') : t('回到方向', 'Back to direction')}</button>}
          </div>
          {filter === 'files' ? <ExchangePanel {...props} /> : <>
            <div className="room-scope"><span>{snapshot?.hasEarlierMessages ? t('最近消息和未决问题 · 更早记录见全部消息', 'Recent updates + open issues · see All messages for history') : t('最新在前 · 仅公开交流', 'Newest first · public updates only')}</span>
              <select aria-label={t('筛选沟通仓库', 'Filter discussion by repo')} value={selected} onChange={e => { setSelected(e.target.value); setLimit(25) }}>
                <option value="">{t('全部仓库', 'All repos')}</option>{snapshot?.threads.map(thread => <option key={thread.id} value={thread.id}>{thread.projectCode}</option>)}
              </select>
            </div>
            {!list.length && <div className="room-empty">{filter === 'peer' ? t('当前范围还没有仓库直接发给另一个仓库的消息。接口提案和系统转发在「全部」中。', 'No direct agent messages here. System handoffs and proposed interfaces are under All.') : t('当前范围暂无消息。', 'No updates in this view.')}</div>}
            <ol className="room-timeline">{visible.map(item => <ConversationItem key={item.id} item={item} busy={busy}
              onPreview={setPreview} previewed={highlighted?.id === item.id}
              threads={threads} managed={mission.managed} editable={steerable} edit={begin} parent={byId.get(item.parentId ?? messageContext(item).referenceId ?? '')}
              onOpenDecisions={onOpenDecisions} onSelectNode={onSelectNode} showFiles={showFiles} />)}</ol>
            {list.length > limit && <button className="desk-configure" onClick={() => setLimit(limit + 25)}>{t('显示更多', 'Show more')}</button>}
          </>}
        </section>
        <div className="room-aside">
          <section className="room-panel"><header className="room-title"><GitBranch size={17} /><h2>{t('各仓在做什么', 'Repository activity')}</h2></header>
            {snapshot?.threads.map(thread => {
              const threadTurns = snapshot.turns.filter(turn => turn.threadId === thread.id)
              const run = threadTurns.find(turn => turn.state === 'running') ?? threadTurns.find(turn => turn.state === 'queued') ?? threadTurns[0]
              const project = props.projects.find(p => p.id === thread.projectId)
              const unanswered = feed.filter(m => m.state === 'pending' && m.type === 'question' && m.threadId === thread.id && m.authorType === 'agent')
              const role = !link?.peer ? undefined : link.from === thread.projectCode ? 'from' : link.to === thread.projectCode ? 'to' : undefined
              return <div key={thread.id} className="room-repo" data-endpoint={role} data-scope={selected === thread.id}
                data-recipient={!edit && recipient !== 'ALL' && recipient === thread.projectCode}>
                <header><button onClick={() => onSelectNode(thread.projectCode)}><strong>{thread.projectCode}</strong><ArrowUpRight size={14} /></button>
                  {role && <small className="room-endpoint">{role === 'from' ? t('发出', 'From') : t('发往', 'To')}</small>}
                  <span>{run ? `${plainTurn(run.turnKind, locale)} · ${plainState(run.state, locale)}` : thread.state === 'active' ? t('已分配', 'Assigned') : plainState(thread.state, locale)}</span></header>
                {unanswered.length > 0 ? <button className="room-wait" onClick={() => { setSelected(thread.id); showFilter('open') }}>
                  {t(`等 ${route(unanswered[0], threads, locale).target} 答复`, `Waiting for ${route(unanswered[0], threads, locale).target}`)} · {shortBody(unanswered[0])}</button>
                  : run && <p>{runSummary(run, locale)}</p>}
                {run && <RunFinalizationBadge run={run} />}
                <details><summary>{t('仓库与工作目录', 'Repository and worktree')}</summary>
                  {project && <CopyPath value={project.path} onNotify={onNotify} />}
                  {thread.worktree && <><small>{t('隔离工作区', 'Isolated worktree')}</small><CopyPath value={thread.worktree} onNotify={onNotify} /></>}
                </details>
                {!mission.managed && <button className="desk-link" onClick={() => props.onOpenRepoChat(thread.projectCode)}>{t('单独对话', 'Chat')}</button>}
              </div>
            })}
          </section>
          {space && mission.intent !== 'ask' && <button className="room-shortcut" onClick={showFiles}><FolderSync size={17} />{t('查看共享资料', 'Open shared files')}<ArrowRight size={15} /></button>}
          <p>{t('带入回合只代表已传递。确认来自仓库的明确回复，执行和测试按实际记录列出。', 'Delivery, explicit acknowledgement, work and tests are recorded separately.')}</p>
        </div>
      </div>
    </div>
  </div>
}
