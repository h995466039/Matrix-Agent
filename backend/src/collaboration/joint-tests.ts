import fs from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import type { JointTestReport, JointTestStatus, Mission, MissionPlan, MissionStep, MissionVerification } from '../types.js'
import type { CollaborationContext } from './domain.js'
import { ApiError } from '../errors.js'
import { CoordinatorKernel } from '../coordinator-kernel.js'
import { runCommandCapture } from '../process.js'
import { nowIso, parseJson, sha256 } from '../util.js'
import { currentPlan, listSteps, listVerifications } from './steps-store.js'

const runnerResult = z.object({
  revision: z.string(),
  checks: z.array(z.object({ name: z.string().trim().min(1).max(150), passed: z.boolean(), detail: z.string().max(500).optional() })).min(1).max(100),
})

/** The operator selects a single trusted runner at server startup. No commands,
 * filenames or arguments are accepted from HTTP or from an agent's outbox. */
export class JointTests {
  private readonly active = new Set<string>()
  private readonly runner?: string
  private readonly runnerDigest?: string

  constructor(private readonly services: Pick<CollaborationContext, 'db' | 'missions' | 'env' | 'events'>) {
    const file = services.env.integrationRunner
    if (!file || !path.isAbsolute(file) || !/\.[cm]?js$/i.test(file)) return
    try {
      if (!fs.lstatSync(file).isFile()) return
      this.runner = fs.realpathSync.native(file)
      this.runnerDigest = sha256(fs.readFileSync(this.runner))
    } catch { /* Invalid setup is surfaced in the delivery view. */ }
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
    if (!env.integrationRunner) reason = 'unconfigured'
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
    if (this.active.size || !state.ready || revision !== state.revision || !this.runner || !this.runnerDigest) {
      throw new ApiError(409, 'INVALID_STATE_TRANSITION', '联调执行中、版本已变化或当前交付不可验证。请刷新。',
        'Joint test busy, not ready or no longer current. Refresh first.')
    }
    const { db, events, env } = this.services
    const runner = this.runner
    const startedAt = nowIso()
    const root = fs.realpathSync.native(env.tempDir)
    const scratch = fs.mkdtempSync(path.join(root, 'joint-'))
    const report: JointTestReport = { revision, projects: state.projects, startedAt, finishedAt: '',
      state: 'failed', summary: '未能准备联调所需的版本。', checks: [] }
    this.active.add(missionId)
    try {
      events.emit('joint.updated', { missionId, running: true }, { missionId })
      const safeEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
        /^(PATH|PATHEXT|SystemRoot|SystemDrive|WINDIR|ComSpec|LANG|LC_ALL)$/i.test(key)))
      const isolated = { ...safeEnv, HOME: scratch, USERPROFILE: scratch, TMPDIR: scratch, TMP: scratch, TEMP: scratch,
        GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_CEILING_DIRECTORIES: root }
      const projects = []
      for (const [index, project] of state.projects.entries()) {
        const source = db.prepare('SELECT path FROM projects WHERE code=?').get(project.code) as { path: string }
        if (!source || !path.isAbsolute(source.path)) throw new Error('Missing repo')
        const cwd = path.join(scratch, `repo-${index}`)
        fs.mkdirSync(cwd)
        for (const args of [['init', '-q'], ['-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always', 'fetch', '--no-tags', '--no-recurse-submodules', '--depth=1', '--', source.path, project.commit],
          ['checkout', '--quiet', '--detach', project.commit]]) {
          const result = await runCommandCapture('git', args, { env: isolated, cwd, timeoutMs: 30000, maxOutputBytes: 4096 })
          if (result.exitCode !== 0 || result.timedOut) throw new Error('Snapshot failed')
        }
        projects.push({ ...project, directory: cwd })
      }
      const manifest = path.join(scratch, 'manifest.json')
      fs.writeFileSync(manifest, JSON.stringify({ revision, missionId, projects }), { flag: 'wx', mode: 0o600 })
      if (sha256(fs.readFileSync(runner)) !== this.runnerDigest) {
        report.summary = '联调程序已更改，请重启服务后重新验证。'
      } else {
        const result = await runCommandCapture(process.execPath, [runner, manifest], {
          cwd: scratch, env: isolated, timeoutMs: 120000, maxOutputBytes: 128 * 1024,
        })
        const data = runnerResult.safeParse(parseJson<unknown>(result.stdout, null))
        if (result.timedOut) report.summary = '联调超过 120 秒。'
        else if (!data.success || data.data.revision !== revision || result.truncated) report.summary = '联调没有返回有效的本轮检查结果。'
        else {
          report.checks = data.data.checks
          const failed = report.checks.filter(c => !c.passed).length
          if (result.exitCode === 0 && !failed) {
            report.state = 'passed'
            report.summary = `${report.checks.length} 项联合检查通过。`
          } else report.summary = failed ? `${failed} 项联合检查失败。` : '联调程序异常退出。'
        }
      }
    } catch { /* Persist the failure, not process output or paths. */ }
    finally {
      this.active.delete(missionId)
      if (path.dirname(scratch) === root && /^joint-[A-Za-z0-9]{6}$/.test(path.basename(scratch)) &&
          fs.existsSync(scratch) && fs.realpathSync.native(scratch) === scratch) {
        fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 4 })
      }
    }
    report.finishedAt = nowIso()
    new CoordinatorKernel(db, events).recordDecision({ missionId, subjectType: 'joint_test', subjectId: revision,
      category: 'verification', decision: report.state, source: 'rule', evidence: report, confidence: 1,
      reason: report.summary, state: 'resolved' })
    events.emit('joint.updated', { missionId, running: false }, { missionId })
    return this.status(missionId)
  }
}
