// End-to-end browser verification for V5.1 / M4 collaboration workflows.
// Run after `npm run build`:
//   node tests/e2e/v5-m4-ui.mjs
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { launchBrowser } from '../ui/lib/harness.mjs'

const here = fileURLToPath(new URL('.', import.meta.url))
const repoRoot = resolve(here, '..', '..')
const { createRelayApp } = await import('../../backend/dist/app.js')

function makeRepo(root, name, code) {
  const repo = join(root, name)
  fs.mkdirSync(join(repo, 'src'), { recursive: true })
  writeFileSync(join(repo, 'README.md'), '# Sample Repo\n', 'utf8')
  writeFileSync(join(repo, 'src', 'index.ts'), `export const project = '${code}'\n`, 'utf8')
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'ui@example.com'], { cwd: repo, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'UI Test'], { cwd: repo, stdio: 'ignore' })
  execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'fixture'], { cwd: repo, stdio: 'ignore' })
  return realpathSync.native(repo)
}

function wrapper(root, name) {
  const script = join(repoRoot, 'backend', 'test', 'fixtures', `${name}.mjs`)
  const cmd = join(root, `${name}.cmd`)
  writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`, 'utf8')
  return cmd
}

function hashQuery(url) {
  const hash = new URL(url).hash
  const index = hash.indexOf('?')
  return new URLSearchParams(index >= 0 ? hash.slice(index + 1) : '')
}

function jsonRequest(page, method, url) {
  return page.request.fetch(url, { method }).then(async (response) => {
    const text = await response.text()
    let payload
    try {
      payload = JSON.parse(text)
    } catch {
      assert.fail(`${method} ${url} returned non-JSON (${response.status()}): ${text.slice(0, 300)}`)
    }
    return { status: response.status(), payload }
  })
}

async function waitForProjection(page, baseUrl, conversationId, predicate, timeout = 25_000) {
  const deadline = Date.now() + timeout
  let last
  while (Date.now() < deadline) {
    const result = await jsonRequest(page, 'GET', `${baseUrl}/api/v1/conversations/${conversationId}`)
    assert.equal(result.status, 200, JSON.stringify(result.payload))
    last = result.payload.data
    if (predicate(last)) return last
    await new Promise((resolveWait) => setTimeout(resolveWait, 80))
  }
  assert.fail(`Projection condition not met; last=${JSON.stringify(last).slice(0, 800)}`)
}

const parent = realpathSync.native(tmpdir())
const root = mkdtempSync(join(parent, 'relay-v5-m4-ui-'))
const screenshotDir = process.env.RELAY_V5_SCREENSHOT_DIR
if (screenshotDir) fs.mkdirSync(screenshotDir, { recursive: true })

const ordersRepo = makeRepo(root, 'orders-repo', 'ORDERS')
const webRepo = makeRepo(root, 'web-repo', 'WEB')
const payRepo = makeRepo(root, 'pay-repo', 'PAY')
const opsRepo = makeRepo(root, 'ops-repo', 'OPS')
const jointRunner = join(repoRoot, 'backend', 'test', 'fixtures', 'fake-joint.mjs')

const instance = await createRelayApp({
  env: {},
  dataDir: join(root, 'data'),
  host: '127.0.0.1',
  port: 0,
  probeOnStart: false,
  probeIntervalSec: 0,
  probeTimeoutMs: 5_000,
  coordinatorEnabled: false,
  logger: false,
  webDir: join(repoRoot, 'frontend', 'dist'),
  integrationRequired: true,
  integrationRunner: jointRunner,
  commandOverrides: {
    PI: wrapper(root, 'fake-pi'),
    DSH: wrapper(root, 'fake-dsh'),
    OPENCODE: wrapper(root, 'fake-opencode'),
  },
})
await instance.app.listen({ host: '127.0.0.1', port: 0 })
const address = instance.app.server.address()
const baseUrl = `http://127.0.0.1:${address.port}`

const register = async (payload) => {
  const response = await instance.app.inject({ method: 'POST', url: '/api/v1/projects', payload })
  assert.equal(response.statusCode, 201, response.body)
  return response.json().data.project
}
const projects = {
  ORDERS: await register({ code: 'ORDERS', name: 'Orders', path: ordersRepo, allowedHarnesses: ['PI'] }),
  WEB: await register({ code: 'WEB', name: 'Web', path: webRepo, allowedHarnesses: ['PI'] }),
  PAY: await register({ code: 'PAY', name: 'Pay', path: payRepo, allowedHarnesses: ['PI'] }),
  OPS: await register({ code: 'OPS', name: 'Operations', path: opsRepo, allowedHarnesses: ['PI'] }),
}

let browser
let debugPage = null
let debugConversationId = null
try {
  browser = await launchBrowser(false)
  const context = await browser.newContext({
    baseURL: baseUrl,
    viewport: { width: 1440, height: 960 },
    reducedMotion: 'reduce',
  })
  await context.addInitScript(() => {
    try { window.localStorage.setItem('relay.ui', 'v5') } catch {}
  })
  const page = await context.newPage()
  debugPage = page
  page.setDefaultTimeout(25_000)
  const pageErrors = []
  page.on('pageerror', (error) => pageErrors.push(String(error)))

  const creates = []
  const inputPosts = []
  const actionPosts = []
  const patchPosts = []
  page.on('request', (request) => {
    if (request.method() === 'POST' || request.method() === 'PATCH') {
      let payload = null
      try {
        payload = request.postDataJSON()
      } catch {
        payload = null
      }
      const path = new URL(request.url()).pathname
      if (request.method() === 'POST' && path === '/api/v1/conversations') creates.push(payload)
      else if (request.method() === 'POST' && /\/conversations\/[^/]+\/inputs$/.test(path)) inputPosts.push(payload)
      else if (request.method() === 'POST' && /\/conversations\/[^/]+\/actions$/.test(path)) actionPosts.push(payload)
      else if (request.method() === 'PATCH' && /\/inputs\/[^/]+$/.test(path)) patchPosts.push(payload)
    }
  })

  const uploadResponse = (action) => Promise.all([
    page.waitForResponse((response) => (
      response.request().method() === 'POST'
      && new URL(response.url()).pathname === '/api/v1/attachments'
    )),
    action(),
  ]).then(async ([response]) => {
    assert.equal(response.status(), 201, await response.text())
    return (await response.json()).data.attachment
  })

  const screenshot = async (name) => {
    if (screenshotDir) await page.screenshot({ path: join(screenshotDir, `${name}.png`), fullPage: true })
  }

  const openNewConversation = async () => {
    await page.getByRole('button', { name: /新建会话/ }).click()
    await page.getByRole('heading', { name: '直接说出你想解决的问题' }).waitFor()
  }

  // ---------------------------------------------------------------- Scenario A
  // First-message attachment, 3-repo delivery + joint rerun, acceptance,
  // read-only follow-up, composer attachments, diff ask, replay, takeover,
  // include project, and next delivery revision.
  await page.goto('/#/')
  await page.getByRole('heading', { name: '直接说出你想解决的问题' }).waitFor()
  await page.getByLabel('选择仓库').selectOption({ label: 'ORDERS · Orders' })
  await page.getByRole('checkbox', { name: /WEB/ }).check()
  await page.getByRole('checkbox', { name: /PAY/ }).check()
  await page.getByText('团队会话 · 3 个仓库').waitFor()
  await page.getByTestId('home-file-input').setInputFiles({
    name: 'spec-notes.md',
    mimeType: 'text/markdown',
    buffer: Buffer.from('# Release checklist\n\n- Verify joint test\n- Freeze evidence\n', 'utf8'),
  })
  await page.locator('.v5-home-attachments').getByText('spec-notes.md').waitFor()
  await page.getByLabel('会话目标').fill('V5_PLAN_THREE 请完成三仓交付并验证联调')
  const firstUpload = await uploadResponse(async () => {
    await page.getByRole('button', { name: '开始会话' }).click()
  })
  await page.waitForURL(/#\/conversations\/CNV-/)
  const mainId = new URL(page.url()).hash.split('/').pop().split('?')[0]
  debugConversationId = mainId
  const firstCreate = creates.at(-1)
  assert.ok(Array.isArray(firstCreate.projectIds) && firstCreate.projectIds.length === 3, JSON.stringify(firstCreate))
  assert.equal(firstCreate.input, undefined, 'attachment first message must create an empty draft conversation first')
  await page.waitForFunction((id) => {
    return [...document.querySelectorAll('.v5-item-user .v5-attachment-chip')].some((node) => node.textContent?.includes(id))
  }, firstUpload.filename)
  const firstInput = inputPosts.find((entry) => entry?.body?.includes('V5_PLAN_THREE'))
  assert.ok(firstInput, JSON.stringify(inputPosts))
  assert.deepEqual(firstInput.attachmentIds, [firstUpload.id])

  // Attachment preview from the persisted user message.
  await page.locator('.v5-timeline').getByRole('button', { name: '查看附件 spec-notes.md' }).click()
  const previewDialog = page.getByRole('dialog', { name: '附件预览：spec-notes.md' })
  await previewDialog.waitFor()
  assert.match(await previewDialog.innerText(), /Release checklist/)
  await previewDialog.getByRole('button', { name: '关闭', exact: true }).click()
  await previewDialog.waitFor({ state: 'detached' })

  const planCard = page.locator('.v5-plan-card')
  await planCard.waitFor({ timeout: 30_000 })
  const proposedCollab = await jsonRequest(page, 'GET', `${baseUrl}/api/v1/conversations/${mainId}/collaboration`)
  assert.equal(proposedCollab.status, 200, JSON.stringify(proposedCollab.payload))
  const proposedCursor = proposedCollab.payload.data.projection.replay.latestCursor
  assert.ok(proposedCursor > 0)
  await planCard.getByRole('button', { name: '确认并授权计划 v1' }).click()

  const pendingDelivery = page.locator('.v5-delivery-card[data-state="pending"]')
  await pendingDelivery.waitFor({ timeout: 35_000 })
  await page.locator('.v5-run-status').getByText('交付待核对，等待你的签收决定').waitFor()
  await pendingDelivery.getByRole('button', { name: '运行联调' }).click()
  await pendingDelivery.locator('.v5-joint-latest[data-state="passed"]').waitFor({ timeout: 30_000 })
  const runJointAction = actionPosts.filter((entry) => entry?.action === 'run_joint_test').at(-1)
  assert.equal(runJointAction.previousAttemptId, undefined)
  await pendingDelivery.getByRole('button', { name: '重新联调' }).click()
  await page.waitForFunction(() => {
    const latest = document.querySelector('.v5-joint-latest')
    return latest?.getAttribute('data-state') === 'passed' && latest.textContent?.includes('#2')
  })
  const rerunJointAction = actionPosts.filter((entry) => entry?.action === 'run_joint_test').at(-1)
  assert.ok(rerunJointAction.previousAttemptId, 'joint rerun must bind previousAttemptId')

  await pendingDelivery.getByRole('button', { name: '签收交付' }).click()
  const acceptDialog = page.getByRole('dialog', { name: '签收交付 v1' })
  await acceptDialog.waitFor()
  await acceptDialog.getByLabel('签收说明').fill('E2E 核对证据后签收')
  await acceptDialog.getByRole('button', { name: '确认签收' }).click()
  const acceptedCard = page.locator('.v5-delivery-card[data-state="accepted"]')
  await acceptedCard.waitFor({ timeout: 25_000 })

  // Accepted-delivery read-only follow-up: prepare, upload, remove, upload, send.
  await acceptedCard.getByRole('button', { name: '基于交付 v1 只读追问' }).click()
  await page.locator('.v5-draft-note.is-ok').filter({ hasText: '已签收交付只读追问' }).waitFor()
  const composerInput = page.getByTestId('composer-file-input')
  const tempAttachment = await uploadResponse(async () => {
    await composerInput.setInputFiles({
      name: 'remove-me.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('temporary attachment\n', 'utf8'),
    })
  })
  await page.locator('.v5-composer-attachments').getByText('remove-me.txt').waitFor()
  const deleteResponsePromise = page.waitForResponse((response) => (
    response.request().method() === 'DELETE'
    && new URL(response.url()).pathname === `/api/v1/attachments/${tempAttachment.id}`
  ))
  await page.getByRole('button', { name: '移除附件 remove-me.txt' }).click()
  assert.equal((await deleteResponsePromise).status(), 200)
  await page.locator('.v5-composer-attachments').getByText('remove-me.txt').waitFor({ state: 'detached' })

  const questionAttachment = await uploadResponse(async () => {
    await composerInput.setInputFiles({
      name: 'question.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('Explain frozen evidence only.\n', 'utf8'),
    })
  })
  await page.locator('.v5-composer-attachments').getByText('question.txt').waitFor()
  await page.getByLabel('会话输入').fill('请解释本次交付证据与风险')
  await page.locator('.v5-composer .v5-primary').click()
  await page.getByText(/已签收交付只读追问：仅使用冻结交付证据/).waitFor({ timeout: 25_000 })
  await waitForProjection(
    page,
    baseUrl,
    mainId,
    (view) => view.activeAttemptIds.length === 0 && view.inputs.some((input) => input.attachmentIds.includes(questionAttachment.id) && input.state === 'applied'),
  )
  const followupInput = inputPosts.filter((entry) => entry?.body === '请解释本次交付证据与风险').at(-1)
  assert.deepEqual(followupInput.attachmentIds, [questionAttachment.id])
  const attachedDelete = await jsonRequest(page, 'DELETE', `${baseUrl}/api/v1/attachments/${questionAttachment.id}`)
  assert.equal(attachedDelete.status, 409, JSON.stringify(attachedDelete.payload))

  // Diff line reference: prepares a removable context ref, never auto-sends.
  const inputsBeforeDiffAsk = inputPosts.length
  const changeCard = page.locator('.v5-change-card').first()
  await changeCard.waitFor()
  await changeCard.locator('summary').click()
  await changeCard.locator('.v5-diff-ask').first().click()
  await page.locator('.v5-composer-refs').waitFor()
  assert.ok((await page.locator('.v5-composer-refs .v5-ref-chip').count()) >= 1)
  assert.equal(inputPosts.length, inputsBeforeDiffAsk, 'diff line ask must not auto-send')

  // Preserve a live draft across replay, lens switches, reload and return to live.
  await page.getByLabel('会话输入').fill('实时草稿保留')
  const inputsBeforeReplay = inputPosts.length
  await page.evaluate((hash) => { window.location.hash = hash }, `#/conversations/${mainId}?at=${proposedCursor}`)
  const replayBanner = page.getByTestId('replay-banner')
  await replayBanner.waitFor()
  assert.match(await replayBanner.innerText(), /历史回放.*只读/)
  assert.equal(await page.locator('.v5-delivery-card').count(), 0, 'replay must not show future delivery evidence')
  await page.getByText('会话只读，不能授权。').waitFor()
  assert.equal(await page.getByLabel('会话输入').isDisabled(), true)
  assert.equal(await page.getByLabel('会话输入').inputValue(), '实时草稿保留')
  assert.equal(await page.getByRole('button', { name: '添加附件' }).isDisabled(), true)
  assert.equal(await page.getByRole('button', { name: /确认并授权计划/ }).count(), 0)

  await page.getByRole('tab', { name: /协作/ }).click()
  await page.locator('.v5-star-viewport').waitFor()
  assert.equal(hashQuery(page.url()).get('at'), String(proposedCursor))
  const starAsk = page.locator('.v5-star-ask').first()
  await starAsk.waitFor()
  assert.equal(await starAsk.isDisabled(), true)
  await page.getByRole('tab', { name: '对话' }).click()
  await page.locator('.v5-timeline').waitFor()
  assert.equal(hashQuery(page.url()).get('at'), String(proposedCursor))

  await page.reload()
  await page.getByTestId('replay-banner').waitFor()
  assert.equal(await page.getByLabel('会话输入').inputValue(), '实时草稿保留')
  await page.getByTestId('replay-banner').getByRole('button', { name: '回到实时' }).click()
  await page.getByTestId('replay-banner').waitFor({ state: 'detached' })
  assert.equal(hashQuery(page.url()).get('at'), null)
  await page.locator('.v5-delivery-card[data-state="accepted"]').waitFor()
  assert.equal(await page.getByLabel('会话输入').inputValue(), '实时草稿保留')
  assert.equal(inputPosts.length, inputsBeforeReplay, 'returning to live must not auto-send old draft')

  // Partial coverage and out-of-range replay fail closed without leaking live state.
  const liveForGap = await jsonRequest(page, 'GET', `${baseUrl}/api/v1/conversations/${mainId}/collaboration`)
  const latestCursor = liveForGap.payload.data.projection.replay.latestCursor
  const latestSnapshot = instance.services.db
    .prepare('SELECT projection_json FROM conversation_collaboration_snapshots WHERE work_conversation_id = ? AND cursor = ?')
    .get(mainId, latestCursor)
  assert.ok(latestSnapshot)
  instance.services.db
    .prepare(
      `INSERT INTO conversation_collaboration_snapshots(
        id, work_conversation_id, cursor, label, as_of, projection_json, complete, created_at
      ) VALUES (?, ?, ?, 'e2e.gap', ?, ?, 1, ?)`,
    )
    .run('SNAP-E2E-GAP', mainId, latestCursor + 2, new Date().toISOString(), latestSnapshot.projection_json, new Date().toISOString())
  await page.evaluate((hash) => { window.location.hash = hash }, `#/conversations/${mainId}?at=${latestCursor + 1}`)
  await page.getByTestId('replay-banner').filter({ hasText: '记录不完整' }).waitFor()
  assert.equal(await page.getByLabel('会话输入').isDisabled(), true)
  await page.getByTestId('replay-banner').getByRole('button', { name: '回到实时' }).click()
  await page.getByTestId('replay-banner').waitFor({ state: 'detached' })

  await page.evaluate((hash) => { window.location.hash = hash }, `#/conversations/${mainId}?at=${latestCursor + 50}`)
  const replayError = page.getByTestId('replay-error')
  await replayError.waitFor()
  assert.match(await replayError.innerText(), /无法读取这段历史回放/)
  assert.equal(await page.locator('.v5-delivery-card').count(), 0, 'replay error must not fall back to live')
  await replayError.getByRole('button', { name: '回到实时' }).click()
  await page.locator('.v5-delivery-card[data-state="accepted"]').waitFor()

  // Takeover, audit note, handback, include a fourth project, then continue revision.
  await page.locator('.v5-coordination-panels').getByRole('button', { name: '人工接管' }).click()
  const takeoverDialog = page.getByRole('dialog', { name: '选择接管仓库' })
  await takeoverDialog.waitFor()
  await takeoverDialog.getByRole('button', { name: '接管 ORDERS' }).click()
  const confirmTakeover = page.getByRole('dialog', { name: '确认接管 ORDERS' })
  await confirmTakeover.waitFor()
  await confirmTakeover.getByRole('button', { name: '确认接管' }).click()
  const activeTakeover = page.locator('.v5-takeover-card').filter({ hasText: 'ORDERS' })
  await activeTakeover.waitFor()
  await activeTakeover.getByRole('button', { name: '记录说明' }).click()
  const noteDialog = page.getByRole('dialog', { name: '记录 ORDERS 接管说明' })
  await noteDialog.getByLabel('项目说明').fill('E2E 正在人工核对订单接口')
  await noteDialog.getByRole('button', { name: '保存说明' }).click()
  await activeTakeover.getByText('E2E 正在人工核对订单接口').waitFor()
  await activeTakeover.getByRole('button', { name: '交还仓库' }).click()
  const handbackDialog = page.getByRole('dialog', { name: '交还 ORDERS' })
  await handbackDialog.getByRole('button', { name: '确认交还' }).click()
  await activeTakeover.waitFor({ state: 'detached' })

  await page.locator('.v5-coordination-panels').getByRole('button', { name: '加入项目' }).click()
  const includeDialog = page.getByRole('dialog', { name: '加入项目' })
  await includeDialog.getByLabel('要加入的项目').selectOption(projects.OPS.id)
  await includeDialog.getByLabel('加入目的').fill('E2E 只读核对运维交接说明')
  await includeDialog.getByRole('button', { name: '加入会话' }).click()
  await includeDialog.waitFor({ state: 'detached' })
  await page.locator('.v5-member-tag').filter({ hasText: 'OPS' }).waitFor()

  const acceptedV1 = page.locator('.v5-delivery-card[data-state="accepted"]').first()
  await acceptedV1.getByRole('button', { name: '继续修订' }).click()
  const continueDialog = page.getByRole('dialog', { name: '继续修订交付 v1' })
  await continueDialog.getByLabel('继续修订原因').fill('E2E 开启下一交付修订')
  await continueDialog.getByRole('button', { name: '创建下一修订' }).click()
  await page.locator('.v5-delivery-card.is-draft').filter({ hasText: '交付修订 v2' }).waitFor()
  await screenshot('m4-delivery-replay')

  // ---------------------------------------------------------------- Scenario B
  // Rework loop on a single repository plan.
  await openNewConversation()
  await page.getByLabel('选择仓库').selectOption({ label: 'WEB · Web' })
  await page.getByLabel('会话目标').fill('V5_PLAN_MARKER 帮我修一下 createOrder 幂等')
  await page.getByRole('button', { name: '开始会话' }).click()
  await page.waitForURL(/#\/conversations\/CNV-/)
  const reworkPlan = page.locator('.v5-plan-card')
  await reworkPlan.waitFor({ timeout: 30_000 })
  await reworkPlan.getByRole('button', { name: '确认并授权计划 v1' }).click()
  const reworkDeliveryV1 = page.locator('.v5-delivery-card[data-state="pending"]').filter({ hasText: '交付修订 v1' })
  await reworkDeliveryV1.waitFor({ timeout: 30_000 })
  await reworkDeliveryV1.getByRole('button', { name: '返工' }).click()
  const reworkDialog = page.getByRole('dialog', { name: '请求返工交付 v1' })
  await reworkDialog.getByLabel('返工原因').fill('E2E 补充幂等键说明并重验')
  await reworkDialog.getByRole('button', { name: '确认返工' }).click()
  const reworkDeliveryV2 = page.locator('.v5-delivery-card[data-state="pending"]').filter({ hasText: '交付修订 v2' })
  await reworkDeliveryV2.waitFor({ timeout: 35_000 })
  assert.equal(await page.locator('.v5-delivery-card[data-state="rework_requested"]').count(), 1)

  // ---------------------------------------------------------------- Scenario C
  // Four pending decision kinds, failed job retries, and queued attachment removal.
  await openNewConversation()
  await page.getByLabel('选择仓库').selectOption({ label: 'ORDERS · Orders' })
  await page.getByLabel('会话目标').fill('帮我只读调查仓库结构')
  await page.getByRole('button', { name: '开始会话' }).click()
  await page.waitForURL(/#\/conversations\/CNV-/)
  const decisionsId = new URL(page.url()).hash.split('/').pop().split('?')[0]
  await page.getByText(/只读调查完成/).waitFor({ timeout: 25_000 })
  const investigated = await waitForProjection(
    page,
    baseUrl,
    decisionsId,
    (view) => view.attempts.length >= 1 && view.attempts[0].outcome === 'completed' && view.activeAttemptIds.length === 0,
  )
  const missionId = investigated.missions[0].missionId
  const investigationRun = investigated.attempts[0]
  const now = new Date().toISOString()
  const db = instance.services.db
  db.prepare(
    `INSERT INTO conversation_cases(
      id, work_conversation_id, mission_id, purpose, reason, expected_result,
      related_step_ids_json, dependency_refs_json, evidence_refs_json, blocking, state, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, '[]', '[]', '[]', 1, 'sent', ?, ?)`,
  ).run('CASE-E2E', decisionsId, missionId, 'E2E 路由归属', '两条路由定义', '确认兼容策略', now, now)
  db.prepare(
    `INSERT INTO mission_messages(
      id, mission_id, author_type, author_name, type, topic, body, requires_human, state, created_at
    ) VALUES (?, ?, 'system', 'Relay', 'escalation', ?, ?, 1, 'pending', ?)`,
  ).run('MSG-E2E', missionId, 'E2E 发布窗口', '当前窗口是否允许变更？', now)
  db.prepare(
    `INSERT INTO mission_decisions(
      id, mission_id, category, subject_type, decision, reason, state, created_at
    ) VALUES (?, ?, 'scope', 'api_contract', 'proposed', 'E2E 接口版本分歧', 'needs_human', ?)`,
  ).run('DEC-E2E', missionId, now)
  const approvalRunId = 'RUN-E2E-APPROVAL'
  db.prepare(
    `INSERT INTO runs(
      id, mission_id, project_id, task_id, task, task_en, prompt, harness,
      state, phase, phase_en, branch, worktree, started_at, base_commit, created_at, updated_at, attempt
    ) VALUES (?, ?, ?, 'TASK-E2E-APPROVAL', '等待审批', 'Awaiting approval', 'approval',
      'PI', 'blocked', '等待审批', 'Awaiting approval', 'main', ?, ?, '0000000000000000000000000000000000000000', ?, ?, 1)`,
  ).run(approvalRunId, missionId, projects.ORDERS.id, investigationRun.worktree, now, now, now)
  db.prepare(
    `INSERT INTO approvals(
      id, run_id, mission_id, project_code, requested_by, risk, state, title, title_en,
      requested_action, requested_action_en, rationale, rationale_en, trigger_type, requested_at
    ) VALUES (?, ?, ?, 'ORDERS', 'PI', 'medium', 'pending', ?, ?, ?, ?, ?, ?, 'approval', ?)`,
  ).run(
    'APR-E2E', approvalRunId, missionId,
    'E2E 确认写入范围', 'Confirm write scope',
    '批准一次写入', 'Approve one write',
    '需要越过一个门禁', 'Need to cross a gate', now,
  )

  await page.getByRole('button', { name: '刷新会话' }).click()
  await page.locator('.v5-decision-pending-card').first().waitFor()
  assert.equal(await page.locator('.v5-decision-pending-card').count(), 4)

  const decide = async (kind, actionName, resolution) => {
    const before = await page.locator('.v5-decision-pending-card').count()
    const card = page.locator(`.v5-decision-pending-card[data-kind="${kind}"]`)
    await card.getByRole('button', { name: actionName, exact: true }).click()
    const dialog = page.getByRole('dialog', { name: /^确认(接受|拒绝|批准)$/ })
    await dialog.waitFor()
    await dialog.getByLabel('处理说明').fill(resolution)
    await dialog.getByRole('button', { name: '提交决策' }).click()
    await dialog.waitFor({ state: 'detached' })
    await page.waitForFunction((expected) => document.querySelectorAll('.v5-decision-pending-card').length === expected, before - 1)
  }
  await decide('case', '接受', 'E2E 接受用例结论')
  await decide('message', '接受', 'E2E 确认当前发布窗口')
  await decide('decision', '拒绝', 'E2E 暂不改变接口版本')
  await decide('approval', '批准', 'E2E 批准本次写入范围')
  assert.equal(await page.locator('.v5-decision-pending-card').count(), 0)

  db.prepare('INSERT INTO coordinator_sessions(mission_id, roster_json, created_at) VALUES (?, ?, ?)')
    .run(missionId, JSON.stringify([{ id: projects.ORDERS.id, code: 'ORDERS', name: 'Orders' }]), now)
  db.prepare(
    `INSERT INTO coordinator_jobs(
      id, mission_id, kind, state, question, error, available_at, created_at, updated_at
    ) VALUES (?, ?, 'ask', 'failed', 'E2E 检查阶段', 'temporary coordinator failure', ?, ?, ?)`,
  ).run('PMJ-E2E', missionId, now, now, now)
  db.prepare(
    `INSERT INTO run_finalization_jobs(
      run_id, attempt, state, attempts, last_error, next_retry_at, lease_until, started_at, updated_at
    ) VALUES (?, ?, 'failed', 2, 'temporary finalization failure', NULL, NULL, ?, ?)`,
  ).run(investigationRun.runId, investigationRun.attemptNo, now, now)
  await page.getByRole('button', { name: '刷新会话' }).click()
  await page.locator('.v5-retry-card').first().waitFor()
  assert.equal(await page.locator('.v5-retry-card').count(), 2)
  while (await page.locator('.v5-retry-card').count()) {
    const before = await page.locator('.v5-retry-card').count()
    await page.locator('.v5-retry-card').first().getByRole('button', { name: '重试作业' }).click()
    await page.waitForFunction((expected) => document.querySelectorAll('.v5-retry-card').length === expected, before - 1)
  }

  // Queued input attachment removal uses revision-checked PATCH and preserves body.
  const composerC = page.getByLabel('会话输入')
  await composerC.fill('V5_SLEEP 请持续只读调查')
  await page.locator('.v5-composer .v5-primary').click()
  await page.waitForFunction(() => {
    const button = [...document.querySelectorAll('button')].find((node) => node.textContent?.includes('停止本轮'))
    return !!button && !button.disabled
  })
  const queuedAttachment = await uploadResponse(async () => {
    await page.getByTestId('composer-file-input').setInputFiles({
      name: 'queued.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('queued attachment\n', 'utf8'),
    })
  })
  await page.locator('.v5-composer-attachments').getByText('queued.txt').waitFor()
  await composerC.fill('排队附件检查')
  await page.locator('.v5-composer .v5-primary').click()
  await page.locator('.v5-queue-strip').getByText('排队附件检查').waitFor()
  const queueChip = page.locator('.v5-queue-strip').getByText('queued.txt')
  await queueChip.waitFor()
  const patchBefore = patchPosts.length
  await page.locator('.v5-queue-strip').getByRole('button', { name: '移除附件 queued.txt' }).click()
  await queueChip.waitFor({ state: 'detached' })
  assert.ok(patchPosts.length > patchBefore)
  assert.deepEqual(patchPosts.at(-1).attachmentIds, [])
  assert.ok((await page.locator('.v5-queue-strip').innerText()).includes('排队附件检查'))
  await page.getByRole('button', { name: '停止本轮' }).click()
  await page.waitForFunction(() => document.body.innerText.includes('本轮已停止'))

  await screenshot('m4-coordination')
  assert.deepEqual(pageErrors, [])
  console.log('V5 M4 UI E2E PASS', JSON.stringify({
    mainConversationId: mainId,
    decisionsConversationId: decisionsId,
    attachments: {
      firstMessage: firstUpload.id,
      readOnlyFollowup: questionAttachment.id,
      removedDraft: tempAttachment.id,
      removedQueued: queuedAttachment.id,
    },
    replay: { proposedCursor, latestCursor, partialCursor: latestCursor + 1, outOfRangeCursor: latestCursor + 50 },
    scenarios: [
      'first-message-attachment',
      'joint-rerun',
      'accept-delivery',
      'readonly-followup',
      'diff-line-reference',
      'replay-exact-partial-error',
      'takeover-note-handback',
      'include-project',
      'continue-revision',
      'rework',
      'four-decisions',
      'retry-jobs',
      'queue-attachment-removal',
    ],
  }))
  await context.close()
} catch (error) {
  if (debugPage) {
    try {
      const hash = new URL(debugPage.url()).hash
      const id = hash.match(/CNV-[^/?]+/)?.[0] ?? debugConversationId
      console.error('[m4-debug] url:', debugPage.url())
      if (id) {
        const projection = await debugPage.request.get(`${baseUrl}/api/v1/conversations/${id}`)
        const body = await projection.text()
        console.error('[m4-debug] projection status:', projection.status(), body.slice(0, 4000))
      }
      const text = await debugPage.locator('body').innerText().catch(() => '')
      console.error('[m4-debug] body text:', text.slice(0, 3000))
      if (screenshotDir) {
        await debugPage.screenshot({ path: join(screenshotDir, 'm4-failure.png'), fullPage: true }).catch(() => {})
      }
    } catch (debugError) {
      console.error('[m4-debug] failed:', debugError)
    }
  }
  throw error
} finally {
  if (browser) await browser.close()
  await instance.close()
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 })
  } catch {
    // Best-effort cleanup of the temporary fixture.
  }
}
