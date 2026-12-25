import { UsageError } from './errors.mjs'
import { assertAllowedFlags, hasFlag, singleFlag } from './args.mjs'
import { formatTable, truncate } from './format.mjs'
import { parseIntegerFlag, requireNoExtra } from './studio-common.mjs'

const TERMINAL_AGENT_STATES = new Set(['exited', 'failed', 'stopped', 'unknown'])

function workspaceSearchText(workspace) {
  const parts = [workspace?.id, workspace?.name]
  for (const repo of Array.isArray(workspace?.repos) ? workspace.repos : []) {
    parts.push(
      repo?.code,
      repo?.projectCode,
      repo?.projectId,
      repo?.branch,
      repo?.path,
      repo?.worktreePath,
    )
  }
  for (const agent of Array.isArray(workspace?.agents) ? workspace.agents : []) {
    parts.push(
      agent?.sessionId,
      agent?.title,
      agent?.agentId,
      agent?.agentName,
      agent?.model,
      agent?.lastUserMessage,
      agent?.lastAssistantMessage,
    )
  }
  for (const browser of Array.isArray(workspace?.browsers) ? workspace.browsers : []) {
    parts.push(browser?.browserId, browser?.title, browser?.url)
  }
  for (const run of Array.isArray(workspace?.collabRuns) ? workspace.collabRuns : []) {
    parts.push(run?.runId, run?.title, run?.state)
  }
  return parts
    .filter((value) => typeof value === 'string' && value)
    .join(' ')
    .toLowerCase()
}

function recomputeTotals(workspaces) {
  const agents = workspaces.flatMap((workspace) =>
    Array.isArray(workspace?.agents) ? workspace.agents : [],
  )
  const runs = workspaces.flatMap((workspace) =>
    Array.isArray(workspace?.collabRuns) ? workspace.collabRuns : [],
  )
  return {
    workspaces: workspaces.length,
    activeAgents: agents.filter((agent) => !TERMINAL_AGENT_STATES.has(String(agent?.state ?? ''))).length,
    runningAgents: agents.filter((agent) => agent?.state === 'running').length,
    openRuns: runs.filter((run) => !['completed', 'canceled'].includes(String(run?.state ?? ''))).length,
  }
}

function activitySummary(workspace) {
  const parts = []
  const browsers = Array.isArray(workspace?.browsers) ? workspace.browsers : []
  const runs = Array.isArray(workspace?.collabRuns) ? workspace.collabRuns : []
  if (browsers.length > 0) parts.push(`浏览器 ${browsers.length}`)
  if (runs.length > 0) parts.push(`Run ${runs.length}`)
  return parts.join(' · ')
}

function renderHuman(data) {
  const workspaces = Array.isArray(data?.workspaces) ? data.workspaces : []
  const totals = data?.totals ?? {}
  const header = [
    `生成: ${data?.generatedAt ?? '-'}`,
    `工作区: ${totals.workspaces ?? workspaces.length}`,
    `活跃 Agent: ${totals.activeAgents ?? 0}`,
    `运行中: ${totals.runningAgents ?? 0}`,
    `开放 Run: ${totals.openRuns ?? 0}`,
  ].join(' · ')
  if (workspaces.length === 0) {
    return `${header}\n暂无工作区或 Agent 运行数据`
  }
  const rows = []
  for (const workspace of workspaces) {
    const name = workspace?.name ?? workspace?.id ?? '-'
    const repos = Array.isArray(workspace?.repos) ? workspace.repos : []
    const repoSummary =
      repos
        .map((repo) => {
          const code = repo?.code ?? repo?.projectCode ?? repo?.projectId ?? '?'
          const branch = repo?.branch ? `@${repo.branch}` : ''
          const marker = `${repo?.dirty ? '*' : ''}${repo?.stale ? '?' : ''}`
          return `${code}${branch}${marker}`
        })
        .join(', ') || '-'
    const agents = Array.isArray(workspace?.agents) ? workspace.agents : []
    if (agents.length === 0) {
      rows.push([
        truncate(name, 22),
        truncate(repoSummary, 34),
        '-',
        '-',
        '-',
        truncate(activitySummary(workspace) || '无活跃 Agent', 52),
      ])
      continue
    }
    for (const agent of agents) {
      const agentName = agent?.agentName ?? agent?.agentId ?? '-'
      const state = `${agent?.state ?? '-'}${agent?.mode ? `/${agent.mode}` : ''}`
      const attention = agent?.needsAttention
        ? agent?.unread
          ? '! 未读'
          : '!'
        : agent?.unread
          ? '未读'
          : ''
      const summaryParts = []
      if (agent?.title) summaryParts.push(agent.title)
      const last = agent?.lastAssistantMessage ?? agent?.lastUserMessage ?? ''
      if (last) summaryParts.push(last)
      rows.push([
        truncate(name, 22),
        truncate(repoSummary, 34),
        truncate(agentName, 18),
        truncate(state, 18),
        attention || '-',
        truncate(summaryParts.join(' · '), 56) || '-',
      ])
    }
  }
  const lines = [header, formatTable(['工作区', '仓库/分支', 'Agent', '状态/形态', '需关注', '摘要'], rows)]
  const activityLines = []
  for (const workspace of workspaces) {
    const name = workspace?.name ?? workspace?.id ?? '-'
    const browsers = Array.isArray(workspace?.browsers) ? workspace.browsers : []
    const runs = Array.isArray(workspace?.collabRuns) ? workspace.collabRuns : []
    if (browsers.length > 0) {
      const titles = browsers
        .slice(0, 3)
        .map((browser) => truncate(browser?.title ?? browser?.url ?? browser?.browserId ?? '-', 32))
        .join('、')
      activityLines.push(`浏览器 ${name}: ${titles}${browsers.length > 3 ? ` 等 ${browsers.length} 个` : ''}`)
    }
    if (runs.length > 0) {
      const titles = runs
        .slice(0, 3)
        .map(
          (run) =>
            `${truncate(run?.title ?? run?.runId ?? '-', 28)}（${run?.state ?? '-'}，任务 ${run?.openTasks ?? 0}，Worker ${run?.activeWorkers ?? 0}）`,
        )
        .join('、')
      activityLines.push(`Run ${name}: ${titles}${runs.length > 3 ? ` 等 ${runs.length} 个` : ''}`)
    }
  }
  if (activityLines.length > 0) lines.push(...activityLines)
  return lines.join('\n')
}

export async function cmdFleet(ctx) {
  assertAllowedFlags(ctx.flags, [
    '--since',
    '--project',
    '--state',
    '--agent',
    '--limit',
    '--include-archived',
    '--filter',
    '--needs-attention',
  ])
  requireNoExtra(ctx.positionals, 'fleet')
  const since = singleFlag(ctx.flags, '--since')
  if (since !== undefined && !since.trim()) throw new UsageError('--since 不能为空')
  const state = singleFlag(ctx.flags, '--state')
  if (state !== undefined && !state.trim()) throw new UsageError('--state 不能为空')
  const limit = parseIntegerFlag(ctx.flags, '--limit', { min: 1, max: 500 })
  const query = {}
  if (since !== undefined) query.since = since.trim()
  const projectId = singleFlag(ctx.flags, '--project')
  if (projectId !== undefined && projectId.trim()) query.projectId = projectId.trim()
  const agentId = singleFlag(ctx.flags, '--agent')
  if (agentId !== undefined && agentId.trim()) query.agentId = agentId.trim()
  if (state !== undefined) query.state = state.trim()
  if (limit !== undefined) query.limit = limit
  if (hasFlag(ctx.flags, '--include-archived')) query.includeArchived = '1'

  const textFilter = singleFlag(ctx.flags, '--filter')
  const needsAttention = hasFlag(ctx.flags, '--needs-attention')
  if (needsAttention) query.needsAttention = '1'
  const result = await ctx.client.get('/studio/fleet', { query })
  const raw =
    result && typeof result === 'object' && !Array.isArray(result)
      ? {
          generatedAt: result.generatedAt ?? null,
          workspaces: Array.isArray(result.workspaces) ? result.workspaces : [],
          totals: result.totals ?? {},
        }
      : { generatedAt: null, workspaces: [], totals: {} }

  let data = raw
  if (
    (textFilter !== undefined && textFilter.trim()) ||
    needsAttention
  ) {
    const needle = textFilter !== undefined ? textFilter.trim().toLowerCase() : ''
    const filtered = []
    for (const workspace of raw.workspaces) {
      if (needle && !workspaceSearchText(workspace).includes(needle)) continue
      const agents = Array.isArray(workspace?.agents) ? workspace.agents : []
      if (needsAttention) {
        const attentionAgents = agents.filter((agent) => agent?.needsAttention)
        if (attentionAgents.length === 0) continue
        filtered.push({ ...workspace, agents: attentionAgents })
      } else {
        filtered.push(workspace)
      }
    }
    data = {
      ...raw,
      workspaces: filtered,
      totals: recomputeTotals(filtered),
    }
  }
  return { data, human: renderHuman(data) }
}
