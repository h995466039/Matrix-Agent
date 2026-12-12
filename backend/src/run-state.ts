import type { RunState } from './types.js'

/**
 * The run lifecycle as data: every legal state change lives in this table, so
 * adding a state (or forbidding an edge) is one edit here instead of a hunt
 * through the manager.
 *
 * Self-transitions are always allowed: several code paths rewrite a run with
 * the same state when only bookkeeping columns changed.
 */
export const RUN_TRANSITIONS: Readonly<Record<RunState, readonly RunState[]>> = {
  queued: ['running', 'blocked', 'canceled', 'completed', 'passed', 'failed', 'waiting'],
  running: ['waiting', 'passed', 'failed', 'canceled', 'blocked', 'paused', 'completed'],
  waiting: ['running', 'passed', 'failed', 'canceled', 'blocked', 'completed'],
  blocked: ['queued', 'running', 'waiting', 'canceled', 'completed'],
  paused: ['running', 'canceled', 'blocked'],
  passed: ['queued', 'running', 'completed', 'canceled'],
  failed: ['queued', 'running', 'completed', 'canceled'],
  canceled: ['queued', 'running', 'completed'],
  completed: ['queued', 'running', 'canceled'],
}

export const TERMINAL_RUN_STATES: ReadonlySet<RunState> = new Set([
  'passed',
  'failed',
  'canceled',
  'completed',
])

export function isTerminalRunState(state: RunState): boolean {
  return TERMINAL_RUN_STATES.has(state)
}

export function canRunTransition(from: RunState, to: RunState): boolean {
  if (from === to) return true
  return (RUN_TRANSITIONS[from] ?? []).includes(to)
}

/**
 * Called from the single write path (`RunManager.updateRun`). A violation means
 * the lifecycle is being driven from a path the table does not know about.
 */
export function assertRunTransition(from: RunState, to: RunState, runId: string): void {
  if (canRunTransition(from, to)) return
  const allowed = RUN_TRANSITIONS[from].join(', ') || '(none)'
  throw new Error(
    `Illegal run transition ${from} -> ${to} for ${runId}; allowed from ${from}: ${allowed}`,
  )
}
