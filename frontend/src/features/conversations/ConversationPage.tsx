import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import {
  Activity, AlertTriangle, ArrowDown, ArrowLeft, Check, CircleAlert, CircleCheck,
  Clock3, CornerDownRight, FileText, GitBranch, History, LoaderCircle, MessageSquare, Moon,
  PanelLeftClose, PanelLeftOpen, PanelRightClose, PanelRightOpen, Paperclip, Plus, RefreshCw,
  Search, Send, ShieldAlert, Square, Sun, Type, Users, X,
} from 'lucide-react'
import {
  apiErrorMessage,
  conversationAction,
  createConversation,
  deleteAttachment,
  deleteConversationInput,
  getConversationCollaboration,
  getConversationItems,
  getConversationProjection,
  getHarnessDescriptors,
  listConversations,
  newClientKey,
  patchConversationInput,
  reconcileConversationInput,
  renameConversation,
  submitConversationInput,
  subscribeToEvents,
  uploadAttachment,
} from '../../api'
import { stationHash, type StationRoute } from '../../state/stationRoute'
import type {
  AttachmentRecord,
  ContextRef,
  ConversationCollaborationView,
  ConversationMember,
  ConversationProjection,
  HarnessDescriptor,
  Locale,
  Project,
  UserInput,
  WorkConversation,
  WorkConversationItem,
  WorkConversationListItem,
} from '../../types'
import {
  appendContextRefs,
  applyMemberQuestion,
  askTargetForNode,
  askTargetLabel,
  buildCollabModel,
  contextRefDisplayLabel,
  isTeamConversation,
  needsRecipientConfirm,
  parseCollabRoute,
  readCollabDraft,
  readStoredCollabView,
  removeContextRefAt,
  revalidateDraftAttachments,
  revalidateDraftRefs,
  writeCollabDraft,
  writeStoredCollabView,
  type AskMemberTarget,
  type CollabDraft,
  type CollabNode,
  type CollabUiState,
} from './collabModel'
import { CollaborationPulse, CollaborationWorkspace } from './CollaborationWorkspace'
import { AttachmentChips, ChangeDiffView, formatBytes } from './ConversationAttachments'
import { CoordinationPanels, DeliveryCard, DeliveryDraftNotice, type ConversationActionHandler } from './ConversationActions'
import { StudioConversationView, StudioHomeEntry } from '../studio/StudioView'
import { StudioQuickSwitch } from '../studio/StudioQuickSwitch'
import {
  activeAttemptFor,
  attemptStateLabel,
  busyForRecipient,
  composerView,
  conversationStateLabel,
  inputCanEdit,
  inputPreviewText,
  inputStateLabel,
  inputTimingLabel,
  itemAuthorLabel,
  queueInputs,
  recipientLabel,
  recipientOptions,
  recoveryAttempts,
  recoveryStateLabel,
  replyContextNotice,
  requestedActionLabel,
  requestedActionPreview,
  steerCapability,
  targetAttemptForRecipient,
  unknownInputs,
  type ComposerTimingChoice,
  type RequestedActionChoice,
} from './model'

interface ConversationPageProps {
  locale: Locale
  projects: Project[]
  conversationId?: string
  route?: StationRoute
  onNavigate: (id?: string, route?: StationRoute) => void
  onRegisterRepo?: () => void
  onRefreshProjects?: () => void
  onOpenLegacy?: () => void
}

function t(locale: Locale, zh: string, en: string): string {
  return locale === 'zh' ? zh : en
}

function timeLabel(iso: string): string {
  try {
    const date = new Date(iso)
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  } catch {
    return iso
  }
}

function timeWithSeconds(iso: string): string {
  try {
    const date = new Date(iso)
    if (Number.isNaN(date.valueOf())) return iso
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
  } catch {
    return iso
  }
}

function parseReplayCursor(raw: string | null | undefined): { raw: string | null; value: number | null; invalid: boolean } {
  const trimmed = (raw ?? '').trim()
  if (!trimmed) return { raw: null, value: null, invalid: false }
  if (!/^[1-9]\d*$/.test(trimmed) || !Number.isSafeInteger(Number(trimmed))) {
    return { raw: trimmed, value: null, invalid: true }
  }
  return { raw: trimmed, value: Number(trimmed), invalid: false }
}

function fileIdentity(file: File): string {
  return `${file.name}|${file.size}|${file.lastModified}|${file.type}`
}

function attachmentIdsFromItem(item: WorkConversationItem): string[] {
  if (Array.isArray(item.payload.attachmentIds)) {
    return item.payload.attachmentIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
  }
  return []
}

function draftStorageKey(conversationId?: string): string {
  return `relay.v5.draft.${conversationId ?? 'home'}`
}

function readDraft(conversationId?: string): string {
  try {
    return window.localStorage.getItem(draftStorageKey(conversationId)) ?? ''
  } catch {
    return ''
  }
}

function writeDraft(conversationId: string | undefined, value: string): void {
  try {
    if (value) window.localStorage.setItem(draftStorageKey(conversationId), value)
    else window.localStorage.removeItem(draftStorageKey(conversationId))
  } catch {
    // Draft persistence is best-effort; the textarea still keeps the text.
  }
}

type StudioThemePreference = 'dark' | 'light'
type StudioFontScale = 'standard' | 'large'
const STUDIO_NAV_COLLAPSED_KEY = 'relay.studio.nav.collapsed'
const STUDIO_FONT_SCALE_KEY = 'relay.studio.fontScale'
const STUDIO_NARROW_QUERY = '(max-width: 900px)'

function readStoredStudioTheme(): StudioThemePreference {
  try {
    return window.localStorage.getItem('relay.theme') === 'light' ? 'light' : 'dark'
  } catch {
    return 'dark'
  }
}

function readStoredStudioFontScale(): StudioFontScale {
  try {
    return window.localStorage.getItem(STUDIO_FONT_SCALE_KEY) === 'large' ? 'large' : 'standard'
  } catch {
    return 'standard'
  }
}

function readStoredNavCollapsed(): boolean {
  try {
    return window.localStorage.getItem(STUDIO_NAV_COLLAPSED_KEY) === 'true'
  } catch {
    return false
  }
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable) return true
  const tag = target.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
}

function mergeHistoryItems(older: WorkConversationItem[], recent: WorkConversationItem[]): WorkConversationItem[] {
  const byId = new Map<string, WorkConversationItem>()
  for (const item of older) byId.set(item.id, item)
  for (const item of recent) byId.set(item.id, item)
  return [...byId.values()].toSorted((left, right) => left.seq - right.seq)
}

export function ConversationPage({
  locale,
  projects,
  conversationId,
  route,
  onNavigate,
  onRegisterRepo,
  onRefreshProjects,
  onOpenLegacy,
}: ConversationPageProps) {
  const [conversations, setConversations] = useState<WorkConversationListItem[]>([])
  const [navCollapsed, setNavCollapsed] = useState(readStoredNavCollapsed)
  const [mobileNavOpen, setMobileNavOpen] = useState(false)
  const [isNarrow, setIsNarrow] = useState(() => {
    try {
      return window.matchMedia(STUDIO_NARROW_QUERY).matches
    } catch {
      return false
    }
  })
  const [quickSwitchOpen, setQuickSwitchOpen] = useState(false)
  const [theme, setTheme] = useState<StudioThemePreference>(readStoredStudioTheme)
  const [fontScale, setFontScale] = useState<StudioFontScale>(readStoredStudioFontScale)
  const [listLoading, setListLoading] = useState(true)
  const [listError, setListError] = useState('')
  const [projection, setProjection] = useState<ConversationProjection | null>(null)
  const [projectionError, setProjectionError] = useState('')
  const [loadingConversation, setLoadingConversation] = useState(false)
  const [descriptors, setDescriptors] = useState<HarnessDescriptor[]>([])
  const [connected, setConnected] = useState(false)
  const [lastConfirmedAt, setLastConfirmedAt] = useState<string>('')
  const [announcement, setAnnouncement] = useState('')
  const [contextOpen, setContextOpen] = useState(true)
  const [busyAction, setBusyAction] = useState('')
  const [cancelOpen, setCancelOpen] = useState(false)
  const [reconcileInput, setReconcileInput] = useState<UserInput | null>(null)
  const [reconcileAttempt, setReconcileAttempt] = useState<string | null>(null)
  const [olderItems, setOlderItems] = useState<WorkConversationItem[]>([])
  const [olderHasMore, setOlderHasMore] = useState(false)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [replayView, setReplayView] = useState<ConversationCollaborationView | null>(null)
  const [replayError, setReplayError] = useState('')
  const [replayLoading, setReplayLoading] = useState(false)
  const [replayReloadToken, setReplayReloadToken] = useState(0)
  const [liveHasNewEvents, setLiveHasNewEvents] = useState(false)
  const refreshTimer = useRef<number | null>(null)
  const olderLoadedRef = useRef(false)
  const descriptorsRef = useRef<HarnessDescriptor[]>([])
  const liveHighWaterRef = useRef(0)
  const replayHighWaterRef = useRef(0)
  const projectionSeqRef = useRef(0)
  const replaySeqRef = useRef(0)
  const replayActiveRef = useRef(false)
  const conversationIdRef = useRef(conversationId)
  const routeReplay = route?.page === 'conversations' && route.conversation === conversationId
    ? parseReplayCursor(route.conversationAt)
    : parseReplayCursor(null)

  useEffect(() => {
    descriptorsRef.current = descriptors
  }, [descriptors])

  useEffect(() => {
    conversationIdRef.current = conversationId
  }, [conversationId])

  useEffect(() => {
    try {
      window.localStorage.setItem(STUDIO_NAV_COLLAPSED_KEY, navCollapsed ? 'true' : 'false')
    } catch {
      // ignore storage failures
    }
  }, [navCollapsed])

  useEffect(() => {
    document.documentElement.dataset.theme = theme
    try {
      window.localStorage.setItem('relay.theme', theme)
    } catch {
      // ignore storage failures
    }
    const root = document.querySelector<HTMLElement>('.v5-root')
    if (root) root.dataset.theme = theme
  }, [theme])

  useEffect(() => {
    try {
      window.localStorage.setItem(STUDIO_FONT_SCALE_KEY, fontScale)
    } catch {
      // ignore storage failures
    }
    const root = document.querySelector<HTMLElement>('.v5-root')
    if (root) root.dataset.font = fontScale
  }, [fontScale])

  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return
    const query = window.matchMedia(STUDIO_NARROW_QUERY)
    const update = () => {
      setIsNarrow(query.matches)
      if (!query.matches) setMobileNavOpen(false)
    }
    update()
    query.addEventListener('change', update)
    return () => query.removeEventListener('change', update)
  }, [])

  useEffect(() => {
    setMobileNavOpen(false)
  }, [conversationId])

  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return
      const key = event.key.toLowerCase()
      if (key === 'k' && !event.shiftKey) {
        event.preventDefault()
        setQuickSwitchOpen((open) => !open)
        return
      }
      if (quickSwitchOpen) return
      if (key === 'b' && !event.shiftKey) {
        if (isEditableTarget(event.target)) return
        event.preventDefault()
        if (isNarrow) setMobileNavOpen((open) => !open)
        else setNavCollapsed((collapsed) => !collapsed)
        return
      }
      if (key === 'n' && !event.shiftKey) {
        event.preventDefault()
        setQuickSwitchOpen(false)
        setMobileNavOpen(false)
        onNavigate(undefined)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [isNarrow, onNavigate, quickSwitchOpen])

  useEffect(() => {
    if (!mobileNavOpen) return
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      setMobileNavOpen(false)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [mobileNavOpen])

  const navigateFromNav = useCallback((id?: string) => {
    setMobileNavOpen(false)
    setQuickSwitchOpen(false)
    onNavigate(id)
  }, [onNavigate])

  const refreshList = useCallback(async () => {
    try {
      const result = await listConversations({ limit: 40 })
      setConversations(result.items)
      setListError('')
    } catch (error) {
      setListError(apiErrorMessage(error, locale))
    } finally {
      setListLoading(false)
    }
  }, [locale])

  const refreshProjection = useCallback(async (options: { quiet?: boolean } = {}): Promise<string | null> => {
    const targetId = conversationId
    if (!targetId) {
      setProjection(null)
      return null
    }
    const seq = ++projectionSeqRef.current
    if (!options.quiet) setLoadingConversation(true)
    try {
      const [view, harnesses] = await Promise.all([
        getConversationProjection(targetId),
        descriptorsRef.current.length ? Promise.resolve({ items: descriptorsRef.current }) : getHarnessDescriptors(),
      ])
      if (seq !== projectionSeqRef.current || conversationIdRef.current !== targetId) return null
      setProjection(view)
      if (!olderLoadedRef.current && !replayActiveRef.current) setOlderHasMore(view.itemsHasMore)
      if (replayActiveRef.current && view.itemHighWater > replayHighWaterRef.current) {
        setLiveHasNewEvents(true)
      }
      liveHighWaterRef.current = Math.max(liveHighWaterRef.current, view.itemHighWater)
      if (harnesses.items.length && harnesses.items !== descriptorsRef.current) {
        descriptorsRef.current = harnesses.items
        setDescriptors(harnesses.items)
      }
      setProjectionError('')
      setLastConfirmedAt(new Date().toISOString())
      return null
    } catch (error) {
      if (seq !== projectionSeqRef.current || conversationIdRef.current !== targetId) return null
      const message = apiErrorMessage(error, locale)
      setProjectionError(message)
      return message
    } finally {
      if (!options.quiet && conversationIdRef.current === targetId) setLoadingConversation(false)
    }
  }, [conversationId, locale])

  useEffect(() => {
    void refreshList()
  }, [refreshList, conversationId])

  useEffect(() => {
    setProjection(null)
    setProjectionError('')
    setReplayView(null)
    setReplayError('')
    setReplayLoading(false)
    setLiveHasNewEvents(false)
    setCancelOpen(false)
    setReconcileInput(null)
    setReconcileAttempt(null)
    setOlderItems([])
    setOlderHasMore(false)
    setLoadingOlder(false)
    olderLoadedRef.current = false
    liveHighWaterRef.current = 0
    replayHighWaterRef.current = 0
    replayActiveRef.current = false
    if (!conversationId) return
    void refreshProjection()
  }, [conversationId, refreshProjection])

  useEffect(() => {
    replayActiveRef.current = routeReplay.raw !== null
    setLiveHasNewEvents(false)
    setOlderItems([])
    setOlderHasMore(false)
    setLoadingOlder(false)
    olderLoadedRef.current = false
  }, [conversationId, routeReplay.raw])

  useEffect(() => {
    const targetId = conversationId
    const seq = ++replaySeqRef.current
    if (!targetId || !routeReplay.raw) {
      setReplayView(null)
      setReplayError('')
      setReplayLoading(false)
      return
    }
    if (routeReplay.invalid || routeReplay.value === null) {
      setReplayView(null)
      setReplayError(t(locale, '回放游标无效：必须为正整数。', 'Invalid replay cursor: a positive integer is required.'))
      setReplayLoading(false)
      return
    }
    setReplayView(null)
    setReplayError('')
    setReplayLoading(true)
    void getConversationCollaboration(targetId, routeReplay.value)
      .then((view) => {
        if (seq !== replaySeqRef.current || conversationIdRef.current !== targetId) return
        setReplayView(view)
        replayHighWaterRef.current = view.projection.itemHighWater
        if (!olderLoadedRef.current) setOlderHasMore(view.projection.itemsHasMore)
        setLiveHasNewEvents(liveHighWaterRef.current > view.projection.itemHighWater)
        setReplayLoading(false)
      })
      .catch((error) => {
        if (seq !== replaySeqRef.current || conversationIdRef.current !== targetId) return
        setReplayView(null)
        setReplayError(apiErrorMessage(error, locale))
        setReplayLoading(false)
      })
  }, [conversationId, locale, replayReloadToken, routeReplay.invalid, routeReplay.raw, routeReplay.value])

  const baseProjection = routeReplay.raw ? replayView?.projection ?? null : projection

  const loadOlder = useCallback(async () => {
    if (!conversationId || !baseProjection || loadingOlder || routeReplay.raw) return
    const oldestSeq = [...olderItems, ...baseProjection.items].reduce<number | null>((oldest, item) => {
      return oldest === null || item.seq < oldest ? item.seq : oldest
    }, null)
    if (oldestSeq === null) return
    setLoadingOlder(true)
    try {
      const page = await getConversationItems(conversationId, { before: oldestSeq, limit: 50 })
      olderLoadedRef.current = true
      setOlderItems((current) => mergeHistoryItems(current, page.items))
      setOlderHasMore(page.hasMore)
    } catch (error) {
      setAnnouncement(apiErrorMessage(error, locale))
    } finally {
      setLoadingOlder(false)
    }
  }, [baseProjection, conversationId, loadingOlder, locale, olderItems, routeReplay.raw])

  const displayProjection = useMemo(() => {
    if (!baseProjection) return null
    return { ...baseProjection, items: mergeHistoryItems(olderItems, baseProjection.items) }
  }, [baseProjection, olderItems])

  const exitReplay = useCallback(async (): Promise<boolean> => {
    setReplayError('')
    const error = await refreshProjection({ quiet: true })
    if (error) {
      setReplayError(error)
      setAnnouncement(error)
      return false
    }
    setReplayView(null)
    setReplayError('')
    setLiveHasNewEvents(false)
    replayHighWaterRef.current = 0
    if (conversationId) {
      const nextRoute: StationRoute = {
        ...(route ?? { page: 'conversations' }),
        page: 'conversations',
        conversation: conversationId,
      }
      delete nextRoute.conversationAt
      onNavigate(conversationId, nextRoute)
    }
    return true
  }, [conversationId, onNavigate, refreshProjection, route])

  useEffect(() => {
    if (!conversationId) return
    const schedule = () => {
      if (refreshTimer.current !== null) return
      refreshTimer.current = window.setTimeout(() => {
        refreshTimer.current = null
        void refreshProjection({ quiet: true })
        void refreshList()
      }, 120)
    }
    const unsubscribe = subscribeToEvents({
      onOpen: () => {
        setConnected(true)
        setLastConfirmedAt(new Date().toISOString())
        schedule()
      },
      onError: () => setConnected(false),
      onEvent: () => schedule(),
    }, { conversationId })
    return () => {
      unsubscribe()
      if (refreshTimer.current !== null) window.clearTimeout(refreshTimer.current)
      refreshTimer.current = null
    }
  }, [conversationId, refreshProjection, refreshList])

  // Fallback poll keeps projection current if EventSource is unavailable.
  useEffect(() => {
    if (!conversationId) return
    const timer = window.setInterval(() => {
      if (document.hidden) return
      void refreshProjection({ quiet: true })
    }, 4_000)
    return () => window.clearInterval(timer)
  }, [conversationId, refreshProjection])

  const runAction = useCallback(async (
    label: string,
    fn: () => Promise<unknown>,
    successText?: string,
  ): Promise<boolean> => {
    if (routeReplay.raw) {
      setAnnouncement(t(locale, '历史回放为只读状态，不能执行操作；请先回到实时。', 'History replay is read-only; return to live before acting.'))
      return false
    }
    setBusyAction(label)
    try {
      await fn()
      if (successText) {
        setAnnouncement(successText)
      }
      await refreshProjection({ quiet: true })
      await refreshList()
      return true
    } catch (error) {
      const message = apiErrorMessage(error, locale)
      setAnnouncement(message)
      await refreshProjection({ quiet: true })
      await refreshList()
      return false
    } finally {
      setBusyAction('')
    }
  }, [locale, refreshList, refreshProjection, routeReplay.raw])

  const sidebarRailCollapsed = navCollapsed && !isNarrow
  const innerSidebarToggleLabel = isNarrow || !navCollapsed
    ? t(locale, '收起侧栏', 'Collapse sidebar')
    : t(locale, '展开侧栏', 'Expand sidebar')
  const drawerToggleLabel = mobileNavOpen
    ? t(locale, '收起侧栏', 'Collapse sidebar')
    : t(locale, '展开侧栏', 'Expand sidebar')

  return (
    <div
      className="v5-shell"
      data-testid="conversation-page"
      data-nav-collapsed={navCollapsed ? 'true' : 'false'}
      data-mobile-nav-open={mobileNavOpen ? 'true' : 'false'}
      data-font={fontScale}
      data-theme={theme}
    >
      <div
        className="studio-nav-backdrop"
        data-testid="studio-nav-backdrop"
        aria-hidden="true"
        onClick={() => setMobileNavOpen(false)}
      />
      <aside
        id="studio-v5-sidebar"
        className="v5-sidebar"
        data-testid="studio-sidebar"
        aria-label={t(locale, '会话导航', 'Conversation navigation')}
      >
        <div className="v5-brand">
          <span className="v5-brand-mark" aria-hidden="true"><MessageSquare size={16} /></span>
          <div className="v5-brand-copy">
            <strong>Matrix Agent</strong>
            <span>{t(locale, '会话优先的本地开发团队', 'Conversation-native local dev team')}</span>
          </div>
          <button
            type="button"
            className="v5-icon-button studio-nav-toggle"
            aria-label={innerSidebarToggleLabel}
            aria-expanded={isNarrow ? mobileNavOpen : !navCollapsed}
            aria-controls="studio-v5-sidebar"
            title={t(locale, '收起或展开侧栏 (Ctrl+B)', 'Collapse or expand sidebar (Ctrl+B)')}
            data-testid="studio-nav-toggle"
            onClick={() => {
              if (isNarrow) setMobileNavOpen(false)
              else setNavCollapsed((collapsed) => !collapsed)
            }}
          >
            {sidebarRailCollapsed ? <PanelLeftOpen size={16} /> : <PanelLeftClose size={16} />}
          </button>
        </div>
        <button
          className="v5-new-button"
          onClick={() => navigateFromNav(undefined)}
          aria-label={t(locale, '新建会话', 'New conversation')}
          title={t(locale, '新建会话 (Ctrl+N)', 'New conversation (Ctrl+N)')}
          data-testid="studio-new-conversation"
        >
          <Plus size={16} /> <span className="v5-new-button-label">{t(locale, '新建会话', 'New conversation')}</span>
        </button>
        <button
          type="button"
          className="v5-outline-button v5-small studio-quick-switch-trigger"
          onClick={() => setQuickSwitchOpen(true)}
          aria-label={t(locale, '快速切换', 'Quick switch')}
          title={t(locale, '快速切换 (Ctrl+K)', 'Quick switch (Ctrl+K)')}
          data-testid="studio-quick-switch-open"
        >
          <Search size={14} />
          <span className="studio-quick-switch-trigger-label">{t(locale, '快速切换', 'Quick switch')}</span>
          <kbd className="studio-kbd-hint" aria-hidden="true">Ctrl+K</kbd>
        </button>
        <div className="v5-sidebar-section v5-recent-block">
          <span className="v5-section-label">{t(locale, '最近会话', 'Recent conversations')}</span>
          {listLoading ? (
            <div className="v5-muted-line" role="status"><LoaderCircle size={14} className="v5-spin" /> {t(locale, '加载中…', 'Loading…')}</div>
          ) : listError ? (
            <div className="v5-inline-error" role="alert">{listError}</div>
          ) : conversations.length === 0 ? (
            <p className="v5-muted-line">{t(locale, '还没有会话，从下方输入目标开始。', 'No conversations yet. Start below.')}</p>
          ) : (
            <ul className="v5-conversation-list">
              {conversations.map((item) => {
                const initial = (item.conversation.title.trim()[0] ?? item.primaryProjectCode?.[0] ?? '·').toUpperCase()
                const stateLabel = conversationStateLabel(item.conversation.state, locale)
                const pendingLabel = item.pendingInputCount > 0
                  ? ` · ${t(locale, `${item.pendingInputCount} 条待处理`, `${item.pendingInputCount} pending`)}`
                  : ''
                return (
                  <li key={item.conversation.id}>
                    <button
                      className={`v5-conversation-link ${item.conversation.id === conversationId ? 'is-active' : ''}`}
                      onClick={() => navigateFromNav(item.conversation.id)}
                      aria-current={item.conversation.id === conversationId ? 'page' : undefined}
                      aria-label={`${item.conversation.title} · ${item.primaryProjectCode ?? t(locale, '项目', 'Project')} · ${stateLabel}${pendingLabel}`}
                      title={`${item.conversation.title} · ${stateLabel}`}
                    >
                      <span className="v5-conversation-initial" aria-hidden="true">{initial}</span>
                      <span className="v5-conversation-title">{item.conversation.title}</span>
                      <span className="v5-conversation-meta">
                        {item.primaryProjectCode ?? t(locale, '项目', 'Project')}
                        {' · '}
                        {stateLabel}
                        {pendingLabel}
                      </span>
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
        <div className="v5-sidebar-section v5-projects-block">
          <span className="v5-section-label">{t(locale, '项目', 'Projects')}</span>
          <ul className="v5-project-list">
            {projects.map((project) => (
              <li key={project.id}><GitBranch size={13} /> {project.code} <span>{project.name}</span></li>
            ))}
          </ul>
          {onRegisterRepo && (
            <button className="v5-text-button" onClick={onRegisterRepo}>
              <Plus size={14} /> {t(locale, '接入本地仓库', 'Connect local repository')}
            </button>
          )}
          {onRefreshProjects && (
            <button className="v5-text-button" onClick={onRefreshProjects}>
              <RefreshCw size={13} /> {t(locale, '刷新仓库', 'Refresh repositories')}
            </button>
          )}
        </div>
        <div className="v5-sidebar-footer">
          <div className="v5-sidebar-prefs" role="group" aria-label={t(locale, '外观', 'Appearance')}>
            <button
              type="button"
              className="v5-outline-button v5-small studio-pref-button"
              onClick={() => setTheme((current) => (current === 'dark' ? 'light' : 'dark'))}
              aria-label={theme === 'dark'
                ? t(locale, '切换为浅色主题', 'Switch to light theme')
                : t(locale, '切换为深色主题', 'Switch to dark theme')}
              title={theme === 'dark'
                ? t(locale, '切换为浅色主题', 'Switch to light theme')
                : t(locale, '切换为深色主题', 'Switch to dark theme')}
              data-testid="studio-theme-toggle"
              data-theme-current={theme}
            >
              {theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
              <span className="studio-pref-label">
                {theme === 'dark' ? t(locale, '浅色', 'Light') : t(locale, '深色', 'Dark')}
              </span>
            </button>
            <button
              type="button"
              className="v5-outline-button v5-small studio-pref-button"
              onClick={() => setFontScale((current) => (current === 'standard' ? 'large' : 'standard'))}
              aria-label={fontScale === 'standard'
                ? t(locale, '切换字号：当前标准', 'Toggle font size: currently standard')
                : t(locale, '切换字号：当前大', 'Toggle font size: currently large')}
              title={t(locale, '字号：标准 / 大', 'Font size: standard / large')}
              data-testid="studio-font-toggle"
              data-font-scale={fontScale}
            >
              <Type size={14} />
              <span className="studio-pref-label">
                {t(locale, `字号 ${fontScale === 'standard' ? '标准' : '大'}`, `Font ${fontScale === 'standard' ? 'Standard' : 'Large'}`)}
              </span>
            </button>
          </div>
          {onOpenLegacy && (
            <button className="v5-text-button" onClick={onOpenLegacy}>
              <ArrowLeft size={14} /> {t(locale, '打开旧工作台', 'Open legacy workspace')}
            </button>
          )}
          <span className="v5-connection" data-connected={connected || !conversationId}>
            {!conversationId
              ? t(locale, '本地', 'Local')
              : connected
                ? t(locale, '实时已连接', 'Live connected')
                : t(locale, `上次确认于 ${lastConfirmedAt ? timeLabel(lastConfirmedAt) : '--:--'}`, `Last confirmed ${lastConfirmedAt ? timeLabel(lastConfirmedAt) : '--:--'}`)}
          </span>
        </div>
      </aside>

      <main className="v5-main">
        <div className="v5-mobile-nav-bar">
          <button
            type="button"
            className="v5-outline-button v5-small studio-nav-drawer-toggle"
            aria-label={drawerToggleLabel}
            aria-expanded={mobileNavOpen}
            aria-controls="studio-v5-sidebar"
            title={t(locale, '收起或展开侧栏 (Ctrl+B)', 'Collapse or expand sidebar (Ctrl+B)')}
            data-testid="studio-nav-drawer-toggle"
            onClick={() => setMobileNavOpen((open) => !open)}
          >
            {mobileNavOpen ? <PanelLeftClose size={15} /> : <PanelLeftOpen size={15} />}
            <span>{t(locale, '导航', 'Navigation')}</span>
          </button>
          <span className="v5-mobile-nav-title">
            {conversationId ? t(locale, '会话', 'Conversation') : t(locale, '新会话', 'New conversation')}
          </span>
        </div>
        {!conversationId ? (
          <ConversationHome
            locale={locale}
            projects={projects}
            conversations={conversations}
            onOpen={navigateFromNav}
            onCreated={(id) => navigateFromNav(id)}
            onRegisterRepo={onRegisterRepo}
            onRefreshProjects={onRefreshProjects}
          />
        ) : routeReplay.raw && !replayView ? (
          replayError && !replayLoading ? (
            <div className="v5-center-state" role="alert" data-testid="replay-error">
              <CircleAlert size={18} />
              <strong>{t(locale, '无法读取这段历史回放', 'Unable to load this historical replay')}</strong>
              <span>{replayError}</span>
              <div className="v5-center-actions">
                <button className="v5-primary" onClick={() => setReplayReloadToken((value) => value + 1)}>
                  {t(locale, '重试回放', 'Retry replay')}
                </button>
                <button className="v5-outline-button" onClick={() => void exitReplay()}>
                  {t(locale, '回到实时', 'Return to live')}
                </button>
              </div>
            </div>
          ) : (
            <div className="v5-center-state" role="status" data-testid="replay-loading">
              <LoaderCircle size={18} className="v5-spin" />
              {t(locale, `正在读取历史回放 · 游标 ${routeReplay.raw}…`, `Loading historical replay · cursor ${routeReplay.raw}…`)}
            </div>
          )
        ) : loadingConversation && !projection && !routeReplay.raw ? (
          <div className="v5-center-state" role="status"><LoaderCircle size={18} className="v5-spin" /> {t(locale, '正在读取会话…', 'Loading conversation…')}</div>
        ) : projectionError && !projection && !routeReplay.raw ? (
          <div className="v5-center-state" role="alert">
            <CircleAlert size={18} /> {projectionError}
            <button className="v5-primary" onClick={() => void refreshProjection()}>{t(locale, '重试', 'Retry')}</button>
            <button className="v5-text-button" onClick={() => onNavigate(undefined)}>{t(locale, '返回会话列表', 'Back to conversations')}</button>
          </div>
        ) : displayProjection ? displayProjection.studio ? (
          <StudioConversationView
            locale={locale}
            projection={displayProjection}
            projects={projects}
            onRefresh={() => refreshProjection({ quiet: true })}
            onAnnounce={setAnnouncement}
            onOpenConversation={onNavigate}
          />
        ) : (
          <ConversationWorkspace
            locale={locale}
            view={displayProjection}
            projects={projects}
            route={route}
            onNavigate={onNavigate}
            descriptors={descriptors}
            busyAction={busyAction}
            contextOpen={contextOpen}
            onToggleContext={() => setContextOpen((value) => !value)}
            onRefresh={() => {
              if (routeReplay.raw) setReplayReloadToken((value) => value + 1)
              else void refreshProjection()
            }}
            replay={{
              raw: routeReplay.raw,
              cursor: routeReplay.value,
              view: replayView,
              loading: replayLoading,
              error: replayError,
              liveHasNewEvents,
            }}
            onExitReplay={exitReplay}
            onRetryReplay={() => setReplayReloadToken((value) => value + 1)}
            onAction={async (label, payload, successText) => {
              const ok = await runAction(label, () => conversationAction(displayProjection.conversation.id, payload, newClientKey('act')), successText)
              return ok
            }}
            onAnnounce={setAnnouncement}
            onOpenCancel={() => setCancelOpen(true)}
            onCloseCancel={() => setCancelOpen(false)}
            onReconcileInput={(input) => setReconcileInput(input)}
            onReconcileAttempt={(attemptId) => setReconcileAttempt(attemptId)}
            cancelOpen={cancelOpen}
            reconcileInput={reconcileInput}
            reconcileAttempt={reconcileAttempt}
            onCloseReconcileInput={() => setReconcileInput(null)}
            onCloseReconcileAttempt={() => setReconcileAttempt(null)}
            onInputChanged={() => { void refreshProjection({ quiet: true }) }}
            hasOlder={!routeReplay.raw && olderHasMore}
            loadingOlder={loadingOlder}
            onLoadOlder={routeReplay.raw ? async () => {} : loadOlder}
          />
        ) : null}
      </main>
      {quickSwitchOpen && (
        <StudioQuickSwitch
          open
          locale={locale}
          conversations={conversations}
          projects={projects}
          onClose={() => setQuickSwitchOpen(false)}
          onNavigate={navigateFromNav}
        />
      )}
      <div className="sr-only" role="status" aria-live="polite">{announcement}</div>
    </div>
  )
}

// ------------------------------------------------------------------- Home

function ConversationHome({
  locale,
  projects,
  conversations,
  onOpen,
  onCreated,
  onRegisterRepo,
  onRefreshProjects,
}: {
  locale: Locale
  projects: Project[]
  conversations: WorkConversationListItem[]
  onOpen: (id?: string) => void
  onCreated: (id: string) => void
  onRegisterRepo?: () => void
  onRefreshProjects?: () => void
}) {
  const [projectId, setProjectId] = useState(projects[0]?.id ?? '')
  const [collaboratorIds, setCollaboratorIds] = useState<string[]>([])
  const [body, setBody] = useState(() => readDraft(undefined))
  const [files, setFiles] = useState<File[]>([])
  const [submitting, setSubmitting] = useState(false)
  const [submittingStage, setSubmittingStage] = useState('')
  const [error, setError] = useState('')
  const [receipt, setReceipt] = useState('')
  const composingRef = useRef(false)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const pendingKey = useRef<{
    key: string
    clientId: string
    inputKey: string
    fingerprint: string
    conversationId?: string
    uploadKeys: string[]
    uploaded: Array<{ identity: string; attachmentId: string } | null>
  } | null>(null)

  useEffect(() => {
    if (!projectId || !projects.some((project) => project.id === projectId)) {
      setProjectId(projects[0]?.id ?? '')
    }
    setCollaboratorIds((current) => current.filter((id) => id !== projectId && projects.some((project) => project.id === id)))
  }, [projects, projectId])

  const selectedProjectIds = [projectId, ...collaboratorIds.filter((id) => id && id !== projectId)].filter(Boolean)

  const toggleCollaborator = (id: string, selected: boolean) => {
    setCollaboratorIds((current) => {
      const next = selected ? [...current, id] : current.filter((entry) => entry !== id)
      return [...new Set(next)]
    })
  }

  useEffect(() => {
    writeDraft(undefined, body)
  }, [body])

  const submit = async () => {
    const trimmed = body.trim()
    if (!trimmed || submitting || !projectId) return
    setSubmitting(true)
    setSubmittingStage('')
    setError('')
    setReceipt('')
    const fingerprint = JSON.stringify({
      body: trimmed,
      projects: selectedProjectIds,
      files: files.map(fileIdentity),
    })
    if (!pendingKey.current || pendingKey.current.fingerprint !== fingerprint) {
      pendingKey.current = {
        key: newClientKey('create'),
        clientId: newClientKey('input'),
        inputKey: newClientKey('input-submit'),
        fingerprint,
        uploadKeys: files.map(() => newClientKey('att-up')),
        uploaded: files.map(() => null),
      }
    }
    const pending = pendingKey.current
    try {
      const projectPayload = selectedProjectIds.length > 1 ? { projectIds: selectedProjectIds } : { projectId }
      const initialAction = selectedProjectIds.length > 1 ? 'plan' : 'ask'
      let conversationId = pending.conversationId
      if (files.length === 0) {
        const created = await createConversation({
          ...projectPayload,
          input: {
            clientId: pending.clientId,
            body: trimmed,
            timing: 'auto',
            requestedAction: initialAction,
          },
        }, pending.key)
        conversationId = created.conversation.id
        pending.conversationId = conversationId
      } else {
        if (!conversationId) {
          setSubmittingStage(t(locale, '正在创建草稿会话…', 'Creating draft conversation…'))
          const created = await createConversation(projectPayload, pending.key)
          conversationId = created.conversation.id
          pending.conversationId = conversationId
        }
        const attachmentIds: string[] = []
        for (let index = 0; index < files.length; index += 1) {
          const file = files[index]!
          const identity = fileIdentity(file)
          const cached = pending.uploaded[index]
          if (cached && cached.identity === identity) {
            attachmentIds.push(cached.attachmentId)
            continue
          }
          setSubmittingStage(t(
            locale,
            `正在上传附件 ${index + 1}/${files.length}：${file.name}`,
            `Uploading attachment ${index + 1}/${files.length}: ${file.name}`,
          ))
          let uploadKey = pending.uploadKeys[index]
          if (!uploadKey) {
            uploadKey = newClientKey('att-up')
            pending.uploadKeys[index] = uploadKey
          }
          const record = await uploadAttachment(conversationId, file, uploadKey)
          pending.uploaded[index] = { identity, attachmentId: record.id }
          attachmentIds.push(record.id)
        }
        setSubmittingStage(t(locale, '正在提交首条输入…', 'Submitting the first input…'))
        await submitConversationInput(conversationId, {
          clientId: pending.clientId,
          body: trimmed,
          timing: 'auto',
          requestedAction: initialAction,
          attachmentIds,
        }, pending.inputKey)
      }
      if (!conversationId) throw new Error('Conversation id is missing after submit.')
      pendingKey.current = null
      writeDraft(undefined, '')
      setBody('')
      setFiles([])
      setReceipt(t(locale, '会话已创建并已持久化首条输入。', 'Conversation created and first input persisted.'))
      onCreated(conversationId)
    } catch (caught) {
      setError(apiErrorMessage(caught, locale))
    } finally {
      setSubmitting(false)
      setSubmittingStage('')
    }
  }

  const selectFiles = (fileList: FileList | null) => {
    const selected = Array.from(fileList ?? [])
    if (fileInputRef.current) fileInputRef.current.value = ''
    if (!selected.length || submitting) return
    setFiles((current) => {
      const seen = new Set(current.map(fileIdentity))
      const next = [...current]
      for (const file of selected) {
        const identity = fileIdentity(file)
        if (seen.has(identity)) continue
        seen.add(identity)
        next.push(file)
      }
      return next
    })
  }

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || event.shiftKey) return
    if (composingRef.current || event.nativeEvent.isComposing || event.keyCode === 229) return
    event.preventDefault()
    void submit()
  }

  return (
    <div className="v5-home">
      <div className="v5-home-header">
        <span className="v5-eyebrow">{t(locale, '开始会话', 'Start a conversation')}</span>
        <h1>{t(locale, '直接说出你想解决的问题', 'Describe what you want to solve')}</h1>
        <p>{t(locale, '选一个仓库开始。需要查代码时会真的去查；需要修改时先给出计划并获得授权。', 'Pick a repository and start. Code questions really read the repository; modifications require a plan and explicit authorization.')}</p>
      </div>
      <section className="v5-home-composer" aria-label={t(locale, '新建会话输入区', 'New conversation composer')}>
        {projects.length === 0 ? (
          <div className="v5-empty-projects">
            <GitBranch size={22} />
            <p>{t(locale, '还没有接入本地 Git 仓库。第一步：接入本地仓库。', 'No local Git repository yet. First step: connect a repository.')}</p>
            {onRegisterRepo && <button className="v5-primary" onClick={onRegisterRepo}><Plus size={15} /> {t(locale, '接入本地仓库', 'Connect local repository')}</button>}
            {onRefreshProjects && <button className="v5-text-button" onClick={onRefreshProjects}><RefreshCw size={14} /> {t(locale, '刷新', 'Refresh')}</button>}
          </div>
        ) : (
          <>
            <label className="v5-field">
              <span>{t(locale, '主项目', 'Primary project')}</span>
              <select aria-label={t(locale, '选择仓库', 'Select repository')} value={projectId} onChange={(event) => { setProjectId(event.target.value); setCollaboratorIds([]) }}>
                {projects.map((project) => (
                  <option key={project.id} value={project.id}>{project.code} · {project.name}</option>
                ))}
              </select>
            </label>
            <fieldset className="v5-project-scope">
              <legend>
                {t(locale, '协作范围', 'Collaboration scope')}
                <span>{selectedProjectIds.length > 1
                  ? t(locale, `团队会话 · ${selectedProjectIds.length} 个仓库`, `Team conversation · ${selectedProjectIds.length} repositories`)
                  : t(locale, '单仓会话；可勾选其它仓库进入多项目协作', 'Single repository; select more for multi-project collaboration')}</span>
              </legend>
              <div className="v5-project-scope-grid">
                {projects.map((project) => {
                  const primary = project.id === projectId
                  const checked = primary || collaboratorIds.includes(project.id)
                  return (
                    <label key={project.id} className="v5-project-scope-option" data-checked={checked} data-primary={primary}>
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={primary}
                        onChange={(event) => toggleCollaborator(project.id, event.target.checked)}
                      />
                      <span>
                        <strong>{project.code}</strong>
                        <small>{project.name}</small>
                      </span>
                      {primary && <em>{t(locale, '主仓', 'Primary')}</em>}
                    </label>
                  )
                })}
              </div>
              <p className="v5-scope-note">
                {t(locale, '加入其它仓库只表示允许本次会话按需只读核对；写入仍需针对当前计划显式授权。', 'Adding repositories only allows scoped read-only checks; writing still requires explicit authorization for the current plan.')}
              </p>
            </fieldset>
            <textarea
              className="v5-home-textarea"
              aria-label={t(locale, '会话目标', 'Conversation goal')}
              placeholder={t(locale, '例如：帮我查为什么重复下单？', 'Example: Why are orders duplicated?')}
              value={body}
              rows={4}
              onChange={(event) => setBody(event.target.value)}
              onCompositionStart={() => { composingRef.current = true }}
              onCompositionEnd={() => { composingRef.current = false }}
              onKeyDown={onKeyDown}
            />
            <div className="v5-home-attachments">
              <div className="v5-composer-attach-tools">
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  hidden
                  data-testid="home-file-input"
                  aria-label={t(locale, '选择首条附件', 'Choose first-message attachments')}
                  disabled={submitting}
                  onChange={(event) => selectFiles(event.target.files)}
                />
                <button
                  type="button"
                  className="v5-outline-button v5-small"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={submitting}
                >
                  <Paperclip size={13} /> {t(locale, '添加附件', 'Add attachment')}
                </button>
                <span className="v5-attachment-hint">
                  {t(locale, '默认单文件 ≤ 10 MB、最多 20 个；上传失败会保留正文、文件和草稿会话以便重试。', 'Defaults: ≤ 10 MB per file, up to 20; on failure the text, files and draft conversation are preserved for retry.')}
                </span>
              </div>
              {files.length > 0 && (
                <ul className="v5-upload-list is-selected" aria-label={t(locale, '已选择的附件', 'Selected attachments')}>
                  {files.map((file, index) => (
                    <li className="v5-upload-row" key={`${fileIdentity(file)}-${index}`} data-state="selected">
                      <Paperclip size={13} />
                      <span className="v5-upload-name">{file.name}</span>
                      <small>{formatBytes(file.size)}</small>
                      <button
                        type="button"
                        className="v5-icon-button"
                        disabled={submitting}
                        aria-label={t(locale, `移除已选文件 ${file.name}`, `Remove selected file ${file.name}`)}
                        onClick={() => setFiles((current) => current.filter((_, currentIndex) => currentIndex !== index))}
                      >
                        <X size={12} />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div className="v5-home-actions">
              <span>
                {selectedProjectIds.length > 1
                  ? t(locale, `将创建 ${selectedProjectIds.length} 仓协作会话；首轮保持只读`, `Creates a ${selectedProjectIds.length}-repo team conversation; first turn remains read-only`)
                  : t(locale, '默认只读调查，不会直接写入代码', 'Read-only investigation by default; no direct code writes')}
              </span>
              <button
                className="v5-primary"
                onClick={() => void submit()}
                disabled={!body.trim() || submitting || !projectId}
              >
                {submitting ? <LoaderCircle size={15} className="v5-spin" /> : <Send size={15} />}
                {submitting
                  ? (submittingStage || t(locale, '正在提交…', 'Submitting…'))
                  : t(locale, '开始会话', 'Start conversation')}
              </button>
            </div>
          </>
        )}
        {error && <div className="v5-inline-error" role="alert">{error}</div>}
        {receipt && <div className="v5-inline-ok" role="status">{receipt}</div>}
      </section>
      <StudioHomeEntry locale={locale} projects={projects} onCreated={onCreated} onOpenConversation={onOpen} />
      <section className="v5-home-recent" aria-label={t(locale, '最近会话', 'Recent conversations')}>
        <h2>{t(locale, '最近会话', 'Recent conversations')}</h2>
        {conversations.length === 0 ? (
          <p className="v5-muted-line">{t(locale, '还没有会话。', 'No conversations yet.')}</p>
        ) : (
          <ul className="v5-home-conversation-grid">
            {conversations.map((item) => (
              <li key={item.conversation.id}>
                <button onClick={() => onOpen(item.conversation.id)}>
                  <strong>{item.conversation.title}</strong>
                  <span>{item.primaryProjectCode ?? '—'} · {conversationStateLabel(item.conversation.state, locale)} · {timeLabel(item.conversation.updatedAt)}</span>
                  {item.lastItemPreview && <p>{item.lastItemPreview}</p>}
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  )
}

// ------------------------------------------------------------ Workspace

interface WorkspaceReplayState {
  raw: string | null
  cursor: number | null
  view: ConversationCollaborationView | null
  loading: boolean
  error: string
  liveHasNewEvents: boolean
}

function ConversationWorkspace({
  locale,
  view,
  projects,
  route,
  onNavigate,
  descriptors,
  busyAction,
  onRefresh,
  replay,
  onExitReplay,
  onRetryReplay,
  onAction,
  onOpenCancel,
  onCloseCancel,
  cancelOpen,
  reconcileInput,
  reconcileAttempt,
  onReconcileInput,
  onReconcileAttempt,
  onCloseReconcileInput,
  onCloseReconcileAttempt,
  onAnnounce,
  onInputChanged,
  contextOpen,
  onToggleContext,
  hasOlder,
  loadingOlder,
  onLoadOlder,
}: {
  locale: Locale
  view: ConversationProjection
  projects: Project[]
  route?: StationRoute
  onNavigate: (id?: string, route?: StationRoute) => void
  descriptors: HarnessDescriptor[]
  busyAction: string
  contextOpen: boolean
  onToggleContext: () => void
  onRefresh: () => void
  replay: WorkspaceReplayState
  onExitReplay: () => Promise<boolean>
  onRetryReplay: () => void
  onAction: (label: string, payload: Record<string, unknown> & { action: string }, successText?: string) => Promise<boolean>
  onAnnounce: (value: string) => void
  onOpenCancel: () => void
  onCloseCancel: () => void
  onReconcileInput: (input: UserInput) => void
  onReconcileAttempt: (attemptId: string) => void
  cancelOpen: boolean
  reconcileInput: UserInput | null
  reconcileAttempt: string | null
  onCloseReconcileInput: () => void
  onCloseReconcileAttempt: () => void
  onInputChanged: () => void
  hasOlder: boolean
  loadingOlder: boolean
  onLoadOlder: () => Promise<void>
}) {
  const conversation = view.conversation
  const replaying = Boolean(replay.raw)
  const readOnly = replaying || conversation.state === 'canceled' || conversation.state === 'archived' || !view.capabilities.canEdit
  const model = useMemo(() => buildCollabModel(view), [view])
  const team = isTeamConversation(view)
  const active = activeAttemptFor(view)
  const activeStep = active
    ? view.items.filter((item) => item.kind === 'activity' && item.payload.attemptId === active.id).at(-1)
    : undefined
  const activeTargets = view.activeAttemptIds.map((attemptId) => {
    const attempt = view.attempts.find((entry) => entry.id === attemptId)
    const memberNode = model.memberNodes.find((entry) =>
      entry.member.id === attempt?.memberId ||
      (!attempt?.memberId && entry.projectId === attempt?.projectId),
    )
    return {
      attemptId,
      projectCode: memberNode?.projectCode ?? attempt?.projectId ?? '',
      harness: attempt?.harness ?? '',
    }
  })
  const routeHash = route?.page === 'conversations'
    ? stationHash(route)
    : `#/conversations/${encodeURIComponent(conversation.id)}`
  const [collabUi, setCollabUi] = useState<CollabUiState>(() => {
    const parsed = parseCollabRoute(routeHash, conversation.id, readStoredCollabView(window.localStorage, conversation.id))
    return { surface: team ? parsed.surface : 'conversation', lens: parsed.lens, nodeId: parsed.nodeId }
  })
  const [replayCursor, setReplayCursor] = useState<string | null>(() => {
    return parseCollabRoute(routeHash, conversation.id, null).replayCursor
  })
  const [editingTitle, setEditingTitle] = useState(false)
  const [titleDraft, setTitleDraft] = useState(conversation.title)
  const [stopPending, setStopPending] = useState<string[] | null>(null)
  const timelineRef = useRef<HTMLDivElement | null>(null)
  const followRef = useRef(true)
  const [notFollowing, setNotFollowing] = useState(false)
  const [unreadCount, setUnreadCount] = useState(0)
  const [pendingAnchor, setPendingAnchor] = useState<number | null>(null)
  const lastMaxSeqRef = useRef(0)
  const draftOwnerRef = useRef(conversation.id)
  const [draft, setDraft] = useState<CollabDraft>(() => readCollabDraft(window.localStorage, conversation.id, view.members).draft)
  const [draftWarnings, setDraftWarnings] = useState<string[]>(() => readCollabDraft(window.localStorage, conversation.id, view.members).warnings)
  const [draftNotice, setDraftNotice] = useState('')
  const [composerFocusToken, setComposerFocusToken] = useState(0)
  const [pendingAsk, setPendingAsk] = useState<{ node: CollabNode; action: 'ask' | 'modify'; target: AskMemberTarget } | null>(null)
  const [uploadedAttachments, setUploadedAttachments] = useState<AttachmentRecord[]>([])

  const surface = team ? collabUi.surface : 'conversation'
  const attachments = useMemo(() => {
    const merged = new Map<string, AttachmentRecord>()
    for (const attachment of uploadedAttachments) merged.set(attachment.id, attachment)
    for (const attachment of view.attachments) merged.set(attachment.id, attachment)
    return [...merged.values()]
  }, [uploadedAttachments, view.attachments])
  const liveDraftLoad = useMemo(
    () => revalidateDraftAttachments(revalidateDraftRefs(draft, model).draft, attachments),
    [attachments, draft, model],
  )
  const liveDraft = liveDraftLoad.draft
  const staleRefCount = liveDraft.contextRefs.filter((ref) => ref.stale).length
  const warningCodes = useMemo(
    () => [...new Set([...draftWarnings, ...liveDraftLoad.warnings])],
    [draftWarnings, liveDraftLoad.warnings],
  )

  useEffect(() => {
    if (draftOwnerRef.current === conversation.id) return
    draftOwnerRef.current = conversation.id
    const loaded = readCollabDraft(window.localStorage, conversation.id, view.members)
    setDraft(loaded.draft)
    setDraftWarnings(loaded.warnings)
    setDraftNotice('')
    setUploadedAttachments([])
  }, [conversation.id, view.members])

  useEffect(() => {
    if (liveDraft === draft || liveDraft.attachmentIds.length === draft.attachmentIds.length) return
    setDraft(liveDraft)
    if (liveDraftLoad.warnings.length > 0) {
      setDraftWarnings((current) => [...new Set([...current, ...liveDraftLoad.warnings])])
    }
  }, [draft, liveDraft, liveDraftLoad.warnings])

  useEffect(() => {
    if (draftOwnerRef.current !== conversation.id) return
    writeCollabDraft(window.localStorage, conversation.id, draft)
  }, [conversation.id, draft])

  useEffect(() => {
    setTitleDraft(conversation.title)
  }, [conversation.title])

  useEffect(() => {
    const parsed = parseCollabRoute(routeHash, conversation.id, readStoredCollabView(window.localStorage, conversation.id))
    setCollabUi({
      surface: team ? parsed.surface : 'conversation',
      lens: parsed.lens,
      nodeId: parsed.nodeId,
    })
    setReplayCursor(parsed.replayCursor)
    if (parsed.nodeInvalid) {
      onAnnounce(t(locale, '链接中的节点标识无效，已保留当前镜头。', 'The node id in the link is invalid; the current lens was kept.'))
    }
  }, [conversation.id, locale, onAnnounce, routeHash, team])

  useEffect(() => {
    if (surface !== 'conversation') return
    const frame = window.requestAnimationFrame(() => {
      const element = timelineRef.current
      if (element && followRef.current) element.scrollTop = element.scrollHeight
    })
    return () => window.cancelAnimationFrame(frame)
  }, [surface])

  useEffect(() => {
    const maxSeq = view.items.reduce((highest, item) => Math.max(highest, item.seq), 0)
    if (lastMaxSeqRef.current === 0) {
      lastMaxSeqRef.current = maxSeq
      return
    }
    if (maxSeq > lastMaxSeqRef.current) {
      const added = view.items.filter((item) => item.seq > lastMaxSeqRef.current).length
      lastMaxSeqRef.current = maxSeq
      if (followRef.current) {
        window.requestAnimationFrame(() => {
          const element = timelineRef.current
          if (element) element.scrollTop = element.scrollHeight
        })
      } else {
        setUnreadCount((count) => count + added)
      }
    }
  }, [view.items])

  useEffect(() => {
    if (surface !== 'conversation' || pendingAnchor === null) return
    const frame = window.requestAnimationFrame(() => {
      const target = timelineRef.current?.querySelector<HTMLElement>(`[data-seq="${pendingAnchor}"]`)
      if (target) {
        target.scrollIntoView({ block: 'center' })
        followRef.current = false
        setNotFollowing(true)
      }
      setPendingAnchor(null)
    })
    return () => window.cancelAnimationFrame(frame)
  }, [pendingAnchor, surface, view.items])

  const routeForCollab = useCallback((next: CollabUiState, cursor = replay.raw ?? replayCursor): StationRoute => {
    const routeCursor = cursor ? { conversationAt: cursor } : {}
    if (next.surface !== 'collaboration' || !team) {
      return { page: 'conversations', conversation: conversation.id, ...routeCursor }
    }
    return {
      page: 'conversations',
      conversation: conversation.id,
      collabSurface: 'collaboration',
      collabLens: next.lens,
      ...(next.nodeId ? { collabNode: next.nodeId } : {}),
      ...routeCursor,
    }
  }, [conversation.id, replay.raw, replayCursor, team])

  const updateCollabUi = useCallback((next: CollabUiState) => {
    const normalized: CollabUiState = team ? next : { ...next, surface: 'conversation' }
    setCollabUi(normalized)
    writeStoredCollabView(window.localStorage, conversation.id, { lens: normalized.lens, nodeId: normalized.nodeId })
    onNavigate(conversation.id, routeForCollab(normalized))
  }, [conversation.id, onNavigate, routeForCollab, team])

  const clearReplayCursor = () => {
    void onExitReplay()
  }

  const scrollToLatest = () => {
    const element = timelineRef.current
    if (element) element.scrollTo({ top: element.scrollHeight, behavior: 'smooth' })
    followRef.current = true
    setNotFollowing(false)
    setUnreadCount(0)
  }

  const loadOlderAtTop = async () => {
    const element = timelineRef.current
    const beforeHeight = element?.scrollHeight ?? 0
    const beforeTop = element?.scrollTop ?? 0
    await onLoadOlder()
    window.requestAnimationFrame(() => {
      if (!element) return
      element.scrollTop = beforeTop + (element.scrollHeight - beforeHeight)
    })
  }

  const openTimeline = (seq?: number) => {
    if (seq !== undefined) setPendingAnchor(seq)
    updateCollabUi({ ...collabUi, surface: 'conversation' })
  }

  const applyAskTarget = (target: AskMemberTarget, action: 'ask' | 'modify', keepRecipient: boolean) => {
    setDraft((current) => {
      const revalidated = revalidateDraftRefs(current, model).draft
      if (keepRecipient) {
        return {
          ...revalidated,
          action: action === 'modify' ? 'modify' : revalidated.action,
          contextRefs: appendContextRefs(revalidated.contextRefs, target.refs),
        }
      }
      return {
        ...applyMemberQuestion(revalidated, target),
        action: action === 'modify' ? 'modify' : 'ask',
      }
    })
    setPendingAsk(null)
    setComposerFocusToken((token) => token + 1)
    setDraftNotice(t(locale, '已预填收件人与引用；确认后再由你发送。', 'Recipient and references prefilled; nothing is sent until you confirm.'))
  }

  const handleAskNode = (node: CollabNode, action: 'ask' | 'modify' = 'ask') => {
    if (readOnly) return
    const target = askTargetForNode(node, conversation.id, model, locale)
    if (!target) {
      onAnnounce(t(locale, '该节点没有可路由的收件人。', 'This node has no routable recipient.'))
      return
    }
    if (needsRecipientConfirm(liveDraft, target)) {
      setPendingAsk({ node, action, target })
      return
    }
    applyAskTarget(target, action, false)
  }

  const handleDraftSubmitted = (submitted: CollabDraft) => {
    setDraft((current) => {
      const next = { ...current }
      if (current.body === submitted.body) next.body = ''
      if (JSON.stringify(current.contextRefs) === JSON.stringify(submitted.contextRefs)) next.contextRefs = []
      if (JSON.stringify(current.attachmentIds) === JSON.stringify(submitted.attachmentIds)) next.attachmentIds = []
      return next
    })
    setDraftWarnings([])
    setDraftNotice('')
  }

  const handleAskDiffLine = (ref: ContextRef) => {
    if (readOnly) return
    const memberNode = model.memberNodes.find((node) => node.projectId === ref.projectId)
    const target = memberNode ? askTargetForNode(memberNode, conversation.id, model, locale) : null
    setDraft((current) => {
      const revalidated = revalidateDraftRefs(current, model).draft
      const shouldRoute = target && revalidated.recipient.mode === 'auto' && !revalidated.body.trim()
      return {
        ...revalidated,
        ...(shouldRoute ? { recipient: target.recipient, action: 'ask' as const } : {}),
        contextRefs: appendContextRefs(revalidated.contextRefs, [ref]),
      }
    })
    setComposerFocusToken((token) => token + 1)
    setDraftNotice(t(locale, '已加入 Diff 行引用；不会自动发送，确认后再提交。', 'Diff line reference added; nothing is sent until you confirm.'))
  }

  const handlePrepareDeliveryFollowup = () => {
    if (readOnly) return
    setComposerFocusToken((token) => token + 1)
    setDraftNotice(t(
      locale,
      '已签收交付只读追问：仅使用冻结证据，不读取当前工作树、不启用工具；正文与收件人保持为你当前草稿。',
      'Read-only follow-up on the accepted delivery uses frozen evidence only, with no current worktree access or tools. Your text and recipient are preserved.',
    ))
  }

  const handleAttachmentUploaded = (record: AttachmentRecord) => {
    setUploadedAttachments((current) => {
      const next = current.filter((entry) => entry.id !== record.id)
      return [...next, record]
    })
  }

  const handleAttachmentRemoved = (attachmentId: string) => {
    setUploadedAttachments((current) => current.filter((entry) => entry.id !== attachmentId))
    setDraft((current) => current.attachmentIds.includes(attachmentId)
      ? { ...current, attachmentIds: current.attachmentIds.filter((id) => id !== attachmentId) }
      : current)
  }

  // Keep stop "停止中…" until the exact target attempts leave the active set.
  useEffect(() => {
    if (!stopPending) return
    const stillActive = stopPending.some((id) => view.activeAttemptIds.includes(id))
    if (!stillActive) {
      setStopPending(null)
      onAnnounce(t(locale, '目标尝试已进入终态，本轮已停止。', 'Target attempts reached terminal state; the turn is stopped.'))
    }
  }, [stopPending, view.activeAttemptIds, locale, onAnnounce])

  const titleSave = async () => {
    if (readOnly) return
    const trimmed = titleDraft.trim()
    if (!trimmed || trimmed === conversation.title) {
      setEditingTitle(false)
      return
    }
    try {
      await renameConversation(conversation.id, { title: trimmed, revision: conversation.revision })
      setEditingTitle(false)
      onRefresh()
      onAnnounce(t(locale, '会话已重命名。', 'Conversation renamed.'))
    } catch (error) {
      onAnnounce(apiErrorMessage(error, locale))
    }
  }

  const stopCurrentRun = async () => {
    if (view.activeAttemptIds.length === 0) return
    setStopPending([...view.activeAttemptIds])
    const ok = await onAction('stop', {
      action: 'stop_current_run',
      attemptIds: [...view.activeAttemptIds],
      expectedConversationRevision: conversation.revision,
      reason: '用户停止本轮',
    }, t(locale, '已先写入暂缓并请求停止目标尝试；等待确认终态。', 'Hold persisted first and stop requested for the exact attempts.'))
    if (!ok) setStopPending(null)
  }

  const contextAttempts = view.attempts.slice(0, 6)

  return (
    <div className="v5-workspace" data-surface={surface}>
      <header className="v5-conversation-header">
        <div className="v5-title-block">
          {editingTitle && !readOnly ? (
            <div className="v5-title-edit">
              <input
                aria-label={t(locale, '会话标题', 'Conversation title')}
                value={titleDraft}
                onChange={(event) => setTitleDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') void titleSave()
                  if (event.key === 'Escape') { setEditingTitle(false); setTitleDraft(conversation.title) }
                }}
                autoFocus
              />
              <button className="v5-icon-button" aria-label={t(locale, '保存标题', 'Save title')} onClick={() => void titleSave()}><Check size={15} /></button>
              <button className="v5-icon-button" aria-label={t(locale, '取消重命名', 'Cancel rename')} onClick={() => { setEditingTitle(false); setTitleDraft(conversation.title) }}><X size={15} /></button>
            </div>
          ) : (
            <h1>
              {conversation.title}
              {!readOnly && (
                <button className="v5-text-button v5-rename" onClick={() => setEditingTitle(true)}>{t(locale, '重命名', 'Rename')}</button>
              )}
            </h1>
          )}
          <div className="v5-header-meta">
            <span className="v5-phase-tag">{locale === 'zh' ? view.phaseLabel : view.phaseLabelEn}</span>
            <span className="v5-state-tag" data-state={conversation.state}>{conversationStateLabel(conversation.state, locale)}</span>
            {replaying && (
              <span className="v5-replay-tag">
                <History size={12} />
                {t(
                  locale,
                  `历史回放 · 只读 · ${timeWithSeconds(replay.view?.asOf ?? view.replay?.asOf ?? '')}`,
                  `Historical replay · read-only · ${timeWithSeconds(replay.view?.asOf ?? view.replay?.asOf ?? '')}`,
                )}
              </span>
            )}
            {view.members.map((member) => (
              <span className="v5-member-tag" key={member.id}>{member.projectCode} · {member.displayName}</span>
            ))}
            {view.activeHoldId && (
              <span className="v5-hold-tag"><ShieldAlert size={13} /> {t(locale, '调度已暂缓', 'Dispatch held')}</span>
            )}
          </div>
        </div>
        <div className="v5-header-tools">
          {team && (
            <div className="v5-surface-tabs" role="tablist" aria-label={t(locale, '会话工作面', 'Conversation surface')}>
              <button
                role="tab"
                aria-selected={surface === 'conversation'}
                data-active={surface === 'conversation'}
                onClick={() => updateCollabUi({ ...collabUi, surface: 'conversation' })}
              >
                <MessageSquare size={14} /> {t(locale, '对话', 'Conversation')}
              </button>
              <button
                role="tab"
                aria-selected={surface === 'collaboration'}
                data-active={surface === 'collaboration'}
                onClick={() => updateCollabUi({ ...collabUi, surface: 'collaboration' })}
              >
                <Users size={14} /> {t(locale, '协作', 'Collaboration')}
                <span>{view.members.length} {t(locale, '仓', 'repos')}</span>
              </button>
            </div>
          )}
          {team && (
            <CollaborationPulse
              locale={locale}
              view={view}
              model={model}
              active={surface === 'collaboration'}
              onOpen={() => updateCollabUi({ ...collabUi, surface: 'collaboration', lens: 'star' })}
            />
          )}
          <button className="v5-icon-button" onClick={onRefresh} aria-label={t(locale, '刷新会话', 'Refresh conversation')}><RefreshCw size={15} /></button>
          {surface === 'conversation' && (
            <button className="v5-icon-button" onClick={onToggleContext} aria-label={contextOpen ? t(locale, '收起上下文', 'Hide context') : t(locale, '展开上下文', 'Show context')}>
              {contextOpen ? <PanelRightClose size={16} /> : <PanelRightOpen size={16} />}
            </button>
          )}
        </div>
      </header>

      {conversation.state === 'canceled' && (
        <div className="v5-banner is-danger" role="status">
          <AlertTriangle size={15} />
          {t(locale, '会话已取消：历史保持只读，不再派发任何新工作；已送达输入按实际结果收敛。', 'Conversation canceled: history is read-only and no new work is dispatched.')}
        </div>
      )}

      {replaying && (
        <div
          className={`v5-banner is-replay ${view.replay?.coverage === 'partial' ? 'is-partial' : ''}`}
          role="status"
          data-testid="replay-banner"
        >
          <History size={15} />
          <span>
            {t(
              locale,
              `历史回放 · 只读 · ${timeWithSeconds(replay.view?.asOf ?? view.replay?.asOf ?? '')} · 游标 ${replay.raw}${replay.cursor !== null ? `（#${replay.cursor}）` : ''}`,
              `Historical replay · read-only · ${timeWithSeconds(replay.view?.asOf ?? view.replay?.asOf ?? '')} · cursor ${replay.raw}${replay.cursor !== null ? ` (#${replay.cursor})` : ''}`,
            )}
            {view.replay?.coverage === 'partial' && (
              <>
                {' · '}
                <strong>
                  {t(
                    locale,
                    `记录不完整：${view.replay.unavailableReason ?? '部分历史记录缺失，当前展示最近可还原快照。'}`,
                    `Incomplete records: ${view.replay.unavailableReason ?? 'some history is missing; showing the nearest restorable snapshot.'}`,
                  )}
                </strong>
              </>
            )}
            {replay.liveHasNewEvents && (
              <>
                {' · '}
                <strong>{t(locale, '实时已有新事件（不会自动退出回放）', 'New live events exist (replay will not exit automatically)')}</strong>
              </>
            )}
            {replay.error && (
              <>
                {' · '}
                <strong className="v5-replay-error">{replay.error}</strong>
              </>
            )}
          </span>
          {replay.error && (
            <button className="v5-text-button" onClick={onRetryReplay} disabled={replay.loading}>
              {t(locale, '重试回放', 'Retry replay')}
            </button>
          )}
          <button className="v5-text-button" onClick={clearReplayCursor} disabled={replay.loading}>
            {t(locale, '回到实时', 'Return to live')}
          </button>
        </div>
      )}

      <RecoveryBanner
        locale={locale}
        view={view}
        readOnly={readOnly}
        onReconcileInput={onReconcileInput}
        onReconcileAttempt={onReconcileAttempt}
      />

      <RunControlBar
        locale={locale}
        view={view}
        activeStep={activeStep}
        activeTargets={activeTargets}
        busyAction={busyAction}
        stopPending={stopPending}
        readOnly={readOnly}
        replayMode={replaying}
        onStop={() => void stopCurrentRun()}
        onPause={() => void onAction('pause', {
          action: 'pause_dispatch',
          expectedConversationRevision: conversation.revision,
          reason: '用户暂缓后续',
        }, t(locale, '已暂缓后续调度；当前尝试会自然结束。', 'Later dispatch paused; active attempt continues.'))}
        onResume={() => {
          if (!view.activeHoldId) return
          void onAction('resume', {
            action: 'resume_dispatch',
            holdId: view.activeHoldId,
            expectedConversationRevision: conversation.revision,
          }, t(locale, '已恢复调度；剩余授权、依赖与容量门禁继续生效。', 'Dispatch resumed with remaining gates still enforced.'))
        }}
        onCancel={onOpenCancel}
      />

      <CoordinationPanels
        locale={locale}
        view={view}
        projects={projects}
        busyAction={busyAction}
        readOnly={readOnly}
        onAction={onAction}
      />

      <div className={`v5-body ${surface === 'collaboration' ? 'is-collab' : ''}`}>
        {surface === 'collaboration' ? (
          <CollaborationWorkspace
            locale={locale}
            view={view}
            model={model}
            ui={collabUi}
            readOnly={readOnly}
            onUiChange={updateCollabUi}
            onAskNode={handleAskNode}
            onOpenTimeline={openTimeline}
          />
        ) : (
          <section className="v5-timeline-panel" aria-label={t(locale, '会话时间线', 'Conversation timeline')}>
            <div
              className="v5-timeline"
              ref={timelineRef}
              onScroll={(event) => {
                const element = event.currentTarget
                const atBottom = element.scrollTop + element.clientHeight >= element.scrollHeight - 72
                followRef.current = atBottom
                if (atBottom) {
                  setUnreadCount(0)
                  setNotFollowing(false)
                } else {
                  setNotFollowing(true)
                }
              }}
              onMouseUp={() => {
                if (window.getSelection()?.toString().trim()) {
                  followRef.current = false
                  setNotFollowing(true)
                }
              }}
            >
              {hasOlder && (
                <div className="v5-history-top">
                  <button className="v5-outline-button" disabled={loadingOlder} onClick={() => void loadOlderAtTop()}>
                    {loadingOlder ? <LoaderCircle size={13} className="v5-spin" /> : <History size={13} />}
                    {loadingOlder ? t(locale, '正在加载更早记录…', 'Loading older records…') : t(locale, '加载更早记录', 'Load older records')}
                  </button>
                </div>
              )}
              {view.items.length === 0 ? (
                <div className="v5-empty-timeline">
                  <MessageSquare size={22} />
                  <p>{t(locale, '还没有记录。发送一条消息开始。', 'No items yet. Send a message to start.')}</p>
                </div>
              ) : (
                view.items.map((item) => (
                  <TimelineItem
                    key={item.id}
                    locale={locale}
                    item={item}
                    view={view}
                    attachments={attachments}
                    readOnly={readOnly}
                    onReconcileInput={(input) => onReconcileInput(input)}
                    onAskDiffLine={handleAskDiffLine}
                    onAction={onAction}
                    onPrepareFollowup={handlePrepareDeliveryFollowup}
                    onAuthorize={(planId, digest, version) => {
                      void onAction('authorize', {
                        action: 'authorize',
                        digest,
                        planId,
                        planVersion: version,
                        expectedConversationRevision: conversation.revision,
                      }, t(locale, `已确认并授权计划 v${version}；将只在授权范围内执行写入。`, `Plan v${version} authorized; execution is limited to its scope.`))
                    }}
                    busyAction={busyAction}
                  />
                ))
              )}
            </div>
            {(notFollowing || unreadCount > 0) && (
              <button className="v5-jump-latest" onClick={scrollToLatest}>
                <ArrowDown size={14} />
                {unreadCount > 0
                  ? t(locale, `有 ${unreadCount} 条新记录 · 回到最新`, `${unreadCount} new records · Jump to latest`)
                  : t(locale, '回到最新', 'Jump to latest')}
              </button>
            )}
          </section>
        )}

        {surface === 'conversation' && contextOpen && (
          <aside className="v5-context-drawer" aria-label={t(locale, '上下文抽屉', 'Context drawer')}>
            <div className="v5-context-section">
              <h2><Users size={14} /> {t(locale, '团队', 'Team')}</h2>
              <ul className="v5-team-list">
                {view.members.map((member) => {
                  const binding = view.bindings.find((entry) => entry.memberId === member.id && entry.state === 'active')
                    ?? view.bindings.find((entry) => entry.memberId === member.id)
                  const attempt = view.attempts.find((entry) => entry.memberId === member.id)
                  return (
                    <li key={member.id}>
                      <div>
                        <strong>{member.projectCode}</strong>
                        <span>{member.displayName} · {member.roleLabel}</span>
                      </div>
                      <small>
                        {binding ? `${binding.harness} · ${binding.protocol || t(locale, '待探测', 'pending')} · ${binding.state}` : t(locale, '尚未绑定执行配置', 'No execution binding yet')}
                        {attempt ? ` · ${attempt.harness} ${attempt.engineVersion}` : ''}
                      </small>
                    </li>
                  )
                })}
              </ul>
            </div>
            <div className="v5-context-section">
              <h2><History size={14} /> {t(locale, '执行尝试与证据', 'Attempts & evidence')}</h2>
              {contextAttempts.length === 0 ? (
                <p className="v5-muted-line">{t(locale, '还没有执行尝试。', 'No execution attempts yet.')}</p>
              ) : (
                <ul className="v5-attempt-list">
                  {contextAttempts.map((attempt) => (
                    <li key={attempt.id}>
                      <div className="v5-attempt-head">
                        <strong>{attempt.harness}</strong>
                        <span data-outcome={attempt.outcome}>{attemptStateLabel(attempt.outcome, locale)}</span>
                      </div>
                      <code>{attempt.id}</code>
                      <small>
                        {attempt.protocol || '—'} · {t(locale, '尝试', 'attempt')} #{attempt.attemptNo}
                        {attempt.recoveryState !== 'none' ? ` · ${recoveryStateLabel(attempt.recoveryState, locale)}` : ''}
                      </small>
                      {attempt.recoveryState !== 'none' && (
                        <small>{t(locale, '恢复核对', 'Recovery review')}: {attempt.recoveryReviewState} · rev {attempt.recoveryRevision}</small>
                      )}
                      {attempt.worktree && <small className="v5-worktree" title={attempt.worktree}><FileText size={11} /> {attempt.worktree.split(/[\\/]/).slice(-2).join('/')}</small>}
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div className="v5-context-section">
              <h2><Clock3 size={14} /> {t(locale, '当前门禁', 'Current gates')}</h2>
              <dl className="v5-gate-list">
                <div>
                  <dt>{t(locale, '授权', 'Authorization')}</dt>
                  <dd>
                    {view.plan
                      ? view.plan.authorized
                        ? t(locale, `已授权计划 v${view.plan.version}`, `Plan v${view.plan.version} authorized`)
                        : t(locale, `等待授权计划 v${view.plan.version}`, `Plan v${view.plan.version} awaiting authorization`)
                      : t(locale, '尚未生成方案', 'No plan yet')}
                  </dd>
                </div>
                <div>
                  <dt>{t(locale, '写权限', 'Write access')}</dt>
                  <dd>
                    {view.plan?.authorized
                      ? t(locale, '仅当前计划与隔离工作树', 'Current plan in isolated worktree only')
                      : t(locale, '只读调查', 'Read-only investigation')}
                  </dd>
                </div>
                <div><dt>{t(locale, '队列', 'Queue')}</dt><dd>{t(locale, `${queueInputs(view).length} 条`, `${queueInputs(view).length} items`)}</dd></div>
              </dl>
            </div>
          </aside>
        )}
      </div>

      <InputQueueStrip
        locale={locale}
        view={view}
        attachments={attachments}
        readOnly={readOnly}
        onChanged={onInputChanged}
        onAnnounce={onAnnounce}
        onReconcileInput={onReconcileInput}
      />

      <ConversationComposer
        locale={locale}
        view={view}
        descriptors={descriptors}
        attachments={attachments}
        draft={liveDraft}
        warningCodes={warningCodes}
        staleRefCount={staleRefCount}
        notice={draftNotice}
        focusToken={composerFocusToken}
        readOnly={readOnly}
        replayMode={replaying}
        onChange={setDraft}
        onAttachmentUploaded={handleAttachmentUploaded}
        onAttachmentRemoved={handleAttachmentRemoved}
        onSubmitted={handleDraftSubmitted}
        onSent={(message) => {
          onAnnounce(message)
          onInputChanged()
        }}
        onError={(message) => onAnnounce(message)}
      />

      {!readOnly && cancelOpen && (
        <CancelDialog
          locale={locale}
          view={view}
          busy={busyAction === 'cancel'}
          onClose={onCloseCancel}
          onConfirm={async () => {
            const ok = await onAction('cancel', {
              action: 'cancel',
              confirm: true,
              expectedConversationRevision: conversation.revision,
              reason: '用户确认取消会话',
            }, t(locale, '会话已取消，未送达输入已转为 canceled。', 'Conversation canceled; undelivered inputs are canceled.'))
            if (ok) onCloseCancel()
          }}
        />
      )}

      {!readOnly && reconcileInput && (
        <ReconcileInputDialog
          locale={locale}
          input={reconcileInput}
          onClose={onCloseReconcileInput}
          onSubmit={async (payload) => {
            try {
              await reconcileConversationInput(reconcileInput.id, payload)
              onCloseReconcileInput()
              onInputChanged()
              onAnnounce(t(locale, '已追加人工核对记录。', 'Reconciliation record appended.'))
            } catch (error) {
              onAnnounce(apiErrorMessage(error, locale))
            }
          }}
        />
      )}

      {!readOnly && reconcileAttempt && (
        <ReconcileAttemptDialog
          locale={locale}
          view={view}
          attemptId={reconcileAttempt}
          onClose={onCloseReconcileAttempt}
          onSubmit={async (payload) => {
            const ok = await onAction('reconcile_recovery', {
              action: 'reconcile_recovery',
              attemptId: reconcileAttempt,
              ...payload,
            }, t(locale, '已追加恢复核对记录；不会自动重试。', 'Recovery review recorded; no automatic retry.'))
            if (ok) onCloseReconcileAttempt()
          }}
        />
      )}
      {!readOnly && pendingAsk && (
        <div
          className="v5-modal-backdrop"
          role="presentation"
          onKeyDown={(event) => { if (event.key === 'Escape') setPendingAsk(null) }}
        >
          <div className="v5-modal" role="dialog" aria-modal="true" aria-label={t(locale, '确认追问收件人', 'Confirm question recipient')}>
            <h2>{t(locale, '保留当前草稿，确认收件人', 'Keep the draft and confirm the recipient')}</h2>
            <p className="v5-modal-text">
              {t(locale, '共享草稿里已有正文。要把引用关联到当前节点，是否同时切换收件人？正文不会被覆盖，也不会自动发送。', 'The shared draft already contains text. Adding the node reference can either switch the recipient or keep it; your text is preserved and nothing is sent.')}
            </p>
            <div className="v5-recipient-diff">
              <div><span>{t(locale, '当前收件人', 'Current recipient')}</span><strong>{recipientLabel(liveDraft.recipient, view.members, locale)}</strong></div>
              <div><span>{t(locale, '节点收件人', 'Node recipient')}</span><strong>{askTargetLabel(pendingAsk.target, view.members, locale)}</strong></div>
            </div>
            <blockquote className="v5-modal-quote">{liveDraft.body}</blockquote>
            <div className="v5-modal-actions v5-modal-actions-wrap">
              <button className="v5-text-button" onClick={() => setPendingAsk(null)}>{t(locale, '取消', 'Cancel')}</button>
              <button className="v5-outline-button" onClick={() => applyAskTarget(pendingAsk.target, pendingAsk.action, true)}>
                {t(locale, '保留原收件人并追加引用', 'Keep recipient, add reference')}
              </button>
              <button className="v5-primary" onClick={() => applyAskTarget(pendingAsk.target, pendingAsk.action, false)}>
                {t(locale, '切换收件人并保留正文', 'Switch recipient, keep text')}
              </button>
            </div>
          </div>
        </div>
      )}
      {busyAction && (
        <div className="v5-action-pending" role="status"><LoaderCircle size={13} className="v5-spin" /> {t(locale, '正在提交控制动作…', 'Submitting control action…')}</div>
      )}
    </div>
  )
}

// ------------------------------------------------------------- Recovery

function RecoveryBanner({
  locale,
  view,
  readOnly,
  onReconcileInput,
  onReconcileAttempt,
}: {
  locale: Locale
  view: ConversationProjection
  readOnly: boolean
  onReconcileInput: (input: UserInput) => void
  onReconcileAttempt: (attemptId: string) => void
}) {
  const unknowns = unknownInputs(view)
  const recoveries = recoveryAttempts(view)
  if (unknowns.length === 0 && recoveries.length === 0) return null
  return (
    <section className="v5-recovery-banner" aria-label={t(locale, '需要人工核对', 'Needs manual reconciliation')}>
      <div className="v5-recovery-title"><AlertTriangle size={15} /> {t(locale, '存在结果未知或中断的执行，自动流程已停止，不会自动重放', 'Unknown/interrupted results require review; automatic replay is blocked')}</div>
      {unknowns.map((input) => (
        <div className="v5-recovery-row" key={input.id}>
          <span>
            {t(locale, '输入', 'Input')} <code>{input.id}</code> · {t(locale, '结果未知', 'unknown')} · {input.reason || t(locale, '等待核对', 'awaiting review')}
          </span>
          <button className="v5-outline-button" disabled={readOnly} onClick={() => onReconcileInput(input)}>{t(locale, '核对输入', 'Reconcile input')}</button>
        </div>
      ))}
      {recoveries.map((entry) => (
        <div className="v5-recovery-row" key={entry.attempt.id}>
          <span>
            {t(locale, '尝试', 'Attempt')} <code>{entry.attempt.id}</code> · {recoveryStateLabel(entry.attempt.recoveryState, locale)} · {entry.attempt.recoveryReviewState} · rev {entry.attempt.recoveryRevision}
          </span>
          <button className="v5-outline-button" disabled={readOnly} onClick={() => onReconcileAttempt(entry.attempt.id)}>{t(locale, '核对恢复', 'Review recovery')}</button>
        </div>
      ))}
    </section>
  )
}

function ReconcileInputDialog({
  locale,
  input,
  onClose,
  onSubmit,
}: {
  locale: Locale
  input: UserInput
  onClose: () => void
  onSubmit: (payload: { revision: number; outcome: 'applied' | 'rejected' | 'canceled'; note?: string; evidenceRefs?: string[] }) => Promise<void>
}) {
  const [outcome, setOutcome] = useState<'applied' | 'rejected' | 'canceled'>('canceled')
  const [note, setNote] = useState('')
  const [evidence, setEvidence] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  return (
    <div className="v5-modal-backdrop" role="presentation" onKeyDown={(event) => { if (event.key === 'Escape') onClose() }}>
      <div className="v5-modal" role="dialog" aria-modal="true" aria-label={t(locale, '核对未知输入', 'Reconcile unknown input')}>
        <h2>{t(locale, '核对未知输入', 'Reconcile unknown input')}</h2>
        <p className="v5-modal-text">{t(locale, '原始记录不会删除；核对只追加结论，不重投。', 'Original records stay intact; reconciliation only appends a conclusion and never re-delivers.')}</p>
        <div className="v5-modal-quote">{input.body}</div>
        <label className="v5-field">
          <span>{t(locale, '核对结论', 'Outcome')}</span>
          <select value={outcome} onChange={(event) => setOutcome(event.target.value as typeof outcome)}>
            <option value="canceled">{t(locale, '确认未生效，按取消归档', 'Not applied, archive as canceled')}</option>
            <option value="applied">{t(locale, '确认已应用', 'Applied')}</option>
            <option value="rejected">{t(locale, '确认被拒绝', 'Rejected')}</option>
          </select>
        </label>
        <label className="v5-field">
          <span>{t(locale, '说明（与证据至少填写一项）', 'Note (or evidence, at least one)')}</span>
          <textarea value={note} onChange={(event) => setNote(event.target.value)} rows={3} />
        </label>
        <label className="v5-field">
          <span>{t(locale, '公开证据引用（每行一个）', 'Public evidence refs (one per line)')}</span>
          <textarea value={evidence} onChange={(event) => setEvidence(event.target.value)} rows={2} />
        </label>
        {error && <div className="v5-inline-error" role="alert">{error}</div>}
        <div className="v5-modal-actions">
          <button className="v5-text-button" onClick={onClose}>{t(locale, '取消', 'Cancel')}</button>
          <button
            className="v5-primary"
            disabled={busy}
            onClick={async () => {
              setBusy(true)
              setError('')
              try {
                await onSubmit({
                  revision: input.revision,
                  outcome,
                  ...(note.trim() ? { note: note.trim() } : {}),
                  evidenceRefs: evidence.split(/\r?\n/).map((item) => item.trim()).filter(Boolean),
                })
              } catch (caught) {
                setError(apiErrorMessage(caught, locale))
              } finally {
                setBusy(false)
              }
            }}
          >
            {t(locale, '追加核对记录', 'Append reconciliation')}
          </button>
        </div>
      </div>
    </div>
  )
}

function ReconcileAttemptDialog({
  locale,
  view,
  attemptId,
  onClose,
  onSubmit,
}: {
  locale: Locale
  view: ConversationProjection
  attemptId: string
  onClose: () => void
  onSubmit: (payload: { expectedRecoveryRevision: number; finding: 'no_side_effect' | 'changes_preserved' | 'cleanup_required'; note?: string; evidenceRefs?: string[] }) => Promise<void>
}) {
  const attempt = view.attempts.find((entry) => entry.id === attemptId)
  const [finding, setFinding] = useState<'no_side_effect' | 'changes_preserved' | 'cleanup_required'>('no_side_effect')
  const [note, setNote] = useState('')
  const [evidence, setEvidence] = useState('')
  const [busy, setBusy] = useState(false)
  if (!attempt) return null
  return (
    <div className="v5-modal-backdrop" role="presentation" onKeyDown={(event) => { if (event.key === 'Escape') onClose() }}>
      <div className="v5-modal" role="dialog" aria-modal="true" aria-label={t(locale, '核对执行恢复', 'Review attempt recovery')}>
        <h2>{t(locale, '核对执行恢复', 'Review attempt recovery')}</h2>
        <p className="v5-modal-text">
          {t(locale, '不会改写历史恢复状态，也不会自动重试；选择 cleanup_required 会继续阻止写入。', 'Historical recovery state is preserved and nothing retries automatically. cleanup_required keeps writes blocked.')}
        </p>
        <div className="v5-modal-quote">
          <code>{attempt.id}</code> · {recoveryStateLabel(attempt.recoveryState, locale)} · {attempt.recoveryReviewState} · rev {attempt.recoveryRevision}
          <br />
          {attempt.worktree && <span>{attempt.worktree}</span>}
        </div>
        <label className="v5-field">
          <span>{t(locale, '核对发现', 'Finding')}</span>
          <select value={finding} onChange={(event) => setFinding(event.target.value as typeof finding)}>
            <option value="no_side_effect">{t(locale, '无副作用', 'No side effect')}</option>
            <option value="changes_preserved">{t(locale, '变更已保留（只核对，不自动继续）', 'Changes preserved (no auto resume)')}</option>
            <option value="cleanup_required">{t(locale, '仍需清理（继续阻止写入）', 'Cleanup required (writes stay blocked)')}</option>
          </select>
        </label>
        <label className="v5-field">
          <span>{t(locale, '说明（与证据至少填写一项）', 'Note (or evidence, at least one)')}</span>
          <textarea value={note} onChange={(event) => setNote(event.target.value)} rows={3} />
        </label>
        <label className="v5-field">
          <span>{t(locale, '公开证据引用（每行一个）', 'Public evidence refs (one per line)')}</span>
          <textarea value={evidence} onChange={(event) => setEvidence(event.target.value)} rows={2} />
        </label>
        <div className="v5-modal-actions">
          <button className="v5-text-button" onClick={onClose}>{t(locale, '取消', 'Cancel')}</button>
          <button
            className="v5-primary"
            disabled={busy}
            onClick={async () => {
              setBusy(true)
              try {
                await onSubmit({
                  expectedRecoveryRevision: attempt.recoveryRevision,
                  finding,
                  ...(note.trim() ? { note: note.trim() } : {}),
                  evidenceRefs: evidence.split(/\r?\n/).map((item) => item.trim()).filter(Boolean),
                })
              } finally {
                setBusy(false)
              }
            }}
          >
            {t(locale, '追加恢复核对', 'Append recovery review')}
          </button>
        </div>
      </div>
    </div>
  )
}

// ----------------------------------------------------------- Control bar

function RunControlBar({
  locale,
  view,
  activeStep,
  activeTargets,
  busyAction,
  stopPending,
  readOnly,
  replayMode,
  onStop,
  onPause,
  onResume,
  onCancel,
}: {
  locale: Locale
  view: ConversationProjection
  activeStep: WorkConversationItem | undefined
  activeTargets: Array<{ attemptId: string; projectCode: string; harness: string }>
  busyAction: string
  stopPending: string[] | null
  readOnly: boolean
  replayMode: boolean
  onStop: () => void
  onPause: () => void
  onResume: () => void
  onCancel: () => void
}) {
  const conversation = view.conversation
  const active = activeAttemptFor(view)
  const locked = readOnly || conversation.state === 'canceled' || conversation.state === 'archived'
  const targetLabels = activeTargets.map((target) => target.projectCode || target.harness || target.attemptId)
  const targetSummary = targetLabels.join(' / ')
  const multi = activeTargets.length > 1
  const pendingDecisionCount = (view.decisions ?? []).filter((decision) => decision.state === 'pending').length
  const awaitingAuthorization = view.plan?.state === 'proposed' && !view.plan.authorized
  const awaitingDelivery = view.currentDelivery?.state === 'pending'
  const waitingOnUser = awaitingAuthorization || awaitingDelivery || pendingDecisionCount > 0
  return (
    <section className="v5-run-bar" aria-label={t(locale, '运行控制', 'Run controls')}>
      <div className="v5-run-status">
        {active ? (
          <>
            <LoaderCircle size={15} className="v5-spin" />
            <span>
              {multi
                ? t(locale, `正在执行 ${activeTargets.length} 路 · ${targetSummary}`, `Running ${activeTargets.length} attempts · ${targetSummary}`)
                : <>{t(locale, '正在执行', 'Running')} · {active.harness} · <code>{active.id}</code></>}
            </span>
            {multi && (
              <span className="v5-run-targets">
                {activeTargets.map((target) => (
                  <code key={target.attemptId}>{target.projectCode || target.harness}:{target.attemptId}</code>
                ))}
              </span>
            )}
            {activeStep?.body && <span className="v5-run-activity">· {activeStep.body}</span>}
          </>
        ) : (
          <>
            {waitingOnUser ? <Clock3 size={15} /> : <CircleCheck size={15} />}
            <span>
              {replayMode
                ? t(locale, '历史回放 · 只读', 'Historical replay · read-only')
                : locked
                  ? t(locale, '会话只读', 'Conversation read-only')
                  : awaitingAuthorization
                    ? t(locale, `方案 v${view.plan!.version} 待授权，等待你的确认`, `Plan v${view.plan!.version} awaiting your authorization`)
                    : awaitingDelivery
                      ? t(locale, '交付待核对，等待你的签收决定', 'Delivery awaiting your review and sign-off')
                      : pendingDecisionCount > 0
                        ? t(locale, `有 ${pendingDecisionCount} 项待决策，等待你的处理`, `${pendingDecisionCount} decisions awaiting your input`)
                        : view.activeHoldId
                          ? t(locale, '后续派发已暂缓，等待恢复调度', 'Dispatch paused; resume to continue')
                          : t(locale, '当前空闲，等待下一条输入', 'Idle; waiting for the next input')}
            </span>
          </>
        )}
      </div>
      <div className="v5-run-buttons">
        <button
          className="v5-outline-button"
          onClick={onStop}
          disabled={locked || !view.capabilities.canStop || !!stopPending || busyAction === 'stop'}
          title={activeTargets.length ? activeTargets.map((target) => `${target.projectCode || target.harness || 'attempt'} · ${target.attemptId}`).join('\n') : undefined}
        >
          {stopPending || busyAction === 'stop' ? <LoaderCircle size={14} className="v5-spin" /> : <Square size={14} />}
          {stopPending
            ? t(locale, '停止中…', 'Stopping…')
            : multi
              ? t(locale, `停止本轮（${activeTargets.length} 路）`, `Stop this turn (${activeTargets.length})`)
              : t(locale, '停止本轮', 'Stop this turn')}
        </button>
        <button
          className="v5-outline-button"
          onClick={onPause}
          disabled={locked || !view.capabilities.canPause || busyAction === 'pause'}
        >
          {t(locale, '暂缓后续', 'Pause later dispatch')}
        </button>
        <button
          className="v5-outline-button"
          onClick={onResume}
          disabled={locked || !view.capabilities.canResume || busyAction === 'resume'}
          title={view.activeHoldId ? `holdId: ${view.activeHoldId}` : undefined}
        >
          {t(locale, '恢复调度', 'Resume dispatch')}
        </button>
        <button
          className="v5-outline-button is-danger"
          onClick={onCancel}
          disabled={locked || !view.capabilities.canCancel}
        >
          {t(locale, '取消会话', 'Cancel conversation')}
        </button>
      </div>
      <p className="v5-run-hint">
        {t(
          locale,
          multi
            ? `“停止本轮”会先持久化暂缓，再终止 ${activeTargets.length} 个精确目标尝试（${targetSummary}）；其它成员不会被误停。恢复调度不会代替首次计划授权。`
            : '“停止本轮”会先持久化暂缓再终止精确目标尝试；恢复调度不会代替首次计划授权。',
          multi
            ? `"Stop this turn" persists a hold before stopping ${activeTargets.length} exact attempts (${targetSummary}); other members are not stopped. Resuming never replaces plan authorization.`
            : '"Stop this turn" persists a hold before stopping exact target attempts; resuming never replaces plan authorization.',
        )}
      </p>
    </section>
  )
}

// ------------------------------------------------------------- Timeline

function TimelineItem({
  locale,
  item,
  view,
  attachments,
  readOnly,
  onReconcileInput,
  onAskDiffLine,
  onAction,
  onPrepareFollowup,
  onAuthorize,
  busyAction,
}: {
  locale: Locale
  item: WorkConversationItem
  view: ConversationProjection
  attachments: AttachmentRecord[]
  readOnly: boolean
  onReconcileInput: (input: UserInput) => void
  onAskDiffLine: (ref: ContextRef) => void
  onAction: ConversationActionHandler
  onPrepareFollowup: () => void
  onAuthorize: (planId: string, digest: string, version: number) => void
  busyAction: string
}) {
  const author = itemAuthorLabel(item, view.members, locale)
  if (item.kind === 'delivery') {
    const deliveryId = typeof item.payload.deliveryRevisionId === 'string'
      ? item.payload.deliveryRevisionId
      : item.sourceId
    const delivery = deliveryId
      ? (view.deliveries ?? []).find((entry) => entry.id === deliveryId)
        ?? (view.currentDelivery?.id === deliveryId ? view.currentDelivery : undefined)
      : undefined
    if (item.sourceType === 'delivery_report' && delivery) {
      return (
        <div className="v5-delivery-item" data-seq={item.seq} data-kind="delivery">
          <DeliveryCard
            locale={locale}
            view={view}
            delivery={delivery}
            itemBody={item.body}
            itemCreatedAt={item.createdAt}
            busyAction={busyAction}
            readOnly={readOnly}
            onAction={onAction}
            onPrepareFollowup={onPrepareFollowup}
          />
        </div>
      )
    }
    const fallbackRevision = typeof item.payload.revision === 'number' ? item.payload.revision : delivery?.revision
    const fallbackState = typeof item.payload.state === 'string' ? item.payload.state : delivery?.state ?? 'draft'
    return (
      <div className="v5-delivery-item" data-seq={item.seq} data-kind="delivery">
        <DeliveryDraftNotice
          locale={locale}
          body={item.body}
          state={fallbackState}
          revision={fallbackRevision}
          createdAt={item.createdAt}
        />
      </div>
    )
  }
  if (item.kind === 'plan') {
    const steps = Array.isArray(item.payload.steps)
      ? (item.payload.steps as Array<{ id?: string; projectCode?: string; title?: string; description?: string; acceptance?: string[]; state?: string }>)
      : []
    const version = typeof item.payload.version === 'number' ? item.payload.version : 1
    const planState = typeof item.payload.state === 'string' ? item.payload.state : 'proposed'
    const authorized = item.payload.authorized === true || view.plan?.authorized === true && view.plan.id === item.payload.planId
    const digest = typeof item.payload.digest === 'string' ? item.payload.digest : ''
    const planId = typeof item.payload.planId === 'string' ? item.payload.planId : ''
    const stateLabel = planState === 'implemented'
      ? t(locale, '已执行', 'Implemented')
      : planState === 'executing'
        ? t(locale, '执行中', 'Executing')
        : planState === 'blocked'
          ? t(locale, '受阻', 'Blocked')
          : planState === 'authorized'
            ? t(locale, '已授权', 'Authorized')
            : t(locale, '等待授权', 'Awaiting authorization')
    return (
      <article className="v5-item v5-plan-card" data-kind="plan" data-seq={item.seq} data-state={planState}>
        <div className="v5-plan-head">
          <div>
            <span className="v5-eyebrow">{t(locale, `执行方案 v${version}`, `Execution plan v${version}`)}</span>
            <strong>{stateLabel}</strong>
          </div>
          {authorized && <span className="v5-chip"><Check size={12} /> {t(locale, '已授权当前摘要', 'Current digest authorized')}</span>}
        </div>
        {typeof item.payload.summary === 'string' && <p className="v5-plan-summary">{item.payload.summary}</p>}
        <ol className="v5-plan-steps">
          {steps.map((step, index) => (
            <li key={step.id ?? index} data-state={step.state}>
              <div className="v5-plan-step-head">
                <span className="v5-plan-step-index">{index + 1}</span>
                <strong>{step.projectCode ?? '—'}</strong>
                <span>{step.title}</span>
              </div>
              {step.description && <p>{step.description}</p>}
              {Array.isArray(step.acceptance) && step.acceptance.length > 0 && (
                <ul className="v5-plan-acceptance">
                  {step.acceptance.map((line, lineIndex) => <li key={lineIndex}>{line}</li>)}
                </ul>
              )}
              {step.state && <small>{t(locale, `步骤状态：${step.state}`, `Step state: ${step.state}`)}</small>}
            </li>
          ))}
        </ol>
        <div className="v5-plan-actions">
          {!authorized && digest && !readOnly && view.conversation.state !== 'canceled' && view.conversation.state !== 'archived' ? (
            <button
              className="v5-primary"
              disabled={busyAction === 'authorize'}
              onClick={() => onAuthorize(planId, digest, version)}
            >
              {busyAction === 'authorize' ? <LoaderCircle size={14} className="v5-spin" /> : <ShieldAlert size={14} />}
              {t(locale, `确认并授权计划 v${version}`, `Confirm and authorize plan v${version}`)}
            </button>
          ) : (
            <span className="v5-muted-line">
              {authorized
                ? t(locale, '授权绑定当前计划版本与内容摘要；范围或验收变化会生成新修订。', 'Authorization binds this plan version and digest; scope changes create a new revision.')
                : t(locale, '会话只读，不能授权。', 'Conversation is read-only; authorization is unavailable.')}
            </span>
          )}
          {!authorized && <span className="v5-muted-line">{t(locale, '普通“继续”消息不构成授权。', 'A plain "continue" message does not authorize.')}</span>}
        </div>
      </article>
    )
  }
  if (item.kind === 'change') {
    const files = Array.isArray(item.payload.files)
      ? (item.payload.files as Array<{ path?: string; additions?: number; deletions?: number; status?: string }>)
      : []
    const commit = typeof item.payload.commit === 'string' ? item.payload.commit : ''
    const patch = typeof item.payload.patch === 'string' ? item.payload.patch : ''
    const patchHash = typeof item.payload.patchHash === 'string' ? item.payload.patchHash : ''
    const projectId = typeof item.payload.projectId === 'string' ? item.payload.projectId : ''
    return (
      <article className="v5-item v5-change-card" data-kind="change" data-seq={item.seq}>
        <div className="v5-item-head">
          <strong>{author}</strong>
          <span>{timeLabel(item.createdAt)}</span>
          {commit && <span className="v5-chip"><FileText size={11} /> commit {commit.slice(0, 8)}</span>}
          {typeof item.payload.patchHash === 'string' && <span className="v5-chip">{t(locale, '补丁已校验', 'Patch hashed')}</span>}
        </div>
        <p className="v5-change-summary">{item.body}</p>
        {files.length > 0 && (
          <ul className="v5-change-files">
            {files.map((file, index) => (
              <li key={`${file.path}-${index}`}>
                <code>{file.path}</code>
                <span className="v5-add">+{file.additions ?? 0}</span>
                <span className="v5-del">-{file.deletions ?? 0}</span>
              </li>
            ))}
          </ul>
        )}
        {patch && (
          <ChangeDiffView
            locale={locale}
            patch={patch}
            patchHash={patchHash}
            commit={commit}
            projectId={projectId}
            readOnly={readOnly}
            onAskLine={onAskDiffLine}
          />
        )}
      </article>
    )
  }
  if (item.kind === 'test') {
    const passed = typeof item.payload.passed === 'number' ? item.payload.passed : 0
    const failed = typeof item.payload.failed === 'number' ? item.payload.failed : 0
    return (
      <article className="v5-item v5-test-card" data-kind="test" data-seq={item.seq} data-failed={failed > 0}>
        <div className="v5-item-head">
          <strong>{failed > 0 ? <CircleAlert size={13} /> : <CircleCheck size={13} />} {t(locale, '测试与检查', 'Tests & checks')}</strong>
          <span>{timeLabel(item.createdAt)}</span>
        </div>
        <p>{item.body}</p>
        <div className="v5-test-counts">
          <span className="v5-add">{passed} {t(locale, '通过', 'passed')}</span>
          <span className={failed > 0 ? 'v5-del' : ''}>{failed} {t(locale, '失败', 'failed')}</span>
        </div>
        {typeof item.payload.summary === 'string' && (
          <details className="v5-diff-details">
            <summary>{t(locale, '展开测试输出', 'Show test output')}</summary>
            <pre>{item.payload.summary}</pre>
          </details>
        )}
      </article>
    )
  }
  if (item.kind === 'decision') {
    return (
      <article className="v5-item v5-decision-card" data-kind="decision" data-seq={item.seq}>
        <div className="v5-item-head">
          <strong><ShieldAlert size={13} /> {t(locale, '正式决定与授权', 'Decision & authorization')}</strong>
          <span>{timeLabel(item.createdAt)}</span>
        </div>
        <p>{item.body}</p>
      </article>
    )
  }
  if (item.kind === 'message' && item.sourceType === 'user_input') {
    const status = typeof item.payload.status === 'string' ? item.payload.status : undefined
    const inputId = typeof item.payload.inputId === 'string' ? item.payload.inputId : undefined
    const input = inputId ? view.inputs.find((entry) => entry.id === inputId) : undefined
    const payloadAttachmentIds = attachmentIdsFromItem(item)
    const attachmentIds = payloadAttachmentIds.length > 0 ? payloadAttachmentIds : (input?.attachmentIds ?? [])
    return (
      <article className="v5-item v5-item-user" data-kind="user-input" data-seq={item.seq}>
        <div className="v5-item-head">
          <strong>{author}</strong>
          <span>{timeLabel(item.createdAt)}</span>
          {input && (
            <span className="v5-chip">{inputTimingLabel(input, locale)}</span>
          )}
          {status && (
            <span className="v5-chip" data-state={status}>{inputStateLabel(status as UserInput['state'], locale)}</span>
          )}
          {attachmentIds.length > 0 && (
            <span className="v5-chip"><Paperclip size={11} /> {attachmentIds.length}</span>
          )}
        </div>
        <div className="v5-bubble v5-bubble-user">{item.body}</div>
        <AttachmentChips
          locale={locale}
          attachmentIds={attachmentIds}
          attachments={attachments}
          readOnly
        />
        {input?.state === 'unknown' && (
          <div className="v5-item-recovery">
            <span>{input.reason || t(locale, '结果未知，等待人工核对', 'Unknown, awaiting reconciliation')}</span>
            <button className="v5-outline-button" disabled={readOnly} onClick={() => onReconcileInput(input)}>{t(locale, '核对', 'Reconcile')}</button>
          </div>
        )}
      </article>
    )
  }
  if (item.kind === 'message' && item.sourceType === 'attempt_reply') {
    const notice = replyContextNotice(item, locale)
    const streaming = item.payload.state === 'partial'
    return (
      <article className="v5-item v5-item-agent" data-kind="reply" data-seq={item.seq}>
        <div className="v5-item-head">
          <strong>{author}</strong>
          <span>{timeLabel(item.createdAt)}</span>
          {notice && <span className="v5-chip is-context"><CornerDownRight size={11} /> {notice}</span>}
          {streaming && <span className="v5-chip"><LoaderCircle size={11} className="v5-spin" /> {t(locale, '生成中', 'Streaming')}</span>}
        </div>
        <div className="v5-bubble v5-bubble-agent">
          {(item.body ?? '').split('\n').map((line, index) => (
            <p key={index}>{renderInlineCode(line)}</p>
          ))}
        </div>
      </article>
    )
  }
  if (item.kind === 'activity') {
    const state = typeof item.payload.state === 'string' ? item.payload.state : 'completed'
    return (
      <article className="v5-item v5-activity" data-kind="activity" data-seq={item.seq} data-state={state}>
        {state === 'running' ? <LoaderCircle size={13} className="v5-spin" /> : <Check size={13} />}
        <span>{author}</span>
        <span>{item.body}</span>
      </article>
    )
  }
  if (item.kind === 'recovery') {
    return (
      <article className="v5-item v5-recovery-card" data-kind="recovery" data-seq={item.seq}>
        <div className="v5-item-head">
          <strong><AlertTriangle size={13} /> {t(locale, '恢复与核对', 'Recovery & reconciliation')}</strong>
          <span>{timeLabel(item.createdAt)}</span>
        </div>
        <p>{item.body}</p>
        {Array.isArray(item.payload.evidenceRefs) && item.payload.evidenceRefs.length > 0 && (
          <div className="v5-evidence-refs">
            {item.payload.evidenceRefs.map((ref, index) => <code key={index}>{String(ref)}</code>)}
          </div>
        )}
      </article>
    )
  }
  if (item.kind === 'system') {
    return (
      <article className="v5-item v5-system" data-kind="system" data-seq={item.seq}>
        <span className="v5-system-icon" aria-hidden="true"><Activity size={12} /></span>
        <span>{item.body}</span>
        <span className="v5-system-time">{timeLabel(item.createdAt)}</span>
      </article>
    )
  }
  return (
    <article className="v5-item v5-generic-card" data-kind={item.kind} data-seq={item.seq}>
      <div className="v5-item-head">
        <strong>{item.kind}</strong>
        <span>{timeLabel(item.createdAt)}</span>
      </div>
      {item.body && <p>{item.body}</p>}
    </article>
  )
}

function renderInlineCode(text: string) {
  const parts = text.split(/(`[^`]+`)/g)
  return parts.map((part, index) =>
    part.startsWith('`') && part.endsWith('`') && part.length > 2
      ? <code key={index}>{part.slice(1, -1)}</code>
      : <span key={index}>{part}</span>,
  )
}

// -------------------------------------------------------------- Queue strip

function InputQueueStrip({
  locale,
  view,
  attachments,
  readOnly,
  onChanged,
  onAnnounce,
  onReconcileInput,
}: {
  locale: Locale
  view: ConversationProjection
  attachments: AttachmentRecord[]
  readOnly: boolean
  onChanged: () => void
  onAnnounce: (value: string) => void
  onReconcileInput: (input: UserInput) => void
}) {
  const items = queueInputs(view)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editText, setEditText] = useState('')
  const [editError, setEditError] = useState('')
  const [busyId, setBusyId] = useState('')

  useEffect(() => {
    if (readOnly) setEditingId(null)
  }, [readOnly])

  if (items.length === 0) return null

  const edit = async (input: UserInput) => {
    if (!editText.trim()) {
      setEditError(t(locale, '正文不能为空。', 'Message body is required.'))
      return
    }
    setBusyId(input.id)
    setEditError('')
    try {
      await patchConversationInput(input.id, { revision: input.revision, body: editText.trim() })
      setEditingId(null)
      onAnnounce(t(locale, '排队输入已更新。', 'Queued input updated.'))
      onChanged()
    } catch (error) {
      setEditError(`${apiErrorMessage(error, locale)} ${t(locale, '你编辑的文本已保留。', 'Your edited text is preserved.')}`)
    } finally {
      setBusyId('')
    }
  }

  const withdraw = async (input: UserInput) => {
    setBusyId(input.id)
    setEditError('')
    try {
      await deleteConversationInput(input.id, input.revision)
      onAnnounce(t(locale, '输入已撤回，保留只读回执。', 'Input withdrawn with a read-only receipt.'))
      onChanged()
    } catch (error) {
      setEditError(apiErrorMessage(error, locale))
    } finally {
      setBusyId('')
    }
  }

  const retime = async (input: UserInput, timing: 'auto' | 'after_turn') => {
    setBusyId(input.id)
    setEditError('')
    try {
      await patchConversationInput(input.id, { revision: input.revision, timing })
      onAnnounce(t(locale, '输入时机已更新。', 'Input timing updated.'))
      onChanged()
    } catch (error) {
      setEditError(apiErrorMessage(error, locale))
    } finally {
      setBusyId('')
    }
  }

  const removeInputAttachment = async (input: UserInput, attachmentId: string) => {
    setBusyId(input.id)
    setEditError('')
    try {
      await patchConversationInput(input.id, {
        revision: input.revision,
        attachmentIds: (input.attachmentIds ?? []).filter((id) => id !== attachmentId),
      })
      onAnnounce(t(locale, '已从排队输入移除附件引用。', 'Attachment reference removed from queued input.'))
      onChanged()
    } catch (error) {
      setEditError(`${apiErrorMessage(error, locale)} ${t(locale, '原附件引用已保留。', 'The original attachment reference is preserved.')}`)
    } finally {
      setBusyId('')
    }
  }

  return (
    <section className="v5-queue-strip" aria-label={t(locale, '输入队列', 'Input queue')}>
      <div className="v5-queue-head">
        <strong>{t(locale, '队列', 'Queue')}</strong>
        <span>{t(locale, `${items.length} 条`, `${items.length} items`)}</span>
      </div>
      <ul>
        {items.map((input) => {
          const editable = inputCanEdit(view, input) && !readOnly
          const editing = editingId === input.id && editable
          return (
            <li key={input.id} data-state={input.state} data-testid={`queue-${input.id}`}>
              <div className="v5-queue-row">
                <span className="v5-queue-state" data-state={input.state}>{inputStateLabel(input.state, locale)}</span>
                <span className="v5-queue-recipient">{recipientLabel(input.recipient, view.members, locale)}</span>
                <span className="v5-queue-timing">{inputTimingLabel(input, locale)}</span>
                {input.queuePosition && input.queuePosition > 1 && (
                  <span className="v5-queue-pos">{t(locale, `前面还有 ${input.queuePosition - 1} 项`, `${input.queuePosition - 1} ahead`)}</span>
                )}
                {editing ? (
                  <div className="v5-queue-editor">
                    <textarea
                      aria-label={t(locale, '编辑排队输入', 'Edit queued input')}
                      value={editText}
                      onChange={(event) => setEditText(event.target.value)}
                      rows={2}
                      disabled={readOnly}
                      autoFocus
                    />
                    <div>
                      <button className="v5-primary v5-small" disabled={busyId === input.id} onClick={() => void edit(input)}>{t(locale, '保存', 'Save')}</button>
                      <button className="v5-text-button" onClick={() => { setEditingId(null); setEditError('') }}>{t(locale, '取消', 'Cancel')}</button>
                    </div>
                  </div>
                ) : (
                  <>
                    <span className="v5-queue-body">{inputPreviewText(input)}</span>
                    {input.reason && <span className="v5-queue-reason">{input.reason}</span>}
                    <span className="v5-queue-actions">
                      {editable && input.state !== 'unknown' && (
                        <>
                          <button className="v5-text-button" disabled={busyId === input.id} onClick={() => {
                            setEditingId(input.id)
                            setEditText(input.body)
                            setEditError('')
                          }}>{t(locale, '编辑', 'Edit')}</button>
                          <button className="v5-text-button" disabled={busyId === input.id} onClick={() => {
                            void retime(input, input.effectiveTiming === 'after_turn' ? 'auto' : 'after_turn')
                          }}>{t(locale, '换时机', 'Change timing')}</button>
                          <button className="v5-text-button is-danger" disabled={busyId === input.id} onClick={() => void withdraw(input)}>{t(locale, '撤回', 'Withdraw')}</button>
                        </>
                      )}
                      {input.state === 'unknown' && (
                        <button className="v5-outline-button v5-small" onClick={() => onReconcileInput(input)}>{t(locale, '核对', 'Reconcile')}</button>
                      )}
                    </span>
                  </>
                )}
              </div>
              {(input.attachmentIds ?? []).length > 0 && (
                <AttachmentChips
                  locale={locale}
                  attachmentIds={input.attachmentIds ?? []}
                  attachments={attachments}
                  readOnly={!editable || readOnly}
                  removeDisabled={busyId === input.id}
                  onRemove={editable ? (attachmentId) => void removeInputAttachment(input, attachmentId) : undefined}
                />
              )}
              {editing && editError && <div className="v5-inline-error" role="alert">{editError}</div>}
            </li>
          )
        })}
      </ul>
      {editError && editingId === null && <div className="v5-inline-error" role="alert">{editError}</div>}
    </section>
  )
}

// --------------------------------------------------------------- Composer

function ConversationComposer({
  locale,
  view,
  descriptors,
  attachments,
  draft,
  warningCodes,
  staleRefCount,
  notice,
  focusToken,
  readOnly,
  replayMode,
  onChange,
  onAttachmentUploaded,
  onAttachmentRemoved,
  onSubmitted,
  onSent,
  onError,
}: {
  locale: Locale
  view: ConversationProjection
  descriptors: HarnessDescriptor[]
  attachments: AttachmentRecord[]
  draft: CollabDraft
  warningCodes: string[]
  staleRefCount: number
  notice: string
  focusToken: number
  readOnly: boolean
  replayMode: boolean
  onChange: (next: CollabDraft) => void
  onAttachmentUploaded: (record: AttachmentRecord) => void
  onAttachmentRemoved: (attachmentId: string) => void
  onSubmitted: (submitted: CollabDraft) => void
  onSent: (message: string) => void
  onError: (message: string) => void
}) {
  const conversationId = view.conversation.id
  const [submitting, setSubmitting] = useState(false)
  const [submittingState, setSubmittingState] = useState('')
  const [error, setError] = useState('')
  const [receipt, setReceipt] = useState('')
  const [steerNotice, setSteerNotice] = useState('')
  const [uploads, setUploads] = useState<Array<{
    key: string
    identity: string
    filename: string
    sizeBytes: number
    status: 'uploading' | 'failed'
    error: string
  }>>([])
  const [removingId, setRemovingId] = useState('')
  const [attachmentError, setAttachmentError] = useState('')
  const composingRef = useRef(false)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const uploadKeysRef = useRef(new Map<string, string>())
  const failedFilesRef = useRef(new Map<string, File>())
  const uploadedByFileRef = useRef(new Map<string, string>())
  const draftRef = useRef(draft)
  const pendingKey = useRef<{ key: string; clientId: string; fingerprint: string } | null>(null)
  const busy = busyForRecipient(view, draft.recipient)
  const steer = steerCapability(view, descriptors, draft.recipient, locale)
  const targetAttempt = targetAttemptForRecipient(view, draft.recipient)

  useEffect(() => {
    draftRef.current = draft
  }, [draft])

  useEffect(() => {
    setError('')
    setReceipt('')
    setSteerNotice('')
    setUploads([])
    setRemovingId('')
    setAttachmentError('')
    uploadKeysRef.current.clear()
    failedFilesRef.current.clear()
    uploadedByFileRef.current.clear()
    pendingKey.current = null
  }, [conversationId])

  useEffect(() => {
    if (!focusToken) return
    const frame = window.requestAnimationFrame(() => {
      textareaRef.current?.focus()
      textareaRef.current?.scrollIntoView({ block: 'nearest' })
    })
    return () => window.cancelAnimationFrame(frame)
  }, [focusToken])

  useEffect(() => {
    if (draft.timing === 'steer' && !steer.supported) {
      setSteerNotice(t(locale, `${steer.reason} 请选择“本轮结束后”。`, `${steer.reason} Choose "After this turn" instead.`))
    } else {
      setSteerNotice('')
    }
  }, [draft.timing, steer.supported, steer.reason, locale])

  const viewState = composerView({
    busy,
    conversationState: view.conversation.state,
    requestedRecipient: draft.recipient,
    requestedAction: draft.action,
    requestedTiming: draft.timing,
    steer,
    body: draft.body,
    submitting,
  }, locale)
  const staleBlocked = staleRefCount > 0
  const attachmentById = useMemo(() => new Map(attachments.map((entry) => [entry.id, entry])), [attachments])
  const uploadsBusy = uploads.some((entry) => entry.status === 'uploading')
  const uploadsFailed = uploads.some((entry) => entry.status === 'failed')
  const attachmentsPending = draft.attachmentIds.some((id) => {
    const attachment = attachmentById.get(id)
    return !attachment || attachment.state === 'uploading'
  })
  const attachmentBlocked = uploadsBusy || uploadsFailed || attachmentsPending
  const attachmentBlockedMessage = uploadsBusy
    ? t(locale, '附件仍在上传，请等待完成后再发送。', 'Attachments are still uploading; wait for them to finish before sending.')
    : uploadsFailed
      ? t(locale, '有附件上传失败，请重试或移除后再发送。', 'An attachment failed to upload; retry or remove it before sending.')
      : attachmentsPending
        ? t(locale, '有附件尚未就绪，请等待后再发送。', 'An attachment is not ready yet; wait before sending.')
        : ''
  const sendBlocked = attachmentBlocked || (draft.timing === 'steer' && !steer.supported) || staleBlocked || !viewState.canSubmit
  const blockedMessage = attachmentBlockedMessage || (staleBlocked
    ? t(locale, `有 ${staleRefCount} 条引用在当前投影中已失效，请移除后再发送。`, `${staleRefCount} references are stale in the current projection; remove them before sending.`)
    : draft.timing === 'steer' && !steer.supported
      ? steerNotice
      : viewState.blockedReason)
  const options = recipientOptions(view.members)
  const actionOptions: RequestedActionChoice[] = ['ask', 'investigate', 'plan', 'modify', 'message']
  const warningText = warningCodes.map((code) => {
    if (code === 'recipient_reset') return t(locale, '原草稿的收件人已不在团队中，已重置为自动。', 'The saved recipient is no longer in the team and was reset to auto.')
    if (code === 'invalid_context_refs_dropped') return t(locale, '已移除无法解析的上下文引用。', 'Unparseable context references were removed.')
    if (code === 'stale_context_refs') return t(locale, '部分上下文引用已失效，请确认或移除。', 'Some context references became stale; review or remove them.')
    if (code === 'invalid_attachment_ids_dropped') return t(locale, '已移除无效的附件引用。', 'Invalid attachment references were removed.')
    if (code === 'stale_attachment_ids') return t(locale, '部分附件在当前会话中已不可用，已移除。', 'Some attachments are no longer available in this conversation and were removed.')
    return code
  }).join(' ')

  const attachmentCapability = (() => {
    if (descriptors.length === 0) return ''
    const timing = viewState.effectiveTiming === 'steer' ? 'steer' : 'afterTurn'
    const timingLabel = timing === 'steer'
      ? t(locale, '立即插话', 'steer')
      : t(locale, '本轮结束后', 'after turn')
    const supportOf = (descriptor: HarnessDescriptor) => descriptor.capabilities.attachments.input[timing]
    const describe = (descriptor: HarnessDescriptor) => {
      const support = supportOf(descriptor)
      return t(
        locale,
        `${descriptor.harness} 附件能力（${timingLabel}）：文件 ${support.file} · 图片 ${support.image}。上传表示 Matrix 已保存并随输入投递；未验证能力不代表引擎已解析。`,
        `${descriptor.harness} attachment support (${timingLabel}): file ${support.file} · image ${support.image}. Upload means Matrix stored and will deliver it with the input; unverified does not mean the engine parsed it.`,
      )
    }
    const memberId = draft.recipient.mode === 'member' ? draft.recipient.memberId : undefined
    if (memberId) {
      const binding = view.bindings.find((entry) => entry.memberId === memberId && entry.state === 'active')
        ?? view.bindings.find((entry) => entry.memberId === memberId)
      const harness = targetAttempt?.harness ?? binding?.harness
      const descriptor = harness ? descriptors.find((entry) => entry.harness === harness) : undefined
      if (descriptor) return describe(descriptor)
      return t(
        locale,
        `该成员尚未绑定执行配置；附件（${timingLabel}）会由 Matrix 保存并随输入投递，实际引擎是否解析以绑定后的能力为准。`,
        `This member has no execution binding yet; attachments (${timingLabel}) are stored by Matrix and delivered with the input. Whether the bound engine parses them depends on its verified capability.`,
      )
    }
    if (targetAttempt) {
      const descriptor = descriptors.find((entry) => entry.harness === targetAttempt.harness)
      if (descriptor) return describe(descriptor)
    }
    const activeMemberIds = new Set(view.members.filter((member) => member.state === 'active').map((member) => member.id))
    const activeBindings = view.bindings.filter((entry) => entry.state === 'active' && activeMemberIds.has(entry.memberId))
    const harnesses = [...new Set(activeBindings.map((entry) => entry.harness))]
    if (harnesses.length === 1) {
      const descriptor = descriptors.find((entry) => entry.harness === harnesses[0])
      if (descriptor) {
        const unbound = view.members.filter(
          (member) => member.state === 'active' && !activeBindings.some((binding) => binding.memberId === member.id),
        )
        const suffix = unbound.length
          ? t(
              locale,
              `（${unbound.map((member) => member.roleLabel || member.projectCode || member.displayName).join('、')} 尚未绑定执行配置）`,
              ` (${unbound.map((member) => member.roleLabel || member.projectCode || member.displayName).join(', ')} not bound yet)`,
            )
          : ''
        return `${describe(descriptor)}${suffix}`
      }
    }
    if (harnesses.length > 1) {
      const parts = harnesses
        .map((harness) => descriptors.find((entry) => entry.harness === harness))
        .filter((descriptor): descriptor is HarnessDescriptor => !!descriptor)
        .map((descriptor) => {
          const support = supportOf(descriptor)
          return `${descriptor.harness} 文件 ${support.file} / 图片 ${support.image}`
        })
      if (parts.length) {
        return t(
          locale,
          `自动收件人可能路由到多个引擎（${parts.join('；')}，${timingLabel}）。上传表示 Matrix 已保存并随输入投递；未验证能力不代表引擎已解析。`,
          `Automatic routing may reach several engines (${parts.join('; ')}; ${timingLabel}). Upload means Matrix stored and will deliver it with the input; unverified does not mean the engine parsed it.`,
        )
      }
    }
    return t(
      locale,
      `附件（${timingLabel}）会由 Matrix 保存并随输入投递；尚未绑定执行配置的成员，实际引擎是否解析以绑定后的能力为准。`,
      `Attachments (${timingLabel}) are stored by Matrix and delivered with the input; for members without an execution binding, whether the engine parses them depends on the capability after binding.`,
    )
  })()

  const send = async (overrideTiming?: ComposerTimingChoice) => {
    const effectiveChoice = overrideTiming ?? draft.timing
    const trimmed = draft.body.trim()
    if (!trimmed || submitting || readOnly || staleBlocked || attachmentBlocked) return
    if (effectiveChoice === 'steer' && (!steer.supported || !targetAttempt)) {
      setSteerNotice(t(locale, `${steer.reason} 已保留正文，未发送，也未静默改成“本轮结束后”。`, `${steer.reason} The draft is preserved and was not silently downgraded.`))
      return
    }
    const submitted: CollabDraft = {
      ...draft,
      body: trimmed,
      timing: effectiveChoice,
      attachmentIds: [...draft.attachmentIds],
    }
    if (overrideTiming) onChange({ ...draft, timing: overrideTiming })
    setSubmitting(true)
    setSubmittingState(t(locale, '正在提交…', 'Submitting…'))
    setError('')
    setReceipt('')
    const fingerprint = JSON.stringify({
      trimmed,
      recipient: draft.recipient,
      action: draft.action,
      timing: effectiveChoice,
      contextRefs: draft.contextRefs,
      attachmentIds: draft.attachmentIds,
    })
    if (!pendingKey.current || pendingKey.current.fingerprint !== fingerprint) {
      pendingKey.current = { key: newClientKey('input'), clientId: newClientKey('client'), fingerprint }
    }
    try {
      const result = await submitConversationInput(conversationId, {
        clientId: pendingKey.current.clientId,
        body: trimmed,
        recipient: draft.recipient,
        requestedAction: draft.action,
        timing: effectiveChoice,
        contextRefs: draft.contextRefs.filter((ref) => !ref.stale),
        attachmentIds: draft.attachmentIds.filter((id) => {
          const attachment = attachmentById.get(id)
          return !!attachment && attachment.state !== 'deleted' && attachment.state !== 'failed'
        }),
        ...(effectiveChoice === 'steer' && targetAttempt ? { targetAttemptId: targetAttempt.id } : {}),
      }, pendingKey.current.key)
      pendingKey.current = null
      for (const [identity, attachmentId] of uploadedByFileRef.current) {
        if (submitted.attachmentIds.includes(attachmentId)) uploadedByFileRef.current.delete(identity)
      }
      onSubmitted(submitted)
      const timingText = inputTimingLabel(result.input, locale)
      const stateText = inputStateLabel(result.input.state, locale)
      const message = t(
        locale,
        `回执：${stateText} · ${timingText} · ${result.receipt.effectiveAt === '本轮结束后' ? '本轮结束后生效' : result.receipt.effectiveAt}`,
        `Receipt: ${stateText} · ${timingText}`,
      )
      setReceipt(message)
      onSent(message)
    } catch (caught) {
      const message = apiErrorMessage(caught, locale)
      setError(message)
      onError(message)
    } finally {
      setSubmitting(false)
      setSubmittingState('')
    }
  }

  const updateUpload = (
    key: string,
    patch: Partial<{ status: 'uploading' | 'failed'; error: string }>,
  ) => {
    setUploads((current) => current.map((entry) => entry.key === key ? { ...entry, ...patch } : entry))
  }

  const uploadOne = async (key: string, file: File) => {
    const identity = fileIdentity(file)
    updateUpload(key, { status: 'uploading', error: '' })
    try {
      const record = await uploadAttachment(conversationId, file, key)
      uploadedByFileRef.current.set(identity, record.id)
      failedFilesRef.current.delete(key)
      uploadKeysRef.current.delete(identity)
      setUploads((current) => current.filter((entry) => entry.key !== key))
      onAttachmentUploaded(record)
      const latest = draftRef.current
      const nextDraft: CollabDraft = {
        ...latest,
        attachmentIds: [...new Set([...latest.attachmentIds, record.id])],
      }
      draftRef.current = nextDraft
      onChange(nextDraft)
    } catch (caught) {
      updateUpload(key, { status: 'failed', error: apiErrorMessage(caught, locale) })
    }
  }

  const selectFiles = (fileList: FileList | null) => {
    const selected = Array.from(fileList ?? [])
    if (fileInputRef.current) fileInputRef.current.value = ''
    if (!selected.length || readOnly || submitting) return
    setAttachmentError('')
    const seen = new Set([
      ...uploads.map((entry) => entry.identity),
      ...uploadedByFileRef.current.keys(),
    ])
    for (const file of selected) {
      const identity = fileIdentity(file)
      if (seen.has(identity)) continue
      seen.add(identity)
      let key = uploadKeysRef.current.get(identity)
      if (!key) {
        key = newClientKey('att-up')
        uploadKeysRef.current.set(identity, key)
      }
      failedFilesRef.current.set(key, file)
      setUploads((current) => [
        ...current.filter((entry) => entry.identity !== identity),
        {
          key,
          identity,
          filename: file.name,
          sizeBytes: file.size,
          status: 'uploading',
          error: '',
        },
      ])
      void uploadOne(key, file)
    }
  }

  const retryUpload = (key: string) => {
    const file = failedFilesRef.current.get(key)
    if (!file) {
      setAttachmentError(t(locale, '找不到待重试的本地文件，请重新选择。', 'The local file is no longer available; select it again.'))
      return
    }
    setAttachmentError('')
    void uploadOne(key, file)
  }

  const discardFailedUpload = (key: string) => {
    const entry = uploads.find((candidate) => candidate.key === key)
    if (entry) uploadKeysRef.current.delete(entry.identity)
    failedFilesRef.current.delete(key)
    setUploads((current) => current.filter((candidate) => candidate.key !== key))
  }

  const removeAttachment = async (attachmentId: string) => {
    if (readOnly || submitting || removingId) return
    setRemovingId(attachmentId)
    setAttachmentError('')
    try {
      await deleteAttachment(attachmentId, newClientKey('att-del'))
      for (const [identity, mappedId] of uploadedByFileRef.current) {
        if (mappedId === attachmentId) uploadedByFileRef.current.delete(identity)
      }
      onAttachmentRemoved(attachmentId)
    } catch (caught) {
      setAttachmentError(apiErrorMessage(caught, locale))
    } finally {
      setRemovingId('')
    }
  }

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter') return
    if (composingRef.current || event.nativeEvent.isComposing || event.keyCode === 229) return
    const modifier = event.ctrlKey || event.metaKey
    if (modifier) {
      event.preventDefault()
      if (!steer.supported || !targetAttempt) {
        setSteerNotice(t(locale, `${steer.reason} 已保留正文，未发送，也未静默降级。`, `${steer.reason} The draft is preserved and was not silently downgraded.`))
        return
      }
      void send('steer')
      return
    }
    if (event.shiftKey) return
    event.preventDefault()
    void send()
  }

  return (
    <section className="v5-composer" aria-label={t(locale, '单一输入区', 'Single composer')}>
      {warningText && <div className="v5-draft-note" role="status"><CircleAlert size={13} /> {warningText}</div>}
      {notice && <div className="v5-draft-note is-ok" role="status"><Check size={13} /> {notice}</div>}
      <div className="v5-composer-meta">
        <label>
          <span>{t(locale, '发给', 'To')}</span>
          <select
            aria-label={t(locale, '收件人', 'Recipient')}
            disabled={readOnly}
            value={draft.recipient.mode === 'member' ? `member:${draft.recipient.memberId}` : draft.recipient.mode}
            onChange={(event) => {
              const value = event.target.value
              if (value === 'auto') onChange({ ...draft, recipient: { mode: 'auto' } })
              else if (value === 'coordinator') onChange({ ...draft, recipient: { mode: 'coordinator' } })
              else if (value.startsWith('member:')) onChange({ ...draft, recipient: { mode: 'member', memberId: value.slice('member:'.length) } })
            }}
          >
            {options.map((option) => (
              <option key={option.mode === 'member' ? `member:${option.memberId}` : option.mode} value={option.mode === 'member' ? `member:${option.memberId}` : option.mode}>
                {recipientLabel(option, view.members, locale)}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>{t(locale, '何时生效', 'Timing')}</span>
          <select aria-label={t(locale, '发送时机', 'Timing')} disabled={readOnly} value={draft.timing} onChange={(event) => onChange({ ...draft, timing: event.target.value as ComposerTimingChoice })}>
            <option value="auto">{busy ? t(locale, '本轮结束后（默认）', 'After this turn (default)') : t(locale, '空闲时直接发送', 'Send now (idle)')}</option>
            <option value="after_turn">{t(locale, '本轮结束后', 'After this turn')}</option>
            <option value="steer" aria-disabled={!steer.supported}>{t(locale, '立即插话（Ctrl+Enter）', 'Steer now (Ctrl+Enter)')}</option>
          </select>
        </label>
        <label>
          <span>{t(locale, '会做什么', 'Action')}</span>
          <select aria-label={t(locale, '动作', 'Action')} disabled={readOnly} value={draft.action} onChange={(event) => onChange({ ...draft, action: event.target.value as RequestedActionChoice })}>
            {actionOptions.map((option) => (
              <option key={option} value={option}>{requestedActionLabel(option, locale)}</option>
            ))}
          </select>
        </label>
      </div>
      <div className="v5-composer-labels">
        <span>{requestedActionPreview(draft.action, locale)}</span>
        <span className="v5-timing-badge" data-timing={viewState.effectiveTiming}>{viewState.timingLabel}</span>
        <span>{t(locale, '@ 只作引用，不单独派发工作；定向派发需明确收件人与动作。', '@ is only a reference, not dispatch; directed work needs explicit recipient and action.')}</span>
      </div>
      {draft.contextRefs.length > 0 && (
        <div className="v5-composer-refs" aria-label={t(locale, '上下文引用', 'Context references')}>
          <span className="v5-composer-refs-label">{t(locale, '引用', 'Context')}</span>
          {draft.contextRefs.map((ref, index) => {
            const label = contextRefDisplayLabel(ref, locale)
            return (
              <span key={`${label}-${index}`} className="v5-ref-chip" data-stale={ref.stale === true}>
                <span>{label}</span>
                {ref.stale === true && <em>{t(locale, '已失效', 'Stale')}</em>}
                <button
                  type="button"
                  aria-label={t(locale, `移除引用 ${label}`, `Remove reference ${label}`)}
                  disabled={readOnly}
                  onClick={() => onChange({ ...draft, contextRefs: removeContextRefAt(draft.contextRefs, index) })}
                >
                  <X size={11} />
                </button>
              </span>
            )
          })}
          {draft.contextRefs.length > 1 && (
            <button type="button" className="v5-text-button" disabled={readOnly} onClick={() => onChange({ ...draft, contextRefs: [] })}>
              {t(locale, '清除全部', 'Clear all')}
            </button>
          )}
        </div>
      )}
      {draft.timing === 'steer' && !steer.supported && (
        <div className="v5-steer-note" role="note" id="v5-steer-reason">
          <CircleAlert size={14} /> {steer.reason} {t(locale, '请改用“本轮结束后”。', 'Use "After this turn" instead.')}
        </div>
      )}
      <div className="v5-composer-box">
        <textarea
          ref={textareaRef}
          aria-label={t(locale, '会话输入', 'Conversation input')}
          aria-describedby={draft.timing === 'steer' && !steer.supported ? 'v5-steer-reason' : undefined}
          placeholder={readOnly
            ? replayMode
              ? t(locale, '历史回放 · 只读；返回实时后才能修改草稿或发送。', 'Historical replay is read-only; return to live to edit or send.')
              : t(locale, '会话已取消或归档，输入区只读。', 'Conversation is read-only.')
            : busy
              ? t(locale, '继续输入；Enter 默认在本轮结束后发送，Ctrl+Enter 可立即插话（能力支持时）。', 'Keep typing; Enter queues after this turn, Ctrl+Enter steers when supported.')
              : t(locale, '继续追问或补充要求；Enter 发送，Shift+Enter 换行。', 'Ask a follow-up; Enter sends, Shift+Enter adds a new line.')}
          value={draft.body}
          readOnly={readOnly}
          disabled={readOnly}
          rows={3}
          onChange={(event) => onChange({ ...draft, body: event.target.value })}
          onCompositionStart={() => { composingRef.current = true }}
          onCompositionEnd={() => { composingRef.current = false }}
          onKeyDown={onKeyDown}
          aria-invalid={!!error}
        />
        <div className="v5-composer-attachments">
          <div className="v5-composer-attach-tools">
            <input
              ref={fileInputRef}
              type="file"
              multiple
              hidden
              data-testid="composer-file-input"
              aria-label={t(locale, '选择附件', 'Choose attachments')}
              disabled={readOnly || submitting}
              onChange={(event) => selectFiles(event.target.files)}
            />
            <button
              type="button"
              className="v5-outline-button v5-small"
              onClick={() => fileInputRef.current?.click()}
              disabled={readOnly || submitting}
            >
              <Paperclip size={13} /> {t(locale, '添加附件', 'Add attachment')}
            </button>
            <span className="v5-attachment-hint">
              {t(locale, '默认单文件 ≤ 10 MB，单条最多 20 个；实际限制以服务端为准。', 'Defaults: ≤ 10 MB per file, up to 20 per input; server limits are authoritative.')}
            </span>
          </div>
          {draft.attachmentIds.length > 0 && (
            <AttachmentChips
              locale={locale}
              attachmentIds={draft.attachmentIds}
              attachments={attachments}
              readOnly={readOnly || submitting}
              removeDisabled={!!removingId}
              onRemove={(attachmentId) => void removeAttachment(attachmentId)}
            />
          )}
          {uploads.length > 0 && (
            <ul className="v5-upload-list" aria-label={t(locale, '正在上传的附件', 'Uploading attachments')}>
              {uploads.map((entry) => (
                <li className="v5-upload-row" key={entry.key} data-state={entry.status}>
                  {entry.status === 'uploading'
                    ? <LoaderCircle size={13} className="v5-spin" />
                    : <AlertTriangle size={13} />}
                  <span className="v5-upload-name">{entry.filename}</span>
                  <small>{formatBytes(entry.sizeBytes)}</small>
                  {entry.status === 'failed' && <span className="v5-upload-error">{entry.error}</span>}
                  {entry.status === 'failed' && (
                    <button type="button" className="v5-text-button" onClick={() => retryUpload(entry.key)}>
                      {t(locale, '重试', 'Retry')}
                    </button>
                  )}
                  {entry.status === 'failed' && (
                    <button
                      type="button"
                      className="v5-icon-button"
                      aria-label={t(locale, `移除失败文件 ${entry.filename}`, `Remove failed file ${entry.filename}`)}
                      onClick={() => discardFailedUpload(entry.key)}
                    >
                      <X size={12} />
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
          {attachmentError && <div className="v5-inline-error" role="alert">{attachmentError}</div>}
          {attachmentCapability && <div className="v5-capability-note">{attachmentCapability}</div>}
        </div>
        <div className="v5-composer-actions">
          <span className="v5-composer-state" role="status">
            {submittingState || (blockedMessage && (draft.body.trim() || attachmentBlocked) ? blockedMessage : '')}
          </span>
          <button
            className="v5-primary"
            onClick={() => void send()}
            disabled={sendBlocked || readOnly}
            title={blockedMessage || undefined}
            aria-describedby={draft.timing === 'steer' && !steer.supported ? 'v5-steer-reason' : undefined}
          >
            {submitting ? <LoaderCircle size={15} className="v5-spin" /> : <Send size={15} />}
            {viewState.sendLabel}
          </button>
        </div>
      </div>
      {error && <div className="v5-inline-error" role="alert">{error} <span>{t(locale, '草稿已保留，重试不会重复入队。', 'Draft preserved; retry is idempotent.')}</span></div>}
      {receipt && <div className="v5-inline-ok" role="status">{receipt}</div>}
      {descriptors.length > 0 && busy && (
        <div className="v5-capability-note">
          {targetAttempt
            ? t(locale, `当前目标 ${recipientLabel(draft.recipient, view.members, locale)}：${targetAttempt.harness} 尝试 #${targetAttempt.attemptNo}；本轮结束后排队始终可用；立即插话${steer.supported ? '可用' : '不可用' + (steer.reason ? `（${steer.reason}）` : '')}。`,
              `Current target ${recipientLabel(draft.recipient, view.members, locale)}: ${targetAttempt.harness} attempt #${targetAttempt.attemptNo}; after-turn queue is always available; steer ${steer.supported ? 'available' : `unavailable${steer.reason ? ` (${steer.reason})` : ''}`}.`)
            : t(locale, '当前目标没有独立运行尝试；直接发送或明确选择其他成员。', 'The target has no active attempt; send immediately or select another member explicitly.')}
        </div>
      )}
    </section>
  )
}

// ------------------------------------------------------------ Cancel modal

function CancelDialog({
  locale,
  view,
  busy,
  onClose,
  onConfirm,
}: {
  locale: Locale
  view: ConversationProjection
  busy: boolean
  onClose: () => void
  onConfirm: () => Promise<void>
}) {
  const queued = view.inputs.filter((input) => input.state === 'accepted' || input.state === 'queued')
  const delivered = view.inputs.filter((input) => input.state === 'delivered')
  const open = queueInputs(view).filter((input) => input.state === 'unknown')
  return (
    <div className="v5-modal-backdrop" role="presentation" onKeyDown={(event) => { if (event.key === 'Escape') onClose() }}>
      <div className="v5-modal" role="dialog" aria-modal="true" aria-label={t(locale, '取消会话确认', 'Confirm cancel conversation')}>
        <h2>{t(locale, '取消会话？这是不可恢复的执行控制', 'Cancel conversation? Execution will not resume')}</h2>
        <p className="v5-modal-text">
          {t(locale, '取消后会话永久只读，不再派发新工作；已送达输入按实际结果收敛，未送达输入转为 canceled 并保留只读回执。', 'The conversation becomes permanently read-only. Delivered inputs converge by actual outcome; undelivered inputs become canceled with read-only receipts.')}
        </p>
        <ul className="v5-impact-list">
          <li>{t(locale, `在途执行尝试：${view.activeAttemptIds.length} 个`, `Active execution attempts: ${view.activeAttemptIds.length}`)}</li>
          <li>{t(locale, `未送达输入：${queued.length} 条`, `Undelivered inputs: ${queued.length}`)}</li>
          <li>{t(locale, `结果未知输入：${open.length} 条`, `Unknown inputs: ${open.length}`)}</li>
          <li>{t(locale, `已送交引擎的插话：${delivered.length} 条（按实际结果收敛）`, `Engine-delivered steers: ${delivered.length} (converge by actual outcome)`)}</li>
          <li>{t(locale, `会话附件引用：${view.attachments.length} 个（已送达引用保留审计）`, `Attachment references: ${view.attachments.length}`)}</li>
        </ul>
        <div className="v5-modal-actions">
          <button className="v5-text-button" onClick={onClose} autoFocus>{t(locale, '返回会话', 'Back to conversation')}</button>
          <button className="v5-primary is-danger" disabled={busy} onClick={() => void onConfirm()}>
            {busy ? <LoaderCircle size={14} className="v5-spin" /> : <AlertTriangle size={14} />}
            {t(locale, '确认取消会话', 'Confirm cancel conversation')}
          </button>
        </div>
      </div>
    </div>
  )
}

export type { ConversationMember, WorkConversation }
