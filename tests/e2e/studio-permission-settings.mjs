// Browser E2E for default session permission settings, global pending AI tool
// approvals panel, pending counters and desktop notifications.
// Run after `npm run build`: node tests/e2e/studio-permission-settings.mjs
import assert from 'node:assert/strict'
import { spawn, spawnSync, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { createServer } from 'node:net'
import { fileURLToPath } from 'node:url'
import { launchBrowser, repoRoot, isolatedEnv, makeRoot } from '../ui/lib/harness.mjs'

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url))
const FAKE_SCRIPT = path.join(THIS_DIR, '..', 'harness', 'studio-tool-fake-opencode.mjs')
const isWindows = process.platform === 'win32'

function makeRepo(root, name) {
  const repo = path.join(root, 'repos', name)
  fs.mkdirSync(repo, { recursive: true })
  const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' })
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 'Relay Test')
  git('config', 'user.email', 'relay-test@example.test')
  fs.writeFileSync(path.join(repo, 'README.md'), `# ${name}\n`)
  git('add', '.')
  git('commit', '-q', '-m', 'initial')
  return fs.realpathSync.native(repo)
}

function createFakeOpencodeWrapper(binDir) {
  fs.mkdirSync(binDir, { recursive: true })
  const wrapper = path.join(binDir, isWindows ? 'opencode.cmd' : 'opencode')
  const contents = isWindows
    ? `@echo off\r\n"${process.execPath}" "${FAKE_SCRIPT}" %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "${FAKE_SCRIPT}" "$@"\n`
  fs.writeFileSync(wrapper, contents, { mode: 0o755 })
}

const freePort = () => new Promise((res, rej) => { const s = createServer(); s.once('error', rej); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)) }) })

async function startTempBackend(root, binDir) {
  const dataDir = path.join(root, 'data')
  const worktrees = path.join(dataDir, 'worktrees')
  fs.mkdirSync(worktrees, { recursive: true })
  const port = await freePort()
  const logs = path.join(root, 'backend.log')
  fs.writeFileSync(logs, '')
  const isolated = isolatedEnv(root)
  const pathKey = Object.keys(isolated).find((key) => /^PATH$/i.test(key)) ?? 'PATH'
  const env = {
    ...isolated,
    [pathKey]: `${binDir}${path.delimiter}${isolated[pathKey] ?? process.env.PATH ?? ''}`,
    RELAY_HOST: '127.0.0.1',
    RELAY_PORT: String(port),
    RELAY_DATA_DIR: dataDir,
    RELAY_WORKTREES_ROOT: worktrees,
    RELAY_ALLOWED_WORKTREE_ROOTS: worktrees,
    RELAY_WEB_DIR: path.join(repoRoot, 'frontend', 'dist'),
    RELAY_PROBE_ON_START: 'false',
    RELAY_PROBE_INTERVAL_SEC: '0',
    RELAY_COORDINATOR: 'off',
    // Deterministic fake OpenCode CLI path: keep the built-in Magpie HTTP
    // model out of this catalog so the legacy CLI target exercises the CLI.
    RELAY_STUDIO_DEMO_CATALOG: '1',
  }
  const child = spawn(process.execPath, [path.join(repoRoot, 'backend', 'dist', 'server.js')], { cwd: repoRoot, env, stdio: ['ignore', 'pipe', 'pipe'] })
  child.stdout.on('data', (chunk) => fs.appendFileSync(logs, chunk))
  child.stderr.on('data', (chunk) => fs.appendFileSync(logs, chunk))
  const baseUrl = `http://127.0.0.1:${port}`
  let seq = 0
  const api = async (method, apiPath, body, extraHeaders = {}) => {
    const headers = { accept: 'application/json', ...extraHeaders }
    if (method !== 'GET' && method !== 'HEAD' && !('idempotency-key' in Object.fromEntries(Object.entries(extraHeaders).map(([k, v]) => [k.toLowerCase(), v])))) headers['idempotency-key'] = `perm-e2e-${Date.now()}-${++seq}`
    if (body !== undefined) headers['content-type'] = 'application/json'
    const response = await fetch(`${baseUrl}/api/v1${apiPath}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) })
    const text = await response.text()
    let parsed; try { parsed = JSON.parse(text) } catch { parsed = text }
    return { status: response.status, body: parsed, data: parsed?.ok ? parsed.data : undefined }
  }
  try {
    for (let attempt = 0; attempt < 120; attempt += 1) {
      if (child.exitCode !== null) throw new Error(`backend exited early: ${fs.readFileSync(logs, 'utf8')}`)
      try { const health = await api('GET', '/health'); if (health.status === 200) break } catch {}
      await new Promise((resolve) => setTimeout(resolve, 150))
    }
    return { child, baseUrl, api, logs, dataDir }
  } catch (error) {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
    throw error
  }
}

function ok(reply, what) {
  assert.ok(reply.status < 400 && reply.body?.ok, `${what}: ${reply.status} ${JSON.stringify(reply.body)?.slice(0, 800)}`)
  return reply.data
}
const stopBackend = (child) => { if (child?.pid) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' }) }
const planLine = (steps) => `E2E_PLAN:${JSON.stringify(steps)}`

async function ensureOpenCodeGoTarget(page) {
  const targetButton = page.locator('.conv-dd--target button').first()
  await targetButton.waitFor({ state: 'visible' })
  const text = (await targetButton.innerText()).trim()
  if (!text.includes('DeepSeek V4.1 Flash')) {
    await targetButton.click()
    const picker = page.locator('.conv-pop--recipient')
    await picker.waitFor({ state: 'visible' })
    await picker.locator('input[type="search"]').fill('DeepSeek V4.1 Flash')
    const option = picker
      .locator('.conv-recipient-row')
      .filter({ hasText: 'DeepSeek V4.1 Flash' })
      .first()
    await option.waitFor({ state: 'visible' })
    await option.click()
    await page.waitForFunction(() => {
      const button = document.querySelector('.conv-dd--target button')
      return (button?.textContent ?? '').includes('DeepSeek V4.1 Flash')
    })
  }
}

async function sendPrompt(page, text) {
  await ensureOpenCodeGoTarget(page)
  const input = page.locator('#message')
  await input.waitFor({ state: 'visible' })
  await input.fill(text)
  await page.locator('.sendbar button.send, .conv-sendbar button.send').last().click()
}
async function waitGenerationIdle(api, cid, timeout = 45000) {
  const deadline = Date.now() + timeout
  let last = null
  while (Date.now() < deadline) {
    const projection = ok(await api('GET', `/conversations/${cid}`), 'projection idle')
    last = projection.studio
    if (!projection.studio.activeGeneration) return projection
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
  throw new Error(`generation did not become idle: ${JSON.stringify(last)}`)
}
async function waitReplyContains(page, text, timeout = 45000) {
  await page.waitForFunction((needle) => {
    const replies = Array.from(document.querySelectorAll('.conv-reply .conv-answer-body'))
    return (replies[replies.length - 1]?.textContent ?? '').includes(needle)
  }, text, { timeout })
}
async function waitPendingCount(page, count, timeout = 30000) {
  await page.waitForFunction((expected) => {
    const buttons = Array.from(document.querySelectorAll('[data-action="inbox"]'))
    return buttons.some((button) => Number(button.getAttribute('data-count') ?? '-1') === expected)
  }, count, { timeout })
}
async function waitPanelSettled(page) {
  await page.waitForFunction(() => {
    const panel = document.querySelector('#panel[open]')
    if (!panel) return false
    const rect = panel.getBoundingClientRect()
    const expectedWidth = Math.min(440, window.innerWidth)
    return Math.abs(rect.x) <= 0.5 && Math.abs(rect.width - expectedWidth) <= 1
  })
}

const root = makeRoot('relay-ui')
const binDir = path.join(root, 'bin')
createFakeOpencodeWrapper(binDir)
const repoDir = makeRepo(root, 'perm-repo')
const shotsDir = path.join(root, 'shots')
fs.mkdirSync(shotsDir, { recursive: true })
const backend = await startTempBackend(root, binDir)
let browser
let context
let page
const pageErrors = []
try {
  const project = ok(await backend.api('POST', '/projects', { code: 'PERM', name: 'Perm Repo', path: repoDir }), 'register project').project
  const oldConv = ok(await backend.api('POST', '/studio/conversations', { title: '旧会话保持询问', projectIds: [project.id] }), 'old conversation').conversation
  const oldCid = oldConv.id
  const oldProjection = ok(await backend.api('GET', `/conversations/${oldCid}`), 'old projection')
  assert.equal(oldProjection.studio.sessionPermission.mode, 'ask')

  browser = await launchBrowser(false)
  context = await browser.newContext({ viewport: { width: 1440, height: 960 } })
  await context.addInitScript(() => {
    window.__e2eNotifications = []
    class FakeNotification {
      static permission = 'granted'
      constructor(title, options) {
        window.__e2eNotifications.push({ title: String(title), body: String(options?.body ?? '') })
        this.title = String(title)
      }
      addEventListener() {}
      close() {}
    }
    window.Notification = FakeNotification
  })
  page = await context.newPage()
  page.setDefaultTimeout(30000)
  page.on('pageerror', (error) => pageErrors.push(String(error)))

  // 1. Settings → 会话权限: default ask -> full_access via UI and persisted.
  await page.goto(`${backend.baseUrl}/#/settings?section=permissions`, { waitUntil: 'domcontentloaded' })
  await page.locator('.studio-perm-default').waitFor({ state: 'visible' })
  await page.locator('.studio-perm-option[data-permission-mode="ask"][aria-checked="true"]').waitFor({ state: 'visible' })
  assert.match(await page.locator('.studio-perm-default').innerText(), /当前生效：询问批准/)
  assert.equal(await page.locator('.studio-perm-option').count(), 4)
  const fullOption = page.locator('.studio-perm-option[data-permission-mode="full_access"]')
  assert.match(await fullOption.innerText(), /高风险/)
  await fullOption.click()
  const confirmation = page.locator('.studio-perm-confirm')
  await confirmation.locator('[data-cancel-permission]:focus').waitFor({ state: 'visible' })
  assert.equal(await fullOption.getAttribute('aria-checked'), 'false')
  assert.equal(ok(await backend.api('GET', '/studio/settings/session-permission'), 'unconfirmed default').defaultSessionPermission.mode, 'ask')
  await page.keyboard.press('Escape')
  await confirmation.waitFor({ state: 'detached' })
  assert.ok(await fullOption.evaluate((node) => node.matches(':focus')), 'cancel must return focus to the triggering option')
  await page.keyboard.press('Space')
  await confirmation.locator('[data-confirm-permission]').click()
  await page.locator('.studio-perm-option[data-permission-mode="full_access"][aria-checked="true"]').waitFor({ state: 'visible' })
  await page.waitForFunction(() => document.querySelector('.studio-perm-default')?.textContent?.includes('当前生效：完全访问'))
  const defaultAfter = ok(await backend.api('GET', '/studio/settings/session-permission'), 'default after ui save').defaultSessionPermission
  assert.equal(defaultAfter.mode, 'full_access')
  await page.screenshot({ path: path.join(shotsDir, '01-settings-default-full-access-dark-1440.png') })
  // Keyboard focus-visible check on a default option.
  await fullOption.focus()
  const optionFocus = await fullOption.evaluate((node) => {
    const style = getComputedStyle(node)
    return { outline: style.outlineStyle, shadow: style.boxShadow, focusVisible: node.matches(':focus-visible') }
  })
  assert.ok(optionFocus.focusVisible || optionFocus.outline !== 'none' || optionFocus.shadow !== 'none', `settings option needs visible focus: ${JSON.stringify(optionFocus)}`)

  // Old conversation keeps ask.
  const oldAfterDefault = ok(await backend.api('GET', `/conversations/${oldCid}`), 'old after default')
  assert.equal(oldAfterDefault.studio.sessionPermission.mode, 'ask')

  // 2. New conversation inherits full_access and executes tools without approval.
  const newConv = ok(await backend.api('POST', '/studio/conversations', { title: '新会话继承完全访问', projectIds: [project.id] }), 'new full conversation').conversation
  const newCid = newConv.id
  const newProjection = ok(await backend.api('GET', `/conversations/${newCid}`), 'new projection')
  assert.equal(newProjection.studio.sessionPermission.mode, 'full_access')
  await page.goto(`${backend.baseUrl}/#/conversations/${newCid}`, { waitUntil: 'domcontentloaded' })
  await page.locator('#doc').waitFor({ state: 'visible' })
  await page.waitForFunction(() => document.querySelector('.conv-perm-chip')?.getAttribute('data-permission-mode') === 'full_access')
  assert.ok(await page.locator('.conv-perm-chip').evaluate((node) => node.classList.contains('is-full')))
  const autoSpaceName = `默认完全访问空间-${Date.now().toString(36)}`
  await sendPrompt(page, `创建空间\n${planLine([{ name: 'create_space', arguments: { name: autoSpaceName } }])}`)
  await waitReplyContains(page, 'E2E_DONE')
  await waitGenerationIdle(backend.api, newCid)
  await page.waitForFunction(() => document.querySelectorAll('.conv-toolcall[data-tool-state="completed"]').length >= 1)
  assert.equal(await page.locator('.conv-toolcall[data-tool-state="awaiting_approval"]').count(), 0, 'full_access default must not require approval')
  const spaces = ok(await backend.api('GET', '/studio/spaces'), 'spaces').items
  assert.ok(spaces.some((space) => space.name === autoSpaceName), 'new default full_access conversation must create the space')
  const newAfter = ok(await backend.api('GET', `/conversations/${newCid}`), 'new after auto')
  const autoTool = newAfter.items.find((item) => item.sourceType === 'studio_tool')
  assert.equal(autoTool.payload.decision, 'auto')
  assert.equal(newAfter.studio.sessionPermission.mode, 'full_access')

  // 3. Set default back to ask; existing conversations keep their own modes.
  await page.goto(`${backend.baseUrl}/#/settings?section=permissions`, { waitUntil: 'domcontentloaded' })
  await page.locator('.studio-perm-option[data-permission-mode="full_access"][aria-checked="true"]').waitFor({ state: 'visible' })
  await page.locator('.studio-perm-option[data-permission-mode="ask"]').click()
  await page.locator('.studio-perm-option[data-permission-mode="ask"][aria-checked="true"]').waitFor({ state: 'visible' })
  assert.ok(await page.locator('.studio-perm-option[data-permission-mode="ask"]').evaluate((node) => node.matches(':focus')), 'saving must keep the selected permission focused')
  assert.equal(ok(await backend.api('GET', '/studio/settings/session-permission'), 'default ask').defaultSessionPermission.mode, 'ask')
  assert.equal(ok(await backend.api('GET', `/conversations/${newCid}`), 'new keeps full').studio.sessionPermission.mode, 'full_access')
  assert.equal(ok(await backend.api('GET', `/conversations/${oldCid}`), 'old keeps ask').studio.sessionPermission.mode, 'ask')
  const askConv = ok(await backend.api('POST', '/studio/conversations', { title: '默认改回询问', projectIds: [project.id] }), 'ask conv').conversation
  assert.equal(ok(await backend.api('GET', `/conversations/${askConv.id}`), 'ask conv projection').studio.sessionPermission.mode, 'ask')

  // 4. Pending approval item triggers global count, desktop notification and panel card.
  await page.goto(`${backend.baseUrl}/#/conversations/${oldCid}`, { waitUntil: 'domcontentloaded' })
  await page.locator('#doc').waitFor({ state: 'visible' })
  await page.locator('.conv-perm-chip[data-permission-mode="ask"]').waitFor({ state: 'visible' })
  await page.evaluate(() => {
    window.__e2eNotifications = []
    document.hasFocus = () => false
  })
  const approvedFile = 'pending-panel-approved.txt'
  await sendPrompt(page, `请创建文件\n${planLine([{ name: 'create_entry', arguments: { projectId: project.id, path: approvedFile, kind: 'file', content: 'approved from global panel' } }])}`)
  await page.locator('.conv-toolcall[data-tool-state="awaiting_approval"]').waitFor({ state: 'visible', timeout: 30000 })
  await waitPendingCount(page, 1)
  await page.waitForFunction(() => window.__e2eNotifications.some((entry) => entry.title.includes('AI 工具等待批准')), null, { timeout: 15000 })
  const notices = await page.evaluate(() => window.__e2eNotifications)
  const toolNotice = notices.find((entry) => entry.title.includes('AI 工具等待批准'))
  assert.match(toolNotice.title, /旧会话保持询问/)
  assert.match(toolNotice.body, /新建文件或目录/)
  assert.match(toolNotice.body, /pending-panel-approved\.txt/)
  await page.waitForFunction(() => document.title.startsWith('● '), null, { timeout: 5000 })
  assert.equal(fs.existsSync(path.join(repoDir, approvedFile)), false)

  // Open the global Pending panel while on the conversation; approve directly.
  await page.locator('[data-action="inbox"]:visible').first().click()
  const panel = page.locator('dialog#panel[open]')
  await panel.waitFor({ state: 'visible' })
  await waitPanelSettled(page)
  const card = panel.locator('.studio-approval-card').first()
  await card.waitFor({ state: 'visible' })
  const cardText = await card.innerText()
  assert.match(cardText, /新建文件或目录/)
  assert.match(cardText, /旧会话保持询问/)
  assert.match(cardText, /pending-panel-approved\.txt/)
  assert.match(await card.locator('.approval-file-preview').innerText(), /PERM.*创建文件.*pending-panel-approved\.txt/)
  assert.match(cardText, /编辑/)
  assert.match(cardText, /询问批准/)
  assert.ok(await card.locator('.btn.primary', { hasText: '批准一次' }).isVisible())
  assert.ok(await card.locator('.studio-approval-deny', { hasText: '拒绝' }).isVisible())
  await page.screenshot({ path: path.join(shotsDir, '02-pending-panel-card-dark-1440.png') })
  const originalCard = await card.boundingBox()
  await card.locator('.btn.primary').dblclick()
  await card.waitFor({ state: 'detached', timeout: 30000 })
  const receipt = panel.locator('.studio-approval-receipt')
  assert.match(await receipt.locator('[data-decision="approve"]').innerText(), /已批准一次/)
  const settledCard = await receipt.boundingBox()
  assert.ok(Math.abs(originalCard.y - settledCard.y) < 2 && settledCard.height >= originalCard.height - 1, 'the approval receipt must hold the card position')
  await waitPendingCount(page, 0)
  await page.keyboard.press('Escape')
  await panel.waitFor({ state: 'detached' })
  const approvedProjection = await waitGenerationIdle(backend.api, oldCid)
  assert.equal(fs.existsSync(path.join(repoDir, approvedFile)), true, 'panel approval must execute the tool')
  assert.match(fs.readFileSync(path.join(repoDir, approvedFile), 'utf8'), /approved from global panel/)
  const approvedTool = approvedProjection.items.find((item) => item.sourceType === 'studio_tool' && item.payload?.name === 'create_entry')
  assert.equal(approvedTool.payload.state, 'completed')
  assert.equal(approvedTool.payload.decision, 'approved')
  await waitReplyContains(page, '[create_entry] OK')

  // 5. Deny from the global panel while the conversation is not the active page.
  const deniedFile = 'pending-panel-denied.txt'
  await page.evaluate(() => { window.__e2eNotifications = [] })
  await sendPrompt(page, `请创建文件\n${planLine([{ name: 'create_entry', arguments: { projectId: project.id, path: deniedFile, kind: 'file', content: 'must not exist' } }])}`)
  await page.locator('.conv-toolcall[data-tool-state="awaiting_approval"]').last().waitFor({ state: 'visible', timeout: 30000 })
  await waitPendingCount(page, 1)
  // Navigate to another conversation; SSE must keep the global pending count populated.
  await page.goto(`${backend.baseUrl}/#/conversations/${newCid}`, { waitUntil: 'domcontentloaded' })
  await page.locator('#doc').waitFor({ state: 'visible' })
  await waitPendingCount(page, 1)
  await page.locator('[data-action="inbox"]:visible').first().click()
  await panel.waitFor({ state: 'visible' })
  await waitPanelSettled(page)
  const denyCard = panel.locator('.studio-approval-card').first()
  await denyCard.waitFor({ state: 'visible' })
  assert.match(await denyCard.innerText(), /pending-panel-denied\.txt/)
  const deniedCallId = await denyCard.getAttribute('data-call-id')
  await denyCard.locator('.studio-approval-open').click()
  await page.locator(`.conv-toolcall[data-call-id="${deniedCallId}"] .conv-toolcall-title:focus`).waitFor({ state: 'visible' })
  await page.goto(`${backend.baseUrl}/#/conversations/${newCid}`, { waitUntil: 'domcontentloaded' })
  await page.locator('[data-action="inbox"]:visible').first().click()
  await waitPanelSettled(page)
  await page.route('**/studio/tool-approvals/*/decision', (route) => route.fulfill({
    status: 503,
    json: { error: { code: 'SERVICE_UNAVAILABLE', message: '临时不可用' } },
  }), { times: 1 })
  await denyCard.locator('.studio-approval-deny').click()
  await denyCard.locator('.studio-approval-error').waitFor({ state: 'visible' })
  assert.match(await denyCard.innerText(), /未能提交对「新建文件或目录」的拒绝/)
  assert.equal(await denyCard.getAttribute('data-call-id'), deniedCallId)
  await denyCard.locator('.studio-approval-deny').click()
  await denyCard.waitFor({ state: 'detached', timeout: 30000 })
  assert.match(await receipt.locator('[data-decision="deny"]').innerText(), /已拒绝/)
  await waitPendingCount(page, 0)
  await page.keyboard.press('Escape')
  await panel.waitFor({ state: 'detached' })
  const deniedProjection = await waitGenerationIdle(backend.api, oldCid)
  assert.equal(fs.existsSync(path.join(repoDir, deniedFile)), false, 'panel deny must not execute the tool')
  const deniedTool = deniedProjection.items.filter((item) => item.sourceType === 'studio_tool' && item.payload?.name === 'create_entry').at(-1)
  assert.equal(deniedTool.payload.state, 'denied')
  assert.equal(deniedTool.payload.decision, 'denied')

  // 6. 390px light/dark: settings default page, pending card and panel fit; pending survives reload.
  const narrowPendingFile = 'pending-panel-390.txt'
  await page.goto(`${backend.baseUrl}/#/conversations/${oldCid}`, { waitUntil: 'domcontentloaded' })
  await page.locator('#doc').waitFor({ state: 'visible' })
  await sendPrompt(page, `请创建文件\n${planLine([{ name: 'create_entry', arguments: { projectId: project.id, path: narrowPendingFile, kind: 'file', content: 'narrow pending' } }])}`)
  await page.locator('.conv-toolcall[data-tool-state="awaiting_approval"]').last().waitFor({ state: 'visible', timeout: 30000 })
  await waitPendingCount(page, 1)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.evaluate(() => localStorage.setItem('matrix.studio.themeChoice', 'light'))
  await page.goto(`${backend.baseUrl}/#/settings?section=permissions`, { waitUntil: 'domcontentloaded' })
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.locator('#prefContent').waitFor({ state: 'visible' })
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'light')
  await page.locator('.studio-perm-options').waitFor({ state: 'visible' })
  assert.equal(await page.locator('#prefContent').evaluate((node) => node.scrollWidth <= node.clientWidth + 1), true)
  await page.screenshot({ path: path.join(shotsDir, '03-settings-default-light-390.png') })
  await page.keyboard.press('Escape')
  await page.locator('.preferences').waitFor({ state: 'detached' })
  await waitPendingCount(page, 1)
  await page.keyboard.press('Control+I')
  await panel.waitFor({ state: 'visible' })
  await waitPanelSettled(page)
  const narrowCard = panel.locator('.studio-approval-card').first()
  await narrowCard.waitFor({ state: 'visible' })
  assert.match(await narrowCard.innerText(), /pending-panel-390\.txt/)
  const narrowBox = await narrowCard.boundingBox()
  assert.ok(
    narrowBox && narrowBox.x >= -1 && narrowBox.x + narrowBox.width <= 391,
    `pending approval card must fit 390px: ${JSON.stringify(narrowBox)}`,
  )
  const actionsBox = await narrowCard.locator('.studio-approval-actions').boundingBox()
  assert.ok(
    actionsBox && actionsBox.x >= -1 && actionsBox.x + actionsBox.width <= 391,
    `pending approval actions must fit 390px: ${JSON.stringify(actionsBox)}`,
  )
  assert.equal(await panel.locator('.modal-body').evaluate((node) => node.scrollWidth <= node.clientWidth + 1), true)
  await page.screenshot({ path: path.join(shotsDir, '04-pending-panel-light-390.png') })
  await page.keyboard.press('Escape')
  await panel.waitFor({ state: 'detached' })

  // Dark theme at 390 with the pending item still present.
  await page.evaluate(() => localStorage.setItem('matrix.studio.themeChoice', 'dark'))
  await page.goto(`${backend.baseUrl}/#/settings?section=permissions`, { waitUntil: 'domcontentloaded' })
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.locator('#prefContent').waitFor({ state: 'visible' })
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark')
  await waitPendingCount(page, 1)
  await page.locator('.studio-perm-options').waitFor({ state: 'visible' })
  await page.screenshot({ path: path.join(shotsDir, '05-settings-default-dark-390.png') })
  await page.keyboard.press('Escape')
  await page.locator('.preferences').waitFor({ state: 'detached' })
  await waitPendingCount(page, 1)
  await page.keyboard.press('Control+I')
  await panel.waitFor({ state: 'visible' })
  await waitPanelSettled(page)
  const darkCard = panel.locator('.studio-approval-card').first()
  await darkCard.waitFor({ state: 'visible' })
  await page.screenshot({ path: path.join(shotsDir, '06-pending-panel-dark-390.png') })
  // Keyboard focus visible on approve button, then approve to clean up.
  await darkCard.locator('.btn.primary').evaluate((node) => node.focus({ focusVisible: true }))
  const approveFocus = await darkCard.locator('.btn.primary').evaluate((node) => {
    const style = getComputedStyle(node)
    return { outline: style.outlineStyle, shadow: style.boxShadow, focusVisible: node.matches(':focus-visible') }
  })
  assert.ok(approveFocus.focusVisible || approveFocus.outline !== 'none' || approveFocus.shadow !== 'none', `pending approve focus missing: ${JSON.stringify(approveFocus)}`)
  await darkCard.locator('.btn.primary').click()
  await darkCard.waitFor({ state: 'detached', timeout: 30000 })
  await waitPendingCount(page, 0)
  await page.keyboard.press('Escape')
  await panel.waitFor({ state: 'detached' })
  await waitGenerationIdle(backend.api, oldCid)
  assert.equal(fs.existsSync(path.join(repoDir, narrowPendingFile)), true, 'narrow panel approval must execute')

  // Reduced motion: settings card transitions and panel spinner animations are disabled.
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.goto(`${backend.baseUrl}/#/settings?section=permissions`, { waitUntil: 'domcontentloaded' })
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.locator('#prefContent').waitFor({ state: 'visible' })
  await page.locator('.studio-perm-options').waitFor({ state: 'visible' })
  const motion = await page.evaluate(() => {
    const option = document.querySelector('.studio-perm-option')
    const style = option ? getComputedStyle(option) : null
    return { transition: style?.transitionDuration ?? '', animation: style?.animationDuration ?? '' }
  })
  assert.ok(motion.transition === '0s' || motion.transition === '1e-05s' || motion.transition === '0.00001s' || motion.animation === '0s', `reduced motion should disable settings animations: ${JSON.stringify(motion)}`)

  assert.deepEqual(pageErrors, [], `page errors: ${pageErrors.join('\n')}`)
  console.log('STUDIO PERMISSION SETTINGS E2E PASS', JSON.stringify({ oldCid, newCid, askCid: askConv.id, shotsDir }))
} catch (error) {
  console.error('STUDIO PERMISSION SETTINGS E2E FAIL', error)
  try {
    console.error('backend log tail:', fs.readFileSync(backend.logs, 'utf8').slice(-4000))
    if (page) {
      console.error('url:', page.url())
      console.error('body text:', (await page.locator('body').innerText()).slice(-4000))
      await page.screenshot({ path: path.join(shotsDir, 'failure.png') }).catch(() => {})
    }
  } catch {}
  process.exitCode = 1
} finally {
  await browser?.close().catch(() => {})
  stopBackend(backend.child)
}
