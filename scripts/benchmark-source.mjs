// Source-tag → right-panel original content benchmark (V4 §11.3).
// Measures the browser path from clicking a report source tag to the right
// panel showing its matched original content. Cold samples reload the task
// first; hot samples switch between already-loaded source tags on the same
// page (must stay within the 150 ms cached-target budget).
import { mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  apiFactory, ensureBackend, launchBrowser, makeRepo, makeRoot, ok, removeRoot,
  startRelay, stopRelay, waitFor,
} from '../tests/ui/lib/harness.mjs'

const samples = Number(process.env.BENCHMARK_SAMPLES ?? 30)
const viewport = { width: 1440, height: 900 }
const budgets = { coldMs: 1500, hotMs: 150 }

async function afterPaint(page) {
  return page.evaluate(() => new Promise(resolve => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve(performance.now())))
  }))
}

async function panelReady(page) {
  await page.waitForFunction(() => {
    const panel = document.querySelector('.pm-situation .relay-focus')
    return !!panel && (
      !!panel.querySelector('.relay-focus__source .journal-entry, .relay-line, .relay-quote')
    )
  })
}

function summarize(values, budgetMs) {
  const sorted = values.toSorted((left, right) => left - right)
  const p95 = sorted[Math.ceil(0.95 * values.length) - 1]
  const round = value => Number(value.toFixed(2))
  return { budgetMs, p95Ms: round(p95), withinBudget: p95 <= budgetMs, samplesMs: values.map(round) }
}

ensureBackend()
const root = makeRoot('relay-ui')
const reportDir = process.env.RELAY_BENCHMARK_REPORT_DIR ?? join(tmpdir(), 'relay-source-benchmark')
let browser
let child
try {
  const server = await startRelay({ root, coordinator: true })
  child = server.child
  const api = apiFactory(server)
  const make = async code => {
    const path = makeRepo(root, code.toLowerCase())
    return ok(await api('POST', '/projects', { code, name: `${code} benchmark`, path, allowedHarnesses: ['PI'], autoCrossReview: false }), 'project').project
  }
  const apiRepo = await make('API')
  const webRepo = await make('WEB')
  const space = ok(await api('POST', '/spaces', { name: '来源签基准空间', projectIds: [apiRepo.id, webRepo.id] }), 'space').space
  const mission = ok(await api('POST', `/spaces/${space.id}/tasks`, {
    name: 'CASE_DIRECT checkout', brief: 'CASE_DIRECT checkout', intent: 'build', managed: true, owner: 'Benchmark',
  }), 'task').mission

  browser = await launchBrowser(false)
  const context = await browser.newContext({ baseURL: server.baseUrl, viewport })
  const page = await context.newPage()
  page.setDefaultTimeout(30_000)
  const failures = []
  page.on('pageerror', error => failures.push(String(error)))
  await page.goto(`/#/missions?mission=${mission.id}`)
  const chat = page.getByRole('region', { name: '协调员主会话' })
  await chat.waitFor()
  const authorize = chat.getByRole('button', { name: '确认计划并托管执行', exact: true })
  await waitFor(async () => await authorize.isEnabled().catch(() => false), 'coordinator plan authorization', 45_000)
  await authorize.click()
  await page.locator('.pm-source-tags .relay-tag').first().waitFor({ timeout: 60_000 })
  await page.locator('.pm-situation .relay-focus').waitFor()
  await page.waitForFunction(() => document.querySelectorAll('.pm-source-tags .relay-tag').length >= 2, null, { timeout: 60_000 })

  const clickSource = async index => {
    const tags = page.locator('.pm-source-tags .relay-tag')
    const count = await tags.count()
    const tag = tags.nth(index % count)
    await tag.scrollIntoViewIfNeeded()
    await tag.evaluate(node => node.addEventListener('click', event => { window.sourceClickAt = event.timeStamp }, { capture: true, once: true }))
    await tag.click()
    await page.waitForFunction(() => !!document.querySelector('.pm-source-tags .relay-tag[aria-pressed="true"]'))
    await panelReady(page)
    const elapsed = await afterPaint(page) - await page.evaluate(() => window.sourceClickAt)
    if (!Number.isFinite(elapsed) || elapsed <= 0) throw new Error(`Invalid source measure: ${elapsed}`)
    return elapsed
  }

  // Cold: reload the task, then click the first source tag. Source records may
  // require the exact-record request; this includes that cold path.
  const cold = []
  for (let index = 0; index < samples; index++) {
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.locator('.pm-source-tags .relay-tag').first().waitFor({ timeout: 60_000 })
    await page.locator('.pm-situation .relay-focus').waitFor()
    cold.push(await clickSource(0))
  }
  // Hot: subsequent selections on the same page use already-loaded source
  // entries / cases and must not reload history for every reference.
  await page.waitForFunction(() => ![...document.querySelectorAll('.pm-source-tags .relay-tag')]
    .some(node => /^(查看依据|View source)/.test(node.textContent?.trim() ?? '')), null, { timeout: 20_000 }).catch(() => undefined)
  const hot = []
  for (let index = 0; index < samples; index++) {
    const tags = page.locator('.pm-source-tags .relay-tag')
    const count = await tags.count()
    if (count > 1) {
      let target = index % count
      for (let offset = 0; offset < count; offset++) {
        const candidate = (index + offset) % count
        if (await tags.nth(candidate).getAttribute('aria-pressed') !== 'true') { target = candidate; break }
      }
      hot.push(await clickSource(target))
    } else {
      const back = page.locator('.pm-situation').getByRole('button', { name: '回到引用处' })
      if (await back.count()) await back.click()
      await page.locator('.pm-situation .relay-focus').waitFor()
      hot.push(await clickSource(0))
    }
  }

  const report = {
    at: new Date().toISOString(),
    samples,
    budgetNote: 'Cold = reload + first source click (includes any needed original-record fetch); hot = cached source switch on one page, 150 ms budget.',
    cold: summarize(cold, budgets.coldMs),
    hot: summarize(hot, budgets.hotMs),
    failures,
    machine: { node: process.version, viewport },
    missionId: mission.id,
  }
  report.status = report.hot.withinBudget && !failures.length ? 'PASS' : 'FAIL'
  mkdirSync(reportDir, { recursive: true })
  const file = join(reportDir, 'source-tag-summary.json')
  writeFileSync(file, JSON.stringify(report, null, 2))
  console.log(`SOURCE ${report.status} · ${samples} samples · cold P95 ${report.cold.p95Ms}ms · hot P95 ${report.hot.p95Ms}ms / ${budgets.hotMs}ms`)
  console.log(`report: ${file}`)
  if (report.status === 'FAIL') process.exitCode = 1
  await context.close()
} finally {
  await browser?.close()
  if (child) await stopRelay(child)
  removeRoot(root)
}
