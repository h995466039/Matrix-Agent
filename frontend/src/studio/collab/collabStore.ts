/* External store for Collab runs, detail, messages, workers and real-time
 * resync (SSE `studio.collab.*` + polling fallback). */

import { useSyncExternalStore } from 'react'
import { asRecord, isRecord, nullableStr, numOrNull, str } from '../apiCore'
import { studioEventSource, type StudioEventFrame } from '../events'
import {
  addCollabParticipant,
  collabDispatchAction,
  createCollabDispatch,
  createCollabGate,
  createCollabRun,
  createCollabTask,
  deleteCollabTask,
  getCollabRun,
  listCollabDispatches,
  listCollabGates,
  listCollabMessages,
  listCollabRuns,
  listCollabTasks,
  listCollabWorkers,
  readCollabWorker,
  removeCollabParticipant,
  resetCollabRun,
  resolveCollabGate,
  sendCollabMessage,
  updateCollabRun,
  updateCollabTask,
  type CollabDispatchAction,
  type CollabGateInput,
  type CollabRunCreateResult,
  type CollabSendResult,
  type CollabTaskInput,
  type CollabTaskPatch,
  type CollabWorkerReadResult,
  type CreateCollabDispatchInput,
  type CreateCollabRunInput,
  type SendCollabMessageInput,
  type UpdateCollabRunPatch,
} from './collabApi'
import {
  activeDispatches,
  normalizeCollabDispatch,
  normalizeCollabGate,
  normalizeCollabMessage,
  normalizeCollabRun,
  normalizeCollabTask,
  normalizeCollabWorker,
  sortMessagesChronologically,
  taskStateCounts,
  type CollabDispatch,
  type CollabGate,
  type CollabMessage,
  type CollabParticipant,
  type CollabRun,
  type CollabRunDetail,
  type CollabTask,
  type CollabWorker,
} from './collabModel'
import { studioErrorText } from '../apiCore'

export interface CollabRunsFilter {
  spaceId: string
  state: string
}

export interface CollabStoreState {
  runs: CollabRun[]
  runsNextCursor: string | null
  runsLoading: boolean
  runsLoaded: boolean
  runsError: string | null
  runsSyncedAt: string | null
  runsFilter: CollabRunsFilter
  activeRunId: string | null
  detail: CollabRunDetail | null
  detailLoading: boolean
  detailRefreshing: boolean
  detailError: string | null
  tasks: CollabTask[]
  dispatches: CollabDispatch[]
  gates: CollabGate[]
  workers: CollabWorker[]
  messages: CollabMessage[]
  messagesNextCursor: string | null
  messagesLoading: boolean
  messagesError: string | null
  connected: boolean
  lastSyncedAt: string | null
}

const initialState: CollabStoreState = {
  runs: [],
  runsNextCursor: null,
  runsLoading: false,
  runsLoaded: false,
  runsError: null,
  runsSyncedAt: null,
  runsFilter: { spaceId: '', state: '' },
  activeRunId: null,
  detail: null,
  detailLoading: false,
  detailRefreshing: false,
  detailError: null,
  tasks: [],
  dispatches: [],
  gates: [],
  workers: [],
  messages: [],
  messagesNextCursor: null,
  messagesLoading: false,
  messagesError: null,
  connected: false,
  lastSyncedAt: null,
}

type Listener = () => void

function mergeMessages(existing: CollabMessage[], incoming: CollabMessage[]): CollabMessage[] {
  const map = new Map<string, CollabMessage>()
  for (const message of existing) map.set(message.id, message)
  for (const message of incoming) {
    if (!message.id) continue
    const previous = map.get(message.id)
    map.set(message.id, previous ? { ...previous, ...message } : message)
  }
  return sortMessagesChronologically([...map.values()])
}

function mergeById<T extends { id: string }>(existing: T[], incoming: T[]): T[] {
  const map = new Map<string, T>()
  for (const item of existing) map.set(item.id, item)
  for (const item of incoming) {
    if (!item.id) continue
    const previous = map.get(item.id)
    map.set(item.id, previous ? { ...previous, ...item } : item)
  }
  return [...map.values()]
}

export class CollabStore {
  private state: CollabStoreState = { ...initialState }
  private listeners = new Set<Listener>()
  private runsRequestEpoch = 0
  private runRequestEpoch = 0
  private resyncRequestEpoch = 0
  private resyncTimer: ReturnType<typeof setTimeout> | null = null
  private resyncingPromise: Promise<void> | null = null
  private resyncingRunId: string | null = null
  private stopRealtimeFn: (() => void) | null = null
  private pollTimer: ReturnType<typeof setInterval> | null = null
  private realtimeRunId: string | null = null

  getState = (): CollabStoreState => this.state

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private set(patch: Partial<CollabStoreState>): void {
    this.state = { ...this.state, ...patch }
    for (const listener of this.listeners) listener()
  }

  /* --------------------------------- Runs --------------------------------- */

  async loadRuns(
    filter?: Partial<CollabRunsFilter>,
  ): Promise<CollabRun[]> {
    const requestEpoch = ++this.runsRequestEpoch
    const merged: CollabRunsFilter = { ...this.state.runsFilter, ...filter }
    this.set({ runsFilter: merged, runsLoading: true, runsError: null })
    try {
      const result = await listCollabRuns({
        spaceId: merged.spaceId || undefined,
        state: merged.state || undefined,
        limit: 60,
      })
      if (this.runsRequestEpoch !== requestEpoch) return result.items
      this.set({
        runs: result.items,
        runsNextCursor: result.nextCursor,
        runsLoading: false,
        runsLoaded: true,
        runsError: null,
        runsSyncedAt: new Date().toISOString(),
      })
      return result.items
    } catch (error) {
      if (this.runsRequestEpoch !== requestEpoch) return this.state.runs
      this.set({
        runsLoading: false,
        runsLoaded: true,
        runsError: studioErrorText(error),
      })
      return this.state.runs
    }
  }

  async createRun(input: CreateCollabRunInput): Promise<CollabRunCreateResult> {
    const result = await createCollabRun(input)
    const existing = this.state.runs.filter((run) => run.id !== result.run.id)
    this.set({
      runs: [result.run, ...existing],
      runsLoaded: true,
      runsError: null,
      runsSyncedAt: new Date().toISOString(),
    })
    return result
  }

  /* -------------------------------- Active -------------------------------- */

  async openRun(runId: string): Promise<void> {
    // Retrying a failed load in the current board keeps its event subscription.
    if (this.realtimeRunId !== runId) this.stopRealtime()
    const epoch = ++this.runRequestEpoch
    this.set({
      activeRunId: runId,
      detail: null,
      detailLoading: true,
      detailRefreshing: false,
      detailError: null,
      tasks: [],
      dispatches: [],
      gates: [],
      workers: [],
      messages: [],
      messagesNextCursor: null,
      messagesLoading: true,
      messagesError: null,
      lastSyncedAt: null,
      connected: this.realtimeRunId === runId && studioEventSource.isConnected(),
    })
    try {
      const detail = await getCollabRun(runId)
      if (this.runRequestEpoch !== epoch || this.state.activeRunId !== runId) return
      let tasks = detail.tasks
      let dispatches = detail.dispatches
      let gates = detail.gates
      let workers: CollabWorker[] = []
      let messages: CollabMessage[] = []
      let nextCursor: string | null = null
      let messagesError: string | null = null
      const [tasksRes, dispatchesRes, gatesRes, workersRes, messagesRes] =
        await Promise.allSettled([
          listCollabTasks(runId),
          listCollabDispatches(runId),
          listCollabGates(runId),
          listCollabWorkers(runId),
          listCollabMessages(runId, { limit: 200 }),
        ])
      if (this.runRequestEpoch !== epoch || this.state.activeRunId !== runId) return
      if (tasksRes.status === 'fulfilled') tasks = tasksRes.value
      if (dispatchesRes.status === 'fulfilled') dispatches = dispatchesRes.value
      if (gatesRes.status === 'fulfilled') gates = gatesRes.value
      if (workersRes.status === 'fulfilled') workers = workersRes.value
      if (messagesRes.status === 'fulfilled') {
        messages = messagesRes.value.items
        nextCursor = messagesRes.value.nextCursor
      } else {
        messagesError = studioErrorText(messagesRes.reason)
      }
      const syncedRun = { ...detail.run, taskStats: taskStateCounts(tasks) }
      const normalizedDetail: CollabRunDetail = {
        ...detail,
        run: syncedRun,
        tasks,
        dispatches,
        gates,
        openGates: gates.filter((gate) => gate.state === 'open'),
      }
      const runs = this.state.runs.some((item) => item.id === syncedRun.id)
        ? this.state.runs.map((item) => (item.id === syncedRun.id ? { ...item, ...syncedRun } : item))
        : [syncedRun, ...this.state.runs]
      this.set({
        runs,
        detail: normalizedDetail,
        detailLoading: false,
        detailError: null,
        tasks,
        dispatches,
        gates,
        workers,
        messages: sortMessagesChronologically(messages),
        messagesNextCursor: nextCursor,
        messagesLoading: false,
        messagesError,
        lastSyncedAt: new Date().toISOString(),
      })
    } catch (error) {
      if (this.runRequestEpoch !== epoch || this.state.activeRunId !== runId) return
      this.set({
        detailLoading: false,
        messagesLoading: false,
        detailError: studioErrorText(error),
      })
    }
  }

  clearActive(): void {
    this.stopRealtime()
    this.runRequestEpoch += 1
    this.set({
      activeRunId: null,
      detail: null,
      detailLoading: false,
      detailRefreshing: false,
      detailError: null,
      tasks: [],
      dispatches: [],
      gates: [],
      workers: [],
      messages: [],
      messagesNextCursor: null,
      messagesLoading: false,
      messagesError: null,
      connected: false,
      lastSyncedAt: null,
    })
  }

  /* ------------------------------- Real-time ------------------------------- */

  /**
   * Subscribe to `studio.collab.*` events for the active run and enable a
   * throttled resync on events + a 5s fallback poll. Returns a cleanup that
   * stops the subscription (idempotent).
   */
  startRealtime(runId: string): () => void {
    if (this.realtimeRunId === runId && this.stopRealtimeFn) {
      return () => {
        if (this.realtimeRunId === runId) this.stopRealtime()
      }
    }
    this.stopRealtime()
    this.realtimeRunId = runId
    const unsubscribe = studioEventSource.subscribe(
      (frame) => this.handleStreamEvent(runId, frame),
      {
        prefixes: ['studio.collab.', 'studio.agent.'],
        runId,
        onOpen: () => {
          if (this.state.activeRunId !== runId) return
          const wasConnected = this.state.connected
          this.set({ connected: true })
          if (!wasConnected) this.scheduleResync(runId, 30)
        },
        onError: () => {
          if (this.state.activeRunId === runId) this.set({ connected: false })
        },
        onResync: () => {
          if (this.state.activeRunId === runId) void this.resyncRun(runId)
        },
      },
    )
    if (studioEventSource.isConnected() && this.state.activeRunId === runId) {
      this.set({ connected: true })
    }
    if (this.pollTimer) clearInterval(this.pollTimer)
    this.pollTimer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return
      if (this.state.activeRunId !== runId) return
      void this.resyncRun(runId, { quiet: true })
    }, 5000)
    const stop = () => {
      unsubscribe()
      if (this.pollTimer) {
        clearInterval(this.pollTimer)
        this.pollTimer = null
      }
      if (this.resyncTimer) {
        clearTimeout(this.resyncTimer)
        this.resyncTimer = null
      }
      if (this.realtimeRunId === runId) this.realtimeRunId = null
      if (this.state.connected) this.set({ connected: false })
    }
    this.stopRealtimeFn = () => {
      if (this.state.activeRunId === runId) {
        // store-level stop is handled by stopRealtime; this hook only cleans up
      }
      stop()
    }
    return () => {
      if (this.realtimeRunId === runId) this.stopRealtime()
    }
  }

  private stopRealtime(): void {
    const fn = this.stopRealtimeFn
    this.stopRealtimeFn = null
    this.realtimeRunId = null
    if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
    if (this.resyncTimer) {
      clearTimeout(this.resyncTimer)
      this.resyncTimer = null
    }
    if (fn) fn()
  }

  private scheduleResync(runId: string, delay = 220): void {
    if (this.resyncTimer) clearTimeout(this.resyncTimer)
    this.resyncTimer = setTimeout(() => {
      this.resyncTimer = null
      if (this.state.activeRunId === runId) void this.resyncRun(runId, { quiet: true })
    }, delay)
  }

  private handleStreamEvent(runId: string, frame: StudioEventFrame): void {
    if (this.state.activeRunId !== runId) return
    const payload = frame.payload
    const next: Partial<CollabStoreState> = {}
    // Optimistically merge entities when the event payload carries enough data.
    if (frame.type === 'studio.collab.message') {
      const rawMessage = isRecord(payload.message) ? payload.message : payload
      const rec = asRecord(rawMessage)
      if (typeof rec.id === 'string' && typeof rec.body === 'string') {
        const message = normalizeCollabMessage(rec)
        if (message.id) {
          next.messages = mergeMessages(this.state.messages, [message])
        }
      }
    }
    if (frame.type === 'studio.collab.run') {
      const rawRun = isRecord(payload.run) ? payload.run : null
      let incomingRun: CollabRun | null = null
      if (rawRun) {
        const run = normalizeCollabRun(rawRun)
        if (run.id === runId) incomingRun = run
      } else if (this.state.detail && payload.runId === runId && payload.state) {
        incomingRun = {
          ...this.state.detail.run,
          state: str(payload.state),
          version:
            numOrNull(payload.version) ?? this.state.detail.run.version,
        }
      }
      if (incomingRun) {
        const currentRun = this.state.detail?.run
        if (!currentRun || incomingRun.version >= currentRun.version) {
          if (this.state.detail) next.detail = { ...this.state.detail, run: incomingRun }
          if (this.state.runs.some((item) => item.id === incomingRun.id)) {
            next.runs = this.state.runs.map((item) =>
              item.id === incomingRun.id && incomingRun.version >= item.version
                ? { ...item, ...incomingRun }
                : item,
            )
          }
        }
      }
    }
    if (Object.keys(next).length > 0) this.set(next)
    this.scheduleResync(runId, 180)
  }

  /**
   * Re-fetch run detail + workers + new messages. Used after SSE events,
   * mutations and on reconnect/resyncRequired, and by the fallback poll.
   */
  async resyncRun(
    runId: string,
    options: { quiet?: boolean; activity?: boolean; force?: boolean } = {},
  ): Promise<void> {
    if (this.state.activeRunId !== runId) return
    if (
      this.resyncingPromise &&
      this.resyncingRunId === runId &&
      !options.force &&
      !options.activity
    ) {
      return this.resyncingPromise
    }
    const requestEpoch = ++this.resyncRequestEpoch
    this.resyncingRunId = runId
    const epoch = this.runRequestEpoch
    if (options.activity) this.set({ detailRefreshing: true })
    const task = (async () => {
      try {
        const afterCursor = this.state.messagesNextCursor
        const lastMessage = this.state.messages[this.state.messages.length - 1] ?? null
        const [detailRes, workersRes, messagesRes, tasksRes, dispatchesRes, gatesRes] =
          await Promise.allSettled([
            getCollabRun(runId),
            listCollabWorkers(runId),
            listCollabMessages(runId, {
              after: afterCursor ?? lastMessage?.id ?? undefined,
              limit: 200,
            }),
            listCollabTasks(runId),
            listCollabDispatches(runId),
            listCollabGates(runId),
          ])
        if (
          this.runRequestEpoch !== epoch ||
          this.state.activeRunId !== runId ||
          this.resyncRequestEpoch !== requestEpoch
        ) {
          return
        }
        if (detailRes.status === 'rejected') {
          if (!options.quiet) {
            this.set({ detailError: studioErrorText(detailRes.reason) })
          }
          return
        }
        const detail = detailRes.value
        const currentRun = this.state.detail?.run
        const responseIsStale =
          Boolean(
            currentRun &&
              currentRun.id === detail.run.id &&
              currentRun.version > detail.run.version,
          )
        if (responseIsStale) {
          const workers =
            workersRes.status === 'fulfilled' ? workersRes.value : this.state.workers
          let messages = this.state.messages
          let nextCursor = this.state.messagesNextCursor
          let messagesError: string | null = null
          if (messagesRes.status === 'fulfilled') {
            if (messagesRes.value.items.length > 0) {
              messages = mergeMessages(this.state.messages, messagesRes.value.items)
            }
            nextCursor = messagesRes.value.nextCursor ?? nextCursor
          } else {
            messagesError = studioErrorText(messagesRes.reason)
          }
          this.set({
            workers,
            messages,
            messagesNextCursor: nextCursor,
            messagesError,
          })
          return
        }
        const detailRun = detail.run
        const tasks = tasksRes.status === 'fulfilled' ? tasksRes.value : detail.tasks
        const dispatches =
          dispatchesRes.status === 'fulfilled' ? dispatchesRes.value : detail.dispatches
        const gates = gatesRes.status === 'fulfilled' ? gatesRes.value : detail.gates
        const workers =
          workersRes.status === 'fulfilled' ? workersRes.value : this.state.workers
        let messages = this.state.messages
        let nextCursor = this.state.messagesNextCursor
        let messagesError: string | null = null
        if (messagesRes.status === 'fulfilled') {
          if (messagesRes.value.items.length > 0) {
            messages = mergeMessages(this.state.messages, messagesRes.value.items)
          }
          nextCursor = messagesRes.value.nextCursor ?? nextCursor
        } else {
          messagesError = studioErrorText(messagesRes.reason)
        }
        const syncedRun = { ...detailRun, taskStats: taskStateCounts(tasks) }
        const nextDetail: CollabRunDetail = {
          ...detail,
          run: syncedRun,
          tasks,
          dispatches,
          gates,
          openGates: gates.filter((gate) => gate.state === 'open'),
        }
        const runs = this.state.runs.some((item) => item.id === detailRun.id)
          ? this.state.runs.map((item) =>
              item.id === detailRun.id && syncedRun.version >= item.version
                ? { ...item, ...syncedRun }
                : item,
            )
          : this.state.runs
        this.set({
          runs,
          detail: nextDetail,
          tasks,
          dispatches,
          gates,
          workers,
          messages,
          messagesNextCursor: nextCursor,
          messagesError,
          detailError: options.quiet ? this.state.detailError : null,
          lastSyncedAt: new Date().toISOString(),
          detailRefreshing: false,
        })
      } catch (error) {
        if (!options.quiet && this.state.activeRunId === runId) {
          this.set({ detailError: studioErrorText(error) })
        }
      } finally {
        if (
          this.resyncRequestEpoch === requestEpoch &&
          this.resyncingRunId === runId
        ) {
          this.resyncingPromise = null
          this.resyncingRunId = null
          if (this.state.detailRefreshing) this.set({ detailRefreshing: false })
        }
      }
    })()
    this.resyncingPromise = task
    await task
  }

  /* ------------------------------- Mutations ------------------------------- */

  private replaceRunInState(run: CollabRun): void {
    const currentRun =
      this.state.detail?.run.id === run.id
        ? this.state.detail.run
        : this.state.runs.find((item) => item.id === run.id)
    if (currentRun && currentRun.version > run.version) return
    const next: Partial<CollabStoreState> = {
      runs: this.state.runs.some((item) => item.id === run.id)
        ? this.state.runs.map((item) => (item.id === run.id ? { ...item, ...run } : item))
        : [run, ...this.state.runs],
    }
    if (this.state.detail && this.state.detail.run.id === run.id) {
      next.detail = { ...this.state.detail, run }
    }
    this.set(next)
  }

  async saveRun(
    runId: string,
    patch: UpdateCollabRunPatch,
    options: { resync?: boolean } = {},
  ): Promise<CollabRun> {
    const run = await updateCollabRun(runId, patch)
    this.replaceRunInState(run)
    if (options.resync !== false && this.state.activeRunId === runId) {
      void this.resyncRun(runId, { quiet: true })
    }
    return run
  }

  async pauseRun(runId: string): Promise<CollabRun> {
    return this.saveRun(runId, { state: 'paused' })
  }

  async resumeRun(runId: string): Promise<CollabRun> {
    return this.saveRun(runId, { state: 'active' })
  }

  async closeRun(runId: string, state: 'completed' | 'canceled' = 'completed'): Promise<CollabRun> {
    return this.saveRun(runId, { state })
  }

  async resetRun(runId: string): Promise<{
    run: CollabRun | null
    canceledTasks: number
    canceledDispatches: number
  }> {
    const result = await resetCollabRun(runId)
    const now = new Date().toISOString()
    const currentDetail =
      this.state.detail && this.state.detail.run.id === runId ? this.state.detail : null
    const currentRun =
      currentDetail?.run ?? this.state.runs.find((item) => item.id === runId) ?? null
    const tasks = (currentDetail?.tasks ?? this.state.tasks).map((task) =>
      task.state === 'done' || task.state === 'canceled'
        ? task
        : {
            ...task,
            state: 'canceled',
            version: task.version + 1,
            updatedAt: now,
            completedAt: null,
          },
    )
    const dispatches = (
      currentDetail?.dispatches ?? this.state.dispatches
    ).map((dispatch) =>
      dispatch.state === 'queued' ||
      dispatch.state === 'starting' ||
      dispatch.state === 'running'
        ? {
            ...dispatch,
            state: 'canceled',
            fenceEpoch: dispatch.fenceEpoch + 1,
            settledAt: now,
            error: dispatch.error ?? 'run_reset',
          }
        : dispatch,
    )
    const participants = (currentDetail?.participants ?? []).map((participant) =>
      participant.active || !participant.leftAt
        ? { ...participant, active: false, leftAt: participant.leftAt ?? now }
        : participant,
    )
    const taskSummary = taskStateCounts(tasks)
    const returnedRun =
      result.run && (!currentRun || result.run.version >= currentRun.version)
        ? result.run
        : currentRun
          ? {
              ...currentRun,
              version: currentRun.version + 1,
              updatedAt: now,
            }
          : null
    const updatedRun = returnedRun
      ? {
          ...returnedRun,
          taskStats:
            Object.keys(returnedRun.taskStats).length > 0
              ? returnedRun.taskStats
              : taskSummary,
        }
      : null

    if (updatedRun) {
      const runs = this.state.runs.some((item) => item.id === updatedRun.id)
        ? this.state.runs.map((item) =>
            item.id === updatedRun.id && updatedRun.version >= item.version
              ? { ...item, ...updatedRun }
              : item,
          )
        : [updatedRun, ...this.state.runs]
      const nextDetail =
        currentDetail && updatedRun.version >= currentDetail.run.version
          ? {
              ...currentDetail,
              run: updatedRun,
              tasks,
              taskSummary,
              dispatches,
              participants,
              openGates: currentDetail.gates.filter((gate) => gate.state === 'open'),
            }
          : currentDetail
      this.set({
        runs,
        runsSyncedAt: now,
        detail: nextDetail,
        tasks: nextDetail ? tasks : this.state.tasks,
        dispatches: nextDetail ? dispatches : this.state.dispatches,
        detailError: null,
        detailRefreshing: this.state.activeRunId === runId,
        lastSyncedAt: this.state.activeRunId === runId ? now : this.state.lastSyncedAt,
      })
    }
    if (this.state.activeRunId === runId) {
      void this.resyncRun(runId, { quiet: true, activity: true, force: true })
    }
    return result
  }

  async addParticipant(
    runId: string,
    sessionId: string,
    role: 'coordinator' | 'worker' | 'observer',
  ): Promise<void> {
    await addCollabParticipant(runId, { sessionId, role })
    await this.resyncRun(runId)
  }

  async removeParticipant(runId: string, sessionId: string): Promise<void> {
    await removeCollabParticipant(runId, sessionId)
    if (this.state.detail) {
      const participants = this.state.detail.participants.map((participant) =>
        participant.sessionId === sessionId
          ? { ...participant, leftAt: new Date().toISOString(), active: false }
          : participant,
      )
      this.set({ detail: { ...this.state.detail, participants } })
    }
    await this.resyncRun(runId, { quiet: true })
  }

  async createTask(runId: string, input: CollabTaskInput): Promise<CollabTask> {
    const task = await createCollabTask(runId, input)
    this.set({
      tasks: mergeById(this.state.tasks, [task]),
      detail: this.state.detail
        ? {
            ...this.state.detail,
            tasks: mergeById(this.state.detail.tasks, [task]),
          }
        : this.state.detail,
    })
    if (this.state.activeRunId === runId) void this.resyncRun(runId, { quiet: true })
    return task
  }

  async updateTask(taskId: string, patch: CollabTaskPatch): Promise<CollabTask> {
    const task = await updateCollabTask(taskId, patch)
    this.patchTaskInState(task)
    const runId = task.runId || this.state.activeRunId
    if (runId && this.state.activeRunId === runId) {
      void this.resyncRun(runId, { quiet: true })
    }
    return task
  }

  patchTaskInState(task: CollabTask): void {
    const replace = (list: CollabTask[]): CollabTask[] =>
      list.map((item) => (item.id === task.id ? { ...item, ...task } : item))
    this.set({
      tasks: replace(this.state.tasks),
      ...(this.state.detail
        ? { detail: { ...this.state.detail, tasks: replace(this.state.detail.tasks) } }
        : {}),
    })
  }

  async deleteTask(taskId: string, options: { force?: boolean; expectedVersion?: number } = {}): Promise<void> {
    const task = this.state.tasks.find((item) => item.id === taskId)
    await deleteCollabTask(taskId, options)
    const nextTasks = this.state.tasks.filter((item) => item.id !== taskId)
    this.set({
      tasks: nextTasks,
      ...(this.state.detail
        ? {
            detail: {
              ...this.state.detail,
              tasks: this.state.detail.tasks.filter((item) => item.id !== taskId),
            },
          }
        : {}),
    })
    if (task?.runId && this.state.activeRunId === task.runId) {
      void this.resyncRun(task.runId, { quiet: true })
    }
  }

  async sendMessage(runId: string, input: SendCollabMessageInput): Promise<CollabSendResult> {
    const result = await sendCollabMessage(runId, input)
    if (this.state.activeRunId === runId) {
      this.set({
        messages: mergeMessages(this.state.messages, [result.message]),
        messagesError: null,
      })
      void this.resyncRun(runId, { quiet: true })
    }
    return result
  }

  async createDispatch(
    runId: string,
    input: CreateCollabDispatchInput,
  ): Promise<{ dispatch: CollabDispatch; sessionId: string | null }> {
    const result = await createCollabDispatch(runId, input)
    if (this.state.activeRunId === runId) {
      this.set({
        dispatches: mergeById(this.state.dispatches, [result.dispatch]),
        ...(this.state.detail
          ? {
              detail: {
                ...this.state.detail,
                dispatches: mergeById(this.state.detail.dispatches, [result.dispatch]),
              },
            }
          : {}),
      })
      void this.resyncRun(runId, { quiet: true })
    }
    return { dispatch: result.dispatch, sessionId: result.session?.id ?? null }
  }

  async dispatchAction(
    dispatchId: string,
    action: CollabDispatchAction,
    fenceEpoch?: number,
  ): Promise<void> {
    const result = await collabDispatchAction(dispatchId, { action, fenceEpoch })
    if (result.dispatch) {
      const replace = (list: CollabDispatch[]): CollabDispatch[] =>
        list.map((item) => (item.id === dispatchId ? { ...item, ...result.dispatch } : item))
      this.set({
        dispatches: replace(this.state.dispatches),
        ...(this.state.detail
          ? {
              detail: { ...this.state.detail, dispatches: replace(this.state.detail.dispatches) },
            }
          : {}),
      })
    }
    const runId = this.state.activeRunId
    if (runId) await this.resyncRun(runId, { quiet: true })
  }

  async readWorker(
    sessionId: string,
    options: { after?: number; limit?: number } = {},
  ): Promise<CollabWorkerReadResult> {
    return readCollabWorker(sessionId, options)
  }

  async createGate(runId: string, input: CollabGateInput): Promise<CollabGate> {
    const gate = await createCollabGate(runId, input)
    this.mergeGateInState(gate)
    if (this.state.activeRunId === runId) void this.resyncRun(runId, { quiet: true })
    return gate
  }

  async resolveGate(
    gateId: string,
    input: { resolution: string; note?: string; expectedVersion?: number },
  ): Promise<CollabGate> {
    const gate = await resolveCollabGate(gateId, input)
    this.mergeGateInState(gate)
    const runId = this.state.activeRunId
    if (runId) void this.resyncRun(runId, { quiet: true })
    return gate
  }

  private mergeGateInState(gate: CollabGate): void {
    const merge = (list: CollabGate[]): CollabGate[] => {
      const exists = list.some((item) => item.id === gate.id)
      return exists ? list.map((item) => (item.id === gate.id ? { ...item, ...gate } : item)) : [...list, gate]
    }
    const gates = merge(this.state.gates)
    this.set({
      gates,
      ...(this.state.detail
        ? {
            detail: {
              ...this.state.detail,
              gates: merge(this.state.detail.gates),
              openGates: gates.filter((item) => item.state === 'open'),
            },
          }
        : {}),
    })
  }

  /* -------------------------------- Derived -------------------------------- */

  activeDispatchCount(): number {
    return activeDispatches(this.state.dispatches).length
  }

  getParticipant(sessionId: string | null | undefined): CollabParticipant | null {
    if (!sessionId) return null
    return (
      this.state.detail?.participants.find((item) => item.sessionId === sessionId) ?? null
    )
  }

  static normalizeMessage(raw: unknown): CollabMessage {
    return normalizeCollabMessage(raw)
  }

  static normalizeTask(raw: unknown): CollabTask {
    return normalizeCollabTask(raw)
  }

  static normalizeDispatch(raw: unknown): CollabDispatch {
    return normalizeCollabDispatch(raw)
  }

  static normalizeGate(raw: unknown): CollabGate {
    return normalizeCollabGate(raw)
  }

  static normalizeWorker(raw: unknown): CollabWorker {
    return normalizeCollabWorker(raw)
  }

  static messageIdOf(raw: unknown): string | null {
    return nullableStr(asRecord(raw).id)
  }

  static seqOf(raw: unknown): number {
    return numOrNull(asRecord(raw).seq) ?? 0
  }
}

export const collabStore = new CollabStore()

export function useCollabStore<T>(selector: (state: CollabStoreState) => T): T {
  return useSyncExternalStore(
    collabStore.subscribe,
    () => selector(collabStore.getState()),
    () => selector(collabStore.getState()),
  )
}
