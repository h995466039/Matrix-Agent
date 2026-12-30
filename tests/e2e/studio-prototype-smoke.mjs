// Browser smoke for the Matrix Studio prototype frontend.
// Run after `npm run build`: node tests/e2e/studio-prototype-smoke.mjs
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import {
  launchBrowser,
  makeRoot,
  repoRoot,
  startRelay,
  stopRelay,
} from '../ui/lib/harness.mjs'

if (!existsSync(join(repoRoot, 'frontend', 'dist', 'index.html'))) {
  console.error('frontend/dist is missing. Run `npm run build` first.')
  process.exit(2)
}

async function gotoNewSession(page) {
  await page.goto('/#/', { waitUntil: 'domcontentloaded' })
  await page.locator('#bar').waitFor({ state: 'visible' })
  await page.waitForFunction(
    () => Boolean(document.querySelector('.new-thread, #doc')),
    null,
    { timeout: 20_000 },
  )
  const fresh = page.locator('.new-thread')
  if (!(await fresh.isVisible().catch(() => false))) {
    const create = page.locator('#hNav .create[data-action="new"], #navRail [data-action="new"]').first()
    await create.waitFor({ state: 'visible' })
    await create.click()
  }
  await fresh.waitFor({ state: 'visible' })
  return fresh
}

async function assertFreshPrototype(page) {
  const fresh = await gotoNewSession(page)
  await fresh.getByRole('heading', { level: 1, name: '从哪里开始？' }).waitFor({ state: 'visible' })
  assert.equal(
    await page.getByText('想找谁帮忙？').count(),
    0,
    'legacy new-session title must not render',
  )

  const brandArt = fresh.locator('.brand-art')
  await brandArt.waitFor({ state: 'visible' })
  // Orca-style quiet brand mark: one small logo tile + title + subtitle, no waveform.
  assert.equal(await fresh.locator('.brand-art > svg').count(), 0, 'legacy waveform svg must be removed')
  assert.equal(await fresh.locator('.brand-art .waves, .brand-art .ripple').count(), 0, 'legacy wave nodes must be removed')
  const brandMark = brandArt.locator('> span')
  await brandMark.waitFor({ state: 'visible' })
  assert.equal(await brandMark.locator('svg').count(), 1, 'brand mark icon must render')
  const brandBoxes = await brandArt.evaluate((root) => {
    const rootRect = root.getBoundingClientRect()
    const tile = root.querySelector(':scope > span')?.getBoundingClientRect()
    const title = root.querySelector('h1')?.getBoundingClientRect()
    const subtitle = root.querySelector('.brand-sub')?.getBoundingClientRect()
    return { rootRect, tile, title, subtitle }
  })
  assert.ok(brandBoxes.tile && brandBoxes.title && brandBoxes.subtitle, 'brand mark, title and subtitle must exist')
  const brandCenter = brandBoxes.rootRect.left + brandBoxes.rootRect.width / 2
  assert.ok(
    Math.abs(brandBoxes.tile.left + brandBoxes.tile.width / 2 - brandCenter) <= 2,
    'brand mark icon must be centered above the title',
  )
  assert.ok(
    brandBoxes.tile.bottom <= brandBoxes.title.top + 1,
    'brand mark icon must stack above the title without overlap',
  )
  assert.ok(
    brandBoxes.title.bottom <= brandBoxes.subtitle.top + 1,
    'title must stack above the subtitle without overlap',
  )

  for (const selector of [
    '.conv-targets',
    '.conv-target-card',
    '.conv-targets-empty',
    '.conv-suggestions',
    '.conv-recent-section',
    '.ns-recent',
  ]) {
    assert.equal(
      await fresh.locator(selector).count(),
      0,
      `legacy fresh-session block ${selector} must be gone`,
    )
  }
  const freshText = await fresh.innerText()
  for (const legacy of [
    '想找谁帮忙',
    '选择收件人',
    '试试：',
    '提问',
    '排查问题',
    '写代码',
    '最近会话',
  ]) {
    assert.ok(
      !freshText.includes(legacy),
      `legacy fresh-session option/text "${legacy}" must be gone`,
    )
  }

  const quick = fresh.locator('.quick-commands.start-actions')
  assert.equal(await quick.count(), 1, 'fresh session must render one prototype start-actions row')
  await quick.waitFor({ state: 'visible' })
  assert.equal(
    await quick.locator('button').count(),
    6,
    'fresh session exposes exactly the prototype start actions',
  )
  const quickText = await quick.innerText()
  for (const expected of [
    '/agent',
    '选成员',
    '/bot',
    '找助手',
    '/team',
    '邀请协作',
    '/plan',
    '做计划',
    'AI 编排',
    '技能库',
  ]) {
    assert.ok(
      quickText.includes(expected),
      `fresh start actions missing "${expected}": ${quickText}`,
    )
  }

  const textarea = fresh.locator('textarea').first()
  await textarea.waitFor({ state: 'visible' })
  return { fresh, textarea, quick }
}

async function assertCollaborationPreview(page) {
  const bench = page.locator('#hBench')
  const flow = bench.locator('[data-bench-body="flow"]')
  await flow.waitFor({ state: 'visible' })
  await flow.locator('[data-node-id="system-one"]').filter({ hasText: 'Laya Multilingual' }).waitFor()
  assert.match(await flow.innerText(), /模型协作预览.+System One.+Laya Multilingual/s)
  const graph = flow.getByRole('group', { name: '任务流' })
  const decision = graph.locator('[data-node-id="system-one"]')
  assert.equal(await graph.locator('path[data-edge-from="main"][data-edge-to="system-one"]').count(), 1)
  const nodeIds = await graph.locator('[data-node-id]').evaluateAll((nodes) => nodes.map((node) => node.dataset.nodeId))
  assert.deepEqual(nodeIds, ['main', 'system-one'], 'A new chat only shows the bound models')
  assert.doesNotMatch(await flow.innerText(), /工程任务示意|Engineering preview/)
  await decision.click()
  assert.equal(await decision.getAttribute('aria-pressed'), 'true')
  assert.match(await flow.locator('.flow-details').innerText(), /System One.+本机/s)
  await decision.press('Escape')
  assert.equal(await flow.locator('.flow-details').count(), 0)
  assert.equal(await bench.locator('#bench-subtab-flow').getAttribute('aria-selected'), 'true')
  await bench.locator('.bench-close').click()
  await bench.waitFor({ state: 'hidden' })
  await page.locator('#benchRail').waitFor({ state: 'visible' })
  const toggle = page
    .locator('#bar [data-action="bench"], #bar button[aria-controls="hBench"]')
    .first()
  if (await toggle.count()) {
    const expanded = await toggle.getAttribute('aria-expanded')
    if (expanded !== null) {
      assert.equal(expanded, 'false', 'workbench toggle reports the collapsed state')
    }
  }
  await page.locator('#benchRail [data-rail-tab="flow"]').click()
  await flow.waitFor({ state: 'visible' })
}

async function assertCollaborationSettings(page) {
  const bench = page.locator('#hBench')
  const flow = bench.locator('[data-bench-body="flow"]')
  const shortcut = page.locator('#benchRail [data-rail-tab="flow"]')
  const desktop = page.viewportSize()
  const compact = { ...desktop, width: 920 }
  await flow.getByRole('button', { name: 'System One 设置' }).click()
  const settings = page.locator('dialog#panel.preferences[open]')
  const enabled = settings.getByRole('switch', { name: '启用 System One' })
  const save = settings.getByRole('button', { name: '保存设置' })
  await enabled.waitFor({ state: 'visible' })
  assert.equal(await enabled.getAttribute('aria-checked'), 'true')
  await settings.getByRole('button', { name: '检查连接', exact: true }).waitFor({ state: 'visible' })
  assert.doesNotMatch(await settings.innerText(), /固定测试题/)

  // Switching to an overlay drawer while settings is open must preserve the desktop layout.
  await page.setViewportSize(compact)
  await bench.waitFor({ state: 'hidden' })
  await page.setViewportSize(desktop)
  await flow.waitFor({ state: 'visible' })

  await enabled.click()
  await save.click()
  await flow.waitFor({ state: 'detached' })
  await shortcut.waitFor({ state: 'detached' })
  await bench.waitFor({ state: 'hidden' })
  await enabled.click()
  await save.click()
  await flow.waitFor({ state: 'visible' })
  await page.keyboard.press('Escape')
  await settings.waitFor({ state: 'hidden' })

  // An explicit close, on the other hand, persists across the same resize.
  await bench.locator('.bench-close').click()
  await page.setViewportSize(compact)
  await shortcut.waitFor({ state: 'visible' })
  await page.setViewportSize(desktop)
  await shortcut.click()
  await flow.waitFor({ state: 'visible' })
}

async function ensureWorkbenchOpen(page) {
  const bench = page.locator('#hBench')
  if (await bench.isVisible().catch(() => false)) return
  const toggle = page
    .locator('#bar [data-action="bench"], #bar button[aria-controls="hBench"]')
    .first()
  if ((await toggle.count()) && (await toggle.isVisible().catch(() => false))) {
    await toggle.click()
  } else {
    await page.locator('#benchRail [data-rail-tab="diff"]').first().click()
  }
  await bench.waitFor({ state: 'visible' })
}

const root = makeRoot('relay-studio-prototype')
const server = await startRelay({ root })
const browser = await launchBrowser(false)
const pageErrors = []
const consoleErrors = []
const httpErrors = []
let mainContext
let reducedContext

function wireErrors(page, label) {
  page.setDefaultTimeout(20_000)
  page.on('pageerror', (error) => pageErrors.push(`${label}: ${error}`))
  page.on('console', (message) => {
    if (message.type() === 'error' && !/Failed to load resource/i.test(message.text())) {
      consoleErrors.push(`${label}: ${message.text()}`)
    }
  })
  page.on('response', (response) => {
    if (response.status() >= 400) {
      const url = new URL(response.url())
      httpErrors.push(`${label}: ${response.request().method()} ${url.pathname} ${response.status()}`)
    }
  })
}

try {
  // Main flow under normal motion, as in the prototype/screenshot.
  mainContext = await browser.newContext({
    baseURL: server.baseUrl,
    viewport: { width: 1440, height: 900 },
    reducedMotion: 'no-preference',
  })
  const page = await mainContext.newPage()
  wireErrors(page, 'no-preference')

  // 1. Shell + new session screen follows the prototype, not the legacy layout.
  await page.goto('/#/', { waitUntil: 'domcontentloaded' })
  await page.locator('#bar').waitFor({ state: 'visible' })
  await page.locator('#hNav').waitFor({ state: 'visible' })
  await page.locator('#desk').waitFor({ state: 'visible' })
  await page.locator('#status').waitFor({ state: 'visible' })
  const { textarea } = await assertFreshPrototype(page)
  assert.equal(
    await page.evaluate(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches),
    false,
    'main context should run with no-preference',
  )

  // The quiet brand mark has no legacy waveform animation.
  assert.equal(
    await page.evaluate(() => document.querySelectorAll('.brand-art .waves, .brand-art .ripple').length),
    0,
    'legacy waveform must stay removed under no-preference',
  )

  // The default model preview can be dismissed and reopened from the rail.
  await assertCollaborationPreview(page)
  await assertCollaborationSettings(page)

  // 2. Send a project-less reply directly from the fresh composer.
  const question = 'STUDIO_PROTOTYPE_E2E 你好'
  await textarea.fill(question)
  const sendButton = page.locator('.new-thread .send').first()
  await sendButton.waitFor({ state: 'visible' })
  await page.waitForFunction(
    () => {
      const button = document.querySelector('.new-thread .send')
      return Boolean(button && !(button instanceof HTMLButtonElement && button.disabled))
    },
    null,
    { timeout: 5_000 },
  )
  assert.ok(await sendButton.isEnabled(), 'direct send should enable without a recipient card')
  await textarea.press('Enter')
  await page.waitForURL(/#\/conversations\/CNV-/, { timeout: 20_000 })
  await page.getByText(`的回复：${question}`).waitFor({ state: 'visible' })
  const directFlow = page.locator('#hBench .model-flow')
  await directFlow.locator('[data-node-id="reply"]').waitFor({ state: 'visible' })
  assert.equal(await directFlow.locator('[data-edge-from="main"][data-edge-to="reply"]').count(), 1)
  assert.equal(await directFlow.locator('[data-edge-to="system-one"], [data-kind="worker"]').count(), 0)
  await directFlow.locator('[data-node-id="system-one"]').getByText('待命').waitFor()
  const conversationId = new URL(page.url()).hash.split('?')[0].split('/').pop()
  assert.ok(conversationId?.startsWith('CNV-'), `unexpected conversation id: ${conversationId}`)
  await page.locator('#hNav').getByText(question, { exact: false }).first().waitFor({ state: 'visible' })

  // 3. Reload restores the conversation and timeline.
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.getByText(`的回复：${question}`).waitFor({ state: 'visible' })
  assert.ok(page.url().includes(conversationId), 'reload keeps the conversation deep link')

  // 4. Conversation views and bench tabs render without runtime errors.
  await ensureWorkbenchOpen(page)
  const doc = page.locator('#doc')
  for (const label of ['计划', '星图', '蜂群', '评审', '对话']) {
    const button = doc.getByRole('button', { name: new RegExp(label) }).first()
    await button.click()
    await page.waitForFunction(
      (targetLabel) => {
        const buttons = Array.from(document.querySelectorAll('#doc .conv-switch-btn'))
        const target = buttons.find((node) => node.textContent?.includes(targetLabel))
        return target?.getAttribute('aria-pressed') === 'true'
      },
      label,
      { timeout: 5_000 },
    )
  }
  const benchTab = (key) => page.locator(`#hBench [data-bench-tab="${key}"]`).first()
  const selectBenchTab = async (key) => {
    await ensureWorkbenchOpen(page)
    const selector = `#hBench [data-bench-tab="${key}"]`
    await page.locator(selector).click()
    await page.waitForFunction(
      (targetSelector) => {
        const button = document.querySelector(targetSelector)
        return (
          button?.getAttribute('aria-selected') === 'true' ||
          button?.getAttribute('aria-pressed') === 'true'
        )
      },
      selector,
      { timeout: 5_000 },
    )
  }
  const benchSelection = () =>
    page.evaluate(() => {
      const buttons = Array.from(document.querySelectorAll('#hBench [role="tab"]'))
      return {
        body: document.querySelector('#hBench [data-bench-body]')?.getAttribute('data-bench-body') ?? null,
        tabs: buttons.map((button) => ({
          key:
            button.getAttribute('data-bench-tab') ??
            button.getAttribute('data-bench-overview') ??
            button.textContent?.trim() ??
            '',
          selected: button.getAttribute('aria-selected'),
          pressed: button.getAttribute('aria-pressed'),
        })),
      }
    })

  // A project-less reply has no patch evidence, so Diff is disabled like the prototype.
  await ensureWorkbenchOpen(page)
  const diffTab = benchTab('diff')
  assert.equal(await diffTab.getAttribute('aria-disabled'), 'true', 'no-change Diff tab must be disabled')
  assert.equal(await diffTab.getAttribute('title'), '尚无改动', 'disabled Diff must explain why')
  assert.notEqual(await diffTab.getAttribute('aria-selected'), 'true', 'disabled Diff must not be selected')

  // Switchable tabs still work; leave File selected before probing the blocked Diff.
  await selectBenchTab('file')
  const beforeBlockedDiff = await benchSelection()
  assert.equal(beforeBlockedDiff.body, 'file', 'File tab body should be active before blocked click')
  await diffTab.evaluate((button) => {
    button.click()
  })
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  )
  const afterBlockedDiff = await benchSelection()
  assert.deepEqual(afterBlockedDiff, beforeBlockedDiff, 'clicking disabled Diff must not change selection')

  for (const tab of ['details', 'trace', 'checks', 'editor', 'terminal', 'browser', 'ssh', 'git', 'flow', 'file']) {
    await selectBenchTab(tab)
  }
  await selectBenchTab('editor')
  await page.locator('#hBench [data-bench-body="editor"] .ide').waitFor({ state: 'visible' })
  await selectBenchTab('ssh')
  await page.locator('#hBench [data-bench-body="ssh"] .ssh-workbench').waitFor({ state: 'visible' })

  // The bench can also be collapsed back to the rail and explicitly re-opened.
  const benchToggle = page
    .locator('#bar [data-action="bench"], #bar button[aria-controls="hBench"]')
    .first()
  if (await benchToggle.count()) {
    await benchToggle.click()
    await page.locator('#hBench').waitFor({ state: 'hidden' })
    await page.locator('#benchRail').waitFor({ state: 'visible' })
    await ensureWorkbenchOpen(page)
  }

  // 5. Settings dialog, theme toggle, close with Escape.
  await page.locator('#hNav').getByRole('button', { name: /设置/ }).click()
  const settings = page.locator('dialog#panel.preferences[open]')
  await settings.waitFor({ state: 'visible' })
  await settings.getByRole('button', { name: /浅色/ }).first().click()
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'light')
  await settings.getByRole('button', { name: /深色/ }).first().click()
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark')

  // SSH is enabled when features.ssh=true: the host manager loads and exposes its form.
  await settings.getByRole('button', { name: 'SSH 主机' }).click()
  const sshPane = page.locator('#prefContent[data-page="ssh"]')
  await sshPane.waitFor({ state: 'visible' })
  await sshPane.getByRole('heading', { name: /SSH 主机/ }).waitFor({ state: 'visible' })
  const sshText = await sshPane.innerText()
  assert.ok(sshText.includes('管理全局 SSH 主机配置'), `SSH enabled state missing: ${sshText}`)
  assert.ok(sshText.includes('添加主机'), `SSH enabled state must expose add-host CTA: ${sshText}`)
  assert.ok(sshText.includes('ssh-agent'), `SSH enabled state must explain auth modes: ${sshText}`)
  assert.ok(!sshText.includes('SSH 主机管理未开放'), `SSH enabled state must not show disabled wording: ${sshText}`)
  const openSshForm = sshPane.getByRole('button', { name: /添加主机/ }).first()
  await openSshForm.click()
  const sshForm = sshPane.locator('form.mt-host-form')
  await sshForm.waitFor({ state: 'visible' })
  await sshForm.getByLabel('主机名称').fill('删除回归主机')
  await sshForm.getByLabel('主机地址').fill('delete-target.invalid')
  await sshForm.getByLabel('登录用户').fill('deploy')
  const sshPort = sshForm.getByLabel('端口')
  await sshPort.fill('70000')
  await sshForm.getByRole('button', { name: '保存主机' }).click()
  assert.equal(
    await sshPort.getAttribute('aria-invalid'),
    'true',
    'invalid SSH port should be marked in place',
  )
  assert.match(await sshPane.locator('#ssh-field-port-error').innerText(), /1–65535/)
  await page.waitForFunction(
    () => document.activeElement?.getAttribute('aria-label') === '端口',
    null,
    { timeout: 5_000 },
  )
  assert.equal(
    await sshForm.locator('.mt-note.is-error').count(),
    0,
    'field validation should not duplicate a form-level error',
  )
  await sshPort.fill('22')
  await sshForm.getByRole('button', { name: '保存主机' }).click()
  await sshForm.waitFor({ state: 'hidden' })
  const sshHost = sshPane.locator('.ssh-host').filter({ hasText: '删除回归主机' })
  await sshHost.waitFor({ state: 'visible' })
  await page.waitForFunction(
    () =>
      document.activeElement?.classList.contains('ssh-host') &&
      document.activeElement?.textContent?.includes('删除回归主机'),
    null,
    { timeout: 5_000 },
  )
  assert.equal(
    await sshHost.getAttribute('data-recent'),
    'true',
    'newly saved SSH host should receive temporary row feedback',
  )

  const sshDelete = sshHost.getByRole('button', { name: '删除 SSH 主机 删除回归主机' })
  await sshDelete.scrollIntoViewIfNeeded()
  const sshDeleteBefore = await sshDelete.boundingBox()
  await sshDelete.click()
  const sshCancel = sshHost.getByRole('button', { name: '取消删除 SSH 主机 删除回归主机' })
  const sshConfirm = sshHost.getByRole('group', { name: '确认移除 SSH 主机 删除回归主机' })
  await sshConfirm.waitFor({ state: 'visible' })
  assert.match(await sshConfirm.innerText(), /移除 删除回归主机 的本地配置/)
  const sshDeleteAfter = await sshDelete.boundingBox()
  assert.ok(sshDeleteBefore && sshDeleteAfter, 'SSH delete control must remain measurable')
  for (const key of ['x', 'y', 'width', 'height']) {
    assert.ok(
      Math.abs(sshDeleteBefore[key] - sshDeleteAfter[key]) <= 1,
      `SSH confirmation must keep the original control in place (${key})`,
    )
  }
  assert.equal(
    await page.evaluate(() => document.activeElement?.getAttribute('aria-label')),
    '取消删除 SSH 主机 删除回归主机',
    'opening SSH confirmation keeps focus on the in-place cancel control',
  )
  await page.keyboard.press('Tab')
  assert.equal(
    await page.evaluate(() => document.activeElement?.getAttribute('aria-label')),
    '确认移除 SSH 主机 删除回归主机',
    'Tab from the in-place cancel reaches the separate danger action',
  )
  await page.keyboard.press('Escape')
  await sshConfirm.waitFor({ state: 'hidden' })
  await settings.waitFor({ state: 'visible' })
  await page.waitForFunction(
    () => document.activeElement?.getAttribute('aria-label') === '删除 SSH 主机 删除回归主机',
  )

  await sshDelete.click()
  await sshConfirm.waitFor({ state: 'visible' })
  await sshCancel.click()
  await sshConfirm.waitFor({ state: 'hidden' })
  await page.waitForFunction(
    () => document.activeElement?.getAttribute('aria-label') === '删除 SSH 主机 删除回归主机',
  )

  await sshDelete.click()
  await sshConfirm.waitFor({ state: 'visible' })
  await sshConfirm.getByRole('button', { name: '确认移除 SSH 主机 删除回归主机' }).click()
  await sshHost.waitFor({ state: 'hidden' })
  await page.waitForFunction(
    () => !Array.from(document.querySelectorAll('.ssh-host')).some((node) => node.textContent?.includes('删除回归主机')),
  )
  await page.waitForFunction(
    () =>
      document.activeElement?.textContent?.includes('添加主机') &&
      document.activeElement?.getAttribute('aria-expanded') === 'false',
    null,
    { timeout: 5_000 },
  )

  await page.keyboard.press('Escape')
  await settings.waitFor({ state: 'hidden' })

  // 6. Quick switch and pending panel.
  await page.keyboard.press('Control+k')
  const quickSwitch = page.locator('dialog.quick-switch[open]')
  await quickSwitch.waitFor({ state: 'visible' })
  await quickSwitch.locator('input').fill(question)
  await page.waitForFunction(
    (needle) => {
      const input = document.querySelector('dialog.quick-switch[open] input')
      if (!input) return false
      const activeId = input.getAttribute('aria-activedescendant')
      const active = activeId ? document.getElementById(activeId) : null
      return Boolean(active && active.textContent?.includes(needle))
    },
    question,
    { timeout: 5_000 },
  )
  await page.keyboard.press('Enter')
  await quickSwitch.waitFor({ state: 'hidden' })
  await page.keyboard.press('Control+i')
  await page.locator('dialog[open]').first().waitFor({ state: 'visible' })
  await page.keyboard.press('Escape')
  await page.waitForTimeout(200)

  // 7. Full pages open and close.
  for (const label of ['技能库', '协作空间', '编排', '自动化']) {
    await page.locator('#hNav').getByRole('button', { name: new RegExp(label) }).first().click()
    const dialog = page.locator('dialog#panel[open]')
    await dialog.waitFor({ state: 'visible' })
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
  }

  // 7b. MCP now runs a real controlled client; saved servers can be probed/synced/called.
  await page.locator('#hNav').getByRole('button', { name: /技能库/ }).first().click()
  const libraryDialog = page.locator('dialog#panel[open]')
  await libraryDialog.waitFor({ state: 'visible' })
  await libraryDialog.getByRole('button', { name: 'MCP 服务器' }).click()
  await libraryDialog.getByRole('button', { name: '添加服务器' }).click()
  await libraryDialog.getByPlaceholder('例如 团队文档').fill('验收 MCP 配置')
  await libraryDialog.getByPlaceholder('node').fill('node')
  await libraryDialog.getByRole('button', { name: '保存服务器' }).click()
  const mcpDetailHeading = libraryDialog.getByRole('heading', { name: '验收 MCP 配置' })
  await mcpDetailHeading.waitFor({ state: 'visible' })
  const mcpText = await libraryDialog.locator('.lib-main').innerText()
  assert.ok(mcpText.includes('已配置 · 待检测'), `MCP configured state missing: ${mcpText}`)
  assert.ok(!mcpText.includes('仅保存配置，未接入会话工具'), `MCP should not claim config-only mode: ${mcpText}`)
  assert.ok(!mcpText.includes('mcpClient=false'), `MCP should not claim mcpClient=false: ${mcpText}`)
  assert.ok(mcpText.includes('检测连接') && mcpText.includes('同步工具'), `MCP controls missing: ${mcpText}`)
  const probeButtons = libraryDialog.getByRole('button', { name: '检测连接' })
  assert.ok((await probeButtons.count()) >= 1, 'MCP detail should render probe control')
  assert.equal(await probeButtons.first().isDisabled(), false, 'probe must be enabled with real MCP client')
  const syncButtons = libraryDialog.getByRole('button', { name: '同步工具' })
  assert.equal(
    await syncButtons.count(),
    1,
    'MCP detail should expose only the tool-section sync control',
  )
  assert.equal(await syncButtons.first().isDisabled(), false, 'sync must be enabled with real MCP client')
  await page.keyboard.press('Escape')
  await libraryDialog.waitFor({ state: 'hidden' })

  // 8. Responsive widths do not overflow horizontally.
  for (const width of [1024, 830, 600]) {
    await page.setViewportSize({ width, height: 820 })
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    )
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
    assert.ok(overflow <= 1, `horizontal overflow at ${width}px: ${overflow}px`)
  }

  // Narrow screen: fresh layout, side drawers and switching still work.
  await page.setViewportSize({ width: 830, height: 820 })
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  )
  const newTab = page
    .locator('#bar [data-action="new-tab"], #bar button[aria-label="新建会话标签"]')
    .first()
  await newTab.click()
  await page.locator('.new-thread').waitFor({ state: 'visible' })
  await page.getByRole('heading', { level: 1, name: '从哪里开始？' }).waitFor({ state: 'visible' })
  const narrowFresh = page.locator('.new-thread')
  assert.equal(
    await narrowFresh.locator('.quick-commands.start-actions').count(),
    1,
    'narrow fresh session must render one prototype start-actions row',
  )
  await narrowFresh.locator('.quick-commands.start-actions').waitFor({ state: 'visible' })
  let narrowOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  )
  assert.ok(narrowOverflow <= 1, `fresh horizontal overflow at 830px: ${narrowOverflow}px`)

  const navToggle = page
    .locator('#bar [data-action="nav"], #bar button[aria-controls="hNav"]')
    .first()
  await navToggle.click()
  await page.locator('#hNav').waitFor({ state: 'visible' })
  await page.keyboard.press('Escape')
  await page.locator('#hNav').waitFor({ state: 'hidden' })
  await page.locator('#navRail').waitFor({ state: 'visible' })

  const compactBenchToggle = page
    .locator('#bar [data-action="bench"], #bar button[aria-controls="hBench"]')
    .first()
  await compactBenchToggle.click()
  await page.locator('#hBench').waitFor({ state: 'visible' })
  await page.keyboard.press('Escape')
  await page.locator('#hBench').waitFor({ state: 'hidden' })
  await page.locator('#benchRail').waitFor({ state: 'visible' })

  await page.setViewportSize({ width: 600, height: 820 })
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  )
  narrowOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  )
  assert.ok(narrowOverflow <= 1, `fresh horizontal overflow at 600px: ${narrowOverflow}px`)

  // 9. Reduced motion: same fresh layout, no legacy waveform, direct send still works.
  reducedContext = await browser.newContext({
    baseURL: server.baseUrl,
    viewport: { width: 1440, height: 900 },
    reducedMotion: 'reduce',
  })
  const reducedPage = await reducedContext.newPage()
  wireErrors(reducedPage, 'reduce')
  const reducedFresh = await assertFreshPrototype(reducedPage)
  assert.equal(
    await reducedPage.evaluate(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches),
    true,
    'reduced context should run with prefers-reduced-motion: reduce',
  )
  await assertCollaborationPreview(reducedPage)

  const reducedQuestion = 'STUDIO_PROTOTYPE_E2E 减少动效'
  await reducedFresh.textarea.fill(reducedQuestion)
  const reducedSend = reducedPage.locator('.new-thread .send').first()
  await reducedSend.waitFor({ state: 'visible' })
  await reducedPage.waitForFunction(
    () => {
      const button = document.querySelector('.new-thread .send')
      return Boolean(button && !(button instanceof HTMLButtonElement && button.disabled))
    },
    null,
    { timeout: 5_000 },
  )
  assert.ok(await reducedSend.isEnabled(), 'direct send should work under reduced motion')
  await reducedFresh.textarea.press('Enter')
  await reducedPage.waitForURL(/#\/conversations\/CNV-/, { timeout: 20_000 })
  await reducedPage.getByText(`的回复：${reducedQuestion}`).waitFor({ state: 'visible' })
  const reducedConversationId = new URL(reducedPage.url()).hash.split('?')[0].split('/').pop()
  assert.ok(
    reducedConversationId?.startsWith('CNV-'),
    `unexpected reduced-motion conversation id: ${reducedConversationId}`,
  )

  assert.deepEqual(pageErrors, [], `page errors: ${pageErrors.join('\n')}`)
  assert.deepEqual(consoleErrors, [], `console errors: ${consoleErrors.join('\n')}`)
  assert.deepEqual(httpErrors, [], `HTTP errors: ${httpErrors.join('\n')}`)
  console.log(
    'STUDIO PROTOTYPE SMOKE PASS',
    JSON.stringify({ conversationId, reducedConversationId }),
  )
} finally {
  if (mainContext) await mainContext.close().catch(() => {})
  if (reducedContext) await reducedContext.close().catch(() => {})
  await browser.close()
  await stopRelay(server.child)
}
