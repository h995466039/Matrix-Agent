// Real-provider Studio E2E: a real built Studio React page, the real backend and
// an isolated temporary SQLite database drive a temporary loopback OpenAI-compatible
// upstream (GET /v1/models + streaming POST /v1/chat/completions over SSE).
//
// No page.route / request interception is used. No real credential is needed: the
// upstream is loopback HTTP and the provider is configured without credentialRef.
// The clearly fictional canary below exists only in the backend child process
// environment (MATRIX_STUDIO_KEY_TEST paired with MATRIX_STUDIO_URL_TEST) so the
// test can prove it never leaks to the UI, API responses, upstream, logs or DB.
//
// Run after `npm run build` (default temporary browser + backend mode):
//   node tests/e2e/studio-provider-integration.mjs
//
// Or against a freshly extracted portable Windows build (real Matrix Agent.exe,
// real WebView2 via CDP, same upstream and assertions):
//   node tests/e2e/studio-provider-integration.mjs --app <fresh-portable-dir> [--debug-port 9333]
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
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
import { createServer as createHttpServer } from 'node:http'
import { createRequire } from 'node:module'
import {
  createConnection as createNetConnection,
  createServer as createNetServer,
} from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import {
  apiFactory,
  ensureBackend,
  fakeCommands,
  isolatedEnv,
  launchBrowser,
  makeRoot,
  repoRoot,
  stopRelay,
  waitFor,
} from '../ui/lib/harness.mjs'

const REMOTE_MODEL_ID = 'studio-e2e-real-model'
const REMOTE_MODEL_NAME = 'Studio E2E Real Model'
const PROVIDER_NAME = 'Studio E2E Loopback Upstream'
const FICTIONAL_TEST_KEY = 'sk-studio-e2e-FICTIONAL-NOT-A-REAL-SECRET-0000000000'
const KEY_ENV_NAME = 'MATRIX_STUDIO_KEY_TEST'
const URL_ENV_NAME = 'MATRIX_STUDIO_URL_TEST'
const PORTABLE_API_PORT = 4080
const DEFAULT_DEBUG_PORT = 9333
const USAGE =
  'Usage: node tests/e2e/studio-provider-integration.mjs [--app <fresh-portable-dir> [--debug-port 9333]]'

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

function textOfContent(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part
        if (part && typeof part === 'object' && typeof part.text === 'string') return part.text
        return ''
      })
      .join('')
  }
  return content == null ? '' : String(content)
}

function assertNoSecret(text, where) {
  assert.ok(!String(text).includes(FICTIONAL_TEST_KEY), `fictional test key leaked into ${where}`)
  assert.ok(
    !/Bearer\s+[A-Za-z0-9._~+/-]{6,}/.test(String(text)),
    `bearer token leaked into ${where}`,
  )
}

function walkFiles(dir) {
  const files = []
  if (!existsSync(dir)) return files
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    let stat
    try {
      stat = statSync(full)
    } catch {
      continue
    }
    if (stat.isDirectory()) files.push(...walkFiles(full))
    else if (stat.isFile()) files.push(full)
  }
  return files
}

/**
 * Temporary loopback OpenAI-compatible upstream.
 * Modes:
 *  - normal: SSE chunks with small delays, then usage + [DONE]
 *  - gated: sends the first chunk, waits for releaseGate(), then completes
 *  - slow: sends a partial chunk and holds the stream (used for stop/abort)
 *  - fail: HTTP 503 JSON error (no completion, used for failure/no-fallback)
 */
async function startUpstream() {
  const state = {
    mode: 'normal',
    queuedModes: [],
    modelRequests: [],
    chatRequests: [],
    sockets: new Set(),
    responses: new Set(),
    timers: new Set(),
    replySeq: 0,
    currentGate: null,
  }

  function queueMode(mode) {
    state.queuedModes.push(mode)
  }

  function nextMode() {
    return state.queuedModes.shift() ?? state.mode
  }

  function makeGate() {
    let resolveGate
    const promise = new Promise((resolvePromise) => {
      resolveGate = resolvePromise
    })
    return {
      promise,
      resolve: () => resolveGate(),
      sent: false,
      released: false,
    }
  }

  function releaseGate() {
    const gate = state.currentGate
    if (!gate) return false
    gate.released = true
    gate.resolve()
    return true
  }

  function recordHeaders(req) {
    const headers = {}
    for (const [key, value] of Object.entries(req.headers)) {
      if (typeof value === 'string') headers[key.toLowerCase()] = value
      else if (Array.isArray(value)) headers[key.toLowerCase()] = value.join(',')
    }
    return headers
  }

  function trackTimer(fn, ms) {
    const timer = setTimeout(() => {
      state.timers.delete(timer)
      fn()
    }, ms)
    state.timers.add(timer)
    return timer
  }

  function writeSse(res, payload) {
    if (res.destroyed || res.writableEnded) return false
    try {
      res.write(`data: ${JSON.stringify(payload)}\n\n`)
      return true
    } catch {
      return false
    }
  }

  function sendChunk(res, text) {
    return writeSse(res, {
      id: `chatcmpl-e2e-${Date.now()}`,
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
    })
  }

  function finishStream(res, requestRecord) {
    if (res.destroyed || res.writableEnded) return
    writeSse(res, {
      id: `chatcmpl-e2e-${Date.now()}`,
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: {
        prompt_tokens: Math.max(1, Math.ceil(JSON.stringify(requestRecord.messages).length / 4)),
        completion_tokens: Math.max(1, Math.ceil((requestRecord.reply ?? '').length / 4)),
        total_tokens: 32,
      },
    })
    res.write('data: [DONE]\n\n')
    res.end()
    requestRecord.doneAt = Date.now()
    requestRecord.completed = true
  }

  async function handleChat(req, res, rawBody) {
    const receivedAt = Date.now()
    let parsed = {}
    try {
      parsed = rawBody ? JSON.parse(rawBody) : {}
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'invalid JSON body' } }))
      return
    }
    const messages = Array.isArray(parsed.messages)
      ? parsed.messages.map((entry) => ({
          role: typeof entry?.role === 'string' ? entry.role : '',
          content: textOfContent(entry?.content),
        }))
      : []
    const mode = nextMode()
    const lastUser = [...messages].reverse().find((entry) => entry.role === 'user')?.content ?? ''
    const record = {
      path: req.url,
      method: req.method,
      headers: recordHeaders(req),
      model: typeof parsed.model === 'string' ? parsed.model : null,
      stream: parsed.stream === true,
      messages,
      toolChoice: typeof parsed.tool_choice === 'string' ? parsed.tool_choice : null,
      toolNames: Array.isArray(parsed.tools)
        ? parsed.tools
            .map((entry) => (typeof entry?.function?.name === 'string' ? entry.function.name : null))
            .filter(Boolean)
        : [],
      receivedAt,
      mode,
      reply: null,
      completionMarker: null,
      partial: null,
      lateSuffix: null,
      chunks: [],
      completed: false,
      aborted: false,
      firstChunkSent: false,
      firstChunkAt: null,
      doneAt: null,
    }
    state.chatRequests.push(record)

    if (record.model !== REMOTE_MODEL_ID) {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: `unexpected model ${record.model}` } }))
      return
    }

    if (mode === 'fail') {
      res.writeHead(503, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'temporary upstream failure' } }))
      record.doneAt = Date.now()
      return
    }

    state.replySeq += 1
    const seq = state.replySeq
    const completionMarker = `流式完成标记-${seq}`

    if (mode === 'slow') {
      const partial = `来自临时真实上游的停止前缀-${seq}：`
      const lateSuffix = `停止后不应出现的迟到标记-${seq}`
      record.partial = partial
      record.lateSuffix = lateSuffix
      record.completionMarker = completionMarker
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      })
      res.flushHeaders?.()
      record.chunks.push(partial)
      record.firstChunkAt = Date.now()
      record.firstChunkSent = sendChunk(res, partial)
      const lateTimer = trackTimer(() => {
        if (record.aborted || res.destroyed || res.writableEnded) return
        record.chunks.push(lateSuffix)
        sendChunk(res, lateSuffix)
        record.reply = `${partial}${lateSuffix}`
        finishStream(res, record)
      }, 2500)
      res.on('close', () => {
        clearTimeout(lateTimer)
        state.timers.delete(lateTimer)
        if (!res.writableEnded) record.aborted = true
      })
      return
    }

    const prefix = `来自临时真实上游的第${seq}段流式回答：收到「${lastUser}」。`
    const middle = '这是继续输出的真实增量内容。'
    const suffix = completionMarker
    record.reply = `${prefix}${middle}${suffix}`
    record.completionMarker = completionMarker
    record.partial = prefix

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    })
    res.flushHeaders?.()

    if (mode === 'gated') {
      const gate = makeGate()
      state.currentGate = gate
      record.chunks.push(prefix)
      record.firstChunkAt = Date.now()
      record.firstChunkSent = sendChunk(res, prefix)
      gate.sent = record.firstChunkSent
      let closed = false
      res.on('close', () => {
        closed = true
        if (!res.writableEnded) record.aborted = true
        if (!gate.released) releaseGate()
      })
      await gate.promise
      if (closed || record.aborted || res.destroyed || res.writableEnded) return
      await sleep(90)
      if (closed || record.aborted || res.destroyed || res.writableEnded) return
      record.chunks.push(middle)
      sendChunk(res, middle)
      await sleep(90)
      if (closed || record.aborted || res.destroyed || res.writableEnded) return
      record.chunks.push(suffix)
      sendChunk(res, suffix)
      finishStream(res, record)
      return
    }

    // normal
    for (const chunk of [prefix, middle, suffix]) {
      if (record.aborted || res.destroyed || res.writableEnded) return
      if (chunk === prefix) {
        record.firstChunkAt = Date.now()
        record.firstChunkSent = true
      }
      record.chunks.push(chunk)
      sendChunk(res, chunk)
      await sleep(120)
    }
    finishStream(res, record)
  }

  const server = createHttpServer((req, res) => {
    state.responses.add(res)
    res.on('close', () => state.responses.delete(res))
    const pathname = (req.url ?? '').split('?')[0]
    if (req.method === 'GET' && pathname === '/v1/models') {
      const record = {
        path: req.url,
        method: req.method,
        headers: recordHeaders(req),
        receivedAt: Date.now(),
      }
      state.modelRequests.push(record)
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
      res.end(
        JSON.stringify({
          object: 'list',
          data: [
            {
              id: REMOTE_MODEL_ID,
              object: 'model',
              created: 1_700_000_000,
              owned_by: 'studio-e2e',
              name: REMOTE_MODEL_NAME,
              context_window: 32768,
              vision: false,
              reasoning: false,
            },
          ],
        }),
      )
      return
    }
    if (req.method === 'POST' && pathname === '/v1/chat/completions') {
      const chunks = []
      req.on('data', (chunk) => chunks.push(chunk))
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8')
        void handleChat(req, res, rawBody).catch((error) => {
          if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' })
          if (!res.writableEnded) res.end(JSON.stringify({ error: { message: String(error?.message ?? error) } }))
        })
      })
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'not found' } }))
  })
  server.on('connection', (socket) => {
    state.sockets.add(socket)
    socket.on('close', () => state.sockets.delete(socket))
  })

  await new Promise((resolveListen, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolveListen())
  })
  const { port } = server.address()
  const baseUrl = `http://127.0.0.1:${port}`

  return {
    state,
    baseUrl,
    endpoint: `${baseUrl}/v1`,
    queueMode,
    releaseGate,
    async close() {
      for (const timer of state.timers) clearTimeout(timer)
      state.timers.clear()
      if (state.currentGate && !state.currentGate.released) releaseGate()
      for (const res of state.responses) {
        try {
          res.destroy()
        } catch {
          // ignore
        }
      }
      for (const socket of state.sockets) {
        try {
          socket.destroy()
        } catch {
          // ignore
        }
      }
      await new Promise((resolveClose) => server.close(() => resolveClose()))
    },
  }
}

// Same isolation contract as tests/ui/lib/harness.mjs::startRelay, plus two explicitly
// fictional test-only env vars used solely as secret-leak canaries.
async function startRelay({ root, extraEnv = {} }) {
  const entry = ensureBackend()
  const dataDir = join(root, 'data')
  const worktrees = join(dataDir, 'worktrees')
  mkdirSync(worktrees, { recursive: true })
  const port = await freePort()
  const logs = join(root, 'relay.log')
  writeFileSync(logs, '')
  const child = spawn(process.execPath, [entry], {
    cwd: repoRoot,
    detached: process.platform !== 'win32',
    windowsHide: true,
    env: {
      ...isolatedEnv(root),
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
      ...extraEnv,
    },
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
    return server
  } catch (error) {
    await stopRelay(child)
    throw error
  }
}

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

async function startPortableApp({ runtime, upstream }) {
  const { info } = runtime
  const baseUrl = `http://127.0.0.1:${PORTABLE_API_PORT}`
  const childEnv = { ...process.env }
  for (const name of [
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
    'WEBVIEW2_USER_DATA_FOLDER',
    KEY_ENV_NAME,
    URL_ENV_NAME,
  ]) {
    delete childEnv[name]
  }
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
    [KEY_ENV_NAME]: FICTIONAL_TEST_KEY,
    [URL_ENV_NAME]: upstream.endpoint,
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
  assert.equal(
    await page.evaluate(() => window.relayDesktop?.isDesktop === true),
    true,
    'WebView2 desktop bridge must be available',
  )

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

async function main() {
  let upstream = null
  let server = null
  let browser = null
  let context = null
  let page = null
  let runtime = null
  let root = ''
  const pageErrors = []
  const consoleErrors = []
  const httpErrors = []

  try {
    if (appMode) {
      const portable = await preflightPortableApp(appInput)
      runtime = preparePortableRuntime(portable)
    }
    upstream = await startUpstream()
    if (appMode) {
      root = runtime.info.appDir
      const started = await startPortableApp({ runtime, upstream })
      server = started.server
      browser = started.browser
      page = started.page
    } else {
      root = makeRoot('relay-studio-provider-')
      server = await startRelay({
        root,
        extraEnv: {
          ...fakeCommands(root),
          [KEY_ENV_NAME]: FICTIONAL_TEST_KEY,
          [URL_ENV_NAME]: upstream.endpoint,
        },
      })
      browser = await launchBrowser(false)
      context = await browser.newContext({
        baseURL: server.baseUrl,
        viewport: { width: 1440, height: 900 },
      })
      page = await context.newPage()
    }
    const api = apiFactory(server)
    page.setDefaultTimeout(20_000)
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

    // 1. Real new Studio React shell (not legacy #/now or V5 fallback).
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
    }
    await page.locator('#bar').waitFor({ state: 'visible' })
    await page.locator('#hNav').waitFor({ state: 'visible' })
    await page.locator('.new-thread').waitFor({ state: 'visible' })
    await page
      .locator('.new-thread')
      .getByRole('heading', { level: 1, name: '从哪里开始？' })
      .waitFor({ state: 'visible' })
    await page.locator('.new-thread .brand-art .waves path').first().waitFor({ state: 'visible' })
    assert.equal(
      await page.evaluate(() => new URLSearchParams(window.location.search).get('relay.ui')),
      null,
      'must render the new Studio React UI, not the legacy V5 UI',
    )

    // 2. Open real settings through the shell, then create the loopback provider via UI.
    await page.locator('#hNav').getByRole('button', { name: /设置/ }).click()
    const settings = page.locator('dialog#panel.preferences[open]')
    await settings.waitFor({ state: 'visible' })
    await settings.locator('.prefs-nav button[aria-label="供应商"]').click()
    const providersPage = page.locator('.cat-page[data-page="providers"]')
    await providersPage.waitFor({ state: 'visible' })

    await providersPage.getByRole('button', { name: /添加供应商/ }).first().click()
    const form = page.locator('form.pp-editor')
    await form.waitFor({ state: 'visible' })

    const nameInput = form.locator('label.cat-field').filter({ hasText: '名称' }).locator('input')
    const protocolSelect = form.locator('label.cat-field').filter({ hasText: '协议' }).locator('select')
    const endpointInput = form
      .locator('label.cat-field')
      .filter({ hasText: '服务地址' })
      .locator('input')
    const credentialInput = form
      .locator('label.cat-field')
      .filter({ hasText: '凭据引用' })
      .locator('input')
    assert.equal(await protocolSelect.inputValue(), 'openai-compatible')
    await nameInput.fill(PROVIDER_NAME)
    await endpointInput.fill(upstream.endpoint)
    assert.equal(await credentialInput.inputValue(), '', 'loopback keyless provider leaves credentialRef empty')
    await form.getByRole('button', { name: '添加供应商' }).click()

    const profile = page.locator('.pp-profile').filter({ hasText: PROVIDER_NAME })
    await profile.waitFor({ state: 'visible' })
    const providerData = await waitFor(
      async () => {
        const reply = await api('GET', '/studio/providers')
        if (!reply.ok) return null
        const item = reply.data?.items?.find((entry) => entry.name === PROVIDER_NAME)
        return item ? { reply, item } : null
      },
      'provider persisted in real backend',
      10_000,
    )
    const provider = providerData.item
    assert.match(provider.id, /^PV-/, 'provider id should come from the real backend')
    assert.equal(provider.protocol, 'openai-compatible')
    assert.equal(provider.enabled, true)
    assert.equal(provider.endpoint, upstream.endpoint)
    assert.equal(provider.credentialState, 'unneeded', 'loopback provider is keyless/unneeded')
    assert.equal(provider.credentialRef ?? null, null, 'keyless provider must not store a credentialRef')
    assertNoSecret(JSON.stringify(providerData.reply.body), 'create/list provider API response')
    assert.ok(
      (await profile.innerText()).includes(upstream.endpoint),
      'provider detail should display the loopback endpoint',
    )

    // 3. Test connection -> real upstream GET /v1/models must be called.
    const modelsBeforeTest = upstream.state.modelRequests.length
    await profile.getByRole('button', { name: '测试连接' }).click()
    await waitFor(
      () => upstream.state.modelRequests.length > modelsBeforeTest,
      'upstream GET /v1/models during test connection',
      10_000,
    )
    await page.waitForFunction(() => {
      const profileNode = document.querySelector('.pp-profile')
      if (!profileNode) return false
      const line = Array.from(profileNode.querySelectorAll('.pp-line')).find((node) =>
        node.textContent?.includes('连接测试'),
      )
      const text = line?.textContent ?? ''
      return text.includes('通过') && !text.includes('未通过') && !text.includes('失败')
    })
    const testModelsRequest = upstream.state.modelRequests.at(-1)
    assert.equal(testModelsRequest.path, '/v1/models')
    assert.equal(testModelsRequest.headers.authorization, undefined, 'keyless loopback must not send Authorization')

    // 4. Probe -> real upstream model list, never fixture probe items.
    const modelsBeforeProbe = upstream.state.modelRequests.length
    await profile.getByRole('button', { name: '探测模型' }).click()
    const probePanel = page.locator('.page-probe')
    await probePanel.waitFor({ state: 'visible' })
    await page.waitForFunction(
      (code) => document.querySelector('.page-probe')?.textContent?.includes(code),
      REMOTE_MODEL_ID,
    )
    await waitFor(
      () => upstream.state.modelRequests.length > modelsBeforeProbe,
      'upstream GET /v1/models during probe',
      10_000,
    )
    const probeText = await probePanel.innerText()
    assert.ok(probeText.includes(REMOTE_MODEL_ID), 'probe must show the upstream model code')
    assert.ok(probeText.includes(REMOTE_MODEL_NAME), 'probe must show the upstream model name')
    assert.ok(probeText.includes('32,768'), 'probe should carry upstream context_window capability')
    assert.ok(!probeText.includes('chat-vision'), 'probe must not return fixture model chat-vision')
    assert.ok(!probeText.includes('Chat Vision'), 'probe must not return fixture display names')
    assert.ok(!probeText.includes('演示数据'), 'real probe must not be marked as demo data')
    const probeCheckbox = probePanel
      .locator('.page-probe-item')
      .filter({ hasText: REMOTE_MODEL_ID })
      .locator('input[type="checkbox"]')
    assert.equal(await probeCheckbox.count(), 1)
    assert.equal(await probeCheckbox.isChecked(), true, 'upstream model should be selected for import')

    // 5. Import through UI -> model/target available in the real catalog.
    await probePanel.getByRole('button', { name: /导入所选/ }).click()
    await probePanel.waitFor({ state: 'hidden' })
    await profile.locator('code').filter({ hasText: REMOTE_MODEL_ID }).first().waitFor({ state: 'visible' })
    const imported = await waitFor(
      async () => {
        const modelsReply = await api('GET', '/studio/models')
        const targetsReply = await api('GET', '/studio/targets?limit=100')
        if (!modelsReply.ok || !targetsReply.ok) return null
        const model = modelsReply.data?.items?.find((entry) => entry.code === REMOTE_MODEL_ID)
        if (!model) return null
        const target = targetsReply.data?.items?.find(
          (entry) => entry.kind === 'model' && entry.id === model.id,
        )
        if (!target) return null
        return { model, target, modelsReply, targetsReply }
      },
      'imported model and target in real catalog',
      15_000,
    )
    assert.equal(imported.model.providerId, provider.id)
    assert.equal(imported.model.provider, PROVIDER_NAME)
    assert.equal(imported.model.name, REMOTE_MODEL_NAME)
    assert.notEqual(imported.model.demo, true, 'imported real model must not be marked demo')
    assert.ok(imported.model.probe?.state === 'ok', 'imported model should be probed ok')
    assert.equal(imported.target.name, REMOTE_MODEL_NAME)
    assert.ok(
      imported.target.models?.some((model) => model.id === imported.model.id && model.name === REMOTE_MODEL_NAME),
      'target must expose the imported real model',
    )
    assert.ok(
      !imported.modelsReply.data.items.some(
        (model) => model.providerId === provider.id && model.code === 'chat-vision',
      ),
      'fixture probe models must never be imported for the real provider',
    )

    // 6. Leave settings, open a fresh Studio session and explicitly pick the imported model.
    await page.keyboard.press('Escape')
    await settings.waitFor({ state: 'hidden' })
    const fresh = page.locator('.new-thread')
    if (!(await fresh.isVisible().catch(() => false))) {
      await page
        .locator('#bar [data-action="new-tab"], #bar button[aria-label="新建会话标签"]')
        .first()
        .click()
    }
    await fresh.waitFor({ state: 'visible' })
    await fresh.getByRole('heading', { level: 1, name: '从哪里开始？' }).waitFor({ state: 'visible' })
    const recipient = fresh.locator('.recipient').first()
    if (!(await recipient.getAttribute('aria-label'))?.includes(REMOTE_MODEL_NAME)) {
      await recipient.click()
      const picker = page.locator('.conv-pop--recipient')
      await picker.waitFor({ state: 'visible' })
      await picker.locator('input[type="search"]').fill(REMOTE_MODEL_NAME)
      const option = picker
        .locator('.conv-recipient-row')
        .filter({ hasText: REMOTE_MODEL_NAME })
        .first()
      await option.waitFor({ state: 'visible' })
      await option.click()
      await picker.waitFor({ state: 'hidden' })
    }
    await page.waitForFunction(
      (name) =>
        Boolean(document.querySelector('.new-thread .recipient')?.getAttribute('aria-label')?.includes(name)),
      REMOTE_MODEL_NAME,
    )

    // 7. First turn: gated SSE proves incremental delta renders before completion.
    upstream.queueMode('gated')
    const q1 = 'STUDIO_E2E_Q1 请通过真实上游流式回答第一轮'
    await sendMessage(page, q1)
    await page.waitForURL(/#\/conversations\/CNV-/, { timeout: 20_000 })
    const conversationId = new URL(page.url()).hash.split('?')[0].split('/').pop()
    assert.ok(conversationId?.startsWith('CNV-'), `unexpected conversation id: ${conversationId}`)
    await page.locator('.conv-user').filter({ hasText: q1 }).waitFor({ state: 'visible' })
    await waitFor(() => upstream.state.chatRequests.length === 1, 'first upstream chat request', 10_000)
    const req1 = upstream.state.chatRequests[0]
    assert.equal(req1.path, '/v1/chat/completions')
    assert.equal(req1.method, 'POST')
    assert.equal(req1.headers.authorization, undefined, 'keyless loopback must not send Authorization')
    assert.equal(req1.model, REMOTE_MODEL_ID, 'upstream must receive the imported real model code')
    assert.equal(req1.stream, true, 'upstream must be asked for SSE streaming')
    assert.equal(req1.toolChoice, 'auto', 'real model tool mode must advertise automatic tool choice')
    assert.equal(req1.toolNames.length, 62, 'real model tool mode must expose the 62 studio_* tools')
    assert.ok(
      req1.toolNames.includes('studio_create_space'),
      'real model tool mode must expose studio_* tools from the session gateway',
    )
    assert.equal(req1.messages[0]?.role, 'system', 'tool mode must carry the platform system prompt first')
    assert.ok(
      req1.messages[0]?.content.includes('studio_*'),
      'tool-mode system prompt must describe the studio_* tool boundary',
    )
    assert.deepEqual(
      req1.messages.slice(1).map((entry) => ({ role: entry.role, content: entry.content })),
      [{ role: 'user', content: q1 }],
      'first turn must contain the real user content after the tool-mode system prompt',
    )
    await waitFor(
      () => upstream.state.currentGate?.sent === true,
      'gated upstream first chunk',
      10_000,
    )
    const expected1 = req1.reply
    assert.ok(expected1 && expected1.includes(req1.partial) && expected1.includes(req1.completionMarker))
    await page.locator('.conv-answer-body').filter({ hasText: req1.partial }).waitFor({ state: 'visible' })
    await page.locator('.conv-reply[aria-busy="true"]').first().waitFor({ state: 'visible' })
    const beforeReleaseText = await page.locator('#thread').innerText()
    assert.ok(beforeReleaseText.includes(req1.partial), 'partial delta must appear while generation is active')
    assert.ok(
      !beforeReleaseText.includes(expected1),
      'full reply must not appear before the upstream gate releases the remaining chunks',
    )
    assert.ok(
      !beforeReleaseText.includes(req1.completionMarker),
      'completion marker must not appear before the upstream sends it',
    )
    const genBarBefore = await page.locator('.conv-genbar').innerText()
    assert.ok(!genBarBefore.includes('已完成'), 'generation must still be active before completion')
    const streamingProjection = await readProjection(api, conversationId)
    assert.equal(streamingProjection.studio.activeGeneration?.state, 'streaming')
    const streamingItem = replyItemFor(streamingProjection, streamingProjection.studio.activeGeneration)
    assert.ok(streamingItem?.body?.includes(req1.partial), 'persisted streaming item should contain the partial delta')
    assert.ok(!streamingItem?.body?.includes(req1.completionMarker), 'persisted streaming item must not contain unreleased suffix')

    upstream.releaseGate()
    await page.locator('.conv-answer-body').filter({ hasText: req1.completionMarker }).waitFor({ state: 'visible' })
    await page.waitForFunction(
      (full) => Boolean(document.querySelector('.conv-answer-body')?.textContent?.includes(full)),
      expected1,
    )
    const firstCompleted = await waitFor(
      async () => {
        const projection = await readProjection(api, conversationId)
        return projection.studio.latestGeneration?.state === 'completed' ? projection : null
      },
      'first generation completed',
      15_000,
    )
    const firstItem = replyItemFor(firstCompleted, firstCompleted.studio.latestGeneration)
    assert.equal(firstItem?.body, expected1, 'completed answer must be the real upstream text')
    assert.ok(!FIXTURE_TEMPLATES.some((template) => firstItem?.body?.includes(template)), 'reply must not be a fixture template')
    assert.ok(!String(firstItem?.body).includes(`${REMOTE_MODEL_NAME} 的回复：`), 'reply must not echo the fixture template')
    await page.waitForFunction(() => document.querySelector('.conv-genbar')?.textContent?.includes('已完成'))

    // 8. Second turn: upstream must receive the real prior user/assistant history.
    upstream.queueMode('normal')
    const q2 = 'STUDIO_E2E_Q2 第二轮继续追问'
    await sendMessage(page, q2)
    await waitFor(() => upstream.state.chatRequests.length === 2, 'second upstream chat request', 10_000)
    const req2 = upstream.state.chatRequests[1]
    assert.equal(req2.model, REMOTE_MODEL_ID, 'second turn must keep the real upstream model')
    assert.equal(req2.headers.authorization, undefined)
    const history2 = req2.messages
      .filter((entry) => entry.role === 'user' || entry.role === 'assistant')
      .map((entry) => ({ role: entry.role, content: entry.content }))
    assert.deepEqual(
      history2,
      [
        { role: 'user', content: q1 },
        { role: 'assistant', content: expected1 },
        { role: 'user', content: q2 },
      ],
      'second upstream request must carry the first turn user/assistant history and the new question',
    )
    const expected2 = req2.reply
    assert.ok(expected2?.includes(req2.completionMarker) && !expected2?.includes(expected1))
    await page.locator('.conv-answer-body').filter({ hasText: req2.completionMarker }).waitFor({ state: 'visible' })
    const secondCompleted = await waitFor(
      async () => {
        const projection = await readProjection(api, conversationId)
        return projection.studio.latestGeneration?.state === 'completed' ? projection : null
      },
      'second generation completed',
      15_000,
    )
    const secondItem = replyItemFor(secondCompleted, secondCompleted.studio.latestGeneration)
    assert.equal(secondItem?.body, expected2)
    assert.ok(!FIXTURE_TEMPLATES.some((template) => secondItem?.body?.includes(template)))

    // 9. Refresh recovery: reload restores the real conversation/timeline from the temp DB
    //    without replaying either upstream request.
    const chatCountBeforeReload = upstream.state.chatRequests.length
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.locator('#doc').waitFor({ state: 'visible' })
    await page.locator('.conv-user').filter({ hasText: q1 }).waitFor({ state: 'visible' })
    await page.locator('.conv-user').filter({ hasText: q2 }).waitFor({ state: 'visible' })
    await page.locator('.conv-answer-body').filter({ hasText: req1.completionMarker }).waitFor({ state: 'visible' })
    await page.locator('.conv-answer-body').filter({ hasText: req2.completionMarker }).waitFor({ state: 'visible' })
    assert.ok(page.url().includes(conversationId), 'reload must restore the conversation deep link')
    await sleep(450)
    assert.equal(upstream.state.chatRequests.length, chatCountBeforeReload, 'reloading must not re-send upstream chat requests')
    const afterReload = await readProjection(api, conversationId)
    assert.ok(
      afterReload.items.some((item) => item.sourceType === 'studio_user' && item.body === q1),
      'reload persistence should contain first user turn',
    )
    assert.ok(
      afterReload.items.some((item) => item.sourceType === 'studio_user' && item.body === q2),
      'reload persistence should contain second user turn',
    )
    assert.ok(
      afterReload.items.some((item) => item.sourceType === 'studio_reply' && item.body === expected1),
      'reload persistence should contain first real reply',
    )
    assert.ok(
      afterReload.items.some((item) => item.sourceType === 'studio_reply' && item.body === expected2),
      'reload persistence should contain second real reply',
    )

    // 10. Stop: click stop while the real upstream stream is open; partial answer is kept,
    //     late suffix never replaces it, and the real upstream request is aborted.
    upstream.queueMode('slow')
    const q3 = 'STUDIO_E2E_Q3 停止真实上游生成'
    await sendMessage(page, q3)
    await waitFor(() => upstream.state.chatRequests.length === 3, 'third (slow) upstream chat request', 10_000)
    const req3 = upstream.state.chatRequests[2]
    assert.equal(req3.model, REMOTE_MODEL_ID)
    assert.equal(req3.headers.authorization, undefined)
    await waitFor(() => req3.firstChunkSent, 'slow upstream first chunk sent', 10_000)
    await page.locator('.conv-answer-body').filter({ hasText: req3.partial }).waitFor({ state: 'visible' })
    const stopButton = page.locator('.conv-genbar button.conv-stop')
    await stopButton.waitFor({ state: 'visible' })
    await stopButton.click()
    await waitFor(() => req3.aborted === true, 'upstream request aborted after UI stop', 10_000)
    const stoppedProjection = await waitFor(
      async () => {
        const projection = await readProjection(api, conversationId)
        return projection.studio.latestGeneration?.state === 'stopped' ? projection : null
      },
      'stopped generation state',
      15_000,
    )
    await page.waitForFunction(() => document.querySelector('.conv-genbar')?.textContent?.includes('已停止'))
    await sleep(350)
    const threadAfterStop = await page.locator('#thread').innerText()
    assert.ok(threadAfterStop.includes(req3.partial), 'stopped reply should preserve partial real upstream text')
    assert.ok(!threadAfterStop.includes(req3.lateSuffix), 'late suffix after stop must not overwrite the answer')
    assert.ok(!threadAfterStop.includes(`${REMOTE_MODEL_NAME} 的回复：${q3}`), 'stop must not fall back to a template')
    const stoppedItem = replyItemFor(stoppedProjection, stoppedProjection.studio.latestGeneration)
    assert.ok(stoppedItem?.body?.includes(req3.partial), 'persisted stopped answer should keep partial content')
    assert.ok(!stoppedItem?.body?.includes(req3.lateSuffix), 'persisted stopped answer must not contain late chunks')

    // 11. Upstream failure: real HTTP failure becomes a failed generation, never a fixture fallback.
    upstream.queueMode('fail')
    const q4 = 'STUDIO_E2E_Q4 上游失败必须如实报错'
    await sendMessage(page, q4)
    await waitFor(() => upstream.state.chatRequests.length === 4, 'fourth (failing) upstream chat request', 10_000)
    const req4 = upstream.state.chatRequests[3]
    assert.equal(req4.model, REMOTE_MODEL_ID)
    assert.equal(req4.headers.authorization, undefined)
    const failedProjection = await waitFor(
      async () => {
        const projection = await readProjection(api, conversationId)
        return projection.studio.latestGeneration?.state === 'failed' ? projection : null
      },
      'failed generation state after upstream failure',
      15_000,
    )
    const failedGeneration = failedProjection.studio.latestGeneration
    assert.ok(failedGeneration?.error?.message, 'failed generation should carry a sanitized upstream error')
    const failedItem = replyItemFor(failedProjection, failedGeneration)
    assert.ok(!String(failedItem?.body ?? '').trim(), 'failed generation must not contain a fallback answer body')
    assert.ok(!JSON.stringify(failedProjection.items).includes(`${REMOTE_MODEL_NAME} 的回复：${q4}`))
    await page.locator('.conv-genbar').getByText(/生成失败/).first().waitFor({ state: 'visible' })
    await page.locator('.conv-reply-note').filter({ hasText: '生成失败' }).first().waitFor({ state: 'visible' })
    const failureText = await page.locator('#thread').innerText()
    assert.ok(!failureText.includes(`${REMOTE_MODEL_NAME} 的回复：${q4}`), 'failure UI must not show a fixture template reply')
    assert.ok(!FIXTURE_TEMPLATES.some((template) => failureText.includes(`${template}${q4}`)))
    assertNoSecret(JSON.stringify(failedProjection), 'failed conversation projection')

    // 12. Retry/regenerate recovers through the same real upstream/model.
    upstream.queueMode('normal')
    const regenerateButton = page.locator('.conv-genbar button[aria-label="重新生成"]')
    if ((await regenerateButton.count()) > 0) {
      await regenerateButton.first().waitFor({ state: 'visible' })
      await regenerateButton.first().click()
    } else {
      const fallback = page.getByRole('button', { name: /重新生成/ }).first()
      await fallback.waitFor({ state: 'visible' })
      await fallback.click()
    }
    await waitFor(() => upstream.state.chatRequests.length === 5, 'retry upstream chat request', 10_000)
    const req5 = upstream.state.chatRequests[4]
    assert.equal(req5.model, REMOTE_MODEL_ID, 'retry must use the real upstream model, not a fixture')
    assert.equal(req5.headers.authorization, undefined)
    const lastUser5 = [...req5.messages].reverse().find((entry) => entry.role === 'user')?.content
    assert.equal(lastUser5, q4, 'retry must resend the failed question')
    const expected5 = req5.reply
    assert.ok(expected5?.includes(req5.completionMarker))
    await page.locator('.conv-answer-body').filter({ hasText: req5.completionMarker }).waitFor({ state: 'visible' })
    const recoveredProjection = await waitFor(
      async () => {
        const projection = await readProjection(api, conversationId)
        return projection.studio.latestGeneration?.state === 'completed' ? projection : null
      },
      'recovered generation after retry',
      15_000,
    )
    const recoveredGeneration = recoveredProjection.studio.latestGeneration
    assert.notEqual(recoveredGeneration.id, failedGeneration.id)
    assert.equal(recoveredGeneration.retryOf, failedGeneration.id)
    const recoveredItem = replyItemFor(recoveredProjection, recoveredGeneration)
    assert.equal(recoveredItem?.body, expected5)
    assert.ok(!FIXTURE_TEMPLATES.some((template) => recoveredItem?.body?.includes(template)))
    await page.waitForFunction(() => document.querySelector('.conv-genbar')?.textContent?.includes('已完成'))

    // Final reload: recovered real answer and stopped partial text both persist.
    const chatCountBeforeFinalReload = upstream.state.chatRequests.length
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.locator('#doc').waitFor({ state: 'visible' })
    await page.locator('.conv-answer-body').filter({ hasText: req5.completionMarker }).waitFor({ state: 'visible' })
    await page.locator('.conv-answer-body').filter({ hasText: req3.partial }).waitFor({ state: 'visible' })
    await sleep(450)
    assert.equal(
      upstream.state.chatRequests.length,
      chatCountBeforeFinalReload,
      'final reload must restore persisted state without calling upstream again',
    )

    // 13. No secret leakage: fictional env key must never reach upstream headers,
    //     browser UI/storage, API projections, backend logs or the temp SQLite DB.
    for (const record of [...upstream.state.modelRequests, ...upstream.state.chatRequests]) {
      const headerText = JSON.stringify(record.headers)
      assert.equal(record.headers.authorization, undefined, `${record.path} must not receive Authorization`)
      assertNoSecret(headerText, `upstream headers for ${record.path}`)
    }
    for (const record of upstream.state.chatRequests) {
      assertNoSecret(JSON.stringify(record.messages), 'upstream chat messages')
    }
    const apiDump = []
    for (const path of [
      '/studio/providers',
      '/studio/models',
      '/studio/targets?limit=100',
      `/conversations/${conversationId}`,
      '/conversations?limit=20',
    ]) {
      const reply = await api('GET', path)
      assert.ok(reply.ok, `read API ${path} for secret scan`)
      const serialized = JSON.stringify(reply.body)
      assertNoSecret(serialized, `API ${path}`)
      apiDump.push(serialized)
    }
    const uiDump = await page.evaluate(() => ({
      text: document.body.innerText,
      html: document.documentElement.outerHTML,
      localStorage: JSON.stringify(window.localStorage),
      sessionStorage: JSON.stringify(window.sessionStorage),
    }))
    assertNoSecret(uiDump.text, 'visible UI text')
    assertNoSecret(uiDump.html, 'UI DOM')
    assertNoSecret(uiDump.localStorage, 'localStorage')
    assertNoSecret(uiDump.sessionStorage, 'sessionStorage')

    // In portable mode, close through the real titlebar IPC first and let the
    // app stop its own bundled backend; only then scan the flushed log/DB files.
    if (appMode) {
      await closePortableApp({ page, runtime })
    }

    const logText = readFileSync(server.logs, 'utf8')
    assertNoSecret(logText, 'backend log file')
    const dbFiles = walkFiles(server.dataDir)
    assert.ok(dbFiles.some((file) => /relay\.db$/i.test(file)), 'SQLite database should exist')
    for (const file of dbFiles) {
      const content = readFileSync(file).toString('latin1')
      assertNoSecret(content, `data file ${relative(root, file)}`)
    }
    assert.ok(!logText.includes(FICTIONAL_TEST_KEY))
    assert.ok(!apiDump.some((text) => text.includes(FICTIONAL_TEST_KEY)))

    assert.deepEqual(pageErrors, [], `page errors: ${pageErrors.join('\n')}`)
    assert.deepEqual(consoleErrors, [], `console errors: ${consoleErrors.join('\n')}`)
    assert.deepEqual(httpErrors, [], `unexpected HTTP errors: ${httpErrors.join('\n')}`)

    console.log(
      'STUDIO PROVIDER INTEGRATION PASS',
      JSON.stringify({
        mode: appMode ? 'portable-app' : 'browser',
        providerId: provider.id,
        modelId: imported.model.id,
        conversationId,
        chatRequests: upstream.state.chatRequests.map((entry) => ({
          mode: entry.mode,
          model: entry.model,
          completed: entry.completed,
          aborted: entry.aborted,
        })),
        root,
        ...(appMode
          ? {
              debugPort: runtime.info.debugPort,
              portableData: runtime.dataDir,
              portableLogs: runtime.logs,
            }
          : {}),
      }),
    )
  } catch (error) {
    console.error('[studio-provider-e2e] failure:', error)
    if (page) {
      try {
        const screenshotDir = process.env.RELAY_TEST_ROOT || tmpdir()
        mkdirSync(screenshotDir, { recursive: true })
        const screenshotPath = join(screenshotDir, 'studio-provider-failure.png')
        await page.screenshot({ path: screenshotPath, fullPage: true })
        console.error(`[studio-provider-e2e] failure screenshot: ${screenshotPath}`)
        console.error(`[studio-provider-e2e] page url: ${page.url()}`)
        const threadText = await page.locator('#thread').innerText().catch(() => '')
        if (threadText) {
          console.error(`[studio-provider-e2e] timeline text (tail):\n${threadText.slice(-1_500)}`)
        }
      } catch {
        // ignore diagnostics failure
      }
    }
    if (server?.logs) {
      try {
        const logText = readFileSync(server.logs, 'utf8')
        console.error(`[studio-provider-e2e] backend log tail (${server.logs}):\n${logText.slice(-4_000)}`)
      } catch {
        // ignore diagnostics failure
      }
    }
    if (appMode && runtime?.stderr) {
      console.error(`[studio-provider-e2e] portable stderr tail:\n${runtime.stderr.slice(-2_000)}`)
    }
    throw error
  } finally {
    if (appMode) {
      await cleanupOwnPortableProcesses(runtime).catch(() => {})
      await browser?.close().catch(() => {})
      await upstream?.close().catch(() => {})
    } else {
      await context?.close().catch(() => {})
      await browser?.close().catch(() => {})
      await upstream?.close().catch(() => {})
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
