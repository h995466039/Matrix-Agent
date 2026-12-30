// The HTTP and browser suites use the shipped server, not a developer's running app.
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import {
  appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const repoRoot = fileURLToPath(new URL('../../../', import.meta.url))
const isWindows = process.platform === 'win32'
const webDir = join(repoRoot, 'frontend/dist')

export function ensureBackend() {
  const entry = process.env.RELAY_SERVER_ENTRY
    ? resolve(process.env.RELAY_SERVER_ENTRY)
    : join(repoRoot, 'backend/dist/server.js')
  for (const file of [entry, join(webDir, 'index.html')]) {
    if (!existsSync(file)) throw new Error(`Missing ${file}. Run npm run build before acceptance.`)
  }
  return entry
}

export function launchBrowser(headed) {
  const require = createRequire(new URL('../../../frontend/package.json', import.meta.url))
  const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright')
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined
  const channel = executablePath ? undefined : process.env.PLAYWRIGHT_CHANNEL || undefined
  return chromium.launch({ headless: !headed, executablePath, channel })
}

// RELAY_TEST_ROOT is a parent, never a directory we reuse or recursively delete.
function scratchParent() {
  const parent = resolve(process.env.RELAY_TEST_ROOT || tmpdir())
  mkdirSync(parent, { recursive: true })
  return realpathSync.native(parent)
}

export function makeRoot(label = 'relay-ui') {
  return mkdtempSync(join(scratchParent(), `${label}-`))
}

export function removeRoot(root) {
  if (dirname(root) !== scratchParent() || !/^relay-ui-[A-Za-z0-9]{6}$/.test(basename(root)) ||
      realpathSync.native(root) !== root) {
    throw new Error(`Refusing to remove unexpected test root: ${root}`)
  }
  rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 })
}

// Do not inherit RELAY_DB_PATH, real engine profiles, Git hooks/signing config,
// provider tokens, Git worktree overrides or command overrides from the caller.
export function isolatedEnv(root) {
  const home = join(root, 'home')
  const temp = join(root, 'tmp')
  mkdirSync(home, { recursive: true })
  mkdirSync(temp, { recursive: true })
  const osEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(PATH|PATHEXT|SystemRoot|SystemDrive|WINDIR|ComSpec|LANG|LC_ALL)$/i.test(key)))
  return {
    ...osEnv,
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
    XDG_CONFIG_HOME: join(home, '.config'),
    TMPDIR: temp,
    TMP: temp,
    TEMP: temp,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CEILING_DIRECTORIES: dirname(root),
  }
}

/** Seed a fresh real repo, including local identity for backend checkpoint commits. */
export function makeRepo(root, name, fixture) {
  if (!/^[\w.-]+$/.test(name) || name === '.' || name === '..') throw new Error(`Invalid test repo: ${name}`)
  const repo = join(root, 'repos', name)
  if (existsSync(join(repo, '.git'))) return repo
  mkdirSync(repo, { recursive: true })
  const env = isolatedEnv(root)
  const git = (...args) => execFileSync('git', args, { cwd: repo, env, stdio: 'pipe' })
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 'Relay Test')
  git('config', 'user.email', 'relay-test@example.test')
  if (fixture) cpSync(fixture, repo, { recursive: true })
  else writeFileSync(join(repo, 'README.md'), `# ${name}\n`)
  git('add', '.')
  git('commit', '-q', '-m', 'initial')
  return realpathSync.native(repo)
}

// Only write wrappers under this case's scratch root, never next to fixtures.
export function fakeCommands(root) {
  const binDir = join(root, 'bin')
  mkdirSync(binDir, { recursive: true })
  const commands = {}
  for (const harness of ['PI', 'DSH', 'OPENCODE']) {
    const name = `fake-${harness.toLowerCase()}`
    const script = join(repoRoot, 'tests/harness', `${name}.mjs`)
    const wrapper = join(binDir, name + (isWindows ? '.cmd' : '.mjs'))
    const contents = isWindows
      ? `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`
      : `#!/usr/bin/env node\nimport ${JSON.stringify(pathToFileURL(script).href)}\n`
    writeFileSync(wrapper, contents, { mode: 0o755 })
    commands[`RELAY_${harness}_COMMAND`] = wrapper
  }
  return commands
}

function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolvePort(port))
    })
  })
}

export async function startRelay({ root, token = '', logFile, coordinator = false, fakeHarnesses = true, demoCatalog = true, jointRunner, mediator }) {
  const entry = ensureBackend()
  const dataDir = join(root, 'data')
  const worktrees = join(dataDir, 'worktrees')
  mkdirSync(worktrees, { recursive: true })
  const port = await freePort()
  const logs = logFile ?? join(root, 'relay.log')
  writeFileSync(logs, '')
  const child = spawn(process.execPath, [entry], {
    cwd: repoRoot,
    detached: !isWindows,
    env: {
      ...(fakeHarnesses ? isolatedEnv(root) : process.env),
      ...(fakeHarnesses ? { MATRIX_STUDIO_LAYA_AUTOINSTALL: '0' } : {}),
      RELAY_HOST: '127.0.0.1',
      RELAY_PORT: String(port),
      RELAY_DATA_DIR: dataDir,
      RELAY_WORKTREES_ROOT: worktrees,
      RELAY_ALLOWED_WORKTREE_ROOTS: worktrees,
      RELAY_WEB_DIR: webDir,
      RELAY_PROBE_ON_START: 'false',
      ...(jointRunner ? { RELAY_INTEGRATION_RUNNER: jointRunner } : {}),
      ...(mediator ? { RELAY_MEDIATOR_COMMAND: mediator } : {}),
      RELAY_PROBE_INTERVAL_SEC: '0',
      RELAY_COORDINATOR: coordinator ? 'on' : 'off',
      RELAY_AUTH_TOKEN: token,
      RELAY_STUDIO_DEMO_CATALOG: demoCatalog ? '1' : '0',
      ...(fakeHarnesses ? fakeCommands(root) : {}),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const collect = chunk => appendFileSync(logs, chunk)
  child.stdout.on('data', collect)
  child.stderr.on('data', collect)
  let spawnError
  child.once('error', error => { spawnError = error })
  const baseUrl = `http://127.0.0.1:${port}`
  const server = { child, baseUrl, apiUrl: `${baseUrl}/api/v1`, dataDir, worktrees, logs, token }
  const api = apiFactory(server)
  try {
    await waitFor(async () => {
      if (spawnError) throw spawnError
      if (child.exitCode !== null || child.signalCode) throw new Error(`Backend exited during startup: ${logs}`)
      const reply = await api('GET', '/config').catch(() => null)
      if (!reply) return false
      // Even in a port race, never run mutations against someone else's server.
      if (reply.data?.config?.worktreeRoot !== worktrees) throw new Error(`Unexpected backend at ${baseUrl}: ${logs}`)
      return true
    }, `isolated backend (${logs})`, 20_000)
    return server
  } catch (error) {
    await stopRelay(child)
    throw error
  }
}

export async function stopRelay(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode || child.killed) return
  const closed = new Promise(resolveClose => child.once('close', resolveClose))
  if (isWindows) {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
  } else {
    try { process.kill(-child.pid, 'SIGTERM') } catch { child.kill('SIGTERM') }
  }
  const force = setTimeout(() => child.kill('SIGKILL'), 3_000)
  try { await closed } finally { clearTimeout(force) }
}

export function apiFactory(server) {
  let writeSequence = 0
  return async function api(method, path, body) {
    const write = method !== 'GET' && method !== 'HEAD'
    const response = await fetch(`${server.apiUrl}${path}`, {
      method,
      headers: {
        accept: 'application/json',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(write ? { 'idempotency-key': `harness-${process.pid}-${++writeSequence}` } : {}),
        ...(server.token ? { authorization: `Bearer ${server.token}` } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    const text = await response.text()
    let payload
    try { payload = JSON.parse(text) } catch { payload = text }
    return { status: response.status, ok: payload?.ok === true, body: payload, data: payload?.data }
  }
}

export function ok(reply, what) {
  if (!reply.ok) throw new Error(`${what}: ${JSON.stringify(reply.body)?.slice(0, 400)}`)
  return reply.data
}

export async function waitFor(predicate, what, timeoutMs = 30_000, intervalMs = 150) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const result = await predicate()
    if (result) return result
    await new Promise(resolveSleep => setTimeout(resolveSleep, intervalMs))
  }
  throw new Error(`Timed out waiting for ${what}`)
}

export async function waitRun(api, id, state) {
  return waitFor(async () => {
    const run = ok(await api('GET', `/runs/${id}`), `run ${id}`).run
    if (run.state === state) return run
    if (['failed', 'canceled'].includes(run.state)) {
      throw new Error(`${id} ${run.state}: ${run.result?.summary}`)
    }
    return null
  }, `run ${id} in ${state}`)
}
