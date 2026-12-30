import fs from 'node:fs'
import path from 'node:path'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { RelayDatabase } from '../db.js'
import { ApiError, notFound } from '../errors.js'
import { makeId, nowIso, parseJson } from '../util.js'
import { parseWith } from '../routes/helpers.js'
import type { RelayServices } from '../routes/types.js'
import type { ConversationMember, WorkConversation } from '../types/work-conversation.js'
import {
  mapConversation,
  mapItem,
  mapMember,
  type ConversationRow,
  type ItemRow,
  type MemberRow,
} from '../work-conversation/store.js'
import type { GenerationRow, TurnRow } from './rows.js'
import { withStudioIdempotency } from './http.js'
import { ensureStudioSpaceSchema, type StudioForkWorktree } from './spaces.js'
import { forkCheckouts, linkedCheckout } from './conversation-worktree.js'

/**
 * Conversation branch/fork for ordinary Studio reply conversations.
 *
 * A branch is a brand-new conversation (fresh CNV id) with copied members,
 * optional space binding, reply turns/generations and the requested timeline
 * prefix. The source conversation is only read; no mutable row is shared.
 */

const branchBodySchema = z
  .object({
    itemId: z.string().trim().min(1).max(128).optional(),
    title: z.string().trim().min(1).max(200).optional(),
  })
  .strict()

const STUDIO_ACTIVE_GENERATION_STATES = new Set(['queued', 'streaming', 'stopping'])
const STUDIO_ITEM_SOURCES: Record<string, Set<string>> = {
  message: new Set(['studio_user', 'studio_reply']),
  system: new Set(['member_include', 'space_binding']),
}
const PRIVATE_LOG_TABLES: Array<{ table: string; column: string; label: string }> = [
  { table: 'studio_terminals', column: 'cid', label: '终端会话' },
  { table: 'studio_browsers', column: 'cid', label: '浏览器记录' },
  { table: 'studio_ssh_connections', column: 'cid', label: 'SSH 会话' },
  { table: 'studio_mcp_calls', column: 'cid', label: 'MCP 调用日志' },
  { table: 'studio_project_actions', column: 'cid', label: '项目写入记录' },
  { table: 'studio_tool_excerpts', column: 'cid', label: '工具摘录' },
  { table: 'studio_diff_notes', column: 'conversation_id', label: '评审批注' },
  { table: 'studio_evidence', column: 'cid', label: '执行证据' },
]

interface BranchRequest {
  itemId?: string
  title?: string
  /** Fork API cuts at an explicit timeline sequence instead of an item anchor. */
  throughSeq?: number
}

export interface BranchForkWorktreeInput {
  projectId: string
  memberId: string
  worktreePath: string
  branch: string | null
  baseCommit: string | null
  headCommit: string | null
}

export interface BranchStudioConversationOptions {
  /** Preallocated ID so callers can create worktree branches before DB commit. */
  newConversationId?: string
  throughSeq?: number
  worktrees?: BranchForkWorktreeInput[]
}

interface BranchContext {
  sourceId: string
  newId: string
  itemIdMap: Map<string, string>
  turnIdMap: Map<string, string>
  generationIdMap: Map<string, string>
}

interface BranchSpaceBinding {
  spaceId: string
  spaceVersion: number
  exchangeDir: string
  coordinatorJson: string | null
}

export interface BranchStudioConversationResult {
  conversation: WorkConversation
  members: ConversationMember[]
  parentId: string
  throughSeq: number
  throughItemId: string | null
  receipt: null
  worktrees: StudioForkWorktree[]
  branch: {
    parentId: string
    throughSeq: number
    throughItemId: string | null
    sourceItemId: string | null
  }
}

function tableExists(db: RelayDatabase, table: string): boolean {
  const row = db
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table) as { ok: number } | undefined
  return !!row
}

function hasRow(
  db: RelayDatabase,
  table: string,
  where: string,
  params: Array<string | number | null>,
): boolean {
  if (!tableExists(db, table)) return false
  const row = db.prepare(`SELECT 1 AS ok FROM ${table} WHERE ${where} LIMIT 1`).get(...params) as
    | { ok: number }
    | undefined
  return !!row
}

function unsupported(message: string, messageEn: string, details?: Record<string, unknown>): ApiError {
  return new ApiError(409, 'INVALID_STATE_TRANSITION', message, messageEn, details)
}

function conflict(message: string, messageEn: string, details?: Record<string, unknown>): ApiError {
  return new ApiError(409, 'INVALID_STATE_TRANSITION', message, messageEn, details)
}

function branchTitle(sourceTitle: string, requested?: string): string {
  const explicit = requested?.replace(/\s+/g, ' ').trim()
  if (explicit) return explicit.length <= 200 ? explicit : `${explicit.slice(0, 199)}…`
  const base = sourceTitle.replace(/\s+/g, ' ').trim() || '新会话'
  const suffix = ' · 分支'
  if (base.length + suffix.length <= 200) return `${base}${suffix}`
  return `${base.slice(0, 200 - suffix.length)}${suffix}`
}

function sourceConversationRow(db: RelayDatabase, conversationId: string): ConversationRow {
  const row = db
    .prepare('SELECT * FROM work_conversations WHERE id = ?')
    .get(conversationId) as unknown as ConversationRow | undefined
  if (!row) throw notFound('会话', conversationId)
  const studio = db
    .prepare('SELECT 1 AS ok FROM studio_conversations WHERE cid = ?')
    .get(conversationId) as { ok: number } | undefined
  if (!studio) {
    throw new ApiError(
      409,
      'CONVERSATION_MODE_MISMATCH',
      '该会话是旧版 V5 会话，不能通过 Studio 接口分支。',
      'This is a legacy V5 conversation; Studio endpoints cannot branch it.',
      { conversationId },
    )
  }
  return row
}

function validateWorkflowAndActivityState(db: RelayDatabase, sourceId: string): void {
  const pendingInput = hasRow(
    db,
    'user_input_queue',
    "work_conversation_id = ? AND state IN ('accepted','queued','delivered','unknown')",
    [sourceId],
  )
  if (pendingInput) {
    throw conflict(
      '会话仍有排队或处理中的输入，请等待完成后再分支。',
      'The conversation still has queued or in-flight inputs; wait until they settle before branching.',
      { conversationId: sourceId },
    )
  }
  const activeAttempt = hasRow(
    db,
    'run_attempts',
    "work_conversation_id = ? AND outcome = 'pending'",
    [sourceId],
  )
  const activeRun = hasRow(
    db,
    'runs',
    "work_conversation_id = ? AND state NOT IN ('completed','failed','canceled','stopped','succeeded','accepted')",
    [sourceId],
  )
  const activeCoordinator =
    hasRow(db, 'conversation_coordinator_states', "work_conversation_id = ? AND state IN ('active','waiting')", [
      sourceId,
    ]) ||
    hasRow(db, 'conversation_coordinator_jobs', "work_conversation_id = ? AND state IN ('queued','running')", [
      sourceId,
    ])
  if (activeAttempt || activeRun || activeCoordinator) {
    throw conflict(
      '会话仍有正在执行的工程任务或协调流程，请等待完成后再分支。',
      'The conversation still has active task or coordinator work; wait until it finishes before branching.',
      { conversationId: sourceId },
    )
  }
  if (
    hasRow(
      db,
      'studio_workflow_runs',
      "conversation_id = ? AND state IN ('planning','queued','running','paused','waiting_decision','waiting_reply')",
      [sourceId],
    )
  ) {
    throw conflict(
      '会话仍有正在运行的工作流，请等待完成或停止后再分支。',
      'The conversation still has an active workflow run; wait or stop it before branching.',
      { conversationId: sourceId },
    )
  }
}

function validateCopyableReplyConversation(db: RelayDatabase, sourceId: string, items: ItemRow[]): void {
  const nonReplyTurn = db
    .prepare("SELECT id, route FROM studio_turns WHERE cid = ? AND route <> 'reply' LIMIT 1")
    .get(sourceId) as { id: string; route: string } | undefined
  if (nonReplyTurn) {
    throw unsupported(
      '该会话包含工程任务（task）轮次，仅普通 reply 对话可以分支或派生；任务对话的工程状态暂不支持安全复制。',
      'This conversation contains task-route turns; only ordinary reply conversations can be branched or forked. Task conversation engineering state is not copied safely yet.',
      {
        conversationId: sourceId,
        reason: 'task_conversation_unsupported',
        turnId: nonReplyTurn.id,
        route: nonReplyTurn.route,
      },
    )
  }

  if (hasRow(db, 'user_input_queue', 'work_conversation_id = ?', [sourceId])) {
    throw unsupported(
      '该会话包含任务队列输入记录，仅普通 reply 对话可以分支。',
      'This conversation contains task-queue input records; only ordinary reply conversations can be branched.',
      { conversationId: sourceId },
    )
  }

  const workflowRun = hasRow(db, 'studio_workflow_runs', 'conversation_id = ?', [sourceId])
  const automationRun = hasRow(db, 'studio_automation_runs', 'conversation_id = ?', [sourceId])
  if (workflowRun || automationRun) {
    throw unsupported(
      '该会话包含工作流或自动化运行记录，不能复制为分支。',
      'This conversation contains workflow or automation run records and cannot be branched.',
      { conversationId: sourceId },
    )
  }

  const activity =
    hasRow(db, 'runs', 'work_conversation_id = ?', [sourceId]) ||
    hasRow(db, 'run_attempts', 'work_conversation_id = ?', [sourceId]) ||
    hasRow(db, 'conversation_coordinator_states', 'work_conversation_id = ?', [sourceId]) ||
    hasRow(db, 'conversation_coordinator_jobs', 'work_conversation_id = ?', [sourceId]) ||
    hasRow(db, 'delivery_revisions', 'work_conversation_id = ?', [sourceId]) ||
    hasRow(db, 'conversation_cases', 'work_conversation_id = ?', [sourceId]) ||
    hasRow(db, 'reconciliation_records', 'work_conversation_id = ?', [sourceId]) ||
    hasRow(db, 'studio_step_retries', 'cid = ?', [sourceId]) ||
    hasRow(
      db,
      'mission_plans',
      'id IN (SELECT plan_id FROM studio_plan_scopes WHERE cid = ?)',
      [sourceId],
    ) ||
    hasRow(
      db,
      'mission_plans',
      'mission_id IN (SELECT mission_id FROM mission_links WHERE work_conversation_id = ?)',
      [sourceId],
    )
  if (activity) {
    throw unsupported(
      '该会话包含工程活动、计划或交付等工作流数据，不能复制为普通对话分支。',
      'This conversation contains engineering activity, plans or delivery workflow data and cannot be branched as a reply conversation.',
      { conversationId: sourceId },
    )
  }

  const privateLog = PRIVATE_LOG_TABLES.find((entry) =>
    hasRow(db, entry.table, `${entry.column} = ?`, [sourceId]),
  )
  if (privateLog) {
    throw unsupported(
      `该会话包含${privateLog.label}等不可复制的私有数据，不能分支。`,
      'This conversation contains private terminal/browser/tool/evidence data that cannot be copied into a branch.',
      { conversationId: sourceId, data: privateLog.table },
    )
  }

  if (
    hasRow(
      db,
      'attachments',
      "work_conversation_id = ? AND state <> 'deleted'",
      [sourceId],
    )
  ) {
    throw unsupported(
      '该会话包含附件，附件文件无法安全复制到分支。',
      'This conversation contains attachments; attachment files cannot be safely copied into a branch.',
      { conversationId: sourceId },
    )
  }

  for (const item of items) {
    const allowedSources = STUDIO_ITEM_SOURCES[item.kind]
    if (!allowedSources || !allowedSources.has(item.source_type)) {
      throw unsupported(
        '该会话包含活动记录、工具日志或其他非普通对话内容，不能复制为分支。',
        'This conversation contains activity/log or other non-reply content that cannot be copied into a branch.',
        { conversationId: sourceId, itemId: item.id, kind: item.kind, sourceType: item.source_type },
      )
    }
    const payload = parseJson<Record<string, unknown>>(item.payload_json, {})
    if (payload.private === true || payload.hidden === true || payload.visibility === 'private') {
      throw unsupported(
        '该会话包含私有或隐藏记录，不能复制到分支。',
        'This conversation contains private or hidden records that cannot be copied into a branch.',
        { conversationId: sourceId, itemId: item.id },
      )
    }
    if (Array.isArray(payload.attachmentIds) && payload.attachmentIds.length > 0) {
      throw unsupported(
        '该会话消息引用了附件，附件无法安全复制到分支。',
        'This conversation references attachments; attachment files cannot be safely copied into a branch.',
        { conversationId: sourceId, itemId: item.id },
      )
    }
  }

  const turns = db
    .prepare('SELECT * FROM studio_turns WHERE cid = ? ORDER BY rowid ASC')
    .all(sourceId) as unknown as TurnRow[]
  const itemIds = new Set(items.map((item) => item.id))
  for (const turn of turns) {
    if (!itemIds.has(turn.user_item_id)) {
      throw unsupported(
        '该会话的轮次引用了缺失的时间线条目，无法完整复制。',
        'A turn references a missing timeline item and cannot be copied safely.',
        { conversationId: sourceId, turnId: turn.id },
      )
    }
    const snapshot = parseJson<Record<string, unknown>>(turn.target_snapshot_json, {})
    if (Array.isArray(snapshot.attachmentIds) && snapshot.attachmentIds.length > 0) {
      throw unsupported(
        '该会话的轮次快照包含附件，附件无法安全复制到分支。',
        'A turn snapshot contains attachments that cannot be safely copied into a branch.',
        { conversationId: sourceId, turnId: turn.id },
      )
    }
  }

  const generations = db
    .prepare('SELECT * FROM studio_generations WHERE cid = ? ORDER BY rowid ASC')
    .all(sourceId) as unknown as GenerationRow[]
  const generationById = new Map(generations.map((generation) => [generation.id, generation]))
  const turnById = new Map(turns.map((turn) => [turn.id, turn]))
  for (const generation of generations) {
    if (STUDIO_ACTIVE_GENERATION_STATES.has(generation.state)) {
      throw new ApiError(
        409,
        'GENERATION_BUSY',
        '该会话有正在进行的普通生成，请等待完成或停止后再分支。',
        'This conversation has an active reply generation; wait or stop it before branching.',
        { conversationId: sourceId, activeGenerationId: generation.id },
      )
    }
  }
  for (const item of items) {
    if (item.source_type === 'studio_user') {
      const payload = parseJson<Record<string, unknown>>(item.payload_json, {})
      const turnId = item.source_id || (typeof payload.turnId === 'string' ? payload.turnId : '')
      if (!turnId || !turnById.has(turnId)) {
        throw unsupported(
          '用户消息缺少可复制的轮次记录，无法完整复制。',
          'A user message is missing its turn record and cannot be copied safely.',
          { conversationId: sourceId, itemId: item.id },
        )
      }
    }
    if (item.source_type === 'studio_reply') {
      const payload = parseJson<Record<string, unknown>>(item.payload_json, {})
      const generationId =
        item.source_id || (typeof payload.generationId === 'string' ? payload.generationId : '')
      if (!generationId || !generationById.has(generationId)) {
        throw unsupported(
          '回复缺少可复制的生成记录，无法完整复制。',
          'A reply is missing its generation record and cannot be copied safely.',
          { conversationId: sourceId, itemId: item.id },
        )
      }
    }
  }
}

function validateSpaceMembersForBranch(
  db: RelayDatabase,
  spaceId: string,
  memberProjectIds: Set<string>,
): void {
  const space = db.prepare('SELECT * FROM studio_spaces WHERE id = ?').get(spaceId) as
    | {
        id: string
        archived_at: string | null
        exchange_dir: string
        version: number
      }
    | undefined
  if (!space) {
    throw unsupported(
      '会话绑定的空间不存在，不能复制空间绑定。',
      'The space bound to this conversation no longer exists; the binding cannot be copied.',
      { spaceId },
    )
  }
  if (space.archived_at) {
    throw unsupported(
      '会话绑定的空间已归档，不能复制空间绑定。',
      'The space bound to this conversation is archived; the binding cannot be copied.',
      { spaceId },
    )
  }
  const rows = db
    .prepare('SELECT * FROM studio_space_members WHERE space_id = ? ORDER BY rowid ASC')
    .all(spaceId) as Array<{
    project_id: string
    target_json: string
    tree_mode: string
  }>
  if (!rows.length) {
    throw unsupported(
      '空间没有可校验的成员项目，不能复制空间绑定。',
      'The space has no member projects to validate; the binding cannot be copied.',
      { spaceId },
    )
  }
  const projectQuery = db.prepare(
    'SELECT id, code, allowed_harnesses_json, default_agent_id FROM projects WHERE id = ?',
  )
  const targetQuery = db.prepare(
    'SELECT kind, id, version, enabled, config_json FROM studio_targets WHERE kind = ? AND id = ? AND version = ?',
  )
  const customAgentQuery = db.prepare('SELECT enabled FROM custom_agents WHERE id = ?')
  const spaceWorktreeQuery = db.prepare(
    'SELECT worktree_path, branch FROM studio_space_worktrees WHERE space_id = ? AND project_id = ?',
  )
  for (const row of rows) {
    if (row.tree_mode !== 'base' && row.tree_mode !== 'space') {
      throw unsupported(
        `空间成员 ${row.project_id} 使用了未知的 treeMode=${row.tree_mode}，不能安全复制空间绑定。`,
        `Space member ${row.project_id} uses unknown treeMode=${row.tree_mode} and cannot be copied safely.`,
        { spaceId, projectId: row.project_id },
      )
    }
    if (row.tree_mode === 'space') {
      const worktree = spaceWorktreeQuery.get(spaceId, row.project_id) as
        | { worktree_path: string; branch: string }
        | undefined
      if (!worktree || !fs.existsSync(path.join(worktree.worktree_path, '.git'))) {
        throw unsupported(
          `空间成员 ${row.project_id} 的独立工作树缺失，不能安全复制空间绑定。`,
          `Space member ${row.project_id} is missing its independent worktree; the space binding cannot be copied safely.`,
          { spaceId, projectId: row.project_id },
        )
      }
    }
    if (!memberProjectIds.has(row.project_id)) {
      throw unsupported(
        `空间成员项目 ${row.project_id} 不在会话成员范围内，不能安全复制空间绑定。`,
        `Space member project ${row.project_id} is outside the conversation members and cannot be copied safely.`,
        { spaceId, projectId: row.project_id },
      )
    }
    const project = projectQuery.get(row.project_id) as
      | {
          id: string
          code: string
          allowed_harnesses_json: string
          default_agent_id: string | null
        }
      | undefined
    if (!project) {
      throw unsupported(
        `空间成员项目 ${row.project_id} 不存在，不能安全复制空间绑定。`,
        `Space member project ${row.project_id} was not found; the binding cannot be copied.`,
        { spaceId, projectId: row.project_id },
      )
    }
    const target = parseJson<Partial<{ kind: string; id: string; version: number }>>(row.target_json, {})
    const kind = typeof target.kind === 'string' ? target.kind : ''
    const id = typeof target.id === 'string' ? target.id : ''
    const version = Number(target.version)
    if (
      (kind !== 'agent' && kind !== 'engine' && kind !== 'bot') ||
      !id ||
      !Number.isInteger(version) ||
      version <= 0
    ) {
      throw unsupported(
        `空间成员项目 ${row.project_id} 的目标配置无效，不能安全复制空间绑定。`,
        `Space member project ${row.project_id} has an invalid target and cannot be copied safely.`,
        { spaceId, projectId: row.project_id },
      )
    }
    const targetRow = targetQuery.get(kind, id, version) as
      | {
          kind: string
          id: string
          version: number
          enabled: number | bigint
          config_json: string
        }
      | undefined
    if (!targetRow || Number(targetRow.enabled) !== 1) {
      throw unsupported(
        `空间成员目标 ${kind}:${id}@${version} 不存在或已停用，不能安全复制空间绑定。`,
        `Space member target ${kind}:${id}@${version} is missing or disabled; the binding cannot be copied.`,
        { spaceId, projectId: row.project_id, target: { kind, id, version } },
      )
    }
    const config = parseJson<{ routes?: unknown; harness?: unknown }>(targetRow.config_json, {})
    const routes = Array.isArray(config.routes)
      ? config.routes.filter((route): route is string => typeof route === 'string')
      : []
    const requiredRoute = kind === 'bot' ? 'reply' : 'task'
    if (routes.length > 0 && !routes.includes(requiredRoute)) {
      throw unsupported(
        kind === 'bot'
          ? `空间成员 Bot ${id} 未开放普通回复路线，不能安全复制空间绑定。`
          : `空间成员目标 ${kind}:${id}@${version} 未开放任务路线，不能安全复制空间绑定。`,
        kind === 'bot'
          ? `Space member bot ${id} does not allow the reply route; the binding cannot be copied.`
          : `Space member target ${kind}:${id}@${version} does not allow the task route; the binding cannot be copied.`,
        { spaceId, projectId: row.project_id, target: { kind, id, version } },
      )
    }
    if (kind === 'engine') {
      const harness = typeof config.harness === 'string' ? config.harness.trim() : ''
      const allowedHarnesses = parseJson<unknown[]>(project.allowed_harnesses_json, []).filter(
        (entry): entry is string => typeof entry === 'string',
      )
      if (!harness || (allowedHarnesses.length > 0 && !allowedHarnesses.includes(harness))) {
        throw unsupported(
          `空间成员引擎 ${id} 与项目 ${project.code} 的 harness 配置不匹配，不能安全复制空间绑定。`,
          `Space member engine ${id} does not match project ${project.code} harness permissions.`,
          { spaceId, projectId: row.project_id, target: { kind, id, version } },
        )
      }
    } else if (kind === 'agent') {
      if (project.default_agent_id && project.default_agent_id !== id) {
        throw unsupported(
          `项目 ${project.code} 已绑定其他默认智能体，不能安全复制空间成员 ${id}。`,
          `Project ${project.code} is bound to another default agent; space member ${id} cannot be copied safely.`,
          { spaceId, projectId: row.project_id, target: { kind, id, version } },
        )
      }
      const customAgent = customAgentQuery.get(id) as { enabled: number | bigint } | undefined
      if (customAgent && Number(customAgent.enabled) !== 1) {
        throw unsupported(
          `空间成员智能体 ${id} 已停用，不能安全复制空间绑定。`,
          `Space member agent ${id} is disabled; the binding cannot be copied safely.`,
          { spaceId, projectId: row.project_id, target: { kind, id, version } },
        )
      }
    }
  }
}

function resolveSpaceBindingForBranch(
  db: RelayDatabase,
  source: ConversationRow,
  memberProjectIds: Set<string>,
): BranchSpaceBinding | null {
  ensureStudioSpaceSchema(db)
  const binding = db
    .prepare('SELECT * FROM studio_conversation_spaces WHERE conversation_id = ?')
    .get(source.id) as
    | {
        conversation_id: string
        space_id: string
        space_version: number
        exchange_dir: string
        coordinator_json?: string | null
      }
    | undefined
  if (!source.space_id && !binding) return null
  if (!source.space_id || !binding || binding.space_id !== source.space_id) {
    throw unsupported(
      '会话的空间绑定数据不完整或不一致，不能安全复制。',
      'The conversation space binding is incomplete or inconsistent and cannot be copied safely.',
      { conversationId: source.id, spaceId: source.space_id, bindingSpaceId: binding?.space_id ?? null },
    )
  }
  validateSpaceMembersForBranch(db, source.space_id, memberProjectIds)
  const space = db
    .prepare('SELECT exchange_dir FROM studio_spaces WHERE id = ?')
    .get(source.space_id) as { exchange_dir: string } | undefined
  if (!space) {
    throw unsupported(
      '会话绑定的空间不存在，不能复制空间绑定。',
      'The space bound to this conversation no longer exists; the binding cannot be copied.',
      { conversationId: source.id, spaceId: source.space_id },
    )
  }
  return {
    spaceId: source.space_id,
    spaceVersion: Number(binding.space_version),
    exchangeDir: space.exchange_dir || binding.exchange_dir,
    coordinatorJson: binding.coordinator_json ?? null,
  }
}

function remapAnchorContext(
  value: unknown,
  ctx: BranchContext,
): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const context = { ...(value as Record<string, unknown>) }
  if (context.mode === 'anchor') {
    if (typeof context.itemId === 'string' && ctx.itemIdMap.has(context.itemId)) {
      context.itemId = ctx.itemIdMap.get(context.itemId)
    } else {
      return { mode: 'thread' }
    }
  }
  return context
}

function remapRefs(value: unknown, ctx: BranchContext): unknown {
  if (!Array.isArray(value)) return value
  return value.map((raw) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw
    const ref = { ...(raw as Record<string, unknown>) }
    if (typeof ref.itemId === 'string' && ctx.itemIdMap.has(ref.itemId)) {
      ref.itemId = ctx.itemIdMap.get(ref.itemId)
    }
    if (typeof ref.conversationId === 'string' && ref.conversationId === ctx.sourceId) {
      ref.conversationId = ctx.newId
    }
    return ref
  })
}

function remapItemPayload(payload: Record<string, unknown>, ctx: BranchContext): Record<string, unknown> {
  const next = { ...payload }
  if (typeof next.turnId === 'string' && ctx.turnIdMap.has(next.turnId)) {
    next.turnId = ctx.turnIdMap.get(next.turnId)
  }
  if (typeof next.generationId === 'string' && ctx.generationIdMap.has(next.generationId)) {
    next.generationId = ctx.generationIdMap.get(next.generationId)
  }
  if (typeof next.retryOf === 'string') {
    next.retryOf = ctx.generationIdMap.get(next.retryOf) ?? null
  }
  if (next.context !== undefined) {
    const remapped = remapAnchorContext(next.context, ctx)
    if (remapped) next.context = remapped
  }
  if (Array.isArray(next.refs)) {
    next.refs = remapRefs(next.refs, ctx)
  }
  if (Array.isArray(next.contextRefs)) {
    next.contextRefs = remapRefs(next.contextRefs, ctx)
  }
  return next
}

function remapJsonValue<T>(raw: string, fallback: T, remap: (value: T) => unknown): string {
  const parsed = parseJson<T>(raw, fallback)
  return JSON.stringify(remap(parsed) ?? parsed)
}

function cloneMission(
  db: RelayDatabase,
  sourceMission: Record<string, unknown> | undefined,
  overrides: {
    id: string
    title: string
    projectIds: string[]
    spaceId: string | null
    now: string
  },
): void {
  if (sourceMission) {
    const columns = (
      db.prepare('PRAGMA table_info(missions)').all() as Array<{ name: string }>
    ).map((column) => column.name)
    const values: Record<string, unknown> = {
      ...sourceMission,
      id: overrides.id,
      code: overrides.id,
      name: overrides.title,
      name_en: overrides.title,
      summary: `${overrides.title}（分支）`,
      summary_en: `${overrides.title} (branch)`,
      brief: overrides.title,
      brief_en: overrides.title,
      updated_at: overrides.now,
      space_id: overrides.spaceId,
      project_ids_json: JSON.stringify(overrides.projectIds),
      dependencies_json: '[]',
      gates_json: '[]',
      coordinator_json: '',
      created_at: overrides.now,
    }
    const placeholders = columns.map(() => '?').join(', ')
    db.prepare(`INSERT INTO missions(${columns.join(', ')}) VALUES (${placeholders})`).run(
      ...columns.map((column) => (values[column] ?? null) as string | number | null),
    )
    return
  }
  const firstCode =
    (
      db
        .prepare('SELECT code FROM projects WHERE id = ?')
        .get(overrides.projectIds[0] ?? '') as { code: string } | undefined
    )?.code ?? 'BRANCH'
  db.prepare(
    `INSERT INTO missions(
      id, code, name, name_en, status, intent, phase, summary, summary_en, brief, brief_en,
      owner, owner_en, updated_at, space_id, project_ids_json, dependencies_json, gates_json,
      coordinator_json, created_at
    ) VALUES (?, ?, ?, ?, 'watching', 'research', 'analyzing', ?, ?, ?, ?, 'Matrix Agent', 'Matrix Agent',
      ?, ?, ?, '[]', '[]', '', ?)`,
  ).run(
    overrides.id,
    overrides.id,
    overrides.title,
    overrides.title,
    `${firstCode} 会话工作回合`,
    `${firstCode} conversation episode`,
    overrides.title,
    overrides.title,
    overrides.now,
    overrides.spaceId,
    JSON.stringify(overrides.projectIds),
    overrides.now,
  )
}

interface PreparedBranchSource {
  source: ConversationRow
  items: ItemRow[]
  members: MemberRow[]
  spaceBinding: BranchSpaceBinding | null
  turns: TurnRow[]
  generations: GenerationRow[]
}

function prepareBranchSource(db: RelayDatabase, conversationId: string): PreparedBranchSource {
  const source = sourceConversationRow(db, conversationId)
  if (source.state !== 'active' && source.state !== 'paused') {
    throw new ApiError(
      409,
      'CONVERSATION_READ_ONLY',
      '会话已取消或归档，不能作为分支源。',
      'A canceled or archived conversation cannot be used as a branch source.',
      { conversationId, state: source.state },
    )
  }

  const activeGeneration = db
    .prepare(
      `SELECT * FROM studio_generations WHERE cid = ? AND state IN ('queued','streaming','stopping')
       ORDER BY created_at ASC, rowid ASC LIMIT 1`,
    )
    .get(conversationId) as unknown as GenerationRow | undefined
  if (activeGeneration) {
    throw new ApiError(
      409,
      'GENERATION_BUSY',
      '该会话有正在进行的普通生成，请等待完成或停止后再分支。',
      'This conversation has an active reply generation; wait or stop it before branching.',
      { conversationId, activeGenerationId: activeGeneration.id },
    )
  }
  validateWorkflowAndActivityState(db, conversationId)

  const items = db
    .prepare('SELECT * FROM work_conversation_items WHERE work_conversation_id = ? ORDER BY seq ASC, rowid ASC')
    .all(conversationId) as unknown as ItemRow[]
  validateCopyableReplyConversation(db, conversationId, items)

  const members = db
    .prepare(
      `SELECT member.*, project.code AS project_code, project.name AS project_name
       FROM work_conversation_members member
       JOIN projects project ON project.id = member.project_id
       WHERE member.work_conversation_id = ?
       ORDER BY member.created_at ASC, member.rowid ASC`,
    )
    .all(conversationId) as unknown as MemberRow[]
  if (members.length > 20) {
    throw unsupported('会话成员项目超过 20 个，不能复制。', 'The conversation has more than 20 member projects.', {
      conversationId,
    })
  }
  const memberProjectIds = new Set(members.map((member) => member.project_id))
  const spaceBinding = resolveSpaceBindingForBranch(db, source, memberProjectIds)

  const turns = db
    .prepare('SELECT * FROM studio_turns WHERE cid = ? ORDER BY rowid ASC')
    .all(conversationId) as unknown as TurnRow[]
  const generations = db
    .prepare('SELECT * FROM studio_generations WHERE cid = ? ORDER BY rowid ASC')
    .all(conversationId) as unknown as GenerationRow[]
  return { source, items, members, spaceBinding, turns, generations }
}

function assertForkThroughSeq(
  conversationId: string,
  items: ItemRow[],
  throughSeq: number,
): number {
  const maxSeq = items.reduce((max, item) => Math.max(max, Number(item.seq)), 0)
  if (!Number.isInteger(throughSeq) || throughSeq <= 0 || throughSeq > maxSeq) {
    throw new ApiError(
      400,
      'VALIDATION_ERROR',
      maxSeq > 0
        ? `throughSeq 必须在 1–${maxSeq} 之间。`
        : '该会话没有可派生的时间线条目。',
      maxSeq > 0
        ? `throughSeq must be between 1 and ${maxSeq}.`
        : 'The conversation has no timeline items to fork.',
      { conversationId, throughSeq, maxSeq },
    )
  }
  return throughSeq
}

/**
 * Validate that a Studio conversation is safe to fork (reply-only, no active
 * work, no private logs/attachments, valid space binding) without mutating any
 * row or creating any worktree. Callers create the independent worktrees after
 * this succeeds and before committing the forked conversation.
 */
export function preflightStudioFork(
  db: RelayDatabase,
  conversationId: string,
  throughSeq: number,
): { items: ItemRow[]; members: MemberRow[]; spaceBinding: BranchSpaceBinding | null } {
  const prepared = prepareBranchSource(db, conversationId)
  assertForkThroughSeq(conversationId, prepared.items, throughSeq)
  return {
    items: prepared.items,
    members: prepared.members,
    spaceBinding: prepared.spaceBinding,
  }
}

export function branchStudioConversation(
  services: Pick<RelayServices, 'db' | 'events'>,
  conversationId: string,
  body: BranchRequest,
  options: BranchStudioConversationOptions = {},
): BranchStudioConversationResult {
  const db = services.db
  const { source, items, members, spaceBinding, turns, generations } = prepareBranchSource(db, conversationId)
  const memberProjectIds = new Set(members.map((member) => member.project_id))

  let anchorItem: ItemRow | undefined
  if (body.itemId && options.throughSeq === undefined && body.throughSeq === undefined) {
    anchorItem = items.find((item) => item.id === body.itemId)
    if (!anchorItem) throw notFound('时间线条目', body.itemId)
    if (
      anchorItem.kind !== 'message' ||
      (anchorItem.source_type !== 'studio_user' && anchorItem.source_type !== 'studio_reply')
    ) {
      throw new ApiError(
        422,
        'VALIDATION_ERROR',
        '只能从用户消息或助手回复处分支。',
        'A branch can only be cut at a user message or an assistant reply.',
        { conversationId, itemId: anchorItem.id, kind: anchorItem.kind, sourceType: anchorItem.source_type },
      )
    }
  }
  const requestedThroughSeq = options.throughSeq ?? body.throughSeq
  const throughSeq =
    requestedThroughSeq !== undefined
      ? assertForkThroughSeq(conversationId, items, requestedThroughSeq)
      : anchorItem
        ? Number(anchorItem.seq)
        : items.reduce((max, item) => Math.max(max, Number(item.seq)), 0)
  const throughItemId =
    requestedThroughSeq !== undefined
      ? items.find((item) => Number(item.seq) === throughSeq)?.id ?? null
      : anchorItem?.id ?? null
  const copiedItems = items.filter((item) => Number(item.seq) <= throughSeq)
  const copiedItemIds = new Set(copiedItems.map((item) => item.id))

  const itemSeqById = new Map(items.map((item) => [item.id, Number(item.seq)]))
  const copiedTurns = turns.filter((turn) => {
    const seq = itemSeqById.get(turn.user_item_id)
    return seq !== undefined && seq <= throughSeq && copiedItemIds.has(turn.user_item_id)
  })
  const turnIds = new Set(copiedTurns.map((turn) => turn.id))
  const copiedGenerations = generations.filter(
    (generation) =>
      turnIds.has(generation.turn_id) &&
      copiedItemIds.has(generation.item_id) &&
      !STUDIO_ACTIVE_GENERATION_STATES.has(generation.state),
  )

  const now = nowIso()
  const newId = options.newConversationId ?? makeId('CNV')
  const title = branchTitle(source.title, body.title)
  const itemIdMap = new Map<string, string>()
  const turnIdMap = new Map<string, string>()
  const generationIdMap = new Map<string, string>()
  const memberIdMap = new Map<string, string>()
  for (const item of copiedItems) itemIdMap.set(item.id, makeId('ITM'))
  for (const turn of copiedTurns) turnIdMap.set(turn.id, makeId('TURN'))
  for (const generation of copiedGenerations) generationIdMap.set(generation.id, makeId('GEN'))
  for (const member of members) memberIdMap.set(member.id, makeId('MEM'))
  const checkouts = options.worktrees ?? forkCheckouts(db, conversationId)
  const linked = options.worktrees ? undefined : linkedCheckout(db, conversationId)
  const mappedWorktrees: StudioForkWorktree[] = checkouts.map((entry) => ({
    projectId: entry.projectId,
    memberId: memberIdMap.get(entry.memberId) ?? entry.memberId,
    worktreePath: entry.worktreePath,
    branch: entry.branch,
    baseCommit: entry.baseCommit,
    headCommit: entry.headCommit,
  }))
  const ctx: BranchContext = {
    sourceId: conversationId,
    newId,
    itemIdMap,
    turnIdMap,
    generationIdMap,
  }

  const primaryProjectId =
    source.primary_project_id && memberProjectIds.has(source.primary_project_id)
      ? source.primary_project_id
      : members[0]?.project_id ?? null
  const kind = members.length > 1 ? 'team' : 'solo'
  const newMissionId = members.length > 0 ? makeId('MSN') : null

  const result = db.transaction(() => {
    db.prepare(
      `INSERT INTO work_conversations(
        id, code, title, title_en, space_id, primary_project_id, kind, state, revision,
        active_mission_id, created_at, updated_at, archived_at, canceled_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', 1, ?, ?, ?, NULL, NULL)`,
    ).run(
      newId,
      newId,
      title,
      title,
      spaceBinding?.spaceId ?? null,
      primaryProjectId,
      kind,
      newMissionId,
      now,
      now,
    )
    db.prepare(
      'INSERT INTO studio_conversations(cid, protocol, created_at, upgraded_at) VALUES (?, 1, ?, NULL)',
    ).run(newId, now)

    const insertMember = db.prepare(
      `INSERT INTO work_conversation_members(
        id, work_conversation_id, project_id, custom_agent_id, display_name, role_label, state,
        target_kind, target_id, target_version, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    for (const member of members) {
      insertMember.run(
        memberIdMap.get(member.id)!,
        newId,
        member.project_id,
        member.custom_agent_id,
        member.display_name,
        member.role_label,
        member.state,
        member.target_kind ?? null,
        member.target_id ?? null,
        member.target_version ?? null,
        member.created_at,
        member.updated_at,
      )
    }

    if (newMissionId) {
      const sourceMission = source.active_mission_id
        ? (db.prepare('SELECT * FROM missions WHERE id = ?').get(source.active_mission_id) as
            | Record<string, unknown>
            | undefined)
        : undefined
      cloneMission(db, sourceMission, {
        id: newMissionId,
        title,
        projectIds: members.map((member) => member.project_id),
        spaceId: spaceBinding?.spaceId ?? null,
        now,
      })
      db.prepare(
        `INSERT INTO mission_links(work_conversation_id, mission_id, episode, role, owner, created_at, updated_at)
         VALUES (?, ?, 1, 'primary', 'v5', ?, ?)`,
      ).run(newId, newMissionId, now, now)
    }

    if (spaceBinding) {
      db.prepare(
        `INSERT INTO studio_conversation_spaces(
           conversation_id, space_id, space_version, exchange_dir, coordinator_json, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        newId,
        spaceBinding.spaceId,
        spaceBinding.spaceVersion,
        spaceBinding.exchangeDir,
        spaceBinding.coordinatorJson,
        now,
        now,
      )
    }

    const insertItem = db.prepare(
      `INSERT INTO work_conversation_items(
        id, work_conversation_id, seq, kind, source_type, source_id, source_key, author_ref, body,
        payload_json, item_revision, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    for (const item of copiedItems) {
      const newItemId = itemIdMap.get(item.id)!
      const payload = parseJson<Record<string, unknown>>(item.payload_json, {})
      const nextPayload = remapItemPayload(payload, ctx)
      let sourceId = item.source_id
      let sourceKey = item.source_key
      if (item.source_type === 'studio_user') {
        const oldTurnId =
          item.source_id || (typeof payload.turnId === 'string' ? payload.turnId : '')
        sourceId = turnIdMap.get(oldTurnId) ?? null
        sourceKey = sourceId ? `studio:turn:${sourceId}` : sourceKey
      } else if (item.source_type === 'studio_reply') {
        const oldGenerationId =
          item.source_id || (typeof payload.generationId === 'string' ? payload.generationId : '')
        sourceId = generationIdMap.get(oldGenerationId) ?? null
        sourceKey = sourceId ? `studio:generation:${sourceId}` : sourceKey
      } else if (item.source_type === 'space_binding') {
        sourceKey = `studio:space_binding:${sourceId ?? nextPayload.spaceId ?? 'space'}:${newItemId}`
      }
      insertItem.run(
        newItemId,
        newId,
        Number(item.seq),
        item.kind,
        item.source_type,
        sourceId,
        sourceKey,
        item.author_ref,
        item.body,
        JSON.stringify(nextPayload),
        Number(item.item_revision),
        item.created_at,
        item.updated_at,
      )
    }

    const insertTurn = db.prepare(
      `INSERT INTO studio_turns(
        id, cid, client_id, request_digest, route, intent, user_item_id, input_id,
        target_kind, target_id, target_version, target_snapshot_json, context_json,
        refs_json, receipt_json, created_at
      ) VALUES (?, ?, ?, ?, 'reply', ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    const insertTurnProject = db.prepare(
      'INSERT INTO studio_turn_projects(turn_id, project_id, position, member_id) VALUES (?, ?, ?, ?)',
    )
    for (const turn of copiedTurns) {
      const newTurnId = turnIdMap.get(turn.id)!
      const newUserItemId = itemIdMap.get(turn.user_item_id)!
      const userItem = copiedItems.find((item) => item.id === turn.user_item_id)
      const oldReceipt = parseJson<Record<string, unknown>>(turn.receipt_json, {})
      const oldGenerationId =
        typeof oldReceipt.generationId === 'string' ? oldReceipt.generationId : ''
      const mappedGenerationId = oldGenerationId ? generationIdMap.get(oldGenerationId) ?? null : null
      const receipt = {
        ...oldReceipt,
        conversationId: newId,
        conversationRevision: 1,
        turnId: newTurnId,
        userItemId: newUserItemId,
        userSeq: Number(userItem?.seq ?? 0),
        ...(Object.prototype.hasOwnProperty.call(oldReceipt, 'generationId')
          ? { generationId: mappedGenerationId }
          : {}),
      }
      insertTurn.run(
        newTurnId,
        newId,
        turn.client_id,
        turn.request_digest,
        turn.intent,
        newUserItemId,
        turn.target_kind,
        turn.target_id,
        Number(turn.target_version),
        turn.target_snapshot_json,
        remapJsonValue(turn.context_json, {} as Record<string, unknown>, (value) =>
          remapAnchorContext(value, ctx) ?? {},
        ),
        remapJsonValue(turn.refs_json, [] as unknown[], (value) => remapRefs(value, ctx)),
        JSON.stringify(receipt),
        turn.created_at,
      )
      const turnProjects = db
        .prepare(
          'SELECT project_id, position, member_id FROM studio_turn_projects WHERE turn_id = ? ORDER BY position ASC',
        )
        .all(turn.id) as Array<{ project_id: string; position: number; member_id: string | null }>
      for (const entry of turnProjects) {
        insertTurnProject.run(
          newTurnId,
          entry.project_id,
          Number(entry.position),
          entry.member_id ? memberIdMap.get(entry.member_id) ?? null : null,
        )
      }
    }

    const insertGeneration = db.prepare(
      `INSERT INTO studio_generations(
        id, cid, turn_id, item_id, retry_of, state, revision, lease_owner, lease_until,
        lease_epoch, provider_request_id, usage_json, error_json, created_at, started_at, ended_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, NULL, ?, ?, ?, ?, ?)`,
    )
    for (const generation of copiedGenerations) {
      insertGeneration.run(
        generationIdMap.get(generation.id)!,
        newId,
        turnIdMap.get(generation.turn_id)!,
        itemIdMap.get(generation.item_id)!,
        generation.retry_of ? generationIdMap.get(generation.retry_of) ?? null : null,
        generation.state,
        Number(generation.revision),
        generation.usage_json,
        generation.error_json,
        generation.created_at,
        generation.started_at,
        generation.ended_at,
      )
    }

    if (linked) {
      db.prepare(
        `INSERT INTO studio_conversation_worktrees(conversation_id, project_id, worktree_path, branch, base_commit)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(newId, linked.projectId, linked.path, linked.branch, linked.head)
    }
    if (tableExists(db, 'studio_forks')) {
      db.prepare(
        `INSERT INTO studio_forks(conversation_id, parent_id, through_seq, worktrees_json, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(newId, conversationId, throughSeq, JSON.stringify(mappedWorktrees), now)
    }

    return {
      newItems: copiedItems.map((item) => ({
        oldId: item.id,
        newId: itemIdMap.get(item.id)!,
      })),
    }
  })

  const conversationRow = db
    .prepare('SELECT * FROM work_conversations WHERE id = ?')
    .get(newId) as unknown as ConversationRow
  const conversation = mapConversation(conversationRow)
  services.events.emit('conversation.updated', { conversation }, { conversationId: newId })
  for (const entry of result.newItems) {
    const row = db
      .prepare('SELECT * FROM work_conversation_items WHERE id = ?')
      .get(entry.newId) as unknown as ItemRow | undefined
    if (!row) continue
    services.events.emit(
      'item.updated',
      { conversationId: newId, item: mapItem(row) },
      { conversationId: newId },
    )
  }
  const newMembers = (
    db
      .prepare(
        `SELECT member.*, project.code AS project_code, project.name AS project_name
         FROM work_conversation_members member
         JOIN projects project ON project.id = member.project_id
         WHERE member.work_conversation_id = ?
         ORDER BY member.created_at ASC, member.rowid ASC`,
      )
      .all(newId) as unknown as MemberRow[]
  ).map(mapMember)

  return {
    conversation,
    members: newMembers,
    parentId: conversationId,
    throughSeq,
    throughItemId,
    receipt: null,
    worktrees: mappedWorktrees,
    branch: {
      parentId: conversationId,
      throughSeq,
      throughItemId,
      sourceItemId: throughItemId,
    },
  }
}

export function registerStudioConversationBranchRoutes(
  app: FastifyInstance,
  services: RelayServices,
  prefix: string,
): void {
  const handler = async (request: FastifyRequest, reply: FastifyReply) => {
    const { id } = request.params as { id: string }
    return withStudioIdempotency(request, reply, services.db, 201, () => {
      const body = parseWith(branchBodySchema, request.body ?? {})
      return branchStudioConversation(services, id, body)
    })
  }
  app.post(`${prefix}/studio/conversations/:id/branch`, handler)
  app.post(`${prefix}/studio/conversations/:id/fork`, handler)
}
