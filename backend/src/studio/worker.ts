import type { RelayDatabase } from '../db.js'
import type { EventBus } from '../events.js'
import type { ConversationJournal } from '../work-conversation/store.js'
import { mapConversation, type ConversationRow } from '../work-conversation/store.js'
import { makeId, nowIso, parseJson } from '../util.js'
import type { StudioSelectedTarget, StudioTargetKind } from '../types/studio.js'
import { FixtureReplyAdapter, type ReplyAdapter } from './reply-adapter.js'
import type { GenerationRow, TurnRow } from './rows.js'

interface StudioLogger {
  info: (obj: unknown, message?: string) => void
  warn: (obj: unknown, message?: string) => void
  error: (obj: unknown, message?: string) => void
}

interface WorkerDeps {
  db: RelayDatabase
  events: EventBus
  journal: ConversationJournal
  adapter?: ReplyAdapter
  logger?: StudioLogger
  chunkDelayMs?: number
}

interface AnswerPayload {
  turnId?: string
  generationId?: string
  targetName?: string
  modelId?: string
  state?: string
}

const LEASE_MS = 60_000

export class StudioGenerationWorker {
  readonly workerId = makeId('SW')
  private readonly adapter: ReplyAdapter
  private readonly logger: StudioLogger
  private readonly active = new Map<string, Promise<void>>()
  private readonly controllers = new Map<string, AbortController>()
  private readonly launched = new Set<string>()
  private stopped = false
  private pollTimer: NodeJS.Timeout | undefined
  private pumpScheduled = false

  constructor(private readonly deps: WorkerDeps) {
    this.adapter = deps.adapter ?? new FixtureReplyAdapter({ chunkDelayMs: deps.chunkDelayMs })
    this.logger = deps.logger ?? { info: () => {}, warn: () => {}, error: () => {} }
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
          this.logger.error({ err: error, generationId: row.id }, 'Studio generation failed')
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
    const snapshot = parseJson<{
      name?: string
      kind?: string
      id?: string
      version?: number
      modelId?: string | null
      models?: Array<{ id: string; version: number; contextWindow: number | null }>
      body?: string
    }>(turn.target_snapshot_json, {})
    const userItem = this.db
      .prepare('SELECT body FROM work_conversation_items WHERE id = ?')
      .get(turn.user_item_id) as { body: string | null } | undefined
    const body = userItem?.body ?? snapshot.body ?? ''
    const model = snapshot.models?.find((item) => item.id === snapshot.modelId) ??
      snapshot.models?.[0] ?? { id: 'mdl-chat', version: 1, contextWindow: 131_072 }
    const controller = new AbortController()
    this.controllers.set(generationId, controller)
    let accumulated = ''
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
    try {
      const target: StudioSelectedTarget = {
        kind: (snapshot.kind ?? turn.target_kind) as StudioTargetKind,
        id: snapshot.id ?? turn.target_id,
        version: Number(snapshot.version ?? turn.target_version),
        ...(snapshot.modelId ? { modelId: snapshot.modelId } : {}),
      }
      const result = await this.adapter.generate(
        {
          generationId,
          target,
          targetName: snapshot.name ?? turn.target_id,
          model: {
            id: model.id,
            version: Number(model.version),
            contextWindow: model.contextWindow ?? null,
          },
          body,
          history: [],
        },
        controller.signal,
        updateFromDelta,
      )
      const current = this.generationRow(generationId)
      if (!current) return
      if (current.state === 'stopping' || current.state === 'stopped' || controller.signal.aborted) {
        this.finalizeStopped(current, accumulated)
        return
      }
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
          JSON.stringify(result.usage),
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
      this.updateAnswerItem(generation, {
        state: 'completed',
        body: accumulated || result.text,
        usage: result.usage,
      })
      this.touchConversation(generation.cid)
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
      this.finalizeFailure(current, {
        code: 'GENERATION_FAILED',
        message: error instanceof Error ? error.message : '生成失败',
        retryable: true,
      })
    } finally {
      this.controllers.delete(generationId)
    }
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

function abortError(): Error {
  const error = new Error('Aborted')
  error.name = 'AbortError'
  return error
}
