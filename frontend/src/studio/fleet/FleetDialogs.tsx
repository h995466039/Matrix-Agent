import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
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

const QUICK_MESSAGE_LIMIT = 40_000

interface QuickMessageDraft {
  body: string
  timing: AgentTiming
}

function quickMessageDraftKey(sessionId: string): string {
  return `relay.studio.fleet.quick-message.${sessionId}`
}

function readQuickMessageDraft(sessionId: string): QuickMessageDraft | null {
  try {
    const raw = window.sessionStorage.getItem(quickMessageDraftKey(sessionId))
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<QuickMessageDraft>
    const timing =
      parsed.timing === 'after_turn' || parsed.timing === 'steer' ? parsed.timing : 'auto'
    return {
      body: typeof parsed.body === 'string' ? parsed.body : '',
      timing,
    }
  } catch {
    return null
  }
}

function writeQuickMessageDraft(sessionId: string, draft: QuickMessageDraft): void {
  try {
    window.sessionStorage.setItem(quickMessageDraftKey(sessionId), JSON.stringify(draft))
  } catch {
    // Draft persistence is optional when session storage is unavailable.
  }
}

function clearQuickMessageDraft(sessionId: string): void {
  try {
    window.sessionStorage.removeItem(quickMessageDraftKey(sessionId))
  } catch {
    // ignore
  }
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
  const [initialDraft] = useState(() => readQuickMessageDraft(target.sessionId))
  const [body, setBody] = useState(initialDraft?.body ?? '')
  const [timing, setTiming] = useState<AgentTiming>(initialDraft?.timing ?? 'auto')
  const [busy, setBusy] = useState(false)
  const [bodyError, setBodyError] = useState<string | null>(null)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const sendable = canSendAgentMessage(target.state)
  const overBy = Math.max(0, body.length - QUICK_MESSAGE_LIMIT)
  const fieldError = overBy > 0 ? '超过 40,000 字符，请缩短后发送。' : bodyError
  const hasDraft = body.length > 0 || timing !== 'auto'

  useEffect(() => {
    if (body.length > 0 || timing !== 'auto') {
      writeQuickMessageDraft(target.sessionId, { body, timing })
    } else {
      clearQuickMessageDraft(target.sessionId)
    }
  }, [body, target.sessionId, timing])

  const discardDraft = () => {
    if (busy) return
    setBody('')
    setTiming('auto')
    setBodyError(null)
    setSubmitError(null)
    clearQuickMessageDraft(target.sessionId)
    queueMicrotask(() => textareaRef.current?.focus())
  }

  const submit = async (event?: FormEvent) => {
    event?.preventDefault()
    if (busy) return
    if (!body.trim()) {
      setBodyError('消息内容不能为空。')
      setSubmitError(null)
      textareaRef.current?.focus()
      return
    }
    if (overBy > 0) {
      setBodyError(null)
      setSubmitError(null)
      textareaRef.current?.focus()
      return
    }
    setBusy(true)
    setBodyError(null)
    setSubmitError(null)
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
      clearQuickMessageDraft(target.sessionId)
      setBody('')
      setTiming('auto')
      onSent?.()
      onClose()
    } catch (caught) {
      setSubmitError(studioErrorText(caught))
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
          {hasDraft ? (
            <button type="button" className="btn" onClick={discardDraft} disabled={busy}>
              丢弃草稿
            </button>
          ) : null}
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button
            type="submit"
            form="cf-quick-message-form"
            className="btn primary"
            disabled={busy || !sendable || overBy > 0 || !body.trim()}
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
        <CfField
          label="消息内容"
          htmlFor="cf-quick-message-body"
          error={fieldError}
          errorId="cf-quick-message-error"
          hint={
            <span className="cf-field-meta">
              <span>Enter 发送 · Shift+Enter 换行；运行中的会话默认排队到下一轮。</span>
              <span
                id="cf-quick-message-hint"
                className={overBy > 0 ? 'is-over' : undefined}
                aria-live="polite"
              >
                {overBy > 0
                  ? `已超出 ${overBy.toLocaleString('zh-CN')} 字`
                  : `${body.length.toLocaleString('zh-CN')} / 40,000`}
              </span>
            </span>
          }
        >
          <textarea
            id="cf-quick-message-body"
            ref={textareaRef}
            className="cf-textarea"
            value={body}
            onChange={(event) => {
              const next = event.target.value
              setBody(next)
              if (bodyError && next.trim()) setBodyError(null)
              if (submitError) setSubmitError(null)
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault()
                void submit()
              }
            }}
            rows={5}
            placeholder="输入要发送给该 Agent 的消息…"
            disabled={busy || !sendable}
            data-initial-focus
            aria-invalid={Boolean(fieldError)}
            aria-describedby="cf-quick-message-hint cf-quick-message-error"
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
        <div className="cf-form-feedback">
          <CfError message={submitError} />
        </div>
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
  const selectableItems = items.filter((item) => item.removable)
  const chosenItems = items.filter((item) => selected.has(item.worktreeId))
  const allSelected =
    selectableItems.length > 0 &&
    selectableItems.every((item) => selected.has(item.worktreeId))

  const loadPreview = useCallback(async () => {
    setLoading(true)
    setPreviewError(null)
    try {
      const list = await previewWorkspaceCleanup(workspaceId)
      setItems(list)
      // Cleanup is destructive. Start with an explicit empty selection and let
      // the user choose objects after reviewing their branches and paths.
      setSelected(new Set())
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
            <ul className="cf-cleanup-confirm-list" aria-label="将清理的工作树">
              {chosenItems.map((item) => (
                <li className="cf-cleanup-confirm-item" key={item.worktreeId}>
                  <b>{item.branch || item.worktreeId}</b>
                  <code>{item.path}</code>
                  <small>
                    {item.kind} · {item.worktreeId}
                    {item.dirty ? ' · 有未提交改动' : ''}
                    {item.ownerSessionId ? ` · 原会话 ${item.ownerSessionId}` : ''}
                  </small>
                </li>
              ))}
            </ul>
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
          {result && result.cleaned.length > 0 ? (
            <ul className="cf-cleanup-confirm-list" aria-label="已清理的工作树">
              {result.cleaned.map((entry, index) => {
                const id = String(entry.worktreeId ?? entry.id ?? '')
                const candidate = items.find((item) => item.worktreeId === id)
                const branch = String(
                  entry.branch ?? candidate?.branch ?? (id || `工作树 ${index + 1}`),
                )
                return (
                  <li className="cf-cleanup-confirm-item" key={`cleaned-${id || index}`}>
                    <b>{branch}</b>
                    <code>{String(entry.path ?? candidate?.path ?? '路径未返回')}</code>
                    <small>已移除</small>
                  </li>
                )
              })}
            </ul>
          ) : null}
          {result && result.skipped.length > 0 ? (
            <ul className="cf-cleanup-confirm-list" aria-label="跳过的工作树">
              {result.skipped.map((entry, index) => {
                const id = String(entry.worktreeId ?? entry.id ?? '')
                const candidate = items.find((item) => item.worktreeId === id)
                const branch = String(
                  entry.branch ?? candidate?.branch ?? (id || `工作树 ${index + 1}`),
                )
                return (
                  <li className="cf-cleanup-confirm-item" key={`skipped-${id || index}`}>
                    <b>{branch}</b>
                    <code>{String(entry.path ?? candidate?.path ?? '路径未返回')}</code>
                    <small>已跳过 · {String(entry.reason ?? entry.message ?? '未满足清理条件')}</small>
                  </li>
                )
              })}
            </ul>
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
          <div className="stack">
            <div className="cf-cleanup-toolbar">
              <span>
                已选择 {selected.size} / {selectableItems.length} 个可清理项
              </span>
              <div className="cf-cleanup-toolbar__actions">
                <button
                  type="button"
                  className="btn cf-btn-sm"
                  disabled={allSelected || selectableItems.length === 0}
                  onClick={() =>
                    setSelected(new Set(selectableItems.map((item) => item.worktreeId)))
                  }
                >
                  全选可清理项
                </button>
                <button
                  type="button"
                  className="btn cf-btn-sm"
                  disabled={selected.size === 0}
                  onClick={() => setSelected(new Set())}
                >
                  清空
                </button>
              </div>
            </div>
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
          </div>
        ) : null}
      </div>
    </ModalDialog>
  )
}
