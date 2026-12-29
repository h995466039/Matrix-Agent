import assert from 'node:assert/strict'
import test from 'node:test'
import type { FastifyInstance } from 'fastify'
import { createTempGitRepo, createTestApp, makeTempDir } from './helper.js'

let seq = 0
const key = (prefix: string) => `${prefix}-${++seq}-${Math.random().toString(36).slice(2, 8)}`

async function post(app: FastifyInstance, url: string, payload: unknown) {
  return app.inject({
    method: 'POST',
    url,
    headers: { 'idempotency-key': key('post') },
    payload: payload as Record<string, unknown>,
  })
}

async function patch(app: FastifyInstance, url: string, payload: unknown) {
  return app.inject({
    method: 'PATCH',
    url,
    headers: { 'idempotency-key': key('patch') },
    payload: payload as Record<string, unknown>,
  })
}

async function waitRunCompleted(app: FastifyInstance, automationId: string, runId: string) {
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    const response = await app.inject({
      method: 'GET',
      url: `/api/v1/studio/automations/${automationId}/runs/${runId}`,
    })
    assert.equal(response.statusCode, 200, response.body)
    const run = response.json().data
    if (run.state === 'completed') return run
    if (['failed', 'stopped', 'canceled', 'rejected'].includes(run.state)) {
      throw new Error(`automation run ended as ${run.state}: ${JSON.stringify(run)}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error('automation run did not complete in time')
}

test('automation scheduler can be enabled and disabled from the UI setting without env var', async (context) => {
  const previous = process.env.RELAY_STUDIO_RUNTIME_TICK_MS
  delete process.env.RELAY_STUDIO_RUNTIME_TICK_MS
  context.after(() => {
    if (previous === undefined) delete process.env.RELAY_STUDIO_RUNTIME_TICK_MS
    else process.env.RELAY_STUDIO_RUNTIME_TICK_MS = previous
  })
  const root = makeTempDir('relay-automation-runtime-toggle-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const repo = createTempGitRepo(root, 'orders')
  const projectResponse = await app.inject({
    method: 'POST',
    url: '/api/v1/projects',
    payload: { code: 'ORDERS', name: 'Orders', path: repo, allowedHarnesses: ['PI', 'DSH'] },
  })
  assert.equal(projectResponse.statusCode, 201, projectResponse.body)
  const project = projectResponse.json().data.project

  const initial = await app.inject({ method: 'GET', url: '/api/v1/studio/automations/runtime' })
  assert.equal(initial.statusCode, 200, initial.body)
  assert.equal(initial.json().data.runtime.scheduleEnabled, true)
  assert.equal(initial.json().data.runtime.activation, 'setting')
  assert.equal(initial.json().data.runtime.settingControllable, true)
  assert.equal(initial.json().data.runtime.settingEnabled, true)
  assert.equal(initial.json().data.runtime.schedulerRunning, true)

  const enable = await patch(app, '/api/v1/studio/automations/runtime', { scheduleEnabled: true })
  assert.equal(enable.statusCode, 200, enable.body)
  const enabledRuntime = enable.json().data.runtime
  assert.equal(enabledRuntime.scheduleEnabled, true)
  assert.equal(enabledRuntime.activation, 'setting')
  assert.equal(enabledRuntime.settingEnabled, true)
  assert.equal(enabledRuntime.schedulerRunning, true)
  assert.equal(enabledRuntime.scheduleIntervalMs, 5000)

  const created = await post(app, '/api/v1/studio/automations', {
    name: 'UI 开关定时巡检',
    owner: { kind: 'engine', id: 'eng-pi', version: 1 },
    projectIds: [project.id],
    instruction: '只读检查',
    schedule: 'daily',
    at: '09:30',
    timeZone: 'Asia/Shanghai',
    enabled: true,
  })
  assert.equal(created.statusCode, 201, created.body)
  const automation = created.json().data.item
  const dueAt = new Date(Date.now() - 60_000).toISOString()
  services.db
    .prepare('UPDATE studio_automations SET next_run_at = ? WHERE id = ?')
    .run(dueAt, automation.id)

  const deadline = Date.now() + 12_000
  let rows: Array<{ trigger: string }> = []
  while (Date.now() < deadline) {
    rows = services.db
      .prepare('SELECT trigger FROM studio_automation_runs WHERE automation_id = ?')
      .all(automation.id) as Array<{ trigger: string }>
    if (rows.length > 0) break
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  assert.ok(rows.length >= 1, 'UI-enabled scheduler should trigger the due automation')
  assert.equal(rows[0]!.trigger, 'scheduled')

  const disable = await patch(app, '/api/v1/studio/automations/runtime', { scheduleEnabled: false })
  assert.equal(disable.statusCode, 200, disable.body)
  assert.equal(disable.json().data.runtime.scheduleEnabled, false)
  assert.equal(disable.json().data.runtime.activation, 'disabled')
  assert.equal(disable.json().data.runtime.schedulerRunning, false)
  assert.equal(disable.json().data.runtime.settingEnabled, false)
})

test('automation sessionPermission is persisted and applied to created/reused conversations', async (context) => {
  const root = makeTempDir('relay-automation-permission-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const repo = createTempGitRepo(root, 'orders')
  const projectResponse = await app.inject({
    method: 'POST',
    url: '/api/v1/projects',
    payload: {
      code: 'ORDERS',
      name: 'Orders',
      path: repo,
      allowedHarnesses: ['PI', 'DSH'],
    },
  })
  assert.equal(projectResponse.statusCode, 201, projectResponse.body)
  const project = projectResponse.json().data.project

  const invalid = await post(app, '/api/v1/studio/automations', {
    name: '非法权限',
    owner: { kind: 'engine', id: 'eng-pi', version: 1 },
    projectIds: [project.id],
    instruction: '只读检查',
    schedule: 'daily',
    at: '09:30',
    timeZone: 'Asia/Shanghai',
    sessionPermission: 'root',
  })
  assert.equal(invalid.statusCode, 400, invalid.body)

  const created = await post(app, '/api/v1/studio/automations', {
    name: '自动巡检',
    owner: { kind: 'engine', id: 'eng-pi', version: 1 },
    projectIds: [project.id],
    instruction: '只读检查项目状态',
    schedule: 'daily',
    at: '09:30',
    timeZone: 'Asia/Shanghai',
    reuse: true,
    sessionPermission: 'full_access',
  })
  assert.equal(created.statusCode, 201, created.body)
  const automation = created.json().data.item
  assert.equal(automation.sessionPermission, 'full_access')

  const first = await post(app, `/api/v1/studio/automations/${automation.id}/runs`, {
    expectedVersion: 1,
    dryRun: false,
    now: '2026-12-24T02:30:00.000Z',
  })
  assert.equal(first.statusCode, 202, first.body)
  const firstRun = first.json().data
  assert.ok(firstRun.conversationId)
  const firstDone = await waitRunCompleted(app, automation.id, firstRun.runId)
  const stored = services.db
    .prepare('SELECT mode FROM studio_session_permissions WHERE cid = ?')
    .get(firstDone.conversationId) as { mode: string } | undefined
  assert.equal(stored?.mode, 'full_access')
  const projectionResponse = await app.inject({
    method: 'GET',
    url: `/api/v1/conversations/${firstDone.conversationId}`,
  })
  assert.equal(projectionResponse.statusCode, 200, projectionResponse.body)
  assert.equal(projectionResponse.json().data.studio.sessionPermission.mode, 'full_access')

  const updated = await patch(app, `/api/v1/studio/automations/${automation.id}`, {
    expectedVersion: 1,
    sessionPermission: 'approve_for_me',
  })
  assert.equal(updated.statusCode, 200, updated.body)
  assert.equal(updated.json().data.item.sessionPermission, 'approve_for_me')

  const second = await post(app, `/api/v1/studio/automations/${automation.id}/runs`, {
    expectedVersion: 2,
    dryRun: false,
    previousRunId: firstDone.runId,
    now: '2026-12-25T01:30:00.000Z',
  })
  assert.equal(second.statusCode, 202, second.body)
  const secondRun = second.json().data
  assert.equal(secondRun.reused, true)
  assert.equal(secondRun.conversationId, firstDone.conversationId)
  await waitRunCompleted(app, automation.id, secondRun.runId)
  const updatedStored = services.db
    .prepare('SELECT mode FROM studio_session_permissions WHERE cid = ?')
    .get(secondRun.conversationId) as { mode: string } | undefined
  assert.equal(updatedStored?.mode, 'approve_for_me')

  const cleared = await patch(app, `/api/v1/studio/automations/${automation.id}`, {
    expectedVersion: 2,
    sessionPermission: null,
  })
  assert.equal(cleared.statusCode, 200, cleared.body)
  assert.equal(cleared.json().data.item.sessionPermission, null)
})
