import type { CollaborationSnapshot, Locale, MissionMessage, MissionThread } from '../../types'
export interface MessageMediation { plain?: string; facts?: string[]; ask?: string; original?: string }

/** A restatement written by the collaboration core. Facts are verbatim
 * identifiers, so the peer still acts on exact values, not on phrasing. */
export function messageMediation(item: MissionMessage): MessageMediation | undefined {
  const value = messageContext(item).mediation
  if (!value || typeof value !== 'object') return undefined
  const mediation = value as MessageMediation
  return mediation.plain || mediation.facts?.length || mediation.original ? mediation : undefined
}

export interface MessageStyle { removedCode?: boolean; jargon?: string[]; truncated?: boolean }

/** The backend strips code and machine output, then reports what stayed
 * technical. It never rewrites meaning, so this badge is a reading aid. */
export function messageStyle(item: MissionMessage): MessageStyle | undefined {
  const style = messageContext(item).style
  if (!style || typeof style !== 'object') return undefined
  const value = style as MessageStyle
  return value.removedCode || value.truncated || value.jargon?.length ? value : undefined
}

import { messageTopic, plainMessageType } from './plainLanguage'

interface Context {
  origin?: 'proposal' | 'exchange' | 'exchange-error' | 'handoff' | 'live' | 'outbox' | 'direct' | 'hold' | 'resume'
  runId?: string
  referenceId?: string
  direction?: string
  style?: MessageStyle
  mediation?: MessageMediation
}

export function messageContext(item: MissionMessage): Context {
  return item.context && typeof item.context === 'object' ? item.context as Context : {}
}

export function headline(item: MissionMessage, locale: Locale) {
  const zh = locale === 'zh'
  const { origin, direction } = messageContext(item)
  if (origin === 'live') return zh ? '实时进展' : 'Live update'
  if (origin === 'proposal') {
    if (direction === 'provides') return zh ? '提出供给方案' : 'Proposed offer'
    if (direction === 'consumes') return zh ? '提出对接需求' : 'Requested integration'
    return zh ? '对接提案' : 'Proposal'
  }
  if (origin === 'exchange') return zh ? '发布资料' : 'Published files'
  if (origin === 'exchange-error') return zh ? '发布失败' : 'Publish failed'
  if (origin === 'hold') return zh ? '暂缓调度' : 'On hold'
  if (origin === 'resume') return zh ? '恢复调度' : 'Resumed'
  if (origin === 'direct') return zh ? '调整方向' : 'Direction'
  if (item.topic?.startsWith('plan-aligned:')) return zh ? '计划就绪' : 'Plan ready'
  if (item.topic === 'analysis-plan') return zh ? '分析汇总' : 'Analysis summary'
  if (/^(plan-ack:|analysis:)/.test(item.topic ?? '')) return messageTopic(item.topic, locale)
  return plainMessageType(item.type, locale)
}

/** Keep quoted content intact. The short view only removes formatting noise,
 * never invents a response or treats a file handoff as a conversation. */
export function shortBody(item: MissionMessage) {
  const plain = item.body.replace(/```[\s\S]*?```/g, '…').replace(/\s+/g, ' ').trim()
  if (plain.length <= 154) return plain
  const first = plain.slice(0, 154)
  const end = Math.max(first.lastIndexOf('。'), first.lastIndexOf('？'), first.lastIndexOf('. '))
  return `${first.slice(0, end > 45 ? end + 1 : first.length).trimEnd()}…`
}

export function route(item: MissionMessage, byId: Map<string, MissionThread>, locale: Locale) {
  const zh = locale === 'zh'
  const from = item.threadId ? byId.get(item.threadId)?.projectCode : undefined
  const to = item.toProjectCode || (item.toThreadId ? byId.get(item.toThreadId)?.projectCode : undefined)
  const author = item.authorType === 'human' ? (zh ? '你' : 'You') : from || (item.authorType === 'system' ? (zh ? '协调员' : 'Coordinator') : item.authorName)
  const replyToHuman = item.type === 'escalation' || item.requiresHuman || (item.authorType === 'agent' && !!item.parentId && !to)
  const target = replyToHuman ? (zh ? '你' : 'You') : to || (zh ? '全部仓库' : 'All repos')
  const peer = item.authorType === 'agent' && !!from && !!to && from !== to && !replyToHuman
  return { author, target, peer, from, to }
}

export function deliveryNote(item: MissionMessage, threads: MissionThread[], locale: Locale) {
  const zh = locale === 'zh'
  if (item.type === 'escalation' || item.requiresHuman) return item.state === 'pending' ? (zh ? '等你裁决' : 'Needs you') : (zh ? '已处理' : 'Resolved')
  if (item.type === 'question') return item.state === 'pending' ? (zh ? '待答复' : 'Open') : (zh ? '已答复' : 'Answered')
  const { origin } = messageContext(item)
  if (origin === 'hold' || origin === 'resume') return zh ? '已记录' : 'Recorded'
  if (item.authorType === 'agent' && item.parentId && !item.toThreadId) return zh ? '已回复' : 'Replied'
  if (item.authorType === 'system' && !origin && !item.toThreadId) return ''
  const recipients = threads.filter(t => t.id !== item.threadId && (!item.toThreadId || item.toThreadId === t.id))
  if (!recipients.length) return ''
  const delivered = recipients.filter(t => t.lastSeenSeq >= item.seq).length
  if (item.toThreadId) return delivered ? (zh ? '已带入回合' : 'Included in turn') : (zh ? '尚无回合回执' : 'No turn receipt')
  return zh ? `${delivered}/${recipients.length} 仓已带入回合` : `Included by ${delivered}/${recipients.length} repos`
}

export function publicMessages(snapshot: CollaborationSnapshot | null) {
  const byId = new Map<string, MissionMessage>()
  for (const item of [...snapshot?.pendingQuestions ?? [], ...snapshot?.escalations ?? [], ...snapshot?.messages ?? []]) byId.set(item.id, item)
  return [...byId.values()].toSorted((a, b) => b.seq - a.seq)
}
