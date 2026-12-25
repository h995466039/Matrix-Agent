import assert from 'node:assert/strict'
import test from 'node:test'
import {
  agentProfileCredentialSummary,
  agentProfileFilterOptions,
  agentProfileHomeSummary,
  groupAgentProfiles,
  isAbsoluteHomePath,
  isValidAgentEnvRefName,
  parseAgentEnvRefsInput,
  validateAgentCredentialRefInput,
  validateAgentProfileForm,
} from '../src/studio/agents/agentProfileModel.ts'

function runtime(agentId, displayName, installed = true) {
  return { agentId, displayName, installed }
}

function profile(id, agentId, overrides = {}) {
  return {
    id,
    agentId,
    label: id,
    homeMode: 'default',
    homePath: null,
    envRefs: [],
    credentialRef: null,
    isDefault: false,
    createdAt: '2026-12-25T10:00:00.000Z',
    updatedAt: '2026-12-25T10:00:00.000Z',
    ...overrides,
  }
}

test('envRefs parsing validates names, rejects reserved prefixes and dedupes', () => {
  assert.equal(isValidAgentEnvRefName('OPENAI_API_KEY'), true)
  assert.equal(isValidAgentEnvRefName('_CUSTOM_1'), true)
  assert.equal(isValidAgentEnvRefName('1BAD'), false)
  assert.equal(isValidAgentEnvRefName('BAD-NAME'), false)
  assert.equal(isValidAgentEnvRefName(''), false)
  assert.equal(isValidAgentEnvRefName('MATRIX_AGENT_TOKEN'), false)
  assert.equal(isValidAgentEnvRefName('RELAY_FOO'), false)
  assert.equal(isValidAgentEnvRefName('MCP_SERVER'), false)
  assert.equal(isValidAgentEnvRefName('NODE_OPTIONS'), false)
  assert.equal(isValidAgentEnvRefName('OPERATOR_TOKEN'), false)

  const parsed = parseAgentEnvRefsInput('OPENAI_API_KEY, ANTHROPIC_API_KEY\nopenai_api_key，CUSTOM_TOKEN；')
  assert.equal(parsed.error, null)
  assert.deepEqual(parsed.refs, ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'CUSTOM_TOKEN'])
  assert.deepEqual(parsed.invalid, [])

  const empty = parseAgentEnvRefsInput('  , \n ')
  assert.equal(empty.error, null)
  assert.deepEqual(empty.refs, [])

  const invalid = parseAgentEnvRefsInput('OPENAI_API_KEY, MATRIX_SECRET, 9BAD')
  assert.deepEqual(invalid.refs, ['OPENAI_API_KEY'])
  assert.deepEqual(invalid.invalid, ['MATRIX_SECRET', '9BAD'])
  assert.match(invalid.error, /MATRIX_SECRET/)
  assert.match(invalid.error, /Invalid or reserved/)

  const tooMany = parseAgentEnvRefsInput(
    Array.from({ length: 33 }, (_, index) => `VAR_${index}`).join(','),
  )
  assert.equal(tooMany.refs.length, 33)
  assert.match(tooMany.error, /最多引用 32/)
})

test('homePath validation requires absolute paths and isolated mode requires one', () => {
  assert.equal(isAbsoluteHomePath('/home/user/agent'), true)
  assert.equal(isAbsoluteHomePath('C:\\Users\\me\\.codex'), true)
  assert.equal(isAbsoluteHomePath('D:/profiles/codex'), true)
  assert.equal(isAbsoluteHomePath('\\\\server\\share\\home'), true)
  assert.equal(isAbsoluteHomePath('relative/path'), false)
  assert.equal(isAbsoluteHomePath('~/home'), false)
  assert.equal(isAbsoluteHomePath(''), false)

  const base = {
    agentId: 'codex',
    label: '工作区隔离',
    homeMode: 'default',
    homePath: '',
    envRefsText: '',
    credentialRef: '',
  }
  assert.equal(validateAgentProfileForm(base), null)
  assert.match(validateAgentProfileForm({ ...base, agentId: '' }), /agentId/)
  assert.match(validateAgentProfileForm({ ...base, label: '   ' }), /Profile 名称/)
  assert.match(validateAgentProfileForm({ ...base, label: 'x'.repeat(81) }), /最多 80/)
  assert.match(validateAgentProfileForm({ ...base, label: 'a\nb' }), /换行/)

  assert.match(
    validateAgentProfileForm({ ...base, homeMode: 'isolated', homePath: '' }),
    /隔离 Profile 必须提供绝对路径/,
  )
  assert.match(
    validateAgentProfileForm({ ...base, homeMode: 'isolated', homePath: 'relative' }),
    /绝对路径/,
  )
  assert.equal(
    validateAgentProfileForm({ ...base, homeMode: 'isolated', homePath: '/home/me/.codex' }),
    null,
  )
  assert.match(validateAgentProfileForm({ ...base, homePath: 'relative' }), /绝对路径/)
  assert.equal(validateAgentProfileForm({ ...base, homePath: 'C:\\Users\\me\\.codex' }), null)
})

test('credentialRef validation only accepts reference identifiers', () => {
  assert.equal(validateAgentCredentialRefInput(''), null)
  assert.equal(validateAgentCredentialRefInput('env:OPENAI_API_KEY'), null)
  assert.equal(validateAgentCredentialRefInput('keychain:codex-login'), null)
  assert.equal(validateAgentCredentialRefInput('vault/users/codex.token'), null)
  assert.match(validateAgentCredentialRefInput('has space'), /只能保存凭据引用标识/)
  assert.match(validateAgentCredentialRefInput('sk-live-abcdef'), /看起来像明文密钥/)
  assert.match(validateAgentCredentialRefInput('ghp_abcdef'), /看起来像明文密钥/)
  assert.match(validateAgentCredentialRefInput('x'.repeat(201)), /只能保存凭据引用标识/)

  assert.match(
    validateAgentProfileForm({
      agentId: 'codex',
      label: 'ok',
      homeMode: 'default',
      homePath: '',
      envRefsText: '',
      credentialRef: 'sk-secret',
    }),
    /看起来像明文密钥/,
  )
})

test('profile summaries describe home mode and credential presence', () => {
  assert.equal(agentProfileHomeSummary(profile('p1', 'codex')), '默认主目录')
  assert.equal(
    agentProfileHomeSummary(profile('p2', 'codex', { homePath: '/home/me/.codex' })),
    '默认主目录 · /home/me/.codex',
  )
  assert.equal(
    agentProfileHomeSummary(profile('p3', 'codex', { homeMode: 'isolated' })),
    '隔离主目录 · 未设置路径',
  )
  assert.equal(
    agentProfileHomeSummary(profile('p4', 'codex', { homeMode: 'isolated', homePath: 'C:\\home\\codex' })),
    '隔离主目录 · C:\\home\\codex',
  )
  assert.deepEqual(agentProfileCredentialSummary(profile('p1', 'codex')), {
    configured: false,
    label: '未配置凭据引用',
  })
  assert.deepEqual(
    agentProfileCredentialSummary(profile('p1', 'codex', { credentialRef: 'env:OPENAI_API_KEY' })),
    { configured: true, label: '已配置凭据引用' },
  )
})

test('groupAgentProfiles groups by runtime, defaults first and respects filter', () => {
  const runtimes = [runtime('codex', 'Codex'), runtime('claude', 'Claude Code')]
  const profiles = [
    profile('PRF-2', 'codex', { label: '次选', createdAt: '2026-12-25T10:00:02.000Z' }),
    profile('PRF-1', 'codex', { label: '默认', isDefault: true, createdAt: '2026-12-25T10:00:03.000Z' }),
    profile('PRF-3', 'claude', { label: 'Claude 默认', isDefault: true }),
    profile('PRF-4', 'custom:abc', { label: '自定义' }),
  ]
  const groups = groupAgentProfiles(profiles, runtimes)
  assert.deepEqual(groups.map((group) => group.agentId), ['codex', 'claude', 'custom:abc'])
  assert.equal(groups[0].displayName, 'Codex')
  assert.deepEqual(groups[0].profiles.map((item) => item.id), ['PRF-1', 'PRF-2'])
  assert.equal(groups[2].displayName, 'custom:abc')

  const filtered = groupAgentProfiles(profiles, runtimes, 'claude')
  assert.equal(filtered.length, 1)
  assert.equal(filtered[0].agentId, 'claude')
  assert.equal(filtered[0].profiles[0].id, 'PRF-3')

  const empty = groupAgentProfiles([], runtimes)
  assert.deepEqual(empty, [])

  const options = agentProfileFilterOptions(profiles, runtimes)
  assert.deepEqual(options, [
    { agentId: 'codex', label: 'Codex · codex' },
    { agentId: 'claude', label: 'Claude Code · claude' },
    { agentId: 'custom:abc', label: 'custom:abc' },
  ])
})
