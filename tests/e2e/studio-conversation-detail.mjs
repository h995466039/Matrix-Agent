// Deterministic browser E2E for conversation surface details.
// Covers code block copy + parser output, user/assistant message copy, drag hint,
// follow-up queue edit affordances, scroll-parking unread counter + smooth jump,
// empty-conversation starters and 390px overflow.
//
// Run after `npm run build`:
//   node tests/e2e/studio-conversation-detail.mjs
import assert from 'node:assert/strict'
import { readFileSync, rmSync } from 'node:fs'
import {
  apiFactory,
  launchBrowser,
  makeRoot,
  startRelay,
  stopRelay,
} from '../ui/lib/harness.mjs'

const root = makeRoot('relay-studio-conversation-')
let server = null
let browser = null
let context = null
const errors = []

async function main() {
  server = await startRelay({ root })
  const api = apiFactory(server)
  const writeApi = async (method, path, body) => {
    const res = await fetch(`${server.apiUrl}${path}`, {
      method,
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        'idempotency-key': `conv-detail-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    return res.json()
  }
  await api('GET', '/health')

  browser = await launchBrowser(false)
  context = await browser.newContext({
    baseURL: server.baseUrl,
    viewport: { width: 1360, height: 900 },
    colorScheme: 'dark',
  })
  await context.addInitScript(() => {
    window.__copied = []
    try {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async (text) => {
            window.__copied.push(text)
          },
        },
      })
    } catch {
      // ignore clipboard override failures
    }
  })
  const page = await context.newPage()
  page.setDefaultTimeout(30_000)
  page.on('pageerror', (error) => errors.push(`pageerror: ${error}`))
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(`console: ${message.text()}`)
  })

  // 1. New session -> code-fenced message and echoed fixture reply.
  await page.goto('/#/', { waitUntil: 'domcontentloaded' })
  await page.locator('.new-thread').waitFor()
  const fence = String.fromCharCode(96).repeat(3)
  const messageOne = [
    '请阅读这段代码并解释：',
    fence,
    'const answer = 42',
    'console.log(answer)',
    fence,
    '另外检查一个很长行：' + 'x'.repeat(220),
  ].join('\n')
  await page.locator('#message').fill(messageOne)
  await page.locator('#message').press('Enter')
  await page.waitForURL(/#\/conversations\/CNV-/)
  const conversationId = new URL(page.url()).hash.split('?')[0].split('/').pop()
  assert.ok(conversationId?.startsWith('CNV-'), `unexpected conversation id: ${conversationId}`)

  await page.locator('.conv-reply .conv-dc-tools').first().waitFor()

  // Untagged fences must not render/copy a spurious leading blank line.
  const userCodeText = await page.locator('.conv-user .conv-code-block code').first().innerText()
  assert.equal(userCodeText, 'const answer = 42\nconsole.log(answer)')
  assert.equal(await page.locator('.conv-user .conv-code-lang').first().innerText(), '代码')
  const replyCode = page.locator('.conv-reply .conv-code-block').first()
  await replyCode.waitFor()
  assert.equal(await replyCode.locator('code').innerText(), 'const answer = 42\nconsole.log(answer)')
  assert.equal(await page.locator('.conv-reply .conv-code-lang').first().innerText(), '代码')
  assert.equal(await replyCode.getAttribute('tabindex'), '0', 'code scroll area is focusable')

  // 2. Code copy, user message copy and reply copy with visible feedback.
  const codeCopy = page.locator('.conv-reply .conv-code-copy').first()
  await codeCopy.click()
  await page.waitForFunction(
    () => document.querySelector('.conv-reply .conv-code-copy')?.getAttribute('data-status') === 'copied',
  )
  assert.equal(await codeCopy.innerText(), '已复制')
  assert.equal(
    await page.evaluate(() => window.__copied.at(-1)),
    'const answer = 42\nconsole.log(answer)',
  )

  const userCopy = page.locator('.conv-user [data-action="copy-user-message"]').first()
  await userCopy.click()
  await page.waitForFunction(
    () => document.querySelector('.conv-user [data-action="copy-user-message"]')?.getAttribute('data-status') === 'copied',
  )
  assert.equal(await page.evaluate(() => window.__copied.at(-1)), messageOne)
  assert.equal(await page.locator('.conv-user-meta time').count(), 1)
  assert.equal(await userCopy.innerText(), '已复制')

  const replyCopy = page.locator('.conv-reply [data-action="copy-reply"]').first()
  await replyCopy.click()
  await page.waitForFunction(
    () => document.querySelector('.conv-reply [data-action="copy-reply"]')?.getAttribute('data-status') === 'copied',
  )
  const copiedReply = await page.evaluate(() => window.__copied.at(-1))
  assert.ok(copiedReply.includes('const answer = 42'))
  assert.ok((await page.locator('.conv-day-sep').count()) >= 1, 'timeline shows a day separator')
  assert.match(await page.locator('.conv-day-sep').first().innerText(), /今天/)
  const completionLive = await page.locator('.conv-sr-only[role="status"]').allInnerTexts()
  assert.ok(completionLive.some((text) => text.includes('回复已完成')))
  await page.keyboard.press('Control+f')
  await page.locator('.conv-search-input').waitFor()
  assert.equal(await page.locator('#toast').count(), 0, 'copy receipt stays beside the message')
  await page.keyboard.press('Escape')

  // The width choice must reach the transcript, long user bubble and composer.
  const workbench = page.locator('#hBench')
  if (await workbench.isVisible()) {
    await page.getByRole('button', { name: '收起工作台' }).first().click()
    await workbench.waitFor({ state: 'hidden' })
  }
  await page.locator('.conv-doc-chat-settings').click()
  const widths = []
  for (const label of ['舒适', '宽', '全宽']) {
    await page.getByRole('radio', { name: label, exact: true }).click()
    widths.push(await page.evaluate(() =>
      ['#timeline', '.conv-user .question > div', '.conv-answer-body', '.conv-compose'].map(
        (selector) => Math.round(document.querySelector(selector).getBoundingClientRect().width),
      ),
    ))
  }
  assert.ok(widths[0].every((width, i) => width < widths[1][i] && widths[1][i] < widths[2][i]), JSON.stringify(widths))
  await page.getByRole('radio', { name: '舒适', exact: true }).click()
  await page.keyboard.press('Escape')

  // 3. File drag-over overlay announces the drop target and clears on leave.
  await page.evaluate(() => {
    const target = document.querySelector('.conv-compose')
    const data = new DataTransfer()
    data.items.add(new File(['hello'], 'drop-check.txt', { type: 'text/plain' }))
    target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: data }))
  })
  await page.locator('.conv-drop-hint').filter({ hasText: '松开以添加附件' }).waitFor()
  await page.evaluate(() => {
    const target = document.querySelector('.conv-compose')
    target.dispatchEvent(
      new DragEvent('dragleave', { bubbles: true, cancelable: true, relatedTarget: document.body }),
    )
  })
  await page.waitForFunction(() => !document.querySelector('.conv-drop-hint'))

  // 4. Long streaming turn: queue mode icon, follow-up empty-save protection and
  // Escape focus restoration while the reply is still generating.
  const longBody = Array.from(
    { length: 90 },
    (_, index) =>
      `第 ${String(index + 1).padStart(2, '0')} 行：` +
      '很长的内容用于撑开时间线并验证滚动体验 '.repeat(2),
  ).join('\n')
  await page.locator('#message').fill(longBody)
  await page.locator('#message').press('Enter')
  await page.locator('.conv-genbar--active').waitFor()
  await page.waitForFunction(
    () => document.querySelector('.conv-sendbar button.send')?.getAttribute('data-mode') === 'queue',
  )
  await page.locator('#message').fill('排队跟进测试：这条会在当前回复后发送')
  await page.locator('#message').press('Enter')
  const followup = page.locator('.conv-followup')
  await followup.waitFor()
  await followup.locator('[data-followup-action="edit"]').first().click()
  const editBox = followup.getByLabel('编辑排队消息')
  await editBox.fill('   ')
  assert.equal(
    await followup.getByRole('button', { name: '保存' }).isDisabled(),
    true,
    'empty follow-up edit cannot save',
  )
  await editBox.press('Escape')
  await page.waitForFunction(
    () => document.activeElement?.getAttribute('data-followup-action') === 'edit',
  )
  await followup.locator('.conv-followup-remove').first().click()
  await page.waitForFunction(() => !document.querySelector('.conv-followup'))
  const queueUndo = page.locator('#toast').getByRole('button', { name: '撤销' })
  await queueUndo.waitFor()
  await queueUndo.click()
  await page.locator('.conv-followup').waitFor()
  await page.locator('.conv-followup-remove').first().click()
  await page.waitForFunction(() => !document.querySelector('.conv-followup'))
  await page.waitForFunction(() => !document.querySelector('.conv-genbar--active'), null, {
    timeout: 30_000,
  })
  await page.locator('.conv-reply .conv-dc-tools').nth(1).waitFor({ timeout: 30_000 })

  // 5. Scroll up: default jump label, then sending while parked shows an unread
  // count, live class, aria label and polite live announcement.
  const desktop = await page.evaluate(() => ({
    sw: document.documentElement.scrollWidth,
    iw: window.innerWidth,
  }))
  assert.ok(desktop.sw <= desktop.iw, `desktop horizontal overflow: ${JSON.stringify(desktop)}`)
  await page.evaluate(() => {
    const thread = document.querySelector('#thread')
    thread.scrollTop = 0
    thread.dispatchEvent(new Event('scroll'))
  })
  await page.locator('.conv-jump').waitFor()
  assert.equal(await page.locator('.conv-jump').innerText(), '回到最新')
  const jumpTop = (await page.locator('.conv-jump').boundingBox()).y
  const threadBox = await page.locator('#thread').boundingBox()
  assert.ok(jumpTop >= threadBox.y + threadBox.height, 'jump target must not overlay message controls')
  const userMore = page.getByLabel('更多用户消息操作', { exact: true }).first()
  await userMore.click()
  await page.getByRole('menuitem', { name: /分支并编辑草稿/ }).waitFor()
  await page.keyboard.press('Escape')
  const scrollInfo = await page.evaluate(() => {
    const thread = document.querySelector('#thread')
    return { top: thread.scrollTop, sh: thread.scrollHeight, ch: thread.clientHeight }
  })
  assert.ok(scrollInfo.sh - scrollInfo.ch > 800, `expected scrollable thread: ${JSON.stringify(scrollInfo)}`)

  const whileUp = '滚动暂停时发送的消息：' + 'delta '.repeat(220)
  await page.locator('#message').fill(whileUp)
  await page.locator('#message').press('Enter')
  await page.waitForFunction(
    () => {
      const jump = document.querySelector('.conv-jump')
      return Boolean(
        jump &&
          (jump.getAttribute('data-unseen') ?? '0') !== '0' &&
          /条新消息/.test(jump.textContent ?? ''),
      )
    },
    null,
    { timeout: 30_000 },
  )
  const jump = page.locator('.conv-jump')
  assert.ok((await jump.getAttribute('class'))?.includes('conv-jump--live'))
  assert.ok(Number(await jump.getAttribute('data-unseen')) >= 1)
  assert.match((await jump.getAttribute('aria-label')) ?? '', /回到最新消息/)
  await page.locator('.conv-unseen-sep').filter({ hasText: '新消息' }).waitFor()
  const liveTexts = await page.locator('.conv-sr-only[role="status"]').allInnerTexts()
  assert.ok(liveTexts.some((text) => /条新消息/.test(text)))
  await page.waitForFunction(() => !document.querySelector('.conv-genbar--active'), null, {
    timeout: 30_000,
  })
  await page.waitForFunction(
    () => /条新消息/.test(document.querySelector('.conv-jump')?.textContent ?? ''),
    null,
    { timeout: 10_000 },
  )
  // Inspecting the engineering plan and returning should keep the exact point
  // the reader was at, including the unread boundary for the follow-up.
  const parkedTop = await page.locator('#thread').evaluate((node) => node.scrollTop)
  const parkedUnseen = await jump.getAttribute('data-unseen')
  await page.getByRole('button', { name: '计划 · 步骤与授权' }).click()
  await page.locator('#thread [data-view="plan"]').waitFor()
  await page.getByRole('button', { name: '对话 · 时间线' }).click()
  await page.locator('.conv-unseen-sep').waitFor()
  assert.equal(await jump.getAttribute('data-unseen'), parkedUnseen)
  assert.ok(Math.abs(await page.locator('#thread').evaluate((node) => node.scrollTop) - parkedTop) < 3)

  const beforeJump = await page.evaluate(() => {
    const thread = document.querySelector('#thread')
    return { top: thread.scrollTop, sh: thread.scrollHeight, ch: thread.clientHeight }
  })
  assert.ok(beforeJump.top < 50)

  // Smooth jump must stay locked while animating (no flicker back to the pill).
  await jump.click()
  const visibilitySamples = []
  for (let index = 0; index < 15; index += 1) {
    await page.waitForTimeout(60)
    visibilitySamples.push(await page.locator('.conv-jump').count())
  }
  assert.equal(
    visibilitySamples.every((count) => count === 0),
    true,
    `jump button flickered mid-scroll: ${visibilitySamples.join(',')}`,
  )
  await page.waitForFunction(
    () => {
      const thread = document.querySelector('#thread')
      return thread.scrollHeight - thread.scrollTop - thread.clientHeight < 10
    },
    null,
    { timeout: 10_000 },
  )
  await page.waitForFunction(() => !document.querySelector('.conv-unseen-sep'))

  // 5b. Switch recipient: multi-target chips, target-change marker, Markdown
  // rendering, long-message/code collapse, reply actions menu and usage.
  await page.waitForFunction(
    () => document.querySelector('.conv-sendbar button.send')?.getAttribute('data-mode') === 'send',
    null,
    { timeout: 15_000 },
  )
  const recipientButton = page.locator('.conv-sendbar .recipient').first()
  const initialRecipientAria = (await recipientButton.getAttribute('aria-label')) ?? ''
  const nextTargetName = initialRecipientAria.includes('通用对话') ? '图文对话' : '通用对话'
  await recipientButton.click()
  const recipientPicker = page.locator('.conv-pop--recipient')
  await recipientPicker.waitFor()
  await recipientPicker.locator('input[type="search"]').fill(nextTargetName.slice(0, 2))
  const nextTargetRow = recipientPicker.locator('.conv-recipient-row').filter({ hasText: nextTargetName }).first()
  await nextTargetRow.waitFor()
  await nextTargetRow.click()
  await recipientPicker.waitFor({ state: 'hidden' })
  await page.waitForFunction(
    (targetName) =>
      document.querySelector('.conv-sendbar .recipient')?.getAttribute('aria-label')?.includes(targetName),
    nextTargetName,
  )
  const longCode = Array.from({ length: 24 }, (_, index) => `const line${index + 1} = ${index + 1}`)
  const markdownMessage = [
    '## 结果汇总 SEARCH_MARKER_ALPHA',
    '',
    '- **重点**：检查 [文档](https://example.com/docs)',
    '- 危险链接 [bad](javascript:alert(1))',
    '',
    '| 项目 | 状态 |',
    '| --- | --- |',
    '| 构建 | **通过** |',
    '',
    `${fence}ts`,
    ...longCode,
    fence,
  ].join('\n')
  await page.locator('#message').fill(markdownMessage)
  await page.locator('#message').press('Enter')
  await page.waitForFunction(() => document.querySelectorAll('.conv-user').length === 4, null, {
    timeout: 15_000,
  })
  await page.locator('.conv-reply .conv-dc-tools').nth(2).waitFor({ timeout: 30_000 })
  await page.waitForFunction(() => {
    const reply = [...document.querySelectorAll('.conv-reply')].at(-1)
    return Boolean(reply && reply.getAttribute('aria-busy') === 'false')
  })
  assert.equal(await page.locator('.conv-user-target').count(), 4, 'multi-target turns expose target chips')
  assert.ok(
    (await page.locator('.conv-setting-sep').innerText()).includes(`切换对象 · ${nextTargetName}`),
  )
  const markdownUser = page.locator('.conv-user').last()
  assert.match(await markdownUser.locator('.conv-md-h2').innerText(), /结果汇总/)
  assert.ok((await markdownUser.locator('.conv-md-strong').count()) >= 2)
  const safeLink = markdownUser.locator('a.conv-md-link').first()
  assert.equal(await safeLink.getAttribute('href'), 'https://example.com/docs')
  assert.equal(await safeLink.getAttribute('target'), '_blank')
  assert.match((await safeLink.getAttribute('rel')) ?? '', /noopener/)
  assert.equal(await markdownUser.locator('a[href^="javascript"]').count(), 0)
  assert.ok(await markdownUser.locator('.conv-table-wrap[tabindex="0"]').count())
  assert.match(await markdownUser.locator('.conv-table-wrap').innerText(), /构建/)
  assert.equal(await markdownUser.locator('.conv-collapse-toggle').count(), 0, 'fold code only once')
  assert.ok(await page.locator('.conv-user .conv-collapse-toggle').count(), 'long prose remains collapsible')
  const codeToggle = markdownUser.locator('.conv-code-toggle').last()
  await codeToggle.waitFor()
  assert.equal(await codeToggle.innerText(), '展开其余 19 行代码')
  await codeToggle.click()
  assert.equal(await codeToggle.getAttribute('aria-expanded'), 'true')
  assert.equal(await codeToggle.innerText(), '收起代码')
  const lastReply = page.locator('.conv-reply').last()
  assert.ok(await lastReply.locator('.conv-md-list').count(), 'reply Markdown list rendered')
  assert.ok(await lastReply.locator('.conv-md-link').count(), 'reply Markdown link rendered')
  const inlineUsage = lastReply.locator('.conv-reply-usage')
  assert.equal(await inlineUsage.isVisible(), false)
  await lastReply.locator('.conv-usage-toggle').click()
  await inlineUsage.waitFor({ state: 'visible' })
  const inlineUsageText = await inlineUsage.innerText()
  assert.match(inlineUsageText, /TPS/, 'reply usage shows TPS inside the conversation')
  assert.match(inlineUsageText, /上下文/, 'reply usage shows context percentage inside the conversation')
  assert.match(inlineUsageText, /输入|输出|tokens/, 'reply usage shows token counts')
  assert.equal(
    await page.locator('#status .studio-status-metrics, #status [data-action="metrics"]').count(),
    0,
    'generation metrics are no longer duplicated in the bottom status bar',
  )
  assert.ok(!(await page.locator('#status').innerText()).includes('TPS'))
  const replyMoreButton = lastReply.locator('.conv-more > button').first()
  await replyMoreButton.click()
  const replyMenu = lastReply.getByRole('menu')
  await replyMenu.waitFor()
  assert.ok(await replyMenu.getByRole('menuitem', { name: '引用' }).count())
  assert.ok(await replyMenu.getByRole('menuitem', { name: '从此分支' }).count())
  assert.equal(await replyMenu.locator('.conv-usage').count(), 0, 'usage does not duplicate in the action menu')
  await page.keyboard.press('Escape')
  await replyMenu.waitFor({ state: 'hidden' })
  await page.waitForFunction(
    () => document.activeElement?.getAttribute('aria-label') === '更多回复操作',
  )

  // 5b2. Prompt history cycling with ArrowUp/ArrowDown restores the draft.
  await page.locator('#message').focus()
  await page.locator('#message').press('ArrowUp')
  await page.waitForFunction(() =>
    (document.querySelector('#message')?.value ?? '').startsWith('## 结果汇总'),
  )
  await page.locator('#message').press('ArrowUp')
  await page.waitForFunction(() =>
    (document.querySelector('#message')?.value ?? '').startsWith('滚动暂停时发送的消息'),
  )
  await page.locator('#message').press('ArrowDown')
  await page.waitForFunction(() =>
    (document.querySelector('#message')?.value ?? '').startsWith('## 结果汇总'),
  )
  await page.locator('#message').press('ArrowDown')
  await page.waitForFunction(() => document.querySelector('#message')?.value === '')

  // 5b3. Copy and download the conversation as Markdown from the header menu.
  await page.getByRole('button', { name: '更多会话操作' }).click()
  await page.getByRole('menuitem', { name: /复制会话为 Markdown/ }).click()
  await page.waitForFunction(() => document.querySelector('#toast')?.textContent?.includes('已复制会话 Markdown'))
  const exportedCopy = await page.evaluate(() => window.__copied.at(-1))
  assert.match(exportedCopy, /^# \S/m)
  assert.match(exportedCopy, /## 我 · /)
  assert.match(exportedCopy, /SEARCH_MARKER_ALPHA/)
  assert.match(exportedCopy, /```ts/)
  await page.getByRole('button', { name: '更多会话操作' }).click()
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('menuitem', { name: /导出会话 Markdown/ }).click(),
  ])
  assert.match(download.suggestedFilename(), /\.md$/)
  const downloadedPath = await download.path()
  if (downloadedPath) {
    const downloaded = readFileSync(downloadedPath, 'utf8')
    assert.match(downloaded, /SEARCH_MARKER_ALPHA/)
  }
  await page.waitForFunction(() => !document.querySelector('#toast') || document.querySelector('#toast')?.textContent?.includes('已导出会话 Markdown'))

  // 5c. In-thread search: Ctrl+F, match counter, next/prev, highlight and Esc.
  await page.keyboard.press('Control+f')
  const searchBar = page.locator('.conv-search-bar')
  await searchBar.waitFor()
  const searchInput = searchBar.getByLabel('搜索当前会话')
  await page.waitForFunction(() => document.activeElement === document.querySelector('.conv-search-input'))
  await searchInput.fill('SEARCH_MARKER_ALPHA')
  await page.waitForFunction(
    () => document.querySelector('.conv-search-count')?.textContent?.includes('1 / 2'),
  )
  assert.equal(await page.locator('.conv-search-hit').count(), 2)
  const activeHit = page.locator('.conv-search-active')
  assert.equal(await activeHit.count(), 1)
  const firstActiveId = await activeHit.getAttribute('data-item-id')
  await searchInput.press('Enter')
  await page.waitForFunction(
    () => document.querySelector('.conv-search-count')?.textContent?.includes('2 / 2'),
  )
  const secondActiveId = await page.locator('.conv-search-active').getAttribute('data-item-id')
  assert.notEqual(secondActiveId, firstActiveId)
  await searchInput.press('Shift+Enter')
  await page.waitForFunction(
    () => document.querySelector('.conv-search-count')?.textContent?.includes('1 / 2'),
  )
  await searchInput.press('Escape')
  await searchBar.waitFor({ state: 'hidden' })
  assert.equal(await page.locator('.conv-search-hit').count(), 0)

  // 5d. User-turn keyboard navigation and shortcut help dialog.
  await page.locator('.conv-author-name').first().click()
  await page.keyboard.press('Alt+ArrowUp')
  await page.waitForFunction(() => Boolean(document.querySelector('.conv-item-flash')))
  assert.ok(
    await page.evaluate(() => Boolean(document.querySelector('.conv-user.conv-item-flash'))),
    'Alt+ArrowUp jumps to a user message',
  )
  await page.keyboard.press('Shift+/')
  const shortcutsDialog = page.getByRole('dialog', { name: '会话快捷键' })
  await shortcutsDialog.waitFor()
  const modifier = await page.evaluate(() => /Mac|iPhone|iPad|iPod/i.test(navigator.platform) ? '⌘' : 'Ctrl')
  const pendingShortcut = shortcutsDialog.getByRole('listitem').filter({ hasText: '待处理' })
  assert.deepEqual(await pendingShortcut.locator('kbd').allTextContents(), [modifier, 'I'])
  await shortcutsDialog.getByRole('button', { name: '知道了' }).click()
  await shortcutsDialog.waitFor({ state: 'hidden' })

  // 6. Empty conversation starters prefill the composer without sending, and
  // clearing a draft from the header can be undone from the toast action.
  const created = await writeApi('POST', '/studio/conversations', { title: 'Empty UI check' })
  assert.equal(created.ok, true, JSON.stringify(created))
  const emptyId = created.data.conversation.id
  await page.goto(`/#/conversations/${emptyId}`, { waitUntil: 'domcontentloaded' })
  await page.locator('.conv-empty h2').filter({ hasText: '还没有消息' }).waitFor()
  const starters = page.locator('.conv-empty-starter')
  assert.equal(await starters.count(), 3)
  await starters.first().click()
  await page.waitForFunction(
    () =>
      (document.querySelector('#message')?.value ?? '').length > 0 &&
      document.activeElement?.id === 'message',
  )
  assert.equal(await page.locator('.conv-user').count(), 0)
  await page.locator('#message').fill('保留的草稿\n/clear')
  await page.locator('.conv-suggest').waitFor()
  await page.locator('#message').press('Enter')
  await page.waitForFunction(() => document.querySelector('#message')?.value === '')
  const toastUndo = page.locator('#toast').getByRole('button', { name: '撤销' })
  await toastUndo.waitFor()
  assert.match(await page.locator('#toast').innerText(), /已清空草稿/)
  await page.locator('#message').fill('清空后输入的新内容')
  await toastUndo.click()
  assert.equal(await page.locator('#message').inputValue(), '保留的草稿\n清空后输入的新内容')
  assert.equal(
    (await page.locator('#message').inputValue()).includes('/clear'),
    false,
    'undo restores draft text without the /clear command itself',
  )
  assert.equal(await page.locator('.conv-user').count(), 0)

  // 6b. Fresh session: Orca-style starters prefill the composer; legacy recent list is gone.
  await page.locator('#bar [data-action="new-tab"]').click()
  await page.locator('.new-thread').waitFor()
  assert.equal(await page.locator('.ns-recent').count(), 0, 'fresh session must not render the recent list')
  assert.equal(
    await page.locator('.new-thread .conv-doc-chat-settings').count(),
    1,
    'fresh session must expose the Orca chat settings menu',
  )
  const nsStarters = page.locator('.ns-starters .ns-starter')
  assert.equal(await nsStarters.count(), 3)
  await nsStarters.first().click()
  await page.waitForFunction(() => (document.querySelector('#message')?.value ?? '').length > 0)
  assert.match(await page.locator('.ns-starters-status').innerText(), /已填入输入框/)

  // 7. 390px viewport: no horizontal document overflow and jump pill stays inside.
  await page.goto(`/#/conversations/${conversationId}`, { waitUntil: 'domcontentloaded' })
  await page.locator('.conv-reply .conv-code-block').first().waitFor()
  await page.setViewportSize({ width: 390, height: 844 })
  await page.waitForTimeout(400)
  const narrow = await page.evaluate(() => {
    const pre = document.querySelector('.conv-reply .conv-code-block')
    return {
      sw: document.documentElement.scrollWidth,
      iw: window.innerWidth,
      bodySw: document.body.scrollWidth,
      codeOverflowX: pre ? getComputedStyle(pre).overflowX : null,
    }
  })
  assert.ok(narrow.sw <= narrow.iw + 1, `390px horizontal overflow: ${JSON.stringify(narrow)}`)
  assert.equal(narrow.codeOverflowX, 'auto')
  await page.evaluate(() => {
    const thread = document.querySelector('#thread')
    thread.scrollTop = 0
    thread.dispatchEvent(new Event('scroll'))
  })
  await page.locator('.conv-jump').waitFor()
  const jump390 = await page.evaluate(() => {
    const rect = document.querySelector('.conv-jump')?.getBoundingClientRect()
    return { left: rect?.left, right: rect?.right, iw: window.innerWidth }
  })
  assert.ok(jump390.left >= 0 && jump390.right <= jump390.iw, `jump out of 390px viewport: ${JSON.stringify(jump390)}`)
  await page.locator('#bar [data-action="new-tab"]').click()
  await page.locator('.new-thread').waitFor()
  await page.waitForTimeout(300)
  const freshNarrow = await page.evaluate(() => ({
    sw: document.documentElement.scrollWidth,
    iw: window.innerWidth,
  }))
  assert.ok(
    freshNarrow.sw <= freshNarrow.iw + 1,
    `390px fresh-session horizontal overflow: ${JSON.stringify(freshNarrow)}`,
  )

  assert.deepEqual(errors, [])
  console.log(
    'STUDIO_CONVERSATION_DETAIL_PASS',
    JSON.stringify({ conversationId, codeCopy: true, unseenJump: true, narrow390: true }),
  )
}

try {
  await main()
} catch (error) {
  console.error('[studio-conversation-detail-e2e] failed:', error)
  if (errors.length) console.error('[studio-conversation-detail-e2e] page errors:', JSON.stringify(errors))
  process.exitCode = 1
} finally {
  await context?.close().catch(() => {})
  await browser?.close().catch(() => {})
  if (server?.child) await stopRelay(server.child).catch(() => {})
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 })
  } catch {
    // best effort cleanup
  }
}
