import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { CoordinatorEngine } from '../src/coordinator-runtime/engine.js'
import { createTempGitRepo, createTestApp, makeTempDir } from './helper.js'

interface ModelRequest {
  model: string
  state: { goal?: string; projects?: Array<{ code: string }>; criterion?: string; task?: string; report?: string }
  questions: Record<string, { type: string; criteria: Record<string, string> }>
}

async function until<T>(read: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    const result = await read()
    if (result) return result
    await delay(50)
  }
  assert.fail('Timed out waiting for the conversation')
}

async function fixture(context: TestContext, mode: 'assist' | 'observe' = 'assist') {
  const root = makeTempDir('relay-studio-system-one-v5-')
  const coordinator = context.mock.method(CoordinatorEngine.prototype, 'run')
  const requests: ModelRequest[] = []
  const answersById: Record<string, string> = {
    intent: 'modify', template: 'contract', role_0: 'implement_candidate', role_1: 'verify', finding: 'direct',
    coverage: 'pass', evidence: 'pass', consistency: 'pass',
  }
  const release = Promise.withResolvers<void>()
  const server = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    const input = JSON.parse(body) as ModelRequest
    requests.push(input)
    if (mode === 'observe') await release.promise
    const answers = Object.fromEntries(Object.entries(input.questions).map(([id, question]) => {
      if (question.type === 'noul') return [id, { type: 'noul', noul: 1 }]
      const choice = answersById[id]
      const probabilities = Object.fromEntries(Object.keys(question.criteria).map((key) => [key, Number(key === choice)]))
      return [id, { type: 'choice', choice, probabilities }]
    }))
    if (input.state.goal?.includes('MALFORMED')) answers.spoof = { type: 'noul', noul: 1 }
    response.setHeader('Content-Type', 'application/json')
    response.end(JSON.stringify({ model: 'laya-rl-agent', routing: { model: 'multilingual' }, answers }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  context.after(() => {
    release.resolve()
    server.close()
    server.closeAllConnections()
  })
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  async function api(method: 'GET' | 'POST' | 'PUT', url: string, payload?: Record<string, unknown>) {
    const response = await app.inject({
      method, url: '/api/v1' + url, headers: { 'idempotency-key': randomUUID() }, payload,
    })
    assert.ok(response.statusCode < 400, response.body)
    return response.json().data
  }
  await api('PUT', '/studio/settings/system-one', {
    enabled: true, expectedVersion: 0,
    profiles: [{
      id: 'local', name: 'Local', driver: 'systemone-http-v1', preset: 'laya',
      baseUrl: `http://127.0.0.1:${address.port}/v1`, model: 'multilingual', credentialSlot: null, timeoutMs: 8000,
    }],
    defaultBinding: { mode, profileId: 'local' }, overrides: [],
  })
  async function register(code: string): Promise<string> {
    const repo = createTempGitRepo(root, code.toLowerCase())
    const result = await api('POST', '/projects', { code, name: code + ' Repo', path: repo, allowedHarnesses: ['PI'] })
    return result.project.id
  }
  const web = await register('WEB')
  const orders = await register('ORDERS')
  const pay = await register('PAY')
  const conversation = (id: string) => api('GET', `/conversations/${id}`)
  const decisions = (id: string) => api('GET', `/studio/system-one/decisions?conversationId=${id}`)
  const action = (id: string, body: Record<string, unknown>) => api('POST', `/conversations/${id}/actions`, body)
  const input = (body: string) => ({
    clientId: randomUUID(), body, route: 'task', intent: 'auto', timing: 'auto',
    projectIds: [web, orders], target: { kind: 'team', id: 'matrix', version: 1 },
  })
  const prompts = () => services.db.prepare('SELECT prompt_snapshot FROM user_input_queue WHERE prompt_snapshot IS NOT NULL')
    .all().map((entry) => String(entry.prompt_snapshot))
  function routePrompt() {
    const prompt = coordinator.mock.calls[0]?.arguments[1]
    assert.ok(prompt)
    return JSON.parse(prompt.split('\n').at(-1)!)
  }
  return {
    api, action, input, register, conversation, decisions, requests, routePrompt, prompts,
    release: release.resolve, db: services.db, projectIds: [pay, orders, web], web, orders,
  }
}

test('Studio first task supplies scoped advice to PM and reviews the authorized plan before sign-off', async context => {
  const f = await fixture(context)
  const input = f.input('V5_PLAN_MARKER 增加订单重复提交校验')
  const created = await f.api('POST', '/studio/conversations', { projectIds: f.projectIds, input })
  const id = created.conversation.id
  const proposed = await until(async () => {
    const view = await f.conversation(id)
    return view.plan?.state === 'proposed' ? view : undefined
  })
  assert.equal(proposed.plan.authorized, false)
  const routing = proposed.items.find((item: { sourceType: string }) => item.sourceType === 'coordinator_route')
  assert.equal(routing.payload.goalInputId, created.receipt.inputId)
  assert.equal(routing.payload.routingHarness, 'PI')
  assert.equal(typeof routing.payload.routingModel, 'string')
  assert.equal(f.requests.length, 1)
  assert.equal(f.requests[0]!.model, 'multilingual')
  assert.deepEqual(f.requests[0]!.state.projects?.map((p) => p.code), ['WEB', 'ORDERS'])
  assert.deepEqual(f.routePrompt().advice, {
    template: 'contract', risk: true,
    projects: [{ projectCode: 'WEB', role: 'implement_candidate' }, { projectCode: 'ORDERS', role: 'verify' }],
  })
  assert.doesNotMatch(f.prompts().join('\n'), /PAY Repo/)
  const route = (await f.decisions(id)).items[0]
  assert.deepEqual(route.selectedIds, [f.web, f.orders])
  assert.deepEqual(route.excludedIds, [])
  await f.action(id, {
    action: 'authorize', planId: proposed.plan.id, planVersion: proposed.plan.version,
    digest: proposed.plan.digest, expectedConversationRevision: proposed.conversation.revision,
  })
  const review = await until(async () => {
    const latest = (await f.decisions(id)).items[0]
    return latest?.stage === 'evidence_review' && latest.status === 'completed' ? latest : undefined
  })
  const delivery = (await f.conversation(id)).currentDelivery
  assert.equal(delivery.state, 'pending')
  assert.equal(review.deliveryId, delivery.id)
  assert.equal(review.goalInputId, created.receipt.inputId)
  assert.deepEqual(f.requests.slice(1).map((request) => request.state.criterion), ['重复提交返回同一订单', '相关测试通过'])
  assert.ok(f.requests.every((request) => request.state.goal === input.body))
  assert.deepEqual(review.findings.map((entry: { finding: string }) => entry.finding), ['indirect', 'indirect'])
  for (const finding of review.findings) {
    assert.ok(finding.evidenceSeqs.length > 0)
    for (const seq of finding.evidenceSeqs) {
      assert.ok(delivery.evidence.steps[0].evidenceItemSeqs.includes(seq))
    }
  }
  assert.doesNotMatch(JSON.stringify(f.requests), /PAY Repo|v5-change.txt|\.git|Matrix Agent/)
})

test('System One reviews an intermediate plan step once, scoped to the executing attempt', async context => {
  const f = await fixture(context)
  const created = await f.api('POST', '/studio/conversations', {
    projectIds: f.projectIds, input: f.input('V5_PLAN_SAME_REPO_TWO 请执行 WEB 两个步骤'),
  })
  const id = created.conversation.id
  const proposed = await until(async () => {
    const view = await f.conversation(id)
    return view.plan?.state === 'proposed' ? view : undefined
  })
  assert.equal(proposed.plan.steps.length, 2)
  await f.action(id, {
    action: 'authorize', planId: proposed.plan.id, planVersion: proposed.plan.version,
    digest: proposed.plan.digest, expectedConversationRevision: proposed.conversation.revision,
  })
  const preview = await until(async () => {
    const view = await f.api('GET', '/studio/system-one/preview?conversationId=' + id)
    return view.decisions.some((d: any) => d.stage === 'evidence_review' && d.status === 'completed') ? view : undefined
  })
  const steps = (await f.conversation(id)).plan.steps
  const reviews = preview.decisions.filter((d: any) => d.stage === 'step_review')
  assert.equal(reviews.length, 1)
  const review = reviews[0]
  assert.equal(review.status, 'completed')
  assert.equal(review.planId, proposed.plan.id)
  assert.equal(review.planVersion, proposed.plan.version)
  assert.equal(review.stepId, steps[0].id)
  assert.equal(review.attemptId, steps[0].attemptId)
  assert.equal(review.quality.finding, 'supported')
  assert.equal(review.quality.checks.length, 3)
  assert.ok(preview.decisions.some((d: any) => d.stage === 'route'))
  const jobs = f.requests.filter((request) => request.state.task)
  assert.equal(jobs.length, 1)
  assert.match(jobs[0]!.state.task!, /第一步完成/)
  assert.ok(jobs[0]!.state.report)
  assert.equal(JSON.stringify(preview).includes(jobs[0]!.state.report!), false)
})

test('Model fallback and legacy Studio goals keep their original roster through internal plan validation', async context => {
  const f = await fixture(context)
  const created = await f.api('POST', '/studio/conversations', { projectIds: f.projectIds })
  const id = created.conversation.id
  const paused = await f.action(id, { action: 'pause_dispatch', reason: '等待本轮确定范围' })
  const submitted = await f.api('POST', `/studio/conversations/${id}/inputs`, {
    input: f.input('MALFORMED V5_PLAN_THREE 请生成方案'), expectedConversationRevision: paused.conversation.revision,
  })
  f.db.prepare(`UPDATE user_input_queue SET expected_revision_json = '{}', project_scope_json = NULL WHERE id = ?`)
    .run(submitted.receipt.inputId)
  await f.api('POST', `/studio/conversations/${id}/projects`, {
    projectIds: [await f.register('EXTRA')], purpose: '留待下轮使用',
    expectedConversationRevision: submitted.receipt.conversationRevision,
  })
  await f.action(id, { action: 'resume_dispatch', holdId: paused.holdId })
  const failed = await until(async () => {
    const view = await f.conversation(id)
    return view.coordinator?.state === 'failed' ? view : undefined
  })
  assert.equal(failed.plan, null)
  assert.equal(f.routePrompt().advice, undefined)
  assert.deepEqual(f.routePrompt().projects.map((p: { code: string }) => p.code), ['WEB', 'ORDERS'])
  assert.equal((await f.decisions(id)).items[0].status, 'fallback')
  assert.doesNotMatch(f.prompts().join('\n') + JSON.stringify(f.requests), /PAY Repo|EXTRA Repo/)
  const rejected = failed.items.find((item: { sourceType: string }) => item.sourceType === 'plan_rejected')
  const issues = rejected.payload.issues.map((issue: { code: string }) => issue.code)
  assert.ok(issues.includes('unknown_project'))
  assert.ok(issues.includes('unknown_contract_project'))
  assert.ok(failed.attempts.every((attempt: { projectId: string }) => [f.web, f.orders].includes(attempt.projectId)))
})

test('Observed routing proceeds before a delayed System One response and records the actual PM selection', async context => {
  const f = await fixture(context, 'observe')
  const created = await f.api('POST', '/studio/conversations', {
    projectIds: f.projectIds, input: { ...f.input('请调查当前行为'), intent: 'inspect' },
  })
  const id = created.conversation.id
  await until(async () => (await f.conversation(id)).coordinator?.selected.length > 0 || undefined)
  assert.equal(f.routePrompt().advice, undefined)
  assert.equal((await f.decisions(id)).items[0].status, 'pending')
  f.release()
  const result = await until(async () => {
    const item = (await f.decisions(id)).items[0]
    return item.status === 'completed' ? item : undefined
  })
  assert.deepEqual(result.selectedIds, [f.web, f.orders])
  assert.deepEqual(result.advice.projects.map((p: { role: string }) => p.role), ['verify'])
  await until(async () => (await f.conversation(id)).coordinator?.state === 'completed' || undefined)
  assert.equal(f.requests.length, 1)
})
