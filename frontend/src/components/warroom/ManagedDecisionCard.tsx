import { useState, type ReactNode } from 'react'
import { Check, CircleAlert, Quote, X } from 'lucide-react'
import { useLocale } from '../../LocaleContext'
import { apiErrorMessage } from '../../api'
import { useTabState } from '../../state/useTabState'
import type { ManagedCommand, ManagedDecision } from '../../types'

type Decision = Extract<ManagedCommand, { kind: 'decide' }>

interface CardProps {
  missionId: string
  request: ManagedDecision
  busy: boolean
  sending: boolean
  onSend: (command: Decision) => Promise<boolean>
  error?: unknown
  children: ReactNode
}

export function ManagedDecisionCard({ missionId, request, busy, sending, onSend, error, children }: CardProps) {
  const { t: translate, locale } = useLocale()
  const { id, question, reason, recommendation, projects, ready, budget } = request
  const reasons: Record<string, string> = {
    round_limit: translate('项目间的问答已用完当前轮次。', 'The current question round limit has been reached.'),
    turn_budget: translate('项目的执行回合已达预算上限。', 'The project has reached its turn budget.'),
    collaboration_case: translate('跨项目协作需要你确认。', 'This cross-project request requires a decision.'),
    project_question: translate('项目提出了需要你确认的问题。', 'A project question requires a decision.'),
  }
  const [draft, setDraft] = useTabState(`mission:${missionId}:decision:${id}`, '')
  const [pending, setPending] = useState(false)
  const text = draft.trim()
  const disabled = !ready || busy || sending || pending || !text || text.length > 2000
  const choose = async (decision: Decision['decision']) => {
    if (disabled) return
    setPending(true)
    try {
      if (await onSend({ kind: 'decide', id, decision, text })) setDraft('')
    } finally {
      setPending(false)
    }
  }
  const label = budget === 'turn' ? translate('批准增加 10 个回合', 'Approve 10 more turns')
    : budget === 'round' ? translate('批准增加 1 轮', 'Approve 1 more round') : translate('确认答复', 'Confirm answer')
  const optionLabel = budget ? translate('批准追加预算并继续执行', 'Approve extra budget and continue')
    : translate('提交答复，由协调员转达项目', 'Send the answer for the coordinator to relay')
  const rejectionLabel = translate('拒绝请求；不增加预算，也不恢复执行', 'Reject; no extra budget and no resumed execution')
  const quoteAdvice = () => {
    if (!recommendation || pending) return
    const line = `${translate('协调员建议：', 'Coordinator recommendation: ')}${recommendation}`
    if (!draft.includes(line)) setDraft(draft.trim() ? `${draft.trim()}\n${line}` : line)
  }
  return <article className="pm-decision" data-budget={budget ?? 'none'}>
    <header><CircleAlert size={17} /><strong>{budget ? translate('预算调整', 'Budget change') : translate('协调员提请决策', 'Coordinator request')}</strong>
      {!!projects.length && <span>{projects.join(' · ')}</span>}
    </header>
    <section className="pm-decision__what">
      <small>{translate('要决定什么', 'What to decide')}</small>
      <h3>{question}</h3>
    </section>
    {!!projects.length && <p className="pm-decision__projects"><strong>{translate('影响项目：', 'Affected projects: ')}</strong>{projects.join(' / ')}</p>}
    {reason && <p>{Object.hasOwn(reasons, reason) ? reasons[reason] : reason}</p>}
    {request.evidenceSeqs.length > 1 && <p>{translate(`已合并 ${request.evidenceSeqs.length} 条相关请求。`, `${request.evidenceSeqs.length} related requests combined.`)}</p>}
    {recommendation && <section className="pm-decision__advice">
      <small>{translate('建议与依据', 'Advice and evidence')}</small>
      <p><strong>{translate('协调员建议：', 'Recommendation: ')}</strong>{recommendation}</p>
      <button type="button" className="desk-link" disabled={disabled || pending} onClick={quoteAdvice}><Quote size={13} />{translate('引用建议到草稿', 'Quote advice into draft')}</button>
    </section>}
    {children}
    <section className="pm-decision__options">
      <small>{translate('选项及后果', 'Options and consequences')}</small>
      <ul>
        <li>{optionLabel}</li>
        <li>{rejectionLabel}</li>
      </ul>
    </section>
    {!ready && <p role="status">{translate('协调员正在核对问题，暂不能提交。', 'The coordinator must review this question before you decide.')}</p>}
    {!!error && <p role="alert">{apiErrorMessage(error, locale)}</p>}
    <textarea className="textarea" rows={2} maxLength={2000} required value={draft} readOnly={sending || pending}
      aria-label={translate('决策说明', 'Decision explanation')} placeholder={translate('请说明你的决定或拒绝原因…', 'Explain your decision or reason for declining…')}
      onChange={event => setDraft(event.target.value)} />
    <footer><small>{draft.length}/2000</small>
      {pending && <span role="status">{translate('正在提交…', 'Submitting…')}</span>}
      <button className="desk-outlined" disabled={disabled} onClick={() => void choose('reject')}><X size={15} />{translate('拒绝请求', 'Reject request')}</button>
      <button className="desk-primary" disabled={disabled} onClick={() => void choose(budget ? 'approve' : 'answer')}><Check size={15} />{pending ? translate('提交中…', 'Submitting…') : label}</button>
    </footer>
  </article>
}
