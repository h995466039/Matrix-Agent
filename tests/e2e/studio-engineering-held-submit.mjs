// Real-browser verification for an engineering conversation reopened in a clean
// browser: hold dispatch, submit the next task through the UI, capture the real
// POST body + accepted queue/turn, then withdraw it before any engine runs.
//
// No request interception/mocking and no cloud/model call is needed: dispatch is
// held before submit and the input is withdrawn before resuming dispatch.
//
// Run against any extracted/new package backend (random port recommended):
//   RELAY_BASE_URL=http://127.0.0.1:PORT \
//   RELAY_CONVERSATION_ID=CNV-... \
//   RELAY_PROJECT_A_CODE=TRIALA RELAY_PROJECT_B_CODE=TRIALB \
//   node tests/e2e/studio-engineering-held-submit.mjs
//
// Optional: RELAY_EVIDENCE_OUT=path.json RELAY_SHOT_DIR=dir
//           PLAYWRIGHT_CHROMIUM_EXECUTABLE=/path/to/chrome
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = fileURLToPath(new URL('../../', import.meta.url))
const baseUrl = (process.env.RELAY_BASE_URL || process.argv[2] || 'http://127.0.0.1:4080').replace(/\/+$/, '')
const conversationId = process.env.RELAY_CONVERSATION_ID || process.argv[3] || 'CNV-GCMS1L'
const projectACode = process.env.RELAY_PROJECT_A_CODE || 'TRIALA'
const projectBCode = process.env.RELAY_PROJECT_B_CODE || 'TRIALB'
const evidenceOut = process.env.RELAY_EVIDENCE_OUT
  ? resolve(process.env.RELAY_EVIDENCE_OUT)
  : join(repoRoot, 'studio-held-task-submit.json')
const shotDir = process.env.RELAY_SHOT_DIR ? resolve(process.env.RELAY_SHOT_DIR) : null
const promptBody = process.env.RELAY_TASK_BODY || `HELD-TASK-SCOPE-PROBE-${Date.now().toString(36).toUpperCase()}`
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function api(method, path, body) {
  const response = await fetch(`${baseUrl}/api/v1${path}`, {
    method,
    headers: {
      accept: 'application/json',
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  const text = await response.text()
  let payload
  try { payload = JSON.parse(text) } catch { payload = text }
  return { status: response.status, ok: response.ok, body: payload, data: payload?.data }
}
async function apiOk(method, path) {
  const result = await api(method, path)
  assert.ok(result.ok && result.body?.ok !== false, `${method} ${path} -> ${result.status} ${JSON.stringify(result.body).slice(0, 500)}`)
  return result.data
}
async function waitFor(fn, what, timeout = 20000, interval = 150) {
  const end = Date.now() + timeout
  let last
  while (Date.now() < end) {
    try {
      const value = await fn()
      if (value) return value
      last = value
    } catch (error) {
      last = error
    }
    await sleep(interval)
  }
  throw new Error(`Timed out waiting for ${what}: ${last instanceof Error ? last.message : JSON.stringify(last)}`)
}

const evidence = {
  baseUrl,
  conversationId,
  promptBody,
  expectedProjects: { [projectACode]: null, [projectBCode]: null },
  writes: [],
  steps: {},
}
const writeEvidence = () => {
  mkdirSync(dirname(evidenceOut), { recursive: true })
  writeFileSync(evidenceOut, JSON.stringify(evidence, null, 2))
}

try {
  const projectItems = (await apiOk('GET', '/projects')).items ?? []
  const projectA = projectItems.find((p) => p.code === projectACode)
  const projectB = projectItems.find((p) => p.code === projectBCode)
  assert.ok(projectA && projectB, `projects ${projectACode}/${projectBCode} not found`)
  evidence.expectedProjects[projectACode] = projectA.id
  evidence.expectedProjects[projectBCode] = projectB.id

  const before = await apiOk('GET', `/conversations/${conversationId}`)
  assert.ok(Array.isArray(before.members) && before.members.length >= 2, 'conversation should have both space members')
  assert.ok(before.members.some((m) => m.projectId === projectA.id))
  assert.ok(before.members.some((m) => m.projectId === projectB.id))
  const beforeAttemptIds = (before.attempts ?? []).map((a) => a.id)
  const beforeInputIds = (before.inputs ?? []).map((i) => i.id)
  evidence.steps.before = {
    state: before.conversation.state,
    revision: before.conversation.revision,
    memberCodes: before.members.map((m) => m.projectCode),
    attemptCount: beforeAttemptIds.length,
    activeHoldId: before.activeHoldId ?? null,
  }

  const require = createRequire(join(repoRoot, 'frontend', 'package.json'))
  const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright')
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
  })
  try {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      locale: 'zh-CN',
      reducedMotion: 'reduce',
    })
    const page = await context.newPage()
    page.setDefaultTimeout(25000)
    const pageErrors = []
    const consoleErrors = []
    const writes = []
    page.on('pageerror', (e) => pageErrors.push(String(e)))
    page.on('console', (m) => {
      if (m.type() === 'error' && !/Failed to load resource/i.test(m.text())) consoleErrors.push(m.text())
    })
    page.on('request', (req) => {
      const method = req.method()
      if (method === 'GET' || method === 'OPTIONS') return
      writes.push({
        method,
        path: new URL(req.url()).pathname,
        body: req.postData() ? (() => { try { return JSON.parse(req.postData()) } catch { return req.postData() } })() : null,
      })
    })

    // Clean browser context: no localStorage draft, recover only from projection.
    await page.goto(`${baseUrl}/#/conversations/${conversationId}`, { waitUntil: 'domcontentloaded' })
    await page.locator('#bar').waitFor({ state: 'visible' })
    await page.locator('#doc').waitFor({ state: 'visible' })
    await page.locator('#thread').waitFor({ state: 'visible' })
    await waitFor(async () => (await page.locator('.conv-recipient').first().getAttribute('aria-label'))?.includes('Pi'), 'restored Pi target')
    const restoredTarget = {
      aria: await page.locator('.conv-recipient').first().getAttribute('aria-label'),
      badgeSource: await page.locator('.conv-recipient .conv-source-badge').getAttribute('data-source'),
      bannerSource: await page.locator('.conv-source-banner').first().getAttribute('data-source'),
      bannerText: (await page.locator('.conv-source-banner').first().innerText()).trim(),
      modeText: (await page.locator('.conv-mode').first().innerText()).trim(),
      projectLabel: (await page.locator('.conv-repo-pick').innerText()).trim(),
    }
    assert.equal(restoredTarget.badgeSource, 'real')
    assert.equal(restoredTarget.bannerSource, 'real')
    assert.ok(restoredTarget.projectLabel.includes(projectACode))
    assert.ok(!restoredTarget.projectLabel.includes(projectBCode))

    // Actively hold subsequent dispatch through the real UI (星图 view controls).
    await page.locator('.conv-switch-btn').filter({ hasText: '星图' }).first().click()
    await page.locator('.ev-run-controls').first().waitFor({ state: 'visible' })
    await page.locator('.ev-run-controls').getByRole('button', { name: '暂缓后续', exact: true }).click()
    const held = await waitFor(async () => {
      const view = await apiOk('GET', `/conversations/${conversationId}`)
      return view.activeHoldId && view.conversation.state === 'paused' ? view : null
    }, 'dispatch hold persisted')
    evidence.steps.held = {
      state: held.conversation.state,
      activeHoldId: held.activeHoldId,
      dispatchControl: held.dispatchControl ?? null,
    }

    // Return to the conversation view and submit the next task through UI.
    await page.locator('.conv-switch-btn').filter({ hasText: '对话' }).first().click()
    await page.locator('#bottom').waitFor({ state: 'visible' })
    const composerBeforeSend = {
      aria: await page.locator('.conv-recipient').first().getAttribute('aria-label'),
      banner: (await page.locator('.conv-source-banner').first().innerText()).trim(),
      mode: (await page.locator('.conv-mode').first().innerText()).trim(),
      project: (await page.locator('.conv-repo-pick').innerText()).trim(),
    }
    assert.ok(composerBeforeSend.aria.includes('Pi'))
    assert.match(composerBeforeSend.mode, /只读调查/)
    assert.ok(composerBeforeSend.project.includes(projectACode) && !composerBeforeSend.project.includes(projectBCode))

    await page.locator('#message').fill(promptBody)
    const sendDisabled = await page.locator('.conv-sendbar .send').isDisabled()
    assert.equal(sendDisabled, false, 'send should be enabled while conversation is held/paused')
    const requestPromise = page.waitForRequest(
      (req) => req.method() === 'POST' && new URL(req.url()).pathname === `/api/v1/studio/conversations/${conversationId}/inputs`,
      { timeout: 15000 },
    )
    const responsePromise = page.waitForResponse(
      (res) => res.request().method() === 'POST' && new URL(res.url()).pathname === `/api/v1/studio/conversations/${conversationId}/inputs`,
      { timeout: 15000 },
    )
    await page.locator('.conv-sendbar .send').click()
    const postReq = await requestPromise
    const postRes = await responsePromise
    const postBody = postReq.postDataJSON()
    const postResponse = await postRes.json()
    assert.ok([200, 201, 202].includes(postRes.status()), `submit status ${postRes.status()}: ${JSON.stringify(postResponse).slice(0, 500)}`)
    const inputPayload = postBody.input
    assert.equal(inputPayload.body, promptBody)
    assert.equal(inputPayload.target?.kind, 'engine')
    assert.equal(inputPayload.target?.id, 'eng-pi')
    assert.equal(inputPayload.target?.version, 1)
    assert.ok(
      inputPayload.target?.modelId === undefined || inputPayload.target?.modelId === 'mdl-chat',
      `unexpected modelId in submitted target: ${JSON.stringify(inputPayload.target)}`,
    )
    assert.equal(inputPayload.route, 'task')
    assert.equal(inputPayload.intent, 'inspect')
    assert.deepEqual(inputPayload.projectIds, [projectA.id])
    assert.ok(!inputPayload.projectIds.includes(projectB.id), 'TRIALB must not be in submitted task scope')

    const receipt = postResponse.data?.receipt ?? null
    assert.ok(receipt?.inputId, 'studio task receipt with inputId expected')
    const receiptTarget =
      typeof receipt.target === 'string' ? receipt.target : `${receipt.target?.kind}:${receipt.target?.id}@${receipt.target?.version}`
    assert.equal(receiptTarget, 'engine:eng-pi@1')
    assert.deepEqual(receipt.projectIds, [projectA.id])
    assert.equal(receipt.intent, 'inspect')
    assert.equal(receipt.route, 'task')
    assert.equal(receipt.harness, 'PI')
    assert.ok(['accepted', 'queued'].includes(receipt.state), `unexpected receipt state ${receipt.state}`)

    // Backend projection must contain the accepted queued input and nested
    // engineering user_input item, with no new attempt/turn running under hold.
    const accepted = await waitFor(async () => {
      const view = await apiOk('GET', `/conversations/${conversationId}`)
      const input = (view.inputs ?? []).find((entry) => entry.body === promptBody)
      const item = (view.items ?? []).find(
        (entry) => entry.sourceType === 'user_input' && entry.body === promptBody,
      )
      return input && item ? { view, input, item } : null
    }, 'accepted input + user_input item visible')
    const acceptedInput = accepted.input
    const acceptedItem = accepted.item
    assert.ok(['accepted', 'queued'].includes(acceptedInput.state), `input state ${acceptedInput.state}`)
    assert.equal(acceptedInput.canEdit, true)
    assert.equal(acceptedInput.requestedAction, 'investigate')
    assert.deepEqual(acceptedItem.payload?.studio?.target, { kind: 'engine', id: 'eng-pi', version: 1 })
    assert.deepEqual(acceptedItem.payload?.studio?.projectIds, [projectA.id])
    assert.equal(acceptedItem.payload?.studio?.intent, 'inspect')
    assert.equal(acceptedItem.payload?.requestedAction, 'investigate')
    const afterSubmit = await apiOk('GET', `/conversations/${conversationId}`)
    const attemptIdsAfterSubmit = (afterSubmit.attempts ?? []).map((a) => a.id)
    assert.deepEqual(attemptIdsAfterSubmit, beforeAttemptIds, 'held task must not launch a new engine attempt')
    assert.equal(afterSubmit.activeHoldId, held.activeHoldId, 'hold remains active while input is queued')

    // Queue strip exposes the real withdraw action; click it before any resume.
    const queueRow = page.locator('.conv-queue-row').filter({ hasText: promptBody }).first()
    await queueRow.waitFor({ state: 'visible' })
    const withdrawBtn = queueRow.locator('.conv-queue-withdraw')
    assert.equal(await withdrawBtn.isVisible(), true, 'queued input should expose withdraw button')
    const deleteResponsePromise = page.waitForResponse(
      (res) => res.request().method() === 'DELETE' && new URL(res.url()).pathname === `/api/v1/inputs/${acceptedInput.id}`,
      { timeout: 15000 },
    )
    await withdrawBtn.click()
    const deleteRes = await deleteResponsePromise
    const deleteBody = await deleteRes.json()
    assert.ok(deleteRes.ok(), `withdraw failed ${deleteRes.status()}: ${JSON.stringify(deleteBody).slice(0, 500)}`)
    assert.equal(deleteBody.data?.input?.state, 'canceled')
    assert.equal(deleteBody.data?.input?.reason, '用户撤回')
    await queueRow.waitFor({ state: 'hidden' })
    const afterWithdraw = await waitFor(async () => {
      const view = await apiOk('GET', `/conversations/${conversationId}`)
      const input = (view.inputs ?? []).find((entry) => entry.id === acceptedInput.id)
      return input?.state === 'canceled' || (!input && (view.inputs ?? []).every((entry) => entry.state !== 'queued' && entry.state !== 'accepted')) ? view : null
    }, 'withdrawn input settled')
    assert.deepEqual((afterWithdraw.attempts ?? []).map((a) => a.id), beforeAttemptIds, 'withdrawn input launched no attempt')

    // Resume dispatch after withdraw; still no execution should start.
    await page.locator('.conv-switch-btn').filter({ hasText: '星图' }).first().click()
    await page.locator('.ev-run-controls').first().waitFor({ state: 'visible' })
    await page.locator('.ev-run-controls').getByRole('button', { name: '恢复调度', exact: true }).click()
    const resumed = await waitFor(async () => {
      const view = await apiOk('GET', `/conversations/${conversationId}`)
      return view.conversation.state === 'active' && !view.activeHoldId ? view : null
    }, 'dispatch resumed after withdrawal')
    await sleep(500)
    const finalView = await apiOk('GET', `/conversations/${conversationId}`)
    assert.deepEqual((finalView.attempts ?? []).map((a) => a.id), beforeAttemptIds, 'no engine attempt after resumed with withdrawn input')
    assert.ok((finalView.inputs ?? []).every((entry) => entry.state !== 'accepted' && entry.state !== 'queued'), 'no pending input left')

    if (shotDir) {
      mkdirSync(shotDir, { recursive: true })
      await page.screenshot({ path: join(shotDir, 'held-task-after-withdraw.png'), fullPage: true })
    }
    assert.deepEqual(pageErrors, [], `page errors: ${pageErrors.join('\n')}`)
    assert.deepEqual(consoleErrors, [], `console errors: ${consoleErrors.join('\n')}`)
    evidence.writes = writes
    evidence.steps.restoredTarget = restoredTarget
    evidence.steps.composerBeforeSend = composerBeforeSend
    evidence.steps.post = { status: postRes.status(), body: postBody, response: postResponse }
    evidence.steps.accepted = {
      input: acceptedInput,
      userItemPayload: acceptedItem.payload,
      attemptIdsBefore: beforeAttemptIds,
      attemptIdsAfterSubmit,
      activeHoldId: afterSubmit.activeHoldId,
    }
    evidence.steps.withdrawn = {
      status: deleteRes.status(),
      input: deleteBody.data?.input,
      attemptIdsAfterWithdraw: (afterWithdraw.attempts ?? []).map((a) => a.id),
    }
    evidence.steps.resumed = {
      state: resumed.conversation.state,
      activeHoldId: resumed.activeHoldId ?? null,
      attemptIdsFinal: (finalView.attempts ?? []).map((a) => a.id),
    }
    evidence.pass = true
    writeEvidence()
    await context.close()
    console.log('STUDIO ENGINEERING HELD-SUBMIT PASS', JSON.stringify({
      conversationId,
      promptBody,
      postBody,
      receipt,
      inputId: acceptedInput.id,
      withdrawnState: deleteBody.data?.input?.state,
      attemptIdsUnchanged: true,
    }, null, 2))
  } finally {
    await browser.close().catch(() => {})
  }
} catch (error) {
  evidence.error = String(error?.stack || error)
  evidence.pass = false
  writeEvidence()
  console.error('STUDIO ENGINEERING HELD-SUBMIT FAIL', evidence.error)
  console.error(JSON.stringify(evidence, null, 2).slice(0, 6000))
  process.exitCode = 1
}
