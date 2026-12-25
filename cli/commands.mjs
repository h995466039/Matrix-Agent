import crypto from 'node:crypto'
import { CliError, UsageError } from './errors.mjs'
import {
  assertAllowedFlags,
  multiFlag,
  singleFlag,
} from './args.mjs'
import { formatTable, shortHash, truncate } from './format.mjs'
import {
  redactPath,
  redactString,
  redactUrlForDisplay,
} from './redact.mjs'

const enc = encodeURIComponent
const TERMINAL_GENERATION_STATES = new Set(['completed', 'failed', 'stopped', 'interrupted'])

function newKey(prefix) {
  return `${prefix}-${crypto.randomUUID()}`
}

function requireNoExtra(rest, label) {
  if (rest.length > 0) throw new UsageError(`${label} 不接受多余参数：${rest.join(' ')}`)
}

function requirePositional(rest, index, label) {
  const value = rest[index]
  if (!value) throw new UsageError(`缺少参数 ${label}`)
  return value
}

function parseIntegerFlag(flags, name, options = {}) {
  const raw = singleFlag(flags, name)
  if (raw === undefined) return options.defaultValue
  if (!/^\d+$/.test(raw)) throw new UsageError(`${name} 必须是非负整数`)
  const value = Number(raw)
  const min = options.min ?? 0
  const max = options.max ?? Number.MAX_SAFE_INTEGER
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new UsageError(`${name} 必须在 ${min}–${max} 之间`)
  }
  return value
}

function parseReasoning(flags) {
  const raw = singleFlag(flags, '--reasoning')
  if (raw === undefined) return undefined
  const value = raw.trim().toLowerCase()
  if (!['low', 'medium', 'high'].includes(value)) {
    throw new UsageError('--reasoning 仅支持 low、medium 或 high')
  }
  return value
}

function collectList(flags, name) {
  const values = multiFlag(flags, name)
    .flatMap((entry) => entry.split(','))
    .map((entry) => entry.trim())
    .filter(Boolean)
  return [...new Set(values)]
}

async function readBody(flags, stdin = process.stdin) {
  const fromFlag = singleFlag(flags, '--body')
  if (fromFlag !== undefined) {
    if (!fromFlag.trim()) throw new UsageError('--body 不能为空')
    return fromFlag
  }
  if (!stdin || stdin.isTTY) {
    throw new UsageError('需要 --body <文本> 或通过 stdin 提供正文')
  }
  const chunks = []
  for await (const chunk of stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (!text.trim()) throw new UsageError('stdin 正文为空；请使用 --body 或通过 stdin 提供内容')
  return text
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new CliError('已取消', { exitCode: 130, code: 'CANCELLED' }))
      return
    }
    let timer
    const onAbort = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      reject(new CliError('已取消', { exitCode: 130, code: 'CANCELLED' }))
    }
    timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, Math.max(0, ms))
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function parseTargetSpec(raw) {
  const text = String(raw ?? '').trim()
  if (!text) throw new UsageError('--target 不能为空')
  const match = /^(model|engine|agent|bot|team):([^@\s]+)(?:@(\d+))?$/.exec(text)
  if (match) {
    const version = match[3] !== undefined ? Number(match[3]) : undefined
    if (version !== undefined && (!Number.isInteger(version) || version <= 0)) {
      throw new UsageError('--target 版本号必须是正整数')
    }
    return { kind: match[1], id: match[2], version }
  }
  if (text.includes(':')) {
    throw new UsageError('--target 格式应为 <kind>:<id>[@<version>]，kind 为 model/engine/agent/bot/team')
  }
  return { id: text }
}

async function fetchTargets(client) {
  const data = await client.get('/studio/targets', { query: { limit: 100 } })
  return Array.isArray(data?.items) ? data.items : []
}

function targetFromItem(item) {
  return { kind: item.kind, id: item.id, version: Number(item.version) }
}

function findModelTarget(items, modelId) {
  return (
    items.find((item) => item.kind === 'model' && item.id === modelId) ??
    items.find(
      (item) =>
        item.kind === 'model' &&
        Array.isArray(item.models) &&
        item.models.some((model) => model?.id === modelId),
    )
  )
}

async function resolveTarget(client, options) {
  let target
  let item
  let items

  if (options.engineFlag !== undefined) {
    const engine = options.engineFlag.trim().toLowerCase()
    if (!['pi', 'dsh', 'opencode'].includes(engine)) {
      throw new UsageError('--engine 仅支持 pi、dsh 或 opencode')
    }
    items = await fetchTargets(client)
    item =
      items.find(
        (entry) =>
          entry.kind === 'engine' &&
          (String(entry.id).toLowerCase() === `eng-${engine}` ||
            String(entry.id).toLowerCase() === engine ||
            String(entry.name ?? '').toLowerCase() === engine ||
            String(entry.harness ?? '').toLowerCase() === engine),
      ) ??
      null
    if (!item) {
      throw new CliError(`未找到可用引擎目标（${options.engineFlag}）`, {
        exitCode: 1,
        code: 'TARGET_NOT_FOUND',
        details: { engine },
      })
    }
    target = targetFromItem(item)
  } else if (options.targetFlag !== undefined) {
    const spec = parseTargetSpec(options.targetFlag)
    if (spec.kind && spec.id && spec.version !== undefined) {
      target = { kind: spec.kind, id: spec.id, version: spec.version }
    } else {
      items = await fetchTargets(client)
      const matches = items.filter((entry) => {
        if (spec.kind && entry.kind !== spec.kind) return false
        return entry.id === spec.id || entry.name === spec.id
      })
      if (matches.length === 0) {
        throw new CliError(`未找到目标：${options.targetFlag}`, {
          exitCode: 1,
          code: 'TARGET_NOT_FOUND',
          details: { target: options.targetFlag },
        })
      }
      item = matches.find((entry) => entry.id === spec.id) ?? matches[0]
      target = targetFromItem(item)
    }
  } else if (options.modelFlag !== undefined) {
    items = await fetchTargets(client)
    item = findModelTarget(items, options.modelFlag)
    if (!item) {
      throw new CliError(`未找到模型目标：${options.modelFlag}`, {
        exitCode: 1,
        code: 'TARGET_NOT_FOUND',
        details: { model: options.modelFlag },
      })
    }
    target = targetFromItem(item)
  } else if (options.route === 'reply') {
    items = await fetchTargets(client)
    item =
      items.find((entry) => entry.kind === 'model' && entry.id === 'mdl-chat') ??
      items.find(
        (entry) =>
          entry.kind === 'model' &&
          Array.isArray(entry.routes) &&
          entry.routes.includes('reply'),
      ) ??
      items.find(
        (entry) => Array.isArray(entry.routes) && entry.routes.includes('reply'),
      )
    if (!item) {
      throw new CliError('未找到可用于回复的 Studio 目标', {
        exitCode: 1,
        code: 'TARGET_NOT_FOUND',
      })
    }
    target = targetFromItem(item)
  } else {
    throw new UsageError('task 需要 --engine <pi|dsh|opencode> 或 --target <kind:id[@version]>')
  }

  if (options.modelFlag !== undefined) {
    if (target.kind === 'model') {
      if (target.id !== options.modelFlag) {
        items = items ?? (await fetchTargets(client))
        const modelTarget = findModelTarget(items, options.modelFlag)
        if (!modelTarget) {
          throw new CliError(`未找到模型目标：${options.modelFlag}`, {
            exitCode: 1,
            code: 'TARGET_NOT_FOUND',
            details: { model: options.modelFlag },
          })
        }
        target = targetFromItem(modelTarget)
      }
    } else if (target.kind === 'team') {
      throw new UsageError('--model 不适用于 team 目标')
    } else {
      target = { ...target, modelId: options.modelFlag }
    }
  }

  return target
}

function extractGeneration(projection, generationId) {
  const studio = projection?.studio ?? {}
  const candidates = [studio.activeGeneration, studio.latestGeneration].filter(Boolean)
  const generation = candidates.find((entry) => entry?.id === generationId) ?? null
  const items = Array.isArray(projection?.items) ? projection.items : []
  const answerItems = items
    .filter(
      (item) =>
        item &&
        item.sourceType === 'studio_reply' &&
        item.payload &&
        item.payload.generationId === generationId,
    )
    .sort((left, right) => Number(left.seq ?? 0) - Number(right.seq ?? 0))
  const answerItem = answerItems[answerItems.length - 1] ?? null
  const payload = answerItem?.payload ?? {}
  const state = generation?.state ?? payload.state ?? 'unknown'
  const error = generation?.error ?? payload.error ?? null
  const usage = generation?.usage ?? payload.usage ?? null
  return {
    generation,
    answer: typeof answerItem?.body === 'string' ? answerItem.body : '',
    state: String(state),
    error: error && typeof error === 'object' ? error : null,
    usage: usage && typeof usage === 'object' ? usage : null,
    answerItem,
  }
}

async function waitForGeneration(ctx, { conversationId, generationId, stream }) {
  const deadline = Date.now() + ctx.timeoutMs
  let printed = ''
  let result = null

  try {
    while (true) {
      if (ctx.signal?.aborted) {
        throw new CliError('已取消', { exitCode: 130, code: 'CANCELLED' })
      }
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        throw new CliError(`等待生成完成超时（${ctx.timeoutSec}s）`, {
          exitCode: 1,
          code: 'WAIT_TIMEOUT',
          details: { conversationId, generationId, state: result?.state ?? 'unknown' },
        })
      }
      let projection
      try {
        projection = await ctx.client.get(`/conversations/${enc(conversationId)}`, {
          timeoutMs: Math.max(50, Math.min(ctx.timeoutMs, remaining)),
        })
      } catch (error) {
        if (error instanceof CliError && error.code === 'REQUEST_TIMEOUT' && Date.now() >= deadline) {
          throw new CliError(`等待生成完成超时（${ctx.timeoutSec}s）`, {
            exitCode: 1,
            code: 'WAIT_TIMEOUT',
            details: { conversationId, generationId, state: result?.state ?? 'unknown' },
          })
        }
        throw error
      }
      const info = extractGeneration(projection, generationId)
      result = info

      if (stream) {
        const safeAnswer = redactString(info.answer, ctx.token)
        if (safeAnswer.startsWith(printed)) {
          const delta = safeAnswer.slice(printed.length)
          if (delta) ctx.stdout.write(delta)
          printed = safeAnswer
        } else if (safeAnswer !== printed) {
          if (printed && !printed.endsWith('\n')) ctx.stdout.write('\n')
          ctx.stdout.write(safeAnswer)
          printed = safeAnswer
        }
      }

      if (TERMINAL_GENERATION_STATES.has(info.state)) return info

      const waitLeft = deadline - Date.now()
      if (waitLeft <= 0) {
        throw new CliError(`等待生成完成超时（${ctx.timeoutSec}s）`, {
          exitCode: 1,
          code: 'WAIT_TIMEOUT',
          details: { conversationId, generationId, state: info.state },
        })
      }
      await sleep(Math.min(ctx.pollMs, waitLeft), ctx.signal)
    }
  } finally {
    if (stream && printed && !printed.endsWith('\n')) ctx.stdout.write('\n')
  }
}

function generationFailureError(conversationId, generationId, info) {
  const state = info.state
  if (state === 'failed') {
    const message =
      (info.error && typeof info.error.message === 'string' && info.error.message) ||
      (info.error && typeof info.error.code === 'string' && info.error.code) ||
      '生成失败'
    return new CliError(message, {
      exitCode: 1,
      code:
        (info.error && typeof info.error.code === 'string' && info.error.code) ||
        'GENERATION_FAILED',
      details: {
        conversationId,
        generationId,
        state,
        ...(info.error && typeof info.error.retryable === 'boolean'
          ? { retryable: info.error.retryable }
          : {}),
      },
    })
  }
  return new CliError(`生成未完成（状态：${state}）`, {
    exitCode: 1,
    code: `GENERATION_${String(state).toUpperCase()}`,
    details: { conversationId, generationId, state },
  })
}

export async function cmdStatus(ctx) {
  assertAllowedFlags(ctx.flags, [])
  requireNoExtra(ctx.positionals, 'status')
  const [health, capabilities] = await Promise.all([
    ctx.client.get('/health'),
    ctx.client.get('/studio/capabilities'),
  ])
  const features = capabilities?.features ?? {}
  const enabled = Object.entries(features)
    .filter(([, value]) => value === true)
    .map(([key]) => key)
    .join(', ')
  const data = {
    cliVersion: ctx.cliVersion,
    baseUrl: redactUrlForDisplay(ctx.client.baseUrl),
    health,
    capabilities,
  }
  const human = [
    `控制面: ${redactUrlForDisplay(ctx.client.baseUrl)}`,
    `CLI 版本: ${ctx.cliVersion} · Studio 协议: ${capabilities?.protocol ?? '?'} · 目录版本: ${capabilities?.catalogRevision ?? '?'}`,
    `健康: ${health?.status ?? '未知'} · dbOk=${String(health?.dbOk)} · activeRuns=${health?.activeRuns ?? '?'} · uptimeSec=${health?.uptimeSec ?? '?'}`,
    `能力: ${enabled || '无'}`,
  ].join('\n')
  return { data, human }
}

export async function cmdProjects(ctx) {
  const sub = ctx.positionals[0]
  const rest = ctx.positionals.slice(1)
  if (!sub) throw new UsageError('用法: matrix projects list | projects add --path <p> --code <c>')
  if (sub === 'list') {
    assertAllowedFlags(ctx.flags, [])
    requireNoExtra(rest, 'projects list')
    const data = await ctx.client.get('/projects')
    const items = Array.isArray(data?.items) ? data.items : []
    const human =
      items.length === 0
        ? '暂无项目'
        : formatTable(
            ['ID', '编码', '名称', '路径(脱敏)', '允许引擎'],
            items.map((project) => [
              project.id ?? '',
              project.code ?? '',
              project.name ?? '',
              redactPath(project.path ?? ''),
              Array.isArray(project.allowedHarnesses)
                ? project.allowedHarnesses.join(',')
                : '',
            ]),
          )
    return { data: { items }, human }
  }
  if (sub === 'add') {
    assertAllowedFlags(ctx.flags, ['--path', '--name', '--code', '--options'])
    requireNoExtra(rest, 'projects add')
    const projectPath = singleFlag(ctx.flags, '--path', { required: true })
    const code = singleFlag(ctx.flags, '--code', { required: true })
    const name = singleFlag(ctx.flags, '--name')
    const optionsRaw = singleFlag(ctx.flags, '--options')
    let options = {}
    if (optionsRaw !== undefined) {
      try {
        const parsed = JSON.parse(optionsRaw)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('not an object')
        }
        options = parsed
      } catch {
        throw new UsageError('--options 必须是 JSON 对象，例如 \'{"allowedHarnesses":["PI"]}\'')
      }
    }
    const body = { ...options, path: projectPath, code, ...(name ? { name } : {}) }
    const result = await ctx.client.post('/projects', body, {
      idempotencyKey: newKey('project'),
    })
    const project = result?.project
    const human = project
      ? [
          `已注册项目 ${project.code ?? code}（${project.id ?? '?'}）`,
          `名称: ${project.name ?? name ?? ''}`,
          `路径: ${redactPath(project.path ?? projectPath)}`,
        ].join('\n')
      : '已注册项目'
    return { data: result, human }
  }
  throw new UsageError(`未知 projects 子命令：${sub}（支持 list、add）`)
}

export async function cmdConversations(ctx) {
  const sub = ctx.positionals[0]
  const rest = ctx.positionals.slice(1)
  if (!sub) throw new UsageError('用法: matrix conversations list | conversations show <id>')
  if (sub === 'list') {
    assertAllowedFlags(ctx.flags, ['--limit', '--cursor', '--state', '--project', '--q'])
    requireNoExtra(rest, 'conversations list')
    const limit = parseIntegerFlag(ctx.flags, '--limit', { min: 1, max: 100 })
    const cursor = singleFlag(ctx.flags, '--cursor')
    if (cursor !== undefined && !/^\d+$/.test(cursor)) {
      throw new UsageError('--cursor 必须是数字')
    }
    const state = singleFlag(ctx.flags, '--state')
    if (state !== undefined && !['active', 'paused', 'archived', 'canceled'].includes(state)) {
      throw new UsageError('--state 仅支持 active、paused、archived、canceled')
    }
    const projectId = singleFlag(ctx.flags, '--project')
    const q = singleFlag(ctx.flags, '--q')
    const data = await ctx.client.get('/conversations', {
      query: { limit, cursor, state, projectId, q },
    })
    const items = Array.isArray(data?.items) ? data.items : []
    const human =
      items.length === 0
        ? '暂无会话'
        : formatTable(
            ['ID', '标题', '状态', '项目', '最近消息'],
            items.map((entry) => {
              const conversation = entry.conversation ?? {}
              const projects = entry.primaryProjectCode
                ? entry.primaryProjectCode
                : entry.memberCount
                  ? `${entry.memberCount} 个项目`
                  : ''
              return [
                conversation.id ?? '',
                conversation.title ?? '',
                conversation.state ?? '',
                projects,
                truncate(entry.lastItemPreview ?? '', 50),
              ]
            }),
          )
    return { data, human }
  }
  if (sub === 'show') {
    assertAllowedFlags(ctx.flags, [])
    const id = requirePositional(rest, 0, '<id>')
    requireNoExtra(rest.slice(1), 'conversations show')
    const data = await ctx.client.get(`/conversations/${enc(id)}`)
    const conversation = data?.conversation ?? {}
    const lines = [
      `会话: ${conversation.id ?? id} · ${conversation.title ?? ''}`,
      `状态: ${conversation.state ?? '?'} · revision=${conversation.revision ?? '?'} · kind=${conversation.kind ?? '?'} · phase=${data?.phaseLabel ?? data?.phase ?? '?'}`,
    ]
    const members = Array.isArray(data?.members) ? data.members : []
    if (members.length > 0) {
      lines.push(
        `成员: ${members
          .map(
            (member) =>
              `${member.projectCode ?? member.projectId ?? '?'}${member.displayName ? `(${member.displayName})` : ''}`,
          )
          .join(', ')}`,
      )
    }
    const studio = data?.studio
    if (studio) {
      const latest = studio.latestGeneration
      const active = studio.activeGeneration
      const reasons = Array.isArray(studio.pendingReasons) ? studio.pendingReasons : []
      lines.push(
        `Studio: 最新生成=${latest ? `${latest.id} ${latest.state}` : '无'}${active ? ` · 进行中=${active.id} ${active.state}` : ''} · 待处理=${reasons.join(',') || '无'}`,
      )
    }
    const plan = data?.plan
    if (plan) {
      lines.push(
        `方案: ${plan.id ?? '?'} v${plan.version ?? '?'} ${plan.state ?? '?'}${plan.authorized ? '（已授权）' : '（未授权）'} digest=${String(plan.digest ?? '').slice(0, 12)}`,
      )
    }
    const bindings = Array.isArray(data?.bindings) ? data.bindings : []
    if (bindings.length > 0) {
      lines.push(
        `工作树: ${bindings
          .map(
            (binding) =>
              `${binding.projectId ?? '?'}:${binding.worktreePath ? redactPath(binding.worktreePath) : '无'}${binding.branch ? `@${binding.branch}` : ''} [${binding.state ?? '?'}]`,
          )
          .join(' | ')}`,
      )
    }
    const decisions = Array.isArray(data?.decisions) ? data.decisions : []
    if (decisions.length > 0) {
      lines.push(
        `待决定: ${decisions
          .slice(0, 8)
          .map((decision) => `${decision.kind}:${decision.targetId}`)
          .join(', ')}`,
      )
    }
    const items = Array.isArray(data?.items) ? data.items : []
    if (items.length > 0) {
      lines.push('最近条目:')
      for (const item of items.slice(-8)) {
        lines.push(
          `  #${item.seq ?? '?'} ${item.sourceType ?? item.kind ?? '?'}: ${truncate(item.body ?? '', 140)}`,
        )
      }
    }
    return { data, human: lines.join('\n') }
  }
  throw new UsageError(`未知 conversations 子命令：${sub}（支持 list、show）`)
}

export async function cmdChat(ctx) {
  assertAllowedFlags(ctx.flags, [
    '--conversation',
    '--target',
    '--model',
    '--reasoning',
    '--body',
    '--project',
    '--title',
  ])
  requireNoExtra(ctx.positionals, 'chat')
  const body = await readBody(ctx.flags, ctx.stdin)
  const reasoningEffort = parseReasoning(ctx.flags)
  const projects = collectList(ctx.flags, '--project')
  const conversationFlag = singleFlag(ctx.flags, '--conversation')
  const title = singleFlag(ctx.flags, '--title')
  const targetFlag = singleFlag(ctx.flags, '--target')
  const modelFlag = singleFlag(ctx.flags, '--model')
  const target = await resolveTarget(ctx.client, { targetFlag, modelFlag, route: 'reply' })
  const input = {
    clientId: newKey('cli'),
    body,
    target,
    ...(reasoningEffort ? { reasoningEffort } : {}),
    projectIds: projects,
    route: 'reply',
  }

  let conversationId
  let receipt
  if (conversationFlag) {
    const projection = await ctx.client.get(`/conversations/${enc(conversationFlag)}`)
    const revision = projection?.conversation?.revision
    if (typeof revision !== 'number') {
      throw new CliError('无法从会话投影读取当前 revision', {
        exitCode: 1,
        code: 'INVALID_CONVERSATION',
        details: { conversationId: conversationFlag },
      })
    }
    const result = await ctx.client.post(
      `/studio/conversations/${enc(conversationFlag)}/inputs`,
      { expectedConversationRevision: revision, input },
      { idempotencyKey: newKey('chat') },
    )
    receipt = result?.receipt
    conversationId = receipt?.conversationId ?? conversationFlag
  } else {
    const payload = {
      ...(title ? { title } : {}),
      ...(projects.length > 0 ? { projectIds: projects } : {}),
      input,
    }
    const result = await ctx.client.post('/studio/conversations', payload, {
      idempotencyKey: newKey('chat'),
    })
    receipt = result?.receipt
    conversationId = result?.conversation?.id ?? receipt?.conversationId
  }

  const generationId = receipt?.generationId
  if (!conversationId || !generationId) {
    throw new CliError('Studio 回执缺少 conversationId 或 generationId', {
      exitCode: 1,
      code: 'INVALID_RECEIPT',
      details: { conversationId: conversationId ?? null },
    })
  }

  const outcome = await waitForGeneration(ctx, {
    conversationId,
    generationId,
    stream: !ctx.json,
  })
  if (outcome.state !== 'completed') {
    throw generationFailureError(conversationId, generationId, outcome)
  }

  const data = {
    conversationId,
    receipt,
    generation: outcome.generation,
    answer: outcome.answer,
    state: outcome.state,
    usage: outcome.usage,
  }
  return ctx.json ? { data } : { data, streamed: true }
}

export async function cmdTask(ctx) {
  assertAllowedFlags(ctx.flags, [
    '--conversation',
    '--project',
    '--engine',
    '--intent',
    '--target',
    '--model',
    '--reasoning',
    '--body',
    '--title',
  ])
  requireNoExtra(ctx.positionals, 'task')
  const body = await readBody(ctx.flags, ctx.stdin)
  const projects = collectList(ctx.flags, '--project')
  if (projects.length === 0) {
    throw new UsageError('task 需要 --project <projectId>（可重复或用逗号分隔）')
  }
  const engineFlag = singleFlag(ctx.flags, '--engine')
  const targetFlag = singleFlag(ctx.flags, '--target')
  if (engineFlag !== undefined && targetFlag !== undefined) {
    throw new UsageError('--engine 与 --target 不能同时使用')
  }
  if (engineFlag === undefined && targetFlag === undefined) {
    throw new UsageError('task 需要 --engine <pi|dsh|opencode> 或 --target <kind:id[@version]>')
  }
  const intent = (singleFlag(ctx.flags, '--intent') ?? 'auto').trim().toLowerCase()
  if (!['auto', 'inspect', 'plan'].includes(intent)) {
    throw new UsageError('--intent 仅支持 auto、inspect 或 plan')
  }
  const reasoningEffort = parseReasoning(ctx.flags)
  const modelFlag = singleFlag(ctx.flags, '--model')
  const conversationFlag = singleFlag(ctx.flags, '--conversation')
  const title = singleFlag(ctx.flags, '--title')
  const target = await resolveTarget(ctx.client, {
    engineFlag,
    targetFlag,
    modelFlag,
    route: 'task',
  })
  const input = {
    clientId: newKey('cli'),
    body,
    target,
    ...(reasoningEffort ? { reasoningEffort } : {}),
    projectIds: projects,
    route: 'task',
    intent,
  }

  let conversationId
  let receipt
  let conversation
  if (conversationFlag) {
    const projection = await ctx.client.get(`/conversations/${enc(conversationFlag)}`)
    const revision = projection?.conversation?.revision
    if (typeof revision !== 'number') {
      throw new CliError('无法从会话投影读取当前 revision', {
        exitCode: 1,
        code: 'INVALID_CONVERSATION',
        details: { conversationId: conversationFlag },
      })
    }
    const result = await ctx.client.post(
      `/studio/conversations/${enc(conversationFlag)}/inputs`,
      { expectedConversationRevision: revision, input },
      { idempotencyKey: newKey('task') },
    )
    receipt = result?.receipt
    conversationId = receipt?.conversationId ?? conversationFlag
  } else {
    const payload = {
      ...(title ? { title } : {}),
      projectIds: projects,
      input,
    }
    const result = await ctx.client.post('/studio/conversations', payload, {
      idempotencyKey: newKey('task'),
    })
    receipt = result?.receipt
    conversation = result?.conversation
    conversationId = conversation?.id ?? receipt?.conversationId
  }
  if (!conversationId || !receipt) {
    throw new CliError('Studio 回执缺少 conversationId 或 receipt', {
      exitCode: 1,
      code: 'INVALID_RECEIPT',
    })
  }
  const data = {
    conversationId,
    receipt,
    ...(conversation ? { conversation } : {}),
  }
  const human = [
    '已提交 Studio 任务输入（route=task）',
    `会话: ${conversationId}`,
    `回执: turn=${receipt.turnId ?? '?'} input=${receipt.inputId ?? '?'} state=${receipt.state ?? '?'} intent=${receipt.intent ?? intent}`,
    `目标: ${receipt.target?.kind ?? target.kind}:${receipt.target?.id ?? target.id}@${receipt.target?.version ?? target.version}`,
    `项目: ${(receipt.projectIds ?? projects).join(', ')}`,
  ].join('\n')
  return { data, human }
}

export async function cmdApprovals(ctx) {
  const sub = ctx.positionals[0]
  const rest = ctx.positionals.slice(1)
  if (!sub) {
    throw new UsageError('用法: matrix approvals list | show <id> | decide <id> | authorize | resolve')
  }
  if (sub === 'list') {
    assertAllowedFlags(ctx.flags, ['--state', '--mission'])
    requireNoExtra(rest, 'approvals list')
    const state = (singleFlag(ctx.flags, '--state') ?? 'pending').trim().toLowerCase()
    if (!['pending', 'resolved', 'all'].includes(state)) {
      throw new UsageError('--state 仅支持 pending、resolved 或 all')
    }
    const missionId = singleFlag(ctx.flags, '--mission')
    const data = await ctx.client.get('/approvals', { query: { state, missionId } })
    const items = Array.isArray(data?.items) ? data.items : []
    const human =
      items.length === 0
        ? `暂无审批记录（state=${state}，待处理 ${data?.pendingCount ?? 0}）`
        : [
            formatTable(
              ['ID', '状态', '风险', '项目', '触发', '标题'],
              items.map((approval) => [
                approval.id ?? '',
                approval.state ?? '',
                approval.risk ?? '',
                approval.projectCode ?? '',
                approval.triggerType ?? '',
                truncate(approval.title ?? '', 44),
              ]),
            ),
            `待处理总数: ${data?.pendingCount ?? 0}`,
          ].join('\n')
    return { data, human }
  }
  if (sub === 'show') {
    assertAllowedFlags(ctx.flags, [])
    const id = requirePositional(rest, 0, '<approvalId>')
    requireNoExtra(rest.slice(1), 'approvals show')
    const data = await ctx.client.get(`/approvals/${enc(id)}`)
    const approval = data?.approval ?? {}
    const lines = [
      `审批: ${approval.id ?? id} · ${approval.title ?? ''}`,
      `状态: ${approval.state ?? '?'} · 风险=${approval.risk ?? '?'} · 项目=${approval.projectCode ?? '?'} · 触发=${approval.triggerType ?? '?'}`,
      `请求动作: ${approval.requestedAction ?? ''}`,
      `理由: ${approval.rationale ?? ''}`,
    ]
    if (approval.runId) lines.push(`运行: ${approval.runId}`)
    if (data?.run?.state) lines.push(`运行状态: ${data.run.state}`)
    const evidence = Array.isArray(approval.evidence) ? approval.evidence : []
    if (evidence.length > 0) {
      lines.push('证据:')
      for (const entry of evidence.slice(0, 8)) lines.push(`  - ${entry}`)
    }
    return { data, human: lines.join('\n') }
  }
  if (sub === 'decide') {
    assertAllowedFlags(ctx.flags, ['--decision', '--note'])
    const id = requirePositional(rest, 0, '<approvalId>')
    requireNoExtra(rest.slice(1), 'approvals decide')
    const decision = singleFlag(ctx.flags, '--decision', { required: true }).trim().toLowerCase()
    if (!['approved', 'rejected'].includes(decision)) {
      throw new UsageError('--decision 仅支持 approved 或 rejected')
    }
    const note = singleFlag(ctx.flags, '--note')
    const body = { decision, ...(note !== undefined ? { note } : {}) }
    const result = await ctx.client.post(`/approvals/${enc(id)}/decide`, body, {
      idempotencyKey: newKey('approval'),
    })
    const human = `已${decision === 'approved' ? '批准' : '驳回'}审批 ${id}（当前状态：${result?.approval?.state ?? decision}）`
    return { data: result, human }
  }
  if (sub === 'authorize') {
    assertAllowedFlags(ctx.flags, [
      '--conversation',
      '--plan-id',
      '--plan-version',
      '--digest',
      '--revision',
    ])
    requireNoExtra(rest, 'approvals authorize')
    const conversationId = singleFlag(ctx.flags, '--conversation', { required: true })
    const projection = await ctx.client.get(`/conversations/${enc(conversationId)}`)
    const plan = projection?.plan ?? null
    const digest = singleFlag(ctx.flags, '--digest') ?? plan?.digest
    if (!digest) {
      throw new CliError('当前会话没有可授权的方案（缺少 plan.digest）', {
        exitCode: 1,
        code: 'PLAN_NOT_FOUND',
        details: { conversationId },
      })
    }
    const planId = singleFlag(ctx.flags, '--plan-id') ?? plan?.id
    const planVersionFlag = singleFlag(ctx.flags, '--plan-version')
    let planVersion
    if (planVersionFlag !== undefined) {
      if (!/^\d+$/.test(planVersionFlag) || Number(planVersionFlag) <= 0) {
        throw new UsageError('--plan-version 必须是正整数')
      }
      planVersion = Number(planVersionFlag)
    } else if (plan?.version !== undefined) {
      planVersion = Number(plan.version)
    }
    const revisionFlag = singleFlag(ctx.flags, '--revision')
    let revision
    if (revisionFlag !== undefined) {
      if (!/^\d+$/.test(revisionFlag)) throw new UsageError('--revision 必须是非负整数')
      revision = Number(revisionFlag)
    } else {
      revision = projection?.conversation?.revision
    }
    if (typeof revision !== 'number') {
      throw new CliError('无法从会话投影读取当前 revision', {
        exitCode: 1,
        code: 'INVALID_CONVERSATION',
        details: { conversationId },
      })
    }
    const body = {
      action: 'authorize',
      digest,
      ...(planId ? { planId } : {}),
      ...(planVersion !== undefined ? { planVersion } : {}),
      expectedConversationRevision: revision,
    }
    const result = await ctx.client.post(
      `/conversations/${enc(conversationId)}/actions`,
      body,
      { idempotencyKey: newKey('authorize') },
    )
    const data = { conversationId, planId: planId ?? null, planVersion: planVersion ?? null, digest, result }
    const human = `已授权方案 ${planId ?? ''}${planVersion !== undefined ? ` v${planVersion}` : ''}（会话 ${conversationId}）`
    return { data, human }
  }
  if (sub === 'resolve') {
    assertAllowedFlags(ctx.flags, [
      '--conversation',
      '--kind',
      '--target',
      '--resolution',
      '--decision',
      '--revision',
    ])
    requireNoExtra(rest, 'approvals resolve')
    const conversationId = singleFlag(ctx.flags, '--conversation', { required: true })
    const kind = singleFlag(ctx.flags, '--kind', { required: true }).trim().toLowerCase()
    if (!['case', 'message', 'decision', 'approval'].includes(kind)) {
      throw new UsageError('--kind 仅支持 case、message、decision 或 approval')
    }
    const targetId = singleFlag(ctx.flags, '--target', { required: true })
    const resolution = singleFlag(ctx.flags, '--resolution', { required: true })
    const decision = singleFlag(ctx.flags, '--decision')
    const revisionFlag = singleFlag(ctx.flags, '--revision')
    let revision
    if (revisionFlag !== undefined) {
      if (!/^\d+$/.test(revisionFlag)) throw new UsageError('--revision 必须是非负整数')
      revision = Number(revisionFlag)
    } else {
      const projection = await ctx.client.get(`/conversations/${enc(conversationId)}`)
      revision = projection?.conversation?.revision
    }
    if (typeof revision !== 'number') {
      throw new CliError('无法从会话投影读取当前 revision', {
        exitCode: 1,
        code: 'INVALID_CONVERSATION',
        details: { conversationId },
      })
    }
    const body = {
      action: 'decide',
      kind,
      targetId,
      resolution,
      ...(decision !== undefined ? { decision } : {}),
      expectedConversationRevision: revision,
    }
    const result = await ctx.client.post(
      `/conversations/${enc(conversationId)}/actions`,
      body,
      { idempotencyKey: newKey('resolve') },
    )
    const data = { conversationId, kind, targetId, resolution, result }
    const human = `已提交决定（${kind}:${targetId}，会话 ${conversationId}）`
    return { data, human }
  }
  throw new UsageError(`未知 approvals 子命令：${sub}（支持 list、show、decide、authorize、resolve）`)
}

export async function cmdWorktrees(ctx) {
  assertAllowedFlags(ctx.flags, ['--conversation', '--ssh-host', '--root', '--path'])
  requireNoExtra(ctx.positionals, 'worktrees')
  const conversationId = singleFlag(ctx.flags, '--conversation')
  const sshHost = singleFlag(ctx.flags, '--ssh-host')
  const root = singleFlag(ctx.flags, '--root')
  const pathFlag = singleFlag(ctx.flags, '--path')
  if (conversationId && sshHost) {
    throw new UsageError('--conversation 与 --ssh-host 只能二选一')
  }
  if (!conversationId && !sshHost) {
    throw new UsageError('worktrees 需要 --conversation <id> 或 --ssh-host <hostId>')
  }
  if (root !== undefined && !sshHost) throw new UsageError('--root 仅用于 --ssh-host 模式')
  if (pathFlag !== undefined && !sshHost) throw new UsageError('--path 仅用于 --ssh-host 模式')

  if (sshHost) {
    const data = await ctx.client.get(`/studio/ssh-hosts/${enc(sshHost)}/git/worktrees`, {
      query: { root, path: pathFlag },
    })
    const items = Array.isArray(data?.items) ? data.items : []
    const lines = []
    if (data?.ok === false) {
      lines.push(`git 输出: ${truncate(data?.stderr || data?.stdout || '读取失败', 200)}`)
    }
    if (items.length === 0) {
      lines.push('暂无工作树')
    } else {
      lines.push(
        formatTable(
          ['路径(脱敏)', '分支', 'HEAD', '标记'],
          items.map((worktree) => {
            const flags = []
            if (worktree.bare) flags.push('bare')
            if (worktree.detached) flags.push('detached')
            if (worktree.locked) flags.push('locked')
            if (worktree.prunable) flags.push('prunable')
            return [
              redactPath(worktree.path ?? ''),
              worktree.branch ?? (worktree.detached ? '(detached)' : ''),
              shortHash(worktree.head ?? ''),
              flags.join(',') || '-',
            ]
          }),
        ),
      )
    }
    return { data, human: lines.join('\n') }
  }

  const projection = await ctx.client.get(`/conversations/${enc(conversationId)}`)
  const members = Array.isArray(projection?.members) ? projection.members : []
  const projectCode = new Map(members.map((member) => [member.projectId, member.projectCode]))
  const bindings = Array.isArray(projection?.bindings) ? projection.bindings : []
  const attempts = (Array.isArray(projection?.attempts) ? projection.attempts : []).filter(
    (attempt) => attempt && attempt.worktree,
  )
  const lines = []
  if (bindings.length === 0 && attempts.length === 0) {
    lines.push('该会话暂无工作树绑定或尝试')
  } else {
    if (bindings.length > 0) {
      lines.push(
        formatTable(
          ['项目', 'Harness', '分支', '工作树(脱敏)', '状态', 'HEAD'],
          bindings.map((binding) => [
            projectCode.get(binding.projectId) ?? binding.projectId ?? '',
            binding.harness ?? '',
            binding.branch ?? '',
            binding.worktreePath ? redactPath(binding.worktreePath) : '无',
            binding.state ?? '',
            shortHash(binding.headCommit ?? ''),
          ]),
        ),
      )
    }
    if (attempts.length > 0) {
      if (bindings.length > 0) lines.push('')
      lines.push(
        formatTable(
          ['尝试', '项目', 'Harness', '工作树(脱敏)', '结果', 'HEAD'],
          attempts.map((attempt) => [
            attempt.id ?? '',
            projectCode.get(attempt.projectId) ?? attempt.projectId ?? '',
            attempt.harness ?? '',
            redactPath(attempt.worktree ?? ''),
            attempt.outcome ?? '',
            shortHash(attempt.headCommit ?? ''),
          ]),
        ),
      )
    }
  }
  const data = { conversationId, bindings, attempts }
  return { data, human: lines.join('\n') }
}

async function resolveConversationProject(client, conversationId, projectFlag) {
  if (projectFlag) return projectFlag
  const projection = await client.get(`/conversations/${enc(conversationId)}`)
  const members = Array.isArray(projection?.members) ? projection.members : []
  if (members.length === 1 && members[0]?.projectId) return members[0].projectId
  if (members.length === 0) {
    throw new UsageError('会话没有关联项目，请提供 --project <projectId>')
  }
  throw new UsageError(`会话包含 ${members.length} 个项目，请用 --project <projectId> 指定`)
}

export async function cmdGit(ctx) {
  const sub = ctx.positionals[0]
  const rest = ctx.positionals.slice(1)
  if (!sub) throw new UsageError('用法: matrix git status|diff|history --conversation <id> ...')
  if (sub === 'status') {
    assertAllowedFlags(ctx.flags, ['--conversation', '--project', '--worktree'])
    requireNoExtra(rest, 'git status')
    const conversationId = singleFlag(ctx.flags, '--conversation', { required: true })
    const projectId = await resolveConversationProject(
      ctx.client,
      conversationId,
      singleFlag(ctx.flags, '--project'),
    )
    const worktreeId = singleFlag(ctx.flags, '--worktree')
    const data = await ctx.client.get(
      `/studio/conversations/${enc(conversationId)}/git/status`,
      { query: { projectId, ...(worktreeId ? { worktreeId } : {}) } },
    )
    const files = Array.isArray(data?.files) ? data.files : []
    const lines = [
      `分支: ${data?.branch ?? '?'} · HEAD: ${shortHash(data?.head ?? '') || '(无提交)'} · ${data?.clean ? '工作区干净' : `有 ${files.length} 项改动`}`,
    ]
    if (files.length > 0) {
      lines.push(
        formatTable(
          ['状态', '路径'],
          files.map((file) => [file.status ?? '', file.path ?? '']),
        ),
      )
    }
    return { data, human: lines.join('\n') }
  }
  if (sub === 'diff') {
    assertAllowedFlags(ctx.flags, ['--conversation', '--project', '--worktree', '--path'])
    requireNoExtra(rest, 'git diff')
    const conversationId = singleFlag(ctx.flags, '--conversation', { required: true })
    const projectId = await resolveConversationProject(
      ctx.client,
      conversationId,
      singleFlag(ctx.flags, '--project'),
    )
    const worktreeId = singleFlag(ctx.flags, '--worktree')
    const filePath = singleFlag(ctx.flags, '--path')
    const data = await ctx.client.get(
      `/studio/conversations/${enc(conversationId)}/git/diff`,
      {
        query: {
          projectId,
          ...(worktreeId ? { worktreeId } : {}),
          ...(filePath ? { path: filePath } : {}),
        },
      },
    )
    const lines = [
      `分支: ${data?.branch ?? '?'} · HEAD: ${shortHash(data?.head ?? '') || '(无提交)'}`,
    ]
    const files = Array.isArray(data?.files) ? data.files : []
    if (files.length > 0) {
      lines.push(
        formatTable(
          ['状态', '路径', '+', '-'],
          files.map((file) => [
            file.status ?? '',
            file.path ?? '',
            file.additions ?? '',
            file.deletions ?? '',
          ]),
        ),
      )
    }
    if (data?.diff) lines.push('', String(data.diff))
    return { data, human: lines.join('\n') }
  }
  if (sub === 'history') {
    assertAllowedFlags(ctx.flags, ['--conversation', '--project', '--worktree', '--limit'])
    requireNoExtra(rest, 'git history')
    const conversationId = singleFlag(ctx.flags, '--conversation', { required: true })
    const projectId = await resolveConversationProject(
      ctx.client,
      conversationId,
      singleFlag(ctx.flags, '--project'),
    )
    const worktreeId = singleFlag(ctx.flags, '--worktree')
    const limit = parseIntegerFlag(ctx.flags, '--limit', { min: 1, max: 100 })
    const data = await ctx.client.get(
      `/studio/conversations/${enc(conversationId)}/git/history`,
      { query: { projectId, ...(worktreeId ? { worktreeId } : {}), limit } },
    )
    const commits = Array.isArray(data?.commits) ? data.commits : []
    const human =
      commits.length === 0
        ? `分支: ${data?.branch ?? '?'} · HEAD: ${shortHash(data?.head ?? '') || '(无提交)'} · 暂无提交`
        : [
            `分支: ${data?.branch ?? '?'} · HEAD: ${shortHash(data?.head ?? '') || '(无提交)'}`,
            formatTable(
              ['提交', '作者', '时间', '主题'],
              commits.map((commit) => [
                shortHash(commit.hash ?? ''),
                commit.author ?? '',
                commit.time ?? '',
                truncate(commit.subject ?? '', 60),
              ]),
            ),
          ].join('\n')
    return { data, human }
  }
  throw new UsageError(`未知 git 子命令：${sub}（支持 status、diff、history）`)
}

export async function cmdAutomations(ctx) {
  const sub = ctx.positionals[0]
  const rest = ctx.positionals.slice(1)
  if (sub !== 'list') {
    throw new UsageError('automations 仅支持只读 list 子命令')
  }
  assertAllowedFlags(ctx.flags, ['--limit', '--cursor'])
  requireNoExtra(rest, 'automations list')
  const limit = parseIntegerFlag(ctx.flags, '--limit', { min: 1, max: 100 })
  const cursor = singleFlag(ctx.flags, '--cursor')
  if (cursor !== undefined && !/^\d+$/.test(cursor)) {
    throw new UsageError('--cursor 必须是数字')
  }
  const data = await ctx.client.get('/studio/automations', { query: { limit, cursor } })
  const items = Array.isArray(data?.items) ? data.items : []
  const human =
    items.length === 0
      ? '暂无定时任务'
      : formatTable(
          ['ID', '名称', '调度', '启用', '下次运行', '版本'],
          items.map((item) => [
            item.id ?? '',
            truncate(item.name ?? '', 30),
            `${item.schedule ?? ''}${item.at ? ` ${item.at}` : ''}${item.timeZone ? ` ${item.timeZone}` : ''}`.trim(),
            item.enabled ? '是' : '否',
            item.nextRunAt ?? '-',
            item.version ?? '',
          ]),
        )
  return { data, human }
}

export async function cmdProjectActions(ctx) {
  const sub = ctx.positionals[0]
  const rest = ctx.positionals.slice(1)
  if (sub !== 'read') {
    throw new UsageError('project-actions 仅支持只读 read 子命令')
  }
  assertAllowedFlags(ctx.flags, ['--conversation', '--action'])
  const conversationId = singleFlag(ctx.flags, '--conversation', { required: true })
  const actionFlag = singleFlag(ctx.flags, '--action')
  const positionalAction = rest[0]
  if (actionFlag !== undefined && positionalAction !== undefined) {
    throw new UsageError('动作 ID 只能通过 --action 或位置参数提供一次')
  }
  const actionId = actionFlag ?? positionalAction
  if (!actionId) throw new UsageError('缺少动作 ID（使用 --action <actionId>）')
  if (rest.length > 1) throw new UsageError('project-actions read 只接受一个动作 ID')
  const data = await ctx.client.get(
    `/studio/conversations/${enc(conversationId)}/project-actions/${enc(actionId)}`,
  )
  const lines = [
    `项目动作: ${data?.actionId ?? actionId} · ${data?.action ?? '?'} · 状态=${data?.state ?? '?'} · revision=${data?.revision ?? '?'}`,
    `会话: ${data?.conversationId ?? conversationId}`,
    `范围: projectId=${data?.scope?.projectId ?? '?'}${data?.scope?.worktreeId ? ` · worktreeId=${data.scope.worktreeId}` : ''}`,
    `路径: ${data?.path ? redactPath(data.path) : '-'} · 分支=${data?.branch ?? '-'}`,
  ]
  if (data?.expectedHead) lines.push(`expectedHead: ${shortHash(data.expectedHead)}`)
  if (data?.headAfter) lines.push(`headAfter: ${shortHash(data.headAfter)}`)
  if (data?.patchHash) lines.push(`patchHash: ${shortHash(data.patchHash)}`)
  if (data?.summary) lines.push(`摘要: ${data.summary}`)
  return { data, human: lines.join('\n') }
}

const SESSION_PERMISSION_MODES = ['ask', 'accept_edits', 'approve_for_me', 'full_access']

const SESSION_PERMISSION_META = {
  ask: {
    label: '询问批准',
    description: '只读自动执行，修改、创建与执行前先询问你',
    warning: false,
  },
  accept_edits: {
    label: '接受编辑',
    description: '工作区文件编辑自动执行，创建、执行与删除前询问',
    warning: false,
  },
  approve_for_me: {
    label: '替我批准',
    description: '常规创建、编辑与执行自动完成，破坏性操作仍需确认',
    warning: false,
  },
  full_access: {
    label: '完全访问',
    description: '所有会话工具自动执行，不再逐次确认',
    warning: true,
  },
}

function isSessionPermissionMode(value) {
  return typeof value === 'string' && SESSION_PERMISSION_MODES.includes(value)
}

function sessionPermissionMeta(mode) {
  return SESSION_PERMISSION_META[mode] ?? SESSION_PERMISSION_META.ask
}

function parseSessionPermissionMode(flags, options = {}) {
  const raw = singleFlag(flags, '--mode', { required: options.required !== false })
  if (raw === undefined) return undefined
  const value = raw.trim().toLowerCase()
  if (!isSessionPermissionMode(value)) {
    throw new UsageError('--mode 仅支持 ask、accept_edits、approve_for_me 或 full_access')
  }
  return value
}

function normalizeSessionPermission(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { mode: 'ask', updatedAt: null, activeMode: null, appliesToNextTurn: false }
  }
  const mode = isSessionPermissionMode(raw.mode) ? raw.mode : 'ask'
  const activeMode = isSessionPermissionMode(raw.activeMode) ? raw.activeMode : null
  const updatedAt = typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : null
  const appliesToNextTurn =
    typeof raw.appliesToNextTurn === 'boolean'
      ? raw.appliesToNextTurn
      : Boolean(activeMode && activeMode !== mode)
  return { mode, updatedAt, activeMode, appliesToNextTurn }
}

function normalizeDefaultSessionPermission(raw) {
  const mode = isSessionPermissionMode(raw?.mode) ? raw.mode : 'ask'
  const updatedAt = typeof raw?.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : null
  return { mode, updatedAt }
}

function sessionPermissionNextTurnNotice(state) {
  if (state.appliesToNextTurn || (state.activeMode && state.activeMode !== state.mode)) {
    const running = state.activeMode
      ? `当前运行中的回复继续使用 ${state.activeMode}（${sessionPermissionMeta(state.activeMode).label}），`
      : ''
    return `${running}新权限将在下一条消息生效（下一轮）`
  }
  return '立即生效'
}

function formatSessionPermissionLines(state, options = {}) {
  const meta = sessionPermissionMeta(state.mode)
  const lines = [
    `当前模式: ${state.mode}（${meta.label}）${options.unset ? '（未显式设置，按默认 ask 处理）' : ''}`,
    `模式说明: ${meta.description}`,
  ]
  if (meta.warning) {
    lines.push('注意: full_access 为高风险模式：所有会话工具将自动执行，不再逐次确认，请谨慎使用。')
  }
  lines.push(
    `activeMode: ${state.activeMode ?? '-'} · appliesToNextTurn: ${String(state.appliesToNextTurn)}`,
  )
  lines.push(`生效: ${sessionPermissionNextTurnNotice(state)}`)
  lines.push(`更新时间: ${state.updatedAt ?? '无'}`)
  return lines
}

async function showDefaultSessionPermission(ctx) {
  const data = await ctx.client.get('/studio/settings/session-permission')
  const defaultSessionPermission = normalizeDefaultSessionPermission(data?.defaultSessionPermission)
  const meta = sessionPermissionMeta(defaultSessionPermission.mode)
  const lines = [
    '全局默认会话权限',
    `当前默认模式: ${defaultSessionPermission.mode}（${meta.label}）`,
    `模式说明: ${meta.description}`,
  ]
  if (meta.warning) {
    lines.push('注意: full_access 为高风险模式：所有会话工具将自动执行，不再逐次确认，请谨慎使用。')
  }
  lines.push(`更新时间: ${defaultSessionPermission.updatedAt ?? '无'}`)
  lines.push('说明: 仅影响新建会话，已有会话保持各自权限。')
  return { data: { defaultSessionPermission }, human: lines.join('\n') }
}

async function setDefaultSessionPermission(ctx) {
  const mode = parseSessionPermissionMode(ctx.flags, { required: true })
  const result = await ctx.client.patch(
    '/studio/settings/session-permission',
    { mode },
    { idempotencyKey: newKey('session-permission-default') },
  )
  const defaultSessionPermission = normalizeDefaultSessionPermission(
    result?.defaultSessionPermission,
  )
  const meta = sessionPermissionMeta(defaultSessionPermission.mode)
  const lines = [
    `已更新全局默认会话权限为 ${defaultSessionPermission.mode}（${meta.label}）`,
    `模式说明: ${meta.description}`,
  ]
  if (meta.warning) {
    lines.push('注意: full_access 为高风险模式：所有会话工具将自动执行，不再逐次确认，请谨慎使用。')
  }
  lines.push(`更新时间: ${defaultSessionPermission.updatedAt ?? '无'}`)
  lines.push('说明: 仅影响新建会话，已有会话保持各自权限。')
  return { data: { defaultSessionPermission }, human: lines.join('\n') }
}

export async function cmdSessionPermission(ctx) {
  const sub = ctx.positionals[0]
  const rest = ctx.positionals.slice(1)
  if (!sub) {
    throw new UsageError(
      '用法: matrix session-permission show|set --conversation <id> | default show|set [--mode <mode>]',
    )
  }
  if (sub === 'show') {
    assertAllowedFlags(ctx.flags, ['--conversation'])
    requireNoExtra(rest, 'session-permission show')
    const conversationId = singleFlag(ctx.flags, '--conversation', { required: true })
    const projection = await ctx.client.get(`/conversations/${enc(conversationId)}`)
    const rawState = projection?.studio?.sessionPermission
    const hasState = Boolean(rawState && typeof rawState === 'object' && !Array.isArray(rawState))
    const sessionPermission = normalizeSessionPermission(rawState)
    const lines = [
      `会话: ${projection?.conversation?.id ?? conversationId}`,
      ...formatSessionPermissionLines(sessionPermission, { unset: !hasState }),
    ]
    return { data: { conversationId, sessionPermission }, human: lines.join('\n') }
  }
  if (sub === 'set') {
    assertAllowedFlags(ctx.flags, ['--conversation', '--mode'])
    requireNoExtra(rest, 'session-permission set')
    const conversationId = singleFlag(ctx.flags, '--conversation', { required: true })
    const mode = parseSessionPermissionMode(ctx.flags, { required: true })
    const result = await ctx.client.patch(
      `/studio/conversations/${enc(conversationId)}/session-permission`,
      { mode },
      { idempotencyKey: newKey('session-permission') },
    )
    const sessionPermission = normalizeSessionPermission(result?.sessionPermission)
    const lines = [
      `已更新会话 ${conversationId} 的权限模式`,
      `会话: ${conversationId}`,
      ...formatSessionPermissionLines(sessionPermission),
    ]
    return { data: { conversationId, sessionPermission }, human: lines.join('\n') }
  }
  if (sub === 'default') {
    const action = rest[0]
    if (action === 'show' || action === 'set') {
      const extra = rest.slice(1)
      if (action === 'show') {
        assertAllowedFlags(ctx.flags, [])
        requireNoExtra(extra, 'session-permission default show')
        return await showDefaultSessionPermission(ctx)
      }
      assertAllowedFlags(ctx.flags, ['--mode'])
      requireNoExtra(extra, 'session-permission default set')
      return await setDefaultSessionPermission(ctx)
    }
    assertAllowedFlags(ctx.flags, ['--mode'])
    requireNoExtra(rest, 'session-permission default')
    if (singleFlag(ctx.flags, '--mode') === undefined) {
      return await showDefaultSessionPermission(ctx)
    }
    return await setDefaultSessionPermission(ctx)
  }
  throw new UsageError(`未知 session-permission 子命令：${sub}（支持 show、set、default）`)
}

export async function cmdToolApprovals(ctx) {
  const sub = ctx.positionals[0]
  const rest = ctx.positionals.slice(1)
  if (!sub) {
    throw new UsageError(
      '用法: matrix tool-approvals list | approve <callId> | deny <callId> [--reason <文本>] [--conversation <id>]',
    )
  }
  if (sub === 'list') {
    assertAllowedFlags(ctx.flags, [])
    requireNoExtra(rest, 'tool-approvals list')
    const result = await ctx.client.get('/studio/tool-approvals')
    const items = Array.isArray(result?.items) ? result.items : []
    const total =
      typeof result?.total === 'number' && Number.isFinite(result.total)
        ? result.total
        : items.length
    const human =
      items.length === 0
        ? '暂无待审批工具调用'
        : formatTable(
            ['CallID', '会话', '工具', '类别/权限', '状态', '摘要', '参数'],
            items.map((item) => {
              const conversation = [item.conversationTitle, item.conversationId]
                .filter(Boolean)
                .join(' / ')
              const toolName = item.tool ?? item.name ?? ''
              const tool = [item.title, toolName && toolName !== item.title ? toolName : '']
                .filter(Boolean)
                .join(' / ')
              const category = [item.category, item.permissionMode].filter(Boolean).join(' / ')
              const argsPreview = redactString(String(item.argsPreview ?? ''), ctx.token)
              return [
                item.callId ?? '',
                truncate(conversation, 36),
                truncate(tool || toolName, 36),
                category || '-',
                item.state ?? '',
                truncate(item.summary ?? '', 60),
                truncate(argsPreview, 80),
              ]
            }),
          )
    return { data: { items, total }, human }
  }
  if (sub === 'approve' || sub === 'deny') {
    assertAllowedFlags(ctx.flags, ['--reason', '--conversation'])
    const callId = requirePositional(rest, 0, '<callId>')
    requireNoExtra(rest.slice(1), `tool-approvals ${sub}`)
    const conversationId = singleFlag(ctx.flags, '--conversation')
    const reasonRaw = singleFlag(ctx.flags, '--reason')
    let reason
    if (reasonRaw !== undefined) {
      reason = reasonRaw.trim()
      if (reason.length > 500) {
        throw new UsageError('--reason 不能超过 500 个字符')
      }
    }
    const decision = sub === 'approve' ? 'approve' : 'deny'
    const body = { decision, ...(reason ? { reason } : {}) }
    const path = conversationId
      ? `/studio/conversations/${enc(conversationId)}/tool-calls/${enc(callId)}/decision`
      : `/studio/tool-approvals/${enc(callId)}/decision`
    const result = await ctx.client.post(path, body, {
      idempotencyKey: newKey('tool-approval'),
    })
    const toolCall = result?.toolCall ?? null
    const state = toolCall?.state ?? 'unknown'
    const human = [
      `已${decision === 'approve' ? '批准' : '拒绝'}工具调用 ${callId}`,
      `状态: ${state}`,
      ...(conversationId ? [`会话: ${conversationId}`] : []),
    ].join('\n')
    return { data: { toolCall }, human }
  }
  throw new UsageError(`未知 tool-approvals 子命令：${sub}（支持 list、approve、deny）`)
}
