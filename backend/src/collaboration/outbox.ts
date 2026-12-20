import fs from 'node:fs'
import path from 'node:path'
import type { RelayDatabase } from '../db.js'
import type { Run, OutboxDocument, MessageType, OutboxAnalysis, OutboxVerification } from '../types.js'
import type { DirectionAck } from './direction-types.js'
import { MAX_HANDOFF_BYTES, MAX_MESSAGE_BYTES, clampText, text } from './shared.js'

const MAX_OUTBOX_BYTES = 256 * 1024
const MAX_OUTBOX_MESSAGES = 20

export function turnSource(run: Run): string {
  return (run.attempt ?? 1) === 1 ? run.id : `${run.id}:attempt-${run.attempt}`
}

export function snapshotOutbox(
  db: RelayDatabase,
  run: Run,
  warn: (run: Run, text: string) => void,
): ReturnType<typeof readOutbox> {
  if (!run.threadId || run.turnKind === 'answer' || !['waiting', 'passed', 'completed'].includes(run.state)) return null
  const attempt = run.attempt ?? 1
  const row = db.prepare('SELECT outbox_json FROM runs WHERE id = ? AND attempt = ?').get(run.id, attempt)
  if (!row) return null
  if (typeof row.outbox_json === 'string') return JSON.parse(row.outbox_json) as ReturnType<typeof readOutbox>
  const outbox = readOutbox(run, warn)
  db.prepare('UPDATE runs SET outbox_json = ? WHERE id = ? AND attempt = ? AND outbox_json IS NULL')
    .run(JSON.stringify(outbox), run.id, attempt)
  return outbox
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function directionAcks(value: unknown): DirectionAck[] {
  const entries = Array.isArray(value) ? value.slice(0, 32) : [value]
  return entries.flatMap(item => {
    const ack = asRecord(item)
    if (!ack || typeof ack.id !== 'string' || !ack.id.trim() || ack.id.length > 128 ||
        Object.keys(ack).some(key => key !== 'id' && key !== 'note') ||
        (ack.note !== undefined && typeof ack.note !== 'string')) return []
    const note = text(ack.note).trim().slice(0, 800)
    return [{ id: ack.id.trim(), ...(note ? { note } : {}) }]
  })
}

/** Parse the worktree outbox contract; oversized or malformed files degrade to null. */
export function readOutbox(
  run: Run,
  warn: (run: Run, text: string) => void,
): (OutboxDocument & { directionAck?: DirectionAck[] }) | null {
    if (!run.worktree) return null
    try {
      const worktree = fs.realpathSync.native(run.worktree)
      const outboxPath = path.resolve(worktree, '.relay', 'outbox.json')
      if (!outboxPath.startsWith(`${worktree}${path.sep}`)) return null
      if (!fs.existsSync(outboxPath)) return null
      const stat = fs.statSync(outboxPath)
      if (stat.size > MAX_OUTBOX_BYTES) {
        warn(run, `outbox.json is ${stat.size} bytes; limit is ${MAX_OUTBOX_BYTES}.`)
        return null
      }
      const raw = fs.readFileSync(outboxPath, 'utf8')
      const parsed = JSON.parse(raw) as unknown
      const record = asRecord(parsed)
      if (!record) {
        warn(run, 'outbox.json is not a JSON object.')
        return null
      }
      const messages = Array.isArray(record.messages)
        ? record.messages.slice(0, MAX_OUTBOX_MESSAGES).map((item) => {
            const message = asRecord(item) ?? {}
            return {
              to: text(message.to, '*'),
              type: text(message.type, 'note') as MessageType,
              ...(typeof message.topic === 'string' ? { topic: message.topic } : {}),
              body: clampText(text(message.body), MAX_MESSAGE_BYTES),
              ...(typeof message.reason === 'string' ? { reason: message.reason.trim().slice(0, 500) } : {}),
              ...(typeof message.expectedResult === 'string' ? { expectedResult: message.expectedResult.trim().slice(0, 500) } : {}),
              ...(typeof message.blocking === 'boolean' ? { blocking: message.blocking } : {}),
              ...(message.requiresHuman === true ? { requiresHuman: true } : {}),
              ...(typeof message.parentId === 'string' ? { parentId: message.parentId } : {}),
            }
          })
        : []
      const handoff = asRecord(record.handoff)
      const analysis = asRecord(record.analysis)
      const directionAck = directionAcks(record.directionAck)
      const confirmations = Array.isArray(record.caseConfirm) ? record.caseConfirm : [record.caseConfirm]
      const caseConfirm = confirmations.slice(0, MAX_OUTBOX_MESSAGES).flatMap(entry => {
        const item = asRecord(entry)
        if (!item || typeof item.caseId !== 'string' || !item.caseId.trim() || typeof item.resolution !== 'string' || !item.resolution.trim()) return []
        const evidenceRefs = Array.isArray(item.evidenceRefs) ? item.evidenceRefs.slice(0, 16)
          .filter((reference): reference is string => typeof reference === 'string' && !!reference.trim() && reference.length <= 128) : []
        const optional = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim().slice(0, 128) : undefined
        const consumerStepId = optional(item.consumerStepId)
        const checkId = optional(item.checkId)
        const contractRevision = optional(item.contractRevision)
        return [{ caseId: item.caseId.trim().slice(0, 128), resolution: item.resolution.trim().slice(0, 800), evidenceRefs,
          ...(consumerStepId ? { consumerStepId } : {}), ...(checkId ? { checkId } : {}),
          ...(contractRevision ? { contractRevision } : {}) }]
      })
      return {
        ...(caseConfirm.length ? { caseConfirm } : {}),
        ...(directionAck.length ? { directionAck } : {}),
        ...(typeof record.schemaVersion === 'number' ? { schemaVersion: record.schemaVersion } : {}),
        ...(typeof record.status === 'string'
          ? { status: record.status as OutboxDocument['status'] }
          : {}),
        ...(typeof record.summary === 'string' ? { summary: record.summary } : {}),
        handoff: handoff
          ? {
              title: text(handoff.title, 'Handoff'),
              kind: text(handoff.kind, 'note'),
              summary: text(handoff.summary),
              content: clampText(text(handoff.content), MAX_HANDOFF_BYTES),
            }
          : null,
        analysis: analysis
          ? {
              involved: analysis.involved === true || analysis.involved === false
                ? analysis.involved
                : undefined,
              confidence: text(analysis.confidence),
              summary: text(analysis.summary),
              scope: Array.isArray(analysis.scope)
                ? analysis.scope.filter((item): item is string => typeof item === 'string')
                : [],
              steps: Array.isArray(analysis.steps)
                ? analysis.steps
                    .map((item) => {
                      const entry = asRecord(item)
                      if (!entry) return undefined
                      return {
                        title: text(entry.title),
                        description: text(entry.description),
                        dependsOn: Array.isArray(entry.dependsOn)
                          ? entry.dependsOn.filter(
                              (value): value is string => typeof value === 'string',
                            )
                          : [],
                        acceptance: Array.isArray(entry.acceptance)
                          ? entry.acceptance.filter(
                              (value): value is string => typeof value === 'string',
                            )
                          : [],
                        acceptanceChecks: Array.isArray(entry.acceptanceChecks)
                          ? entry.acceptanceChecks
                              .map((value) => {
                                const check = asRecord(value)
                                if (!check) return undefined
                                return {
                                  label: text(check.label),
                                  kind: text(check.kind) || 'manual',
                                  required: check.required !== false,
                                }
                              })
                              .filter(
                                (value): value is NonNullable<typeof value> =>
                                  Boolean(value),
                              )
                          : [],
                      }
                    })
                    .filter((item): item is NonNullable<typeof item> => Boolean(item))
                : [],
              interfaces: Array.isArray(analysis.interfaces)
                ? analysis.interfaces
                    .map(
                      (
                        item,
                      ): NonNullable<OutboxAnalysis['interfaces']>[number] | undefined => {
                      const entry = asRecord(item)
                      if (!entry) return undefined
                      const direction =
                        entry.direction === 'provides' ||
                        entry.direction === 'consumes' ||
                        entry.direction === 'both'
                          ? entry.direction
                          : 'both'
                      return {
                        project: text(entry.project),
                        topic: text(entry.topic),
                        expectation: text(entry.expectation),
                        direction,
                        contract: clampText(text(entry.contract), MAX_HANDOFF_BYTES),
                        version:
                          typeof entry.version === 'number' && entry.version > 0
                            ? Math.floor(entry.version)
                            : 1,
                      }
                    })
                    .filter(
                      (item): item is NonNullable<typeof item> => Boolean(item),
                    )
                : [],
              relations: Array.isArray(analysis.relations)
                ? analysis.relations
                    .map(
                      (
                        item,
                      ): NonNullable<OutboxAnalysis['relations']>[number] | undefined => {
                        const entry = asRecord(item)
                        if (!entry) return undefined
                        return {
                          project: text(entry.project),
                          type: text(entry.type),
                          topic: text(entry.topic),
                          detail: text(entry.detail),
                          ...(typeof entry.confidence === 'number'
                            ? { confidence: entry.confidence }
                            : {}),
                        }
                      },
                    )
                    .filter(
                      (item): item is NonNullable<typeof item> => Boolean(item),
                    )
                : [],
              questions: Array.isArray(analysis.questions)
                ? analysis.questions.filter(
                    (item): item is string => typeof item === 'string',
                  )
                : [],
              risks: Array.isArray(analysis.risks)
                ? analysis.risks.filter(
                    (item): item is string => typeof item === 'string',
                  )
                : [],
            }
          : null,
        verification: asRecord(record.verification)
          ? {
              passed:
                asRecord(record.verification)?.passed === true
                  ? true
                  : asRecord(record.verification)?.passed === false
                    ? false
                    : undefined,
              summary: text(asRecord(record.verification)?.summary),
              checks: Array.isArray(asRecord(record.verification)?.checks)
                ? ((asRecord(record.verification)!.checks as unknown[])
                    .map((item) => {
                      const entry = asRecord(item)
                      if (!entry) return undefined
                      const state =
                        entry.state === 'failed' ||
                        entry.state === 'passed' ||
                        entry.state === 'blocked'
                          ? entry.state
                          : 'pending'
                      return {
                        label: text(entry.label, 'check'),
                        state,
                        detail: text(entry.detail),
                      }
                    })
                    .filter(
                      (item): item is NonNullable<typeof item> => Boolean(item),
                    ) as NonNullable<OutboxVerification['checks']>)
                : [],
            }
          : null,
        planAck: asRecord(record.planAck)
          ? {
              state:
                asRecord(record.planAck)?.state === 'changes_requested'
                  ? 'changes_requested'
                  : 'accepted',
              note: text(asRecord(record.planAck)?.note),
              ...(Array.isArray(asRecord(record.planAck)?.steps)
                ? {
                    steps: (asRecord(record.planAck)!.steps as unknown[])
                      .map((item) => {
                        const entry = asRecord(item)
                        if (!entry) return undefined
                        return {
                          title: text(entry.title),
                          description: text(entry.description),
                          dependsOn: Array.isArray(entry.dependsOn)
                            ? entry.dependsOn.filter(
                                (value): value is string => typeof value === 'string',
                              )
                            : [],
                          acceptance: Array.isArray(entry.acceptance)
                            ? entry.acceptance.filter(
                                (value): value is string => typeof value === 'string',
                              )
                            : [],
                          acceptanceChecks: Array.isArray(entry.acceptanceChecks)
                            ? entry.acceptanceChecks
                                .map((value) => {
                                  const check = asRecord(value)
                                  if (!check) return undefined
                                  return {
                                    label: text(check.label),
                                    kind: text(check.kind) || 'manual',
                                    required: check.required !== false,
                                  }
                                })
                                .filter(
                                  (value): value is NonNullable<typeof value> =>
                                    Boolean(value),
                                )
                            : [],
                        }
                      })
                      .filter(
                        (item): item is NonNullable<typeof item> => Boolean(item),
                      ),
                  }
                : {}),
            }
          : null,
        selfCheck: Array.isArray(record.selfCheck)
          ? record.selfCheck
              .map((item) => {
                const entry = asRecord(item)
                if (!entry) return undefined
                const state: 'passed' | 'failed' | 'pending' | undefined =
                  entry.state === 'failed'
                    ? 'failed'
                    : entry.state === 'passed'
                      ? 'passed'
                      : entry.state === 'pending'
                        ? 'pending'
                        : undefined
                return {
                  label: text(entry.label),
                  ...(state ? { state } : {}),
                  detail: text(entry.detail),
                }
              })
              .filter(
                (item): item is NonNullable<typeof item> => Boolean(item),
              )
          : null,
        messages,
      }
    } catch (error) {
      warn(
        run,
        `Unable to parse outbox.json: ${error instanceof Error ? error.message : String(error)}`,
      )
      return null
    }
  }
