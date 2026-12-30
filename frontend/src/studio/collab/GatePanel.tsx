import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import {
  Bot,
  Check,
  Loader2,
  Plus,
  Shield,
  UserMinus,
  UserPlus,
} from 'lucide-react'
import { studioErrorText } from '../apiCore'
import { useStudioActions } from '../store'
import { formatRelativeTime } from '../types'
import { CfError, CfField, CfPill, ModalDialog } from '../components/ui'
import { listAgentSessions } from '../agents/agentApi'
import { agentStateLabel, type AgentSession } from '../agents/agentModel'
import { collabStore } from './collabStore'
import { useSuggestions } from './AssistanceProvider'
import { AgentTraits } from './TaskAssistance'
import {
  gateOptionLabel,
  gateOptionValue,
  gateResolutionDisplay,
  gateStateLabel,
  gateStateTone,
  parseLabelsInput,
  participantRoleLabel,
  runCanOperate,
  sessionStateLabel,
  sessionStateTone,
  sortGates,
  type CollabGate,
  type CollabParticipant,
  type CollabRun,
  type CollabTask,
} from './collabModel'

function GateCreateDialog({
  runId,
  tasks,
  onClose,
  onCreated,
}: {
  runId: string
  tasks: CollabTask[]
  onClose: () => void
  onCreated: (gate: CollabGate) => void
}) {
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [taskId, setTaskId] = useState('')
  const [optionsText, setOptionsText] = useState('')
  const [busy, setBusy] = useState(false)
  const [titleError, setTitleError] = useState<string | null>(null)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [submitErrorDetail, setSubmitErrorDetail] = useState<string | null>(null)
  const titleInputRef = useRef<HTMLInputElement>(null)
  const clearSubmitError = () => {
    if (submitError) setSubmitError(null)
    if (submitErrorDetail) setSubmitErrorDetail(null)
  }

  const submit = async (event?: FormEvent) => {
    event?.preventDefault()
    if (busy) return
    if (!title.trim()) {
      setTitleError('决策门标题不能为空。')
      setSubmitError(null)
      setSubmitErrorDetail(null)
      titleInputRef.current?.focus()
      return
    }
    setBusy(true)
    setTitleError(null)
    setSubmitError(null)
    setSubmitErrorDetail(null)
    try {
      const options = parseLabelsInput(optionsText)
      const gate = await collabStore.createGate(runId, {
        title: title.trim(),
        ...(description.trim() ? { description: description.trim() } : {}),
        ...(taskId ? { taskId } : {}),
        ...(options.length > 0 ? { options } : {}),
      })
      onCreated(gate)
    } catch (caught) {
      setSubmitError('创建决策门失败，已填写内容仍保留。请重试。')
      setSubmitErrorDetail(studioErrorText(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <ModalDialog
      title="新建决策门"
      subtitle="决策门用于需要人工或协调者裁决的协作节点（可选，不是交付签收）。"
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button type="submit" form="cf-gate-create-form" className="btn primary" disabled={busy}>
            {busy ? (
              <Loader2 size={14} className="page-spin" aria-hidden="true" />
            ) : (
              <Plus size={14} aria-hidden="true" />
            )}
            {busy ? '创建中…' : '创建决策门'}
          </button>
        </>
      }
    >
      <form
        id="cf-gate-create-form"
        className="cf-form"
        noValidate
        onSubmit={(event) => void submit(event)}
      >
        <CfField
          label={
            <>
              标题
              <span className="cf-field-required">必填</span>
            </>
          }
          htmlFor="cf-gate-create-title"
          error={titleError}
          errorId="cf-gate-create-title-error"
        >
          <input
            id="cf-gate-create-title"
            ref={titleInputRef}
            data-initial-focus
            className="cf-input"
            value={title}
            onChange={(event) => {
              const next = event.target.value
              setTitle(next)
              if (titleError && next.trim()) setTitleError(null)
              clearSubmitError()
            }}
            placeholder="例如：确认是否切换支付回调重试策略"
            disabled={busy}
            aria-invalid={Boolean(titleError)}
            aria-describedby="cf-gate-create-title-error"
          />
        </CfField>
        <CfField label="说明（可选）">
          <textarea
            className="cf-textarea"
            value={description}
            onChange={(event) => {
              setDescription(event.target.value)
              clearSubmitError()
            }}
            rows={3}
            placeholder="补充背景、影响范围或需要裁决的问题…"
            disabled={busy}
          />
        </CfField>
        <div className="cf-form-grid">
          <CfField label="关联任务（可选）">
            <select
              className="cf-select"
              value={taskId}
              onChange={(event) => {
                setTaskId(event.target.value)
                clearSubmitError()
              }}
              disabled={busy}
            >
              <option value="">不关联任务</option>
              {tasks.map((task) => (
                <option key={task.id} value={task.id}>
                  {task.title} · {task.id}
                </option>
              ))}
            </select>
          </CfField>
          <CfField label="可选项（逗号分隔，可选）" hint="留空时由操作员直接填写裁决结果。">
            <input
              className="cf-input"
              value={optionsText}
              onChange={(event) => {
                setOptionsText(event.target.value)
                clearSubmitError()
              }}
              placeholder="接受, 拒绝, 需要更多信息"
              disabled={busy}
            />
          </CfField>
        </div>
        <div className="cf-form-feedback">
          <CfError summary={submitError} message={submitErrorDetail} />
        </div>
      </form>
    </ModalDialog>
  )
}

function GateCard({
  gate,
  tasks,
  participants,
  canOperate,
}: {
  gate: CollabGate
  tasks: CollabTask[]
  participants: CollabParticipant[]
  canOperate: boolean
}) {
  const [resolution, setResolution] = useState('')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [errorDetail, setErrorDetail] = useState<string | null>(null)
  const open = gate.state === 'open'
  const canResolve = open && canOperate
  const task = gate.taskId ? tasks.find((item) => item.id === gate.taskId) ?? null : null
  const requester = gate.requestedBySessionId
    ? participants.find((item) => item.sessionId === gate.requestedBySessionId) ?? null
    : null
  const resolved = gateResolutionDisplay(gate)
  const options = gate.options.map((option, index) => ({
    key: `${index}:${gateOptionValue(option)}`,
    label: gateOptionLabel(option),
    value: gateOptionValue(option),
  }))

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (busy || !canResolve) return
    const finalResolution = resolution.trim()
    if (!finalResolution) {
      setError('请填写或选择裁决结果。')
      setErrorDetail(null)
      return
    }
    setBusy(true)
    setError(null)
    setErrorDetail(null)
    try {
      await collabStore.resolveGate(gate.id, {
        resolution: finalResolution,
        ...(note.trim() ? { note: note.trim() } : {}),
      })
      setNote('')
    } catch (caught) {
      setError('裁决提交失败，已填写内容仍保留。请重试。')
      setErrorDetail(studioErrorText(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <article className={`cf-gate-card ${open ? 'is-open' : ''}`}>
      <header className="cf-gate-head">
        <div className="cf-row-wrap">
          <Shield size={14} aria-hidden="true" />
          <b>{gate.title}</b>
          <CfPill tone={gateStateTone(gate.state)}>{gateStateLabel(gate.state)}</CfPill>
        </div>
        <small className="cf-muted" title={gate.createdAt}>
          {formatRelativeTime(gate.createdAt)}
        </small>
      </header>
      {gate.description ? <p className="cf-gate-desc">{gate.description}</p> : null}
      <div className="cf-gate-meta">
        {task ? (
          <span className="cf-meta-item">
            任务：<b>{task.title}</b> <small className="cf-mono cf-muted">{task.id}</small>
          </span>
        ) : null}
        {gate.requestedBySessionId ? (
          <span className="cf-meta-item">
            发起者：
            <button
              type="button"
              className="cf-link-btn"
              onClick={() =>
                void navigator.clipboard?.writeText(gate.requestedBySessionId ?? '').catch(() => undefined)
              }
              title={gate.requestedBySessionId}
            >
              {requester ? requester.title || requester.agentId || requester.sessionId : gate.requestedBySessionId}
            </button>
          </span>
        ) : null}
        {gate.taskId ? <small className="cf-mono cf-muted">决策门 {gate.id}</small> : null}
      </div>
      {options.length > 0 ? (
        <div className="cf-row-wrap">
          {options.map((option) => (
            <CfPill key={option.key} tone="muted">
              {option.label}
            </CfPill>
          ))}
        </div>
      ) : null}

      {canResolve ? (
        <form className="cf-gate-resolve" onSubmit={(event) => void submit(event)}>
          <CfField label="裁决结果" htmlFor={`cf-gate-resolution-${gate.id}`}>
            {options.length > 0 ? (
              <select
                id={`cf-gate-resolution-${gate.id}`}
                className="cf-select"
                value={resolution}
                onChange={(event) => {
                  setResolution(event.target.value)
                  if (error) setError(null)
                  if (errorDetail) setErrorDetail(null)
                }}
                disabled={busy}
              >
                <option value="">请选择裁决结果…</option>
                {options.map((option) => (
                  <option key={option.key} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            ) : (
              <input
                id={`cf-gate-resolution-${gate.id}`}
                className="cf-input"
                value={resolution}
                onChange={(event) => {
                  setResolution(event.target.value)
                  if (error) setError(null)
                  if (errorDetail) setErrorDetail(null)
                }}
                placeholder="填写裁决结果（必填）"
                disabled={busy}
              />
            )}
          </CfField>
          <CfField label="备注（可选）" htmlFor={`cf-gate-note-${gate.id}`}>
            <input
              id={`cf-gate-note-${gate.id}`}
              className="cf-input"
              value={note}
                onChange={(event) => {
                  setNote(event.target.value)
                  if (error) setError(null)
                  if (errorDetail) setErrorDetail(null)
                }}
              placeholder="补充说明或后续动作…"
              disabled={busy}
            />
          </CfField>
          <div className="cf-gate-feedback" aria-live="polite">
            <CfError summary={error} message={errorDetail} />
          </div>
          <div className="cf-row-wrap">
            <button type="submit" className="btn primary cf-btn-sm" disabled={busy}>
              {busy ? (
                <Loader2 size={13} className="page-spin" aria-hidden="true" />
              ) : (
                <Check size={13} aria-hidden="true" />
              )}
              {busy ? '提交中…' : '解决决策门'}
            </button>
          </div>
        </form>
      ) : open ? (
        <p className="cf-notice cf-notice--warn cf-gate-readonly">
          Run 已关闭，这里仅保留待裁决记录，不能再提交裁决。
        </p>
      ) : resolved ? (
        <div className="cf-gate-resolution">
          <small className="cf-muted">裁决结果</small>
          <p>
            <b>{resolved.resolution || '—'}</b>
            {resolved.note ? ` · ${resolved.note}` : ''}
          </p>
          <small className="cf-muted">
            由 {resolved.by || gate.resolvedBy || '—'} 于{' '}
            {resolved.at || gate.resolvedAt
              ? formatRelativeTime(resolved.at || gate.resolvedAt)
              : '—'}{' '}
            解决
          </small>
        </div>
      ) : (
        <p className="cf-muted">该决策门当前没有待裁决内容。</p>
      )}
    </article>
  )
}

export default function GatePanel({
  run,
  gates,
  tasks,
  participants,
}: {
  run: CollabRun
  gates: CollabGate[]
  tasks: CollabTask[]
  participants: CollabParticipant[]
}) {
  const actions = useStudioActions()
  const [createOpen, setCreateOpen] = useState(false)
  const sorted = useMemo(() => sortGates(gates), [gates])
  const openCount = sorted.filter((gate) => gate.state === 'open').length
  const canOperate = runCanOperate(run.state)

  return (
    <section className="cf-aside-section" aria-label="决策门">
      <div className="between cf-aside-head">
        <div className="stack">
          <h4>
            <Shield size={14} aria-hidden="true" /> 决策门（{openCount} 待裁决）
          </h4>
          <small className="cf-muted">共 {sorted.length} 个</small>
        </div>
        <button
          type="button"
          className="btn cf-btn-sm"
          onClick={() => setCreateOpen(true)}
          disabled={!canOperate}
          title={canOperate ? '新建决策门' : 'Run 已关闭，不能新建决策门'}
        >
          <Plus size={12} aria-hidden="true" />
          新建
        </button>
      </div>
      {sorted.length === 0 ? (
        <p className="cf-muted cf-aside-empty">
          {canOperate
            ? '暂无决策门。需要人工裁决时，可由操作员或 Agent 创建。'
            : '暂无决策门。已关闭 Run 只展示历史记录。'}
        </p>
      ) : (
        <div className="cf-gate-list">
          {sorted.map((gate) => (
            <GateCard
              key={gate.id}
              gate={gate}
              tasks={tasks}
              participants={participants}
              canOperate={canOperate}
            />
          ))}
        </div>
      )}
      {createOpen && canOperate ? (
        <GateCreateDialog
          runId={run.id}
          tasks={tasks}
          onClose={() => setCreateOpen(false)}
          onCreated={(gate) => {
            setCreateOpen(false)
            actions.showToast('决策门已创建', gate.title, 'ok')
          }}
        />
      ) : null}
    </section>
  )
}

export function ParticipantsPanel({
  run,
  participants,
}: {
  run: CollabRun
  participants: CollabParticipant[]
}) {
  const actions = useStudioActions()
  const assistance = useSuggestions()
  const [sessions, setSessions] = useState<AgentSession[]>([])
  const [sessionsLoading, setSessionsLoading] = useState(false)
  const [sessionsError, setSessionsError] = useState<string | null>(null)
  const [addOpen, setAddOpen] = useState(false)
  const [selectedSessionId, setSelectedSessionId] = useState('')
  const [role, setRole] = useState<'worker' | 'coordinator' | 'observer'>('worker')
  const [addBusy, setAddBusy] = useState(false)
  const [addError, setAddError] = useState<string | null>(null)
  const [removeBusy, setRemoveBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const roleOrder: Record<string, number> = { coordinator: 0, worker: 1, observer: 2 }
  const sorted = useMemo(
    () =>
      participants.toSorted((left, right) => {
        const activeDiff = Number(right.active) - Number(left.active)
        if (activeDiff !== 0) return activeDiff
        const roleDiff = (roleOrder[left.role] ?? 9) - (roleOrder[right.role] ?? 9)
        if (roleDiff !== 0) return roleDiff
        return (Date.parse(left.joinedAt) || 0) - (Date.parse(right.joinedAt) || 0)
      }),
    [participants],
  )
  const activeSessionIds = new Set(
    participants.filter((participant) => !participant.leftAt).map((participant) => participant.sessionId),
  )
  const candidates = sessions.filter(
    (session) => !activeSessionIds.has(session.id) && !['exited', 'failed', 'stopped'].includes(session.state),
  )

  const loadSessions = async () => {
    setSessionsLoading(true)
    setSessionsError(null)
    try {
      const result = await listAgentSessions({ spaceId: run.spaceId }, 60)
      setSessions(result.items)
      setSelectedSessionId((current) =>
        result.items.some((item) => item.id === current && !activeSessionIds.has(item.id))
          ? current
          : '',
      )
    } catch (caught) {
      setSessionsError(studioErrorText(caught))
    } finally {
      setSessionsLoading(false)
    }
  }

  useEffect(() => {
    if (addOpen && sessions.length === 0 && !sessionsLoading) {
      void loadSessions()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- load when opening the add form
  }, [addOpen])

  const addParticipant = async (event?: FormEvent) => {
    event?.preventDefault()
    if (addBusy) return
    if (!selectedSessionId) {
      setAddError('请选择一个已有 Agent 会话。')
      return
    }
    setAddBusy(true)
    setAddError(null)
    try {
      await collabStore.addParticipant(run.id, selectedSessionId, role)
      actions.showToast('参与者已加入 Run', `${selectedSessionId} · ${participantRoleLabel(role)}`, 'ok')
      setSelectedSessionId('')
      setAddOpen(false)
    } catch (caught) {
      setAddError(studioErrorText(caught))
    } finally {
      setAddBusy(false)
    }
  }

  const removeParticipant = async (participant: CollabParticipant) => {
    if (removeBusy) return
    setRemoveBusy(participant.sessionId)
    setError(null)
    try {
      await collabStore.removeParticipant(run.id, participant.sessionId)
      actions.showToast('参与者已移除', '会话本身未被终止。', 'ok')
    } catch (caught) {
      const message = studioErrorText(caught)
      setError(message)
      actions.showToast('移除参与者失败', message, 'error')
    } finally {
      setRemoveBusy(null)
    }
  }

  return (
    <section className="cf-aside-section" aria-label="参与者">
      <div className="between cf-aside-head">
        <div className="stack">
          <h4>参与者（{sorted.filter((item) => item.active).length} 活跃 / {sorted.length} 总）</h4>
          <small className="cf-muted">移除参与者不会终止其 Agent 会话</small>
        </div>
        <button
          type="button"
          className="btn cf-btn-sm"
          onClick={() => setAddOpen((open) => !open)}
          disabled={!runCanOperate(run.state)}
          aria-expanded={addOpen}
        >
          <UserPlus size={12} aria-hidden="true" />
          添加
        </button>
      </div>

      {addOpen ? (
        <form className="cf-participant-add cf-form" onSubmit={(event) => void addParticipant(event)}>
          <CfField label="已有 Agent 会话（同工作区）">
            <select
              className="cf-select"
              value={selectedSessionId}
              onChange={(event) => setSelectedSessionId(event.target.value)}
              disabled={addBusy || sessionsLoading}
            >
              <option value="">
                {sessionsLoading
                  ? '加载会话中…'
                  : candidates.length === 0
                    ? '没有可加入的活跃会话'
                    : '请选择会话…'}
              </option>
              {candidates.map((session) => (
                <option key={session.id} value={session.id}>
                  {session.title || session.agentId || session.id} · {session.agentId} ·{' '}
                  {agentStateLabel(session.state)} · {session.id}
                </option>
              ))}
            </select>
          </CfField>
          <div className="cf-form-grid">
            <CfField label="角色">
              <select
                className="cf-select"
                value={role}
                onChange={(event) =>
                  setRole(
                    event.target.value === 'coordinator'
                      ? 'coordinator'
                      : event.target.value === 'observer'
                        ? 'observer'
                        : 'worker',
                  )
                }
                disabled={addBusy}
              >
                <option value="worker">Worker</option>
                <option value="coordinator">协调者（coordinator）</option>
                <option value="observer">观察者（observer，只读）</option>
              </select>
            </CfField>
            <div className="cf-row-wrap cf-align-end">
              <button type="submit" className="btn primary cf-btn-sm" disabled={addBusy || !selectedSessionId}>
                {addBusy ? <Loader2 size={13} className="page-spin" aria-hidden="true" /> : null}
                加入 Run
              </button>
              <button
                type="button"
                className="btn cf-btn-sm"
                onClick={() => void loadSessions()}
                disabled={sessionsLoading}
              >
                刷新会话
              </button>
            </div>
          </div>
          {sessionsError ? <CfError message={sessionsError} /> : null}
          {addError ? <CfError message={addError} /> : null}
        </form>
      ) : null}

      {error ? <CfError message={error} /> : null}

      {sorted.length === 0 ? (
        <p className="cf-muted cf-aside-empty">还没有参与者。启动带 Coordinator 的 Run 或手动添加已有会话。</p>
      ) : (
        <div className="cf-participant-list">
          {sorted.map((participant) => {
            const agent = assistance?.agents.find((item) => item.sessionId === participant.sessionId)
            const state = agent?.state ?? participant.state
            const name =
              participant.title || participant.agentName || participant.agentId || participant.sessionId
            return (
              <article
                key={participant.sessionId}
                className={`cf-participant-card ${participant.active ? '' : 'is-inactive'}`}
              >
                <header className="cf-row-wrap">
                  <span className="cf-avatar" aria-hidden="true">
                    <Bot size={13} />
                  </span>
                  <b className="cf-ellipsis">{name}</b>
                  <CfPill
                    tone={
                      participant.role === 'coordinator'
                        ? 'info'
                        : participant.role === 'observer'
                          ? 'muted'
                          : 'ok'
                    }
                  >
                    {participantRoleLabel(participant.role)}
                  </CfPill>
                  {participant.leftAt ? (
                    <CfPill tone="muted">已离开</CfPill>
                  ) : (
                    <CfPill tone={sessionStateTone(state)}>
                      {state === 'unknown' ? agentStateLabel(state) : sessionStateLabel(state)}
                    </CfPill>
                  )}
                </header>
                <small className="cf-mono cf-muted cf-break">{participant.sessionId}</small>
                <small className="cf-muted">
                  {participant.agentId || 'Agent'} ·{' '}
                  {participant.mode === 'terminal' ? '终端' : 'Chat'}
                  {participant.model ? ` · ${participant.model}` : ''} · 加入于{' '}
                  {formatRelativeTime(participant.joinedAt)}
                </small>
                {agent && <AgentTraits agent={agent} />}
                {participant.worktreePath ? (
                  <small className="cf-mono cf-muted cf-break" title={participant.worktreePath}>
                    {participant.worktreePath}
                  </small>
                ) : null}
                <div className="cf-row-wrap">
                  <button
                    type="button"
                    className="btn cf-btn-sm"
                    onClick={() => actions.openAgentSession(participant.sessionId)}
                  >
                    打开会话
                  </button>
                  {participant.active ? (
                    <button
                      type="button"
                      className="btn cf-btn-sm cf-btn-danger-outline"
                      onClick={() => void removeParticipant(participant)}
                      disabled={!runCanOperate(run.state) || removeBusy === participant.sessionId}
                      title="从 Run 移除参与者（不终止会话）"
                    >
                      {removeBusy === participant.sessionId ? (
                        <Loader2 size={12} className="page-spin" aria-hidden="true" />
                      ) : (
                        <UserMinus size={12} aria-hidden="true" />
                      )}
                      移除
                    </button>
                  ) : null}
                </div>
              </article>
            )
          })}
        </div>
      )}
    </section>
  )
}


