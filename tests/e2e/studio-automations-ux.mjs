// Deterministic browser E2E for Automation page UX polish:
// scheduler/retry truth, permission summary, custom RRULE readability,
// search explanation, form recovery, sidebar alignment and focus restoration.
//
// Run after `npm run build`:
//   node tests/e2e/studio-automations-ux.mjs
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import {
  apiFactory,
  launchBrowser,
  makeRepo,
  makeRoot,
  ok,
  startRelay,
  stopRelay,
} from '../ui/lib/harness.mjs'

const root = makeRoot('relay-automations-ux-')
let server = null
let browser = null
let context = null
const errors = []

async function main() {
  server = await startRelay({ root, demoCatalog: true, fakeHarnesses: true })
  const api = apiFactory(server)
  const projectA = ok(
    await api('POST', '/projects', {
      code: 'AUTO',
      name: '核心服务',
      path: makeRepo(root, 'AUTO'),
      allowedHarnesses: ['PI'],
    }),
    'register project A',
  ).project
  const projectB = ok(
    await api('POST', '/projects', {
      code: 'API',
      name: '接口服务',
      path: makeRepo(root, 'API'),
      allowedHarnesses: ['PI'],
    }),
    'register project B',
  ).project
  const searchProjectTarget = ok(
    await api('POST', '/projects', {
      code: 'LUMEN',
      name: 'LUMEN 接口服务',
      path: makeRepo(root, 'LUMEN'),
      allowedHarnesses: ['PI'],
    }),
    'register LUMEN search project',
  ).project
  const targets = ok(await api('GET', '/studio/targets?limit=100'), 'list targets').items
  const ownerTarget =
    targets.find((item) => item.kind === 'bot') ??
    targets.find((item) => item.kind === 'agent') ??
    targets[0]
  assert.ok(ownerTarget, 'demo catalog should expose an automation target')
  const owner = {
    kind: ownerTarget.kind,
    id: ownerTarget.id,
    version: ownerTarget.version,
  }

  async function createAutomation(name, overrides = {}) {
    const payload = {
      name,
      owner,
      projectIds: [projectA.id],
      instruction: `执行“${name}”并报告结果。`,
      schedule: 'daily',
      at: '09:30',
      timeZone: 'Asia/Shanghai',
      enabled: true,
      reuse: true,
      timeout: 60,
      retryMax: 0,
      retryBackoffSec: 60,
      ...overrides,
    }
    if (payload.schedule === 'custom') delete payload.at
    return ok(
      await api('POST', '/studio/automations', payload),
      `create automation ${name}`,
    ).item
  }

  let scrollTarget = null
  for (let index = 1; index <= 18; index += 1) {
    const longSuffix =
      index === 1
        ? '跨区域生产发布与回归验证流程的完整超长任务名称用于确认侧栏截断与滚动定位'
        : '常规检查'
    const item = await createAutomation(`自动化任务 ${String(index).padStart(2, '0')} · ${longSuffix}`, {
      schedule: 'manual',
    })
    if (index === 1) scrollTarget = item
  }

  // Newest first in the page means this creation order renders as name,
  // project, instruction hits when searching for LUMEN.
  const searchInstruction = await createAutomation('构建验收', {
    instruction: '检查 LUMEN 接口构建产物，并列出失败项。',
  })
  const searchProject = await createAutomation('接口巡检', {
    projectIds: [searchProjectTarget.id],
  })
  const searchName = await createAutomation('LUMEN 日报', {
    instruction: '汇总当日发布和测试结果。',
  })

  const customRule =
    'FREQ=WEEKLY;BYDAY=MO,WE,FR;BYHOUR=9;BYMINUTE=0;COUNT=6'
  const customAutomation = await createAutomation('自定义节奏发布', {
    schedule: 'custom',
    rrule: customRule,
    projectIds: [projectA.id, projectB.id],
    sessionPermission: 'full_access',
    retryMax: 2,
    retryBackoffSec: 45,
  })

  const retryAutomation = await createAutomation('预检失败重试任务', {
    precheck: { command: 'exit 1', timeout: 5 },
    retryMax: 1,
    retryBackoffSec: 3600,
    sessionPermission: 'ask',
  })
  const failedRun = ok(
    await api('POST', `/studio/automations/${retryAutomation.id}/runs`, {
      expectedVersion: retryAutomation.version,
      dryRun: false,
    }),
    'run automation with failing precheck',
  )
  assert.equal(failedRun.state, 'precheck_failed')
  const retryRun = ok(
    await api('GET', `/studio/automations/${retryAutomation.id}/runs`),
    'list automation runs',
  ).items.find((item) => item.state === 'retry_scheduled')
  assert.ok(retryRun, 'failed precheck should schedule a retry')

  browser = await launchBrowser(false)
  context = await browser.newContext({
    baseURL: server.baseUrl,
    viewport: { width: 1440, height: 900 },
    colorScheme: 'dark',
  })
  const page = await context.newPage()
  page.setDefaultTimeout(30_000)
  page.on('pageerror', (error) => errors.push(`pageerror: ${error}`))
  page.on('console', (message) => {
    if (message.type() === 'error' && !/Failed to load resource/i.test(message.text())) {
      errors.push(`console: ${message.text()}`)
    }
  })

  await page.goto(`/#/automations?selected=${encodeURIComponent(retryAutomation.id)}`, {
    waitUntil: 'domcontentloaded',
  })
  await page.locator('#prefContent[data-page="automations"]').waitFor()
  await page.locator('.page-auto-list .dt-item').first().waitFor()

  // 1. Scheduler state is explicit and immediately reversible.
  const schedulerNotice = page.locator('.page-auto-toolbar').locator('..').locator('.page-notice').first()
  await schedulerNotice.getByText(/定时自动调度已开启 · 5000 ms/).waitFor()
  assert.match(await schedulerNotice.innerText(), /关闭后将暂停 1 个任务的 1 条待执行重试/)
  const schedulerToggle = page.getByRole('checkbox', { name: '定时自动调度', exact: true })
  assert.equal(await schedulerToggle.isChecked(), true)
  assert.equal(
    ok(await api('GET', '/studio/automations/runtime'), 'read default runtime').runtime.scheduleEnabled,
    true,
  )
  await schedulerToggle.click()
  await schedulerNotice.getByText(/定时自动调度未开启/).waitFor()
  assert.match(await schedulerNotice.innerText(), /开启后将恢复 1 个任务的 1 条待执行重试/)
  assert.equal(await schedulerToggle.isChecked(), false)
  assert.equal(
    ok(await api('GET', '/studio/automations/runtime'), 'read disabled runtime').runtime.scheduleEnabled,
    false,
  )
  await schedulerToggle.click()
  await schedulerNotice.getByText(/定时自动调度已开启 · 5000 ms/).waitFor()
  assert.equal(await schedulerToggle.isChecked(), true)
  assert.equal(
    ok(await api('GET', '/studio/automations/runtime'), 'read re-enabled runtime').runtime.scheduleEnabled,
    true,
  )
  await schedulerToggle.click()
  await schedulerNotice.getByText(/定时自动调度未开启/).waitFor()
  assert.equal(await schedulerToggle.isChecked(), false)
  assert.equal(
    ok(await api('GET', '/studio/automations/runtime'), 'read final disabled runtime').runtime.scheduleEnabled,
    false,
  )

  // 2. A retry while scheduling is off is labelled paused, not scheduled.
  const retrySummary = page.locator('.auto-retry-summary')
  await retrySummary.waitFor()
  assert.match(await retrySummary.innerText(), /有 1 条重试已暂停/)
  assert.match(await page.locator('.auto-failure-banner').innerText(), /预检失败/)
  assert.match(
    await page.locator('.page-auto-list [data-automation-id]').filter({ hasText: retryAutomation.name }).innerText(),
    /调度已关 · 暂不触发/,
  )
  await retrySummary.locator(`[data-cancel-retry="${retryRun.runId}"]`).click()
  const retryFeedback = page.locator('[data-retry-feedback="success"]')
  await retryFeedback.waitFor()
  assert.match(await retryFeedback.innerText(), new RegExp(`已取消运行 #${retryRun.runId} 的自动重试`))
  await page.locator('.auto-retry-summary').waitFor({ state: 'hidden' })
  const canceledRun = ok(
    await api('GET', `/studio/automations/${retryAutomation.id}/runs`),
    'list runs after cancellation',
  ).items.find((item) => item.runId === retryRun.runId)
  assert.equal(canceledRun?.state, 'canceled')

  // 3. Permission scope is visible beside formal-run controls and can be
  // expanded into exact projects; leaving the editor restores row focus.
  await page
    .locator('.work-feed > button')
    .filter({ hasText: customAutomation.name })
    .click()
  await page
    .locator('.ow-rule-detail > .dt-heading')
    .getByText(customAutomation.name, { exact: true })
    .waitFor()
  const permission = page.locator('.ow-run-scope')
  const permissionSummary = permission.locator('[data-permission-summary]')
  const permissionText = await permissionSummary.innerText()
  for (const expected of ['2 个项目', '完全访问', '工具自动执行']) {
    assert.ok(permissionText.includes(expected), `permission summary missing ${expected}: ${permissionText}`)
  }
  await permissionSummary.click()
  assert.equal(await permission.evaluate((node) => node.open), true)
  assert.equal(await permission.locator('.ow-scope-project').count(), 2)
  const scopeText = await permission.locator('.ow-scope-details').innerText()
  assert.ok(scopeText.includes(projectA.name) && scopeText.includes(projectA.code), scopeText)
  assert.ok(scopeText.includes(projectB.name) && scopeText.includes(projectB.code), scopeText)
  await permission.getByRole('button', { name: '修改权限' }).click()
  const form = page.locator('form.page-auto-form')
  await form.waitFor()
  assert.equal(await page.getByLabel('定时任务会话权限').inputValue(), 'full_access')
  await form.locator('.auto-form-footer-actions').getByRole('button', { name: '取消', exact: true }).click()
  await form.waitFor({ state: 'hidden' })
  await page.waitForFunction(
    (id) =>
      document.activeElement?.getAttribute('title') === '编辑任务' &&
      document.activeElement?.closest('[data-automation-id]')?.getAttribute('data-automation-id') === id,
    customAutomation.id,
  )

  // 4. Custom RRULE is humanized first; raw syntax stays in advanced details
  // and all three upcoming occurrences remain visible.
  assert.match(
    await page.locator('.ow-schedule-summary b').innerText(),
    /^周一、三、五 09:00 · 上海时间$/,
  )
  assert.equal(await page.locator('[data-next-runs] li').count(), 3)
  const rawRule = page.locator('.ow-raw-rrule')
  assert.equal(await rawRule.evaluate((node) => node.open), false)
  await rawRule.locator('summary').click()
  assert.equal(await rawRule.evaluate((node) => node.open), true)
  assert.equal(await rawRule.locator('code').innerText(), `RRULE:${customRule}`)

  // 5. Search explains why rows matched and highlights the actual field.
  const search = page.getByLabel('搜索定时任务')
  await search.fill('LUMEN')
  const searchSummary = page.locator('[data-auto-search-summary]')
  await searchSummary.waitFor()
  const searchSummaryText = await searchSummary.innerText()
  assert.match(searchSummaryText, /找到\s*3\s*个任务/)
  for (const field of ['名称', '项目', '指令']) {
    assert.ok(searchSummaryText.includes(field), `search summary should name ${field}: ${searchSummaryText}`)
  }
  assert.equal(await page.locator('.page-auto-list .dt-item').count(), 3)
  const marks = page.locator('.page-auto-list .auto-search-hit mark')
  assert.equal(await marks.count(), 3)
  assert.deepEqual(
    await marks.allInnerTexts(),
    ['LUMEN', 'LUMEN', 'LUMEN'],
    'each matching row should highlight the searched term',
  )
  for (const item of [searchName, searchProject, searchInstruction]) {
    assert.equal(await page.locator(`[data-automation-id="${item.id}"]`).count(), 1)
  }
  await search.fill('')
  await page.waitForFunction(() => document.querySelectorAll('.page-auto-list .dt-item').length === 23)

  // 6. The sidebar shares one icon centerline, label start and trailing edge;
  // long titles ellipsize instead of wrapping or overlapping metadata.
  const sidebar = await page.locator('.work-rail').evaluate((rail) => {
    const buttons = [
      rail.querySelector('.work-return'),
      ...rail.querySelectorAll('.work-top > button'),
      ...rail.querySelectorAll('.work-feed > button'),
      rail.querySelector(':scope > button:last-of-type'),
    ].filter((node) => node instanceof HTMLElement && node.getClientRects().length)
    const center = (rect) => rect.left + rect.width / 2
    const iconCenters = buttons.map((button) => {
      const icon = button.querySelector(':scope > svg')
      return center(icon.getBoundingClientRect())
    })
    const labelLefts = buttons.map((button) => {
      const label = button.matches('.work-feed > button')
        ? button.querySelector('.work-feed-copy')
        : button.querySelector('span')
      return label.getBoundingClientRect().left
    })
    const trailingEdges = [
      ...rail.querySelectorAll('.work-return kbd, .work-feed-state'),
    ]
      .filter((node) => node.getClientRects().length)
      .map((node) => node.getBoundingClientRect().right)
    const longTitle = [...rail.querySelectorAll('.work-feed-copy > b')].reduce((longest, node) =>
      node.textContent.length > longest.textContent.length ? node : longest,
    )
    const longStyle = getComputedStyle(longTitle)
    return {
      iconCenters,
      labelLefts,
      trailingEdges,
      longTitle: {
        clientWidth: longTitle.clientWidth,
        scrollWidth: longTitle.scrollWidth,
        overflow: longStyle.overflow,
        textOverflow: longStyle.textOverflow,
        whiteSpace: longStyle.whiteSpace,
      },
    }
  })
  assert.ok(
    Math.max(...sidebar.iconCenters) - Math.min(...sidebar.iconCenters) <= 1,
    `sidebar icons are not on one centerline: ${JSON.stringify(sidebar.iconCenters)}`,
  )
  assert.ok(
    Math.max(...sidebar.labelLefts) - Math.min(...sidebar.labelLefts) <= 1,
    `sidebar labels do not share one start edge: ${JSON.stringify(sidebar.labelLefts)}`,
  )
  assert.ok(
    Math.max(...sidebar.trailingEdges) - Math.min(...sidebar.trailingEdges) <= 1,
    `sidebar trailing details do not share one edge: ${JSON.stringify(sidebar.trailingEdges)}`,
  )
  assert.ok(sidebar.longTitle.scrollWidth > sidebar.longTitle.clientWidth)
  assert.equal(sidebar.longTitle.overflow, 'hidden')
  assert.equal(sidebar.longTitle.textOverflow, 'ellipsis')
  assert.equal(sidebar.longTitle.whiteSpace, 'nowrap')

  // 7. Loading a selected task near the end scrolls both the sidebar feed and
  // the central list so the selected object is fully visible.
  assert.ok(scrollTarget, 'scroll target should exist')
  await page.goto(`/#/automations?selected=${encodeURIComponent(scrollTarget.id)}`, {
    waitUntil: 'domcontentloaded',
  })
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.locator(`[data-automation-id="${scrollTarget.id}"].dt-selected`).waitFor()
  await page.waitForFunction((id) => {
    const row = document.querySelector(`[data-automation-id="${id}"]`)
    const feed = document.querySelector('.work-feed')
    const feedButton = feed?.querySelector('button[aria-current="true"]')
    const list = document.querySelector('.page-auto-list')
    if (!row || !feed || !feedButton || !list) return false
    const rowRect = row.getBoundingClientRect()
    const listRect = list.getBoundingClientRect()
    const feedButtonRect = feedButton.getBoundingClientRect()
    const feedRect = feed.getBoundingClientRect()
    return (
      rowRect.top >= listRect.top - 1 &&
      rowRect.bottom <= listRect.bottom + 1 &&
      feedButtonRect.top >= feedRect.top - 1 &&
      feedButtonRect.bottom <= feedRect.bottom + 1
    )
  }, scrollTarget.id)

  // 8. Validation focuses the exact field; a failed edit preserves the draft,
  // names the saved version, and retry saves without reopening the form.
  const createButton = page.getByRole('button', { name: '新建定时任务' }).first()
  await createButton.click()
  const createForm = page.locator('form.page-auto-form')
  await createForm.waitFor()
  await createForm.getByRole('button', { name: '创建任务' }).click()
  await page.locator('[data-auto-form-error="validation"]').waitFor()
  const nameField = createForm.locator('.cat-field input').first()
  assert.equal(await nameField.getAttribute('aria-invalid'), 'true')
  assert.ok(await nameField.evaluate((field) => field === document.activeElement))
  assert.ok(
    await nameField.evaluate((field) => {
      const error = document.getElementById(field.getAttribute('aria-describedby'))
      const rect = error?.getBoundingClientRect()
      return Boolean(rect && rect.top >= 0 && rect.bottom <= innerHeight)
    }),
    'validation reason should be scrolled into view with the focused field',
  )
  await createForm.locator('.auto-form-footer-actions').getByRole('button', { name: '取消', exact: true }).click()
  await createForm.waitFor({ state: 'hidden' })
  await page.waitForFunction(
    () => document.activeElement?.textContent?.includes('新建定时任务'),
  )

  await page
    .locator(`[data-automation-id="${customAutomation.id}"] button[title="编辑任务"]`)
    .click()
  const editForm = page.locator('form.page-auto-form')
  await editForm.waitFor()
  const editedName = '保存失败仍保留的新名称'
  await editForm.locator('.cat-field input').first().fill(editedName)

  let saveAttempts = 0
  const editRoute = /\/api\/v1\/studio\/automations\/[^/?]+$/
  await page.route(editRoute, async (route) => {
    const request = route.request()
    const pathname = new URL(request.url()).pathname
    if (request.method() !== 'PATCH' || pathname === '/api/v1/studio/automations/runtime') {
      await route.continue()
      return
    }
    saveAttempts += 1
    if (saveAttempts === 1) {
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: false,
          error: { code: 'E2E_AUTOMATION_SAVE_FAILED', message: 'automation save temporarily unavailable' },
        }),
      })
      return
    }
    await route.continue()
  })
  await editForm.getByRole('button', { name: '保存更改' }).click()
  const saveError = page.locator('[data-auto-form-error="save"]')
  await saveError.waitFor()
  assert.match(await saveError.innerText(), /保存失败，当前修改已保留/)
  assert.match(await saveError.innerText(), /automation save temporarily unavailable/)
  assert.equal(await editForm.locator('.cat-field input').first().inputValue(), editedName)
  assert.equal(
    await editForm.locator('.auto-saved-version').innerText(),
    `已保存版本 v${customAutomation.version}`,
  )
  await saveError.locator('[data-retry-save]').click()
  await editForm.waitFor({ state: 'hidden' })
  assert.equal(saveAttempts, 2)
  const savedAutomation = ok(
    await api('GET', `/studio/automations/${customAutomation.id}`),
    'read retried automation',
  ).item
  assert.equal(savedAutomation.name, editedName)
  assert.equal(savedAutomation.version, customAutomation.version + 1)
  await page.waitForFunction(
    (id) =>
      document.activeElement?.getAttribute('title') === '编辑任务' &&
      document.activeElement?.closest('[data-automation-id]')?.getAttribute('data-automation-id') === id,
    customAutomation.id,
  )
  await page.unroute(editRoute)

  // 9. Delete confirmation names the affected run count, starts on Cancel and
  // returns focus to the real Delete trigger after cancellation.
  const detailHeading = page.locator('.ow-rule-detail > .dt-heading')
  const deleteButton = detailHeading.getByRole('button', { name: '删除', exact: true })
  await deleteButton.click()
  const removeConfirm = page.locator('.ow-remove')
  await removeConfirm.waitFor()
  assert.match(await removeConfirm.innerText(), /删除此任务和 \d+ 条运行记录？/)
  const cancelRemove = removeConfirm.getByRole('button', { name: '取消', exact: true })
  await page.waitForFunction(
    (button) => document.activeElement === button,
    await cancelRemove.elementHandle(),
  )
  await cancelRemove.click()
  await removeConfirm.waitFor({ state: 'hidden' })
  await page.waitForFunction(
    (button) => document.activeElement === button,
    await deleteButton.elementHandle(),
  )

  // 10. Minimum desktop and narrow layouts keep the work surface within the
  // viewport without horizontal page or panel overflow.
  await page.setViewportSize({ width: 1024, height: 680 })
  await page.goto(`/#/automations?selected=${encodeURIComponent(customAutomation.id)}`, {
    waitUntil: 'domcontentloaded',
  })
  await page.locator('#prefContent[data-page="automations"]').waitFor()
  await page.waitForTimeout(250)
  const minimumDesktop = await page.evaluate(() => {
    const main = document.querySelector('#prefContent')
    return {
      sw: document.documentElement.scrollWidth,
      iw: window.innerWidth,
      mainSw: main?.scrollWidth ?? 0,
      mainCw: main?.clientWidth ?? 0,
    }
  })
  assert.ok(
    minimumDesktop.sw <= minimumDesktop.iw + 1 &&
      minimumDesktop.mainSw <= minimumDesktop.mainCw + 1,
    `1024px automation overflow: ${JSON.stringify(minimumDesktop)}`,
  )

  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(`/#/automations?selected=${encodeURIComponent(customAutomation.id)}`, {
    waitUntil: 'domcontentloaded',
  })
  await page.locator('#prefContent[data-page="automations"]').waitFor()
  await page.waitForTimeout(300)
  const narrow = await page.evaluate(() => {
    const rail = document.querySelector('.work-rail')?.getBoundingClientRect()
    const notice = document.querySelector('.ow-scheduler-notice')?.getBoundingClientRect()
    const copy = document.querySelector('.ow-scheduler-copy')?.getBoundingClientRect()
    const toggle = document.querySelector('.ow-scheduler-toggle')?.getBoundingClientRect()
    const search = document.querySelector('.page-auto-toolbar .page-search')?.getBoundingClientRect()
    return {
      sw: document.documentElement.scrollWidth,
      iw: window.innerWidth,
      railWidth: rail?.width ?? 0,
      noticeWidth: notice?.width ?? 0,
      noticeHeight: notice?.height ?? 0,
      copyWidth: copy?.width ?? 0,
      copyHeight: copy?.height ?? 0,
      toggleWidth: toggle?.width ?? 0,
      searchWidth: search?.width ?? 0,
    }
  })
  assert.ok(narrow.sw <= narrow.iw + 1, `390px automation overflow: ${JSON.stringify(narrow)}`)
  assert.ok(narrow.railWidth <= 56, `390px work rail should collapse to icons: ${narrow.railWidth}`)
  assert.ok(
    narrow.copyWidth >= 220 && narrow.copyHeight <= 90,
    `390px scheduler copy should wrap at readable width: ${JSON.stringify(narrow)}`,
  )
  assert.ok(
    narrow.noticeWidth >= 280 && narrow.noticeHeight <= 190 && narrow.toggleWidth <= narrow.noticeWidth,
    `390px scheduler notice should stack cleanly: ${JSON.stringify(narrow)}`,
  )
  assert.ok(narrow.searchWidth >= 220, `390px search should use the available content width: ${narrow.searchWidth}`)

  assert.deepEqual(errors, [])
  console.log(
    'STUDIO_AUTOMATIONS_UX_PASS',
    JSON.stringify({
      scheduler: true,
      pausedRetry: true,
      permission: true,
      customRrule: true,
      search: true,
      sidebar: true,
      selectedScroll: true,
      formRecovery: true,
      deleteFocus: true,
      responsive: true,
    }),
  )
}

try {
  await main()
} catch (error) {
  console.error('[studio-automations-ux-e2e] failed:', error)
  if (errors.length) console.error('[studio-automations-ux-e2e] page errors:', JSON.stringify(errors))
  process.exitCode = 1
} finally {
  await context?.close().catch(() => {})
  await browser?.close().catch(() => {})
  if (server?.child) await stopRelay(server.child).catch(() => {})
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 })
  } catch {
    // best effort cleanup
  }
}
