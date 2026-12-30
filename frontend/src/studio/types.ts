import type {
  ConversationProjection,
  CustomAgent,
  Project,
  Space,
  StudioCapabilities,
  StudioContextMode,
  StudioIntent,
  StudioReasoningEffort,
  StudioSessionPermissionMode,
  StudioTarget,
  StudioTiming,
  StudioToolApprovalItem,
  WorkConversationListItem,
} from '../types'

export type StudioPage =
  | 'conversation'
  | 'spaces'
  | 'orchestration'
  | 'automations'
  | 'library'
  | 'settings'
  | 'fleet'
  | 'workspaces'
  | 'agents'
  | 'collab'

export type StudioConversationView = 'chat' | 'plan' | 'team' | 'swarm' | 'review'

export type StudioLens = 'star' | 'swarm' | 'list' | 'communication' | 'map'

export const BENCH_TABS = [
  'flow',
  'details',
  'file',
  'diff',
  'trace',
  'checks',
  'terminal',
  'browser',
  'git',
  'editor',
  'ssh',
] as const

export type BenchTab = (typeof BENCH_TABS)[number]

export function isBenchTab(value: unknown): value is BenchTab {
  return typeof value === 'string' && (BENCH_TABS as readonly string[]).includes(value)
}

export type StudioTheme = 'dark' | 'light'
export type StudioFontScale = 'compact' | 'standard' | 'large'

export interface DraftAttachment {
  id: string
  name: string
  size?: number
  mime?: string
  state?: string
}

export interface DraftSkillBinding {
  id: string
  key: string
  version: number
  insertedText: string
}

export interface DraftState {
  /** A closed draft stays searchable without reopening on every restart. */
  closedAt?: number
  initialPermission?: StudioSessionPermissionMode
  body: string
  targetKey: string | null
  modelId: string | null
  reasoningEffort: StudioReasoningEffort
  route: 'reply' | 'task'
  intent: StudioIntent
  timing: StudioTiming
  projectIds: string[]
  /** False for legacy drafts that still need the conversation member scope confirmed. */
  projectScopeKnown?: boolean
  contextMode: StudioContextMode
  attachments: DraftAttachment[]
  skillBindings?: DraftSkillBinding[]
}

export type SendOverrides = Partial<DraftState> & {
  /** Only valid together with timing='steer' for an active task attempt. */
  targetAttemptId?: string
  /** A queued follow-up owns its input snapshot and displays its error inline. */
  onQueueError?: (message: string) => void
}

export interface StudioToast {
  id: number
  title: string
  detail?: string
  tone: 'info' | 'ok' | 'warn' | 'error'
  action?: { label: string; onClick: () => void; onDismiss?: () => void }
}

export interface StudioState {
  booted: boolean
  booting: boolean
  bootError: string | null
  projects: Project[]
  agents: CustomAgent[]
  spaces: Space[]
  targets: StudioTarget[]
  capabilities: StudioCapabilities | null
  catalogRevision: number
  conversations: WorkConversationListItem[]
  projections: Record<string, ConversationProjection>
  projectionLoading: Record<string, boolean>
  tabs: string[]
  activeTab: string | null
  drafts: Record<string, DraftState>
  views: Record<string, StudioConversationView>
  lens: StudioLens
  page: StudioPage
  navOpen: boolean
  benchOpen: boolean
  benchTab: BenchTab
  benchSection?: 'worktrees' | { locationId: string; path: string }
  toolProjectPins: Record<string, { git?: string; editor?: string }>
  navWidth: number
  benchWidth: number
  theme: StudioTheme
  fontScale: StudioFontScale
  quickSwitchOpen: boolean
  pendingOpen: boolean
  pendingToolCalls: StudioToolApprovalItem[]
  pendingToolCallsLoading: boolean
  pendingToolCallsError: string | null
  settingsSection: string
  /** Deep-link selection for `#/workspaces/:workspaceId`. */
  fleetWorkspaceId: string | null
  /** Deep-link selection for `#/agents/sessions/:sessionId`. */
  agentSessionId: string | null
  /** Deep-link selection for `#/collab/:runId`. */
  collabRunId: string | null
  activeProjectFilter: string | null
  toast: StudioToast | null
  sending: boolean
  sendingDraft: DraftState | null
  lastError: string | null
  replayAt: number | null
  online: boolean
  automationEventSeq: number
  newConversationView: StudioConversationView
}

export interface StudioActions {
  boot: () => Promise<void>
  refreshConversations: () => Promise<void>
  refreshProjects: (registered?: Project) => Promise<void>
  refreshTargets: () => Promise<void>
  refreshProjection: (conversationId?: string) => Promise<ConversationProjection | null>
  refreshPendingToolCalls: () => Promise<void>
  decideToolApproval: (
    conversationId: string,
    callId: string,
    decision: 'approve' | 'deny',
    reason?: string,
    onError?: (message: string) => void,
  ) => Promise<boolean>
  openConversation: (conversationId: string) => Promise<void>
  newDraft: (seed?: Partial<DraftState> & { projectId?: string }) => string
  setActiveTab: (key: string) => void
  closeTab: (key: string) => void
  setPage: (page: StudioPage) => void
  openPage: (page: StudioPage, hash?: string) => void
  openWorkspace: (workspaceId: string | null) => void
  openAgentSession: (sessionId: string | null) => void
  openCollabRun: (runId: string | null) => void
  closePage: () => void
  setConversationView: (view: StudioConversationView, tabKey?: string) => void
  setLens: (lens: StudioLens) => void
  updateDraft: (key: string, patch: Partial<DraftState>) => void
  addDraftFiles: (
    key: string,
    files: File[],
    options?: { appendBody?: string },
  ) => DraftAttachment[]
  clearDraft: (key: string) => void
  send: (key: string, body?: string, overrides?: SendOverrides) => Promise<boolean>
  branchConversation: (
    conversationId: string,
    itemId: string,
    options?: { editResend?: boolean },
  ) => Promise<string | null>
  stopGeneration: () => Promise<void>
  regenerate: (generationId?: string) => Promise<void>
  setSessionPermission: (mode: StudioSessionPermissionMode) => Promise<boolean>
  decideToolCall: (
    callId: string,
    decision: 'approve' | 'deny',
    reason?: string,
    onError?: (message: string) => void,
  ) => Promise<boolean>
  attachProjects: (projectIds: string[], purpose?: string) => Promise<void>
  setBenchCompact: (compact: boolean) => void
  syncSystemOneBench: (enabled: boolean) => void
  setBenchTab: (tab: BenchTab, section?: StudioState['benchSection']) => void
  pinToolProject: (tab: string, tool: 'git' | 'editor', projectId: string) => void
  toggleBench: (force?: boolean) => void
  toggleNav: (force?: boolean) => void
  setNavWidth: (width: number) => void
  setBenchWidth: (width: number) => void
  setTheme: (theme: StudioTheme) => void
  toggleTheme: () => void
  setFontScale: (scale: StudioFontScale) => void
  setProjectFilter: (code: string | null) => void
  setQuickSwitchOpen: (open: boolean) => void
  setPendingOpen: (open: boolean) => void
  openSettings: (section?: string, query?: Record<string, string>) => void
  setSettingsSection: (section: string) => void
  setReplayAt: (at: number | null) => void
  showToast: (
    title: string,
    detail?: string,
    tone?: StudioToast['tone'],
    action?: StudioToast['action'],
  ) => void
  dismissToast: () => void
}

export function isDraftKey(key: string | null | undefined): key is string {
  return typeof key === 'string' && key.startsWith('draft:')
}

export function targetKeyOf(target: Pick<StudioTarget, 'kind' | 'id' | 'version'>): string {
  return `${target.kind}:${target.id}:${target.version}`
}

export function parseTargetKey(key: string | null | undefined): { kind: string; id: string; version: number } | null {
  if (!key) return null
  const [kind, id, version] = key.split(':')
  const num = Number(version)
  if (!kind || !id || !Number.isFinite(num)) return null
  return { kind, id, version: num }
}

export function findTarget(targets: StudioTarget[], key: string | null | undefined): StudioTarget | null {
  if (!key) return null
  return targets.find((target) => targetKeyOf(target) === key) ?? null
}

export function pickDefaultTarget(targets: StudioTarget[]): StudioTarget | null {
  return (
    targets.find((target) => target.kind === 'model') ??
    targets.find((target) => target.kind === 'agent') ??
    targets[0] ??
    null
  )
}

export function makeDefaultDraft(seed?: Partial<DraftState> & { projectId?: string }): DraftState {
  return {
    body: '',
    targetKey: seed?.targetKey ?? null,
    modelId: seed?.modelId ?? null,
    reasoningEffort: seed?.reasoningEffort ?? 'auto',
    route: seed?.route ?? 'reply',
    intent: seed?.intent ?? 'ask',
    timing: seed?.timing ?? 'auto',
    projectIds: seed?.projectIds ?? (seed?.projectId ? [seed.projectId] : []),
    contextMode: seed?.contextMode ?? 'thread',
    attachments: seed?.attachments ?? [],
    skillBindings: seed?.skillBindings ?? [],
  }
}

export function isTargetReplyCapable(target: StudioTarget | null | undefined): boolean {
  return !!target && (target.routes.includes('reply') || target.routes.length === 0)
}

export function isTargetTaskCapable(target: StudioTarget | null | undefined): boolean {
  // Raw route declaration. Availability gating is separate so an existing task
  // draft keeps its original intent and is blocked instead of being rewritten
  // into a reply that could silently send demo output.
  return !!target && target.routes.includes('task')
}

export function isTargetTaskBlocked(target: StudioTarget | null | undefined): boolean {
  return isTargetTaskCapable(target) && target?.availability?.state === 'unavailable'
}

/** Agent profiles with read-only permission can never execute authorized write steps. */
export function isTargetReadOnlyAgent(target: StudioTarget | null | undefined): boolean {
  return target?.kind === 'agent' && target.permission === 'read'
}

/** Studio target capabilities exposed to the UI for truthful permission display. */
export interface StudioTargetCapabilities {
  canTask: boolean
  taskBlocked: boolean
  readOnlyAgent: boolean
  launchConfigDisplayOnly: boolean
}

export function studioTargetCapabilities(target: StudioTarget | null | undefined): StudioTargetCapabilities {
  return {
    canTask: isTargetTaskCapable(target),
    taskBlocked: isTargetTaskBlocked(target),
    readOnlyAgent: isTargetReadOnlyAgent(target),
    launchConfigDisplayOnly: target?.kind === 'agent' && target.launchConfigApplied === false,
  }
}

export function targetInitials(name: string): string {
  const trimmed = name.trim()
  if (!trimmed) return '·'
  const ascii = trimmed.match(/[A-Za-z0-9]+/g)
  if (ascii?.length) return ascii.map((part) => part[0]).join('').slice(0, 2).toUpperCase()
  return [...trimmed].slice(0, 2).join('')
}

export function formatShortTime(value?: string | null): string {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  const now = new Date()
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  if (sameDay) {
    return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
  }
  return date.toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })
}

export function formatRelativeTime(value?: string | null): string {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  const diff = Date.now() - date.getTime()
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`
  return formatShortTime(value)
}

export function errorText(error: unknown): string {
  if (error && typeof error === 'object') {
    const anyError = error as { message?: string; code?: string; detail?: string; data?: { message?: string } }
    return anyError.data?.message ?? anyError.message ?? anyError.code ?? '操作失败'
  }
  return typeof error === 'string' ? error : '操作失败'
}
