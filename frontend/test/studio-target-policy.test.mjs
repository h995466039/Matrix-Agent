import assert from 'node:assert/strict'
import test from 'node:test'
import {
  OPENCODE_GO_SOURCE_LABEL,
  OPENCODE_GO_TARGET_ID,
  closedDraftKeys,
  contentDraftKeys,
  describeTargetSource,
  findOpenCodeGoTarget,
  isDirectOpenCodeGoTarget,
  isOpenCodeGoTarget,
  lastConversationTarget,
  pickPreferredTarget,
  resolveTargetSelection,
  restoredConversationProjectIds,
  restoredConversationTurn,
} from '../src/studio/conversation/targetPolicy.ts'

const GO_MODEL_ID = OPENCODE_GO_TARGET_ID

const modelDescriptor = (id, name, extra = {}) => ({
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

function makeTarget(overrides) {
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

const goTarget = makeTarget({
  kind: 'model',
  id: GO_MODEL_ID,
  name: 'DeepSeek V4.1 Flash',
  bio: 'OpenCode Go',
  defaultModelId: GO_MODEL_ID,
  models: [modelDescriptor(GO_MODEL_ID, 'DeepSeek V4.1 Flash')],
})

const demoModel = makeTarget({
  kind: 'model',
  id: 'mdl-vision',
  name: '图文对话',
  bio: 'fixture',
  defaultModelId: 'mdl-chat',
  models: [
    modelDescriptor('mdl-chat', '通用对话'),
    modelDescriptor('mdl-vision', '图文对话'),
  ],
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
  },
  'mdl-vision': {
    id: 'mdl-vision',
    name: '图文对话',
    provider: 'fixture',
    providerId: 'fixture',
    code: 'fixture-vision',
    enabled: true,
    demo: true,
  },
  [GO_MODEL_ID]: {
    id: GO_MODEL_ID,
    name: 'DeepSeek V4.1 Flash',
    provider: 'OpenCode Go',
    providerId: 'opencode-go',
    code: 'deepseek-v4.1-flash',
    enabled: true,
    source: 'opencode-go',
    remoteModel: 'deepseek-v4.1-flash',
  },
}

const goBot = makeTarget({
  kind: 'bot',
  id: 'bot-qinglan',
  name: '试约青岚',
  bio: '角色：青岚回执',
  routes: ['reply'],
  defaultModelId: GO_MODEL_ID,
  models: [modelDescriptor(GO_MODEL_ID, 'DeepSeek V4.1 Flash')],
})

const matrixTarget = makeTarget({
  kind: 'team',
  id: 'matrix',
  name: 'Matrix',
  bio: '协调员：普通回复提供分工建议，任务路线协调多仓工程',
  routes: ['reply', 'task'],
  models: [],
  defaultModelId: null,
})

const piEngine = makeTarget({
  kind: 'engine',
  id: 'eng-pi',
  name: 'Pi',
  bio: '本机编码引擎',
  harness: 'PI',
  routes: ['reply', 'task'],
  defaultModelId: 'mdl-chat',
  models: [modelDescriptor('mdl-chat', '通用对话')],
})

function projectionWithTarget(target, overrides = {}) {
  return {
    conversation: { id: 'CNV-1', revision: 1, state: 'active' },
    members: [],
    items: [
      {
        id: 'ITM-1',
        conversationId: 'CNV-1',
        seq: 1,
        kind: 'message',
        sourceType: 'studio_user',
        sourceKey: 'item:1',
        authorRef: 'user:local',
        body: 'hello',
        payload: {
          turnId: 'TURN-1',
          route: overrides.route ?? 'reply',
          intent: 'ask',
          target: { kind: target.kind, id: target.id, version: target.version },
          targetName: target.name,
          modelId: overrides.modelId ?? null,
        },
        itemRevision: 1,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ],
    ...overrides.projection,
  }
}

test('OpenCode Go direct model identity is separate from custom Bots bound to the same model', () => {
  assert.equal(isDirectOpenCodeGoTarget(goTarget, fixtureCatalog), true)
  assert.equal(isOpenCodeGoTarget(goTarget, fixtureCatalog), true)
  assert.equal(isDirectOpenCodeGoTarget(goBot, fixtureCatalog), false)
  assert.equal(isOpenCodeGoTarget(goBot, fixtureCatalog), false)

  const found = findOpenCodeGoTarget([goBot, demoModel, goTarget], fixtureCatalog)
  assert.equal(found?.kind, 'model')
  assert.equal(found?.id, GO_MODEL_ID)

  // A Bot bound to OpenCode Go must not masquerade as the one-click direct Go
  // target, especially when the real direct model is disabled/absent.
  assert.equal(findOpenCodeGoTarget([goBot, demoModel], fixtureCatalog), null)

  const botSource = describeTargetSource(goBot, fixtureCatalog)
  assert.equal(botSource.isDemo, false)
  assert.equal(botSource.isReal, true)
  assert.equal(botSource.isOpenCodeGo, true)
  assert.equal(botSource.label, OPENCODE_GO_SOURCE_LABEL)
  assert.equal(botSource.modelName, 'DeepSeek V4.1 Flash')
  assert.match(botSource.detail, /试约青岚/)
  assert.equal(botSource.label.includes('试约青岚'), false)

  const disabledCatalog = {
    ...fixtureCatalog,
    [GO_MODEL_ID]: { ...fixtureCatalog[GO_MODEL_ID], enabled: false },
  }
  assert.equal(findOpenCodeGoTarget([goTarget, goBot], disabledCatalog), null)
  assert.equal(pickPreferredTarget([goTarget, goBot, demoModel], fixtureCatalog)?.id, 'mdl-vision')
})

test('Matrix /team and Pi/DSH task routes are never labelled demo; fixture replies still are', () => {
  const matrixUnknown = describeTargetSource(matrixTarget, fixtureCatalog)
  assert.equal(matrixUnknown.isDemo, false)
  assert.equal(matrixUnknown.isReal, true)
  assert.notEqual(matrixUnknown.shortLabel, '离线')

  const matrixTask = describeTargetSource(matrixTarget, fixtureCatalog, null, 'task')
  assert.equal(matrixTask.isDemo, false)
  assert.equal(matrixTask.isReal, true)
  assert.equal(matrixTask.isTaskTool, true)
  assert.equal(matrixTask.shortLabel, '工程调度')
  assert.match(matrixTask.label, /工程调度/)

  const matrixReply = describeTargetSource(matrixTarget, fixtureCatalog, null, 'reply')
  assert.equal(matrixReply.isDemo, false)
  assert.equal(matrixReply.isReal, true)
  assert.equal(matrixReply.shortLabel, '协作回复')
  assert.match(matrixReply.label, /协作回复/)
  assert.notEqual(matrixReply.label, matrixTask.label)

  const piTask = describeTargetSource(piEngine, fixtureCatalog, 'mdl-chat', 'task')
  assert.equal(piTask.isDemo, false)
  assert.equal(piTask.isReal, true)
  assert.equal(piTask.shortLabel, '工程引擎')
  assert.match(piTask.label, /PI/)

  const piUnknownRoute = describeTargetSource(piEngine, fixtureCatalog)
  assert.equal(piUnknownRoute.isDemo, false)
  assert.equal(piUnknownRoute.isTaskTool, true)

  // Ordinary reply through the fixture model still truthfully reports demo.
  const fixtureReply = describeTargetSource(piEngine, fixtureCatalog, 'mdl-chat', 'reply')
  assert.equal(fixtureReply.isDemo, true)
  assert.equal(fixtureReply.shortLabel, '离线')

  // Fixture-only model target replies remain demo.
  const demoSource = describeTargetSource(demoModel, fixtureCatalog, null, 'reply')
  assert.equal(demoSource.isDemo, true)
  assert.equal(demoSource.shortLabel, '离线')

  // Task tools are not auto-selected as the default literal model for empty drafts.
  assert.equal(
    pickPreferredTarget([demoModel, matrixTarget, piEngine], fixtureCatalog)?.id,
    'mdl-vision',
  )
})

test('production catalog without a real reply model resolves to onboarding instead of demo or task tools', () => {
  const taskOnlyEngine = makeTarget({
    kind: 'engine',
    id: 'eng-pi',
    name: 'Pi',
    bio: '本机编码引擎（工程任务路线）',
    harness: 'PI',
    routes: ['task'],
    models: [],
    defaultModelId: null,
  })
  const targets = [taskOnlyEngine, matrixTarget, goTarget]
  assert.equal(pickPreferredTarget(targets, fixtureCatalog), null)
  const fresh = resolveTargetSelection({
    targets,
    catalog: fixtureCatalog,
    draft: null,
    projection: null,
    isDraft: true,
  })
  assert.equal(fresh.target, null)
  assert.equal(fresh.source, 'default')
  assert.equal(fresh.unavailable, false)
  const source = describeTargetSource(fresh.target, fixtureCatalog, null, 'reply')
  assert.equal(source.isDemo, false)
  assert.equal(source.isReal, false)
  assert.equal(source.shortLabel, '未选择')
})

test('real provider names and catalog-loading user models are never mislabelled as offline templates', () => {
  const realCatalog = {
    'mdl-provider-named-demo': {
      id: 'mdl-provider-named-demo',
      name: 'Production Reasoner',
      provider: 'Mock 演示供应商',
      providerId: 'PV-PRODUCTION',
      code: 'production-reasoner',
      enabled: true,
      demo: false,
      source: 'provider',
    },
  }
  const namedDemoTarget = makeTarget({
    kind: 'model',
    id: 'mdl-provider-named-demo',
    name: 'Production Reasoner',
    bio: '自定义模型 · Mock 演示供应商 · production-reasoner',
    defaultModelId: 'mdl-provider-named-demo',
    models: [modelDescriptor('mdl-provider-named-demo', 'Production Reasoner')],
  })
  const namedSource = describeTargetSource(namedDemoTarget, realCatalog, null, 'reply')
  assert.equal(namedSource.isDemo, false)
  assert.equal(namedSource.isReal, true)
  assert.equal(namedSource.shortLabel, 'API')
  assert.match(namedSource.label, /API/)

  const loadingTarget = makeTarget({
    kind: 'model',
    id: 'mdl-user-model',
    name: 'User Model',
    bio: '自定义模型 · User API · user-model',
    defaultModelId: 'mdl-user-model',
    models: [modelDescriptor('mdl-user-model', 'User Model')],
  })
  const loadingSource = describeTargetSource(loadingTarget, {}, null, 'reply')
  assert.equal(loadingSource.isDemo, false)
  assert.equal(loadingSource.isReal, true)
  assert.equal(loadingSource.shortLabel, 'API')
  assert.equal(loadingSource.label, 'API · User API')
})

test('conversation restores its own last explicit target while explicit draft wins', () => {
  const projection = projectionWithTarget(goTarget, { modelId: GO_MODEL_ID })
  const restored = resolveTargetSelection({
    targets: [demoModel, goTarget],
    catalog: fixtureCatalog,
    draft: null,
    projection,
    isDraft: false,
  })
  assert.equal(restored.target?.id, GO_MODEL_ID)
  assert.equal(restored.source, 'conversation')
  assert.equal(restored.unavailable, false)

  const explicitDraft = resolveTargetSelection({
    targets: [demoModel, goTarget],
    catalog: fixtureCatalog,
    draft: { targetKey: `model:${GO_MODEL_ID}:1` },
    projection: projectionWithTarget(demoModel),
    isDraft: false,
  })
  assert.equal(explicitDraft.target?.id, GO_MODEL_ID)
  assert.equal(explicitDraft.source, 'draft')

  // Another conversation's projection never leaks its target into a fresh draft.
  const otherConversation = resolveTargetSelection({
    targets: [demoModel, goTarget],
    catalog: fixtureCatalog,
    draft: null,
    projection: projectionWithTarget(demoModel),
    isDraft: false,
  })
  assert.equal(otherConversation.target?.id, 'mdl-vision')
  assert.equal(otherConversation.source, 'conversation')

  const freshDraft = resolveTargetSelection({
    targets: [demoModel, goTarget],
    catalog: fixtureCatalog,
    draft: null,
    projection,
    isDraft: true,
  })
  assert.equal(freshDraft.target?.id, 'mdl-vision')
  assert.equal(freshDraft.source, 'default')
})

test('custom Bot target identity survives conversation reload and resolution by kind/id', () => {
  const projection = projectionWithTarget(goBot, { modelId: GO_MODEL_ID })
  const resolved = resolveTargetSelection({
    targets: [demoModel, goTarget, goBot],
    catalog: fixtureCatalog,
    draft: null,
    projection,
    isDraft: false,
  })
  assert.equal(resolved.target?.kind, 'bot')
  assert.equal(resolved.target?.id, 'bot-qinglan')
  assert.equal(resolved.target?.name, '试约青岚')
  assert.equal(resolved.source, 'conversation')

  const source = describeTargetSource(resolved.target, fixtureCatalog, GO_MODEL_ID)
  assert.equal(source.isOpenCodeGo, true)
  assert.match(source.detail, /试约青岚/)
})

test('disabled or missing target prompts clearly and never silently falls back to demo', () => {
  // Draft explicitly bound to Go after Go is disabled (target absent).
  const draftUnavailable = resolveTargetSelection({
    targets: [demoModel],
    catalog: {
      ...fixtureCatalog,
      [GO_MODEL_ID]: { ...fixtureCatalog[GO_MODEL_ID], enabled: false },
    },
    draft: { targetKey: `model:${GO_MODEL_ID}:1` },
    projection: null,
    isDraft: true,
  })
  assert.equal(draftUnavailable.target, null)
  assert.equal(draftUnavailable.unavailable, true)
  assert.equal(draftUnavailable.source, 'draft')
  assert.match(draftUnavailable.unavailableReason, /DeepSeek V4\.1 Flash/)
  assert.match(draftUnavailable.unavailableReason, /停用或不可用/)

  // Conversation whose last turn used Go after the model is disabled.
  const conversationUnavailable = resolveTargetSelection({
    targets: [demoModel, goBot],
    catalog: fixtureCatalog,
    draft: null,
    projection: projectionWithTarget(goTarget, { modelId: GO_MODEL_ID }),
    isDraft: false,
  })
  assert.equal(conversationUnavailable.target, null)
  assert.equal(conversationUnavailable.unavailable, true)
  assert.equal(conversationUnavailable.source, 'conversation')
  assert.match(conversationUnavailable.unavailableReason, /停用或不可用/)

  // Target key matching by kind/id tolerates version bump when still available.
  const versionBumped = resolveTargetSelection({
    targets: [{ ...goTarget, version: 2 }, demoModel],
    catalog: fixtureCatalog,
    draft: { targetKey: `model:${GO_MODEL_ID}:1` },
    projection: null,
    isDraft: true,
  })
  assert.equal(versionBumped.unavailable, false)
  assert.equal(versionBumped.target?.version, 2)
})

test('content draft tabs are discoverable for restore without touching conversation drafts', () => {
  const drafts = {
    'draft:d-live': { body: 'FRESH-DRAFT-7C2E', targetKey: null, attachments: [] },
    'draft:d-empty': { body: '   ', targetKey: null, attachments: [] },
    'CNV-1': { body: 'conversation draft', targetKey: null, attachments: [] },
  }
  assert.deepEqual(contentDraftKeys(drafts), ['draft:d-live'])
})

test('closed draft tabs sort newest closed first and skip open, empty and conversation entries', () => {
  const drafts = {
    'draft:d-old': { body: 'old', closedAt: 100, attachments: [] },
    'draft:d-attach': { body: '   ', closedAt: 300, attachments: [{ id: 'att-1' }] },
    'draft:d-open': { body: 'open', attachments: [] },
    'draft:d-empty': { body: ' ', closedAt: 200, attachments: [] },
    'CNV-1': { body: 'conversation', closedAt: 999, attachments: [] },
  }
  assert.deepEqual(closedDraftKeys(drafts), ['draft:d-attach', 'draft:d-old'])
})

function engineeringTaskProjection({
  target = { kind: 'engine', id: 'eng-pi', version: 1 },
  targetName = 'Pi',
  intent = 'inspect',
  requestedAction = 'investigate',
  studioProjectIds = ['PRJ-A'],
  members = ['PRJ-A', 'PRJ-B'],
  modelId = 'mdl-chat',
} = {}) {
  const projectField = studioProjectIds === null ? undefined : studioProjectIds
  return {
    conversation: { id: 'CNV-GCMS1L', revision: 2, state: 'active' },
    members: members.map((projectId, index) => ({
      id: `MEM-${index + 1}`,
      conversationId: 'CNV-GCMS1L',
      projectId,
      projectCode: projectId,
      state: 'active',
    })),
    items: [
      {
        id: 'ITM-USER-1',
        conversationId: 'CNV-GCMS1L',
        seq: 2,
        kind: 'message',
        sourceType: 'user_input',
        sourceKey: 'item:2',
        authorRef: 'user',
        body: '请只读检查 TRIALA',
        payload: {
          inputId: 'INP-09ZFBG',
          clientId: 'studio-client-probe',
          authorName: '你',
          recipient: { mode: 'member', memberId: 'MEM-1' },
          requestedAction,
          requestedTiming: 'auto',
          effectiveTiming: 'immediate',
          status: 'applied',
          revision: 5,
          attachmentIds: [],
          contextRefs: [],
          studio: {
            turnId: 'TURN-184HQK',
            target,
            targetName,
            modelId,
            intent,
            ...(projectField === undefined ? {} : { projectIds: projectField }),
            context: { mode: 'thread' },
            refs: [],
          },
          attemptId: 'ATT-TM0ZZD',
        },
        itemRevision: 1,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ],
  }
}

const piEngineTarget = makeTarget({
  kind: 'engine',
  id: 'eng-pi',
  name: 'Pi',
  bio: '本机编码引擎',
  harness: 'PI',
  routes: ['reply', 'task'],
  defaultModelId: 'mdl-chat',
  models: [modelDescriptor('mdl-chat', '通用对话')],
})

const dshEngineTarget = makeTarget({
  kind: 'engine',
  id: 'eng-dsh',
  name: 'DSH',
  bio: '本机编码引擎',
  harness: 'DSH',
  routes: ['reply', 'task'],
  defaultModelId: 'mdl-chat',
  models: [modelDescriptor('mdl-chat', '通用对话')],
})

test('real engineering user_input.payload.studio restores PI/DSH target, task route, intent and valid project scope', () => {
  // Actual release04 projection shape: payload.studio holds target/intent/projectIds
  // while payload has no top-level target/route/projectIds.
  const piProjection = engineeringTaskProjection()
  const piTurn = restoredConversationTurn(piProjection)
  assert.equal(piTurn.targetKey, 'engine:eng-pi:1')
  assert.equal(piTurn.kind, 'engine')
  assert.equal(piTurn.id, 'eng-pi')
  assert.equal(piTurn.modelId, 'mdl-chat')
  assert.equal(piTurn.route, 'task')
  assert.equal(piTurn.intent, 'inspect')
  assert.deepEqual(piTurn.projectIds, ['PRJ-A'])
  assert.equal(piTurn.projectScopeKnown, true)

  const piResolution = resolveTargetSelection({
    targets: [demoModel, piEngineTarget],
    catalog: fixtureCatalog,
    draft: null,
    projection: piProjection,
    isDraft: false,
  })
  assert.equal(piResolution.target?.kind, 'engine')
  assert.equal(piResolution.target?.id, 'eng-pi')
  assert.equal(piResolution.source, 'conversation')
  const piTaskSource = describeTargetSource(
    piResolution.target,
    fixtureCatalog,
    piTurn.modelId,
    piTurn.route,
  )
  assert.equal(piTaskSource.isDemo, false)
  assert.equal(piTaskSource.isReal, true)
  assert.equal(piTaskSource.isTaskTool, true)
  assert.equal(piTaskSource.shortLabel, '工程引擎')
  assert.match(piTaskSource.label, /PI/)
  // Same engine on an ordinary fixture reply route keeps honest demo semantics.
  const piReplySource = describeTargetSource(
    piResolution.target,
    fixtureCatalog,
    'mdl-chat',
    'reply',
  )
  assert.equal(piReplySource.isDemo, true)
  assert.equal(piReplySource.isReal, false)
  assert.equal(piReplySource.taskToolReplyDemo, true)
  assert.equal(piReplySource.shortLabel, '离线')
  assert.equal(piReplySource.label, 'Pi · 切换到工程任务以使用引擎')
  assert.match(piReplySource.detail, /不会调用 PI 引擎/)

  const dshProjection = engineeringTaskProjection({
    target: { kind: 'engine', id: 'eng-dsh', version: 1 },
    targetName: 'DSH',
    intent: 'auto',
    requestedAction: 'modify',
  })
  const dshTurn = restoredConversationTurn(dshProjection)
  assert.equal(dshTurn.targetKey, 'engine:eng-dsh:1')
  assert.equal(dshTurn.route, 'task')
  assert.equal(dshTurn.intent, 'auto')
  assert.deepEqual(dshTurn.projectIds, ['PRJ-A'])
  const dshResolution = resolveTargetSelection({
    targets: [demoModel, dshEngineTarget],
    catalog: fixtureCatalog,
    draft: null,
    projection: dshProjection,
    isDraft: false,
  })
  assert.equal(dshResolution.target?.id, 'eng-dsh')
  const dshTaskSource = describeTargetSource(
    dshResolution.target,
    fixtureCatalog,
    dshTurn.modelId,
    dshTurn.route,
  )
  assert.equal(dshTaskSource.isDemo, false)
  assert.equal(dshTaskSource.isTaskTool, true)
  assert.match(dshTaskSource.label, /DSH/)
})

test('engineering task scope keeps explicit empty and unknown distinct and filters stale members without escalation', () => {
  // Space binding added PRJ-B as member, but last task scope was explicitly [PRJ-A].
  const scoped = engineeringTaskProjection({
    studioProjectIds: ['PRJ-A', 'PRJ-REMOVED'],
    members: ['PRJ-A', 'PRJ-B'],
  })
  const scopedTurn = restoredConversationTurn(scoped)
  assert.deepEqual(scopedTurn.projectIds, ['PRJ-A'])
  assert.equal(scopedTurn.projectScopeKnown, true)

  // Project no longer a member -> filtered out, never re-expanded to remaining members.
  const revoked = engineeringTaskProjection({
    studioProjectIds: ['PRJ-REMOVED'],
    members: ['PRJ-A', 'PRJ-B'],
  })
  const revokedTurn = restoredConversationTurn(revoked)
  assert.deepEqual(revokedTurn.projectIds, [])
  assert.equal(revokedTurn.projectScopeKnown, true)

  // Explicit empty scope remains known empty, not full membership.
  const explicitEmpty = engineeringTaskProjection({
    studioProjectIds: [],
    members: ['PRJ-A', 'PRJ-B'],
  })
  const emptyTurn = restoredConversationTurn(explicitEmpty)
  assert.deepEqual(emptyTurn.projectIds, [])
  assert.equal(emptyTurn.projectScopeKnown, true)

  // Missing studio.projectIds stays unknown so UI requires confirmation.
  const unknown = engineeringTaskProjection({ studioProjectIds: null })
  const unknownTurn = restoredConversationTurn(unknown)
  assert.deepEqual(unknownTurn.projectIds, [])
  assert.equal(unknownTurn.projectScopeKnown, false)
})

test('conversation turn project scope restores explicit valid members only and never expands to all members', () => {
  const projection = projectionWithTarget(demoModel)
  const payload = projection.items[0].payload
  payload.projectIds = ['P-A', 'P-REMOVED']
  const ref = lastConversationTarget(projection)
  assert.deepEqual(ref?.projectIds, ['P-A', 'P-REMOVED'])
  assert.deepEqual(
    restoredConversationProjectIds(ref, [{ projectId: 'P-A' }, { projectId: 'P-B' }]),
    { projectIds: ['P-A'], known: true },
  )

  // Explicit empty turn scope stays an explicit empty scope, not full membership.
  payload.projectIds = []
  assert.deepEqual(
    restoredConversationProjectIds(lastConversationTarget(projection), [
      { projectId: 'P-A' },
      { projectId: 'P-B' },
    ]),
    { projectIds: [], known: true },
  )

  // Missing historical scope remains unknown so the UI can require confirmation.
  delete payload.projectIds
  assert.equal(lastConversationTarget(projection)?.projectIds, null)
  assert.deepEqual(
    restoredConversationProjectIds(lastConversationTarget(projection), [{ projectId: 'P-A' }]),
    { projectIds: [], known: false },
  )
})
