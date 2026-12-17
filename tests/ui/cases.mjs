import assert from 'node:assert/strict'
import { workspaceSmoke } from '../../frontend/scripts/workspace-smoke.mjs'
import { ok, waitFor } from './lib/harness.mjs'
import { button, main, register } from './lib/workspace.mjs'
import { warroomCases } from './warroom.mjs'
import { todoPomodoroCase } from './todo-pomodoro.mjs'
import { blueprintCase } from './blueprint.mjs'
import { stationCase } from './station.mjs'

async function authToken({ page, server, step }) {
  step('unauthorized')
  const [denied] = await Promise.all([
    page.waitForResponse('**/api/v1/bootstrap'),
    page.goto('/'),
  ])
  assert.equal(denied.status(), 401)
  await main(page).getByRole('alert').getByRole('heading', { name: '无法连接本机服务' }).waitFor()

  step('reconnect')
  await page.evaluate(token => localStorage.setItem('relay.token', token), server.token)
  const [reconnected] = await Promise.all([
    page.waitForResponse('**/api/v1/bootstrap'),
    button(page, '重新连接').click(),
  ])
  assert.equal(reconnected.status(), 200)
  assert.equal(reconnected.request().headers().authorization, `Bearer ${server.token}`)
  await button(page, '接入本机仓库').waitFor()
  await page.reload()
  await page.getByRole('heading', { name: '协作驾驶舱' }).waitFor()
}

async function settings({ page, api, step }) {
  await page.goto('/')
  const dialog = page.getByRole('dialog', { name: /控制台设置/ })
  const concurrency = dialog.getByRole('spinbutton', { name: '并发上限' })
  const status = text => dialog.getByRole('status').filter({ hasText: text }).waitFor()
  const config = async () => ok(await api('GET', '/config'), 'read saved config').config
  const open = async () => {
    await button(page, '引擎设置').click()
    await button(dialog, 'PI').click()
  }
  step('probe')
  await open()
  await button(dialog, '探测全部').click()
  await status('探测完成')
  const engines = (await config()).harnesses
  assert.deepEqual(engines.map(engine => engine.harness).sort(), ['DSH', 'OPENCODE', 'PI'])
  assert.ok(engines.every(engine => engine.status === 'online' && engine.lastProbeAt))

  step('save-and-reload')
  const original = await concurrency.inputValue()
  assert.equal(original, '3')
  await concurrency.fill('4')
  await button(dialog, '保存平台配置').click()
  await status('配置已保存')
  assert.equal((await config()).harnesses.find(engine => engine.harness === 'PI').maxConcurrency, 4)
  await page.reload()
  await open()
  assert.equal(await concurrency.inputValue(), '4')

  step('confirm-reset')
  await button(dialog, '恢复默认').click()
  await button(dialog.getByRole('alert'), '确认恢复').click()
  await status('已恢复默认值')
  assert.equal(await concurrency.inputValue(), original)
  assert.equal((await config()).harnesses.find(engine => engine.harness === 'PI').maxConcurrency, Number(original))
}

async function agentProfiles(ctx) {
  const { page, api, step } = ctx
  const project = await register(ctx, 'DOCS', '文档仓库')
  const name = '验收文档助手'
  const agents = async () => ok(await api('GET', '/agents'), 'agents').items
  const assignment = async () => ok(await api('GET', '/projects'), 'projects').items
    .find(repo => repo.id === project.id).agentId
  const dialog = page.getByRole('dialog')
  await page.goto('/')
  await page.getByRole('heading', { name: '协作驾驶舱' }).waitFor()
  step('create')
  await button(page, '公共智能体').click()
  await button(dialog, '新建智能体').click()
  await dialog.getByLabel('智能体名称').fill(name)
  await dialog.getByLabel('角色').fill('文档维护')
  await dialog.getByLabel('系统提示词').fill('维护仓库说明，保持接口示例同步。')
  await button(dialog, '创建智能体').click()
  await dialog.getByRole('switch', { name: `启用 ${name}`, checked: true }).waitFor()
  const agent = (await agents()).find(item => item.name === name)
  assert.equal(agent.harness, 'PI')

  step('bind-and-unbind')
  await dialog.getByRole('button', { name: /^本机仓库/ }).click()
  const select = dialog.getByRole('combobox', { name: '默认公共智能体' })
  await select.selectOption(agent.id)
  await waitFor(async () => (await assignment()) === agent.id, 'agent bound')
  await select.selectOption('')
  await waitFor(async () => !(await assignment()), 'agent unbound')
  await dialog.getByRole('button', { name: /^公共智能体/ }).click()
  await button(dialog, `删除 ${name}`).click()
  await button(dialog.getByRole('alert'), '确认删除').click()
  await waitFor(async () => !(await agents()).some(item => item.id === agent.id), 'agent removed')
}

async function desktopShell({ page, step }) {
  const prevented = () => page.evaluate(() => {
    const modifier = /Mac/.test(navigator.platform) ? { metaKey: true } : { ctrlKey: true }
    return [
      new KeyboardEvent('keydown', { key: 'F5', cancelable: true }),
      new KeyboardEvent('keydown', { key: 'p', cancelable: true, ...modifier }),
      new MouseEvent('contextmenu', { cancelable: true }),
      new KeyboardEvent('keydown', { key: 'f', cancelable: true, ...modifier }),
    ].map(event => !document.dispatchEvent(event))
  })
  step('web-native-shortcuts')
  await page.goto('/')
  await button(page, '接入本机仓库').waitFor()
  assert.deepEqual(await prevented(), [false, false, false, false])
  assert.equal(await page.getByRole('dialog').count(), 0)

  step('embedded-desktop-shortcuts')
  await page.addInitScript(() => {
    window.relayDesktop = { isDesktop: true, minimize() {}, toggleMaximize() {}, close() {} }
  })
  await page.reload()
  await button(page, '接入本机仓库').waitFor()
  await button(page, '最小化').waitFor()
  assert.deepEqual(await prevented(), [true, true, true, true])
  await page.getByRole('dialog', { name: 'Agent 消息流' }).waitFor()
  await page.keyboard.press('Escape')
  await page.getByRole('dialog').waitFor({ state: 'hidden' })
}

export const cases = [
  {
    id: 'workspace', suite: 'console', coordinator: true, run: workspaceSmoke,
    expectedHttpError: /^POST \/api\/v1\/missions\/[^/]+\/messages 503$/,
  },
  {
    id: 'auth-token', suite: 'console', authToken: 'relay-ui-test-token', run: authToken,
    expectedHttpError: /^GET \/api\/v1\/(bootstrap|events\/stream) 401$/,
  },
  { id: 'settings-persistence', suite: 'console', run: settings },
  { id: 'agent-profiles', suite: 'console', run: agentProfiles },
  { id: 'desktop-shell', suite: 'console', run: desktopShell },
  blueprintCase,
  stationCase,
  ...warroomCases,
  todoPomodoroCase,
]
