import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import { useStudio, useStudioActions } from '../store'
import { isDraftKey } from '../types'
import { prefersReducedMotion } from '../shell/motion'
import EngineeringView from '../views/EngineeringViews'
import Composer from './Composer'
import DocHeader from './DocHeader'
import NewSession from './NewSession'
import Timeline from './Timeline'
import {
  computeScrollMetrics,
  formatUnseenCount,
  jumpButtonState,
  messageIdsOf,
} from './scrollModel'
import './conversation.css'

const SMOOTH_JUMP_IDLE_MS = 180
const SMOOTH_JUMP_FALLBACK_MS = 2500

export default function ConversationArea() {
  const actions = useStudioActions()
  const activeTab = useStudio((state) => state.activeTab)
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

  const threadRef = useRef<HTMLElement>(null)
  const pageRef = useRef<HTMLDivElement>(null)
  const nearBottomRef = useRef(true)
  const jumpLockRef = useRef(false)
  const jumpTimerRef = useRef<number | null>(null)
  const seenMessageIdsRef = useRef<Set<string>>(new Set())
  const viewRef = useRef(view)
  viewRef.current = view
  const [showJump, setShowJump] = useState(false)
  const [unseenCount, setUnseenCount] = useState(0)
  const [attemptedTab, setAttemptedTab] = useState<string | null>(null)

  const isDraft = isDraftKey(activeTab)
  const isFresh = !!activeTab && isDraft && view === 'chat'
  const isReal = !!activeTab && !isDraft

  const messageIds = useMemo(() => messageIdsOf(projection?.items), [projection?.items])
  const messageIdsRef = useRef<string[]>(messageIds)
  messageIdsRef.current = messageIds

  const cancelJumpTimer = useCallback(() => {
    if (jumpTimerRef.current != null) {
      window.clearTimeout(jumpTimerRef.current)
      jumpTimerRef.current = null
    }
  }, [])

  const finishJump = useCallback(() => {
    cancelJumpTimer()
    jumpLockRef.current = false
    const el = threadRef.current
    if (!el) return
    const metrics = computeScrollMetrics(el)
    nearBottomRef.current = metrics.nearBottom
    setShowJump(metrics.showJump)
    if (metrics.nearBottom) setUnseenCount((count) => (count === 0 ? count : 0))
  }, [cancelJumpTimer])

  useEffect(
    () => () => {
      if (jumpTimerRef.current != null) {
        window.clearTimeout(jumpTimerRef.current)
        jumpTimerRef.current = null
      }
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
    nearBottomRef.current = true
    jumpLockRef.current = false
    cancelJumpTimer()
    setShowJump(false)
    setUnseenCount(0)
    seenMessageIdsRef.current = new Set(messageIdsRef.current)
    const el = threadRef.current
    if (!el) return
    if (view !== 'chat') {
      el.scrollTop = 0
      return
    }
    const id = window.requestAnimationFrame(() => {
      el.scrollTop = el.scrollHeight
    })
    return () => window.cancelAnimationFrame(id)
  }, [activeTab, view, cancelJumpTimer])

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
  }, [messageIds, activeTab])

  useEffect(() => {
    if (!scrollKey || view !== 'chat' || !nearBottomRef.current || jumpLockRef.current) return
    const el = threadRef.current
    if (!el) return
    const id = window.requestAnimationFrame(() => {
      el.scrollTop = el.scrollHeight
    })
    return () => window.cancelAnimationFrame(id)
  }, [scrollKey, view])

  // Images, late fonts, expanding tool rows and window resizes change content
  // or viewport height without changing scrollKey. Keep a reader pinned to the
  // bottom in those cases while never fighting a deliberate scroll-up.
  useEffect(() => {
    const thread = threadRef.current
    const page = pageRef.current
    if (!thread || !page || typeof ResizeObserver === 'undefined') return
    const keepPinned = () => {
      if (viewRef.current !== 'chat') return
      if (!nearBottomRef.current || jumpLockRef.current) return
      thread.scrollTop = thread.scrollHeight
    }
    const observer = new ResizeObserver(keepPinned)
    observer.observe(page)
    observer.observe(thread)
    return () => observer.disconnect()
  }, [activeTab])

  const handleScroll = useCallback(() => {
    const el = threadRef.current
    if (!el) return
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
    nearBottomRef.current = metrics.nearBottom
    setShowJump(metrics.showJump)
    if (metrics.nearBottom) setUnseenCount((count) => (count === 0 ? count : 0))
  }, [cancelJumpTimer, finishJump])

  const jumpToLatest = useCallback(() => {
    const el = threadRef.current
    if (!el) return
    cancelJumpTimer()
    jumpLockRef.current = false
    nearBottomRef.current = true
    setShowJump(false)
    setUnseenCount(0)
    if (prefersReducedMotion() || typeof el.scrollTo !== 'function') {
      el.scrollTop = el.scrollHeight
      return
    }
    // Smooth scrolling emits intermediate scroll events whose distance still
    // looks "away from bottom". Lock those events so the jump button does not
    // flicker back mid-animation; handleScroll re-arms an idle watchdog on each
    // frame, and this fallback clears the lock if no scroll events fire.
    jumpLockRef.current = true
    jumpTimerRef.current = window.setTimeout(finishJump, SMOOTH_JUMP_FALLBACK_MS)
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
  }, [cancelJumpTimer, finishJump])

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
      </main>
    )
  }

  const realLoading = isReal && !projection
  const retrying = loading || (realLoading && attemptedTab !== activeTab)
  const activeGenerationState = projection?.studio?.activeGeneration?.state ?? null
  const jumpState = showJump
    ? jumpButtonState({ unseenCount, generationState: activeGenerationState })
    : null
  const jumpAnnouncement =
    showJump && unseenCount > 0
      ? `有 ${formatUnseenCount(unseenCount)} 条新消息，可回到最新查看`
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
      />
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
              <Timeline projection={projection} tabKey={activeTab} targets={targets} />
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
            />
          )}
        </div>
      </section>
      <span className="conv-sr-only" role="status" aria-live="polite">
        {jumpAnnouncement}
      </span>
      <Composer
        key={activeTab}
        activeTab={activeTab}
        projection={projection}
        jump={
          view === 'chat' && projection && showJump && jumpState
            ? {
                onClick: jumpToLatest,
                label: jumpState.label,
                ariaLabel: jumpState.ariaLabel,
                live: jumpState.live,
                unseenCount: jumpState.unseenCount,
              }
            : undefined
        }
      />
    </main>
  )
}
