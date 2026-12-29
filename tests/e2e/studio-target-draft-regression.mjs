// Browser regression for Studio draft recovery and target persistence/identity.
// Run after building frontend (or set RELAY_WEB_DIR to an isolated build):
//   node tests/e2e/studio-target-draft-regression.mjs
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fakeCommands, isolatedEnv } from '../ui/lib/harness.mjs'

const repoRoot = fileURLToPath(new URL('../../', import.meta.url))
const serverEntry = resolve(process.env.RELAY_SERVER_ENTRY || join(repoRoot, 'backend', 'dist', 'server.js'))
const webDir = resolve(process.env.RELAY_WEB_DIR || join(repoRoot, 'frontend', 'dist'))
assert.ok(existsSync(serverEntry), `missing backend build: ${serverEntry}`)
assert.ok(existsSync(join(webDir, 'index.html')), `missing frontend build: ${webDir}`)

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
const freePort = () =>
  new Promise((resolvePort, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolvePort(port))
    })
  })
async function waitFor(fn, what, timeout = 20000, interval = 120) {
  const deadline = Date.now() + timeout
  let last
  while (Date.now() < deadline) {
    try {
      const value = await fn()
      if (value) return value
      last = value
    } catch (error) {
      last = error
    }
    await sleep(interval)
  }
  throw new Error(`Timed out waiting for ${what}: ${last instanceof Error ? last.message : JSON.stringify(last)}`)
}

const scratchParent = resolve(process.env.RELAY_TEST_ROOT || tmpdir())
mkdirSync(scratchParent, { recursive: true })
const root = mkdtempSync(join(scratchParent, 'relay-studio-target-draft-'))
const port = await freePort()
const baseUrl = `http://127.0.0.1:${port}`
const apiUrl = `${baseUrl}/api/v1`
mkdirSync(join(root, 'data', 'worktrees'), { recursive: true })
// Isolated env plus scratch fixture wrappers keep target detection deterministic:
// this regression never sends to Go/cloud or invokes a real local CLI.
const logs = join(root, 'backend.log')
let child
let browser
let page
let pageErrors = []
let consoleErrors = []
let httpErrors = []

async function api(method, path, body) {
  const response = await fetch(`${apiUrl}${path}`, {
    method,
    headers: {
      accept: 'application/json',
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(['POST', 'PATCH', 'DELETE'].includes(method)
        ? { 'Idempotency-Key': `reg-${Date.now()}-${Math.random().toString(36).slice(2)}` }
        : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  const text = await response.text()
  let payload
  try { payload = JSON.parse(text) } catch { payload = text }
  return { status: response.status, ok: response.ok, body: payload, data: payload?.data }
}

try {
  child = spawn(process.execPath, [serverEntry], {
    cwd: repoRoot,
    detached: process.platform !== 'win32',
    windowsHide: true,
    env: {
      ...isolatedEnv(root),
      ...fakeCommands(root),
      RELAY_HOST: '127.0.0.1',
      RELAY_PORT: String(port),
      RELAY_DATA_DIR: join(root, 'data'),
      RELAY_WORKTREES_ROOT: join(root, 'data', 'worktrees'),
      RELAY_ALLOWED_WORKTREE_ROOTS: join(root, 'data', 'worktrees'),
      RELAY_WEB_DIR: webDir,
      RELAY_PROBE_ON_START: 'false',
      RELAY_PROBE_INTERVAL_SEC: '0',
      RELAY_COORDINATOR: 'off',
      RELAY_AUTH_TOKEN: '',
      // This regression exercises the demo/collaboration fixtures and must not
      // let the production default Magpie HTTP model take over the fresh draft.
      RELAY_STUDIO_DEMO_CATALOG: '1',
    },
    stdio: ['ignore', 'ignore', 'ignore'],
  })
  await waitFor(async () => {
    const health = await fetch(`${apiUrl}/config`).catch(() => null)
    return Boolean(health?.ok)
  }, 'isolated backend')

  const makeRepo = (name) => {
    const repo = join(root, 'repos', name)
    mkdirSync(repo, { recursive: true })
    writeFileSync(join(repo, 'README.md'), `# ${name}\n`)
    const gitEnv = isolatedEnv(root)
    const git = (...args) => execFileSync('git', args, { cwd: repo, env: gitEnv, stdio: 'pipe' })
    git('init', '-q', '-b', 'main')
    git('config', 'user.name', 'Relay Test')
    git('config', 'user.email', 'relay-test@example.test')
    git('add', '.')
    git('commit', '-q', '-m', 'init')
    return repo
  }
  const registeredProjects = []
  for (const [code, name, dir] of [
    ['VERIFYA', '验证甲仓', 'alpha'],
    ['VERIFYB', '验证乙仓', 'beta'],
  ]) {
    const path = makeRepo(dir)
    const created = await api('POST', '/projects', { code, name, path })
    assert.ok(created.ok, `register ${code} failed: ${JSON.stringify(created.body).slice(0, 400)}`)
  }
  {
    const listed = await api('GET', '/projects')
    assert.ok(listed.ok, 'list projects failed')
    const byCode = new Map(listed.data.items.map((project) => [project.code, project]))
    assert.ok(byCode.get('VERIFYA') && byCode.get('VERIFYB'))
    registeredProjects.push(byCode.get('VERIFYA'), byCode.get('VERIFYB'))
  }
  const [projectA, projectB] = registeredProjects

  const require = createRequire(join(repoRoot, 'frontend', 'package.json'))
  const { chromium } = require('playwright')
  browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
  })
  const context = await browser.newContext({
    baseURL: baseUrl,
    viewport: { width: 1440, height: 900 },
    locale: 'zh-CN',
    reducedMotion: 'reduce',
  })
  page = await context.newPage()
  page.setDefaultTimeout(20000)
  page.on('pageerror', (error) => pageErrors.push(String(error)))
  page.on('console', (message) => {
    if (message.type() === 'error' && !/Failed to load resource/i.test(message.text())) {
      consoleErrors.push(message.text())
    }
  })
  page.on('response', (response) => {
    if (response.status() >= 400) httpErrors.push(`${response.request().method()} ${new URL(response.url()).pathname} ${response.status()}`)
  })

  await page.goto('/#/conversations', { waitUntil: 'domcontentloaded' })
  await page.locator('#bar').waitFor({ state: 'visible' })
  await page.locator('.new-thread').waitFor({ state: 'visible' })

  // 1. Fresh draft tab survives reload and keeps its body.
  const freshDraft = 'FRESH-DRAFT-7C2E 草稿恢复回归（未发送）'
  await page.locator('#message').fill(freshDraft)
  await page.waitForTimeout(250)
  const storedBefore = await page.evaluate(() => JSON.parse(localStorage.getItem('relay.studio.ui.drafts.v2') || '{}'))
  assert.ok(Object.values(storedBefore).some((entry) => entry?.body === freshDraft), 'draft body persisted')
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.locator('#bar').waitFor({ state: 'visible' })
  await page.locator('.new-thread').waitFor({ state: 'visible' })
  assert.equal(await page.locator('#message').inputValue(), freshDraft, 'draft restored after reload')
  assert.ok(!(await page.locator('.new-thread .recipient').first().getAttribute('aria-label'))?.includes('DeepSeek V4.1 Flash'), 'fresh draft must not inherit another conversation target')

  // 2. Matrix /team is real collaboration, not demo; explicit target survives send and reload.
  await page.locator('.new-thread .recipient').first().click()
  const picker = page.locator('.conv-pop--recipient')
  await picker.waitFor({ state: 'visible' })
  await picker.locator('input[type="search"]').fill('Matrix')
  const matrixRow = picker.locator('.conv-recipient-row').filter({ hasText: 'Matrix' }).first()
  await matrixRow.waitFor({ state: 'visible' })
  assert.notEqual(await matrixRow.getAttribute('data-source'), 'demo')
  const matrixRowText = (await matrixRow.innerText()).trim()
  assert.ok(!matrixRowText.includes('演示'), `Matrix mislabeled demo: ${matrixRowText}`)
  assert.ok(/工程任务/.test(matrixRowText), `Matrix routes not shown: ${matrixRowText}`)
  await matrixRow.click()
  await picker.waitFor({ state: 'hidden' })
  const matrixBadge = page.locator('.new-thread .conv-recipient .conv-source-badge').first()
  await matrixBadge.waitFor({ state: 'visible' })
  assert.equal(await matrixBadge.getAttribute('data-source'), 'real')
  assert.ok(!(await matrixBadge.innerText()).includes('演示'))
  assert.equal(await page.locator('.new-thread .conv-source-banner').count(), 0)
  // Replace the restored draft body with a quick fixture-routed collaboration reply.
  await page.locator('#message').fill('请给出分工建议')
  await page.locator('.conv-sendbar .send').click()
  await page.waitForURL(/#\/conversations\/CNV-/, { timeout: 20000 })
  const conversationId = new URL(page.url()).hash.split('/').pop()
  await page.locator('.conv-reply').first().waitFor({ state: 'visible', timeout: 20000 })
  await waitFor(async () => (await page.locator('.conv-recipient').first().getAttribute('aria-label'))?.includes('Matrix'), 'Matrix target stays after first send')
  assert.equal(
    await page.locator('.conv-recipient .conv-source-badge').first().getAttribute('data-source'),
    'real',
  )
  assert.equal(await page.locator('.conv-source-banner:not(.conv-source-banner--unavailable)').count(), 0)
  const draftsAfterSend = await page.evaluate(() => JSON.parse(localStorage.getItem('relay.studio.ui.drafts.v2') || '{}'))
  assert.ok(draftsAfterSend[conversationId]?.targetKey?.startsWith('team:matrix:'), 'sent target carried to new conversation draft')

  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.locator('#bar').waitFor({ state: 'visible' })
  await page.locator('#doc').waitFor({ state: 'visible' })
  await page.locator('.conv-reply').first().waitFor({ state: 'visible' })
  await waitFor(async () => (await page.locator('.conv-recipient').first().getAttribute('aria-label'))?.includes('Matrix'), 'Matrix target restored after reload')
  assert.equal(
    await page.locator('.conv-recipient .conv-source-badge').first().getAttribute('data-source'),
    'real',
  )
  assert.equal(await page.locator('.conv-source-banner:not(.conv-source-banner--unavailable)').count(), 0)

  // 3. New draft after a real collaboration conversation does not inherit its target.
  await page.locator('#bar button[aria-label="新建会话标签"], #hNav .create[data-action="new"]').first().click()
  await page.locator('.new-thread').waitFor({ state: 'visible' })
  const newDraftAria = await page.locator('.new-thread .recipient').first().getAttribute('aria-label')
  assert.ok(!newDraftAria?.includes('Matrix'), `new draft inherited another conversation target: ${newDraftAria}`)
  assert.equal(
    await page.locator('.new-thread .conv-recipient .conv-source-badge').first().getAttribute('data-source'),
    'demo',
  )

  // 4. Pi/DSH engines are task-capable tools, not demo targets in the picker.
  await page.locator('.new-thread .recipient').first().click()
  await picker.waitFor({ state: 'visible' })
  await picker.locator('input[type="search"]').fill('Pi')
  const piRow = picker.locator('.conv-recipient-row').filter({ hasText: 'Pi' }).first()
  await piRow.waitFor({ state: 'visible' })
  assert.notEqual(await piRow.getAttribute('data-source'), 'demo')
  const piRowText = (await piRow.innerText()).trim()
  assert.ok(!piRowText.includes('演示'), `Pi engine mislabeled demo: ${piRowText}`)
  assert.ok(/工程任务/.test(piRowText), `Pi routes not shown: ${piRowText}`)
  await page.keyboard.press('Escape')

  // 5. Multiple content draft tabs all survive a reload while a conversation
  //    deep link is active; none of them may be dropped or become unreachable.
  const multiOne = 'MULTI-DRAFT-ONE-7C2E 第一个草稿'
  const multiTwo = 'MULTI-DRAFT-TWO-8D3F 第二个草稿'
  await page.locator('#message').fill(multiOne)
  await page.locator('#bar button[aria-label="新建会话标签"], #hNav .create[data-action="new"]').first().click()
  await page.locator('.new-thread').waitFor({ state: 'visible' })
  await page.locator('#message').fill(multiTwo)
  await page.waitForTimeout(250)
  await page.locator(`#bar [data-action="tab"][data-name="${conversationId}"]`).click()
  await waitFor(async () => page.url().includes(`#/conversations/${conversationId}`), 'conversation tab active before reload')
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.locator('#bar').waitFor({ state: 'visible' })
  await page.locator('#doc').waitFor({ state: 'visible' })
  const restoredTabs = await page.locator('#bar .title-tabs [data-action="tab"]').evaluateAll((nodes) =>
    nodes.map((node) => ({ name: node.getAttribute('data-name'), title: node.getAttribute('title') || '' })),
  )
  const draftTabs = restoredTabs.filter((tab) => tab.name?.startsWith('draft:'))
  assert.equal(draftTabs.length, 2, `expected both content drafts as tabs, got ${JSON.stringify(restoredTabs)}`)
  assert.ok(draftTabs.some((tab) => tab.title.includes('MULTI-DRAFT-ONE-7C2E')), JSON.stringify(draftTabs))
  assert.ok(draftTabs.some((tab) => tab.title.includes('MULTI-DRAFT-TWO-8D3F')), JSON.stringify(draftTabs))
  assert.ok(restoredTabs.some((tab) => tab.name === conversationId), 'conversation tab remains restored')
  const oneTab = draftTabs.find((tab) => tab.title.includes('MULTI-DRAFT-ONE-7C2E'))
  const twoTab = draftTabs.find((tab) => tab.title.includes('MULTI-DRAFT-TWO-8D3F'))
  await page.locator(`#bar [data-action="tab"][data-name="${oneTab.name}"]`).click()
  await page.locator('.new-thread').waitFor({ state: 'visible' })
  assert.equal(await page.locator('#message').inputValue(), multiOne, 'first restored draft tab opens with its body')
  await page.locator(`#bar [data-action="tab"][data-name="${twoTab.name}"]`).click()
  await page.locator('.new-thread').waitFor({ state: 'visible' })
  assert.equal(await page.locator('#message').inputValue(), multiTwo, 'second restored draft tab opens with its body')

  // 6. Remembered direct-Go preference: new empty drafts only; explicit switch
  //    clears it; existing drafts/conversations and disabled models stay intact.
  const PREFS_KEY = 'relay.studio.ui.prefs.v2'
  const readPrefs = () => page.evaluate((key) => JSON.parse(localStorage.getItem(key) || '{}'), PREFS_KEY)
  const openNewDraft = async () => {
    await page.locator('#bar [data-action="new-tab"]').click()
    await page.locator('.new-thread').waitFor({ state: 'visible' })
  }
  const pickTarget = async (query, rowText) => {
    await page.locator('.new-thread .recipient').first().click()
    await picker.waitFor({ state: 'visible' })
    await picker.locator('input[type="search"]').fill(query)
    const row = picker.locator('.conv-recipient-row').filter({ hasText: rowText }).first()
    await row.waitFor({ state: 'visible' })
    await row.click()
    await picker.waitFor({ state: 'hidden' })
  }
  await openNewDraft()
  await pickTarget('DeepSeek V4.1 Flash', 'DeepSeek V4.1 Flash')
  assert.ok((await page.locator('.new-thread .recipient').first().getAttribute('aria-label'))?.includes('DeepSeek V4.1 Flash'))
  assert.equal((await readPrefs()).openCodeGoPreferred, true, 'explicit direct-Go pick remembered')

  // Brand-new empty draft gets the remembered direct-Go target.
  await openNewDraft()
  assert.ok(
    (await page.locator('.new-thread .recipient').first().getAttribute('aria-label'))?.includes('DeepSeek V4.1 Flash'),
    'new empty draft should use remembered direct-Go target',
  )
  const goBadge = page.locator('.new-thread .conv-recipient .conv-source-badge[data-source="opencode-go"]')
  await goBadge.waitFor({ state: 'visible' })
  assert.match((await goBadge.getAttribute('title')) ?? '', /OpenCode Go/)
  assert.equal(await page.locator('.new-thread .conv-source-banner').count(), 0)

  // Existing content draft and historical conversation are not overridden.
  await page.locator(`#bar [data-action="tab"][data-name="${oneTab.name}"]`).click()
  await page.locator('.new-thread').waitFor({ state: 'visible' })
  const existingDraftAria = await page.locator('.new-thread .recipient').first().getAttribute('aria-label')
  assert.ok(!existingDraftAria?.includes('DeepSeek V4.1 Flash'), `existing draft target overwritten: ${existingDraftAria}`)
  assert.equal(await page.locator('#message').inputValue(), multiOne)
  assert.equal((await readPrefs()).openCodeGoPreferred, true, 'viewing existing draft must not clear remembered preference')
  await page.locator(`#bar [data-action="tab"][data-name="${conversationId}"]`).click()
  await page.locator('#doc').waitFor({ state: 'visible' })
  await waitFor(async () => (await page.locator('.conv-recipient').first().getAttribute('aria-label'))?.includes('Matrix'), 'historical conversation target intact')
  await openNewDraft()
  assert.ok(
    (await page.locator('.new-thread .recipient').first().getAttribute('aria-label'))?.includes('DeepSeek V4.1 Flash'),
    'new draft after viewing conversation still uses remembered direct-Go target',
  )

  // Explicitly switching to another object clears the preference.
  await pickTarget('图文对话', '图文对话')
  assert.ok((await page.locator('.new-thread .recipient').first().getAttribute('aria-label'))?.includes('图文对话'))
  assert.equal((await readPrefs()).openCodeGoPreferred, false, 'explicit switch to another target clears preference')
  await openNewDraft()
  const afterClearAria = await page.locator('.new-thread .recipient').first().getAttribute('aria-label')
  assert.ok(!afterClearAria?.includes('DeepSeek V4.1 Flash'), `preference not cleared for new draft: ${afterClearAria}`)
  assert.equal(
    await page.locator('.new-thread .conv-recipient .conv-source-badge').first().getAttribute('data-source'),
    'demo',
  )

  // Disabled Go target must not be selected into new drafts or silently replace
  // an existing draft that explicitly targeted it.
  await pickTarget('DeepSeek V4.1 Flash', 'DeepSeek V4.1 Flash')
  const keepDraft = 'GO-PREF-DISABLED-KEEP-4R8M 保留草稿'
  await page.locator('#message').fill(keepDraft)
  assert.equal((await readPrefs()).openCodeGoPreferred, true)
  const goModel = (await api('GET', '/studio/models')).data.items.find((model) => model.id === 'mdl-opencode-go-deepseek-v41-flash')
  assert.ok(goModel, 'Go model listed with deterministic CLI stub')
  const disabled = await api('PATCH', `/studio/models/${encodeURIComponent(goModel.id)}`, {
    expectedVersion: goModel.version,
    enabled: false,
  })
  assert.ok(disabled.ok, `disable Go failed: ${JSON.stringify(disabled.body).slice(0, 400)}`)
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.locator('#bar').waitFor({ state: 'visible' })
  await page.locator('.new-thread').waitFor({ state: 'visible' })
  await page.waitForTimeout(400)
  assert.equal(await page.locator('#message').inputValue(), keepDraft, 'existing draft body preserved when target disabled')
  assert.equal(await page.locator('.conv-source-banner').first().getAttribute('data-source'), 'unavailable')
  assert.match(await page.locator('.conv-source-banner').first().innerText(), /已停用或不可用/)
  assert.equal(await page.locator('.conv-sendbar .send').isDisabled(), true)
  await openNewDraft()
  const disabledNewAria = await page.locator('.new-thread .recipient').first().getAttribute('aria-label')
  const disabledNewText = await page.locator('.new-thread').innerText()
  assert.ok(!disabledNewAria?.includes('DeepSeek V4.1 Flash'), `disabled Go selected in new draft: ${disabledNewAria}`)
  assert.equal(await page.locator('.new-thread').getByRole('button', { name: /^选择 DeepSeek V4\.1 Flash$/ }).count(), 0)
  assert.ok(!disabledNewText.includes('DeepSeek V4.1 Flash'), 'disabled Go must not be offered as quick action')

  // 7. D18 project scope restore:
  //    - first send from a draft carries its explicit turn projectIds;
  //    - refresh / fresh browser restores the conversation's explicit valid
  //      member scope from history, never silently expanding to all members;
  //    - an existing draft that explicitly has no projects stays empty.
  const waitUserItemByBody = async (conversationIdToCheck, bodyText) =>
    waitFor(async () => {
      const view = await api('GET', `/conversations/${conversationIdToCheck}`)
      if (!view.ok) return null
      return (
        (view.data.items ?? []).find(
          (item) =>
            (item.sourceType === 'studio_user' || item.sourceType === 'user_input') &&
            item.body === bodyText,
        ) ?? null
      )
    }, `user item ${bodyText.slice(0, 24)}`, 15000, 150)

  const openProjectMenu = async () => {
    await page.locator('.conv-repo-pick').click()
    const pop = page.locator('.conv-pop--project')
    await pop.waitFor({ state: 'visible' })
    return pop
  }
  const projectChecked = async (pop, code) =>
    (await pop.locator('.conv-pop-item--project').filter({ hasText: code }).first().getAttribute('aria-checked')) === 'true'
  const cancelProjectMenu = async (pop) => {
    await pop.locator('.conv-repo-cancel').click()
    await pop.waitFor({ state: 'hidden' })
  }

  // 7a. First send from draft -> conversation carries selected project A only.
  await openNewDraft()
  let pop7 = await openProjectMenu()
  const itemA = pop7.locator('.conv-pop-item--project').filter({ hasText: 'VERIFYA' }).first()
  await itemA.waitFor({ state: 'visible' })
  if ((await itemA.getAttribute('aria-checked')) === 'false') await itemA.click()
  assert.equal(await projectChecked(pop7, 'VERIFYA'), true)
  assert.equal(await projectChecked(pop7, 'VERIFYB'), false)
  await pop7.locator('.conv-repo-apply').click()
  await pop7.waitFor({ state: 'hidden' })
  const firstProjectBody = 'PROJECT-SCOPE-FIRST-TURN-5K2P'
  await page.locator('#message').fill(firstProjectBody)
  await page.locator('.conv-sendbar .send').click()
  await waitFor(async () => /#\/conversations\/CNV-/.test(page.url()), 'project conversation created')
  const projectConversationId = new URL(page.url()).hash.split('?')[0].split('/').pop()
  await page.locator('.conv-reply').first().waitFor({ state: 'visible', timeout: 20000 })
  const firstProjectUser = await waitUserItemByBody(projectConversationId, firstProjectBody)
  assert.deepEqual(firstProjectUser.payload.projectIds, [projectA.id])
  const carriedProjectDrafts = await page.evaluate(() => JSON.parse(localStorage.getItem('relay.studio.ui.drafts.v2') || '{}'))
  assert.deepEqual(carriedProjectDrafts[projectConversationId]?.projectIds, [projectA.id])
  assert.equal(carriedProjectDrafts[projectConversationId]?.projectScopeKnown, true)

  // Add project B as a second conversation member; the existing draft [A]
  // must still show/send only A after refresh.
  const beforeAttach = await api('GET', `/conversations/${projectConversationId}`)
  const attached = await api('POST', `/studio/conversations/${encodeURIComponent(projectConversationId)}/projects`, {
    expectedConversationRevision: beforeAttach.data.conversation.revision,
    projectIds: [projectB.id],
    purpose: 'D18 regression add second member',
  })
  assert.ok(attached.ok, `attach project B failed: ${JSON.stringify(attached.body).slice(0, 400)}`)
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.locator('#bar').waitFor({ state: 'visible' })
  await page.locator('#doc').waitFor({ state: 'visible' })
  await waitFor(async () => (await page.locator('.conv-repo-pick').innerText()).includes('VERIFYA'), 'draft carried project A after refresh')
  assert.ok(!(await page.locator('.conv-repo-pick').innerText()).includes('VERIFYB'), 'existing draft expanded to full members after refresh')
  pop7 = await openProjectMenu()
  assert.equal(await projectChecked(pop7, 'VERIFYA'), true)
  assert.equal(await projectChecked(pop7, 'VERIFYB'), false)
  await cancelProjectMenu(pop7)

  // 7b. Brand-new browser (no conversation draft in localStorage): restore
  //     explicit [A] from conversation history, not all members.
  const freshContext = await browser.newContext({
    baseURL: baseUrl,
    viewport: { width: 1440, height: 900 },
    locale: 'zh-CN',
    reducedMotion: 'reduce',
  })
  const freshPage = await freshContext.newPage()
  freshPage.setDefaultTimeout(20000)
  try {
    await freshPage.goto(`/#/conversations/${projectConversationId}`, { waitUntil: 'domcontentloaded' })
    await freshPage.locator('#bar').waitFor({ state: 'visible' })
    await freshPage.locator('#doc').waitFor({ state: 'visible' })
    await freshPage.locator('.conv-reply').first().waitFor({ state: 'visible' })
    const freshScopeLabel = await freshPage.locator('.conv-repo-pick').innerText()
    assert.ok(freshScopeLabel.includes('VERIFYA'), `fresh browser lost explicit history scope: ${freshScopeLabel}`)
    assert.ok(!freshScopeLabel.includes('VERIFYB'), `fresh browser expanded to full members: ${freshScopeLabel}`)
    await freshPage.locator('.conv-repo-pick').click()
    const freshPop = freshPage.locator('.conv-pop--project')
    await freshPop.waitFor({ state: 'visible' })
    const freshA = (await freshPop.locator('.conv-pop-item--project').filter({ hasText: 'VERIFYA' }).first().getAttribute('aria-checked')) === 'true'
    const freshB = (await freshPop.locator('.conv-pop-item--project').filter({ hasText: 'VERIFYB' }).first().getAttribute('aria-checked')) === 'true'
    assert.equal(freshA, true)
    assert.equal(freshB, false)
    await freshPop.locator('.conv-repo-cancel').click()
    await freshPop.waitFor({ state: 'hidden' })
    const historyRestoreBody = 'PROJECT-SCOPE-HISTORY-RESTORE-8M3R'
    await freshPage.locator('#message').fill(historyRestoreBody)
    await freshPage.locator('.conv-sendbar .send').click()
    const historyRestoreUser = await waitUserItemByBody(projectConversationId, historyRestoreBody)
    assert.deepEqual(historyRestoreUser.payload.projectIds, [projectA.id], 'fresh browser follow-up silently sent a different project scope')
  } finally {
    await freshContext.close().catch(() => {})
  }

  // 7c. Existing conversation draft explicitly set to "no projects" stays
  //     empty across refresh and does not fall back to history or members.
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.locator('#bar').waitFor({ state: 'visible' })
  await page.locator('#doc').waitFor({ state: 'visible' })
  pop7 = await openProjectMenu()
  await pop7.locator('.conv-repo-batch button').filter({ hasText: '无项目' }).click()
  await pop7.locator('.conv-repo-apply').click()
  await pop7.waitFor({ state: 'hidden' })
  const noneDraft = await page.evaluate((cid) => {
    const drafts = JSON.parse(localStorage.getItem('relay.studio.ui.drafts.v2') || '{}')
    return drafts[cid]
  }, projectConversationId)
  assert.deepEqual(noneDraft?.projectIds, [], 'explicit no-project draft not stored as empty')
  assert.equal(noneDraft?.projectScopeKnown, true)
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.locator('#bar').waitFor({ state: 'visible' })
  await page.locator('#doc').waitFor({ state: 'visible' })
  const noneLabel = await page.locator('.conv-repo-pick').innerText()
  assert.ok(!noneLabel.includes('VERIFYA') && !noneLabel.includes('VERIFYB'), `explicit empty draft scope was expanded after refresh: ${noneLabel}`)
  pop7 = await openProjectMenu()
  assert.equal(await projectChecked(pop7, 'VERIFYA'), false)
  assert.equal(await projectChecked(pop7, 'VERIFYB'), false)
  await cancelProjectMenu(pop7)
  const explicitNoneBody = 'PROJECT-SCOPE-EXPLICIT-NONE-6T7Q'
  // Hold acceptance across a composer remount. Repeated Enter must not enqueue
  // the request again, while a fresh edit with the same text must survive.
  let pendingInput
  await page.route(`**/studio/conversations/${projectConversationId}/inputs`, (route) => {
    pendingInput = route
  }, { times: 1 })
  await page.locator('#message').fill(explicitNoneBody)
  await page.locator('.conv-sendbar .send').click()
  await waitFor(() => Boolean(pendingInput), 'hold pending input')
  await openNewDraft()
  await page.locator(`#bar [data-action="tab"][data-name="${projectConversationId}"]`).click()
  await page.locator('#doc').waitFor({ state: 'visible' })
  await page.locator('#message').press('Enter')
  assert.equal(await page.locator('.conv-followup-row').count(), 0)
  assert.equal(await page.locator('#message').inputValue(), explicitNoneBody)
  await page.locator('#message').fill('')
  await page.locator('#message').fill(explicitNoneBody)
  await pendingInput.continue()
  const explicitNoneUser = await waitUserItemByBody(projectConversationId, explicitNoneBody)
  assert.deepEqual(explicitNoneUser.payload.projectIds, [], 'explicit empty draft silently sent historical/full scope')
  await page.locator('.conv-sendbar .send[data-mode="send"]').waitFor({ state: 'visible' })
  assert.equal(await page.locator('#message').inputValue(), explicitNoneBody)

  assert.deepEqual(pageErrors, [], `page errors: ${pageErrors.join('\n')}`)
  assert.deepEqual(consoleErrors, [], `console errors: ${consoleErrors.join('\n')}`)
  assert.deepEqual(httpErrors, [], `http errors: ${httpErrors.join('\n')}`)
  console.log('STUDIO TARGET/DRAFT REGRESSION PASS', JSON.stringify({ conversationId, matrixRowText, piRowText, newDraftAria, restoredTabs }))
} catch (error) {
  console.error('[studio-target-draft-regression] failure:', error)
  throw error
} finally {
  await browser?.close().catch(() => {})
  if (child?.pid) {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
    } else {
      try { process.kill(-child.pid, 'SIGTERM') } catch { child.kill('SIGTERM') }
    }
  }
  await sleep(150)
  try { rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 }) } catch {}
}
