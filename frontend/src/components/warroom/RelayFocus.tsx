import { useEffect, useState, type RefCallback } from 'react'
import {
  ArrowLeft, ArrowUpRight, BookOpenText, Check, CircleAlert, FileSearch, FileText, GitCommitHorizontal,
  ListChecks, MessagesSquare, Radio, RotateCw, Route, Square,
} from 'lucide-react'
import { useLocale } from '../../LocaleContext'
import { getMissionConversation } from '../../api'
import type { ConversationEntry, MissionStep, Run } from '../../types'
import { formatTimestamp } from '../../utils'
import { ConversationRecord } from './MissionConversation'
import type { RelayText, RelayView } from './relayModel'
import { followKey, type FollowTarget } from './followModel'
import { plainState } from './plainLanguage'

const shortStatus: Record<string, RelayText> = {
  requested: { zh: '待发送', en: 'Not sent' }, merged: { zh: '已合并', en: 'Merged' },
  sent: { zh: '待答复', en: 'Awaiting reply' }, answered: { zh: '待落实', en: 'To resolve' },
  resolved: { zh: '已落实', en: 'Resolved' }, reused: { zh: '引用依据', en: 'Referenced' },
  escalated: { zh: '已上报', en: 'Escalated' }, decided: { zh: '待落实', en: 'To apply' },
  rejected: { zh: '已拒绝', en: 'Rejected' },
}

function textValue(value: RelayText, zh: boolean) {
  return zh ? value.zh : value.en
}

export interface RelayTagProps {
  relay?: RelayView
  entry?: ConversationEntry
  label?: string
  selected?: boolean
  compact?: boolean
  onSelect?: () => void
  preview?: boolean
  onPreview?: (active: boolean) => void
  triggerRef?: RefCallback<HTMLButtonElement>
}

export function RelayTag({ relay, entry, label, selected = false, compact = false, onSelect, preview, onPreview, triggerRef }: RelayTagProps) {
  const { locale } = useLocale()
  const zh = locale === 'zh'
  if (!relay) {
    const caption = label ?? (entry ? (zh ? `查看依据 #${entry.seq}` : `Source #${entry.seq}`) : (zh ? '查看依据' : 'View source'))
    return <button type="button" ref={triggerRef} className="relay-tag relay-tag--entry" data-state="entry"
      data-preview={preview || undefined} aria-pressed={selected} onClick={onSelect} title={caption}
      onMouseEnter={() => onPreview?.(true)} onMouseLeave={() => onPreview?.(false)} onFocus={() => onPreview?.(true)} onBlur={() => onPreview?.(false)}>
      <FileSearch size={13} aria-hidden="true" /><span>{caption}</span>
    </button>
  }
  const status = shortStatus[relay.phase] ?? { zh: relay.phase, en: relay.phase }
  const aria = zh
    ? `接力来源 ${relay.from} 到 ${relay.to}，${relay.title}，${relay.status.zh}`
    : `Relay source ${relay.from} to ${relay.to}, ${relay.title}, ${relay.status.en}`
  return <button type="button" ref={triggerRef} className="relay-tag" data-state={relay.phase} data-end={relay.end}
    data-preview={preview || undefined} aria-pressed={selected} aria-label={aria} onClick={onSelect} title={`${relay.from} → ${relay.to} · ${relay.title} · ${textValue(relay.status, zh)}`}
    onMouseEnter={() => onPreview?.(true)} onMouseLeave={() => onPreview?.(false)} onFocus={() => onPreview?.(true)} onBlur={() => onPreview?.(false)}>
    <span className={`relay-glyph is-${relay.end}`} aria-hidden="true">
      {relay.reuse ? <FileText size={13} /> : <>
        <i className="relay-glyph__from" /><span className="relay-glyph__wire" /><i className="relay-glyph__to" />
      </>}
    </span>
    {relay.reuse
      ? <span className="relay-tag__route">{textValue(relay.reuse.label, zh)}{relay.reusedWithoutSending ? ` · ${zh ? `未向 ${relay.to} 发问` : `not sent to ${relay.to}`}` : ''}</span>
      : <span className="relay-tag__route">{relay.from} <b aria-hidden="true">→</b> {relay.to}</span>}
    <span className="relay-tag__phrase">{relay.title}</span>
    <span className="relay-tag__status">{compact ? textValue(status, zh) : textValue(status, zh)}</span>
  </button>
}

export function RelayLineGraphic({ relay }: { relay: RelayView }) {
  const { locale } = useLocale()
  const zh = locale === 'zh'
  const answer = relay.quotes.find(quote => quote.role === 'answer')?.body
  const sent = relay.sent || relay.answered || relay.phase === 'decided'
  return <div className="relay-line" data-state={relay.phase} data-end={relay.end} data-sent={sent}>
    <div className="relay-line__parties">
      <span className="relay-party"><i className="relay-party__dot" aria-hidden="true" />{relay.requester}</span>
      <span className="relay-party">{relay.target}<i className={`relay-end-marker is-${relay.end}`} aria-hidden="true">{relay.end === 'check' ? <Check size={12} /> : null}</i></span>
    </div>
    {relay.reuse ? <div className="relay-line__reuse">
      <FileText size={15} aria-hidden="true" />
      <span>{textValue(relay.reuse.label, zh)}</span>
      {relay.reusedWithoutSending && <strong>{zh ? `未向 ${relay.to} 发问` : `Not sent to ${relay.to}`}</strong>}
    </div> : <div className="relay-line__tracks" aria-hidden="true">
      <div className="relay-line__track is-request" data-sent={sent}>
        <span className="relay-line__wire" />
        <span className="relay-line__arrow" />
        <span className="relay-line__label">{relay.title}</span>
      </div>
      {!!answer && <div className="relay-line__track is-reply">
        <span className="relay-line__wire" />
        <span className="relay-line__arrow" />
        <span className="relay-line__label">{answer.length > 28 ? `${answer.slice(0, 28)}…` : answer}</span>
      </div>}
    </div>}
    <div className="relay-line__status">
      <span className={`relay-end-marker is-${relay.end}`} aria-hidden="true">{relay.end === 'check' ? <Check size={12} /> : relay.end === 'break' ? <CircleAlert size={12} /> : null}</span>
      <strong>{textValue(relay.status, zh)}</strong>
      {relay.blocking && relay.phase !== 'resolved' && relay.phase !== 'rejected' && <em>{zh ? '阻断依赖' : 'Blocking'}</em>}
    </div>
  </div>
}

function EntrySourcePanel({ missionId, seq, initial, onSelectNode, onOpenJournal }: {
  missionId: string
  seq: number
  initial?: ConversationEntry
  onSelectNode: (projectCode: string, runId: string, attempt?: number) => void
  onOpenJournal: () => void
}) {
  const { t: translate } = useLocale()
  const [entry, setEntry] = useState<ConversationEntry | null | undefined>(initial)
  useEffect(() => {
    if (initial) {
      setEntry(initial)
      return
    }
    const controller = new AbortController()
    setEntry(undefined)
    void getMissionConversation(missionId, { before: seq + 1 }, controller.signal).then(page => {
      if (controller.signal.aborted) return
      setEntry(page.missionId === missionId ? page.entries.find(item => item.seq === seq) ?? null : null)
    }).catch(() => { if (!controller.signal.aborted) setEntry(null) })
    return () => controller.abort()
  }, [initial, missionId, seq])
  return <div className="relay-focus__source">
    <header className="relay-focus__kicker"><FileSearch size={15} /><span>{translate('原始记录', 'Source record')} #{seq}</span></header>
    {entry ? <ol className="relay-focus__record"><ConversationRecord entry={entry} onSelectNode={onSelectNode} /></ol>
      : entry === null ? <p role="alert">{translate('未能核对这条原始记录。记录可能已失效或不属于当前任务。', 'This source record could not be verified for this task.')}</p>
      : <p role="status">{translate('正在读取原话…', 'Loading the original record…')}</p>}
    <button type="button" className="desk-link" onClick={onOpenJournal}><BookOpenText size={14} />{translate('查看完整记录', 'Full history')}</button>
  </div>
}

export interface RelayFocusPanelProps {
  missionId: string
  relay?: RelayView
  entry?: ConversationEntry
  entrySeq?: number
  steps?: MissionStep[]
  canReturn: boolean
  onReturn: () => void
  onSelectNode: (projectCode: string, runId: string, attempt?: number) => void
  onOpenJournal: () => void
  triggerRef?: (node: HTMLElement | null) => void
  preview?: boolean
  projectFocus?: {
    code: string
    status: string
    executor?: string
    latestTurn?: Run
    steps: MissionStep[]
  }
  follow?: FollowTarget
  onFollowAttempt?: (attempt: { projectCode: string; runId: string; attempt: number; startedAt?: string }) => void
  onStopFollow?: () => void
}

export function RelayFocusPanel({ missionId, relay, entry, entrySeq, steps = [], canReturn, onReturn, onSelectNode,
  onOpenJournal, triggerRef, projectFocus, follow, onFollowAttempt, onStopFollow, preview }: RelayFocusPanelProps) {
  const { t: translate, locale } = useLocale()
  const zh = locale === 'zh'
  if (relay) {
    const stepNames = relay.relatedStepIds.map(id => steps.find(step => step.id === id))
    const latestAttempt = relay.evidence?.attempts.at(-1)
    const followedKey = follow?.runId ? followKey(follow) : undefined
    const followButton = (attempt: { projectCode: string; runId: string; attempt?: number; startedAt?: string }, compact = false) => {
      if (!onFollowAttempt) return null
      const attemptNumber = attempt.attempt ?? 1
      const key = `${attempt.runId}:${attemptNumber}`
      const active = followedKey === key
      if (active && onStopFollow) return <button type="button" className="desk-outlined relay-follow-btn" onClick={onStopFollow}>
        <Square size={12} />{translate('停止跟随', 'Stop following')}
      </button>
      return <button type="button" className={compact ? 'desk-link relay-follow-btn' : 'desk-outlined relay-follow-btn'}
        {...(compact ? { 'aria-label': translate(`跟随 ${attempt.projectCode} 第 ${attemptNumber} 次尝试`, `Follow ${attempt.projectCode} attempt ${attemptNumber}`) } : {})}
        onClick={() => onFollowAttempt({ projectCode: attempt.projectCode, runId: attempt.runId, attempt: attemptNumber, startedAt: attempt.startedAt })}>
        <Radio size={13} />{compact ? translate('跟随', 'Follow') : translate('跟随本次尝试', 'Follow this attempt')}
      </button>
    }
    return <div className={`relay-focus${preview ? ' is-preview' : ''}`} ref={triggerRef as never}>
      <header className="relay-focus__head">
        <div className="relay-focus__kicker"><Route size={15} /><span>{translate('当前接力', 'Current relay')}</span></div>
        {canReturn && <button type="button" className="desk-link relay-focus__return" onClick={onReturn}><ArrowLeft size={14} />{translate('回到引用处', 'Back to source line')}</button>}
      </header>
      <RelayLineGraphic relay={relay} />
      {!!relay.reuse && <p className="relay-reuse-note"><FileText size={14} />
        <span>{zh ? '已有依据直接回答，不产生新的项目通信。' : 'Answered from an existing source without a new project exchange.'}
          {relay.reuse.ref ? <code>{relay.reuse.ref}</code> : null}</span></p>}
      {(relay.reason || relay.expectedResult) ? <dl className="relay-focus__facts">
        {relay.reason && <><dt>{translate('为何请求', 'Why')}</dt><dd>{relay.reason}</dd></>}
        {relay.expectedResult && <><dt>{translate('期望结果', 'Expected result')}</dt><dd>{relay.expectedResult}</dd></>}
        {!!stepNames.length && <><dt>{translate('关联步骤', 'Related steps')}</dt><dd>{stepNames.map((step, index) => step ? `${step.projectCode} · ${step.title}` : relay.relatedStepIds[index]).join(' / ')}</dd></>}
        <dt>{translate('是否阻断', 'Blocking')}</dt><dd>{relay.blocking ? translate('是，影响依赖步骤', 'Yes, dependent steps wait') : translate('否，仅需回执', 'No, advisory only')}</dd>
      </dl> : null}
      <section className="relay-focus__quotes" aria-label={translate('事项原话', 'Original words')}>
        <h3><MessagesSquare size={14} />{translate('原话与答复', 'Words and reply')}</h3>
        {relay.quotes.map((quote, index) => <article key={`${quote.role}:${index}`} data-role={quote.role} className="relay-quote">
          <header><strong>{quote.projectCode}</strong><span>{quote.role === 'question' ? translate('请求', 'Question') : quote.role === 'answer' ? translate('答复', 'Answer') : quote.role === 'decision' ? translate('决定转达', 'Decision') : translate('落实说明', 'Resolution')}</span>
            {quote.createdAt && <time dateTime={quote.createdAt}>{formatTimestamp(quote.createdAt, locale)}</time>}</header>
          <p>{quote.body}</p>
          {quote.messageId && <code>{quote.messageId}</code>}
        </article>)}
      </section>
      {!!relay.events.length && <details className="relay-focus__timeline" open={relay.phase !== 'resolved'}>
        <summary>{translate('事项进展', 'Case timeline')} · {relay.events.length}</summary>
        <ol>{relay.events.map(event => <li key={event.seq} data-kind={event.kind}>
          <span className="relay-event__label">{textValue(event.label, zh)}</span>
          {event.projectCode && <code>{event.projectCode}</code>}
          <time dateTime={event.createdAt}>{formatTimestamp(event.createdAt, locale)}</time>
          {event.kind === 'reused' && <small>{translate('未产生新的项目往来', 'No new exchange')}</small>}
          {!!event.runId && <button type="button" className="desk-link" onClick={() => onSelectNode(event.projectCode ?? relay.requester, event.runId!, event.attempt)}>
            <GitCommitHorizontal size={13} />{translate('查看对应尝试', 'Open attempt')} <code>{event.runId}{event.attempt ? ` / ${event.attempt}` : ''}</code>
          </button>}
        </li>)}</ol>
      </details>}
      {relay.evidence && <section className="relay-focus__evidence" aria-label={translate('落实证据', 'Resolution evidence')}>
        <h3><ArrowUpRight size={14} />{translate('落实依据', 'Resolution evidence')}</h3>
        <dl>
          <dt>{translate('消费步骤', 'Consumer step')}</dt><dd>{relay.evidence.consumerStepId ? <code>{relay.evidence.consumerStepId}</code> : <em>{translate('旧记录未绑定步骤', 'Legacy record has no step binding')}</em>}</dd>
          <dt>{translate('专项检查', 'Check')}</dt><dd>{relay.evidence.checkId ? <code>{relay.evidence.checkId}</code> : <em>{translate('缺少专项检查标识', 'No dedicated check recorded')}</em>}</dd>
          {relay.evidence.contractRevision && <><dt>{translate('契约修订', 'Contract revision')}</dt><dd><code>{relay.evidence.contractRevision}</code></dd></>}
          {!!relay.evidence.attempts.length && <><dt>{translate('本次尝试', 'Attempts')}</dt><dd className="relay-focus__attempts">
            {relay.evidence.attempts.map((attempt, index) => <span className="relay-attempt-row" key={`${attempt.runId}:${attempt.attempt}:${index}`}>
              <button type="button" className="desk-link"
                onClick={() => onSelectNode(attempt.projectCode, attempt.runId, attempt.attempt)}>{attempt.projectCode} · {attempt.runId}{attempt.attempt ? ` / ${attempt.attempt}` : ''}</button>
              {followButton(attempt, true)}
            </span>)}
          </dd></>}
          {!!relay.evidence.evidenceRefs.length && <><dt>{translate('证据引用', 'Evidence refs')}</dt><dd>{relay.evidence.evidenceRefs.join(' / ')}</dd></>}
        </dl>
        {latestAttempt && <div className="relay-focus__attempt-actions">
          <button type="button" className="desk-outlined" onClick={() => onSelectNode(latestAttempt.projectCode, latestAttempt.runId, latestAttempt.attempt)}>
            <RotateCw size={14} />{translate(`查看 ${latestAttempt.projectCode} 第 ${latestAttempt.attempt ?? 1} 次尝试`, `Open ${latestAttempt.projectCode} attempt ${latestAttempt.attempt ?? 1}`)}
          </button>
          {followButton(latestAttempt)}
        </div>}
      </section>}
      <footer className="relay-focus__foot"><button type="button" className="desk-link" onClick={onOpenJournal}><BookOpenText size={14} />{translate('查看完整记录与产物', 'Full records and artifacts')}</button></footer>
    </div>
  }
  if (projectFocus) {
    const turn = projectFocus.latestTurn
    const followed = turn && follow?.runId === turn.id && follow.attempt === (turn.attempt ?? 1)
    return <div className="relay-focus relay-focus--project">
      <header className="relay-focus__head">
        <div className="relay-focus__kicker"><Route size={15} /><span>{translate('项目详情', 'Project details')}</span></div>
      </header>
      <div className="project-focus__identity"><strong>{projectFocus.code}</strong><span>{projectFocus.status}</span></div>
      <p className="project-focus__executor">{translate('执行者', 'Executor')} · {projectFocus.executor || translate('尚未派发', 'Not dispatched')}</p>
      {turn ? <>
        <p className="project-focus__turn">{translate('最近回合', 'Latest turn')} · {plainState(turn.state, locale)} · <code>{turn.id} / {turn.attempt}</code></p>
        <div className="relay-focus__attempt-actions">
          <button type="button" className="desk-outlined" onClick={() => onSelectNode(projectFocus.code, turn.id, turn.attempt)}>
            <ArrowUpRight size={14} />{translate('打开回合详情', 'Open turn details')}
          </button>
          {onFollowAttempt && (followed && onStopFollow
            ? <button type="button" className="desk-outlined relay-follow-btn" onClick={onStopFollow}><Square size={12} />{translate('停止跟随', 'Stop following')}</button>
            : <button type="button" className="desk-outlined relay-follow-btn" onClick={() => onFollowAttempt({ projectCode: projectFocus.code, runId: turn.id, attempt: turn.attempt ?? 1, startedAt: turn.startedAt })}>
              <Radio size={13} />{translate('跟随本次尝试', 'Follow this attempt')}</button>)}
        </div>
      </> : <p className="project-focus__empty">{translate('这个项目尚未派发回合。', 'No turn has been dispatched to this project yet.')}</p>}
      {!!projectFocus.steps.length && <section className="relay-focus__project-steps">
        <h3><ListChecks size={14} />{translate('分工与验收', 'Work and acceptance')} · {projectFocus.steps.length}</h3>
        <ul>{projectFocus.steps.map(step => <li key={step.id} data-state={step.state}>
          <strong>{step.title}</strong>
          <span>{plainState(step.state, locale)} · {plainState(step.acceptanceState, locale)}</span>
          {!!step.acceptance.length && <small>{translate('验收', 'Acceptance')} · {step.acceptance.join(' / ')}</small>}
        </li>)}</ul>
      </section>}
    </div>
  }
  if (entrySeq !== undefined) {
    return <div className={`relay-focus${preview ? ' is-preview' : ''}`} ref={triggerRef as never}>
      <header className="relay-focus__head">
        <div className="relay-focus__kicker"><FileSearch size={15} /><span>{translate('来源核实', 'Source check')}</span></div>
        {canReturn && <button type="button" className="desk-link relay-focus__return" onClick={onReturn}><ArrowLeft size={14} />{translate('回到引用处', 'Back to source line')}</button>}
      </header>
    <EntrySourcePanel missionId={missionId} seq={entrySeq} initial={entry} onSelectNode={onSelectNode} onOpenJournal={onOpenJournal} />
    </div>
  }
  return <div className={`relay-focus relay-focus--empty${preview ? ' is-preview' : ''}`}>
    <header className="relay-focus__head"><div className="relay-focus__kicker"><Route size={15} /><span>{translate('当前接力', 'Current relay')}</span></div></header>
    <p>{translate('尚未找到有据可查的跨项目接力。引用契约或已有资料时会在这里标明，不补造项目往来。', 'No verifiable cross-project relay yet. Reused sources are shown here without invented exchanges.')}</p>
  </div>
}
