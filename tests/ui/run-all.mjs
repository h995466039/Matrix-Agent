// External API + browser acceptance suite for RELAY.
//
//   node tests/ui/run-all.mjs              # API cases + UI cases
//   node tests/ui/run-all.mjs --api-only   # spawned binary, HTTP only
//   node tests/ui/run-all.mjs --ui-only    # Playwright console only
//   node tests/ui/run-all.mjs --filter runs
//   node tests/ui/run-all.mjs --headed     # show the browser
//
// Every case gets a fresh `relay` process, a fresh SQLite database and a fresh
// Git-worktree root. The API phase runs the shared scenario specification
// (`tests/scenarios/cases.mjs`) against the spawned binary; the UI phase drives
// the same console a human operator uses.
import { strict as assert } from 'node:assert'
import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ensureBackend,
  makeRepo,
  makeRoot,
  startRelay,
  stopRelay,
  apiFactory,
  ok,
  loadPlaywright,
  systemChromium,
  fixture,
} from './lib/harness.mjs'
import { cases as scenarioCases } from '../scenarios/cases.mjs'
import { cases as uiCases } from './cases.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '../..')
const args = process.argv.slice(2)
const flag = (name) => args.includes(name)
const value = (name) => {
  const index = args.indexOf(name)
  return index >= 0 ? args[index + 1] : undefined
}

const filter = value('--filter') ? new RegExp(value('--filter')) : null
const apiOnly = flag('--api-only')
const uiOnly = flag('--ui-only')
const headed = flag('--headed')
const keep = flag('--keep')
const reportDir =
  process.env.RELAY_REPORT_DIR ?? join(process.env.TEMP ?? process.env.TMP ?? '/tmp', 'relay-ui-reports')

mkdirSync(reportDir, { recursive: true })
const root = makeRoot()
const entry = ensureBackend()
const report = { backend: entry, root, startedAt: new Date().toISOString(), api: [], ui: [] }

let activeServer = null
let activeBrowser = null
const shutdown = async () => {
  await stopRelay(activeServer?.child)
  await activeBrowser?.close().catch(() => {})
  activeServer = null
  activeBrowser = null
}
process.on('SIGINT', () => {
  void shutdown().finally(() => process.exit(130))
})
process.on('SIGTERM', () => {
  void shutdown().finally(() => process.exit(143))
})

function selected(id) {
  return !filter || filter.test(id)
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

async function runScenario(id) {
  const server = await startRelay({ root, logFile: join(reportDir, `relay-${id}.log`) })
  activeServer = server
  const label = `api/${id}`
  console.log(`RUN  ${label}`)
  const child = spawn(
    process.execPath,
    [fixture('tests/scenarios/driver.mjs'), '--http', server.baseUrl, fixture('tests/scenarios')],
    {
      cwd: repoRoot,
      env: {
        ...process.env,
        RELAY_CASES: `^${escapeRegExp(id)}$`,
        RELAY_TEST_ROOT: root,
        RELAY_REPORT_DIR: join(reportDir, 'driver'),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => {
    const text = String(chunk)
    stdout += text
    for (const line of text.split(/\r?\n/)) if (line) console.log(`     ${line}`)
  })
  child.stderr.on('data', (chunk) => {
    stderr += String(chunk)
  })
  const status = await new Promise((resolveStatus) => child.on('exit', resolveStatus))
  await stopRelay(server.child)
  activeServer = null
  // Node can exit non-zero while tearing down an aborted SSE stream after it
  // has already printed the authoritative summary.
  const passed = /SUMMARY\s+\d+ passed, 0 failed/.test(stdout)
  const entry = { id, status, passed }
  report.api.push(entry)
  if (!passed) {
    console.log(`FAIL ${label}`)
    if (stderr.trim()) console.log(stderr.trim().split(/\r?\n/).slice(-20).join('\n'))
    if (!keep) {
      // Keep the server log next to the report for post-mortem.
    }
  } else {
    console.log(`PASS ${label}`)
  }
}

async function runAuthCase() {
  const id = 'auth-token'
  const label = `api/${id}`
  console.log(`RUN  ${label}`)
  const token = 'relay-api-test-token'
  const server = await startRelay({
    root,
    token,
    logFile: join(reportDir, `relay-${id}.log`),
  })
  activeServer = server
  let passed = true
  try {
    const health = await fetch(`${server.apiUrl}/health`)
    assert.equal(health.status, 200, 'health stays public')
    const anonymous = await fetch(`${server.apiUrl}/bootstrap`)
    assert.equal(anonymous.status, 401, 'bootstrap requires a token')
    const anonymousBody = await anonymous.json()
    assert.equal(anonymousBody.error.code, 'UNAUTHORIZED')
    const authorized = await fetch(`${server.apiUrl}/bootstrap`, {
      headers: { authorization: `Bearer ${token}` },
    })
    assert.equal(authorized.status, 200, 'bearer token authorizes bootstrap')
    const unauthorizedStream = await fetch(`${server.apiUrl}/events/stream`)
    assert.equal(unauthorizedStream.status, 401, 'stream requires a token')
    await unauthorizedStream.body?.cancel().catch(() => {})
  } catch (error) {
    passed = false
    console.log(`FAIL ${label}\n${String(error?.stack ?? error)}`)
  } finally {
    await stopRelay(server.child)
    activeServer = null
  }
  report.api.push({ id, passed })
  if (passed) console.log(`PASS ${label}`)
}

async function runApiPhase() {
  const selectedCases = scenarioCases.filter((item) => selected(item.id))
  const withAuth = selected('auth-token')
  if (selectedCases.length === 0 && !withAuth) return
  console.log(`\n== API scenarios (${selectedCases.length + (withAuth ? 1 : 0)}) ==`)
  for (const item of selectedCases) {
    await runScenario(item.id)
  }
  if (withAuth) await runAuthCase()
}

async function runUiCase(item) {
  const label = `ui/${item.id}`
  console.log(`RUN  ${label}`)
  const authToken = item.authToken ?? ''
  const server = await startRelay({
    root,
    token: authToken,
    logFile: join(reportDir, `relay-ui-${item.id}.log`),
  })
  activeServer = server
  const { chromium } = loadPlaywright()
  if (!activeBrowser) {
    const executablePath = systemChromium()
    activeBrowser = await chromium.launch({
      headless: !headed,
      ...(executablePath ? { executablePath } : {}),
    })
  }
  const context = await activeBrowser.newContext({
    baseURL: server.baseUrl,
    viewport: { width: 1680, height: 1150 },
  })
  await context.addInitScript(
    ({ token }) => {
      try {
        window.localStorage.setItem('relay.locale', 'en')
        // Seed the auth token only the first time this tab loads, so a case can
        // remove it and assert the console surfaces an unauthorized backend.
        if (token && !window.sessionStorage.getItem('relay.ui.tokenSeeded')) {
          window.localStorage.setItem('relay.token', token)
          window.sessionStorage.setItem('relay.ui.tokenSeeded', '1')
        }
      } catch {
        // Storage may be unavailable in a locked-down browser.
      }
    },
    { token: authToken },
  )
  const page = await context.newPage()
  const pageErrors = []
  const httpErrors = []
  page.on('response', async (response) => {
    if (!response.url().includes('/api/v1/') || response.status() < 400) return
    let body = ''
    try {
      body = (await response.text()).slice(0, 500)
    } catch {
      // Body may already be consumed.
    }
    httpErrors.push(`${response.request().method()} ${response.url()} -> ${response.status()} ${body}`)
  })
  page.on('pageerror', (error) => pageErrors.push(String(error)))
  page.on('console', (message) => {
    if (message.type() === 'error' && !/Failed to load resource/i.test(message.text())) {
      pageErrors.push(message.text())
    }
  })
  const state = { token: authToken }
  const ctx = {
    page,
    server,
    baseUrl: server.baseUrl,
    api: apiFactory(server),
    harness: { repo: (name) => makeRepo(root, name) },
    state,
  }
  let passed = true
  let failedStep = null
  try {
    for (const step of item.steps) {
      const started = Date.now()
      try {
        await step.fn(ctx)
        console.log(`     PASS ${item.id}/${step.id} (${Date.now() - started}ms)`)
      } catch (error) {
        passed = false
        failedStep = step.id
        const screenshot = join(reportDir, `ui-${item.id}-${step.id}.png`)
        await page.screenshot({ path: screenshot, fullPage: true }).catch(() => {})
        console.log(`FAIL ${label}/${step.id}\n${String(error?.stack ?? error)}`)
        if (httpErrors.length) console.log(`     http errors:\n${httpErrors.join('\n')}`)
        console.log(`     screenshot: ${screenshot}`)
        break
      }
    }
    if (passed && pageErrors.length > 0) {
      passed = false
      console.log(`FAIL ${label}/browser-errors\n${pageErrors.join('\n')}`)
    }
  } finally {
    await context.close().catch(() => {})
    await stopRelay(server.child)
    activeServer = null
  }
  report.ui.push({ id: item.id, passed, failedStep, pageErrors, httpErrors })
  if (passed) console.log(`PASS ${label}`)
}

async function runUiPhase() {
  const selectedCases = uiCases.filter((item) => selected(item.id))
  if (selectedCases.length === 0) return
  console.log(`\n== Browser cases (${selectedCases.length}) ==`)
  for (const item of selectedCases) {
    await runUiCase(item)
  }
  await activeBrowser?.close().catch(() => {})
  activeBrowser = null
}

try {
  if (!uiOnly) await runApiPhase()
  if (!apiOnly) await runUiPhase()
} finally {
  await shutdown()
  const apiPassed = report.api.filter((item) => item.passed).length
  const uiPassed = report.ui.filter((item) => item.passed).length
  const apiFailed = report.api.length - apiPassed
  const uiFailed = report.ui.length - uiPassed
  report.finishedAt = new Date().toISOString()
  report.summary = { apiPassed, apiFailed, uiPassed, uiFailed }
  writeFileSync(join(reportDir, 'summary.json'), JSON.stringify(report, null, 2), 'utf8')
  console.log(
    `\nSUMMARY api ${apiPassed} passed, ${apiFailed} failed · ui ${uiPassed} passed, ${uiFailed} failed`,
  )
  console.log(`report: ${join(reportDir, 'summary.json')}`)
  process.exitCode = apiFailed + uiFailed === 0 ? 0 : 1
}
