// Regression for the Orca-aligned shell redesign:
// - slim title bar + persistent 44px icon rail inside the contextual sidebar;
// - compact home composer anchored near the bottom;
// - settings with a narrow navigation column and two-pane catalog pages;
// - icon-only shortcut rail keeps accessible names and hover targets.
//
// Run after `npm run build`:
//   node tests/e2e/studio-orca-shell-redesign.mjs
import assert from 'node:assert/strict'
import { apiFactory, launchBrowser, makeRepo, makeRoot, ok, removeRoot, startRelay, stopRelay } from '../ui/lib/harness.mjs'

const root = makeRoot()
let server = null
let browser = null
let context = null
const errors = []

async function assertSidebarAlignment(page) {
  const columns = await page.locator('#navTree').evaluate((tree) => {
    const positions = (selector, measure) => Array.from(tree.querySelectorAll(selector))
      .filter((node) => node.getClientRects().length)
      .map((node) => measure(node.getBoundingClientRect(), getComputedStyle(node)))
    const center = (rect) => rect.left + rect.width / 2
    return {
      icons: positions('.rail-label .bot-arrow, .avatar, .project [data-action="filter"] svg, .nav-search svg', center),
      labels: positions('.rail-label > .flex, .nav-search span, .studio-empty, .bot-name b, .project span, #agentList .ellipsis',
        (rect, style) => rect.left + parseFloat(style.paddingLeft)),
      controls: positions('.rail-label > :last-child, .project .icon, .bot-row > :last-child', center),
      details: positions('.nav-search kbd, .project small, .agent-status', (rect) => rect.right),
    }
  })
  assert.ok(columns.controls.length >= 5)
  for (const [name, values] of Object.entries(columns)) {
    assert.ok(Math.max(...values) - Math.min(...values) <= 1, `sidebar ${name} out of line: ${values}`)
  }
}

async function shortcutPositions(page) {
  return page.locator('.shortcuts button:visible').evaluateAll((buttons) => buttons.map((button) => {
    const icon = button.querySelector('svg').getBoundingClientRect()
    return [button.dataset.name || button.dataset.action, icon.x + icon.width / 2, icon.y + icon.height / 2]
  }))
}

async function main() {
  server = await startRelay({ root, demoCatalog: true, fakeHarnesses: true })
  const api = apiFactory(server)
  const projectA = ok(
    await api('POST', '/projects', {
      code: 'WEB',
      name: '工作台',
      path: makeRepo(root, 'WEB'),
      allowedHarnesses: ['PI'],
    }),
    'register project A',
  ).project
  const projectB = ok(
    await api('POST', '/projects', {
      code: 'API',
      name: '接口服务',
      path: makeRepo(root, 'API'),
      allowedHarnesses: ['PI'],
    }),
    'register project B',
  ).project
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
      errors.push(`HTTP ${response.request().method()} ${new URL(response.url()).pathname} ${response.status()}`)
    }
  })

  await page.goto('/#/', { waitUntil: 'domcontentloaded' })
  await page.locator('#bar').waitFor({ state: 'visible' })
  if (!(await page.locator('.new-thread').isVisible().catch(() => false))) {
    await page.locator('#hNav .create[data-action="new"]').click()
  }
  await page.locator('.new-thread').waitFor({ state: 'visible' })
  await page.waitForTimeout(350)

  const shell = await page.evaluate(() => {
    const rect = (selector) => {
      const element = document.querySelector(selector)
      if (!element) return null
      const box = element.getBoundingClientRect()
      return { left: box.left, top: box.top, right: box.right, bottom: box.bottom, width: box.width, height: box.height }
    }
    const nav = document.querySelector('#hNav')
    const shortcuts = document.querySelector('#hNav > .shortcuts')
    const bottom = document.querySelector('.new-thread #bottom')
    const compose = document.querySelector('.new-thread .compose')
    const sourceBadge = document.querySelector('.new-thread .conv-recipient .conv-source-badge')
    return {
      navDisplay: nav ? getComputedStyle(nav).display : '',
      navColumns: nav ? getComputedStyle(nav).gridTemplateColumns : '',
      bar: rect('#bar'),
      nav: rect('#hNav'),
      rail: rect('#hNav > .shortcuts'),
      shortcutsFontSize: shortcuts ? getComputedStyle(shortcuts.querySelector('button')).fontSize : '',
      search: rect('#hNav .nav-search'),
      bottom: rect('.new-thread #bottom'),
      compose: rect('.new-thread .compose'),
      sourceBannerCount: document.querySelectorAll('.new-thread .conv-source-banner').length,
      sourceBadgeSource: sourceBadge?.getAttribute('data-source') ?? null,
      desktopHeight: window.innerHeight,
      status: rect('#status'),
      createName: document.querySelector('#hNav .create')?.innerText.trim(),
      createBox: rect('#hNav .create'),
    }
  })

  assert.equal(shell.navDisplay, 'grid', 'expanded sidebar should be a rail + panel grid')
  assert.match(shell.navColumns, /^44px\s/)
  assert.ok(shell.bar && shell.bar.height <= 38, `title bar should stay slim: ${JSON.stringify(shell.bar)}`)
  assert.ok(shell.rail && Math.abs(shell.rail.width - 44) <= 1, `icon rail should be 44px: ${JSON.stringify(shell.rail)}`)
  assert.equal(shell.shortcutsFontSize, '0px', 'shortcut labels stay hidden visually while accessible names remain')
  assert.equal(shell.createName, '新建会话')
  assert.ok(shell.createBox && shell.createBox.width <= 32 && shell.createBox.height <= 32)
  assert.ok(shell.search && shell.search.width >= 150, 'contextual sidebar exposes a quiet search field')
  assert.ok(shell.bottom && shell.bottom.left > shell.nav.right + 40, 'home composer sits in the main column')
  assert.ok(shell.bottom.width <= 640 && shell.bottom.width >= 560, `home composer width: ${shell.bottom.width}`)
  assert.ok(shell.compose && shell.compose.height <= 150, `home composer should stay compact: ${JSON.stringify(shell.compose)}`)
  assert.equal(shell.sourceBannerCount, 0, 'normal model source must not repeat as a banner')
  assert.equal(shell.sourceBadgeSource, 'demo', 'the model selector keeps the source badge')
  assert.ok(shell.bottom.bottom > shell.desktopHeight * 0.8, 'home composer is anchored near the bottom')
  assert.ok(shell.status && shell.status.height <= 24, 'status bar should stay slim')

  const titleProjectFields = await page.locator('.title-project').evaluate((project) => {
    const fields = project.querySelector('.title-project-fields')
    const style = getComputedStyle(project)
    return {
      clientWidth: project.clientWidth,
      scrollWidth: project.scrollWidth,
      fieldsWidth: fields?.getBoundingClientRect().width ?? 0,
      maxWidth: style.maxWidth,
      width: style.width,
      fields: Array.from(project.querySelectorAll('.title-project-field b')).map((field) => ({
        text: field.textContent,
        clientWidth: field.clientWidth,
        scrollWidth: field.scrollWidth,
      })),
    }
  })
  assert.deepEqual(
    titleProjectFields.fields.map((field) => field.text),
    ['未选择', '全部'],
  )
  assert.ok(
    titleProjectFields.fields.every(
      (field) => field.clientWidth > 0 && field.scrollWidth <= field.clientWidth + 1,
    ),
    `wide title project scope must not clip its labels: ${JSON.stringify(titleProjectFields)}`,
  )

  await assertSidebarAlignment(page)
  const shortcuts = await shortcutPositions(page)
  assert.ok(shortcuts.every(([, x]) => x === shortcuts[0][1]), 'all rail icons share the same centerline')

  // Sidebar collapse leaves only the quiet icon rail.
  await page.locator('#bar [data-action="nav"]').click()
  await page.locator('#navRail').waitFor({ state: 'visible' })
  const railWidth = await page.locator('#navRail').evaluate((node) => node.getBoundingClientRect().width)
  assert.ok(Math.abs(railWidth - 44) <= 1, `collapsed rail width: ${railWidth}`)
  assert.deepEqual(await shortcutPositions(page), shortcuts, 'collapsing the sidebar must preserve shortcut positions')
  assert.deepEqual(
    (await page.locator('#navRail .rail-project-code').allInnerTexts()).toSorted(),
    ['API', 'WEB'],
  )
  await page.locator('#bar [data-action="nav"]').click()
  await page.locator('#hNav').waitFor({ state: 'visible' })

  // Closing either native dialog must restore the original text selection.
  const draft = page.locator('#message')
  await draft.fill('继续写草稿')
  await draft.evaluate((field) => field.setSelectionRange(2, 3))
  for (const shortcut of ['Control+k', 'Control+i']) {
    await page.keyboard.press(shortcut)
    await page.locator('dialog[open]').waitFor({ state: 'visible' })
    await page.keyboard.press('Escape')
    await page.locator('dialog[open]').waitFor({ state: 'hidden' })
    assert.deepEqual(await draft.evaluate((field) => [
      document.activeElement === field, field.selectionStart, field.selectionEnd,
    ]), [true, 2, 3])
  }
  await page.keyboard.type('X')

  // At the minimum desktop width both panes stay usable, even after resizing.
  await page.setViewportSize({ width: 1024, height: 680 })
  await assertSidebarAlignment(page)
  const split = page.locator('#splitter')
  const bench = page.locator('#hBench')
  await bench.locator('[data-bench-body="flow"]').waitFor({ state: 'visible' })
  await page.keyboard.press('Control+Alt+b')
  await bench.waitFor({ state: 'hidden' })
  await page.keyboard.press('Control+Alt+b')
  await split.waitFor({ state: 'visible' })
  assert.ok((await page.locator('#desk').boundingBox()).width >= 480)
  assert.equal((await bench.boundingBox()).width, 300)
  await bench.locator('#bench-subtab-details').click()
  const overviewTarget = await bench.locator('.bench-overview-title strong').innerText()
  assert.ok((await page.locator('.recipient').getAttribute('aria-label')).includes(overviewTarget))
  await split.press('ArrowRight')
  await page.waitForFunction(() => document.querySelector('#hBench')?.getBoundingClientRect().width === 284)
  await page.reload({ waitUntil: 'domcontentloaded' })
  await split.waitFor({ state: 'visible' })
  assert.equal((await bench.boundingBox()).width, 284)
  await split.press('Home')
  await page.waitForFunction(() => document.querySelector('#hBench')?.getBoundingClientRect().width === 300)
  await page.locator('[title="展开工作台"]').click()
  await draft.waitFor({ state: 'hidden' })
  await page.keyboard.press('Escape')
  await draft.waitFor({ state: 'visible' })
  assert.equal(await draft.inputValue(), '继续X草稿')
  await page.keyboard.press('Control+Alt+b')

  // Operation scope and the sidebar conversation filter are independent.
  const repoPick = page.locator('.conv-repo-pick')
  await repoPick.click()
  let projectDialog = page.getByRole('dialog', { name: '选择操作项目' })
  await projectDialog.waitFor({ state: 'visible' })
  let optionA = projectDialog.getByRole('menuitemcheckbox', { name: /工作台.*WEB/ })
  let optionB = projectDialog.getByRole('menuitemcheckbox', { name: /接口服务.*API/ })
  if ((await optionA.getAttribute('aria-checked')) !== 'true') await optionA.click()
  if ((await optionB.getAttribute('aria-checked')) === 'true') await optionB.click()
  await projectDialog.getByRole('button', { name: '应用操作项目' }).click()
  await page.waitForFunction(
    () => document.querySelector('.conv-repo-pick')?.getAttribute('data-operation-project') === 'WEB',
  )

  await page.locator('#repoList [data-action="filter"][data-name="API"]').click()
  assert.equal(
    await page.locator('#repoList [data-action="filter"][data-name="API"]').getAttribute('aria-pressed'),
    'true',
  )
  assert.match(await page.locator('.title-project').innerText(), /操作[\s\S]*WEB[\s\S]*筛选[\s\S]*API/)
  assert.equal(await page.locator('.title-project').getAttribute('data-operation-project'), 'WEB')
  assert.equal(await page.locator('.title-project').getAttribute('data-conversation-filter'), 'API')
  assert.equal(await page.locator('.studio-operation').getAttribute('data-operation-project'), 'WEB')
  assert.equal(await page.locator('.studio-filter').getAttribute('data-conversation-filter'), 'API')
  const useFilter = page.locator('.conv-use-filter')
  await useFilter.waitFor({ state: 'visible' })
  assert.match(
    (await useFilter.getAttribute('aria-label')) ?? '',
    /筛选项目 API.*设为操作项目/,
    'a compact action should offer the filtered project without repeating a long note',
  )
  assert.equal(await page.locator('.conv-filter-note').count(), 0)
  assert.equal(await repoPick.getAttribute('data-operation-project'), 'WEB')

  await useFilter.click()
  await page.waitForFunction(
    () => document.querySelector('.conv-repo-pick')?.getAttribute('data-operation-project') === 'API',
  )
  assert.equal(await page.locator('.title-project').getAttribute('data-conversation-filter'), 'API')
  assert.equal(await page.locator('.studio-filter').getAttribute('data-conversation-filter'), 'API')
  await useFilter.waitFor({ state: 'detached' })

  await repoPick.click()
  projectDialog = page.getByRole('dialog', { name: '选择操作项目' })
  await projectDialog.waitFor({ state: 'visible' })
  optionA = projectDialog.getByRole('menuitemcheckbox', { name: /工作台.*WEB/ })
  optionB = projectDialog.getByRole('menuitemcheckbox', { name: /接口服务.*API/ })
  if ((await optionB.getAttribute('aria-checked')) === 'true') await optionB.click()
  if ((await optionA.getAttribute('aria-checked')) !== 'true') await optionA.click()
  await projectDialog.getByRole('button', { name: '应用操作项目' }).click()
  await page.waitForFunction(
    () => document.querySelector('.conv-repo-pick')?.getAttribute('data-operation-project') === 'WEB',
  )
  assert.equal(await page.locator('.title-project').getAttribute('data-conversation-filter'), 'API')
  assert.equal(await page.locator('.studio-filter').getAttribute('data-conversation-filter'), 'API')

  // A draft send uses the explicit operation project, never the sidebar filter.
  const createRequestPromise = page.waitForRequest(
    (request) =>
      request.method() === 'POST' &&
      new URL(request.url()).pathname === '/api/v1/studio/conversations',
  )
  await page.locator('.send').click()
  const createRequest = await createRequestPromise
  assert.deepEqual(
    createRequest.postDataJSON().projectIds,
    [projectA.id],
    'draft send must use WEB even while the sidebar filters API',
  )
  await page.waitForURL(/#\/conversations\//)
  await page.locator('.conv-repo-pick').waitFor({ state: 'visible' })
  assert.equal(await page.locator('.conv-repo-pick').getAttribute('data-operation-project'), 'WEB')
  assert.equal(await page.locator('.title-project').getAttribute('data-conversation-filter'), 'API')

  // Existing conversation members are labeled and deduped before attaching a
  // new project. Only API is posted; WEB is already a member.
  await page.locator('.conv-repo-pick').click()
  projectDialog = page.getByRole('dialog', { name: '选择操作项目' })
  await projectDialog.waitFor({ state: 'visible' })
  optionA = projectDialog.getByRole('menuitemcheckbox', { name: /工作台.*WEB/ })
  optionB = projectDialog.getByRole('menuitemcheckbox', { name: /接口服务.*API/ })
  assert.equal(await optionA.getAttribute('data-member'), 'true')
  assert.equal(await optionB.getAttribute('data-member'), 'false')
  assert.equal(await optionA.getAttribute('aria-checked'), 'true')
  await optionB.click()
  const attachRequestPromise = page.waitForRequest(
    (request) =>
      request.method() === 'POST' &&
      /\/api\/v1\/studio\/conversations\/[^/]+\/projects$/.test(new URL(request.url()).pathname),
  )
  await projectDialog.getByRole('button', { name: '应用操作项目' }).click()
  const attachRequest = await attachRequestPromise
  assert.deepEqual(
    attachRequest.postDataJSON().projectIds,
    [projectB.id],
    'existing member WEB must not be attached a second time',
  )
  await projectDialog.waitFor({ state: 'hidden' })
  await page.locator('.conv-repo-pick').click()
  projectDialog = page.getByRole('dialog', { name: '选择操作项目' })
  await projectDialog.waitFor({ state: 'visible' })
  assert.equal(
    await projectDialog
      .getByRole('menuitemcheckbox', { name: /工作台.*WEB/ })
      .getAttribute('data-member'),
    'true',
  )
  assert.equal(
    await projectDialog
      .getByRole('menuitemcheckbox', { name: /接口服务.*API/ })
      .getAttribute('data-member'),
    'true',
  )
  await page.keyboard.press('Escape')
  await projectDialog.waitFor({ state: 'hidden' })
  assert.equal(await page.locator('.studio-filter').getAttribute('data-conversation-filter'), 'API')

  await page.locator('#bar [data-action="new-tab"]').click()
  const bot = page.locator('#botList .bot-node').first()
  for (let index = 0; index < 10; index++) await bot.locator('.bot-name').click()
  const moreThreads = bot.locator('[data-action="all-threads"]')
  assert.ok(await bot.locator('.bot-conversation[hidden]').count() > 0)
  assert.ok(await moreThreads.isVisible(), 'overflowing Bot threads must have a visible directory entry')
  await moreThreads.press('Enter')
  const directory = page.locator('dialog.studio-directory')
  await directory.waitFor({ state: 'visible' })
  assert.equal(await directory.locator('.modal-row').count(), 10)
  await page.keyboard.press('Escape')
  await directory.waitFor({ state: 'hidden' })
  await page.waitForFunction(() => document.activeElement?.dataset.action === 'all-threads')
  for (const viewport of [{ width: 1024, height: 680 }, { width: 390, height: 750 }]) {
    await page.setViewportSize(viewport)
    await page.locator('#bar [data-action="tab-list"]').click()
    const menu = page.locator('.studio-menu--tabs')
    const names = await menu.locator('b').allTextContents()
    assert.ok(names.length >= 9 && new Set(names).size === names.length, 'empty drafts have distinct titles')
    const bounds = await menu.boundingBox()
    assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= viewport.width, 'tab menu stays inside the window')
    await page.keyboard.press('Escape')
  }
  await page.setViewportSize({ width: 1440, height: 900 })

  // Settings: narrow nav column + centered content + two-pane catalog.
  await page.goto('/#/settings?section=look', { waitUntil: 'domcontentloaded' })
  await page.locator('#panel.preferences').waitFor({ state: 'visible' })
  await page.waitForTimeout(300)
  const look = await page.evaluate(() => {
    const nav = document.querySelector('.prefs-nav')?.getBoundingClientRect()
    const content = document.querySelector('#prefContent')?.getBoundingClientRect()
    return { navWidth: nav?.width ?? 0, content: content ? { left: content.left, right: content.right, width: content.width } : null }
  })
  assert.ok(look.navWidth >= 200 && look.navWidth <= 224, `settings nav width: ${look.navWidth}`)
  assert.ok(look.content && look.content.width > 800, `settings main should fill the remaining width: ${JSON.stringify(look.content)}`)

  await page.goto('/#/settings?section=bots', { waitUntil: 'domcontentloaded' })
  await page.locator('.pp-page[data-page="bots"]').waitFor({ state: 'visible' })
  await page.waitForTimeout(250)
  const catalog = await page.evaluate(() => {
    const page = document.querySelector('.pp-page[data-page="bots"]')
    const index = document.querySelector('.pp-page[data-page="bots"] .pp-index')?.getBoundingClientRect()
    const main = document.querySelector('.pp-page[data-page="bots"] .pp-main')?.getBoundingClientRect()
    const content = document.querySelector('#prefContent')?.getBoundingClientRect()
    return {
      display: page ? getComputedStyle(page).display : '',
      index: index ? { left: index.left, right: index.right, width: index.width } : null,
      main: main ? { left: main.left, right: main.right, width: main.width } : null,
      contentRight: content?.right ?? 0,
    }
  })
  assert.equal(catalog.display, 'grid', 'role catalog is a two-pane layout')
  assert.ok(catalog.main && catalog.index && catalog.main.left > catalog.index.right, 'detail pane sits beside the role index')
  assert.ok(catalog.main.width >= 380, `detail pane width: ${catalog.main.width}`)
  assert.ok(catalog.main.right <= catalog.contentRight + 1)

  assert.deepEqual(errors, [])
  console.log(
    'STUDIO_ORCA_SHELL_REDESIGN_PASS',
    JSON.stringify({
      rail: Math.round(shell.rail.width),
      composer: Math.round(shell.bottom.width),
      settingsNav: Math.round(look.navWidth),
      catalogMain: Math.round(catalog.main.width),
    }),
  )
}

try {
  await main()
} catch (error) {
  console.error('[studio-orca-shell-redesign-e2e] failed:', error)
  if (errors.length) console.error('errors:', JSON.stringify(errors))
  process.exitCode = 1
} finally {
  await context?.close().catch(() => {})
  await browser?.close().catch(() => {})
  if (server?.child) await stopRelay(server.child).catch(() => {})
  removeRoot(root)
}
