import assert from 'node:assert/strict'
import test from 'node:test'
import {
  RECENT_CONVERSATION_LIMIT,
  buildStarterPrompts,
  resolveSelectedProjects,
  selectRecentConversations,
} from '../src/studio/conversation/newSessionModel.ts'

const projects = [
  { id: 'p-orders', code: 'ORDERS', name: '订单服务', branch: 'feat/checkout' },
  { id: 'p-pay', code: 'PAY', name: '支付', branch: 'main' },
  { id: 'p-empty', code: '', name: '无代码项目', branch: '' },
]

test('selectRecentConversations excludes non-real entries, dedupes and sorts newest first', () => {
  const conversations = [
    {
      conversation: {
        id: 'c-old',
        code: 'CNV-1',
        title: '旧会话',
        updatedAt: '2026-12-23T08:00:00.000Z',
        state: 'active',
      },
      studio: { projectCodes: ['ORDERS'] },
      primaryProjectId: 'p-orders',
      primaryProjectCode: null,
    },
    {
      conversation: {
        id: 'c-paused',
        code: 'CNV-2',
        title: '支付排查',
        updatedAt: '2026-12-26T08:00:00.000Z',
        state: 'paused',
      },
      primaryProjectId: null,
      primaryProjectCode: 'PAY',
    },
    {
      conversation: {
        id: 'c-studio',
        code: 'CNV-3',
        title: '订单重构',
        updatedAt: '2026-12-25T08:00:00.000Z',
        state: 'active',
      },
      studio: { projectCodes: ['ORDERS'] },
    },
    {
      conversation: {
        id: 'c-untitled',
        code: '',
        title: '   ',
        updatedAt: '2026-12-24T08:00:00.000Z',
        state: 'active',
      },
    },
    // Older duplicate must not replace the newer row.
    {
      conversation: {
        id: 'c-paused',
        code: 'CNV-2',
        title: '过期标题',
        updatedAt: '2026-12-21T08:00:00.000Z',
        state: 'paused',
      },
      primaryProjectId: 'p-orders',
    },
    // One more valid row exercises the 4-item limit.
    {
      conversation: {
        id: 'c-extra',
        title: '更早会话',
        updatedAt: '2026-12-22T08:00:00.000Z',
        state: 'active',
      },
    },
    {
      conversation: {
        id: 'c-canceled',
        title: '已取消',
        updatedAt: '2026-12-27T08:00:00.000Z',
        state: 'canceled',
      },
    },
    {
      conversation: {
        id: 'c-archived',
        title: '已归档',
        updatedAt: '2026-12-27T08:00:00.000Z',
        state: 'archived',
      },
    },
    {
      conversation: {
        id: 'c-archived-at',
        title: '带归档时间',
        updatedAt: '2026-12-27T08:00:00.000Z',
        state: 'active',
        archivedAt: '2026-12-27T09:00:00.000Z',
      },
    },
    {
      conversation: {
        id: 'c-canceled-at',
        title: '带取消时间',
        updatedAt: '2026-12-27T08:00:00.000Z',
        state: 'active',
        canceledAt: '2026-12-27T09:00:00.000Z',
      },
    },
    {
      conversation: {
        id: 'draft:tab-1',
        title: '本地草稿',
        updatedAt: '2026-12-27T08:00:00.000Z',
        state: 'active',
      },
    },
    { conversation: { id: '', title: '缺少 ID' } },
    { conversation: null },
    null,
    'not-an-object',
  ]

  assert.equal(RECENT_CONVERSATION_LIMIT, 4)
  const result = selectRecentConversations(conversations, projects)
  assert.deepEqual(
    result.map((entry) => entry.id),
    ['c-paused', 'c-studio', 'c-untitled', 'c-old'],
  )
  assert.deepEqual(result[0], {
    id: 'c-paused',
    title: '支付排查',
    code: 'CNV-2',
    projectCode: 'PAY',
    projectName: '支付',
    branch: 'main',
    updatedAt: '2026-12-26T08:00:00.000Z',
    state: 'paused',
    paused: true,
  })
  assert.equal(result[1].projectCode, 'ORDERS')
  assert.equal(result[1].projectName, '订单服务')
  assert.equal(result[1].branch, 'feat/checkout')
  assert.equal(result[1].paused, false)
  assert.equal(result[2].title, '未命名会话')
  assert.equal(result[2].paused, false)
  assert.equal(result[3].projectCode, 'ORDERS')
  assert.equal(result[3].branch, 'feat/checkout')
})

test('selectRecentConversations handles limits, missing timestamps and malformed input', () => {
  const rows = [
    { conversation: { id: 'no-time', title: '无时间', state: 'active' } },
    { conversation: { id: 'bad-time', title: '坏时间', updatedAt: 'not-a-date', state: 'active' } },
    { conversation: { id: 'newest', title: '最新', updatedAt: '2026-12-26T08:00:00.000Z', state: 'active' } },
    { conversation: { id: 'older', title: '较早', updatedAt: '2026-12-25T08:00:00.000Z', state: 'active' } },
  ]

  assert.deepEqual(selectRecentConversations(rows, null), [
    {
      id: 'newest',
      title: '最新',
      code: '',
      projectCode: '',
      projectName: '',
      branch: '',
      updatedAt: '2026-12-26T08:00:00.000Z',
      state: 'active',
      paused: false,
    },
    {
      id: 'older',
      title: '较早',
      code: '',
      projectCode: '',
      projectName: '',
      branch: '',
      updatedAt: '2026-12-25T08:00:00.000Z',
      state: 'active',
      paused: false,
    },
    {
      id: 'no-time',
      title: '无时间',
      code: '',
      projectCode: '',
      projectName: '',
      branch: '',
      updatedAt: '',
      state: 'active',
      paused: false,
    },
    {
      id: 'bad-time',
      title: '坏时间',
      code: '',
      projectCode: '',
      projectName: '',
      branch: '',
      updatedAt: 'not-a-date',
      state: 'active',
      paused: false,
    },
  ])
  assert.deepEqual(
    selectRecentConversations(rows, projects, 2).map((entry) => entry.id),
    ['newest', 'older'],
  )
  assert.deepEqual(selectRecentConversations(rows, projects, 0), [])
  assert.equal(selectRecentConversations(rows, projects, 1).length, 1)
  assert.deepEqual(selectRecentConversations(null, projects), [])
  assert.deepEqual(selectRecentConversations({}, 'bad'), [])
  assert.deepEqual(selectRecentConversations(rows, projects, Number.NaN).length, 4)
})

test('resolveSelectedProjects keeps draft order, dedupes ids and skips unknown projects', () => {
  const result = resolveSelectedProjects(
    ['p-pay', ' p-orders ', 'p-pay', 'p-missing', null, 42, 'p-empty'],
    projects,
  )
  assert.deepEqual(result, [
    { id: 'p-pay', code: 'PAY', name: '支付', branch: 'main' },
    { id: 'p-orders', code: 'ORDERS', name: '订单服务', branch: 'feat/checkout' },
    { id: 'p-empty', code: '', name: '无代码项目', branch: '' },
  ])
  assert.deepEqual(resolveSelectedProjects(null, projects), [])
  assert.deepEqual(resolveSelectedProjects('p-pay', projects), [])
  assert.deepEqual(resolveSelectedProjects(['p-pay'], null), [])
  assert.deepEqual(resolveSelectedProjects(['p-pay'], [null, {}, { id: 'p-pay', code: 'PAY' }]), [
    { id: 'p-pay', code: 'PAY', name: '', branch: '' },
  ])
})

test('buildStarterPrompts tailors prompts with primary project code or name', () => {
  const single = buildStarterPrompts(resolveSelectedProjects(['p-orders'], projects))
  assert.deepEqual(
    single.map((prompt) => prompt.text),
    [
      '检查 ORDERS 当前改动和风险',
      '梳理 ORDERS 的结构与关键入口',
      '为 ORDERS 制定实施与验收计划',
    ],
  )
  assert.deepEqual(
    single.map((prompt) => prompt.id),
    ['inspect-changes', 'map-entry-points', 'plan-tests'],
  )

  const multi = buildStarterPrompts(resolveSelectedProjects(['p-orders', 'p-pay'], projects))
  assert.deepEqual(
    multi.map((prompt) => prompt.text),
    [
      '检查 2 个项目的当前改动和风险',
      '梳理 2 个项目的调用关系与入口',
      '为 2 个项目制定联调与验收计划',
    ],
  )
  assert.deepEqual(
    multi.map((prompt) => prompt.id),
    ['inspect-changes', 'map-entry-points', 'plan-tests'],
  )

  const multiCount = buildStarterPrompts(resolveSelectedProjects(['p-orders', 'p-pay', 'p-empty'], projects))
  assert.deepEqual(
    multiCount.map((prompt) => prompt.text),
    [
      '检查 3 个项目的当前改动和风险',
      '梳理 3 个项目的调用关系与入口',
      '为 3 个项目制定联调与验收计划',
    ],
  )
  assert.deepEqual(
    multiCount.map((prompt) => prompt.id),
    ['inspect-changes', 'map-entry-points', 'plan-tests'],
  )

  const named = buildStarterPrompts([{ id: 'p-empty', code: '', name: '无代码项目', branch: '' }])
  assert.equal(named[0].text, '检查 无代码项目 当前改动和风险')

  const skipsBlank = buildStarterPrompts([
    { id: 'blank', code: ' ', name: '' },
    null,
    { id: 'p-pay', code: 'PAY', name: '支付' },
    { id: 'p-orders', code: 'ORDERS', name: '订单服务' },
  ])
  assert.deepEqual(
    skipsBlank.map((prompt) => prompt.text),
    [
      '检查 2 个项目的当前改动和风险',
      '梳理 2 个项目的调用关系与入口',
      '为 2 个项目制定联调与验收计划',
    ],
  )
  assert.deepEqual(
    skipsBlank.map((prompt) => prompt.id),
    ['inspect-changes', 'map-entry-points', 'plan-tests'],
  )

  const oneValidAmongInvalid = buildStarterPrompts([
    { id: 'blank', code: ' ', name: '' },
    null,
    { id: 'p-pay', code: 'PAY', name: '支付' },
  ])
  assert.deepEqual(
    oneValidAmongInvalid.map((prompt) => prompt.text),
    [
      '检查 PAY 当前改动和风险',
      '梳理 PAY 的结构与关键入口',
      '为 PAY 制定实施与验收计划',
    ],
  )

  for (const input of [undefined, null, [], 'bad', [{ code: '', name: '' }]]) {
    const generic = buildStarterPrompts(input)
    assert.deepEqual(
      generic.map((prompt) => prompt.text),
      ['分析报错和排查步骤', '解释一段代码', '拆解需求并安排实施步骤'],
    )
    assert.equal(new Set(generic.map((prompt) => prompt.id)).size, 3)
    assert.ok(generic.every((prompt) => prompt.text.trim().length > 0))
  }
})
