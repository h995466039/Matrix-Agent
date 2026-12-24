import { useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react'
import {
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CircleDot,
  Clock,
  Inbox,
  RefreshCw,
  ShieldCheck,
  X,
} from 'lucide-react'
import { useStudio, useStudioActions } from '../store'
import { collectPending, pendingTotal, type PendingItem, type PendingKind } from './pending'
import { reveal } from './motion'
import { modLabel } from './utils'

function PendingMark({ kind }: { kind: PendingKind }) {
  if (kind === 'decisions') return <CircleAlert size={17} aria-hidden="true" />
  if (kind === 'recovery') return <RefreshCw size={17} aria-hidden="true" />
  if (kind === 'delivery') return <ShieldCheck size={17} aria-hidden="true" />
  if (kind === 'hold') return <CircleDot size={17} aria-hidden="true" />
  return <Clock size={17} aria-hidden="true" />
}

export default function PendingPanel() {
  const projections = useStudio((state) => state.projections)
  const conversations = useStudio((state) => state.conversations)
  const actions = useStudioActions()
  const dialogRef = useRef<HTMLDialogElement | null>(null)
  const [refreshing, setRefreshing] = useState(false)

  const groups = useMemo(() => collectPending(projections, conversations), [projections, conversations])
  const total = useMemo(() => pendingTotal(groups), [groups])
  const projectionIds = useMemo(() => Object.keys(projections), [projections])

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
      const target = dialog.querySelector<HTMLElement>('.modal-row')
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

  const refreshAll = async () => {
    if (!projectionIds.length) return
    setRefreshing(true)
    try {
      await Promise.all(projectionIds.map((id) => actions.refreshProjection(id)))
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
            title="刷新全部会话投影"
            aria-label="刷新全部会话投影"
            disabled={refreshing || projectionIds.length === 0}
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
          {total === 0 ? (
            <>
              <p className="pp-empty studio-pending-empty">
                <CircleCheck size={18} aria-hidden="true" />
                目前没有待处理事项
              </p>
              <p className="pp-empty studio-pending-hint">
                会话出现待决策、执行恢复、交付阻塞或排队输入时，会汇总到这里。
              </p>
            </>
          ) : (
            groups.map((group) => (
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
            ))
          )}
        </div>
      </div>
      <footer className="modal-actions">
        <span className="studio-pending-foot">{modLabel('I')} 切换待处理 · 选择一项跳到对应会话</span>
      </footer>
    </dialog>
  )
}
