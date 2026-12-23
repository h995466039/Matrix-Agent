// Browser smoke for the V5 multi-project collaboration surface.
// Run after `npm run build`: node tests/e2e/v5-collaboration-ui.mjs
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { launchBrowser } from '../ui/lib/harness.mjs'

const here = fileURLToPath(new URL('.', import.meta.url))
const repoRoot = resolve(here, '..', '..')
const { createRelayApp } = await import('../../backend/dist/app.js')

function makeRepo(path, file, content) {
  fs.mkdirSync(join(path, 'src'), { recursive: true })
  writeFileSync(join(path, file), content, 'utf8')
  execFileSync('git', ['init', '-b', 'main'], { cwd: path, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'ui@example.com'], { cwd: path, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'UI Test'], { cwd: path, stdio: 'ignore' })
  execFileSync('git', ['add', '.'], { cwd: path, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'fixture'], { cwd: path, stdio: 'ignore' })
  return realpathSync.native(path)
}

function selectedOptionText(locator) {
  return locator.evaluate((element) => element.selectedOptions[0]?.textContent?.trim() ?? '')
}

function hashQuery(url) {
  const hash = new URL(url).hash
  const index = hash.indexOf('?')
  return new URLSearchParams(index >= 0 ? hash.slice(index + 1) : '')
}

const parent = realpathSync.native(tmpdir())
const root = mkdtempSync(join(parent, 'relay-v5-collab-ui-'))
const screenshotDir = process.env.RELAY_V5_SCREENSHOT_DIR
if (screenshotDir) mkdirSync(screenshotDir, { recursive: true })
const webRepo = makeRepo(
  join(root, 'orders-repo'),
  'src/orders.ts',
  'export function createOrder() {\n  return 1\n}\n',
)
const apiRepo = makeRepo(
  join(root, 'payments-repo'),
  'src/payments.ts',
  'export function syncOrder() {\n  return true\n}\n',
)

const fixturePath = join(repoRoot, 'backend', 'test', 'fixtures', 'fake-pi.mjs')
const fixtureSource = fs.readFileSync(fixturePath, 'utf8')
const summaryInit = "let summary = '只读调查完成：已读取仓库文件。'"
assert.equal(fixtureSource.split(summaryInit).length - 1, 1, 'fake-pi summary initializer must be unique')
const teamPlan = {
  summary: '修复下单幂等契约并同步订单接口',
  steps: [
    {
      key: 'web-contract',
      projectCode: 'WEB',
      access: 'write',
      dependsOn: [],
      title: '补齐下单幂等契约与实现',
      description: '在 WEB 中补齐幂等键校验并更新契约测试。',
      acceptance: ['重复提交返回同一订单', 'WEB 测试通过'],
    },
    {
      key: 'api-sync',
      projectCode: 'API',
      access: 'write',
      dependsOn: ['web-contract'],
      title: '同步订单接口与回归测试',
      description: 'API 消费新契约并补齐回归测试。',
      acceptance: ['接口契约与 WEB 一致', 'API 测试通过'],
    },
  ],
}
const teamReply = `调查完成。\n\`\`\`json v5-plan\n${JSON.stringify(teamPlan)}\n\`\`\``
const customPi = join(root, 'fake-pi-team.mjs')
writeFileSync(
  customPi,
  fixtureSource.replace(
    summaryInit,
    `let summary = message.includes('只读调查与方案回合') && message.includes('V5_TEAM_PLAN_MARKER') ? ${JSON.stringify(teamReply)} : '只读调查完成：已读取仓库文件。'`,
  ),
  'utf8',
)
const wrapper = (name, script) => {
  const cmd = join(root, `${name}.cmd`)
  writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`, 'utf8')
  return cmd
}

const instance = await createRelayApp({
  env: {},
  dataDir: join(root, 'data'),
  host: '127.0.0.1',
  port: 0,
  probeOnStart: false,
  probeIntervalSec: 0,
  probeTimeoutMs: 5000,
  coordinatorEnabled: false,
  logger: false,
  webDir: join(repoRoot, 'frontend', 'dist'),
  commandOverrides: {
    PI: wrapper('fake-pi', customPi),
    DSH: wrapper('fake-dsh', join(repoRoot, 'backend', 'test', 'fixtures', 'fake-dsh.mjs')),
    OPENCODE: wrapper('fake-opencode', join(repoRoot, 'backend', 'test', 'fixtures', 'fake-opencode.mjs')),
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
const webProject = await register({
  code: 'WEB',
  name: 'Orders',
  path: webRepo,
  allowedHarnesses: ['PI'],
})
const apiProject = await register({
  code: 'API',
  name: 'Payments',
  path: apiRepo,
  allowedHarnesses: ['PI'],
})

let browser
try {
  browser = await launchBrowser(false)
  const context = await browser.newContext({
    baseURL: baseUrl,
    viewport: { width: 1360, height: 900 },
    reducedMotion: 'reduce',
  })
  await context.addInitScript(() => {
    try { window.localStorage.setItem('relay.ui', 'v5') } catch {}
  })
  const page = await context.newPage()
  page.setDefaultTimeout(20_000)
  const shot = async (name) => {
    if (screenshotDir) await page.screenshot({ path: join(screenshotDir, `${name}.png`), fullPage: true })
  }
  const pageErrors = []
  const createRequests = []
  let inputPosts = 0
  page.on('pageerror', (error) => pageErrors.push(String(error)))
  page.on('request', (request) => {
    if (request.method() !== 'POST') return
    const pathname = new URL(request.url()).pathname
    if (pathname === '/api/v1/conversations') {
      createRequests.push(request.postDataJSON())
    } else if (pathname.endsWith('/inputs')) {
      inputPosts += 1
    }
  })

  await page.goto('/#/')
  await page.getByRole('heading', { name: '直接说出你想解决的问题' }).waitFor()
  await page.getByLabel('选择仓库').selectOption({ label: 'WEB · Orders' })
  await page.getByRole('checkbox', { name: /API/ }).check()
  await page.getByText('团队会话 · 2 个仓库').waitFor()
  await page.getByLabel('会话目标').fill('V5_TEAM_PLAN_MARKER 帮我修复下单幂等和接口同步')
  await page.getByRole('button', { name: '开始会话' }).click()
  await page.waitForURL(/#\/conversations\/CNV-/)
  const conversationId = new URL(page.url()).hash.split('/').pop().split('?')[0]
  const createdPayload = createRequests.at(-1)
  assert.deepEqual(
    [...createdPayload.projectIds].sort(),
    [webProject.id, apiProject.id].sort(),
    'multi-select must submit both projectIds',
  )

  const planCard = page.locator('.v5-plan-card')
  await planCard.waitFor()
  await planCard.getByText('补齐下单幂等契约与实现').waitFor()
  await planCard.getByText('同步订单接口与回归测试').waitFor()
  await page.getByRole('tab', { name: /协作/ }).waitFor()
  const pulse = page.locator('.v5-collab-pulse')
  await pulse.waitFor()
  const pulseText = await pulse.innerText()
  assert.match(pulseText, /协作脉搏/)
  assert.match(pulseText, /当前无在途尝试/)
  assert.match(pulseText, /2 个阻塞/)
  assert.match(pulseText, /2 步/)

  const composer = page.getByLabel('会话输入')
  const recipient = page.getByLabel('收件人')
  const action = page.getByLabel('动作')
  const timing = page.getByLabel('发送时机')
  await composer.fill('请核对接口契约边界')
  await recipient.selectOption({ label: 'WEB' })
  await action.selectOption('plan')
  await page.getByRole('button', { name: '生成方案草案' }).waitFor()

  await page.getByRole('tab', { name: /协作/ }).click()
  await page.locator('.v5-star-viewport').waitFor()
  const coordinatorStrip = page.locator('.v5-coordinator-strip')
  await coordinatorStrip.waitFor()
  const coordinatorText = await coordinatorStrip.innerText()
  assert.match(coordinatorText, /自动协调/)
  assert.match(coordinatorText, /等待显式授权/)
  assert.match(coordinatorText, /纳入\s*2/)
  assert.match(coordinatorText, /WEB/)
  assert.match(coordinatorText, /API/)
  assert.match(coordinatorText, /核实 WEB 的现状和接口约束/)
  assert.match(coordinatorText, /调查完成/)
  assert.equal(hashQuery(page.url()).get('surface'), 'collaboration')
  assert.equal(hashQuery(page.url()).get('lens'), 'star')
  assert.equal(await page.locator('.v5-star-node[data-kind="member"]').count(), 2)
  assert.equal(await page.locator('.v5-star-node[data-kind="step"]').count(), 2)
  assert.equal(await page.locator('.v5-star-node button button').count(), 0, 'star nodes must not nest buttons')
  assert.equal(await page.locator('.v5-star-node[data-kind="step"] .v5-star-ask').count(), 2)
  await shot('collab-star')

  await page.evaluate((hash) => {
    window.location.hash = hash
  }, `#/conversations/${conversationId}?surface=collaboration&lens=star&node=step%3Amissing`)
  const missingNote = page.locator('.v5-selection-note')
  await missingNote.waitFor()
  assert.match(await missingNote.innerText(), /未自动改选其他节点/)
  assert.equal(await page.locator('.v5-inspector').count(), 0)
  assert.equal(await page.locator('.v5-star-node[data-selected="true"]').count(), 0)
  await missingNote.getByRole('button', { name: '清除选择' }).click()
  await missingNote.waitFor({ state: 'detached' })
  assert.equal(hashQuery(page.url()).get('node'), null)

  await page.getByLabel('按仓库筛选').selectOption({ label: 'API · Payments' })
  await page.waitForFunction(() => document.querySelectorAll('.v5-star-node').length === 2)
  const filteredStarText = await page.locator('.v5-star-canvas').innerText()
  assert.match(filteredStarText, /API/)
  assert.match(filteredStarText, /同步订单接口与回归测试/)
  assert.doesNotMatch(filteredStarText, /WEB/)
  await page.getByLabel('按仓库筛选').selectOption({ label: '全部仓库' })
  await page.waitForFunction(() => document.querySelectorAll('.v5-star-node').length === 4)

  await page
    .locator('.v5-star-node[data-kind="step"] .v5-star-node-main')
    .filter({ hasText: '同步订单接口与回归测试' })
    .click()
  const inspector = page.locator('.v5-inspector')
  await inspector.waitFor()
  const inspectorText = await inspector.innerText()
  assert.match(inspectorText, /同步订单接口与回归测试/)
  assert.match(inspectorText, /等待显式授权当前计划摘要/)
  assert.match(inspectorText, /等待上游步骤完成/)
  assert.match(inspectorText, /验收/)
  assert.equal(hashQuery(page.url()).get('node')?.startsWith('step:'), true)

  await page.getByRole('tab', { name: '蜂群' }).click()
  await page.locator('.v5-swarm-view').waitFor()
  assert.equal(hashQuery(page.url()).get('lens'), 'swarm')
  assert.equal(await page.locator('.v5-swarm-card').count(), 2)
  const swarmText = await page.locator('.v5-swarm-view').innerText()
  assert.match(swarmText, /WEB · Orders/)
  assert.match(swarmText, /PI 1\.7\.0-fake/)
  assert.match(swarmText, /尝试 #1/)
  assert.match(swarmText, /已完成/)
  assert.match(swarmText, /自动协调/)
  assert.match(swarmText, /纳入/)
  assert.equal(await composer.inputValue(), '请核对接口契约边界')
  assert.equal(await selectedOptionText(recipient), 'WEB')
  assert.equal(await action.inputValue(), 'plan')
  await shot('collab-swarm')

  await page.getByRole('tab', { name: '列表' }).click()
  await page.locator('.v5-collab-list').waitFor()
  assert.equal(await page.locator('.v5-list-row').count(), 4)
  assert.doesNotMatch(await page.locator('.v5-collab-list').innerText(), /```json|"projectCode"/)
  await shot('collab-list')
  const firstRow = page.locator('.v5-list-row').first()
  await firstRow.focus()
  const firstNodeId = await firstRow.getAttribute('data-node-id')
  await page.keyboard.press('ArrowDown')
  await page.waitForFunction(
    (previous) => document.querySelector('.v5-list-row[data-selected="true"]')?.getAttribute('data-node-id') !== previous,
    firstNodeId,
  )
  const movedRow = page.locator('.v5-list-row[data-selected="true"]')
  assert.equal(await movedRow.getAttribute('data-kind'), 'step')
  assert.match(await inspector.innerText(), /补齐下单幂等契约与实现/)

  const apiStepRow = page.locator('.v5-list-row').filter({ hasText: '同步订单接口与回归测试' })
  await apiStepRow.locator('.v5-list-row-main').click()
  await page.waitForFunction(() =>
    document.querySelector('.v5-list-row[data-selected="true"]')?.textContent?.includes('同步订单接口与回归测试'),
  )
  const selectedNodeId = await page.locator('.v5-list-row[data-selected="true"]').getAttribute('data-node-id')
  await page.waitForFunction(
    (key) => !!window.localStorage.getItem(key),
    `relay.v5.draft.${conversationId}`,
  )
  await page.reload()
  await page.locator('.v5-collab-list').waitFor()
  assert.equal(hashQuery(page.url()).get('surface'), 'collaboration')
  assert.equal(hashQuery(page.url()).get('lens'), 'list')
  assert.equal(hashQuery(page.url()).get('node'), selectedNodeId)
  assert.equal(await page.locator('.v5-list-row[data-selected="true"]').getAttribute('data-node-id'), selectedNodeId)
  assert.equal(await page.getByLabel('会话输入').inputValue(), '请核对接口契约边界')
  assert.equal(await selectedOptionText(page.getByLabel('收件人')), 'WEB')
  assert.equal(await page.getByLabel('动作').inputValue(), 'plan')

  const postsBeforeAsk = inputPosts
  await page.locator('.v5-inspector').getByRole('button', { name: '追问 API' }).click()
  const askDialog = page.getByRole('dialog', { name: '确认追问收件人' })
  await askDialog.waitFor()
  assert.match(await askDialog.innerText(), /请核对接口契约边界/)
  await askDialog.getByRole('button', { name: '切换收件人并保留正文' }).click()
  await askDialog.waitFor({ state: 'detached' })
  assert.equal(inputPosts, postsBeforeAsk, 'asking a node must never send automatically')
  assert.equal(await page.getByLabel('会话输入').inputValue(), '请核对接口契约边界')
  assert.equal(await selectedOptionText(page.getByLabel('收件人')), 'API')
  assert.equal(await page.getByLabel('动作').inputValue(), 'ask')
  assert.match(await page.locator('.v5-composer-refs').innerText(), /关于：同步订单接口与回归测试/)

  await page
    .locator('.v5-list-row[data-kind="member"]')
    .filter({ hasText: 'WEB' })
    .locator('.v5-list-row-main')
    .click()
  const locateButton = page.locator('.v5-inspector').getByRole('button', { name: '定位到会话' }).first()
  await locateButton.waitFor()
  await locateButton.click()
  await page.locator('.v5-timeline').waitFor()
  assert.equal(hashQuery(page.url()).get('surface'), null)
  assert.equal(await page.getByLabel('会话输入').inputValue(), '请核对接口契约边界')
  assert.match(await page.locator('.v5-composer-refs').innerText(), /关于：同步订单接口与回归测试/)

  await page.getByRole('tab', { name: /协作/ }).click()
  await page.locator('.v5-collab-list').waitFor()
  if (await page.getByRole('button', { name: '清除全部' }).count()) {
    await page.getByRole('button', { name: '清除全部' }).click()
  }
  await page.getByLabel('会话输入').fill('V5_SLEEP WEB 继续只读调查')
  await page.getByLabel('收件人').selectOption({ label: 'WEB' })
  await page.getByLabel('动作').selectOption('ask')
  await page.getByLabel('发送时机').selectOption('auto')
  await page.locator('.v5-composer .v5-primary').click()
  await page.waitForFunction(() => {
    const button = [...document.querySelectorAll('button')].find((entry) => entry.textContent?.includes('停止本轮'))
    return !!button && !button.disabled
  })

  await page.getByLabel('会话输入').fill('V5_SLEEP API 继续只读调查')
  await page.getByLabel('收件人').selectOption({ label: 'API' })
  await page.getByLabel('动作').selectOption('ask')
  await page.getByLabel('发送时机').selectOption('auto')
  await page.locator('.v5-composer .v5-primary').click()
  await page.locator('.v5-run-status').getByText(/正在执行 2 路/).waitFor()
  const multiStop = page.getByRole('button', { name: '停止本轮（2 路）' })
  await multiStop.waitFor()
  assert.equal(await multiStop.isEnabled(), true)
  const targetText = await page.locator('.v5-run-targets').innerText()
  assert.match(targetText, /WEB:ATT-/)
  assert.match(targetText, /API:ATT-/)

  await page.getByLabel('收件人').selectOption({ label: 'WEB' })
  await page.getByLabel('会话输入').fill('多路插话检查')
  await page.waitForFunction(() =>
    document.querySelector('select[aria-label="发送时机"] option[value="steer"]')?.getAttribute('aria-disabled') === 'false',
  )
  await page.getByLabel('发送时机').selectOption('steer')
  await page.getByLabel('收件人').selectOption({ label: '自动' })
  await page.locator('.v5-steer-note').waitFor()
  assert.match(await page.locator('.v5-steer-note').innerText(), /多路并行时无法确定插话目标/)
  assert.equal(await page.locator('.v5-composer .v5-primary').isDisabled(), true)
  await page.getByLabel('发送时机').selectOption('after_turn')
  await multiStop.click()
  await page.locator('.v5-state-tag').filter({ hasText: '已暂缓' }).waitFor()
  await page.waitForFunction(() => document.body.innerText.includes('本轮已停止'))
  assert.equal(await page.getByRole('button', { name: '恢复调度' }).isEnabled(), true)

  await page.setViewportSize({ width: 760, height: 820 })
  await page.locator('.v5-collab-list').waitFor()
  await page.locator('.v5-inspector').getByRole('button', { name: '关闭检查器' }).click()
  await page.locator('.v5-inspector').waitFor({ state: 'detached' })
  const narrowHeights = await page.evaluate(() => ({
    viewport: window.innerHeight,
    collabBody: document.querySelector('.v5-collab-body')?.getBoundingClientRect().height ?? 0,
    stage: document.querySelector('.v5-collab-stage')?.getBoundingClientRect().height ?? 0,
    list: document.querySelector('.v5-collab-list')?.getBoundingClientRect().height ?? 0,
    coordinator: document.querySelector('.v5-coordinator-strip')?.getBoundingClientRect().height ?? 0,
  }))
  assert.equal(narrowHeights.collabBody >= 300, true, JSON.stringify(narrowHeights))
  assert.equal(narrowHeights.stage >= 300, true, JSON.stringify(narrowHeights))
  assert.equal(narrowHeights.list >= 300, true, JSON.stringify(narrowHeights))
  await page
    .locator('.v5-list-row')
    .filter({ hasText: '同步订单接口与回归测试' })
    .locator('.v5-list-row-main')
    .click()
  await page.locator('.v5-inspector').waitFor()
  const layout = await page.evaluate(() => {
    const inspector = document.querySelector('.v5-inspector')?.getBoundingClientRect()
    const inspectorBody = document.querySelector('.v5-inspector-body')?.getBoundingClientRect()
    return {
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      inspectorLeft: inspector?.left ?? -1,
      inspectorWidth: inspector?.width ?? 0,
      inspectorHeight: inspector?.height ?? 0,
      inspectorBodyHeight: inspectorBody?.height ?? 0,
    }
  })
  assert.equal(layout.scrollWidth <= layout.innerWidth + 1, true, JSON.stringify(layout))
  assert.equal(layout.inspectorLeft >= 0, true, JSON.stringify(layout))
  assert.equal(layout.inspectorWidth <= 760, true, JSON.stringify(layout))
  assert.equal(layout.inspectorHeight >= 700, true, JSON.stringify(layout))
  assert.equal(layout.inspectorBodyHeight >= 300, true, JSON.stringify(layout))
  await shot('collab-narrow')

  await page.locator('.v5-inspector').getByRole('button', { name: '关闭检查器' }).click()
  await page.evaluate((hash) => {
    window.location.hash = hash
  }, `#/conversations/${conversationId}?view=activity`)
  await page.locator('.v5-swarm-view').waitFor()
  assert.equal(await page.locator('.v5-swarm-card').count(), 2)
  const narrowSwarm = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }))
  assert.equal(narrowSwarm.scrollWidth <= narrowSwarm.innerWidth + 1, true, JSON.stringify(narrowSwarm))

  await page.evaluate((hash) => {
    window.location.hash = hash
  }, `#/conversations/${conversationId}?surface=collaboration&lens=star`)
  await page.locator('.v5-star-viewport').waitFor()
  assert.equal(await page.locator('.v5-star-node').count(), 4)
  const narrowStar = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }))
  assert.equal(narrowStar.scrollWidth <= narrowStar.innerWidth + 1, true, JSON.stringify(narrowStar))

  await page.evaluate((hash) => {
    window.location.hash = hash
  }, `#/conversations/${conversationId}?view=delivery`)
  await page.locator('.v5-collab-list').waitFor()
  assert.equal(await page.locator('.v5-list-row').count(), 4)

  assert.deepEqual(pageErrors, [])
  console.log('V5 COLLABORATION UI SMOKE PASS', JSON.stringify({
    conversationId,
    projects: ['WEB', 'API'],
    lenses: ['star', 'swarm', 'list'],
    multiTargetStop: true,
    responsiveWidth: 760,
  }))
  await context.close()
} finally {
  if (browser) await browser.close()
  await instance.close()
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 })
  } catch {
    // Best effort cleanup of the temporary fixture.
  }
}
