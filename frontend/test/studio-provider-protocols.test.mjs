import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DEFAULT_PROVIDER_PROTOCOL,
  SUPPORTED_PROVIDER_PROTOCOLS,
  isSupportedProviderProtocol,
  providerProtocolLabel,
} from '../src/studio/providerProtocol.ts'

test('supported provider protocols expose both OpenAI wire protocols', () => {
  assert.deepEqual([...SUPPORTED_PROVIDER_PROTOCOLS], ['openai-compatible', 'openai-responses'])
  assert.equal(DEFAULT_PROVIDER_PROTOCOL, 'openai-compatible')
  assert.ok(SUPPORTED_PROVIDER_PROTOCOLS.includes(DEFAULT_PROVIDER_PROTOCOL))

  for (const protocol of SUPPORTED_PROVIDER_PROTOCOLS) {
    assert.equal(isSupportedProviderProtocol(protocol), true)
  }
})

test('legacy and unknown provider protocols are not supported', () => {
  for (const protocol of ['anthropic', 'gemini', 'ollama', 'unknown-protocol']) {
    assert.equal(isSupportedProviderProtocol(protocol), false)
  }
})

test('empty or missing provider protocol keeps legacy supported behavior', () => {
  assert.equal(isSupportedProviderProtocol(undefined), true)
  assert.equal(isSupportedProviderProtocol(null), true)
  assert.equal(isSupportedProviderProtocol(''), true)
})

test('provider protocol labels distinguish Chat Completions and Responses', () => {
  assert.equal(providerProtocolLabel('openai-compatible'), 'OpenAI 兼容（Chat Completions）')
  assert.equal(providerProtocolLabel('openai-responses'), 'OpenAI Responses')
})

test('legacy and unknown provider protocol labels are marked unsupported', () => {
  assert.equal(providerProtocolLabel('anthropic'), 'Anthropic Messages（暂不支持）')
  assert.equal(providerProtocolLabel('gemini'), 'Google Gemini（暂不支持）')
  assert.equal(providerProtocolLabel('ollama'), 'Ollama（暂不支持）')
  assert.equal(providerProtocolLabel('custom-wire'), 'custom-wire（暂不支持）')
})
