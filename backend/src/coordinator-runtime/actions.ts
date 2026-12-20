import { z } from 'zod'
import { sha256 } from '../util.js'

/**
 * PM/2 target-action envelope (§2.4.1). PM/1 remains the authoritative wire
 * protocol for dispatch; this parser exists so a new model response can be
 * compared with the deterministic scheduler before any action is executed.
 */
export const COORDINATOR_ACTION_KINDS = [
  'request_plan_change', 'request_user_decision', 'advance_steps', 'request_verification',
  'resolve_case', 'retry_turn', 'escalate',
] as const
export type CoordinatorActionKind = (typeof COORDINATOR_ACTION_KINDS)[number]

export interface ProposedAction {
  commandId: string
  proposalId: string
  kind: CoordinatorActionKind
  subjectId: string
  expectedRevision: string
  reason: string
  evidenceRefs: number[]
  expectedOutcome: string
  state: 'proposed'
}

export interface CoordinatorTurnResult {
  version: 'PM/2'
  missionId: string
  inputSeq: number
  goalRevision: string
  planRevision?: string
  summary: string
  findings: Array<{ statement: string; evidenceRefs: number[] }>
  actions: ProposedAction[]
  questions: Array<{ question: string; options: string[] }>
  evidenceRefs: number[]
  report?: { text: string; gaps: string[] }
}

const actionSchema = z.object({
  proposalId: z.string().trim().min(1).max(100),
  kind: z.enum(COORDINATOR_ACTION_KINDS),
  subjectId: z.string().trim().min(1).max(160),
  expectedRevision: z.string().trim().min(1).max(128),
  reason: z.string().trim().min(1).max(600),
  evidenceRefs: z.array(z.number().int().positive()).min(1).max(12),
  expectedOutcome: z.string().trim().min(1).max(400),
}).strict()

const envelopeSchema = z.object({
  version: z.literal('PM/2'),
  missionId: z.string().trim().min(1).max(100),
  inputSeq: z.number().int().nonnegative(),
  goalRevision: z.string().trim().min(16).max(128),
  planRevision: z.string().trim().min(1).max(128).optional(),
  summary: z.string().trim().min(1).max(8000),
  findings: z.array(z.object({ statement: z.string().trim().min(1).max(600),
    evidenceRefs: z.array(z.number().int().positive()).min(1).max(12) }).strict()).max(24).default([]),
  actions: z.array(actionSchema).max(12).default([]),
  questions: z.array(z.object({ question: z.string().trim().min(1).max(600),
    options: z.array(z.string().trim().min(1).max(200)).min(2).max(6) }).strict()).max(8).default([]),
  evidenceRefs: z.array(z.number().int().positive()).min(1).max(12),
  report: z.object({ text: z.string().trim().min(1).max(8000), gaps: z.array(z.string().trim().max(400)).max(16) }).strict().optional(),
}).strict()

export interface CoordinatorTurnExpectation {
  missionId: string
  inputSeq: number
  goalRevision: string
  planRevision?: string
  facts: number[]
  allowedKinds?: readonly CoordinatorActionKind[]
}

function structuredOutput(text: string) {
  const raw = text.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1')
  return JSON.parse(raw) as unknown
}

export function parseCoordinatorTurnResult(text: string, expected: CoordinatorTurnExpectation): CoordinatorTurnResult {
  const parsed = envelopeSchema.safeParse(structuredOutput(text))
  if (!parsed.success) throw new Error('协调员目标行动协议格式无效。')
  const data = parsed.data
  if (data.missionId !== expected.missionId || data.inputSeq !== expected.inputSeq ||
      data.goalRevision !== expected.goalRevision || data.planRevision !== expected.planRevision) {
    throw new Error('目标行动提议的水位、目标或计划版本已过期。')
  }
  const facts = new Set(expected.facts)
  const allowed = new Set(expected.allowedKinds ?? COORDINATOR_ACTION_KINDS)
  for (const seq of [...data.evidenceRefs, ...data.findings.flatMap(item => item.evidenceRefs),
    ...data.actions.flatMap(item => item.evidenceRefs)]) {
    if (!facts.has(seq)) throw new Error(`引用的记录 #${seq} 不在本次上下文快照内。`)
  }
  const ids = new Set<string>()
  for (const item of data.actions) {
    if (!allowed.has(item.kind)) throw new Error(`不允许的行动类型：${item.kind}`)
    if (ids.has(item.proposalId)) throw new Error('行动提议标识重复。')
    ids.add(item.proposalId)
  }
  return {
    ...data,
    findings: data.findings,
    actions: data.actions.map(item => ({
      ...item, commandId: `CMD-${sha256(JSON.stringify([data.missionId, data.inputSeq, item.proposalId, item.kind,
        item.subjectId, item.expectedRevision])).slice(0, 20)}`, state: 'proposed',
    })) as ProposedAction[],
    questions: data.questions,
  }
}

export type ActionAlignment = 'matches_scheduler' | 'differs_from_scheduler' | 'already_applied'

/** Compare an advisory proposal with what the deterministic scheduler already offers. */
export function alignProposal(action: ProposedAction, scheduler: Array<{ kind: CoordinatorActionKind; subjectId: string;
  expectedRevision: string; applied?: boolean }>): { action: ProposedAction; alignment: ActionAlignment } {
  const match = scheduler.find(item => item.kind === action.kind && item.subjectId === action.subjectId &&
    item.expectedRevision === action.expectedRevision)
  if (match?.applied) return { action, alignment: 'already_applied' }
  return { action, alignment: match ? 'matches_scheduler' : 'differs_from_scheduler' }
}

export type ActionState = ProposedAction['state'] | 'refused' | 'accepted' | 'dispatched' | 'observed' | 'failed' | 'unknown'

const transitions: Record<ActionState, readonly ActionState[]> = {
  proposed: ['refused', 'accepted'],
  accepted: ['dispatched'],
  dispatched: ['observed', 'failed', 'unknown'],
  refused: [],
  observed: [],
  failed: [],
  unknown: [],
}

export function nextActionState(current: ActionState, event: 'refuse' | 'accept' | 'dispatch' | 'observe' | 'fail' | 'lose'):
  ActionState {
  const eventState: Record<typeof event, ActionState> = {
    refuse: 'refused', accept: 'accepted', dispatch: 'dispatched', observe: 'observed', fail: 'failed', lose: 'unknown',
  }
  const next = eventState[event]
  if (!transitions[current].includes(next)) throw new Error(`无效的行动状态变化：${current} → ${next}`)
  return next
}
