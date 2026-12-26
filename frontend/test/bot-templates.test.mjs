import assert from 'node:assert/strict'
import test from 'node:test'
import {
  BOT_TEMPLATE_PRESETS,
  DEFAULT_BOT_TEMPLATE,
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
    assert.ok(preset.instructions.length > 60, `${preset.id} must carry a real prefilled prompt`)
    assert.ok(preset.tools.length > 0, `${preset.id} recommended tools`)
  }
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
