import { useEffect, useState } from 'react'
import {
  applyStudioWorkflowRunAction,
  getStudioWorkflowRun,
  listStudioWorkflowRunEvents,
  p1ErrorMessage,
  type P1WorkflowRun,
  type P1WorkflowRunActionBody,
  type P1WorkflowRunEvent,
  type P1WorkflowRunStep,
} from './p1Api'
import {
  ErrorNotice,
  Field,
  LoadingLine,
  OkNotice,
  Section,
  StateBadge,
  formatStamp,
  prettyJson,
  t,
  useWriteKey,
  type P1Locale,
} from './p1Ui'

type RunAction = P1WorkflowRunActionBody['action']

interface Selection {
  stepId: string
  attemptId: string
}

function nextSelection(prev: Selection, steps: P1WorkflowRunStep[], preferLatestAttempt = false): Selection {
  let step = steps.find(candidate => candidate.stepId === prev.stepId)
  if (!step) {
    for (const state of ['waiting_decision', 'waiting_reply', 'failed', 'running']) {
      const match = steps.find(candidate => candidate.state === state)
      if (match) {
        step = match
        break
      }
    }
  }
  if (!step) step = steps[0]
  if (!step) return { stepId: '', attemptId: '' }
  const attempts = Array.isArray(step.attempts) ? step.attempts : []
  const keepAttempt =
    !preferLatestAttempt &&
    prev.stepId === step.stepId &&
    attempts.some(attempt => attempt.attemptId === prev.attemptId)
  const attemptId = keepAttempt ? prev.attemptId : attempts[attempts.length - 1]?.attemptId ?? ''
  return { stepId: step.stepId, attemptId }
}

function latestAttemptId(step: P1WorkflowRunStep): string {
  const attempts = Array.isArray(step.attempts) ? step.attempts : []
  return attempts[attempts.length - 1]?.attemptId ?? ''
}

interface WorkflowRunInspectorProps {
  locale: P1Locale
  runIdInput: string
  onRunIdInputChange: (value: string) => void
  inspectRequest: { runId: string; nonce: number } | null
  onInspect: (runId: string) => void
}

export function WorkflowRunInspector({
  locale,
  runIdInput,
  onRunIdInputChange,
  inspectRequest,
  onInspect,
}: WorkflowRunInspectorProps) {
  const [run, setRun] = useState<P1WorkflowRun | null>(null)
  const [events, setEvents] = useState<P1WorkflowRunEvent[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [selection, setSelection] = useState<Selection>({ stepId: '', attemptId: '' })
  const [message, setMessage] = useState('')
  const [reason, setReason] = useState('')
  const [actionBusy, setActionBusy] = useState('')
  const [actionError, setActionError] = useState('')
  const [actionOk, setActionOk] = useState('')
  const actionKey = useWriteKey()

  useEffect(() => {
    if (!inspectRequest || !inspectRequest.runId) return
    const runId = inspectRequest.runId
    let cancelled = false
    setLoading(true)
    setError('')
    setActionError('')
    setActionOk('')
    void (async () => {
      try {
        const [runData, eventData] = await Promise.all([
          getStudioWorkflowRun(runId),
          listStudioWorkflowRunEvents(runId, 0),
        ])
        if (cancelled) return
        setRun(runData)
        setEvents(Array.isArray(eventData.items) ? eventData.items : [])
        setSelection(prev => nextSelection(prev, Array.isArray(runData.steps) ? runData.steps : []))
      } catch (caught) {
        if (cancelled) return
        setRun(null)
        setEvents([])
        setError(p1ErrorMessage(caught, locale))
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [inspectRequest, locale])

  const steps = run && Array.isArray(run.steps) ? run.steps : []
  const selectedStep = steps.find(step => step.stepId === selection.stepId) ?? null
  const attempts = selectedStep && Array.isArray(selectedStep.attempts) ? selectedStep.attempts : []
  const selectedAttempt = attempts.find(attempt => attempt.attemptId === selection.attemptId) ?? null

  async function sendAction(action: RunAction, scope: 'run' | 'step') {
    if (!run) return
    const body: P1WorkflowRunActionBody = { revision: run.revision, action }
    if (scope === 'step') {
      if (!selection.stepId || !selection.attemptId) {
        setActionError(t(locale, '请先选择步骤和尝试。', 'Select a step and attempt first.'))
        return
      }
      body.stepId = selection.stepId
      body.attemptId = selection.attemptId
      if (action === 'message') {
        if (!message.trim()) {
          setActionError(t(locale, 'message 动作需要填写消息内容。', 'The message action requires a message.'))
          return
        }
        body.message = message.trim()
      } else if (action === 'retry') {
        if (message.trim()) body.message = message.trim()
      } else if ((action === 'approve' || action === 'reject') && reason.trim()) {
        body.reason = reason.trim()
      }
    } else if (reason.trim()) {
      body.reason = reason.trim()
    }
    setActionBusy(`${action}:${scope}`)
    setActionError('')
    setActionOk('')
    try {
      const result = await applyStudioWorkflowRunAction(
        run.runId,
        body,
        actionKey.keyFor(JSON.stringify([run.runId, body])),
      )
      actionKey.reset()
      setActionOk(
        t(
          locale,
          `动作 ${action} 完成：state=${result.state}，revision=${result.revision}。`,
          `Action ${action} applied: state=${result.state}, revision=${result.revision}.`,
        ),
      )
      try {
        const [runData, eventData] = await Promise.all([
          getStudioWorkflowRun(run.runId),
          listStudioWorkflowRunEvents(run.runId, 0),
        ])
        setRun(runData)
        setEvents(Array.isArray(eventData.items) ? eventData.items : [])
        setSelection(prev =>
          nextSelection(prev, Array.isArray(runData.steps) ? runData.steps : [], action === 'retry'),
        )
      } catch (caught) {
        setActionError(p1ErrorMessage(caught, locale))
      }
    } catch (caught) {
      setActionError(p1ErrorMessage(caught, locale))
    } finally {
      setActionBusy('')
    }
  }

  return (
    <Section
      title={t(locale, '工作流运行', 'Workflow run')}
      subtitle={t(
        locale,
        'GET /studio/workflow-runs/:rid 与 /events?after=0；动作基于运行修订、选中步骤与最新尝试。',
        'GET /studio/workflow-runs/:rid and /events?after=0; actions use the run revision with the selected step and latest attempt.',
      )}
      actions={
        run ? (
          <button
            type="button"
            className="studio-p1-btn"
            onClick={() => onInspect(run.runId)}
            disabled={loading}
          >
            {loading ? t(locale, '刷新中…', 'Refreshing…') : t(locale, '刷新运行', 'Refresh run')}
          </button>
        ) : undefined
      }
    >
      <div className="studio-p1-inline">
        <Field label="runId" className="studio-p1-field--grow">
          <input
            value={runIdInput}
            onChange={event => onRunIdInputChange(event.target.value)}
            placeholder="WF-..."
          />
        </Field>
        <button
          type="button"
          className="studio-p1-btn studio-p1-btn--primary"
          onClick={() => onInspect(runIdInput)}
          disabled={loading || runIdInput.trim() === ''}
        >
          {t(locale, '加载运行', 'Load run')}
        </button>
      </div>

      <ErrorNotice message={error} />
      {loading ? <LoadingLine>{t(locale, '运行详情加载中…', 'Loading run details…')}</LoadingLine> : null}

      {run ? (
        <div className="studio-p1-stack">
          <div className="studio-p1-kv">
            <span className="studio-p1-mono">{run.runId}</span>
            <StateBadge state={run.state} />
            <span>revision {run.revision}</span>
            {run.workflowId ? <span>workflow {run.workflowId}{run.definitionVersion ? ` v${run.definitionVersion}` : ''}</span> : <span>{t(locale, 'AI 计划运行', 'AI plan run')}</span>}
            {run.conversationId ? <span>conversation {run.conversationId}</span> : null}
            {run.approval ? <span>approval {run.approval}</span> : null}
            <span>execute {String(Boolean(run.execute))}</span>
            {typeof run.dispatchCount === 'number' ? <span>dispatch {run.dispatchCount}</span> : null}
          </div>
          {run.goal ? <p className="studio-p1-goal">{run.goal}</p> : null}
          {run.error ? <ErrorNotice message={`${t(locale, '运行错误：', 'Run error: ')}${run.error}`} /> : null}
          {run.summary ? <pre className="studio-p1-pre studio-p1-pre--short">{run.summary}</pre> : null}

          <h4 className="studio-p1-subhead">{t(locale, '步骤', 'Steps')}</h4>
          {steps.length === 0 ? (
            <p className="studio-p1-empty">{t(locale, '该运行没有步骤。', 'This run has no steps.')}</p>
          ) : (
            <ul className="studio-p1-list" aria-label={t(locale, '运行步骤', 'Run steps')}>
              {steps.map(step => {
                const gate = typeof step.gate === 'string' ? step.gate.trim() !== '' : step.gate === true
                return (
                  <li key={step.stepId}>
                    <button
                      type="button"
                      className={`studio-p1-row-btn${selection.stepId === step.stepId ? ' is-selected' : ''}`}
                      aria-pressed={selection.stepId === step.stepId}
                      onClick={() => setSelection({ stepId: step.stepId, attemptId: latestAttemptId(step) })}
                    >
                      <span className="studio-p1-mono">
                        {step.stepId}
                        {gate ? ' · gate' : ''}
                        {step.title ? ` · ${step.title}` : ''}
                      </span>
                      <span className="studio-p1-meta">
                        <StateBadge state={step.state} />
                        {' '}
                        {step.projectId ? `project ${step.projectId} · ` : ''}
                        attempts {Array.isArray(step.attempts) ? step.attempts.length : 0}
                      </span>
                    </button>
                  </li>
                )
              })}
            </ul>
          )}

          {selectedStep ? (
            <div className="studio-p1-viewer">
              <div className="studio-p1-kv">
                <span>
                  {t(locale, '选中步骤', 'Selected step')} <span className="studio-p1-mono">{selectedStep.stepId}</span>
                </span>
                <StateBadge state={selectedStep.state} />
                {selectedStep.workerId ? <span>worker {selectedStep.workerId}</span> : null}
                {selectedStep.projectId ? <span>project {selectedStep.projectId}</span> : null}
                {selectedStep.error ? <span>{t(locale, '错误：', 'error: ')}{selectedStep.error}</span> : null}
              </div>
              {attempts.length === 0 ? (
                <p className="studio-p1-empty">{t(locale, '该步骤暂无尝试。', 'No attempts for this step yet.')}</p>
              ) : (
                <>
                  <div className="studio-p1-chips" role="group" aria-label={t(locale, '步骤尝试', 'Step attempts')}>
                    {attempts.map(attempt => (
                      <button
                        key={attempt.attemptId}
                        type="button"
                        aria-pressed={selection.attemptId === attempt.attemptId}
                        className={`studio-p1-chip studio-p1-chip--btn${selection.attemptId === attempt.attemptId ? ' is-selected' : ''}`}
                        onClick={() => setSelection(prev => ({ ...prev, attemptId: attempt.attemptId }))}
                      >
                        <span className="studio-p1-mono">{attempt.attemptId}</span> · {attempt.state}
                        {Array.isArray(attempt.messages) && attempt.messages.length > 0 ? ` · msg ${attempt.messages.length}` : ''}
                      </button>
                    ))}
                  </div>
                  {selectedAttempt ? (
                    <div className="studio-p1-stack">
                      <div className="studio-p1-kv">
                        <span>
                          {t(locale, '选中尝试', 'Selected attempt')}{' '}
                          <span className="studio-p1-mono">{selectedAttempt.attemptId}</span>
                        </span>
                        <StateBadge state={selectedAttempt.state} />
                        {selectedAttempt.error ? <span>{t(locale, '错误：', 'error: ')}{selectedAttempt.error}</span> : null}
                      </div>
                      {Array.isArray(selectedAttempt.messages) && selectedAttempt.messages.length > 0 ? (
                        <ul className="studio-p1-list">
                          {selectedAttempt.messages.map((entry, index) => (
                            <li key={index} className="studio-p1-msg">
                              <span className="studio-p1-meta">
                                {entry.role ?? 'user'}
                                {entry.time ? ` · ${formatStamp(entry.time)}` : ''}
                              </span>
                              <span>{entry.text ?? ''}</span>
                            </li>
                          ))}
                        </ul>
                      ) : null}
                      {selectedAttempt.output !== undefined && selectedAttempt.output !== null ? (
                        <details>
                          <summary>{t(locale, '尝试输出', 'Attempt output')}</summary>
                          <pre className="studio-p1-pre studio-p1-pre--short">{prettyJson(selectedAttempt.output)}</pre>
                        </details>
                      ) : null}
                    </div>
                  ) : null}
                </>
              )}
            </div>
          ) : null}

          <h4 className="studio-p1-subhead">{t(locale, '事件（after=0）', 'Events (after=0)')}</h4>
          {events.length === 0 ? (
            <p className="studio-p1-empty">{t(locale, '暂无事件。', 'No events yet.')}</p>
          ) : (
            <ul className="studio-p1-list studio-p1-list--scroll" aria-label={t(locale, '运行事件', 'Run events')}>
              {events.map(event => (
                <li key={event.seq} className="studio-p1-event">
                  <span className="studio-p1-meta">
                    #{event.seq} · rev {event.revision} · {formatStamp(event.time)}
                    {event.stepId ? ` · ${event.stepId}` : ''}
                    {event.attemptId ? ` · ${event.attemptId}` : ''}
                  </span>
                  <span>
                    <StateBadge state={event.kind} /> {event.text}
                  </span>
                </li>
              ))}
            </ul>
          )}

          <div className="studio-p1-viewer">
            <h4 className="studio-p1-subhead">{t(locale, '运行动作', 'Run actions')}</h4>
            <div className="studio-p1-grid">
              <Field
                label={t(locale, 'message（message 必填 / retry 可选）', 'message (required for message, optional for retry)')}
                className="studio-p1-field--wide"
              >
                <textarea
                  rows={2}
                  value={message}
                  onChange={event => setMessage(event.target.value)}
                  placeholder={t(locale, '发给等待回复步骤的补充内容', 'Message for a waiting/running step')}
                />
              </Field>
              <Field
                label={t(locale, 'reason（pause/resume/stop/approve/reject 可选）', 'reason (optional for pause/resume/stop/approve/reject)')}
                className="studio-p1-field--wide"
              >
                <input
                  value={reason}
                  onChange={event => setReason(event.target.value)}
                  placeholder={t(locale, '原因或审批意见（1–2000 字符）', 'Reason or approval note (1–2000 chars)')}
                />
              </Field>
            </div>
            <p className="studio-p1-hint">
              {t(locale, '步骤级动作目标', 'Step-level target')}: step {selection.stepId || '—'} · attempt{' '}
              {selection.attemptId || '—'}
            </p>
            <div className="studio-p1-actions" role="group" aria-label={t(locale, '运行级动作', 'Run-level actions')}>
              <span className="studio-p1-field-label">{t(locale, '运行级', 'Run')}:</span>
              <button type="button" className="studio-p1-btn" disabled={actionBusy !== ''} onClick={() => void sendAction('pause', 'run')}>
                {actionBusy === 'pause:run' ? '…' : t(locale, '暂停 pause', 'Pause')}
              </button>
              <button type="button" className="studio-p1-btn" disabled={actionBusy !== ''} onClick={() => void sendAction('resume', 'run')}>
                {actionBusy === 'resume:run' ? '…' : t(locale, '恢复 resume', 'Resume')}
              </button>
              <button type="button" className="studio-p1-btn studio-p1-btn--danger" disabled={actionBusy !== ''} onClick={() => void sendAction('stop', 'run')}>
                {actionBusy === 'stop:run' ? '…' : t(locale, '停止 stop', 'Stop')}
              </button>
            </div>
            <div className="studio-p1-actions" role="group" aria-label={t(locale, '步骤级动作', 'Step-level actions')}>
              <span className="studio-p1-field-label">{t(locale, '步骤级', 'Step')}:</span>
              <button
                type="button"
                className="studio-p1-btn studio-p1-btn--primary"
                disabled={actionBusy !== '' || !selection.stepId || !selection.attemptId}
                onClick={() => void sendAction('message', 'step')}
              >
                {actionBusy === 'message:step' ? '…' : t(locale, '消息 message', 'Message')}
              </button>
              <button
                type="button"
                className="studio-p1-btn"
                disabled={actionBusy !== '' || !selection.stepId || !selection.attemptId}
                onClick={() => void sendAction('retry', 'step')}
              >
                {actionBusy === 'retry:step' ? '…' : t(locale, '重试 retry', 'Retry')}
              </button>
              <button
                type="button"
                className="studio-p1-btn"
                disabled={actionBusy !== '' || !selection.stepId || !selection.attemptId}
                onClick={() => void sendAction('approve', 'step')}
              >
                {actionBusy === 'approve:step' ? '…' : t(locale, '批准 approve', 'Approve')}
              </button>
              <button
                type="button"
                className="studio-p1-btn studio-p1-btn--danger"
                disabled={actionBusy !== '' || !selection.stepId || !selection.attemptId}
                onClick={() => void sendAction('reject', 'step')}
              >
                {actionBusy === 'reject:step' ? '…' : t(locale, '退回 reject', 'Reject')}
              </button>
            </div>
            <ErrorNotice message={actionError} />
            <OkNotice message={actionOk} />
          </div>
        </div>
      ) : (
        !loading && !error ? (
          <p className="studio-p1-empty">
            {t(locale, '输入 runId 加载运行，或从上方创建计划后自动加载。', 'Enter a runId to load a run, or create a plan above to load it automatically.')}
          </p>
        ) : null
      )}
    </Section>
  )
}
