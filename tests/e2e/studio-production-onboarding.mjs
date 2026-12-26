// Deterministic browser E2E for the production first-run experience:
// a clean catalog has no fixture/demo targets or profiles, the empty composer
// shows real model onboarding, settings opens on provider setup, and OpenCode
// Go becomes an explicit one-click real target. Also checks 390px overflow.
//
// Run after `npm run build`:
//   node tests/e2e/studio-production-onboarding.mjs
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import {
  launchBrowser,
  makeRoot,
  startRelay,
  stopRelay,
} from '../ui/lib/harness.mjs'

const root = makeRoot('relay-production-onboarding-')
const shots = join(root, 'shots')
mkdirSync(shots, { recursive: true })
let server = null
let browser = null
let context = null
const errors = []

async function main() {
  server = await startRelay({ root, demoCatalog: false, fakeHarnesses: true })
  browser = await launchBrowser(false)
  context = await browser.newContext({
    baseURL: server.baseUrl,
    viewport: { width: 1440, height: 900 },
    colorScheme: 'dark',
  })
  const page = await context.newPage()
  page.setDefaultTimeout(25_000)
  page.on('pageerror', (error) => errors.push(`pageerror: ${error}`))
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(`console: ${message.text()}`)
  })

  await page.goto('/#/conversations', { waitUntil: 'domcontentloaded' })
  const fresh = page.locator('.new-thread')
  await fresh.waitFor({ state: 'visible' })
  await fresh.getByRole('heading', { level: 1, name: '从哪里开始？' }).waitFor({ state: 'visible' })

  // 1. Production first run is clean: no demo banner, fake bots/agents/models.
  const onboarding = fresh.locator('.conv-onboarding[data-onboarding="target"]')
  await onboarding.waitFor({ state: 'visible' })
  assert.match(await onboarding.innerText(), /连接你的第一个模型/)
  assert.match(
    await onboarding.innerText(),
    /已检测到本机 OpenCode CLI，可直接使用 DeepSeek V4\.1 Flash/,
  )
  assert.equal(await fresh.locator('.conv-source-banner[data-source="demo"]').count(), 0)
  const bodyText = await page.locator('body').innerText()
  for (const forbidden of ['演示模式', '演示模型', '演示数据', '图文对话', '发布简报', '青禾']) {
    assert.ok(!bodyText.includes(forbidden), `production first run must not show "${forbidden}"`)
  }
  const navText = await page.locator('#hNav').innerText()
  assert.ok(!navText.includes('发布简报'), 'no seeded demo Bot in sidebar')
  assert.ok(!navText.includes('青禾'), 'no seeded demo Agent in sidebar')
  assert.equal(await page.locator('.studio-model-source').innerText(), '未配置模型')
  const onboardingButtons = onboarding.locator('button')
  assert.equal(await onboardingButtons.count(), 3)
  assert.match(await onboarding.innerText(), /使用 DeepSeek V4\.1 Flash/)
  assert.match(await onboarding.innerText(), /配置其他模型/)
  assert.match(await onboarding.innerText(), /从 Orca 导入/)

  // 2. 390px layout: onboarding wraps and causes no horizontal overflow.
  await page.setViewportSize({ width: 390, height: 844 })
  await page.waitForTimeout(250)
  const narrow = await page.evaluate(() => ({
    innerWidth: window.innerWidth,
    html: document.documentElement.scrollWidth,
    body: document.body.scrollWidth,
  }))
  assert.ok(narrow.html <= narrow.innerWidth + 1, `390px html overflow: ${JSON.stringify(narrow)}`)
  assert.ok(narrow.body <= narrow.innerWidth + 1, `390px body overflow: ${JSON.stringify(narrow)}`)
  await page.screenshot({ path: join(shots, '01-production-onboarding-390.png') })
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.waitForTimeout(200)
  await page.screenshot({ path: join(shots, '02-production-onboarding-1440.png') })

  // 3. Primary setup action opens the real provider settings page.
  await onboarding.getByRole('button', { name: '配置其他模型' }).click()
  await page.locator('#panel.preferences').waitFor({ state: 'visible' })
  await page.locator('.cat-page[data-page="providers"]').waitFor({ state: 'visible' })
  const providersText = await page.locator('#prefContent').innerText()
  assert.match(providersText, /添加供应商/)
  assert.match(providersText, /OpenCode Go/)
  assert.ok(!providersText.includes('演示数据'), 'provider catalog is not seeded with demo data')
  await page.keyboard.press('Escape')
  await page.locator('#panel.preferences').waitFor({ state: 'hidden' })
  await fresh.waitFor({ state: 'visible' })
  await onboarding.waitFor({ state: 'visible' })

  // 4. One-click OpenCode Go becomes an explicit real target, not demo mode.
  await onboarding.getByRole('button', { name: '使用 DeepSeek V4.1 Flash' }).click()
  await onboarding.waitFor({ state: 'hidden' })
  const goBanner = fresh.locator('.conv-source-banner[data-source="opencode-go"]')
  await goBanner.waitFor({ state: 'visible' })
  const goText = await goBanner.innerText()
  assert.match(goText, /来源：OpenCode Go/)
  assert.match(goText, /发送将发往云端生成/)
  const recipientAria = await fresh.locator('.recipient').getAttribute('aria-label')
  assert.match(recipientAria ?? '', /DeepSeek V4\.1 Flash/)
  assert.ok(!(await page.locator('body').innerText()).includes('演示模式'))
  await page.waitForTimeout(350)
  await page.screenshot({ path: join(shots, '03-opencode-go-selected-1440.png') })

  assert.deepEqual(errors, [], `page/console errors: ${errors.join(' | ')}`)
  console.log(
    'STUDIO_PRODUCTION_ONBOARDING_PASS ' +
      JSON.stringify({
        onboarding: true,
        settingsProviders: true,
        openCodeGoSelected: true,
        overflow390: narrow,
        shots: [
          join(shots, '01-production-onboarding-390.png'),
          join(shots, '02-production-onboarding-1440.png'),
          join(shots, '03-opencode-go-selected-1440.png'),
        ],
        root,
      }),
  )
}

try {
  await main()
} catch (error) {
  console.error('[production-onboarding-e2e] failure:', error)
  console.error(`[production-onboarding-e2e] root: ${root}`)
  process.exitCode = 1
} finally {
  await context?.close().catch(() => {})
  await browser?.close().catch(() => {})
  if (server?.child) await stopRelay(server.child)
}
