// Regression for the Orca-aligned shell redesign:
// - slim title bar + persistent 44px icon rail inside the contextual sidebar;
// - compact home composer anchored near the bottom;
// - settings with a narrow navigation column and two-pane catalog pages;
// - icon-only shortcut rail keeps accessible names and hover targets.
//
// Run after `npm run build`:
//   node tests/e2e/studio-orca-shell-redesign.mjs
import assert from 'node:assert/strict'
import { launchBrowser, makeRoot, startRelay, stopRelay } from '../ui/lib/harness.mjs'

const root = makeRoot('relay-orca-shell-')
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
    const banner = document.querySelector('.new-thread .conv-source-banner')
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
      bannerHeight: banner ? banner.getBoundingClientRect().height : null,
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
  assert.ok(shell.bannerHeight !== null && shell.bannerHeight <= 36, `source note should be a quiet footnote: ${shell.bannerHeight}`)
  assert.ok(shell.bottom.bottom > shell.desktopHeight * 0.8, 'home composer is anchored near the bottom')
  assert.ok(shell.status && shell.status.height <= 24, 'status bar should stay slim')

  // Sidebar collapse leaves only the quiet icon rail.
  await page.locator('#bar [data-action="nav"]').click()
  await page.locator('#navRail').waitFor({ state: 'visible' })
  const railWidth = await page.locator('#navRail').evaluate((node) => node.getBoundingClientRect().width)
  assert.ok(Math.abs(railWidth - 44) <= 1, `collapsed rail width: ${railWidth}`)
  await page.locator('#bar [data-action="nav"]').click()
  await page.locator('#hNav').waitFor({ state: 'visible' })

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
}
