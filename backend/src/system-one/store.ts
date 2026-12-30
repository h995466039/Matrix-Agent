import type { RelayDatabase } from '../db.js'
import { ApiError } from '../errors.js'
import { makeId, nowIso, parseJson, sha256 } from '../util.js'
import { initialSettings, normalizeConfig, type Config, type Profile, type Settings } from './config.js'
import type { RouteAdvice, reviewFinding } from './policy.js'
import type { BatchResult } from './adapter.js'
import type { TaskReview } from '../types/collab-assistance.js'

export type DecisionStatus = 'pending' | 'completed' | 'partial' | 'fallback' | 'stale' | 'unknown'
export interface DecisionResult {
  identity?: BatchResult['identity'] | 'mixed'
  resolvedModel?: string | null
  reportedModel?: string | null
  advice?: RouteAdvice | null
  findings?: ReturnType<typeof reviewFinding>[]
  quality?: Pick<TaskReview, 'finding' | 'checks'>
}

interface DecisionRow {
  id: string
  goal_input_id: string
  conversation_id: string
  stage: string
  settings_version: number
  profile_id: string
  snapshot_json: string
  status: DecisionStatus
  reason: string | null
  result_json: string | null
  selection_json: string | null
  elapsed_ms: number | null
  created_at: string
}

export function digest(value: unknown) {
  return sha256(JSON.stringify(value))
}

function summary(row: DecisionRow) {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    goalInputId: row.goal_input_id,
    stage: row.stage,
    settingsVersion: row.settings_version,
    profileId: row.profile_id,
    status: row.status,
    reason: row.reason,
    elapsedMs: row.elapsed_ms,
    createdAt: row.created_at,
    ...JSON.parse(row.snapshot_json),
    resolvedModel: null,
    advice: null,
    selectedIds: [],
    excludedIds: [],
    ...parseJson(row.result_json, {}),
    ...parseJson(row.selection_json, {}),
  }
}

export class DecisionStore {
  constructor(private db: RelayDatabase) {
    // A previous process may have sent a billable request without receiving a response.
    db.exec(`UPDATE studio_system_one_calls SET state = 'unknown' WHERE state = 'running';
      UPDATE studio_system_one_decisions SET status = 'unknown', reason = 'unknown' WHERE status = 'pending';`)
  }

  settings(): Settings {
    const row = this.db.prepare('SELECT version, config_json FROM studio_system_one_settings WHERE id = 1').get()
    if (!row) return initialSettings
    return { ...JSON.parse(String(row.config_json)), version: Number(row.version) }
  }

  spaces() {
    return this.db
      .prepare(
        `SELECT 'studio:' || id AS scopeKey, name FROM studio_spaces WHERE archived_at IS NULL
      UNION ALL SELECT 'legacy:' || id AS scopeKey, name FROM spaces ORDER BY name`,
      )
      .all() as { scopeKey: string; name: string }[]
  }

  checkVersion(expectedVersion: number) {
    const current = this.settings()
    if (current.version !== expectedVersion) {
      throw new ApiError(
        409,
        'VERSION_CONFLICT',
        '设置已更新，请重新加载。',
        'Settings have changed. Reload and try again.',
      )
    }
    return current
  }

  save(config: Config, expectedVersion: number, port: number) {
    return this.db.transaction(() => {
      const previous = this.checkVersion(expectedVersion)
      const normalized = normalizeConfig(config, previous, new Set(this.spaces().map((s) => s.scopeKey)), port)
      const version = expectedVersion + 1
      this.db
        .prepare(
          `INSERT INTO studio_system_one_settings (id, version, config_json, updated_at) VALUES (1, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET version = excluded.version, config_json = excluded.config_json, updated_at = excluded.updated_at`,
        )
        .run(version, JSON.stringify(normalized), nowIso())
      return { version, ...normalized }
    })
  }

  scope(conversationId: string) {
    const binding = this.db
      .prepare(
        `SELECT c.space_id AS space, b.space_id AS studio, b.space_version AS snapshot,
      s.version, s.archived_at, b.updated_at AS bindingTime, l.updated_at AS legacyVersion
      FROM work_conversations c LEFT JOIN studio_conversation_spaces b ON b.conversation_id = c.id
      LEFT JOIN studio_spaces s ON s.id = b.space_id LEFT JOIN spaces l ON l.id = c.space_id WHERE c.id = ?`,
      )
      .get(conversationId)
    if (!binding) return null
    let key: string | null = null
    if (binding.studio) {
      if (binding.space !== binding.studio || binding.archived_at || binding.snapshot !== binding.version)
        return null
      key = 'studio:' + binding.studio
    } else if (binding.space) {
      if (!binding.legacyVersion) return null
      key = 'legacy:' + binding.space
    }
    return {
      key,
      digest: digest([key, binding.snapshot, binding.bindingTime, binding.studio ? null : binding.legacyVersion]),
    }
  }

  captureScope(conversationId: string, goalInputId: string) {
    const scope = this.scope(conversationId)
    if (!scope) return
    this.db
      .prepare(
        `INSERT OR IGNORE INTO studio_system_one_scopes (goal_input_id, conversation_id, scope_key, scope_digest)
      VALUES (?, ?, ?, ?)`,
      )
      .run(goalInputId, conversationId, scope.key, scope.digest)
  }

  currentScope(conversationId: string, goalInputId: string) {
    const captured = this.db
      .prepare(`SELECT scope_digest FROM studio_system_one_scopes WHERE goal_input_id = ? AND conversation_id = ?`)
      .get(goalInputId, conversationId)
    const scope = this.scope(conversationId)
    return scope && captured?.scope_digest === scope.digest ? scope : null
  }

  start(
    input: { conversationId: string; goalInputId: string },
    stage: string,
    key: string,
    version: number,
    profile: Profile,
    snapshot: Record<string, unknown>,
  ) {
    const id = makeId('SOD')
    const now = nowIso()
    const inserted = this.db
      .prepare(
        `INSERT OR IGNORE INTO studio_system_one_decisions
      (id, dedupe_key, conversation_id, goal_input_id, stage, settings_version, profile_id, snapshot_json, status, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,'pending',?,?)`,
      )
      .run(
        id,
        key,
        input.conversationId,
        input.goalInputId,
        stage,
        version,
        profile.id,
        JSON.stringify(snapshot),
        now,
        now,
      )
    if (inserted.changes) return { id, existing: null }
    const previous = this.db
      .prepare('SELECT * FROM studio_system_one_decisions WHERE dedupe_key = ?')
      .get(key) as unknown as DecisionRow
    return { id: previous.id, existing: summary(previous) }
  }

  complete(id: string, status: DecisionStatus, reason: string | null, result: DecisionResult, elapsed: number) {
    const update = this.db
      .prepare(
        `UPDATE studio_system_one_decisions SET status=?, reason=?, result_json=?, elapsed_ms=?, updated_at=?
      WHERE id=? AND status='pending'`,
      )
      .run(status, reason, JSON.stringify(result), elapsed, nowIso(), id)
    return Boolean(update.changes)
  }

  recordSelection(id: string, selectedIds: string[], excludedIds: string[]) {
    this.db
      .prepare(
        `UPDATE studio_system_one_decisions SET selection_json = ?, updated_at = ? WHERE id = ? AND stage = 'route'`,
      )
      .run(JSON.stringify({ selectedIds, excludedIds }), nowIso(), id)
  }

  // A parallel plan can finish more steps than fit on a history page. Retain
  // the routing decision and the last review of each step of the current goal.
  preview(conversationId: string, settingsVersion: number) {
    const rows = this.db.prepare(`
      WITH ranked AS (
        SELECT *, ROW_NUMBER() OVER (
          PARTITION BY stage, json_extract(snapshot_json, '$.stepId') ORDER BY created_at DESC, rowid DESC
        ) AS position
        FROM studio_system_one_decisions
        WHERE conversation_id = ? AND settings_version = ?
          AND goal_input_id = (SELECT goal_input_id FROM studio_system_one_decisions WHERE conversation_id = ?
            ORDER BY created_at DESC, rowid DESC LIMIT 1)
      ) SELECT * FROM ranked WHERE position = 1 ORDER BY created_at DESC`)
      .all(conversationId, settingsVersion, conversationId) as unknown as DecisionRow[]
    return rows.map(summary)
  }

  list(filters: { conversationId?: string; profileId?: string; stage?: string; cursor?: number; limit?: number }) {
    const columns = { conversationId: 'conversation_id', profileId: 'profile_id', stage: 'stage' } as const
    const clauses: string[] = []
    const args: string[] = []
    for (const key of Object.keys(columns) as (keyof typeof columns)[]) {
      if (!filters[key]) continue
      clauses.push(columns[key] + ' = ?')
      args.push(filters[key])
    }
    const limit = filters.limit ?? 30
    const offset = filters.cursor ?? 0
    const rows = this.db
      .prepare(
        `SELECT * FROM studio_system_one_decisions WHERE ${clauses.join(' AND ')}
      ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`,
      )
      .all(...args, limit + 1, offset) as unknown as DecisionRow[]
    return { items: rows.slice(0, limit).map(summary), nextCursor: rows.length > limit ? offset + limit : null }
  }

  detail(id: string) {
    const row = this.db.prepare('SELECT * FROM studio_system_one_decisions WHERE id = ?').get(id) as unknown as
      | DecisionRow
      | undefined
    if (!row) throw new ApiError(404, 'RESOURCE_NOT_FOUND', '决策记录不存在。', 'Decision not found.')
    const calls = this.db
      .prepare(`SELECT state, result_json FROM studio_system_one_calls WHERE decision_id = ? ORDER BY rowid`)
      .all(id)
      .map((call) => ({ state: call.state, ...parseJson(call.result_json as string | null, {}) }))
    return { ...summary(row), calls }
  }

  reserve(key: string, decisionId: string | null, profile: Profile, request: unknown) {
    const requestDigest = digest(request)
    const row = this.db
      .prepare(
        `INSERT OR IGNORE INTO studio_system_one_calls
      (call_key, decision_id, profile_digest, request_digest, state, created_at) VALUES (?, ?, ?, ?, 'running', ?)`,
      )
      .run(key, decisionId, digest(profile), requestDigest, nowIso())
    if (row.changes) return null
    const call = this.db.prepare('SELECT * FROM studio_system_one_calls WHERE call_key = ?').get(key)!
    if (call.request_digest !== requestDigest)
      throw new ApiError(409, 'IDEMPOTENCY_KEY_REUSED', '请求内容已变化。', 'Request payload changed.')
    if (!call.result_json)
      throw new ApiError(409, 'IDEMPOTENCY_IN_PROGRESS', '请求已发送，请勿重复提交。', 'Request already submitted.')
    return JSON.parse(String(call.result_json))
  }

  finishCall(key: string, result: unknown, failed: boolean) {
    this.db
      .prepare(`UPDATE studio_system_one_calls SET state=?, result_json=? WHERE call_key=? AND state='running'`)
      .run(failed ? 'failed' : 'succeeded', JSON.stringify(result), key)
  }

  lastProbe(profile: Profile) {
    const row = this.db
      .prepare(
        `SELECT result_json FROM studio_system_one_calls WHERE decision_id IS NULL
      AND profile_digest = ? AND result_json IS NOT NULL ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(digest(profile))
    return row ? JSON.parse(String(row.result_json)) : null
  }
}
