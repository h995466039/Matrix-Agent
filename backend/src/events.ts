import type { RelayDatabase } from './db.js'
import type { RunEvent, TickerEvent } from './types.js'
import { makeId, nowIso } from './util.js'

export interface BroadcastEvent {
  seq: number
  type: string
  payload: unknown
  createdAt: string
  runId?: string | null
  missionId?: string | null
  projectId?: string | null
  conversationId?: string | null
}

export interface EventScope {
  runId?: string
  missionId?: string
  projectId?: string
  conversationId?: string
}

export interface StoredEvent extends BroadcastEvent {
  runId: string | null
  missionId: string | null
  projectId: string | null
  conversationId: string | null
}

type Listener = (event: BroadcastEvent) => void

export class EventBus {
  private readonly listeners = new Set<Listener>()
  private nextSeq: number

  constructor(private readonly db: RelayDatabase) {
    const row = this.db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM sse_events')
      .get() as { seq: number | bigint } | undefined
    this.nextSeq = Number(row?.seq ?? 0) + 1
  }

  emit(type: string, payload: unknown, scope: EventScope = {}): BroadcastEvent {
    const createdAt = nowIso()
    const seq = this.nextSeq++
    // Persist with an explicit sequence so transient events (raw log chunks)
    // can share the same monotonic stream without writing a row per line.
    this.db
      .prepare(
        `INSERT INTO sse_events(seq, event_type, payload_json, run_id, mission_id, project_id, conversation_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        seq,
        type,
        JSON.stringify(payload),
        scope.runId ?? null,
        scope.missionId ?? null,
        scope.projectId ?? null,
        scope.conversationId ?? null,
        createdAt,
      )
    const event: BroadcastEvent = {
      seq,
      type,
      payload,
      createdAt,
      runId: scope.runId ?? null,
      missionId: scope.missionId ?? null,
      projectId: scope.projectId ?? null,
      conversationId: scope.conversationId ?? null,
    }
    this.broadcast(event)
    return event
  }

  /**
   * Broadcast an event without keeping it in the replay table. Raw terminal
   * lines are high-volume and are re-read from the log file on reconnect, so
   * persisting every chunk only grew the database and slowed each write path.
   */
  emitTransient(type: string, payload: unknown, scope: EventScope = {}): BroadcastEvent {
    const event: BroadcastEvent = {
      seq: this.nextSeq++,
      type,
      payload,
      createdAt: nowIso(),
      runId: scope.runId ?? null,
      missionId: scope.missionId ?? null,
      projectId: scope.projectId ?? null,
      conversationId: scope.conversationId ?? null,
    }
    this.broadcast(event)
    return event
  }

  private broadcast(event: BroadcastEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event)
      } catch {
        // A disconnected or broken listener must never block state transitions.
      }
    }
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  replay(afterSeq: number, scope: EventScope = {}, limit = 5_000): StoredEvent[] {
    // A client may have seen a transient log-chunk sequence from a previous
    // process that was never persisted. Replaying from that cursor would hide
    // every new event, so restart from the beginning of retained history.
    const cursor = afterSeq > this.nextSeq - 1 ? 0 : afterSeq
    const clauses = ['seq > ?']
    const parameters: (string | number)[] = [cursor]
    if (scope.runId) {
      clauses.push('run_id = ?')
      parameters.push(scope.runId)
    }
    if (scope.missionId) {
      clauses.push('mission_id = ?')
      parameters.push(scope.missionId)
    }
    if (scope.projectId) {
      clauses.push('project_id = ?')
      parameters.push(scope.projectId)
    }
    if (scope.conversationId) {
      clauses.push('conversation_id = ?')
      parameters.push(scope.conversationId)
    }
    const rows = this.db
      .prepare(
        `SELECT seq, event_type, payload_json, created_at, run_id, mission_id, project_id, conversation_id
         FROM sse_events WHERE ${clauses.join(' AND ')} ORDER BY seq ASC LIMIT ?`,
      )
      .all(...parameters, Math.max(1, Math.min(limit, 20_000))) as Array<{
      seq: number
      event_type: string
      payload_json: string
      created_at: string
      run_id: string | null
      mission_id: string | null
      project_id: string | null
      conversation_id: string | null
    }>
    return rows.map((row) => ({
      seq: Number(row.seq),
      type: row.event_type,
      payload: JSON.parse(row.payload_json) as unknown,
      createdAt: row.created_at,
      runId: row.run_id,
      missionId: row.mission_id,
      projectId: row.project_id,
      conversationId: row.conversation_id,
    }))
  }

  appendRunEvent(
    runId: string,
    event: Omit<RunEvent, 'id' | 'time'> & { attemptId?: string },
  ): RunEvent {
    const run = this.db
      .prepare('SELECT mission_id, project_id, work_conversation_id FROM runs WHERE id = ?')
      .get(runId) as
      | { mission_id: string; project_id: string; work_conversation_id?: string | null }
      | undefined
    if (!run) throw new Error(`Cannot append event to unknown run ${runId}`)
    const id = makeId('EV')
    const time = nowIso()
    this.db
      .prepare(
        `INSERT INTO run_events(id, run_id, time, kind, text, text_en, detail, detail_en, tool, attempt_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        runId,
        time,
        event.kind,
        event.text,
        event.textEn ?? event.text,
        event.detail ?? null,
        event.detailEn ?? event.detail ?? null,
        event.tool ?? null,
        event.attemptId ?? null,
      )
    const runEvent: RunEvent = {
      id,
      time,
      kind: event.kind,
      text: event.text,
      textEn: event.textEn ?? event.text,
      ...(event.detail === undefined ? {} : { detail: event.detail }),
      ...(event.detailEn === undefined && event.detail === undefined
        ? {}
        : { detailEn: event.detailEn ?? event.detail }),
      ...(event.tool === undefined ? {} : { tool: event.tool }),
    }
    this.emit(
      'run.event.appended',
      { runId, event: runEvent },
      {
        runId,
        missionId: run.mission_id,
        projectId: run.project_id,
        ...(run.work_conversation_id ? { conversationId: run.work_conversation_id } : {}),
      },
    )
    return runEvent
  }

  emitTicker(input: {
    code: string
    text: string
    textEn: string
    runId?: string
    missionId?: string
    projectId?: string
  }): TickerEvent {
    const item: TickerEvent = {
      time: nowIso(),
      code: input.code,
      text: input.text,
      textEn: input.textEn,
      ...(input.runId ? { runId: input.runId } : {}),
    }
    this.db
      .prepare(
        `INSERT INTO ticker_events(time, code, text, text_en, run_id, mission_id, project_id)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        item.time,
        item.code,
        item.text,
        item.textEn,
        input.runId ?? null,
        input.missionId ?? null,
        input.projectId ?? null,
      )
    this.emit('ticker.emitted', { item }, input)
    return item
  }

  listTicker(limit: number): TickerEvent[] {
    const rows = this.db
      .prepare('SELECT time, code, text, text_en, run_id FROM ticker_events ORDER BY seq DESC LIMIT ?')
      .all(limit) as Array<{
      time: string
      code: string
      text: string
      text_en: string
      run_id: string | null
    }>
    return rows.map((row) => ({
      time: row.time,
      code: row.code,
      text: row.text,
      textEn: row.text_en,
      ...(row.run_id ? { runId: row.run_id } : {}),
    }))
  }
}
