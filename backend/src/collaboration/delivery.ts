import type { RelayDatabase } from '../db.js'
import type { Proposal } from '../assignment-types.js'
import type { ManagedAcceptance } from '../delivery/types.js'
import type {
  DeliveryEvidence, DeliveryStepEvidence, JointTestStatus, MissionDelivery, MissionInterface,
  MissionPlan, MissionStep, MissionVerification,
} from '../types.js'
import { parseJson, sha256 } from '../util.js'
import { buildAcceptanceRequirements } from '../delivery/requirements.js'

type DeliveryInputs = Pick<DeliveryEvidence, 'planId' | 'planVersion' | 'assignment' | 'steps' | 'contracts' | 'verifications'> & {
  managedAcceptance?: ManagedAcceptance
}

export function deliveryInputs(db: RelayDatabase, plan: MissionPlan, steps: MissionStep[],
  interfaces: MissionInterface[], verifications: MissionVerification[], proposal?: Proposal): DeliveryInputs {
  const assignment = proposal?.startedAt && proposal.confirmation?.state === 'bound' && proposal.planId === plan.id
    ? { proposalId: proposal.proposalId, proposalRevision: proposal.revision, confirmationId: proposal.confirmation.confirmationId,
        assignmentDigest: proposal.confirmation.assignmentDigest } : undefined
  const packageIds = new Map<string, string>()
  if (assignment && proposal) {
    for (const item of proposal.workPackages) {
      for (const stepId of item.stepIds) packageIds.set(stepId, item.packageId)
    }
  }
  const runs = db.prepare(`SELECT step.id, run.attempt, run.checkpoint_commit AS checkpoint,
      json_extract(run.evidence_json, '$.commit.sha') AS sha,
      json_extract(run.evidence_json, '$.testsPassed') AS passed, json_extract(run.evidence_json, '$.testsFailed') AS failed,
      json_extract(run.evidence_json, '$.testsSkipped') AS skipped, json_extract(run.evidence_json, '$.filesTouched') AS files,
      json_extract(run.evidence_json, '$.insertions') AS additions, json_extract(run.evidence_json, '$.deletions') AS deletions
    FROM mission_steps step JOIN runs run ON run.id = step.run_id AND run.mission_id = step.mission_id AND run.project_id = step.project_id
    WHERE step.mission_id = ? AND step.plan_id = ? AND step.acceptance_state = 'accepted'`).all(plan.missionId, plan.id) as Array<{
      id: string; attempt: number; checkpoint: string | null; sha: string | null; passed: number | null; failed: number | null
      skipped: number | null; files: number | null; additions: number | null; deletions: number | null
    }>
  const artifacts = db.prepare(`SELECT step.id AS stepId, artifact.id, artifact.kind, artifact.name, artifact.checksum_sha256 AS checksum
    FROM mission_steps step JOIN runs run ON run.id = step.run_id AND run.mission_id = step.mission_id AND run.project_id = step.project_id
    JOIN artifacts artifact ON artifact.run_id = run.id AND artifact.attempt = run.attempt
    WHERE step.mission_id = ? AND step.plan_id = ? AND step.acceptance_state = 'accepted' ORDER BY artifact.id`).all(plan.missionId, plan.id) as
      Array<DeliveryStepEvidence['artifacts'][number] & { stepId: string }>
  const byStep = new Map(runs.map(run => [run.id, run]))
  const files = new Map<string, DeliveryStepEvidence['artifacts']>()
  for (const { stepId, ...artifact } of artifacts) {
    const list = files.get(stepId) ?? []
    list.push(artifact)
    files.set(stepId, list)
  }
  const byId = (left: { id: string }, right: { id: string }) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0
  const managed = db.prepare(`SELECT mission.brief FROM coordinator_sessions session JOIN missions mission ON mission.id = session.mission_id
    WHERE session.mission_id = ?`).get(plan.missionId)
  const managedAcceptance = managed && {
    goal: String(managed.brief), planSummary: plan.summary,
    requirements: buildAcceptanceRequirements(db, plan.missionId, steps, proposal, String(managed.brief)),
    matrix: steps.map(({ id, title, projectCode, description, acceptance, acceptanceChecks, acceptanceState, runId }) => ({
      id, title, projectCode, description, acceptance, checks: acceptanceChecks, acceptanceState, runId,
    })).sort(byId),
  }
  return {
    planId: plan.id,
    planVersion: plan.version,
    assignment,
    ...(managedAcceptance ? { managedAcceptance } : {}),
    steps: steps.map(step => {
      const run = byStep.get(step.id)
      return {
        id: step.id, packageId: packageIds.get(step.id), projectCode: step.projectCode, title: step.title, acceptanceState: step.acceptanceState,
        acceptedBy: step.acceptedBy, acceptedAt: step.acceptedAt, acceptanceNote: step.acceptanceNote,
        runId: step.runId, attempt: run?.attempt, commit: run?.sha || run?.checkpoint || undefined,
        checkpoint: run?.checkpoint || undefined,
        tests: run && run.passed !== null && run.failed !== null
          ? { passed: run.passed, failed: run.failed, skipped: run.skipped ?? 0 } : undefined,
        diff: run && run.files !== null && run.additions !== null && run.deletions !== null
          ? { files: run.files, additions: run.additions, deletions: run.deletions } : undefined,
        artifacts: files.get(step.id) ?? [],
      }
    }).sort(byId),
    contracts: interfaces.map(({ id, version, contractChecksum, state }) => ({ id, version, contractChecksum, state })).sort(byId),
    verifications: verifications.map(({ id, scope, subject, state, checks, summary }) => ({
      id, scope, subject, state, checksum: sha256(JSON.stringify([checks, summary])),
    })).sort(byId),
  }
}

export function verificationDigest(input: DeliveryInputs): string {
  const steps = input.steps.map(step => ({ ...step, artifacts: step.artifacts.filter(item => item.kind !== 'capsule') }))
  return sha256(JSON.stringify({ ...input, steps }))
}

export function deliveryEvidence(db: RelayDatabase, missionId: string, input: DeliveryInputs,
  status: JointTestStatus, required: boolean, blueprint: boolean): DeliveryEvidence {
  const proof = db.prepare(`SELECT json_extract(evidence_json, '$.verificationDigest') AS digest FROM mission_decisions
    WHERE mission_id = ? AND subject_type = 'plan' AND subject_id = ? AND category = 'verification'
    AND decision = 'passed' ORDER BY rowid DESC LIMIT 1`).get(missionId, input.planId)
  const verification: DeliveryEvidence['verification'] = blueprint && (!input.assignment || !proof?.digest) ? 'stale'
    : !proof?.digest ? 'legacy'
    : verificationDigest(input) === proof.digest ? 'current' : 'stale'
  const joint: DeliveryEvidence['joint'] = {
    required: required && new Set(input.steps.filter(step => step.acceptanceState === 'accepted').map(step => step.projectCode)).size > 1,
    revision: status.revision,
    reportId: status.reportId,
    reportRevision: status.report?.revision,
    reportChecksum: status.report ? sha256(JSON.stringify(status.report)) : undefined,
    state: status.running ? 'running' : status.stale ? 'stale' : status.report?.state ?? status.reason ?? 'not_run',
  }
  const binding = { ...input, verification, joint }
  return { ...binding, revision: sha256(JSON.stringify(binding)).slice(0, 24) }
}

export function signedEvidence(db: RelayDatabase, missionId: string, planId: string): DeliveryEvidence | undefined {
  const record = db.prepare(`SELECT evidence_json FROM mission_decisions WHERE mission_id = ? AND subject_type = 'delivery'
    AND subject_id = ? AND source = 'human' AND decision = 'accepted' ORDER BY rowid DESC LIMIT 1`).get(missionId, planId)
  return record ? parseJson<{ deliveryEvidence?: DeliveryEvidence }>(String(record.evidence_json), {}).deliveryEvidence : undefined
}

/**
 * Project the same decision for lists, bootstrap and the cockpit, in one query
 * per hydration batch. A new successful verification supersedes any older
 * delivery decision, including one made against the same plan. Use insertion
 * order, not timestamps (two decisions can share the same millisecond).
 */
export function loadDeliveries(db: RelayDatabase, ids: string[]): Map<string, MissionDelivery> {
  const rows = db.prepare(
    `SELECT m.id, m.phase, d.decision, d.reason, d.created_at, d.evidence_json
     FROM missions m
     JOIN mission_plans p ON p.id = (SELECT id FROM mission_plans WHERE mission_id = m.id ORDER BY version DESC LIMIT 1)
     LEFT JOIN mission_decisions d ON d.rowid = (
       SELECT MAX(rowid) FROM mission_decisions WHERE mission_id = m.id AND subject_id = p.id AND (
         (subject_type = 'delivery' AND source = 'human') OR
         (subject_type = 'plan' AND category = 'verification' AND decision = 'passed')
       )
     )
     WHERE m.id IN (${ids.map(() => '?').join(',')}) AND m.intent = 'build' AND p.state = 'aligned'
     AND (
       (m.phase IN ('implementing','verifying','reworking') AND m.status != 'canceled' AND d.decision = 'rework')
       OR (m.phase = 'completed' AND m.status = 'completed'
         AND EXISTS (SELECT 1 FROM mission_steps WHERE plan_id = p.id AND state = 'done')
         AND NOT EXISTS (SELECT 1 FROM mission_steps WHERE plan_id = p.id AND NOT (
           (state = 'done' AND acceptance_state = 'accepted') OR (state = 'canceled' AND acceptance_state = 'waived')
         ))
         AND (SELECT MIN(state = 'passed') FROM mission_verifications WHERE mission_id = m.id AND plan_id = p.id) = 1
       )
     )`,
  ).all(...ids) as Array<{
    id: string; phase: string; decision: string | null; reason: string; created_at: string; evidence_json: string
  }>
  const result = new Map<string, MissionDelivery>()
  for (const row of rows) {
    if (row.phase !== 'completed') {
      const { stepId } = parseJson<{ stepId?: string }>(row.evidence_json, {})
      result.set(row.id, { state: 'reworking', decidedAt: row.created_at, stepId, reason: row.reason })
    } else if (row.decision === 'accepted') {
      result.set(row.id, { state: 'accepted', decidedAt: row.created_at })
    } else if (row.decision !== 'rework') {
      result.set(row.id, { state: 'pending' })
    }
  }
  return result
}
