import {
  Check,
  CircleAlert,
  GitBranch,
  Link2,
  ShieldCheck,
  Snowflake,
  Workflow,
} from 'lucide-react'
import type { CollaborationSnapshot } from '../types'
import { useLocale } from '../LocaleContext'
import { RepoRelationGraph } from './RepoRelationGraph'

interface CollaborationCockpitProps {
  snapshot: CollaborationSnapshot
  busy: boolean
  onApprovePlan: () => void
  onResolveDecision: (decisionId: string) => void
  onAcceptStep: (stepId: string) => void
  onReworkStep: (stepId: string) => void
  onRetryStep: (stepId: string) => void
  onSkipStep: (stepId: string) => void
  onFreezeInterface: (interfaceId: string) => void
  onOpenRun: (runId: string) => void
}

const PHASES: Array<{ key: string; zh: string; en: string }> = [
  { key: 'analyzing', zh: '分析', en: 'Analyze' },
  { key: 'aligning', zh: '方案对齐', en: 'Align' },
  { key: 'implementing', zh: '执行', en: 'Execute' },
  { key: 'verifying', zh: '协同验证', en: 'Verify' },
  { key: 'completed', zh: '完成', en: 'Done' },
]

const STEP_LABEL: Record<string, [string, string]> = {
  pending: ['未就绪', 'Pending'],
  ready: ['可执行', 'Ready'],
  running: ['执行中', 'Running'],
  review: ['待验收', 'Review'],
  blocked: ['受阻', 'Blocked'],
  done: ['已完成', 'Done'],
  failed: ['失败', 'Failed'],
  canceled: ['已取消', 'Canceled'],
}

const DECISION_LABEL: Record<string, [string, string]> = {
  repo_routing: ['仓库路由', 'Repository routing'],
  plan_alignment: ['方案对齐', 'Plan alignment'],
  interface_conflict: ['接口冲突', 'Interface conflict'],
  progress_drift: ['进度偏差', 'Progress drift'],
  verification: ['验证结论', 'Verification'],
  risk_routing: ['风险路由', 'Risk routing'],
}

function phaseIndex(phase: string | undefined) {
  if (phase === 'aligning') return 1
  if (phase === 'planned' || phase === 'implementing' || phase === 'reworking') return 2
  if (phase === 'verifying') return 3
  if (phase === 'completed') return 4
  if (phase === 'canceled') return 4
  return 0
}

export function CollaborationCockpit({
  snapshot,
  busy,
  onApprovePlan,
  onResolveDecision,
  onAcceptStep,
  onReworkStep,
  onRetryStep,
  onSkipStep,
  onFreezeInterface,
  onOpenRun,
}: CollaborationCockpitProps) {
  const { t } = useLocale()
  // The cockpit is fed by /missions/:id/collaboration. Older control planes and
  // partial payloads may omit the task-level board arrays; default them here so
  // one missing field cannot blank the whole collaboration room.
  const plan = snapshot.plan
  const steps = snapshot.steps ?? []
  const acks = snapshot.acks ?? []
  const interfaces = snapshot.interfaces ?? []
  const decisions = snapshot.decisions ?? []
  const verifications = snapshot.verifications ?? []
  const phase = snapshot.mission?.phase ?? 'draft'
  const activeIndex = phaseIndex(phase)
  const grouped = new Map<string, typeof steps>()
  for (const step of steps) {
    const list = grouped.get(step.projectCode) ?? []
    list.push(step)
    grouped.set(step.projectCode, list)
  }
  const openDecisions = decisions.filter((item) => item.state === 'needs_human')
  const canApprove = plan && plan.state !== 'aligned' && plan.state !== 'superseded'

  return (
    <section className="task-board collaboration-cockpit">
      <header className="task-board__head">
        <div>
          <span className="mono-label">{t('任务驾驶舱', 'Task cockpit')}</span>
          <h2>{t('计划、执行与验证', 'Plan, execution & verification')}</h2>
        </div>
        <div className="task-board__head-meta">
          {openDecisions.length ? (
            <span className="pill pill--danger">
              <CircleAlert size={13} aria-hidden="true" />
              {openDecisions.length} {t('项待裁决', 'open decisions')}
            </span>
          ) : null}
          <span className={`state-pill is-${phase}`}>
            {phase}
          </span>
        </div>
      </header>

      <ol className="phase-track">
        {PHASES.map((phase, index) => (
          <li
            key={phase.key}
            className={`${index < activeIndex ? 'is-done' : ''} ${
              index === activeIndex ? 'is-active' : ''
            }`}
          >
            <span className="phase-track__dot" aria-hidden="true">
              {index < activeIndex ? <Check size={12} /> : index + 1}
            </span>
            <span>{t(phase.zh, phase.en)}</span>
          </li>
        ))}
      </ol>

      <RepoRelationGraph
        mission={snapshot.mission}
        threads={snapshot.threads}
        runs={snapshot.turns}
        relations={snapshot.relations}
        edges={snapshot.edges}
        messages={snapshot.messages}
        onOpenRun={onOpenRun}
      />

      <div className="task-board__columns">
        <section className="board-card board-card--plan">
          <div className="board-card__title">
            <Workflow size={15} aria-hidden="true" />
            <strong>{t('协作计划', 'Collaboration plan')}</strong>
            {plan ? <span className="pill">v{plan.version}</span> : null}
          </div>
          {plan ? (
            <>
              <p className="board-card__summary">{plan.summary}</p>
              <div className="board-card__meta">
                <span className="mono-label">{plan.state}</span>
                <div className="ack-row">
                  {acks.map((ack) => (
                    <span
                      className={`pill ${
                        ack.state === 'accepted'
                          ? 'pill--ok'
                          : ack.state === 'changes_requested'
                            ? 'pill--danger'
                            : ''
                      }`}
                      key={ack.projectId}
                      title={ack.note}
                    >
                      {ack.projectCode} · {ack.state}
                    </span>
                  ))}
                </div>
              </div>
              {canApprove ? (
                <button
                  type="button"
                  className="button button--secondary button--sm"
                  disabled={busy}
                  onClick={onApprovePlan}
                >
                  <ShieldCheck size={14} aria-hidden="true" />
                  {t('人工批准当前计划', 'Approve current plan')}
                </button>
              ) : null}
            </>
          ) : (
            <p className="board-card__summary">
              {t('仓库分析完成后会生成计划。', 'A plan appears after repository analysis.')}
            </p>
          )}
        </section>

        <section className="board-card board-card--steps">
          <div className="board-card__title">
            <GitBranch size={15} aria-hidden="true" />
            <strong>{t('步骤', 'Steps')}</strong>
            <span className="pill">{steps.length}</span>
          </div>
          <div className="step-groups">
            {[...grouped.entries()].map(([projectCode, list]) => (
              <div className="step-group" key={projectCode}>
                <span className="mono-label">{projectCode}</span>
                <ul>
                  {list.map((step) => {
                    const checks = step.acceptanceChecks ?? []
                    const passedChecks = checks.filter(
                      (check) => check.state === 'passed',
                    ).length
                    const inReview = step.state === 'review'
                    const needsRework =
                      step.acceptanceState === 'rework' ||
                      step.state === 'failed' ||
                      step.state === 'blocked'
                    return (
                      <li key={step.id} className={`is-${step.state}`}>
                        <span className="step-title">{step.title}</span>
                        <span className="step-meta">
                          {t(
                            STEP_LABEL[step.state]?.[0] ?? step.state,
                            STEP_LABEL[step.state]?.[1] ?? step.state,
                          )}
                          {step.acceptanceState === 'accepted'
                            ? t(' · 已接受', ' · accepted')
                            : step.acceptanceState === 'waived'
                              ? t(' · 已豁免', ' · waived')
                              : ''}
                          {' · '}
                          {step.progress}%
                        </span>
                        <span className="step-bar" aria-hidden="true">
                          <span style={{ width: `${step.progress}%` }} />
                        </span>
                        {step.acceptanceNote && (inReview || needsRework) ? (
                          <span className="step-acceptance-note">
                            {step.acceptanceNote}
                          </span>
                        ) : null}
                        {checks.length ? (
                          <details className="step-acceptance">
                            <summary>
                              {t('验收检查', 'Acceptance checks')} ·{' '}
                              {passedChecks}/{checks.length}
                            </summary>
                            <ul>
                              {checks.map((check) => (
                                <li
                                  key={check.label}
                                  className={`is-${check.state}`}
                                >
                                  <span>{check.label}</span>
                                  <span className="mono">
                                    {check.state}
                                    {check.detail ? ` · ${check.detail}` : ''}
                                  </span>
                                </li>
                              ))}
                            </ul>
                          </details>
                        ) : null}
                        <span className="step-actions">
                          {inReview ? (
                            <>
                              <button
                                type="button"
                                className="text-button"
                                disabled={busy}
                                onClick={() => onAcceptStep(step.id)}
                              >
                                {t('接受', 'Accept')}
                              </button>
                              <button
                                type="button"
                                className="text-button"
                                disabled={busy}
                                onClick={() => onReworkStep(step.id)}
                              >
                                {t('返工', 'Rework')}
                              </button>
                            </>
                          ) : null}
                          {step.state === 'failed' || step.state === 'blocked' ? (
                            <button
                              type="button"
                              className="text-button"
                              disabled={busy}
                              onClick={() => onRetryStep(step.id)}
                            >
                              {t('重试', 'Retry')}
                            </button>
                          ) : null}
                          {inReview ||
                          step.state === 'failed' ||
                          step.state === 'blocked' ? (
                            <button
                              type="button"
                              className="text-button"
                              disabled={busy}
                              onClick={() => onSkipStep(step.id)}
                            >
                              {t('跳过', 'Skip')}
                            </button>
                          ) : null}
                        </span>
                      </li>
                    )
                  })}
                </ul>
              </div>
            ))}
            {steps.length === 0 ? (
              <p className="board-card__summary">
                {t('尚未生成步骤。', 'No steps yet.')}
              </p>
            ) : null}
          </div>
        </section>

        <section className="board-card board-card--interfaces">
          <div className="board-card__title">
            <Link2 size={15} aria-hidden="true" />
            <strong>{t('接口契约', 'Interface contracts')}</strong>
            <span className="pill">{interfaces.length}</span>
          </div>
          <ul className="interface-list">
            {interfaces.map((item) => (
              <li key={item.id} className={`is-${item.state}`}>
                <div className="interface-list__top">
                  <strong>
                    {item.fromProjectCode} ↔ {item.toProjectCode}
                  </strong>
                  <span className="pill">{item.state}</span>
                </div>
                <span className="interface-list__topic">
                  {item.topic || t('未命名接口', 'Untitled interface')}
                </span>
                <span className="interface-list__meta mono">
                  owner {item.ownerProjectCode} · v{item.version} ·{' '}
                  {item.contractChecksum
                    ? item.contractChecksum.slice(0, 12)
                    : t('缺契约', 'missing contract')}
                </span>
                {item.contractContent ? (
                  <details className="interface-contract">
                    <summary>{t('查看契约', 'View contract')}</summary>
                    <pre>{item.contractContent}</pre>
                  </details>
                ) : null}
                {item.contractChecksum &&
                item.state !== 'frozen' &&
                item.state !== 'conflict' ? (
                  <button
                    type="button"
                    className="text-button"
                    disabled={busy}
                    onClick={() => onFreezeInterface(item.id)}
                  >
                    <Snowflake size={12} aria-hidden="true" />
                    {t('冻结接口', 'Freeze interface')}
                  </button>
                ) : null}
              </li>
            ))}
            {interfaces.length === 0 ? (
              <li className="board-card__summary">
                {t('暂无接口记录。', 'No interfaces yet.')}
              </li>
            ) : null}
          </ul>
        </section>

        <section className="board-card board-card--verify">
          <div className="board-card__title">
            <ShieldCheck size={15} aria-hidden="true" />
            <strong>{t('协同验证', 'Verification')}</strong>
            <span className="pill">{verifications.length}</span>
          </div>
          <ul className="verification-list">
            {verifications.map((item) => (
              <li key={item.id} className={`is-${item.state}`}>
                <div className="verification-list__top">
                  <span className="mono-label">{item.scope}</span>
                  <strong>{item.subject}</strong>
                  <span className={`state-pill is-${item.state}`}>{item.state}</span>
                </div>
                <p>{item.summary}</p>
                <ul>
                  {item.checks.map((check) => (
                    <li key={check.label} className={`is-${check.state}`}>
                      <span>{check.label}</span>
                      <span className="mono">{check.detail}</span>
                    </li>
                  ))}
                </ul>
              </li>
            ))}
            {verifications.length === 0 ? (
              <li className="board-card__summary">
                {t('步骤完成后进入协同验证。', 'Verification starts after all steps complete.')}
              </li>
            ) : null}
          </ul>
        </section>
      </div>

      <section className="decision-queue">
        <div className="board-card__title">
          <strong>{t('协调员决策队列', 'Coordinator decisions')}</strong>
          {openDecisions.length ? (
            <span className="pill pill--danger">
              {openDecisions.length} {t('待处理', 'open')}
            </span>
          ) : null}
        </div>
        <ul className="decision-list">
          {decisions.slice(0, 10).map((decision) => (
            <li key={decision.id} className={`is-${decision.state}`}>
              <span className="pill">
                {t(
                  DECISION_LABEL[decision.category]?.[0] ?? decision.category,
                  DECISION_LABEL[decision.category]?.[1] ?? decision.category,
                )}
              </span>
              <strong>{decision.decision}</strong>
              <span className="mono">
                {Math.round(decision.confidence * 100)}%
              </span>
              <p>{decision.reason}</p>
              {decision.state === 'needs_human' ? (
                <button
                  type="button"
                  className="text-button"
                  disabled={busy}
                  onClick={() => onResolveDecision(decision.id)}
                >
                  {t('标记已处理', 'Resolve')}
                </button>
              ) : null}
            </li>
          ))}
          {decisions.length === 0 ? (
            <li className="board-card__summary">
              {t('协调员尚未产生决策。', 'The coordinator has not recorded a decision yet.')}
            </li>
          ) : null}
        </ul>
      </section>
    </section>
  )
}
