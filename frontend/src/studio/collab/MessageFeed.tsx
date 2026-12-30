import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
import {
  Bot,
  Info,
  Loader2,
  Reply,
  Search,
  Send,
  Users,
  X,
} from 'lucide-react'
import { newStudioClientId, studioErrorText } from '../apiCore'
import { formatRelativeTime } from '../types'
import {
  CfEmpty,
  CfError,
  CfField,
  CfPill,
  type CfTone,
} from '../components/ui'
import { collabStore } from './collabStore'
import { useSuggestions } from './AssistanceProvider'
import { ReviewResult } from './TaskAssistance'
import {
  countUnreadMessages,
  filterMessages,
  findTask,
  isMessageUnread,
  messageAuthorLabel,
  messageFromKindLabel,
  messageKindLabel,
  messageRecipientLabel,
  messageStateLabel,
  participantRoleLabel,
  replyParentOf,
  runIsClosed,
  sortMessagesChronologically,
  validateOperatorMessageInput,
  type CollabMessage,
  type CollabParticipant,
  type CollabRun,
  type CollabTask,
} from './collabModel'
import type { CollabMessageTarget } from './collabApi'

const MESSAGE_KINDS = ['ask', 'reply', 'handoff', 'escalate', 'info', 'result']

function kindTone(kind: string): CfTone {
  if (kind === 'escalate' || kind === 'ask') return 'warn'
  if (kind === 'result' || kind === 'reply') return 'ok'
  if (kind === 'handoff') return 'info'
  return 'muted'
}

function fromTone(kind: string): CfTone {
  if (kind === 'operator') return 'info'
  if (kind === 'system') return 'muted'
  return 'ok'
}

function messageStateTone(state: string): CfTone {
  if (state === 'failed') return 'danger'
  if (state === 'queued') return 'warn'
  if (state === 'replied' || state === 'read') return 'ok'
  return 'muted'
}

function parseTargetKey(key: string): CollabMessageTarget {
  if (key === 'coordinator') return { kind: 'coordinator' }
  if (key === 'broadcast') return { kind: 'broadcast' }
  if (key.startsWith('session:')) {
    return { kind: 'session', sessionId: key.slice('session:'.length) }
  }
  return { kind: 'coordinator' }
}

interface Props {
  run: CollabRun
  participants: CollabParticipant[]
  messages: CollabMessage[]
  tasks: CollabTask[]
}

interface ReplySnapshot {
  targetKey: string
  kind: string
  deliver: boolean
  focus: HTMLElement | null
}

export default function MessageFeed({ run, participants, messages, tasks }: Props) {
  const assistance = useSuggestions()
  const [search, setSearch] = useState('')
  const [kindFilter, setKindFilter] = useState('')
  const [unreadOnly, setUnreadOnly] = useState(false)
  const [targetKey, setTargetKey] = useState('coordinator')
  const [kind, setKind] = useState('info')
  const [body, setBody] = useState('')
  const [deliver, setDeliver] = useState(true)
  const [replyTarget, setReplyTarget] = useState<CollabMessage | null>(null)
  const [replyAutoTargetKey, setReplyAutoTargetKey] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [errorDetail, setErrorDetail] = useState<string | null>(null)
  const logRef = useRef<HTMLDivElement | null>(null)
  const inputRef = useRef<HTMLTextAreaElement | null>(null)
  const pendingFocus = useRef<HTMLElement | null>(null)
  const stickRef = useRef(true)
  const replySnapshotRef = useRef<ReplySnapshot | null>(null)

  const closed = runIsClosed(run.state)
  const activeParticipants = useMemo(
    () => participants.filter((participant) => !participant.leftAt),
    [participants],
  )
  const sorted = useMemo(() => sortMessagesChronologically(messages), [messages])
  const unreadCount = useMemo(() => countUnreadMessages(sorted), [sorted])
  const filtered = useMemo(
    () =>
      filterMessages(
        sorted,
        {
          search,
          kind: kindFilter || undefined,
          unreadOnly,
        },
        participants,
      ),
    [sorted, search, kindFilter, unreadOnly, participants],
  )

  const lastKey = filtered.length > 0 ? filtered[filtered.length - 1]!.id : ''
  useEffect(() => {
    const el = logRef.current
    if (!el) return
    if (stickRef.current) el.scrollTop = el.scrollHeight
  }, [lastKey, filtered.length, unreadOnly])

  // The composer is disabled during a send. A frame callback can run before
  // React commits the enabled input and silently lose the next keystroke.
  useLayoutEffect(() => {
    const target = pendingFocus.current
    if (!target || busy) return
    pendingFocus.current = null
    if (target.isConnected && !target.matches(':disabled')) {
      target.focus({ preventScroll: !replyTarget })
    }
  })

  const target = parseTargetKey(targetKey)

  const targetLabelFor = (key: string): string => {
    const parsed = parseTargetKey(key)
    if (parsed.kind === 'broadcast') return '@broadcast · 所有参与者'
    if (parsed.kind === 'coordinator') {
      const coordinatorId = parsed.sessionId ?? run.coordinatorSessionId
      const coordinator = coordinatorId
        ? activeParticipants.find((participant) => participant.sessionId === coordinatorId)
        : null
      const name = coordinator
        ? coordinator.title || coordinator.agentName || coordinator.agentId || coordinator.sessionId
        : coordinatorId
      return name ? `@coordinator · ${name}` : '@coordinator · 共享收件箱'
    }
    const participant = activeParticipants.find(
      (item) => item.sessionId === parsed.sessionId,
    )
    const name = participant
      ? participant.title || participant.agentName || participant.agentId || participant.sessionId
      : parsed.sessionId
    return `@session · ${name || '未知会话'}`
  }

  const clearError = () => {
    if (error) setError(null)
    if (errorDetail) setErrorDetail(null)
  }

  const startReply = (message: CollabMessage) => {
    if (!replySnapshotRef.current) {
      replySnapshotRef.current = {
        targetKey,
        kind,
        deliver,
        focus: document.activeElement instanceof HTMLElement ? document.activeElement : null,
      }
    }
    const nextTargetKey = message.fromSessionId
      ? `session:${message.fromSessionId}`
      : message.fromKind === 'operator' &&
          message.toKind === 'session' &&
          message.toSessionId
        ? `session:${message.toSessionId}`
        : 'coordinator'
    pendingFocus.current = inputRef.current
    setReplyTarget(message)
    setKind('reply')
    setTargetKey(nextTargetKey)
    setReplyAutoTargetKey(
      nextTargetKey !== replySnapshotRef.current.targetKey ? nextTargetKey : null,
    )
    clearError()
  }

  const restoreReplySnapshot = (focusMode: 'opener' | 'composer') => {
    const snapshot = replySnapshotRef.current
    replySnapshotRef.current = null
    setReplyTarget(null)
    setReplyAutoTargetKey(null)
    if (snapshot) {
      setTargetKey(snapshot.targetKey)
      setKind(snapshot.kind)
      setDeliver(snapshot.deliver)
    } else if (kind === 'reply') {
      setKind('info')
    }
    const active = document.activeElement
    if (focusMode === 'opener') {
      pendingFocus.current = snapshot?.focus ?? null
    } else if (active === document.body || active?.closest('.cf-message-composer-inputrow')) {
      pendingFocus.current = inputRef.current
    }
  }

  const submit = async () => {
    if (busy) return
    if (closed) {
      setError('Run 已关闭，不能继续发送消息。')
      setErrorDetail(null)
      return
    }
    const validation = validateOperatorMessageInput({
      body,
      kind,
      toKind: target.kind,
      toSessionId: target.sessionId,
      replyTo: replyTarget?.id ?? null,
    })
    if (validation) {
      setError(validation)
      setErrorDetail(null)
      return
    }
    setBusy(true)
    setError(null)
    setErrorDetail(null)
    try {
      await collabStore.sendMessage(run.id, {
        kind,
        to: target,
        body: body.trim(),
        clientId: newStudioClientId('collab-msg'),
        ...(replyTarget ? { replyTo: replyTarget.id } : {}),
        ...(target.kind === 'broadcast' ? {} : { deliver }),
      })
      setBody('')
      restoreReplySnapshot('composer')
      stickRef.current = true
    } catch (caught) {
      setError('发送失败，正文和目标已保留。请重试。')
      setErrorDetail(studioErrorText(caught))
    } finally {
      setBusy(false)
    }
  }

  const onKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      if (event.nativeEvent.isComposing) return
      event.preventDefault()
      void submit()
    }
  }

  return (
    <div className="cf-messagefeed">
      <div className="cf-messagefeed-toolbar">
        <div className="cf-row-wrap">
          <label className="cf-search">
            <Search size={14} aria-hidden="true" />
            <span className="cf-sr-only">搜索消息</span>
            <input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="搜索消息正文、作者、目标、任务 ID…"
              aria-label="搜索消息"
            />
          </label>
          <label className="cf-filter">
            <span>类型</span>
            <select
              className="cf-select"
              value={kindFilter}
              onChange={(event) => setKindFilter(event.target.value)}
              aria-label="按消息类型筛选"
            >
              <option value="">全部类型</option>
              {MESSAGE_KINDS.map((item) => (
                <option key={item} value={item}>
                  {messageKindLabel(item)}
                </option>
              ))}
            </select>
          </label>
          <label className="cf-check">
            <input
              type="checkbox"
              checked={unreadOnly}
              onChange={(event) => setUnreadOnly(event.target.checked)}
            />
            只看我未读（{unreadCount}）
          </label>
        </div>
        <small className="cf-muted">
          共 {sorted.length} 条消息 · 我未读 {unreadCount} 条
          {filtered.length !== sorted.length ? ` · 筛选后 ${filtered.length} 条` : ''}
        </small>
      </div>

      <div
        className="cf-messages"
        ref={logRef}
        role="log"
        aria-label="协作 Run 消息时间线"
        aria-live="polite"
        tabIndex={0}
        onScroll={(event) => {
          const el = event.currentTarget
          stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 140
        }}
      >
        {filtered.length === 0 ? (
          <CfEmpty
            icon={<Info size={24} aria-hidden="true" />}
            title={sorted.length === 0 ? '暂无消息' : '没有符合条件的消息'}
            description={
              sorted.length === 0
                ? '在下方以操作员身份发送消息给协调者、指定会话或广播；Agent 与系统消息会实时出现在这里。'
                : '尝试清除搜索词、消息类型筛选或取消“只看我未读”。'
            }
          />
        ) : (
          filtered.map((message) => {
            const unread = isMessageUnread(message)
            const author = messageAuthorLabel(message, participants)
            const recipient = messageRecipientLabel(message, participants, run.coordinatorSessionId)
            const parent = replyParentOf(message, sorted)
            const task = findTask(tasks, message.taskId)
            const review = assistance?.reviews.find((item) => item.messageId === message.id)
            return (
              <article
                key={message.id}
                className={`cf-message cf-message--${message.fromKind} ${unread ? 'is-unread' : ''}`}
                aria-label={`${author} 的消息`}
              >
                <span className="cf-message-avatar" aria-hidden="true">
                  {message.fromKind === 'operator' ? (
                    <Users size={14} />
                  ) : message.fromKind === 'session' ? (
                    <Bot size={14} />
                  ) : (
                    <Info size={14} />
                  )}
                </span>
                <div className="cf-message-main">
                  <header className="cf-message-head">
                    <b>{author}</b>
                    <CfPill tone={fromTone(message.fromKind)}>
                      {messageFromKindLabel(message.fromKind)}
                    </CfPill>
                    <CfPill tone={kindTone(message.kind)}>{messageKindLabel(message.kind)}</CfPill>
                    <span className="cf-message-to" title={recipient}>
                      → {recipient}
                    </span>
                    <CfPill tone={messageStateTone(message.state)}>
                      {messageStateLabel(message.state)}
                    </CfPill>
                    {unread ? (
                      <CfPill tone="warn" title="需要操作员查看的入站消息">
                        我未读
                      </CfPill>
                    ) : null}
                    {message.hops > 0 ? (
                      <small className="cf-mono cf-muted">hops {message.hops}</small>
                    ) : null}
                    {task ? (
                      <small className="cf-muted" title={task.id}>
                        任务：{task.title}
                      </small>
                    ) : null}
                    <time className="cf-muted" title={message.createdAt}>
                      {formatRelativeTime(message.createdAt)}
                    </time>
                    <button
                      type="button"
                      className="cf-link-btn cf-message-reply"
                      onClick={() => startReply(message)}
                      disabled={busy || closed}
                      title="回复这条消息"
                    >
                      <Reply size={12} aria-hidden="true" />
                      回复
                    </button>
                  </header>
                  {parent ? (
                    <blockquote className="cf-message-quote">
                      <span>
                        回复 {messageAuthorLabel(parent, participants)}：
                      </span>
                      {parent.body.length > 180 ? `${parent.body.slice(0, 180)}…` : parent.body}
                    </blockquote>
                  ) : message.replyToMessageId ? (
                    <blockquote className="cf-message-quote">
                      回复引用：<code>{message.replyToMessageId}</code>
                    </blockquote>
                  ) : null}
                  <div className="cf-message-body">{message.body}</div>
                  {review && <ReviewResult review={review} canRepeat={!closed && run.state !== 'paused'} />}
                </div>
              </article>
            )
          })
        )}
      </div>

      <div className="cf-message-composer">
        {closed ? (
          <p className="cf-notice cf-notice--warn">Run 已关闭，消息输入已停用（历史消息仍可查看与搜索）。</p>
        ) : null}
        {replyTarget ? (
          <div className="cf-reply-banner">
            <div className="cf-reply-banner-text">
              <Reply size={13} aria-hidden="true" />
              <div className="cf-reply-banner-copy">
                <span>
                  引用 <b>{messageAuthorLabel(replyTarget, participants)}</b>：
                  {replyTarget.body.length > 120
                    ? `${replyTarget.body.slice(0, 120)}…`
                    : replyTarget.body}
                </span>
                <span className="cf-reply-banner-dest">
                  将发送给 <b>{targetLabelFor(targetKey)}</b>
                </span>
                {replyAutoTargetKey && targetKey === replyAutoTargetKey ? (
                  <small className="cf-reply-banner-note">
                    接收者已根据原消息自动切换，可手动修改；取消后恢复原目标。
                  </small>
                ) : null}
              </div>
            </div>
            <button
              type="button"
              className="icon"
              aria-label="取消回复并恢复原发送设置"
              title="取消回复并恢复原发送设置"
              disabled={busy}
              onClick={() => restoreReplySnapshot('opener')}
            >
              <X size={14} aria-hidden="true" />
            </button>
          </div>
        ) : null}
        <div className="cf-message-composer-row">
          <CfField label="发送给" className="cf-composer-target">
            <select
              className="cf-select"
              value={targetKey}
              onChange={(event) => {
                setTargetKey(event.target.value)
                clearError()
              }}
              disabled={busy || closed}
              aria-label="消息接收目标"
            >
              <option value="coordinator">
                @coordinator · 协调者
                {run.coordinatorSessionId ? `（${run.coordinatorSessionId}）` : '（无协调者→共享收件箱）'}
              </option>
              <option value="broadcast">@broadcast · 向所有参与者广播</option>
              {activeParticipants.map((participant) => (
                <option key={participant.sessionId} value={`session:${participant.sessionId}`}>
                  @session · {participant.title || participant.agentId || participant.sessionId} ·{' '}
                  {participantRoleLabel(participant.role)} · {participant.sessionId}
                </option>
              ))}
            </select>
          </CfField>
          <CfField label="消息类型" className="cf-composer-kind">
            <select
              className="cf-select"
              value={kind}
              onChange={(event) => {
                const next = event.target.value
                setKind(next)
                if (next !== 'reply') setReplyTarget(null)
                clearError()
              }}
              disabled={busy || closed || Boolean(replyTarget)}
              aria-label="消息类型"
            >
              {replyTarget ? (
                <option value="reply">回复（reply）</option>
              ) : (
                MESSAGE_KINDS.filter((item) => item !== 'reply').map((item) => (
                  <option key={item} value={item}>
                    {messageKindLabel(item)}（{item}）
                  </option>
                ))
              )}
            </select>
          </CfField>
          {target.kind !== 'broadcast' ? (
            <label className="cf-check cf-composer-deliver">
              <input
                type="checkbox"
                checked={deliver}
                onChange={(event) => {
                  setDeliver(event.target.checked)
                  clearError()
                }}
                disabled={busy || closed}
              />
              立即投递到目标会话
            </label>
          ) : (
            <small className="cf-muted cf-composer-deliver">
              广播默认只写入收件箱，不主动打断各 Agent
            </small>
          )}
        </div>
        <div className="cf-message-composer-inputrow">
          <textarea
            ref={inputRef}
            className="cf-textarea"
            value={body}
            onChange={(event) => {
              setBody(event.target.value)
              clearError()
            }}
            onKeyDown={onKeyDown}
            rows={3}
            placeholder={
              target.kind === 'broadcast'
                ? '向 Run 内所有参与者广播消息…'
                : target.kind === 'coordinator'
                  ? '发送给协调者（或 Run 共享收件箱）…'
                  : '发送给指定参与者会话…'
            }
            disabled={busy || closed}
            aria-label="操作员消息内容"
          />
          <button
            type="button"
            className="btn primary"
            onClick={() => void submit()}
            disabled={busy || closed || !body.trim()}
            title="发送消息（Ctrl+Enter）"
          >
            {busy ? (
              <Loader2 size={14} className="page-spin" aria-hidden="true" />
            ) : (
              <Send size={14} aria-hidden="true" />
            )}
            {busy ? '发送中…' : '发送消息'}
          </button>
        </div>
        <small className="cf-muted">Ctrl+Enter 发送 · 消息长度上限 16000 字符</small>
        <CfError summary={error} message={errorDetail} />
      </div>
    </div>
  )
}
