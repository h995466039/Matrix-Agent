import { chromium } from 'playwright'

// End-to-end click test for the HP multi-service demo.
// Preconditions: backend on 127.0.0.1:4080 with a fresh data dir and the fake CLI
// commands from backend/test/fixtures, plus Vite on 127.0.0.1:5173.
// Optional: PLAYWRIGHT_CHROMIUM_EXECUTABLE=/path/to/chrome when browsers are not
// installed through `npx playwright install chromium`.

const BASE = 'http://127.0.0.1:5173'
const API = 'http://127.0.0.1:4080/api/v1'
const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function api(path, init) {
  const response = await fetch(`${API}${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  })
  const body = await response.json()
  if (!body.ok) throw new Error(`${path}: ${JSON.stringify(body.error)}`)
  return body.data
}

async function waitRun(runId, states, timeout = 30000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const data = await api(`/runs/${runId}`)
    if (states.includes(data.run.state)) return data.run
    await sleep(250)
  }
  const latest = await api(`/runs/${runId}`)
  throw new Error(`run ${runId} did not reach ${states}; latest=${latest.run.state} ${latest.run.currentActivity}`)
}

async function snapshot() {
  const missions = await api('/missions')
  const mission = missions.items.find((item) => item.name === 'Guest checkout HP')
  if (!mission) throw new Error('mission not found')
  return api(`/missions/${mission.id}/collaboration`)
}

const browser = await chromium.launch({
  ...(executablePath ? { executablePath } : {}),
  headless: true,
})
const page = await browser.newPage({ viewport: { width: 1680, height: 1150 } })
const errors = []
page.on('pageerror', (error) => errors.push(String(error)))
page.on('console', (message) => {
  if (message.type() === 'error') errors.push(message.text())
})

try {
  await page.goto(BASE, { waitUntil: 'networkidle' })
  console.log('STEP opened app')

  // ---- Register three repositories through the UI ----
  await page.getByRole('button', { name: /项目仓库|Projects/ }).first().click()
  await page.waitForTimeout(400)
  const repos = [
    ['WEB', 'HP Web Console', 'F:\\Project\\HP\\web-console'],
    ['ORDERS', 'HP Order Service', 'F:\\Project\\HP\\order-service'],
    ['PAYMENTS', 'HP Payment Service', 'F:\\Project\\HP\\payment-service'],
  ]
  for (const [code, name, path] of repos) {
    await page.getByRole('button', { name: /注册本机仓库|Register repository/ }).first().click()
    const dialog = page.locator('dialog[open]')
    await dialog.getByLabel(/仓库代码|Repository code/).fill(code)
    await dialog.getByLabel(/显示名称|Display name/).fill(name)
    await dialog.getByLabel(/本机绝对路径|Local absolute path/).fill(path)
    const boxes = dialog.getByRole('checkbox')
    if ((await boxes.count()) >= 3) {
      await boxes.nth(0).uncheck()
      await boxes.nth(1).uncheck()
    }
    await dialog.locator('button[type="submit"]').click()
    await page.waitForTimeout(900)
    console.log('STEP registered', code)
  }
  await page.screenshot({ path: 'F:\\temp\\relay-demo\\projects.png', fullPage: true })

  // ---- Create the mission through the UI ----
  await page.getByRole('button', { name: /协作任务|Missions/ }).first().click()
  await page.waitForTimeout(400)
  await page.getByRole('button', { name: /新建协作任务|New mission/ }).first().click()
  const missionDialog = page.locator('dialog[open]')
  const missionInputs = missionDialog.locator('input')
  await missionInputs.nth(0).fill('Guest checkout HP')
  await missionInputs.nth(1).fill('Ada')
  for (const code of ['WEB', 'ORDERS', 'PAYMENTS']) {
    await missionDialog.locator('label.new-mission__project', { hasText: code }).click()
  }
  await missionDialog.locator('textarea').fill('Ship guest checkout across the web console, order service and payment service.')
  await missionDialog.locator('button[type="submit"]').click()
  await page.waitForTimeout(1200)
  console.log('STEP created mission')
  await page.screenshot({ path: 'F:\\temp\\relay-demo\\mission.png', fullPage: true })

  // ---- Collaboration room ----
  await page.getByRole('button', { name: /协作房间|Collab room/ }).first().click()
  await page.waitForTimeout(1200)
  console.log('STEP opened collaboration room')

  // Add WEB -> ORDERS and WEB -> PAYMENTS edges through the UI.
  for (const target of ['ORDERS', 'PAYMENTS']) {
    const edgeForm = page.locator('.edge-form')
    await edgeForm.locator('select').nth(0).selectOption({ label: 'WEB' })
    await edgeForm.locator('select').nth(1).selectOption({ label: target })
    await edgeForm.getByRole('button', { name: /添加依赖边|Add edge/ }).click()
    await page.waitForTimeout(900)
    console.log('STEP edge WEB->' + target)
  }

  // Dispatch the two downstream turns first; both should wait on the dependency.
  for (const target of ['ORDERS', 'PAYMENTS']) {
    await page.locator('.thread-card', { hasText: target }).first().click()
    const form = page.locator('.dispatch-form')
    await form.locator('input').fill(`Build ${target.toLowerCase()} guest checkout`)
    await form.locator('textarea').fill(`Implement the ${target} side of the guest checkout contract.`)
    await form.getByRole('button', { name: /派发回合|Dispatch turn/ }).click()
    await page.waitForTimeout(1000)
    console.log('STEP dispatched downstream', target)
  }

  let snap = await snapshot()
  const ordersTurn = snap.turns.find((run) => run.projectCode === 'ORDERS' && run.turnIndex === 1)
  const paymentTurn = snap.turns.find((run) => run.projectCode === 'PAYMENTS' && run.turnIndex === 1)
  if (!ordersTurn || !paymentTurn) throw new Error('downstream turns missing')
  if (ordersTurn.turnState !== 'pending_dependency' || paymentTurn.turnState !== 'pending_dependency') {
    throw new Error(`downstream turns should be pending, got ${ordersTurn.turnState}/${paymentTurn.turnState}`)
  }
  console.log('STEP downstream pending confirmed')

  // Dispatch the upstream turn with a handoff produced by the fake PI agent.
  const handoffOutbox = {
    schemaVersion: 1,
    status: 'completed',
    summary: 'Defined the guest checkout interface',
    handoff: {
      title: 'Guest checkout API v1',
      kind: 'interface',
      summary: 'POST /orders then POST /payments with public callback URL',
      content: '# Guest Checkout API v1\n\n1. POST /orders -> order id + amountCents\n2. POST /payments -> payment id + callback URL\n3. Web console confirms payment.',
    },
    messages: [{ to: '*', type: 'note', body: 'Checkout contract v1 is frozen for downstream services.' }],
  }
  const encoded = Buffer.from(JSON.stringify(handoffOutbox), 'utf8').toString('base64')
  await page.locator('.thread-card', { hasText: 'WEB' }).first().click()
  const webForm = page.locator('.dispatch-form')
  await webForm.locator('input').fill('Define guest checkout contract')
  await webForm.locator('textarea').fill(`Build the guest checkout UI and publish the interface handoff.\nRELAY_OUTBOX_JSON: ${encoded}`)
  await webForm.getByRole('button', { name: /派发回合|Dispatch turn/ }).click()
  await page.waitForTimeout(1200)

  snap = await snapshot()
  const webTurn = snap.turns.find((run) => run.projectCode === 'WEB' && run.turnIndex === 1)
  if (!webTurn) throw new Error('web turn missing')
  const webWaiting = await waitRun(webTurn.id, ['waiting', 'failed'])
  if (webWaiting.state !== 'waiting') throw new Error(`web turn failed: ${webWaiting.result.summary}`)
  console.log('STEP upstream waiting for acceptance', webTurn.id)

  // Open the run drawer from the turn list, edit the handoff draft, then accept evidence.
  await page.locator('.turn-mini-list button', { hasText: 'WEB' }).first().click()
  await page.waitForTimeout(700)
  const drawer = page.locator('dialog[open]')
  const handoffEditor = drawer.locator('.drawer-handoff')
  if (await handoffEditor.count()) {
    await handoffEditor.locator('summary').click()
    await handoffEditor.locator('textarea').fill('# Checkout API v1\n\nEdited by Playwright before freeze.\n\nPOST /orders then POST /payments.')
    await handoffEditor.getByRole('button', { name: /保存 handoff|Save handoff/ }).click()
    await page.waitForTimeout(800)
    const savedText = await handoffEditor.innerText()
    if (!savedText.includes('已保存') && !savedText.includes('saved')) {
      throw new Error('handoff save feedback missing')
    }
    const detailAfterEdit = await api(`/runs/${webTurn.id}`)
    const editedArtifact = await api(`/artifacts/${detailAfterEdit.run.handoffArtifactId}`)
    if (!editedArtifact.artifact.content.includes('Edited by Playwright')) {
      throw new Error('edited handoff content was not persisted')
    }
    console.log('STEP handoff edited before freeze')
  }
  await drawer.getByRole('tab', { name: /人工干预|Controls/ }).click()
  const accept = drawer.getByRole('button', { name: /验收证据|Accept evidence/ })
  await accept.waitFor({ state: 'visible' })
  if (await accept.isDisabled()) throw new Error('accept evidence is disabled')
  await accept.click()
  await page.waitForTimeout(800)
  await page.screenshot({ path: 'F:\\temp\\relay-demo\\run-accepted.png', fullPage: true })
  await page.keyboard.press('Escape')
  await waitRun(webTurn.id, ['passed'])
  console.log('STEP accepted upstream run')

  const ordersRun = await waitRun(ordersTurn.id, ['waiting', 'failed'], 40000)
  const paymentRun = await waitRun(paymentTurn.id, ['waiting', 'failed'], 40000)
  console.log('STEP downstream started', ordersRun.state, paymentRun.state)
  if (ordersRun.state !== 'waiting' || paymentRun.state !== 'waiting') {
    throw new Error(`downstream did not settle: ${ordersRun.state}/${paymentRun.state}`)
  }

  snap = await snapshot()
  const frozen = snap.edges.every((edge) => edge.state === 'frozen' || edge.state === 'completed')
  if (!frozen) throw new Error('edges were not frozen')
  const missionList = await api('/missions')
  const currentMission = missionList.items.find((item) => item.name === 'Guest checkout HP')
  if (!currentMission) throw new Error('mission missing after creation')
  const missionWithDeps = await api(`/missions/${currentMission.id}`)
  const projectedEdges = missionWithDeps.mission.dependencies.filter((dep) => dep.from === 'WEB')
  if (projectedEdges.length !== 2) throw new Error('mission dependencies were not projected from edges')
  console.log('STEP handoff frozen and downstream reviewed')

  // Produce an escalation from the WEB thread and answer it in the room UI.
  const escalationOutbox = {
    schemaVersion: 1,
    status: 'escalate',
    summary: 'Need the public callback URL',
    messages: [
      {
        to: 'PAYMENTS',
        type: 'question',
        topic: 'callback-url',
        body: 'Who supplies the public callback URL for payment confirmation?',
        requiresHuman: true,
      },
    ],
  }
  const encodedEscalation = Buffer.from(JSON.stringify(escalationOutbox), 'utf8').toString('base64')
  await page.locator('.thread-card', { hasText: 'WEB' }).first().click()
  const escalationForm = page.locator('.dispatch-form')
  await escalationForm.locator('input').fill('Resolve payment callback ownership')
  await escalationForm.locator('textarea').fill(`Decide who owns the callback URL.\nRELAY_OUTBOX_JSON: ${encodedEscalation}`)
  await escalationForm.getByRole('button', { name: /派发回合|Dispatch turn/ }).click()
  await page.waitForTimeout(1200)

  snap = await snapshot()
  const escalatedTurn = snap.turns.find((run) => run.projectCode === 'WEB' && run.turnIndex === 2)
  if (!escalatedTurn) throw new Error('escalation turn missing')
  await waitRun(escalatedTurn.id, ['blocked', 'failed'])
  await page.waitForTimeout(1500)
  const inboxBadge = page.locator('.topbar-inbox__count')
  if ((await inboxBadge.count()) !== 1 || (await inboxBadge.first().innerText()).trim() !== '1') {
    throw new Error('pending escalation badge was not shown')
  }
  console.log('STEP inbox badge shows one pending decision')
  const escalationCard = page.locator('.escalation-card').first()
  await escalationCard.waitFor({ state: 'visible' })
  const escalationText = await escalationCard.innerText()
  if (!escalationText.includes('callback URL')) throw new Error('escalation card text missing')
  await escalationCard.locator('textarea').fill('The web console owns and publishes /checkout/callback.')
  await escalationCard.getByRole('button', { name: /提交裁决|Submit decision/ }).click()
  await page.waitForTimeout(1800)
  const inbox = await api('/inbox?state=pending')
  if (inbox.items.length !== 0) throw new Error('inbox not empty after decision')
  if ((await page.locator('.topbar-inbox__count').count()) !== 0) {
    throw new Error('pending escalation badge did not clear after the decision')
  }
  console.log('STEP escalation resolved in the UI')

  await page.screenshot({ path: 'F:\\temp\\relay-demo\\collaboration-final.png', fullPage: true })

  // Runs page should show collaboration turn metadata and the completed state.
  await page.getByRole('button', { name: /运行节点|Runs/ }).first().click()
  await page.waitForTimeout(700)
  const runsText = await page.locator('body').innerText()
  await page.screenshot({ path: 'F:\\temp\\relay-demo\\runs.png', fullPage: true })
  console.log('RUNS_HAS_COMPLETED', runsText.includes('已完成') || runsText.includes('Completed'))

  console.log('ERRORS', JSON.stringify(errors))
  console.log('SMOKE_OK')
} catch (error) {
  console.error('SMOKE_FAILED', error)
  await page.screenshot({ path: 'F:\\temp\\relay-demo\\failure.png', fullPage: true })
  console.error('PAGE_TEXT', (await page.locator('body').innerText()).slice(0, 4000))
  process.exitCode = 1
} finally {
  await browser.close()
}
