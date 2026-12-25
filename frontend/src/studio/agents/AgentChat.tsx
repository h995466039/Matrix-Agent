import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
import {
  AlertTriangle,
  Bot,
  CircleStop,
  Info,
  Loader2,
  Send,
  Terminal,
  Wrench,
} from 'lucide-react'
import { studioErrorText } from '../apiCore'
import { CfEmpty, CfError, CfPill, CfSpinner, type CfTone } from '../components/ui'
import type { AgentTiming } from './agentApi'
import {
  agentStateLabel,
  canSendAgentMessage,
  mergeAgentTimeline,
  type AgentEvent,
  type AgentMessage,
  type AgentSession,
  type AgentTimelineEntry,
  type TimelineSource,
} from './agentModel'

interface Props {
  session: AgentSession
  events: AgentEvent[]
  messages: AgentMessage[]
  agentName: string
  sending: boolean
  onSend: (body: string, timing: AgentTiming) => Promise<void>
  onInterrupt: () => void | Promise<void>
  interruptBusy?: boolean
  onOpenTerminal: () => void
}

function sourceTone(source: TimelineSource): CfTone {
  if (source === 'structured') return 'ok'
  if (source === 'pty') return 'warn'
  return 'muted'
}

function entryTime(value: string): string {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })
}

function messageStateLabel(state: string): string {
  switch (state) {
    case 'queued':
      return '排队中'
    case 'delivered':
      return '已送达'
    case 'applied':
      return '已应用'
    case 'failed':
      return '发送失败'
    default:
      return state
  }
}

function TimelineEntryView({ entry }: { entry: AgentTimelineEntry }) {
  const time = entryTime(entry.createdAt)
  if (entry.role === 'system' || entry.role === 'tool') {
    const icon =
      entry.kind === 'error' ? (
        <AlertTriangle size={13} aria-hidden="true" />
      ) : entry.kind === 'tool' ? (
        <Wrench size={13} aria-hidden="true" />
      ) : (
        <Info size={13} aria-hidden="true" />
      )
    return (
      <div
        className={`cf-timeline-system cf-timeline-system--${entry.kind} ${entry.kind === 'error' ? 'is-error' : ''}`}
        title={entry.createdAt}
      >
        {icon}
        <span className="cf-timeline-system-text">{entry.text}</span>
        {time ? <time className="cf-mono">{time}</time> : null}
      </div>
    )
  }
  if (entry.role === 'user') {
    return (
      <article className="cf-timeline-row cf-timeline-row--user" title={entry.createdAt}>
        <div className="cf-bubble cf-bubble--user">
          <header>
            <b>{entry.authorLabel}</b>
            {entry.messageState && entry.messageState !== 'delivered' ? (
              <CfPill tone={entry.messageState === 'failed' ? 'danger' : 'warn'}>
                {messageStateLabel(entry.messageState)}
              </CfPill>
            ) : null}
            {time ? <time className="cf-mono">{time}</time> : null}
          </header>
          <div className="cf-bubble-body">{entry.text}</div>
        </div>
      </article>
    )
  }
  const sourceLabel =
    entry.sourceLabel ||
    (entry.source === 'structured' ? '结构化输出' : entry.source === 'pty' ? 'PTY · 未结构化' : '来源未标注')
  return (
    <article
      className={`cf-timeline-row cf-timeline-row--assistant ${entry.unstructured ? 'is-unstructured' : ''}`}
      title={entry.createdAt}
    >
      <span className="cf-avatar" aria-hidden="true">
        <Bot size={14} />
      </span>
      <div className="cf-bubble cf-bubble--assistant">
        <header>
          <b>{entry.authorLabel}</b>
          <CfPill tone={sourceTone(entry.source)} title={`输出来源：${sourceLabel}`}>
            {sourceLabel}
          </CfPill>
          {entry.messageState && entry.messageState !== 'delivered' ? (
            <CfPill tone={entry.messageState === 'failed' ? 'danger' : 'warn'}>
              {messageStateLabel(entry.messageState)}
            </CfPill>
          ) : null}
          {time ? <time className="cf-mono">{time}</time> : null}
        </header>
        <div className={`cf-bubble-body ${entry.unstructured ? 'is-raw' : ''}`}>{entry.text}</div>
        {entry.unstructured ? (
          <p className="cf-bubble-note">
            输出未结构化，来自终端（PTY）。它可能包含终端控制字符或 TUI 画面；需要完整交互或复制请切换到“终端”视图。
          </p>
        ) : entry.source === 'unknown' ? (
          <p className="cf-bubble-note">
            来源未标注：适配器/后端没有声明这条输出是结构化还是 PTY 文本。
          </p>
        ) : null}
      </div>
    </article>
  )
}

export default function AgentChat({
  session,
  events,
  messages,
  agentName,
  sending,
  onSend,
  onInterrupt,
  interruptBusy = false,
  onOpenTerminal,
}: Props) {
  const [body, setBody] = useState('')
  const [timing, setTiming] = useState<AgentTiming>('auto')
  const [error, setError] = useState<string | null>(null)
  const [submitBusy, setSubmitBusy] = useState(false)
  const logRef = useRef<HTMLDivElement | null>(null)
  const stickRef = useRef(true)
  const inputRef = useRef<HTMLTextAreaElement | null>(null)

  const entries = useMemo(
    () => mergeAgentTimeline({ events, messages, agentName }),
    [events, messages, agentName],
  )
  const sendable = canSendAgentMessage(session.state)
  const running = session.state === 'running' || session.state === 'starting'
  const effectiveTiming: AgentTiming = running ? timing : 'auto'
  const busy = sending || submitBusy

  useEffect(() => {
    const el = logRef.current
    if (!el) return
    if (stickRef.current) {
      el.scrollTop = el.scrollHeight
    }
  }, [entries.length, session.state, entries[entries.length - 1]?.text])

  useEffect(() => {
    if (!running) setTiming('auto')
  }, [running])

  const submit = async () => {
    const text = body.trim()
    if (busy) return
    if (!text) {
      setError('消息内容不能为空。')
      return
    }
    if (text.length > 40000) {
      setError('消息内容不能超过 40000 字符。')
      return
    }
    setSubmitBusy(true)
    setError(null)
    try {
      await onSend(text, effectiveTiming)
      setBody('')
      window.setTimeout(() => inputRef.current?.focus(), 0)
    } catch (caught) {
      setError(studioErrorText(caught))
    } finally {
      setSubmitBusy(false)
    }
  }

  const onKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      if (event.nativeEvent.isComposing) return
      event.preventDefault()
      void submit()
    }
  }

  return (
    <div className="cf-chat">
      <div className="cf-chat-toolbar">
        <div className="cf-row-wrap">
          <CfPill tone="muted">Chat 时间线</CfPill>
          <small className="cf-muted">
            共 {entries.length} 条事件/消息 · 合并自会话事件与消息记录
          </small>
        </div>
        <button type="button" className="btn cf-btn-sm" onClick={onOpenTerminal}>
          <Terminal size={13} aria-hidden="true" />
          原始终端
        </button>
      </div>

      <div
        className="cf-timeline"
        ref={logRef}
        role="log"
        aria-label={`${agentName} 会话消息时间线`}
        aria-live="polite"
        tabIndex={0}
        onScroll={(event) => {
          const el = event.currentTarget
          stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 140
        }}
      >
        {session.error ? (
          <div className="cf-timeline-system cf-timeline-system--error is-error" role="alert">
            <AlertTriangle size={13} aria-hidden="true" />
            <span className="cf-timeline-system-text">会话错误：{session.error}</span>
          </div>
        ) : null}
        {entries.length === 0 ? (
          <CfEmpty
            icon={<Bot size={24} aria-hidden="true" />}
            title="暂无聊天记录"
            description="发送第一条消息开始对话，或切换到“终端”视图查看原始 PTY 输出。所有 PTY 输出都会明确标注为未结构化。"
          />
        ) : (
          entries.map((entry) => <TimelineEntryView key={entry.key} entry={entry} />)
        )}
        {running ? (
          <div className="cf-typing" role="status">
            <Loader2 size={13} className="page-spin" aria-hidden="true" />
            <span>Agent 正在运行（状态：{agentStateLabel(session.state)}）…</span>
          </div>
        ) : null}
      </div>

      <div className="cf-composer">
        {!sendable ? (
          <p className="cf-notice cf-notice--warn">
            会话当前状态为 {agentStateLabel(session.state)}，无法继续发送消息；可在顶部点击“重启”恢复会话或“关闭”结束记录。
          </p>
        ) : running ? (
          <p className="cf-composer-hint">
            Agent 正在运行：消息默认排队到下一轮；如需打断当前轮，可选择“立即插入（steer）”，或点击“中断”。
          </p>
        ) : (
          <p className="cf-composer-hint">
            Enter 发送 · Shift+Enter 换行。当前会话空闲，消息将立即投递。
          </p>
        )}
        <div className="cf-composer-row">
          <textarea
            ref={inputRef}
            className="cf-textarea cf-composer-input"
            value={body}
            onChange={(event) => setBody(event.target.value)}
            onKeyDown={onKeyDown}
            rows={3}
            placeholder={sendable ? `发送消息给 ${agentName}…` : '会话已结束，无法发送消息'}
            disabled={!sendable || busy}
            aria-label="消息内容"
          />
          <div className="cf-composer-side">
            {running ? (
              <label className="cf-composer-timing">
                <span>投递</span>
                <select
                  className="cf-select"
                  value={timing}
                  onChange={(event) => setTiming(event.target.value as AgentTiming)}
                  disabled={busy}
                  aria-label="运行中消息投递时机"
                >
                  <option value="auto">排队（auto）</option>
                  <option value="steer">立即插入（steer）</option>
                  <option value="after_turn">下一轮（after_turn）</option>
                </select>
              </label>
            ) : null}
            <button
              type="button"
              className="btn primary cf-send-btn"
              onClick={() => void submit()}
              disabled={!sendable || busy || !body.trim()}
            >
              {busy ? (
                <Loader2 size={14} className="page-spin" aria-hidden="true" />
              ) : (
                <Send size={14} aria-hidden="true" />
              )}
              {busy ? '发送中…' : '发送'}
            </button>
            {running ? (
              <button
                type="button"
                className="btn"
                onClick={() => void onInterrupt()}
                disabled={interruptBusy}
                title="向 Agent 发送中断（Ctrl+C / SIGINT）"
              >
                {interruptBusy ? (
                  <CfSpinner />
                ) : (
                  <CircleStop size={14} aria-hidden="true" />
                )}
                中断
              </button>
            ) : null}
          </div>
        </div>
        <CfError message={error} />
      </div>
    </div>
  )
}
