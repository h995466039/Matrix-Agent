// Twelfth desktop polish pass: Agent Session feedback, message reconciliation,
// compact 1024x680 layout, terminal history preferences and dialog focus.
//
// Run after `npm run build`:
//   node tests/e2e/studio-polish-phase12.mjs
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {
  launchBrowser,
  makeRoot,
  removeRoot,
  startRelay,
  stopRelay,
} from '../ui/lib/harness.mjs'

const root = makeRoot('relay-ui')
const artifactDir = path.resolve('artifacts/desktop')
const baseTime = Date.UTC(2026, 11, 29, 1, 30, 0)
let server = null
let browser = null
let context = null
const errors = []

function iso(offsetMs = 0) {
  return new Date(baseTime + offsetMs).toISOString()
}

function okBody(data) {
  return { ok: true, data }
}

function errorBody(code, message) {
  return { ok: false, error: { code, message } }
}

async function fulfillJson(route, status, body) {
  await route.fulfill({
    status,
    contentType: 'application/json',
    body: JSON.stringify(body),
  })
}

async function newPage(viewport = { width: 1440, height: 900 }) {
  const page = await context.newPage()
  await page.setViewportSize(viewport)
  page.setDefaultTimeout(30_000)
  page.on('pageerror', (error) => errors.push(`pageerror: ${error}`))
  page.on('console', (message) => {
    if (message.type() === 'error' && !/Failed to load resource/i.test(message.text())) {
      errors.push(`console: ${message.text()}`)
    }
  })
  return page
}

async function closePage(page) {
  await page.unrouteAll({ behavior: 'ignoreErrors' })
  await page.close()
}

function makeSession(id, overrides = {}) {
  return {
    id,
    spaceId: 'SPACE-12',
    projectId: 'CORE',
    worktreePath: 'F:\\worktrees\\agent-session-phase12',
    worktreeId: 'WT-12',
    conversationId: 'CONV-12',
    agentId: 'pi',
    profileId: null,
    mode: 'chat',
    title: '核对第十二批会话细节',
    state: 'running',
    externalSessionId: null,
    model: 'gpt-5.4',
    effort: 'high',
    pid: 4212,
    launchArgv: ['--print'],
    envKeys: ['MATRIX_SESSION_TOKEN'],
    capabilities: {
      chatModes: ['structured', 'pty'],
      terminal: true,
      resume: true,
      attachments: true,
    },
    lastActivityAt: iso(8000),
    lastReadSeq: 0,
    createdAt: iso(-60_000),
    updatedAt: iso(8000),
    endedAt: null,
    exitCode: null,
    error: null,
    unread: false,
    needsAttention: false,
    runId: null,
    role: null,
    agentName: 'Pi',
    ...overrides,
  }
}

function makeInitialEvents() {
  return [
    {
      seq: 1,
      kind: 'state',
      role: 'system',
      payload: { state: 'running', previousState: 'starting' },
      createdAt: iso(-4000),
    },
    {
      seq: 2,
      kind: 'message',
      role: 'assistant',
      payload: {
        messageId: 'MSG-HISTORY-1',
        direction: 'out',
        body: '我先核对会话头、时间线和输入区，确认窄窗口下的实际占用。',
        state: 'delivered',
        source: 'structured',
      },
      createdAt: iso(-3000),
    },
    {
      seq: 3,
      kind: 'tool',
      role: 'tool',
      payload: { name: 'read_file', summary: 'frontend/src/studio/agents/AgentSessionView.tsx' },
      createdAt: iso(-2000),
    },
    {
      seq: 4,
      kind: 'message',
      role: 'assistant',
      payload: {
        messageId: 'MSG-HISTORY-2',
        direction: 'out',
        body: '详情已折叠，输入区保持单行；下一步验证失败反馈是否仍在原操作旁。',
        state: 'delivered',
        source: 'structured',
      },
      createdAt: iso(-1000),
    },
  ]
}

function terminalSnapshot(session, output, after = 0, dims = { cols: 100, rows: 30 }) {
  const cursor = output ? 42 : 0
  const shouldSendOutput = Boolean(output) && after < cursor
  return {
    sessionId: session.id,
    agentId: session.agentId,
    mode: session.mode,
    state: session.state,
    exitCode: session.exitCode,
    backend: 'pty',
    cols: dims.cols,
    rows: dims.rows,
    cursor: shouldSendOutput ? 0 : cursor,
    nextCursor: cursor,
    output: shouldSendOutput ? output : '',
    chunks: [],
    truncated: false,
    reset: false,
  }
}

async function installAgentSessionMock(page, options = {}) {
  const session = options.session ?? makeSession('AGS-PHASE12-001')
  const state = {
    session: { ...session },
    events: [...(options.events ?? makeInitialEvents())],
    terminalOutput:
      options.terminalOutput ??
      [
        'MATRIX TERMINAL HISTORY',
        '1  const result = await verifySessionLayout()',
        '2  console.log("terminal-history-sentinel")',
        '',
      ].join('\r\n'),
    terminalDims: { cols: 100, rows: 30 },
    actionHandler: options.actionHandler ?? null,
    messageHandler: options.messageHandler ?? null,
    deleteHandler: options.deleteHandler ?? null,
    messageCount: 0,
  }
  const sessionPath = `/api/v1/studio/agent-sessions/${encodeURIComponent(state.session.id)}`

  await page.route('**/api/v1/studio/agent-sessions**', async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const pathname = url.pathname.replace(/\/$/, '')

    if (pathname === '/api/v1/studio/agent-sessions' && request.method() === 'GET') {
      await fulfillJson(route, 200, okBody({ items: [state.session], nextCursor: null }))
      return
    }

    if (pathname === sessionPath && request.method() === 'GET') {
      await fulfillJson(route, 200, okBody(state.session))
      return
    }

    if (pathname === `${sessionPath}/events` && request.method() === 'GET') {
      const after = Number(url.searchParams.get('after') ?? 0)
      const items = state.events
        .filter((event) => event.seq > after)
        .toSorted((left, right) => left.seq - right.seq)
      const nextAfter = state.events.reduce(
        (maximum, event) => Math.max(maximum, event.seq),
        after,
      )
      await fulfillJson(route, 200, okBody({ items, nextAfter, hasMore: false }))
      return
    }

    if (pathname === `${sessionPath}/terminal` && request.method() === 'GET') {
      const after = Number(url.searchParams.get('after') ?? 0)
      await fulfillJson(
        route,
        200,
        okBody(
          terminalSnapshot(
            state.session,
            state.terminalOutput,
            after,
            state.terminalDims,
          ),
        ),
      )
      return
    }

    if (pathname === `${sessionPath}/messages` && request.method() === 'POST') {
      const body = request.postDataJSON()
      const outcome = state.messageHandler
        ? await state.messageHandler(body)
        : (() => {
            state.messageCount += 1
            const responseTime = iso(20_000 + state.messageCount * 1000)
            const eventTime = iso(20_000 + state.messageCount * 1000 - 120)
            const messageId = `MSG-REAL-${state.messageCount}`
            const seq = state.events.reduce(
              (maximum, event) => Math.max(maximum, event.seq),
              0,
            ) + 1
            state.events.push({
              seq,
              kind: 'message',
              role: 'user',
              payload: {
                clientId: body.clientId,
                direction: 'in',
                body: body.body,
                state: 'queued',
              },
              createdAt: eventTime,
            })
            state.session = {
              ...state.session,
              state: 'running',
              lastActivityAt: responseTime,
              updatedAt: responseTime,
            }
            return {
              status: 200,
              body: okBody({
                message: {
                  id: messageId,
                  sessionId: state.session.id,
                  clientRequestId: body.clientId,
                  direction: 'in',
                  body: body.body,
                  attachments: [],
                  state: 'applied',
                  error: null,
                  createdAt: responseTime,
                  deliveredAt: responseTime,
                  appliedAt: responseTime,
                },
                state: 'applied',
                sessionState: 'running',
                idempotentReplay: false,
              }),
            }
          })()
      await fulfillJson(route, outcome.status, outcome.body)
      return
    }

    if (pathname === `${sessionPath}/actions` && request.method() === 'POST') {
      const body = request.postDataJSON()
      if (!state.actionHandler && body.action === 'resize') {
        state.terminalDims = {
          cols: Number(body.cols) || state.terminalDims.cols,
          rows: Number(body.rows) || state.terminalDims.rows,
        }
      }
      const outcome = state.actionHandler
        ? await state.actionHandler(body)
        : {
            status: 200,
            body: okBody({ action: body.action, session: state.session }),
          }
      await fulfillJson(route, outcome.status, outcome.body)
      return
    }

    if (pathname === sessionPath && request.method() === 'DELETE') {
      const outcome = state.deleteHandler
        ? await state.deleteHandler()
        : {
            status: 200,
            body: okBody({ closed: true, session: state.session }),
          }
      await fulfillJson(route, outcome.status, outcome.body)
      return
    }

    await fulfillJson(route, 404, errorBody('E2E_NOT_FOUND', `未模拟 ${request.method()} ${pathname}`))
  })

  return state
}

async function openSession(page, sessionId) {
  await page.goto(`/#/agents/sessions/${encodeURIComponent(sessionId)}`, {
    waitUntil: 'domcontentloaded',
  })
  await page.locator('.cf-session-view').waitFor({ state: 'visible' })
  await page.locator('.cf-session-header').waitFor({ state: 'visible' })
}

async function main() {
  fs.mkdirSync(artifactDir, { recursive: true })
  server = await startRelay({ root, fakeHarnesses: true })

  browser = await launchBrowser(false)
  context = await browser.newContext({
    baseURL: server.baseUrl,
    viewport: { width: 1440, height: 900 },
    timezoneId: 'Asia/Shanghai',
  })
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], {
    origin: server.baseUrl,
  })

  // -------------------------------------------------------------------------
  // 1. At 1024x680 the session details stay folded, the timeline keeps at
  //    least 300 px, the summary remains compact and the composer stays on one
  //    row. Late queued events reconcile into the response bubble by clientId,
  //    while a second intentional send remains a distinct bubble.
  // -------------------------------------------------------------------------
  {
    const page = await newPage({ width: 1024, height: 680 })
    const session = makeSession('AGS-PHASE12-001')
    await installAgentSessionMock(page, { session })
    await openSession(page, session.id)
    await page.locator('.cf-timeline').waitFor({ state: 'visible' })

    const geometry = await page.evaluate(() => {
      const rect = (selector) => {
        const node = document.querySelector(selector)
        return node ? node.getBoundingClientRect().toJSON() : null
      }
      const details = document.querySelector('.cf-session-details')
      const summary = document.querySelector('.cf-session-summary')
      const row = document.querySelector('.cf-composer-row')
      const side = document.querySelector('.cf-composer-side')
      const select = document.querySelector('.cf-composer-timing')
      const input = document.querySelector('.cf-composer-input')
      return {
        detailsOpen: details instanceof HTMLDetailsElement ? details.open : null,
        timeline: rect('.cf-timeline'),
        summary: rect('.cf-session-summary'),
        row: rect('.cf-composer-row'),
        side: rect('.cf-composer-side'),
        select: rect('.cf-composer-timing'),
        input: rect('.cf-composer-input'),
        rowOverflow:
          row instanceof HTMLElement ? row.scrollWidth - row.clientWidth : null,
        sideCenters:
          side instanceof HTMLElement
            ? Array.from(side.children).map((child) => {
                const box = child.getBoundingClientRect()
                return box.top + box.height / 2
              })
            : [],
        selectText: select instanceof HTMLSelectElement ? select.selectedOptions[0]?.text : '',
        viewportWidth: window.innerWidth,
      }
    })

    assert.equal(geometry.detailsOpen, false, 'session details should start folded')
    assert.ok(geometry.timeline?.height >= 300, `timeline height ${geometry.timeline?.height}`)
    assert.ok(geometry.summary?.height <= 21, `summary height ${geometry.summary?.height}`)
    assert.ok(geometry.rowOverflow <= 1, `composer row overflow ${geometry.rowOverflow}`)
    assert.ok(geometry.select?.width >= 96, `timing select width ${geometry.select?.width}`)
    assert.equal(geometry.selectText, '下一轮发送')
    assert.ok(
      geometry.input?.right <= geometry.row?.right + 1,
      'composer input should remain inside the row',
    )
    assert.ok(
      geometry.side?.right <= geometry.viewportWidth,
      'composer actions should remain inside the viewport',
    )
    const sideCenters = geometry.sideCenters
    assert.ok(
      sideCenters.every((center) => Math.abs(center - sideCenters[0]) <= 2),
      `composer controls should share one line: ${sideCenters.join(', ')}`,
    )

    await page.screenshot({
      path: path.join(artifactDir, 'polish-phase12-agent-session-1024x680.png'),
    })

    const input = page.locator('.cf-composer-input')
    const send = page.locator('.cf-send-btn')
    await page.locator('.cf-composer-timing').selectOption('steer')
    await input.fill('AUDIT28 迟到确认')
    await send.click()
    await page.waitForFunction(() => {
      const bubbles = Array.from(document.querySelectorAll('.cf-bubble-body'))
      return bubbles.filter((node) => node.textContent?.trim() === 'AUDIT28 迟到确认').length === 1
    })

    let bubbles = page.locator('.cf-bubble-body').filter({ hasText: 'AUDIT28 迟到确认' })
    assert.equal(await bubbles.count(), 1)
    assert.match(await page.locator('.cf-bubble').filter({ hasText: 'AUDIT28 迟到确认' }).innerText(), /已应用/)

    await page.locator('.cf-composer-timing').selectOption('auto')
    await input.fill('AUDIT28 迟到确认')
    await send.click()
    await page.waitForFunction(() => {
      const bubbles = Array.from(document.querySelectorAll('.cf-bubble-body'))
      return bubbles.filter((node) => node.textContent?.trim() === 'AUDIT28 迟到确认').length === 2
    })
    bubbles = page.locator('.cf-bubble-body').filter({ hasText: 'AUDIT28 迟到确认' })
    assert.equal(await bubbles.count(), 2, 'intentional duplicate sends remain separate')
    const userBubbles = page.locator('.cf-bubble').filter({ hasText: 'AUDIT28 迟到确认' })
    assert.equal(await userBubbles.count(), 2)
    for (let index = 0; index < 2; index += 1) {
      assert.match(await userBubbles.nth(index).innerText(), /已应用/)
    }

    await closePage(page)
  }

  // -------------------------------------------------------------------------
  // 2. Interrupt and close failures stay beside their originating operation.
  //    Interrupt feedback does not move the tabs, timeline or textarea. Close
  //    feedback exists only in the dialog. Tab/Shift+Tab wrap, Esc restores the
  //    opener, and a successful close removes the close entry while keeping
  //    restart available.
  // -------------------------------------------------------------------------
  {
    const page = await newPage({ width: 1024, height: 680 })
    const session = makeSession('AGS-PHASE12-002')
    let interruptAttempts = 0
    let deleteAttempts = 0
    const state = await installAgentSessionMock(page, {
      session,
      actionHandler: async (body) => {
        if (body.action !== 'interrupt') {
          return {
            status: 200,
            body: okBody({ action: body.action, session: state.session }),
          }
        }
        interruptAttempts += 1
        if (interruptAttempts === 1) {
          return {
            status: 503,
            body: errorBody('E2E_INTERRUPT_FAILED', '模拟中断失败：Agent 暂未响应'),
          }
        }
        return {
          status: 200,
          body: okBody({ action: 'interrupt', session: state.session }),
        }
      },
      deleteHandler: async () => {
        deleteAttempts += 1
        if (deleteAttempts === 1) {
          return {
            status: 503,
            body: errorBody('E2E_CLOSE_FAILED', '模拟关闭失败：仍有子进程未退出'),
          }
        }
        state.session = {
          ...state.session,
          state: 'stopped',
          pid: null,
          endedAt: iso(30_000),
          updatedAt: iso(30_000),
          exitCode: 0,
        }
        return {
          status: 200,
          body: okBody({ closed: true, session: state.session }),
        }
      },
    })
    await openSession(page, session.id)
    await page.locator('.cf-timeline').waitFor({ state: 'visible' })

    const closeButton = page
      .locator('.cf-session-actions')
      .getByRole('button', { name: '关闭', exact: true })
    await closeButton.click()
    const dialog = page.locator('dialog.cf-dialog')
    await dialog.waitFor({ state: 'visible' })
    const cancelButton = dialog.getByRole('button', { name: '取消', exact: true })
    const confirmButton = dialog.getByRole('button', {
      name: '关闭并终止进程',
      exact: true,
    })
    const dialogClose = dialog.getByRole('button', { name: '关闭对话框', exact: true })
    assert.equal(
      await page.evaluate(() => document.activeElement?.textContent?.trim()),
      '取消',
      'cancel should receive initial focus',
    )
    await confirmButton.focus()
    await page.keyboard.press('Tab')
    assert.equal(await dialogClose.evaluate((node) => node === document.activeElement), true)
    await page.keyboard.press('Shift+Tab')
    assert.equal(await confirmButton.evaluate((node) => node === document.activeElement), true)
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'detached' })
    await page.waitForFunction(
      () => document.activeElement?.textContent?.trim() === '关闭',
      null,
      { timeout: 3000 },
    )

    const beforeInterrupt = await page.evaluate(() => {
      const box = (selector) => document.querySelector(selector)?.getBoundingClientRect().toJSON()
      return {
        tabs: box('.cf-session-tabs'),
        timeline: box('.cf-timeline'),
        status: box('.cf-composer-status'),
        input: box('.cf-composer-input'),
      }
    })
    const composer = page.locator('.cf-composer')
    await composer.getByRole('button', { name: '中断', exact: true }).click()
    const inlineError = page.locator('.cf-composer-inline-error')
    await inlineError.waitFor({ state: 'visible' })
    assert.match(await inlineError.innerText(), /中断失败.*模拟中断失败/)
    assert.equal(
      await inlineError.evaluate((node) => getComputedStyle(node).animationName),
      'cf-feedback-in',
    )
    const afterInterrupt = await page.evaluate(() => {
      const box = (selector) => document.querySelector(selector)?.getBoundingClientRect().toJSON()
      return {
        tabs: box('.cf-session-tabs'),
        timeline: box('.cf-timeline'),
        status: box('.cf-composer-status'),
        input: box('.cf-composer-input'),
      }
    })
    for (const key of ['tabs', 'timeline', 'status', 'input']) {
      assert.ok(
        Math.abs(afterInterrupt[key].top - beforeInterrupt[key].top) <= 0.5,
        `${key} moved when interrupt feedback appeared`,
      )
      assert.ok(
        Math.abs(afterInterrupt[key].height - beforeInterrupt[key].height) <= 0.5,
        `${key} resized when interrupt feedback appeared: ${JSON.stringify({
          before: beforeInterrupt,
          after: afterInterrupt,
        })}`,
      )
    }
    await inlineError.getByRole('button', { name: '重试', exact: true }).click()
    await inlineError.waitFor({ state: 'detached' })
    assert.equal(interruptAttempts, 2)

    await closeButton.click()
    await dialog.waitFor({ state: 'visible' })
    await confirmButton.click()
    const closeError = dialog.locator('.cf-error')
    await closeError.waitFor({ state: 'visible' })
    assert.match(await closeError.innerText(), /模拟关闭失败/)
    assert.equal(await page.locator('.cf-action-feedback').count(), 0)
    assert.equal(
      await page.locator('.cf-session-view > .cf-error').filter({ hasText: '模拟关闭失败' }).count(),
      0,
    )
    await confirmButton.click()
    await dialog.waitFor({ state: 'detached' })
    await page.waitForFunction(
      () => document.querySelector('.cf-session-title-row .cf-pill')?.textContent?.trim() === '已停止',
    )
    assert.equal(
      await page
        .locator('.cf-session-actions')
        .getByRole('button', { name: '关闭', exact: true })
        .count(),
      0,
    )
    assert.equal(
      await page
        .locator('.cf-session-actions')
        .getByRole('button', { name: '重启', exact: true })
        .count(),
      1,
    )
    assert.match(await page.locator('.cf-session-tabs').innerText(), /进程已终止 · 记录已保留/)
    assert.match(await page.locator('.cf-composer-hint').innerText(), /记录与 transcript 已保留/)
    assert.match(await page.locator('.cf-composer-hint').innerText(), /重启/)
    assert.doesNotMatch(await page.locator('.cf-composer-hint').innerText(), /点击“关闭”/)

    await page.screenshot({
      path: path.join(artifactDir, 'polish-phase12-agent-session-closed-1024x680.png'),
    })
    await closePage(page)
  }

  // -------------------------------------------------------------------------
  // 3. Stop failure appears beside the topbar action with retry, uses no
  //    duplicate toast, and disappears after an in-place retry. Reduced motion
  //    disables the feedback animation.
  // -------------------------------------------------------------------------
  {
    const page = await newPage({ width: 1024, height: 680 })
    const session = makeSession('AGS-PHASE12-003')
    let stopAttempts = 0
    const state = await installAgentSessionMock(page, {
      session,
      actionHandler: async (body) => {
        if (body.action !== 'stop') {
          return {
            status: 200,
            body: okBody({ action: body.action, session: state.session }),
          }
        }
        stopAttempts += 1
        if (stopAttempts === 1) {
          return {
            status: 503,
            body: errorBody('E2E_STOP_FAILED', '模拟停止失败：子进程仍在运行'),
          }
        }
        state.session = {
          ...state.session,
          state: 'stopped',
          pid: null,
          endedAt: iso(40_000),
          updatedAt: iso(40_000),
          exitCode: 0,
        }
        return {
          status: 200,
          body: okBody({ action: 'stop', session: state.session }),
        }
      },
    })
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await openSession(page, session.id)

    const stopButton = page
      .locator('.cf-session-actions')
      .getByRole('button', { name: '停止', exact: true })
    await stopButton.click()
    const feedback = page.locator('.cf-session-actions .cf-action-feedback')
    await feedback.waitFor({ state: 'visible' })
    assert.match(await feedback.innerText(), /停止失败，仍在运行/)
    assert.match(await feedback.innerText(), /模拟停止失败/)
    assert.equal(await page.locator('.studio-toast').count(), 0)
    assert.equal(
      await feedback.evaluate((node) => getComputedStyle(node).animationName),
      'none',
    )
    const feedbackBox = await feedback.boundingBox()
    const stopBox = await stopButton.boundingBox()
    assert.ok(
      feedbackBox && stopBox && feedbackBox.x + feedbackBox.width <= stopBox.x + 1,
      'stop failure feedback should sit immediately before the stop action',
    )
    await page.screenshot({
      path: path.join(artifactDir, 'polish-phase12-stop-feedback-1024x680.png'),
    })

    await feedback.getByRole('button', { name: '重试', exact: true }).click()
    await feedback.waitFor({ state: 'detached' })
    await page.waitForFunction(
      () => document.querySelector('.cf-session-title-row .cf-pill')?.textContent?.trim() === '已停止',
    )
    assert.equal(stopAttempts, 2)
    assert.equal(
      await page
        .locator('.cf-session-actions')
        .getByRole('button', { name: '关闭', exact: true })
        .count(),
      0,
    )
    assert.equal(
      await page
        .locator('.cf-session-actions')
        .getByRole('button', { name: '重启', exact: true })
        .count(),
      1,
    )
    await closePage(page)
  }

  // -------------------------------------------------------------------------
  // 4. Clear explains its local-only scope, history remains readable, and the
  //    terminal font size plus snapshot expansion survive a full reload.
  // -------------------------------------------------------------------------
  {
    const page = await newPage({ width: 1440, height: 900 })
    const session = makeSession('AGS-PHASE12-004')
    await installAgentSessionMock(page, { session })
    await openSession(page, session.id)
    await page
      .getByRole('tablist', { name: 'Agent 会话视图' })
      .getByRole('tab', { name: '终端', exact: true })
      .click()
    await page.locator('.cf-terminal-host .xterm').waitFor({ state: 'visible' })
    await page.waitForFunction(() => {
      const text = document.querySelector('.cf-terminal-toolbar small')?.textContent ?? ''
      return /\d+×\d+/.test(text)
    })

    const toolbar = page.locator('.cf-terminal-toolbar')
    assert.equal(await toolbar.getByText('12px', { exact: true }).count(), 1)
    const dimensionsBeforeResize = await toolbar.locator('small').innerText()
    await page.getByRole('button', { name: '放大终端字号', exact: true }).click()
    assert.equal(await toolbar.getByText('13px', { exact: true }).count(), 1)
    await page.waitForFunction(
      (previous) =>
        document.querySelector('.cf-terminal-toolbar small')?.textContent !== previous,
      dimensionsBeforeResize,
    )
    assert.notEqual(await toolbar.locator('small').innerText(), dimensionsBeforeResize)

    const screen = await page.locator('.xterm-screen').boundingBox()
    assert.ok(screen)
    await page.mouse.move(screen.x + 1, screen.y + 9)
    await page.mouse.down()
    await page.mouse.move(screen.x + Math.min(screen.width - 4, 190), screen.y + 9, {
      steps: 8,
    })
    await page.mouse.up()
    const copyButton = toolbar.getByRole('button', { name: '复制', exact: true })
    await page.waitForFunction(() => {
      const button = Array.from(document.querySelectorAll('.cf-terminal-toolbar button')).find(
        (node) => node.textContent?.trim() === '复制',
      )
      return button instanceof HTMLButtonElement && !button.disabled
    })
    const selectionColors = await page.evaluate(() => {
      const overlay = document.querySelector('.xterm-selection div')
      const rows = document.querySelector('.xterm-rows')
      if (!overlay || !rows) return null
      const background = getComputedStyle(overlay).backgroundColor
      const foreground = getComputedStyle(rows).color
      const parse = (value) => {
        const match = value.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/)
        return match ? match.slice(1, 4).map(Number) : null
      }
      const luminance = (rgb) => {
        const channels = rgb.map((channel) => {
          const value = channel / 255
          return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
        })
        return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2]
      }
      const backgroundRgb = parse(background)
      const foregroundRgb = parse(foreground)
      if (!backgroundRgb || !foregroundRgb) return null
      const backgroundLum = luminance(backgroundRgb)
      const foregroundLum = luminance(foregroundRgb)
      return {
        background,
        foreground,
        contrast:
          (Math.max(backgroundLum, foregroundLum) + 0.05) /
          (Math.min(backgroundLum, foregroundLum) + 0.05),
      }
    })
    assert.ok(
      selectionColors && selectionColors.contrast >= 4.5,
      `terminal selection contrast ${JSON.stringify(selectionColors)}`,
    )
    await copyButton.click()
    const copied = await page.evaluate(() => navigator.clipboard.readText())
    assert.match(copied, /^MATRIX TERMINAL HISTORY/)
    assert.doesNotMatch(copied, /const result/)

    await page.getByRole('button', { name: '清屏', exact: true }).click()
    const clearNote = page.locator('.cf-terminal-clear-note')
    await clearNote.waitFor({ state: 'visible' })
    await page.waitForFunction(() => {
      const button = Array.from(document.querySelectorAll('.cf-terminal-toolbar button')).find(
        (node) => node.textContent?.trim() === '复制',
      )
      return button instanceof HTMLButtonElement && button.disabled
    })
    await page.evaluate(
      () =>
        new Promise((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(resolve))
        }),
    )
    const staleSelectionRects = await page.evaluate(() =>
      Array.from(document.querySelectorAll('.xterm-selection div')).map((node) =>
        node.getBoundingClientRect().toJSON(),
      ),
    )
    assert.ok(
      staleSelectionRects.every((rect) => rect.width === 0 || rect.height === 0),
      `clear should remove the selection overlay: ${JSON.stringify(staleSelectionRects)}`,
    )
    assert.match(await clearNote.innerText(), /仅影响本机显示/)
    assert.match(await clearNote.innerText(), /历史仍保留/)
    const history = page.locator('details.cf-terminal-text')
    assert.equal(await history.evaluate((node) => node.open), false)
    const terminalHeightBeforeHistory = await page
      .locator('.cf-terminal-host')
      .evaluate((node) => node.getBoundingClientRect().height)
    await clearNote.getByRole('button', { name: '查看历史', exact: true }).click()
    await page.waitForFunction(
      () => document.querySelector('details.cf-terminal-text')?.open === true,
    )
    await page.waitForFunction(
      (previousHeight) =>
        document.querySelector('.cf-terminal-host')?.getBoundingClientRect().height <
        previousHeight - 20,
      terminalHeightBeforeHistory,
    )
    await page.evaluate(
      () =>
        new Promise((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(resolve))
        }),
    )
    const resizedSelectionRects = await page.evaluate(() =>
      Array.from(document.querySelectorAll('.xterm-selection div')).map((node) =>
        node.getBoundingClientRect().toJSON(),
      ),
    )
    assert.ok(
      resizedSelectionRects.every((rect) => rect.width === 0 || rect.height === 0),
      `terminal resize should not repaint the cleared selection: ${JSON.stringify(resizedSelectionRects)}`,
    )
    assert.equal(
      await history.locator('summary').evaluate((node) => node === document.activeElement),
      true,
    )
    assert.match(await history.locator('pre').innerText(), /terminal-history-sentinel/)

    const storedBeforeReload = await page.evaluate(() => ({
      fontSize: localStorage.getItem('matrix.studio.agentTerminal.fontSize'),
      historyOpen: localStorage.getItem('matrix.studio.agentTerminal.historyOpen'),
    }))
    assert.deepEqual(storedBeforeReload, { fontSize: '13', historyOpen: '1' })
    await page.screenshot({
      path: path.join(artifactDir, 'polish-phase12-terminal-history-1440.png'),
    })

    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.locator('.cf-session-view').waitFor({ state: 'visible' })
    await page
      .getByRole('tablist', { name: 'Agent 会话视图' })
      .getByRole('tab', { name: '终端', exact: true })
      .click()
    await page.locator('.cf-terminal-host .xterm').waitFor({ state: 'visible' })
    assert.equal(
      await page.locator('.cf-terminal-toolbar').getByText('13px', { exact: true }).count(),
      1,
    )
    assert.equal(
      await page.locator('details.cf-terminal-text').evaluate((node) => node.open),
      true,
    )
    assert.match(
      await page.locator('details.cf-terminal-text pre').innerText(),
      /terminal-history-sentinel/,
    )
    await closePage(page)
  }

  assert.deepEqual(errors, [])
  console.log('[studio-polish-phase12] browser verification passed')
}

main()
  .catch((error) => {
    console.error('[studio-polish-phase12] FAILED:', error)
    if (errors.length) {
      console.error('[studio-polish-phase12] page errors:', JSON.stringify(errors))
    }
    process.exitCode = 1
  })
  .finally(async () => {
    try {
      await context?.close()
    } catch {
      // ignore cleanup failures
    }
    try {
      await browser?.close()
    } catch {
      // ignore cleanup failures
    }
    try {
      if (server) await stopRelay(server.child)
    } catch (error) {
      console.error('[studio-polish-phase12] cleanup warning:', error)
    }
    try {
      await removeRoot(root)
    } catch (error) {
      console.error('[studio-polish-phase12] cleanup warning:', error)
    }
  })
