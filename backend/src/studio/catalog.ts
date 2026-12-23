import type { RelayDatabase } from '../db.js'
import { ApiError } from '../errors.js'
import { nowIso, parseJson } from '../util.js'
import type {
  StudioCapabilities,
  StudioFeatures,
  StudioLimits,
  StudioModelDescriptor,
  StudioReasoningEffort,
  StudioRoute,
  StudioSelectedTarget,
  StudioTarget,
  StudioTargetKey,
  StudioTargetKind,
} from '../types/studio.js'

export const STUDIO_PROTOCOL = 1

export const STUDIO_FEATURES: StudioFeatures = {
  reply: true,
  task: true,
  attachProjects: true,
  stop: true,
  regenerate: true,
  directorySearch: false,
  evidence: true,
  scopedPlan: true,
  stepRetry: true,
  catalogWrite: true,
  directEngine: true,
  turnReasoning: true,
  visionInput: true,
  spaceBinding: true,
  fork: true,
  workflows: true,
  automations: true,
  skills: true,
  mcpClient: true,
  terminal: true,
  ssh: true,
  git: true,
  browser: true,
}

export const STUDIO_LIMITS: StudioLimits = {
  projects: 20,
  body: 40_000,
  refs: 50,
  attachments: 20,
}

const REASONING_OPTIONS: StudioReasoningEffort[] = ['auto', 'low', 'medium', 'high']

interface TargetRow {
  id: string
  kind: StudioTargetKind
  version: number
  name: string
  bio: string
  custom_agent_id: string | null
  model_ids_json: string
  default_model_id: string | null
  template_ref: string | null
  config_json: string
  enabled: number
  updated_at: string
}

interface ModelRow {
  id: string
  version: number
  provider: string
  remote_model: string
  endpoint_ref: string
  credential_ref: string | null
  limits_json: string
  probe_json: string
  enabled: number
  updated_at: string
}

function chatModel(version: number): StudioModelDescriptor {
  return {
    id: 'mdl-chat',
    version,
    name: '通用对话',
    routes: ['reply'],
    stream: 'token',
    canAbort: true,
    mimeTypes: [],
    maxBytes: 0,
    contextWindow: 131_072,
    reasoningOptions: REASONING_OPTIONS,
  }
}

function visionModel(version: number): StudioModelDescriptor {
  return {
    id: 'mdl-vision',
    version,
    name: '图文对话',
    routes: ['reply'],
    stream: 'token',
    canAbort: true,
    mimeTypes: ['image/png', 'image/jpeg', 'image/webp'],
    maxBytes: 8 * 1024 * 1024,
    contextWindow: 131_072,
    reasoningOptions: REASONING_OPTIONS,
  }
}

export function catalogRevision(db: RelayDatabase): number {
  const row = db
    .prepare("SELECT value FROM schema_meta WHERE key = 'studio_catalog_revision'")
    .get() as { value: string } | undefined
  return Math.max(1, Number(row?.value ?? 1) || 1)
}

function bumpCatalogRevision(db: RelayDatabase): number {
  const next = catalogRevision(db) + 1
  db.prepare(
    `INSERT INTO schema_meta(key, value) VALUES ('studio_catalog_revision', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(String(next))
  return next
}

/**
 * Seed the deterministic fixture catalog once. Real providers/models can be
 * appended through the Studio catalog endpoints in later milestones.
 */
export function seedStudioCatalog(db: RelayDatabase): void {
  const seeded = db
    .prepare("SELECT value FROM schema_meta WHERE key = 'studio_catalog_seeded'")
    .get() as { value: string } | undefined
  if (seeded?.value === STUDIO_PROTOCOL.toString()) return
  const now = nowIso()
  db.transaction(() => {
    const model = chatModel(1)
    db.prepare(
      `INSERT OR IGNORE INTO studio_models(
        id, version, provider, remote_model, endpoint_ref, credential_ref, limits_json, probe_json, enabled, updated_at
      ) VALUES (?, ?, 'fixture', 'fixture-chat', 'fixture://chat', NULL, ?, ?, 1, ?)`,
    ).run(
      model.id,
      model.version,
      JSON.stringify({
        contextWindow: model.contextWindow,
        mimeTypes: model.mimeTypes,
        maxBytes: model.maxBytes,
        routes: model.routes,
        stream: model.stream,
      }),
      JSON.stringify({ state: 'ok', checkedAt: now, source: 'fixture' }),
      now,
    )
    const vision = visionModel(1)
    db.prepare(
      `INSERT OR IGNORE INTO studio_models(
        id, version, provider, remote_model, endpoint_ref, credential_ref, limits_json, probe_json, enabled, updated_at
      ) VALUES (?, ?, 'fixture', 'fixture-vision', 'fixture://vision', NULL, ?, ?, 1, ?)`,
    ).run(
      vision.id,
      vision.version,
      JSON.stringify({
        contextWindow: vision.contextWindow,
        mimeTypes: vision.mimeTypes,
        maxBytes: vision.maxBytes,
        routes: vision.routes,
        stream: vision.stream,
      }),
      JSON.stringify({ state: 'ok', checkedAt: now, source: 'fixture' }),
      now,
    )
    const models = [model, vision]
    const targets: Array<{
      id: string
      kind: StudioTargetKind
      version: number
      name: string
      bio: string
      routes: StudioRoute[]
      reason?: string | null
      models: StudioModelDescriptor[]
      defaultModelId: string | null
      harness?: 'PI' | 'DSH' | 'OPENCODE'
      reasoningOptions?: StudioReasoningEffort[]
    }> = [
      {
        id: 'mdl-chat',
        kind: 'model',
        version: 1,
        name: '通用对话',
        bio: '本地模型对话目标（fixture 适配器）',
        routes: ['reply'],
        models,
        defaultModelId: 'mdl-chat',
        reasoningOptions: REASONING_OPTIONS,
      },
      {
        id: 'mdl-vision',
        kind: 'model',
        version: 1,
        name: '图文对话',
        bio: '支持图文输入的本地模型对话目标（fixture 适配器）',
        routes: ['reply'],
        models: [vision],
        defaultModelId: 'mdl-vision',
        reasoningOptions: REASONING_OPTIONS,
      },
      {
        id: 'ag-qh',
        kind: 'agent',
        version: 1,
        name: '青禾',
        bio: '负责支付与只读核对的角色',
        routes: ['reply', 'task'],
        models,
        defaultModelId: 'mdl-chat',
        harness: 'DSH',
        reasoningOptions: REASONING_OPTIONS,
      },
      {
        id: 'bot-release',
        kind: 'bot',
        version: 1,
        name: '发布简报',
        bio: '整理已公开材料的审查/发布助手',
        routes: ['reply'],
        models,
        defaultModelId: 'mdl-chat',
      },
      {
        id: 'matrix',
        kind: 'team',
        version: 1,
        name: 'Matrix',
        bio: '协调员：普通回复提供分工建议，任务路线协调多仓工程',
        routes: ['reply', 'task'],
        models: [],
        defaultModelId: null,
      },
      {
        id: 'eng-pi',
        kind: 'engine',
        version: 1,
        name: 'Pi',
        bio: '本机编码引擎（开放普通回复与工程任务路线）',
        routes: ['reply', 'task'],
        reason: null,
        models,
        defaultModelId: 'mdl-chat',
        harness: 'PI',
      },
    ]
    for (const target of targets) {
      db.prepare(
        `INSERT OR IGNORE INTO studio_targets(
          id, kind, version, name, bio, custom_agent_id, model_ids_json, default_model_id,
          template_ref, config_json, enabled, updated_at
        ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, NULL, ?, 1, ?)`,
      ).run(
        target.id,
        target.kind,
        target.version,
        target.name,
        target.bio,
        JSON.stringify(target.models.map((item) => item.id)),
        target.defaultModelId,
        JSON.stringify({
          routes: target.routes,
          reason: target.reason ?? null,
          harness: target.harness ?? null,
          models: target.models,
          ...(target.reasoningOptions ? { reasoningOptions: target.reasoningOptions } : {}),
        }),
        now,
      )
    }
    db.prepare(
      `INSERT INTO schema_meta(key, value) VALUES ('studio_catalog_seeded', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).run(String(STUDIO_PROTOCOL))
    db.prepare(
      `INSERT INTO schema_meta(key, value) VALUES ('studio_catalog_revision', '1')
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).run()
  })
}

export function capabilities(db: RelayDatabase): StudioCapabilities {
  seedStudioCatalog(db)
  return {
    protocol: STUDIO_PROTOCOL,
    features: { ...STUDIO_FEATURES },
    limits: { ...STUDIO_LIMITS },
    catalogRevision: catalogRevision(db),
  }
}

function mapTargetRow(db: RelayDatabase, row: TargetRow, conversationId?: string): StudioTarget {
  const config = parseJson<{
    routes?: StudioRoute[]
    reason?: string | null
    harness?: StudioTarget['harness']
    models?: StudioModelDescriptor[]
    reasoningOptions?: StudioReasoningEffort[]
  }>(row.config_json, {})
  const bindings = conversationId
    ? (
        db
          .prepare(
            `SELECT project_id, id FROM work_conversation_members
             WHERE work_conversation_id = ? AND state = 'active' ORDER BY created_at ASC`,
          )
          .all(conversationId) as Array<{ project_id: string; id: string }>
      ).map((member) => ({ projectId: member.project_id, memberId: member.id }))
    : []
  const hasBinding = (row.kind === 'agent' || row.kind === 'engine') && row.id !== 'eng-pi'
  return {
    kind: row.kind,
    id: row.id,
    version: Number(row.version),
    name: row.name,
    bio: row.bio,
    harness: config.harness ?? null,
    routes: config.routes ?? [],
    reason: config.reason ?? null,
    defaultModelId: row.default_model_id,
    ...(config.reasoningOptions ? { reasoningOptions: config.reasoningOptions } : {}),
    models: (config.models ?? []).map((model) => ({
      ...model,
      version: Number(model.version),
    })),
    bindings: hasBinding
      ? bindings.map((binding) => ({ ...binding, memberId: null }))
      : bindings,
  }
}

export function listStudioTargets(
  db: RelayDatabase,
  query: {
    conversationId?: string
    kind?: StudioTargetKind
    q?: string
    limit?: number
    cursor?: string
  },
): { catalogRevision: number; items: StudioTarget[]; nextCursor: string | null } {
  seedStudioCatalog(db)
  const clauses = ['enabled = 1']
  const params: Array<string | number> = []
  if (query.kind) {
    clauses.push('kind = ?')
    params.push(query.kind)
  }
  if (query.q?.trim()) {
    const like = `%${query.q.trim().toLowerCase()}%`
    clauses.push('(lower(id) LIKE ? OR lower(name) LIKE ? OR lower(bio) LIKE ?)')
    params.push(like, like, like)
  }
  const limit = Math.max(1, Math.min(query.limit ?? 50, 100))
  const offset = query.cursor && /^\d+$/.test(query.cursor) ? Number(query.cursor) : 0
  const rows = db
    .prepare(
      `SELECT * FROM studio_targets WHERE ${clauses.join(' AND ')}
       ORDER BY CASE kind WHEN 'model' THEN 0 WHEN 'engine' THEN 1 WHEN 'agent' THEN 2
         WHEN 'bot' THEN 3 ELSE 4 END, name ASC, id ASC, version DESC
       LIMIT ? OFFSET ?`,
    )
    .all(...params, limit + 1, offset) as unknown as TargetRow[]
  const hasMore = rows.length > limit
  if (hasMore) rows.pop()
  return {
    catalogRevision: catalogRevision(db),
    items: rows.map((row) => mapTargetRow(db, row, query.conversationId)),
    nextCursor: hasMore ? String(offset + limit) : null,
  }
}

export function requireTarget(
  db: RelayDatabase,
  key: StudioSelectedTarget,
  conversationId?: string,
): StudioTarget {
  seedStudioCatalog(db)
  const row = db
    .prepare('SELECT * FROM studio_targets WHERE kind = ? AND id = ? AND version = ? AND enabled = 1')
    .get(key.kind, key.id, key.version) as unknown as TargetRow | undefined
  if (!row) {
    throw new ApiError(
      409,
      'TARGET_CHANGED',
      `目标 ${key.kind}:${key.id}@${key.version} 已变化或不可用。`,
      `Target ${key.kind}:${key.id}@${key.version} changed or is unavailable.`,
      { target: { kind: key.kind, id: key.id, version: key.version } },
    )
  }
  const target = mapTargetRow(db, row, conversationId)
  if (key.modelId) {
    if (key.kind === 'model' || key.kind === 'team') {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        '该目标不能单独指定 modelId。',
        'This target does not accept a modelId override.',
      )
    }
    const chosen = target.models.find((model) => model.id === key.modelId)
    if (!chosen) {
      throw new ApiError(
        409,
        'TARGET_CHANGED',
        `目标 ${key.id} 不支持模型 ${key.modelId}。`,
        `Target ${key.id} does not support model ${key.modelId}.`,
        { modelId: key.modelId },
      )
    }
  }
  return target
}

export function targetKeyOf(target: StudioSelectedTarget): StudioTargetKey {
  return { kind: target.kind, id: target.id, version: target.version }
}

export function updateCatalogRevision(db: RelayDatabase): number {
  return bumpCatalogRevision(db)
}
