import assert from 'node:assert/strict'
import test from 'node:test'
import {
  formatReasoningOptions,
  normalizeReasoningEffortChoice,
  normalizeReasoningEffortToken,
  parseReasoningOptionsInput,
  reasoningHint,
  reasoningLabel,
} from '../src/studio/reasoning.ts'

test('custom reasoning effort tokens normalize and validate without a fixed enum', () => {
  assert.equal(normalizeReasoningEffortToken(' XHIGH '), 'xhigh')
  assert.equal(normalizeReasoningEffortToken('very-high'), 'very-high')
  assert.equal(normalizeReasoningEffortToken('max'), 'max')
  assert.equal(normalizeReasoningEffortToken('bad value'), null)
  assert.equal(normalizeReasoningEffortToken(''), null)
  assert.equal(normalizeReasoningEffortToken('x'.repeat(33)), null)
  assert.equal(normalizeReasoningEffortChoice(' XHIGH '), 'xhigh')
  assert.equal(normalizeReasoningEffortChoice('bad value'), 'auto')
})

test('model reasoning option editor parses comma/newline lists and ignores auto', () => {
  const parsed = parseReasoningOptionsInput('low, HIGH, xhigh\nmax, low, auto')
  assert.equal(parsed.error, '')
  assert.deepEqual(parsed.options, ['low', 'high', 'xhigh', 'max'])

  assert.match(parseReasoningOptionsInput('low, bad value').error, /不合法/)
  assert.match(parseReasoningOptionsInput('auto').error, /至少需要一个/)
  assert.match(parseReasoningOptionsInput('  ').error, /至少一个/)
  assert.equal(formatReasoningOptions(['auto', 'low', 'max']), 'low, max')
  assert.equal(formatReasoningOptions([]), 'low, medium, high')
})

test('reasoning labels cover common expanded tiers and fall back to raw custom values', () => {
  assert.equal(reasoningLabel('auto'), '自动')
  assert.equal(reasoningLabel('xhigh'), '极高')
  assert.equal(reasoningLabel('max'), '最大')
  assert.equal(reasoningLabel('turbo'), 'turbo')
  assert.match(reasoningHint('max'), /最高/)
  assert.equal(reasoningHint('turbo'), '')
})
