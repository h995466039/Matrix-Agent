// Eleventh desktop polish pass: orchestration composer collapse, approval dock,
// conflict receipts, decision result deduplication and manual workflow copy.
//
// Run after `npm run build`:
//   node tests/e2e/studio-polish-phase11.mjs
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
let server = null
let browser = null
let context = null
const errors = []

function okBody(data) {
  return { ok: true, data }
}

function errorBody(code, message) {
  return { ok: false, error: { code, message } }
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

async function installWorkflowList(page, items = []) {
  await page.route('**/api/v1/studio/workflows**', async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    if (
      request.method() !== 'GET' ||
      url.pathname !== '/api/v1/studio/workflows'
    ) {
      await route.continue()
      return
    }
    await fulfillJson(route, 200, okBody({ items, nextCursor: null }))
  })
}

async function seedRecentRunsAndOpen(page, runs) {
  await page.goto('/#/orchestration', { waitUntil: 'domcontentloaded' })
  await page.locator('#prefContent[data-page="orchestration"]').waitFor({ state: 'visible' })
  await page.evaluate((items) => {
    localStorage.setItem('matrix.studio.orchestration.recentRuns', JSON.stringify(items))
  }, runs)
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.locator('#prefContent[data-page="orchestration"]').waitFor({ state: 'visible' })
  await page.locator('.page-orch').waitFor({ state: 'visible' })
}

function makeStep(owner, projectId, overrides = {}) {
  return {
    stepId: 'INV',
    title: '调查发布范围',
    owner,
    projectId,
    state: 'completed',
    attempts: [],
    ...overrides,
  }
}

async function main() {
  fs.mkdirSync(artifactDir, { recursive: true })
  server = await startRelay({ root, demoCatalog: true, fakeHarnesses: true })
  const api = apiFactory(server)
  const project = ok(
    await api('POST', '/projects', {
      code: 'CORE',
      name: '核心发布服务',
      path: makeRepo(root, 'CORE'),
      allowedHarnesses: ['PI'],
    }),
    'register workflow project',
  ).project
  const targets = ok(await api('GET', '/studio/targets?limit=100'), 'list workflow targets').items
  const ownerTarget =
    targets.find((item) => item.kind === 'team') ??
    targets.find((item) => item.kind === 'agent') ??
    targets.find((item) => item.kind === 'bot') ??
    targets[0]
  assert.ok(ownerTarget, 'demo catalog should expose a workflow target')
  const owner = {
    kind: ownerTarget.kind,
    id: ownerTarget.id,
    version: ownerTarget.version,
  }

  browser = await launchBrowser(false)
  context = await browser.newContext({
    baseURL: server.baseUrl,
    viewport: { width: 1440, height: 900 },
    timezoneId: 'Asia/Shanghai',
  })

  // -------------------------------------------------------------------------
  // 1. Existing runs collapse the planner. The compact summary keeps the run
  //    title, project and mode, expands long goals, and restores draft
  //    parameters and scroll position when returning to create.
  // -------------------------------------------------------------------------
  {
    const page = await newPage({ width: 1024, height: 680 })
    const runId = 'WF-R-PHASE11-COMPOSE'
    const longGoal =
      '核对跨区域发布服务与支付平台的发布变更，逐项验证回滚脚本、数据库迁移与监控告警，并在确认全部证据后起草灰度公告。'
    const recent = [
      {
        runId,
        title: longGoal.slice(0, 80),
        state: 'completed',
        projectLabel: 'CORE',
        at: Date.now(),
      },
    ]
    await installWorkflowList(page)
    await page.route('**/api/v1/studio/workflow-runs/**', async (route) => {
      const request = route.request()
      const url = new URL(request.url())
      if (url.pathname.endsWith('/events')) {
        await fulfillJson(route, 200, okBody({ items: [], nextAfter: 0 }))
        return
      }
      if (request.method() === 'GET' && url.pathname.endsWith(runId)) {
        await fulfillJson(
          route,
          200,
          okBody({
            runId,
            workflowId: null,
            conversationId: 'conv-phase11-compose',
            goal: longGoal,
            state: 'completed',
            revision: 2,
            execute: true,
            steps: [
              makeStep(owner, project.id, { stepId: 'INV', title: '核对发布清单' }),
              makeStep(owner, project.id, {
                stepId: 'ROLLBACK',
                title: '验证回滚脚本',
                dependsOn: ['INV'],
                state: 'completed',
              }),
              makeStep(owner, project.id, {
                stepId: 'SUMMARY',
                title: '整理灰度公告',
                dependsOn: ['ROLLBACK'],
                state: 'completed',
              }),
            ],
          }),
        )
        return
      }
      await route.continue()
    })

    await seedRecentRunsAndOpen(page, recent)
    const summary = page.locator('.af-compose-summary')
    await summary.waitFor({ state: 'visible' })
    assert.equal(await page.locator('.af-compose').count(), 0)
    assert.equal(await page.locator('.af-goal').count(), 0, 'goal should not repeat below the summary')
    const summaryText = await summary.innerText()
    assert.match(summaryText, /CORE/)
    assert.match(summaryText, /目标驱动 · 正式执行/)

    await summary.getByRole('button', { name: '展开目标', exact: true }).click()
    assert.equal(
      await summary.evaluate((node) => node.classList.contains('is-goal-expanded')),
      true,
    )
    assert.match(await summary.innerText(), /监控告警/)
    await summary.getByRole('button', { name: '收起目标', exact: true }).click()

    await summary.getByRole('button', { name: '新建计划', exact: true }).click()
    await page.locator('.af-compose').waitFor({ state: 'visible' })
    const goalInput = page.locator('textarea[name="afGoal"]')
    await goalInput.fill('保留的创建草稿：核对发布与回滚')
    await page.getByLabel('项目范围').selectOption('selected')
    await page.getByLabel('审批方式').selectOption('before_summary')
    await page.getByLabel('执行方式').selectOption('execute')
    const scrollBefore = await page.evaluate(() => {
      const scroller = document.querySelector('#prefContent')
      scroller.scrollTop = 80
      return scroller.scrollTop
    })
    assert.ok(scrollBefore > 20, `composer view should scroll before collapse: ${scrollBefore}`)

    await page.locator('.af-compose-collapse').evaluate((button) => button.click())
    await summary.waitFor({ state: 'visible' })
    await summary.locator('.btn').evaluate((button) => button.click())
    await page.locator('.af-compose').waitFor({ state: 'visible' })
    await page.waitForFunction(
      (expected) => {
        const scroller = document.querySelector('#prefContent')
        return scroller && Math.abs(scroller.scrollTop - expected) <= 2
      },
      scrollBefore,
    )
    assert.equal(await goalInput.inputValue(), '保留的创建草稿：核对发布与回滚')
    assert.equal(await page.getByLabel('项目范围').inputValue(), 'selected')
    assert.equal(await page.getByLabel('审批方式').inputValue(), 'before_summary')
    assert.equal(await page.getByLabel('执行方式').inputValue(), 'execute')
    await closePage(page)
  }

  // -------------------------------------------------------------------------
  // 2. At 1024x680 a waiting gate keeps the decision object, note and both
  //    actions visible. The body scrolls independently, the dock stays fixed,
  //    and keyboard focus never lands behind the fold.
  // -------------------------------------------------------------------------
  {
    const page = await newPage({ width: 1024, height: 680 })
    const runId = 'WF-R-PHASE11-APPROVAL'
    const recent = [
      {
        runId,
        title: '人工确认发布边界',
        state: 'waiting_decision',
        projectLabel: 'CORE',
        at: Date.now(),
      },
    ]
    await installWorkflowList(page)
    await page.route('**/api/v1/studio/workflow-runs/**', async (route) => {
      const request = route.request()
      const url = new URL(request.url())
      if (url.pathname.endsWith('/events')) {
        await fulfillJson(
          route,
          200,
          okBody({
            items: [
              {
                seq: 1,
                runId,
                revision: 1,
                kind: 'gate',
                stepId: 'GATE',
                time: '2026-12-28T09:00:00.000Z',
                text: '等待人工确认发布边界。',
              },
            ],
            nextAfter: 1,
          }),
        )
        return
      }
      if (request.method() === 'GET' && url.pathname.endsWith(runId)) {
        await fulfillJson(
          route,
          200,
          okBody({
            runId,
            workflowId: 'WF-PHASE11-GATE',
            definitionVersion: 1,
            conversationId: 'conv-phase11-gate',
            goal: '人工确认发布边界',
            state: 'waiting_decision',
            revision: 1,
            execute: true,
            steps: [
              makeStep(owner, project.id, {
                stepId: 'INV',
                title: '调查发布范围',
                state: 'completed',
              }),
              makeStep(owner, project.id, {
                stepId: 'GATE',
                title: '人工确认发布边界',
                dependsOn: ['INV'],
                gate: true,
                state: 'waiting_decision',
                attempts: [
                  {
                    attemptId: 'ATT-GATE-1',
                    state: 'waiting_decision',
                    messages: [
                      {
                        role: 'system',
                        text: '已汇总交易服务、支付平台与回滚脚本的检查结果，等待人工确认。',
                        time: '2026-12-28T09:00:00.000Z',
                      },
                      {
                        role: 'system',
                        text: '风险提示：数据库迁移需要先执行只读校验，再放行灰度发布。',
                        time: '2026-12-28T09:00:03.000Z',
                      },
                      {
                        role: 'system',
                        text: '请确认是否允许继续派发下游步骤。',
                        time: '2026-12-28T09:00:06.000Z',
                      },
                      {
                        role: 'system',
                        text: '补充核对：交易服务没有未发布的数据库迁移，支付平台已完成只读回放。',
                        time: '2026-12-28T09:00:09.000Z',
                      },
                      {
                        role: 'system',
                        text: '补充核对：灰度公告草稿已生成，当前仅等待人工批准，不会自动发布。',
                        time: '2026-12-28T09:00:12.000Z',
                      },
                    ],
                    tools: [
                      { name: 'inspect', detail: '核对三个项目的发布变更与回滚说明' },
                      { name: 'inspect', detail: '确认监控告警阈值已经配置' },
                      { name: 'inspect', detail: '确认数据库迁移支持只读回放与安全回滚' },
                      { name: 'inspect', detail: '确认灰度公告草稿尚未对外发布' },
                    ],
                  },
                ],
              }),
            ],
          }),
        )
        return
      }
      await route.continue()
    })

    await seedRecentRunsAndOpen(page, recent)
    const worker = page.locator('.ow-worker--docked')
    await worker.waitFor({ state: 'visible' })
    await page.locator('.ow-worker-dock').waitFor({ state: 'visible' })
    const note = worker.locator('textarea.page-note')
    const reject = worker.getByRole('button', { name: '退回', exact: true })
    const approve = worker.getByRole('button', { name: '批准继续', exact: true })
    await Promise.all([
      note.waitFor({ state: 'visible' }),
      reject.waitFor({ state: 'visible' }),
      approve.waitFor({ state: 'visible' }),
    ])

    const geometry = await page.evaluate(() => {
      const rectOf = (node) => {
        const box = node.getBoundingClientRect()
        return { top: box.top, bottom: box.bottom, left: box.left, right: box.right }
      }
      const workerNode = document.querySelector('.ow-worker--docked')
      const bodyNode = document.querySelector('.ow-worker-body')
      const streamNode = bodyNode.querySelector('.ow-stream')
      const dockNode = document.querySelector('.ow-worker-dock')
      const noteNode = workerNode.querySelector('textarea.page-note')
      const rejectNode = [...workerNode.querySelectorAll('button')].find(
        (button) => button.textContent?.trim() === '退回',
      )
      const approveNode = [...workerNode.querySelectorAll('button')].find(
        (button) => button.textContent?.trim() === '批准继续',
      )
      const stepTitle = workerNode.querySelector('.ow-worker-body .dt-head b')
      return {
        viewportHeight: window.innerHeight,
        worker: rectOf(workerNode),
        body: rectOf(bodyNode),
        dock: rectOf(dockNode),
        note: rectOf(noteNode),
        reject: rectOf(rejectNode),
        approve: rectOf(approveNode),
        stepTitle: rectOf(stepTitle),
        bodyOverflow: getComputedStyle(bodyNode).overflowY,
        bodyScrollable: bodyNode.scrollHeight > bodyNode.clientHeight + 5,
        streamOverflow: streamNode ? getComputedStyle(streamNode).overflowY : null,
        streamScrollable: streamNode
          ? streamNode.scrollHeight > streamNode.clientHeight + 5
          : false,
      }
    })
    assert.equal(geometry.bodyOverflow, 'auto')
    assert.ok(
      geometry.bodyScrollable || geometry.streamScrollable,
      `approval body or attempt stream should scroll independently: ${JSON.stringify(geometry)}`,
    )
    for (const [name, box] of Object.entries({
      stepTitle: geometry.stepTitle,
      note: geometry.note,
      reject: geometry.reject,
      approve: geometry.approve,
    })) {
      assert.ok(box.top >= 0 && box.bottom <= geometry.viewportHeight + 0.5, `${name} is outside 680px viewport`)
    }
    assert.ok(geometry.worker.top >= 0 && geometry.worker.bottom <= geometry.viewportHeight + 0.5)
    assert.ok(geometry.dock.top >= geometry.body.top)

    const dockTopBefore = await page.locator('.ow-worker-dock').evaluate((node) => node.getBoundingClientRect().top)
    await page.locator('.ow-worker-body').evaluate((node) => {
      node.scrollTop = node.scrollHeight
      const stream = node.querySelector('.ow-stream')
      if (stream) stream.scrollTop = stream.scrollHeight
    })
    const dockTopAfter = await page.locator('.ow-worker-dock').evaluate((node) => node.getBoundingClientRect().top)
    assert.ok(Math.abs(dockTopAfter - dockTopBefore) <= 1, 'decision dock moved while body scrolled')

    await note.focus()
    await page.keyboard.press('Tab')
    assert.equal(
      await page.evaluate(() => document.activeElement?.textContent?.trim()),
      '退回',
    )
    const rejectFocused = await reject.evaluate((node) => {
      const box = node.getBoundingClientRect()
      return { top: box.top, bottom: box.bottom }
    })
    assert.ok(rejectFocused.top >= 0 && rejectFocused.bottom <= 680)
    await page.keyboard.press('Tab')
    assert.equal(
      await page.evaluate(() => document.activeElement?.textContent?.trim()),
      '批准继续',
    )
    const approveFocused = await approve.evaluate((node) => {
      const box = node.getBoundingClientRect()
      return { top: box.top, bottom: box.bottom }
    })
    assert.ok(approveFocused.top >= 0 && approveFocused.bottom <= 680)
    await page.screenshot({
      path: path.join(artifactDir, 'polish-phase11-approval-dock-1024x680.png'),
    })
    await closePage(page)
  }

  // -------------------------------------------------------------------------
  // 3. A version conflict shows one refreshed receipt with the changed object
  //    and current action. "View change" reveals details; only a failed refresh
  //    offers "Reload".
  // -------------------------------------------------------------------------
  {
    const page = await newPage()
    const runId = 'WF-R-PHASE11-CONFLICT'
    const makeRun = (state, stepState, revision) => ({
      runId,
      workflowId: 'WF-PHASE11-GATE',
      definitionVersion: 1,
      conversationId: 'conv-phase11-conflict',
      goal: '人工确认发布边界',
      state,
      revision,
      execute: true,
      steps: [
        makeStep(owner, project.id, {
          stepId: 'GATE',
          title: '人工确认发布边界',
          gate: stepState === 'waiting_decision',
          state: stepState,
          attempts: [
            {
              attemptId: 'ATT-CONFLICT-1',
              state: stepState,
              messages: [],
            },
          ],
        }),
      ],
    })
    let conflicted = false
    await installWorkflowList(page)
    await page.route('**/api/v1/studio/workflow-runs/**', async (route) => {
      const request = route.request()
      const url = new URL(request.url())
      if (url.pathname.endsWith('/actions') && request.method() === 'POST') {
        conflicted = true
        await fulfillJson(
          route,
          409,
          errorBody('VERSION_CONFLICT', '运行状态已变化，请刷新后重试。'),
        )
        return
      }
      if (url.pathname.endsWith('/events')) {
        const items = conflicted
          ? [
              {
                seq: 2,
                runId,
                revision: 2,
                kind: 'hold',
                stepId: 'GATE',
                time: '2026-12-28T09:10:00.000Z',
                text: '另一端的更新：步骤改为等待答复。',
              },
            ]
          : []
        await fulfillJson(route, 200, okBody({ items, nextAfter: items.length }))
        return
      }
      if (request.method() === 'GET' && url.pathname.endsWith(runId)) {
        await fulfillJson(
          route,
          200,
          okBody(
            conflicted
              ? makeRun('waiting_reply', 'waiting_reply', 2)
              : makeRun('waiting_decision', 'waiting_decision', 1),
          ),
        )
        return
      }
      await route.continue()
    })

    await seedRecentRunsAndOpen(page, [
      {
        runId,
        title: '人工确认发布边界',
        state: 'waiting_decision',
        projectLabel: 'CORE',
        at: Date.now(),
      },
    ])
    await page.getByRole('button', { name: '批准继续', exact: true }).click()
    const receipt = page.locator('.page-conflict-receipt')
    await receipt.waitFor({ state: 'visible' })
    const receiptText = await receipt.innerText()
    assert.match(receiptText, /未能批准/)
    assert.match(receiptText, /步骤「人工确认发布边界」/)
    assert.match(receiptText, /等待决策/)
    assert.match(receiptText, /等待答复/)
    assert.match(receiptText, /修订 2/)
    assert.doesNotMatch(receiptText, /请刷新后重试/)
    assert.doesNotMatch(receiptText, /已刷新.*请刷新/)
    const changeButton = receipt.getByRole('button', { name: '查看本次变更', exact: true })
    await changeButton.click()
    const detailText = await receipt.innerText()
    assert.match(detailText, /状态：等待决策 → 等待答复/)
    assert.match(detailText, /最近事件：hold：另一端的更新/)
    assert.match(detailText, /服务回执：运行状态已变化/)
    assert.equal(
      await receipt.locator('button[aria-expanded]').getAttribute('aria-expanded'),
      'true',
    )
    await page.screenshot({
      path: path.join(artifactDir, 'polish-phase11-conflict-refreshed-1440.png'),
    })
    await closePage(page)

    const failedRunId = 'WF-R-PHASE11-CONFLICT-RETRY'
    let failedConflicted = false
    let failRefresh = true
    const failedRun = (state, stepState, revision) => ({
      ...makeRun(state, stepState, revision),
      runId: failedRunId,
    })
    const failedPage = await newPage()
    await installWorkflowList(failedPage)
    await failedPage.route('**/api/v1/studio/workflow-runs/**', async (route) => {
      const request = route.request()
      const url = new URL(request.url())
      if (url.pathname.endsWith('/actions') && request.method() === 'POST') {
        failedConflicted = true
        await fulfillJson(
          route,
          409,
          errorBody('VERSION_CONFLICT', '运行状态已变化，请刷新后重试。'),
        )
        return
      }
      if (url.pathname.endsWith('/events')) {
        await fulfillJson(route, 200, okBody({ items: [], nextAfter: 0 }))
        return
      }
      if (request.method() === 'GET' && url.pathname.endsWith(failedRunId)) {
        if (failedConflicted && failRefresh) {
          await fulfillJson(route, 503, errorBody('E2E_REFRESH_FAILED', '模拟刷新服务不可用'))
          return
        }
        await fulfillJson(
          route,
          200,
          okBody(
            failedConflicted
              ? failedRun('waiting_reply', 'waiting_reply', 2)
              : failedRun('waiting_decision', 'waiting_decision', 1),
          ),
        )
        return
      }
      await route.continue()
    })
    await seedRecentRunsAndOpen(failedPage, [
      {
        runId: failedRunId,
        title: '人工确认发布边界',
        state: 'waiting_decision',
        projectLabel: 'CORE',
        at: Date.now(),
      },
    ])
    await failedPage.getByRole('button', { name: '批准继续', exact: true }).click()
    const failedReceipt = failedPage.locator('.page-conflict-receipt')
    await failedReceipt.waitFor({ state: 'visible' })
    const failedText = await failedReceipt.innerText()
    assert.match(failedText, /刷新最新状态失败/)
    assert.doesNotMatch(failedText, /已刷新/)
    await failedReceipt.getByRole('button', { name: '重新加载', exact: true }).waitFor()
    failRefresh = false
    await failedReceipt.getByRole('button', { name: '重新加载', exact: true }).click()
    await failedReceipt.waitFor({ state: 'detached' })
    await failedPage.waitForFunction(
      () => document.querySelector('.dt-runbar')?.textContent?.includes('等待答复'),
    )
    await failedPage.getByRole('button', { name: '答复', exact: true }).waitFor()
    await closePage(failedPage)
  }

  // -------------------------------------------------------------------------
  // 4. Decision results render once as a readable approved/rejected summary
  //    with local time and opinion. The raw record is collapsed once, and
  //    toggling it does not move the selected diagram node.
  // -------------------------------------------------------------------------
  {
    const page = await newPage()
    const runId = 'WF-R-PHASE11-DECISION'
    const decidedAt = '2026-12-27T11:46:22.394Z'
    const decisionOutput = {
      decision: 'approved',
      reason: '核对通过，批准继续',
      decidedAt,
    }
    await installWorkflowList(page)
    await page.route('**/api/v1/studio/workflow-runs/**', async (route) => {
      const request = route.request()
      const url = new URL(request.url())
      if (url.pathname.endsWith('/events')) {
        await fulfillJson(route, 200, okBody({ items: [], nextAfter: 0 }))
        return
      }
      if (request.method() === 'GET' && url.pathname.endsWith(runId)) {
        await fulfillJson(
          route,
          200,
          okBody({
            runId,
            workflowId: 'WF-PHASE11-GATE',
            definitionVersion: 1,
            conversationId: 'conv-phase11-decision',
            goal: '人工确认发布边界',
            state: 'completed',
            revision: 2,
            execute: true,
            steps: [
              makeStep(owner, project.id, {
                stepId: 'INV',
                title: '调查发布范围',
                state: 'completed',
              }),
              makeStep(owner, project.id, {
                stepId: 'GATE',
                title: '人工确认发布边界',
                dependsOn: ['INV'],
                gate: true,
                state: 'completed',
                output: decisionOutput,
                attempts: [
                  {
                    attemptId: 'ATT-DECISION-1',
                    state: 'completed',
                    messages: [
                      {
                        role: 'system',
                        text: '等待本机模拟审批。',
                        time: '2026-12-27T11:46:00.000Z',
                      },
                    ],
                    output: decisionOutput,
                  },
                ],
              }),
            ],
          }),
        )
        return
      }
      await route.continue()
    })
    await seedRecentRunsAndOpen(page, [
      {
        runId,
        title: '人工确认发布边界',
        state: 'completed',
        projectLabel: 'CORE',
        at: Date.now(),
      },
    ])
    await page
      .locator('.dt-map .dt-node')
      .filter({ hasText: '人工确认发布边界' })
      .click()
    const decision = page.locator('.ow-decision-result')
    await decision.waitFor({ state: 'visible' })
    const decisionText = await decision.innerText()
    assert.match(decisionText, /已批准/)
    assert.match(decisionText, /2026-12-27 19:46:22/)
    assert.match(decisionText, /核对通过，批准继续/)
    const visibleBodyText = await page.locator('.ow-worker-body').innerText()
    assert.equal(
      visibleBodyText.split('核对通过，批准继续').length - 1,
      1,
      'approval opinion should appear once before raw details are opened',
    )
    assert.doesNotMatch(visibleBodyText, /"decision"/)
    const rawRecord = page.locator('.ow-raw-record')
    assert.equal(await rawRecord.count(), 1)
    assert.equal(await rawRecord.evaluate((node) => node.open), false)
    const nodeRect = () =>
      page.locator('.dt-map .dt-node[aria-pressed="true"]').evaluate((node) => {
        const box = node.getBoundingClientRect()
        return { x: box.x, y: box.y, width: box.width, height: box.height }
      })
    const before = await nodeRect()
    await rawRecord.locator('summary').click()
    assert.equal(await rawRecord.evaluate((node) => node.open), true)
    const rawText = await rawRecord.locator('.ow-console').innerText()
    assert.match(rawText, /"decision": "approved"/)
    const after = await nodeRect()
    assert.ok(Math.abs(after.x - before.x) <= 1)
    assert.ok(Math.abs(after.y - before.y) <= 1)
    await page.screenshot({
      path: path.join(artifactDir, 'polish-phase11-decision-result-1440.png'),
    })
    await closePage(page)
  }

  // -------------------------------------------------------------------------
  // 5. Manual workflow empty state has one primary entry, concise copy, and
  //    detailed constraints behind "Understand limits". Motion respects the
  //    reduced-motion preference.
  // -------------------------------------------------------------------------
  {
    const page = await newPage()
    await installWorkflowList(page, [])
    await page.goto('/#/orchestration', { waitUntil: 'domcontentloaded' })
    await page.locator('#prefContent[data-page="orchestration"]').waitFor({ state: 'visible' })
    await page.getByRole('tab', { name: /手动工作流/ }).click()
    const empty = page.locator('.page-def-empty')
    await empty.waitFor({ state: 'visible' })
    assert.equal(await page.locator('.af-compose').count(), 0)
    await page.locator('.af-compose-summary').waitFor({ state: 'visible' })
    const emptyText = await empty.innerText()
    assert.match(emptyText, /还没有手动工作流/)
    assert.match(emptyText, /添加步骤和依赖，保存后可运行。/)
    assert.equal(
      await page.getByRole('button', { name: '新建定义', exact: true }).count(),
      1,
      'empty state should expose one primary create action',
    )
    const iconShortcut = page.locator('.af-new')
    assert.match(await iconShortcut.getAttribute('class'), /af-new--icon/)
    assert.equal(await iconShortcut.getAttribute('aria-label'), '打开新建表单')
    await iconShortcut.click()
    const defForm = page.locator('form.page-def-form')
    await defForm.waitFor({ state: 'visible' })
    assert.match(await iconShortcut.locator('svg').getAttribute('class'), /chevron-up/)
    await iconShortcut.click()
    await defForm.waitFor({ state: 'detached' })

    const visibleCopy = await page.locator('.page-orch').innerText()
    assert.doesNotMatch(visibleCopy, /fixture/i)
    assert.doesNotMatch(visibleCopy, /capabilities\.workflows/)
    assert.doesNotMatch(visibleCopy, /受控任务调度器/)
    const limits = page.locator('details.page-def-limits')
    assert.equal(await limits.evaluate((node) => node.open), false)
    await limits.locator('summary').click()
    assert.match(await limits.innerText(), /服务停止后不会继续推进/)
    assert.match(await limits.innerText(), /会话必须已关联步骤所属项目/)

    await page.emulateMedia({ reducedMotion: 'reduce' })
    const animationName = await page
      .locator('.af-compose-summary')
      .evaluate((node) => getComputedStyle(node).animationName)
    assert.equal(animationName, 'none')
    await page.screenshot({
      path: path.join(artifactDir, 'polish-phase11-workflow-empty-1440.png'),
    })
    await closePage(page)
  }

  assert.deepEqual(errors, [])
  console.log('[studio-polish-phase11] browser verification passed')
}

main()
  .catch((error) => {
    console.error('[studio-polish-phase11] FAILED:', error)
    if (errors.length) {
      console.error('[studio-polish-phase11] page errors:', JSON.stringify(errors))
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
      console.error('[studio-polish-phase11] cleanup warning:', error)
    }
    try {
      await removeRoot(root)
    } catch (error) {
      console.error('[studio-polish-phase11] cleanup warning:', error)
    }
  })
