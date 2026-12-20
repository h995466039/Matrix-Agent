import { useEffect, useRef, useState } from 'react'
import { subscribeToEvents } from '../api'
import type { Run } from '../types'
import { applyRunEvent } from './runUpdates'

export const conversationUpdates = new EventTarget()

interface EventStreamOptions {
  missionId: string | undefined
  trackManagedDelivery?: boolean
  snapshotSeq?: number
  refreshAll: (quiet?: boolean) => Promise<void>
  loadSnapshot: (missionId: string) => Promise<void>
  setRuns: (updater: (runs: Run[]) => Run[]) => void
}

/**
 * Owns the control-plane event stream: the SSE subscription, the connected
 * flag, and the two coalesced refreshes it triggers.
 *
 * The throttling timers live here instead of in App so components below never
 * need to know how live updates are batched. Callbacks must be stable
 * (`useCallback`), otherwise the subscription is recreated on every render.
 */
export function useEventStream({
  missionId,
  trackManagedDelivery,
  snapshotSeq,
  refreshAll,
  loadSnapshot,
  setRuns,
}: EventStreamOptions): boolean {
  const [connected, setConnected] = useState(false)
  const refreshTimer = useRef<number | null>(null)
  const snapshotTimer = useRef<number | null>(null)
  const watermark = useRef(snapshotSeq)
  const activeMission = useRef(missionId)
  const trackDelivery = useRef(trackManagedDelivery)
  useEffect(() => { trackDelivery.current = trackManagedDelivery }, [trackManagedDelivery])
  useEffect(() => { watermark.current = snapshotSeq }, [snapshotSeq])
  useEffect(() => { activeMission.current = missionId }, [missionId])

  useEffect(() => {
    let lastSeen = 0
    const scheduleRefresh = (delay: number) => {
      if (refreshTimer.current !== null) return
      refreshTimer.current = window.setTimeout(() => {
        refreshTimer.current = null
        void refreshAll(true)
      }, delay)
    }

    const scheduleSnapshot = (delay: number) => {
      if (!activeMission.current) return
      if (snapshotTimer.current !== null) return
      snapshotTimer.current = window.setTimeout(() => {
        snapshotTimer.current = null
        if (activeMission.current) void loadSnapshot(activeMission.current)
      }, delay)
    }

    const unsubscribe = subscribeToEvents({
      onOpen: () => {
        lastSeen = 0
        setConnected(true)
        conversationUpdates.dispatchEvent(new Event('space:connected'))
        if (activeMission.current) conversationUpdates.dispatchEvent(new Event(activeMission.current))
        scheduleRefresh(150)
        scheduleSnapshot(200)
      },
      onError: () => {
        setConnected(false)
      },
      onEvent: (type, payload, seq) => {
        if (type === 'run.log.chunk') return
        if (type === 'conversation.updated') {
          const mission = (payload as { missionId?: string } | null)?.missionId
          if (mission) conversationUpdates.dispatchEvent(new Event(mission))
          if (mission && mission === activeMission.current && trackDelivery.current) scheduleSnapshot(200)
          return
        }
        if (type === 'space.coordinator.changed') {
          const space = (payload as { spaceId?: string } | null)?.spaceId
          if (space) conversationUpdates.dispatchEvent(new Event(`space:${space}`))
          return
        }
        if (!seq || watermark.current === undefined) {
          scheduleRefresh(350)
          scheduleSnapshot(350)
          return
        }
        if (seq <= lastSeen || seq <= watermark.current) return
        lastSeen = seq
        if (type === 'run.updated' && payload && typeof payload === 'object') {
          const event = payload as { runId?: string; patch?: Partial<Run> }
          if (event.runId && event.patch) {
            setRuns((current) => applyRunEvent(current, type, payload))
            if (event.patch.state || event.patch.attempt !== undefined) { scheduleRefresh(350); scheduleSnapshot(350) }
            return
          }
        }
        if (type === 'run.finalization.updated' && payload && typeof payload === 'object') {
          const event = payload as { runId?: string; finalization?: { state?: string } }
          if (event.runId && event.finalization) {
            setRuns((current) => applyRunEvent(current, type, payload))
            if (event.finalization.state === 'completed' || event.finalization.state === 'retrying') {
              scheduleRefresh(350)
              scheduleSnapshot(350)
            }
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
        scheduleRefresh(500)
        const sourceId = (payload as { missionId?: string } | null)?.missionId
        if (!sourceId || sourceId === activeMission.current) scheduleSnapshot(type.startsWith('collaboration.') ? 110 : 400)
      },
    })

    return () => {
      unsubscribe()
      if (refreshTimer.current !== null) window.clearTimeout(refreshTimer.current)
      if (snapshotTimer.current !== null) window.clearTimeout(snapshotTimer.current)
      refreshTimer.current = null
      snapshotTimer.current = null
    }
  }, [refreshAll, loadSnapshot, setRuns])

  return connected
}
