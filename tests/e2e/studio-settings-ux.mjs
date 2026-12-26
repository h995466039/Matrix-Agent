// Deterministic browser E2E for Settings page UX polish:
// keyboard search, updated shortcuts, layout controls, dirty-edit discard guard,
// catalog search clear, appearance preview and 390px settings layout.
//
// Run after `npm run build`:
//   node tests/e2e/studio-settings-ux.mjs
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import {
  launchBrowser,
  makeRoot,
  startRelay,
  stopRelay,
} from '../ui/lib/harness.mjs'

const root = makeRoot('relay-settings-ux-')
let server = null
let browser = null
let context = null
const errors = []

async function main() {
  server = await startRelay({ root })
  browser = await launchBrowser(false)
  context = await browser.newContext({
    baseURL: server.baseUrl,
    viewport: { width: 1360, height: 900 },
    colorScheme: 'dark',
  })
  const page = await context.newPage()
  page.setDefaultTimeout(25_000)
  page.on('pageerror', (error) => errors.push(`pageerror: ${error}`))
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(`console: ${message.text()}`)
  })

  // 1. Appearance: live typography preview, instant font scale and theme switch.
  await page.goto('/#/settings?section=look', { waitUntil: 'domcontentloaded' })
  await page.locator('#panel.preferences').waitFor()
  await page.locator('.pp-typography-preview').waitFor()
  await page.getByRole('group', { name: '对话字号' }).getByRole('button', { name: '大' }).click()
  await page.waitForFunction(() => document.documentElement.dataset.font === 'large')
  await page.getByRole('group', { name: '主题' }).getByRole('button', { name: /白色/ }).click()
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'light')
  await page.getByRole('group', { name: '主题' }).getByRole('button', { name: /深色/ }).click()
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark')
  await page.getByRole('group', { name: '对话字号' }).getByRole('button', { name: '标准' }).click()

  // 2. Settings search: "/" focuses, counter/status, Enter selects first result,
  // query clears, and Keys page reflects the latest conversation shortcuts.
  await page.locator('.prefs-main h3').first().click()
  await page.keyboard.press('/')
  await page.waitForFunction(() => document.activeElement === document.querySelector('.pref-search input'))
  const navSearch = page.getByLabel('搜索设置')
  await navSearch.fill('快捷键')
  await page.locator('.pref-search-count').waitFor()
  await navSearch.press('Enter')
  await page.locator('#prefContent[data-page="keys"]').waitFor()
  assert.equal(await navSearch.inputValue(), '')
  const keysText = await page.locator('#prefContent').innerText()
  assert.match(keysText, /搜索会话|会话内搜索/)
  assert.match(keysText, /上一条.*下一条|消息导航/)
  assert.match(keysText, /插话/)

  // 3. Layout: dedicated width sliders and honest labels/reset.
  await page.locator('.prefs-nav button[aria-label="窗口与侧栏"]').click()
  await page.locator('#prefContent[data-page="layout"]').waitFor()
  assert.ok((await page.locator('input[type="range"]').count()) >= 2)
  assert.match(await page.locator('#prefContent').innerText(), /当前工作台页签|自动记忆/)
  const navRange = page.locator('input[type="range"]').first()
  await navRange.focus()
  for (let index = 0; index < 6; index += 1) await page.keyboard.press('ArrowRight')
  const widthText = await page
    .locator('#prefContent .pref-row')
    .filter({ hasText: '侧栏宽度' })
    .innerText()
  assert.match(widthText, /左侧 \d+px/, `expected explicit left width after slider: ${widthText}`)
  await page.getByRole('button', { name: '恢复默认布局' }).click()
  assert.match(
    await page.locator('#prefContent .pref-row').filter({ hasText: '侧栏宽度' }).innerText(),
    /左侧 自动/,
  )

  // 4. Catalog search clear button and dirty-edit discard guard.
  await page.locator('.prefs-nav button[aria-label="供应商"]').click()
  await page.locator('#prefContent[data-page="providers"]').waitFor()
  const providerSearch = page.getByLabel('搜索供应商')
  await providerSearch.fill('zzz-no-provider')
  const clearButton = page.locator('.pp-search-clear')
  await clearButton.waitFor()
  await clearButton.click()
  assert.equal(await providerSearch.inputValue(), '')

  await page.getByRole('button', { name: '添加供应商' }).first().click()
  const providerName = page.locator('#prefContent').getByLabel('名称')
  await providerName.waitFor()
  await providerName.fill('未保存的测试供应商')
  await page.locator('.pp-unsaved-pill').waitFor()
  await page.locator('.prefs-nav button[aria-label="外观"]').click()
  const discardDialog = page.getByRole('dialog', { name: /放弃未保存的更改/ })
  await discardDialog.waitFor()
  assert.match(await discardDialog.innerText(), /放弃未保存的更改|供应商编辑|未保存/)
  await discardDialog.getByRole('button', { name: '继续编辑' }).click()
  await discardDialog.waitFor({ state: 'hidden' })
  assert.equal(await providerName.inputValue(), '未保存的测试供应商')
  await page.locator('.prefs-nav button[aria-label="外观"]').click()
  await discardDialog.waitFor()
  await discardDialog.getByRole('button', { name: '放弃更改' }).click()
  await page.locator('#prefContent[data-page="look"]').waitFor()

  // 5. Closing settings with dirty edits asks first; continue editing keeps
  // the form, then discard closes the settings dialog.
  await page.locator('.prefs-nav button[aria-label="供应商"]').click()
  await page.locator('#prefContent[data-page="providers"]').waitFor()
  await page.getByRole('button', { name: '添加供应商' }).first().click()
  const dirtyName = page.locator('#prefContent').getByLabel('名称')
  await dirtyName.fill('关闭前未保存')
  await page.keyboard.press('Escape')
  await discardDialog.waitFor()
  await discardDialog.getByRole('button', { name: '继续编辑' }).click()
  await discardDialog.waitFor({ state: 'hidden' })
  assert.equal(await dirtyName.inputValue(), '关闭前未保存')
  await page.keyboard.press('Escape')
  await discardDialog.waitFor()
  await discardDialog.getByRole('button', { name: '放弃更改' }).click()
  await page.locator('#panel.preferences').waitFor({ state: 'hidden' })

  // 6. 390px settings layout: no horizontal overflow, compact nav opens/closes.
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/#/settings?section=look', { waitUntil: 'domcontentloaded' })
  await page.locator('#panel.preferences').waitFor()
  await page.waitForTimeout(300)
  const narrow = await page.evaluate(() => ({
    sw: document.documentElement.scrollWidth,
    iw: window.innerWidth,
  }))
  assert.ok(narrow.sw <= narrow.iw + 1, `390px settings overflow: ${JSON.stringify(narrow)}`)
  await page.locator('.prefs-nav button[title="展开设置导航"]').click()
  await page.locator('.prefs-nav button[aria-label="快捷键"]').click()
  await page.locator('#prefContent[data-page="keys"]').waitFor()
  const narrowAfter = await page.evaluate(() => ({
    sw: document.documentElement.scrollWidth,
    iw: window.innerWidth,
  }))
  assert.ok(narrowAfter.sw <= narrowAfter.iw + 1, `390px settings keys overflow: ${JSON.stringify(narrowAfter)}`)

  assert.deepEqual(errors, [])
  console.log(
    'STUDIO_SETTINGS_UX_PASS',
    JSON.stringify({ search: true, dirtyGuard: true, layout: true, narrow390: true }),
  )
}

try {
  await main()
} catch (error) {
  console.error('[studio-settings-ux-e2e] failed:', error)
  if (errors.length) console.error('[studio-settings-ux-e2e] page errors:', JSON.stringify(errors))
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
