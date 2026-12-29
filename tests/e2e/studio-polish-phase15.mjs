// Fifteenth desktop polish pass: plugin marketplace failure hierarchy,
// stable recovery controls, refresh progress, focus restoration and narrow
// window behavior.
//
// Run after `npm run build`:
//   node tests/e2e/studio-polish-phase15.mjs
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

const root = makeRoot('relay-ui')
const artifactDir = path.resolve('artifacts/desktop')
mkdirSync(artifactDir, { recursive: true })

let server = null
let browser = null
let context = null
const errors = []

async function fulfillJson(route, status, body) {
  await route.fulfill({
    status,
    contentType: 'application/json',
    body: JSON.stringify(body),
  })
}

function errorBody(code, message) {
  return { ok: false, error: { code, message } }
}

function card(page, pluginKey) {
  return page.locator(
    `dialog#panel[open] .plg-card[data-plugin="${pluginKey}"]`,
  )
}

function cardSelector(pluginKey) {
  return `dialog#panel[open] .plg-card[data-plugin="${pluginKey}"]`
}

async function waitAttr(page, selector, name, value, timeout = 20_000) {
  await page.waitForFunction(
    ([target, attribute, expected]) => {
      const node = document.querySelector(target)
      return Boolean(node && node.getAttribute(attribute) === expected)
    },
    [selector, name, value],
    { timeout },
  )
}

function assertBoxStable(before, after, label) {
  assert.ok(before && after, `${label} must remain measurable`)
  for (const key of ['x', 'y', 'width', 'height']) {
    assert.ok(
      Math.abs(before[key] - after[key]) <= 1,
      `${label} must not move (${key}): ${JSON.stringify({ before, after })}`,
    )
  }
}

async function relativeBox(locator, container) {
  const [box, containerBox] = await Promise.all([
    locator.boundingBox(),
    container.boundingBox(),
  ])
  if (!box || !containerBox) return null
  return {
    x: box.x - containerBox.x,
    y: box.y - containerBox.y,
    width: box.width,
    height: box.height,
  }
}

async function waitForAnimations(locator) {
  await locator.evaluate(async (node) => {
    const animations = node.getAnimations({ subtree: true })
    await Promise.all(animations.map((animation) => animation.finished.catch(() => undefined)))
  })
}

async function main() {
  server = await startRelay({ root })
  browser = await launchBrowser(false)
  context = await browser.newContext({ viewport: { width: 1440, height: 960 } })
  const page = await context.newPage()
  page.setDefaultTimeout(25_000)
  page.on('pageerror', (error) => errors.push(`pageerror: ${error}`))
  page.on('console', (message) => {
    if (message.type() !== 'error') return
    if (/Failed to load resource/i.test(message.text())) return
    errors.push(`console: ${message.text()}`)
  })

  let catalogLoadFailures = 1
  let catalogRefreshFailures = 0
  let catalogRefreshDelay = 0
  let installFailures = 0
  let toggleFailures = 0
  let uninstallFailures = 0

  const pluginApiPattern = /\/api\/v1\/studio\/plugins(?:\/[^?]*)?(?:\?.*)?$/
  await page.route(pluginApiPattern, async (route) => {
    const request = route.request()
    const method = request.method()
    const pathname = new URL(request.url()).pathname

    if (pathname.endsWith('/catalog') && method === 'GET') {
      if (catalogLoadFailures > 0) {
        catalogLoadFailures -= 1
        await fulfillJson(
          route,
          503,
          errorBody(
            'E2E_PLUGIN_CATALOG_LOAD',
            '技术详情：插件目录索引暂不可用（trace catalog-load-503）',
          ),
        )
        return
      }
      if (catalogRefreshFailures > 0) {
        catalogRefreshFailures -= 1
        if (catalogRefreshDelay > 0) {
          await new Promise((resolve) => setTimeout(resolve, catalogRefreshDelay))
        }
        await fulfillJson(
          route,
          503,
          errorBody(
            'E2E_PLUGIN_CATALOG_REFRESH',
            '技术详情：插件目录刷新超时（trace catalog-refresh-503）',
          ),
        )
        return
      }
      await route.continue()
      return
    }

    if (pathname.endsWith('/install') && method === 'POST' && installFailures > 0) {
      installFailures -= 1
      await fulfillJson(
        route,
        503,
        errorBody(
          'E2E_PLUGIN_INSTALL',
          '技术详情：安装事务未提交（trace install-503）',
        ),
      )
      return
    }

    if (method === 'PATCH' && toggleFailures > 0) {
      toggleFailures -= 1
      await fulfillJson(
        route,
        503,
        errorBody(
          'E2E_PLUGIN_TOGGLE',
          '技术详情：插件状态写入未提交（trace toggle-503）',
        ),
      )
      return
    }

    if (method === 'DELETE' && uninstallFailures > 0) {
      uninstallFailures -= 1
      await fulfillJson(
        route,
        503,
        errorBody(
          'E2E_PLUGIN_UNINSTALL',
          '技术详情：卸载事务已回滚（trace uninstall-503）',
        ),
      )
      return
    }

    await route.continue()
  })

  await page.goto(`${server.baseUrl}/#/`, { waitUntil: 'domcontentloaded' })
  await page.locator('#bar').waitFor({ state: 'visible' })
  await page.locator('#hNav').getByRole('button', { name: /技能库/ }).first().click()
  const dialog = page.locator('dialog#panel[open]')
  await dialog.waitFor({ state: 'visible' })
  await dialog.getByRole('button', { name: '插件市场', exact: true }).click()

  // 1. Initial catalog failure shows a readable result, keeps raw details
  //    collapsed, focuses the recovery action and restores focus after retry.
  const initialState = dialog.locator('.plg-state--error')
  await initialState.waitFor({ state: 'visible' })
  assert.match(await initialState.innerText(), /无法加载插件目录/)
  assert.match(await initialState.innerText(), /未能读取内置插件清单/)
  assert.doesNotMatch(await initialState.innerText(), /trace catalog-load-503/)
  assert.equal(await page.locator('.studio-toast').count(), 0)
  const initialDetails = initialState.locator('.plg-failure-details')
  assert.equal(await initialDetails.evaluate((node) => node.open), false)
  assert.match(
    await initialDetails.locator('code').textContent(),
    /trace catalog-load-503/,
  )
  assert.equal(
    await initialState.evaluate((node) => getComputedStyle(node).animationName),
    'plg-feedback-in',
  )
  await page.waitForFunction(
    () =>
      document.activeElement instanceof HTMLButtonElement &&
      Boolean(document.activeElement.closest('.plg-state--error')),
  )
  await initialState.getByRole('button', { name: '重试加载', exact: true }).click()
  await page.waitForFunction(
    () => document.querySelectorAll('dialog#panel[open] .plg-card').length === 6,
  )
  await page.waitForFunction(
    () => document.activeElement?.classList.contains('plg-refresh'),
  )

  // 2. Manual refresh shows progress without replacing the current catalog.
  //    Failure keeps cards and focus usable; retry returns focus to refresh.
  catalogRefreshFailures = 1
  catalogRefreshDelay = 280
  const refreshButton = dialog.getByRole('button', { name: '刷新插件目录', exact: true })
  await refreshButton.click()
  await page.waitForFunction(() => {
    const button = document.querySelector('dialog#panel[open] .plg-refresh')
    return (
      button instanceof HTMLButtonElement &&
      button.disabled &&
      button.getAttribute('aria-label') === '正在刷新插件目录' &&
      Boolean(button.querySelector('.page-spin'))
    )
  })
  const refreshError = dialog.locator('.plg-error')
  await refreshError.waitFor({ state: 'visible' })
  assert.equal(await dialog.locator('.plg-card').count(), 6)
  assert.match(await refreshError.innerText(), /刷新插件目录失败，已保留当前目录/)
  assert.match(await refreshError.innerText(), /稍后可再次刷新/)
  assert.doesNotMatch(await refreshError.innerText(), /trace catalog-refresh-503/)
  const refreshDetails = refreshError.locator('.plg-failure-details')
  assert.equal(await refreshDetails.evaluate((node) => node.open), false)
  assert.match(
    await refreshDetails.locator('code').textContent(),
    /trace catalog-refresh-503/,
  )
  await page.waitForFunction(
    () =>
      document.activeElement instanceof HTMLButtonElement &&
      Boolean(document.activeElement.closest('.plg-error')),
  )
  await refreshError.getByRole('button', { name: '重试刷新', exact: true }).click()
  await refreshError.waitFor({ state: 'detached' })
  await page.waitForFunction(
    () => document.activeElement?.classList.contains('plg-refresh'),
  )
  assert.equal(await dialog.locator('.plg-card').count(), 6)

  // 3. Install failure keeps the primary action in place, reveals the next
  //    step, and hides the transport error until requested.
  const apiCard = card(page, 'api-contract-kit')
  const installButton = apiCard.locator('[data-plugin-action="install"]')
  await installButton.scrollIntoViewIfNeeded()
  const installBefore = await installButton.boundingBox()
  installFailures = 1
  await installButton.click()
  const installFailure = apiCard.locator(
    '.plg-inline-error[data-plugin-failure="install"]',
  )
  await installFailure.waitFor({ state: 'visible' })
  assertBoxStable(
    installBefore,
    await installButton.boundingBox(),
    'install button after inline failure',
  )
  assert.match(await installFailure.innerText(), /安装失败，插件仍未安装/)
  assert.match(await installFailure.innerText(), /插件尚未安装，可直接再次尝试/)
  assert.doesNotMatch(await installFailure.innerText(), /trace install-503/)
  assert.equal(await page.locator('.studio-toast').count(), 0)
  const installDetails = installFailure.locator('.plg-failure-details')
  assert.equal(await installDetails.evaluate((node) => node.open), false)
  assert.match(await installDetails.locator('code').textContent(), /trace install-503/)
  assert.equal(await apiCard.getAttribute('data-installed'), 'false')
  assert.equal(
    await installFailure.evaluate((node) => getComputedStyle(node).animationName),
    'plg-feedback-in',
  )
  await page.waitForFunction(
    () => document.activeElement?.getAttribute('data-plugin-action') === 'install',
  )
  await installDetails.locator('summary').click()
  assert.equal(await installDetails.evaluate((node) => node.open), true)
  assert.equal(
    await installDetails.locator('code').evaluate(
      (node) => getComputedStyle(node).animationName,
    ),
    'plg-detail-in',
  )
  await page.screenshot({
    path: path.join(artifactDir, 'polish-phase15-install-error-1440.png'),
  })
  await installFailure
    .getByRole('button', { name: '重试安装插件 API 契约工具包' })
    .click()
  await waitAttr(page, cardSelector('api-contract-kit'), 'data-installed', 'true')
  await installFailure.waitFor({ state: 'detached' })
  await page.waitForFunction(
    () => document.activeElement?.getAttribute('role') === 'switch',
  )

  // 4. Toggle failures preserve both the real state and switch geometry.
  const toggle = apiCard.getByRole('switch', {
    name: '停用插件 API 契约工具包',
  })
  const toggleBefore = await toggle.boundingBox()
  toggleFailures = 1
  await toggle.click()
  const toggleFailure = apiCard.locator(
    '.plg-inline-error[data-plugin-failure="toggle"]',
  )
  await toggleFailure.waitFor({ state: 'visible' })
  assertBoxStable(
    toggleBefore,
    await toggle.boundingBox(),
    'toggle switch after inline failure',
  )
  assert.match(await toggleFailure.innerText(), /停用失败，当前仍已启用/)
  assert.match(await toggleFailure.innerText(), /当前仍保持启用，可直接重试停用/)
  assert.doesNotMatch(await toggleFailure.innerText(), /trace toggle-503/)
  assert.equal(await page.locator('.studio-toast').count(), 0)
  assert.equal(await apiCard.getAttribute('data-enabled'), 'true')
  assert.equal(
    await page.evaluate(() => document.activeElement?.getAttribute('role')),
    'switch',
  )
  await toggleFailure
    .getByRole('button', { name: '重试停用插件 API 契约工具包' })
    .click()
  await waitAttr(page, cardSelector('api-contract-kit'), 'data-enabled', 'false')
  await toggleFailure.waitFor({ state: 'detached' })
  await page.waitForFunction(
    () => document.activeElement?.getAttribute('role') === 'switch',
  )

  // 5. Uninstall failure retains the confirmation, moves only the card bottom,
  //    and leaves the retry control at the exact position of the confirm button.
  const uninstallButton = apiCard.getByRole('button', {
    name: '卸载插件 API 契约工具包',
    exact: true,
  })
  await uninstallButton.scrollIntoViewIfNeeded()
  await uninstallButton.click()
  const confirmGroup = apiCard.getByRole('group', {
    name: '确认卸载 API 契约工具包',
  })
  await confirmGroup.waitFor({ state: 'visible' })
  await waitForAnimations(confirmGroup)
  const confirmButton = confirmGroup.locator(
    '[data-plugin-action="confirm-uninstall"]',
  )
  const confirmBefore = await relativeBox(confirmButton, apiCard)
  uninstallFailures = 1
  await confirmButton.click()
  const confirmFailure = confirmGroup.locator('.plg-confirm-error')
  await confirmFailure.waitFor({ state: 'visible' })
  assertBoxStable(
    confirmBefore,
    await relativeBox(confirmButton, apiCard),
    'uninstall retry button after failure',
  )
  assert.match(await confirmFailure.innerText(), /卸载失败，插件与资源仍保留/)
  assert.match(await confirmFailure.innerText(), /确认区已保留，可直接重试卸载/)
  assert.doesNotMatch(await confirmFailure.innerText(), /trace uninstall-503/)
  assert.equal(await page.locator('.studio-toast').count(), 0)
  const confirmDetails = confirmFailure.locator('.plg-failure-details')
  assert.equal(await confirmDetails.evaluate((node) => node.open), false)
  assert.match(
    await confirmDetails.locator('code').textContent(),
    /trace uninstall-503/,
  )
  assert.equal(await apiCard.getAttribute('data-installed'), 'true')
  assert.equal(
    await page.evaluate(() => document.activeElement?.getAttribute('data-plugin-action')),
    'confirm-uninstall',
  )
  await page.screenshot({
    path: path.join(artifactDir, 'polish-phase15-uninstall-error-1440.png'),
  })
  await confirmGroup
    .getByRole('button', { name: '重试卸载插件 API 契约工具包' })
    .click()
  await waitAttr(page, cardSelector('api-contract-kit'), 'data-installed', 'false')
  await confirmGroup.waitFor({ state: 'detached' })
  await page.waitForFunction(
    () => document.activeElement?.getAttribute('data-plugin-action') === 'install',
  )

  // 6. Reduced motion disables the new feedback and detail animations.
  await page.evaluate(() => document.documentElement.setAttribute('data-reduce-motion', ''))
  installFailures = 1
  await apiCard
    .getByRole('button', { name: '安装插件 API 契约工具包', exact: true })
    .click()
  const reducedFailure = apiCard.locator(
    '.plg-inline-error[data-plugin-failure="install"]',
  )
  await reducedFailure.waitFor({ state: 'visible' })
  assert.equal(
    await reducedFailure.evaluate((node) => getComputedStyle(node).animationName),
    'none',
  )
  const reducedDetails = reducedFailure.locator('.plg-failure-details')
  assert.equal(
    await reducedDetails.locator('summary svg').evaluate(
      (node) => getComputedStyle(node).transitionDuration,
    ),
    '0s',
  )
  await reducedDetails.locator('summary').click()
  assert.equal(
    await reducedDetails.locator('code').evaluate(
      (node) => getComputedStyle(node).animationName,
    ),
    'none',
  )
  await page.evaluate(() => document.documentElement.removeAttribute('data-reduce-motion'))
  await reducedFailure
    .getByRole('button', { name: '重试安装插件 API 契约工具包' })
    .click()
  await waitAttr(page, cardSelector('api-contract-kit'), 'data-installed', 'true')
  await reducedFailure.waitFor({ state: 'detached' })

  // 7. At 1024x680 the confirmation, failure card and expanded details remain
  //    inside the content area without horizontal overflow.
  await page.setViewportSize({ width: 1024, height: 680 })
  const narrowUninstall = apiCard.getByRole('button', {
    name: '卸载插件 API 契约工具包',
    exact: true,
  })
  await narrowUninstall.scrollIntoViewIfNeeded()
  await narrowUninstall.click()
  const narrowConfirm = apiCard.getByRole('group', {
    name: '确认卸载 API 契约工具包',
  })
  await narrowConfirm.waitFor({ state: 'visible' })
  await narrowConfirm.scrollIntoViewIfNeeded()
  const confirmLayout = await narrowConfirm.evaluate((node) => {
    const card = node.closest('.plg-card')
    const actions = node.querySelector('.plg-confirm-actions')
    const cardRect = card?.getBoundingClientRect()
    const confirmRect = node.getBoundingClientRect()
    const actionsRect = actions?.getBoundingClientRect()
    return {
      cardOverflow: card ? card.scrollWidth - card.clientWidth : -1,
      confirmInsideCard:
        Boolean(cardRect && actionsRect) &&
        confirmRect.left >= cardRect.left - 1 &&
        confirmRect.right <= cardRect.right + 1 &&
        actionsRect.left >= cardRect.left - 1 &&
        actionsRect.right <= cardRect.right + 1,
    }
  })
  assert.ok(confirmLayout.cardOverflow <= 1, JSON.stringify(confirmLayout))
  assert.equal(confirmLayout.confirmInsideCard, true, JSON.stringify(confirmLayout))
  await page.keyboard.press('Escape')
  await narrowConfirm.waitFor({ state: 'detached' })

  toggleFailures = 1
  await apiCard
    .getByRole('switch', { name: '停用插件 API 契约工具包' })
    .click()
  const narrowFailure = apiCard.locator(
    '.plg-inline-error[data-plugin-failure="toggle"]',
  )
  await narrowFailure.waitFor({ state: 'visible' })
  const narrowDetails = narrowFailure.locator('.plg-failure-details')
  await narrowDetails.locator('summary').click()
  await narrowFailure
    .getByRole('button', { name: '重试停用插件 API 契约工具包' })
    .scrollIntoViewIfNeeded()
  const narrowLayout = await page.evaluate(() => {
    const dialog = document.querySelector('dialog#panel[open]')
    const content = dialog?.querySelector('.plg-content')
    const card = dialog?.querySelector('.plg-card[data-plugin="api-contract-kit"]')
    const failure = card?.querySelector('.plg-inline-error')
    const retry = failure?.querySelector('button')
    const code = failure?.querySelector('.plg-failure-details code')
    const contentRect = content?.getBoundingClientRect()
    const cardRect = card?.getBoundingClientRect()
    const failureRect = failure?.getBoundingClientRect()
    const retryRect = retry?.getBoundingClientRect()
    return {
      contentOverflow: content ? content.scrollWidth - content.clientWidth : -1,
      cardOverflow: card ? card.scrollWidth - card.clientWidth : -1,
      codeOverflow: code ? code.scrollWidth - code.clientWidth : -1,
      failureInsideCard:
        Boolean(cardRect && failureRect) &&
        failureRect.left >= cardRect.left - 1 &&
        failureRect.right <= cardRect.right + 1,
      retryVisible:
        Boolean(contentRect && retryRect) &&
        retryRect.top >= contentRect.top - 1 &&
        retryRect.bottom <= contentRect.bottom + 1 &&
        retryRect.left >= contentRect.left - 1 &&
        retryRect.right <= contentRect.right + 1,
    }
  })
  assert.ok(narrowLayout.contentOverflow <= 1, JSON.stringify(narrowLayout))
  assert.ok(narrowLayout.cardOverflow <= 1, JSON.stringify(narrowLayout))
  assert.ok(narrowLayout.codeOverflow <= 1, JSON.stringify(narrowLayout))
  assert.equal(narrowLayout.failureInsideCard, true, JSON.stringify(narrowLayout))
  assert.equal(narrowLayout.retryVisible, true, JSON.stringify(narrowLayout))
  await page.screenshot({
    path: path.join(artifactDir, 'polish-phase15-narrow-1024x680.png'),
  })

  assert.deepEqual(errors, [])
  console.log('[studio-polish-phase15] browser verification passed')
}

main()
  .catch((error) => {
    console.error('[studio-polish-phase15] FAILED:', error)
    if (errors.length) {
      console.error('[studio-polish-phase15] page errors:', JSON.stringify(errors))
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
      console.error('[studio-polish-phase15] cleanup warning:', error)
    }
    try {
      await removeRoot(root)
    } catch (error) {
      console.error('[studio-polish-phase15] cleanup warning:', error)
    }
  })
