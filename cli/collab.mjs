import { CliError, UsageError } from './errors.mjs'
import { assertAllowedFlags, hasFlag, multiFlag, singleFlag } from './args.mjs'
import { formatTable, truncate } from './format.mjs'
import { redactString } from './redact.mjs'
import {
  agentForbidden,
  enc,
  fetchAgentSelf,
  itemsFrom,
  newClientId,
  newIdempotencyKey,
  parseCsvFlag,
  parseEnumFlag,
  parseIntegerFlag,
  parseUnsignedFlag,
  parseWaitSeconds,
  requireNoExtra,
  requirePositional,
  requireRunId,
  selectedRunId,
  sleep,
  unwrapSession,
  waitSession,
  waitTimeoutMs,
} from './studio-common.mjs'

const RUN_STATES = ['open', 'active', 'paused', 'completed', 'canceled']
const TASK_STATES = ['todo', 'in_progress', 'blocked', 'review', 'done', 'canceled']
const GATE_STATES = ['open', 'resolved', 'canceled']
const MESSAGE_KINDS = ['ask', 'reply', 'handoff', 'escalate', 'info', 'result']

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

function normalizeToObject(to) {
  const text = String(to ?? '').trim()
  if (!text) throw new UsageError('--to 不能为空')
  if (text === '@coordinator' || text === 'coordinator') return { kind: 'coordinator' }
  if (text === '@broadcast' || text === 'broadcast') return { kind: 'broadcast' }
  if (text.startsWith('@session:')) {
    const sessionId = text.slice('@session:'.length).trim()
    if (!sessionId) throw new UsageError('--to @session: 缺少 sessionId')
    return { kind: 'session', sessionId }
  }
  if (text.startsWith('@')) {
    throw new UsageError(`未知 --to 目标 ${text}（支持 <sessionId>、@coordinator、@broadcast）`)
  }
  return { kind: 'session', sessionId: text }
}

function normalizeToAgent(to) {
  const text = String(to ?? '').trim()
  if (!text) throw new UsageError('--to 不能为空')
  if (text === '@coordinator' || text === 'coordinator') return '@coordinator'
  if (text === '@broadcast' || text === 'broadcast') return '@broadcast'
  if (text.startsWith('@session:')) {
    const sessionId = text.slice('@session:'.length).trim()
    if (!sessionId) throw new UsageError('--to @session: 缺少 sessionId')
    return sessionId
  }
  if (text.startsWith('@')) {
    throw new UsageError(`未知 --to 目标 ${text}（支持 <sessionId>、@coordinator、@broadcast）`)
  }
  return text
}

function isRouteMissingError(error) {
  return (
    error instanceof CliError &&
    (error.status === 404 ||
      error.status === 405 ||
      error.code === 'HTTP_404' ||
      error.code === 'HTTP_405' ||
      error.code === 'RESOURCE_NOT_FOUND')
  )
}

function taskHuman(task, taskId) {
  return [
    `任务: ${task?.id ?? taskId} · 状态 ${task?.state ?? '-'} · 优先级 ${task?.priority ?? 0} · 版本 ${task?.version ?? '-'}`,
    `标题: ${truncate(task?.title ?? '', 80) || '-'}`,
    `负责人: ${task?.assigneeSessionId ?? '-'} · 父任务: ${task?.parentTaskId ?? '-'}`,
    ...(Array.isArray(task?.labels) && task.labels.length > 0
      ? [`标签: ${task.labels.join(', ')}`]
      : []),
    ...(task?.description ? [`描述: ${truncate(task.description, 200)}`] : []),
    ...(task?.completedAt ? [`完成时间: ${task.completedAt}`] : []),
  ].join('\n')
}

function taskStatsText(source, tasks = []) {
  const stats =
    source && typeof source === 'object' && !Array.isArray(source)
      ? source.taskSummary ?? source.taskStats ?? source
      : null
  if (stats && typeof stats === 'object' && !Array.isArray(stats)) {
    const entries = Object.entries(stats).filter(
      ([key, value]) =>
        typeof value === 'number' && value > 0 && !['total', 'open'].includes(key),
    )
    if (entries.length > 0) return entries.map(([key, value]) => `${key}:${value}`).join(' ')
    const total = stats.total ?? stats.open
    if (typeof total === 'number') return `total:${total}`
  }
  if (Array.isArray(tasks) && tasks.length > 0) {
    const counts = new Map()
    for (const task of tasks) {
      const state = String(task?.state ?? 'todo')
      counts.set(state, (counts.get(state) ?? 0) + 1)
    }
    return [...counts.entries()].map(([key, value]) => `${key}:${value}`).join(' ')
  }
  return '-'
}

function normalizeInbox(result) {
  const raw = asObject(result)
  return {
    ...raw,
    messages: Array.isArray(raw.messages) ? raw.messages : [],
    tasks: Array.isArray(raw.tasks) ? raw.tasks : [],
    dispatches: Array.isArray(raw.dispatches) ? raw.dispatches : [],
    gates: Array.isArray(raw.gates) ? raw.gates : [],
    cursor: raw.cursor ?? null,
    changed: Boolean(raw.changed),
    serverTime: raw.serverTime ?? null,
  }
}

function renderMessagesTable(messages, limit = 15) {
  const shown = messages.slice(0, limit)
  const lines = [
    formatTable(
      ['消息', '来源', '类型', '状态', '摘要'],
      shown.map((message) => {
        const from =
          message?.fromKind === 'session'
            ? message?.fromSessionId ?? 'session'
            : message?.fromKind ?? message?.from ?? '-'
        const to =
          message?.toKind === 'session'
            ? message?.toSessionId ?? 'session'
            : message?.toKind ?? message?.to ?? ''
        return [
          message?.id ?? '-',
          truncate(`${from}→${to || '-'}`, 28),
          message?.kind ?? '-',
          message?.state ?? '-',
          truncate(message?.body ?? message?.summary ?? '', 72) || '-',
        ]
      }),
    ),
  ]
  if (messages.length > limit) lines.push(`… 其余 ${messages.length - limit} 条消息请使用 --json`)
  return lines
}

function renderInboxHuman(data) {
  const messages = Array.isArray(data?.messages) ? data.messages : []
  const tasks = Array.isArray(data?.tasks) ? data.tasks : []
  const dispatches = Array.isArray(data?.dispatches) ? data.dispatches : []
  const gates = Array.isArray(data?.gates) ? data.gates : []
  const openGates = gates.filter((gate) => gate?.state === 'open')
  const lines = [
    `模式: ${data?.mode ?? (data?.role === 'operator' ? 'operator' : 'agent')} · 会话: ${data?.sessionId ?? '-'} · Run: ${data?.runId ?? data?.run?.id ?? '-'} · 角色: ${data?.role ?? '-'}`,
    `消息 ${messages.length} · 任务 ${tasks.length} · 派发 ${dispatches.length} · 开放 Gate ${openGates.length}${data?.cursor !== undefined && data?.cursor !== null ? ` · 游标 ${data.cursor}` : ''}${data?.changed !== undefined ? ` · 变化 ${data.changed ? '是' : '否'}` : ''}`,
  ]
  if (data?.run?.title || data?.run?.state) {
    lines.push(`Run: ${truncate(data.run.title ?? '', 60) || '-'} · 状态 ${data.run.state ?? '-'}`)
  }
  if (messages.length > 0) lines.push(...renderMessagesTable(messages, 12))
  if (tasks.length > 0) {
    lines.push(
      formatTable(
        ['任务', '状态', '优先级', '负责人', '标题'],
        tasks.slice(0, 10).map((task) => [
          task?.id ?? '-',
          task?.state ?? '-',
          task?.priority ?? 0,
          task?.assigneeSessionId ?? '-',
          truncate(task?.title ?? '', 36) || '-',
        ]),
      ),
    )
    if (tasks.length > 10) lines.push(`… 其余 ${tasks.length - 10} 个任务请使用 --json`)
  }
  if (openGates.length > 0) {
    lines.push(
      formatTable(
        ['开放 Gate', '任务', '标题'],
        openGates.slice(0, 8).map((gate) => [
          gate?.id ?? '-',
          gate?.taskId ?? '-',
          truncate(gate?.title ?? '', 44) || '-',
        ]),
      ),
    )
  }
  return lines.join('\n')
}

function renderRunDetail(detail) {
  const raw = asObject(detail)
  const run = asObject(raw.run ?? raw)
  if (!run.id && !run.title) return '没有 Run 数据'
  const lines = [
    `Run: ${run.id ?? '-'} · ${truncate(run.title ?? '', 60) || '-'} · 状态 ${run.state ?? '-'}${run.version !== undefined ? ` · v${run.version}` : ''}`,
  ]
  if (run.goal) lines.push(`目标: ${truncate(run.goal, 140)}`)
  if (run.coordinatorSessionId) lines.push(`Coordinator 会话: ${run.coordinatorSessionId}`)
  const participants = Array.isArray(raw.participants) ? raw.participants : []
  if (participants.length > 0) {
    const text = participants
      .slice(0, 8)
      .map(
        (participant) =>
          `${participant?.role ?? '?'}:${participant?.sessionId ?? participant?.id ?? '?'}${participant?.leftAt ? '(已离开)' : ''}`,
      )
      .join(', ')
    lines.push(`参与者(${participants.length}): ${text}${participants.length > 8 ? ' …' : ''}`)
  }
  const tasks = Array.isArray(raw.tasks) ? raw.tasks : []
  if (tasks.length > 0) {
    lines.push(`任务(${tasks.length}): ${taskStatsText(raw, tasks)}`)
    lines.push(
      formatTable(
        ['任务', '状态', '优先级', '负责人', '标题'],
        tasks.slice(0, 15).map((task) => [
          task?.id ?? '-',
          task?.state ?? '-',
          task?.priority ?? 0,
          task?.assigneeSessionId ?? '-',
          truncate(task?.title ?? '', 36) || '-',
        ]),
      ),
    )
    if (tasks.length > 15) lines.push(`… 其余 ${tasks.length - 15} 个任务请使用 --json`)
  } else if (raw.taskSummary) {
    lines.push(`任务统计: ${taskStatsText(raw, [])}`)
  }
  const dispatches = Array.isArray(raw.dispatches) ? raw.dispatches : []
  if (dispatches.length > 0) {
    lines.push(
      formatTable(
        ['派发', '模式', '状态', '任务', 'Worker/接收', 'fence'],
        dispatches.slice(0, 12).map((dispatch) => [
          dispatch?.id ?? '-',
          dispatch?.mode ?? '-',
          dispatch?.state ?? '-',
          dispatch?.taskId ?? '-',
          dispatch?.workerSessionId ?? dispatch?.recipientSessionId ?? '-',
          dispatch?.fenceEpoch ?? 0,
        ]),
      ),
    )
    if (dispatches.length > 12) lines.push(`… 其余 ${dispatches.length - 12} 个派发请使用 --json`)
  }
  const gates = Array.isArray(raw.gates) ? raw.gates : []
  if (gates.length > 0) {
    lines.push(
      formatTable(
        ['Gate', '状态', '任务', '标题', '解决'],
        gates.slice(0, 12).map((gate) => {
          const resolution =
            typeof gate?.resolution === 'string'
              ? gate.resolution
              : gate?.resolution?.resolution ?? gate?.resolution?.note ?? ''
          return [
            gate?.id ?? '-',
            gate?.state ?? '-',
            gate?.taskId ?? '-',
            truncate(gate?.title ?? '', 32) || '-',
            truncate(resolution, 24) || '-',
          ]
        }),
      ),
    )
    if (gates.length > 12) lines.push(`… 其余 ${gates.length - 12} 个 Gate 请使用 --json`)
  }
  const messages = Array.isArray(raw.messages) ? raw.messages : []
  if (messages.length > 0) lines.push(...renderMessagesTable(messages, 8))
  if (raw.unreadCount !== undefined) lines.push(`未读计数: ${raw.unreadCount}`)
  return lines.join('\n')
}

async function findMessageInRun(ctx, runId, messageId) {
  let cursor
  for (let page = 0; page < 25; page += 1) {
    const query = { limit: 200 }
    if (cursor !== undefined && cursor !== null && cursor !== '') query.after = cursor
    const result = await ctx.client.get(`/studio/collab/runs/${enc(runId)}/messages`, { query })
    const items = itemsFrom(result)
    const match = items.find((item) => item?.id === messageId)
    if (match) return match
    const next = result?.nextCursor ?? result?.nextAfter ?? null
    if (!next || next === cursor) break
    cursor = next
  }
  return null
}

async function resolveTargetSessionForMessage(ctx, runId, toObject, result) {
  const fromMessage = result?.message?.toSessionId ?? result?.toSessionId
  if (typeof fromMessage === 'string' && fromMessage) return fromMessage
  if (toObject?.kind === 'session' && toObject.sessionId) return toObject.sessionId
  if (toObject?.kind === 'coordinator') {
    try {
      const detail = await ctx.client.get(`/studio/collab/runs/${enc(runId)}`)
      const run = detail?.run ?? detail
      const id = run?.coordinatorSessionId ?? detail?.coordinatorSessionId ?? null
      return typeof id === 'string' && id ? id : null
    } catch {
      return null
    }
  }
  return null
}

async function waitAfterSend(ctx, result, toObject, runId) {
  const targetSessionId = await resolveTargetSessionForMessage(ctx, runId, toObject, result)
  const messageState = result?.message?.state
  if (messageState === 'failed') {
    return { ...asObject(result), applied: false, waited: true, status: 'failed' }
  }
  if (!targetSessionId) {
    return { ...asObject(result), applied: false, waited: true, status: 'no_target_session' }
  }
  const timeoutMs = waitTimeoutMs(ctx)
  const outcome = await waitSession(ctx, targetSessionId, { until: 'idle', timeoutMs })
  if (outcome.status === 'ok') {
    return {
      ...asObject(result),
      applied: true,
      waited: true,
      sessionState: outcome.state,
      session: outcome.session,
    }
  }
  if (outcome.status === 'ended') {
    return {
      ...asObject(result),
      applied: false,
      waited: true,
      status: 'offline',
      sessionState: outcome.state,
      session: outcome.session,
    }
  }
  throw new CliError(`等待目标会话空闲超时（${timeoutMs}ms）`, {
    exitCode: 1,
    code: 'WAIT_TIMEOUT',
    details: {
      runId,
      sessionId: targetSessionId,
      messageId: result?.message?.id ?? null,
      state: outcome.state,
      applied: false,
      timedOut: true,
    },
  })
}

async function performSend(ctx, input) {
  const kind = input.kind
  if (!MESSAGE_KINDS.includes(kind)) {
    throw new UsageError(`--kind 仅支持 ${MESSAGE_KINDS.join('、')}`)
  }
  const bodyText = String(input.body ?? '')
  if (!bodyText.trim()) throw new UsageError('--body 不能为空')
  const clientIdFlag = input.clientId
  const clientId = clientIdFlag !== undefined ? String(clientIdFlag).trim() : newClientId('cli')
  if (!clientId) throw new UsageError('--client-id 不能为空')
  const taskId = input.taskId
  const replyTo = input.replyTo
  const noDeliver = Boolean(input.noDeliver)
  const wait = Boolean(input.wait)

  if (ctx.agentMode) {
    if (noDeliver) throw new UsageError('--no-deliver 仅 operator 模式支持')
    const body = {
      to: normalizeToAgent(input.to),
      kind,
      body: bodyText,
      ...(taskId !== undefined && taskId !== '' ? { taskId } : {}),
      ...(replyTo !== undefined && replyTo !== '' ? { replyTo } : {}),
      clientId,
      ...(wait ? { wait: true } : {}),
    }
    const result = await ctx.client.post('/studio/agent-control/collab/messages', body, {
      idempotencyKey: newIdempotencyKey(),
    })
    const data = asObject(result)
    return wait ? { ...data, waited: true } : data
  }

  const runId = input.runId
  if (!runId) throw new UsageError('缺少 Collab Run：请使用 --run <runId> 或设置 MATRIX_COLLAB_RUN_ID')
  const toObject = normalizeToObject(input.to)
  const body = {
    kind,
    to: toObject,
    body: bodyText,
    clientId,
    ...(taskId !== undefined && taskId !== '' ? { taskId } : {}),
    ...(replyTo !== undefined && replyTo !== '' ? { replyTo } : {}),
    ...(noDeliver ? { deliver: false } : {}),
  }
  const result = await ctx.client.post(
    `/studio/collab/runs/${enc(runId)}/messages`,
    body,
    { idempotencyKey: newIdempotencyKey() },
  )
  const data = asObject(result)
  if (!wait) return data
  return waitAfterSend(ctx, data, toObject, runId)
}

function sendHuman(data, fallback = {}) {
  const message = data?.message ?? fallback.message ?? {}
  const lines = [
    `已发送消息 ${message?.id ?? '-'}（kind=${message?.kind ?? fallback.kind ?? '-'} · state=${message?.state ?? fallback.state ?? '-'}）`,
  ]
  if (message?.toSessionId) lines.push(`目标会话: ${message.toSessionId}`)
  if (data?.delivery) {
    const delivery = asObject(data.delivery)
    lines.push(`投递: ${delivery.state ?? delivery.sessionState ?? '-'}`)
  }
  if (data?.idempotentReplay) lines.push('幂等重放：返回既有结果')
  if (data?.waited) {
    if (data.status === 'offline') {
      lines.push('等待结果：目标会话离线，消息已保存为 queued')
    } else if (data.status === 'no_target_session') {
      lines.push('等待结果：消息未定向到单个会话（已保存）')
    } else if (data.applied === true) {
      lines.push(`等待结果：已应用（applied${data.sessionState ? ` · 会话=${data.sessionState}` : ''}）`)
    } else if (data.applied === false) {
      lines.push(`等待结果：未应用（${data.status ?? 'unknown'}${data.sessionState ? ` · 会话=${data.sessionState}` : ''}）`)
    } else {
      lines.push('等待结果：已提交等待')
    }
  }
  return lines.join('\n')
}

async function cmdRun(ctx, rest) {
  const action = rest[0]
  const args = rest.slice(1)
  if (!action) {
    throw new UsageError(
      'collab run 需要子命令：create|current|list|show|use|close',
    )
  }
  if (action === 'create') {
    if (ctx.agentMode) throw agentForbidden('创建 Collab Run')
    assertAllowedFlags(ctx.flags, [
      '--space',
      '--title',
      '--goal',
      '--coordinator',
      '--mode',
      '--model',
      '--effort',
      '--worktree-mode',
    ])
    requireNoExtra(args, 'collab run create')
    const spaceId = singleFlag(ctx.flags, '--space', { required: true }).trim()
    const title = singleFlag(ctx.flags, '--title', { required: true }).trim()
    if (!spaceId) throw new UsageError('--space 不能为空')
    if (!title) throw new UsageError('--title 不能为空')
    const goal = singleFlag(ctx.flags, '--goal')
    const coordinatorAgent = singleFlag(ctx.flags, '--coordinator')
    const mode = parseEnumFlag(ctx.flags, '--mode', ['chat', 'terminal'])
    const model = singleFlag(ctx.flags, '--model')
    const effort = parseEnumFlag(ctx.flags, '--effort', ['low', 'medium', 'high'])
    const worktreeMode = parseEnumFlag(ctx.flags, '--worktree-mode', [
      'new',
      'dedicated',
      'reuse',
    ])
    if (
      !coordinatorAgent &&
      (mode !== undefined ||
        model !== undefined ||
        effort !== undefined ||
        worktreeMode !== undefined)
    ) {
      throw new UsageError(
        '--mode/--model/--effort/--worktree-mode 需要与 --coordinator <agentId> 一起使用',
      )
    }
    const body = {
      spaceId,
      title,
      ...(goal !== undefined ? { goal } : {}),
    }
    if (coordinatorAgent !== undefined) {
      const agentId = coordinatorAgent.trim()
      if (!agentId) throw new UsageError('--coordinator 不能为空')
      body.coordinator = {
        agentId,
        ...(mode !== undefined ? { mode } : {}),
        ...(model !== undefined ? { model } : {}),
        ...(effort !== undefined ? { effort } : {}),
        ...(worktreeMode !== undefined ? { worktreeMode } : {}),
      }
      body.startCoordinator = true
    }
    const result = await ctx.client.post('/studio/collab/runs', body, {
      idempotencyKey: newIdempotencyKey(),
    })
    const raw = asObject(result)
    const run = raw.run ?? (raw.id ? raw : null)
    const data = {
      ...raw,
      ...(run ? { run } : {}),
      ...(raw.coordinatorSession ? { coordinatorSession: raw.coordinatorSession } : {}),
    }
    const lines = [
      `已创建 Collab Run ${run?.id ?? '-'} · ${truncate(run?.title ?? title, 60)} · 状态 ${run?.state ?? '-'}`,
    ]
    if (raw.coordinatorSession?.id) lines.push(`Coordinator 会话: ${raw.coordinatorSession.id}`)
    return { data, human: lines.join('\n') }
  }
  if (action === 'current') {
    assertAllowedFlags(ctx.flags, ['--run'])
    requireNoExtra(args, 'collab run current')
    const selected = selectedRunId(ctx)
    if (ctx.agentMode) {
      const self = await fetchAgentSelf(ctx)
      const runId = selected.runId ?? self.runId ?? null
      let run = null
      let inboxError = null
      if (runId) {
        try {
          const inbox = normalizeInbox(
            await ctx.client.get('/studio/agent-control/collab/inbox'),
          )
          run = inbox.run ?? null
        } catch (error) {
          if (error instanceof CliError) {
            inboxError = { code: error.code, message: error.message, status: error.status }
          } else {
            throw error
          }
        }
      }
      const source = selected.runId
        ? selected.source
        : self.runId
          ? 'agent-control'
          : 'none'
      const data = {
        mode: 'agent',
        sessionId: self.sessionId ?? ctx.agentSessionId ?? null,
        runId,
        role: self.role ?? null,
        source,
        self: self.raw,
        run,
        ...(inboxError ? { inboxError } : {}),
      }
      const lines = [
        `模式: Agent 会话 · 会话: ${data.sessionId ?? '-'} · Run: ${runId ?? '-'} · 角色: ${data.role ?? '-'} · 来源: ${source}`,
      ]
      if (run) lines.push(`Run: ${truncate(run.title ?? '', 60) || '-'} · 状态 ${run.state ?? '-'}`)
      return { data, human: lines.join('\n') }
    }
    const runId = selected.runId ?? null
    let detail = null
    if (runId) {
      const result = await ctx.client.get(`/studio/collab/runs/${enc(runId)}`)
      detail = asObject(result)
    }
    const data = {
      mode: 'operator',
      sessionId: null,
      runId,
      role: 'operator',
      source: runId ? selected.source : 'none',
      run: detail?.run ?? (detail?.id ? detail : null),
      detail,
    }
    const lines = [
      `模式: operator · 会话: ${data.sessionId ?? '-'} · Run: ${runId ?? '-'} · 角色: operator · 来源: ${data.source}`,
    ]
    if (data.run) {
      lines.push(`Run: ${truncate(data.run.title ?? '', 60) || '-'} · 状态 ${data.run.state ?? '-'}`)
    } else {
      lines.push('当前未选择 Collab Run（使用 --run <runId> 或设置 MATRIX_COLLAB_RUN_ID）')
    }
    return { data, human: lines.join('\n') }
  }
  if (action === 'list') {
    assertAllowedFlags(ctx.flags, ['--space', '--state', '--limit', '--cursor'])
    requireNoExtra(args, 'collab run list')
    const state = parseEnumFlag(ctx.flags, '--state', RUN_STATES)
    const limit = parseIntegerFlag(ctx.flags, '--limit', { min: 1, max: 200 })
    if (ctx.agentMode) {
      const self = await fetchAgentSelf(ctx)
      let run = null
      if (self.runId) {
        try {
          const inbox = normalizeInbox(
            await ctx.client.get('/studio/agent-control/collab/inbox'),
          )
          run = inbox.run ?? null
        } catch {
          run = null
        }
      }
      const items = run ? [run] : []
      const human =
        items.length === 0
          ? '当前 Agent 会话没有绑定 Collab Run'
          : formatTable(
              ['Run', '标题', '状态', '任务统计', '活跃 Worker'],
              items.map((item) => [
                item?.id ?? '-',
                truncate(item?.title ?? '', 36) || '-',
                item?.state ?? '-',
                taskStatsText(item, item?.tasks),
                item?.activeWorkers ?? '-',
              ]),
            )
      return { data: { items, nextCursor: null }, human }
    }
    const query = {}
    const spaceId = singleFlag(ctx.flags, '--space')
    if (spaceId !== undefined && spaceId.trim()) query.spaceId = spaceId.trim()
    if (state !== undefined) query.state = state
    if (limit !== undefined) query.limit = limit
    const cursor = singleFlag(ctx.flags, '--cursor')
    if (cursor !== undefined && cursor !== '') query.cursor = cursor
    const result = await ctx.client.get('/studio/collab/runs', { query })
    const items = itemsFrom(result)
    const human =
      items.length === 0
        ? '暂无 Collab Run'
        : formatTable(
            ['Run', '标题', '状态', '参与', '任务统计', '活跃 Worker'],
            items.map((run) => [
              run?.id ?? '-',
              truncate(run?.title ?? '', 32) || '-',
              run?.state ?? '-',
              run?.participantCount ?? '-',
              taskStatsText(run, run?.tasks),
              run?.activeWorkers ?? '-',
            ]),
          )
    return {
      data: {
        ...(result && typeof result === 'object' && !Array.isArray(result) ? result : {}),
        items,
        nextCursor: result?.nextCursor ?? null,
      },
      human,
    }
  }
  if (action === 'show') {
    assertAllowedFlags(ctx.flags, ['--run'])
    const positional = args[0]
    if (positional !== undefined) requireNoExtra(args.slice(1), 'collab run show')
    if (ctx.agentMode) {
      const self = await fetchAgentSelf(ctx)
      const selected = selectedRunId(ctx, { positional })
      const runId = selected.runId ?? self.runId ?? null
      if (!runId) {
        throw new UsageError('当前 Agent 会话未绑定 Collab Run，且未传 --run <runId>')
      }
      const inbox = normalizeInbox(
        await ctx.client.get('/studio/agent-control/collab/inbox'),
      )
      const data = {
        sessionId: self.sessionId ?? ctx.agentSessionId ?? null,
        runId,
        role: self.role ?? null,
        run: inbox.run ?? null,
        tasks: inbox.tasks,
        dispatches: inbox.dispatches,
        gates: inbox.gates,
        messages: inbox.messages,
        cursor: inbox.cursor,
        ...(inbox.participants ? { participants: inbox.participants } : {}),
        ...(inbox.unreadCount !== undefined ? { unreadCount: inbox.unreadCount } : {}),
      }
      return { data, human: renderRunDetail(data) }
    }
    const selected = selectedRunId(ctx, { positional })
    if (!selected.runId) {
      throw new UsageError('collab run show 需要 <runId> 或 --run <runId> 或 MATRIX_COLLAB_RUN_ID')
    }
    const runId = selected.runId
    const result = asObject(await ctx.client.get(`/studio/collab/runs/${enc(runId)}`))
    const run = result.run ?? (result.id ? result : null)
    return {
      data: { ...result, run },
      human: renderRunDetail(result),
    }
  }
  if (action === 'use') {
    assertAllowedFlags(ctx.flags, [])
    const runId = requirePositional(args, 0, '<runId>')
    requireNoExtra(args.slice(1), 'collab run use')
    return {
      data: {
        runId,
        variable: 'MATRIX_COLLAB_RUN_ID',
        env: { MATRIX_COLLAB_RUN_ID: runId },
        source: 'use',
      },
    }
  }
  if (action === 'close') {
    if (ctx.agentMode) throw agentForbidden('关闭 Collab Run')
    assertAllowedFlags(ctx.flags, ['--run', '--force'])
    const positional = args[0]
    if (positional !== undefined) requireNoExtra(args.slice(1), 'collab run close')
    const selected = selectedRunId(ctx, { positional })
    if (!selected.runId) {
      throw new UsageError('collab run close 需要 [<runId>] 或 --run <runId> 或 MATRIX_COLLAB_RUN_ID')
    }
    const runId = selected.runId
    const force = hasFlag(ctx.flags, '--force')
    const patched = asObject(
      await ctx.client.patch(
        `/studio/collab/runs/${enc(runId)}`,
        { state: force ? 'canceled' : 'completed' },
        { idempotencyKey: newIdempotencyKey() },
      ),
    )
    let reset = null
    if (force) {
      reset = asObject(
        await ctx.client.post(
          `/studio/collab/runs/${enc(runId)}/reset`,
          { confirm: true },
          { idempotencyKey: newIdempotencyKey() },
        ),
      )
    }
    const run = reset?.run ?? patched?.run ?? (patched?.id ? patched : null)
    const data = {
      ...(run ? { run } : {}),
      ...(force ? { reset } : {}),
    }
    const human = `已${force ? '强制取消' : '完成'}并关闭 Collab Run ${run?.id ?? runId}${run?.state ? ` · 状态 ${run.state}` : ''}`
    return { data, human }
  }
  throw new UsageError(`未知 collab run 子命令：${action}（支持 create、current、list、show、use、close）`)
}

async function cmdSend(ctx, rest) {
  assertAllowedFlags(ctx.flags, [
    '--run',
    '--to',
    '--kind',
    '--body',
    '--task',
    '--reply-to',
    '--client-id',
    '--no-deliver',
    '--wait',
  ])
  requireNoExtra(rest, 'collab send')
  const to = singleFlag(ctx.flags, '--to', { required: true })
  const kind = parseEnumFlag(ctx.flags, '--kind', MESSAGE_KINDS, { required: true })
  const body = singleFlag(ctx.flags, '--body', { required: true })
  const taskId = singleFlag(ctx.flags, '--task')
  const replyTo = singleFlag(ctx.flags, '--reply-to')
  const clientId = singleFlag(ctx.flags, '--client-id')
  const noDeliver = hasFlag(ctx.flags, '--no-deliver')
  const wait = hasFlag(ctx.flags, '--wait')
  const runId = ctx.agentMode
    ? undefined
    : requireRunId(ctx, { label: 'collab send' }).runId
  const data = await performSend(ctx, {
    runId,
    to,
    kind,
    body,
    taskId,
    replyTo,
    clientId,
    noDeliver,
    wait,
  })
  return { data, human: sendHuman(data, { kind }) }
}

async function cmdAsk(ctx, rest) {
  assertAllowedFlags(ctx.flags, ['--run', '--body', '--task', '--client-id'])
  requireNoExtra(rest, 'collab ask')
  const body = singleFlag(ctx.flags, '--body', { required: true })
  const taskId = singleFlag(ctx.flags, '--task')
  const clientId = singleFlag(ctx.flags, '--client-id')
  const runId = ctx.agentMode
    ? undefined
    : requireRunId(ctx, { label: 'collab ask' }).runId
  const data = await performSend(ctx, {
    runId,
    to: '@coordinator',
    kind: 'ask',
    body,
    taskId,
    clientId,
    noDeliver: false,
    wait: false,
  })
  return { data, human: sendHuman(data, { kind: 'ask' }) }
}

async function cmdReply(ctx, rest) {
  assertAllowedFlags(ctx.flags, ['--run', '--body', '--client-id'])
  const messageId = requirePositional(rest, 0, '<messageId>')
  requireNoExtra(rest.slice(1), 'collab reply')
  const bodyText = singleFlag(ctx.flags, '--body', { required: true })
  if (!bodyText.trim()) throw new UsageError('--body 不能为空')
  const clientIdFlag = singleFlag(ctx.flags, '--client-id')
  const clientId = clientIdFlag !== undefined ? clientIdFlag.trim() : newClientId('cli')
  if (!clientId) throw new UsageError('--client-id 不能为空')
  if (ctx.agentMode) {
    const result = await ctx.client.post(
      `/studio/agent-control/collab/messages/${enc(messageId)}/reply`,
      { body: bodyText, clientId },
      { idempotencyKey: newIdempotencyKey() },
    )
    const data = asObject(result)
    const created = data.message ?? {}
    return {
      data,
      human: `已回复消息 ${messageId} · 新消息 ${created?.id ?? '-'}（kind=${created?.kind ?? 'reply'} · state=${created?.state ?? '-'}）`,
    }
  }
  const runId = requireRunId(ctx, { label: 'collab reply' }).runId
  const parent = await findMessageInRun(ctx, runId, messageId)
  if (!parent) {
    throw new CliError(`未找到消息 ${messageId}`, {
      exitCode: 1,
      code: 'MESSAGE_NOT_FOUND',
      details: { runId, messageId },
    })
  }
  const toObject =
    parent.fromKind === 'session' && parent.fromSessionId
      ? { kind: 'session', sessionId: parent.fromSessionId }
      : { kind: 'coordinator' }
  const body = {
    kind: 'reply',
    to: toObject,
    body: bodyText,
    replyTo: messageId,
    clientId,
    ...(parent.taskId ? { taskId: parent.taskId } : {}),
  }
  const result = await ctx.client.post(
    `/studio/collab/runs/${enc(runId)}/messages`,
    body,
    { idempotencyKey: newIdempotencyKey() },
  )
  const data = asObject(result)
  const created = data.message ?? {}
  return {
    data,
    human: `已回复消息 ${messageId} · 新消息 ${created?.id ?? '-'}（kind=${created?.kind ?? 'reply'} · state=${created?.state ?? '-'}）`,
  }
}

async function fetchOperatorInbox(ctx, runId, { after, unread, changed }) {
  const detail = asObject(await ctx.client.get(`/studio/collab/runs/${enc(runId)}`))
  const query = { limit: 200 }
  if (after !== undefined && after !== '') query.after = after
  const messageResult = await ctx.client.get(
    `/studio/collab/runs/${enc(runId)}/messages`,
    { query },
  )
  let messages = itemsFrom(messageResult)
  if (unread) {
    messages = messages.filter(
      (message) =>
        !message?.readAt &&
        !['read', 'replied', 'archived'].includes(String(message?.state ?? '')),
    )
  }
  const tasks = Array.isArray(detail.tasks) ? detail.tasks : []
  const dispatches = Array.isArray(detail.dispatches) ? detail.dispatches : []
  const gates = Array.isArray(detail.gates) ? detail.gates : []
  const openGates = Array.isArray(detail.openGates)
    ? detail.openGates
    : gates.filter((gate) => gate?.state === 'open')
  const messageObj = asObject(messageResult)
  return {
    mode: 'operator',
    sessionId: null,
    runId,
    role: 'operator',
    run: detail.run ?? (detail.id ? detail : null),
    messages,
    tasks,
    dispatches,
    gates,
    openGates,
    cursor: messageObj.nextCursor ?? messageObj.nextAfter ?? messageObj.cursor ?? null,
    changed: Boolean(changed),
    unreadCount: detail.unreadCount ?? messages.length,
    serverTime: new Date().toISOString(),
  }
}

function operatorInboxSignature(snapshot) {
  return JSON.stringify([
    snapshot.run?.version,
    snapshot.run?.updatedAt,
    snapshot.run?.state,
    snapshot.messages.map((message) => message?.id ?? message?.rowId ?? message?.createdAt),
    snapshot.tasks.map((task) => `${task?.id}:${task?.version}:${task?.state}`),
    snapshot.dispatches.map((dispatch) => `${dispatch?.id}:${dispatch?.state}:${dispatch?.fenceEpoch}`),
    snapshot.gates.map((gate) => `${gate?.id}:${gate?.state}`),
  ])
}

async function cmdInbox(ctx, rest) {
  assertAllowedFlags(ctx.flags, ['--run', '--unread', '--after', '--wait'])
  requireNoExtra(rest, 'collab inbox')
  const unread = hasFlag(ctx.flags, '--unread')
  const after = singleFlag(ctx.flags, '--after')
  const waitSeconds = parseWaitSeconds(ctx.flags, { max: 25 })
  if (ctx.agentMode) {
    const query = {}
    if (after !== undefined && after !== '') query.after = after
    if (unread) query.unread = '1'
    if (waitSeconds > 0) query.wait = String(waitSeconds)
    const timeoutMs = Math.max(ctx.timeoutMs, Math.round(waitSeconds * 1000) + 5000)
    const result = await ctx.client.get('/studio/agent-control/collab/inbox', {
      query,
      timeoutMs,
    })
    const data = { ...normalizeInbox(result), mode: 'agent' }
    return { data, human: renderInboxHuman(data) }
  }
  const runId = requireRunId(ctx, { label: 'collab inbox' }).runId
  const first = await fetchOperatorInbox(ctx, runId, {
    after,
    unread,
    changed: false,
  })
  if (waitSeconds <= 0) {
    const immediate = {
      ...first,
      changed: first.messages.length > 0,
    }
    return { data: immediate, human: renderInboxHuman(immediate) }
  }
  const baseline = operatorInboxSignature(first)
  const deadline = Date.now() + Math.round(waitSeconds * 1000)
  let latest = first
  while (Date.now() < deadline) {
    if (ctx.signal?.aborted) {
      throw new CliError('已取消', { exitCode: 130, code: 'CANCELLED' })
    }
    await sleep(Math.min(ctx.pollMs, Math.max(1, deadline - Date.now())), ctx.signal)
    latest = await fetchOperatorInbox(ctx, runId, { after, unread, changed: false })
    if (operatorInboxSignature(latest) !== baseline) {
      const data = { ...latest, changed: true }
      return { data, human: renderInboxHuman(data) }
    }
  }
  const data = { ...latest, changed: false }
  return { data, human: renderInboxHuman(data) }
}

async function cmdCheck(ctx, rest) {
  assertAllowedFlags(ctx.flags, ['--run'])
  requireNoExtra(rest, 'collab check')
  if (ctx.agentMode) {
    const self = await fetchAgentSelf(ctx)
    const selected = selectedRunId(ctx)
    const runId = selected.runId ?? self.runId ?? null
    let inbox = null
    let inboxError = null
    if (runId) {
      try {
        inbox = normalizeInbox(
          await ctx.client.get('/studio/agent-control/collab/inbox'),
        )
      } catch (error) {
        if (error instanceof CliError) {
          inboxError = { code: error.code, message: error.message, status: error.status }
        } else {
          throw error
        }
      }
    }
    const data = {
      mode: 'agent',
      sessionId: self.sessionId ?? ctx.agentSessionId ?? null,
      runId,
      role: self.role ?? null,
      self: self.raw,
      permissions: self.permissions,
      inbox,
      ...(inboxError ? { inboxError } : {}),
    }
    const lines = [
      `模式: Agent 会话 · 会话: ${data.sessionId ?? '-'} · Run: ${runId ?? '-'} · 角色: ${data.role ?? '-'}`,
    ]
    if (inbox) {
      const openGates = inbox.gates.filter((gate) => gate?.state === 'open')
      lines.push(
        `消息 ${inbox.messages.length} · 任务 ${inbox.tasks.length} · 派发 ${inbox.dispatches.length} · 开放 Gate ${openGates.length} · 变化 ${inbox.changed ? '是' : '否'}`,
      )
    } else if (inboxError) {
      lines.push(`收件箱不可用：${inboxError.code} ${inboxError.message}`)
    } else {
      lines.push('当前会话未绑定 Collab Run')
    }
    return { data, human: lines.join('\n') }
  }
  const runId = requireRunId(ctx, { label: 'collab check' }).runId
  const detail = asObject(await ctx.client.get(`/studio/collab/runs/${enc(runId)}`))
  const run = detail.run ?? (detail.id ? detail : null)
  const tasks = Array.isArray(detail.tasks) ? detail.tasks : []
  const dispatches = Array.isArray(detail.dispatches) ? detail.dispatches : []
  const gates = Array.isArray(detail.gates) ? detail.gates : []
  const openGates = Array.isArray(detail.openGates)
    ? detail.openGates
    : gates.filter((gate) => gate?.state === 'open')
  const data = {
    mode: 'operator',
    sessionId: null,
    runId,
    role: 'operator',
    run,
    participants: Array.isArray(detail.participants) ? detail.participants : [],
    taskSummary: detail.taskSummary ?? null,
    tasks,
    dispatches,
    gates,
    openGates,
    unreadCount: detail.unreadCount ?? 0,
  }
  const lines = [
    `模式: operator · 会话: - · Run: ${runId} · 角色: operator`,
    `Run: ${truncate(run?.title ?? '', 60) || '-'} · 状态 ${run?.state ?? '-'} · 任务 ${tasks.length} · 派发 ${dispatches.length} · 开放 Gate ${openGates.length} · 未读 ${data.unreadCount}`,
    `任务统计: ${taskStatsText(detail, tasks)}`,
  ]
  return { data, human: lines.join('\n') }
}

async function cmdTask(ctx, rest) {
  const action = rest[0]
  const args = rest.slice(1)
  if (!action) {
    throw new UsageError('collab task 需要子命令：create|list|show|update')
  }
  if (action === 'create') {
    assertAllowedFlags(ctx.flags, [
      '--run',
      '--title',
      '--description',
      '--parent',
      '--priority',
      '--labels',
      '--assignee',
    ])
    requireNoExtra(args, 'collab task create')
    const title = singleFlag(ctx.flags, '--title', { required: true }).trim()
    if (!title) throw new UsageError('--title 不能为空')
    const description = singleFlag(ctx.flags, '--description')
    const parentTaskId = singleFlag(ctx.flags, '--parent')
    const priority = parseIntegerFlag(ctx.flags, '--priority', {
      min: -1_000_000,
      max: 1_000_000,
    })
    const labels = parseCsvFlag(ctx.flags, '--labels')
    const assignee = singleFlag(ctx.flags, '--assignee')
    const body = {
      title,
      ...(description !== undefined ? { description } : {}),
      ...(parentTaskId !== undefined && parentTaskId !== '' ? { parentTaskId } : {}),
      ...(priority !== undefined ? { priority } : {}),
      ...(labels.length > 0 ? { labels } : {}),
      ...(assignee !== undefined && assignee !== '' ? { assigneeSessionId: assignee } : {}),
    }
    let result
    if (ctx.agentMode) {
      result = await ctx.client.post('/studio/agent-control/collab/tasks', body, {
        idempotencyKey: newIdempotencyKey(),
      })
    } else {
      const runId = requireRunId(ctx, { label: 'collab task create' }).runId
      result = await ctx.client.post(
        '/studio/collab/tasks',
        { runId, ...body },
        { idempotencyKey: newIdempotencyKey() },
      )
    }
    const raw = asObject(result)
    const task = raw.task ?? (raw.id ? raw : null)
    const data = { ...raw, ...(task ? { task } : {}) }
    return {
      data,
      human: `已创建任务 ${task?.id ?? '-'}（${task?.state ?? 'todo'}）：${truncate(task?.title ?? title, 60)}`,
    }
  }
  if (action === 'list') {
    assertAllowedFlags(ctx.flags, ['--run', '--state', '--assignee'])
    requireNoExtra(args, 'collab task list')
    const state = parseEnumFlag(ctx.flags, '--state', TASK_STATES)
    const assignee = singleFlag(ctx.flags, '--assignee')
    const query = {}
    if (state !== undefined) query.state = state
    if (assignee !== undefined && assignee.trim()) query.assignee = assignee.trim()
    let result
    if (ctx.agentMode) {
      result = await ctx.client.get('/studio/agent-control/collab/tasks', { query })
    } else {
      const runId = requireRunId(ctx, { label: 'collab task list' }).runId
      result = await ctx.client.get(`/studio/collab/runs/${enc(runId)}/tasks`, { query })
    }
    const items = itemsFrom(result)
    const human =
      items.length === 0
        ? '暂无协作任务'
        : formatTable(
            ['任务', '状态', '优先级', '负责人', '标题', '版本'],
            items.map((task) => [
              task?.id ?? '-',
              task?.state ?? '-',
              task?.priority ?? 0,
              task?.assigneeSessionId ?? '-',
              truncate(task?.title ?? '', 36) || '-',
              task?.version ?? '-',
            ]),
          )
    return {
      data: {
        ...(result && typeof result === 'object' && !Array.isArray(result) ? result : {}),
        items,
      },
      human,
    }
  }
  if (action === 'show') {
    assertAllowedFlags(ctx.flags, ['--run'])
    const taskId = requirePositional(args, 0, '<taskId>')
    requireNoExtra(args.slice(1), 'collab task show')
    let task = null
    if (ctx.agentMode) {
      try {
        const result = await ctx.client.get(
          `/studio/agent-control/collab/tasks/${enc(taskId)}`,
        )
        task = result?.task ?? (result?.id ? result : null)
      } catch (error) {
        if (!isRouteMissingError(error)) throw error
      }
      if (!task) {
        const result = await ctx.client.get('/studio/agent-control/collab/tasks')
        task = itemsFrom(result).find((item) => item?.id === taskId) ?? null
      }
      if (!task) {
        throw new CliError(`未找到任务 ${taskId}`, {
          exitCode: 1,
          code: 'TASK_NOT_FOUND',
          details: { taskId },
        })
      }
    } else {
      const selected = selectedRunId(ctx)
      try {
        const result = await ctx.client.get(`/studio/collab/tasks/${enc(taskId)}`)
        task = result?.task ?? (result?.id ? result : null)
        if (!task) {
          throw new CliError(`未找到任务 ${taskId}`, {
            exitCode: 1,
            code: 'TASK_NOT_FOUND',
            details: { taskId },
          })
        }
      } catch (error) {
        if (!isRouteMissingError(error)) throw error
        if (!selected.runId) {
          throw new CliError(`未找到任务 ${taskId}`, {
            exitCode: 1,
            code: 'TASK_NOT_FOUND',
            details: { taskId },
          })
        }
        const result = await ctx.client.get(
          `/studio/collab/runs/${enc(selected.runId)}/tasks`,
        )
        task = itemsFrom(result).find((item) => item?.id === taskId) ?? null
        if (!task) {
          throw new CliError(`未找到任务 ${taskId}`, {
            exitCode: 1,
            code: 'TASK_NOT_FOUND',
            details: { runId: selected.runId, taskId },
          })
        }
      }
    }
    return { data: { task }, human: taskHuman(task, taskId) }
  }
  if (action === 'update') {
    assertAllowedFlags(ctx.flags, [
      '--state',
      '--title',
      '--description',
      '--priority',
      '--labels',
      '--assignee',
    ])
    const taskId = requirePositional(args, 0, '<taskId>')
    requireNoExtra(args.slice(1), 'collab task update')
    const patch = {}
    const state = parseEnumFlag(ctx.flags, '--state', TASK_STATES)
    if (state !== undefined) patch.state = state
    const title = singleFlag(ctx.flags, '--title')
    if (title !== undefined) {
      const trimmed = title.trim()
      if (!trimmed) throw new UsageError('--title 不能为空')
      patch.title = trimmed
    }
    const description = singleFlag(ctx.flags, '--description')
    if (description !== undefined) patch.description = description
    const priority = parseIntegerFlag(ctx.flags, '--priority', {
      min: -1_000_000,
      max: 1_000_000,
    })
    if (priority !== undefined) patch.priority = priority
    if (multiFlag(ctx.flags, '--labels').length > 0) {
      patch.labels = parseCsvFlag(ctx.flags, '--labels')
    }
    const assignee = singleFlag(ctx.flags, '--assignee')
    if (assignee !== undefined) {
      const trimmed = assignee.trim()
      if (!trimmed) throw new UsageError('--assignee 不能为空')
      patch.assigneeSessionId = trimmed
    }
    if (Object.keys(patch).length === 0) {
      throw new UsageError(
        'collab task update 需要至少一个更新选项（--state/--title/--description/--priority/--labels/--assignee）',
      )
    }
    const path = ctx.agentMode
      ? `/studio/agent-control/collab/tasks/${enc(taskId)}`
      : `/studio/collab/tasks/${enc(taskId)}`
    const result = await ctx.client.patch(path, patch, {
      idempotencyKey: newIdempotencyKey(),
    })
    const raw = asObject(result)
    const task = raw.task ?? (raw.id ? raw : null)
    const data = { ...raw, ...(task ? { task } : {}) }
    return {
      data,
      human: `已更新任务 ${task?.id ?? taskId}${task?.state ? ` · 状态 ${task.state}` : ''}`,
    }
  }
  throw new UsageError(`未知 collab task 子命令：${action}（支持 create、list、show、update）`)
}

async function resolveWorkerDispatch(ctx, sessionId, options = {}) {
  const allowLatest = Boolean(options.allowLatest)
  const selected = selectedRunId(ctx)
  const query = selected.runId ? { runId: selected.runId } : {}
  let worker = null
  try {
    const workersPath = ctx.agentMode
      ? '/studio/agent-control/collab/workers'
      : '/studio/collab/workers'
    const result = await ctx.client.get(workersPath, {
      query: ctx.agentMode ? {} : query,
    })
    worker =
      itemsFrom(result).find(
        (item) => (item?.sessionId ?? item?.id) === sessionId,
      ) ?? null
  } catch {
    worker = null
  }
  const dispatchIdFrom = (value) => {
    if (typeof value === 'string' && value) return value
    if (value && typeof value === 'object') return value.id ?? value.dispatchId ?? null
    return null
  }
  let dispatchId = dispatchIdFrom(worker?.currentDispatch)
  if (!dispatchId && allowLatest) {
    dispatchId =
      dispatchIdFrom(worker?.latestDispatch) ??
      worker?.latestDispatchId ??
      worker?.currentDispatchId ??
      worker?.dispatchId ??
      null
  }
  if (!dispatchId && (selected.runId || ctx.agentMode)) {
    try {
      const dispatchesPath = ctx.agentMode
        ? '/studio/agent-control/collab/dispatches'
        : `/studio/collab/runs/${enc(selected.runId)}/dispatches`
      const result = await ctx.client.get(dispatchesPath)
      const matches = itemsFrom(result).filter(
        (item) =>
          item?.workerSessionId === sessionId || item?.recipientSessionId === sessionId,
      )
      const active = matches.find((item) =>
        ['queued', 'starting', 'running'].includes(String(item?.state ?? '')),
      )
      const chosen = allowLatest ? active ?? matches[matches.length - 1] ?? null : active ?? null
      dispatchId = chosen?.id ?? null
    } catch {
      dispatchId = null
    }
  }
  return { dispatchId, worker }
}

async function cmdDispatch(ctx, rest) {
  const first = rest[0]
  const args = rest.slice(1)
  if (!first) {
    throw new UsageError(
      'collab dispatch 需要 <taskId> --to <sessionId> | --new --agent <agentId>，或子命令 list|show|stop|abandon|release',
    )
  }
  if (first === 'list') {
    assertAllowedFlags(ctx.flags, ['--run'])
    requireNoExtra(args, 'collab dispatch list')
    if (ctx.agentMode) {
      const result = await ctx.client.get('/studio/agent-control/collab/dispatches')
      const items = itemsFrom(result)
      const human =
        items.length === 0
          ? '暂无派发记录'
          : formatTable(
              ['派发', '模式', '状态', '任务', 'Worker', 'fence'],
              items.map((dispatch) => [
                dispatch?.id ?? '-',
                dispatch?.mode ?? '-',
                dispatch?.state ?? '-',
                dispatch?.taskId ?? '-',
                dispatch?.workerSessionId ?? dispatch?.recipientSessionId ?? '-',
                dispatch?.fenceEpoch ?? 0,
              ]),
            )
      return {
        data: {
          ...(result && typeof result === 'object' && !Array.isArray(result) ? result : {}),
          items,
        },
        human,
      }
    }
    const runId = requireRunId(ctx, { label: 'collab dispatch list' }).runId
    const result = await ctx.client.get(`/studio/collab/runs/${enc(runId)}/dispatches`)
    const items = itemsFrom(result)
    const human =
      items.length === 0
        ? '暂无派发记录'
        : formatTable(
            ['派发', '模式', '状态', '任务', 'Worker/接收', 'fence'],
            items.map((dispatch) => [
              dispatch?.id ?? '-',
              dispatch?.mode ?? '-',
              dispatch?.state ?? '-',
              dispatch?.taskId ?? '-',
              dispatch?.workerSessionId ?? dispatch?.recipientSessionId ?? '-',
              dispatch?.fenceEpoch ?? 0,
            ]),
          )
    return {
      data: {
        ...(result && typeof result === 'object' && !Array.isArray(result) ? result : {}),
        items,
      },
      human,
    }
  }
  if (first === 'show') {
    assertAllowedFlags(ctx.flags, ['--run'])
    const dispatchId = requirePositional(args, 0, '<dispatchId>')
    requireNoExtra(args.slice(1), 'collab dispatch show')
    let dispatch = null
    if (ctx.agentMode) {
      try {
        const result = await ctx.client.get(
          `/studio/agent-control/collab/dispatches/${enc(dispatchId)}`,
        )
        const raw = asObject(result)
        dispatch = raw.dispatch ?? (raw.id ? raw : null)
      } catch (error) {
        if (!isRouteMissingError(error)) throw error
      }
      if (!dispatch) {
        const list = await ctx.client.get('/studio/agent-control/collab/dispatches')
        dispatch = itemsFrom(list).find((item) => item?.id === dispatchId) ?? null
      }
      if (!dispatch) {
        throw new CliError(`未找到派发 ${dispatchId}`, {
          exitCode: 1,
          code: 'DISPATCH_NOT_FOUND',
          details: { dispatchId },
        })
      }
    } else {
      const selected = selectedRunId(ctx)
      try {
        const result = await ctx.client.get(
          `/studio/collab/dispatches/${enc(dispatchId)}`,
        )
        const raw = asObject(result)
        dispatch = raw.dispatch ?? (raw.id ? raw : null)
        if (!dispatch) {
          throw new CliError(`未找到派发 ${dispatchId}`, {
            exitCode: 1,
            code: 'DISPATCH_NOT_FOUND',
            details: { dispatchId },
          })
        }
      } catch (error) {
        if (!isRouteMissingError(error)) throw error
        if (!selected.runId) {
          throw new CliError(`未找到派发 ${dispatchId}`, {
            exitCode: 1,
            code: 'DISPATCH_NOT_FOUND',
            details: { dispatchId },
          })
        }
        const result = await ctx.client.get(
          `/studio/collab/runs/${enc(selected.runId)}/dispatches`,
        )
        dispatch = itemsFrom(result).find((item) => item?.id === dispatchId) ?? null
        if (!dispatch) {
          throw new CliError(`未找到派发 ${dispatchId}`, {
            exitCode: 1,
            code: 'DISPATCH_NOT_FOUND',
            details: { runId: selected.runId, dispatchId },
          })
        }
      }
    }
    const lines = [
      `派发: ${dispatch?.id ?? dispatchId} · 模式 ${dispatch?.mode ?? '-'} · 状态 ${dispatch?.state ?? '-'} · fence ${dispatch?.fenceEpoch ?? 0}`,
      `任务: ${dispatch?.taskId ?? '-'} · Worker: ${dispatch?.workerSessionId ?? '-'} · 接收: ${dispatch?.recipientSessionId ?? '-'}`,
      ...(dispatch?.prompt ? [`提示: ${truncate(dispatch.prompt, 200)}`] : []),
      ...(dispatch?.resultMessageId ? [`结果消息: ${dispatch.resultMessageId}`] : []),
      ...(dispatch?.error ? [`错误: ${truncate(JSON.stringify(dispatch.error), 160)}`] : []),
    ]
    return { data: { dispatch }, human: lines.join('\n') }
  }
  if (first === 'stop' || first === 'abandon' || first === 'release') {
    assertAllowedFlags(ctx.flags, [])
    const dispatchId = requirePositional(args, 0, '<dispatchId>')
    requireNoExtra(args.slice(1), `collab dispatch ${first}`)
    const actionPath = ctx.agentMode
      ? `/studio/agent-control/collab/dispatches/${enc(dispatchId)}/actions`
      : `/studio/collab/dispatches/${enc(dispatchId)}/actions`
    const result = await ctx.client.post(
      actionPath,
      { action: first },
      { idempotencyKey: newIdempotencyKey() },
    )
    const raw = asObject(result)
    const dispatch = raw.dispatch ?? (raw.id ? raw : null)
    const data = { ...raw, ...(dispatch ? { dispatch } : {}) }
    return {
      data,
      human: `已对派发 ${dispatchId} 执行 ${first}${dispatch?.state ? ` · 状态 ${dispatch.state}` : ''}`,
    }
  }

  // dispatch <taskId> --to <sessionId> | --new --agent <agentId>
  assertAllowedFlags(ctx.flags, [
    '--run',
    '--to',
    '--new',
    '--agent',
    '--mode',
    '--model',
    '--effort',
    '--project',
    '--prompt',
    '--profile',
    '--worktree-mode',
  ])
  requireNoExtra(args, 'collab dispatch')
  const taskId = first
  const to = singleFlag(ctx.flags, '--to')
  const newFlag = hasFlag(ctx.flags, '--new')
  const agentId = singleFlag(ctx.flags, '--agent')
  if (newFlag && to !== undefined) {
    throw new UsageError('--new 与 --to 不能同时使用')
  }
  if (!newFlag && to === undefined) {
    throw new UsageError('collab dispatch 需要 --to <sessionId> 或 --new --agent <agentId>')
  }
  if (newFlag && (agentId === undefined || !agentId.trim())) {
    throw new UsageError('--new 需要 --agent <agentId>')
  }
  if (!newFlag && agentId !== undefined) {
    throw new UsageError('--agent 仅与 --new 一起使用')
  }
  const prompt = singleFlag(ctx.flags, '--prompt')
  let body
  if (newFlag) {
    const modeValue = parseEnumFlag(ctx.flags, '--mode', ['chat', 'terminal'])
    const effort = parseEnumFlag(ctx.flags, '--effort', ['low', 'medium', 'high'])
    const worktreeMode = parseEnumFlag(ctx.flags, '--worktree-mode', [
      'dedicated',
      'new',
      'reuse',
    ])
    const model = singleFlag(ctx.flags, '--model')
    const projectId = singleFlag(ctx.flags, '--project')
    const profileId = singleFlag(ctx.flags, '--profile')
    const spawn = {
      agentId: agentId.trim(),
      ...(modeValue !== undefined ? { mode: modeValue } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(effort !== undefined ? { effort } : {}),
      ...(profileId !== undefined && profileId !== '' ? { profileId } : {}),
      ...(projectId !== undefined && projectId !== '' ? { projectId } : {}),
      ...(worktreeMode !== undefined ? { worktreeMode } : {}),
    }
    body = {
      taskId,
      mode: 'spawn',
      spawn,
      ...(prompt !== undefined ? { prompt } : {}),
    }
  } else {
    const recipient = String(to).trim()
    if (!recipient) throw new UsageError('--to 不能为空')
    body = {
      taskId,
      mode: 'session',
      recipientSessionId: recipient,
      ...(prompt !== undefined ? { prompt } : {}),
    }
  }
  let result
  if (ctx.agentMode) {
    result = await ctx.client.post('/studio/agent-control/collab/dispatches', body, {
      idempotencyKey: newIdempotencyKey(),
    })
  } else {
    const runId = requireRunId(ctx, { label: 'collab dispatch' }).runId
    result = await ctx.client.post(
      `/studio/collab/runs/${enc(runId)}/dispatches`,
      body,
      { idempotencyKey: newIdempotencyKey() },
    )
  }
  const raw = asObject(result)
  const dispatch = raw.dispatch ?? (raw.id ? raw : null)
  const session = raw.session ?? raw.workerSession ?? null
  const data = {
    ...raw,
    ...(dispatch ? { dispatch } : {}),
    ...(session ? { session } : {}),
  }
  const lines = [
    `已派发 ${dispatch?.id ?? '-'}（${dispatch?.mode ?? body.mode}${dispatch?.state ? ` · ${dispatch.state}` : ''}）`,
  ]
  if (dispatch?.taskId || taskId) lines.push(`任务: ${dispatch?.taskId ?? taskId}`)
  if (dispatch?.workerSessionId || session?.id) {
    lines.push(`Worker 会话: ${dispatch?.workerSessionId ?? session.id}`)
  }
  return { data, human: lines.join('\n') }
}

async function cmdWorker(ctx, rest) {
  const action = rest[0]
  const args = rest.slice(1)
  if (!action) {
    throw new UsageError('collab worker 需要子命令：list|show|read|stop|keep-open|release')
  }
  if (action === 'list') {
    assertAllowedFlags(ctx.flags, ['--run'])
    requireNoExtra(args, 'collab worker list')
    if (ctx.agentMode) {
      const result = await ctx.client.get('/studio/agent-control/collab/workers')
      const items = itemsFrom(result)
      const human =
        items.length === 0
          ? '暂无 Worker'
          : formatTable(
              ['会话', 'Run', '角色', '状态', '当前派发', '标题/活动'],
              items.map((worker) => [
                worker?.sessionId ?? '-',
                worker?.runId ?? '-',
                worker?.role ?? '-',
                worker?.state ?? worker?.currentDispatch?.state ?? '-',
                worker?.currentDispatch?.id ?? '-',
                truncate(worker?.title ?? worker?.agentId ?? '', 32) || '-',
              ]),
            )
      return {
        data: {
          ...(result && typeof result === 'object' && !Array.isArray(result) ? result : {}),
          items,
        },
        human,
      }
    }
    const selected = selectedRunId(ctx)
    const query = selected.runId ? { runId: selected.runId } : {}
    const result = await ctx.client.get('/studio/collab/workers', { query })
    const items = itemsFrom(result)
    const human =
      items.length === 0
        ? '暂无 Worker'
        : formatTable(
            ['会话', 'Run', '角色', 'Agent', '状态', '当前派发', '标题'],
            items.map((worker) => [
              worker?.sessionId ?? '-',
              worker?.runId ?? '-',
              worker?.role ?? '-',
              worker?.agentId ?? '-',
              worker?.state ?? '-',
              worker?.currentDispatch?.id ?? worker?.currentDispatch?.state ?? '-',
              truncate(worker?.title ?? '', 28) || '-',
            ]),
          )
    return {
      data: {
        ...(result && typeof result === 'object' && !Array.isArray(result) ? result : {}),
        items,
      },
      human,
    }
  }
  if (action === 'show') {
    assertAllowedFlags(ctx.flags, ['--run'])
    const sessionId = requirePositional(args, 0, '<sessionId>')
    requireNoExtra(args.slice(1), 'collab worker show')
    if (ctx.agentMode) {
      const result = await ctx.client.get(
        `/studio/agent-control/collab/workers/${enc(sessionId)}`,
      )
      const worker = result?.worker ?? result ?? null
      const data = { worker, session: worker?.session ?? null, self: result }
      const lines = [
        `Worker: ${sessionId} · Run ${worker?.runId ?? '-'} · 角色 ${worker?.role ?? '-'} · 状态 ${worker?.state ?? '-'}`,
        ...(worker?.currentDispatch?.id
          ? [`当前派发: ${worker.currentDispatch.id}（${worker.currentDispatch.state ?? '-'}）`]
          : []),
      ]
      return { data, human: lines.join('\n') }
    }
    const session = unwrapSession(
      await ctx.client.get(`/studio/agent-sessions/${enc(sessionId)}`),
    )
    if (!session) {
      throw new CliError(`未找到会话 ${sessionId}`, {
        exitCode: 1,
        code: 'SESSION_NOT_FOUND',
      })
    }
    const selected = selectedRunId(ctx)
    const query = selected.runId ? { runId: selected.runId } : {}
    let worker = null
    try {
      const result = await ctx.client.get('/studio/collab/workers', { query })
      worker = itemsFrom(result).find((item) => item?.sessionId === sessionId) ?? null
    } catch {
      worker = null
    }
    const data = { worker, session }
    const lines = [
      `会话: ${session.id ?? sessionId} · Agent ${session.agentId ?? '-'} · 形态 ${session.mode ?? '-'} · 状态 ${session.state ?? '-'}`,
      `标题: ${truncate(session.title ?? '', 60) || '-'}`,
      ...(session.worktreePath
        ? [`工作树: ${redactString(String(session.worktreePath), ctx.token)}`]
        : []),
      ...(worker
        ? [
            `Worker 角色: ${worker.role ?? '-'}${worker.currentDispatch?.id ? ` · 当前派发 ${worker.currentDispatch.id}（${worker.currentDispatch.state ?? '-'}）` : ''}`,
          ]
        : []),
    ]
    return { data, human: lines.join('\n') }
  }
  if (action === 'read') {
    assertAllowedFlags(ctx.flags, ['--after', '--limit', '--run'])
    const sessionId = requirePositional(args, 0, '<sessionId>')
    requireNoExtra(args.slice(1), 'collab worker read')
    const after = parseUnsignedFlag(ctx.flags, '--after')
    const limit = parseIntegerFlag(ctx.flags, '--limit', { min: 1, max: 200 })
    const query = {}
    if (after !== undefined) query.after = after
    if (limit !== undefined) query.limit = limit
    const readPath = ctx.agentMode
      ? `/studio/agent-control/collab/workers/${enc(sessionId)}/read`
      : `/studio/collab/workers/${enc(sessionId)}/read`
    const result = await ctx.client.get(readPath, { query })
    const raw = asObject(result)
    const items = itemsFrom(result)
    const data = {
      ...raw,
      sessionId: raw.sessionId ?? sessionId,
      items,
      nextAfter: raw.nextAfter ?? null,
    }
    const human =
      items.length === 0
        ? `Worker ${sessionId} 暂无可读输出`
        : items
            .map((item) => {
              const summary =
                typeof item?.summary === 'string'
                  ? item.summary
                  : item?.payload !== undefined
                    ? JSON.stringify(item.payload)
                    : item?.body ?? ''
              return `#${item?.seq ?? '-'} [${item?.kind ?? '-'}/${item?.role ?? '-'}] ${item?.createdAt ?? ''} ${truncate(redactString(String(summary), ctx.token), 160)}`.trim()
            })
            .join('\n')
    return { data, human }
  }
  if (action === 'stop' || action === 'keep-open' || action === 'release') {
    assertAllowedFlags(ctx.flags, ['--run'])
    const sessionId = requirePositional(args, 0, '<sessionId>')
    requireNoExtra(args.slice(1), `collab worker ${action}`)
    const { dispatchId, worker } = await resolveWorkerDispatch(ctx, sessionId, {
      allowLatest: action !== 'stop',
    })
    if (!dispatchId) {
      if (action === 'stop' && !ctx.agentMode) {
        const result = await ctx.client.post(
          `/studio/agent-sessions/${enc(sessionId)}/actions`,
          { action: 'stop' },
          { idempotencyKey: newIdempotencyKey() },
        )
        const raw = asObject(result)
        const session = unwrapSession(result)
        return {
          data: { ...raw, action: 'stop', applied: true, session },
          human: `已请求停止 Worker 会话 ${sessionId}（未找到关联派发，直接停止会话）`,
        }
      }
      throw new CliError(`未找到 Worker ${sessionId} 对应的当前派发`, {
        exitCode: 1,
        code: 'DISPATCH_NOT_FOUND',
        details: { sessionId, workerFound: Boolean(worker) },
      })
    }
    const dispatchAction =
      action === 'stop' ? 'stop' : action === 'keep-open' ? 'keep_open' : 'release'
    const actionPath = ctx.agentMode
      ? `/studio/agent-control/collab/dispatches/${enc(dispatchId)}/actions`
      : `/studio/collab/dispatches/${enc(dispatchId)}/actions`
    const result = await ctx.client.post(
      actionPath,
      { action: dispatchAction },
      { idempotencyKey: newIdempotencyKey() },
    )
    const raw = asObject(result)
    const dispatch = raw.dispatch ?? (raw.id ? raw : null)
    const data = {
      ...raw,
      ...(dispatch ? { dispatch } : {}),
      sessionId,
      dispatchId,
    }
    return {
      data,
      human: `已对 Worker ${sessionId}（派发 ${dispatchId}）执行 ${dispatchAction}${dispatch?.state ? ` · 状态 ${dispatch.state}` : ''}`,
    }
  }
  throw new UsageError(
    `未知 collab worker 子命令：${action}（支持 list、show、read、stop、keep-open、release）`,
  )
}

async function cmdGate(ctx, rest) {
  const action = rest[0]
  const args = rest.slice(1)
  if (!action) {
    throw new UsageError('collab gate 需要子命令：create|list|resolve')
  }
  if (action === 'create') {
    assertAllowedFlags(ctx.flags, [
      '--run',
      '--title',
      '--description',
      '--task',
      '--options',
    ])
    requireNoExtra(args, 'collab gate create')
    const title = singleFlag(ctx.flags, '--title', { required: true }).trim()
    if (!title) throw new UsageError('--title 不能为空')
    const description = singleFlag(ctx.flags, '--description')
    const taskId = singleFlag(ctx.flags, '--task')
    const options = parseCsvFlag(ctx.flags, '--options')
    const body = {
      title,
      ...(description !== undefined ? { description } : {}),
      ...(taskId !== undefined && taskId !== '' ? { taskId } : {}),
      ...(options.length > 0 ? { options } : {}),
    }
    let result
    if (ctx.agentMode) {
      result = await ctx.client.post('/studio/agent-control/collab/gates', body, {
        idempotencyKey: newIdempotencyKey(),
      })
    } else {
      const runId = requireRunId(ctx, { label: 'collab gate create' }).runId
      result = await ctx.client.post(
        `/studio/collab/runs/${enc(runId)}/gates`,
        body,
        { idempotencyKey: newIdempotencyKey() },
      )
    }
    const raw = asObject(result)
    const gate = raw.gate ?? (raw.id ? raw : null)
    const data = { ...raw, ...(gate ? { gate } : {}) }
    return {
      data,
      human: `已创建 Gate ${gate?.id ?? '-'} · ${truncate(gate?.title ?? title, 60)}`,
    }
  }
  if (action === 'list') {
    assertAllowedFlags(ctx.flags, ['--run', '--state'])
    requireNoExtra(args, 'collab gate list')
    const state = parseEnumFlag(ctx.flags, '--state', GATE_STATES)
    let items
    if (ctx.agentMode) {
      const query = state !== undefined ? { state } : {}
      try {
        const result = await ctx.client.get('/studio/agent-control/collab/gates', { query })
        items = itemsFrom(result)
      } catch (error) {
        if (!isRouteMissingError(error)) throw error
        const inbox = normalizeInbox(
          await ctx.client.get('/studio/agent-control/collab/inbox'),
        )
        items = state ? inbox.gates.filter((gate) => gate?.state === state) : inbox.gates
      }
    } else {
      const runId = requireRunId(ctx, { label: 'collab gate list' }).runId
      const query = {}
      if (state !== undefined) query.state = state
      const result = await ctx.client.get(
        `/studio/collab/runs/${enc(runId)}/gates`,
        { query },
      )
      items = itemsFrom(result)
    }
    const human =
      items.length === 0
        ? '暂无决策门'
        : formatTable(
            ['Gate', '状态', '任务', '请求者', '标题', '解决'],
            items.map((gate) => {
              const resolution =
                typeof gate?.resolution === 'string'
                  ? gate.resolution
                  : gate?.resolution?.resolution ?? ''
              return [
                gate?.id ?? '-',
                gate?.state ?? '-',
                gate?.taskId ?? '-',
                gate?.requestedBySessionId ?? '-',
                truncate(gate?.title ?? '', 36) || '-',
                truncate(resolution, 24) || '-',
              ]
            }),
          )
    return { data: { items }, human }
  }
  if (action === 'resolve') {
    assertAllowedFlags(ctx.flags, ['--resolution', '--note'])
    const gateId = requirePositional(args, 0, '<gateId>')
    requireNoExtra(args.slice(1), 'collab gate resolve')
    const resolution = singleFlag(ctx.flags, '--resolution', { required: true }).trim()
    if (!resolution) throw new UsageError('--resolution 不能为空')
    const note = singleFlag(ctx.flags, '--note')
    const body = {
      resolution,
      ...(note !== undefined ? { note } : {}),
    }
    const path = ctx.agentMode
      ? `/studio/agent-control/collab/gates/${enc(gateId)}/resolve`
      : `/studio/collab/gates/${enc(gateId)}/resolve`
    const result = await ctx.client.post(path, body, {
      idempotencyKey: newIdempotencyKey(),
    })
    const raw = asObject(result)
    const gate = raw.gate ?? (raw.id ? raw : null)
    const data = { ...raw, ...(gate ? { gate } : {}) }
    const resolvedText =
      typeof gate?.resolution === 'string'
        ? gate.resolution
        : gate?.resolution?.resolution ?? resolution
    return {
      data,
      human: `已解决 Gate ${gate?.id ?? gateId} · 结论: ${truncate(resolvedText, 80)}`,
    }
  }
  throw new UsageError(`未知 collab gate 子命令：${action}（支持 create、list、resolve）`)
}

export async function cmdCollab(ctx) {
  const sub = ctx.positionals[0]
  const rest = ctx.positionals.slice(1)
  if (!sub) {
    throw new UsageError(
      'collab 需要子命令：run|send|ask|reply|inbox|check|task|dispatch|worker|gate',
    )
  }
  if (sub === 'run') return cmdRun(ctx, rest)
  if (sub === 'send') return cmdSend(ctx, rest)
  if (sub === 'ask') return cmdAsk(ctx, rest)
  if (sub === 'reply') return cmdReply(ctx, rest)
  if (sub === 'inbox') return cmdInbox(ctx, rest)
  if (sub === 'check') return cmdCheck(ctx, rest)
  if (sub === 'task') return cmdTask(ctx, rest)
  if (sub === 'dispatch') return cmdDispatch(ctx, rest)
  if (sub === 'worker') return cmdWorker(ctx, rest)
  if (sub === 'gate') return cmdGate(ctx, rest)
  throw new UsageError(
    `未知 collab 子命令：${sub}（支持 run、send、ask、reply、inbox、check、task、dispatch、worker、gate）`,
  )
}
