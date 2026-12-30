// Deterministic browser E2E for shell consistency:
// - the sidebar Agents directory only lists real Studio targets (never the
//   legacy seeded custom_agents names), so it agrees with Settings → Agents;
// - creating an Agent makes it appear in both places and starts a draft when clicked;
// - the title bar carries the Matrix logo, brand wordmark and compact tool groups.
//
// Run after `npm run build`:
//   node tests/e2e/studio-shell-consistency.mjs
import assert from 'node:assert/strict'
import { launchBrowser, makeRoot, startRelay, stopRelay } from '../ui/lib/harness.mjs'

const root = makeRoot('relay-shell-consistency-')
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
  })
  const page = await context.newPage()
  page.setDefaultTimeout(25_000)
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

  // 1. Fresh production shell: no legacy seeded Agents leak into the sidebar.
  await page.goto('/#/', { waitUntil: 'domcontentloaded' })
  await page.locator('#bar').waitFor({ state: 'visible' })
  await page.locator('.new-thread').waitFor({ state: 'visible' })
  const navText = await page.locator('#hNav').innerText()
  for (const legacy of ['阿特拉斯', '铸工', '哨兵', '斥候']) {
    assert.ok(!navText.includes(legacy), `legacy seeded Agent "${legacy}" must not appear in sidebar: ${navText}`)
  }
  for (const [section, listId] of [['bots', 'botList'], ['agents', 'agentList']]) {
    const toggle = page.locator(`#hNav [data-section="${section}"] button[aria-controls="${listId}"]`)
    assert.equal(await toggle.count(), 1, `${section} must have a dedicated toggle button for #${listId}`)
    await toggle.waitFor({ state: 'visible' })
    assert.equal(await toggle.getAttribute('aria-controls'), listId)
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false', `blank ${section} group must start collapsed`)
    await toggle.click()
    await page.locator(`#${listId}`).waitFor({ state: 'visible' })
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true', `${section} toggle must expand the group`)
  }
  assert.equal(
    await page.locator('#agentList [data-action="agent"]').count(),
    0,
    'sidebar Agents list must be empty when the Studio catalog has no agent targets',
  )
  assert.match(await page.locator('#agentList').innerText(), /暂无 Agents/)
  assert.match(await page.locator('#botList').innerText(), /暂无 Bots/)

  // 2. Settings → Agents agrees with the sidebar empty state.
  await page.goto('/#/settings?section=agents', { waitUntil: 'domcontentloaded' })
  await page.locator('#panel.preferences').waitFor({ state: 'visible' })
  await page.locator('.pp-page[data-page="agents"]').waitFor({ state: 'visible' })
  await page.waitForFunction(
    () => !document.querySelector('.pp-page[data-page="agents"]')?.textContent?.includes('加载角色'),
  )
  assert.equal(await page.locator('.pp-page[data-page="agents"] .pp-list .pp-pick').count(), 0)
  assert.match(await page.locator('#prefContent').innerText(), /还没有 Agent/)
  await page.locator('#panel.preferences .title-logo').waitFor({ state: 'visible' })

  // 3. Title bar: logo loads, brand wordmark exists, grouped tools stay inside the bar.
  const brand = await page.evaluate(() => {
    const logo = document.querySelector('#bar .title-logo')
    const wordmark = document.querySelector('#bar .title-brand strong')
    const left = document.querySelector('#bar .title-left')?.getBoundingClientRect()
    const navGroup = document.querySelector('#bar .title-nav')?.getBoundingClientRect()
    const center = document.querySelector('#bar .title-center')?.getBoundingClientRect()
    const project = document.querySelector('#bar .title-project')?.getBoundingClientRect()
    const right = document.querySelector('#bar .chrome-right')?.getBoundingClientRect()
    const bar = document.querySelector('#bar')
    return {
      logo: logo instanceof HTMLImageElement
        ? { complete: logo.complete, naturalWidth: logo.naturalWidth, width: logo.getBoundingClientRect().width }
        : null,
      wordmark: wordmark?.textContent ?? '',
      barOverflow: bar ? bar.scrollWidth - bar.clientWidth : -1,
      leftRight: left?.right ?? 0,
      navRight: navGroup?.right ?? 0,
      centerLeft: center?.left ?? 0,
      projectLeft: project?.left ?? 0,
      projectRight: project?.right ?? 0,
      rightLeft: right?.left ?? 0,
      rightRight: right?.right ?? 0,
      toolGroupCount: document.querySelectorAll('#bar .title-tool-group').length,
      titleStudioIcons: document.querySelectorAll('#bar [data-action="studio"]').length,
    }
  })
  assert.ok(brand.logo && brand.logo.complete && brand.logo.naturalWidth > 0, 'title bar logo must load')
  assert.ok(brand.logo.width >= 18, `title bar logo is unexpectedly small: ${brand.logo.width}`)
  assert.equal(brand.wordmark.trim(), 'Matrix')
  assert.ok(brand.barOverflow <= 1, `title bar content overflows: ${brand.barOverflow}px`)
  assert.ok(brand.navRight <= brand.centerLeft + 1, 'left title controls must not overlap the tab strip')
  assert.equal(brand.toolGroupCount, 0, 'old title tool group must be gone')
  assert.equal(brand.titleStudioIcons, 0, 'workspace tool icons must not clutter the title bar')
  assert.ok(
    brand.projectLeft >= brand.rightLeft && brand.projectRight <= brand.rightRight,
    'project pill must stay inside chrome-right',
  )
  await page.locator('#panel.preferences').screenshot({ path: `${root}/settings-titlebar.png` })

  // 4. Creating an Agent makes sidebar and settings agree, and the sidebar row starts a draft.
  const createdResponse = await fetch(`${server.apiUrl}/studio/profiles`, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      'idempotency-key': 'shell-consistency-create-agent',
    },
    body: JSON.stringify({
      kind: 'agent',
      name: '测试 Agent',
      bio: '用于验证侧栏与设置清单一致',
      harness: 'DSH',
      enabled: true,
    }),
  })
  const created = await createdResponse.json()
  assert.equal(createdResponse.status, 201, JSON.stringify(created))
  assert.equal(created.data.item.name, '测试 Agent')

  await page.goto('/#/', { waitUntil: 'domcontentloaded' })
  await page.locator('.new-thread').waitFor({ state: 'visible' })
  await page.waitForFunction(() => document.querySelectorAll('#agentList [data-action="agent"]').length === 1)
  assert.equal(
    await page.locator('#agentList [data-action="agent"]').first().getAttribute('data-name'),
    '测试 Agent',
  )
  await page.locator('#agentList [data-action="agent"]').first().click()
  await page.waitForFunction(() =>
    (document.querySelector('.new-thread .recipient')?.getAttribute('aria-label') ?? '').includes('测试 Agent'),
  )

  await page.goto('/#/settings?section=agents', { waitUntil: 'domcontentloaded' })
  await page.locator('#panel.preferences').waitFor({ state: 'visible' })
  await page.locator('.pp-page[data-page="agents"] .pp-list .pp-pick').first().waitFor({ state: 'visible' })
  assert.deepEqual(
    await page.locator('.pp-page[data-page="agents"] .pp-list .pp-pick b').allInnerTexts(),
    ['测试 Agent'],
  )

  assert.deepEqual(errors, [])
  console.log('STUDIO_SHELL_CONSISTENCY_PASS', JSON.stringify({ agentsAligned: true, titlebarBrand: true }))
}

try {
  await main()
} catch (error) {
  console.error('[studio-shell-consistency-e2e] failed:', error)
  if (errors.length) console.error('errors:', JSON.stringify(errors))
  process.exitCode = 1
} finally {
  await context?.close().catch(() => {})
  await browser?.close().catch(() => {})
  if (server?.child) await stopRelay(server.child).catch(() => {})
}
