import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { RelayDatabase } from '../src/db.js'
import { AttemptLedger } from '../src/runs/attempt-ledger.js'
import { migrateWorkConversationsV26 } from '../src/work-conversation/schema.js'
import { createTempGitRepo, createTestApp, makeTempDir } from './helper.js'

async function until<T>(condition: () => T | Promise<T>, timeout = 15_000): Promise<T> {
  const deadline = Date.now() + timeout
  let last: unknown
  while (Date.now() < deadline) {
    last = await condition()
    if (last) return last as T
    await delay(40)
  }
  assert.fail(`Condition not met before deadline; last=${String(last)}`)
}

function readFakePiTrace(file: string): Array<{ args: string[]; prompt: string; at?: string }> {
  if (!fs.existsSync(file)) return []
  return fs
    .readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { args: string[]; prompt: string; at?: string })
}

function enableFakePiTrace(root: string, context: { after: (fn: () => void) => void }): string {
  const traceFile = path.join(root, `fake-pi-trace-${Math.random().toString(36).slice(2)}.jsonl`)
  const previous = process.env.RELAY_FAKE_PI_TRACE_FILE
  process.env.RELAY_FAKE_PI_TRACE_FILE = traceFile
  context.after(() => {
    if (previous === undefined) delete process.env.RELAY_FAKE_PI_TRACE_FILE
    else process.env.RELAY_FAKE_PI_TRACE_FILE = previous
  })
  return traceFile
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

async function registerRepo(app: Awaited<ReturnType<typeof createTestApp>>['app'], repo: string, code = 'WEB') {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/projects',
    payload: { code, name: code, path: repo, allowedHarnesses: ['PI'] },
  })
  assert.equal(response.statusCode, 201, response.body)
  return response.json().data.project as { id: string; code: string; path: string }
}

async function createConversation(
  app: Awaited<ReturnType<typeof createTestApp>>['app'],
  payload: Record<string, unknown>,
  key = `create-${Math.random().toString(36).slice(2)}`,
) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/conversations',
    headers: { 'idempotency-key': key },
    payload,
  })
  assert.equal(response.statusCode, 201, response.body)
  return response.json().data
}

async function postInput(
  app: Awaited<ReturnType<typeof createTestApp>>['app'],
  conversationId: string,
  payload: Record<string, unknown>,
  key?: string,
) {
  const response = await app.inject({
    method: 'POST',
    url: `/api/v1/conversations/${conversationId}/inputs`,
    headers: key ? { 'idempotency-key': key } : {},
    payload,
  })
  assert.equal(response.statusCode, 202, response.body)
  return response.json().data
}

async function getConversation(
  app: Awaited<ReturnType<typeof createTestApp>>['app'],
  conversationId: string,
) {
  const response = await app.inject({ method: 'GET', url: `/api/v1/conversations/${conversationId}` })
  assert.equal(response.statusCode, 200, response.body)
  return response.json().data
}

async function performAction(
  app: Awaited<ReturnType<typeof createTestApp>>['app'],
  conversationId: string,
  payload: Record<string, unknown>,
  key = `action-${Math.random().toString(36).slice(2)}`,
) {
  return app.inject({
    method: 'POST',
    url: `/api/v1/conversations/${conversationId}/actions`,
    headers: { 'idempotency-key': key },
    payload,
  })
}

test('schema v33 creates V5 aggregates, Studio tables, immutable attempt ledger, recovery and coordinator tables', () => {
  const db = new RelayDatabase(':memory:')
  try {
    const version = db.prepare('PRAGMA user_version').get() as { user_version: number }
    assert.equal(Number(version.user_version), 33)
    for (const table of [
      'work_conversations',
      'conversation_dispatch_controls',
      'mission_links',
      'work_conversation_members',
      'user_input_queue',
      'attachments',
      'run_attempts',
      'run_attempt_steps',
      'reconciliation_records',
      'harness_bindings',
      'joint_test_attempts',
      'work_conversation_items',
      'conversation_coordinator_states',
      'conversation_coordinator_jobs',
    ]) {
      assert.ok(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table),
        `${table} exists`,
      )
    }
    for (const column of ['work_conversation_id', 'current_attempt_id', 'recovery_state', 'interruption_kind', 'last_progress_at']) {
      assert.ok(
        db.prepare("SELECT 1 FROM pragma_table_info('runs') WHERE name = ?").get(column),
        `runs.${column}`,
      )
    }
    assert.ok(db.prepare("SELECT 1 FROM pragma_table_info('run_events') WHERE name = 'attempt_id'").get())
    assert.ok(db.prepare("SELECT 1 FROM pragma_table_info('artifacts') WHERE name = 'attempt_id'").get())
    assert.ok(db.prepare("SELECT 1 FROM pragma_table_info('sse_events') WHERE name = 'conversation_id'").get())
    for (const column of ['resolved_recipient', 'target_attempt_id', 'queue_seq']) {
      assert.ok(
        db.prepare("SELECT 1 FROM pragma_table_info('user_input_queue') WHERE name = ?").get(column),
        `user_input_queue.${column}`,
      )
    }
    assert.ok(db.prepare("SELECT 1 FROM pragma_table_info('mission_steps') WHERE name = 'access'").get())
    for (const column of [
      'provider_step_id',
      'consumer_step_id',
      'delivered_attempt_id',
      'delivered_at',
      'delivery_evidence',
      'verified_attempt_id',
      'verified_at',
    ]) {
      assert.ok(
        db.prepare("SELECT 1 FROM pragma_table_info('mission_interfaces') WHERE name = ?").get(column),
        `mission_interfaces.${column}`,
      )
    }
    // Append-only triggers are real.
    db.prepare("INSERT INTO projects(id, code, name, name_en, path, branch, allowed_harnesses_json, worktree_root, last_commit, last_activity, created_at, updated_at) VALUES ('p','P','P','P','/p','main','[\"PI\"]','/w','','1','1','1')").run()
    db.prepare("INSERT INTO work_conversations(id, code, title, created_at, updated_at) VALUES ('c','c','t','1','1')").run()
    db.prepare(`INSERT INTO user_input_queue(
      id, work_conversation_id, client_id, body, requested_action, state, revision, delivery_stage, delivery_generation, created_at, updated_at
    ) VALUES ('in-plan','c','plan-client','只做方案','plan','queued',1,'idle',0,'1','1')`).run()
    assert.equal(
      (db.prepare("SELECT requested_action FROM user_input_queue WHERE id = 'in-plan'").get() as { requested_action: string }).requested_action,
      'plan',
    )
    assert.throws(
      () => db.prepare(`INSERT INTO user_input_queue(
        id, work_conversation_id, client_id, body, requested_action, state, revision, delivery_stage, delivery_generation, created_at, updated_at
      ) VALUES ('in-bad','c','bad-client','x','invalid','queued',1,'idle',0,'1','1')`).run(),
      /CHECK constraint failed/,
    )
    db.prepare("INSERT INTO reconciliation_records(id, work_conversation_id, kind, subject_id, subject_revision, result, note, evidence_refs_json, actor, created_at) VALUES ('r','c','input_reconcile','i',0,'applied','note','[]','user','1')").run()
    assert.throws(() => db.prepare("UPDATE reconciliation_records SET result = 'rejected' WHERE id = 'r'").run(), /append-only/)
    assert.throws(() => db.prepare("DELETE FROM reconciliation_records WHERE id = 'r'").run(), /append-only/)
  } finally {
    db.close()
  }
})

test('v25 to v26 migration preserves queued inputs and enables the plan action', () => {
  const db = new RelayDatabase(':memory:')
  try {
    db.prepare("INSERT INTO projects(id, code, name, name_en, path, branch, allowed_harnesses_json, worktree_root, last_commit, last_activity, created_at, updated_at) VALUES ('p','P','P','P','/p','main','[\"PI\"]','/w','','1','1','1')").run()
    db.prepare("INSERT INTO work_conversations(id, code, title, created_at, updated_at) VALUES ('c','c','t','1','1')").run()
    db.prepare(`INSERT INTO user_input_queue(
      id, work_conversation_id, client_id, body, requested_action, state, revision, delivery_stage, delivery_generation, created_at, updated_at
    ) VALUES ('old-input','c','old-client','旧排队输入','modify','queued',2,'idle',0,'1','1')`).run()
    const currentSql = (
      db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'user_input_queue'").get() as { sql: string }
    ).sql
    const v25Sql = currentSql
      .replace("'ask','investigate','plan','modify','message'", "'ask','investigate','modify','message'")
      .replace(/CREATE TABLE\s+(?:IF NOT EXISTS\s+)?user_input_queue/i, 'CREATE TABLE user_input_queue_v25')
    db.exec(v25Sql)
    db.exec('INSERT INTO user_input_queue_v25 SELECT * FROM user_input_queue')
    db.exec('DROP TABLE user_input_queue')
    db.exec('ALTER TABLE user_input_queue_v25 RENAME TO user_input_queue')
    migrateWorkConversationsV26(db)
    const preserved = db.prepare("SELECT * FROM user_input_queue WHERE id = 'old-input'").get() as {
      body: string
      requested_action: string
      revision: number
      queue_seq: number
    }
    assert.equal(preserved.body, '旧排队输入')
    assert.equal(preserved.requested_action, 'modify')
    assert.equal(preserved.revision, 2)
    assert.equal(preserved.queue_seq, 0)
    db.prepare(`INSERT INTO user_input_queue(
      id, work_conversation_id, client_id, body, requested_action, state, revision, delivery_stage, delivery_generation, created_at, updated_at
    ) VALUES ('new-plan','c','plan-client','只做方案','plan','queued',1,'idle',0,'2','2')`).run()
    assert.equal(
      (db.prepare("SELECT requested_action FROM user_input_queue WHERE id = 'new-plan'").get() as { requested_action: string }).requested_action,
      'plan',
    )
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_user_input_queue_conversation_queue'").get())
  } finally {
    db.close()
  }
})

test('attempt ledger fences stale callbacks and freezes outcomes', () => {
  const db = new RelayDatabase(':memory:')
  try {
    db.prepare("INSERT INTO projects(id, code, name, name_en, path, branch, allowed_harnesses_json, worktree_root, last_commit, last_activity, created_at, updated_at) VALUES ('p','P','P','P','/p','main','[\"PI\"]','/w','','1','1','1')").run()
    db.prepare("INSERT INTO missions(id, code, name, name_en, status, owner, updated_at, project_ids_json, created_at) VALUES ('m','m','m','m','watching','u','1','[\"p\"]','1')").run()
    db.prepare("INSERT INTO runs(id, mission_id, project_id, task_id, task, task_en, prompt, harness, state, phase, phase_en, branch, worktree, started_at, base_commit, created_at, updated_at) VALUES ('r','m','p','t','t','t','p','PI','running','','','b','w','1','abc','1','1')").run()
    const ledger = new AttemptLedger(db)
    const attempt = ledger.create({
      runId: 'r',
      attemptNo: 1,
      projectId: 'p',
      harness: 'PI',
      leaseOwner: 'w',
      leaseToken: 'lease-1',
      leaseUntil: '2099-01-01T00:00:00.000Z',
    })
    const fence = { generation: attempt.generation, leaseToken: 'lease-1' }
    ledger.updateRuntime(attempt.id, fence, { pid: 123 })
    assert.equal(ledger.startStep(attempt.id, { stepKey: 'read', label: 'Tool: read' }), 1)
    ledger.finishStep(attempt.id, 1, { state: 'completed', summary: 'read src/a.ts' })
    assert.equal(ledger.recordProgress(attempt.id, fence, { output: true }), undefined)
    const settled = ledger.settle(attempt.id, { outcome: 'completed', fence })
    assert.equal(settled.outcome, 'completed')
    assert.throws(() => ledger.settle(attempt.id, { outcome: 'failed', fence: { generation: 99, leaseToken: 'old' } }), /VERSION_CONFLICT|租约已过期/)
    assert.throws(() => db.prepare("UPDATE run_attempts SET outcome = 'failed' WHERE id = ?").run(attempt.id), /immutable/)
    // A retry is a new immutable row, leaving the old attempt evidence intact.
    const second = ledger.create({
      runId: 'r',
      attemptNo: 2,
      projectId: 'p',
      harness: 'PI',
      leaseOwner: 'w2',
      leaseToken: 'lease-2',
      leaseUntil: '2099-01-01T00:00:00.000Z',
    })
    assert.equal(ledger.listForRun('r').length, 2)
    assert.equal(ledger.listSteps(attempt.id)[0]?.summary, 'read src/a.ts')
    assert.equal(second.attemptNo, 2)
  } finally {
    db.close()
  }
})

test('A01: single-repo read-only investigation runs real PI-RPC tools, streams public reply and keeps source repo clean', async context => {
  const root = makeTempDir('relay-v5-a01-')
  const repo = createTempGitRepo(root)
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true })
  fs.writeFileSync(path.join(repo, 'src', 'orders.ts'), 'export function createOrder() {\n  return 1\n}\n', 'utf8')
  const before = fs.readFileSync(path.join(repo, 'src', 'orders.ts'), 'utf8')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const project = await registerRepo(app, repo)
  const created = await createConversation(app, {
    projectId: project.id,
    input: {
      clientId: 'client-a01',
      body: 'V5_FILE_MARKER 为什么重复下单？请只读调查 src/orders.ts',
    },
  })
  assert.equal(created.conversation.kind, 'solo')
  assert.equal(created.members.length, 1)
  assert.equal(created.receipt.effectiveTiming, 'immediate')
  assert.equal(created.receipt.state, 'queued')
  const conversationId = created.conversation.id
  await until(async () => {
    const view = await getConversation(app, conversationId)
    const pending = view.attempts.some((attempt: { outcome: string }) => attempt.outcome === 'pending')
    const reply = view.items.find((item: { sourceType: string; body?: string; payload: Record<string, unknown> }) =>
      item.sourceType === 'attempt_reply' && item.payload.state === 'final' && item.body?.includes('src/orders.ts'),
    )
    return !pending && reply ? view : undefined
  })
  const view = await getConversation(app, conversationId)
  assert.equal(view.conversation.state, 'active')
  assert.equal(view.activeAttemptIds.length, 0)
  const attempt = view.attempts[0]
  assert.equal(attempt.outcome, 'completed')
  assert.equal(attempt.harness, 'PI')
  assert.equal(attempt.protocol, 'pi-rpc-jsonl')
  assert.equal(attempt.recoveryState, 'none')
  const reply = view.items.find((item: { sourceType: string }) => item.sourceType === 'attempt_reply')
  assert.ok(reply.body.includes('src/orders.ts'))
  assert.equal(reply.payload.contextMode, 'rebuilt')
  assert.equal(reply.payload.contextNotice, '上下文由 Matrix 重建')
  const contextItem = view.items.find((item: { sourceType: string }) => item.sourceType === 'attempt_context')
  assert.match(contextItem.body, /上下文由 Matrix 重建/)
  const activity = view.items.find((item: { kind: string }) => item.kind === 'activity')
  assert.ok(activity, 'real tool activity projected')
  assert.equal(activity.payload.tool, 'read')
  assert.equal(activity.payload.state, 'completed')
  const userItem = view.items.find((item: { sourceType: string }) => item.sourceType === 'user_input')
  assert.equal(userItem.payload.status, 'applied')
  // Source repo was not modified and an isolated worktree was used.
  assert.equal(fs.readFileSync(path.join(repo, 'src', 'orders.ts'), 'utf8'), before)
  assert.ok(attempt.worktree && attempt.worktree !== repo)
  assert.ok(fs.existsSync(path.join(attempt.worktree, '.git')))
  // Steps are in the immutable ledger, not the legacy overwritten run_steps table.
  assert.ok(services.conversations.ledger.listSteps(attempt.id).length >= 1)
  // Persisted SSE log contains conversation-scoped events.
  const persisted = services.events.replay(0, { conversationId })
  const types = new Set(persisted.map((event) => event.type))
  assert.ok(types.has('conversation.updated'))
  assert.ok(types.has('input.updated'))
  assert.ok(types.has('item.updated'))
  assert.ok(types.has('attempt.updated'))
  assert.ok(persisted.every((event) => event.conversationId === conversationId))
  // Harness descriptor is a real handshake with evidence reference.
  const harnesses = await app.inject({ method: 'GET', url: '/api/v1/harnesses' })
  assert.equal(harnesses.statusCode, 200, harnesses.body)
  const pi = harnesses.json().data.items.find((item: { harness: string }) => item.harness === 'PI')
  assert.equal(pi.probe.state, 'ok')
  assert.equal(pi.capabilities.nativeSteer, 'supported')
  assert.equal(pi.capabilities.continueNativeSession, 'supported')
  assert.ok(pi.probe.evidenceRef && fs.existsSync(pi.probe.evidenceRef))
  assert.equal(pi.hostCapabilities.hostQueue, 'supported')
})

test('A02/A04: follow-up continues binding, rebuilt marker on fresh binding, busy queue edits/withdraw and idempotency', async context => {
  const root = makeTempDir('relay-v5-a02-')
  const repo = createTempGitRepo(root)
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const project = await registerRepo(app, repo)
  const created = await createConversation(app, {
    projectId: project.id,
    input: { clientId: 'a02-first', body: '第一问：读取 src/orders.ts' },
  })
  const id = created.conversation.id
  await until(async () => (await getConversation(app, id)).attempts[0]?.outcome === 'completed')
  const first = await getConversation(app, id)
  assert.equal(first.attempts.length, 1)
  // Follow-up reuses the same active binding and native PI session.
  const second = await postInput(app, id, { clientId: 'a02-second', body: '第二问：继续说明' })
  assert.equal(second.receipt.effectiveTiming, 'immediate')
  await until(async () => (await getConversation(app, id)).attempts.length === 2 &&
    (await getConversation(app, id)).attempts[0].outcome === 'completed' &&
    !(await getConversation(app, id)).activeAttemptIds.length)
  const two = await getConversation(app, id)
  assert.equal(two.attempts[0].bindingId, two.attempts[1].bindingId)
  const nativeReply = two.items.find((item: { sourceType: string; payload: Record<string, unknown> }) =>
    item.sourceType === 'attempt_reply' && item.payload.attemptId === two.attempts[0].id,
  )
  assert.ok(nativeReply)
  assert.equal(nativeReply.payload.contextMode, 'native')
  assert.match(nativeReply.body, /native-resumed/)
  // Same clientId + same body returns the original receipt; different content is a conflict.
  const replay = await postInput(app, id, { clientId: 'a02-second', body: '第二问：继续说明' })
  assert.equal(replay.receipt.idempotentReplay, true)
  assert.equal(replay.input.id, second.input.id)
  const conflict = await app.inject({
    method: 'POST',
    url: `/api/v1/conversations/${id}/inputs`,
    payload: { clientId: 'a02-second', body: '不同的正文' },
  })
  assert.equal(conflict.statusCode, 409)
  assert.equal(conflict.json().error.code, 'IDEMPOTENCY_KEY_REUSED')
  // Losing the binding worktree forces a fresh binding marked "上下文由 Matrix 重建".
  services.db.prepare("UPDATE harness_bindings SET state = 'lost' WHERE id = ?").run(two.attempts[0].bindingId)
  await postInput(app, id, { clientId: 'a02-third', body: '第三问：重建上下文' })
  await until(async () => (await getConversation(app, id)).attempts.length === 3 &&
    !(await getConversation(app, id)).activeAttemptIds.length)
  const three = await getConversation(app, id)
  assert.notEqual(three.attempts[0].bindingId, three.attempts[2].bindingId)
  const rebuilt = three.items.find((item: { sourceType: string; payload: Record<string, unknown> }) =>
    item.sourceType === 'attempt_reply' && item.payload.attemptId === three.attempts[2].id,
  )
  assert.equal(rebuilt.payload.contextMode, 'rebuilt')
  assert.equal(rebuilt.payload.contextNotice, '上下文由 Matrix 重建')
})

test('A04/A06: busy host queue edit/withdraw, native steer adoption, pause/resume, stop-current-run, cancel and reconcile', async context => {
  const root = makeTempDir('relay-v5-a06-')
  const repo = createTempGitRepo(root)
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const project = await registerRepo(app, repo)
  const created = await createConversation(app, {
    projectId: project.id,
    input: { clientId: 'a06-first', body: 'V5_STEER 持续调查' },
  })
  const id = created.conversation.id
  await until(async () => (await getConversation(app, id)).activeAttemptIds.length === 1)
  // Second auto input queues after_turn while the first attempt runs.
  const queued = await postInput(app, id, { clientId: 'a06-queued', body: '排队问题' })
  assert.equal(queued.receipt.effectiveTiming, 'after_turn')
  assert.equal(queued.input.state, 'queued')
  // Edit queued input with revision CAS.
  const edited = await app.inject({
    method: 'PATCH',
    url: `/api/v1/inputs/${queued.input.id}`,
    payload: { revision: queued.input.revision, body: '已编辑的排队问题' },
  })
  assert.equal(edited.statusCode, 200, edited.body)
  assert.equal(edited.json().data.input.body, '已编辑的排队问题')
  assert.equal(edited.json().data.input.revision, queued.input.revision + 1)
  const stale = await app.inject({
    method: 'PATCH',
    url: `/api/v1/inputs/${queued.input.id}`,
    payload: { revision: queued.input.revision, body: '旧版本编辑' },
  })
  assert.equal(stale.statusCode, 409)
  assert.equal(stale.json().error.code, 'VERSION_CONFLICT')
  const activeBeforeSteer = await getConversation(app, id)
  // Native steer on PI RPC: delivered on engine ack, applied on subsequent activity.
  const steer = await postInput(app, id, {
    clientId: 'a06-steer',
    body: '插话：先看 src/orders.ts',
    timing: 'steer',
    targetAttemptId: activeBeforeSteer.activeAttemptIds[0],
  })
  assert.equal(steer.receipt.effectiveTiming, 'steer')
  await until(async () => {
    const view = await getConversation(app, id)
    const row = view.inputs.find((item: { id: string }) => item.id === steer.input.id)
    return row?.state === 'applied' ? view : undefined
  })
  const afterSteer = await getConversation(app, id)
  const steerRow = afterSteer.inputs.find((item: { id: string }) => item.id === steer.input.id)
  assert.equal(steerRow.deliveryMethod, 'native_steer')
  assert.ok(steerRow.deliveredAttemptId)
  // Withdraw the queued input before it enters handoff.
  const withdrawn = await app.inject({
    method: 'DELETE',
    url: `/api/v1/inputs/${queued.input.id}`,
    payload: { revision: edited.json().data.input.revision },
  })
  assert.equal(withdrawn.statusCode, 200, withdrawn.body)
  assert.equal(withdrawn.json().data.input.state, 'canceled')
  assert.ok(withdrawn.json().data.input.settledAt)
  assert.equal(withdrawn.json().data.input.body, '已编辑的排队问题')
  // Add a queued input, pause dispatch, and verify the active attempt is not stopped.
  const nextInput = await postInput(app, id, { clientId: 'a06-next', body: '稍后继续' })
  assert.equal(nextInput.receipt.effectiveTiming, 'after_turn')
  const beforePause = await getConversation(app, id)
  const pause = await performAction(app, id, { action: 'pause_dispatch', reason: '先暂缓后续' })
  assert.equal(pause.statusCode, 200, pause.body)
  const holdId = pause.json().data.holdId
  assert.ok(holdId)
  assert.equal(pause.json().data.conversation.state, 'paused')
  const pausedView = await getConversation(app, id)
  assert.equal(pausedView.conversation.state, 'paused')
  assert.equal(pausedView.activeHoldId, holdId)
  assert.equal(pausedView.attempts[0].outcome, 'pending')
  assert.equal(pausedView.inputs.find((item: { id: string }) => item.id === nextInput.input.id).state, 'queued')
  // Pause again is idempotent and returns the current hold.
  const pauseAgain = await performAction(app, id, { action: 'pause_dispatch' })
  assert.equal(pauseAgain.statusCode, 200)
  assert.equal(pauseAgain.json().data.holdId, holdId)
  assert.equal(pauseAgain.json().data.idempotent, true)
  // Resume requires the current holdId.
  const wrongResume = await performAction(app, id, { action: 'resume_dispatch', holdId: 'HLD-WRONG' })
  assert.equal(wrongResume.statusCode, 409)
  assert.equal(wrongResume.json().error.code, 'VERSION_CONFLICT')
  const resume = await performAction(app, id, { action: 'resume_dispatch', holdId })
  assert.equal(resume.statusCode, 200, resume.body)
  assert.equal(resume.json().data.conversation.state, 'active')
  // Stop current run must bind exact active attemptId + conversation revision.
  const activeView = await getConversation(app, id)
  const attemptId = activeView.activeAttemptIds[0]
  assert.ok(attemptId)
  const wrongStop = await performAction(app, id, {
    action: 'stop_current_run',
    attemptIds: ['ATT-WRONG'],
    expectedConversationRevision: activeView.conversation.revision,
  })
  assert.equal(wrongStop.statusCode, 409)
  const stop = await performAction(app, id, {
    action: 'stop_current_run',
    attemptIds: [attemptId],
    expectedConversationRevision: activeView.conversation.revision,
    reason: '停止本轮',
  })
  assert.equal(stop.statusCode, 200, stop.body)
  const stopHold = stop.json().data.holdId
  assert.ok(stopHold)
  assert.equal(stop.json().data.conversation.state, 'paused')
  // Wait for stop confirmation: attempt canceled, receipt terminated, queue preserved.
  await until(async () => {
    const view = await getConversation(app, id)
    const attempt = view.attempts.find((item: { id: string }) => item.id === attemptId)
    return attempt?.outcome === 'canceled' ? view : undefined
  })
  const stopped = await getConversation(app, id)
  assert.equal(stopped.conversation.state, 'paused')
  assert.equal(stopped.activeHoldId, stopHold)
  const receipt = stopped.items.find((item: { sourceKey: string }) => item.sourceKey === `control:${stopHold}`)
  assert.equal(receipt.payload.receipts[0].state, 'terminated')
  assert.equal(stopped.inputs.find((item: { id: string }) => item.id === nextInput.input.id).state, 'queued')
  // Resume to dispatch the preserved queue item, then cancel while an attempt is running.
  const resumed = await performAction(app, id, { action: 'resume_dispatch', holdId: stopHold })
  assert.equal(resumed.statusCode, 200, resumed.body)
  await until(async () => {
    const view = await getConversation(app, id)
    return view.activeAttemptIds.length === 1 ? view : undefined
  })
  const cancelView = await getConversation(app, id)
  const activeAgain = cancelView.activeAttemptIds[0]
  const laterQueued = await postInput(app, id, { clientId: 'a06-cancel-queued', body: '取消前排队' })
  assert.equal(laterQueued.input.state, 'queued')
  const noConfirm = await performAction(app, id, { action: 'cancel', expectedConversationRevision: cancelView.conversation.revision })
  assert.equal(noConfirm.statusCode, 400)
  const cancel = await performAction(app, id, {
    action: 'cancel',
    confirm: true,
    expectedConversationRevision: cancelView.conversation.revision,
  })
  assert.equal(cancel.statusCode, 200, cancel.body)
  assert.equal(cancel.json().data.conversation.state, 'canceled')
  assert.ok(cancel.json().data.canceledInputs >= 1)
  const afterCancel = await getConversation(app, id)
  assert.equal(afterCancel.conversation.state, 'canceled')
  assert.equal(afterCancel.inputs.find((item: { id: string }) => item.id === laterQueued.input.id).state, 'canceled')
  assert.equal(afterCancel.inputs.find((item: { id: string }) => item.id === laterQueued.input.id).reason, '会话已取消，输入未送达')
  await until(async () => {
    const view = await getConversation(app, id)
    return view.attempts.find((item: { id: string }) => item.id === activeAgain)?.outcome === 'canceled'
      ? view
      : undefined
  })
  const canceledInput = await app.inject({
    method: 'POST',
    url: `/api/v1/conversations/${id}/inputs`,
    payload: { clientId: 'after-cancel', body: '不应接受' },
  })
  assert.equal(canceledInput.statusCode, 409)
  assert.equal(canceledInput.json().error.code, 'CONVERSATION_READ_ONLY')
  const resumeCanceled = await performAction(app, id, { action: 'resume_dispatch', holdId: 'HLD-ANY' })
  assert.equal(resumeCanceled.statusCode, 409)
  assert.equal(resumeCanceled.json().error.code, 'CONVERSATION_READ_ONLY')
  assert.equal(services.db.prepare("SELECT COUNT(*) AS count FROM user_input_queue WHERE work_conversation_id = ? AND state IN ('accepted','queued','delivered')").get(id).count, 0)
})

test('A06/steer honesty: unsupported engines reject explicit steer without silent downgrade', async context => {
  const root = makeTempDir('relay-v5-steer-')
  const repo = createTempGitRepo(root)
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app } = instance
  // Register a DSH-only repository.
  const reg = await app.inject({
    method: 'POST',
    url: '/api/v1/projects',
    payload: { code: 'DSHREPO', name: 'DSH', path: repo, allowedHarnesses: ['DSH'] },
  })
  assert.equal(reg.statusCode, 201, reg.body)
  const project = reg.json().data.project
  const created = await createConversation(app, {
    projectId: project.id,
    input: { clientId: 'dsh-first', body: '只读调查一下' },
  })
  const id = created.conversation.id
  await until(async () => (await getConversation(app, id)).activeAttemptIds.length === 1)
  const activeBeforeSteer = await getConversation(app, id)
  const steer = await app.inject({
    method: 'POST',
    url: `/api/v1/conversations/${id}/inputs`,
    payload: {
      clientId: 'dsh-steer',
      body: '插话',
      timing: 'steer',
      targetAttemptId: activeBeforeSteer.activeAttemptIds[0],
    },
  })
  assert.equal(steer.statusCode, 422, steer.body)
  assert.equal(steer.json().error.code, 'CAPABILITY_UNSUPPORTED')
  assert.equal(steer.json().error.details.capability, 'nativeSteer')
  // After-turn queue still works.
  const queued = await postInput(app, id, { clientId: 'dsh-queue', body: '本轮结束后再看', timing: 'after_turn' })
  assert.equal(queued.receipt.effectiveTiming, 'after_turn')
  await until(async () => !(await getConversation(app, id)).activeAttemptIds.length)
  const view = await getConversation(app, id)
  assert.equal(view.attempts[0].harness, 'DSH')
  const reply = view.items.find((item: { sourceType: string }) => item.sourceType === 'attempt_reply')
  assert.match(reply.body, /只读调查完成/)
})

function multipart(parts: Array<{ name: string; filename?: string; contentType?: string; value: string | Buffer }>) {
  const boundary = `----relayv5${Math.random().toString(16).slice(2)}`
  const chunks: Buffer[] = []
  for (const part of parts) {
    chunks.push(Buffer.from(`--${boundary}\r\n`, 'utf8'))
    const disposition = part.filename !== undefined
      ? `Content-Disposition: form-data; name="${part.name}"; filename="${part.filename}"\r\n`
      : `Content-Disposition: form-data; name="${part.name}"\r\n`
    chunks.push(Buffer.from(disposition, 'utf8'))
    if (part.contentType) chunks.push(Buffer.from(`Content-Type: ${part.contentType}\r\n`, 'utf8'))
    chunks.push(Buffer.from('\r\n', 'utf8'))
    chunks.push(Buffer.isBuffer(part.value) ? part.value : Buffer.from(part.value, 'utf8'))
    chunks.push(Buffer.from('\r\n', 'utf8'))
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'))
  return { contentType: `multipart/form-data; boundary=${boundary}`, body: Buffer.concat(chunks) }
}

async function uploadAttachment(
  app: Awaited<ReturnType<typeof createTestApp>>['app'],
  conversationId: string,
  value: string | Buffer,
  filename: string,
  mime = 'text/plain',
) {
  const body = multipart([
    { name: 'conversationId', value: conversationId },
    { name: 'file', filename, contentType: mime, value },
  ])
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/attachments',
    headers: { 'content-type': body.contentType, 'idempotency-key': `att-${Math.random().toString(36).slice(2)}` },
    payload: body.body,
  })
  assert.equal(response.statusCode, 201, response.body)
  return response.json().data.attachment as { id: string; filename: string }
}

test('A03/A07: modify request investigates into a plan, unauthorized writes are zero, explicit digest authorization executes in worktree with diff/tests, stale diff refs are flagged', async context => {
  const root = makeTempDir('relay-v5-a03-')
  const repo = createTempGitRepo(root)
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true })
  fs.writeFileSync(path.join(repo, 'src', 'orders.ts'), 'export function createOrder() {\n  return 1\n}\n', 'utf8')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const project = await registerRepo(app, repo)
  const created = await createConversation(app, {
    projectId: project.id,
    input: { clientId: 'a03-modify', body: 'V5_PLAN_MARKER 帮我修一下 createOrder 幂等' },
  })
  assert.equal(created.receipt.requestedAction, 'modify')
  assert.equal(created.receipt.effectiveTiming, 'immediate')
  const id = created.conversation.id
  await until(async () => {
    const view = await getConversation(app, id)
    return view.plan && !view.activeAttemptIds.length && view.attempts[0]?.outcome === 'completed' ? view : undefined
  })
  const investigated = await getConversation(app, id)
  assert.equal(investigated.plan.version, 1)
  assert.equal(investigated.plan.state, 'proposed')
  assert.equal(investigated.plan.authorized, false)
  assert.equal(investigated.plan.steps.length, 1)
  assert.equal(investigated.plan.steps[0].projectCode, 'WEB')
  assert.match(investigated.plan.digest, /^[a-f0-9]{64}$/)
  assert.equal(investigated.attempts.length, 1)
  assert.equal(investigated.attempts[0].configSnapshot.readOnly, true)
  assert.equal(investigated.attempts[0].configSnapshot.turnMode, 'plan')
  assert.equal(investigated.items.some((item: { kind: string }) => item.kind === 'change'), false)
  assert.equal(services.db.prepare('SELECT COUNT(*) AS count FROM conversation_plan_authorizations WHERE work_conversation_id = ?').get(id).count, 0)
  const planItem = investigated.items.find((item: { kind: string }) => item.kind === 'plan')
  assert.ok(planItem)
  assert.equal(planItem.payload.digest, investigated.plan.digest)
  // Plain "继续" or @WEB is just an ordinary input; it does not authorize or write.
  const continueInput = await postInput(app, id, { clientId: 'a03-continue', body: '继续 @WEB' })
  assert.equal(continueInput.receipt.requestedAction, 'ask')
  await until(async () => {
    const view = await getConversation(app, id)
    return view.attempts.length === 2 && !view.activeAttemptIds.length ? view : undefined
  })
  const afterContinue = await getConversation(app, id)
  assert.equal(afterContinue.plan.authorized, false)
  assert.equal(afterContinue.attempts.some((attempt: { configSnapshot: Record<string, unknown> }) => attempt.configSnapshot.readOnly === false), false)
  assert.equal(services.db.prepare('SELECT COUNT(*) AS count FROM conversation_plan_authorizations WHERE plan_id = ?').get(investigated.plan.id).count, 0)
  // Stale/wrong digest is rejected with current digest details.
  const wrongDigest = await performAction(app, id, { action: 'authorize', digest: '0'.repeat(64), planId: investigated.plan.id })
  assert.equal(wrongDigest.statusCode, 409)
  assert.equal(wrongDigest.json().error.code, 'VERSION_CONFLICT')
  assert.equal(wrongDigest.json().error.details.currentDigest, investigated.plan.digest)
  // Explicit authorization binds the current digest and starts write execution.
  const authorized = await performAction(app, id, {
    action: 'authorize',
    digest: investigated.plan.digest,
    planId: investigated.plan.id,
    planVersion: investigated.plan.version,
  })
  assert.equal(authorized.statusCode, 200, authorized.body)
  assert.equal(authorized.json().data.plan.authorized, true)
  const authId = authorized.json().data.authorization.id
  assert.ok(authId)
  // Replaying same authorize is idempotent and does not create a second write attempt.
  const replayAuthorize = await performAction(app, id, { action: 'authorize', digest: investigated.plan.digest })
  assert.equal(replayAuthorize.statusCode, 200, replayAuthorize.body)
  assert.equal(replayAuthorize.json().data.idempotent, true)
  await until(async () => {
    const view = await getConversation(app, id)
    const writeAttempt = view.attempts.find((attempt: { configSnapshot: Record<string, unknown> }) => attempt.configSnapshot.readOnly === false)
    return writeAttempt?.outcome === 'completed' && view.plan.state === 'implemented' && !view.activeAttemptIds.length ? view : undefined
  })
  const done = await getConversation(app, id)
  const writeAttempt = done.attempts.find((attempt: { configSnapshot: Record<string, unknown> }) => attempt.configSnapshot.readOnly === false)
  assert.equal(done.attempts.filter((attempt: { configSnapshot: Record<string, unknown> }) => attempt.configSnapshot.readOnly === false).length, 1)
  assert.equal(writeAttempt.configSnapshot.planId, investigated.plan.id)
  assert.equal(writeAttempt.configSnapshot.authorizationId, authId)
  assert.equal(done.plan.authorized, true)
  assert.equal(done.plan.state, 'implemented')
  assert.equal(done.plan.steps[0].state, 'done')
  assert.equal(done.phase, 'delivery')
  assert.equal(done.currentDelivery.state, 'pending')
  assert.equal(done.currentDelivery.revision, 1)
  assert.equal(done.currentDelivery.planId, investigated.plan.id)
  assert.equal(done.deliveryGate.blockers.length, 0)
  const change = done.items.find((item: { kind: string }) => item.kind === 'change')
  assert.ok(change)
  assert.equal(change.payload.commit, writeAttempt.headCommit)
  assert.equal(change.payload.baseCommit, writeAttempt.baseCommit)
  assert.match(change.payload.patchHash, /^[a-f0-9]{64}$/)
  assert.ok(change.payload.files.some((file: { path: string }) => file.path === 'v5-change.txt'))
  assert.match(change.payload.patch, /V5 authorized change/)
  const testItem = done.items.find((item: { kind: string }) => item.kind === 'test')
  assert.ok(testItem)
  assert.equal(testItem.payload.passed, 2)
  assert.equal(testItem.payload.failed, 0)
  // Write happened only in the isolated worktree; source repository is untouched.
  assert.equal(fs.existsSync(path.join(repo, 'v5-change.txt')), false)
  assert.ok(fs.existsSync(path.join(writeAttempt.worktree, 'v5-change.txt')))
  assert.equal(fs.readFileSync(path.join(repo, 'src', 'orders.ts'), 'utf8'), 'export function createOrder() {\n  return 1\n}\n')
  const authRows = services.db.prepare('SELECT * FROM conversation_plan_authorizations WHERE plan_id = ?').all(investigated.plan.id)
  assert.equal(authRows.length, 1)
  assert.equal(authRows[0].digest, investigated.plan.digest)
  // Diff-line context refs validate structure and become stale when commit/patchHash no longer match.
  const missingFields = await app.inject({
    method: 'POST',
    url: `/api/v1/conversations/${id}/inputs`,
    payload: {
      clientId: 'a07-bad',
      body: '看看这一行',
      contextRefs: [{ kind: 'diff-line', projectId: project.id, path: 'v5-change.txt' }],
    },
  })
  assert.equal(missingFields.statusCode, 400)
  const validRef = await postInput(app, id, {
    clientId: 'a07-valid',
    body: 'V5_FILE_MARKER 解释这段修改',
    contextRefs: [{
      kind: 'diff-line',
      projectId: project.id,
      path: 'v5-change.txt',
      commit: change.payload.commit,
      startLine: 1,
      endLine: 1,
      patchHash: change.payload.patchHash,
    }],
  })
  assert.equal(validRef.receipt.requestedAction, 'ask')
  const staleRef = await postInput(app, id, {
    clientId: 'a07-stale',
    body: '旧修订的这一行呢',
    contextRefs: [{
      kind: 'diff-line',
      projectId: project.id,
      path: 'v5-change.txt',
      commit: 'deadbeef',
      startLine: 1,
      endLine: 1,
      patchHash: '0'.repeat(64),
    }],
  })
  const withRefs = await getConversation(app, id)
  const validRow = withRefs.inputs.find((item: { id: string }) => item.id === validRef.input.id)
  const staleRow = withRefs.inputs.find((item: { id: string }) => item.id === staleRef.input.id)
  assert.equal(validRow.contextRefs[0].stale, undefined)
  assert.equal(staleRow.contextRefs[0].stale, true)
  assert.match(staleRow.contextRefs[0].label, /过期/)
  await until(async () => !(await getConversation(app, id)).activeAttemptIds.length)
})

test('A03: authorized write without a commit diff fails closed and excludes planning-only restrictions from execution prompt', async context => {
  const root = makeTempDir('relay-v5-no-diff-')
  const repo = createTempGitRepo(root)
  const traceFile = enableFakePiTrace(root, context)
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app } = instance
  const project = await registerRepo(app, repo)
  const created = await createConversation(app, {
    projectId: project.id,
    input: {
      clientId: 'a03-no-diff',
      body: 'V5_PLAN_NOOP 请只读调查并给出方案，不要修改任何文件。',
      requestedAction: 'plan',
    },
  })
  const id = created.conversation.id
  await until(async () => {
    const view = await getConversation(app, id)
    return view.plan && view.plan.state === 'proposed' && !view.activeAttemptIds.length ? view : undefined
  })
  const proposed = await getConversation(app, id)
  const authorized = await performAction(app, id, {
    action: 'authorize',
    digest: proposed.plan.digest,
    planId: proposed.plan.id,
    planVersion: proposed.plan.version,
  })
  assert.equal(authorized.statusCode, 200, authorized.body)
  const settled = await until(async () => {
    const view = await getConversation(app, id)
    return view.attempts.some((attempt: { configSnapshot: Record<string, unknown> }) => attempt.configSnapshot.readOnly === false) &&
      !view.activeAttemptIds.length
      ? view
      : undefined
  })
  const writeAttempt = settled.attempts.find(
    (attempt: { configSnapshot: Record<string, unknown> }) => attempt.configSnapshot.readOnly === false,
  )
  assert.equal(writeAttempt.outcome, 'failed')
  assert.equal(writeAttempt.headCommit, null)
  assert.equal(settled.plan.state, 'blocked')
  assert.equal(settled.plan.steps[0].state, 'failed')
  assert.equal(settled.plan.steps[0].acceptanceState, 'rework')
  assert.equal(settled.currentDelivery, null)
  assert.equal(settled.deliveries.length, 0)
  assert.ok(
    settled.items.some(
      (item: { sourceType: string; body: string; payload?: Record<string, unknown> }) =>
        item.sourceType === 'plan_step_failed' && /提交差异/.test(item.body),
    ),
  )
  const trace = readFakePiTrace(traceFile)
  const execution = trace.find((entry) => entry.prompt.includes('已授权执行步骤'))
  assert.ok(execution)
  assert.match(execution.prompt, /执行已结束|提交差异|执行要求/)
  assert.equal(execution.prompt.includes('请只读调查并给出方案，不要修改任何文件'), false)
  assert.match(execution.prompt, /此前调查或方案阶段的只读、不得修改等限制不适用于本步骤/)
})

test('legacy claim: idle-only, backfills read-only history, migrates hold atomically, freezes legacy writes, keeps deep links readable', async context => {
  const root = makeTempDir('relay-v5-claim-')
  const repo = createTempGitRepo(root)
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const project = await registerRepo(app, repo)
  const createMission = await app.inject({
    method: 'POST',
    url: '/api/v1/missions',
    payload: { name: '旧任务接手验证', owner: 'Operator', projectIds: [project.id], brief: '核对旧记录并保留历史' },
  })
  assert.equal(createMission.statusCode, 201, createMission.body)
  const mission = createMission.json().data.mission
  const hold = await app.inject({
    method: 'POST',
    url: `/api/v1/missions/${mission.id}/control`,
    payload: { action: 'hold', text: '旧任务级暂缓' },
  })
  assert.equal(hold.statusCode, 200, hold.body)
  const holdDecisionId = hold.json().data.decision.id
  const beforeClaim = services.db.prepare('SELECT updated_at FROM missions WHERE id = ?').get(mission.id) as { updated_at: string }
  const claimUrl = `/api/v1/legacy-missions/${mission.id}/claim`
  // Stale expectedUpdatedAt conflicts and does not create a link.
  const stale = await app.inject({
    method: 'POST',
    url: claimUrl,
    headers: { 'idempotency-key': 'claim-stale' },
    payload: { expectedUpdatedAt: '2000-01-01T00:00:00.000Z' },
  })
  assert.equal(stale.statusCode, 409)
  assert.equal(stale.json().error.code, 'VERSION_CONFLICT')
  assert.equal(services.db.prepare('SELECT COUNT(*) AS count FROM mission_links WHERE mission_id = ?').get(mission.id).count, 0)
  // Legacy read view still resolves before claim without pre-creating mission_links.
  const legacyRead = await app.inject({ method: 'GET', url: `/api/v1/missions/${mission.id}` })
  assert.equal(legacyRead.statusCode, 200)
  const claim = await app.inject({
    method: 'POST',
    url: claimUrl,
    headers: { 'idempotency-key': 'claim-1' },
    payload: { expectedUpdatedAt: beforeClaim.updated_at },
  })
  assert.equal(claim.statusCode, 200, claim.body)
  const data = claim.json().data
  assert.ok(data.conversation.id)
  assert.equal(data.conversation.title, '旧任务接手验证')
  assert.equal(data.conversation.state, 'paused')
  assert.ok(data.migratedHoldId)
  assert.equal(data.migratedHoldId, data.legacyHoldId ? data.migratedHoldId : data.migratedHoldId)
  assert.equal(data.legacyHoldId, holdDecisionId)
  assert.ok(data.backfilledItems >= 1)
  assert.equal(data.members.length, 1)
  // Unique mission link and old hold invalidated by appended resume record.
  const links = services.db.prepare('SELECT * FROM mission_links WHERE mission_id = ?').all(mission.id)
  assert.equal(links.length, 1)
  assert.equal(links[0].owner, 'v5')
  assert.equal(links[0].work_conversation_id, data.conversation.id)
  const latestDecision = services.db.prepare(
    `SELECT decision, reason, evidence_json FROM mission_decisions WHERE mission_id = ? AND subject_type = 'dispatch_control' ORDER BY rowid DESC LIMIT 1`,
  ).get(mission.id) as { decision: string; reason: string; evidence_json: string }
  assert.equal(latestDecision.decision, 'resume')
  assert.match(latestDecision.reason, new RegExp(holdDecisionId))
  assert.match(latestDecision.evidence_json, new RegExp(data.migratedHoldId))
  // No legacy hold remains; the conversation carries the paused hold.
  const view = await getConversation(app, data.conversation.id)
  assert.equal(view.conversation.state, 'paused')
  assert.equal(view.activeHoldId, data.migratedHoldId)
  assert.ok(view.items.some((item: { sourceType: string }) => item.sourceType === 'legacy_conversation_entry'))
  assert.ok(view.items.some((item: { sourceType: string }) => item.sourceType === 'legacy_claim'))
  // No fabricated authorization/plan/acceptance were created.
  const plans = services.db.prepare('SELECT COUNT(*) AS count FROM mission_plans WHERE mission_id = ?').get(mission.id).count
  const auths = services.db.prepare('SELECT COUNT(*) AS count FROM mission_authorizations WHERE mission_id = ?').get(mission.id).count
  assert.equal(plans, 0)
  assert.equal(auths, 0)
  // Same idempotency key replays; duplicate claim conflicts with existing conversation ID.
  const replay = await app.inject({
    method: 'POST',
    url: claimUrl,
    headers: { 'idempotency-key': 'claim-1' },
    payload: { expectedUpdatedAt: beforeClaim.updated_at },
  })
  assert.equal(replay.statusCode, 200)
  assert.equal(replay.json().data.conversation.id, data.conversation.id)
  const duplicate = await app.inject({
    method: 'POST',
    url: claimUrl,
    headers: { 'idempotency-key': 'claim-2' },
    payload: { expectedUpdatedAt: beforeClaim.updated_at },
  })
  assert.equal(duplicate.statusCode, 409)
  assert.equal(duplicate.json().error.details.conversationId, data.conversation.id)
  // Legacy reads/deep links still work, while legacy writes are frozen.
  assert.equal((await app.inject({ method: 'GET', url: `/api/v1/missions/${mission.id}` })).statusCode, 200)
  const legacyWrite = await app.inject({
    method: 'PATCH',
    url: `/api/v1/missions/${mission.id}`,
    payload: { brief: '旧接口不应写入' },
  })
  assert.equal(legacyWrite.statusCode, 409)
  assert.equal(legacyWrite.json().error.details.conversationId, data.conversation.id)
  const legacyResume = await app.inject({
    method: 'POST',
    url: `/api/v1/missions/${mission.id}/control`,
    payload: { action: 'resume', holdId: holdDecisionId },
  })
  assert.equal(legacyResume.statusCode, 409)
  // New conversation control resumes the migrated hold.
  const resumed = await performAction(app, data.conversation.id, {
    action: 'resume_dispatch',
    holdId: data.migratedHoldId,
  })
  assert.equal(resumed.statusCode, 200, resumed.body)
  assert.equal(resumed.json().data.conversation.state, 'active')
})

test('attachments: multipart upload, idempotency, limits, content read, link/delete boundaries', async context => {
  const root = makeTempDir('relay-v5-attach-')
  const repo = createTempGitRepo(root)
  const instance = await createTestApp(root, { attachmentMaxBytes: 1024 })
  context.after(instance.close)
  const { app, services } = instance
  const project = await registerRepo(app, repo)
  const created = await createConversation(app, { projectId: project.id })
  const id = created.conversation.id
  const upload = async (payload: Buffer | string, filename: string, mime: string, key = `att-${Math.random()}`) => {
    const body = multipart([
      { name: 'conversationId', value: id },
      { name: 'file', filename, contentType: mime, value: payload },
    ])
    return app.inject({
      method: 'POST',
      url: '/api/v1/attachments',
      headers: { 'content-type': body.contentType, 'idempotency-key': key },
      payload: body.body,
    })
  }
  const first = await upload('export function createOrder() {}\n', 'orders.ts.txt', 'text/plain', 'att-key-1')
  assert.equal(first.statusCode, 201, first.body)
  const attachment = first.json().data.attachment
  assert.equal(attachment.state, 'ready')
  assert.equal(attachment.filename, 'orders.ts.txt')
  assert.equal(attachment.mime, 'text/plain')
  assert.equal(attachment.checksumSha256.length, 64)
  // Same key + same stable content replays; changed content conflicts.
  const replay = await upload('export function createOrder() {}\n', 'orders.ts.txt', 'text/plain', 'att-key-1')
  assert.equal(replay.statusCode, 201)
  assert.equal(replay.json().data.attachment.id, attachment.id)
  const conflict = await upload('different bytes', 'orders.ts.txt', 'text/plain', 'att-key-1')
  assert.equal(conflict.statusCode, 409)
  assert.equal(conflict.json().error.code, 'IDEMPOTENCY_KEY_REUSED')
  // MIME and size limits from configuration.
  const badMime = await upload('<script>alert(1)</script>', 'x.html', 'text/html')
  assert.equal(badMime.statusCode, 409)
  assert.equal(badMime.json().error.code, 'ATTACHMENT_INVALID')
  const tooBig = await upload('x'.repeat(2048), 'big.txt', 'text/plain')
  assert.equal(tooBig.statusCode, 409)
  assert.equal(tooBig.json().error.code, 'ATTACHMENT_INVALID')
  // Content endpoint returns safe headers and original bytes.
  const content = await app.inject({ method: 'GET', url: `/api/v1/attachments/${attachment.id}/content` })
  assert.equal(content.statusCode, 200)
  assert.equal(content.headers['x-content-type-options'], 'nosniff')
  assert.match(String(content.headers['content-disposition']), /inline/)
  assert.equal(content.body, 'export function createOrder() {}\n')
  // Attach to a busy queued input while the first attempt runs; withdraw releases attachment.
  const busy = await postInput(app, id, { clientId: 'att-busy', body: 'V5_STEER 保持执行' })
  assert.equal(busy.receipt.effectiveTiming, 'immediate')
  await until(async () => (await getConversation(app, id)).activeAttemptIds.length === 1)
  const queued = await postInput(app, id, {
    clientId: 'att-queued',
    body: '带附件的问题',
    attachmentIds: [attachment.id],
  })
  assert.equal(queued.receipt.effectiveTiming, 'after_turn')
  const linked = services.db.prepare('SELECT input_id, state FROM attachments WHERE id = ?').get(attachment.id)
  assert.equal(linked.input_id, queued.input.id)
  assert.equal(linked.state, 'attached')
  // Referencing an attached attachment from another input is rejected.
  const reuse = await app.inject({
    method: 'POST',
    url: `/api/v1/conversations/${id}/inputs`,
    payload: { clientId: 'att-reuse', body: '重复引用', attachmentIds: [attachment.id], timing: 'after_turn' },
  })
  assert.equal(reuse.statusCode, 409)
  assert.equal(reuse.json().error.code, 'ATTACHMENT_INVALID')
  // Attached-to-undelivered input can be released by PATCH removing attachmentIds.
  const removed = await app.inject({
    method: 'PATCH',
    url: `/api/v1/inputs/${queued.input.id}`,
    payload: { revision: queued.input.revision, attachmentIds: [] },
  })
  assert.equal(removed.statusCode, 200, removed.body)
  let row = services.db.prepare('SELECT input_id, state FROM attachments WHERE id = ?').get(attachment.id)
  assert.equal(row.input_id, null)
  assert.equal(row.state, 'ready')
  // Re-attach and confirm delivered input reference cannot be deleted.
  const again = await app.inject({
    method: 'PATCH',
    url: `/api/v1/inputs/${queued.input.id}`,
    payload: { revision: removed.json().data.input.revision, attachmentIds: [attachment.id] },
  })
  assert.equal(again.statusCode, 200, again.body)
  const active = (await getConversation(app, id)).activeAttemptIds[0]
  await performAction(app, id, {
    action: 'stop_current_run',
    attemptIds: [active],
    expectedConversationRevision: (await getConversation(app, id)).conversation.revision,
  })
  await until(async () => !(await getConversation(app, id)).activeAttemptIds.length)
  // Release the hold so the queued input starts with its attachment, then wait for apply.
  const holdView = await getConversation(app, id)
  await performAction(app, id, { action: 'resume_dispatch', holdId: holdView.activeHoldId! })
  await until(async () => {
    const view = await getConversation(app, id)
    const input = view.inputs.find((item: { id: string }) => item.id === queued.input.id)
    return input?.state === 'applied' ? view : undefined
  })
  const attachedBlocked = await app.inject({ method: 'DELETE', url: `/api/v1/attachments/${attachment.id}` })
  assert.equal(attachedBlocked.statusCode, 409)
  assert.equal(attachedBlocked.json().error.code, 'ATTACHMENT_INVALID')
  // A second unreferenced attachment can be soft-deleted and its content becomes unavailable.
  const second = await upload('temp file', 'temp.txt', 'text/plain')
  const secondId = second.json().data.attachment.id
  const deleted = await app.inject({ method: 'DELETE', url: `/api/v1/attachments/${secondId}` })
  assert.equal(deleted.statusCode, 200, deleted.body)
  assert.equal(deleted.json().data.attachment.state, 'deleted')
  const missing = await app.inject({ method: 'GET', url: `/api/v1/attachments/${secondId}` })
  assert.equal(missing.statusCode, 404)
  const contentGone = await app.inject({ method: 'GET', url: `/api/v1/attachments/${secondId}/content` })
  assert.equal(contentGone.statusCode, 404)
})

test('fault injection: delivery lease expiry requeues claimed, handing_off becomes unknown, steer response loss becomes unknown', async context => {
  const root = makeTempDir('relay-v5-faults-')
  const repo = createTempGitRepo(root)
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const project = await registerRepo(app, repo)
  const created = await createConversation(app, {
    projectId: project.id,
    input: { clientId: 'fault-first', body: 'V5_SLEEP 持续只读调查' },
  })
  const id = created.conversation.id
  await until(async () => (await getConversation(app, id)).activeAttemptIds.length === 1)
  // 1) A claimed lease that expires is returned to the queue (not marked read/delivered).
  const queued = await postInput(app, id, { clientId: 'fault-lease', body: '等待排队的输入' })
  services.db.prepare(
    `UPDATE user_input_queue SET delivery_stage = 'claimed', delivery_generation = delivery_generation + 1,
       lease_owner = 'dead', lease_until = '2000-01-01T00:00:00.000Z', lease_token = 'expired-lease', revision = revision + 1
     WHERE id = ?`,
  ).run(queued.input.id)
  await until(async () => {
    const row = services.db.prepare('SELECT * FROM user_input_queue WHERE id = ?').get(queued.input.id) as any
    return row.delivery_stage === 'idle' && row.state === 'queued'
  })
  // 2) A handing_off lease that expires becomes unknown (never auto re-claimed).
  services.db.prepare(
    `UPDATE user_input_queue SET delivery_stage = 'handing_off', handoff_started_at = '2000-01-01T00:00:00.000Z',
       lease_until = '2000-01-01T00:00:00.000Z', lease_token = 'expired-handoff', revision = revision + 1
     WHERE id = ?`,
  ).run(queued.input.id)
  await until(async () => {
    const report = await getConversation(app, id)
    return report.inputs.find((item: { id: string }) => item.id === queued.input.id)?.state === 'unknown' ? report : undefined
  })
  const afterHandoff = await getConversation(app, id)
  const unknownRow = afterHandoff.inputs.find((item: { id: string }) => item.id === queued.input.id)
  assert.equal(unknownRow.deliveryStage, 'idle')
  assert.match(unknownRow.reason, /租约过期/)
  assert.ok(afterHandoff.items.some((item: { kind: string; sourceId: string | null }) => item.kind === 'recovery' && item.sourceId === queued.input.id))
  // 3) Steer handoff response lost: engine exits; input becomes unknown, never re-queued.
  const activeBeforeSteer = await getConversation(app, id)
  const steer = await postInput(app, id, {
    clientId: 'fault-steer-drop',
    body: 'V5_STEER_DROP 这条插话的响应会丢失',
    timing: 'steer',
    targetAttemptId: activeBeforeSteer.activeAttemptIds[0],
  })
  assert.equal(steer.receipt.effectiveTiming, 'steer')
  await until(async () => {
    const report = await getConversation(app, id)
    const row = report.inputs.find((item: { id: string }) => item.id === steer.input.id)
    return row?.state === 'unknown' ? report : undefined
  })
  const dropped = await getConversation(app, id)
  const steerRow = dropped.inputs.find((item: { id: string }) => item.id === steer.input.id)
  assert.equal(steerRow.state, 'unknown')
  assert.equal(steerRow.deliveryStage, 'idle')
  assert.match(steerRow.reason, /未知/)
  assert.equal(dropped.inputs.find((item: { id: string }) => item.id === steer.input.id).state, 'unknown')
  await until(async () => !(await getConversation(app, id)).activeAttemptIds.length)
})

test('recovery: restart converts pending attempt to interrupted, handing_off input to unknown, reconcile with CAS; cleanup keeps review open', async context => {
  const root = makeTempDir('relay-v5-recovery-')
  const repo = createTempGitRepo(root)
  const first = await createTestApp(root)
  const { app: firstApp, services: firstServices } = first
  const project = await registerRepo(firstApp, repo)
  const created = await createConversation(firstApp, {
    projectId: project.id,
    input: { clientId: 'rec-first', body: '只读调查' },
  })
  const id = created.conversation.id
  await until(async () => (await getConversation(firstApp, id)).attempts[0]?.outcome === 'completed')
  const completed = (await getConversation(firstApp, id)).attempts[0]
  const missionId = completed.runId
    ? (firstServices.db.prepare('SELECT mission_id FROM runs WHERE id = ?').get(completed.runId) as { mission_id: string }).mission_id
    : ''
  await first.close()
  // Simulate a crash by writing an unsettled pending attempt and a handing_off input
  // directly into the persistent database (no live process exists after restart).
  const crashDb = new RelayDatabase(path.join(root, 'data', 'relay.db'))
  try {
    const crashNow = '2026-12-20T00:00:00.000Z'
    crashDb.prepare(
      `UPDATE harness_bindings SET state = 'active' WHERE id = ?`,
    ).run(completed.bindingId)
    crashDb.prepare(
      `INSERT INTO runs(id, mission_id, project_id, task_id, task, task_en, prompt, harness, provider, model, reasoning_effort,
        state, phase, phase_en, branch, worktree, started_at, started_at_en, base_commit, current_activity, current_activity_en,
        last_event, last_event_en, created_at, updated_at, work_conversation_id, current_attempt_id, recovery_state, attempt)
       VALUES ('RUN-CRASH', ?, ?, 'TSK-CRASH', '崩溃尝试', '崩溃尝试', 'prompt', 'PI', '', '', '', 'running', '只读调查中', 'Investigating',
         'matrix/v5/crash', ?, ?, ?, 'abc', '运行中', 'Running', 'Run started', 'Run started', ?, ?, ?, 'ATT-CRASH', 'none', 1)`,
    ).run(
      missionId,
      completed.projectId,
      completed.worktree,
      crashNow,
      crashNow,
      crashNow,
      crashNow,
      id,
    )
    const ledger = new AttemptLedger(crashDb)
    ledger.create({
      id: 'ATT-CRASH',
      runId: 'RUN-CRASH',
      attemptNo: 1,
      conversationId: id,
      memberId: null,
      projectId: completed.projectId,
      bindingId: completed.bindingId,
      harness: 'PI',
      protocol: 'pi-rpc-jsonl',
      engineVersion: '1.7.0-fake',
      configSnapshot: { readOnly: true, contextMode: 'rebuilt' },
      worktree: completed.worktree,
      baseCommit: 'abc',
      leaseOwner: 'dead-worker',
      leaseToken: 'dead-lease',
      leaseUntil: '2099-01-01T00:00:00.000Z',
      startedAt: crashNow,
    })
    crashDb.prepare(
      `INSERT INTO user_input_queue(id, work_conversation_id, client_id, author, body, recipient_json, requested_action,
        requested_timing, effective_timing, state, revision, delivery_stage, delivery_method, handoff_started_at, lease_owner,
        lease_token, created_at, updated_at)
       VALUES ('INP-CRASH', ?, 'crash-client', 'user', '交接边界崩溃', '{"mode":"auto"}', 'ask', 'auto', 'after_turn',
         'queued', 3, 'handing_off', 'native_steer', '2026-12-20T00:00:00.000Z', 'dead-worker', 'dead-lease',
         '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:00.000Z')`,
    ).run(id)
  } finally {
    crashDb.close()
  }
  const second = await createTestApp(root)
  context.after(second.close)
  const { app, services } = second
  await until(async () => {
    const view = await getConversation(app, id)
    return view.attempts.some((item: { id: string }) => item.id === 'ATT-CRASH')
      && view.inputs.find((item: { id: string }) => item.id === 'INP-CRASH')?.state === 'unknown'
      ? view
      : undefined
  })
  const recovered = await getConversation(app, id)
  const attempt = recovered.attempts.find((item: { id: string }) => item.id === 'ATT-CRASH')!
  assert.equal(attempt.outcome, 'failed')
  // The same conversation has a handing_off placeholder, so exit/handoff cannot
  // be confirmed and recovery must be unknown rather than interrupted.
  assert.equal(attempt.recoveryState, 'unknown')
  assert.equal(attempt.recoveryReviewState, 'unreviewed')
  assert.equal(attempt.recoveryRevision, 0)
  assert.ok(recovered.recovery.some((entry: { attempt: { id: string } }) => entry.attempt.id === attempt.id))
  // Queue survived restart as applied (not duplicated or re-run).
  assert.equal(recovered.inputs.find((item: { clientId: string }) => item.clientId === 'rec-first').state, 'applied')
  const thirdApp = app
  const crashInput = recovered.inputs.find((item: { id: string }) => item.id === 'INP-CRASH')!
  assert.equal(crashInput.state, 'unknown')
  assert.equal(crashInput.deliveryStage, 'idle')
  // Reconcile committing requires note or evidenceRefs; revision CAS; only once.
  const missingEvidence = await thirdApp.inject({
    method: 'POST',
    url: '/api/v1/inputs/INP-CRASH/reconcile',
    payload: { revision: crashInput.revision, outcome: 'canceled' },
  })
  assert.equal(missingEvidence.statusCode, 400)
  const staleReconcile = await thirdApp.inject({
    method: 'POST',
    url: '/api/v1/inputs/INP-CRASH/reconcile',
    payload: { revision: crashInput.revision - 1, outcome: 'canceled', note: '核对公开记录' },
  })
  assert.equal(staleReconcile.statusCode, 409)
  const reconcile = await thirdApp.inject({
    method: 'POST',
    url: '/api/v1/inputs/INP-CRASH/reconcile',
    payload: { revision: crashInput.revision, outcome: 'canceled', note: '核对公开记录后确认未生效', evidenceRefs: ['items/1'] },
  })
  assert.equal(reconcile.statusCode, 200, reconcile.body)
  assert.equal(reconcile.json().data.input.state, 'canceled')
  assert.equal(reconcile.json().data.input.revision, crashInput.revision + 1)
  assert.equal(reconcile.json().data.record.kind, 'input_reconcile')
  const secondReconcile = await thirdApp.inject({
    method: 'POST',
    url: '/api/v1/inputs/INP-CRASH/reconcile',
    payload: { revision: crashInput.revision + 1, outcome: 'applied', note: '再次改写' },
  })
  assert.equal(secondReconcile.statusCode, 409)
  // Reconcile attempt recovery: cleanup_required keeps it reviewable, then resolved.
  const staleRecovery = await performAction(thirdApp, id, {
    action: 'reconcile_recovery',
    attemptId: attempt.id,
    expectedRecoveryRevision: 99,
    finding: 'no_side_effect',
    evidenceRefs: ['log:v5'],
  })
  assert.equal(staleRecovery.statusCode, 409)
  const firstReview = await performAction(thirdApp, id, {
    action: 'reconcile_recovery',
    attemptId: attempt.id,
    expectedRecoveryRevision: 0,
    finding: 'cleanup_required',
    note: '需要检查隔离工作树残留',
    evidenceRefs: ['log:v5'],
  })
  assert.equal(firstReview.statusCode, 200, firstReview.body)
  assert.equal(firstReview.json().data.attempt.recoveryReviewState, 'cleanup_required')
  assert.equal(firstReview.json().data.attempt.recoveryRevision, 1)
  assert.equal(firstReview.json().data.attempt.recoveryState, 'unknown')
  const secondReview = await performAction(thirdApp, id, {
    action: 'reconcile_recovery',
    attemptId: attempt.id,
    expectedRecoveryRevision: 1,
    finding: 'changes_preserved',
    note: '清理完成，保留旧记录不自动重试',
  })
  assert.equal(secondReview.statusCode, 200, secondReview.body)
  assert.equal(secondReview.json().data.attempt.recoveryReviewState, 'resolved')
  assert.equal(secondReview.json().data.attempt.recoveryRevision, 2)
  const thirdReview = await performAction(thirdApp, id, {
    action: 'reconcile_recovery',
    attemptId: attempt.id,
    expectedRecoveryRevision: 2,
    finding: 'no_side_effect',
    note: '已完成后再改',
  })
  assert.equal(thirdReview.statusCode, 409)
  const records = services.db.prepare("SELECT * FROM reconciliation_records WHERE kind = 'attempt_recovery'").all()
  assert.equal(records.length, 2)
  // Old callback fence after recovery is rejected and cannot overwrite attempt evidence.
  assert.throws(
    () => new AttemptLedger(services.db).settle(attempt.id, { outcome: 'completed', fence: { generation: 1, leaseToken: 'stale' } }),
    /VERSION_CONFLICT|租约已过期/,
  )
})

test('A17: concept answers use no tools, plan-only action is isolated, and the next turn does not inherit plan mode', async context => {
  const root = makeTempDir('relay-v5-a17-dialogue-')
  const repo = createTempGitRepo(root)
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true })
  fs.writeFileSync(path.join(repo, 'src', 'orders.ts'), 'export function createOrder() {\n  return 1\n}\n', 'utf8')
  const traceFile = enableFakePiTrace(root, context)
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const project = await registerRepo(app, repo)
  const created = await createConversation(app, {
    projectId: project.id,
    input: {
      clientId: 'a17-concept',
      body: '请直接回答：什么是幂等？',
      requestedAction: 'ask',
    },
  })
  assert.equal(created.receipt.requestedAction, 'ask')
  const id = created.conversation.id
  await until(async () => {
    const view = await getConversation(app, id)
    return view.attempts[0]?.outcome === 'completed' && !view.activeAttemptIds.length ? view : undefined
  })
  const afterConcept = await getConversation(app, id)
  const conceptAttempt = afterConcept.attempts[0]
  assert.equal(conceptAttempt.configSnapshot.turnMode, 'answer')
  assert.equal(conceptAttempt.configSnapshot.toolMode, 'none')
  assert.equal(afterConcept.items.some((item: { kind: string }) => item.kind === 'activity'), false)
  const conceptReply = afterConcept.items.find(
    (item: { sourceType: string; sourceId: string }) =>
      item.sourceType === 'attempt_reply' && item.sourceId === conceptAttempt.id,
  )
  assert.ok(conceptReply)
  assert.doesNotMatch(conceptReply.body, /已读取仓库文件/)
  const conceptTrace = readFakePiTrace(traceFile).find((entry) => entry.prompt.includes('请直接回答：什么是幂等'))
  assert.ok(conceptTrace)
  assert.ok(conceptTrace.args.includes('--no-tools'))
  assert.equal(fs.existsSync(path.join(repo, 'v5-change.txt')), false)

  await postInput(app, id, {
    clientId: 'a17-after-concept',
    body: 'V5_FILE_MARKER 查一下 src/orders.ts 的 createOrder',
  })
  await until(async () => {
    const view = await getConversation(app, id)
    return view.attempts.length === 2 && !view.activeAttemptIds.length ? view : undefined
  })
  const afterInvestigation = await getConversation(app, id)
  const investigationAttempt = afterInvestigation.attempts.find(
    (attempt: { id: string }) => attempt.id !== conceptAttempt.id,
  )
  assert.equal(investigationAttempt.configSnapshot.turnMode, 'investigate')
  assert.equal(investigationAttempt.configSnapshot.toolMode, 'readonly')
  assert.ok(afterInvestigation.items.some((item: { kind: string }) => item.kind === 'activity'))
  const investigationTrace = readFakePiTrace(traceFile).find((entry) => entry.prompt.includes('V5_FILE_MARKER 查一下'))
  assert.ok(investigationTrace)
  assert.equal(investigationTrace.args.includes('--no-tools'), false)

  const planOnly = await postInput(app, id, {
    clientId: 'a17-plan-only',
    body: 'V5_PLAN_MARKER 先别改，只做方案：为 createOrder 增加幂等',
  })
  assert.equal(planOnly.receipt.requestedAction, 'plan')
  await until(async () => {
    const view = await getConversation(app, id)
    return view.attempts.length === 3 && view.plan && !view.activeAttemptIds.length ? view : undefined
  })
  const afterPlanOnly = await getConversation(app, id)
  const planAttempt = afterPlanOnly.attempts.find(
    (attempt: { configSnapshot: Record<string, unknown> }) => attempt.configSnapshot.turnMode === 'plan',
  )
  assert.ok(planAttempt)
  assert.equal(planAttempt.configSnapshot.readOnly, true)
  assert.equal(afterPlanOnly.plan.state, 'proposed')
  assert.equal(afterPlanOnly.plan.authorized, false)
  assert.equal(
    afterPlanOnly.attempts.some((attempt: { configSnapshot: Record<string, unknown> }) => attempt.configSnapshot.turnMode === 'execute'),
    false,
  )
  assert.equal(fs.existsSync(path.join(repo, 'v5-change.txt')), false)
  const planTrace = readFakePiTrace(traceFile).find((entry) => entry.prompt.includes('V5_PLAN_MARKER 先别改'))
  assert.ok(planTrace)
  assert.match(planTrace.prompt, /方案输出要求/)

  const afterPlanInput = await postInput(app, id, {
    clientId: 'a17-after-plan',
    body: 'V5_FILE_MARKER 继续查一下 src/orders.ts',
  })
  assert.equal(afterPlanInput.receipt.requestedAction, 'ask')
  await until(async () => {
    const view = await getConversation(app, id)
    return view.attempts.length === 4 && !view.activeAttemptIds.length ? view : undefined
  })
  const afterPlan = await getConversation(app, id)
  const nextAttempt = afterPlan.attempts.find(
    (attempt: { id: string; configSnapshot: Record<string, unknown> }) =>
      attempt.id !== planAttempt.id &&
      attempt.configSnapshot.turnMode === 'investigate' &&
      !['answer', 'plan'].includes(String(attempt.configSnapshot.turnMode)),
  )
  assert.ok(nextAttempt)
  assert.equal(afterPlan.plan.state, 'proposed')
  assert.equal(afterPlan.plan.authorized, false)
  const nextTrace = readFakePiTrace(traceFile).find((entry) => entry.prompt.includes('继续查一下 src/orders.ts'))
  assert.ok(nextTrace)
  assert.doesNotMatch(nextTrace.prompt, /方案输出要求/)
  assert.equal(services.db.prepare('SELECT COUNT(*) AS count FROM conversation_plan_authorizations WHERE work_conversation_id = ?').get(id).count, 0)
})

test('A17: rebuilt prompt, public summary and attachments exclude withdrawn, queued and other-member content', async context => {
  const root = makeTempDir('relay-v5-a17-context-')
  const webRepo = createTempGitRepo(root, 'web')
  const ordersRepo = createTempGitRepo(root, 'orders')
  const traceFile = enableFakePiTrace(root, context)
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app } = instance
  const webProject = await registerRepo(app, webRepo, 'WEB')
  const ordersProject = await registerRepo(app, ordersRepo, 'ORDERS')
  const created = await createConversation(app, {
    projectIds: [webProject.id, ordersProject.id],
    title: 'A17 上下文隔离',
  })
  const id = created.conversation.id
  let view = await getConversation(app, id)
  const webMember = view.members.find((member: { projectId: string }) => member.projectId === webProject.id)
  const ordersMember = view.members.find((member: { projectId: string }) => member.projectId === ordersProject.id)
  assert.ok(webMember && ordersMember)

  await postInput(app, id, {
    clientId: 'a17-orders-first',
    body: '先读取订单仓库',
    recipient: { mode: 'member', memberId: ordersMember.id },
    timing: 'after_turn',
  })
  await until(async () => {
    const current = await getConversation(app, id)
    return current.attempts.length === 1 && !current.activeAttemptIds.length ? current : undefined
  })
  const otherMessage = await postInput(app, id, {
    clientId: 'a17-other-message',
    body: 'OTHER_MEMBER_PRIVATE_NOTE 仅供订单成员',
    requestedAction: 'message',
    recipient: { mode: 'member', memberId: ordersMember.id },
  })
  assert.equal(otherMessage.input.state, 'queued')
  await postInput(app, id, {
    clientId: 'a17-orders-second',
    body: '继续读取订单仓库',
    recipient: { mode: 'member', memberId: ordersMember.id },
    timing: 'after_turn',
  })
  await until(async () => {
    const current = await getConversation(app, id)
    const message = current.inputs.find((item: { id: string }) => item.id === otherMessage.input.id)
    return current.attempts.length === 2 && !current.activeAttemptIds.length && message?.state === 'applied'
      ? current
      : undefined
  })
  view = await getConversation(app, id)
  const pause = await performAction(app, id, { action: 'pause_dispatch', reason: 'A17 暂缓排队验证' })
  assert.equal(pause.statusCode, 200, pause.body)
  const holdId = pause.json().data.holdId

  const a = await postInput(app, id, {
    clientId: 'a17-a',
    body: 'A_VISIBLE_MARKER V5_SLEEP 调查 src/a.ts',
    recipient: { mode: 'member', memberId: webMember.id },
  })
  const bAttachment = await uploadAttachment(app, id, 'B_ATTACHMENT_SECRET', 'b-secret.txt')
  const b = await postInput(app, id, {
    clientId: 'a17-b',
    body: 'B_WITHDRAWN_SECRET 不应进入任何提示词',
    recipient: { mode: 'member', memberId: webMember.id },
    attachmentIds: [bAttachment.id],
  })
  const cAttachment = await uploadAttachment(app, id, 'C_ATTACHMENT_SECRET', 'c-secret.txt')
  const c = await postInput(app, id, {
    clientId: 'a17-c',
    body: 'C_QUEUED_SECRET 恢复后仍待发',
    recipient: { mode: 'member', memberId: webMember.id },
    attachmentIds: [cAttachment.id],
  })
  assert.equal(a.receipt.effectiveTiming, 'immediate')
  assert.equal(b.receipt.effectiveTiming, 'after_turn')
  assert.equal(c.receipt.effectiveTiming, 'after_turn')
  const withdrawn = await app.inject({
    method: 'DELETE',
    url: `/api/v1/inputs/${b.input.id}`,
    payload: { revision: b.input.revision },
  })
  assert.equal(withdrawn.statusCode, 200, withdrawn.body)
  assert.equal(withdrawn.json().data.input.state, 'canceled')
  const released = await app.inject({ method: 'GET', url: `/api/v1/attachments/${bAttachment.id}` })
  assert.equal(released.statusCode, 200, released.body)
  assert.equal(released.json().data.attachment.state, 'ready')
  assert.equal(released.json().data.attachment.inputId, null)

  const resumed = await performAction(app, id, { action: 'resume_dispatch', holdId })
  assert.equal(resumed.statusCode, 200, resumed.body)
  await until(async () => {
    const current = await getConversation(app, id)
    const inputA = current.inputs.find((item: { id: string }) => item.id === a.input.id)
    const trace = readFakePiTrace(traceFile)
    return inputA?.state === 'applied' && trace.some((entry) => entry.prompt.includes('A_VISIBLE_MARKER'))
      ? current
      : undefined
  })
  const running = await getConversation(app, id)
  const inputA = running.inputs.find((item: { id: string }) => item.id === a.input.id)
  const inputB = running.inputs.find((item: { id: string }) => item.id === b.input.id)
  const inputC = running.inputs.find((item: { id: string }) => item.id === c.input.id)
  assert.equal(inputA.state, 'applied')
  assert.equal(inputB.state, 'canceled')
  assert.equal(inputC.state, 'queued')
  const promptA = readFakePiTrace(traceFile).find((entry) => entry.prompt.includes('A_VISIBLE_MARKER'))!.prompt
  assert.match(promptA, /A_VISIBLE_MARKER/)
  assert.doesNotMatch(promptA, /B_WITHDRAWN_SECRET|C_QUEUED_SECRET|OTHER_MEMBER_PRIVATE_NOTE|b-secret\.txt|c-secret\.txt/)
  assert.match(promptA, /上下文由 Matrix 重建/)
  const attemptA = running.attempts.find(
    (attempt: { configSnapshot: Record<string, unknown>; outcome: string }) =>
      attempt.outcome === 'pending' && attempt.configSnapshot.contextMode === 'rebuilt',
  )
  assert.ok(attemptA)
  const summaryItem = running.items.find(
    (item: { sourceType: string; sourceId: string }) =>
      item.sourceType === 'attempt_context' && item.sourceId === attemptA.id,
  )
  assert.ok(summaryItem)
  assert.doesNotMatch(summaryItem.body ?? '', /B_WITHDRAWN_SECRET|C_QUEUED_SECRET|OTHER_MEMBER_PRIVATE_NOTE/)
})

test('A17/A18: queued modify cannot replace an authorized target, and pending read-only follow-up runs before the next plan step', async context => {
  const root = makeTempDir('relay-v5-a17-priority-')
  const repo = createTempGitRepo(root)
  const traceFile = enableFakePiTrace(root, context)
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app } = instance
  const project = await registerRepo(app, repo)

  const frozen = await createConversation(app, {
    projectId: project.id,
    input: {
      clientId: 'a17-frozen',
      body: 'V5_PLAN_EXEC_SLOW 帮我实现慢速写入',
    },
  })
  const frozenId = frozen.conversation.id
  await until(async () => {
    const view = await getConversation(app, frozenId)
    return view.plan && view.plan.state === 'proposed' && !view.activeAttemptIds.length ? view : undefined
  })
  const frozenPlan = (await getConversation(app, frozenId)).plan
  const auth = await performAction(app, frozenId, {
    action: 'authorize',
    digest: frozenPlan.digest,
    planId: frozenPlan.id,
    planVersion: frozenPlan.version,
  })
  assert.equal(auth.statusCode, 200, auth.body)
  await until(async () => {
    const view = await getConversation(app, frozenId)
    return view.activeAttemptIds.length === 1 ? view : undefined
  })
  const activeBefore = await getConversation(app, frozenId)
  const activeId = activeBefore.activeAttemptIds[0]
  const activeAttempt = activeBefore.attempts.find((attempt: { id: string }) => attempt.id === activeId)
  assert.equal(activeAttempt.configSnapshot.planId, frozenPlan.id)
  assert.equal(activeAttempt.configSnapshot.readOnly, false)
  const queuedModify = await postInput(app, frozenId, {
    clientId: 'a17-late-modify',
    body: 'LATE_UNDELIVERED_MODIFY 改成另一个执行目标',
  })
  assert.equal(queuedModify.input.state, 'queued')
  await delay(120)
  const afterModify = await getConversation(app, frozenId)
  assert.deepEqual(afterModify.activeAttemptIds, [activeId])
  assert.equal(afterModify.plan.id, frozenPlan.id)
  assert.equal(afterModify.plan.state, 'executing')
  assert.equal(afterModify.attempts.filter((attempt: { configSnapshot: Record<string, unknown> }) => attempt.configSnapshot.planId === frozenPlan.id).length, 1)
  const executionTrace = await until(() =>
    readFakePiTrace(traceFile).find((entry) => entry.prompt.includes('已授权执行步骤')),
  )
  assert.ok(executionTrace)
  assert.doesNotMatch(executionTrace.prompt, /LATE_UNDELIVERED_MODIFY/)
  const stop = await performAction(app, frozenId, {
    action: 'stop_current_run',
    attemptIds: [activeId],
    expectedConversationRevision: afterModify.conversation.revision,
  })
  assert.equal(stop.statusCode, 200, stop.body)
  await until(async () => !(await getConversation(app, frozenId)).activeAttemptIds.length)

  const priority = await createConversation(app, {
    projectId: project.id,
    input: {
      clientId: 'a18-priority-plan',
      body: 'V5_PLAN_SAME_REPO_TWO 帮我实现两步',
    },
  })
  const priorityId = priority.conversation.id
  await until(async () => {
    const view = await getConversation(app, priorityId)
    return view.plan && view.plan.state === 'proposed' && !view.activeAttemptIds.length ? view : undefined
  })
  const priorityPlan = (await getConversation(app, priorityId)).plan
  const priorityAuth = await performAction(app, priorityId, {
    action: 'authorize',
    digest: priorityPlan.digest,
    planId: priorityPlan.id,
    planVersion: priorityPlan.version,
  })
  assert.equal(priorityAuth.statusCode, 200, priorityAuth.body)
  await until(async () => {
    const view = await getConversation(app, priorityId)
    return view.activeAttemptIds.length === 1 ? view : undefined
  })
  const firstRunning = await getConversation(app, priorityId)
  const firstAttempt = firstRunning.attempts.find((attempt: { outcome: string }) => attempt.outcome === 'pending')
  assert.equal(firstAttempt.configSnapshot.turnMode, 'execute')
  const followUp = await postInput(app, priorityId, {
    clientId: 'a18-pending-followup',
    body: 'FOLLOWUP_BEFORE_SECOND V5_SLEEP 只读追问应先处理',
    requestedAction: 'investigate',
    timing: 'after_turn',
  })
  assert.equal(followUp.input.state, 'queued')
  await until(async () => {
    const view = await getConversation(app, priorityId)
    const followUpAttempt = view.attempts.find(
      (attempt: { configSnapshot: Record<string, unknown>; outcome: string }) =>
        attempt.configSnapshot.turnMode === 'investigate' && attempt.outcome === 'pending',
    )
    return followUpAttempt ? view : undefined
  })
  const prioritized = await getConversation(app, priorityId)
  const executeAttempts = prioritized.attempts.filter(
    (attempt: { configSnapshot: Record<string, unknown> }) => attempt.configSnapshot.turnMode === 'execute',
  )
  assert.equal(executeAttempts.length, 1)
  assert.equal(prioritized.plan.steps.find((step: { title: string }) => step.title === 'WEB 第二步').state, 'pending')
  const followUpTrace = await until(() =>
    readFakePiTrace(traceFile).find((entry) => entry.prompt.includes('FOLLOWUP_BEFORE_SECOND')),
  )
  assert.ok(followUpTrace)
  const cancel = await performAction(app, priorityId, {
    action: 'cancel',
    confirm: true,
    expectedConversationRevision: prioritized.conversation.revision,
  })
  assert.equal(cancel.statusCode, 200, cancel.body)
  await until(async () => !(await getConversation(app, priorityId)).activeAttemptIds.length)
})

test('A14: legacy claim rejects idle missions with pending joint testing, leaves legacy writable, then succeeds after capability is satisfied', async context => {
  const root = makeTempDir('relay-v5-a14-')
  const repo = createTempGitRepo(root)
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const project = await registerRepo(app, repo)
  const createMission = await app.inject({
    method: 'POST',
    url: '/api/v1/missions',
    payload: { name: '待联调旧任务', owner: 'Operator', projectIds: [project.id], brief: '验证能力门槛' },
  })
  assert.equal(createMission.statusCode, 201, createMission.body)
  const mission = createMission.json().data.mission
  const now = new Date().toISOString()
  services.db
    .prepare(
      `INSERT INTO joint_test_attempts(id, mission_id, revision, attempt, state, created_at, updated_at)
       VALUES ('JTA-A14', ?, 'rev-a14', 1, 'unknown', ?, ?)`,
    )
    .run(mission.id, now, now)
  const beforeClaim = services.db.prepare('SELECT updated_at FROM missions WHERE id = ?').get(mission.id) as { updated_at: string }
  const claimUrl = `/api/v1/legacy-missions/${mission.id}/claim`
  const rejected = await app.inject({
    method: 'POST',
    url: claimUrl,
    headers: { 'idempotency-key': 'a14-rejected' },
    payload: { expectedUpdatedAt: beforeClaim.updated_at },
  })
  assert.equal(rejected.statusCode, 422, rejected.body)
  assert.equal(rejected.json().error.code, 'CAPABILITY_UNSUPPORTED')
  assert.ok(rejected.json().error.details.missingCapabilities.includes('joint_testing'))
  assert.equal(services.db.prepare('SELECT COUNT(*) AS count FROM mission_links WHERE mission_id = ?').get(mission.id).count, 0)
  assert.equal(
    services.db.prepare('SELECT owner FROM missions WHERE id = ?').get(mission.id)?.owner,
    mission.owner,
  )
  const legacyPatch = await app.inject({
    method: 'PATCH',
    url: `/api/v1/missions/${mission.id}`,
    payload: { brief: '拒绝接手后旧流程仍可继续' },
  })
  assert.equal(legacyPatch.statusCode, 200, legacyPatch.body)
  services.db
    .prepare(
      `INSERT INTO joint_test_attempts(id, mission_id, revision, attempt, state, created_at, updated_at)
       VALUES ('JTA-A14-PASS', ?, 'rev-a14', 2, 'passed', ?, ?)`,
    )
    .run(mission.id, now, new Date().toISOString())
  const afterPatch = services.db.prepare('SELECT updated_at FROM missions WHERE id = ?').get(mission.id) as { updated_at: string }
  const claimed = await app.inject({
    method: 'POST',
    url: claimUrl,
    headers: { 'idempotency-key': 'a14-claimed' },
    payload: { expectedUpdatedAt: afterPatch.updated_at },
  })
  assert.equal(claimed.statusCode, 200, claimed.body)
  const links = services.db.prepare('SELECT owner, work_conversation_id FROM mission_links WHERE mission_id = ?').all(mission.id)
  assert.equal(links.length, 1)
  assert.equal(links[0].owner, 'v5')
  assert.equal(links[0].work_conversation_id, claimed.json().data.conversation.id)
  assert.equal(
    services.db.prepare('SELECT COUNT(*) AS count FROM conversation_plan_authorizations WHERE work_conversation_id = ?').get(claimed.json().data.conversation.id).count,
    0,
  )
})

test('A19: invalid dependencies are rejected and same-repo steps remain strictly serial', async context => {
  const root = makeTempDir('relay-v5-a19-deps-')
  const repo = createTempGitRepo(root)
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const project = await registerRepo(app, repo)
  const invalid = await createConversation(app, {
    projectId: project.id,
    input: { clientId: 'a19-invalid-missing', body: 'V5_PLAN_INVALID_MISSING 帮我修一下', requestedAction: 'modify' },
  })
  const invalidId = invalid.conversation.id
  await until(async () => {
    const view = await getConversation(app, invalidId)
    return view.attempts[0]?.outcome === 'completed' && !view.activeAttemptIds.length ? view : undefined
  })
  const afterMissing = await getConversation(app, invalidId)
  assert.equal(afterMissing.plan, null)
  assert.ok(afterMissing.items.some((item: { sourceType: string }) => item.sourceType === 'plan_rejected'))
  await postInput(app, invalidId, {
    clientId: 'a19-invalid-cycle',
    body: 'V5_PLAN_INVALID_CYCLE 只做方案',
    requestedAction: 'plan',
  })
  await until(async () => {
    const view = await getConversation(app, invalidId)
    return view.attempts.length === 2 && !view.activeAttemptIds.length ? view : undefined
  })
  const afterCycle = await getConversation(app, invalidId)
  assert.equal(afterCycle.plan, null)
  assert.equal(afterCycle.items.filter((item: { sourceType: string }) => item.sourceType === 'plan_rejected').length, 2)
  assert.equal(services.db.prepare('SELECT COUNT(*) AS count FROM conversation_plan_authorizations WHERE work_conversation_id = ?').get(invalidId).count, 0)

  const serial = await createConversation(app, {
    projectId: project.id,
    input: { clientId: 'a19-same-repo', body: 'V5_PLAN_SAME_REPO_TWO 帮我实现两步' },
  })
  const serialId = serial.conversation.id
  await until(async () => {
    const view = await getConversation(app, serialId)
    return view.plan && view.plan.state === 'proposed' && !view.activeAttemptIds.length ? view : undefined
  })
  const plan = (await getConversation(app, serialId)).plan
  const authorized = await performAction(app, serialId, {
    action: 'authorize',
    digest: plan.digest,
    planId: plan.id,
    planVersion: plan.version,
  })
  assert.equal(authorized.statusCode, 200, authorized.body)
  await until(async () => {
    const view = await getConversation(app, serialId)
    return view.plan.state === 'implemented' && !view.activeAttemptIds.length ? view : undefined
  })
  const done = await getConversation(app, serialId)
  const executeAttempts = done.attempts
    .filter((attempt: { configSnapshot: Record<string, unknown> }) => attempt.configSnapshot.turnMode === 'execute')
    .sort((left: { startedAt: string }, right: { startedAt: string }) => left.startedAt.localeCompare(right.startedAt))
  assert.equal(executeAttempts.length, 2)
  assert.equal(executeAttempts[0].projectId, executeAttempts[1].projectId)
  assert.ok(Date.parse(executeAttempts[0].endedAt) <= Date.parse(executeAttempts[1].startedAt))
  assert.equal(new Set(executeAttempts.map((attempt: { configSnapshot: Record<string, unknown> }) => attempt.configSnapshot.stepId)).size, 2)
  assert.ok(done.plan.steps.every((step: { state: string }) => step.state === 'done'))
})

test('A19: ORDERS and WEB overlap, PAY waits for delivered contract and only performs a read-only check', async context => {
  const root = makeTempDir('relay-v5-a19-three-')
  const ordersRepo = createTempGitRepo(root, 'orders')
  const webRepo = createTempGitRepo(root, 'web')
  const payRepo = createTempGitRepo(root, 'pay')
  const traceFile = enableFakePiTrace(root, context)
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const orders = await registerRepo(app, ordersRepo, 'ORDERS')
  const web = await registerRepo(app, webRepo, 'WEB')
  const pay = await registerRepo(app, payRepo, 'PAY')
  const created = await createConversation(app, {
    projectIds: [orders.id, web.id, pay.id],
    title: 'A19 三仓并行',
    input: { clientId: 'a19-three', body: 'V5_PLAN_THREE 帮我实现三仓协作', requestedAction: 'plan' },
  })
  const id = created.conversation.id
  await until(async () => {
    const view = await getConversation(app, id)
    return view.plan && view.plan.state === 'proposed' && !view.activeAttemptIds.length ? view : undefined
  })
  const proposed = await getConversation(app, id)
  const missionId = proposed.missions[0].missionId
  const interfaceRow = services.db
    .prepare('SELECT * FROM mission_interfaces WHERE plan_id = ?')
    .get(proposed.plan.id) as { id: string; state: string; version: number; contract_content: string; contract_checksum: string }
  assert.ok(interfaceRow)
  assert.equal(interfaceRow.state, 'proposed')
  assert.equal(interfaceRow.version, 1)
  assert.equal(interfaceRow.contract_checksum, sha256Hex(interfaceRow.contract_content))
  const authorized = await performAction(app, id, {
    action: 'authorize',
    digest: proposed.plan.digest,
    planId: proposed.plan.id,
    planVersion: proposed.plan.version,
  })
  assert.equal(authorized.statusCode, 200, authorized.body)
  await until(async () => {
    const view = await getConversation(app, id)
    const activeProjects = new Set(
      view.attempts
        .filter((attempt: { outcome: string }) => attempt.outcome === 'pending')
        .map((attempt: { projectId: string }) => attempt.projectId),
    )
    return activeProjects.has(orders.id) && activeProjects.has(web.id) ? view : undefined
  })
  const overlapping = await getConversation(app, id)
  assert.equal(
    overlapping.attempts.some(
      (attempt: { outcome: string; projectId: string }) =>
        attempt.outcome === 'pending' && attempt.projectId === pay.id,
    ),
    false,
  )
  await until(async () => {
    const view = await getConversation(app, id)
    return view.plan.state === 'implemented' && !view.activeAttemptIds.length ? view : undefined
  })
  const done = await getConversation(app, id)
  const byProject = (projectId: string) =>
    done.attempts.find(
      (attempt: { projectId: string; configSnapshot: Record<string, unknown> }) =>
        attempt.projectId === projectId && attempt.configSnapshot.turnMode === 'execute',
    )
  const ordersAttempt = byProject(orders.id)
  const webAttempt = byProject(web.id)
  const payAttempt = byProject(pay.id)
  assert.ok(ordersAttempt && webAttempt && payAttempt)
  assert.ok(Date.parse(ordersAttempt.startedAt) < Date.parse(webAttempt.endedAt))
  assert.ok(Date.parse(webAttempt.startedAt) < Date.parse(ordersAttempt.endedAt))
  assert.ok(Date.parse(payAttempt.startedAt) >= Date.parse(ordersAttempt.endedAt))
  assert.equal(payAttempt.configSnapshot.readOnly, true)
  assert.equal(payAttempt.configSnapshot.access, 'read')
  assert.equal(ordersAttempt.configSnapshot.readOnly, false)
  assert.equal(webAttempt.configSnapshot.readOnly, false)
  const delivered = services.db
    .prepare(
      `SELECT state, version, provider_step_id, consumer_step_id,
              delivered_attempt_id, verified_attempt_id, delivery_evidence
       FROM mission_interfaces WHERE id = ?`,
    )
    .get(interfaceRow.id) as {
      state: string
      version: number
      provider_step_id: string | null
      consumer_step_id: string | null
      delivered_attempt_id: string | null
      verified_attempt_id: string | null
      delivery_evidence: string
    }
  const ordersStep = done.plan.steps.find((step: { projectCode: string }) => step.projectCode === 'ORDERS')
  const payStep = done.plan.steps.find((step: { projectCode: string }) => step.projectCode === 'PAY')
  assert.equal(delivered.state, 'verified')
  assert.equal(delivered.version, 1)
  assert.equal(delivered.provider_step_id, ordersStep.id)
  assert.equal(delivered.consumer_step_id, payStep.id)
  assert.equal(delivered.delivered_attempt_id, ordersAttempt.id)
  assert.equal(delivered.verified_attempt_id, payAttempt.id)
  assert.match(delivered.delivery_evidence, /fake-pi: modified v5-change\.txt/)
  const verification = services.db
    .prepare(
      `SELECT state, plan_id, subject, checks_json, summary FROM mission_verifications
       WHERE mission_id = ? AND scope = 'interface' AND subject = ? ORDER BY rowid DESC LIMIT 1`,
    )
    .get(missionId, interfaceRow.id) as {
      state: string
      plan_id: string
      subject: string
      checks_json: string
      summary: string
    }
  assert.equal(verification.state, 'passed')
  assert.equal(verification.plan_id, proposed.plan.id)
  const checks = JSON.parse(verification.checks_json) as Array<{ label: string; state: string; detail: string }>
  assert.deepEqual(
    checks.map((check) => check.label),
    ['契约修订', '提供方步骤', '消费步骤', '核对证据'],
  )
  assert.ok(checks.every((check) => check.state === 'passed'))
  assert.match(checks.find((check) => check.label === '核对证据')!.detail, /verified src\/orders\.ts/)
  assert.match(verification.summary, /已核对契约 v1/)
  assert.equal(fs.existsSync(path.join(payAttempt.worktree, 'v5-change.txt')), false)
  assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: payAttempt.worktree, encoding: 'utf8' }).trim(), '')
  assert.equal(fs.existsSync(path.join(payRepo, 'v5-change.txt')), false)
  const ordersTrace = readFakePiTrace(traceFile).find(
    (entry) => entry.prompt.includes('role=provider') && entry.prompt.includes('ORDERS'),
  )
  assert.ok(ordersTrace)
  assert.match(ordersTrace.prompt, /v5-contract-delivery/)
  const payTrace = readFakePiTrace(traceFile).find(
    (entry) => entry.prompt.includes('已授权只读核对步骤') && entry.prompt.includes('PAY'),
  )
  assert.ok(payTrace)
  assert.match(payTrace.prompt, /role=consumer/)
  assert.match(payTrace.prompt, /v5-contract-verification/)
  assert.doesNotMatch(payTrace.prompt, /已授权执行步骤/)
  const journal = services.conversations.journal.listItems(id, { limit: 200 }).items
  const planItem = journal.filter((item) => item.sourceType === 'plan_proposal' && item.sourceId === proposed.plan.id).at(-1)
  assert.equal(planItem?.payload.digest, done.plan.digest)
  const projectedContract = (planItem?.payload.contracts as Array<Record<string, unknown>>)[0]
  assert.equal(projectedContract.state, 'verified')
  assert.equal(projectedContract.deliveredAttemptId, ordersAttempt.id)
  assert.equal(projectedContract.verifiedAttemptId, payAttempt.id)
  assert.ok(journal.some((item) => item.sourceType === 'contract_delivery' && item.sourceId === interfaceRow.id))
  assert.ok(journal.some((item) => item.sourceType === 'contract_verification' && item.sourceId === interfaceRow.id))
})

test('A19: stale contract version blocks PAY until a newly authorized revision allows only a read-only check', async context => {
  const root = makeTempDir('relay-v5-a19-revision-')
  const ordersRepo = createTempGitRepo(root, 'orders')
  const webRepo = createTempGitRepo(root, 'web')
  const payRepo = createTempGitRepo(root, 'pay')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const orders = await registerRepo(app, ordersRepo, 'ORDERS')
  const web = await registerRepo(app, webRepo, 'WEB')
  const pay = await registerRepo(app, payRepo, 'PAY')
  const created = await createConversation(app, {
    projectIds: [orders.id, web.id, pay.id],
    title: 'A19 契约修订',
    input: { clientId: 'a19-revision', body: 'V5_PLAN_THREE 帮我实现三仓协作', requestedAction: 'plan' },
  })
  const id = created.conversation.id
  await until(async () => {
    const view = await getConversation(app, id)
    return view.plan && view.plan.state === 'proposed' && !view.activeAttemptIds.length ? view : undefined
  })
  const proposed = await getConversation(app, id)
  const missionId = proposed.missions[0].missionId
  const oldInterface = services.db
    .prepare('SELECT id FROM mission_interfaces WHERE plan_id = ?')
    .get(proposed.plan.id) as { id: string }
  assert.ok(oldInterface)
  const authorized = await performAction(app, id, {
    action: 'authorize',
    digest: proposed.plan.digest,
    planId: proposed.plan.id,
    planVersion: proposed.plan.version,
  })
  assert.equal(authorized.statusCode, 200, authorized.body)
  const newContent = 'POST /orders returns orderId and idempotencyKey (v2).'
  services.db
    .prepare('UPDATE mission_interfaces SET version = 2, contract_content = ?, contract_checksum = ?, updated_at = ? WHERE id = ?')
    .run(newContent, sha256Hex(newContent), new Date().toISOString(), oldInterface.id)
  await until(async () => {
    const view = await getConversation(app, id)
    return view.plan.state === 'blocked' && !view.activeAttemptIds.length ? view : undefined
  })
  const blocked = await getConversation(app, id)
  const payStep = blocked.plan.steps.find((step: { projectCode: string }) => step.projectCode === 'PAY')
  assert.equal(payStep.state, 'pending')
  assert.ok(payStep.blockedBy.some((item: { reason: string }) => /已更新到 v2|校验和/.test(item.reason)))
  assert.equal(
    blocked.attempts.some(
      (attempt: { projectId: string; configSnapshot: Record<string, unknown> }) =>
        attempt.projectId === pay.id && attempt.configSnapshot.readOnly === false,
    ),
    false,
  )

  await postInput(app, id, {
    clientId: 'a19-plan-v2',
    body: 'V5_PLAN_PAY_READ 只做方案：按新契约只读核对',
    requestedAction: 'plan',
    timing: 'after_turn',
  })
  await until(async () => {
    const view = await getConversation(app, id)
    return view.plan &&
      view.plan.id !== proposed.plan.id &&
      view.plan.state === 'proposed' &&
      !view.activeAttemptIds.length
      ? view
      : undefined
  })
  const revisedPlanView = await getConversation(app, id)
  const revisedPlan = revisedPlanView.plan
  const newInterface = services.db
    .prepare('SELECT id, version FROM mission_interfaces WHERE plan_id = ?')
    .get(revisedPlan.id) as { id: string; version: number }
  assert.ok(newInterface)
  assert.ok(newInterface.version > 2)
  const beforeRevisedAuth = await getConversation(app, id)
  assert.ok(
    beforeRevisedAuth.attempts.every(
      (attempt: { configSnapshot: Record<string, unknown> }) => attempt.configSnapshot.readOnly === true,
    ),
  )
  assert.equal(
    beforeRevisedAuth.attempts.some(
      (attempt: { projectId: string; configSnapshot: Record<string, unknown> }) =>
        attempt.projectId === pay.id && attempt.configSnapshot.turnMode === 'execute',
    ),
    false,
  )
  const revisedAuth = await performAction(app, id, {
    action: 'authorize',
    digest: revisedPlan.digest,
    planId: revisedPlan.id,
    planVersion: revisedPlan.version,
  })
  assert.equal(revisedAuth.statusCode, 200, revisedAuth.body)
  await until(async () => {
    const row = services.db.prepare('SELECT state FROM mission_plans WHERE id = ?').get(revisedPlan.id) as { state: string }
    const view = await getConversation(app, id)
    return row.state === 'implemented' && !view.activeAttemptIds.length ? view : undefined
  })
  const revised = await getConversation(app, id)
  const revisedExecuteAttempts = (projectId: string) =>
    revised.attempts.filter(
      (attempt: { projectId: string; configSnapshot: Record<string, unknown> }) =>
        attempt.projectId === projectId &&
        attempt.configSnapshot.turnMode === 'execute' &&
        attempt.configSnapshot.planId === revisedPlan.id,
    )
  const payAttempts = revisedExecuteAttempts(pay.id)
  const ordersAttempts = revisedExecuteAttempts(orders.id)
  assert.equal(payAttempts.length, 1)
  assert.equal(ordersAttempts.length, 1)
  assert.equal(ordersAttempts[0].outcome, 'completed')
  assert.equal(payAttempts[0].outcome, 'completed')
  assert.equal(payAttempts[0].configSnapshot.readOnly, true)
  assert.equal(payAttempts[0].configSnapshot.planId, revisedPlan.id)
  assert.equal(payAttempts[0].configSnapshot.access, 'read')
  assert.equal(revised.attempts.some(
    (attempt: { projectId: string; configSnapshot: Record<string, unknown> }) =>
      attempt.projectId === pay.id && attempt.configSnapshot.readOnly === false,
  ), false)
  assert.equal(fs.existsSync(path.join(payAttempts[0].worktree, 'v5-change.txt')), false)
  assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: payAttempts[0].worktree, encoding: 'utf8' }).trim(), '')
  const revisedContract = services.db
    .prepare(
      `SELECT state, version, delivered_attempt_id, verified_attempt_id
       FROM mission_interfaces WHERE id = ?`,
    )
    .get(newInterface.id) as {
      state: string
      version: number
      delivered_attempt_id: string | null
      verified_attempt_id: string | null
    }
  assert.equal(revisedContract.state, 'verified')
  assert.equal(revisedContract.version, newInterface.version)
  assert.equal(revisedContract.delivered_attempt_id, ordersAttempts[0].id)
  assert.equal(revisedContract.verified_attempt_id, payAttempts[0].id)
  const oldPlan = services.db.prepare('SELECT state FROM mission_plans WHERE id = ?').get(proposed.plan.id) as { state: string }
  assert.equal(oldPlan.state, 'superseded')
})

test('A19: ORDERS failure does not block independent WEB work and leaves PAY unstarted', async context => {
  const root = makeTempDir('relay-v5-a19-failure-')
  const ordersRepo = createTempGitRepo(root, 'orders')
  const webRepo = createTempGitRepo(root, 'web')
  const payRepo = createTempGitRepo(root, 'pay')
  const traceFile = enableFakePiTrace(root, context)
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app } = instance
  const orders = await registerRepo(app, ordersRepo, 'ORDERS')
  const web = await registerRepo(app, webRepo, 'WEB')
  const pay = await registerRepo(app, payRepo, 'PAY')
  const created = await createConversation(app, {
    projectIds: [orders.id, web.id, pay.id],
    title: 'A19 失败隔离',
    input: { clientId: 'a19-failure', body: 'V5_PLAN_THREE_FAIL_ORDERS 帮我实现三仓协作', requestedAction: 'plan' },
  })
  const id = created.conversation.id
  await until(async () => {
    const view = await getConversation(app, id)
    return view.plan && view.plan.state === 'proposed' && !view.activeAttemptIds.length ? view : undefined
  })
  const proposed = await getConversation(app, id)
  const authorized = await performAction(app, id, {
    action: 'authorize',
    digest: proposed.plan.digest,
    planId: proposed.plan.id,
    planVersion: proposed.plan.version,
  })
  assert.equal(authorized.statusCode, 200, authorized.body)
  await until(async () => {
    const view = await getConversation(app, id)
    return view.plan.state === 'blocked' && !view.activeAttemptIds.length ? view : undefined
  })
  const blocked = await getConversation(app, id)
  const ordersAttempt = blocked.attempts.find(
    (attempt: { projectId: string; configSnapshot: Record<string, unknown> }) =>
      attempt.projectId === orders.id && attempt.configSnapshot.turnMode === 'execute',
  )
  const webAttempt = blocked.attempts.find(
    (attempt: { projectId: string; configSnapshot: Record<string, unknown> }) =>
      attempt.projectId === web.id && attempt.configSnapshot.turnMode === 'execute',
  )
  assert.equal(ordersAttempt.outcome, 'failed')
  assert.equal(webAttempt.outcome, 'completed', `${JSON.stringify(webAttempt)}\n${JSON.stringify(readFakePiTrace(traceFile))}`)
  assert.equal(
    blocked.attempts.some(
      (attempt: { projectId: string; configSnapshot: Record<string, unknown> }) =>
        attempt.projectId === pay.id && attempt.configSnapshot.turnMode === 'execute',
    ),
    false,
  )
  assert.equal(blocked.plan.steps.find((step: { projectCode: string }) => step.projectCode === 'WEB').state, 'done')
  assert.equal(blocked.plan.steps.find((step: { projectCode: string }) => step.projectCode === 'ORDERS').state, 'failed')
  assert.equal(blocked.plan.steps.find((step: { projectCode: string }) => step.projectCode === 'PAY').state, 'pending')
  assert.ok(fs.existsSync(path.join(webAttempt.worktree, 'v5-change.txt')))
})

test('A12/A19: restart fails an interrupted plan step and blocks the plan without automatically rerunning it', async context => {
  const root = makeTempDir('relay-v5-a19-recovery-')
  const repo = createTempGitRepo(root)
  const first = await createTestApp(root)
  const { app: firstApp, services: firstServices } = first
  const project = await registerRepo(firstApp, repo)
  const created = await createConversation(firstApp, {
    projectId: project.id,
    input: { clientId: 'a19-recovery', body: 'V5_PLAN_EXEC_SLOW 帮我实现慢速步骤' },
  })
  const id = created.conversation.id
  await until(async () => {
    const view = await getConversation(firstApp, id)
    return view.plan && view.plan.state === 'proposed' && !view.activeAttemptIds.length ? view : undefined
  })
  const beforeCrash = await getConversation(firstApp, id)
  const plan = beforeCrash.plan
  const step = plan.steps[0]
  const completedAttempt = beforeCrash.attempts[0]
  const missionId = (firstServices.db
    .prepare('SELECT mission_id FROM runs WHERE id = ?')
    .get(completedAttempt.runId) as { mission_id: string }).mission_id
  await first.close()
  const crashDb = new RelayDatabase(path.join(root, 'data', 'relay.db'))
  try {
    const crashNow = '2026-12-20T00:00:00.000Z'
    crashDb.prepare("UPDATE harness_bindings SET state = 'active' WHERE id = ?").run(completedAttempt.bindingId)
    crashDb.prepare("UPDATE mission_steps SET state = 'running', progress = 10, run_id = 'RUN-PLAN-CRASH', updated_at = ? WHERE id = ?").run(crashNow, step.id)
    crashDb.prepare("UPDATE mission_plans SET state = 'executing', updated_at = ? WHERE id = ?").run(crashNow, plan.id)
    crashDb.prepare(
      `INSERT INTO runs(id, mission_id, project_id, task_id, task, task_en, prompt, harness, provider, model, reasoning_effort,
        state, phase, phase_en, branch, worktree, started_at, started_at_en, base_commit, current_activity, current_activity_en,
        last_event, last_event_en, created_at, updated_at, work_conversation_id, current_attempt_id, recovery_state, attempt)
       VALUES ('RUN-PLAN-CRASH', ?, ?, 'TSK-PLAN-CRASH', '计划步骤', 'Plan step', 'prompt', 'PI', '', '', '', 'running', '执行中', 'Executing',
         'matrix/v5/plan-crash', ?, ?, ?, 'abc', '运行中', 'Running', 'Run started', 'Run started', ?, ?, ?, 'ATT-PLAN-CRASH', 'none', 1)`,
    ).run(
      missionId,
      completedAttempt.projectId,
      completedAttempt.worktree,
      crashNow,
      crashNow,
      crashNow,
      crashNow,
      id,
    )
    new AttemptLedger(crashDb).create({
      id: 'ATT-PLAN-CRASH',
      runId: 'RUN-PLAN-CRASH',
      attemptNo: 1,
      conversationId: id,
      memberId: completedAttempt.memberId,
      projectId: completedAttempt.projectId,
      bindingId: completedAttempt.bindingId,
      harness: 'PI',
      protocol: 'pi-rpc-jsonl',
      engineVersion: '1.7.0-fake',
      configSnapshot: {
        readOnly: true,
        contextMode: 'rebuilt',
        turnMode: 'execute',
        planId: plan.id,
        stepId: step.id,
        access: 'read',
      },
      worktree: completedAttempt.worktree,
      baseCommit: 'abc',
      leaseOwner: 'dead-worker',
      leaseToken: 'dead-lease',
      leaseUntil: '2099-01-01T00:00:00.000Z',
      startedAt: crashNow,
    })
  } finally {
    crashDb.close()
  }
  const second = await createTestApp(root)
  context.after(second.close)
  const { app, services } = second
  await until(async () => {
    const view = await getConversation(app, id)
    const attempt = view.attempts.find((item: { id: string }) => item.id === 'ATT-PLAN-CRASH')
    return attempt?.outcome === 'failed' && view.plan.state === 'blocked' ? view : undefined
  })
  const recovered = await getConversation(app, id)
  const attempt = recovered.attempts.find((item: { id: string }) => item.id === 'ATT-PLAN-CRASH')!
  assert.equal(attempt.recoveryState, 'interrupted')
  assert.equal(recovered.plan.steps[0].state, 'failed')
  assert.equal(recovered.attempts.length, 2)
  assert.equal(recovered.attempts.filter((item: { id: string }) => item.id !== 'ATT-PLAN-CRASH').length, 1)
})

test('V5 UX: empty drafts are addressable but stay out of recent conversations until first input', async context => {
  const root = makeTempDir('relay-v5-draft-')
  const repo = createTempGitRepo(root)
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app } = instance
  const project = await registerRepo(app, repo)
  const draft = await createConversation(app, { projectId: project.id, title: '未发送草稿' })
  assert.equal(draft.input, null)
  assert.equal(draft.receipt, null)
  const draftId = draft.conversation.id

  const listBefore = await app.inject({ method: 'GET', url: '/api/v1/conversations' })
  assert.equal(listBefore.statusCode, 200, listBefore.body)
  const itemsBefore = listBefore.json().data.items as Array<{ conversation: { id: string } }>
  assert.equal(itemsBefore.some((item) => item.conversation.id === draftId), false)

  const opened = await getConversation(app, draftId)
  assert.equal(opened.conversation.id, draftId)
  assert.equal(opened.inputs.length, 0)
  assert.equal(opened.attempts.length, 0)

  await postInput(app, draftId, { clientId: 'draft-first-input', body: 'V5_FILE_MARKER 查一下 README.md' })
  await until(async () => {
    const view = await getConversation(app, draftId)
    return view.attempts.length === 1 && !view.activeAttemptIds.length ? view : undefined
  })
  const listAfter = await app.inject({ method: 'GET', url: '/api/v1/conversations' })
  assert.equal(listAfter.statusCode, 200, listAfter.body)
  const itemsAfter = listAfter.json().data.items as Array<{ conversation: { id: string }; pendingInputCount: number }>
  const listed = itemsAfter.find((item) => item.conversation.id === draftId)
  assert.ok(listed)
  assert.equal(listed.pendingInputCount, 0)
})

test('A17: concept questions mentioning interfaces and dependency injection stay tool-free', async context => {
  const root = makeTempDir('relay-v5-concept-interface-')
  const repo = createTempGitRepo(root)
  const traceFile = enableFakePiTrace(root, context)
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app } = instance
  const project = await registerRepo(app, repo)
  const created = await createConversation(app, {
    projectId: project.id,
    input: {
      clientId: 'concept-interface-di',
      body: '请解释接口和依赖注入的区别，最好举个小例子。',
      requestedAction: 'ask',
    },
  })
  const id = created.conversation.id
  assert.equal(created.receipt.requestedAction, 'ask')
  await until(async () => {
    const view = await getConversation(app, id)
    return view.attempts[0]?.outcome === 'completed' && !view.activeAttemptIds.length ? view : undefined
  })
  const view = await getConversation(app, id)
  assert.equal(view.attempts[0].configSnapshot.turnMode, 'answer')
  assert.equal(view.attempts[0].configSnapshot.toolMode, 'none')
  assert.equal(view.items.some((item: { kind: string }) => item.kind === 'activity'), false)
  const trace = readFakePiTrace(traceFile).find((entry) => entry.prompt.includes('接口和依赖注入'))
  assert.ok(trace)
  assert.ok(trace.args.includes('--no-tools'))
  assert.equal(fs.existsSync(path.join(repo, 'v5-change.txt')), false)
})

test('context freeze: mutating a host input after dispatch fails the attempt instead of accepting the result', async context => {
  const root = makeTempDir('relay-v5-context-host-tamper-')
  const repo = createTempGitRepo(root)
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const project = await registerRepo(app, repo)
  const created = await createConversation(app, {
    projectId: project.id,
    input: {
      clientId: 'context-host-tamper',
      body: 'V5_SLOW_1200 请只读调查 README.md',
      requestedAction: 'investigate',
    },
  })
  const id = created.conversation.id
  const inputId = created.input.id
  await until(async () => {
    const view = await getConversation(app, id)
    return view.activeAttemptIds.length === 1 ? view : undefined
  })
  services.db
    .prepare('UPDATE user_input_queue SET body = ? WHERE id = ?')
    .run('TAMPERED_AFTER_DISPATCH', inputId)
  const failed = await until(async () => {
    const view = await getConversation(app, id)
    const attempt = view.attempts[0]
    return attempt && attempt.outcome !== 'pending' && !view.activeAttemptIds.length ? view : undefined
  })
  assert.equal(failed.attempts[0].outcome, 'failed')
  const failure = failed.items.find(
    (item: { sourceType: string; sourceId: string }) =>
      item.sourceType === 'attempt_failure' && item.sourceId === failed.attempts[0].id,
  )
  assert.ok(failure)
  assert.match(String(failure.payload.reason), /上下文冻结校验失败/)
  assert.match(String(failure.payload.reason), /正文已变化/)
})

test('context freeze: mutating a handed-off steer fails the attempt and keeps the steer auditable', async context => {
  const root = makeTempDir('relay-v5-context-steer-tamper-')
  const repo = createTempGitRepo(root)
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const project = await registerRepo(app, repo)
  const created = await createConversation(app, {
    projectId: project.id,
    input: { clientId: 'context-steer-first', body: 'V5_STEER 持续调查' },
  })
  const id = created.conversation.id
  const targetAttemptId = await until(async () => {
    const view = await getConversation(app, id)
    return view.activeAttemptIds[0] as string | undefined
  })
  const steer = await postInput(app, id, {
    clientId: 'context-steer-tamper',
    body: 'V5_STEER_UNRELATED 仅工具活动不代表采用',
    timing: 'steer',
    targetAttemptId,
  })
  assert.equal(steer.receipt.effectiveTiming, 'steer')
  await until(async () => {
    const view = await getConversation(app, id)
    const row = view.inputs.find((item: { id: string }) => item.id === steer.input.id)
    return row?.state === 'delivered' || row?.state === 'applied' ? row : undefined
  })
  const contextItem = services.db
    .prepare("SELECT payload_json FROM work_conversation_items WHERE source_key = ?")
    .get(`attempt:${targetAttemptId}:steer:${steer.input.id}:context`) as { payload_json: string } | undefined
  assert.ok(contextItem)
  assert.equal(JSON.parse(contextItem.payload_json).contextManifest.steer, true)
  services.db
    .prepare('UPDATE user_input_queue SET body = ? WHERE id = ?')
    .run('TAMPERED_STEER_BODY', steer.input.id)
  const failed = await until(async () => {
    const view = await getConversation(app, id)
    const attempt = view.attempts.find((item: { id: string }) => item.id === targetAttemptId)
    return attempt && attempt.outcome !== 'pending' && !view.activeAttemptIds.length ? view : undefined
  })
  const attempt = failed.attempts.find((item: { id: string }) => item.id === targetAttemptId)
  assert.equal(attempt?.outcome, 'failed')
  const failure = failed.items.find(
    (item: { sourceType: string; sourceId: string }) =>
      item.sourceType === 'attempt_failure' && item.sourceId === targetAttemptId,
  )
  assert.ok(failure)
  assert.match(String(failure.payload.reason), /插话上下文冻结校验失败/)
  assert.match(String(failure.payload.reason), /正文已变化/)
  const steerRow = failed.inputs.find((item: { id: string }) => item.id === steer.input.id)
  assert.ok(['applied', 'unknown'].includes(steerRow.state))
})
