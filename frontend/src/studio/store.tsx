import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import type { ConversationProjection, StudioInput, StudioSelectedTarget, StudioTarget } from '../types'
import {
  ApiClientError,
  attachStudioProjects,
  createStudioConversation,
  getBootstrap,
  getConversationProjection,
  getStudioCapabilities,
  listConversations,
  listStudioTargets,
  newClientKey,
  regenerateStudioGeneration,
  stopStudioGeneration,
  submitStudioInput,
  subscribeToEvents,
} from '../api'
import {
  errorText,
  findTarget,
  formatShortTime,
  isDraftKey,
  isTargetTaskCapable,
  makeDefaultDraft,
  pickDefaultTarget,
  targetKeyOf,
  type BenchTab,
  type DraftState,
  type StudioActions,
  type StudioConversationView,
  type StudioFontScale,
  type StudioLens,
  type StudioPage,
  type StudioState,
  type StudioTheme,
  type StudioToast,
} from './types'

const PREFS_KEY = 'relay.studio.ui.prefs.v2'
const DRAFTS_KEY = 'relay.studio.ui.drafts.v2'

interface StoredPrefs {
  theme?: StudioTheme
  fontScale?: StudioFontScale
  navOpen?: boolean
  benchOpen?: boolean
  benchTab?: BenchTab
  navWidth?: number
  benchWidth?: number
}

function readPrefs(): StoredPrefs {
  try {
    const raw = window.localStorage.getItem(PREFS_KEY)
    return raw ? (JSON.parse(raw) as StoredPrefs) : {}
  } catch {
    return {}
  }
}

function readStoredDrafts(): Record<string, DraftState> {
  try {
    const raw = window.localStorage.getItem(DRAFTS_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as Record<string, unknown>
    const result: Record<string, DraftState> = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (!value || typeof value !== 'object') continue
      const draft = makeDefaultDraft(value as Partial<DraftState>)
      result[key] = draft
    }
    return result
  } catch {
    return {}
  }
}

function writePrefs(state: StudioState): void {
  try {
    const prefs: StoredPrefs = {
      theme: state.theme,
      fontScale: state.fontScale,
      navOpen: state.navOpen,
      benchOpen: state.benchOpen,
      benchTab: state.benchTab,
      navWidth: state.navWidth,
      benchWidth: state.benchWidth,
    }
    window.localStorage.setItem(PREFS_KEY, JSON.stringify(prefs))
  } catch {
    // ignore storage failures
  }
}

function writeDrafts(drafts: Record<string, DraftState>): void {
  try {
    window.localStorage.setItem(DRAFTS_KEY, JSON.stringify(drafts))
  } catch {
    // ignore storage failures
  }
}

const initialPrefs = typeof window !== 'undefined' ? readPrefs() : {}
const initialTheme: StudioTheme =
  initialPrefs.theme ??
  (typeof window !== 'undefined' && window.localStorage.getItem('relay.theme') === 'light' ? 'light' : 'dark')

const initialDrafts = typeof window !== 'undefined' ? readStoredDrafts() : {}

const initialState: StudioState = {
  booted: false,
  booting: false,
  bootError: null,
  projects: [],
  agents: [],
  spaces: [],
  targets: [],
  capabilities: null,
  catalogRevision: 0,
  conversations: [],
  projections: {},
  projectionLoading: {},
  tabs: [],
  activeTab: null,
  drafts: initialDrafts,
  views: {},
  lens: 'star',
  page: 'conversation',
  navOpen: initialPrefs.navOpen ?? true,
  benchOpen: initialPrefs.benchOpen ?? true,
  benchTab: initialPrefs.benchTab ?? 'diff',
  navWidth: initialPrefs.navWidth ?? 248,
  benchWidth: initialPrefs.benchWidth ?? 420,
  theme: initialTheme,
  fontScale: initialPrefs.fontScale ?? 'standard',
  quickSwitchOpen: false,
  pendingOpen: false,
  settingsSection: 'look',
  activeProjectFilter: null,
  toast: null,
  sending: false,
  lastError: null,
  replayAt: null,
  online: true,
  newConversationView: 'chat',
}

type Listener = () => void

export class StudioStore {
  private state: StudioState = { ...initialState, drafts: { ...initialDrafts } }
  private listeners = new Set<Listener>()
  private bootPromise: Promise<void> | null = null
  private unsubscribeEvents: (() => void) | null = null
  private pollTimer: number | null = null
  private refreshTimers = new Map<string, number>()
  private hashBound = false
  private pendingRequests = new Map<string, { key: string; clientId: string }>()
  private toastSeq = 0

  getState = (): StudioState => this.state

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private set(patch: Partial<StudioState> | ((state: StudioState) => Partial<StudioState>)): void {
    const next = typeof patch === 'function' ? patch(this.state) : patch
    this.state = { ...this.state, ...next }
    for (const listener of this.listeners) listener()
  }

  private setDraft(key: string, draft: DraftState): void {
    const drafts = { ...this.state.drafts, [key]: draft }
    this.set({ drafts })
    writeDrafts(drafts)
  }

  private removeDraft(key: string): void {
    if (!(key in this.state.drafts)) return
    const drafts = { ...this.state.drafts }
    delete drafts[key]
    this.set({ drafts })
    writeDrafts(drafts)
  }

  private setHash(hash: string, replace = false): void {
    if (typeof window === 'undefined' || window.location.hash === hash) return
    try {
      if (replace) window.history.replaceState(null, '', hash)
      else window.history.pushState(null, '', hash)
    } catch {
      // ignore history failures
    }
  }

  private pushToast(title: string, detail?: string, tone: StudioToast['tone'] = 'info'): void {
    const toast: StudioToast = { id: ++this.toastSeq, title, detail, tone }
    this.set({ toast })
    window.setTimeout(() => {
      if (this.state.toast?.id === toast.id) this.set({ toast: null })
    }, tone === 'error' ? 6000 : 3600)
  }

  private scheduleRefresh(conversationId: string, delay = 120): void {
    if (!conversationId) return
    const existing = this.refreshTimers.get(conversationId)
    if (existing) window.clearTimeout(existing)
    const timer = window.setTimeout(() => {
      this.refreshTimers.delete(conversationId)
      void this.refreshProjection(conversationId)
    }, delay)
    this.refreshTimers.set(conversationId, timer)
  }

  private ensureEvents(): void {
    if (this.unsubscribeEvents) return
    this.unsubscribeEvents = subscribeToEvents({
      onOpen: () => this.set({ online: true }),
      onError: () => this.set({ online: false }),
      onEvent: (type, data) => {
        if (type === 'studio.catalog.updated') {
          void this.refreshTargets()
          return
        }
        if (type === 'conversation.updated') {
          void this.refreshConversations()
        }
        const payload = data && typeof data === 'object' ? (data as Record<string, unknown>) : {}
        const directId = typeof payload.conversationId === 'string' ? payload.conversationId : null
        const nested = payload.conversation && typeof payload.conversation === 'object'
          ? (payload.conversation as Record<string, unknown>).id
          : null
        const cid = directId ?? (typeof nested === 'string' ? nested : null)
        const active = this.activeConversationId()
        if (cid) {
          if (this.state.tabs.includes(cid)) this.scheduleRefresh(cid)
        } else if (active && (type === 'item.updated' || type === 'attempt.updated' || type === 'input.updated' || type === 'studio.run.updated')) {
          this.scheduleRefresh(active)
        }
      },
    })
  }

  private ensurePolling(): void {
    if (this.pollTimer != null) return
    this.pollTimer = window.setInterval(() => {
      const active = this.activeConversationId()
      if (!active) return
      const projection = this.state.projections[active]
      const gen = projection?.studio?.activeGeneration
      if (gen && (gen.state === 'queued' || gen.state === 'streaming' || gen.state === 'stopping')) {
        void this.refreshProjection(active)
      }
    }, 450)
  }

  activeConversationId(): string | null {
    const key = this.state.activeTab
    return key && !isDraftKey(key) ? key : null
  }

  private bindHash(): void {
    if (this.hashBound || typeof window === 'undefined') return
    this.hashBound = true
    const apply = () => this.applyHash()
    window.addEventListener('hashchange', apply)
    window.addEventListener('popstate', apply)
  }

  private applyHash(): void {
    const hash = window.location.hash
    if (!hash || hash === '#' || hash === '#/' || hash === '#/conversations') {
      if (this.state.page !== 'conversation') this.set({ page: 'conversation' })
      if (!this.state.activeTab) {
        const first = this.state.conversations[0]?.conversation.id
        if (first) void this.openConversation(first, true)
        else this.newDraft({}, true)
      }
      return
    }
    const conversationMatch = hash.match(/^#\/conversations\/([^/?]+)/)
    if (conversationMatch) {
      const id = decodeURIComponent(conversationMatch[1])
      if (!id) return
      if (this.state.activeTab !== id || this.state.page !== 'conversation') {
        void this.openConversation(id, true)
      }
      return
    }
    const path = hash.replace(/^#\/?/, '').split('?')[0]
    if (['spaces', 'orchestration', 'automations', 'library', 'settings'].includes(path)) {
      if (path === 'settings') {
        const section = hash.includes('section=') ? new URLSearchParams(hash.split('?')[1]).get('section') ?? 'look' : 'look'
        this.set({ page: 'settings', settingsSection: section })
      } else {
        this.set({ page: path as StudioPage })
      }
    }
  }

  private resolveDirectTarget(): StudioTarget | null {
    return pickDefaultTarget(this.state.targets)
  }

  private buildInput(draft: DraftState, body: string, conversationId: string | null): StudioInput | null {
    const target = findTarget(this.state.targets, draft.targetKey) ?? this.resolveDirectTarget()
    if (!target) return null
    const route = draft.route === 'task' && isTargetTaskCapable(target) ? 'task' : 'reply'
    const selectedModelId = target.kind === 'model' ? null : (draft.modelId ?? target.defaultModelId ?? null)
    const selected: StudioSelectedTarget = {
      kind: target.kind,
      id: target.id,
      version: target.version,
      ...(selectedModelId ? { modelId: selectedModelId } : {}),
    }
    const clientId = newClientKey('studio-client')
    const input: StudioInput = {
      clientId,
      body,
      target: selected,
      projectIds: route === 'task' ? draft.projectIds : draft.projectIds,
      route,
      intent: route === 'reply'
        ? (draft.intent === 'plan' ? 'plan' : 'ask')
        : (['auto', 'inspect', 'plan'].includes(draft.intent) ? draft.intent : 'auto'),
      timing: draft.timing,
      context: { mode: draft.contextMode },
      ...(draft.reasoningEffort !== 'auto' ? { reasoningEffort: draft.reasoningEffort } : {}),
    }
    if (conversationId) {
      // clientId is generated per call; the idempotency key protects retries.
    }
    return input
  }

  boot = async (): Promise<void> => {
    if (this.bootPromise) return this.bootPromise
    this.bootPromise = (async () => {
      const prefs = readPrefs()
      this.set({
        booting: true,
        bootError: null,
        theme: prefs.theme ?? this.state.theme,
        ...(prefs.fontScale ? { fontScale: prefs.fontScale } : {}),
        ...(prefs.navWidth ? { navWidth: prefs.navWidth } : {}),
        ...(prefs.benchWidth ? { benchWidth: prefs.benchWidth } : {}),
        ...(typeof prefs.navOpen === 'boolean' ? { navOpen: prefs.navOpen } : {}),
        ...(typeof prefs.benchOpen === 'boolean' ? { benchOpen: prefs.benchOpen } : {}),
        ...(prefs.benchTab ? { benchTab: prefs.benchTab } : {}),
      })
      this.applyThemeDom(this.state.theme)
      try {
        const [bootstrap, capabilities, targets, conversations] = await Promise.all([
          getBootstrap(),
          getStudioCapabilities().catch(() => null),
          listStudioTargets({ limit: 100 }).catch(() => ({ catalogRevision: 0, items: [], nextCursor: null })),
          listConversations({ limit: 60 }).catch(() => ({ items: [], nextCursor: null })),
        ])
        const resolvedTargets = targets.items.length
          ? targets.items
          : []
        this.set({
          booted: true,
          booting: false,
          bootError: null,
          projects: bootstrap.projects ?? [],
          agents: bootstrap.agents ?? [],
          spaces: bootstrap.spaces ?? [],
          capabilities: capabilities ?? null,
          targets: resolvedTargets,
          catalogRevision: targets.catalogRevision ?? 0,
          conversations: conversations.items ?? [],
          online: true,
        })
        this.ensureEvents()
        this.ensurePolling()
        this.bindHash()
        const hashPath = window.location.hash.replace(/^#\/?/, '').split('?')[0]
        if (['spaces', 'orchestration', 'automations', 'library', 'settings'].includes(hashPath)) {
          this.applyHash()
          return
        }
        const match = window.location.hash.match(/^#\/conversations\/([^/?]+)/)
        if (match) {
          await this.openConversation(decodeURIComponent(match[1]), true)
        } else if (this.state.conversations.length) {
          await this.openConversation(this.state.conversations[0].conversation.id, true)
        } else {
          this.newDraft({}, true)
        }
        this.applyHash()
      } catch (error) {
        this.set({
          booting: false,
          bootError: errorText(error),
          booted: false,
        })
      }
    })()
    return this.bootPromise
  }

  private applyThemeDom(theme: StudioTheme): void {
    if (typeof document === 'undefined') return
    document.documentElement.dataset.theme = theme
    try {
      window.localStorage.setItem('relay.theme', theme)
    } catch {
      // ignore
    }
  }

  refreshConversations = async (): Promise<void> => {
    try {
      const result = await listConversations({ limit: 60 })
      this.set({ conversations: result.items ?? [] })
    } catch {
      // keep previous data
    }
  }

  refreshProjects = async (): Promise<void> => {
    try {
      const bootstrap = await getBootstrap()
      this.set({
        projects: bootstrap.projects ?? [],
        agents: bootstrap.agents ?? [],
        spaces: bootstrap.spaces ?? [],
      })
    } catch {
      // keep previous
    }
  }

  refreshTargets = async (): Promise<void> => {
    try {
      const result = await listStudioTargets({ limit: 100 })
      this.set({ targets: result.items ?? [], catalogRevision: result.catalogRevision ?? this.state.catalogRevision })
    } catch {
      // keep previous
    }
  }

  refreshProjection = async (conversationId?: string): Promise<ConversationProjection | null> => {
    const cid = conversationId ?? this.activeConversationId()
    if (!cid) return null
    this.set((state) => ({ projectionLoading: { ...state.projectionLoading, [cid]: true } }))
    try {
      const projection = await getConversationProjection(cid)
      this.set((state) => ({
        projections: { ...state.projections, [cid]: projection },
        projectionLoading: { ...state.projectionLoading, [cid]: false },
      }))
      return projection
    } catch (error) {
      this.set((state) => ({ projectionLoading: { ...state.projectionLoading, [cid]: false } }))
      if (error instanceof ApiClientError && error.status === 404) {
        this.set((state) => ({
          tabs: state.tabs.filter((tab) => tab !== cid),
          activeTab: state.activeTab === cid ? null : state.activeTab,
        }))
        this.pushToast('会话不存在', '可能已被删除或取消，已关闭该页签。', 'warn')
      }
      return null
    }
  }

  openConversation = async (conversationId: string, replaceHash = false): Promise<void> => {
    const current = this.state.tabs
    const tabs = current.includes(conversationId) ? current : [...current, conversationId]
    this.set({ tabs, activeTab: conversationId, page: 'conversation' })
    this.setHash(`#/conversations/${encodeURIComponent(conversationId)}`, replaceHash)
    if (!this.state.projections[conversationId]) {
      await this.refreshProjection(conversationId)
    } else {
      void this.refreshProjection(conversationId)
    }
  }

  newDraft = (
    seed?: Partial<DraftState> & { projectId?: string },
    replaceHash = false,
  ): string => {
    const existingInitial = Object.keys(this.state.drafts).find((key) => key === 'draft:new')
    const key = existingInitial && !this.state.tabs.includes('draft:new') ? 'draft:new' : `draft:${newClientKey('d')}`
    const draft = this.state.drafts[key] ?? makeDefaultDraft(seed)
    if (seed) {
      const merged: DraftState = {
        ...draft,
        ...seed,
        projectIds: seed.projectId ? [seed.projectId] : seed.projectIds ?? draft.projectIds,
      }
      this.setDraft(key, merged)
    } else if (!this.state.drafts[key]) {
      this.setDraft(key, draft)
    }
    const tabs = this.state.tabs.includes(key) ? this.state.tabs : [...this.state.tabs, key]
    this.set({
      tabs,
      activeTab: key,
      page: 'conversation',
      newConversationView: 'chat',
    })
    this.setHash('#/conversations', replaceHash)
    return key
  }

  setActiveTab = (key: string): void => {
    if (isDraftKey(key)) {
      const tabs = this.state.tabs.includes(key) ? this.state.tabs : [...this.state.tabs, key]
      if (!this.state.drafts[key]) this.setDraft(key, makeDefaultDraft())
      this.set({ tabs, activeTab: key, page: 'conversation' })
      this.setHash('#/conversations')
    } else {
      void this.openConversation(key)
    }
  }

  closeTab = (key: string): void => {
    const tabs = this.state.tabs.filter((item) => item !== key)
    if (key === this.state.activeTab) {
      const index = this.state.tabs.indexOf(key)
      const nextKey = tabs[index] ?? tabs[index - 1] ?? tabs[tabs.length - 1] ?? null
      if (nextKey) {
        this.set({ tabs, activeTab: nextKey })
        if (!isDraftKey(nextKey)) {
          this.setHash(`#/conversations/${encodeURIComponent(nextKey)}`, true)
          void this.refreshProjection(nextKey)
        } else {
          this.setHash('#/conversations', true)
        }
      } else {
        this.set({ tabs: [], activeTab: null })
        this.newDraft({}, true)
      }
    } else {
      this.set({ tabs })
    }
    if (isDraftKey(key)) this.removeDraft(key)
  }

  setPage = (page: StudioPage): void => {
    this.set({ page, quickSwitchOpen: false, pendingOpen: false })
  }

  openPage = (page: StudioPage, hash?: string): void => {
    this.set({ page, quickSwitchOpen: false, pendingOpen: false })
    const targetHash = hash ?? (page === 'conversation' ? '#/conversations' : `#/${page}`)
    this.setHash(targetHash)
  }

  closePage = (): void => {
    this.set({ page: 'conversation' })
    const active = this.state.activeTab
    if (active && !isDraftKey(active)) this.setHash(`#/conversations/${encodeURIComponent(active)}`)
    else this.setHash('#/conversations')
  }

  setConversationView = (view: StudioConversationView, tabKey?: string): void => {
    const key = tabKey ?? this.state.activeTab ?? 'draft:new'
    const views = { ...this.state.views, [key]: view }
    this.set({ views, newConversationView: view })
  }

  setLens = (lens: StudioLens): void => {
    this.set({ lens })
  }

  updateDraft = (key: string, patch: Partial<DraftState>): void => {
    const current = this.state.drafts[key] ?? makeDefaultDraft()
    this.setDraft(key, { ...current, ...patch })
  }

  clearDraft = (key: string): void => {
    const current = this.state.drafts[key] ?? makeDefaultDraft()
    this.setDraft(key, { ...current, body: '', attachments: [] })
  }

  send = async (key: string, body?: string, overrides?: Partial<DraftState>): Promise<void> => {
    const currentDraft = { ...(this.state.drafts[key] ?? makeDefaultDraft()), ...overrides }
    const text = (body ?? currentDraft.body).trim()
    if (!text) {
      this.pushToast('还没有内容', '先写下要发送的消息。', 'warn')
      return
    }
    const isDraft = isDraftKey(key)
    const conversationId = isDraft ? null : key
    if (!isDraft && !this.state.projections[key]) {
      await this.refreshProjection(key)
    }
    const input = this.buildInput({ ...currentDraft, body: text }, text, conversationId)
    if (!input) {
      this.pushToast('没有可用目标', '请先在设置中配置模型或 Agent。', 'warn')
      return
    }
    const fingerprint = JSON.stringify({
      key,
      body: text,
      target: input.target,
      route: input.route,
      intent: input.intent,
      timing: input.timing,
      projectIds: input.projectIds,
      context: input.context,
      reasoningEffort: input.reasoningEffort,
    })
    let pending = this.pendingRequests.get(fingerprint)
    if (!pending) {
      pending = { key: newClientKey('studio-input'), clientId: input.clientId }
      this.pendingRequests.set(fingerprint, pending)
    }
    input.clientId = pending.clientId
    this.set({ sending: true, lastError: null })
    try {
      if (isDraft) {
        const result = await createStudioConversation({
          ...(input.projectIds.length ? { projectIds: input.projectIds } : {}),
          input,
        }, pending.key)
        const newId = result.conversation.id
        this.pendingRequests.delete(fingerprint)
        const tabs = this.state.tabs.map((tab) => (tab === key ? newId : tab))
        const nextTabs = tabs.includes(newId) ? tabs : [...tabs, newId]
        this.removeDraft(key)
        this.set({
          tabs: nextTabs,
          activeTab: newId,
          page: 'conversation',
          sending: false,
        })
        this.setHash(`#/conversations/${encodeURIComponent(newId)}`, true)
        await this.refreshConversations()
        await this.refreshProjection(newId)
      } else {
        const projection = this.state.projections[key] ?? await this.refreshProjection(key)
        if (!projection) throw new Error('无法读取会话当前版本')
        await submitStudioInput(key, {
          expectedConversationRevision: projection.conversation.revision,
          input,
        }, pending.key)
        this.pendingRequests.delete(fingerprint)
        const latestDraft = this.state.drafts[key]
        if (latestDraft && latestDraft.body.trim() === text) {
          this.setDraft(key, { ...latestDraft, body: '', attachments: [] })
        }
        this.set({ sending: false })
        await this.refreshProjection(key)
        void this.refreshConversations()
      }
    } catch (error) {
      this.set({ sending: false, lastError: errorText(error) })
      const message = errorText(error)
      if (error instanceof ApiClientError && error.status === 409) {
        if (!isDraft) await this.refreshProjection(key)
        this.pushToast('状态已更新', message, 'warn')
      } else {
        this.pushToast('发送失败', message, 'error')
      }
    }
  }

  stopGeneration = async (): Promise<void> => {
    const cid = this.activeConversationId()
    if (!cid) return
    const projection = this.state.projections[cid] ?? await this.refreshProjection(cid)
    const generation = projection?.studio?.activeGeneration ?? projection?.studio?.latestGeneration
    if (!generation) return
    try {
      await stopStudioGeneration(cid, generation.id, '用户停止')
      await this.refreshProjection(cid)
    } catch (error) {
      this.pushToast('停止失败', errorText(error), 'error')
    }
  }

  regenerate = async (generationId?: string): Promise<void> => {
    const cid = this.activeConversationId()
    if (!cid) return
    const projection = this.state.projections[cid] ?? await this.refreshProjection(cid)
    const generation = generationId
      ? { id: generationId }
      : projection?.studio?.latestGeneration
    if (!generation || !projection) return
    const full = projection.studio?.latestGeneration
    try {
      await regenerateStudioGeneration(cid, generation.id, {
        expectedConversationRevision: projection.conversation.revision,
        generationRevision: full?.revision ?? 1,
      })
      await this.refreshProjection(cid)
      void this.refreshConversations()
    } catch (error) {
      if (error instanceof ApiClientError && error.status === 409) {
        await this.refreshProjection(cid)
      }
      this.pushToast('重新生成失败', errorText(error), 'error')
    }
  }

  attachProjects = async (projectIds: string[], purpose = '添加项目'): Promise<void> => {
    const cid = this.activeConversationId()
    if (!cid) {
      // For a draft, update its project selection; actual attach happens on create.
      const key = this.state.activeTab
      if (key && isDraftKey(key)) {
        const draft = this.state.drafts[key] ?? makeDefaultDraft()
        this.setDraft(key, { ...draft, projectIds })
      }
      return
    }
    const projection = this.state.projections[cid] ?? await this.refreshProjection(cid)
    if (!projection) return
    try {
      await attachStudioProjects(cid, {
        expectedConversationRevision: projection.conversation.revision,
        projectIds,
        purpose,
      }, newClientKey('attach'))
      await Promise.all([this.refreshProjection(cid), this.refreshConversations()])
      this.pushToast('项目已加入会话', undefined, 'ok')
    } catch (error) {
      this.pushToast('添加项目失败', errorText(error), 'error')
    }
  }

  setBenchTab = (tab: BenchTab): void => {
    this.set({ benchTab: tab, benchOpen: true })
    writePrefs(this.state)
  }

  toggleBench = (force?: boolean): void => {
    this.set({ benchOpen: force ?? !this.state.benchOpen })
    writePrefs(this.state)
  }

  toggleNav = (force?: boolean): void => {
    this.set({ navOpen: force ?? !this.state.navOpen })
    writePrefs(this.state)
  }

  setNavWidth = (width: number): void => {
    const clamped = Math.max(200, Math.min(360, width))
    this.set({ navWidth: clamped })
    writePrefs(this.state)
  }

  setBenchWidth = (width: number): void => {
    const clamped = Math.max(280, Math.min(680, width))
    this.set({ benchWidth: clamped })
    writePrefs(this.state)
  }

  setTheme = (theme: StudioTheme): void => {
    this.set({ theme })
    this.applyThemeDom(theme)
    writePrefs(this.state)
  }

  toggleTheme = (): void => {
    this.setTheme(this.state.theme === 'dark' ? 'light' : 'dark')
  }

  setFontScale = (scale: StudioFontScale): void => {
    this.set({ fontScale: scale })
    if (typeof document !== 'undefined') document.documentElement.dataset.font = scale
    writePrefs(this.state)
  }

  setProjectFilter = (code: string | null): void => {
    this.set({ activeProjectFilter: code })
  }

  setQuickSwitchOpen = (open: boolean): void => {
    this.set({ quickSwitchOpen: open, ...(open ? { pendingOpen: false } : {}) })
  }

  setPendingOpen = (open: boolean): void => {
    this.set({ pendingOpen: open, ...(open ? { quickSwitchOpen: false } : {}) })
  }

  openSettings = (section = 'look'): void => {
    this.set({ page: 'settings', settingsSection: section, quickSwitchOpen: false, pendingOpen: false })
    this.setHash(`#/settings?section=${encodeURIComponent(section)}`)
  }

  setSettingsSection = (section: string): void => {
    this.set({ settingsSection: section })
    this.setHash(`#/settings?section=${encodeURIComponent(section)}`, true)
  }

  setReplayAt = (at: number | null): void => {
    this.set({ replayAt: at })
  }

  showToast = (title: string, detail?: string, tone: StudioToast['tone'] = 'info'): void => {
    this.pushToast(title, detail, tone)
  }

  dismissToast = (): void => {
    this.set({ toast: null })
  }

  actions: StudioActions = {
    boot: this.boot,
    refreshConversations: this.refreshConversations,
    refreshProjects: this.refreshProjects,
    refreshTargets: this.refreshTargets,
    refreshProjection: this.refreshProjection,
    openConversation: this.openConversation,
    newDraft: this.newDraft,
    setActiveTab: this.setActiveTab,
    closeTab: this.closeTab,
    setPage: this.setPage,
    openPage: this.openPage,
    closePage: this.closePage,
    setConversationView: this.setConversationView,
    setLens: this.setLens,
    updateDraft: this.updateDraft,
    clearDraft: this.clearDraft,
    send: this.send,
    stopGeneration: this.stopGeneration,
    regenerate: this.regenerate,
    attachProjects: this.attachProjects,
    setBenchTab: this.setBenchTab,
    toggleBench: this.toggleBench,
    toggleNav: this.toggleNav,
    setNavWidth: this.setNavWidth,
    setBenchWidth: this.setBenchWidth,
    setTheme: this.setTheme,
    toggleTheme: this.toggleTheme,
    setFontScale: this.setFontScale,
    setProjectFilter: this.setProjectFilter,
    setQuickSwitchOpen: this.setQuickSwitchOpen,
    setPendingOpen: this.setPendingOpen,
    openSettings: this.openSettings,
    setSettingsSection: this.setSettingsSection,
    setReplayAt: this.setReplayAt,
    showToast: this.showToast,
    dismissToast: this.dismissToast,
  }
}

const StoreContext = createContext<StudioStore | null>(null)

export function StudioProvider({ children }: { children: ReactNode }) {
  const storeRef = useRef<StudioStore | null>(null)
  if (!storeRef.current) storeRef.current = new StudioStore()
  useEffect(() => {
    void storeRef.current?.boot()
  }, [])
  return <StoreContext.Provider value={storeRef.current}>{children}</StoreContext.Provider>
}

export function useStudioStore(): StudioStore {
  const store = useContext(StoreContext)
  if (!store) throw new Error('StudioStore is missing provider')
  return store
}

export function useStudio<T>(selector: (state: StudioState) => T): T {
  const store = useStudioStore()
  return useSyncExternalStore(
    store.subscribe,
    () => selector(store.getState()),
    () => selector(store.getState()),
  )
}

export function useStudioActions(): StudioActions {
  const store = useStudioStore()
  return store.actions
}

export function useActiveProjection(): ConversationProjection | null {
  const activeTab = useStudio((state) => state.activeTab)
  const projections = useStudio((state) => state.projections)
  return activeTab && !isDraftKey(activeTab) ? projections[activeTab] ?? null : null
}

export function useActiveDraft(): DraftState | null {
  const activeTab = useStudio((state) => state.activeTab)
  const drafts = useStudio((state) => state.drafts)
  if (!activeTab) return null
  if (isDraftKey(activeTab)) return drafts[activeTab] ?? null
  return drafts[activeTab] ?? null
}

export function useProjects(): {
  projects: StudioState['projects']
  codeOf: (projectId: string | null | undefined) => string | null
  nameOf: (projectId: string | null | undefined) => string | null
} {
  const projects = useStudio((state) => state.projects)
  return useMemo(() => ({
    projects,
    codeOf: (projectId) => projects.find((project) => project.id === projectId)?.code ?? null,
    nameOf: (projectId) => projects.find((project) => project.id === projectId)?.name ?? null,
  }), [projects])
}

export { targetKeyOf, formatShortTime }
export type { StudioTarget }
