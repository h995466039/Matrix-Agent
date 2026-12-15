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
export function useMissionSnapshot(selectedId: string | undefined) {
  const [snapshot, setSnapshot] = useState<CollaborationSnapshot | null>(null)
  const [failedId, setFailedId] = useState<string>()
  const requestRef = useRef(0)
  const currentId = useRef(selectedId)
  currentId.current = selectedId

  const reload = useCallback(async (missionId: string | undefined, progressive = false) => {
    if (missionId !== currentId.current) return
    const requestId = ++requestRef.current
    if (!missionId) {
      setSnapshot(null)
      setFailedId(undefined)
      return
    }
    if (progressive) {
      setFailedId(undefined)
      try {
        const summary = normalizeSnapshot(await getCollaborationSummary(missionId))
        if (requestId !== requestRef.current) return
        setSnapshot(summary)
      } catch {
        // Summary is optional. Always attempt the full request on first load.
      }
    }
    if (requestId !== requestRef.current) return
    try {
      const full = normalizeSnapshot(await getCollaboration(missionId))
      if (requestId !== requestRef.current) return
      setSnapshot(full)
      setFailedId(undefined)
    } catch {
      // Retain any usable data, but never present an incomplete history as empty.
      if (requestId === requestRef.current) setFailedId(missionId)
    }
  }, [])

  useEffect(() => {
    void reload(selectedId, true)
    return () => { requestRef.current += 1 }
  }, [reload, selectedId])

  return { snapshot, setSnapshot, reload, failed: !!selectedId && failedId === selectedId }
}
