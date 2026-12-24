import { useCallback, useEffect, useRef, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import { useStudio, useStudioActions } from '../store'
import { isDraftKey } from '../types'
import EngineeringView from '../views/EngineeringViews'
import Composer from './Composer'
import DocHeader from './DocHeader'
import NewSession from './NewSession'
import Timeline from './Timeline'
import './conversation.css'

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
  const nearBottomRef = useRef(true)
  const [showJump, setShowJump] = useState(false)
  const [attemptedTab, setAttemptedTab] = useState<string | null>(null)

  const isDraft = isDraftKey(activeTab)
  const isFresh = !!activeTab && isDraft && view === 'chat'
  const isReal = !!activeTab && !isDraft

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
    setShowJump(false)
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
  }, [activeTab, view])

  useEffect(() => {
    if (!scrollKey || view !== 'chat' || !nearBottomRef.current) return
    const el = threadRef.current
    if (!el) return
    const id = window.requestAnimationFrame(() => {
      el.scrollTop = el.scrollHeight
    })
    return () => window.cancelAnimationFrame(id)
  }, [scrollKey, view])

  const handleScroll = useCallback(() => {
    const el = threadRef.current
    if (!el) return
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight
    const near = distance < 96
    nearBottomRef.current = near
    setShowJump(!near && el.scrollHeight - el.clientHeight > 160)
  }, [])

  const jumpToLatest = useCallback(() => {
    const el = threadRef.current
    if (!el) return
    nearBottomRef.current = true
    setShowJump(false)
    const reduceMotion =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    if (reduceMotion || typeof el.scrollTo !== 'function') {
      el.scrollTop = el.scrollHeight
    } else {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
    }
  }, [])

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
        <div id="page" className="conv-page">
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
      <Composer
        key={activeTab}
        activeTab={activeTab}
        projection={projection}
        jump={view === 'chat' && projection && showJump ? { onClick: jumpToLatest } : undefined}
      />
    </main>
  )
}
