// Tenth desktop polish pass: manual workflow form focus, JSON diagnostics,
// create failure recovery, created-row feedback and run-list geometry.
//
// Run after `npm run build`:
//   node tests/e2e/studio-polish-phase10.mjs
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
  waitFor,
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
  return {
    ok: false,
    error: { code, message },
  }
}

function deferred() {
  let resolve
  const promise = new Promise((done) => {
    resolve = done
  })
  return { promise, resolve }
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

async function openOrchestration(page) {
  await page.goto('/#/orchestration', { waitUntil: 'domcontentloaded' })
  await page.locator('#prefContent[data-page="orchestration"]').waitFor({ state: 'visible' })
  await page.getByRole('tab', { name: /手动工作流/ }).click()
  await page.locator('.page-orch').waitFor({ state: 'visible' })
}

async function installWorkflowList(page, items) {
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

function makeDefinition(owner, projectId, index, overrides = {}) {
  const name =
    `跨区域生产发布与回归验证流程 · 第 ${String(index).padStart(2, '0')} 批` +
    ' · 相近前缀超长定义名称用于检查滚动定位'
  return {
    id: `WF-PHASE10-${String(index).padStart(3, '0')}`,
    name,
    owner,
    spaceId: null,
    projectIds: [projectId],
    goal: '验证创建失败恢复与成功定位',
    steps: [
      {
        id: 'INV',
        title: '调查发布范围',
        owner,
        projectId,
        output: '调查结论',
        dependsOn: [],
        gate: false,
      },
      {
        id: 'SUM',
        title: '汇总检查结果',
        owner,
        projectId,
        output: '汇总报告',
        dependsOn: ['INV'],
        gate: false,
      },
    ],
    version: 1,
    state: 'ready',
    createdAt: '2026-12-28T08:00:00.000Z',
    updatedAt: '2026-12-28T08:00:00.000Z',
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
  })

  // -------------------------------------------------------------------------
  // 1. Cancel restores the actual opener. If the empty-state opener disappears,
  //    focus falls back to the manual-workflow tab and remains in Tab order.
  // -------------------------------------------------------------------------
  {
    const page = await newPage()
    await installWorkflowList(page, [])
    await openOrchestration(page)
    const topCreate = page.locator('.af-new')
    const blankCreate = page.locator('.dt-blank').getByRole('button', { name: '新建定义' })
    await topCreate.waitFor({ state: 'visible' })
    await blankCreate.waitFor({ state: 'visible' })

    await topCreate.click()
    const form = page.locator('form.page-def-form')
    await form.waitFor({ state: 'visible' })
    await form.getByRole('button', { name: '取消', exact: true }).click()
    await form.waitFor({ state: 'detached' })
    await page.waitForFunction(() => document.activeElement?.classList.contains('af-new'))

    await page.keyboard.press('Tab')
    assert.equal(
      await page.evaluate(() => document.activeElement?.closest('.dt-blank') !== null),
      true,
      'Tab after the restored top trigger should reach the empty-state action',
    )
    await page.keyboard.press('Enter')
    await form.waitFor({ state: 'visible' })
    await form.getByRole('button', { name: '收起表单', exact: true }).click()
    await form.waitFor({ state: 'detached' })
    await page.waitForFunction(() => {
      const active = document.activeElement
      return active?.getAttribute('role') === 'tab' && active.textContent?.includes('手动工作流')
    })
    await page.screenshot({
      path: path.join(artifactDir, 'polish-phase10-workflow-focus-return-1440.png'),
    })
    await closePage(page)
  }

  // -------------------------------------------------------------------------
  // 2. Invalid JSON keeps focus in the editor, reports line/column and the
  //    missing token, states which applied steps remain, and clears on edit.
  // -------------------------------------------------------------------------
  {
    const page = await newPage()
    await installWorkflowList(page, [])
    await openOrchestration(page)
    await page.locator('.af-new').click()
    const form = page.locator('form.page-def-form')
    await form.waitFor({ state: 'visible' })
    const advanced = form.locator('details.page-def-advanced')
    await advanced.locator('summary').click()
    const textarea = advanced.locator('textarea.page-mono-input')
    const validText = await textarea.inputValue()
    const invalidText = '[\n  {"id": "INV"'
    await textarea.fill(invalidText)
    await advanced.getByRole('button', { name: '应用到步骤表单', exact: true }).click()

    const issue = advanced.locator('.page-def-json-error')
    await issue.waitFor({ state: 'visible' })
    const issueText = await issue.innerText()
    assert.match(issueText, /JSON 解析失败 · 第 2 行，第 15 列/)
    assert.match(issueText, /缺失或期望符号：.*\}/)
    assert.match(issueText, /仍使用上次成功应用的 2 个步骤/)
    assert.equal(await form.locator(':scope > .cat-notice.warn').count(), 0)
    const issueBox = await issue.boundingBox()
    const viewport = page.viewportSize()
    assert.ok(issueBox, 'JSON diagnostics should have a layout box')
    assert.ok(
      issueBox.y >= 0 && issueBox.y + issueBox.height <= viewport.height + 1,
      'JSON diagnostics should be fully visible without covering the editor',
    )
    await page.waitForFunction((length) => {
      const active = document.activeElement
      return (
        active instanceof HTMLTextAreaElement &&
        active.matches('textarea.page-mono-input') &&
        active.selectionStart === length &&
        active.selectionEnd === length
      )
    }, invalidText.length)
    await page.screenshot({
      path: path.join(artifactDir, 'polish-phase10-workflow-json-error-1440.png'),
    })

    await textarea.fill(validText)
    await issue.waitFor({ state: 'detached' })
    assert.equal(await advanced.locator('.page-def-json-error').count(), 0)
    await closePage(page)
  }

  // -------------------------------------------------------------------------
  // 3. A failed create stays in the sticky footer with the retained step count
  //    and retries with the same idempotency key. Success scrolls to, focuses
  //    and briefly marks the new row; reduced motion uses instant scrolling and
  //    no highlight animation.
  // -------------------------------------------------------------------------
  {
    const page = await newPage()
    const definitions = Array.from({ length: 10 }, (_, index) =>
      makeDefinition(owner, project.id, index + 1),
    )
    const postKeys = []
    const postBodies = []
    let postCount = 0
    let listCount = 0
    let refreshGate = null
    await page.route('**/api/v1/studio/workflows**', async (route) => {
      const request = route.request()
      const url = new URL(request.url())
      if (url.pathname !== '/api/v1/studio/workflows') {
        await route.continue()
        return
      }
      if (request.method() === 'GET') {
        if (refreshGate) await refreshGate.promise
        listCount += 1
        await fulfillJson(route, 200, okBody({ items: definitions, nextCursor: null }))
        return
      }
      if (request.method() !== 'POST') {
        await route.continue()
        return
      }
      postCount += 1
      postKeys.push(request.headers()['idempotency-key'] ?? null)
      const body = request.postDataJSON()
      postBodies.push(body)
      if (postCount === 1) {
        await fulfillJson(
          route,
          503,
          errorBody('E2E_WORKFLOW_CREATE', '模拟工作流服务暂时不可用'),
        )
        return
      }
      const id = postCount === 2 ? 'WF-PHASE10-CREATED' : 'WF-PHASE10-REDUCED'
      const definition = {
        id,
        name: body.name,
        owner: body.owner,
        spaceId: body.spaceId ?? null,
        projectIds: body.projectIds ?? [],
        goal: body.goal ?? null,
        steps: body.steps,
        version: 1,
        state: 'ready',
        createdAt: '2026-12-28T09:00:00.000Z',
        updatedAt: '2026-12-28T09:00:00.000Z',
      }
      definitions.unshift(definition)
      if (postCount === 2) refreshGate = deferred()
      await fulfillJson(route, 201, okBody({ item: definition }))
    })

    await openOrchestration(page)
    await page.waitForFunction(() => document.querySelectorAll('.dt-item').length === 10)
    await page.locator('.af-new').click()
    const form = page.locator('form.page-def-form')
    await form.waitFor({ state: 'visible' })
    await form.getByLabel('名称', { exact: true }).fill('相位十创建恢复')
    await form.getByRole('button', { name: '创建定义', exact: true }).click()

    const saveError = form.locator('.page-def-save-error')
    await saveError.waitFor({ state: 'visible' })
    const errorText = await saveError.innerText()
    assert.match(errorText, /创建失败，已保留 2 个步骤/)
    assert.match(errorText, /模拟工作流服务暂时不可用/)
    assert.equal(await form.locator(':scope > .cat-notice.warn').count(), 0)
    assert.equal(await form.locator('.page-def-steps-list > .dt-step').count(), 2)
    const viewport = page.viewportSize()
    const errorBox = await saveError.boundingBox()
    assert.ok(errorBox, 'create failure feedback should have a layout box')
    assert.ok(errorBox.y >= 0 && errorBox.y + errorBox.height <= viewport.height + 1)

    await page.locator('#prefContent').evaluate((node) => {
      node.scrollTop = 0
    })
    await page.waitForTimeout(100)
    const stickyBox = await saveError.boundingBox()
    assert.ok(stickyBox, 'sticky create failure feedback should remain laid out')
    assert.ok(
      stickyBox.y >= 0 && stickyBox.y + stickyBox.height <= viewport.height + 1,
      'create failure feedback should stay visible after the scroll container moves',
    )
    await page.screenshot({
      path: path.join(artifactDir, 'polish-phase10-workflow-create-error-1440.png'),
    })

    await page.evaluate(() => {
      const original = Element.prototype.scrollIntoView
      window.__phase10ScrollCalls = []
      Element.prototype.scrollIntoView = function scrollIntoView(options) {
        window.__phase10ScrollCalls.push(
          typeof options === 'object' && options
            ? { behavior: options.behavior ?? null, block: options.block ?? null }
            : { behavior: null, block: null },
        )
        return original.call(this, options)
      }
    })
    await saveError.getByRole('button', { name: '重试创建', exact: true }).click()
    await form.waitFor({ state: 'detached' })

    const createdRow = page.locator('[data-definition-id="WF-PHASE10-CREATED"]')
    await createdRow.waitFor({ state: 'visible' })
    await page.waitForFunction(() => {
      const row = document.querySelector('[data-definition-id="WF-PHASE10-CREATED"]')
      return row?.classList.contains('is-created') && row.contains(document.activeElement)
    })
    const normalFeedback = await createdRow.evaluate((row) => ({
      animationName: getComputedStyle(row).animationName,
      background: getComputedStyle(row).backgroundColor,
    }))
    assert.match(normalFeedback.animationName, /def-row-created/)
    assert.notEqual(normalFeedback.background, 'rgba(0, 0, 0, 0)')
    const scrollCalls = await page.evaluate(() => window.__phase10ScrollCalls)
    assert.ok(
      scrollCalls.some((call) => call.behavior === 'smooth' && call.block === 'center'),
      `created row should scroll into view smoothly: ${JSON.stringify(scrollCalls)}`,
    )
    assert.equal(listCount, 1, 'created-row feedback should not wait for the list refresh')
    refreshGate.resolve()
    refreshGate = null
    await waitFor(() => listCount >= 2, 'delayed workflow list refresh', 5_000, 50)
    assert.equal(postKeys.length, 2)
    assert.ok(postKeys[0], 'create should send an idempotency key')
    assert.equal(postKeys[0], postKeys[1], 'in-place retry must reuse the idempotency key')
    assert.deepEqual(postBodies[0], postBodies[1])
    await page.screenshot({
      path: path.join(artifactDir, 'polish-phase10-workflow-created-highlight-1440.png'),
    })
    await page.waitForFunction(
      () =>
        !document
          .querySelector('[data-definition-id="WF-PHASE10-CREATED"]')
          ?.classList.contains('is-created'),
    )

    await page.evaluate(() => {
      document.documentElement.setAttribute('data-reduce-motion', '')
      window.__phase10ScrollCalls = []
    })
    await page.locator('.af-new').click()
    await form.waitFor({ state: 'visible' })
    await form.getByLabel('名称', { exact: true }).fill('相位十减弱动效')
    await form.getByRole('button', { name: '创建定义', exact: true }).click()
    await form.waitFor({ state: 'detached' })
    const reducedRow = page.locator('[data-definition-id="WF-PHASE10-REDUCED"]')
    await reducedRow.waitFor({ state: 'visible' })
    await page.waitForFunction(() => {
      const row = document.querySelector('[data-definition-id="WF-PHASE10-REDUCED"]')
      return row?.classList.contains('is-created')
    })
    const reducedFeedback = await reducedRow.evaluate((row) => ({
      animationName: getComputedStyle(row).animationName,
      background: getComputedStyle(row).backgroundColor,
      feedTransition: getComputedStyle(
        document.querySelector('.work-feed > button'),
      ).transitionDuration,
    }))
    const reducedCalls = await page.evaluate(() => window.__phase10ScrollCalls)
    assert.equal(reducedFeedback.animationName, 'none')
    assert.notEqual(reducedFeedback.background, 'rgba(0, 0, 0, 0)')
    assert.equal(reducedFeedback.feedTransition, '0s')
    assert.ok(
      reducedCalls.some((call) => call.behavior === 'auto' && call.block === 'center'),
      `reduced motion should scroll instantly: ${JSON.stringify(reducedCalls)}`,
    )
    await page.screenshot({
      path: path.join(artifactDir, 'polish-phase10-workflow-created-reduced-1440.png'),
    })
    await closePage(page)
  }

  // -------------------------------------------------------------------------
  // 4. Seven similar long runs form stable 44px two-line rows. Project names
  //    ellipsize, ID tails and states stay separated and right-aligned, and the
  //    selected background spans the full row.
  // -------------------------------------------------------------------------
  {
    const page = await newPage()
    const runs = Array.from({ length: 7 }, (_, index) => ({
      runId: `WF-R-PHASE10-${String(index + 1).padStart(4, '0')}`,
      title:
        `跨区域生产发布与回归验证流程 · 第 ${index + 1} 批` +
        ' · 相近前缀超长运行标题用于核对两行布局',
      state: 'waiting_reply',
      projectLabel: '跨区域生产发布与回归验证项目名称 · 相近前缀超长项目',
      at: Date.now() - index * 60_000,
    }))
    await page.route('**/api/v1/studio/workflows**', async (route) => {
      const request = route.request()
      const url = new URL(request.url())
      if (url.pathname !== '/api/v1/studio/workflows' || request.method() !== 'GET') {
        await route.continue()
        return
      }
      await fulfillJson(route, 200, okBody({ items: [], nextCursor: null }))
    })
    await page.route('**/api/v1/studio/workflow-runs/**', async (route) => {
      const request = route.request()
      const url = new URL(request.url())
      const runId = decodeURIComponent(url.pathname.split('/').at(-1) ?? '')
      if (url.pathname.endsWith('/events')) {
        await fulfillJson(route, 200, okBody({ items: [], nextAfter: 0 }))
        return
      }
      const source = runs.find((item) => item.runId === runId) ?? runs[0]
      await fulfillJson(
        route,
        200,
        okBody({
          runId: source.runId,
          workflowId: null,
          goal: source.title,
          state: source.state,
          revision: 1,
          steps: [
            {
              stepId: 'INV',
              title: '等待答复',
              owner,
              projectId: project.id,
              state: 'waiting_reply',
              attempts: [
                {
                  attemptId: 'ATTEMPT-1',
                  state: 'waiting_reply',
                  messages: [],
                },
              ],
            },
          ],
        }),
      )
    })

    await page.goto('/#/orchestration', { waitUntil: 'domcontentloaded' })
    await page.locator('#prefContent[data-page="orchestration"]').waitFor({ state: 'visible' })
    await page.evaluate((items) => {
      localStorage.setItem('matrix.studio.orchestration.recentRuns', JSON.stringify(items))
    }, runs)
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.locator('#prefContent[data-page="orchestration"]').waitFor({ state: 'visible' })
    await page.waitForFunction(
      () => document.querySelectorAll('.work-feed > button .work-feed-state').length === 7,
    )
    await page.waitForFunction(
      () => document.querySelector('.work-feed > button[aria-current="true"]') !== null,
    )

    const sidebar = await page.evaluate(() => {
      const buttons = [
        ...document.querySelectorAll('.work-feed > button'),
      ].filter((button) => button.querySelector('.work-feed-state'))
      const rectOf = (node) => {
        const box = node.getBoundingClientRect()
        return { top: box.top, right: box.right, bottom: box.bottom, left: box.left, width: box.width, height: box.height }
      }
      const rows = buttons.map((button) => {
        const title = button.querySelector('.work-feed-copy > b')
        const project = button.querySelector('.work-feed-meta > span:first-child')
        const code = button.querySelector('.work-feed-meta code')
        const state = button.querySelector('.work-feed-state')
        const titleStyle = getComputedStyle(title)
        const projectStyle = getComputedStyle(project)
        const buttonStyle = getComputedStyle(button)
        return {
          button: rectOf(button),
          title: rectOf(title),
          project: rectOf(project),
          code: rectOf(code),
          state: rectOf(state),
          titleOverflow: titleStyle.textOverflow,
          titleWhiteSpace: titleStyle.whiteSpace,
          projectOverflow: projectStyle.textOverflow,
          projectWhiteSpace: projectStyle.whiteSpace,
          titleClipped: title.scrollWidth > title.clientWidth,
          projectClipped: project.scrollWidth > project.clientWidth,
          transitionProperty: buttonStyle.transitionProperty,
          transitionDuration: buttonStyle.transitionDuration,
          selected: button.getAttribute('aria-current') === 'true',
          selectedBackground: buttonStyle.backgroundColor,
        }
      })
      return rows
    })
    const sortedRows = sidebar.toSorted((a, b) => a.button.top - b.button.top)
    for (const row of sidebar) {
      assert.ok(row.button.height >= 43.5, `run row is too short: ${row.button.height}`)
      assert.ok(row.button.bottom >= row.state.bottom && row.button.top <= row.title.top)
      assert.ok(row.project.right <= row.code.left + 1, 'project name overlaps the ID tail')
      assert.ok(row.code.right <= row.state.left + 1, 'ID tail overlaps the state')
      assert.equal(row.titleOverflow, 'ellipsis')
      assert.equal(row.titleWhiteSpace, 'nowrap')
      assert.equal(row.projectOverflow, 'ellipsis')
      assert.equal(row.projectWhiteSpace, 'nowrap')
      assert.match(row.transitionProperty, /background-color/)
      assert.match(row.transitionDuration, /0\.14s/)
    }
    for (let index = 1; index < sortedRows.length; index += 1) {
      assert.ok(
        sortedRows[index].button.top >= sortedRows[index - 1].button.bottom - 0.5,
        'adjacent run rows overlap',
      )
    }
    const stateRightEdges = sidebar.map((row) => row.state.right)
    assert.ok(
      Math.max(...stateRightEdges) - Math.min(...stateRightEdges) <= 1,
      `run states do not share a right edge: ${JSON.stringify(stateRightEdges)}`,
    )
    assert.ok(sidebar.some((row) => row.titleClipped))
    assert.ok(sidebar.some((row) => row.projectClipped))
    const selected = sidebar.find((row) => row.selected)
    assert.ok(selected, 'booted recent run should be selected')
    assert.notEqual(selected.selectedBackground, 'rgba(0, 0, 0, 0)')
    await page.screenshot({
      path: path.join(artifactDir, 'polish-phase10-workflow-run-rail-1440.png'),
    })

    await page.emulateMedia({ reducedMotion: 'reduce' })
    const reducedTransition = await page
      .locator('.work-feed > button .work-feed-state')
      .first()
      .evaluate((state) => getComputedStyle(state.closest('button')).transitionDuration)
    assert.equal(reducedTransition, '0s')
    await closePage(page)
  }

  // -------------------------------------------------------------------------
  // 5. A failed stop stays next to the stop control, keeps the current node,
  //    and retries in place with the same idempotency key before showing the
  //    stopped state at the same location.
  // -------------------------------------------------------------------------
  {
    const page = await newPage()
    const runId = 'WF-R-PHASE10-STOP'
    const recent = [
      {
        runId,
        title: '停止失败就近反馈',
        state: 'waiting_reply',
        projectLabel: 'CORE',
        at: Date.now(),
      },
    ]
    let runState = 'waiting_reply'
    let actionCount = 0
    const actionKeys = []
    const actionBodies = []
    await page.route('**/api/v1/studio/workflows**', async (route) => {
      const request = route.request()
      const url = new URL(request.url())
      if (url.pathname !== '/api/v1/studio/workflows' || request.method() !== 'GET') {
        await route.continue()
        return
      }
      await fulfillJson(route, 200, okBody({ items: [], nextCursor: null }))
    })
    await page.route('**/api/v1/studio/workflow-runs/**', async (route) => {
      const request = route.request()
      const url = new URL(request.url())
      if (url.pathname.endsWith('/events')) {
        await fulfillJson(route, 200, okBody({ items: [], nextAfter: 0 }))
        return
      }
      if (url.pathname.endsWith('/actions') && request.method() === 'POST') {
        actionCount += 1
        actionKeys.push(request.headers()['idempotency-key'] ?? null)
        actionBodies.push(request.postDataJSON())
        if (actionCount === 1) {
          await fulfillJson(
            route,
            503,
            errorBody('E2E_STOP_FAILED', '模拟停止服务暂时不可用'),
          )
          return
        }
        runState = 'stopped'
        await fulfillJson(route, 200, okBody({ runId, revision: 2, state: 'stopped' }))
        return
      }
      if (request.method() === 'GET' && url.pathname.endsWith(runId)) {
        const stepState = runState === 'stopped' ? 'stopped' : 'waiting_reply'
        await fulfillJson(
          route,
          200,
          okBody({
            runId,
            workflowId: 'WF-STOP-CHECK',
            goal: '停止失败就近反馈',
            state: runState,
            revision: runState === 'stopped' ? 2 : 1,
            steps: [
              {
                stepId: 'INV',
                title: '等待答复',
                owner,
                projectId: project.id,
                state: stepState,
                attempts: [
                  {
                    attemptId: 'ATTEMPT-STOP-1',
                    state: stepState,
                    messages: [],
                  },
                ],
              },
            ],
          }),
        )
        return
      }
      await route.continue()
    })

    await page.goto('/#/orchestration', { waitUntil: 'domcontentloaded' })
    await page.locator('#prefContent[data-page="orchestration"]').waitFor({ state: 'visible' })
    await page.evaluate((items) => {
      localStorage.setItem('matrix.studio.orchestration.recentRuns', JSON.stringify(items))
    }, recent)
    await page.reload({ waitUntil: 'domcontentloaded' })
    const runbar = page.locator('.dt-runbar')
    await runbar.waitFor({ state: 'visible' })
    const stopButton = runbar.getByRole('button', { name: '停止', exact: true })
    await stopButton.click()

    const inlineError = runbar.locator('.page-run-stop-error')
    await inlineError.waitFor({ state: 'visible' })
    const inlineText = await inlineError.innerText()
    assert.match(inlineText, /停止失败，仍在等待答复/)
    assert.match(inlineText, /模拟停止服务暂时不可用/)
    assert.equal(await page.locator('.page-orch .page-notice--error').count(), 0)
    const stopBox = await stopButton.boundingBox()
    const inlineBox = await inlineError.boundingBox()
    assert.ok(stopBox && inlineBox)
    assert.ok(
      inlineBox.y >= stopBox.y + stopBox.height - 1 &&
        inlineBox.y - (stopBox.y + stopBox.height) <= 30,
      'stop failure should sit directly next to the stop control',
    )
    await page.screenshot({
      path: path.join(artifactDir, 'polish-phase10-workflow-stop-error-1440.png'),
    })

    await inlineError.getByRole('button', { name: '重试停止', exact: true }).click()
    await inlineError.waitFor({ state: 'detached' })
    await page.waitForFunction(() => document.querySelector('.dt-runbar')?.textContent?.includes('已停止'))
    assert.equal(actionCount, 2)
    assert.ok(actionKeys[0])
    assert.equal(actionKeys[0], actionKeys[1])
    assert.equal(actionBodies[0].action, 'stop')
    assert.equal(actionBodies[1].action, 'stop')
    await closePage(page)
  }

  assert.deepEqual(errors, [])
  console.log('[studio-polish-phase10] browser verification passed')
}

main()
  .catch((error) => {
    console.error('[studio-polish-phase10] FAILED:', error)
    if (errors.length) {
      console.error('[studio-polish-phase10] page errors:', JSON.stringify(errors))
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
      console.error('[studio-polish-phase10] cleanup warning:', error)
    }
    try {
      await removeRoot(root)
    } catch (error) {
      console.error('[studio-polish-phase10] cleanup warning:', error)
    }
  })
