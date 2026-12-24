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

const WAVE_SELECTOR = '.brand-art > svg .waves path, .brand-art > svg .ripple'

async function waveSignature(page) {
  return page.evaluate((selector) => {
    const nodes = Array.from(document.querySelectorAll(selector))
    if (!nodes.length) throw new Error('brand-art waveform nodes are missing')
    return nodes
      .map((node) => {
        const style = window.getComputedStyle(node)
        return [
          style.strokeDasharray,
          style.strokeDashoffset,
          style.opacity,
        ].join('|')
      })
      .join(';')
  }, WAVE_SELECTOR)
}

async function waitForWaveChange(page, timeout = 4_000) {
  // Wait for the mount effect / CSS animation to attach before sampling.
  await page.waitForFunction(
    () => {
      const svg = document.querySelector('.brand-art > svg')
      return Boolean(svg && svg.getAnimations({ subtree: true }).length > 0)
    },
    null,
    { timeout },
  )
  const initial = await waveSignature(page)
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    await page.waitForTimeout(80)
    const next = await waveSignature(page)
    if (next !== initial) return { initial, next }
  }
  throw new Error(
    `brand-art waveform stayed static under no-preference: ${initial.slice(0, 200)}`,
  )
}

async function assertWaveStatic(page) {
  await page.waitForTimeout(120)
  const first = await waveSignature(page)
  await page.waitForTimeout(450)
  const second = await waveSignature(page)
  assert.equal(second, first, 'brand-art waveform must stay static under reduced motion')
  const animations = await page.evaluate(() => {
    const svg = document.querySelector('.brand-art > svg')
    return svg ? svg.getAnimations({ subtree: true }).length : -1
  })
  assert.equal(animations, 0, 'brand-art must not keep animations under reduced motion')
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
  // .brand-art contains a nested logo svg inside span plus the direct waveform svg.
  const waveSvg = fresh.locator('.brand-art > svg')
  assert.equal(await waveSvg.count(), 1, 'brand-art must have exactly one direct waveform svg')
  await waveSvg.waitFor({ state: 'visible' })
  assert.ok(
    (await waveSvg.locator('.waves path').count()) > 0,
    'brand-art waveform strands must render',
  )
  assert.ok(
    (await waveSvg.locator('.ripple').count()) > 0,
    'brand-art ripple path must render',
  )

  for (const selector of [
    '.conv-targets',
    '.conv-target-card',
    '.conv-targets-empty',
    '.conv-suggestions',
    '.conv-recent-section',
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

async function assertBenchCollapsedByDefault(page) {
  await page.locator('#hBench').waitFor({ state: 'hidden' })
  await page.locator('#benchRail').waitFor({ state: 'visible' })
  const toggle = page
    .locator('#bar [data-action="bench"], #bar button[aria-controls="hBench"]')
    .first()
  if (await toggle.count()) {
    const expanded = await toggle.getAttribute('aria-expanded')
    if (expanded !== null) {
      assert.equal(expanded, 'false', 'workbench toggle must report collapsed by default')
    }
  }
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

  // The brand waveform actually animates when motion is not reduced.
  const waveChange = await waitForWaveChange(page)
  assert.notEqual(waveChange.next, waveChange.initial)

  // The right workbench is collapsed to its rail by default on a fresh session.
  await assertBenchCollapsedByDefault(page)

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

  for (const tab of ['details', 'trace', 'checks', 'editor', 'terminal', 'browser', 'ssh', 'git', 'file']) {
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
  await settings.getByRole('button', { name: /白色/ }).first().click()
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
  await sshPane.locator('form.mt-host-form').waitFor({ state: 'visible' })
  await sshPane.getByRole('button', { name: '关闭表单' }).click()
  await sshPane.locator('form.mt-host-form').waitFor({ state: 'hidden' })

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

  // 7b. MCP with mcpClient=false only saves configuration; probe/sync/auth/call are disabled.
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
  assert.ok(mcpText.includes('仅保存配置，未接入会话工具'), `MCP disabled explanation missing: ${mcpText}`)
  assert.ok(!mcpText.includes('当前会话可用'), `MCP mcpClient=false must not claim session availability: ${mcpText}`)
  const probeButtons = libraryDialog.getByRole('button', { name: '检测连接' })
  assert.ok((await probeButtons.count()) >= 1, 'MCP detail should render probe control')
  for (let index = 0; index < (await probeButtons.count()); index += 1) {
    assert.equal(await probeButtons.nth(index).isDisabled(), true, 'probe must be disabled when mcpClient=false')
  }
  const syncButtons = libraryDialog.getByRole('button', { name: '同步工具' })
  assert.ok((await syncButtons.count()) >= 1, 'MCP detail should render sync controls')
  for (let index = 0; index < (await syncButtons.count()); index += 1) {
    assert.equal(await syncButtons.nth(index).isDisabled(), true, 'sync must be disabled when mcpClient=false')
  }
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

  // 9. Reduced motion: same fresh layout, static waveform, direct send still works.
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
  await assertBenchCollapsedByDefault(reducedPage)
  await assertWaveStatic(reducedPage)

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
