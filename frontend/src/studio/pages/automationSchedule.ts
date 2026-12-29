import type { P1AutomationSchedule } from '../../features/studio/p1/p1Api'

const WEEKDAY_LABELS: Record<string, string> = {
  MO: '周一',
  TU: '周二',
  WE: '周三',
  TH: '周四',
  FR: '周五',
  SA: '周六',
  SU: '周日',
}

const SHORT_WEEKDAY_LABELS: Record<string, string> = {
  MO: '一',
  TU: '二',
  WE: '三',
  TH: '四',
  FR: '五',
  SA: '六',
  SU: '日',
}

const TIME_ZONE_LABELS: Record<string, string> = {
  'Asia/Shanghai': '上海时间',
  'Asia/Chongqing': '上海时间',
  'Asia/Hong_Kong': '香港时间',
  'Asia/Tokyo': '东京时间',
  'Asia/Singapore': '新加坡时间',
  'Europe/London': '伦敦时间',
  'Europe/Paris': '巴黎时间',
  'America/New_York': '纽约时间',
  'America/Los_Angeles': '洛杉矶时间',
  UTC: 'UTC',
  Etc: 'UTC',
  'Etc/UTC': 'UTC',
}

function parseRrule(rrule: string): Map<string, string> {
  const parts = new Map<string, string>()
  const body = rrule.trim().replace(/^RRULE\s*:/i, '')
  for (const token of body.split(';')) {
    const separator = token.indexOf('=')
    if (separator <= 0) continue
    const key = token.slice(0, separator).trim().toUpperCase()
    const value = token.slice(separator + 1).trim().toUpperCase()
    if (key && value && !parts.has(key)) parts.set(key, value)
  }
  return parts
}

function positiveInterval(value?: string): number {
  const parsed = Number.parseInt(value ?? '1', 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1
}

function formatClock(parts: Map<string, string>): string {
  const hours = (parts.get('BYHOUR') ?? '')
    .split(',')
    .map((value) => Number.parseInt(value, 10))
    .filter((value) => Number.isInteger(value) && value >= 0 && value <= 23)
  const minutes = (parts.get('BYMINUTE') ?? '')
    .split(',')
    .map((value) => Number.parseInt(value, 10))
    .filter((value) => Number.isInteger(value) && value >= 0 && value <= 59)
  if (hours.length === 1 && minutes.length <= 1) {
    return `${String(hours[0]).padStart(2, '0')}:${String(minutes[0] ?? 0).padStart(2, '0')}`
  }
  if (hours.length > 1 && minutes.length <= 1) {
    return `${hours.map((value) => String(value).padStart(2, '0')).join('、')}:${String(minutes[0] ?? 0).padStart(2, '0')}`
  }
  if (hours.length === 0 && minutes.length === 1) {
    return `每小时第 ${minutes[0]} 分`
  }
  if (hours.length === 1 && minutes.length > 1) {
    return `${String(hours[0]).padStart(2, '0')} 点的 ${minutes.join('、')} 分`
  }
  return ''
}

function formatByDay(value?: string): string {
  if (!value) return ''
  const days = value
    .split(',')
    .map((token) => token.replace(/^[+-]?\d+/, ''))
    .filter(Boolean)
  if (days.length === 0) return ''
  const [first, ...rest] = days
  return [
    WEEKDAY_LABELS[first] ?? first,
    ...rest.map((token) => SHORT_WEEKDAY_LABELS[token] ?? token),
  ].join('、')
}

export function automationTimeZoneLabel(timeZone?: string | null): string {
  const value = (timeZone ?? '').trim()
  if (!value) return ''
  return TIME_ZONE_LABELS[value] ?? value
}

/** Humanize the bounded RFC 5545 subset accepted by the backend scheduler. */
export function customRruleSummary(rrule?: string | null, timeZone?: string | null): string {
  const rule = (rrule ?? '').trim()
  if (!rule) return '自定义周期'
  const parts = parseRrule(rule)
  const frequency = parts.get('FREQ') ?? ''
  const interval = positiveInterval(parts.get('INTERVAL'))
  const clock = formatClock(parts)
  let label = '自定义周期'

  if (frequency === 'WEEKLY') {
    const days = formatByDay(parts.get('BYDAY'))
    if (days) {
      label = interval === 1 ? days : `每 ${interval} 周 ${days}`
    } else {
      label = interval === 1 ? '每周' : `每 ${interval} 周`
    }
  } else if (frequency === 'DAILY') {
    label = interval === 1 ? '每天' : `每 ${interval} 天`
  } else if (frequency === 'HOURLY') {
    label = interval === 1 ? '每小时' : `每 ${interval} 小时`
  } else if (frequency === 'MONTHLY') {
    const monthDays = (parts.get('BYMONTHDAY') ?? '')
      .split(',')
      .map((value) => Number.parseInt(value, 10))
      .filter(Number.isFinite)
    const prefix = interval === 1 ? '每月' : `每 ${interval} 个月`
    label = monthDays.length > 0 ? `${prefix} ${monthDays.join('、')} 日` : prefix
  } else if (frequency === 'YEARLY') {
    const month = Number.parseInt(parts.get('BYMONTH') ?? '', 10)
    const day = Number.parseInt(parts.get('BYMONTHDAY') ?? '', 10)
    const prefix = interval === 1 ? '每年' : `每 ${interval} 年`
    if (Number.isFinite(month) && Number.isFinite(day)) {
      label = `${prefix} ${month} 月 ${day} 日`
    } else if (Number.isFinite(month)) {
      label = `${prefix} ${month} 月`
    } else {
      label = prefix
    }
  }

  if (clock) {
    if (frequency === 'HOURLY' && clock.startsWith('每小时')) {
      label = `${label}${clock}`
    } else {
      label = `${label} ${clock}`
    }
  }
  const zone = automationTimeZoneLabel(timeZone)
  return zone ? `${label} · ${zone}` : label
}

export function automationScheduleSummary(
  schedule: P1AutomationSchedule | string,
  at: string,
  weekday?: number | null,
  rrule?: string | null,
  timeZone?: string | null,
): string {
  if (schedule === 'manual') return '仅手动'
  if (schedule === 'custom') return customRruleSummary(rrule, timeZone)
  if (schedule === 'hourly') {
    const minute = Number.parseInt(at.slice(3, 5), 10)
    return `每小时第 ${Number.isFinite(minute) ? minute : 0} 分`
  }
  const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
  if (schedule === 'weekly') return `每${weekdays[weekday ?? 1] ?? '周一'} ${at}`
  if (schedule === 'weekdays') return `工作日 ${at}`
  if (schedule === 'daily') return `每天 ${at}`
  return `${schedule} ${at}`
}
