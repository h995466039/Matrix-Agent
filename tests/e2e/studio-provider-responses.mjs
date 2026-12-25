// Real-provider Studio E2E for the `openai-responses` provider protocol:
// a real built Studio React page, the real backend and an isolated temporary
// SQLite database drive a temporary loopback OpenAI Responses upstream
// (GET /v1/models + streaming POST /v1/responses over SSE).
//
// No page.route / request interception is used. No real credential is needed:
// the upstream is loopback HTTP and the provider is configured without
// credentialRef (keyless loopback).
//
// Run after `npm run build`:
//   node tests/e2e/studio-provider-responses.mjs
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  apiFactory,
  launchBrowser,
  makeRoot,
  startRelay,
  stopRelay,
  waitFor,
} from '../ui/lib/harness.mjs'

const REMOTE_MODEL_ID = 'studio-e2e-responses-model'
const REMOTE_MODEL_NAME = 'Studio E2E Responses Model'
const PROVIDER_NAME = 'Studio E2E Responses Upstream'

const FIXTURE_TEMPLATES = [
  '的回复：',
  '发布简报：',
  'Matrix 的分工建议：',
]

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
}

function textFromInputItem(item) {
  if (!item || typeof item !== 'object') return ''
  if (typeof item.text === 'string') return item.text
  const content = item.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((part) => {
      if (typeof part === 'string') return part
      if (part && typeof part === 'object' && typeof part.text === 'string') return part.text
      return ''
    })
    .join('')
}

/**
 * Temporary loopback OpenAI Responses upstream.
 * Modes:
 *  - normal: SSE events split across delayed chunks
 *  - gated: sends the first text delta, waits for releaseGate(), then completes
 */
async function startUpstream() {
  const state = {
    mode: 'normal',
    queuedModes: [],
    modelRequests: [],
    responsesRequests: [],
    sockets: new Set(),
    responses: new Set(),
    timers: new Set(),
    replySeq: 0,
    currentGate: null,
  }

  function queueMode(mode) {
    state.queuedModes.push(mode)
  }

  function nextMode() {
    return state.queuedModes.shift() ?? state.mode
  }

  function makeGate() {
    let resolveGate
    const promise = new Promise((resolvePromise) => {
      resolveGate = resolvePromise
    })
    return {
      promise,
      resolve: () => resolveGate(),
      sent: false,
      released: false,
    }
  }

  function releaseGate() {
    const gate = state.currentGate
    if (!gate) return false
    gate.released = true
    gate.resolve()
    return true
  }

  function recordHeaders(req) {
    const headers = {}
    for (const [key, value] of Object.entries(req.headers)) {
      if (typeof value === 'string') headers[key.toLowerCase()] = value
      else if (Array.isArray(value)) headers[key.toLowerCase()] = value.join(',')
    }
    return headers
  }

  function sendSse(res, event, payload) {
    if (res.destroyed || res.writableEnded) return false
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`)
      return true
    } catch {
      return false
    }
  }

  function sendResponsesDelta(res, delta) {
    return sendSse(res, 'response.output_text.delta', {
      type: 'response.output_text.delta',
      item_id: 'msg_e2e_1',
      output_index: 0,
      content_index: 0,
      delta,
    })
  }

  function finishResponsesStream(res, record, fullReply) {
    if (res.destroyed || res.writableEnded) return
    sendSse(res, 'response.output_text.done', {
      type: 'response.output_text.done',
      item_id: 'msg_e2e_1',
      output_index: 0,
      content_index: 0,
      text: fullReply,
    })
    sendSse(res, 'response.output_item.done', {
      type: 'response.output_item.done',
      output_index: 0,
      item: {
        id: 'msg_e2e_1',
        type: 'message',
        status: 'completed',
        role: 'assistant',
        content: [{ type: 'output_text', text: fullReply, annotations: [] }],
      },
    })
    sendSse(res, 'response.completed', {
      type: 'response.completed',
      response: {
        id: 'resp_e2e_1',
        status: 'completed',
        output: [
          {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: fullReply }],
          },
        ],
        usage: {
          input_tokens: 29,
          output_tokens: 7,
          input_tokens_details: { cached_tokens: 3 },
        },
      },
    })
    res.end()
    record.doneAt = Date.now()
    record.completed = true
  }

  async function handleResponses(req, res, rawBody) {
    const receivedAt = Date.now()
    let parsed
    try {
      parsed = rawBody ? JSON.parse(rawBody) : {}
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'invalid JSON body' } }))
      return
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'invalid JSON body' } }))
      return
    }

    const rawInput = Array.isArray(parsed.input) ? parsed.input : []
    const inputSummary = rawInput.map((item) => {
      const role = item && typeof item === 'object' && typeof item.role === 'string' ? item.role : null
      const content = item && typeof item === 'object' && Array.isArray(item.content) ? item.content : []
      const partTypes = content.map((part) =>
        part && typeof part === 'object' && typeof part.type === 'string' ? part.type : null,
      )
      return { role, partTypes, text: textFromInputItem(item) }
    })
    const lastUser = [...inputSummary].reverse().find((entry) => entry.role === 'user')?.text ?? ''

    const rawTools = Array.isArray(parsed.tools) ? parsed.tools : []
    const toolsSummary = rawTools.map((tool) => ({
      type: tool && typeof tool === 'object' && typeof tool.type === 'string' ? tool.type : null,
      name: tool && typeof tool === 'object' && typeof tool.name === 'string' ? tool.name : null,
      hasFunctionField: Boolean(
        tool &&
          typeof tool === 'object' &&
          Object.prototype.hasOwnProperty.call(tool, 'function'),
      ),
    }))

    const mode = nextMode()
    const record = {
      path: req.url,
      method: req.method,
      headers: recordHeaders(req),
      receivedAt,
      model: typeof parsed.model === 'string' ? parsed.model : null,
      stream: parsed.stream === true,
      instructions: typeof parsed.instructions === 'string' ? parsed.instructions : null,
      input: inputSummary,
      tools: toolsSummary,
      toolNames: toolsSummary.map((tool) => tool.name).filter(Boolean),
      toolChoice: typeof parsed.tool_choice === 'string' ? parsed.tool_choice : null,
      mode,
      reply: null,
      partial: null,
      completionMarker: null,
      chunks: [],
      completed: false,
      aborted: false,
      firstChunkSent: false,
      firstChunkAt: null,
      doneAt: null,
    }
    state.responsesRequests.push(record)

    if (record.model !== REMOTE_MODEL_ID) {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: `unexpected model ${record.model}` } }))
      record.doneAt = Date.now()
      return
    }

    state.replySeq += 1
    const seq = state.replySeq
    const completionMarker = `Responses流式完成标记-${seq}`
    const prefix = `来自临时真实 Responses 上游的第${seq}段流式回答：收到「${lastUser}」。`
    const middle = '这是继续输出的真实 Responses 增量内容。'
    const suffix = completionMarker
    const fullReply = `${prefix}${middle}${suffix}`
    record.reply = fullReply
    record.partial = prefix
    record.completionMarker = completionMarker

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    })
    res.flushHeaders?.()

    sendSse(res, 'response.created', {
      type: 'response.created',
      response: { id: 'resp_e2e_1', status: 'in_progress', output: [] },
    })
    sendSse(res, 'response.output_item.added', {
      type: 'response.output_item.added',
      output_index: 0,
      item: {
        id: 'msg_e2e_1',
        type: 'message',
        status: 'in_progress',
        role: 'assistant',
        content: [],
      },
    })

    if (mode === 'gated') {
      const gate = makeGate()
      state.currentGate = gate
      record.chunks.push(prefix)
      record.firstChunkAt = Date.now()
      record.firstChunkSent = sendResponsesDelta(res, prefix)
      gate.sent = record.firstChunkSent
      let closed = false
      res.on('close', () => {
        closed = true
        if (!res.writableEnded) record.aborted = true
        if (!gate.released) releaseGate()
      })
      await gate.promise
      if (closed || record.aborted || res.destroyed || res.writableEnded) return
      for (const chunk of [middle, suffix]) {
        await sleep(90)
        if (closed || record.aborted || res.destroyed || res.writableEnded) return
        record.chunks.push(chunk)
        sendResponsesDelta(res, chunk)
      }
      finishResponsesStream(res, record, fullReply)
      return
    }

    // normal
    for (const chunk of [prefix, middle, suffix]) {
      if (record.aborted || res.destroyed || res.writableEnded) return
      if (chunk === prefix) {
        record.firstChunkAt = Date.now()
        record.firstChunkSent = true
      }
      record.chunks.push(chunk)
      sendResponsesDelta(res, chunk)
      await sleep(120)
    }
    finishResponsesStream(res, record, fullReply)
  }

  const server = createHttpServer((req, res) => {
    state.responses.add(res)
    res.on('close', () => state.responses.delete(res))
    const pathname = (req.url ?? '').split('?')[0]
    if (req.method === 'GET' && pathname === '/v1/models') {
      const record = {
        path: req.url,
        method: req.method,
        headers: recordHeaders(req),
        receivedAt: Date.now(),
      }
      state.modelRequests.push(record)
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
      res.end(
        JSON.stringify({
          object: 'list',
          data: [
            {
              id: REMOTE_MODEL_ID,
              object: 'model',
              created: 1_700_000_000,
              owned_by: 'studio-e2e',
              name: REMOTE_MODEL_NAME,
              context_window: 32768,
              vision: false,
              reasoning: false,
            },
          ],
        }),
      )
      return
    }
    if (req.method === 'POST' && pathname === '/v1/responses') {
      const chunks = []
      req.on('data', (chunk) => chunks.push(chunk))
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8')
        void handleResponses(req, res, rawBody).catch((error) => {
          if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' })
          if (!res.writableEnded) {
            res.end(JSON.stringify({ error: { message: String(error?.message ?? error) } }))
          }
        })
      })
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'not found' } }))
  })
  server.on('connection', (socket) => {
    state.sockets.add(socket)
    socket.on('close', () => state.sockets.delete(socket))
  })

  await new Promise((resolveListen, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolveListen())
  })
  const { port } = server.address()
  const baseUrl = `http://127.0.0.1:${port}`

  return {
    state,
    baseUrl,
    endpoint: `${baseUrl}/v1`,
    queueMode,
    releaseGate,
    async close() {
      for (const timer of state.timers) clearTimeout(timer)
      state.timers.clear()
      if (state.currentGate && !state.currentGate.released) releaseGate()
      for (const res of state.responses) {
        try {
          res.destroy()
        } catch {
          // ignore
        }
      }
      for (const socket of state.sockets) {
        try {
          socket.destroy()
        } catch {
          // ignore
        }
      }
      await new Promise((resolveClose) => server.close(() => resolveClose()))
    },
  }
}

async function readProjection(api, conversationId) {
  const reply = await api('GET', `/conversations/${conversationId}`)
  assert.equal(reply.status, 200, `conversation projection HTTP ${reply.status}`)
  assert.ok(reply.ok, `conversation projection failed: ${JSON.stringify(reply.body)?.slice(0, 300)}`)
  return reply.data
}

function replyItemFor(projection, generation) {
  if (!generation) return null
  return (
    projection.items.find((item) => item.id === generation.itemId) ??
    projection.items.find(
      (item) => item.sourceType === 'studio_reply' && item.sourceId === generation.id,
    ) ??
    projection.items.find((item) => item.payload?.generationId === generation.id) ??
    null
  )
}

async function sendMessage(page, text) {
  const textarea = page.locator('#message')
  await textarea.waitFor({ state: 'visible' })
  await textarea.fill(text)
  await page.waitForFunction(
    () => {
      const button = document.querySelector('.compose .send')
      return Boolean(button && !(button instanceof HTMLButtonElement && button.disabled))
    },
    null,
    { timeout: 10_000 },
  )
  await textarea.press('Enter')
}

async function main() {
  let upstream = null
  let server = null
  let browser = null
  let context = null
  let page = null
  let root = ''
  const pageErrors = []
  const consoleErrors = []
  const httpErrors = []

  try {
    upstream = await startUpstream()
    root = makeRoot('relay-studio-responses-')
    server = await startRelay({ root })
    browser = await launchBrowser(false)
    context = await browser.newContext({
      baseURL: server.baseUrl,
      viewport: { width: 1440, height: 900 },
    })
    page = await context.newPage()

    const api = apiFactory(server)
    page.setDefaultTimeout(20_000)
    page.on('pageerror', (error) => pageErrors.push(String(error)))
    page.on('console', (message) => {
      if (message.type() === 'error' && !/Failed to load resource/i.test(message.text())) {
        consoleErrors.push(message.text())
      }
    })
    page.on('response', (response) => {
      if (response.status() >= 400) {
        const url = new URL(response.url())
        httpErrors.push(`${response.request().method()} ${url.pathname} ${response.status()}`)
      }
    })

    // 1. Real new Studio React shell (not legacy #/now or V5 fallback).
    await page.goto(`${server.baseUrl}/#/`, { waitUntil: 'domcontentloaded' })
    await page.locator('#bar').waitFor({ state: 'visible' })
    await page.locator('#hNav').waitFor({ state: 'visible' })
    await page.locator('.new-thread').waitFor({ state: 'visible' })
    await page
      .locator('.new-thread')
      .getByRole('heading', { level: 1, name: '从哪里开始？' })
      .waitFor({ state: 'visible' })
    await page.locator('.new-thread .brand-art .waves path').first().waitFor({ state: 'visible' })
    assert.equal(
      await page.evaluate(() => new URLSearchParams(window.location.search).get('relay.ui')),
      null,
      'must render the new Studio React UI, not the legacy V5 UI',
    )

    // 2. Open settings -> providers, create a keyless loopback openai-responses provider via UI.
    await page.locator('#hNav').getByRole('button', { name: /设置/ }).click()
    const settings = page.locator('dialog#panel.preferences[open]')
    await settings.waitFor({ state: 'visible' })
    await settings.locator('.prefs-nav button[aria-label="供应商"]').click()
    const providersPage = page.locator('.cat-page[data-page="providers"]')
    await providersPage.waitFor({ state: 'visible' })

    await providersPage.getByRole('button', { name: /添加供应商/ }).first().click()
    const form = page.locator('form.pp-editor')
    await form.waitFor({ state: 'visible' })

    const nameInput = form.locator('label.cat-field').filter({ hasText: '名称' }).locator('input')
    const protocolSelect = form.locator('label.cat-field').filter({ hasText: '协议' }).locator('select')
    const endpointInput = form
      .locator('label.cat-field')
      .filter({ hasText: '服务地址' })
      .locator('input')
    const credentialInput = form
      .locator('label.cat-field')
      .filter({ hasText: '凭据引用' })
      .locator('input')

    assert.equal(await protocolSelect.inputValue(), 'openai-compatible')
    const protocolOptions = await protocolSelect.locator('option').evaluateAll((options) =>
      options.map((option) => ({
        value: option.value,
        label: (option.textContent ?? '').trim(),
      })),
    )
    const responsesOption = protocolOptions.find((option) => option.value === 'openai-responses')
    assert.ok(
      responsesOption,
      `protocol select must include openai-responses: ${JSON.stringify(protocolOptions)}`,
    )
    assert.ok(
      responsesOption.label.includes('OpenAI Responses'),
      `openai-responses option label should include OpenAI Responses, got: ${responsesOption.label}`,
    )
    await protocolSelect.selectOption('openai-responses')
    assert.equal(await protocolSelect.inputValue(), 'openai-responses')

    await nameInput.fill(PROVIDER_NAME)
    await endpointInput.fill(upstream.endpoint)
    assert.equal(await credentialInput.inputValue(), '', 'loopback keyless provider leaves credentialRef empty')
    await form.getByRole('button', { name: '添加供应商' }).click()

    const profile = page.locator('.pp-profile').filter({ hasText: PROVIDER_NAME })
    await profile.waitFor({ state: 'visible' })
    const providerData = await waitFor(
      async () => {
        const reply = await api('GET', '/studio/providers')
        if (!reply.ok) return null
        const item = reply.data?.items?.find((entry) => entry.name === PROVIDER_NAME)
        return item ? { reply, item } : null
      },
      'provider persisted in real backend',
      10_000,
    )
    const provider = providerData.item
    assert.match(provider.id, /^PV-/, 'provider id should come from the real backend')
    assert.equal(provider.protocol, 'openai-responses')
    assert.equal(provider.enabled, true)
    assert.equal(provider.endpoint, upstream.endpoint)
    assert.equal(provider.credentialState, 'unneeded', 'loopback provider is keyless/unneeded')
    assert.equal(provider.credentialRef ?? null, null, 'keyless provider must not store a credentialRef')
    const profileText = await profile.innerText()
    assert.ok(profileText.includes('OpenAI Responses'), 'provider detail should display OpenAI Responses')
    assert.ok(
      profileText.includes(upstream.endpoint),
      'provider detail should display the loopback endpoint',
    )

    // 3. Test connection -> real upstream GET /v1/models must be called.
    const modelsBeforeTest = upstream.state.modelRequests.length
    await profile.getByRole('button', { name: '测试连接' }).click()
    await waitFor(
      () => upstream.state.modelRequests.length > modelsBeforeTest,
      'upstream GET /v1/models during test connection',
      10_000,
    )
    await page.waitForFunction(() => {
      const profileNode = document.querySelector('.pp-profile')
      if (!profileNode) return false
      const line = Array.from(profileNode.querySelectorAll('.pp-line')).find((node) =>
        node.textContent?.includes('连接测试'),
      )
      const text = line?.textContent ?? ''
      return text.includes('通过') && !text.includes('未通过') && !text.includes('失败')
    })
    const testModelsRequest = upstream.state.modelRequests.at(-1)
    assert.equal(testModelsRequest.path, '/v1/models')
    assert.equal(testModelsRequest.method, 'GET')
    assert.equal(
      testModelsRequest.headers.authorization,
      undefined,
      'keyless loopback must not send Authorization',
    )

    // 4. Probe -> real upstream model list, never fixture probe items.
    const modelsBeforeProbe = upstream.state.modelRequests.length
    await profile.getByRole('button', { name: '探测模型' }).click()
    const probePanel = page.locator('.page-probe')
    await probePanel.waitFor({ state: 'visible' })
    await page.waitForFunction(
      (code) => document.querySelector('.page-probe')?.textContent?.includes(code),
      REMOTE_MODEL_ID,
    )
    await waitFor(
      () => upstream.state.modelRequests.length > modelsBeforeProbe,
      'upstream GET /v1/models during probe',
      10_000,
    )
    const probeText = await probePanel.innerText()
    assert.ok(probeText.includes(REMOTE_MODEL_ID), 'probe must show the upstream model code')
    assert.ok(probeText.includes(REMOTE_MODEL_NAME), 'probe must show the upstream model name')
    assert.ok(probeText.includes('32,768'), 'probe should carry upstream context_window capability')
    assert.ok(!probeText.includes('chat-vision'), 'probe must not return fixture model chat-vision')
    assert.ok(!probeText.includes('Chat Vision'), 'probe must not return fixture display names')
    assert.ok(!probeText.includes('演示数据'), 'real probe must not be marked as demo data')
    const probeCheckbox = probePanel
      .locator('.page-probe-item')
      .filter({ hasText: REMOTE_MODEL_ID })
      .locator('input[type="checkbox"]')
    assert.equal(await probeCheckbox.count(), 1)
    assert.equal(await probeCheckbox.isChecked(), true, 'upstream model should be selected for import')

    // 5. Import through UI -> model/target available in the real catalog.
    await probePanel.getByRole('button', { name: /导入所选/ }).click()
    await probePanel.waitFor({ state: 'hidden' })
    await profile.locator('code').filter({ hasText: REMOTE_MODEL_ID }).first().waitFor({ state: 'visible' })
    const imported = await waitFor(
      async () => {
        const modelsReply = await api('GET', '/studio/models')
        const targetsReply = await api('GET', '/studio/targets?kind=model&limit=100')
        if (!modelsReply.ok || !targetsReply.ok) return null
        const model = modelsReply.data?.items?.find((entry) => entry.code === REMOTE_MODEL_ID)
        if (!model) return null
        const target = targetsReply.data?.items?.find(
          (entry) => entry.kind === 'model' && entry.id === model.id,
        )
        if (!target) return null
        return { model, target, modelsReply, targetsReply }
      },
      'imported model and target in real catalog',
      15_000,
    )
    assert.equal(imported.model.providerId, provider.id)
    assert.equal(imported.model.provider, PROVIDER_NAME)
    assert.equal(imported.model.name, REMOTE_MODEL_NAME)
    assert.notEqual(imported.model.demo, true, 'imported real model must not be marked demo')
    assert.ok(imported.model.probe?.state === 'ok', 'imported model should be probed ok')
    assert.equal(imported.target.kind, 'model')
    assert.equal(imported.target.name, REMOTE_MODEL_NAME)
    assert.ok(
      imported.target.models?.some(
        (model) => model.id === imported.model.id && model.name === REMOTE_MODEL_NAME,
      ),
      'target must expose the imported real model',
    )
    assert.ok(
      !imported.modelsReply.data.items.some(
        (model) => model.providerId === provider.id && model.code === 'chat-vision',
      ),
      'fixture probe models must never be imported for the real provider',
    )

    // 6. Leave settings, open a fresh Studio session and explicitly pick the imported model.
    await page.keyboard.press('Escape')
    await settings.waitFor({ state: 'hidden' })
    const fresh = page.locator('.new-thread')
    if (!(await fresh.isVisible().catch(() => false))) {
      await page
        .locator('#bar [data-action="new-tab"], #bar button[aria-label="新建会话标签"]')
        .first()
        .click()
    }
    await fresh.waitFor({ state: 'visible' })
    await fresh.getByRole('heading', { level: 1, name: '从哪里开始？' }).waitFor({ state: 'visible' })
    const recipient = fresh.locator('.recipient').first()
    if (!(await recipient.getAttribute('aria-label'))?.includes(REMOTE_MODEL_NAME)) {
      await recipient.click()
      const picker = page.locator('.conv-pop--recipient')
      await picker.waitFor({ state: 'visible' })
      await picker.locator('input[type="search"]').fill(REMOTE_MODEL_NAME)
      const option = picker
        .locator('.conv-recipient-row')
        .filter({ hasText: REMOTE_MODEL_NAME })
        .first()
      await option.waitFor({ state: 'visible' })
      await option.click()
      await picker.waitFor({ state: 'hidden' })
    }
    await page.waitForFunction(
      (name) =>
        Boolean(
          document.querySelector('.new-thread .recipient')?.getAttribute('aria-label')?.includes(name),
        ),
      REMOTE_MODEL_NAME,
    )

    // 7. First turn: gated Responses SSE proves incremental delta rendering before completion.
    upstream.queueMode('gated')
    const q1 = 'STUDIO_RESPONSES_Q1 请通过真实 Responses 上游流式回答'
    await sendMessage(page, q1)
    await page.waitForURL(/#\/conversations\/CNV-/, { timeout: 20_000 })
    const conversationId = new URL(page.url()).hash.split('?')[0].split('/').pop()
    assert.ok(conversationId?.startsWith('CNV-'), `unexpected conversation id: ${conversationId}`)
    await page.locator('.conv-user').filter({ hasText: q1 }).waitFor({ state: 'visible' })
    await waitFor(
      () => upstream.state.responsesRequests.length === 1,
      'first upstream Responses request',
      10_000,
    )
    const req1 = upstream.state.responsesRequests[0]
    assert.equal(req1.path, '/v1/responses')
    assert.equal(req1.method, 'POST')
    assert.equal(
      req1.headers.authorization,
      undefined,
      'keyless loopback must not send Authorization to /v1/responses',
    )
    assert.equal(req1.model, REMOTE_MODEL_ID, 'upstream must receive the imported real model code')
    assert.equal(req1.stream, true, 'upstream must be asked for SSE streaming')
    assert.equal(req1.toolChoice, 'auto', 'real model tool mode must advertise automatic tool choice')
    assert.ok(
      typeof req1.instructions === 'string' && req1.instructions.includes('studio_*'),
      'Responses instructions must describe the studio_* tool boundary',
    )
    const userItem = [...req1.input].reverse().find((entry) => entry.role === 'user')
    assert.ok(userItem, `Responses input must carry the real user message: ${JSON.stringify(req1.input)}`)
    assert.ok(
      userItem.partTypes.includes('input_text'),
      `Responses user input must use a typed input_text part: ${JSON.stringify(userItem)}`,
    )
    assert.equal(userItem.text, q1, 'Responses input must carry the real user content')
    assert.equal(req1.tools.length, 62, 'real model tool mode must expose the 62 flat studio_* tools')
    assert.ok(
      req1.tools.every(
        (tool) => tool.type === 'function' && typeof tool.name === 'string' && tool.hasFunctionField === false,
      ),
      `Responses tools must be flat {type:'function', name} entries (no nested function): ${JSON.stringify(req1.tools.slice(0, 3))}`,
    )
    assert.ok(
      req1.toolNames.includes('studio_create_space'),
      'real model tool mode must expose studio_* tools from the session gateway',
    )

    await waitFor(
      () => upstream.state.currentGate?.sent === true,
      'gated upstream first Responses delta',
      10_000,
    )
    const expected1 = req1.reply
    assert.ok(
      expected1 && expected1.includes(req1.partial) && expected1.includes(req1.completionMarker),
    )
    assert.ok(expected1.includes(q1), 'upstream reply should incorporate the user input')
    await page.locator('.conv-answer-body').filter({ hasText: req1.partial }).waitFor({ state: 'visible' })
    await page.locator('.conv-reply[aria-busy="true"]').first().waitFor({ state: 'visible' })
    const beforeReleaseText = await page.locator('#thread').innerText()
    assert.ok(
      beforeReleaseText.includes(req1.partial),
      'partial Responses delta must appear while generation is active',
    )
    assert.ok(
      !beforeReleaseText.includes(expected1),
      'full reply must not appear before the upstream gate releases the remaining deltas',
    )
    assert.ok(
      !beforeReleaseText.includes(req1.completionMarker),
      'completion marker must not appear before the upstream sends it',
    )
    const genBarBefore = await page.locator('.conv-genbar').innerText()
    assert.ok(!genBarBefore.includes('已完成'), 'generation must still be active before completion')
    const streamingProjection = await waitFor(
      async () => {
        const projection = await readProjection(api, conversationId)
        if (projection.studio.activeGeneration?.state !== 'streaming') return null
        const item = replyItemFor(projection, projection.studio.activeGeneration)
        return item?.body?.includes(req1.partial) ? projection : null
      },
      'streaming projection with partial Responses delta',
      10_000,
    )
    const streamingItem = replyItemFor(streamingProjection, streamingProjection.studio.activeGeneration)
    assert.ok(
      streamingItem?.body?.includes(req1.partial),
      'persisted streaming item should contain the partial Responses delta',
    )
    assert.ok(
      !streamingItem?.body?.includes(req1.completionMarker),
      'persisted streaming item must not contain unreleased deltas',
    )

    upstream.releaseGate()
    await page.locator('.conv-answer-body').filter({ hasText: req1.completionMarker }).waitFor({ state: 'visible' })
    await page.waitForFunction(
      (full) => Boolean(document.querySelector('.conv-answer-body')?.textContent?.includes(full)),
      expected1,
    )
    const firstCompleted = await waitFor(
      async () => {
        const projection = await readProjection(api, conversationId)
        return projection.studio.latestGeneration?.state === 'completed' ? projection : null
      },
      'Responses generation completed',
      15_000,
    )
    const firstGeneration = firstCompleted.studio.latestGeneration
    const firstItem = replyItemFor(firstCompleted, firstGeneration)
    assert.equal(firstItem?.body, expected1, 'completed answer must be the real upstream text')
    assert.ok(firstItem?.body?.includes(req1.completionMarker), 'reply must contain the upstream completion marker')
    assert.ok(
      !FIXTURE_TEMPLATES.some((template) => firstItem?.body?.includes(template)),
      'reply must not be a fixture template',
    )
    assert.ok(
      !String(firstItem?.body).includes(`${REMOTE_MODEL_NAME} 的回复：`),
      'reply must not echo the fixture template',
    )
    assert.equal(firstGeneration.usage?.inputTokens, 29, 'usage input tokens must come from response.completed')
    assert.equal(firstGeneration.usage?.outputTokens, 7, 'usage output tokens must come from response.completed')
    assert.equal(
      firstGeneration.usage?.cachedInputTokens,
      3,
      'cached input tokens must come from input_tokens_details.cached_tokens',
    )
    assert.equal(firstGeneration.usage?.source, 'provider', 'usage source must be provider')
    assert.equal(firstGeneration.usage?.contextWindow, 32768, 'usage context window should come from the model')
    await page.waitForFunction(() => document.querySelector('.conv-genbar')?.textContent?.includes('已完成'))
    assert.equal(upstream.state.responsesRequests[0].path, '/v1/responses')
    assert.equal(upstream.state.responsesRequests[0].completed, true)
    assert.equal(upstream.state.responsesRequests[0].aborted, false)

    // 8. Upstream request log summary and final browser hygiene assertions.
    assert.ok(
      upstream.state.modelRequests.length >= 2,
      'test connection and probe should each call GET /v1/models',
    )
    for (const record of upstream.state.modelRequests) {
      assert.equal(record.method, 'GET')
      assert.equal(record.path, '/v1/models')
      assert.equal(record.headers.authorization, undefined, 'keyless loopback must not send Authorization')
    }
    assert.equal(upstream.state.responsesRequests.length, 1)
    assert.deepEqual(pageErrors, [], `page errors: ${pageErrors.join('\n')}`)
    assert.deepEqual(consoleErrors, [], `console errors: ${consoleErrors.join('\n')}`)
    assert.deepEqual(httpErrors, [], `unexpected HTTP errors: ${httpErrors.join('\n')}`)

    console.log(
      'STUDIO RESPONSES PROVIDER E2E PASS',
      JSON.stringify({
        providerId: provider.id,
        modelId: imported.model.id,
        conversationId,
        endpoint: upstream.endpoint,
        modelsRequests: upstream.state.modelRequests.length,
        responsesRequests: upstream.state.responsesRequests.map((entry) => ({
          mode: entry.mode,
          model: entry.model,
          stream: entry.stream,
          toolChoice: entry.toolChoice,
          toolCount: entry.toolNames.length,
          completed: entry.completed,
          aborted: entry.aborted,
        })),
        usage: firstGeneration.usage,
        root,
      }),
    )
  } catch (error) {
    console.error('[studio-responses-e2e] failure:', error)
    if (page) {
      try {
        const screenshotDir = process.env.RELAY_TEST_ROOT || tmpdir()
        mkdirSync(screenshotDir, { recursive: true })
        const screenshotPath = join(screenshotDir, 'studio-provider-responses-failure.png')
        await page.screenshot({ path: screenshotPath, fullPage: true })
        console.error(`[studio-responses-e2e] failure screenshot: ${screenshotPath}`)
        console.error(`[studio-responses-e2e] page url: ${page.url()}`)
        const threadText = await page.locator('#thread').innerText().catch(() => '')
        if (threadText) {
          console.error(`[studio-responses-e2e] timeline text (tail):\n${threadText.slice(-1_500)}`)
        }
      } catch {
        // ignore diagnostics failure
      }
    }
    if (upstream) {
      try {
        console.error(
          `[studio-responses-e2e] upstream summary: ${JSON.stringify({
            modelRequests: upstream.state.modelRequests.map((record) => ({
              method: record.method,
              path: record.path,
            })),
            responsesRequests: upstream.state.responsesRequests.map((record) => ({
              method: record.method,
              path: record.path,
              model: record.model,
              stream: record.stream,
              toolChoice: record.toolChoice,
              toolCount: record.toolNames.length,
              instructionsHasStudio: Boolean(record.instructions?.includes('studio_*')),
              input: record.input,
              mode: record.mode,
              chunks: record.chunks,
              completed: record.completed,
              aborted: record.aborted,
            })),
          }).slice(0, 4_000)}`,
        )
      } catch {
        // ignore diagnostics failure
      }
    }
    if (server?.logs) {
      try {
        const logText = readFileSync(server.logs, 'utf8')
        console.error(
          `[studio-responses-e2e] backend log tail (${server.logs}):\n${logText.slice(-4_000)}`,
        )
      } catch {
        // ignore diagnostics failure
      }
    }
    if (pageErrors.length || consoleErrors.length || httpErrors.length) {
      console.error(
        `[studio-responses-e2e] pageErrors=${JSON.stringify(pageErrors)} consoleErrors=${JSON.stringify(
          consoleErrors,
        )} httpErrors=${JSON.stringify(httpErrors)}`,
      )
    }
    throw error
  } finally {
    await context?.close().catch(() => {})
    await browser?.close().catch(() => {})
    await upstream?.close().catch(() => {})
    if (server?.child) await stopRelay(server.child).catch(() => {})
    if (root) {
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 })
      } catch {
        // keep scratch files if Windows still holds a handle
      }
    }
  }
}

await main()
