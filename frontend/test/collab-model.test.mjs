import assert from 'node:assert/strict'
import test from 'node:test'
import {
  appendContextRefs,
  applyMemberQuestion,
  askTargetForNode,
  askTargetLabel,
  blockerText,
  buildCollabModel,
  collabHash,
  collabStatusLabel,
  collaborationActivitySummary,
  contextRefDisplayLabel,
  defaultCollabRoute,
  emptyCollabDraft,
  evidenceHeadline,
  findCollabNode,
  moveListSelection,
  needsRecipientConfirm,
  parseCollabDraft,
  parseCollabRoute,
  parseUnifiedDiff,
  readCollabDraft,
  readStoredCollabView,
  removeContextRefAt,
  revalidateDraftAttachments,
  revalidateDraftRefs,
  serializeCollabDraft,
  writeCollabDraft,
  writeStoredCollabView,
} from '../src/features/conversations/collabModel.ts'

function makeMember(id, projectId, projectCode, overrides = {}) {
  return {
    id,
    conversationId: 'CNV-1',
    projectId,
    projectCode,
    projectName: `${projectCode} project`,
    customAgentId: null,
    displayName: projectCode === 'WEB' ? 'Web' : projectCode,
    roleLabel: projectCode,
    state: 'active',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }
}

function makeAttempt(id, memberId, projectId, overrides = {}) {
  return {
    id,
    runId: `RUN-${id}`,
    attemptNo: 1,
    conversationId: 'CNV-1',
    memberId,
    projectId,
    bindingId: 'BND-1',
    harness: 'PI',
    protocol: 'pi-rpc-jsonl',
    engineVersion: '1.8.0',
    configSnapshot: {},
    worktree: '',
    baseCommit: '',
    headCommit: null,
    outcome: 'pending',
    recoveryState: 'none',
    recoveryReviewState: 'none',
    recoveryRevision: 0,
    leaseOwner: null,
    leaseUntil: null,
    generation: 1,
    pid: null,
    startedAt: '2026-01-01T00:00:00.000Z',
    endedAt: null,
    lastHeartbeatAt: null,
    progressAt: null,
    lastOutputAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }
}

function makeStep(id, projectId, projectCode, overrides = {}) {
  return {
    id,
    projectId,
    projectCode,
    title: `Step ${id}`,
    description: '',
    acceptance: [],
    orderIndex: 0,
    state: 'pending',
    ...overrides,
  }
}

function makeItem(id, seq, overrides = {}) {
  return {
    id,
    conversationId: 'CNV-1',
    seq,
    kind: 'activity',
    sourceType: 'test',
    sourceId: null,
    sourceKey: `item:${seq}`,
    authorRef: 'system',
    body: '',
    payload: {},
    itemRevision: 1,
    createdAt: `2026-01-01T00:00:0${Math.min(seq, 9)}.000Z`,
    updatedAt: `2026-01-01T00:00:0${Math.min(seq, 9)}.000Z`,
    ...overrides,
  }
}

function makeView(overrides = {}) {
  return {
    conversation: {
      id: 'CNV-1',
      code: 'CNV-1',
      title: '协作测试',
      titleEn: 'Collaboration test',
      spaceId: null,
      primaryProjectId: 'P1',
      kind: 'team',
      state: 'active',
      revision: 1,
      activeMissionId: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      archivedAt: null,
      canceledAt: null,
    },
    members: [makeMember('M1', 'P1', 'WEB')],
    plan: null,
    phase: 'execute',
    phaseLabel: '执行',
    phaseLabelEn: 'Execute',
    inputs: [],
    activeHoldId: null,
    dispatchControl: null,
    attempts: [],
    activeAttemptIds: [],
    bindings: [],
    items: [],
    itemHighWater: 0,
    itemsHasMore: false,
    missions: [],
    attachments: [],
    recovery: [],
    unreadBoundary: 0,
    readAnchor: null,
    capabilities: { canEdit: true, canSend: true, canStop: true, canPause: true, canResume: false, canCancel: true },
    ...overrides,
  }
}

function makePlan(steps, overrides = {}) {
  return {
    id: 'PLAN-1',
    version: 1,
    state: 'authorized',
    summary: '协作计划',
    digest: 'digest-1',
    createdAt: '2026-01-01T00:00:00.000Z',
    authorized: true,
    steps,
    ...overrides,
  }
}

function makeStorage(initial = {}) {
  const values = new Map(Object.entries(initial))
  return {
    getItem(key) {
      return values.has(key) ? values.get(key) : null
    },
    setItem(key, value) {
      values.set(key, String(value))
    },
    removeItem(key) {
      values.delete(key)
    },
    raw(key) {
      return values.get(key) ?? null
    },
  }
}

test('recorded blockedBy is authoritative and preserves reason, source and resolveWhen', () => {
  const view = makeView({
    plan: makePlan([
      makeStep('S1', 'P1', 'WEB', { dependsOn: [], state: 'pending' }),
      makeStep('S2', 'P1', 'WEB', { dependsOn: ['S1'], blockedBy: [] }),
      makeStep('S3', 'P1', 'WEB', {
        dependsOn: ['S1', 'missing'],
        blockedBy: [
          {
            reason: '同仓库同一时刻只运行一个执行步骤',
            sourceId: 'S1',
            resolveWhen: '前一步骤结束后自动解锁',
          },
          {
            reason: '等待显式授权当前计划摘要',
            resolveWhen: '用户授权当前计划后派发',
          },
        ],
      }),
    ]),
  })
  const model = buildCollabModel(view)
  const s2 = findCollabNode(model, 'step:S2')
  assert.ok(s2 && s2.kind === 'step')
  assert.equal(s2.blockedByRecorded, true)
  assert.deepEqual(s2.blockers, [])
  assert.equal(s2.blocked, false)
  assert.equal(s2.status, 'pending')
  assert.ok(s2.dependencyIssues.some((issue) => issue.code === 'upstream_incomplete'))

  const s3 = findCollabNode(model, 'step:S3')
  assert.ok(s3 && s3.kind === 'step')
  assert.equal(s3.blockedByRecorded, true)
  assert.equal(s3.status, 'blocked')
  assert.equal(s3.blocked, true)
  assert.equal(s3.blockers.length, 2)
  assert.equal(s3.blockers.every((blocker) => blocker.code === 'recorded_blocked' && blocker.recorded === true), true)
  assert.equal(s3.blockers[0].sourceId, 'S1')
  assert.equal(s3.blockers[0].sourceTitle, 'Step S1')
  assert.equal(s3.blockers[0].sourceState, 'pending')
  assert.equal(s3.blockers[0].resolveWhen, '前一步骤结束后自动解锁')
  assert.equal(s3.blockers[1].sourceId, null)
  assert.equal(s3.blockers[1].reason, '等待显式授权当前计划摘要')
  assert.ok(s3.dependencyIssues.some((issue) => issue.code === 'unknown_step'))
  assert.equal(s3.dependencyIssues.some((issue) => issue.code === 'upstream_incomplete'), true)

  const rendered = blockerText(s3.blockers[0], 'zh')
  assert.match(rendered, /同仓库同一时刻只运行一个执行步骤/)
  assert.match(rendered, /来源：Step S1 · pending · S1/)
  assert.match(rendered, /解除条件：前一步骤结束后自动解锁/)
  assert.match(blockerText(s3.blockers[1], 'en'), /resolve when: 用户授权当前计划后派发/)
  assert.equal(collabStatusLabel('blocked', 'zh'), '受阻')
})

test('malformed blockedBy is not silently treated as empty', () => {
  const view = makeView({
    plan: makePlan([
      makeStep('S1', 'P1', 'WEB', { dependsOn: [], blockedBy: 'invalid' }),
      makeStep('S2', 'P1', 'WEB', {
        dependsOn: [],
        blockedBy: [null, { reason: '等待显式授权', resolveWhen: '授权后派发' }],
      }),
    ]),
  })
  const model = buildCollabModel(view)
  const s1 = findCollabNode(model, 'step:S1')
  const s2 = findCollabNode(model, 'step:S2')
  assert.ok(s1 && s1.kind === 'step' && s2 && s2.kind === 'step')
  assert.equal(s1.blocked, true)
  assert.equal(s1.blockers[0].code, 'invalid_blocked_by')
  assert.match(blockerText(s1.blockers[0], 'zh'), /格式无效/)
  assert.equal(s2.blockers.some((blocker) => blocker.code === 'invalid_blocked_by'), true)
  assert.equal(s2.blockers.some((blocker) => blocker.code === 'recorded_blocked'), true)
})

test('legacy plans without blockedBy fall back to dependency, cycle and state analysis', () => {
  const view = makeView({
    plan: makePlan([
      makeStep('S0', 'P1', 'WEB', { dependsOn: [], state: 'done' }),
      makeStep('S1', 'P1', 'WEB'),
      makeStep('S2', 'P1', 'WEB', { dependsOn: ['missing'] }),
      makeStep('S3', 'P1', 'WEB', { dependsOn: ['S3'] }),
      makeStep('S4', 'P1', 'WEB', { dependsOn: ['S5'] }),
      makeStep('S5', 'P1', 'WEB', { dependsOn: ['S4'] }),
      makeStep('S6', 'P1', 'WEB', { dependsOn: ['S0'] }),
      makeStep('S7', 'P1', 'WEB', { dependsOn: [], state: 'blocked' }),
    ]),
  })
  const model = buildCollabModel(view)
  const [s0, s1, s2, s3, s4, s5, s6, s7] = model.stepNodes
  assert.ok(s0 && s1 && s2 && s3 && s4 && s5 && s6 && s7)

  assert.equal(s1.dependenciesRecorded, false)
  assert.equal(s1.dependencyInvalid, false)
  assert.equal(s1.blockedByRecorded, false)
  assert.deepEqual(s1.blockers, [])

  assert.equal(s2.blockers[0].code, 'unknown_step')
  assert.equal(s2.blockers[0].sourceId, 'missing')
  assert.equal(s2.blocked, true)

  assert.equal(s3.blockers.some((blocker) => blocker.code === 'self_reference'), true)
  assert.equal(s4.blockers.some((blocker) => blocker.code === 'cycle'), true)
  assert.equal(s5.blockers.some((blocker) => blocker.code === 'cycle'), true)
  assert.match(blockerText(s4.blockers.find((blocker) => blocker.code === 'cycle'), 'zh'), /Step S4 → Step S5 → Step S4/)

  assert.equal(s6.dependencies.length, 1)
  assert.equal(s6.dependencies[0].done, true)
  assert.deepEqual(s6.blockers, [])

  assert.equal(s7.blockers[0].code, 'recorded_blocked')
  assert.equal(s7.blockers[0].recorded, false)
  assert.equal(s7.blockers[0].reason, null)
  assert.match(blockerText(s7.blockers[0], 'zh'), /未记录具体原因/)
  assert.match(blockerText(s7.blockers[0], 'en'), /without a recorded reason/)

  assert.equal(model.counts.steps, 8)
  assert.equal(model.counts.missingDependencies, 1)
  assert.equal(model.counts.blocked, 5)
  assert.equal(model.counts.completedSteps, 1)
  assert.equal(model.counts.edges, 3)
})

test('step nodes expose real access, acceptance, attempt and evidence state without inventing data', () => {
  const m1 = makeMember('M1', 'P1', 'WEB')
  const m2 = makeMember('M2', 'P2', 'PAY')
  const a1 = makeAttempt('ATT-1', 'M1', 'P1', {
    attemptNo: 2,
    outcome: 'pending',
    startedAt: '2026-02-02T00:00:00.000Z',
    createdAt: '2026-02-02T00:00:00.000Z',
  })
  const a0 = makeAttempt('ATT-0', 'M1', 'P1', {
    attemptNo: 1,
    outcome: 'completed',
    startedAt: '2026-02-01T00:00:00.000Z',
    createdAt: '2026-02-01T00:00:00.000Z',
    configSnapshot: { stepId: 'S1' },
  })
  const a3 = makeAttempt('ATT-3', 'M2', 'P2', {
    startedAt: '2026-02-03T00:00:00.000Z',
    createdAt: '2026-02-03T00:00:00.000Z',
    configSnapshot: { stepId: 'S2' },
  })
  const items = [
    makeItem('I0', 0, {
      kind: 'change',
      sourceType: 'attempt_change',
      sourceId: 'ATT-3',
      payload: { stepId: 'S2', files: [{ path: 'src/refund.ts' }] },
      createdAt: '2026-02-03T00:00:00.000Z',
    }),
    makeItem('I1', 1, {
      kind: 'activity',
      sourceType: 'attempt_activity',
      sourceId: 'ATT-1',
      payload: {},
      body: 'reading files',
    }),
    makeItem('I2', 2, {
      kind: 'test',
      sourceType: 'attempt_test',
      sourceId: 'ATT-1',
      payload: { attemptId: 'ATT-1', passed: 2, failed: 0 },
      body: 'all tests passed',
    }),
  ]
  const view = makeView({
    members: [m1, m2],
    attempts: [a0, a3, a1],
    activeAttemptIds: ['ATT-1', 'ATT-3'],
    items,
    plan: makePlan([
      makeStep('S1', 'P1', 'WEB', {
        dependsOn: [],
        access: 'read',
        acceptance: ['测试通过', '幂等键核对'],
        acceptanceState: 'accepted',
        attemptId: 'ATT-1',
      }),
      makeStep('S2', 'P2', 'PAY', {
        dependsOn: [],
        acceptance: undefined,
        attemptId: 'ATT-404',
      }),
      makeStep('S3', 'P2', 'PAY', {
        dependsOn: [],
        acceptance: [],
      }),
    ]),
  })
  const model = buildCollabModel(view)
  const s1 = findCollabNode(model, 'step:S1')
  const s2 = findCollabNode(model, 'step:S2')
  const s3 = findCollabNode(model, 'step:S3')
  assert.ok(s1 && s1.kind === 'step' && s2 && s2.kind === 'step' && s3 && s3.kind === 'step')

  assert.equal(s1.access, 'read')
  assert.equal(s1.accessRecorded, true)
  assert.deepEqual(s1.acceptance, ['测试通过', '幂等键核对'])
  assert.equal(s1.acceptanceRecorded, true)
  assert.equal(s1.acceptanceState, 'accepted')
  assert.equal(s1.acceptanceStateRecorded, true)
  assert.equal(s1.attemptId, 'ATT-1')
  assert.equal(s1.attemptMissing, false)
  assert.equal(s1.latestAttempt?.id, 'ATT-1')
  assert.deepEqual(s1.attempts.map((attempt) => attempt.id), ['ATT-1', 'ATT-0'])
  assert.deepEqual(s1.evidence.map((entry) => entry.itemId), ['I2', 'I1'])
  assert.equal(s1.latestActivity?.kind, 'test')
  assert.match(evidenceHeadline(s1.evidence[0], 'zh'), /测试 · 2 通过 \/ 0 失败/)

  assert.equal(s2.access, null)
  assert.equal(s2.accessRecorded, false)
  assert.equal(s2.acceptanceRecorded, false)
  assert.equal(s2.acceptanceState, null)
  assert.equal(s2.acceptanceStateRecorded, false)
  assert.equal(s2.attemptId, 'ATT-404')
  assert.equal(s2.attemptMissing, true)
  assert.equal(s2.latestAttempt?.id, 'ATT-3')
  assert.deepEqual(s2.evidence.map((entry) => entry.itemId), ['I0'])

  assert.equal(s3.access, null)
  assert.equal(s3.accessRecorded, false)
  assert.deepEqual(s3.acceptance, [])
  assert.equal(s3.acceptanceRecorded, true)
  assert.equal(s3.acceptanceStateRecorded, false)
  assert.equal(s3.attemptId, null)
  assert.equal(s3.attemptMissing, false)

  const m1Node = findCollabNode(model, 'member:M1')
  assert.ok(m1Node && m1Node.kind === 'member')
  assert.deepEqual(m1Node.evidence.map((entry) => entry.itemId), ['I2', 'I1'])
  assert.equal(model.counts.runningAttempts, 2)
})

test('plain-text drafts migrate safely and structured draft validation keeps usable fields', () => {
  const members = [makeMember('M1', 'P1', 'WEB')]
  const storage = makeStorage({ 'relay.v5.draft.CNV-1': '旧版草稿\n第二行' })
  const legacy = readCollabDraft(storage, 'CNV-1', members)
  assert.equal(legacy.draft.body, '旧版草稿\n第二行')
  assert.deepEqual(legacy.warnings, [])
  assert.deepEqual(legacy.draft.recipient, { mode: 'auto' })
  assert.equal(legacy.draft.action, 'ask')
  assert.equal(legacy.draft.timing, 'auto')
  assert.deepEqual(legacy.draft.contextRefs, [])

  const migrated = parseCollabDraft(JSON.stringify({
    version: 1,
    body: '检查退款边界',
    recipient: { mode: 'member', memberId: 'M-OLD' },
    action: 'investigate',
    timing: 'steer',
    contextRefs: [
      { kind: 'file', projectId: 'P1', path: 'src/refund.ts', commit: 'abc123', startLine: 12, label: 'refund.ts' },
      { kind: 'unknown-kind', path: 'ignored' },
      null,
    ],
  }), members)
  assert.equal(migrated.draft.body, '检查退款边界')
  assert.equal(migrated.draft.action, 'investigate')
  assert.equal(migrated.draft.timing, 'steer')
  assert.deepEqual(migrated.draft.recipient, { mode: 'auto' })
  assert.deepEqual(migrated.warnings, ['recipient_reset', 'invalid_context_refs_dropped'])
  assert.equal(migrated.draft.contextRefs.length, 1)
  assert.equal(migrated.draft.contextRefs[0].path, 'src/refund.ts')
  assert.equal(migrated.draft.contextRefs[0].startLine, 12)

  const validRecipient = parseCollabDraft(JSON.stringify({
    version: 1,
    body: '给 Web',
    recipient: { mode: 'member', memberId: 'M1' },
    action: 'modify',
    timing: 'after_turn',
    contextRefs: [],
  }), members)
  assert.deepEqual(validRecipient.draft.recipient, { mode: 'member', memberId: 'M1' })
  assert.equal(validRecipient.draft.action, 'modify')
  assert.equal(validRecipient.draft.timing, 'after_turn')
  assert.deepEqual(validRecipient.warnings, [])

  const malformed = parseCollabDraft('{not-json', members)
  assert.equal(malformed.draft.body, '{not-json')
  assert.deepEqual(malformed.warnings, [])

  const empty = emptyCollabDraft()
  assert.equal(serializeCollabDraft(empty), null)
  writeCollabDraft(storage, 'CNV-1', empty)
  assert.equal(storage.raw('relay.v5.draft.CNV-1'), null)
  const kept = {
    ...empty,
    body: '保留我',
    recipient: { mode: 'member', memberId: 'M1' },
    action: 'ask',
    timing: 'steer',
    contextRefs: [{ kind: 'project', projectId: 'P1', label: 'WEB' }],
  }
  writeCollabDraft(storage, 'CNV-1', kept)
  const restored = readCollabDraft(storage, 'CNV-1', members)
  assert.deepEqual(restored.draft, kept)
})

test('collaboration route, lens and selection recover from URL and storage', () => {
  const stored = makeStorage()
  writeStoredCollabView(stored, 'CNV-1', { lens: 'list', nodeId: 'step:S1' })
  assert.deepEqual(readStoredCollabView(stored, 'CNV-1'), { lens: 'list', nodeId: 'step:S1' })
  stored.setItem('relay.v5.collab.CNV-bad', '{bad')
  assert.equal(readStoredCollabView(stored, 'CNV-bad'), null)

  const storedView = { lens: 'swarm', nodeId: 'member:M1' }
  assert.deepEqual(
    parseCollabRoute('#/conversations/CNV-1', 'CNV-1', storedView),
    {
      surface: 'conversation',
      lens: 'swarm',
      nodeId: 'member:M1',
      nodeInvalid: false,
      replayCursor: null,
      legacyView: null,
    },
  )

  const explicit = parseCollabRoute(
    '#/conversations/CNV-1?surface=collaboration&lens=list&node=step%3AS1&at=42',
    'CNV-1',
    storedView,
  )
  assert.deepEqual(explicit, {
    surface: 'collaboration',
    lens: 'list',
    nodeId: 'step:S1',
    nodeInvalid: false,
    replayCursor: '42',
    legacyView: null,
  })

  assert.equal(parseCollabRoute('#/conversations/CNV-1?view=team', 'CNV-1').lens, 'star')
  assert.deepEqual(
    parseCollabRoute('#/conversations/CNV-1?view=activity', 'CNV-1', storedView),
    {
      surface: 'collaboration',
      lens: 'swarm',
      nodeId: 'member:M1',
      nodeInvalid: false,
      replayCursor: null,
      legacyView: 'activity',
    },
  )
  assert.equal(parseCollabRoute('#/conversations/CNV-1?view=delivery', 'CNV-1').lens, 'list')

  const invalidNode = parseCollabRoute('#/conversations/CNV-1?surface=collaboration&node=', 'CNV-1', storedView)
  assert.equal(invalidNode.nodeId, null)
  assert.equal(invalidNode.nodeInvalid, true)
  const duplicateNode = parseCollabRoute('#/conversations/CNV-1?node=step%3AS1&node=step%3AS2', 'CNV-1')
  assert.equal(duplicateNode.nodeId, null)
  assert.equal(duplicateNode.nodeInvalid, true)
  assert.deepEqual(parseCollabRoute('#/conversations/CNV-1', 'CNV-OTHER', storedView), defaultCollabRoute())

  const roundTrip = collabHash('CNV-1', {
    surface: 'collaboration',
    lens: 'list',
    nodeId: 'step:S1',
    replayCursor: '42',
  })
  assert.equal(roundTrip, '#/conversations/CNV-1?surface=collaboration&lens=list&node=step%3AS1&at=42')
  assert.deepEqual(parseCollabRoute(roundTrip, 'CNV-1'), explicit)
  assert.equal(
    collabHash('CNV-1', { surface: 'conversation', lens: 'list', nodeId: 'step:S1' }),
    '#/conversations/CNV-1',
  )
  assert.equal(
    collabHash('CNV-1', { surface: 'conversation', lens: 'list', nodeId: 'step:S1', replayCursor: '42' }),
    '#/conversations/CNV-1?at=42',
  )
  assert.deepEqual(
    parseCollabRoute('#/conversations/CNV-1?at=42', 'CNV-1', storedView),
    {
      surface: 'conversation',
      lens: 'swarm',
      nodeId: 'member:M1',
      nodeInvalid: false,
      replayCursor: '42',
      legacyView: null,
    },
  )
})

test('asking a node prepares recipient and references without sending or clobbering a draft', () => {
  const m1 = makeMember('M1', 'P1', 'WEB')
  const m2 = makeMember('M2', 'P2', 'PAY')
  const a1 = makeAttempt('ATT-1', 'M1', 'P1', { configSnapshot: { stepId: 'S1' } })
  const a2 = makeAttempt('ATT-2', 'M2', 'P2', { configSnapshot: { stepId: 'S2' } })
  const view = makeView({
    members: [m1, m2],
    attempts: [a1, a2],
    items: [
      makeItem('I1', 1, {
        kind: 'message',
        authorRef: 'member:M1',
        payload: { stepId: 'S1', attemptId: 'ATT-1' },
        body: 'Web 结论',
      }),
      makeItem('I2', 2, {
        kind: 'message',
        authorRef: 'member:M2',
        payload: { stepId: 'S2', attemptId: 'ATT-2' },
        body: 'PAY 结论',
      }),
    ],
    plan: makePlan([
      makeStep('S1', 'P1', 'WEB', { dependsOn: [], attemptId: 'ATT-1' }),
      makeStep('S2', 'P2', 'PAY', { dependsOn: [], attemptId: 'ATT-2' }),
      makeStep('S3', 'P3', 'OPS', { dependsOn: [] }),
    ]),
  })
  const model = buildCollabModel(view)

  const memberTarget = askTargetForNode(findCollabNode(model, 'member:M1'), 'CNV-1', model, 'zh')
  assert.deepEqual(memberTarget.recipient, { mode: 'member', memberId: 'M1' })
  assert.equal(memberTarget.refs[0].kind, 'record')
  assert.equal(memberTarget.refs[0].nodeId, 'member:M1')
  assert.equal(memberTarget.refs[0].attemptId, 'ATT-1')
  assert.equal(memberTarget.refs[0].seq, 1)
  assert.equal(memberTarget.refs[0].label, '关于：WEB · Web')

  const stepTarget = askTargetForNode(findCollabNode(model, 'step:S1'), 'CNV-1', model, 'zh')
  assert.deepEqual(stepTarget.recipient, { mode: 'member', memberId: 'M1' })
  assert.equal(stepTarget.refs[0].nodeId, 'step:S1')
  assert.equal(stepTarget.refs[0].stepId, 'S1')
  assert.equal(stepTarget.refs[0].attemptId, 'ATT-1')
  assert.equal(stepTarget.refs[0].seq, 1)

  const unassignedTarget = askTargetForNode(findCollabNode(model, 'step:S3'), 'CNV-1', model, 'zh')
  assert.deepEqual(unassignedTarget.recipient, { mode: 'coordinator' })
  assert.equal(unassignedTarget.refs[0].stepId, 'S3')
  assert.equal(unassignedTarget.refs[0].projectId, 'P3')

  const payTarget = askTargetForNode(findCollabNode(model, 'step:S2'), 'CNV-1', model, 'en')
  assert.equal(askTargetLabel(memberTarget, model.members, 'zh'), 'WEB')
  assert.equal(askTargetLabel(unassignedTarget, model.members, 'zh'), '协调员')
  assert.equal(askTargetLabel(unassignedTarget, model.members, 'en'), 'Coordinator')

  const emptyDraft = emptyCollabDraft()
  assert.equal(needsRecipientConfirm(emptyDraft, memberTarget), false)
  const prepared = applyMemberQuestion(emptyDraft, memberTarget)
  assert.deepEqual(prepared.recipient, { mode: 'member', memberId: 'M1' })
  assert.equal(prepared.action, 'ask')
  assert.equal(prepared.body, '')
  assert.equal(prepared.contextRefs.length, 1)
  assert.equal(applyMemberQuestion(prepared, memberTarget).contextRefs.length, 1)

  const typedDraft = { ...emptyDraft, body: '请核查退款边界' }
  assert.equal(needsRecipientConfirm(typedDraft, memberTarget), true)
  const askedM1 = applyMemberQuestion(typedDraft, memberTarget)
  assert.equal(askedM1.body, '请核查退款边界')
  assert.deepEqual(askedM1.recipient, { mode: 'member', memberId: 'M1' })
  assert.equal(needsRecipientConfirm(askedM1, memberTarget), false)
  assert.equal(needsRecipientConfirm(askedM1, payTarget), true)
  assert.deepEqual(askedM1.recipient, { mode: 'member', memberId: 'M1' })
  const askedM2 = applyMemberQuestion(askedM1, payTarget)
  assert.deepEqual(askedM2.recipient, { mode: 'member', memberId: 'M2' })
  assert.equal(askedM2.body, '请核查退款边界')
  assert.equal(askedM2.contextRefs.length, 2)
  assert.deepEqual(appendContextRefs(askedM2.contextRefs, payTarget.refs), askedM2.contextRefs)
  assert.equal(contextRefDisplayLabel(askedM2.contextRefs[0], 'zh'), '关于：WEB · Web')
  assert.equal(removeContextRefAt(askedM2.contextRefs, 0).length, 1)

  const kept = revalidateDraftRefs({
    ...askedM1,
    contextRefs: [
      { kind: 'record', projectId: 'P1', nodeId: 'member:M1', attemptId: 'ATT-1' },
      { kind: 'record', projectId: 'P1', stepId: 'S1', nodeId: 'step:S1' },
      { kind: 'project', projectId: 'P1' },
    ],
  }, model)
  assert.deepEqual(kept.warnings, [])
  assert.equal(kept.draft.contextRefs.every((ref) => ref.stale !== true), true)

  const reducedView = {
    ...view,
    members: [m2],
    attempts: [a2],
    items: view.items.filter((item) => item.authorRef !== 'member:M1'),
    plan: makePlan([makeStep('S2', 'P2', 'PAY', { dependsOn: [], attemptId: 'ATT-2' })]),
  }
  const reduced = buildCollabModel(reducedView)
  const stale = revalidateDraftRefs(kept.draft, reduced)
  assert.deepEqual(stale.warnings, ['stale_context_refs'])
  assert.equal(stale.draft.contextRefs.every((ref) => ref.stale === true), true)
})

test('list selection and collaboration summary use the same model counts', () => {
  const view = makeView({
    members: [
      makeMember('M1', 'P1', 'WEB'),
      makeMember('M2', 'P2', 'PAY'),
    ],
    activeAttemptIds: ['ATT-1'],
    plan: makePlan([
      makeStep('S1', 'P1', 'WEB', { dependsOn: [] }),
      makeStep('S2', 'P2', 'PAY', { dependsOn: [] }),
      makeStep('S3', 'P3', 'OPS', { dependsOn: [] }),
    ]),
  })
  const model = buildCollabModel(view)
  assert.deepEqual(model.listNodeIds, ['member:M1', 'step:S1', 'member:M2', 'step:S2', 'step:S3'])
  assert.equal(moveListSelection(model, null, 'down'), 'member:M1')
  assert.equal(moveListSelection(model, 'member:M1', 'down'), 'step:S1')
  assert.equal(moveListSelection(model, 'step:S1', 'end'), 'step:S3')
  assert.equal(moveListSelection(model, 'step:S3', 'up'), 'step:S2')
  assert.equal(moveListSelection(model, 'step:S3', 'home'), 'member:M1')
  assert.equal(collaborationActivitySummary(model, view, 'zh'), '1 路执行中 · 0 个阻塞 · 3 步')
  assert.equal(collaborationActivitySummary(model, view, 'en'), '1 running · 0 blocked · 3 steps')
})

test('coordinator phase and repository selection stay visible before a plan exists', () => {
  const coordinator = {
    id: 'CCS-1',
    phase: 'investigating',
    phaseLabel: '逐仓只读调查',
    phaseLabelEn: 'Read-only investigation',
    state: 'active',
    goalInputId: 'INP-1',
    summary: '只调查 WEB 与 PAY',
    selected: [
      {
        projectId: 'P1',
        projectCode: 'WEB',
        projectName: 'Orders',
        memberId: 'M1',
        focus: '核对幂等键',
        reason: '页面与接口契约都在这里',
        status: 'running',
        inputId: 'INP-2',
        attemptId: 'ATT-2',
        summary: '',
        evidenceSeqs: [],
      },
      {
        projectId: 'P2',
        projectCode: 'PAY',
        projectName: 'Payments',
        memberId: 'M2',
        focus: '核对支付回调',
        reason: '接口同步需要核实消费方',
        status: 'queued',
        inputId: null,
        attemptId: null,
        summary: '',
        evidenceSeqs: [],
      },
    ],
    excluded: [
      {
        projectId: 'P3',
        projectCode: 'OPS',
        projectName: 'Operations',
        reason: '本轮没有运维改动',
      },
    ],
    jobs: [
      {
        id: 'CCJ-1',
        kind: 'investigate',
        state: 'running',
        projectCode: 'WEB',
        focus: '核对幂等键',
        inputId: 'INP-2',
        attemptId: 'ATT-2',
        error: '',
        retryable: false,
        updatedAt: '2026-01-01T00:00:02.000Z',
      },
    ],
    currentJob: {
      id: 'CCJ-1',
      kind: 'investigate',
      state: 'running',
      projectCode: 'WEB',
      focus: '核对幂等键',
      inputId: 'INP-2',
      attemptId: 'ATT-2',
      error: '',
      retryable: false,
      updatedAt: '2026-01-01T00:00:02.000Z',
    },
    reportItemSeq: null,
    planId: null,
    error: '',
  }
  const view = makeView({
    members: [
      makeMember('M1', 'P1', 'WEB'),
      makeMember('M2', 'P2', 'PAY'),
      makeMember('M3', 'P3', 'OPS'),
    ],
    coordinator,
  })
  const model = buildCollabModel(view)
  assert.equal(model.coordinator?.phaseLabel, '逐仓只读调查')
  assert.equal(model.coordinator?.selected.length, 2)
  assert.equal(model.coordinator?.excluded[0].reason, '本轮没有运维改动')
  assert.equal(
    collaborationActivitySummary(model, view, 'zh'),
    '逐仓只读调查 · 已选 2 个仓库 · 尚无计划步骤',
  )
  assert.equal(
    collaborationActivitySummary(model, view, 'en'),
    'Read-only investigation · 2 repositories selected · no plan steps yet',
  )
})

test('diff parsing preserves file, line numbers and stale detection for line references', () => {
  const patch = [
    'diff --git a/src/orders.ts b/src/orders.ts',
    'index 1111111..2222222 100644',
    '--- a/src/orders.ts',
    '+++ b/src/orders.ts',
    '@@ -10,3 +10,4 @@ export function createOrder() {',
    ' const key = input.idempotencyKey',
    '+if (!key) throw new Error("missing key")',
    ' return save(key)',
  ].join('\n')
  const lines = parseUnifiedDiff(patch)
  assert.equal(lines[0].kind, 'file')
  assert.equal(lines[0].path, 'src/orders.ts')
  const hunk = lines.find((line) => line.kind === 'hunk')
  assert.equal(hunk.newLine, 10)
  assert.equal(hunk.lineNumber, 10)
  const added = lines.find((line) => line.kind === 'add')
  assert.equal(added.text, 'if (!key) throw new Error("missing key")')
  assert.equal(added.newLine, 11)
  assert.equal(added.lineNumber, 11)
  const context = lines.find((line) => line.kind === 'context' && line.text.includes('return save'))
  assert.equal(context.newLine, 12)

  const view = makeView({
    plan: makePlan([makeStep('S1', 'P1', 'WEB')]),
    items: [
      makeItem('CHG-1', 1, {
        kind: 'change',
        sourceType: 'attempt_change',
        payload: { projectId: 'P1', commit: 'abc123', patchHash: 'hash-1' },
      }),
    ],
  })
  const model = buildCollabModel(view)
  assert.equal(model.latestChangeByProject.P1.commit, 'abc123')
  assert.equal(model.latestChangeByProject.P1.patchHash, 'hash-1')

  const draft = {
    ...emptyCollabDraft(),
    contextRefs: [{
      kind: 'diff-line',
      projectId: 'P1',
      path: 'src/orders.ts',
      commit: 'abc123',
      startLine: 11,
      endLine: 11,
      patchHash: 'hash-1',
      label: 'src/orders.ts:11',
    }],
  }
  const current = revalidateDraftRefs(draft, model)
  assert.equal(current.draft.contextRefs[0].stale, false)
  assert.deepEqual(current.warnings, [])

  const newerModel = buildCollabModel({
    ...view,
    items: [
      ...view.items,
      makeItem('CHG-2', 2, {
        kind: 'change',
        sourceType: 'attempt_change',
        payload: { projectId: 'P1', commit: 'def456', patchHash: 'hash-2' },
      }),
    ],
  })
  const stale = revalidateDraftRefs(current.draft, newerModel)
  assert.equal(stale.draft.contextRefs[0].stale, true)
  assert.deepEqual(stale.warnings, ['stale_context_refs'])
})

test('attachment draft revalidation keeps ready attachments and drops deleted or missing ids', () => {
  const ready = {
    id: 'ATT-1',
    conversationId: 'CNV-1',
    author: 'user',
    inputId: null,
    itemId: null,
    filename: 'notes.md',
    mime: 'text/markdown',
    sizeBytes: 12,
    checksumSha256: 'abc',
    state: 'ready',
    expiresAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }
  const deleted = { ...ready, id: 'ATT-2', state: 'deleted' }
  const failed = { ...ready, id: 'ATT-3', state: 'failed' }
  const draft = { ...emptyCollabDraft(), attachmentIds: ['ATT-1', 'ATT-2', 'ATT-3', 'ATT-missing'] }
  const kept = revalidateDraftAttachments(draft, [ready, deleted, failed])
  assert.deepEqual(kept.draft.attachmentIds, ['ATT-1'])
  assert.deepEqual(kept.warnings, ['stale_attachment_ids'])
  assert.deepEqual(revalidateDraftAttachments({ ...emptyCollabDraft(), attachmentIds: ['ATT-1'] }, [ready]).warnings, [])
})
