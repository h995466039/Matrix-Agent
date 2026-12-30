// Shared helpers for the v31 multi-agent collaboration E2E scripts.
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { createServer } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const FAKE_AGENT_SCRIPT = path.join(REPO_ROOT, 'tests', 'harness', 'v31-fake-agent.mjs')
const IS_WINDOWS = process.platform === 'win32'

export function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

export function makeTempRoot(label = 'relay-v31-e2e-') {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), label)))
}

export function removeTempRoot(root) {
  try {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 })
  } catch {
    // best effort cleanup
  }
}

export function makeRepo(root, name) {
  const repo = path.join(root, 'repos', name)
  fs.mkdirSync(repo, { recursive: true })
  const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe', windowsHide: true })
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 'Relay E2E')
  git('config', 'user.email', 'relay-e2e@example.test')
  fs.writeFileSync(path.join(repo, 'README.md'), `# ${name}\n`, 'utf8')
  git('add', '.')
  git('commit', '-q', '-m', 'initial')
  return fs.realpathSync.native(repo)
}

function isolatedEnv(root) {
  const home = path.join(root, 'home')
  const temp = path.join(root, 'tmp')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(temp, { recursive: true })
  fs.mkdirSync(path.join(home, 'AppData', 'Roaming'), { recursive: true })
  fs.mkdirSync(path.join(home, 'AppData', 'Local'), { recursive: true })
  fs.mkdirSync(path.join(home, '.config'), { recursive: true })
  // Keep the real OS/browser environment (Chrome on Windows needs its normal
  // profile/system variables) but strip Relay/Matrix/test overrides and use
  // isolated HOME/TEMP so nothing touches the developer's app data.
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !/^(RELAY_|MATRIX_|E2E_|FAKE_|OPERATOR_TOKEN$|UNLISTED_API_KEY$)/i.test(key),
    ),
  )
  return {
    ...inherited,
    MATRIX_STUDIO_LAYA_AUTOINSTALL: '0',
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    TMPDIR: temp,
    TMP: temp,
    TEMP: temp,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
  }
}

export function makeFakeAgentWrapper(root) {
  const binDir = path.join(root, 'bin')
  fs.mkdirSync(binDir, { recursive: true })
  if (IS_WINDOWS) {
    const wrapper = path.join(binDir, 'fake-agent.cmd')
    fs.writeFileSync(
      wrapper,
      `@echo off\r\n"${process.execPath}" "${FAKE_AGENT_SCRIPT}" %*\r\n`,
      'utf8',
    )
    return wrapper
  }
  const wrapper = path.join(binDir, 'fake-agent')
  fs.writeFileSync(
    wrapper,
    `#!/bin/sh\nexec "${process.execPath}" "${FAKE_AGENT_SCRIPT}" "$@"\n`,
    { mode: 0o755 },
  )
  return wrapper
}

export function findLocalBrowser() {
  const candidates = [
    process.env.MATRIX_BROWSER_EXECUTABLE,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean)
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? null
}

export async function startBackend({ root, env = {}, token = '' }) {
  const entry = path.join(REPO_ROOT, 'backend', 'dist', 'server.js')
  if (!fs.existsSync(entry)) {
    throw new Error('Missing backend/dist/server.js. Run `npm run build` before E2E.')
  }
  const dataDir = path.join(root, 'data')
  const worktrees = path.join(dataDir, 'worktrees')
  fs.mkdirSync(worktrees, { recursive: true })
  const port = await freePort()
  const logs = path.join(root, `relay-${Date.now()}.log`)
  fs.writeFileSync(logs, '')
  const child = spawn(process.execPath, [entry], {
    cwd: REPO_ROOT,
    env: {
      ...isolatedEnv(root),
      ...env,
      RELAY_HOST: '127.0.0.1',
      RELAY_PORT: String(port),
      RELAY_DATA_DIR: dataDir,
      RELAY_WORKTREES_ROOT: worktrees,
      RELAY_ALLOWED_WORKTREE_ROOTS: worktrees,
      RELAY_WEB_DIR: path.join(REPO_ROOT, 'frontend', 'dist'),
      RELAY_PROBE_ON_START: 'false',
      RELAY_PROBE_INTERVAL_SEC: '0',
      RELAY_COORDINATOR: 'off',
      RELAY_AUTH_TOKEN: token,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.on('data', (chunk) => fs.appendFileSync(logs, chunk))
  child.stderr.on('data', (chunk) => fs.appendFileSync(logs, chunk))
  const baseUrl = `http://127.0.0.1:${port}`
  const apiUrl = `${baseUrl}/api/v1`
  let spawnError = null
  child.once('error', (error) => {
    spawnError = error
  })
  const api = async (method, apiPath, body, extraHeaders = {}) => {
    const headers = {
      accept: 'application/json',
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(['POST', 'PATCH', 'PUT', 'DELETE'].includes(method.toUpperCase())
        ? { 'idempotency-key': `e2e-${method}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}` }
        : {}),
      ...extraHeaders,
    }
    const response = await fetch(`${apiUrl}${apiPath}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    const text = await response.text()
    let payload = null
    try {
      payload = text ? JSON.parse(text) : null
    } catch {
      payload = text
    }
    return { status: response.status, ok: response.ok && payload?.ok !== false, body: payload, data: payload?.data }
  }
  try {
    await waitFor(async () => {
      if (spawnError) throw spawnError
      if (child.exitCode !== null) throw new Error(`backend exited during startup (${logs})`)
      const reply = await api('GET', '/health').catch(() => null)
      return Boolean(reply && reply.status === 200)
    }, 'backend health', 20_000)
  } catch (error) {
    await stopBackend(child)
    throw new Error(`${error.message}; log tail: ${fs.readFileSync(logs, 'utf8').slice(-800)}`)
  }
  return {
    child,
    baseUrl,
    apiUrl,
    dataDir,
    logs,
    token,
    api,
    stop: () => stopBackend(child),
  }
}

export async function stopBackend(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode) return
  const closed = new Promise((resolve) => child.once('close', resolve))
  if (IS_WINDOWS) {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
  } else {
    try {
      process.kill(-child.pid, 'SIGTERM')
    } catch {
      child.kill('SIGTERM')
    }
  }
  const timer = setTimeout(() => child.kill('SIGKILL'), 3000)
  try {
    await closed
  } finally {
    clearTimeout(timer)
  }
}

export async function waitFor(predicate, what, timeoutMs = 15_000, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    last = await predicate()
    if (last) return last
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  throw new Error(`Timed out waiting for ${what}${last === undefined ? '' : ` (last=${JSON.stringify(last).slice(0, 300)})`}`)
}

export function expectOk(reply, what) {
  if (!reply.ok || reply.status >= 400) {
    throw new Error(
      `${what} failed: HTTP ${reply.status} ${JSON.stringify(reply.body ?? reply.data ?? null).slice(0, 600)}`,
    )
  }
  return reply.data
}

export function expectError(reply, expectedStatus, expectedCode, what) {
  if (reply.status !== expectedStatus || (expectedCode && reply.body?.error?.code !== expectedCode)) {
    throw new Error(
      `${what}: expected HTTP ${expectedStatus}${expectedCode ? ` ${expectedCode}` : ''}, got HTTP ${reply.status} ${JSON.stringify(reply.body).slice(0, 600)}`,
    )
  }
  return reply.body?.error ?? null
}
