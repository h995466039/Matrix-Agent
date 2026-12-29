// Deterministic browser E2E for Settings page UX polish:
// keyboard search, updated shortcuts, layout controls, dirty-edit discard guard,
// catalog search clear, appearance preview and 390px settings layout.
//
// Run after `npm run build`:
//   node tests/e2e/studio-settings-ux.mjs
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import {
  apiFactory,
  launchBrowser,
  makeRoot,
  ok,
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
  const api = apiFactory(server)
  const probeProvider = ok(
    await api('POST', '/studio/providers', {
      name: 'UX Probe Provider',
      protocol: 'openai-compatible',
      endpoint: 'http://127.0.0.1:1/v1',
    }),
    'create probe provider',
  ).item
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
    if (message.type() === 'error' && !/Failed to load resource/i.test(message.text())) {
      errors.push(`console: ${message.text()}`)
    }
  })

  // 1. Appearance: live typography preview, instant font scale and theme switch.
  await page.goto('/#/settings?section=look', { waitUntil: 'domcontentloaded' })
  await page.locator('#panel.preferences').waitFor()
  await page.locator('.pp-typography-preview').waitFor()
  await page.getByRole('group', { name: '对话字号' }).getByRole('button', { name: '大' }).click()
  await page.waitForFunction(() => document.documentElement.dataset.font === 'large')
  await page.getByRole('group', { name: '主题' }).getByRole('button', { name: /浅色/ }).click()
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'light')
  await page.getByRole('group', { name: '主题' }).getByRole('button', { name: /深色/ }).click()
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark')
  await page.getByRole('group', { name: '对话字号' }).getByRole('button', { name: '标准' }).click()

  // 2. Settings search owns Ctrl/Cmd+Shift+F globally and "/" only inside the
  // navigation. Escape clears first, then restores a rail-expanded search.
  await page.locator('.prefs-main h3').first().click()
  await page.keyboard.press('/')
  assert.equal(
    await page.locator('.pref-search input').evaluate((field) => field === document.activeElement),
    false,
    'slash in the settings pane must not hijack navigation search',
  )
  await page.locator('.prefs-nav button[aria-label="外观"]').focus()
  await page.keyboard.press('/')
  await page.waitForFunction(() => document.activeElement === document.querySelector('.pref-search input'))
  const navSearch = page.locator('.prefs-nav input[aria-label="搜索设置"]')
  await navSearch.fill('发送')
  assert.match(await page.locator('.pref-search-count').innerText(), /1 项匹配/)
  await navSearch.press('Escape')
  assert.equal(await navSearch.inputValue(), '')
  await page.locator('.prefs-nav button[aria-label="收起设置导航"]').click()
  await page.locator('.pref-rail-search').waitFor({ state: 'visible' })
  await page.keyboard.press('Control+Shift+F')
  await page.waitForFunction(() => document.activeElement === document.querySelector('.pref-search input'))
  await navSearch.fill('发送')
  await navSearch.press('Escape')
  assert.equal(await navSearch.inputValue(), '')
  await navSearch.press('Escape')
  await page.locator('.pref-rail-search').waitFor({ state: 'visible' })
  assert.equal(await page.locator('.prefs-shell').getAttribute('class'), 'prefs-shell short-nav')

  await page.keyboard.press('Control+Shift+F')
  await page.waitForFunction(() => document.activeElement === document.querySelector('.pref-search input'))
  await navSearch.fill('发送')
  await navSearch.press('Enter')
  await page.locator('#prefContent[data-page="keys"]').waitFor()
  assert.equal(await navSearch.inputValue(), '')
  const keysText = await page.locator('#prefContent').innerText()
  assert.match(keysText, /发送消息/)
  assert.match(keysText, /回复生成中会加入队列/)
  assert.doesNotMatch(keysText, /搜索会话|上一条.*下一条|插话/)
  const keyFilter = page.getByLabel('筛选快捷键')
  assert.equal(await keyFilter.inputValue(), '发送')
  const targetShortcut = page.locator('.settings-shortcut-row.is-search-target')
  await targetShortcut.waitFor({ state: 'visible' })
  assert.match(await targetShortcut.innerText(), /发送消息/)
  assert.ok(
    await targetShortcut.evaluate((row) => row === document.activeElement),
    'the searched shortcut row should receive focus',
  )
  await page.locator('.prefs-nav button[title="展开设置导航"]').click()
  await page.locator('.prefs-nav button[aria-label="外观"]').click()
  await page.locator('#prefContent[data-page="look"]').waitFor()
  await page.locator('.prefs-nav button[aria-label="快捷键"]').click()
  await page.locator('#prefContent[data-page="keys"]').waitFor()
  assert.equal(await keyFilter.inputValue(), '发送')
  await page.waitForFunction(
    () =>
      document.activeElement?.classList.contains('is-search-target') &&
      document.activeElement?.textContent?.includes('发送消息'),
  )
  await page.keyboard.press('Control+f')
  assert.ok(await keyFilter.evaluate((field) => field === document.activeElement))
  await keyFilter.fill('/')
  assert.equal(await page.locator('.settings-shortcut-row > span:first-child').first().innerText(), '使用命令')
  await keyFilter.press('Escape')
  assert.equal(await keyFilter.inputValue(), '')

  // Scroll to the submit button, then verify validation brings the reason into view.
  await page.locator('.prefs-nav button[aria-label="Bots"]').click()
  await page.locator('#prefContent').getByRole('button', { name: '新建 Bot' }).first().click()
  const botName = page.locator('.pp-editor input').first()
  await botName.fill(' ')
  await page.locator('.pp-editor [type="submit"]').click()
  assert.ok(await botName.evaluate((field) => {
    const error = document.getElementById(field.getAttribute('aria-describedby'))?.getBoundingClientRect()
    return field === document.activeElement && error && error.top > 0 && error.bottom <= innerHeight
  }))
  await botName.fill('中文草稿')
  await botName.evaluate((field) => field.setSelectionRange(1, 3))
  await page.locator('.prefs-nav button[aria-label="外观"]').click()
  const leaveBot = page.locator('.settings-discard-dialog')
  await leaveBot.waitFor()
  assert.ok(await leaveBot.getByRole('button', { name: '继续编辑' }).evaluate((button) => button === document.activeElement))
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => {
    const field = document.querySelector('.pp-editor input')
    return field === document.activeElement && field.selectionStart === 1 && field.selectionEnd === 3
  })
  await page.locator('.pp-editor .cat-footer').getByRole('button', { name: '取消' }).click()
  await leaveBot.getByRole('button', { name: '放弃更改' }).click()

  // 3. Layout: dedicated width sliders and honest labels/reset.
  await page.locator('.prefs-nav button[aria-label="窗口与侧栏"]').click()
  await page.locator('#prefContent[data-page="layout"]').waitFor()
  assert.ok((await page.locator('input[type="range"]').count()) >= 2)
  assert.match(await page.locator('#prefContent').innerText(), /当前工作台页签|自动记忆/)
  const initialNavRange = page.locator('input[type="range"]').first()
  await initialNavRange.focus()
  for (let index = 0; index < 6; index += 1) await page.keyboard.press('ArrowRight')
  const widthText = await page
    .locator('#prefContent .pref-row')
    .filter({ hasText: '侧栏宽度' })
    .innerText()
  assert.match(
    widthText,
    /左侧导航\s+期望 \d+px，当前 \d+px/,
    `expected explicit left width after slider: ${widthText}`,
  )
  await page.getByRole('button', { name: '恢复默认布局' }).click()
  assert.match(
    await page.locator('#prefContent .pref-row').filter({ hasText: '侧栏宽度' }).innerText(),
    /左侧导航\s+自动，当前 \d+px/,
  )
  await page.waitForFunction(() =>
    document.activeElement?.matches('[role="switch"][aria-label="展开左侧栏"]'),
  )

  const navRange = page.getByRole('slider', { name: '左侧导航宽度', exact: true })
  const benchRange = page.getByRole('slider', { name: '右侧工作台宽度', exact: true })
  await navRange.focus()
  for (let index = 0; index < 3; index += 1) await page.keyboard.press('ArrowRight')
  await page.getByRole('button', { name: '左侧导航宽度设为自动' }).click()
  await page.waitForFunction(() =>
    document.activeElement?.matches('input[aria-label="左侧导航宽度"]'),
  )
  await benchRange.focus()
  for (let index = 0; index < 3; index += 1) await page.keyboard.press('ArrowRight')
  await page.getByRole('button', { name: '右侧工作台宽度设为自动' }).click()
  await page.waitForFunction(() =>
    document.activeElement?.matches('input[aria-label="右侧工作台宽度"]'),
  )

  // 3b. Model/provider catalog loading: stale errors disappear while a retry
  // is in flight, failed loads recover, and a genuinely empty catalog stays
  // distinct from an error.
  let catalogMode = 'fail'
  let releaseFirstLoad
  let releaseRetryLoad
  const firstLoadGate = new Promise((resolve) => {
    releaseFirstLoad = resolve
  })
  const retryLoadGate = new Promise((resolve) => {
    releaseRetryLoad = resolve
  })
  const catalogRoute = async (route) => {
    const request = route.request()
    const pathname = new URL(request.url()).pathname
    const target =
      request.method() === 'GET' &&
      (pathname === '/api/v1/studio/models' || pathname === '/api/v1/studio/providers')
    if (!target) {
      await route.continue()
      return
    }
    if (catalogMode === 'fail') {
      await firstLoadGate
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: false,
          error: { code: 'E2E_CATALOG_UNAVAILABLE', message: 'catalog temporarily unavailable' },
        }),
      })
      return
    }
    if (catalogMode === 'recover-slow') {
      await retryLoadGate
      await route.continue()
      return
    }
    if (catalogMode === 'empty') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, data: { items: [] } }),
      })
      return
    }
    await route.continue()
  }
  await page.route('**/api/v1/studio/models**', catalogRoute)
  await page.route('**/api/v1/studio/providers**', catalogRoute)
  await page.goto('/#/settings?section=models', { waitUntil: 'domcontentloaded' })
  await page.locator('.pp-page[data-page="models"]').waitFor({ state: 'visible' })
  const modelList = page.locator('.pp-list[aria-label="模型目录"]')
  await modelList.getByText('加载模型目录…', { exact: true }).waitFor({ state: 'visible' })
  releaseFirstLoad()
  await page.locator('.pp-list-error').waitFor({ state: 'visible' })
  assert.match(await page.locator('.pp-list-error').innerText(), /模型目录读取失败/)
  assert.match(await page.locator('.pp-list-error').innerText(), /catalog temporarily unavailable/)

  catalogMode = 'recover-slow'
  await page.locator('.pp-list-error').getByRole('button', { name: '重试' }).click()
  await modelList.getByText('加载模型目录…', { exact: true }).waitFor({ state: 'visible' })
  await page.locator('.pp-list-error').waitFor({ state: 'hidden' })
  releaseRetryLoad()
  await page.locator('.pp-list .pp-entry').first().waitFor({ state: 'visible' })
  assert.equal(await page.locator('.pp-list-error').count(), 0)
  assert.equal(await page.locator('.cat-notice.warn[role="alert"]').count(), 0)

  catalogMode = 'empty'
  await page.locator('.prefs-nav button[aria-label="外观"]').click()
  await page.locator('#prefContent[data-page="look"]').waitFor()
  await page.locator('.prefs-nav button[aria-label="模型"]').click()
  await page.locator('#prefContent[data-page="models"]').waitFor()
  await page.locator('.pp-empty').filter({ hasText: '暂无模型' }).waitFor({ state: 'visible' })
  assert.match(await page.locator('#prefContent').innerText(), /尚未启用 HTTP 供应商/)
  catalogMode = 'real'
  await page.locator('.prefs-nav button[aria-label="外观"]').click()
  await page.locator('.prefs-nav button[aria-label="模型"]').click()
  await page.locator('.pp-list .pp-entry').first().waitFor({ state: 'visible' })
  await page.unroute('**/api/v1/studio/models**', catalogRoute)
  await page.unroute('**/api/v1/studio/providers**', catalogRoute)

  // 3c. Probe results focus the first selectable candidate and keep the import
  // count/actions visible at the minimum desktop height.
  await page.route(`**/api/v1/studio/providers/${probeProvider.id}/probe`, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        data: {
          probeId: 'probe-settings-ux',
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          state: 'ok',
          items: [
            { code: 'ux-model-one', name: 'UX Model One', imported: false },
            { code: 'ux-model-two', name: 'UX Model Two', imported: false },
          ],
        },
      }),
    })
  })
  await page.setViewportSize({ width: 1024, height: 680 })
  await page.goto('/#/settings?section=providers', { waitUntil: 'domcontentloaded' })
  await page.locator('.pp-page[data-page="providers"]').waitFor({ state: 'visible' })
  const probeRow = page
    .locator('.pp-list .pp-entry')
    .filter({ hasText: 'UX Probe Provider' })
    .first()
  await probeRow.locator('.pp-pick').click()
  await page.locator('#prefContent').getByRole('button', { name: '探测模型', exact: true }).click()
  const probePanel = page.locator('.page-probe')
  await probePanel.waitFor({ state: 'visible' })
  assert.match(await probePanel.innerText(), /已找到 2 个模型，2 个可导入/)
  await page.waitForFunction(() =>
    document.activeElement?.matches('.page-probe-item input:not(:disabled)'),
  )
  assert.equal(
    await probePanel.locator('.page-probe-item input').first().isChecked(),
    true,
  )
  const probeActions = await probePanel.locator('.page-probe-actions').boundingBox()
  assert.ok(
    probeActions &&
      probeActions.y >= 0 &&
      probeActions.y + probeActions.height <= 680,
    `probe import actions should stay visible at 680px: ${JSON.stringify(probeActions)}`,
  )
  await page.unroute(`**/api/v1/studio/providers/${probeProvider.id}/probe`)

  const longProviderReason = `UPSTREAM_${'x'.repeat(220)}`
  const longProviderHint = `请检查受控后端代理、环境变量与供应商凭据引用后重试。${'这是用于验证长文本完整换行的说明。'.repeat(8)}`
  const testRoute = `**/api/v1/studio/providers/${probeProvider.id}/test`
  await page.route(testRoute, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        data: {
          state: 'failed',
          checkedAt: new Date().toISOString(),
          latencyMs: 1234,
          reason: longProviderReason,
          hint: longProviderHint,
        },
      }),
    })
  })
  await page.locator('#prefContent').getByRole('button', { name: '测试连接', exact: true }).click()
  const providerTestResult = page.locator('#prefContent .pp-test-result')
  await providerTestResult.waitFor({ state: 'visible' })
  const providerTestText = await providerTestResult.innerText()
  assert.match(providerTestText, /UX Probe Provider/)
  assert.match(providerTestText, /1234 ms/)
  assert.ok(providerTestText.includes(longProviderReason), 'long provider reason should be fully visible')
  assert.ok(providerTestText.includes(longProviderHint), 'long provider hint should be fully visible')
  assert.equal(
    await providerTestResult.getAttribute('role'),
    'alert',
    'failed provider test should be announced from its inline result',
  )
  const providerTestWidths = await page.evaluate(() => {
    const content = document.querySelector('#prefContent .pp-content')
    const result = document.querySelector('#prefContent .pp-test-result')
    return {
      contentClient: content?.clientWidth ?? 0,
      contentScroll: content?.scrollWidth ?? 0,
      resultClient: result?.clientWidth ?? 0,
      resultScroll: result?.scrollWidth ?? 0,
    }
  })
  assert.ok(
    providerTestWidths.contentScroll <= providerTestWidths.contentClient + 1,
    `provider content should not overflow: ${JSON.stringify(providerTestWidths)}`,
  )
  assert.ok(
    providerTestWidths.resultScroll <= providerTestWidths.resultClient + 1,
    `provider result should wrap inside its column: ${JSON.stringify(providerTestWidths)}`,
  )
  assert.equal(
    await page.locator('#prefContent .cat-notice.warn[role="alert"]').count(),
    0,
    'returned provider test result must not duplicate a form-level error',
  )
  await page.unroute(testRoute)
  await page.setViewportSize({ width: 1360, height: 900 })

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

  // 6. Agent capability status separates conversation from engineering tasks,
  // keeps unavailable configurations saveable, and offers direct recovery.
  const now = new Date().toISOString()
  const descriptors = [
    {
      harness: 'PI',
      version: '1.0.0',
      probe: { state: 'ok', checkedAt: now },
      capabilities: { enforcedReadOnly: 'supported' },
    },
    {
      harness: 'DSH',
      version: '',
      probe: { state: 'failed', checkedAt: now, reason: 'AUDIT DSH unavailable' },
      capabilities: { enforcedReadOnly: 'supported' },
    },
    {
      harness: 'OPENCODE',
      version: '',
      probe: { state: 'failed', checkedAt: now, reason: 'AUDIT OpenCode unavailable' },
      capabilities: { enforcedReadOnly: 'unknown' },
    },
  ]
  let probePosts = 0
  await page.route('**/api/v1/harnesses**', async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.pathname.endsWith('/probe')) {
      if (request.method() === 'POST') probePosts += 1
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          data: { harnesses: [], probedAt: new Date().toISOString() },
        }),
      })
      return
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, data: { items: descriptors } }),
    })
  })
  await page.goto('/#/settings?section=agents', { waitUntil: 'domcontentloaded' })
  await page.locator('#prefContent[data-page="agents"]').waitFor()
  await page.locator('.pp-index .pp-tools .btn').click()
  await page.locator('.pp-editor input').first().fill('不可用引擎校验')
  await page.locator('.pp-editor textarea').first().fill('验证工程能力与对话能力分开显示。')
  await page.locator('[data-profile-engine]').selectOption('DSH')
  await page.locator('.pp-editor [type="submit"]').click()
  await page.getByText('角色已启用 · 工程任务不可用', { exact: true }).waitFor()
  assert.match(
    await page.locator('[data-profile-capability="conversation"]').innerText(),
    /对话[\s\S]*(对话可用|对话可发起)[\s\S]*不依赖本机工程引擎/,
  )
  assert.match(
    await page.locator('[data-profile-capability="task"]').innerText(),
    /工程任务[\s\S]*不可用[\s\S]*AUDIT DSH unavailable/,
  )
  await page.getByRole('button', { name: '更换引擎' }).click()
  await page.waitForFunction(() => document.activeElement?.matches('[data-profile-engine]'))
  await page.getByRole('button', { name: '返回角色列表' }).click()
  const probeRequest = page.waitForRequest(
    (request) => request.method() === 'POST' && request.url().includes('/api/v1/harnesses/probe'),
  )
  await page.getByRole('button', { name: '重新检测' }).click()
  await probeRequest
  assert.equal(probePosts, 1)
  await page.getByRole('button', { name: '重新检测' }).waitFor()
  await page.unroute('**/api/v1/harnesses**')

  // 7. Minimum desktop and 390px settings layouts: no horizontal overflow;
  // compact navigation opens and closes without displacing the content.
  await page.setViewportSize({ width: 1024, height: 680 })
  await page.goto('/#/settings?section=look', { waitUntil: 'domcontentloaded' })
  await page.locator('#panel.preferences').waitFor()
  await page.waitForTimeout(200)
  const minimumDesktop = await page.evaluate(() => {
    const main = document.querySelector('.prefs-main')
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
    `1024px settings overflow: ${JSON.stringify(minimumDesktop)}`,
  )
  const desktopSearch = page.locator('.prefs-nav input[aria-label="搜索设置"]')
  await desktopSearch.fill('zzzz-no-settings')
  await page.locator('.pref-no-match').waitFor({ state: 'visible' })

  await page.setViewportSize({ width: 390, height: 844 })
  await page.locator('.prefs-shell.short-nav').waitFor({ state: 'visible' })
  await page.waitForTimeout(300)
  const narrow = await page.evaluate(() => {
    const nav = document.querySelector('.prefs-nav')
    const empty = document.querySelector('.prefs-nav .pref-no-match')
    const railSearch = document.querySelector('.pref-rail-search')
    return {
      sw: document.documentElement.scrollWidth,
      iw: window.innerWidth,
      collapsedEmptyVisible: Boolean(empty?.getClientRects().length),
      railSearchVisible: Boolean(railSearch?.getClientRects().length),
      navWidth: nav?.getBoundingClientRect().width ?? 0,
    }
  })
  assert.ok(narrow.sw <= narrow.iw + 1, `390px settings overflow: ${JSON.stringify(narrow)}`)
  assert.equal(narrow.collapsedEmptyVisible, false, 'collapsed rail must not render the full empty state')
  assert.equal(narrow.railSearchVisible, true, 'collapsed rail should expose the search button')
  assert.ok(narrow.navWidth <= 56, `collapsed settings rail should stay narrow: ${narrow.navWidth}`)

  await page.locator('.pref-rail-search').click()
  await page.locator('.prefs-shell:not(.short-nav)').waitFor({ state: 'visible' })
  assert.equal(await desktopSearch.inputValue(), 'zzzz-no-settings')
  const expandedEmpty = page.locator('.pref-no-match')
  await expandedEmpty.waitFor({ state: 'visible' })
  assert.ok(
    await expandedEmpty.getByRole('button', { name: '清除搜索' }).evaluate((button) => {
      const bounds = button.getBoundingClientRect()
      return bounds.width > 40 && bounds.height > 20 && bounds.right <= innerWidth
    }),
    'expanded no-match state should show a usable clear-search action',
  )
  await expandedEmpty.getByRole('button', { name: '清除搜索' }).click()
  assert.equal(await desktopSearch.inputValue(), '')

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
    JSON.stringify({
      search: true,
      dirtyGuard: true,
      layout: true,
      catalog: true,
      probe: true,
      minimumDesktop1024: true,
      narrow390: true,
    }),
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
