// Deterministic browser E2E for Bot presets, sidebar Bot threads and right
// workbench Bot/Agent profile cards plus the simplified title bar.
//
// Run after `npm run build`:
//   node tests/e2e/studio-bot-sidebar-profile.mjs
import assert from 'node:assert/strict'
import { launchBrowser, makeRoot, startRelay, stopRelay } from '../ui/lib/harness.mjs'

const root = makeRoot('relay-bot-profile-')
let server = null
let browser = null
let context = null
const errors = []

async function main() {
  server = await startRelay({ root, demoCatalog: true, fakeHarnesses: true })
  browser = await launchBrowser(false)
  context = await browser.newContext({
    baseURL: server.baseUrl,
    viewport: { width: 1440, height: 900 },
  })
  const page = await context.newPage()
  page.setDefaultTimeout(30_000)
  page.on('pageerror', (error) => errors.push(`pageerror: ${error}`))
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(`console: ${message.text()}`)
  })
  page.on('response', (response) => {
    if (response.status() >= 400) {
      const url = new URL(response.url())
      errors.push(`HTTP ${response.request().method()} ${url.pathname} ${response.status()}`)
    }
  })

  // 1. New Bot form carries Orca-style preset prompts and switching templates
  // updates the prefilled name/bio/instructions/tools.
  await page.goto('/#/settings?section=bots', { waitUntil: 'domcontentloaded' })
  const panel = page.locator('#panel.preferences')
  await panel.waitFor({ state: 'visible' })
  await panel.getByRole('button', { name: /新建 Bot/ }).first().click()
  const form = panel.locator('form.pp-editor')
  await form.waitFor({ state: 'visible' })
  const templateSelect = form.locator('select').first()
  assert.equal(await templateSelect.inputValue(), 'pr_review', 'new Bot should start from a prefilled template')
  const nameInput = form.locator('input').first()
  const instructionBox = form.locator('textarea').nth(1)
  assert.match(await instructionBox.inputValue(), /代码评审助手/, 'PR 评审 template must prefill its prompt')
  assert.match(await form.locator('[data-bot-template-hint]').innerText(), /预制|角色指令/)

  await templateSelect.selectOption('daily_standup')
  assert.match(await nameInput.inputValue(), /站会/, 'switching template should update preset name')
  assert.match(await instructionBox.inputValue(), /每日站会助手/, 'switching template should update prompt')
  await templateSelect.selectOption('blank')
  assert.equal(await instructionBox.inputValue(), '', 'blank template clears prefilled prompt')
  await templateSelect.selectOption('pr_review')
  assert.match(await instructionBox.inputValue(), /代码评审助手/)
  await nameInput.fill('评审 Bot')
  await form.getByRole('button', { name: /^创建$/ }).click()
  await form.waitFor({ state: 'hidden' })

  const profilesReply = await fetch(`${server.apiUrl}/studio/profiles?kind=bot`).then((res) => res.json())
  const createdBot = profilesReply.data.items.find((item) => item.name === '评审 Bot')
  assert.ok(createdBot, 'created Bot must exist')
  assert.equal(createdBot.template, 'pr_review')
  assert.match(createdBot.instructions, /代码评审助手/)
  assert.ok(createdBot.tools.includes('files') && createdBot.tools.includes('checks'))

  // 2. Title bar is simplified: brand logo remains, workspace tool icons live in
  // the right rail instead of cluttering the title bar.
  assert.equal(await page.locator('#bar .title-tool-group').count(), 0, 'legacy title tool group must be removed')
  assert.equal(await page.locator('#bar [data-action="studio"]').count(), 0, 'workspace tool buttons must leave the title bar')
  assert.ok(await page.locator('#bar [data-action="theme"]').isVisible())
  assert.ok(await page.locator('#bar [data-action="bench"]').isVisible())
  const titleMetrics = await page.evaluate(() => {
    const bar = document.querySelector('#bar')
    const logo = document.querySelector('#bar .title-logo')
    const right = document.querySelector('#bar .chrome-right')
    return {
      overflow: bar ? bar.scrollWidth - bar.clientWidth : -1,
      logoLoaded: logo instanceof HTMLImageElement && logo.complete && logo.naturalWidth > 0,
      rightChildren: right ? right.children.length : -1,
    }
  })
  assert.ok(titleMetrics.logoLoaded, 'title logo must load')
  assert.ok(titleMetrics.overflow <= 1, `title bar must not overflow: ${titleMetrics.overflow}`)
  assert.ok(titleMetrics.rightChildren <= 6, `title bar right side should stay compact: ${titleMetrics.rightChildren}`)

  // 3. Bot draft auto-opens the right sidebar with Bot profile info and preset prompt.
  await page.keyboard.press('Escape')
  await panel.waitFor({ state: 'hidden' })
  await page.goto('/#/', { waitUntil: 'domcontentloaded' })
  await page.locator('.new-thread').waitFor({ state: 'visible' })
  const botNode = page.locator('#botList .bot-node').filter({ hasText: '评审 Bot' })
  await botNode.waitFor({ state: 'visible' })
  await botNode.locator('.bot-arrow').click()
  assert.match(await botNode.locator('.bot-threads').innerText(), /发起首次会话/)
  await botNode.locator('.bot-name').click()
  await page.locator('#hBench').waitFor({ state: 'visible' })
  const botProfile = page.locator('#hBench [data-target-profile="bot"]')
  await botProfile.waitFor({ state: 'visible' })
  const botDraftText = await botProfile.innerText()
  for (const expected of ['Bot 资料', '评审 Bot', 'PR 评审', '读取文件', '运行检查', '角色指令（预制 Prompt）', '代码评审助手']) {
    assert.ok(botDraftText.includes(expected), `Bot profile card missing "${expected}": ${botDraftText}`)
  }

  // 4. Sending a message creates a real conversation and it appears under the
  // Bot's nested thread list while the right sidebar keeps showing Bot info.
  const question = '请评审这次改动并列出风险'
  await page.locator('#message').fill(question)
  await page.locator('#message').press('Enter')
  await page.waitForURL(/#\/conversations\/CNV-/, { timeout: 30_000 })
  await page.locator('.conv-reply .conv-dc-tools').first().waitFor({ timeout: 45_000 })
  await botNode.locator('[data-conversation-id]').first().waitFor({ state: 'visible' })
  assert.equal(await botNode.locator('[data-conversation-id]').count(), 1, 'Bot thread list must contain the new conversation')
  assert.match(await botNode.locator('[data-conversation-id]').first().innerText(), new RegExp(question))
  assert.equal(await botNode.locator('[data-conversation-id]').first().getAttribute('aria-current'), 'true')
  assert.ok(await page.locator('#hBench').isVisible(), 'Bot conversation keeps right sidebar open')
  assert.ok(await botProfile.isVisible(), 'Bot profile stays visible on Bot conversation')
  const conversationUrl = page.url()
  const conversationId = conversationUrl.split('/').pop()
  assert.ok(conversationId?.startsWith('CNV-'))

  // Opening the conversation again from the Bot thread list keeps the thread.
  await botNode.locator('[data-conversation-id]').first().click()
  await page.waitForURL(new RegExp(conversationId))

  // 5. Agent drafts show Agent profile information in the right sidebar.
  const agentRow = page.locator('#agentList [data-action="agent"]').first()
  await agentRow.waitFor({ state: 'visible' })
  const agentName = (await agentRow.getAttribute('data-name')) ?? ''
  await agentRow.click()
  await page.locator('#hBench').waitFor({ state: 'visible' })
  const agentProfile = page.locator('#hBench [data-target-profile="agent"]')
  await agentProfile.waitFor({ state: 'visible' })
  const agentText = await agentProfile.innerText()
  for (const expected of ['Agent 资料', agentName, '默认模型', '引擎', '工程权限']) {
    assert.ok(agentText.includes(expected), `Agent profile card missing "${expected}": ${agentText}`)
  }

  assert.deepEqual(errors, [])
  console.log(
    'STUDIO_BOT_SIDEBAR_PROFILE_PASS',
    JSON.stringify({ botId: createdBot.id, conversationId, presetPrompt: true, sidebarThread: true, titlebarClean: true }),
  )
}

try {
  await main()
} catch (error) {
  console.error('[studio-bot-sidebar-profile-e2e] failed:', error)
  if (errors.length) console.error('errors:', JSON.stringify(errors))
  process.exitCode = 1
} finally {
  await context?.close().catch(() => {})
  await browser?.close().catch(() => {})
  if (server?.child) await stopRelay(server.child).catch(() => {})
}
