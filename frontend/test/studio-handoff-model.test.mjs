import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildHandoffFileName,
  buildHandoffMarkdown,
  buildHandoffModel,
  issueUrlStorageKey,
  loadSavedIssueUrl,
  resolveGitRemoteContext,
  saveIssueUrlForDelivery,
  validateIssueUrl,
} from '../src/studio/views/handoffModel.ts'

const WEB_COMMIT = '1111111111111111111111111111111111111111'
const API_COMMIT = '2222222222222222222222222222222222222222'
const LATEST_COMMIT = '9999999999999999999999999999999999999999'

function makeStorage() {
  const map = new Map()
  return {
    map,
    getItem(key) {
      return map.has(key) ? map.get(key) : null
    },
    setItem(key, value) {
      map.set(key, String(value))
    },
    removeItem(key) {
      map.delete(key)
    },
  }
}

function makeStep(overrides = {}) {
  return {
    stepId: 'step-web',
    projectId: 'P-WEB',
    projectCode: 'WEB',
    title: '补齐幂等契约',
    description: '更新幂等校验与测试',
    access: 'write',
    acceptance: ['测试通过'],
    acceptanceState: 'accepted',
    acceptanceNote: '验收通过',
    attemptId: 'ATT-WEB-1',
    attemptOutcome: 'completed',
    harness: 'PI',
    commit: WEB_COMMIT,
    baseCommit: '0000000000000000000000000000000000000001',
    patchHash: 'patch-web',
    files: [
      { path: 'src/orders.ts', additions: 12, deletions: 3, status: 'modified' },
      { path: 'tests/orders.test.ts', additions: 20, deletions: 0, status: 'added' },
    ],
    tests: [{ passed: 5, failed: 0, total: 5, summary: 'web unit tests' }],
    evidenceItemSeqs: [1, 2],
    ...overrides,
  }
}

function makeDelivery(overrides = {}) {
  return {
    id: 'DEL-2',
    conversationId: 'CNV-1',
    missionId: 'MSN-1',
    episode: 1,
    revision: 2,
    planId: 'PLAN-1',
    planVersion: 2,
    state: 'accepted',
    digest: 'sha256-delivery-2',
    reportSeq: 4,
    actionId: 'ACT-2',
    createdAt: '2026-12-24T08:00:00.000Z',
    updatedAt: '2026-12-24T09:00:00.000Z',
    acceptedAt: '2026-12-24T09:00:00.000Z',
    decidedAt: '2026-12-24T09:00:00.000Z',
    decidedBy: 'user',
    evidence: {
      version: 1,
      conversationId: 'CNV-1',
      missionId: 'MSN-1',
      episode: 1,
      revision: 2,
      planId: 'PLAN-1',
      planVersion: 2,
      planDigest: 'sha256-plan-2',
      planSummary: '修复下单幂等并同步支付接口',
      goal: '重复提交返回同一订单并同步支付接口',
      generatedAt: '2026-12-24T08:00:00.000Z',
      steps: [
        makeStep(),
        makeStep({
          stepId: 'step-api',
          projectId: 'P-API',
          projectCode: 'API',
          title: '同步支付接口',
          description: 'API 消费新契约',
          attemptId: 'ATT-API-2',
          attemptOutcome: 'completed',
          harness: 'DSH',
          commit: API_COMMIT,
          baseCommit: '0000000000000000000000000000000000000002',
          patchHash: 'patch-api',
          files: [{ path: 'src/payments.ts', additions: 8, deletions: 2, status: 'modified' }],
          tests: [{ passed: 3, failed: 1, total: 4, summary: 'api tests' }],
          evidenceItemSeqs: [3],
        }),
      ],
      contracts: [
        {
          id: 'IF-1',
          topic: '订单幂等契约',
          fromProjectCode: 'WEB',
          toProjectCode: 'API',
          providerStepId: 'step-web',
          consumerStepId: 'step-api',
          version: 2,
          checksum: 'checksum-if-1',
          state: 'verified',
          deliveredAttemptId: 'ATT-WEB-1',
          verifiedAttemptId: 'ATT-API-2',
          deliveryEvidence: '契约已核对',
        },
      ],
      evidenceItems: [],
      verification: {
        passed: 8,
        failed: 1,
        checks: [
          { name: 'WEB 验收', passed: true, detail: 'accepted' },
          { name: 'API 契约', passed: false, detail: 'failed' },
        ],
      },
      joint: {
        required: true,
        requiredReason: '跨项目契约',
        state: 'passed',
        attemptId: 'J-1',
        attemptRevision: 'rev-j1',
        resultDigest: 'digest-j1',
      },
    },
    ...overrides,
  }
}

function makeProjection(overrides = {}) {
  return {
    conversation: {
      id: 'CNV-1',
      code: 'CNV-H1',
      title: '订单幂等修复',
      state: 'active',
      revision: 7,
      primaryProjectId: 'P-WEB',
      kind: 'team',
      activeMissionId: 'MSN-1',
    },
    members: [
      { id: 'M-WEB', projectId: 'P-WEB', projectCode: 'WEB', projectName: 'Web 前端' },
      { id: 'M-API', projectId: 'P-API', projectCode: 'API', projectName: 'API 服务' },
    ],
    plan: {
      id: 'PLAN-1',
      version: 2,
      state: 'completed',
      summary: '修复下单幂等并同步支付接口',
      steps: [],
    },
    phase: 'delivery',
    phaseLabel: '交付',
    inputs: [],
    activeHoldId: null,
    dispatchControl: null,
    attempts: [
      {
        id: 'ATT-WEB-1',
        projectId: 'P-WEB',
        bindingId: 'B-WEB',
        attemptNo: 1,
        harness: 'PI',
        worktree: 'C:\\relay-worktrees\\orders-web-1',
        baseCommit: '0000000000000000000000000000000000000001',
        headCommit: WEB_COMMIT,
        outcome: 'completed',
        startedAt: '2026-12-24T07:00:00.000Z',
      },
      {
        id: 'ATT-API-2',
        projectId: 'P-API',
        bindingId: 'B-API',
        attemptNo: 2,
        harness: 'DSH',
        worktree: '/srv/relay-worktrees/payments-api-2',
        baseCommit: '0000000000000000000000000000000000000002',
        headCommit: API_COMMIT,
        outcome: 'completed',
        startedAt: '2026-12-24T07:10:00.000Z',
      },
      {
        id: 'ATT-API-LATEST',
        projectId: 'P-API',
        bindingId: 'B-API-LATEST',
        attemptNo: 3,
        harness: 'DSH',
        worktree: '/srv/relay-worktrees/payments-api-3',
        baseCommit: API_COMMIT,
        headCommit: LATEST_COMMIT,
        outcome: 'completed',
        startedAt: '2026-12-24T07:30:00.000Z',
      },
    ],
    activeAttemptIds: [],
    bindings: [
      {
        id: 'B-WEB',
        projectId: 'P-WEB',
        branch: 'relay/order/web',
        lastAttemptId: 'ATT-WEB-1',
        worktreePath: 'C:\\relay-worktrees\\orders-web-1',
      },
      {
        id: 'B-API',
        projectId: 'P-API',
        branch: 'relay/order/api',
        lastAttemptId: 'ATT-API-2',
        worktreePath: '/srv/relay-worktrees/payments-api-2',
      },
      {
        id: 'B-API-LATEST',
        projectId: 'P-API',
        branch: 'relay/order/api-latest',
        lastAttemptId: 'ATT-API-LATEST',
        worktreePath: '/srv/relay-worktrees/payments-api-3',
      },
    ],
    items: [],
    missions: [],
    attachments: [],
    recovery: [],
    deliveries: [],
    deliveryDecisions: [
      {
        id: 'DEC-OLD',
        deliveryRevisionId: 'DEL-1',
        conversationId: 'CNV-1',
        missionId: 'MSN-1',
        action: 'rework',
        stepId: null,
        reason: '旧交付返工原因',
        actor: 'user',
        reportSeq: 3,
        revisionDigest: 'sha256-delivery-1',
        createdAt: '2026-12-23T09:00:00.000Z',
      },
      {
        id: 'DEC-2',
        deliveryRevisionId: 'DEL-2',
        conversationId: 'CNV-1',
        missionId: 'MSN-1',
        action: 'accepted',
        stepId: null,
        reason: '证据齐全，同意签收',
        actor: 'reviewer',
        reportSeq: 4,
        revisionDigest: 'sha256-delivery-2',
        createdAt: '2026-12-24T09:00:00.000Z',
      },
    ],
    deliveryGate: { enabled: true, blockers: [], reportSeq: 4, actionId: 'ACT-2' },
    jointTest: {
      required: true,
      requiredReason: '跨项目契约',
      runner: { configured: true, valid: true, digest: 'runner-1' },
      deliveryRevisionId: 'DEL-2',
      deliveryDigest: 'sha256-delivery-2',
      revision: 'rev-2',
      projects: [],
      ready: true,
      blockers: [],
      state: 'passed',
      latest: {
        id: 'J-1',
        attempt: 1,
        state: 'passed',
        error: '',
        failureProjects: [],
        result: {
          summary: '联调通过',
          checks: [{ name: '契约一致', passed: true }],
        },
      },
      history: [],
      canRun: false,
      canRerun: true,
    },
    capabilities: { canEdit: true, canStop: false, canPause: true, canResume: false, canCancel: true },
    ...overrides,
  }
}

const PROJECTS = [
  { id: 'P-WEB', code: 'WEB', name: 'Web 前端', path: 'C:\\repos\\orders-web', branch: 'main' },
  { id: 'P-API', code: 'API', name: 'API 服务', path: '/srv/repos/payments-api', branch: 'develop' },
]

test('validateIssueUrl accepts only absolute http/https links and empty clears', () => {
  assert.deepEqual(validateIssueUrl(''), { ok: true, url: null, error: null })
  assert.deepEqual(validateIssueUrl('   '), { ok: true, url: null, error: null })
  assert.equal(validateIssueUrl('https://github.com/acme/orders/pull/12').url, 'https://github.com/acme/orders/pull/12')
  assert.equal(validateIssueUrl('http://127.0.0.1:8080/issues/1').url, 'http://127.0.0.1:8080/issues/1')
  for (const bad of [
    'javascript:alert(1)',
    'data:text/html,<b>x</b>',
    'ftp://example.com/pr/1',
    'file:///etc/passwd',
    'example.com/issues/1',
    'https://example.com/a b',
    'https://example.com/\nnext',
    `https://example.com/${'a'.repeat(2100)}`,
  ]) {
    const result = validateIssueUrl(bad)
    assert.equal(result.ok, false, bad)
    assert.equal(result.url, null, bad)
    assert.ok(result.error, bad)
  }
})

test('issue link storage is per delivery, rejects invalid values and never overwrites with invalid input', () => {
  const storage = makeStorage()
  assert.equal(loadSavedIssueUrl('DEL-1', storage), null)
  assert.equal(issueUrlStorageKey('DEL-1'), 'matrixrelay.studio.handoff.issue.DEL-1')

  const savedOne = saveIssueUrlForDelivery('DEL-1', ' https://github.com/acme/orders/issues/1 ', storage)
  assert.equal(savedOne.ok, true)
  assert.equal(savedOne.url, 'https://github.com/acme/orders/issues/1')
  const savedTwo = saveIssueUrlForDelivery('DEL-2', 'https://github.com/acme/orders/pull/2', storage)
  assert.equal(savedTwo.ok, true)
  assert.equal(loadSavedIssueUrl('DEL-1', storage), 'https://github.com/acme/orders/issues/1')
  assert.equal(loadSavedIssueUrl('DEL-2', storage), 'https://github.com/acme/orders/pull/2')

  const rejected = saveIssueUrlForDelivery('DEL-1', 'javascript:alert(1)', storage)
  assert.equal(rejected.ok, false)
  assert.equal(loadSavedIssueUrl('DEL-1', storage), 'https://github.com/acme/orders/issues/1')

  storage.setItem(issueUrlStorageKey('DEL-TAMPERED'), 'javascript:alert(1)')
  assert.equal(loadSavedIssueUrl('DEL-TAMPERED', storage), null)

  const cleared = saveIssueUrlForDelivery('DEL-1', '', storage)
  assert.equal(cleared.ok, true)
  assert.equal(cleared.url, null)
  assert.equal(loadSavedIssueUrl('DEL-1', storage), null)
  assert.equal(loadSavedIssueUrl('DEL-2', storage), 'https://github.com/acme/orders/pull/2')

  const broken = {
    getItem() {
      throw new Error('blocked')
    },
    setItem() {
      throw new Error('blocked')
    },
    removeItem() {
      throw new Error('blocked')
    },
  }
  assert.equal(loadSavedIssueUrl('DEL-2', broken), null)
  const failed = saveIssueUrlForDelivery('DEL-2', 'https://example.com/issues/2', broken)
  assert.equal(failed.ok, false)
  assert.ok(failed.error)
  assert.equal(saveIssueUrlForDelivery('DEL-2', 'https://example.com/issues/2', null).ok, false)
})

test('handoff model maps exact attempt commit, branch, worktree, files and tests per project', () => {
  const model = buildHandoffModel(makeProjection(), makeDelivery(), PROJECTS, null)
  assert.ok(model)
  assert.equal(model.conversationTitle, '订单幂等修复')
  assert.equal(model.deliveryRevision, 2)
  assert.equal(model.deliveryState, 'accepted')
  assert.equal(model.goal, '重复提交返回同一订单并同步支付接口')
  assert.equal(model.planSummary, '修复下单幂等并同步支付接口')
  assert.equal(model.fileCount, 3)
  assert.equal(model.additions, 40)
  assert.equal(model.deletions, 5)
  assert.deepEqual(model.projects.map((project) => project.code), ['WEB', 'API'])

  const web = model.projects[0]
  assert.equal(web.name, 'Web 前端')
  assert.equal(web.repoName, 'orders-web')
  assert.equal(web.path, 'C:\\repos\\orders-web')
  assert.equal(web.projectBranch, 'main')
  assert.equal(web.fileCount, 2)
  assert.equal(web.additions, 32)
  assert.equal(web.deletions, 3)
  const webStep = web.steps[0]
  assert.equal(webStep.attemptId, 'ATT-WEB-1')
  assert.equal(webStep.attemptNo, 1)
  assert.equal(webStep.commit, WEB_COMMIT)
  assert.equal(webStep.commitSource, 'delivery')
  assert.equal(webStep.attemptBranch, 'relay/order/web')
  assert.equal(webStep.worktree, 'C:\\relay-worktrees\\orders-web-1')
  assert.equal(webStep.testPassed, 5)
  assert.equal(webStep.testFailed, 0)

  const api = model.projects[1]
  assert.equal(api.repoName, 'payments-api')
  assert.equal(api.projectBranch, 'develop')
  const apiStep = api.steps[0]
  // Must use the delivery step's own attempt commit/branch, never the newer attempt.
  assert.equal(apiStep.attemptId, 'ATT-API-2')
  assert.equal(apiStep.attemptNo, 2)
  assert.equal(apiStep.commit, API_COMMIT)
  assert.equal(apiStep.attemptBranch, 'relay/order/api')
  assert.equal(apiStep.worktree, '/srv/relay-worktrees/payments-api-2')
  assert.equal(apiStep.commitSource, 'delivery')
  assert.equal(apiStep.testPassed, 3)
  assert.equal(apiStep.testFailed, 1)
  assert.ok(!JSON.stringify(model).includes(LATEST_COMMIT))
  assert.ok(!JSON.stringify(model).includes('relay/order/api-latest'))

  assert.equal(model.verification?.passed, 8)
  assert.equal(model.verification?.failed, 1)
  assert.equal(model.verification?.checks.length, 2)
  assert.equal(model.gate.enabled, true)
  assert.deepEqual(model.gate.blockers, [])
  assert.equal(model.joint?.state, 'passed')
  assert.equal(model.joint?.summary, '联调通过')
  assert.equal(model.contracts.length, 1)
  assert.equal(model.contracts[0].topic, '订单幂等契约')

  // Decisions are scoped to the current delivery revision.
  assert.deepEqual(model.decisions.map((decision) => decision.id), ['DEC-2'])
  assert.equal(model.decisions[0].action, 'accepted')
  assert.equal(model.decisions[0].actor, 'reviewer')
  assert.equal(model.decisions[0].reason, '证据齐全，同意签收')
})

test('handoff model falls back to same-attempt change items / attempt head without cross-attempt leakage', () => {
  const projection = makeProjection({
    items: [
      {
        id: 'IT-1',
        kind: 'change',
        sourceType: 'attempt_change',
        sourceId: 'ATT-WEB-1',
        payload: {
          attemptId: 'ATT-WEB-1',
          commit: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          baseCommit: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
          files: [{ path: 'src/from-item.ts', additions: 4, deletions: 1, status: 'modified' }],
        },
      },
      {
        id: 'IT-2',
        kind: 'change',
        sourceType: 'attempt_change',
        sourceId: 'ATT-API-LATEST',
        payload: {
          attemptId: 'ATT-API-LATEST',
          commit: LATEST_COMMIT,
          files: [{ path: 'src/should-not-leak.ts', additions: 99, deletions: 99, status: 'added' }],
        },
      },
    ],
  })
  const delivery = makeDelivery()
  delivery.evidence.steps = [
    makeStep({
      stepId: 'step-web',
      commit: null,
      baseCommit: null,
      files: [],
      attemptId: 'ATT-WEB-1',
    }),
    makeStep({
      stepId: 'step-api',
      projectId: 'P-API',
      projectCode: 'API',
      attemptId: 'ATT-API-2',
      commit: null,
      baseCommit: null,
      files: [],
      tests: [],
    }),
    makeStep({
      stepId: 'step-ghost',
      projectId: 'P-GHOST',
      projectCode: 'GHOST',
      attemptId: 'ATT-MISSING',
      commit: null,
      baseCommit: null,
      files: [],
      tests: [],
    }),
  ]
  const model = buildHandoffModel(projection, delivery, PROJECTS, null)
  assert.ok(model)
  const web = model.projects.find((project) => project.code === 'WEB')
  const api = model.projects.find((project) => project.code === 'API')
  const ghost = model.projects.find((project) => project.code === 'GHOST')
  assert.equal(web.steps[0].commit, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')
  assert.equal(web.steps[0].commitSource, 'delivery')
  assert.equal(web.steps[0].files[0].path, 'src/from-item.ts')
  assert.equal(web.steps[0].baseCommit, 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb')
  // API step has no delivery/item commit: it may use its own attempt head only.
  assert.equal(api.steps[0].commit, API_COMMIT)
  assert.equal(api.steps[0].commitSource, 'attempt')
  assert.equal(api.steps[0].attemptBranch, 'relay/order/api')
  assert.deepEqual(api.steps[0].files, [])
  // Missing attempt never borrows the latest attempt's commit/files.
  assert.equal(ghost.steps[0].commit, null)
  assert.equal(ghost.steps[0].attemptBranch, null)
  assert.deepEqual(ghost.steps[0].files, [])
  const text = buildHandoffMarkdown(model)
  assert.ok(text.includes('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'))
  assert.ok(!text.includes('should-not-leak'))
  assert.ok(!text.includes(LATEST_COMMIT))
})

test('handoff markdown includes real evidence, honest limits, signing state and local issue link', () => {
  const model = buildHandoffModel(
    makeProjection(),
    makeDelivery(),
    PROJECTS,
    'https://github.com/acme/orders/issues/42',
  )
  assert.ok(model)
  assert.equal(model.issueUrl, 'https://github.com/acme/orders/issues/42')
  const markdown = buildHandoffMarkdown(model)

  assert.ok(markdown.startsWith('# 交接包：订单幂等修复 · 交付 v2'))
  assert.ok(markdown.includes('重复提交返回同一订单并同步支付接口'))
  assert.ok(markdown.includes('修复下单幂等并同步支付接口'))
  assert.ok(markdown.includes('签收状态：已签收（accepted）'))
  assert.ok(markdown.includes(WEB_COMMIT))
  assert.ok(markdown.includes(API_COMMIT))
  assert.ok(!markdown.includes(LATEST_COMMIT))
  assert.ok(markdown.includes('relay/order/web'))
  assert.ok(markdown.includes('relay/order/api'))
  assert.ok(!markdown.includes('relay/order/api-latest'))
  assert.ok(markdown.includes('C:\\relay-worktrees\\orders-web-1'))
  assert.ok(markdown.includes('src/orders.ts'))
  assert.ok(markdown.includes('tests/orders.test.ts'))
  assert.ok(markdown.includes('src/payments.ts'))
  assert.ok(markdown.includes('+12 −3'))
  assert.ok(markdown.includes('+8 −2'))
  assert.ok(markdown.includes('合计：3 个文件 · +40 −5'))
  assert.ok(markdown.includes('web unit tests · 5 通过 / 0 失败 / 共 5'))
  assert.ok(markdown.includes('api tests · 3 通过 / 1 失败 / 共 4'))
  assert.ok(markdown.includes('验证汇总：8 通过、1 失败'))
  assert.ok(markdown.includes('- [x] WEB 验收 · accepted'))
  assert.ok(markdown.includes('- [ ] API 契约 · failed'))
  assert.ok(markdown.includes('交付门禁：已启用 · 无阻塞'))
  assert.ok(markdown.includes('联调测试：已通过（passed）· 必需 · 跨项目契约'))
  assert.ok(markdown.includes('最新结果：联调通过'))
  assert.ok(markdown.includes('契约交接'))
  assert.ok(markdown.includes('签收交付 · reviewer'))
  assert.ok(markdown.includes('说明：证据齐全，同意签收'))
  assert.ok(!markdown.includes('旧交付返工原因'))
  assert.ok(markdown.includes('Issue / PR：https://github.com/acme/orders/issues/42'))
  assert.ok(markdown.includes('签收不等于合并或推送'))
  assert.ok(markdown.includes('变更仍在隔离 worktree / 本地分支中'))
  assert.ok(markdown.includes('当前会话未记录远端 remote、PR 或 Issue 数据'))
  assert.equal(buildHandoffFileName(model), 'handoff-CNV-H1-v2.md')
  assert.equal(
    buildHandoffFileName({ ...model, conversationCode: 'CNV H/1' }),
    'handoff-CNV-H-1-v2.md',
  )
})

test('handoff markdown rejects non-http issue URLs and states missing evidence honestly', () => {
  const pendingDelivery = makeDelivery({
    state: 'pending',
    acceptedAt: null,
    decidedAt: null,
    decidedBy: null,
    evidence: {
      ...makeDelivery().evidence,
      steps: [],
      verification: undefined,
      contracts: [],
    },
  })
  const projection = makeProjection({
    deliveryDecisions: [],
    deliveryGate: { enabled: true, blockers: ['缺少验收证据', '  '], reportSeq: 4, actionId: 'ACT-2' },
    jointTest: undefined,
  })
  const model = buildHandoffModel(projection, pendingDelivery, PROJECTS, 'javascript:alert(1)')
  assert.ok(model)
  assert.equal(model.issueUrl, null)
  assert.equal(model.fileCount, 0)
  assert.equal(model.projects.length, 0)
  assert.equal(model.verification, null)
  assert.equal(model.joint, null)
  const markdown = buildHandoffMarkdown(model)
  assert.ok(markdown.includes('签收状态：待签收（pending）'))
  assert.ok(markdown.includes('签收时间：尚未签收'))
  assert.ok(markdown.includes('决定记录：尚无交付决定记录。'))
  assert.ok(markdown.includes('交付证据没有记录项目或步骤。'))
  assert.ok(markdown.includes('交付证据未记录变更文件（diff 文件清单为空）'))
  assert.ok(markdown.includes('交付证据未附带验证结果汇总'))
  assert.ok(markdown.includes('交付门禁：已启用 · 1 项阻塞'))
  assert.ok(markdown.includes('阻塞：缺少验收证据'))
  assert.ok(markdown.includes('联调测试：当前会话未配置联调测试。'))
  assert.ok(markdown.includes('未填写关联 Issue / PR 链接。'))
  assert.ok(!markdown.includes('javascript:'))
  assert.ok(!markdown.includes('github.com'))
  assert.equal(buildHandoffModel(null, pendingDelivery, PROJECTS), null)
  assert.equal(buildHandoffModel(projection, null, PROJECTS), null)
})

test('handoff remote context sanitizes URLs and emits truthful compare/PR links in Markdown', () => {
  const model = buildHandoffModel(makeProjection(), makeDelivery(), PROJECTS, null, {
    'P-WEB': {
      remote: {
        name: 'origin',
        url: 'https://alice:ghp_supersecret@github.com/Acme/Orders.git?token=querySecret#frag',
        host: 'github.com',
        path: 'Acme/Orders',
        provider: 'github',
        scheme: 'https',
      },
      branch: 'feature/checkout',
      localBranch: 'feature/checkout',
      head: WEB_COMMIT,
      upstream: 'origin/main',
      hasUpstream: true,
      ahead: 2,
      behind: 1,
      hasRemote: true,
    },
    'P-API': {
      remote: {
        name: 'upstream',
        url: 'git@gitlab.com:Group/Sub/Payments.git',
        host: 'gitlab.com',
        path: 'Group/Sub/Payments',
        provider: 'gitlab',
        scheme: 'scp',
      },
      branch: 'feature/api',
      localBranch: 'feature/api',
      head: API_COMMIT,
      upstream: 'upstream/main',
      hasUpstream: true,
      ahead: 0,
      behind: 3,
      hasRemote: true,
    },
  })
  assert.ok(model)
  const web = model.projects.find((project) => project.code === 'WEB')
  const api = model.projects.find((project) => project.code === 'API')
  assert.ok(web && api)
  assert.equal(web.remoteInspected, true)
  assert.equal(web.remote.name, 'origin')
  assert.equal(web.remote.url, 'https://github.com/Acme/Orders.git')
  assert.equal(web.remote.provider, 'github')
  assert.equal(web.remote.ahead, 2)
  assert.equal(web.remote.behind, 1)
  assert.equal(web.remote.compareBase, 'main')
  assert.equal(
    web.remote.compareUrl,
    'https://github.com/Acme/Orders/compare/main...feature%2Fcheckout',
  )
  assert.equal(
    web.remote.newPrUrl,
    'https://github.com/Acme/Orders/compare/main...feature%2Fcheckout?expand=1',
  )
  assert.equal(api.remote.url, 'git@gitlab.com:Group/Sub/Payments.git')
  assert.equal(api.remote.provider, 'gitlab')
  assert.equal(
    api.remote.compareUrl,
    'https://gitlab.com/Group/Sub/Payments/-/compare/main...feature%2Fapi',
  )
  assert.ok(
    api.remote.newPrUrl.includes('/-/merge_requests/new?'),
    'GitLab new MR link should be generated',
  )
  assert.ok(api.remote.newPrUrl.includes('merge_request%5Bsource_branch%5D=feature%2Fapi'))
  assert.ok(api.remote.newPrUrl.includes('merge_request%5Btarget_branch%5D=main'))
  assert.ok(!JSON.stringify(model).includes('ghp_supersecret'))
  assert.ok(!JSON.stringify(model).includes('querySecret'))

  const markdown = buildHandoffMarkdown(model)
  assert.ok(markdown.includes('https://github.com/Acme/Orders.git'))
  assert.ok(markdown.includes('https://github.com/Acme/Orders/compare/main...feature%2Fcheckout'))
  assert.ok(markdown.includes('https://github.com/Acme/Orders/compare/main...feature%2Fcheckout?expand=1'))
  assert.ok(markdown.includes('git@gitlab.com:Group/Sub/Payments.git'))
  assert.ok(markdown.includes('https://gitlab.com/Group/Sub/Payments/-/compare/main...feature%2Fapi'))
  assert.ok(markdown.includes('领先 2 个提交'))
  assert.ok(markdown.includes('落后 3 个提交'))
  assert.ok(markdown.includes('基于本地跟踪引用，未联网 fetch'))
  assert.ok(markdown.includes('签收不推送'))
  assert.ok(markdown.includes('不会自动执行 git push'))
  assert.ok(markdown.includes('PR 链接仅用于人工打开，不代表 PR 已存在'))
  assert.ok(!markdown.includes('ghp_supersecret'))
  assert.ok(!markdown.includes('querySecret'))
  assert.ok(!markdown.includes('alice'))
  assert.ok(!/pull\/\d+/.test(markdown), 'remote links must not invent PR numbers')

  // Provider URL construction is strict about safe host/path and URL-encodes segments.
  const gitea = resolveGitRemoteContext(
    { name: 'origin', url: 'https://gitea.example.com/owner/repo.git' },
    { branch: 'feature/next', upstream: 'origin/main' },
  )
  assert.ok(gitea)
  assert.equal(gitea.provider, 'gitea')
  assert.equal(
    gitea.compareUrl,
    'https://gitea.example.com/owner/repo/compare/main...feature%2Fnext',
  )
  assert.equal(gitea.newPrUrl, gitea.compareUrl)

  const spoofed = resolveGitRemoteContext(
    { name: 'origin', url: 'https://evil.example/acme/orders.git' },
    { branch: 'feature/x', upstream: 'origin/main' },
  )
  assert.ok(spoofed)
  assert.equal(spoofed.provider, 'other')
  assert.equal(spoofed.compareUrl, null)
  assert.equal(spoofed.newPrUrl, null)

  const unsafePath = resolveGitRemoteContext(
    { name: 'origin', url: 'https://github.com/acme/..%2fsecret.git' },
    { branch: 'feature/x', upstream: 'origin/main' },
  )
  assert.ok(unsafePath)
  assert.equal(unsafePath.url, null)
  assert.equal(unsafePath.compareUrl, null)

  const local = resolveGitRemoteContext(
    { name: 'origin', url: 'file:///home/private/id_rsa_repo.git' },
    { branch: 'main' },
  )
  assert.ok(local)
  assert.equal(local.url, null)
  assert.equal(local.host, null)
  assert.equal(local.compareUrl, null)
  assert.ok(!JSON.stringify(local).includes('id_rsa_repo'))
})

test('handoff remote context with no remote marks local-only repository and no PR links', () => {
  const model = buildHandoffModel(makeProjection(), makeDelivery(), PROJECTS, null, {
    'P-WEB': {
      remote: null,
      branch: 'main',
      localBranch: 'main',
      head: WEB_COMMIT,
      upstream: null,
      ahead: null,
      behind: null,
      hasRemote: false,
    },
    'P-API': {
      remote: null,
      branch: 'develop',
      localBranch: 'develop',
      head: API_COMMIT,
      upstream: null,
      ahead: null,
      behind: null,
      hasRemote: false,
    },
  })
  assert.ok(model)
  for (const project of model.projects) {
    assert.equal(project.remoteInspected, true)
    assert.equal(project.remote, null)
  }
  const markdown = buildHandoffMarkdown(model)
  assert.ok(markdown.includes('仅本地仓库，未配置远端'))
  assert.ok(markdown.includes('PR 链接：未生成（无远端 remote）'))
  assert.ok(markdown.includes('签收不推送'))
  assert.ok(markdown.includes('不会自动执行 git push'))
  assert.ok(!markdown.includes('compare/main...'))
  assert.ok(!markdown.includes('/merge_requests/new'))
  assert.ok(!markdown.includes('/pull/'))
})
