import { CliError, UsageError } from './errors.mjs'
import { assertAllowedFlags, hasFlag, singleFlag } from './args.mjs'
import { formatTable, truncate } from './format.mjs'
import { redactString } from './redact.mjs'
import {
  enc,
  fetchSession,
  itemsFrom,
  newClientId,
  newIdempotencyKey,
  parseCsvFlag,
  parseEnumFlag,
  parseIntegerFlag,
  parseUnsignedFlag,
  requireNoExtra,
  requirePositional,
  unwrapSession,
  waitSession,
  waitTimeoutMs,
} from './studio-common.mjs'

const AGENT_SUBCOMMANDS = [
  'installed',
  'models',
  'profiles',
  'launch',
  'list',
  'show',
  'read',
  'send',
  'wait',
  'stop',
  'close',
  'search',
]

function describeEventPayload(payload) {
  if (payload === undefined || payload === null) return ''
  if (typeof payload === 'string') return payload
  try {
    return JSON.stringify(payload)
  } catch {
    return String(payload)
  }
}

function sessionStateOf(payload) {
  const session = payload?.session && typeof payload.session === 'object' ? payload.session : payload
  return String(session?.state ?? payload?.state ?? '')
}

export async function cmdAgents(ctx) {
  const sub = ctx.positionals[0]
  const rest = ctx.positionals.slice(1)
  if (!sub) {
    throw new UsageError(
      `agents 需要子命令：${AGENT_SUBCOMMANDS.join('|')}；运行 matrix agents --help 查看用法`,
    )
  }
  if (sub === 'installed') return cmdInstalled(ctx, rest)
  if (sub === 'models') return cmdModels(ctx, rest)
  if (sub === 'profiles') return cmdProfiles(ctx, rest)
  if (sub === 'launch') return cmdLaunch(ctx, rest)
  if (sub === 'list') return cmdList(ctx, rest)
  if (sub === 'show') return cmdShow(ctx, rest)
  if (sub === 'read') return cmdRead(ctx, rest)
  if (sub === 'send') return cmdSend(ctx, rest)
  if (sub === 'wait') return cmdWait(ctx, rest)
  if (sub === 'stop') return cmdStop(ctx, rest)
  if (sub === 'close') return cmdClose(ctx, rest)
  if (sub === 'search') return cmdSearch(ctx, rest)
  throw new UsageError(`未知 agents 子命令：${sub}`)
}

async function cmdInstalled(ctx, rest) {
  assertAllowedFlags(ctx.flags, ['--refresh', '--include-disabled'])
  requireNoExtra(rest, 'agents installed')
  const query = {}
  if (hasFlag(ctx.flags, '--refresh')) query.refresh = '1'
  if (hasFlag(ctx.flags, '--include-disabled')) query.includeDisabled = '1'
  const result = await ctx.client.get('/studio/agent-runtimes', { query })
  const items = itemsFrom(result)
  const refreshedAt = result?.refreshedAt ?? null
  const human =
    items.length === 0
      ? '未发现 Agent 运行时'
      : formatTable(
          ['Agent', '名称', '已安装', '版本', '认证', '来源', '说明'],
          items.map((item) => [
            item?.agentId ?? '-',
            item?.displayName ?? '-',
            item?.installed ? '是' : '否',
            item?.version ?? '-',
            item?.authState ?? '-',
            item?.source ?? '-',
            truncate(item?.installed ? item?.executablePath ?? '' : item?.remediation ?? item?.error ?? '', 64) || '-',
          ]),
        )
  return {
    data: { ...(result && typeof result === 'object' && !Array.isArray(result) ? result : {}), items, refreshedAt },
    human: refreshedAt ? `${human}\n刷新时间: ${refreshedAt}` : human,
  }
}

async function cmdModels(ctx, rest) {
  assertAllowedFlags(ctx.flags, ['--agent'])
  requireNoExtra(rest, 'agents models')
  const agentId = singleFlag(ctx.flags, '--agent', { required: true }).trim()
  if (!agentId) throw new UsageError('--agent 不能为空')
  const result = await ctx.client.get(`/studio/agent-runtimes/${enc(agentId)}/models`)
  const models = Array.isArray(result?.models) ? result.models : itemsFrom(result)
  const defaultModel = result?.defaultModel ?? null
  const human =
    models.length === 0
      ? `${agentId}: 没有可列出的模型（可在启动时用 --model 手动指定）`
      : formatTable(
          ['模型', '名称', '默认'],
          models.map((model) => {
            const id = typeof model === 'string' ? model : model?.id ?? model?.model ?? '-'
            const label = typeof model === 'string' ? '-' : model?.label ?? model?.name ?? '-'
            return [id, label, id === defaultModel ? '默认' : '']
          }),
        )
  return {
    data: {
      agentId: result?.agentId ?? agentId,
      models,
      defaultModel,
    },
    human,
  }
}

async function cmdProfiles(ctx, rest) {
  const action = rest[0]
  const args = rest.slice(1)
  if (!action) {
    throw new UsageError('profiles 需要子命令：list|create|set-default|rm')
  }
  if (action === 'list') {
    assertAllowedFlags(ctx.flags, ['--agent'])
    requireNoExtra(args, 'agents profiles list')
    const agentId = singleFlag(ctx.flags, '--agent')
    const result = await ctx.client.get('/studio/agent-profiles', {
      query: agentId !== undefined ? { agentId } : {},
    })
    const items = itemsFrom(result)
    const human =
      items.length === 0
        ? '暂无 Agent Profile'
        : formatTable(
            ['Profile', 'Agent', '标签', 'HOME', '默认', '环境引用'],
            items.map((item) => [
              item?.id ?? '-',
              item?.agentId ?? '-',
              item?.label ?? '-',
              item?.homeMode ?? 'default',
              item?.isDefault ? '是' : '',
              Array.isArray(item?.envRefs) && item.envRefs.length > 0
                ? item.envRefs.join(',')
                : '-',
            ]),
          )
    return { data: { items }, human }
  }
  if (action === 'create') {
    assertAllowedFlags(ctx.flags, [
      '--agent',
      '--label',
      '--home-mode',
      '--home-path',
      '--env-refs',
      '--credential-ref',
      '--default',
    ])
    requireNoExtra(args, 'agents profiles create')
    const agentId = singleFlag(ctx.flags, '--agent', { required: true }).trim()
    const label = singleFlag(ctx.flags, '--label', { required: true }).trim()
    if (!agentId) throw new UsageError('--agent 不能为空')
    if (!label) throw new UsageError('--label 不能为空')
    const body = { agentId, label }
    const homeMode = parseEnumFlag(ctx.flags, '--home-mode', ['default', 'isolated'])
    if (homeMode !== undefined) body.homeMode = homeMode
    const homePath = singleFlag(ctx.flags, '--home-path')
    if (homePath !== undefined) body.homePath = homePath
    const envRefs = parseCsvFlag(ctx.flags, '--env-refs')
    if (envRefs.length > 0) body.envRefs = envRefs
    const credentialRef = singleFlag(ctx.flags, '--credential-ref')
    if (credentialRef !== undefined) body.credentialRef = credentialRef
    if (hasFlag(ctx.flags, '--default')) body.isDefault = true
    const result = await ctx.client.post('/studio/agent-profiles', body, {
      idempotencyKey: newIdempotencyKey(),
    })
    const profile = result?.profile ?? result
    const human = `已创建 Profile ${profile?.id ?? '-'}（${profile?.agentId ?? agentId}/${profile?.label ?? label}）${profile?.isDefault ? ' · 默认' : ''}`
    return { data: { ...(result && typeof result === 'object' ? result : {}), profile }, human }
  }
  if (action === 'set-default') {
    assertAllowedFlags(ctx.flags, ['--profile'])
    const positional = args[0]
    if (positional !== undefined) requireNoExtra(args.slice(1), 'agents profiles set-default')
    const profileFlag = singleFlag(ctx.flags, '--profile')
    const profileId = positional ?? profileFlag
    if (!profileId) throw new UsageError('agents profiles set-default 需要 <profileId>')
    const result = await ctx.client.patch(
      `/studio/agent-profiles/${enc(profileId)}`,
      { isDefault: true },
      { idempotencyKey: newIdempotencyKey() },
    )
    const profile = result?.profile ?? result
    return {
      data: { ...(result && typeof result === 'object' ? result : {}), profile },
      human: `已设为默认 Profile: ${profile?.id ?? profileId}`,
    }
  }
  if (action === 'rm' || action === 'remove' || action === 'delete') {
    assertAllowedFlags(ctx.flags, [])
    const profileId = requirePositional(args, 0, '<profileId>')
    requireNoExtra(args.slice(1), 'agents profiles rm')
    const result = await ctx.client.delete(
      `/studio/agent-profiles/${enc(profileId)}`,
      undefined,
      { idempotencyKey: newIdempotencyKey() },
    )
    return {
      data: result && typeof result === 'object' ? result : { deleted: true, id: profileId },
      human: `已删除 Profile ${profileId}`,
    }
  }
  throw new UsageError(`未知 profiles 子命令：${action}（支持 list、create、set-default、rm）`)
}

async function cmdLaunch(ctx, rest) {
  assertAllowedFlags(ctx.flags, [
    '--agent',
    '--project',
    '--space',
    '--worktree',
    '--mode',
    '--model',
    '--effort',
    '--prompt',
    '--title',
    '--profile',
    '--worktree-mode',
    '--branch',
    '--base-ref',
    '--dedicated-worktree',
  ])
  requireNoExtra(rest, 'agents launch')
  const agentId = singleFlag(ctx.flags, '--agent', { required: true }).trim()
  if (!agentId) throw new UsageError('--agent 不能为空')
  const projectId = singleFlag(ctx.flags, '--project')
  const spaceId = singleFlag(ctx.flags, '--space')
  if (!projectId && !spaceId) {
    throw new UsageError('agents launch 需要 --project <id> 或 --space <id>（至少一个）')
  }
  const mode = parseEnumFlag(ctx.flags, '--mode', ['chat', 'terminal'], {
    defaultValue: 'chat',
  })
  const effort = parseEnumFlag(ctx.flags, '--effort', ['low', 'medium', 'high'])
  const worktreeMode = parseEnumFlag(ctx.flags, '--worktree-mode', ['reuse', 'new'])
  const model = singleFlag(ctx.flags, '--model')
  const prompt = singleFlag(ctx.flags, '--prompt')
  const title = singleFlag(ctx.flags, '--title')
  const worktreePath = singleFlag(ctx.flags, '--worktree')
  const profileId = singleFlag(ctx.flags, '--profile')
  const branch = singleFlag(ctx.flags, '--branch')
  const baseRef = singleFlag(ctx.flags, '--base-ref')
  const body = {
    agentId,
    mode,
    ...(projectId ? { projectId } : {}),
    ...(spaceId ? { spaceId } : {}),
    ...(worktreePath ? { worktreePath } : {}),
    ...(worktreeMode ? { worktreeMode } : {}),
    ...(branch ? { branch } : {}),
    ...(baseRef ? { baseRef } : {}),
    ...(profileId ? { profileId } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(prompt !== undefined ? { prompt } : {}),
    ...(hasFlag(ctx.flags, '--dedicated-worktree') ? { dedicatedWorktree: true } : {}),
  }
  const result = await ctx.client.post('/studio/agent-sessions', body, {
    idempotencyKey: newIdempotencyKey(),
  })
  const session = unwrapSession(result)
  const sessionId = session?.id ?? result?.sessionId
  if (!sessionId) {
    throw new CliError('启动会话响应缺少 sessionId', {
      exitCode: 1,
      code: 'INVALID_RESPONSE',
      status: 200,
    })
  }
  const data = {
    sessionId,
    state: session?.state ?? result?.state ?? 'starting',
    worktreePath: session?.worktreePath ?? result?.worktreePath ?? null,
    worktreeId: session?.worktreeId ?? null,
    agentId: session?.agentId ?? result?.agentId ?? agentId,
    mode: session?.mode ?? result?.mode ?? mode,
    title: session?.title ?? title ?? null,
    worktreeCreated: Boolean(result?.worktreeCreated),
    ...(session ? { session } : {}),
  }
  const humanLines = [
    `已启动会话 ${sessionId}（${data.agentId}/${data.mode}）状态=${data.state}`,
    ...(data.worktreeCreated ? ['已为新会话创建独立工作树'] : []),
    ...(data.worktreePath ? [`工作树: ${data.worktreePath}`] : []),
  ]
  return { data, human: humanLines.join('\n') }
}

async function cmdList(ctx, rest) {
  assertAllowedFlags(ctx.flags, [
    '--space',
    '--worktree',
    '--state',
    '--project',
    '--agent',
    '--run',
    '--q',
    '--limit',
    '--cursor',
  ])
  requireNoExtra(rest, 'agents list')
  const state = parseEnumFlag(ctx.flags, '--state', [
    'starting',
    'running',
    'idle',
    'exited',
    'failed',
    'stopping',
    'stopped',
    'unknown',
  ])
  const limit = parseIntegerFlag(ctx.flags, '--limit', { min: 1, max: 200 })
  const query = {}
  const mappings = [
    ['--space', 'spaceId'],
    ['--worktree', 'worktreePath'],
    ['--project', 'projectId'],
    ['--agent', 'agentId'],
    ['--run', 'runId'],
    ['--q', 'q'],
    ['--cursor', 'cursor'],
  ]
  for (const [flag, key] of mappings) {
    const value = singleFlag(ctx.flags, flag)
    if (value !== undefined && value !== '') query[key] = value
  }
  if (state !== undefined) query.state = state
  if (limit !== undefined) query.limit = limit
  const result = await ctx.client.get('/studio/agent-sessions', { query })
  const items = itemsFrom(result)
  const human =
    items.length === 0
      ? '暂无 Agent 会话'
      : formatTable(
          ['会话', 'Agent', '形态', '状态', '标题', '工作树', '更新时间'],
          items.map((item) => [
            item?.id ?? '-',
            item?.agentId ?? '-',
            item?.mode ?? '-',
            item?.state ?? '-',
            truncate(item?.title ?? '', 28) || '-',
            truncate(redactString(String(item?.worktreePath ?? ''), ctx.token), 28) || '-',
            item?.updatedAt ?? item?.createdAt ?? '-',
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

async function cmdShow(ctx, rest) {
  assertAllowedFlags(ctx.flags, [])
  const sessionId = requirePositional(rest, 0, '<sessionId>')
  requireNoExtra(rest.slice(1), 'agents show')
  const result = await ctx.client.get(`/studio/agent-sessions/${enc(sessionId)}`)
  const session = unwrapSession(result) ?? { id: sessionId }
  const lines = [
    `会话: ${session.id ?? sessionId}`,
    `Agent: ${session.agentId ?? '-'} · 形态: ${session.mode ?? '-'} · 状态: ${session.state ?? '-'}`,
    `标题: ${truncate(session.title ?? '', 80) || '-'}`,
    `模型: ${session.model ?? '-'}${session.effort ? ` · 推理: ${session.effort}` : ''}`,
    ...(session.worktreePath
      ? [`工作树: ${redactString(String(session.worktreePath), ctx.token)}`]
      : []),
    ...(session.pid ? [`PID: ${session.pid}`] : []),
    ...(session.error ? [`错误: ${truncate(JSON.stringify(session.error), 160)}`] : []),
  ]
  return { data: { session }, human: lines.join('\n') }
}

async function cmdRead(ctx, rest) {
  assertAllowedFlags(ctx.flags, ['--after', '--limit'])
  const sessionId = requirePositional(rest, 0, '<sessionId>')
  requireNoExtra(rest.slice(1), 'agents read')
  const after = parseUnsignedFlag(ctx.flags, '--after')
  const limit = parseIntegerFlag(ctx.flags, '--limit', { min: 1, max: 200 })
  const query = {}
  if (after !== undefined) query.after = after
  if (limit !== undefined) query.limit = limit
  const result = await ctx.client.get(`/studio/agent-sessions/${enc(sessionId)}/events`, {
    query,
  })
  const items = itemsFrom(result)
  const human =
    items.length === 0
      ? `会话 ${sessionId} 暂无事件`
      : items
          .map((item) => {
            const seq = item?.seq ?? '-'
            const kind = item?.kind ?? '-'
            const role = item?.role ?? '-'
            const summary = truncate(
              redactString(describeEventPayload(item?.payload), ctx.token),
              160,
            )
            return `#${seq} [${kind}/${role}] ${item?.createdAt ?? ''} ${summary}`.trim()
          })
          .join('\n')
  return {
    data: {
      ...(result && typeof result === 'object' && !Array.isArray(result) ? result : {}),
      items,
      nextAfter: result?.nextAfter ?? null,
      hasMore: Boolean(result?.hasMore),
    },
    human,
  }
}

async function cmdSend(ctx, rest) {
  assertAllowedFlags(ctx.flags, ['--body', '--client-id', '--wait', '--timing'])
  const sessionId = requirePositional(rest, 0, '<sessionId>')
  requireNoExtra(rest.slice(1), 'agents send')
  const bodyText = singleFlag(ctx.flags, '--body', { required: true })
  if (!bodyText.trim()) throw new UsageError('--body 不能为空')
  const clientIdFlag = singleFlag(ctx.flags, '--client-id')
  const clientId = clientIdFlag !== undefined ? clientIdFlag.trim() : newClientId('cli')
  if (!clientId) throw new UsageError('--client-id 不能为空')
  const timing = parseEnumFlag(ctx.flags, '--timing', ['auto', 'after_turn', 'steer'])
  const body = {
    clientId,
    body: bodyText,
    ...(timing !== undefined ? { timing } : {}),
  }
  const result = await ctx.client.post(
    `/studio/agent-sessions/${enc(sessionId)}/messages`,
    body,
    { idempotencyKey: newIdempotencyKey() },
  )
  const message = result?.message ?? null
  let data = {
    ...(result && typeof result === 'object' && !Array.isArray(result) ? result : {}),
    sessionId,
    message,
    state: result?.state ?? message?.state ?? null,
    sessionState: result?.sessionState ?? null,
    idempotentReplay: Boolean(result?.idempotentReplay),
  }
  if (hasFlag(ctx.flags, '--wait')) {
    const timeoutMs = waitTimeoutMs(ctx)
    const alreadyApplied =
      result?.state === 'applied' || message?.state === 'applied'
    if (alreadyApplied) {
      data = { ...data, applied: true, sessionState: result?.sessionState ?? 'idle' }
    } else {
      const outcome = await waitSession(ctx, sessionId, { until: 'idle', timeoutMs })
      if (outcome.status === 'timeout') {
        throw new CliError(`等待会话空闲超时（${timeoutMs}ms）`, {
          exitCode: 1,
          code: 'WAIT_TIMEOUT',
          details: {
            sessionId,
            state: outcome.state,
            applied: false,
            timedOut: true,
          },
        })
      }
      if (outcome.status === 'ended') {
        throw new CliError(`会话在消息应用前结束（状态：${outcome.state}）`, {
          exitCode: 1,
          code: 'SESSION_ENDED',
          details: {
            sessionId,
            state: outcome.state,
            applied: false,
          },
        })
      }
      data = {
        ...data,
        applied: true,
        sessionState: outcome.state,
        session: outcome.session,
      }
    }
  }
  const lines = [
    `已发送消息 ${message?.id ?? '-'} 至会话 ${sessionId}（状态：${data.state ?? '-'}${data.sessionState ? ` · 会话：${data.sessionState}` : ''}）`,
  ]
  if (data.idempotentReplay) lines.push('幂等重放：返回既有消息结果')
  if (hasFlag(ctx.flags, '--wait')) lines.push('等待结果：已应用（applied）')
  return { data, human: lines.join('\n') }
}

async function cmdWait(ctx, rest) {
  assertAllowedFlags(ctx.flags, ['--until'])
  const sessionId = requirePositional(rest, 0, '<sessionId>')
  requireNoExtra(rest.slice(1), 'agents wait')
  const until = parseEnumFlag(ctx.flags, '--until', ['idle', 'exit'], { required: true })
  const timeoutMs = waitTimeoutMs(ctx)
  const outcome = await waitSession(ctx, sessionId, { until, timeoutMs })
  if (outcome.status === 'timeout') {
    throw new CliError(`等待会话 ${until} 超时（${timeoutMs}ms）`, {
      exitCode: 1,
      code: 'WAIT_TIMEOUT',
      details: {
        sessionId,
        until,
        state: outcome.state,
        timedOut: true,
      },
    })
  }
  if (outcome.status === 'ended') {
    throw new CliError(`会话已结束，未进入 idle（状态：${outcome.state}）`, {
      exitCode: 1,
      code: 'SESSION_ENDED',
      details: { sessionId, until, state: outcome.state },
    })
  }
  const data = {
    sessionId,
    until,
    state: outcome.state,
    exitCode: outcome.session?.exitCode ?? null,
    session: outcome.session,
  }
  const human = `会话 ${sessionId} 已满足等待条件：until=${until} · 状态=${outcome.state}${data.exitCode !== null ? ` · exitCode=${data.exitCode}` : ''}`
  return { data, human }
}

async function cmdStop(ctx, rest) {
  assertAllowedFlags(ctx.flags, [])
  const sessionId = requirePositional(rest, 0, '<sessionId>')
  requireNoExtra(rest.slice(1), 'agents stop')
  const result = await ctx.client.post(
    `/studio/agent-sessions/${enc(sessionId)}/actions`,
    { action: 'stop' },
    { idempotencyKey: newIdempotencyKey() },
  )
  const session = unwrapSession(result)
  return {
    data: { ...(result && typeof result === 'object' ? result : {}), session },
    human: `已请求停止会话 ${sessionId}${session?.state ? ` · 状态=${session.state}` : ''}`,
  }
}

async function cmdClose(ctx, rest) {
  assertAllowedFlags(ctx.flags, [])
  const sessionId = requirePositional(rest, 0, '<sessionId>')
  requireNoExtra(rest.slice(1), 'agents close')
  const result = await ctx.client.delete(`/studio/agent-sessions/${enc(sessionId)}`, undefined, {
    idempotencyKey: newIdempotencyKey(),
  })
  const session = unwrapSession(result)
  return {
    data: { ...(result && typeof result === 'object' ? result : {}), closed: true, session },
    human: `已关闭会话 ${sessionId}${session?.state ? ` · 状态=${session.state}` : ''}`,
  }
}

async function cmdSearch(ctx, rest) {
  assertAllowedFlags(ctx.flags, ['--q', '--limit'])
  const positional = rest[0]
  if (positional !== undefined) requireNoExtra(rest.slice(1), 'agents search')
  const queryText = positional ?? singleFlag(ctx.flags, '--q')
  if (!queryText || !String(queryText).trim()) {
    throw new UsageError('agents search 需要查询文本：matrix agents search <query>')
  }
  const limit = parseIntegerFlag(ctx.flags, '--limit', { min: 1, max: 200 })
  const query = { q: String(queryText).trim() }
  if (limit !== undefined) query.limit = limit
  const result = await ctx.client.get('/studio/agent-sessions/search', { query })
  const items = itemsFrom(result)
  const human =
    items.length === 0
      ? '未找到匹配的 Agent 会话'
      : formatTable(
          ['会话', 'Agent', '形态', '状态', '标题'],
          items.map((item) => [
            item?.id ?? '-',
            item?.agentId ?? '-',
            item?.mode ?? '-',
            item?.state ?? '-',
            truncate(item?.title ?? '', 32) || '-',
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

export { fetchSession, sessionStateOf }
