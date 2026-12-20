import type { CaseEvent, CollaborationCase, ConversationEntry } from '../../types'

export type RelayPhase =
  | 'requested' | 'merged' | 'sent' | 'answered' | 'resolved' | 'reused' | 'escalated' | 'decided' | 'rejected'

export type RelayEnd = 'dot' | 'hollow' | 'check' | 'break' | 'document'

export interface RelayText {
  zh: string
  en: string
}

export interface RelayQuote {
  messageId?: string
  projectCode: string
  body: string
  createdAt?: string
  role: 'question' | 'answer' | 'resolution' | 'decision'
}

export interface RelayAttempt {
  runId: string
  attempt?: number
  projectCode: string
}

export interface RelayEventView extends CaseEvent {
  label: RelayText
  projectCode?: string
  direction: 'request' | 'reply' | 'system'
}

export interface RelayReuse {
  kind: 'contract' | 'fact' | 'answer' | 'reference'
  ref?: string
  version?: string
  label: RelayText
}

export interface RelayEvidence {
  resolution: string
  evidenceRefs: string[]
  consumerStepId?: string
  checkId?: string
  contractRevision?: string
  attempts: RelayAttempt[]
}

export interface RelayView {
  id: string
  caseId: string
  from: string
  to: string
  requester: string
  target: string
  title: string
  purpose: string
  reason: string
  expectedResult: string
  phase: RelayPhase
  state: CollaborationCase['state']
  blocking: boolean
  status: RelayText
  pendingFor?: string
  sent: boolean
  answered: boolean
  reusedWithoutSending: boolean
  reuse?: RelayReuse
  end: RelayEnd
  events: RelayEventView[]
  quotes: RelayQuote[]
  evidence?: RelayEvidence
  relatedStepIds: string[]
  dependencyRefs: string[]
  priority: number
}

const eventLabels: Record<CaseEvent['kind'], RelayText> = {
  requested: { zh: '提出请求', en: 'Requested' },
  sent: { zh: '已发送给目标项目', en: 'Sent to target' },
  merged: { zh: '合并到已有事项', en: 'Merged into existing case' },
  reused: { zh: '引用已有依据', en: 'Existing source reused' },
  answered: { zh: '目标项目已答复', en: 'Answered by target' },
  escalated: { zh: '已上报协调员', en: 'Escalated to coordinator' },
  decided: { zh: '决定已记录', en: 'Decision recorded' },
  rejected: { zh: '已拒绝请求', en: 'Request rejected' },
  resolved: { zh: '发起方确认落实', en: 'Confirmed resolved' },
}

const phaseLabels: Record<RelayPhase, RelayText> = {
  requested: { zh: '已提出，待确认接收方', en: 'Requested, recipient pending' },
  merged: { zh: '已合并到原事项', en: 'Merged into existing case' },
  sent: { zh: '已发送，待答复', en: 'Sent, awaiting reply' },
  answered: { zh: '已答复，待落实', en: 'Answered, awaiting resolution' },
  resolved: { zh: '已落实', en: 'Resolved' },
  reused: { zh: '引用已有依据', en: 'Existing source reused' },
  escalated: { zh: '已上报协调员', en: 'Escalated to coordinator' },
  decided: { zh: '已决定，待落实', en: 'Decided, awaiting resolution' },
  rejected: { zh: '已拒绝', en: 'Rejected' },
}

export function shortPhrase(value: string, max = 16): string {
  const clean = value.replace(/\s+/g, ' ').trim()
  if (!clean) return ''
  const first = clean.split(/[？?。.!！\n]/)[0]?.trim() || clean
  const chars = [...first]
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : first
}

function evidenceRefKind(refs: string[]): RelayReuse | undefined {
  const contract = refs.find(ref => ref.startsWith('interface:'))
  if (contract) {
    const version = contract.split(':').at(-1)?.replace(/^v/i, '') ?? ''
    return {
      kind: 'contract', ref: contract, ...(version ? { version } : {}),
      label: { zh: version ? `引用契约 v${version}` : '引用已有契约', en: version ? `Contract v${version}` : 'Contract referenced' },
    }
  }
  const memory = refs.find(ref => ref.startsWith('memory:'))
  if (memory) return { kind: 'fact', ref: memory, label: { zh: '引用已确认事实', en: 'Confirmed fact referenced' } }
  if (refs.length) return { kind: 'answer', ref: refs[0], label: { zh: '引用已有答复', en: 'Existing answer referenced' } }
  return undefined
}

export type RelayMessageRef = { id?: string; sourceId?: string; topic?: string }

function messageTopic(caseItem: CollaborationCase, messages: RelayMessageRef[] | undefined, questionMessageId?: string): string {
  if (!messages?.length) return ''
  const ids = new Set([questionMessageId, caseItem.questionMessageId, caseItem.answerMessageId].filter(Boolean))
  const message = messages.find(item => (item.sourceId ?? item.id) && ids.has(item.sourceId ?? item.id) && item.topic?.trim())
  return message?.topic?.trim() ?? ''
}

function eventProject(item: CollaborationCase, event: CaseEvent): { projectCode?: string; direction: RelayEventView['direction'] } {
  if (event.kind === 'answered') return { projectCode: item.targetProjectCode, direction: 'reply' }
  if (event.kind === 'sent' || event.kind === 'requested' || event.kind === 'merged') {
    return { projectCode: item.requesterProjectCode, direction: 'request' }
  }
  if (event.kind === 'resolved') return { projectCode: item.requesterProjectCode, direction: 'system' }
  if (event.kind === 'reused') return { projectCode: item.requesterProjectCode, direction: 'system' }
  return { direction: 'system' }
}

/**
 * Project one CollaborationCase into the single relay vocabulary used by the
 * main conversation, the live scene, delivery rows and replay records.
 */
export function buildRelay(item: CollaborationCase, messages?: RelayMessageRef[]): RelayView {
  const kinds = new Set(item.events.map(event => event.kind))
  const sent = kinds.has('sent')
  const resolved = kinds.has('resolved') || item.state === 'resolved'
  const rejected = kinds.has('rejected') || item.state === 'rejected'
  const decided = kinds.has('decided') || item.state === 'decided'
  const escalated = kinds.has('escalated') || item.state === 'escalated'
  const replied = kinds.has('answered') || (!!item.answerMessageId && sent)
  const reused = kinds.has('reused') || item.state === 'answered' && !sent && !kinds.has('answered')
  const merged = kinds.has('merged') && !sent
  const phase: RelayPhase = resolved ? 'resolved'
    : rejected ? 'rejected'
      : decided ? 'decided'
        : escalated ? 'escalated'
          : replied ? 'answered'
            : reused ? 'reused'
              : sent ? 'sent'
                : merged ? 'merged' : 'requested'
  const pendingFor = phase === 'sent' ? item.targetProjectCode
    : phase === 'answered' ? item.requesterProjectCode
      : phase === 'decided' ? item.targetProjectCode : undefined
  const reuseRefs = [
    ...item.evidenceRefs,
    ...item.events.filter(event => event.kind === 'reused' && event.messageId).map(event => event.messageId!),
    ...item.dependencyRefs.filter(ref => ref.startsWith('interface:')),
  ]
  const reuseKind = reused ? evidenceRefKind(reuseRefs) : undefined
  const sentWithoutSending = reused && !sent
  const reuse = reuseKind ?? (sentWithoutSending ? {
    kind: 'reference' as const,
    label: { zh: '引用已有依据', en: 'Existing source reused' },
  } : undefined)
  const title = messageTopic(item, messages, item.questionMessageId) ||
    shortPhrase(item.purpose || item.reason || item.expectedResult || item.id.slice(0, 12))
  const events: RelayEventView[] = item.events.map(event => ({
    ...event, label: eventLabels[event.kind], ...eventProject(item, event),
  }))
  const quotes: RelayQuote[] = []
  for (const event of item.events) {
    if (event.kind === 'requested' || event.kind === 'sent' || event.kind === 'merged') {
      if (!quotes.some(quote => quote.role === 'question' && quote.body === event.body)) {
        quotes.push({ ...(event.messageId ? { messageId: event.messageId } : {}), projectCode: item.requesterProjectCode,
          body: event.body, createdAt: event.createdAt, role: 'question' })
      }
    } else if (event.kind === 'answered' && event.body) {
      quotes.push({ ...(event.messageId ? { messageId: event.messageId } : {}), projectCode: item.targetProjectCode,
        body: event.body, createdAt: event.createdAt, role: 'answer' })
    } else if (event.kind === 'decided' && event.body) {
      quotes.push({ ...(event.decisionId ? { messageId: event.decisionId } : {}), projectCode: item.targetProjectCode,
        body: event.body, createdAt: event.createdAt, role: 'decision' })
    } else if (event.kind === 'resolved' && event.body) {
      quotes.push({ ...(event.messageId ? { messageId: event.messageId } : {}), projectCode: item.requesterProjectCode,
        body: event.body, createdAt: event.createdAt, role: 'resolution' })
    }
  }
  if (!quotes.some(quote => quote.role === 'question') && item.purpose) {
    quotes.unshift({ ...(item.questionMessageId ? { messageId: item.questionMessageId } : {}),
      projectCode: item.requesterProjectCode, body: item.purpose, role: 'question' })
  }
  const answeredEvent = item.events.find(event => event.kind === 'answered')?.body
  const answered = answeredEvent ?? ((sent || replied) ? (item.answer ?? '') : '')
  if (!quotes.some(quote => quote.role === 'answer') && answered) {
    quotes.push({ ...(item.answerMessageId ? { messageId: item.answerMessageId } : {}), projectCode: item.targetProjectCode,
      body: answered, role: 'answer' })
  }
  const resolvedEvent = item.events.findLast(event => event.kind === 'resolved')
  const decisionEvent = item.events.findLast(event => event.kind === 'decided')
  const resolution = item.resolution ?? resolvedEvent?.body ??
    (decided ? (item.decision ?? decisionEvent?.body ?? item.events.findLast(event => event.kind === 'decided')?.body ?? '') : '')
  const attempts: RelayAttempt[] = [...new Map(item.events
    .filter(event => event.runId)
    .map(event => ({ runId: event.runId!, ...(event.attempt ? { attempt: event.attempt } : {}),
      projectCode: eventProject(item, event).projectCode ?? item.requesterProjectCode }))
    .map(attempt => [`${attempt.projectCode}:${attempt.runId}:${attempt.attempt}`, attempt])).values()]
  const evidence: RelayEvidence | undefined = resolvedEvent || resolved
    ? {
        resolution: resolution || '已确认落实',
        evidenceRefs: item.evidenceRefs,
        ...(resolvedEvent?.consumerStepId ? { consumerStepId: resolvedEvent.consumerStepId } : {}),
        ...(resolvedEvent?.checkId ? { checkId: resolvedEvent.checkId } : {}),
        ...(resolvedEvent?.contractRevision ? { contractRevision: resolvedEvent.contractRevision } : {}),
        attempts,
      }
    : undefined
  const end: RelayEnd = resolved ? 'check'
    : rejected ? 'break'
      : reused ? 'document'
        : phase === 'answered' || phase === 'sent' || phase === 'decided' ? 'hollow' : 'dot'
  const baseStatus = phaseLabels[phase]
  const status: RelayText = sentWithoutSending
    ? { zh: `${baseStatus.zh} · 未向 ${item.targetProjectCode} 发问`, en: `${baseStatus.en} · not sent to ${item.targetProjectCode}` }
    : phase === 'answered' ? {
        zh: `${item.targetProjectCode} 已答复，待 ${item.requesterProjectCode} 落实`,
        en: `${item.targetProjectCode} answered; ${item.requesterProjectCode} to resolve`,
      }
      : phase === 'resolved' ? {
          zh: `${item.requesterProjectCode} 已确认落实`,
          en: `${item.requesterProjectCode} confirmed resolution`,
        }
        : phase === 'sent' ? { zh: `已发送，待 ${item.targetProjectCode} 答复`, en: `Sent; awaiting ${item.targetProjectCode}` }
          : baseStatus
  const unfinished = !['resolved', 'rejected', 'reused'].includes(phase)
  const priority = (unfinished ? (item.blocking ? 0 : 10) : 20) +
    (phase === 'answered' ? 1 : phase === 'sent' ? 0 : phase === 'decided' ? 2 : phase === 'escalated' ? 3 : 4) +
    (item.updatedAt ? -Date.parse(item.updatedAt) / 1e15 : 0)
  return {
    id: `relay:${item.id}`, caseId: item.id, from: item.requesterProjectCode, to: item.targetProjectCode,
    requester: item.requesterProjectCode, target: item.targetProjectCode, title, purpose: item.purpose,
    reason: item.reason, expectedResult: item.expectedResult, phase, state: item.state, blocking: item.blocking,
    status, ...(pendingFor ? { pendingFor } : {}), sent, answered: replied, reusedWithoutSending: sentWithoutSending,
    ...(reuse ? { reuse } : {}), end, events, quotes, ...(evidence ? { evidence } : {}),
    relatedStepIds: item.relatedStepIds, dependencyRefs: item.dependencyRefs, priority,
  }
}

export function buildRelays(cases: CollaborationCase[] | undefined, messages?: RelayMessageRef[]): RelayView[] {
  return (cases ?? []).map(item => buildRelay(item, messages)).toSorted((left, right) =>
    left.priority - right.priority || right.events.at(-1)!.seq - left.events.at(-1)!.seq)
}

/** Exact linkage only: ids from records, never author or text similarity. */
export function relayForEntry(entry: ConversationEntry, relays: RelayView[], cases?: CollaborationCase[]): RelayView | undefined {
  if (!relays.length) return undefined
  const sourceId = entry.sourceId
  if (!sourceId) return undefined
  const direct = relays.find(relay => relay.caseId === sourceId)
  if (direct) return direct
  return relays.find(relay => {
    const item = cases?.find(candidate => candidate.id === relay.caseId)
    if (item && (item.questionMessageId === sourceId || item.answerMessageId === sourceId || item.escalationMessageId === sourceId)) return true
    return relay.events.some(event => event.messageId === sourceId || event.decisionId === sourceId)
  })
}

export function relayEntryLabel(entry: ConversationEntry, zh: boolean): string {
  if (entry.state?.startsWith('case_')) return zh ? '协作事项事件' : 'Collaboration case event'
  if (entry.kind === 'goal') return zh ? '任务目标' : 'Goal'
  if (entry.kind === 'mission') return zh ? '任务阶段' : 'Mission phase'
  if (entry.kind === 'message') {
    if (entry.state === 'report') return zh ? '协调员汇报' : 'Coordinator report'
    if (entry.state === 'question') return zh ? '项目问题' : 'Project question'
    if (entry.state === 'answer') return zh ? '项目答复' : 'Project answer'
    if (entry.state === 'decision') return zh ? '项目决定' : 'Project decision'
    if (entry.state === 'escalation') return zh ? '升级记录' : 'Escalation'
    if (entry.state === 'ask') return zh ? '协调员答复' : 'Coordinator answer'
    if (entry.state === 'route') return zh ? '选仓记录' : 'Routing record'
    if (entry.state === 'authorize') return zh ? '计划授权' : 'Authorization'
    return zh ? '协作消息' : 'Collaboration message'
  }
  if (entry.kind === 'run') return zh ? '执行回合' : 'Execution turn'
  if (entry.kind === 'output') return zh ? '公开回复' : 'Public response'
  if (entry.kind === 'artifact') return zh ? '产物记录' : 'Artifact'
  if (entry.kind === 'step') return zh ? '计划步骤' : 'Plan step'
  if (entry.kind === 'delivery') return zh ? '交付决定' : 'Delivery decision'
  if (entry.kind === 'approval') return zh ? '风险审批' : 'Risk approval'
  if (entry.kind === 'finalization') return zh ? '结果归档' : 'Finalization'
  return zh ? '公开记录' : 'Public record'
}

export function sourceTagLabel(entry: ConversationEntry, relay: RelayView | undefined, zh: boolean): string {
  if (relay) return zh ? `${relay.from} → ${relay.to} · ${relay.title}` : `${relay.from} → ${relay.to} · ${relay.title}`
  return zh ? `${relayEntryLabel(entry, true)} #${entry.seq}` : `${relayEntryLabel(entry, false)} #${entry.seq}`
}

/* ------------------------------------------------------------------------ */
/* Main input @ mentions: only selected projects are addressable references. */
/* ------------------------------------------------------------------------ */

export function mentionQuery(draft: string, caret: number): { start: number; query: string } | undefined {
  const before = draft.slice(0, caret)
  const match = before.match(/(^|\s)@([A-Za-z0-9_-]*)$/)
  if (!match) return undefined
  return { start: caret - match[2]!.length - 1, query: match[2]! }
}

export function mentionSuggestions(selectedProjects: string[], query: string): string[] {
  const wanted = query.trim().toUpperCase()
  return [...new Set(selectedProjects.map(code => code.toUpperCase()))]
    .filter(code => !wanted || code.startsWith(wanted)).toSorted()
}

export function applyMention(draft: string, caret: number, code: string): { text: string; caret: number } {
  const found = mentionQuery(draft, caret)
  if (!found) return { text: draft, caret }
  const token = `@${code.toUpperCase()} `
  const text = `${draft.slice(0, found.start)}${token}${draft.slice(caret)}`
  return { text, caret: found.start + token.length }
}

export function referencedProjects(draft: string, selectedProjects: string[]): string[] {
  const selected = new Set(selectedProjects.map(code => code.toUpperCase()))
  const matches = draft.matchAll(/(^|\s)@([A-Za-z0-9_-]+)/g)
  return [...new Set([...matches].map(match => match[2]!.toUpperCase()).filter(code => selected.has(code)))]
}

export function removeProjectReference(draft: string, code: string): string {
  const escaped = code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return draft.replace(new RegExp(`(^|\\s)@${escaped}(?=\\s|$)`, 'gi'), '$1').replace(/\s{2,}/g, ' ')
}
