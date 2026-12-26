// Deterministic browser E2E for custom per-model reasoning effort options.
// Creates a model in Settings, selects an xhigh effort in the composer, sends
// one reply to a local mock OpenAI-compatible server, and verifies the exact
// token reaches the provider request.
//
// Run after `npm run build`:
//   node tests/e2e/studio-custom-reasoning.mjs
import assert from 'node:assert/strict'
import http from 'node:http'
import { launchBrowser, makeRoot, startRelay, stopRelay } from '../ui/lib/harness.mjs'

const root = makeRoot('relay-custom-reasoning-')
let relay = null
let browser = null
let mock = null
const requests = []
const errors = []

async function writeApi(server, method, path, body) {
  const response = await fetch(`${server.apiUrl}${path}`, {
    method,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      'idempotency-key': `custom-reasoning-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    },
    body: JSON.stringify(body),
  })
  const payload = await response.json()
  assert.ok(response.ok && payload.ok, JSON.stringify(payload))
  return payload.data
}

function startMockProvider() {
  return new Promise((resolve, reject) => {
    const server = http.createServer((request, response) => {
      if (request.method === 'GET' && request.url === '/v1/models') {
        response.writeHead(200, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({ object: 'list', data: [{ id: 'custom-reasoner-model' }] }))
        return
      }
      if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
        response.writeHead(404, { 'Content-Type': 'application/json' })
        response.end('{"error":"not found"}')
        return
      }
      const chunks = []
      request.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
      request.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
        requests.push(body)
        const answer = `${body.model}:${body.reasoning_effort ?? 'none'}`
        response.writeHead(200, { 'Content-Type': 'text/event-stream' })
        response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: answer } }] })}\n\n`)
        response.write(
          `data: ${JSON.stringify({
            choices: [{ delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 20, completion_tokens: 4 },
          })}\n\n`,
        )
        response.write('data: [DONE]\n\n')
        response.end()
      })
    })
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      assert.ok(address && typeof address === 'object')
      resolve({ server, endpoint: `http://127.0.0.1:${address.port}/v1` })
    })
  })
}

try {
  mock = await startMockProvider()
  relay = await startRelay({ root, demoCatalog: false })
  const { item: provider } = await writeApi(relay, 'POST', '/studio/providers', {
    name: 'Custom Reasoning Mock',
    protocol: 'openai-compatible',
    endpoint: mock.endpoint,
  })

  browser = await launchBrowser(false)
  const context = await browser.newContext({
    baseURL: relay.baseUrl,
    viewport: { width: 1280, height: 860 },
    colorScheme: 'dark',
  })
  const page = await context.newPage()
  page.setDefaultTimeout(30_000)
  page.on('pageerror', (error) => errors.push(`pageerror: ${error}`))
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(`console: ${message.text()}`)
  })

  // 1. Create a reasoning model with custom options through the Settings UI.
  await page.goto('/#/settings?section=models', { waitUntil: 'domcontentloaded' })
  await page.locator('.pp-page[data-page="models"]').waitFor()
  await page.locator('.pp-tools .between > button.btn').click()
  const form = page.locator('form.pp-editor')
  await form.waitFor()
  await form.locator('select').first().selectOption(provider.id)
  const inputs = form.locator('input:not([type="checkbox"])')
  await inputs.nth(0).fill('custom-reasoner-model')
  await inputs.nth(1).fill('Custom Reasoner')
  await inputs.nth(2).fill('32768')
  const optionsInput = page.locator('[data-testid="studio-model-reasoning-options"]')
  await optionsInput.fill('low, medium, high, xhigh, max')
  await page.locator('[data-testid="studio-model-reasoning-effort"]').selectOption('xhigh')
  await form.locator('.cat-footer button[type="submit"]').click()
  await form.waitFor({ state: 'hidden' })
  await page.waitForTimeout(300)

  const models = await writeApi(relay, 'GET', '/studio/models')
  const custom = models.items.find((item) => item.code === 'custom-reasoner-model')
  assert.ok(custom, 'custom model was created')
  assert.deepEqual(custom.reasoningOptions, ['low', 'medium', 'high', 'xhigh', 'max'])
  assert.equal(custom.reasoningEffort, 'xhigh')

  // 2. Fresh draft: pick the custom target and the xhigh option in the composer.
  await page.goto('/#/', { waitUntil: 'domcontentloaded' })
  await page.locator('.new-thread').waitFor({ state: 'visible' })
  await page.locator('.new-thread .recipient').first().click()
  const picker = page.locator('.conv-pop--recipient')
  await picker.waitFor()
  await picker.locator('input[type="search"]').fill('Custom Reasoner')
  const row = picker.locator('.conv-recipient-row').filter({ hasText: 'Custom Reasoner' }).first()
  await row.waitFor()
  await row.click()
  await picker.waitFor({ state: 'hidden' })

  // Reasoning effort lives inside the model picker footer and keeps it open.
  await page.locator('.new-thread .recipient').first().click()
  await picker.waitFor()
  const effort = picker.locator('.conv-picker-effort')
  await effort.waitFor()
  const options = effort.locator('.conv-picker-effort-option')
  assert.equal(await options.count(), 6, 'auto + five configured levels are offered')
  assert.equal(await options.first().getAttribute('data-effort'), 'auto')
  assert.equal(await options.first().getAttribute('aria-checked'), 'true')
  assert.equal(await options.nth(4).getAttribute('data-effort'), 'xhigh')
  assert.match(await effort.innerText(), /极高/)
  assert.match(await effort.innerText(), /最大/)
  await options.nth(4).click()
  await page.waitForFunction(
    () =>
      document
        .querySelector('.conv-picker-effort-option[data-effort="xhigh"]')
        ?.getAttribute('aria-checked') === 'true',
  )
  await picker.waitFor({ state: 'visible' })
  await page.keyboard.press('Escape')
  await picker.waitFor({ state: 'hidden' })

  // Reopening the picker shows the persisted effort selection.
  await page.locator('.new-thread .recipient').first().click()
  await picker.waitFor()
  assert.equal(
    await picker
      .locator('.conv-picker-effort-option[data-effort="xhigh"]')
      .getAttribute('aria-checked'),
    'true',
  )
  await page.keyboard.press('Escape')
  await picker.waitFor({ state: 'hidden' })

  // 3. Send: the provider receives the exact custom token verbatim.
  await page.locator('#message').fill('hello custom reasoning')
  await page.locator('#message').press('Enter')
  await page.waitForURL(/#\/conversations\/CNV-/)
  await page.locator('.conv-reply .conv-answer-body').first().waitFor({ timeout: 30_000 })
  const replyText = await page.locator('.conv-reply .conv-answer-body').first().innerText()
  assert.match(replyText, /custom-reasoner-model:xhigh/)
  const replyAuthor = page.locator('.conv-reply .conv-author-name').first()
  await replyAuthor.waitFor({ state: 'visible' })
  assert.equal(
    await replyAuthor.innerText(),
    'Custom Reasoning Mock',
    'model replies use the current engine/provider name instead of the raw model name',
  )
  assert.equal(requests.length, 1)
  assert.equal(requests[0].reasoning_effort, 'xhigh')

  assert.deepEqual(errors, [], `page errors: ${errors.join(' | ')}`)
  console.log(
    'STUDIO_CUSTOM_REASONING_PASS',
    JSON.stringify({ modelId: custom.id, options: custom.reasoningOptions, providerEffort: requests[0].reasoning_effort }),
  )
} finally {
  await browser?.close().catch(() => undefined)
  if (mock) await new Promise((resolve) => mock.server.close(resolve))
  if (relay) await stopRelay(relay.child)
}
