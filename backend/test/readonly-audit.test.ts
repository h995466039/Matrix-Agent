import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createTempGitRepo, createTestApp, makeTempDir } from './helper.js'

const VIOLATION_FILE = 'v5-readonly-write.txt'

async function until<T>(condition: () => T | Promise<T>, timeout = 25_000): Promise<T> {
  const deadline = Date.now() + timeout
  let last: unknown
  while (Date.now() < deadline) {
    last = await condition()
    if (last) return last as T
    await delay(50)
  }
  assert.fail(`Condition not met before deadline; last=${String(last)}`)
}

async function registerRepo(
  app: Awaited<ReturnType<typeof createTestApp>>['app'],
  repo: string,
  code: string,
) {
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
  key: string,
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
) {
  return app.inject({
    method: 'POST',
    url: `/api/v1/conversations/${conversationId}/actions`,
    headers: { 'idempotency-key': `action-${Math.random().toString(36).slice(2)}` },
    payload,
  })
}

function assertRepoClean(repo: string): void {
  assert.equal(
    execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' }).trim(),
    '',
    `${repo} should remain clean`,
  )
}

test('readonly audit: investigation write fails the attempt, quarantines the binding and records evidence', async context => {
  const root = makeTempDir('relay-v5-readonly-investigate-')
  const repo = createTempGitRepo(root, 'repo')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const project = await registerRepo(app, repo, 'WEB')
  const created = await createConversation(
    app,
    {
      projectId: project.id,
      title: '只读写入审计',
      input: {
        clientId: 'readonly-investigate',
        body: 'V5_READONLY_WRITE 请只读调查 README.md',
        requestedAction: 'investigate',
      },
    },
    'readonly-investigate',
  )
  const conversationId = created.conversation.id

  const view = await until(async () => {
    const current = await getConversation(app, conversationId)
    const attempt = current.attempts.find(
      (item: { configSnapshot?: Record<string, unknown> }) =>
        item.configSnapshot?.turnMode === 'investigate',
    )
    const binding = attempt
      ? current.bindings.find((item: { id: string }) => item.id === attempt.bindingId)
      : undefined
    const violation = current.items.find(
      (item: { sourceType: string; sourceKey: string }) =>
        item.sourceType === 'binding' && item.sourceKey.includes('read_only_violation'),
    )
    return attempt?.outcome === 'failed' && binding?.state === 'lost' && violation
      ? current
      : undefined
  })

  const attempt = view.attempts.find(
    (item: { configSnapshot?: Record<string, unknown> }) =>
      item.configSnapshot?.turnMode === 'investigate',
  )
  assert.ok(attempt)
  assert.equal(attempt.outcome, 'failed')
  assert.equal(attempt.configSnapshot.readOnly, true)
  assert.equal(attempt.configSnapshot.toolMode, 'readonly')
  const binding = view.bindings.find((item: { id: string }) => item.id === attempt.bindingId)
  assert.equal(binding?.state, 'lost')

  const journal = services.conversations.journal.listItems(conversationId, { limit: 200 }).items
  const violation = journal.find(
    (item) =>
      item.sourceType === 'binding' &&
      item.sourceKey === `binding:${attempt.bindingId}:read_only_violation:${attempt.id}`,
  )
  assert.ok(violation, 'read-only violation is recorded in the journal')
  assert.equal(violation.kind, 'recovery')
  assert.equal(violation.payload.attemptId, attempt.id)
  assert.equal(violation.payload.bindingId, attempt.bindingId)
  assert.equal(violation.payload.state, 'lost')
  assert.ok(Array.isArray(violation.payload.files))
  assert.ok((violation.payload.files as string[]).includes(VIOLATION_FILE))
  assert.match(violation.body ?? '', /只读回合检测到未授权(?:文件)?改动/)
  assert.ok(
    journal.some(
      (item) => item.sourceType === 'attempt_reply' && item.sourceId === attempt.id,
    ),
    'fake PI still produced a normal public reply before audit rejected the attempt',
  )

  assert.ok(attempt.worktree)
  assert.equal(fs.existsSync(path.join(attempt.worktree, VIOLATION_FILE)), true)
  assert.equal(fs.existsSync(path.join(repo, VIOLATION_FILE)), false)
  assertRepoClean(repo)
})

test('readonly audit: a read-only plan step write blocks the plan and isolates that member binding', async context => {
  const root = makeTempDir('relay-v5-readonly-plan-')
  const ordersRepo = createTempGitRepo(root, 'orders')
  const payRepo = createTempGitRepo(root, 'pay')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const orders = await registerRepo(app, ordersRepo, 'ORDERS')
  const pay = await registerRepo(app, payRepo, 'PAY')
  const created = await createConversation(
    app,
    {
      projectIds: [orders.id, pay.id],
      title: '只读计划步骤审计',
      input: {
        clientId: 'readonly-plan',
        body: 'V5_PLAN_PAY_READ 只做方案：按契约实现并只读核对',
        requestedAction: 'plan',
      },
    },
    'readonly-plan',
  )
  const conversationId = created.conversation.id

  const proposed = await until(async () => {
    const current = await getConversation(app, conversationId)
    return current.plan?.state === 'proposed' && current.activeAttemptIds.length === 0
      ? current
      : undefined
  })
  const planId = proposed.plan.id
  const payStep = proposed.plan.steps.find(
    (step: { projectCode: string; access?: string }) =>
      step.projectCode === 'PAY' && step.access === 'read',
  )
  assert.ok(payStep)
  services.db
    .prepare(
      "UPDATE mission_steps SET description = description || ' V5_READONLY_WRITE' WHERE id = ? AND plan_id = ?",
    )
    .run(payStep.id, planId)
  const revised = await getConversation(app, conversationId)
  assert.notEqual(revised.plan.digest, proposed.plan.digest)

  const authorized = await performAction(app, conversationId, {
    action: 'authorize',
    digest: revised.plan.digest,
    planId,
    planVersion: revised.plan.version,
  })
  assert.equal(authorized.statusCode, 200, authorized.body)

  const view = await until(async () => {
    const current = await getConversation(app, conversationId)
    const payAttempt = current.attempts.find(
      (item: { projectId: string; configSnapshot?: Record<string, unknown> }) =>
        item.projectId === pay.id && item.configSnapshot?.turnMode === 'execute',
    )
    const binding = payAttempt
      ? current.bindings.find((item: { id: string }) => item.id === payAttempt.bindingId)
      : undefined
    const journal = services.conversations.journal
      .listItems(conversationId, { limit: 200 })
      .items
    const violation = journal.find(
      (item) =>
        item.sourceType === 'binding' &&
        item.sourceKey.includes('read_only_violation'),
    )
    return current.plan?.state === 'blocked' &&
      current.activeAttemptIds.length === 0 &&
      payAttempt?.outcome === 'failed' &&
      binding?.state === 'lost' &&
      violation
      ? current
      : undefined
  })

  assert.equal(view.plan.state, 'blocked')
  const failedStep = view.plan.steps.find((step: { id: string }) => step.id === payStep.id)
  assert.equal(failedStep.state, 'failed')
  assert.equal(failedStep.acceptanceState, 'rework')
  const payAttempt = view.attempts.find(
    (item: { projectId: string; configSnapshot?: Record<string, unknown> }) =>
      item.projectId === pay.id && item.configSnapshot?.turnMode === 'execute',
  )
  assert.ok(payAttempt)
  assert.equal(payAttempt.outcome, 'failed')
  assert.equal(payAttempt.configSnapshot.readOnly, true)
  assert.equal(payAttempt.configSnapshot.access, 'read')
  const ordersAttempt = view.attempts.find(
    (item: { projectId: string; configSnapshot?: Record<string, unknown> }) =>
      item.projectId === orders.id && item.configSnapshot?.turnMode === 'execute',
  )
  assert.equal(ordersAttempt?.outcome, 'completed')
  const contract = services.db
    .prepare('SELECT state FROM mission_interfaces WHERE plan_id = ?')
    .get(planId) as { state: string }
  assert.equal(contract.state, 'delivered')

  const payBinding = view.bindings.find(
    (item: { id: string }) => item.id === payAttempt.bindingId,
  )
  assert.equal(payBinding?.state, 'lost')
  const journal = services.conversations.journal.listItems(conversationId, { limit: 200 }).items
  const violation = journal.find(
    (item) =>
      item.sourceType === 'binding' &&
      item.sourceKey === `binding:${payAttempt.bindingId}:read_only_violation:${payAttempt.id}`,
  )
  assert.ok(violation, 'read-only plan step violation is recorded in the journal')
  assert.equal(violation.payload.attemptId, payAttempt.id)
  assert.equal(violation.payload.bindingId, payAttempt.bindingId)
  assert.equal(violation.payload.state, 'lost')
  assert.ok((violation.payload.files as string[]).includes(VIOLATION_FILE))
  const stepFailure = journal.find(
    (item) =>
      item.sourceType === 'plan_step_failed' &&
      item.payload.stepId === payStep.id &&
      item.payload.attemptId === payAttempt.id,
  )
  assert.ok(stepFailure, 'failed read-only plan step is projected')
  assert.match(String(stepFailure.payload.reason ?? ''), /只读回合检测到未授权(?:文件)?改动/)
  const planItem = journal
    .filter((item) => item.sourceType === 'plan_proposal' && item.sourceId === planId)
    .at(-1)
  assert.equal(planItem?.payload.state, 'blocked')

  assert.equal(fs.existsSync(path.join(payAttempt.worktree, VIOLATION_FILE)), true)
  assert.equal(fs.existsSync(path.join(payRepo, VIOLATION_FILE)), false)
  assertRepoClean(payRepo)
  assertRepoClean(ordersRepo)
})

test('readonly audit: ignored files written into the worktree are detected as unauthorized changes', async context => {
  const root = makeTempDir('relay-v5-readonly-ignored-')
  const repo = createTempGitRepo(root, 'repo')
  fs.writeFileSync(path.join(repo, '.gitignore'), 'ignored.log\ncache/\n', 'utf8')
  execFileSync('git', ['add', '.gitignore'], { cwd: repo, stdio: 'pipe' })
  execFileSync('git', ['commit', '-m', 'chore: ignore runtime files'], { cwd: repo, stdio: 'pipe' })
  const baseCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim()
  const instance = await createTestApp(root)
  context.after(instance.close)
  const auditor = instance.services.conversations as unknown as {
    auditReadOnlyAttempt: (
      worktree: string,
      baseCommit: string,
    ) => Promise<{ clean: boolean; files: string[]; headChanged: boolean; error?: string }>
  }
  fs.writeFileSync(path.join(repo, 'ignored.log'), 'written during a read-only turn\n', 'utf8')
  fs.mkdirSync(path.join(repo, 'cache'), { recursive: true })
  fs.writeFileSync(path.join(repo, 'cache', 'artifact.bin'), 'ignored directory content\n', 'utf8')
  const audit = await auditor.auditReadOnlyAttempt(repo, baseCommit)
  assert.equal(audit.clean, false)
  assert.equal(audit.headChanged, false)
  assert.ok(audit.files.some((file) => file === 'ignored.log' || file.includes('ignored.log')))
  assert.ok(audit.files.some((file) => file.startsWith('cache/')))
})

test('readonly audit: missing worktree, git metadata or baseline commit fails closed', async context => {
  const root = makeTempDir('relay-v5-readonly-fail-closed-')
  const repo = createTempGitRepo(root, 'repo')
  const plainDir = path.join(root, 'plain')
  fs.mkdirSync(plainDir, { recursive: true })
  const instance = await createTestApp(root)
  context.after(instance.close)
  const auditor = instance.services.conversations as unknown as {
    auditReadOnlyAttempt: (
      worktree: string,
      baseCommit: string,
    ) => Promise<{ clean: boolean; files: string[]; headChanged: boolean; error?: string }>
  }
  const missing = await auditor.auditReadOnlyAttempt(path.join(root, 'missing'), 'deadbeef')
  assert.equal(missing.clean, false)
  assert.match(missing.error ?? '', /工作树不存在/)
  const noGit = await auditor.auditReadOnlyAttempt(plainDir, 'deadbeef')
  assert.equal(noGit.clean, false)
  assert.match(noGit.error ?? '', /缺少 Git 元数据/)
  const noBase = await auditor.auditReadOnlyAttempt(repo, '')
  assert.equal(noBase.clean, false)
  assert.match(noBase.error ?? '', /缺少只读审计基线提交/)
})
