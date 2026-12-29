import { useCallback, useRef, useState } from 'react'
import { p1ErrorMessage } from '../../features/studio/p1/p1Api'
import { useStudioActions } from '../store'

export interface ActionMessages {
  success: string
  detail?: string
  error?: string
}

export interface ActionRunOptions {
  /** Keep failures beside the triggering control instead of duplicating them in a global toast. */
  inlineError?: boolean
}

export interface ActionRunner {
  busy: string | null
  error: string | null
  run: <T>(
    key: string,
    fn: () => Promise<T>,
    messages: ActionMessages,
    options?: ActionRunOptions,
  ) => Promise<T | null>
  clearError: () => void
}

export function useActionRunner(onChanged: () => void): ActionRunner {
  const actions = useStudioActions()
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const inFlight = useRef(false)

  const run = useCallback(
    async <T,>(
      key: string,
      fn: () => Promise<T>,
      messages: ActionMessages,
      options?: ActionRunOptions,
    ): Promise<T | null> => {
      if (inFlight.current) return null
      inFlight.current = true
      setBusy(key)
      setError(null)
      try {
        const result = await fn()
        actions.showToast(messages.success, messages.detail, 'ok')
        onChanged()
        return result
      } catch (caught) {
        const detail = p1ErrorMessage(caught, 'zh')
        setError(detail)
        if (!options?.inlineError) {
          actions.showToast(messages.error ?? '操作失败', detail, 'error')
        }
        onChanged()
        return null
      } finally {
        inFlight.current = false
        setBusy(null)
      }
    },
    [actions, onChanged],
  )

  const clearError = useCallback(() => setError(null), [])

  return { busy, error, run, clearError }
}
