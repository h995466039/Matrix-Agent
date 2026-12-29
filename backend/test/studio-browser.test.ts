import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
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
  resolveBrowserProfileDir,
} from '../src/studio/browser-runtime.js'
import { registerStudioBrowserRoutes } from '../src/studio/browser-routes.js'
import { createTestApp, makeTempDir } from './helper.js'

type TestInstance = Awaited<ReturnType<typeof createTestApp>>
type TestApp = TestInstance['app']

function key(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2)}`
}

const REAL_BROWSER_LAUNCH_TIMEOUT_MS = 30_000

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

const INSPECT_HTML = `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>Inspect Page</title>
  <style>
    html, body { margin: 0; padding: 0; }
    #inspect-target {
      position: absolute; left: 40px; top: 220px; width: 240px; height: 60px;
      font-size: 14px; background: #eef3f8; overflow: hidden;
    }
  </style>
</head>
<body>
  <div id="inspect-target" data-token="secret-token-123" title="sample" style="color: #123456">
    Contact alice@example.com token=topsecretvalue for details
  </div>
  <input id="secret-input" type="password" value="plain-password-value" style="position:absolute;left:40px;top:320px;width:200px;height:32px" />
  <script>console.log('inspect-ready');</script>
</body>
</html>`

const POPUP_HTML = `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>Popup Page</title>
  <style>
    html, body { margin: 0; padding: 0; }
    #popup-btn { position: absolute; left: 40px; top: 40px; width: 160px; height: 44px; }
  </style>
</head>
<body>
  <button id="popup-btn" onclick="window.open('/second', '_blank')">Open popup</button>
  <script>console.log('popup-ready');</script>
</body>
</html>`

const DOWNLOAD_HTML = `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>Download Page</title>
  <style>
    html, body { margin: 0; padding: 0; }
    #download-link { position: absolute; left: 40px; top: 40px; width: 160px; height: 44px; display: block; background: #ddd; }
  </style>
</head>
<body>
  <a id="download-link" href="/download" download="test-download.txt">Download</a>
  <script>console.log('download-page-ready');</script>
</body>
</html>`

const STORAGE_HTML = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Storage Page</title></head>
<body>
  <script>
    localStorage.setItem('relay-browser-persist', 'yes');
    document.cookie = 'relay_persist=yes; path=/; max-age=3600';
    console.log('storage-set');
  </script>
</body>
</html>`

const STORAGE_READ_HTML = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Storage Read</title></head>
<body>
  <script>
    var value = localStorage.getItem('relay-browser-persist');
    console.log('storage-read:' + value + '|' + document.cookie);
  </script>
</body>
</html>`

const LIVE_MOTION_HTML = `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>Live Motion</title>
  <style>
    html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: #f8fafc; }
    #box {
      position: absolute; left: 0; top: 80px; width: 180px; height: 180px;
      background: #e11d48; animation: live-slide 1.1s linear infinite alternate;
    }
    @keyframes live-slide {
      from { transform: translateX(0); background: #e11d48; }
      to { transform: translateX(760px); background: #2563eb; }
    }
    #counter {
      position: absolute; left: 24px; top: 320px; padding: 12px 18px;
      font: 700 42px monospace; color: #0f172a; background: #fde047;
      border: 4px solid #0f172a;
    }
  </style>
</head>
<body>
  <div id="box"></div>
  <div id="counter">0</div>
  <script>
    var ticks = 0;
    setInterval(function () {
      ticks += 1;
      var el = document.getElementById('counter');
      el.textContent = 'tick ' + ticks;
      el.style.background = 'hsl(' + ((ticks * 29) % 360) + ' 85% 60%)';
    }, 50);
    window.addEventListener('mousedown', function (event) {
      console.log('drag-down:' + Math.round(event.clientX) + ',' + Math.round(event.clientY));
    });
    window.addEventListener('mousemove', function (event) {
      if (event.buttons) console.log('drag-move:' + Math.round(event.clientX) + ',' + Math.round(event.clientY));
    });
    window.addEventListener('mouseup', function (event) {
      console.log('drag-up:' + Math.round(event.clientX) + ',' + Math.round(event.clientY));
    });
  </script>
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
    if (url.pathname === '/inspect') {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
      response.end(INSPECT_HTML)
      return
    }
    if (url.pathname === '/popup') {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
      response.end(POPUP_HTML)
      return
    }
    if (url.pathname === '/download-page') {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
      response.end(DOWNLOAD_HTML)
      return
    }
    if (url.pathname === '/storage') {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
      response.end(STORAGE_HTML)
      return
    }
    if (url.pathname === '/storage-read') {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
      response.end(STORAGE_READ_HTML)
      return
    }
    if (url.pathname === '/live-motion') {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
      response.end(LIVE_MOTION_HTML)
      return
    }
    if (url.pathname === '/redirect-private') {
      response.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' })
      response.end()
      return
    }
    if (url.pathname === '/download') {
      response.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Disposition': 'attachment; filename="test-download.txt"',
        'Cache-Control': 'no-store',
      })
      response.end('download-body')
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

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

function jpegDimensions(buffer: Buffer): { width: number; height: number } | null {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return null
  let offset = 2
  while (offset + 9 < buffer.length) {
    if (buffer[offset] !== 0xff) {
      offset += 1
      continue
    }
    const marker = buffer[offset + 1]
    if (marker === undefined) return null
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2
      continue
    }
    const length = buffer.readUInt16BE(offset + 2)
    if (length < 2) return null
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
    if (isSof) {
      return {
        height: buffer.readUInt16BE(offset + 5),
        width: buffer.readUInt16BE(offset + 7),
      }
    }
    offset += 2 + length
  }
  return null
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
  // Private/loopback is blocked by default, but an operator/test allow-list can
  // explicitly permit one exact local origin (control plane and metadata stay blocked).
  assert.throws(
    () => normalizeBrowserUrl('http://127.0.0.1:8080/a'),
    (error: unknown) => error instanceof BrowserRuntimeError && error.code === 'VALIDATION_ERROR',
  )
  assert.equal(
    normalizeBrowserUrl('http://127.0.0.1:8080/a', { allowLocalOrigins: ['http://127.0.0.1:8080'] }),
    'http://127.0.0.1:8080/a',
  )
  assert.throws(
    () => normalizeBrowserUrl('http://127.0.0.1:4080/', { allowLocalOrigins: ['http://127.0.0.1:4080'] }),
    (error: unknown) => error instanceof BrowserRuntimeError && error.code === 'VALIDATION_ERROR',
  )
  assert.throws(
    () =>
      normalizeBrowserUrl('http://169.254.169.254/latest/meta-data/', {
        allowLocalOrigins: ['http://169.254.169.254'],
      }),
    (error: unknown) => error instanceof BrowserRuntimeError && error.code === 'VALIDATION_ERROR',
  )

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
    'http://localhost:3000/',
    'http://127.0.0.1:8080/',
    'http://127.0.0.1:4080/api/v1/health',
    'http://localhost:4080/',
    'http://10.0.0.8/',
    'http://172.16.1.1/',
    'http://192.168.1.10/',
    'http://169.254.169.254/latest/meta-data/',
    'http://100.100.100.200/latest/meta-data/',
    'http://metadata.google.internal/computeMetadata/v1/',
    'http://[::1]/',
    'http://[fd00::1]/',
    'http://[fe80::1]/',
    'http://0.0.0.0/',
    'ws://example.com/socket',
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

test('browser profile path policy: controlled data-dir paths, traversal-safe keys, and system profile rejection', () => {
  const root = path.join(makeTempDir('relay-browser-profile-policy-'), 'browser-profiles')
  const conversationDir = resolveBrowserProfileDir(root, 'conversation', 'CNV-AAA')
  assert.ok(conversationDir.startsWith(path.resolve(root)))
  assert.equal(resolveBrowserProfileDir(root, 'conversation', 'CNV-AAA'), conversationDir)
  assert.notEqual(resolveBrowserProfileDir(root, 'conversation', 'CNV-BBB'), conversationDir)
  assert.notEqual(resolveBrowserProfileDir(root, 'project', 'CNV-AAA'), conversationDir)
  const traversal = resolveBrowserProfileDir(root, 'conversation', '../../outside')
  assert.ok(traversal.startsWith(path.resolve(root)), 'profile key must be hashed inside the controlled root')
  assert.equal(traversal.includes('..'), false)

  const invalidKeys = ['', '   ', 'bad\u0000key', 'k'.repeat(129)]
  for (const key of invalidKeys) {
    assert.throws(
      () => resolveBrowserProfileDir(root, 'conversation', key),
      (error: unknown) => error instanceof BrowserRuntimeError && error.statusCode === 400,
    )
  }

  const home = os.homedir()
  const systemProfile =
    process.platform === 'win32'
      ? path.join(home, 'AppData', 'Local', 'Google', 'Chrome', 'User Data', 'test-profile')
      : process.platform === 'darwin'
        ? path.join(home, 'Library', 'Application Support', 'Google', 'Chrome', 'test-profile')
        : path.join(home, '.config', 'google-chrome', 'test-profile')
  for (const badRoot of [path.parse(root).root, home, systemProfile]) {
    assert.throws(
      () => resolveBrowserProfileDir(badRoot, 'conversation', 'CNV-AAA'),
      (error: unknown) => error instanceof BrowserRuntimeError && error.statusCode === 400,
      `expected rejection for profile root ${badRoot}`,
    )
  }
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
  const unusedServer = http.createServer()
  await new Promise<void>((resolve) => unusedServer.listen(0, '127.0.0.1', resolve))
  const unusedPort = (unusedServer.address() as AddressInfo).port
  await new Promise<void>((resolve) => unusedServer.close(() => resolve()))
  const unusedOrigin = `http://127.0.0.1:${unusedPort}`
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
    launchTimeoutMs: REAL_BROWSER_LAUNCH_TIMEOUT_MS,
    allowLocalOrigins: [server.baseUrl, unusedOrigin],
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
  const failedNav = await post(app, `${base}/${browserId}/actions`, {
    action: 'navigate',
    url: `${unusedOrigin}/unreachable`,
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


function findFileNamed(directory: string, name: string): boolean {
  if (!fs.existsSync(directory)) return false
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name)
    if (entry.isFile() && entry.name === name) return true
    if (entry.isDirectory() && findFileNamed(full, name)) return true
  }
  return false
}

test('browser executor (real local Edge/Chrome): persistent profiles, tabs, element inspection and security guards', async (t: TestContext) => {
  const discovery = discoverBrowserExecutable()
  if (!discovery.available) {
    t.skip(`No local Edge/Chrome/Chromium found (${discovery.reason}); real browser acceptance is skipped, not faked.`)
    return
  }

  const root = makeTempDir('relay-browser-advanced-')
  const profileRoot = path.join(root, 'browser-profiles')
  const server = await startFixtureServer()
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
  const env = { ...process.env, MATRIX_BROWSER_EXECUTABLE: discovery.executable.path }
  const runtime = new BrowserRuntime({
    db: services.db,
    env,
    profileRoot,
    persistDelayMs: 15,
    launchTimeoutMs: REAL_BROWSER_LAUNCH_TIMEOUT_MS,
    allowLocalOrigins: [server.baseUrl],
  })
  t.after(async () => {
    await app.close().catch(() => undefined)
    await runtime.close().catch(() => undefined)
    await workspace.close().catch(() => undefined)
    await server.close().catch(() => undefined)
  })
  registerStudioBrowserRoutes(app, services, '/api/v1', { runtime })

  const createdConversation = await services.studio.createConversation({})
  const conversationId = createdConversation.conversation.id as string
  const base = `/api/v1/studio/conversations/${conversationId}/browsers`

  const readRecords = async (browserId: string, after = 0, apiBase = base) => {
    const response = await get(app, `${apiBase}/${browserId}/records?after=${after}`)
    assert.equal(response.statusCode, 200, response.body)
    return response.json().data as {
      records: Array<Record<string, any>>
      nextAfter: number
      latestSeq: number
      dropped: number
    }
  }

  // ----- persistent conversation profile: keep cookies/localStorage across close -----
  const firstCreate = await post(app, base, {
    scope: { conversationId },
    url: `${server.baseUrl}/storage`,
    profileMode: 'persistent',
    profileScope: 'conversation',
    keepProfileOnClose: true,
  })
  assert.equal(firstCreate.statusCode, 201, firstCreate.body)
  let view = firstCreate.json().data
  const firstId = view.browserId as string
  assert.deepEqual(view.profile, {
    mode: 'persistent',
    scope: 'conversation',
    key: conversationId,
    persistent: true,
    keepOnClose: true,
    retained: false,
  })
  assert.equal(Array.isArray(view.tabs), true)
  assert.equal(view.tabs.length, 1)
  assert.equal(view.activeTabId, view.tabs[0].tabId)
  const firstDiag = runtime.diagnostics(firstId)
  assert.ok(firstDiag?.profileDir && fs.existsSync(firstDiag.profileDir))
  assert.ok(firstDiag.profileDir.startsWith(path.join(path.resolve(profileRoot), 'persistent', 'conversation')))
  const savedDir = firstDiag.profileDir
  await waitFor(async () => {
    const data = await readRecords(firstId)
    return data.records.some((r) => r.kind === 'console' && r.text === 'storage-set')
  }, 5_000, 'storage-set console record')

  // A second persistent session cannot share the same live profile directory.
  const conflict = await post(app, base, {
    url: 'about:blank',
    profileMode: 'persistent',
    profileScope: 'conversation',
    keepProfileOnClose: true,
  })
  assert.equal(conflict.statusCode, 409, conflict.body)
  assert.equal(conflict.json().error.code, 'RESOURCE_IN_USE')

  // Another conversation gets an isolated persistent profile and sees no cookies/storage.
  const otherConversation = await services.studio.createConversation({})
  const otherConversationId = otherConversation.conversation.id as string
  const otherBase = `/api/v1/studio/conversations/${otherConversationId}/browsers`
  const otherCreate = await post(app, otherBase, {
    scope: { conversationId: otherConversationId },
    url: `${server.baseUrl}/storage-read`,
    profileMode: 'persistent',
    profileScope: 'conversation',
  })
  assert.equal(otherCreate.statusCode, 201, otherCreate.body)
  const otherView = otherCreate.json().data
  const otherId = otherView.browserId as string
  const otherDiag = runtime.diagnostics(otherId)
  assert.ok(otherDiag?.profileDir && otherDiag.profileDir !== savedDir)
  await waitFor(async () => {
    const data = await readRecords(otherId, 0, otherBase)
    return data.records.some(
      (r) => r.kind === 'console' && typeof r.text === 'string' && r.text.startsWith('storage-read:null|'),
    )
  }, 5_000, 'isolated empty storage record')
  const otherClosed = await post(app, `${otherBase}/${otherId}/actions`, { action: 'close' })
  assert.equal(otherClosed.statusCode, 200, otherClosed.body)
  assert.equal(otherClosed.json().data.profile.retained, false)
  await waitUntil(() => !fs.existsSync(otherDiag!.profileDir!), 6_000)

  // Closing with keepProfile=true keeps cookies/localStorage on disk for reuse.
  const closeKeep = await app.inject({
    method: 'DELETE',
    url: `${base}/${firstId}?keepProfile=1`,
    headers: header('close-keep-profile'),
  })
  assert.equal(closeKeep.statusCode, 200, closeKeep.body)
  const closedKeepView = closeKeep.json().data
  assert.equal(closedKeepView.state, 'closed')
  assert.equal(closedKeepView.profile.retained, true)
  assert.equal(closedKeepView.profile.keepOnClose, true)
  assert.equal(fs.existsSync(savedDir), true, 'kept persistent profile must remain on disk')
  await waitFor(async () => {
    try {
      const response = await fetch(`http://127.0.0.1:${firstDiag!.debugPort!}/json/version`, {
        signal: AbortSignal.timeout(500),
      })
      return !response.ok
    } catch {
      return true
    }
  }, 5_000, 'browser process stopped after keep-profile close')

  const reopened = await post(app, base, {
    scope: { conversationId },
    url: `${server.baseUrl}/storage-read`,
    profileMode: 'persistent',
    profileScope: 'conversation',
    keepProfileOnClose: true,
  })
  assert.equal(reopened.statusCode, 201, reopened.body)
  const reopenedView = reopened.json().data
  const reopenedId = reopenedView.browserId as string
  assert.notEqual(reopenedId, firstId)
  const reopenedDiag = runtime.diagnostics(reopenedId)
  assert.equal(reopenedDiag?.profileDir, savedDir, 'same conversation profile path must be reused')
  await waitFor(async () => {
    const data = await readRecords(reopenedId)
    return data.records.some(
      (r) =>
        r.kind === 'console' &&
        typeof r.text === 'string' &&
        r.text.startsWith('storage-read:yes|') &&
        r.text.includes('relay_persist=yes'),
    )
  }, 5_000, 'persistent localStorage + cookie restored')

  // Closing without keepProfile removes the persistent profile directory.
  const closeDrop = await post(app, `${base}/${reopenedId}/actions`, {
    action: 'close',
    keepProfile: false,
  })
  assert.equal(closeDrop.statusCode, 200, closeDrop.body)
  assert.equal(closeDrop.json().data.profile.retained, false)
  await waitUntil(() => !fs.existsSync(savedDir), 6_000)

  // ----- project-scoped persistent profile + clear session data endpoint -----
  const projectCreate = await post(app, base, {
    scope: { conversationId, projectId: 'PRJ-DEMO' },
    url: `${server.baseUrl}/storage`,
    profileMode: 'persistent',
    profileScope: 'project',
    keepProfileOnClose: true,
  })
  assert.equal(projectCreate.statusCode, 201, projectCreate.body)
  const projectView = projectCreate.json().data
  const projectId = projectView.browserId as string
  assert.equal(projectView.profile.scope, 'project')
  assert.equal(projectView.profile.key, 'PRJ-DEMO')
  const projectDiag = runtime.diagnostics(projectId)
  assert.ok(projectDiag?.profileDir)
  assert.ok(projectDiag.profileDir.startsWith(path.join(path.resolve(profileRoot), 'persistent', 'project')))
  assert.notEqual(projectDiag.profileDir, savedDir)
  const projectDir = projectDiag.profileDir
  const cleared = await app.inject({
    method: 'DELETE',
    url: `${base}/${projectId}/profile`,
    headers: header('clear-profile'),
  })
  assert.equal(cleared.statusCode, 200, cleared.body)
  const clearedView = cleared.json().data
  assert.equal(clearedView.state, 'closed')
  assert.equal(clearedView.profile.retained, false)
  assert.equal(clearedView.profile.keepOnClose, false)
  await waitUntil(() => !fs.existsSync(projectDir), 6_000)

  // Project-scoped creation without a projectId is rejected before launch.
  const missingProject = await post(app, base, {
    url: 'about:blank',
    profileMode: 'persistent',
    profileScope: 'project',
  })
  assert.equal(missingProject.statusCode, 400, missingProject.body)

  // ----- profile size bound before launch -----
  const sizeRoot = path.join(root, 'size-profiles')
  const sizeDir = resolveBrowserProfileDir(sizeRoot, 'conversation', 'CNV-SIZE')
  fs.mkdirSync(sizeDir, { recursive: true })
  fs.writeFileSync(path.join(sizeDir, 'oversized.bin'), Buffer.alloc(2048, 1))
  const sizeRuntime = new BrowserRuntime({
    env,
    profileRoot: sizeRoot,
    maxProfileBytes: 512,
    allowLocalOrigins: [server.baseUrl],
  })
  t.after(async () => {
    await sizeRuntime.close().catch(() => undefined)
  })
  await assert.rejects(
    () =>
      sizeRuntime.create('CNV-SIZE', 'about:blank', {
        profileMode: 'persistent',
        profileScope: 'conversation',
        keepProfileOnClose: true,
      }),
    (error: unknown) =>
      error instanceof BrowserRuntimeError &&
      error.statusCode === 413 &&
      error.code === 'REQUEST_TOO_LARGE',
  )
  assert.equal(sizeRuntime.activeCount, 0)

  // ----- multi-tab lifecycle inside one controlled browser process ----------
  const mainCreate = await post(app, base, { url: `${server.baseUrl}/` })
  assert.equal(mainCreate.statusCode, 201, mainCreate.body)
  view = mainCreate.json().data
  const mainId = view.browserId as string
  const mainDiag = runtime.diagnostics(mainId)
  assert.ok(mainDiag?.pid && mainDiag.debugPort && mainDiag.profileDir)
  const firstTabId = view.activeTabId as string
  assert.equal(view.tabs.length, 1)
  assert.equal(view.profile.mode, 'ephemeral')
  assert.equal(view.profile.persistent, false)

  const newTabRes = await post(app, `${base}/${mainId}/actions`, {
    action: 'newTab',
    url: `${server.baseUrl}/second`,
    pageRevision: view.pageRevision,
  })
  assert.equal(newTabRes.statusCode, 200, newTabRes.body)
  view = newTabRes.json().data
  assert.equal(view.tabs.length, 2)
  assert.equal(view.url, `${server.baseUrl}/second`)
  assert.equal(view.title, 'Second Page')
  const secondTabId = view.activeTabId as string
  assert.notEqual(secondTabId, firstTabId)
  const sameProcess = runtime.diagnostics(mainId)
  assert.equal(sameProcess?.pid, mainDiag.pid)
  assert.equal(sameProcess?.debugPort, mainDiag.debugPort)
  assert.equal(sameProcess?.profileDir, mainDiag.profileDir)
  await waitFor(async () => {
    const data = await readRecords(mainId)
    return data.records.some((r) => r.kind === 'console' && r.text === 'second-page')
  }, 5_000, 'second tab console record')

  const switched = await post(app, `${base}/${mainId}/actions`, {
    action: 'switchTab',
    tabId: firstTabId,
    pageRevision: view.pageRevision,
  })
  assert.equal(switched.statusCode, 200, switched.body)
  view = switched.json().data
  assert.equal(view.activeTabId, firstTabId)
  assert.equal(view.url, `${server.baseUrl}/`)
  assert.equal(view.title, 'Browser Runtime Home')
  assert.equal(view.tabs.length, 2)
  assert.equal(view.tabs.find((tab: any) => tab.tabId === firstTabId).active, true)
  assert.equal(view.tabs.find((tab: any) => tab.tabId === secondTabId).active, false)
  assert.equal(view.tabs.find((tab: any) => tab.tabId === secondTabId).title, 'Second Page')

  // Tabs recover from the persisted session view while the session is open.
  const recovered = await get(app, `${base}/${mainId}`)
  assert.equal(recovered.statusCode, 200, recovered.body)
  const recoveredView = recovered.json().data
  assert.equal(recoveredView.tabs.length, 2)
  assert.equal(recoveredView.activeTabId, firstTabId)

  const closeSecondTab = await post(app, `${base}/${mainId}/actions`, {
    action: 'closeTab',
    tabId: secondTabId,
    pageRevision: recoveredView.pageRevision,
  })
  assert.equal(closeSecondTab.statusCode, 200, closeSecondTab.body)
  view = closeSecondTab.json().data
  assert.equal(view.tabs.length, 1)
  assert.equal(view.activeTabId, firstTabId)

  const newBlank = await post(app, `${base}/${mainId}/actions`, {
    action: 'newTab',
    pageRevision: view.pageRevision,
  })
  assert.equal(newBlank.statusCode, 200, newBlank.body)
  view = newBlank.json().data
  assert.equal(view.tabs.length, 2)
  assert.equal(view.url, 'about:blank')
  const blankTabId = view.activeTabId as string
  const closeActiveTab = await post(app, `${base}/${mainId}/actions`, {
    action: 'closeTab',
    pageRevision: view.pageRevision,
  })
  assert.equal(closeActiveTab.statusCode, 200, closeActiveTab.body)
  view = closeActiveTab.json().data
  assert.equal(view.tabs.length, 1)
  assert.equal(view.activeTabId, firstTabId)
  assert.notEqual(view.activeTabId, blankTabId)
  const cannotCloseLast = await post(app, `${base}/${mainId}/actions`, {
    action: 'closeTab',
    tabId: firstTabId,
    pageRevision: view.pageRevision,
  })
  assert.equal(cannotCloseLast.statusCode, 409, cannotCloseLast.body)
  assert.equal(cannotCloseLast.json().error.code, 'INVALID_STATE_TRANSITION')

  // ----- real DOM element snapshot via CDP with redaction and bounds ---------
  const navInspect = await post(app, `${base}/${mainId}/actions`, {
    action: 'navigate',
    url: `${server.baseUrl}/inspect`,
    pageRevision: view.pageRevision,
  })
  assert.equal(navInspect.statusCode, 200, navInspect.body)
  view = navInspect.json().data
  assert.equal(view.title, 'Inspect Page')
  const inspectRes = await post(app, `${base}/${mainId}/actions`, {
    action: 'inspect',
    x: 100,
    y: 245,
    pageRevision: view.pageRevision,
  })
  assert.equal(inspectRes.statusCode, 200, inspectRes.body)
  view = inspectRes.json().data
  const element = view.selectedElement
  assert.ok(element)
  assert.equal(element.tag, 'div')
  assert.equal(element.url, `${server.baseUrl}/inspect`)
  assert.equal(element.title, 'Inspect Page')
  assert.ok(element.text.includes('token=••••'), `redacted text: ${element.text}`)
  assert.ok(!element.text.includes('topsecretvalue'))
  assert.ok(!element.text.includes('alice@example.com'))
  assert.ok(element.text.includes('a***@example.com'))
  assert.ok(element.text.length <= 501)
  assert.equal(element.outerHTML.length <= 1_201, true)
  assert.ok(!element.outerHTML.includes('secret-token-123'))
  assert.ok(!element.outerHTML.includes('topsecretvalue'))
  assert.ok(!element.outerHTML.includes('alice@example.com'))
  assert.equal(element.attributes['data-token'], '••••••')
  assert.ok(Math.abs(element.boundingBox.x - 40) <= 2, JSON.stringify(element.boundingBox))
  assert.ok(Math.abs(element.boundingBox.y - 220) <= 2, JSON.stringify(element.boundingBox))
  assert.ok(Math.abs(element.boundingBox.width - 240) <= 2, JSON.stringify(element.boundingBox))
  assert.ok(Math.abs(element.boundingBox.height - 60) <= 2, JSON.stringify(element.boundingBox))
  assert.ok(element.capturedAt)

  const inspectPassword = await post(app, `${base}/${mainId}/actions`, {
    action: 'inspect',
    x: 100,
    y: 330,
    pageRevision: view.pageRevision,
  })
  assert.equal(inspectPassword.statusCode, 200, inspectPassword.body)
  view = inspectPassword.json().data
  assert.equal(view.selectedElement?.tag, 'input')
  assert.ok(!view.selectedElement!.outerHTML.includes('plain-password-value'))
  assert.equal(view.selectedElement!.attributes.value, '••••••')

  const badInspect = await post(app, `${base}/${mainId}/actions`, {
    action: 'inspect',
    x: 50_000,
    y: 10,
    pageRevision: view.pageRevision,
  })
  assert.equal(badInspect.statusCode, 400, badInspect.body)

  // ----- policy and popup / redirect / download defenses ---------------------
  for (const blockedUrl of [
    'http://169.254.169.254/latest/meta-data/',
    'http://127.0.0.1:4080/api/v1/health',
    'http://10.0.0.1/',
    'file:///C:/Windows/win.ini',
  ]) {
    const blockedCreate = await post(app, base, { url: blockedUrl })
    assert.equal(blockedCreate.statusCode, 400, `${blockedUrl}: ${blockedCreate.body}`)
    assert.equal(blockedCreate.json().error.code, 'VALIDATION_ERROR')
  }
  const blockedNewTab = await post(app, `${base}/${mainId}/actions`, {
    action: 'newTab',
    url: 'http://127.0.0.1:4080/',
    pageRevision: view.pageRevision,
  })
  assert.equal(blockedNewTab.statusCode, 400, blockedNewTab.body)
  const afterBlockedNewTab = await get(app, `${base}/${mainId}`)
  assert.equal(afterBlockedNewTab.json().data.tabs.length, 1)

  const navPopup = await post(app, `${base}/${mainId}/actions`, {
    action: 'navigate',
    url: `${server.baseUrl}/popup`,
    pageRevision: view.pageRevision,
  })
  assert.equal(navPopup.statusCode, 200, navPopup.body)
  view = navPopup.json().data
  assert.equal(view.title, 'Popup Page')
  const popupClick = await post(app, `${base}/${mainId}/actions`, {
    action: 'click',
    x: 100,
    y: 60,
    pageRevision: view.pageRevision,
  })
  assert.equal(popupClick.statusCode, 200, popupClick.body)
  view = popupClick.json().data
  await waitFor(async () => {
    const data = await readRecords(mainId)
    return data.records.some(
      (r) => r.kind === 'console' && typeof r.text === 'string' && r.text.includes('已拦截弹窗'),
    )
  }, 5_000, 'blocked popup console record')
  await waitFor(async () => {
    const current = await get(app, `${base}/${mainId}`)
    const currentView = current.json().data
    if (currentView.tabs.length !== 1) return false
    try {
      const listRes = await fetch(`http://127.0.0.1:${mainDiag!.debugPort!}/json/list`, {
        signal: AbortSignal.timeout(800),
      })
      const list = (await listRes.json()) as Array<{ type?: string }>
      return list.filter((entry) => entry.type === 'page').length === 1
    } catch {
      return false
    }
  }, 5_000, 'popup target closed and only one page remains')

  const afterPopup = await get(app, `${base}/${mainId}`)
  view = afterPopup.json().data
  const redirectRes = await post(app, `${base}/${mainId}/actions`, {
    action: 'navigate',
    url: `${server.baseUrl}/redirect-private`,
    pageRevision: view.pageRevision,
  })
  if (redirectRes.statusCode === 200) {
    assert.equal(redirectRes.json().data.url, 'about:blank', redirectRes.body)
  } else {
    assert.equal(redirectRes.statusCode, 400, redirectRes.body)
    assert.equal(redirectRes.json().error.code, 'VALIDATION_ERROR')
    assert.match(String(redirectRes.json().error.message), /已阻止/)
  }
  const afterRedirect = await get(app, `${base}/${mainId}`)
  view = afterRedirect.json().data
  assert.equal(view.url, 'about:blank')
  assert.match(String(view.error), /已阻止/)
  assert.equal(view.tabs.length, 1)

  const navDownload = await post(app, `${base}/${mainId}/actions`, {
    action: 'navigate',
    url: `${server.baseUrl}/download-page`,
    pageRevision: view.pageRevision,
  })
  assert.equal(navDownload.statusCode, 200, navDownload.body)
  view = navDownload.json().data
  assert.equal(view.title, 'Download Page')
  const downloadClick = await post(app, `${base}/${mainId}/actions`, {
    action: 'click',
    x: 100,
    y: 60,
    pageRevision: view.pageRevision,
  })
  assert.equal(downloadClick.statusCode, 200, downloadClick.body)
  await new Promise((resolve) => setTimeout(resolve, 500))
  assert.equal(findFileNamed(root, 'test-download.txt'), false, 'downloads must be denied by default')
  const stillOpen = await get(app, `${base}/${mainId}`)
  assert.equal(stillOpen.statusCode, 200, stillOpen.body)
  assert.equal(stillOpen.json().data.state, 'open')

  // ----- close and cleanup ---------------------------------------------------
  const dropMain = await app.inject({
    method: 'DELETE',
    url: `${base}/${mainId}`,
    headers: header('close-main'),
  })
  assert.equal(dropMain.statusCode, 200, dropMain.body)
  assert.equal(dropMain.json().data.state, 'closed')
  await waitUntil(() => !fs.existsSync(mainDiag!.profileDir!), 6_000)
  await runtime.close()
  assert.equal(runtime.activeCount, 0)
  assert.deepEqual(fs.readdirSync(profileRoot), [], 'controlled profile root should be clean after all sessions close')
})

test('browser live screencast (real local Edge/Chrome): animated frames, sequence/ETag, tabs, drag and cleanup', async (t: TestContext) => {
  const discovery = discoverBrowserExecutable()
  if (!discovery.available) {
    t.skip(`No local Edge/Chrome/Chromium found (${discovery.reason}); real browser live acceptance is skipped, not faked.`)
    return
  }

  const root = makeTempDir('relay-browser-live-')
  const profileRoot = path.join(root, 'browser-profiles')
  const server = await startFixtureServer()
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
    launchTimeoutMs: REAL_BROWSER_LAUNCH_TIMEOUT_MS,
    allowLocalOrigins: [server.baseUrl],
  })
  t.after(async () => {
    await app.close().catch(() => undefined)
    await runtime.close().catch(() => undefined)
    await workspace.close().catch(() => undefined)
    await server.close().catch(() => undefined)
  })
  registerStudioBrowserRoutes(app, services, '/api/v1', { runtime })

  const createdConversation = await services.studio.createConversation({})
  const conversationId = createdConversation.conversation.id as string
  const base = `/api/v1/studio/conversations/${conversationId}/browsers`
  const created = await post(app, base, { url: `${server.baseUrl}/live-motion` })
  assert.equal(created.statusCode, 201, created.body)
  let view = created.json().data
  const browserId = view.browserId as string
  const diag = runtime.diagnostics(browserId)
  assert.ok(diag?.profileDir && fs.existsSync(diag.profileDir))
  assert.equal(diag.frame.active, true, 'active tab must start CDP screencast')

  const requestLive = (since?: number, etag?: string, id = browserId, apiBase = base) =>
    app.inject({
      method: 'GET',
      url: `${apiBase}/${id}/live${since !== undefined ? `?since=${since}` : ''}`,
      headers: etag ? { 'if-none-match': etag } : {},
    })
  const readRecords = async (after = 0) => {
    const response = await get(app, `${base}/${browserId}/records?after=${after}`)
    assert.equal(response.statusCode, 200, response.body)
    return response.json().data as {
      records: Array<Record<string, any>>
      nextAfter: number
      latestSeq: number
      dropped: number
    }
  }
  const recordFrameResponse = (
    response: Awaited<ReturnType<typeof requestLive>>,
    previousSeq: number,
  ) => {
    assert.equal(response.statusCode, 200, response.body)
    const buffer = Buffer.from(response.rawPayload)
    assert.match(String(response.headers['content-type']), /^image\/jpeg/)
    assert.deepEqual(jpegDimensions(buffer), { width: 1280, height: 800 })
    const sequence = Number(response.headers['x-browser-frame-sequence'])
    assert.ok(Number.isInteger(sequence) && sequence > previousSeq, `sequence ${sequence} > ${previousSeq}`)
    const revision = Number(response.headers['x-browser-revision'])
    assert.ok(Number.isInteger(revision) && revision >= 1)
    const frameRevision = Number(response.headers['x-browser-frame-revision'])
    assert.ok(Number.isInteger(frameRevision) && frameRevision >= 1 && frameRevision <= revision)
    assert.match(String(response.headers.etag), /^"bw-frame-/)
    assert.ok(buffer.length > 2_500, `screencast frame should contain real content, got ${buffer.length} bytes`)
    return {
      buffer,
      sequence,
      revision,
      etag: String(response.headers.etag),
      tabId: String(response.headers['x-browser-frame-tab'] ?? ''),
      hash: createHash('sha256').update(buffer).digest('hex'),
      size: buffer.length,
    }
  }

  // Collect several consecutive screencast frames from the animated local page.
  const frames: Array<ReturnType<typeof recordFrameResponse>> = []
  let lastSeq = 0
  let lastEtag: string | null = null
  const collectDeadline = Date.now() + 12_000
  while (Date.now() < collectDeadline && frames.length < 6) {
    const response = await requestLive(lastSeq || undefined, lastEtag ?? undefined)
    if (response.statusCode === 200) {
      const frame = recordFrameResponse(response, lastSeq)
      frames.push(frame)
      lastSeq = frame.sequence
      lastEtag = frame.etag
    } else {
      assert.ok(
        response.statusCode === 204 || response.statusCode === 304,
        `unexpected live status ${response.statusCode}: ${response.body}`,
      )
    }
    await sleep(60)
  }
  assert.ok(frames.length >= 4, `expected at least 4 live screencast frames, got ${frames.length}`)
  assert.equal(new Set(frames.map((frame) => frame.hash)).size >= 3, true, 'animated frames must visibly change')
  assert.equal(new Set(frames.map((frame) => frame.size)).size >= 2, true, 'animated frame sizes should vary')
  const firstTabId = view.activeTabId as string
  assert.ok(frames.every((frame) => frame.tabId === firstTabId))
  assert.ok(frames.every((frame) => Number.isFinite(frame.revision)))

  // Unauthorized/foreign conversation cannot read the live frames.
  const otherConversation = await services.studio.createConversation({})
  const otherId = otherConversation.conversation.id as string
  const foreignLive = await requestLive(undefined, undefined, browserId, `/api/v1/studio/conversations/${otherId}/browsers`)
  assert.equal(foreignLive.statusCode, 404, foreignLive.body)
  const missingLive = await requestLive(undefined, undefined, 'BRW-NOT-FOUND')
  assert.equal(missingLive.statusCode, 404, missingLive.body)

  // Navigate to a static page and verify conditional 304 responses by sequence and ETag.
  const navigated = await post(app, `${base}/${browserId}/actions`, {
    action: 'navigate',
    url: `${server.baseUrl}/second`,
    pageRevision: view.pageRevision,
  })
  assert.equal(navigated.statusCode, 200, navigated.body)
  view = navigated.json().data
  let settled = false
  for (let attempt = 0; attempt < 20 && !settled; attempt += 1) {
    const response = await requestLive(lastSeq || undefined, lastEtag ?? undefined)
    if (response.statusCode === 200) {
      const frame = recordFrameResponse(response, lastSeq)
      lastSeq = frame.sequence
      lastEtag = frame.etag
      await sleep(150)
      continue
    }
    assert.ok(
      response.statusCode === 304 || response.statusCode === 204,
      `unexpected static live status ${response.statusCode}: ${response.body}`,
    )
    if (response.statusCode === 304) {
      assert.equal(Number(response.headers['x-browser-frame-sequence']), lastSeq)
      assert.equal(response.headers['x-browser-frame-tab'], firstTabId)
      settled = true
      break
    }
    await sleep(120)
  }
  assert.equal(settled, true, 'static live frame should settle to 304')
  const sinceAhead = await requestLive(lastSeq + 1_000_000)
  assert.equal(sinceAhead.statusCode, 304, 'since ahead of latest frame must be 304')
  assert.equal(sinceAhead.rawPayload.length, 0, '304 must not include a frame body')
  const etagMatch = await requestLive(lastSeq, lastEtag ?? undefined)
  assert.equal(etagMatch.statusCode, 304, 'matching If-None-Match must be 304')
  const etagMismatch = await requestLive(undefined, '"bw-frame-0-deadbeef"')
  assert.equal(etagMismatch.statusCode, 200, etagMismatch.body)

  // Manual screenshot fallback stays available alongside live frames.
  const fallbackShot = await get(app, `${base}/${browserId}/screenshot`)
  assert.equal(fallbackShot.statusCode, 200, fallbackShot.body)
  assert.match(String(fallbackShot.headers['content-type']), /^image\/png/)
  assert.deepEqual([...fallbackShot.rawPayload.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  assert.equal(fallbackShot.headers['x-browser-revision'], String(view.pageRevision))

  // Multi-tab: switching stops the old tab's screencast and starts the new one.
  const newTabRes = await post(app, `${base}/${browserId}/actions`, {
    action: 'newTab',
    url: `${server.baseUrl}/live-motion`,
    pageRevision: view.pageRevision,
  })
  assert.equal(newTabRes.statusCode, 200, newTabRes.body)
  view = newTabRes.json().data
  assert.equal(view.tabs.length, 2)
  const secondTabId = view.activeTabId as string
  assert.notEqual(secondTabId, firstTabId)
  const waitForLiveTab = (tabId: string) =>
    waitFor(async () => {
      const response = await requestLive()
      if (response.statusCode !== 200) return false
      if (String(response.headers['x-browser-frame-tab'] ?? '') !== tabId) return false
      return Number(response.headers['x-browser-frame-sequence'])
    }, 8_000, `live frames from tab ${tabId}`)
  await waitForLiveTab(secondTabId)
  let liveDiag = runtime.diagnostics(browserId)
  assert.equal(liveDiag?.frame.active, true)
  assert.equal(liveDiag?.frame.activeTabs, 1, 'only the active tab may own a screencast')
  assert.equal(liveDiag?.frame.tabId, secondTabId)

  const switchBackRes = await post(app, `${base}/${browserId}/actions`, {
    action: 'switchTab',
    tabId: firstTabId,
    pageRevision: view.pageRevision,
  })
  assert.equal(switchBackRes.statusCode, 200, switchBackRes.body)
  view = switchBackRes.json().data
  assert.equal(view.activeTabId, firstTabId)
  await waitForLiveTab(firstTabId)
  liveDiag = runtime.diagnostics(browserId)
  assert.equal(liveDiag?.frame.activeTabs, 1)
  assert.equal(liveDiag?.frame.tabId, firstTabId)

  const switchSecondRes = await post(app, `${base}/${browserId}/actions`, {
    action: 'switchTab',
    tabId: secondTabId,
    pageRevision: view.pageRevision,
  })
  assert.equal(switchSecondRes.statusCode, 200, switchSecondRes.body)
  view = switchSecondRes.json().data
  await waitForLiveTab(secondTabId)
  const closeTabRes = await post(app, `${base}/${browserId}/actions`, {
    action: 'closeTab',
    pageRevision: view.pageRevision,
  })
  assert.equal(closeTabRes.statusCode, 200, closeTabRes.body)
  view = closeTabRes.json().data
  assert.equal(view.tabs.length, 1)
  assert.equal(view.activeTabId, firstTabId)
  await waitForLiveTab(firstTabId)
  liveDiag = runtime.diagnostics(browserId)
  assert.equal(liveDiag?.frame.activeTabs, 1)
  assert.equal(liveDiag?.frame.tabId, firstTabId)

  // Drag interaction is driven through real CDP mouse events.
  const navLive = await post(app, `${base}/${browserId}/actions`, {
    action: 'navigate',
    url: `${server.baseUrl}/live-motion`,
    pageRevision: view.pageRevision,
  })
  assert.equal(navLive.statusCode, 200, navLive.body)
  view = navLive.json().data
  const dragRes = await post(app, `${base}/${browserId}/actions`, {
    action: 'drag',
    x: 100,
    y: 100,
    toX: 500,
    toY: 100,
    pageRevision: view.pageRevision,
  })
  assert.equal(dragRes.statusCode, 200, dragRes.body)
  view = dragRes.json().data
  await waitFor(async () => {
    const data = await readRecords()
    const texts = data.records.filter((record) => record.kind === 'console').map((record) => String(record.text))
    return (
      texts.includes('drag-down:100,100') &&
      texts.includes('drag-up:500,100') &&
      texts.some((text) => text.startsWith('drag-move:'))
    )
  }, 5_000, 'drag mouse events in console records')

  // Close releases the screencast frame cache, process and profile.
  const closeResponse = await app.inject({
    method: 'DELETE',
    url: `${base}/${browserId}`,
    headers: header('close-live'),
  })
  assert.equal(closeResponse.statusCode, 200, closeResponse.body)
  assert.equal(closeResponse.json().data.state, 'closed')
  const closedLive = await requestLive()
  assert.equal(closedLive.statusCode, 409, closedLive.body)
  assert.equal(closedLive.json().error.code, 'INVALID_STATE_TRANSITION')
  const closedDiag = runtime.diagnostics(browserId)
  assert.equal(closedDiag?.open, false)
  assert.equal(closedDiag?.frame.active, false)
  assert.equal(closedDiag?.frame.activeTabs, 0)
  assert.equal(closedDiag?.frame.bytes, 0, 'closed session must release cached frame bytes')
  await waitUntil(() => !fs.existsSync(diag.profileDir!), 6_000)
  assert.equal(fs.existsSync(diag.profileDir!), false)
  await runtime.close()
  assert.equal(runtime.activeCount, 0)
  assert.deepEqual(fs.readdirSync(profileRoot), [])
})
