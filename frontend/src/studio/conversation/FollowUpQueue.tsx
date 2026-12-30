import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
import {
  ArrowDown,
  ArrowUp,
  ArrowUpToLine,
  ChevronDown,
  ChevronUp,
  Clock3,
  Pencil,
  Play,
  Trash2,
} from 'lucide-react'
import type { ConversationProjection } from '../../types'
import { useStudioStore, type StudioStore } from '../store'
import { isDraftKey, type DraftAttachment, type SendOverrides } from '../types'
import { isImageAttachment } from './attachmentPolicy'
import {
  claimNextForSend,
  commitFollowUpSend,
  emptyFollowUpQueue,
  enqueueFollowUp,
  handleGenerationTerminal,
  markWaitingGeneration,
  moveFollowUp,
  pauseFollowUpQueue,
  parseFollowUpQueues,
  recoverFollowUpQueue,
  removeFollowUp,
  resumeFollowUpQueue,
  rollbackFollowUpSend,
  serializeFollowUpQueues,
  updateFollowUpBody,
  type FollowUpQueueState,
  type GenerationTerminalState,
  type QueuedFollowUp,
} from './queueModel'

export const FOLLOW_UP_QUEUE_KEY = 'relay.studio.conversation.followups.v1'

const ACTIVE_GENERATION_STATES = new Set(['queued', 'streaming', 'stopping'])
const TERMINAL_GENERATION_STATES = new Set([
  'completed',
  'stopped',
  'failed',
  'interrupted',
  'unknown',
])

function readAllQueues(): Record<string, FollowUpQueueState> {
  try {
    if (typeof window === 'undefined') return {}
    return parseFollowUpQueues(window.localStorage.getItem(FOLLOW_UP_QUEUE_KEY))
  } catch {
    return {}
  }
}

function readQueue(tabKey: string): FollowUpQueueState {
  const stored = readAllQueues()[tabKey]
  return recoverFollowUpQueue(stored ?? emptyFollowUpQueue())
}

// A tab switch remounts Composer while its send can still finish. Reuse that
// queue until settlement so the response applies to the latest edits. A real
// reload has no live requests and still follows the persisted recovery path.
const pendingQueues = new WeakMap<StudioStore, Map<string, ReturnType<typeof createQueue>>>()

function createQueue(tabKey: string) {
  let current = readQueue(tabKey)
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => current,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    apply(next: FollowUpQueueState | ((queue: FollowUpQueueState) => FollowUpQueueState)) {
      current = typeof next === 'function' ? next(current) : next
      writeQueue(tabKey, current)
      for (const listener of listeners) listener()
      return current
    },
  }
}

function writeQueue(tabKey: string, queue: FollowUpQueueState): void {
  try {
    if (typeof window === 'undefined') return
    const all = readAllQueues()
    if (
      queue.items.length === 0 &&
      !queue.paused &&
      !queue.pendingSend &&
      !queue.waitGenId
    ) {
      delete all[tabKey]
    } else {
      all[tabKey] = queue
    }
    const serialized = serializeFollowUpQueues(all)
    if (serialized === '{}') window.localStorage.removeItem(FOLLOW_UP_QUEUE_KEY)
    else window.localStorage.setItem(FOLLOW_UP_QUEUE_KEY, serialized)
  } catch {
    // Storage may be full/unavailable; queue remains in memory for this tab.
  }
}

function newQueueId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `follow-${crypto.randomUUID()}`
    }
  } catch {
    // fall through
  }
  return `follow-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

function activeReplyGenerationId(projection: ConversationProjection | null): string | null {
  const active = projection?.studio?.activeGeneration ?? null
  if (active) return active.id
  const latest = projection?.studio?.latestGeneration ?? null
  if (latest && ACTIVE_GENERATION_STATES.has(latest.state)) return latest.id
  return null
}

export interface FollowUpItemInput {
  body: string
  targetKey?: string | null
  modelId?: string | null
  reasoningEffort?: QueuedFollowUp['reasoningEffort']
  intent?: QueuedFollowUp['intent']
  projectIds?: string[]
  contextMode?: QueuedFollowUp['contextMode']
  attachments?: DraftAttachment[]
  skillBindings?: QueuedFollowUp['skillBindings']
}

export interface FollowUpQueueApi {
  queue: FollowUpQueueState
  sendingNow: boolean
  enqueue: (input: FollowUpItemInput, waitGenerationId?: string | null) => QueuedFollowUp
  remove: (id: string) => void
  edit: (id: string, body: string) => void
  finishEdit: (save: boolean) => void
  move: (id: string, direction: 'up' | 'down') => void
  sendNow: (id: string) => void
  pause: () => void
  resume: () => void
  clear: () => void
  activeGenerationId: string | null
}

export function useFollowUpQueue(input: {
  tabKey: string
  projection: ConversationProjection | null
  sending: boolean
}): FollowUpQueueApi {
  const { tabKey, projection, sending } = input
  const store = useStudioStore()
  const session = useMemo(
    () => pendingQueues.get(store)?.get(tabKey) ?? createQueue(tabKey),
    [store, tabKey],
  )
  const { apply: applyQueue, getSnapshot } = session
  const queue = useSyncExternalStore(session.subscribe, getSnapshot, getSnapshot)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  // Ensure recovered state (e.g. pendingSend -> paused) is persisted.
  useEffect(() => {
    writeQueue(tabKey, getSnapshot())
  }, [tabKey, getSnapshot])

  const sendQueuedItem = useCallback(
    async (item: QueuedFollowUp): Promise<boolean> => {
      const pending = pendingQueues.get(store) ?? new Map<string, typeof session>()
      if (pending.has(tabKey)) return false
      pending.set(tabKey, session)
      pendingQueues.set(store, pending)
      let message = '发送失败，请检查目标、项目范围或附件后重试。'
      const overrides: SendOverrides = {
        onQueueError: (reason) => { message = reason },
        targetKey: item.targetKey ?? null,
        modelId: item.modelId ?? null,
        reasoningEffort: item.reasoningEffort ?? 'auto',
        route: 'reply',
        intent: item.intent ?? 'ask',
        timing: 'auto',
        projectIds: item.projectIds ?? [],
        contextMode: item.contextMode ?? 'thread',
        attachments: (item.attachments ?? []) as DraftAttachment[],
        skillBindings: item.skillBindings ?? [],
      }
      let ok = false
      try {
        ok = await store.actions.send(tabKey, item.body, overrides)
      } catch (error) {
        if (error instanceof Error && error.message) message = error.message
      } finally {
        pending.delete(tabKey)
      }
      if (!ok) {
        applyQueue((current) => rollbackFollowUpSend(current, item, message))
        return false
      }
      const studio = store.getState().projections[tabKey]?.studio
      const generationId = studio?.activeGeneration?.id ?? studio?.latestGeneration?.id ?? null
      applyQueue((current) => commitFollowUpSend(current, generationId))
      return true
    },
    [applyQueue, session, store, tabKey],
  )

  const enqueue = useCallback(
    (item: FollowUpItemInput, waitGenerationId?: string | null): QueuedFollowUp => {
      const nextItem: QueuedFollowUp = {
        id: newQueueId(),
        body: item.body,
        createdAt: Date.now(),
        targetKey: item.targetKey ?? null,
        modelId: item.modelId ?? null,
        ...(item.reasoningEffort ? { reasoningEffort: item.reasoningEffort } : {}),
        ...(item.intent ? { intent: item.intent } : {}),
        ...(item.projectIds ? { projectIds: [...item.projectIds] } : {}),
        ...(item.contextMode ? { contextMode: item.contextMode } : {}),
        ...(item.attachments?.length ? { attachments: [...item.attachments] } : {}),
        ...(item.skillBindings?.length
          ? { skillBindings: item.skillBindings.map((binding) => ({ ...binding })) }
          : {}),
      }
      applyQueue((current) => enqueueFollowUp(current, nextItem, waitGenerationId))
      return nextItem
    },
    [applyQueue],
  )

  const remove = useCallback(
    (id: string) => {
      const current = getSnapshot()
      const index = current.items.findIndex((item) => item.id === id)
      const removed = index >= 0 ? current.items[index] : undefined
      if (!removed) return
      applyQueue((state) => removeFollowUp(state, id))
      store.actions.showToast(
        '已删除排队消息',
        removed.body.trim() ? removed.body.slice(0, 60) : '仅附件',
        'info',
        {
          label: '撤销',
          onClick: () => {
            if (!mountedRef.current) return
            applyQueue((state) => {
              if (state.items.some((item) => item.id === removed.id)) return state
              const items = [...state.items]
              items.splice(Math.min(index, items.length), 0, removed)
              return { ...state, items }
            })
          },
        },
      )
    },
    [applyQueue, getSnapshot, store],
  )

  const edit = useCallback(
    (id: string, body: string) => {
      applyQueue((current) => ({ ...current, editing: { id, body } }))
    },
    [applyQueue],
  )

  const finishEdit = useCallback(
    (save: boolean) => {
      applyQueue((current) => {
        const { editing, ...rest } = current
        if (!editing) return current
        if (save) return updateFollowUpBody(rest, editing.id, editing.body)
        return rest.paused ? rest : pauseFollowUpQueue(rest, 'edit_cancelled')
      })
    },
    [applyQueue],
  )

  const move = useCallback(
    (id: string, direction: 'up' | 'down') => {
      applyQueue((current) => moveFollowUp(current, id, direction))
    },
    [applyQueue],
  )

  const activeGenerationId = activeReplyGenerationId(projection)

  const pause = useCallback(() => {
    applyQueue((state) => state.pendingSend || state.editing ? state : pauseFollowUpQueue(state, 'manual'))
  }, [applyQueue])

  const resume = useCallback(() => {
    const current = getSnapshot()
    if (!current.items.length) return
    if (current.pendingSend || current.editing) return
    const resumed = applyQueue((state) => ({
      ...resumeFollowUpQueue(state),
      waitGenId: activeGenerationId,
    }))
    if (!activeGenerationId && !sending && resumed.items.length) {
      const claimed = claimNextForSend(resumed)
      if (!claimed) return
      applyQueue(claimed.queue)
      void sendQueuedItem(claimed.item)
    }
  }, [activeGenerationId, applyQueue, getSnapshot, sendQueuedItem, sending])

  const sendNow = useCallback(
    (id: string) => {
      const current = getSnapshot()
      if (current.pendingSend || current.editing) return
      const item = current.items.find((entry) => entry.id === id)
      if (!item) return
      if (activeGenerationId || sending) {
        applyQueue((state) => {
          const exists = state.items.find((entry) => entry.id === id)
          if (!exists) return state
          return {
            ...state,
            items: [exists, ...state.items.filter((entry) => entry.id !== id)],
            waitGenId: state.waitGenId ?? activeGenerationId ?? null,
          }
        })
        return
      }
      const claimedQueue: FollowUpQueueState = {
        ...current,
        items: current.items.filter((entry) => entry.id !== id),
        paused: false,
        pauseReason: '',
        waitGenId: null,
        pendingSend: true,
      }
      applyQueue(claimedQueue)
      void sendQueuedItem(item)
    },
    [activeGenerationId, applyQueue, getSnapshot, sendQueuedItem, sending],
  )

  const clear = useCallback(() => {
    const previous = getSnapshot()
    if (previous.pendingSend || previous.editing) return
    if (!previous.items.length && !previous.paused) return
    applyQueue(emptyFollowUpQueue())
    store.actions.showToast(
      '已清空排队消息',
      `已移除 ${previous.items.length} 条排队跟进。`,
      'info',
      {
        label: '撤销',
        onClick: () => {
          if (!mountedRef.current) return
          applyQueue((state) => {
            if (state.items.length > 0 || state.pendingSend) return state
            return {
              ...previous,
              waitGenId: state.waitGenId ?? previous.waitGenId,
            }
          })
        },
      },
    )
  }, [applyQueue, getSnapshot, store])

  // Reconcile restored/enqueued items with real reply generation transitions.
  useEffect(() => {
    if (isDraftKey(tabKey)) return
    const current = getSnapshot()
    if (current.pendingSend) return
    if (activeGenerationId) {
      if (!current.paused && current.items.length > 0 && !current.waitGenId) {
        applyQueue(markWaitingGeneration(current, activeGenerationId))
      }
      return
    }
    if (sending) return
    if (!current.items.length || current.paused) return
    const latest = projection?.studio?.latestGeneration ?? null
    if (current.waitGenId && latest?.id !== current.waitGenId) return
    const generation = current.waitGenId
      ? latest && latest.id === current.waitGenId
        ? latest
        : null
      : latest
    if (!generation || !TERMINAL_GENERATION_STATES.has(generation.state)) return
    const settled = handleGenerationTerminal(
      current,
      generation.id,
      generation.state as GenerationTerminalState,
    )
    if (settled.action === 'send_next') {
      const claimed = claimNextForSend(settled.queue)
      if (!claimed) {
        applyQueue(settled.queue)
        return
      }
      applyQueue(claimed.queue)
      void sendQueuedItem(claimed.item)
      return
    }
    if (settled.queue !== current) applyQueue(settled.queue)
  }, [
    activeGenerationId,
    applyQueue,
    getSnapshot,
    projection,
    queue,
    sendQueuedItem,
    sending,
    tabKey,
  ])

  return {
    queue,
    sendingNow: queue.pendingSend,
    enqueue,
    remove,
    edit,
    finishEdit,
    move,
    sendNow,
    pause,
    resume,
    clear,
    activeGenerationId,
  }
}

const PAUSE_REASON_LABEL: Record<string, string> = {
  manual: '手动暂停',
  failed: '生成失败',
  stopped: '已停止生成',
  interrupted: '已中断',
  unknown: '状态未知',
  send_failed: '发送失败',
  pending_send: '上次发送已中断',
  edit_cancelled: '已恢复原文',
}

export interface FollowUpQueueCardProps {
  queue: FollowUpQueueState
  sendingNow: boolean
  generating: boolean
  readOnly?: boolean
  onEdit: (id: string, body: string) => void
  onFinishEdit: (save: boolean) => void
  onRemove: (id: string) => void
  onMove: (id: string, direction: 'up' | 'down') => void
  onSendNow: (id: string) => void
  onPause: () => void
  onResume: () => void
  onClear: () => void
}

export function FollowUpQueueCard({
  queue,
  sendingNow,
  generating,
  readOnly = false,
  onEdit,
  onFinishEdit,
  onRemove,
  onMove,
  onSendNow,
  onPause,
  onResume,
  onClear,
}: FollowUpQueueCardProps) {
  const draftBody = queue.editing?.body ?? ''
  const busy = sendingNow || Boolean(queue.editing)
  const cardRef = useRef<HTMLDivElement>(null)
  const [collapsed, setCollapsed] = useState(true)
  const isEmpty = queue.items.length === 0 && !queue.paused
  useEffect(() => {
    if (isEmpty) setCollapsed(true)
  }, [isEmpty])
  if (isEmpty) return null
  const reasonLabel = PAUSE_REASON_LABEL[queue.pauseReason] ?? (queue.pauseReason || '已暂停')
  const nextItem = queue.items[0]
  const showCollapsed = collapsed && !queue.editing && !!nextItem
  const ToggleIcon = showCollapsed ? ChevronDown : ChevronUp

  const focusEditButton = (id: string) => {
    window.requestAnimationFrame(() => {
      const row = Array.from(
        cardRef.current?.querySelectorAll<HTMLElement>('[data-followup-item]') ?? [],
      ).find((node) => node.dataset.followupItem === id)
      const button = row?.querySelector<HTMLButtonElement>('[data-followup-action="edit"]')
      const target = button && !button.disabled ? button : document.getElementById('message')
      target?.focus({ preventScroll: true })
    })
  }

  const canSave = (item: QueuedFollowUp) => {
    if (draftBody.length > 40_000) return false
    if (draftBody.trim()) return true
    const attachments = item.attachments as DraftAttachment[] | undefined
    return attachments?.some((file) => typeof file?.name === 'string' && isImageAttachment(file)) ?? false
  }

  const cancelEdit = (item: QueuedFollowUp) => {
    onFinishEdit(false)
    focusEditButton(item.id)
  }

  const commitEdit = (item: QueuedFollowUp) => {
    if (!canSave(item)) return
    onFinishEdit(true)
    focusEditButton(item.id)
  }

  const onEditKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>, item: QueuedFollowUp) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      if (!event.repeat) commitEdit(item)
    } else if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      cancelEdit(item)
    }
  }

  const editButton = (item: QueuedFollowUp, index: number) => (
    <button
      type="button"
      className="conv-followup-icon"
      data-followup-action="edit"
      onClick={() => {
        setCollapsed(false)
        onEdit(item.id, item.body)
      }}
      disabled={busy}
      aria-label={`编辑排队消息 ${index + 1}`}
      title="编辑"
    >
      <Pencil size={12} aria-hidden="true" />
    </button>
  )

  const removeButton = (item: QueuedFollowUp, index: number) => (
    <button
      type="button"
      className="conv-followup-icon conv-followup-remove"
      onClick={() => onRemove(item.id)}
      disabled={busy}
      aria-label={`删除排队消息 ${index + 1}`}
      title="删除"
    >
      <Trash2 size={12} aria-hidden="true" />
    </button>
  )

  return (
    <div
      ref={cardRef}
      className={`conv-queue conv-followup${showCollapsed ? ' conv-followup--collapsed' : ''}${queue.paused ? ' conv-followup--paused' : ''}`}
      role="group"
      aria-label={`排队跟进 ${queue.items.length} 条`}
      data-followup-queue="true"
    >
      <div
        className={showCollapsed ? 'conv-followup-head conv-followup-row' : 'conv-followup-head'}
        data-followup-item={showCollapsed ? nextItem.id : undefined}
      >
        <span className="conv-followup-title" role="status">
          <Clock3 size={12} aria-hidden="true" />
          <span className="conv-followup-count">排队跟进 · {queue.items.length} 条</span>
          {queue.editing ? (
            <em className="conv-followup-paused">
              {queue.paused ? '编辑中，队列已暂停' : '编辑中，保存后继续'}
            </em>
          ) : queue.paused ? (
            <em className="conv-followup-paused" title={reasonLabel}>
              {queue.pauseReason === 'manual' ? '已暂停' : '已暂停 · ' + reasonLabel}
            </em>
          ) : (
            <span className="conv-followup-when">{sendingNow ? '发送中' : generating ? '生成后发送' : '等待发送'}</span>
          )}
        </span>
        {showCollapsed ? (
          <span className="conv-followup-body" title={nextItem.body}>{nextItem.body || '（仅附件）'}</span>
        ) : null}
        <span className="conv-followup-head-actions">
          {showCollapsed && !readOnly ? (
            <>{editButton(nextItem, 0)}{removeButton(nextItem, 0)}</>
          ) : null}
          {!showCollapsed && nextItem && !readOnly ? (
            <>
              <button
                type="button"
                className={queue.paused ? 'conv-followup-btn conv-followup-resume' : 'conv-followup-btn'}
                onClick={queue.paused ? onResume : onPause}
                disabled={busy}
                title={queue.paused ? '继续按顺序自动发送队列' : '暂停自动发送队列'}
              >
                {queue.paused ? '继续队列' : '暂停队列'}
              </button>
              <button type="button" className="conv-followup-btn" onClick={onClear} disabled={busy} title="清空排队消息">
                清空
              </button>
            </>
          ) : null}
          {nextItem ? (
            <button
              type="button"
              className="conv-followup-icon conv-followup-toggle"
              onClick={() => setCollapsed(!showCollapsed)}
              disabled={Boolean(queue.editing)}
              aria-expanded={!showCollapsed}
              aria-label={showCollapsed ? '展开排队消息' : '收起排队消息'}
            >
              <ToggleIcon size={14} aria-hidden="true" />
            </button>
          ) : null}
        </span>
      </div>
      {!showCollapsed && queue.items.map((item, index) => {
        const editing = !readOnly && queue.editing?.id === item.id
        return (
          <div className="conv-followup-row" key={item.id} data-followup-item={item.id}>
            <span className="conv-queue-seq" aria-hidden="true">
              {index + 1}
            </span>
            {editing ? (
              <div className="conv-followup-edit">
                <textarea
                  value={draftBody}
                  onChange={(event) => onEdit(item.id, event.target.value)}
                  onKeyDown={(event) => onEditKeyDown(event, item)}
                  autoFocus
                  rows={2}
                  aria-label="编辑排队消息"
                />
                <div className="conv-followup-edit-actions">
                  <button
                    type="button"
                    className="conv-followup-btn"
                    onClick={() => cancelEdit(item)}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className="conv-followup-btn primary"
                    disabled={!canSave(item)}
                    title={canSave(item) ? '保存排队消息' : '请输入不超过 40000 字的正文，或保留图片附件'}
                    onClick={() => commitEdit(item)}
                  >
                    保存
                  </button>
                </div>
              </div>
            ) : (
              <>
                <span className="conv-followup-body" title={item.body}>
                  {item.body || '（仅附件）'}
                  {item.error ? (
                    <small className="conv-followup-error" title={item.error}>
                      {item.error}
                    </small>
                  ) : null}
                </span>
                {!readOnly ? (
                  <span className="conv-followup-actions">
                    <button
                      type="button"
                      className="conv-followup-icon"
                      onClick={() => onMove(item.id, 'up')}
                      disabled={index === 0 || busy}
                      aria-label={`上移排队消息 ${index + 1}`}
                      title="上移"
                    >
                      <ArrowUp size={12} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="conv-followup-icon"
                      onClick={() => onMove(item.id, 'down')}
                      disabled={index === queue.items.length - 1 || busy}
                      aria-label={`下移排队消息 ${index + 1}`}
                      title="下移"
                    >
                      <ArrowDown size={12} aria-hidden="true" />
                    </button>
                    {editButton(item, index)}
                    <button
                      type="button"
                      className="conv-followup-icon"
                      onClick={() => onSendNow(item.id)}
                      disabled={busy || (generating && index === 0)}
                      aria-label={generating ? `将排队消息 ${index + 1} 移到队首` : `立即发送排队消息 ${index + 1}`}
                      title={generating ? '移到队首' : '立即发送'}
                    >
                      {generating ? <ArrowUpToLine size={14} aria-hidden="true" /> : <Play size={14} aria-hidden="true" />}
                    </button>
                    {removeButton(item, index)}
                  </span>
                ) : null}
              </>
            )}
          </div>
        )
      })}
      {queue.editing ? (
        <div className="conv-followup-foot">
          Enter 保存 · Shift Enter 换行 · Esc 恢复原文并暂停
        </div>
      ) : null}
    </div>
  )
}
