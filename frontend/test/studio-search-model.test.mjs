import assert from 'node:assert/strict'
import test from 'node:test'
import {
  STUDIO_SEARCH_DEFAULT_LIMIT,
  STUDIO_SEARCH_MAX_LIMIT,
  buildStudioSearchPath,
  isStudioSearchItem,
  isStudioSearchResponse,
  studioSearchAliases,
  studioSearchDedupeKey,
  studioSearchGroupName,
  studioSearchTargetSection,
} from '../src/studio/searchModel.ts'

function baseItem(overrides) {
  return {
    type: 'conversation',
    id: 'CNV-1',
    name: '修复支付超时',
    detail: '公开摘要',
    status: '进行中',
    typeLabel: '会话',
    ...overrides,
  }
}

test('buildStudioSearchPath trims, encodes and clamps the query', () => {
  assert.equal(buildStudioSearchPath('  支付 timeout  '), '/studio/search?q=%E6%94%AF%E4%BB%98+timeout&limit=5')
  assert.equal(buildStudioSearchPath('a&b=c?d#e%f_'), `/studio/search?q=${encodeURIComponent('a&b=c?d#e%f_')}&limit=5`)
  assert.equal(buildStudioSearchPath('x', 0), `/studio/search?q=x&limit=${STUDIO_SEARCH_DEFAULT_LIMIT}`)
  assert.equal(buildStudioSearchPath('x', 999), `/studio/search?q=x&limit=${STUDIO_SEARCH_MAX_LIMIT}`)
  assert.equal(buildStudioSearchPath('x', 3.9), '/studio/search?q=x&limit=3')
})

test('dedupe keys align local and server identities', () => {
  assert.equal(studioSearchDedupeKey(baseItem({})), 'conversation:CNV-1')
  assert.equal(studioSearchDedupeKey(baseItem({ type: 'project', id: 'PRJ-1', status: '项目' })), 'project:PRJ-1')
  assert.equal(
    studioSearchDedupeKey(baseItem({ type: 'target', id: 'ag-1', targetKind: 'agent', status: '真实' })),
    'target:agent:ag-1',
  )
  assert.equal(studioSearchDedupeKey(baseItem({ type: 'skill', id: 'SK-1', status: '已启用' })), 'skill:SK-1')
  assert.equal(studioSearchDedupeKey(baseItem({ type: 'automation', id: 'AUTO-1', status: '已启用' })), 'automation:AUTO-1')
  assert.equal(studioSearchDedupeKey(baseItem({ type: 'workflow', id: 'WF-1', status: '就绪' })), 'workflow:WF-1')
  assert.equal(
    studioSearchDedupeKey(baseItem({ type: 'workflow-run', id: 'RUN-1', status: '已完成' })),
    'workflow-run:RUN-1',
  )
  assert.equal(studioSearchDedupeKey(baseItem({ type: 'space', id: 'SPC-1', status: '可用' })), 'space:SPC-1')
})

test('server objects map into the existing QuickSwitch groups', () => {
  assert.equal(studioSearchGroupName(baseItem({})), '最近会话')
  assert.equal(studioSearchGroupName(baseItem({ type: 'project' })), '项目')
  assert.equal(
    studioSearchGroupName(baseItem({ type: 'target', targetKind: 'agent' })),
    '智能体与 Bots',
  )
  assert.equal(
    studioSearchGroupName(baseItem({ type: 'target', targetKind: 'bot' })),
    '智能体与 Bots',
  )
  assert.equal(
    studioSearchGroupName(baseItem({ type: 'target', targetKind: 'model' })),
    '模型与引擎',
  )
  assert.equal(
    studioSearchGroupName(baseItem({ type: 'target', targetKind: 'engine' })),
    '模型与引擎',
  )
  assert.equal(studioSearchGroupName(baseItem({ type: 'skill' })), '技能')
  assert.equal(studioSearchGroupName(baseItem({ type: 'workflow' })), '编排')
  assert.equal(studioSearchGroupName(baseItem({ type: 'workflow-run' })), '编排')
  assert.equal(studioSearchGroupName(baseItem({ type: 'automation' })), '自动化')
  assert.equal(studioSearchGroupName(baseItem({ type: 'space' })), '协作空间')
})

test('target fallback settings sections map to real sections', () => {
  assert.equal(studioSearchTargetSection('agent'), 'agents')
  assert.equal(studioSearchTargetSection('bot'), 'bots')
  assert.equal(studioSearchTargetSection('model'), 'models')
  assert.equal(studioSearchTargetSection('engine'), 'models')
  assert.equal(studioSearchTargetSection(undefined), 'models')
})

test('aliases expose searchable metadata without inventing values', () => {
  const targetAliases = studioSearchAliases(
    baseItem({
      type: 'target',
      id: 'mdl-opencode',
      name: 'DeepSeek V4.1 Flash',
      targetKind: 'model',
      targetKey: 'model:mdl-opencode:1',
      source: 'opencode-go',
      sourceLabel: 'OpenCode Go',
      modelId: 'mdl-opencode',
      modelName: 'DeepSeek V4.1 Flash',
      status: 'OpenCode Go · 已停用',
      enabled: false,
      typeLabel: '模型',
    }),
  )
  assert.ok(targetAliases.includes('mdl-opencode'))
  assert.ok(targetAliases.includes('opencode-go'))
  assert.ok(targetAliases.includes('OpenCode Go'))
  assert.ok(targetAliases.includes('opencode go'))

  const skillAliases = studioSearchAliases(
    baseItem({
      type: 'skill',
      id: 'SK-1',
      key: 'custom-alpha',
      scopeLabel: '项目 ORDERS',
      status: '已停用',
      enabled: false,
      typeLabel: '技能',
    }),
  )
  assert.ok(skillAliases.includes('custom-alpha'))
  assert.ok(skillAliases.includes('项目 ORDERS'))
  assert.ok(skillAliases.some((value) => value.includes('disabled')))

  const runAliases = studioSearchAliases(
    baseItem({
      type: 'workflow-run',
      id: 'RUN-1',
      workflowId: 'WF-1',
      workflowName: 'Release',
      conversationId: 'CNV-1',
      state: 'completed',
      status: '已完成',
      typeLabel: '编排运行',
    }),
  )
  assert.ok(runAliases.includes('WF-1'))
  assert.ok(runAliases.includes('Release'))
  assert.ok(runAliases.includes('completed'))
  assert.ok(runAliases.every((value) => typeof value === 'string' && value.trim().length > 0))
})

test('response guards accept the wire contract and reject malformed payloads', () => {
  const item = baseItem({})
  assert.equal(isStudioSearchItem(item), true)
  assert.equal(isStudioSearchItem({ ...item, type: 'unknown' }), false)
  assert.equal(isStudioSearchItem({ ...item, id: '' }), false)
  assert.equal(isStudioSearchItem(null), false)

  const response = {
    limit: 5,
    total: 1,
    groups: [{ type: 'conversations', label: '会话', items: [item] }],
  }
  assert.equal(isStudioSearchResponse(response), true)
  assert.equal(isStudioSearchResponse({ ...response, groups: null }), false)
  assert.equal(isStudioSearchResponse({ ...response, groups: [{ type: 'x', label: 'x', items: [{}] }] }), false)
  assert.equal(isStudioSearchResponse({ limit: '5', total: 1, groups: [] }), false)
})
