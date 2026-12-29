import path from 'node:path'
import type { RelayDatabase } from '../db.js'
import type { EventBus } from '../events.js'
import type { ConversationJournal } from '../work-conversation/store.js'
import { mapConversation, type ConversationRow } from '../work-conversation/store.js'
import { makeId, nowIso, parseJson } from '../util.js'
import type {
  StudioSelectedTarget,
  StudioSessionPermissionMode,
  StudioTargetKind,
  StudioUsage,
} from '../types/studio.js'
import {
  FixtureReplyAdapter,
  OpenAICompatibleReplyAdapter,
  ReplyAdapterError,
  type ReplyAdapter,
  type ReplyAdapterRequest,
} from './reply-adapter.js'
import {
  prepareGenerationInput,
  resolveGenerationModel,
  StudioGenerationFailure,
  type TurnTargetSnapshot,
} from './generation-context.js'
import { resolveStudioModel } from './provider-runtime.js'
import {
  OPENCODE_GO_MODEL_ID,
  OPENCODE_GO_PROVIDER,
  OPENCODE_GO_REMOTE_MODEL,
  OpenCodeGoReplyAdapter,
} from './opencode-go-adapter.js'
import { BUILTIN_MAGPIE_OPENCODE_GO } from './opencode-go.js'
import type { GenerationRow, TurnRow } from './rows.js'
import type { StudioToolRuntimePort } from './session-tools/contract.js'
import { redactRuntimeText } from '../logs.js'

interface StudioLogger {
  info: (obj: unknown, message?: string) => void
  warn: (obj: unknown, message?: string) => void
  error: (obj: unknown, message?: string) => void
}

export interface WorkerDeps {
  db: RelayDatabase
  events: EventBus
  journal: ConversationJournal
  adapter?: ReplyAdapter
  opencodeGoAdapter?: ReplyAdapter
  logger?: StudioLogger
  chunkDelayMs?: number
  dataDir?: string
  providerTimeoutMs?: number
  providerMaxRetries?: number
  toolRuntime?: StudioToolRuntimePort
  /** Called after a generation is durably marked completed (used for group handoff). */
  onGenerationCompleted?: (input: {
    generationId: string
    conversationId: string
    turnId: string
    text: string
  }) => void
}

const LEASE_MS = 60_000
const MAX_GENERATION_REASONING_CHARS = 32_000
const EMPTY_USAGE: StudioUsage = {
  inputTokens: null,
  outputTokens: null,
  cachedInputTokens: null,
  generationMs: null,
  contextWindow: null,
  source: 'unknown',
}

export class StudioGenerationWorker {
  readonly workerId = makeId('SW')
  private readonly injectedAdapter: ReplyAdapter | undefined
  private readonly injectedOpenCodeGoAdapter: ReplyAdapter | undefined
  private readonly fixtureAdapter: FixtureReplyAdapter
  private readonly logger: StudioLogger
  private readonly dataDir: string | undefined
  private readonly providerTimeoutMs: number | undefined
  private readonly providerMaxRetries: number | undefined
  private toolRuntime: StudioToolRuntimePort | undefined
  private readonly active = new Map<string, Promise<void>>()
  private readonly controllers = new Map<string, AbortController>()
  private readonly launched = new Set<string>()
  private stopped = false
  private pollTimer: NodeJS.Timeout | undefined
  private pumpScheduled = false

  constructor(private readonly deps: WorkerDeps) {
    this.injectedAdapter = deps.adapter
    this.injectedOpenCodeGoAdapter = deps.opencodeGoAdapter
    this.fixtureAdapter = new FixtureReplyAdapter({ chunkDelayMs: deps.chunkDelayMs })
    this.logger = deps.logger ?? { info: () => {}, warn: () => {}, error: () => {} }
    this.dataDir = deps.dataDir
    this.providerTimeoutMs = deps.providerTimeoutMs
    this.providerMaxRetries = deps.providerMaxRetries
    this.toolRuntime = deps.toolRuntime
  }

  setToolRuntime(runtime: StudioToolRuntimePort | undefined): void {
    this.toolRuntime = runtime
  }

  get db(): RelayDatabase {
    return this.deps.db
  }

  get events(): EventBus {
    return this.deps.events
  }

  get journal(): ConversationJournal {
    return this.deps.journal
  }

  start(): void {
    this.stopped = false
    this.recoverInterrupted()
    this.pollTimer = setInterval(() => this.kick(), 200)
    this.pollTimer.unref?.()
    this.kick()
  }

  async close(): Promise<void> {
    this.stopped = true
    if (this.pollTimer) clearInterval(this.pollTimer)
    for (const controller of this.controllers.values()) controller.abort()
    await Promise.allSettled([...this.active.values()])
  }

  abort(generationId: string): void {
    this.controllers.get(generationId)?.abort()
  }

  kick(): void {
    if (this.stopped || this.pumpScheduled) return
    this.pumpScheduled = true
    queueMicrotask(() => {
      this.pumpScheduled = false
      this.pump()
    })
  }

  private pump(): void {
    if (this.stopped) return
    const rows = this.db
      .prepare(
        `SELECT * FROM studio_generations WHERE state = 'queued' ORDER BY created_at ASC, rowid ASC LIMIT 20`,
      )
      .all() as unknown as GenerationRow[]
    for (const row of rows) {
      if (this.launched.has(row.id)) continue
      this.launched.add(row.id)
      const promise = this.process(row.id)
        .catch((error) => {
          this.logger.error(
            { err: sanitizeErrorForLog(error), generationId: row.id },
            'Studio generation failed',
          )
        })
        .finally(() => {
          this.launched.delete(row.id)
          this.active.delete(row.id)
          this.kick()
        })
      this.active.set(row.id, promise)
    }
  }

  private recoverInterrupted(): void {
    const rows = this.db
      .prepare("SELECT * FROM studio_generations WHERE state IN ('streaming','stopping')")
      .all() as unknown as GenerationRow[]
    const now = nowIso()
    for (const row of rows) {
      this.db
        .prepare(
          `UPDATE studio_generations
           SET state = 'interrupted', revision = revision + 1, lease_owner = NULL, lease_until = NULL,
               ended_at = ?, error_json = ?
           WHERE id = ?`,
        )
        .run(
          now,
          JSON.stringify({
            code: 'INTERRUPTED',
            message: '服务重启，生成已中断。',
            retryable: true,
          }),
          row.id,
        )
      this.updateAnswerItem(row, {
        state: 'interrupted',
        error: { code: 'INTERRUPTED', message: '服务重启，生成已中断。' },
      })
    }
  }

  private async process(generationId: string): Promise<void> {
    const now = nowIso()
    const leaseUntil = new Date(Date.now() + LEASE_MS).toISOString()
    const claimed = this.db
      .prepare(
        `UPDATE studio_generations
         SET state = 'streaming', revision = revision + 1, lease_owner = ?, lease_until = ?,
             lease_epoch = lease_epoch + 1, started_at = COALESCE(started_at, ?)
         WHERE id = ? AND state = 'queued'`,
      )
      .run(this.workerId, leaseUntil, now, generationId)
    if (Number(claimed.changes) !== 1) return
    const generation = this.generationRow(generationId)
    if (!generation) return
    const turn = this.db
      .prepare('SELECT * FROM studio_turns WHERE id = ?')
      .get(generation.turn_id) as unknown as TurnRow | undefined
    if (!turn) {
      this.finalizeFailure(generation, {
        code: 'TURN_NOT_FOUND',
        message: '找不到对应的 Studio 轮次。',
        retryable: false,
      })
      return
    }
    const snapshot = parseJson<TurnTargetSnapshot>(turn.target_snapshot_json, {})
    const controller = new AbortController()
    this.controllers.set(generationId, controller)
    let accumulated = ''
    let accumulatedReasoning = ''
    let reasoningTruncated = false
    let toolSessionToken: string | undefined
    let toolSessionRuntime: StudioToolRuntimePort | undefined
    const updateFromDelta = async (chunk: string): Promise<void> => {
      const current = this.generationRow(generationId)
      if (!current) throw abortError()
      if (current.state === 'stopping' || current.state === 'stopped' || controller.signal.aborted) {
        throw abortError()
      }
      accumulated += chunk
      this.journal.appendItem(generation.cid, {
        kind: 'message',
        sourceType: 'studio_reply',
        sourceId: generationId,
        sourceKey: `studio:generation:${generationId}`,
        authorRef: `target:${turn.target_kind}:${turn.target_id}`,
        body: accumulated,
        payload: {
          turnId: turn.id,
          generationId,
          targetName: snapshot.name ?? turn.target_id,
          modelId: snapshot.modelId ?? null,
          state: 'streaming',
        },
      })
      this.touchLease(generationId)
    }
    const writeReasoning = (): void => {
      this.journal.appendItem(generation.cid, {
        kind: 'message',
        sourceType: 'studio_reply',
        sourceId: generationId,
        sourceKey: `studio:generation:${generationId}`,
        authorRef: `target:${turn.target_kind}:${turn.target_id}`,
        payload: {
          turnId: turn.id,
          generationId,
          targetName: snapshot.name ?? turn.target_id,
          modelId: snapshot.modelId ?? null,
          state: 'streaming',
          reasoning: accumulatedReasoning,
          ...(reasoningTruncated ? { reasoningTruncated: true } : {}),
        },
      })
      this.touchLease(generationId)
    }
    const updateFromReasoning = async (chunk: string): Promise<void> => {
      if (!chunk) return
      const current = this.generationRow(generationId)
      if (!current) throw abortError()
      if (current.state === 'stopping' || current.state === 'stopped' || controller.signal.aborted) {
        throw abortError()
      }
      if (accumulatedReasoning.length >= MAX_GENERATION_REASONING_CHARS) {
        if (!reasoningTruncated) {
          reasoningTruncated = true
          writeReasoning()
        }
        return
      }
      const slice = chunk.slice(0, MAX_GENERATION_REASONING_CHARS - accumulatedReasoning.length)
      if (!slice) return
      if (slice.length < chunk.length) reasoningTruncated = true
      accumulatedReasoning += slice
      writeReasoning()
    }
    try {
      const userItem = this.db
        .prepare(
          `SELECT body, seq, payload_json FROM work_conversation_items
           WHERE id = ? AND work_conversation_id = ?`,
        )
        .get(turn.user_item_id, generation.cid) as
        | { body: string | null; seq: number | bigint; payload_json: string }
        | undefined
      if (!userItem) {
        throw new StudioGenerationFailure('TURN_NOT_FOUND', '找不到对应的 Studio 用户消息。', false)
      }
      const model = resolveGenerationModel(this.db, snapshot)
      const input = prepareGenerationInput({
        db: this.db,
        generation,
        turn,
        snapshot,
        userItem,
        model,
        ...(this.dataDir !== undefined ? { dataDir: this.dataDir } : {}),
      })
      const adapter = this.selectAdapter(input.model)
      const target: StudioSelectedTarget = {
        kind: (snapshot.kind ?? turn.target_kind) as StudioTargetKind,
        id: snapshot.id ?? turn.target_id,
        version: Number(snapshot.version ?? turn.target_version),
        ...(snapshot.modelId ? { modelId: snapshot.modelId } : {}),
      }
      const roleInstructions = resolveRoleInstructions(this.db, turn, snapshot)
      const request: ReplyAdapterRequest = {
        generationId,
        target,
        targetName: snapshot.name ?? turn.target_id,
        model: {
          id: input.model.id,
          version: input.model.version,
          contextWindow: input.model.contextWindow,
          name: input.model.name,
          mimeTypes: input.model.mimeTypes,
          maxBytes: input.model.maxBytes,
          reasoningOptions: input.model.reasoningOptions,
        },
        body: input.body,
        history: input.history,
        ...(roleInstructions ? { roleInstructions } : {}),
        ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
        ...(input.attachments.length > 0 ? { attachments: input.attachments } : {}),
      }
      const runtime = this.toolRuntime
      if (!input.model.isFixture && runtime) {
        const permissionMode = resolveSessionPermissionMode(snapshot)
        const projectIds = resolveTurnProjectIds(this.db, turn.id, snapshot)
        const targetKind = String(snapshot.kind ?? turn.target_kind ?? '').trim()
        const targetId = String(snapshot.id ?? turn.target_id ?? '').trim()
        const targetVersion = Number(snapshot.version ?? turn.target_version)
        const targetScope =
          targetKind && targetId && Number.isFinite(targetVersion) && targetVersion > 0
            ? { kind: targetKind, id: targetId, version: Math.trunc(targetVersion) }
            : null
        try {
          const session = runtime.createSession({
            generationId,
            conversationId: generation.cid,
            turnId: turn.id,
            projectIds,
            permissionMode,
            ...(targetScope ? { target: targetScope } : {}),
          })
          if (
            !session ||
            typeof session.token !== 'string' ||
            !session.token ||
            typeof session.endpoint !== 'string' ||
            !session.endpoint
          ) {
            throw new Error('工具运行时会话信息无效。')
          }
          toolSessionToken = session.token
          toolSessionRuntime = runtime
          const probeGateway =
            this.injectedAdapter === undefined && this.injectedOpenCodeGoAdapter === undefined
          if (
            await shouldAttachToolSession(
              runtime,
              session.endpoint,
              controller.signal,
              probeGateway,
            )
          ) {
            request.toolSession = { endpoint: session.endpoint, permissionMode }
          }
        } catch (error) {
          if (toolSessionToken && toolSessionRuntime) {
            try {
              toolSessionRuntime.closeSession(toolSessionToken, 'generation_finished')
            } catch {
              // Best-effort cleanup of a partially created tool session.
            }
            toolSessionToken = undefined
            toolSessionRuntime = undefined
          }
          const message =
            error instanceof Error && error.message
              ? sanitizeMessage(error.message)
              : '无法初始化会话工具运行时。'
          throw new StudioGenerationFailure('TOOL_SESSION_FAILED', message, false)
        }
      }
      const result = await adapter.generate(
        request,
        controller.signal,
        updateFromDelta,
        updateFromReasoning,
      )
      const current = this.generationRow(generationId)
      if (!current) return
      if (current.state === 'stopping' || current.state === 'stopped' || controller.signal.aborted) {
        this.finalizeStopped(current, accumulated || result.text)
        return
      }
      const usage = normalizeUsage(result.usage, input.model.contextWindow)
      const completedAt = nowIso()
      const updated = this.db
        .prepare(
          `UPDATE studio_generations
           SET state = 'completed', revision = revision + 1, ended_at = ?, lease_owner = NULL,
               lease_until = NULL, usage_json = ?, provider_request_id = ?, error_json = NULL
           WHERE id = ? AND state = 'streaming'`,
        )
        .run(
          completedAt,
          JSON.stringify(usage),
          result.requestId ?? null,
          generationId,
        )
      if (Number(updated.changes) !== 1) {
        const latest = this.generationRow(generationId)
        if (latest && (latest.state === 'stopping' || latest.state === 'stopped')) {
          this.finalizeStopped(latest, accumulated || result.text)
        }
        return
      }
      const finalText = accumulated || result.text
      this.updateAnswerItem(generation, {
        state: 'completed',
        body: finalText,
        usage,
      })
      this.touchConversation(generation.cid)
      try {
        this.deps.onGenerationCompleted?.({
          generationId,
          conversationId: generation.cid,
          turnId: turn.id,
          text: finalText,
        })
      } catch (error) {
        this.logger.warn(
          { err: sanitizeErrorForLog(error), generationId, conversationId: generation.cid },
          'Studio generation completion hook failed',
        )
      }
    } catch (error) {
      const current = this.generationRow(generationId)
      if (!current) return
      if (
        (error as { name?: string })?.name === 'AbortError' ||
        current.state === 'stopping' ||
        current.state === 'stopped' ||
        controller.signal.aborted
      ) {
        this.finalizeStopped(current, accumulated)
        return
      }
      this.finalizeFailure(current, classifyGenerationError(error))
    } finally {
      if (toolSessionToken && toolSessionRuntime) {
        try {
          toolSessionRuntime.closeSession(toolSessionToken, 'generation_finished')
        } catch {
          // Closing a finished generation's tool session is idempotent and
          // must never mask the generation outcome.
        }
      }
      this.controllers.delete(generationId)
    }
  }

  private selectAdapter(model: { id: string; isFixture: boolean }): ReplyAdapter {
    if (this.injectedAdapter) return this.injectedAdapter
    if (model.id === OPENCODE_GO_MODEL_ID) {
      // Dedicated locally logged-in OpenCode Go CLI path, checked before any
      // fixture or resolveStudioModel fallback. Failures never downgrade.
      return this.selectOpenCodeGoAdapter(model.id)
    }
    if (model.isFixture) return this.fixtureAdapter
    let resolved: ReturnType<typeof resolveStudioModel>
    try {
      resolved = resolveStudioModel(this.db, model.id)
    } catch (error) {
      const record = isRecord(error) ? error : {}
      const code =
        typeof record.code === 'string' && record.code.trim()
          ? record.code.trim()
          : 'MODEL_UNAVAILABLE'
      const message =
        typeof record.message === 'string' && record.message.trim()
          ? sanitizeMessage(record.message)
          : `模型 ${model.id} 不可用。`
      throw new StudioGenerationFailure(code, message, false)
    }
    if (
      !resolved ||
      typeof resolved.endpoint !== 'string' ||
      !resolved.endpoint.trim() ||
      typeof resolved.remoteModel !== 'string' ||
      !resolved.remoteModel.trim()
    ) {
      throw new StudioGenerationFailure('MODEL_CONFIG_INVALID', '模型供应商配置不完整。', false)
    }
    if (resolved.protocol !== 'openai-compatible' && resolved.protocol !== 'openai-responses') {
      throw new StudioGenerationFailure(
        'CAPABILITY_UNSUPPORTED',
        `暂不支持协议 ${resolved.protocol}。`,
        false,
      )
    }
    const timeoutMs = this.providerTimeoutMs ?? environmentTimeoutMs()
    const options: ConstructorParameters<typeof OpenAICompatibleReplyAdapter>[0] = {
      endpoint: resolved.endpoint,
      ...(resolved.apiKey ? { apiKey: resolved.apiKey } : {}),
      remoteModel: resolved.remoteModel,
      protocol: resolved.protocol,
      ...(timeoutMs !== undefined ? { requestTimeoutMs: timeoutMs } : {}),
      ...(this.providerMaxRetries !== undefined ? { maxRetries: this.providerMaxRetries } : {}),
    }
    try {
      return new OpenAICompatibleReplyAdapter(options)
    } catch (error) {
      if (error instanceof ReplyAdapterError) throw error
      throw new StudioGenerationFailure('MODEL_CONFIG_INVALID', '模型供应商配置无效。', false)
    }
  }

  private selectOpenCodeGoAdapter(modelId: string): ReplyAdapter {
    const row = this.db
      .prepare(
        `SELECT provider, remote_model, enabled FROM studio_models
         WHERE id = ? ORDER BY version DESC LIMIT 1`,
      )
      .get(modelId) as
      | { provider: string; remote_model: string; enabled: number }
      | undefined
    if (
      !row ||
      Number(row.enabled) !== 1 ||
      row.provider !== OPENCODE_GO_PROVIDER ||
      row.remote_model !== OPENCODE_GO_REMOTE_MODEL
    ) {
      throw new StudioGenerationFailure(
        'MODEL_CONFIG_INVALID',
        `模型 ${modelId} 的固定 OpenCode Go 配置不匹配。`,
        false,
      )
    }
    if (this.injectedOpenCodeGoAdapter) return this.injectedOpenCodeGoAdapter
    // Legacy conversations still target the CLI model id. Prefer the enabled
    // built-in Magpie HTTP route for those turns; if the user disabled or
    // removed it, fall back to the local OpenCode CLI adapter unchanged.
    const builtinMagpie = this.selectBuiltinMagpieAdapter()
    if (builtinMagpie) return builtinMagpie
    const timeoutMs = this.providerTimeoutMs ?? environmentTimeoutMs()
    const dataDir = this.resolveStudioDataDir()
    return new OpenCodeGoReplyAdapter({
      ...(timeoutMs !== undefined ? { requestTimeoutMs: timeoutMs } : {}),
      ...(dataDir !== undefined ? { dataDir } : {}),
      logger: this.logger,
    })
  }

  private selectBuiltinMagpieAdapter(): ReplyAdapter | null {
    try {
      const resolved = resolveStudioModel(this.db, BUILTIN_MAGPIE_OPENCODE_GO.modelId)
      if (
        !resolved ||
        typeof resolved.endpoint !== 'string' ||
        !resolved.endpoint.trim() ||
        typeof resolved.remoteModel !== 'string' ||
        !resolved.remoteModel.trim()
      ) {
        return null
      }
      if (resolved.protocol !== 'openai-compatible' && resolved.protocol !== 'openai-responses') {
        return null
      }
      const timeoutMs = this.providerTimeoutMs ?? environmentTimeoutMs()
      const options: ConstructorParameters<typeof OpenAICompatibleReplyAdapter>[0] = {
        endpoint: resolved.endpoint,
        ...(resolved.apiKey ? { apiKey: resolved.apiKey } : {}),
        remoteModel: resolved.remoteModel,
        protocol: resolved.protocol,
        ...(timeoutMs !== undefined ? { requestTimeoutMs: timeoutMs } : {}),
        ...(this.providerMaxRetries !== undefined ? { maxRetries: this.providerMaxRetries } : {}),
      }
      return new OpenAICompatibleReplyAdapter(options)
    } catch {
      return null
    }
  }

  private resolveStudioDataDir(): string | undefined {
    if (typeof this.dataDir === 'string' && this.dataDir.trim()) {
      return path.resolve(this.dataDir.trim())
    }
    const filename = this.db.filename
    if (typeof filename === 'string' && filename && filename !== ':memory:') {
      return path.dirname(path.resolve(filename))
    }
    const fromEnv = process.env.RELAY_DATA_DIR?.trim()
    if (fromEnv) return path.resolve(fromEnv)
    return undefined
  }

  private finalizeStopped(generation: GenerationRow, partial: string): void {
    const now = nowIso()
    const updated = this.db
      .prepare(
        `UPDATE studio_generations
         SET state = 'stopped', revision = revision + 1, ended_at = ?, lease_owner = NULL,
             lease_until = NULL
         WHERE id = ? AND state IN ('streaming','stopping')`,
      )
      .run(now, generation.id)
    if (Number(updated.changes) !== 1) return
    this.updateAnswerItem(generation, { state: 'stopped', body: partial })
    this.touchConversation(generation.cid)
  }

  private finalizeFailure(
    generation: GenerationRow,
    error: { code: string; message: string; retryable: boolean },
  ): void {
    const now = nowIso()
    this.db
      .prepare(
        `UPDATE studio_generations
         SET state = 'failed', revision = revision + 1, ended_at = ?, lease_owner = NULL,
             lease_until = NULL, error_json = ?
         WHERE id = ? AND state IN ('queued','streaming','stopping')`,
      )
      .run(now, JSON.stringify(error), generation.id)
    this.updateAnswerItem(generation, { state: 'failed', error })
    this.touchConversation(generation.cid)
  }

  private touchLease(generationId: string): void {
    this.db
      .prepare('UPDATE studio_generations SET lease_until = ? WHERE id = ? AND lease_owner = ?')
      .run(new Date(Date.now() + LEASE_MS).toISOString(), generationId, this.workerId)
  }

  private updateAnswerItem(
    generation: GenerationRow,
    payload: Record<string, unknown> & { body?: string },
  ): void {
    const { body, ...rest } = payload
    this.journal.appendItem(generation.cid, {
      kind: 'message',
      sourceType: 'studio_reply',
      sourceId: generation.id,
      sourceKey: `studio:generation:${generation.id}`,
      ...(body !== undefined ? { body } : {}),
      payload: { ...rest, generationId: generation.id },
    })
  }

  private touchConversation(cid: string): void {
    this.db.prepare('UPDATE work_conversations SET updated_at = ? WHERE id = ?').run(nowIso(), cid)
    const row = this.db
      .prepare('SELECT * FROM work_conversations WHERE id = ?')
      .get(cid) as unknown as ConversationRow | undefined
    if (!row) return
    this.events.emit('conversation.updated', { conversation: mapConversation(row) }, { conversationId: cid })
  }

  private generationRow(generationId: string): GenerationRow | undefined {
    return this.db
      .prepare('SELECT * FROM studio_generations WHERE id = ?')
      .get(generationId) as unknown as GenerationRow | undefined
  }
}

/**
 * Resolve explicit role instructions from the exact selected Bot/Agent target
 * version stored in the turn snapshot. `studio_targets` is append-only per
 * version; never fall back to the latest profile or to display-only `bio`, so
 * later role edits and other roles cannot contaminate an accepted turn.
 */
function resolveRoleInstructions(
  db: RelayDatabase,
  turn: TurnRow,
  snapshot: TurnTargetSnapshot,
): string | undefined {
  const kind = snapshot.kind ?? turn.target_kind
  if (kind !== 'bot' && kind !== 'agent') return undefined
  const id = snapshot.id ?? turn.target_id
  const version = Number(snapshot.version ?? turn.target_version)
  if (typeof id !== 'string' || !id.trim() || !Number.isInteger(version) || version <= 0) {
    return undefined
  }
  const row = db
    .prepare(
      `SELECT config_json FROM studio_targets
       WHERE kind = ? AND id = ? AND version = ?`,
    )
    .get(kind, id, version) as { config_json?: string | null } | undefined
  if (!row) return undefined
  const config = parseJson<Record<string, unknown>>(row.config_json, {})
  const raw = config.instructions
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  return trimmed ? trimmed : undefined
}

function isHttpToolGateway(runtime: StudioToolRuntimePort): boolean {
  const candidate = runtime as unknown as Record<string, unknown>
  return (
    typeof candidate.assertActiveSession === 'function' &&
    typeof candidate.listTools === 'function'
  )
}

/**
 * The in-process gateway serves its loopback bridge from the same app server.
 * Fake/runtime ports and injected adapters are attached unconditionally; for the
 * default HTTP gateway path, skip attaching when the loopback bridge endpoint is
 * not currently reachable instead of converting every provider turn into a
 * bridge failure. The session itself is still created and closed by the caller.
 */
async function shouldAttachToolSession(
  runtime: StudioToolRuntimePort,
  endpoint: string,
  signal: AbortSignal,
  probeGateway: boolean,
): Promise<boolean> {
  if (!probeGateway || !isHttpToolGateway(runtime)) return true
  if (signal.aborted) return false
  try {
    const url = new URL(endpoint)
    url.pathname = `${url.pathname.replace(/\/+$/, '')}/tools`
    const timeout = AbortSignal.timeout(500)
    const response = await fetch(url.toString(), {
      method: 'GET',
      headers: { Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.any([signal, timeout]),
    })
    await response.body?.cancel().catch(() => {})
    return response.ok
  } catch {
    return false
  }
}

function resolveSessionPermissionMode(snapshot: TurnTargetSnapshot): StudioSessionPermissionMode {
  const value = snapshot.sessionPermission
  if (
    value === 'ask' ||
    value === 'accept_edits' ||
    value === 'approve_for_me' ||
    value === 'full_access'
  ) {
    return value
  }
  return 'ask'
}

function resolveTurnProjectIds(
  db: RelayDatabase,
  turnId: string,
  snapshot: TurnTargetSnapshot,
): string[] {
  const normalized = (value: unknown): string[] => {
    if (!Array.isArray(value)) return []
    const ids: string[] = []
    for (const entry of value) {
      if (typeof entry !== 'string') continue
      const trimmed = entry.trim()
      if (trimmed && !ids.includes(trimmed)) ids.push(trimmed)
    }
    return ids
  }
  try {
    const rows = db
      .prepare(
        'SELECT project_id FROM studio_turn_projects WHERE turn_id = ? ORDER BY position ASC',
      )
      .all(turnId) as Array<{ project_id?: unknown }>
    const fromTurn = normalized(rows.map((row) => row.project_id))
    if (fromTurn.length > 0) return fromTurn
  } catch {
    // Older test fixtures may not create the turn-project table.
  }
  return normalized(snapshot.projectIds)
}

function normalizeUsage(usage: StudioUsage | undefined, contextWindow: number | null): StudioUsage {
  if (!usage) return { ...EMPTY_USAGE, contextWindow }
  return {
    inputTokens: typeof usage.inputTokens === 'number' ? usage.inputTokens : null,
    outputTokens: typeof usage.outputTokens === 'number' ? usage.outputTokens : null,
    cachedInputTokens: typeof usage.cachedInputTokens === 'number' ? usage.cachedInputTokens : null,
    generationMs: typeof usage.generationMs === 'number' ? usage.generationMs : null,
    contextWindow: usage.contextWindow ?? contextWindow,
    source:
      usage.source === 'provider' || usage.source === 'estimate' || usage.source === 'unknown'
        ? usage.source
        : 'unknown',
  }
}

function classifyGenerationError(error: unknown): {
  code: string
  message: string
  retryable: boolean
} {
  if (error instanceof ReplyAdapterError || error instanceof StudioGenerationFailure) {
    return {
      code: sanitizeCode(error.code),
      message: sanitizeMessage(error.message),
      retryable: error.retryable,
    }
  }
  if (isRecord(error)) {
    if (typeof error.code === 'string' && typeof error.retryable === 'boolean') {
      return {
        code: sanitizeCode(error.code),
        message: sanitizeMessage(
          typeof error.message === 'string' && error.message ? error.message : '生成失败。',
        ),
        retryable: error.retryable,
      }
    }
    if (error.name === 'ApiError' || typeof error.code === 'string') {
      return {
        code: sanitizeCode(typeof error.code === 'string' ? error.code : 'GENERATION_FAILED'),
        message: sanitizeMessage(
          typeof error.message === 'string' && error.message ? error.message : '生成失败。',
        ),
        retryable: false,
      }
    }
  }
  return {
    code: 'GENERATION_FAILED',
    message: sanitizeMessage(error instanceof Error && error.message ? error.message : '生成失败。'),
    retryable: true,
  }
}

function sanitizeErrorForLog(error: unknown): Record<string, unknown> {
  if (error instanceof Error) {
    const record: Record<string, unknown> = isRecord(error) ? error : {}
    return {
      name: error.name,
      ...(typeof record.code === 'string' ? { code: sanitizeCode(record.code) } : {}),
      message: sanitizeMessage(error.message),
    }
  }
  return { message: sanitizeMessage(typeof error === 'string' ? error : '生成失败。') }
}

function sanitizeCode(code: string): string {
  const cleaned = code.replace(/[^A-Za-z0-9_.-]+/g, '_').slice(0, 64)
  return cleaned || 'GENERATION_FAILED'
}

function sanitizeMessage(message: string): string {
  const cleaned = redactRuntimeText(message)
    .replace(/\bBearer\s+\S+/gi, 'Bearer [REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{6,}\b/g, '[REDACTED]')
    .replace(/((?:api[_-]?key|authorization)\s*[:=]\s*)\S+/gi, '$1[REDACTED]')
    .replace(/\s+/g, ' ')
    .trim()
  return (cleaned || '生成失败。').slice(0, 500)
}

function environmentTimeoutMs(): number | undefined {
  const raw = process.env.MATRIX_STUDIO_HTTP_TIMEOUT_MS
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) return undefined
  const parsed = Number(raw.trim())
  if (!Number.isFinite(parsed)) return undefined
  return Math.min(600_000, Math.max(50, parsed))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function abortError(): Error {
  const error = new Error('Aborted')
  error.name = 'AbortError'
  return error
}
