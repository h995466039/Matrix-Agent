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

try {
  browser = await launchBrowser(false)
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 } })
  page = await context.newPage()
  page.setDefaultTimeout(20_000)
  page.on('pageerror', (error) => pageErrors.push(String(error)))
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text())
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
  await dialog.getByRole('heading', { name: '插件市场' }).waitFor({ state: 'visible' })
  await page.waitForFunction(() => document.querySelectorAll('dialog#panel[open] .plg-card').length === 6)
  const keys = await dialog.locator('.plg-card').evaluateAll((nodes) => nodes.map((node) => node.dataset.plugin))
  assert.deepEqual(keys, EXPECTED_PLUGINS, 'catalog renders six deterministic plugins in order')

  const noticeText = await dialog.locator('.plg-notice').innerText()
  assert.match(noticeText, /本地声明式市场/)
  assert.match(noticeText, /不接受自定义代码/)
  assert.match(noticeText, /MCP 预设始终以停用状态安装/)
  assert.equal(await dialog.locator('.plg-stat').first().innerText().then((text) => text.replace(/\s+/g, ' ')), '已安装 0 / 6')

  const apiCard = card(page, 'api-contract-kit')
  const apiCardText = await apiCard.innerText()
  for (const expected of ['API 契约工具包', 'OpenAPI 契约评审', '/openapi-review', 'API 文档 MCP 预设', '默认停用', 'https://mcp.example.invalid/api-docs', '写入技能库', '添加停用的 MCP 预设']) {
    assert.ok(apiCardText.includes(expected), `api-contract-kit card should include "${expected}": ${apiCardText}`)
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
  await apiCard.getByRole('button', { name: '安装插件 API 契约工具包' }).click()
  await waitAttr(cardSelector('api-contract-kit'), 'data-installed', 'true')
  assert.equal(await apiCard.getAttribute('data-enabled'), 'true')
  assert.match(await apiCard.innerText(), /已安装 · 已启用/)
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

  // 6. Disable / enable toggling from the UI.
  await apiCard.getByRole('switch', { name: '停用插件 API 契约工具包' }).click()
  await waitAttr(cardSelector('api-contract-kit'), 'data-enabled', 'false')
  assert.match(await apiCard.innerText(), /已安装 · 已停用/)
  assert.match(await apiCard.locator('.plg-caps').first().innerText(), /已停用/)
  installed = await pluginData()
  assert.equal(installed[0].enabled, false)
  assert.equal(installed[0].revision, 2)
  skills = await skillItems()
  assert.equal(skills.find((item) => item.key === 'openapi-review').enabled, false)
  mcps = await mcpItems()
  assert.equal(mcps.find((item) => item.id === preset.id).enabled, false)

  await apiCard.getByRole('switch', { name: '启用插件 API 契约工具包' }).click()
  await waitAttr(cardSelector('api-contract-kit'), 'data-enabled', 'true')
  assert.match(await apiCard.locator('.plg-caps').first().innerText(), /已启用/)
  installed = await pluginData()
  assert.equal(installed[0].enabled, true)
  assert.equal(installed[0].revision, 3)
  skills = await skillItems()
  assert.equal(skills.find((item) => item.key === 'openapi-review').enabled, true)
  mcps = await mcpItems()
  assert.equal(mcps.find((item) => item.id === preset.id).enabled, false, 're-enabling must not enable the MCP preset')
  await page.screenshot({ path: join(shotsDir, '03-installed-enabled-dark-1440.png') })

  // 7. Uninstall with inline confirmation (cancel first, then confirm).
  await apiCard.getByRole('button', { name: '卸载插件 API 契约工具包' }).click()
  const confirmGroup = apiCard.getByRole('group', { name: '确认卸载 API 契约工具包' })
  await confirmGroup.waitFor({ state: 'visible' })
  const confirmText = await confirmGroup.innerText()
  assert.match(confirmText, /未修改的随包技能与停用的 MCP 预设会一并删除/)
  assert.match(confirmText, /自建或已修改的资源会保留/)
  await confirmGroup.getByRole('button', { name: '取消' }).click()
  await confirmGroup.waitFor({ state: 'hidden' })
  assert.equal(await apiCard.getAttribute('data-installed'), 'true')
  await page.screenshot({ path: join(shotsDir, '04-uninstall-confirm-dark-1440.png') })

  await apiCard.getByRole('button', { name: '卸载插件 API 契约工具包' }).click()
  await confirmGroup.waitFor({ state: 'visible' })
  await apiCard.getByRole('button', { name: '确认卸载插件 API 契约工具包' }).click()
  await waitAttr(cardSelector('api-contract-kit'), 'data-installed', 'false')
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
