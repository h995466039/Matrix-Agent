/**
 * RFC 5545 RRULE helper for Studio custom automation schedules.
 *
 * Recurrences are evaluated on wall-clock dates (as UTC) and converted back to
 * the configured IANA time zone so DST transitions don't drift the local time.
 * Only bounded, non-second-level rules are accepted; `rrule` recursion is
 * delegated to the MIT-licensed `rrule` package.
 */
import rrulePkg from 'rrule'
import type { RRule as RRuleInstance } from 'rrule'

const { RRule } = rrulePkg

export const STUDIO_RRULE_MAX_LENGTH = 2048

export interface ParsedRrule {
  rrule: string
  /** Single BYHOUR/BYMINUTE display time derived from the rule, if any. */
  displayAt: string | null
}

export type RruleParseResult =
  | { ok: true; value: ParsedRrule }
  | { ok: false; reason: string }

const SUPPORTED_FREQS = new Set(['YEARLY', 'MONTHLY', 'WEEKLY', 'DAILY', 'HOURLY'])
const SUPPORTED_KEYS = new Set([
  'FREQ',
  'INTERVAL',
  'COUNT',
  'UNTIL',
  'BYSECOND',
  'BYMINUTE',
  'BYHOUR',
  'BYDAY',
  'BYMONTHDAY',
  'BYYEARDAY',
  'BYWEEKNO',
  'BYMONTH',
  'BYSETPOS',
  'WKST',
])
const WEEKDAYS = new Set(['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'])

function parseIntegerList(
  key: string,
  raw: string,
  min: number,
  max: number,
  allowNegative = false,
): string | null {
  const values = raw.split(',').map((value) => value.trim()).filter(Boolean)
  if (values.length === 0) return `${key} 不能为空。`
  for (const value of values) {
    if (!/^[+-]?\d+$/.test(value)) return `${key} 值无效：${value}。`
    const numeric = Number(value)
    if (!Number.isInteger(numeric)) return `${key} 值无效：${value}。`
    if (allowNegative) {
      if (numeric === 0 || Math.abs(numeric) < min || Math.abs(numeric) > max) {
        return `${key} 超出范围（±${min}–±${max}）：${value}。`
      }
    } else if (numeric < min || numeric > max) {
      return `${key} 超出范围（${min}–${max}）：${value}。`
    }
  }
  return null
}

function validateByday(raw: string): string | null {
  const tokens = raw.split(',').map((token) => token.trim()).filter(Boolean)
  if (tokens.length === 0) return 'BYDAY 不能为空。'
  for (const token of tokens) {
    const match = /^([+-]?\d{1,2})?([A-Z]{2})$/.exec(token)
    if (!match || !WEEKDAYS.has(match[2]!)) return `BYDAY 值无效：${token}。`
    if (match[1]) {
      const ordinal = Number(match[1])
      if (!Number.isInteger(ordinal) || ordinal === 0 || Math.abs(ordinal) > 53) {
        return `BYDAY 序号超出范围：${token}。`
      }
    }
  }
  return null
}

function validateUntil(raw: string): { value: string } | { reason: string } {
  if (/^\d{8}$/.test(raw)) {
    // RFC 5545 DATE UNTIL is inclusive through the end of that local day.
    return { value: `${raw}T235959Z` }
  }
  if (/^\d{8}T\d{6}Z$/.test(raw)) return { value: raw }
  return { reason: `UNTIL 仅支持 YYYYMMDD 或 YYYYMMDDTHHMMSSZ：${raw}。` }
}

/**
 * Validate and canonicalize an RRULE body (optionally prefixed with RRULE:).
 * Unsupported or malformed rules fail with a readable reason instead of being
 * silently coerced.
 */
export function parseRruleText(raw: string): RruleParseResult {
  const text = raw.trim()
  if (!text) return { ok: false, reason: 'rrule 不能为空。' }
  if (text.length > STUDIO_RRULE_MAX_LENGTH) {
    return { ok: false, reason: `rrule 超过 ${STUDIO_RRULE_MAX_LENGTH} 个字符。` }
  }
  if (/[\r\n\0]/.test(text)) return { ok: false, reason: 'rrule 不能包含换行或 NUL 字符。' }
  if (/^(RDATE|EXDATE|DTSTART)\b/i.test(text)) {
    return { ok: false, reason: '仅支持 RRULE 规则，不支持 RDATE/EXDATE/DTSTART 行。' }
  }
  const body = text.replace(/^RRULE\s*:/i, '').trim()
  if (!body) return { ok: false, reason: 'rrule 缺少规则内容。' }
  const entries = new Map<string, string>()
  const order: string[] = []
  for (const token of body.split(';')) {
    const trimmed = token.trim()
    if (!trimmed) continue
    const separator = trimmed.indexOf('=')
    if (separator <= 0 || separator === trimmed.length - 1) {
      return { ok: false, reason: `无法解析 rrule 字段：${trimmed.slice(0, 40)}。` }
    }
    const key = trimmed.slice(0, separator).trim().toUpperCase()
    let value = trimmed.slice(separator + 1).trim().toUpperCase()
    if (!key || !value) return { ok: false, reason: `无法解析 rrule 字段：${trimmed.slice(0, 40)}。` }
    if (!SUPPORTED_KEYS.has(key)) {
      return { ok: false, reason: `暂不支持 rrule 字段 ${key}。` }
    }
    if (entries.has(key)) return { ok: false, reason: `rrule 字段重复：${key}。` }
    if (key === 'UNTIL') {
      const until = validateUntil(value)
      if ('reason' in until) return { ok: false, reason: until.reason }
      value = until.value
    }
    entries.set(key, value)
    order.push(key)
  }
  const freq = entries.get('FREQ')
  if (!freq) return { ok: false, reason: 'rrule 缺少 FREQ 频率。' }
  if (!SUPPORTED_FREQS.has(freq)) {
    return {
      ok: false,
      reason: `不支持的 rrule 频率：${freq.slice(0, 30)}（支持 YEARLY/MONTHLY/WEEKLY/DAILY/HOURLY）。`,
    }
  }
  if (entries.has('COUNT') && entries.has('UNTIL')) {
    return { ok: false, reason: 'rrule 不能同时指定 COUNT 与 UNTIL。' }
  }
  const interval = entries.get('INTERVAL')
  if (interval !== undefined) {
    if (!/^\d+$/.test(interval) || Number(interval) < 1 || Number(interval) > 10_000) {
      return { ok: false, reason: `INTERVAL 必须在 1–10000 之间：${interval}。` }
    }
  }
  const count = entries.get('COUNT')
  if (count !== undefined) {
    if (!/^\d+$/.test(count) || Number(count) < 1 || Number(count) > 100_000) {
      return { ok: false, reason: `COUNT 必须在 1–100000 之间：${count}。` }
    }
  }
  for (const key of ['BYSECOND', 'BYMINUTE', 'BYHOUR', 'BYMONTH', 'BYMONTHDAY', 'BYYEARDAY', 'BYWEEKNO', 'BYSETPOS']) {
    const value = entries.get(key)
    if (value === undefined) continue
    let problem: string | null = null
    if (key === 'BYSECOND') problem = parseIntegerList(key, value, 0, 59)
    else if (key === 'BYMINUTE') problem = parseIntegerList(key, value, 0, 59)
    else if (key === 'BYHOUR') problem = parseIntegerList(key, value, 0, 23)
    else if (key === 'BYMONTH') problem = parseIntegerList(key, value, 1, 12)
    else if (key === 'BYMONTHDAY') problem = parseIntegerList(key, value, 1, 31, true)
    else if (key === 'BYYEARDAY') problem = parseIntegerList(key, value, 1, 366, true)
    else if (key === 'BYWEEKNO') problem = parseIntegerList(key, value, 1, 53, true)
    else if (key === 'BYSETPOS') problem = parseIntegerList(key, value, 1, 366, true)
    if (problem) return { ok: false, reason: problem }
  }
  const byday = entries.get('BYDAY')
  if (byday !== undefined) {
    const problem = validateByday(byday)
    if (problem) return { ok: false, reason: problem }
  }
  const wkst = entries.get('WKST')
  if (wkst !== undefined && !WEEKDAYS.has(wkst)) {
    return { ok: false, reason: `WKST 值无效：${wkst}。` }
  }

  const canonicalParts = [`FREQ=${freq}`]
  for (const key of order) {
    if (key === 'FREQ') continue
    canonicalParts.push(`${key}=${entries.get(key)!}`)
  }
  const canonical = canonicalParts.join(';')
  try {
    const options = RRule.parseString(canonical)
    const probe = new RRule({
      ...options,
      dtstart: new Date(Date.UTC(2024, 0, 1)),
    })
    probe.after(new Date(Date.UTC(2023, 11, 31)))
  } catch {
    return { ok: false, reason: 'rrule 规则无效，无法计算下一次执行时间。' }
  }
  const byHour = entries.get('BYHOUR')?.split(',') ?? []
  const byMinute = entries.get('BYMINUTE')?.split(',') ?? []
  let displayAt: string | null = null
  if ((byHour.length === 0 || byHour.length === 1) && (byMinute.length === 0 || byMinute.length === 1)) {
    const hour = byHour.length === 1 ? Number(byHour[0]) : null
    const minute = byMinute.length === 1 ? Number(byMinute[0]) : null
    if (hour !== null || minute !== null) {
      const safeHour = hour !== null && hour >= 0 && hour <= 23 ? hour : 9
      const safeMinute = minute !== null && minute >= 0 && minute <= 59 ? minute : 0
      displayAt = `${String(safeHour).padStart(2, '0')}:${String(safeMinute).padStart(2, '0')}`
    }
  }
  return { ok: true, value: { rrule: canonical, displayAt } }
}

export function normalizeRruleText(raw: string): string | null {
  const parsed = parseRruleText(raw)
  return parsed.ok ? parsed.value.rrule : null
}

export function deriveRruleDisplayAt(raw: string, fallback = '09:00'): string {
  const parsed = parseRruleText(raw)
  if (parsed.ok && parsed.value.displayAt) return parsed.value.displayAt
  return fallback
}

export function isValidRruleStart(raw: string): boolean {
  const trimmed = raw.trim()
  if (!trimmed) return false
  return Number.isFinite(Date.parse(trimmed))
}

interface LocalParts {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
}

const formatterCache = new Map<string, Intl.DateTimeFormat>()

function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone }).format(new Date())
    return true
  } catch {
    return false
  }
}

function localParts(date: Date, timeZone: string): LocalParts {
  let formatter = formatterCache.get(timeZone)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    })
    formatterCache.set(timeZone, formatter)
  }
  const values: Record<string, number> = {}
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== 'literal') values[part.type] = Number(part.value)
  }
  let hour = values.hour ?? 0
  if (hour === 24) hour = 0
  return {
    year: values.year ?? 1970,
    month: values.month ?? 1,
    day: values.day ?? 1,
    hour,
    minute: values.minute ?? 0,
    second: values.second ?? 0,
  }
}

function localAsUtcMs(parts: LocalParts): number {
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second, 0)
}

function zonedTimeToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  timeZone: string,
): Date {
  const target = Date.UTC(year, month - 1, day, hour, minute, second, 0)
  let guess = target
  for (let iteration = 0; iteration < 4; iteration += 1) {
    const parts = localParts(new Date(guess), timeZone)
    const asUtc = localAsUtcMs({ ...parts, second })
    const diff = asUtc - target
    if (diff === 0) break
    guess -= diff
  }
  return new Date(guess)
}

/**
 * Compute the next occurrence after `from` for a timezone-aware RRULE. The
 * rule is expanded in wall-clock space, then mapped back to UTC so a fixed
 * 09:30 local schedule stays 09:30 across DST changes.
 */
export function computeRruleNextRunAt(
  rruleRaw: string,
  dtstartRaw: string,
  timeZone: string,
  from: Date = new Date(),
): string | null {
  if (!isValidTimeZone(timeZone)) return null
  const parsed = parseRruleText(rruleRaw)
  if (!parsed.ok) return null
  const startMs = Date.parse(dtstartRaw)
  if (!Number.isFinite(startMs)) return null
  let options: Record<string, unknown>
  try {
    options = RRule.parseString(parsed.value.rrule) as unknown as Record<string, unknown>
  } catch {
    return null
  }
  const startLocal = localParts(new Date(startMs), timeZone)
  const wallStart = new Date(localAsUtcMs(startLocal))
  if (options.until instanceof Date) {
    const untilLocal = localParts(options.until, timeZone)
    options.until = new Date(localAsUtcMs(untilLocal))
  }
  options.dtstart = wallStart
  let rule: RRuleInstance
  try {
    rule = new RRule(options)
  } catch {
    return null
  }
  const nowLocal = localParts(from, timeZone)
  const wallNow = new Date(
    Date.UTC(
      nowLocal.year,
      nowLocal.month - 1,
      nowLocal.day,
      nowLocal.hour,
      nowLocal.minute,
      nowLocal.second,
      from.getUTCMilliseconds(),
    ),
  )
  let candidate = rule.after(wallNow, false)
  for (let guard = 0; candidate && guard < 24; guard += 1) {
    const actual = zonedTimeToUtc(
      candidate.getUTCFullYear(),
      candidate.getUTCMonth() + 1,
      candidate.getUTCDate(),
      candidate.getUTCHours(),
      candidate.getUTCMinutes(),
      candidate.getUTCSeconds(),
      timeZone,
    )
    if (actual.getTime() > from.getTime()) return actual.toISOString()
    candidate = rule.after(candidate, false)
  }
  return null
}
