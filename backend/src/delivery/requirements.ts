import type { Proposal } from '../assignment-types.js'
import type { RelayDatabase } from '../db.js'
import type { MissionStep } from '../types.js'
import { sha256 } from '../util.js'
import type { AcceptanceRequirement } from './types.js'

export function normalizeRequirement(value: string): string {
  return value.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, ' ').replace(/[。.;；,，]+$/u, '')
}

/** Read explicit acceptance criteria written in a managed task's brief, if any. */
export function briefAcceptanceCriteria(brief: string): string[] {
  const lines = brief.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  const criteria: string[] = []
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!
    const labelled = line.match(/^(?:验收条件|验收标准|验收要求|acceptance(?:\s+criteria)?)\s*[:：]\s*(.*)$/i)
    if (labelled) {
      const inline = labelled[1]!.trim()
      if (inline) {
        for (const part of inline.split(/[；;]+/)) if (part.trim()) criteria.push(part.trim())
      } else {
        for (let next = index + 1; next < lines.length; next += 1) {
          const bullet = lines[next]!.match(/^(?:[-*•]|\d+[.、)])\s*(.+)$/)
          if (!bullet) break
          criteria.push(bullet[1]!.trim())
          index = next
        }
      }
    }
  }
  return [...new Set(criteria.filter(Boolean))]
}

/**
 * The acceptance matrix starts from the original brief criteria, not from the
 * steps that happen to exist. A criterion that never became a step stays
 * visible as unverified so it cannot be signed off by counting green steps.
 */
export function buildAcceptanceRequirements(
  db: RelayDatabase, missionId: string, steps: MissionStep[], proposal?: Proposal, missionBrief?: string,
): AcceptanceRequirement[] {
  const fromBrief = (proposal?.brief.acceptance ?? []).map(item => item.trim()).filter(Boolean)
  const criteria = [...new Set(fromBrief.length ? fromBrief : briefAcceptanceCriteria(missionBrief ?? ''))]
  if (!criteria.length) return []
  const source: AcceptanceRequirement['source'] = fromBrief.length ? 'brief' : 'goal'
  const attempts = new Map((db.prepare(`SELECT id, attempt FROM runs WHERE mission_id = ?`)
    .all(missionId) as Array<{ id: string; attempt: number }>).map(row => [String(row.id), Number(row.attempt)]))
  const waiver = db.prepare(`SELECT id, reason FROM mission_decisions WHERE mission_id = ? AND subject_type = 'step'
    AND subject_id = ? AND decision = 'skipped_by_human' AND source = 'human' AND state = 'resolved'
    ORDER BY rowid DESC LIMIT 1`)
  return criteria.map((text, index) => {
    const key = normalizeRequirement(text)
    const matched = steps.filter(step => step.acceptance.some(item => normalizeRequirement(item) === key) ||
      step.acceptanceChecks.some(check => check.required && normalizeRequirement(check.label) === key))
    const packages = proposal?.workPackages.filter(item =>
      item.acceptance.some(acceptance => normalizeRequirement(acceptance) === key) ||
      item.stepIds.some(id => matched.some(step => step.id === id))) ?? []
    const stepIds = matched.map(step => step.id).sort()
    const checks = matched.flatMap(step => step.acceptanceChecks)
    const runs = matched.filter(step => step.runId).map(step => ({
      runId: String(step.runId), ...(attempts.has(String(step.runId)) ? { attempt: attempts.get(String(step.runId))! } : {}),
      projectCode: step.projectCode, stepId: step.id,
    }))
    let conclusion: AcceptanceRequirement['conclusion'] = 'unverified'
    let reason: string | undefined
    let waived: AcceptanceRequirement['waiver']
    if (!matched.length) {
      reason = '原始验收条件未拆分为工作包或步骤'
    } else {
      const failed = matched.some(step => step.acceptanceState === 'rework' || step.state === 'failed' ||
        step.acceptanceChecks.some(check => check.required && check.state === 'failed'))
      const waivers = matched.map(step => step.acceptanceState === 'waived' ? waiver.get(missionId, step.id) as
        { id: string; reason: string } | undefined : undefined)
      const allWaived = matched.every(step => step.acceptanceState === 'waived') && waivers.every(Boolean)
      const passed = matched.every(step => step.acceptanceState === 'accepted' &&
        step.acceptanceChecks.every(check => !check.required || check.state === 'passed'))
      if (failed) {
        conclusion = 'failed'
        reason = '相关步骤或必需检查未通过'
      } else if (allWaived) {
        conclusion = 'waived'
        const first = waivers.find(Boolean)!
        reason = '相关步骤已由用户明确豁免'
        waived = { decisionId: String(first.id), reason: String(first.reason) }
      } else if (passed) {
        conclusion = 'passed'
      } else {
        conclusion = 'unverified'
        reason = '相关步骤尚未验收或必需检查尚未通过'
      }
    }
    return {
      id: `REQ-${sha256(`${proposal?.brief.briefId}:${proposal?.brief.revision}:${index}:${text}`).slice(0, 16)}`,
      text, source, workPackageIds: packages.map(item => item.packageId).sort(),
      projectCodes: [...new Set(matched.map(step => step.projectCode))].sort(), stepIds, runs, checks,
      conclusion, ...(reason ? { reason } : {}), ...(waived ? { waiver: waived } : {}),
    }
  })
}
