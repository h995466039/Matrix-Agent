import type { FastifyInstance, FastifyReply } from 'fastify'
import { z } from 'zod'
import type { RelayDatabase } from '../db.js'
import { ok, parseWith } from '../routes/helpers.js'
import type { RelayServices } from '../routes/types.js'
import { parseJson } from '../util.js'
import { isStudioDemoCatalogEnabled, productionTaskTarget } from './catalog.js'
import { OPENCODE_GO_MODEL_ID } from './opencode-go.js'

/**
 * Read-only QuickSwitch search for the Studio shell.
 *
 * The endpoint only runs parameterised SELECT statements against public
 * metadata, display names, schedules and public reply summaries. It never
 * reads or returns credentials, provider endpoints, private instructions,
 * user message bodies, skill bodies, workflow goals or run errors. Every
 * result string is redacted and bounded before it leaves the process.
 */

export const SEARCH_DEFAULT_LIMIT = 5
export const SEARCH_MAX_LIMIT = 20
export const SEARCH_MAX_TOTAL = 80

const CANDIDATE_LIMIT = 200
const MODEL_SCAN_LIMIT = 500
const AUTOMATION_SCAN_LIMIT = 500
const WORKFLOW_SCAN_LIMIT = 500
const RUN_SCAN_LIMIT = 200
const CONVERSATION_SCAN_LIMIT = 2000
const REDACTED = '[已脱敏]'
const SEEDED_DEMO_TARGET_IDS = new Set(['mdl-chat', 'mdl-vision', 'ag-qh', 'bot-release'])
const DEMO_MODEL_IDS = new Set(['mdl-chat', 'mdl-vision'])

export type StudioSearchSource = 'demo' | 'real' | 'opencode-go'
export type StudioSearchItemType =
  | 'conversation'
  | 'project'
  | 'target'
  | 'skill'
  | 'automation'
  | 'workflow'
  | 'workflow-run'
  | 'space'

export interface StudioSearchItem {
  type: StudioSearchItemType
  id: string
  name: string
  detail: string
  status: string
  typeLabel: string
  updatedAt?: string | null
  code?: string
  summary?: string
  summaryId?: string | null
  projectCode?: string | null
  projectId?: string | null
  spaceId?: string | null
  branch?: string
  targetKind?: string
  targetKey?: string
  version?: number
  source?: StudioSearchSource
  sourceLabel?: string
  enabled?: boolean
  harness?: string | null
  modelId?: string | null
  modelName?: string | null
  origin?: 'target' | 'profile' | 'model'
  key?: string
  description?: string
  scope?: 'global' | 'project' | 'target'
  scopeLabel?: string
  schedule?: string
  scheduleLabel?: string
  atTime?: string
  weekday?: number | null
  timeZone?: string
  nextRunAt?: string | null
  lastRunAt?: string | null
  state?: string
  stepCount?: number
  workflowId?: string | null
  workflowName?: string | null
  conversationId?: string | null
  archivedAt?: string | null
}

export interface StudioSearchGroup {
  type: string
  label: string
  items: StudioSearchItem[]
}

export interface StudioSearchResponse {
  limit: number
  total: number
  groups: StudioSearchGroup[]
}

export interface StudioSearchQuery {
  q: string
  limit: number
}

const searchQuerySchema = z
  .object({
    q: z.string().trim().max(100).optional().default(''),
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .max(SEARCH_MAX_LIMIT)
      .optional()
      .default(SEARCH_DEFAULT_LIMIT),
  })
  .strict()

/** Strip credential-shaped values and control characters from any public string. */
export function redactSearchText(value: unknown, maxLength = 160): string {
  if (typeof value !== 'string') return ''
  let text = value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!text) return ''

  text = text.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi,
    REDACTED,
  )
  text = text.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, `$1${REDACTED}@`)
  text = text.replace(
    /([?&](?:token|key|api_key|apikey|secret|password|passwd|access_token|refresh_token|auth|sig|signature)=)[^&#\s]+/gi,
    `$1${REDACTED}`,
  )
  text = text.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, `$1 ${REDACTED}`)
  text = text.replace(
    /\b(?:sk|pk|rk|ghp|gho|ghu|ghs|ghr|github_pat|xoxb|xoxp|xoxa|xoxr|xapp|glpat|npm|pypi)-[A-Za-z0-9_-]{6,}/gi,
    REDACTED,
  )
  text = text.replace(/\bAKIA[0-9A-Z]{12,}\b/g, REDACTED)
  text = text.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g, REDACTED)
  text = text.replace(
    /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|token|secret|client[_-]?secret|password|passwd|pwd|credential|private[_-]?key)\b(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;'"]+)/gi,
    (_match, name: string) => `${name}=${REDACTED}`,
  )
  text = text.replace(
    /\b(?:token|secret|password|passwd|api[_-]?key)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
    (match) => {
      const head = match.split(/\s+/, 1)[0] ?? 'secret'
      return `${head} ${REDACTED}`
    },
  )
  text = text.replace(/\b[A-Fa-f0-9]{32,}\b/g, REDACTED)
  text = text.replace(
    /\b(?=[A-Za-z0-9+/=_-]{32,}\b)(?=[A-Za-z0-9+/=_-]*[A-Za-z])(?=[A-Za-z0-9+/=_-]*\d)[A-Za-z0-9+/=_-]{32,}\b/g,
    REDACTED,
  )

  if (text.length > maxLength) text = `${text.slice(0, Math.max(1, maxLength - 1))}…`
  return text
}

function tableExists(db: RelayDatabase, name: string): boolean {
  const row = db
    .prepare("SELECT 1 AS present FROM sqlite_master WHERE type IN ('table','view') AND name = ?")
    .get(name) as { present?: number } | undefined
  return Boolean(row?.present)
}

function escapeLike(term: string): string {
  return term.replace(/[\\%_]/g, '\\$&')
}

function containsPattern(term: string): string {
  return `%${escapeLike(term)}%`
}

interface Candidate<T> {
  item: T
  score: number
  time: string
  tie: string
  enabled: boolean
  dedupeKey?: string
}

function matchScore(term: string, fields: Array<string | null | undefined>): number {
  const compactTerm = term.replace(/\s+/g, '')
  let best = 0
  for (const raw of fields) {
    if (!raw) continue
    const value = raw.trim().toLowerCase()
    if (!value) continue
    if (value === term) return 5
    if (value.startsWith(term)) best = Math.max(best, 4)
    else if (value.includes(term)) best = Math.max(best, 3)
    else if (compactTerm && value.replace(/\s+/g, '').includes(compactTerm)) best = Math.max(best, 2)
  }
  return best
}

function rankAndSlice<T>(
  candidates: Array<Candidate<StudioSearchItem>>,
  limit: number,
): StudioSearchItem[] {
  const deduped = new Map<string, Candidate<StudioSearchItem>>()
  for (const candidate of candidates) {
    if (!candidate.dedupeKey) {
      deduped.set(`__${deduped.size}:${candidate.tie}`, candidate)
      continue
    }
    const existing = deduped.get(candidate.dedupeKey)
    if (!existing) {
      deduped.set(candidate.dedupeKey, candidate)
      continue
    }
    // A target/profile row is authoritative; a model-catalog fallback only fills
    // a gap and must never overwrite the target's enabled/source classification.
    if (existing.item.origin !== 'model' && candidate.item.origin === 'model') continue
    if (existing.item.origin === 'model' && candidate.item.origin !== 'model') {
      deduped.set(candidate.dedupeKey, candidate)
      continue
    }
    if (
      candidate.score > existing.score ||
      (candidate.score === existing.score && candidate.enabled && !existing.enabled) ||
      (candidate.score === existing.score &&
        candidate.enabled === existing.enabled &&
        candidate.item.origin === 'target' &&
        existing.item.origin !== 'target')
    ) {
      deduped.set(candidate.dedupeKey, candidate)
    }
  }
  return [...deduped.values()]
    .sort((left, right) => {
      if (right.score !== left.score) return right.score - left.score
      if (left.enabled !== right.enabled) return Number(right.enabled) - Number(left.enabled)
      const timeOrder = right.time.localeCompare(left.time)
      if (timeOrder !== 0) return timeOrder
      return left.tie.localeCompare(right.tie)
    })
    .slice(0, limit)
    .map((candidate) => candidate.item)
}

function stateLabel(state: unknown): string {
  switch (typeof state === 'string' ? state.toLowerCase() : '') {
    case 'active':
    case 'running':
    case 'streaming':
      return '进行中'
    case 'queued':
      return '排队中'
    case 'paused':
    case 'stopped':
    case 'canceled':
      return '已暂停'
    case 'archived':
      return '已归档'
    case 'completed':
      return '已完成'
    case 'failed':
      return '失败'
    case 'ready':
    case 'draft':
      return '就绪'
    case 'blocked':
      return '受阻'
    case 'idle':
      return '空闲'
    default:
      return typeof state === 'string' && state.trim() ? redactSearchText(state, 24) : '未知'
  }
}

function shortId(value: string): string {
  return value.length > 14 ? `${value.slice(0, 12)}…` : value
}

// ---------------------------------------------------------------------------
// Row shapes (only the public columns the search needs)
// ---------------------------------------------------------------------------

interface ConversationRow {
  id: string
  code: string
  title: string
  title_en: string
  state: string
  space_id: string | null
  primary_project_id: string | null
  updated_at: string
  summary_id: string | null
  summary_body: string | null
  project_code: string | null
  space_name: string | null
}

interface ProjectRow {
  id: string
  code: string
  name: string
  name_en: string
  branch: string
  updated_at: string
}

interface ModelRow {
  id: string
  version: number | bigint
  provider: string
  remote_model: string
  endpoint_ref: string
  limits_json: string
  probe_json: string
  enabled: number | bigint
  updated_at: string
}

interface ProviderRow {
  id: string
  name: string
  protocol: string
}

interface TargetRow {
  id: string
  kind: string
  version: number | bigint
  name: string
  bio: string
  model_ids_json: string
  default_model_id: string | null
  config_json: string
  enabled: number | bigint
  updated_at: string
}

interface ProfileRow {
  id: string
  kind: string
  name: string
  bio: string
  model_id: string | null
  harness: string | null
  enabled: number | bigint
  version: number | bigint
  updated_at: string
}

interface SkillRow {
  id: string
  version: number | bigint
  key: string
  name: string
  description: string
  origin: string
  enabled: number | bigint
  project_id: string | null
  target_json: string | null
  updated_at: string
}

interface AutomationRow {
  id: string
  name: string
  schedule: string
  at_time: string
  weekday: number | bigint | null
  time_zone: string
  enabled: number | bigint
  version: number | bigint
  next_run_at: string | null
  last_run_at: string | null
  updated_at: string
}

interface WorkflowRow {
  id: string
  name: string
  state: string
  version: number | bigint
  steps_json: string
  space_id: string | null
  updated_at: string
}

interface WorkflowRunRow {
  id: string
  workflow_id: string | null
  conversation_id: string
  state: string
  created_at: string
  updated_at: string
  workflow_name: string | null
}

interface SpaceRow {
  id: string
  name: string
  version: number | bigint
  archived_at: string | null
  updated_at: string
}

// ---------------------------------------------------------------------------
// Source classification (demo / real / opencode-go)
// ---------------------------------------------------------------------------

function normalizedToken(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}

function isOpenCodeGoText(value: unknown): boolean {
  const key = normalizedToken(value)
  if (!key) return false
  return (
    key === 'opencode-go' ||
    key === 'opencode_go' ||
    key === 'opencode go' ||
    key === 'opencodego' ||
    key.includes('opencode-go') ||
    key.includes('opencode_go')
  )
}

function isDemoSourceToken(value: unknown): boolean {
  const key = normalizedToken(value)
  if (!key) return false
  return (
    key === 'fixture' ||
    key === 'demo' ||
    key === 'mock' ||
    key === 'simulated' ||
    key === 'sample' ||
    key === 'offline'
  )
}

function isFixtureModel(model: ModelRow, provider: ProviderRow | undefined): boolean {
  if (isDemoSourceToken(model.provider) || model.provider === 'fixture') return true
  if (normalizedToken(model.endpoint_ref).startsWith('fixture://')) return true
  if (DEMO_MODEL_IDS.has(model.id)) return true
  if (provider && isDemoSourceToken(provider.protocol)) return true
  const probe = parseJson<Record<string, unknown>>(model.probe_json, {})
  if (isDemoSourceToken(probe.source) || isDemoSourceToken(probe.state)) return true
  return false
}

function modelDisplayName(model: ModelRow | undefined, fallbackId?: string | null): string | null {
  if (!model) return fallbackId ?? null
  const limits = parseJson<Record<string, unknown>>(model.limits_json, {})
  if (typeof limits.name === 'string' && limits.name.trim()) return limits.name.trim()
  if (model.remote_model.trim()) return model.remote_model.trim()
  return fallbackId ?? model.id
}

function classifySource(params: {
  id: string
  kind: string
  modelIds: string[]
  defaultModelId: string | null
  config: Record<string, unknown>
  models: Map<string, ModelRow>
  providers: Map<string, ProviderRow>
}): StudioSearchSource {
  const ids = new Set<string>([params.id])
  if (params.defaultModelId) ids.add(params.defaultModelId)
  for (const id of params.modelIds) ids.add(id)

  for (const id of ids) {
    if (id === OPENCODE_GO_MODEL_ID) return 'opencode-go'
    const model = params.models.get(id)
    if (!model) continue
    if (isOpenCodeGoText(model.provider) || isOpenCodeGoText(model.remote_model)) return 'opencode-go'
    const provider = params.providers.get(model.provider)
    if (
      provider &&
      (isOpenCodeGoText(provider.id) ||
        isOpenCodeGoText(provider.name) ||
        isOpenCodeGoText(provider.protocol))
    ) {
      return 'opencode-go'
    }
  }
  if (isOpenCodeGoText(params.config.providerId) || isOpenCodeGoText(params.config.provider)) {
    return 'opencode-go'
  }

  const configSource = normalizedToken(params.config.source)
  const explicitDemo =
    params.config.demo === true ||
    params.config.fixture === true ||
    isDemoSourceToken(configSource)
  const explicitReal =
    params.config.demo === false ||
    configSource === 'real' ||
    configSource === 'provider' ||
    configSource === 'live'
  if (explicitReal && !explicitDemo) return 'real'
  if (explicitDemo) return 'demo'

  if (params.kind === 'engine' || params.kind === 'team') return 'real'
  const referenced = [...ids]
    .map((id) => params.models.get(id))
    .filter((model): model is ModelRow => Boolean(model))
  const hasRealModel = referenced.some(
    (model) => !isFixtureModel(model, params.providers.get(model.provider)),
  )
  const hasDemoModel = referenced.some((model) =>
    isFixtureModel(model, params.providers.get(model.provider)),
  )
  if (hasRealModel) return 'real'
  if (hasDemoModel) return 'demo'
  if (SEEDED_DEMO_TARGET_IDS.has(params.id)) return 'demo'
  return 'real'
}

function sourceLabel(source: StudioSearchSource, kind: string): string {
  if (source === 'opencode-go') return 'OpenCode Go'
  if (source === 'demo') return '离线模板'
  return kind === 'model' ? 'API' : targetKindLabel(kind)
}

function targetKindLabel(kind: string): string {
  switch (kind) {
    case 'model':
      return '模型'
    case 'engine':
      return '引擎'
    case 'agent':
      return 'Agent'
    case 'bot':
      return 'Bot'
    case 'team':
      return '协作'
    default:
      return '角色'
  }
}

// ---------------------------------------------------------------------------
// Per-type queries
// ---------------------------------------------------------------------------

function searchConversations(
  db: RelayDatabase,
  term: string,
  limit: number,
  hasSpaces: boolean,
): StudioSearchItem[] {
  if (!tableExists(db, 'work_conversations')) return []
  const hasItems = tableExists(db, 'work_conversation_items')
  const hasProjects = tableExists(db, 'projects')
  const summaryId = hasItems
    ? `(SELECT i.id FROM work_conversation_items i
        WHERE i.work_conversation_id = c.id AND i.source_type = 'studio_reply' AND i.kind = 'message'
          AND COALESCE(i.body, '') <> ''
        ORDER BY i.seq DESC LIMIT 1)`
    : 'NULL'
  const summaryBody = hasItems
    ? `(SELECT i.body FROM work_conversation_items i
        WHERE i.work_conversation_id = c.id AND i.source_type = 'studio_reply' AND i.kind = 'message'
          AND COALESCE(i.body, '') <> ''
        ORDER BY i.seq DESC LIMIT 1)`
    : 'NULL'
  const projectJoin = hasProjects
    ? 'LEFT JOIN projects p ON p.id = r.primary_project_id'
    : ''
  const spaceJoin = hasSpaces ? 'LEFT JOIN studio_spaces s ON s.id = r.space_id' : ''
  const selectProject = hasProjects ? 'p.code AS project_code' : 'NULL AS project_code'
  const selectSpace = hasSpaces ? 's.name AS space_name' : 'NULL AS space_name'
  const like = containsPattern(term)
  const fetchLimit = Math.min(CANDIDATE_LIMIT, Math.max(limit * 6, 60))
  const rows = db
    .prepare(
      `WITH recent AS (
         SELECT c.id, c.code, c.title, c.title_en, c.state, c.space_id, c.primary_project_id,
                c.updated_at, ${summaryId} AS summary_id, ${summaryBody} AS summary_body
         FROM work_conversations c
         WHERE COALESCE(c.state, 'active') NOT IN ('archived', 'canceled')
         ORDER BY c.updated_at DESC, c.id ASC
         LIMIT ?
       )
       SELECT r.id, r.code, r.title, r.title_en, r.state, r.space_id, r.primary_project_id,
              r.updated_at, r.summary_id, r.summary_body, ${selectProject}, ${selectSpace}
       FROM recent r
       ${projectJoin}
       ${spaceJoin}
       WHERE lower(r.title) LIKE ? ESCAPE '\\'
          OR lower(r.title_en) LIKE ? ESCAPE '\\'
          OR lower(r.code) LIKE ? ESCAPE '\\'
          OR lower(COALESCE(r.summary_body, '')) LIKE ? ESCAPE '\\'
       ORDER BY r.updated_at DESC, r.id ASC
       LIMIT ?`,
    )
    .all(CONVERSATION_SCAN_LIMIT, like, like, like, like, fetchLimit) as unknown as ConversationRow[]

  return rankAndSlice(
    rows.map((row) => {
      const title = row.title.trim() || row.title_en.trim() || row.code || '新会话'
      const summaryRaw = typeof row.summary_body === 'string' ? row.summary_body : ''
      const summary = summaryRaw ? redactSearchText(summaryRaw, 140) : ''
      const projectCode = row.project_code?.trim() || null
      const spaceName = row.space_name ? redactSearchText(row.space_name, 60) : null
      const item: StudioSearchItem = {
        type: 'conversation',
        id: row.id,
        name: redactSearchText(title, 140),
        detail:
          summary ||
          [projectCode, spaceName].filter(Boolean).join(' · ') ||
          (row.state === 'paused' ? '已暂停的会话' : '会话'),
        status: stateLabel(row.state),
        typeLabel: '会话',
        updatedAt: row.updated_at,
        code: row.code,
        summary,
        summaryId: row.summary_id,
        projectCode,
        projectId: row.primary_project_id,
        spaceId: row.space_id,
      }
      return {
        item,
        score: Math.max(
          1,
          matchScore(term, [row.title, row.title_en, row.code, summaryRaw, projectCode, row.space_name]),
        ),
        time: row.updated_at ?? '',
        tie: `${row.id}`,
        enabled: row.state !== 'paused',
      }
    }),
    limit,
  )
}

function searchProjects(db: RelayDatabase, term: string, limit: number): StudioSearchItem[] {
  if (!tableExists(db, 'projects')) return []
  const like = containsPattern(term)
  const fetchLimit = Math.min(CANDIDATE_LIMIT, Math.max(limit * 6, 60))
  const rows = db
    .prepare(
      `SELECT id, code, name, name_en, branch, updated_at FROM projects
       WHERE lower(code) LIKE ? ESCAPE '\\'
          OR lower(name) LIKE ? ESCAPE '\\'
          OR lower(name_en) LIKE ? ESCAPE '\\'
       ORDER BY updated_at DESC, id ASC
       LIMIT ?`,
    )
    .all(like, like, like, fetchLimit) as unknown as ProjectRow[]
  return rankAndSlice(
    rows.map((row) => {
      const name = row.name.trim() || row.name_en.trim() || row.code
      const branch = row.branch.trim()
      const item: StudioSearchItem = {
        type: 'project',
        id: row.id,
        name: redactSearchText(name, 120),
        detail: [row.code, branch].filter(Boolean).join(' · ') || '项目',
        status: '项目',
        typeLabel: '项目',
        updatedAt: row.updated_at,
        code: row.code,
        branch,
      }
      return {
        item,
        score: Math.max(1, matchScore(term, [row.code, row.name, row.name_en, branch])),
        time: row.updated_at ?? '',
        tie: row.id,
        enabled: true,
      }
    }),
    limit,
  )
}

function searchTargets(
  db: RelayDatabase,
  term: string,
  limit: number,
  models: Map<string, ModelRow>,
  providers: Map<string, ProviderRow>,
): StudioSearchItem[] {
  const candidates: Array<Candidate<StudioSearchItem>> = []
  const like = containsPattern(term)
  const fetchLimit = Math.min(CANDIDATE_LIMIT, Math.max(limit * 6, 60))

  const buildItem = (params: {
    id: string
    kind: string
    version: number
    name: string
    bio: string
    modelIds: string[]
    defaultModelId: string | null
    config: Record<string, unknown>
    harness: string | null
    enabled: boolean
    updatedAt: string
    origin: 'target' | 'profile' | 'model'
    fields: Array<string | null | undefined>
  }): Candidate<StudioSearchItem> | null => {
    const source = classifySource({
      id: params.id,
      kind: params.kind,
      modelIds: params.modelIds,
      defaultModelId: params.defaultModelId,
      config: params.config,
      models,
      providers,
    })
    if (source === 'demo' && !isStudioDemoCatalogEnabled()) return null
    const kindLabel = targetKindLabel(params.kind)
    const sourceText = sourceLabel(source, params.kind)
    const modelName = params.defaultModelId
      ? modelDisplayName(models.get(params.defaultModelId), params.defaultModelId)
      : null
    const bio = redactSearchText(params.bio, 110)
    const name = redactSearchText(params.name || params.id, 120)
    const detail =
      bio ||
      [kindLabel, params.harness, modelName ? redactSearchText(modelName, 80) : null]
        .filter(Boolean)
        .join(' · ') ||
      kindLabel
    const item: StudioSearchItem = {
      type: 'target',
      id: params.id,
      name,
      detail,
      status: `${sourceText}${params.enabled ? '' : ' · 已停用'}`,
      typeLabel: kindLabel,
      updatedAt: params.updatedAt,
      targetKind: params.kind,
      targetKey: `${params.kind}:${params.id}:${params.version}`,
      version: params.version,
      source,
      sourceLabel: sourceText,
      enabled: params.enabled,
      harness: params.harness,
      modelId: params.defaultModelId,
      modelName: modelName ? redactSearchText(modelName, 80) : null,
      origin: params.origin,
    }
    return {
      item,
      score: Math.max(1, matchScore(term, params.fields)),
      time: params.updatedAt ?? '',
      tie: `${params.kind}:${params.id}`,
      enabled: params.enabled,
      dedupeKey: `${params.kind}:${params.id}`,
    }
  }

  if (tableExists(db, 'studio_targets')) {
    const rows = db
      .prepare(
        `SELECT t.id, t.kind, t.version, t.name, t.bio, t.model_ids_json, t.default_model_id,
                t.config_json, t.enabled, t.updated_at
         FROM studio_targets t
         WHERE t.version = (
                 SELECT MAX(t2.version) FROM studio_targets t2 WHERE t2.kind = t.kind AND t2.id = t.id
               )
           AND (lower(t.id) LIKE ? ESCAPE '\\'
             OR lower(t.name) LIKE ? ESCAPE '\\'
             OR lower(t.bio) LIKE ? ESCAPE '\\')
         ORDER BY t.updated_at DESC, t.kind ASC, t.id ASC
         LIMIT ?`,
      )
      .all(like, like, like, fetchLimit) as unknown as TargetRow[]
    for (const row of rows) {
      const config = parseJson<Record<string, unknown>>(row.config_json, {})
      const configHarness =
        typeof config.harness === 'string' && config.harness.trim() ? config.harness.trim() : null
      const taskTarget = productionTaskTarget(row)
      const modelIds = parseJson<string[]>(row.model_ids_json, []).filter(
        (value): value is string => typeof value === 'string',
      )
      const candidate = buildItem({
        id: row.id,
        kind: row.kind,
        version: Number(row.version),
        name: row.name,
        bio: taskTarget?.bio ?? row.bio,
        modelIds: taskTarget ? [] : modelIds,
        defaultModelId: taskTarget ? null : row.default_model_id,
        config,
        harness: configHarness,
        enabled: Boolean(row.enabled),
        updatedAt: row.updated_at,
        origin: 'target',
        fields: [row.id, row.name, row.bio, row.default_model_id],
      })
      if (candidate) candidates.push(candidate)
    }
  }

  if (tableExists(db, 'studio_profiles')) {
    const rows = db
      .prepare(
        `SELECT id, kind, name, bio, model_id, harness, enabled, version, updated_at
         FROM studio_profiles
         WHERE lower(id) LIKE ? ESCAPE '\\'
            OR lower(name) LIKE ? ESCAPE '\\'
            OR lower(bio) LIKE ? ESCAPE '\\'
         ORDER BY updated_at DESC, id ASC
         LIMIT ?`,
      )
      .all(like, like, like, fetchLimit) as unknown as ProfileRow[]
    for (const row of rows) {
      const candidate = buildItem({
        id: row.id,
        kind: row.kind,
        version: Number(row.version),
        name: row.name,
        bio: row.bio,
        modelIds: row.model_id ? [row.model_id] : [],
        defaultModelId: row.model_id,
        config: {},
        harness: row.harness,
        enabled: Boolean(row.enabled),
        updatedAt: row.updated_at,
        origin: 'profile',
        fields: [row.id, row.name, row.bio, row.model_id, row.harness],
      })
      if (candidate) candidates.push(candidate)
    }
  }

  // Models can exist briefly without a target row (catalog writes are atomic in
  // production, but older databases and tests may only seed studio_models).
  if (models.size > 0) {
    for (const model of models.values()) {
      const displayName = modelDisplayName(model, model.id) ?? model.id
      const score = matchScore(term, [
        model.id,
        displayName,
        model.remote_model,
        model.provider,
        providers.get(model.provider)?.name,
      ])
      if (score === 0) continue
      const candidate = buildItem({
        id: model.id,
        kind: 'model',
        version: Number(model.version),
        name: displayName,
        bio: `模型 · ${providers.get(model.provider)?.name ?? model.provider}`,
        modelIds: [model.id],
        defaultModelId: model.id,
        config: {},
        harness: null,
        enabled: Boolean(model.enabled),
        updatedAt: model.updated_at,
        origin: 'model',
        fields: [model.id, displayName, model.remote_model, model.provider],
      })
      if (candidate) {
        candidate.score = score
        candidates.push(candidate)
      }
    }
  }

  return rankAndSlice(candidates, limit)
}

function searchSkills(
  db: RelayDatabase,
  term: string,
  limit: number,
): StudioSearchItem[] {
  if (!tableExists(db, 'studio_skills')) return []
  const hasProjects = tableExists(db, 'projects')
  const like = containsPattern(term)
  const fetchLimit = Math.min(CANDIDATE_LIMIT, Math.max(limit * 6, 60))
  const rows = db
    .prepare(
      `SELECT id, version, key, name, description, origin, enabled, project_id, target_json, updated_at
       FROM studio_skills
       WHERE lower(key) LIKE ? ESCAPE '\\'
          OR lower(name) LIKE ? ESCAPE '\\'
          OR lower(description) LIKE ? ESCAPE '\\'
          OR lower(id) LIKE ? ESCAPE '\\'
       ORDER BY CASE WHEN enabled = 1 THEN 0 ELSE 1 END, updated_at DESC, id ASC
       LIMIT ?`,
    )
    .all(like, like, like, like, fetchLimit) as unknown as SkillRow[]

  const projectLookup = hasProjects
    ? db.prepare('SELECT code, name FROM projects WHERE id = ?')
    : null

  return rankAndSlice(
    rows.map((row) => {
      const targetRef = parseJson<unknown>(row.target_json, null)
      const hasTarget =
        targetRef !== null &&
        (typeof targetRef !== 'object' || Object.keys(targetRef as Record<string, unknown>).length > 0)
      const scope: StudioSearchItem['scope'] = row.project_id
        ? 'project'
        : hasTarget
          ? 'target'
          : 'global'
      let scopeLabel = '全局'
      if (scope === 'project') {
        const project = projectLookup?.get(row.project_id) as
          | { code: string; name: string }
          | undefined
        scopeLabel = project
          ? `项目 ${project.code || redactSearchText(project.name, 40)}`
          : `项目 ${row.project_id}`
      } else if (scope === 'target') {
        scopeLabel = '指定目标'
      }
      const enabled = Boolean(row.enabled)
      const description = redactSearchText(row.description, 140)
      const key = redactSearchText(row.key, 80)
      const name = redactSearchText(row.name || row.key, 120)
      const item: StudioSearchItem = {
        type: 'skill',
        id: row.id,
        name,
        detail: [key, scopeLabel, description].filter(Boolean).join(' · '),
        status: enabled ? '已启用' : '已停用',
        typeLabel: '技能',
        updatedAt: row.updated_at,
        key,
        description,
        scope,
        scopeLabel,
        projectId: row.project_id,
        enabled,
        version: Number(row.version),
      }
      return {
        item,
        score: Math.max(1, matchScore(term, [row.key, row.name, row.description, row.id])),
        time: row.updated_at ?? '',
        tie: row.id,
        enabled,
      }
    }),
    limit,
  )
}

function scheduleLabel(
  schedule: string,
  atTime: string,
  weekday: number | null,
): string {
  const weekdayLabels = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
  switch (schedule) {
    case 'manual':
      return '手动'
    case 'hourly': {
      const minute = Number.parseInt(atTime.slice(3, 5), 10)
      return `每小时第 ${Number.isFinite(minute) ? minute : 0} 分`
    }
    case 'weekly':
      return `每${weekdayLabels[weekday ?? 1] ?? '周一'} ${atTime}`
    case 'weekdays':
      return `工作日 ${atTime}`
    case 'daily':
      return `每天 ${atTime}`
    default:
      return redactSearchText(`${schedule} ${atTime}`, 40)
  }
}

function searchAutomations(db: RelayDatabase, term: string, limit: number): StudioSearchItem[] {
  if (!tableExists(db, 'studio_automations')) return []
  const rows = db
    .prepare(
      `SELECT id, name, schedule, at_time, weekday, time_zone, enabled, version,
              next_run_at, last_run_at, updated_at
       FROM studio_automations
       ORDER BY updated_at DESC, id ASC
       LIMIT ?`,
    )
    .all(AUTOMATION_SCAN_LIMIT) as unknown as AutomationRow[]
  const candidates: Array<Candidate<StudioSearchItem>> = []
  for (const row of rows) {
    const weekday = row.weekday == null ? null : Number(row.weekday)
    const label = scheduleLabel(row.schedule, row.at_time, weekday)
    const enabled = Boolean(row.enabled)
    const status = enabled ? '已启用' : '已暂停'
    const score = matchScore(term, [
      row.name,
      row.id,
      row.schedule,
      label,
      row.at_time,
      row.time_zone,
      enabled ? '启用 已启用' : '暂停 已暂停 停用',
    ])
    if (score === 0) continue
    const item: StudioSearchItem = {
      type: 'automation',
      id: row.id,
      name: redactSearchText(row.name || row.id, 120),
      detail: [label, row.time_zone].filter(Boolean).join(' · '),
      status,
      typeLabel: '自动化',
      updatedAt: row.updated_at,
      enabled,
      schedule: row.schedule,
      scheduleLabel: label,
      atTime: row.at_time,
      weekday,
      timeZone: row.time_zone,
      nextRunAt: row.next_run_at,
      lastRunAt: row.last_run_at,
    }
    candidates.push({
      item,
      score,
      time: row.updated_at ?? '',
      tie: row.id,
      enabled,
    })
  }
  return rankAndSlice(candidates, limit)
}

function searchWorkflows(db: RelayDatabase, term: string, limit: number): StudioSearchItem[] {
  if (!tableExists(db, 'studio_workflows')) return []
  const rows = db
    .prepare(
      `SELECT id, name, state, version, steps_json, space_id, updated_at
       FROM studio_workflows
       ORDER BY updated_at DESC, id ASC
       LIMIT ?`,
    )
    .all(WORKFLOW_SCAN_LIMIT) as unknown as WorkflowRow[]
  const candidates: Array<Candidate<StudioSearchItem>> = []
  for (const row of rows) {
    const label = stateLabel(row.state)
    const score = matchScore(term, [row.name, row.id, row.state, label, '工作流 workflow'])
    if (score === 0) continue
    const steps = parseJson<unknown[]>(row.steps_json, [])
    const stepCount = Array.isArray(steps) ? steps.length : 0
    const item: StudioSearchItem = {
      type: 'workflow',
      id: row.id,
      name: redactSearchText(row.name || row.id, 120),
      detail: [label, `${stepCount} 步`].join(' · '),
      status: label,
      typeLabel: '编排',
      updatedAt: row.updated_at,
      state: row.state,
      version: Number(row.version),
      stepCount,
      spaceId: row.space_id,
    }
    candidates.push({
      item,
      score,
      time: row.updated_at ?? '',
      tie: row.id,
      enabled: true,
    })
  }
  return rankAndSlice(candidates, limit)
}

function searchWorkflowRuns(db: RelayDatabase, term: string, limit: number): StudioSearchItem[] {
  if (!tableExists(db, 'studio_workflow_runs')) return []
  const hasWorkflows = tableExists(db, 'studio_workflows')
  const rows = db
    .prepare(
      `SELECT r.id, r.workflow_id, r.conversation_id, r.state, r.created_at, r.updated_at,
              ${hasWorkflows ? 'w.name' : 'NULL'} AS workflow_name
       FROM studio_workflow_runs r
       ${hasWorkflows ? 'LEFT JOIN studio_workflows w ON w.id = r.workflow_id' : ''}
       ORDER BY r.updated_at DESC, r.id DESC
       LIMIT ?`,
    )
    .all(RUN_SCAN_LIMIT) as unknown as WorkflowRunRow[]
  const candidates: Array<Candidate<StudioSearchItem>> = []
  for (const row of rows) {
    const label = stateLabel(row.state)
    const workflowName = row.workflow_name ? redactSearchText(row.workflow_name, 100) : null
    const runName = workflowName ? `${workflowName} · 运行` : `工作流运行 ${shortId(row.id)}`
    const score = matchScore(term, [
      row.id,
      row.workflow_id,
      row.workflow_name,
      workflowName,
      runName,
      row.state,
      label,
      '运行',
    ])
    if (score === 0) continue
    const item: StudioSearchItem = {
      type: 'workflow-run',
      id: row.id,
      name: redactSearchText(runName, 140),
      detail: [shortId(row.id), row.conversation_id].filter(Boolean).join(' · '),
      status: label,
      typeLabel: '编排运行',
      updatedAt: row.updated_at,
      state: row.state,
      workflowId: row.workflow_id,
      workflowName,
      conversationId: row.conversation_id,
    }
    candidates.push({
      item,
      score,
      time: row.updated_at ?? '',
      tie: row.id,
      enabled: true,
    })
  }
  return rankAndSlice(candidates, limit)
}

function searchSpaces(db: RelayDatabase, term: string, limit: number): StudioSearchItem[] {
  if (!tableExists(db, 'studio_spaces')) return []
  const like = containsPattern(term)
  const fetchLimit = Math.min(CANDIDATE_LIMIT, Math.max(limit * 6, 60))
  const rows = db
    .prepare(
      `SELECT id, name, version, archived_at, updated_at
       FROM studio_spaces
       WHERE lower(name) LIKE ? ESCAPE '\\' OR lower(id) LIKE ? ESCAPE '\\'
       ORDER BY CASE WHEN archived_at IS NULL THEN 0 ELSE 1 END, updated_at DESC, id ASC
       LIMIT ?`,
    )
    .all(like, like, fetchLimit) as unknown as SpaceRow[]
  return rankAndSlice(
    rows.map((row) => {
      const archived = Boolean(row.archived_at)
      const item: StudioSearchItem = {
        type: 'space',
        id: row.id,
        name: redactSearchText(row.name || row.id, 120),
        detail: archived ? '已归档空间' : `空间 v${Number(row.version)}`,
        status: archived ? '已归档' : '可用',
        typeLabel: '空间',
        updatedAt: row.updated_at,
        version: Number(row.version),
        archivedAt: row.archived_at,
      }
      return {
        item,
        score: Math.max(1, matchScore(term, [row.name, row.id])),
        time: row.updated_at ?? '',
        tie: row.id,
        enabled: !archived,
      }
    }),
    limit,
  )
}

function loadModels(db: RelayDatabase): Map<string, ModelRow> {
  const models = new Map<string, ModelRow>()
  if (!tableExists(db, 'studio_models')) return models
  const rows = db
    .prepare(
      `SELECT m.id, m.version, m.provider, m.remote_model, m.endpoint_ref, m.limits_json,
              m.probe_json, m.enabled, m.updated_at
       FROM studio_models m
       WHERE m.version = (SELECT MAX(m2.version) FROM studio_models m2 WHERE m2.id = m.id)
       ORDER BY m.updated_at DESC, m.id ASC
       LIMIT ?`,
    )
    .all(MODEL_SCAN_LIMIT) as unknown as ModelRow[]
  for (const row of rows) models.set(row.id, row)
  return models
}

function loadProviders(db: RelayDatabase): Map<string, ProviderRow> {
  const providers = new Map<string, ProviderRow>()
  if (!tableExists(db, 'studio_providers')) return providers
  const rows = db
    .prepare(
      `SELECT id, name, protocol FROM studio_providers
       ORDER BY updated_at DESC, id ASC LIMIT ?`,
    )
    .all(MODEL_SCAN_LIMIT) as unknown as ProviderRow[]
  for (const row of rows) providers.set(row.id, row)
  return providers
}

export function searchStudioObjects(
  db: RelayDatabase,
  query: StudioSearchQuery,
): StudioSearchResponse {
  const rawQ = typeof query.q === 'string' ? query.q.trim() : ''
  const term = rawQ.toLowerCase()
  const limit = Math.max(1, Math.min(Math.trunc(query.limit) || SEARCH_DEFAULT_LIMIT, SEARCH_MAX_LIMIT))
  if (!term) return { limit, total: 0, groups: [] }
  // Never echo or search credential-shaped queries; the response carries no raw
  // query text at all, so a pasted token cannot round-trip through search.
  const normalizedRaw = rawQ.replace(/\s+/g, ' ').trim()
  if (redactSearchText(normalizedRaw, 100) !== normalizedRaw) {
    return { limit, total: 0, groups: [] }
  }

  const models = loadModels(db)
  const providers = loadProviders(db)
  const hasSpaces = tableExists(db, 'studio_spaces')

  const groups: StudioSearchGroup[] = []
  const definitions: Array<{ type: string; label: string; items: StudioSearchItem[] }> = [
    {
      type: 'conversations',
      label: '会话',
      items: searchConversations(db, term, limit, hasSpaces),
    },
    { type: 'projects', label: '项目', items: searchProjects(db, term, limit) },
    { type: 'targets', label: '角色与模型', items: searchTargets(db, term, limit, models, providers) },
    { type: 'skills', label: '技能', items: searchSkills(db, term, limit) },
    { type: 'workflows', label: '编排', items: searchWorkflows(db, term, limit) },
    {
      type: 'workflowRuns',
      label: '编排运行',
      items: searchWorkflowRuns(db, term, limit),
    },
    { type: 'automations', label: '自动化', items: searchAutomations(db, term, limit) },
    { type: 'spaces', label: '协作空间', items: searchSpaces(db, term, limit) },
  ]

  let remaining = SEARCH_MAX_TOTAL
  let total = 0
  for (const definition of definitions) {
    if (remaining <= 0) break
    const items = definition.items.slice(0, remaining)
    if (items.length === 0) continue
    groups.push({ type: definition.type, label: definition.label, items })
    total += items.length
    remaining -= items.length
  }

  return { limit, total, groups }
}

export function registerStudioSearchRoutes(
  app: FastifyInstance,
  services: Pick<RelayServices, 'db'>,
  prefix = '/api/v1',
): void {
  app.get(`${prefix}/studio/search`, async (request, reply: FastifyReply) => {
    const query = parseWith(searchQuerySchema, request.query)
    reply.header('Cache-Control', 'no-store')
    return ok(searchStudioObjects(services.db, query))
  })
}
