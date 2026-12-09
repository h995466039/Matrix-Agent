import {
  ArrowLeftRight,
  ArrowRight,
  ChevronDown,
  Clock,
  GitBranch,
  MessageSquare,
  Users,
  X,
} from 'lucide-react'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import type {
  Locale,
  MissionEdge,
  MissionMessage,
  MissionThread,
  Run,
} from '../types'
import { formatClock, formatTimestamp } from '../utils'

export const MESSAGE_TYPE_LABEL: Record<MissionMessage['type'], [string, string]> = {
  handoff: ['交接', 'Handoff'],
  question: ['提问', 'Question'],
  answer: ['回答', 'Answer'],
  decision: ['裁决', 'Decision'],
  note: ['说明', 'Note'],
  escalation: ['升级', 'Escalation'],
}

const MESSAGE_TYPE_ORDER: MissionMessage['type'][] = [
  'handoff',
  'question',
  'answer',
  'decision',
  'note',
  'escalation',
]

const AUTHOR_TYPE_LABEL: Record<MissionMessage['authorType'], [string, string]> = {
  agent: ['代理', 'Agent'],
  human: ['人工', 'Human'],
  system: ['系统', 'System'],
}

const HUMAN_LANE_KEY = '__human__'
const BROADCAST_LANE_KEY = '__broadcast__'

interface Lane {
  key: string
  code: string
  role: string
  kind: 'project' | 'human' | 'broadcast'
  state?: MissionThread['state']
}

interface MessageTiming {
  index: number
  deltaMs: number | null
  previous?: MissionMessage
}

interface FlowRow {
  message: MissionMessage
  authorLane: Lane
  targetLane: Lane
  timing: MessageTiming | undefined
}

interface CollaborationFlowProps {
  /** Messages after the thread filter is applied. */
  messages: MissionMessage[]
  /** All mission messages, used for the summary and sequence numbering. */
  allMessages?: MissionMessage[]
  threads: MissionThread[]
  edges: MissionEdge[]
  runs: Run[]
  locale: Locale
  t: (zh: string, en: string) => string
  onOpenRun: (runId: string) => void
  onClearFilter?: () => void
}

function parseTimestamp(value: string | undefined) {
  if (!value) return null
  const time = new Date(value).getTime()
  return Number.isFinite(time) ? time : null
}

function sortMessages(messages: MissionMessage[]) {
  return [...messages].sort((left, right) => {
    const leftTime = parseTimestamp(left.createdAt)
    const rightTime = parseTimestamp(right.createdAt)
    if (leftTime === null && rightTime !== null) return -1
    if (leftTime !== null && rightTime === null) return 1
    if (leftTime !== null && rightTime !== null && leftTime !== rightTime) {
      return leftTime - rightTime
    }
    return left.seq - right.seq
  })
}

function compactBody(body: string, limit: number) {
  const flat = body.replace(/\s+/g, ' ').trim()
  if (flat.length <= limit) return flat
  return `${flat.slice(0, Math.max(1, limit - 1))}…`
}

/** The topic is the one-line headline both the next agent and a human scan. */
function messageHeadline(message: MissionMessage, limit: number) {
  return compactBody(message.topic || message.body, limit)
}

function formatDuration(ms: number, locale: Locale) {
  const totalSeconds = Math.max(0, Math.round(ms / 1000))
  const days = Math.floor(totalSeconds / 86400)
  const hours = Math.floor((totalSeconds % 86400) / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  const zh = locale === 'zh'
  if (days) {
    return `${days}${zh ? '天' : 'd'}${hours ? ` ${hours}${zh ? '小时' : 'h'}` : ''}`
  }
  if (hours) {
    return `${hours}${zh ? '小时' : 'h'}${minutes ? ` ${minutes}${zh ? '分' : 'm'}` : ''}`
  }
  if (minutes) {
    return `${minutes}${zh ? '分' : 'm'}${seconds ? ` ${seconds}${zh ? '秒' : 's'}` : ''}`
  }
  return `${seconds}${zh ? '秒' : 's'}`
}

function formatMessageClock(value: string) {
  const time = parseTimestamp(value)
  return time === null ? '—' : formatClock(new Date(time))
}

function messageTypeLabel(type: MissionMessage['type'], t: CollaborationFlowProps['t']) {
  const labels = MESSAGE_TYPE_LABEL[type] ?? [type, type]
  return t(labels[0], labels[1])
}

function authorTypeLabel(type: MissionMessage['authorType'], t: CollaborationFlowProps['t']) {
  const labels = AUTHOR_TYPE_LABEL[type] ?? [type, type]
  return t(labels[0], labels[1])
}

function sequenceLabel(index: number) {
  return `#${String(index + 1).padStart(2, '0')}`
}

/**
 * Agent messages carry the destination in `toThreadId` (sometimes as a project
 * code). Human decisions from the inbox only carry the thread they belong to,
 * which is the recipient in practice; an empty thread means a broadcast.
 */
function messageTargetRef(message: MissionMessage) {
  return message.toThreadId || (message.authorType === 'human' ? message.threadId : undefined)
}

interface HandoffExtrasProps {
  edge?: MissionEdge
  run?: Run
  t: CollaborationFlowProps['t']
  onOpenRun: (runId: string) => void
  sourceTestId?: string
}

function HandoffExtras({
  edge,
  run,
  t,
  onOpenRun,
  sourceTestId,
}: HandoffExtrasProps) {
  if (!edge?.handoffTitle && !edge?.handoffChecksum && !run) return null
  return (
    <div className="relay-handoff" data-testid="relay-handoff-meta">
      <GitBranch size={12} aria-hidden="true" />
      {edge?.handoffTitle ? <strong>{edge.handoffTitle}</strong> : null}
      {edge?.handoffChecksum ? (
        <span className="mono">{edge.handoffChecksum.slice(0, 12)}…</span>
      ) : null}
      {run ? (
        <button
          type="button"
          className="text-button"
          data-testid={sourceTestId}
          onClick={() => onOpenRun(run.id)}
        >
          {t('查看来源运行', 'Open source run')}
        </button>
      ) : null}
    </div>
  )
}

export function CollaborationFlow({
  messages,
  allMessages = messages,
  threads,
  edges,
  runs,
  locale,
  t,
  onOpenRun,
  onClearFilter,
}: CollaborationFlowProps) {
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [bodyExpanded, setBodyExpanded] = useState(false)
  const [expandedLogIds, setExpandedLogIds] = useState<Set<string>>(() => new Set())
  const detailId = useId()
  const logDisclosureId = useId()
  const detailRef = useRef<HTMLElement>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)

  const chronological = useMemo(() => sortMessages(allMessages), [allMessages])
  const sortedMessages = useMemo(() => sortMessages(messages), [messages])
  const projectCodeByRef = useMemo(() => {
    const map = new Map<string, string>()
    threads.forEach((thread) => {
      map.set(thread.id, thread.projectCode)
      map.set(thread.id.toLowerCase(), thread.projectCode)
      map.set(thread.projectCode.toLowerCase(), thread.projectCode)
    })
    return map
  }, [threads])
  const projectRefs = useMemo(
    () =>
      new Set(
        threads.flatMap((thread) => [
          thread.id,
          thread.id.toLowerCase(),
          thread.projectCode,
          thread.projectCode.toLowerCase(),
        ]),
      ),
    [threads],
  )

  const timingById = useMemo(() => {
    const next = new Map<string, MessageTiming>()
    chronological.forEach((message, index) => {
      const previous = index > 0 ? chronological[index - 1] : undefined
      const time = parseTimestamp(message.createdAt)
      const previousTime = previous ? parseTimestamp(previous.createdAt) : null
      next.set(message.id, {
        index,
        deltaMs:
          time !== null && previousTime !== null ? Math.max(0, time - previousTime) : null,
        previous,
      })
    })
    return next
  }, [chronological])

  const summary = useMemo(() => {
    let exchanges = 0
    let handoffs = 0
    let untimed = 0
    let firstAt: number | null = null
    let lastAt: number | null = null
    const participants = new Set(threads.map((thread) => thread.projectCode))
    const pairCounts = new Map<string, number>()

    chronological.forEach((message) => {
      const time = parseTimestamp(message.createdAt)
      if (time !== null) {
        if (firstAt === null || time < firstAt) firstAt = time
        if (lastAt === null || time > lastAt) lastAt = time
      } else {
        untimed += 1
      }
      if (message.type === 'handoff') handoffs += 1

      const authorCode =
        message.authorType === 'human'
          ? null
          : message.threadId
            ? projectCodeByRef.get(message.threadId) ??
              projectCodeByRef.get(message.threadId.toLowerCase()) ??
              null
            : null
      const targetRef = messageTargetRef(message)
      const targetCode =
        message.toProjectCode ||
        (targetRef
          ? projectCodeByRef.get(targetRef) ??
            projectCodeByRef.get(targetRef.toLowerCase()) ??
            null
          : null)
      if (authorCode) participants.add(authorCode)
      if (targetCode) participants.add(targetCode)
      if (authorCode && targetCode && authorCode !== targetCode) {
        exchanges += 1
        const pair = `${authorCode} → ${targetCode}`
        pairCounts.set(pair, (pairCounts.get(pair) ?? 0) + 1)
      }
    })

    return {
      exchanges,
      handoffs,
      untimed,
      participants: participants.size,
      firstAt,
      lastAt,
      spanMs:
        firstAt !== null && lastAt !== null ? Math.max(0, lastAt - firstAt) : null,
      pairs: [...pairCounts.entries()].sort(
        (left, right) => right[1] - left[1] || left[0].localeCompare(right[0]),
      ),
    }
  }, [chronological, projectCodeByRef, threads])

  const lanes = useMemo<Lane[]>(() => {
    const next: Lane[] = threads.map((thread) => ({
      key: thread.id,
      code: thread.projectCode,
      role: thread.role,
      kind: 'project',
      state: thread.state,
    }))
    const hasHumanLane = allMessages.some(
      (message) =>
        message.authorType === 'human' ||
        !message.threadId ||
        !projectRefs.has(message.threadId),
    )
    if (hasHumanLane) {
      next.push({
        key: HUMAN_LANE_KEY,
        code: t('人工', 'HUMAN'),
        role: t('操作员 / 系统', 'Operator / system'),
        kind: 'human',
      })
    }
    const hasBroadcastLane = allMessages.some((message) => {
      const targetRef = messageTargetRef(message)
      if (!targetRef) return true
      if (projectRefs.has(targetRef)) return false
      if (message.toProjectCode && projectRefs.has(message.toProjectCode)) return false
      return true
    })
    if (hasBroadcastLane) {
      next.push({
        key: BROADCAST_LANE_KEY,
        code: t('广播', 'ALL'),
        role: t('广播到所有线程', 'Broadcast to all threads'),
        kind: 'broadcast',
      })
    }
    return next
  }, [threads, allMessages, projectRefs, t])

  const lanePositions = useMemo(
    () =>
      new Map(
        lanes.map((lane, index) => [
          lane.key,
          lanes.length ? ((index + 0.5) / lanes.length) * 100 : 50,
        ] as const),
      ),
    [lanes],
  )

  const rows = useMemo<FlowRow[]>(() => {
    const laneByKey = new Map(lanes.map((lane) => [lane.key, lane] as const))
    const laneByCode = new Map(
      lanes
        .filter((lane) => lane.kind === 'project')
        .map((lane) => [lane.code.toLowerCase(), lane] as const),
    )
    return sortedMessages.flatMap((message) => {
      const authorLane =
        message.authorType === 'human'
          ? laneByKey.get(HUMAN_LANE_KEY)
          : (message.threadId
              ? laneByKey.get(message.threadId) ??
                laneByCode.get(message.threadId.toLowerCase())
              : undefined) ?? laneByKey.get(HUMAN_LANE_KEY)
      const targetRef = messageTargetRef(message)
      const targetLane =
        (targetRef
          ? laneByKey.get(targetRef) ?? laneByCode.get(targetRef.toLowerCase())
          : undefined) ??
        (message.toProjectCode
          ? laneByCode.get(message.toProjectCode.toLowerCase())
          : undefined) ??
        laneByKey.get(BROADCAST_LANE_KEY)
      if (!authorLane || !targetLane) return []
      return [
        {
          message,
          authorLane,
          targetLane,
          timing: timingById.get(message.id),
        },
      ]
    })
  }, [sortedMessages, lanes, timingById])

  const presentTypes = useMemo(
    () =>
      MESSAGE_TYPE_ORDER.filter((type) =>
        sortedMessages.some((message) => message.type === type),
      ),
    [sortedMessages],
  )

  const selectedRow = useMemo(
    () => rows.find((row) => row.message.id === selectedId) ?? null,
    [rows, selectedId],
  )
  const selectedTiming = selectedRow?.timing
  const selectedDelta = selectedTiming?.deltaMs ?? null
  const selectedIsLong = (selectedRow?.message.body.length ?? 0) > 320
  const selectedPreviousNumber = selectedTiming?.previous
    ? (timingById.get(selectedTiming.previous.id)?.index ?? -1) + 1
    : null
  const selectedHandoffEdge = selectedRow
    ? edges.find(
        (edge) =>
          edge.id === selectedRow.message.topic ||
          (!!selectedRow.message.artifactId &&
            edge.handoffArtifactId === selectedRow.message.artifactId),
      )
    : undefined
  const selectedHandoffRun =
    selectedRow?.message.artifactId
      ? runs.find((run) => run.handoffArtifactId === selectedRow.message.artifactId)
      : undefined

  useEffect(() => {
    if (selectedId && !sortedMessages.some((message) => message.id === selectedId)) {
      setSelectedId(null)
      setBodyExpanded(false)
    }
  }, [selectedId, sortedMessages])

  useEffect(() => {
    if (!selectedId) return
    const node = detailRef.current
    if (!node) return
    const frame = window.requestAnimationFrame(() => {
      node.focus({ preventScroll: true })
      node.scrollIntoView({ block: 'nearest' })
    })
    return () => window.cancelAnimationFrame(frame)
  }, [selectedId])

  const closeDetail = (restoreFocus = true) => {
    setSelectedId(null)
    setBodyExpanded(false)
    if (restoreFocus) triggerRef.current?.focus()
  }

  const toggleLogDisclosure = (messageId: string) => {
    setExpandedLogIds((current) => {
      const next = new Set(current)
      if (next.has(messageId)) next.delete(messageId)
      else next.add(messageId)
      return next
    })
  }

  const handoffEdgeFor = (message: MissionMessage) =>
    edges.find(
      (edge) =>
        edge.id === message.topic ||
        (!!message.artifactId && edge.handoffArtifactId === message.artifactId),
    )
  const handoffRunFor = (message: MissionMessage) =>
    message.artifactId
      ? runs.find((run) => run.handoffArtifactId === message.artifactId)
      : undefined

  const isFilteredEmpty = rows.length === 0 && chronological.length > 0
  const untimedNote =
    summary.untimed > 0
      ? t(
          `${summary.untimed} 条消息没有时间戳`,
          `${summary.untimed} messages have no timestamp`,
        )
      : ''
  const spanTitle =
    summary.firstAt !== null && summary.lastAt !== null
      ? `${formatTimestamp(new Date(summary.firstAt).toISOString(), locale)} → ${formatTimestamp(
          new Date(summary.lastAt).toISOString(),
          locale,
        )}${untimedNote ? ` · ${untimedNote}` : ''}`
      : untimedNote || undefined

  const summaryCards = [
    {
      key: 'messages',
      label: t('消息', 'Messages'),
      value: String(chronological.length),
      icon: <MessageSquare size={13} aria-hidden="true" />,
      tone: '',
      title: t('此任务的全部消息', 'All messages in this mission'),
    },
    {
      key: 'exchanges',
      label: t('项目往来', 'Exchanges'),
      value: String(summary.exchanges),
      icon: <ArrowLeftRight size={13} aria-hidden="true" />,
      tone: 'relay-tone-answer',
      title: t(
        '项目之间发出的定向消息数',
        'Messages sent from one project to a different project',
      ),
    },
    {
      key: 'participants',
      label: t('参与者', 'Participants'),
      value: String(summary.participants),
      icon: <Users size={13} aria-hidden="true" />,
      tone: 'relay-tone-decision',
      title: t(
        '参与此协作任务的项目数',
        'Projects participating in this mission',
      ),
    },
    {
      key: 'span',
      label: t('时间跨度', 'Elapsed'),
      value: summary.spanMs === null ? '—' : formatDuration(summary.spanMs, locale),
      icon: <Clock size={13} aria-hidden="true" />,
      tone: 'relay-tone-question',
      title: spanTitle,
    },
    {
      key: 'handoffs',
      label: t('交接', 'Handoffs'),
      value: String(summary.handoffs),
      icon: <GitBranch size={13} aria-hidden="true" />,
      tone: 'relay-tone-handoff',
      title: t('handoff 类型消息数', 'Messages of type handoff'),
    },
  ]

  return (
    <div className="relay-flow">
      <div
        className="relay-summary"
        role="group"
        aria-label={t('协作摘要', 'Collaboration summary')}
        data-testid="relay-summary"
      >
        {summaryCards.map((card) => (
          <div
            key={card.key}
            className={`relay-summary__card ${card.tone}`.trim()}
            data-testid={`relay-summary-${card.key}`}
            title={card.title}
          >
            <span className="relay-summary__icon">{card.icon}</span>
            <span className="relay-summary__value">{card.value}</span>
            <span className="relay-summary__label">{card.label}</span>
          </div>
        ))}
      </div>

      <div className="relay-pair-counts" data-testid="relay-exchange-counts">
        <span className="mono-label">{t('项目对沟通', 'Project pairs')}</span>
        {summary.pairs.length > 0 ? (
          summary.pairs.map(([pair, count]) => (
            <span className="relay-pair" key={pair}>
              <span className="relay-pair__route">{pair}</span>
              <strong className="mono">{count}</strong>
            </span>
          ))
        ) : (
          <span className="relay-pair-counts__empty">
            {t('尚无跨项目消息', 'No cross-project messages yet')}
          </span>
        )}
      </div>

      {rows.length === 0 ? (
        <div className="relay-empty" role="status" data-testid="relay-empty">
          <MessageSquare size={20} aria-hidden="true" />
          <strong>
            {isFilteredEmpty
              ? t('此筛选下没有消息', 'No messages in this filter')
              : t('还没有协作消息', 'No messages yet')}
          </strong>
          <p>
            {isFilteredEmpty
              ? t(
                  '切换到“全部线程”查看完整的交互顺序。',
                  'Switch to “All threads” to see the full interaction.',
                )
              : t(
                  '派发一个回合并在 outbox 中产出 handoff 或问题。',
                  'Dispatch a turn and produce a handoff or question in its outbox.',
                )}
          </p>
          {isFilteredEmpty && onClearFilter ? (
            <button
              type="button"
              className="button button--secondary button--sm"
              onClick={onClearFilter}
            >
              {t('查看全部线程', 'Show all threads')}
            </button>
          ) : null}
        </div>
      ) : (
        <>
          <div className="relay-flow__stage">
            <div className="relay-seq">
              <div className="relay-seq__bar">
                <div className="relay-seq__bar-title">
                  <span className="mono-label">{t('交互顺序', 'Interaction sequence')}</span>
                  <span className="relay-seq__count">
                    {t(`${rows.length} 条消息`, `${rows.length} messages`)}
                  </span>
                </div>
                <div
                  className="relay-seq__legend"
                  aria-label={t('消息类型图例', 'Message type legend')}
                  data-testid="relay-legend"
                >
                  {presentTypes.map((type) => (
                    <span key={type} className={`relay-legend__item relay-tone-${type}`}>
                      <span className="relay-legend__dot" aria-hidden="true" />
                      {messageTypeLabel(type, t)}
                    </span>
                  ))}
                </div>
              </div>

              <div
                className="relay-seq__scroller"
                role="region"
                aria-label={t('项目消息顺序图，可滚动', 'Project message sequence, scrollable')}
                tabIndex={0}
                data-testid="relay-sequence"
              >
                <div
                  className="relay-seq__canvas"
                  style={{ minWidth: `${80 + lanes.length * 84}px` }}
                >
                  <div className="relay-seq__head">
                    <div className="relay-seq__gutter relay-seq__gutter--head">
                      <span className="mono-label">{t('序号 / 时间', 'Seq / time')}</span>
                    </div>
                    <div
                      className="relay-seq__lane-heads"
                      style={{ '--lane-count': lanes.length } as CSSProperties}
                    >
                      {lanes.map((lane) => (
                        <div
                          key={lane.key}
                          className={`relay-seq__lane-head relay-seq__lane-head--${lane.kind}`}
                          data-testid="relay-lane"
                          data-lane-key={lane.key}
                          data-project-code={lane.code}
                          title={`${lane.code} · ${lane.role}`}
                        >
                          <span className="relay-seq__lane-code">{lane.code}</span>
                          <span className="relay-seq__lane-role">{lane.role}</span>
                          {lane.state ? (
                            <span
                              className={`relay-seq__lane-state is-${lane.state}`}
                              aria-hidden="true"
                            />
                          ) : null}
                        </div>
                      ))}
                    </div>
                  </div>

                  <div
                    className="relay-seq__rows"
                    role="list"
                    aria-label={t('按时间排序的消息', 'Messages in chronological order')}
                  >
                    {rows.map(({ message, authorLane, targetLane, timing }) => {
                      const type = messageTypeLabel(message.type, t)
                      const isSelected = message.id === selectedId
                      const from = lanePositions.get(authorLane.key) ?? 50
                      const to = lanePositions.get(targetLane.key) ?? 50
                      const reverse = to < from
                      const self = Math.abs(to - from) < 0.01
                      const midpoint = (from + to) / 2
                      const labelAlign =
                        midpoint < 36
                          ? 'is-label-start'
                          : midpoint > 64
                            ? 'is-label-end'
                            : ''
                      const clock = formatMessageClock(message.createdAt)
                      const delta = timing?.deltaMs ?? null
                      const sequence = (timing?.index ?? 0) + 1
                      const recipientText =
                        targetLane.kind === 'broadcast'
                          ? t('广播', 'Broadcast')
                          : targetLane.code
                      const authorText = message.authorName || authorLane.code
                      const fullTime = formatTimestamp(message.createdAt, locale)
                      const deltaText =
                        delta === null ? '—' : `+${formatDuration(delta, locale)}`
                      const arrowStyle: CSSProperties = self
                        ? { left: `calc(${from}% - 18px)`, width: '36px' }
                        : {
                            left: `${Math.min(from, to)}%`,
                            width: `${Math.max(0.5, Math.abs(to - from))}%`,
                          }

                      return (
                        <div
                          key={message.id}
                          className="relay-seq__row"
                          role="listitem"
                          data-testid="relay-sequence-row"
                          data-message-id={message.id}
                        >
                          <div className="relay-seq__row-meta">
                            <span className="relay-seq__seq">{sequenceLabel(sequence - 1)}</span>
                            <time
                              dateTime={message.createdAt || undefined}
                              title={message.createdAt || undefined}
                            >
                              {clock}
                            </time>
                            <span
                              className="relay-seq__delta"
                              title={
                                delta === null
                                  ? t('首条消息', 'First message')
                                  : t(
                                      `距上一条 +${formatDuration(delta, locale)}`,
                                      `+${formatDuration(delta, locale)} after previous`,
                                    )
                              }
                            >
                              {deltaText}
                            </span>
                          </div>
                          <button
                            type="button"
                            className={`relay-seq__row-flow relay-tone-${message.type} ${
                              isSelected ? 'is-selected' : ''
                            } ${reverse ? 'is-reverse' : ''}`.trim()}
                            onClick={(event) => {
                              triggerRef.current = event.currentTarget
                              setSelectedId(message.id)
                              setBodyExpanded(false)
                            }}
                            aria-label={t(
                              `${type}：${authorLane.code} ${authorText} → ${recipientText}，${fullTime}，${
                                delta === null
                                  ? '首条消息'
                                  : `距上一条 +${formatDuration(delta, locale)}`
                              }`,
                              `${type}: ${authorLane.code} ${authorText} → ${recipientText}, ${fullTime}, ${
                                delta === null
                                  ? 'first message'
                                  : `+${formatDuration(delta, locale)} after previous`
                              }`,
                            )}
                            aria-expanded={isSelected}
                            aria-controls={isSelected ? detailId : undefined}
                            data-testid="relay-arrow"
                            data-message-id={message.id}
                            data-message-type={message.type}
                            data-from-lane={authorLane.key}
                            data-to-lane={targetLane.key}
                          >
                            {lanes.map((lane) => (
                              <span
                                key={lane.key}
                                className={`relay-seq__lifeline ${
                                  lane.kind === 'project'
                                    ? ''
                                    : `relay-seq__lifeline--${lane.kind}`
                                }`.trim()}
                                style={{ left: `${lanePositions.get(lane.key) ?? 50}%` }}
                                aria-hidden="true"
                              />
                            ))}
                            <span
                              className={`relay-seq__arrow ${
                                reverse ? 'is-reverse' : ''
                              } ${self ? 'is-self' : ''} ${labelAlign}`.trim()}
                              style={arrowStyle}
                              aria-hidden="true"
                            >
                              <span className="relay-seq__arrow-line" />
                              <span className="relay-seq__arrow-label">
                                <span className="relay-seq__label-type">{type}</span>
                                <span className="relay-seq__label-target">
                                  <ArrowRight size={9} aria-hidden="true" />
                                  {recipientText}
                                </span>
                                <span className="relay-seq__label-snippet">
                                  {messageHeadline(message, 34)}
                                </span>
                                <time className="relay-seq__label-time">{clock}</time>
                              </span>
                            </span>
                          </button>
                        </div>
                      )
                    })}
                  </div>
                </div>
              </div>
            </div>
            <p className="relay-seq__mobile-hint" data-testid="relay-mobile-hint">
              {t(
                '小屏已切换为下方消息记录。',
                'The sequence diagram collapses into the message log below on small screens.',
              )}
            </p>
          </div>

          {selectedRow ? (
            <section
              ref={detailRef}
              id={detailId}
              className={`relay-detail relay-tone-${selectedRow.message.type}`}
              role="region"
              aria-labelledby={`${detailId}-title`}
              tabIndex={-1}
              data-testid="relay-detail"
              data-message-id={selectedRow.message.id}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  event.stopPropagation()
                  closeDetail()
                }
              }}
            >
              <header className="relay-detail__head">
                <div className="relay-detail__head-copy">
                  <span className="mono-label">
                    {t('消息详情', 'Message detail')} ·{' '}
                    {sequenceLabel((selectedTiming?.index ?? 0))}
                  </span>
                  <h3 id={`${detailId}-title`}>
                    <span className="relay-detail__type">
                      {messageTypeLabel(selectedRow.message.type, t)}
                    </span>
                    <span>{selectedRow.authorLane.code}</span>
                    <ArrowRight size={13} aria-hidden="true" />
                    <span>
                      {selectedRow.targetLane.kind === 'broadcast'
                        ? t('广播', 'Broadcast')
                        : selectedRow.targetLane.code}
                    </span>
                  </h3>
                </div>
                <button
                  type="button"
                  className="icon-button"
                  onClick={() => closeDetail()}
                  aria-label={t('关闭消息详情', 'Close message detail')}
                  data-testid="relay-detail-close"
                >
                  <X size={14} />
                </button>
              </header>

              <dl className="relay-detail__meta">
                <div>
                  <dt>{t('作者', 'Author')}</dt>
                  <dd>
                    {selectedRow.authorLane.code} · {selectedRow.message.authorName} ·{' '}
                    {authorTypeLabel(selectedRow.message.authorType, t)}
                  </dd>
                </div>
                <div>
                  <dt>{t('接收方', 'Recipient')}</dt>
                  <dd>
                    {selectedRow.targetLane.kind === 'broadcast'
                      ? t('广播到所有线程', 'Broadcast to all threads')
                      : `${selectedRow.targetLane.code} · ${selectedRow.targetLane.role}`}
                  </dd>
                </div>
                <div>
                  <dt>{t('类型', 'Type')}</dt>
                  <dd>{messageTypeLabel(selectedRow.message.type, t)}</dd>
                </div>
                <div>
                  <dt>{t('时间', 'Timestamp')}</dt>
                  <dd>
                    <time
                      dateTime={selectedRow.message.createdAt || undefined}
                      title={selectedRow.message.createdAt || undefined}
                    >
                      {formatTimestamp(selectedRow.message.createdAt, locale)}
                    </time>
                  </dd>
                </div>
                <div>
                  <dt>{t('距上条', 'Since previous')}</dt>
                  <dd>
                    {selectedDelta === null
                      ? t('首条消息', 'First message')
                      : `+${formatDuration(selectedDelta, locale)}`}
                    {selectedPreviousNumber ? (
                      <span className="relay-detail__ref">
                        {' '}
                        · {sequenceLabel(selectedPreviousNumber - 1)}
                      </span>
                    ) : null}
                  </dd>
                </div>
                {selectedRow.message.artifactId ? (
                  <div>
                    <dt>{t('产物 ID', 'Artifact ID')}</dt>
                    <dd>
                      <span className="mono" data-testid="relay-detail-artifact">
                        {selectedRow.message.artifactId}
                      </span>
                    </dd>
                  </div>
                ) : null}
              </dl>

              <div
                id={`${detailId}-body`}
                className={`relay-detail__body ${
                  selectedIsLong && !bodyExpanded ? 'is-clamped' : ''
                }`.trim()}
                data-testid="relay-detail-body"
              >
                {selectedRow.message.topic ? (
                  <p className="relay-detail__topic">{selectedRow.message.topic}</p>
                ) : null}
                <p>{selectedRow.message.body}</p>
              </div>

              {selectedIsLong ? (
                <button
                  type="button"
                  className="text-button relay-detail__toggle"
                  aria-expanded={bodyExpanded}
                  aria-controls={`${detailId}-body`}
                  data-testid="relay-detail-toggle"
                  onClick={() => setBodyExpanded((current) => !current)}
                >
                  {bodyExpanded ? t('收起正文', 'Show less') : t('展开全文', 'Show full message')}
                </button>
              ) : null}

              <HandoffExtras
                edge={selectedHandoffEdge}
                run={selectedHandoffRun}
                t={t}
                onOpenRun={onOpenRun}
                sourceTestId="relay-detail-source-run"
              />
            </section>
          ) : null}

          <section
            className="relay-log"
            aria-label={t('消息记录', 'Message log')}
            data-testid="relay-log-section"
          >
            <div className="relay-log__head">
              <span className="mono-label">{t('消息记录', 'Message log')}</span>
              <em>{t('结论先行，细节放交接', 'Lead with the point; details in the handoff')}</em>
              <span className="chip">{rows.length}</span>
            </div>
            <ol className="relay-log__list" data-testid="relay-log">
              {rows.map(({ message, authorLane, targetLane, timing }) => {
                const type = messageTypeLabel(message.type, t)
                const delta = timing?.deltaMs ?? null
                const sequence = (timing?.index ?? 0) + 1
                const previousNumber = timing?.previous
                  ? (timingById.get(timing.previous.id)?.index ?? -1) + 1
                  : null
                const isLogExpanded = expandedLogIds.has(message.id)
                const logToggleId = `${logDisclosureId}-toggle-${message.id}`
                const logPanelId = `${logDisclosureId}-panel-${message.id}`
                return (
                  <li
                    key={message.id}
                    className="relay-log__item"
                    data-testid="relay-log-item"
                    data-message-id={message.id}
                  >
                    <button
                      id={logToggleId}
                      type="button"
                      className="relay-log__summary"
                      aria-expanded={isLogExpanded}
                      aria-controls={logPanelId}
                      onClick={() => toggleLogDisclosure(message.id)}
                      data-testid="relay-log-toggle"
                    >
                      <span className="relay-log__seq">{sequenceLabel(sequence - 1)}</span>
                      <span className={`relay-log__type relay-tone-${message.type}`}>
                        <span className="relay-log__dot" aria-hidden="true" />
                        {type}
                      </span>
                      <span className="relay-log__flow">
                        {authorLane.code}
                        <ArrowRight size={10} aria-hidden="true" />
                        {targetLane.kind === 'broadcast'
                          ? t('广播', 'Broadcast')
                          : targetLane.code}
                      </span>
                      <span className="relay-log__snippet">
                        {messageHeadline(message, 96)}
                      </span>
                      <time
                        className="relay-log__time"
                        dateTime={message.createdAt || undefined}
                        title={message.createdAt || undefined}
                      >
                        {formatMessageClock(message.createdAt)}
                      </time>
                      <span
                        className="relay-log__delta"
                        title={
                          delta === null
                            ? t('首条消息', 'First message')
                            : `+${formatDuration(delta, locale)}`
                        }
                      >
                        {delta === null ? '—' : `+${formatDuration(delta, locale)}`}
                      </span>
                      <ChevronDown
                        size={13}
                        className="relay-log__chevron"
                        aria-hidden="true"
                      />
                    </button>
                    <div
                      id={logPanelId}
                      className="relay-log__body"
                      role="region"
                      aria-labelledby={logToggleId}
                      hidden={!isLogExpanded}
                      data-testid="relay-log-body"
                    >
                      {message.topic ? (
                        <p className="relay-log__topic">{message.topic}</p>
                      ) : null}
                      <p data-testid="relay-log-message-body">{message.body}</p>
                      <div className="relay-log__meta" data-testid="relay-log-meta">
                        <span>
                          {t('作者', 'Author')}: {authorLane.code} · {message.authorName} ·{' '}
                          {authorTypeLabel(message.authorType, t)}
                        </span>
                        <span>
                          {t('接收方', 'Recipient')}:{' '}
                          {targetLane.kind === 'broadcast'
                            ? t('广播到所有线程', 'Broadcast to all threads')
                            : `${targetLane.code} · ${targetLane.role}`}
                        </span>
                        <span>
                          <time dateTime={message.createdAt || undefined}>
                            {formatTimestamp(message.createdAt, locale)}
                          </time>
                        </span>
                        <span>
                          {delta === null
                            ? t('首条消息', 'First message')
                            : `${t('距上条', 'Since previous')} +${formatDuration(
                                delta,
                                locale,
                              )}${
                                previousNumber
                                  ? ` · ${sequenceLabel(previousNumber - 1)}`
                                  : ''
                              }`}
                        </span>
                        {message.artifactId ? (
                          <span className="mono">
                            {t('产物', 'Artifact')}: {message.artifactId}
                          </span>
                        ) : null}
                      </div>
                      <HandoffExtras
                        edge={handoffEdgeFor(message)}
                        run={handoffRunFor(message)}
                        t={t}
                        onOpenRun={onOpenRun}
                        sourceTestId="relay-log-source-run"
                      />
                    </div>
                  </li>
                )
              })}
            </ol>
          </section>
        </>
      )}
    </div>
  )
}
