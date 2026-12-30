// Deterministic browser E2E for the production first-run experience:
// the built-in Magpie OpenCode Go HTTP model is the default real target, no
// fixture/demo targets or profiles are seeded, and after disabling that model
// the empty composer shows real model onboarding with provider setup and the
// explicit local OpenCode CLI one-click target. Also checks 390px overflow.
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
const RELEASE_FORBIDDEN_TEXT = [
  '演示模式',
  '演示模型',
  '演示数据',
  '测试版',
  '内测',
  'fixture',
  'mock',
  '占位',
  '开发版',
  '预览版',
]

function assertReleaseCopy(text, surface) {
  for (const forbidden of RELEASE_FORBIDDEN_TEXT) {
    assert.ok(
      !text.toLowerCase().includes(forbidden.toLowerCase()),
      `${surface} must not show release-excluded copy "${forbidden}"`,
    )
  }
}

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

  // 0. Production catalog exposes the built-in Magpie OpenCode Go provider/model.
  const providersReply = await fetch(`${server.apiUrl}/studio/providers`).then((res) => res.json())
  const builtinProvider = providersReply.data.items.find(
    (item) => item.id === 'PV-MAGPIE-OPENCODE-GO',
  )
  assert.ok(builtinProvider, 'built-in Magpie provider is seeded')
  assert.equal(builtinProvider.protocol, 'openai-compatible')
  assert.equal(builtinProvider.endpoint, 'http://127.0.0.1:3425/v1')
  assert.equal(builtinProvider.enabled, true)
  const modelsReply = await fetch(`${server.apiUrl}/studio/models`).then((res) => res.json())
  const builtinModel = modelsReply.data.items.find((item) => item.id === 'mdl-opencode-go-http-deepseek-v41-flash')
  assert.ok(builtinModel, 'built-in Magpie model is seeded')
  assert.equal(builtinModel.code, 'opencode-go/deepseek-v4.1-flash')
  assert.equal(builtinModel.contextWindow, 1_000_000)
  assert.equal(builtinModel.vision, true)
  assert.equal(builtinModel.reasoning, true)
  assert.equal(builtinModel.enabled, true)

  await page.goto('/#/conversations', { waitUntil: 'domcontentloaded' })
  const fresh = page.locator('.new-thread')
  await fresh.waitFor({ state: 'visible' })
  await fresh.getByRole('heading', { level: 1, name: '从哪里开始？' }).waitFor({ state: 'visible' })
  assert.equal(
    await page.locator('#bar .traffic [data-name="min"]').count(),
    0,
    'browser shell must not show an unavailable minimize button',
  )

  // 1. Default new draft uses the built-in real HTTP model, never demo mode.
  const defaultBadge = fresh.locator('.conv-recipient .conv-source-badge[data-source="real"]')
  await defaultBadge.waitFor({ state: 'visible' })
  assert.equal((await defaultBadge.innerText()).trim(), 'API')
  assert.match(
    `${await defaultBadge.innerText()} ${(await fresh.locator('.recipient').getAttribute('title')) ?? ''}`,
    /Magpie OpenCode Go/,
  )
  assert.match(
    (await fresh.locator('.recipient').getAttribute('aria-label')) ?? '',
    /DeepSeek V4\.1 Flash（Magpie）/,
  )
  assert.equal(await fresh.locator('.conv-onboarding[data-onboarding="target"]').count(), 0)
  assert.equal(await fresh.locator('.conv-source-banner').count(), 0)

  // 1b. Dynamic Orca quick actions and picker: never show Agent/Bot/Team entry
  // points when the catalog has no targets of that kind.
  const targetKinds = new Set(
    (
      (await fetch(`${server.apiUrl}/studio/targets?limit=100`).then((res) => res.json())).data?.items ??
      []
    ).map((item) => item.kind),
  )
  const quick = fresh.locator('.quick-commands.start-actions')
  for (const kind of ['agent', 'bot', 'team']) {
    assert.equal(
      await quick.locator(`[data-name="${kind}"]`).count(),
      targetKinds.has(kind) ? 1 : 0,
      `quick action /${kind} must follow available target kinds`,
    )
  }
  const quickText = await quick.innerText().catch(() => '')
  if (!targetKinds.has('agent')) {
    assert.ok(!quickText.includes('/agent') && !quickText.includes('选成员'), 'no /agent hint without an Agent target')
  }
  if (!targetKinds.has('bot')) {
    assert.ok(!quickText.includes('/bot') && !quickText.includes('找助手'), 'no /bot hint without a Bot target')
  }
  if (!targetKinds.has('team')) {
    assert.ok(!quickText.includes('/team') && !quickText.includes('邀请协作'), 'no /team hint without a Team target')
  }
  assert.equal(await fresh.locator('.ns-recent').count(), 0, 'Orca fresh session has no recent list')
  assert.equal(await fresh.locator('.brand-art > svg, .brand-art .waves').count(), 0, 'legacy waveform is gone')

  await fresh.locator('.recipient').click()
  const picker = page.locator('.conv-pop--recipient')
  await picker.waitFor({ state: 'visible' })
  assertReleaseCopy(await picker.innerText(), 'model picker')
  for (const kind of ['agent', 'bot', 'team']) {
    assert.equal(
      await picker.locator(`.conv-picker-tab[data-kind="${kind}"]`).count(),
      targetKinds.has(kind) ? 1 : 0,
      `model picker rail ${kind} group must follow available target kinds`,
    )
  }
  const pickerPlaceholder = (await picker.locator('input[type="search"]').getAttribute('placeholder')) ?? ''
  if (!targetKinds.has('agent')) assert.ok(!pickerPlaceholder.includes('Agent'), 'placeholder must not mention Agent')
  if (!targetKinds.has('bot')) assert.ok(!pickerPlaceholder.includes('Bot'), 'placeholder must not mention Bot')
  await page.keyboard.press('Escape')
  await picker.waitFor({ state: 'hidden' })

  // 1c. Orca chat settings popover: font size, width and shortcuts.
  await fresh.locator('.conv-doc-chat-settings').click()
  const chatSettings = page.locator('.conv-chat-settings-pop')
  await chatSettings.waitFor({ state: 'visible' })
  await chatSettings.getByRole('radio', { name: '宽', exact: true }).click()
  await page.waitForFunction(() => document.documentElement.dataset.chatWidth === 'wide')
  assert.equal(
    await page.evaluate(() => localStorage.getItem('matrix.studio.chatWidth')),
    'wide',
    'chat width must persist locally',
  )
  await chatSettings.getByRole('button', { name: /增大字体大小/ }).click()
  await page.waitForFunction(() => document.documentElement.dataset.font === 'large')
  assert.match(await chatSettings.innerText(), /16 px/)
  await page.keyboard.press('Escape')
  await chatSettings.waitFor({ state: 'hidden' })
  await fresh.locator('.conv-doc-chat-settings').click()
  await chatSettings.getByRole('button', { name: /重置/ }).click()
  await page.waitForFunction(() => document.documentElement.dataset.font === 'standard')
  await chatSettings.getByRole('radio', { name: '舒适', exact: true }).click()
  await page.waitForFunction(() => document.documentElement.dataset.chatWidth === 'comfortable')
  await page.keyboard.press('Escape')
  await chatSettings.waitFor({ state: 'hidden' })

  const defaultBodyText = await page.locator('body').innerText()
  assertReleaseCopy(defaultBodyText, 'production first run')
  for (const forbidden of ['图文对话', '发布简报', '青禾']) {
    assert.ok(!defaultBodyText.includes(forbidden), `production first run must not show "${forbidden}"`)
  }
  const defaultNavText = await page.locator('#hNav').innerText()
  assert.ok(!defaultNavText.includes('发布简报'), 'no seeded demo Bot in sidebar')
  assert.ok(!defaultNavText.includes('青禾'), 'no seeded demo Agent in sidebar')
  assert.equal(await page.locator('#status .studio-status-metrics').count(), 0)

  await page.screenshot({ path: join(shots, '02-default-real-model-1440.png') })
  await page.setViewportSize({ width: 390, height: 844 })
  await page.waitForTimeout(250)
  const narrowDefault = await page.evaluate(() => ({
    innerWidth: window.innerWidth,
    html: document.documentElement.scrollWidth,
    body: document.body.scrollWidth,
  }))
  assert.ok(narrowDefault.html <= narrowDefault.innerWidth + 1, `390px html overflow: ${JSON.stringify(narrowDefault)}`)
  assert.ok(narrowDefault.body <= narrowDefault.innerWidth + 1, `390px body overflow: ${JSON.stringify(narrowDefault)}`)
  await page.screenshot({ path: join(shots, '01-default-real-model-390.png') })
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.waitForTimeout(200)

  // Disable the built-in model via the real API to exercise the onboarding
  // fallback path (local OpenCode CLI target + provider settings entry).
  const disableResponse = await fetch(`${server.apiUrl}/studio/models/${builtinModel.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', 'idempotency-key': 'e2e-disable-builtin-model' },
    body: JSON.stringify({ expectedVersion: builtinModel.version, enabled: false }),
  })
  assert.ok(disableResponse.ok, `disable built-in model failed: ${disableResponse.status} ${await disableResponse.text()}`)
  await page.reload({ waitUntil: 'domcontentloaded' })
  await fresh.waitFor({ state: 'visible' })
  await fresh.getByRole('heading', { level: 1, name: '从哪里开始？' }).waitFor({ state: 'visible' })

  // 2. Onboarding fallback: clean, real model setup card.
  const onboarding = fresh.locator('.conv-onboarding[data-onboarding="target"]')
  await onboarding.waitFor({ state: 'visible' })
  assert.match(await onboarding.innerText(), /连接你的第一个模型/)
  assert.match(
    await onboarding.innerText(),
    /已检测到本机 OpenCode CLI，可直接使用 DeepSeek V4\.1 Flash/,
  )
  assert.equal(await fresh.locator('.conv-source-banner').count(), 0)
  const bodyText = await page.locator('body').innerText()
  assertReleaseCopy(bodyText, 'onboarding fallback')
  for (const forbidden of ['图文对话', '发布简报', '青禾']) {
    assert.ok(!bodyText.includes(forbidden), `onboarding fallback must not show "${forbidden}"`)
  }
  assert.equal(await page.locator('.studio-model-source').count(), 0)
  assert.equal(await onboarding.locator('button').count(), 3)
  assert.match(await onboarding.innerText(), /使用 DeepSeek V4\.1 Flash/)
  assert.match(await onboarding.innerText(), /配置其他模型/)
  assert.match(await onboarding.innerText(), /从 Orca 导入/)

  await page.setViewportSize({ width: 390, height: 844 })
  await page.waitForTimeout(250)
  const narrow = await page.evaluate(() => ({
    innerWidth: window.innerWidth,
    html: document.documentElement.scrollWidth,
    body: document.body.scrollWidth,
  }))
  assert.ok(narrow.html <= narrow.innerWidth + 1, `390px html overflow: ${JSON.stringify(narrow)}`)
  assert.ok(narrow.body <= narrow.innerWidth + 1, `390px body overflow: ${JSON.stringify(narrow)}`)
  await page.screenshot({ path: join(shots, '03-onboarding-390.png') })
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.waitForTimeout(200)

  // 3. Primary setup action opens the real provider settings page.
  await onboarding.getByRole('button', { name: '配置其他模型' }).click()
  await page.locator('#panel.preferences').waitFor({ state: 'visible' })
  await page.locator('.cat-page[data-page="providers"]').waitFor({ state: 'visible' })
  const providersText = await page.locator('#prefContent').innerText()
  assertReleaseCopy(providersText, 'provider settings')
  assert.match(providersText, /添加供应商/)
  assert.match(providersText, /Magpie OpenCode Go/)
  assert.match(providersText, /OpenCode Go/)
  assert.ok(!providersText.includes('演示数据'), 'provider catalog is not seeded with demo data')
  await page.keyboard.press('Escape')
  await page.locator('#panel.preferences').waitFor({ state: 'hidden' })
  await fresh.waitFor({ state: 'visible' })
  await onboarding.waitFor({ state: 'visible' })

  // 4. One-click local OpenCode CLI target remains available explicitly, not demo mode.
  await onboarding.getByRole('button', { name: '使用 DeepSeek V4.1 Flash' }).click()
  await onboarding.waitFor({ state: 'hidden' })
  const goBadge = fresh.locator('.conv-recipient .conv-source-badge[data-source="opencode-go"]')
  await goBadge.waitFor({ state: 'visible' })
  const goText = `${await goBadge.innerText()} ${(await goBadge.getAttribute('title')) ?? ''}`
  assert.match(goText, /OpenCode Go/)
  assert.match(goText, /云端生成/)
  assert.equal(await fresh.locator('.conv-source-banner').count(), 0)
  assert.match((await fresh.locator('.recipient').getAttribute('aria-label')) ?? '', /DeepSeek V4\.1 Flash/)
  assert.ok(!(await page.locator('body').innerText()).includes('演示模式'))
  await page.waitForTimeout(350)
  await page.screenshot({ path: join(shots, '04-opencode-go-selected-1440.png') })

  assert.deepEqual(errors, [], `page/console errors: ${errors.join(' | ')}`)
  console.log(
    'STUDIO_PRODUCTION_ONBOARDING_PASS ' +
      JSON.stringify({
        defaultModel: builtinModel.id,
        provider: builtinProvider.id,
        onboarding: true,
        settingsProviders: true,
        openCodeGoSelected: true,
        overflow390: { default: narrowDefault, onboarding: narrow },
        shots: [
          join(shots, '01-default-real-model-390.png'),
          join(shots, '02-default-real-model-1440.png'),
          join(shots, '03-onboarding-390.png'),
          join(shots, '04-opencode-go-selected-1440.png'),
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
