// Thirteenth desktop polish pass: collaboration Run clarity, safe reset
// feedback, responsive history views, dialog focus and light-theme contrast.
//
// Run after `npm run build`:
//   node tests/e2e/studio-polish-phase13.mjs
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
const baseTime = Date.UTC(2026, 11, 29, 2, 0, 0)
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

function deferred() {
  let resolve
  const promise = new Promise((done) => {
    resolve = done
  })
  return { promise, resolve }
}

async function newPage(viewport = { width: 1440, height: 900 }, options = {}) {
  const page = await context.newPage()
  await page.setViewportSize(viewport)
  page.setDefaultTimeout(30_000)
  if (options.lightTheme) {
    await page.addInitScript(() => {
      localStorage.setItem('matrix.studio.themeChoice', 'light')
    })
  }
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
    title: '协作 Run 标题',
    goal: '核对协作任务、派发和人工裁决',
    state: 'active',
    coordinatorSessionId: null,
    createdBy: 'operator',
    policy: {},
    version: 2,
    createdAt: iso(-600_000),
    updatedAt: iso(-2_000),
    closedAt: null,
    participantCount: 1,
    activeWorkers: 1,
    taskStats: { todo: 1, in_progress: 1 },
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
    recipientSessionId: 'AGS-PHASE13-WORKER',
    workerSessionId: 'AGS-PHASE13-WORKER',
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

function makeGate(runId, id, overrides = {}) {
  return {
    id,
    runId,
    taskId: null,
    title: '确认是否进入下一阶段',
    description: '需要人工确认当前证据是否充分',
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
  return {
    run,
    participants: options.participants ?? [],
    tasks,
    taskSummary: summarizeTasks(tasks),
    dispatches: options.dispatches ?? [],
    gates,
    openGates: gates.filter((gate) => gate.state === 'open'),
    unreadCount: 0,
  }
}

function makeFixture(run, options = {}) {
  const detail = makeDetail(run, options)
  return {
    runs: options.runs ?? [run],
    detail,
    initialDetail: clone(detail),
    workers: options.workers ?? [],
    messages: options.messages ?? [],
    listFailure: false,
    detailFailure: false,
    resetFailure: false,
    staleAfterReset: false,
    resetCommitted: false,
    patchHold: null,
    afterResetBarrier: null,
    calls: {
      list: 0,
      detail: 0,
      reset: 0,
      patches: [],
    },
  }
}

async function installCollabMock(page, fixture) {
  await page.route('**/api/v1/studio/collab/**', async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const pathname = url.pathname.replace(/\/$/, '')
    const method = request.method()
    const waitAfterReset = async () => {
      if (fixture.resetCommitted && fixture.afterResetBarrier) {
        await fixture.afterResetBarrier.promise
      }
    }

    if (pathname === '/api/v1/studio/collab/runs' && method === 'GET') {
      fixture.calls.list += 1
      if (fixture.listFailure) {
        await fulfillJson(
          route,
          503,
          errorBody('E2E_LIST_FAILED', '模拟列表刷新失败，请稍后重试'),
        )
        return
      }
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
      await waitAfterReset()
      await fulfillJson(route, 200, okBody({ items: clone(fixture.workers) }))
      return
    }

    const gateMatch = pathname.match(
      /^\/api\/v1\/studio\/collab\/gates\/([^/]+)\/resolve$/,
    )
    if (gateMatch && method === 'POST') {
      const gateId = decodeURIComponent(gateMatch[1])
      const body = request.postDataJSON() ?? {}
      const gate = fixture.detail.gates.find((item) => item.id === gateId)
      if (!gate) {
        await fulfillJson(route, 404, errorBody('E2E_GATE_MISSING', '未找到决策门'))
        return
      }
      gate.state = 'resolved'
      gate.resolution = body.resolution
      gate.resolvedAt = iso(10_000)
      gate.resolvedBy = 'operator'
      fixture.detail.openGates = fixture.detail.gates.filter(
        (item) => item.state === 'open',
      )
      await fulfillJson(route, 200, okBody({ gate: clone(gate) }))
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
      await waitAfterReset()
      fixture.calls.detail += 1
      if (fixture.detailFailure) {
        await fulfillJson(
          route,
          503,
          errorBody('E2E_DETAIL_FAILED', '模拟详情刷新失败，请稍后重试'),
        )
        return
      }
      const response =
        fixture.staleAfterReset && fixture.resetCommitted
          ? fixture.initialDetail
          : fixture.detail
      await fulfillJson(route, 200, okBody(clone(response)))
      return
    }

    if (!section && method === 'PATCH') {
      if (fixture.patchHold) {
        const hold = fixture.patchHold
        await hold.promise
        fixture.patchHold = null
      }
      const body = request.postDataJSON() ?? {}
      fixture.calls.patches.push(body)
      const run = fixture.detail.run
      if (typeof body.state === 'string') {
        run.state = body.state
        if (body.state === 'completed' || body.state === 'canceled') {
          run.closedAt = iso(12_000)
        }
      }
      run.version += 1
      run.updatedAt = iso(12_000)
      await fulfillJson(route, 200, okBody({ run: clone(run) }))
      return
    }

    if (section === 'reset' && method === 'POST') {
      fixture.calls.reset += 1
      if (fixture.resetFailure) {
        await fulfillJson(
          route,
          503,
          errorBody('E2E_RESET_FAILED', '模拟重置失败：仍有派发尚未停止'),
        )
        return
      }
      const now = iso(20_000)
      let canceledTasks = 0
      for (const task of fixture.detail.tasks) {
        if (task.state === 'done' || task.state === 'canceled') continue
        canceledTasks += 1
        task.state = 'canceled'
        task.version += 1
        task.updatedAt = now
        task.completedAt = null
      }
      let canceledDispatches = 0
      for (const dispatch of fixture.detail.dispatches) {
        if (!['queued', 'starting', 'running'].includes(dispatch.state)) continue
        canceledDispatches += 1
        dispatch.state = 'canceled'
        dispatch.fenceEpoch += 1
        dispatch.settledAt = now
        dispatch.error = 'run_reset'
      }
      for (const participant of fixture.detail.participants) {
        if (!participant.active && participant.leftAt) continue
        participant.active = false
        participant.leftAt = now
      }
      const run = fixture.detail.run
      run.version += 1
      run.updatedAt = now
      run.participantCount = fixture.detail.participants.length
      run.activeWorkers = 0
      run.taskStats = summarizeTasks(fixture.detail.tasks)
      fixture.detail.taskSummary = run.taskStats
      fixture.detail.openGates = fixture.detail.gates.filter(
        (gate) => gate.state === 'open',
      )
      fixture.resetCommitted = true
      await fulfillJson(
        route,
        200,
        okBody({
          run: clone(run),
          canceledTasks,
          canceledDispatches,
        }),
      )
      return
    }

    if (section === 'tasks' && method === 'GET') {
      await waitAfterReset()
      const tasks =
        fixture.staleAfterReset && fixture.resetCommitted
          ? fixture.initialDetail.tasks
          : fixture.detail.tasks
      await fulfillJson(route, 200, okBody({ items: clone(tasks) }))
      return
    }

    if (section === 'dispatches' && method === 'GET') {
      await waitAfterReset()
      const dispatches =
        fixture.staleAfterReset && fixture.resetCommitted
          ? fixture.initialDetail.dispatches
          : fixture.detail.dispatches
      await fulfillJson(route, 200, okBody({ items: clone(dispatches) }))
      return
    }

    if (section === 'gates' && method === 'GET') {
      await waitAfterReset()
      const gates =
        fixture.staleAfterReset && fixture.resetCommitted
          ? fixture.initialDetail.gates
          : fixture.detail.gates
      await fulfillJson(route, 200, okBody({ items: clone(gates) }))
      return
    }

    if (section === 'messages' && method === 'GET') {
      await waitAfterReset()
      await fulfillJson(
        route,
        200,
        okBody({ items: clone(fixture.messages), nextCursor: null }),
      )
      return
    }

    await route.continue()
  })
}

async function readContrast(page, selectors) {
  return page.evaluate((targets) => {
    const parseColor = (value) => {
      if (!value) return null
      const probe = document.createElement('span')
      probe.style.color = value
      probe.style.display = 'none'
      document.body.appendChild(probe)
      const resolved = getComputedStyle(probe).color
      probe.remove()
      const match = resolved.match(
        /rgba?\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)(?:\s*,\s*(\d+(?:\.\d+)?))?\s*\)/,
      )
      if (!match) return null
      return [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4] ?? 1)]
    }
    const luminance = (rgb) => {
      const channels = rgb.slice(0, 3).map((channel) => {
        const normalized = channel / 255
        return normalized <= 0.03928
          ? normalized / 12.92
          : ((normalized + 0.055) / 1.055) ** 2.4
      })
      return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2]
    }
    const backgroundOf = (element) => {
      let current = element
      while (current) {
        const parsed = parseColor(getComputedStyle(current).backgroundColor)
        if (parsed && parsed[3] >= 0.92) return parsed
        current = current.parentElement
      }
      const rootStyle = getComputedStyle(document.documentElement)
      return (
        parseColor(rootStyle.getPropertyValue('--panel').trim()) ??
        parseColor(getComputedStyle(document.body).backgroundColor) ??
        [255, 255, 255, 1]
      )
    }
    return targets.map((selector) => {
      const element = document.querySelector(selector)
      if (!(element instanceof HTMLElement)) {
        return { selector, missing: true }
      }
      const foreground = parseColor(getComputedStyle(element).color)
      const background = backgroundOf(element)
      if (!foreground || !background) {
        return { selector, missing: true }
      }
      const foregroundLum = luminance(foreground)
      const backgroundLum = luminance(background)
      const contrast =
        (Math.max(foregroundLum, backgroundLum) + 0.05) /
        (Math.min(foregroundLum, backgroundLum) + 0.05)
      return {
        selector,
        foreground: foreground.slice(0, 3),
        background: background.slice(0, 3),
        contrast,
      }
    })
  }, selectors)
}

async function main() {
  fs.mkdirSync(artifactDir, { recursive: true })
  server = await startRelay({ root, demoCatalog: true, fakeHarnesses: true })
  const api = apiFactory(server)

  browser = await launchBrowser(false)
  context = await browser.newContext({
    baseURL: server.baseUrl,
    viewport: { width: 1440, height: 900 },
    timezoneId: 'Asia/Shanghai',
  })

  // -------------------------------------------------------------------------
  // 1. With no workspace, the create dialog explains the next step and keeps
  //    its draft across Escape and navigation. The title receives initial
  //    focus, Tab/Shift+Tab wrap at dialog edges, and Escape restores focus.
  // -------------------------------------------------------------------------
  {
    const page = await newPage({ width: 1024, height: 680 })
    await page.goto('/#/collab', { waitUntil: 'domcontentloaded' })
    await page.locator('.cf-page').waitFor({ state: 'visible' })
    const opener = page.getByRole('button', { name: '新建 Run', exact: true })
    await opener.click()

    const dialog = page.locator('dialog.cf-dialog')
    await dialog.waitFor({ state: 'visible' })
    assert.equal(
      await page.evaluate(() => document.activeElement?.getAttribute('data-initial-focus') !== null),
      true,
      'the title input should receive initial focus',
    )
    assert.equal(
      await dialog.getByRole('button', { name: '创建 Run', exact: true }).isDisabled(),
      true,
      'creating without a workspace should remain disabled',
    )
    await dialog.getByRole('button', { name: '前往工作区', exact: true }).waitFor({
      state: 'visible',
    })

    const dialogClose = dialog.getByRole('button', {
      name: '关闭对话框',
      exact: true,
    })
    const cancel = dialog.getByRole('button', { name: '取消', exact: true })
    await dialogClose.focus()
    await page.keyboard.press('Shift+Tab')
    assert.equal(
      await cancel.evaluate((node) => node === document.activeElement),
      true,
      'Shift+Tab from the first control should wrap to the last control',
    )
    await page.keyboard.press('Tab')
    assert.equal(
      await dialogClose.evaluate((node) => node === document.activeElement),
      true,
      'Tab from the last control should wrap to the first control',
    )

    const titleInput = dialog.locator('input[data-initial-focus]')
    await titleInput.fill('未完成的工作区草稿')
    await dialog
      .locator('textarea')
      .fill('从工作区返回后继续，保留标题、目标和协调者设置')
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'detached' })
    await page.waitForFunction(
      () => document.activeElement?.textContent?.trim() === '新建 Run',
    )

    await opener.click()
    await dialog.waitFor({ state: 'visible' })
    assert.equal(await titleInput.inputValue(), '未完成的工作区草稿')
    assert.equal(
      await dialog.locator('textarea').inputValue(),
      '从工作区返回后继续，保留标题、目标和协调者设置',
    )

    await titleInput.fill('跨页面恢复的协作草稿')
    await dialog.getByRole('button', { name: '前往工作区', exact: true }).click()
    await page.waitForFunction(() => location.hash.startsWith('#/workspaces'))

    await page.goto('/#/collab', { waitUntil: 'domcontentloaded' })
    await page.locator('.cf-page').waitFor({ state: 'visible' })
    await page.getByRole('button', { name: '新建 Run', exact: true }).click()
    await dialog.waitFor({ state: 'visible' })
    assert.equal(await titleInput.inputValue(), '跨页面恢复的协作草稿')
    assert.equal(
      await dialog.locator('textarea').inputValue(),
      '从工作区返回后继续，保留标题、目标和协调者设置',
    )
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'detached' })
    await closePage(page)
  }

  const project = ok(
    await api('POST', '/projects', {
      code: 'CORE',
      name: '协作核心服务',
      path: makeRepo(root, 'CORE'),
      allowedHarnesses: ['PI'],
    }),
    'create phase 13 project',
  ).project
  const workspace = ok(
    await api('POST', '/studio/workspaces', {
      name: '协作体验工作区',
      repos: [{ projectId: project.id, worktree: 'new' }],
    }),
    'create phase 13 workspace',
  ).workspace

  // -------------------------------------------------------------------------
  // 2. The overview is a summary rather than a second Run grid. Light-theme
  //    metadata and status pills keep readable contrast. A list refresh error
  //    preserves cached items and retries in place.
  // -------------------------------------------------------------------------
  {
    const activeRun = makeRun(workspace.id, 'RUN-P13-ACTIVE', {
      title: '支付回调联调',
      goal: '核对重试、幂等与监控告警',
      state: 'active',
    })
    const openRun = makeRun(workspace.id, 'RUN-P13-OPEN', {
      title: '发布前检查',
      goal: '等待安排第一项任务',
      state: 'open',
      version: 1,
    })
    const pausedRun = makeRun(workspace.id, 'RUN-P13-PAUSED', {
      title: '迁移方案评估',
      goal: '暂停后保留现场',
      state: 'paused',
      version: 3,
    })
    const doneRun = makeRun(workspace.id, 'RUN-P13-DONE', {
      title: '灰度发布复盘',
      goal: '整理归档证据',
      state: 'completed',
      version: 5,
      closedAt: iso(-10_000),
    })
    const fixture = makeFixture(activeRun, {
      runs: [activeRun, openRun, pausedRun, doneRun],
    })
    const page = await newPage({ width: 1440, height: 900 }, { lightTheme: true })
    await installCollabMock(page, fixture)
    await page.goto('/#/collab', { waitUntil: 'domcontentloaded' })
    await page.locator('.cf-collab-overview').waitFor({ state: 'visible' })

    assert.equal(await page.locator('html').getAttribute('data-theme'), 'light')
    assert.equal(await page.locator('.cf-run-grid').count(), 0)
    assert.equal(await page.locator('.cf-overview-grid .cf-overview-card').count(), 4)
    assert.equal(await page.locator('.cf-run-item').count(), 4)
    assert.equal(
      await page.locator('.cf-collab-main-pane .cf-run-item').count(),
      0,
      'the main overview should not repeat the sidebar Run list',
    )
    assert.match(
      await page.locator('.cf-overview-attention').innerText(),
      /待处理摘要/,
    )

    const contrasts = await readContrast(page, [
      '.cf-topbar-title .cf-muted',
      '.cf-collab-side-filters .cf-filter > span',
      '.cf-run-item-goal',
      '.cf-run-item-meta',
      '.cf-page .cf-pill--ok',
      '.cf-page .cf-pill--warn',
      '.cf-page .cf-pill--info',
      '.cf-page .cf-pill--muted',
    ])
    for (const sample of contrasts) {
      assert.equal(sample.missing, undefined, `missing contrast sample ${sample.selector}`)
      assert.ok(
        sample.contrast >= 4.5,
        `${sample.selector} contrast ${sample.contrast.toFixed(2)} is below 4.5`,
      )
    }

    const syncedText = await page.locator('.cf-list-freshness').innerText()
    fixture.listFailure = true
    await page.getByRole('button', { name: '刷新协作 Run 列表', exact: true }).click()
    const listAlert = page.locator('.cf-list-alert')
    await listAlert.waitFor({ state: 'visible' })
    assert.match(await listAlert.innerText(), /协作 Run 列表刷新失败/)
    assert.match(await listAlert.innerText(), /当前保留/)
    assert.match(await listAlert.innerText(), /成功加载的内容/)
    assert.equal(await page.locator('.cf-run-item').count(), 4)
    assert.match(await page.locator('.cf-list-freshness').innerText(), /列表同步于/)
    assert.ok(syncedText.length > 0)

    fixture.listFailure = false
    fixture.runs[0].title = '重试后同步的支付回调联调'
    await listAlert.getByRole('button', { name: '重试', exact: true }).click()
    await listAlert.waitFor({ state: 'detached' })
    await page.getByText('重试后同步的支付回调联调', { exact: true }).waitFor()
    await page.screenshot({
      path: path.join(artifactDir, 'polish-phase13-overview-light-1440.png'),
    })
    await closePage(page)
  }

  // -------------------------------------------------------------------------
  // 3. Only the action valid for open/active/paused is exposed. While a
  //    lifecycle mutation is pending, competing write actions are disabled.
  //    Detail refresh failures retain cached content and retry in place. Gate
  //    validation feedback reserves space so the card does not jump.
  // -------------------------------------------------------------------------
  {
    const run = makeRun(workspace.id, 'RUN-P13-ACTIONS', {
      title: '生命周期与反馈验证',
      state: 'active',
    })
    const tasks = [
      makeTask(run.id, 'TASK-P13-ACTIONS-1', {
        title: '核对暂停和恢复按钮',
        sortOrder: 1,
      }),
      makeTask(run.id, 'TASK-P13-ACTIONS-2', {
        title: '验证决策门反馈',
        state: 'in_progress',
        sortOrder: 2,
      }),
    ]
    const dispatch = makeDispatch(run.id, 'DISPATCH-P13-ACTIONS', tasks[1].id)
    const gate = makeGate(run.id, 'GATE-P13-ACTIONS')
    const participant = makeParticipant('AGS-P13-ACTIONS')
    const fixture = makeFixture(run, {
      tasks,
      dispatches: [dispatch],
      gates: [gate],
      participants: [participant],
    })

    const page = await newPage()
    await installCollabMock(page, fixture)
    await page.goto(`/#/collab/${run.id}`, { waitUntil: 'domcontentloaded' })
    await page.locator('.cf-board-page').waitFor({ state: 'visible' })
    const actions = page.locator('.cf-run-actions')
    const pause = actions.getByRole('button', { name: '暂停', exact: true })
    const resume = actions.getByRole('button', { name: '恢复', exact: true })
    const start = actions.getByRole('button', { name: '启动', exact: true })
    await pause.waitFor({ state: 'visible' })
    assert.equal(await resume.count(), 0)
    assert.equal(await start.count(), 0)

    fixture.patchHold = deferred()
    await pause.click()
    await page.waitForFunction(
      () =>
        Array.from(document.querySelectorAll('.cf-run-actions button')).some(
          (node) => node.textContent?.trim() === '暂停中…',
        ),
    )
    assert.equal(
      await actions.getByRole('button', { name: '关闭 Run', exact: true }).isDisabled(),
      true,
      'closing should be disabled while pause is pending',
    )
    assert.equal(
      await actions.locator('summary[aria-label="更多 Run 操作"]').getAttribute('aria-disabled'),
      'true',
      'the overflow write menu should be disabled while pause is pending',
    )
    fixture.patchHold.resolve()
    await resume.waitFor({ state: 'visible' })
    assert.equal(await pause.count(), 0)
    assert.equal(await start.count(), 0)

    await resume.click()
    await pause.waitFor({ state: 'visible' })
    assert.equal(await resume.count(), 0)
    assert.equal(await start.count(), 0)

    fixture.detail.run.state = 'open'
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.locator('.cf-board-page').waitFor({ state: 'visible' })
    await start.waitFor({ state: 'visible' })
    assert.equal(await pause.count(), 0)
    assert.equal(await resume.count(), 0)

    fixture.detailFailure = true
    await page
      .getByRole('button', { name: '刷新 Run 详情', exact: true })
      .click()
    const detailAlert = page.locator('.cf-inline-alert--error').filter({
      hasText: '刷新详情失败',
    })
    await detailAlert.waitFor({ state: 'visible' })
    assert.match(await detailAlert.innerText(), /模拟详情刷新失败/)
    assert.match(await detailAlert.innerText(), /上次成功同步的数据/)
    assert.match(await page.locator('.cf-run-title-block').innerText(), /生命周期与反馈验证/)

    fixture.detailFailure = false
    fixture.detail.run.goal = '重试后恢复的协作目标'
    await detailAlert.getByRole('button', { name: '重试', exact: true }).click()
    await detailAlert.waitFor({ state: 'detached' })
    await page.locator('.cf-run-goal').filter({
      hasText: '重试后恢复的协作目标',
    }).waitFor({ state: 'visible' })

    const gateCard = page.locator('.cf-gate-card').filter({
      hasText: '确认是否进入下一阶段',
    })
    await gateCard.waitFor({ state: 'visible' })
    const beforeGateError = await gateCard.evaluate((node) => ({
      card: node.getBoundingClientRect().height,
      feedback: node.querySelector('.cf-gate-feedback')?.getBoundingClientRect().height,
    }))
    await gateCard.getByRole('button', { name: '解决决策门', exact: true }).click()
    const gateError = gateCard.locator('.cf-gate-feedback .cf-error')
    await gateError.waitFor({ state: 'visible' })
    assert.match(await gateError.innerText(), /请填写或选择裁决结果/)
    const afterGateError = await gateCard.evaluate((node) => ({
      card: node.getBoundingClientRect().height,
      feedback: node.querySelector('.cf-gate-feedback')?.getBoundingClientRect().height,
    }))
    assert.ok(
      Math.abs(afterGateError.card - beforeGateError.card) <= 0.5,
      `gate card moved when validation appeared: ${JSON.stringify({
        beforeGateError,
        afterGateError,
      })}`,
    )
    assert.ok(
      Math.abs(afterGateError.feedback - beforeGateError.feedback) <= 0.5,
      'gate feedback slot should keep a stable height',
    )
    await page.screenshot({
      path: path.join(artifactDir, 'polish-phase13-run-feedback-1440.png'),
    })
    await closePage(page)
  }

  // -------------------------------------------------------------------------
  // 4. Reset feedback keeps the confirmation dialog stable. After success the
  //    list, detail, tasks, dispatches and participants update immediately,
  //    the task board switches to the list view, and a delayed stale detail
  //    response cannot restore the pre-reset data. Menu motion also honors
  //    reduced-motion preferences.
  // -------------------------------------------------------------------------
  {
    const run = makeRun(workspace.id, 'RUN-P13-RESET', {
      title: '重置活动项同步验证',
      state: 'active',
      participantCount: 2,
      activeWorkers: 1,
    })
    const tasks = [
      makeTask(run.id, 'TASK-P13-RESET-1', {
        title: '尚未开始的发布检查',
        sortOrder: 1,
      }),
      makeTask(run.id, 'TASK-P13-RESET-2', {
        title: '正在运行的回归测试',
        state: 'in_progress',
        sortOrder: 2,
      }),
    ]
    const dispatch = makeDispatch(run.id, 'DISPATCH-P13-RESET', tasks[1].id)
    const participants = [
      makeParticipant('AGS-P13-RESET-1', { title: '协调者' }),
      makeParticipant('AGS-P13-RESET-2', { title: '执行 Worker' }),
    ]
    const gate = makeGate(run.id, 'GATE-P13-RESET')
    const fixture = makeFixture(run, {
      tasks,
      dispatches: [dispatch],
      gates: [gate],
      participants,
    })
    fixture.staleAfterReset = true

    const page = await newPage()
    await installCollabMock(page, fixture)
    await page.goto(`/#/collab/${run.id}`, { waitUntil: 'domcontentloaded' })
    await page.locator('.cf-board-page').waitFor({ state: 'visible' })

    const more = page.locator('summary[aria-label="更多 Run 操作"]')
    await more.click()
    const menu = page.locator('.cf-run-more-menu')
    await menu.waitFor({ state: 'visible' })
    assert.equal(
      await menu.evaluate((node) => getComputedStyle(node).animationName),
      'cf-menu-in',
    )
    await page.keyboard.press('Escape')
    const menuAfterEscape = await page.evaluate(() => {
      const details = document.querySelector('.cf-run-more')
      return {
        hash: location.hash,
        hasBoard: Boolean(document.querySelector('.cf-board-page')),
        hasDetails: details instanceof HTMLDetailsElement,
        open: details instanceof HTMLDetailsElement ? details.open : null,
      }
    })
    assert.equal(
      menuAfterEscape.open,
      false,
      `Escape should close the Run menu: ${JSON.stringify(menuAfterEscape)}`,
    )
    assert.equal(
      await more.evaluate((node) => node === document.activeElement),
      true,
      'closing the menu with Escape should restore focus to its trigger',
    )

    await page.emulateMedia({ reducedMotion: 'reduce' })
    await more.click()
    await menu.waitFor({ state: 'visible' })
    assert.equal(
      await menu.evaluate((node) => getComputedStyle(node).animationName),
      'none',
    )
    await page.keyboard.press('Escape')
    await page.emulateMedia({ reducedMotion: 'no-preference' })

    await more.click()
    await menu.getByRole('menuitem').click()
    const dialog = page.locator('dialog.cf-dialog')
    await dialog.waitFor({ state: 'visible' })
    assert.match(await dialog.innerText(), /重置协作 Run「重置活动项同步验证」/)
    const cancel = dialog.getByRole('button', { name: '返回', exact: true })
    assert.equal(
      await cancel.evaluate((node) => node === document.activeElement),
      true,
      'the safe cancel action should receive initial focus',
    )
    const confirm = dialog.getByRole('button', {
      name: '将活动项标记为已取消',
      exact: true,
    })
    const beforeConfirmError = await dialog.evaluate((node) => ({
      dialog: node.getBoundingClientRect().height,
      feedback: node.querySelector('.cf-confirm-feedback')?.getBoundingClientRect().height,
    }))
    fixture.resetFailure = true
    await confirm.click()
    const confirmError = dialog.locator('.cf-confirm-feedback .cf-error')
    await confirmError.waitFor({ state: 'visible' })
    assert.match(await confirmError.innerText(), /模拟重置失败/)
    const afterConfirmError = await dialog.evaluate((node) => ({
      dialog: node.getBoundingClientRect().height,
      feedback: node.querySelector('.cf-confirm-feedback')?.getBoundingClientRect().height,
    }))
    assert.ok(
      Math.abs(afterConfirmError.dialog - beforeConfirmError.dialog) <= 0.5,
      `confirm dialog moved when the error appeared: ${JSON.stringify({
        beforeConfirmError,
        afterConfirmError,
      })}`,
    )
    assert.ok(
      Math.abs(afterConfirmError.feedback - beforeConfirmError.feedback) <= 0.5,
      'confirm feedback slot should keep a stable height',
    )

    fixture.resetFailure = false
    fixture.afterResetBarrier = deferred()
    try {
      await confirm.click()
      await dialog.waitFor({ state: 'detached' })
      await page.waitForFunction(
        () => document.querySelector('.cf-board-page')?.getAttribute('aria-busy') === 'true',
      )
      await page.locator('.cf-task-list').waitFor({ state: 'visible' })
      assert.equal(await page.locator('.cf-board').count(), 0)
      assert.equal(await page.locator('.cf-task-list-row').count(), 2)
      const rowsText = await page.locator('.cf-task-list').innerText()
      assert.match(rowsText, /尚未开始的发布检查/)
      assert.match(rowsText, /正在运行的回归测试/)
      assert.equal((rowsText.match(/已取消/g) ?? []).length >= 2, true)
      assert.match(
        await page.locator('.cf-run-meta').innerText(),
        /任务 2 · 未完成 0 · 已完成 0 · 已取消 2/,
      )
      assert.match(await page.locator('.cf-task-stats').innerText(), /未完成 0/)
      assert.match(await page.locator('.cf-task-stats').innerText(), /已取消 2/)
      assert.match(await page.locator('.cf-sync-freshness').innerText(), /正在同步详情/)

      const activeListItem = page.locator('.cf-run-item.is-active')
      assert.match(await activeListItem.innerText(), /0 未完成任务/)
      assert.match(await activeListItem.innerText(), /2 已取消/)

      const participantCards = page.locator('.cf-participant-card')
      assert.equal(await participantCards.count(), 2)
      for (let index = 0; index < 2; index += 1) {
        assert.match(await participantCards.nth(index).innerText(), /已离开/)
      }
    } finally {
      fixture.afterResetBarrier.resolve()
      fixture.afterResetBarrier = null
    }

    await page.waitForFunction(
      () => document.querySelector('.cf-board-page')?.getAttribute('aria-busy') !== 'true',
    )
    await page.locator('.cf-task-list').waitFor({ state: 'visible' })
    assert.equal(await page.locator('.cf-task-list-row').count(), 2)
    assert.match(
      await page.locator('.cf-run-meta').innerText(),
      /任务 2 · 未完成 0 · 已完成 0 · 已取消 2/,
    )
    assert.match(
      await page.locator('.cf-run-item.is-active').innerText(),
      /2 已取消/,
    )
    const participantsAfterStale = page.locator('.cf-participant-card')
    for (let index = 0; index < 2; index += 1) {
      assert.match(await participantsAfterStale.nth(index).innerText(), /已离开/)
    }

    await page.getByRole('tab', { name: /Workers \/ 派发/ }).click()
    const dispatchCard = page.locator('.cf-dispatch-card')
    await dispatchCard.waitFor({ state: 'visible' })
    assert.match(await dispatchCard.innerText(), /已取消/)
    await page.getByRole('tab', { name: /任务板/ }).click()
    await page.locator('.cf-task-list').waitFor({ state: 'visible' })
    await page.screenshot({
      path: path.join(artifactDir, 'polish-phase13-reset-1440.png'),
    })
    await closePage(page)
  }

  // -------------------------------------------------------------------------
  // 5. A closed Run opens its task history in the compact list view. At
  //    1024x680 the first historical task is visible on the initial screen.
  //    The on-demand gate/participant aside exposes history without write
  //    controls for open gates, new gates or participants.
  // -------------------------------------------------------------------------
  {
    const run = makeRun(workspace.id, 'RUN-P13-CLOSED', {
      title: '已完成的历史协作 Run',
      goal: '保留任务、消息与决策记录',
      state: 'completed',
      version: 8,
      closedAt: iso(-5_000),
      participantCount: 1,
      activeWorkers: 0,
      taskStats: { canceled: 1, done: 1 },
    })
    const tasks = [
      makeTask(run.id, 'TASK-P13-CLOSED-1', {
        title: '历史首项任务：核对发布证据',
        state: 'canceled',
        sortOrder: 1,
        updatedAt: iso(-30_000),
      }),
      makeTask(run.id, 'TASK-P13-CLOSED-2', {
        title: '历史已完成任务：整理复盘记录',
        state: 'done',
        sortOrder: 2,
        updatedAt: iso(-20_000),
        completedAt: iso(-20_000),
      }),
    ]
    const participant = makeParticipant('AGS-P13-CLOSED', {
      active: false,
      leftAt: iso(-8_000),
      state: 'stopped',
    })
    const gate = makeGate(run.id, 'GATE-P13-CLOSED', {
      title: '历史待裁决门',
      description: '关闭前仍未裁决，历史记录只读保留',
    })
    const fixture = makeFixture(run, {
      tasks,
      participants: [participant],
      gates: [gate],
      dispatches: [
        makeDispatch(run.id, 'DISPATCH-P13-CLOSED', tasks[0].id, {
          state: 'canceled',
          settledAt: iso(-15_000),
          error: 'run_closed',
        }),
      ],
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
    assert.equal(
      await page.locator('.cf-collab-side').evaluate((node) => getComputedStyle(node).display),
      'none',
      'the Run list should fold away from the detail view at 1024px',
    )

    const firstTask = page.locator('.cf-task-list-row').first()
    await firstTask.waitFor({ state: 'visible' })
    assert.match(await firstTask.innerText(), /历史已完成任务：整理复盘记录/)
    const firstTaskBox = await firstTask.boundingBox()
    const viewport = page.viewportSize()
    assert.ok(firstTaskBox, 'first historical task should have a layout box')
    assert.ok(
      firstTaskBox.y >= 0 && firstTaskBox.y + firstTaskBox.height <= viewport.height + 1,
      `first historical task should be fully visible at 1024x680: ${JSON.stringify({
        box: firstTaskBox,
        viewport,
      })}`,
    )

    const gateToggle = page
      .locator('.cf-aside-toggles')
      .getByRole('button', { name: /决策门/ })
    assert.equal(await gateToggle.getAttribute('aria-controls'), 'cf-collab-aside')
    assert.equal(await gateToggle.getAttribute('aria-expanded'), 'false')
    await gateToggle.click()
    assert.equal(await gateToggle.getAttribute('aria-expanded'), 'true')
    const aside = page.locator('#cf-collab-aside')
    await aside.waitFor({ state: 'visible' })
    assert.equal(await aside.getAttribute('data-open'), 'true')

    const gateSection = aside.locator('.cf-aside-section[aria-label="决策门"]')
    assert.equal(
      await gateSection.getByRole('button', { name: '新建', exact: true }).isDisabled(),
      true,
      'closed Runs should not allow creating gates',
    )
    assert.equal(await gateSection.locator('.cf-gate-resolve').count(), 0)
    assert.match(
      await gateSection.locator('.cf-gate-readonly').innerText(),
      /仅保留待裁决记录，不能再提交裁决/,
    )
    const participantSection = aside.locator(
      '.cf-aside-section[aria-label="参与者"]',
    )
    assert.equal(
      await participantSection
        .getByRole('button', { name: '添加', exact: true })
        .isDisabled(),
      true,
      'closed Runs should not allow adding participants',
    )
    await page.screenshot({
      path: path.join(artifactDir, 'polish-phase13-closed-history-1024x680.png'),
    })
    await closePage(page)
  }

  assert.deepEqual(errors, [])
  console.log('[studio-polish-phase13] browser verification passed')
}

main()
  .catch((error) => {
    console.error('[studio-polish-phase13] FAILED:', error)
    if (errors.length) {
      console.error('[studio-polish-phase13] page errors:', JSON.stringify(errors))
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
      console.error('[studio-polish-phase13] cleanup warning:', error)
    }
    try {
      await removeRoot(root)
    } catch (error) {
      console.error('[studio-polish-phase13] cleanup warning:', error)
    }
  })
