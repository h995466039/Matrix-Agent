import test from 'node:test'
import assert from 'node:assert/strict'
import { findJargon, plainMessage, plainTopic, stripMachineOutput } from '../src/collaboration/plain-language.js'
import { createTempGitRepo, createTestApp, makeTempDir, waitForRunState } from './helper.js'

function outboxPrompt(json: unknown): string {
  return `Implement the requested change.\nRELAY_OUTBOX_JSON: ${Buffer.from(JSON.stringify(json), 'utf8').toString('base64')}`
}

test('machine output is removed while the sentence a teammate wrote survives', () => {
  const raw = [
    '扣款失败时购物车会保留，用户可以手动重试。',
    '```ts',
    'const retry = () => window.location.reload()',
    '```',
    '    at Checkout.submit (/app/src/checkout.ts:42:11)',
    '    at process.processTicksAndRejections (node:internal/process/task_queues:95:5)',
    '2026-12-13T10:11:12.334Z INFO retry scheduled',
    'Traceback (most recent call last):',
    '{"a":"' + 'x'.repeat(500) + '"}',
  ].join('\n')
  const result = stripMachineOutput(raw)
  assert.equal(result.removed, true)
  assert.equal(result.text, '扣款失败时购物车会保留，用户可以手动重试。')
})

test('technical wording is reported, never silently rewritten', () => {
  const plain = plainMessage('The worktree diff is in the DAG payload; runId is in the artifact checksum.')
  assert.deepEqual(plain.jargon.sort(), ['artifact', 'checksum', 'dag', 'payload', 'runid', 'worktree'])
  assert.equal(plain.text.includes('worktree'), true, 'meaning must not be rewritten')
  assert.deepEqual(plainMessage('订单已创建，支付链接已发出。').jargon, [])
  assert.deepEqual(plainMessage('Handoff ready').jargon, ['handoff'])
})

test('a jargon or oversized headline is rebuilt from the plain sentence', () => {
  assert.equal(plainTopic('checkout-api schema', '接口已按新字段调整，前端不用改。'), '接口已按新字段调整，前端不用改')
  assert.equal(plainTopic('Order state', '不会。扣款成功后才会创建订单。'), 'Order state')
  const long = '这是一个非常非常长的标题'.repeat(6)
  const topic = plainTopic(long, long)
  assert.ok(topic && topic.length <= 40, String(topic))
  assert.ok(topic!.endsWith('…'))
})

test('outbox messages lose code, keep meaning and record why they were flagged', async () => {
  const root = makeTempDir('relay-plain-')
  const instance = await createTestApp(root)
  const { app, services } = instance
  try {
    const project = await app.inject({
      method: 'POST', url: '/api/v1/projects',
      payload: { code: 'PLAIN', name: 'Plain', path: createTempGitRepo(root, 'plain'), allowedHarnesses: ['PI'] },
    })
    const mission = (await app.inject({
      method: 'POST', url: '/api/v1/missions',
      payload: { name: 'Plain speech', owner: 'Ada', projectIds: [project.json().data.project.id], brief: 'Talk plainly.' },
    })).json().data.mission
    const thread = mission.threads[0]
    const body = [
      '订单确认后才会扣款。',
      '```json',
      '{"orderId":"x"}',
      '```',
      'The worktree artifact is in the handoff.',
    ].join('\n')
    const turn = await app.inject({
      method: 'POST', url: `/api/v1/missions/${mission.id}/threads/${thread.id}/turns`,
      payload: {
        kind: 'work', task: 'Explain checkout', prompt: outboxPrompt({
          schemaVersion: 1, status: 'completed', summary: 'Explained',
          messages: [
            { to: '*', type: 'note', topic: 'checkout schema', body },
            { to: '*', type: 'note', topic: '干净的消息', body: '金额单位是元，前端不用改。' },
          ],
        }),
      },
    })
    assert.equal(turn.statusCode, 201, turn.body)
    const runId = turn.json().data.run.id
    await waitForRunState(app, runId, ['waiting', 'failed'], 20_000)
    const snapshot = (await app.inject({ method: 'GET', url: `/api/v1/missions/${mission.id}/collaboration` })).json().data
    const messages = snapshot.messages.filter((item: { type: string }) => item.type === 'note')
    const dirty = messages.find((item: { body: string }) => item.body.includes('订单确认后'))
    const clean = messages.find((item: { body: string }) => item.body.includes('金额单位'))
    assert.ok(dirty && clean)
    assert.equal(dirty.body.includes('```'), false, 'code fence must not reach the conversation')
    assert.equal(dirty.body.includes('{"orderId"'), false)
    assert.match(dirty.body, /订单确认后才会扣款。/)
    assert.deepEqual(dirty.context.style, { removedCode: true, jargon: ['handoff', 'worktree', 'artifact'] })
    assert.equal(dirty.topic, '订单确认后才会扣款', 'a jargon headline is replaced by the plain first sentence')
    assert.equal(clean.context.style, undefined, 'a clean message carries no warning')
    assert.equal(clean.topic, '干净的消息')
    const warnings = services.events.replay(0, { missionId: mission.id, runId })
      .filter((event) => event.type === 'run.event.appended')
      .flatMap((event) => (event.payload as { event?: { text?: string } }).event?.text ?? [])
    assert.ok(warnings.some(text => text.includes('code or machine output')), warnings.join('\n'))
    assert.ok(warnings.some(text => text.includes('technical wording')), warnings.join('\n'))
    assert.equal(findJargon(clean.body).length, 0)

    // The next turn for the same repository must carry the gate's verdict, so
    // the agent can rewrite its own sentence instead of the platform guessing.
    const accepted = await app.inject({
      method: 'POST', url: `/api/v1/runs/${runId}/accept-evidence`, payload: { note: 'accepted' },
    })
    assert.equal(accepted.statusCode, 200, accepted.body)
    const next = await app.inject({
      method: 'POST', url: `/api/v1/missions/${mission.id}/threads/${thread.id}/turns`,
      payload: {
        kind: 'work', task: 'Restate plainly',
        prompt: outboxPrompt({
          schemaVersion: 1, status: 'completed', summary: 'Restated',
          messages: [{ to: '*', type: 'note', body: '支付失败时购物车保留。' }],
        }),
      },
    })
    assert.equal(next.statusCode, 201, next.body)
    const nextRun = await waitForRunState(app, next.json().data.run.id, ['waiting', 'failed'], 20_000)
    const detail = (await app.inject({ method: 'GET', url: `/api/v1/runs/${nextRun.id}` })).json().data.run
    assert.match(detail.prompt, /Style feedback from your last turns/)
    assert.match(detail.prompt, /technical wording/)
  } finally {
    await instance.close()
  }
})
