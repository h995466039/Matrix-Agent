// Shared harness for the browser and external-API suites.
//
// It starts the real Node backend over a scratch SQLite database, scratch Git
// repositories and the fake harness CLIs. No in-process shortcuts are used
// here: the UI runner talks to the same HTTP surface a human operator would.
import { spawn, spawnSync, execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, writeFileSync, chmodSync, readFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const here = dirname(fileURLToPath(import.meta.url))
export const repoRoot = resolve(here, '../../..')

const isWindows = process.platform === 'win32'

export function fixture(relative) {
  return join(repoRoot, relative)
}

/** Prefer an explicit browser, then a system Chrome/Edge, then Playwright's. */
export function systemChromium() {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE) {
    return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE
  }
  const candidates = isWindows
    ? [
        process.env.PROGRAMFILES && join(process.env.PROGRAMFILES, 'Google/Chrome/Application/chrome.exe'),
        process.env['PROGRAMFILES(X86)'] &&
          join(process.env['PROGRAMFILES(X86)'], 'Google/Chrome/Application/chrome.exe'),
        process.env.PROGRAMFILES && join(process.env.PROGRAMFILES, 'Microsoft/Edge/Application/msedge.exe'),
        process.env['PROGRAMFILES(X86)'] &&
          join(process.env['PROGRAMFILES(X86)'], 'Microsoft/Edge/Application/msedge.exe'),
      ]
    : process.platform === 'darwin'
      ? [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
          '/Applications/Chromium.app/Contents/MacOS/Chromium',
        ]
      : [
          '/usr/bin/google-chrome',
          '/usr/bin/google-chrome-stable',
          '/usr/bin/chromium',
          '/usr/bin/chromium-browser',
          '/usr/bin/microsoft-edge',
        ]
  return candidates.filter(Boolean).find((path) => existsSync(path))
}

export function loadPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_MODULE,
    join(repoRoot, 'frontend/node_modules/playwright'),
    'playwright',
  ].filter(Boolean)
  for (const candidate of candidates) {
    try {
      return require(candidate)
    } catch {
      // Try the next resolution path.
    }
  }
  throw new Error(
    'Playwright is not installed. Run `npm --prefix frontend install` and `npx playwright install chromium`.',
  )
}

export function ensureBackend() {
  const explicit = process.env.RELAY_SERVER_ENTRY
  if (explicit) {
    if (!existsSync(explicit)) {
      throw new Error(`RELAY_SERVER_ENTRY does not exist: ${explicit}`)
    }
    return explicit
  }
  const entry = join(repoRoot, 'backend', 'dist', 'server.js')
  const webDir = join(repoRoot, 'frontend', 'dist')
  if (existsSync(entry) && existsSync(webDir)) return entry
  if (!existsSync(webDir)) {
    const webBuild = spawnSync('npm', ['--prefix', 'frontend', 'run', 'build'], {
      cwd: repoRoot,
      stdio: 'inherit',
      shell: isWindows,
    })
    if (webBuild.status !== 0) throw new Error('frontend build failed')
  }
  if (!existsSync(entry)) {
    const build = spawnSync('npm', ['--prefix', 'backend', 'run', 'build'], {
      cwd: repoRoot,
      stdio: 'inherit',
      shell: isWindows,
    })
    if (build.status !== 0) throw new Error('backend build failed')
  }
  if (!existsSync(entry)) {
    throw new Error(`backend build did not produce ${entry}`)
  }
  return entry
}

export function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      server.close(() => resolvePort(address.port))
    })
  })
}

export function makeRoot(label = 'relay-ui') {
  const base = process.env.RELAY_TEST_ROOT ?? join(process.env.TEMP ?? process.env.TMP ?? '/tmp', label)
  mkdirSync(base, { recursive: true })
  return base
}

function git(repo, args) {
  execFileSync('git', ['-C', repo, ...args], {
    stdio: 'ignore',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Relay UI Test',
      GIT_AUTHOR_EMAIL: 'relay-ui@local',
      GIT_COMMITTER_NAME: 'Relay UI Test',
      GIT_COMMITTER_EMAIL: 'relay-ui@local',
    },
  })
}

/** Create a Git repository with one commit. Reuses an existing repo. */
export function makeRepo(root, name) {
  const repo = join(root, 'repos', name)
  mkdirSync(repo, { recursive: true })
  if (!existsSync(join(repo, '.git'))) {
    git(repo, ['init', '-q', '-b', 'main'])
    writeFileSync(join(repo, 'README.md'), `# ${name}\n`, 'utf8')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-q', '-m', 'initial'])
  }
  return repo
}

/** Write platform-specific CLI wrappers so the runtime can spawn the fakes. */
function fakeCommands(root) {
  const harnessDir = fixture('tests/harness')
  const binDir = join(root, 'bin')
  mkdirSync(binDir, { recursive: true })
  const commands = {}
  for (const [harness, script] of [
    ['PI', 'fake-pi.mjs'],
    ['DSH', 'fake-dsh.mjs'],
    ['OPENCODE', 'fake-opencode.mjs'],
  ]) {
    if (isWindows) {
      const wrapper = join(binDir, `fake-${harness.toLowerCase()}.cmd`)
      writeFileSync(
        wrapper,
        `@echo off\r\nnode "${join(harnessDir, script)}" %*\r\n`,
        'utf8',
      )
      commands[`RELAY_${harness}_COMMAND`] = wrapper
    } else {
      const wrapper = join(binDir, `fake-${harness.toLowerCase()}.sh`)
      writeFileSync(
        wrapper,
        `#!/bin/sh\nexec "${process.execPath}" "${join(harnessDir, script)}" "$@"\n`,
        'utf8',
      )
      chmodSync(wrapper, 0o755)
      commands[`RELAY_${harness}_COMMAND`] = wrapper
    }
  }
  return commands
}

export async function startRelay({
  root,
  token = '',
  dataDir,
  port,
  logFile,
  fakeHarnesses = true,
} = {}) {
  const entry = ensureBackend()
  const scratch = root ?? makeRoot()
  const resolvedData = dataDir ?? join(scratch, `data-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
  const worktrees = join(resolvedData, 'worktrees')
  mkdirSync(resolvedData, { recursive: true })
  mkdirSync(worktrees, { recursive: true })
  const resolvedPort = port ?? (await freePort())
  const logs = logFile ?? join(scratch, `relay-${resolvedPort}.log`)
  const out = []
  const child = spawn(process.execPath, [entry], {
    cwd: repoRoot,
    detached: !isWindows,
    env: {
      ...process.env,
      RELAY_HOST: '127.0.0.1',
      RELAY_PORT: String(resolvedPort),
      RELAY_DATA_DIR: resolvedData,
      RELAY_WORKTREES_ROOT: worktrees,
      RELAY_ALLOWED_WORKTREE_ROOTS: worktrees,
      RELAY_WEB_DIR: fixture('frontend/dist'),
      RELAY_PROBE_ON_START: 'false',
      RELAY_COORDINATOR: 'off',
      RELAY_AUTH_TOKEN: token,
      ...(fakeHarnesses ? fakeCommands(scratch) : {}),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const collect = (chunk) => {
    out.push(String(chunk))
    if (out.length > 4000) out.splice(0, out.length - 4000)
    writeFileSync(logs, out.join(''), 'utf8')
  }
  child.stdout.on('data', collect)
  child.stderr.on('data', collect)
  const baseUrl = `http://127.0.0.1:${resolvedPort}`
  const deadline = Date.now() + 20_000
  let lastError = null
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${baseUrl}/api/v1/health`, {
        headers: token ? { authorization: `Bearer ${token}` } : {},
      })
      if (response.ok) {
        return {
          child,
          baseUrl,
          apiUrl: `${baseUrl}/api/v1`,
          dataDir: resolvedData,
          worktrees,
          logs,
          token,
          stop: () => stopRelay(child),
        }
      }
      lastError = new Error(`health HTTP ${response.status}`)
    } catch (error) {
      lastError = error
    }
    await new Promise((resolveSleep) => setTimeout(resolveSleep, 150))
  }
  await stopRelay(child)
  throw new Error(`relay did not become healthy: ${lastError}\n${out.join('').slice(-4000)}`)
}

export function stopRelay(child) {
  if (!child || child.exitCode !== null || child.killed) return Promise.resolve()
  return new Promise((resolveStop) => {
    const done = () => resolveStop()
    child.once('exit', done)
    if (isWindows) {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
    } else {
      try {
        process.kill(-child.pid, 'SIGTERM')
      } catch {
        child.kill('SIGTERM')
      }
    }
    setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        // Already gone.
      }
      resolveStop()
    }, 3000)
  })
}

export function apiFactory(server) {
  return async function api(method, path, body) {
    const response = await fetch(`${server.apiUrl}${path}`, {
      method,
      headers: {
        accept: 'application/json',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(server.token ? { authorization: `Bearer ${server.token}` } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    const text = await response.text()
    let payload = null
    try {
      payload = JSON.parse(text)
    } catch {
      payload = text
    }
    return { status: response.status, ok: payload?.ok === true, body: payload, data: payload?.data }
  }
}

export function ok(reply, what) {
  if (!reply.ok) throw new Error(`${what}: ${JSON.stringify(reply.body)?.slice(0, 400)}`)
  return reply.data
}

export async function waitFor(predicate, what, timeoutMs = 30_000, intervalMs = 150) {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    last = await predicate()
    if (last) return last
    await new Promise((resolveSleep) => setTimeout(resolveSleep, intervalMs))
  }
  throw new Error(`timed out waiting for ${what}`)
}

export async function waitRun(api, runId, states, timeoutMs = 30_000) {
  const wanted = Array.isArray(states) ? states : [states]
  return waitFor(
    async () => {
      const run = ok(await api('GET', `/runs/${runId}`), `run ${runId}`).run
      return wanted.includes(run.state) ? run : null
    },
    `run ${runId} in ${wanted.join('|')}`,
    timeoutMs,
  )
}

export function outbox(value) {
  return `RELAY_OUTBOX_JSON: ${Buffer.from(JSON.stringify(value), 'utf8').toString('base64')}`
}

export function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
}

export { existsSync, readFileSync, join, resolve, pathToFileURL }
