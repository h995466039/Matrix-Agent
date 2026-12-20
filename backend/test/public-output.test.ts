import assert from 'node:assert/strict'
import test from 'node:test'
import { AdapterRegistry } from '../src/adapters.js'
import { createDefaultConfig } from '../src/config-service.js'
import { PublicOutputCapture } from '../src/conversation/public-output.js'
import { redactPublicText } from '../src/conversation/public-text.js'
import { loadEnvironment } from '../src/env.js'
import type { Harness } from '../src/types.js'
import { fixtureCommand, makeTempDir } from './helper.js'

function recorder(harness: Harness) {
  const saved: Array<{ part: number; body: string; state: string; group: number }> = []
  const capture = new PublicOutputCapture(
    harness,
    (part, body, state, group) => saved.push({ part, body, state, group }),
    'relay-test-credential',
    error => assert.fail(String(error)),
  )
  return { capture, saved }
}

const delta = (text: string, contentIndex = 0) => ({
  type: 'message_update',
  assistantMessageEvent: { type: 'text_delta', contentIndex, delta: text },
})

test('public text masks common credential forms, hidden model markup and terminal escapes', () => {
  const content = [
    '\u001b[31mresult\u001b[0m',
    'Authorization: Bearer example_secret',
    'RELAY_AUTH_TOKEN=example_secret',
    'https://user:example_secret@example.com/doc?token=example_secret&path=public',
    JSON.stringify({ apiKey: 'example_secret', password: 'quoted example_secret' }),
    'Cookie: id=example_secret; other=example_secret',
    '口令：example_secret',
    'Private: -----BEGIN OPENSSH PRIVATE KEY-----\nexample_secret\n-----END OPENSSH PRIVATE KEY-----',
    '<think>example_secret</think>Done',
    '<reasoning>example_secret',
  ].join('\n')
  const output = redactPublicText(content)
  assert.doesNotMatch(output, /example_secret|\u001b/)
  assert.match(output, /result/)
  assert.match(output, /path=public/)
  assert.match(output, /Done/)
  assert.equal(redactPublicText(output), output)
})

test('public capture ignores debug, tool, prompt, private reasoning and malformed packets', () => {
  for (const harness of ['PI', 'DSH', 'OPENCODE'] as const) {
    const { capture, saved } = recorder(harness)
    for (const event of [
      { type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'hidden' } },
      { type: 'message_end', message: { role: 'toolResult', content: [{ type: 'text', text: 'tool result' }] } },
      { type: 'message_end', message: { role: 'user', content: 'prompt' } },
      { type: 'message_end', message: { role: 'assistant', stopReason: 'error', content: 'engine details' } },
      { type: 'message_end', message: { role: 'assistant', content: [{ type: 'thinking', text: 'internal' }] } },
      { type: 'thinking', text: 'private' },
      { type: 'tool_result', output: 'tool content' },
      { type: 'text', role: 'user', text: 'prompt' },
      { type: 'text', part: { type: 'reasoning', text: 'private' } },
      { type: 'final', reason: { kind: 'aborted' }, text: 'internal failure' },
      { type: 'done', part: { type: 'tool', text: 'private' } },
      { type: 'status', message: 'not an answer' },
      { type: 'unknown', text: 'private' },
    ]) capture.accept(event)
    capture.finish(false)
    assert.deepEqual(saved, [], harness)
  }
})

test('PI saves partial output before exit, then only the non-duplicated public suffix', context => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  const { capture, saved } = recorder('PI')
  capture.accept(delta('Front end: '))
  capture.accept(delta('ready'))
  context.mock.timers.tick(1000)
  assert.deepEqual(saved, [{ group: 1, part: 1, state: 'partial', body: 'Front end: ready' }])
  const more = '继续'.repeat(6100)
  capture.accept(delta(more, 1))
  const final = {
    type: 'message_end',
    message: {
      role: 'assistant',
      content: [
        { type: 'text', text: 'Front end: ready' },
        { type: 'thinking', text: 'private' },
        { type: 'text', text: more },
      ],
    },
  }
  capture.accept(final)
  capture.accept(final)
  capture.finish(true)
  context.mock.timers.tick(1000)
  assert.equal(saved.length, 2)
  assert.deepEqual(saved[1], { group: 1, part: 2, state: 'final', body: `\n${more}` })
})

test('already streamed replies close without repeating text; equal replies receive different groups', context => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  const { capture, saved } = recorder('PI')
  const final = { type: 'message_end', message: { role: 'assistant', content: 'Ready' } }
  capture.accept(delta('Ready'))
  context.mock.timers.tick(1000)
  capture.accept(final)
  capture.accept(final)
  capture.accept(delta('Ready'))
  capture.accept(structuredClone(final))
  capture.accept(structuredClone(final))
  capture.finish(true)
  assert.deepEqual(saved, [
    { group: 1, part: 1, state: 'partial', body: 'Ready' },
    { group: 1, part: 2, state: 'final', body: '' },
    { group: 2, part: 3, state: 'final', body: 'Ready' },
    { group: 3, part: 4, state: 'final', body: 'Ready' },
  ])
})

test('a replayed final packet with a known message ID is ignored across groups', () => {
  const { capture, saved } = recorder('PI')
  for (const id of ['first', 'second', 'first']) {
    capture.accept({ type: 'message_end', message: { id, role: 'assistant', content: 'Ready' } })
  }
  assert.deepEqual(saved.map(entry => entry.group), [1, 2])
})

test('OpenCode message identity separates adjacent replies regardless of their content', () => {
  const { capture, saved } = recorder('OPENCODE')
  for (const messageID of ['first', 'second']) {
    capture.accept({ type: 'text', part: { type: 'text', messageID, text: 'Ready' } })
  }
  capture.finish(true)
  assert.deepEqual(saved, [
    { group: 1, part: 1, state: 'final', body: 'Ready' },
    { group: 2, part: 2, state: 'final', body: 'Ready' },
  ])
})

test('interrupted capture persists the available text but never marks it final', () => {
  const { capture, saved } = recorder('PI')
  capture.accept(delta('waiting for '))
  capture.accept(delta('relay-test-credential'))
  capture.finish(false)
  assert.deepEqual(saved, [{ group: 1, part: 1, state: 'partial', body: 'waiting for [REDACTED]' }])
})

test('PI tool boundaries separate public status and reply without persisting the tool payload', () => {
  const { capture, saved } = recorder('PI')
  capture.accept(delta('Checking…'))
  capture.accept({
    type: 'message_end',
    message: { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', text: 'arguments' }] },
  })
  capture.accept({ type: 'tool_execution_end', result: 'tool result' })
  capture.accept(delta('Ready'))
  capture.accept({ type: 'message_end', message: { role: 'assistant', content: 'Ready' } })
  capture.finish(true)
  assert.deepEqual(saved, [
    { group: 1, part: 1, state: 'partial', body: 'Checking…' },
    { group: 2, part: 2, state: 'final', body: 'Ready' },
  ])
})

test('credential split across timer ticks is masked before persistence', context => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  const { capture, saved } = recorder('PI')
  capture.accept(delta('Response: relay-test-cre'))
  context.mock.timers.tick(1000)
  capture.accept(delta('dential\nDone'))
  capture.finish(true)
  assert.equal(saved.map(entry => entry.body).join(''), 'Response: [REDACTED]\nDone')
})

test('DSH and OpenCode keep explicit public text without duplicating the terminal snapshot', () => {
  for (const harness of ['DSH', 'OPENCODE'] as const) {
    const { capture, saved } = recorder(harness)
    const text = 'Ready. token=example_secret'
    capture.accept(harness === 'DSH' ? { type: 'text', text } : { type: 'text', part: { type: 'text', text } })
    capture.accept({ type: 'final', reason: { kind: 'completed' }, text })
    capture.finish(true)
    assert.deepEqual(saved, [{ group: 1, part: 1, state: 'final', body: 'Ready. token=[REDACTED]' }])
  }
})

test('all three fixture CLIs emit only their assistant replies into public capture', async () => {
  const env = loadEnvironment({
    env: {}, dataDir: makeTempDir('relay-public-output-'),
    commandOverrides: { PI: fixtureCommand('fake-pi'), DSH: fixtureCommand('fake-dsh'), OPENCODE: fixtureCommand('fake-opencode') },
  })
  const adapters = new AdapterRegistry(env)
  const expected = {
    PI: ['Completed fake PI run.'],
    DSH: ['Applied requested DSH edits.', 'Done.'],
    OPENCODE: ['OpenCode changes verified.'],
  }
  for (const config of createDefaultConfig(env).harnesses) {
    const { harness } = config
    const { capture, saved } = recorder(harness)
    const handle = await adapters.get(harness).startRun({
      runId: `run-${harness}`, attempt: 1, cwd: env.dataDir, tempDir: env.tempDir,
      command: config.endpoint, prompt: 'MODE:SUCCESS sample edits', config,
      provider: '', model: '', reasoningEffort: '', maxLineBytes: env.maxProtocolLineBytes,
      onProtocolRecord: event => capture.accept(event),
      onEvent() {}, onLog() {}, onSessionId() {}, onProcessSpawned() {},
    })
    const result = await handle.completion
    assert.equal(result.outcome, 'success', result.reason)
    capture.finish(true)
    assert.deepEqual(saved.map(entry => entry.body), expected[harness])
  }
})
