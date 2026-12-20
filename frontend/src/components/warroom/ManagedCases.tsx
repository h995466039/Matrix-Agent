import { useState } from 'react'
import { ArrowUpRight, MessagesSquare } from 'lucide-react'
import { useLocale } from '../../LocaleContext'
import { caseSource } from '../../state/managedSession'
import type { CaseEvent, CollaborationCase } from '../../types'
import { formatTimestamp } from '../../utils'
import type { SituationProps } from './ManagedSituation'

interface CaseProps extends Pick<SituationProps, 'onSelectNode' | 'snapshot'> {
  cases: CollaborationCase[]
}

function CaseDetails({ item, onSelectNode, snapshot }: Omit<CaseProps, 'cases'> & { item: CollaborationCase }) {
  const { t: translate, locale } = useLocale()
  const [expanded, setExpanded] = useState(false)
  const labels: Record<CaseEvent['kind'], string> = {
    requested: translate('提出请求', 'Requested'), sent: translate('已发给目标项目', 'Sent to project'),
    merged: translate('重复请求已合并', 'Duplicate merged'), reused: translate('引用已有记录', 'Existing record reused'),
    answered: translate('已答复', 'Answered'), escalated: translate('已上报协调员', 'Escalated to coordinator'),
    decided: translate('已决策', 'Decision recorded'), rejected: translate('已拒绝', 'Rejected'), resolved: translate('发起方确认落实', 'Confirmed by requester'),
  }
  const direct = item.events.some(event => event.kind === 'sent')
  const merged = item.events.filter(event => event.kind === 'merged').length
  const reused = item.events.filter(event => event.kind === 'reused').length
  const status = item.state === 'answered' && !direct ? translate('已引用答案', 'Answer reused') : labels[item.state]
  const stepNames = item.relatedStepIds.map(stepId => snapshot?.steps.find(step => step.id === stepId)?.title ?? stepId)
  return <article className="pm-case" data-state={item.state}>
    <button className="pm-case-toggle" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      <strong>{item.requesterProjectCode} → {item.targetProjectCode}</strong><span>{status}</span>
      <span>{item.purpose}</span>
      <small>{item.blocking ? translate('阻塞请求', 'Blocking request') : translate('非阻塞请求', 'Non-blocking request')}
        {!direct && translate(' · 未向项目发出', ' · Not sent to project')}
        {merged > 0 && translate(` · 合并 ${merged} 次`, ` · ${merged} merged`)}
        {reused > 0 && translate(` · 引用 ${reused} 次`, ` · ${reused} reused`)}
      </small>
      <small>{expanded ? translate('收起记录', 'Hide history') : translate('查看来往记录', 'Show history')}</small>
    </button>
    {expanded && <>
      <dl>
        <dt>{translate('为何请求', 'Why')}</dt><dd>{item.reason || translate('未记录理由', 'Reason not recorded')}</dd>
        <dt>{translate('期望返回', 'Expected response')}</dt><dd>{item.expectedResult || translate('未记录预期结果', 'Not specified')}</dd>
        {!!stepNames.length && <><dt>{translate('相关步骤', 'Steps')}</dt><dd>{stepNames.join(' / ')}</dd></>}
        {!!item.dependencyRefs.length && <><dt>{translate('依赖来源', 'Dependencies')}</dt><dd>{item.dependencyRefs.join(' / ')}</dd></>}
        {!!item.evidenceRefs.length && <><dt>{translate('引用依据', 'Evidence')}</dt><dd>{item.evidenceRefs.join(' / ')}</dd></>}
      </dl>
      <ol>{item.events.map(event => {
        const source = caseSource(item, event, snapshot?.turns ?? [])
        return <li key={event.seq} data-event={event.kind}>
          <strong>{labels[event.kind]}</strong>
          <time dateTime={event.createdAt}>{formatTimestamp(event.createdAt, locale)}</time>
          <p>{event.body}</p>
          {event.messageId && <code>{event.messageId}</code>}
          {event.decisionId && <code>{event.decisionId}</code>}
          {source ? <button className="desk-link" onClick={() => onSelectNode(source.projectCode, source.id, source.attempt)}>
            {source.projectCode} · {source.id} / {source.attempt}<ArrowUpRight size={14} />
          </button> : event.runId && <code>{event.runId} / {event.attempt ?? '—'}</code>}
        </li>
      })}</ol>
      <code>{item.id}</code>
    </>}
  </article>
}

export function ManagedCases({ cases, onSelectNode, snapshot }: CaseProps) {
  const { t: translate } = useLocale()
  const [limit, setLimit] = useState(8)
  if (!cases.length) return null
  return <section className="pm-cases" aria-label={translate('协作事项', 'Collaboration cases')}>
    <header><MessagesSquare size={16} /><h2>{translate('协作事项', 'Collaboration cases')}</h2><span>{cases.length}</span></header>
    {cases.slice(0, limit).map(item => <CaseDetails key={item.id} item={item} onSelectNode={onSelectNode} snapshot={snapshot} />)}
    {limit < cases.length && <button className="desk-link" onClick={() => setLimit(limit + 8)}>{translate('更多事项', 'More cases')}</button>}
  </section>
}
