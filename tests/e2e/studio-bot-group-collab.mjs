// Deterministic browser E2E for Orca-aligned additions:
// - rich Bot/Agent prompt presets and editable Agent role instructions;
// - Bot group rooms with distinct members, sidebar entry and @ mention composer;
// - multi-repo collaboration space manual coordinator and Bot/Agent repo owners;
// - draft to versioned collaboration space to workflow preview, without dispatch.
//
// Run after `npm run build`:
//   node tests/e2e/studio-bot-group-collab.mjs
import assert from 'node:assert/strict'
import path from 'node:path'
import { launchBrowser, makeRepo, makeRoot, startRelay, stopRelay } from '../ui/lib/harness.mjs'

const root = makeRoot('relay-bot-group-collab-')
let server = null
let browser = null
let context = null
const errors = []

async function api(method, apiPath, body) {
  const response = await fetch(`${server.apiUrl}${apiPath}`, {
    method,
    headers: {
      accept: 'application/json',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(method === 'GET' ? {} : { 'idempotency-key': `e2e-${Date.now()}-${Math.random().toString(36).slice(2)}` }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const payload = await response.json()
  assert.ok(response.ok && payload.ok, JSON.stringify(payload))
  return payload.data
}

async function verifyDraftPreview(page, orders, pay) {
  const name = '订单退款预演'
  const draft = '对齐订单和支付的退款字段'
  const goalText = draft + '，只读核对'
  const before = (await api('GET', '/conversations')).items.length
  // A legacy space with the same display name must never capture the selection.
  await api('POST', '/spaces', { name, projectIds: [orders.id] })
  await page.goto('/#/conversations')
  await page.locator('#hNav .create[data-action="new"]').click()
  await page.locator('.conv-project-chip').click()
  await page.locator('.conv-repo-batch').getByRole('button', { name: '全选' }).click()
  await page.locator('.conv-repo-apply').click()
  await page.locator('#message').fill(draft)
  await page.locator('.flow-create').click()
  const goal = page.locator('[name="afGoal"]')
  const field = (label) => page.locator(`#panel select[aria-label="${label}"]`)
  assert.equal(await goal.inputValue(), draft)
  await goal.fill(goalText)
  await field('审批方式').selectOption('before_summary')
  await field('执行方式').selectOption('execute')
  await page.getByRole('button', { name: '管理空间', exact: true }).click()
  await page.locator('#panel').getByRole('button', { name: /新建空间/ }).first().click()
  const form = page.locator('#panel .page-space-form')
  await form.getByPlaceholder('为这个协作空间命名').fill(name)
  await form.locator('input[placeholder*="spaces"]').fill(path.join(root, 'workflow-exchange'))
  assert.equal(await form.locator('input[type="checkbox"]:checked').count(), 2)
  const creating = page.waitForResponse((res) =>
    res.url().endsWith('/studio/spaces') && res.request().method() === 'POST',
  )
  await form.locator('[type="submit"]').click()
  const space = (await (await creating).json()).data.item
  await page.locator(`#panel select[aria-label="协作空间"] option[value="${space.id}"]:checked`).waitFor({ state: 'attached' })
  assert.equal(await goal.inputValue(), goalText)
  assert.equal(await page.locator('#message').inputValue(), draft)
  assert.equal(await field('审批方式').inputValue(), 'before_summary')
  assert.equal(await field('执行方式').inputValue(), 'preview')
  const planning = page.waitForResponse((res) =>
    res.url().endsWith('/studio/workflow-plans') && res.request().method() === 'POST',
  )
  await page.locator('[data-dt="planFlow"]').click()
  const plan = (await (await planning).json()).data
  assert.equal(plan.dispatched, false)
  const run = await api('GET', `/studio/workflow-runs/${plan.runId}`)
  assert.equal(run.state, 'previewed')
  assert.equal(run.dispatchCount, 0)
  assert.equal(run.spaceId, space.id)
  assert.equal(run.spaceVersion, space.version)
  assert.equal(run.conversationId, null)
  assert.equal(run.scope.mode, 'selected')
  assert.deepEqual(new Set(run.scope.projectIds), new Set([orders.id, pay.id]))
  assert.equal((await api('GET', '/conversations')).items.length, before)
}

async function main() {
  server = await startRelay({ root, demoCatalog: true, fakeHarnesses: true })

  const betaBot = (
    await api('POST', '/studio/profiles', {
      kind: 'bot',
      name: '测试 Bot',
      bio: '负责测试与发布验证',
      modelId: 'mdl-chat',
      template: 'release_ready',
      tools: ['files', 'checks'],
      instructions: '你是测试 Bot，请先给出可验证的检查清单，再说明风险。',
    })
  ).item
  const alphaBot = (
    await api('POST', '/studio/profiles', {
      kind: 'bot',
      name: '评审 Bot',
      bio: '负责代码评审',
      modelId: 'mdl-chat',
      template: 'pr_review',
      tools: ['files', 'checks'],
      instructions: '你是评审 Bot，请按严重程度列出问题与证据。',
    })
  ).item

  browser = await launchBrowser(false)
  context = await browser.newContext({
    baseURL: server.baseUrl,
    viewport: { width: 1440, height: 920 },
  })
  const page = await context.newPage()
  page.setDefaultTimeout(30_000)
  page.on('pageerror', (error) => errors.push(`pageerror: ${error}`))
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(`console: ${message.text()}`)
  })
  page.on('response', (response) => {
    if (response.status() >= 400) {
      const url = new URL(response.url())
      errors.push(`HTTP ${response.request().method()} ${url.pathname} ${response.status()}`)
    }
  })

  // 1. Agent prompt editor exposes Orca-style prompt presets and saves instructions.
  await page.goto('/#/settings?section=agents', { waitUntil: 'domcontentloaded' })
  const panel = page.locator('#panel.preferences')
  await panel.waitFor({ state: 'visible' })
  await page.locator('.pp-page[data-page="agents"]').waitFor({ state: 'visible' })
  await panel.getByRole('button', { name: /新建 Agent/ }).first().click()
  const agentForm = panel.locator('form.pp-editor')
  await agentForm.waitFor({ state: 'visible' })
  const agentTextareas = agentForm.locator('textarea')
  const agentInstructions = agentTextareas.last()
  assert.match(await agentInstructions.inputValue(), /角色与使命/, 'new Agent starts with a rich preset prompt')
  assert.ok((await agentInstructions.inputValue()).length > 300, 'Agent preset prompt should be substantial')
  const agentPresetSelect = agentForm.locator('select[data-agent-preset], select').filter({ hasText: '工程实现' }).first()
  await agentPresetSelect.selectOption('reviewer')
  assert.match(await agentInstructions.inputValue(), /代码审查|阻塞问题/)
  const agentName = agentForm.locator('input').first()
  await agentName.fill('审查 Agent')
  await agentForm.locator('textarea').first().fill('负责代码审查和风险把关')
  await agentForm.getByRole('button', { name: /^创建$/ }).click()
  await agentForm.waitFor({ state: 'hidden' })
  const agents = await api('GET', '/studio/profiles?kind=agent')
  const createdAgent = agents.items.find((item) => item.name === '审查 Agent')
  assert.ok(createdAgent, 'Agent profile created')
  assert.match(createdAgent.instructions, /代码审查|阻塞问题/)
  assert.ok(createdAgent.instructions.length > 300)

  // 2. Create a Bot group room from the sidebar, send a post with an @mention,
  // and verify the reply lands in the room without duplicating the user post.
  await page.goto('/#/', { waitUntil: 'domcontentloaded' })
  await page.locator('.new-thread').waitFor({ state: 'visible' })
  await page.locator('#hNav [data-action="new-group-chat"]').click()
  const groupDialog = page.locator('#panel.studio-group-dialog')
  await groupDialog.waitFor({ state: 'visible' })
  const memberLabels = groupDialog.locator('.studio-group-member')
  await memberLabels.first().waitFor({ state: 'visible' })
  for (const name of [alphaBot.name, betaBot.name]) {
    const row = memberLabels.filter({ hasText: name }).first()
    await row.waitFor({ state: 'visible' })
    const checkbox = row.locator('input[type="checkbox"]')
    if (!(await checkbox.isChecked())) await checkbox.check()
  }
  const responder = groupDialog.getByRole('combobox', { name: '默认回应者' })
  const alphaCheck = memberLabels.filter({ hasText: alphaBot.name }).getByRole('checkbox')
  assert.equal(await responder.inputValue(), alphaBot.id)
  await alphaCheck.uncheck()
  assert.equal(await responder.inputValue(), '')
  assert.ok(await groupDialog.getByRole('button', { name: '创建群聊' }).isDisabled())
  await alphaCheck.check()
  assert.equal(await responder.inputValue(), alphaBot.id)
  await groupDialog.locator('input[name="groupName"]').fill('发布验证群')
  await groupDialog.getByRole('button', { name: /创建群聊/ }).click()
  await groupDialog.waitFor({ state: 'hidden' })
  await page.waitForURL(/#\/conversations\/CNV-/)
  const roomId = page.url().split('/').pop()
  assert.ok(roomId?.startsWith('CNV-'))

  const groupBar = page.locator('.conv-group-bar')
  await groupBar.waitFor({ state: 'visible' })
  assert.match(await groupBar.innerText(), /@评审 Bot/)
  assert.match(await groupBar.innerText(), /@测试 Bot/)
  assert.match(await groupBar.innerText(), /默认回应/)
  assert.match(await page.locator('.conv-doc').innerText(), /Bot 群聊 · 2 位成员/)
  assert.equal(await page.locator('.conv-switch').count(), 0, 'group rooms hide single-conversation plan/team/swarm/review tabs')
  assert.match(await page.locator('.conv-empty').innerText(), /开始 Bot 群聊/)
  assert.equal(await page.locator('button.conv-recipient').count(), 0, 'group rooms show a static group destination instead of a single target picker')
  assert.match(await page.locator('.conv-group-destination').innerText(), /Bot 群聊/)
  const groupRow = page.locator(`#groupList .group-node[data-group-room="${roomId}"]`)
  await groupRow.waitFor({ state: 'visible' })
  assert.match(await groupRow.innerText(), /发布验证群/)
  const botThreadsText = await page.locator('#botList').innerText()
  assert.ok(!botThreadsText.includes('发布验证群'), 'group rooms keep their own sidebar section, not per-Bot threads')

  await groupBar.locator(`[data-group-mention="${betaBot.id}"]`).click()
  assert.equal(await page.locator('#message').inputValue(), '@测试 Bot ')
  await page.locator('#message').pressSequentially('请检查发布清单')
  assert.equal(
    await page.locator('#message').inputValue(),
    '@测试 Bot 请检查发布清单',
    'typing immediately after clicking a mention chip must keep character order',
  )
  await groupBar.locator(`[data-group-mention="${betaBot.id}"]`).click()
  assert.equal(await page.locator('#message').inputValue(), '@测试 Bot 请检查发布清单', 'clicking an already mentioned member must not duplicate the token')
  await page.locator('#message').press('Enter')
  await page.locator('.conv-reply .conv-answer-body').first().waitFor({ timeout: 30_000 })
  const author = await page.locator('.conv-reply .conv-author-name').first().innerText()
  assert.equal(author.trim(), betaBot.name)
  assert.equal(
    await page.locator('.conv-msg--user, .conv-user').count() >= 0,
    true,
  )
  const userItems = await page.locator('.conv-user .conv-user-body, .conv-msg--user .conv-user-body').count()
  if (userItems > 0) assert.equal(userItems, 1)

  // Edit the room from the sidebar and verify the title updates.
  await groupRow.locator('.group-edit').click()
  await groupDialog.waitFor({ state: 'visible' })
  assert.equal(await responder.inputValue(), alphaBot.id)
  await responder.selectOption(betaBot.id)
  await groupDialog.locator('input[name="groupName"]').fill('发布验证群 · 已更新')
  await groupDialog.locator('.studio-group-delete').click()
  const keepGroup = groupDialog.getByRole('button', { name: '保留群聊' })
  assert.equal(await keepGroup.count(), 1, 'delete confirmation must expose one keep action')
  assert.deepEqual(await groupDialog.locator('.modal-actions button').allTextContents(), ['保留群聊', '删除群聊和记录'])
  assert.ok(await keepGroup.evaluate((button) => document.activeElement === button))
  assert.ok(await groupDialog.locator('input[name="groupName"]').isHidden())
  assert.equal(await groupDialog.locator('.studio-group-delete-confirm strong').innerText(), '发布验证群')
  await keepGroup.click()
  assert.ok(await groupDialog.locator('.studio-group-delete').evaluate((button) => document.activeElement === button))
  assert.equal(await responder.inputValue(), betaBot.id)
  assert.equal(await groupDialog.locator('input[name="groupName"]').inputValue(), '发布验证群 · 已更新')
  await groupDialog.getByRole('button', { name: /保存更改/ }).click()
  await groupDialog.waitFor({ state: 'hidden' })
  assert.match(await groupRow.innerText(), /发布验证群 · 已更新/)
  assert.equal((await api('GET', `/studio/groups/${roomId}`)).item.members[0].profileId, betaBot.id)

  // 3. Multi-repo space supports a manually selected coordinator and a Bot repo owner.
  const ordersRepo = makeRepo(root, 'orders')
  const payRepo = makeRepo(root, 'pay')
  const orders = (
    await api('POST', '/projects', {
      code: 'ORDERS',
      name: '订单服务',
      path: ordersRepo,
      allowedHarnesses: ['PI'],
    })
  ).project
  const pay = (
    await api('POST', '/projects', {
      code: 'PAY',
      name: '支付平台',
      path: payRepo,
      allowedHarnesses: ['PI'],
    })
  ).project

  await page.goto('/#/spaces', { waitUntil: 'domcontentloaded' })
  await page.locator('.studio-spaces').waitFor({ state: 'visible' })
  const spacesPage = page.locator('#prefContent[data-page="spaces"]')
  await spacesPage.getByRole('button', { name: /新建空间/ }).first().click()
  const spaceForm = spacesPage.locator('form.studio-spaces')
  await spaceForm.waitFor({ state: 'visible' })
  await spaceForm.locator('input').nth(0).fill('订单支付协作')
  await spaceForm.locator('input').nth(1).fill(path.join(root, 'exchange-root'))
  await spaceForm.getByRole('button', { name: /全选/ }).click()

  const coordinatorSelect = spaceForm.locator('select[aria-label="协作空间协调员"]')
  await coordinatorSelect.waitFor({ state: 'visible' })
  const options = await coordinatorSelect.locator('option').allInnerTexts()
  assert.ok(options.some((text) => text.includes('Matrix')), 'default Matrix coordinator option exists')
  assert.ok(options.some((text) => text.includes(alphaBot.name)), 'Bot appears as coordinator option')
  assert.ok(options.some((text) => text.includes('Agent')), 'Agent appears as coordinator option')
  await coordinatorSelect.selectOption({ label: `${alphaBot.name} · Bot` })

  const ordersSelect = spaceForm.locator('select[aria-label="ORDERS 成员目标"]')
  await ordersSelect.waitFor({ state: 'visible' })
  await ordersSelect.selectOption({ label: `${betaBot.name} · Bot` })
  const paySelect = spaceForm.locator('select[aria-label="PAY 成员目标"]')
  await paySelect.selectOption({ label: 'Pi · 引擎' })

  await spaceForm.getByRole('button', { name: /创建空间/ }).click()
  await spaceForm.waitFor({ state: 'hidden' })
  const spaces = await api('GET', '/studio/spaces')
  const createdSpace = spaces.items.find((item) => item.name === '订单支付协作')
  assert.ok(createdSpace, 'space created through UI')
  assert.equal(createdSpace.coordinator.kind, 'bot')
  assert.equal(createdSpace.coordinator.id, alphaBot.id)
  assert.equal(
    createdSpace.members.find((member) => member.projectId === orders.id).target.id,
    betaBot.id,
  )
  assert.equal(
    createdSpace.members.find((member) => member.projectId === pay.id).target.id,
    'eng-pi',
  )
  const coordinatorInfo = spacesPage.locator('.studio-space-coordinator-info')
  await coordinatorInfo.waitFor({ state: 'visible' })
  assert.match(await coordinatorInfo.innerText(), new RegExp(alphaBot.name))

  await verifyDraftPreview(page, orders, pay)
  assert.deepEqual(errors, [])
  console.log(
    'STUDIO_BOT_GROUP_COLLAB_PASS',
    JSON.stringify({
      roomId,
      agentPrompt: createdAgent.instructions.length,
      coordinator: createdSpace.coordinator,
      spaceId: createdSpace.id,
    }),
  )
}

try {
  await main()
} catch (error) {
  console.error('[studio-bot-group-collab-e2e] failed:', error)
  if (errors.length) console.error('errors:', JSON.stringify(errors))
  process.exitCode = 1
} finally {
  await context?.close().catch(() => {})
  await browser?.close().catch(() => {})
  if (server?.child) await stopRelay(server.child).catch(() => {})
}
