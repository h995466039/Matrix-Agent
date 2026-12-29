import { useLayoutEffect, useState } from 'react'
import { useStudio } from '../store'
import { consumeDiffFocus, subscribeDiffFocus, type DiffFocusTarget } from '../reviewNotesApi'

export interface BenchFocusRequest {
  kind: 'file' | 'diff'
  path: string
  projectId?: string
  attemptId?: string
  line?: number
}

export const BENCH_FOCUS_EVENT = 'relay:bench-focus'

type TraceFocusRequest = {
  kind: 'trace'
  conversationId: string
  projectId: string
  attemptId?: string | null
}

let pendingRequest: BenchFocusRequest | TraceFocusRequest | null = null

export function requestBenchFocus(request: BenchFocusRequest | TraceFocusRequest): void {
  pendingRequest = { ...request }
  if (typeof window !== 'undefined') {
    try {
      window.dispatchEvent(new CustomEvent(BENCH_FOCUS_EVENT, { detail: pendingRequest }))
    } catch {
      // ignore custom event failures in restricted environments
    }
  }
}

export function consumeBenchFocusRequest(): BenchFocusRequest | null {
  if (pendingRequest?.kind === 'trace') return null
  const request = pendingRequest
  pendingRequest = null
  return request
}

// A jump may precede the panel mounting, or arrive while the same tab is open.
// Leave selection unset until the initial request is read, so the default
// attempt never issues a competing request for a different project.
export function useAttemptFocus(kind: 'trace' | 'diff', conversationId: string | null) {
  const open = useStudio((state) => state.benchOpen)
  const [focus, setFocus] = useState<DiffFocusTarget | null>(null)
  useLayoutEffect(() => {
    if (!conversationId || !open) return
    const accept = () => {
      let target: DiffFocusTarget | null = null
      if (kind === 'diff') {
        target = consumeDiffFocus(conversationId)
      } else if (pendingRequest?.kind === 'trace' && pendingRequest.conversationId === conversationId) {
        target = pendingRequest
        pendingRequest = null
      }
      setFocus((current) => target ?? (current?.conversationId === conversationId ? current : { conversationId }))
    }
    accept()
    if (kind === 'diff') return subscribeDiffFocus(accept)
    window.addEventListener(BENCH_FOCUS_EVENT, accept)
    return () => window.removeEventListener(BENCH_FOCUS_EVENT, accept)
  }, [kind, conversationId, open])
  return [focus?.conversationId === conversationId ? focus : null, setFocus] as const
}
