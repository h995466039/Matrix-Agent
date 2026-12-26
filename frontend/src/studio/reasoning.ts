import type { StudioReasoningEffort } from '../types'

export const REASONING_EFFORT_MAX_LENGTH = 32
export const MAX_REASONING_OPTIONS = 16
export const REASONING_EFFORT_PATTERN = /^[a-z0-9][a-z0-9._-]{0,31}$/
export const DEFAULT_REASONING_OPTIONS: StudioReasoningEffort[] = [
  'auto',
  'low',
  'medium',
  'high',
]

/** Trim + lowercase an effort token; returns null when invalid. */
export function normalizeReasoningEffortToken(value: unknown): StudioReasoningEffort | null {
  if (typeof value !== 'string') return null
  const token = value.trim().toLowerCase()
  if (!token || token.length > REASONING_EFFORT_MAX_LENGTH) return null
  if (!REASONING_EFFORT_PATTERN.test(token)) return null
  return token
}

export function isValidReasoningEffort(value: unknown): value is StudioReasoningEffort {
  return normalizeReasoningEffortToken(value) === value
}

/** Restore a persisted draft/queue value, falling back to `auto`. */
export function normalizeReasoningEffortChoice(value: unknown): StudioReasoningEffort {
  return normalizeReasoningEffortToken(value) ?? 'auto'
}

/**
 * Parse the model editor's comma/newline separated list. `auto` is always
 * offered by the composer and is intentionally ignored in the stored list.
 */
export function parseReasoningOptionsInput(raw: string): {
  options: StudioReasoningEffort[]
  error: string
} {
  const parts = raw
    .split(/[,，\n]+/)
    .map((entry) => entry.trim())
    .filter(Boolean)
  if (parts.length === 0) {
    return { options: [], error: '请填写至少一个可用推理档位，例如 low, medium, high, xhigh, max。' }
  }
  const options: StudioReasoningEffort[] = []
  for (const part of parts) {
    const token = normalizeReasoningEffortToken(part)
    if (!token) {
      return {
        options: [],
        error: `推理档位“${part}”不合法：仅支持小写字母、数字、点、短横线和下划线，最长 32 字符。`,
      }
    }
    if (token === 'auto') continue
    if (!options.includes(token)) options.push(token)
  }
  if (options.length === 0) {
    return {
      options: [],
      error: '至少需要一个具体推理档位（auto 由发送界面自动提供，无需填写）。',
    }
  }
  if (options.length > MAX_REASONING_OPTIONS) {
    return { options: [], error: `可用推理档位最多 ${MAX_REASONING_OPTIONS} 个。` }
  }
  return { options, error: '' }
}

export function formatReasoningOptions(options?: readonly string[] | null): string {
  const concrete = (options ?? []).filter((entry) => entry && entry !== 'auto')
  return concrete.length > 0 ? concrete.join(', ') : 'low, medium, high'
}

const LABELS: Record<string, string> = {
  auto: '自动',
  off: '关闭',
  none: '不推理',
  minimal: '极低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最大',
  ultra: '极限',
}

const HINTS: Record<string, string> = {
  auto: '按问题复杂度决定',
  off: '关闭推理',
  none: '不启用推理',
  minimal: '最少思考',
  low: '简短问答',
  medium: '常规分析',
  high: '多步推演',
  xhigh: '更深入的推演',
  max: '最高推理强度',
  ultra: '极限推理强度',
}

export function reasoningLabel(effort: StudioReasoningEffort): string {
  return LABELS[effort] ?? effort
}

export function reasoningHint(effort: StudioReasoningEffort): string {
  return HINTS[effort] ?? ''
}
