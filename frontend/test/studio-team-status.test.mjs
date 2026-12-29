import assert from 'node:assert/strict'
import test from 'node:test'
import {
  attemptIsReadOnly,
  attemptIsWrite,
  attemptKindLabel,
  attemptTitle,
  deliveryGateBlockers,
  focusedAttempt,
  projectNodeStatus,
  projectNodes,
} from '../src/studio/views/viewUtils.ts'

function makeAttempt(id, projectId, overrides = {}) {
  return {
    id,
    runId: `RUN-${id}`,
    attemptNo: 1,
    conversationId: 'CNV-1',
    memberId: `MEM-${projectId}`,
    projectId,
    bindingId: `BND-${projectId}`,
    harness: 'PI',
    protocol: 'pi-rpc-jsonl',
    engineVersion: '1.8.0',
    configSnapshot: { turnMode: 'investigate', readOnly: true },
    worktree: '',
    baseCommit: '',
    headCommit: null,
    outcome: 'completed',
    recoveryState: 'none',
    recoveryReviewState: 'none',
    recoveryRevision: 0,
    leaseOwner: null,
    leaseUntil: null,
    generation: 1,
    pid: null,
    startedAt: '2026-12-24T03:33:43.000Z',
    endedAt: '2026-12-24T03:33:53.000Z',
    lastHeartbeatAt: null,
    progressAt: null,
    lastOutputAt: null,
    createdAt: '2026-12-24T03:33:43.000Z',
    updatedAt: '2026-12-24T03:33:53.000Z',
    ...overrides,
  }
}

function makeProjection(overrides = {}) {
  return {
    conversation: {
      id: 'CNV-1',
      code: 'CNV-1',
      title: 'Read-only multi-repo trial',
      state: 'active',
      revision: 1,
      kind: 'team',
    },
    members: [
      {
        id: 'MEM-P1',
        conversationId: 'CNV-1',
        projectId: 'P1',
        projectCode: 'TRIALA',
        projectName: 'Alpha',
        customAgentId: null,
        displayName: 'Alpha',
        roleLabel: 'TRIALA',
        state: 'active',
        createdAt: '1',
        updatedAt: '1',
      },
      {
        id: 'MEM-P2',
        conversationId: 'CNV-1',
        projectId: 'P2',
        projectCode: 'TRIALB',
        projectName: 'Beta',
        customAgentId: null,
        displayName: 'Beta',
        roleLabel: 'TRIALB',
        state: 'active',
        createdAt: '1',
        updatedAt: '1',
      },
    ],
    attempts: [],
    activeAttemptIds: [],
    plan: null,
    coordinator: null,
    deliveryGate: undefined,
    ...overrides,
  }
}

test('bench jumps select the requested attempt even with another project running', () => {
  const web = makeAttempt('WEB-3', 'WEB', { outcome: 'pending' })
  const latest = makeAttempt('ORD-4', 'ORD')
  const previous = makeAttempt('ORD-1', 'ORD')
  const attempts = [web, latest, previous]
  const target = { conversationId: 'CNV-1', projectId: 'ORD' }
  const running = (attempt) => attempt === web
  assert.equal(focusedAttempt(attempts, null, running), null)
  assert.equal(focusedAttempt(attempts, { conversationId: 'CNV-1' }, running), web)
  assert.equal(focusedAttempt(attempts, target, running), latest)
  assert.equal(focusedAttempt(attempts, { ...target, attemptId: 'ORD-1' }, running), previous)
  assert.equal(focusedAttempt(attempts, { ...target, attemptId: 'WEB-3' }, running), null)
  assert.equal(focusedAttempt(attempts, { ...target, attemptId: 'missing' }, running), null)
  assert.equal(focusedAttempt(attempts, { ...target, conversationId: 'CNV-2' }, running), null)
})

test('team rows prefer the matching delivery over another attempt in the same project', () => {
  const latest = makeAttempt('ORD-4', 'P1')
  const older = makeAttempt('ORD-1', 'P1')
  const projection = makeProjection({
    attempts: [makeAttempt('WEB-3', 'P2', { memberId: latest.memberId }), latest, older],
    plan: { steps: [{ projectId: 'P1', attemptId: older.id, title: 'Implement refunds' }] },
    currentDelivery: {
      evidence: { steps: [{ projectId: 'P1', attemptId: latest.id, title: 'Check replay window' }] },
    },
  })
  assert.equal(attemptTitle(latest, projection), 'Check replay window')
  assert.equal(attemptTitle(older, projection), 'Implement refunds')
  assert.equal(projectNodeStatus(projectNodes(projection)[0], projection, new Set()).latestAttempt, latest)
})

test('disabled delivery gate placeholders are not blockers while enabled gate blockers stay intact', () => {
  assert.deepEqual(
    deliveryGateBlockers({ enabled: false, blockers: ['尚未生成可交付方案。'], reportSeq: 0, actionId: null }),
    [],
  )
  assert.deepEqual(deliveryGateBlockers(undefined), [])
  assert.deepEqual(
    deliveryGateBlockers({ enabled: true, blockers: [], reportSeq: 1, actionId: 'ACT-1' }),
    [],
  )
  assert.deepEqual(
    deliveryGateBlockers({
      enabled: true,
      blockers: ['联调测试未通过', '缺少交付证据'],
      reportSeq: 2,
      actionId: 'ACT-2',
    }),
    ['联调测试未通过', '缺少交付证据'],
  )
  assert.deepEqual(
    deliveryGateBlockers({ enabled: true, blockers: ['  ', ''], reportSeq: 2, actionId: 'ACT-2' }),
    [],
  )
})

test('planless read-only coordinator completion reports read access and completed status, not waiting/unauthorized', () => {
  const projection = makeProjection({
    attempts: [
      makeAttempt('ATT-B', 'P2', { configSnapshot: { turnMode: 'investigate', readOnly: true } }),
      makeAttempt('ATT-A', 'P1', { configSnapshot: { turnMode: 'investigate', readOnly: true } }),
    ],
    coordinator: { state: 'completed', selected: [], jobs: [] },
  })
  const nodes = projectNodes(projection)
  const statusA = projectNodeStatus(nodes[0], projection, new Set())
  assert.equal(statusA.access, 'read')
  assert.equal(statusA.tone, 'ok')
  assert.equal(statusA.label, '只读完成')
  assert.equal(statusA.detail, 'PI · 只读调查完成')
  assert.equal(statusA.latestAttempt?.id, 'ATT-A')

  const statusB = projectNodeStatus(nodes[1], projection, new Set())
  assert.equal(statusB.access, 'read')
  assert.equal(statusB.tone, 'ok')
  assert.equal(statusB.label, '只读完成')
  assert.equal(statusB.detail, 'PI · 只读调查完成')
})

test('real write attempts still expose write access and failures are never hidden', () => {
  const projection = makeProjection({
    attempts: [
      makeAttempt('ATT-W', 'P1', {
        configSnapshot: { turnMode: 'execute', readOnly: false },
        outcome: 'completed',
        headCommit: 'abc123',
      }),
    ],
  })
  const [node] = projectNodes(projection)
  const done = projectNodeStatus(node, projection, new Set())
  assert.equal(done.access, 'write')
  assert.equal(done.tone, 'ok')
  assert.equal(done.label, '已完成')
  assert.equal(done.detail, 'PI · 执行完成')

  const failedProjection = makeProjection({
    attempts: [
      makeAttempt('ATT-F', 'P1', {
        configSnapshot: { turnMode: 'investigate', readOnly: true },
        outcome: 'failed',
      }),
    ],
  })
  const [failedNode] = projectNodes(failedProjection)
  const failed = projectNodeStatus(failedNode, failedProjection, new Set())
  assert.equal(failed.access, 'read')
  assert.equal(failed.tone, 'warn')
  assert.equal(failed.label, '失败待处理 · #1')
  assert.equal(failed.detail, '执行失败，等待重试或返工')
})

test('in-flight read-only attempts show active investigation instead of waiting', () => {
  const projection = makeProjection({
    attempts: [
      makeAttempt('ATT-RUN', 'P1', {
        configSnapshot: { turnMode: 'investigate', readOnly: true },
        outcome: 'pending',
        endedAt: null,
      }),
    ],
    activeAttemptIds: ['ATT-RUN'],
  })
  const [node] = projectNodes(projection)
  const running = projectNodeStatus(node, projection, new Set(projection.activeAttemptIds))
  assert.equal(running.access, 'read')
  assert.equal(running.tone, 'active')
  assert.equal(running.label, '运行中 · #1')
  assert.equal(running.detail, 'PI 只读调查中')
  assert.equal(attemptKindLabel(projection.attempts[0]), '只读调查')
  assert.equal(attemptIsReadOnly(projection.attempts[0]), true)
  assert.equal(attemptIsWrite(projection.attempts[0]), false)
})

test('coordinator selections map queued/running/completed/failed before an attempt exists', () => {
  const cases = [
    ['queued', 'active', '等待只读调查', '检查 README'],
    ['running', 'active', '只读调查', '检查 README'],
    ['completed', 'ok', '只读完成', '只读调查完成'],
    ['failed', 'warn', '调查失败', '只读隔离未验证'],
  ]
  for (const [state, tone, label, detail] of cases) {
    const projection = makeProjection({
      coordinator: {
        state: 'active',
        selected: [
          {
            projectId: 'P1',
            projectCode: 'TRIALA',
            projectName: 'Alpha',
            memberId: 'MEM-P1',
            focus: '检查 README',
            reason: '目标明确要求',
            status: state,
            inputId: null,
            attemptId: null,
            summary: '',
            evidenceSeqs: [],
          },
        ],
        jobs:
          state === 'failed'
            ? [
                {
                  id: 'JOB-1',
                  kind: 'investigate',
                  state: 'failed',
                  projectCode: 'TRIALA',
                  focus: '检查 README',
                  inputId: null,
                  attemptId: null,
                  error: '只读隔离未验证',
                  retryable: true,
                  updatedAt: '1',
                },
              ]
            : [],
      },
    })
    const [node] = projectNodes(projection)
    const status = projectNodeStatus(node, projection, new Set())
    assert.equal(status.access, 'read', state)
    assert.equal(status.tone, tone, state)
    assert.equal(status.label, label, state)
    assert.equal(status.detail, detail, state)
  }
})

test('unstarted members without plan, attempt or selection remain idle and unauthorized', () => {
  const projection = makeProjection()
  const [node] = projectNodes(projection)
  const idle = projectNodeStatus(node, projection, new Set())
  assert.equal(idle.access, null)
  assert.equal(idle.tone, 'idle')
  assert.equal(idle.label, '活跃')
  assert.equal(idle.detail, '等待任务派发')
})

test('plan steps remain authoritative for access and completion status', () => {
  const projection = makeProjection({
    plan: {
      id: 'PLAN-1',
      version: 1,
      state: 'implemented',
      steps: [
        {
          id: 'S1',
          projectId: 'P1',
          projectCode: 'TRIALA',
          access: 'write',
          state: 'completed',
          acceptanceState: 'accepted',
          orderIndex: 0,
        },
      ],
    },
  })
  const [node] = projectNodes(projection)
  const status = projectNodeStatus(node, projection, new Set())
  assert.equal(status.access, 'write')
  assert.equal(status.tone, 'ok')
  assert.equal(status.label, '已完成')
  assert.equal(status.detail, '1 步已验收')
})
