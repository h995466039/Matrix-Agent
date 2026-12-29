// Browser E2E for the local declarative plugin marketplace (LibraryPage → 插件市场).
// Run after `npm run build` at the repo root:
//   node tests/e2e/studio-plugins.mjs
// Requires `registerStudioPluginRoutes` to be wired into the backend routes.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import {
  apiFactory,
  launchBrowser,
  makeRoot,
  repoRoot,
  startRelay,
  stopRelay,
} from '../ui/lib/harness.mjs'

if (!existsSync(join(repoRoot, 'frontend', 'dist', 'index.html'))) {
  console.error('frontend/dist is missing. Run `npm run build` first.')
  process.exit(2)
}

const root = makeRoot('relay-ui')
const shotsDir = join(root, 'plugins-shots')
mkdirSync(shotsDir, { recursive: true })

const EXPECTED_PLUGINS = [
  'code-review-suite',
  'api-contract-kit',
  'test-craft-kit',
  'release-toolkit',
  'incident-response-kit',
  'docs-studio-pack',
]

const server = await startRelay({ root })
const api = apiFactory(server)
const pageErrors = []
const consoleErrors = []
let expected503Responses = 0
let browser
let page

async function pluginData() {
  return (await api('GET', '/studio/plugins/installed')).data?.items ?? []
}

async function skillItems() {
  return (await api('GET', '/studio/skills')).data?.items ?? []
}

async function mcpItems() {
  return (await api('GET', '/studio/mcp-servers')).data?.items ?? []
}

function card(page, pluginKey) {
  return page.locator(`dialog#panel[open] .plg-card[data-plugin="${pluginKey}"]`)
}

async function waitAttr(selector, name, value, timeout = 15_000) {
  await page.waitForFunction(
    ([sel, attr, expected]) => {
      const node = document.querySelector(sel)
      return Boolean(node && node.getAttribute(attr) === expected)
    },
    [selector, name, value],
    { timeout },
  )
}

function cardSelector(pluginKey) {
  return `dialog#panel[open] .plg-card[data-plugin="${pluginKey}"]`
}

async function expandCapabilities(cardLocator) {
  const details = cardLocator.locator('.plg-caps-wrap')
  if (!(await details.evaluate((node) => node.open))) {
    await details.locator(':scope > summary').click()
  }
  await details.waitFor({ state: 'visible' })
}

async function collapseCapabilities(cardLocator) {
  const details = cardLocator.locator('.plg-caps-wrap')
  if (await details.evaluate((node) => node.open)) {
    await details.locator(':scope > summary').click()
  }
}

try {
  browser = await launchBrowser(false)
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 } })
  page = await context.newPage()
  page.setDefaultTimeout(20_000)
  page.on('pageerror', (error) => pageErrors.push(String(error)))
  page.on('console', (message) => {
    if (message.type() !== 'error') return
    const text = message.text()
    if (expected503Responses > 0 && text.includes('503')) {
      expected503Responses -= 1
      return
    }
    consoleErrors.push(text)
  })

  // 1. Open Studio and navigate to the library through the existing nav.
  await page.goto(`${server.baseUrl}/#/`, { waitUntil: 'domcontentloaded' })
  await page.locator('#bar').waitFor({ state: 'visible' })
  await page.locator('#hNav').getByRole('button', { name: /技能库/ }).first().click()
  const dialog = page.locator('dialog#panel[open]')
  await dialog.waitFor({ state: 'visible' })

  // Existing sections remain available next to the new marketplace tab.
  for (const label of ['Skills', 'MCP 服务器', '插件市场']) {
    const tab = dialog.getByRole('button', { name: label, exact: true })
    await tab.waitFor({ state: 'visible' })
    assert.equal(
      await tab.getAttribute('aria-pressed'),
      label === 'Skills' ? 'true' : 'false',
      `${label} tab initial state`,
    )
  }

  // 2. Switch to 插件市场 and verify the declarative catalog cards.
  await dialog.getByRole('button', { name: '插件市场', exact: true }).click()
  await dialog.getByRole('heading', { name: '内置插件' }).waitFor({ state: 'visible' })
  await page.waitForFunction(() => document.querySelectorAll('dialog#panel[open] .plg-card').length === 6)
  const keys = await dialog.locator('.plg-card').evaluateAll((nodes) => nodes.map((node) => node.dataset.plugin))
  assert.deepEqual(keys, EXPECTED_PLUGINS, 'catalog renders six deterministic plugins in order')

  const noticeText = await dialog.locator('.plg-notice').innerText()
  assert.match(noticeText, /本地声明式市场/)
  assert.match(noticeText, /不接受自定义代码/)
  assert.match(noticeText, /MCP 预设始终以停用状态安装/)
  assert.equal(await dialog.locator('.plg-stat').first().innerText().then((text) => text.replace(/\s+/g, ' ')), '已安装 0 / 6')
  assert.equal(await dialog.locator('.plg-nav-note').evaluate((node) => node.open), false, 'sidebar rules start collapsed')
  assert.equal(await dialog.locator('.plg-scope').evaluate((node) => node.open), false, 'install scope starts collapsed')

  const apiCard = card(page, 'api-contract-kit')
  const capabilityDetails = apiCard.locator('.plg-caps-wrap')
  assert.equal(await capabilityDetails.evaluate((node) => node.open), false, 'capabilities start collapsed')
  assert.match(await capabilityDetails.locator(':scope > summary').innerText(), /1 个技能 · 1 个 MCP 预设/)
  assert.match(await capabilityDetails.locator(':scope > summary').innerText(), /展开查看/)
  const apiVisibleText = await apiCard.innerText()
  for (const expected of ['API 契约工具包', '写入技能库', '添加停用的 MCP 预设']) {
    assert.ok(apiVisibleText.includes(expected), `api-contract-kit card should include "${expected}": ${apiVisibleText}`)
  }

  // Styling sanity: the card uses the themed tokens and the active tab is highlighted.
  const styleProbe = await apiCard.evaluate((node) => {
    const style = getComputedStyle(node)
    const activeTab = document.querySelector('dialog#panel[open] .lib-tabs [aria-pressed="true"]')
    const activeStyle = activeTab ? getComputedStyle(activeTab) : null
    return {
      background: style.backgroundColor,
      border: style.borderTopWidth,
      radius: style.borderTopLeftRadius,
      activeTabColor: activeStyle?.color ?? '',
      activeTabWeight: activeStyle?.fontWeight ?? '',
    }
  })
  assert.notEqual(styleProbe.background, 'rgba(0, 0, 0, 0)', 'card has a visible themed background')
  assert.equal(styleProbe.border, '1px')
  assert.equal(styleProbe.radius, '12px')
  assert.ok(Number(styleProbe.activeTabWeight) >= 500, `active tab should be emphasized: ${JSON.stringify(styleProbe)}`)

  await page.screenshot({ path: join(shotsDir, '01-catalog-dark-1440.png') })

  await page.setViewportSize({ width: 1024, height: 680 })
  await page.waitForTimeout(200)
  const firstScreen = await page.evaluate(() => {
    const content = document.querySelector('dialog#panel[open] .plg-content')
    const contentRect = content?.getBoundingClientRect()
    const visibleBottom = Math.min(contentRect?.bottom ?? window.innerHeight, window.innerHeight)
    const cards = Array.from(document.querySelectorAll('dialog#panel[open] .plg-card')).slice(0, 2)
    return {
      visibleBottom,
      actions: cards.map((node) => {
        const action = node.querySelector('.plg-card-foot button')
        const rect = action?.getBoundingClientRect()
        return {
          plugin: node.getAttribute('data-plugin'),
          top: rect?.top ?? -1,
          bottom: rect?.bottom ?? -1,
        }
      }),
    }
  })
  assert.equal(firstScreen.actions.length, 2, 'first screen contains at least two catalog cards')
  for (const action of firstScreen.actions) {
    assert.ok(
      action.top >= 0 && action.bottom <= firstScreen.visibleBottom + 1,
      `1024×680 must show a complete primary action for ${action.plugin}: ${JSON.stringify(firstScreen)}`,
    )
  }
  await page.screenshot({ path: join(shotsDir, '01b-catalog-dark-1024x680.png') })
  await page.setViewportSize({ width: 1440, height: 960 })

  await expandCapabilities(apiCard)
  const apiCardText = await apiCard.innerText()
  for (const expected of ['OpenAPI 契约评审', '/openapi-review', 'API 文档 MCP 预设', '默认停用', 'https://mcp.example.invalid/api-docs']) {
    assert.ok(apiCardText.includes(expected), `expanded api-contract-kit card should include "${expected}": ${apiCardText}`)
  }

  // 3. Search, category and status filters.
  const search = dialog.getByRole('searchbox', { name: '搜索插件、技能或标签' })
  await search.fill('OpenAPI')
  await page.waitForFunction(() => document.querySelectorAll('dialog#panel[open] .plg-card').length === 1)
  assert.equal((await dialog.locator('.plg-card').first().getAttribute('data-plugin')), 'api-contract-kit')
  await search.fill('no-such-plugin-xyz')
  await dialog.getByText('没有匹配的插件').waitFor({ state: 'visible' })
  await dialog.getByRole('button', { name: '清除筛选' }).click()
  await page.waitForFunction(() => document.querySelectorAll('dialog#panel[open] .plg-card').length === 6)

  await dialog.getByRole('button', { name: /^测试质量/ }).click()
  await page.waitForFunction(() => document.querySelectorAll('dialog#panel[open] .plg-card').length === 1)
  assert.equal(await dialog.locator('.plg-card').first().getAttribute('data-plugin'), 'test-craft-kit')
  await dialog.getByRole('button', { name: /^全部/ }).click()
  await page.waitForFunction(() => document.querySelectorAll('dialog#panel[open] .plg-card').length === 6)

  // 4. Narrow viewport: no horizontal overflow in the marketplace, nav or cards.
  await page.setViewportSize({ width: 390, height: 844 })
  await page.waitForTimeout(200)
  const narrow = await page.evaluate(() => {
    const dialogNode = document.querySelector('dialog#panel[open]')
    const content = dialogNode?.querySelector('.plg-content')
    const cards = Array.from(dialogNode?.querySelectorAll('.plg-card') ?? [])
    return {
      contentOverflow: content ? content.scrollWidth - content.clientWidth : -1,
      cardOverflow: cards.filter((node) => node.getBoundingClientRect().right > window.innerWidth + 1).length,
      cardLeftOverflow: cards.filter((node) => node.getBoundingClientRect().left < -1).length,
      tabsRight: dialogNode?.querySelector('.lib-tabs')?.getBoundingClientRect().right ?? -1,
      innerWidth: window.innerWidth,
    }
  })
  assert.ok(narrow.contentOverflow <= 1, `narrow content must not scroll horizontally: ${JSON.stringify(narrow)}`)
  assert.equal(narrow.cardOverflow, 0, `cards must fit 390px width: ${JSON.stringify(narrow)}`)
  assert.equal(narrow.cardLeftOverflow, 0, `cards must not start off-screen: ${JSON.stringify(narrow)}`)
  assert.ok(narrow.tabsRight <= narrow.innerWidth + 1, `tabs must fit 390px width: ${JSON.stringify(narrow)}`)
  await page.screenshot({ path: join(shotsDir, '02-catalog-dark-390.png') })
  await page.setViewportSize({ width: 1440, height: 960 })

  // 5. Install API 契约工具包 → skill enabled, MCP preset created disabled.
  const installPattern = '**/api/v1/studio/plugins/install'
  let failInstallOnce = true
  const installFailureHandler = async (route) => {
    if (failInstallOnce && route.request().method() === 'POST') {
      failInstallOnce = false
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: false,
          error: { code: 'SIMULATED_INSTALL_FAILURE', message: '模拟安装失败，请重试。' },
        }),
      })
      return
    }
    await route.continue()
  }
  expected503Responses += 1
  await page.route(installPattern, installFailureHandler)
  await apiCard.getByRole('button', { name: '安装插件 API 契约工具包' }).click()
  const installError = apiCard.locator('.plg-inline-error')
  await installError.waitFor({ state: 'visible' })
  assert.match(await installError.innerText(), /安装失败，插件仍未安装/)
  assert.match(await installError.innerText(), /插件尚未安装，可直接再次尝试/)
  assert.doesNotMatch(await installError.innerText(), /模拟安装失败/)
  assert.equal(await installError.locator('details').evaluate((node) => node.open), false)
  assert.match(await installError.locator('details code').textContent(), /模拟安装失败/)
  assert.equal(await apiCard.getAttribute('data-installed'), 'false')
  assert.equal(
    await page.evaluate(() => document.activeElement?.getAttribute('data-plugin-action')),
    'install',
    'failed install returns focus to the install button',
  )
  await apiCard.getByRole('button', { name: '重试安装插件 API 契约工具包' }).click()
  await waitAttr(cardSelector('api-contract-kit'), 'data-installed', 'true')
  await page.unroute(installPattern, installFailureHandler)
  assert.equal(await apiCard.getAttribute('data-enabled'), 'true')
  assert.match(await apiCard.innerText(), /已安装 · 已启用/)
  const installMeta = apiCard.locator('.plg-installed-meta')
  assert.equal(await installMeta.evaluate((node) => node.open), false, 'install diagnostics start collapsed')
  assert.match(await installMeta.locator(':scope > summary').innerText(), /安装于/)
  assert.doesNotMatch(await installMeta.innerText(), /安装记录/)
  await expandCapabilities(apiCard)
  assert.match(await apiCard.locator('.plg-caps').first().innerText(), /已启用/)
  assert.match(await apiCard.locator('.plg-caps').nth(1).innerText(), /预设停用/)

  let installed = await pluginData()
  assert.equal(installed.length, 1)
  assert.equal(installed[0].pluginKey, 'api-contract-kit')
  assert.equal(installed[0].enabled, true)
  let skills = await skillItems()
  const installedSkill = skills.find((item) => item.key === 'openapi-review')
  assert.ok(installedSkill, 'owned skill is created')
  assert.equal(installedSkill.enabled, true)
  let mcps = await mcpItems()
  const preset = mcps.find((item) => item.url === 'https://mcp.example.invalid/api-docs')
  assert.ok(preset, 'MCP preset is created')
  assert.equal(preset.enabled, false, 'MCP preset is born disabled')

  // Status filter now finds the installed plugin.
  await dialog.getByLabel('按安装状态筛选').selectOption('installed')
  await page.waitForFunction(() => document.querySelectorAll('dialog#panel[open] .plg-card').length === 1)
  await dialog.getByLabel('按安装状态筛选').selectOption('all')
  await page.waitForFunction(() => document.querySelectorAll('dialog#panel[open] .plg-card').length === 6)

  // Existing MCP 服务器 section still lists the preset as disabled and editable.
  await dialog.getByRole('button', { name: 'MCP 服务器', exact: true }).click()
  await dialog.getByRole('button', { name: /API 契约工具包 · API 文档 MCP 预设/ }).waitFor({ state: 'visible' })
  await dialog.locator('.lib-index .lib-entry').first().waitFor({ state: 'visible' })
  await dialog.getByRole('button', { name: '插件市场', exact: true }).click()
  await page.waitForFunction(() => document.querySelectorAll('dialog#panel[open] .plg-card').length === 6)
  await waitAttr(cardSelector('api-contract-kit'), 'data-installed', 'true')
  await expandCapabilities(apiCard)

  // 6. Disable / enable failures keep the current state and retry the same target.
  const togglePattern = '**/api/v1/studio/plugins/*'
  let failDisableOnce = true
  const disableFailureHandler = async (route) => {
    if (failDisableOnce && route.request().method() === 'PATCH') {
      failDisableOnce = false
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: false,
          error: { code: 'SIMULATED_DISABLE_FAILURE', message: '模拟停用失败，请重试。' },
        }),
      })
      return
    }
    await route.continue()
  }
  expected503Responses += 1
  await page.route(togglePattern, disableFailureHandler)
  await apiCard.getByRole('switch', { name: '停用插件 API 契约工具包' }).click()
  const toggleError = apiCard.locator('.plg-inline-error')
  await toggleError.waitFor({ state: 'visible' })
  assert.match(await toggleError.innerText(), /停用失败，当前仍已启用/)
  assert.doesNotMatch(await toggleError.innerText(), /模拟停用失败/)
  assert.equal(await toggleError.locator('details').evaluate((node) => node.open), false)
  assert.match(await toggleError.locator('details code').textContent(), /模拟停用失败/)
  assert.equal(await apiCard.getAttribute('data-enabled'), 'true')
  assert.equal(
    await page.evaluate(() => document.activeElement?.getAttribute('role')),
    'switch',
    'failed toggle returns focus to the switch',
  )
  await apiCard.getByRole('button', { name: '重试停用插件 API 契约工具包' }).click()
  await waitAttr(cardSelector('api-contract-kit'), 'data-enabled', 'false')
  await page.unroute(togglePattern, disableFailureHandler)
  assert.match(await apiCard.innerText(), /已安装 · 已停用/)
  await expandCapabilities(apiCard)
  assert.match(await apiCard.locator('.plg-caps').first().innerText(), /已停用/)
  installed = await pluginData()
  assert.equal(installed[0].enabled, false)
  assert.equal(installed[0].revision, 2)
  skills = await skillItems()
  assert.equal(skills.find((item) => item.key === 'openapi-review').enabled, false)
  mcps = await mcpItems()
  assert.equal(mcps.find((item) => item.id === preset.id).enabled, false)

  let failEnableOnce = true
  const enableFailureHandler = async (route) => {
    if (failEnableOnce && route.request().method() === 'PATCH') {
      failEnableOnce = false
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: false,
          error: { code: 'SIMULATED_ENABLE_FAILURE', message: '模拟启用失败，请重试。' },
        }),
      })
      return
    }
    await route.continue()
  }
  expected503Responses += 1
  await page.route(togglePattern, enableFailureHandler)
  await apiCard.getByRole('switch', { name: '启用插件 API 契约工具包' }).click()
  await toggleError.waitFor({ state: 'visible' })
  assert.match(await toggleError.innerText(), /启用失败，当前仍已停用/)
  assert.doesNotMatch(await toggleError.innerText(), /模拟启用失败/)
  assert.equal(await toggleError.locator('details').evaluate((node) => node.open), false)
  assert.match(await toggleError.locator('details code').textContent(), /模拟启用失败/)
  assert.equal(await apiCard.getAttribute('data-enabled'), 'false')
  await apiCard.getByRole('button', { name: '重试启用插件 API 契约工具包' }).click()
  await waitAttr(cardSelector('api-contract-kit'), 'data-enabled', 'true')
  await page.unroute(togglePattern, enableFailureHandler)
  await expandCapabilities(apiCard)
  assert.match(await apiCard.locator('.plg-caps').first().innerText(), /已启用/)
  installed = await pluginData()
  assert.equal(installed[0].enabled, true)
  assert.equal(installed[0].revision, 3)
  skills = await skillItems()
  assert.equal(skills.find((item) => item.key === 'openapi-review').enabled, true)
  mcps = await mcpItems()
  assert.equal(mcps.find((item) => item.id === preset.id).enabled, false, 're-enabling must not enable the MCP preset')
  await page.screenshot({ path: join(shotsDir, '03-installed-enabled-dark-1440.png') })

  // 7. Inline confirmation preserves geometry, handles Escape and cancel focus, and retries failure in place.
  await collapseCapabilities(apiCard)
  const uninstallButton = apiCard.getByRole('button', { name: '卸载插件 API 契约工具包', exact: true })
  await uninstallButton.scrollIntoViewIfNeeded()
  const uninstallBoxBefore = await uninstallButton.boundingBox()
  await uninstallButton.click()
  const confirmGroup = apiCard.getByRole('group', { name: '确认卸载 API 契约工具包' })
  await confirmGroup.waitFor({ state: 'visible' })
  const uninstallBoxAfter = await uninstallButton.boundingBox()
  assert.ok(uninstallBoxBefore && uninstallBoxAfter, 'uninstall button must remain measurable')
  for (const key of ['x', 'y', 'width', 'height']) {
    assert.ok(
      Math.abs(uninstallBoxBefore[key] - uninstallBoxAfter[key]) <= 1,
      `opening confirmation must not move the uninstall button (${key}): ${JSON.stringify({ uninstallBoxBefore, uninstallBoxAfter })}`,
    )
  }
  assert.equal(
    await page.evaluate(() => document.activeElement?.getAttribute('data-plugin-action')),
    'cancel-uninstall',
    'opening confirmation focuses Cancel first',
  )
  const confirmText = await confirmGroup.innerText()
  assert.match(confirmText, /未修改的随包技能与停用的 MCP 预设会一并删除/)
  assert.match(confirmText, /自建或已修改的资源会保留/)
  await page.screenshot({ path: join(shotsDir, '04-uninstall-confirm-dark-1440.png') })
  await page.keyboard.press('Escape')
  await confirmGroup.waitFor({ state: 'hidden' })
  await dialog.waitFor({ state: 'visible' })
  await page.waitForFunction(
    () => document.activeElement?.getAttribute('aria-label') === '卸载插件 API 契约工具包',
  )

  await uninstallButton.click()
  await confirmGroup.waitFor({ state: 'visible' })
  await confirmGroup.getByRole('button', { name: '取消' }).click()
  await confirmGroup.waitFor({ state: 'hidden' })
  assert.equal(await apiCard.getAttribute('data-installed'), 'true')
  await page.waitForFunction(
    () => document.activeElement?.getAttribute('aria-label') === '卸载插件 API 契约工具包',
  )

  await uninstallButton.click()
  await confirmGroup.waitFor({ state: 'visible' })
  const uninstallPattern = '**/api/v1/studio/plugins/*'
  let failUninstallOnce = true
  const uninstallFailureHandler = async (route) => {
    if (failUninstallOnce && route.request().method() === 'DELETE') {
      failUninstallOnce = false
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: false,
          error: { code: 'SIMULATED_UNINSTALL_FAILURE', message: '模拟卸载失败，资源未变更。' },
        }),
      })
      return
    }
    await route.continue()
  }
  expected503Responses += 1
  await page.route(uninstallPattern, uninstallFailureHandler)
  await apiCard.getByRole('button', { name: '确认卸载插件 API 契约工具包' }).click()
  const confirmError = confirmGroup.locator('.plg-confirm-error')
  await confirmError.waitFor({ state: 'visible' })
  assert.match(await confirmError.innerText(), /卸载失败，插件与资源仍保留/)
  assert.match(await confirmError.innerText(), /确认区已保留，可直接重试卸载/)
  assert.doesNotMatch(await confirmError.innerText(), /模拟卸载失败/)
  assert.equal(await confirmError.locator('details').evaluate((node) => node.open), false)
  assert.match(await confirmError.locator('details code').textContent(), /模拟卸载失败/)
  assert.equal(await apiCard.getAttribute('data-installed'), 'true')
  assert.equal(
    await page.evaluate(() => document.activeElement?.getAttribute('data-plugin-action')),
    'confirm-uninstall',
    'failed uninstall returns focus to the retry button in the retained confirmation',
  )
  await page.screenshot({ path: join(shotsDir, '04b-uninstall-retry-dark-1440.png') })
  await apiCard.getByRole('button', { name: '重试卸载插件 API 契约工具包' }).click()
  await waitAttr(cardSelector('api-contract-kit'), 'data-installed', 'false')
  await page.unroute(uninstallPattern, uninstallFailureHandler)
  assert.match(await apiCard.innerText(), /未安装/)
  await apiCard.getByRole('button', { name: '安装插件 API 契约工具包' }).waitFor({ state: 'visible' })

  installed = await pluginData()
  assert.deepEqual(installed, [])
  skills = await skillItems()
  assert.equal(skills.some((item) => item.key === 'openapi-review'), false, 'owned skill removed on uninstall')
  mcps = await mcpItems()
  assert.equal(mcps.some((item) => item.id === preset.id), false, 'unmodified MCP preset removed on uninstall')

  // 8. Install a skills-only plugin (代码审查专家包) and verify its two owned skills become available.
  const reviewCard = card(page, 'code-review-suite')
  await reviewCard.getByRole('button', { name: '安装插件 代码审查专家包' }).click()
  await waitAttr(cardSelector('code-review-suite'), 'data-installed', 'true')
  assert.match(await reviewCard.innerText(), /已安装 · 已启用/)
  const reviewSkills = (await skillItems()).filter((item) => ['diff-review', 'security-audit'].includes(item.key))
  assert.equal(reviewSkills.length, 2)
  assert.ok(reviewSkills.every((item) => item.enabled === true && item.origin === 'import'))
  await dialog.locator('.plg-stat').first().innerText().then((text) => {
    assert.match(text.replace(/\s+/g, ' '), /已安装 1 \/ 6/)
  })
  await page.screenshot({ path: join(shotsDir, '05-review-installed-dark-1440.png') })

  // Keyboard accessibility: tabbing reaches the uninstall control with a visible focus ring.
  const removeButton = reviewCard.getByRole('button', { name: '卸载插件 代码审查专家包' })
  await page.locator('dialog#panel[open] .plg-search input').focus()
  let reachedByKeyboard = false
  for (let step = 0; step < 60; step += 1) {
    await page.keyboard.press('Tab')
    reachedByKeyboard = await page.evaluate(
      () => document.activeElement?.getAttribute('aria-label') === '卸载插件 代码审查专家包',
    )
    if (reachedByKeyboard) break
  }
  assert.ok(reachedByKeyboard, 'keyboard tabbing must reach the uninstall button')
  const focusProbe = await removeButton.evaluate((node) => {
    const style = getComputedStyle(node)
    return {
      focusVisible: node.matches(':focus-visible'),
      outlineStyle: style.outlineStyle,
      outlineWidth: style.outlineWidth,
    }
  })
  assert.ok(
    focusProbe.focusVisible && focusProbe.outlineStyle !== 'none',
    `button needs a visible keyboard focus ring: ${JSON.stringify(focusProbe)}`,
  )

  // Uninstall the review plugin too and verify nothing remains installed.
  await removeButton.click()
  const reviewConfirm = reviewCard.getByRole('group', { name: '确认卸载 代码审查专家包' })
  await reviewConfirm.getByRole('button', { name: '确认卸载插件 代码审查专家包' }).click()
  await waitAttr(cardSelector('code-review-suite'), 'data-installed', 'false')
  assert.deepEqual(await pluginData(), [])
  const finalSkills = await skillItems()
  assert.equal(finalSkills.some((item) => ['diff-review', 'security-audit'].includes(item.key)), false)

  // 9. Existing Skills tab still works after using the marketplace.
  await dialog.getByRole('button', { name: 'Skills', exact: true }).click()
  await dialog.locator('.lib-index .lib-entry').first().waitFor({ state: 'visible' })
  assert.ok((await dialog.locator('.lib-index .lib-entry').count()) >= 4, 'builtin skills remain listed')

  // 10. Reduced motion disables the card entrance animation.
  await dialog.getByRole('button', { name: '插件市场', exact: true }).click()
  await page.waitForFunction(() => document.querySelectorAll('dialog#panel[open] .plg-card').length === 6)
  const reducedMotion = await page.evaluate(() => {
    document.documentElement.setAttribute('data-reduce-motion', '')
    const node = document.querySelector('dialog#panel[open] .plg-card')
    const style = node ? getComputedStyle(node) : null
    const result = { animationName: style?.animationName ?? '', animationDuration: style?.animationDuration ?? '' }
    document.documentElement.removeAttribute('data-reduce-motion')
    return result
  })
  assert.equal(reducedMotion.animationName, 'none', `reduced motion must disable card animation: ${JSON.stringify(reducedMotion)}`)

  // 11. Light theme renders the marketplace with the shared light tokens.
  const lightContext = await browser.newContext({ viewport: { width: 1440, height: 960 } })
  await lightContext.addInitScript(() => {
    try {
      window.localStorage.setItem('relay.theme', 'light')
    } catch {
      // storage unavailable in this context
    }
  })
  const lightPage = await lightContext.newPage()
  lightPage.setDefaultTimeout(20_000)
  lightPage.on('pageerror', (error) => pageErrors.push(`light: ${String(error)}`))
  lightPage.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(`light: ${message.text()}`)
  })
  await lightPage.goto(`${server.baseUrl}/#/`, { waitUntil: 'domcontentloaded' })
  await lightPage.locator('#bar').waitFor({ state: 'visible' })
  await lightPage.locator('#hNav').getByRole('button', { name: /技能库/ }).first().click()
  const lightDialog = lightPage.locator('dialog#panel[open]')
  await lightDialog.waitFor({ state: 'visible' })
  await lightDialog.getByRole('button', { name: '插件市场', exact: true }).click()
  await lightPage.waitForFunction(() => document.querySelectorAll('dialog#panel[open] .plg-card').length === 6)
  const lightProbe = await lightPage.evaluate(() => {
    const card = document.querySelector('dialog#panel[open] .plg-card')
    const content = document.querySelector('dialog#panel[open] .plg-content')
    const style = card ? getComputedStyle(card) : null
    return {
      theme: document.documentElement.dataset.theme,
      cardBackground: style?.backgroundColor ?? '',
      cardColor: style?.color ?? '',
      contentBackground: content ? getComputedStyle(content).backgroundColor : '',
    }
  })
  assert.equal(lightProbe.theme, 'light')
  assert.notEqual(lightProbe.cardBackground, 'rgba(0, 0, 0, 0)', 'light card has a visible background')
  await lightPage.screenshot({ path: join(shotsDir, '06-catalog-light-1440.png') })
  await lightContext.close()

  assert.deepEqual(pageErrors, [], `page errors: ${pageErrors.join('\n')}`)
  assert.deepEqual(consoleErrors, [], `console errors: ${consoleErrors.join('\n')}`)
  console.log('STUDIO PLUGINS E2E PASS', JSON.stringify({ shotsDir }))
} catch (error) {
  console.error('STUDIO PLUGINS E2E FAIL', error)
  try {
    if (page) {
      console.error('url:', page.url())
      console.error('body text:', (await page.locator('body').innerText()).slice(-4000))
      await page.screenshot({ path: join(shotsDir, 'failure.png') }).catch(() => {})
    }
  } catch {
    // best-effort diagnostics only
  }
  process.exitCode = 1
} finally {
  await browser?.close().catch(() => {})
  await stopRelay(server.child)
}
