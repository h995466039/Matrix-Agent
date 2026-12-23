// One acceptance runner for CI, the root scripts and focused frontend smokes.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { cases as scenarios } from '../scenarios/cases.mjs'
import {
  apiFactory, ensureBackend, isolatedEnv, launchBrowser, makeRepo, makeRoot,
  removeRoot, repoRoot, startRelay, stopRelay,
} from './lib/harness.mjs'

async function checkAuth({ server }) {
  const health = await fetch(`${server.apiUrl}/health`)
  assert.equal(health.status, 200, 'health stays public')
  const anonymous = await fetch(`${server.apiUrl}/bootstrap`)
  assert.equal(anonymous.status, 401, 'bootstrap requires a token')
  assert.equal((await anonymous.json()).error.code, 'UNAUTHORIZED')
  const authorized = await fetch(`${server.apiUrl}/bootstrap`, {
    headers: { authorization: `Bearer ${server.token}` },
  })
  assert.equal(authorized.status, 200, 'bearer token authorizes bootstrap')
  const stream = await fetch(`${server.apiUrl}/events/stream`)
  await stream.body?.cancel()
  assert.equal(stream.status, 401, 'stream requires a token')
}

async function runScenario({ item, server, root, reportDir }) {
  const child = spawn(process.execPath, ['tests/scenarios/driver.mjs', '--http', server.baseUrl], {
    cwd: repoRoot,
    env: {
      ...isolatedEnv(root),
      RELAY_CASES: `^${item.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`,
      RELAY_TEST_ROOT: root,
      RELAY_REPORT_DIR: join(reportDir, 'driver'),
    },
    stdio: 'inherit',
  })
  const [status, signal] = await once(child, 'close')
  assert.equal(status, 0, `${item.id} driver exited with ${signal || status}`)
}

async function runBrowser(ctx, browser) {
  const { server, result, item, reportDir } = ctx
  const context = await browser.newContext({
    baseURL: server.baseUrl, viewport: { width: 1360, height: 840 }, reducedMotion: 'reduce',
  })
  // These legacy workbench cases assume "/" opens the station workspace; in V5
  // the conversation page owns "/" and the station workspace lives at "#/now".
  await context.addInitScript(() => {
    if (location.protocol.startsWith('http') && !location.hash) {
      history.replaceState(null, '', `${location.pathname}${location.search}#/now`)
    }
  })
  const page = await context.newPage()
  page.setDefaultTimeout(15_000)
  result.pageErrors = []
  result.httpErrors = []
  page.on('pageerror', error => result.pageErrors.push(String(error)))
  page.on('console', message => {
    // HTTP failures are checked below, including intentional 401/503 responses.
    if (message.type() === 'error' && !/Failed to load resource/i.test(message.text())) {
      result.pageErrors.push(message.text())
    }
  })
  page.on('response', response => {
    if (response.status() < 400) return
    const url = new URL(response.url())
    const failure = `${response.request().method()} ${url.pathname} ${response.status()}`
    if (!item.expectedHttpError?.test(failure)) result.httpErrors.push(failure)
  })
  try {
    await item.run({ ...ctx, page, baseUrl: server.baseUrl })
    assert.deepEqual(result.pageErrors, [], 'unexpected browser errors')
    assert.deepEqual(result.httpErrors, [], 'unexpected HTTP errors')
  } catch (error) {
    const path = join(reportDir, `ui-${item.id}.png`)
    await page.screenshot({ path, fullPage: true, timeout: 5_000 }).catch(() => {})
    throw error
  } finally {
    await context.close()
  }
}

export async function runAcceptance(suite) {
  const { values } = parseArgs({ options: {
    'api-only': { type: 'boolean' }, 'ui-only': { type: 'boolean' },
    filter: { type: 'string' }, headed: { type: 'boolean' }, keep: { type: 'boolean' },
  } })
  if (values['api-only'] && (suite || values['ui-only'])) throw new Error('Cannot combine API-only and UI-only')
  const filter = values.filter && new RegExp(values.filter)
  const selected = item => !filter || filter.test(item.id)
  const api = suite || values['ui-only'] ? [] : [
    ...scenarios.map(({ id }) => ({ id, run: runScenario })),
    { id: 'auth-token', authToken: 'relay-api-test-token', run: checkAuth },
  ].filter(selected)
  const ui = values['api-only'] ? [] : (await import('./cases.mjs')).cases
    .filter(item => (!suite || item.suite === suite) && selected(item))
  if (!api.length && !ui.length) throw new Error('No matching acceptance cases')

  const backend = ensureBackend()
  const reportDir = process.env.RELAY_REPORT_DIR
    ? resolve(process.env.RELAY_REPORT_DIR)
    : mkdtempSync(join(tmpdir(), 'relay-ui-reports-'))
  mkdirSync(reportDir, { recursive: true })
  const scratch = makeRoot()
  const report = { backend, root: scratch, startedAt: new Date().toISOString(), api: [], ui: [] }
  let browser
  let server
  const shutdown = async () => {
    await Promise.all([stopRelay(server?.child), browser?.close()])
    if (values.keep) console.log(`kept: ${scratch}`)
    else removeRoot(scratch)
  }
  const interrupt = () => { void shutdown().finally(() => process.exit(130)) }
  process.once('SIGINT', interrupt)
  process.once('SIGTERM', interrupt)

  async function runCase(kind, item) {
    const label = `${kind}/${item.id}`
    console.log(`RUN  ${label}`)
    const result = { id: item.id, passed: false }
    report[kind].push(result)
    const step = name => {
      result.step = name
      console.log(`     ${label}/${name}`)
    }
    // Short names leave room for nested Git worktrees on Windows.
    const root = join(scratch, `${kind}-${report[kind].length}`)
    try {
      server = await startRelay({
        root, token: item.authToken, coordinator: item.coordinator,
        jointRunner: item.jointRunner,
        mediator: item.mediator,
        logFile: join(reportDir, `relay-${kind}-${item.id}.log`),
      })
      const ctx = {
        item, server, root, reportDir, result, step, api: apiFactory(server),
        harness: { repo: (name, fixture) => makeRepo(root, name, fixture) },
      }
      if (kind === 'api') await item.run(ctx)
      else {
        browser ??= await launchBrowser(values.headed)
        await runBrowser(ctx, browser)
      }
      result.passed = true
      console.log(`PASS ${label}`)
    } catch (error) {
      result.error = String(error?.stack ?? error)
      console.error(`FAIL ${label}\n${result.error}`)
    } finally {
      await stopRelay(server?.child)
      server = undefined
    }
  }

  try {
    for (const item of api) await runCase('api', item)
    for (const item of ui) await runCase('ui', item)
  } finally {
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', interrupt)
    const apiPassed = report.api.filter(item => item.passed).length
    const uiPassed = report.ui.filter(item => item.passed).length
    const apiFailed = api.length - apiPassed
    const uiFailed = ui.length - uiPassed
    report.finishedAt = new Date().toISOString()
    report.summary = { apiPassed, apiFailed, uiPassed, uiFailed }
    const path = join(reportDir, 'summary.json')
    writeFileSync(path, JSON.stringify(report, null, 2))
    console.log(`\nSUMMARY api ${apiPassed} passed, ${apiFailed} failed · ui ${uiPassed} passed, ${uiFailed} failed`)
    console.log(`report: ${path}`)
    if (apiFailed || uiFailed) process.exitCode = 1
    await shutdown()
  }
}

if (import.meta.main) await runAcceptance()
