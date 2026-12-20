import type { JointTestReport, JointTestStatus, Mission, MissionPlan, MissionStep, MissionVerification } from '../types.js'
import type { CollaborationContext } from './domain.js'
import { ApiError } from '../errors.js'
import { CoordinatorKernel } from '../coordinator-kernel.js'
import { nowIso, parseJson, sha256 } from '../util.js'
import { currentPlan, listSteps, listVerifications } from './steps-store.js'
import { resolveJointRunner, runJointSnapshot } from './joint-runner.js'

/** The operator selects a single trusted runner at server startup. No commands,
 * filenames or arguments are accepted from HTTP or from an agent's outbox. */
export class JointTests {
  private readonly active = new Set<string>()
  private readonly runner
  private readonly runnerDigest: string | null

  constructor(private readonly services: Pick<CollaborationContext, 'db' | 'missions' | 'env' | 'events'>) {
    this.runner = resolveJointRunner(services.env)
    this.runnerDigest = this.runner.digest
  }

  status(missionId: string): JointTestStatus {
    const { db, missions } = this.services
    const mission = missions.getMissionOnly(missionId)
    const plan = currentPlan(db, missionId)
    const steps = listSteps(db, missionId).filter(step => step.planId === plan?.id)
    const checks = listVerifications(db, missionId).filter(v => v.planId === plan?.id)
    return this.project(mission, plan, steps, checks)
  }

  project(mission: Mission, plan: MissionPlan | undefined, steps: MissionStep[], checks: MissionVerification[]): JointTestStatus {
    const { db, env } = this.services
    const missionId = mission.id
    const rows = db.prepare(`SELECT p.code,r.id AS runId,r.state, r.checkpoint_commit AS checkpoint,
        json_extract(r.evidence_json,'$.commit.sha') AS sha, r.attempt
      FROM mission_steps s JOIN runs r ON r.id=s.run_id AND r.mission_id=s.mission_id AND r.project_id=s.project_id
      JOIN projects p ON p.id=s.project_id
      WHERE s.mission_id=? AND s.plan_id=? AND s.state='done' AND s.acceptance_state='accepted'
      ORDER BY p.code,r.created_at DESC,r.rowid DESC`).all(missionId, plan?.id ?? '') as Array<{
        code: string; runId: string; checkpoint: string | null; sha: string; attempt: number; state: string
      }>
    const byCode = new Map<string, JointTestReport['projects'][number]>()
    for (const row of rows) {
      if (!byCode.has(row.code)) byCode.set(row.code, { code: row.code, runId: row.runId, commit: row.sha || row.checkpoint || '' })
    }
    const projects = [...byCode.values()]
    const revision = sha256(JSON.stringify({ missionId, plan: plan?.id, rows, runner: this.runnerDigest,
      steps: steps.map(s => [s.id, s.runId, s.acceptedAt, s.acceptanceState]), checks: checks.map(v => [v.id, v.state]).sort(),
    }))
    const latest = db.prepare(`SELECT id, evidence_json FROM mission_decisions WHERE mission_id=?
      AND subject_type='joint_test' AND source='rule' ORDER BY rowid DESC LIMIT 1`).get(missionId) as { id: string; evidence_json: string } | undefined
    const report = latest ? parseJson<JointTestReport | undefined>(latest.evidence_json, undefined) : undefined
    let reason: JointTestStatus['reason']
    if (!this.runner.configured) reason = 'unconfigured'
    else if (!this.runnerDigest) reason = 'invalid_runner'
    else if (mission.phase !== 'completed' || mission.deliveryState !== 'pending' || mission.activeRuns || mission.dispatchHold ||
        plan?.state !== 'aligned' || !checks.length || checks.some(c => c.state !== 'passed') ||
        rows.length !== steps.filter(step => step.acceptanceState !== 'waived').length ||
        rows.some(row => !['completed','passed'].includes(row.state))) reason = 'not_ready'
    else if (projects.length < 2) reason = 'single_repo'
    else if (projects.some(p => !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(p.commit))) reason = 'missing_commit'
    return { revision, ready: !reason, reason, running: this.active.has(missionId), projects,
      ...(report ? { report, reportId: latest?.id } : {}), stale: !!report && report.revision !== revision }
  }

  async start(missionId: string, revision: string): Promise<JointTestStatus> {
    const state = this.status(missionId)
    if (this.active.size || !state.ready || revision !== state.revision || !this.runner.valid || !this.runnerDigest) {
      throw new ApiError(409, 'INVALID_STATE_TRANSITION', '联调执行中、版本已变化或当前交付不可验证。请刷新。',
        'Joint test busy, not ready or no longer current. Refresh first.')
    }
    const { db, events, env } = this.services
    const startedAt = nowIso()
    this.active.add(missionId)
    let outcome: Awaited<ReturnType<typeof runJointSnapshot>>
    try {
      events.emit('joint.updated', { missionId, running: true }, { missionId })
      outcome = await runJointSnapshot({
        db,
        env,
        missionId,
        revision,
        projects: state.projects.map((project) => ({
          code: project.code,
          runId: project.runId,
          attemptId: '',
          commit: project.commit,
        })),
        runner: this.runner,
      })
    } catch {
      outcome = {
        state: 'failed' as const,
        summary: '联调执行失败。',
        checks: [],
        failureProjects: [],
        runnerDigest: this.runnerDigest ?? '',
        manifestDigest: '',
        resultDigest: '',
        startedAt,
        finishedAt: nowIso(),
      }
    }
    finally {
      this.active.delete(missionId)
    }
    const report: JointTestReport = {
      revision,
      projects: state.projects,
      startedAt: outcome.startedAt,
      finishedAt: outcome.finishedAt,
      state: outcome.state,
      summary: outcome.summary,
      checks: outcome.checks,
    }
    new CoordinatorKernel(db, events).recordDecision({ missionId, subjectType: 'joint_test', subjectId: revision,
      category: 'verification', decision: report.state, source: 'rule', evidence: report, confidence: 1,
      reason: report.summary, state: 'resolved' })
    events.emit('joint.updated', { missionId, running: false }, { missionId })
    return this.status(missionId)
  }
}
