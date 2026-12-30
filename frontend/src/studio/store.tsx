import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import type {
  ConversationProjection,
  Project,
  StudioGeneration,
  StudioGenerationState,
  StudioInput,
  StudioSelectedTarget,
  StudioSessionPermissionMode,
  StudioSessionPermissionState,
  StudioTarget,
  StudioToolApprovalItem,
  StudioUsage,
  WorkConversationItem,
} from '../types'
import {
  ApiClientError,
  attachStudioProjects,
  branchStudioConversation,
  createStudioConversation,
  decideStudioToolApproval,
  decideStudioToolCall,
  getBootstrap,
  getConversationCollaboration,
  getConversationProjection,
  getStudioCapabilities,
  listConversations,
  listStudioModels,
  listStudioTargets,
  listStudioToolApprovals,
  newClientKey,
  reconcileStudioGeneration,
  regenerateStudioGeneration,
  stopStudioGeneration,
  submitStudioInput,
  subscribeToEvents,
  updateStudioSessionPermission,
} from '../api'
import {
  errorText,
  findTarget,
  formatShortTime,
  isBenchTab,
  isDraftKey,
  isTargetTaskCapable,
  makeDefaultDraft,
  pickDefaultTarget,
  targetKeyOf,
  type BenchTab,
  type DraftAttachment,
  type DraftState,
  type StudioActions,
  type StudioConversationView,
  type StudioFontScale,
  type StudioLens,
  type SendOverrides,
  type StudioPage,
  type StudioState,
  type StudioTheme,
  type StudioToast,
} from './types'
import {
  getResolvedTheme,
  initTheme,
  setStoredThemeChoice,
  subscribeTheme,
} from './theme'
import { parseStudioHash, studioHashFor } from './studioRoutes'
import {
  clampSettingsWidth,
  SETTINGS_NAV_WIDTH_MIN,
  SETTINGS_NAV_WIDTH_MAX,
  SETTINGS_BENCH_WIDTH_MIN,
  SETTINGS_BENCH_WIDTH_MAX,
} from './pages/settings/settingsUx'
import { normalizeReasoningEffortChoice } from './reasoning'
import {
  contentDraftKeys,
  draftHasContent,
  EMPTY_MODEL_CATALOG,
  findOpenCodeGoTarget,
  isOpenCodeGoTarget,
  appendOpenCodeFailureGuide,
  pickPreferredTarget,
  resolveTargetSelection,
  restoredConversationTurn,
  targetAvailabilityInfo,
  targetUsesOpenCodeGoSource,
  type ModelCatalog,
  type ModelCatalogEntry,
} from './conversation/helpers'
import {
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_COUNT,
  restoreDraftAttachment,
  selectAttachmentFiles,
  uploadDraftAttachments,
  type StudioDraftAttachment,
} from './attachments'
import { appendAnnotationNotes } from './conversation/imageAnnotation'
import { conversationTargetIdentity } from './conversation/targetIdentity'
import { EditorBuffers, checkoutLabel, hasUnsavedChanges, type EditorBuffer } from './ide/editorBuffers'
import type { WorkflowDraft } from './pages/workflowSpaces'
import {
  imageSupportForModel,
  validateAttachmentSend,
} from './conversation/attachmentPolicy'
import {
  isSessionPermissionMode,
  isStudioToolCallState,
  normalizeSessionPermissionState,
  permissionChangeNotice,
  sessionPermissionMeta,
} from './conversation/permissionModel'
const PREFS_KEY = 'relay.studio.ui.prefs.v2'
const DRAFTS_KEY = 'relay.studio.ui.drafts.v2'

type DraftSelection = 'auto' | 'explicit' | 'legacy' | 'pinned'

interface DraftSkillBinding {
  id: string
  key: string
  version: number
  insertedText: string
}

type DraftRecord = DraftState & {
  selection?: DraftSelection
}

function normalizeSkillBindings(value: unknown): DraftSkillBinding[] {
  if (!Array.isArray(value)) return []
  const result: DraftSkillBinding[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const record = item as Record<string, unknown>
    if (
      typeof record.id !== 'string' ||
      !record.id ||
      typeof record.key !== 'string' ||
      !record.key ||
      typeof record.version !== 'number' ||
      !Number.isFinite(record.version) ||
      typeof record.insertedText !== 'string' ||
      !record.insertedText
    ) {
      continue
    }
    const token = `${record.id}\u0000${record.key}\u0000${record.version}\u0000${record.insertedText}`
    if (seen.has(token)) continue
    seen.add(token)
    result.push({
      id: record.id,
      key: record.key,
      version: record.version,
      insertedText: record.insertedText,
    })
  }
  return result
}

function filterActiveSkillBindings(
  bindings: DraftSkillBinding[] | undefined,
  body: string | null | undefined,
): DraftSkillBinding[] {
  if (!bindings?.length) return []
  const text = body ?? ''
  return bindings.filter(
    (binding) => binding.insertedText.length > 0 && text.includes(binding.insertedText),
  )
}

function payloadSkillBindings(
  bindings: DraftSkillBinding[] | undefined,
  body: string,
): Array<{ id: string; key: string; version: number }> {
  const seen = new Set<string>()
  const result: Array<{ id: string; key: string; version: number }> = []
  for (const binding of filterActiveSkillBindings(bindings, body)) {
    const token = `${binding.id}\u0000${binding.key}\u0000${binding.version}`
    if (seen.has(token)) continue
    seen.add(token)
    result.push({ id: binding.id, key: binding.key, version: binding.version })
  }
  return result
}

interface StudioInternalState extends StudioState {
  modelCatalog: ModelCatalog
  /** The narrow layout temporarily hides an open workbench without changing desktop preferences. */
  benchAutoCollapsed: boolean
  /** Remembered explicit pick: use direct OpenCode Go for truly new empty drafts only. */
  openCodeGoPreferred: boolean
}

const ACTIVE_GENERATION_STATES = new Set<StudioGenerationState>([
  'queued',
  'streaming',
  'stopping',
])
const TERMINAL_GENERATION_STATES = new Set<StudioGenerationState>([
  'completed',
  'stopped',
  'failed',
  'interrupted',
])
const TOOL_APPROVAL_REFRESH_STATES = new Set<string>([
  'awaiting_approval',
  'running',
  'denied',
  'completed',
  'canceled',
  'failed',
])

function isDraftSelection(value: unknown): value is DraftSelection {
  return value === 'auto' || value === 'explicit' || value === 'legacy' || value === 'pinned'
}

function buildModelCatalog(items: Array<{
  id: string
  name: string
  provider: string
  providerId: string
  code: string
  enabled: boolean
  demo?: boolean
  source?: string
  remoteModel?: string
  remote_model?: string
  credentialState?: string
}>): ModelCatalog {
  const catalog: ModelCatalog = {}
  for (const item of items) {
    if (!item?.id) continue
    const remoteModel =
      typeof item.remoteModel === 'string'
        ? item.remoteModel
        : typeof item.remote_model === 'string'
          ? item.remote_model
          : undefined
    catalog[item.id] = {
      id: item.id,
      name: item.name ?? item.id,
      provider: item.provider ?? item.providerId ?? '',
      providerId: item.providerId ?? item.provider ?? '',
      code: item.code ?? '',
      enabled: item.enabled !== false,
      ...(typeof item.demo === 'boolean' ? { demo: item.demo } : {}),
      ...(typeof item.source === 'string' ? { source: item.source } : {}),
      ...(remoteModel ? { remoteModel } : {}),
      ...(typeof item.credentialState === 'string'
        ? { credentialState: item.credentialState }
        : {}),
    } satisfies ModelCatalogEntry
  }
  return catalog
}

function payloadRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function isGenerationState(value: unknown): value is StudioGenerationState {
  return (
    value === 'queued' ||
    value === 'streaming' ||
    value === 'stopping' ||
    value === 'completed' ||
    value === 'stopped' ||
    value === 'failed' ||
    value === 'interrupted' ||
    value === 'unknown'
  )
}

function usageFromPayload(value: unknown): StudioUsage | null {
  const record = payloadRecord(value)
  if (!Object.keys(record).length) return null
  const num = (key: string): number | null =>
    typeof record[key] === 'number' && Number.isFinite(record[key])
      ? (record[key] as number)
      : null
  const source =
    record.source === 'provider' || record.source === 'estimate' || record.source === 'unknown'
      ? record.source
      : null
  const usage: StudioUsage = {
    inputTokens: num('inputTokens'),
    outputTokens: num('outputTokens'),
    cachedInputTokens: num('cachedInputTokens'),
    generationMs: num('generationMs'),
    contextWindow: num('contextWindow'),
    source: source ?? 'unknown',
  }
  const hasAny =
    usage.inputTokens != null ||
    usage.outputTokens != null ||
    usage.cachedInputTokens != null ||
    usage.generationMs != null
  return hasAny ? usage : null
}

function generationFromPayload(value: unknown): StudioGeneration | null {
  const record = payloadRecord(value)
  if (!record.id || typeof record.id !== 'string') return null
  if (!isGenerationState(record.state)) return null
  return {
    id: record.id,
    turnId: typeof record.turnId === 'string' ? record.turnId : '',
    itemId: typeof record.itemId === 'string' ? record.itemId : '',
    retryOf: typeof record.retryOf === 'string' ? record.retryOf : null,
    revision: typeof record.revision === 'number' ? record.revision : 0,
    state: record.state,
    startedAt: typeof record.startedAt === 'string' ? record.startedAt : null,
    endedAt: typeof record.endedAt === 'string' ? record.endedAt : null,
    usage: usageFromPayload(record.usage) ?? {
      inputTokens: null,
      outputTokens: null,
      cachedInputTokens: null,
      generationMs: null,
      contextWindow: null,
      source: 'unknown',
    },
    error: null,
  }
}

function mergeGeneration(
  current: StudioGeneration | null | undefined,
  incoming: StudioGeneration | null | undefined,
): StudioGeneration | null {
  if (!current) return incoming ?? null
  if (!incoming) return current
  if (current.id === incoming.id) {
    return current.revision >= incoming.revision ? current : incoming
  }
  return incoming
}

function updateGenerationFromItem(
  generation: StudioGeneration | null | undefined,
  generationId: string,
  payload: Record<string, unknown>,
): StudioGeneration | null | undefined {
  if (!generation || generation.id !== generationId) return generation
  const state = isGenerationState(payload.state) ? payload.state : generation.state
  const usage = usageFromPayload(payload.usage)
  const errorRecord = payloadRecord(payload.error)
  const errorMessage = typeof errorRecord.message === 'string' ? errorRecord.message : ''
  const error = errorMessage
    ? {
        code: typeof errorRecord.code === 'string' ? errorRecord.code : 'GENERATION_FAILED',
        message: errorMessage,
        retryable: errorRecord.retryable !== false,
      }
    : generation.error
  return {
    ...generation,
    state,
    usage: usage ?? generation.usage,
    error,
  }
}

function mergeItemsPreservingRecent(
  current: WorkConversationItem[],
  incoming: WorkConversationItem[],
): WorkConversationItem[] {
  const byId = new Map<string, WorkConversationItem>()
  const bySource = new Map<string, WorkConversationItem>()
  const add = (item: WorkConversationItem, overwrite: boolean) => {
    const existing =
      byId.get(item.id) ?? (item.sourceKey ? bySource.get(item.sourceKey) : undefined)
    if (existing) {
      if (!overwrite && existing.itemRevision > item.itemRevision) return
      if (existing.id !== item.id) {
        byId.delete(existing.id)
        if (existing.sourceKey) bySource.delete(existing.sourceKey)
      }
    }
    byId.set(item.id, item)
    if (item.sourceKey) bySource.set(item.sourceKey, item)
  }
  for (const item of current) add(item, true)
  for (const item of incoming) add(item, false)
  return Array.from(byId.values()).sort((left, right) => left.seq - right.seq)
}

function mergeSessionPermission(
  current: StudioSessionPermissionState | null | undefined,
  incoming: StudioSessionPermissionState | null | undefined,
): StudioSessionPermissionState | undefined {
  if (!current) return incoming ?? undefined
  if (!incoming) return current
  const currentAt = current.updatedAt ? Date.parse(current.updatedAt) : Number.NaN
  const incomingAt = incoming.updatedAt ? Date.parse(incoming.updatedAt) : Number.NaN
  // An in-flight refresh started before a local permission update may finish
  // afterwards with an older snapshot; keep the newer server-returned state.
  if (Number.isFinite(currentAt) && Number.isFinite(incomingAt) && currentAt > incomingAt) {
    return current
  }
  return incoming
}

function mergeProjectionPreservingRecent(
  current: ConversationProjection,
  incoming: ConversationProjection,
): ConversationProjection {
  const items = mergeItemsPreservingRecent(current.items ?? [], incoming.items ?? [])
  const currentStudio = current.studio
  const incomingStudio = incoming.studio
  const mergedPermission = mergeSessionPermission(
    currentStudio?.sessionPermission,
    incomingStudio?.sessionPermission,
  )
  const studio =
    currentStudio && incomingStudio
      ? {
          ...incomingStudio,
          activeGeneration: mergeGeneration(
            currentStudio.activeGeneration,
            incomingStudio.activeGeneration,
          ),
          latestGeneration: mergeGeneration(
            currentStudio.latestGeneration,
            incomingStudio.latestGeneration,
          ),
          ...(mergedPermission ? { sessionPermission: mergedPermission } : {}),
        }
      : incomingStudio ?? currentStudio
  const conversation =
    Number(current.conversation?.revision ?? 0) > Number(incoming.conversation?.revision ?? 0)
      ? current.conversation
      : incoming.conversation
  return {
    ...incoming,
    conversation,
    items,
    itemHighWater: Math.max(
      Number(current.itemHighWater ?? 0),
      Number(incoming.itemHighWater ?? 0),
    ),
    studio,
  }
}

interface StoredPrefs {
  theme?: StudioTheme
  fontScale?: StudioFontScale
  navOpen?: boolean
  benchOpen?: boolean
  benchTab?: BenchTab
  navWidth?: number
  benchWidth?: number
  openCodeGoPreferred?: boolean
}

function isStudioFontScale(value: unknown): value is StudioFontScale {
  return value === 'compact' || value === 'standard' || value === 'large'
}

function readPrefs(): StoredPrefs {
  try {
    const raw = window.localStorage.getItem(PREFS_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const { fontScale, benchTab, ...rest } = parsed
    return {
      ...(rest as StoredPrefs),
      ...(isStudioFontScale(fontScale) ? { fontScale } : {}),
      ...(isBenchTab(benchTab) ? { benchTab } : {}),
    }
  } catch {
    return {}
  }
}

function withDraftSelection(
  draft: DraftState,
  selection: DraftSelection | undefined,
): DraftRecord {
  if (selection) return { ...draft, selection }
  return { ...draft, selection: draft.targetKey ? 'explicit' : 'legacy' }
}

function readStoredDrafts(): Record<string, DraftState> {
  try {
    const raw = window.localStorage.getItem(DRAFTS_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as Record<string, unknown>
    const result: Record<string, DraftState> = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (!value || typeof value !== 'object') continue
      const rawDraft = value as Record<string, unknown>
      const base = makeDefaultDraft(rawDraft as Partial<DraftState>)
      const attachments: DraftAttachment[] = []
      if (Array.isArray(rawDraft.attachments)) {
        for (const item of rawDraft.attachments) {
          const attachment = restoreDraftAttachment(item)
          if (attachment) attachments.push(attachment)
        }
      }
      const body = typeof rawDraft.body === 'string' ? rawDraft.body : ''
      const draft: DraftRecord = {
        ...base,
        body,
        ...(isDraftKey(key) && typeof rawDraft.closedAt === 'number' && rawDraft.closedAt > 0
          ? { closedAt: rawDraft.closedAt } : {}),
        ...(isDraftKey(key) && isSessionPermissionMode(rawDraft.initialPermission)
          ? { initialPermission: rawDraft.initialPermission } : {}),
        attachments,
        skillBindings: filterActiveSkillBindings(
          normalizeSkillBindings(rawDraft.skillBindings),
          body,
        ),
        // Persisted drafts from previous builds had no marker; trust their
        // stored projectIds (including empty = explicitly no projects).
        projectScopeKnown:
          typeof rawDraft.projectScopeKnown === 'boolean'
            ? rawDraft.projectScopeKnown
            : true,
      }
      const selection = isDraftSelection(rawDraft.selection)
        ? rawDraft.selection
        : rawDraft.targetKey
          ? 'explicit'
          : 'legacy'
      result[key] = withDraftSelection(draft, selection)
    }
    return result
  } catch {
    return {}
  }
}

function writePrefs(state: StudioInternalState): void {
  try {
    const prefs: StoredPrefs = {
      theme: state.theme,
      fontScale: state.fontScale,
      navOpen: state.navOpen,
      benchOpen: state.benchOpen || state.benchAutoCollapsed,
      benchTab: state.benchTab,
      navWidth: state.navWidth,
      benchWidth: state.benchWidth,
      openCodeGoPreferred: state.openCodeGoPreferred === true,
    }
    window.localStorage.setItem(PREFS_KEY, JSON.stringify(prefs))
  } catch {
    // ignore storage failures
  }
}

function writeDrafts(drafts: Record<string, DraftState>): boolean {
  try {
    window.localStorage.setItem(DRAFTS_KEY, JSON.stringify(drafts))
    return true
  } catch {
    return false
  }
}

const initialPrefs = typeof window !== 'undefined' ? readPrefs() : {}
const initialTheme: StudioTheme = getResolvedTheme()

const initialDrafts = typeof window !== 'undefined' ? readStoredDrafts() : {}

const initialState: StudioInternalState = {
  modelCatalog: EMPTY_MODEL_CATALOG,
  openCodeGoPreferred: initialPrefs.openCodeGoPreferred === true,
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
  // The workbench restores the prior layout until the System One binding loads.
  navOpen: initialPrefs.navOpen ?? true,
  benchOpen: initialPrefs.benchOpen ?? false,
  benchAutoCollapsed: false,
  benchTab: initialPrefs.benchTab ?? 'diff',
  toolProjectPins: {},
  navWidth: initialPrefs.navWidth ?? 0,
  benchWidth: initialPrefs.benchWidth ?? 0,
  theme: initialTheme,
  fontScale: initialPrefs.fontScale ?? 'standard',
  quickSwitchOpen: false,
  pendingOpen: false,
  pendingToolCalls: [],
  pendingToolCallsLoading: false,
  pendingToolCallsError: null,
  settingsSection: 'look',
  fleetWorkspaceId: null,
  agentSessionId: null,
  collabRunId: null,
  activeProjectFilter: null,
  toast: null,
  sending: false,
  sendingDraft: null,
  lastError: null,
  replayAt: null,
  online: true,
  automationEventSeq: 0,
  newConversationView: 'chat',
}

type Listener = () => void

export class StudioStore {
  workflowDraft: WorkflowDraft | null = null
  readonly editorBuffers = new EditorBuffers()
  readonly expandedMessages = new Set<string>()
  private state: StudioInternalState = { ...initialState, drafts: { ...initialDrafts } }
  private listeners = new Set<Listener>()
  private bootPromise: Promise<void> | null = null
  private unsubscribeEvents: (() => void) | null = null
  private pollTimer: number | null = null
  private refreshTimers = new Map<string, number>()
  private conversationsRefreshTimer: number | null = null
  private targetsRefreshTimer: number | null = null
  private pendingToolCallsRefreshTimer: number | null = null
  private pendingToolCallsSeq = 0
  private hashBound = false
  private pendingRequests = new Map<string, { key: string; clientId: string }>()
  private toastSeq = 0
  private projectionSeq = new Map<string, number>()
  private projectionEventEpoch = new Map<string, number>()
  private targetsRefreshSeq = 0
  private seenEventSeqs = new Set<number>()
  private seenSeqOrder: number[] = []
  private openedEventsOnce = false
  private regenerating = new Set<string>()
  private branching = new Set<string>()
  private legacyDraftsChecked = false
  private systemOneEnabled: boolean | null = null
  private compactBench = false

  constructor() {
    this.state = { ...this.state, theme: initTheme() }
    this.applyThemeDom(this.state.theme)
    subscribeTheme(this.syncThemePreference)
  }

  getState = (): StudioState => this.state

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private set(
    patch: Partial<StudioInternalState> | ((state: StudioInternalState) => Partial<StudioInternalState>),
  ): void {
    const next = typeof patch === 'function' ? patch(this.state) : patch
    const tabChanged = next.activeTab !== undefined && next.activeTab !== this.state.activeTab
    if (next.tabs && next.tabs !== this.state.tabs) {
      const open = new Set(next.tabs)
      const pins = Object.entries(this.state.toolProjectPins).filter(([key]) => open.has(key))
      next.toolProjectPins = Object.fromEntries(pins)
    }
    this.state = { ...this.state, ...next }
    if (tabChanged) this.state.lastError = null
    if (tabChanged || next.benchOpen === false) this.state.benchSection = undefined
    if (tabChanged || (next.page && next.page !== 'spaces' && next.page !== 'orchestration')) {
      this.workflowDraft = null
    }
    for (const listener of this.listeners) listener()
  }

  private setDraft(key: string, draft: DraftRecord, metadataOnly = false): boolean {
    const drafts = { ...this.state.drafts, [key]: draft }
    // Upload progress and tab visibility are not edits to the message being sent.
    const stillSending = metadataOnly && this.state.sendingDraft === this.state.drafts[key]
    this.set(stillSending ? { drafts, sendingDraft: draft } : { drafts })
    return writeDrafts(drafts)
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

  private pushToast(
    title: string,
    detail?: string,
    tone: StudioToast['tone'] = 'info',
    action?: StudioToast['action'],
  ): void {
    const toast: StudioToast = {
      id: ++this.toastSeq,
      title,
      detail,
      tone,
      ...(action ? { action } : {}),
    }
    // Toast owns the countdown so hovering or focusing an undo action pauses it.
    this.state.toast?.action?.onDismiss?.()
    this.set({ toast })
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

  private scheduleConversationsRefresh(delay = 160): void {
    if (this.conversationsRefreshTimer != null) window.clearTimeout(this.conversationsRefreshTimer)
    this.conversationsRefreshTimer = window.setTimeout(() => {
      this.conversationsRefreshTimer = null
      void this.refreshConversations()
    }, delay)
  }

  private scheduleTargetsRefresh(delay = 60): void {
    if (this.targetsRefreshTimer != null) window.clearTimeout(this.targetsRefreshTimer)
    this.targetsRefreshTimer = window.setTimeout(() => {
      this.targetsRefreshTimer = null
      void this.refreshTargets()
    }, delay)
  }

  private schedulePendingToolCallsRefresh(delay = 80): void {
    if (typeof window === 'undefined') return
    if (this.pendingToolCallsRefreshTimer != null) {
      window.clearTimeout(this.pendingToolCallsRefreshTimer)
    }
    this.pendingToolCallsRefreshTimer = window.setTimeout(() => {
      this.pendingToolCallsRefreshTimer = null
      void this.refreshPendingToolCalls()
    }, delay)
  }

  private rememberEventSeq(seq: number | undefined): boolean {
    if (seq == null || !Number.isSafeInteger(seq) || seq <= 0) return true
    if (this.seenEventSeqs.has(seq)) return false
    this.seenEventSeqs.add(seq)
    this.seenSeqOrder.push(seq)
    if (this.seenSeqOrder.length > 6000) {
      const oldest = this.seenSeqOrder.shift()
      if (oldest != null) this.seenEventSeqs.delete(oldest)
    }
    return true
  }

  private applyItemEvent(conversationId: string, rawItem: unknown): void {
    const item = rawItem as WorkConversationItem | null
    if (!item || typeof item !== 'object' || typeof item.id !== 'string') return
    const projection = this.state.projections[conversationId]
    if (!projection) {
      this.projectionEventEpoch.set(
        conversationId,
        (this.projectionEventEpoch.get(conversationId) ?? 0) + 1,
      )
      return
    }
    const existingItems = projection.items ?? []
    const index = existingItems.findIndex(
      (entry) => entry.id === item.id || (item.sourceKey && entry.sourceKey === item.sourceKey),
    )
    let nextItems = existingItems
    let changed = false
    if (index >= 0) {
      const existing = existingItems[index]!
      if (
        item.itemRevision > existing.itemRevision ||
        (item.itemRevision === existing.itemRevision &&
          item.id === existing.id &&
          existing.updatedAt !== item.updatedAt)
      ) {
        nextItems = existingItems.map((entry, entryIndex) =>
          entryIndex === index ? item : entry,
        )
        changed = true
      }
    } else {
      nextItems = [...existingItems, item].sort((left, right) => left.seq - right.seq)
      if (nextItems.length !== existingItems.length) {
        // Guard against duplicate source keys arriving with a fresh id.
        const seenSources = new Set<string>()
        nextItems = nextItems.filter((entry) => {
          if (!entry.sourceKey) return true
          if (seenSources.has(entry.sourceKey)) return false
          seenSources.add(entry.sourceKey)
          return true
        })
      }
      changed = true
    }
    if (!changed) return
    this.projectionEventEpoch.set(
      conversationId,
      (this.projectionEventEpoch.get(conversationId) ?? 0) + 1,
    )
    const payload = payloadRecord(item.payload)
    const generationId =
      typeof payload.generationId === 'string'
        ? payload.generationId
        : item.sourceType === 'studio_reply' && item.sourceId
          ? item.sourceId
          : null
    let studio = projection.studio
    if (generationId && studio) {
      const activeGeneration = updateGenerationFromItem(
        studio.activeGeneration,
        generationId,
        payload,
      )
      const latestGeneration = updateGenerationFromItem(
        studio.latestGeneration,
        generationId,
        payload,
      )
      const activeNext =
        activeGeneration &&
        activeGeneration.id === generationId &&
        isGenerationState(payload.state) &&
        TERMINAL_GENERATION_STATES.has(payload.state)
          ? null
          : activeGeneration
      const latestNext =
        activeNext === null &&
        activeGeneration &&
        activeGeneration.id === generationId
          ? activeGeneration
          : latestGeneration
      if (activeNext !== studio.activeGeneration || latestNext !== studio.latestGeneration) {
        studio = {
          ...studio,
          activeGeneration: activeNext ?? null,
          latestGeneration: latestNext ?? null,
        }
      }
    }
    this.set((state) => {
      const current = state.projections[conversationId]
      if (!current) return {}
      return {
        projections: {
          ...state.projections,
          [conversationId]: {
            ...current,
            items: nextItems,
            itemHighWater: Math.max(Number(current.itemHighWater ?? 0), item.seq ?? 0),
            studio,
          },
        },
      }
    })
  }

  private applyGenerationEvent(conversationId: string, payload: Record<string, unknown>): boolean {
    const rawGeneration =
      payload.generation && typeof payload.generation === 'object'
        ? payload.generation
        : payload.activeGeneration && typeof payload.activeGeneration === 'object'
          ? payload.activeGeneration
          : payload.studio && typeof payload.studio === 'object'
            ? payloadRecord(payload.studio).activeGeneration
            : payload
    const generation = generationFromPayload(rawGeneration)
    if (!generation) return false
    this.projectionEventEpoch.set(
      conversationId,
      (this.projectionEventEpoch.get(conversationId) ?? 0) + 1,
    )
    this.set((state) => {
      const current = state.projections[conversationId]
      if (!current?.studio) return {}
      const studio = current.studio
      const activeGeneration =
        studio.activeGeneration?.id === generation.id
          ? mergeGeneration(studio.activeGeneration, generation)
          : TERMINAL_GENERATION_STATES.has(generation.state)
            ? studio.activeGeneration
            : generation
      const latestGeneration =
        studio.latestGeneration?.id === generation.id
          ? mergeGeneration(studio.latestGeneration, generation)
          : generation
      return {
        projections: {
          ...state.projections,
          [conversationId]: {
            ...current,
            studio: {
              ...studio,
              activeGeneration:
                TERMINAL_GENERATION_STATES.has(generation.state) &&
                activeGeneration?.id === generation.id
                  ? null
                  : activeGeneration,
              latestGeneration,
            },
          },
        },
      }
    })
    return true
  }

  private resyncOpenConversations(): void {
    const active = this.activeConversationId()
    const seen = new Set<string>()
    for (const tab of this.state.tabs) {
      if (isDraftKey(tab) || seen.has(tab)) continue
      seen.add(tab)
      if (tab === active || this.state.projections[tab]) void this.refreshProjection(tab)
    }
    if (active) void this.refreshProjection(active)
    this.scheduleConversationsRefresh(40)
    this.scheduleTargetsRefresh(40)
  }

  private ensureEvents(): void {
    if (this.unsubscribeEvents) return
    this.unsubscribeEvents = subscribeToEvents({
      onOpen: () => {
        const reconnected = this.openedEventsOnce
        this.openedEventsOnce = true
        this.set({ online: true })
        // Always reconcile once the stream opens to close the gap between the
        // initial bootstrap requests and the SSE subscription. Reconnects also
        // re-read projections in case the retained replay window was exceeded.
        if (reconnected) this.resyncOpenConversations()
        else this.scheduleRefresh(this.activeConversationId() ?? '', 80)
        // The global pending-approval list is independent of which
        // conversation (if any) is open; reconcile it on every open/reconnect.
        void this.refreshPendingToolCalls()
      },
      onError: () => this.set({ online: false }),
      onEvent: (type, data, seq) => {
        if (!this.rememberEventSeq(seq)) return
        const payload = payloadRecord(data)
        if (
          type === 'studio.automation.failed' ||
          (type === 'studio.run.updated' && typeof payload.automationId === 'string')
        ) {
          this.set((state) => ({ automationEventSeq: state.automationEventSeq + 1 }))
        }
        if (type === 'item.updated') {
          const eventItem = payloadRecord(payload.item)
          const eventItemPayload = payloadRecord(eventItem.payload)
          const toolState =
            typeof eventItemPayload.state === 'string'
              ? eventItemPayload.state
              : typeof eventItem.state === 'string'
                ? eventItem.state
                : null
          if (
            eventItem.sourceType === 'studio_tool' &&
            toolState !== null &&
            TOOL_APPROVAL_REFRESH_STATES.has(toolState)
          ) {
            // Tool approval state can change in conversations that are not
            // loaded in any tab; always reconcile the global approval queue.
            this.schedulePendingToolCallsRefresh(80)
          }
        }
        if (type === 'studio.catalog.updated') {
          this.scheduleTargetsRefresh()
          return
        }
        if (type === 'conversation.updated') {
          this.scheduleConversationsRefresh()
        }
        const directId = typeof payload.conversationId === 'string' ? payload.conversationId : null
        const nestedConversation = payloadRecord(payload.conversation)
        const nestedItem = payloadRecord(payload.item)
        const nestedInput = payloadRecord(payload.input)
        const payloadId =
          (typeof nestedConversation.id === 'string' ? nestedConversation.id : null) ??
          (typeof nestedItem.conversationId === 'string' ? nestedItem.conversationId : null) ??
          (typeof nestedInput.conversationId === 'string' ? nestedInput.conversationId : null)
        const cid = directId ?? payloadId
        const tracked =
          !!cid &&
          (this.state.tabs.includes(cid) || Boolean(this.state.projections[cid]))
        if (
          tracked &&
          cid &&
          this.state.replayAt !== null &&
          cid === this.activeConversationId()
        ) {
          // Replay shows an immutable snapshot; live events must not be merged
          // into it and must not trigger live-projection refreshes.
          return
        }
        if (type === 'item.updated' && tracked && cid) {
          this.applyItemEvent(cid, payload.item)
          this.scheduleRefresh(cid, 180)
          return
        }
        if (type === 'studio.run.updated' && tracked && cid) {
          if (!this.applyGenerationEvent(cid, payload)) this.scheduleRefresh(cid, 60)
          this.scheduleRefresh(cid, 120)
          return
        }
        if (type === 'input.updated' && tracked && cid) {
          this.applyInputEvent(cid, payload.input)
          this.scheduleRefresh(cid, 120)
          return
        }
        const active = this.activeConversationId()
        if (cid) {
          if (tracked) this.scheduleRefresh(cid)
        } else if (
          active &&
          (type === 'attempt.updated' ||
            type === 'activity.updated' ||
            type === 'recovery.updated' ||
            type === 'decision.updated' ||
            type === 'delivery.updated' ||
            type === 'plan.updated' ||
            type === 'item.updated')
        ) {
          this.scheduleRefresh(active)
        }
      },
    })
  }

  private applyInputEvent(conversationId: string, rawInput: unknown): void {
    const input = rawInput as Record<string, unknown> | null
    if (!input || typeof input !== 'object' || typeof input.id !== 'string') return
    this.projectionEventEpoch.set(
      conversationId,
      (this.projectionEventEpoch.get(conversationId) ?? 0) + 1,
    )
    this.set((state) => {
      const current = state.projections[conversationId]
      if (!current) return {}
      const inputs = current.inputs ?? []
      const index = inputs.findIndex((entry) => entry.id === input.id)
      if (index < 0) return {}
      const existing = inputs[index]!
      const existingRevision = typeof existing.revision === 'number' ? existing.revision : 0
      const incomingRevision = typeof input.revision === 'number' ? input.revision : 0
      if (incomingRevision < existingRevision) return {}
      const nextInputs = inputs.map((entry, entryIndex) =>
        entryIndex === index ? { ...entry, ...(input as unknown as typeof entry) } : entry,
      )
      return {
        projections: {
          ...state.projections,
          [conversationId]: { ...current, inputs: nextInputs },
        },
      }
    })
  }

  private ensurePolling(): void {
    if (this.pollTimer != null) return
    this.pollTimer = window.setInterval(() => {
      if (this.state.replayAt !== null) return
      const active = this.activeConversationId()
      if (!active) return
      const projection = this.state.projections[active]
      if (!projection) return
      const studio = projection.studio
      const generationActive =
        (studio?.activeGeneration && ACTIVE_GENERATION_STATES.has(studio.activeGeneration.state)) ||
        (studio?.latestGeneration && ACTIVE_GENERATION_STATES.has(studio.latestGeneration.state))
      const streamingItem = projection.items.some((item) => {
        if (item.sourceType !== 'studio_reply') return false
        const payload = payloadRecord(item.payload)
        return isGenerationState(payload.state) && ACTIVE_GENERATION_STATES.has(payload.state)
      })
      if (generationActive || streamingItem) {
        void this.refreshProjection(active)
      }
    }, 420)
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
    const route = parseStudioHash(hash)
    if (!route.known) return
    if (route.page === 'conversation') {
      if (!route.conversationId) {
        if (this.state.page !== 'conversation') this.set({ page: 'conversation' })
        if (!this.state.activeTab) {
          const first = this.state.conversations[0]?.conversation.id
          if (first) void this.openConversation(first, true)
          else this.newDraft({}, true)
        }
        return
      }
      const id = route.conversationId
      if (this.state.activeTab !== id || this.state.page !== 'conversation') {
        void this.openConversation(id, true)
      }
      return
    }
    if (route.page === 'settings') {
      this.set({ page: 'settings', settingsSection: route.settingsSection ?? 'look' })
      return
    }
    if (route.page === 'fleet' || route.page === 'workspaces' || route.page === 'agents' || route.page === 'collab') {
      this.set({
        page: route.page,
        fleetWorkspaceId: route.workspaceId ?? null,
        agentSessionId: route.sessionId ?? null,
        collabRunId: route.runId ?? null,
      })
      return
    }
    if (this.state.page !== route.page) this.set({ page: route.page })
  }

  private makeDraftRecord(
    seed?: Partial<DraftState> & { projectId?: string },
    allowRemembered = true,
  ): DraftRecord {
    const draft = makeDefaultDraft(seed)
    let targetKey = draft.targetKey
    let modelId = draft.modelId
    let selection: DraftSelection = targetKey ? 'explicit' : 'auto'
    // Remembered only after an explicit direct OpenCode Go pick; applies to
    // truly new empty drafts only and only while the direct Go target is
    // actually available/enabled.
    if (
      allowRemembered &&
      !targetKey &&
      this.state.openCodeGoPreferred &&
      !draftHasContent(draft)
    ) {
      const preferredOpenCode = findOpenCodeGoTarget(this.state.targets, this.state.modelCatalog)
      if (preferredOpenCode) {
        targetKey = targetKeyOf(preferredOpenCode)
        modelId = modelId ?? preferredOpenCode.defaultModelId ?? null
        selection = 'explicit'
      }
    }
    const resolvedDraft: DraftState =
      targetKey === draft.targetKey && modelId === draft.modelId
        ? draft
        : { ...draft, targetKey, modelId }
    const seedRecord = seed as DraftRecord | undefined
    const body = resolvedDraft.body ?? ''
    const hasSeedProjectScope = Boolean(
      seed &&
        (Object.prototype.hasOwnProperty.call(seed, 'projectIds') ||
          Object.prototype.hasOwnProperty.call(seed, 'projectId')),
    )
    return {
      ...withDraftSelection(resolvedDraft, selection),
      projectScopeKnown: hasSeedProjectScope,
      skillBindings: filterActiveSkillBindings(
        normalizeSkillBindings(seedRecord?.skillBindings),
        body,
      ),
    }
  }

  /**
   * Seed a draft for a real conversation from that conversation's own last
   * user turn. Never reads another conversation, global preference, or the
   * conversation's full member list.
   */
  private makeConversationDraft(key: string): DraftRecord {
    const projection = this.state.projections[key]
    const restored = restoredConversationTurn(projection)
    if (!restored.targetKey) {
      return { ...this.makeDraftRecord(undefined, false), projectScopeKnown: false }
    }
    return {
      ...this.makeDraftRecord(
        {
          targetKey: restored.targetKey,
          modelId: restored.modelId ?? null,
          ...(restored.route ? { route: restored.route } : {}),
          ...(restored.intent ? { intent: restored.intent } : {}),
          projectIds: restored.projectIds,
        },
        false,
      ),
      projectScopeKnown: restored.projectScopeKnown,
    }
  }

  /**
   * Seed a branch tab draft from the copied user turn at or before the branch
   * point. "编辑并重发" keeps the original message body prefilled; a plain
   * branch keeps the draft body empty. Never sends automatically.
   */
  private makeBranchDraft(
    sourceProjection: ConversationProjection | null,
    members: Array<{ projectId: string }>,
    throughSeq: number,
    editResend: boolean,
  ): DraftRecord {
    const items = (sourceProjection?.items ?? [])
      .filter((item) => item.seq <= throughSeq)
      .toSorted((left, right) => left.seq - right.seq)
    let userItem: WorkConversationItem | null = null
    for (let index = items.length - 1; index >= 0; index -= 1) {
      const item = items[index]!
      if (item.sourceType === 'studio_user' || item.sourceType === 'user_input') {
        userItem = item
        break
      }
    }
    const payload = payloadRecord(userItem?.payload)
    const rawTarget = payloadRecord(payload.target)
    const targetKind = typeof rawTarget.kind === 'string' ? rawTarget.kind.trim() : ''
    const targetId = typeof rawTarget.id === 'string' ? rawTarget.id.trim() : ''
    const targetVersion =
      typeof rawTarget.version === 'number' && Number.isFinite(rawTarget.version)
        ? rawTarget.version
        : 1
    const targetKey = targetKind && targetId ? `${targetKind}:${targetId}:${targetVersion}` : null
    const modelId =
      typeof payload.modelId === 'string' && payload.modelId.trim() ? payload.modelId.trim() : null
    const intentRaw = typeof payload.intent === 'string' ? payload.intent : ''
    const intent: DraftState['intent'] = intentRaw === 'plan' ? 'plan' : 'ask'
    const contextRecord = payloadRecord(payload.context)
    const contextMode: DraftState['contextMode'] =
      contextRecord.mode === 'thread' ||
      contextRecord.mode === 'latest' ||
      contextRecord.mode === 'fresh' ||
      contextRecord.mode === 'anchor'
        ? contextRecord.mode
        : 'thread'
    const reasoningRaw = typeof payload.reasoningEffort === 'string' ? payload.reasoningEffort : ''
    const reasoningEffort: DraftState['reasoningEffort'] =
      normalizeReasoningEffortChoice(reasoningRaw)
    const memberIds = new Set(members.map((member) => member.projectId))
    const rawProjectIds = Array.isArray(payload.projectIds) ? payload.projectIds : null
    const projectIds = rawProjectIds
      ? Array.from(
          new Set(
            rawProjectIds.filter(
              (entry): entry is string => typeof entry === 'string' && memberIds.has(entry),
            ),
          ),
        )
      : []
    const body = editResend ? userItem?.body ?? '' : ''
    const record = this.makeDraftRecord(
      {
        body,
        targetKey,
        modelId,
        reasoningEffort,
        route: 'reply',
        intent,
        timing: 'auto',
        projectIds,
        contextMode,
        attachments: [],
        skillBindings: [],
      },
      false,
    )
    return {
      ...record,
      body,
      projectScopeKnown: rawProjectIds !== null,
    }
  }

  private resolveEffectiveTarget(
    draft: DraftRecord,
    conversationId: string | null,
  ) {
    return resolveTargetSelection({
      targets: this.state.targets,
      catalog: this.state.modelCatalog,
      draft,
      projection: conversationId ? this.state.projections[conversationId] ?? null : null,
      isDraft: !conversationId,
    })
  }

  private buildInput(
    draft: DraftRecord,
    body: string,
    target: StudioTarget,
    targetAttemptId?: string,
  ): StudioInput {
    const route = draft.route === 'task' && isTargetTaskCapable(target) ? 'task' : 'reply'
    const selectedModelId = target.kind === 'model' ? null : (draft.modelId ?? target.defaultModelId ?? null)
    const selected: StudioSelectedTarget = {
      kind: target.kind,
      id: target.id,
      version: target.version,
      ...(selectedModelId ? { modelId: selectedModelId } : {}),
    }
    const clientId = newClientKey('studio-client')
    const skillBindings = payloadSkillBindings(draft.skillBindings, body)
    const timing = draft.timing ?? 'auto'
    const reasoningModel =
      selectedModelId
        ? target.models.find((model) => model.id === selectedModelId)
        : target.kind === 'model'
          ? (target.models.find((model) => model.id === target.defaultModelId) ??
            target.models[0])
          : undefined
    const selectedReasoningOptions =
      reasoningModel?.reasoningOptions ?? target.reasoningOptions ?? []
    const reasoningEffort =
      draft.reasoningEffort &&
      draft.reasoningEffort !== 'auto' &&
      selectedReasoningOptions.includes(draft.reasoningEffort)
        ? draft.reasoningEffort
        : undefined
    const input: StudioInput = {
      clientId,
      body,
      target: selected,
      projectIds: route === 'task' ? draft.projectIds : draft.projectIds,
      route,
      intent: route === 'reply'
        ? (draft.intent === 'plan' ? 'plan' : 'ask')
        : (['auto', 'inspect', 'plan'].includes(draft.intent) ? draft.intent : 'auto'),
      timing,
      ...(timing === 'steer' && targetAttemptId ? { targetAttemptId } : {}),
      context: { mode: draft.contextMode },
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(skillBindings.length ? { skillBindings } : {}),
    }
    // clientId is generated per call; the idempotency key protects retries.
    return input
  }

  boot = async (): Promise<void> => {
    if (this.bootPromise) return this.bootPromise
    this.bootPromise = (async () => {
      const prefs = readPrefs()
      const theme = getResolvedTheme()
      this.set({
        booting: true,
        bootError: null,
        theme,
        openCodeGoPreferred: prefs.openCodeGoPreferred === true,
        ...(prefs.fontScale ? { fontScale: prefs.fontScale } : {}),
        ...(typeof prefs.navWidth === 'number' && prefs.navWidth > 0 ? { navWidth: prefs.navWidth } : {}),
        ...(typeof prefs.benchWidth === 'number' && prefs.benchWidth > 0 ? { benchWidth: prefs.benchWidth } : {}),
        ...(typeof prefs.navOpen === 'boolean' ? { navOpen: prefs.navOpen } : {}),
        ...(typeof prefs.benchOpen === 'boolean' ? { benchOpen: prefs.benchOpen } : {}),
        ...(prefs.benchTab ? { benchTab: prefs.benchTab } : {}),
      })
      this.applyThemeDom(this.state.theme)
      try {
        const approvalsToken = ++this.pendingToolCallsSeq
        const approvalsPromise = listStudioToolApprovals()
          .then((result) => ({
            items: Array.isArray(result?.items) ? result.items : [],
            error: null as string | null,
          }))
          .catch((error: unknown) => ({
            items: null as StudioToolApprovalItem[] | null,
            error: errorText(error),
          }))
        const [bootstrap, capabilities, targets, conversations, models, approvals] =
          await Promise.all([
            getBootstrap(),
            getStudioCapabilities().catch(() => null),
            listStudioTargets({ limit: 100 }).catch(() => ({
              catalogRevision: 0,
              items: [],
              nextCursor: null,
            })),
            listConversations({ limit: 60 }).catch(() => ({ items: [], nextCursor: null })),
            listStudioModels().catch(() => ({ items: [] })),
            approvalsPromise,
          ])
        const resolvedTargets = targets.items.length
          ? targets.items
          : []
        this.set({
          booted: false,
          booting: false,
          bootError: null,
          projects: bootstrap.projects ?? [],
          agents: bootstrap.agents ?? [],
          spaces: bootstrap.spaces ?? [],
          capabilities: capabilities ?? null,
          targets: resolvedTargets,
          modelCatalog: buildModelCatalog(models.items ?? []),
          catalogRevision: targets.catalogRevision ?? 0,
          conversations: conversations.items ?? [],
          online: true,
          ...(this.pendingToolCallsSeq === approvalsToken
            ? {
                pendingToolCalls: approvals.items ?? this.state.pendingToolCalls,
                pendingToolCallsError: approvals.error,
                pendingToolCallsLoading: false,
              }
            : {}),
        })
        this.reconcileLegacyDrafts()
        this.ensureEvents()
        this.ensurePolling()
        this.bindHash()
        // Older drafts have no closedAt marker and retain their original startup behavior.
        const persistedDraftKeys = contentDraftKeys(this.state.drafts).filter((key) => !this.state.drafts[key].closedAt)
        const initialRoute = parseStudioHash(window.location.hash)
        if (initialRoute.known && initialRoute.page !== 'conversation') {
          if (persistedDraftKeys.length) {
            const active = persistedDraftKeys[persistedDraftKeys.length - 1]!
            this.set({ tabs: persistedDraftKeys, activeTab: active })
          }
          this.applyHash()
          this.set({ booted: true })
          return
        }
        // Resolve the initial tab before flipping `booted` so the shell mounts
        // once with its final session (and plays `enterSurface()` once).
        let opening: Promise<void> | null = null
        if (initialRoute.page === 'conversation' && initialRoute.conversationId) {
          const conversationId = initialRoute.conversationId
          const initialTabs = persistedDraftKeys.length
            ? [conversationId, ...persistedDraftKeys.filter((key) => key !== conversationId)]
            : this.state.tabs
          if (persistedDraftKeys.length) {
            this.set({ tabs: initialTabs, activeTab: conversationId })
          }
          opening = this.openConversation(conversationId, true)
        } else if (persistedDraftKeys.length) {
          const active = persistedDraftKeys[persistedDraftKeys.length - 1]!
          this.set({
            tabs: persistedDraftKeys,
            activeTab: active,
            page: 'conversation',
            newConversationView: 'chat',
          })
          this.setHash('#/conversations', true)
        } else if (this.state.conversations.length) {
          opening = this.openConversation(this.state.conversations[0].conversation.id, true)
        } else {
          this.newDraft({}, true)
        }
        // Await the initial projection so the shell's first render (and its
        // enterSurface animation) targets the real conversation, not a loader.
        if (opening) await opening
        this.applyHash()
        this.set({ booted: true })
      } catch (error) {
        this.set({
          booting: false,
          bootError: errorText(error),
          booted: false,
        })
        this.bootPromise = null
      }
    })()
    return this.bootPromise
  }

  private reconcileLegacyDrafts(): void {
    if (this.legacyDraftsChecked) return
    const targets = this.state.targets
    if (!targets.length) return
    this.legacyDraftsChecked = true
    const legacyDefault = pickDefaultTarget(
      targets.filter((target) => !isOpenCodeGoTarget(target, this.state.modelCatalog)),
    )
    if (!legacyDefault) return
    let changed = false
    const drafts: Record<string, DraftRecord> = { ...this.state.drafts }
    for (const [key, rawDraft] of Object.entries(drafts)) {
      const draft = rawDraft as DraftRecord
      if (draft.selection !== 'legacy') continue
      if (!draft.targetKey) {
        if (draftHasContent(draft)) {
          drafts[key] = {
            ...draft,
            targetKey: targetKeyOf(legacyDefault),
            selection: 'pinned',
          }
        } else {
          drafts[key] = { ...draft, selection: 'auto' }
        }
        changed = true
      } else {
        drafts[key] = { ...draft, selection: 'explicit' }
        changed = true
      }
    }
    if (changed) {
      this.set({ drafts })
      writeDrafts(drafts)
    }
  }

  private applyThemeDom(theme: StudioTheme): void {
    if (typeof document !== 'undefined') document.documentElement.dataset.theme = theme
    try {
      window.localStorage.setItem('relay.theme', theme)
    } catch {
      // ignore
    }
  }

  private syncThemePreference = (): void => {
    const theme = getResolvedTheme()
    if (theme !== this.state.theme) this.set({ theme })
    this.applyThemeDom(theme)
    writePrefs(this.state)
  }

  refreshConversations = async (): Promise<void> => {
    try {
      const result = await listConversations({ limit: 60 })
      this.set({ conversations: result.items ?? [] })
    } catch {
      // keep previous data
    }
  }

  refreshProjects = async (registered?: Project): Promise<void> => {
    if (registered && !this.state.projects.some((project) => project.id === registered.id)) {
      this.set({ projects: [...this.state.projects, registered] })
    }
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
    const token = ++this.targetsRefreshSeq
    try {
      const [result, models] = await Promise.all([
        listStudioTargets({ limit: 100 }).catch(() => null),
        listStudioModels().catch(() => null),
      ])
      if (token !== this.targetsRefreshSeq) return
      if (!result && !models) return
      const previousTargets = this.state.targets
      const previousCatalog = this.state.modelCatalog
      const nextTargets = result ? result.items ?? [] : previousTargets
      const nextCatalog = models ? buildModelCatalog(models.items ?? []) : previousCatalog
      // Existing drafts with content always stay on the target they were typed
      // against; only brand-new empty drafts follow the new catalog default.
      const preferredBefore = previousTargets.length
        ? pickPreferredTarget(previousTargets, previousCatalog)
        : null
      let draftedPinned = false
      const drafts: Record<string, DraftRecord> = { ...this.state.drafts }
      for (const [key, rawDraft] of Object.entries(drafts)) {
        const draft = rawDraft as DraftRecord
        if (
          draft.selection === 'auto' &&
          !draft.targetKey &&
          draftHasContent(draft) &&
          preferredBefore
        ) {
          drafts[key] = {
            ...draft,
            targetKey: targetKeyOf(preferredBefore),
            selection: 'pinned',
          }
          draftedPinned = true
        }
      }
      this.set({
        ...(result
          ? {
              targets: nextTargets,
              catalogRevision: result.catalogRevision ?? this.state.catalogRevision,
            }
          : {}),
        modelCatalog: nextCatalog,
        ...(draftedPinned ? { drafts } : {}),
      })
      if (draftedPinned) writeDrafts(drafts)
      this.reconcileLegacyDrafts()
    } catch {
      // keep previous
    }
  }

  refreshProjection = async (conversationId?: string): Promise<ConversationProjection | null> => {
    const cid = conversationId ?? this.activeConversationId()
    if (!cid) return null
    const replayCursor =
      this.state.replayAt !== null && cid === this.activeConversationId()
        ? this.state.replayAt
        : null
    const token = (this.projectionSeq.get(cid) ?? 0) + 1
    this.projectionSeq.set(cid, token)
    const startedEpoch = this.projectionEventEpoch.get(cid) ?? 0
    this.set((state) => ({ projectionLoading: { ...state.projectionLoading, [cid]: true } }))
    try {
      const replayView =
        replayCursor !== null
          ? await getConversationCollaboration(cid, replayCursor)
          : null
      const projection = replayView
        ? replayView.projection
        : await getConversationProjection(cid)
      if (this.projectionSeq.get(cid) !== token) {
        return this.state.projections[cid] ?? projection
      }
      const current = this.state.projections[cid]
      const currentEpoch = this.projectionEventEpoch.get(cid) ?? 0
      const next = replayView
        ? projection
        : current && currentEpoch !== startedEpoch
          ? mergeProjectionPreservingRecent(current, projection)
          : projection
      this.set((state) => ({
        projections: { ...state.projections, [cid]: next },
        projectionLoading: { ...state.projectionLoading, [cid]: false },
      }))
      if (current && currentEpoch !== startedEpoch) {
        this.scheduleRefresh(cid, 90)
      }
      return next
    } catch (error) {
      if (this.projectionSeq.get(cid) === token) {
        this.set((state) => ({ projectionLoading: { ...state.projectionLoading, [cid]: false } }))
      }
      if (
        this.projectionSeq.get(cid) === token &&
        error instanceof ApiClientError &&
        error.status === 404
      ) {
        const tabs = this.state.tabs.filter((tab) => tab !== cid)
        const wasActive = this.state.activeTab === cid
        const nextActive = wasActive
          ? tabs.find((tab) => this.state.projections[tab] || isDraftKey(tab)) ?? tabs[0] ?? null
          : this.state.activeTab
        this.set({
          tabs,
          activeTab: nextActive,
          ...(wasActive && !nextActive ? { page: 'conversation' as const } : {}),
        })
        if (wasActive && !nextActive) {
          this.newDraft({}, true)
        } else if (wasActive && nextActive) {
          if (isDraftKey(nextActive)) this.setHash('#/conversations', true)
          else this.setHash(`#/conversations/${encodeURIComponent(nextActive)}`, true)
        }
        this.pushToast('会话不存在', '可能已被删除或取消，已关闭该页签。', 'warn')
      }
      return null
    }
  }

  openConversation = async (conversationId: string, replaceHash = false): Promise<void> => {
    const current = this.state.tabs
    const tabs = current.includes(conversationId) ? current : [...current, conversationId]
    const previous = this.activeConversationId()
    const listed = this.state.conversations.find((item) => item.conversation.id === conversationId) ?? null
    const identity = conversationTargetIdentity(listed, this.state.projections[conversationId])
    const profileTarget = identity?.kind === 'bot' || identity?.kind === 'agent'
    this.set({
      tabs,
      activeTab: conversationId,
      page: 'conversation',
      ...(profileTarget && previous !== conversationId ? this.defaultBench(true) : {}),
      ...(previous !== conversationId ? { replayAt: null } : {}),
    })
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
    let profileDraftTarget = false
    if (seed?.targetKey !== undefined) {
      const picked = seed.targetKey != null ? findTarget(this.state.targets, seed.targetKey) : null
      profileDraftTarget = picked?.kind === 'bot' || picked?.kind === 'agent'
      const preferredOpenCode = Boolean(
        picked && isOpenCodeGoTarget(picked, this.state.modelCatalog),
      )
      if (preferredOpenCode !== this.state.openCodeGoPreferred) {
        this.set({ openCodeGoPreferred: preferredOpenCode })
        writePrefs(this.state)
      }
    }
    const initial = this.state.drafts['draft:new']
    const existingInitial = initial && !initial.closedAt
    const key = existingInitial && !this.state.tabs.includes('draft:new') ? 'draft:new' : `draft:${newClientKey('d')}`
    const existingDraft = this.state.drafts[key] as DraftRecord | undefined
    if (existingDraft) {
      if (seed) {
        const merged: DraftRecord = {
          ...existingDraft,
          ...seed,
          projectIds: seed.projectId ? [seed.projectId] : seed.projectIds ?? existingDraft.projectIds,
          selection:
            seed.targetKey !== undefined
              ? 'explicit'
              : existingDraft.selection ?? (existingDraft.targetKey ? 'explicit' : 'auto'),
          ...(seed.projectIds !== undefined || seed.projectId !== undefined
            ? { projectScopeKnown: true }
            : {}),
        }
        const seedRecord = seed as DraftRecord | undefined
        const skillBindings = filterActiveSkillBindings(
          normalizeSkillBindings(seedRecord?.skillBindings ?? merged.skillBindings),
          merged.body,
        )
        this.setDraft(key, { ...merged, skillBindings })
      }
    } else {
      this.setDraft(key, this.makeDraftRecord(seed))
    }
    const tabs = this.state.tabs.includes(key) ? this.state.tabs : [...this.state.tabs, key]
    this.set({
      tabs,
      activeTab: key,
      page: 'conversation',
      replayAt: null,
      newConversationView: 'chat',
      ...this.defaultBench(profileDraftTarget),
    })
    writePrefs(this.state)
    this.setHash('#/conversations', replaceHash)
    return key
  }

  setActiveTab = (key: string): void => {
    if (isDraftKey(key)) {
      const tabs = this.state.tabs.includes(key) ? this.state.tabs : [...this.state.tabs, key]
      const draft = this.state.drafts[key]
      if (!draft) this.setDraft(key, this.makeDraftRecord())
      else if (draft.closedAt) this.setDraft(key, { ...draft, closedAt: undefined }, true)
      this.set({ tabs, activeTab: key, page: 'conversation', replayAt: null })
      this.setHash('#/conversations')
    } else {
      void this.openConversation(key)
    }
  }

  closeTab = (key: string): void => {
    if (!this.state.tabs.includes(key)) return
    for (const item of this.state.projections[key]?.items ?? []) this.expandedMessages.delete(item.id)
    if (isDraftKey(key)) {
      const draft = this.state.drafts[key]
      if (draftHasContent(draft)) {
        const persisted = this.setDraft(key, { ...draft, closedAt: Date.now() }, true)
        this.pushToast(
          persisted ? '草稿已收起' : '草稿仅保留在当前窗口',
          persisted ? '可在标签菜单或快捷搜索中找回。' : '本地存储不可用，请在退出前保留副本。',
          persisted ? 'info' : 'warn',
          { label: '撤销', onClick: () => {
            if (this.state.drafts[key]?.closedAt) this.setActiveTab(key)
          } },
        )
      } else {
        this.removeDraft(key)
      }
    } else {
      this.editorBuffers.closeConversation(key)
      const count = this.editorBuffers.getDirtyCount(key)
      if (count) {
        this.pushToast(`已保留 ${count} 个未保存文件`, '重新打开会话可继续编辑。', 'info', {
          label: '返回编辑器',
          onClick: () => {
            const [buffer] = this.editorBuffers.unsaved(key)
            if (buffer) this.revealEditorFile(buffer)
          },
        })
      }
    }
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
  }

  setPage = (page: StudioPage): void => {
    this.set({ page, quickSwitchOpen: false, pendingOpen: false })
  }

  openPage = (page: StudioPage, hash?: string): void => {
    const targetHash = hash ?? studioHashFor(page)
    const route = parseStudioHash(targetHash)
    const nextPage = route.known ? route.page : page
    this.set({
      page: nextPage,
      quickSwitchOpen: false,
      pendingOpen: false,
      ...(nextPage === 'fleet' || nextPage === 'workspaces' || nextPage === 'agents' || nextPage === 'collab'
        ? {
            fleetWorkspaceId: route.workspaceId ?? null,
            agentSessionId: route.sessionId ?? null,
            collabRunId: route.runId ?? null,
          }
        : {}),
      ...(nextPage === 'settings' ? { settingsSection: route.settingsSection ?? 'look' } : {}),
    })
    this.setHash(targetHash)
  }

  openWorkspace = (workspaceId: string | null): void => {
    this.openPage('workspaces', studioHashFor('workspaces', { workspaceId }))
  }

  openAgentSession = (sessionId: string | null): void => {
    this.openPage('agents', studioHashFor('agents', { sessionId }))
  }

  openCollabRun = (runId: string | null): void => {
    this.openPage('collab', studioHashFor('collab', { runId }))
  }

  closePage = (): void => {
    const active = this.state.activeTab
    if (!active) {
      // Direct page deep link (e.g. #/settings) booted without a tab; closing
      // the page should land on a fresh session, not an empty desk placeholder.
      this.newDraft({}, true)
      return
    }
    this.set({ page: 'conversation' })
    if (!isDraftKey(active)) this.setHash(`#/conversations/${encodeURIComponent(active)}`)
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
    const stored = this.state.drafts[key] as DraftRecord | undefined
    const current =
      stored ?? (isDraftKey(key) ? this.makeDraftRecord() : this.makeConversationDraft(key))
    const patchRecord = patch as DraftRecord
    if (patch.targetKey !== undefined) {
      const picked =
        patch.targetKey != null ? findTarget(this.state.targets, patch.targetKey) : null
      const preferredOpenCode = Boolean(
        picked && isOpenCodeGoTarget(picked, this.state.modelCatalog),
      )
      if (preferredOpenCode !== this.state.openCodeGoPreferred) {
        this.set({ openCodeGoPreferred: preferredOpenCode })
        writePrefs(this.state)
      }
    }
    const next: DraftRecord = {
      ...current,
      ...patch,
      selection:
        patch.targetKey !== undefined
          ? 'explicit'
          : current.selection ?? (current.targetKey ? 'explicit' : 'auto'),
    }
    if (patch.projectIds !== undefined) {
      next.projectScopeKnown = true
    }
    if (patchRecord.skillBindings !== undefined) {
      next.skillBindings = normalizeSkillBindings(patchRecord.skillBindings)
    }
    // Drop bindings once their complete inserted command text is edited away.
    if (Array.isArray(next.skillBindings)) {
      next.skillBindings = filterActiveSkillBindings(next.skillBindings, next.body)
    }
    // Once a draft has content, pin its current target so a later catalog
    // update (e.g. importing a real provider model) never silently reroutes
    // existing demo text to an external service.
    if ((next.selection === 'auto' || !next.selection) && !next.targetKey && draftHasContent(next)) {
      const preferred = pickPreferredTarget(this.state.targets, this.state.modelCatalog)
      if (preferred) {
        next.targetKey = targetKeyOf(preferred)
        next.selection = 'pinned'
      }
    }
    this.setDraft(key, next)
  }

  clearDraft = (key: string): void => {
    const stored = this.state.drafts[key] as DraftRecord | undefined
    const current =
      stored ?? (isDraftKey(key) ? this.makeDraftRecord() : this.makeConversationDraft(key))
    this.setDraft(key, { ...current, body: '', attachments: [], skillBindings: [] })
  }

  /**
   * Add locally-created files (for example annotated PNGs) to the draft for
   * `key`. Images are accepted regardless of the selected model's vision
   * capability so the composer's normal validation explains why they cannot
   * be sent; existing conversation drafts upload immediately through the same
   * idempotent attachment pipeline used by composer attachments.
   */
  addDraftFiles = (
    key: string,
    files: File[],
    options: { appendBody?: string } = {},
  ): StudioDraftAttachment[] => {
    if (!key || files.length === 0) return []
    const stored = this.state.drafts[key] as DraftRecord | undefined
    const current =
      stored ?? (isDraftKey(key) ? this.makeDraftRecord() : this.makeConversationDraft(key))
    const existing = (current.attachments ?? []) as StudioDraftAttachment[]
    const result = selectAttachmentFiles({
      files,
      existing,
      textOnly: false,
      maxCount: Math.max(
        1,
        this.state.capabilities?.limits?.attachments ?? MAX_ATTACHMENT_COUNT,
      ),
      imagePolicy: {
        allowed: true,
        maxBytes: MAX_ATTACHMENT_BYTES,
      },
    })
    if (result.issues.length) {
      this.pushToast(
        '附件未添加',
        result.issues.map((issue) => `${issue.name}：${issue.reason}`).join('；'),
        'warn',
      )
    }
    if (result.acceptedCount === 0) return []
    const accepted = result.attachments.slice(existing.length)
    const append = (options.appendBody ?? '').trim()
    const nextBody = append ? appendAnnotationNotes(current.body ?? '', append) : current.body
    this.updateDraft(key, {
      attachments: result.attachments,
      ...(append ? { body: nextBody } : {}),
    })
    if (!isDraftKey(key)) {
      void this.uploadAddedAttachments(key, accepted)
    }
    return accepted
  }

  private uploadAddedAttachments = async (
    conversationId: string,
    attachments: StudioDraftAttachment[],
  ): Promise<void> => {
    try {
      await uploadDraftAttachments({
        conversationId,
        attachments: attachments.map((attachment) => ({ ...attachment })),
        onProgress: (next) => {
          const latest = this.state.drafts[conversationId] as DraftRecord | undefined
          if (!latest) return
          const byId = new Map(next.map((attachment) => [attachment.id, attachment]))
          const merged = ((latest.attachments ?? []) as StudioDraftAttachment[]).map(
            (attachment) => byId.get(attachment.id) ?? attachment,
          )
          this.updateDraft(conversationId, { attachments: merged })
        },
      })
    } catch (error) {
      this.pushToast('附件上传失败', errorText(error), 'error')
    }
  }

  private markGenerationStopping(cid: string, generationId: string): void {
    this.projectionEventEpoch.set(
      cid,
      (this.projectionEventEpoch.get(cid) ?? 0) + 1,
    )
    this.set((state) => {
      const current = state.projections[cid]
      if (!current?.studio) return {}
      const mark = (generation: StudioGeneration | null) =>
        generation && generation.id === generationId
          ? { ...generation, state: 'stopping' as const, revision: generation.revision + 1 }
          : generation
      const activeGeneration = mark(current.studio.activeGeneration)
      const latestGeneration = mark(current.studio.latestGeneration)
      const items = (current.items ?? []).map((item) => {
        if (item.sourceType !== 'studio_reply' || item.sourceId !== generationId) return item
        const payload = payloadRecord(item.payload)
        if (payload.state !== 'queued' && payload.state !== 'streaming') return item
        return {
          ...item,
          itemRevision: item.itemRevision + 1,
          updatedAt: new Date().toISOString(),
          payload: { ...item.payload, state: 'stopping' },
        }
      })
      return {
        projections: {
          ...state.projections,
          [cid]: {
            ...current,
            items,
            studio: { ...current.studio, activeGeneration, latestGeneration },
          },
        },
      }
    })
  }

  send = async (key: string, body?: string, overrides?: SendOverrides): Promise<boolean> => {
    if (this.state.sending) return false
    // Capture the immutable revision before any asynchronous lookup. The composer
    // may be unmounted and reopened while this request is still in flight.
    const sendingDraft = overrides?.onQueueError ? null : this.state.drafts[key] ?? null
    this.set({ sending: true, sendingDraft, lastError: null })
    try {
      return await this.submitInput(key, body, overrides)
    } finally {
      this.set({ sending: false, sendingDraft: null })
    }
  }

  private async submitInput(key: string, body?: string, overrides?: SendOverrides): Promise<boolean> {
    const isDraft = isDraftKey(key)
    const { targetAttemptId, onQueueError, ...draftOverrides } = overrides ?? {}
    const warn = (title: string, message: string, tone: 'warn' | 'error' = 'warn'): false => {
      if (onQueueError) {
        onQueueError(message)
      } else if (this.state.activeTab === key && this.state.page === 'conversation') {
        this.set({ lastError: message })
      } else {
        this.pushToast(title, message, tone)
      }
      return false
    }
    const currentDraft: DraftRecord = {
      ...(this.state.drafts[key] ??
        (isDraft ? this.makeDraftRecord() : this.makeConversationDraft(key))),
      ...draftOverrides,
    } as DraftRecord
    const text = (body ?? currentDraft.body).trim()
    const draftAttachments = (currentDraft.attachments ?? []) as StudioDraftAttachment[]
    if (!text && draftAttachments.length === 0) {
      return warn('还没有内容', '先写下要发送的消息。')
    }
    const conversationId = isDraft ? null : key
    if (!isDraft && !this.state.projections[key]) {
      await this.refreshProjection(key)
    }
    if (!isDraft) {
      const projection = this.state.projections[key]
      if (projection) {
        const memberIds = new Set(projection.members.map((member) => member.projectId))
        const missing = Array.from(new Set(currentDraft.projectIds ?? [])).filter(
          (projectId) => projectId && !memberIds.has(projectId),
        )
        if (missing.length) {
          const message =
            '所选项目尚未加入当前会话，请先在“项目范围”中点击“应用范围”将其加入会话后再发送。'
          return warn('项目尚未加入会话', message)
        }
      }
    }
    const resolution = this.resolveEffectiveTarget(currentDraft, conversationId)
    if (resolution.unavailable) {
      return warn('原目标已停用或不可用', resolution.unavailableReason)
    }
    const resolvedTarget = resolution.target
    if (!resolvedTarget) {
      return warn('没有可用目标', '请先在设置中配置模型或 Agent。')
    }
    const targetAvailability = targetAvailabilityInfo(resolvedTarget)
    if (
      currentDraft.route === 'task' &&
      resolvedTarget.routes.includes('task') &&
      targetAvailability.unavailable
    ) {
      const message = `${targetAvailability.label}：${targetAvailability.reason}；原草稿与工程任务意图已保留，已阻止发送。请先点击“切换为普通回复”后再发送。`
      return warn('工程任务不可用', message)
    }
    const effectiveRoute: 'reply' | 'task' =
      currentDraft.route === 'task' && isTargetTaskCapable(resolvedTarget) ? 'task' : 'reply'
    if (overrides?.timing === 'steer' || targetAttemptId) {
      if (overrides?.timing !== 'steer' || !targetAttemptId || effectiveRoute !== 'task') {
        const message =
          'Ctrl/Cmd+Enter 插话仅支持工程任务进行中且已选择工程任务路线；当前未发送。'
        return warn('不支持插话', message)
      }
    }
    const modelsForSend =
      resolvedTarget.kind !== 'team' ? resolvedTarget.models ?? [] : []
    const selectedModelForSend =
      modelsForSend.find((model) => model.id === currentDraft.modelId) ??
      modelsForSend.find((model) => model.id === resolvedTarget.defaultModelId) ??
      modelsForSend[0] ??
      null
    const imageSupport = imageSupportForModel({
      isOpenCodeGo: targetUsesOpenCodeGoSource(
        resolvedTarget,
        this.state.modelCatalog,
        currentDraft.modelId ?? null,
      ),
      modelMimeTypes: selectedModelForSend?.mimeTypes,
      modelMaxBytes: selectedModelForSend?.maxBytes,
      visionEnabled: this.state.capabilities?.features?.visionInput !== false,
      modelName: selectedModelForSend?.name ?? resolvedTarget.name,
    })
    const attachmentCheck = validateAttachmentSend({
      body: text,
      attachments: draftAttachments,
      imageSupport,
      route: effectiveRoute,
    })
    if (!attachmentCheck.hasContent) {
      return warn('还没有内容', attachmentCheck.reason || '先写下要发送的消息。')
    }
    if (!attachmentCheck.ok) {
      const message = attachmentCheck.reason || '附件不能随当前模型发送。'
      return warn(attachmentCheck.hasImages ? '图片附件无法发送' : '附件无法发送', message)
    }
    const input = this.buildInput(
      { ...currentDraft, body: text },
      text,
      resolvedTarget,
      targetAttemptId,
    )
    const syncDraftAttachments = (next: StudioDraftAttachment[]) => {
      const latest = this.state.drafts[key] as DraftRecord | undefined
      if (latest) {
        const byId = new Map(next.map((attachment) => [attachment.id, attachment]))
        const attachments = latest.attachments.map((item) => byId.get(item.id) ?? item)
        this.setDraft(key, { ...latest, attachments }, true)
      }
    }
    const draftAfterSend = (): DraftRecord => {
      const latest = this.state.drafts[key] as DraftRecord | undefined
      const sentIds = new Set(draftAttachments.map((item) => item.id))
      const attachments = (latest?.attachments ?? []).filter((item) => !sentIds.has(item.id))
      if (latest && latest !== this.state.sendingDraft) return { ...latest, attachments }
      return {
        ...currentDraft,
        body: '',
        attachments,
        skillBindings: [],
        targetKey: targetKeyOf(resolvedTarget),
        modelId: resolvedTarget.kind === 'team'
          ? null
          : currentDraft.modelId ?? resolvedTarget.defaultModelId ?? null,
        route: input.route,
        intent: input.intent ?? currentDraft.intent,
        projectIds: input.projectIds,
        projectScopeKnown: true,
        selection: 'explicit',
      }
    }
    const initialPermission = isDraft ? currentDraft.initialPermission : undefined
    const fingerprint = JSON.stringify({
      key,
      initialPermission,
      body: text,
      target: input.target,
      route: input.route,
      intent: input.intent,
      timing: input.timing,
      projectIds: input.projectIds,
      context: input.context,
      reasoningEffort: input.reasoningEffort,
      skillBindings: input.skillBindings ?? [],
      // Local attachment ids/keys are stable across upload retries; never key
      // retry idempotency off volatile upload progress.
      attachments: draftAttachments.map((attachment) => ({
        id: attachment.id,
        key: attachment.idempotencyKey ?? attachment.id,
      })),
    })
    let pending = this.pendingRequests.get(fingerprint)
    if (!pending) {
      pending = { key: newClientKey('studio-input'), clientId: input.clientId }
      this.pendingRequests.set(fingerprint, pending)
    }
    input.clientId = pending.clientId
    try {
      if (isDraft) {
        const creation = {
          ...(input.projectIds.length ? { projectIds: input.projectIds } : {}),
          ...(initialPermission ? { initialPermission } : {}),
        }
        let newId: string
        if (draftAttachments.length > 0) {
          // Attachments need a conversation id before upload. Reuse the empty
          // conversation created by an earlier failed attempt so retries never
          // duplicate conversations or re-upload ready files.
          let targetConversationId =
            draftAttachments.find((attachment) => attachment.uploadConversationId)?.uploadConversationId ?? null
          let uploadAttachments = draftAttachments
          if (!targetConversationId) {
            const empty = await createStudioConversation(creation, pending.key)
            targetConversationId = empty.conversation.id
            uploadAttachments = draftAttachments.map((attachment) => ({
              ...attachment,
              uploadConversationId: targetConversationId!,
            }))
            syncDraftAttachments(uploadAttachments)
          }
          const uploaded = await uploadDraftAttachments({
            conversationId: targetConversationId,
            attachments: uploadAttachments,
            onProgress: syncDraftAttachments,
          })
          const inputWithAttachments: StudioInput = {
            ...input,
            ...(uploaded.attachmentIds.length ? { attachmentIds: uploaded.attachmentIds } : {}),
          }
          let projection = await getConversationProjection(targetConversationId)
          if (initialPermission && initialPermission !== projection.studio?.sessionPermission?.mode) {
            // An upload retry may reuse an empty conversation created before the user changed the permission.
            await updateStudioSessionPermission(targetConversationId, { mode: initialPermission })
          }
          let submitted = false
          for (let attempt = 0; attempt < 2 && !submitted; attempt += 1) {
            try {
              await submitStudioInput(targetConversationId, {
                expectedConversationRevision: projection.conversation.revision,
                input: inputWithAttachments,
              }, pending.key)
              submitted = true
            } catch (error) {
              const staleVersion =
                error instanceof ApiClientError &&
                error.status === 409 &&
                error.code === 'VERSION_CONFLICT' &&
                attempt === 0
              if (!staleVersion) throw error
              projection = await getConversationProjection(targetConversationId)
            }
          }
          newId = targetConversationId
        } else {
          const result = await createStudioConversation({ ...creation, input }, pending.key)
          newId = result.conversation.id
        }
        this.pendingRequests.delete(fingerprint)
        const tabs = this.state.tabs.map((tab) => (tab === key ? newId : tab))
        const stillActive = this.state.activeTab === key
        const continueTyping = stillActive && this.state.page === 'conversation' &&
          typeof document !== 'undefined' && document.activeElement?.id === 'message'
        this.setDraft(newId, { ...draftAfterSend(), closedAt: undefined, initialPermission: undefined })
        this.removeDraft(key)
        this.set({ tabs: [...new Set(tabs)], ...(stillActive ? { activeTab: newId } : {}) })
        if (stillActive && this.state.page === 'conversation') {
          this.setHash(`#/conversations/${encodeURIComponent(newId)}`, true)
        }
        await Promise.all([this.refreshConversations(), this.refreshProjection(newId)])
        if (continueTyping) {
          window.requestAnimationFrame(() => {
            if (this.state.activeTab !== newId || this.state.page !== 'conversation') return
            if (document.activeElement !== document.body || document.querySelector('dialog[open]')) return
            if (window.getSelection()?.isCollapsed === false) return
            document.querySelector<HTMLTextAreaElement>('#message')?.focus({ preventScroll: true })
          })
        }
      } else {
        let projection = this.state.projections[key] ?? await this.refreshProjection(key)
        if (!projection) throw new Error('无法读取会话当前版本')
        const uploaded = draftAttachments.length
          ? await uploadDraftAttachments({
              conversationId: key,
              attachments: draftAttachments,
              onProgress: onQueueError ? undefined : syncDraftAttachments,
            })
          : null
        const inputWithAttachments: StudioInput = {
          ...input,
          ...(uploaded?.attachmentIds.length ? { attachmentIds: uploaded.attachmentIds } : {}),
        }
        let submitted = false
        for (let attempt = 0; attempt < 2 && !submitted; attempt += 1) {
          try {
            await submitStudioInput(key, {
              expectedConversationRevision: projection.conversation.revision,
              input: inputWithAttachments,
            }, pending.key)
            submitted = true
          } catch (error) {
            const staleVersion =
              error instanceof ApiClientError &&
              error.status === 409 &&
              error.code === 'VERSION_CONFLICT' &&
              attempt === 0
            if (!staleVersion) throw error
            projection = (await this.refreshProjection(key)) ?? projection
          }
        }
        this.pendingRequests.delete(fingerprint)
        if (!onQueueError) this.setDraft(key, draftAfterSend())
        await this.refreshProjection(key)
        void this.refreshConversations()
      }
      return true
    } catch (error) {
      const message = errorText(error)
      if (onQueueError) return warn('排队发送失败', message, 'error')
      const failedAttachment = this.state.drafts[key]?.attachments.some((item) =>
        item.state === 'error' && draftAttachments.some((sent) => sent.id === item.id),
      )
      if (failedAttachment && this.state.activeTab === key) return false
      const attachmentFailure =
        (error instanceof ApiClientError &&
          (error.code === 'ATTACHMENT_INVALID' || error.code === 'CAPABILITY_UNSUPPORTED')) ||
        /附件|文件/.test(message)
      const openCodeFailure =
        !attachmentFailure &&
        targetUsesOpenCodeGoSource(
          resolvedTarget,
          this.state.modelCatalog,
          currentDraft.modelId ?? null,
        )
      if (error instanceof ApiClientError && error.status === 409 && !attachmentFailure) {
        if (!isDraft) await this.refreshProjection(key)
        return warn('状态已更新', message)
      }
      return warn('发送失败', openCodeFailure ? appendOpenCodeFailureGuide(message, error) : message, 'error')
    }
  }

  branchConversation = async (
    conversationId: string,
    itemId: string,
    options: { editResend?: boolean } = {},
  ): Promise<string | null> => {
    const lockKey = `${conversationId}:${itemId}`
    if (this.branching.has(lockKey)) return null
    this.branching.add(lockKey)
    try {
      let sourceProjection: ConversationProjection | null =
        this.state.projections[conversationId] ?? null
      if (!sourceProjection) sourceProjection = await this.refreshProjection(conversationId)
      const result = await branchStudioConversation(
        conversationId,
        { itemId },
        newClientKey('studio-branch'),
      )
      const newId = result.conversation.id
      const draft = this.makeBranchDraft(
        sourceProjection,
        result.members,
        result.throughSeq,
        options.editResend === true,
      )
      this.setDraft(newId, draft)
      let newProjection: ConversationProjection | null = null
      try {
        newProjection = await getConversationProjection(newId)
      } catch {
        newProjection = null
      }
      const tabs = this.state.tabs.includes(newId) ? this.state.tabs : [...this.state.tabs, newId]
      this.set((state) => ({
        tabs,
        activeTab: newId,
        page: 'conversation',
        replayAt: null,
        lastError: null,
        projectionLoading: { ...state.projectionLoading, [newId]: false },
        ...(newProjection
          ? { projections: { ...state.projections, [newId]: newProjection } }
          : {}),
      }))
      this.setHash(`#/conversations/${encodeURIComponent(newId)}`)
      await this.refreshConversations()
      if (newProjection) {
        this.pushToast(
          options.editResend ? '已创建分支并预填草稿' : '已创建分支',
          options.editResend
            ? '原会话保持不变；已把该条正文、目标与项目范围填入新分支草稿，尚未发送。'
            : '已打开新分支标签，原会话保持不变。',
          'ok',
        )
      } else {
        this.pushToast(
          '分支已创建',
          '新分支标签已打开，但暂时无法载入会话投影，请稍后刷新重试。',
          'warn',
        )
      }
      return newId
    } catch (error) {
      const message = errorText(error)
      this.pushToast('分支失败', message, 'error')
      return null
    } finally {
      this.branching.delete(lockKey)
    }
  }

  stopGeneration = async (): Promise<void> => {
    const cid = this.activeConversationId()
    if (!cid) return
    let projection: ConversationProjection | null = this.state.projections[cid] ?? await this.refreshProjection(cid)
    let generation = projection?.studio?.activeGeneration ?? null
    if (
      !generation &&
      projection?.studio?.latestGeneration &&
      ACTIVE_GENERATION_STATES.has(projection.studio.latestGeneration.state)
    ) {
      generation = projection.studio.latestGeneration
    }
    if (!generation) {
      if (!projection) return
      projection = await this.refreshProjection(cid)
      generation = projection?.studio?.activeGeneration ?? null
      if (
        !generation &&
        projection?.studio?.latestGeneration &&
        ACTIVE_GENERATION_STATES.has(projection.studio.latestGeneration.state)
      ) {
        generation = projection.studio.latestGeneration
      }
    }
    if (!generation) return
    this.markGenerationStopping(cid, generation.id)
    try {
      await stopStudioGeneration(cid, generation.id, '用户停止')
      await this.refreshProjection(cid)
    } catch (error) {
      await this.refreshProjection(cid)
      this.pushToast('停止失败', errorText(error), 'error')
    }
  }

  regenerate = async (generationId?: string): Promise<void> => {
    const cid = this.activeConversationId()
    if (!cid) return
    if (this.regenerating.has(cid)) return
    this.regenerating.add(cid)
    try {
      let projection = this.state.projections[cid] ?? await this.refreshProjection(cid)
      if (!projection) return
      let latest = projection.studio?.latestGeneration ?? null
      if (generationId && latest && latest.id !== generationId) {
        projection = (await this.refreshProjection(cid)) ?? projection
        latest = projection.studio?.latestGeneration ?? null
        if (latest && latest.id !== generationId) {
          this.pushToast('无法重新生成', '只能重新生成最新一轮的最新回答。', 'warn')
          return
        }
      }
      if (!latest) return
      if (ACTIVE_GENERATION_STATES.has(latest.state)) return
      try {
        await regenerateStudioGeneration(cid, latest.id, {
          expectedConversationRevision: projection.conversation.revision,
          generationRevision: latest.revision,
        })
        await this.refreshProjection(cid)
        void this.refreshConversations()
      } catch (error) {
        if (error instanceof ApiClientError && error.status === 409) {
          const fresh = await this.refreshProjection(cid)
          const freshLatest = fresh?.studio?.latestGeneration
          if (
            fresh &&
            freshLatest &&
            freshLatest.id !== latest.id &&
            freshLatest.state !== 'unknown' &&
            !ACTIVE_GENERATION_STATES.has(freshLatest.state) &&
            !generationId
          ) {
            try {
              await regenerateStudioGeneration(cid, freshLatest.id, {
                expectedConversationRevision: fresh.conversation.revision,
                generationRevision: freshLatest.revision,
              })
              await this.refreshProjection(cid)
              void this.refreshConversations()
              return
            } catch (retryError) {
              this.pushToast('重新生成失败', errorText(retryError), 'error')
              return
            }
          }
        }
        this.pushToast('重新生成失败', errorText(error), 'error')
      }
    } finally {
      this.regenerating.delete(cid)
    }
  }

  reconcileGeneration = async (generationId?: string, note = '人工核对：确认按当前已生成结果处理。'): Promise<void> => {
    const cid = this.activeConversationId()
    if (!cid) return
    const projection = this.state.projections[cid] ?? await this.refreshProjection(cid)
    const latest = projection?.studio?.latestGeneration ?? null
    const generation = generationId
      ? (latest && latest.id === generationId ? latest : null)
      : latest
    if (!generation || generation.state !== 'unknown') return
    try {
      await reconcileStudioGeneration(cid, generation.id, {
        generationRevision: generation.revision,
        note,
      }, newClientKey('studio-reconcile'))
      await this.refreshProjection(cid)
      this.pushToast('已核对生成状态', '可重新生成以获取完整回答。', 'ok')
    } catch (error) {
      if (error instanceof ApiClientError && error.status === 409) {
        await this.refreshProjection(cid)
      }
      this.pushToast('核对失败', errorText(error), 'error')
    }
  }

  setSessionPermission = async (mode: StudioSessionPermissionMode): Promise<boolean> => {
    const cid = this.activeConversationId()
    if (!cid) {
      this.pushToast('无法更新会话权限', '请先打开一个已有会话。', 'warn')
      return false
    }
    const meta = sessionPermissionMeta(mode)
    try {
      const result = await updateStudioSessionPermission(
        cid,
        { mode },
        newClientKey('studio-permission'),
      )
      const rawState = result?.sessionPermission
      let notice: string | null = null
      if (rawState) {
        const normalized = normalizeSessionPermissionState(rawState)
        notice = permissionChangeNotice(normalized)
        if (this.state.projections[cid]?.studio) {
          this.projectionEventEpoch.set(cid, (this.projectionEventEpoch.get(cid) ?? 0) + 1)
          this.set((state) => {
            const current = state.projections[cid]
            if (!current?.studio) return {}
            return {
              projections: {
                ...state.projections,
                [cid]: {
                  ...current,
                  studio: {
                    ...current.studio,
                    sessionPermission: normalized,
                  },
                },
              },
            }
          })
        } else {
          await this.refreshProjection(cid)
        }
      } else {
        const fresh = await this.refreshProjection(cid)
        notice = permissionChangeNotice(fresh?.studio?.sessionPermission)
      }
      const detail =
        notice ?? (meta.warning ? '所有会话工具将自动执行，不再逐次确认。' : undefined)
      this.pushToast(
        `会话权限已更新为 ${meta.label}`,
        detail,
        meta.warning ? 'warn' : 'ok',
      )
      return true
    } catch (error) {
      const message = errorText(error)
      this.pushToast('会话权限更新失败', message, 'error')
      return false
    }
  }

  private applyToolCallDecision(
    conversationId: string,
    callId: string,
    decision: 'approve' | 'deny',
    rawToolCall: unknown,
  ): void {
    const record = payloadRecord(rawToolCall)
    if (typeof record.id === 'string' && record.id && record.id !== callId) return
    const nextState = isStudioToolCallState(record.state) ? record.state : null
    if (!nextState || nextState === 'awaiting_approval') return
    const rawDecision = typeof record.decision === 'string' ? record.decision : ''
    const resolvedDecision: 'approved' | 'denied' | 'auto' =
      rawDecision === 'approved' || rawDecision === 'denied' || rawDecision === 'auto'
        ? rawDecision
        : decision === 'approve'
          ? 'approved'
          : 'denied'
    const decidedAt = new Date().toISOString()
    this.set((state) => {
      const current = state.projections[conversationId]
      if (!current) return {}
      let changed = false
      const items = (current.items ?? []).map((item) => {
        if (item.sourceType !== 'studio_tool') return item
        const payload = payloadRecord(item.payload)
        if (payload.callId !== callId) return item
        changed = true
        return {
          ...item,
          updatedAt: decidedAt,
          payload: {
            ...payload,
            state: nextState,
            decision: resolvedDecision,
            decidedAt,
          },
        }
      })
      if (!changed) return {}
      return {
        projections: {
          ...state.projections,
          [conversationId]: { ...current, items },
        },
      }
    })
  }

  decideToolCall = async (
    callId: string,
    decision: 'approve' | 'deny',
    reason?: string,
    onError?: (message: string) => void,
  ): Promise<boolean> => {
    const cid = this.activeConversationId()
    if (!cid || !callId) {
      this.pushToast('无法处理工具调用', '当前没有可审批的会话或工具调用。', 'warn')
      return false
    }
    const trimmedReason = typeof reason === 'string' ? reason.trim() : ''
    const inConversation = () => this.state.page === 'conversation' && this.activeConversationId() === cid
    try {
      const result = await decideStudioToolCall(
        cid,
        callId,
        { decision, ...(trimmedReason ? { reason: trimmedReason } : {}) },
        newClientKey('studio-tool-decision'),
      )
      this.applyToolCallDecision(cid, callId, decision, result?.toolCall)
      await this.refreshProjection(cid)
      if (!inConversation()) {
        this.pushToast(decision === 'approve' ? '已批准一次' : '已拒绝工具调用', this.state.projections[cid]?.conversation.title, 'info')
      }
      return true
    } catch (error) {
      await this.refreshProjection(cid)
      if (onError && inConversation()) {
        onError(errorText(error))
      } else {
        this.pushToast(decision === 'approve' ? '批准失败' : '拒绝失败', errorText(error), 'error')
      }
      return false
    }
  }

  refreshPendingToolCalls = async (): Promise<void> => {
    const token = ++this.pendingToolCallsSeq
    this.set({ pendingToolCallsLoading: true, pendingToolCallsError: null })
    try {
      const result = await listStudioToolApprovals()
      if (this.pendingToolCallsSeq !== token) return
      this.set({
        pendingToolCalls: Array.isArray(result?.items) ? result.items : [],
        pendingToolCallsLoading: false,
        pendingToolCallsError: null,
      })
    } catch (error) {
      if (this.pendingToolCallsSeq !== token) return
      // Keep the previous list visible; surface the failure for retry.
      this.set({
        pendingToolCallsLoading: false,
        pendingToolCallsError: errorText(error),
      })
    }
  }

  decideToolApproval = async (
    conversationId: string,
    callId: string,
    decision: 'approve' | 'deny',
    reason?: string,
    onError?: (message: string) => void,
  ): Promise<boolean> => {
    if (!conversationId || !callId) {
      this.pushToast('无法处理工具调用', '缺少会话或工具调用标识。', 'warn')
      return false
    }
    const trimmedReason = typeof reason === 'string' ? reason.trim() : ''
    const tool = this.state.pendingToolCalls.find((item) => item.callId === callId)
    try {
      const result = await decideStudioToolApproval(
        callId,
        { decision, ...(trimmedReason ? { reason: trimmedReason } : {}) },
        newClientKey('studio-tool-decision'),
      )
      this.set((state) => ({
        pendingToolCalls: state.pendingToolCalls.filter((item) => item.callId !== callId),
      }))
      const projectionLoaded = Boolean(this.state.projections[conversationId])
      const active = this.activeConversationId() === conversationId
      if (projectionLoaded) {
        this.applyToolCallDecision(conversationId, callId, decision, result?.toolCall)
      }
      if (projectionLoaded || active) {
        void this.refreshProjection(conversationId)
      }
      if (!this.state.pendingOpen) {
        this.pushToast(decision === 'approve' ? '已批准一次' : '已拒绝工具调用', tool?.title, 'info')
      }
      return true
    } catch (error) {
      await Promise.all([
        this.refreshPendingToolCalls(),
        this.refreshProjection(conversationId),
      ])
      if (onError && this.state.pendingOpen) {
        onError(errorText(error))
      } else {
        const title = decision === 'approve' ? '批准失败' : '拒绝失败'
        this.pushToast(tool?.title ? `${title} · ${tool.title}` : title, errorText(error), 'error')
      }
      return false
    }
  }

  attachProjectsChecked = async (
    projectIds: string[],
    purpose = '用户在会话中明确选择加入项目',
    conversationId?: string,
  ): Promise<{ ok: boolean; addedProjectIds: string[]; message?: string }> => {
    const cid = conversationId ?? this.activeConversationId()
    if (!cid) {
      return { ok: false, addedProjectIds: [], message: '当前没有可加入项目的会话。' }
    }
    const requested = Array.from(
      new Set((projectIds ?? []).map((id) => id.trim()).filter(Boolean)),
    )
    if (!requested.length) {
      return { ok: false, addedProjectIds: [], message: '请先选择要加入会话的项目。' }
    }
    const cleanPurpose = purpose.trim() || '用户在会话中明确选择加入项目'
    let projection: ConversationProjection | null =
      this.state.projections[cid] ?? (await this.refreshProjection(cid))
    if (!projection) {
      return { ok: false, addedProjectIds: [], message: '无法读取会话当前版本。' }
    }
    let idempotencyKey = newClientKey('attach')
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const memberIds = new Set(projection.members.map((member) => member.projectId))
      const pending = requested.filter((id) => !memberIds.has(id))
      if (!pending.length) {
        // Existing members are deduped: never re-attach them, but refresh the
        // projection so the next send uses the latest revision.
        await this.refreshProjection(cid)
        this.set({ lastError: null })
        return { ok: true, addedProjectIds: [] }
      }
      try {
        const result = await attachStudioProjects(cid, {
          expectedConversationRevision: projection.conversation.revision,
          projectIds: pending,
          purpose: cleanPurpose,
        }, idempotencyKey)
        await Promise.all([this.refreshProjection(cid), this.refreshConversations()])
        this.set({ lastError: null })
        const added =
          Array.isArray(result.addedProjectIds) && result.addedProjectIds.length
            ? result.addedProjectIds
            : pending
        if (added.length) {
          this.pushToast(
            '项目已加入会话',
            `已加入 ${added.length} 个项目并刷新会话版本，可继续发送。`,
            'ok',
          )
        }
        return { ok: true, addedProjectIds: added }
      } catch (error) {
        if (
          error instanceof ApiClientError &&
          error.status === 409 &&
          error.code === 'VERSION_CONFLICT' &&
          attempt === 0
        ) {
          const fresh = await this.refreshProjection(cid)
          if (fresh) projection = fresh
          idempotencyKey = newClientKey('attach')
          continue
        }
        const message = errorText(error)
        if (this.state.activeTab !== cid || this.state.page !== 'conversation') {
          this.pushToast('加入项目失败', message, 'error')
        }
        if (error instanceof ApiClientError && error.status === 409) {
          await this.refreshProjection(cid)
        }
        return { ok: false, addedProjectIds: [], message }
      }
    }
    return { ok: false, addedProjectIds: [], message: '加入项目失败，请重试。' }
  }

  attachProjects = async (projectIds: string[], purpose = '添加项目'): Promise<void> => {
    const cid = this.activeConversationId()
    if (!cid) {
      // For a draft, update its project selection; actual attach happens on create.
      const key = this.state.activeTab
      if (key && isDraftKey(key)) {
        const draft = (this.state.drafts[key] ?? this.makeDraftRecord()) as DraftRecord
        const nextIds = Array.from(new Set((projectIds ?? []).map((id) => id.trim()).filter(Boolean)))
        this.setDraft(key, { ...draft, projectIds: nextIds, projectScopeKnown: true })
      }
      return
    }
    const result = await this.attachProjectsChecked(projectIds, purpose, cid)
    if (!result.ok && this.state.activeTab === cid && this.state.page === 'conversation') {
      this.pushToast('加入项目失败', result.message, 'error')
    }
  }

  private defaultBench(profile: boolean): Pick<StudioInternalState, 'benchOpen' | 'benchTab' | 'benchAutoCollapsed'> {
    const { benchOpen, benchTab, benchAutoCollapsed, booted } = this.state
    if (this.systemOneEnabled) {
      const show = profile || benchTab !== 'flow' || benchOpen || benchAutoCollapsed
      return { benchOpen: show && !this.compactBench, benchTab: 'flow', benchAutoCollapsed: show && this.compactBench }
    }
    if (profile) return { benchOpen: true, benchTab: 'details', benchAutoCollapsed: false }
    return { benchOpen: !booted && benchOpen, benchTab, benchAutoCollapsed: false }
  }

  setBenchCompact = (compact: boolean): void => {
    this.compactBench = compact
    if (compact && this.state.benchOpen) {
      this.set({ benchOpen: false, benchAutoCollapsed: true })
    } else if (!compact && this.state.benchAutoCollapsed) {
      this.set({ benchOpen: true, benchAutoCollapsed: false })
    }
  }

  syncSystemOneBench = (enabled: boolean): void => {
    const previous = this.systemOneEnabled
    if (previous === enabled) return
    this.systemOneEnabled = enabled
    // Repeated projection updates must never reopen a dismissed panel or replace a tool.
    if (enabled && (previous === false || (!this.state.benchOpen && this.state.benchTab === 'diff'))) {
      this.set(this.defaultBench(false))
    } else if (!enabled && this.state.benchTab === 'flow') {
      this.set({ benchOpen: false, benchTab: 'diff', benchAutoCollapsed: false })
    } else {
      return
    }
    writePrefs(this.state)
  }

  pinToolProject = (tab: string, tool: 'git' | 'editor', projectId: string): void => {
    const pins = this.state.toolProjectPins
    this.set({ toolProjectPins: { ...pins, [tab]: { ...pins[tab], [tool]: projectId } } })
  }

  unsavedEditorFiles = () => {
    const files: Array<{ key: string; path: string; detail: string; buffer: EditorBuffer }> = []
    for (const buffer of this.editorBuffers.unsaved()) {
      const { conversationId, workspace } = buffer
      const title = this.state.projections[conversationId]?.conversation.title ?? conversationId
      for (const tab of buffer.getState().tabs.filter(hasUnsavedChanges)) {
        files.push({
          key: `file:${conversationId}:${workspace.locationId}:${tab.path}`,
          path: tab.path,
          detail: checkoutLabel(workspace) + ' · ' + title,
          buffer,
        })
      }
    }
    return files
  }

  revealEditorFile = (buffer: EditorBuffer, path?: string): void => {
    const { conversationId, workspace } = buffer
    const { tabs, activePath } = buffer.getState()
    const dirty = tabs.filter(hasUnsavedChanges)
    const file = dirty.find((tab) => tab.path === (path ?? activePath)) ?? dirty[0]
    if (!file) return
    buffer.update(workspace.projectId, (state) => ({ ...state, activePath: file.path }))
    this.set({ quickSwitchOpen: false, pendingOpen: false })
    this.setActiveTab(conversationId)
    this.pinToolProject(conversationId, 'editor', workspace.projectId)
    this.setBenchTab('editor', { locationId: workspace.locationId, path: file.path })
  }

  setBenchTab = (tab: BenchTab, section?: StudioState['benchSection']): void => {
    this.set({ benchTab: tab, benchOpen: true, benchAutoCollapsed: false, benchSection: section })
    writePrefs(this.state)
  }

  toggleBench = (force?: boolean): void => {
    this.set({ benchOpen: force ?? !this.state.benchOpen, benchAutoCollapsed: false })
    writePrefs(this.state)
  }

  toggleNav = (force?: boolean): void => {
    this.set({ navOpen: force ?? !this.state.navOpen })
    writePrefs(this.state)
  }

  setNavWidth = (width: number): void => {
    const next = Number.isFinite(width) && width > 0
      ? clampSettingsWidth(width, SETTINGS_NAV_WIDTH_MIN, SETTINGS_NAV_WIDTH_MAX)
      : 0
    this.set({ navWidth: next })
    writePrefs(this.state)
  }

  setBenchWidth = (width: number): void => {
    const next = Number.isFinite(width) && width > 0
      ? clampSettingsWidth(width, SETTINGS_BENCH_WIDTH_MIN, SETTINGS_BENCH_WIDTH_MAX)
      : 0
    this.set({ benchWidth: next })
    writePrefs(this.state)
  }

  setTheme = (theme: StudioTheme): void => {
    // Explicit title-bar/status-bar/settings changes leave system mode too.
    setStoredThemeChoice(theme)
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
    if (open) void this.refreshPendingToolCalls()
  }

  openSettings = (section = 'look', query: Record<string, string> = {}): void => {
    this.set({ page: 'settings', settingsSection: section, quickSwitchOpen: false, pendingOpen: false })
    const params = new URLSearchParams({ section, ...query })
    this.setHash(`#/settings?${params.toString()}`)
  }

  setSettingsSection = (section: string): void => {
    this.set({ settingsSection: section })
    this.setHash(`#/settings?section=${encodeURIComponent(section)}`, true)
  }

  setReplayAt = (at: number | null): void => {
    this.set({ replayAt: at })
  }

  showToast = (
    title: string,
    detail?: string,
    tone: StudioToast['tone'] = 'info',
    action?: StudioToast['action'],
  ): void => {
    this.pushToast(title, detail, tone, action)
  }

  dismissToast = (): void => {
    this.state.toast?.action?.onDismiss?.()
    this.set({ toast: null })
  }

  actions: StudioActions = {
    boot: this.boot,
    refreshConversations: this.refreshConversations,
    refreshProjects: this.refreshProjects,
    refreshTargets: this.refreshTargets,
    refreshProjection: this.refreshProjection,
    refreshPendingToolCalls: this.refreshPendingToolCalls,
    decideToolApproval: this.decideToolApproval,
    openConversation: this.openConversation,
    newDraft: this.newDraft,
    setActiveTab: this.setActiveTab,
    closeTab: this.closeTab,
    setPage: this.setPage,
    openPage: this.openPage,
    openWorkspace: this.openWorkspace,
    openAgentSession: this.openAgentSession,
    openCollabRun: this.openCollabRun,
    closePage: this.closePage,
    setConversationView: this.setConversationView,
    setLens: this.setLens,
    updateDraft: this.updateDraft,
    addDraftFiles: this.addDraftFiles,
    clearDraft: this.clearDraft,
    send: this.send,
    branchConversation: this.branchConversation,
    stopGeneration: this.stopGeneration,
    regenerate: this.regenerate,
    setSessionPermission: this.setSessionPermission,
    decideToolCall: this.decideToolCall,
    attachProjects: this.attachProjects,
    setBenchCompact: this.setBenchCompact,
    syncSystemOneBench: this.syncSystemOneBench,
    setBenchTab: this.setBenchTab,
    pinToolProject: this.pinToolProject,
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

export function useModelCatalog(): ModelCatalog {
  return useStudio((state) => (state as StudioInternalState).modelCatalog ?? EMPTY_MODEL_CATALOG)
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
