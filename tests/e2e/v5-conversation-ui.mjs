// Browser smoke for the V5 ConversationPage using the shipped build and the
// deterministic fake CLI fixtures from backend/test/fixtures.
// Run after `npm run build`: node tests/e2e/v5-conversation-ui.mjs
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

const parent = realpathSync.native(tmpdir())
const root = mkdtempSync(join(parent, 'relay-v5-ui-'))
const repo = join(root, 'orders-repo')
fs.mkdirSync(join(repo, 'src'), { recursive: true })
fs.writeFileSync(join(repo, 'src', 'orders.ts'), 'export function createOrder() {\n  return 1\n}\n', 'utf8')
execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' })
execFileSync('git', ['config', 'user.email', 'ui@example.com'], { cwd: repo, stdio: 'ignore' })
execFileSync('git', ['config', 'user.name', 'UI Test'], { cwd: repo, stdio: 'ignore' })
execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' })
execFileSync('git', ['commit', '-m', 'fixture'], { cwd: repo, stdio: 'ignore' })
const wrapper = (name) => {
  const script = join(repoRoot, 'backend', 'test', 'fixtures', `${name}.mjs`)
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
    PI: wrapper('fake-pi'),
    DSH: wrapper('fake-dsh'),
    OPENCODE: wrapper('fake-opencode'),
  },
})
await instance.app.listen({ host: '127.0.0.1', port: 0 })
const address = instance.app.server.address()
const baseUrl = `http://127.0.0.1:${address.port}`

let browser
try {
  browser = await launchBrowser(false)
  const context = await browser.newContext({ baseURL: baseUrl, viewport: { width: 1360, height: 900 }, reducedMotion: 'reduce' })
  await context.addInitScript(() => {
    try { window.localStorage.setItem('relay.ui', 'v5') } catch {}
  })
  const page = await context.newPage()
  page.setDefaultTimeout(20_000)
  const pageErrors = []
  page.on('pageerror', (error) => pageErrors.push(String(error)))

  // Home -> start conversation -> real read-only investigation reply.
  await page.goto('/#/')
  await page.getByRole('heading', { name: '直接说出你想解决的问题' }).waitFor()
  await page.locator('.v5-empty-projects').getByRole('button', { name: '接入本地仓库' }).click()
  const registerDialog = page.getByRole('dialog', { name: '注册本机仓库' })
  await registerDialog.waitFor()
  await registerDialog.getByLabel('本机 Git 仓库路径').fill(repo)
  await registerDialog.getByLabel('显示名称').fill('Orders')
  await registerDialog.getByLabel('仓库代码').fill('WEB')
  await registerDialog.getByRole('button', { name: '仅 PI' }).click()
  await registerDialog.getByRole('button', { name: '注册仓库', exact: true }).click()
  await registerDialog.waitFor({ state: 'hidden' })
  await page.getByLabel('选择仓库').selectOption({ label: 'WEB · Orders' })
  const goal = page.getByLabel('会话目标')
  await goal.fill('V5_FILE_MARKER 为什么重复下单？请只读调查 src/orders.ts')
  await goal.press('Enter')
  await page.waitForURL(/#\/conversations\/CNV-/)
  await page.getByText('调查结论：src/orders.ts 第 12 行').waitFor()
  await page.getByText('上下文由 Matrix 重建').first().waitFor()
  assert.equal(new URL(page.url()).hash.startsWith('#/conversations/'), true)
  const conversationId = new URL(page.url()).hash.split('/').pop()

  // Single composer busy queue + queue strip + stop current run (real UI controls).
  const composer = page.getByLabel('会话输入')
  await composer.fill('V5_SLEEP 请持续只读调查')
  await composer.press('Enter')
  await page.getByRole('button', { name: /停止本轮/ }).waitFor()
  await page.waitForFunction(() => {
    const button = [...document.querySelectorAll('button')].find((entry) => entry.textContent?.includes('停止本轮'))
    return !!button && !button.disabled
  })
  const timelineTextBefore = await page.locator('.v5-timeline').innerText()
  await composer.fill('排队补充：请检查幂等键')
  await composer.press('Enter')
  await page.locator('.v5-queue-strip').getByText('排队补充：请检查幂等键').waitFor()
  await page.getByRole('status').filter({ hasText: /回执|本轮结束后/ }).first().waitFor()
  // Edit the queued input inline.
  await page.locator('.v5-queue-strip').getByRole('button', { name: '编辑' }).click()
  const editBox = page.getByLabel('编辑排队输入')
  await editBox.fill('已编辑：请检查幂等键并给出结论')
  await page.locator('.v5-queue-strip').getByRole('button', { name: '保存' }).click()
  await page.locator('.v5-queue-strip').getByText('已编辑：请检查幂等键并给出结论').waitFor()
  // Stop this turn: writes hold first, then confirms terminal state.
  await page.getByRole('button', { name: '停止本轮' }).click()
  await page.locator('.v5-state-tag').filter({ hasText: '已暂缓' }).waitFor()
  await page.getByRole('button', { name: '恢复调度' }).waitFor()
  await page.waitForFunction(() => document.body.innerText.includes('本轮已停止'))
  assert.ok(await page.locator('.v5-queue-strip').isVisible())
  assert.ok((await page.locator('.v5-queue-strip').innerText()).includes('已编辑：请检查幂等键并给出结论'))
  // Resume dispatch, then pause and cancel with impact confirmation dialog.
  await page.getByRole('button', { name: '恢复调度' }).click()
  await page.locator('.v5-state-tag').filter({ hasText: '进行中' }).waitFor()
  await page.getByRole('button', { name: '暂缓后续' }).click()
  await page.locator('.v5-state-tag').filter({ hasText: '已暂缓' }).waitFor()
  await page.getByRole('button', { name: '取消会话' }).click()
  const dialog = page.getByRole('dialog', { name: '取消会话确认' })
  await dialog.waitFor()
  const dialogText = await dialog.innerText()
  assert.match(dialogText, /在途执行尝试/)
  assert.match(dialogText, /未送达输入/)
  await dialog.getByRole('button', { name: '确认取消会话' }).click()
  await page.locator('.v5-state-tag').filter({ hasText: '已取消' }).waitFor()
  assert.equal(await composer.isDisabled(), true)
  assert.ok((await page.locator('.v5-banner.is-danger').innerText()).includes('会话已取消'))

  // A03 plan card -> explicit authorization -> change/test cards in a second conversation.
  await page.getByRole('button', { name: /新建会话/ }).click()
  await page.getByRole('heading', { name: '直接说出你想解决的问题' }).waitFor()
  await page.getByLabel('会话输入').count()
  await page.getByLabel('会话目标').fill('V5_PLAN_MARKER 帮我修一下 createOrder 幂等')
  await page.getByRole('button', { name: '开始会话' }).click()
  await page.waitForURL(/#\/conversations\/CNV-/)
  const planCard = page.locator('.v5-plan-card')
  await planCard.waitFor()
  await planCard.getByText('执行方案 v1').waitFor()
  await page.locator('.v5-run-status').getByText('方案 v1 待授权，等待你的确认').waitFor()
  await planCard.getByRole('button', { name: '确认并授权计划 v1' }).click()
  await page.locator('.v5-change-card').waitFor()
  await page.locator('.v5-change-card .v5-change-files').getByText('v5-change.txt', { exact: true }).waitFor()
  await page.locator('.v5-test-card .v5-test-counts .v5-add').getByText('2 通过', { exact: true }).waitFor()
  await planCard.getByText('已授权当前摘要').waitFor()
  assert.equal(fs.existsSync(join(repo, 'v5-change.txt')), false)
  assert.ok((await page.locator('.v5-context-drawer').innerText()).includes('已授权'))

  assert.deepEqual(pageErrors, [])
  console.log('V5 UI SMOKE PASS', JSON.stringify({ conversationId, plan: 'authorized+executed', canceledDialog: true }))
  await context.close()
} finally {
  if (browser) await browser.close()
  await instance.close()
  try { rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 }) } catch { /* best effort */ }
}
