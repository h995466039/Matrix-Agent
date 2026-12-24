import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import Fastify from 'fastify'
import { ApiError, sendError } from '../src/errors.js'
import {
  BrowserRuntime,
  BrowserRuntimeError,
  discoverBrowserExecutable,
  normalizeBrowserUrl,
  parseKeyboardShortcut,
} from '../src/studio/browser-runtime.js'
import { registerStudioBrowserRoutes } from '../src/studio/browser-routes.js'
import { createTestApp, makeTempDir } from './helper.js'

type TestInstance = Awaited<ReturnType<typeof createTestApp>>
type TestApp = TestInstance['app']

function key(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2)}`
}

const HOME_HTML = `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>Browser Runtime Home</title>
  <style>
    html, body { margin: 0; padding: 0; }
    #name { position: absolute; left: 40px; top: 40px; width: 300px; height: 36px; font-size: 16px; box-sizing: border-box; }
    #hit { position: absolute; left: 40px; top: 120px; width: 200px; height: 60px; font-size: 16px; background: #dddddd; }
    #tall { height: 2000px; width: 10px; }
  </style>
</head>
<body>
  <input id="name" aria-label="name">
  <button id="hit">Click me</button>
  <div id="tall"></div>
  <script>
    console.log('console-ready');
    console.warn('console-warn');
    fetch('/api/data').then(function (r) { return r.json(); }).then(function (d) { console.log('data:' + d.value); });
    var nameInput = document.getElementById('name');
    nameInput.addEventListener('input', function () { console.log('input:' + nameInput.value); });
    nameInput.addEventListener('keydown', function (e) { console.log('key:' + e.key + '|ctrl=' + e.ctrlKey); });
    var hit = document.getElementById('hit');
    hit.addEventListener('click', function () {
      hit.textContent = 'Clicked';
      hit.style.background = '#c0f868';
      console.log('clicked');
    });
    hit.addEventListener('dblclick', function () { console.log('dblclicked'); });
    var lastScrollLog = 0;
    window.addEventListener('scroll', function () {
      var now = Date.now();
      if (now - lastScrollLog > 150) {
        lastScrollLog = now;
        console.log('scroll:' + Math.round(window.scrollY));
      }
    });
  </script>
</body>
</html>`

const SECOND_HTML = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Second Page</title></head>
<body>
  <h1>Second</h1>
  <a id="home-link" href="/">home</a>
  <script>console.log('second-page');</script>
</body>
</html>`

async function startFixtureServer(): Promise<{
  baseUrl: string
  close: () => Promise<void>
}> {
  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    if (url.pathname === '/') {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
      response.end(HOME_HTML)
      return
    }
    if (url.pathname === '/second') {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
      response.end(SECOND_HTML)
      return
    }
    if (url.pathname === '/api/data') {
      response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      response.end(JSON.stringify({ value: 'ok' }))
      return
    }
    if (url.pathname === '/favicon.ico') {
      response.writeHead(204)
      response.end()
      return
    }
    response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
    response.end('not found')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: async () => {
      server.closeAllConnections?.()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

async function waitFor<T>(
  probe: () => Promise<T | undefined | null | false> | T | undefined | null | false,
  timeoutMs = 5_000,
  label = 'condition',
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let last: unknown
  while (Date.now() < deadline) {
    const value = await probe()
    if (value) return value
    last = value
    await new Promise((resolve) => setTimeout(resolve, 60))
  }
  throw new Error(`Timed out waiting for ${label}; last=${String(last)}`)
}

async function waitUntil(probe: () => boolean | Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  await waitFor(async () => (await probe()) || false, timeoutMs)
}

function header(keyName: string): Record<string, string> {
  return { 'idempotency-key': key(keyName) }
}

async function post(app: TestApp, url: string, payload: unknown, idempotencyKey = key('post')) {
  return app.inject({
    method: 'POST',
    url,
    headers: { 'idempotency-key': idempotencyKey },
    payload: payload as any,
  })
}

async function get(app: TestApp, url: string) {
  return app.inject({ method: 'GET', url })
}

test('browser policy: only http/https/about:blank, bounded input, and strict keyboard shortcuts', () => {
  assert.equal(normalizeBrowserUrl('  https://example.com/path?q=1#frag  '), 'https://example.com/path?q=1#frag')
  assert.equal(normalizeBrowserUrl('http://example.com'), 'http://example.com/')
  assert.equal(normalizeBrowserUrl('about:blank'), 'about:blank')
  assert.equal(normalizeBrowserUrl('http://127.0.0.1:8080/a'), 'http://127.0.0.1:8080/a')

  const rejected = [
    'file:///C:/Windows/win.ini',
    'file://server/share/page.html',
    'javascript:alert(1)',
    'data:text/html,<h1>local</h1>',
    'ftp://example.com/file',
    'chrome://settings',
    'chrome-extension://abc/page.html',
    'view-source:http://example.com/',
    'about:version',
    'blob:http://example.com/123',
    'not a url',
    '',
    'http://user:password@example.com/',
    `https://example.com/${'a'.repeat(2_100)}`,
    'http://example.com/\nheader',
  ]
  for (const url of rejected) {
    assert.throws(
      () => normalizeBrowserUrl(url),
      (error: unknown) =>
        error instanceof BrowserRuntimeError &&
        error.statusCode === 400 &&
        error.code === 'VALIDATION_ERROR',
      `expected rejection for ${JSON.stringify(url.slice(0, 80))}`,
    )
  }

  const selectAll = parseKeyboardShortcut('Control+A')
  assert.equal(selectAll.modifiers, 2)
  assert.equal(selectAll.key, 'a')
  assert.equal(selectAll.code, 'KeyA')
  assert.equal(selectAll.vk, 65)
  assert.equal(selectAll.text, undefined)

  const undoRedo = parseKeyboardShortcut('Control+Shift+Z')
  assert.equal(undoRedo.modifiers, 10)
  assert.equal(undoRedo.key, 'Z')
  assert.equal(undoRedo.text, undefined)

  const enter = parseKeyboardShortcut('Enter')
  assert.equal(enter.key, 'Enter')
  assert.equal(enter.vk, 13)
  assert.equal(enter.text, '\r')

  const letter = parseKeyboardShortcut('a')
  assert.equal(letter.key, 'a')
  assert.equal(letter.code, 'KeyA')
  assert.equal(letter.text, 'a')

  const plus = parseKeyboardShortcut('Control++')
  assert.equal(plus.modifiers, 2)
  assert.equal(plus.key, '+')

  for (const bad of ['', 'Foo+A', 'Control+', 'Hyper+A', 'NotAKey']) {
    assert.throws(
      () => parseKeyboardShortcut(bad),
      (error: unknown) => error instanceof BrowserRuntimeError && error.statusCode === 400,
      `expected rejection for shortcut ${JSON.stringify(bad)}`,
    )
  }
})

test('browser discovery: MATRIX_BROWSER_EXECUTABLE override wins and a bad override never silently falls back', () => {
  const override = discoverBrowserExecutable({ env: { MATRIX_BROWSER_EXECUTABLE: process.execPath } })
  assert.equal(override.available, true)
  if (override.available) {
    assert.equal(override.executable.path, process.execPath)
    assert.equal(override.executable.explicit, true)
  }

  const missing = path.join(makeTempDir('relay-browser-discovery-'), 'missing-browser.exe')
  const broken = discoverBrowserExecutable({ env: { MATRIX_BROWSER_EXECUTABLE: missing } })
  assert.deepEqual(broken, { available: false, reason: 'override-not-found', configuredPath: missing })
})

test('browser runtime unavailable: validation still runs, and no fake browser or profile is created', async () => {
  const root = makeTempDir('relay-browser-unavailable-')
  const profileRoot = path.join(root, 'profiles')
  const missing = path.join(root, 'definitely-not-installed-browser.exe')
  const runtime = new BrowserRuntime({
    env: { ...process.env, MATRIX_BROWSER_EXECUTABLE: missing },
    profileRoot,
  })
  assert.equal(runtime.available, false)
  assert.equal(runtime.activeCount, 0)

  await assert.rejects(
    () => runtime.create('CNV-TEST', 'file:///C:/Windows/win.ini'),
    (error: unknown) =>
      error instanceof BrowserRuntimeError &&
      error.statusCode === 400 &&
      error.code === 'VALIDATION_ERROR',
  )
  await assert.rejects(
    () => runtime.create('CNV-TEST', 'https://example.com/'),
    (error: unknown) =>
      error instanceof BrowserRuntimeError &&
      error.statusCode === 409 &&
      error.code === 'ACTION_NOT_AVAILABLE' &&
      (error.details as any)?.executor === 'unavailable' &&
      (error.details as any)?.reason === 'override-not-found',
  )
  assert.equal(runtime.activeCount, 0)
  assert.equal(fs.existsSync(profileRoot), false)
  await runtime.close()
})

test('browser executor (real local Edge/Chrome): launch, CDP navigation, input, screenshot, records, errors and cleanup', async (t: TestContext) => {
  const discovery = discoverBrowserExecutable()
  if (!discovery.available) {
    t.skip(`No local Edge/Chrome/Chromium found (${discovery.reason}); real browser acceptance is skipped, not faked.`)
    return
  }

  const root = makeTempDir('relay-browser-runtime-')
  const profileRoot = path.join(root, 'browser-profiles')
  const server = await startFixtureServer()
  // createTestApp supplies the real database, migrations and Studio service.
  // A separate Fastify instance mounts only the browser routes under test so
  // this test does not depend on the host app's route integration.
  const workspace = await createTestApp(root)
  const { services } = workspace
  const app = Fastify({ logger: false })
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof ApiError) return sendError(reply, error)
    const message = error instanceof Error ? error.message : String(error)
    return reply.code(500).type('application/json; charset=utf-8').send({
      ok: false,
      error: { code: 'INTERNAL_ERROR', message, messageEn: message },
      serverTime: new Date().toISOString(),
    })
  })
  const runtime = new BrowserRuntime({
    db: services.db,
    env: { ...process.env, MATRIX_BROWSER_EXECUTABLE: discovery.executable.path },
    profileRoot,
    persistDelayMs: 15,
  })
  t.after(async () => {
    await app.close().catch(() => undefined)
    await workspace.close().catch(() => undefined)
    await server.close().catch(() => undefined)
  })
  registerStudioBrowserRoutes(app, services, '/api/v1', { runtime })

  // ----- conversation + validation ----------------------------------------
  const createdConversation = await services.studio.createConversation({})
  const conversationId = createdConversation.conversation.id as string
  const base = `/api/v1/studio/conversations/${conversationId}/browsers`

  const fileUrl = await post(app, base, { url: 'file:///C:/Windows/win.ini' })
  assert.equal(fileUrl.statusCode, 400, fileUrl.body)
  assert.equal(fileUrl.json().error.code, 'VALIDATION_ERROR')
  const scriptUrl = await post(app, base, { url: 'javascript:alert(1)' })
  assert.equal(scriptUrl.statusCode, 400, scriptUrl.body)
  const badScope = await post(app, base, { scope: { conversationId: 'CNV-OTHER' }, url: `${server.baseUrl}/` })
  assert.equal(badScope.statusCode, 400, badScope.body)
  assert.equal(badScope.json().error.code, 'VALIDATION_ERROR')
  const missingKey = await app.inject({ method: 'POST', url: base, payload: { url: `${server.baseUrl}/` } })
  assert.equal(missingKey.statusCode, 400, missingKey.body)
  const noBrowserRows = services.db
    .prepare('SELECT COUNT(*) AS count FROM studio_browser_sessions WHERE cid = ?')
    .get(conversationId) as { count: number }
  assert.equal(Number(noBrowserRows.count), 0)
  assert.equal(runtime.activeCount, 0)

  // ----- launch + initial real navigation ---------------------------------
  const createKey = key('create')
  const created = await post(
    app,
    base,
    { scope: { conversationId }, url: `${server.baseUrl}/` },
    createKey,
  )
  assert.equal(created.statusCode, 201, created.body)
  let view = created.json().data
  const browserId = view.browserId as string
  assert.match(browserId, /^BRW-/)
  assert.equal(view.state, 'open')
  assert.equal(view.url, `${server.baseUrl}/`)
  assert.equal(view.title, 'Browser Runtime Home')
  assert.equal(view.loading, false)
  assert.deepEqual(view.viewport, { width: 1280, height: 800 })
  assert.ok(view.pageRevision >= 1)
  assert.equal(runtime.activeCount, 1)

  const diag = runtime.diagnostics(browserId)
  assert.ok(diag?.pid && diag.pid > 0)
  assert.ok(diag?.debugPort && diag.debugPort > 0)
  assert.ok(diag?.profileDir && fs.existsSync(diag.profileDir))
  assert.ok(!diag.profileDir.startsWith(process.cwd()), 'profile must live under the isolated temp root')
  assert.ok(diag.profileDir.startsWith(profileRoot))
  const firstPid = diag.pid
  const firstPort = diag.debugPort
  const firstProfileDir = diag.profileDir

  // Replaying the same Idempotency-Key must not launch a second browser.
  const replay = await post(app, base, { scope: { conversationId }, url: `${server.baseUrl}/` }, createKey)
  assert.equal(replay.statusCode, 201, replay.body)
  assert.equal(replay.json().data.browserId, browserId)
  assert.equal(runtime.activeCount, 1)

  // A second session always gets a different process, port and profile dir.
  const secondBrowser = await post(app, base, { url: 'about:blank' })
  assert.equal(secondBrowser.statusCode, 201, secondBrowser.body)
  const secondId = secondBrowser.json().data.browserId as string
  assert.notEqual(secondId, browserId)
  const secondDiag = runtime.diagnostics(secondId)
  assert.ok(secondDiag?.pid && secondDiag.pid !== firstPid)
  assert.ok(secondDiag?.debugPort && secondDiag.debugPort !== firstPort)
  assert.ok(secondDiag?.profileDir && secondDiag.profileDir !== firstProfileDir)
  assert.equal(runtime.activeCount, 2)
  const secondView = secondBrowser.json().data
  assert.equal(secondView.title, '')
  assert.equal(secondView.url, 'about:blank')
  const closedSecond = await app.inject({
    method: 'DELETE',
    url: `${base}/${secondId}`,
    headers: header('close-second'),
  })
  assert.equal(closedSecond.statusCode, 200, closedSecond.body)
  assert.equal(closedSecond.json().data.state, 'closed')
  await waitUntil(() => !fs.existsSync(secondDiag!.profileDir!))
  assert.equal(runtime.activeCount, 1)

  // ----- screenshot --------------------------------------------------------
  const firstShot = await get(app, `${base}/${browserId}/screenshot`)
  assert.equal(firstShot.statusCode, 200, firstShot.body)
  assert.match(String(firstShot.headers['content-type']), /^image\/png/)
  assert.equal(firstShot.headers['x-browser-revision'], String(view.pageRevision))
  const firstPng = firstShot.rawPayload
  assert.ok(Buffer.isBuffer(firstPng) && firstPng.length > 1_000, `unexpected screenshot size ${firstPng.length}`)
  assert.deepEqual([...firstPng.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

  // ----- real Console/Network records -------------------------------------
  const readRecords = async (after = 0, kind?: string) => {
    const response = await get(
      app,
      `${base}/${browserId}/records?after=${after}${kind ? `&kind=${kind}` : ''}`,
    )
    assert.equal(response.statusCode, 200, response.body)
    return response.json().data as {
      records: Array<Record<string, any>>
      nextAfter: number
      latestSeq: number
      dropped: number
    }
  }

  await waitFor(async () => {
    const data = await readRecords()
    const texts = data.records.filter((r) => r.kind === 'console').map((r) => r.text)
    const hasDataRequest = data.records.some(
      (r) => r.kind === 'network' && String(r.url).endsWith('/api/data') && r.status === 200,
    )
    return texts.includes('data:ok') && hasDataRequest ? data : false
  }, 5_000, 'initial console + network records')

  const initialRecords = await readRecords()
  const consoleRecords = initialRecords.records.filter((r) => r.kind === 'console')
  const warn = consoleRecords.find((r) => r.text === 'console-warn')
  assert.ok(warn)
  assert.equal(warn.level, 'warning')
  assert.equal(typeof warn.seq, 'number')
  assert.ok(consoleRecords.some((r) => r.text === 'console-ready' && r.level === 'log'))
  const apiRecord = initialRecords.records.find(
    (r) => r.kind === 'network' && String(r.url).endsWith('/api/data'),
  )
  assert.ok(apiRecord)
  assert.equal(apiRecord.method, 'GET')
  assert.equal(apiRecord.status, 200)
  assert.equal(apiRecord.mimeType, 'application/json')
  assert.ok(typeof apiRecord.durationMs === 'number' && apiRecord.durationMs >= 0)
  assert.ok(initialRecords.records.every((r) => r.seq > 0))

  const onlyConsole = await readRecords(0, 'console')
  assert.ok(onlyConsole.records.length > 0)
  assert.ok(onlyConsole.records.every((r) => r.kind === 'console'))
  const onlyNetwork = await readRecords(0, 'network')
  assert.ok(onlyNetwork.records.length > 0)
  assert.ok(onlyNetwork.records.every((r) => r.kind === 'network'))
  assert.equal(onlyConsole.nextAfter, Math.max(...onlyConsole.records.map((r) => r.seq)))

  // ----- mouse click / double click, screenshot reflects rendering --------
  const clicked = await post(app, `${base}/${browserId}/actions`, {
    action: 'click',
    x: 140,
    y: 150,
    pageRevision: view.pageRevision,
  })
  assert.equal(clicked.statusCode, 200, clicked.body)
  view = clicked.json().data
  await waitFor(async () => {
    const data = await readRecords()
    return data.records.some((r) => r.kind === 'console' && r.text === 'clicked')
  }, 4_000, 'click console record')

  const secondShot = await get(app, `${base}/${browserId}/screenshot`)
  assert.equal(secondShot.statusCode, 200)
  assert.ok(!secondShot.rawPayload.equals(firstPng), 'click should visibly change the real screenshot')

  const doubled = await post(app, `${base}/${browserId}/actions`, {
    action: 'dblclick',
    x: 140,
    y: 150,
    pageRevision: view.pageRevision,
  })
  assert.equal(doubled.statusCode, 200, doubled.body)
  view = doubled.json().data
  await waitFor(async () => {
    const data = await readRecords()
    return data.records.some((r) => r.kind === 'console' && r.text === 'dblclicked')
  }, 4_000, 'dblclick console record')

  // ----- typing, keyboard shortcuts, scrolling ----------------------------
  const focusInput = await post(app, `${base}/${browserId}/actions`, {
    action: 'click',
    x: 190,
    y: 58,
    pageRevision: view.pageRevision,
  })
  assert.equal(focusInput.statusCode, 200, focusInput.body)
  view = focusInput.json().data

  const typed = await post(app, `${base}/${browserId}/actions`, {
    action: 'type',
    text: 'hello',
    pageRevision: view.pageRevision,
  })
  assert.equal(typed.statusCode, 200, typed.body)
  view = typed.json().data
  await waitFor(async () => {
    const data = await readRecords()
    return data.records.some((r) => r.kind === 'console' && r.text === 'input:hello')
  }, 4_000, 'typed text input event')

  const selectAll = await post(app, `${base}/${browserId}/actions`, {
    action: 'key',
    key: 'Control+A',
    pageRevision: view.pageRevision,
  })
  assert.equal(selectAll.statusCode, 200, selectAll.body)
  view = selectAll.json().data
  await waitFor(async () => {
    const data = await readRecords()
    return data.records.some((r) => r.kind === 'console' && r.text === 'key:a|ctrl=true')
  }, 4_000, 'Control+A keydown event')

  const replaceSelection = await post(app, `${base}/${browserId}/actions`, {
    action: 'type',
    text: 'X',
    pageRevision: view.pageRevision,
  })
  assert.equal(replaceSelection.statusCode, 200, replaceSelection.body)
  view = replaceSelection.json().data
  await waitFor(async () => {
    const data = await readRecords()
    return data.records.some((r) => r.kind === 'console' && r.text === 'input:X')
  }, 4_000, 'selection replacement input event')

  const enter = await post(app, `${base}/${browserId}/actions`, {
    action: 'shortcut',
    key: 'Enter',
    pageRevision: view.pageRevision,
  })
  assert.equal(enter.statusCode, 200, enter.body)
  view = enter.json().data
  await waitFor(async () => {
    const data = await readRecords()
    return data.records.some((r) => r.kind === 'console' && r.text === 'key:Enter|ctrl=false')
  }, 4_000, 'Enter keydown event')

  const scrolled = await post(app, `${base}/${browserId}/actions`, {
    action: 'scroll',
    x: 600,
    y: 400,
    deltaX: 0,
    deltaY: 500,
    pageRevision: view.pageRevision,
  })
  assert.equal(scrolled.statusCode, 200, scrolled.body)
  view = scrolled.json().data
  await waitFor(async () => {
    const data = await readRecords()
    return data.records.some((r) => r.kind === 'console' && /^scroll:[1-9]\d*$/.test(String(r.text)))
  }, 4_000, 'real wheel scroll event')

  // ----- validation, stale revision, ownership ----------------------------
  const outOfBounds = await post(app, `${base}/${browserId}/actions`, {
    action: 'click',
    x: 50_000,
    y: 20,
    pageRevision: view.pageRevision,
  })
  assert.equal(outOfBounds.statusCode, 400, outOfBounds.body)
  const missingCoords = await post(app, `${base}/${browserId}/actions`, { action: 'click' })
  assert.equal(missingCoords.statusCode, 400, missingCoords.body)
  const missingText = await post(app, `${base}/${browserId}/actions`, { action: 'type' })
  assert.equal(missingText.statusCode, 400, missingText.body)
  const badKey = await post(app, `${base}/${browserId}/actions`, {
    action: 'key',
    key: 'Hyper+A',
    pageRevision: view.pageRevision,
  })
  assert.equal(badKey.statusCode, 400, badKey.body)

  const stale = await post(app, `${base}/${browserId}/actions`, {
    action: 'navigate',
    url: `${server.baseUrl}/second`,
    pageRevision: view.pageRevision - 1,
  })
  assert.equal(stale.statusCode, 409, stale.body)
  assert.equal(stale.json().error.code, 'VERSION_CONFLICT')

  const fileNavigate = await post(app, `${base}/${browserId}/actions`, {
    action: 'navigate',
    url: 'file:///C:/Windows/win.ini',
    pageRevision: view.pageRevision,
  })
  assert.equal(fileNavigate.statusCode, 400, fileNavigate.body)
  assert.equal(fileNavigate.json().error.code, 'VALIDATION_ERROR')

  const afterRejected = await get(app, `${base}/${browserId}`)
  assert.equal(afterRejected.statusCode, 200, afterRejected.body)
  assert.equal(afterRejected.json().data.url, `${server.baseUrl}/`)
  assert.equal(afterRejected.json().data.pageRevision, view.pageRevision)

  const otherConversation = await services.studio.createConversation({})
  const otherId = otherConversation.conversation.id as string
  const foreignGet = await get(app, `/api/v1/studio/conversations/${otherId}/browsers/${browserId}`)
  assert.equal(foreignGet.statusCode, 404, foreignGet.body)
  const foreignRecords = await get(app, `/api/v1/studio/conversations/${otherId}/browsers/${browserId}/records`)
  assert.equal(foreignRecords.statusCode, 404, foreignRecords.body)
  const foreignShot = await get(app, `/api/v1/studio/conversations/${otherId}/browsers/${browserId}/screenshot`)
  assert.equal(foreignShot.statusCode, 404, foreignShot.body)
  const foreignAction = await post(app, `/api/v1/studio/conversations/${otherId}/browsers/${browserId}/actions`, {
    action: 'reload',
  })
  assert.equal(foreignAction.statusCode, 404, foreignAction.body)

  // ----- navigation, history, reload --------------------------------------
  const navigated = await post(app, `${base}/${browserId}/actions`, {
    action: 'navigate',
    url: `${server.baseUrl}/second`,
    pageRevision: view.pageRevision,
  })
  assert.equal(navigated.statusCode, 200, navigated.body)
  view = navigated.json().data
  assert.equal(view.url, `${server.baseUrl}/second`)
  assert.equal(view.title, 'Second Page')
  assert.equal(view.loading, false)
  assert.equal(view.canGoBack, true)
  assert.equal(view.canGoForward, false)
  await waitFor(async () => {
    const data = await readRecords()
    return data.records.some((r) => r.kind === 'console' && r.text === 'second-page')
  }, 4_000, 'second page console record')

  const backed = await post(app, `${base}/${browserId}/actions`, {
    action: 'back',
    pageRevision: view.pageRevision,
  })
  assert.equal(backed.statusCode, 200, backed.body)
  view = backed.json().data
  assert.equal(view.url, `${server.baseUrl}/`)
  assert.equal(view.title, 'Browser Runtime Home')
  // History still contains the initial about:blank entry from browser launch.
  assert.equal(view.canGoBack, true)
  assert.equal(view.canGoForward, true)

  const forwarded = await post(app, `${base}/${browserId}/actions`, {
    action: 'forward',
    pageRevision: view.pageRevision,
  })
  assert.equal(forwarded.statusCode, 200, forwarded.body)
  view = forwarded.json().data
  assert.equal(view.url, `${server.baseUrl}/second`)
  assert.equal(view.title, 'Second Page')
  assert.equal(view.canGoBack, true)
  assert.equal(view.canGoForward, false)

  const countSecondPageLogs = async () => {
    const data = await readRecords()
    return data.records.filter((r) => r.kind === 'console' && r.text === 'second-page').length
  }
  const beforeReload = await countSecondPageLogs()
  const reloaded = await post(app, `${base}/${browserId}/actions`, {
    action: 'refresh',
    pageRevision: view.pageRevision,
  })
  assert.equal(reloaded.statusCode, 200, reloaded.body)
  view = reloaded.json().data
  assert.equal(view.url, `${server.baseUrl}/second`)
  assert.equal(view.title, 'Second Page')
  await waitFor(async () => (await countSecondPageLogs()) > beforeReload, 4_000, 'reload console record')

  const navigatingTooFar = await post(app, `${base}/${browserId}/actions`, {
    action: 'forward',
    pageRevision: view.pageRevision,
  })
  assert.equal(navigatingTooFar.statusCode, 409, navigatingTooFar.body)
  assert.equal(navigatingTooFar.json().error.code, 'INVALID_STATE_TRANSITION')

  // Real failed navigation: the API must report the Chromium error, not fake success.
  const unusedServer = http.createServer()
  await new Promise<void>((resolve) => unusedServer.listen(0, '127.0.0.1', resolve))
  const unusedPort = (unusedServer.address() as AddressInfo).port
  await new Promise<void>((resolve) => unusedServer.close(() => resolve()))
  const failedNav = await post(app, `${base}/${browserId}/actions`, {
    action: 'navigate',
    url: `http://127.0.0.1:${unusedPort}/unreachable`,
    pageRevision: view.pageRevision,
  })
  assert.equal(failedNav.statusCode, 502, failedNav.body)
  assert.equal(failedNav.json().error.code, 'INTERNAL_ERROR')
  assert.match(String(failedNav.json().error.details?.navError), /ERR_/)
  const afterFailedNav = await get(app, `${base}/${browserId}`)
  assert.equal(afterFailedNav.statusCode, 200, afterFailedNav.body)
  view = afterFailedNav.json().data
  assert.equal(view.state, 'open')
  assert.equal(view.url, 'about:blank')
  assert.equal(view.title, '')
  assert.equal(view.loading, false)

  // ----- close, real cleanup, persisted records ---------------------------
  const closeResponse = await app.inject({
    method: 'DELETE',
    url: `${base}/${browserId}`,
    headers: header('close'),
  })
  assert.equal(closeResponse.statusCode, 200, closeResponse.body)
  const closedView = closeResponse.json().data
  assert.equal(closedView.state, 'closed')
  assert.ok(closedView.closedAt)
  assert.equal(closedView.loading, false)
  assert.equal(runtime.activeCount, 0)

  await waitUntil(() => !fs.existsSync(firstProfileDir), 6_000)
  assert.equal(fs.existsSync(firstProfileDir), false)
  assert.equal(fs.existsSync(secondDiag!.profileDir!), false)
  assert.deepEqual(fs.readdirSync(profileRoot), [], 'all isolated profile directories must be removed')
  let processGone = false
  try {
    process.kill(firstPid, 0)
  } catch {
    processGone = true
  }
  await waitUntil(() => processGone || (() => {
    try {
      process.kill(firstPid, 0)
      return false
    } catch {
      return true
    }
  })(), 4_000)
  await waitUntil(async () => {
    try {
      await fetch(`http://127.0.0.1:${firstPort}/json/version`, { signal: AbortSignal.timeout(500) })
      return false
    } catch {
      return true
    }
  }, 4_000)

  const afterCloseView = await get(app, `${base}/${browserId}`)
  assert.equal(afterCloseView.statusCode, 200, afterCloseView.body)
  assert.equal(afterCloseView.json().data.state, 'closed')
  const closedAction = await post(app, `${base}/${browserId}/actions`, { action: 'reload' })
  assert.equal(closedAction.statusCode, 409, closedAction.body)
  assert.equal(closedAction.json().error.code, 'INVALID_STATE_TRANSITION')
  const closedShot = await get(app, `${base}/${browserId}/screenshot`)
  assert.equal(closedShot.statusCode, 409, closedShot.body)
  assert.equal(closedShot.json().error.code, 'INVALID_STATE_TRANSITION')
  const closedRecords = await readRecords()
  assert.ok(closedRecords.records.some((r) => r.kind === 'console' && r.text === 'clicked'))
  assert.ok(closedRecords.records.some((r) => r.kind === 'console' && r.text === 'second-page'))
  assert.ok(!closedRecords.records.some((r) => r.text === 'fabricated'))
  const persistedRow = services.db
    .prepare('SELECT state, records_json FROM studio_browser_sessions WHERE id = ?')
    .get(browserId) as { state: string; records_json: string }
  assert.equal(persistedRow.state, 'closed')
  assert.ok(JSON.parse(persistedRow.records_json).length > 0)

  // A fresh runtime against the same DB can read closed history, and it never
  // resurrects a previously open session as live.
  const restarted = new BrowserRuntime({ db: services.db, profileRoot })
  const persistedView = await restarted.get(conversationId, browserId)
  assert.equal(persistedView.state, 'closed')
  assert.equal(persistedView.url, 'about:blank')
  const persistedRecords = restarted.records(conversationId, browserId, { after: 0 })
  assert.ok(persistedRecords.records.some((r) => r.text === 'clicked'))
  await restarted.close()

  // ----- runtime shutdown closes live browsers and cleans profiles --------
  const third = await post(app, base, { url: 'about:blank' })
  assert.equal(third.statusCode, 201, third.body)
  const thirdId = third.json().data.browserId as string
  const thirdDiag = runtime.diagnostics(thirdId)
  assert.ok(thirdDiag?.profileDir && fs.existsSync(thirdDiag.profileDir))
  await runtime.close()
  assert.equal(runtime.activeCount, 0)
  assert.equal(fs.existsSync(thirdDiag!.profileDir!), false)
  assert.deepEqual(fs.readdirSync(profileRoot), [])
})
