import { useCallback, useState } from 'react'
import type { ToastMessage } from '../types'

/**
 * Transient action feedback (the toast). Kept out of App so the component tree
 * only receives `notify`/`toast` as a small domain instead of another useState
 * pair threaded through props.
 */
export function useToast() {
  const [toast, setToast] = useState<ToastMessage | null>(null)

  const notify = useCallback((title: string, detail?: string) => {
    setToast({ title, detail })
  }, [])

  const dismiss = useCallback(() => {
    setToast(null)
  }, [])

  return { toast, notify, dismiss }
}
