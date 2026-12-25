// Deterministic browser E2E for conversation surface details.
// Covers code block copy + parser output, user/assistant message copy, drag hint,
// follow-up queue edit affordances, scroll-parking unread counter + smooth jump,
// empty-conversation starters and 390px overflow.
//
// Run after `npm run build`:
//   node tests/e2e/studio-conversation-detail.mjs
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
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
  assert.match(await page.locator('#toast').innerText(), /已复制消息/)

  const replyCopy = page.locator('.conv-reply [data-action="copy-reply"]').first()
  await replyCopy.click()
  await page.waitForFunction(
    () => document.querySelector('.conv-reply [data-action="copy-reply"]')?.getAttribute('data-status') === 'copied',
  )
  const copiedReply = await page.evaluate(() => window.__copied.at(-1))
  assert.ok(copiedReply.includes('const answer = 42'))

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

  // 6. Empty conversation starters prefill the composer without sending.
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
