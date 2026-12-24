import {
  AlertTriangle,
  BadgeCheck,
  CheckCircle2,
  FlaskConical,
  ListChecks,
  ShieldCheck,
  XCircle,
} from 'lucide-react'
import {
  acceptanceStateLabel,
  acceptanceStateTone,
  activeDelivery,
  deliveryGateBlockers,
  deliveryStateLabel,
  deliveryStateTone,
  formatDateTime,
  jointStateLabel,
  jointStateTone,
  planProgress,
  shortHash,
  shortId,
  sortedSteps,
  stepStateLabel,
  stepStateTone,
  type Tone,
} from '../views/viewUtils'
import type { BenchPaneProps } from './DetailsTab'
import { FailureNote } from '../failurePresentation'

function tagForTone(tone: Tone): string {
  switch (tone) {
    case 'ok':
      return 'ok'
    case 'active':
    case 'info':
      return 'info'
    case 'warn':
      return 'warn'
    case 'error':
      return 'error'
    default:
      return 'idle'
  }
}

interface CheckItem {
  name?: string
  passed?: boolean
  detail?: string
}

function CheckRows({ checks }: { checks: CheckItem[] }) {
  return (
    <ul className="bench-check-list">
      {checks.map((check, index) => (
        <li key={`${check.name ?? 'check'}-${index}`} className={check.passed ? 'is-pass' : 'is-fail'}>
          {check.passed ? <CheckCircle2 size={13} /> : <XCircle size={13} />}
          <strong>{check.name || `检查 ${index + 1}`}</strong>
          {check.detail ? <span className="bench-muted">{check.detail}</span> : null}
        </li>
      ))}
    </ul>
  )
}

export default function ChecksTab({ projection, conversationId }: BenchPaneProps) {
  if (!projection || !conversationId) {
    return (
      <div className="bench-pane">
        <div className="bench-empty">
          <span className="bench-empty-icon">
            <ListChecks size={20} />
          </span>
          <strong>尚无检查结果</strong>
          <p>选择一个会话后，可以在这里查看交付门禁、联调测试、验证计数与步骤验收状态。</p>
        </div>
      </div>
    )
  }

  const gate = projection.deliveryGate
  const gateBlockers = deliveryGateBlockers(gate)
  const gateEnabled = gate?.enabled === true
  const joint = projection.jointTest
  const delivery = activeDelivery(projection)
  const verification = delivery?.evidence?.verification
  const plan = projection.plan ?? null
  const steps = sortedSteps(plan)
  const progress = planProgress(plan)
  const evidenceSteps = delivery?.evidence?.steps ?? []
  const testedSteps = evidenceSteps.filter((step) => (step.tests?.length ?? 0) > 0)
  const blockedCount = gateBlockers.length
  const hasAny =
    Boolean(gate) || Boolean(joint) || Boolean(delivery) || steps.length > 0

  if (!hasAny) {
    return (
      <div className="bench-pane">
        <div className="bench-empty">
          <span className="bench-empty-icon">
            <ListChecks size={20} />
          </span>
          <strong>尚无检查结果</strong>
          <p>
            当前会话还没有交付门禁、联调记录或方案步骤。方案生成并执行后，验证与验收结果会汇总在这里。
          </p>
        </div>
      </div>
    )
  }

  const latestJoint = joint?.latest ?? null
  const jointTags = joint?.blockers ?? []

  return (
    <div className="bench-pane bench-checks">
      {delivery ? (
        <div className="bench-checks-banner">
          <div className="bench-row bench-wrap">
            <ShieldCheck size={14} />
            <strong>当前交付 v{delivery.revision}</strong>
            <span className={`bench-tag bench-tag--${tagForTone(deliveryStateTone(delivery.state))}`}>
              {deliveryStateLabel(delivery.state)}
            </span>
            <span className="bench-muted">报告 #{delivery.reportSeq ?? '—'}</span>
          </div>
          <small className="bench-muted bench-mono" title={delivery.digest}>
            {shortHash(delivery.digest, 18)}
          </small>
        </div>
      ) : null}

      <section className="bench-section">
        <header className="bench-section-head">
          <h3>
            <ShieldCheck size={14} />
            交付门禁
          </h3>
          {gate ? (
            <span
              className={`bench-tag bench-tag--${
                !gateEnabled ? 'idle' : blockedCount > 0 ? 'warn' : 'ok'
              }`}
            >
              {!gateEnabled ? '未启用' : blockedCount > 0 ? `${blockedCount} 项阻塞` : '门禁通过'}
            </span>
          ) : (
            <span className="bench-muted">未提供</span>
          )}
        </header>
        {!gate ? (
          <p className="bench-muted bench-note">当前投影没有交付门禁信息。</p>
        ) : (
          <>
            <div className="bench-row bench-wrap bench-gate-meta">
              <span className="bench-muted">{gateEnabled ? '门禁已启用' : '门禁未启用'}</span>
              <span className="bench-muted">报告 #{gate.reportSeq ?? '—'}</span>
              {gate.actionId ? (
                <span className="bench-muted bench-mono" title={gate.actionId}>
                  动作 {shortId(gate.actionId, 12)}
                </span>
              ) : null}
            </div>
            {!gateEnabled ? (
              <p className="bench-muted bench-note">交付门禁未启用，不参与交付签收校验。</p>
            ) : gateBlockers.length > 0 ? (
              <ul className="bench-blocker-list">
                {gateBlockers.map((blocker, index) => (
                  <li key={`gate-blocker-${index}`}>
                    <AlertTriangle size={13} />
                    <span>{blocker}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="bench-ok-line">
                <CheckCircle2 size={13} />
                全部门禁条件已满足。
              </p>
            )}
          </>
        )}
      </section>

      {joint ? (
        <section className="bench-section">
          <header className="bench-section-head">
            <h3>
              <FlaskConical size={14} />
              联调测试
            </h3>
            <span className={`bench-tag bench-tag--${tagForTone(jointStateTone(joint.state))}`}>
              {jointStateLabel(joint.state)}
            </span>
          </header>
          <dl className="bench-kv">
            <div>
              <dt>是否必需</dt>
              <dd>{joint.required ? `必需${joint.requiredReason ? ` · ${joint.requiredReason}` : ''}` : '非必需'}</dd>
            </div>
            <div>
              <dt>运行器</dt>
              <dd>
                {joint.runner
                  ? `${joint.runner.configured ? '已配置' : '未配置'} · ${joint.runner.valid ? '有效' : '无效'}${
                      joint.runner.reason ? ` · ${joint.runner.reason}` : ''
                    }`
                  : '—'}
              </dd>
            </div>
            <div>
              <dt>修订</dt>
              <dd className="bench-mono">{shortHash(joint.revision, 16)}</dd>
            </div>
            <div>
              <dt>交付摘要</dt>
              <dd className="bench-mono" title={joint.deliveryDigest}>
                {shortHash(joint.deliveryDigest, 16)}
              </dd>
            </div>
          </dl>
          {joint.projects?.length ? (
            <div className="bench-row bench-wrap bench-joint-projects">
              {joint.projects.map((project) => (
                <span key={`${project.code}-${project.attemptId}`} className="bench-joint-project">
                  <span className="bench-code-chip">{project.code}</span>
                  <span className="bench-muted">
                    {shortId(project.attemptId, 10)} · {shortHash(project.commit, 8)}
                  </span>
                </span>
              ))}
            </div>
          ) : null}
          {jointTags.length > 0 ? (
            <ul className="bench-blocker-list">
              {jointTags.map((blocker, index) => (
                <li key={`joint-blocker-${index}`}>
                  <AlertTriangle size={13} />
                  <span>{blocker}</span>
                </li>
              ))}
            </ul>
          ) : null}
          {latestJoint ? (
            <div className="bench-joint-latest">
              <div className="bench-row bench-wrap">
                <strong className="bench-mono">#{latestJoint.attempt ?? 1}</strong>
                <span className={`bench-tag bench-tag--${tagForTone(jointStateTone(latestJoint.state))}`}>
                  {jointStateLabel(latestJoint.state)}
                </span>
                <span className="bench-muted">{formatDateTime(latestJoint.startedAt || latestJoint.createdAt)}</span>
                {latestJoint.endedAt ? (
                  <span className="bench-muted">→ {formatDateTime(latestJoint.endedAt)}</span>
                ) : null}
              </div>
              {latestJoint.error ? <div className="bench-error"><span>{latestJoint.error}</span></div> : null}
              {latestJoint.failureProjects?.length ? (
                <p className="bench-warn">失败项目：{latestJoint.failureProjects.join('、')}</p>
              ) : null}
              {latestJoint.result?.summary ? (
                <p className="bench-joint-summary">{latestJoint.result.summary}</p>
              ) : null}
              {latestJoint.result?.checks?.length ? (
                <CheckRows checks={latestJoint.result.checks} />
              ) : null}
            </div>
          ) : (
            <p className="bench-muted bench-note">尚未运行联调测试。</p>
          )}
          {joint.reason && !joint.canRun && !joint.canRerun ? (
            <p className="bench-muted bench-note">当前不可运行：{joint.reason}</p>
          ) : null}
          {joint.history && joint.history.length > 1 ? (
            <details className="bench-details">
              <summary>历史联调（{joint.history.length}）</summary>
              <ul className="bench-history-rows">
                {joint.history.map((item) => (
                  <li key={item.id}>
                    <span className="bench-mono">#{item.attempt ?? '—'}</span>
                    <span className={`bench-tag bench-tag--${tagForTone(jointStateTone(item.state))}`}>
                      {jointStateLabel(item.state)}
                    </span>
                    <span className="bench-muted">{shortId(item.id, 10)}</span>
                    <time className="bench-muted">{formatDateTime(item.createdAt)}</time>
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
        </section>
      ) : null}

      <section className="bench-section">
        <header className="bench-section-head">
          <h3>
            <BadgeCheck size={14} />
            验证结果
          </h3>
          {verification ? (
            <span className="counts">
              <b>{verification.passed} 通过</b>
              <b>{verification.failed} 失败</b>
            </span>
          ) : null}
        </header>
        {verification ? (
          verification.checks?.length ? (
            <CheckRows checks={verification.checks} />
          ) : (
            <p className="bench-muted bench-note">验证汇总没有逐项检查明细。</p>
          )
        ) : (
          <p className="bench-muted bench-note">
            {delivery ? '当前交付证据未附带验证结果汇总。' : '尚无交付修订，因此还没有验证汇总。'}
          </p>
        )}
      </section>

      <section className="bench-section">
        <header className="bench-section-head">
          <h3>
            <ListChecks size={14} />
            步骤验收
          </h3>
          <span className="bench-muted">
            {steps.length > 0 ? `${progress.done}/${progress.total} 步完成` : '尚无方案步骤'}
          </span>
        </header>
        {steps.length === 0 ? (
          <p className="bench-muted bench-note">当前会话没有方案步骤。</p>
        ) : (
          <ul className="bench-acceptance-rows">
            {steps.map((step, index) => (
              <li key={step.id}>
                <span className="bench-timeline-dot">{(step.orderIndex ?? index) + 1}</span>
                <div className="bench-stack">
                  <strong>
                    {step.projectCode || shortId(step.projectId, 6)} · {step.title || step.id}
                  </strong>
                  <small className="bench-muted">
                    {step.acceptance?.length
                      ? `验收标准：${step.acceptance.join('；')}`
                      : '无额外验收标准'}
                  </small>
                  {step.acceptanceNote ? (
                    <FailureNote className="bench-acceptance-note" text={step.acceptanceNote} />
                  ) : null}
                </div>
                <div className="bench-row bench-wrap bench-acceptance-tags">
                  <span className={`bench-tag bench-tag--${tagForTone(stepStateTone(step.state))}`}>
                    {stepStateLabel(step.state)}
                  </span>
                  {step.acceptanceState ? (
                    <span
                      className={`bench-tag bench-tag--${tagForTone(acceptanceStateTone(step.acceptanceState))}`}
                    >
                      验收 · {acceptanceStateLabel(step.acceptanceState)}
                    </span>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      {testedSteps.length > 0 ? (
        <section className="bench-section">
          <header className="bench-section-head">
            <h3>
              <FlaskConical size={14} />
              交付测试
            </h3>
            <span className="bench-muted">{testedSteps.length} 个步骤</span>
          </header>
          <div className="bench-test-groups">
            {testedSteps.map((step) => (
              <div key={step.stepId} className="bench-test-group">
                <strong>
                  {step.projectCode} · {step.title || step.stepId}
                </strong>
                <ul className="bench-test-rows">
                  {(step.tests ?? []).map((test, index) => (
                    <li key={`${step.stepId}-test-${index}`}>
                      <span>{test.summary || '测试'}</span>
                      <span className="counts">
                        <b>{test.passed} 通过</b>
                        <b>{test.failed} 失败</b>
                      </span>
                      <small className="bench-muted">共 {test.total}</small>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        </section>
      ) : null}
    </div>
  )
}
