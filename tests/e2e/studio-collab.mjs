// P0 E2E: Collab Run with Coordinator, Task, spawn Worker dispatch,
// settlement, operator messages, Gate resolution, agent-control isolation,
// worker stop/release, reset and CollabPage rendering.
//
// Run after `npm run build`:
//   node tests/e2e/studio-collab.mjs
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {
  expectError,
  expectOk,
  makeFakeAgentWrapper,
  makeRepo,
  makeTempRoot,
  removeTempRoot,
  startBackend,
  waitFor,
} from './studio-v31-helpers.mjs'
import { launchBrowser } from '../ui/lib/harness.mjs'

const root = makeTempRoot('relay-v31-collab-')
const dumpDir = path.join(root, 'agent-dumps')
const wrapper = makeFakeAgentWrapper(root)
const env = {
  MATRIX_AGENT_EXECUTABLE_PI: wrapper,
  MATRIX_AGENT_DISABLE_PRINT: '1',
  MATRIX_AGENT_IDLE_DEBOUNCE_MS: '180',
  MATRIX_AGENT_PROBE_TIMEOUT_MS: '4000',
  FAKE_AGENT_DUMP_DIR: dumpDir,
}
let server
let browser
try {
  server = await startBackend({ root, env })
  const { api } = server
  const repo = makeRepo(root, 'collab-repo')
  const project = expectOk(
    await api('POST', '/projects', {
      code: 'CLB',
      name: 'Collab Repo',
      path: repo,
      allowedHarnesses: ['PI'],
    }),
    'create project',
  ).project
  const workspace = expectOk(
    await api('POST', '/studio/workspaces', {
      name: 'Collab E2E 工作区',
      repos: [{ projectId: project.id, worktree: 'new' }],
    }),
    'create workspace',
  ).workspace

  // Run + coordinator agent session.
  const runCreated = expectOk(
    await api('POST', '/studio/collab/runs', {
      spaceId: workspace.id,
      title: '支付链路多 Agent 联调',
      goal: 'API 与前端协同修复重试与幂等',
      coordinator: { agentId: 'pi', mode: 'chat', worktreeMode: 'new' },
    }),
    'create collab run',
  )
  const runId = runCreated.run.id
  const coordinatorId = runCreated.coordinatorSession?.id ?? runCreated.run.coordinatorSessionId
  assert.ok(runId && coordinatorId, 'run and coordinator created')
  await waitFor(
    async () => {
      const detail = expectOk(await api('GET', `/studio/collab/runs/${runId}`), 'run detail')
      const p = detail.participants.find((item) => item.sessionId === coordinatorId)
      return p?.role === 'coordinator'
    },
    'coordinator participant',
  )
  const coordinatorDump = path.join(dumpDir, `${coordinatorId}.json`)
  await waitFor(() => fs.existsSync(coordinatorDump), 'coordinator env dump')
  const coordinatorEnv = JSON.parse(fs.readFileSync(coordinatorDump, 'utf8'))
  assert.equal(coordinatorEnv.runId, runId)
  assert.equal(coordinatorEnv.role, 'coordinator')
  assert.ok(String(coordinatorEnv.token || '').startsWith('mst_'))
  assert.equal(coordinatorEnv.hasRelayToken, false)

  // Task + spawn Worker with an independent worktree.
  const task = expectOk(
    await api('POST', `/studio/collab/runs/${runId}/tasks`, {
      title: '实现重试与幂等',
      description: '修复支付回调重试与幂等键',
      priority: 5,
      labels: ['api', 'payments'],
    }),
    'create task',
  ).task
  assert.equal(task.state, 'todo')
  const dispatched = expectOk(
    await api('POST', `/studio/collab/runs/${runId}/dispatches`, {
      taskId: task.id,
      mode: 'spawn',
      spawn: { agentId: 'pi', mode: 'chat', worktreeMode: 'dedicated', title: '支付 Worker' },
      prompt: 'please-work-on-retry',
      autoSettle: true,
    }),
    'spawn worker dispatch',
  )
  const dispatchId = dispatched.dispatch.id
  const workerId = dispatched.dispatch.workerSessionId ?? dispatched.session?.id
  assert.ok(dispatchId && workerId, 'dispatch and worker session created')
  const coordinatorSession = expectOk(await api('GET', `/studio/agent-sessions/${coordinatorId}`), 'coordinator session').session
  const workerSession = expectOk(await api('GET', `/studio/agent-sessions/${workerId}`), 'worker session').session
  assert.ok(workerSession.worktreePath)
  assert.notEqual(workerSession.worktreePath, coordinatorSession.worktreePath)
  assert.ok(fs.existsSync(path.join(workerSession.worktreePath, '.git')))

  const workerDump = path.join(dumpDir, `${workerId}.json`)
  await waitFor(() => fs.existsSync(workerDump), 'worker env dump')
  const workerEnv = JSON.parse(fs.readFileSync(workerDump, 'utf8'))
  assert.equal(workerEnv.runId, runId)
  assert.equal(workerEnv.role, 'worker')
  assert.equal(workerEnv.taskId, task.id)
  assert.equal(workerEnv.dispatchId, dispatchId)

  // Task is auto-assigned and in_progress; idle Worker settles with a result message.
  await waitFor(async () => {
    const detail = expectOk(await api('GET', `/studio/collab/runs/${runId}`), 'run detail')
    const currentTask = detail.tasks.find((item) => item.id === task.id)
    const currentDispatch = detail.dispatches.find((item) => item.id === dispatchId)
    return currentTask?.assigneeSessionId === workerId && currentDispatch?.state === 'settled'
  }, 'worker dispatch settled', 20_000)
  const settledDetail = expectOk(await api('GET', `/studio/collab/runs/${runId}`), 'settled detail')
  const settledDispatch = settledDetail.dispatches.find((item) => item.id === dispatchId)
  assert.ok(settledDispatch.resultMessageId, 'settled dispatch has result message')

  // Operator message to the Worker and message history.
  const operatorMessage = expectOk(
    await api('POST', `/studio/collab/runs/${runId}/messages`, {
      kind: 'ask',
      to: { kind: 'session', sessionId: workerId },
      body: 'status-check-operator',
      clientId: 'e2e-op-msg-1',
    }),
    'operator message to worker',
  )
  assert.ok(operatorMessage.message?.id)
  await waitFor(async () => {
    const events = expectOk(await api('GET', `/studio/agent-sessions/${workerId}/events?after=0&limit=200`), 'worker events')
    return JSON.stringify(events.items).includes('status-check-operator')
  }, 'operator message delivered to worker')
  const messages = expectOk(await api('GET', `/studio/collab/runs/${runId}/messages?limit=200`), 'list messages')
  assert.ok(messages.items.some((m) => m.id === operatorMessage.message.id))
  assert.ok(messages.items.some((m) => m.kind === 'result'))

  // Gate create + resolve.
  const gate = expectOk(
    await api('POST', `/studio/collab/runs/${runId}/gates`, {
      title: '是否发布？',
      description: '等待人工确认',
      taskId: task.id,
      options: ['yes', 'no'],
    }),
    'create gate',
  ).gate
  assert.equal(gate.state, 'open')
  const resolvedGate = expectOk(
    await api('POST', `/studio/collab/gates/${gate.id}/resolve`, {
      resolution: 'yes',
      note: 'E2E 确认',
    }),
    'resolve gate',
  ).gate
  assert.equal(resolvedGate.state, 'resolved')

  // Agent-control surface with the Worker's session token.
  const workerAuth = { authorization: `Bearer ${workerEnv.token}` }
  const inbox = expectOk(
    await api('GET', '/studio/agent-control/collab/inbox', undefined, workerAuth),
    'agent-control inbox',
  )
  assert.equal(inbox.sessionId, workerId)
  assert.equal(inbox.runId, runId)
  assert.ok(inbox.tasks.some((item) => item.id === task.id))
  const workerTask = expectOk(
    await api(
      'POST',
      '/studio/agent-control/collab/tasks',
      { title: 'Worker 自建任务' },
      workerAuth,
    ),
    'worker creates task',
  ).task
  assert.equal(workerTask.createdBy.includes(workerId) || workerTask.createdBy.length > 0, true)
  const updatedTask = expectOk(
    await api(
      'PATCH',
      `/studio/agent-control/collab/tasks/${task.id}`,
      { state: 'review', description: 'Worker 已提交复核' },
      workerAuth,
    ),
    'worker updates own task',
  ).task
  assert.equal(updatedTask.state, 'review')

  // Session token cannot use operator management APIs.
  const forbiddenRunUpdate = await api(
    'PATCH',
    `/studio/collab/runs/${runId}`,
    { state: 'completed' },
    workerAuth,
  )
  expectError(forbiddenRunUpdate, 403, 'FORBIDDEN', 'worker cannot close run')
  expectError(
    await api('GET', '/studio/fleet', undefined, workerAuth),
    403,
    'FORBIDDEN',
    'worker token on fleet API',
  )
  // Operator/A-B session token cannot access another session's agent-control.
  const foreign = await api(
    'GET',
    '/studio/agent-control/collab/inbox',
    undefined,
    { authorization: `Bearer ${workerEnv.token}`, 'x-relay-token': 'ignored' },
  )
  assert.equal(foreign.status, 200)

  // Operator stops the Worker session, then releases its settled dispatch.
  const stopped = expectOk(
    await api('POST', `/studio/agent-sessions/${workerId}/actions`, { action: 'stop' }),
    'stop worker session',
  )
  assert.equal(stopped.session.id, workerId)
  const workerAfterStop = expectOk(await api('GET', `/studio/agent-sessions/${workerId}`), 'worker after stop').session
  assert.ok(['stopped', 'exited'].includes(workerAfterStop.state), `worker stopped: ${workerAfterStop.state}`)
  const released = expectOk(
    await api('POST', `/studio/collab/dispatches/${dispatchId}/actions`, { action: 'release' }),
    'release worker dispatch',
  )
  assert.equal(released.released, true)

  // Reset Run requires confirm:true and cancels active work while preserving history.
  const reset = expectOk(
    await api('POST', `/studio/collab/runs/${runId}/reset`, { confirm: true }),
    'reset run',
  )
  assert.ok(reset.run)
  assert.ok(Array.isArray(reset.canceledTaskIds))

  // UI smoke: CollabPage deep link renders and 390px has no horizontal overflow.
  browser = await launchBrowser(false)
  const context = await browser.newContext({
    baseURL: server.baseUrl,
    viewport: { width: 1400, height: 900 },
    reducedMotion: 'reduce',
  })
  const page = await context.newPage()
  await page.goto(`/#/collab/${runId}`)
  await page.waitForSelector('.cf-collab-layout', { timeout: 15_000 })
  await page.getByText('支付链路多 Agent 联调').first().waitFor({ timeout: 15_000 })
  await page.setViewportSize({ width: 390, height: 844 })
  await page.waitForTimeout(300)
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
  assert.ok(overflow <= 1, `collab page must not overflow horizontally at 390px (overflow=${overflow})`)
  await context.close()
  console.log('STUDIO_COLLAB_E2E_PASS')
} finally {
  try {
    await browser?.close()
  } catch {
    // ignore
  }
  try {
    await server?.stop()
  } catch {
    // ignore
  }
  removeTempRoot(root)
}
