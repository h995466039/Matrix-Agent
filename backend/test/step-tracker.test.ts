import test from 'node:test'
import assert from 'node:assert/strict'
import { StepTracker } from '../src/step-tracker.js'
import { parseTestSummary } from '../src/git.js'

test('PI events become tool and assistant steps with a final result', () => {
  const tracker = new StepTracker()
  assert.equal(tracker.apply('PI', { type: 'agent_start' }), true)
  assert.equal(
    tracker.apply('PI', {
      type: 'tool_execution_start',
      toolCallId: 'call-1',
      toolName: 'bash',
      args: { command: 'npm test' },
    }),
    true,
  )
  assert.equal(
    tracker.apply('PI', {
      type: 'tool_execution_end',
      toolCallId: 'call-1',
      toolName: 'bash',
      result: { content: [{ type: 'text', text: 'Tests 3 passed (3)' }] },
      isError: false,
    }),
    true,
  )
  assert.equal(
    tracker.apply('PI', {
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'PHASE 3 RESULT OK' }],
      },
    }),
    true,
  )
  tracker.finish('done')
  const steps = tracker.steps()
  assert.ok(steps.length >= 3)
  assert.equal(steps[1]?.label, '工具 · bash')
  assert.equal(steps[1]?.toolCalls, 1)
  assert.equal(steps[1]?.state, 'done')
  assert.equal(tracker.finalText(), 'PHASE 3 RESULT OK')
})

test('PI message_end stopReason=error fails the run step', () => {
  const tracker = new StepTracker()
  tracker.apply('PI', {
    type: 'message_end',
    message: {
      role: 'assistant',
      stopReason: 'error',
      errorMessage: 'provider quota exceeded',
    },
  })
  const steps = tracker.steps()
  assert.equal(steps.at(-1)?.state, 'failed')
  assert.equal(tracker.finalText(), 'provider quota exceeded')
})

test('DSH status/tool/final events are tracked', () => {
  const tracker = new StepTracker()
  tracker.apply('DSH', { type: 'status', phase: 'turn_start' })
  tracker.apply('DSH', {
    type: 'tool_call',
    tool: 'read',
    input: { path: 'src/app.ts' },
  })
  tracker.apply('DSH', { type: 'tool_result', output: 'file contents' })
  tracker.apply('DSH', { type: 'final', reason: { kind: 'completed' }, text: 'DSH DONE' })
  tracker.finish('done')
  const steps = tracker.steps()
  assert.equal(steps[0]?.label, '开始回合')
  assert.equal(steps[1]?.label, '工具 · read')
  assert.equal(steps.at(-1)?.summary, 'DSH DONE')
  assert.equal(tracker.finalText(), 'DSH DONE')
})

test('OpenCode step/tool/text events are tracked and unknown events stay empty', () => {
  const tracker = new StepTracker()
  assert.equal(tracker.apply('OPENCODE', { type: 'step_start' }), true)
  assert.equal(
    tracker.apply('OPENCODE', {
      type: 'tool',
      part: { type: 'tool', tool: 'edit', state: { status: 'completed', output: 'ok' } },
    }),
    true,
  )
  assert.equal(
    tracker.apply('OPENCODE', {
      type: 'text',
      part: { type: 'text', text: 'OPENCODE RESULT' },
    }),
    true,
  )
  tracker.apply('OPENCODE', { type: 'step_finish', part: { reason: 'stop' } })
  tracker.finish('done')
  assert.equal(tracker.finalText(), 'OPENCODE RESULT')
  assert.ok(tracker.steps().some((step) => step.label === '工具 · edit'))

  const empty = new StepTracker()
  assert.equal(empty.apply('PI', { type: 'message_update' }), false)
  assert.equal(empty.apply('DSH', { type: 'unknown' }), false)
  assert.equal(empty.apply('OPENCODE', {}), false)
  assert.equal(empty.apply('OTHER', { type: 'agent_start' }), false)
  assert.equal(empty.steps().length, 0)
})

test('test summary parsing rejects agent prose and accepts machine summaries', () => {
  const prose = parseTestSummary([
    'The sandbox failed with Win32 error 5 and did not run the tests.',
  ])
  assert.equal(prose.detected, false)
  assert.equal(prose.testsFailed, 0)

  const vitest = parseTestSummary(['Tests  4 passed (4)'])
  assert.equal(vitest.detected, true)
  assert.equal(vitest.testsPassed, 4)

  const django = parseTestSummary(['Ran 8 tests in 0.526s', '', 'OK'])
  assert.equal(django.detected, true)
  assert.equal(django.testsPassed, 8)

  const failures = parseTestSummary(['Ran 2 tests in 0.1s', 'FAILED (failures=1, errors=1)'])
  assert.equal(failures.detected, true)
  assert.equal(failures.testsFailed, 2)
})
