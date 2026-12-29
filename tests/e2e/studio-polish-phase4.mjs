// Fourth desktop polish pass: Fleet view restoration, skill action recovery,
// MCP single-source controls/feedback, and focus/feedback details.
//
// Run after `npm run build`:
//   node tests/e2e/studio-polish-phase4.mjs
import assert from 'node:assert/strict'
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
let server = null
let browser = null
let context = null
const errors = []

async function main() {
  server = await startRelay({ root })
  const api = apiFactory(server)
  const repo = makeRepo(root, 'phase4-ui-repo')
  const project = ok(
    await api('POST', '/projects', {
      code: 'P4UI',
      name: 'Phase 4 Fleet Project',
      path: repo,
      allowedHarnesses: ['PI'],
    }),
    'create phase 4 project',
  ).project

  for (let index = 1; index <= 8; index += 1) {
    ok(
      await api('POST', '/studio/workspaces', {
        name: `Phase 4 Workspace ${String(index).padStart(2, '0')}`,
        repos: [{ projectId: project.id, worktree: 'new' }],
      }),
      `create phase 4 workspace ${index}`,
    )
  }

  const skillAlpha = ok(
    await api('POST', '/studio/skills', {
      key: 'phase4-alpha',
      name: 'Phase 4 Alpha Skill',
      description: '验证删除失败后的底栏恢复与相邻项焦点',
      body: 'phase4-alpha',
      enabled: true,
    }),
    'create phase 4 alpha skill',
  ).item
  const skillBeta = ok(
    await api('POST', '/studio/skills', {
      key: 'phase4-beta',
      name: 'Phase 4 Beta Skill',
      description: '验证启停失败后的就地重试',
      body: 'phase4-beta',
      enabled: true,
    }),
    'create phase 4 beta skill',
  ).item
  const mcpServer = ok(
    await api('POST', '/studio/mcp-servers', {
      name: 'Phase 4 MCP Server',
      transport: 'http',
      url: 'http://127.0.0.1:9/mcp',
      enabled: true,
    }),
    'create phase 4 MCP server',
  ).item

  browser = await launchBrowser(false)
  context = await browser.newContext({
    baseURL: server.baseUrl,
    viewport: { width: 1440, height: 900 },
  })
  const page = await context.newPage()
  page.setDefaultTimeout(25_000)
  page.on('pageerror', (error) => errors.push(`pageerror: ${error}`))
  page.on('console', (message) => {
    if (message.type() === 'error' && !/Failed to load resource/i.test(message.text())) {
      errors.push(`console: ${message.text()}`)
    }
  })

  // 1. Fleet keeps filters, scroll position and the first visible workspace
  // across the Workspaces round trip.
  await page.goto('/#/fleet', { waitUntil: 'domcontentloaded' })
  const fleetScroller = page.locator('.cf-content[data-page="fleet"]')
  await fleetScroller.waitFor({ state: 'visible' })
  await page.locator('.cf-ws-card').nth(7).waitFor({ state: 'attached' })
  const projectFilter = page.locator('.cf-filter').filter({ hasText: '项目' }).locator('select')
  await projectFilter.selectOption(project.id)
  await page.waitForFunction(() => document.querySelectorAll('.cf-ws-card').length === 8)
  await fleetScroller.evaluate((node) => {
    node.scrollTop = node.scrollHeight
  })
  await page.waitForFunction(
    () =>
      (document.querySelector('.cf-content[data-page="fleet"]')?.scrollTop ?? 0) > 100 &&
      document.querySelector('.cf-filters')?.dataset.stuck === 'true',
  )
  await page.locator('.cf-topbar').getByRole('button', { name: '工作区', exact: true }).click()
  await page
    .locator('.cf-topbar')
    .getByRole('heading', { name: '工作区', exact: true })
    .waitFor({ state: 'visible' })
  await page.locator('.cf-topbar').getByRole('button', { name: 'Fleet', exact: true }).click()
  await page.locator('.cf-restore-note').waitFor({ state: 'visible' })
  const restoredFleet = await page.evaluate(() => {
    const scroller = document.querySelector('.cf-content[data-page="fleet"]')
    const filters = document.querySelector('.cf-filters')
    const cards = Array.from(document.querySelectorAll('.cf-ws-card[data-restored="true"]'))
    return {
      scrollTop: scroller?.scrollTop ?? 0,
      stuck: filters?.getAttribute('data-stuck'),
      restored: cards.map((card) => card.getAttribute('data-fleet-workspace')),
    }
  })
  assert.equal(await projectFilter.inputValue(), project.id)
  assert.ok(restoredFleet.scrollTop > 100, `Fleet scroll should restore: ${restoredFleet.scrollTop}`)
  assert.equal(restoredFleet.stuck, 'true')
  assert.equal(restoredFleet.restored.length, 1)
  assert.ok(restoredFleet.restored[0])
  assert.match(await page.locator('.cf-restore-note').innerText(), /已恢复筛选和上次位置/)

  await page.getByRole('button', { name: '重置筛选', exact: true }).click()
  await page.waitForFunction(
    () => (document.querySelector('.cf-content[data-page="fleet"]')?.scrollTop ?? 1) <= 1,
  )
  assert.equal(await projectFilter.inputValue(), '')

  // 2. Skill toggle and delete failures stay attached to the affected skill,
  // focus their retry action, and leave the successful result in view.
  let toggleAttempts = 0
  const togglePattern = new RegExp(
    `/api/v1/studio/skills/${skillBeta.id}(?:\\?|$)`,
  )
  await page.route(togglePattern, async (route) => {
    if (route.request().method() !== 'PATCH') {
      await route.continue()
      return
    }
    toggleAttempts += 1
    if (toggleAttempts === 1) {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: false,
          error: { code: 'E2E_SKILL_TOGGLE_FAIL', message: '模拟技能停用失败' },
        }),
      })
      return
    }
    await route.continue()
  })

  await page.goto(
    `/#/library?tab=skills&selected=${encodeURIComponent(skillBeta.id)}`,
    { waitUntil: 'domcontentloaded' },
  )
  let libraryDialog = page.locator('dialog#panel.skill-library[open]')
  await libraryDialog.waitFor({ state: 'visible' })
  await libraryDialog
    .getByRole('heading', { name: new RegExp(skillBeta.name) })
    .waitFor({ state: 'visible' })
  await libraryDialog
    .getByRole('switch', { name: `停用技能 ${skillBeta.name}` })
    .click()
  const toggleFeedback = libraryDialog.locator('.lib-action-feedback.lib-action-error')
  await toggleFeedback.waitFor({ state: 'visible' })
  assert.match(await toggleFeedback.innerText(), /停用失败/)
  assert.match(await toggleFeedback.innerText(), /模拟技能停用失败/)
  const retryToggle = toggleFeedback.getByRole('button', { name: '重试停用', exact: true })
  await page.waitForFunction(() => document.activeElement?.textContent?.includes('重试停用'))
  await retryToggle.click()
  await toggleFeedback.waitFor({ state: 'hidden' })
  await page.waitForFunction(
    (name) =>
      Array.from(document.querySelectorAll('[role="switch"]')).some(
        (node) =>
          node.getAttribute('aria-label')?.includes(name) &&
          node.getAttribute('aria-checked') === 'false',
      ),
    skillBeta.name,
  )
  assert.equal(toggleAttempts, 2)
  await page.unroute(togglePattern)

  let deleteAttempts = 0
  const deletePattern = new RegExp(
    `/api/v1/studio/skills/${skillAlpha.id}(?:\\?|$)`,
  )
  await page.route(deletePattern, async (route) => {
    if (route.request().method() !== 'DELETE') {
      await route.continue()
      return
    }
    deleteAttempts += 1
    if (deleteAttempts === 1) {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: false,
          error: { code: 'E2E_SKILL_DELETE_FAIL', message: '模拟技能删除失败' },
        }),
      })
      return
    }
    await route.continue()
  })

  await libraryDialog.locator(`.lib-entry[data-skill-id="${skillAlpha.id}"]`).click()
  await libraryDialog
    .getByRole('heading', { name: new RegExp(skillAlpha.name) })
    .waitFor({ state: 'visible' })
  const skillFooter = libraryDialog.locator('.lib-footer')
  await skillFooter.getByRole('button', { name: '删除', exact: true }).click()
  await skillFooter.getByRole('button', { name: '确认删除', exact: true }).click()
  const deleteFeedback = skillFooter.locator('.lib-action-error[role="alert"]')
  await deleteFeedback.waitFor({ state: 'visible' })
  const deleteFeedbackText = await deleteFeedback.innerText()
  assert.match(deleteFeedbackText, /删除失败/)
  assert.ok(deleteFeedbackText.includes(`/${skillAlpha.key} v1`))
  assert.match(deleteFeedbackText, /模拟技能删除失败/)
  const retryDelete = skillFooter.getByRole('button', { name: '重试删除', exact: true })
  await page.waitForFunction(() => document.activeElement?.textContent?.includes('重试删除'))
  await retryDelete.click()
  await deleteFeedback.waitFor({ state: 'hidden' })
  await page.waitForFunction(
    (deletedId) => {
      const active = document.activeElement
      return (
        active?.classList.contains('lib-entry') === true &&
        active.getAttribute('aria-current') === 'true' &&
        Boolean(active.getAttribute('data-skill-id')) &&
        active.getAttribute('data-skill-id') !== deletedId
      )
    },
    skillAlpha.id,
  )
  assert.equal(deleteAttempts, 2)
  await page.unroute(deletePattern)

  // 3. MCP exposes one sync action and keeps probe failures in a single inline
  // result with an explicit mode-aware retry.
  let probeAttempts = 0
  const probePattern = new RegExp(
    `/api/v1/studio/mcp-servers/${mcpServer.id}/probe$`,
  )
  await page.route(probePattern, async (route) => {
    probeAttempts += 1
    if (probeAttempts === 1) {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: false,
          error: { code: 'E2E_MCP_PROBE_FAIL', message: '模拟 MCP 检测失败' },
        }),
      })
      return
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        data: {
          state: 'ok',
          checkedAt: new Date().toISOString(),
          reason: null,
          connectionRevision: mcpServer.connectionRevision,
          toolsRevision: mcpServer.toolsRevision,
          tools: [],
        },
      }),
    })
  })

  await libraryDialog.getByRole('button', { name: 'MCP 服务器', exact: true }).click()
  await libraryDialog
    .locator('.lib-index .lib-entry')
    .filter({ hasText: mcpServer.name })
    .click()
  const libraryMain = libraryDialog.locator('.lib-main')
  await libraryMain
    .getByRole('heading', { name: mcpServer.name, exact: true })
    .waitFor({ state: 'visible' })
  assert.equal(
    await libraryDialog.getByRole('button', { name: '同步工具', exact: true }).count(),
    1,
    'MCP detail should keep only the tool-section sync action',
  )
  await libraryMain.getByRole('button', { name: '检测连接', exact: true }).click()
  const probeFailure = libraryMain.locator('.cat-notice.warn[role="alert"]')
  await probeFailure.waitFor({ state: 'visible' })
  assert.match(await probeFailure.innerText(), /模拟 MCP 检测失败/)
  const mainText = await libraryMain.innerText()
  assert.equal(
    mainText.split('模拟 MCP 检测失败').length - 1,
    1,
    'MCP failure reason should appear only once',
  )
  const retryProbe = libraryMain.getByRole('button', { name: '重试检测', exact: true })
  await retryProbe.waitFor({ state: 'visible' })
  await retryProbe.click()
  await retryProbe.waitFor({ state: 'hidden' })
  await libraryMain.locator('.lib-controls').filter({ hasText: '已连接' }).waitFor({ state: 'visible' })
  assert.equal(probeAttempts, 2)
  await page.unroute(probePattern)

  assert.deepEqual(errors, [])
  console.log(
    'STUDIO_POLISH_PHASE4_PASS',
    JSON.stringify({
      fleetRestore: true,
      skillToggleRetry: true,
      skillDeleteRetry: true,
      mcpSingleSync: true,
      mcpProbeRetry: true,
    }),
  )
}

try {
  await main()
} catch (error) {
  console.error('[studio-polish-phase4-e2e] failed:', error)
  if (errors.length) console.error('[studio-polish-phase4-e2e] page errors:', JSON.stringify(errors))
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
