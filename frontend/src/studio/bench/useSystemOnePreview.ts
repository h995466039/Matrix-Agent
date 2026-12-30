import { useCallback, useEffect, useEffectEvent, useState } from 'react'
import type { ConversationProjection } from '../../types'
import { studioEventSource, type StudioEventFrame } from '../events'
import { getSystemOnePreview, type SystemOnePreview } from '../system-one'
import { useStudio, useStudioActions } from '../store'
import { matchesStepReview } from './collaborationGraph'

interface PreviewResult {
  conversationId: string
  data: SystemOnePreview | null
  failed: boolean
}

export function useSystemOnePreview(
  conversationId: string,
  projection: ConversationProjection | null,
) {
  const actions = useStudioActions()
  const supported = useStudio((state) => state.capabilities?.features?.systemOne === true)
  const visible = useStudio((state) => state.page === 'conversation' && state.benchOpen && state.benchTab === 'flow')
  const [result, setResult] = useState<PreviewResult | null>(null)
  const [version, setVersion] = useState(0)
  const refresh = useCallback(() => setVersion((current) => current + 1), [])
  const coordinator = visible ? projection?.coordinator : null
  const goalId = coordinator?.goalInputId
  const phase = coordinator?.phase
  const job = coordinator?.currentJob
  const plan = visible ? projection?.plan : null
  const deliveryId = visible ? projection?.currentDelivery?.id : null
  const enabled = supported && Boolean(result?.data?.enabled)
  // Never paint another conversation's recommendations while a request is in flight.
  const current = result?.conversationId === conversationId ? result : null
  const relevant = useEffectEvent((frame: StudioEventFrame) => {
    if (frame.type === 'studio.system_one.settings') return true
    if (!visible) return false
    if (frame.payload.conversationId === conversationId) return true
    // The managed runtime can start in a different conversation or on the task board.
    return current?.data?.profile?.managed && frame.type === 'studio.system_one.decision' && frame.payload.status === 'pending'
  })
  const pending = useEffectEvent((data: SystemOnePreview) => data.decisions.some((item) => {
    if (item.status !== 'pending') return false
    if (item.stage === 'route') return item.goalInputId === goalId
    if (item.stage === 'step_review') return plan?.steps.some((step) => matchesStepReview(item, plan, step))
    return deliveryId && item.deliveryId === deliveryId
  }))

  useEffect(() => {
    if (!supported) return
    // A local settings save also arrives over the shared Studio stream. Coalesce
    // both notifications and any replayed frames into one read of current state.
    let timer: number | undefined
    const schedule = () => {
      window.clearTimeout(timer)
      timer = window.setTimeout(refresh, 80)
    }
    const unsubscribe = studioEventSource.subscribe((frame) => {
      if (relevant(frame)) schedule()
    }, {
      prefixes: ['studio.system_one.'],
      onOpen: (reconnected) => { if (reconnected) schedule() },
      onResync: schedule,
    })
    const resume = () => { if (visible && !document.hidden) schedule() }
    document.addEventListener('visibilitychange', resume)
    window.addEventListener('studio:system-one-changed', schedule)
    return () => {
      unsubscribe()
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', resume)
      window.removeEventListener('studio:system-one-changed', schedule)
    }
  }, [supported, refresh, visible])

  useEffect(() => {
    if (!supported) return
    const controller = new AbortController()
    const { signal } = controller
    let timer: number | undefined
    async function load() {
      try {
        const data = await getSystemOnePreview(conversationId, signal)
        if (signal.aborted) return
        setResult({ conversationId, data, failed: false })
        // Only short-lived inference and runtime transitions need polling. All
        // other updates follow the existing coordinator projection and settings.
        const preparing = data.runtime?.status === 'installing' || data.runtime?.status === 'starting'
        if (visible && data.enabled && !document.hidden && (preparing || pending(data))) {
          timer = window.setTimeout(load, 1500)
        }
      } catch {
        if (signal.aborted) return
        setResult((previous) => ({
          conversationId,
          data: previous?.conversationId === conversationId ? previous.data : null,
          failed: true,
        }))
      }
    }
    void load()
    return () => {
      controller.abort()
      window.clearTimeout(timer)
    }
  }, [supported, conversationId, version, visible, goalId, phase, job?.id, job?.state, plan?.id, plan?.version, deliveryId])

  useEffect(() => {
    if (!supported || result?.data) actions.syncSystemOneBench(enabled)
  }, [actions, supported, result?.data, enabled])

  const available = enabled || Boolean(supported && current?.failed && !current.data)
  return { available, preview: current?.data ?? null, failed: current?.failed ?? false, refresh }
}
