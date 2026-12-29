// Seventeenth desktop polish pass: keep the operation-project dock above the
// composer, clear of its border, and verify long project labels plus
// wallpaper/dark/narrow-window combinations.
//
// Run after `npm run build`:
//   node tests/e2e/studio-polish-phase17.mjs
import assert from 'node:assert/strict'
import { existsSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import {
  apiFactory,
  launchBrowser,
  makeRepo,
  makeRoot,
  ok,
  removeRoot,
  startRelay,
  stopRelay,
} from '../ui/lib/harness.mjs'

if (!existsSync(path.join('frontend', 'dist', 'index.html'))) {
  console.error('frontend/dist is missing. Run `npm run build` first.')
  process.exit(2)
}

const WALLPAPER_KEY = 'matrix.studio.wallpaper.v1'
const root = makeRoot('relay-ui')
const artifactDir = path.resolve('artifacts/desktop')
mkdirSync(artifactDir, { recursive: true })

let server = null
let browser = null
let context = null
const errors = []

async function skipBoot(page) {
  const boot = page.locator('.studio-boot')
  if (await boot.isVisible().catch(() => false)) {
    await boot.getByRole('button', { name: /跳过启动序列/ }).click()
  }
  await page.locator('#bar').waitFor({ state: 'visible' })
  await boot.waitFor({ state: 'detached' }).catch(() => undefined)
}

async function layoutSnapshot(page) {
  return page.evaluate(() => {
    const pick = (selector) => {
      const element = document.querySelector(selector)
      if (!element) return null
      const rect = element.getBoundingClientRect()
      return {
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
        left: rect.left,
        width: rect.width,
        height: rect.height,
      }
    }
    const value = document.querySelector('.conv-project-label')
    const hint = document.querySelector('.conv-project-bar .conv-under-hint')
    const terminal = document.querySelector('.conv-project-bar .conv-project-trigger')
    return {
      viewport: { width: innerWidth, height: innerHeight },
      scrollWidth: document.documentElement.scrollWidth,
      compose: pick('.conv-compose'),
      row: pick('.conv-project-bar'),
      button: pick('.conv-project-chip'),
      label: pick('.conv-project-label'),
      sendbar: pick('.conv-sendbar'),
      projectIcon: pick('.conv-project-chip > svg:first-child'),
      firstSendIcon: pick('.conv-sendbar > .icon'),
      terminal: pick('.conv-project-bar .conv-project-trigger'),
      terminalVisible: Boolean(
        terminal && getComputedStyle(terminal).display !== 'none' && terminal.getClientRects().length,
      ),
      hint: pick('.conv-project-bar .conv-under-hint small'),
      hintVisible: Boolean(hint && getComputedStyle(hint).display !== 'none'),
      valueText: value?.textContent ?? '',
      valueScrollWidth: value?.scrollWidth ?? 0,
      valueClientWidth: value?.clientWidth ?? 0,
      valueOverflow: value ? getComputedStyle(value).overflow : '',
      valueTextOverflow: value ? getComputedStyle(value).textOverflow : '',
      valueWhiteSpace: value ? getComputedStyle(value).whiteSpace : '',
    }
  })
}

function assertProjectRowLayout(snapshot, label) {
  assert.ok(snapshot.compose && snapshot.row, `${label}: composer and project row must exist`)
  const gap = snapshot.compose.top - snapshot.row.bottom
  assert.ok(gap >= 6, `${label}: project-to-composer gap is ${gap}px, expected >= 6px`)
  assert.ok(
    snapshot.label.top >= snapshot.button.top + 4,
    `${label}: project label must stay inside the button's top padding`,
  )
  assert.ok(
    snapshot.label.bottom <= snapshot.button.bottom - 4,
    `${label}: project label must stay inside the button's bottom padding`,
  )
  assert.ok(
    Math.abs(snapshot.projectIcon.left - snapshot.sendbar.left) <= 6,
    `${label}: project icon should stay aligned with the composer controls; icon=${JSON.stringify(snapshot.projectIcon)}, sendbar=${JSON.stringify(snapshot.sendbar)}`,
  )
  assert.ok(
    snapshot.scrollWidth <= snapshot.viewport.width,
    `${label}: the composer context row must not cause horizontal overflow`,
  )
  if (snapshot.hintVisible && snapshot.hint) {
    assert.ok(
      snapshot.hint.right <= snapshot.sendbar.right + 2,
      `${label}: the composer hint must stay inside the sendbar edge`,
    )
  }
  if (snapshot.terminalVisible && snapshot.terminal) {
    assert.ok(
      snapshot.terminal.left >= snapshot.row.left - 1 && snapshot.terminal.right <= snapshot.row.right + 1,
      `${label}: the terminal action must stay inside the project dock; terminal=${JSON.stringify(snapshot.terminal)}, row=${JSON.stringify(snapshot.row)}`,
    )
  }
}

function assertLongLabelTruncates(snapshot, label) {
  assert.match(snapshot.valueText, /PHASE17ALPHALONGCODE/)
  assert.match(snapshot.valueText, /PHASE17BETALONGCODE/)
  assert.ok(
    snapshot.valueScrollWidth > snapshot.valueClientWidth + 1,
    `${label}: the long project label should truncate instead of expanding the row`,
  )
  assert.equal(snapshot.valueOverflow, 'hidden', `${label}: label overflow must stay hidden`)
  assert.equal(snapshot.valueTextOverflow, 'ellipsis', `${label}: label must use ellipsis`)
  assert.equal(snapshot.valueWhiteSpace, 'nowrap', `${label}: label must stay on one line`)
}

async function selectAllProjects(page) {
  await page.locator('.conv-dd--project > .conv-repo-pick').click()
  const popover = page.locator('.conv-pop--project')
  await popover.waitFor({ state: 'visible' })
  const box = await popover.boundingBox()
  const viewport = page.viewportSize()
  assert.ok(box && viewport, 'project popover must be measurable')
  assert.ok(box.y >= -1, 'project popover must not extend above the window')
  assert.ok(box.y + box.height <= viewport.height + 1, 'project popover must stay in the window')
  await popover.getByRole('button', { name: '全选', exact: true }).click()
  await popover.getByRole('button', { name: '应用操作项目', exact: true }).click()
  await popover.waitFor({ state: 'detached' })
  await page.waitForFunction(() => {
    const value = document.querySelector('.conv-project-label')?.textContent ?? ''
    return value.includes('PHASE17ALPHALONGCODE') && value.includes('PHASE17BETALONGCODE')
  })
}

async function clearProjects(page) {
  await page.locator('.conv-dd--project > .conv-repo-pick').click()
  const popover = page.locator('.conv-pop--project')
  await popover.waitFor({ state: 'visible' })
  await popover.getByRole('button', { name: '无项目', exact: true }).click()
  await popover.getByRole('button', { name: '应用操作项目', exact: true }).click()
  await popover.waitFor({ state: 'detached' })
  await page.waitForFunction(() => {
    return document.querySelector('.conv-project-chip')?.getAttribute('data-operation-project') === '未选择项目'
  })
}

async function applyWallpaper(page) {
  const dataUrl = await page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 96
    canvas.height = 64
    const context2d = canvas.getContext('2d')
    if (!context2d) throw new Error('Canvas 2D unavailable')
    const gradient = context2d.createLinearGradient(0, 0, canvas.width, canvas.height)
    gradient.addColorStop(0, '#09243b')
    gradient.addColorStop(0.55, '#3c7891')
    gradient.addColorStop(1, '#e7b77a')
    context2d.fillStyle = gradient
    context2d.fillRect(0, 0, canvas.width, canvas.height)
    return canvas.toDataURL('image/png')
  })
  await page.evaluate(
    ([key, imageUrl]) => {
      localStorage.setItem(key, JSON.stringify({ imageUrl, opacity: 55 }))
    },
    [WALLPAPER_KEY, dataUrl],
  )
  await page.reload({ waitUntil: 'domcontentloaded' })
  await skipBoot(page)
  await page.locator('.studio-app[data-wallpaper="true"]').waitFor({ state: 'visible' })
  await page.locator('.studio-wallpaper img').waitFor({ state: 'visible' })
}

async function main() {
  server = await startRelay({ root })
  const api = apiFactory(server)
  ok(
    await api('POST', '/projects', {
      code: 'PHASE17ALPHALONGCODE',
      name: '用于验证操作项目布局的长名称项目甲',
      path: makeRepo(root, 'PHASE17A'),
      allowedHarnesses: ['PI'],
    }),
    'create phase 17 project A',
  )
  ok(
    await api('POST', '/projects', {
      code: 'PHASE17BETALONGCODE',
      name: '用于验证操作项目布局的长名称项目乙',
      path: makeRepo(root, 'PHASE17B'),
      allowedHarnesses: ['PI'],
    }),
    'create phase 17 project B',
  )

  browser = await launchBrowser(false)
  context = await browser.newContext({
    viewport: { width: 1440, height: 960 },
    colorScheme: 'light',
  })
  const page = await context.newPage()
  page.setDefaultTimeout(25_000)
  page.on('pageerror', (error) => errors.push(`pageerror: ${error}`))
  page.on('console', (message) => {
    if (message.type() !== 'error') return
    if (/Failed to load resource/i.test(message.text())) return
    errors.push(`console: ${message.text()}`)
  })

  await page.goto(`${server.baseUrl}/#/`, { waitUntil: 'domcontentloaded' })
  await skipBoot(page)

  // 1. New session: the project field is separated from the composer card,
  //    vertically padded, and aligned with the sendbar controls.
  let snapshot = await layoutSnapshot(page)
  assertProjectRowLayout(snapshot, 'new session 1440')
  assert.equal(snapshot.terminalVisible, false, 'new-session context row should keep terminal hidden')
  await page.screenshot({
    path: path.join(artifactDir, 'polish-phase17-new-session-1440.png'),
  })

  await selectAllProjects(page)
  snapshot = await layoutSnapshot(page)
  assertProjectRowLayout(snapshot, 'new session long project 1440')
  assertLongLabelTruncates(snapshot, 'new session long project 1440')

  // 2. Compact and narrow windows keep the same separation and never push
  //    the project field under the composer border.
  await page.setViewportSize({ width: 1024, height: 680 })
  await page.waitForTimeout(120)
  snapshot = await layoutSnapshot(page)
  assertProjectRowLayout(snapshot, 'new session long project 1024')
  assertLongLabelTruncates(snapshot, 'new session long project 1024')

  await page.setViewportSize({ width: 390, height: 844 })
  await page.waitForTimeout(120)
  snapshot = await layoutSnapshot(page)
  assertProjectRowLayout(snapshot, 'new session long project 390')
  assertLongLabelTruncates(snapshot, 'new session long project 390')
  await page.screenshot({
    path: path.join(artifactDir, 'polish-phase17-new-session-390.png'),
  })

  // 3. Global wallpaper and dark theme keep the same geometry and contrast.
  await page.setViewportSize({ width: 1440, height: 960 })
  await applyWallpaper(page)
  await selectAllProjects(page)
  await page.waitForTimeout(200)
  snapshot = await layoutSnapshot(page)
  assertProjectRowLayout(snapshot, 'wallpaper light 1440')
  assertLongLabelTruncates(snapshot, 'wallpaper light 1440')
  await page.screenshot({
    path: path.join(artifactDir, 'polish-phase17-wallpaper-light-1440.png'),
  })

  await page.locator('#bar [data-action="theme"]').click()
  await page.locator('.studio-app[data-theme="dark"]').waitFor({ state: 'visible' })
  await page.waitForTimeout(200)
  snapshot = await layoutSnapshot(page)
  assertProjectRowLayout(snapshot, 'wallpaper dark 1440')
  assertLongLabelTruncates(snapshot, 'wallpaper dark 1440')
  await page.screenshot({
    path: path.join(artifactDir, 'polish-phase17-wallpaper-dark-1440.png'),
  })
  await page.locator('#bar [data-action="theme"]').click()
  await page.locator('.studio-app[data-theme="light"]').waitFor({ state: 'visible' })

  // 4. Existing conversation: the same project dock sits above the composer,
  //    keeps its terminal action, and aligns the right-side hint.
  await clearProjects(page)
  const textarea = page.locator('.conv-compose textarea')
  await textarea.fill('PHASE17 对话页项目栏布局回归')
  await textarea.press('Enter')
  await page.waitForURL(/#\/conversations\/CNV-/, { timeout: 20_000 })
  await page.locator('.conv-project-bar').waitFor({ state: 'visible' })
  await selectAllProjects(page)
  await page.waitForTimeout(150)

  snapshot = await layoutSnapshot(page)
  assertProjectRowLayout(snapshot, 'conversation long project 1440')
  assertLongLabelTruncates(snapshot, 'conversation long project 1440')
  assert.equal(snapshot.terminalVisible, true, 'conversation context row should keep the terminal action')
  assert.ok(snapshot.terminal, 'conversation terminal action should be measurable')
  assert.ok(
    Math.abs(snapshot.terminal.height - 32) <= 1,
    'terminal action should share the context row height',
  )
  await page.screenshot({
    path: path.join(artifactDir, 'polish-phase17-conversation-1440.png'),
  })

  await page.setViewportSize({ width: 1024, height: 680 })
  await page.waitForTimeout(120)
  snapshot = await layoutSnapshot(page)
  assertProjectRowLayout(snapshot, 'conversation long project 1024')
  assertLongLabelTruncates(snapshot, 'conversation long project 1024')

  await page.setViewportSize({ width: 390, height: 844 })
  await page.waitForTimeout(120)
  snapshot = await layoutSnapshot(page)
  assertProjectRowLayout(snapshot, 'conversation long project 390')
  assertLongLabelTruncates(snapshot, 'conversation long project 390')

  // 5. Focusing the project trigger must not move the row back into the card.
  await page.locator('.conv-dd--project > .conv-repo-pick').focus()
  snapshot = await layoutSnapshot(page)
  assertProjectRowLayout(snapshot, 'focused project trigger 390')

  assert.deepEqual(errors, [])
  console.log('[studio-polish-phase17] browser verification passed')
}

main()
  .catch((error) => {
    console.error('[studio-polish-phase17] FAILED:', error)
    if (errors.length) {
      console.error('[studio-polish-phase17] page errors:', JSON.stringify(errors))
    }
    process.exitCode = 1
  })
  .finally(async () => {
    try {
      await context?.close()
    } catch {
      // ignore cleanup failures
    }
    try {
      await browser?.close()
    } catch {
      // ignore cleanup failures
    }
    try {
      if (server) await stopRelay(server.child)
    } catch (error) {
      console.error('[studio-polish-phase17] cleanup warning:', error)
    }
    try {
      await removeRoot(root)
    } catch (error) {
      console.error('[studio-polish-phase17] cleanup warning:', error)
    }
  })
