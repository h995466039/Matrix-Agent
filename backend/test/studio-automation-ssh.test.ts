import assert from 'node:assert/strict'
import test from 'node:test'
import type { FastifyInstance } from 'fastify'
import { createTestApp, makeTempDir } from './helper.js'
import {
  StudioWorkflowService,
  type WorkflowSshRuntimePort,
} from '../src/studio/workflows.js'
import type { StudioSshRuntime } from '../src/studio/ssh-runtime.js'
import { makeId, nowIso } from '../src/util.js'

const AGENT = { kind: 'engine', id: 'eng-pi', version: 1 } as const

let keySeq = 0
function key(prefix: string): string {
  keySeq += 1
  return `${prefix}-${keySeq}-${Math.random().toString(36).slice(2, 8)}`
}

async function post(app: FastifyInstance, url: string, payload: unknown, idemKey = key('post')) {
  return app.inject({
    method: 'POST',
    url,
    headers: { 'idempotency-key': idemKey },
    payload: (payload ?? {}) as Record<string, unknown>,
  })
}

interface FakeTask {
  taskId: string
  state: string
  exitCode: number | null
  reason: string | null
  timedOut: boolean
  output: string
  truncated: boolean
  seq: number
  next: number
}

class FakeSshRuntime implements WorkflowSshRuntimePort {
  tasks = new Map<string, FakeTask>()
  createCalls: Array<{ projectId: string; input: Record<string, unknown> }> = []
  cancelled: string[] = []
  failNext: Error | null = null
  private seq = 0
  constructor(private readonly real: StudioSshRuntime) {}

  getRemoteProject(projectId: string) {
    return this.real.getRemoteProject(projectId)
  }

  getHost(hostId: string) {
    return this.real.getHost(hostId)
  }

  async createTask(projectId: string, input: Record<string, unknown>) {
    this.createCalls.push({ projectId, input: { ...input } })
    if (this.failNext) {
      const error = this.failNext
      this.failNext = null
      throw error
    }
    this.seq += 1
    const taskId = `TASK-FAKE-${this.seq}`
    const task: FakeTask = {
      taskId,
      state: 'running',
      exitCode: null,
      reason: null,
      timedOut: false,
      output: 'remote task started\n',
      truncated: false,
      seq: 20,
      next: 20,
    }
    this.tasks.set(taskId, task)
    return { ...task }
  }

  getTask(taskId: string) {
    const task = this.tasks.get(taskId)
    if (!task) throw new Error(`missing task ${taskId}`)
    return { ...task }
  }

  async cancelTask(taskId: string) {
    this.cancelled.push(taskId)
    const task = this.tasks.get(taskId)
    if (!task) throw new Error(`missing task ${taskId}`)
    if (task.state === 'running' || task.state === 'starting') {
      task.state = 'canceled'
      task.reason = 'cancelled by test'
    }
    return { ...task }
  }

  complete(taskId: string, exitCode = 0) {
    const task = this.tasks.get(taskId)
    if (!task) throw new Error(`missing task ${taskId}`)
    task.exitCode = exitCode
    task.state = exitCode === 0 ? 'completed' : 'failed'
    if (exitCode !== 0) task.reason = `exit code ${exitCode}`
    task.output += `done exit=${exitCode}\n`
  }
}

async function setup(context: {
  after: (fn: () => Promise<void> | void) => void
}) {
  const root = makeTempDir('relay-automation-ssh-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const realSsh = (app as unknown as { studioSshRuntime: StudioSshRuntime }).studioSshRuntime
  assert.ok(realSsh, 'SSH runtime should be attached to the app')
  const host = realSsh.createHost({
    name: 'ssh-sched-host',
    address: '127.0.0.1',
    port: 22,
    user: 'tester',
    auth: 'agent',
  })
  // Insert the remote project row directly: createRemoteProject validates the
  // directory over a real SSH connection, which this scheduling test does not need.
  const remoteProjectId = makeId('RMT')
  const createdAt = nowIso()
  services.db
    .prepare(
      `INSERT INTO studio_remote_projects(
        id, host_id, name, code, remote_path, default_branch, enabled, status_json,
        version, created_at, updated_at
      ) VALUES (?, ?, 'Remote Scheduler App', 'RMT_SCHED', '/srv/app', NULL, 1, '{}', 1, ?, ?)`,
    )
    .run(remoteProjectId, host.hostId, createdAt, createdAt)
  const project = realSsh.getRemoteProject(remoteProjectId)
  const fakeSsh = new FakeSshRuntime(realSsh)
  const service = new StudioWorkflowService({
    db: services.db,
    events: services.events,
    studio: services.studio,
    conversations: services.conversations,
    sshRuntime: fakeSsh,
  })
  return { root, app, services, service, realSsh, host, project, fakeSsh }
}

test('SSH automation validates remote scope and persists the SSH scheduling configuration', async (context) => {
  const { app, host, project, realSsh } = await setup(context)
  const missing = await post(app, '/api/v1/studio/automations', {
    name: 'Missing remote project',
    owner: { ...AGENT },
    instruction: 'echo hi',
    schedule: 'manual',
    at: '09:30',
    timeZone: 'UTC',
    ssh: { projectId: 'RMT-missing', engine: 'shell' },
  })
  assert.equal(missing.statusCode, 400, missing.body)
  assert.match(String(missing.json().error.details?.field), /ssh\.projectId/)

  const relative = await post(app, '/api/v1/studio/automations', {
    name: 'Relative remote path',
    owner: { ...AGENT },
    instruction: 'echo hi',
    schedule: 'manual',
    at: '09:30',
    timeZone: 'UTC',
    ssh: { projectId: project.projectId, engine: 'shell', remotePath: 'worktrees/a' },
  })
  assert.equal(relative.statusCode, 400, relative.body)

  const bothPaths = await post(app, '/api/v1/studio/automations', {
    name: 'Both paths',
    owner: { ...AGENT },
    instruction: 'echo hi',
    schedule: 'manual',
    at: '09:30',
    timeZone: 'UTC',
    ssh: {
      projectId: project.projectId,
      engine: 'shell',
      remotePath: '/srv/app/a',
      worktreeId: 'a',
    },
  })
  assert.equal(bothPaths.statusCode, 400, bothPaths.body)

  const created = await post(app, '/api/v1/studio/automations', {
    name: 'SSH scheduled shell',
    owner: { ...AGENT },
    instruction: 'echo remote',
    schedule: 'manual',
    at: '09:30',
    timeZone: 'UTC',
    ssh: {
      projectId: project.projectId,
      engine: 'shell',
      worktreeId: 'worktrees/feature',
      approval: true,
      maxConcurrent: 2,
    },
  })
  assert.equal(created.statusCode, 201, created.body)
  const item = created.json().data.item
  assert.equal(item.ssh.projectId, project.projectId)
  assert.equal(item.ssh.engine, 'shell')
  assert.equal(item.ssh.worktreeId, 'worktrees/feature')
  assert.equal(item.ssh.approval, true)
  assert.equal(item.ssh.maxConcurrent, 2)

  const updated = await app.inject({
    method: 'PATCH',
    url: `/api/v1/studio/automations/${item.id}`,
    headers: { 'idempotency-key': key('patch') },
    payload: {
      expectedVersion: item.version,
      ssh: {
        projectId: project.projectId,
        engine: 'opencode',
        remotePath: '/srv/app/sub',
        approval: false,
        maxConcurrent: 1,
      },
    },
  })
  assert.equal(updated.statusCode, 200, updated.body)
  const updatedItem = updated.json().data.item
  assert.equal(updatedItem.ssh.engine, 'opencode')
  assert.equal(updatedItem.ssh.remotePath, '/srv/app/sub')
  assert.equal(updatedItem.ssh.worktreeId, null)
  assert.equal(updatedItem.ssh.approval, false)

  // Disabled remote projects are rejected by scope validation.
  realSsh.updateRemoteProject(project.projectId, { expectedVersion: project.version, enabled: false })
  const disabled = await post(app, '/api/v1/studio/automations', {
    name: 'Disabled remote project',
    owner: { ...AGENT },
    instruction: 'echo hi',
    schedule: 'manual',
    at: '09:30',
    timeZone: 'UTC',
    ssh: { projectId: project.projectId, engine: 'shell' },
  })
  assert.equal(disabled.statusCode, 400, disabled.body)
  assert.ok(disabled.json().error.message.includes('停用') || disabled.json().error.message.includes('disabled'))
  assert.ok(host.hostId)
})

test('SSH automation runs use approval, budget queue, retry, logs and cancellation', async (context) => {
  const { service, project, fakeSsh, app, services } = await setup(context)
  const created = service.createAutomation({
    name: 'SSH scheduled follow-up',
    owner: { ...AGENT },
    spaceId: null,
    projectIds: [],
    instruction: 'echo scheduled',
    schedule: 'daily',
    at: '09:30',
    weekday: null,
    rrule: null,
    dtstart: null,
    timeZone: 'UTC',
    enabled: true,
    precheck: null,
    timeout: 60,
    reuse: false,
    retryMax: 1,
    retryBackoffSec: 1,
    sessionPermission: null,
    ssh: {
      projectId: project.projectId,
      engine: 'shell',
      worktreeId: null,
      remotePath: '/srv/app',
      approval: true,
      maxConcurrent: 1,
    },
  })
  const automationId = created.item.id
  // Schedule a due run inside the missed grace window.
  const dueAt = new Date(Date.now() - 5_000).toISOString()
  services.db
    .prepare('UPDATE studio_automations SET next_run_at = ? WHERE id = ?')
    .run(dueAt, automationId)

  const firstTick = await service.tick(new Date())
  const firstRun = firstTick.runs.find((run) => run.automationId === automationId)
  assert.ok(firstRun)
  assert.equal(firstRun!.state, 'awaiting_approval')
  assert.equal(firstRun!.approvalRequired, true)
  assert.equal(firstRun!.sshTaskId, null)
  assert.equal(firstRun!.sshTask, null)
  assert.equal(fakeSsh.createCalls.length, 0, 'unattended run must wait for approval before spawning SSH')

  // Rejecting an approval cancels the pending remote run without starting it.
  const rejectedRun = await service.approveAutomationRun(automationId, firstRun!.runId, {
    action: 'reject',
    reason: 'not today',
  })
  assert.equal(rejectedRun.run.state, 'canceled')
  assert.equal(rejectedRun.run.approvalDecidedAt !== null, true)
  assert.equal(rejectedRun.run.approvalReason, 'not today')
  assert.match(String(rejectedRun.run.error), /审批被拒绝/)
  assert.equal(fakeSsh.createCalls.length, 0)

  // Manual formal runs are operator-initiated and dispatch directly.
  const manual1 = await service.runAutomation(automationId, {
    expectedVersion: 1,
    dryRun: false,
    now: new Date().toISOString(),
  })
  assert.equal(manual1.state, 'running')
  assert.equal(manual1.sshTaskId, 'TASK-FAKE-1')
  assert.equal(manual1.sshTask?.state, 'running')
  assert.equal(fakeSsh.createCalls.length, 1)
  assert.equal(fakeSsh.createCalls[0]!.projectId, project.projectId)
  assert.equal(fakeSsh.createCalls[0]!.input.engine, 'shell')
  assert.equal(fakeSsh.createCalls[0]!.input.prompt, 'echo scheduled')
  assert.equal(fakeSsh.createCalls[0]!.input.remotePath, '/srv/app')
  assert.equal(fakeSsh.createCalls[0]!.input.startedBy, `automation:${automationId}`)
  assert.equal(fakeSsh.createCalls[0]!.input.timeoutMs, 60_000)

  // A second run queues behind the per-project concurrency budget.
  const manual2 = await service.runAutomation(automationId, {
    expectedVersion: 1,
    dryRun: false,
    now: new Date(Date.now() + 1_000).toISOString(),
  })
  assert.equal(manual2.state, 'queued')
  assert.equal(manual2.sshTaskId, null)
  assert.equal(fakeSsh.createCalls.length, 1)
  await service.advanceRuntime(new Date())
  const stillQueued = await service.getAutomationRun(automationId, manual2.runId)
  assert.equal(stillQueued.state, 'queued')
  assert.equal(fakeSsh.createCalls.length, 1)

  // Completing the first remote task frees the slot and surfaces its logs.
  const fake1 = fakeSsh.tasks.get('TASK-FAKE-1')!
  fake1.output += 'log line from remote task\n'
  fakeSsh.complete('TASK-FAKE-1', 0)
  await service.advanceRuntime(new Date())
  const completed1 = await service.getAutomationRun(automationId, manual1.runId)
  assert.equal(completed1.state, 'completed')
  assert.equal(completed1.sshTask?.state, 'completed')
  assert.match(String(completed1.sshTask?.output), /log line from remote task/)
  const dispatched2 = await service.getAutomationRun(automationId, manual2.runId)
  assert.equal(dispatched2.state, 'running')
  assert.equal(dispatched2.sshTaskId, 'TASK-FAKE-2')
  assert.equal(fakeSsh.createCalls.length, 2)

  // Failing the second task schedules the configured automatic retry.
  fakeSsh.complete('TASK-FAKE-2', 7)
  await service.advanceRuntime(new Date())
  const failed2 = await service.getAutomationRun(automationId, manual2.runId)
  assert.equal(failed2.state, 'failed')
  assert.match(String(failed2.error), /远程 SSH 任务失败/)
  const retryRow = services.db
    .prepare("SELECT * FROM studio_automation_runs WHERE automation_id = ? AND state = 'retry_scheduled'")
    .get(automationId) as any
  assert.ok(retryRow, 'expected a scheduled retry row')
  assert.equal(retryRow.retry_of_run_id, manual2.runId)
  const retryTick = await service.tick(new Date(Date.parse(retryRow.scheduled_at) + 500))
  const retried = retryTick.runs.find((run) => run.runId === retryRow.id)
  assert.ok(retried)
  assert.equal(retried!.trigger, 'retry')
  assert.equal(retried!.state, 'awaiting_approval')
  assert.equal(fakeSsh.createCalls.length, 2)

  const approvedRetry = await service.approveAutomationRun(automationId, retryRow.id, {
    action: 'approve',
  })
  assert.equal(approvedRetry.run.state, 'running')
  assert.equal(approvedRetry.run.approvalDecidedAt !== null, true)
  assert.equal(approvedRetry.run.sshTaskId, 'TASK-FAKE-3')
  assert.equal(fakeSsh.createCalls.length, 3)

  // Canceling a running SSH run stops the real remote task and records the reason.
  const cancelled = await service.cancelAutomationRun(automationId, retryRow.id, {
    reason: 'operator stop',
  })
  assert.equal(cancelled.run.state, 'canceled')
  assert.equal(cancelled.run.cancelRequestedAt !== null, true)
  assert.match(String(cancelled.run.error), /operator stop/)
  assert.deepEqual(fakeSsh.cancelled, ['TASK-FAKE-3'])
  assert.equal(fakeSsh.tasks.get('TASK-FAKE-3')?.state, 'canceled')
  await service.advanceRuntime(new Date())
  assert.equal((await service.getAutomationRun(automationId, retryRow.id)).state, 'canceled')

  // Canceling a queued/awaiting_approval run is also final and idempotent.
  services.db
    .prepare('UPDATE studio_automations SET next_run_at = ? WHERE id = ?')
    .run(new Date(Date.now() - 1_000).toISOString(), automationId)
  const pendingTick = await service.tick(new Date())
  const pendingRun = pendingTick.runs.find(
    (run) => run.automationId === automationId && run.state === 'awaiting_approval',
  )
  assert.ok(pendingRun)
  const cancelledPending = await service.cancelAutomationRun(automationId, pendingRun!.runId, {})
  assert.equal(cancelledPending.run.state, 'canceled')
  const again = await service.cancelAutomationRun(automationId, pendingRun!.runId, {})
  assert.equal(again.run.state, 'canceled')
  assert.equal(fakeSsh.createCalls.length, 3)

  // Dispatch failures are recorded honestly and never marked completed.
  const failing = service.createAutomation({
    name: 'SSH dispatch failure',
    owner: { ...AGENT },
    spaceId: null,
    projectIds: [],
    instruction: 'echo out-of-scope',
    schedule: 'manual',
    at: '09:30',
    weekday: null,
    rrule: null,
    dtstart: null,
    timeZone: 'UTC',
    enabled: true,
    precheck: null,
    timeout: 60,
    reuse: false,
    retryMax: 0,
    retryBackoffSec: 60,
    sessionPermission: null,
    ssh: {
      projectId: project.projectId,
      engine: 'shell',
      worktreeId: null,
      remotePath: '/srv/app/outside',
      approval: false,
      maxConcurrent: 1,
    },
  })
  fakeSsh.failNext = new Error('remote task path must stay inside the selected remote project root')
  const failedRun = await service.runAutomation(failing.item.id, {
    expectedVersion: 1,
    dryRun: false,
    now: new Date().toISOString(),
  })
  assert.equal(failedRun.state, 'failed')
  assert.match(String(failedRun.error), /启动远程 SSH 任务失败/)
  assert.match(String(failedRun.error), /stay inside/)

  // HTTP routes expose approval/cancel on real app automation service.
  const routeAutomation = await post(app, '/api/v1/studio/automations', {
    name: 'Route SSH automation',
    owner: { ...AGENT },
    instruction: 'echo route',
    schedule: 'manual',
    at: '09:30',
    timeZone: 'UTC',
    ssh: { projectId: project.projectId, engine: 'shell', approval: true, maxConcurrent: 1 },
  })
  assert.equal(routeAutomation.statusCode, 201, routeAutomation.body)
  const routeItem = routeAutomation.json().data.item
  const routeRunId = makeId('AR')
  const now = nowIso()
  services.db
    .prepare(
      `INSERT INTO studio_automation_runs(
        id, automation_id, definition_version, trigger, scheduled_at, state, precheck_result_json,
        conversation_id, turn_id, input_id, scheduler_kind, scheduler_generation_id, preview, reused,
        retry_attempt, retry_of_run_id, error, owner_json, project_ids_json, space_id, started_at,
        ended_at, approval_required, created_at, updated_at
      ) VALUES (?, ?, 1, 'scheduled', ?, 'awaiting_approval', NULL, NULL, NULL, NULL, 'ssh', NULL, 0, 0,
        0, NULL, NULL, ?, '[]', NULL, ?, NULL, 1, ?, ?)`,
    )
    .run(routeRunId, routeItem.id, now, JSON.stringify(AGENT), now, now, now)
  const rejected = await post(
    app,
    `/api/v1/studio/automations/${routeItem.id}/runs/${routeRunId}/approval`,
    { action: 'reject', reason: 'route reject' },
  )
  assert.equal(rejected.statusCode, 200, rejected.body)
  assert.equal(rejected.json().data.run.state, 'canceled')
  assert.equal(rejected.json().data.run.approvalReason, 'route reject')
  const cancelIdempotent = await post(
    app,
    `/api/v1/studio/automations/${routeItem.id}/runs/${routeRunId}/cancel`,
    {},
  )
  assert.equal(cancelIdempotent.statusCode, 200, cancelIdempotent.body)
  assert.equal(cancelIdempotent.json().data.run.state, 'canceled')
})

test('automation recovery settles mid-dispatch runs and tick skips runs beyond the missed grace window', async (context) => {
  const { root, app, service, services } = await setup(context)
  const created = service.createAutomation({
    name: 'Recovery automation',
    owner: { ...AGENT },
    spaceId: null,
    projectIds: [],
    instruction: 'echo recover',
    schedule: 'daily',
    at: '09:30',
    weekday: null,
    rrule: null,
    dtstart: null,
    timeZone: 'UTC',
    enabled: true,
    precheck: null,
    timeout: 60,
    reuse: false,
    retryMax: 1,
    retryBackoffSec: 30,
    sessionPermission: null,
    ssh: null,
  })
  const now = nowIso()
  const orphanId = makeId('AR')
  services.db
    .prepare(
      `INSERT INTO studio_automation_runs(
        id, automation_id, definition_version, trigger, scheduled_at, state, precheck_result_json,
        conversation_id, turn_id, input_id, scheduler_kind, scheduler_generation_id, preview, reused,
        retry_attempt, retry_of_run_id, error, owner_json, project_ids_json, space_id, started_at,
        ended_at, approval_required, created_at, updated_at
      ) VALUES (?, ?, 1, 'scheduled', ?, 'dispatching', NULL, NULL, NULL, NULL, NULL, NULL, 0, 0,
        0, NULL, NULL, ?, '[]', NULL, ?, NULL, 0, ?, ?)`,
    )
    .run(orphanId, created.item.id, now, JSON.stringify(AGENT), now, now, now)

  const recovery = await service.recoverOnStart(new Date())
  assert.equal(recovery.failedDispatches, 1)
  const orphan = await service.getAutomationRun(created.item.id, orphanId)
  assert.equal(orphan.state, 'failed')
  assert.match(String(orphan.error), /重启/)
  const retryRow = services.db
    .prepare("SELECT * FROM studio_automation_runs WHERE retry_of_run_id = ?")
    .get(orphanId) as { id: string; state: string } | undefined
  assert.equal(retryRow?.state, 'retry_scheduled')
  const runtime = service.runtimeStatus()
  assert.equal(runtime.recovery?.failedDispatches, 1)

  // A scheduled occurrence older than the 720 minute grace window is skipped,
  // recorded honestly, and next_run_at advances instead of catching up.
  const staleDue = new Date(Date.now() - (721 * 60_000 + 120_000)).toISOString()
  services.db
    .prepare('UPDATE studio_automations SET next_run_at = ? WHERE id = ?')
    .run(staleDue, created.item.id)
  const nowDate = new Date()
  const tick = await service.tick(nowDate)
  const missed = tick.runs.find((run) => run.automationId === created.item.id && run.scheduledAt === staleDue)
  assert.ok(missed, `expected skipped_missed run, got ${JSON.stringify(tick.runs.map((r) => [r.runId, r.state]))}`)
  assert.equal(missed!.state, 'skipped_missed')
  assert.match(String(missed!.error), /宽限期/)
  const automationAfter = service.getAutomation(created.item.id).item
  assert.ok(automationAfter.nextRunAt)
  assert.ok(Date.parse(automationAfter.nextRunAt!) > nowDate.getTime())

  // A scheduled retry row can be canceled directly before it becomes due.
  const retryCancelable = service.createAutomation({
    name: 'Retry cancel automation',
    owner: { ...AGENT },
    spaceId: null,
    projectIds: [],
    instruction: 'echo retry cancel',
    schedule: 'manual',
    at: '09:30',
    weekday: null,
    rrule: null,
    dtstart: null,
    timeZone: 'UTC',
    enabled: true,
    precheck: null,
    timeout: 60,
    reuse: false,
    retryMax: 0,
    retryBackoffSec: 60,
    sessionPermission: null,
    ssh: null,
  })
  const retryRunId = makeId('AR')
  services.db
    .prepare(
      `INSERT INTO studio_automation_runs(
        id, automation_id, definition_version, trigger, scheduled_at, state, precheck_result_json,
        conversation_id, turn_id, input_id, scheduler_kind, scheduler_generation_id, preview, reused,
        retry_attempt, retry_of_run_id, error, owner_json, project_ids_json, space_id, started_at,
        ended_at, approval_required, created_at, updated_at
      ) VALUES (?, ?, 1, 'retry', ?, 'retry_scheduled', NULL, NULL, NULL, NULL, NULL, NULL, 0, 0,
        0, NULL, NULL, ?, '[]', NULL, ?, NULL, 0, ?, ?)`,
    )
    .run(retryRunId, retryCancelable.item.id, now, JSON.stringify(AGENT), now, now, now)
  const cancelledRetry = await service.cancelAutomationRun(retryCancelable.item.id, retryRunId, {
    reason: '不再需要',
  })
  assert.equal(cancelledRetry.run.state, 'canceled')
  assert.match(String(cancelledRetry.run.error), /不再需要/)
  void root
  void app
})
