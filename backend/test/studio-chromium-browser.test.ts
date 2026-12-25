import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  BrowserRuntime,
  BrowserRuntimeError,
  discoverBrowserExecutable,
  normalizeBrowserUrl,
  resolveBrowserNavigationUrl,
  resolveLocalPreviewOrigin,
  type BrowserActionInput,
  type BrowserProfileScope,
} from '../src/studio/browser-runtime.js'
import {
  defaultBrowserRuntimeManifestPath,
  parseBrowserRuntimeManifest,
  readBrowserRuntimeManifest,
  resolveBrowserRuntime,
  validateBrowserRuntimeManifestEntry,
  BrowserRuntimeManifestError,
  browserRuntimePlatformKey,
} from '../src/studio/chromium-runtime.js'
import { createTestApp, makeTempDir } from './helper.js'

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(THIS_DIR, '..', '..')
const MANIFEST_PATH = defaultBrowserRuntimeManifestPath()
const FETCH_SCRIPT = path.join(REPO_ROOT, 'scripts', 'fetch-chromium.mjs')

const ENV_KEYS = [
  'MATRIX_BROWSER_EXECUTABLE',
  'MATRIX_BROWSER_ALLOW_SYSTEM_FALLBACK',
  'MATRIX_BROWSER_ALLOW_LOCAL_ORIGINS',
  'MATRIX_BROWSER_VERSION',
  'MATRIX_BROWSER_RESOURCES_DIR',
  'MATRIX_CHROMIUM_DIR',
] as const

function saveEnv(): Record<string, string | undefined> {
  const saved: Record<string, string | undefined> = {}
  for (const key of ENV_KEYS) saved[key] = process.env[key]
  return saved
}

function restoreEnv(saved: Record<string, string | undefined>): void {
  for (const key of ENV_KEYS) {
    const value = saved[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}

function sha256(buffer: Buffer | string): string {
  return createHash('sha256').update(buffer).digest('hex')
}

function idempotencyKey(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2)}`
}

function writeFakeExecutable(filePath: string, content = 'fake managed chromium executable'): string {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, content, 'utf8')
  return filePath
}

function writeBundledRuntime(
  resourcesDir: string,
  platformKey: string,
  version: string,
  executableRelative: string,
  content = 'bundled fake chromium',
): { versionDir: string; executablePath: string; manifestPath: string; sha256: string } {
  const versionDir = path.join(resourcesDir, 'chromium', platformKey, version)
  const executablePath = path.join(versionDir, executableRelative)
  writeFakeExecutable(executablePath, content)
  const executableSha256 = sha256(fs.readFileSync(executablePath))
  const platform = platformKey
  const manifest = {
    version,
    platform,
    url: `https://example.invalid/chromium/${version}/${platformKey}.zip`,
    sha256: sha256(Buffer.from(`${version}-${platformKey}-archive`)),
    size: 123_456,
    executable: executableRelative.replace(/\\/g, '/'),
    executableSha256,
  }
  const manifestPath = path.join(versionDir, 'manifest.json')
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8')
  return { versionDir, executablePath, manifestPath, sha256: executableSha256 }
}

function writeCachedRuntime(
  dataDir: string,
  platformKey: string,
  version: string,
  executableRelative: string,
  content = 'cached fake chromium',
  opts: { tamper?: boolean; omitSha?: boolean } = {},
): { versionDir: string; executablePath: string; markerPath: string } {
  const versionDir = path.join(dataDir, 'browser-runtime', platformKey, version)
  const executablePath = path.join(versionDir, executableRelative)
  writeFakeExecutable(executablePath, content)
  const executableSha256 = sha256(fs.readFileSync(executablePath))
  const marker = {
    version,
    platform: platformKey,
    url: `https://example.invalid/chromium/${version}/${platformKey}.zip`,
    sha256: sha256(Buffer.from(`${version}-${platformKey}-archive`)),
    size: 234_567,
    executable: executableRelative.replace(/\\/g, '/'),
    executableSha256,
  }
  if (opts.omitSha) delete (marker as Record<string, unknown>).executableSha256
  const markerPath = path.join(versionDir, '.ready.json')
  fs.writeFileSync(markerPath, JSON.stringify(marker, null, 2), 'utf8')
  if (opts.tamper) fs.writeFileSync(executablePath, 'tampered bytes', 'utf8')
  return { versionDir, executablePath, markerPath }
}

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff
  for (const byte of buffer) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

/** Minimal stored (uncompressed) ZIP builder for deterministic extraction tests. */
function makeStoreZip(files: Array<{ name: string; data: Buffer; mode?: number }>): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0
  for (const file of files) {
    const name = Buffer.from(file.name, 'utf8')
    const data = file.data
    const local = Buffer.alloc(30 + name.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0, 6)
    local.writeUInt16LE(0, 8)
    local.writeUInt32LE(crc32(data), 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)
    name.copy(local, 30)
    localParts.push(local, data)
    const central = Buffer.alloc(46 + name.length)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0, 8)
    central.writeUInt16LE(0, 10)
    central.writeUInt32LE(crc32(data), 16)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt32LE(((file.mode ?? 0o100644) << 16) >>> 0, 38)
    central.writeUInt32LE(offset, 42)
    name.copy(central, 46)
    centralParts.push(central)
    offset += local.length + data.length
  }
  const centralBuffer = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(files.length, 8)
  eocd.writeUInt16LE(files.length, 10)
  eocd.writeUInt32LE(centralBuffer.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)
  return Buffer.concat([...localParts, centralBuffer, eocd])
}

// ---------------------------------------------------------------------------
// Fixture pages / server
// ---------------------------------------------------------------------------

const HOME_HTML = `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>Chromium Workspace Home</title>
  <style>
    html, body { margin: 0; padding: 0; }
    #name { position: absolute; left: 30px; top: 30px; width: 280px; height: 34px; font-size: 16px; }
    #color { position: absolute; left: 30px; top: 76px; width: 180px; height: 30px; }
    #agree { position: absolute; left: 30px; top: 116px; width: 20px; height: 20px; }
    #hit { position: absolute; left: 30px; top: 150px; width: 160px; height: 44px; font-size: 16px; }
    #hover { position: absolute; left: 240px; top: 150px; width: 120px; height: 44px; }
    #status { position: absolute; left: 30px; top: 210px; width: 300px; height: 30px; }
    #spacer { height: 1400px; width: 10px; }
    #far { width: 140px; height: 40px; background: #ddd; }
  </style>
</head>
<body>
  <input id="name" aria-label="Full name">
  <select id="color" aria-label="Color">
    <option value="red">Red</option>
    <option value="blue">Blue</option>
  </select>
  <input id="agree" type="checkbox" aria-label="Agree">
  <button id="hit">Click me</button>
  <button id="hover">Hover me</button>
  <div id="status">idle</div>
  <div id="spacer"></div>
  <div id="far">Far element</div>
  <script>
    var nameInput = document.getElementById('name');
    var colorInput = document.getElementById('color');
    var agreeInput = document.getElementById('agree');
    var hit = document.getElementById('hit');
    var hover = document.getElementById('hover');
    var statusEl = document.getElementById('status');
    console.log('home-ready');
    nameInput.addEventListener('input', function () { console.log('name:' + nameInput.value); });
    nameInput.addEventListener('keydown', function (e) { console.log('key:' + e.key + '|ctrl=' + e.ctrlKey); });
    colorInput.addEventListener('change', function () { console.log('color:' + colorInput.value); });
    agreeInput.addEventListener('change', function () { console.log('agree:' + agreeInput.checked); });
    hit.addEventListener('click', function () {
      hit.textContent = 'Clicked';
      statusEl.textContent = 'clicked';
      console.log('clicked');
    });
    hover.addEventListener('mouseenter', function () {
      statusEl.textContent = 'hovered';
      console.log('hovered');
    });
    window.addEventListener('scroll', function () { console.log('scrolled:' + Math.round(window.scrollY)); });
    fetch('/api/data').then(function (r) { return r.json(); }).then(function (d) { console.log('data:' + d.value); });
  </script>
</body>
</html>`

const SECOND_HTML = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Second Page</title></head>
<body>
  <h1>Second</h1>
  <a id="back-link" href="/">home</a>
  <script>console.log('second-ready');</script>
</body>
</html>`

const P1_HTML = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>P1 Actions</title></head>
<body>
  <h1>P1 Actions</h1>
  <input id="file" type="file" multiple aria-label="Upload file">
  <button id="alert-btn">Alert</button>
  <button id="confirm-btn">Confirm</button>
  <button id="prompt-btn">Prompt</button>
  <a id="download-link" href="/download" download="p1-download.txt">Download file</a>
  <div id="dialog-result">none</div>
  <script>
    document.getElementById('file').addEventListener('change', function () {
      console.log('files:' + Array.from(this.files).map(function (f) { return f.name; }).join(','));
    });
    document.getElementById('alert-btn').addEventListener('click', function () {
      alert('hello alert');
      console.log('alert-done');
    });
    document.getElementById('confirm-btn').addEventListener('click', function () {
      var ok = confirm('are you sure?');
      console.log('confirm:' + ok);
    });
    document.getElementById('prompt-btn').addEventListener('click', function () {
      var v = prompt('name?', 'default');
      console.log('prompt:' + v);
    });
    console.log('p1-ready');
  </script>
</body>
</html>`

async function startFixtureServer(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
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
    if (url.pathname === '/p1') {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
      response.end(P1_HTML)
      return
    }
    if (url.pathname === '/download') {
      response.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Disposition': 'attachment; filename="p1-download.txt"',
        'Cache-Control': 'no-store',
      })
      response.end('download-payload-0123456789')
      return
    }
    if (url.pathname === '/api/echo') {
      response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      response.end(JSON.stringify({ ok: true, headers: request.headers }))
      return
    }
    if (url.pathname === '/redirect-private') {
      response.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' })
      response.end()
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

function flattenSnapshotNodes(
  nodes: Array<{ children?: unknown[]; [key: string]: unknown }>,
): Array<Record<string, any>> {
  const out: Array<Record<string, any>> = []
  const stack = [...nodes]
  while (stack.length > 0) {
    const node = stack.shift() as Record<string, any> | undefined
    if (!node) continue
    out.push(node)
    if (Array.isArray(node.children)) stack.unshift(...(node.children as Array<Record<string, any>>))
  }
  return out
}

async function waitFor<T>(
  probe: () => Promise<T | undefined | null | false> | T | undefined | null | false,
  timeoutMs = 6_000,
  label = 'condition',
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let last: unknown
  while (Date.now() < deadline) {
    const value = await probe()
    if (value) return value
    last = value
    await new Promise((resolve) => setTimeout(resolve, 80))
  }
  throw new Error(`Timed out waiting for ${label}; last=${String(last)}`)
}

function insertWorkspaceRow(
  db: any,
  workspaceId: string,
  options: { metadata?: Record<string, unknown> } = {},
): void {
  const now = new Date().toISOString()
  const base = path.join(makeTempDir('relay-browser-ws-'))
  db.prepare(
    `INSERT INTO studio_spaces(id, name, exchange_parent_dir, exchange_dir, version, archived_at, created_at, updated_at, kind, metadata_json)
     VALUES (?, ?, ?, ?, 1, NULL, ?, ?, 'workspace', ?)`,
  ).run(
    workspaceId,
    `Workspace ${workspaceId}`,
    path.join(base, 'exchange-parent'),
    path.join(base, 'exchange'),
    now,
    now,
    JSON.stringify(options.metadata ?? {}),
  )
}

function insertAgentSessionRow(db: any, sessionId: string, spaceId: string | null, state = 'idle'): void {
  const now = new Date().toISOString()
  db.prepare(
    `INSERT INTO studio_agent_sessions(id, space_id, agent_id, mode, title, state, created_at, updated_at)
     VALUES (?, ?, 'pi', 'chat', 'Test Agent', ?, ?, ?)`,
  ).run(sessionId, spaceId, state, now, now)
}

function insertBrowserRow(
  db: any,
  input: {
    id: string
    spaceId: string | null
    state?: string
    tabId?: string
    url?: string
    profileId?: string | null
    runtimeKind?: string
    cid?: string
  },
): void {
  const now = new Date().toISOString()
  const tabId = input.tabId ?? 'TAB-FAKE-1'
  const url = input.url ?? 'https://example.com/'
  const tabs = [
    {
      tabId,
      title: 'Fake Tab',
      url,
      loading: false,
      canGoBack: false,
      canGoForward: false,
      active: true,
      createdAt: now,
    },
  ]
  db.prepare(
    `INSERT INTO studio_browser_sessions(
       id, cid, state, url, title, loading, page_revision, can_go_back, can_go_forward,
       width, height, error, records_json, next_seq, dropped_records, created_at, updated_at, closed_at,
       tabs_json, active_tab_id, selected_element_json, profile_mode, profile_scope, profile_key, keep_profile,
       space_id, runtime_kind, profile_id, last_actor
     ) VALUES (?, ?, ?, ?, 'Fake Tab', 0, 1, 0, 0, 1280, 800, NULL, '[]', 1, 0, ?, ?, CASE WHEN ? = 'closed' THEN ? ELSE NULL END,
       ?, ?, NULL, 'ephemeral', 'workspace', NULL, 0, ?, ?, ?, 'operator')`,
  ).run(
    input.id,
    input.cid ?? `workspace:${input.spaceId ?? 'none'}`,
    input.state ?? 'closed',
    url,
    now,
    now,
    input.state ?? 'closed',
    now,
    JSON.stringify(tabs),
    tabId,
    input.spaceId,
    input.runtimeKind ?? 'managed',
    input.profileId ?? null,
  )
}

function post(
  app: ReturnType<typeof createTestApp> extends Promise<infer T> ? T['app'] : any,
  url: string,
  payload: unknown,
  keyName = idempotencyKey('post'),
  headers: Record<string, string> = {},
) {
  return app.inject({
    method: 'POST',
    url,
    headers: { 'idempotency-key': keyName, ...headers },
    payload: payload as any,
  })
}

// ---------------------------------------------------------------------------
// 1. Manifest + managed runtime resolution
// ---------------------------------------------------------------------------

test('managed Chromium manifest parsing, validation and fetch script (zip extraction, checksum, placeholder guard)', async (t: TestContext) => {
  const root = makeTempDir('relay-chromium-manifest-')
  const platformKey = browserRuntimePlatformKey()
  const saved = saveEnv()

  // Repository manifest is structurally valid and exposes the current platform family metadata.
  const repoManifest = readBrowserRuntimeManifest(MANIFEST_PATH)
  assert.ok(repoManifest.version.length > 0)
  const entries = Object.values(repoManifest.platforms)
  assert.ok(entries.length >= 3)
  for (const entry of entries) {
    assert.match(entry.sha256, /^[a-f0-9]{64}$/)
    assert.ok(entry.size > 0)
    assert.match(entry.url, /^https:\/\//)
    assert.ok(entry.platform.length > 0)
  }
  const currentEntry = repoManifest.platforms[platformKey] ?? entries[0]!
  assert.equal(validateBrowserRuntimeManifestEntry(currentEntry).platform, currentEntry.platform)

  // Invalid manifests are rejected with a clear error.
  assert.throws(
    () =>
      parseBrowserRuntimeManifest({
        version: '1.0.0',
        platforms: {
          [platformKey]: {
            version: '1.0.0',
            platform: platformKey,
            url: 'https://example.invalid/a.zip',
            sha256: 'not-a-sha',
            size: 10,
          },
        },
      }),
    (error: unknown) => error instanceof BrowserRuntimeManifestError,
  )
  assert.throws(
    () =>
      validateBrowserRuntimeManifestEntry({
        version: '1.0.0',
        platform: platformKey,
        url: 'file:///C:/chrome.zip',
        sha256: 'a'.repeat(64),
        size: 10,
      }),
    (error: unknown) => error instanceof BrowserRuntimeManifestError,
  )
  assert.throws(
    () =>
      validateBrowserRuntimeManifestEntry({
        version: '1.0.0',
        platform: platformKey,
        url: 'https://example.invalid/a.zip',
        sha256: 'a'.repeat(64),
        size: 0,
      }),
    (error: unknown) => error instanceof BrowserRuntimeManifestError,
  )
  assert.throws(
    () =>
      validateBrowserRuntimeManifestEntry({
        version: '1.0.0',
        platform: platformKey,
        url: 'https://example.invalid/a.zip',
        sha256: 'a'.repeat(64),
        size: 10,
        executable: '../escape.exe',
      }),
    (error: unknown) => error instanceof BrowserRuntimeManifestError,
  )
  const single = parseBrowserRuntimeManifest({
    version: '2.0.0',
    platform: platformKey,
    url: 'https://example.invalid/chrome.zip',
    sha256: 'b'.repeat(64),
    size: 42,
  })
  assert.equal(single.platforms[platformKey]?.version, '2.0.0')

  // Root manifest contains fail-closed placeholder checksums; the fetch script must refuse them.
  const scriptModule = (await import(pathToFileURL(FETCH_SCRIPT).href)) as {
    readManifest: (file?: string) => any
    selectManifestEntry: (manifest: any, key: string) => any
    sha256Buffer: (buffer: Buffer) => string
    extractZipSafely: (zip: Buffer, dest: string) => void
    installFromManifest: (options: Record<string, unknown>) => Promise<any>
    platformKeyFor: () => string
  }
  assert.equal(scriptModule.platformKeyFor(), platformKey)
  const rootManifest = scriptModule.readManifest(MANIFEST_PATH)
  const rootEntry = scriptModule.selectManifestEntry(rootManifest, platformKey)
  assert.equal(rootEntry.platform, platformKey)
  assert.match(rootEntry.url, /^https:\/\//)
  const help = spawnSync(process.execPath, [FETCH_SCRIPT, '--help'], { encoding: 'utf8', timeout: 15_000 })
  assert.equal(help.status, 0)
  assert.match(help.stdout, /fetch-chromium/)
  const dryRun = spawnSync(process.execPath, [FETCH_SCRIPT, '--dry-run', '--platform', platformKey], {
    encoding: 'utf8',
    timeout: 15_000,
  })
  assert.equal(dryRun.status, 0, dryRun.stderr)
  assert.match(dryRun.stdout, /dry-run:/)
  if (/^0+$/.test(rootEntry.sha256)) {
    assert.match(dryRun.stdout, /placeholder/)
  } else {
    assert.equal(dryRun.stdout.includes(rootEntry.sha256), true)
  }
  // A manifest entry with a placeholder checksum must fail closed before downloading.
  const placeholderManifestPath = path.join(root, 'placeholder-manifest.json')
  fs.writeFileSync(
    placeholderManifestPath,
    JSON.stringify({
      version: rootEntry.version,
      platforms: {
        [platformKey]: { ...rootEntry, sha256: '0'.repeat(64) },
      },
    }),
    'utf8',
  )
  await assert.rejects(
    () =>
      scriptModule.installFromManifest({
        manifestPath: placeholderManifestPath,
        platformKey,
        dataDir: path.join(root, 'placeholder-data'),
        log: () => undefined,
      }),
    /placeholder/,
  )

  // ZIP traversal is rejected before writing anything outside the extraction root.
  const traversalZip = makeStoreZip([{ name: '../evil.txt', data: Buffer.from('evil') }])
  const traversalDest = path.join(root, 'traversal-dest')
  assert.throws(() => scriptModule.extractZipSafely(traversalZip, traversalDest), /escape|invalid|absolute/)
  assert.equal(fs.existsSync(path.join(root, 'evil.txt')), false)

  // Full script install from a local fixture server with verified checksum/size.
  const executableRelative =
    process.platform === 'win32' ? 'chrome-win64/chrome.exe' : 'chrome-linux64/chrome'
  const archive = makeStoreZip([
    { name: executableRelative, data: Buffer.from('fake downloaded chromium binary'), mode: 0o100755 },
    { name: 'README.txt', data: Buffer.from('fixture runtime'), mode: 0o100644 },
  ])
  const archiveSha = scriptModule.sha256Buffer(archive)
  const server = http.createServer((request, response) => {
    if (request.url === '/chrome.zip') {
      response.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': String(archive.length) })
      response.end(archive)
      return
    }
    response.writeHead(404)
    response.end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  t.after(async () => {
    server.closeAllConnections?.()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    restoreEnv(saved)
  })
  const installDataDir = path.join(root, 'install-data')
  const fixtureManifestPath = path.join(root, 'fixture-manifest.json')
  const fixtureManifest = {
    version: '1.0.0',
    platforms: {
      [platformKey]: {
        version: '1.0.0',
        platform: platformKey,
        url: `http://127.0.0.1:${port}/chrome.zip`,
        sha256: archiveSha,
        size: archive.length,
        executable: executableRelative,
      },
    },
  }
  fs.writeFileSync(fixtureManifestPath, JSON.stringify(fixtureManifest, null, 2), 'utf8')
  const installed = await scriptModule.installFromManifest({
    manifestPath: fixtureManifestPath,
    platformKey,
    dataDir: installDataDir,
    log: () => undefined,
  })
  assert.equal(installed.targetDir, path.join(installDataDir, 'browser-runtime', platformKey, '1.0.0'))
  assert.equal(fs.existsSync(path.join(installed.targetDir, '.ready.json')), true)
  assert.equal(fs.existsSync(installed.targetDir, executableRelative), true)
  const again = await scriptModule.installFromManifest({
    manifestPath: fixtureManifestPath,
    platformKey,
    dataDir: installDataDir,
    log: () => undefined,
  })
  assert.equal(again.alreadyInstalled, true)

  const emptyResources = path.join(root, 'empty-resources')
  fs.mkdirSync(emptyResources, { recursive: true })
  const installedResolution = resolveBrowserRuntime({
    env: {},
    dataDir: installDataDir,
    appResourcesDir: emptyResources,
    allowSystemFallback: false,
  })
  assert.equal(installedResolution.available, true)
  assert.equal(installedResolution.kind, 'download')
  assert.equal(installedResolution.source, 'cache')
  assert.equal(installedResolution.version, '1.0.0')
  assert.equal(installedResolution.degraded, false)
  assert.ok(installedResolution.executablePath && fs.existsSync(installedResolution.executablePath))

  // Checksum mismatch rejects the download and leaves no installed marker.
  const badManifestPath = path.join(root, 'bad-manifest.json')
  fs.writeFileSync(
    badManifestPath,
    JSON.stringify({
      version: '1.0.0',
      platforms: {
        [platformKey]: {
          ...fixtureManifest.platforms[platformKey],
          sha256: 'f'.repeat(64),
        },
      },
    }),
    'utf8',
  )
  const badDataDir = path.join(root, 'bad-data')
  await assert.rejects(
    () => scriptModule.installFromManifest({ manifestPath: badManifestPath, platformKey, dataDir: badDataDir, log: () => undefined }),
    /sha256 mismatch/,
  )
  assert.equal(fs.existsSync(path.join(badDataDir, 'browser-runtime', platformKey, '1.0.0')), false)
})

test('managed Chromium resolution precedence, no silent system fallback and explicit fallback', (t: TestContext) => {
  const root = makeTempDir('relay-chromium-resolve-')
  const platformKey = browserRuntimePlatformKey()
  const dataDir = path.join(root, 'data')
  const resources = path.join(root, 'resources')
  const emptyResources = path.join(root, 'empty-resources')
  fs.mkdirSync(emptyResources, { recursive: true })
  const exeName = process.platform === 'win32' ? 'chrome.exe' : 'chrome'

  const bundled = writeBundledRuntime(resources, platformKey, '159.0.8000.1', `chrome-bundle/${exeName}`)
  const cached = writeCachedRuntime(dataDir, platformKey, '160.0.9000.2', `chrome-cache/${exeName}`)
  const overridePath = writeFakeExecutable(path.join(root, 'override', exeName), 'override fake chromium')

  // 1. Env override wins over bundled and cache.
  const envOverride = resolveBrowserRuntime({
    env: {
      MATRIX_BROWSER_EXECUTABLE: overridePath,
      MATRIX_BROWSER_VERSION: '161.0.7000.3',
    },
    dataDir,
    appResourcesDir: resources,
  })
  assert.equal(envOverride.available, true)
  assert.equal(envOverride.kind, 'managed')
  assert.equal(envOverride.source, 'env')
  assert.equal(envOverride.executablePath, overridePath)
  assert.equal(envOverride.version, '161.0.7000.3')
  assert.equal(envOverride.degraded, false)

  // A broken override must never silently fall through to bundled/cache/system.
  const missingOverride = path.join(root, 'override', 'missing.exe')
  const brokenEnv = resolveBrowserRuntime({
    env: { MATRIX_BROWSER_EXECUTABLE: missingOverride, MATRIX_BROWSER_ALLOW_SYSTEM_FALLBACK: '1' },
    dataDir,
    appResourcesDir: resources,
    allowSystemFallback: true,
  })
  assert.equal(brokenEnv.available, false)
  assert.equal(brokenEnv.kind, 'none')
  assert.equal(brokenEnv.source, 'env')
  assert.equal(brokenEnv.executablePath, null)
  assert.match(String(brokenEnv.reason), /override-not-found/)
  assert.ok(brokenEnv.remediation && brokenEnv.remediation.length > 20)

  const relativeOverride = resolveBrowserRuntime({
    env: { MATRIX_BROWSER_EXECUTABLE: 'relative/chrome.exe' },
    dataDir,
    appResourcesDir: resources,
  })
  assert.equal(relativeOverride.available, false)
  assert.equal(relativeOverride.source, 'env')
  assert.match(String(relativeOverride.reason), /override-not-absolute/)

  // 2. Bundled runtime wins over download cache when no override is set.
  const bundledRes = resolveBrowserRuntime({
    env: {},
    dataDir,
    appResourcesDir: resources,
    allowSystemFallback: false,
  })
  assert.equal(bundledRes.available, true)
  assert.equal(bundledRes.kind, 'managed')
  assert.equal(bundledRes.source, 'bundled')
  assert.equal(bundledRes.version, '159.0.8000.1')
  assert.equal(bundledRes.executablePath, bundled.executablePath)
  assert.equal(bundledRes.degraded, false)

  // 3. Cache is used when no bundled runtime exists.
  const cachedRes = resolveBrowserRuntime({
    env: {},
    dataDir,
    appResourcesDir: emptyResources,
    allowSystemFallback: false,
  })
  assert.equal(cachedRes.available, true)
  assert.equal(cachedRes.kind, 'download')
  assert.equal(cachedRes.source, 'cache')
  assert.equal(cachedRes.version, '160.0.9000.2')
  assert.equal(cachedRes.executablePath, cached.executablePath)

  // Invalid bundled manifest is skipped in favor of cache.
  const invalidResources = path.join(root, 'invalid-resources')
  const invalidBundle = writeBundledRuntime(invalidResources, platformKey, '159.0.1.0', `chrome/${exeName}`)
  fs.writeFileSync(invalidBundle.manifestPath, JSON.stringify({ version: '159.0.1.0' }), 'utf8')
  const skippedBundle = resolveBrowserRuntime({
    env: {},
    dataDir,
    appResourcesDir: invalidResources,
    allowSystemFallback: false,
  })
  assert.equal(skippedBundle.available, true)
  assert.equal(skippedBundle.source, 'cache')

  // 4. Tampered cache never silently falls back to system browser; unavailable with remediation.
  const tamperedData = path.join(root, 'tampered-data')
  writeCachedRuntime(tamperedData, platformKey, '160.0.1.0', `chrome/${exeName}`, 'original', { tamper: true })
  const tamperedRes = resolveBrowserRuntime({
    env: {},
    dataDir: tamperedData,
    appResourcesDir: emptyResources,
    allowSystemFallback: false,
  })
  assert.equal(tamperedRes.available, false)
  assert.equal(tamperedRes.kind, 'none')
  assert.equal(tamperedRes.executablePath, null)
  assert.equal(tamperedRes.degraded, false)
  assert.match(String(tamperedRes.reason), /cache/)
  assert.match(String(tamperedRes.remediation), /fetch-chromium/)
  assert.match(String(tamperedRes.remediation), /MATRIX_BROWSER_EXECUTABLE/)

  // Missing executableSha256 in a cache marker is rejected (checksum required).
  const unverifiedData = path.join(root, 'unverified-data')
  writeCachedRuntime(unverifiedData, platformKey, '160.0.2.0', `chrome/${exeName}`, 'unverified', { omitSha: true })
  const unverifiedRes = resolveBrowserRuntime({
    env: {},
    dataDir: unverifiedData,
    appResourcesDir: emptyResources,
    allowSystemFallback: false,
  })
  assert.equal(unverifiedRes.available, false)
  assert.match(String(unverifiedRes.reason), /missing-checksum/)

  // 5. System fallback only when explicitly allowed.
  const systemAvailable = discoverBrowserExecutable({ env: {} }).available
  const noFallback = resolveBrowserRuntime({
    env: {},
    dataDir: path.join(root, 'none-data'),
    appResourcesDir: emptyResources,
    allowSystemFallback: false,
  })
  if (systemAvailable) {
    assert.equal(noFallback.available, false)
    assert.equal(noFallback.kind, 'none')
    assert.equal(noFallback.source, 'none')
  }
  const allowFallback = resolveBrowserRuntime({
    env: { MATRIX_BROWSER_ALLOW_SYSTEM_FALLBACK: '1' },
    dataDir: path.join(root, 'none-data'),
    appResourcesDir: emptyResources,
    allowSystemFallback: false,
  })
  const optFallback = resolveBrowserRuntime({
    env: {},
    dataDir: path.join(root, 'none-data'),
    appResourcesDir: emptyResources,
    allowSystemFallback: true,
  })
  for (const fallback of [allowFallback, optFallback]) {
    if (systemAvailable) {
      assert.equal(fallback.available, true)
      assert.equal(fallback.kind, 'system')
      assert.equal(fallback.source, 'system')
      assert.equal(fallback.degraded, true)
      assert.ok(fallback.executablePath && fs.existsSync(fallback.executablePath))
      assert.ok(fallback.remediation)
    } else {
      assert.equal(fallback.available, false)
      assert.equal(fallback.kind, 'none')
      assert.match(String(fallback.reason), /system/)
    }
  }

  // Invalid bundled manifest with no cache and no fallback still reports bundled-invalid reason.
  const onlyInvalidResources = path.join(root, 'only-invalid-resources')
  const onlyInvalid = writeBundledRuntime(onlyInvalidResources, platformKey, '159.0.1.0', `chrome/${exeName}`)
  fs.writeFileSync(onlyInvalid.manifestPath, JSON.stringify({ version: '159.0.1.0' }), 'utf8')
  const invalidRes = resolveBrowserRuntime({
    env: {},
    dataDir: path.join(root, 'empty-data'),
    appResourcesDir: onlyInvalidResources,
    allowSystemFallback: false,
  })
  assert.equal(invalidRes.available, false)
  assert.match(String(invalidRes.reason), /bundled-invalid/)
  assert.ok(invalidRes.remediation)
  void t
})

// ---------------------------------------------------------------------------
// 2. URL / SSRF policy
// ---------------------------------------------------------------------------

test('browser URL policy blocks control plane, private/metadata hosts, non-http schemes; local preview requires exact origin', () => {
  assert.equal(normalizeBrowserUrl('https://example.com/a?b=1#c'), 'https://example.com/a?b=1#c')
  assert.equal(normalizeBrowserUrl('about:blank'), 'about:blank')
  assert.equal(
    normalizeBrowserUrl('http://127.0.0.1:8080/a', { allowLocalOrigins: ['http://127.0.0.1:8080'] }),
    'http://127.0.0.1:8080/a',
  )
  // Different port is a different origin.
  assert.throws(
    () => normalizeBrowserUrl('http://127.0.0.1:8081/a', { allowLocalOrigins: ['http://127.0.0.1:8080'] }),
    (error: unknown) => error instanceof BrowserRuntimeError && error.statusCode === 400,
  )
  // Configured control plane port and 4080 stay blocked even when allow-listed.
  for (const port of [4080, 4444]) {
    assert.throws(
      () =>
        normalizeBrowserUrl(`http://127.0.0.1:${port}/api/v1/health`, {
          allowLocalOrigins: [`http://127.0.0.1:${port}`],
          controlPlanePort: 4444,
        }),
      (error: unknown) =>
        error instanceof BrowserRuntimeError &&
        error.code === 'VALIDATION_ERROR' &&
        (error.details as any)?.reason === 'control-plane',
    )
  }

  const blocked = [
    'file:///C:/Windows/win.ini',
    'file://server/share/page.html',
    'view-source:http://example.com/',
    'chrome://settings',
    'chrome-extension://abc/page.html',
    'devtools://devtools/bundled/inspector.html',
    'javascript:alert(1)',
    'data:text/html,<h1>x</h1>',
    'blob:http://example.com/x',
    'ftp://example.com/file',
    'ws://example.com/socket',
    'http://localhost:3000/',
    'http://127.0.0.1:8080/',
    'http://169.254.169.254/latest/meta-data/',
    'http://100.100.100.200/latest/meta-data/',
    'http://metadata.google.internal/computeMetadata/v1/',
    'http://[fd00::1]/',
    'http://[fe80::1]/',
    'http://10.0.0.2/',
    'http://192.168.1.4/',
    'http://0.0.0.0/',
    'http://user:secret@example.com/',
    'http://example.com/\nheader',
    `https://example.com/${'a'.repeat(2_100)}`,
  ]
  for (const url of blocked) {
    assert.throws(
      () => normalizeBrowserUrl(url),
      (error: unknown) => error instanceof BrowserRuntimeError && error.statusCode === 400,
      `expected blocked ${JSON.stringify(url.slice(0, 80))}`,
    )
  }

  assert.equal(resolveLocalPreviewOrigin('http://127.0.0.1:5173/app'), 'http://127.0.0.1:5173')
  assert.equal(resolveLocalPreviewOrigin('http://localhost:5173/'), 'http://localhost:5173')
  assert.equal(resolveLocalPreviewOrigin('http://localhost:5173/', { controlPlanePort: 5173 }), null)
  assert.equal(resolveLocalPreviewOrigin('http://169.254.169.254/'), null)

  const preview = resolveBrowserNavigationUrl('http://127.0.0.1:5173/app', {}, true, null)
  assert.equal(preview.url, 'http://127.0.0.1:5173/app')
  assert.equal(preview.previewOrigin, 'http://127.0.0.1:5173')
  assert.throws(
    () => resolveBrowserNavigationUrl('http://169.254.169.254/latest/meta-data/', {}, true, null),
    (error: unknown) => error instanceof BrowserRuntimeError && error.statusCode === 400,
  )
  assert.throws(
    () => resolveBrowserNavigationUrl('http://example.com/', {}, true, null),
    (error: unknown) => error instanceof BrowserRuntimeError && error.statusCode === 400,
  )
  assert.throws(
    () => resolveBrowserNavigationUrl('file:///etc/passwd', {}, true, null),
    (error: unknown) => error instanceof BrowserRuntimeError && error.statusCode === 400,
  )
})

// ---------------------------------------------------------------------------
// 3. Profiles / annotations / routes / auth (no browser launch)
// ---------------------------------------------------------------------------

test('browser profiles, annotations, runtime routes and workspace policy (no CDP launch)', async (t: TestContext) => {
  const root = makeTempDir('relay-browser-routes-')
  const saved = saveEnv()
  process.env.MATRIX_BROWSER_EXECUTABLE = path.join(root, 'missing-browser.exe')
  delete process.env.MATRIX_BROWSER_ALLOW_SYSTEM_FALLBACK
  delete process.env.MATRIX_BROWSER_ALLOW_LOCAL_ORIGINS
  delete process.env.MATRIX_BROWSER_VERSION
  delete process.env.MATRIX_BROWSER_RESOURCES_DIR
  delete process.env.MATRIX_CHROMIUM_DIR
  const instance = await createTestApp(root)
  t.after(async () => {
    await instance.close().catch(() => undefined)
    restoreEnv(saved)
  })
  const { app, services } = instance
  const workspaceId = 'SPC-BROWSER-TEST'
  const otherWorkspaceId = 'SPC-BROWSER-OTHER'
  insertWorkspaceRow(services.db, workspaceId)
  insertWorkspaceRow(services.db, otherWorkspaceId)

  // ----- browser runtime status route + probe -----------------------------
  const unavailableStatus = await app.inject({ method: 'GET', url: '/api/v1/studio/browser-runtime' })
  assert.equal(unavailableStatus.statusCode, 200, unavailableStatus.body)
  assert.equal(unavailableStatus.json().data.runtime.available, false)
  assert.equal(unavailableStatus.json().data.runtime.kind, 'none')
  assert.match(String(unavailableStatus.json().data.runtime.remediation), /fetch-chromium/)

  const fakeExecutable = writeFakeExecutable(path.join(root, 'probe-browser.exe'))
  process.env.MATRIX_BROWSER_EXECUTABLE = fakeExecutable
  process.env.MATRIX_BROWSER_VERSION = '999.1.2'
  const probed = await post(app, '/api/v1/studio/browser-runtime/probe', {})
  assert.equal(probed.statusCode, 200, probed.body)
  assert.equal(probed.json().data.runtime.available, true)
  assert.equal(probed.json().data.runtime.kind, 'managed')
  assert.equal(probed.json().data.runtime.source, 'env')
  assert.equal(probed.json().data.runtime.version, '999.1.2')
  const cachedStatus = await app.inject({ method: 'GET', url: '/api/v1/studio/browser-runtime' })
  assert.equal(cachedStatus.statusCode, 200)
  assert.equal(cachedStatus.json().data.runtime.available, true)

  // Restore broken override for unavailable browser create validation tests.
  process.env.MATRIX_BROWSER_EXECUTABLE = path.join(root, 'missing-browser.exe')

  // ----- browser create unavailable / validation precedence ----------------
  const browserBase = `/api/v1/studio/workspaces/${workspaceId}/browsers`
  const unavailable = await post(app, browserBase, { url: 'https://example.com/' })
  assert.equal(unavailable.statusCode, 422, unavailable.body)
  assert.equal(unavailable.json().error.code, 'BROWSER_RUNTIME_UNAVAILABLE')
  assert.ok(unavailable.json().error.details?.runtime)
  assert.ok(unavailable.json().error.details?.remediation)
  const badUrl = await post(app, browserBase, { url: 'file:///C:/Windows/win.ini' })
  assert.equal(badUrl.statusCode, 400, badUrl.body)
  assert.equal(badUrl.json().error.code, 'VALIDATION_ERROR')
  const missingKey = await app.inject({
    method: 'POST',
    url: browserBase,
    payload: { url: 'https://example.com/' },
  })
  assert.equal(missingKey.statusCode, 400, missingKey.body)
  const unknownWorkspace = await post(app, '/api/v1/studio/workspaces/NOPE/browsers', { url: 'about:blank' })
  assert.equal(unknownWorkspace.statusCode, 404, unknownWorkspace.body)
  // Invalid profile scope combinations are validated before runtime availability.
  const badProfileScope = await post(app, browserBase, {
    url: 'about:blank',
    profileMode: 'persistent',
    profileScope: 'project',
  })
  assert.equal(badProfileScope.statusCode, 400, badProfileScope.body)
  assert.equal(badProfileScope.json().error.code, 'VALIDATION_ERROR')
  const noRows = services.db
    .prepare('SELECT COUNT(*) AS count FROM studio_browser_sessions WHERE space_id = ?')
    .get(workspaceId) as { count: number }
  assert.equal(Number(noRows.count), 0)

  // ----- profiles CRUD ------------------------------------------------------
  const createdProfileRes = await post(app, '/api/v1/studio/browser-profiles', {
    name: 'Workspace Main',
    scope: 'workspace',
    scopeId: workspaceId,
  })
  assert.equal(createdProfileRes.statusCode, 201, createdProfileRes.body)
  const profile = createdProfileRes.json().data.profile
  assert.match(profile.id, /^BPF-/)
  assert.equal(profile.name, 'Workspace Main')
  assert.equal(profile.scope, 'workspace')
  assert.equal(profile.scopeId, workspaceId)
  assert.equal(profile.persistent, true)
  assert.ok(profile.profileDir.startsWith(path.join(root, 'data', 'browser-profiles', 'profiles')))
  assert.equal(fs.existsSync(profile.profileDir), true)
  const profileKey = idempotencyKey('profile-create')
  const createdWithKey = await post(
    app,
    '/api/v1/studio/browser-profiles',
    { name: 'Exact Replay', scope: 'workspace', scopeId: workspaceId },
    profileKey,
  )
  assert.equal(createdWithKey.statusCode, 201, createdWithKey.body)
  const replaySameKey = await post(
    app,
    '/api/v1/studio/browser-profiles',
    { name: 'Exact Replay', scope: 'workspace', scopeId: workspaceId },
    profileKey,
  )
  assert.equal(replaySameKey.statusCode, 201)
  assert.equal(replaySameKey.json().data.profile.id, createdWithKey.json().data.profile.id)
  const missingProfileKey = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/browser-profiles',
    payload: { name: 'No Key', scope: 'workspace' },
  })
  assert.equal(missingProfileKey.statusCode, 400, missingProfileKey.body)

  const projectProfileRes = await post(app, '/api/v1/studio/browser-profiles', {
    name: 'Project Profile',
    scope: 'project',
    scopeId: 'PRJ-1',
  })
  assert.equal(projectProfileRes.statusCode, 201, projectProfileRes.body)
  const projectProfile = projectProfileRes.json().data.profile

  const listedProfiles = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/browser-profiles?workspaceId=${workspaceId}`,
  })
  assert.equal(listedProfiles.statusCode, 200, listedProfiles.body)
  const workspaceProfileIds = listedProfiles.json().data.items.map((entry: any) => entry.id) as string[]
  assert.ok(workspaceProfileIds.includes(profile.id))
  assert.ok(!workspaceProfileIds.includes(projectProfile.id))
  const projectProfiles = await app.inject({
    method: 'GET',
    url: '/api/v1/studio/browser-profiles?projectId=PRJ-1',
  })
  assert.equal(projectProfiles.statusCode, 200)
  assert.deepEqual(
    projectProfiles.json().data.items.map((entry: any) => entry.id),
    [projectProfile.id],
  )

  // Clone copies files and creates a new controlled directory.
  fs.writeFileSync(path.join(profile.profileDir, 'Cookies'), 'persisted-cookie-data', 'utf8')
  const clonedRes = await post(app, `/api/v1/studio/browser-profiles/${profile.id}/clone`, { name: 'Workspace Clone' })
  assert.equal(clonedRes.statusCode, 201, clonedRes.body)
  const cloned = clonedRes.json().data.profile
  assert.notEqual(cloned.id, profile.id)
  assert.equal(cloned.name, 'Workspace Clone')
  assert.equal(cloned.scope, 'workspace')
  assert.equal(cloned.scopeId, workspaceId)
  assert.equal(fs.readFileSync(path.join(cloned.profileDir, 'Cookies'), 'utf8'), 'persisted-cookie-data')

  // Delete refuses an in-use profile (active browser row) with 409 BROWSER_PROFILE_IN_USE.
  const inUseBrowserId = 'BRW-IN-USE'
  insertBrowserRow(services.db, {
    id: inUseBrowserId,
    spaceId: workspaceId,
    state: 'open',
    profileId: profile.id,
  })
  const inUseDelete = await app.inject({
    method: 'DELETE',
    url: `/api/v1/studio/browser-profiles/${profile.id}`,
    headers: { 'idempotency-key': idempotencyKey('del-in-use') },
  })
  assert.equal(inUseDelete.statusCode, 409, inUseDelete.body)
  assert.equal(inUseDelete.json().error.code, 'BROWSER_PROFILE_IN_USE')
  services.db.prepare("UPDATE studio_browser_sessions SET state = 'closed', closed_at = ? WHERE id = ?").run(new Date().toISOString(), inUseBrowserId)
  const deleteCloned = await app.inject({
    method: 'DELETE',
    url: `/api/v1/studio/browser-profiles/${cloned.id}`,
    headers: { 'idempotency-key': idempotencyKey('del-clone') },
  })
  assert.equal(deleteCloned.statusCode, 200, deleteCloned.body)
  assert.deepEqual(deleteCloned.json().data, { deleted: true })
  assert.equal(fs.existsSync(cloned.profileDir), false)

  // ----- annotations on a persisted closed browser row ---------------------
  const browserId = 'BRW-ANN-TEST'
  insertBrowserRow(services.db, {
    id: browserId,
    spaceId: workspaceId,
    state: 'closed',
    tabId: 'TAB-ANN-1',
    runtimeKind: 'managed',
  })
  const getClosedBrowser = await app.inject({ method: 'GET', url: `/api/v1/studio/browsers/${browserId}` })
  assert.equal(getClosedBrowser.statusCode, 200, getClosedBrowser.body)
  const closedBrowser = getClosedBrowser.json().data.browser
  assert.equal(closedBrowser.browserId, browserId)
  assert.equal(closedBrowser.spaceId, workspaceId)
  assert.equal(closedBrowser.workspaceId, workspaceId)
  assert.equal(closedBrowser.runtime, 'managed')
  assert.equal(closedBrowser.tabs[0].annotationsCount, 0)
  assert.equal(closedBrowser.tabs[0].profileId, null)

  const operatorAnnotationKey = idempotencyKey('ann-op')
  const createdAnn = await post(
    app,
    `/api/v1/studio/browsers/${browserId}/tabs/TAB-ANN-1/annotations`,
    { body: 'Please verify this button', selectedRef: '@e1' },
    operatorAnnotationKey,
  )
  assert.equal(createdAnn.statusCode, 201, createdAnn.body)
  const annotation = createdAnn.json().data.annotation
  assert.match(annotation.id, /^ANN-/)
  assert.equal(annotation.browserId, browserId)
  assert.equal(annotation.tabId, 'TAB-ANN-1')
  assert.equal(annotation.createdBy, 'operator')
  assert.equal(annotation.selectedRef, '@e1')
  const replayAnn = await post(
    app,
    `/api/v1/studio/browsers/${browserId}/tabs/TAB-ANN-1/annotations`,
    { body: 'Please verify this button', selectedRef: '@e1' },
    operatorAnnotationKey,
  )
  assert.equal(replayAnn.statusCode, 201)
  assert.equal(replayAnn.json().data.annotation.id, annotation.id)

  const listAnn = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/browsers/${browserId}/tabs/TAB-ANN-1/annotations`,
  })
  assert.equal(listAnn.statusCode, 200, listAnn.body)
  assert.equal(listAnn.json().data.items.length, 1)
  const refreshedClosed = await app.inject({ method: 'GET', url: `/api/v1/studio/browsers/${browserId}` })
  assert.equal(refreshedClosed.statusCode, 200)
  assert.equal(refreshedClosed.json().data.browser.tabs[0].annotationsCount, 1)
  assert.equal(refreshedClosed.json().data.browser.annotationsCount, 1)
  assert.equal(refreshedClosed.json().data.browser.annotations[0].id, annotation.id)

  // Unimplemented P1/P2 actions still return 422 CAPABILITY_UNSUPPORTED.
  const p1Action = await post(app, `/api/v1/studio/browsers/${browserId}/actions`, {
    action: 'clipboardRead',
  })
  assert.equal(p1Action.statusCode, 422, p1Action.body)
  assert.equal(p1Action.json().error.code, 'CAPABILITY_UNSUPPORTED')
  const p2Action = await post(app, `/api/v1/studio/browsers/${browserId}/actions`, {
    action: 'extensionList',
  })
  assert.equal(p2Action.statusCode, 422, p2Action.body)
  assert.equal(p2Action.json().error.code, 'CAPABILITY_UNSUPPORTED')
  const p1Profile = await post(app, `/api/v1/studio/browsers/${browserId}/actions`, {
    action: 'setProfile',
    profileId: profile.id,
  })
  assert.equal(p1Profile.statusCode, 422, p1Profile.body)
  assert.equal(p1Profile.json().error.code, 'CAPABILITY_UNSUPPORTED')
  // Implemented setOffline now reaches the runtime on a closed browser (state error, not 422).
  const closedSetOffline = await post(app, `/api/v1/studio/browsers/${browserId}/actions`, {
    action: 'setOffline',
    offline: true,
  })
  assert.equal(closedSetOffline.statusCode, 409, closedSetOffline.body)
  assert.equal(closedSetOffline.json().error.code, 'INVALID_STATE_TRANSITION')
  const emptyDownloads = await app.inject({ method: 'GET', url: `/api/v1/studio/browsers/${browserId}/downloads` })
  assert.equal(emptyDownloads.statusCode, 200, emptyDownloads.body)
  assert.deepEqual(emptyDownloads.json().data.items, [])
  const unknownAction = await post(app, `/api/v1/studio/browsers/${browserId}/actions`, { action: 'teleport' })
  assert.equal(unknownAction.statusCode, 400, unknownAction.body)
  const invalidViewport = await post(app, `/api/v1/studio/browsers/${browserId}/actions`, { action: 'setViewport' })
  assert.equal(invalidViewport.statusCode, 400, invalidViewport.body)

  // Operator delete annotation + events.
  const deletedAnn = await app.inject({
    method: 'DELETE',
    url: `/api/v1/studio/browsers/${browserId}/annotations/${annotation.id}`,
    headers: { 'idempotency-key': idempotencyKey('ann-del') },
  })
  assert.equal(deletedAnn.statusCode, 200, deletedAnn.body)
  assert.deepEqual(deletedAnn.json().data, { deleted: true })
  const events = services.db
    .prepare("SELECT * FROM studio_events WHERE type = 'studio.browser.annotation' AND browser_id = ? ORDER BY id ASC")
    .all(browserId) as Array<{ workspace_id: string | null; payload_json: string }>
  assert.ok(events.length >= 2)
  assert.ok(events.every((event) => event.workspace_id === workspaceId))

  // ----- agent-control browser routes + policy ------------------------------
  const agentSessionId = 'AGS-BROWSER-TEST'
  insertAgentSessionRow(services.db, agentSessionId, workspaceId)
  const { issueSessionControlToken } = await import('../src/studio/agent-token.js')
  const { rawToken } = issueSessionControlToken(services.db, { sessionId: agentSessionId })
  const agentHeaders = { authorization: `Bearer ${rawToken}` }

  // No token / operator-like token is rejected by agent-control auth.
  const agentNoAuth = await app.inject({ method: 'GET', url: '/api/v1/studio/agent-control/browser?includeClosed=1' })
  assert.equal(agentNoAuth.statusCode, 401, agentNoAuth.body)
  const sessionTokenOnOperator = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/browsers/${browserId}`,
    headers: agentHeaders,
  })
  assert.equal(sessionTokenOnOperator.statusCode, 403, sessionTokenOnOperator.body)

  const agentList = await app.inject({
    method: 'GET',
    url: '/api/v1/studio/agent-control/browser?includeClosed=1',
    headers: agentHeaders,
  })
  assert.equal(agentList.statusCode, 200, agentList.body)
  assert.ok(agentList.json().data.items.some((item: any) => item.browserId === browserId))

  const agentAnnotationRes = await post(
    app,
    `/api/v1/studio/agent-control/browser/${browserId}/tabs/TAB-ANN-1/annotations`,
    { body: 'Agent note' },
    idempotencyKey('ann-agent'),
    agentHeaders,
  )
  assert.equal(agentAnnotationRes.statusCode, 201, agentAnnotationRes.body)
  const agentAnnotation = agentAnnotationRes.json().data.annotation
  assert.equal(agentAnnotation.createdBy, `agent:${agentSessionId}`)
  const agentListAnnotations = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/agent-control/browser/${browserId}/tabs/TAB-ANN-1/annotations`,
    headers: agentHeaders,
  })
  assert.equal(agentListAnnotations.statusCode, 200, agentListAnnotations.body)
  assert.ok(agentListAnnotations.json().data.items.some((item: any) => item.id === agentAnnotation.id))
  const agentEmptyDownloads = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/agent-control/browser/${browserId}/downloads`,
    headers: agentHeaders,
  })
  assert.equal(agentEmptyDownloads.statusCode, 200, agentEmptyDownloads.body)
  assert.deepEqual(agentEmptyDownloads.json().data.items, [])

  // Cross-workspace browser is forbidden for the agent.
  const foreignBrowserId = 'BRW-OTHER-WS'
  insertBrowserRow(services.db, { id: foreignBrowserId, spaceId: otherWorkspaceId, state: 'closed' })
  const foreignAction = await post(
    app,
    `/api/v1/studio/agent-control/browser/${foreignBrowserId}/actions`,
    { action: 'snapshot' },
    idempotencyKey('agent-foreign'),
    agentHeaders,
  )
  assert.equal(foreignAction.statusCode, 403, foreignAction.body)
  const missingBrowser = await post(
    app,
    '/api/v1/studio/agent-control/browser/BRW-NOPE/actions',
    { action: 'snapshot' },
    idempotencyKey('agent-missing'),
    agentHeaders,
  )
  assert.equal(missingBrowser.statusCode, 404, missingBrowser.body)

  // Workspace metadata browser.use=false disables agent browser routes.
  services.db
    .prepare('UPDATE studio_spaces SET metadata_json = ? WHERE id = ?')
    .run(JSON.stringify({ browser: { use: false } }), workspaceId)
  const disabledList = await app.inject({
    method: 'GET',
    url: '/api/v1/studio/agent-control/browser?includeClosed=1',
    headers: agentHeaders,
  })
  assert.equal(disabledList.statusCode, 403, disabledList.body)
  assert.match(disabledList.json().error.messageEn, /browser\.use=false/)
  const disabledAnnotate = await post(
    app,
    `/api/v1/studio/agent-control/browser/${browserId}/tabs/TAB-ANN-1/annotations`,
    { body: 'blocked' },
    idempotencyKey('ann-disabled'),
    agentHeaders,
  )
  assert.equal(disabledAnnotate.statusCode, 403, disabledAnnotate.body)
  // Operator APIs still work while agent browser use is disabled.
  const operatorWhileDisabled = await app.inject({ method: 'GET', url: `/api/v1/studio/browsers/${browserId}` })
  assert.equal(operatorWhileDisabled.statusCode, 200)
  services.db
    .prepare('UPDATE studio_spaces SET metadata_json = ? WHERE id = ?')
    .run(JSON.stringify({}), workspaceId)

  // Agent session without workspace binding gets 403.
  const unboundSessionId = 'AGS-UNBOUND'
  insertAgentSessionRow(services.db, unboundSessionId, null)
  const unboundToken = issueSessionControlToken(services.db, { sessionId: unboundSessionId }).rawToken
  const unboundList = await app.inject({
    method: 'GET',
    url: '/api/v1/studio/agent-control/browser',
    headers: { authorization: `Bearer ${unboundToken}` },
  })
  assert.equal(unboundList.statusCode, 403, unboundList.body)
})

test('operator vs agent-control token isolation with RELAY_AUTH_TOKEN configured', async (t: TestContext) => {
  const root = makeTempDir('relay-browser-auth-')
  const saved = saveEnv()
  process.env.MATRIX_BROWSER_EXECUTABLE = path.join(root, 'missing-browser.exe')
  delete process.env.MATRIX_BROWSER_ALLOW_SYSTEM_FALLBACK
  const operatorToken = 'operator-test-token'
  const instance = await createTestApp(root, { authToken: operatorToken })
  t.after(async () => {
    await instance.close().catch(() => undefined)
    restoreEnv(saved)
  })
  const { app, services } = instance
  const workspaceId = 'SPC-AUTH-TEST'
  insertWorkspaceRow(services.db, workspaceId)
  const sessionId = 'AGS-AUTH-TEST'
  insertAgentSessionRow(services.db, sessionId, workspaceId)
  const { issueSessionControlToken } = await import('../src/studio/agent-token.js')
  const rawToken = issueSessionControlToken(services.db, { sessionId }).rawToken
  const operatorHeaders = { authorization: `Bearer ${operatorToken}` }
  const sessionHeaders = { authorization: `Bearer ${rawToken}` }

  const noAuth = await app.inject({ method: 'GET', url: '/api/v1/studio/browser-runtime' })
  assert.equal(noAuth.statusCode, 401, noAuth.body)
  const operator = await app.inject({ method: 'GET', url: '/api/v1/studio/browser-runtime', headers: operatorHeaders })
  assert.equal(operator.statusCode, 200, operator.body)
  assert.equal(operator.json().data.runtime.available, false)
  const sessionOnOperator = await app.inject({
    method: 'GET',
    url: '/api/v1/studio/browser-runtime',
    headers: sessionHeaders,
  })
  assert.equal(sessionOnOperator.statusCode, 403, sessionOnOperator.body)
  const operatorOnAgentControl = await app.inject({
    method: 'GET',
    url: '/api/v1/studio/agent-control/browser',
    headers: operatorHeaders,
  })
  assert.equal(operatorOnAgentControl.statusCode, 401, operatorOnAgentControl.body)
  const sessionOnAgentControl = await app.inject({
    method: 'GET',
    url: '/api/v1/studio/agent-control/browser',
    headers: sessionHeaders,
  })
  assert.equal(sessionOnAgentControl.statusCode, 200, sessionOnAgentControl.body)
  assert.deepEqual(sessionOnAgentControl.json().data.items, [])
})

// ---------------------------------------------------------------------------
// 4. Real CDP integration (auto-skip when no local Chromium/Chrome/Edge)
// ---------------------------------------------------------------------------

test('workspace browser real CDP: snapshot/elementRef/actions/eval/annotations/agent-control/URL policy/legacy compat', async (t: TestContext) => {
  const saved = saveEnv()
  const root = makeTempDir('relay-chromium-cdp-')
  const probeResolution = resolveBrowserRuntime({
    env: { ...process.env, MATRIX_BROWSER_ALLOW_SYSTEM_FALLBACK: '1' },
    dataDir: path.join(root, 'probe-data'),
    allowSystemFallback: true,
  })
  if (!probeResolution.available || !probeResolution.executablePath) {
    restoreEnv(saved)
    t.skip(
      `No local Chromium/Chrome/Edge or managed browser runtime available (${probeResolution.reason ?? 'unavailable'}); real CDP browser acceptance skipped, not faked.`,
    )
    return
  }
  const server = await startFixtureServer()
  const executablePath = probeResolution.executablePath
  process.env.MATRIX_BROWSER_EXECUTABLE = executablePath
  process.env.MATRIX_BROWSER_VERSION = '159.0.8154.112'
  delete process.env.MATRIX_BROWSER_ALLOW_SYSTEM_FALLBACK
  process.env.MATRIX_BROWSER_ALLOW_LOCAL_ORIGINS = server.baseUrl
  delete process.env.MATRIX_BROWSER_RESOURCES_DIR
  delete process.env.MATRIX_CHROMIUM_DIR
  const instance = await createTestApp(root)
  const { app, services } = instance
  t.after(async () => {
    await instance.close().catch(() => undefined)
    await server.close().catch(() => undefined)
    restoreEnv(saved)
  })
  const workspaceId = 'SPC-CDP-TEST'
  insertWorkspaceRow(services.db, workspaceId)
  const agentSessionId = 'AGS-CDP-TEST'
  insertAgentSessionRow(services.db, agentSessionId, workspaceId)
  const { issueSessionControlToken } = await import('../src/studio/agent-token.js')
  const rawAgentToken = issueSessionControlToken(services.db, { sessionId: agentSessionId }).rawToken
  const agentHeaders = { authorization: `Bearer ${rawAgentToken}` }

  const browserBase = `/api/v1/studio/workspaces/${workspaceId}/browsers`
  const createKey = idempotencyKey('cdp-create')
  const createRes = await post(
    app,
    browserBase,
    {
      url: `${server.baseUrl}/`,
      projectId: 'PRJ-CDP',
      worktreePath: path.join(root, 'worktree'),
      profileMode: 'ephemeral',
      viewport: { width: 1024, height: 760 },
    },
    createKey,
  )
  assert.equal(createRes.statusCode, 201, createRes.body)
  let browser = createRes.json().data.browser
  const browserId = browser.browserId as string
  assert.match(browserId, /^BRW-/)
  assert.equal(browser.runtime, 'managed')
  assert.equal(browser.runtimeKind, 'managed')
  assert.equal(browser.runtimeVersion, '159.0.8154.112')
  assert.equal(browser.spaceId, workspaceId)
  assert.equal(browser.workspaceId, workspaceId)
  assert.equal(browser.projectId, 'PRJ-CDP')
  assert.equal(browser.worktreePath, path.join(root, 'worktree'))
  assert.equal(browser.state, 'open')
  assert.equal(browser.url, `${server.baseUrl}/`)
  assert.equal(browser.title, 'Chromium Workspace Home')
  assert.deepEqual(browser.viewport, { width: 1024, height: 760 })
  assert.ok(browser.snapshotRevision >= 1)
  assert.equal(browser.tabs.length, 1)
  assert.equal(browser.tabs[0].annotationsCount, 0)
  assert.equal(browser.tabs[0].profileId, null)
  assert.equal(browser.profileId, null)
  assert.equal(browser.lastActor, 'operator')
  const initialTabId = browser.tabs[0].tabId as string
  const runtime = services.studioBrowser.getOrCreateRuntime()
  const diag = runtime.diagnostics(browserId)
  assert.ok(diag?.pid && diag.pid > 0)
  assert.ok(diag?.debugPort && diag.debugPort > 0)
  assert.ok(diag?.profileDir && fs.existsSync(diag.profileDir))

  // Idempotent replay does not launch a second browser.
  const replayCreate = await post(
    app,
    browserBase,
    {
      url: `${server.baseUrl}/`,
      projectId: 'PRJ-CDP',
      worktreePath: path.join(root, 'worktree'),
      profileMode: 'ephemeral',
      viewport: { width: 1024, height: 760 },
    },
    createKey,
  )
  assert.equal(replayCreate.statusCode, 201)
  assert.equal(replayCreate.json().data.browser.browserId, browserId)
  assert.equal(runtime.activeCount, 1)

  const listWorkspace = await app.inject({ method: 'GET', url: browserBase })
  assert.equal(listWorkspace.statusCode, 200, listWorkspace.body)
  assert.ok(listWorkspace.json().data.items.some((item: any) => item.browserId === browserId))
  const getBrowserRes = await app.inject({ method: 'GET', url: `/api/v1/studio/browsers/${browserId}` })
  assert.equal(getBrowserRes.statusCode, 200, getBrowserRes.body)
  browser = getBrowserRes.json().data.browser

  // ----- snapshot / elementRef -------------------------------------------------
  const snapshotRes = await app.inject({ method: 'GET', url: `/api/v1/studio/browsers/${browserId}/snapshot` })
  assert.equal(snapshotRes.statusCode, 200, snapshotRes.body)
  const snapshot = snapshotRes.json().data
  assert.equal(snapshot.tabId, initialTabId)
  assert.ok(snapshot.snapshotRevision > browser.snapshotRevision)
  assert.equal(Array.isArray(snapshot.nodes), true)
  assert.equal(snapshot.truncated, false)
  assert.ok(Array.isArray(snapshot.annotations))
  const flat = flattenSnapshotNodes(snapshot.nodes)
  const nameNode = flat.find((node) => node.role === 'textbox' && node.name === 'Full name')
  assert.ok(nameNode, `expected Full name textbox in snapshot: ${flat.map((n) => `${n.role}:${n.name}`).join(', ')}`)
  assert.match(String(nameNode.ref), /^@e\d+$/)
  assert.ok(nameNode.bounds && typeof nameNode.bounds.width === 'number')
  const agreeNode = flat.find((node) => node.name === 'Agree')
  assert.ok(agreeNode, 'expected Agree checkbox node')
  const colorNode = flat.find((node) => String(node.name).includes('Color'))
  assert.ok(colorNode, 'expected Color combobox node')
  const hitNode = flat.find((node) => node.name === 'Click me')
  assert.ok(hitNode, 'expected Click me button node')
  assert.equal(nameNode.disabled, false)

  const action = async (body: Record<string, unknown>, keyPrefix = 'action') => {
    return post(app, `/api/v1/studio/browsers/${browserId}/actions`, body, idempotencyKey(keyPrefix))
  }

  // Stale snapshotRevision is rejected with 409 ELEMENT_REF_STALE.
  const staleRevision = await action({
    action: 'fill',
    elementRef: nameNode.ref,
    value: 'Ada',
    snapshotRevision: snapshot.snapshotRevision - 1,
  })
  assert.equal(staleRevision.statusCode, 409, staleRevision.body)
  assert.equal(staleRevision.json().error.code, 'ELEMENT_REF_STALE')

  // fill + get(value) using a current elementRef.
  const filled = await action({
    action: 'fill',
    elementRef: nameNode.ref,
    value: 'Ada Lovelace',
    snapshotRevision: snapshot.snapshotRevision,
  })
  assert.equal(filled.statusCode, 200, filled.body)
  browser = filled.json().data.browser
  const getValue = await action({
    action: 'get',
    what: 'value',
    elementRef: nameNode.ref,
    snapshotRevision: snapshot.snapshotRevision,
  })
  assert.equal(getValue.statusCode, 200, getValue.body)
  assert.deepEqual(getValue.json().data.result, { what: 'value', value: 'Ada Lovelace' })

  // select + check/uncheck + is
  const selected = await action({
    action: 'select',
    elementRef: colorNode.ref,
    value: 'blue',
    snapshotRevision: snapshot.snapshotRevision,
  })
  assert.equal(selected.statusCode, 200, selected.body)
  const getColor = await action({ action: 'get', what: 'value', selector: '#color' })
  assert.equal(getColor.statusCode, 200, getColor.body)
  assert.equal(getColor.json().data.result.value, 'blue')
  const checked = await action({ action: 'check', elementRef: agreeNode.ref, snapshotRevision: snapshot.snapshotRevision })
  assert.equal(checked.statusCode, 200, checked.body)
  const isChecked = await action({
    action: 'is',
    what: 'checked',
    elementRef: agreeNode.ref,
    snapshotRevision: snapshot.snapshotRevision,
  })
  assert.equal(isChecked.statusCode, 200, isChecked.body)
  assert.deepEqual(isChecked.json().data.result, { what: 'checked', value: true })
  const unchecked = await action({ action: 'uncheck', elementRef: agreeNode.ref, snapshotRevision: snapshot.snapshotRevision })
  assert.equal(unchecked.statusCode, 200, unchecked.body)
  const isUnchecked = await action({ action: 'is', what: 'checked', selector: '#agree' })
  assert.equal(isUnchecked.statusCode, 200, isUnchecked.body)
  assert.equal(isUnchecked.json().data.result.value, false)

  // hover + click using elementRef; verify via selector/get text.
  const hovered = await action({ action: 'hover', elementRef: flat.find((node) => node.name === 'Hover me')?.ref })
  assert.equal(hovered.statusCode, 200, hovered.body)
  await waitFor(async () => {
    const status = await action({ action: 'get', what: 'text', selector: '#status' })
    return status.statusCode === 200 && status.json().data.result.value === 'hovered'
  }, 5_000, 'hover status update')
  const clicked = await action({
    action: 'click',
    elementRef: hitNode.ref,
    snapshotRevision: snapshot.snapshotRevision,
  })
  assert.equal(clicked.statusCode, 200, clicked.body)
  browser = clicked.json().data.browser
  await waitFor(async () => {
    const status = await action({ action: 'get', what: 'text', selector: '#status' })
    return status.statusCode === 200 && status.json().data.result.value === 'clicked'
  }, 5_000, 'click status update')
  const getAttr = await action({ action: 'get', what: 'attr', selector: '#name', attr: 'aria-label' })
  assert.equal(getAttr.json().data.result.value, 'Full name')
  const getHtml = await action({ action: 'get', what: 'html', selector: '#hit' })
  assert.equal(getHtml.statusCode, 200)
  assert.match(String(getHtml.json().data.result.value), /Clicked/)
  const isVisible = await action({ action: 'is', what: 'visible', selector: '#hit' })
  assert.equal(isVisible.json().data.result.value, true)
  const isEnabled = await action({ action: 'is', what: 'enabled', selector: '#hit' })
  assert.equal(isEnabled.json().data.result.value, true)

  // focus + clear + type/key modifiers
  const focused = await action({ action: 'focus', selector: '#name' })
  assert.equal(focused.statusCode, 200, focused.body)
  const cleared = await action({ action: 'clear', selector: '#name' })
  assert.equal(cleared.statusCode, 200, cleared.body)
  const clearedValue = await action({ action: 'get', what: 'value', selector: '#name' })
  assert.equal(clearedValue.json().data.result.value, '')
  const typed = await action({ action: 'type', selector: '#name', text: 'grace' })
  assert.equal(typed.statusCode, 200, typed.body)
  const keyed = await action({ action: 'key', key: 'a', modifiers: ['Control'] })
  assert.equal(keyed.statusCode, 200, keyed.body)
  await waitFor(async () => {
    const records = await app.inject({ method: 'GET', url: `/api/v1/studio/browsers/${browserId}/records?kind=console` })
    const texts = records.json().data.records.map((record: any) => record.text)
    return texts.includes('key:a|ctrl=true') ? texts : false
  }, 5_000, 'modifier key console record')

  // scroll / wheel / scrollIntoView / eval
  const scrolled = await action({ action: 'scroll', x: 500, y: 400, deltaY: 650 })
  assert.equal(scrolled.statusCode, 200, scrolled.body)
  const wheeled = await action({ action: 'wheel', x: 500, y: 400, deltaY: 200 })
  assert.equal(wheeled.statusCode, 200, wheeled.body)
  const scrollY = await waitFor(async () => {
    const evaluated = await action({ action: 'eval', expression: 'window.scrollY' })
    if (evaluated.statusCode !== 200) return false
    const value = evaluated.json().data.result.value
    return typeof value === 'number' && value > 0 ? value : false
  }, 5_000, 'scroll offset')
  assert.ok(scrollY > 0)
  const scrollIntoView = await action({ action: 'scrollIntoView', selector: '#far' })
  assert.equal(scrollIntoView.statusCode, 200, scrollIntoView.body)
  const evalResult = await action({ action: 'eval', expression: '({ sum: 1 + 2, text: "ok" })' })
  assert.equal(evalResult.statusCode, 200, evalResult.body)
  assert.deepEqual(evalResult.json().data.result.value, { sum: 3, text: 'ok' })
  const evalPromise = await action({
    action: 'eval',
    expression: 'Promise.resolve("resolved-value")',
    awaitPromise: true,
  })
  assert.equal(evalPromise.statusCode, 200, evalPromise.body)
  assert.equal(evalPromise.json().data.result.value, 'resolved-value')
  const evalThrows = await action({ action: 'eval', expression: 'throw new Error("boom")' })
  assert.equal(evalThrows.statusCode, 400, evalThrows.body)
  assert.equal(evalThrows.json().error.code, 'VALIDATION_ERROR')
  const evalTooBig = await action({ action: 'eval', expression: '"x".repeat(40000)' })
  assert.equal(evalTooBig.statusCode, 413, evalTooBig.body)
  assert.equal(evalTooBig.json().error.code, 'REQUEST_TOO_LARGE')

  // mouse details + setViewport
  const moved = await action({ action: 'mouseMove', x: 200, y: 200 })
  assert.equal(moved.statusCode, 200, moved.body)
  const down = await action({ action: 'mouseDown', x: 200, y: 200 })
  assert.equal(down.statusCode, 200, down.body)
  const up = await action({ action: 'mouseUp', x: 200, y: 200 })
  assert.equal(up.statusCode, 200, up.body)
  const viewportRes = await action({ action: 'setViewport', width: 900, height: 700, deviceScaleFactor: 1 })
  assert.equal(viewportRes.statusCode, 200, viewportRes.body)
  assert.deepEqual(viewportRes.json().data.browser.viewport, { width: 900, height: 700 })

  // Snapshot action returns snapshot + increments snapshotRevision.
  const beforeActionSnapshot = viewportRes.json().data.browser.snapshotRevision
  const snapshotAction = await action({ action: 'snapshot', depth: 8, maxNodes: 200 })
  assert.equal(snapshotAction.statusCode, 200, snapshotAction.body)
  assert.ok(snapshotAction.json().data.snapshot)
  assert.ok(snapshotAction.json().data.browser.snapshotRevision > beforeActionSnapshot)
  assert.equal(snapshotAction.json().data.snapshot.snapshotRevision, snapshotAction.json().data.browser.snapshotRevision)

  // Screenshot binary, no base64 in action results; records and live frame.
  const shotRes = await app.inject({ method: 'GET', url: `/api/v1/studio/browsers/${browserId}/screenshot` })
  assert.equal(shotRes.statusCode, 200, shotRes.body)
  assert.match(String(shotRes.headers['content-type']), /^image\/png/)
  assert.deepEqual([...shotRes.rawPayload.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  assert.equal(shotRes.headers['x-browser-revision'], String(snapshotAction.json().data.browser.pageRevision))
  const screenshotAction = await action({ action: 'screenshot' })
  assert.equal(screenshotAction.statusCode, 200, screenshotAction.body)
  assert.equal(typeof screenshotAction.json().data.result.mimeType, 'string')
  assert.equal('data' in screenshotAction.json().data.result, false)
  assert.equal(JSON.stringify(screenshotAction.json().data).includes('base64'), false)

  await waitFor(async () => {
    const records = await app.inject({ method: 'GET', url: `/api/v1/studio/browsers/${browserId}/records` })
    if (records.statusCode !== 200) return false
    const data = records.json().data
    const consoleTexts = data.records.filter((r: any) => r.kind === 'console').map((r: any) => r.text)
    const net = data.records.find((r: any) => r.kind === 'network' && String(r.url).includes('/api/data'))
    return consoleTexts.includes('home-ready') && net ? data : false
  }, 5_000, 'console/network records')

  const liveFrame = await waitFor(async () => {
    const live = await app.inject({ method: 'GET', url: `/api/v1/studio/browsers/${browserId}/live` })
    if (live.statusCode !== 200) return false
    return live.headers['content-type']?.toString().startsWith('image/jpeg') && live.rawPayload.length > 100 ? live : false
  }, 6_000, 'live frame')
  assert.ok(liveFrame.headers.etag)
  const liveNotModified = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/browsers/${browserId}/live`,
    headers: { 'if-none-match': String(liveFrame.headers.etag) },
  })
  assert.equal(liveNotModified.statusCode, 304, liveNotModified.body)

  // ----- annotations + agent-control shared browser ------------------------
  const annRes = await post(
    app,
    `/api/v1/studio/browsers/${browserId}/tabs/${initialTabId}/annotations`,
    { body: 'Operator note', selectedRef: nameNode.ref },
    idempotencyKey('ann-cdp-op'),
  )
  assert.equal(annRes.statusCode, 201, annRes.body)
  assert.equal(annRes.json().data.annotation.createdBy, 'operator')
  const browserAfterAnn = await app.inject({ method: 'GET', url: `/api/v1/studio/browsers/${browserId}` })
  assert.equal(browserAfterAnn.json().data.browser.tabs[0].annotationsCount, 1)
  const snapshotWithAnn = await app.inject({ method: 'GET', url: `/api/v1/studio/browsers/${browserId}/snapshot` })
  assert.equal(snapshotWithAnn.statusCode, 200)
  assert.ok(snapshotWithAnn.json().data.annotations.some((entry: any) => entry.body === 'Operator note'))

  const agentList = await app.inject({
    method: 'GET',
    url: '/api/v1/studio/agent-control/browser',
    headers: agentHeaders,
  })
  assert.equal(agentList.statusCode, 200, agentList.body)
  assert.ok(agentList.json().data.items.some((item: any) => item.browserId === browserId))
  const agentSnapshotAction = await post(
    app,
    `/api/v1/studio/agent-control/browser/${browserId}/actions`,
    { action: 'snapshot', depth: 6, maxNodes: 120 },
    idempotencyKey('agent-snapshot'),
    agentHeaders,
  )
  assert.equal(agentSnapshotAction.statusCode, 200, agentSnapshotAction.body)
  assert.ok(agentSnapshotAction.json().data.snapshot.nodes.length > 0)
  assert.equal(agentSnapshotAction.json().data.browser.lastActor, `agent:${agentSessionId}`)
  const agentAnnotation = await post(
    app,
    `/api/v1/studio/agent-control/browser/${browserId}/tabs/${initialTabId}/annotations`,
    { body: 'Agent note' },
    idempotencyKey('ann-cdp-agent'),
    agentHeaders,
  )
  assert.equal(agentAnnotation.statusCode, 201, agentAnnotation.body)
  assert.equal(agentAnnotation.json().data.annotation.createdBy, `agent:${agentSessionId}`)
  const agentAnnotations = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/agent-control/browser/${browserId}/tabs/${initialTabId}/annotations`,
    headers: agentHeaders,
  })
  assert.equal(agentAnnotations.statusCode, 200)
  assert.equal(agentAnnotations.json().data.items.length, 2)
  const agentRecords = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/agent-control/browser/${browserId}/records?kind=console&limit=10`,
    headers: agentHeaders,
  })
  assert.equal(agentRecords.statusCode, 200, agentRecords.body)
  const agentScreenshot = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/agent-control/browser/${browserId}/screenshot`,
    headers: agentHeaders,
  })
  assert.equal(agentScreenshot.statusCode, 200)
  assert.deepEqual([...agentScreenshot.rawPayload.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47])

  // ----- tabs + stale refs after navigation + URL policy --------------------
  const newTab = await action({ action: 'newTab', url: `${server.baseUrl}/second` })
  assert.equal(newTab.statusCode, 200, newTab.body)
  browser = newTab.json().data.browser
  assert.equal(browser.tabs.length, 2)
  assert.equal(browser.url, `${server.baseUrl}/second`)
  const secondTabId = browser.activeTabId as string
  assert.notEqual(secondTabId, initialTabId)
  const switched = await action({ action: 'switchTab', tabId: initialTabId })
  assert.equal(switched.statusCode, 200, switched.body)
  assert.equal(switched.json().data.browser.activeTabId, initialTabId)
  const closedSecond = await action({ action: 'closeTab', tabId: secondTabId })
  assert.equal(closedSecond.statusCode, 200, closedSecond.body)
  assert.equal(closedSecond.json().data.browser.tabs.length, 1)

  const freshSnapshotRes = await app.inject({ method: 'GET', url: `/api/v1/studio/browsers/${browserId}/snapshot` })
  assert.equal(freshSnapshotRes.statusCode, 200, freshSnapshotRes.body)
  const freshSnapshot = freshSnapshotRes.json().data
  const freshFlat = flattenSnapshotNodes(freshSnapshot.nodes)
  const oldHitRef = freshFlat.find(
    (node) => node.role === 'button' && (node.name === 'Click me' || node.name === 'Clicked'),
  )?.ref as string
  assert.match(oldHitRef, /^@e\d+$/)
  const navigateSecond = await action({ action: 'navigate', url: `${server.baseUrl}/second` })
  assert.equal(navigateSecond.statusCode, 200, navigateSecond.body)
  assert.equal(navigateSecond.json().data.browser.url, `${server.baseUrl}/second`)
  const staleRefAfterNav = await action({ action: 'click', elementRef: oldHitRef })
  assert.equal(staleRefAfterNav.statusCode, 409, staleRefAfterNav.body)
  assert.equal(staleRefAfterNav.json().error.code, 'ELEMENT_REF_STALE')
  const staleExplicitRevision = await action({
    action: 'click',
    selector: '#hit',
    snapshotRevision: freshSnapshot.snapshotRevision,
  })
  assert.equal(staleExplicitRevision.statusCode, 409, staleExplicitRevision.body)
  const missingSelector = await action({ action: 'click', selector: '#does-not-exist' })
  assert.equal(missingSelector.statusCode, 404, missingSelector.body)

  // URL policy blocks file/meta/private and redirects to metadata.
  const blockedFile = await action({ action: 'navigate', url: 'file:///C:/Windows/win.ini' })
  assert.equal(blockedFile.statusCode, 400, blockedFile.body)
  assert.equal(blockedFile.json().error.code, 'VALIDATION_ERROR')
  const blockedMeta = await action({ action: 'navigate', url: 'http://169.254.169.254/latest/meta-data/' })
  assert.equal(blockedMeta.statusCode, 400, blockedMeta.body)
  const blockedPrivate = await action({ action: 'navigate', url: 'http://10.0.0.9/' })
  assert.equal(blockedPrivate.statusCode, 400, blockedPrivate.body)
  const blockedRedirect = await action({ action: 'navigate', url: `${server.baseUrl}/redirect-private` })
  assert.equal(blockedRedirect.statusCode, 400, blockedRedirect.body)
  assert.equal(blockedRedirect.json().error.code, 'VALIDATION_ERROR')
  const afterBlocked = await app.inject({ method: 'GET', url: `/api/v1/studio/browsers/${browserId}` })
  assert.equal(afterBlocked.statusCode, 200)
  assert.equal(afterBlocked.json().data.browser.url, 'about:blank')

  // ----- events -------------------------------------------------------------
  const eventRows = services.db
    .prepare('SELECT type, workspace_id, browser_id FROM studio_events WHERE browser_id = ?')
    .all(browserId) as Array<{ type: string; workspace_id: string | null; browser_id: string }>
  assert.ok(eventRows.some((row) => row.type === 'studio.browser.session'))
  assert.ok(eventRows.some((row) => row.type === 'studio.browser.tab'))
  assert.ok(eventRows.some((row) => row.type === 'studio.browser.annotation'))
  assert.ok(eventRows.every((row) => row.workspace_id === workspaceId && row.browser_id === browserId))

  // ----- legacy conversation route shares the same runtime + close ----------
  const createdConversation = await services.studio.createConversation({})
  const conversationId = createdConversation.conversation.id as string
  const legacyBase = `/api/v1/studio/conversations/${conversationId}/browsers`
  const legacyCreate = await post(app, legacyBase, { url: `${server.baseUrl}/` })
  assert.equal(legacyCreate.statusCode, 201, legacyCreate.body)
  const legacyBrowser = legacyCreate.json().data
  assert.equal(legacyBrowser.state, 'open')
  assert.equal(runtime.activeCount, 2)
  const legacyList = await app.inject({ method: 'GET', url: legacyBase })
  assert.equal(legacyList.statusCode, 200, legacyList.body)
  assert.ok(legacyList.json().data.items.some((item: any) => item.browserId === legacyBrowser.browserId))
  const legacyClose = await app.inject({
    method: 'DELETE',
    url: `${legacyBase}/${legacyBrowser.browserId}`,
    headers: { 'idempotency-key': idempotencyKey('legacy-close') },
  })
  assert.equal(legacyClose.statusCode, 200, legacyClose.body)
  assert.equal(legacyClose.json().data.state, 'closed')
  assert.equal(runtime.activeCount, 1)

  // Close workspace browser and verify state + cleanup.
  const closedRes = await app.inject({
    method: 'DELETE',
    url: `/api/v1/studio/browsers/${browserId}`,
    headers: { 'idempotency-key': idempotencyKey('close-ws') },
  })
  assert.equal(closedRes.statusCode, 200, closedRes.body)
  assert.equal(closedRes.json().data.closed, true)
  assert.equal(closedRes.json().data.browser.state, 'closed')
  assert.equal(closedRes.json().data.browser.closedAt !== null, true)
  assert.equal(runtime.activeCount, 0)
  const listOpenAfterClose = await app.inject({ method: 'GET', url: browserBase })
  assert.equal(listOpenAfterClose.statusCode, 200)
  assert.equal(listOpenAfterClose.json().data.items.some((item: any) => item.browserId === browserId), false)
  const listClosedAfterClose = await app.inject({ method: 'GET', url: `${browserBase}?includeClosed=1` })
  assert.equal(listClosedAfterClose.statusCode, 200)
  assert.ok(listClosedAfterClose.json().data.items.some((item: any) => item.browserId === browserId))
})

test('workspace persistent named profile real CDP lifecycle (in-use 409, keep profile, delete/clear)', async (t: TestContext) => {
  const saved = saveEnv()
  const root = makeTempDir('relay-chromium-cdp-profile-')
  const probeResolution = resolveBrowserRuntime({
    env: { ...process.env, MATRIX_BROWSER_ALLOW_SYSTEM_FALLBACK: '1' },
    dataDir: path.join(root, 'probe-data'),
    allowSystemFallback: true,
  })
  if (!probeResolution.available || !probeResolution.executablePath) {
    restoreEnv(saved)
    t.skip(
      `No local Chromium/Chrome/Edge or managed browser runtime available (${probeResolution.reason ?? 'unavailable'}); real CDP profile acceptance skipped, not faked.`,
    )
    return
  }
  const server = await startFixtureServer()
  process.env.MATRIX_BROWSER_EXECUTABLE = probeResolution.executablePath
  delete process.env.MATRIX_BROWSER_ALLOW_SYSTEM_FALLBACK
  process.env.MATRIX_BROWSER_ALLOW_LOCAL_ORIGINS = server.baseUrl
  delete process.env.MATRIX_BROWSER_RESOURCES_DIR
  delete process.env.MATRIX_CHROMIUM_DIR
  const instance = await createTestApp(root)
  const { app, services } = instance
  t.after(async () => {
    await instance.close().catch(() => undefined)
    await server.close().catch(() => undefined)
    restoreEnv(saved)
  })
  const workspaceId = 'SPC-CDP-PROFILE'
  insertWorkspaceRow(services.db, workspaceId)
  const profileRes = await post(app, '/api/v1/studio/browser-profiles', {
    name: 'Persistent Profile',
    scope: 'workspace',
    scopeId: workspaceId,
  })
  assert.equal(profileRes.statusCode, 201, profileRes.body)
  const profile = profileRes.json().data.profile
  const createRes = await post(app, `/api/v1/studio/workspaces/${workspaceId}/browsers`, {
    url: `${server.baseUrl}/`,
    profileId: profile.id,
  })
  assert.equal(createRes.statusCode, 201, createRes.body)
  const browser = createRes.json().data.browser
  const browserId = browser.browserId as string
  assert.equal(browser.profileId, profile.id)
  assert.equal(browser.profile.mode, 'persistent')
  assert.equal(browser.tabs[0].profileId, profile.id)
  assert.equal(browser.profile.persistent, true)
  assert.equal(browser.profile.keepOnClose, true)
  assert.equal(fs.existsSync(profile.profileDir), true)

  // Profile cannot be deleted/cloned while used by an open browser.
  const deleteInUse = await app.inject({
    method: 'DELETE',
    url: `/api/v1/studio/browser-profiles/${profile.id}`,
    headers: { 'idempotency-key': idempotencyKey('profile-in-use') },
  })
  assert.equal(deleteInUse.statusCode, 409, deleteInUse.body)
  assert.equal(deleteInUse.json().error.code, 'BROWSER_PROFILE_IN_USE')
  const cloneInUse = await post(app, `/api/v1/studio/browser-profiles/${profile.id}/clone`, {})
  assert.equal(cloneInUse.statusCode, 409, cloneInUse.body)
  assert.equal(cloneInUse.json().error.code, 'BROWSER_PROFILE_IN_USE')

  // Close while keeping profile data, then clear browser profile data endpoint.
  const closeKeep = await app.inject({
    method: 'DELETE',
    url: `/api/v1/studio/browsers/${browserId}?keepProfile=1`,
    headers: { 'idempotency-key': idempotencyKey('profile-close-keep') },
  })
  assert.equal(closeKeep.statusCode, 200, closeKeep.body)
  assert.equal(closeKeep.json().data.browser.profile.retained, true)
  assert.equal(fs.existsSync(profile.profileDir), true)
  const clearProfile = await app.inject({
    method: 'DELETE',
    url: `/api/v1/studio/browsers/${browserId}/profile`,
    headers: { 'idempotency-key': idempotencyKey('profile-clear') },
  })
  assert.equal(clearProfile.statusCode, 200, clearProfile.body)
  assert.deepEqual(clearProfile.json().data, { cleared: true })
  await waitFor(() => !fs.existsSync(profile.profileDir), 5_000, 'named profile dir removed')
  const deleteAfterClear = await app.inject({
    method: 'DELETE',
    url: `/api/v1/studio/browser-profiles/${profile.id}`,
    headers: { 'idempotency-key': idempotencyKey('profile-delete-ok') },
  })
  assert.equal(deleteAfterClear.statusCode, 200, deleteAfterClear.body)
  assert.deepEqual(deleteAfterClear.json().data, { deleted: true })
  assert.equal(services.studioBrowser.listProfiles({ workspaceId }).length, 0)
})

test('workspace browser P1 real CDP actions: device/offline/headers/media/storage/dialog/upload/download', async (t: TestContext) => {
  const saved = saveEnv()
  const root = makeTempDir('relay-chromium-cdp-p1-')
  const probeResolution = resolveBrowserRuntime({
    env: { ...process.env, MATRIX_BROWSER_ALLOW_SYSTEM_FALLBACK: '1' },
    dataDir: path.join(root, 'probe-data'),
    allowSystemFallback: true,
  })
  if (!probeResolution.available || !probeResolution.executablePath) {
    restoreEnv(saved)
    t.skip(
      `No local Chromium/Chrome/Edge or managed browser runtime available (${probeResolution.reason ?? 'unavailable'}); real CDP P1 browser acceptance skipped, not faked.`,
    )
    return
  }
  const server = await startFixtureServer()
  process.env.MATRIX_BROWSER_EXECUTABLE = probeResolution.executablePath
  delete process.env.MATRIX_BROWSER_ALLOW_SYSTEM_FALLBACK
  process.env.MATRIX_BROWSER_ALLOW_LOCAL_ORIGINS = server.baseUrl
  delete process.env.MATRIX_BROWSER_RESOURCES_DIR
  delete process.env.MATRIX_CHROMIUM_DIR
  const instance = await createTestApp(root)
  const { app, services } = instance
  t.after(async () => {
    await instance.close().catch(() => undefined)
    await server.close().catch(() => undefined)
    restoreEnv(saved)
  })
  const workspaceId = 'SPC-CDP-P1'
  insertWorkspaceRow(services.db, workspaceId)
  const workspaceRow = services.db
    .prepare('SELECT exchange_dir FROM studio_spaces WHERE id = ?')
    .get(workspaceId) as { exchange_dir: string }
  fs.mkdirSync(workspaceRow.exchange_dir, { recursive: true })
  const allowedUploadFile = path.join(workspaceRow.exchange_dir, 'upload-fixture.txt')
  fs.writeFileSync(allowedUploadFile, 'upload-body-123', 'utf8')
  const outsideUploadFile = path.join(root, 'outside-upload.txt')
  fs.writeFileSync(outsideUploadFile, 'outside-body', 'utf8')
  const agentSessionId = 'AGS-CDP-P1'
  insertAgentSessionRow(services.db, agentSessionId, workspaceId)
  const { issueSessionControlToken } = await import('../src/studio/agent-token.js')
  const rawAgentToken = issueSessionControlToken(services.db, { sessionId: agentSessionId }).rawToken
  const agentHeaders = { authorization: `Bearer ${rawAgentToken}` }

  const createRes = await post(
    app,
    `/api/v1/studio/workspaces/${workspaceId}/browsers`,
    { url: `${server.baseUrl}/p1`, profileMode: 'ephemeral' },
    idempotencyKey('p1-create'),
  )
  assert.equal(createRes.statusCode, 201, createRes.body)
  const browserId = createRes.json().data.browser.browserId as string

  const action = async (body: Record<string, unknown>, keyPrefix = 'p1-action') =>
    post(app, `/api/v1/studio/browsers/${browserId}/actions`, body, idempotencyKey(keyPrefix))

  const evalValue = async (expression: string, awaitPromise = false) => {
    const response = await action({ action: 'eval', expression, ...(awaitPromise ? { awaitPromise: true } : {}) })
    assert.equal(response.statusCode, 200, response.body)
    return response.json().data.result.value
  }

  // ----- setDevice ---------------------------------------------------------
  const deviceRes = await action({
    action: 'setDevice',
    name: 'Matrix Phone',
    width: 390,
    height: 844,
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    userAgent: 'MatrixTestAgent/1.0',
  })
  assert.equal(deviceRes.statusCode, 200, deviceRes.body)
  const deviceBrowser = deviceRes.json().data.browser
  assert.deepEqual(deviceBrowser.viewport, { width: 390, height: 844 })
  assert.equal(deviceBrowser.device.name, 'Matrix Phone')
  assert.equal(deviceBrowser.device.width, 390)
  assert.equal(deviceBrowser.device.height, 844)
  assert.equal(deviceBrowser.device.deviceScaleFactor, 2)
  assert.equal(deviceBrowser.device.isMobile, true)
  assert.equal(deviceBrowser.device.hasTouch, true)
  assert.equal(deviceBrowser.device.userAgent, 'MatrixTestAgent/1.0')
  const deviceEval = (await evalValue(
    '({ ua: navigator.userAgent, touch: ("ontouchstart" in window) || navigator.maxTouchPoints > 0 })',
  )) as { ua: string; touch: boolean }
  assert.match(deviceEval.ua, /MatrixTestAgent\/1\.0/)
  assert.equal(deviceEval.touch, true)
  const invalidDevice = await action({ action: 'setDevice', width: 10, height: 10 })
  assert.equal(invalidDevice.statusCode, 400, invalidDevice.body)
  const emptyDevice = await action({ action: 'setDevice' })
  assert.equal(emptyDevice.statusCode, 400, emptyDevice.body)
  // Restore a desktop viewport for the remaining layout-sensitive actions.
  const restoreDevice = await action({
    action: 'setDevice',
    width: 1024,
    height: 760,
    deviceScaleFactor: 1,
    isMobile: false,
    hasTouch: false,
    userAgent: 'MatrixTestAgent/2.0',
  })
  assert.equal(restoreDevice.statusCode, 200, restoreDevice.body)
  assert.deepEqual(restoreDevice.json().data.browser.viewport, { width: 1024, height: 760 })

  // ----- setOffline --------------------------------------------------------
  const offlineOn = await action({ action: 'setOffline', offline: true })
  assert.equal(offlineOn.statusCode, 200, offlineOn.body)
  const offlineResult = await evalValue(
    'fetch("/api/echo").then(r => r.json()).then(() => "online").catch(() => "offline")',
    true,
  )
  assert.equal(offlineResult, 'offline')
  const offlineOnLine = await evalValue('navigator.onLine')
  assert.equal(offlineOnLine, false)
  const offlineOff = await action({ action: 'setOffline', offline: false })
  assert.equal(offlineOff.statusCode, 200, offlineOff.body)
  const onlineResult = await evalValue(
    'fetch("/api/echo").then(r => r.json()).then(d => d.ok)',
    true,
  )
  assert.equal(onlineResult, true)
  const invalidOffline = await action({ action: 'setOffline' })
  assert.equal(invalidOffline.statusCode, 400, invalidOffline.body)

  // ----- setHeaders --------------------------------------------------------
  const headerSecret = 'header-secret-value-xyz'
  const setHeadersRes = await action({ action: 'setHeaders', headers: { 'X-Matrix-Test': headerSecret } })
  assert.equal(setHeadersRes.statusCode, 200, setHeadersRes.body)
  assert.equal(JSON.stringify(setHeadersRes.json()).includes(headerSecret), false)
  const echoedHeader = await evalValue(
    'fetch("/api/echo").then(r => r.json()).then(d => d.headers["x-matrix-test"])',
    true,
  )
  assert.equal(echoedHeader, headerSecret)
  const badHeaderSecret = 'bad-header-secret-value'
  const badHeader = await action({
    action: 'setHeaders',
    headers: { 'X-Bad': `line1\r\nX-Inject: ${badHeaderSecret}` },
  })
  assert.equal(badHeader.statusCode, 400, badHeader.body)
  assert.equal(badHeader.json().error.code, 'VALIDATION_ERROR')
  assert.equal(badHeader.body.includes(badHeaderSecret), false)
  const clearHeaders = await action({ action: 'setHeaders', headers: {} })
  assert.equal(clearHeaders.statusCode, 200, clearHeaders.body)
  const clearedHeader = await evalValue(
    'fetch("/api/echo").then(r => r.json()).then(d => d.headers["x-matrix-test"] === undefined)',
    true,
  )
  assert.equal(clearedHeader, true)

  // ----- setMedia ----------------------------------------------------------
  // Reset should restore the host/OS media baseline (which may itself have
  // prefers-reduced-motion=reduce on some machines), not a hard-coded value.
  const mediaBaseline = (await evalValue(
    '({ dark: matchMedia("(prefers-color-scheme: dark)").matches, reduce: matchMedia("(prefers-reduced-motion: reduce)").matches })',
  )) as { dark: boolean; reduce: boolean }
  const mediaRes = await action({ action: 'setMedia', colorScheme: 'dark', reducedMotion: 'reduce' })
  assert.equal(mediaRes.statusCode, 200, mediaRes.body)
  const mediaEval = (await evalValue(
    '({ dark: matchMedia("(prefers-color-scheme: dark)").matches, reduce: matchMedia("(prefers-reduced-motion: reduce)").matches })',
  )) as { dark: boolean; reduce: boolean }
  assert.deepEqual(mediaEval, { dark: true, reduce: true })
  const mediaReset = await action({ action: 'setMedia' })
  assert.equal(mediaReset.statusCode, 200, mediaReset.body)
  const mediaResetEval = (await evalValue(
    '({ dark: matchMedia("(prefers-color-scheme: dark)").matches, reduce: matchMedia("(prefers-reduced-motion: reduce)").matches })',
  )) as { dark: boolean; reduce: boolean }
  assert.deepEqual(mediaResetEval, mediaBaseline)

  // ----- storage (local + session) ----------------------------------------
  const storageSecret = 'local-secret-value-abc'
  const localSet = await action({ action: 'storageLocalSet', key: 'matrix-key', value: storageSecret })
  assert.equal(localSet.statusCode, 200, localSet.body)
  assert.deepEqual(localSet.json().data.result, {
    area: 'local',
    key: 'matrix-key',
    stored: true,
    bytes: Buffer.byteLength(storageSecret, 'utf8'),
  })
  assert.equal(JSON.stringify(localSet.json()).includes(storageSecret), false)
  const localGet = await action({ action: 'storageLocalGet', key: 'matrix-key' })
  assert.equal(localGet.statusCode, 200, localGet.body)
  assert.deepEqual(localGet.json().data.result, {
    area: 'local',
    key: 'matrix-key',
    found: true,
    value: storageSecret,
    truncated: false,
  })
  const localSetJson = await action({ action: 'storageLocalSet', key: 'json-key', value: { a: 1, b: [true, null] } })
  assert.equal(localSetJson.statusCode, 200, localSetJson.body)
  const localGetJson = await action({ action: 'storageLocalGet', key: 'json-key' })
  assert.equal(localGetJson.json().data.result.value, '{"a":1,"b":[true,null]}')
  const localMissing = await action({ action: 'storageLocalGet', key: 'missing-key' })
  assert.deepEqual(localMissing.json().data.result, {
    area: 'local',
    key: 'missing-key',
    found: false,
    value: null,
    truncated: false,
  })
  const localClear = await action({ action: 'storageLocalClear' })
  assert.equal(localClear.statusCode, 200, localClear.body)
  assert.deepEqual(localClear.json().data.result, { area: 'local', cleared: true })
  const localAfterClear = await action({ action: 'storageLocalGet', key: 'matrix-key' })
  assert.equal(localAfterClear.json().data.result.found, false)
  const localOversized = await action({ action: 'storageLocalSet', key: 'big-key', value: 'x'.repeat(33_000) })
  assert.equal(localOversized.statusCode, 400, localOversized.body)
  assert.equal(localOversized.json().error.code, 'VALIDATION_ERROR')
  assert.equal(localOversized.body.includes('xxxxxx'), false)

  const sessionSet = await action({ action: 'storageSessionSet', key: 'sess-key', value: 'sess-value' })
  assert.equal(sessionSet.statusCode, 200, sessionSet.body)
  const sessionGet = await action({ action: 'storageSessionGet', key: 'sess-key' })
  assert.equal(sessionGet.json().data.result.value, 'sess-value')
  const sessionClear = await action({ action: 'storageSessionClear' })
  assert.equal(sessionClear.statusCode, 200, sessionClear.body)
  assert.deepEqual(sessionClear.json().data.result, { area: 'session', cleared: true })
  const sessionAfterClear = await action({ action: 'storageSessionGet', key: 'sess-key' })
  assert.equal(sessionAfterClear.json().data.result.found, false)

  // Sensitive action values must never be persisted in events/logs.
  const leakedEvents = services.db
    .prepare(
      `SELECT COUNT(*) AS count FROM studio_events
       WHERE browser_id = ? AND (payload_json LIKE ? OR payload_json LIKE ? OR payload_json LIKE ?)`,
    )
    .get(browserId, `%${headerSecret}%`, `%${storageSecret}%`, '%local-secret-value%') as { count: number }
  assert.equal(Number(leakedEvents.count), 0)

  // ----- dialogRespond -----------------------------------------------------
  const noDialog = await action({ action: 'dialogRespond', accept: true })
  assert.equal(noDialog.statusCode, 200, noDialog.body)
  assert.equal(noDialog.json().data.result.handled, false)
  assert.equal(noDialog.json().data.result.reason, 'no-dialog')

  const clickAlert = await action({ action: 'click', selector: '#alert-btn' })
  assert.equal(clickAlert.statusCode, 200, clickAlert.body)
  const respondAlert = await action({ action: 'dialogRespond', accept: true })
  assert.equal(respondAlert.statusCode, 200, respondAlert.body)
  assert.equal(respondAlert.json().data.result.handled, true)
  assert.equal(respondAlert.json().data.result.dialogType, 'alert')
  assert.equal(respondAlert.json().data.result.accept, true)
  await waitFor(async () => {
    const records = await app.inject({ method: 'GET', url: `/api/v1/studio/browsers/${browserId}/records?kind=console` })
    return records.json().data.records.some((record: any) => record.text === 'alert-done') ? records : false
  }, 5_000, 'alert-done console record')

  const clickConfirm = await action({ action: 'click', selector: '#confirm-btn' })
  assert.equal(clickConfirm.statusCode, 200, clickConfirm.body)
  const respondConfirm = await action({ action: 'dialogRespond', accept: false })
  assert.equal(respondConfirm.statusCode, 200, respondConfirm.body)
  assert.equal(respondConfirm.json().data.result.handled, true)
  assert.equal(respondConfirm.json().data.result.dialogType, 'confirm')
  await waitFor(async () => {
    const records = await app.inject({ method: 'GET', url: `/api/v1/studio/browsers/${browserId}/records?kind=console` })
    return records.json().data.records.some((record: any) => record.text === 'confirm:false') ? records : false
  }, 5_000, 'confirm:false console record')

  const clickPrompt = await action({ action: 'click', selector: '#prompt-btn' })
  assert.equal(clickPrompt.statusCode, 200, clickPrompt.body)
  const respondPrompt = await action({ action: 'dialogRespond', accept: true, promptText: 'Matrix Prompt' })
  assert.equal(respondPrompt.statusCode, 200, respondPrompt.body)
  assert.equal(respondPrompt.json().data.result.handled, true)
  assert.equal(respondPrompt.json().data.result.dialogType, 'prompt')
  await waitFor(async () => {
    const records = await app.inject({ method: 'GET', url: `/api/v1/studio/browsers/${browserId}/records?kind=console` })
    return records.json().data.records.some((record: any) => record.text === 'prompt:Matrix Prompt') ? records : false
  }, 5_000, 'prompt:Matrix Prompt console record')
  const noDialogAfter = await action({ action: 'dialogRespond', accept: true })
  assert.equal(noDialogAfter.json().data.result.handled, false)

  // Dialog triggered from eval returns gracefully with dialogPending and can be answered next.
  const evalDialog = await action({ action: 'eval', expression: 'document.getElementById("alert-btn").click()' })
  assert.equal(evalDialog.statusCode, 200, evalDialog.body)
  assert.equal(evalDialog.json().data.result.dialogPending, true)
  const respondEvalDialog = await action({ action: 'dialogRespond', accept: true })
  assert.equal(respondEvalDialog.statusCode, 200, respondEvalDialog.body)
  assert.equal(respondEvalDialog.json().data.result.handled, true)
  assert.equal(respondEvalDialog.json().data.result.dialogType, 'alert')

  // ----- upload ------------------------------------------------------------
  const uploadOk = await action({ action: 'upload', selector: '#file', paths: [allowedUploadFile] })
  assert.equal(uploadOk.statusCode, 200, uploadOk.body)
  assert.deepEqual(uploadOk.json().data.result, {
    uploaded: 1,
    names: ['upload-fixture.txt'],
    bytes: Buffer.byteLength('upload-body-123', 'utf8'),
  })
  await waitFor(async () => {
    const records = await app.inject({ method: 'GET', url: `/api/v1/studio/browsers/${browserId}/records?kind=console` })
    return records.json().data.records.some((record: any) => record.text === 'files:upload-fixture.txt') ? records : false
  }, 5_000, 'upload change console record')
  const uploadOutside = await action({ action: 'upload', selector: '#file', paths: [outsideUploadFile] })
  assert.equal(uploadOutside.statusCode, 403, uploadOutside.body)
  assert.equal(uploadOutside.json().error.code, 'PATH_NOT_ALLOWED')
  assert.equal(JSON.stringify(uploadOutside.json()).includes('outside-body'), false)
  const uploadRelative = await action({ action: 'upload', selector: '#file', paths: ['relative/file.txt'] })
  assert.equal(uploadRelative.statusCode, 403, uploadRelative.body)
  assert.equal(uploadRelative.json().error.code, 'PATH_NOT_ALLOWED')

  // ----- download ----------------------------------------------------------
  const downloadInfo = await action({ action: 'download' })
  assert.equal(downloadInfo.statusCode, 200, downloadInfo.body)
  assert.equal(downloadInfo.json().data.result.enabled, true)
  assert.equal(downloadInfo.json().data.result.policy, 'controlled-directory')
  const clickDownload = await action({ action: 'click', selector: '#download-link' })
  assert.equal(clickDownload.statusCode, 200, clickDownload.body)
  const downloads = await waitFor(async () => {
    const response = await app.inject({ method: 'GET', url: `/api/v1/studio/browsers/${browserId}/downloads` })
    if (response.statusCode !== 200) return false
    const items = response.json().data.items as Array<Record<string, any>>
    const target = items.find((entry) => entry.suggestedFilename === 'p1-download.txt')
    return target && target.state === 'completed' && Number(target.bytes) > 0 ? items : false
  }, 10_000, 'download completion')
  const downloadRecord = downloads.find((entry: any) => entry.suggestedFilename === 'p1-download.txt')
  assert.equal(downloadRecord.state, 'completed')
  assert.equal(downloadRecord.browserId, browserId)
  assert.equal(downloadRecord.url, `${server.baseUrl}/download`)
  assert.ok(Number(downloadRecord.bytes) >= 'download-payload-0123456789'.length)
  const downloadDir = path.join(root, 'data', 'browser-downloads', browserId)
  const filesInDownloadDir = fs.existsSync(downloadDir) ? fs.readdirSync(downloadDir) : []
  assert.ok(filesInDownloadDir.includes('p1-download.txt'), `expected downloaded file in ${downloadDir}, got ${filesInDownloadDir.join(',')}`)
  if (downloadRecord.targetPath) {
    assert.equal(fs.existsSync(downloadRecord.targetPath), true)
    assert.ok(path.resolve(downloadRecord.targetPath).startsWith(path.resolve(downloadDir)))
  }
  const agentDownloads = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/agent-control/browser/${browserId}/downloads`,
    headers: agentHeaders,
  })
  assert.equal(agentDownloads.statusCode, 200, agentDownloads.body)
  assert.ok(agentDownloads.json().data.items.some((entry: any) => entry.suggestedFilename === 'p1-download.txt'))
  const navigateDownload = await action({ action: 'navigate', url: `${server.baseUrl}/download?second=1` })
  assert.equal(navigateDownload.statusCode, 200, navigateDownload.body)
  await waitFor(async () => {
    const response = await app.inject({ method: 'GET', url: `/api/v1/studio/browsers/${browserId}/downloads` })
    if (response.statusCode !== 200) return false
    const items = response.json().data.items as Array<Record<string, any>>
    return items.length >= 2 && items.some((entry) => entry.url.includes('/download')) ? items : false
  }, 10_000, 'navigation-triggered download record')
  const downloadEvents = services.db
    .prepare("SELECT payload_json FROM studio_events WHERE type = 'studio.browser.download' AND browser_id = ?")
    .all(browserId) as Array<{ payload_json: string }>
  assert.ok(downloadEvents.length >= 2)
  assert.ok(downloadEvents.some((event) => event.payload_json.includes('"completed"')))
  assert.ok(downloadEvents.every((event) => !event.payload_json.includes(headerSecret)))
})
