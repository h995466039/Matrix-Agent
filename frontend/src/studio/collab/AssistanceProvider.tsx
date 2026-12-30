import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import type { CollabAssistance } from '../../../../backend/src/types/collab-assistance'
import { studioErrorText } from '../apiCore'
import { studioEventSource } from '../events'
import { useStudio, useStudioActions } from '../store'
import { getCollabAssistance, requestCollabAssessment } from './collabApi'
import { useCollabStore } from './collabStore'

type Action = 'match' | 'review'

interface AssistanceContextValue {
  data: CollabAssistance | null
  failed: boolean
  busy: ReadonlyMap<string, Action>
  refresh: () => void
  request: (taskId: string, action: Action) => void
}

const AssistanceContext = createContext<AssistanceContextValue | null>(null)

export function useAssistance() {
  const value = useContext(AssistanceContext)
  if (!value) throw new Error('Missing Collab assistance provider')
  return value
}

export function useSuggestions() {
  const { data } = useAssistance()
  return data?.mode === 'assist' ? data : null
}

// One snapshot for the entire room, including open dispatch dialogs. Reuse the
// board's event-driven resync and visible-only 5s heartbeat for stalled workers.
export default function AssistanceProvider({ runId, children }: { runId: string; children: ReactNode }) {
  const actions = useStudioActions()
  const supported = useStudio((state) => state.capabilities?.features?.systemOne === true)
  const syncedAt = useCollabStore((state) => state.activeRunId === runId ? state.lastSyncedAt : null)
  const [data, setData] = useState<CollabAssistance | null>(null)
  const [failed, setFailed] = useState(false)
  const [revision, setRevision] = useState(0)
  const [busy, setBusy] = useState(new Map<string, Action>())
  const epoch = useRef(0)

  function refresh() {
    setRevision((current) => current + 1)
  }

  useEffect(() => {
    if (!supported) return
    const invalidate = () => {
      ++epoch.current
      setData(null)
      refresh()
    }
    const unsubscribe = studioEventSource.subscribe((frame) => {
      if (frame.type === 'studio.system_one.settings') invalidate()
      else if ((frame.runId ?? frame.payload.runId) === runId) refresh()
    }, { prefixes: ['studio.system_one.'], runId })
    window.addEventListener('studio:system-one-changed', invalidate)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      ++epoch.current
      unsubscribe()
      window.removeEventListener('studio:system-one-changed', invalidate)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [runId, supported])

  useEffect(() => {
    if (!supported || !syncedAt || document.hidden) return
    const controller = new AbortController()
    const timer = window.setTimeout(async () => {
      const current = ++epoch.current
      try {
        const result = await getCollabAssistance(runId, controller.signal)
        if (controller.signal.aborted || epoch.current !== current) return
        setData(result.runId === runId ? result : null)
        setFailed(false)
      } catch {
        if (controller.signal.aborted || epoch.current !== current) return
        setData(null)
        setFailed(true)
      }
    }, 80)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [revision, runId, supported, syncedAt])

  // Only an explicit operator action may run the model again. Read requests,
  // replayed events and a late completion from another room never trigger work.
  async function request(taskId: string, action: Action) {
    if (data?.mode !== 'assist' || busy.has(taskId)) return
    const current = ++epoch.current
    setBusy((state) => new Map(state).set(taskId, action))
    try {
      const result = await requestCollabAssessment(runId, taskId, action)
      if (epoch.current === current && result.runId === runId) setData(result)
      else refresh()
    } catch (error) {
      if (epoch.current === current) {
        actions.showToast(action === 'match' ? '匹配失败' : '复核失败', studioErrorText(error), 'error')
      }
      refresh()
    } finally {
      setBusy((state) => {
        const next = new Map(state)
        next.delete(taskId)
        return next
      })
    }
  }

  return (
    <AssistanceContext value={{ data: supported ? data : null, failed: supported && failed, busy, refresh, request }}>
      {children}
    </AssistanceContext>
  )
}
