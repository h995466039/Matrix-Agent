import { useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react'
import {
  Ban,
  Check,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CircleDot,
  Clock,
  Inbox,
  Loader2,
  MessageSquare,
  RefreshCw,
  ShieldCheck,
  Wrench,
  X,
} from 'lucide-react'
import type { StudioToolApprovalItem } from '../../types'
import {
  sessionPermissionMeta,
  toolApprovalExpiryLabel,
  toolCallCategoryMeta,
} from '../conversation/permissionModel'
import { useStudio, useStudioActions } from '../store'
import { formatShortTime } from '../types'
import {
  collectPending,
  pendingTotal,
  type PendingItem,
  type PendingKind,
} from './pending'
import { reveal } from './motion'
import { modLabel } from './utils'

function PendingMark({ kind }: { kind: PendingKind }) {
  if (kind === 'decisions') return <CircleAlert size={17} aria-hidden="true" />
  if (kind === 'recovery') return <RefreshCw size={17} aria-hidden="true" />
  if (kind === 'delivery') return <ShieldCheck size={17} aria-hidden="true" />
  if (kind === 'hold') return <CircleDot size={17} aria-hidden="true" />
  return <Clock size={17} aria-hidden="true" />
}

function ToolApprovalCard({
  item,
  busy,
  onOpen,
  onDecide,
}: {
  item: StudioToolApprovalItem
  busy: 'approve' | 'deny' | null
  onOpen: (item: StudioToolApprovalItem) => void
  onDecide: (item: StudioToolApprovalItem, decision: 'approve' | 'deny') => void
}) {
  const category = toolCallCategoryMeta(item.category)
  const permission = sessionPermissionMeta(item.permissionMode)
  const title =
    item.title?.trim() || item.tool?.trim() || item.name?.trim() || 'AI 工具调用'
  const conversationTitle = item.conversationTitle?.trim() || item.conversationId
  const summary = item.summary?.trim() ?? ''
  const argsPreview = typeof item.argsPreview === 'string' ? item.argsPreview : ''
  const expiry = toolApprovalExpiryLabel(item.expiresAt)
  const created = formatShortTime(item.createdAt)
  const toolLabel = item.tool?.trim() || item.name?.trim() || ''

  return (
    <article
      className="studio-approval-card"
      data-call-id={item.callId}
      data-category={category.category}
      data-permission={permission.mode}
      aria-busy={busy !== null ? 'true' : undefined}
    >
      <button
        type="button"
        className="studio-approval-open"
        title={`打开会话：${conversationTitle}`}
        onClick={() => onOpen(item)}
      >
        <Wrench size={15} aria-hidden="true" />
        <span className="studio-approval-open__text">
          <b className="ellipsis">{title}</b>
          <small className="ellipsis">
            <MessageSquare size={11} aria-hidden="true" />
            <span>{conversationTitle}</span>
          </small>
        </span>
        <ChevronRight size={14} aria-hidden="true" />
      </button>

      <div className="studio-approval-tags">
        <span
          className={`studio-approval-tag studio-approval-category ${category.className}`}
          title={category.description || category.label}
        >
          {category.label}
        </span>
        <span
          className={`studio-approval-tag studio-approval-permission ${permission.className}`}
          title={permission.description}
        >
          {permission.label}
          {permission.warning ? ' · 高风险' : ''}
        </span>
        {toolLabel ? (
          <code
            className="studio-approval-tool"
            title={item.name && item.name !== item.tool ? `${item.tool} / ${item.name}` : item.tool}
          >
            {toolLabel}
          </code>
        ) : null}
      </div>

      {summary ? <p className="studio-approval-summary">{summary}</p> : null}

      {argsPreview ? (
        <details className="studio-approval-args">
          <summary>
            <ChevronRight size={12} aria-hidden="true" />
            参数预览
          </summary>
          <pre>{argsPreview}</pre>
        </details>
      ) : null}

      <div className="studio-approval-meta">
        {created ? (
          <span>
            <Clock size={11} aria-hidden="true" />
            创建于 {created}
          </span>
        ) : null}
        {expiry ? (
          <span className={expiry === '已超时' ? 'is-expired' : undefined}>
            <Clock size={11} aria-hidden="true" />
            {expiry}
          </span>
        ) : null}
      </div>

      <div className="studio-approval-actions">
        <button
          type="button"
          className="btn primary"
          disabled={busy !== null}
          aria-label={`批准一次：${title}`}
          onClick={() => onDecide(item, 'approve')}
        >
          {busy === 'approve' ? (
            <Loader2 size={13} className="studio-spin" aria-hidden="true" />
          ) : (
            <Check size={13} aria-hidden="true" />
          )}
          批准一次
        </button>
        <button
          type="button"
          className="btn studio-approval-deny"
          disabled={busy !== null}
          aria-label={`拒绝：${title}`}
          onClick={() => onDecide(item, 'deny')}
        >
          {busy === 'deny' ? (
            <Loader2 size={13} className="studio-spin" aria-hidden="true" />
          ) : (
            <Ban size={13} aria-hidden="true" />
          )}
          拒绝
        </button>
      </div>
    </article>
  )
}

export default function PendingPanel() {
  const projections = useStudio((state) => state.projections)
  const conversations = useStudio((state) => state.conversations)
  const pendingToolCalls = useStudio((state) => state.pendingToolCalls)
  const pendingToolCallsLoading = useStudio((state) => state.pendingToolCallsLoading)
  const pendingToolCallsError = useStudio((state) => state.pendingToolCallsError)
  const actions = useStudioActions()
  const dialogRef = useRef<HTMLDialogElement | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const busyRef = useRef<Map<string, 'approve' | 'deny'>>(new Map())
  const [busyDecisions, setBusyDecisions] = useState<Record<string, 'approve' | 'deny'>>({})

  const groups = useMemo(() => collectPending(projections, conversations), [projections, conversations])
  const total = useMemo(
    () => pendingTotal(groups, pendingToolCalls.length),
    [groups, pendingToolCalls.length],
  )
  const projectionIds = useMemo(() => Object.keys(projections), [projections])
  const showApprovals = pendingToolCalls.length > 0 || pendingToolCallsLoading || Boolean(pendingToolCallsError)
  const showEmpty = total === 0 && !pendingToolCallsLoading && !pendingToolCallsError

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    if (!dialog.open) {
      try {
        dialog.showModal()
      } catch {
        dialog.setAttribute('open', '')
      }
    }
    // Prototype `modal()` reveals side sheets from the nearest edge and moves
    // focus to the first actionable row instead of the header chrome.
    const frame = window.requestAnimationFrame(() => {
      reveal(dialog, 'translateX(-24px)', 0, 210)
      const target =
        dialog.querySelector<HTMLElement>('.modal-row, .studio-approval-open') ??
        dialog.querySelector<HTMLElement>('button:enabled')
      ;(target ?? dialog.querySelector<HTMLElement>('button:enabled'))?.focus({ preventScroll: true })
    })
    return () => {
      window.cancelAnimationFrame(frame)
      if (dialog.open) dialog.close()
    }
  }, [])

  const close = () => actions.setPendingOpen(false)

  const openItem = (item: PendingItem) => {
    close()
    if (item.view) actions.setConversationView(item.view, item.conversationId)
    void actions.openConversation(item.conversationId)
  }

  const openToolConversation = (item: StudioToolApprovalItem) => {
    close()
    void actions.openConversation(item.conversationId)
  }

  const decide = async (item: StudioToolApprovalItem, decision: 'approve' | 'deny') => {
    if (busyRef.current.has(item.callId)) return
    busyRef.current.set(item.callId, decision)
    setBusyDecisions((current) => ({ ...current, [item.callId]: decision }))
    try {
      await actions.decideToolApproval(item.conversationId, item.callId, decision)
    } finally {
      busyRef.current.delete(item.callId)
      setBusyDecisions((current) => {
        if (!(item.callId in current)) return current
        const next = { ...current }
        delete next[item.callId]
        return next
      })
    }
  }

  const refreshAll = async () => {
    setRefreshing(true)
    try {
      await Promise.all([
        actions.refreshPendingToolCalls(),
        ...projectionIds.map((id) => actions.refreshProjection(id)),
      ])
    } finally {
      setRefreshing(false)
    }
  }

  const onDialogClick = (event: ReactMouseEvent<HTMLDialogElement>) => {
    if (event.target === event.currentTarget) close()
  }

  return (
    <dialog
      ref={dialogRef}
      id="panel"
      className="side-sheet from-left"
      aria-labelledby="panel-title"
      onCancel={(event) => {
        event.preventDefault()
        close()
      }}
      onClick={onDialogClick}
    >
      <header className="modal-head">
        <h2 id="panel-title">
          <Inbox size={18} aria-hidden="true" />
          待处理
          {total > 0 ? <small className="badge studio-pending-count">{total}</small> : null}
        </h2>
        <div className="row">
          <button
            type="button"
            className="icon"
            title="刷新待审批与全部会话投影"
            aria-label="刷新待审批与全部会话投影"
            disabled={refreshing}
            onClick={() => void refreshAll()}
          >
            <RefreshCw size={15} className={refreshing ? 'studio-spin' : undefined} aria-hidden="true" />
          </button>
          <button type="button" className="icon" title="关闭 · Esc" aria-label="关闭待处理" onClick={close}>
            <X size={16} aria-hidden="true" />
          </button>
        </div>
      </header>
      <div className="modal-body">
        <div id="inboxItems">
          {showApprovals ? (
            <section className="studio-approvals" aria-label="AI 工具审批">
              <h3>
                AI 工具审批
                {pendingToolCalls.length > 0 ? <small> · {pendingToolCalls.length}</small> : null}
                {pendingToolCallsLoading ? (
                  <RefreshCw size={12} className="studio-spin studio-approval-spin" aria-hidden="true" />
                ) : null}
              </h3>
              {pendingToolCallsError ? (
                <div className="studio-approval-error" role="alert">
                  <CircleAlert size={14} aria-hidden="true" />
                  <span>待审批列表刷新失败：{pendingToolCallsError}</span>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => void actions.refreshPendingToolCalls()}
                  >
                    重试
                  </button>
                </div>
              ) : null}
              {pendingToolCalls.length === 0 && pendingToolCallsLoading && !pendingToolCallsError ? (
                <p className="studio-approval-loading" role="status">
                  <Loader2 size={13} className="studio-spin" aria-hidden="true" />
                  正在检查等待批准的工具调用…
                </p>
              ) : null}
              {pendingToolCalls.map((item) => (
                <ToolApprovalCard
                  key={item.callId}
                  item={item}
                  busy={busyDecisions[item.callId] ?? null}
                  onOpen={openToolConversation}
                  onDecide={(entry, decision) => void decide(entry, decision)}
                />
              ))}
            </section>
          ) : null}
          {showEmpty ? (
            <>
              <p className="pp-empty studio-pending-empty">
                <CircleCheck size={18} aria-hidden="true" />
                目前没有待处理事项
              </p>
              <p className="pp-empty studio-pending-hint">
                AI 工具等待批准会汇总到这里；会话出现待决策、执行恢复、交付阻塞或排队输入时，也会显示在这里。
              </p>
            </>
          ) : null}
          {groups.map((group) => (
            <section key={group.kind} aria-label={group.label}>
              <h3>
                {group.label}
                <small> · {group.items.length}</small>
              </h3>
              {group.items.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className="modal-row inbox-entry"
                  title={`${item.title} · ${item.conversationTitle}${item.detail ? ` · ${item.detail}` : ''}`}
                  onClick={() => openItem(item)}
                >
                  <PendingMark kind={item.kind} />
                  <span className="stack flex">
                    <b className="ellipsis">{item.title}</b>
                    <small>
                      {item.conversationTitle}
                      {item.detail ? ` · ${item.detail}` : ''}
                    </small>
                  </span>
                  {item.warn ? (
                    <span className="warn">{item.badge}</span>
                  ) : (
                    <span className="switch-status">{item.badge}</span>
                  )}
                  <ChevronRight size={13} aria-hidden="true" />
                </button>
              ))}
            </section>
          ))}
        </div>
      </div>
      <footer className="modal-actions">
        <span className="studio-pending-foot">
          {modLabel('I')} 切换待处理 · 工具调用可直接批准或拒绝，其余项跳到对应会话
        </span>
      </footer>
    </dialog>
  )
}
