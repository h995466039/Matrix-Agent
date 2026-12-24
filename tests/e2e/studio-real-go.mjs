// Opt-in real-provider Studio E2E for OpenCode Go.
//
// It drives the real new Studio React UI against the real backend and the
// machine's existing local OpenCode Go login. It NEVER reads local credential
// files, NEVER injects a fake API/upstream, NEVER sets provider URL/key env
// replacements and NEVER intercepts browser requests. The test data root
// (SQLite, worktrees, logs, temp files) is freshly created and isolated; in
// --app mode a freshly extracted portable directory is required and WebView2 is
// driven through CDP. The real user login context (HOME/APPDATA/etc.) is kept
// intact so the app itself can use the local OpenCode Go login.
//
// Run after `npm run build` (temporary browser + isolated backend mode):
//   $env:RELAY_REAL_GO = '1'
//   node tests/e2e/studio-real-go.mjs
//
// Or against a freshly extracted portable Windows build (real Matrix Agent.exe,
// real WebView2 via CDP, isolated data under that fresh portable directory):
//   $env:RELAY_REAL_GO = '1'
//   node tests/e2e/studio-real-go.mjs --app <fresh-portable-dir> [--debug-port 9333]
//
// Optional: RELAY_REAL_GO_TIMEOUT_MS (default 180000) per-generation timeout.
// This script itself never sends model requests directly: every turn goes
// through the Studio UI and the app backend. It consumes real provider quota.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomInt } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import {
  createConnection as createNetConnection,
  createServer as createNetServer,
} from 'node:net'
import { dirname, join, resolve } from 'node:path'
import {
  apiFactory,
  ensureBackend,
  launchBrowser,
  makeRoot,
  repoRoot,
  stopRelay,
  waitFor,
} from '../ui/lib/harness.mjs'

if (process.env.RELAY_REAL_GO !== '1') {
  console.log(
    'SKIP studio-real-go: set RELAY_REAL_GO=1 to run a real OpenCode Go Studio conversation (consumes real quota)',
  )
  process.exit(0)
}

const MODEL_ID = 'mdl-opencode-go-deepseek-v41-flash'
const MODEL_NAME = 'DeepSeek V4.1 Flash'
const PORTABLE_API_PORT = 4080
const DEFAULT_DEBUG_PORT = 9333
const GENERATION_TIMEOUT_MS = (() => {
  const raw = process.env.RELAY_REAL_GO_TIMEOUT_MS
  if (!raw) return 180_000
  const value = Number(raw)
  return Number.isFinite(value) && value >= 10_000 ? Math.floor(value) : 180_000
})()
const USAGE =
  'Usage: RELAY_REAL_GO=1 node tests/e2e/studio-real-go.mjs [--app <fresh-portable-dir> [--debug-port 9333]]'
const FIXTURE_TEMPLATES = [
  '的回复：',
  '发布简报：',
  'Matrix 的分工建议：',
]

function cliOption(name) {
  const prefix = `${name}=`
  const inline = process.argv.find((arg) => arg.startsWith(prefix))
  if (inline) return inline.slice(prefix.length)
  const index = process.argv.indexOf(name)
  if (index < 0) return undefined
  const value = process.argv[index + 1]
  if (value === undefined || value.startsWith('--')) return ''
  return value
}

const appInput = cliOption('--app')
const appMode = appInput !== undefined
if (appMode && !appInput.trim()) {
  console.error(USAGE)
  process.exit(2)
}
const debugPortRaw = cliOption('--debug-port')
const debugPort = debugPortRaw === undefined ? DEFAULT_DEBUG_PORT : Number(debugPortRaw)
if (
  !Number.isInteger(debugPort) ||
  debugPort < 1 ||
  debugPort > 65535 ||
  debugPort === PORTABLE_API_PORT
) {
  console.error(`Invalid --debug-port: ${debugPortRaw}`)
  console.error(USAGE)
  process.exit(2)
}

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
}

function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createNetServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolvePort(port))
    })
  })
}

function asRecord(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

function normalizedProviderText(value) {
  return String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '')
}

function textMentionsProvider(text, provider) {
  const haystack = normalizedProviderText(text)
  const needle = normalizedProviderText(provider)
  return Boolean(haystack && needle && haystack.includes(needle))
}

function isLoopbackBaseUrl(value) {
  try {
    const url = new URL(value)
    return (
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      /^(127\.0\.0\.1|localhost|\[::1\])$/i.test(url.hostname)
    )
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// Portable app helpers (same fresh-extraction/WebView2 isolation contract as
// tests/e2e/studio-provider-integration.mjs, but with no fake upstream vars).
// ---------------------------------------------------------------------------

function canBindPort(port) {
  return new Promise((resolvePort) => {
    const server = createNetServer()
    server.once('error', () => resolvePort(false))
    server.listen(port, '127.0.0.1', () => server.close(() => resolvePort(true)))
  })
}

function isPortOpen(port) {
  return new Promise((resolvePort) => {
    const socket = createNetConnection({ host: '127.0.0.1', port })
    let settled = false
    const finish = (open) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolvePort(open)
    }
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
    socket.setTimeout(600, () => finish(false))
  })
}

function normalizeForCompare(value) {
  return String(value ?? '').replaceAll('\\', '/').toLowerCase()
}

function runPowerShell(script) {
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  const result = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
    { encoding: 'utf8', windowsHide: true },
  )
  if (result.status !== 0) {
    throw new Error(
      `PowerShell probe failed (${result.status}): ${result.stderr.trim() || result.stdout.trim()}`,
    )
  }
  return result.stdout.trim()
}

function listNodeProcesses() {
  const raw = runPowerShell(`
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$items = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Select-Object ProcessId,ParentProcessId,ExecutablePath,CommandLine)
ConvertTo-Json -InputObject $items -Depth 3 -Compress
`)
  const parsed = raw ? JSON.parse(raw) : []
  return Array.isArray(parsed) ? parsed : [parsed]
}

function getProcessById(pid) {
  const raw = runPowerShell(`
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$items = @(Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}" | Select-Object ProcessId,ParentProcessId,ExecutablePath,CommandLine)
ConvertTo-Json -InputObject $items -Depth 3 -Compress
`)
  if (!raw) return null
  const parsed = JSON.parse(raw)
  return Array.isArray(parsed) ? (parsed[0] ?? null) : parsed
}

// Only ever kills an exact process/tree we spawned or observed as our own
// portable app's bundled backend. Never enumerate-and-kill by image name.
function killOwnProcessTree(pid) {
  if (!Number.isInteger(Number(pid)) || Number(pid) <= 0) return
  spawnSync('taskkill', ['/PID', String(Number(pid)), '/T', '/F'], {
    stdio: 'ignore',
    windowsHide: true,
  })
}

async function preflightPortableApp(input) {
  assert.equal(process.platform, 'win32', '--app portable mode requires Windows WebView2')
  const resolvedInput = resolve(input)
  assert.equal(existsSync(resolvedInput), true, `portable app path does not exist: ${resolvedInput}`)
  const appDir = statSync(resolvedInput).isDirectory() ? resolvedInput : dirname(resolvedInput)
  const exePath = join(appDir, 'Matrix Agent.exe')
  for (const required of [
    exePath,
    join(appDir, 'portable.json'),
    join(appDir, 'relay', 'backend', 'dist', 'server.js'),
    join(appDir, 'relay', 'backend', 'scripts', 'start-local.mjs'),
    join(appDir, 'relay', 'backend', 'node_modules', 'fastify', 'package.json'),
    join(appDir, 'relay', 'frontend', 'dist', 'index.html'),
    join(appDir, 'relay', 'node', 'node.exe'),
  ]) {
    assert.equal(existsSync(required), true, `portable payload is missing ${required}`)
  }
  const marker = JSON.parse(readFileSync(join(appDir, 'portable.json'), 'utf8'))
  assert.equal(marker.portable, true, 'portable.json must declare portable:true')
  for (const runtimeDir of ['data', 'logs', 'webview']) {
    assert.equal(
      existsSync(join(appDir, runtimeDir)),
      false,
      `refusing to reuse portable dir containing existing ${runtimeDir}/; extract a fresh portable copy`,
    )
  }
  assert.equal(
    await canBindPort(PORTABLE_API_PORT),
    true,
    `port ${PORTABLE_API_PORT} is already in use; refusing to reuse or fight another backend`,
  )
  assert.equal(
    await isPortOpen(PORTABLE_API_PORT),
    false,
    `port ${PORTABLE_API_PORT} already has a listener; refusing to reuse another backend`,
  )
  assert.equal(
    await canBindPort(debugPort),
    true,
    `debug port ${debugPort} is already in use; pass a free --debug-port`,
  )
  return { appDir, exePath, debugPort, marker }
}

function preparePortableRuntime(info) {
  const dataDir = join(info.appDir, 'data')
  const logs = join(info.appDir, 'logs', 'desktop-backend.log')
  const appDataDir = process.env.APPDATA ? join(process.env.APPDATA, 'com.matrixrelay.agent') : null
  const localWebviewDir = process.env.LOCALAPPDATA
    ? join(process.env.LOCALAPPDATA, 'com.matrixrelay.agent')
    : null
  const homeWorktreesDir =
    process.env.USERPROFILE || process.env.HOME
      ? join(process.env.USERPROFILE || process.env.HOME, '.relay-worktrees')
      : null
  return {
    info,
    dataDir,
    logs,
    child: null,
    spawnError: null,
    appExit: null,
    backendPid: null,
    stdout: '',
    stderr: '',
    expectedScript: normalizeForCompare(
      join(info.appDir, 'relay', 'backend', 'scripts', 'start-local.mjs'),
    ),
    expectedNode: normalizeForCompare(join(info.appDir, 'relay', 'node', 'node.exe')),
    appDataDir,
    localWebviewDir,
    homeWorktreesDir,
    appDataBefore: appDataDir ? existsSync(appDataDir) : null,
    localWebviewBefore: localWebviewDir ? existsSync(localWebviewDir) : null,
    homeWorktreesBefore: homeWorktreesDir ? existsSync(homeWorktreesDir) : null,
  }
}

function assertNoNewUserDirs(runtime) {
  if (runtime.appDataBefore === false) {
    assert.equal(
      existsSync(runtime.appDataDir),
      false,
      'portable app unexpectedly created AppData state in the user directory',
    )
  }
  if (runtime.localWebviewBefore === false) {
    assert.equal(
      existsSync(runtime.localWebviewDir),
      false,
      'portable app unexpectedly created LocalAppData WebView state in the user directory',
    )
  }
  if (runtime.homeWorktreesBefore === false) {
    assert.equal(
      existsSync(runtime.homeWorktreesDir),
      false,
      'portable app unexpectedly created ~/.relay-worktrees in the user directory',
    )
  }
}

const RELAY_OVERRIDE_ENV_NAMES = [
  'RELAY_DESKTOP_DATA_DIR',
  'RELAY_DESKTOP_LOG_DIR',
  'RELAY_DESKTOP_WEBVIEW_DIR',
  'RELAY_DATA_DIR',
  'RELAY_LOGS_DIR',
  'RELAY_DB_PATH',
  'RELAY_ARTIFACTS_DIR',
  'RELAY_TMP_DIR',
  'RELAY_WORKTREES_ROOT',
  'RELAY_ALLOWED_WORKTREE_ROOTS',
  'RELAY_WEB_DIR',
  'RELAY_HOST',
  'RELAY_PORT',
  'RELAY_AUTH_TOKEN',
  'RELAY_PROBE_ON_START',
  'RELAY_PROBE_INTERVAL_SEC',
  'RELAY_COORDINATOR',
  'WEBVIEW2_USER_DATA_FOLDER',
  // Leftovers from the loopback provider integration test, never real login state.
  'MATRIX_STUDIO_KEY_TEST',
  'MATRIX_STUDIO_URL_TEST',
]

async function startPortableApp({ runtime }) {
  const { info } = runtime
  const baseUrl = `http://127.0.0.1:${PORTABLE_API_PORT}`
  const childEnv = { ...process.env }
  for (const name of RELAY_OVERRIDE_ENV_NAMES) delete childEnv[name]
  const existingWebViewArgs = childEnv.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS?.trim()
  childEnv.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = [
    existingWebViewArgs,
    `--remote-debugging-port=${info.debugPort}`,
  ]
    .filter(Boolean)
    .join(' ')
  const worktreesRoot = join(info.appDir, 'data', 'worktrees')
  Object.assign(childEnv, {
    RELAY_DESKTOP_DATA_DIR: runtime.dataDir,
    RELAY_DESKTOP_LOG_DIR: join(info.appDir, 'logs'),
    RELAY_DESKTOP_WEBVIEW_DIR: join(info.appDir, 'webview'),
    RELAY_WORKTREES_ROOT: worktreesRoot,
    RELAY_ALLOWED_WORKTREE_ROOTS: worktreesRoot,
  })
  const child = spawn(info.exePath, [], {
    cwd: info.appDir,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: false,
  })
  runtime.child = child
  child.stdout.on('data', (chunk) => {
    runtime.stdout = `${runtime.stdout}${chunk}`.slice(-4_000)
  })
  child.stderr.on('data', (chunk) => {
    runtime.stderr = `${runtime.stderr}${chunk}`.slice(-4_000)
  })
  child.once('error', (error) => {
    runtime.spawnError = error
  })
  child.once('exit', (code, signal) => {
    runtime.appExit = { code, signal }
  })

  const readableHealth = async () => {
    try {
      const response = await fetch(`${baseUrl}/api/v1/health`, {
        signal: AbortSignal.timeout(1_200),
      })
      if (!response.ok) return null
      const payload = await response.json()
      return payload?.ok === true && payload?.data?.dbOk === true ? payload : null
    } catch {
      return null
    }
  }
  const health = await waitFor(
    async () => {
      if (runtime.spawnError) throw runtime.spawnError
      if (runtime.appExit) {
        throw new Error(
          `portable app exited early (${JSON.stringify(runtime.appExit)}): ${runtime.stderr}${
            runtime.stdout ? ` stdout: ${runtime.stdout}` : ''
          }`,
        )
      }
      return readableHealth()
    },
    'portable backend health',
    30_000,
  )
  assert.equal(existsSync(join(runtime.dataDir, 'relay.db')), true, 'portable database was not created')
  assert.equal(existsSync(runtime.logs), true, 'portable backend log was not created')
  await waitFor(
    () => {
      if (!existsSync(runtime.logs)) return false
      const content = readFileSync(runtime.logs, 'utf8')
      return content.includes('listening') ? content : false
    },
    'portable backend listening log',
    10_000,
  )
  await waitFor(
    () => {
      const webviewDir = join(info.appDir, 'webview')
      return existsSync(webviewDir) && readdirSync(webviewDir).length > 0
    },
    'portable WebView2 data directory',
    15_000,
  )
  const backendNode = await waitFor(
    () => {
      const matches = listNodeProcesses().filter((entry) =>
        normalizeForCompare(entry.CommandLine).includes(runtime.expectedScript),
      )
      if (matches.length !== 1) return null
      const entry = matches[0]
      return Number(entry.ParentProcessId) === child.pid ? entry : null
    },
    'bundled portable backend process',
    15_000,
  )
  assert.equal(
    normalizeForCompare(backendNode.ExecutablePath),
    runtime.expectedNode,
    'backend is not running from the portable relay/node/node.exe',
  )
  runtime.backendPid = Number(backendNode.ProcessId)

  await waitFor(
    async () => {
      try {
        const response = await fetch(`http://127.0.0.1:${info.debugPort}/json/version`, {
          signal: AbortSignal.timeout(1_200),
        })
        return response.ok
      } catch {
        return false
      }
    },
    'WebView2 remote debugging endpoint',
    15_000,
  )
  const require = createRequire(join(repoRoot, 'frontend', 'package.json'))
  const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright')
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${info.debugPort}`)
  const page = await waitFor(
    () => {
      for (const context of browser.contexts()) {
        for (const candidate of context.pages()) {
          if (candidate.url().startsWith(baseUrl)) return candidate
        }
      }
      return null
    },
    'Matrix Agent page in WebView2',
    15_000,
  )
  await page.waitForSelector('#bar', { state: 'visible', timeout: 20_000 })
  await page.waitForFunction(
    () =>
      document.body.innerText.trim().length > 30 &&
      window.relayDesktop?.isDesktop === true,
    null,
    { timeout: 20_000 },
  )
  const bridge = await page.evaluate(() => ({
    isDesktop: window.relayDesktop?.isDesktop,
    platform: window.relayDesktop?.platform,
    hasClose: typeof window.relayDesktop?.close === 'function',
    url: location.href,
  }))
  assert.equal(bridge.isDesktop, true, 'CDP page is not the real Matrix Agent desktop shell')
  assert.equal(bridge.platform, 'windows')
  assert.equal(bridge.hasClose, true)
  assert.ok(bridge.url.startsWith(`${baseUrl}/`), `unexpected WebView2 URL: ${bridge.url}`)

  const server = {
    child,
    baseUrl,
    apiUrl: `${baseUrl}/api/v1`,
    dataDir: runtime.dataDir,
    worktrees: worktreesRoot,
    logs: runtime.logs,
    token: '',
    appMode: true,
  }
  return { server, browser, page, health: health.data }
}

async function closePortableApp({ page, runtime }) {
  const closeButton = page.locator('#bar .traffic button[data-name="close"]')
  await closeButton.waitFor({ state: 'visible', timeout: 5_000 })
  await closeButton.click({ noWaitAfter: true }).catch((error) => {
    if (!runtime.appExit) throw error
  })
  await waitFor(() => runtime.appExit, 'portable Matrix Agent.exe exit after close button', 15_000)
  assert.equal(
    runtime.appExit.code,
    0,
    `portable Matrix Agent.exe exited with ${JSON.stringify(runtime.appExit)}`,
  )
  await waitFor(
    () => canBindPort(PORTABLE_API_PORT),
    `port ${PORTABLE_API_PORT} release`,
    10_000,
  )
  if (runtime.backendPid) {
    await waitFor(
      () => !getProcessById(runtime.backendPid),
      'bundled portable backend process exit',
      10_000,
    )
  }
  const remaining = listNodeProcesses().filter((entry) =>
    normalizeForCompare(entry.CommandLine).includes(runtime.expectedScript),
  )
  assert.equal(remaining.length, 0, 'bundled portable backend process remained after app close')
  assertNoNewUserDirs(runtime)
}

async function cleanupOwnPortableProcesses(runtime) {
  if (!runtime) return
  const child = runtime.child
  if (
    !runtime.appExit &&
    child &&
    child.exitCode === null &&
    child.signalCode === null &&
    !child.killed
  ) {
    killOwnProcessTree(child.pid)
    await sleep(300)
  }
  if (runtime.backendPid) {
    try {
      const entry = getProcessById(runtime.backendPid)
      if (
        entry &&
        normalizeForCompare(entry.CommandLine).includes(runtime.expectedScript) &&
        normalizeForCompare(entry.ExecutablePath) === runtime.expectedNode
      ) {
        killOwnProcessTree(runtime.backendPid)
      }
    } catch {
      // process already gone
    }
  } else if (child?.pid) {
    try {
      for (const entry of listNodeProcesses()) {
        if (
          Number(entry.ParentProcessId) === child.pid &&
          normalizeForCompare(entry.CommandLine).includes(runtime.expectedScript)
        ) {
          killOwnProcessTree(entry.ProcessId)
        }
      }
    } catch {
      // best-effort cleanup only for processes parented by our own app child
    }
  }
}

// ---------------------------------------------------------------------------
// Browser mode: real built backend + real built Studio React UI + temp SQLite.
// HOME/APPDATA stay inherited so the app can use the local OpenCode Go login;
// only Relay storage/ports/logs/temp are isolated.
// ---------------------------------------------------------------------------

async function startBrowserRelay({ root }) {
  const entry = ensureBackend()
  const dataDir = join(root, 'data')
  const worktrees = join(dataDir, 'worktrees')
  const tempDir = join(root, 'tmp')
  mkdirSync(worktrees, { recursive: true })
  mkdirSync(tempDir, { recursive: true })
  const port = await freePort()
  const logs = join(root, 'relay.log')
  writeFileSync(logs, '')
  const childEnv = { ...process.env }
  for (const name of RELAY_OVERRIDE_ENV_NAMES) delete childEnv[name]
  Object.assign(childEnv, {
    RELAY_HOST: '127.0.0.1',
    RELAY_PORT: String(port),
    RELAY_DATA_DIR: dataDir,
    RELAY_WORKTREES_ROOT: worktrees,
    RELAY_ALLOWED_WORKTREE_ROOTS: worktrees,
    RELAY_WEB_DIR: join(repoRoot, 'frontend', 'dist'),
    RELAY_PROBE_ON_START: 'false',
    RELAY_PROBE_INTERVAL_SEC: '0',
    RELAY_COORDINATOR: 'off',
    RELAY_AUTH_TOKEN: '',
    TMPDIR: tempDir,
    TMP: tempDir,
    TEMP: tempDir,
  })
  const child = spawn(process.execPath, [entry], {
    cwd: repoRoot,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const collect = (chunk) => appendFileSync(logs, chunk)
  child.stdout.on('data', collect)
  child.stderr.on('data', collect)
  let spawnError
  child.once('error', (error) => {
    spawnError = error
  })
  const baseUrl = `http://127.0.0.1:${port}`
  const server = {
    child,
    baseUrl,
    apiUrl: `${baseUrl}/api/v1`,
    dataDir,
    worktrees,
    logs,
    token: '',
    appMode: false,
  }
  const api = apiFactory(server)
  try {
    await waitFor(
      async () => {
        if (spawnError) throw spawnError
        if (child.exitCode !== null || child.signalCode) {
          throw new Error(`Backend exited during startup: ${logs}`)
        }
        const reply = await api('GET', '/config').catch(() => null)
        if (!reply) return false
        if (reply.data?.config?.worktreeRoot !== worktrees) {
          throw new Error(`Unexpected backend at ${baseUrl}: ${logs}`)
        }
        return true
      },
      `isolated backend (${logs})`,
      20_000,
    )
    assert.equal(isLoopbackBaseUrl(server.baseUrl), true, 'browser backend must be loopback')
    return server
  } catch (error) {
    await stopRelay(child)
    throw error
  }
}

// ---------------------------------------------------------------------------
// Studio assertions helpers
// ---------------------------------------------------------------------------

async function readProjection(api, conversationId) {
  const reply = await api('GET', `/conversations/${conversationId}`)
  assert.equal(reply.status, 200, `conversation projection HTTP ${reply.status}`)
  assert.ok(reply.ok, `conversation projection failed: ${JSON.stringify(reply.body)?.slice(0, 300)}`)
  return reply.data
}

function replyItemFor(projection, generation) {
  if (!generation) return null
  return (
    projection.items.find((item) => item.id === generation.itemId) ??
    projection.items.find(
      (item) => item.sourceType === 'studio_reply' && item.sourceId === generation.id,
    ) ??
    projection.items.find((item) => item.payload?.generationId === generation.id) ??
    null
  )
}

function userItemForBody(projection, body) {
  return (
    projection.items.find(
      (item) =>
        (item.sourceType === 'studio_user' || item.sourceType === 'user_input') &&
        item.body === body,
    ) ?? null
  )
}

async function sendMessage(page, text) {
  const textarea = page.locator('#message')
  await textarea.waitFor({ state: 'visible' })
  await textarea.fill(text)
  await page.waitForFunction(
    () => {
      const button = document.querySelector('.compose .send')
      return Boolean(button && !(button instanceof HTMLButtonElement && button.disabled))
    },
    null,
    { timeout: 10_000 },
  )
  await textarea.press('Enter')
}

function lastInteger(text) {
  const matches = [...String(text ?? '').matchAll(/-?\d[\d,]*/g)]
  if (matches.length === 0) return null
  const raw = matches.at(-1)[0].replaceAll(',', '')
  const value = Number(raw)
  return Number.isSafeInteger(value) ? value : null
}

function assertNoTemplate(body, where) {
  for (const template of FIXTURE_TEMPLATES) {
    assert.ok(!String(body).includes(template), `${where} must not contain fixture template ${template}`)
  }
  assert.ok(
    !String(body).includes(`${MODEL_NAME} 的回复：`),
    `${where} must not be the fixture echo template`,
  )
  assert.ok(
    !/^(Matrix 的分工建议|发布简报|演示模式|本地演示)/.test(String(body).trim()),
    `${where} must not look like a fixture/demo reply`,
  )
}

function providerUsageOf(usage) {
  const record = asRecord(usage)
  // Only the normalized Studio usage shape with source=provider counts. Do not
  // accept estimates, unknown sources, or raw provider payloads dropped into
  // generic metadata fields.
  if (record.source !== 'provider') return null
  const isPositive = (value) =>
    typeof value === 'number' && Number.isFinite(value) && value > 0
  if (!isPositive(record.inputTokens) || !isPositive(record.outputTokens)) return null
  return {
    source: 'provider',
    inputTokens: record.inputTokens,
    outputTokens: record.outputTokens,
  }
}

function associatedGenerationPayload(projection, generation, item) {
  assert.ok(
    generation && typeof generation.id === 'string' && generation.id.trim(),
    'current generation id is required for evidence verification',
  )
  assert.ok(item && typeof item === 'object', 'current reply item is required for evidence verification')
  const payload = asRecord(item.payload)
  let links = 0
  if (generation.itemId && item.id === generation.itemId) links += 1
  if (item.sourceType === 'studio_reply' && item.sourceId === generation.id) links += 1
  if (payload.generationId === generation.id) links += 1
  if (payload.generationId !== undefined) {
    assert.equal(
      payload.generationId,
      generation.id,
      'reply payload generationId must match the current generation',
    )
  }
  if (item.sourceType === 'studio_reply' && item.sourceId !== undefined) {
    assert.equal(item.sourceId, generation.id, 'reply sourceId must match the current generation')
  }
  assert.ok(
    links > 0,
    'reply item must be linked to the current generation by itemId, sourceId or payload.generationId',
  )
  const latest = projection?.studio?.latestGeneration
  if (latest?.id) {
    assert.equal(
      latest.id,
      generation.id,
      'evidence must belong to the current latest generation, not another turn',
    )
  }
  return payload
}

function metadataEvidenceFor(projection, generation, item) {
  const payload = associatedGenerationPayload(projection, generation, item)
  const generationRecord = asRecord(generation)
  const usageCandidates = [
    ['reply.payload.usage', payload.usage],
    ['generation.usage', generationRecord.usage],
  ]
  for (const [where, usage] of usageCandidates) {
    const providerUsage = providerUsageOf(usage)
    if (providerUsage) {
      return { kind: 'provider-usage', where, ...providerUsage }
    }
  }
  // The OpenCode Go adapter's requestId is the CLI sessionID, not a cloud
  // request ID. Only per-turn source=provider positive token usage is accepted.
  throw new Error(
    'No qualifying evidence for the current generation: expected source=provider positive ' +
      'input/output token usage tied to this generation (session IDs, provider request IDs, ' +
      'generic metadata and static model fields are not accepted as cloud-call evidence)',
  )
}

function publicEvidence(evidence) {
  if (!evidence || evidence.kind !== 'provider-usage') return null
  return {
    kind: 'provider-usage',
    where: evidence.where,
    source: 'provider',
    inputTokens: evidence.inputTokens,
    outputTokens: evidence.outputTokens,
  }
}

function assertActualModel(item, expectedSourceTypes, modelId, where) {
  assert.ok(item, `${where}: timeline item should exist`)
  assert.ok(
    expectedSourceTypes.includes(item.sourceType),
    `${where}: unexpected sourceType ${item.sourceType}`,
  )
  assert.equal(item.payload?.modelId, modelId, `${where}: payload.modelId must be ${modelId}`)
}

// ---------------------------------------------------------------------------
// UI interactions
// ---------------------------------------------------------------------------

async function discoverModel(api) {
  const [targetsReply, modelsReply] = await Promise.all([
    api('GET', '/studio/targets?limit=100'),
    api('GET', '/studio/models'),
  ])
  assert.ok(
    targetsReply.ok,
    `GET /studio/targets failed: ${JSON.stringify(targetsReply.body)?.slice(0, 400)}`,
  )
  assert.ok(
    modelsReply.ok,
    `GET /studio/models failed: ${JSON.stringify(modelsReply.body)?.slice(0, 400)}`,
  )
  const targets = Array.isArray(targetsReply.data?.items) ? targetsReply.data.items : []
  const models = Array.isArray(modelsReply.data?.items) ? modelsReply.data.items : []
  const target = targets.find((entry) => entry.kind === 'model' && entry.id === MODEL_ID)
  const catalogModel = models.find((entry) => entry.id === MODEL_ID)
  if (!target) {
    const sameName = targets
      .filter((entry) => entry.kind === 'model' && entry.name === MODEL_NAME)
      .map((entry) => entry.id)
    const availableModelIds = targets
      .filter((entry) => entry.kind === 'model')
      .map((entry) => entry.id)
    throw new Error(
      `Expected model target ${MODEL_ID} (${MODEL_NAME}) is not in the fresh Studio catalog. ` +
        `Make sure the local OpenCode Go login is available to the app/CLI; this test deliberately does not read or inject credentials. ` +
        `Same-name target ids: ${JSON.stringify(sameName)}; available model ids: ${JSON.stringify(availableModelIds.slice(0, 40))}`,
    )
  }
  assert.equal(
    target.name,
    MODEL_NAME,
    `model target ${MODEL_ID} display name must be ${MODEL_NAME} (got ${target.name})`,
  )
  assert.ok(
    Array.isArray(target.routes) && target.routes.includes('reply'),
    `model target ${MODEL_ID} must support reply route`,
  )
  const descriptor =
    (Array.isArray(target.models) ? target.models.find((entry) => entry.id === MODEL_ID) : null) ??
    target.models?.[0] ??
    null
  if (descriptor) {
    assert.equal(
      descriptor.id,
      MODEL_ID,
      `model target ${MODEL_ID} descriptor must expose model id ${MODEL_ID}`,
    )
    assert.equal(
      descriptor.name,
      MODEL_NAME,
      `model target ${MODEL_ID} descriptor must expose name ${MODEL_NAME} (got ${descriptor.name})`,
    )
  }
  if (catalogModel) {
    assert.equal(catalogModel.name, MODEL_NAME, `catalog model ${MODEL_ID} name must be ${MODEL_NAME}`)
    assert.equal(catalogModel.enabled, true, `catalog model ${MODEL_ID} must be enabled`)
    assert.notEqual(catalogModel.providerId, 'fixture', 'real OpenCode Go model must not be fixture')
    assert.notEqual(catalogModel.provider, 'fixture', 'real OpenCode Go model must not be fixture')
    assert.ok(
      isLoopbackBaseUrl(catalogModel.provider ?? '') === false &&
        isLoopbackBaseUrl(catalogModel.providerId ?? '') === false,
      'OpenCode Go model provider must not be a loopback fake upstream',
    )
    // OpenCode Go login is managed by the local CLI; catalog credential state
    // may be missing/unverified even when the CLI can execute. Do not gate on
    // credential/probe state here: the optional target and real turn result are
    // the verdict.
    assert.ok(
      /fixture|demo|mock|offline|模拟|演示/i.test(
        `${catalogModel.provider} ${catalogModel.providerId} ${catalogModel.probe?.source ?? ''}`,
      ) === false,
      'OpenCode Go model must not be marked demo/fixture',
    )
  }
  const providerText = [
    catalogModel?.provider,
    catalogModel?.providerId,
    catalogModel?.code,
    target.harness,
    target.bio,
    target.name,
  ]
    .filter(Boolean)
    .join(' ')
  assert.ok(
    /opencode/i.test(providerText),
    `model ${MODEL_ID} should be backed by OpenCode Go, got provider text: ${providerText}`,
  )
  return { target, catalogModel, descriptor, targets, models }
}

async function selectModelThroughUi(page, modelInfo) {
  const fresh = page.locator('.new-thread')
  if (!(await fresh.isVisible().catch(() => false))) {
    const newTab = page
      .locator('#bar [data-action="new-tab"], #bar button[aria-label="新建会话标签"]')
      .first()
    if (await newTab.isVisible().catch(() => false)) await newTab.click()
  }
  await fresh.waitFor({ state: 'visible' })
  await fresh.getByRole('heading', { level: 1, name: '从哪里开始？' }).waitFor({ state: 'visible' })

  // Always perform an explicit UI selection, even if this real model happens to
  // be the default auto-picked target on a fresh empty draft.
  const recipient = fresh.locator('.recipient').first()
  await recipient.click()
  const picker = page.locator('.conv-pop--recipient')
  await picker.waitFor({ state: 'visible' })
  const search = picker.locator('input[type="search"]')
  await search.fill(MODEL_NAME)
  await page.waitForFunction(
    (name) => {
      const rows = [...document.querySelectorAll('.conv-pop--recipient .conv-recipient-row')]
      return rows.some((row) => {
        const rowName = row.querySelector('.conv-pop-item-name')?.textContent?.trim() ?? ''
        return rowName === name || (row.textContent ?? '').includes(name)
      })
    },
    MODEL_NAME,
    { timeout: 15_000 },
  )
  const rows = picker.locator('.conv-recipient-row')
  const rowCount = await rows.count()
  let chosenIndex = -1
  for (let index = 0; index < rowCount; index += 1) {
    const row = rows.nth(index)
    const rowText = (await row.innerText()).trim()
    const nameText = (await row.locator('.conv-pop-item-name').first().innerText().catch(() => '')).trim()
    if (nameText !== MODEL_NAME && !rowText.includes(MODEL_NAME)) continue
    const source = await row.getAttribute('data-source')
    if (source === 'demo') continue
    if (nameText === MODEL_NAME) {
      chosenIndex = index
      if (source === 'real' || source === 'opencode-go') break
    } else if (chosenIndex < 0) {
      chosenIndex = index
    }
  }
  assert.ok(
    chosenIndex >= 0,
    `UI recipient picker did not show a real ${MODEL_NAME} option (searched ${MODEL_ID})`,
  )
  await rows.nth(chosenIndex).click()
  await picker.waitFor({ state: 'hidden' })
  await page.waitForFunction(
    (name) =>
      Boolean(
        document
          .querySelector('.new-thread .recipient')
          ?.getAttribute('aria-label')
          ?.includes(name),
      ),
    MODEL_NAME,
  )
  const badge = fresh.locator('.conv-recipient .conv-source-badge').first()
  await badge.waitFor({ state: 'visible' })
  assert.notEqual(await badge.getAttribute('data-source'), 'demo', 'selected model must not be demo')
  const badgeText = (await badge.innerText()).trim()
  assert.ok(!/演示|demo|fixture/i.test(badgeText), `selected model badge shows demo: ${badgeText}`)
  assert.equal(await page.locator('.conv-source-banner[data-source="demo"]').count(), 0)
  const realBanner = page
    .locator(
      '.conv-source-banner--real, .conv-source-banner[data-source="real"], .conv-source-banner[data-source="opencode-go"]',
    )
    .first()
  await realBanner.waitFor({ state: 'visible' })
  const bannerSource = await realBanner.getAttribute('data-source')
  assert.ok(
    bannerSource === 'opencode-go' || bannerSource === 'real',
    `unexpected real model source banner: ${bannerSource}`,
  )
  const bannerText = (await realBanner.innerText()).trim()
  assert.ok(/来源/.test(bannerText), `real source banner missing source text: ${bannerText}`)
  const providerName = modelInfo.catalogModel?.provider ?? ''
  if (providerName) {
    assert.ok(
      textMentionsProvider(bannerText, providerName) || textMentionsProvider(badgeText, providerName),
      `real model UI should show provider ${providerName}; banner=${bannerText}, badge=${badgeText}`,
    )
  }
  assert.ok(
    /opencode/i.test(`${bannerText} ${badgeText}`) ||
      /opencode/i.test(
        `${modelInfo.catalogModel?.provider ?? ''} ${modelInfo.catalogModel?.providerId ?? ''} ${modelInfo.target.bio ?? ''}`,
      ),
    `selected model UI should identify OpenCode Go; banner=${bannerText}, badge=${badgeText}`,
  )
  return { badgeText, bannerText }
}

async function assertComposerUsesDirectOpenCodeGo(page, where) {
  const recipient = page.locator('#bottom .conv-recipient').first()
  await recipient.waitFor({ state: 'visible' })
  const ariaLabel = (await recipient.getAttribute('aria-label')) ?? ''
  assert.ok(
    ariaLabel.includes(`发给 ${MODEL_NAME}`),
    `${where}: composer recipient must be direct ${MODEL_NAME}, got aria-label=${ariaLabel}`,
  )
  assert.equal(
    await recipient.locator('.conv-avatar--model').count(),
    1,
    `${where}: composer recipient must be a direct model target, not Bot/Agent/Engine/Team`,
  )
  for (const otherKind of ['bot', 'agent', 'engine', 'team']) {
    assert.equal(
      await recipient.locator(`.conv-avatar--${otherKind}`).count(),
      0,
      `${where}: composer recipient must not be a ${otherKind} target`,
    )
  }
  const recipientText = (await recipient.innerText()).trim()
  assert.ok(
    recipientText.includes(MODEL_NAME),
    `${where}: composer recipient name must include ${MODEL_NAME}: ${recipientText}`,
  )
  assert.ok(
    !/演示|demo|fixture/i.test(recipientText),
    `${where}: composer recipient must not be a demo/fixture target: ${recipientText}`,
  )
  const badge = recipient.locator('.conv-source-badge').first()
  await badge.waitFor({ state: 'visible' })
  const badgeSource = await badge.getAttribute('data-source')
  assert.equal(
    badgeSource,
    'opencode-go',
    `${where}: composer source badge must stay opencode-go, got ${badgeSource}`,
  )
  const badgeText = (await badge.innerText()).trim()
  assert.ok(
    textMentionsProvider(badgeText, 'OpenCode Go'),
    `${where}: composer source badge must identify OpenCode Go: ${badgeText}`,
  )
  assert.equal(
    await page.locator('.conv-source-banner[data-source="demo"]').count(),
    0,
    `${where}: demo source banner must not appear in the composer`,
  )
  const banner = page.locator('.conv-source-banner[data-source="opencode-go"]').first()
  await banner.waitFor({ state: 'visible' })
  const bannerText = (await banner.innerText()).trim()
  assert.ok(
    textMentionsProvider(bannerText, 'OpenCode Go'),
    `${where}: composer source banner must identify OpenCode Go: ${bannerText}`,
  )
  assert.ok(
    bannerText.includes(MODEL_NAME),
    `${where}: composer source banner must show ${MODEL_NAME}: ${bannerText}`,
  )
  assert.ok(
    /发往云端|已明确选择/.test(bannerText),
    `${where}: composer source banner should show the direct cloud model selection: ${bannerText}`,
  )
  assert.ok(
    !/演示模式|演示模型|本地离线演示|本地演示/i.test(bannerText),
    `${where}: composer source banner must not be demo: ${bannerText}`,
  )
  return { recipientText, badgeText, bannerText }
}

async function waitForTurnCompleted(api, page, conversationId, previousGenerationId, label) {
  const deadline = Date.now() + GENERATION_TIMEOUT_MS
  let lastProjection = null
  while (Date.now() < deadline) {
    const projection = await readProjection(api, conversationId)
    lastProjection = projection
    const latest = projection.studio?.latestGeneration ?? null
    if (latest && latest.id !== previousGenerationId) {
      if (latest.state === 'completed') {
        const item = replyItemFor(projection, latest)
        if (item?.body?.trim()) {
          return { projection, generation: latest, item }
        }
      }
      if (latest.state === 'failed' || latest.state === 'stopped' || latest.state === 'interrupted') {
        const error = latest.error
        const detail =
          error && typeof error === 'object'
            ? `${error.code ?? ''} ${error.message ?? ''}`.trim()
            : String(error ?? '')
        const threadText = await page.locator('#thread').innerText().catch(() => '')
        throw new Error(
          `${label} did not complete: state=${latest.state} ${detail}\n` +
            `UI timeline tail:\n${threadText.slice(-1200)}`,
        )
      }
    }
    await sleep(500)
  }
  const latest = lastProjection?.studio?.latestGeneration ?? null
  const threadText = await page.locator('#thread').innerText().catch(() => '')
  throw new Error(
    `Timed out after ${GENERATION_TIMEOUT_MS} ms waiting for ${label}. ` +
      `latestGeneration=${JSON.stringify(latest)?.slice(0, 800)}\n` +
      `UI timeline tail:\n${threadText.slice(-1200)}`,
  )
}

async function waitForUiAnswers(page, expectedIntegers) {
  await page.waitForFunction(
    (expected) => {
      const lastInt = (text) => {
        const matches = [...String(text ?? '').matchAll(/-?\d[\d,]*/g)]
        if (matches.length === 0) return null
        const value = Number(matches.at(-1)[0].replaceAll(',', ''))
        return Number.isSafeInteger(value) ? value : null
      }
      const answers = [...document.querySelectorAll('.conv-answer-body')].map(
        (node) => node.textContent ?? '',
      )
      return expected.every((number) => answers.some((text) => lastInt(text) === number))
    },
    expectedIntegers,
    { timeout: 25_000 },
  )
}

async function assertUiShowsBothTurns(page, q1, q2, expectedIntegers, modelInfo) {
  await page.locator('.conv-user').filter({ hasText: q1 }).waitFor({ state: 'visible' })
  await page.locator('.conv-user').filter({ hasText: q2 }).waitFor({ state: 'visible' })
  const userCount = await page
    .locator('.conv-user')
    .filter({ hasText: q1 })
    .count()
  assert.equal(userCount, 1, 'first user turn should be rendered once')
  const user2Count = await page
    .locator('.conv-user')
    .filter({ hasText: q2 })
    .count()
  assert.equal(user2Count, 1, 'second user turn should be rendered once')
  await waitForUiAnswers(page, expectedIntegers)
  const threadText = await page.locator('#thread').innerText()
  for (const template of FIXTURE_TEMPLATES) {
    assert.ok(!threadText.includes(template), `UI thread must not show fixture template ${template}`)
  }
  const replySources = page.locator('.conv-reply-source')
  const replyCount = await replySources.count()
  assert.ok(replyCount >= 2, `expected at least two reply source badges, got ${replyCount}`)
  for (let index = 0; index < replyCount; index += 1) {
    const source = replySources.nth(index)
    assert.notEqual(await source.getAttribute('data-source'), 'demo', 'reply must not be demo')
    const text = (await source.innerText()).trim()
    assert.ok(!/演示|demo|fixture/i.test(text), `reply source badge shows demo: ${text}`)
  }
  const providerName = modelInfo.catalogModel?.provider ?? ''
  if (providerName) {
    await page.waitForFunction(
      (provider) => {
        const norm = (value) => String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '')
        const needle = norm(provider)
        return (
          Boolean(needle) &&
          [...document.querySelectorAll('.conv-reply-source')].some((node) =>
            norm(node.textContent).includes(needle),
          )
        )
      },
      providerName,
      { timeout: 15_000 },
    )
    const sourceTexts = await replySources.allInnerTexts()
    assert.ok(
      sourceTexts.some((text) => textMentionsProvider(text, providerName)),
      `reply source badges should include provider ${providerName}: ${sourceTexts.join(' | ')}`,
    )
  }
  // The visible source banner may still be on the composer while the draft is
  // active; after reload a conversation may not show it. Badges above are
  // always required; banner is checked in the selection step.
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  let server = null
  let browser = null
  let context = null
  let page = null
  let runtime = null
  let root = ''
  const pageErrors = []
  const consoleErrors = []
  const httpErrors = []
  let modelInfo = null
  let conversationId = ''
  let report = null

  try {
    if (appMode) {
      const portable = await preflightPortableApp(appInput)
      runtime = preparePortableRuntime(portable)
    }
    if (appMode) {
      root = runtime.info.appDir
      const started = await startPortableApp({ runtime })
      server = started.server
      browser = started.browser
      page = started.page
    } else {
      root = makeRoot('relay-studio-real-go-')
      server = await startBrowserRelay({ root })
      browser = await launchBrowser(process.env.RELAY_REAL_GO_HEADED === '1')
      context = await browser.newContext({
        baseURL: server.baseUrl,
        viewport: { width: 1440, height: 900 },
        locale: 'zh-CN',
        reducedMotion: 'reduce',
      })
      page = await context.newPage()
    }
    const api = apiFactory(server)
    page.setDefaultTimeout(25_000)
    page.on('pageerror', (error) => pageErrors.push(String(error)))
    page.on('console', (message) => {
      if (message.type() === 'error' && !/Failed to load resource/i.test(message.text())) {
        consoleErrors.push(message.text())
      }
    })
    page.on('response', (response) => {
      if (response.status() >= 400) {
        const url = new URL(response.url())
        httpErrors.push(`${response.request().method()} ${url.pathname} ${response.status()}`)
      }
    })

    // 1. Real new Studio React shell (not legacy V5 fallback).
    await page.goto(`${server.baseUrl}/#/`, { waitUntil: 'domcontentloaded' })
    if (appMode) {
      assert.equal(
        await page.evaluate(() => window.relayDesktop?.isDesktop === true),
        true,
        'portable mode must stay connected to the real WebView2 desktop shell',
      )
      assert.ok(
        page.url().startsWith(`${server.baseUrl}/`),
        `portable WebView2 page must stay on bundled backend URL: ${page.url()}`,
      )
    } else {
      assert.equal(isLoopbackBaseUrl(page.url()), true, `browser must stay on local app URL: ${page.url()}`)
    }
    await page.locator('#bar').waitFor({ state: 'visible' })
    await page.locator('#hNav').waitFor({ state: 'visible' })
    await page.locator('.new-thread').waitFor({ state: 'visible' })
    await page
      .locator('.new-thread')
      .getByRole('heading', { level: 1, name: '从哪里开始？' })
      .waitFor({ state: 'visible' })
    assert.equal(
      await page.evaluate(() => new URLSearchParams(window.location.search).get('relay.ui')),
      null,
      'must render the new Studio React UI, not the legacy V5 UI',
    )

    // 2. Confirm the real OpenCode Go model target/catalog is available from a
    //    fresh isolated DB (local machine login must be usable by the app).
    modelInfo = await discoverModel(api)

    // 3. Explicitly choose DeepSeek V4.1 Flash (mdl-opencode-go-deepseek-v41-flash)
    //    through the new Studio UI recipient/model picker.
    const selection = await selectModelThroughUi(page, modelInfo)

    // 4. First turn: small pure code problem with fresh random inputs.
    let a = randomInt(120, 900)
    let b = randomInt(120, 900)
    while (b === a) b = randomInt(120, 900)
    const expected1 = a + b
    const expected2 = a * b - expected1
    assert.notEqual(expected1, expected2)
    const q1 =
      '纯代码题（不要调用工具）：下面代码的返回值是多少？\n' +
      `(() => { const a = ${a}; const b = ${b}; return a + b; })()\n` +
      '只输出最终整数，不要解释。'
    const q2 =
      '请只用上一轮代码中的两个整数和上一轮算出的返回值：计算这两个整数的乘积，再减去上一轮的返回值。只输出最终整数，不要重复上一轮的数字，不要调用工具。'
    assert.ok(!q2.includes(String(a)) && !q2.includes(String(b)), 'second prompt must not repeat random inputs')
    assert.ok(!/\d/.test(q2), 'second prompt must reference the previous turn without repeating numbers')

    await sendMessage(page, q1)
    await page.waitForURL(/#\/conversations\/CNV-/, { timeout: 30_000 })
    conversationId = new URL(page.url()).hash.split('?')[0].split('/').pop()
    assert.ok(conversationId?.startsWith('CNV-'), `unexpected conversation id: ${conversationId}`)
    await page.locator('.conv-user').filter({ hasText: q1 }).waitFor({ state: 'visible' })
    const first = await waitForTurnCompleted(api, page, conversationId, null, 'first real OpenCode Go reply')
    const body1 = first.item.body
    assertNoTemplate(body1, 'first reply')
    assert.equal(
      lastInteger(body1),
      expected1,
      `first reply must return verifiable result ${expected1} for ${a} + ${b}; got: ${JSON.stringify(body1).slice(0, 500)}`,
    )
    const firstUser = userItemForBody(first.projection, q1)
    assertActualModel(firstUser, ['studio_user', 'user_input'], MODEL_ID, 'first user turn')
    assertActualModel(first.item, ['studio_reply'], MODEL_ID, 'first reply')
    assert.ok(
      firstUser.payload?.target?.kind === 'model' && firstUser.payload?.target?.id === MODEL_ID,
      `first user turn target must be model ${MODEL_ID}: ${JSON.stringify(firstUser.payload?.target)}`,
    )
    assert.equal(
      first.item.authorRef,
      `target:model:${MODEL_ID}`,
      'first reply authorRef must point at the selected model target',
    )
    const firstEvidence = metadataEvidenceFor(first.projection, first.generation, first.item)
    if (first.generation.id) {
      assert.equal(first.projection.studio.latestGeneration?.id, first.generation.id)
      assert.equal(first.projection.studio.activeGeneration ?? null, null)
    }
    await waitForUiAnswers(page, [expected1])
    const usageDetails = page.locator('.conv-usage-details')
    if (firstEvidence.kind === 'provider-usage' && (await usageDetails.count()) > 0) {
      const usageText = (await usageDetails.last().textContent()) ?? ''
      assert.ok(!usageText.includes('估算'), `UI usage must not be marked estimate: ${usageText}`)
      assert.ok(/输入|输出|tokens/.test(usageText), `UI usage should show token usage: ${usageText}`)
    }

    // 4b. After the first reply, the composer must still be explicitly on the
    //     direct DeepSeek V4.1 Flash model target, not a Bot or demo target.
    await assertComposerUsesDirectOpenCodeGo(page, 'after first reply')

    // Refresh between turns, then re-check the composer selection before the
    // second turn. The second turn must continue directly without reselecting.
    const beforeBetweenTurnReload = await readProjection(api, conversationId)
    await page.reload({ waitUntil: 'domcontentloaded' })
    if (appMode) {
      assert.equal(
        await page.evaluate(() => window.relayDesktop?.isDesktop === true),
        true,
        'portable WebView2 shell must survive between-turn refresh',
      )
    }
    await page.locator('#bar').waitFor({ state: 'visible' })
    await page.locator('#doc').waitFor({ state: 'visible' })
    assert.ok(page.url().includes(conversationId), 'between-turn refresh must restore the conversation deep link')
    await page.locator('.conv-user').filter({ hasText: q1 }).waitFor({ state: 'visible' })
    await waitForUiAnswers(page, [expected1])
    await assertComposerUsesDirectOpenCodeGo(page, 'after between-turn refresh before second turn')
    const afterBetweenTurnReload = await readProjection(api, conversationId)
    assert.equal(
      afterBetweenTurnReload.items.length,
      beforeBetweenTurnReload.items.length,
      'between-turn refresh must not add/remove timeline items',
    )
    assert.equal(
      afterBetweenTurnReload.studio.latestGeneration?.id,
      first.generation.id,
      'between-turn refresh must not create a new generation',
    )
    assert.equal(
      afterBetweenTurnReload.studio.activeGeneration ?? null,
      null,
      'between-turn refresh must not start a generation',
    )

    // 5. Second turn: direct continuation without reselecting a target;
    //    reference first-turn inputs/result without repeating them. The answer
    //    is only correct if conversation history is sent/used by the same model.
    await sendMessage(page, q2)
    await page.locator('.conv-user').filter({ hasText: q2 }).waitFor({ state: 'visible' })
    const second = await waitForTurnCompleted(
      api,
      page,
      conversationId,
      first.generation.id,
      'second real OpenCode Go reply',
    )
    const body2 = second.item.body
    assertNoTemplate(body2, 'second reply')
    assert.equal(
      lastInteger(body2),
      expected2,
      `second reply must return verifiable result ${expected2} for ${a}*${b}-${expected1} using prior history; got: ${JSON.stringify(body2).slice(0, 500)}`,
    )
    const secondUser = userItemForBody(second.projection, q2)
    assertActualModel(secondUser, ['studio_user', 'user_input'], MODEL_ID, 'second user turn')
    assertActualModel(second.item, ['studio_reply'], MODEL_ID, 'second reply')
    assert.ok(
      secondUser.payload?.target?.kind === 'model' && secondUser.payload?.target?.id === MODEL_ID,
      `second user turn must directly use model ${MODEL_ID}, got ${JSON.stringify(secondUser.payload?.target)}`,
    )
    assert.equal(
      second.item.authorRef,
      `target:model:${MODEL_ID}`,
      'second reply authorRef must keep the selected model target',
    )
    assert.notEqual(second.generation.id, first.generation.id, 'second turn must create a new generation')
    assert.equal(second.projection.studio.latestGeneration?.id, second.generation.id)
    assert.equal(second.projection.studio.activeGeneration ?? null, null)
    const secondEvidence = metadataEvidenceFor(second.projection, second.generation, second.item)
    assert.equal(
      firstUser.payload?.turnId,
      first.item.payload?.turnId,
      'first user/reply items should share the same turnId',
    )
    assert.equal(
      secondUser.payload?.turnId,
      second.item.payload?.turnId,
      'second user/reply items should share the same turnId',
    )
    assert.notEqual(
      secondUser.payload?.turnId,
      firstUser.payload?.turnId,
      'second turn must have a distinct turnId',
    )
    const items = second.projection.items
    const indexOfItem = (item) => (item ? items.findIndex((entry) => entry.id === item.id) : -1)
    const firstUserIndex = indexOfItem(firstUser)
    const firstReplyIndex = indexOfItem(first.item)
    const secondUserIndex = indexOfItem(secondUser)
    const secondReplyIndex = indexOfItem(second.item)
    assert.ok(
      firstUserIndex >= 0 &&
        firstReplyIndex > firstUserIndex &&
        secondUserIndex > firstReplyIndex &&
        secondReplyIndex > secondUserIndex,
      `timeline order must preserve both turns and history: ${JSON.stringify({
        firstUserIndex,
        firstReplyIndex,
        secondUserIndex,
        secondReplyIndex,
      })}`,
    )
    assert.equal(
      userItemForBody(second.projection, q1)?.payload?.modelId,
      MODEL_ID,
      'persisted first user history must keep actual modelId',
    )

    // 6. UI shows both turns, both real replies, no fixture/demo templates.
    await assertUiShowsBothTurns(page, q1, q2, [expected1, expected2], modelInfo)

    // 7. Refresh recovery: the real conversation/history persists in SQLite and
    //    reloading does not create a new turn/generation or lose actual modelId.
    const beforeReload = await readProjection(api, conversationId)
    const beforeItemIds = beforeReload.items.map((item) => item.id)
    const beforeGenerationId = beforeReload.studio.latestGeneration?.id ?? null
    assert.equal(beforeGenerationId, second.generation.id)
    const chatCountBeforeReload = beforeReload.items.length
    await page.reload({ waitUntil: 'domcontentloaded' })
    if (appMode) {
      assert.equal(
        await page.evaluate(() => window.relayDesktop?.isDesktop === true),
        true,
        'portable WebView2 shell must survive reload',
      )
    }
    await page.locator('#bar').waitFor({ state: 'visible' })
    await page.locator('#doc').waitFor({ state: 'visible' })
    assert.ok(page.url().includes(conversationId), 'reload must restore the conversation deep link')
    await page.locator('.conv-user').filter({ hasText: q1 }).waitFor({ state: 'visible' })
    await page.locator('.conv-user').filter({ hasText: q2 }).waitFor({ state: 'visible' })
    await assertUiShowsBothTurns(page, q1, q2, [expected1, expected2], modelInfo)
    await assertComposerUsesDirectOpenCodeGo(page, 'after final refresh')
    await sleep(500)
    const afterReload = await readProjection(api, conversationId)
    assert.equal(afterReload.items.length, chatCountBeforeReload, 'reload must not add/remove timeline items')
    assert.deepEqual(
      afterReload.items.map((item) => item.id),
      beforeItemIds,
      'reload must preserve the exact persisted timeline items',
    )
    assert.equal(
      afterReload.studio.latestGeneration?.id,
      second.generation.id,
      'reload must not create a new generation',
    )
    assert.equal(afterReload.studio.activeGeneration ?? null, null, 'reload must not resume/start a generation')
    assert.equal(
      replyItemFor(afterReload, afterReload.studio.latestGeneration)?.body,
      body2,
      'reloaded conversation must keep the second real reply text',
    )
    for (const [body, modelId, where] of [
      [q1, MODEL_ID, 'reloaded first user turn'],
      [q2, MODEL_ID, 'reloaded second user turn'],
    ]) {
      const item = userItemForBody(afterReload, body)
      assertActualModel(item, ['studio_user', 'user_input'], modelId, where)
    }
    assertActualModel(
      replyItemFor(afterReload, afterReload.studio.latestGeneration),
      ['studio_reply'],
      MODEL_ID,
      'reloaded second reply',
    )
    const reloadedFirstUser = userItemForBody(afterReload, q1)
    const reloadedFirstReply = (
      await (async () => {
        const firstGenerationId = first.generation.id
        return afterReload.items.find(
          (item) => item.sourceType === 'studio_reply' && item.sourceId === firstGenerationId,
        )
      })()
    )
    assertActualModel(reloadedFirstUser, ['studio_user', 'user_input'], MODEL_ID, 'reloaded first user turn')
    assertActualModel(reloadedFirstReply, ['studio_reply'], MODEL_ID, 'reloaded first reply')
    assert.equal(reloadedFirstReply.body, body1, 'reloaded conversation must keep the first real reply text')

    assert.deepEqual(pageErrors, [], `pageerror events: ${pageErrors.join('\n')}`)
    assert.deepEqual(consoleErrors, [], `browser console errors: ${consoleErrors.join('\n')}`)
    assert.deepEqual(httpErrors, [], `unexpected HTTP errors: ${httpErrors.join('\n')}`)

    report = {
      mode: appMode ? 'portable-app' : 'browser',
      modelName: MODEL_NAME,
      modelIdVerified: first.item.payload?.modelId === MODEL_ID && second.item.payload?.modelId === MODEL_ID,
      provider: modelInfo.catalogModel?.provider ?? null,
      credentialState: modelInfo.catalogModel?.credentialState ?? null,
      selected: selection,
      randomInputs: { a, b },
      turns: [
        {
          expected: expected1,
          actual: lastInteger(body1),
          modelIdVerified: first.item.payload?.modelId === MODEL_ID,
          evidence: publicEvidence(firstEvidence),
        },
        {
          expected: expected2,
          actual: lastInteger(body2),
          modelIdVerified: second.item.payload?.modelId === MODEL_ID,
          evidence: publicEvidence(secondEvidence),
        },
      ],
      reloadPersisted: true,
      composerDirectModelVerified: {
        afterFirstReply: true,
        afterBetweenTurnRefresh: true,
        afterFinalRefresh: true,
        secondTurnSentWithoutReselect: true,
      },
      noTemplates: true,
      root,
      ...(appMode
        ? {
            debugPort: runtime.info.debugPort,
            portableData: runtime.dataDir,
            portableLogs: runtime.logs,
          }
        : {
            dataRoot: server.dataDir,
            logs: server.logs,
          }),
    }

    if (appMode) {
      await closePortableApp({ page, runtime })
    }

    console.log('STUDIO REAL GO PASS', JSON.stringify(report, null, 2))
  } catch (error) {
    console.error('[studio-real-go] failure:', error)
    if (page) {
      try {
        const screenshotDir = process.env.RELAY_TEST_ROOT || 'F:/temp/opencode'
        mkdirSync(screenshotDir, { recursive: true })
        const screenshotPath = join(screenshotDir, 'studio-real-go-failure.png')
        await page.screenshot({ path: screenshotPath, fullPage: true })
        console.error(`[studio-real-go] failure screenshot: ${screenshotPath}`)
        const threadText = await page.locator('#thread').innerText().catch(() => '')
        if (threadText) {
          console.error(`[studio-real-go] timeline text (tail):\n${threadText.slice(-1_500)}`)
        }
      } catch {
        // ignore diagnostics failure
      }
    }
    if (server?.logs) {
      console.error(`[studio-real-go] backend log file: ${server.logs}`)
    }
    if (appMode && runtime?.logs) {
      console.error(`[studio-real-go] portable backend log file: ${runtime.logs}`)
    }
    throw error
  } finally {
    if (appMode) {
      await cleanupOwnPortableProcesses(runtime).catch(() => {})
      await browser?.close().catch(() => {})
    } else {
      await context?.close().catch(() => {})
      await browser?.close().catch(() => {})
      if (server?.child) await stopRelay(server.child).catch(() => {})
      if (root) {
        try {
          rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 })
        } catch {
          // keep scratch files if Windows still holds a handle
        }
      }
    }
  }
}

await main()
