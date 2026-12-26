import assert from 'node:assert/strict'
import test from 'node:test'
import {
  OPENCODE_GO_GROUP_LABEL,
  OPENCODE_GO_TARGET_ID,
  buildModelPickerGroups,
  filterPickerGroups,
  isOpenCodeGoFamilyEntry,
  pickerGroupForTarget,
  resolveAiDisplayName,
  sortReasoningChoices,
} from '../src/studio/conversation/modelPicker.ts'

const model = (id, name, extra = {}) => ({
  id,
  version: 1,
  name,
  routes: ['reply'],
  stream: 'token',
  canAbort: true,
  mimeTypes: [],
  maxBytes: 0,
  contextWindow: 131072,
  ...extra,
})

function target(overrides) {
  return {
    kind: 'model',
    id: 'target-x',
    version: 1,
    name: 'Target',
    bio: '',
    harness: null,
    routes: ['reply'],
    reason: null,
    defaultModelId: null,
    models: [],
    bindings: [],
    ...overrides,
  }
}

const catalog = {
  'mdl-chat': {
    id: 'mdl-chat',
    name: '通用对话',
    provider: 'fixture',
    providerId: 'fixture',
    code: 'fixture-chat',
    enabled: true,
    demo: true,
  },
  [OPENCODE_GO_TARGET_ID]: {
    id: OPENCODE_GO_TARGET_ID,
    name: 'DeepSeek V4.1 Flash',
    provider: 'OpenCode Go',
    providerId: 'opencode-go',
    code: 'deepseek-v4.1-flash',
    enabled: true,
    source: 'opencode-go',
  },
  'mdl-opencode-go-http-deepseek-v41-flash': {
    id: 'mdl-opencode-go-http-deepseek-v41-flash',
    name: 'DeepSeek V4.1 Flash（Magpie）',
    provider: 'Magpie OpenCode Go',
    providerId: 'PV-MAGPIE-OPENCODE-GO',
    code: 'opencode-go/deepseek-v4.1-flash',
    enabled: true,
  },
  'mdl-custom': {
    id: 'mdl-custom',
    name: 'Custom Reasoner',
    provider: 'Custom Reasoning Mock',
    providerId: 'PV-CUSTOM',
    code: 'custom-reasoner-model',
    enabled: true,
  },
}

const cliGo = target({
  id: OPENCODE_GO_TARGET_ID,
  name: 'DeepSeek V4.1 Flash',
  bio: 'OpenCode Go · 本机登录 · 云端生成',
  defaultModelId: OPENCODE_GO_TARGET_ID,
  models: [model(OPENCODE_GO_TARGET_ID, 'DeepSeek V4.1 Flash')],
})
const httpGo = target({
  id: 'mdl-opencode-go-http-deepseek-v41-flash',
  name: 'DeepSeek V4.1 Flash（Magpie）',
  bio: '自定义模型 · Magpie OpenCode Go · opencode-go/deepseek-v4.1-flash',
  defaultModelId: 'mdl-opencode-go-http-deepseek-v41-flash',
  models: [model('mdl-opencode-go-http-deepseek-v41-flash', 'DeepSeek V4.1 Flash（Magpie）')],
})
const custom = target({
  id: 'mdl-custom',
  name: 'Custom Reasoner',
  bio: '自定义模型 · Custom Reasoning Mock · custom-reasoner-model',
  defaultModelId: 'mdl-custom',
  models: [model('mdl-custom', 'Custom Reasoner')],
})
const demoChat = target({
  id: 'mdl-chat',
  name: '通用对话',
  bio: '本地模型对话目标（fixture 适配器）',
  defaultModelId: 'mdl-chat',
  models: [model('mdl-chat', '通用对话')],
})
const demoVision = target({
  id: 'mdl-vision',
  name: '图文对话',
  bio: '支持图文输入的本地模型对话目标（fixture 适配器）',
  defaultModelId: 'mdl-vision',
  models: [model('mdl-vision', '图文对话')],
})
const taskPi = target({
  kind: 'engine',
  id: 'eng-pi',
  name: 'Pi',
  harness: 'PI',
  routes: ['task'],
  models: [],
  defaultModelId: null,
})
const demoEngine = target({
  kind: 'engine',
  id: 'eng-dsh',
  name: 'DSH',
  harness: 'DSH',
  routes: ['reply', 'task'],
  defaultModelId: 'mdl-chat',
  models: [model('mdl-chat', '通用对话'), model('mdl-vision', '图文对话')],
})
const agent = target({
  kind: 'agent',
  id: 'ag-qh',
  name: '青禾',
  bio: '负责支付与只读核对的角色',
  harness: 'DSH',
  routes: ['reply', 'task'],
  defaultModelId: 'mdl-chat',
  models: [model('mdl-chat', '通用对话')],
})
const bot = target({
  kind: 'bot',
  id: 'bot-release',
  name: '发布简报',
  routes: ['reply'],
  defaultModelId: 'mdl-chat',
  models: [model('mdl-chat', '通用对话')],
})
const team = target({
  kind: 'team',
  id: 'matrix',
  name: 'Matrix',
  bio: '协调员：普通回复提供分工建议，任务路线协调多仓工程',
  routes: ['reply', 'task'],
  models: [],
})

test('model picker groups OpenCode Go CLI and Magpie HTTP models together and sorts CLI first', () => {
  assert.equal(isOpenCodeGoFamilyEntry(cliGo, catalog), true)
  assert.equal(isOpenCodeGoFamilyEntry(httpGo, catalog), true)
  assert.equal(isOpenCodeGoFamilyEntry(custom, catalog), false)

  const groups = buildModelPickerGroups([httpGo, custom, cliGo], catalog)
  assert.deepEqual(
    groups.map((group) => group.label),
    [OPENCODE_GO_GROUP_LABEL, 'Custom Reasoning Mock'],
  )
  const go = groups[0]
  assert.equal(go.kind, 'opencode-go')
  assert.deepEqual(
    go.entries.map((entry) => entry.target.id),
    [OPENCODE_GO_TARGET_ID, 'mdl-opencode-go-http-deepseek-v41-flash'],
  )
  const provider = groups[1]
  assert.equal(provider.kind, 'provider')
  assert.equal(provider.entries[0].name, 'Custom Reasoner')
})

test('model picker groups engines as model lists without a standalone engine section', () => {
  const groups = buildModelPickerGroups(
    [demoChat, taskPi, demoEngine, agent, bot, team],
    catalog,
  )
  const demo = groups.find((group) => group.id === 'demo')
  assert.deepEqual(
    demo.entries.map((entry) => entry.name),
    ['通用对话'],
  )
  const pi = groups.find((group) => group.id === 'engine:PI')
  assert.equal(pi.label, 'Pi')
  assert.equal(pi.entries.length, 1)
  assert.equal(pi.entries[0].isEngineTask, true)
  assert.equal(pi.entries[0].name, '工程任务')
  assert.match(pi.entries[0].searchText, /工程任务/)
  assert.match(pi.entries[0].searchText, /pi/)
  const dsh = groups.find((group) => group.id === 'engine:DSH')
  assert.equal(dsh.label, 'DSH')
  assert.deepEqual(
    dsh.entries.map((entry) => entry.name),
    ['通用对话', '图文对话'],
  )
  assert.ok(dsh.entries.every((entry) => entry.kind === 'engine' && entry.model))
  const agentGroup = groups.find((group) => group.id === 'agents')
  assert.equal(agentGroup.label, 'Agent')
  assert.equal(agentGroup.entries[0].name, '青禾')
  const botGroup = groups.find((group) => group.id === 'bots')
  assert.equal(botGroup.label, 'Bot')
  assert.equal(botGroup.entries[0].name, '发布简报')
  const teamGroup = groups.find((group) => group.id === 'teams')
  assert.equal(teamGroup.label, '协作')
  assert.equal(teamGroup.entries[0].name, 'Matrix')
  assert.equal(groups.some((group) => group.label === '引擎'), false)
})

test('model picker search spans groups and group hits keep all entries', () => {
  const groups = buildModelPickerGroups(
    [cliGo, httpGo, custom, demoChat, demoVision, taskPi, demoEngine, agent, bot, team],
    catalog,
  )
  const deepseek = filterPickerGroups(groups, 'DeepSeek V4.1 Flash')
  assert.equal(deepseek.length, 1)
  assert.equal(deepseek[0].id, 'opencode-go')
  assert.equal(deepseek[0].entries.length, 2)

  const matrix = filterPickerGroups(groups, 'Matrix')
  assert.equal(matrix.length, 1)
  assert.equal(matrix[0].entries[0].name, 'Matrix')

  const pi = filterPickerGroups(groups, 'Pi')
  assert.ok(pi.some((group) => group.id === 'engine:PI'))
  const agentHit = filterPickerGroups(groups, 'Agent')
  assert.equal(agentHit[0].id, 'agents')
  assert.equal(agentHit[0].entries[0].name, '青禾')
  assert.deepEqual(filterPickerGroups(groups, '不存在的东西'), [])

  assert.equal(
    pickerGroupForTarget(groups, 'engine:eng-dsh:1')?.id,
    'engine:DSH',
  )
  assert.equal(pickerGroupForTarget(groups, 'missing:1:1'), null)
})

test('reasoning choices keep Orca order and put custom tokens after known tiers', () => {
  assert.deepEqual(
    sortReasoningChoices(['max', 'low', 'uto-custom', 'xhigh', 'auto', 'none', 'minimal', 'off', 'ultra', 'high', 'medium']),
    ['auto', 'none', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'uto-custom'],
  )
  assert.deepEqual(sortReasoningChoices(['high', 'low']), ['auto', 'low', 'high'])
})

test('AI conversation display name follows Agent/Bot/engine/model fallbacks', () => {
  assert.equal(
    resolveAiDisplayName({ target: agent, targetName: '青禾', catalog }),
    '青禾',
  )
  assert.equal(
    resolveAiDisplayName({ target: bot, targetName: '发布简报', catalog }),
    '发布简报',
  )
  assert.equal(
    resolveAiDisplayName({ target: team, targetName: 'Matrix', catalog }),
    'Matrix',
  )
  assert.equal(
    resolveAiDisplayName({ target: taskPi, targetName: 'Pi', catalog }),
    'Pi',
  )
  assert.equal(
    resolveAiDisplayName({
      target: target({ kind: 'engine', id: 'eng-dsh', name: '', harness: 'DSH' }),
      catalog,
    }),
    'DSH',
  )
  assert.equal(
    resolveAiDisplayName({
      target: cliGo,
      targetName: 'DeepSeek V4.1 Flash',
      modelId: OPENCODE_GO_TARGET_ID,
      catalog,
    }),
    'OpenCode Go',
  )
  assert.equal(
    resolveAiDisplayName({
      target: httpGo,
      targetName: 'DeepSeek V4.1 Flash（Magpie）',
      modelId: httpGo.id,
      catalog,
    }),
    'OpenCode Go',
  )
  assert.equal(
    resolveAiDisplayName({ target: custom, targetName: 'Custom Reasoner', catalog }),
    'Custom Reasoning Mock',
  )
  assert.equal(
    resolveAiDisplayName({ target: demoChat, targetName: '通用对话', catalog }),
    'AI',
  )
  assert.equal(
    resolveAiDisplayName({ targetName: 'DeepSeek V4.1 Flash', authorRef: 'target:model:unknown', catalog }),
    'AI',
  )
  assert.equal(
    resolveAiDisplayName({ authorName: '发布简报', authorRef: 'target:bot:bot-release', catalog }),
    '发布简报',
  )
})
