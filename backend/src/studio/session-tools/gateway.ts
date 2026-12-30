import { randomBytes } from 'node:crypto'
import type { RelayDatabase } from '../../db.js'
import { ApiError, type ErrorCode } from '../../errors.js'
import { makeId, nowIso, parseJson, sha256 } from '../../util.js'
import type { ConversationJournal } from '../../work-conversation/store.js'
import { conversationCheckoutView } from '../conversation-worktree.js'
import type {
  StudioSessionPermissionMode,
  StudioToolApprovalItem,
  StudioToolCallCategory,
  StudioToolCallPayload,
  StudioToolCallState,
} from '../../types/studio.js'
import {
  SESSION_TOOL_BRIDGE_PREFIX,
  type SessionExternalToolDescriptor,
  type SessionExternalToolRuntime,
  type SessionToolCallContext,
  type SessionToolDecisionResult,
  type SessionToolDefinition,
  type SessionToolExecutor,
  type SessionToolScope,
  type SessionToolSessionInfo,
  type SessionToolTargetScope,
  type StudioToolRuntimePort,
} from './contract.js'

export const DEFAULT_TOOL_APPROVAL_TIMEOUT_MS = 10 * 60_000
export const DEFAULT_TOOL_EXECUTION_TIMEOUT_MS = 180_000
export const MAX_TOOL_ARGS_PREVIEW_CHARS = 8_000
export const MAX_TOOL_SUMMARY_CHARS = 300
export const MAX_TOOL_RESULT_PREVIEW_CHARS = 4_000
export const MAX_TOOL_MODEL_OUTPUT_CHARS = 48_000
export const MAX_TOOL_ERROR_MESSAGE_CHARS = 1_000
export const MAX_TOOL_REASON_CHARS = 500

const RESULT_TRUNCATED_SUFFIX = '\n…[输出已截断]'
const TOOL_SESSION_NOT_FOUND_MESSAGE = '工具会话不存在或已关闭。'
const TOOL_SESSION_NOT_FOUND_MESSAGE_EN = 'The tool session was not found or is closed.'
const PERMISSION_MODES: readonly StudioSessionPermissionMode[] = [
  'ask',
  'accept_edits',
  'approve_for_me',
  'full_access',
]
const TOOL_CATEGORIES: readonly StudioToolCallCategory[] = [
  'read',
  'edit',
  'create',
  'execute',
  'destructive',
]
const TOOL_DECISIONS = new Set(['approved', 'denied', 'auto'])
const CHECKOUT_ACTIONS = new Set([
  'write_file', 'create_entry', 'rename_entry', 'delete_entry',
  'git_action', 'git_worktree_create', 'run_command', 'terminal_open',
])

export interface McpToolCallResult {
  content: Array<{ type: 'text'; text: string }>
  isError: boolean
}

export interface SessionToolListEntry {
  name: string
  title: string
  description: string
  inputSchema: Record<string, unknown>
}

export interface SessionToolGatewayOptions {
  db: RelayDatabase
  journal: ConversationJournal
  baseUrl?: string
  definitions: SessionToolDefinition[]
  executor: SessionToolExecutor
  externalTools?: SessionExternalToolRuntime
  approvalTimeoutMs?: number
  toolTimeoutMs?: number
}

interface ToolCallRow {
  id: string
  cid: string
  generation_id: string
  turn_id: string
  item_id: string | null
  tool_name: string
  title: string
  category: string
  state: string
  permission_mode: string
  approval_required: number
  decision: string | null
  reason: string | null
  args_json: string
  args_sha256: string
  result_preview: string | null
  error_json: string | null
  duration_ms: number | null
  created_at: string
  updated_at: string
  decided_at: string | null
  finished_at: string | null
}

interface ToolSession {
  token: string
  generationId: string
  conversationId: string
  turnId: string
  projectIds: string[]
  permissionMode: StudioSessionPermissionMode
  target: SessionToolTargetScope | null
  closed: boolean
  pending: Map<string, PendingToolCall>
}

type ApprovalOutcome =
  | { kind: 'approved' }
  | { kind: 'denied'; reason?: string }
  | { kind: 'timeout' }
  | { kind: 'closed' }

interface PendingToolCall {
  callId: string
  session: ToolSession
  createdMs: number
  name: string
  title: string
  category: StudioToolCallCategory
  permissionMode: StudioSessionPermissionMode
  approvalRequired: boolean
  summary: string
  checkoutLabel?: string
  argsPreview: string
  timer: NodeJS.Timeout | null
  settled: boolean
  resolve: (outcome: ApprovalOutcome) => void
}

interface ActiveExecution {
  timer: NodeJS.Timeout
  abort: (error: Error) => void
}

class ToolExecutionError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'ToolExecutionError'
    this.code = code
  }
}

interface InsertCallInput {
  id: string
  cid: string
  generationId: string
  turnId: string
  toolName: string
  title: string
  category: StudioToolCallCategory
  state: StudioToolCallState
  permissionMode: StudioSessionPermissionMode
  approvalRequired: boolean
  decision: 'approved' | 'denied' | 'auto' | null
  reason: string | null
  argsPreview: string
  argsSha256: string
  resultPreview: string | null
  errorJson: string | null
  durationMs: number | null
  createdAt: string
  updatedAt: string
  decidedAt: string | null
  finishedAt: string | null
}

interface PayloadInput {
  callId: string
  generationId: string
  name: string
  title: string
  category: StudioToolCallCategory
  state: StudioToolCallState
  permissionMode: StudioSessionPermissionMode
  approvalRequired: boolean
  decision: 'approved' | 'denied' | 'auto' | null
  summary: string
  argsPreview: string
  resultPreview?: string
  error?: { code: string; message: string }
  durationMs?: number
  decidedAt?: string | null
  finishedAt?: string | null
}

/**
 * Evaluate the frozen session permission mode against a tool category.
 * Unknown modes/categories fall back to the safe `ask` behavior.
 */
export function requiresApproval(
  mode: StudioSessionPermissionMode | string,
  category: StudioToolCallCategory | string,
): boolean {
  if (mode === 'full_access') return false
  if (category === 'read') return false
  if (mode === 'ask') return true
  if (mode === 'accept_edits') return category !== 'edit'
  if (mode === 'approve_for_me') {
    return category === 'destructive' || !TOOL_CATEGORIES.includes(category as StudioToolCallCategory)
  }
  // Unknown permission mode: safe default equivalent to `ask`.
  return true
}

/**
 * Per-generation session tool gateway. Tokens are ephemeral, hold the frozen
 * permission mode for one generation, mediate approval decisions and audit
 * every MCP tool call into SQLite plus the conversation timeline.
 */
export class SessionToolGateway implements StudioToolRuntimePort {
  private readonly db: RelayDatabase
  private readonly journal: ConversationJournal
  private readonly baseUrl: string
  private readonly definitionList: SessionToolDefinition[]
  private readonly definitions: Map<string, SessionToolDefinition>
  private readonly executor: SessionToolExecutor
  private readonly externalTools: SessionExternalToolRuntime | undefined
  private readonly approvalTimeoutMs: number
  private readonly toolTimeoutMs: number
  private readonly sessions = new Map<string, ToolSession>()
  private readonly pendingCalls = new Map<string, PendingToolCall>()
  private readonly activeExecutions = new Set<ActiveExecution>()

  constructor(options: SessionToolGatewayOptions) {
    this.db = options.db
    this.journal = options.journal
    this.baseUrl = normalizeBaseUrl(options.baseUrl)
    this.definitionList = [...options.definitions]
    this.definitions = new Map(options.definitions.map((definition) => [definition.name, definition]))
    this.executor = options.executor
    this.externalTools = options.externalTools
    this.approvalTimeoutMs =
      positiveTimeoutMs(options.approvalTimeoutMs) ??
      positiveTimeoutMs(parseTimeoutEnv(process.env.MATRIX_STUDIO_TOOL_APPROVAL_TIMEOUT_MS)) ??
      DEFAULT_TOOL_APPROVAL_TIMEOUT_MS
    this.toolTimeoutMs =
      positiveTimeoutMs(options.toolTimeoutMs) ?? DEFAULT_TOOL_EXECUTION_TIMEOUT_MS
    this.ensureSchema()
    this.recoverStaleToolCalls()
  }

  private ensureSchema(): void {
    this.db.exec(`
CREATE TABLE IF NOT EXISTS studio_tool_calls (
  id TEXT PRIMARY KEY,
  cid TEXT NOT NULL,
  generation_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  item_id TEXT,
  tool_name TEXT NOT NULL,
  title TEXT NOT NULL,
  category TEXT NOT NULL,
  state TEXT NOT NULL,
  permission_mode TEXT NOT NULL,
  approval_required INTEGER NOT NULL DEFAULT 0,
  decision TEXT,
  reason TEXT,
  args_json TEXT NOT NULL DEFAULT '{}',
  args_sha256 TEXT NOT NULL DEFAULT '',
  result_preview TEXT,
  error_json TEXT,
  duration_ms INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  decided_at TEXT,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_studio_tool_calls_cid ON studio_tool_calls(cid, created_at);
CREATE INDEX IF NOT EXISTS idx_studio_tool_calls_cid_state ON studio_tool_calls(cid, state);
`)
  }

  /**
   * Any call left waiting/running by a previous process can no longer finish
   * honestly; mark it canceled with INTERRUPTED and notify the timeline if the
   * projected item still exists.
   */
  recoverStaleToolCalls(): number {
    const rows = this.db
      .prepare(
        `SELECT * FROM studio_tool_calls WHERE state IN ('awaiting_approval', 'running')
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all() as unknown as ToolCallRow[]
    const now = nowIso()
    let recovered = 0
    for (const row of rows) {
      const error = { code: 'INTERRUPTED', message: '服务重启，工具调用已中断。' }
      const resultPreview = truncateWithEllipsis(
        `[INTERRUPTED] ${error.message}`,
        MAX_TOOL_RESULT_PREVIEW_CHARS,
      )
      const createdAtMs = Date.parse(row.created_at)
      const durationMs =
        typeof row.duration_ms === 'number' && Number.isFinite(row.duration_ms)
          ? Math.max(0, Math.trunc(row.duration_ms))
          : Number.isFinite(createdAtMs)
            ? Math.max(0, Date.now() - createdAtMs)
            : 0
      const updated = this.db
        .prepare(
          `UPDATE studio_tool_calls
           SET state = 'canceled', error_json = ?, result_preview = ?,
               duration_ms = COALESCE(duration_ms, ?), updated_at = ?, finished_at = ?
           WHERE id = ? AND state IN ('awaiting_approval', 'running')`,
        )
        .run(JSON.stringify(error), resultPreview, durationMs, now, now, row.id)
      if (Number(updated.changes) !== 1) continue
      recovered += 1
      let existingPayload: Record<string, unknown> = {}
      try {
        const itemRow = (
          row.item_id
            ? this.db
                .prepare(
                  'SELECT id, payload_json FROM work_conversation_items WHERE id = ? AND work_conversation_id = ?',
                )
                .get(row.item_id, row.cid)
            : this.db
                .prepare(
                  'SELECT id, payload_json FROM work_conversation_items WHERE work_conversation_id = ? AND source_key = ?',
                )
                .get(row.cid, `studio:tool-call:${row.id}`)
        ) as { id: string; payload_json: string } | undefined
        if (itemRow) existingPayload = parseJson<Record<string, unknown>>(itemRow.payload_json, {})
      } catch {
        existingPayload = {}
      }
      const existingSummary =
        typeof existingPayload.summary === 'string' && existingPayload.summary.trim()
          ? existingPayload.summary
          : ''
      const existingArgsPreview =
        typeof existingPayload.argsPreview === 'string' && existingPayload.argsPreview.trim()
          ? existingPayload.argsPreview
          : ''
      const hasExistingItem = Object.keys(existingPayload).length > 0
      let itemExists = hasExistingItem
      if (!itemExists) {
        try {
          const itemRow = (
            row.item_id
              ? this.db
                  .prepare(
                    'SELECT id FROM work_conversation_items WHERE id = ? AND work_conversation_id = ?',
                  )
                  .get(row.item_id, row.cid)
              : this.db
                  .prepare(
                    'SELECT id FROM work_conversation_items WHERE work_conversation_id = ? AND source_key = ?',
                  )
                  .get(row.cid, `studio:tool-call:${row.id}`)
          ) as { id: string } | undefined
          itemExists = !!itemRow
        } catch {
          itemExists = false
        }
      }
      if (!itemExists) continue
      const name = sanitizeInlineText(row.tool_name || 'unknown', 200)
      const title = sanitizeInlineText(row.title || name, MAX_TOOL_SUMMARY_CHARS)
      const payload = buildPayload({
        callId: row.id,
        generationId: row.generation_id,
        name,
        title,
        category: normalizeCategory(row.category),
        state: 'canceled',
        permissionMode: normalizePermissionMode(row.permission_mode),
        approvalRequired: Number(row.approval_required) === 1,
        decision: normalizeDecision(row.decision),
        summary: existingSummary || title,
        argsPreview:
          existingArgsPreview ||
          truncateWithEllipsis(row.args_json || '{}', MAX_TOOL_ARGS_PREVIEW_CHARS),
        resultPreview,
        error,
        durationMs,
        ...(row.decided_at ? { decidedAt: row.decided_at } : {}),
        finishedAt: now,
      })
      this.writeJournalCall(row.cid, row.id, payload, `工具调用已中断：${title}`)
    }
    return recovered
  }

  createSession(input: {
    generationId: string
    conversationId: string
    turnId: string
    projectIds: string[]
    permissionMode: StudioSessionPermissionMode
    target?: SessionToolTargetScope | null
  }): SessionToolSessionInfo {
    const permissionMode = normalizePermissionMode(input.permissionMode)
    const projectIds = Array.isArray(input.projectIds)
      ? Array.from(
          new Set(
            input.projectIds.filter(
              (projectId): projectId is string =>
                typeof projectId === 'string' && projectId.length > 0,
            ),
          ),
        )
      : []
    const target = normalizeTargetScope(input.target)
    let token = randomBytes(32).toString('base64url')
    while (this.sessions.has(token)) token = randomBytes(32).toString('base64url')
    const session: ToolSession = {
      token,
      generationId: String(input.generationId ?? ''),
      conversationId: String(input.conversationId ?? ''),
      turnId: String(input.turnId ?? ''),
      projectIds,
      permissionMode,
      target,
      closed: false,
      pending: new Map(),
    }
    this.sessions.set(token, session)
    return {
      token,
      endpoint: `${this.baseUrl}${SESSION_TOOL_BRIDGE_PREFIX}/${token}`,
      permissionMode,
    }
  }

  closeSession(token: string, reason?: string): void {
    const session = typeof token === 'string' ? this.sessions.get(token) : undefined
    if (!session) return
    session.closed = true
    this.sessions.delete(token)
    const sanitizedReason =
      typeof reason === 'string' && reason.trim()
        ? sanitizeInlineText(reason, MAX_TOOL_REASON_CHARS)
        : undefined
    const pending = [...session.pending.values()]
    session.pending.clear()
    for (const entry of pending) this.cancelPendingCall(entry, 'closed', sanitizedReason)
  }

  async shutdown(): Promise<void> {
    for (const token of [...this.sessions.keys()]) this.closeSession(token, 'shutdown')
    for (const execution of [...this.activeExecutions]) {
      execution.abort(new ToolExecutionError('SERVICE_SHUTTING_DOWN', '服务正在关闭，工具执行已取消。'))
    }
  }

  assertActiveSession(token: string): void {
    this.requireSession(token)
  }

  private sessionScope(session: ToolSession): SessionToolScope {
    return {
      conversationId: session.conversationId,
      projectIds: [...session.projectIds],
      target: session.target,
    }
  }

  private externalToolList(session: ToolSession): SessionExternalToolDescriptor[] {
    if (!this.externalTools) return []
    try {
      const mounted = this.externalTools.listTools(this.sessionScope(session))
      const seen = new Set(this.definitionList.map((definition) => definition.name))
      const safe: SessionExternalToolDescriptor[] = []
      for (const descriptor of mounted) {
        if (!descriptor || typeof descriptor.name !== 'string' || !descriptor.name.trim()) continue
        if (seen.has(descriptor.name)) continue
        seen.add(descriptor.name)
        safe.push(descriptor)
      }
      return safe
    } catch {
      // A broken optional MCP server must not hide the built-in studio tools.
      return []
    }
  }

  listTools(token: string): { tools: SessionToolListEntry[] } {
    const session = this.requireSession(token)
    const external = this.externalToolList(session)
    return {
      tools: [
        ...this.definitionList.map((definition) => ({
          name: definition.name,
          title: definition.title,
          description: definition.description,
          inputSchema: definition.inputSchema,
        })),
        ...external.map((definition) => ({
          name: definition.name,
          title: definition.title,
          description: definition.description,
          inputSchema: definition.inputSchema,
        })),
      ],
    }
  }

  async callTool(
    token: string,
    rawName: string,
    rawArgs: Record<string, unknown>,
  ): Promise<McpToolCallResult> {
    const session = this.requireSession(token)
    if (typeof rawName !== 'string' || !rawName.trim()) {
      throw new ApiError(400, 'VALIDATION_ERROR', '工具名称不能为空。', 'A tool name is required.')
    }
    if (!isRecord(rawArgs)) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        '工具参数必须是 JSON 对象。',
        'Tool arguments must be a JSON object.',
      )
    }
    const name = rawName.trim().slice(0, 200)
    const args = rawArgs
    const argsPreview = truncateWithEllipsis(
      safeJsonStringify(args),
      MAX_TOOL_ARGS_PREVIEW_CHARS,
    )
    const argsSha256 = hashToolArgs(args)
    let definition: SessionToolDefinition | undefined = this.definitions.get(name)
    let externalTool = false
    if (!definition && this.externalTools) {
      let resolved: SessionExternalToolDescriptor | null = null
      try {
        resolved = this.externalTools.resolveTool(this.sessionScope(session), name)
      } catch {
        resolved = null
      }
      if (resolved) {
        definition = resolved
        externalTool = true
      }
    }
    if (!definition) {
      return this.failUnknownTool(session, name, argsPreview, argsSha256)
    }

    const callId = makeId('TOOL')
    const createdMs = Date.now()
    const now = nowIso()
    const title = sanitizeInlineText(definition.title || name, MAX_TOOL_SUMMARY_CHARS)
    const category = normalizeCategory(definition.category)
    const permissionMode = session.permissionMode
    const approvalRequired = requiresApproval(permissionMode, category)
    const checkout = approvalRequired ? this.approvalCheckout(session.conversationId, name, args) : undefined
    let summary = title
    try {
      const custom =
        typeof definition.summarize === 'function' ? definition.summarize(args) : undefined
      const rawSummary = typeof custom === 'string' && custom.trim() ? custom : title
      const cleaned = sanitizeInlineText(rawSummary, MAX_TOOL_SUMMARY_CHARS)
      if (cleaned) summary = cleaned
    } catch {
      summary = title
    }
    if (checkout) summary = sanitizeInlineText(`${checkout.label} · ${summary}`, MAX_TOOL_SUMMARY_CHARS)
    const state: StudioToolCallState = approvalRequired ? 'awaiting_approval' : 'running'
    const decision: 'auto' | null = approvalRequired ? null : 'auto'

    this.insertCallRow({
      id: callId,
      cid: session.conversationId,
      generationId: session.generationId,
      turnId: session.turnId,
      toolName: name,
      title,
      category,
      state,
      permissionMode,
      approvalRequired,
      decision,
      reason: null,
      argsPreview,
      argsSha256,
      resultPreview: null,
      errorJson: null,
      durationMs: null,
      createdAt: now,
      updatedAt: now,
      decidedAt: null,
      finishedAt: null,
    })
    const initialPayload = buildPayload({
      callId,
      generationId: session.generationId,
      name,
      title,
      category,
      state,
      permissionMode,
      approvalRequired,
      decision,
      summary,
      argsPreview,
    })
    if (checkout) initialPayload.checkoutLabel = checkout.label
    const itemId = this.writeJournalCall(
      session.conversationId,
      callId,
      initialPayload,
      summary,
    )
    if (itemId) this.setItemId(callId, itemId)

    let resolvedDecision: 'approved' | 'auto' = 'auto'
    let decidedAt: string | undefined
    if (approvalRequired) {
      const outcome = await this.waitForApproval({
        callId,
        session,
        createdMs,
        name,
        title,
        category,
        permissionMode,
        approvalRequired,
        summary,
        checkoutLabel: checkout?.label,
        argsPreview,
      })
      if (outcome.kind === 'denied') {
        const reasonSuffix = outcome.reason ? `（${outcome.reason}）` : ''
        return errorResult(
          truncateWithEllipsis(
            `[TOOL_DENIED] 用户拒绝了工具调用 ${title}${reasonSuffix}`,
            MAX_TOOL_ERROR_MESSAGE_CHARS,
          ),
        )
      }
      if (outcome.kind === 'timeout') {
        return errorResult('[TOOL_APPROVAL_TIMEOUT] 等待工具审批超时，未执行工具。')
      }
      if (outcome.kind === 'closed') {
        return errorResult('[TOOL_SESSION_CLOSED] 工具会话已关闭，未执行工具。')
      }
      resolvedDecision = 'approved'
      const approvedRow = this.getCallRow(callId)
      if (approvedRow?.decided_at) decidedAt = approvedRow.decided_at
    }

    return this.executeApprovedCall({
      session,
      callId,
      name,
      title,
      category,
      permissionMode,
      approvalRequired,
      summary,
      argsPreview,
      decision: resolvedDecision,
      approvedLocationId: checkout?.locationId,
      ...(decidedAt ? { decidedAt } : {}),
      args,
      externalTool,
    })
  }

  decideToolCall(
    conversationId: string,
    callId: string,
    decision: 'approve' | 'deny',
    reason?: string,
  ): SessionToolDecisionResult {
    if (typeof conversationId !== 'string' || !conversationId.trim() || typeof callId !== 'string' || !callId.trim()) {
      throw new ApiError(
        404,
        'RESOURCE_NOT_FOUND',
        '找不到对应的工具调用。',
        'The tool call was not found.',
      )
    }
    if (decision !== 'approve' && decision !== 'deny') {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        '审批决定必须是 approve 或 deny。',
        'Decision must be approve or deny.',
      )
    }
    const sanitizedReason =
      typeof reason === 'string' && reason.trim()
        ? sanitizeInlineText(reason, MAX_TOOL_REASON_CHARS)
        : undefined
    const pending = this.pendingCalls.get(callId)
    if (!pending) {
      const row = this.getCallRow(callId)
      if (!row || row.cid !== conversationId) {
        throw new ApiError(
          404,
          'RESOURCE_NOT_FOUND',
          `工具调用 ${callId} 不存在。`,
          `Tool call ${callId} was not found.`,
          { callId },
        )
      }
      throw new ApiError(
        409,
        'TOOL_CALL_NOT_PENDING' as ErrorCode,
        '该工具调用当前不在等待审批状态。',
        'The tool call is not awaiting approval.',
        { callId, state: row.state },
      )
    }
    if (pending.session.conversationId !== conversationId) {
      throw new ApiError(
        404,
        'RESOURCE_NOT_FOUND',
        `工具调用 ${callId} 不存在。`,
        `Tool call ${callId} was not found.`,
        { callId },
      )
    }

    pending.settled = true
    if (pending.timer) clearTimeout(pending.timer)
    pending.timer = null
    pending.session.pending.delete(callId)
    this.pendingCalls.delete(callId)

    const now = nowIso()
    const durationMs = Math.max(0, Date.now() - pending.createdMs)
    if (decision === 'approve') {
      this.db
        .prepare(
          `UPDATE studio_tool_calls
           SET state = 'running', decision = 'approved', reason = ?, decided_at = ?, updated_at = ?
           WHERE id = ? AND state = 'awaiting_approval'`,
        )
        .run(sanitizedReason ?? null, now, now, callId)
      const payload = buildPayload({
        callId,
        generationId: pending.session.generationId,
        name: pending.name,
        title: pending.title,
        category: pending.category,
        state: 'running',
        permissionMode: pending.permissionMode,
        approvalRequired: pending.approvalRequired,
        decision: 'approved',
        summary: pending.summary,
        argsPreview: pending.argsPreview,
        decidedAt: now,
      })
      this.writeJournalCall(conversationId, callId, payload, pending.summary)
      pending.resolve({ kind: 'approved' })
      return { toolCall: { id: callId, state: 'running', decision: 'approved' } }
    }

    const deniedPreview = truncateWithEllipsis(
      sanitizeInlineText(
        `已拒绝工具调用：${pending.title}${sanitizedReason ? `（${sanitizedReason}）` : ''}`,
        MAX_TOOL_RESULT_PREVIEW_CHARS,
      ) || '已拒绝工具调用。',
      MAX_TOOL_RESULT_PREVIEW_CHARS,
    )
    this.db
      .prepare(
        `UPDATE studio_tool_calls
         SET state = 'denied', decision = 'denied', reason = ?, result_preview = ?,
             error_json = NULL, duration_ms = ?, decided_at = ?, updated_at = ?, finished_at = ?
         WHERE id = ? AND state = 'awaiting_approval'`,
      )
      .run(
        sanitizedReason ?? null,
        deniedPreview,
        durationMs,
        now,
        now,
        now,
        callId,
      )
    const payload = buildPayload({
      callId,
      generationId: pending.session.generationId,
      name: pending.name,
      title: pending.title,
      category: pending.category,
      state: 'denied',
      permissionMode: pending.permissionMode,
      approvalRequired: pending.approvalRequired,
      decision: 'denied',
      summary: pending.summary,
      argsPreview: pending.argsPreview,
      resultPreview: deniedPreview,
      durationMs,
      decidedAt: now,
      finishedAt: now,
    })
    this.writeJournalCall(conversationId, callId, payload, deniedPreview)
    pending.resolve({
      kind: 'denied',
      ...(sanitizedReason ? { reason: sanitizedReason } : {}),
    })
    return { toolCall: { id: callId, state: 'denied', decision: 'denied' } }
  }

  decideToolCallByCallId(
    callId: string,
    decision: 'approve' | 'deny',
    reason?: string,
  ): SessionToolDecisionResult {
    if (typeof callId !== 'string' || !callId.trim()) {
      throw new ApiError(
        404,
        'RESOURCE_NOT_FOUND',
        '找不到对应的工具调用。',
        'The tool call was not found.',
      )
    }
    const normalizedCallId = callId.trim()
    const row = this.getCallRow(normalizedCallId)
    if (!row) {
      throw new ApiError(
        404,
        'RESOURCE_NOT_FOUND',
        `工具调用 ${normalizedCallId} 不存在。`,
        `Tool call ${normalizedCallId} was not found.`,
        { callId: normalizedCallId },
      )
    }
    return this.decideToolCall(row.cid, normalizedCallId, decision, reason)
  }

  listPendingApprovals(): StudioToolApprovalItem[] {
    const rows = this.db
      .prepare(
        `SELECT c.*, w.title AS conversation_title
         FROM studio_tool_calls c
         LEFT JOIN work_conversations w ON w.id = c.cid
         WHERE c.state = 'awaiting_approval'
         ORDER BY c.created_at ASC, c.id ASC`,
      )
      .all() as unknown as Array<ToolCallRow & { conversation_title?: string | null }>
    return rows.map((row) => {
      const live = this.pendingCalls.get(row.id)
      let summary = live?.summary ?? ''
      let checkoutLabel = live?.checkoutLabel
      let argsPreview = live?.argsPreview ?? ''
      if (!summary || !argsPreview) {
        const payload = this.readJournalCallPayload(row.cid, row.id)
        if (typeof payload?.checkoutLabel === 'string') checkoutLabel = payload.checkoutLabel
        if (!summary && typeof payload?.summary === 'string' && payload.summary.trim()) {
          summary = payload.summary
        }
        if (
          !argsPreview &&
          typeof payload?.argsPreview === 'string' &&
          payload.argsPreview.trim()
        ) {
          argsPreview = payload.argsPreview
        }
      }
      const createdMs = Date.parse(row.created_at)
      const expiresAt = Number.isFinite(createdMs)
        ? new Date(createdMs + this.approvalTimeoutMs).toISOString()
        : null
      const conversationTitle =
        typeof row.conversation_title === 'string' && row.conversation_title.trim()
          ? row.conversation_title
          : '未命名会话'
      return {
        callId: row.id,
        conversationId: row.cid,
        conversationTitle,
        tool: `studio_${row.tool_name}`,
        name: row.tool_name,
        title: row.title,
        category: normalizeCategory(row.category),
        state: row.state as StudioToolCallState,
        permissionMode: normalizePermissionMode(row.permission_mode),
        approvalRequired: Boolean(row.approval_required),
        summary: summary || row.title,
        ...(checkoutLabel ? { checkoutLabel } : {}),
        argsPreview: argsPreview || row.args_json,
        generationId: row.generation_id,
        createdAt: row.created_at,
        expiresAt,
      }
    })
  }

  private readJournalCallPayload(
    cid: string,
    callId: string,
  ): Record<string, unknown> | undefined {
    try {
      const row = this.db
        .prepare(
          `SELECT payload_json FROM work_conversation_items
           WHERE work_conversation_id = ? AND source_key = ?
           LIMIT 1`,
        )
        .get(cid, `studio:tool-call:${callId}`) as { payload_json?: unknown } | undefined
      if (!row || typeof row.payload_json !== 'string') return undefined
      return parseJson<Record<string, unknown>>(row.payload_json, {})
    } catch {
      return undefined
    }
  }

  private requireSession(token: string): ToolSession {
    const session = typeof token === 'string' ? this.sessions.get(token) : undefined
    if (!session || session.closed) {
      throw new ApiError(
        404,
        'RESOURCE_NOT_FOUND',
        TOOL_SESSION_NOT_FOUND_MESSAGE,
        TOOL_SESSION_NOT_FOUND_MESSAGE_EN,
      )
    }
    return session
  }

  private waitForApproval(input: Omit<PendingToolCall, 'timer' | 'settled' | 'resolve'>): Promise<ApprovalOutcome> {
    const session = input.session
    if (session.closed) {
      this.recordCanceledCall({
        callId: input.callId,
        generationId: session.generationId,
        cid: session.conversationId,
        name: input.name,
        title: input.title,
        category: input.category,
        permissionMode: input.permissionMode,
        approvalRequired: input.approvalRequired,
        summary: input.summary,
        argsPreview: input.argsPreview,
        durationMs: Math.max(0, Date.now() - input.createdMs),
        errorCode: 'TOOL_SESSION_CLOSED',
        errorMessage: '工具会话已关闭，未执行工具。',
        reason: null,
      })
      return Promise.resolve({ kind: 'closed' })
    }
    return new Promise<ApprovalOutcome>((resolve) => {
      const pending: PendingToolCall = {
        ...input,
        timer: null,
        settled: false,
        resolve,
      }
      session.pending.set(pending.callId, pending)
      this.pendingCalls.set(pending.callId, pending)
      pending.timer = setTimeout(() => {
        if (pending.settled) return
        this.cancelPendingCall(pending, 'timeout')
      }, this.approvalTimeoutMs)
    })
  }

  private cancelPendingCall(
    pending: PendingToolCall,
    kind: 'timeout' | 'closed',
    reason?: string,
  ): void {
    if (pending.settled) return
    pending.settled = true
    if (pending.timer) clearTimeout(pending.timer)
    pending.timer = null
    pending.session.pending.delete(pending.callId)
    this.pendingCalls.delete(pending.callId)
    const durationMs = Math.max(0, Date.now() - pending.createdMs)
    if (kind === 'timeout') {
      this.recordCanceledCall({
        callId: pending.callId,
        generationId: pending.session.generationId,
        cid: pending.session.conversationId,
        name: pending.name,
        title: pending.title,
        category: pending.category,
        permissionMode: pending.permissionMode,
        approvalRequired: pending.approvalRequired,
        summary: pending.summary,
        argsPreview: pending.argsPreview,
        durationMs,
        errorCode: 'TOOL_APPROVAL_TIMEOUT',
        errorMessage: '等待工具审批超时，未执行工具。',
        reason: null,
      })
      pending.resolve({ kind: 'timeout' })
      return
    }
    this.recordCanceledCall({
      callId: pending.callId,
      generationId: pending.session.generationId,
      cid: pending.session.conversationId,
      name: pending.name,
      title: pending.title,
      category: pending.category,
      permissionMode: pending.permissionMode,
      approvalRequired: pending.approvalRequired,
      summary: pending.summary,
      argsPreview: pending.argsPreview,
      durationMs,
      errorCode: 'TOOL_SESSION_CLOSED',
      errorMessage: '工具会话已关闭，未执行工具。',
      reason: reason ?? null,
    })
    pending.resolve({ kind: 'closed' })
  }

  private recordCanceledCall(input: {
    callId: string
    generationId: string
    cid: string
    name: string
    title: string
    category: StudioToolCallCategory
    permissionMode: StudioSessionPermissionMode
    approvalRequired: boolean
    summary: string
    argsPreview: string
    durationMs: number
    errorCode: string
    errorMessage: string
    reason: string | null
  }): void {
    const now = nowIso()
    const error = { code: input.errorCode, message: input.errorMessage }
    const resultPreview = truncateWithEllipsis(
      `[${input.errorCode}] ${input.errorMessage}`,
      MAX_TOOL_RESULT_PREVIEW_CHARS,
    )
    try {
      this.db
        .prepare(
          `UPDATE studio_tool_calls
           SET state = 'canceled', reason = COALESCE(?, reason), error_json = ?,
               result_preview = ?, duration_ms = ?, updated_at = ?, finished_at = ?
           WHERE id = ?`,
        )
        .run(
          input.reason,
          JSON.stringify(error),
          resultPreview,
          input.durationMs,
          now,
          now,
          input.callId,
        )
      const payload = buildPayload({
        callId: input.callId,
        generationId: input.generationId,
        name: input.name,
        title: input.title,
        category: input.category,
        state: 'canceled',
        permissionMode: input.permissionMode,
        approvalRequired: input.approvalRequired,
        decision: null,
        summary: input.summary,
        argsPreview: input.argsPreview,
        resultPreview,
        error,
        durationMs: input.durationMs,
        finishedAt: now,
      })
      const body =
        input.errorCode === 'TOOL_APPROVAL_TIMEOUT'
          ? `等待审批超时，未执行工具：${input.title}`
          : `工具会话已关闭，未执行工具：${input.title}`
      this.writeJournalCall(input.cid, input.callId, payload, body)
    } catch {
      // Cancellation must still resolve the pending MCP call even if the audit
      // write fails while the database or process is shutting down.
    }
  }

  private failUnknownTool(
    session: ToolSession,
    name: string,
    argsPreview: string,
    argsSha256: string,
  ): McpToolCallResult {
    const callId = makeId('TOOL')
    const now = nowIso()
    const safeName = sanitizeInlineText(name || 'unknown', 120) || 'unknown'
    const title = truncateWithEllipsis(`未知工具：${safeName}`, MAX_TOOL_SUMMARY_CHARS)
    const summary = title
    const error = { code: 'TOOL_NOT_FOUND', message: `未知工具 ${safeName}。` }
    const text = `[TOOL_NOT_FOUND] ${error.message}`
    const resultPreview = truncateWithEllipsis(text, MAX_TOOL_RESULT_PREVIEW_CHARS)
    try {
      this.insertCallRow({
        id: callId,
        cid: session.conversationId,
        generationId: session.generationId,
        turnId: session.turnId,
        toolName: safeName,
        title,
        category: 'execute',
        state: 'failed',
        permissionMode: session.permissionMode,
        approvalRequired: false,
        decision: null,
        reason: null,
        argsPreview,
        argsSha256,
        resultPreview,
        errorJson: JSON.stringify(error),
        durationMs: 0,
        createdAt: now,
        updatedAt: now,
        decidedAt: null,
        finishedAt: now,
      })
      const payload = buildPayload({
        callId,
        generationId: session.generationId,
        name: safeName,
        title,
        category: 'execute',
        state: 'failed',
        permissionMode: session.permissionMode,
        approvalRequired: false,
        decision: null,
        summary,
        argsPreview,
        resultPreview,
        error,
        durationMs: 0,
        finishedAt: now,
      })
      const itemId = this.writeJournalCall(session.conversationId, callId, payload, text)
      if (itemId) this.setItemId(callId, itemId)
    } catch {
      // MCP layer returns the error result even if audit persistence fails.
    }
    return errorResult(text)
  }

  private async executeApprovedCall(input: {
    session: ToolSession
    callId: string
    name: string
    title: string
    category: StudioToolCallCategory
    permissionMode: StudioSessionPermissionMode
    approvalRequired: boolean
    summary: string
    argsPreview: string
    decision: 'approved' | 'auto'
    approvedLocationId?: string | null
    decidedAt?: string
    args: Record<string, unknown>
    externalTool?: boolean
  }): Promise<McpToolCallResult> {
    const startedMs = Date.now()
    try {
      if (input.approvedLocationId === null) {
        throw new ToolExecutionError('TOOL_SCOPE_DENIED', '发起审批时无法确定工作树，请核对会话项目后重试。')
      }
      const spaceId = this.lookupSpaceId(input.session.conversationId)
      const context: SessionToolCallContext = {
        conversationId: input.session.conversationId,
        generationId: input.session.generationId,
        turnId: input.session.turnId,
        projectIds: [...input.session.projectIds],
        permissionMode: input.permissionMode,
        callId: input.callId,
        toolName: input.name,
        spaceId,
        ...(input.approvedLocationId ? { approvedLocationId: input.approvedLocationId } : {}),
      }
      const result = await this.runExecution(() => {
        if (input.externalTool) {
          if (!this.externalTools) {
            throw new ToolExecutionError(
              'TOOL_NOT_FOUND',
              `外部 MCP 工具 ${input.name} 的运行时未接入。`,
            )
          }
          return this.externalTools.callTool(
            this.sessionScope(input.session),
            input.name,
            input.args,
            { toolCallId: input.callId },
          )
        }
        return this.executor.execute(input.name, input.args, context)
      })
      const durationMs = Math.max(0, Date.now() - startedMs)
      const now = nowIso()
      const serialized = safeJsonStringify(result)
      const resultPreview = truncateWithEllipsis(serialized, MAX_TOOL_RESULT_PREVIEW_CHARS)
      const modelText =
        serialized.length > MAX_TOOL_MODEL_OUTPUT_CHARS
          ? `${serialized.slice(0, MAX_TOOL_MODEL_OUTPUT_CHARS)}${RESULT_TRUNCATED_SUFFIX}`
          : serialized
      this.db
        .prepare(
          `UPDATE studio_tool_calls
           SET state = 'completed', result_preview = ?, error_json = NULL,
               duration_ms = ?, updated_at = ?, finished_at = ?
           WHERE id = ?`,
        )
        .run(resultPreview, durationMs, now, now, input.callId)
      const payload = buildPayload({
        callId: input.callId,
        generationId: input.session.generationId,
        name: input.name,
        title: input.title,
        category: input.category,
        state: 'completed',
        permissionMode: input.permissionMode,
        approvalRequired: input.approvalRequired,
        decision: input.decision,
        summary: input.summary,
        argsPreview: input.argsPreview,
        resultPreview,
        durationMs,
        ...(input.decidedAt ? { decidedAt: input.decidedAt } : {}),
        finishedAt: now,
      })
      this.writeJournalCall(input.session.conversationId, input.callId, payload, resultPreview)
      return {
        content: [{ type: 'text', text: modelText }],
        isError: false,
      }
    } catch (error) {
      const durationMs = Math.max(0, Date.now() - startedMs)
      const now = nowIso()
      const extracted = extractToolError(error)
      const text = truncateWithEllipsis(
        `[${extracted.code}] ${extracted.message}`,
        MAX_TOOL_ERROR_MESSAGE_CHARS,
      )
      const resultPreview = truncateWithEllipsis(text, MAX_TOOL_RESULT_PREVIEW_CHARS)
      try {
        this.db
          .prepare(
            `UPDATE studio_tool_calls
             SET state = 'failed', result_preview = ?, error_json = ?,
                 duration_ms = ?, updated_at = ?, finished_at = ?
             WHERE id = ?`,
          )
          .run(
            resultPreview,
            JSON.stringify(extracted),
            durationMs,
            now,
            now,
            input.callId,
          )
        const payload = buildPayload({
          callId: input.callId,
          generationId: input.session.generationId,
          name: input.name,
          title: input.title,
          category: input.category,
          state: 'failed',
          permissionMode: input.permissionMode,
          approvalRequired: input.approvalRequired,
          decision: input.decision,
          summary: input.summary,
          argsPreview: input.argsPreview,
          resultPreview,
          error: extracted,
          durationMs,
          ...(input.decidedAt ? { decidedAt: input.decidedAt } : {}),
          finishedAt: now,
        })
        this.writeJournalCall(
          input.session.conversationId,
          input.callId,
          payload,
          text,
        )
      } catch {
        // Still return the MCP error result below.
      }
      return errorResult(text)
    }
  }

  private runExecution(run: () => Promise<unknown> | unknown): Promise<unknown> {
    const execution = Promise.resolve().then(run)
    // The underlying executor cannot be canceled; consume late rejections once
    // the timeout/shutdown race has already settled.
    execution.catch(() => {})
    let timer: NodeJS.Timeout | undefined
    let active: ActiveExecution | undefined
    const guard = new Promise<never>((_resolve, reject) => {
      const abort = (error: Error) => reject(error)
      timer = setTimeout(() => {
        reject(new ToolExecutionError('TOOL_TIMEOUT', '工具执行超时。'))
      }, this.toolTimeoutMs)
      active = { timer, abort }
      this.activeExecutions.add(active)
    })
    const cleanup = () => {
      if (timer) clearTimeout(timer)
      if (active) this.activeExecutions.delete(active)
    }
    return Promise.race([execution, guard]).finally(cleanup)
  }

  // Resolve the same single active member as ToolRuntime. A request may wait for
  // minutes, so the executor must also check the location when it actually writes.
  private approvalCheckout(conversationId: string, name: string, args: Record<string, unknown>) {
    if (!CHECKOUT_ACTIONS.has(name)) return undefined
    const requested = typeof args.projectId === 'string' ? args.projectId.trim() : ''
    const members = this.db.prepare(
      `SELECT p.id, p.code FROM work_conversation_members m JOIN projects p ON p.id = m.project_id
       WHERE m.work_conversation_id = ? AND m.state = 'active' AND (? = '' OR p.id = ?) LIMIT 2`,
    ).all(conversationId, requested, requested) as { id: string; code: string }[]
    if (members.length !== 1) return { label: '项目未确定', locationId: null }
    const member = members[0]!
    const checkout = conversationCheckoutView(this.db, conversationId, member.id)
    // Echoing the id reported by git_status still targets this conversation.
    // A different explicit shell location uses the controlled worktree resolver.
    const explicitId = typeof args.worktreeId === 'string' ? args.worktreeId.trim() : ''
    if ((name === 'terminal_open' || name === 'run_command') && explicitId && explicitId !== checkout.worktreeId) {
      return { label: sanitizeInlineText(member.code + ' · ' + explicitId, 160), locationId: undefined }
    }
    return {
      label: `${member.code} · ${checkout.branch || '工作树不可用'}`,
      locationId: checkout.locationId ?? null,
    }
  }

  private lookupSpaceId(conversationId: string): string | null {
    try {
      const row = this.db
        .prepare('SELECT space_id FROM studio_conversation_spaces WHERE conversation_id = ?')
        .get(conversationId) as { space_id?: unknown } | undefined
      return typeof row?.space_id === 'string' && row.space_id ? row.space_id : null
    } catch {
      return null
    }
  }

  private insertCallRow(input: InsertCallInput): void {
    this.db
      .prepare(
        `INSERT INTO studio_tool_calls(
          id, cid, generation_id, turn_id, item_id, tool_name, title, category, state,
          permission_mode, approval_required, decision, reason, args_json, args_sha256,
          result_preview, error_json, duration_ms, created_at, updated_at, decided_at, finished_at
        ) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.cid,
        input.generationId,
        input.turnId,
        input.toolName,
        input.title,
        input.category,
        input.state,
        input.permissionMode,
        input.approvalRequired ? 1 : 0,
        input.decision,
        input.reason,
        input.argsPreview,
        input.argsSha256,
        input.resultPreview,
        input.errorJson,
        input.durationMs,
        input.createdAt,
        input.updatedAt,
        input.decidedAt,
        input.finishedAt,
      )
  }

  private setItemId(callId: string, itemId: string): void {
    try {
      this.db
        .prepare('UPDATE studio_tool_calls SET item_id = ? WHERE id = ?')
        .run(itemId, callId)
    } catch {
      // Item linkage is best-effort metadata.
    }
  }

  private getCallRow(callId: string): ToolCallRow | undefined {
    return this.db
      .prepare('SELECT * FROM studio_tool_calls WHERE id = ?')
      .get(callId) as unknown as ToolCallRow | undefined
  }

  private writeJournalCall(
    cid: string,
    callId: string,
    payload: StudioToolCallPayload,
    body: string,
  ): string | undefined {
    try {
      const item = this.journal.appendItem(cid, {
        kind: 'activity',
        sourceType: 'studio_tool',
        sourceId: callId,
        sourceKey: `studio:tool-call:${callId}`,
        authorRef: 'system',
        body,
        payload: { ...payload } as unknown as Record<string, unknown>,
      })
      return item.id
    } catch {
      return undefined
    }
  }
}

function normalizeBaseUrl(value: string | undefined): string {
  const trimmed = typeof value === 'string' ? value.trim() : ''
  const base = trimmed || 'http://127.0.0.1:4080'
  return base.replace(/\/+$/, '')
}

function normalizePermissionMode(value: unknown): StudioSessionPermissionMode {
  return PERMISSION_MODES.includes(value as StudioSessionPermissionMode)
    ? (value as StudioSessionPermissionMode)
    : 'ask'
}

function normalizeTargetScope(value: unknown): SessionToolTargetScope | null {
  if (!isRecord(value)) return null
  const kind = typeof value.kind === 'string' ? value.kind.trim() : ''
  const id = typeof value.id === 'string' ? value.id.trim() : ''
  if (!kind || !id) return null
  const version =
    typeof value.version === 'number' && Number.isFinite(value.version) && value.version > 0
      ? Math.trunc(value.version)
      : undefined
  return { kind: kind.slice(0, 64), id: id.slice(0, 128), ...(version ? { version } : {}) }
}

function normalizeCategory(value: unknown): StudioToolCallCategory {
  return TOOL_CATEGORIES.includes(value as StudioToolCallCategory)
    ? (value as StudioToolCallCategory)
    : 'execute'
}

function normalizeDecision(value: unknown): 'approved' | 'denied' | 'auto' | null {
  return typeof value === 'string' && TOOL_DECISIONS.has(value)
    ? (value as 'approved' | 'denied' | 'auto')
    : null
}

function positiveTimeoutMs(value: unknown): number | undefined {
  const parsed =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim()
        ? Number(value.trim())
        : NaN
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined
  return Math.max(1, Math.trunc(parsed))
}

function parseTimeoutEnv(raw: string | undefined): number | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined
  return positiveTimeoutMs(raw)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorResult(text: string): McpToolCallResult {
  return {
    content: [{ type: 'text', text }],
    isError: true,
  }
}

function buildPayload(input: PayloadInput): StudioToolCallPayload {
  const payload: StudioToolCallPayload = {
    callId: input.callId,
    generationId: input.generationId,
    name: input.name,
    tool: `studio_${input.name}`,
    title: input.title,
    category: input.category,
    state: input.state,
    permissionMode: input.permissionMode,
    approvalRequired: input.approvalRequired,
    decision: input.decision,
    summary: input.summary,
    argsPreview: input.argsPreview,
  }
  if (input.resultPreview !== undefined) payload.resultPreview = input.resultPreview
  if (input.error !== undefined) payload.error = input.error
  if (input.durationMs !== undefined) payload.durationMs = input.durationMs
  if (input.decidedAt !== undefined) payload.decidedAt = input.decidedAt
  if (input.finishedAt !== undefined) payload.finishedAt = input.finishedAt
  return payload
}

const SENSITIVE_KEY_PATTERN =
  /password|passwd|secret|token|authorization|api[_-]?key|private[_-]?key|credential/i

function redactSensitiveValue(value: unknown, ancestors: WeakSet<object>): unknown {
  if (value === null) return null
  const type = typeof value
  if (type === 'string') return redactText(value as string)
  if (type === 'number' || type === 'boolean') return value
  if (type === 'bigint') return (value as bigint).toString()
  if (type !== 'object') return null
  const object = value as object
  if (ancestors.has(object)) return '[Circular]'
  ancestors.add(object)
  try {
    if (Array.isArray(object)) {
      return object.map((item) => redactSensitiveValue(item, ancestors))
    }
    const output: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(object as Record<string, unknown>)) {
      output[key] = SENSITIVE_KEY_PATTERN.test(key)
        ? '[REDACTED]'
        : redactSensitiveValue(entry, ancestors)
    }
    return output
  } finally {
    ancestors.delete(object)
  }
}

function safeJsonStringify(value: unknown): string {
  try {
    const serialized = JSON.stringify(redactSensitiveValue(value, new WeakSet<object>()))
    return serialized === undefined ? 'null' : serialized
  } catch {
    try {
      return String(value)
    } catch {
      return 'null'
    }
  }
}

function canonicalJson(value: unknown, ancestors: WeakSet<object>): string {
  if (value === null) return 'null'
  const type = typeof value
  if (type === 'string' || type === 'number' || type === 'boolean') {
    return JSON.stringify(value)
  }
  if (type === 'bigint') return JSON.stringify((value as bigint).toString())
  if (type !== 'object') return 'null'
  const object = value as object
  if (ancestors.has(object)) return '"[Circular]"'
  ancestors.add(object)
  try {
    if (Array.isArray(object)) {
      return `[${object.map((item) => canonicalJson(item, ancestors)).join(',')}]`
    }
    const record = object as Record<string, unknown>
    const parts: string[] = []
    for (const key of Object.keys(record).sort()) {
      const entry = record[key]
      if (entry === undefined || typeof entry === 'function' || typeof entry === 'symbol') {
        continue
      }
      parts.push(`${JSON.stringify(key)}:${canonicalJson(entry, ancestors)}`)
    }
    return `{${parts.join(',')}}`
  } finally {
    ancestors.delete(object)
  }
}

function hashToolArgs(args: Record<string, unknown>): string {
  try {
    return sha256(canonicalJson(args, new WeakSet<object>()))
  } catch {
    return sha256(safeJsonStringify(args))
  }
}

function redactText(raw: string): string {
  return raw
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{6,}\b/g, '[REDACTED]')
    .replace(
      /\b((?:api[_-]?key|authorization|access[_-]?token|refresh[_-]?token|token|password|passwd|secret|credential|private[_-]?key)\s*[:=]\s*)(["']?)([^\s"',;}\]]+)\2/gi,
      '$1$2[REDACTED]$2',
    )
    .replace(
      /([?&](?:token|api[_-]?key|key|secret|password|passwd|authorization|access_token)=)([^&\s#]+)/gi,
      '$1[REDACTED]',
    )
}

function sanitizeInlineText(raw: string, maxChars: number): string {
  const cleaned = redactText(raw).replace(/\s+/g, ' ').trim()
  return truncateWithEllipsis(cleaned, maxChars)
}

function truncateWithEllipsis(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  if (maxChars <= 1) return text.slice(0, Math.max(0, maxChars))
  return `${text.slice(0, maxChars - 1)}…`
}

function extractToolError(error: unknown): { code: string; message: string } {
  const normalize = (rawCode: string, rawMessage: string): { code: string; message: string } => {
    const code = rawCode ? sanitizeErrorCode(rawCode) : 'TOOL_FAILED'
    let message =
      sanitizeInlineText(rawMessage || '工具执行失败。', MAX_TOOL_ERROR_MESSAGE_CHARS) ||
      '工具执行失败。'
    const prefix = `[${code}] `
    if (message.startsWith(prefix)) {
      message = message.slice(prefix.length).trim() || '工具执行失败。'
    }
    return { code, message }
  }
  if (isRecord(error)) {
    const rawCode = typeof error.code === 'string' ? error.code : ''
    const rawMessage = typeof error.message === 'string' ? error.message : ''
    if (rawCode || rawMessage) return normalize(rawCode, rawMessage)
  }
  if (error instanceof Error) {
    return normalize('', error.message)
  }
  if (typeof error === 'string' && error.trim()) {
    return normalize('', error)
  }
  return { code: 'TOOL_FAILED', message: '工具执行失败。' }
}

function sanitizeErrorCode(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9_.-]+/g, '_')
    .slice(0, 64)
  return cleaned || 'TOOL_FAILED'
}
