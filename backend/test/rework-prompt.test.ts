import assert from 'node:assert/strict'
import test from 'node:test'
import { RelayDatabase } from '../src/db.js'
import { buildPlanExecutionPrompt } from '../src/work-conversation/prompts.js'
import { latestReworkPromptRequirement } from '../src/work-conversation/rework-context.js'

const NOW = '2026-12-24T00:00:00.000Z'

function promptInput(overrides: Record<string, unknown> = {}) {
  return {
    conversationTitle: 'D21 rework prompt',
    projectCode: 'ORDERS',
    projectName: 'Orders',
    planVersion: 1,
    planSummary: '修复订单幂等',
    stepTitle: '修复订单接口',
    stepDescription: '只修改 src/orders.ts',
    acceptance: ['幂等键生效'],
    access: 'write' as const,
    userGoal: '修复订单幂等',
    rebuiltContext: false,
    publicContext: [],
    ...overrides,
  }
}

test('D21: buildPlanExecutionPrompt includes an optional rework requirement only when provided', () => {
  const normal = buildPlanExecutionPrompt(promptInput())
  assert.doesNotMatch(normal, /本次返工要求|用户返工原因|返工决定/)

  const rework = {
    decisionId: 'DLD-REWORK-1',
    deliveryRevisionId: 'DLV-REWORK-2',
    deliveryRevision: 2,
    reason: 'D21_REASON 补充导出常量并重新运行 node --test',
  }
  const writePrompt = buildPlanExecutionPrompt(promptInput({ rework }))
  assert.match(writePrompt, /## 本次返工要求（仅限本步骤）/)
  assert.match(writePrompt, /DLD-REWORK-1/)
  assert.match(writePrompt, /v2（DLV-REWORK-2）/)
  assert.match(writePrompt, /D21_REASON 补充导出常量并重新运行 node --test/)
  assert.match(writePrompt, /必须在本步骤内落实上述返工要求并提交新的可验证变更/)
  assert.match(writePrompt, /不得超出当前方案与本步骤已授权范围，不得修改其他项目或步骤/)
  assert.ok(writePrompt.indexOf('用户目标：修复订单幂等') < writePrompt.indexOf('## 本次返工要求（仅限本步骤）'))
  assert.ok(writePrompt.indexOf('## 本次返工要求（仅限本步骤）') < writePrompt.indexOf('## 执行要求'))

  const readOnlyPrompt = buildPlanExecutionPrompt(promptInput({ access: 'read', rework }))
  assert.match(readOnlyPrompt, /本次返工要求（仅限本步骤）/)
  assert.match(readOnlyPrompt, /必须在本只读步骤内核对并回应上述返工要求；不得修改文件或超出当前方案与本步骤已授权范围/)
})

function seedReworkConversation(
  db: RelayDatabase,
  input: {
    conversationId: string
    missionId: string
    planId: string
    planVersion: number
    stepId: string
    projectId: string
    deliveryRevisionId: string
    deliveryRevision: number
    deliveryState: 'pending' | 'rework_requested' | 'superseded'
    decisionId: string
    reason: string
    createdAt?: string
  },
): void {
  const suffix = `${input.conversationId}-${input.missionId}-${input.planId}-${input.projectId}`
  db.prepare(
    `INSERT OR IGNORE INTO projects(
      id, code, name, name_en, path, branch, allowed_harnesses_json, worktree_root,
      last_commit, last_activity, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, 'main', '["PI"]', ?, 'commit', ?, ?, ?)`,
  ).run(
    input.projectId,
    `P-${input.projectId}`.slice(0, 32),
    input.projectId,
    input.projectId,
    'F:/temp/rework-context-project',
    'F:/temp/rework-context-worktrees',
    NOW,
    NOW,
    NOW,
  )
  db.prepare(
    `INSERT OR IGNORE INTO missions(
      id, code, name, name_en, status, owner, updated_at, project_ids_json, created_at
    ) VALUES (?, ?, ?, ?, 'running', 'test', ?, ?, ?)`,
  ).run(
    input.missionId,
    input.missionId,
    input.missionId,
    input.missionId,
    NOW,
    JSON.stringify([input.projectId]),
    NOW,
  )
  db.prepare(
    `INSERT OR IGNORE INTO work_conversations(
      id, code, title, active_mission_id, revision, created_at, updated_at
    ) VALUES (?, ?, ?, ?, 1, ?, ?)`,
  ).run(input.conversationId, input.conversationId, input.conversationId, input.missionId, NOW, NOW)
  db.prepare(
    `INSERT OR IGNORE INTO mission_plans(
      id, mission_id, version, state, summary, created_by, created_at, updated_at
    ) VALUES (?, ?, ?, 'executing', 'plan', 'test', ?, ?)`,
  ).run(input.planId, input.missionId, input.planVersion, NOW, NOW)
  db.prepare(
    `INSERT OR IGNORE INTO mission_steps(
      id, mission_id, plan_id, project_id, title, description, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, '', ?, ?)`,
  ).run(input.stepId, input.missionId, input.planId, input.projectId, `Step ${suffix}`, NOW, NOW)
  db.prepare(
    `INSERT OR IGNORE INTO delivery_revisions(
      id, work_conversation_id, mission_id, episode, revision, plan_id, plan_version,
      state, digest, created_at, updated_at
    ) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.deliveryRevisionId,
    input.conversationId,
    input.missionId,
    input.deliveryRevision,
    input.planId,
    input.planVersion,
    input.deliveryState,
    `digest-${input.deliveryRevisionId}`,
    input.createdAt ?? NOW,
    input.createdAt ?? NOW,
  )
  db.prepare(
    `INSERT OR IGNORE INTO delivery_decisions(
      id, delivery_revision_id, work_conversation_id, mission_id, action, step_id, reason,
      actor, report_seq, revision_digest, evidence_json, created_at
    ) VALUES (?, ?, ?, ?, 'rework', ?, ?, 'user', 1, ?, '{}', ?)`,
  ).run(
    input.decisionId,
    input.deliveryRevisionId,
    input.conversationId,
    input.missionId,
    input.stepId,
    input.reason,
    `digest-${input.deliveryRevisionId}`,
    input.createdAt ?? NOW,
  )
}

test('D21: latest rework requirement is scoped to active mission, plan/revision, project and step', () => {
  const db = new RelayDatabase(':memory:')
  try {
    const base = {
      conversationId: 'CNV-RW',
      missionId: 'MSN-RW',
      planId: 'PLN-RW',
      planVersion: 1,
      stepId: 'STP-A',
      projectId: 'PRJ-A',
      deliveryRevisionId: 'DLV-RW-2',
      deliveryRevision: 2,
      deliveryState: 'rework_requested' as const,
      decisionId: 'DLD-RW-1',
      reason: 'D21_SCOPED_REASON',
    }
    seedReworkConversation(db, base)

    const lookup = {
      conversationId: base.conversationId,
      missionId: base.missionId,
      planId: base.planId,
      planVersion: base.planVersion,
      projectId: base.projectId,
      stepId: base.stepId,
    }
    assert.deepEqual(latestReworkPromptRequirement(db, lookup), {
      decisionId: base.decisionId,
      deliveryRevisionId: base.deliveryRevisionId,
      deliveryRevision: 2,
      reason: base.reason,
    })

    // Wrong step, project, plan version, plan, mission, conversation or state.
    assert.equal(latestReworkPromptRequirement(db, { ...lookup, stepId: 'STP-B' }), null)
    assert.equal(latestReworkPromptRequirement(db, { ...lookup, projectId: 'PRJ-B' }), null)
    assert.equal(latestReworkPromptRequirement(db, { ...lookup, planVersion: 2 }), null)
    assert.equal(latestReworkPromptRequirement(db, { ...lookup, planId: 'PLN-OTHER' }), null)
    assert.equal(latestReworkPromptRequirement(db, { ...lookup, missionId: 'MSN-OTHER' }), null)
    assert.equal(latestReworkPromptRequirement(db, { ...lookup, conversationId: 'CNV-OTHER' }), null)

    // A later mission/revision must not inherit an older mission's rework decision.
    seedReworkConversation(db, {
      ...base,
      conversationId: 'CNV-RW2',
      missionId: 'MSN-RW2',
      planId: 'PLN-RW2',
      stepId: 'STP-A2',
      projectId: 'PRJ-A2',
      deliveryRevisionId: 'DLV-RW2-2',
      decisionId: 'DLD-RW2-1',
      reason: 'NEW_MISSION_REASON',
    })
    assert.equal(
      latestReworkPromptRequirement(db, {
        ...lookup,
        conversationId: 'CNV-RW2',
        missionId: 'MSN-RW2',
        planId: 'PLN-RW2',
        projectId: 'PRJ-A2',
        stepId: 'STP-A2',
      })?.reason,
      'NEW_MISSION_REASON',
    )
  } finally {
    db.close()
  }
})

test('D21: only the latest rework decision for a rework_requested revision applies; stale older decisions do not leak', () => {
  const db = new RelayDatabase(':memory:')
  try {
    const base = {
      conversationId: 'CNV-LATEST',
      missionId: 'MSN-LATEST',
      planId: 'PLN-LATEST',
      planVersion: 1,
      stepId: 'STP-LATEST',
      projectId: 'PRJ-LATEST',
      deliveryRevisionId: 'DLV-LATEST-2',
      deliveryRevision: 2,
      deliveryState: 'rework_requested' as const,
      decisionId: 'DLD-LATEST-OLD',
      reason: 'OLD_REWORK_REASON',
      createdAt: '2026-12-24T00:00:00.000Z',
    }
    seedReworkConversation(db, base)
    seedReworkConversation(db, {
      ...base,
      deliveryRevisionId: 'DLV-LATEST-3',
      deliveryRevision: 3,
      deliveryState: 'rework_requested',
      decisionId: 'DLD-LATEST-NEW',
      reason: 'NEW_REWORK_REASON',
      createdAt: '2026-12-24T00:01:00.000Z',
    })
    const lookup = {
      conversationId: base.conversationId,
      missionId: base.missionId,
      planId: base.planId,
      planVersion: base.planVersion,
      projectId: base.projectId,
      stepId: base.stepId,
    }
    assert.equal(latestReworkPromptRequirement(db, lookup)?.decisionId, 'DLD-LATEST-NEW')
    assert.equal(latestReworkPromptRequirement(db, lookup)?.reason, 'NEW_REWORK_REASON')
    assert.equal(latestReworkPromptRequirement(db, lookup)?.deliveryRevision, 3)
  } finally {
    db.close()
  }

  // Latest decision points at a revision that is no longer rework_requested:
  // must not fall back to the older still-marked revision.
  const staleDb = new RelayDatabase(':memory:')
  try {
    const base = {
      conversationId: 'CNV-STALE',
      missionId: 'MSN-STALE',
      planId: 'PLN-STALE',
      planVersion: 1,
      stepId: 'STP-STALE',
      projectId: 'PRJ-STALE',
      deliveryRevisionId: 'DLV-STALE-2',
      deliveryRevision: 2,
      deliveryState: 'rework_requested' as const,
      decisionId: 'DLD-STALE-OLD',
      reason: 'OLD_STALE_REASON',
      createdAt: '2026-12-24T00:00:00.000Z',
    }
    seedReworkConversation(staleDb, base)
    seedReworkConversation(staleDb, {
      ...base,
      deliveryRevisionId: 'DLV-STALE-3',
      deliveryRevision: 3,
      deliveryState: 'superseded',
      decisionId: 'DLD-STALE-NEW',
      reason: 'NEW_SUPERSEDED_REASON',
      createdAt: '2026-12-24T00:01:00.000Z',
    })
    assert.equal(
      latestReworkPromptRequirement(staleDb, {
        conversationId: base.conversationId,
        missionId: base.missionId,
        planId: base.planId,
        planVersion: base.planVersion,
        projectId: base.projectId,
        stepId: base.stepId,
      }),
      null,
    )
  } finally {
    staleDb.close()
  }
})
