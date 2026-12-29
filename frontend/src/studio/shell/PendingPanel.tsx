import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react'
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
import ApprovalPreview from '../conversation/ApprovalPreview'
import { isReadOnlyProjection } from '../conversation/helpers'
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
import { rememberTextSelection } from './utils'

type Decision = 'approve' | 'deny'

interface ApprovalSlot {
  item: StudioToolApprovalItem
  position: number
  decision: Decision
  status: 'submitting' | 'confirmed' | 'failed'
  error?: string
}

function PendingMark({ kind }: { kind: PendingKind }) {
  if (kind === 'decisions') return <CircleAlert size={17} aria-hidden="true" />
  if (kind === 'recovery') return <RefreshCw size={17} aria-hidden="true" />
  if (kind === 'delivery') return <ShieldCheck size={17} aria-hidden="true" />
  if (kind === 'hold') return <CircleDot size={17} aria-hidden="true" />
  return <Clock size={17} aria-hidden="true" />
}

function ToolApprovalCard({
  item,
  slot,
  resolvedElsewhere,
  readOnly,
  now,
  onOpen,
  onDecide,
}: {
  item: StudioToolApprovalItem
  slot?: ApprovalSlot
  resolvedElsewhere: boolean
  readOnly: boolean
  now: number
  onOpen: (item: StudioToolApprovalItem) => void
  onDecide: (decision: Decision) => void
}) {
  const busy = slot?.status === 'submitting' ? slot.decision : null
  const receipt = slot?.status === 'confirmed'
  const result = useRef<HTMLDivElement>(null)
  const restoreFocus = useRef(false)
  useLayoutEffect(() => {
    if ((receipt || resolvedElsewhere) && restoreFocus.current && document.activeElement === document.body) {
      result.current?.focus({ preventScroll: true })
    }
  }, [receipt, resolvedElsewhere])
  const category = toolCallCategoryMeta(item.category)
  const permission = sessionPermissionMeta(item.permissionMode)
  const title =
    item.title?.trim() || item.tool?.trim() || item.name?.trim() || 'AI 工具调用'
  const conversationTitle = item.conversationTitle?.trim() || item.conversationId
  const summary = item.summary?.trim() ?? ''
  const argsPreview = typeof item.argsPreview === 'string' ? item.argsPreview : ''
  const expiry = toolApprovalExpiryLabel(item.expiresAt, now)
  const expired = !!item.expiresAt && Date.parse(item.expiresAt) <= now
  const blocked = busy !== null || expired || readOnly
  const created = formatShortTime(item.createdAt)
  const toolLabel = item.tool?.trim() || item.name?.trim() || ''

  return (
    <article
      className={receipt || resolvedElsewhere ? 'studio-approval-receipt' : 'studio-approval-card'}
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

      <ApprovalPreview
        name={item.name}
        preview={argsPreview}
        conversationId={item.conversationId}
        summary={summary && summary !== title ? <p className="studio-approval-summary">{summary}</p> : null}
      />

      {argsPreview ? (
        <details className="studio-approval-args" open={category.danger || undefined}>
          <summary>
            <ChevronRight size={12} aria-hidden="true" />
            参数预览
          </summary>
          <pre tabIndex={0}>{argsPreview}</pre>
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
          <span className={expired ? 'is-expired' : undefined} data-expiry>
            <Clock size={11} aria-hidden="true" />
            {expiry}
          </span>
        ) : null}
      </div>

      {receipt ? (
        <div className="studio-approval-result" ref={result} role="status" tabIndex={-1} data-decision={slot.decision}>
          {slot.decision === 'approve' ? <CircleCheck size={15} aria-hidden="true" /> : <Ban size={15} aria-hidden="true" />}
          <span>{slot.decision === 'approve' ? '已批准一次' : '已拒绝'} · {title}</span>
        </div>
      ) : resolvedElsewhere ? (
        <div className="studio-approval-result" ref={result} role="status" tabIndex={-1}>
          已离开待审批列表，请打开会话查看结果。
        </div>
      ) : !busy && (expired || readOnly) ? (
        <div className="studio-approval-result" role="status">
          {expired ? '请求已过期，请回到会话重新发起。' : '只读会话，当前无法审批。'}
        </div>
      ) : (
        <div
          className="studio-approval-actions"
          onFocus={() => { restoreFocus.current = true }}
          onBlur={(event) => {
            if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) restoreFocus.current = false
          }}
        >
          <button
            type="button"
            className="btn primary"
            aria-disabled={blocked}
            aria-busy={busy === 'approve'}
            aria-label={`批准一次：${title}`}
            onClick={(event) => {
              if (!blocked && event.detail < 2) onDecide('approve')
            }}
          >
            {busy === 'approve' ? (
              <Loader2 size={13} className="studio-spin" aria-hidden="true" />
            ) : (
              <Check size={13} aria-hidden="true" />
            )}
            {busy === 'approve' ? '正在批准…' : category.danger ? '批准此次高风险操作' : '批准一次'}
          </button>
          <button
            type="button"
            className="btn studio-approval-deny"
            aria-disabled={blocked}
            aria-busy={busy === 'deny'}
            aria-label={`拒绝：${title}`}
            onClick={(event) => {
              if (!blocked && event.detail < 2) onDecide('deny')
            }}
          >
            {busy === 'deny' ? (
              <Loader2 size={13} className="studio-spin" aria-hidden="true" />
            ) : (
              <Ban size={13} aria-hidden="true" />
            )}
            {busy === 'deny' ? '正在拒绝…' : '拒绝'}
          </button>
        </div>
      )}
      {slot?.status === 'failed' && !expired && !readOnly && !resolvedElsewhere ? (
        <div className="studio-approval-error" role="alert">
          <CircleAlert size={14} aria-hidden="true" />
          <div>
            未能提交对「{title}」的{slot.decision === 'approve' ? '批准' : '拒绝'}。请核对后重试。
            {slot.error ? <details><summary>错误详情</summary>{slot.error}</details> : null}
          </div>
        </div>
      ) : null}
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
  const busyRef = useRef(new Set<string>())
  const [slots, setSlots] = useState<Record<string, ApprovalSlot>>({})
  const [now, setNow] = useState(Date.now)

  // Keep the acted-on call at its original position even when an SSE refresh
  // removes it before the decision request settles. Receipts live in this sheet.
  const rows = useMemo(() => {
    const visible = pendingToolCalls.filter((item) => !slots[item.callId])
    const pinned = Object.values(slots)
    pinned.sort((a, b) => a.position - b.position)
    for (const slot of pinned) {
      const current = pendingToolCalls.find((item) => item.callId === slot.item.callId)
      visible.splice(slot.position, 0, current ?? slot.item)
    }
    return visible
  }, [pendingToolCalls, slots])

  useEffect(() => {
    const current = Date.now()
    const remaining = pendingToolCalls.map((item) => Date.parse(item.expiresAt ?? '') - current)
      .filter((ms) => ms > 0)
    if (!remaining.length) return
    const next = Math.min(60_000, ...remaining)
    const timer = window.setTimeout(() => {
      setNow(Date.now())
      if (next < 60_000) void actions.refreshPendingToolCalls()
    }, next + 1)
    return () => window.clearTimeout(timer)
  }, [actions, pendingToolCalls, now])

  const groups = useMemo(() => collectPending(projections, conversations), [projections, conversations])
  const total = useMemo(
    () => pendingTotal(groups, pendingToolCalls.length),
    [groups, pendingToolCalls.length],
  )
  const projectionIds = useMemo(() => Object.keys(projections), [projections])
  const showApprovals = rows.length > 0 || pendingToolCallsLoading || Boolean(pendingToolCallsError)
  const showEmpty = total === 0 && !showApprovals

  useLayoutEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    const restoreSelection = rememberTextSelection()
    if (!dialog.open) {
      try {
        dialog.showModal()
      } catch {
        dialog.setAttribute('open', '')
      }
    }
    const target = dialog.querySelector<HTMLElement>('.modal-row, .studio-approval-open') ??
      dialog.querySelector<HTMLElement>('button:enabled')
    target?.focus({ preventScroll: true })
    return () => {
      if (dialog.open) dialog.close()
      restoreSelection?.()
    }
  }, [])

  const close = () => actions.setPendingOpen(false)

  const openItem = (item: PendingItem) => {
    close()
    if (item.view) actions.setConversationView(item.view, item.conversationId)
    void actions.openConversation(item.conversationId)
  }

  const openToolConversation = async (item: StudioToolApprovalItem) => {
    close()
    actions.setConversationView('chat', item.conversationId)
    await actions.openConversation(item.conversationId)
    // Initial conversation layout pins the latest reply on the first frame.
    window.requestAnimationFrame(() => window.requestAnimationFrame(() => {
      const card = document.querySelector<HTMLElement>(`.conv-toolcall[data-call-id="${CSS.escape(item.callId)}"]`)
      if (!card) return
      const group = card.closest<HTMLDetailsElement>('details.conv-process')
      if (group) group.open = true
      card.querySelector<HTMLElement>('.conv-toolcall-title')?.focus({ preventScroll: true })
      card.scrollIntoView({ block: 'center', inline: 'nearest' })
      card.classList.add('conv-item-flash')
      window.setTimeout(() => card.classList.remove('conv-item-flash'), 1600)
    }))
  }

  const decide = async (item: StudioToolApprovalItem, position: number, decision: Decision) => {
    if (busyRef.current.has(item.callId) || slots[item.callId]?.status === 'confirmed') return
    if (item.expiresAt && Date.parse(item.expiresAt) <= Date.now()) {
      setNow(Date.now())
      void actions.refreshPendingToolCalls()
      return
    }
    busyRef.current.add(item.callId)
    const update = (status: ApprovalSlot['status'], error?: string) => setSlots((current) => ({
      ...current,
      [item.callId]: { item, position, decision, status, error },
    }))
    update('submitting')
    try {
      let error: string | undefined
      const confirmed = await actions.decideToolApproval(
        item.conversationId,
        item.callId,
        decision,
        undefined,
        (message) => { error = message },
      )
      update(confirmed ? 'confirmed' : 'failed', error)
    } finally {
      busyRef.current.delete(item.callId)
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
            title="刷新审批与会话状态"
            aria-label="刷新审批与会话状态"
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
              {rows.length === 0 && pendingToolCallsLoading && !pendingToolCallsError ? (
                <p className="studio-approval-loading" role="status">
                  <Loader2 size={13} className="studio-spin" aria-hidden="true" />
                  正在检查等待批准的工具调用…
                </p>
              ) : null}
              {rows.map((item, position) => (
                <ToolApprovalCard
                  key={item.callId}
                  item={item}
                  slot={slots[item.callId]}
                  resolvedElsewhere={slots[item.callId]?.status === 'failed' && !pendingToolCalls.some((call) => call.callId === item.callId)}
                  readOnly={isReadOnlyProjection(projections[item.conversationId] ?? null)}
                  now={now}
                  onOpen={openToolConversation}
                  onDecide={(decision) => void decide(item, position, decision)}
                />
              ))}
            </section>
          ) : null}
          {showEmpty ? (
            <>
              <p className="pp-empty studio-pending-empty">
                <CircleCheck size={18} aria-hidden="true" />
                暂无待处理事项
              </p>
              <p className="pp-empty studio-pending-hint">
                工具审批、待决策、执行恢复、交付阻塞和排队输入会显示在这里。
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
    </dialog>
  )
}
