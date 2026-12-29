// Eighteenth desktop polish pass: keep model-source information in the selector,
// move the operation-project dock above the composer, and verify long labels,
// compact status controls, system events, and long model names at 1440/1024/390.
//
// Run after `npm run build`:
//   node tests/e2e/studio-polish-phase18.mjs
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
    const rect = (element) => {
      if (!element) return null
      const box = element.getBoundingClientRect()
      return {
        left: box.left,
        top: box.top,
        right: box.right,
        bottom: box.bottom,
        width: box.width,
        height: box.height,
      }
    }
    const visible = (element) => {
      if (!element) return false
      const style = getComputedStyle(element)
      const box = element.getBoundingClientRect()
      return style.display !== 'none' && style.visibility !== 'hidden' && box.width > 0 && box.height > 0
    }
    const statusControls = Array.from(document.querySelectorAll('#status .row > *')).filter(visible)
    const statusOverlaps = []
    for (let index = 0; index < statusControls.length; index += 1) {
      for (let other = index + 1; other < statusControls.length; other += 1) {
        const a = statusControls[index]
        const b = statusControls[other]
        const aBox = a.getBoundingClientRect()
        const bBox = b.getBoundingClientRect()
        const overlapX = Math.min(aBox.right, bBox.right) - Math.max(aBox.left, bBox.left)
        const overlapY = Math.min(aBox.bottom, bBox.bottom) - Math.max(aBox.top, bBox.top)
        if (overlapX > 1 && overlapY > 1) {
          statusOverlaps.push({
            a: a.className || a.tagName,
            b: b.className || b.tagName,
            overlapX,
            overlapY,
          })
        }
      }
    }

    const projectBar = document.querySelector('.conv-project-bar')
    const projectMain = document.querySelector('.conv-project-bar-main')
    const projectActions = document.querySelector('.conv-project-bar-actions')
    const projectChip = document.querySelector('.conv-project-chip')
    const projectLabel = document.querySelector('.conv-project-label')
    const compose = document.querySelector('.conv-compose')
    const useFilter = document.querySelector('.conv-use-filter')
    const useFilterLabel = useFilter?.querySelector('.conv-use-filter-label') ?? null
    const terminal = document.querySelector('.conv-project-trigger')
    const badge = document.querySelector('.conv-recipient .conv-source-badge')
    const status = document.querySelector('#status')

    return {
      viewport: { width: innerWidth, height: innerHeight },
      scrollWidth: document.documentElement.scrollWidth,
      bodyScrollWidth: document.body.scrollWidth,
      normalBannerCount: document.querySelectorAll(
        '.conv-source-banner:not(.conv-source-banner--unavailable)',
      ).length,
      sourceBadge: badge
        ? {
            source: badge.getAttribute('data-source'),
            text: badge.textContent?.trim() ?? '',
            title: badge.getAttribute('title') ?? '',
          }
        : null,
      projectBar: rect(projectBar),
      projectMain: rect(projectMain),
      projectActions: rect(projectActions),
      projectChip: rect(projectChip),
      projectLabel: rect(projectLabel),
      projectLabelText: projectLabel?.textContent?.trim() ?? '',
      projectLabelScrollWidth: projectLabel?.scrollWidth ?? 0,
      projectLabelClientWidth: projectLabel?.clientWidth ?? 0,
      projectLabelStyle: projectLabel
        ? {
            overflow: getComputedStyle(projectLabel).overflow,
            textOverflow: getComputedStyle(projectLabel).textOverflow,
            whiteSpace: getComputedStyle(projectLabel).whiteSpace,
          }
        : null,
      compose: rect(compose),
      useFilter: rect(useFilter),
      useFilterVisible: visible(useFilter),
      useFilterLabelDisplay: useFilterLabel ? getComputedStyle(useFilterLabel).display : null,
      terminal: rect(terminal),
      terminalVisible: visible(terminal),
      status: rect(status),
      statusOverlaps,
      statusControls: statusControls.map((element) => ({
        name: element.className?.toString() ?? element.tagName,
        text: element.textContent?.trim().slice(0, 40) ?? '',
        box: rect(element),
      })),
    }
  })
}

function assertPageGeometry(snapshot, label) {
  assert.ok(
    snapshot.scrollWidth <= snapshot.viewport.width,
    `${label}: html horizontal overflow ${snapshot.scrollWidth} > ${snapshot.viewport.width}`,
  )
  assert.ok(
    snapshot.bodyScrollWidth <= snapshot.viewport.width,
    `${label}: body horizontal overflow ${snapshot.bodyScrollWidth} > ${snapshot.viewport.width}`,
  )
  assert.equal(snapshot.normalBannerCount, 0, `${label}: normal model source must not repeat as a banner`)
  assert.ok(snapshot.sourceBadge, `${label}: the model selector must keep its source badge`)
  assert.ok(snapshot.projectBar && snapshot.compose, `${label}: project dock and composer must exist`)
  const gap = snapshot.compose.top - snapshot.projectBar.bottom
  assert.ok(gap >= 6 && gap <= 18, `${label}: unexpected project-to-composer gap ${gap}px`)
  assert.ok(
    snapshot.projectBar.left >= -1 && snapshot.projectBar.right <= snapshot.viewport.width + 1,
    `${label}: project dock must stay inside the viewport`,
  )
  assert.ok(
    snapshot.projectChip.left >= snapshot.projectBar.left - 1 &&
      snapshot.projectChip.right <= snapshot.projectBar.right + 1,
    `${label}: project chip must stay inside the dock`,
  )
  if (snapshot.projectActions.width > 1) {
    assert.ok(
      snapshot.projectMain.right <= snapshot.projectActions.left + 1,
      `${label}: project controls overlap: main=${JSON.stringify(snapshot.projectMain)}, actions=${JSON.stringify(snapshot.projectActions)}`,
    )
  }
  assert.deepEqual(snapshot.statusOverlaps, [], `${label}: status bar controls overlap`)
  assert.ok(snapshot.status, `${label}: status bar must exist`)
  for (const control of snapshot.statusControls) {
    assert.ok(
      control.box.left >= snapshot.status.left - 1 &&
        control.box.right <= snapshot.status.right + 1,
      `${label}: status control escaped its bar: ${JSON.stringify(control)}`,
    )
  }
}

function assertLongProjectTruncates(snapshot, label) {
  assert.match(snapshot.projectLabelText, /PHASE18ALPHALONGCODE/)
  assert.match(snapshot.projectLabelText, /PHASE18BETALONGCODE/)
  assert.ok(
    snapshot.projectLabelScrollWidth > snapshot.projectLabelClientWidth + 1,
    `${label}: long project label should truncate`,
  )
  assert.deepEqual(snapshot.projectLabelStyle, {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  })
}

async function openProjectPopover(page) {
  await page.locator('.conv-project-chip').click()
  const popover = page.locator('.conv-pop--project')
  await popover.waitFor({ state: 'visible' })
  return popover
}

async function ensureProjectListVisible(page) {
  const nav = page.locator('#hNav')
  if (!(await nav.isVisible().catch(() => false))) {
    await page.locator('#bar [data-action="nav"]').click()
    await nav.waitFor({ state: 'visible' })
  }
  const projectList = page.locator('#repoList')
  if (!(await projectList.isVisible().catch(() => false))) {
    const toggle = page.locator('#hNav button[aria-controls="repoList"]')
    if ((await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click()
    await projectList.waitFor({ state: 'visible' })
  }
}

async function main() {
  server = await startRelay({ root, demoCatalog: true, fakeHarnesses: true })
  const api = apiFactory(server)
  ok(
    await api('POST', '/projects', {
      code: 'PHASE18ALPHALONGCODE',
      name: '用于验证对话页操作项目布局的长名称项目甲',
      path: makeRepo(root, 'PHASE18A'),
      allowedHarnesses: ['PI'],
    }),
    'create phase 18 project A',
  )
  ok(
    await api('POST', '/projects', {
      code: 'PHASE18BETALONGCODE',
      name: '用于验证对话页操作项目布局的长名称项目乙',
      path: makeRepo(root, 'PHASE18B'),
      allowedHarnesses: ['PI'],
    }),
    'create phase 18 project B',
  )
  const provider = ok(
    await api('POST', '/studio/providers', {
      name: 'PHASE18 长供应商',
      protocol: 'openai-compatible',
      endpoint: 'http://127.0.0.1:1/v1',
    }),
    'create phase 18 provider',
  ).item
  const longModel = ok(
    await api('POST', '/studio/models', {
      providerId: provider.id,
      code: 'phase18-long-model',
      name: 'PHASE18MODEL 超长模型名称用于验证窄窗不会把模型选择器挤出边框',
      contextWindow: 32768,
      vision: false,
      reasoning: false,
    }),
    'create phase 18 long model',
  ).item
  const modelTargets = ok(
    await api('GET', '/studio/targets?kind=model&limit=100'),
    'list phase 18 model targets',
  ).items
  assert.ok(
    modelTargets.some(
      (item) =>
        item.id === longModel.id ||
        (Array.isArray(item.models) && item.models.some((model) => model.id === longModel.id)),
    ),
    'long-name model target should be selectable',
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
  await page.locator('.conv-project-bar').waitFor({ state: 'visible' })

  // 1. New session: source lives only in the selector, and the project dock is
  //    above the composer with a visible gap.
  let snapshot = await layoutSnapshot(page)
  assertPageGeometry(snapshot, 'new session 1440')
  assert.ok(['real', 'opencode-go', 'demo'].includes(snapshot.sourceBadge.source))
  assert.equal(snapshot.terminalVisible, false)

  let popover = await openProjectPopover(page)
  const popoverBox = await popover.boundingBox()
  const viewport = page.viewportSize()
  assert.ok(popoverBox && viewport)
  assert.ok(popoverBox.x >= -1 && popoverBox.y >= -1)
  assert.ok(popoverBox.x + popoverBox.width <= viewport.width + 1)
  assert.ok(popoverBox.y + popoverBox.height <= viewport.height + 1)
  await popover.getByRole('button', { name: '全选', exact: true }).click()
  await popover.getByRole('button', { name: '应用操作项目', exact: true }).click()
  await popover.waitFor({ state: 'detached' })
  await page.waitForFunction(() => {
    const label = document.querySelector('.conv-project-label')?.textContent ?? ''
    return label.includes('PHASE18ALPHALONGCODE') && label.includes('PHASE18BETALONGCODE')
  })
  snapshot = await layoutSnapshot(page)
  assertPageGeometry(snapshot, 'new long projects 1440')
  assertLongProjectTruncates(snapshot, 'new long projects 1440')
  await page.screenshot({ path: path.join(artifactDir, 'polish-phase18-new-1440.png') })

  // 2. Minimum desktop and narrow windows preserve the dock and truncate the
  //    long project label without widening the page.
  for (const [width, height] of [
    [1024, 680],
    [390, 844],
  ]) {
    await page.setViewportSize({ width, height })
    await page.waitForTimeout(150)
    snapshot = await layoutSnapshot(page)
    assertPageGeometry(snapshot, `new long projects ${width}`)
    assertLongProjectTruncates(snapshot, `new long projects ${width}`)
    if (width === 390) {
      await page.screenshot({ path: path.join(artifactDir, 'polish-phase18-new-390.png') })
      popover = await openProjectPopover(page)
      const narrowBox = await popover.boundingBox()
      const narrowViewport = page.viewportSize()
      assert.ok(narrowBox && narrowViewport)
      assert.ok(narrowBox.x >= -1 && narrowBox.y >= -1)
      assert.ok(narrowBox.x + narrowBox.width <= narrowViewport.width + 1)
      assert.ok(narrowBox.y + narrowBox.height <= narrowViewport.height + 1)
      await page.keyboard.press('Escape')
      await popover.waitFor({ state: 'detached' })
    }
  }

  // 3. A sidebar conversation filter different from the operation project
  //    becomes an icon-only compact action at 390 and never squeezes the chip.
  await page.setViewportSize({ width: 1440, height: 960 })
  popover = await openProjectPopover(page)
  const apiOption = popover.getByRole('menuitemcheckbox', {
    name: /项目乙.*PHASE18BETALONGCODE/,
  })
  if ((await apiOption.getAttribute('aria-checked')) === 'true') await apiOption.click()
  await popover.getByRole('button', { name: '应用操作项目', exact: true }).click()
  await popover.waitFor({ state: 'detached' })
  await page.waitForFunction(
    () => document.querySelector('.conv-project-chip')?.getAttribute('data-operation-project') === 'PHASE18ALPHALONGCODE',
  )
  await ensureProjectListVisible(page)
  await page.locator('#repoList [data-action="filter"][data-name="PHASE18BETALONGCODE"]').click()
  await page.locator('.conv-use-filter').waitFor({ state: 'visible' })

  await page.setViewportSize({ width: 390, height: 844 })
  await page.waitForTimeout(150)
  snapshot = await layoutSnapshot(page)
  assertPageGeometry(snapshot, 'compact suggested project 390')
  assert.equal(snapshot.useFilterVisible, true)
  assert.equal(snapshot.useFilterLabelDisplay, 'none')
  assert.ok(snapshot.useFilter.width <= 34, `compact suggestion width: ${snapshot.useFilter.width}`)
  assert.ok(
    snapshot.projectChip.right <= snapshot.useFilter.left + 1,
    `project chip overlaps compact suggestion: chip=${JSON.stringify(snapshot.projectChip)}, action=${JSON.stringify(snapshot.useFilter)}`,
  )
  await page.locator('.conv-use-filter').click()
  await page.waitForFunction(
    () =>
      document.querySelector('.conv-project-chip')?.getAttribute('data-operation-project') ===
      'PHASE18BETALONGCODE',
  )
  await page.locator('.conv-use-filter').waitFor({ state: 'detached' })

  // 4. Existing conversation: the dock stays above the composer, keeps the
  //    terminal action, and long system-event summaries end in an ellipsis with
  //    the full text available from the title.
  await page.setViewportSize({ width: 1440, height: 960 })
  popover = await openProjectPopover(page)
  await popover.getByRole('button', { name: '全选', exact: true }).click()
  await popover.getByRole('button', { name: '应用操作项目', exact: true }).click()
  await popover.waitFor({ state: 'detached' })
  const fence = String.fromCharCode(96).repeat(3)
  await page.locator('#message').fill(
    [
      'PHASE18 对话页布局与去重回归',
      fence,
      `const phase18 = '${'x'.repeat(160)}'`,
      fence,
      '结尾检查',
    ].join('\n'),
  )
  await page.locator('.conv-sendbar .send').click()
  await page.waitForURL(/#\/conversations\/CNV-/, { timeout: 20_000 })
  await page.locator('.conv-reply').first().waitFor({ state: 'visible', timeout: 20_000 })
  await page.locator('.conv-project-bar').waitFor({ state: 'visible' })

  snapshot = await layoutSnapshot(page)
  assertPageGeometry(snapshot, 'conversation 1440')
  assert.equal(snapshot.terminalVisible, true)
  await page.screenshot({ path: path.join(artifactDir, 'polish-phase18-conversation-1440.png') })

  await page.setViewportSize({ width: 390, height: 844 })
  await page.waitForTimeout(150)
  snapshot = await layoutSnapshot(page)
  assertPageGeometry(snapshot, 'conversation 390')
  assert.equal(snapshot.terminalVisible, true)

  const activityRows = await page.locator('.conv-activity').evaluateAll((rows) =>
    rows.map((row) => {
      const summary = row.querySelector(':scope > summary')
      const path = summary?.querySelector('.tool-path')
      const pathStyle = path ? getComputedStyle(path) : null
      const summaryBox = summary?.getBoundingClientRect()
      const pathBox = path?.getBoundingClientRect()
      return {
        text: path?.textContent?.trim() ?? '',
        title: path?.getAttribute('title') ?? '',
        scrollWidth: path?.scrollWidth ?? 0,
        clientWidth: path?.clientWidth ?? 0,
        overflow: pathStyle?.overflow ?? '',
        textOverflow: pathStyle?.textOverflow ?? '',
        whiteSpace: pathStyle?.whiteSpace ?? '',
        pathLeft: pathBox?.left ?? 0,
        pathRight: pathBox?.right ?? 0,
        summaryLeft: summaryBox?.left ?? 0,
        summaryRight: summaryBox?.right ?? 0,
      }
    }),
  )
  assert.ok(activityRows.length > 0, 'project attach should produce a visible system event')
  const truncatedActivity = activityRows.find(
    (row) => row.scrollWidth > row.clientWidth + 1 && row.title === row.text,
  )
  assert.ok(truncatedActivity, `expected a long system-event summary to truncate: ${JSON.stringify(activityRows)}`)
  assert.equal(truncatedActivity.overflow, 'hidden')
  assert.equal(truncatedActivity.textOverflow, 'ellipsis')
  assert.equal(truncatedActivity.whiteSpace, 'nowrap')
  assert.ok(
    truncatedActivity.pathLeft >= truncatedActivity.summaryLeft - 1 &&
      truncatedActivity.pathRight <= truncatedActivity.summaryRight + 1,
    'system-event summary must stay inside its row',
  )
  await page.locator('.conv-activity > summary').first().click()
  const firstActivity = page.locator('.conv-activity').first()
  await firstActivity.locator(':scope > .conv-log').waitFor({ state: 'visible' })
  const logOverflow = await firstActivity.locator(':scope > .conv-log').evaluate((log) => ({
    scrollWidth: log.scrollWidth,
    clientWidth: log.clientWidth,
  }))
  assert.ok(
    logOverflow.scrollWidth <= logOverflow.clientWidth + 2,
    `expanded system-event log should fit: ${JSON.stringify(logOverflow)}`,
  )
  await page.screenshot({ path: path.join(artifactDir, 'polish-phase18-conversation-390.png') })

  // 5. A long model name stays inside the composer and retains its real-source
  //    badge instead of creating another source banner.
  await page.locator('.conv-recipient').first().click()
  const picker = page.locator('.conv-pop--recipient')
  await picker.waitFor({ state: 'visible' })
  await picker.locator('input[type="search"]').fill('PHASE18MODEL')
  const longModelRow = picker.locator('.conv-recipient-row').filter({ hasText: 'PHASE18MODEL' }).first()
  await longModelRow.waitFor({ state: 'visible' })
  await longModelRow.click()
  await picker.waitFor({ state: 'hidden' })
  await page.waitForFunction(() =>
    (document.querySelector('.conv-recipient')?.getAttribute('aria-label') ?? '').includes('PHASE18MODEL'),
  )
  snapshot = await layoutSnapshot(page)
  assertPageGeometry(snapshot, 'conversation long model 390')
  assert.equal(snapshot.sourceBadge.source, 'real')
  const recipientGeometry = await page.locator('.conv-recipient').first().evaluate((recipient) => {
    const label = recipient.querySelector(':scope > .ellipsis')
    const badge = recipient.querySelector(':scope > .conv-source-badge')
    const composer = recipient.closest('.conv-compose')
    const recipientBox = recipient.getBoundingClientRect()
    const composerBox = composer?.getBoundingClientRect()
    const labelBox = label?.getBoundingClientRect()
    const badgeBox = badge?.getBoundingClientRect()
    const labelStyle = label ? getComputedStyle(label) : null
    return {
      recipient: { left: recipientBox.left, right: recipientBox.right, width: recipientBox.width },
      composer: composerBox ? { left: composerBox.left, right: composerBox.right } : null,
      label: labelBox ? { left: labelBox.left, right: labelBox.right, width: labelBox.width } : null,
      badge: badgeBox ? { left: badgeBox.left, right: badgeBox.right, width: badgeBox.width } : null,
      overflow: labelStyle?.overflow ?? '',
      textOverflow: labelStyle?.textOverflow ?? '',
      whiteSpace: labelStyle?.whiteSpace ?? '',
    }
  })
  assert.ok(recipientGeometry.composer)
  assert.ok(
    recipientGeometry.recipient.left >= recipientGeometry.composer.left - 1 &&
      recipientGeometry.recipient.right <= recipientGeometry.composer.right + 1,
    `long model recipient escaped composer: ${JSON.stringify(recipientGeometry)}`,
  )
  assert.ok(recipientGeometry.label && recipientGeometry.badge)
  assert.ok(
    recipientGeometry.label.right <= recipientGeometry.badge.left + 1,
    `long model label overlaps its source badge: ${JSON.stringify(recipientGeometry)}`,
  )
  assert.ok(recipientGeometry.badge.right <= recipientGeometry.recipient.right + 1)
  assert.equal(recipientGeometry.overflow, 'hidden')
  assert.equal(recipientGeometry.textOverflow, 'ellipsis')
  assert.equal(recipientGeometry.whiteSpace, 'nowrap')

  assert.deepEqual(errors, [])
  console.log(
    'STUDIO_POLISH_PHASE18_PASS ' +
      JSON.stringify({
        activityRows: activityRows.length,
        widths: [1440, 1024, 390],
        screenshots: [
          'polish-phase18-new-1440.png',
          'polish-phase18-new-390.png',
          'polish-phase18-conversation-1440.png',
          'polish-phase18-conversation-390.png',
        ],
      }),
  )
}

main()
  .catch((error) => {
    console.error('[studio-polish-phase18] FAILED:', error)
    if (errors.length) console.error('[studio-polish-phase18] page errors:', JSON.stringify(errors))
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
      console.error('[studio-polish-phase18] cleanup warning:', error)
    }
    try {
      await removeRoot(root)
    } catch (error) {
      console.error('[studio-polish-phase18] cleanup warning:', error)
    }
  })
