/**
 * Lightweight cross-surface request for opening a referenced file or diff in
 * the workbench. FileTab/DiffTab subscribe to the window event and also consume
 * the module-level pending request if they mount after the click.
 */

export interface BenchFocusRequest {
  kind: 'file' | 'diff'
  path: string
  projectId?: string
  attemptId?: string
  line?: number
}

export const BENCH_FOCUS_EVENT = 'relay:bench-focus'

let pendingRequest: BenchFocusRequest | null = null

export function requestBenchFocus(request: BenchFocusRequest): void {
  pendingRequest = { ...request }
  if (typeof window !== 'undefined') {
    try {
      window.dispatchEvent(new CustomEvent<BenchFocusRequest>(BENCH_FOCUS_EVENT, { detail: pendingRequest }))
    } catch {
      // ignore custom event failures in restricted environments
    }
  }
}

export function consumeBenchFocusRequest(): BenchFocusRequest | null {
  const request = pendingRequest
  pendingRequest = null
  return request
}
