import type { RelayDatabase } from '../db.js'
import { ApiError } from '../errors.js'
import { nowIso, parseJson } from '../util.js'
import {
  isOpencodeCliInstalled,
  isReservedOpencodeGoModelId,
  OPENCODE_GO_MODEL_ID,
  OPENCODE_GO_MODEL_NAME,
  OPENCODE_GO_PROVIDER,
  OPENCODE_GO_REMOTE_MODEL,
  OPENCODE_GO_TARGET_BIO,
  opencodeGoModelLimits,
  opencodeGoTargetConfig,
} from './opencode-go.js'
import type {
  StudioCapabilities,
  StudioEngineAvailability,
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
import { DEFAULT_REASONING_OPTIONS } from './reasoning.js'

export const STUDIO_PROTOCOL = 1

/**
 * Demo/fixture catalog opt-in. Production installations start with a clean
 * catalog (no fake models, agents, bots or reply templates). Tests, local
 * demos and screenshot fixtures can opt in by setting this environment flag.
 */
export const STUDIO_DEMO_CATALOG_ENV = 'RELAY_STUDIO_DEMO_CATALOG'

export function isStudioDemoCatalogEnabled(): boolean {
  const raw = process.env[STUDIO_DEMO_CATALOG_ENV]?.trim().toLowerCase()
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on'
}

// Keep legacy rows available for history without offering them for new work.
// Apply this predicate before pagination and before choosing a default worker.
export function enabledStudioTargetCondition(): string {
  if (isStudioDemoCatalogEnabled()) return 'enabled = 1'
  return `enabled = 1 AND (
    kind IN ('engine', 'team') OR
    CASE WHEN kind = 'model' THEN id ELSE COALESCE(default_model_id, '') END NOT IN (
      SELECT id FROM studio_models AS m
      WHERE (provider = 'fixture' OR endpoint_ref LIKE 'fixture://%')
        AND version = (SELECT MAX(version) FROM studio_models WHERE id = m.id)
      UNION SELECT 'mdl-chat' UNION SELECT 'mdl-vision'
    )
  )`
}

// Older catalogs gave built-in tools an ordinary reply route backed by a local
// template. Keep the tools available for engineering work in production.
export function productionTaskTarget(row: {
  kind: string
  id: string
  default_model_id: string | null
}): Pick<StudioTarget, 'bio' | 'routes' | 'models' | 'defaultModelId'> | null {
  if (isStudioDemoCatalogEnabled()) return null
  const matrix = row.kind === 'team' && row.id === 'matrix' && !row.default_model_id
  const legacyEngine = row.kind === 'engine' &&
    (row.default_model_id === 'mdl-chat' || row.default_model_id === 'mdl-vision')
  if (!matrix && !legacyEngine) return null
  return {
    bio: matrix ? '协调多个项目的工程任务' : '本机编码引擎',
    routes: ['task'],
    models: [],
    defaultModelId: null,
  }
}

export const STUDIO_FEATURES: StudioFeatures = {
  systemOne: true,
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
  // Ordinary reply conversations can branch into an independent copy; forks
  // create real independent Git worktrees/branches per member repository.
  branch: true,
  fork: true,
  workflows: true,
  automations: true,
  skills: true,
  // Real local executors are wired for terminal, browser, SSH, workspace
  // editing, Git, tool excerpts and controlled stdio/HTTP MCP clients.
  mcpClient: true,
  terminal: true,
  ssh: true,
  // Git status/diff/history are real read-only operations.
  git: true,
  browser: true,
  // Multi-project / multi-agent workspace collaboration (SPEC v0.1 P0).
  agentCatalog: true,
  agentSessions: true,
  fleet: true,
  workspaces: true,
  collab: true,
  chromiumBrowser: true,
  browserSnapshots: true,
  // Declarative plugin dev toolchain is reserved for P2.
  pluginToolchain: false,
}

export const STUDIO_LIMITS: StudioLimits = {
  projects: 20,
  body: 40_000,
  refs: 50,
  attachments: 20,
}

const REASONING_OPTIONS: StudioReasoningEffort[] = [...DEFAULT_REASONING_OPTIONS]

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
interface BuiltinTargetSeed {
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
}

function builtinEngineTargets(
  models: StudioModelDescriptor[],
  options: { taskOnly?: boolean } = {},
): BuiltinTargetSeed[] {
  const taskOnly = options.taskOnly === true
  const routes: StudioRoute[] = taskOnly ? ['task'] : ['reply', 'task']
  const targetModels = taskOnly ? [] : models
  const defaultModelId = taskOnly ? null : 'mdl-chat'
  const replyBio = taskOnly
    ? '本机编码引擎（工程任务路线）'
    : '本机编码引擎（开放普通回复与工程任务路线）'
  return [
    {
      id: 'eng-pi',
      kind: 'engine',
      version: 1,
      name: 'Pi',
      bio: replyBio,
      routes,
      reason: null,
      models: targetModels,
      defaultModelId,
      harness: 'PI',
    },
    {
      id: 'eng-dsh',
      kind: 'engine',
      version: 1,
      name: 'DSH',
      bio: replyBio,
      routes,
      reason: null,
      models: targetModels,
      defaultModelId,
      harness: 'DSH',
    },
    {
      id: 'eng-opencode',
      kind: 'engine',
      version: 1,
      name: 'OpenCode',
      bio: taskOnly
        ? '本机 OpenCode CLI 工程引擎（工程任务路线，需 OpenCode v2 且只读隔离探测通过）'
        : '本机 OpenCode CLI 工程引擎（需 OpenCode v2 且只读隔离探测通过）',
      routes,
      reason: null,
      models: targetModels,
      defaultModelId,
      harness: 'OPENCODE',
    },
  ]
}

function matrixTeamTarget(): BuiltinTargetSeed {
  return {
    id: 'matrix',
    kind: 'team',
    version: 1,
    name: 'Matrix',
    bio: '协调员：普通回复提供分工建议，任务路线协调多仓工程',
    routes: ['reply', 'task'],
    models: [],
    defaultModelId: null,
  }
}

function updateBuiltinEngineTarget(
  db: RelayDatabase,
  target: BuiltinTargetSeed,
  now: string,
): void {
  db.prepare(
    `UPDATE studio_targets
     SET bio = ?, model_ids_json = ?, default_model_id = ?, config_json = ?, updated_at = ?
     WHERE kind = 'engine' AND id = ? AND version = ?`,
  ).run(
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
    target.id,
    target.version,
  )
}

function insertBuiltinTarget(db: RelayDatabase, target: BuiltinTargetSeed, now: string): number {
  const result = db.prepare(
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
  return Number(result.changes)
}

function ensureBuiltinEngineTargets(db: RelayDatabase, taskOnly = false): void {
  const models = taskOnly ? [] : [chatModel(1), visionModel(1)]
  const now = nowIso()
  db.transaction(() => {
    let inserted = 0
    for (const target of builtinEngineTargets(models, { taskOnly })) {
      inserted += insertBuiltinTarget(db, target, now)
    }
    if (inserted > 0) bumpCatalogRevision(db)
  })
}

function tableExists(db: RelayDatabase, name: string): boolean {
  return Boolean(
    db
      .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(name),
  )
}

function setSeedMode(db: RelayDatabase, mode: 'production' | 'demo' | 'legacy'): void {
  db.prepare(
    `INSERT INTO schema_meta(key, value) VALUES ('studio_catalog_seed_mode', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(mode)
}

/**
 * Upgrade a previously seeded pristine demo catalog into the production
 * catalog when no user data depends on the fixture rows yet. Databases with
 * conversations, custom providers/models/targets/profiles keep their data and
 * are only marked legacy so we never delete user state.
 */
function migratePristineDemoCatalog(db: RelayDatabase): void {
  const conversationCount = Number(
    (
      db.prepare('SELECT COUNT(*) AS count FROM studio_conversations').get() as {
        count: number
      }
    ).count,
  )
  if (conversationCount > 0) {
    setSeedMode(db, 'legacy')
    return
  }
  if (tableExists(db, 'studio_providers')) {
    const providerCount = Number(
      (
        db.prepare('SELECT COUNT(*) AS count FROM studio_providers').get() as {
          count: number
        }
      ).count,
    )
    if (providerCount > 0) {
      setSeedMode(db, 'legacy')
      return
    }
  }
  const modelRows = db
    .prepare('SELECT id, provider FROM studio_models')
    .all() as Array<{ id: string; provider: string }>
  if (
    modelRows.some(
      (row) => row.provider !== 'fixture' && row.id !== OPENCODE_GO_MODEL_ID,
    )
  ) {
    setSeedMode(db, 'legacy')
    return
  }
  const builtinTargetIds = new Set([
    'mdl-chat',
    'mdl-vision',
    'ag-qh',
    'bot-release',
    'matrix',
    'eng-pi',
    'eng-dsh',
    'eng-opencode',
    OPENCODE_GO_MODEL_ID,
  ])
  const targetRows = db.prepare('SELECT id FROM studio_targets').all() as Array<{ id: string }>
  if (targetRows.some((row) => !builtinTargetIds.has(row.id))) {
    setSeedMode(db, 'legacy')
    return
  }
  if (tableExists(db, 'studio_profiles')) {
    const builtinProfileIds = new Set(['ag-qh', 'bot-release'])
    const profileRows = db.prepare('SELECT id, version FROM studio_profiles').all() as Array<{
      id: string
      version: number
    }>
    if (profileRows.some((row) => !builtinProfileIds.has(row.id) || row.version > 1)) {
      setSeedMode(db, 'legacy')
      return
    }
  }

  const now = nowIso()
  db.transaction(() => {
    db.prepare("DELETE FROM studio_targets WHERE id IN ('mdl-chat', 'mdl-vision', 'ag-qh', 'bot-release')").run()
    db.prepare("DELETE FROM studio_models WHERE provider = 'fixture' OR id IN ('mdl-chat', 'mdl-vision')").run()
    if (tableExists(db, 'studio_profiles')) {
      db.prepare("DELETE FROM studio_profiles WHERE id IN ('ag-qh', 'bot-release')").run()
    }
    for (const target of builtinEngineTargets([], { taskOnly: true })) {
      updateBuiltinEngineTarget(db, target, now)
    }
    insertBuiltinTarget(db, matrixTeamTarget(), now)
    ensureOpencodeGoCatalogRows(db)
    setSeedMode(db, 'production')
    bumpCatalogRevision(db)
  })
}

function ensureOpencodeGoCatalogRows(db: RelayDatabase): boolean {
  let changed = false
  const now = nowIso()
  const limitsJson = JSON.stringify(opencodeGoModelLimits())
  const probeJson = JSON.stringify({ state: 'stale', checkedAt: null, reason: null })
  const existing = db
    .prepare('SELECT * FROM studio_models WHERE id = ? ORDER BY version DESC LIMIT 1')
    .get(OPENCODE_GO_MODEL_ID) as ModelRow | undefined
  let modelRow: ModelRow
  if (!existing) {
    db.prepare(
      `INSERT INTO studio_models(
        id, version, provider, remote_model, endpoint_ref, credential_ref,
        limits_json, probe_json, enabled, updated_at
      ) VALUES (?, 1, ?, ?, ?, NULL, ?, ?, 1, ?)`,
    ).run(
      OPENCODE_GO_MODEL_ID,
      OPENCODE_GO_PROVIDER,
      OPENCODE_GO_REMOTE_MODEL,
      OPENCODE_GO_PROVIDER,
      limitsJson,
      probeJson,
      now,
    )
    changed = true
    modelRow = db
      .prepare('SELECT * FROM studio_models WHERE id = ? ORDER BY version DESC LIMIT 1')
      .get(OPENCODE_GO_MODEL_ID) as unknown as ModelRow
  } else {
    const needsRepair =
      existing.provider !== OPENCODE_GO_PROVIDER ||
      existing.remote_model !== OPENCODE_GO_REMOTE_MODEL ||
      existing.endpoint_ref !== OPENCODE_GO_PROVIDER ||
      existing.credential_ref !== null ||
      existing.limits_json !== limitsJson ||
      existing.probe_json !== probeJson
    if (needsRepair) {
      db.prepare(
        `UPDATE studio_models
         SET provider = ?, remote_model = ?, endpoint_ref = ?, credential_ref = NULL,
             limits_json = ?, probe_json = ?, updated_at = ?
         WHERE id = ? AND version = ?`,
      ).run(
        OPENCODE_GO_PROVIDER,
        OPENCODE_GO_REMOTE_MODEL,
        OPENCODE_GO_PROVIDER,
        limitsJson,
        probeJson,
        now,
        existing.id,
        existing.version,
      )
      changed = true
      modelRow = db
        .prepare('SELECT * FROM studio_models WHERE id = ? ORDER BY version DESC LIMIT 1')
        .get(OPENCODE_GO_MODEL_ID) as unknown as ModelRow
    } else {
      modelRow = existing
    }
  }

  const target = db
    .prepare(
      `SELECT * FROM studio_targets WHERE kind = 'model' AND id = ?
       ORDER BY version DESC LIMIT 1`,
    )
    .get(OPENCODE_GO_MODEL_ID) as TargetRow | undefined
  if (!target) {
    const modelVersion = Number(modelRow.version)
    const config = JSON.stringify(opencodeGoTargetConfig(modelVersion))
    db.prepare(
      `INSERT INTO studio_targets(
        id, kind, version, name, bio, custom_agent_id, model_ids_json, default_model_id,
        template_ref, config_json, enabled, updated_at
      ) VALUES (?, 'model', ?, ?, ?, NULL, ?, ?, NULL, ?, ?, ?)`,
    ).run(
      OPENCODE_GO_MODEL_ID,
      modelVersion,
      OPENCODE_GO_MODEL_NAME,
      OPENCODE_GO_TARGET_BIO,
      JSON.stringify([OPENCODE_GO_MODEL_ID]),
      OPENCODE_GO_MODEL_ID,
      config,
      Number(modelRow.enabled) ? 1 : 0,
      now,
    )
    changed = true
  } else {
    const targetVersion = Number(target.version)
    const expectedConfig = JSON.stringify(opencodeGoTargetConfig(targetVersion))
    const expectedModelIds = JSON.stringify([OPENCODE_GO_MODEL_ID])
    const needsTargetRepair =
      target.name !== OPENCODE_GO_MODEL_NAME ||
      target.bio !== OPENCODE_GO_TARGET_BIO ||
      target.model_ids_json !== expectedModelIds ||
      target.default_model_id !== OPENCODE_GO_MODEL_ID ||
      target.template_ref !== null ||
      target.config_json !== expectedConfig
    if (needsTargetRepair) {
      db.prepare(
        `UPDATE studio_targets
         SET name = ?, bio = ?, custom_agent_id = NULL, model_ids_json = ?,
             default_model_id = ?, template_ref = NULL, config_json = ?, updated_at = ?
         WHERE kind = 'model' AND id = ? AND version = ?`,
      ).run(
        OPENCODE_GO_MODEL_NAME,
        OPENCODE_GO_TARGET_BIO,
        expectedModelIds,
        OPENCODE_GO_MODEL_ID,
        expectedConfig,
        now,
        OPENCODE_GO_MODEL_ID,
        targetVersion,
      )
      changed = true
    }
  }
  return changed
}

function ensureOpencodeGoCatalog(db: RelayDatabase): void {
  db.transaction(() => {
    if (ensureOpencodeGoCatalogRows(db)) bumpCatalogRevision(db)
  })
}

export function seedStudioCatalog(db: RelayDatabase): void {
  const demo = isStudioDemoCatalogEnabled()
  const seeded = db
    .prepare("SELECT value FROM schema_meta WHERE key = 'studio_catalog_seeded'")
    .get() as { value: string } | undefined
  const seedMode = db
    .prepare("SELECT value FROM schema_meta WHERE key = 'studio_catalog_seed_mode'")
    .get() as { value: string } | undefined
  if (seeded?.value === STUDIO_PROTOCOL.toString()) {
    if (demo) {
      ensureBuiltinEngineTargets(db, false)
      ensureOpencodeGoCatalog(db)
      return
    }
    ensureOpencodeGoCatalog(db)
    if (seedMode?.value !== 'production' && seedMode?.value !== 'legacy') {
      migratePristineDemoCatalog(db)
    }
    return
  }
  const now = nowIso()
  if (!demo) {
    db.transaction(() => {
      const targets: BuiltinTargetSeed[] = [
        ...builtinEngineTargets([], { taskOnly: true }),
        matrixTeamTarget(),
      ]
      for (const target of targets) {
        insertBuiltinTarget(db, target, now)
      }
      ensureOpencodeGoCatalogRows(db)
      db.prepare(
        `INSERT INTO schema_meta(key, value) VALUES ('studio_catalog_seeded', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      ).run(String(STUDIO_PROTOCOL))
      setSeedMode(db, 'production')
      db.prepare(
        `INSERT INTO schema_meta(key, value) VALUES ('studio_catalog_revision', '1')
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      ).run()
    })
    return
  }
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
    const targets: BuiltinTargetSeed[] = [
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
      matrixTeamTarget(),
      ...builtinEngineTargets(models, { taskOnly: false }),
    ]
    for (const target of targets) {
      insertBuiltinTarget(db, target, now)
    }
    ensureOpencodeGoCatalogRows(db)
    db.prepare(
      `INSERT INTO schema_meta(key, value) VALUES ('studio_catalog_seeded', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).run(String(STUDIO_PROTOCOL))
    setSeedMode(db, 'demo')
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

type EngineHarness = 'PI' | 'DSH' | 'OPENCODE'

interface HarnessProbeEntry {
  harness?: unknown
  enabled?: unknown
  status?: unknown
  lastProbeAt?: unknown
  probeError?: unknown
}

function isEngineHarness(value: unknown): value is EngineHarness {
  return value === 'PI' || value === 'DSH' || value === 'OPENCODE'
}

/**
 * Read engine availability from the control-plane's persisted probe snapshot.
 * ProbeService updates `platform_config` after each real CLI probe. Never
 * infer "unavailable" from a missing row or an unprobed entry: that is
 * `unknown` so callers do not disable engines before a probe has run.
 */
function readEngineAvailability(db: RelayDatabase): Map<EngineHarness, StudioEngineAvailability> {
  const states = new Map<EngineHarness, StudioEngineAvailability>()
  let entries: HarnessProbeEntry[] = []
  try {
    const row = db
      .prepare("SELECT value_json FROM platform_config WHERE key = 'platform'")
      .get() as { value_json?: string } | undefined
    const config = row?.value_json
      ? parseJson<{ harnesses?: unknown }>(row.value_json, {})
      : {}
    if (Array.isArray(config.harnesses)) {
      entries = config.harnesses.filter(
        (entry): entry is HarnessProbeEntry =>
          typeof entry === 'object' && entry !== null && !Array.isArray(entry),
      )
    }
  } catch {
    entries = []
  }
  for (const entry of entries) {
    if (!isEngineHarness(entry.harness)) continue
    const checkedAt =
      typeof entry.lastProbeAt === 'string' && entry.lastProbeAt.trim()
        ? entry.lastProbeAt.trim()
        : null
    if (entry.enabled === false) {
      states.set(entry.harness, {
        state: 'unavailable',
        reason: '该引擎已在平台配置中禁用。',
        checkedAt,
        source: 'backend_probe',
      })
      continue
    }
    if (!checkedAt) {
      states.set(entry.harness, {
        state: 'unknown',
        reason: null,
        checkedAt: null,
        source: 'backend_probe',
      })
      continue
    }
    const status = typeof entry.status === 'string' ? entry.status : ''
    const probeError =
      typeof entry.probeError === 'string' && entry.probeError.trim()
        ? entry.probeError.trim()
        : null
    if (status === 'online' || status === 'degraded') {
      states.set(entry.harness, {
        state: 'available',
        reason: status === 'degraded' ? probeError : null,
        checkedAt,
        source: 'backend_probe',
      })
    } else if (status === 'offline') {
      states.set(entry.harness, {
        state: 'unavailable',
        reason: probeError || '后端探测未找到可用的本机 CLI。',
        checkedAt,
        source: 'backend_probe',
      })
    } else {
      states.set(entry.harness, {
        state: 'unknown',
        reason: null,
        checkedAt,
        source: 'backend_probe',
      })
    }
  }
  // OpenCode engineering tasks require a verified read-only policy. The
  // capability handshake persists its latest verification result in
  // schema_meta; never advertise OpenCode as available before that passes.
  let opencodeReadOnly: string | null = null
  try {
    const row = db
      .prepare("SELECT value FROM schema_meta WHERE key = 'harness_enforced_readonly_OPENCODE'")
      .get() as { value?: string } | undefined
    opencodeReadOnly = typeof row?.value === 'string' ? row.value : null
  } catch {
    opencodeReadOnly = null
  }
  if (opencodeReadOnly !== 'supported') {
    const current = states.get('OPENCODE')
    states.set('OPENCODE', {
      state: 'unavailable',
      reason:
        current?.state === 'unavailable' && current.reason
          ? current.reason
          : 'OpenCode 只读隔离未验证：需要 OpenCode v2 CLI 且探测通过。',
      checkedAt: current?.checkedAt ?? null,
      source: 'backend_probe',
    })
  }
  return states
}

function availabilityForHarness(
  harness: StudioTarget['harness'],
  states: Map<EngineHarness, StudioEngineAvailability>,
): StudioEngineAvailability | undefined {
  if (!harness) return undefined
  return (
    states.get(harness) ?? {
      state: 'unknown',
      reason: null,
      checkedAt: null,
      source: 'unknown',
    }
  )
}

function mapTargetRow(
  db: RelayDatabase,
  row: TargetRow,
  conversationId?: string,
  engineAvailability?: Map<EngineHarness, StudioEngineAvailability>,
): StudioTarget {
  const config = parseJson<{
    routes?: StudioRoute[]
    reason?: string | null
    harness?: StudioTarget['harness']
    models?: StudioModelDescriptor[]
    reasoningOptions?: StudioReasoningEffort[]
    permission?: StudioTarget['permission']
    command?: string | null
    args?: string[]
    cwd?: string | null
    instructions?: string | null
    tools?: string[]
    projectIds?: string[]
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
  const harness = config.harness ?? null
  const availability = availabilityForHarness(
    harness,
    engineAvailability ?? readEngineAvailability(db),
  )
  const taskTarget = productionTaskTarget(row)
  const hasBinding =
    (row.kind === 'agent' || row.kind === 'engine') &&
    row.id !== 'eng-pi' &&
    row.id !== 'eng-dsh' &&
    row.id !== 'eng-opencode'
  const agentPermission =
    row.kind === 'agent' && isAgentPermission(config.permission) ? config.permission : null
  const agentArgs = Array.isArray(config.args)
    ? config.args.filter((item): item is string => typeof item === 'string')
    : []
  const agentFields =
    row.kind === 'agent'
      ? {
          permission: agentPermission ?? 'ask',
          command: typeof config.command === 'string' ? config.command : null,
          args: agentArgs,
          cwd: typeof config.cwd === 'string' ? config.cwd : null,
          launchConfigApplied: false as const,
          displayOnlyFields: ['command', 'args', 'cwd'],
        }
      : {}
  const botFields =
    row.kind === 'bot'
      ? {
          tools: Array.isArray(config.tools)
            ? config.tools.filter((item): item is string => typeof item === 'string')
            : [],
          projectIds: Array.isArray(config.projectIds)
            ? config.projectIds.filter((item): item is string => typeof item === 'string')
            : [],
        }
      : {}
  return {
    kind: row.kind,
    id: row.id,
    version: Number(row.version),
    name: row.name,
    bio: taskTarget?.bio ?? row.bio,
    harness,
    routes: taskTarget?.routes ?? config.routes ?? [],
    reason: config.reason ?? null,
    defaultModelId: taskTarget ? null : row.default_model_id,
    ...(!taskTarget && config.reasoningOptions ? { reasoningOptions: config.reasoningOptions } : {}),
    models: taskTarget?.models ?? (config.models ?? []).map((model) => ({
      ...model,
      version: Number(model.version),
    })),
    bindings: hasBinding
      ? bindings.map((binding) => ({ ...binding, memberId: null }))
      : bindings,
    ...(availability ? { availability } : {}),
    ...agentFields,
    ...botFields,
  }
}

function isAgentPermission(value: unknown): value is StudioTarget['permission'] {
  return value === 'read' || value === 'ask' || value === 'workspace'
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
  const clauses = [enabledStudioTargetCondition()]
  const params: Array<string | number> = []
  if (!isOpencodeCliInstalled()) {
    clauses.push('NOT (kind = ? AND id = ?)')
    params.push('model', OPENCODE_GO_MODEL_ID)
  }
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
  const availability = readEngineAvailability(db)
  return {
    catalogRevision: catalogRevision(db),
    items: rows.map((row) => mapTargetRow(db, row, query.conversationId, availability)),
    nextCursor: hasMore ? String(offset + limit) : null,
  }
}

export function requireTarget(
  db: RelayDatabase,
  key: StudioSelectedTarget,
  conversationId?: string,
): StudioTarget {
  seedStudioCatalog(db)
  if (
    key.kind === 'model' &&
    isReservedOpencodeGoModelId(key.id) &&
    !isOpencodeCliInstalled()
  ) {
    throw new ApiError(
      409,
      'TARGET_CHANGED',
      '未检测到本机 OpenCode CLI，OpenCode Go 固定模型暂不可用。',
      'The local OpenCode CLI was not detected; the fixed OpenCode Go model is unavailable.',
      { target: { kind: key.kind, id: key.id, version: key.version } },
    )
  }
  const row = db
    .prepare(`SELECT * FROM studio_targets WHERE kind = ? AND id = ? AND version = ? AND ${enabledStudioTargetCondition()}`)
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
  const target = mapTargetRow(db, row, conversationId, readEngineAvailability(db))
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
