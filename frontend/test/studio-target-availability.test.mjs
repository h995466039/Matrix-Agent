import assert from 'node:assert/strict'
import test from 'node:test'
import {
  describeTargetSource,
  resolveTargetSelection,
  targetAvailabilityInfo,
  targetRouteSummary,
} from '../src/studio/conversation/targetPolicy.ts'
import { isTargetTaskBlocked, isTargetTaskCapable } from '../src/studio/types.ts'

const modelDescriptor = (id, name) => ({
  id,
  version: 1,
  name,
  routes: ['reply'],
  stream: 'token',
  canAbort: true,
  mimeTypes: [],
  maxBytes: 0,
  contextWindow: 131072,
})

const fixtureCatalog = {
  'mdl-chat': {
    id: 'mdl-chat',
    name: '通用对话',
    provider: 'fixture',
    providerId: 'fixture',
    code: 'fixture-chat',
    enabled: true,
    demo: true,
    source: 'fixture',
  },
  'real-chat': {
    id: 'real-chat',
    name: '真实模型',
    provider: '自建 HTTP 供应商',
    providerId: 'provider-custom',
    code: 'real-chat',
    enabled: true,
    demo: false,
    source: 'provider',
  },
}

function makeEngineTarget(availability, models = [modelDescriptor('mdl-chat', '通用对话')]) {
  return {
    kind: 'engine',
    id: 'eng-dsh',
    version: 1,
    name: 'DSH',
    bio: '本机编码引擎',
    harness: 'DSH',
    routes: ['reply', 'task'],
    reason: null,
    defaultModelId: models[0]?.id ?? null,
    models,
    bindings: [],
    ...(availability ? { availability } : {}),
  }
}

const unavailableEngine = makeEngineTarget({
  state: 'unavailable',
  reason: 'spawn dsh ENOENT',
  checkedAt: '2026-12-24T05:00:00.000Z',
  source: 'backend_probe',
})
const unknownEngine = makeEngineTarget({
  state: 'unknown',
  reason: null,
  checkedAt: null,
  source: 'backend_probe',
})
const availableEngine = makeEngineTarget({
  state: 'available',
  reason: null,
  checkedAt: '2026-12-24T05:00:00.000Z',
  source: 'backend_probe',
})

test('explicit unavailable engine blocks task but preserves reply true source', () => {
  assert.equal(isTargetTaskCapable(unavailableEngine), true, 'raw route declaration stays intact')
  assert.equal(isTargetTaskBlocked(unavailableEngine), true)
  assert.equal(targetAvailabilityInfo(unavailableEngine).unavailable, true)
  assert.match(targetAvailabilityInfo(unavailableEngine).detail, /工程任务路线已阻止/)
  assert.match(targetAvailabilityInfo(unavailableEngine).detail, /回复路线仍按实际模型来源显示/)

  const pickerSource = describeTargetSource(unavailableEngine, fixtureCatalog)
  assert.equal(pickerSource.unavailable, true)
  assert.equal(pickerSource.isTaskTool, false)
  assert.match(pickerSource.label, /未检测到本机 DSH CLI/)
  assert.match(pickerSource.label, /工程任务不可用/)

  const taskSource = describeTargetSource(unavailableEngine, fixtureCatalog, null, 'task')
  assert.equal(taskSource.unavailable, true)
  assert.equal(taskSource.isTaskTool, false)
  assert.match(taskSource.label, /工程任务不可用/)

  // Reply route keeps the real/demo source instead of being rewritten to unavailable.
  const fixtureReply = describeTargetSource(unavailableEngine, fixtureCatalog, null, 'reply')
  assert.equal(fixtureReply.unavailable, undefined)
  assert.equal(fixtureReply.isDemo, true)
  assert.equal(fixtureReply.label, '演示模式 · 本地离线回复')

  const realEngine = makeEngineTarget(
    unavailableEngine.availability,
    [modelDescriptor('real-chat', '真实模型')],
  )
  const realReply = describeTargetSource(realEngine, fixtureCatalog, null, 'reply')
  assert.equal(realReply.unavailable, undefined)
  assert.equal(realReply.isDemo, false)
  assert.equal(realReply.isReal, true)
  assert.equal(realReply.provider, '自建 HTTP 供应商')
  assert.equal(realReply.label, '真实模型 · 自建 HTTP 供应商')

  assert.equal(targetRouteSummary(unavailableEngine), '回复（工程任务不可用）')
})

test('unknown and available engine states never block task or mark unavailable', () => {
  for (const [label, target] of [
    ['unknown', unknownEngine],
    ['available', availableEngine],
  ]) {
    assert.equal(isTargetTaskBlocked(target), false, `${label} is not blocked`)
    assert.equal(targetAvailabilityInfo(target).unavailable, false, `${label} has no block info`)
    const picker = describeTargetSource(target, fixtureCatalog)
    assert.equal(picker.unavailable, undefined, `${label} picker is not marked unavailable`)
    assert.equal(picker.isTaskTool, true, `${label} keeps task capability`)
    const task = describeTargetSource(target, fixtureCatalog, null, 'task')
    assert.equal(task.unavailable, undefined, `${label} task source is not unavailable`)
    assert.equal(task.isTaskTool, true)
    assert.equal(targetRouteSummary(target), '回复 / 工程任务')
  }
})

test('old task draft keeps its target and task intent when engine becomes unavailable', () => {
  const demoModel = {
    kind: 'model',
    id: 'mdl-vision',
    version: 1,
    name: '图文对话',
    bio: 'fixture',
    harness: null,
    routes: ['reply'],
    reason: null,
    defaultModelId: 'mdl-chat',
    models: [modelDescriptor('mdl-chat', '通用对话')],
    bindings: [],
  }
  // Existing draft/conversation must not silently fall back to a demo model.
  const draftResolution = resolveTargetSelection({
    targets: [unavailableEngine, demoModel],
    catalog: fixtureCatalog,
    draft: { targetKey: 'engine:eng-dsh:1' },
    projection: null,
    isDraft: true,
  })
  assert.equal(draftResolution.unavailable, false)
  assert.equal(draftResolution.target?.id, 'eng-dsh')
  assert.equal(draftResolution.target?.kind, 'engine')
  assert.equal(draftResolution.source, 'draft')

  const conversationResolution = resolveTargetSelection({
    targets: [unavailableEngine, demoModel],
    catalog: fixtureCatalog,
    draft: null,
    projection: {
      conversation: { id: 'CNV-OLD', revision: 3, state: 'active' },
      members: [],
      items: [
        {
          id: 'ITM-OLD',
          conversationId: 'CNV-OLD',
          seq: 1,
          kind: 'message',
          sourceType: 'studio_user',
          sourceKey: 'item:1',
          authorRef: 'user:local',
          body: 'run task',
          payload: {
            route: 'task',
            intent: 'inspect',
            target: { kind: 'engine', id: 'eng-dsh', version: 1 },
            targetName: 'DSH',
            modelId: 'mdl-chat',
          },
          itemRevision: 1,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    },
    isDraft: false,
  })
  assert.equal(conversationResolution.unavailable, false)
  assert.equal(conversationResolution.target?.id, 'eng-dsh')
  assert.equal(conversationResolution.source, 'conversation')
})
