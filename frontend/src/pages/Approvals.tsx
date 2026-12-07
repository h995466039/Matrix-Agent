import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  CheckCircle2,
  Clock3,
  ShieldAlert,
  ShieldCheck,
  X,
  XCircle,
} from 'lucide-react'
import { useState } from 'react'
import type { Approval, Run } from '../types'
import { HarnessTag } from '../components/HarnessTag'
import { useLocale } from '../LocaleContext'
import {
  formatTimestamp,
  getApprovalStateLabel,
  getRiskLabel,
  getRunStateLabel,
} from '../utils'

interface ApprovalsProps {
  approvals: Approval[]
  runs: Run[]
  onDecide: (approvalId: string, decision: 'approved' | 'rejected') => void
  onOpenRun: (runId: string) => void
}

type ApprovalFilter = 'pending' | 'resolved' | 'all'

function localized(locale: 'zh' | 'en', zh: string, en?: string) {
  if (locale === 'en') return en || zh
  return zh || en || ''
}

export function Approvals({
  approvals,
  runs,
  onDecide,
  onOpenRun,
}: ApprovalsProps) {
  const { locale, copy, t } = useLocale()
  const [filter, setFilter] = useState<ApprovalFilter>('pending')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const pendingApprovals = approvals.filter(
    (approval) => approval.state === 'pending',
  )
  const resolvedApprovals = approvals.filter(
    (approval) => approval.state !== 'pending',
  )
  const visibleApprovals =
    filter === 'pending'
      ? pendingApprovals
      : filter === 'resolved'
        ? resolvedApprovals
        : approvals
  const selected =
    visibleApprovals.find((approval) => approval.id === selectedId) ??
    visibleApprovals[0]
  const selectedRun = selected
    ? runs.find((run) => run.id === selected.runId)
    : undefined
  const highRiskPending = pendingApprovals.filter(
    (approval) => approval.risk === 'high',
  ).length

  return (
    <div className="page approvals-page">
      <header className="page-header approvals-page-header">
        <div>
          <div className="page-kicker">{copy.pages.approvals.kicker}</div>
          <h1 className="page-title">{copy.pages.approvals.title}</h1>
          <p className="page-subtitle">{copy.pages.approvals.subtitle}</p>
        </div>
        <div className="approvals-header-status">
          <span className="chip chip--amber">{copy.meta.demoTag}</span>
          <div className="approvals-queue-orbit">
            <span className="mono">{String(pendingApprovals.length).padStart(2, '0')}</span>
            <span className="mono-label">{copy.approvals.pendingTab}</span>
          </div>
          {highRiskPending > 0 ? (
            <span className="approvals-high-risk">
              <AlertTriangle size={12} aria-hidden="true" />
              {t(`${highRiskPending} 项高风险`, `${highRiskPending} high risk`)}
            </span>
          ) : null}
        </div>
      </header>

      <div className="approval-workbench">
        <aside className="approval-queue" aria-labelledby="approval-queue-title">
          <div className="approval-queue-head">
            <div>
              <h2 id="approval-queue-title">{t('审批队列', 'Approval queue')}</h2>
              <p>
                {t(
                  '待处理审批 · 后端事务裁决',
                  'Pending approvals · backend decisions',
                )}
              </p>
            </div>
            <span className="mono approval-queue-total">
              {String(approvals.length).padStart(2, '0')}
            </span>
          </div>

          <div
            className="segmented approval-filter"
            role="group"
            aria-label={t('审批记录筛选', 'Approval records filter')}
          >
            <button
              type="button"
              className={filter === 'pending' ? 'is-active' : ''}
              aria-pressed={filter === 'pending'}
              onClick={() => setFilter('pending')}
            >
              {copy.approvals.pendingTab}
              <span className="approval-filter-count">{pendingApprovals.length}</span>
            </button>
            <button
              type="button"
              className={filter === 'resolved' ? 'is-active' : ''}
              aria-pressed={filter === 'resolved'}
              onClick={() => setFilter('resolved')}
            >
              {copy.approvals.resolvedTab}
              <span className="approval-filter-count">{resolvedApprovals.length}</span>
            </button>
            <button
              type="button"
              className={filter === 'all' ? 'is-active' : ''}
              aria-pressed={filter === 'all'}
              onClick={() => setFilter('all')}
            >
              {copy.approvals.allTab}
            </button>
          </div>

          {visibleApprovals.length === 0 ? (
            <div className="empty-state approval-queue-empty">
              <strong>{copy.emptyStates.approvals.title}</strong>
              <p>{copy.emptyStates.approvals.description}</p>
            </div>
          ) : (
            <div className="approval-list">
              {visibleApprovals.map((approval) => (
                <button
                  key={approval.id}
                  type="button"
                  className={`approval-row ${
                    selected?.id === approval.id ? 'is-selected' : ''
                  }`}
                  aria-pressed={selected?.id === approval.id}
                  onClick={() => setSelectedId(approval.id)}
                >
                  <span
                    className={`approval-risk-stripe approval-risk-stripe--${approval.risk}`}
                    aria-hidden="true"
                  />
                  <span className="approval-row-topline">
                    <span className="mono">{approval.id}</span>
                    <span className="mono">{formatTimestamp(approval.requestedAt, locale)}</span>
                  </span>
                  <span className="approval-row-title">
                    {localized(locale, approval.title, approval.titleEn)}
                  </span>
                  <span className="approval-row-context">
                    <span className="mono">{approval.projectCode}</span>
                    <HarnessTag harness={approval.requestedBy} />
                    <span
                      className={`approval-risk-label approval-risk-label--${approval.risk}`}
                    >
                      {getRiskLabel(approval.risk, locale)}
                    </span>
                  </span>
                  <span className="approval-row-foot">
                    <ApprovalStateMark
                      state={approval.state}
                      label={getApprovalStateLabel(approval.state, locale)}
                    />
                    <ArrowUpRight size={14} aria-hidden="true" />
                  </span>
                </button>
              ))}
            </div>
          )}
        </aside>

        {selected ? (
          <article
            className={`approval-detail approval-detail--${selected.risk}`}
            aria-labelledby="approval-detail-title"
          >
            <span className="approval-detail-signal" aria-hidden="true" />
            <header className="approval-detail-header">
              <div className="approval-detail-topline">
                <span className="mono approval-detail-id">{selected.id}</span>
                <span
                  className={`approval-risk-badge approval-risk-badge--${selected.risk}`}
                >
                  {selected.risk === 'high' ? (
                    <ShieldAlert size={14} aria-hidden="true" />
                  ) : (
                    <ShieldCheck size={14} aria-hidden="true" />
                  )}
                  {getRiskLabel(selected.risk, locale)}
                </span>
                <ApprovalStateMark
                  state={selected.state}
                  label={getApprovalStateLabel(selected.state, locale)}
                />
              </div>
              <h2 id="approval-detail-title">
                {localized(locale, selected.title, selected.titleEn)}
              </h2>
              <p>
                {localized(
                  locale,
                  selected.requestedAction,
                  selected.requestedActionEn,
                )}
              </p>
            </header>

            <dl className="approval-meta-grid">
              <div>
                <dt>{copy.approvals.requestedBy}</dt>
                <dd>
                  <HarnessTag harness={selected.requestedBy} />
                </dd>
              </div>
              <div>
                <dt>{copy.approvals.requestedAt}</dt>
                <dd className="mono">{formatTimestamp(selected.requestedAt, locale)}</dd>
              </div>
              <div>
                <dt>{copy.approvals.riskLevel}</dt>
                <dd className={`risk-text risk-text--${selected.risk}`}>
                  {getRiskLabel(selected.risk, locale)}
                </dd>
              </div>
              <div>
                <dt>{t('项目仓库', 'Repository')}</dt>
                <dd className="mono">{selected.projectCode}</dd>
              </div>
            </dl>

            <section className="approval-section" aria-labelledby="approval-rationale-title">
              <div className="approval-section-label">
                <span className="mono-label">{copy.approvals.rationale}</span>
                <span className="approval-section-rule" aria-hidden="true" />
              </div>
              <h3 id="approval-rationale-title" className="sr-only">
                {copy.approvals.rationale}
              </h3>
              <p>
                {localized(
                  locale,
                  selected.rationale,
                  selected.rationaleEn,
                )}
              </p>
            </section>

            <section className="approval-section" aria-labelledby="approval-evidence-title">
              <div className="approval-section-label">
                <span className="mono-label" id="approval-evidence-title">
                  {copy.approvals.evidenceTitle}
                </span>
                <span className="approval-section-rule" aria-hidden="true" />
              </div>
              <ul className="approval-evidence-list">
                {selected.evidence.map((item, index) => (
                  <li key={`${selected.id}-evidence-${index}`}>
                    <span className="approval-evidence-mark" aria-hidden="true">
                      <Check size={12} />
                    </span>
                    <span>
                      {localized(
                        locale,
                        item,
                        selected.evidenceEn[index],
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            </section>

            <section className="approval-linked-run" aria-labelledby="approval-run-title">
              <div>
                <span className="mono-label" id="approval-run-title">
                  {copy.approvals.linkedRun}
                </span>
                <button
                  type="button"
                  className="approval-run-link"
                  onClick={() => onOpenRun(selected.runId)}
                >
                  <span className="mono">{selected.runId}</span>
                  <ArrowUpRight size={13} aria-hidden="true" />
                </button>
              </div>
              <div className="approval-run-context">
                {selectedRun ? (
                  <>
                    <span className="mono">{selectedRun.projectCode}</span>
                    <span className="approval-run-task">
                      {localized(locale, selectedRun.task, selectedRun.taskEn)}
                    </span>
                    <span
                      className={`mission-run-state mission-run-state--${selectedRun.state}`}
                    >
                      <span className={`dot dot--${selectedRun.state}`} aria-hidden="true" />
                      {getRunStateLabel(selectedRun.state, locale)}
                    </span>
                  </>
                ) : (
                  <span className="approval-run-closed">
                    {t('关联运行记录已关闭', 'Linked run record is closed')}
                  </span>
                )}
              </div>
            </section>

            {selected.state === 'pending' ? (
              <footer className="approval-actions">
                <div>
                  <span className="mono-label">{t('人工裁决', 'Operator decision')}</span>
                  <p>
                    {t(
                      '裁决会写入后端审计记录，且无法在已处理后撤回。',
                      'The decision is persisted in the backend audit trail and cannot be reopened after resolution.',
                    )}
                  </p>
                </div>
                <div className="approval-action-buttons">
                  <button
                    type="button"
                    className="button button--danger"
                    onClick={() => onDecide(selected.id, 'rejected')}
                  >
                    <X size={15} aria-hidden="true" />
                    {copy.actions.reject}
                  </button>
                  <button
                    type="button"
                    className="button button--primary"
                    onClick={() => onDecide(selected.id, 'approved')}
                  >
                    <Check size={15} aria-hidden="true" />
                    {copy.actions.approve}
                  </button>
                </div>
              </footer>
            ) : (
              <div
                className={`approval-resolved approval-resolved--${selected.state}`}
                role="status"
              >
                {selected.state === 'approved' ? (
                  <CheckCircle2 size={18} aria-hidden="true" />
                ) : (
                  <XCircle size={18} aria-hidden="true" />
                )}
                <span>
                  <strong>
                    {getApprovalStateLabel(selected.state, locale)}
                    {' · '}
                    {t('已由操作员处理', 'resolved by operator')}
                  </strong>
                  <span>
                    {selected.state === 'approved'
                      ? t(
                          '该操作已由后端记录为获授权。',
                          'The action was authorized and recorded by the backend.',
                        )
                      : t(
                          '请求已关闭，未授权执行该操作。',
                          'The request is closed without authorizing the action.',
                        )}
                  </span>
                </span>
              </div>
            )}
          </article>
        ) : (
          <div className="approval-detail-empty">
            <Clock3 size={22} aria-hidden="true" />
            <div>
              <strong>{t('尚未选择审批', 'No approval selected')}</strong>
              <p>
                {t(
                  '从左侧队列选择一条审批，查看风险、证据与关联运行节点。',
                  'Pick an approval from the queue to inspect its risk, evidence and linked run.',
                )}
              </p>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

function ApprovalStateMark({
  state,
  label,
}: {
  state: Approval['state']
  label: string
}) {
  return (
    <span className={`approval-state-mark approval-state-mark--${state}`}>
      {state === 'approved' ? (
        <CheckCircle2 size={13} aria-hidden="true" />
      ) : state === 'rejected' ? (
        <XCircle size={13} aria-hidden="true" />
      ) : (
        <span className="dot dot--waiting" aria-hidden="true" />
      )}
      <span>{label}</span>
    </span>
  )
}
