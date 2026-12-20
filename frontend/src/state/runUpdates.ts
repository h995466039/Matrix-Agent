import type { Run } from '../types'

/**
 * Apply one SSE event to the run list.
 *
 * Pure and reference-preserving: returns the same array when the event does not
 * touch a known run, so React can bail out of the re-render. This is the first
 * slice of the run-stream state layer — it replaces the two inline `setRuns`
 * mappers that used to live inside App's subscription effect.
 */
export function applyRunEvent(runs: Run[], type: string, payload: unknown): Run[] {
  if (type === 'run.finalization.updated' && payload && typeof payload === 'object') {
    const event = payload as {
      runId?: string
      attempt?: number
      finalization?: Run['finalization']
    }
    if (!event.runId || !event.finalization) return runs
    let touched = false
    const next = runs.map((run) => {
      if (run.id !== event.runId || (event.attempt !== undefined && event.attempt !== (run.attempt ?? 1))) return run
      touched = true
      return { ...run, finalization: event.finalization }
    })
    return touched ? next : runs
  }

  if (type === 'run.updated' && payload && typeof payload === 'object') {
    const event = payload as { runId?: string; patch?: Partial<Run> }
    const { patch } = event
    if (!event.runId || !patch) return runs
    let touched = false
    const next = runs.map((run) => {
      if (run.id !== event.runId || (patch.attempt !== undefined && patch.attempt !== (run.attempt ?? 1))) return run
      touched = true
      return { ...run, ...patch }
    })
    return touched ? next : runs
  }

  if (type === 'run.event.appended' && payload && typeof payload === 'object') {
    const event = payload as { runId?: string; event?: { text?: string; textEn?: string } }
    if (!event.runId || !event.event?.text) return runs
    const text = event.event.text
    const textEn = event.event.textEn ?? text
    let touched = false
    const next = runs.map((run) => {
      if (run.id !== event.runId) return run
      touched = true
      return { ...run, lastEvent: text, lastEventEn: textEn, currentActivity: text, currentActivityEn: textEn }
    })
    return touched ? next : runs
  }

  return runs
}
