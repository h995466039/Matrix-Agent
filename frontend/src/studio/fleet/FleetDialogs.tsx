import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { AlertTriangle, Loader2, Send, Trash2 } from 'lucide-react'
import { newStudioClientId, studioErrorCode, studioErrorText } from '../apiCore'
import { sendAgentMessage, type AgentTiming } from '../agents/agentApi'
import { canSendAgentMessage, agentStateLabel } from '../agents/agentModel'
import { useStudioActions } from '../store'
import { CfError, CfField, CfLoading, CfPill, ConfirmDialog, ModalDialog } from '../components/ui'
import {
  executeWorkspaceCleanup,
  previewWorkspaceCleanup,
  type WorkspaceCleanupCandidate,
  type WorkspaceCleanupResult,
} from './fleetApi'

export interface QuickMessageTarget {
  sessionId: string
  title: string
  agentName: string
  state: string
}

export function QuickMessageDialog({
  target,
  onClose,
  onSent,
}: {
  target: QuickMessageTarget
  onClose: () => void
  onSent?: () => void
}) {
  const actions = useStudioActions()
  const [body, setBody] = useState('')
  const [timing, setTiming] = useState<AgentTiming>('auto')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const sendable = canSendAgentMessage(target.state)

  const submit = async (event?: FormEvent) => {
    event?.preventDefault()
    if (busy) return
    if (!body.trim()) {
      setError('消息内容不能为空。')
      return
    }
    if (body.length > 40000) {
      setError('消息内容不能超过 40000 字符。')
      return
    }
    setBusy(true)
    setError(null)
    try {
      const result = await sendAgentMessage(target.sessionId, {
        clientId: newStudioClientId('fleet-msg'),
        body: body.trim(),
        timing,
      })
      actions.showToast(
        result.state === 'queued' ? '消息已排队' : '消息已发送',
        `${target.agentName} · ${result.state === 'queued' ? '将在下一轮投递' : '已投递到会话'}`,
        'ok',
      )
      onSent?.()
      onClose()
    } catch (caught) {
      setError(studioErrorText(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <ModalDialog
      title="发送消息"
      subtitle={`${target.agentName} · ${target.title || target.sessionId}`}
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button
            type="submit"
            form="cf-quick-message-form"
            className="btn primary"
            disabled={busy || !sendable}
          >
            {busy ? (
              <Loader2 size={14} className="page-spin" aria-hidden="true" />
            ) : (
              <Send size={14} aria-hidden="true" />
            )}
            {busy ? '发送中…' : '发送'}
          </button>
        </>
      }
    >
      <form id="cf-quick-message-form" className="cf-form" onSubmit={(event) => void submit(event)}>
        <div className="cf-row-wrap">
          <CfPill tone={sendable ? 'ok' : 'muted'}>状态：{agentStateLabel(target.state)}</CfPill>
          <span className="cf-muted cf-mono">{target.sessionId}</span>
        </div>
        {!sendable ? (
          <p className="cf-notice cf-notice--warn">
            会话已处于终态（{agentStateLabel(target.state)}），无法继续发送消息。可在 Agents 页面重启会话。
          </p>
        ) : null}
        <CfField label="消息内容" hint="Enter 发送 · Shift+Enter 换行；运行中的会话默认排队到下一轮。">
          <textarea
            className="cf-textarea"
            value={body}
            onChange={(event) => setBody(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault()
                void submit()
              }
            }}
            rows={5}
            placeholder="输入要发送给该 Agent 的消息…"
            disabled={busy || !sendable}
          />
        </CfField>
        <CfField label="投递时机">
          <select
            className="cf-select"
            value={timing}
            onChange={(event) => setTiming(event.target.value as AgentTiming)}
            disabled={busy || !sendable}
          >
            <option value="auto">自动（空闲立即投递，运行中排队）</option>
            <option value="after_turn">下一轮投递（after_turn）</option>
            <option value="steer">立即插入（steer，可能被适配器降级为排队）</option>
          </select>
        </CfField>
        <CfError message={error} />
      </form>
    </ModalDialog>
  )
}

type CleanupStep = 'preview' | 'confirm' | 'done'

export function CleanupDialog({
  workspaceId,
  workspaceName,
  onClose,
  onDone,
}: {
  workspaceId: string
  workspaceName: string
  onClose: () => void
  onDone?: () => void
}) {
  const [step, setStep] = useState<CleanupStep>('preview')
  const [items, setItems] = useState<WorkspaceCleanupCandidate[]>([])
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [previewError, setPreviewError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<WorkspaceCleanupResult | null>(null)

  const loadPreview = useCallback(async () => {
    setLoading(true)
    setPreviewError(null)
    try {
      const list = await previewWorkspaceCleanup(workspaceId)
      setItems(list)
      setSelected(new Set(list.filter((item) => item.removable).map((item) => item.worktreeId)))
    } catch (caught) {
      setPreviewError(studioErrorText(caught))
    } finally {
      setLoading(false)
    }
  }, [workspaceId])

  useEffect(() => {
    void loadPreview()
  }, [loadPreview])

  const toggle = (worktreeId: string) => {
    setSelected((current) => {
      const next = new Set(current)
      if (next.has(worktreeId)) next.delete(worktreeId)
      else next.add(worktreeId)
      return next
    })
  }

  const execute = async () => {
    setBusy(true)
    setError(null)
    try {
      const outcome = await executeWorkspaceCleanup(workspaceId, {
        worktreeIds: [...selected],
      })
      setResult(outcome)
      setStep('done')
      onDone?.()
    } catch (caught) {
      setError(studioErrorText(caught))
    } finally {
      setBusy(false)
    }
  }

  if (step === 'confirm') {
    return (
      <ConfirmDialog
        title="确认清理工作树"
        tone="danger"
        confirmLabel={busy ? '清理中…' : `确认清理 ${selected.size} 个工作树`}
        busy={busy}
        error={error}
        onClose={() => {
          if (!busy) setStep('preview')
        }}
        onConfirm={() => void execute()}
        message={
          <div className="stack">
            <p>
              即将删除工作区“{workspaceName}”中选中的 {selected.size} 个受控工作树。此操作会移除对应目录，
              <b>无法恢复</b>。
            </p>
            <p className="cf-muted">
              后端仍会校验 dirty / 活动会话等安全规则；不满足条件的工作树会被跳过并记录原因。
            </p>
          </div>
        }
      />
    )
  }

  if (step === 'done') {
    return (
      <ModalDialog
        title="清理完成"
        size="narrow"
        onClose={onClose}
        footer={
          <button type="button" className="btn primary" onClick={onClose}>
            完成
          </button>
        }
      >
        <div className="stack">
          <p>已清理 {result?.cleaned.length ?? 0} 个工作树，跳过 {result?.skipped.length ?? 0} 个。</p>
          {result && result.skipped.length > 0 ? (
            <div className="cf-code-block">
              {result.skipped.map((entry, index) => (
                <div key={index} className="cf-code-line">
                  {String(entry.worktreeId ?? entry.path ?? '未知项')} ·{' '}
                  {String(entry.reason ?? entry.message ?? '被跳过')}
                </div>
              ))}
            </div>
          ) : null}
        </div>
      </ModalDialog>
    )
  }

  const unsupported =
    previewError != null &&
    (studioErrorCode(previewError) === 'CAPABILITY_UNSUPPORTED' ||
      previewError.includes('HTTP 404'))

  return (
    <ModalDialog
      title="清理工作区"
      subtitle={`${workspaceName} · 清理预览`}
      size="wide"
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button
            type="button"
            className="btn cf-btn-danger"
            disabled={busy || loading || selected.size === 0 || Boolean(previewError)}
            onClick={() => setStep('confirm')}
          >
            <Trash2 size={14} aria-hidden="true" />
            下一步：确认清理（{selected.size}）
          </button>
        </>
      }
    >
      <div className="stack">
        <p className="cf-muted">
          预览会列出已结束会话/空闲且可清理的受控工作树。清理不会自动删除脏工作树或含活动会话的工作树。
        </p>
        {loading ? <CfLoading label="正在生成清理预览…" /> : null}
        {previewError ? (
          <div className="stack">
            <CfError message={previewError} />
            {unsupported ? (
              <p className="cf-muted">当前后端未启用清理预览能力，或该工作区不存在。</p>
            ) : null}
            <div>
              <button type="button" className="btn" onClick={() => void loadPreview()}>
                重试
              </button>
            </div>
          </div>
        ) : null}
        {!loading && !previewError && items.length === 0 ? (
          <div className="cf-empty">
            <AlertTriangle size={22} aria-hidden="true" />
            <b>没有可清理的工作树</b>
            <span>当前工作区的受控工作树都仍在使用中，或没有满足清理条件的项。</span>
          </div>
        ) : null}
        {!loading && !previewError && items.length > 0 ? (
          <div className="cf-cleanup-list">
            {items.map((item) => (
              <label
                key={item.worktreeId}
                className={`cf-cleanup-item ${selected.has(item.worktreeId) ? 'is-selected' : ''} ${!item.removable ? 'is-disabled' : ''}`}
              >
                <input
                  type="checkbox"
                  checked={selected.has(item.worktreeId)}
                  disabled={!item.removable}
                  onChange={() => toggle(item.worktreeId)}
                />
                <span className="cf-cleanup-body">
                  <b>{item.branch || item.worktreeId}</b>
                  <small className="cf-mono">{item.path}</small>
                  <small>
                    {item.kind} · {item.reason}
                    {item.dirty ? ' · 有未提交改动' : ''}
                    {item.ownerSessionId ? ` · 原会话 ${item.ownerSessionId}` : ''}
                  </small>
                </span>
                <CfPill tone={item.removable ? 'ok' : 'warn'}>
                  {item.removable ? '可清理' : '不可清理'}
                </CfPill>
              </label>
            ))}
          </div>
        ) : null}
      </div>
    </ModalDialog>
  )
}
