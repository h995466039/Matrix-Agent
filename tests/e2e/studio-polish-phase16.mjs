// Sixteenth desktop polish pass: JARVIS-style startup sequence, global local
// wallpaper with persisted opacity, and an Orca-inspired navigation hierarchy.
//
// Run after `npm run build`:
//   node tests/e2e/studio-polish-phase16.mjs
import assert from 'node:assert/strict'
import { existsSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import {
  launchBrowser,
  makeRoot,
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
let reducedContext = null
const errors = []

async function gateFirstBootstrap(page) {
  const pattern = '**/api/v1/bootstrap'
  let release
  const gate = new Promise((resolve) => { release = resolve })
  await page.route(pattern, async (route) => {
    await gate
    await route.continue()
  }, { times: 1 })
  return { seen: page.waitForRequest(pattern), release }
}

async function openLookSettings(page) {
  await page.locator('#hNav > .settings').click()
  const dialog = page.locator('dialog#panel[open]')
  await dialog.waitFor({ state: 'visible' })
  await dialog.locator('.pp-wallpaper').scrollIntoViewIfNeeded()
  return dialog
}

async function closeLookSettings(dialog) {
  await dialog.locator('.pref-back').click()
  await dialog.waitFor({ state: 'detached' })
}

async function waitWallpaper(page, present, opacity) {
  await page.waitForFunction(
    ([key, expectedPresent, expectedOpacity]) => {
      const app = document.querySelector('.studio-app')
      if (!app) return false
      if ((app.getAttribute('data-wallpaper') === 'true') !== expectedPresent) return false
      if (expectedOpacity !== null && app.getAttribute('data-wallpaper-opacity') !== String(expectedOpacity)) {
        return false
      }
      const stored = localStorage.getItem(key)
      if (!expectedPresent) return !stored || !JSON.parse(stored).imageUrl
      return Boolean(stored && JSON.parse(stored).imageUrl)
    },
    [WALLPAPER_KEY, present, opacity],
  )
}

async function main() {
  server = await startRelay({ root })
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

  // 1. The startup sequence is visible while bootstrap data is pending, runs
  //    the layered HUD animation, exposes skip, and skipping still waits for
  //    real data before the shell mounts.
  const desktopBootGate = await gateFirstBootstrap(page)
  await page.goto(`${server.baseUrl}/#/`, { waitUntil: 'domcontentloaded' })
  const boot = page.locator('.studio-boot')
  await boot.waitFor({ state: 'visible' })
  await desktopBootGate.seen
  assert.equal(await boot.getAttribute('data-state'), 'starting')
  assert.equal(await boot.locator('.studio-boot__ring').count(), 3)
  assert.equal((await boot.getByRole('status').innerText()).trim(), '正在连接本机服务…')
  assert.equal(
    await boot.locator('.studio-boot__ring--inner').evaluate(
      (node) => getComputedStyle(node).animationName,
    ),
    'studio-boot-spin',
  )
  assert.equal(
    await boot.locator('.studio-boot__scan').evaluate(
      (node) => getComputedStyle(node).animationName,
    ),
    'studio-boot-scan',
  )
  const skipButton = boot.getByRole('button', { name: /跳过动画/ })
  await skipButton.waitFor({ state: 'visible' })
  assert.equal(await skipButton.isEnabled(), true)
  await page.screenshot({
    path: path.join(artifactDir, 'polish-phase16-boot-1440.png'),
  })
  assert.equal(await page.locator('#bar').count(), 0)
  await skipButton.click()
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  )
  assert.equal(await boot.isVisible(), true)
  assert.equal(await boot.getAttribute('data-state'), 'starting')
  assert.equal(await page.locator('#bar').count(), 0)
  await desktopBootGate.release()
  await page.locator('#bar').waitFor({ state: 'visible' })
  await boot.waitFor({ state: 'detached' })

  // 2. The rail is divided into three semantic groups while every existing
  //    shortcut remains available. Contextual headers share one aligned card
  //    rhythm and expose real item counts.
  assert.equal(await page.locator('#hNav > .shortcuts .shortcut-group').count(), 3)
  assert.equal(await page.locator('#hNav > .shortcuts .shortcut-group').nth(0).getAttribute('aria-label'), '快速开始')
  assert.equal(await page.locator('#hNav > .shortcuts .shortcut-group').nth(1).getAttribute('aria-label'), '工作台')
  assert.equal(await page.locator('#navTree .rail-label').count(), 5)
  for (const section of ['bots', 'groups', 'projects', 'sessions', 'agents']) {
    assert.equal(await page.locator(`#navTree .rail-label[data-section="${section}"]`).count(), 1)
  }
  const headerBoxes = await page.locator('#navTree .rail-label').evaluateAll((nodes) =>
    nodes.map((node) => {
      const box = node.getBoundingClientRect()
      return { x: box.x, y: box.y, width: box.width, height: box.height }
    }),
  )
  assert.equal(headerBoxes.length, 5)
  for (const box of headerBoxes.slice(1)) {
    assert.ok(Math.abs(box.x - headerBoxes[0].x) <= 1, 'section headers must align on the left')
    assert.ok(Math.abs(box.width - headerBoxes[0].width) <= 1, 'section headers must share one width')
    assert.ok(Math.abs(box.height - headerBoxes[0].height) <= 1, 'section headers must share one height')
  }
  assert.ok(
    await page.locator('#navTree .nav-section-count').first().isVisible(),
    'section counts should be visible',
  )
  await page.screenshot({
    path: path.join(artifactDir, 'polish-phase16-sidebar-light-1440.png'),
  })

  // Build a local, non-trivial image fixture in Chromium. This exercises the
  // real PNG decoder and WebP compression path used for user-selected files.
  const wallpaperBase64 = await page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 1280
    canvas.height = 800
    const context2d = canvas.getContext('2d')
    if (!context2d) throw new Error('Canvas 2D unavailable')
    const sky = context2d.createLinearGradient(0, 0, 0, canvas.height)
    sky.addColorStop(0, '#071b3a')
    sky.addColorStop(0.46, '#2d5d92')
    sky.addColorStop(0.72, '#f19a64')
    sky.addColorStop(1, '#ffd69a')
    context2d.fillStyle = sky
    context2d.fillRect(0, 0, canvas.width, canvas.height)
    const sun = context2d.createRadialGradient(920, 290, 10, 920, 290, 170)
    sun.addColorStop(0, 'rgba(255,246,210,1)')
    sun.addColorStop(0.35, 'rgba(255,204,126,.8)')
    sun.addColorStop(1, 'rgba(255,170,100,0)')
    context2d.fillStyle = sun
    context2d.beginPath()
    context2d.arc(920, 290, 180, 0, Math.PI * 2)
    context2d.fill()
    context2d.fillStyle = '#10263d'
    context2d.beginPath()
    context2d.moveTo(0, 610)
    context2d.lineTo(220, 430)
    context2d.lineTo(390, 570)
    context2d.lineTo(580, 390)
    context2d.lineTo(810, 590)
    context2d.lineTo(1040, 440)
    context2d.lineTo(1280, 620)
    context2d.lineTo(1280, 800)
    context2d.lineTo(0, 800)
    context2d.closePath()
    context2d.fill()
    context2d.fillStyle = 'rgba(104,244,223,.14)'
    context2d.beginPath()
    context2d.arc(320, 210, 190, 0, Math.PI * 2)
    context2d.fill()
    return canvas.toDataURL('image/png').split(',')[1]
  })
  const wallpaperFile = {
    name: 'phase16-dusk.png',
    mimeType: 'image/png',
    buffer: Buffer.from(wallpaperBase64, 'base64'),
  }

  // 3. Local upload, preview, global layer and opacity are live immediately.
  let dialog = await openLookSettings(page)
  assert.equal(await dialog.locator('.pp-wallpaper__preview').getAttribute('data-empty'), 'true')
  await dialog.locator('.pp-wallpaper__file').setInputFiles(wallpaperFile)
  await waitWallpaper(page, true, 55)
  await dialog.getByRole('status').filter({ hasText: '壁纸已应用' }).waitFor({ state: 'visible' })
  const wallpaperSource = await page.locator('.studio-wallpaper img').getAttribute('src')
  assert.match(wallpaperSource || '', /^data:image\/webp;base64,/)
  assert.ok(wallpaperSource.length < 3_000_000, 'processed wallpaper should stay within local storage limits')
  await page.screenshot({
    path: path.join(artifactDir, 'polish-phase16-settings-wallpaper-light-1440.png'),
  })

  const slider = dialog.locator('#wallpaper-opacity')
  await slider.fill('72')
  await waitWallpaper(page, true, 72)
  assert.equal(await dialog.locator('.pp-wallpaper__opacity output').innerText(), '72%')
  await page.waitForFunction(() => {
    const image = document.querySelector('.studio-wallpaper img')
    return Boolean(image && Math.abs(Number(getComputedStyle(image).opacity) - 0.72) < 0.002)
  })
  assert.ok(
    Math.abs(
      Number(
        await page.locator('.studio-wallpaper img').evaluate(
          (node) => getComputedStyle(node).opacity,
        ),
      ) - 0.72,
    ) < 0.002,
  )
  await closeLookSettings(dialog)
  await page.waitForTimeout(450)
  await page.screenshot({
    path: path.join(artifactDir, 'polish-phase16-wallpaper-light-1440.png'),
  })

  // 4. The same layer remains legible and balanced in the dark theme.
  dialog = await openLookSettings(page)
  await dialog.getByRole('button', { name: '深色', exact: true }).click()
  await page.locator('.studio-app[data-theme="dark"]').waitFor({ state: 'visible' })
  await page.screenshot({
    path: path.join(artifactDir, 'polish-phase16-settings-wallpaper-dark-1440.png'),
  })
  await closeLookSettings(dialog)
  await page.waitForTimeout(450)
  await page.screenshot({
    path: path.join(artifactDir, 'polish-phase16-wallpaper-dark-1440.png'),
  })

  // 5. A reload restores image, opacity and theme before the shell is shown.
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.locator('#bar').waitFor({ state: 'visible' })
  await waitWallpaper(page, true, 72)
  assert.equal(await page.locator('.studio-app').getAttribute('data-theme'), 'dark')
  assert.match(
    (await page.locator('.studio-wallpaper img').getAttribute('src')) || '',
    /^data:image\/webp;base64,/,
  )

  // 6. A storage quota failure is transactional: the existing wallpaper and
  //    opacity stay active and persisted, with an explicit inline error.
  dialog = await openLookSettings(page)
  await page.evaluate((key) => {
    const original = Storage.prototype.setItem
    window.__phase16RestoreStorage = () => {
      Storage.prototype.setItem = original
      delete window.__phase16RestoreStorage
    }
    Storage.prototype.setItem = function setItem(storageKey, value) {
      if (storageKey === key) throw new DOMException('Quota exceeded', 'QuotaExceededError')
      return original.call(this, storageKey, value)
    }
  }, WALLPAPER_KEY)
  await dialog.locator('#wallpaper-opacity').fill('23')
  const storageError = dialog.locator('.pp-wallpaper__feedback[data-tone="error"]')
  await storageError.waitFor({ state: 'visible' })
  assert.match(await storageError.innerText(), /本地存储空间不足/)
  assert.equal(await page.locator('.studio-app').getAttribute('data-wallpaper-opacity'), '72')
  assert.equal(
    await page.evaluate((key) => JSON.parse(localStorage.getItem(key)).opacity, WALLPAPER_KEY),
    72,
  )
  await page.evaluate(() => window.__phase16RestoreStorage?.())

  // Clearing removes the global layer while retaining the user's slider value.
  await dialog.getByRole('button', { name: '清除', exact: true }).click()
  await waitWallpaper(page, false, 72)
  assert.equal(await page.locator('.studio-wallpaper').count(), 0)
  assert.equal(await dialog.locator('.pp-wallpaper__preview').getAttribute('data-empty'), 'true')

  // Re-apply for compact-width screenshots and layout assertions.
  await dialog.locator('.pp-wallpaper__file').setInputFiles(wallpaperFile)
  await waitWallpaper(page, true, 72)
  await closeLookSettings(dialog)
  await page.setViewportSize({ width: 1024, height: 680 })
  await page.waitForTimeout(180)
  dialog = await openLookSettings(page)
  const compactSettings = await page.evaluate(() => {
    const panel = document.querySelector('dialog#panel[open]')
    const content = panel?.querySelector('#prefContent')
    const preview = panel?.querySelector('.pp-wallpaper__preview')
    return {
      panelScrollWidth: panel?.scrollWidth || 0,
      panelClientWidth: panel?.clientWidth || 0,
      contentScrollWidth: content?.scrollWidth || 0,
      contentClientWidth: content?.clientWidth || 0,
      previewWidth: preview?.getBoundingClientRect().width || 0,
    }
  })
  assert.ok(
    compactSettings.panelScrollWidth <= compactSettings.panelClientWidth + 1,
    'settings panel must not overflow at 1024px',
  )
  assert.ok(
    compactSettings.contentScrollWidth <= compactSettings.contentClientWidth + 1,
    'wallpaper settings must not overflow horizontally at 1024px',
  )
  assert.ok(compactSettings.previewWidth > 150)
  await page.screenshot({
    path: path.join(artifactDir, 'polish-phase16-settings-wallpaper-1024x680.png'),
  })
  await closeLookSettings(dialog)
  await page.waitForTimeout(350)
  const compactMetrics = await page.evaluate(() => ({
    width: innerWidth,
    scrollWidth: document.documentElement.scrollWidth,
    navRight: document.querySelector('#hNav')?.getBoundingClientRect().right,
    headerWidths: [...document.querySelectorAll('#navTree .rail-label')].map(
      (node) => node.getBoundingClientRect().width,
    ),
  }))
  assert.ok(compactMetrics.scrollWidth <= compactMetrics.width, 'compact shell must not overflow horizontally')
  assert.ok((compactMetrics.navRight || 0) <= compactMetrics.width)
  assert.ok(compactMetrics.headerWidths.length >= 3)
  assert.ok(
    Math.max(...compactMetrics.headerWidths) - Math.min(...compactMetrics.headerWidths) <= 1,
    'compact section headers must remain aligned',
  )
  await page.screenshot({
    path: path.join(artifactDir, 'polish-phase16-wallpaper-1024x680.png'),
  })

  // Collapsed rail keeps the same three category groups and active marker.
  await page.locator('#bar [data-action="nav"]').click()
  await page.locator('#navRail').waitFor({ state: 'visible' })
  assert.equal(await page.locator('#navRail .shortcut-group').count(), 3)
  const railMetrics = await page.evaluate(() => {
    const rail = document.querySelector('#navRail')
    const shortcuts = document.querySelector('#navRail > .shortcuts')
    return {
      railWidth: rail?.getBoundingClientRect().width,
      shortcutsRight: shortcuts?.getBoundingClientRect().right,
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth,
    }
  })
  assert.ok((railMetrics.railWidth || 0) <= 45)
  assert.ok((railMetrics.shortcutsRight || 0) <= (railMetrics.railWidth || 0) + 1)
  assert.ok(railMetrics.scrollWidth <= railMetrics.innerWidth)
  await page.screenshot({
    path: path.join(artifactDir, 'polish-phase16-rail-1024x680.png'),
  })

  // 7. System reduced motion disables the HUD animation and shortens the hold
  //    without removing the startup state or skip affordance.
  reducedContext = await browser.newContext({
    viewport: { width: 1024, height: 680 },
    reducedMotion: 'reduce',
    colorScheme: 'light',
  })
  const reducedPage = await reducedContext.newPage()
  reducedPage.on('pageerror', (error) => errors.push(`reduced pageerror: ${error}`))
  const reducedBootGate = await gateFirstBootstrap(reducedPage)
  const startedAt = Date.now()
  await reducedPage.goto(`${server.baseUrl}/#/`, { waitUntil: 'domcontentloaded' })
  const reducedBoot = reducedPage.locator('.studio-boot')
  await reducedBoot.waitFor({ state: 'visible' })
  await reducedBootGate.seen
  assert.equal(
    await reducedBoot.locator('.studio-boot__ring--inner').evaluate(
      (node) => getComputedStyle(node).animationName,
    ),
    'none',
  )
  assert.equal(
    await reducedBoot.locator('.studio-boot__scan').evaluate(
      (node) => getComputedStyle(node).animationName,
    ),
    'none',
  )
  assert.equal(
    await reducedBoot.getByRole('button', { name: /跳过动画/ }).isVisible(),
    true,
  )
  await reducedBootGate.release()
  await reducedPage.locator('#bar').waitFor({ state: 'visible' })
  await reducedBoot.waitFor({ state: 'detached' })
  assert.ok(Date.now() - startedAt < 5_000, 'reduced motion should not prolong startup')

  assert.deepEqual(errors, [])
  console.log('[studio-polish-phase16] browser verification passed')
}

main()
  .catch((error) => {
    console.error('[studio-polish-phase16] FAILED:', error)
    if (errors.length) {
      console.error('[studio-polish-phase16] page errors:', JSON.stringify(errors))
    }
    process.exitCode = 1
  })
  .finally(async () => {
    for (const activeContext of [context, reducedContext]) {
      try {
        await activeContext?.close()
      } catch {
        // ignore cleanup failures
      }
    }
    try {
      await browser?.close()
    } catch {
      // ignore cleanup failures
    }
    try {
      if (server) await stopRelay(server.child)
    } catch (error) {
      console.error('[studio-polish-phase16] cleanup warning:', error)
    }
    try {
      await removeRoot(root)
    } catch (error) {
      console.error('[studio-polish-phase16] cleanup warning:', error)
    }
  })
