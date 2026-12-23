// Browser smoke for the Matrix Studio prototype frontend.
// Run after `npm run build`: node tests/e2e/studio-prototype-smoke.mjs
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import {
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

const root = makeRoot('relay-studio-prototype')
const server = await startRelay({ root })
const browser = await launchBrowser(false)
const pageErrors = []
const consoleErrors = []
const httpErrors = []

try {
  const context = await browser.newContext({
    baseURL: server.baseUrl,
    viewport: { width: 1440, height: 900 },
    reducedMotion: 'reduce',
  })
  const page = await context.newPage()
  page.setDefaultTimeout(20_000)
  page.on('pageerror', (error) => pageErrors.push(String(error)))
  page.on('console', (message) => {
    if (message.type() === 'error' && !/Failed to load resource/i.test(message.text())) {
      consoleErrors.push(message.text())
    }
  })
  page.on('response', (response) => {
    if (response.status() >= 400) {
      const url = new URL(response.url())
      httpErrors.push(`${response.request().method()} ${url.pathname} ${response.status()}`)
    }
  })

  // 1. Shell + new session screen.
  await page.goto('/#/', { waitUntil: 'domcontentloaded' })
  await page.locator('#bar').waitFor({ state: 'visible' })
  await page.locator('#hNav').waitFor({ state: 'visible' })
  await page.locator('#desk').waitFor({ state: 'visible' })
  await page.locator('#hBench').waitFor({ state: 'visible' })
  await page.locator('#status').waitFor({ state: 'visible' })
  await page.getByText('想找谁帮忙？').waitFor({ state: 'visible' })

  // 2. Send a project-less reply and wait for the fixture answer.
  const question = 'STUDIO_PROTOTYPE_E2E 你好'
  const composer = page.locator('textarea#message')
  await composer.fill(question)
  await composer.press('Enter')
  await page.waitForURL(/#\/conversations\/CNV-/, { timeout: 20_000 })
  await page.getByText(`的回复：${question}`).waitFor({ state: 'visible' })
  const conversationId = new URL(page.url()).hash.split('?')[0].split('/').pop()
  assert.ok(conversationId?.startsWith('CNV-'), `unexpected conversation id: ${conversationId}`)
  await page.locator('#hNav').getByText(question, { exact: false }).first().waitFor({ state: 'visible' })

  // 3. Reload restores the conversation and timeline.
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.getByText(`的回复：${question}`).waitFor({ state: 'visible' })
  assert.ok(page.url().includes(conversationId), 'reload keeps the conversation deep link')

  // 4. Conversation views and bench tabs render without runtime errors.
  const doc = page.locator('#doc')
  for (const label of ['计划', '星图', '蜂群', '评审', '对话']) {
    const button = doc.getByRole('button', { name: new RegExp(label) }).first()
    await button.click()
    await page.waitForTimeout(150)
  }
  for (const tab of ['details', 'diff', 'file', 'trace', 'checks', 'terminal', 'browser', 'git']) {
    await page.locator(`#hBench [data-bench-tab="${tab}"]`).click()
    await page.waitForTimeout(150)
  }
  await page.locator('#hBench [data-bench-tab="diff"]').click()

  // 5. Settings dialog, theme toggle, close with Escape.
  await page.locator('#hNav').getByRole('button', { name: /设置/ }).click()
  const settings = page.locator('dialog#panel.preferences[open]')
  await settings.waitFor({ state: 'visible' })
  await settings.getByRole('button', { name: /白色/ }).first().click()
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'light')
  await settings.getByRole('button', { name: /深色/ }).first().click()
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark')
  await page.keyboard.press('Escape')
  await settings.waitFor({ state: 'hidden' })

  // 6. Quick switch and pending panel.
  await page.keyboard.press('Control+k')
  const quickSwitch = page.locator('dialog.quick-switch[open]')
  await quickSwitch.waitFor({ state: 'visible' })
  await quickSwitch.locator('input').fill(question)
  await page.keyboard.press('Enter')
  await quickSwitch.waitFor({ state: 'hidden' })
  await page.keyboard.press('Control+i')
  await page.locator('dialog[open]').first().waitFor({ state: 'visible' })
  await page.keyboard.press('Escape')
  await page.waitForTimeout(200)

  // 7. Full pages open and close.
  for (const label of ['技能库', '协作空间', '编排', '自动化']) {
    await page.locator('#hNav').getByRole('button', { name: new RegExp(label) }).first().click()
    const dialog = page.locator('dialog#panel[open]')
    await dialog.waitFor({ state: 'visible' })
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
  }

  // 8. Responsive widths do not overflow horizontally.
  for (const width of [1024, 830, 600]) {
    await page.setViewportSize({ width, height: 820 })
    await page.waitForTimeout(250)
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
    assert.ok(overflow <= 1, `horizontal overflow at ${width}px: ${overflow}px`)
  }

  assert.deepEqual(pageErrors, [], `page errors: ${pageErrors.join('\n')}`)
  assert.deepEqual(consoleErrors, [], `console errors: ${consoleErrors.join('\n')}`)
  assert.deepEqual(httpErrors, [], `HTTP errors: ${httpErrors.join('\n')}`)
  console.log('STUDIO PROTOTYPE SMOKE PASS', JSON.stringify({ conversationId }))
} finally {
  await browser.close()
  await stopRelay(server.child)
}
