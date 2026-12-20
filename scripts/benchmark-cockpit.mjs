import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { ensureBackend, launchBrowser, makeRoot, removeRoot } from '../tests/ui/lib/harness.mjs'

const { values } = parseArgs({ options: { samples: { type: 'string', default: '30' } } })
const samples = Number(values.samples)
assert.ok(Number.isSafeInteger(samples) && samples > 0, '--samples must be a positive integer')
const dataset = { spaces: 20, active: 200, history: 1000 }
const viewport = { width: 1440, height: 900 }
const budgets = { warmStart: 2000, cachedSwitch: 150, eventToUI: 1000 }

function seed({ db, config, env }) {
  const capacity = config.harness('PI').maxConcurrency
  const now = Date.now()
  const stamp = new Date(now).toISOString()
  const historyPerTask = dataset.history / dataset.active
  const project = db.prepare(`INSERT INTO projects (
    id, code, name, name_en, path, branch, writer_lock, allowed_harnesses_json, worktree_root,
    last_commit, last_activity, created_at, updated_at
  ) VALUES (?, ?, ?, ?, ?, 'main', ?, '["PI"]', ?, 'abcdef0', ?, ?, ?)`)
  const space = db.prepare(`INSERT INTO spaces (id, code, name, name_en, project_ids_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`)
  const mission = db.prepare(`INSERT INTO missions (
    id, code, name, name_en, status, phase, owner, space_id, project_ids_json, created_at, updated_at
  ) VALUES (?, ?, ?, ?, ?, 'implementing', 'D10', ?, ?, ?, ?)`)
  const thread = db.prepare(`INSERT INTO mission_threads (
    id, mission_id, project_id, harness, state, agent_id, created_at, updated_at
  ) VALUES (?, ?, ?, 'PI', ?, 'AGT-ATLAS', ?, ?)`)
  const run = db.prepare(`INSERT INTO runs (
    id, mission_id, project_id, task_id, task, task_en, prompt, harness, state, phase, phase_en,
    branch, worktree, started_at, ended_at, base_commit, created_at, updated_at, thread_id, turn_index,
    turn_kind, turn_state, agent_id, agent_name, agent_accent, agent_icon
  ) VALUES (?, ?, ?, ?, ?, ?, 'Synthetic D10 turn', 'PI', ?, ?, ?, 'relay/d10', '', ?, ?, 'abcdef0',
    ?, ?, ?, ?, 'work', ?, 'AGT-ATLAS', 'Atlas', 'amber', 'layers')`)
  const event = db.prepare(`INSERT INTO run_events (id, run_id, time, kind, text, text_en)
    VALUES (?, ?, ?, 'state', ?, ?)`)
  db.transaction(() => {
    for (let index = 0; index < dataset.active; index++) {
      const scope = index % dataset.spaces
      const projectId = `PRJ-D10-${scope}`
      const spaceId = `SPC-D10-${scope}`
      const projects = JSON.stringify([projectId])
      const missionId = `MSN-D10-${index}`
      const threadId = `THR-D10-${index}`
      const name = `核对订单字段 ${index}`
      const running = index < capacity
      if (index < dataset.spaces) {
        const code = `API${scope}`
        project.run(projectId, code, code, code, join(env.dataDir, code), running ? `RUN-D10-${index}` : null,
          env.worktreesRoot, stamp, stamp, stamp)
        space.run(spaceId, spaceId, `订单空间 ${scope}`, `Orders ${scope}`, projects, stamp, stamp)
      }
      mission.run(missionId, missionId, name, name, running ? 'live' : 'queued', spaceId, projects, stamp, stamp)
      thread.run(threadId, missionId, projectId, running ? 'active' : 'idle', stamp, stamp)
      for (let turn = 0; turn <= historyPerTask; turn++) {
        const finished = turn < historyPerTask
        const runId = `RUN-D10-${index}${finished ? `-H${turn}` : ''}`
        const state = finished ? 'completed' : running ? 'running' : 'queued'
        const time = new Date(now - (historyPerTask - turn) * 60_000 - dataset.active + index).toISOString()
        run.run(runId, missionId, projectId, `TSK-D10-${index}`, name, name, state, state, state,
          time, finished ? time : null, time, time, threadId, turn + 1, state)
        event.run(`EV-${runId}`, runId, time, `Trace ${runId}`, `Trace ${runId}`)
      }
    }
  })
  assert.equal(db.prepare("SELECT COUNT(*) AS total FROM runs WHERE state = 'completed'").get().total, dataset.history)
}

async function afterPaint(page) {
  return page.evaluate(() => new Promise(resolve => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve(performance.now())))
  }))
}

async function openGraph(page) {
  const graph = page.getByRole('button', { name: /^(关系图|Graph)$/ })
  await graph.waitFor()
  if (await page.locator('.turn-node[data-turn]').count() === 0) await graph.click()
  await page.locator('.turn-node[data-turn]').first().waitFor()
}

async function actionableTurn(page) {
  await page.waitForFunction(() => {
    const card = document.querySelector('.turn-node[data-turn][aria-pressed="false"]:enabled')
    if (!card?.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false
    const rect = card.getBoundingClientRect()
    return card.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2))
  })
  return afterPaint(page)
}

async function switchTurn(page) {
  const next = page.locator('.turn-node[data-turn][aria-pressed="false"]').first()
  const runId = await next.getAttribute('data-turn')
  await next.evaluate(card => {
    card.addEventListener('click', event => { window.turnClickAt = event.timeStamp }, { capture: true, once: true })
  })
  await next.click()
  await page.waitForFunction(id => {
    const card = document.querySelector('.turn-node[aria-pressed="true"]')
    const fields = document.querySelectorAll('.turn-inspector dd')
    return card?.dataset.turn === id && [...fields].some(field => field.textContent === `${id} / 1`)
  }, runId)
  const elapsed = await afterPaint(page) - await page.evaluate(() => window.turnClickAt)
  assert.ok(Number.isFinite(elapsed) && elapsed > 0)
  return { runId, elapsed }
}

async function measure(browser, baseURL, services) {
  const context = await browser.newContext({ baseURL, viewport })
  const page = await context.newPage()
  page.setDefaultTimeout(10_000)
  const failures = []
  const detailRequests = []
  page.on('pageerror', error => failures.push(String(error)))
  page.on('response', response => {
    if (response.status() >= 400) failures.push(`${response.status()} ${response.url()}`)
  })
  page.on('request', request => {
    const path = new URL(request.url()).pathname
    if (/^\/api\/v1\/(runs(?:\/|$)|missions\/[^/]+\/(collaboration|messages))/.test(path)) detailRequests.push(path)
  })
  const [bootstrap, cockpit] = await Promise.all([
    page.waitForResponse('**/api/v1/bootstrap').then(response => response.json()),
    page.waitForResponse('**/api/v1/cockpit').then(response => response.json()),
    page.goto('/').then(async () => { await openGraph(page); return actionableTurn(page) }),
  ])
  assert.equal(bootstrap.data.spaces.length, dataset.spaces)
  assert.ok(bootstrap.data.runs.length <= 120 && bootstrap.data.runs.every(run => !run.events?.length))
  assert.equal(cockpit.data.coverage, 'complete')
  assert.equal(cockpit.data.runs.length, dataset.active)
  assert.ok(cockpit.data.runs.every(run => !run.id.includes('-H') && !run.events?.length))
  const times = { warmStart: [], cachedSwitch: [], eventToUI: [] }
  for (let index = 0; index < samples; index++) {
    await page.reload({ waitUntil: 'domcontentloaded' })
    await openGraph(page)
    times.warmStart.push(await actionableTurn(page))
  }
  let selected = await switchTurn(page)
  for (let index = 0; index < samples; index++) {
    selected = await switchTurn(page)
    times.cachedSwitch.push(selected.elapsed)
  }
  const turn = cockpit.data.runs.find(run => run.id === selected.runId)
  for (let index = 0; index <= samples; index++) {
    const name = `D10-${index}-Orders`
    const started = await page.evaluate(() => performance.now())
    services.spaces.update(turn.spaceId, { name, nameEn: name })
    await page.waitForFunction(marker => document.querySelector('.turn-inspector .turn-identity')?.innerText.includes(marker), name)
    const elapsed = await afterPaint(page) - started
    if (index > 0) times.eventToUI.push(elapsed)
  }
  assert.deepEqual(detailRequests, [], 'History must not be fetched until a turn record is opened')
  const verifyRecord = async (id, open) => {
    assert.ok(!bootstrap.data.runs.some(run => run.id === id), `${id} must be outside the bootstrap window`)
    const [detail] = await Promise.all([
      page.waitForResponse(`**/api/v1/runs/${id}`).then(response => response.json()),
      open(),
    ])
    assert.equal(detail.data.run.events.at(-1)?.id, `EV-${id}`)
    await page.locator('.wr-drawer').getByText(`Trace ${id}`, { exact: true }).waitFor()
  }
  await verifyRecord(turn.id, () => page.locator('.turn-inspector .desk-outlined').click())
  const historical = `${turn.id}-H0`
  await verifyRecord(historical, () => page.locator('.turn-picker').selectOption(historical))
  assert.deepEqual(failures, [])
  await context.close()
  return times
}

function summarize(values, budgetMs) {
  const sorted = values.toSorted((left, right) => left - right)
  const p95 = sorted[Math.ceil(0.95 * values.length) - 1]
  const round = value => Number(value.toFixed(2))
  return { budgetMs, p95Ms: round(p95), withinBudget: p95 <= budgetMs, samplesMs: values.map(round) }
}

ensureBackend()
const { createRelayApp } = await import('../backend/dist/app.js')
const root = makeRoot()
const disabled = join(root, 'no-cli')
let instance
let browser
try {
  instance = await createRelayApp({
    env: {}, dataDir: root, host: '127.0.0.1', port: 0, logger: false,
    probeOnStart: false, probeIntervalSec: 0, coordinatorEnabled: false,
    commandOverrides: { PI: disabled, DSH: disabled, OPENCODE: disabled },
  })
  await setImmediate()
  seed(instance.services)
  const baseURL = await instance.app.listen({ host: '127.0.0.1', port: 0 })
  browser = await launchBrowser(false)
  const times = await measure(browser, baseURL, instance.services)
  const metrics = Object.fromEntries(Object.entries(times).map(([key, durations]) => [key, summarize(durations, budgets[key])]))
  const withinBudget = Object.values(metrics).every(metric => metric.withinBudget)
  const report = {
    at: new Date().toISOString(), dataset, samples, historyOnDemand: true,
    status: samples < 30 ? 'SMOKE' : withinBudget ? 'PASS' : 'FAIL',
    measurement: {
      warmStart: 'Reload after one priming visit to a visible, enabled, hit-testable turn card',
      cachedSwitch: 'Click on a different preloaded turn to the selected card + matching inspector ID and attempt',
      eventToUI: 'Space update via backend service and space.updated SSE to new name in selected turn inspector',
      timing: 'Chromium performance clock, double animation frame after DOM check; nearest-rank P95',
    },
    machine: {
      os: `${os.platform()} ${os.release()} ${os.arch()}`, cpu: os.cpus()[0]?.model, logicalCores: os.cpus().length,
      memoryGiB: Math.round(os.totalmem() / 2 ** 30), node: process.version, chromium: browser.version(), viewport,
    },
    metrics,
  }
  const file = join(mkdtempSync(join(os.tmpdir(), 'relay-d10-')), 'summary.json')
  writeFileSync(file, JSON.stringify(report, null, 2))
  console.log(`D10 ${report.status} · ${samples} samples · ${JSON.stringify(dataset)} · history on demand`)
  console.log(JSON.stringify(report.machine))
  for (const [key, metric] of Object.entries(metrics)) {
    console.log(`${key} P95 ${metric.p95Ms}ms / ${metric.budgetMs}ms · ${metric.withinBudget ? 'within' : 'over'} budget`)
  }
  console.log(`report: ${file}`)
  if (report.status === 'FAIL') process.exitCode = 1
} finally {
  await browser?.close()
  await instance?.close()
  removeRoot(root)
}
