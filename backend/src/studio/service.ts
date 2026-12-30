import type { RelayDatabase } from '../db.js'
import type { EventBus } from '../events.js'
import { ApiError, notFound } from '../errors.js'
import { makeId, nowIso, parseJson, sha256 } from '../util.js'
import { mapItem, type ItemRow } from '../work-conversation/store.js'
import {
  ConversationJournal,
  mapConversation,
  mapMember,
  type ConversationRow,
  type MemberRow,
} from '../work-conversation/store.js'
import type { WorkConversationService } from '../work-conversation/service.js'
import type {
  ContextRef,
  ConversationMember,
  ConversationProjection,
  ConversationRecipient,
  RequestedAction,
  RequestedTiming,
  WorkConversation,
  WorkConversationItem,
  WorkConversationListItem,
} from '../types/work-conversation.js'
import type {
  StudioCapabilities,
  StudioConversationSummary,
  StudioDefaultSessionPermissionState,
  StudioGeneration,
  StudioGroupMemberView,
  StudioInput,
  StudioReceipt,
  StudioRef,
  StudioReplyReceipt,
  StudioSelectedTarget,
  StudioSessionPermissionMode,
  StudioSessionPermissionState,
  StudioTarget,
  StudioTargetKey,
  StudioTargetKind,
  StudioTaskReceipt,
  StudioView,
} from '../types/studio.js'
import {
  capabilities as readCapabilities,
  listStudioTargets,
  requireTarget,
  seedStudioCatalog,
  targetKeyOf,
  STUDIO_FEATURES,
  STUDIO_LIMITS,
} from './catalog.js'
import { mapGenerationRow, type GenerationRow, type TurnRow } from './rows.js'
import { validateSkillBindings } from './skills.js'
import {
  conversationCheckoutView,
  conversationProject,
  conversationSpaceBinding,
  ensureConversationWorktreeSchema,
  type VerifiedCheckout,
} from './conversation-worktree.js'
import {
  ensureStudioSessionPermissionSchema,
  getStudioDefaultSessionPermission,
  getStudioSessionPermission,
  isStudioSessionPermissionMode,
  setStudioDefaultSessionPermission,
  setStudioSessionPermission,
  STUDIO_SESSION_PERMISSION_MODES,
} from './session-permission.js'
import type { StudioToolRuntimePort } from './session-tools/contract.js'
import { StudioGenerationWorker } from './worker.js'
import { isOpencodeCliInstalled, OPENCODE_GO_MODEL_ID } from './opencode-go.js'
import {
  ensureStudioGroupSchema,
  extractGroupMentions,
  getStudioGroupSummary,
  getStudioGroupView,
  isStudioGroupRoom,
  STUDIO_GROUP_MAX_HOPS,
} from './group-chat.js'
import {
  isExecutableFilename,
  isTextAttachmentMime,
  MAX_INLINE_TEXT_ATTACHMENT_BYTES,
  MAX_INLINE_TEXT_TOTAL_BYTES,
} from './attachments.js'

interface StudioLogger {
  info: (obj: unknown, message?: string) => void
  warn: (obj: unknown, message?: string) => void
  error: (obj: unknown, message?: string) => void
}

interface StudioConfigReader {
  harness(harness: 'PI' | 'DSH' | 'OPENCODE'): { enabled: boolean }
}

interface StudioServiceDeps {
  db: RelayDatabase
  events: EventBus
  config?: StudioConfigReader
  conversations?: WorkConversationService
  logger?: StudioLogger
  chunkDelayMs?: number
  dataDir?: string
}

const ACTIVE_GENERATION_STATES = ['queued', 'streaming', 'stopping'] as const
const TERMINAL_GENERATION_STATES = ['completed', 'stopped', 'failed', 'interrupted'] as const

interface NormalizedInput {
  input: StudioInput
  target: StudioTarget
  selectedTarget: StudioSelectedTarget
  modelId: string | null
  modelVersion: number | null
  intent: 'ask' | 'plan'
  context: Record<string, unknown>
  digest: string
  targetSnapshot: Record<string, unknown>
}

interface PreparedTurn {
  turnId: string
  generationId: string
  userItem: WorkConversationItem
  answerItem: WorkConversationItem
  receipt: StudioReplyReceipt
}

interface ProjectBrief {
  id: string
  code: string
  name: string
  allowedHarnesses: string[]
  defaultAgentId: string | null
}

interface NormalizedTaskInput {
  input: StudioInput
  target: StudioTarget
  projectIds: string[]
  memberIds: Record<string, string | null>
  recipient: ConversationRecipient
  requestedAction: RequestedAction
  timing: RequestedTiming
  targetAttemptId?: string
  intent: 'auto' | 'inspect' | 'plan'
  modelId: string | null
  modelVersion: number | null
  context: Record<string, unknown>
  contextRefs: ContextRef[]
  digest: string
  targetSnapshot: Record<string, unknown>
}

export class StudioService {
  readonly journal: ConversationJournal
  readonly worker: StudioGenerationWorker
  private readonly logger: StudioLogger

  constructor(private readonly deps: StudioServiceDeps) {
    this.logger = deps.logger ?? { info: () => {}, warn: () => {}, error: () => {} }
    ensureStudioSessionPermissionSchema(deps.db)
    ensureConversationWorktreeSchema(deps.db)
    ensureStudioGroupSchema(deps.db)
    this.journal = new ConversationJournal(deps.db, deps.events)
    this.worker = new StudioGenerationWorker({
      db: deps.db,
      events: deps.events,
      journal: this.journal,
      logger: this.logger,
      ...(deps.chunkDelayMs !== undefined ? { chunkDelayMs: deps.chunkDelayMs } : {}),
      ...(deps.dataDir !== undefined ? { dataDir: deps.dataDir } : {}),
      onGenerationCompleted: (input) => this.handleGroupGenerationCompleted(input),
    })
  }

  get db(): RelayDatabase {
    return this.deps.db
  }

  get events(): EventBus {
    return this.deps.events
  }

  start(): void {
    ensureStudioSessionPermissionSchema(this.db)
    seedStudioCatalog(this.db)
    this.worker.start()
  }

  setToolRuntime(runtime?: StudioToolRuntimePort): void {
    this.worker.setToolRuntime(runtime)
  }

  async close(): Promise<void> {
    await this.worker.close()
  }

  capabilities(): StudioCapabilities {
    return readCapabilities(this.db)
  }

  listTargets(query: {
    conversationId?: string
    kind?: StudioTargetKind
    q?: string
    limit?: number
    cursor?: string
  }) {
    if (query.conversationId) this.requireStudioConversation(query.conversationId)
    return listStudioTargets(this.db, query)
  }

  isStudioConversation(conversationId: string): boolean {
    const row = this.db
      .prepare('SELECT 1 AS ok FROM studio_conversations WHERE cid = ?')
      .get(conversationId) as { ok: number } | undefined
    return !!row
  }

  assertLegacyWriteAllowed(conversationId: string, operation: string): void {
    if (!this.isStudioConversation(conversationId)) return
    throw new ApiError(
      409,
      'STUDIO_PROTOCOL_REQUIRED',
      '该会话使用 Studio 协议，请通过 /studio 接口操作。',
      'This conversation uses the Studio protocol; use the /studio endpoints.',
      { conversationId, operation, protocol: 1 },
    )
  }

  getDefaultSessionPermission(): {
    defaultSessionPermission: StudioDefaultSessionPermissionState
  } {
    return { defaultSessionPermission: getStudioDefaultSessionPermission(this.db) }
  }

  updateDefaultSessionPermission(
    mode: StudioSessionPermissionMode,
  ): { defaultSessionPermission: StudioDefaultSessionPermissionState } {
    if (!isStudioSessionPermissionMode(mode)) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        '无效的默认会话权限模式。',
        'Invalid default session permission mode.',
        { mode, allowedModes: [...STUDIO_SESSION_PERMISSION_MODES] },
      )
    }
    return { defaultSessionPermission: setStudioDefaultSessionPermission(this.db, mode) }
  }

  updateSessionPermission(
    conversationId: string,
    mode: StudioSessionPermissionMode,
  ): { sessionPermission: StudioSessionPermissionState } {
    const row = this.requireStudioConversation(conversationId)
    this.requireWritable(row)
    if (!isStudioSessionPermissionMode(mode)) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        '无效的会话权限模式。',
        'Invalid session permission mode.',
        { mode, allowedModes: [...STUDIO_SESSION_PERMISSION_MODES] },
      )
    }
    setStudioSessionPermission(this.db, conversationId, mode)
    this.emitConversationUpdated(conversationId)
    return { sessionPermission: this.sessionPermissionState(conversationId) }
  }

  sessionPermissionState(conversationId: string): StudioSessionPermissionState {
    const stored = getStudioSessionPermission(this.db, conversationId)
    const active = this.activeGenerationFor(conversationId)
    if (!active) {
      return {
        mode: stored.mode,
        updatedAt: stored.updatedAt,
        activeMode: null,
        appliesToNextTurn: false,
      }
    }
    const turn = this.db
      .prepare('SELECT target_snapshot_json FROM studio_turns WHERE id = ? AND cid = ?')
      .get(active.turn_id, conversationId) as { target_snapshot_json?: string | null } | undefined
    const parsed = parseJson<unknown>(turn?.target_snapshot_json, {})
    const snapshot =
      typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {}
    const activeMode: StudioSessionPermissionMode = isStudioSessionPermissionMode(
      snapshot.sessionPermission,
    )
      ? snapshot.sessionPermission
      : 'ask'
    return {
      mode: stored.mode,
      updatedAt: stored.updatedAt,
      activeMode,
      appliesToNextTurn: activeMode !== stored.mode,
    }
  }

  async createConversation(payload: {
    title?: string
    initialPermission?: StudioSessionPermissionMode
    projectIds?: string[]
    space?: { id: string; version: number }
    input?: StudioInput
  }, checkout?: VerifiedCheckout): Promise<{
    conversation: WorkConversation
    members: ConversationMember[]
    receipt: StudioReceipt | null
  }> {
    if (payload.space) {
      throw new ApiError(
        422,
        'STUDIO_FEATURE_DISABLED',
        '当前阶段尚未开放按空间创建会话。',
        'Creating a conversation bound to a space is not enabled in this milestone.',
        { feature: 'spaceBinding', operation: 'create' },
      )
    }
    const requestedProjectIds = Array.from(
      new Set((payload.projectIds ?? []).map((id) => id.trim()).filter(Boolean)),
    )
    if (requestedProjectIds.length > STUDIO_LIMITS.projects) {
      throw new ApiError(
        422,
        'VALIDATION_ERROR',
        `单个会话最多关联 ${STUDIO_LIMITS.projects} 个项目。`,
        `A conversation can link at most ${STUDIO_LIMITS.projects} projects.`,
        { maxProjects: STUDIO_LIMITS.projects },
      )
    }
    if (requestedProjectIds.length > 0) {
      if (!STUDIO_FEATURES.attachProjects) {
        throw new ApiError(
          422,
          'STUDIO_FEATURE_DISABLED',
          '当前未开放关联项目。',
          'Attaching projects is disabled.',
          { feature: 'attachProjects', operation: 'create' },
        )
      }
      for (const projectId of requestedProjectIds) this.requireProjectBrief(projectId)
    }
    if (checkout && (payload.input || payload.space || requestedProjectIds.length !== 1 || requestedProjectIds[0] !== checkout.projectId)) {
      throw new ApiError(422, 'TARGET_SCOPE_MISMATCH', '请选择该工作树所属的单个项目。',
        'The new conversation must start with the project that owns this checkout.')
    }
    const initialSessionPermission = payload.initialPermission ?? getStudioDefaultSessionPermission(this.db).mode
    if (!isStudioSessionPermissionMode(initialSessionPermission)) {
      throw new ApiError(400, 'VALIDATION_ERROR', '无效的会话权限模式。', 'Invalid session permission mode.')
    }
    if (payload.input?.route === 'task') {
      return this.createConversationWithTask(payload, requestedProjectIds, initialSessionPermission)
    }
    const now = nowIso()
    const conversationId = makeId('CNV')
    const title = payload.title
      ? cleanTitle(payload.title, 200)
      : payload.input?.body
        ? cleanTitle(payload.input.body, 40)
        : '新会话'
    const normalized = payload.input
      ? this.normalizeInput(
          payload.input,
          null,
          requestedProjectIds,
          initialSessionPermission,
        )
      : null
    const result = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO work_conversations(
            id, code, title, title_en, space_id, primary_project_id, kind, state, revision,
            active_mission_id, created_at, updated_at, archived_at, canceled_at
          ) VALUES (?, ?, ?, ?, NULL, NULL, 'solo', 'active', 0, NULL, ?, ?, NULL, NULL)`,
        )
        .run(conversationId, conversationId, title, title, now, now)
      this.db
        .prepare('INSERT INTO studio_conversations(cid, protocol, created_at, upgraded_at) VALUES (?, 1, ?, NULL)')
        .run(conversationId, now)
      this.db
        .prepare(
          'INSERT INTO studio_session_permissions(cid, mode, updated_at) VALUES (?, ?, ?)',
        )
        .run(conversationId, initialSessionPermission, now)
      let linkItems: WorkConversationItem[] = []
      if (requestedProjectIds.length > 0) {
        linkItems = this.linkProjectsInTx(
          conversationId,
          this.conversationRow(conversationId),
          requestedProjectIds,
          '创建会话时加入项目',
          now,
          false,
        ).createdItems
      }
      if (checkout) {
        // Only the operator worktree route can supply a server-verified checkout.
        this.db.prepare(
          `INSERT INTO studio_conversation_worktrees(conversation_id, project_id, worktree_path, branch, base_commit)
           VALUES (?, ?, ?, ?, ?)`,
        ).run(conversationId, checkout.projectId, checkout.path, checkout.branch, checkout.head)
        const location = conversationProject(this.db, conversationId, checkout.projectId)
        if (location.rootKind !== 'linked' || location.branch !== checkout.branch) {
          throw new ApiError(409, 'VERSION_CONFLICT', '工作树已变化，请刷新后重试。', 'The worktree has changed.')
        }
      }
      // The conversation and its project members now exist inside this
      // transaction, so first-input skill bindings get the exact same version,
      // enabled and project-scope checks as inputs on existing conversations.
      // Any failure rolls back the whole conversation without residue.
      if ((normalized?.input.skillBindings?.length ?? 0) > 0) {
        validateSkillBindings(this.db, conversationId, normalized?.input.skillBindings)
      }
      const prepared = normalized ? this.createReplyTurnInTx(conversationId, normalized, now) : null
      const row = this.conversationRow(conversationId)
      return { prepared, row, linkItems }
    })
    const emitted = [
      ...result.linkItems,
      ...(result.prepared ? [result.prepared.userItem, result.prepared.answerItem] : []),
    ]
    if (emitted.length) this.emitItems(conversationId, emitted, true)
    if (result.prepared) this.worker.kick()
    return {
      conversation: mapConversation(result.row),
      members: this.membersFor(conversationId).map(mapMember),
      receipt: result.prepared?.receipt ?? null,
    }
  }

  private async createConversationWithTask(
    payload: { title?: string; input?: StudioInput },
    initialProjectIds: string[],
    initialSessionPermission: StudioSessionPermissionMode,
  ): Promise<{
    conversation: WorkConversation
    members: ConversationMember[]
    receipt: StudioReceipt | null
  }> {
    if (!this.deps.conversations) {
      throw new ApiError(500, 'INTERNAL_ERROR', 'Studio 任务桥接未初始化。', 'Studio task bridge is not configured.')
    }
    const input = payload.input
    if (!input || input.route !== 'task') {
      throw new ApiError(400, 'VALIDATION_ERROR', '工程任务首条输入必须使用 task 路线。', 'The first engineering input must use the task route.')
    }
    if (input.timing === 'steer' || input.targetAttemptId) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        '新建会话没有正在执行的尝试，不能插话。',
        'A new conversation has no active attempt to steer.',
      )
    }
    if ((input.attachmentIds ?? []).length > 0) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        '新建会话的首条输入不能引用附件；请先创建会话再上传附件。',
        'A first input cannot reference attachments; create the conversation first, then upload attachments.',
      )
    }
    const now = nowIso()
    const conversationId = makeId('CNV')
    const title = payload.title
      ? cleanTitle(payload.title, 200)
      : input.body.trim()
        ? cleanTitle(input.body, 40)
        : '新会话'
    const linkItems = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO work_conversations(
            id, code, title, title_en, space_id, primary_project_id, kind, state, revision,
            active_mission_id, created_at, updated_at, archived_at, canceled_at
          ) VALUES (?, ?, ?, ?, NULL, NULL, 'solo', 'active', 0, NULL, ?, ?, NULL, NULL)`,
        )
        .run(conversationId, conversationId, title, title, now, now)
      this.db
        .prepare('INSERT INTO studio_conversations(cid, protocol, created_at, upgraded_at) VALUES (?, 1, ?, NULL)')
        .run(conversationId, now)
      this.db
        .prepare(
          'INSERT INTO studio_session_permissions(cid, mode, updated_at) VALUES (?, ?, ?)',
        )
        .run(conversationId, initialSessionPermission, now)
      if (!initialProjectIds.length) return [] as WorkConversationItem[]
      return this.linkProjectsInTx(
        conversationId,
        this.conversationRow(conversationId),
        initialProjectIds,
        '创建会话时加入项目',
        now,
        false,
      ).createdItems
    })
    try {
      const result = await this.submitTaskInput(conversationId, {
        expectedConversationRevision: 0,
        input,
      })
      if (linkItems.length) this.emitItems(conversationId, linkItems, false)
      return {
        conversation: mapConversation(this.conversationRow(conversationId)),
        members: this.membersFor(conversationId).map(mapMember),
        receipt: result.receipt,
      }
    } catch (error) {
      this.cleanupCreatedConversation(conversationId)
      throw error
    }
  }

  private cleanupCreatedConversation(conversationId: string): void {
    try {
      this.db.transaction(() => {
        const row = this.db
          .prepare('SELECT active_mission_id FROM work_conversations WHERE id = ?')
          .get(conversationId) as { active_mission_id: string | null } | undefined
        if (!row) return
        const missionId = row.active_mission_id
        this.db
          .prepare('DELETE FROM studio_turn_projects WHERE turn_id IN (SELECT id FROM studio_turns WHERE cid = ?)')
          .run(conversationId)
        this.db.prepare('DELETE FROM studio_turns WHERE cid = ?').run(conversationId)
        this.db.prepare('DELETE FROM studio_generations WHERE cid = ?').run(conversationId)
        this.db.prepare('DELETE FROM user_input_queue WHERE work_conversation_id = ?').run(conversationId)
        this.db.prepare('DELETE FROM work_conversation_items WHERE work_conversation_id = ?').run(conversationId)
        this.db.prepare('DELETE FROM work_conversation_members WHERE work_conversation_id = ?').run(conversationId)
        this.db.prepare('DELETE FROM mission_links WHERE work_conversation_id = ?').run(conversationId)
        this.db.prepare('DELETE FROM studio_session_permissions WHERE cid = ?').run(conversationId)
        this.db.prepare('DELETE FROM studio_conversations WHERE cid = ?').run(conversationId)
        this.db.prepare('DELETE FROM work_conversations WHERE id = ?').run(conversationId)
        if (missionId) {
          const links = this.db
            .prepare('SELECT COUNT(*) AS count FROM mission_links WHERE mission_id = ?')
            .get(missionId) as { count: number }
          if (Number(links.count) === 0) {
            this.db.prepare('DELETE FROM mission_steps WHERE mission_id = ?').run(missionId)
            this.db.prepare('DELETE FROM mission_interfaces WHERE mission_id = ?').run(missionId)
            this.db.prepare('DELETE FROM mission_plans WHERE mission_id = ?').run(missionId)
            this.db.prepare('DELETE FROM missions WHERE id = ?').run(missionId)
          }
        }
      })
    } catch (error) {
      this.logger.warn({ err: error, conversationId }, 'Studio failed to clean up a rejected create')
    }
  }

  async submitInput(
    conversationId: string,
    body: { expectedConversationRevision: number; input: StudioInput },
  ): Promise<{ receipt: StudioReceipt }> {
    if (body.input.route === 'task') {
      return this.submitTaskInput(conversationId, body)
    }
    const row = this.requireStudioConversation(conversationId)
    this.requireWritable(row)
    if (isStudioGroupRoom(this.db, conversationId)) {
      return this.submitGroupInput(conversationId, body)
    }
    const normalized = this.normalizeInput(body.input, conversationId)
    const existing = this.db
      .prepare('SELECT * FROM studio_turns WHERE cid = ? AND client_id = ?')
      .get(conversationId, normalized.input.clientId) as unknown as TurnRow | undefined
    if (existing) {
      if (existing.request_digest !== normalized.digest) {
        throw new ApiError(
          409,
          'CLIENT_ID_CONFLICT',
          '同一 clientId 不能用于不同的输入内容。',
          'The same clientId cannot be reused with different input content.',
          { clientId: normalized.input.clientId },
        )
      }
      const receipt = parseJson<StudioReceipt | null>(existing.receipt_json, null)
      if (receipt) return { receipt }
    }
    if (Number(body.expectedConversationRevision) !== Number(row.revision)) {
      throw new ApiError(
        409,
        'VERSION_CONFLICT',
        `会话版本已变化（当前 ${row.revision}）。`,
        'The conversation revision is stale.',
        {
          conversationId,
          expectedRevision: body.expectedConversationRevision,
          currentRevision: Number(row.revision),
        },
      )
    }
    const active = this.activeGenerationFor(conversationId)
    if (active) {
      throw new ApiError(
        409,
        'GENERATION_BUSY',
        '该会话已有正在进行的普通生成，请等待完成或停止后再发送。',
        'This conversation already has an active reply generation.',
        { conversationId, activeGenerationId: active.id },
      )
    }
    const now = nowIso()
    const prepared = this.db.transaction(() => this.createReplyTurnInTx(conversationId, normalized, now))
    this.emitItems(conversationId, [prepared.userItem, prepared.answerItem], true)
    this.worker.kick()
    return { receipt: prepared.receipt }
  }

  /**
   * Orca-style Bot group room submission. A user post is routed to the bots it
   * explicitly `@mentions` (in mention order), or to the first enabled member
   * when no bot is mentioned. Additional direct mentions and bot-to-bot
   * `@mentions` in replies are queued sequentially after the active reply
   * completes, bounded by STUDIO_GROUP_MAX_HOPS.
   */
  private submitGroupInput(
    conversationId: string,
    body: { expectedConversationRevision: number; input: StudioInput },
  ): { receipt: StudioReceipt } {
    const row = this.requireStudioConversation(conversationId)
    this.requireWritable(row)
    const input = body.input
    if (input.route !== 'reply') {
      throw new ApiError(
        422,
        'ROUTE_UNSUPPORTED',
        'Bot 群聊当前只支持普通回复路线。',
        'Bot group rooms currently support the reply route only.',
        { route: input.route },
      )
    }
    if (input.timing && input.timing !== 'auto') {
      throw new ApiError(
        422,
        'ROUTE_UNSUPPORTED',
        'Bot 群聊只支持自动时机。',
        'Bot group rooms only support timing=auto.',
        { allowedTiming: ['auto'] },
      )
    }
    if (input.targetAttemptId) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        'Bot 群聊消息不能携带 targetAttemptId。',
        'A Bot group message cannot carry targetAttemptId.',
      )
    }
    const group = getStudioGroupView(this.db, conversationId)
    if (!group) {
      throw new ApiError(
        409,
        'INVALID_STATE_TRANSITION',
        '该会话不是 Bot 群聊。',
        'This conversation is not a Bot group room.',
        { conversationId },
      )
    }
    const enabledMembers = group.members.filter((member) => member.enabled && member.target)
    if (!enabledMembers.length) {
      throw new ApiError(
        422,
        'TARGET_SCOPE_MISMATCH',
        '群聊当前没有可用且已启用的 Bot 成员，请先在群聊设置中启用或添加 Bot。',
        'The group room has no enabled Bot members; enable or add a Bot first.',
        { conversationId },
      )
    }
    const mentions = extractGroupMentions(input.body, group.members)
    let responderIds: string[]
    if (mentions.length > 0) {
      const disabled = group.members.find(
        (member) => mentions.includes(member.profileId) && (!member.enabled || !member.target),
      )
      if (disabled) {
        throw new ApiError(
          422,
          'TARGET_SCOPE_MISMATCH',
          `Bot ${disabled.name} 当前已停用或不可用，不能接收群聊提及。`,
          `Bot ${disabled.name} is disabled or unavailable and cannot receive group mentions.`,
          { memberId: disabled.profileId },
        )
      }
      responderIds = mentions
    } else {
      responderIds = [enabledMembers[0]!.profileId]
    }
    const firstMember = group.members.find((member) => member.profileId === responderIds[0])!
    const firstTarget = firstMember.target!
    const normalized = this.normalizeInput(
      {
        ...input,
        target: {
          kind: firstTarget.kind,
          id: firstTarget.id,
          version: firstTarget.version,
        },
        route: 'reply',
        intent: input.intent === 'plan' ? 'plan' : 'ask',
        projectIds: input.projectIds ?? [],
        context: input.context ?? { mode: 'thread' },
      },
      conversationId,
    )
    const groupMeta = {
      roomId: conversationId,
      memberIds: responderIds,
      currentMemberId: firstMember.profileId,
      pendingMemberIds: responderIds.slice(1),
      visitedMemberIds: [firstMember.profileId],
      depth: 0,
      maxHops: Math.min(group.maxHops || STUDIO_GROUP_MAX_HOPS, STUDIO_GROUP_MAX_HOPS),
      rootBody: input.body.trim(),
      trigger: 'user',
    }
    normalized.targetSnapshot = { ...normalized.targetSnapshot, group: groupMeta }
    const existing = this.db
      .prepare('SELECT * FROM studio_turns WHERE cid = ? AND client_id = ?')
      .get(conversationId, normalized.input.clientId) as unknown as TurnRow | undefined
    if (existing) {
      if (existing.request_digest !== normalized.digest) {
        throw new ApiError(
          409,
          'CLIENT_ID_CONFLICT',
          '同一 clientId 不能用于不同的输入内容。',
          'The same clientId cannot be reused with different input content.',
          { clientId: normalized.input.clientId },
        )
      }
      const stored = parseJson<StudioReceipt | null>(existing.receipt_json, null)
      if (stored) return { receipt: stored }
    }
    if (Number(body.expectedConversationRevision) !== Number(row.revision)) {
      throw new ApiError(
        409,
        'VERSION_CONFLICT',
        `会话版本已变化（当前 ${row.revision}）。`,
        'The conversation revision is stale.',
        {
          conversationId,
          expectedRevision: body.expectedConversationRevision,
          currentRevision: Number(row.revision),
        },
      )
    }
    const active = this.activeGenerationFor(conversationId)
    if (active) {
      throw new ApiError(
        409,
        'GENERATION_BUSY',
        '群聊已有正在进行的回复，请等待完成或停止后再发送。',
        'This group room already has an active reply generation.',
        { conversationId, activeGenerationId: active.id },
      )
    }
    const now = nowIso()
    const prepared = this.db.transaction(() => {
      const created = this.createReplyTurnInTx(conversationId, normalized, now)
      const receipt: StudioReplyReceipt = {
        ...(created.receipt as StudioReplyReceipt),
        group: { roomId: conversationId, memberIds: [...responderIds] },
      }
      this.db
        .prepare('UPDATE studio_turns SET receipt_json = ? WHERE id = ?')
        .run(JSON.stringify(receipt), created.turnId)
      return { ...created, receipt }
    })
    this.emitItems(conversationId, [prepared.userItem, prepared.answerItem], true)
    this.worker.kick()
    return { receipt: prepared.receipt }
  }

  private handleGroupGenerationCompleted(input: {
    generationId: string
    conversationId: string
    turnId: string
    text: string
  }): void {
    if (!isStudioGroupRoom(this.db, input.conversationId)) return
    const turn = this.db
      .prepare('SELECT * FROM studio_turns WHERE id = ? AND cid = ?')
      .get(input.turnId, input.conversationId) as unknown as TurnRow | undefined
    if (!turn) return
    const snapshot = parseJson<Record<string, unknown>>(turn.target_snapshot_json, {})
    const groupMeta = snapshot.group as Record<string, unknown> | undefined
    if (!groupMeta || (snapshot.kind ?? turn.target_kind) !== 'bot') return
    const view = getStudioGroupView(this.db, input.conversationId)
    if (!view) return
    const currentMemberId = typeof snapshot.id === 'string' ? snapshot.id : turn.target_id
    const currentName =
      typeof snapshot.name === 'string' && snapshot.name.trim()
        ? snapshot.name.trim()
        : currentMemberId
    const pending = Array.isArray(groupMeta.pendingMemberIds)
      ? groupMeta.pendingMemberIds.filter((entry): entry is string => typeof entry === 'string')
      : []
    const visited = new Set<string>(
      Array.isArray(groupMeta.visitedMemberIds)
        ? groupMeta.visitedMemberIds.filter((entry): entry is string => typeof entry === 'string')
        : [],
    )
    visited.add(currentMemberId)
    let nextMember: StudioGroupMemberView | null = null
    let trigger: 'mention' | 'handoff' = 'mention'
    let remaining = pending
    while (remaining.length > 0) {
      const candidateId = remaining[0]!
      remaining = remaining.slice(1)
      if (visited.has(candidateId)) continue
      const member = view.members.find((entry) => entry.profileId === candidateId)
      if (member?.enabled && member.target) {
        nextMember = member
        trigger = 'mention'
        break
      }
    }
    if (!nextMember) {
      const mentioned = extractGroupMentions(input.text, view.members)
      for (const profileId of mentioned) {
        if (visited.has(profileId)) continue
        const member = view.members.find((entry) => entry.profileId === profileId)
        if (member?.enabled && member.target) {
          nextMember = member
          trigger = 'handoff'
          remaining = []
          break
        }
      }
    }
    if (!nextMember || !nextMember.target) return
    const maxHops = Math.min(
      typeof groupMeta.maxHops === 'number' && Number.isFinite(groupMeta.maxHops)
        ? groupMeta.maxHops
        : view.maxHops || STUDIO_GROUP_MAX_HOPS,
      STUDIO_GROUP_MAX_HOPS,
    )
    const depth = Math.max(0, Number(groupMeta.depth ?? 0)) + 1
    if (depth > maxHops) return
    const rootBody = typeof groupMeta.rootBody === 'string' ? groupMeta.rootBody : ''
    const previousReply = input.text.trim().slice(0, 4000)
    const promptBody =
      trigger === 'handoff'
        ? [
            `【群聊交棒】@${currentName} 在回复中把话题交给了你（@${nextMember.name}）。`,
            '',
            '## 用户原消息',
            rootBody || '（见上一条群聊消息）',
            '',
            `## @${currentName} 的上一条回复`,
            previousReply || '（无正文）',
            '',
            `请以 ${nextMember.name} 的身份接力回应，直接给出你的判断或下一步；如需其他成员协助，可在回复中使用 @成员名。`,
          ].join('\n')
        : [
            '【群聊协同】用户在同一轮里 @ 了多位成员。',
            '',
            '## 用户原消息',
            rootBody || '（见上一条群聊消息）',
            '',
            `## ${currentName} 的回复`,
            previousReply || '（无正文）',
            '',
            `现在轮到你（${nextMember.name}）从自己的职责出发补充回应，避免机械重复；如需其他成员协助可用 @成员名。`,
          ].join('\n')
    const nextVisited = [...visited]
    if (!nextVisited.includes(nextMember.profileId)) nextVisited.push(nextMember.profileId)
    const nextGroupMeta = {
      roomId: view.conversationId,
      memberIds: Array.isArray(groupMeta.memberIds)
        ? groupMeta.memberIds.filter((entry): entry is string => typeof entry === 'string')
        : [currentMemberId],
      currentMemberId: nextMember.profileId,
      pendingMemberIds: remaining,
      visitedMemberIds: nextVisited,
      depth,
      maxHops,
      rootBody,
      trigger,
      fromMemberId: currentMemberId,
      fromName: currentName,
    }
    try {
      this.queueGroupTurn(view.conversationId, nextMember, promptBody, nextGroupMeta, input.turnId)
    } catch (error) {
      this.logger.warn(
        { err: error instanceof Error ? error.message : String(error), conversationId: view.conversationId },
        'Studio group handoff could not be queued',
      )
    }
  }

  private queueGroupTurn(
    conversationId: string,
    member: StudioGroupMemberView,
    promptBody: string,
    groupMeta: Record<string, unknown>,
    fromTurnId: string,
  ): void {
    if (!member.target) return
    const active = this.activeGenerationFor(conversationId)
    if (active) return
    const clientId = makeId('GTRG')
    const normalized = this.normalizeInput(
      {
        clientId,
        body: promptBody,
        target: {
          kind: member.target.kind,
          id: member.target.id,
          version: member.target.version,
        },
        route: 'reply',
        intent: 'ask',
        timing: 'auto',
        projectIds: [],
        context: { mode: 'thread' },
      },
      conversationId,
    )
    normalized.targetSnapshot = { ...normalized.targetSnapshot, group: groupMeta }
    const now = nowIso()
    const created = this.db.transaction(() => {
      const currentActive = this.activeGenerationFor(conversationId)
      if (currentActive) return null
      const row = this.conversationRow(conversationId)
      const turnId = makeId('TURN')
      const generationId = makeId('GEN')
      const targetKey = targetKeyOf(normalized.target)
      const triggerItem = this.journal.appendItem(conversationId, {
        kind: 'message',
        sourceType: 'studio_group_trigger',
        sourceId: fromTurnId,
        sourceKey: `studio:group:trigger:${turnId}`,
        authorRef: 'system',
        body: promptBody,
        payload: {
          hidden: true,
          group: {
            roomId: conversationId,
            trigger: groupMeta.trigger ?? 'handoff',
            toProfileId: member.profileId,
            toName: member.name,
          },
        },
        emit: false,
      })
      const answerItem = this.journal.appendItem(conversationId, {
        kind: 'message',
        sourceType: 'studio_reply',
        sourceId: generationId,
        sourceKey: `studio:generation:${generationId}`,
        authorRef: `target:${targetKey.kind}:${targetKey.id}`,
        body: '',
        payload: {
          turnId,
          generationId,
          targetName: normalized.target.name,
          modelId: normalized.modelId,
          state: 'queued',
        },
        emit: false,
      })
      const nextRevision = Number(row.revision) + 1
      const receipt: StudioReplyReceipt = {
        conversationId,
        conversationRevision: nextRevision,
        clientId,
        turnId,
        userItemId: triggerItem.id,
        userSeq: triggerItem.seq,
        target: targetKey,
        projectIds: [],
        modelId: normalized.modelId,
        modelVersion: normalized.modelVersion,
        harness: normalized.target.harness,
        reasoningEffort: null,
        intent: normalized.intent,
        acceptedAt: now,
        route: 'reply',
        generationId,
        state: 'queued',
        effectiveTiming: 'immediate',
        group: {
          roomId: conversationId,
          memberIds: Array.isArray(groupMeta.memberIds)
            ? groupMeta.memberIds.filter((entry): entry is string => typeof entry === 'string')
            : [member.profileId],
        },
      }
      this.db
        .prepare(
          `INSERT INTO studio_turns(
            id, cid, client_id, request_digest, route, intent, user_item_id, input_id,
            target_kind, target_id, target_version, target_snapshot_json, context_json,
            refs_json, receipt_json, created_at
          ) VALUES (?, ?, ?, ?, 'reply', ?, ?, NULL, ?, ?, ?, ?, ?, '[]', ?, ?)`,
        )
        .run(
          turnId,
          conversationId,
          clientId,
          normalized.digest,
          normalized.intent,
          triggerItem.id,
          targetKey.kind,
          targetKey.id,
          targetKey.version,
          JSON.stringify(normalized.targetSnapshot),
          JSON.stringify(normalized.context),
          JSON.stringify(receipt),
          now,
        )
      this.db
        .prepare(
          `INSERT INTO studio_generations(
            id, cid, turn_id, item_id, retry_of, state, revision, lease_epoch, created_at
          ) VALUES (?, ?, ?, ?, NULL, 'queued', 0, 0, ?)`,
        )
        .run(generationId, conversationId, turnId, answerItem.id, now)
      this.db
        .prepare(
          'UPDATE work_conversations SET revision = revision + 1, updated_at = ? WHERE id = ?',
        )
        .run(now, conversationId)
      return { triggerItem, answerItem }
    })
    if (!created) return
    this.emitItems(conversationId, [created.triggerItem, created.answerItem], true)
    this.worker.kick()
  }

  attachProjects(
    conversationId: string,
    body: { expectedConversationRevision: number; projectIds: string[]; purpose: string },
  ): { conversation: WorkConversation; members: ConversationMember[]; addedProjectIds: string[] } {
    const row = this.requireStudioConversation(conversationId)
    this.requireWritable(row)
    if (Number(body.expectedConversationRevision) !== Number(row.revision)) {
      throw new ApiError(
        409,
        'VERSION_CONFLICT',
        `会话版本已变化（当前 ${row.revision}）。`,
        'The conversation revision is stale.',
        {
          conversationId,
          expectedRevision: body.expectedConversationRevision,
          currentRevision: Number(row.revision),
        },
      )
    }
    const projectIds = Array.from(new Set((body.projectIds ?? []).map((id) => id.trim()).filter(Boolean)))
    if (!projectIds.length || projectIds.length > 20) {
      throw new ApiError(400, 'VALIDATION_ERROR', '必须提供 1–20 个不重复的项目。', 'Provide 1–20 unique projects.')
    }
    const purpose = (body.purpose ?? '').trim()
    if (!purpose || purpose.length > 2000) {
      throw new ApiError(400, 'VALIDATION_ERROR', '加入项目必须说明 1–2000 字目的。', 'Adding projects requires a 1–2000 character purpose.')
    }
    const now = nowIso()
    const projectRows = new Map<string, ProjectBrief>()
    for (const projectId of projectIds) projectRows.set(projectId, this.requireProjectBrief(projectId))
    const existing = this.membersFor(conversationId)
    const existingIds = new Set(existing.map((member) => member.project_id))
    const addedIds = projectIds.filter((projectId) => !existingIds.has(projectId))
    if (existing.length + addedIds.length > 20) {
      throw new ApiError(422, 'VALIDATION_ERROR', '单个会话最多关联 20 个项目。', 'A conversation can link at most 20 projects.', {
        maxProjects: 20,
      })
    }
    if (!addedIds.length) {
      return {
        conversation: mapConversation(row),
        members: existing.map(mapMember),
        addedProjectIds: [],
      }
    }
    const createdItems: WorkConversationItem[] = []
    const result = this.db.transaction(() => {
      const current = this.conversationRow(conversationId)
      this.requireWritable(current)
      if (Number(current.revision) !== Number(body.expectedConversationRevision)) {
        throw new ApiError(409, 'VERSION_CONFLICT', '会话版本已变化。', 'The conversation revision is stale.', {
          conversationId,
          expectedRevision: body.expectedConversationRevision,
          currentRevision: Number(current.revision),
        })
      }
      const linked = this.linkProjectsInTx(conversationId, current, addedIds, purpose, now, true)
      createdItems.push(...linked.createdItems)
      return linked.row
    })
    for (const item of createdItems) {
      this.events.emit('item.updated', { conversationId, item }, { conversationId })
    }
    this.emitConversationUpdated(conversationId)
    return {
      conversation: mapConversation(result),
      members: this.membersFor(conversationId).map(mapMember),
      addedProjectIds: addedIds,
    }
  }

  private linkProjectsInTx(
    conversationId: string,
    current: ConversationRow,
    projectIds: string[],
    purpose: string,
    now: string,
    bumpRevision: boolean,
  ): { row: ConversationRow; createdItems: WorkConversationItem[] } {
    const existing = this.membersFor(conversationId)
    const firstNew = this.requireProjectBrief(projectIds[0]!)
    let missionId = current.active_mission_id
    if (!missionId) {
      missionId = makeId('MSN')
      const allProjectIds = [...existing.map((member) => member.project_id), ...projectIds]
      this.db
        .prepare(
          `INSERT INTO missions(
            id, code, name, name_en, status, intent, phase, summary, summary_en, brief, brief_en,
            owner, owner_en, updated_at, space_id, project_ids_json, dependencies_json, gates_json,
            coordinator_json, created_at
          ) VALUES (?, ?, ?, ?, 'watching', 'research', 'analyzing', ?, ?, ?, ?, 'Matrix Agent', 'Matrix Agent',
            ?, NULL, ?, '[]', '[]', '', ?)`,
        )
        .run(
          missionId,
          missionId,
          current.title,
          current.title,
          `${firstNew.code} 会话工作回合`,
          `${firstNew.code} conversation episode`,
          current.title,
          current.title,
          now,
          JSON.stringify(allProjectIds),
          now,
        )
      this.db
        .prepare(
          `INSERT INTO mission_links(work_conversation_id, mission_id, episode, role, owner, created_at, updated_at)
           VALUES (?, ?, COALESCE((SELECT MAX(episode) FROM mission_links WHERE work_conversation_id = ?), 0) + 1, 'primary', 'v5', ?, ?)`,
        )
        .run(conversationId, missionId, conversationId, now, now)
    }
    const createdItems: WorkConversationItem[] = []
    for (let index = 0; index < projectIds.length; index += 1) {
      const project = this.requireProjectBrief(projectIds[index]!)
      const agent = project.defaultAgentId
        ? (this.db.prepare('SELECT * FROM custom_agents WHERE id = ?').get(project.defaultAgentId) as
            | Record<string, unknown>
            | undefined)
        : undefined
      this.db
        .prepare(
          `INSERT INTO work_conversation_members(
            id, work_conversation_id, project_id, custom_agent_id, display_name, role_label, state, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
        )
        .run(
          makeId('MEM'),
          conversationId,
          project.id,
          typeof agent?.id === 'string' ? agent.id : null,
          typeof agent?.name === 'string' && agent.name.trim() ? agent.name : project.name,
          typeof agent?.role === 'string' && agent.role.trim() ? agent.role : project.code,
          now,
          now,
        )
      const missionRow = this.db
        .prepare('SELECT project_ids_json FROM missions WHERE id = ?')
        .get(missionId) as { project_ids_json: string } | undefined
      if (missionRow) {
        const currentProjects = parseJson<string[]>(missionRow.project_ids_json, [])
        if (!currentProjects.includes(project.id)) {
          this.db
            .prepare('UPDATE missions SET project_ids_json = ?, updated_at = ? WHERE id = ?')
            .run(JSON.stringify([...currentProjects, project.id]), now, missionId)
        }
      }
      const item = this.journal.appendItem(conversationId, {
        kind: 'system',
        sourceType: 'member_include',
        sourceId: project.id,
        sourceKey: `studio:include:${project.id}:${now}:${index}`,
        authorRef: 'user',
        body: `加入项目 ${project.code}（${project.name}）：${purpose}。`,
        payload: {
          projectId: project.id,
          projectCode: project.code,
          projectName: project.name,
          purpose,
          access: 'read-only',
          source: 'studio',
        },
        emit: false,
      })
      createdItems.push(item)
    }
    const primaryProjectId = current.primary_project_id ?? projectIds[0]!
    const totalProjects = existing.length + projectIds.length
    if (bumpRevision) {
      this.db
        .prepare(
          `UPDATE work_conversations
           SET primary_project_id = ?, active_mission_id = ?, kind = ?, revision = revision + 1, updated_at = ?
           WHERE id = ?`,
        )
        .run(primaryProjectId, missionId, totalProjects > 1 ? 'team' : 'solo', now, conversationId)
    } else {
      this.db
        .prepare(
          `UPDATE work_conversations
           SET primary_project_id = ?, active_mission_id = ?, kind = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(primaryProjectId, missionId, totalProjects > 1 ? 'team' : 'solo', now, conversationId)
    }
    return { row: this.conversationRow(conversationId), createdItems }
  }

  async submitTaskInput(
    conversationId: string,
    body: { expectedConversationRevision: number; input: StudioInput },
  ): Promise<{ receipt: StudioReceipt }> {
    const row = this.requireStudioConversation(conversationId)
    this.requireWritable(row)
    if (!this.deps.conversations) {
      throw new ApiError(500, 'INTERNAL_ERROR', 'Studio 任务桥接未初始化。', 'Studio task bridge is not configured.')
    }
    const prepared = this.normalizeTaskInput(body.input, conversationId)
    const existing = this.db
      .prepare('SELECT * FROM studio_turns WHERE cid = ? AND client_id = ?')
      .get(conversationId, prepared.input.clientId) as unknown as TurnRow | undefined
    if (existing) {
      if (existing.request_digest !== prepared.digest) {
        throw new ApiError(409, 'CLIENT_ID_CONFLICT', '同一 clientId 不能用于不同的输入内容。', 'The same clientId cannot be reused with different input content.', {
          clientId: prepared.input.clientId,
        })
      }
      const receipt = parseJson<StudioReceipt | null>(existing.receipt_json, null)
      if (receipt) return { receipt }
    }
    if (Number(body.expectedConversationRevision) !== Number(row.revision)) {
      throw new ApiError(409, 'VERSION_CONFLICT', `会话版本已变化（当前 ${row.revision}）。`, 'The conversation revision is stale.', {
        conversationId,
        expectedRevision: body.expectedConversationRevision,
        currentRevision: Number(row.revision),
      })
    }
    if (
      (prepared.target.kind === 'agent' || prepared.target.kind === 'engine') &&
      prepared.target.harness
    ) {
      const harness = prepared.target.harness
      const descriptor = await this.deps.conversations.probeHarness(harness)
      if (descriptor.probe.state !== 'ok') {
        throw new ApiError(
          422,
          'CAPABILITY_UNSUPPORTED',
          `引擎 ${harness} 当前不可用：${descriptor.probe.reason ?? '本机 CLI 探测失败'}。`,
          `Engine ${harness} is unavailable: ${descriptor.probe.reason ?? 'local CLI probe failed'}.`,
          {
            target: targetKeyOf(prepared.target),
            harness,
            reason: 'harness_unavailable',
            probeState: descriptor.probe.state,
            probeReason: descriptor.probe.reason ?? null,
          },
        )
      }
      if (descriptor.capabilities.enforcedReadOnly !== 'supported') {
        throw new ApiError(
          422,
          'CAPABILITY_UNSUPPORTED',
          `引擎 ${harness} 的只读技术隔离尚未验证，不能提交工程任务。`,
          `Engine ${harness} has not verified enforced read-only isolation and cannot accept engineering tasks.`,
          {
            target: targetKeyOf(prepared.target),
            harness,
            reason: 'read_only_unverified',
            probeState: descriptor.probe.state,
          },
        )
      }
      const project = this.requireProjectBrief(prepared.projectIds[0]!)
      if (!project.allowedHarnesses.includes(harness)) {
        throw new ApiError(
          422,
          'TARGET_SCOPE_MISMATCH',
          `项目 ${project.code} 不允许使用引擎 ${harness}。`,
          `Project ${project.code} does not allow engine ${harness}.`,
          {
            projectId: project.id,
            harness,
            allowedHarnesses: project.allowedHarnesses,
            reason: 'harness_not_allowed',
          },
        )
      }
      if (this.deps.config && !this.deps.config.harness(harness).enabled) {
        throw new ApiError(
          422,
          'CAPABILITY_UNSUPPORTED',
          `引擎 ${harness} 已在平台配置中禁用。`,
          `Engine ${harness} is disabled in the platform configuration.`,
          { projectId: project.id, harness, reason: 'harness_disabled' },
        )
      }
    }
    const submitted = await this.deps.conversations.submitInput(conversationId, {
      clientId: prepared.input.clientId,
      body: prepared.input.body,
      recipient: prepared.recipient,
      requestedAction: prepared.requestedAction,
      timing: prepared.timing,
      ...(prepared.targetAttemptId ? { targetAttemptId: prepared.targetAttemptId } : {}),
      contextRefs: prepared.contextRefs,
      attachmentIds: prepared.input.attachmentIds ?? [],
      expectedRevision: {
        conversationRevision: body.expectedConversationRevision,
        target: targetKeyOf(prepared.target),
        targetHarness:
          prepared.target.kind === 'agent' || prepared.target.kind === 'engine'
            ? prepared.target.harness
            : null,
        targetPermission:
          prepared.target.kind === 'agent' ? (prepared.target.permission ?? null) : null,
        projectIds: prepared.projectIds,
      },
      author: 'user',
    })
    const now = nowIso()
    const inputRow = submitted.input
    const userItem =
      this.journal.getItemBySource(conversationId, `input:${inputRow.id}:message`) ??
      (() => {
        const rowItem = this.db
          .prepare("SELECT * FROM work_conversation_items WHERE work_conversation_id = ? AND source_type = 'user_input' AND source_id = ?")
          .get(conversationId, inputRow.id) as unknown as ItemRow | undefined
        return rowItem ? mapItem(rowItem) : undefined
      })()
    if (!userItem) {
      throw new ApiError(500, 'INTERNAL_ERROR', '未能定位任务输入的时间线条目。', 'Task input timeline item was not found.')
    }
    const turnId = makeId('TURN')
    const newRevision = Number(row.revision) + 1
    const targetKey = targetKeyOf(prepared.target)
    const intent = prepared.intent
    const receipt: StudioTaskReceipt = {
      conversationId,
      conversationRevision: newRevision,
      clientId: prepared.input.clientId,
      turnId,
      userItemId: userItem.id,
      userSeq: userItem.seq,
      target: targetKey,
      projectIds: prepared.projectIds,
      modelId: prepared.modelId,
      modelVersion: prepared.modelVersion,
      harness: prepared.target.harness,
      reasoningEffort: prepared.input.reasoningEffort ?? null,
      intent,
      acceptedAt: now,
      route: 'task',
      inputId: inputRow.id,
      recipient: prepared.recipient,
      state: submitted.receipt.state === 'accepted' ? 'accepted' : 'queued',
      effectiveTiming: submitted.receipt.effectiveTiming,
    }
    let updatedItem: WorkConversationItem | null = null
    this.db.transaction(() => {
      const updated = this.db
        .prepare('UPDATE work_conversations SET revision = revision + 1, updated_at = ? WHERE id = ? AND revision = ?')
        .run(now, conversationId, Number(row.revision))
      if (Number(updated.changes) !== 1) {
        throw new ApiError(409, 'VERSION_CONFLICT', '会话版本已变化。', 'The conversation revision is stale.', {
          conversationId,
          currentRevision: Number(this.conversationRow(conversationId).revision),
        })
      }
      this.db
        .prepare(
          `INSERT INTO studio_turns(
            id, cid, client_id, request_digest, route, intent, user_item_id, input_id,
            target_kind, target_id, target_version, target_snapshot_json, context_json,
            refs_json, receipt_json, created_at
          ) VALUES (?, ?, ?, ?, 'task', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          turnId,
          conversationId,
          prepared.input.clientId,
          prepared.digest,
          intent,
          userItem.id,
          inputRow.id,
          targetKey.kind,
          targetKey.id,
          targetKey.version,
          JSON.stringify(prepared.targetSnapshot),
          JSON.stringify(prepared.context),
          JSON.stringify(prepared.input.refs ?? []),
          JSON.stringify(receipt),
          now,
        )
      this.replaceTurnProjects(turnId, prepared.projectIds, prepared.memberIds)
      updatedItem = this.journal.appendItem(conversationId, {
        kind: 'message',
        sourceType: 'user_input',
        sourceId: inputRow.id,
        sourceKey: `input:${inputRow.id}:message`,
        payload: {
          studio: {
            turnId,
            target: targetKey,
            targetName: prepared.target.name,
            modelId: prepared.modelId,
            intent,
            projectIds: prepared.projectIds,
            context: prepared.context,
            refs: prepared.input.refs ?? [],
          },
        },
        emit: false,
      })
    })
    if (updatedItem) {
      this.events.emit('item.updated', { conversationId, item: updatedItem }, { conversationId })
    }
    this.emitConversationUpdated(conversationId)
    return { receipt }
  }

  contextEstimate(
    conversationId: string,
    body: { input: Partial<StudioInput> & { target?: StudioSelectedTarget; body?: string; projectIds?: string[] } },
  ): {
    usage: {
      inputTokens: number
      outputTokens: null
      cachedInputTokens: null
      generationMs: null
      contextWindow: number | null
      source: 'estimate'
    }
    reservedOutputTokens: number
    remainingTokens: number | null
    includedItemIds: string[]
    omittedCount: number
    warnings: string[]
  } {
    this.requireStudioConversation(conversationId)
    const input = body.input ?? {}
    const draftBody = (input.body ?? '').trim()
    let target: StudioTarget | undefined
    if (input.target) target = requireTarget(this.db, input.target, conversationId)
    const model = target?.defaultModelId
      ? target.models.find((item) => item.id === target!.defaultModelId)
      : target?.models[0]
    const contextWindow = model?.contextWindow ?? null
    const rows = this.db
      .prepare(
        `SELECT id, body, item_revision FROM work_conversation_items
         WHERE work_conversation_id = ? AND source_type IN ('studio_user', 'studio_reply', 'user_input')
         ORDER BY seq DESC LIMIT 60`,
      )
      .all(conversationId) as Array<{ id: string; body: string | null; item_revision: number }>
    const included: typeof rows = []
    let chars = draftBody.length + 64
    for (const row of rows) {
      const next = chars + (row.body?.length ?? 0)
      if (Math.ceil(next / 4) > 28_000 && included.length > 0) break
      chars = next
      included.push(row)
    }
    const inputTokens = Math.max(1, Math.ceil(chars / 4))
    const reservedOutputTokens = 1024
    const remainingTokens = contextWindow === null ? null : Math.max(0, contextWindow - inputTokens - reservedOutputTokens)
    return {
      usage: {
        inputTokens,
        outputTokens: null,
        cachedInputTokens: null,
        generationMs: null,
        contextWindow,
        source: 'estimate',
      },
      reservedOutputTokens,
      remainingTokens,
      includedItemIds: included.map((row) => row.id).reverse(),
      omittedCount: Math.max(0, rows.length - included.length),
      warnings: contextWindow === null ? ['model_context_window_unknown'] : [],
    }
  }

  checkLegacyInputPatch(
    inputId: string,
    body: Record<string, unknown>,
  ): void {
    const row = this.db
      .prepare('SELECT work_conversation_id FROM user_input_queue WHERE id = ?')
      .get(inputId) as { work_conversation_id: string } | undefined
    if (!row || !this.isStudioConversation(row.work_conversation_id)) return
    const allowed = new Set(['revision', 'body', 'timing', 'targetAttemptId'])
    const extras = Object.keys(body).filter((key) => !allowed.has(key))
    if (extras.length) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        'Studio 模式下队列编辑只允许修改正文或改为 steer。',
        'Studio mode only allows editing the body or switching timing to steer.',
        { unsupportedFields: extras },
      )
    }
    if (body.timing === 'steer' && typeof body.targetAttemptId !== 'string') {
      throw new ApiError(400, 'VALIDATION_ERROR', '改为 steer 必须提供 targetAttemptId。', 'Switching to steer requires targetAttemptId.')
    }
    if (body.timing !== undefined && body.timing !== 'steer') {
      throw new ApiError(400, 'VALIDATION_ERROR', 'Studio 队列只允许把时机改为 steer。', 'Studio queue edits may only change timing to steer.')
    }
  }

  assertStudioActionAllowed(conversationId: string, action: string): void {
    if (!this.isStudioConversation(conversationId)) return
    if (action === 'include_project') {
      throw new ApiError(
        409,
        'STUDIO_PROTOCOL_REQUIRED',
        'Studio 会话加入项目请使用 /studio/conversations/:id/projects。',
        'Use /studio/conversations/:id/projects to attach projects to a Studio conversation.',
        { conversationId, operation: 'include_project', protocol: 1 },
      )
    }
  }

  getReceipt(conversationId: string, clientId: string) {
    this.requireStudioConversation(conversationId)
    const turn = this.db
      .prepare('SELECT * FROM studio_turns WHERE cid = ? AND client_id = ?')
      .get(conversationId, clientId) as unknown as TurnRow | undefined
    if (!turn) throw notFound('回执', clientId)
    const generation = this.db
      .prepare(
        `SELECT * FROM studio_generations WHERE cid = ? AND turn_id = ?
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(conversationId, turn.id) as unknown as GenerationRow | undefined
    return {
      receipt: parseJson<StudioReceipt | null>(turn.receipt_json, null),
      generation: generation ? mapGenerationRow(generation) : null,
      input: null,
    }
  }

  getItem(conversationId: string, itemId: string): { item: WorkConversationItem } {
    this.requireStudioConversation(conversationId)
    const row = this.db
      .prepare('SELECT * FROM work_conversation_items WHERE id = ? AND work_conversation_id = ?')
      .get(itemId, conversationId) as unknown as ItemRow | undefined
    if (!row) throw notFound('条目', itemId)
    return { item: mapItem(row) }
  }

  stopGeneration(
    conversationId: string,
    generationId: string,
    body: { reason?: string },
  ): { generation: StudioGeneration; alreadyTerminal: boolean } {
    const conversation = this.requireStudioConversation(conversationId)
    const generation = this.requireGeneration(conversationId, generationId)
    if (isTerminalGeneration(generation.state) || generation.state === 'unknown') {
      return { generation: mapGenerationRow(generation), alreadyTerminal: true }
    }
    if (body.reason !== undefined && body.reason.length > 2000) {
      throw new ApiError(400, 'VALIDATION_ERROR', '停止原因过长。', 'Stop reason is too long.')
    }
    const now = nowIso()
    if (generation.state === 'queued') {
      this.db.transaction(() => {
        this.db
          .prepare(
            `UPDATE studio_generations
             SET state = 'stopped', revision = revision + 1, ended_at = ?, lease_owner = NULL, lease_until = NULL
             WHERE id = ? AND state = 'queued'`,
          )
          .run(now, generationId)
        this.updateAnswerPayload(generation, { state: 'stopped' }, false)
      })
      this.emitItemById(generation.cid, generation.item_id)
      this.emitConversationUpdated(conversation.id)
      return {
        generation: mapGenerationRow(this.requireGeneration(conversationId, generationId)),
        alreadyTerminal: false,
      }
    }
    if (generation.state === 'streaming') {
      this.db
        .prepare(
          `UPDATE studio_generations SET state = 'stopping', revision = revision + 1 WHERE id = ? AND state = 'streaming'`,
        )
        .run(generationId)
      this.worker.abort(generationId)
    }
    return { generation: mapGenerationRow(this.requireGeneration(conversationId, generationId)), alreadyTerminal: false }
  }

  regenerateGeneration(
    conversationId: string,
    generationId: string,
    body: { expectedConversationRevision: number; generationRevision: number },
  ): { generation: StudioGeneration; conversationRevision: number } {
    const row = this.requireStudioConversation(conversationId)
    this.requireWritable(row)
    if (Number(body.expectedConversationRevision) !== Number(row.revision)) {
      throw new ApiError(
        409,
        'VERSION_CONFLICT',
        `会话版本已变化（当前 ${row.revision}）。`,
        'The conversation revision is stale.',
        {
          conversationId,
          expectedRevision: body.expectedConversationRevision,
          currentRevision: Number(row.revision),
        },
      )
    }
    const generation = this.requireGeneration(conversationId, generationId)
    if (Number(body.generationRevision) !== Number(generation.revision)) {
      throw new ApiError(
        409,
        'GENERATION_STALE',
        '生成版本已变化，请刷新后再决定是否重新生成。',
        'The generation revision is stale.',
        {
          generationId,
          expectedRevision: body.generationRevision,
          currentRevision: Number(generation.revision),
        },
      )
    }
    if (generation.state === 'unknown') {
      throw new ApiError(
        409,
        'GENERATION_STALE',
        '生成结果尚不确定，请先核对后再重新生成。',
        'The generation result is unknown; reconcile it before regenerating.',
        { generationId, state: generation.state },
      )
    }
    if (!isTerminalGeneration(generation.state)) {
      throw new ApiError(
        409,
        'ACTION_NOT_READY',
        '当前生成尚未结束，不能重新生成。',
        'The generation is not terminal yet.',
        { generationId, state: generation.state },
      )
    }
    const active = this.activeGenerationFor(conversationId)
    if (active) {
      throw new ApiError(
        409,
        'GENERATION_BUSY',
        '该会话已有正在进行的普通生成。',
        'This conversation already has an active reply generation.',
        { conversationId, activeGenerationId: active.id },
      )
    }
    const latestTurn = this.latestTurnRow(conversationId)
    if (!latestTurn || latestTurn.id !== generation.turn_id) {
      throw new ApiError(
        409,
        'GENERATION_STALE',
        '仅最新一轮的最新终态生成可以重新生成。',
        'Only the latest turn can be regenerated.',
        { generationId },
      )
    }
    const latestGeneration = this.latestGenerationForTurn(conversationId, generation.turn_id)
    if (!latestGeneration || latestGeneration.id !== generation.id) {
      throw new ApiError(
        409,
        'GENERATION_STALE',
        '只能重新生成最新一次生成。',
        'Only the latest generation can be regenerated.',
        { generationId },
      )
    }
    const now = nowIso()
    const newGenerationId = makeId('GEN')
    const answerItem = this.db.transaction(() => {
      const item = this.journal.appendItem(conversationId, {
        kind: 'message',
        sourceType: 'studio_reply',
        sourceId: newGenerationId,
        sourceKey: `studio:generation:${newGenerationId}`,
        authorRef: `target:${latestTurn.target_kind}:${latestTurn.target_id}`,
        body: '',
        payload: {
          turnId: latestTurn.id,
          generationId: newGenerationId,
          retryOf: generationId,
          targetName: targetNameFromTurn(latestTurn),
          state: 'queued',
        },
        emit: false,
      })
      this.db
        .prepare(
          `INSERT INTO studio_generations(
            id, cid, turn_id, item_id, retry_of, state, revision, lease_epoch, created_at
          ) VALUES (?, ?, ?, ?, ?, 'queued', 0, 0, ?)`,
        )
        .run(newGenerationId, conversationId, latestTurn.id, item.id, generationId, now)
      this.db
        .prepare('UPDATE work_conversations SET revision = revision + 1, updated_at = ? WHERE id = ?')
        .run(now, conversationId)
      return item
    })
    this.emitItems(conversationId, [answerItem], true)
    this.emitConversationUpdated(conversationId)
    this.worker.kick()
    const newGeneration = this.requireGeneration(conversationId, newGenerationId)
    const updatedConversation = this.conversationRow(conversationId)
    return {
      generation: mapGenerationRow(newGeneration),
      conversationRevision: Number(updatedConversation.revision),
    }
  }

  reconcileGeneration(
    conversationId: string,
    generationId: string,
    body: { generationRevision: number; note: string },
  ): { generation: StudioGeneration } {
    this.requireStudioConversation(conversationId)
    const generation = this.requireGeneration(conversationId, generationId)
    if (Number(body.generationRevision) !== Number(generation.revision)) {
      throw new ApiError(
        409,
        'VERSION_CONFLICT',
        '生成版本已变化，请刷新后再核对。',
        'The generation revision is stale.',
        { generationId, expectedRevision: body.generationRevision, currentRevision: Number(generation.revision) },
      )
    }
    if (generation.state !== 'unknown') {
      throw new ApiError(
        409,
        'INVALID_STATE_TRANSITION',
        '只有结果未知的生成可以人工核对。',
        'Only unknown generations can be reconciled.',
        { generationId, state: generation.state },
      )
    }
    const now = nowIso()
    this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE studio_generations
           SET state = 'interrupted', revision = revision + 1, ended_at = ?, lease_owner = NULL,
               lease_until = NULL, error_json = ?
           WHERE id = ? AND state = 'unknown'`,
        )
        .run(
          now,
          JSON.stringify({ code: 'RECONCILED', message: body.note, retryable: true }),
          generationId,
        )
      this.updateAnswerPayload(generation, { state: 'interrupted' }, false)
    })
    this.emitItemById(conversationId, generation.item_id)
    return { generation: mapGenerationRow(this.requireGeneration(conversationId, generationId)) }
  }

  decorateProjection(projection: ConversationProjection): ConversationProjection {
    const conversationId = projection.conversation.id
    if (!this.isStudioConversation(conversationId)) return projection
    const studio = this.studioView(conversationId)
    const activeMission = projection.conversation.activeMissionId
    return {
      ...projection,
      ...(!activeMission
        ? {
            phase: 'direct-answer' as const,
            phaseLabel: '直接对话',
            phaseLabelEn: 'Direct answer',
          }
        : {}),
      studio,
      capabilities: {
        ...projection.capabilities,
        canStop: projection.capabilities.canStop || !!studio.activeGeneration,
      },
    }
  }

  decorateList(result: { items: WorkConversationListItem[]; nextCursor: string | null }): {
    items: WorkConversationListItem[]
    nextCursor: string | null
  } {
    return {
      nextCursor: result.nextCursor,
      items: result.items.map((item) => {
        const cid = item.conversation.id
        if (!this.isStudioConversation(cid)) return item
        return { ...item, studio: this.studioSummary(cid) }
      }),
    }
  }

  private studioPlanContext(
    conversationId: string,
    missionId: string | null,
  ): {
    plan: { id: string; version: number; state: string; mission_id: string }
    authorization: {
      id: string
      plan_id: string
      plan_version: number
      digest: string
      scope_json: string
      authorized_at: string
    } | null
    authorizationValid: boolean
  } | null {
    if (!missionId) return null
    const plan = this.db
      .prepare(
        `SELECT id, version, state, mission_id FROM mission_plans
         WHERE mission_id = ? ORDER BY version DESC, created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(missionId) as
      | { id: string; version: number; state: string; mission_id: string }
      | undefined
    if (!plan) return null
    const authorization = this.db
      .prepare(
        `SELECT id, plan_id, plan_version, digest, scope_json, authorized_at
         FROM conversation_plan_authorizations
         WHERE work_conversation_id = ? AND plan_id = ?
         ORDER BY authorized_at DESC, rowid DESC LIMIT 1`,
      )
      .get(conversationId, plan.id) as
      | {
          id: string
          plan_id: string
          plan_version: number
          digest: string
          scope_json: string
          authorized_at: string
        }
      | undefined
    const auth = authorization ?? null
    const authorizationValid =
      !!auth && !['proposed', 'draft', 'superseded', 'canceled', 'returned', 'rejected'].includes(plan.state)
    return { plan, authorization: auth, authorizationValid }
  }

  private studioPendingReasons(
    conversationId: string,
    activeMission: string | null,
    planContext: ReturnType<StudioService['studioPlanContext']>,
  ): StudioView['pendingReasons'] {
    const pendingReasons = new Set<StudioView['pendingReasons'][number]>()
    if (!activeMission) return []
    const plan = planContext?.plan
    const authorized = !!planContext?.authorizationValid
    if (
      plan &&
      !authorized &&
      !['superseded', 'rejected', 'implemented', 'authorized', 'executing', 'done'].includes(plan.state)
    ) {
      pendingReasons.add('authorize')
    }
    const decisions = this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM conversation_cases
         WHERE work_conversation_id = ? AND state IN ('sent', 'answered', 'escalated', 'decided')`,
      )
      .get(conversationId) as { count: number }
    if (Number(decisions.count) > 0) pendingReasons.add('decision')
    const recovery = this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM run_attempts
         WHERE work_conversation_id = ? AND recovery_review_state IN ('unreviewed', 'cleanup_required')`,
      )
      .get(conversationId) as { count: number }
    if (Number(recovery.count) > 0) pendingReasons.add('recovery')
    const delivery = this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM delivery_revisions
         WHERE work_conversation_id = ? AND state = 'pending'`,
      )
      .get(conversationId) as { count: number }
    if (Number(delivery.count) > 0) pendingReasons.add('delivery')
    const failedJobs = this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM conversation_coordinator_jobs
         WHERE work_conversation_id = ? AND state = 'failed'`,
      )
      .get(conversationId) as { count: number }
    if (Number(failedJobs.count) > 0) pendingReasons.add('failure')
    return [...pendingReasons]
  }

  private studioPermissions(
    members: MemberRow[],
    planContext: ReturnType<StudioService['studioPlanContext']>,
  ): StudioView['permissions'] {
    const auth = planContext?.authorizationValid ? planContext.authorization : null
    const readProjects = new Set<string>()
    const writeProjects = new Set<string>()
    if (auth) {
      const scope = parseJson<{ steps?: Array<{ projectId?: unknown; access?: unknown }> }>(
        auth.scope_json,
        {},
      )
      for (const step of Array.isArray(scope.steps) ? scope.steps : []) {
        if (typeof step.projectId !== 'string' || !step.projectId) continue
        if (step.access === 'write') {
          writeProjects.add(step.projectId)
          readProjects.delete(step.projectId)
        } else if (!writeProjects.has(step.projectId)) {
          readProjects.add(step.projectId)
        }
      }
    }
    return members.map((member) => {
      const projectId = member.project_id
      if (auth && writeProjects.has(projectId)) {
        return {
          projectId,
          access: 'write' as const,
          planId: auth.plan_id,
          allowedPaths: [],
          reason: `已授权方案 v${Number(planContext!.plan.version)} 的写入步骤（摘要 ${auth.digest.slice(0, 12)}）；未记录文件级白名单`,
        }
      }
      if (auth && readProjects.has(projectId)) {
        return {
          projectId,
          access: 'read' as const,
          planId: auth.plan_id,
          allowedPaths: [],
          reason: `已授权方案 v${Number(planContext!.plan.version)} 的只读步骤`,
        }
      }
      return {
        projectId,
        access: 'read' as const,
        planId: null,
        allowedPaths: [],
        reason: '只读调查；写入需审阅并授权具体方案',
      }
    })
  }

  private studioPlanScope(
    planContext: ReturnType<StudioService['studioPlanContext']>,
  ): StudioView['planScope'] {
    if (!planContext) return null
    const steps = this.db
      .prepare(
        `SELECT s.id, s.project_id, s.access, COALESCE(r.base_commit, '') AS base_commit
         FROM mission_steps s
         LEFT JOIN runs r ON r.id = s.run_id
         WHERE s.plan_id = ?
         ORDER BY s.order_index ASC, s.rowid ASC`,
      )
      .all(planContext.plan.id) as Array<{
      id: string
      project_id: string
      access: string | null
      base_commit: string | null
    }>
    const contracts = this.db
      .prepare(
        `SELECT id, provider_step_id, consumer_step_id FROM mission_interfaces
         WHERE plan_id = ? ORDER BY id ASC`,
      )
      .all(planContext.plan.id) as Array<{
      id: string
      provider_step_id: string | null
      consumer_step_id: string | null
    }>
    return {
      planId: planContext.plan.id,
      version: Number(planContext.plan.version),
      steps: steps.map((step) => ({
        stepId: step.id,
        projectId: step.project_id,
        baseCommit: step.base_commit ?? '',
        access: step.access === 'read' ? ('read' as const) : ('write' as const),
        allowedPaths: [],
        checkIds: [],
        environment: 'isolated' as const,
        contractIds: contracts
          .filter(
            (contract) =>
              contract.provider_step_id === step.id || contract.consumer_step_id === step.id,
          )
          .map((contract) => contract.id),
      })),
    }
  }

  private studioView(conversationId: string): StudioView {
    const row = this.conversationRow(conversationId)
    const latestTurn = this.latestTurnRow(conversationId)
    const active = this.activeGenerationFor(conversationId)
    const latestGeneration = latestTurn ? this.latestGenerationForTurn(conversationId, latestTurn.id) : undefined
    const members = this.membersFor(conversationId)
    const activeMission = row.active_mission_id
    const planContext = this.studioPlanContext(conversationId, activeMission)
    return {
      protocol: 1,
      activeGeneration: active ? mapGenerationRow(active) : null,
      latestGeneration: latestGeneration ? mapGenerationRow(latestGeneration) : null,
      latestTurnId: latestTurn?.id ?? null,
      canReply: STUDIO_FEATURES.reply && (row.state === 'active' || row.state === 'paused'),
      canTask: STUDIO_FEATURES.task && members.length > 0 && (row.state === 'active' || row.state === 'paused'),
      canAttachProjects: STUDIO_FEATURES.attachProjects && (row.state === 'active' || row.state === 'paused'),
      canRegenerate:
        STUDIO_FEATURES.regenerate &&
        !!latestGeneration &&
        isTerminalGeneration(latestGeneration.state) &&
        !active,
      canStopGeneration: STUDIO_FEATURES.stop && !!active,
      sessionPermission: this.sessionPermissionState(conversationId),
      pendingReasons: this.studioPendingReasons(conversationId, activeMission, planContext),
      boundSpaceVersion: conversationSpaceBinding(this.db, conversationId, row.space_id)?.space_version ?? null,
      checkouts: members.map((member) => conversationCheckoutView(this.db, conversationId, member.project_id)),
      permissions: this.studioPermissions(members, planContext),
      planScope: this.studioPlanScope(planContext),
      group: getStudioGroupView(this.db, conversationId),
    }
  }

  private studioSummary(conversationId: string): StudioConversationSummary {
    const latestTurn = this.latestTurnRow(conversationId)
    const active = this.activeGenerationFor(conversationId)
    const members = this.membersFor(conversationId)
    const row = this.conversationRow(conversationId)
    const planContext = this.studioPlanContext(conversationId, row.active_mission_id)
    return {
      lastTargetName: latestTurn ? targetNameFromTurn(latestTurn) : '',
      lastTargetKind: latestTurn ? (latestTurn.target_kind as StudioTargetKind) : null,
      lastTargetId: latestTurn ? latestTurn.target_id : null,
      lastTargetVersion: latestTurn ? Number(latestTurn.target_version) : null,
      projectCodes: members.map((member) => member.project_code ?? ''),
      activeGenerationId: active?.id ?? null,
      pendingReasons: this.studioPendingReasons(conversationId, row.active_mission_id, planContext),
      group: getStudioGroupSummary(this.db, conversationId),
    }
  }

  private validateStudioAttachments(
    conversationId: string | null,
    attachmentIds: string[],
    model: StudioTarget['models'][number] | undefined,
    body: string,
    target: StudioTarget,
  ): Array<{ id: string; mime: string; sizeBytes: number }> {
    const unique = Array.from(new Set(attachmentIds))
    if (unique.length > STUDIO_LIMITS.attachments) {
      throw new ApiError(
        422,
        'VALIDATION_ERROR',
        `单条输入最多引用 ${STUDIO_LIMITS.attachments} 个附件。`,
        `An input may reference at most ${STUDIO_LIMITS.attachments} attachments.`,
        { maxAttachments: STUDIO_LIMITS.attachments },
      )
    }
    if (!unique.length) {
      if (!body) {
        throw new ApiError(400, 'VALIDATION_ERROR', '消息正文不能为空。', 'Message body is required.')
      }
      return []
    }
    if (!conversationId) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        '新建会话的首条输入不能引用附件；请先创建空会话再上传并发送。',
        'A first input cannot reference attachments; create the conversation first, then upload and send.',
      )
    }
    const rows: Array<{
      id: string
      filename: string
      mime: string
      size_bytes: number
      state: string
      expires_at: string | null
    }> = []
    for (const attachmentId of unique) {
      const row = this.db
        .prepare(
          `SELECT id, filename, mime, size_bytes, state, expires_at FROM attachments
           WHERE id = ? AND work_conversation_id = ? AND state <> 'deleted'`,
        )
        .get(attachmentId, conversationId) as
        | {
            id: string
            filename: string
            mime: string
            size_bytes: number
            state: string
            expires_at: string | null
          }
        | undefined
      if (!row) throw notFound('附件', attachmentId)
      if (row.state !== 'ready') {
        throw new ApiError(409, 'ATTACHMENT_INVALID', `附件 ${attachmentId} 尚未就绪或已被占用。`, `Attachment ${attachmentId} is not ready or is already bound.`, {
          attachmentId,
          state: row.state,
        })
      }
      if (row.expires_at && row.expires_at < nowIso()) {
        throw new ApiError(409, 'ATTACHMENT_INVALID', `附件 ${attachmentId} 已过期。`, `Attachment ${attachmentId} has expired.`, { attachmentId })
      }
      rows.push(row)
    }
    const isOpenCodeGoText = target.kind === 'model' && target.id === OPENCODE_GO_MODEL_ID
    const images = rows.filter((row) => row.mime.toLowerCase().startsWith('image/'))
    if (isOpenCodeGoText) {
      if (images.length) {
        throw new ApiError(
          422,
          'CAPABILITY_UNSUPPORTED',
          `当前模型仅支持小型纯文本/代码附件，不支持图片附件。`,
          `The selected text-only model does not support image attachments.`,
          { target: targetKeyOf(target), mime: images[0]?.mime ?? null },
        )
      }
      let totalBytes = 0
      for (const row of rows) {
        const mime = row.mime.toLowerCase()
        if (isExecutableFilename(row.filename)) {
          throw new ApiError(
            422,
            'ATTACHMENT_INVALID',
            `附件 ${row.filename} 是可执行文件，不能发送给文本模型。`,
            `Executable attachment ${row.filename} cannot be sent to the text-only model.`,
            { attachmentId: row.id, filename: row.filename },
          )
        }
        if (!isTextAttachmentMime(mime)) {
          throw new ApiError(
            422,
            'CAPABILITY_UNSUPPORTED',
            `模型 ${target.name} 仅支持小型纯文本/代码附件，不支持 ${mime}。`,
            `Model ${target.name} only accepts small plain-text/code attachments, not ${mime}.`,
            { attachmentId: row.id, mime },
          )
        }
        if (Number(row.size_bytes) > MAX_INLINE_TEXT_ATTACHMENT_BYTES) {
          throw new ApiError(
            422,
            'CAPABILITY_UNSUPPORTED',
            `文本附件 ${row.filename} 超过单文件 ${MAX_INLINE_TEXT_ATTACHMENT_BYTES} 字节上限。`,
            `Text attachment ${row.filename} exceeds the ${MAX_INLINE_TEXT_ATTACHMENT_BYTES}-byte inline limit.`,
            { attachmentId: row.id, sizeBytes: Number(row.size_bytes), maxBytes: MAX_INLINE_TEXT_ATTACHMENT_BYTES },
          )
        }
        totalBytes += Number(row.size_bytes)
      }
      if (totalBytes > MAX_INLINE_TEXT_TOTAL_BYTES) {
        throw new ApiError(
          422,
          'CAPABILITY_UNSUPPORTED',
          `文本附件总大小超过 ${MAX_INLINE_TEXT_TOTAL_BYTES} 字节上限。`,
          `Text attachments exceed the ${MAX_INLINE_TEXT_TOTAL_BYTES}-byte total inline limit.`,
          { totalBytes, maxTotalBytes: MAX_INLINE_TEXT_TOTAL_BYTES },
        )
      }
    } else {
      if (images.length) {
        if (!STUDIO_FEATURES.visionInput || !model || !model.mimeTypes.length) {
          throw new ApiError(
            422,
            'CAPABILITY_UNSUPPORTED',
            `目标 ${target.name} 不支持图片输入。`,
            `Target ${target.name} does not support image input.`,
            { target: targetKeyOf(target), mimeTypes: model?.mimeTypes ?? [] },
          )
        }
        for (const image of images) {
          if (!model.mimeTypes.includes(image.mime.toLowerCase())) {
            throw new ApiError(422, 'CAPABILITY_UNSUPPORTED', `模型 ${model.name} 不支持 ${image.mime} 图片。`, `Model ${model.name} does not support ${image.mime}.`, {
              mime: image.mime,
              supportedMimeTypes: model.mimeTypes,
            })
          }
          if (model.maxBytes > 0 && Number(image.size_bytes) > model.maxBytes) {
            throw new ApiError(422, 'CAPABILITY_UNSUPPORTED', `图片超过 ${model.maxBytes} 字节上限。`, `Image exceeds ${model.maxBytes} bytes.`, {
              attachmentId: image.id,
              sizeBytes: Number(image.size_bytes),
              maxBytes: model.maxBytes,
            })
          }
        }
      }
      let totalTextBytes = 0
      for (const row of rows) {
        const mime = row.mime.toLowerCase()
        if (mime.startsWith('image/')) continue
        if (isExecutableFilename(row.filename)) {
          throw new ApiError(
            422,
            'ATTACHMENT_INVALID',
            `附件 ${row.filename} 是可执行文件，不能发送给文本模型。`,
            `Executable attachment ${row.filename} cannot be sent as text.`,
            { attachmentId: row.id, filename: row.filename },
          )
        }
        if (!isTextAttachmentMime(mime)) {
          throw new ApiError(
            422,
            'CAPABILITY_UNSUPPORTED',
            `当前模型不支持 ${mime || 'unknown'} 附件；仅支持受支持的文本/代码附件或图片附件。`,
            `Unsupported attachment MIME type ${mime || 'unknown'}; only supported text/code or image attachments are accepted.`,
            { attachmentId: row.id, mime },
          )
        }
        if (Number(row.size_bytes) > MAX_INLINE_TEXT_ATTACHMENT_BYTES) {
          throw new ApiError(
            422,
            'CAPABILITY_UNSUPPORTED',
            `文本附件 ${row.filename} 超过单文件 ${MAX_INLINE_TEXT_ATTACHMENT_BYTES} 字节上限。`,
            `Text attachment ${row.filename} exceeds the ${MAX_INLINE_TEXT_ATTACHMENT_BYTES}-byte inline limit.`,
            { attachmentId: row.id, sizeBytes: Number(row.size_bytes), maxBytes: MAX_INLINE_TEXT_ATTACHMENT_BYTES },
          )
        }
        totalTextBytes += Number(row.size_bytes)
      }
      if (totalTextBytes > MAX_INLINE_TEXT_TOTAL_BYTES) {
        throw new ApiError(
          422,
          'CAPABILITY_UNSUPPORTED',
          `文本附件总大小超过 ${MAX_INLINE_TEXT_TOTAL_BYTES} 字节上限。`,
          `Text attachments exceed the ${MAX_INLINE_TEXT_TOTAL_BYTES}-byte total inline limit.`,
          { totalBytes: totalTextBytes, maxTotalBytes: MAX_INLINE_TEXT_TOTAL_BYTES },
        )
      }
    }
    const textAttachments = rows.filter((row) => isTextAttachmentMime(row.mime))
    if (!body && !images.length && !textAttachments.length) {
      throw new ApiError(400, 'VALIDATION_ERROR', '纯图回复至少需要一张就绪图片。', 'A body-less reply requires at least one ready image.')
    }
    return rows.map((row) => ({ id: row.id, mime: row.mime, sizeBytes: Number(row.size_bytes) }))
  }

  private normalizeInput(
    input: StudioInput,
    conversationId: string | null,
    initialProjectIds: string[] = [],
    initialSessionPermission?: StudioSessionPermissionMode,
  ): NormalizedInput {
    if (input.route !== 'reply') {
      throw new ApiError(
        422,
        'ROUTE_UNSUPPORTED',
        '当前阶段仅开放普通回复（reply）路线。',
        'Only the reply route is enabled in this milestone.',
        { allowedRoutes: ['reply'], route: input.route },
      )
    }
    if (input.timing && input.timing !== 'auto') {
      throw new ApiError(
        422,
        'ROUTE_UNSUPPORTED',
        '普通回复只支持自动时机。',
        'Reply inputs only support timing=auto.',
        { allowedTiming: ['auto'] },
      )
    }
    if (input.targetAttemptId) {
      throw new ApiError(400, 'VALIDATION_ERROR', '普通回复不能携带 targetAttemptId。', 'A reply input cannot carry targetAttemptId.')
    }
    const intent = input.intent ?? 'ask'
    if (intent !== 'ask' && intent !== 'plan') {
      throw new ApiError(
        422,
        'ROUTE_UNSUPPORTED',
        '普通回复只接受 ask 或 plan 意图。',
        'Reply inputs only accept ask or plan intent.',
        { allowedIntents: ['ask', 'plan'], intent },
      )
    }
    const projectIds = Array.from(
      new Set((input.projectIds ?? []).map((id) => id.trim()).filter(Boolean)),
    )
    if (projectIds.length > STUDIO_LIMITS.projects) {
      throw new ApiError(
        422,
        'VALIDATION_ERROR',
        `本轮最多选择 ${STUDIO_LIMITS.projects} 个项目。`,
        `A turn may select at most ${STUDIO_LIMITS.projects} projects.`,
        { maxProjects: STUDIO_LIMITS.projects, projectIds },
      )
    }
    if (projectIds.length > 0) {
      const allowed = conversationId
        ? new Set(this.membersFor(conversationId).map((member) => member.project_id))
        : new Set(initialProjectIds)
      const invalidProjectIds = projectIds.filter((projectId) => !allowed.has(projectId))
      if (invalidProjectIds.length > 0) {
        throw new ApiError(
          422,
          'TARGET_SCOPE_MISMATCH',
          '所选项目不属于当前会话，请先为会话添加项目。',
          'Selected projects are not linked to this conversation.',
          { invalidProjectIds, projectIds },
        )
      }
    }
    if ((input.refs?.length ?? 0) > 0) {
      if (!conversationId) {
        throw new ApiError(
          400,
          'VALIDATION_ERROR',
          '新建会话的首条输入不能引用已有记录；请先创建空会话再发送引用。',
          'A first input cannot reference existing records; create the conversation first.',
        )
      }
      this.mapStudioRefs(input.refs ?? [], conversationId, [])
    }
    if ((input.skillBindings?.length ?? 0) > 0 && conversationId) {
      validateSkillBindings(this.db, conversationId, input.skillBindings)
    }
    const target = requireTarget(this.db, input.target, conversationId ?? undefined)
    if (!target.routes.includes('reply')) {
      throw new ApiError(
        422,
        'ROUTE_UNSUPPORTED',
        `目标 ${target.name} 目前不支持普通回复。`,
        `Target ${target.name} does not support reply.`,
        { target: targetKeyOf(target), allowedRoutes: target.routes },
      )
    }
    const modelId = target.kind === 'model' || target.kind === 'team'
      ? (target.kind === 'model' ? target.id : null)
      : (input.target.modelId ?? target.defaultModelId)
    if (target.kind === 'model') {
      if (input.target.id !== target.id || input.target.modelId) {
        throw new ApiError(400, 'VALIDATION_ERROR', '模型目标的 modelId 由目标自身决定。', 'Model targets use their own modelId.')
      }
    }
    const model = modelId ? target.models.find((item) => item.id === modelId) : undefined
    if (target.kind !== 'team') {
      if (!modelId) {
        throw new ApiError(
          422,
          'MODEL_UNAVAILABLE',
          `目标 ${target.name} 没有可用模型，请先配置默认模型。`,
          `Target ${target.name} has no usable model; configure a default model first.`,
          { target: targetKeyOf(target), reason: 'model_missing' },
        )
      }
      if (!model) {
        throw new ApiError(
          422,
          'TARGET_SCOPE_MISMATCH',
          `目标 ${target.name} 不支持所选模型。`,
          `Target ${target.name} does not support the selected model.`,
          { modelId },
        )
      }
      this.assertModelUsable(modelId, target.name)
    }
    if (input.reasoningEffort && input.reasoningEffort !== 'auto') {
      const allowed = model?.reasoningOptions ?? target.reasoningOptions ?? []
      if (!STUDIO_FEATURES.turnReasoning || !allowed.includes(input.reasoningEffort)) {
        throw new ApiError(
          422,
          'CAPABILITY_UNSUPPORTED',
          `目标 ${target.name} 不支持推理强度 ${input.reasoningEffort}。`,
          `Target ${target.name} does not support reasoning effort ${input.reasoningEffort}.`,
          { reasoningEffort: input.reasoningEffort, allowed },
        )
      }
    }
    const body = input.body.trim()
    if (body.length > 40_000) {
      throw new ApiError(400, 'VALIDATION_ERROR', '消息正文最多 40000 字符。', 'Message body may contain at most 40000 characters.')
    }
    const attachments = this.validateStudioAttachments(
      conversationId,
      input.attachmentIds ?? [],
      model,
      body,
      target,
    )
    const context = (input.context ?? { mode: 'thread' }) as Record<string, unknown>
    if (
      context.mode === 'anchor' &&
      (typeof context.itemId !== 'string' || typeof context.itemRevision !== 'number')
    ) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        'anchor 上下文必须包含 itemId 和 itemRevision。',
        'anchor context requires itemId and itemRevision.',
      )
    }
    const cleanInput: StudioInput = {
      ...input,
      body,
      projectIds,
      intent,
      context: context as unknown as StudioInput['context'],
    }
    const targetSnapshot = {
      kind: target.kind,
      id: target.id,
      version: target.version,
      name: target.name,
      harness: target.harness,
      routes: target.routes,
      modelId: target.kind === 'team' ? null : modelId,
      modelVersion: target.kind === 'team' ? null : (model?.version ?? null),
      reasoningEffort: input.reasoningEffort ?? null,
      models: target.models,
      permission: target.permission ?? null,
      launchConfigApplied: target.launchConfigApplied ?? false,
      displayOnlyFields: target.displayOnlyFields ?? [],
      projectIds,
      body: cleanInput.body,
      attachmentIds: attachments.map((attachment) => attachment.id),
      sessionPermission: conversationId
        ? getStudioSessionPermission(this.db, conversationId).mode
        : (initialSessionPermission ?? getStudioDefaultSessionPermission(this.db).mode),
    }
    return {
      input: cleanInput,
      target,
      selectedTarget: input.target,
      modelId: target.kind === 'team' ? null : modelId,
      modelVersion: target.kind === 'team' ? null : (model?.version ?? null),
      intent,
      context,
      digest: sha256(JSON.stringify({ ...cleanInput, clientId: input.clientId })),
      targetSnapshot,
    }
  }

  private createReplyTurnInTx(
    conversationId: string,
    normalized: NormalizedInput,
    now: string,
  ): PreparedTurn {
    const turnId = makeId('TURN')
    const generationId = makeId('GEN')
    const targetKey = targetKeyOf(normalized.target)
    const userItem = this.journal.appendItem(conversationId, {
      kind: 'message',
      sourceType: 'studio_user',
      sourceId: turnId,
      sourceKey: `studio:turn:${turnId}`,
      authorRef: 'user:local',
      body: normalized.input.body,
      payload: {
        turnId,
        clientId: normalized.input.clientId,
        route: 'reply',
        intent: normalized.intent,
        target: targetKey,
        targetName: normalized.target.name,
        modelId: normalized.modelId,
        projectIds: normalized.input.projectIds ?? [],
        context: normalized.context,
        refs: normalized.input.refs ?? [],
        attachmentIds: normalized.input.attachmentIds ?? [],
      },
      emit: false,
    })
    for (const attachmentId of normalized.input.attachmentIds ?? []) {
      const bound = this.db
        .prepare(
          `UPDATE attachments SET item_id = ?, state = 'attached', updated_at = ?
           WHERE id = ? AND work_conversation_id = ? AND state = 'ready'`,
        )
        .run(userItem.id, now, attachmentId, conversationId)
      if (Number(bound.changes) !== 1) {
        throw new ApiError(409, 'ATTACHMENT_INVALID', `附件 ${attachmentId} 不再就绪。`, `Attachment ${attachmentId} is no longer ready.`, {
          attachmentId,
        })
      }
    }
    const answerItem = this.journal.appendItem(conversationId, {
      kind: 'message',
      sourceType: 'studio_reply',
      sourceId: generationId,
      sourceKey: `studio:generation:${generationId}`,
      authorRef: `target:${targetKey.kind}:${targetKey.id}`,
      body: '',
      payload: {
        turnId,
        generationId,
        targetName: normalized.target.name,
        modelId: normalized.modelId,
        state: 'queued',
      },
      emit: false,
    })
    this.db
      .prepare(
        `UPDATE work_conversations SET revision = revision + 1, updated_at = ? WHERE id = ?`,
      )
      .run(now, conversationId)
    const conversation = this.conversationRow(conversationId)
    const receipt: StudioReplyReceipt = {
      conversationId,
      conversationRevision: Number(conversation.revision),
      clientId: normalized.input.clientId,
      turnId,
      userItemId: userItem.id,
      userSeq: userItem.seq,
      target: targetKey,
      projectIds: normalized.input.projectIds ?? [],
      modelId: normalized.modelId,
      modelVersion: normalized.modelVersion,
      harness: normalized.target.harness,
      reasoningEffort: normalized.input.reasoningEffort ?? null,
      intent: normalized.intent,
      acceptedAt: now,
      route: 'reply',
      generationId,
      state: 'queued',
      effectiveTiming: 'immediate',
    }
    this.db
      .prepare(
        `INSERT INTO studio_turns(
          id, cid, client_id, request_digest, route, intent, user_item_id, input_id,
          target_kind, target_id, target_version, target_snapshot_json, context_json,
          refs_json, receipt_json, created_at
        ) VALUES (?, ?, ?, ?, 'reply', ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        turnId,
        conversationId,
        normalized.input.clientId,
        normalized.digest,
        normalized.intent,
        userItem.id,
        targetKey.kind,
        targetKey.id,
        targetKey.version,
        JSON.stringify(normalized.targetSnapshot),
        JSON.stringify(normalized.context),
        JSON.stringify(normalized.input.refs ?? []),
        JSON.stringify(receipt),
        now,
      )
    this.db
      .prepare(
        `INSERT INTO studio_generations(
          id, cid, turn_id, item_id, retry_of, state, revision, lease_epoch, created_at
        ) VALUES (?, ?, ?, ?, NULL, 'queued', 0, 0, ?)`,
      )
      .run(generationId, conversationId, turnId, answerItem.id, now)
    return { turnId, generationId, userItem, answerItem, receipt }
  }

  private updateAnswerPayload(
    generation: GenerationRow,
    payload: Record<string, unknown>,
    emit = true,
  ): void {
    this.journal.appendItem(generation.cid, {
      kind: 'message',
      sourceType: 'studio_reply',
      sourceId: generation.id,
      sourceKey: `studio:generation:${generation.id}`,
      payload: { ...payload, generationId: generation.id },
      emit,
    })
  }

  private emitItems(conversationId: string, items: WorkConversationItem[], includeConversation = false): void {
    for (const item of items) {
      this.events.emit('item.updated', { conversationId, item }, { conversationId })
    }
    if (includeConversation) this.emitConversationUpdated(conversationId)
  }

  private emitItemById(conversationId: string, itemId: string): void {
    const row = this.db
      .prepare('SELECT * FROM work_conversation_items WHERE id = ? AND work_conversation_id = ?')
      .get(itemId, conversationId) as unknown as ItemRow | undefined
    if (!row) return
    this.events.emit('item.updated', { conversationId, item: mapItem(row) }, { conversationId })
  }

  private emitConversationUpdated(conversationId: string): void {
    const row = this.conversationRow(conversationId)
    this.events.emit('conversation.updated', { conversation: mapConversation(row) }, { conversationId })
  }

  private requireProjectBrief(projectId: string): ProjectBrief {
    const row = this.db
      .prepare('SELECT id, code, name, allowed_harnesses_json, default_agent_id FROM projects WHERE id = ?')
      .get(projectId) as
      | {
          id: string
          code: string
          name: string
          allowed_harnesses_json: string
          default_agent_id: string | null
        }
      | undefined
    if (!row) throw notFound('项目', projectId)
    return {
      id: row.id,
      code: row.code,
      name: row.name,
      allowedHarnesses: parseJson<string[]>(row.allowed_harnesses_json, []),
      defaultAgentId: row.default_agent_id ?? null,
    }
  }

  private replaceTurnProjects(
    turnId: string,
    projectIds: string[],
    memberIds: Record<string, string | null>,
  ): void {
    this.db.prepare('DELETE FROM studio_turn_projects WHERE turn_id = ?').run(turnId)
    projectIds.forEach((projectId, position) => {
      this.db
        .prepare(
          'INSERT INTO studio_turn_projects(turn_id, project_id, position, member_id) VALUES (?, ?, ?, ?)',
        )
        .run(turnId, projectId, position, memberIds[projectId] ?? null)
    })
  }

  private mapStudioRefs(refs: StudioRef[], conversationId: string, projectIds: string[]): ContextRef[] {
    const members = new Map(this.membersFor(conversationId).map((member) => [member.project_id, member]))
    const mapped: ContextRef[] = []
    for (const raw of refs) {
      const ref = raw as Record<string, unknown>
      const kind = ref.kind
      if (kind === 'mention') continue
      if (kind === 'tool-excerpt') {
        throw new ApiError(422, 'STUDIO_FEATURE_DISABLED', '工具摘录引用尚未开放。', 'Tool excerpt references are not enabled yet.', {
          feature: 'evidence',
          operation: 'refs',
        })
      }
      if (kind === 'project') {
        const projectId = requireStringField(ref.projectId, 'projectId')
        if (!members.has(projectId)) {
          throw new ApiError(422, 'TARGET_SCOPE_MISMATCH', `项目 ${projectId} 不属于当前会话。`, `Project ${projectId} is not linked to this conversation.`, { projectId })
        }
        mapped.push({ kind: 'project', projectId })
        continue
      }
      if (kind === 'conversation') {
        const conversationRef = requireStringField(ref.conversationId, 'conversationId')
        if (conversationRef !== conversationId) {
          throw new ApiError(400, 'VALIDATION_ERROR', '只能引用当前会话。', 'Only the current conversation may be referenced.')
        }
        mapped.push({ kind: 'conversation', conversationId })
        continue
      }
      if (kind === 'record') {
        mapped.push({
          kind: 'record',
          conversationId,
          seq: requireNonNegativeInt(ref.seq, 'seq'),
          ...(typeof ref.itemId === 'string' ? { label: ref.itemId } : {}),
        })
        continue
      }
      if (kind === 'node') {
        mapped.push({
          kind: 'record',
          conversationId,
          nodeId: requireStringField(ref.nodeId, 'nodeId'),
        })
        continue
      }
      if (kind === 'file') {
        const projectId = requireStringField(ref.projectId, 'projectId')
        if (!members.has(projectId)) {
          throw new ApiError(422, 'TARGET_SCOPE_MISMATCH', `项目 ${projectId} 不属于当前会话。`, `Project ${projectId} is not linked to this conversation.`, { projectId })
        }
        mapped.push({
          kind: 'file',
          projectId,
          path: requireStringField(ref.path, 'path'),
          commit: requireStringField(ref.commit, 'commit'),
          startLine: requirePositiveInt(ref.startLine, 'startLine'),
          endLine: requirePositiveInt(ref.endLine, 'endLine'),
        })
        continue
      }
      if (kind === 'diff-line') {
        const projectId = requireStringField(ref.projectId, 'projectId')
        if (!members.has(projectId)) {
          throw new ApiError(422, 'TARGET_SCOPE_MISMATCH', `项目 ${projectId} 不属于当前会话。`, `Project ${projectId} is not linked to this conversation.`, { projectId })
        }
        mapped.push({
          kind: 'diff-line',
          projectId,
          path: requireStringField(ref.path, 'path'),
          commit: requireStringField(ref.commit, 'commit'),
          baseCommit: requireStringField(ref.baseCommit, 'baseCommit'),
          patchHash: requireStringField(ref.patchHash, 'patchHash'),
          startLine: requirePositiveInt(ref.startLine, 'startLine'),
          endLine: requirePositiveInt(ref.endLine, 'endLine'),
          attemptId: requireStringField(ref.attemptId, 'attemptId'),
        })
        continue
      }
      throw new ApiError(400, 'VALIDATION_ERROR', `未知的引用类型：${String(kind)}`, `Unknown reference kind: ${String(kind)}.`)
    }
    return mapped
  }

  private assertModelUsable(modelId: string, targetName: string): void {
    const row = this.db
      .prepare(
        'SELECT enabled FROM studio_models WHERE id = ? ORDER BY version DESC LIMIT 1',
      )
      .get(modelId) as { enabled: number } | undefined
    if (!row || !Number(row.enabled)) {
      throw new ApiError(
        422,
        'MODEL_UNAVAILABLE',
        `目标 ${targetName} 的模型 ${modelId} 不存在或已停用，不能提交。`,
        `Model ${modelId} for target ${targetName} is missing or disabled and cannot accept input.`,
        { modelId, reason: row ? 'model_disabled' : 'model_missing' },
      )
    }
    if (modelId === OPENCODE_GO_MODEL_ID && !isOpencodeCliInstalled()) {
      throw new ApiError(
        422,
        'MODEL_UNAVAILABLE',
        `未检测到本机 OpenCode CLI，模型 ${modelId} 暂不可用。`,
        `The local OpenCode CLI was not detected; model ${modelId} is unavailable.`,
        { modelId, reason: 'opencode_cli_missing' },
      )
    }
  }

  private normalizeTaskInput(input: StudioInput, conversationId: string): NormalizedTaskInput {
    const body = input.body.trim()
    if (!body || body.length > 40_000) {
      throw new ApiError(400, 'VALIDATION_ERROR', '消息正文长度为 1–40000 字符。', 'Message body must contain 1–40000 characters.')
    }
    const target = requireTarget(this.db, input.target, conversationId)
    if (!target.routes.includes('task')) {
      throw new ApiError(422, 'ROUTE_UNSUPPORTED', `目标 ${target.name} 不支持工程任务路线。`, `Target ${target.name} does not support task route.`, {
        target: targetKeyOf(target),
        allowedRoutes: target.routes,
      })
    }
    const intent = input.intent ?? 'auto'
    if (intent === 'ask') {
      throw new ApiError(
        422,
        'EVIDENCE_ONLY_UNSUPPORTED',
        '当前阶段的工程 ask 尚不能强制无工具证据隔离，请改用 inspect 调查或普通证据回复。',
        'Engineering ask cannot enforce evidence-only isolation in this milestone; use inspect or a reply input.',
        { intent },
      )
    }
    if (intent !== 'auto' && intent !== 'inspect' && intent !== 'plan') {
      throw new ApiError(422, 'ROUTE_UNSUPPORTED', '任务意图只支持 auto、inspect 或 plan。', 'Task intent supports auto, inspect or plan only.', {
        intent,
        allowedIntents: ['auto', 'inspect', 'plan'],
      })
    }
    const requestedAction: RequestedAction =
      intent === 'inspect' ? 'investigate' : intent === 'plan' ? 'plan' : 'modify'
    const projectIds = Array.from(new Set((input.projectIds ?? []).map((id) => id.trim()).filter(Boolean)))
    if (!projectIds.length || projectIds.length > 20) {
      throw new ApiError(422, 'TARGET_SCOPE_MISMATCH', '工程任务必须指定 1–20 个本轮项目。', 'A task input requires 1–20 project scopes.', {
        projectIds,
      })
    }
    const members = new Map(this.membersFor(conversationId).map((member) => [member.project_id, member]))
    const missing = projectIds.filter((id) => !members.has(id))
    if (missing.length) {
      throw new ApiError(422, 'TARGET_SCOPE_MISMATCH', '所选项目不属于当前会话，请先添加项目。', 'Selected projects are not linked to this conversation.', {
        invalidProjectIds: missing,
      })
    }
    if (input.reasoningEffort && input.reasoningEffort !== 'auto') {
      const taskModelId = target.kind === 'team' ? null : (input.target.modelId ?? target.defaultModelId)
      const taskModel = taskModelId ? target.models.find((item) => item.id === taskModelId) : undefined
      const reasoningOptions = taskModel?.reasoningOptions ?? target.reasoningOptions ?? []
      if (!STUDIO_FEATURES.turnReasoning || !reasoningOptions.includes(input.reasoningEffort)) {
        throw new ApiError(
          422,
          'CAPABILITY_UNSUPPORTED',
          `目标 ${target.name} 不支持推理强度 ${input.reasoningEffort}。`,
          `Target ${target.name} does not support reasoning effort ${input.reasoningEffort}.`,
          { reasoningEffort: input.reasoningEffort, allowed: reasoningOptions },
        )
      }
    }
    if ((input.skillBindings?.length ?? 0) > 0) {
      validateSkillBindings(this.db, conversationId, input.skillBindings)
    }
    let recipient: ConversationRecipient
    const memberIds: Record<string, string | null> = {}
    for (const projectId of projectIds) memberIds[projectId] = members.get(projectId)?.id ?? null
    if (target.kind === 'team') {
      if (projectIds.length < 2) {
        throw new ApiError(422, 'TARGET_SCOPE_MISMATCH', 'Matrix 工程任务至少需要两个项目。', 'Matrix tasks require at least two projects.', {
          projectIds,
        })
      }
      if (input.timing === 'steer') {
        throw new ApiError(422, 'ROUTE_UNSUPPORTED', '不能直接向协调员 steer，请选择具体成员。', 'Cannot steer the coordinator directly; target a specific member.')
      }
      recipient = { mode: 'coordinator' }
    } else if (target.kind === 'agent' || target.kind === 'engine') {
      if (projectIds.length !== 1) {
        throw new ApiError(422, 'TARGET_SCOPE_MISMATCH', 'Agent 或引擎任务只能指定一个项目。', 'Agent or engine tasks accept exactly one project.', {
          projectIds,
        })
      }
      const projectId = projectIds[0]!
      const member = members.get(projectId)!
      const assignedTarget =
        member.target_kind && member.target_id
          ? {
              kind: member.target_kind,
              id: member.target_id,
              version: Number(member.target_version ?? 1),
            }
          : null
      if (
        assignedTarget &&
        (assignedTarget.kind !== target.kind || assignedTarget.id !== target.id)
      ) {
        throw new ApiError(
          422,
          'TARGET_SCOPE_MISMATCH',
          `项目 ${projectId} 已指定由 ${member.display_name}（${assignedTarget.kind}）负责，不能改交给 ${target.name}。`,
          `Project ${projectId} is assigned to ${member.display_name} (${assignedTarget.kind}), not ${target.name}.`,
          {
            projectId,
            target: targetKeyOf(target),
            memberId: member.id,
            assignedTarget,
          },
        )
      }
      if (
        !assignedTarget &&
        target.kind === 'agent' &&
        member.custom_agent_id &&
        member.custom_agent_id !== target.id
      ) {
        throw new ApiError(
          422,
          'TARGET_SCOPE_MISMATCH',
          `项目 ${projectId} 当前绑定的成员不是目标智能体 ${target.name}。`,
          `Project ${projectId} is not bound to agent ${target.name}.`,
          { projectId, target: targetKeyOf(target), memberId: member.id },
        )
      }
      const project = this.requireProjectBrief(projectId)
      if (!target.harness) {
        throw new ApiError(
          422,
          'TARGET_SCOPE_MISMATCH',
          `目标 ${target.name} 未声明 harness，不能执行工程任务。`,
          `Target ${target.name} has no harness and cannot run engineering tasks.`,
          { projectId, target: targetKeyOf(target) },
        )
      }
      if (!project.allowedHarnesses.includes(target.harness)) {
        throw new ApiError(
          422,
          'TARGET_SCOPE_MISMATCH',
          `项目 ${project.code} 不允许使用引擎 ${target.harness}。`,
          `Project ${project.code} does not allow engine ${target.harness}.`,
          { projectId, harness: target.harness, allowedHarnesses: project.allowedHarnesses },
        )
      }
      if (this.deps.config && !this.deps.config.harness(target.harness).enabled) {
        throw new ApiError(
          422,
          'CAPABILITY_UNSUPPORTED',
          `引擎 ${target.harness} 已在平台配置中禁用。`,
          `Engine ${target.harness} is disabled in the platform configuration.`,
          { projectId, harness: target.harness, reason: 'harness_disabled' },
        )
      }
      recipient = { mode: 'member', memberId: member.id }
    } else {
      throw new ApiError(
        422,
        'ROUTE_UNSUPPORTED',
        `目标 ${target.name} 不能执行工程任务。`,
        `Target ${target.name} cannot run engineering tasks.`,
        { target: targetKeyOf(target), allowedRoutes: target.routes },
      )
    }
    const timing: RequestedTiming = input.timing ?? 'auto'
    if (timing === 'steer' && !input.targetAttemptId) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'steer 时机必须提供 targetAttemptId。', 'Steer timing requires targetAttemptId.')
    }
    if (timing !== 'steer' && input.targetAttemptId) {
      throw new ApiError(400, 'VALIDATION_ERROR', '只有 steer 时机可以携带 targetAttemptId。', 'Only steer timing may carry targetAttemptId.')
    }
    const context = (input.context ?? { mode: 'thread' }) as Record<string, unknown>
    if (
      context.mode === 'anchor' &&
      (typeof context.itemId !== 'string' || typeof context.itemRevision !== 'number')
    ) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'anchor 上下文必须包含 itemId 和 itemRevision。', 'anchor context requires itemId and itemRevision.')
    }
    const contextRefs = this.mapStudioRefs(input.refs ?? [], conversationId, projectIds)
    const modelId = target.kind === 'team' ? null : (input.target.modelId ?? target.defaultModelId)
    const model = modelId ? target.models.find((item) => item.id === modelId) : undefined
    if (target.kind !== 'team') {
      if (!modelId && target.kind !== 'engine') {
        throw new ApiError(
          422,
          'MODEL_UNAVAILABLE',
          `目标 ${target.name} 没有可用模型，请先配置默认模型。`,
          `Target ${target.name} has no usable model; configure a default model first.`,
          { target: targetKeyOf(target), reason: 'model_missing' },
        )
      }
      if (!model && (target.kind !== 'engine' || target.models.length > 0)) {
        throw new ApiError(422, 'TARGET_SCOPE_MISMATCH', `目标 ${target.name} 不支持模型 ${modelId}。`, `Target ${target.name} does not support the selected model.`, {
          modelId,
        })
      }
      const kindName: string = target.kind
      if (modelId && (kindName === 'agent' || kindName === 'bot' || kindName === 'model')) {
        this.assertModelUsable(modelId, target.name)
      }
    }
    const targetSnapshot = {
      kind: target.kind,
      id: target.id,
      version: target.version,
      name: target.name,
      harness: target.harness,
      routes: target.routes,
      modelId,
      modelVersion: model?.version ?? null,
      reasoningEffort: input.reasoningEffort ?? null,
      models: target.models,
      permission: target.permission ?? null,
      launchConfigApplied: target.launchConfigApplied ?? false,
      displayOnlyFields: target.displayOnlyFields ?? [],
      recipient,
      projectIds,
      memberIds,
      body,
      intent,
      context,
      sessionPermission: conversationId
        ? getStudioSessionPermission(this.db, conversationId).mode
        : getStudioDefaultSessionPermission(this.db).mode,
    }
    const cleanInput: StudioInput = { ...input, body, projectIds, intent, context: context as unknown as StudioInput['context'] }
    return {
      input: cleanInput,
      target,
      projectIds,
      memberIds,
      recipient,
      requestedAction,
      timing,
      ...(input.targetAttemptId ? { targetAttemptId: input.targetAttemptId } : {}),
      intent,
      modelId,
      modelVersion: model?.version ?? null,
      context,
      contextRefs,
      digest: sha256(
        JSON.stringify({
          ...cleanInput,
          refs: input.refs ?? [],
          skillBindings: input.skillBindings ?? [],
        }),
      ),
      targetSnapshot,
    }
  }

  private requireStudioConversation(conversationId: string): ConversationRow {
    const row = this.conversationRow(conversationId)
    if (!this.isStudioConversation(conversationId)) {
      throw new ApiError(
        409,
        'CONVERSATION_MODE_MISMATCH',
        '该会话是旧版 V5 会话，不能通过 Studio 写接口操作。',
        'This is a legacy V5 conversation; Studio write endpoints cannot operate on it.',
        { conversationId },
      )
    }
    return row
  }

  private requireWritable(row: ConversationRow): void {
    if (row.state === 'active' || row.state === 'paused') return
    throw new ApiError(
      409,
      'CONVERSATION_READ_ONLY',
      '会话已取消或归档，只读。',
      'The conversation is read-only.',
      { conversationId: row.id, state: row.state },
    )
  }

  private conversationRow(conversationId: string): ConversationRow {
    const row = this.db
      .prepare('SELECT * FROM work_conversations WHERE id = ?')
      .get(conversationId) as unknown as ConversationRow | undefined
    if (!row) throw notFound('会话', conversationId)
    return row
  }

  private membersFor(conversationId: string): MemberRow[] {
    return this.db
      .prepare(
        `SELECT member.*, project.code AS project_code, project.name AS project_name
         FROM work_conversation_members member
         JOIN projects project ON project.id = member.project_id
         WHERE member.work_conversation_id = ? ORDER BY member.created_at ASC, member.rowid ASC`,
      )
      .all(conversationId) as unknown as MemberRow[]
  }

  private activeGenerationFor(conversationId: string): GenerationRow | undefined {
    return this.db
      .prepare(
        `SELECT * FROM studio_generations WHERE cid = ? AND state IN ('queued','streaming','stopping')
         ORDER BY created_at ASC, rowid ASC LIMIT 1`,
      )
      .get(conversationId) as unknown as GenerationRow | undefined
  }

  private latestTurnRow(conversationId: string): TurnRow | undefined {
    return this.db
      .prepare('SELECT * FROM studio_turns WHERE cid = ? ORDER BY created_at DESC, rowid DESC LIMIT 1')
      .get(conversationId) as unknown as TurnRow | undefined
  }

  private latestGenerationForTurn(conversationId: string, turnId: string): GenerationRow | undefined {
    return this.db
      .prepare(
        `SELECT * FROM studio_generations WHERE cid = ? AND turn_id = ?
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(conversationId, turnId) as unknown as GenerationRow | undefined
  }

  private requireGeneration(conversationId: string, generationId: string): GenerationRow {
    const row = this.db
      .prepare('SELECT * FROM studio_generations WHERE id = ? AND cid = ?')
      .get(generationId, conversationId) as unknown as GenerationRow | undefined
    if (!row) throw notFound('生成', generationId)
    return row
  }
}

function cleanTitle(value: string, maxChars: number): string {
  const firstLine = value.split(/\r?\n/)[0] ?? ''
  const normalized = firstLine.replace(/\s+/g, ' ').trim() || '新会话'
  if (normalized.length <= maxChars) return normalized
  return `${normalized.slice(0, maxChars)}…`
}

function isTerminalGeneration(state: GenerationRow['state']): boolean {
  return (TERMINAL_GENERATION_STATES as readonly string[]).includes(state)
}

function targetNameFromTurn(turn: TurnRow): string {
  const snapshot = parseJson<{ name?: string }>(turn.target_snapshot_json, {})
  return snapshot.name ?? turn.target_id
}

function requireStringField(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new ApiError(400, 'VALIDATION_ERROR', `引用字段 ${field} 必须是非空字符串。`, `Reference field ${field} must be a non-empty string.`)
  }
  return value.trim()
}

function requirePositiveInt(value: unknown, field: string): number {
  const number = Number(value)
  if (!Number.isInteger(number) || number <= 0) {
    throw new ApiError(400, 'VALIDATION_ERROR', `引用字段 ${field} 必须是正整数。`, `Reference field ${field} must be a positive integer.`)
  }
  return number
}

function requireNonNegativeInt(value: unknown, field: string): number {
  const number = Number(value)
  if (!Number.isInteger(number) || number < 0) {
    throw new ApiError(400, 'VALIDATION_ERROR', `引用字段 ${field} 必须是非负整数。`, `Reference field ${field} must be a non-negative integer.`)
  }
  return number
}

export function createStudioService(deps: StudioServiceDeps): StudioService {
  return new StudioService(deps)
}

export type { StudioView, StudioTargetKey }
export { STUDIO_LIMITS }
