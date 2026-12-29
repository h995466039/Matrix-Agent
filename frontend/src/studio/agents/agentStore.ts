/* External store for Agent catalog, sessions and the active session timeline.
 * Consumed through `useAgentStore(selector)` (useSyncExternalStore). */

import { useSyncExternalStore } from 'react'
import { asRecord, nullableStr, numOrNull, str } from '../apiCore'
import type { StudioEventFrame } from '../events'
import {
  agentSessionAction,
  closeAgentSession,
  createAgentSession,
  getAgentSession,
  getAgentSessionEvents,
  listAgentProfiles,
  listAgentRuntimes,
  listAgentSessions,
  probeAgentRuntimes,
  sendAgentMessage,
  type AgentSessionActionInput,
  type AgentSendResult,
  type AgentTiming,
  type CreateAgentSessionInput,
} from './agentApi'
import {
  buildAgentSessionsQuery,
  DEFAULT_AGENT_SESSION_FILTERS,
  mergeMessageLists,
  messagesFromEvents,
  reconcileAgentMessageState,
  normalizeAgentRuntimeList,
  normalizeAgentSession,
  type AgentEvent,
  type AgentMessage,
  type AgentProfile,
  type AgentRuntime,
  type AgentSession,
  type AgentSessionFilters,
} from './agentModel'
import { newStudioClientId } from '../apiCore'
import { studioErrorText } from '../apiCore'

export interface AgentStoreState {
  runtimes: AgentRuntime[]
  runtimesLoading: boolean
  runtimesLoaded: boolean
  runtimesError: string | null
  runtimesRefreshedAt: string | null
  profiles: AgentProfile[]
  profilesLoading: boolean
  sessions: AgentSession[]
  sessionsNextCursor: string | null
  sessionsLoading: boolean
  sessionsLoaded: boolean
  sessionsError: string | null
  sessionsRefreshedAt: string | null
  sessionsLoadingMore: boolean
  sessionsLoadMoreError: string | null
  sessionFilters: AgentSessionFilters
  activeSessionId: string | null
  activeSession: AgentSession | null
  activeLoading: boolean
  activeError: string | null
  events: AgentEvent[]
  eventsNextAfter: number
  eventsHasMore: boolean
  messages: AgentMessage[]
  sending: boolean
  actionBusy: string | null
}

const initialState: AgentStoreState = {
  runtimes: [],
  runtimesLoading: false,
  runtimesLoaded: false,
  runtimesError: null,
  runtimesRefreshedAt: null,
  profiles: [],
  profilesLoading: false,
  sessions: [],
  sessionsNextCursor: null,
  sessionsLoading: false,
  sessionsLoaded: false,
  sessionsError: null,
  sessionsRefreshedAt: null,
  sessionsLoadingMore: false,
  sessionsLoadMoreError: null,
  sessionFilters: { ...DEFAULT_AGENT_SESSION_FILTERS },
  activeSessionId: null,
  activeSession: null,
  activeLoading: false,
  activeError: null,
  events: [],
  eventsNextAfter: 0,
  eventsHasMore: false,
  messages: [],
  sending: false,
  actionBusy: null,
}

type Listener = () => void

function mergeSessionLists(first: AgentSession[], second: AgentSession[]): AgentSession[] {
  const seen = new Set<string>()
  const merged: AgentSession[] = []
  for (const session of [...first, ...second]) {
    if (seen.has(session.id)) continue
    seen.add(session.id)
    merged.push(session)
  }
  return merged
}

export class AgentStore {
  private state: AgentStoreState = { ...initialState }
  private listeners = new Set<Listener>()
  private refreshTimer: ReturnType<typeof setTimeout> | null = null
  private refreshingSessionId: string | null = null
  private eventsEpoch = 0
  private pendingSendCounts = new Map<string, number>()
  private lateMessagesBySession = new Map<string, AgentMessage[]>()
  private sessionsEpoch = 0
  private sessionsListQueryKey = ''

  getState = (): AgentStoreState => this.state

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private set(patch: Partial<AgentStoreState>): void {
    this.state = { ...this.state, ...patch }
    for (const listener of this.listeners) listener()
  }

  private isSendingFor(sessionId: string | null | undefined): boolean {
    return Boolean(sessionId && (this.pendingSendCounts.get(sessionId) ?? 0) > 0)
  }

  private rememberLateMessage(sessionId: string, message: AgentMessage): void {
    const existing = this.lateMessagesBySession.get(sessionId) ?? []
    this.lateMessagesBySession.set(sessionId, mergeMessageLists(existing, [message]))
  }

  /* ------------------------------- Catalog -------------------------------- */

  async loadRuntimes(
    options: { refresh?: boolean; includeDisabled?: boolean; quiet?: boolean } = {},
  ): Promise<AgentRuntime[]> {
    if (!options.quiet) this.set({ runtimesLoading: true, runtimesError: null })
    try {
      const result = await listAgentRuntimes({
        refresh: options.refresh,
        includeDisabled: options.includeDisabled,
      })
      this.set({
        runtimes: result.items,
        runtimesRefreshedAt: result.refreshedAt,
        runtimesLoaded: true,
        runtimesLoading: false,
        runtimesError: null,
      })
      return result.items
    } catch (error) {
      this.set({
        runtimesLoading: false,
        runtimesError: studioErrorText(error),
      })
      throw error
    }
  }

  async probeRuntimes(agentId?: string): Promise<AgentRuntime[]> {
    this.set({ runtimesLoading: true, runtimesError: null })
    try {
      const result = await probeAgentRuntimes(agentId)
      this.set({
        runtimes: result.items,
        runtimesRefreshedAt: result.refreshedAt,
        runtimesLoaded: true,
        runtimesLoading: false,
        runtimesError: null,
      })
      return result.items
    } catch (error) {
      this.set({ runtimesLoading: false, runtimesError: studioErrorText(error) })
      throw error
    }
  }

  async loadProfiles(agentId?: string): Promise<AgentProfile[]> {
    this.set({ profilesLoading: true })
    try {
      const profiles = await listAgentProfiles(agentId)
      this.set({ profiles, profilesLoading: false })
      return profiles
    } catch {
      this.set({ profilesLoading: false })
      return this.state.profiles
    }
  }

  /** Replace cached profiles (used by the profile manager after list/mutations). */
  setProfiles(profiles: AgentProfile[]): void {
    this.set({ profiles })
  }

  /* ------------------------------- Sessions ------------------------------- */

  async loadSessions(
    filters?: Partial<AgentSessionFilters>,
    options: { quiet?: boolean; preservePages?: boolean } = {},
  ): Promise<AgentSession[]> {
    if (options.quiet && (this.state.sessionsLoading || this.state.sessionsLoadingMore)) {
      return this.state.sessions
    }
    const merged: AgentSessionFilters = {
      ...this.state.sessionFilters,
      ...filters,
    }
    const queryKey = buildAgentSessionsQuery(merged, 0)
    const listMatchesQuery = this.sessionsListQueryKey === queryKey
    const preservePages = Boolean(
      (options.preservePages ?? options.quiet) &&
        listMatchesQuery &&
        this.state.sessionsLoaded &&
        this.state.sessions.length > 0,
    )
    const epoch = ++this.sessionsEpoch
    if (options.quiet) {
      this.set({
        sessionFilters: merged,
        ...(listMatchesQuery
          ? {}
          : {
              sessionsNextCursor: null,
              sessionsLoadingMore: false,
              sessionsLoadMoreError: null,
            }),
      })
    } else {
      this.set({
        sessionFilters: merged,
        sessionsLoading: true,
        sessionsError: null,
        sessionsLoadingMore: false,
        sessionsLoadMoreError: null,
        ...(listMatchesQuery ? {} : { sessionsNextCursor: null }),
      })
    }
    try {
      const result = await listAgentSessions(merged, 80)
      if (epoch !== this.sessionsEpoch) return this.state.sessions
      const sessions = preservePages
        ? mergeSessionLists(result.items, this.state.sessions)
        : result.items
      this.sessionsListQueryKey = queryKey
      this.set({
        sessions,
        sessionsNextCursor: preservePages ? this.state.sessionsNextCursor : result.nextCursor,
        sessionsLoading: false,
        sessionsLoaded: true,
        sessionsError: null,
        sessionsRefreshedAt: new Date().toISOString(),
        sessionsLoadingMore: false,
        sessionsLoadMoreError: null,
      })
      return result.items
    } catch (error) {
      if (epoch !== this.sessionsEpoch) return this.state.sessions
      this.set({
        sessionsLoading: false,
        sessionsError: studioErrorText(error),
      })
      return this.state.sessions
    }
  }

  async loadMoreSessions(): Promise<AgentSession[]> {
    const cursor = this.state.sessionsNextCursor
    if (!cursor || this.state.sessionsLoading || this.state.sessionsLoadingMore) return []
    const filters = { ...this.state.sessionFilters }
    if (this.sessionsListQueryKey !== buildAgentSessionsQuery(filters, 0)) return []
    const epoch = ++this.sessionsEpoch
    this.set({ sessionsLoadingMore: true, sessionsLoadMoreError: null })
    try {
      const result = await listAgentSessions(filters, 80, cursor)
      if (epoch !== this.sessionsEpoch) return []
      const existingIds = new Set(this.state.sessions.map((session) => session.id))
      const appended = result.items.filter((session) => !existingIds.has(session.id))
      this.set({
        sessions: [...this.state.sessions, ...appended],
        sessionsNextCursor: result.nextCursor === cursor ? null : result.nextCursor,
        sessionsLoadingMore: false,
        sessionsLoaded: true,
        sessionsRefreshedAt: new Date().toISOString(),
        sessionsLoadMoreError: null,
      })
      return appended
    } catch (error) {
      if (epoch !== this.sessionsEpoch) return []
      this.set({
        sessionsLoadingMore: false,
        sessionsLoadMoreError: studioErrorText(error),
      })
      return []
    }
  }

  async setSessionFilters(patch: Partial<AgentSessionFilters>): Promise<AgentSession[]> {
    return this.loadSessions(patch)
  }

  async launch(input: CreateAgentSessionInput): Promise<AgentSession> {
    const result = await createAgentSession(input)
    const session = result.session
    const existing = this.state.sessions.filter((item) => item.id !== session.id)
    this.set({
      sessions: [session, ...existing],
      sessionsLoaded: true,
      sessionsRefreshedAt: new Date().toISOString(),
      sessionsLoadMoreError: null,
      activeSessionId: session.id,
      activeSession: session,
      activeLoading: false,
      activeError: null,
      events: [],
      eventsNextAfter: 0,
      eventsHasMore: false,
      messages: [],
      sending: this.isSendingFor(session.id),
    })
    return session
  }

  /* ----------------------------- Active session ---------------------------- */

  resetActive(): void {
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer)
      this.refreshTimer = null
    }
    this.eventsEpoch += 1
    this.set({
      activeSessionId: null,
      activeSession: null,
      activeLoading: false,
      activeError: null,
      events: [],
      eventsNextAfter: 0,
      eventsHasMore: false,
      messages: [],
      sending: false,
      actionBusy: null,
    })
  }

  async openSession(sessionId: string): Promise<void> {
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer)
      this.refreshTimer = null
    }
    this.eventsEpoch += 1
    this.refreshingSessionId = null
    const cached = this.state.sessions.find((item) => item.id === sessionId) ?? null
    const lateMessages = this.lateMessagesBySession.get(sessionId) ?? []
    this.set({
      activeSessionId: sessionId,
      activeSession: cached,
      activeLoading: true,
      activeError: null,
      events: [],
      eventsNextAfter: 0,
      eventsHasMore: false,
      messages: lateMessages,
      sending: this.isSendingFor(sessionId),
      actionBusy: null,
    })
    await this.loadActive(sessionId)
  }

  private async fetchEvents(id: string, after: number, maxPages = 8): Promise<{
    events: AgentEvent[]
    nextAfter: number
    hasMore: boolean
  }> {
    const collected: AgentEvent[] = []
    let cursor = after
    let hasMore = false
    for (let page = 0; page < maxPages; page += 1) {
      const response = await getAgentSessionEvents(id, { after: cursor, limit: 200 })
      if (response.items.length > 0) {
        collected.push(...response.items)
        cursor = Math.max(cursor, response.nextAfter, ...response.items.map((item) => item.seq))
      } else if (response.nextAfter > cursor) {
        cursor = response.nextAfter
      }
      hasMore = response.hasMore
      if (!hasMore || response.items.length === 0) break
    }
    return { events: collected, nextAfter: cursor, hasMore }
  }

  private async loadActive(sessionId: string): Promise<void> {
    const epoch = ++this.eventsEpoch
    try {
      const [session, eventsResult] = await Promise.all([
        getAgentSession(sessionId),
        this.fetchEvents(sessionId, 0),
      ])
      if (this.state.activeSessionId !== sessionId || epoch !== this.eventsEpoch) return
      const derived = messagesFromEvents(eventsResult.events, sessionId)
      const lateMessages = this.lateMessagesBySession.get(sessionId) ?? []
      this.set({
        activeSession: session,
        activeLoading: false,
        activeError: null,
        events: eventsResult.events,
        eventsNextAfter: eventsResult.nextAfter,
        eventsHasMore: eventsResult.hasMore,
        messages: mergeMessageLists(mergeMessageLists(lateMessages, this.state.messages), derived),
        sessions: this.replaceSessionInList(session),
      })
    } catch (error) {
      if (this.state.activeSessionId !== sessionId || epoch !== this.eventsEpoch) return
      this.set({
        activeLoading: false,
        activeError: studioErrorText(error),
      })
    }
  }

  private replaceSessionInList(session: AgentSession): AgentSession[] {
    const list = this.state.sessions
    const index = list.findIndex((item) => item.id === session.id)
    if (index < 0) return [session, ...list]
    const next = [...list]
    next[index] = { ...list[index], ...session }
    return next
  }

  /** Refresh session metadata + incrementally pull events after the cursor. */
  async refreshActive(
    sessionId?: string | null,
    options: { includeSession?: boolean; quiet?: boolean } = {},
  ): Promise<void> {
    const id = sessionId ?? this.state.activeSessionId
    if (!id || this.state.activeSessionId !== id) return
    if (this.refreshingSessionId === id) return
    this.refreshingSessionId = id
    const epoch = this.eventsEpoch
    const cursor = this.state.eventsNextAfter
    try {
      const includeSession = options.includeSession !== false
      const [session, result] = await Promise.all([
        includeSession ? getAgentSession(id) : Promise.resolve(null),
        this.fetchEvents(id, cursor, 4),
      ])
      if (this.state.activeSessionId !== id || epoch !== this.eventsEpoch) return
      const existingSeqs = new Set(this.state.events.map((event) => event.seq))
      const fresh = result.events.filter((event) => !existingSeqs.has(event.seq))
      const events =
        cursor === 0 && this.state.events.length === 0
          ? result.events
          : [...this.state.events, ...fresh].toSorted((a, b) => a.seq - b.seq)
      const derived = messagesFromEvents(result.events, id)
      const next: Partial<AgentStoreState> = {
        events,
        eventsNextAfter: Math.max(this.state.eventsNextAfter, result.nextAfter),
        eventsHasMore: result.hasMore,
        messages: mergeMessageLists(this.state.messages, derived),
      }
      if (session) {
        next.activeSession = session
        next.sessions = this.replaceSessionInList(session)
        if (this.state.activeError && !options.quiet) next.activeError = null
      }
      this.set(next)
    } catch (error) {
      if (this.state.activeSessionId !== id || epoch !== this.eventsEpoch) return
      if (!options.quiet) this.set({ activeError: studioErrorText(error) })
    } finally {
      if (this.refreshingSessionId === id) this.refreshingSessionId = null
    }
  }

  private scheduleActiveRefresh(sessionId: string, delay = 200): void {
    if (this.refreshTimer) clearTimeout(this.refreshTimer)
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null
      if (this.state.activeSessionId === sessionId) {
        void this.refreshActive(sessionId, { quiet: true })
      }
    }, delay)
  }

  /** Apply a Studio SSE event (`studio.agent.*`) to cached state. */
  handleStreamEvent(frame: StudioEventFrame): void {
    if (!frame.type.startsWith('studio.agent.')) return
    const payload = frame.payload
    const id = str(payload.sessionId ?? payload.id ?? frame.sessionId, '')
    if (!id) return
    const rawState = nullableStr(payload.state)
    const next: Partial<AgentStoreState> = {}
    if (frame.type === 'studio.agent.message') {
      // Message events carry the *message* state (queued/delivered/failed),
      // never the session state. Patch only the matching message row.
      const messageId = nullableStr(payload.messageId ?? payload.message_id)
      const clientRequestId = nullableStr(
        payload.clientRequestId ??
          payload.client_request_id ??
          payload.clientId ??
          payload.client_id,
      )
      const matchesMessage = (message: AgentMessage) =>
        Boolean(
          (messageId && message.id === messageId) ||
            (clientRequestId && message.clientRequestId === clientRequestId),
        )
      if (
        (messageId || clientRequestId) &&
        rawState &&
        this.state.messages.some(matchesMessage)
      ) {
        next.messages = this.state.messages.map((message) =>
          matchesMessage(message)
            ? { ...message, state: reconcileAgentMessageState(message.state, rawState) }
            : message,
        )
      }
      if (Object.keys(next).length > 0) this.set(next)
      if (this.state.activeSessionId === id) this.scheduleActiveRefresh(id, 120)
      return
    }
    const state =
      rawState &&
      ['starting', 'running', 'idle', 'stopping', 'stopped', 'exited', 'failed', 'unknown'].includes(
        rawState,
      )
        ? rawState
        : null
    const title = nullableStr(payload.title)
    const model = nullableStr(payload.model)
    const updatedAt = nullableStr(payload.updatedAt ?? payload.updated_at) ?? frame.createdAt
    const patchSession = (session: AgentSession): AgentSession => ({
      ...session,
      ...(state ? { state } : {}),
      ...(title ? { title } : {}),
      ...(model ? { model } : {}),
      ...(payload.unread === true ? { unread: true } : {}),
      ...(payload.unread === false ? { unread: false } : {}),
      ...(updatedAt ? { updatedAt } : {}),
      ...(payload.worktreePath || payload.worktree_path
        ? { worktreePath: str(payload.worktreePath ?? payload.worktree_path) }
        : {}),
    })
    if (this.state.sessions.some((item) => item.id === id)) {
      next.sessions = this.state.sessions.map((item) =>
        item.id === id ? patchSession(item) : item,
      )
    }
    if (this.state.activeSessionId === id && this.state.activeSession) {
      next.activeSession = patchSession(this.state.activeSession)
    }
    if (Object.keys(next).length > 0) this.set(next)
    if (this.state.activeSessionId === id) {
      this.scheduleActiveRefresh(id, 220)
    }
  }

  /** For an already-known run-bound session (e.g. Collab worker) quick lookup. */
  async fetchSessionSummary(sessionId: string): Promise<AgentSession | null> {
    try {
      return await getAgentSession(sessionId)
    } catch {
      return null
    }
  }

  /* ------------------------------- Mutations ------------------------------- */

  async sendMessage(
    sessionId: string,
    body: string,
    timing: AgentTiming = 'auto',
  ): Promise<AgentSendResult> {
    const clientId = newStudioClientId('agent-msg')
    this.pendingSendCounts.set(sessionId, (this.pendingSendCounts.get(sessionId) ?? 0) + 1)
    if (this.state.activeSessionId === sessionId) this.set({ sending: true })
    try {
      const result = await sendAgentMessage(sessionId, {
        clientId,
        body,
        timing,
      })
      const stillActive = this.state.activeSessionId === sessionId
      const next: Partial<AgentStoreState> = {}
      if (stillActive) {
        next.messages = mergeMessageLists(this.state.messages, [result.message])
      } else {
        this.rememberLateMessage(sessionId, result.message)
      }
      const knownSession =
        this.state.activeSession?.id === sessionId
          ? this.state.activeSession
          : this.state.sessions.find((item) => item.id === sessionId) ?? null
      if (result.sessionState && knownSession) {
        const updated = { ...knownSession, state: result.sessionState }
        next.sessions = this.replaceSessionInList(updated)
        if (stillActive) next.activeSession = updated
      }
      if (Object.keys(next).length > 0) this.set(next)
      if (stillActive) {
        this.scheduleActiveRefresh(sessionId, 80)
      }
      return result
    } finally {
      const remaining = (this.pendingSendCounts.get(sessionId) ?? 1) - 1
      if (remaining > 0) this.pendingSendCounts.set(sessionId, remaining)
      else this.pendingSendCounts.delete(sessionId)
      this.set({ sending: this.isSendingFor(this.state.activeSessionId) })
    }
  }

  async performAction(
    sessionId: string,
    input: AgentSessionActionInput,
  ): Promise<AgentSession | null> {
    this.set({ actionBusy: input.action })
    try {
      const result = await agentSessionAction(sessionId, input)
      if (result.session) {
        const updated = result.session
        const next: Partial<AgentStoreState> = {
          sessions: this.replaceSessionInList(updated),
        }
        if (this.state.activeSessionId === sessionId) next.activeSession = updated
        this.set(next)
      }
      if (this.state.activeSessionId === sessionId && input.action === 'restart') {
        this.eventsEpoch += 1
        this.set({ events: [], eventsNextAfter: 0, eventsHasMore: false, messages: [] })
        void this.refreshActive(sessionId)
      } else if (this.state.activeSessionId === sessionId) {
        this.scheduleActiveRefresh(sessionId, 120)
      }
      return result.session
    } finally {
      this.set({ actionBusy: null })
    }
  }

  async interrupt(sessionId: string): Promise<AgentSession | null> {
    return this.performAction(sessionId, { action: 'interrupt' })
  }

  async stop(sessionId: string): Promise<AgentSession | null> {
    return this.performAction(sessionId, { action: 'stop' })
  }

  async restart(sessionId: string): Promise<AgentSession | null> {
    return this.performAction(sessionId, { action: 'restart' })
  }

  async closeSession(sessionId: string): Promise<AgentSession | null> {
    this.set({ actionBusy: 'close' })
    try {
      const result = await closeAgentSession(sessionId)
      let updated = result.session
      if (!updated && this.state.activeSession?.id === sessionId) {
        updated = { ...this.state.activeSession, state: 'stopped' }
      }
      if (updated) {
        const next: Partial<AgentStoreState> = {
          sessions: this.replaceSessionInList(updated),
        }
        if (this.state.activeSessionId === sessionId) next.activeSession = updated
        this.set(next)
      }
      return updated
    } finally {
      this.set({ actionBusy: null })
    }
  }

  /** Used by Collab/Workspace views after external session changes. */
  patchSession(sessionId: string, patch: Partial<AgentSession>): void {
    const current = this.state.sessions.find((item) => item.id === sessionId)
    if (current) {
      this.set({
        sessions: this.state.sessions.map((item) =>
          item.id === sessionId ? { ...item, ...patch } : item,
        ),
      })
    }
    if (this.state.activeSession?.id === sessionId) {
      this.set({ activeSession: { ...this.state.activeSession, ...patch } })
    }
  }

  static normalizeRuntimePayload(raw: unknown): AgentRuntime[] {
    return normalizeAgentRuntimeList(raw).items
  }

  static normalizeSessionPayload(raw: unknown): AgentSession {
    return normalizeAgentSession(raw)
  }

  static sessionStateOf(raw: unknown): string {
    return str(asRecord(raw).state, 'unknown')
  }

  static eventAfterOf(raw: unknown): number {
    return numOrNull(asRecord(raw).nextAfter) ?? 0
  }
}

export const agentStore = new AgentStore()

export function useAgentStore<T>(selector: (state: AgentStoreState) => T): T {
  return useSyncExternalStore(
    agentStore.subscribe,
    () => selector(agentStore.getState()),
    () => selector(agentStore.getState()),
  )
}
