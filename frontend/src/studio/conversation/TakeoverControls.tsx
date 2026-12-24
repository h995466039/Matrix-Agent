import { useState } from 'react'
import { LoaderCircle, RotateCcw, ShieldAlert, Wrench } from 'lucide-react'
import type { ConversationProjection, ProjectTakeover, TakeoverTarget } from '../../types'
import {
  newIdempotencyKey,
  performConversationAction,
  p1ErrorMessage,
} from '../../features/studio/p1/p1Api'
import { useStudioActions } from '../store'
import './takeover.css'

export interface TakeoverControlsProps {
  projection: ConversationProjection
  conversationId: string
  onChanged: () => void
}

function shortRevision(value: string | null | undefined): string {
  return value ? value.slice(0, 10) : '—'
}

export default function TakeoverControls({
  projection,
  conversationId,
  onChanged,
}: TakeoverControlsProps) {
  const actions = useStudioActions()
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const targets = projection.takeoverTargets ?? []
  const activeTakeovers = (projection.takeovers ?? []).filter((takeover) => takeover.active)
  const replayReadOnly = projection.replay?.mode === 'replay'
  const readOnly = replayReadOnly || projection.capabilities?.canEdit === false

  if (targets.length === 0 && activeTakeovers.length === 0) return null

  const readonlyReason = replayReadOnly
    ? '历史回放 · 只读；返回实时后才能接管或归还项目。'
    : '当前会话只读，不能接管或归还项目。'

  const runAction = async (
    key: string,
    action: () => Promise<unknown>,
    successTitle: string,
    errorTitle: string,
  ) => {
    if (busy || readOnly) return
    setBusy(key)
    setError(null)
    try {
      await action()
      actions.showToast(successTitle, undefined, 'ok')
      onChanged()
    } catch (caught) {
      const message = p1ErrorMessage(caught, 'zh')
      setError(message)
      actions.showToast(errorTitle, message, 'error')
      onChanged()
    } finally {
      setBusy(null)
    }
  }

  const onTakeover = (target: TakeoverTarget) => {
    void runAction(
      `takeover:${target.projectId}`,
      () =>
        performConversationAction(
          conversationId,
          {
            action: 'takeover',
            projectId: target.projectId,
            expectedImpactRevision: target.currentImpactRevision,
            expectedConversationRevision: projection.conversation.revision,
          },
          newIdempotencyKey('takeover'),
        ),
      `已接管 ${target.projectCode}`,
      '接管失败',
    )
  }

  const onHandback = (target: TakeoverTarget, active: ProjectTakeover | undefined) => {
    if (!active?.token) return
    void runAction(
      `handback:${target.projectId}`,
      () =>
        performConversationAction(
          conversationId,
          {
            action: 'handback',
            projectId: target.projectId,
            token: active.token,
            expectedImpactRevision: target.currentImpactRevision,
            expectedConversationRevision: projection.conversation.revision,
          },
          newIdempotencyKey('handback'),
        ),
      `已归还 ${target.projectCode}`,
      '归还失败',
    )
  }

  const takeoverFor = (projectId: string) =>
    activeTakeovers.find((takeover) => takeover.projectId === projectId)

  return (
    <section className="bench-section takeover-section" aria-label="项目接管" data-testid="takeover-controls">
      <header className="bench-section-head">
        <h3>
          <Wrench size={14} />
          项目接管
        </h3>
        <span className="bench-muted">
          {activeTakeovers.length ? `${activeTakeovers.length} 个接管中` : `${targets.length} 个项目`}
        </span>
      </header>

      {readOnly ? (
        <p className="takeover-readonly" role="status">
          <ShieldAlert size={13} aria-hidden="true" />
          {readonlyReason}
        </p>
      ) : (
        <p className="takeover-hint">接管后暂停该仓库的新回合、步骤与联调；归还后恢复调度门禁检查。</p>
      )}

      {error ? (
        <div className="takeover-error" role="alert">
          {error}
        </div>
      ) : null}

      <div className="takeover-list">
        {targets.map((target) => {
          const active = takeoverFor(target.projectId)
          const isActive = Boolean(target.activeTakeoverId || active)
          const takingOver = busy === `takeover:${target.projectId}`
          const handingBack = busy === `handback:${target.projectId}`
          return (
            <article
              key={target.projectId}
              className={`takeover-row${isActive ? ' is-active' : ''}`}
              data-takeover-project={target.projectCode}
            >
              <div className="takeover-row-main">
                <div className="takeover-row-title">
                  <strong>{target.projectCode}</strong>
                  <span>{target.projectName}</span>
                  {isActive ? (
                    <span className="bench-tag bench-tag--warn">人工接管中</span>
                  ) : (
                    <span className="bench-tag bench-tag--idle">协调员调度</span>
                  )}
                </div>
                <small className="takeover-meta">
                  {target.displayName} · 影响版本 <code>{shortRevision(target.currentImpactRevision)}</code>
                  {active
                    ? ` · 运行中 ${active.runningAttemptIds.length} · 排队输入 ${active.queuedInputCount}`
                    : ''}
                </small>
                {active?.notes.length ? (
                  <ul className="takeover-notes">
                    {active.notes.slice(-2).map((note, index) => (
                      <li key={`${note.at}-${index}`}>{note.body}</li>
                    ))}
                  </ul>
                ) : null}
              </div>
              <div className="takeover-row-actions">
                {isActive ? (
                  <button
                    type="button"
                    className="bench-btn bench-btn--sm takeover-handback"
                    disabled={busy !== null || readOnly || !active?.token}
                    title={
                      readOnly
                        ? readonlyReason
                        : !active?.token
                          ? '缺少接管令牌，请刷新会话后重试'
                          : `归还 ${target.projectCode}，恢复后续调度`
                    }
                    aria-label={`归还 ${target.projectCode}`}
                    onClick={() => onHandback(target, active)}
                  >
                    {handingBack ? (
                      <LoaderCircle size={13} className="ev-spin" aria-hidden="true" />
                    ) : (
                      <RotateCcw size={13} aria-hidden="true" />
                    )}
                    {handingBack ? '归还中…' : '归还'}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="bench-btn bench-btn--sm takeover-takeover"
                    disabled={busy !== null || readOnly}
                    title={readOnly ? readonlyReason : `接管 ${target.projectCode}，暂停该仓库的新回合与步骤`}
                    aria-label={`接管 ${target.projectCode}`}
                    onClick={() => onTakeover(target)}
                  >
                    {takingOver ? (
                      <LoaderCircle size={13} className="ev-spin" aria-hidden="true" />
                    ) : (
                      <Wrench size={13} aria-hidden="true" />
                    )}
                    {takingOver ? '接管中…' : '接管'}
                  </button>
                )}
              </div>
            </article>
          )
        })}
      </div>
    </section>
  )
}
