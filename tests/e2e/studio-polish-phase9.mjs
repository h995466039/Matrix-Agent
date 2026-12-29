// Ninth desktop polish pass: Agent session pagination, request ordering,
// refresh failure recovery, keyboard continuity and reduced-motion behavior.
//
// Run after `npm run build`:
//   node tests/e2e/studio-polish-phase9.mjs
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {
  apiFactory,
  launchBrowser,
  makeRoot,
  ok,
  removeRoot,
  startRelay,
  stopRelay,
  waitFor,
} from '../ui/lib/harness.mjs'

const root = makeRoot('relay-ui')
const artifactDir = path.resolve('artifacts/desktop')
let server = null
let browser = null
let context = null
const errors = []

function makeSession(index, overrides = {}) {
  const timestamp = new Date(Date.UTC(2026, 11, 28, 12, 0, 0) - index * 60_000).toISOString()
  return {
    id: `AGS-PHASE9-${String(index).padStart(3, '0')}`,
    spaceId: null,
    projectId: null,
    worktreePath: null,
    worktreeId: null,
    conversationId: null,
    agentId: 'pi',
    profileId: null,
    mode: 'chat',
    title: `会话 ${index}`,
    state: 'idle',
    externalSessionId: null,
    model: 'test-model',
    effort: null,
    pid: null,
    launchArgv: [],
    envKeys: [],
    capabilities: {},
    lastActivityAt: timestamp,
    lastReadSeq: 0,
    createdAt: timestamp,
    updatedAt: timestamp,
    endedAt: null,
    exitCode: null,
    error: null,
    unread: false,
    needsAttention: false,
    runId: null,
    role: null,
    agentName: 'Pi',
    ...overrides,
  }
}

function deferred() {
  let resolve
  const promise = new Promise((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function okBody(items, nextCursor = null) {
  return {
    ok: true,
    data: { items, nextCursor },
  }
}

function errorBody(message) {
  return {
    ok: false,
    error: { code: 'E2E_AGENT_SESSIONS', message },
  }
}

async function fulfillJson(route, status, body) {
  await route.fulfill({
    status,
    contentType: 'application/json',
    body: JSON.stringify(body),
  })
}

async function installSessionListRoute(page, handler) {
  await page.route('**/api/v1/studio/agent-sessions*', async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    if (
      request.method() !== 'GET' ||
      url.pathname !== '/api/v1/studio/agent-sessions'
    ) {
      await route.continue()
      return
    }
    await handler(route, url)
  })
}

async function newPage(viewport) {
  const page = await context.newPage()
  if (viewport) await page.setViewportSize(viewport)
  page.setDefaultTimeout(30_000)
  page.on('pageerror', (error) => errors.push(`pageerror: ${error}`))
  page.on('console', (message) => {
    if (message.type() === 'error' && !/Failed to load resource/i.test(message.text())) {
      errors.push(`console: ${message.text()}`)
    }
  })
  return page
}

async function closePage(page) {
  await page.unrouteAll({ behavior: 'ignoreErrors' })
  await page.close()
}

async function openAgents(page) {
  await page.goto('/#/agents', { waitUntil: 'domcontentloaded' })
  await page.locator('[data-page="agents"]').waitFor({ state: 'visible' })
  return page.locator('section[aria-label="Agent 会话列表"]')
}

async function main() {
  fs.mkdirSync(artifactDir, { recursive: true })
  server = await startRelay({ root, fakeHarnesses: true })
  const api = apiFactory(server)
  ok(await api('GET', '/studio/agent-runtimes?refresh=1'), 'refresh agent runtimes')

  browser = await launchBrowser(false)
  context = await browser.newContext({
    baseURL: server.baseUrl,
    viewport: { width: 1440, height: 900 },
  })

  // -------------------------------------------------------------------------
  // 1. An initial failure never masquerades as an empty successful list.
  //    Only a successful empty response exposes the create-session empty state.
  // -------------------------------------------------------------------------
  {
    const page = await newPage()
    let requestCount = 0
    await installSessionListRoute(page, async (route) => {
      requestCount += 1
      if (requestCount === 1) {
        await fulfillJson(route, 503, errorBody('模拟会话服务暂时不可用'))
        return
      }
      await fulfillJson(route, 200, okBody([]))
    })

    const section = await openAgents(page)
    const error = section.locator('.cf-feedback-row .cf-error')
    await error.waitFor({ state: 'visible' })
    assert.match(await error.innerText(), /加载 Agent 会话失败.*模拟会话服务暂时不可用/)
    assert.equal(await section.locator('.cf-session-list').count(), 0)
    assert.equal(await section.locator('.cf-empty').count(), 0)
    assert.match(await section.locator('h3').innerText(), /^Agent 会话$/)
    await error.scrollIntoViewIfNeeded()
    await page.screenshot({
      path: path.join(artifactDir, 'polish-phase9-agents-initial-error-1440.png'),
    })

    await section.getByRole('button', { name: '重试', exact: true }).click()
    const empty = section.locator('.cf-empty')
    await empty.waitFor({ state: 'visible' })
    assert.match(await empty.innerText(), /还没有 Agent 会话/)
    assert.equal(await section.locator('.cf-feedback-row .cf-error').count(), 0)
    assert.match(await section.locator('h3').innerText(), /已载入 0 条/)
    await closePage(page)
  }

  // -------------------------------------------------------------------------
  // 2. The first page advertises 80 loaded items, consumes the backend cursor,
  //    keeps one busy state, appends the final item, exposes the end marker,
  //    and moves keyboard focus to the first newly appended action.
  // -------------------------------------------------------------------------
  {
    const page = await newPage()
    const firstPage = Array.from({ length: 80 }, (_, index) => makeSession(index + 1))
    const lastSession = makeSession(81)
    const requests = []
    let moreGate = null
    let moreStarted = false

    await installSessionListRoute(page, async (route, url) => {
      const cursor = url.searchParams.get('cursor')
      requests.push({
        q: url.searchParams.get('q'),
        cursor,
        limit: url.searchParams.get('limit'),
      })
      if (cursor === 'cursor-page-2') {
        moreStarted = true
        await moreGate.promise
        await fulfillJson(route, 200, okBody([lastSession]))
        return
      }
      await fulfillJson(route, 200, okBody(firstPage, 'cursor-page-2'))
    })

    const section = await openAgents(page)
    await section.locator('.cf-session-card').nth(79).waitFor({ state: 'visible' })
    assert.match(await section.locator('h3').innerText(), /已载入 80 条/)
    assert.match(await section.locator('.cf-session-paging-status').innerText(), /还有更早的会话/)

    const loadMore = section.getByRole('button', { name: '加载更多会话', exact: true })
    const loadMoreIcon = loadMore.locator('.cf-session-load-more-icon')
    assert.match(
      await loadMoreIcon.evaluate((node) => getComputedStyle(node).transitionProperty),
      /transform/,
    )
    await page.evaluate(() =>
      document.documentElement.setAttribute('data-reduce-motion', ''),
    )
    assert.equal(
      await loadMoreIcon.evaluate((node) => getComputedStyle(node).transitionProperty),
      'none',
    )
    assert.equal(
      await section
        .locator('.cf-session-paging')
        .evaluate((node) => getComputedStyle(node).animationName),
      'none',
    )
    await page.evaluate(() =>
      document.documentElement.removeAttribute('data-reduce-motion'),
    )

    await loadMore.scrollIntoViewIfNeeded()
    const scrollBefore = await page
      .locator('.cf-scroll.cf-content')
      .evaluate((node) => node.scrollTop)
    assert.ok(scrollBefore > 0, 'paging controls should be reachable at the list end')

    moreGate = deferred()
    await loadMore.click()
    await waitFor(() => moreStarted, 'load-more request to start')
    const busyButton = section.getByRole('button', {
      name: '正在加载更早会话…',
      exact: true,
    })
    await busyButton.waitFor({ state: 'visible' })
    assert.equal(await busyButton.isDisabled(), true)
    assert.equal(await section.locator('.cf-session-paging .page-spin').count(), 1)
    assert.equal(await section.locator('.cf-session-paging').getAttribute('aria-busy'), 'true')
    moreGate.resolve()

    await section.locator('.cf-session-card').nth(80).waitFor({ state: 'visible' })
    await section.locator('.cf-session-paging-end').waitFor({ state: 'visible' })
    assert.match(await section.locator('h3').innerText(), /已载入 81 条/)
    assert.match(await section.locator('.cf-session-paging').innerText(), /已加载全部会话/)
    assert.equal(await section.locator('.cf-session-card').count(), 81)
    assert.match(
      await section.locator('.cf-session-card').nth(80).innerText(),
      /会话 81/,
    )
    assert.deepEqual(
      requests.find((request) => request.cursor === 'cursor-page-2'),
      { q: null, cursor: 'cursor-page-2', limit: '80' },
    )
    await page.waitForFunction(() => {
      const active = document.activeElement
      return (
        active instanceof HTMLButtonElement &&
        active.textContent?.includes('打开') === true &&
        active.closest('.cf-session-card')?.textContent?.includes('会话 81') === true
      )
    })
    const scrollAfter = await page
      .locator('.cf-scroll.cf-content')
      .evaluate((node) => node.scrollTop)
    assert.ok(scrollAfter > 0, 'loading another page must not reset scroll to the top')
    await section.locator('.cf-session-paging').scrollIntoViewIfNeeded()
    await page.screenshot({
      path: path.join(artifactDir, 'polish-phase9-agents-paging-1440.png'),
    })
    await closePage(page)
  }

  // -------------------------------------------------------------------------
  // 3. Load-more failure keeps the existing rows and cursor, and retries in
  //    place without replacing the list or creating a second error surface.
  // -------------------------------------------------------------------------
  {
    const page = await newPage()
    const firstPage = Array.from({ length: 80 }, (_, index) => makeSession(index + 1))
    let failMore = true
    await installSessionListRoute(page, async (route, url) => {
      if (url.searchParams.get('cursor') === 'cursor-page-2') {
        if (failMore) {
          await fulfillJson(route, 503, errorBody('模拟续页请求失败'))
        } else {
          await fulfillJson(route, 200, okBody([makeSession(81)]))
        }
        return
      }
      await fulfillJson(route, 200, okBody(firstPage, 'cursor-page-2'))
    })

    const section = await openAgents(page)
    await section.locator('.cf-session-card').nth(79).waitFor({ state: 'visible' })
    await section.getByRole('button', { name: '加载更多会话', exact: true }).click()
    const error = section.locator('.cf-session-paging-error')
    await error.waitFor({ state: 'visible' })
    assert.match(await error.innerText(), /加载更多会话失败.*模拟续页请求失败/)
    assert.equal(await section.locator('.cf-session-card').count(), 80)
    assert.match(await section.locator('h3').innerText(), /已载入 80 条/)
    const retryMore = section.getByRole('button', {
      name: '重试加载更多',
      exact: true,
    })
    assert.equal(await retryMore.count(), 1)
    await page.waitForFunction(() =>
      document.activeElement?.textContent?.includes('重试加载更多'),
    )

    failMore = false
    await retryMore.click()
    await section.locator('.cf-session-paging-end').waitFor({ state: 'visible' })
    assert.equal(await section.locator('.cf-session-card').count(), 81)
    assert.equal(await section.locator('.cf-session-paging-error').count(), 0)
    await closePage(page)
  }

  // -------------------------------------------------------------------------
  // 4. Refresh failure retains every loaded page and names the last successful
  //    update. Retry preserves the already loaded pages instead of collapsing
  //    back to the first response page.
  // -------------------------------------------------------------------------
  {
    const page = await newPage()
    const firstPage = Array.from({ length: 80 }, (_, index) => makeSession(index + 1))
    let failRefresh = false
    await installSessionListRoute(page, async (route, url) => {
      if (url.searchParams.get('cursor') === 'cursor-page-2') {
        await fulfillJson(route, 200, okBody([makeSession(81)]))
        return
      }
      if (failRefresh) {
        await fulfillJson(route, 503, errorBody('模拟刷新会话失败'))
        return
      }
      await fulfillJson(route, 200, okBody(firstPage, 'cursor-page-2'))
    })

    const section = await openAgents(page)
    await section.locator('.cf-session-card').nth(79).waitFor({ state: 'visible' })
    await section.getByRole('button', { name: '加载更多会话', exact: true }).click()
    await section.locator('.cf-session-paging-end').waitFor({ state: 'visible' })
    assert.equal(await section.locator('.cf-session-card').count(), 81)

    failRefresh = true
    await section.getByRole('button', { name: '刷新会话', exact: true }).click()
    const error = section.locator('.cf-feedback-row .cf-error')
    await error.waitFor({ state: 'visible' })
    const errorText = await error.innerText()
    assert.match(errorText, /刷新 Agent 会话失败，当前显示上次结果/)
    assert.match(errorText, /上次成功更新/)
    assert.match(errorText, /模拟刷新会话失败/)
    assert.equal(await section.locator('.cf-session-card').count(), 81)
    assert.equal(await section.locator('.cf-empty').count(), 0)
    assert.match(await section.locator('.cf-session-paging').innerText(), /已加载全部会话/)
    await page.screenshot({
      path: path.join(artifactDir, 'polish-phase9-agents-refresh-error-1440.png'),
    })

    failRefresh = false
    await section.locator('.cf-feedback-row').getByRole('button', { name: '重试', exact: true }).click()
    await error.waitFor({ state: 'hidden' })
    assert.equal(await section.locator('.cf-session-card').count(), 81)
    assert.match(await section.locator('.cf-session-paging').innerText(), /已加载全部会话/)
    await closePage(page)
  }

  // -------------------------------------------------------------------------
  // 5. An older search response, including an older error, cannot replace the
  //    newest query. A pending load-more request is also invalidated when the
  //    filter changes, so cursor pages cannot leak across query snapshots.
  // -------------------------------------------------------------------------
  {
    const page = await newPage()
    const firstPage = Array.from({ length: 80 }, (_, index) => makeSession(index + 1))
    const held = new Map()
    const waiters = new Map()
    let heldMore = null
    let moreStarted = false

    const hold = (key) => {
      const gate = deferred()
      held.set(key, gate)
      waiters.get(key)?.()
      return gate
    }
    const waitForHold = (key) =>
      new Promise((resolve) => {
        if (held.has(key)) resolve()
        else waiters.set(key, resolve)
      })

    await installSessionListRoute(page, async (route, url) => {
      const q = url.searchParams.get('q')
      const cursor = url.searchParams.get('cursor')
      if (cursor === 'cursor-page-2') {
        moreStarted = true
        await heldMore.promise
        await fulfillJson(route, 200, okBody([makeSession(81)]))
        return
      }
      if (q === 'ALPHA') {
        const gate = hold(q)
        await gate.promise
        await fulfillJson(
          route,
          200,
          okBody([makeSession(1, { title: 'ALPHA 过期结果' })]),
        )
        return
      }
      if (q === 'OLDERR') {
        const gate = hold(q)
        await gate.promise
        await fulfillJson(route, 503, errorBody('过期请求错误'))
        return
      }
      if (q === 'SEARCH81') {
        await fulfillJson(
          route,
          200,
          okBody([makeSession(81, { title: 'SEARCH81 目标' })]),
        )
        return
      }
      if (q === 'SEARCH82') {
        await fulfillJson(
          route,
          200,
          okBody([makeSession(82, { title: 'SEARCH82 新目标' })]),
        )
        return
      }
      await fulfillJson(route, 200, okBody(firstPage, 'cursor-page-2'))
    })

    const section = await openAgents(page)
    await section.locator('.cf-session-card').nth(79).waitFor({ state: 'visible' })
    const search = section.getByRole('textbox', { name: '搜索会话' })

    heldMore = deferred()
    await section.getByRole('button', { name: '加载更多会话', exact: true }).click()
    await waitFor(() => moreStarted, 'load-more request to start before filter change')
    await search.fill('SEARCH81')
    const alpha = waitForHold('ALPHA')
    await search.fill('ALPHA')
    await alpha
    await search.fill('SEARCH81')
    await section.getByText('SEARCH81 目标', { exact: true }).waitFor({ state: 'visible' })
    heldMore.resolve()
    await page.waitForTimeout(150)
    assert.equal(await section.locator('.cf-session-card').count(), 1)
    assert.match(await section.locator('h3').innerText(), /已载入 1 条/)
    assert.equal(await section.getByText('会话 81', { exact: true }).count(), 0)

    held.get('ALPHA').resolve()
    await page.waitForTimeout(200)
    assert.equal(await section.locator('.cf-session-card').count(), 1)
    assert.equal(await section.getByText('SEARCH81 目标', { exact: true }).count(), 1)
    assert.equal(await section.getByText('ALPHA 过期结果', { exact: true }).count(), 0)
    assert.match(await section.locator('h3').innerText(), /已载入 1 条/)

    const oldError = waitForHold('OLDERR')
    await search.fill('OLDERR')
    await oldError
    await search.fill('SEARCH82')
    await section.getByText('SEARCH82 新目标', { exact: true }).waitFor({ state: 'visible' })
    held.get('OLDERR').resolve()
    await page.waitForTimeout(200)
    assert.equal(await section.getByText('SEARCH82 新目标', { exact: true }).count(), 1)
    assert.equal(await section.getByText('SEARCH81 目标', { exact: true }).count(), 0)
    assert.equal(await section.locator('.cf-feedback-row .cf-error').count(), 0)
    assert.equal(
      await section.getByRole('button', { name: '刷新会话', exact: true }).isDisabled(),
      false,
    )
    assert.equal(await section.locator('.cf-session-paging').getAttribute('aria-busy'), null)
    await page.screenshot({
      path: path.join(artifactDir, 'polish-phase9-agents-stale-race-1440.png'),
    })
    await closePage(page)
  }

  // -------------------------------------------------------------------------
  // 6. Paging controls remain readable and contained at a narrow desktop width.
  // -------------------------------------------------------------------------
  {
    const page = await newPage({ width: 390, height: 844 })
    await installSessionListRoute(page, async (route) => {
      await fulfillJson(
        route,
        200,
        okBody([makeSession(1), makeSession(2), makeSession(3)], 'cursor-page-2'),
      )
    })

    const section = await openAgents(page)
    const paging = section.locator('.cf-session-paging')
    await paging.waitFor({ state: 'visible' })
    await paging.scrollIntoViewIfNeeded()
    const layout = await page.evaluate(() => {
      const root = document.documentElement
      const pagingBox = document.querySelector('.cf-session-paging')?.getBoundingClientRect()
      const sectionBox = document
        .querySelector('section[aria-label="Agent 会话列表"]')
        ?.getBoundingClientRect()
      return {
        overflow: Math.max(root.scrollWidth - root.clientWidth, 0),
        pagingLeft: pagingBox?.left ?? -1,
        pagingRight: pagingBox?.right ?? 9999,
        sectionLeft: sectionBox?.left ?? 0,
        sectionRight: sectionBox?.right ?? 0,
      }
    })
    assert.ok(layout.overflow <= 1, `agents page overflowed at 390px: ${layout.overflow}`)
    assert.ok(layout.pagingLeft >= layout.sectionLeft - 1)
    assert.ok(layout.pagingRight <= layout.sectionRight + 1)
    assert.match(await paging.innerText(), /已载入 3 条/)
    await page.screenshot({
      path: path.join(artifactDir, 'polish-phase9-agents-paging-390.png'),
    })
    await closePage(page)
  }

  assert.deepEqual(errors, [])
  console.log('[studio-polish-phase9] browser verification passed')
}

main()
  .catch((error) => {
    console.error('[studio-polish-phase9] FAILED:', error)
    if (errors.length) {
      console.error('[studio-polish-phase9] page errors:', JSON.stringify(errors))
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
      console.error('[studio-polish-phase9] cleanup warning:', error)
    }
    try {
      await removeRoot(root)
    } catch (error) {
      console.error('[studio-polish-phase9] cleanup warning:', error)
    }
  })
