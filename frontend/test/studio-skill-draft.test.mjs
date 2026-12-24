import assert from 'node:assert/strict'
import test from 'node:test'
import {
  enabledAvailableSkills,
  planSkillInsertion,
  removeSkillBinding,
  resolveTypedSlashSkills,
  skillCommandText,
} from '../src/studio/conversation/skillDraft.ts'

const skill = {
  id: 'SK-REVIEW',
  key: 'review',
  version: 3,
  name: '审查 Review',
  description: '审查改动',
  enabled: true,
  available: true,
  body: 'Full review instructions.',
}

test('shared skill insertion appends and replaces ranges with identical bindings', () => {
  assert.equal(skillCommandText(skill, 'Body'), '/review Body')
  assert.equal(skillCommandText(skill, ''), '/review 审查改动')

  const appended = planSkillInsertion({
    body: 'existing draft',
    skill,
    template: 'Check correctness',
  })
  assert.equal(appended.ok, true)
  assert.equal(appended.body, 'existing draft\n/review Check correctness')
  assert.deepEqual(appended.skillBindings, [
    {
      id: 'SK-REVIEW',
      key: 'review',
      version: 3,
      insertedText: '/review Check correctness',
    },
  ])

  const replaced = planSkillInsertion({
    body: 'prefix /rev suffix',
    skill,
    template: 'Check correctness',
    existingBindings: appended.skillBindings,
    start: 7,
    end: 11,
  })
  assert.equal(replaced.ok, true)
  assert.equal(replaced.body, 'prefix /review Check correctness suffix')
  // Existing appended binding no longer appears in this body, so it is dropped.
  assert.equal(replaced.skillBindings.length, 1)
  assert.equal(replaced.skillBindings[0].insertedText, '/review Check correctness')

  const disabled = planSkillInsertion({
    body: '',
    skill: { ...skill, enabled: false, reason: 'off' },
  })
  assert.equal(disabled.ok, false)
  assert.equal(disabled.code, 'disabled')

  const unavailable = planSkillInsertion({
    body: '',
    skill: { ...skill, available: false, reason: 'project_scope' },
  })
  assert.equal(unavailable.ok, false)
  assert.equal(unavailable.code, 'unavailable')
  assert.match(unavailable.message, /project_scope/)
})

test('removing a skill pill removes its inserted command and binding only', () => {
  const planned = planSkillInsertion({ body: 'hello', skill, template: 'Check' })
  assert.equal(planned.ok, true)
  const removed = removeSkillBinding(planned.skillBindings, skill.id, planned.body)
  assert.equal(removed.body, 'hello')
  assert.deepEqual(removed.skillBindings, [])

  const prefixed = planSkillInsertion({
    body: 'task\n',
    skill,
    template: 'Check',
  })
  const trimmed = removeSkillBinding(prefixed.skillBindings, skill.id, prefixed.body)
  assert.equal(trimmed.body, 'task')
})

test('typed slash skills create real bindings while unknown or disabled commands are rejected', () => {
  const active = [{ ...skill, body: '/review old' }]
  const knownCommands = ['/help', '/new', '/review']
  const resolved = resolveTypedSlashSkills({
    body: 'please check\n/review verify edge cases',
    skills: active,
    knownCommands,
  })
  assert.equal(resolved.ok, true)
  assert.equal(resolved.addedBindings.length, 1)
  assert.deepEqual(resolved.skillBindings, [
    {
      id: 'SK-REVIEW',
      key: 'review',
      version: 3,
      insertedText: '/review verify edge cases',
    },
  ])

  const again = resolveTypedSlashSkills({
    body: 'please check\n/review verify edge cases',
    skills: active,
    existingBindings: resolved.skillBindings,
    knownCommands,
  })
  assert.equal(again.ok, true)
  assert.equal(again.addedBindings.length, 0)

  const unknown = resolveTypedSlashSkills({
    body: '/missing-skill do it',
    skills: active,
    knownCommands,
  })
  assert.equal(unknown.ok, false)
  assert.equal(unknown.code, 'unsupported')
  assert.match(unknown.message, /不支持/)

  const rawCommand = resolveTypedSlashSkills({
    body: '/help',
    skills: active,
    knownCommands,
  })
  assert.equal(rawCommand.ok, false)
  assert.equal(rawCommand.code, 'unsupported')
  assert.match(rawCommand.message, /菜单/)

  const disabled = resolveTypedSlashSkills({
    body: '/review now',
    skills: [{ ...skill, enabled: false }],
    knownCommands,
  })
  assert.equal(disabled.ok, false)
  assert.equal(disabled.code, 'disabled')

  // A path-like slash token without a command separator stays normal text.
  const pathLike = resolveTypedSlashSkills({
    body: '/api/v1/attachments should work',
    skills: active,
    knownCommands,
  })
  assert.equal(pathLike.ok, true)
  assert.equal(pathLike.addedBindings.length, 0)
})

test('skill menu filtering only exposes enabled and available skills', () => {
  const list = [
    skill,
    { ...skill, id: 'S2', key: 'off', enabled: false },
    { ...skill, id: 'S3', key: 'scoped', available: false },
    { ...skill, id: 'S4', key: 'release', name: '发布检查', description: '发布前检查' },
  ]
  assert.deepEqual(
    enabledAvailableSkills(list).map((entry) => entry.key),
    ['review', 'release'],
  )
  assert.deepEqual(
    enabledAvailableSkills(list, '发布').map((entry) => entry.key),
    ['release'],
  )
})
