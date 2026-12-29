import { useCallback, useEffect, useState } from 'react'

export interface RecoveryFocusTarget {
  conversationId: string
  attemptId: string
}

let pendingRecoveryFocus: RecoveryFocusTarget | null = null
const listeners = new Set<(target: RecoveryFocusTarget) => void>()

/** Ask the review view to reveal and focus one recovery reconciliation item. */
export function requestRecoveryFocus(target: RecoveryFocusTarget): void {
  pendingRecoveryFocus = { ...target }
  for (const listener of listeners) listener(pendingRecoveryFocus)
}

function consumeRecoveryFocus(conversationId: string): RecoveryFocusTarget | null {
  if (!pendingRecoveryFocus || pendingRecoveryFocus.conversationId !== conversationId) {
    return null
  }
  const target = pendingRecoveryFocus
  pendingRecoveryFocus = null
  return target
}

export function useRecoveryFocus(conversationId: string | null) {
  const [target, setTarget] = useState<RecoveryFocusTarget | null>(null)

  useEffect(() => {
    if (!conversationId) return
    const accept = () => {
      const next = consumeRecoveryFocus(conversationId)
      if (next) setTarget(next)
    }
    accept()
    listeners.add(accept)
    return () => {
      listeners.delete(accept)
    }
  }, [conversationId])

  const clear = useCallback(() => setTarget(null), [])
  return [target, clear] as const
}
