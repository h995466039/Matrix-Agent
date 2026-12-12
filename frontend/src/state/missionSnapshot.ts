import { useCallback, useEffect, useRef, useState } from 'react'
import { getCollaboration, getCollaborationSummary } from '../api'
import type { CollaborationSnapshot } from '../types'

/** Fill in arrays the API may omit; keeps consumers from null-checking everything. */
export function normalizeSnapshot(raw: CollaborationSnapshot): CollaborationSnapshot {
  return {
    ...raw,
    threads: raw.threads ?? [],
    edges: raw.edges ?? [],
    messages: raw.messages ?? [],
    turns: raw.turns ?? [],
    escalations: raw.escalations ?? [],
    steps: raw.steps ?? [],
    acks: raw.acks ?? [],
    interfaces: raw.interfaces ?? [],
    relations: raw.relations ?? [],
    decisions: raw.decisions ?? [],
    progress: raw.progress ?? [],
    verifications: raw.verifications ?? [],
    memory: raw.memory ?? [],
    actions: raw.actions ?? [],
    actionLog: raw.actionLog ?? [],
    budget: raw.budget ?? { maxTurnsPerThread: 20, defaultRoundBudget: 4 },
  }
}

/**
 * Mission snapshot domain: the current snapshot, the progressive load
 * (summary first, full second) and the request sequence that drops stale
 * responses. Callers only pass the mission id.
 */
export function useMissionSnapshot(missionId: string | undefined) {
  const [snapshot, setSnapshot] = useState<CollaborationSnapshot | null>(null)
  const requestRef = useRef(0)

  const reload = useCallback(async (missionId: string | undefined) => {
    if (!missionId) {
      requestRef.current += 1
      setSnapshot(null)
      return
    }
    const requestId = ++requestRef.current
    try {
      const data = normalizeSnapshot(await getCollaboration(missionId))
      if (requestId === requestRef.current) setSnapshot(data)
    } catch {
      // ignore transient fetch errors
    }
  }, [])

  const loadProgressive = useCallback(async (missionId: string | undefined) => {
    if (!missionId) {
      requestRef.current += 1
      setSnapshot(null)
      return
    }
    const requestId = ++requestRef.current
    try {
      const summary = normalizeSnapshot(await getCollaborationSummary(missionId))
      if (requestId !== requestRef.current) return
      setSnapshot(summary)
      await new Promise<void>((resolve) => {
        window.requestAnimationFrame(() => resolve())
      })
      const full = normalizeSnapshot(await getCollaboration(missionId))
      if (requestId === requestRef.current) setSnapshot(full)
    } catch {
      // Summary is an optimization; fall back to the full snapshot.
      try {
        const full = normalizeSnapshot(await getCollaboration(missionId))
        if (requestId === requestRef.current) setSnapshot(full)
      } catch {
        // ignore transient fetch errors
      }
    }
  }, [])



  useEffect(() => {
    void loadProgressive(missionId)
  }, [loadProgressive, missionId])

  return { snapshot, setSnapshot, reload }
}
