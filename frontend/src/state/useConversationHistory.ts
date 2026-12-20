import { useEffect, useRef, useState } from 'react'
import { getMissionConversation } from '../api'
import type { ConversationPage } from '../types'
import { conversationCursor, mergeConversationPage, type ConversationDirection } from './conversationHistory'
import { conversationUpdates } from './useEventStream'

export function useConversationHistory(missionId: string) {
  const [history, setHistory] = useState<ConversationPage>()
  const [loading, setLoading] = useState<ConversationDirection>()
  const [failed, setFailed] = useState<ConversationDirection>()
  const request = useRef<(direction: ConversationDirection) => void>(() => {})

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    let saved: ConversationPage | undefined
    let active = false
    let pending = false
    let timer: number | undefined

    const load = async (direction: ConversationDirection) => {
      if (signal.aborted) return
      if (active) {
        if (direction === 'latest') pending = true
        return
      }
      window.clearTimeout(timer)
      active = true
      setLoading(direction)
      try {
        const cursor = conversationCursor(saved, direction)
        const page = await getMissionConversation(missionId, cursor, signal)
        if (signal.aborted) return
        saved = mergeConversationPage(missionId, saved, page, direction)
        setHistory(saved)
        setFailed(previous => previous === direction ? undefined : previous)
        if (cursor && 'after' in cursor && page.hasMore) pending = true
      } catch {
        if (!signal.aborted) setFailed(direction)
      } finally {
        active = false
        if (!signal.aborted) {
          setLoading(undefined)
          const delay = pending ? 100 : saved?.archive.state === 'pending' ? 2500 : 15_000
          pending = false
          timer = window.setTimeout(() => void load('latest'), delay)
        }
      }
    }

    const refresh = () => {
      if (document.hidden || pending) return
      pending = true
      if (!active) {
        window.clearTimeout(timer)
        timer = window.setTimeout(() => {
          pending = false
          void load('latest')
        }, 100)
      }
    }
    request.current = direction => void load(direction)
    conversationUpdates.addEventListener(missionId, refresh, { signal })
    document.addEventListener('visibilitychange', refresh, { signal })
    void load('latest')
    return () => {
      controller.abort()
      window.clearTimeout(timer)
    }
  }, [missionId])

  return { history: history?.missionId === missionId ? history : undefined, loading, failed, load: (direction: ConversationDirection) => request.current(direction) }
}
