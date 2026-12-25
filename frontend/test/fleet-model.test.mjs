import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DEFAULT_FLEET_FILTERS,
  agentNeedsAttention,
  attentionReasons,
  buildFleetQuery,
  collectFleetAgents,
  collectFleetProjects,
  computeFleetTotals,
  countAttentionAgents,
  dirtyLabel,
  filterFleet,
  fleetAgentStateCounts,
  fleetAgentStateLabel,
  normalizeFleetResponse,
  parseSinceToMs,
  sortAgentsByAttention,
  sortFleetWorkspaces,
  truncateSnippet,
  worktreeBaseName,
} from '../src/studio/fleet/fleetModel.ts'

const NOW = Date.parse('2026-12-25T12:00:00.000Z')

function agent(overrides = {}) {
  return {
    sessionId: 'AGS-1',
    title: '修复支付回调',
    agentId: 'codex',
    agentName: 'Codex',
    mode: 'chat',
    state: 'running',
    model: 'gpt-6-astra',
    worktreePath: '/wt/api-agent-1',
    lastUserMessage: '检查回调',
    lastAssistantMessage: '已定位',
    unread: false,
    updatedAt: '2026-12-25T11:55:00.000Z',
    ...overrides,
  }
}

function repo(overrides = {}) {
  return {
    projectId: 'PRJ-1',
    code: 'API',
    worktreeId: 'WT-1',
    path: '/repo/api',
    worktreePath: '/wt/api-agent-1',
    branch: 'agent/payment',
    baseRef: 'main',
    dirty: false,
    ahead: 2,
    behind: 0,
    ports: [],
    activeSessionIds: ['AGS-1'],
    ...overrides,
  }
}

function fleet(workspaces, totals) {
  return {
    generatedAt: '2026-12-25T12:00:00.000Z',
    workspaces,
    totals: totals ?? computeFleetTotals(workspaces),
  }
}

function workspace(overrides = {}) {
  return {
    id: 'SPC-1',
    name: '支付重构',
    kind: 'workspace',
    updatedAt: '2026-12-25T11:50:00.000Z',
    repos: [repo()],
    agents: [agent()],
    browsers: [],
    collabRuns: [],
    ...overrides,
  }
}

test('needsAttention follows failed/unknown/unread/idle rules and respects explicit flags', () => {
  assert.equal(agentNeedsAttention(agent({ state: 'failed' })), true)
  assert.equal(agentNeedsAttention(agent({ state: 'unknown' })), true)
  assert.equal(agentNeedsAttention(agent({ state: 'running', unread: true })), true)
  assert.equal(agentNeedsAttention(agent({ state: 'idle' })), true)
  assert.equal(agentNeedsAttention(agent({ state: 'running' })), false)
  assert.equal(agentNeedsAttention(agent({ state: 'idle', needsAttention: false })), false)
  assert.equal(agentNeedsAttention(agent({ state: 'idle', needsAttention: false, unread: true })), true)
  assert.equal(agentNeedsAttention(agent({ state: 'failed', needsAttention: false })), true)

  assert.deepEqual(attentionReasons(agent({ state: 'failed' })), ['运行失败'])
  assert.deepEqual(attentionReasons(agent({ state: 'unknown' })), ['状态未知'])
  const reasons = attentionReasons(agent({ state: 'idle', unread: true }))
  assert.ok(reasons.includes('有未读消息'))
  assert.ok(reasons.includes('空闲等待输入') === false)
  assert.deepEqual(attentionReasons(agent({ state: 'running' })), [])
})

test('sortAgentsByAttention puts attention rows first, then by state and activity', () => {
  const rows = [
    agent({ sessionId: 'A-running', state: 'running', updatedAt: '2026-12-25T11:59:00.000Z' }),
    agent({ sessionId: 'B-idle-old', state: 'idle', updatedAt: '2026-12-25T10:00:00.000Z' }),
    agent({ sessionId: 'C-failed', state: 'failed', updatedAt: '2026-12-25T09:00:00.000Z' }),
    agent({ sessionId: 'D-idle-new', state: 'idle', updatedAt: '2026-12-25T11:30:00.000Z' }),
  ]
  assert.deepEqual(
    sortAgentsByAttention(rows).map((row) => row.sessionId),
    ['C-failed', 'D-idle-new', 'B-idle-old', 'A-running'],
  )
})

test('sortFleetWorkspaces orders attention count, running count, then recency', () => {
  const wsQuiet = workspace({ id: 'SPC-quiet', agents: [agent({ state: 'stopped' })] })
  const wsRunning = workspace({
    id: 'SPC-running',
    agents: [agent({ sessionId: 'R1', state: 'running' })],
    updatedAt: '2026-12-25T10:00:00.000Z',
  })
  const wsAttention = workspace({
    id: 'SPC-attention',
    agents: [agent({ sessionId: 'F1', state: 'failed' })],
    updatedAt: '2026-12-25T08:00:00.000Z',
  })
  const wsAttentionNewer = workspace({
    id: 'SPC-attention-newer',
    agents: [
      agent({ sessionId: 'F2', state: 'failed' }),
      agent({ sessionId: 'F3', state: 'idle' }),
    ],
    updatedAt: '2026-12-25T09:00:00.000Z',
  })
  const sorted = sortFleetWorkspaces([wsQuiet, wsRunning, wsAttention, wsAttentionNewer])
  assert.deepEqual(
    sorted.map((ws) => ws.id),
    ['SPC-attention-newer', 'SPC-attention', 'SPC-running', 'SPC-quiet'],
  )
})

test('filterFleet supports needsAttention, project, agent, state, since and archived filters', () => {
  const ago = (ms) => new Date(Date.now() - ms).toISOString()
  const recent = ago(5 * 60_000)
  const minutesAgo = (minutes) => ago(minutes * 60_000)
  const daysAgo = (days) => ago(days * 86_400_000)
  const apiAgent = agent({
    sessionId: 'AGS-api',
    agentId: 'codex',
    state: 'idle',
    worktreePath: '/wt/api',
    updatedAt: recent,
  })
  const webAgent = agent({
    sessionId: 'AGS-web',
    agentId: 'claude',
    state: 'running',
    worktreePath: '/wt/web',
    updatedAt: minutesAgo(120),
  })
  const oldAgent = agent({
    sessionId: 'AGS-old',
    agentId: 'codex',
    state: 'running',
    worktreePath: '/wt/api',
    updatedAt: daysAgo(8),
  })
  const archivedAgent = agent({
    sessionId: 'AGS-ops',
    agentId: 'gemini',
    state: 'running',
    worktreePath: '/wt/ops',
    updatedAt: daysAgo(30),
  })
  const workspaces = [
    workspace({
      id: 'SPC-pay',
      updatedAt: minutesAgo(10),
      repos: [
        repo({ projectId: 'PRJ-1', code: 'API', worktreePath: '/wt/api' }),
        repo({ projectId: 'PRJ-2', code: 'WEB', worktreePath: '/wt/web' }),
      ],
      agents: [webAgent, apiAgent],
      collabRuns: [
        { runId: 'RUN-1', title: '联调', state: 'active', openTasks: 2, activeWorkers: 1 },
        { runId: 'RUN-2', title: '旧 Run', state: 'completed', openTasks: 0, activeWorkers: 0 },
      ],
    }),
    workspace({
      id: 'SPC-old',
      updatedAt: daysAgo(8),
      repos: [repo({ projectId: 'PRJ-1', worktreePath: '/wt/api' })],
      agents: [oldAgent],
    }),
    workspace({
      id: 'SPC-archived',
      archived: true,
      updatedAt: daysAgo(30),
      repos: [repo({ projectId: 'PRJ-3', code: 'OPS', worktreePath: '/wt/ops' })],
      agents: [archivedAgent],
    }),
  ]
  const all = fleet(workspaces)

  const attentionOnly = filterFleet(all, { needsAttention: true, since: '', includeArchived: true })
  assert.deepEqual(
    attentionOnly.workspaces.map((ws) => ws.id),
    ['SPC-pay'],
  )
  assert.deepEqual(
    attentionOnly.workspaces[0].agents.map((item) => item.sessionId),
    ['AGS-api'],
  )
  assert.equal(attentionOnly.totals.activeAgents, 1)
  assert.equal(countAttentionAgents(attentionOnly), 1)

  const projectFilter = filterFleet(all, { projectId: 'PRJ-2', since: '', includeArchived: true })
  assert.deepEqual(
    projectFilter.workspaces.map((ws) => ws.id),
    ['SPC-pay'],
  )
  assert.equal(projectFilter.workspaces[0].repos.length, 1)
  assert.deepEqual(
    projectFilter.workspaces[0].agents.map((item) => item.sessionId),
    ['AGS-web'],
  )

  const agentFilter = filterFleet(all, { agentId: 'codex', since: '', includeArchived: true })
  assert.deepEqual(
    agentFilter.workspaces.map((ws) => ws.id),
    ['SPC-pay', 'SPC-old'],
  )
  assert.equal(agentFilter.workspaces[0].agents.every((item) => item.agentId === 'codex'), true)
  assert.equal(agentFilter.workspaces[1].agents[0].sessionId, 'AGS-old')

  const stateFilter = filterFleet(all, { state: 'running', since: '', includeArchived: true })
  assert.deepEqual(
    stateFilter.workspaces.map((ws) => ws.id),
    ['SPC-pay', 'SPC-old', 'SPC-archived'],
  )
  assert.equal(
    stateFilter.workspaces.every((ws) => ws.agents.every((item) => item.state === 'running')),
    true,
  )

  const withoutArchived = filterFleet(all, { since: '', includeArchived: false })
  assert.deepEqual(
    withoutArchived.workspaces.map((ws) => ws.id),
    ['SPC-pay', 'SPC-old'],
  )

  const sinceCutoff = filterFleet(all, { since: '30m', includeArchived: true })
  assert.deepEqual(
    sinceCutoff.workspaces.map((ws) => ws.id),
    ['SPC-pay'],
  )

  // Default filters keep the 7d window and hide archived workspaces.
  const defaults = filterFleet(all)
  assert.deepEqual(
    defaults.workspaces.map((ws) => ws.id),
    ['SPC-pay'],
  )
  assert.equal(defaults.totals.workspaces, 1)
  assert.equal(defaults.totals.activeAgents, 2)
  assert.equal(defaults.totals.runningAgents, 1)
  assert.equal(defaults.totals.openRuns, 1)

  // A wider window brings back the 8-day-old workspace.
  const sevenDays = filterFleet({ ...all, generatedAt: all.generatedAt }, { since: '7d' })
  assert.deepEqual(sevenDays.workspaces.map((ws) => ws.id), ['SPC-pay'])
  const includeOld = filterFleet(all, { since: '30d', includeArchived: true })
  assert.deepEqual(includeOld.workspaces.map((ws) => ws.id), ['SPC-pay', 'SPC-old'])
})

test('filterFleet recomputes totals and keeps workspace when agent filter active and matched', () => {
  const wsEmpty = workspace({ id: 'SPC-empty', agents: [], collabRuns: [] })
  const wsSome = workspace({ id: 'SPC-some', agents: [agent()], collabRuns: [] })
  const base = fleet([wsEmpty, wsSome])
  assert.equal(filterFleet(base, { since: '', state: 'idle' }).workspaces.length, 0)
  assert.equal(filterFleet(base, { since: '', agentId: 'missing' }).workspaces.length, 0)
  assert.equal(filterFleet(base, {}).totals.workspaces, 2)
  assert.equal(filterFleet(base, { since: '', agentId: 'codex' }).workspaces.length, 1)
})

test('parseSinceToMs parses durations and ISO timestamps', () => {
  assert.equal(parseSinceToMs('', NOW), null)
  assert.equal(parseSinceToMs('30m', NOW), NOW - 30 * 60_000)
  assert.equal(parseSinceToMs('12h', NOW), NOW - 12 * 3_600_000)
  assert.equal(parseSinceToMs('7d', NOW), NOW - 7 * 86_400_000)
  assert.equal(parseSinceToMs('2026-12-25T00:00:00.000Z', NOW), Date.parse('2026-12-25T00:00:00.000Z'))
  assert.equal(parseSinceToMs('not-a-duration', NOW), null)
})

test('normalizeFleetResponse tolerates missing fields and computes totals, and query builder encodes filters', () => {
  const normalized = normalizeFleetResponse({
    workspaces: [
      {
        id: 'SPC-raw',
        name: 'Raw',
        updated_at: '2026-12-25T11:00:00.000Z',
        repos: [
          {
            project_id: 'PRJ-9',
            code: 'API',
            worktree_path: '/wt/raw',
            branch: 'main',
            dirty: null,
            active_session_ids: ['AGS-9'],
          },
        ],
        agents: [
          {
            session_id: 'AGS-9',
            agent_id: 'claude',
            agent_name: 'Claude Code',
            state: 'idle',
            updated_at: '2026-12-25T11:05:00.000Z',
          },
        ],
        browsers: [{ browser_id: 'BRW-1', title: 'Dashboard', url: 'https://x.test', tab_count: 2 }],
        collab_runs: [{ run_id: 'RUN-9', title: '联调', state: 'active', open_tasks: 1, active_workers: 1 }],
      },
    ],
  })
  assert.equal(normalized.workspaces.length, 1)
  const ws = normalized.workspaces[0]
  assert.equal(ws.id, 'SPC-raw')
  assert.equal(ws.repos[0].projectId, 'PRJ-9')
  assert.equal(ws.repos[0].worktreePath, '/wt/raw')
  assert.equal(ws.repos[0].dirty, null)
  assert.deepEqual(ws.repos[0].activeSessionIds, ['AGS-9'])
  assert.equal(ws.agents[0].sessionId, 'AGS-9')
  assert.equal(ws.agents[0].agentName, 'Claude Code')
  assert.equal(ws.browsers[0].tabCount, 2)
  assert.equal(ws.collabRuns[0].runId, 'RUN-9')
  assert.equal(ws.collabRuns[0].openTasks, 1)
  assert.equal(normalized.totals.workspaces, 1)
  assert.equal(normalized.totals.activeAgents, 1)
  assert.equal(normalized.totals.openRuns, 1)
  assert.ok(normalized.generatedAt)

  const normalizedEmpty = normalizeFleetResponse(null)
  assert.deepEqual(normalizedEmpty.workspaces, [])
  assert.deepEqual(normalizedEmpty.totals, {
    workspaces: 0,
    activeAgents: 0,
    runningAgents: 0,
    openRuns: 0,
  })

  const query = buildFleetQuery(
    {
      ...DEFAULT_FLEET_FILTERS,
      since: '12h',
      projectId: 'PRJ-1',
      agentId: 'codex',
      state: 'idle',
      includeArchived: true,
    },
    50,
  )
  assert.equal(query, '?since=12h&projectId=PRJ-1&agentId=codex&state=idle&includeArchived=1&limit=50')
  assert.equal(
    buildFleetQuery({ since: '', projectId: '', agentId: '', state: '', includeArchived: true }, 0),
    '?includeArchived=1',
  )
  assert.equal(buildFleetQuery({ since: '', projectId: '', agentId: '', state: '' }, 0), '')
})

test('fleet helpers summarize states, projects, agents and snippets', () => {
  const agents = [
    agent({ sessionId: '1', state: 'running' }),
    agent({ sessionId: '2', state: 'idle' }),
    agent({ sessionId: '3', state: 'failed' }),
    agent({ sessionId: '4', state: 'stopped' }),
  ]
  assert.deepEqual(fleetAgentStateCounts(agents), {
    total: 4,
    running: 1,
    idle: 1,
    failed: 1,
    attention: 2,
  })
  assert.equal(fleetAgentStateLabel('failed'), '失败')
  assert.equal(fleetAgentStateLabel('weird'), 'weird')

  const data = fleet([
    workspace({
      repos: [
        repo({ projectId: 'PRJ-1', code: 'API' }),
        repo({ projectId: 'PRJ-2', code: 'WEB' }),
      ],
      agents: [
        agent({ agentId: 'codex', agentName: 'Codex' }),
        agent({ sessionId: 'b', agentId: 'claude', agentName: 'Claude' }),
      ],
    }),
  ])
  assert.deepEqual(collectFleetProjects(data), [
    { projectId: 'PRJ-1', code: 'API' },
    { projectId: 'PRJ-2', code: 'WEB' },
  ])
  assert.deepEqual(collectFleetAgents(data), [
    { agentId: 'codex', name: 'Codex' },
    { agentId: 'claude', name: 'Claude' },
  ])

  assert.equal(truncateSnippet('  hello   world  '), 'hello world')
  assert.equal(truncateSnippet('x'.repeat(210), 200).length, 200)
  assert.equal(truncateSnippet(''), '')
  assert.equal(worktreeBaseName('/a/b/c'), 'c')
  assert.equal(worktreeBaseName('C:\\work\\tree'), 'tree')
  assert.equal(worktreeBaseName(null), '')
  assert.equal(dirtyLabel(true), '有未提交改动')
  assert.equal(dirtyLabel(false), '干净')
  assert.equal(dirtyLabel(null), '未知')
})
