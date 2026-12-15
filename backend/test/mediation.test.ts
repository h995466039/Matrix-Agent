import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkMediation, preciseTokens, MessageMediator } from '../src/collaboration/mediation.js'
import fs from 'node:fs'
import { createTempGitRepo, createTestApp, makeTempDir, waitForRunState } from './helper.js'

const MEDIATOR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-mediator.mjs')

function outboxPrompt(json: unknown): string {
  return `Implement the requested change.\nRELAY_OUTBOX_JSON: ${Buffer.from(JSON.stringify(json), 'utf8').toString('base64')}`
}

test('a paraphrase is rejected when it drops a path, status code or constant', () => {
  const original = 'Call `POST /checkout`, then `POST /checkout` returns 422 with CART_EMPTY.'
  assert.deepEqual(preciseTokens(original).sort(), ['/checkout', '422', 'CART_EMPTY', 'POST /checkout'].sort())
  const good = checkMediation(original, {
    plain: '结算接口会先接收请求，然后在购物车为空时拒绝。',
    facts: ['POST /checkout', '/checkout', '422', 'CART_EMPTY'],
  })
  assert.equal(good.ok, true, good.errors.join('; '))
  const dropped = checkMediation(original, { plain: '结算接口会拒绝空购物车。', facts: [] })
  assert.equal(dropped.ok, false)
  assert.ok(dropped.errors.some(error => error.includes('CART_EMPTY')), dropped.errors.join('; '))
  const jargon = checkMediation(original, {
    plain: 'The worktree payload is in the handoff.',
    facts: ['POST /checkout', '/checkout', '422', 'CART_EMPTY'],
  })
  assert.equal(jargon.ok, false)
  assert.ok(jargon.errors.some(error => error.includes('plain text still uses')), jargon.errors.join('; '))
})

async function task(root: string, overrides: Record<string, unknown> = {}) {
  const instance = await createTestApp(root, overrides)
  const { app } = instance
  const ids: string[] = []
  for (const code of ['API', 'WEB']) {
    const project = await app.inject({
      method: 'POST', url: '/api/v1/projects',
      payload: { code, name: code, path: createTempGitRepo(root, code.toLowerCase()), allowedHarnesses: ['PI'] },
    })
    ids.push(project.json().data.project.id)
  }
  const mission = (await app.inject({
    method: 'POST', url: '/api/v1/missions',
    payload: { name: 'Mediated checkout', owner: 'Ada', projectIds: ids, brief: 'Confirm the checkout contract.' },
  })).json().data.mission
  const api = mission.threads.find((thread: { projectCode: string }) => thread.projectCode === 'API')
  const run = async (body: string) => {
    const response = await app.inject({
      method: 'POST', url: `/api/v1/missions/${mission.id}/threads/${api.id}/turns`,
      payload: {
        kind: 'work', task: 'Reply to WEB',
        prompt: outboxPrompt({
          schemaVersion: 1, status: 'completed', summary: 'Replied',
          messages: [{ to: 'WEB', type: 'answer', topic: 'checkout', body }],
        }),
      },
    })
    assert.equal(response.statusCode, 201, response.body)
    const settled = await waitForRunState(app, response.json().data.run.id, ['waiting', 'failed'], 20_000)
    const accepted = await app.inject({
      method: 'POST', url: `/api/v1/runs/${settled.id}/accept-evidence`, payload: { note: 'ok' },
    })
    assert.equal(accepted.statusCode, 200, accepted.body)
    const snapshot = async () => (await app.inject({
      method: 'GET', url: `/api/v1/missions/${mission.id}/collaboration`,
    })).json().data.messages.filter((item: { type: string }) => item.type === 'answer').at(-1)
    // The finalize hook keeps working after the run reaches `waiting`, so wait
    // for the delivered copy instead of sampling the moment the state changes.
    const deadline = Date.now() + 25_000
    while (Date.now() < deadline) {
      const message = await snapshot()
      if (message) return message
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    return undefined
  }
  return { instance, run, mission }
}

test('a validated paraphrase is delivered with facts and the original kept for audit', async (t) => {
  const root = makeTempDir('relay-mediate-ok-')
  const { instance, run } = await task(root, { mediatorCommand: MEDIATOR })
  t.after(() => instance.close())
  const message = await run('Call `POST /checkout`; it returns 422 CART_EMPTY when the cart is empty.')
  assert.equal(message.body, '已经确认过了，可以按下面的要点继续。')
  assert.deepEqual(message.context.mediation.facts.toSorted(), ['/checkout', '422', 'CART_EMPTY', 'POST /checkout'].toSorted())
  assert.match(message.context.mediation.original, /CART_EMPTY/)
  assert.equal(message.toProjectCode, 'WEB')
})

test('an unverifiable paraphrase falls back to the written message instead of losing precision', async (t) => {
  const root = makeTempDir('relay-mediate-drop-')
  const { instance, run } = await task(root, { mediatorCommand: MEDIATOR })
  t.after(() => instance.close())
  const message = await run('MEDIATOR_DROP Call `POST /checkout`; it returns 422 CART_EMPTY.')
  assert.match(message.body, /CART_EMPTY/, 'the original must survive')
  assert.equal(message.context.mediation, undefined)
})

test('a failed collaboration core never blocks the conversation', async (t) => {
  const root = makeTempDir('relay-mediate-crash-')
  const { instance, run } = await task(root, { mediatorCommand: MEDIATOR })
  t.after(() => instance.close())
  const message = await run('MEDIATOR_CRASH Call `POST /checkout`; it returns 422 CART_EMPTY.')
  assert.match(message.body, /CART_EMPTY/)
  assert.equal(message.context.mediation, undefined)
  const events = instance.services.events.replay(0, { missionId: message.missionId })
    .filter((event) => event.type === 'run.event.appended')
    .flatMap((event) => (event.payload as { event?: { text?: string } }).event?.text ?? [])
  assert.ok(events.some(text => text.includes('协作核心审核未完成')), events.join('\n'))
})

test('a large batch is split and every chunk is merged back by index', async () => {
  const root = makeTempDir('relay-mediate-batch-')
  const env = { tempDir: path.join(root, 'tmp') }
  fs.mkdirSync(env.tempDir, { recursive: true })
  const mediator = new MessageMediator(
    // Only the fields the mediator reads; it never touches the database.
    { tempDir: env.tempDir, mediatorCommand: MEDIATOR } as never,
    { warn: () => {} },
  )
  const messages = Array.from({ length: 10 }, (_, index) => ({
    index, from: 'API', to: 'WEB', type: 'note', topic: `topic-${index}`,
    body: `Item ${index} touches \`/api/v1/thing-${index}\` and returns 200 CODE_${index}.`,
  }))
  const outcome = await mediator.mediate({ language: 'zh', mission: { code: 'MSN-B', name: 'Batch' }, messages })
  assert.equal(outcome.error, undefined)
  assert.equal(outcome.results.size, 10, 'chunks must not drop or overwrite messages')
  for (const [index, value] of outcome.results) {
    assert.match(value.plain, /./)
    assert.ok(value.facts.some(fact => fact === `CODE_${index}`), `facts for ${index}: ${value.facts.join(',')}`)
  }
})
