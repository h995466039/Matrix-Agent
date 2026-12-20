import { useEffect, useMemo, useRef, useState } from 'react'
import { getMissionConversation } from '../api'
import type { ConversationEntry } from '../types'

/**
 * Resolve report evidence seqs to original public records. Loaded session
 * entries are reused first; missing seqs are fetched in merged adjacent pages
 * instead of issuing one request per source.
 */
export function useSourceIndex(missionId: string, entries?: ConversationEntry[]) {
  const [fetched, setFetched] = useState<Record<number, ConversationEntry>>({})
  const requested = useRef(new Set<number>())
  const generation = useRef(missionId)

  useEffect(() => {
    if (generation.current === missionId) return
    generation.current = missionId
    requested.current = new Set()
    setFetched({})
  }, [missionId])

  const own = useMemo(() => new Map((entries ?? []).map(entry => [entry.seq, entry])), [entries])
  const merged = useMemo(() => {
    const result = new Map(own)
    for (const [key, entry] of Object.entries(fetched)) result.set(Number(key), entry)
    return result
  }, [own, fetched])
  const missingSeqs = useMemo(() => {
    const wanted = new Set<number>()
    for (const entry of entries ?? []) {
      for (const seq of entry.evidenceSeqs ?? []) {
        if (Number.isSafeInteger(seq) && seq > 0 && !merged.has(seq) && !requested.current.has(seq)) wanted.add(seq)
      }
    }
    return [...wanted].toSorted((left, right) => left - right)
  }, [entries, merged])
  const missingKey = missingSeqs.join(',')

  useEffect(() => {
    if (!missionId || !missingKey) return
    const wanted = missingKey.split(',').map(Number)
    for (const seq of wanted) requested.current.add(seq)
    const controller = new AbortController()
    const { signal } = controller
    let cursor = Math.max(...wanted) + 1
    const found: ConversationEntry[] = []
    const load = async () => {
      for (let depth = 0; depth < 4 && !signal.aborted; depth += 1) {
        const response = await getMissionConversation(missionId, { before: cursor }, signal)
        if (signal.aborted || response.missionId !== missionId) return
        found.push(...response.entries)
        const remaining = wanted.some(seq => !found.some(entry => entry.seq === seq))
        if (!remaining || !response.hasMore || !response.entries.length) break
        cursor = response.entries[0]!.seq
      }
      if (signal.aborted) return
      setFetched(previous => {
        const next = { ...previous }
        for (const entry of found) next[entry.seq] = entry
        return next
      })
    }
    void load().catch(() => {
      if (!signal.aborted) for (const seq of wanted) requested.current.delete(seq)
    })
    return () => controller.abort()
  }, [missionId, missingKey])

  return { sourceMap: merged, ready: !missingKey }
}
