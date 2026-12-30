import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  RefreshCw,
  Search,
  WifiOff,
  X,
} from 'lucide-react'
import type { StudioToolApprovalItem } from '../../types'
import { useStudio, useStudioActions, useStudioStore } from '../store'
import { isDraftKey } from '../types'
import { prefersReducedMotion } from '../shell/motion'
import { isReplayProjection } from './helpers'
import { parseStudioToolCallPayload } from './permissionModel'
import EngineeringView from '../views/EngineeringViews'
import Composer from './Composer'
import DocHeader from './DocHeader'
import NewSession from './NewSession'
import Timeline from './Timeline'
import ShortcutHelpDialog from './ShortcutHelpDialog'
import {
  computeScrollMetrics,
  formatUnseenCount,
  jumpButtonState,
  messageIdsOf,
} from './scrollModel'
import {
  searchItemIds,
  userMessageIds,
} from './conversationPresentation'
import './conversation.css'

const SMOOTH_JUMP_IDLE_MS = 180
const SMOOTH_JUMP_FALLBACK_MS = 2500

function findItemElement(id: string | null | undefined): HTMLElement | null {
  if (!id) return null
  const nodes = Array.from(document.querySelectorAll<HTMLElement>('[data-item-id]'))
  return nodes.find((node) => node.dataset.itemId === id) ?? null
}

interface ReadingPoint {
  id?: string
  offset: number
  top: number
}

function captureReadingPoint(thread: HTMLElement): ReadingPoint {
  const bounds = thread.getBoundingClientRect()
  // Hit-test a few lines near the top instead of measuring every row on every scroll.
  const x = bounds.left + bounds.width / 2
  for (const y of [1, 24, 52]) {
    const row = document.elementFromPoint(x, bounds.top + y)?.closest<HTMLElement>('[data-item-id]')
    if (row && thread.contains(row)) {
      return { top: thread.scrollTop, id: row.dataset.itemId, offset: row.getBoundingClientRect().top - bounds.top }
    }
  }
  return { top: thread.scrollTop, offset: 0 }
}

function restoreReadingPoint(thread: HTMLElement, point: ReadingPoint) {
  const anchor = findItemElement(point.id)
  thread.scrollTop = anchor && thread.contains(anchor) && anchor.getClientRects().length
    ? thread.scrollTop + anchor.getBoundingClientRect().top - thread.getBoundingClientRect().top - point.offset
    : point.top
}

export default function ConversationArea({ approvalTarget, onApprovalConsumed }: {
  approvalTarget: StudioToolApprovalItem | null
  onApprovalConsumed: () => void
}) {
  const actions = useStudioActions()
  const store = useStudioStore()
  const activeTab = useStudio((state) => state.activeTab)
  const tabs = useStudio((state) => state.tabs)
  const page = useStudio((state) => state.page)
  const view = useStudio((state) =>
    state.activeTab ? state.views[state.activeTab] ?? 'chat' : 'chat',
  )
  const lens = useStudio((state) => state.lens)
  const projection = useStudio((state) => {
    const key = state.activeTab
    if (!key || isDraftKey(key)) return null
    return state.projections[key] ?? null
  })
  const loading = useStudio((state) => {
    const key = state.activeTab
    return !!key && !isDraftKey(key) && Boolean(state.projectionLoading[key])
  })
  const targets = useStudio((state) => state.targets)
  const online = useStudio((state) => state.online)

  const threadRef = useRef<HTMLElement>(null)
  const pageRef = useRef<HTMLDivElement>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const searchReturnFocusRef = useRef<HTMLElement | null>(null)
  const nearBottomRef = useRef(true)
  const pinnedTopRef = useRef<number | null>(null)
  const jumpLockRef = useRef(false)
  const jumpTimerRef = useRef<number | null>(null)
  const flashTimersRef = useRef<Set<number>>(new Set())
  const seenMessageIdsRef = useRef<Set<string>>(new Set())
  const wasDisconnectedRef = useRef(false)
  const completionTimerRef = useRef<number | null>(null)
  const viewRef = useRef(view)
  viewRef.current = view
  const [showJump, setShowJump] = useState(false)
  const [readingPoint, setReadingPoint] = useState<ReadingPoint | null>(null)
  const parked = useRef(new Map<string, { point: ReadingPoint; readThrough?: string }>())
  const readingTab = page === 'conversation' && view === 'chat' && projection && !isReplayProjection(projection)
    ? activeTab : null
  const [unseenCount, setUnseenCount] = useState(0)
  const [unseenAnchorId, setUnseenAnchorId] = useState<string | null>(null)
  const [attemptedTab, setAttemptedTab] = useState<string | null>(null)
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [searchIndex, setSearchIndex] = useState(0)
  const [helpOpen, setHelpOpen] = useState(false)
  const [resyncNotice, setResyncNotice] = useState(false)
  const [completionNotice, setCompletionNotice] = useState('')

  const pinToLatest = useCallback((thread: HTMLElement) => {
    thread.scrollTop = thread.scrollHeight
    pinnedTopRef.current = thread.scrollTop
  }, [])

  const isDraft = isDraftKey(activeTab)
  const isFresh = !!activeTab && isDraft && view === 'chat'
  const isReal = !!activeTab && !isDraft

  const messageIds = useMemo(() => messageIdsOf(projection?.items), [projection?.items])
  const messageIdsRef = useRef<string[]>(messageIds)
  messageIdsRef.current = messageIds
  const userIds = useMemo(() => userMessageIds(projection?.items ?? []), [projection?.items])
  const searchMatches = useMemo(
    () => (searchOpen ? searchItemIds(projection?.items ?? [], searchQuery) : []),
    [projection?.items, searchOpen, searchQuery],
  )
  const searchMatchSet = useMemo(() => new Set(searchMatches), [searchMatches])
  const activeSearchIndex = searchMatches.length
    ? ((searchIndex % searchMatches.length) + searchMatches.length) % searchMatches.length
    : -1
  const activeSearchId =
    activeSearchIndex >= 0 ? searchMatches[activeSearchIndex] ?? null : null

  const cancelJumpTimer = useCallback(() => {
    if (jumpTimerRef.current != null) {
      window.clearTimeout(jumpTimerRef.current)
      jumpTimerRef.current = null
    }
  }, [])

  const flashItem = useCallback((element: HTMLElement) => {
    element.classList.remove('conv-item-flash')
    void element.offsetWidth
    element.classList.add('conv-item-flash')
    const timer = window.setTimeout(() => {
      flashTimersRef.current.delete(timer)
      element.classList.remove('conv-item-flash')
    }, 1600)
    flashTimersRef.current.add(timer)
  }, [])


  const recordScroll = useCallback((el: HTMLElement) => {
    if (!el.clientHeight) return
    const metrics = computeScrollMetrics(el)
    nearBottomRef.current = metrics.nearBottom
    setShowJump(metrics.showJump)
    if (metrics.nearBottom) {
      if (readingTab) parked.current.delete(readingTab)
      setUnseenCount(0)
      setUnseenAnchorId(null)
    } else if (readingTab) {
      const previous = parked.current.get(readingTab)
      parked.current.set(readingTab, {
        point: captureReadingPoint(el),
        readThrough: previous ? previous.readThrough : messageIdsRef.current.at(-1),
      })
    }
  }, [readingTab])

  const finishJump = useCallback(() => {
    cancelJumpTimer()
    jumpLockRef.current = false
    if (threadRef.current) recordScroll(threadRef.current)
  }, [cancelJumpTimer, recordScroll])

  useEffect(
    () => () => {
      if (jumpTimerRef.current != null) {
        window.clearTimeout(jumpTimerRef.current)
        jumpTimerRef.current = null
      }
      if (completionTimerRef.current != null) {
        window.clearTimeout(completionTimerRef.current)
        completionTimerRef.current = null
      }
      for (const timer of flashTimersRef.current) window.clearTimeout(timer)
      flashTimersRef.current.clear()
    },
    [],
  )

  // Replay mode belongs to the active conversation tab only. Leaving the tab
  // exits replay state; selecting a snapshot does not change activeTab.
  useEffect(() => {
    actions.setReplayAt(null)
  }, [activeTab, actions])

  useEffect(() => {
    if (!activeTab || isDraftKey(activeTab)) return
    if (projection || loading) return
    if (attemptedTab === activeTab) return
    setAttemptedTab(activeTab)
    void actions.refreshProjection(activeTab)
  }, [activeTab, projection, loading, attemptedTab, actions])

  useEffect(() => {
    setSearchOpen(false)
    setSearchQuery('')
    setSearchIndex(0)
  }, [activeTab])

  useEffect(() => {
    if (view !== 'chat') setSearchOpen(false)
  }, [view])

  const handleChanged = useCallback(() => {
    void actions.refreshProjection()
  }, [actions])

  const lastItem = projection?.items.at(-1)
  const scrollKey = projection
    ? `${projection.items.length}:${lastItem?.id ?? ''}:${lastItem?.updatedAt ?? ''}:${
        lastItem?.body?.length ?? 0
      }`
    : ''

  useEffect(() => {
    for (const key of parked.current.keys()) {
      if (!tabs.includes(key)) parked.current.delete(key)
    }
  }, [tabs])

  // An explicit jump from a plan takes precedence over automatic tail following.
  const openReply = (itemId: string) => {
    if (!activeTab) return
    store.expandedMessages.add(itemId)
    parked.current.set(activeTab, {
      point: { id: itemId, offset: 0, top: Number.MAX_SAFE_INTEGER },
      readThrough: messageIdsRef.current.at(-1),
    })
    actions.setConversationView('chat', activeTab)
  }

  useLayoutEffect(() => {
    const saved = readingTab ? parked.current.get(readingTab) : undefined
    const ids = messageIdsRef.current
    const lastSeen = saved?.readThrough ? ids.indexOf(saved.readThrough) : -1
    const unread = lastSeen >= 0 ? ids.slice(lastSeen + 1) : []
    nearBottomRef.current = !saved
    pinnedTopRef.current = null
    jumpLockRef.current = false
    cancelJumpTimer()
    setShowJump(Boolean(saved))
    setReadingPoint(null)
    setUnseenCount(unread.length)
    setUnseenAnchorId(unread[0] ?? null)
    seenMessageIdsRef.current = new Set(ids)
    const el = threadRef.current
    if (!el?.clientHeight) return
    if (view !== 'chat') {
      el.scrollTop = 0
      return
    }
    if (saved) {
      restoreReadingPoint(el, saved.point)
      recordScroll(el)
    } else {
      pinToLatest(el)
    }
  }, [activeTab, view, readingTab, cancelJumpTimer, pinToLatest, recordScroll])

  // Count newly appended message items only while the reader is parked away
  // from the bottom. Streaming token updates change scrollKey without adding a
  // message, so the jump button stays a calm "正在生成回复" cue instead of
  // inflating an unread badge on every delta.
  useEffect(() => {
    if (!activeTab || isDraftKey(activeTab)) return
    const ids = messageIdsRef.current
    const seen = seenMessageIdsRef.current
    const newIds = ids.filter((id) => !seen.has(id))
    if (!newIds.length) return
    seenMessageIdsRef.current = new Set(ids)
    if (viewRef.current !== 'chat' || nearBottomRef.current) return
    setUnseenCount((count) => count + newIds.length)
    setUnseenAnchorId((current) => current ?? newIds[0] ?? null)
  }, [messageIds, activeTab])

  useEffect(() => {
    if (!scrollKey || view !== 'chat' || readingPoint || !nearBottomRef.current || jumpLockRef.current) return
    const el = threadRef.current
    if (!el?.clientHeight) return
    const id = window.requestAnimationFrame(() => {
      if (nearBottomRef.current && !jumpLockRef.current) pinToLatest(el)
    })
    return () => window.cancelAnimationFrame(id)
  }, [scrollKey, view, pinToLatest, readingPoint])

  // Images, late fonts, expanding tool rows and window resizes change content
  // or viewport height without changing scrollKey. Keep a reader pinned to the
  // bottom in those cases while never fighting a deliberate scroll-up.
  useEffect(() => {
    const thread = threadRef.current
    const pageNode = pageRef.current
    if (!thread || !pageNode || typeof ResizeObserver === 'undefined') return
    const keepPinned = () => {
      if (viewRef.current !== 'chat' || !thread.clientHeight) return
      if (!nearBottomRef.current || jumpLockRef.current) return
      pinToLatest(thread)
    }
    const observer = new ResizeObserver(keepPinned)
    observer.observe(pageNode)
    observer.observe(thread)
    return () => observer.disconnect()
  }, [activeTab, pinToLatest])

  // Keep the visible input value and active search hit in sync with the query.
  useEffect(() => {
    setSearchIndex(0)
  }, [searchQuery])

  useEffect(() => {
    if (!searchOpen) return
    const frame = window.requestAnimationFrame(() => {
      searchInputRef.current?.focus({ preventScroll: true })
      searchInputRef.current?.select()
    })
    return () => window.cancelAnimationFrame(frame)
  }, [searchOpen])

  useEffect(() => {
    if (!searchOpen || !activeSearchId) return
    const target = findItemElement(activeSearchId)
    if (!target) return
    target.scrollIntoView({
      block: 'center',
      inline: 'nearest',
      behavior: prefersReducedMotion() ? 'auto' : 'smooth',
    })
  }, [activeSearchId, searchOpen])

  // Connectivity feedback: SSE reconnects silently in the store; surface it in
  // the conversation surface and confirm when the stream comes back.
  useEffect(() => {
    if (!online) {
      wasDisconnectedRef.current = true
      setResyncNotice(false)
      return
    }
    if (!wasDisconnectedRef.current) return
    wasDisconnectedRef.current = false
    setResyncNotice(true)
    const timer = window.setTimeout(() => setResyncNotice(false), 3600)
    return () => window.clearTimeout(timer)
  }, [online])

  const activeGeneration = projection?.studio?.activeGeneration ?? null
  const latestGeneration = projection?.studio?.latestGeneration ?? null
  const generation = activeGeneration ?? latestGeneration
  const generationId = generation?.id ?? null
  const generationState = generation?.state ?? null
  const { approvals, failedTools } = useMemo(() => {
    const approvalIds: string[] = []
    const failedIds: string[] = []
    for (const item of projection?.items ?? []) {
      if (item.sourceType !== 'studio_tool') continue
      const call = parseStudioToolCallPayload(item.payload)
      if (call?.state === 'awaiting_approval') approvalIds.push(item.id)
      if (call?.state === 'failed' && generationState === 'completed' && call.generationId === generationId) {
        failedIds.push(item.id)
      }
    }
    return { approvals: approvalIds, failedTools: failedIds }
  }, [projection?.items, generationId, generationState])
  const errorItem = generationId && ['failed', 'interrupted', 'unknown'].includes(generationState ?? '')
    ? projection?.items.findLast((item) => item.sourceType === 'studio_reply' && item.sourceId === generationId)
    : undefined
  const attentionId = approvals[0] ?? errorItem?.id ?? failedTools.at(-1)
  const generationActive =
    generationState === 'queued' || generationState === 'streaming' || generationState === 'stopping'
  const genTrackRef = useRef<{ id: string | null; active: boolean }>({ id: null, active: false })

  useEffect(() => {
    const previous = genTrackRef.current
    genTrackRef.current = { id: generationId, active: generationActive }
    if (generationActive) {
      setCompletionNotice('')
      return
    }
    if (!generationId || previous.id !== generationId || !previous.active) return
    const message =
      generationState === 'completed'
        ? '回复已完成'
        : generationState === 'stopped'
          ? '已停止生成'
          : generationState === 'failed'
            ? '生成失败，可在消息中查看详情并重试'
            : generationState === 'interrupted'
              ? '生成已中断，可重试'
              : '生成状态未知'
    setCompletionNotice(failedTools.length ? `${message}，${failedTools.length} 项工具调用失败` : message)
    if (completionTimerRef.current != null) window.clearTimeout(completionTimerRef.current)
    completionTimerRef.current = window.setTimeout(() => {
      completionTimerRef.current = null
      setCompletionNotice('')
    }, 4200)
  }, [generationId, generationState, generationActive, failedTools.length])

  const openSearch = useCallback(() => {
    if (!activeTab || isDraftKey(activeTab) || viewRef.current !== 'chat') return
    const focused = document.activeElement
    searchReturnFocusRef.current =
      focused instanceof HTMLElement && focused !== document.body ? focused : null
    setSearchOpen(true)
  }, [activeTab])

  const closeSearch = useCallback(() => {
    setSearchOpen(false)
    setSearchQuery('')
    setSearchIndex(0)
    const target = searchReturnFocusRef.current
    searchReturnFocusRef.current = null
    if (target && target.isConnected) {
      window.requestAnimationFrame(() => target.focus({ preventScroll: true }))
    }
  }, [])

  const moveSearch = useCallback(
    (delta: number) => {
      if (!searchMatches.length) return
      setSearchIndex((index) => {
        const normalized =
          ((index % searchMatches.length) + searchMatches.length) % searchMatches.length
        return (normalized + delta + searchMatches.length) % searchMatches.length
      })
    },
    [searchMatches.length],
  )

  const navigateUserMessage = useCallback(
    (direction: 'prev' | 'next') => {
      const thread = threadRef.current
      if (!thread || !userIds.length) return
      const rows = userIds
        .map((id) => findItemElement(id))
        .filter((node): node is HTMLElement => Boolean(node))
      if (!rows.length) return
      const threadTop = thread.getBoundingClientRect().top
      let target: HTMLElement | null = null
      if (direction === 'prev') {
        const before = rows.filter((row) => row.getBoundingClientRect().top < threadTop - 8)
        target = before.length ? before[before.length - 1] ?? null : rows[rows.length - 1] ?? null
      } else {
        const after = rows.filter((row) => row.getBoundingClientRect().top > threadTop + 24)
        target = after[0] ?? rows[0] ?? null
      }
      if (!target) return
      target.scrollIntoView({
        block: 'center',
        inline: 'nearest',
        behavior: prefersReducedMotion() ? 'auto' : 'smooth',
      })
      flashItem(target)
    },
    [flashItem, userIds],
  )

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return
      const target = event.target instanceof HTMLElement ? event.target : null
      if (target?.closest('#hBench') || document.querySelector('#shell[data-bench-expanded]')) return
      const editing = Boolean(
        target &&
          (target.tagName === 'INPUT' ||
            target.tagName === 'TEXTAREA' ||
            target.tagName === 'SELECT' ||
            target.isContentEditable),
      )
      const modifier = event.ctrlKey || event.metaKey
      const dialogOpen = Boolean(document.querySelector('dialog[open]'))
      if (modifier && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'f') {
        if (
          page !== 'conversation' ||
          !activeTab ||
          isDraftKey(activeTab) ||
          viewRef.current !== 'chat' ||
          dialogOpen
        ) {
          return
        }
        event.preventDefault()
        if (searchOpen) {
          searchInputRef.current?.focus({ preventScroll: true })
          searchInputRef.current?.select()
        } else {
          openSearch()
        }
        return
      }
      if (page !== 'conversation' || dialogOpen || editing || modifier) return
      if (event.key === '?' || (event.key === '/' && event.shiftKey)) {
        event.preventDefault()
        setHelpOpen(true)
        return
      }
      if (
        event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        (event.key === 'ArrowUp' || event.key === 'ArrowDown')
      ) {
        event.preventDefault()
        navigateUserMessage(event.key === 'ArrowUp' ? 'prev' : 'next')
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [activeTab, navigateUserMessage, openSearch, page, searchOpen])

  const handleScroll = useCallback(() => {
    const el = threadRef.current
    // Looking at an approval is a temporary detour. Keep the unread marker and reading position.
    if (!el?.clientHeight || view !== 'chat' || readingPoint) return
    const metrics = computeScrollMetrics(el)
    if (jumpLockRef.current) {
      if (metrics.nearBottom) {
        finishJump()
        return
      }
      // Smooth scrolling emits frames continuously. Re-arm a short idle
      // watchdog on every frame so arrival, a cancelled animation or a user
      // interrupting mid-scroll all settle promptly instead of waiting for a
      // fixed total duration. The fallback timer set on click covers browsers
      // that emit no intermediate scroll events at all.
      cancelJumpTimer()
      jumpTimerRef.current = window.setTimeout(finishJump, SMOOTH_JUMP_IDLE_MS)
      return
    }
    // A scroll event from the previous auto-pin can arrive after new lines or
    // a taller composer have changed the distance. The reader did not move.
    if (nearBottomRef.current && el.scrollTop === pinnedTopRef.current) return
    pinnedTopRef.current = null
    recordScroll(el)
  }, [cancelJumpTimer, finishJump, readingPoint, recordScroll, view])

  const revealAttention = useCallback((item: HTMLElement | null) => {
    const thread = threadRef.current
    if (!thread || !item || !thread.contains(item)) return
    const bounds = thread.getBoundingClientRect()
    if (!nearBottomRef.current && !readingPoint) {
      setReadingPoint(captureReadingPoint(thread))
    }
    const details = item.closest('details')
    if (details) details.open = true
    const target = item.querySelector<HTMLElement>('.conv-toolcall-approval, .conv-error') ?? item
    const rect = target.getBoundingClientRect()
    const inset = Math.max(8, (thread.clientHeight - rect.height) / 2)
    thread.scrollTop += rect.top - bounds.top - inset
    const heading = item.querySelector<HTMLElement>('.conv-toolcall-title') ?? item
    if (window.getSelection()?.isCollapsed) heading.focus({ preventScroll: true })
    flashItem(item)
  }, [flashItem, readingPoint])

  const locateAttention = () => revealAttention(findItemElement(attentionId))

  useEffect(() => {
    if (!approvalTarget) return
    onApprovalConsumed()
    if (readingTab !== approvalTarget.conversationId) return
    const selector = '.conv-toolcall[data-call-id="' + CSS.escape(approvalTarget.callId) + '"]'
    revealAttention(threadRef.current?.querySelector<HTMLElement>(selector) ?? null)
  }, [approvalTarget, readingTab, revealAttention, onApprovalConsumed])

  const returnToReading = () => {
    const thread = threadRef.current
    if (!readingPoint || !thread) return
    pinnedTopRef.current = null
    restoreReadingPoint(thread, readingPoint)
    setReadingPoint(null)
    recordScroll(thread)
  }

  const jumpToLatest = useCallback(() => {
    const el = threadRef.current
    if (!el) return
    if (readingTab) parked.current.delete(readingTab)
    cancelJumpTimer()
    jumpLockRef.current = false
    nearBottomRef.current = true
    setShowJump(false)
    setUnseenCount(0)
    setUnseenAnchorId(null)
    if (prefersReducedMotion() || typeof el.scrollTo !== 'function') {
      pinToLatest(el)
      return
    }
    // Smooth scrolling emits intermediate scroll events whose distance still
    // looks "away from bottom". Lock those events so the jump button does not
    // flicker back mid-animation; handleScroll re-arms an idle watchdog on each
    // frame, and this fallback clears the lock if no scroll events fire.
    jumpLockRef.current = true
    jumpTimerRef.current = window.setTimeout(finishJump, SMOOTH_JUMP_FALLBACK_MS)
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
  }, [cancelJumpTimer, finishJump, pinToLatest, readingTab])

  if (!activeTab) {
    return (
      <main id="desk" className="fresh conv-desk">
        <section className="new-thread conv-new">
          <div className="conv-loading" role="status">
            <span className="spinner" aria-hidden="true" />
            正在准备新会话…
          </div>
        </section>
      </main>
    )
  }

  if (isFresh) {
    return (
      <main id="desk" className="fresh conv-desk">
        <NewSession tabKey={activeTab} />
        {helpOpen ? <ShortcutHelpDialog onClose={() => setHelpOpen(false)} /> : null}
      </main>
    )
  }

  const realLoading = isReal && !projection
  const retrying = loading || (realLoading && attemptedTab !== activeTab)
  const activeGenerationState = projection?.studio?.activeGeneration?.state ?? null
  const jumpState = showJump
    ? jumpButtonState({ unseenCount, generationState: activeGenerationState, approvals: approvals.length })
    : null
  const jumpAnnouncement = showJump && unseenCount > 0
    ? '有 ' + formatUnseenCount(unseenCount) + ' 条新消息，可回到最新查看'
    : ''

  return (
    <main id="desk" className="conv-desk">
      <DocHeader
        tabKey={activeTab}
        isDraft={isDraft}
        view={view}
        lens={lens}
        projection={projection}
        loading={realLoading}
        onOpenSearch={view === 'chat' && !isDraft ? openSearch : undefined}
        onNavigateUser={navigateUserMessage}
        onOpenShortcuts={() => setHelpOpen(true)}
      />
      {!online ? (
        <div className="conv-connection-banner" role="alert">
          <WifiOff size={13} aria-hidden="true" />
          <span>连接中断，正在重试… 新消息可能延迟显示。</span>
          <button
            type="button"
            className="conv-connection-action"
            onClick={() => void actions.refreshProjection(activeTab)}
          >
            <RefreshCw size={12} aria-hidden="true" />
            刷新会话
          </button>
        </div>
      ) : resyncNotice ? (
        <div className="conv-connection-banner conv-connection-banner--ok" role="status">
          <CheckCircle2 size={13} aria-hidden="true" />
          <span>连接已恢复，已重新同步会话。</span>
        </div>
      ) : null}
      {searchOpen && view === 'chat' ? (
        <div className="conv-search-bar" role="search" aria-label="会话内搜索">
          <Search size={14} aria-hidden="true" className="conv-search-icon" />
          <input
            ref={searchInputRef}
            type="search"
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return
              if (event.key === 'Enter') {
                event.preventDefault()
                moveSearch(event.shiftKey ? -1 : 1)
              } else if (event.key === 'Escape') {
                event.preventDefault()
                closeSearch()
              }
            }}
            placeholder="搜索当前会话的消息与工具记录…"
            aria-label="搜索当前会话"
            className="conv-search-input"
          />
          <span className="conv-search-count" role="status" aria-live="polite">
            {searchQuery.trim()
              ? searchMatches.length
                ? `${activeSearchIndex + 1} / ${searchMatches.length}`
                : '无匹配'
              : '输入关键词'}
          </span>
          <button
            type="button"
            className="icon conv-search-nav"
            disabled={!searchMatches.length}
            aria-label="上一个匹配"
            title="上一个匹配（Shift+Enter）"
            onClick={() => moveSearch(-1)}
          >
            <ChevronUp size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="icon conv-search-nav"
            disabled={!searchMatches.length}
            aria-label="下一个匹配"
            title="下一个匹配（Enter）"
            onClick={() => moveSearch(1)}
          >
            <ChevronDown size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="icon conv-search-close"
            aria-label="关闭搜索"
            title="关闭搜索（Esc）"
            onClick={closeSearch}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      ) : null}
      <section
        id="thread"
        className="conv-thread"
        aria-label="会话记录"
        ref={threadRef}
        onScroll={handleScroll}
      >
        <div id="page" className="conv-page" ref={pageRef}>
          {view === 'chat' ? (
            projection ? (
              <Timeline
                projection={projection}
                tabKey={activeTab}
                targets={targets}
                unseenAnchorId={unseenAnchorId}
                searchMatchIds={searchOpen ? searchMatchSet : undefined}
                activeSearchId={searchOpen ? activeSearchId : null}
              />
            ) : retrying || loading ? (
              <div className="conv-loading" role="status">
                <span className="spinner" aria-hidden="true" />
                正在载入会话…
              </div>
            ) : (
              <div className="conv-empty">
                <h2>无法载入会话</h2>
                <p>请检查本机服务连接后重试；草稿和其他页签不会受影响。</p>
                <button
                  type="button"
                  className="btn"
                  onClick={() => {
                    void actions.refreshProjection(activeTab)
                  }}
                >
                  <RefreshCw size={14} aria-hidden="true" />
                  重新加载
                </button>
              </div>
            )
          ) : (
            <EngineeringView
              view={view}
              lens={lens}
              projection={projection}
              conversationId={isDraft ? null : activeTab}
              onChanged={handleChanged}
              onOpenReply={openReply}
            />
          )}
        </div>
      </section>
      <span className="conv-sr-only" role="status" aria-live="polite">
        {jumpAnnouncement}
      </span>
      <span className="conv-sr-only" role="status" aria-live="polite">
        {completionNotice}
      </span>
      <Composer
        key={activeTab}
        activeTab={activeTab}
        projection={projection}
        attention={view === 'chat' && attentionId
          ? { approvals: approvals.length, failedTools: failedTools.length, locate: locateAttention }
          : undefined}
        jump={view !== 'chat' ? undefined : readingPoint
          ? { kind: 'return', label: '返回阅读位置', ariaLabel: '返回阅读位置', onClick: returnToReading }
          : jumpState ? {
              ...jumpState,
              kind: approvals.length ? 'approval' : 'latest',
              onClick: approvals.length ? locateAttention : jumpToLatest,
            } : undefined
        }
      />
      {helpOpen ? <ShortcutHelpDialog onClose={() => setHelpOpen(false)} /> : null}
    </main>
  )
}
