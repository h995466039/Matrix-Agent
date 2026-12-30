// Fourteenth desktop polish pass: collaboration inbox, responsive task lists,
// safe deletion, dispatch recovery, bounded Worker output and structured errors.
//
// Run after `npm run build`:
//   node tests/e2e/studio-polish-phase14.mjs
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {
  apiFactory,
  launchBrowser,
  makeRepo,
  makeRoot,
  ok,
  removeRoot,
  startRelay,
  stopRelay,
} from '../ui/lib/harness.mjs'

const root = makeRoot('relay-ui')
const artifactDir = path.resolve('artifacts/desktop')
const baseTime = Date.UTC(2026, 11, 29, 4, 0, 0)
let server = null
let browser = null
let context = null
const errors = []

function iso(offsetMs = 0) {
  return new Date(baseTime + offsetMs).toISOString()
}

function okBody(data) {
  return { ok: true, data }
}

function errorBody(code, message) {
  return { ok: false, error: { code, message } }
}

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

async function fulfillJson(route, status, body) {
  await route.fulfill({
    status,
    contentType: 'application/json',
    body: JSON.stringify(body),
  })
}

async function newPage(viewport = { width: 1440, height: 900 }) {
  const page = await context.newPage()
  await page.setViewportSize(viewport)
  page.setDefaultTimeout(30_000)
  page.on('pageerror', (error) => errors.push(`pageerror: ${error}`))
  page.on('console', (message) => {
    if (message.type() === 'error' && !/Failed to load resource/i.test(message.text())) {
      errors.push(`console: ${message.text()}`)
    }
  })
  return page
}

async function closePage(page) {
  await page.unrouteAll({ behavior: 'ignoreErrors' })
  await page.close()
}

function makeRun(spaceId, id, overrides = {}) {
  return {
    id,
    spaceId,
    title: '第十四批协作体验',
    goal: '核对消息、任务、派发和 Worker 输出的反馈闭环',
    state: 'active',
    coordinatorSessionId: 'AGS-P14-COORD',
    createdBy: 'operator',
    policy: {},
    version: 2,
    createdAt: iso(-600_000),
    updatedAt: iso(-2_000),
    closedAt: null,
    participantCount: 2,
    activeWorkers: 1,
    taskStats: {},
    ...overrides,
  }
}

function makeParticipant(sessionId, overrides = {}) {
  const title = overrides.title ?? '执行 Agent'
  return {
    sessionId,
    role: 'worker',
    joinedAt: iso(-200_000),
    leftAt: null,
    active: true,
    agentId: 'pi',
    title,
    state: 'running',
    mode: 'chat',
    model: 'gpt-5.4',
    worktreePath: null,
    agentName: 'Pi',
    session: {
      id: sessionId,
      agentId: 'pi',
      title,
      state: 'running',
      mode: 'chat',
      model: 'gpt-5.4',
      worktreePath: null,
      agentName: 'Pi',
    },
    ...overrides,
  }
}

function makeTask(runId, id, overrides = {}) {
  return {
    id,
    runId,
    parentTaskId: null,
    title: '待处理任务',
    description: '',
    state: 'todo',
    priority: 0,
    labels: [],
    assigneeSessionId: null,
    createdBy: 'operator',
    sortOrder: 0,
    version: 1,
    createdAt: iso(-120_000),
    updatedAt: iso(-60_000),
    completedAt: null,
    ...overrides,
  }
}

function makeDispatch(runId, id, taskId, overrides = {}) {
  return {
    id,
    runId,
    taskId,
    senderSessionId: null,
    recipientSessionId: 'AGS-P14-W1',
    workerSessionId: 'AGS-P14-W1',
    mode: 'spawn',
    prompt: '核对当前任务的实现与验证结果',
    state: 'running',
    fenceEpoch: 2,
    keepOpen: false,
    resultMessageId: null,
    createdAt: iso(-90_000),
    deliveredAt: iso(-88_000),
    settledAt: null,
    error: null,
    ...overrides,
  }
}

function makeGate(runId, id, overrides = {}) {
  return {
    id,
    runId,
    taskId: null,
    title: '确认是否继续发布',
    description: '核对当前证据并提交人工裁决',
    state: 'open',
    requestedBySessionId: null,
    options: [],
    resolution: null,
    createdAt: iso(-40_000),
    resolvedAt: null,
    resolvedBy: null,
    ...overrides,
  }
}

function makeMessage(runId, id, overrides = {}) {
  return {
    id,
    runId,
    fromKind: 'session',
    fromSessionId: 'AGS-P14-W1',
    toKind: 'coordinator',
    toSessionId: null,
    kind: 'ask',
    body: '消息正文',
    refs: [],
    taskId: null,
    replyToMessageId: null,
    clientRequestId: null,
    state: 'delivered',
    hops: 0,
    createdAt: iso(-30_000),
    readAt: null,
    repliedAt: null,
    ...overrides,
  }
}

function makeWorker(runId, dispatch, overrides = {}) {
  return {
    sessionId: 'AGS-P14-W1',
    runId,
    role: 'worker',
    agentId: 'pi',
    title: '失败 Worker',
    state: 'stopped',
    mode: 'chat',
    model: 'gpt-5.4',
    worktreePath: 'F:\\relay-worktrees\\phase14-worker',
    pid: 4321,
    currentDispatch: dispatch,
    lastActivityAt: iso(-10_000),
    updatedAt: iso(-5_000),
    latestOutput: '最近一次执行停在依赖安装阶段。',
    agentName: 'Pi',
    ...overrides,
  }
}

function summarizeTasks(tasks) {
  const summary = {}
  for (const task of tasks) {
    summary[task.state] = (summary[task.state] ?? 0) + 1
  }
  return summary
}

function makeDetail(run, options = {}) {
  const tasks = options.tasks ?? []
  const gates = options.gates ?? []
  const taskSummary = summarizeTasks(tasks)
  return {
    run: { ...run, taskStats: taskSummary },
    participants: options.participants ?? [],
    tasks,
    taskSummary,
    dispatches: options.dispatches ?? [],
    gates,
    openGates: gates.filter((gate) => gate.state === 'open'),
    unreadCount: options.unreadCount ?? 0,
  }
}

function makeFixture(run, options = {}) {
  const detail = makeDetail(run, options)
  return {
    runs: options.runs ?? [detail.run],
    detail,
    workers: options.workers ?? [],
    messages: options.messages ?? [],
    workerReadPages: options.workerReadPages ?? [],
    messageFailuresRemaining: options.messageFailuresRemaining ?? 0,
    gateCreateFailuresRemaining: options.gateCreateFailuresRemaining ?? 0,
    gateResolveFailuresRemaining: options.gateResolveFailuresRemaining ?? 0,
    dispatchCreateFailuresRemaining: options.dispatchCreateFailuresRemaining ?? 0,
    dispatchActionFailuresRemaining: options.dispatchActionFailuresRemaining ?? 0,
    keepOpenFailuresRemaining: options.keepOpenFailuresRemaining ?? 0,
    workerReadFailuresRemaining: options.workerReadFailuresRemaining ?? 0,
    deleteRequiresForce: options.deleteRequiresForce ?? false,
    calls: {
      messages: [],
      gateCreates: [],
      gateResolves: [],
      dispatchCreates: [],
      dispatchActions: [],
      workerReads: [],
      deletes: [],
    },
  }
}

async function installCollabMock(page, fixture) {
  await page.route('**/api/v1/studio/collab/**', async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const pathname = url.pathname.replace(/\/$/, '')
    const method = request.method()

    if (pathname === '/api/v1/studio/collab/runs' && method === 'GET') {
      const state = url.searchParams.get('state')
      const spaceId = url.searchParams.get('spaceId')
      const items = fixture.runs.filter(
        (run) =>
          (!state || run.state === state) &&
          (!spaceId || run.spaceId === spaceId),
      )
      await fulfillJson(route, 200, okBody({ items: clone(items), nextCursor: null }))
      return
    }

    if (pathname === '/api/v1/studio/collab/workers' && method === 'GET') {
      await fulfillJson(route, 200, okBody({ items: clone(fixture.workers) }))
      return
    }

    const workerReadMatch = pathname.match(
      /^\/api\/v1\/studio\/collab\/workers\/([^/]+)\/read$/,
    )
    if (workerReadMatch && method === 'GET') {
      const sessionId = decodeURIComponent(workerReadMatch[1])
      const after = url.searchParams.get('after')
      fixture.calls.workerReads.push(after == null ? null : Number(after))
      if (fixture.workerReadFailuresRemaining > 0) {
        fixture.workerReadFailuresRemaining -= 1
        await fulfillJson(
          route,
          503,
          errorBody(
            'E2E_WORKER_READ_FAILED',
            '技术详情：Worker 输出索引暂不可用（trace read-503）',
          ),
        )
        return
      }
      const pageResult =
        after == null
          ? fixture.workerReadPages[0]
          : fixture.workerReadPages.find(
              (entry) => entry.after === Number(after),
            )
      if (!pageResult) {
        await fulfillJson(route, 200, okBody({ sessionId, items: [], nextAfter: 0, hasMore: false }))
        return
      }
      await fulfillJson(
        route,
        200,
        okBody({
          sessionId,
          items: clone(pageResult.items),
          nextAfter: pageResult.nextAfter,
          hasMore: pageResult.hasMore,
        }),
      )
      return
    }

    const gateResolveMatch = pathname.match(
      /^\/api\/v1\/studio\/collab\/gates\/([^/]+)\/resolve$/,
    )
    if (gateResolveMatch && method === 'POST') {
      const gateId = decodeURIComponent(gateResolveMatch[1])
      const body = request.postDataJSON() ?? {}
      fixture.calls.gateResolves.push({ gateId, body })
      if (fixture.gateResolveFailuresRemaining > 0) {
        fixture.gateResolveFailuresRemaining -= 1
        await fulfillJson(
          route,
          503,
          errorBody(
            'E2E_GATE_RESOLVE_FAILED',
            '技术详情：决策门版本冲突，请刷新后重试（trace gate-503）',
          ),
        )
        return
      }
      const gate = fixture.detail.gates.find((item) => item.id === gateId)
      if (!gate) {
        await fulfillJson(route, 404, errorBody('E2E_GATE_MISSING', '未找到决策门'))
        return
      }
      gate.state = 'resolved'
      gate.resolution = {
        resolution: body.resolution,
        note: body.note ?? '',
        by: 'operator',
        at: iso(20_000),
      }
      gate.resolvedAt = iso(20_000)
      gate.resolvedBy = 'operator'
      fixture.detail.openGates = fixture.detail.gates.filter(
        (item) => item.state === 'open',
      )
      await fulfillJson(route, 200, okBody({ gate: clone(gate) }))
      return
    }

    const dispatchActionMatch = pathname.match(
      /^\/api\/v1\/studio\/collab\/dispatches\/([^/]+)\/actions$/,
    )
    if (dispatchActionMatch && method === 'POST') {
      const dispatchId = decodeURIComponent(dispatchActionMatch[1])
      const body = request.postDataJSON() ?? {}
      fixture.calls.dispatchActions.push({ dispatchId, body })
      const action = String(body.action ?? '')
      const shouldFail =
        action === 'keep_open'
          ? fixture.keepOpenFailuresRemaining > 0
          : fixture.dispatchActionFailuresRemaining > 0
      if (shouldFail) {
        if (action === 'keep_open') fixture.keepOpenFailuresRemaining -= 1
        else fixture.dispatchActionFailuresRemaining -= 1
        await fulfillJson(
          route,
          503,
          errorBody(
            'E2E_DISPATCH_ACTION_FAILED',
            `技术详情：${action} 操作未写入派发日志（trace dispatch-503）`,
          ),
        )
        return
      }
      const dispatch = fixture.detail.dispatches.find((item) => item.id === dispatchId)
      if (!dispatch) {
        await fulfillJson(route, 404, errorBody('E2E_DISPATCH_MISSING', '未找到派发'))
        return
      }
      if (action === 'retry') {
        dispatch.state = 'running'
        dispatch.error = null
        for (const worker of fixture.workers) {
          if (
            worker.currentDispatch?.id === dispatch.id ||
            worker.sessionId === dispatch.workerSessionId
          ) {
            worker.currentDispatch = clone(dispatch)
            worker.state = 'running'
          }
        }
      }
      if (action === 'keep_open') dispatch.keepOpen = true
      await fulfillJson(
        route,
        200,
        okBody({ dispatch: clone(dispatch), session: null, released: false }),
      )
      return
    }

    const taskDeleteMatch = pathname.match(
      /^\/api\/v1\/studio\/collab\/tasks\/([^/]+)$/,
    )
    if (taskDeleteMatch && method === 'DELETE') {
      const taskId = decodeURIComponent(taskDeleteMatch[1])
      const force = url.searchParams.get('force') === '1'
      const expectedVersion = Number(url.searchParams.get('expectedVersion'))
      fixture.calls.deletes.push({ taskId, force, expectedVersion })
      if (fixture.deleteRequiresForce && !force) {
        await fulfillJson(
          route,
          409,
          errorBody(
            'E2E_ACTIVE_DISPATCH',
            '技术详情：任务仍有关联的运行中派发（trace delete-409）',
          ),
        )
        return
      }
      fixture.detail.tasks = fixture.detail.tasks.filter((item) => item.id !== taskId)
      fixture.detail.dispatches = fixture.detail.dispatches.filter(
        (item) => item.taskId !== taskId,
      )
      fixture.detail.run.taskStats = summarizeTasks(fixture.detail.tasks)
      await fulfillJson(route, 200, okBody({ deleted: true, taskId }))
      return
    }

    const runMatch = pathname.match(
      /^\/api\/v1\/studio\/collab\/runs\/([^/]+)(?:\/([^/]+))?$/,
    )
    if (!runMatch) {
      await route.continue()
      return
    }
    const runId = decodeURIComponent(runMatch[1])
    const section = runMatch[2] ?? ''
    if (runId !== fixture.detail.run.id) {
      await fulfillJson(route, 404, errorBody('E2E_RUN_MISSING', '未找到协作 Run'))
      return
    }

    if (!section && method === 'GET') {
      fixture.detail.run.taskStats = summarizeTasks(fixture.detail.tasks)
      fixture.detail.taskSummary = fixture.detail.run.taskStats
      fixture.detail.openGates = fixture.detail.gates.filter(
        (gate) => gate.state === 'open',
      )
      await fulfillJson(route, 200, okBody(clone(fixture.detail)))
      return
    }

    if (section === 'tasks' && method === 'GET') {
      await fulfillJson(route, 200, okBody({ items: clone(fixture.detail.tasks) }))
      return
    }

    if (section === 'dispatches' && method === 'GET') {
      await fulfillJson(route, 200, okBody({ items: clone(fixture.detail.dispatches) }))
      return
    }

    if (section === 'gates' && method === 'GET') {
      await fulfillJson(route, 200, okBody({ items: clone(fixture.detail.gates) }))
      return
    }

    if (section === 'messages' && method === 'GET') {
      await fulfillJson(
        route,
        200,
        okBody({ items: clone(fixture.messages), nextCursor: null }),
      )
      return
    }

    if (section === 'messages' && method === 'POST') {
      const body = request.postDataJSON() ?? {}
      fixture.calls.messages.push(body)
      if (fixture.messageResponseGate) await fixture.messageResponseGate
      if (fixture.messageFailuresRemaining > 0) {
        fixture.messageFailuresRemaining -= 1
        await fulfillJson(
          route,
          503,
          errorBody(
            'E2E_MESSAGE_FAILED',
            '技术详情：消息投递队列暂时不可用（trace message-503）',
          ),
        )
        return
      }
      const message = makeMessage(runId, `CMSG-P14-SENT-${fixture.calls.messages.length}`, {
        fromKind: 'operator',
        fromSessionId: null,
        toKind: body.to?.kind ?? 'coordinator',
        toSessionId: body.to?.sessionId ?? null,
        kind: body.kind ?? 'info',
        body: body.body ?? '',
        replyToMessageId: body.replyTo ?? null,
        state: body.deliver === false ? 'delivered' : 'queued',
        createdAt: iso(30_000 + fixture.calls.messages.length),
      })
      fixture.messages.push(message)
      await fulfillJson(route, 200, okBody({ message: clone(message), delivery: {} }))
      return
    }

    if (section === 'gates' && method === 'POST') {
      const body = request.postDataJSON() ?? {}
      fixture.calls.gateCreates.push(body)
      if (fixture.gateCreateFailuresRemaining > 0) {
        fixture.gateCreateFailuresRemaining -= 1
        await fulfillJson(
          route,
          503,
          errorBody(
            'E2E_GATE_CREATE_FAILED',
            '技术详情：决策门写入失败，版本索引正在恢复（trace gate-create-503）',
          ),
        )
        return
      }
      const gate = makeGate(runId, `GATE-P14-CREATED-${fixture.calls.gateCreates.length}`, {
        title: body.title,
        description: body.description ?? '',
        taskId: body.taskId ?? null,
        options: body.options ?? [],
        createdAt: iso(40_000),
      })
      fixture.detail.gates.push(gate)
      fixture.detail.openGates.push(gate)
      await fulfillJson(route, 200, okBody({ gate: clone(gate) }))
      return
    }

    if (section === 'dispatches' && method === 'POST') {
      const body = request.postDataJSON() ?? {}
      fixture.calls.dispatchCreates.push(body)
      if (fixture.dispatchCreateFailuresRemaining > 0) {
        fixture.dispatchCreateFailuresRemaining -= 1
        await fulfillJson(
          route,
          503,
          errorBody(
            'E2E_DISPATCH_CREATE_FAILED',
            '技术详情：Worker 调度队列暂不可用（trace dispatch-create-503）',
          ),
        )
        return
      }
      const dispatch = makeDispatch(
        runId,
        `DISPATCH-P14-CREATED-${fixture.calls.dispatchCreates.length}`,
        body.taskId ?? null,
        {
          mode: body.mode ?? 'session',
          recipientSessionId: body.recipientSessionId ?? null,
          workerSessionId: null,
          prompt: body.prompt ?? '',
          state: 'running',
          createdAt: iso(50_000),
        },
      )
      fixture.detail.dispatches.push(dispatch)
      await fulfillJson(route, 200, okBody({ dispatch: clone(dispatch), session: null }))
      return
    }

    await route.continue()
  })
}

async function main() {
  fs.mkdirSync(artifactDir, { recursive: true })
  server = await startRelay({ root, demoCatalog: true, fakeHarnesses: true })
  const api = apiFactory(server)
  const project = ok(
    await api('POST', '/projects', {
      code: 'P14',
      name: '第十四批体验项目',
      path: makeRepo(root, 'P14'),
      allowedHarnesses: ['PI'],
    }),
    'create phase 14 project',
  ).project
  const workspace = ok(
    await api('POST', '/studio/workspaces', {
      name: '协作反馈工作区',
      repos: [{ projectId: project.id, worktree: 'new' }],
    }),
    'create phase 14 workspace',
  ).workspace

  browser = await launchBrowser(false)
  context = await browser.newContext({
    baseURL: server.baseUrl,
    viewport: { width: 1440, height: 900 },
    timezoneId: 'Asia/Shanghai',
  })

  // -------------------------------------------------------------------------
  // 1. "My unread" is derived from the same live message list in the header,
  //    tab, toolbar and row badges. Replying snapshots and restores target,
  //    type, delivery and focus. Message and Gate failures keep drafts while
  //    exposing technical details only on demand.
  // -------------------------------------------------------------------------
  {
    const run = makeRun(workspace.id, 'RUN-P14-INBOX', {
      title: '消息与裁决反馈',
    })
    const participants = [
      makeParticipant('AGS-P14-COORD', { title: '协调者', role: 'coordinator' }),
      makeParticipant('AGS-P14-W1', { title: '支付 Worker' }),
      makeParticipant('AGS-P14-W2', { title: '前端 Worker' }),
    ]
    const gate = makeGate(run.id, 'GATE-P14-OPEN', {
      title: '确认发布窗口',
    })
    const messages = [
      makeMessage(run.id, 'CMSG-P14-1', {
        fromKind: 'operator',
        fromSessionId: null,
        toKind: 'session',
        toSessionId: 'AGS-P14-W1',
        kind: 'info',
        body: '请先核对支付回调的幂等键。',
        state: 'delivered',
        createdAt: iso(-60_000),
      }),
      makeMessage(run.id, 'CMSG-P14-2', {
        fromKind: 'session',
        fromSessionId: 'AGS-P14-W1',
        toKind: 'coordinator',
        toSessionId: null,
        kind: 'ask',
        body: '已定位到重试分支，是否采用 B 方案？',
        state: 'delivered',
        createdAt: iso(-50_000),
      }),
      makeMessage(run.id, 'CMSG-P14-3', {
        fromKind: 'session',
        fromSessionId: 'AGS-P14-W1',
        toKind: 'coordinator',
        toSessionId: null,
        kind: 'escalate',
        body: '回归环境出现一次超时，需要操作员确认。',
        state: 'queued',
        createdAt: iso(-40_000),
      }),
      makeMessage(run.id, 'CMSG-P14-4', {
        fromKind: 'session',
        fromSessionId: 'AGS-P14-W2',
        toKind: 'coordinator',
        toSessionId: null,
        kind: 'result',
        body: '样式回归已经完成。',
        state: 'delivered',
        readAt: iso(-20_000),
        createdAt: iso(-30_000),
      }),
    ]
    const fixture = makeFixture(run, {
      participants,
      gates: [gate],
      messages,
      unreadCount: 99,
      messageFailuresRemaining: 1,
      gateResolveFailuresRemaining: 1,
      gateCreateFailuresRemaining: 1,
    })

    const page = await newPage()
    await installCollabMock(page, fixture)
    await page.goto(`/#/collab/${run.id}`, { waitUntil: 'domcontentloaded' })
    await page.locator('.cf-board-page').waitFor({ state: 'visible' })

    const header = page.locator('.cf-run-header')
    assert.match(await header.innerText(), /2 条我未读/)
    const messagesTab = page.getByRole('tab', { name: /消息/ })
    assert.match(await messagesTab.innerText(), /^消息\s*2$/)
    await messagesTab.click()

    const feed = page.locator('.cf-messagefeed')
    await feed.waitFor({ state: 'visible' })
    assert.match(await feed.locator('.cf-messagefeed-toolbar').innerText(), /我未读 2 条/)
    assert.equal(await feed.locator('.cf-message.is-unread').count(), 2)
    assert.equal(await feed.locator('.cf-message').count(), 4)
    assert.equal(await feed.getByText('我未读', { exact: true }).count(), 2)

    const unreadOnly = feed.getByLabel(/只看我未读/)
    await unreadOnly.check()
    assert.equal(await feed.locator('.cf-message').count(), 2)
    assert.doesNotMatch(await feed.locator('.cf-messages').innerText(), /请先核对支付回调/)
    await unreadOnly.uncheck()
    assert.equal(await feed.locator('.cf-message').count(), 4)

    const targetSelect = feed.getByLabel('消息接收目标', { exact: true })
    const kindSelect = feed.getByLabel('消息类型', { exact: true })
    const deliverCheckbox = feed.getByLabel('立即投递到目标会话', { exact: true })
    await targetSelect.selectOption('session:AGS-P14-W2')
    await kindSelect.selectOption('escalate')
    await deliverCheckbox.uncheck()

    const replyMessage = feed.getByRole('article', { name: /^支付 Worker/ }).filter({
      hasText: '已定位到重试分支',
    })
    const replyButton = replyMessage.getByRole('button', { name: '回复', exact: true })
    await replyButton.click()
    assert.equal(await targetSelect.inputValue(), 'session:AGS-P14-W1')
    assert.equal(await kindSelect.inputValue(), 'reply')
    assert.equal(await deliverCheckbox.isChecked(), false)
    const banner = feed.locator('.cf-reply-banner')
    await banner.waitFor({ state: 'visible' })
    assert.match(await banner.innerText(), /引用 支付 Worker/)
    assert.match(await banner.innerText(), /将发送给 @session · 支付 Worker/)
    assert.match(await banner.innerText(), /接收者已根据原消息自动切换/)

    const cancelReply = banner.getByRole('button', { name: '取消回复并恢复原发送设置', exact: true })
    await cancelReply.click()
    assert.equal(await banner.count(), 0)
    assert.equal(await targetSelect.inputValue(), 'session:AGS-P14-W2')
    assert.equal(await kindSelect.inputValue(), 'escalate')
    assert.equal(await deliverCheckbox.isChecked(), false)
    await page.waitForFunction(
      () =>
        document.activeElement instanceof HTMLButtonElement &&
        document.activeElement.textContent?.trim() === '回复',
    )

    await replyButton.click()
    const composer = feed.locator('.cf-message-composer')
    const messageInput = composer.getByLabel('操作员消息内容')
    await messageInput.fill('收到，按 B 方案执行。')
    const sendButton = composer.getByRole('button', { name: '发送消息', exact: true })
    await sendButton.click()
    const messageError = composer.locator('.cf-error--detail')
    await messageError.waitFor({ state: 'visible' })
    assert.match(
      await messageError.locator('.cf-error-summary').innerText(),
      /发送失败，正文和目标已保留/,
    )
    assert.equal(await messageError.locator('details').evaluate((node) => node.open), false)
    assert.match(
      await messageError.locator('details code').textContent(),
      /trace message-503/,
    )
    assert.equal(await messageInput.inputValue(), '收到，按 B 方案执行。')
    assert.equal(await targetSelect.inputValue(), 'session:AGS-P14-W1')
    assert.equal(await kindSelect.inputValue(), 'reply')
    assert.equal(await feed.locator('.cf-reply-banner').count(), 1)

    await sendButton.click()
    await messageError.waitFor({ state: 'detached' })
    await page.waitForFunction(
      () =>
        document.querySelector('textarea[aria-label="操作员消息内容"]')?.value === '',
    )
    assert.equal(await messageInput.inputValue(), '')
    assert.equal(await targetSelect.inputValue(), 'session:AGS-P14-W2')
    assert.equal(await kindSelect.inputValue(), 'escalate')
    assert.equal(await deliverCheckbox.isChecked(), false)
    assert.equal(await feed.locator('.cf-reply-banner').count(), 0)
    await page.waitForFunction(
      () =>
        document.activeElement instanceof HTMLTextAreaElement &&
        document.activeElement.getAttribute('aria-label') === '操作员消息内容',
    )
    const sentBody = fixture.calls.messages.at(-1)
    assert.deepEqual(sentBody.to, { kind: 'session', sessionId: 'AGS-P14-W1' })
    assert.equal(sentBody.kind, 'reply')
    assert.equal(sentBody.replyTo, 'CMSG-P14-2')
    assert.equal(sentBody.deliver, false)

    // A delayed reply must respect a deliberate focus change while it is in flight.
    const response = Promise.withResolvers()
    fixture.messageResponseGate = response.promise
    const searchField = feed.getByLabel('搜索消息', { exact: true })
    await replyButton.click()
    await messageInput.fill('继续核对支付服务。')
    try {
      await sendButton.click()
      await composer.locator('textarea:disabled').waitFor()
      assert.equal(await replyButton.isDisabled(), true)
      assert.equal(await cancelReply.isDisabled(), true)
      await searchField.focus()
    } finally {
      response.resolve()
    }
    await banner.waitFor({ state: 'detached' })
    await composer.locator('textarea:enabled').waitFor()
    assert.equal(await messageInput.inputValue(), '')
    assert.equal(await searchField.evaluate((field) => document.activeElement === field), true)

    const gateSection = page
      .locator('.cf-aside-section')
      .filter({ has: page.getByRole('heading', { name: /决策门/ }) })
    const gateCard = gateSection.locator('.cf-gate-card').filter({
      hasText: '确认发布窗口',
    })
    await gateCard.waitFor({ state: 'visible' })
    const resolutionInput = gateCard.getByLabel('裁决结果')
    const noteInput = gateCard.getByLabel('备注（可选）')
    await resolutionInput.fill('确认执行')
    await noteInput.fill('保留发布窗口审计记录')
    await gateCard.getByRole('button', { name: '解决决策门', exact: true }).click()
    const gateResolveError = gateCard.locator('.cf-gate-feedback .cf-error--detail')
    await gateResolveError.waitFor({ state: 'visible' })
    assert.match(
      await gateResolveError.locator('.cf-error-summary').innerText(),
      /裁决提交失败，已填写内容仍保留/,
    )
    assert.equal(
      await gateResolveError.locator('details').evaluate((node) => node.open),
      false,
    )
    assert.match(
      await gateResolveError.locator('details code').textContent(),
      /trace gate-503/,
    )
    assert.equal(await resolutionInput.inputValue(), '确认执行')
    assert.equal(await noteInput.inputValue(), '保留发布窗口审计记录')
    await resolutionInput.fill('确认执行并观察')
    await gateResolveError.waitFor({ state: 'detached' })
    await gateCard.getByRole('button', { name: '解决决策门', exact: true }).click()
    await gateCard.locator('.cf-gate-resolution').waitFor({ state: 'visible' })
    assert.match(await gateCard.innerText(), /确认执行并观察/)
    assert.match(await gateCard.innerText(), /保留发布窗口审计记录/)

    await gateSection.getByRole('button', { name: '新建', exact: true }).click()
    const gateDialog = page.locator('dialog.cf-dialog[open]')
    await gateDialog.waitFor({ state: 'visible' })
    const gateTitle = gateDialog.locator('#cf-gate-create-title')
    await gateTitle.fill('确认灰度批次')
    await gateDialog.getByRole('button', { name: '创建决策门', exact: true }).click()
    const gateCreateError = gateDialog.locator('.cf-form-feedback .cf-error--detail')
    await gateCreateError.waitFor({ state: 'visible' })
    assert.match(
      await gateCreateError.locator('.cf-error-summary').innerText(),
      /创建决策门失败，已填写内容仍保留/,
    )
    assert.equal(
      await gateCreateError.locator('details').evaluate((node) => node.open),
      false,
    )
    assert.match(
      await gateCreateError.locator('details code').textContent(),
      /trace gate-create-503/,
    )
    assert.equal(await gateTitle.inputValue(), '确认灰度批次')
    await gateTitle.fill('确认灰度批次与观察窗口')
    await gateCreateError.waitFor({ state: 'detached' })
    await gateDialog.getByRole('button', { name: '创建决策门', exact: true }).click()
    await gateDialog.waitFor({ state: 'detached' })
    await gateSection
      .locator('.cf-gate-card')
      .filter({ hasText: '确认灰度批次与观察窗口' })
      .waitFor({ state: 'visible' })

    await page.screenshot({
      path: path.join(artifactDir, 'polish-phase14-inbox-1440.png'),
    })
    await closePage(page)
  }

  // -------------------------------------------------------------------------
  // 2. At 1024x680 the task board starts as a compact list whose first card is
  //    fully visible. Technical identifiers and labels stay collapsed, manual
  //    board switching still works, and deletion names active dispatches,
  //    clears stale errors after force opt-in and changes the confirm action.
  // -------------------------------------------------------------------------
  {
    const run = makeRun(workspace.id, 'RUN-P14-TASKS', {
      title: '窄窗任务板与安全删除',
    })
    const task = makeTask(run.id, 'TASK-P14-ACTIVE', {
      title: '核对窄窗下的首屏任务卡',
      description:
        '这条描述用于确认窄窗列表只展示必要信息，并把低频技术字段收纳到更多详情中。',
      labels: ['frontend', 'responsive', 'polish'],
      assigneeSessionId: 'AGS-P14-W1',
      sortOrder: 1,
    })
    const secondTask = makeTask(run.id, 'TASK-P14-NEXT', {
      title: '补充后续回归',
      state: 'in_progress',
      sortOrder: 2,
    })
    const dispatch = makeDispatch(run.id, 'DISPATCH-P14-ACTIVE', task.id, {
      state: 'running',
    })
    const participants = [
      makeParticipant('AGS-P14-COORD', { title: '协调者', role: 'coordinator' }),
      makeParticipant('AGS-P14-W1', { title: '窄窗 Worker' }),
    ]
    const fixture = makeFixture(run, {
      tasks: [task, secondTask],
      dispatches: [dispatch],
      participants,
      deleteRequiresForce: true,
    })

    const page = await newPage({ width: 1024, height: 680 })
    await installCollabMock(page, fixture)
    await page.goto(`/#/collab/${run.id}`, { waitUntil: 'domcontentloaded' })
    await page.locator('.cf-board-page').waitFor({ state: 'visible' })
    await page.locator('.cf-task-list').waitFor({ state: 'visible' })
    assert.equal(await page.locator('.cf-board').count(), 0)
    assert.equal(
      await page
        .locator('.cf-segmented')
        .getByRole('button', { name: '列表', exact: true })
        .getAttribute('aria-pressed'),
      'true',
    )
    assert.equal(await page.locator('.cf-task-card--compact').count(), 2)

    const firstRow = page.locator('.cf-task-list-row').first()
    const firstBox = await firstRow.boundingBox()
    const viewport = page.viewportSize()
    assert.ok(firstBox, 'first task should have a layout box')
    assert.ok(
      firstBox.y >= 0 && firstBox.y + firstBox.height <= viewport.height + 1,
      `first task should be fully visible at 1024x680: ${JSON.stringify({
        firstBox,
        viewport,
      })}`,
    )
    const firstCard = firstRow.locator('.cf-task-card')
    assert.doesNotMatch(await firstCard.innerText(), /TASK-P14-ACTIVE/)
    assert.doesNotMatch(await firstCard.innerText(), /frontend/)
    const more = firstCard.locator('.cf-task-more')
    await more.locator('summary').click()
    await more.locator('.cf-task-more-body').waitFor({ state: 'visible' })
    assert.match(await more.innerText(), /TASK-P14-ACTIVE/)
    assert.match(await more.innerText(), /DISPATCH-P14-ACTIVE/)
    assert.match(await more.innerText(), /#frontend/)

    const boardToggle = page
      .locator('.cf-segmented')
      .getByRole('button', { name: '看板', exact: true })
    await boardToggle.click()
    await page.locator('.cf-board').waitFor({ state: 'visible' })
    assert.equal(await boardToggle.getAttribute('aria-pressed'), 'true')
    assert.ok((await page.locator('.cf-board-empty').count()) >= 3)

    const listToggle = page
      .locator('.cf-segmented')
      .getByRole('button', { name: '列表', exact: true })
    await listToggle.click()
    await page.locator('.cf-task-list').waitFor({ state: 'visible' })
    const activeCard = page.locator('.cf-task-card').filter({
      hasText: '核对窄窗下的首屏任务卡',
    })
    await activeCard.locator('.cf-task-more > summary').click()
    await activeCard.getByRole('button', { name: '删除', exact: true }).click()
    const dialog = page.locator('dialog.cf-dialog[open]')
    await dialog.waitFor({ state: 'visible' })
    const confirm = dialog.getByRole('button', { name: '确认删除', exact: true })
    assert.match(await dialog.innerText(), /DISPATCH-P14-ACTIVE/)
    assert.match(await dialog.innerText(), /运行中/)
    await confirm.click()
    const deleteError = dialog.locator('.cf-confirm-feedback .cf-error--detail')
    await deleteError.waitFor({ state: 'visible' })
    assert.match(
      await deleteError.locator('.cf-error-summary').innerText(),
      /删除失败，任务仍保留/,
    )
    assert.equal(
      await deleteError.locator('details').evaluate((node) => node.open),
      false,
    )
    assert.match(
      await deleteError.locator('details code').textContent(),
      /trace delete-409/,
    )

    const forceCheckbox = dialog.getByLabel('同时取消关联派发并强制删除')
    await forceCheckbox.check()
    await deleteError.waitFor({ state: 'detached' })
    const forcedConfirm = dialog.getByRole('button', {
      name: '删除任务并取消派发',
      exact: true,
    })
    await forcedConfirm.waitFor({ state: 'visible' })
    assert.match(
      await dialog.innerText(),
      /确认后将删除任务并取消上述活动派发/,
    )
    await forcedConfirm.click()
    await dialog.waitFor({ state: 'detached' })
    assert.equal(
      await page
        .locator('.cf-task-card')
        .filter({ hasText: '核对窄窗下的首屏任务卡' })
        .count(),
      0,
    )
    assert.deepEqual(fixture.calls.deletes.at(-1), {
      taskId: 'TASK-P14-ACTIVE',
      force: true,
      expectedVersion: 1,
    })

    await page.screenshot({
      path: path.join(artifactDir, 'polish-phase14-compact-task-list-1024x680.png'),
    })
    await closePage(page)
  }

  // -------------------------------------------------------------------------
  // 3. Failed Worker cards retry in place. Failures focus their retry action,
  //    keep technical details collapsed and honor reduced motion. Worker read
  //    first offers a real retry, then preserves scroll position when appending
  //    and jumps/focuses the first new item. Dispatch creation also retains
  //    its draft behind a summary + collapsible technical error.
  // -------------------------------------------------------------------------
  {
    const run = makeRun(workspace.id, 'RUN-P14-WORKERS', {
      title: 'Worker 重试与输出分页',
    })
    const task = makeTask(run.id, 'TASK-P14-WORKER', {
      title: '修复失败 Worker',
      state: 'in_progress',
      assigneeSessionId: 'AGS-P14-W1',
    })
    const failedDispatch = makeDispatch(run.id, 'DISPATCH-P14-FAILED', task.id, {
      state: 'failed',
      settledAt: iso(-15_000),
      error: 'dependency_install_failed',
    })
    const worker = makeWorker(run.id, failedDispatch)
    const participants = [
      makeParticipant('AGS-P14-COORD', { title: '协调者', role: 'coordinator' }),
      makeParticipant('AGS-P14-W1', {
        title: '失败 Worker',
        state: 'stopped',
      }),
    ]
    const longSummary = (label) =>
      `${label}：已读取任务上下文、依赖锁定文件和验证日志，正在整理下一步处理结果。` +
      '该段摘要用于撑开有界读取列表，以便验证追加输出时保持当前阅读位置。'.repeat(3)
    const fixture = makeFixture(run, {
      tasks: [task],
      dispatches: [failedDispatch],
      workers: [worker],
      participants,
      dispatchCreateFailuresRemaining: 1,
      dispatchActionFailuresRemaining: 1,
      keepOpenFailuresRemaining: 1,
      workerReadFailuresRemaining: 1,
      workerReadPages: [
        {
          after: null,
          items: [1, 2, 3, 4].map((seq) => ({
            seq,
            kind: seq === 1 ? 'input' : 'event',
            role: seq === 1 ? 'operator' : 'worker',
            summary: longSummary(`首批摘要 #${seq}`),
            createdAt: iso(-60_000 + seq * 1_000),
          })),
          nextAfter: 4,
          hasMore: true,
        },
        {
          after: 4,
          items: [5, 6].map((seq) => ({
            seq,
            kind: 'event',
            role: 'worker',
            summary: longSummary(`追加摘要 #${seq}`),
            createdAt: iso(-50_000 + seq * 1_000),
          })),
          nextAfter: 6,
          hasMore: false,
        },
      ],
    })

    const page = await newPage()
    await installCollabMock(page, fixture)
    await page.goto(`/#/collab/${run.id}`, { waitUntil: 'domcontentloaded' })
    await page.locator('.cf-board-page').waitFor({ state: 'visible' })
    await page.getByRole('tab', { name: /Workers \/ 派发/ }).click()
    const panel = page.locator('.cf-dispatch-panel')
    await panel.waitFor({ state: 'visible' })

    const workerCard = panel.locator('.cf-worker-card')
    await workerCard.waitFor({ state: 'visible' })
    assert.match(await workerCard.innerText(), /上次派发 DISPATCH-P14-FAILED 失败/)
    const workerDetails = workerCard.locator('.cf-worker-details')
    assert.equal(await workerDetails.evaluate((node) => node.open), false)
    assert.match(await workerDetails.locator('.cf-tech-list').textContent(), /AGS-P14-W1/)
    assert.match(
      await workerDetails.locator('.cf-tech-list').textContent(),
      /phase14-worker/,
    )

    const retryWorker = workerCard.getByRole('button', { name: '重试派发', exact: true })
    await retryWorker.click()
    const actionFailure = workerCard.locator('.cf-dispatch-feedback')
    await actionFailure.waitFor({ state: 'visible' })
    assert.match(await actionFailure.innerText(), /重试失败，未创建新的派发/)
    assert.match(await actionFailure.innerText(), /可重试创建派发/)
    assert.equal(
      await actionFailure.locator('details').evaluate((node) => node.open),
      false,
    )
    assert.match(
      await actionFailure.locator('details code').textContent(),
      /trace dispatch-503/,
    )
    assert.equal(
      await actionFailure.evaluate((node) => getComputedStyle(node).animationName),
      'cf-feedback-in',
    )
    await page.waitForFunction(
      () =>
        document.activeElement instanceof HTMLButtonElement &&
        document.activeElement.hasAttribute('data-dispatch-retry'),
    )

    await page.emulateMedia({ reducedMotion: 'reduce' })
    await actionFailure.getByRole('button', { name: '再次尝试派发', exact: true }).click()
    await actionFailure.waitFor({ state: 'detached' })
    await page.waitForFunction(
      () => !document.querySelector('.cf-dispatch-feedback'),
    )
    const keepOpen = workerCard.getByRole('button', { name: '保持打开', exact: true })
    await keepOpen.click()
    const reducedFailure = workerCard.locator('.cf-dispatch-feedback')
    await reducedFailure.waitFor({ state: 'visible' })
    assert.match(await reducedFailure.innerText(), /保持打开失败，保持打开设置未生效/)
    assert.equal(
      await reducedFailure.evaluate((node) => getComputedStyle(node).animationName),
      'none',
    )
    await reducedFailure.locator('details summary').click()
    assert.equal(
      await reducedFailure.locator('details').evaluate((node) => node.open),
      true,
    )
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await page.screenshot({
      path: path.join(artifactDir, 'polish-phase14-worker-retry-1440.png'),
    })

    await workerCard.getByRole('button', { name: '读取输出', exact: true }).click()
    const readDialog = page.locator('dialog.cf-dialog[open]')
    await readDialog.waitFor({ state: 'visible' })
    const readError = readDialog.locator('.cf-error--detail')
    await readError.waitFor({ state: 'visible' })
    assert.match(
      await readError.locator('.cf-error-summary').innerText(),
      /读取输出失败，可重试/,
    )
    assert.equal(await readError.locator('details').evaluate((node) => node.open), false)
    assert.match(await readError.locator('details code').textContent(), /trace read-503/)
    assert.equal(
      await readDialog
        .getByRole('button', { name: '加载更多', exact: true })
        .count(),
      0,
    )
    const retryRead = readDialog.getByRole('button', { name: '重试读取', exact: true })
    await retryRead.click()
    await readDialog.locator('.cf-worker-read-status').filter({ hasText: '已加载 4 条' }).waitFor({
      state: 'visible',
    })
    assert.deepEqual(fixture.calls.workerReads.slice(0, 2), [null, null])

    const readList = readDialog.getByLabel('Worker 输出摘要')
    await readList.evaluate((node) => {
      node.scrollTop = 72
    })
    const scrollBefore = await readList.evaluate((node) => node.scrollTop)
    assert.ok(scrollBefore > 0, 'fixture should make the output list scrollable')
    const loadMore = readDialog.getByRole('button', { name: '加载更多', exact: true })
    assert.equal(await loadMore.count(), 1, 'there should be one load-more action')
    await loadMore.click()
    await readDialog
      .locator('.cf-worker-read-status')
      .filter({ hasText: '已加载 6 条' })
      .waitFor({ state: 'visible' })
    assert.match(await readDialog.innerText(), /本次新增 2 条 · 首条 #5/)
    const scrollAfter = await readList.evaluate((node) => node.scrollTop)
    assert.ok(
      Math.abs(scrollAfter - scrollBefore) <= 1,
      `append should preserve reading position: ${JSON.stringify({
        scrollBefore,
        scrollAfter,
      })}`,
    )
    assert.deepEqual(fixture.calls.workerReads.slice(0, 3), [null, null, 4])

    const jumpNew = readDialog.getByRole('button', {
      name: '跳到新增首条 #5',
      exact: true,
    })
    await jumpNew.click()
    await page.waitForFunction(
      () =>
        document.activeElement instanceof HTMLElement &&
        document.activeElement.dataset.seq === '5',
    )
    await page.waitForFunction(
      (before) => {
        const list = document.querySelector('.cf-worker-read-list')
        return list instanceof HTMLElement && list.scrollTop > before + 1
      },
      scrollAfter,
    )
    const scrollJumped = await readList.evaluate((node) => node.scrollTop)
    assert.ok(scrollJumped > scrollAfter, 'jump should move to the first appended item')
    assert.equal(
      await readDialog
        .getByRole('button', { name: '关闭', exact: true })
        .last()
        .isVisible(),
      true,
    )
    await page.screenshot({
      path: path.join(artifactDir, 'polish-phase14-worker-output-1440.png'),
    })
    await readDialog
      .getByRole('button', { name: '关闭', exact: true })
      .last()
      .click()
    await readDialog.waitFor({ state: 'detached' })

    await panel.getByRole('button', { name: '新建派发 / 启动 Worker', exact: true }).click()
    const dispatchDialog = page.locator('dialog.cf-dialog[open]')
    await dispatchDialog.waitFor({ state: 'visible' })
    const promptInput = dispatchDialog.getByPlaceholder('补充给 Worker 的额外说明…')
    await promptInput.fill('先核对失败日志，再重试依赖安装。')
    await dispatchDialog
      .getByRole('button', { name: '发送派发', exact: true })
      .click()
    const createError = dispatchDialog.locator('.cf-form > .cf-error--detail')
    await createError.waitFor({ state: 'visible' })
    assert.match(
      await createError.locator('.cf-error-summary').innerText(),
      /派发创建失败，表单设置仍保留/,
    )
    assert.equal(
      await createError.locator('details').evaluate((node) => node.open),
      false,
    )
    assert.match(
      await createError.locator('details code').textContent(),
      /trace dispatch-create-503/,
    )
    assert.equal(await promptInput.inputValue(), '先核对失败日志，再重试依赖安装。')
    await dispatchDialog
      .getByRole('button', { name: '发送派发', exact: true })
      .click()
    await dispatchDialog.waitFor({ state: 'detached' })
    assert.equal(
      fixture.calls.dispatchCreates.length,
      2,
      'dispatch retry should preserve and resubmit the draft',
    )

    await closePage(page)
  }

  assert.deepEqual(errors, [])
  console.log('[studio-polish-phase14] browser verification passed')
}

main()
  .catch((error) => {
    console.error('[studio-polish-phase14] FAILED:', error)
    if (errors.length) {
      console.error('[studio-polish-phase14] page errors:', JSON.stringify(errors))
    }
    process.exitCode = 1
  })
  .finally(async () => {
    try {
      await context?.close()
    } catch {
      // ignore cleanup failures
    }
    try {
      await browser?.close()
    } catch {
      // ignore cleanup failures
    }
    try {
      if (server) await stopRelay(server.child)
    } catch (error) {
      console.error('[studio-polish-phase14] cleanup warning:', error)
    }
    try {
      await removeRoot(root)
    } catch (error) {
      console.error('[studio-polish-phase14] cleanup warning:', error)
    }
  })
