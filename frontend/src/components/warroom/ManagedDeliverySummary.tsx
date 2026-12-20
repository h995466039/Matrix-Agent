import { useEffect, useState } from 'react'
import { FileCheck2, RefreshCw } from 'lucide-react'
import { getManagedDeliveryReport } from '../../api'
import { useLocale } from '../../LocaleContext'
import type { CollaborationSnapshot, DeliveryReport } from '../../types'
import { formatTimestamp } from '../../utils'
import { matchesDeliveryReport } from './deliveryModel'
import { plainState } from './plainLanguage'

export function useManagedReport(snapshot: CollaborationSnapshot) {
  const { mission, deliveryEvidence, delivery } = snapshot
  const accept = snapshot.actions.find(action => action.kind === 'accept_delivery')
  const [data, setData] = useState<DeliveryReport>()
  const [failed, setFailed] = useState(false)
  const [retry, setRetry] = useState(0)
  const missionId = mission.managed && delivery?.state !== 'reworking' ? mission.id : undefined
  useEffect(() => {
    if (!missionId) return
    const controller = new AbortController()
    const { signal } = controller
    setFailed(false)
    setData(undefined)
    void getManagedDeliveryReport(missionId, signal).then(report => {
      if (!signal.aborted) setData(report)
    }).catch(() => { if (!signal.aborted) setFailed(true) })
    return () => controller.abort()
  }, [missionId, delivery?.state, deliveryEvidence?.revision, accept?.id, accept?.enabled, accept?.reason, retry])
  const current = data && matchesDeliveryReport(snapshot, data) ? data : undefined
  return { current, failed: failed || (!!data && !current), refresh: () => setRetry(previous => previous + 1) }
}

export function ManagedDeliverySummary({ current, failed, refresh }: ReturnType<typeof useManagedReport>) {
  const { t: translate, locale } = useLocale()
  if (!current) return failed ? <p className="delivery-note" role="alert">
    {translate('无法核对当前交付报告，请刷新后重试。', 'Could not verify the current delivery report.')}
    <button className="desk-link" onClick={refresh}><RefreshCw size={15} />{translate('重新核对报告', 'Reload report')}</button>
  </p> : <p role="status">{translate('正在核对交付报告…', 'Checking the delivery report…')}</p>
  const { report, matrix, evidence, requirements } = current
  const acceptance = {
    accepted: translate('已验收', 'Accepted'), pending: translate('未验收', 'Not accepted'),
    rework: translate('要求返工', 'Rework required'), waived: translate('已豁免', 'Waived'),
    passed: translate('已通过', 'Passed'), failed: translate('未通过', 'Failed'), unverified: translate('未验证', 'Unverified'),
  }
  const groups: Array<{ state: 'failed' | 'unverified' | 'waived' | 'passed'; label: string }> = [
    { state: 'failed', label: translate('未通过', 'Failed') },
    { state: 'unverified', label: translate('未验证', 'Unverified') },
    { state: 'waived', label: translate('已豁免', 'Waived') },
    { state: 'passed', label: translate('已通过', 'Passed') },
  ]
  return <section className="managed-handoff" aria-label={translate('协调员交付报告', 'Coordinator delivery report')}>
    <h3><FileCheck2 size={16} />{translate('协调员交付报告', 'Coordinator delivery report')}
      {report && <code>#{report.seq} · {formatTimestamp(report.createdAt, locale)}</code>}
    </h3>
    {report ? <><p>{report.body}</p><code>{translate('引用记录', 'Citations')} · {report.evidenceSeqs.map(seq => `#${seq}`).join(' / ')}</code></>
      : <p>{translate('本次修订暂无可核对的报告。', 'No verified report for this revision yet.')}</p>}
    <details>
      <summary>{translate('目标与验收矩阵', 'Goal and acceptance matrix')} · {matrix.length}</summary>
      <p>{current.goal}</p>
      {current.planSummary && <p>{current.planSummary}</p>}
      {!!requirements?.length && <div className="delivery-requirements">
        <h4>{translate('原始验收条件', 'Original acceptance criteria')} · {requirements.length}</h4>
        {groups.map(group => {
          const items = requirements.filter(item => item.conclusion === group.state)
          if (!items.length) return null
          return <section key={group.state} className="delivery-group" data-state={group.state}>
            <strong className="delivery-group__title">{group.label} · {items.length}</strong>
            {items.map(item => <details key={item.id} className="delivery-requirement" data-state={item.conclusion}>
              <summary><strong>{item.text}</strong><span>{acceptance[item.conclusion]}</span></summary>
              <dl>
                <dt>{translate('工作包', 'Work packages')}</dt><dd>{item.workPackageIds.join(' / ') || translate('未关联工作包', 'No work package')}</dd>
                <dt>{translate('负责项目', 'Projects')}</dt><dd>{item.projectCodes.join(' / ') || translate('未关联项目', 'No project')}</dd>
                <dt>{translate('步骤', 'Steps')}</dt><dd>{item.stepIds.length
                  ? item.stepIds.map(id => { const step = matrix.find(row => row.id === id); return step ? `${step.projectCode} · ${step.title}` : id }).join(' / ')
                  : translate('未拆分为步骤', 'Not split into steps')}</dd>
                <dt>{translate('执行尝试', 'Attempts')}</dt><dd>{item.runs.length
                  ? item.runs.map(run => `${run.projectCode} · ${run.runId}${run.attempt ? ` / ${run.attempt}` : ''}`).join(' / ')
                  : translate('无对应执行尝试', 'No mapped attempt')}</dd>
                {!!item.checks.length && <><dt>{translate('验收检查', 'Checks')}</dt><dd>{item.checks.map(check => `${check.label} · ${plainState(check.state, locale)}`).join(' / ')}</dd></>}
                {item.reason && <><dt>{translate('结论说明', 'Conclusion')}</dt><dd>{item.reason}{item.waiver ? ` · ${item.waiver.decisionId}：${item.waiver.reason}` : ''}</dd></>}
              </dl>
            </details>)}
          </section>
        })}
      </div>}
      {matrix.map(step => {
        const source = evidence?.steps.find(record => record.id === step.id && record.runId === step.runId)
        return <section key={step.id}>
          <strong>{step.projectCode} · {step.title}</strong><span>{acceptance[step.acceptanceState]}</span>
          {step.description && step.description !== step.title && <p>{step.description}</p>}
          {!!step.acceptance.length && <p>{step.acceptance.join(' / ')}</p>}
          {step.runId && <code>{step.runId} / {source?.attempt ?? '—'}</code>}
          {!!step.checks.length && <ul>{step.checks.map((check, index) => <li data-state={check.state} key={`${check.label}:${index}`}>
            {check.required ? translate('必需', 'Required') : translate('可选', 'Optional')} · {plainState(check.state, locale)} · {check.label}
            {check.detail && <p>{check.detail}</p>}
          </li>)}</ul>}
        </section>
      })}
    </details>
  </section>
}
