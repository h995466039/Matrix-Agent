import { useEffect, useRef, useState } from 'react'
import { subscribeToEvents } from '../api'
import type { Run } from '../types'
import { applyRunEvent } from './runUpdates'

interface EventStreamOptions {
  missionId: string | undefined
  refreshAll: (quiet?: boolean) => Promise<void>
  loadSnapshot: (missionId: string) => Promise<void>
  setRuns: (updater: (runs: Run[]) => Run[]) => void
}

/**
 * Owns the control-plane event stream: the SSE subscription, the connected
 * flag, and the two debounced refreshes it triggers.
 *
 * The debounce timers live here instead of in App so components below never
 * need to know how live updates are batched. Callbacks must be stable
 * (`useCallback`), otherwise the subscription is recreated on every render.
 */
export function useEventStream({
  missionId,
  refreshAll,
  loadSnapshot,
  setRuns,
}: EventStreamOptions): boolean {
  const [connected, setConnected] = useState(true)
  const refreshTimer = useRef<number | null>(null)
  const snapshotTimer = useRef<number | null>(null)

  useEffect(() => {
    const scheduleRefresh = (delay: number) => {
      if (refreshTimer.current !== null) window.clearTimeout(refreshTimer.current)
      refreshTimer.current = window.setTimeout(() => {
        refreshTimer.current = null
        void refreshAll(true)
      }, delay)
    }

    const scheduleSnapshot = (delay: number) => {
      if (!missionId) return
      if (snapshotTimer.current !== null) window.clearTimeout(snapshotTimer.current)
      snapshotTimer.current = window.setTimeout(() => {
        snapshotTimer.current = null
        void loadSnapshot(missionId)
      }, delay)
    }

    const unsubscribe = subscribeToEvents({
      onOpen: () => {
        setConnected(true)
        scheduleRefresh(150)
        scheduleSnapshot(200)
      },
      onError: () => {
        setConnected(false)
      },
      onEvent: (type, payload) => {
        if (type === 'run.log.chunk') return
        if (type === 'run.updated' && payload && typeof payload === 'object') {
          const event = payload as { runId?: string; patch?: Partial<Run> }
          if (event.runId && event.patch) {
            setRuns((current) => applyRunEvent(current, type, payload))
            return
          }
        }
        if (type === 'run.event.appended' && payload && typeof payload === 'object') {
          const event = payload as { runId?: string; event?: { text?: string } }
          if (event.runId && event.event?.text) {
            setRuns((current) => applyRunEvent(current, type, payload))
            return
          }
        }
        scheduleRefresh(700)
        scheduleSnapshot(700)
      },
    })

    return () => {
      unsubscribe()
      if (refreshTimer.current !== null) window.clearTimeout(refreshTimer.current)
      if (snapshotTimer.current !== null) window.clearTimeout(snapshotTimer.current)
    }
  }, [missionId, refreshAll, loadSnapshot, setRuns])

  return connected
}
