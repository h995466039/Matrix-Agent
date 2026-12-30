import type { RelayDatabase } from '../db.js'
import type { EventBus } from '../events.js'
import type {
  AttachmentRecord,
  ContextRef,
  ConversationDispatchControl,
  ConversationMember,
  ConversationRecipient,
  DeliveryMethod,
  DeliveryStage,
  EffectiveTiming,
  HarnessBinding,
  ReconciliationRecord,
  RequestedAction,
  RequestedTiming,
  UserInput,
  UserInputState,
  WorkConversation,
  WorkConversationItem,
  WorkConversationKind,
  WorkConversationState,
} from '../types.js'
import { makeId, nowIso, parseJson } from '../util.js'

export interface ConversationRow {
  id: string
  code: string
  title: string
  title_en: string
  space_id: string | null
  primary_project_id: string | null
  kind: WorkConversationKind
  state: WorkConversationState
  revision: number
  active_mission_id: string | null
  created_at: string
  updated_at: string
  archived_at: string | null
  canceled_at: string | null
}

export interface MemberRow {
  id: string
  work_conversation_id: string
  project_id: string
  custom_agent_id: string | null
  display_name: string
  role_label: string
  state: string
  created_at: string
  updated_at: string
  target_kind?: string | null
  target_id?: string | null
  target_version?: number | bigint | null
  project_code?: string
  project_name?: string
}

export interface InputRow {
  id: string
  work_conversation_id: string
  client_id: string
  author: string
  body: string
  attachment_ids_json: string
  recipient_json: string
  requested_action: RequestedAction
  requested_timing: RequestedTiming
  effective_timing: EffectiveTiming
  context_refs_json: string
  expected_revision_json: string
  project_scope_json: string | null
  state: UserInputState
  reason: string
  revision: number
  delivery_stage: DeliveryStage
  delivery_method: DeliveryMethod | null
  lease_owner: string | null
  lease_until: string | null
  lease_token: string | null
  delivery_generation: number
  handoff_started_at: string | null
  delivered_attempt_id: string | null
  retry_of: string | null
  prompt_snapshot: string | null
  created_at: string
  updated_at: string
  delivered_at: string | null
  applied_at: string | null
  settled_at: string | null
  resolved_recipient: string | null
  target_attempt_id: string | null
  queue_seq: number
}

export interface ControlRow {
  id: string
  work_conversation_id: string
  action: 'hold' | 'resume'
  target_hold_id: string | null
  reason: string
  actor: string
  created_at: string
}

export interface BindingRow {
  id: string
  work_conversation_id: string
  member_id: string
  project_id: string
  harness: string
  native_session_id: string | null
  protocol: string
  engine_version: string
  config_snapshot_json: string
  last_attempt_id: string | null
  worktree_path: string | null
  branch: string | null
  base_commit: string | null
  head_commit: string | null
  state: 'active' | 'retired' | 'incompatible' | 'lost'
  created_at: string
  last_used_at: string
}

export interface ReconciliationRow {
  id: string
  work_conversation_id: string
  kind: 'input_reconcile' | 'attempt_recovery'
  subject_id: string
  subject_revision: number
  result: string
  note: string | null
  evidence_refs_json: string
  actor: string
  created_at: string
}

export interface ItemRow {
  id: string
  work_conversation_id: string
  seq: number
  kind: WorkConversationItem['kind']
  source_type: string
  source_id: string | null
  source_key: string
  author_ref: string | null
  body: string | null
  payload_json: string
  item_revision: number
  created_at: string
  updated_at: string
}

export interface AttachmentRow {
  id: string
  work_conversation_id: string
  author: string
  input_id: string | null
  item_id: string | null
  filename: string
  mime: string
  size_bytes: number
  checksum_sha256: string
  storage_key: string
  state: AttachmentRecord['state']
  expires_at: string | null
  created_at: string
  updated_at: string
}

export function mapConversation(row: ConversationRow): WorkConversation {
  return {
    id: row.id,
    code: row.code,
    title: row.title,
    titleEn: row.title_en,
    spaceId: row.space_id,
    primaryProjectId: row.primary_project_id,
    kind: row.kind,
    state: row.state,
    revision: Number(row.revision),
    activeMissionId: row.active_mission_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    archivedAt: row.archived_at,
    canceledAt: row.canceled_at,
  }
}

export function mapMember(row: MemberRow): ConversationMember {
  return {
    id: row.id,
    conversationId: row.work_conversation_id,
    projectId: row.project_id,
    projectCode: row.project_code ?? '',
    projectName: row.project_name ?? '',
    customAgentId: row.custom_agent_id,
    displayName: row.display_name,
    roleLabel: row.role_label,
    state: row.state,
    target:
      row.target_kind && row.target_id
        ? {
            kind: row.target_kind as NonNullable<ConversationMember['target']>['kind'],
            id: row.target_id,
            version: Number(row.target_version ?? 1),
          }
        : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export function mapInput(row: InputRow): UserInput {
  const recipient = parseJson<ConversationRecipient>(row.recipient_json, { mode: 'auto' })
  return {
    id: row.id,
    conversationId: row.work_conversation_id,
    clientId: row.client_id,
    author: row.author,
    body: row.body,
    attachmentIds: parseJson<string[]>(row.attachment_ids_json, []),
    recipient,
    requestedAction: row.requested_action,
    requestedTiming: row.requested_timing,
    effectiveTiming: row.effective_timing,
    contextRefs: parseJson<ContextRef[]>(row.context_refs_json, []),
    expectedRevision: parseJson<Record<string, unknown>>(row.expected_revision_json, {}),
    state: row.state,
    reason: row.reason,
    revision: Number(row.revision),
    deliveryStage: row.delivery_stage,
    deliveryMethod: row.delivery_method,
    deliveryGeneration: Number(row.delivery_generation),
    handoffStartedAt: row.handoff_started_at,
    deliveredAttemptId: row.delivered_attempt_id,
    retryOf: row.retry_of,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deliveredAt: row.delivered_at,
    appliedAt: row.applied_at,
    settledAt: row.settled_at,
    resolvedRecipient: row.resolved_recipient ?? null,
    targetAttemptId: row.target_attempt_id ?? null,
    queueSeq: Number(row.queue_seq ?? 0),
  }
}

export function mapControl(row: ControlRow): ConversationDispatchControl {
  return {
    id: row.id,
    conversationId: row.work_conversation_id,
    action: row.action,
    targetHoldId: row.target_hold_id,
    reason: row.reason,
    actor: row.actor,
    createdAt: row.created_at,
  }
}

export function mapBinding(row: BindingRow): HarnessBinding {
  return {
    id: row.id,
    conversationId: row.work_conversation_id,
    memberId: row.member_id,
    projectId: row.project_id,
    harness: row.harness,
    nativeSessionId: row.native_session_id,
    protocol: row.protocol,
    engineVersion: row.engine_version,
    configSnapshot: parseJson<Record<string, unknown>>(row.config_snapshot_json, {}),
    lastAttemptId: row.last_attempt_id,
    worktreePath: row.worktree_path,
    branch: row.branch,
    baseCommit: row.base_commit,
    headCommit: row.head_commit,
    state: row.state,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
  }
}

export function mapReconciliation(row: ReconciliationRow): ReconciliationRecord {
  return {
    id: row.id,
    conversationId: row.work_conversation_id,
    kind: row.kind,
    subjectId: row.subject_id,
    subjectRevision: Number(row.subject_revision),
    result: row.result,
    note: row.note,
    evidenceRefs: parseJson<string[]>(row.evidence_refs_json, []),
    actor: row.actor,
    createdAt: row.created_at,
  }
}

export function mapItem(row: ItemRow): WorkConversationItem {
  return {
    id: row.id,
    conversationId: row.work_conversation_id,
    seq: Number(row.seq),
    kind: row.kind,
    sourceType: row.source_type,
    sourceId: row.source_id,
    sourceKey: row.source_key,
    authorRef: row.author_ref,
    body: row.body,
    payload: parseJson<Record<string, unknown>>(row.payload_json, {}),
    itemRevision: Number(row.item_revision),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export function mapAttachment(row: AttachmentRow): AttachmentRecord {
  return {
    id: row.id,
    conversationId: row.work_conversation_id,
    author: row.author,
    inputId: row.input_id,
    itemId: row.item_id,
    filename: row.filename,
    mime: row.mime,
    sizeBytes: Number(row.size_bytes),
    checksumSha256: row.checksum_sha256,
    state: row.state,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export function latestActiveHold(db: RelayDatabase, conversationId: string): ControlRow | undefined {
  const row = db
    .prepare(
      `SELECT * FROM conversation_dispatch_controls WHERE work_conversation_id = ?
       ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    )
    .get(conversationId) as unknown as ControlRow | undefined
  return row && row.action === 'hold' ? row : undefined
}

export function latestControl(db: RelayDatabase, conversationId: string): ControlRow | undefined {
  return db
    .prepare(
      `SELECT * FROM conversation_dispatch_controls WHERE work_conversation_id = ?
       ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    )
    .get(conversationId) as unknown as ControlRow | undefined
}

export function appendControl(
  db: RelayDatabase,
  input: {
    id?: string
    conversationId: string
    action: 'hold' | 'resume'
    targetHoldId?: string | null
    reason: string
    actor?: string
    createdAt?: string
  },
): ControlRow {
  const row: ControlRow = {
    id: input.id ?? makeId('HLD'),
    work_conversation_id: input.conversationId,
    action: input.action,
    target_hold_id: input.targetHoldId ?? null,
    reason: input.reason,
    actor: input.actor ?? 'user',
    created_at: input.createdAt ?? nowIso(),
  }
  db.prepare(
    `INSERT INTO conversation_dispatch_controls(id, work_conversation_id, action, target_hold_id, reason, actor, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.id,
    row.work_conversation_id,
    row.action,
    row.target_hold_id,
    row.reason,
    row.actor,
    row.created_at,
  )
  return row
}

export class ConversationJournal {
  constructor(
    private readonly db: RelayDatabase,
    private readonly events: EventBus,
  ) {}

  listItems(
    conversationId: string,
    options: { before?: number; after?: number; limit?: number } = {},
  ): { items: WorkConversationItem[]; highWater: number; hasMore: boolean } {
    const limit = Math.max(1, Math.min(options.limit ?? 60, 200))
    const nonce = this.db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM work_conversation_items WHERE work_conversation_id = ?')
      .get(conversationId) as { seq: number | bigint }
    const highWater = Number(nonce.seq)
    const forward = options.after !== undefined
    const rows = this.db
      .prepare(
        `SELECT * FROM work_conversation_items WHERE work_conversation_id = ? AND seq ${forward ? '>' : '<'} ?
         ORDER BY seq ${forward ? 'ASC' : 'DESC'} LIMIT ?`,
      )
      .all(conversationId, forward ? options.after! : options.before ?? Number.MAX_SAFE_INTEGER, limit + 1) as unknown as ItemRow[]
    const hasMore = rows.length > limit
    if (hasMore) rows.pop()
    if (!forward) rows.reverse()
    return { items: rows.map(mapItem), highWater, hasMore }
  }

  getItemBySource(conversationId: string, sourceKey: string): WorkConversationItem | undefined {
    const row = this.db
      .prepare('SELECT * FROM work_conversation_items WHERE work_conversation_id = ? AND source_key = ?')
      .get(conversationId, sourceKey) as unknown as ItemRow | undefined
    return row ? mapItem(row) : undefined
  }

  /**
   * Insert a timeline projection item. If sourceKey already exists, update the
   * same item (streaming body merge) instead of creating half-sentence items.
   */
  appendItem(
    conversationId: string,
    input: {
      kind: WorkConversationItem['kind']
      sourceType: string
      sourceId?: string | null
      sourceKey: string
      authorRef?: string | null
      body?: string | null
      payload?: Record<string, unknown>
      appendBody?: boolean
      emit?: boolean
    },
  ): WorkConversationItem {
    return this.db.transaction(() => {
      const existing = this.db
        .prepare('SELECT * FROM work_conversation_items WHERE work_conversation_id = ? AND source_key = ?')
        .get(conversationId, input.sourceKey) as unknown as ItemRow | undefined
      const now = nowIso()
      if (existing) {
        const nextBody = input.appendBody
          ? `${existing.body ?? ''}${input.body ?? ''}`
          : input.body !== undefined
            ? input.body
            : existing.body
        const nextPayload = input.payload
          ? { ...parseJson<Record<string, unknown>>(existing.payload_json, {}), ...input.payload }
          : parseJson<Record<string, unknown>>(existing.payload_json, {})
        this.db
          .prepare(
            `UPDATE work_conversation_items SET body = ?, payload_json = ?, item_revision = item_revision + 1, updated_at = ?
             WHERE id = ?`,
          )
          .run(nextBody, JSON.stringify(nextPayload), now, existing.id)
        const row = this.db
          .prepare('SELECT * FROM work_conversation_items WHERE id = ?')
          .get(existing.id) as unknown as ItemRow
        const item = mapItem(row)
        if (input.emit !== false) {
          this.events.emit('item.updated', { conversationId, item }, { conversationId })
        }
        return item
      }
      const nextSeqRow = this.db
        .prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM work_conversation_items WHERE work_conversation_id = ?')
        .get(conversationId) as { seq: number | bigint }
      const id = makeId('ITM')
      const seq = Number(nextSeqRow.seq) + 1
      this.db
        .prepare(
          `INSERT INTO work_conversation_items(
            id, work_conversation_id, seq, kind, source_type, source_id, source_key, author_ref, body,
            payload_json, item_revision, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
        )
        .run(
          id,
          conversationId,
          seq,
          input.kind,
          input.sourceType,
          input.sourceId ?? null,
          input.sourceKey,
          input.authorRef ?? null,
          input.body ?? null,
          JSON.stringify(input.payload ?? {}),
          now,
          now,
        )
      const row = this.db
        .prepare('SELECT * FROM work_conversation_items WHERE id = ?')
        .get(id) as unknown as ItemRow
      const item = mapItem(row)
      if (input.emit !== false) {
        this.events.emit('item.updated', { conversationId, item }, { conversationId })
      }
      return item
    })
  }

  emit(
    type: string,
    payload: unknown,
    conversationId: string,
    extra: { runId?: string; missionId?: string; projectId?: string } = {},
  ): void {
    this.events.emit(type, payload, { conversationId, ...extra })
  }
}
