import { useEffect, useRef, useState } from 'react'
import { ArrowUpRight, Check, CircleAlert, GitPullRequest, ListChecks, LoaderCircle, Send, X } from 'lucide-react'
import { apiErrorMessage, previewDirection, type DirectionPreview, type MissionDirection } from '../../api'
import { useLocale } from '../../LocaleContext'
import type { InterventionState } from '../../state/useIntervention'
import type { MissionMessage, MissionThread } from '../../types'
import { formatTimestamp } from '../../utils'
import { plainState } from './plainLanguage'
import type { InterventionProps } from './CollaborationRoom'
import { shortBody } from './conversation'

interface DirectionProps {
  missionId: string
  threads: MissionThread[]
  requireReview: boolean
  item?: MissionMessage
  busy: boolean
  onControl: InterventionProps['onControl']
  intervention: InterventionState
  unavailable?: string
}

export function DirectionEditor({ missionId, threads, item, busy, onControl, intervention, requireReview, unavailable }: DirectionProps) {
  const { t, locale } = useLocale()
  const { draft: { text, selection }, save, close, discard } = intervention
  const [impact, setImpact] = useState<DirectionPreview>()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const field = useRef<HTMLTextAreaElement>(null)
  const request = useRef(0)
  const codes = threads.map(thread => thread.projectCode)
  const targets = selection ?? codes
  const draft = { text: text.trim(), messageId: item?.id, projectCodes: selection ?? undefined }
  const staleSelection = targets.some(code => !codes.includes(code))
  const invalid = !draft.text || !targets.length || busy || loading || !!unavailable || staleSelection
  useEffect(() => {
    field.current?.focus()
    return () => { request.current++ }
  }, [])
  const reset = () => {
    request.current++
    setImpact(undefined)
    setError('')
    setLoading(false)
  }
  const preview = async () => {
    if (invalid) return
    const id = ++request.current
    setLoading(true)
    setError('')
    try {
      const result = await previewDirection(missionId, draft)
      if (id === request.current) setImpact(result)
    } catch (cause) {
      if (id === request.current) setError(apiErrorMessage(cause, locale))
    } finally { if (id === request.current) setLoading(false) }
  }
  const submit = async (mode: 'notify' | 'revalidate') => {
    if (invalid || (mode === 'revalidate' && !impact?.canRevalidate)) return
    if (await onControl({ action: 'direct', ...draft, mode, revision: impact?.revision })) discard()
    else reset()
  }
  return <section className="room-editor direction-editor" aria-label={t('方向变更', 'Direction change')}>
    <header><strong>{t('调整方向', 'Set direction')}</strong>
      <button type="button" className="desk-icon" disabled={busy} onClick={close} aria-label={t('关闭编辑', 'Close editor')}><X size={16} /></button></header>
    {item && <blockquote>{shortBody(item)}</blockquote>}
    <textarea ref={field} className="textarea" rows={3} maxLength={800} value={text} readOnly={busy}
      placeholder={t('要改变什么？哪些行为必须保留？', 'What should change? What must stay the same?')}
      aria-label={t('介入内容', 'Intervention')} onChange={event => { reset(); save({ text: event.target.value }) }} />
    <fieldset disabled={busy} className="dir-targets"><legend>{t('直接涉及的仓库', 'Directly affected repositories')}</legend>
      {codes.map(code => <label key={code}><input type="checkbox" checked={targets.includes(code)} onChange={event => {
        reset()
        const next = event.target.checked ? [...targets, code] : targets.filter(value => value !== code)
        save({ selection: codes.every(candidate => next.includes(candidate)) ? null : next })
      }} />{code}</label>)}
      {selection && <button className="desk-link" onClick={() => { reset(); save({ selection: null }) }}>{t('全选', 'Select all')}</button>}
    </fieldset>
    {unavailable && <p role="status" className="dir-alert">{unavailable}</p>}
    {staleSelection && !unavailable && <p role="alert" className="dir-alert">{t('仓库已变更，请重新选择接收方。', 'Repositories changed. Reselect recipients.')}</p>}
    {error && <p role="alert" className="dir-alert">{error}</p>}
    {impact && <div className="dir-impact" role="region" aria-label={t('影响范围', 'Impact')}>
      <h3>{t('影响范围', 'Impact')} · {impact.affectedProjectCodes.join(' / ')}</h3>
      {!!impact.runningProjectCodes.length && <p className="dir-alert">{t('正在执行，不会被打断：', 'Running, not interrupted: ')}{impact.runningProjectCodes.join(' / ')}</p>}
      {impact.steps.map(step => <div className="dir-step" key={step.stepId}>
        <code>{step.projectCode}</code><div>{step.title}<small>{step.detail}</small></div>
        <span data-warn={step.needsReview}>{step.needsReview ? t('需重验', 'Recheck') : plainState(step.state, locale)}</span>
      </div>)}
      {impact.warnings.map((warning, i) => <p key={i}>{warning}</p>)}
      {impact.blockers.map((blocker, i) => <p className="dir-alert" key={i}><CircleAlert size={14} />{blocker}</p>)}
      {impact.canRevalidate && <p className="dir-alert">{t('重验会使受影响的旧验收失效，并可能启动新回合。', 'Revalidation invalidates affected approvals and may start new turns.')}</p>}
    </div>}
    <footer>
      <small>{requireReview ? t('已通过验证的任务需要预览后重验。', 'Verified work requires preview and revalidation.') : t('仅同步不会重开旧步骤或中断当前执行。', 'Notify only does not reopen work or interrupt active turns.')}</small>
      {(text || selection) && <button className="desk-quiet" disabled={busy} onClick={discard}>{t('放弃草稿', 'Discard draft')}</button>}
      {!impact && <button type="button" className="desk-outlined" disabled={invalid} onClick={() => void preview()}>
        {loading ? <LoaderCircle className="spin" size={15} /> : <GitPullRequest size={15} />}{t('预览影响', 'Preview impact')}</button>}
      {!requireReview && (!impact || impact.canNotify) && <button className={impact?.canRevalidate ? 'desk-outlined' : 'desk-primary'} disabled={invalid} onClick={() => void submit('notify')}>
        <Send size={14} />{impact ? t('仅同步方向', 'Notify only') : t('确认并同步', 'Confirm and share')}</button>}
      {impact?.canRevalidate && <button className="desk-primary" disabled={invalid} onClick={() => void submit('revalidate')}>
        <ListChecks size={15} />{t('确认并重验', 'Confirm revalidation')}</button>}
    </footer>
  </section>
}

export function DirectionReceipts({ directions, onInspect }: {
  directions: MissionDirection[]; onInspect: (code: string, runId?: string) => void
}) {
  const { t, locale } = useLocale()
  const [selected, setSelected] = useState('')
  const direction = directions.find(d => d.id === selected) ?? directions[0]
  if (!direction) return null
  const confirmed = direction.receipts.filter(r => r.acknowledgedAt).length
  return <section className="dir-receipts" aria-label={t('方向回执', 'Direction receipts')}>
    <header><strong>{t('方向回执', 'Direction receipts')} · {t(`${confirmed}/${direction.receipts.length} 仓已确认`, `${confirmed}/${direction.receipts.length} acknowledged`)}</strong>
      {directions.length > 1 && <select aria-label={t('选择方向记录', 'Choose direction')} value={selected} onChange={e => setSelected(e.target.value)}>
        <option value="">{t('最新方向', 'Latest direction')}</option>
        {directions.map(d => <option key={d.id} value={d.id}>{formatTimestamp(d.createdAt, locale)} · {d.text.slice(0, 40)}</option>)}
      </select>}
    </header>
    <p>{direction.text}</p>
    <small>{formatTimestamp(direction.createdAt, locale)} · {direction.mode === 'revalidate' ? t('要求重验', 'Revalidation requested') : t('仅同步', 'Notification')}</small>
    {direction.receipts.map(row => {
      const runId = row.testRunId ?? row.verificationRunId ?? row.runId
      const counts = row.testCounts
      return <div key={row.threadId} className="dir-row">
        <strong>{row.projectCode}</strong>
        <span title={formatTimestamp(row.contextAt ?? row.notifiedAt, locale)}>{row.contextAt ? t('已带入回合', 'In context') : t('已通知', 'Notified')}</span>
        <span data-done={!!row.acknowledgedAt} title={row.ackNote}>{row.acknowledgedAt ? <><Check size={14} />{t('明确确认', 'Acknowledged')}</> : t('未确认', 'Not acknowledged')}</span>
        {row.runId ? <button className="desk-link" onClick={() => onInspect(row.projectCode, row.runId)}>{t('执行记录', 'Work turn')}<ArrowUpRight size={13} /></button> : <span>{t('无新执行', 'No new work')}</span>}
        {runId ? <button className="desk-link" data-warn={!!counts?.failed} onClick={() => onInspect(row.projectCode, runId)}>
          {counts?.total ? t(`测试通过 ${counts.passed}/${counts.total}`, `Tests ${counts.passed}/${counts.total}`) : t('未采集测试数', 'No test counts')}<ArrowUpRight size={13} /></button> : <span>{t('暂无测试证据', 'No test evidence')}</span>}
        {row.ackNote && <small>{row.ackNote}</small>}
      </div>
    })}
  </section>
}
