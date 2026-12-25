import assert from 'node:assert/strict'
import test from 'node:test'
import {
  OPENCODE_READ_ONLY_V2_RULES,
  evaluateOpenCodePermission,
  opencodeDenyAllEnv,
  opencodeReadOnlyEnv,
  parseOpenCodeAgentsOutput,
  verifyOpenCodeReadOnlyAgents,
  verifyOpenCodeReadOnlyProbe,
} from '../src/opencode-permissions.js'

test('OpenCode v2 ordered permissions use last-match-wins and deny writes/shell while allowing read tools', () => {
  assert.equal(evaluateOpenCodePermission(OPENCODE_READ_ONLY_V2_RULES, 'edit', 'src/a.ts'), 'deny')
  assert.equal(evaluateOpenCodePermission(OPENCODE_READ_ONLY_V2_RULES, 'shell', 'git status'), 'deny')
  assert.equal(evaluateOpenCodePermission(OPENCODE_READ_ONLY_V2_RULES, 'read', 'src/a.ts'), 'allow')
  assert.equal(evaluateOpenCodePermission(OPENCODE_READ_ONLY_V2_RULES, 'grep', 'src'), 'allow')
  assert.equal(evaluateOpenCodePermission(OPENCODE_READ_ONLY_V2_RULES, 'glob', '**/*.ts'), 'allow')
  assert.equal(evaluateOpenCodePermission(OPENCODE_READ_ONLY_V2_RULES, 'list', '.'), 'allow')
  assert.equal(evaluateOpenCodePermission(OPENCODE_READ_ONLY_V2_RULES, 'read', '.env'), 'deny')
  assert.equal(evaluateOpenCodePermission(OPENCODE_READ_ONLY_V2_RULES, 'read', '.env.local'), 'deny')
  assert.equal(evaluateOpenCodePermission(OPENCODE_READ_ONLY_V2_RULES, 'read', '.env.example'), 'allow')
})

test('OpenCode read-only verification requires the effective build policy, not just config presence', () => {
  const base = [
    { action: '*', resource: '*', effect: 'allow' },
    ...OPENCODE_READ_ONLY_V2_RULES,
  ]
  const ok = verifyOpenCodeReadOnlyAgents([{ id: 'build', mode: 'primary', permissions: base }])
  assert.equal(ok.ok, true, ok.reason ?? '')
  assert.ok(ok.checks.every((check) => check.ok))

  const permissive = verifyOpenCodeReadOnlyAgents([
    { id: 'build', mode: 'primary', permissions: [{ action: '*', resource: '*', effect: 'allow' }] },
  ])
  assert.equal(permissive.ok, false)
  assert.match(permissive.reason ?? '', /edit/)

  const missing = verifyOpenCodeReadOnlyAgents([{ id: 'explore', mode: 'subagent', permissions: base }])
  assert.equal(missing.ok, false)

  const parsed = parseOpenCodeAgentsOutput(`log line\n${JSON.stringify([{ id: 'build', permissions: base }])}\n`)
  assert.ok(Array.isArray(parsed))
  assert.equal(verifyOpenCodeReadOnlyProbe(JSON.stringify([{ id: 'build', permissions: base }])).ok, true)
  assert.equal(verifyOpenCodeReadOnlyProbe('not json').ok, false)
})

test('OpenCode read-only and coordinator env include v2 permissions plus v1 fallback and disable project config', () => {
  const readOnly = opencodeReadOnlyEnv({ PATH: 'x', OPENCODE_CONFIG_CONTENT: 'stale' })
  const config = JSON.parse(String(readOnly.OPENCODE_CONFIG_CONTENT))
  assert.ok(Array.isArray(config.permissions))
  assert.equal(config.permission['*'], 'deny')
  assert.equal(config.share, 'disabled')
  assert.equal(readOnly.OPENCODE_DISABLE_PROJECT_CONFIG, '1')
  assert.equal(readOnly.OPENCODE_DISABLE_EXTERNAL_SKILLS, '1')
  assert.equal(readOnly.OPENCODE_DISABLE_DEFAULT_PLUGINS, '1')

  const denyAll = opencodeDenyAllEnv({})
  const denyConfig = JSON.parse(String(denyAll.OPENCODE_CONFIG_CONTENT))
  assert.deepEqual(denyConfig.permissions, [{ action: '*', resource: '*', effect: 'deny' }])
  assert.deepEqual(denyConfig.permission, { '*': 'deny' })
})
