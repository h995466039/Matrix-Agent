import { chromium } from 'file:///F:/Project/MatrixRelay/frontend/node_modules/playwright/index.mjs'
import { createRelayApp } from '../backend/dist/app.js'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const PORT = 4091
const BASE = `http://127.0.0.1:${PORT}`
const root = fs.mkdtempSync(path.join('F:/temp/opencode/', 'relay-e2e-'))
const shots = path.join('F:/temp/opencode/warroom-e2e')
fs.mkdirSync(shots, { recursive: true })

function repo(name) {
  const dir = path.join(root, 'repos', name.toLowerCase())
  fs.mkdirSync(dir, { recursive: true })
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' })
  git('init', '-b', 'main')
  git('config', 'user.name', 'RELAY E2E')
  git('config', 'user.email', 'relay-e2e@example.test')
  fs.writeFileSync(path.join(dir, 'README.md'), `# ${name}\n`)
  git('add', 'README.md')
  git('commit', '-m', 'chore: initial commit')
  return fs.realpathSync.native(dir)
}

const fixtures = path.resolve('backend/test/fixtures')
function fixtureCommand(name) {
  const mjs = path.join(fixtures, `${name}.mjs`)
  if (process.platform !== 'win32') {
    fs.chmodSync(mjs, 0o755)
    return mjs
  }
  const cmd = path.join(fixtures, `${name}.cmd`)
  fs.writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${mjs}" %*\r\n`)
  return cmd
}

async function api(url, init) {
  const response = await fetch(`${BASE}${url}`, {
    ...init,
    headers: {
      'content-type': 'application/json',
      ...(init?.headers ?? {}),
    },
  })
  const body = await response.json()
  if (!response.ok || body.ok === false) {
    throw new Error(`${url} -> ${response.status}: ${JSON.stringify(body)}`)
  }
  return body.data
}

async function sleep(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(fn, label, timeout = 30_000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const result = await fn()
    if (result) return result
    await sleep(200)
  }
  throw new Error(`Timed out: ${label}`)
}

async function findMission(briefPrefix) {
  return waitFor(async () => {
    const bootstrap = await api('/api/v1/bootstrap')
    return bootstrap.missions.find((mission) => mission.brief.startsWith(briefPrefix))
  }, `mission ${briefPrefix}`)
}

async function snapshot(missionId) {
  return api(`/api/v1/missions/${missionId}/collaboration`)
}

const instance = await createRelayApp({
  dataDir: path.join(root, 'data'),
  host: '127.0.0.1',
  port: PORT,
  probeOnStart: false,
  probeIntervalSec: 0,
  probeTimeoutMs: 5_000,
  coordinatorEnabled: false,
  logger: false,
  commandOverrides: {
    PI: fixtureCommand('fake-pi'),
    DSH: fixtureCommand('fake-dsh'),
    OPENCODE: fixtureCommand('fake-opencode'),
  },
})
await instance.app.listen({ host: '127.0.0.1', port: PORT })
instance.services.config.replace({
  ...instance.services.config.get(),
  answerMode: 'local',
})

const browser = await chromium.launch()
const page = await browser.newPage({ viewport: { width: 1500, height: 940 } })
const pageErrors = []
page.on('pageerror', (error) => pageErrors.push(String(error)))
page.on('console', (message) => {
  if (message.type() === 'error') pageErrors.push(message.text())
})

try {
  const apiProject = await api('/api/v1/projects', {
    method: 'POST',
    body: JSON.stringify({
      code: 'API',
      name: 'API Service',
      path: repo('API'),
      allowedHarnesses: ['PI'],
      autoCrossReview: false,
    }),
  })
  const webProject = await api('/api/v1/projects', {
    method: 'POST',
    body: JSON.stringify({
      code: 'WEB',
      name: 'Web Client',
      path: repo('WEB'),
      allowedHarnesses: ['PI'],
      autoCrossReview: false,
    }),
  })
  const space = await api('/api/v1/spaces', {
    method: 'POST',
    body: JSON.stringify({
      name: 'E2E 协作空间',
      brief: 'Playwright end-to-end mission control checks.',
      projectIds: [apiProject.project.id, webProject.project.id],
    }),
  })

  await page.goto(`${BASE}/?t=${Date.now()}`, { waitUntil: 'networkidle' })
  await page.waitForTimeout(900)
  console.log('1. app loaded', await page.locator('.wr-stage').count())

  // --- Ask intent: two repositories answer without scanning code -------------
  const askBrief = '请每个仓库回复我一句 halo，不要读代码'
  await page.locator('.wr-intent-chip', { hasText: '问答' }).click()
  await page.locator('.wr-command-textarea').fill(askBrief)
  await page.keyboard.press('Enter')
  const askMission = await findMission(askBrief)
  await waitFor(async () => {
    const snap = await snapshot(askMission.id)
    return snap.mission.phase === 'completed'
  }, 'ask mission completed')
  const askSnap = await snapshot(askMission.id)
  if (askSnap.mission.intent !== 'ask') throw new Error('ask intent not persisted')
  if (askSnap.turns.some((run) => run.turnKind === 'analysis')) {
    throw new Error('ask mission unexpectedly created analysis turns')
  }
  if (askSnap.turns.some((run) => run.worktree)) {
    throw new Error('ask mission unexpectedly created a worktree')
  }
  if (askSnap.messages.filter((message) => /halo —/.test(message.body)).length < 2) {
    throw new Error('expected two halo replies')
  }
  console.log('2. ask intent completed without analysis/worktree; replies:', askSnap.messages.filter((message) => /halo —/.test(message.body)).length)
  await page.locator('.wr-action-bar button', { hasText: /收齐回复/ }).click()
  await waitFor(async () => {
    const text = await page.locator('.wr-drawer').innerText()
    return (text.match(/halo —/g) ?? []).length >= 2
  }, 'drawer replies')
  await page.waitForTimeout(300)
  const messageText = await page.locator('.wr-drawer').innerText()
  if ((messageText.match(/halo —/g) ?? []).length < 2) {
    throw new Error('message drawer did not show both halo replies')
  }
  await page.locator('.wr-drawer__body').evaluate((element) => {
    element.scrollTop = element.scrollHeight
  })
  await page.waitForTimeout(600)
  await page.screenshot({ path: path.join(shots, 'ask-intent.png') })
  await page.keyboard.press('Escape')
  await page.waitForTimeout(300)

  // --- Single repository conversation ---------------------------------------
  await page.keyboard.press('/')
  await page.waitForTimeout(250)
  await page.locator('.wr-nx-command input').fill('/focus API')
  await page.keyboard.press('Enter')
  await page.waitForTimeout(600)
  await page.locator('.wr-nx-inspector button', { hasText: /单独对话/ }).click()
  await page.waitForTimeout(500)
  const beforeChat = await snapshot(askMission.id)
  const webThread = beforeChat.threads.find((thread) => thread.projectCode === 'WEB')
  const webMessagesBefore = beforeChat.messages.filter(
    (message) => message.threadId === webThread.id,
  ).length
  await page.locator('.wr-drawer input').fill('你好，单独回答一句')
  await page.locator('.wr-drawer form button[type="submit"]').click()
  await waitFor(async () => {
    const text = await page.locator('.wr-drawer').innerText()
    return /halo —/.test(text)
  }, 'repo chat reply')
  const afterChat = await snapshot(askMission.id)
  const webMessagesAfter = afterChat.messages.filter(
    (message) => message.threadId === webThread.id,
  ).length
  if (webMessagesAfter !== webMessagesBefore) {
    throw new Error('repository chat leaked into another thread')
  }
  console.log('3. repository chat replied in its own thread')
  await page.screenshot({ path: path.join(shots, 'repo-chat.png') })
  await page.keyboard.press('Escape')
  await page.waitForTimeout(300)
  const inspectorClose = page.locator('.wr-nx-inspector .wr-icon-btn').first()
  if (await inspectorClose.count()) {
    await inspectorClose.click()
    await page.waitForTimeout(300)
  }

  // --- Cinematic mode --------------------------------------------------------
  await page.keyboard.press('/')
  await page.waitForTimeout(250)
  await page.locator('.wr-nx-command input').fill('/fit')
  await page.keyboard.press('Enter')
  await page.waitForTimeout(700)
  await page.locator('.wr-cinema-toggle').click()
  await page.waitForTimeout(500)
  if ((await page.locator('.wr-stage.is-cinematic').count()) !== 1) {
    throw new Error('cinematic class did not apply')
  }
  if ((await page.locator('.wr-hud-signal').count()) !== 1) {
    throw new Error('cinematic HUD signal missing')
  }
  console.log('4. cinematic mode enabled')
  await page.waitForTimeout(1500)
  await page.screenshot({ path: path.join(shots, 'cinematic.png') })

  // --- Research intent: read-only and no plan --------------------------------
  const researchBrief = '调研订单链路，只读，不要写代码'
  await page.locator('.wr-action-bar button', { hasText: /新任务/ }).click()
  await page.waitForTimeout(300)
  await page.locator('.wr-intent-chip', { hasText: '调研' }).click()
  await page.locator('.wr-command-textarea').fill(researchBrief)
  await page.keyboard.press('Enter')
  const researchMission = await findMission(researchBrief)
  await waitFor(async () => {
    const snap = await snapshot(researchMission.id)
    return snap.mission.phase === 'completed' && snap.mission.analysis.state === 'complete'
  }, 'research mission completed')
  const researchSnap = await snapshot(researchMission.id)
  if (researchSnap.plan) throw new Error('research mission created a plan')
  if (researchSnap.turns.some((run) => ['work', 'align'].includes(run.turnKind))) {
    throw new Error('research mission entered implementation/alignment')
  }
  console.log('5. research intent stopped after read-only analysis')
  await page.screenshot({ path: path.join(shots, 'research.png') })

  // --- Build intent: coordinator action approves and starts implementation ---
  const buildBrief = '实现订单健康检查接口并补测试'
  await page.locator('.wr-action-bar button', { hasText: /新任务/ }).click()
  await page.waitForTimeout(300)
  await page.locator('.wr-intent-chip', { hasText: '开发' }).click()
  await page.locator('.wr-command-textarea').fill(buildBrief)
  await page.keyboard.press('Enter')
  const buildMission = await findMission(buildBrief)
  await page
    .locator('.wr-action-bar button')
    .filter({ hasText: /确认方案并开工|开始并发干活/ })
    .first()
    .waitFor({ timeout: 30_000 })
  console.log('6. build intent exposed coordinator approve/start action')
  await page.screenshot({ path: path.join(shots, 'build-actions.png') })
  await page
    .locator('.wr-action-bar button')
    .filter({ hasText: /确认方案并开工|开始并发干活/ })
    .first()
    .click()
  await waitFor(async () => {
    const snap = await snapshot(buildMission.id)
    return snap.actionLog.some(
      (entry) =>
        ['approve_plan', 'start_implementation'].includes(entry.kind) &&
        entry.status === 'completed',
    )
  }, 'build action logged')
  const buildSnap = await snapshot(buildMission.id)
  console.log('7. build action executed:', buildSnap.actionLog.map((entry) => `${entry.kind}:${entry.status}`).join(', '))

  console.log(JSON.stringify({ pageErrors }, null, 2))
  if (pageErrors.length > 0) throw new Error('page errors detected')
  console.log('E2E PASS')
} finally {
  await page.close().catch(() => undefined)
  await browser.close().catch(() => undefined)
  await instance.close().catch(() => undefined)
  if (!process.env.RELAY_E2E_KEEP) {
    await new Promise((resolve) => setTimeout(resolve, 300))
    try {
      fs.rmSync(root, {
        recursive: true,
        force: true,
        maxRetries: 6,
        retryDelay: 250,
      })
    } catch (error) {
      console.warn('Could not remove e2e data:', root, error.message)
    }
  } else {
    console.log('kept e2e data at', root)
  }
}
