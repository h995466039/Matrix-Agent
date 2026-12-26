import assert from 'node:assert/strict'
import test from 'node:test'
import {
  AGENT_PROMPT_PRESETS,
  BOT_TEMPLATE_PRESETS,
  DEFAULT_AGENT_PROMPT_PRESET,
  DEFAULT_BOT_TEMPLATE,
  agentPromptCategories,
  agentPromptPreset,
  botTemplateCategories,
  botTemplateLabel,
  botTemplatePreset,
} from '../src/studio/botTemplates.ts'

test('bot template presets cover every template with unique ids and Orca-style prefilled prompts', () => {
  const ids = BOT_TEMPLATE_PRESETS.map((preset) => preset.id)
  assert.equal(new Set(ids).size, ids.length)
  assert.ok(ids.includes(DEFAULT_BOT_TEMPLATE))
  const blank = botTemplatePreset('blank')
  assert.ok(blank)
  assert.equal(blank.instructions, '')
  assert.equal(blank.name, '')
  for (const preset of BOT_TEMPLATE_PRESETS) {
    assert.ok(preset.label.length > 0, `${preset.id} label`)
    assert.ok(preset.category.length > 0, `${preset.id} category`)
    assert.ok(preset.description.length > 10, `${preset.id} description`)
    if (preset.id === 'blank') continue
    assert.ok(preset.name.length > 0, `${preset.id} default name`)
    assert.ok(preset.bio.length > 0, `${preset.id} default bio`)
    assert.ok(preset.instructions.length > 400, `${preset.id} must carry a rich Orca-style prefilled prompt`)
    assert.ok(preset.instructions.includes('# 角色与使命'), `${preset.id} prompt has a role/mission section`)
    assert.ok(preset.instructions.includes('# 边界'), `${preset.id} prompt states boundaries`)
    assert.ok(preset.tools.length > 0, `${preset.id} recommended tools`)
  }
})

test('agent prompt presets carry structured Orca-style role instructions', () => {
  const ids = AGENT_PROMPT_PRESETS.map((preset) => preset.id)
  assert.equal(new Set(ids).size, ids.length)
  assert.ok(ids.includes(DEFAULT_AGENT_PROMPT_PRESET))
  for (const preset of AGENT_PROMPT_PRESETS) {
    assert.ok(preset.label && preset.description && preset.bio)
    assert.ok(preset.instructions.length > 400, `${preset.id} Agent prompt is substantial`)
    assert.ok(preset.instructions.includes('# 角色与使命'))
    assert.ok(preset.instructions.includes('# 输出格式') || preset.instructions.includes('# 工作方式'))
  }
  assert.equal(agentPromptPreset('reviewer')?.label, '代码审查')
  assert.equal(agentPromptPreset('missing'), undefined)
  const total = agentPromptCategories().reduce((sum, group) => sum + group.presets.length, 0)
  assert.equal(total, AGENT_PROMPT_PRESETS.length)
})

test('bot template helpers resolve labels and categories', () => {
  assert.equal(botTemplateLabel('pr_review'), 'PR 评审')
  assert.equal(botTemplateLabel('unknown-id'), 'unknown-id')
  assert.equal(botTemplateLabel(null), '空白')
  assert.equal(botTemplatePreset('missing'), undefined)
  const categories = botTemplateCategories()
  const total = categories.reduce((sum, group) => sum + group.presets.length, 0)
  assert.equal(total, BOT_TEMPLATE_PRESETS.length)
  const reviewCategory = categories.find((group) => group.category === '编程')
  assert.ok(reviewCategory?.presets.some((preset) => preset.id === 'pr_review'))
  assert.ok(reviewCategory?.presets.some((preset) => preset.id === 'bug_investigate'))
})
