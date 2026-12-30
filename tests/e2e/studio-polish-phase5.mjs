// Fifth desktop polish pass: field-level validation and stale-error clearing,
// quick-message drafts and limits, task filter empty states, inline dispatch
// retry, and browser devtools keyboard/text-limit behavior.
//
// Run after `npm run build`:
//   node tests/e2e/studio-polish-phase5.mjs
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

async function waitForAnimations(locator) {
  await locator.evaluate(async (node) => {
    await Promise.all(
      node.getAnimations({ subtree: true }).map((animation) => animation.finished.catch(() => undefined)),
    )
  })
}

async function main() {
  fs.mkdirSync(artifactDir, { recursive: true })
  server = await startRelay({ root, fakeHarnesses: true })
  const api = apiFactory(server)
  const repoA = makeRepo(root, 'phase5-alpha-repo')
  const repoB = makeRepo(root, 'phase5-beta-repo')
  const projectA = ok(
    await api('POST', '/projects', {
      code: 'P5ALPHA',
      name: 'Phase 5 Alpha',
      path: repoA,
      allowedHarnesses: ['PI'],
    }),
    'create phase 5 project A',
  ).project
  const projectB = ok(
    await api('POST', '/projects', {
      code: 'P5BETA',
      name: 'Phase 5 Beta',
      path: repoB,
      allowedHarnesses: ['PI'],
    }),
    'create phase 5 project B',
  ).project
  ok(await api('GET', '/studio/agent-runtimes?refresh=1'), 'refresh agent runtimes')

  browser = await launchBrowser(false)
  context = await browser.newContext({
    baseURL: server.baseUrl,
    viewport: { width: 1440, height: 900 },
  })
  const page = await context.newPage()
  page.setDefaultTimeout(30_000)
  page.on('pageerror', (error) => errors.push(`pageerror: ${error}`))
  page.on('console', (message) => {
    if (message.type() === 'error' && !/Failed to load resource/i.test(message.text())) {
      errors.push(`console: ${message.text()}`)
    }
  })

  // 1. Workspace validation stays attached to both required fields, clears as
  // each issue is fixed, and server errors disappear when the name is edited.
  await page.goto('/#/workspaces', { waitUntil: 'domcontentloaded' })
  const workspacePage = page.locator('.cf-page')
  await workspacePage.waitFor({ state: 'visible' })
  await workspacePage.locator('.cf-topbar').getByRole('button', { name: '新建工作区', exact: true }).click()
  const workspaceDialog = page.locator('dialog.cf-dialog[open]')
  await workspaceDialog.waitFor({ state: 'visible' })
  const workspaceName = workspaceDialog.locator('#cf-create-workspace-name')
  const workspaceNameError = workspaceDialog.locator('#cf-create-workspace-name-error')
  const workspaceRepoError = workspaceDialog.locator('#cf-create-workspace-repos-error')
  const workspaceCreate = workspaceDialog.getByRole('button', { name: '创建工作区', exact: true })
  await page.waitForFunction(
    () => document.activeElement?.id === 'cf-create-workspace-name',
  )
  const workspaceFooterBefore = await workspaceCreate.boundingBox()
  assert.ok(workspaceFooterBefore)
  await workspaceCreate.click()
  await workspaceNameError.waitFor({ state: 'visible' })
  await workspaceRepoError.waitFor({ state: 'visible' })
  assert.match(await workspaceNameError.innerText(), /请输入工作区名称/)
  assert.match(await workspaceRepoError.innerText(), /请至少选择一个仓库项目/)
  assert.equal(await workspaceName.getAttribute('aria-invalid'), 'true')
  assert.equal(await workspaceName.getAttribute('aria-describedby'), 'cf-create-workspace-name-error')
  await page.waitForFunction(
    () => document.activeElement?.id === 'cf-create-workspace-name',
  )
  const workspaceFooterAfter = await workspaceCreate.boundingBox()
  assert.ok(workspaceFooterAfter)
  assert.ok(
    Math.abs(workspaceFooterAfter.y - workspaceFooterBefore.y) <= 1,
    'workspace footer should stay fixed when validation errors appear',
  )
  assert.match(
    await workspaceDialog.locator('.cf-field-count').innerText(),
    /已选 0 \/ 2/,
  )
  await waitForAnimations(workspaceDialog)
  await page.screenshot({
    path: path.join(artifactDir, 'polish-phase5-workspace-validation-1440.png'),
  })

  await workspaceName.fill('第五批工作区')
  await workspaceNameError.waitFor({ state: 'hidden' })
  await workspaceRepoError.waitFor({ state: 'visible' })
  assert.equal(await workspaceName.getAttribute('aria-invalid'), 'false')
  await workspaceDialog.locator('.cf-repo-option input[type="checkbox"]').first().check()
  await workspaceRepoError.waitFor({ state: 'hidden' })
  assert.match(
    await workspaceDialog.locator('.cf-field-count').innerText(),
    /已选 1 \/ 2/,
  )
  await workspaceDialog.locator('.cf-repo-option input[type="checkbox"]').nth(1).check()
  assert.match(
    await workspaceDialog.locator('.cf-field-count').innerText(),
    /已选 2 \/ 2/,
  )

  let workspaceFailures = 0
  const workspaceRoute = '**/api/v1/studio/workspaces'
  await page.route(workspaceRoute, async (route) => {
    if (route.request().method() !== 'POST' || workspaceFailures > 0) {
      await route.continue()
      return
    }
    workspaceFailures += 1
    await route.fulfill({
      status: 409,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: false,
        error: { code: 'E2E_WORKSPACE_CONFLICT', message: '模拟名称冲突，请修改名称。' },
      }),
    })
  })
  await workspaceCreate.click()
  const workspaceSubmitError = workspaceDialog.locator('.cf-form-feedback .cf-error')
  await workspaceSubmitError.waitFor({ state: 'visible' })
  assert.match(await workspaceSubmitError.innerText(), /模拟名称冲突/)
  await workspaceName.fill('第五批工作区-已修改')
  await workspaceSubmitError.waitFor({ state: 'hidden' })
  await page.unroute(workspaceRoute)
  await workspaceCreate.click()
  await workspaceDialog.waitFor({ state: 'hidden' })
  const workspace = ok(await api('GET', '/studio/workspaces'), 'list phase 5 workspaces').items.find(
    (item) => item.name === '第五批工作区-已修改',
  )
  assert.ok(workspace, 'workspace created after clearing the stale server error')

  // 2. Quick message keeps an isolated draft and timing per session, preserves
  // 40,001 characters without truncation, and never sends an over-limit body.
  const alphaSession = ok(
    await api('POST', '/studio/agent-sessions', {
      spaceId: workspace.id,
      projectId: projectA.id,
      agentId: 'pi',
      mode: 'chat',
      title: 'Phase 5 Alpha Session',
      dedicatedWorktree: true,
      worktreeMode: 'new',
    }),
    'create phase 5 alpha session',
  ).session
  const betaSession = ok(
    await api('POST', '/studio/agent-sessions', {
      spaceId: workspace.id,
      projectId: projectB.id,
      agentId: 'pi',
      mode: 'chat',
      title: 'Phase 5 Beta Session',
      dedicatedWorktree: true,
      worktreeMode: 'new',
    }),
    'create phase 5 beta session',
  ).session

  await page.goto('/#/fleet', { waitUntil: 'domcontentloaded' })
  const alphaCard = page.locator('.cf-agent-card').filter({ hasText: 'Phase 5 Alpha Session' })
  const betaCard = page.locator('.cf-agent-card').filter({ hasText: 'Phase 5 Beta Session' })
  await alphaCard.waitFor({ state: 'visible' })
  await betaCard.waitFor({ state: 'visible' })
  await alphaCard.getByRole('button', { name: '发消息', exact: true }).click()
  let messageDialog = page.locator('dialog.cf-dialog[open]')
  await messageDialog.waitFor({ state: 'visible' })
  await page.waitForFunction(
    () => document.activeElement?.id === 'cf-quick-message-body',
  )
  await messageDialog.getByRole('button', { name: '关闭对话框' }).focus()
  await page.keyboard.press('Shift+Tab')
  assert.equal(
    await messageDialog.evaluate((dialog) => dialog.contains(document.activeElement)),
    true,
    'Shift+Tab from the close button must stay inside the dialog',
  )

  const messageBody = messageDialog.locator('#cf-quick-message-body')
  const messageSend = messageDialog.getByRole('button', { name: '发送', exact: true })
  assert.equal(await messageSend.isDisabled(), true, 'empty quick message must disable send')
  await messageBody.press('Enter')
  const messageBodyError = messageDialog.locator('#cf-quick-message-error')
  await messageBodyError.waitFor({ state: 'visible' })
  assert.match(await messageBodyError.innerText(), /消息内容不能为空/)
  await page.waitForFunction(
    () => document.activeElement?.id === 'cf-quick-message-body',
  )
  const overLimit = 'x'.repeat(40_001)
  await messageBody.fill(overLimit)
  assert.equal(await messageBody.inputValue(), overLimit, 'over-limit text must not be truncated')
  assert.match(await messageDialog.locator('.cf-field-meta .is-over').innerText(), /已超出 1 字/)
  assert.equal(await messageBody.getAttribute('aria-invalid'), 'true')
  assert.equal(await messageSend.isDisabled(), true)
  await waitForAnimations(messageDialog)
  await page.screenshot({
    path: path.join(artifactDir, 'polish-phase5-quick-message-overlimit-1440.png'),
  })

  await messageBody.fill('半条草稿')
  await messageDialog.locator('select').selectOption('after_turn')
  assert.match(await messageDialog.locator('.cf-field-meta').innerText(), /4 \/ 40,000/)
  await page.keyboard.press('Escape')
  await messageDialog.waitFor({ state: 'hidden' })
  await alphaCard.getByRole('button', { name: '发消息', exact: true }).click()
  messageDialog = page.locator('dialog.cf-dialog[open]')
  await messageDialog.waitFor({ state: 'visible' })
  assert.equal(await messageDialog.locator('#cf-quick-message-body').inputValue(), '半条草稿')
  assert.equal(await messageDialog.locator('select').inputValue(), 'after_turn')
  await messageDialog.getByRole('button', { name: '关闭对话框' }).click()
  await messageDialog.waitFor({ state: 'hidden' })

  await betaCard.getByRole('button', { name: '发消息', exact: true }).click()
  messageDialog = page.locator('dialog.cf-dialog[open]')
  await messageDialog.waitFor({ state: 'visible' })
  assert.equal(await messageDialog.locator('#cf-quick-message-body').inputValue(), '')
  assert.equal(await messageDialog.locator('select').inputValue(), 'auto')
  await messageDialog.getByRole('button', { name: '取消', exact: true }).click()
  await messageDialog.waitFor({ state: 'hidden' })

  await alphaCard.getByRole('button', { name: '发消息', exact: true }).click()
  messageDialog = page.locator('dialog.cf-dialog[open]')
  await messageDialog.waitFor({ state: 'visible' })
  assert.equal(await messageDialog.locator('#cf-quick-message-body').inputValue(), '半条草稿')
  await messageDialog.getByRole('button', { name: '丢弃草稿', exact: true }).click()
  assert.equal(await messageDialog.locator('#cf-quick-message-body').inputValue(), '')
  assert.equal(await messageDialog.locator('select').inputValue(), 'auto')
  assert.equal(await messageDialog.getByRole('button', { name: '丢弃草稿', exact: true }).count(), 0)
  await messageDialog.getByRole('button', { name: '取消', exact: true }).click()

  // 3. Agent launch failures stay in a stable feedback slot and are cleared as
  // soon as the target project changes.
  await page.goto('/#/agents', { waitUntil: 'domcontentloaded' })
  await page.locator('.cf-page').waitFor({ state: 'visible' })
  await page.locator('.cf-topbar').getByRole('button', { name: '启动 Agent', exact: true }).click()
  const launchDialog = page.locator('dialog.cf-dialog[open]')
  await launchDialog.waitFor({ state: 'visible' })
  const launchProject = launchDialog.locator('#cf-agent-launch-project')
  const launchProjectError = launchDialog.locator('#cf-agent-launch-project-error')
  const launchSubmit = launchDialog.getByRole('button', { name: '启动会话', exact: true })
  await page.waitForFunction(() => {
    const button = Array.from(document.querySelectorAll('dialog.cf-dialog[open] button')).find(
      (item) => item.textContent?.includes('启动会话'),
    )
    return button instanceof HTMLButtonElement && !button.disabled
  })
  await launchSubmit.click()
  await launchProjectError.waitFor({ state: 'visible' })
  assert.match(await launchProjectError.innerText(), /至少需要选择工作区.*项目/)
  assert.equal(await launchProject.getAttribute('aria-invalid'), 'true')
  await page.waitForFunction(() => document.activeElement?.id === 'cf-agent-launch-project')
  await launchDialog.locator('#cf-agent-launch-space').selectOption(workspace.id)
  await launchProjectError.waitFor({ state: 'hidden' })
  await page.waitForFunction(
    (workspaceId) =>
      document.querySelectorAll('#cf-agent-launch-project option').length >= 3 &&
      Boolean(document.querySelector('#cf-agent-launch-space')?.value === workspaceId),
    workspace.id,
  )
  const launchDetails = launchDialog.locator('details.cf-advanced-settings')
  assert.equal(await launchDetails.evaluate((el) => el.open), false)
  const launchSummary = launchDetails.locator('summary')
  await launchSummary.click()
  const launchTitle = launchDetails.getByLabel('会话标题（可选）')
  await launchTitle.fill('Phase 5 Launch')
  await launchSummary.click()
  assert.equal(await launchDetails.evaluate((el) => el.open), false)
  await launchSummary.click()
  assert.equal(await launchTitle.inputValue(), 'Phase 5 Launch')
  const launchFooterBefore = await launchSubmit.boundingBox()
  assert.ok(launchFooterBefore)

  let launchFailures = 0
  const launchRoute = '**/api/v1/studio/agent-sessions'
  await page.route(launchRoute, async (route) => {
    if (route.request().method() !== 'POST' || launchFailures > 0) {
      await route.continue()
      return
    }
    launchFailures += 1
    await route.fulfill({
      status: 409,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: false,
        error: { code: 'E2E_LAUNCH_TARGET', message: '模拟目标项目不匹配。' },
      }),
    })
  })
  await launchSubmit.click()
  const launchError = launchDialog.locator('.cf-form-feedback .cf-error')
  await launchError.waitFor({ state: 'visible' })
  assert.match(await launchError.innerText(), /模拟目标项目不匹配/)
  const launchFooterAfter = await launchSubmit.boundingBox()
  assert.ok(launchFooterAfter)
  assert.ok(
    Math.abs(launchFooterAfter.y - launchFooterBefore.y) <= 1,
    'agent launch footer should stay fixed when the server error appears',
  )
  const currentProject = await launchProject.inputValue()
  const otherProject = currentProject === projectA.id ? projectB.id : projectA.id
  await launchProject.selectOption(otherProject)
  await launchError.waitFor({ state: 'hidden' })
  await page.unroute(launchRoute)
  await launchSubmit.click()
  await launchDialog.waitFor({ state: 'hidden' })

  // 4. Task forms attach title errors to their field, filter-empty states are
  // distinct from a truly empty board, and dispatch failures retry in place.
  const run = ok(
    await api('POST', '/studio/collab/runs', {
      spaceId: workspace.id,
      title: 'Phase 5 Run',
      goal: 'Validate the remaining desktop interaction details',
    }),
    'create phase 5 run',
  ).run
  ok(
    await api('POST', `/studio/collab/runs/${run.id}/participants`, {
      sessionId: alphaSession.id,
      role: 'worker',
    }),
    'add phase 5 worker participant',
  )
  const dispatch = ok(
    await api('POST', `/studio/collab/runs/${run.id}/dispatches`, {
      mode: 'session',
      recipientSessionId: alphaSession.id,
      prompt: 'phase5-dispatch',
      autoSettle: false,
    }),
    'create phase 5 dispatch',
  ).dispatch

  await page.goto(`/#/collab/${run.id}`, { waitUntil: 'domcontentloaded' })
  await page.locator('.cf-taskboard').waitFor({ state: 'visible' })
  const emptyTaskboard = page.locator('.cf-taskboard .cf-empty')
  await emptyTaskboard.waitFor({ state: 'visible' })
  assert.match(await emptyTaskboard.innerText(), /暂无任务/)
  assert.equal(await page.locator('.cf-taskboard .cf-board').count(), 0)

  await emptyTaskboard.getByRole('button', { name: '新建任务', exact: true }).click()
  const taskDialog = page.locator('dialog.cf-dialog[open]')
  await taskDialog.waitFor({ state: 'visible' })
  const taskCreate = taskDialog.getByRole('button', { name: '创建任务', exact: true })
  const taskFooterBefore = await taskCreate.boundingBox()
  assert.ok(taskFooterBefore)
  await taskCreate.click()
  const taskTitle = taskDialog.locator('#cf-task-title')
  const taskTitleError = taskDialog.locator('#cf-task-title-error')
  await taskTitleError.waitFor({ state: 'visible' })
  assert.match(await taskTitleError.innerText(), /任务标题不能为空/)
  assert.equal(await taskTitle.getAttribute('aria-invalid'), 'true')
  await page.waitForFunction(() => document.activeElement?.id === 'cf-task-title')
  const taskFooterAfter = await taskCreate.boundingBox()
  assert.ok(taskFooterAfter)
  assert.ok(
    Math.abs(taskFooterAfter.y - taskFooterBefore.y) <= 1,
    'task footer should stay fixed when the title error appears',
  )
  await taskTitle.fill('第五批任务')
  await taskTitleError.waitFor({ state: 'hidden' })
  await taskCreate.click()
  await taskDialog.waitFor({ state: 'hidden' })
  await page.locator('.cf-task-card').filter({ hasText: '第五批任务' }).waitFor({ state: 'visible' })
  const taskTab = page.getByRole('tab', { name: /任务板/ })
  assert.match(await taskTab.innerText(), /已完成 0\/1/)
  const runHeader = page.locator('.cf-run-header')
  await runHeader.waitFor({ state: 'visible' })
  assert.match(await runHeader.innerText(), /任务 1 · 未完成 1/)

  const taskSearch = page.getByLabel('搜索任务', { exact: true })
  await taskSearch.fill('phase5-no-match')
  const filteredTaskboard = page.locator('.cf-taskboard .cf-empty')
  await filteredTaskboard.waitFor({ state: 'visible' })
  const filteredTaskText = await filteredTaskboard.innerText()
  assert.match(filteredTaskText, /没有匹配的任务/)
  assert.match(filteredTaskText, /匹配 0 条/)
  assert.match(filteredTaskText, /共 1 条任务/)
  await waitForAnimations(filteredTaskboard)
  await page.screenshot({
    path: path.join(artifactDir, 'polish-phase5-task-filter-empty-1440.png'),
  })
  await filteredTaskboard.getByRole('button', { name: '清除筛选', exact: true }).click()
  await page.locator('.cf-task-card').filter({ hasText: '第五批任务' }).waitFor({ state: 'visible' })
  assert.equal(await taskSearch.inputValue(), '')

  const gateSection = page.locator('.cf-aside-section').filter({ hasText: '决策门' }).first()
  await gateSection.getByRole('button', { name: '新建', exact: true }).click()
  const gateDialog = page.locator('dialog.cf-dialog[open]')
  await gateDialog.waitFor({ state: 'visible' })
  await gateDialog.getByRole('button', { name: '创建决策门', exact: true }).click()
  const gateTitle = gateDialog.locator('#cf-gate-create-title')
  const gateTitleError = gateDialog.locator('#cf-gate-create-title-error')
  await gateTitleError.waitFor({ state: 'visible' })
  assert.match(await gateTitleError.innerText(), /决策门标题不能为空/)
  assert.equal(await gateTitle.getAttribute('aria-invalid'), 'true')
  await page.waitForFunction(() => document.activeElement?.id === 'cf-gate-create-title')
  await gateTitle.fill('第五批决策')
  await gateTitleError.waitFor({ state: 'hidden' })
  await gateDialog.getByRole('button', { name: '取消', exact: true }).click()

  await page.getByRole('tab', { name: /Workers \/ 派发/ }).click()
  const dispatchPanel = page.locator('.cf-dispatch-panel')
  await dispatchPanel.waitFor({ state: 'visible' })
  const dispatchCard = dispatchPanel
    .locator('.cf-dispatch-card')
    .filter({ hasText: dispatch.id })
  await dispatchCard.scrollIntoViewIfNeeded()
  let dispatchFailures = 0
  const dispatchActionRoute = new RegExp(
    `/api/v1/studio/collab/dispatches/${dispatch.id}/actions$`,
  )
  await page.route(dispatchActionRoute, async (route) => {
    if (dispatchFailures > 0) {
      await route.continue()
      return
    }
    dispatchFailures += 1
    await route.fulfill({
      status: 503,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: false,
        error: { code: 'E2E_DISPATCH_ABANDON', message: '模拟放弃失败' },
      }),
    })
  })
  await dispatchCard.getByRole('button', { name: '放弃并隔离旧输出', exact: true }).click()
  const dispatchFeedback = dispatchCard.locator('.cf-dispatch-feedback')
  await dispatchFeedback.waitFor({ state: 'visible' })
  const feedbackText = await dispatchFeedback.innerText()
  assert.match(feedbackText, /放弃失败/)
  assert.match(feedbackText, /派发状态未改变/)
  assert.match(feedbackText, /可重试放弃/)
  assert.equal(await dispatchFeedback.locator('details').evaluate((node) => node.open), false)
  const retryDispatch = dispatchFeedback.getByRole('button', { name: '重试放弃', exact: true })
  await page.waitForFunction(
    () => document.activeElement?.textContent?.includes('重试放弃') === true,
  )
  const feedbackInView = await dispatchFeedback.evaluate((node) => {
    const panel = node.closest('.cf-dispatch-panel')
    if (!panel) return false
    const item = node.getBoundingClientRect()
    const viewport = panel.getBoundingClientRect()
    return item.top >= viewport.top - 1 && item.bottom <= viewport.bottom + 1
  })
  assert.equal(feedbackInView, true, 'dispatch failure and retry must remain inside the scroll viewport')
  await waitForAnimations(dispatchFeedback)
  await page.screenshot({
    path: path.join(artifactDir, 'polish-phase5-dispatch-inline-retry-1440.png'),
  })
  await retryDispatch.click()
  await dispatchFeedback.waitFor({ state: 'hidden' })
  await page.waitForFunction(
    (dispatchId) => {
      const card = Array.from(document.querySelectorAll('.cf-dispatch-card')).find((node) =>
        node.textContent?.includes(dispatchId),
      )
      return Boolean(card && /已放弃|abandoned/i.test(card.textContent ?? ''))
    },
    dispatch.id,
  )
  await page.unroute(dispatchActionRoute)

  // 5. Browser devtools use roving tabs, Escape returns focus to the toggle,
  // and a 4,001-character draft is retained with send disabled.
  const conversation = ok(
    await api('POST', '/studio/conversations', { title: 'Phase 5 Browser' }),
    'create phase 5 conversation',
  ).conversation
  const now = new Date().toISOString()
  const browserId = 'BRW-PHASE5'
  const tabId = 'TAB-PHASE5'
  const browserView = {
    browserId,
    pageRevision: 1,
    title: 'Phase 5 Browser',
    url: 'https://example.test/phase5',
    loading: false,
    state: 'open',
    canGoBack: false,
    canGoForward: false,
    viewport: { width: 1280, height: 800 },
    error: null,
    createdAt: now,
    updatedAt: now,
    closedAt: null,
    tabs: [
      {
        tabId,
        title: 'Phase 5 Browser',
        url: 'https://example.test/phase5',
        loading: false,
        canGoBack: false,
        canGoForward: false,
        active: true,
        createdAt: now,
      },
    ],
    activeTabId: tabId,
    profile: {
      mode: 'ephemeral',
      scope: 'conversation',
      key: null,
      persistent: false,
      keepOnClose: false,
      retained: false,
    },
    selectedElement: null,
    localPreviewOrigin: null,
  }
  const screenshotPng = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  )
  const browserBase = `/api/v1/studio/conversations/${encodeURIComponent(conversation.id)}/browsers`
  let browserActionRequests = 0
  await page.route(`**${browserBase}**`, async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const suffix = url.pathname.slice(browserBase.length)
    if (request.method() === 'GET' && suffix === '') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, data: { items: [browserView] } }),
      })
      return
    }
    if (request.method() === 'GET' && suffix === `/${browserId}`) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, data: browserView }),
      })
      return
    }
    if (request.method() === 'GET' && suffix === `/${browserId}/screenshot`) {
      await route.fulfill({
        status: 200,
        contentType: 'image/png',
        headers: { 'x-browser-revision': '1' },
        body: screenshotPng,
      })
      return
    }
    if (request.method() === 'GET' && suffix === `/${browserId}/records`) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          data: { records: [], nextAfter: 0, latestSeq: 0, dropped: 0 },
        }),
      })
      return
    }
    if (request.method() === 'GET' && suffix === `/${browserId}/live`) {
      await new Promise((resolve) => setTimeout(resolve, 350))
      await route.fulfill({
        status: 304,
        headers: {
          etag: '"phase5"',
          'x-browser-frame-sequence': '0',
          'x-browser-revision': '1',
        },
      })
      return
    }
    if (request.method() === 'POST' && suffix === `/${browserId}/actions`) {
      browserActionRequests += 1
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, data: browserView }),
      })
      return
    }
    await route.continue()
  })

  await page.goto(`/#/conversations/${conversation.id}`, { waitUntil: 'domcontentloaded' })
  await page.locator('.studio-app').waitFor({ state: 'visible' })
  const bench = page.locator('#hBench')
  if (!(await bench.isVisible())) {
    await page.locator('button.title-bench-toggle[aria-label="展开工作台"]').click()
  }
  await bench.waitFor({ state: 'visible' })
  await bench.locator('[data-bench-tab="browser"]').click()
  await page.locator('.bw').waitFor({ state: 'visible' })
  const wrench = page.locator('.bw button[aria-label="开发者工具"]')
  await wrench.waitFor({ state: 'visible' })
  await wrench.click()
  const devtools = page.locator('#bw-devtools')
  await devtools.waitFor({ state: 'visible' })
  const tablist = devtools.locator('.bw-tabs[role="tablist"]')
  assert.equal(await tablist.locator('.bw-tab-action').count(), 0)
  assert.equal(await devtools.locator('.bw-tabs-shell > .bw-tab-action').count(), 1)
  const consoleTab = devtools.locator('#bw-tab-console')
  const networkTab = devtools.locator('#bw-tab-network')
  const toolsTab = devtools.locator('#bw-tab-tools')
  assert.equal(await consoleTab.getAttribute('aria-selected'), 'true')
  assert.equal(await consoleTab.getAttribute('tabindex'), '0')
  assert.equal(await networkTab.getAttribute('tabindex'), '-1')
  await consoleTab.focus()
  await consoleTab.press('ArrowRight')
  assert.equal(await networkTab.getAttribute('aria-selected'), 'true')
  await page.waitForFunction(() => document.activeElement?.id === 'bw-tab-network')
  await networkTab.press('End')
  assert.equal(await toolsTab.getAttribute('aria-selected'), 'true')
  await toolsTab.press('Home')
  assert.equal(await consoleTab.getAttribute('aria-selected'), 'true')
  await consoleTab.press('ArrowLeft')
  assert.equal(await toolsTab.getAttribute('aria-selected'), 'true')
  await toolsTab.press('Escape')
  await devtools.waitFor({ state: 'hidden' })
  await page.waitForFunction(
    () => document.activeElement?.getAttribute('aria-label') === '开发者工具',
  )

  await wrench.click()
  await devtools.waitFor({ state: 'visible' })
  await devtools.locator('#bw-tab-tools').click()
  const pageText = devtools.locator('input[aria-label="输入到页面的文字"]')
  await pageText.waitFor({ state: 'visible' })
  const browserOverLimit = 'x'.repeat(4_001)
  await pageText.fill(browserOverLimit)
  assert.equal(await pageText.inputValue(), browserOverLimit)
  const browserCounter = devtools.locator('#bw-type-limit')
  assert.match(await browserCounter.innerText(), /已超出 1 字，请分段输入/)
  assert.equal(await pageText.getAttribute('aria-invalid'), 'true')
  assert.equal(await devtools.getByRole('button', { name: '发送输入', exact: true }).isDisabled(), true)
  assert.equal(browserActionRequests, 0)
  await waitForAnimations(devtools)
  await page.screenshot({
    path: path.join(artifactDir, 'polish-phase5-browser-tools-limit-1440.png'),
  })
  await pageText.fill('phase5-input')
  assert.match(await browserCounter.innerText(), /12\/4,000/)
  const sendPageText = devtools.getByRole('button', { name: '发送输入', exact: true })
  assert.equal(await sendPageText.isDisabled(), false)
  await sendPageText.click()
  await page.waitForFunction(
    () => document.querySelector('input[aria-label="输入到页面的文字"]')?.value === '',
  )
  await page.locator('.bw > .bw-info').filter({ hasText: '已向页面输入 12 个字符' }).waitFor({
    state: 'visible',
  })
  assert.equal(browserActionRequests, 1)
  await page.unrouteAll({ behavior: 'ignoreErrors' })

  assert.deepEqual(errors, [])
  console.log(
    'STUDIO_POLISH_PHASE5_PASS',
    JSON.stringify({
      workspaceValidation: true,
      quickMessageDraft: true,
      agentLaunchStaleError: true,
      taskFilterEmpty: true,
      gateTitleValidation: true,
      dispatchInlineRetry: true,
      browserTabKeyboard: true,
      browserTextLimit: true,
    }),
  )
}

try {
  await main()
} catch (error) {
  console.error('[studio-polish-phase5-e2e] failed:', error)
  if (errors.length) console.error('[studio-polish-phase5-e2e] page errors:', JSON.stringify(errors))
  process.exitCode = 1
} finally {
  await context?.close().catch(() => {})
  await browser?.close().catch(() => {})
  if (server?.child) await stopRelay(server.child).catch(() => {})
  try {
    removeRoot(root)
  } catch {
    // best effort cleanup
  }
}
