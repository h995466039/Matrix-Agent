import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
import {
  ArrowDown,
  ArrowUp,
  Clock3,
  Pencil,
  Play,
  Trash2,
} from 'lucide-react'
import type { ConversationProjection } from '../../types'
import { useStudioStore } from '../store'
import { isDraftKey, type DraftAttachment, type SendOverrides } from '../types'
import {
  claimNextForSend,
  commitFollowUpSend,
  emptyFollowUpQueue,
  enqueueFollowUp,
  handleGenerationTerminal,
  markWaitingGeneration,
  moveFollowUp,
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
  move: (id: string, direction: 'up' | 'down') => void
  sendNow: (id: string) => void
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
  const [queue, setQueue] = useState<FollowUpQueueState>(() => readQueue(tabKey))
  const [sendingNow, setSendingNow] = useState(false)
  const queueRef = useRef(queue)
  const inFlightRef = useRef(false)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  // Ensure recovered state (e.g. pendingSend -> paused) is persisted.
  useEffect(() => {
    writeQueue(tabKey, queueRef.current)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabKey])

  const applyQueue = useCallback(
    (
      next:
        | FollowUpQueueState
        | ((current: FollowUpQueueState) => FollowUpQueueState),
    ): FollowUpQueueState => {
      const current = queueRef.current
      const resolved = typeof next === 'function' ? next(current) : next
      queueRef.current = resolved
      writeQueue(tabKey, resolved)
      if (mountedRef.current) setQueue(resolved)
      return resolved
    },
    [tabKey],
  )

  const sendQueuedItem = useCallback(
    async (item: QueuedFollowUp): Promise<boolean> => {
      if (inFlightRef.current) return false
      inFlightRef.current = true
      if (mountedRef.current) setSendingNow(true)
      const overrides: SendOverrides = {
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
      try {
        const ok = await store.actions.send(tabKey, item.body, overrides)
        if (ok) {
          const latestProjection = store.getState().projections[tabKey]
          const active = latestProjection?.studio?.activeGeneration ?? null
          const latest = latestProjection?.studio?.latestGeneration ?? null
          const generationId = active?.id ?? latest?.id ?? null
          applyQueue((current) => commitFollowUpSend(current, generationId))
          return true
        }
        const message =
          store.getState().lastError || '发送失败，请检查目标、项目范围或附件后重试。'
        applyQueue((current) => rollbackFollowUpSend(current, item, message))
        return false
      } finally {
        inFlightRef.current = false
        if (mountedRef.current) setSendingNow(false)
      }
    },
    [applyQueue, store, tabKey],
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
      const current = queueRef.current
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
    [applyQueue, store],
  )

  const edit = useCallback(
    (id: string, body: string) => {
      applyQueue((current) => updateFollowUpBody(current, id, body))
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

  const resume = useCallback(() => {
    const current = queueRef.current
    if (!current.items.length) return
    if (inFlightRef.current || current.pendingSend) return
    const resumed = applyQueue((state) => resumeFollowUpQueue(state))
    if (!activeGenerationId && !sending && resumed.items.length) {
      const claimed = claimNextForSend(resumed)
      if (!claimed) return
      applyQueue(claimed.queue)
      void sendQueuedItem(claimed.item)
    }
  }, [activeGenerationId, applyQueue, sendQueuedItem, sending])

  const sendNow = useCallback(
    (id: string) => {
      if (inFlightRef.current) return
      const current = queueRef.current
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
        store.actions.showToast(
          '当前回复生成中',
          '已将这条排队消息移到队首，当前回复成功后自动发送。',
          'info',
        )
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
    [activeGenerationId, applyQueue, sendQueuedItem, sending, store],
  )

  const clear = useCallback(() => {
    if (inFlightRef.current) return
    const previous = queueRef.current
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
  }, [applyQueue, store])

  // Reconcile restored/enqueued items with real reply generation transitions.
  useEffect(() => {
    if (isDraftKey(tabKey)) return
    const current = queueRef.current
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
    projection,
    queue,
    sendQueuedItem,
    sending,
    tabKey,
  ])

  return {
    queue,
    sendingNow,
    enqueue,
    remove,
    edit,
    move,
    sendNow,
    resume,
    clear,
    activeGenerationId,
  }
}

const PAUSE_REASON_LABEL: Record<string, string> = {
  failed: '生成失败',
  stopped: '已停止生成',
  interrupted: '已中断',
  unknown: '状态未知',
  send_failed: '发送失败',
  pending_send: '上次发送已中断',
}

export interface FollowUpQueueCardProps {
  queue: FollowUpQueueState
  sendingNow: boolean
  readOnly?: boolean
  onEdit: (id: string, body: string) => void
  onRemove: (id: string) => void
  onMove: (id: string, direction: 'up' | 'down') => void
  onSendNow: (id: string) => void
  onResume: () => void
  onClear: () => void
}

export function FollowUpQueueCard({
  queue,
  sendingNow,
  readOnly = false,
  onEdit,
  onRemove,
  onMove,
  onSendNow,
  onResume,
  onClear,
}: FollowUpQueueCardProps) {
  const [editingId, setEditingId] = useState<string | null>(null)
  const [draftBody, setDraftBody] = useState('')
  const cardRef = useRef<HTMLDivElement>(null)
  if (queue.items.length === 0 && !queue.paused) return null
  const reasonLabel = PAUSE_REASON_LABEL[queue.pauseReason] ?? (queue.pauseReason || '已暂停')

  const focusEditButton = (id: string) => {
    window.requestAnimationFrame(() => {
      const row = Array.from(
        cardRef.current?.querySelectorAll<HTMLElement>('[data-followup-item]') ?? [],
      ).find((node) => node.dataset.followupItem === id)
      row?.querySelector<HTMLButtonElement>('[data-followup-action="edit"]')?.focus({
        preventScroll: true,
      })
    })
  }

  const canSave = (item: QueuedFollowUp) =>
    draftBody.trim().length > 0 || Boolean(item.attachments && item.attachments.length > 0)

  const beginEdit = (item: QueuedFollowUp) => {
    setEditingId(item.id)
    setDraftBody(item.body)
  }

  const cancelEdit = (item: QueuedFollowUp) => {
    setEditingId(null)
    setDraftBody('')
    focusEditButton(item.id)
  }

  const commitEdit = (item: QueuedFollowUp) => {
    if (!canSave(item)) return
    onEdit(item.id, draftBody)
    setEditingId(null)
    setDraftBody('')
    focusEditButton(item.id)
  }

  const onEditKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>, item: QueuedFollowUp) => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      commitEdit(item)
    } else if (event.key === 'Escape') {
      event.preventDefault()
      cancelEdit(item)
    }
  }

  return (
    <div
      ref={cardRef}
      className={`conv-queue conv-followup${queue.paused ? ' conv-followup--paused' : ''}`}
      role="status"
      aria-label={`排队跟进 ${queue.items.length} 条`}
      data-followup-queue="true"
    >
      <div className="conv-followup-head">
        <span className="conv-followup-title">
          <Clock3 size={12} aria-hidden="true" />
          排队跟进 · {queue.items.length} 条
          {queue.paused ? (
            <em className="conv-followup-paused" title={reasonLabel}>
              已暂停 · {reasonLabel}
            </em>
          ) : null}
        </span>
        <span className="conv-followup-head-actions">
          {queue.paused && queue.items.length > 0 && !readOnly ? (
            <button
              type="button"
              className="conv-followup-btn conv-followup-resume"
              onClick={onResume}
              disabled={sendingNow}
              title="继续按顺序自动发送队列"
            >
              继续队列
            </button>
          ) : null}
          {queue.items.length > 0 && !readOnly ? (
            <button
              type="button"
              className="conv-followup-btn"
              onClick={onClear}
              disabled={sendingNow}
              title="清空排队消息"
            >
              清空
            </button>
          ) : null}
        </span>
      </div>
      {queue.items.map((item, index) => {
        const editing = editingId === item.id
        return (
          <div className="conv-followup-row" key={item.id} data-followup-item={item.id}>
            <span className="conv-queue-seq" aria-hidden="true">
              {index + 1}
            </span>
            {editing ? (
              <div className="conv-followup-edit">
                <textarea
                  value={draftBody}
                  onChange={(event) => setDraftBody(event.target.value)}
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
                    title={canSave(item) ? '保存排队消息' : '输入内容或保留附件后才能保存'}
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
                      disabled={index === 0 || sendingNow}
                      aria-label={`上移排队消息 ${index + 1}`}
                      title="上移"
                    >
                      <ArrowUp size={12} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="conv-followup-icon"
                      onClick={() => onMove(item.id, 'down')}
                      disabled={index === queue.items.length - 1 || sendingNow}
                      aria-label={`下移排队消息 ${index + 1}`}
                      title="下移"
                    >
                      <ArrowDown size={12} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="conv-followup-icon"
                      data-followup-action="edit"
                      onClick={() => beginEdit(item)}
                      disabled={sendingNow}
                      aria-label={`编辑排队消息 ${index + 1}`}
                      title="编辑"
                    >
                      <Pencil size={12} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="conv-followup-icon"
                      onClick={() => onSendNow(item.id)}
                      disabled={sendingNow}
                      aria-label={`立即发送排队消息 ${index + 1}`}
                      title="立即发送"
                    >
                      <Play size={12} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="conv-followup-icon conv-followup-remove"
                      onClick={() => onRemove(item.id)}
                      disabled={sendingNow}
                      aria-label={`删除排队消息 ${index + 1}`}
                      title="删除"
                    >
                      <Trash2 size={12} aria-hidden="true" />
                    </button>
                  </span>
                ) : null}
              </>
            )}
          </div>
        )
      })}
      {queue.items.length > 0 ? (
        <div className="conv-followup-foot">
          {queue.paused
            ? '队列已暂停，保留全部消息；可继续队列或立即发送某一条。'
            : '当前回复成功后自动发送下一条；失败或停止会暂停并保留队列。'}
        </div>
      ) : null}
    </div>
  )
}
