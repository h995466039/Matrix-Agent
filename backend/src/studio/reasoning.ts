import type { StudioReasoningEffort } from '../types/studio.js'

/**
 * Reasoning effort values are provider-defined: common names include `minimal`,
 * `low`, `medium`, `high`, `xhigh` and `max`, while some providers expose other
 * tokens. Keep validation to a small, URL/JSON-safe vocabulary instead of a
 * closed enum, and make each model's accepted list configurable in the catalog.
 */
export const REASONING_EFFORT_MAX_LENGTH = 32
export const MAX_REASONING_OPTIONS = 16
export const REASONING_EFFORT_PATTERN = /^[a-z0-9][a-z0-9._-]{0,31}$/
export const DEFAULT_REASONING_OPTIONS: readonly StudioReasoningEffort[] = [
  'auto',
  'low',
  'medium',
  'high',
]

/** Normalize user input (trim + lowercase) to a valid effort token, or null. */
export function normalizeReasoningEffortToken(value: unknown): StudioReasoningEffort | null {
  if (typeof value !== 'string') return null
  const token = value.trim().toLowerCase()
  if (!token || token.length > REASONING_EFFORT_MAX_LENGTH) return null
  if (!REASONING_EFFORT_PATTERN.test(token)) return null
  return token
}

/** True only for an already-normalized token persisted or sent on the wire. */
export function isReasoningEffortToken(value: unknown): value is StudioReasoningEffort {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= REASONING_EFFORT_MAX_LENGTH &&
    value === value.trim() &&
    value === value.toLowerCase() &&
    REASONING_EFFORT_PATTERN.test(value)
  )
}

/**
 * Normalize an explicit list of model-level reasoning options. Returns null
 * when malformed or longer than the configured cap; callers add field errors.
 */
export function normalizeReasoningOptionsList(
  value: unknown,
): StudioReasoningEffort[] | null {
  if (!Array.isArray(value) || value.length > MAX_REASONING_OPTIONS) return null
  const result: StudioReasoningEffort[] = []
  for (const entry of value) {
    const token = normalizeReasoningEffortToken(entry)
    if (!token) return null
    if (!result.includes(token)) result.push(token)
  }
  return result
}

/** Filter persisted options, returning only normalized valid tokens. */
export function sanitizeReasoningOptions(value: unknown): StudioReasoningEffort[] {
  if (!Array.isArray(value)) return []
  const result: StudioReasoningEffort[] = []
  for (const entry of value) {
    const token = normalizeReasoningEffortToken(entry)
    if (!token) continue
    if (!result.includes(token)) result.push(token)
    if (result.length >= MAX_REASONING_OPTIONS) break
  }
  return result
}

/**
 * `auto` is always selectable as the "let the model decide" choice; any other
 * effort must be present in the model's configured option list.
 */
export function reasoningEffortAllowed(
  effort: StudioReasoningEffort,
  options: readonly StudioReasoningEffort[],
): boolean {
  return effort === 'auto' || options.includes(effort)
}
