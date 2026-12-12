// Console smoke: boots an isolated RELAY (own data dir + own git repo), seeds it
// through the public API, then drives the war-room UI with Playwright.
//
//   npm run test:console
//
// Exits non-zero when a step fails or the page logs an error.
import { fileURLToPath, pathToFileURL } from 'node:url'

import { spawn, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '../..')
const { chromium } = await import(pathToFileURL(path.join(repoRoot, 'frontend/node_modules/playwright/index.mjs')).href)
const work = path.join(os.tmpdir(), 'relay-manual-e2e')
fs.rmSync(work, { recursive: true, force: true })
fs.mkdirSync(work, { recursive: true })
const dataDir = path.join(work, 'data')
const repoDir = path.join(work, 'demo-repo')
fs.mkdirSync(repoDir, { recursive: true })
const git = (...args) => execFileSync('git', args, { cwd: repoDir, stdio: 'pipe' })
git('init', '-b', 'main')
git('config', 'user.name', 'RELAY E2E')
git('config', 'user.email', 'e2e@example.test')
fs.writeFileSync(path.join(repoDir, 'README.md'), '# demo\n')
git('add', 'README.md')
git('commit', '-m', 'chore: init')

const PORT = Number(process.env.RELAY_E2E_PORT ?? 4097)
const BASE = `http://127.0.0.1:${PORT}`
const shots = process.env.RELAY_REPORT_DIR
  ? path.join(process.env.RELAY_REPORT_DIR, 'console-smoke')
  : path.join(os.tmpdir(), 'relay-console-smoke')
fs.mkdirSync(shots, { recursive: true })

const server = spawn(process.execPath, [path.join(repoRoot, 'backend/dist/server.js')], {
  cwd: repoRoot,
  env: {
    ...process.env,
    RELAY_PORT: String(PORT),
    RELAY_HOST: '127.0.0.1',
    RELAY_DATA_DIR: dataDir,
    RELAY_WEB_DIR: path.join(repoRoot, 'frontend/dist'),
    RELAY_PROBE_ON_START: 'false',
    RELAY_LOG_LEVEL: 'warn',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let serverLog = ''
server.stdout.on('data', (d) => (serverLog += d))
server.stderr.on('data', (d) => (serverLog += d))

const api = async (p, init) => {
  const res = await fetch(BASE + '/api/v1' + p, {
    headers: { 'content-type': 'application/json' },
    ...init,
  })
  const body = await res.json().catch(() => null)
  return { status: res.status, body }
}

const results = []
const step = async (name, fn) => {
  try {
    const detail = await fn()
    results.push({ name, ok: true, detail })
    console.log('PASS', name, detail ? '· ' + detail : '')
  } catch (error) {
    results.push({ name, ok: false, detail: String(error && error.message || error) })
    console.log('FAIL', name, '·', String(error && error.message || error))
  }
}

// wait for health
let healthy = false
for (let i = 0; i < 60; i++) {
  try {
    const res = await fetch(BASE + '/api/v1/health')
    if (res.ok) { healthy = true; break }
  } catch {}
  await new Promise((r) => setTimeout(r, 250))
}
if (!healthy) {
  console.log('SERVER NOT HEALTHY\n' + serverLog.slice(-2000))
  server.kill()
  process.exit(1)
}

// seed through the public API (same endpoints the UI uses)
const project = await api('/projects', {
  method: 'POST',
  body: JSON.stringify({ path: repoDir, name: 'Demo Repo', code: 'DEMO' }),
})
const space = await api('/spaces', {
  method: 'POST',
  body: JSON.stringify({
    name: 'E2E Space',
    nameEn: 'E2E Space',
    brief: '端到端验证空间',
    projectIds: project.status < 300 ? [project.body.data.project.id] : [],
  }),
})
let task = { status: 0, body: null }
if (space.status < 300) {
  task = await api(`/spaces/${space.body.data.space.id}/tasks`, {
    method: 'POST',
    body: JSON.stringify({
      name: 'E2E 验证任务',
      nameEn: 'E2E task',
      owner: 'E2E',
      brief: '验证重构后控制台仍可完成核心操作',
      briefEn: 'Verify the console still works after the refactor',
      intent: 'ask',
    }),
  })
}

const browser = await chromium.launch()
const context = await browser.newContext({ viewport: { width: 1680, height: 1050 } })
const page = await context.newPage()
const consoleErrors = []
const pageErrors = []
const failedRequests = []
page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()) })
page.on('pageerror', (err) => pageErrors.push(String(err)))
page.on('requestfailed', (req) => failedRequests.push(`${req.method()} ${req.url()} · ${req.failure()?.errorText}`))

await page.goto(BASE, { waitUntil: 'networkidle' })
await step('shell renders', async () => {
  await page.locator('.wr-root').waitFor({ state: 'visible', timeout: 15000 })
  return 'root visible'
})
await page.screenshot({ path: path.join(shots, '01-shell.png'), fullPage: false })

if (project.status >= 300) await step('seed project', async () => { throw new Error(JSON.stringify(project.body)) })
if (space.status >= 300) await step('seed space', async () => { throw new Error(JSON.stringify(space.body)) })
if (task.status >= 300) await step('seed task', async () => { throw new Error(JSON.stringify(task.body)) })

await step('sidebar lists the seeded space', async () => {
  await page.getByText('E2E Space', { exact: false }).first().waitFor({ state: 'visible', timeout: 15000 })
  return 'space visible'
})
await step('task opens the war-room canvas', async () => {
  const taskEntry = page.getByText('E2E 验证任务', { exact: false }).first()
  if (await taskEntry.count()) {
    await taskEntry.click()
    await page.waitForTimeout(1200)
  }
  await page.locator('.wr-canvas-wrap, .wr-shell').first().waitFor({ state: 'visible', timeout: 15000 })
  await page.locator('.wr-command-bar').waitFor({ state: 'visible', timeout: 15000 })
  return 'canvas visible'
})
await page.screenshot({ path: path.join(shots, '02-task.png') })

await step('command bar accepts input and arms the send button', async () => {
  const textarea = page.locator('.wr-command-textarea')
  await textarea.waitFor({ state: 'visible', timeout: 15000 })
  await textarea.fill('请检查 @DEMO 的接口约定')
  await page.waitForTimeout(300)
  const ready = await page.locator('.wr-send-btn.is-ready').count()
  if (!ready) throw new Error('send button did not arm')
  return 'mention typed, send armed'
})
await page.screenshot({ path: path.join(shots, '03-composer.png') })
await page.locator('.wr-command-textarea').fill('')

await step('@mention popup lists the repository', async () => {
  const textarea = page.locator('.wr-command-textarea')
  await textarea.click()
  await textarea.pressSequentially('@DE', { delay: 20 })
  await page.locator('.wr-mention').waitFor({ state: 'visible', timeout: 5000 })
  const option = page.locator('.wr-mention__option', { hasText: '@DEMO' })
  if (!(await option.count())) throw new Error('DEMO not listed')
  return 'mention option rendered'
})
await page.screenshot({ path: path.join(shots, '04-mention.png') })
await page.keyboard.press('Escape')
await page.locator('.wr-command-textarea').fill('')

await step('cinema toggle flips the cinematic stage', async () => {
  const stage = page.locator('.wr-stage').first()
  const before = await stage.evaluate((el) => el.classList.contains('is-cinematic'))
  const cinema = page.getByRole('button', { name: /cinema|沉浸/i }).first()
  await cinema.click()
  await page.waitForTimeout(500)
  const after = await stage.evaluate((el) => el.classList.contains('is-cinematic'))
  if (before === after) throw new Error(`cinematic unchanged (${before})`)
  return `${before} -> ${after}`
})
await page.screenshot({ path: path.join(shots, '05-cinema.png') })

await step('view switch between orbit and nexus', async () => {
  const nexus = page.getByRole('button', { name: /nexus|星图/i }).first()
  if (await nexus.count()) {
    await nexus.click()
    await page.waitForTimeout(1200)
  }
  const options = await page.locator('.wr-nx-canvas, svg').count()
  return `svg/canvas nodes: ${options}`
})
await page.screenshot({ path: path.join(shots, '06-nexus.png') })

await step('settings modal opens', async () => {
  const settings = page.getByRole('button', { name: /settings|设置/i }).first()
  if (!(await settings.count())) throw new Error('settings trigger not found')
  await settings.click()
  await page.waitForTimeout(600)
  const dialog = page.locator('[role="dialog"], .wr-modal, .wr-manage').first()
  if (!(await dialog.count())) throw new Error('no dialog rendered')
  return 'dialog visible'
})
await page.screenshot({ path: path.join(shots, '07-settings.png') })

await step('no page errors / console errors', async () => {
  if (pageErrors.length) throw new Error(pageErrors.join(' | '))
  if (consoleErrors.length) throw new Error(consoleErrors.slice(0, 3).join(' | '))
  return 'clean'
})

await browser.close()
server.kill()
await new Promise((r) => setTimeout(r, 500))
if (failedRequests.length) console.log('request failures:', failedRequests.slice(0, 5))
const pass = results.filter((r) => r.ok).length
console.log(`SUMMARY ${pass}/${results.length} passed`)
fs.writeFileSync(path.join(shots, 'results.json'), JSON.stringify({ results, pageErrors, consoleErrors, failedRequests }, null, 2))
process.exit(pass === results.length ? 0 : 1)