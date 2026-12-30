import path from 'node:path'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { RelayDatabase } from '../db.js'
import type { EventBus } from '../events.js'
import { ApiError, notFound } from '../errors.js'
import { ok, parseWith } from '../routes/helpers.js'
import type { RelayServices } from '../routes/types.js'
import { makeId, nowIso, parseJson, sha256 } from '../util.js'
import type {
  StudioModelDescriptor,
  StudioReasoningEffort,
  StudioRoute,
  StudioTargetKind,
} from '../types/studio.js'
import {
  catalogRevision as readCatalogRevision,
  isStudioDemoCatalogEnabled,
  seedStudioCatalog,
  updateCatalogRevision,
} from './catalog.js'
import {
  fetchProviderModels,
  inspectProviderCredential,
  isSupportedOpenAIProtocol,
  isValidStudioCredentialRef,
  ProviderRequestError,
  resolveProviderAccess,
  validateProviderEndpoint,
  type ProviderModelInfo,
} from './provider-runtime.js'
import {
  BUILTIN_MAGPIE_OPENCODE_GO,
  isOpencodeCliInstalled,
  isReservedOpencodeGoModelId,
  OPENCODE_GO_CREDENTIAL_REASON,
  OPENCODE_GO_MODEL_ID,
  OPENCODE_GO_PROVIDER,
  OPENCODE_GO_REASONING_OPTIONS,
  OPENCODE_GO_LOCKED_MODEL_FIELDS,
} from './opencode-go.js'
import type { StudioService } from './service.js'
import {
  DEFAULT_REASONING_OPTIONS,
  isReasoningEffortToken,
  MAX_REASONING_OPTIONS,
  normalizeReasoningEffortToken,
  normalizeReasoningOptionsList,
  REASONING_EFFORT_MAX_LENGTH,
  REASONING_EFFORT_PATTERN,
  reasoningEffortAllowed,
  sanitizeReasoningOptions,
} from './reasoning.js'

const PROVIDER_PROTOCOLS = [
  'openai-compatible',
  'openai-responses',
  'anthropic',
  'gemini',
  'ollama',
] as const
type ProviderProtocol = (typeof PROVIDER_PROTOCOLS)[number]

const AGENT_DISPLAY_ONLY_FIELDS = ['command', 'args', 'cwd']

const HARNESSES = ['PI', 'DSH', 'OPENCODE'] as const
type ProfileHarness = (typeof HARNESSES)[number]

const REASONING_EFFORTS: StudioReasoningEffort[] = [...DEFAULT_REASONING_OPTIONS]
const BOT_TEMPLATES = [
  'blank',
  'review',
  'release',
  'daily',
  'pr_review',
  'bug_investigate',
  'dependency_update',
  'security_review',
  'workspace_cleanup',
  'release_ready',
  'release_notes',
  'project_brief',
  'docs_maintenance',
  'daily_standup',
  'meeting_prep',
] as const
type BotTemplate = (typeof BOT_TEMPLATES)[number]

const AGENT_PERMISSIONS = ['read', 'ask', 'workspace'] as const
type AgentPermission = (typeof AGENT_PERMISSIONS)[number]

const BOT_TOOLS = ['files', 'images', 'checks', 'preview', 'write'] as const
type BotTool = (typeof BOT_TOOLS)[number]

const REMOTE_CODE_RE = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,99}$/
const MAX_CONTEXT_WINDOW = 2048 * 1024
const VISION_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp']
const MAX_IMAGE_BYTES = 8 * 1024 * 1024
const PROBE_TTL_MS = 5 * 60 * 1000
const BUILTIN_PROFILE_IDS = new Set(['ag-qh', 'ag-zy', 'bot-release', 'bot-review', 'matrix'])

function isCatalogModelVisible(row: ModelRow): boolean {
  return isStudioDemoCatalogEnabled() || (row.provider !== 'fixture' && !row.endpoint_ref.startsWith('fixture://'))
}
// Explicit role instructions are separate from the display-only `bio`.
// They are length-limited text only and never grant tools or project access.
const MAX_ROLE_INSTRUCTIONS = 8000

export type CatalogCredentialState = 'ready' | 'missing' | 'unneeded' | 'unverified'
export type CatalogProbeState = 'ok' | 'failed' | 'stale'

export interface CatalogProbe {
  state: CatalogProbeState
  checkedAt: string | null
  reason: string | null
}

export interface ProviderItem {
  id: string
  name: string
  protocol: ProviderProtocol
  endpoint: string
  enabled: boolean
  version: number
  credentialState: CatalogCredentialState
  credentialReason: string | null
  createdAt: string
  updatedAt: string
}

export interface CatalogModelItem {
  id: string
  name: string
  version: number
  provider: string
  providerId: string
  code: string
  enabled: boolean
  credentialState: CatalogCredentialState
  credentialReason: string | null
  probe: CatalogProbe
  contextWindow: number
  vision: boolean
  reasoning: boolean
  reasoningOptions: StudioReasoningEffort[]
  reasoningEffort?: StudioReasoningEffort
}

export interface ProfileItem {
  id: string
  version: number
  kind: 'agent' | 'bot'
  name: string
  bio: string
  instructions: string | null
  glyph: string | null
  harness: ProfileHarness | null
  modelId: string | null
  reasoningEffort: StudioReasoningEffort | null
  template: BotTemplate | null
  enabled: boolean
  tools: BotTool[]
  projectIds: string[]
  command?: string | null
  args?: string[]
  cwd?: string | null
  permission?: AgentPermission
  /** Launch settings are stored for display only; V5 always uses managed engine config. */
  launchConfigApplied?: boolean
  displayOnlyFields?: string[]
  createdAt: string
  updatedAt: string
}

export interface ProfileRequestItem {
  id: string
  version: number
  projectId: string | null
  path: string
  question: string
  options: string[]
  state: string
  conversationId: string | null
}

interface ProviderRow {
  id: string
  name: string
  protocol: string
  endpoint: string
  credential_ref: string | null
  enabled: number
  version: number
  created_at: string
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

interface ProfileRow {
  id: string
  kind: string
  name: string
  bio: string
  instructions: string | null
  glyph: string | null
  harness: string | null
  model_id: string | null
  reasoning_effort: string | null
  template: string | null
  tools_json: string
  project_ids_json: string
  command: string | null
  args_json: string
  cwd: string | null
  permission: string | null
  enabled: number
  version: number
  created_at: string
  updated_at: string
}

interface ProfileRequestRow {
  id: string
  profile_id: string
  version: number
  project_id: string | null
  path: string
  question: string
  options_json: string
  state: string
  conversation_id: string | null
  created_at: string
  updated_at: string
}

interface ProviderProbeRow {
  id: string
  provider_id: string
  provider_version: number
  created_at: string
  expires_at: string
  items_json: string
}

interface StoredProbeItem {
  code: string
  name: string
  capabilities: {
    vision: boolean
    reasoning: boolean
    contextWindow: number
  }
}

interface StoredLimits {
  name?: string
  contextWindow?: number
  vision?: boolean
  reasoning?: boolean
  reasoningOptions?: string[]
  reasoningEffort?: string | null
  mimeTypes?: string[]
  maxBytes?: number
  routes?: StudioRoute[]
  stream?: string
  canAbort?: boolean
  [key: string]: unknown
}

interface NormalizedProfile {
  kind: 'agent' | 'bot'
  name: string
  bio: string
  instructions: string | null
  glyph: string | null
  harness: ProfileHarness | null
  modelId: string | null
  reasoningEffort: StudioReasoningEffort | null
  template: BotTemplate | null
  enabled: boolean
  command: string | null
  args: string[]
  cwd: string | null
  permission: AgentPermission | null
  tools: BotTool[]
  projectIds: string[]
}

export interface StudioCatalogAdminDeps {
  db: RelayDatabase
  events: EventBus
  studio?: StudioService
}

export function ensureCatalogAdminSchema(db: RelayDatabase): void {
  db.exec(`
CREATE TABLE IF NOT EXISTS studio_providers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  protocol TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  credential_ref TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS studio_profile_requests (
  id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  project_id TEXT,
  path TEXT NOT NULL,
  question TEXT NOT NULL,
  options_json TEXT NOT NULL DEFAULT '[]',
  state TEXT NOT NULL DEFAULT 'pending',
  conversation_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_studio_profile_requests_profile
  ON studio_profile_requests(profile_id, created_at, id);

CREATE TABLE IF NOT EXISTS studio_profiles (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  bio TEXT NOT NULL,
  instructions TEXT,
  glyph TEXT,
  harness TEXT,
  model_id TEXT,
  reasoning_effort TEXT,
  template TEXT,
  tools_json TEXT NOT NULL DEFAULT '[]',
  project_ids_json TEXT NOT NULL DEFAULT '[]',
  command TEXT,
  args_json TEXT NOT NULL DEFAULT '[]',
  cwd TEXT,
  permission TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_studio_profiles_kind ON studio_profiles(kind, name);

CREATE TABLE IF NOT EXISTS studio_provider_probes (
  id TEXT PRIMARY KEY,
  provider_id TEXT NOT NULL,
  provider_version INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  items_json TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS idx_studio_provider_probes_provider
  ON studio_provider_probes(provider_id, created_at);
`)
  ensureColumn(db, 'studio_profiles', 'instructions', 'TEXT')
  ensureColumn(db, 'studio_profiles', 'command', 'TEXT')
  ensureColumn(db, 'studio_profiles', 'args_json', "TEXT NOT NULL DEFAULT '[]'")
  ensureColumn(db, 'studio_profiles', 'cwd', 'TEXT')
  ensureColumn(db, 'studio_profiles', 'permission', 'TEXT')
}

function ensureColumn(db: RelayDatabase, table: string, column: string, definition: string): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
  if (columns.some((item) => item.name === column)) return
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
}

function invalid(message: string, messageEn: string, details?: unknown): never {
  throw new ApiError(400, 'VALIDATION_ERROR', message, messageEn, details)
}

function versionConflict(currentVersion: number, details: Record<string, unknown> = {}): never {
  throw new ApiError(
    409,
    'VERSION_CONFLICT',
    '配置已被修改，请重新读取后再试。',
    'The configuration changed; reload it and try again.',
    { currentVersion, ...details },
  )
}

function requireString(value: unknown, field: string, min: number, max: number): string {
  if (typeof value !== 'string') {
    invalid(`${field} 必须是字符串。`, `${field} must be a string.`, { field })
  }
  const trimmed = value.trim()
  if (trimmed.length < min || trimmed.length > max) {
    invalid(
      `${field} 长度必须在 ${min}–${max} 个字符之间。`,
      `${field} must be between ${min} and ${max} characters.`,
      { field },
    )
  }
  return trimmed
}

function optionalString(
  value: unknown,
  field: string,
  min: number,
  max: number,
): string | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  return requireString(value, field, min, max)
}

function requireBoolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') {
    invalid(`${field} 必须是布尔值。`, `${field} must be a boolean.`, { field })
  }
  return value
}

function requireEnum<T extends string>(value: unknown, allowed: readonly T[], field: string): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    invalid(
      `${field} 取值不合法。`,
      `${field} has an invalid value.`,
      { field, allowed: [...allowed] },
    )
  }
  return value as T
}

function requirePositiveInt(value: unknown, field: string): number {
  const numeric =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^\d+$/.test(value.trim())
        ? Number(value.trim())
        : Number.NaN
  if (!Number.isInteger(numeric) || numeric <= 0) {
    invalid(`${field} 必须是正整数。`, `${field} must be a positive integer.`, { field })
  }
  return numeric
}

function normalizeRemoteCode(value: unknown): string {
  const code = requireString(value, 'code', 1, 100)
  if (!REMOTE_CODE_RE.test(code)) {
    invalid(
      'code 必须匹配 ^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,99}$。',
      'code must match ^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,99}$.',
      { field: 'code' },
    )
  }
  return code
}

function normalizeContextWindow(value: unknown): number {
  const numeric =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^\d+$/.test(value.trim())
        ? Number(value.trim())
        : Number.NaN
  if (!Number.isInteger(numeric) || numeric < 1 || numeric > MAX_CONTEXT_WINDOW) {
    invalid(
      `contextWindow 必须是 1–${MAX_CONTEXT_WINDOW} 之间的整数 token 数。`,
      `contextWindow must be an integer between 1 and ${MAX_CONTEXT_WINDOW} tokens.`,
      { field: 'contextWindow' },
    )
  }
  return numeric
}

function normalizeModelReasoningOptions(
  value: unknown,
  reasoning: boolean,
  field = 'reasoningOptions',
): StudioReasoningEffort[] {
  if (!reasoning) {
    if (value === undefined || value === null) return []
    const empty = normalizeReasoningOptionsList(value)
    if (empty && empty.length === 0) return []
    invalid(
      '模型不支持推理时不能设置 reasoningOptions。',
      'reasoningOptions cannot be set when reasoning is false.',
      { field },
    )
  }
  if (value === undefined || value === null) return [...REASONING_EFFORTS]
  const options = normalizeReasoningOptionsList(value)
  if (!options) {
    invalid(
      `reasoningOptions 必须是最多 ${MAX_REASONING_OPTIONS} 项的合法推理档位数组（小写字母、数字、点、短横线或下划线，每项最长 32 字符）。`,
      `reasoningOptions must be an array of at most ${MAX_REASONING_OPTIONS} valid effort tokens.`,
      { field },
    )
  }
  if (options.length === 0 || !options.some((entry) => entry !== 'auto')) {
    invalid(
      '可调推理模型至少需要一个具体推理档位（不能只有 auto 或空列表）。',
      'Reasoning models need at least one concrete effort option besides auto.',
      { field },
    )
  }
  return options
}

function normalizeModelReasoningEffort(
  value: unknown,
  reasoning: boolean,
  options: readonly StudioReasoningEffort[],
  field = 'reasoningEffort',
): StudioReasoningEffort | null {
  if (value === undefined || value === null || value === '') return null
  const effort = normalizeReasoningEffortToken(value)
  if (!effort) {
    invalid(
      `${field} 不是合法的推理档位（仅支持小写字母、数字、点、短横线和下划线，最长 32 字符）。`,
      `${field} is not a valid reasoning effort token.`,
      { field },
    )
  }
  if (!reasoning) {
    invalid(
      '模型不支持推理时不能设置 reasoningEffort。',
      'reasoningEffort cannot be set when reasoning is false.',
      { field },
    )
  }
  if (!reasoningEffortAllowed(effort, options)) {
    invalid(
      `默认推理强度 ${effort} 不在可用推理档位中。`,
      `Default reasoning effort ${effort} is not included in reasoningOptions.`,
      { field, reasoningEffort: effort, allowed: [...options] },
    )
  }
  return effort
}

function normalizeEndpoint(value: unknown): string {
  const raw = requireString(value, 'endpoint', 1, 2048)
  const result = validateProviderEndpoint(raw)
  if (!result.ok) {
    switch (result.problem) {
      case 'whitespace':
        invalid('endpoint 不能包含空白字符。', 'endpoint must not contain whitespace.', {
          field: 'endpoint',
        })
      case 'scheme':
        invalid('endpoint 只支持 http 或 https。', 'endpoint must use http or https.', {
          field: 'endpoint',
        })
      case 'credentials':
        invalid(
          'endpoint 不能包含用户名或密码。',
          'endpoint must not include credentials.',
          { field: 'endpoint' },
        )
      case 'query':
        invalid(
          'endpoint 不能包含查询串或片段。',
          'endpoint must not include a query string or fragment.',
          { field: 'endpoint' },
        )
      case 'hostname':
        invalid('endpoint 缺少主机名。', 'endpoint must include a hostname.', {
          field: 'endpoint',
        })
      case 'external_http':
        invalid(
          '外部供应商地址必须使用 HTTPS；仅本地回环地址允许 HTTP。',
          'External provider endpoints must use HTTPS; only loopback addresses may use HTTP.',
          { field: 'endpoint' },
        )
      default:
        invalid('endpoint 必须是有效的 HTTP(S) 地址。', 'endpoint must be a valid HTTP(S) URL.', {
          field: 'endpoint',
        })
    }
  }
  return result.endpoint
}

function redactEndpoint(endpoint: string): string {
  const checked = validateProviderEndpoint(endpoint)
  if (checked.ok) return checked.endpoint
  try {
    const url = new URL(endpoint)
    url.username = ''
    url.password = ''
    url.search = ''
    url.hash = ''
    let normalized = url.toString()
    if (url.pathname === '/' && normalized.endsWith('/')) normalized = normalized.slice(0, -1)
    return normalized
  } catch {
    return endpoint.replace(/^(https?:\/\/)[^/@]+@/i, '$1').replace(/[?#].*$/, '')
  }
}

function normalizeCredentialRef(
  value: unknown,
  currentRef?: string | null,
): string | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value !== 'string') {
    invalid('credentialRef 必须是字符串。', 'credentialRef must be a string.', {
      field: 'credentialRef',
    })
  }
  const trimmed = value.trim()
  if (!trimmed) return null
  if (trimmed.length > 256) {
    invalid('credentialRef 不能超过 256 个字符。', 'credentialRef must be at most 256 characters.', {
      field: 'credentialRef',
    })
  }
  if (isValidStudioCredentialRef(trimmed)) return trimmed
  const current = typeof currentRef === 'string' ? currentRef.trim() : ''
  // Preserve a legacy stored reference when an existing provider is saved
  // with the same payload; any new non-env value (including plaintext keys) is
  // rejected so credentials are never accepted through the API.
  if (current && trimmed === current) return trimmed
  invalid(
    '仅支持 env:MATRIX_STUDIO_KEY_<NAME> 形式的凭据引用（NAME 仅限大写字母、数字、下划线）；不接受明文密钥，旧引用请迁移。',
    'Only env:MATRIX_STUDIO_KEY_<NAME> credential references are supported (NAME uses uppercase letters, digits, underscores); plaintext secrets are not accepted—migrate legacy references.',
    { field: 'credentialRef' },
  )
}

function credentialStateFor(
  protocol: string,
  endpoint: string,
  credentialRef: string | null | undefined,
): { state: CatalogCredentialState; reason: string | null } {
  const inspection = inspectProviderCredential(protocol, endpoint, credentialRef)
  return { state: inspection.state, reason: inspection.reason }
}

function mapProbe(raw: string): CatalogProbe {
  const parsed = parseJson<{ state?: unknown; checkedAt?: unknown; reason?: unknown }>(raw, {})
  const state: CatalogProbeState =
    parsed.state === 'ok' || parsed.state === 'failed' || parsed.state === 'stale'
      ? parsed.state
      : 'stale'
  return {
    state,
    checkedAt: typeof parsed.checkedAt === 'string' ? parsed.checkedAt : null,
    reason: typeof parsed.reason === 'string' ? parsed.reason : null,
  }
}

function mapProviderRow(row: ProviderRow): ProviderItem {
  const credential = credentialStateFor(row.protocol, row.endpoint, row.credential_ref)
  return {
    id: row.id,
    name: row.name,
    protocol: row.protocol as ProviderProtocol,
    endpoint: redactEndpoint(row.endpoint),
    enabled: Boolean(row.enabled),
    version: Number(row.version),
    credentialState: credential.state,
    credentialReason: credential.reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function mapRequestRow(row: ProfileRequestRow): ProfileRequestItem {
  const options = parseJson<unknown>(row.options_json, [])
  return {
    id: row.id,
    version: Number(row.version),
    projectId: row.project_id,
    path: row.path,
    question: row.question,
    options: Array.isArray(options)
      ? options.filter((item): item is string => typeof item === 'string')
      : [],
    state: row.state,
    conversationId: row.conversation_id,
  }
}

function readBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null
}

function parseStringArray(raw: string): string[] {
  const value = parseJson<unknown>(raw, [])
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

export class StudioCatalogAdminService {
  private readonly requestLocks = new Map<string, Promise<void>>()

  constructor(private readonly deps: StudioCatalogAdminDeps) {
    ensureCatalogAdminSchema(deps.db)
    seedStudioCatalog(deps.db)
    this.ensureBuiltinMagpieOpenCodeGoCatalog()
  }

  /**
   * Seed the local default OpenCode Go HTTP route once in production. The
   * provider/model stay normal editable catalog rows afterwards; explicit user
   * deletion or edits are never overwritten on later starts.
   */
  private ensureBuiltinMagpieOpenCodeGoCatalog(): void {
    if (isStudioDemoCatalogEnabled()) return
    const seeded = this.db
      .prepare("SELECT value FROM schema_meta WHERE key = 'studio_builtin_magpie_opencode_go'")
      .get() as { value: string } | undefined
    if (seeded?.value) return
    const cfg = BUILTIN_MAGPIE_OPENCODE_GO
    const now = nowIso()
    const limits = {
      name: cfg.modelName,
      contextWindow: cfg.contextWindow,
      vision: cfg.vision,
      reasoning: cfg.reasoning,
      reasoningOptions: [...REASONING_EFFORTS],
      reasoningEffort: null,
      mimeTypes: [...VISION_MIME_TYPES],
      maxBytes: MAX_IMAGE_BYTES,
      routes: ['reply'],
      stream: 'token',
      canAbort: true,
    }
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT OR IGNORE INTO studio_providers(
            id, name, protocol, endpoint, credential_ref, enabled, version, created_at, updated_at
          ) VALUES (?, ?, 'openai-compatible', ?, NULL, 1, 1, ?, ?)`,
        )
        .run(cfg.providerId, cfg.providerName, cfg.endpoint, now, now)
      this.db
        .prepare(
          `INSERT OR IGNORE INTO studio_models(
            id, version, provider, remote_model, endpoint_ref, credential_ref,
            limits_json, probe_json, enabled, updated_at
          ) VALUES (?, 1, ?, ?, ?, NULL, ?, ?, 1, ?)`,
        )
        .run(
          cfg.modelId,
          cfg.providerId,
          cfg.remoteModel,
          cfg.providerId,
          JSON.stringify(limits),
          JSON.stringify({ state: 'stale', checkedAt: null, reason: null }),
          now,
        )
      const targetExists = this.db
        .prepare("SELECT 1 AS ok FROM studio_targets WHERE kind = 'model' AND id = ?")
        .get(cfg.modelId)
      if (!targetExists) {
        const descriptor: StudioModelDescriptor = {
          id: cfg.modelId,
          version: 1,
          name: cfg.modelName,
          routes: ['reply'],
          stream: 'token',
          canAbort: true,
          mimeTypes: [...VISION_MIME_TYPES],
          maxBytes: MAX_IMAGE_BYTES,
          contextWindow: cfg.contextWindow,
          reasoningOptions: [...REASONING_EFFORTS],
        }
        this.upsertTarget({
          id: cfg.modelId,
          kind: 'model',
          version: 1,
          name: cfg.modelName,
          bio: `自定义模型 · ${cfg.providerName} · ${cfg.remoteModel}`,
          modelIds: [cfg.modelId],
          defaultModelId: cfg.modelId,
          templateRef: null,
          config: { routes: ['reply'], reason: null, models: [descriptor] },
          enabled: true,
          now,
        })
      }
      this.db
        .prepare(
          `INSERT INTO schema_meta(key, value) VALUES ('studio_builtin_magpie_opencode_go', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        )
        .run(now)
      this.bumpCatalogRevision()
    })
  }

  private async withRequestLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.requestLocks.get(key) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    this.requestLocks.set(key, current)
    await previous.catch(() => undefined)
    try {
      return await fn()
    } finally {
      release()
      if (this.requestLocks.get(key) === current) this.requestLocks.delete(key)
    }
  }

  private get db(): RelayDatabase {
    return this.deps.db
  }

  private bumpCatalogRevision(): number {
    const revision = updateCatalogRevision(this.db)
    this.deps.events.emit('studio.catalog.updated', { catalogRevision: revision })
    return revision
  }

  // ---------------------------------------------------------------------------
  // Providers
  // ---------------------------------------------------------------------------

  private findProviderRow(providerId: string): ProviderRow | undefined {
    return this.db.prepare('SELECT * FROM studio_providers WHERE id = ?').get(providerId) as
      | ProviderRow
      | undefined
  }

  private requireProviderRow(providerId: string): ProviderRow {
    const row = this.findProviderRow(providerId)
    if (!row) throw notFound('Provider', providerId)
    return row
  }

  listProviders(): { items: ProviderItem[] } {
    const rows = this.db
      .prepare('SELECT * FROM studio_providers ORDER BY created_at ASC, id ASC')
      .all() as unknown as ProviderRow[]
    return { items: rows.map(mapProviderRow) }
  }

  getProvider(providerId: string): { item: ProviderItem } {
    return { item: mapProviderRow(this.requireProviderRow(providerId)) }
  }

  createProvider(payload: {
    name: string
    protocol: ProviderProtocol
    endpoint: string
    credentialRef?: string | null
    enabled?: boolean
  }): { item: ProviderItem; catalogRevision: number } {
    const input = (payload ?? {}) as Record<string, unknown>
    const name = requireString(input.name, 'name', 1, 80)
    const protocol = requireEnum(input.protocol, PROVIDER_PROTOCOLS, 'protocol')
    const endpoint = normalizeEndpoint(input.endpoint)
    const credentialRef = normalizeCredentialRef(input.credentialRef, null) ?? null
    const enabled = input.enabled === undefined ? true : requireBoolean(input.enabled, 'enabled')
    const id = makeId('PV')
    const now = nowIso()
    const result = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO studio_providers(
            id, name, protocol, endpoint, credential_ref, enabled, version, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        )
        .run(id, name, protocol, endpoint, credentialRef, enabled ? 1 : 0, now, now)
      const revision = this.bumpCatalogRevision()
      return { item: mapProviderRow(this.requireProviderRow(id)), catalogRevision: revision }
    })
    return result
  }

  updateProvider(
    providerId: string,
    payload: {
      expectedVersion: number
      name?: string
      protocol?: ProviderProtocol
      endpoint?: string
      credentialRef?: string | null
      enabled?: boolean
    },
  ): { item: ProviderItem; catalogRevision: number } {
    const row = this.requireProviderRow(providerId)
    const input = (payload ?? {}) as Record<string, unknown>
    const expectedVersion = requirePositiveInt(input.expectedVersion, 'expectedVersion')
    if (expectedVersion !== Number(row.version)) versionConflict(Number(row.version))
    const name = input.name === undefined ? row.name : requireString(input.name, 'name', 1, 80)
    const protocol =
      input.protocol === undefined
        ? (row.protocol as ProviderProtocol)
        : requireEnum(input.protocol, PROVIDER_PROTOCOLS, 'protocol')
    const endpoint = input.endpoint === undefined ? row.endpoint : normalizeEndpoint(input.endpoint)
    const credentialRef =
      input.credentialRef === undefined
        ? row.credential_ref
        : (normalizeCredentialRef(input.credentialRef, row.credential_ref) ?? null)
    const enabled =
      input.enabled === undefined ? Boolean(row.enabled) : requireBoolean(input.enabled, 'enabled')
    const nextVersion = Number(row.version) + 1
    const now = nowIso()
    const result = this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE studio_providers
           SET name = ?, protocol = ?, endpoint = ?, credential_ref = ?, enabled = ?, version = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(name, protocol, endpoint, credentialRef, enabled ? 1 : 0, nextVersion, now, providerId)
      const revision = this.bumpCatalogRevision()
      return { item: mapProviderRow(this.requireProviderRow(providerId)), catalogRevision: revision }
    })
    return result
  }

  deleteProvider(
    providerId: string,
    expectedVersion?: number,
  ): { removed: true; catalogRevision: number } {
    const row = this.requireProviderRow(providerId)
    if (expectedVersion !== undefined) {
      const version = requirePositiveInt(expectedVersion, 'expectedVersion')
      if (version !== Number(row.version)) versionConflict(Number(row.version))
    }
    const models = this.db
      .prepare('SELECT DISTINCT id FROM studio_models WHERE provider = ? ORDER BY id ASC')
      .all(providerId) as Array<{ id: string }>
    if (models.length > 0) {
      throw new ApiError(
        409,
        'RESOURCE_IN_USE',
        '供应商仍被模型引用，无法删除。',
        'The provider is still referenced by models and cannot be deleted.',
        { providerId, models: models.map((item) => item.id) },
      )
    }
    const result = this.db.transaction(() => {
      this.db.prepare('DELETE FROM studio_provider_probes WHERE provider_id = ?').run(providerId)
      this.db.prepare('DELETE FROM studio_providers WHERE id = ?').run(providerId)
      const revision = this.bumpCatalogRevision()
      return { removed: true as const, catalogRevision: revision }
    })
    return result
  }

  async testProvider(providerId: string): Promise<{
    state: 'ok' | 'failed'
    checkedAt: string
    reason: string | null
  }> {
    const row = this.requireProviderRow(providerId)
    if (!row.enabled) {
      throw new ApiError(
        422,
        'INVALID_STATE_TRANSITION',
        '供应商已停用，无法检查连接。',
        'The provider is disabled, so its connection cannot be checked.',
        { providerId, enabled: false },
      )
    }
    if (!isSupportedOpenAIProtocol(row.protocol)) {
      throw new ApiError(
        422,
        'CAPABILITY_UNSUPPORTED',
        `暂不支持协议 ${row.protocol} 的连接检查；当前仅支持 OpenAI Chat Completions 兼容接口与 OpenAI Responses 接口。`,
        `Connection checks are not supported for protocol ${row.protocol}; only OpenAI Chat Completions compatible (openai-compatible) and OpenAI Responses (openai-responses) interfaces are supported.`,
        { providerId, protocol: row.protocol, supported: ['openai-compatible', 'openai-responses'] },
      )
    }
    const access = resolveProviderAccess({
      protocol: row.protocol,
      endpoint: row.endpoint,
      credentialRef: row.credential_ref,
    })
    try {
      await fetchProviderModels(access.endpoint, access.apiKey)
      return { state: 'ok', checkedAt: nowIso(), reason: null }
    } catch (error) {
      if (error instanceof ProviderRequestError) {
        return { state: 'failed', checkedAt: nowIso(), reason: error.message }
      }
      throw error
    }
  }

  private providerModelExists(providerId: string, code: string): boolean {
    const row = this.db
      .prepare('SELECT 1 AS ok FROM studio_models WHERE provider = ? AND remote_model = ? LIMIT 1')
      .get(providerId, code) as { ok: number } | undefined
    return Boolean(row)
  }

  async probeProvider(
    providerId: string,
    body: { expectedVersion?: number } = {},
  ): Promise<{
    state: 'ok' | 'failed'
    checkedAt: string
    reason: string | null
    probeId: string
    expiresAt: string
    items: Array<{
      code: string
      name: string
      imported: boolean
      capabilities: { vision: boolean; reasoning: boolean; contextWindow: number }
    }>
  }> {
    const row = this.requireProviderRow(providerId)
    const input = (body ?? {}) as Record<string, unknown>
    if (input.expectedVersion !== undefined) {
      const expectedVersion = requirePositiveInt(input.expectedVersion, 'expectedVersion')
      if (expectedVersion !== Number(row.version)) versionConflict(Number(row.version))
    }
    if (!row.enabled) {
      throw new ApiError(
        422,
        'INVALID_STATE_TRANSITION',
        '供应商已停用，无法探测模型列表。',
        'The provider is disabled and cannot be probed.',
        { providerId, enabled: false },
      )
    }
    if (!isSupportedOpenAIProtocol(row.protocol)) {
      throw new ApiError(
        422,
        'CAPABILITY_UNSUPPORTED',
        `暂不支持协议 ${row.protocol} 的模型探测；当前仅支持 OpenAI Chat Completions 兼容接口与 OpenAI Responses 接口。`,
        `Probing is not supported for protocol ${row.protocol}; only OpenAI Chat Completions compatible (openai-compatible) and OpenAI Responses (openai-responses) are supported.`,
        { providerId, protocol: row.protocol, supported: ['openai-compatible', 'openai-responses'] },
      )
    }
    const access = resolveProviderAccess({
      protocol: row.protocol,
      endpoint: row.endpoint,
      credentialRef: row.credential_ref,
    })
    const now = nowIso()
    const expiresAt = new Date(Date.now() + PROBE_TTL_MS).toISOString()
    const probeId = makeId('PB')
    let models: ProviderModelInfo[]
    try {
      models = await fetchProviderModels(access.endpoint, access.apiKey)
    } catch (error) {
      if (error instanceof ProviderRequestError) {
        return {
          state: 'failed',
          checkedAt: nowIso(),
          reason: error.message,
          probeId,
          expiresAt,
          items: [],
        }
      }
      throw error
    }
    const items = models.map((item) => ({
      code: item.code,
      name: item.name,
      imported: this.providerModelExists(providerId, item.code),
      capabilities: { ...item.capabilities },
    }))
    this.db
      .prepare(
        `INSERT INTO studio_provider_probes(
          id, provider_id, provider_version, created_at, expires_at, items_json
        ) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(probeId, providerId, Number(row.version), now, expiresAt, JSON.stringify(items))
    return {
      state: 'ok',
      checkedAt: now,
      reason: null,
      probeId,
      expiresAt,
      items,
    }
  }

  importProviderModels(
    providerId: string,
    payload: { expectedVersion: number; probeId: string; codes: string[] },
  ): { items: CatalogModelItem[]; skipped: number; catalogRevision: number } {
    const input = (payload ?? {}) as Record<string, unknown>
    const expectedVersion = requirePositiveInt(input.expectedVersion, 'expectedVersion')
    const probeId = requireString(input.probeId, 'probeId', 1, 128)
    if (!Array.isArray(input.codes) || input.codes.length < 1 || input.codes.length > 100) {
      invalid('codes 必须是 1–100 个模型代码的数组。', 'codes must contain 1-100 model codes.', {
        field: 'codes',
      })
    }
    const codes: string[] = []
    const seen = new Set<string>()
    for (const raw of input.codes) {
      const code = normalizeRemoteCode(raw)
      if (seen.has(code)) continue
      seen.add(code)
      codes.push(code)
    }
    const provider = this.requireProviderRow(providerId)
    if (expectedVersion !== Number(provider.version)) versionConflict(Number(provider.version))
    if (!isSupportedOpenAIProtocol(provider.protocol)) {
      throw new ApiError(
        422,
        'CAPABILITY_UNSUPPORTED',
        `暂不支持协议 ${provider.protocol} 的模型导入；当前仅支持 OpenAI Chat Completions 兼容接口与 OpenAI Responses 接口。`,
        `Importing models is not supported for protocol ${provider.protocol}; only OpenAI Chat Completions compatible (openai-compatible) and OpenAI Responses (openai-responses) are supported.`,
        { providerId, protocol: provider.protocol, supported: ['openai-compatible', 'openai-responses'] },
      )
    }
    const probe = this.db
      .prepare('SELECT * FROM studio_provider_probes WHERE id = ?')
      .get(probeId) as ProviderProbeRow | undefined
    if (!probe || probe.provider_id !== providerId) {
      throw new ApiError(
        422,
        'INVALID_STATE_TRANSITION',
        '探测批次无效，请重新探测供应商。',
        'The probe batch is invalid; probe the provider again.',
        { probeId },
      )
    }
    if (Number(probe.provider_version) !== Number(provider.version)) {
      throw new ApiError(
        409,
        'VERSION_CONFLICT',
        '供应商配置已变化，探测批次已失效，请重新探测。',
        'The provider changed and the probe batch is stale; probe again.',
        { currentVersion: Number(provider.version), probeId },
      )
    }
    const expiresMs = Date.parse(probe.expires_at)
    if (!Number.isFinite(expiresMs) || expiresMs <= Date.now()) {
      throw new ApiError(
        422,
        'INVALID_STATE_TRANSITION',
        '探测批次已过期，请重新探测供应商。',
        'The probe batch expired; probe the provider again.',
        { probeId, expiresAt: probe.expires_at },
      )
    }
    const probeItems = parseJson<StoredProbeItem[]>(probe.items_json, [])
    const byCode = new Map<string, StoredProbeItem>()
    for (const item of probeItems) {
      if (item && typeof item.code === 'string') byCode.set(item.code, item)
    }
    for (const code of codes) {
      if (!byCode.has(code)) {
        invalid(
          `探测批次中不存在模型代码 ${code}。`,
          `Model code ${code} is not part of the probe batch.`,
          { field: 'codes', code },
        )
      }
    }
    const now = nowIso()
    const result = this.db.transaction(() => {
      const items: CatalogModelItem[] = []
      let skipped = 0
      let created = 0
      for (const code of codes) {
        if (this.providerModelExists(providerId, code)) {
          skipped += 1
          continue
        }
        const fixture = byCode.get(code)
        if (!fixture) continue
        const capabilities = fixture.capabilities
        const rawContextWindow = Number(capabilities?.contextWindow)
        const contextWindow =
          Number.isInteger(rawContextWindow) &&
          rawContextWindow > 0 &&
          rawContextWindow <= MAX_CONTEXT_WINDOW
            ? rawContextWindow
            : 0
        const verboseName =
          typeof fixture.name === 'string' && fixture.name.trim()
            ? fixture.name.trim().slice(0, 48)
            : code
        const id = this.allocateModelId(code)
        this.insertModelRecord({
          id,
          provider,
          code,
          name: verboseName,
          contextWindow,
          vision: Boolean(capabilities?.vision),
          reasoning: Boolean(capabilities?.reasoning),
          reasoningEffort: null,
          enabled: true,
          probeJson: JSON.stringify({
            state: 'ok',
            checkedAt: now,
            reason: null,
            source: 'provider-probe',
          }),
          now,
        })
        const row = this.findLatestModelRow(id)
        if (row) items.push(this.modelItem(row))
        created += 1
      }
      const revision = created > 0 ? this.bumpCatalogRevision() : readCatalogRevision(this.db)
      return { items, skipped, catalogRevision: revision }
    })
    return result
  }

  // ---------------------------------------------------------------------------
  // Models
  // ---------------------------------------------------------------------------

  private findLatestModelRow(modelId: string): ModelRow | undefined {
    return this.db
      .prepare('SELECT * FROM studio_models WHERE id = ? ORDER BY version DESC LIMIT 1')
      .get(modelId) as ModelRow | undefined
  }

  /**
   * Resolve an omitted profile model to an enabled catalog default. Prefer a
   * real configured provider model over the local fixture, then the seeded
   * default, then any enabled real/default model. Never return null: an Agent
   * or Bot without a usable model would be accepted and only fail at reply time.
   */
  private resolveDefaultProfileModelId(): string {
    const rows = this.db
      .prepare(
        `SELECT m.* FROM studio_models m
         WHERE m.version = (SELECT MAX(m2.version) FROM studio_models m2 WHERE m2.id = m.id)
           AND m.enabled = 1
         ORDER BY m.id ASC`,
      )
      .all() as unknown as ModelRow[]
    // The fixed OpenCode Go model is an explicit cloud-cost choice and never a
    // silent default for new profiles.
    const available = rows.filter((row) => row.id !== OPENCODE_GO_MODEL_ID && isCatalogModelVisible(row))
    if (!available.length) {
      throw new ApiError(
        422,
        'MODEL_UNAVAILABLE',
        '当前没有可用模型，无法为角色解析默认模型；请先在模型设置中启用或导入模型。',
        'No enabled model is available to resolve the profile default model; enable or import a model first.',
        { reason: 'no_enabled_model' },
      )
    }
    const real = available.find(
      (row) => row.provider !== 'fixture' && row.provider !== OPENCODE_GO_PROVIDER,
    )
    const seededDefault = available.find((row) => row.id === 'mdl-chat')
    return (real ?? seededDefault ?? available[0]!).id
  }

  private validateProfileModelRow(modelId: string): ModelRow {
    const model = this.findLatestModelRow(modelId)
    if (!model || !isCatalogModelVisible(model)) {
      invalid('modelId 引用的模型不存在。', 'modelId references an unknown model.', {
        field: 'modelId',
      })
    }
    if (!model.enabled) {
      throw new ApiError(
        422,
        'MODEL_UNAVAILABLE',
        `模型 ${modelId} 已停用，不能用于角色默认模型。`,
        `Model ${modelId} is disabled and cannot be used as a profile default model.`,
        { field: 'modelId', modelId, reason: 'model_disabled' },
      )
    }
    return model
  }

  private requireLatestModelRow(modelId: string): ModelRow {
    const row = this.findLatestModelRow(modelId)
    if (!row || !isCatalogModelVisible(row)) throw notFound('Model', modelId)
    return row
  }

  private allocateModelId(code: string): string {
    const base =
      code
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 32) || 'model'
    for (let attempt = 0; attempt < 32; attempt += 1) {
      const candidate = makeId(`mdl-${base}`)
      if (isReservedOpencodeGoModelId(candidate)) continue
      const exists = this.db
        .prepare('SELECT 1 AS ok FROM studio_models WHERE id = ? LIMIT 1')
        .get(candidate)
      if (!exists) return candidate
    }
    let generated = makeId('mdl')
    while (isReservedOpencodeGoModelId(generated)) generated = makeId('mdl')
    return generated
  }

  private targetNameForModel(modelId: string): string | null {
    const row = this.db
      .prepare(
        `SELECT name FROM studio_targets WHERE kind = 'model' AND id = ?
         ORDER BY version DESC LIMIT 1`,
      )
      .get(modelId) as { name: string } | undefined
    return row?.name ?? null
  }

  private modelItem(row: ModelRow): CatalogModelItem {
    const provider = this.findProviderRow(row.provider)
    const limits = parseJson<StoredLimits>(row.limits_json, {})
    const mimeTypes = Array.isArray(limits.mimeTypes)
      ? limits.mimeTypes.filter((item): item is string => typeof item === 'string')
      : []
    const vision = readBoolean(limits.vision, mimeTypes.some((item) => item.startsWith('image/')))
    const reasoning = readBoolean(limits.reasoning, row.provider === 'fixture')
    const contextWindow =
      typeof limits.contextWindow === 'number' && Number.isFinite(limits.contextWindow)
        ? limits.contextWindow
        : 0
    const name =
      typeof limits.name === 'string' && limits.name.trim()
        ? limits.name
        : (this.targetNameForModel(row.id) ?? row.remote_model)
    const credential = provider
      ? credentialStateFor(provider.protocol, provider.endpoint, provider.credential_ref)
      : row.provider === OPENCODE_GO_PROVIDER
        ? { state: 'unverified' as const, reason: OPENCODE_GO_CREDENTIAL_REASON }
        : row.provider === 'fixture'
          ? { state: 'unneeded' as const, reason: null }
          : { state: 'missing' as const, reason: '模型关联的供应商不存在。' }
    const effortRaw = limits.reasoningEffort
    const reasoningEffort =
      reasoning && isReasoningEffortToken(effortRaw) ? effortRaw : null
    const storedOptions = sanitizeReasoningOptions(limits.reasoningOptions)
    const reasoningOptions = reasoning
      ? isReservedOpencodeGoModelId(row.id)
        ? [...OPENCODE_GO_REASONING_OPTIONS]
        : storedOptions.length > 0
          ? storedOptions
          : [...REASONING_EFFORTS]
      : []
    return {
      id: row.id,
      name,
      version: Number(row.version),
      provider: provider?.name ?? row.provider,
      providerId: row.provider,
      code: row.remote_model,
      enabled: Boolean(row.enabled),
      credentialState: credential.state,
      credentialReason: credential.reason,
      probe: mapProbe(row.probe_json),
      contextWindow,
      vision,
      reasoning,
      reasoningOptions,
      ...(reasoningEffort ? { reasoningEffort } : {}),
    }
  }

  private descriptorForModelRow(row: ModelRow): StudioModelDescriptor {
    const item = this.modelItem(row)
    return {
      id: item.id,
      version: item.version,
      name: item.name,
      routes: ['reply'],
      stream: 'token',
      canAbort: true,
      mimeTypes: item.vision ? [...VISION_MIME_TYPES] : [],
      maxBytes: item.vision ? MAX_IMAGE_BYTES : 0,
      contextWindow: item.contextWindow,
      reasoningOptions: item.reasoningOptions,
    }
  }

  private upsertTarget(input: {
    id: string
    kind: StudioTargetKind
    version: number
    name: string
    bio: string
    modelIds: string[]
    defaultModelId: string | null
    templateRef: string | null
    config: Record<string, unknown>
    enabled: boolean
    now: string
    disableOthers?: boolean
  }): void {
    if (input.disableOthers !== false) {
      this.db
        .prepare(
          `UPDATE studio_targets SET enabled = 0
           WHERE kind = ? AND id = ? AND version <> ?`,
        )
        .run(input.kind, input.id, input.version)
    }
    this.db
      .prepare(
        `INSERT INTO studio_targets(
          id, kind, version, name, bio, custom_agent_id, model_ids_json, default_model_id,
          template_ref, config_json, enabled, updated_at
        ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(kind, id, version) DO UPDATE SET
          name = excluded.name,
          bio = excluded.bio,
          model_ids_json = excluded.model_ids_json,
          default_model_id = excluded.default_model_id,
          template_ref = excluded.template_ref,
          config_json = excluded.config_json,
          enabled = excluded.enabled,
          updated_at = excluded.updated_at`,
      )
      .run(
        input.id,
        input.kind,
        input.version,
        input.name,
        input.bio,
        JSON.stringify(input.modelIds),
        input.defaultModelId,
        input.templateRef,
        JSON.stringify(input.config),
        input.enabled ? 1 : 0,
        input.now,
      )
  }

  private insertModelRecord(args: {
    id: string
    provider: ProviderRow
    code: string
    name: string
    contextWindow: number
    vision: boolean
    reasoning: boolean
    reasoningOptions?: StudioReasoningEffort[]
    reasoningEffort: StudioReasoningEffort | null
    enabled: boolean
    probeJson: string
    now: string
  }): void {
    if (isReservedOpencodeGoModelId(args.id)) {
      invalid(
        `${OPENCODE_GO_MODEL_ID} 是 OpenCode Go 保留模型 ID，不能用于自定义模型。`,
        `${OPENCODE_GO_MODEL_ID} is a reserved OpenCode Go model ID and cannot be used for custom models.`,
        { field: 'modelId', modelId: args.id },
      )
    }
    const mimeTypes = args.vision ? [...VISION_MIME_TYPES] : []
    const maxBytes = args.vision ? MAX_IMAGE_BYTES : 0
    const reasoningOptions = args.reasoning
      ? args.reasoningOptions && args.reasoningOptions.length > 0
        ? [...args.reasoningOptions]
        : [...REASONING_EFFORTS]
      : []
    const limits: StoredLimits = {
      name: args.name,
      contextWindow: args.contextWindow,
      vision: args.vision,
      reasoning: args.reasoning,
      reasoningOptions,
      reasoningEffort: args.reasoning ? args.reasoningEffort : null,
      mimeTypes,
      maxBytes,
      routes: ['reply'],
      stream: 'token',
      canAbort: true,
    }
    this.db
      .prepare(
        `INSERT INTO studio_models(
          id, version, provider, remote_model, endpoint_ref, credential_ref,
          limits_json, probe_json, enabled, updated_at
        ) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        args.id,
        args.provider.id,
        args.code,
        args.provider.id,
        args.provider.credential_ref,
        JSON.stringify(limits),
        args.probeJson,
        args.enabled ? 1 : 0,
        args.now,
      )
    const descriptor: StudioModelDescriptor = {
      id: args.id,
      version: 1,
      name: args.name,
      routes: ['reply'],
      stream: 'token',
      canAbort: true,
      mimeTypes,
      maxBytes,
      contextWindow: args.contextWindow,
      reasoningOptions,
    }
    this.upsertTarget({
      id: args.id,
      kind: 'model',
      version: 1,
      name: args.name,
      bio: `自定义模型 · ${args.provider.name} · ${args.code}`,
      modelIds: [args.id],
      defaultModelId: args.id,
      templateRef: null,
      config: { routes: ['reply'], reason: null, models: [descriptor] },
      enabled: args.enabled,
      now: args.now,
      disableOthers: false,
    })
  }

  listModels(): {
    items: CatalogModelItem[]
    nextCursor: null
    catalogRevision: number
  } {
    const rows = this.db
      .prepare(
        `SELECT m.* FROM studio_models m
         WHERE m.version = (SELECT MAX(m2.version) FROM studio_models m2 WHERE m2.id = m.id)
         ORDER BY m.id ASC`,
      )
      .all() as unknown as ModelRow[]
    const items = rows
      .filter(isCatalogModelVisible)
      .filter(
        (row) => row.id !== OPENCODE_GO_MODEL_ID || isOpencodeCliInstalled(),
      )
      .map((row) => this.modelItem(row))
    return {
      items,
      nextCursor: null,
      catalogRevision: readCatalogRevision(this.db),
    }
  }

  getModel(modelId: string): { item: CatalogModelItem; catalogRevision: number } {
    const row = this.requireLatestModelRow(modelId)
    return { item: this.modelItem(row), catalogRevision: readCatalogRevision(this.db) }
  }

  createModel(payload: {
    providerId: string
    code: string
    name: string
    contextWindow: number
    vision: boolean
    reasoning: boolean
    reasoningOptions?: StudioReasoningEffort[] | null
    reasoningEffort?: StudioReasoningEffort | null
    enabled?: boolean
  }): { item: CatalogModelItem; catalogRevision: number } {
    const input = (payload ?? {}) as Record<string, unknown>
    const providerId = requireString(input.providerId, 'providerId', 1, 128)
    const provider = this.requireProviderRow(providerId)
    const code = normalizeRemoteCode(input.code)
    const name = requireString(input.name, 'name', 1, 48)
    const contextWindow = normalizeContextWindow(input.contextWindow)
    const vision = requireBoolean(input.vision, 'vision')
    const reasoning = requireBoolean(input.reasoning, 'reasoning')
    const reasoningOptions = normalizeModelReasoningOptions(input.reasoningOptions, reasoning)
    const reasoningEffort = normalizeModelReasoningEffort(
      input.reasoningEffort,
      reasoning,
      reasoningOptions,
    )
    const enabled = input.enabled === undefined ? true : requireBoolean(input.enabled, 'enabled')
    const now = nowIso()
    const result = this.db.transaction(() => {
      const id = this.allocateModelId(code)
      this.insertModelRecord({
        id,
        provider,
        code,
        name,
        contextWindow,
        vision,
        reasoning,
        reasoningOptions,
        reasoningEffort,
        enabled,
        probeJson: JSON.stringify({ state: 'stale', checkedAt: null, reason: null }),
        now,
      })
      const revision = this.bumpCatalogRevision()
      return { item: this.modelItem(this.requireLatestModelRow(id)), catalogRevision: revision }
    })
    return result
  }

  updateModel(
    modelId: string,
    payload: {
      expectedVersion: number
      name?: string
      enabled?: boolean
      contextWindow?: number
      vision?: boolean
      reasoning?: boolean
      reasoningOptions?: StudioReasoningEffort[] | null
      reasoningEffort?: StudioReasoningEffort | null
    },
  ): { item: CatalogModelItem; catalogRevision: number } {
    const row = this.requireLatestModelRow(modelId)
    const input = (payload ?? {}) as Record<string, unknown>
    const expectedVersion = requirePositiveInt(input.expectedVersion, 'expectedVersion')
    const currentVersion = Number(row.version)
    if (expectedVersion !== currentVersion) versionConflict(currentVersion)
    if (isReservedOpencodeGoModelId(modelId)) {
      for (const field of OPENCODE_GO_LOCKED_MODEL_FIELDS) {
        if (input[field] !== undefined) {
          throw new ApiError(
            409,
            'RESOURCE_IN_USE',
            'OpenCode Go 固定模型只支持启用或停用，不能修改名称、上下文窗口、视觉或推理能力。',
            'The fixed OpenCode Go model only supports enable/disable; its name, context window, vision and reasoning capabilities cannot be changed.',
            { modelId, field },
          )
        }
      }
    }
    const current = this.modelItem(row)
    const name =
      input.name === undefined ? current.name : requireString(input.name, 'name', 1, 48)
    const enabled =
      input.enabled === undefined ? Boolean(row.enabled) : requireBoolean(input.enabled, 'enabled')
    const contextWindow =
      input.contextWindow === undefined
        ? current.contextWindow
        : normalizeContextWindow(input.contextWindow)
    const vision =
      input.vision === undefined ? current.vision : requireBoolean(input.vision, 'vision')
    const reasoning =
      input.reasoning === undefined ? current.reasoning : requireBoolean(input.reasoning, 'reasoning')
    const reasoningOptions =
      input.reasoningOptions === undefined
        ? reasoning
          ? current.reasoningOptions.length > 0
            ? [...current.reasoningOptions]
            : [...REASONING_EFFORTS]
          : []
        : normalizeModelReasoningOptions(input.reasoningOptions, reasoning)
    let reasoningEffort: StudioReasoningEffort | null
    if (input.reasoningEffort === undefined) {
      reasoningEffort = reasoning
        ? normalizeModelReasoningEffort(
            current.reasoningEffort ?? null,
            reasoning,
            reasoningOptions,
          )
        : null
    } else {
      reasoningEffort = normalizeModelReasoningEffort(
        input.reasoningEffort,
        reasoning,
        reasoningOptions,
      )
    }
    const limitsChanged =
      contextWindow !== current.contextWindow ||
      vision !== current.vision ||
      reasoning !== current.reasoning ||
      JSON.stringify(reasoningOptions) !== JSON.stringify(current.reasoningOptions) ||
      reasoningEffort !== (current.reasoningEffort ?? null)
    const previousLimits = parseJson<StoredLimits>(row.limits_json, {})
    const mimeTypes = vision ? [...VISION_MIME_TYPES] : []
    const maxBytes = vision ? MAX_IMAGE_BYTES : 0
    const limits: StoredLimits = {
      ...previousLimits,
      name,
      contextWindow,
      vision,
      reasoning,
      reasoningOptions,
      reasoningEffort: reasoning ? reasoningEffort : null,
      mimeTypes,
      maxBytes,
      routes: ['reply'],
      stream: 'token',
      canAbort: true,
    }
    const probeJson = limitsChanged
      ? JSON.stringify({ state: 'stale', checkedAt: null, reason: null })
      : row.probe_json
    const nextVersion = currentVersion + 1
    const now = nowIso()
    const result = this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE studio_models
           SET version = ?, limits_json = ?, probe_json = ?, enabled = ?, updated_at = ?
           WHERE id = ? AND version = ?`,
        )
        .run(nextVersion, JSON.stringify(limits), probeJson, enabled ? 1 : 0, now, modelId, currentVersion)
      const updatedRow = this.requireLatestModelRow(modelId)
      const descriptor = this.descriptorForModelRow(updatedRow)
      const previousTarget = this.db
        .prepare(
          `SELECT bio FROM studio_targets WHERE kind = 'model' AND id = ?
           ORDER BY version DESC LIMIT 1`,
        )
        .get(modelId) as { bio: string } | undefined
      const bio = previousTarget?.bio || `自定义模型 · ${updatedRow.remote_model}`
      this.upsertTarget({
        id: modelId,
        kind: 'model',
        version: nextVersion,
        name,
        bio,
        modelIds: [modelId],
        defaultModelId: modelId,
        templateRef: null,
        config: { routes: ['reply'], reason: null, models: [descriptor] },
        enabled,
        now,
      })
      const revision = this.bumpCatalogRevision()
      return { item: this.modelItem(updatedRow), catalogRevision: revision }
    })
    return result
  }

  async probeModel(
    modelId: string,
    body: { version: number },
  ): Promise<{ model: CatalogModelItem; catalogRevision: number }> {
    const row = this.requireLatestModelRow(modelId)
    const input = (body ?? {}) as Record<string, unknown>
    const version = requirePositiveInt(input.version, 'version')
    const currentVersion = Number(row.version)
    if (version !== currentVersion) versionConflict(currentVersion)
    if (row.provider === OPENCODE_GO_PROVIDER || isReservedOpencodeGoModelId(modelId)) {
      throw new ApiError(
        422,
        'CAPABILITY_UNSUPPORTED',
        'OpenCode Go 固定模型使用本机 CLI 登录；目录不读取、不验证登录状态，也不执行在线探测。',
        'The fixed OpenCode Go model relies on the local CLI login; the catalog neither reads nor verifies login state and does not probe it online.',
        { modelId },
      )
    }
    const now = nowIso()
    if (row.provider === 'fixture') {
      return this.db.transaction(() => {
        this.db
          .prepare(
            `UPDATE studio_models SET probe_json = ?, updated_at = ?
             WHERE id = ? AND version = ?`,
          )
          .run(
            JSON.stringify({ state: 'ok', checkedAt: now, reason: null, source: 'fixture' }),
            now,
            modelId,
            version,
          )
        const revision = this.bumpCatalogRevision()
        return {
          model: this.modelItem(this.requireLatestModelRow(modelId)),
          catalogRevision: revision,
        }
      })
    }
    if (!row.enabled) {
      throw new ApiError(
        422,
        'INVALID_STATE_TRANSITION',
        '模型已停用，无法探测。',
        'The model is disabled and cannot be probed.',
        { modelId, enabled: false },
      )
    }
    const provider = this.findProviderRow(row.provider)
    if (!provider) {
      throw new ApiError(
        422,
        'INVALID_STATE_TRANSITION',
        `模型关联的供应商 ${row.provider} 不存在，无法探测。`,
        `The provider ${row.provider} referenced by this model does not exist and cannot be probed.`,
        { modelId, providerId: row.provider },
      )
    }
    if (!provider.enabled) {
      throw new ApiError(
        422,
        'INVALID_STATE_TRANSITION',
        '供应商已停用，无法探测该模型。',
        'The provider is disabled and the model cannot be probed.',
        { modelId, providerId: provider.id, enabled: false },
      )
    }
    const access = resolveProviderAccess({
      protocol: provider.protocol,
      endpoint: provider.endpoint,
      credentialRef: provider.credential_ref,
    })
    let probeState: 'ok' | 'failed'
    let probeReason: string | null
    try {
      const models = await fetchProviderModels(access.endpoint, access.apiKey)
      if (models.some((item) => item.code === row.remote_model)) {
        probeState = 'ok'
        probeReason = null
      } else {
        probeState = 'failed'
        probeReason = `供应商模型列表中未找到 ${row.remote_model}。`
      }
    } catch (error) {
      if (!(error instanceof ProviderRequestError)) throw error
      probeState = 'failed'
      probeReason = error.message
    }
    const checkedAt = nowIso()
    return this.db.transaction(() => {
      const latest = this.requireLatestModelRow(modelId)
      if (Number(latest.version) !== version) versionConflict(Number(latest.version))
      this.db
        .prepare(
          `UPDATE studio_models SET probe_json = ?, updated_at = ?
           WHERE id = ? AND version = ?`,
        )
        .run(
          JSON.stringify({
            state: probeState,
            checkedAt,
            reason: probeReason,
            source: 'provider',
          }),
          checkedAt,
          modelId,
          version,
        )
      const revision = this.bumpCatalogRevision()
      return {
        model: this.modelItem(this.requireLatestModelRow(modelId)),
        catalogRevision: revision,
      }
    })
  }

  // ---------------------------------------------------------------------------
  // Profiles
  // ---------------------------------------------------------------------------

  private ensureBuiltinProfiles(): void {
    if (!isStudioDemoCatalogEnabled()) return
    this.db.transaction(() => {
      const rows = this.db
        .prepare(
          `SELECT * FROM studio_targets
           WHERE kind IN ('agent', 'bot') AND version = 1 AND id IN ('ag-qh', 'bot-release')`,
        )
        .all() as Array<{
        id: string
        kind: string
        name: string
        bio: string
        model_ids_json: string
        default_model_id: string | null
        enabled: number
        updated_at: string
        config_json: string
      }>
      for (const target of rows) {
        const exists = this.db
          .prepare('SELECT 1 AS ok FROM studio_profiles WHERE id = ?')
          .get(target.id)
        if (exists) continue
        const config = parseJson<Record<string, unknown>>(target.config_json, {})
        const harness =
          target.kind === 'agent' && typeof config.harness === 'string' ? config.harness : null
        const glyph = target.id === 'ag-qh' ? '禾' : '报'
        const template = target.kind === 'bot' ? 'release' : null
        this.db
          .prepare(
            `INSERT OR IGNORE INTO studio_profiles(
              id, kind, name, bio, glyph, harness, model_id, reasoning_effort, template,
              tools_json, project_ids_json, command, args_json, cwd, permission,
              enabled, version, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, '[]', '[]', NULL, '[]', NULL, NULL, ?, 1, ?, ?)`,
          )
          .run(
            target.id,
            target.kind,
            target.name,
            target.bio,
            glyph,
            harness,
            target.default_model_id,
            template,
            Number(target.enabled),
            target.updated_at,
            target.updated_at,
          )
      }
    })
  }

  private findProfileRow(profileId: string): ProfileRow | undefined {
    return this.db.prepare('SELECT * FROM studio_profiles WHERE id = ?').get(profileId) as
      | ProfileRow
      | undefined
  }

  private requireProfileRow(profileId: string): ProfileRow {
    this.ensureBuiltinProfiles()
    const row = this.findProfileRow(profileId)
    if (!row) throw notFound('Profile', profileId)
    return row
  }

  private profileExists(profileId: string): boolean {
    this.ensureBuiltinProfiles()
    return Boolean(this.findProfileRow(profileId))
  }

  private normalizeProfile(
    kindInput: unknown,
    raw: Record<string, unknown>,
  ): NormalizedProfile {
    const kind = requireEnum(kindInput, ['agent', 'bot'] as const, 'kind')
    const name = requireString(raw.name, 'name', 1, 40)
    // `bio` is display-only profile description. It is never promoted to a role prompt.
    const bio = requireString(raw.bio, 'bio', 1, 600)
    let instructions: string | null = null
    if (raw.instructions !== undefined && raw.instructions !== null) {
      if (typeof raw.instructions !== 'string') {
        invalid('instructions 必须是字符串或 null。', 'instructions must be a string or null.', {
          field: 'instructions',
        })
      }
      const trimmed = raw.instructions.trim()
      if (trimmed.length > MAX_ROLE_INSTRUCTIONS) {
        invalid(
          `角色指令最多 ${MAX_ROLE_INSTRUCTIONS} 个字符。`,
          `Role instructions may contain at most ${MAX_ROLE_INSTRUCTIONS} characters.`,
          { field: 'instructions' },
        )
      }
      if (trimmed.length > 0) instructions = trimmed
    }
    let glyph: string | null = null
    if (raw.glyph !== undefined && raw.glyph !== null) {
      const trimmed = requireString(raw.glyph, 'glyph', 0, 8)
      glyph = trimmed ? trimmed : null
    }
    let modelId: string | null = null
    if (raw.modelId !== undefined && raw.modelId !== null && raw.modelId !== '') {
      modelId = requireString(raw.modelId, 'modelId', 1, 128)
      this.validateProfileModelRow(modelId)
    } else {
      modelId = this.resolveDefaultProfileModelId()
    }
    let reasoningEffort: StudioReasoningEffort | null = null
    if (
      raw.reasoningEffort !== undefined &&
      raw.reasoningEffort !== null &&
      raw.reasoningEffort !== ''
    ) {
      const effort = normalizeReasoningEffortToken(raw.reasoningEffort)
      if (!effort) {
        invalid(
          'reasoningEffort 不是合法的推理档位。',
          'reasoningEffort is not a valid reasoning effort token.',
          { field: 'reasoningEffort' },
        )
      }
      reasoningEffort = effort
    }
    const enabled =
      raw.enabled === undefined ? true : requireBoolean(raw.enabled, 'enabled')

    if (kind === 'agent') {
      const harness = requireEnum(raw.harness, HARNESSES, 'harness')
      if (raw.template !== undefined && raw.template !== null && raw.template !== '') {
        invalid('Agent 不支持 template。', 'Agents do not accept a template.', {
          field: 'template',
        })
      }
      if (raw.tools !== undefined && raw.tools !== null) {
        if (!Array.isArray(raw.tools)) {
          invalid('tools 必须是数组。', 'tools must be an array.', { field: 'tools' })
        }
        if (raw.tools.length > 0) {
          invalid('Agent 不支持 tools。', 'Agents do not accept tools.', { field: 'tools' })
        }
      }
      if (raw.projectIds !== undefined && raw.projectIds !== null) {
        if (!Array.isArray(raw.projectIds)) {
          invalid('projectIds 必须是数组。', 'projectIds must be an array.', {
            field: 'projectIds',
          })
        }
        if (raw.projectIds.length > 0) {
          invalid('Agent 不支持 projectIds。', 'Agents do not accept projectIds.', {
            field: 'projectIds',
          })
        }
      }
      let command: string | null = null
      if (raw.command !== undefined && raw.command !== null && raw.command !== '') {
        command = requireString(raw.command, 'command', 1, 260)
      }
      let args: string[] = []
      if (raw.args !== undefined && raw.args !== null) {
        if (!Array.isArray(raw.args) || raw.args.length > 50) {
          invalid('args 必须是最多 50 项的字符串数组。', 'args must be an array of at most 50 strings.', {
            field: 'args',
          })
        }
        args = raw.args.map((item, index) => {
          if (typeof item !== 'string' || item.length > 200) {
            invalid(`args[${index}] 必须是不超过 200 字符的字符串。`, `args[${index}] must be a string of at most 200 characters.`, {
              field: 'args',
            })
          }
          return item
        })
      }
      let cwd: string | null = null
      if (raw.cwd !== undefined && raw.cwd !== null && raw.cwd !== '') {
        cwd = requireString(raw.cwd, 'cwd', 1, 1024)
        if (!path.isAbsolute(cwd)) {
          invalid('cwd 必须是绝对路径。', 'cwd must be an absolute path.', { field: 'cwd' })
        }
      }
      let permission: AgentPermission = 'ask'
      if (raw.permission !== undefined && raw.permission !== null && raw.permission !== '') {
        permission = requireEnum(raw.permission, AGENT_PERMISSIONS, 'permission')
      }
      return {
        kind,
        name,
        bio,
        instructions,
        glyph,
        harness,
        modelId,
        reasoningEffort,
        template: null,
        enabled,
        command,
        args,
        cwd,
        permission,
        tools: [],
        projectIds: [],
      }
    }

    if (raw.harness !== undefined && raw.harness !== null && raw.harness !== '') {
      invalid('Bot 不支持 harness。', 'Bots do not accept a harness.', { field: 'harness' })
    }
    let template: BotTemplate = 'blank'
    if (raw.template !== undefined && raw.template !== null && raw.template !== '') {
      template = requireEnum(raw.template, BOT_TEMPLATES, 'template')
    }
    const tools: BotTool[] = []
    if (raw.tools !== undefined && raw.tools !== null) {
      if (!Array.isArray(raw.tools) || raw.tools.length > BOT_TOOLS.length) {
        invalid('tools 必须是合法工具数组。', 'tools must be an array of valid tools.', {
          field: 'tools',
        })
      }
      for (const item of raw.tools) {
        const tool = requireEnum(item, BOT_TOOLS, 'tools')
        if (!tools.includes(tool)) tools.push(tool)
      }
      if (tools.includes('write') && !tools.includes('files')) {
        invalid('tools 包含 write 时必须同时包含 files。', 'tools must include files when write is enabled.', {
          field: 'tools',
        })
      }
    }
    const projectIds: string[] = []
    if (raw.projectIds !== undefined && raw.projectIds !== null) {
      if (!Array.isArray(raw.projectIds) || raw.projectIds.length > 20) {
        invalid('projectIds 必须是最多 20 项的数组。', 'projectIds must be an array of at most 20 items.', {
          field: 'projectIds',
        })
      }
      for (const item of raw.projectIds) {
        const projectId = requireString(item, 'projectIds', 1, 128)
        if (!projectIds.includes(projectId)) projectIds.push(projectId)
      }
    }
    if (raw.command !== undefined && raw.command !== null && raw.command !== '') {
      invalid('Bot 不支持 command。', 'Bots do not accept a command.', { field: 'command' })
    }
    if (raw.args !== undefined && raw.args !== null && (!Array.isArray(raw.args) || raw.args.length > 0)) {
      invalid('Bot 不支持 args。', 'Bots do not accept args.', { field: 'args' })
    }
    if (raw.cwd !== undefined && raw.cwd !== null && raw.cwd !== '') {
      invalid('Bot 不支持 cwd。', 'Bots do not accept cwd.', { field: 'cwd' })
    }
    if (raw.permission !== undefined && raw.permission !== null && raw.permission !== '') {
      invalid('Bot 不支持 permission。', 'Bots do not accept permission.', { field: 'permission' })
    }
    return {
      kind,
      name,
      bio,
      instructions,
      glyph,
      harness: null,
      modelId,
      reasoningEffort,
      template,
      enabled,
      command: null,
      args: [],
      cwd: null,
      permission: null,
      tools,
      projectIds,
    }
  }

  private profileItem(row: ProfileRow): ProfileItem {
    const base: ProfileItem = {
      id: row.id,
      version: Number(row.version),
      kind: row.kind as 'agent' | 'bot',
      name: row.name,
      bio: row.bio,
      instructions: row.instructions ?? null,
      glyph: row.glyph,
      harness: (row.harness as ProfileHarness | null) ?? null,
      modelId: row.model_id,
      reasoningEffort: (row.reasoning_effort as StudioReasoningEffort | null) ?? null,
      template: (row.template as BotTemplate | null) ?? null,
      enabled: Boolean(row.enabled),
      tools: parseStringArray(row.tools_json) as BotTool[],
      projectIds: parseStringArray(row.project_ids_json),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
    if (row.kind === 'agent') {
      return {
        ...base,
        command: row.command,
        args: parseStringArray(row.args_json),
        cwd: row.cwd,
        permission: (row.permission as AgentPermission | null) ?? 'ask',
        launchConfigApplied: false,
        displayOnlyFields: [...AGENT_DISPLAY_ONLY_FIELDS],
      }
    }
    return {
      ...base,
      launchConfigApplied: false,
      displayOnlyFields: [],
    }
  }

  private syncProfileTarget(
    profile: NormalizedProfile,
    profileId: string,
    version: number,
    now: string,
  ): void {
    let descriptor: StudioModelDescriptor | null = null
    const modelIds: string[] = []
    if (profile.modelId) {
      const modelRow = this.findLatestModelRow(profile.modelId)
      if (modelRow) {
        descriptor = this.descriptorForModelRow(modelRow)
        modelIds.push(modelRow.id)
      }
    }
    const config: Record<string, unknown> = {
      routes: profile.kind === 'bot' ? ['reply'] : ['reply', 'task'],
      reason: null,
      harness: profile.kind === 'agent' ? profile.harness : null,
      models: descriptor ? [descriptor] : [],
      defaultModelId: profile.modelId,
      reasoningOptions: descriptor?.reasoningOptions ?? [],
      ...(profile.glyph ? { glyph: profile.glyph } : {}),
      ...(profile.reasoningEffort ? { reasoningEffort: profile.reasoningEffort } : {}),
      instructions: profile.instructions,
      ...(profile.kind === 'bot'
        ? {
            template: profile.template,
            tools: profile.tools,
            projectIds: profile.projectIds,
          }
        : {
            command: profile.command,
            args: profile.args,
            cwd: profile.cwd,
            permission: profile.permission,
          }),
    }
    this.upsertTarget({
      id: profileId,
      kind: profile.kind,
      version,
      name: profile.name,
      bio: profile.bio,
      modelIds,
      defaultModelId: profile.modelId,
      templateRef: profile.kind === 'bot' ? profile.template : null,
      config,
      enabled: profile.enabled,
      now,
    })
  }

  listProfiles(query: { kind?: 'agent' | 'bot'; q?: string } = {}): {
    items: ProfileItem[]
    nextCursor: null
  } {
    this.ensureBuiltinProfiles()
    const input = (query ?? {}) as Record<string, unknown>
    const clauses: string[] = []
    if (!isStudioDemoCatalogEnabled()) {
      // Leave edited profiles accessible so their owner can select a new model.
      clauses.push("NOT (id IN ('ag-qh', 'bot-release') AND version = 1)")
    }
    const params: string[] = []
    if (input.kind !== undefined && input.kind !== null && input.kind !== '') {
      const kind = requireEnum(input.kind, ['agent', 'bot'] as const, 'kind')
      clauses.push('kind = ?')
      params.push(kind)
    }
    if (input.q !== undefined && input.q !== null && input.q !== '') {
      const q = requireString(input.q, 'q', 1, 100).toLowerCase()
      const like = `%${q}%`
      clauses.push('(lower(id) LIKE ? OR lower(name) LIKE ? OR lower(bio) LIKE ?)')
      params.push(like, like, like)
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = this.db
      .prepare(`SELECT * FROM studio_profiles ${where} ORDER BY kind ASC, name ASC, id ASC`)
      .all(...params) as unknown as ProfileRow[]
    return { items: rows.map((row) => this.profileItem(row)), nextCursor: null }
  }

  getProfile(profileId: string): { item: ProfileItem } {
    return { item: this.profileItem(this.requireProfileRow(profileId)) }
  }

  createProfile(payload: {
    kind: 'agent' | 'bot'
    name: string
    bio: string
    instructions?: string | null
    glyph?: string | null
    harness?: ProfileHarness | null
    modelId?: string | null
    reasoningEffort?: StudioReasoningEffort | null
    template?: BotTemplate | null
    enabled?: boolean
    command?: string | null
    args?: string[]
    cwd?: string | null
    permission?: AgentPermission | null
    tools?: BotTool[]
    projectIds?: string[]
  }): { item: ProfileItem; catalogRevision: number } {
    this.ensureBuiltinProfiles()
    const input = (payload ?? {}) as Record<string, unknown>
    const profile = this.normalizeProfile(input.kind, input)
    const id = makeId('PRF')
    const now = nowIso()
    const result = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO studio_profiles(
            id, kind, name, bio, instructions, glyph, harness, model_id, reasoning_effort, template,
            tools_json, project_ids_json, command, args_json, cwd, permission,
            enabled, version, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        )
        .run(
          id,
          profile.kind,
          profile.name,
          profile.bio,
          profile.instructions,
          profile.glyph,
          profile.harness,
          profile.modelId,
          profile.reasoningEffort,
          profile.template,
          JSON.stringify(profile.tools),
          JSON.stringify(profile.projectIds),
          profile.command,
          JSON.stringify(profile.args),
          profile.cwd,
          profile.permission,
          profile.enabled ? 1 : 0,
          now,
          now,
        )
      this.syncProfileTarget(profile, id, 1, now)
      const revision = this.bumpCatalogRevision()
      return {
        item: this.profileItem(this.requireProfileRow(id)),
        catalogRevision: revision,
      }
    })
    return result
  }

  updateProfile(
    profileId: string,
    payload: {
      expectedVersion: number
      kind?: 'agent' | 'bot'
      name?: string
      bio?: string
      instructions?: string | null
      glyph?: string | null
      harness?: ProfileHarness | null
      modelId?: string | null
      reasoningEffort?: StudioReasoningEffort | null
      template?: BotTemplate | null
      enabled?: boolean
      command?: string | null
      args?: string[]
      cwd?: string | null
      permission?: AgentPermission | null
      tools?: BotTool[]
      projectIds?: string[]
    },
  ): { item: ProfileItem; catalogRevision: number } {
    this.ensureBuiltinProfiles()
    const row = this.requireProfileRow(profileId)
    const input = (payload ?? {}) as Record<string, unknown>
    const expectedVersion = requirePositiveInt(input.expectedVersion, 'expectedVersion')
    const currentVersion = Number(row.version)
    if (expectedVersion !== currentVersion) versionConflict(currentVersion)
    if (input.kind !== undefined && input.kind !== row.kind) {
      invalid('不能修改档案的 kind。', 'A profile kind cannot be changed.', { field: 'kind' })
    }
    const current: Record<string, unknown> = {
      kind: row.kind,
      name: row.name,
      bio: row.bio,
      instructions: row.instructions ?? null,
      glyph: row.glyph,
      harness: row.harness,
      modelId: row.model_id,
      reasoningEffort: row.reasoning_effort,
      template: row.template,
      enabled: Boolean(row.enabled),
      command: row.command,
      args: parseStringArray(row.args_json),
      cwd: row.cwd,
      permission: row.permission,
      tools: parseStringArray(row.tools_json),
      projectIds: parseStringArray(row.project_ids_json),
    }
    const mutableKeys = [
      'name',
      'bio',
      'instructions',
      'glyph',
      'harness',
      'modelId',
      'reasoningEffort',
      'template',
      'enabled',
      'command',
      'args',
      'cwd',
      'permission',
      'tools',
      'projectIds',
    ]
    const merged: Record<string, unknown> = { ...current }
    for (const key of mutableKeys) {
      if (input[key] !== undefined) merged[key] = input[key]
    }
    if (BUILTIN_PROFILE_IDS.has(profileId)) {
      if (typeof merged.name === 'string' && merged.name.trim() !== row.name) {
        throw new ApiError(
          409,
          'RESOURCE_IN_USE',
          '内置档案的名称不可修改。',
          'Built-in profile names cannot be changed.',
          { id: profileId, field: 'name', builtin: true },
        )
      }
      if (
        profileId === 'ag-qh' &&
        typeof merged.harness === 'string' &&
        merged.harness !== row.harness
      ) {
        throw new ApiError(
          409,
          'RESOURCE_IN_USE',
          '内置档案的引擎不可修改。',
          'The built-in profile harness cannot be changed.',
          { id: profileId, field: 'harness', builtin: true },
        )
      }
    }
    const profile = this.normalizeProfile(row.kind, merged)
    const nextVersion = currentVersion + 1
    const now = nowIso()
    const result = this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE studio_profiles SET
            kind = ?, name = ?, bio = ?, instructions = ?, glyph = ?, harness = ?, model_id = ?,
            reasoning_effort = ?, template = ?, tools_json = ?, project_ids_json = ?,
            command = ?, args_json = ?, cwd = ?, permission = ?, enabled = ?,
            version = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          profile.kind,
          profile.name,
          profile.bio,
          profile.instructions,
          profile.glyph,
          profile.harness,
          profile.modelId,
          profile.reasoningEffort,
          profile.template,
          JSON.stringify(profile.tools),
          JSON.stringify(profile.projectIds),
          profile.command,
          JSON.stringify(profile.args),
          profile.cwd,
          profile.permission,
          profile.enabled ? 1 : 0,
          nextVersion,
          now,
          profileId,
        )
      this.syncProfileTarget(profile, profileId, nextVersion, now)
      const revision = this.bumpCatalogRevision()
      return {
        item: this.profileItem(this.requireProfileRow(profileId)),
        catalogRevision: revision,
      }
    })
    return result
  }

  deleteProfile(
    profileId: string,
    expectedVersion?: number,
  ): { removed: true; catalogRevision: number } {
    this.ensureBuiltinProfiles()
    if (BUILTIN_PROFILE_IDS.has(profileId)) {
      throw new ApiError(
        409,
        'RESOURCE_IN_USE',
        '内置档案不可删除，只能停用。',
        'Built-in profiles cannot be deleted; disable them instead.',
        { id: profileId, builtin: true },
      )
    }
    const row = this.requireProfileRow(profileId)
    if (expectedVersion !== undefined) {
      const version = requirePositiveInt(expectedVersion, 'expectedVersion')
      if (version !== Number(row.version)) versionConflict(Number(row.version))
    }
    const requests = this.db
      .prepare('SELECT COUNT(*) AS count FROM studio_profile_requests WHERE profile_id = ?')
      .get(profileId) as { count: number | bigint } | undefined
    if (Number(requests?.count ?? 0) > 0) {
      throw new ApiError(
        409,
        'RESOURCE_IN_USE',
        '档案仍有待处理或历史请求，无法删除。',
        'The profile still has requests and cannot be deleted.',
        { id: profileId, requests: Number(requests?.count ?? 0) },
      )
    }
    const result = this.db.transaction(() => {
      this.db.prepare('DELETE FROM studio_profiles WHERE id = ?').run(profileId)
      this.db
        .prepare('DELETE FROM studio_targets WHERE kind = ? AND id = ?')
        .run(row.kind, profileId)
      const revision = this.bumpCatalogRevision()
      return { removed: true as const, catalogRevision: revision }
    })
    return result
  }

  // ---------------------------------------------------------------------------
  // Profile requests
  // ---------------------------------------------------------------------------

  listProfileRequests(profileId: string): { items: ProfileRequestItem[]; nextCursor: null } {
    this.requireProfileRow(profileId)
    const rows = this.db
      .prepare(
        `SELECT * FROM studio_profile_requests WHERE profile_id = ?
         ORDER BY created_at ASC, id ASC`,
      )
      .all(profileId) as unknown as ProfileRequestRow[]
    return { items: rows.map(mapRequestRow), nextCursor: null }
  }

  createProfileRequest(
    profileId: string,
    payload: {
      projectId?: string | null
      path: string
      question: string
      options: string[]
      conversationId?: string | null
    },
  ): { item: ProfileRequestItem } {
    this.requireProfileRow(profileId)
    const input = (payload ?? {}) as Record<string, unknown>
    let projectId: string | null = null
    if (input.projectId !== undefined && input.projectId !== null && input.projectId !== '') {
      projectId = requireString(input.projectId, 'projectId', 1, 128)
    }
    const requestPath = requireString(input.path, 'path', 1, 1000)
    const question = requireString(input.question, 'question', 1, 600)
    if (!Array.isArray(input.options) || input.options.length < 1 || input.options.length > 20) {
      invalid('options 必须是 1–20 个选项的数组。', 'options must contain 1-20 choices.', {
        field: 'options',
      })
    }
    const options = input.options.map((item) => requireString(item, 'options', 1, 200))
    let conversationId: string | null = null
    if (
      input.conversationId !== undefined &&
      input.conversationId !== null &&
      input.conversationId !== ''
    ) {
      conversationId = requireString(input.conversationId, 'conversationId', 1, 128)
    }
    const id = makeId('REQ')
    const now = nowIso()
    this.db
      .prepare(
        `INSERT INTO studio_profile_requests(
          id, profile_id, version, project_id, path, question, options_json, state,
          conversation_id, created_at, updated_at
        ) VALUES (?, ?, 1, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
      )
      .run(
        id,
        profileId,
        projectId,
        requestPath,
        question,
        JSON.stringify(options),
        conversationId,
        now,
        now,
      )
    return { item: mapRequestRow(this.requireProfileRequestRow(profileId, id)) }
  }

  private requireProfileRequestRow(profileId: string, requestId: string): ProfileRequestRow {
    const row = this.db
      .prepare('SELECT * FROM studio_profile_requests WHERE id = ? AND profile_id = ?')
      .get(requestId, profileId) as ProfileRequestRow | undefined
    if (!row) throw notFound('Profile request', requestId)
    return row
  }

  async answerProfileRequest(
    profileId: string,
    requestId: string,
    payload: { expectedVersion: number; optionId: string | number },
  ): Promise<{ conversationId: string; turnId: string; state: 'answered' }> {
    return this.withRequestLock(`${profileId}:${requestId}`, () =>
      this.answerProfileRequestLocked(profileId, requestId, payload),
    )
  }

  private async answerProfileRequestLocked(
    profileId: string,
    requestId: string,
    payload: { expectedVersion: number; optionId: string | number },
  ): Promise<{ conversationId: string; turnId: string; state: 'answered' }> {
    const profile = this.requireProfileRow(profileId)
    const row = this.requireProfileRequestRow(profileId, requestId)
    const input = (payload ?? {}) as Record<string, unknown>
    const expectedVersion = requirePositiveInt(input.expectedVersion, 'expectedVersion')
    const currentVersion = Number(row.version)
    if (expectedVersion !== currentVersion) versionConflict(currentVersion, { requestId })
    if (row.state !== 'pending') {
      throw new ApiError(
        422,
        'INVALID_STATE_TRANSITION',
        '该请求已处理，不能重复受理。',
        'This request has already been answered.',
        { requestId, state: row.state },
      )
    }
    const options = mapRequestRow(row).options
    let chosen: string | undefined
    if (typeof input.optionId === 'number') {
      if (!Number.isInteger(input.optionId) || input.optionId < 0 || input.optionId >= options.length) {
        invalid('optionId 不在可选范围内。', 'optionId is not one of the available choices.', {
          field: 'optionId',
          options,
        })
      }
      chosen = options[input.optionId]
    } else if (typeof input.optionId === 'string') {
      const option = input.optionId.trim()
      if (options.includes(option)) chosen = option
    }
    if (chosen === undefined) {
      invalid('optionId 不在可选范围内。', 'optionId is not one of the available choices.', {
        field: 'optionId',
        options,
      })
    }

    if (!profile.enabled) {
      throw new ApiError(
        409,
        'INVALID_STATE_TRANSITION',
        '该角色已停用，无法答复请求；请先启用角色后再试。',
        'This profile is disabled and cannot answer requests; enable the profile first.',
        { profileId, requestId, reason: 'profile_disabled' },
      )
    }
    const studio = this.deps.studio
    if (!studio) {
      throw new ApiError(
        503,
        'CAPABILITY_UNSUPPORTED',
        'Studio 会话服务暂不可用，无法创建或复用会话；本次请求未受理。',
        'The Studio conversation service is unavailable, so a conversation cannot be created or reused; the request was not accepted.',
        { profileId, requestId, reason: 'studio_unavailable' },
      )
    }
    const targetRow = this.db
      .prepare(
        `SELECT enabled, config_json FROM studio_targets
         WHERE kind = ? AND id = ? AND version = ?`,
      )
      .get(profile.kind, profile.id, Number(profile.version)) as
      | { enabled: number; config_json: string }
      | undefined
    if (!targetRow || !Number(targetRow.enabled)) {
      throw new ApiError(
        409,
        'INVALID_STATE_TRANSITION',
        '该角色当前没有可用的 Studio 执行目标，无法答复请求。',
        'The profile has no available Studio target and cannot answer requests.',
        { profileId, requestId, reason: 'target_unavailable' },
      )
    }
    const targetConfig = parseJson<{ routes?: unknown }>(targetRow.config_json, {})
    const targetRoutes = Array.isArray(targetConfig.routes)
      ? targetConfig.routes.filter((route): route is string => typeof route === 'string')
      : []
    if (!targetRoutes.includes('reply')) {
      throw new ApiError(
        422,
        'ROUTE_UNSUPPORTED',
        '该角色的 Studio 目标不支持普通回复路线，无法答复请求。',
        'The profile target does not support the reply route.',
        { profileId, requestId, targetRoutes },
      )
    }

    const projectId = row.project_id
    if (projectId) {
      const project = this.db.prepare('SELECT id FROM projects WHERE id = ?').get(projectId)
      if (!project) {
        throw new ApiError(
          409,
          'INVALID_STATE_TRANSITION',
          `请求关联的项目 ${projectId} 不存在，无法创建或复用会话。`,
          `The project ${projectId} referenced by the request no longer exists.`,
          { profileId, requestId, projectId, reason: 'project_missing' },
        )
      }
      if (profile.kind === 'bot') {
        const allowedProjects = parseStringArray(profile.project_ids_json)
        if (allowedProjects.length > 0 && !allowedProjects.includes(projectId)) {
          throw new ApiError(
            422,
            'TARGET_SCOPE_MISMATCH',
            `项目 ${projectId} 不在该 Bot 允许访问的项目范围内，无法答复请求。`,
            `Project ${projectId} is outside this bot's allowed project scope.`,
            {
              profileId,
              requestId,
              projectId,
              allowedProjectIds: allowedProjects,
              reason: 'profile_project_forbidden',
            },
          )
        }
      }
    }

    let conversationId = row.conversation_id
    if (conversationId) {
      const conversation = this.db
        .prepare('SELECT id, state FROM work_conversations WHERE id = ?')
        .get(conversationId) as { id: string; state: string } | undefined
      if (!conversation) {
        throw new ApiError(
          409,
          'INVALID_STATE_TRANSITION',
          `请求关联的会话 ${conversationId} 不存在，无法复用；未创建新回合。`,
          `The conversation ${conversationId} referenced by the request no longer exists.`,
          { profileId, requestId, conversationId, reason: 'conversation_missing' },
        )
      }
      if (!studio.isStudioConversation(conversationId)) {
        throw new ApiError(
          409,
          'CONVERSATION_MODE_MISMATCH',
          '请求关联的会话不是 Studio 会话，不能写入角色回复。',
          'The conversation linked to this request is not a Studio conversation.',
          { profileId, requestId, conversationId },
        )
      }
      if (conversation.state !== 'active' && conversation.state !== 'paused') {
        throw new ApiError(
          409,
          'CONVERSATION_READ_ONLY',
          '请求关联的会话已取消或归档，只读，无法写入新的回复回合。',
          'The conversation linked to this request is read-only.',
          { profileId, requestId, conversationId, state: conversation.state },
        )
      }
    }

    const claimedAt = nowIso()
    const claimed = this.db
      .prepare(
        `UPDATE studio_profile_requests
         SET state = 'answering', updated_at = ?
         WHERE id = ? AND profile_id = ? AND version = ? AND state = 'pending'`,
      )
      .run(claimedAt, requestId, profileId, currentVersion)
    if (Number(claimed.changes) !== 1) {
      const latest = this.requireProfileRequestRow(profileId, requestId)
      if (Number(latest.version) !== currentVersion) versionConflict(Number(latest.version), { requestId })
      throw new ApiError(
        422,
        'INVALID_STATE_TRANSITION',
        '该请求已处理，不能重复受理。',
        'This request has already been answered.',
        { requestId, state: latest.state },
      )
    }

    const clientId = `profile-request:${requestId}:v${currentVersion}`
    const body = [
      `角色请求 ${row.id}`,
      `文件：${row.path}`,
      `问题：${row.question}`,
      `决定：${chosen}`,
      '请确认该决定并给出下一步。',
    ].join('\n')
    const studioInput = {
      clientId,
      body,
      target: {
        kind: profile.kind as 'agent' | 'bot',
        id: profile.id,
        version: Number(profile.version),
      },
      route: 'reply' as const,
      intent: 'ask' as const,
      projectIds: projectId ? [projectId] : [],
    }

    let receipt: { conversationId: string; turnId: string }
    try {
      if (conversationId) {
        if (projectId) {
          const member = this.db
            .prepare(
              'SELECT 1 AS ok FROM work_conversation_members WHERE work_conversation_id = ? AND project_id = ?',
            )
            .get(conversationId, projectId)
          if (!member) {
            const current = this.db
              .prepare('SELECT revision FROM work_conversations WHERE id = ?')
              .get(conversationId) as { revision: number } | undefined
            if (!current) {
              throw new ApiError(
                409,
                'INVALID_STATE_TRANSITION',
                `请求关联的会话 ${conversationId} 不存在，无法复用。`,
                `The conversation ${conversationId} referenced by the request no longer exists.`,
                { profileId, requestId, conversationId, reason: 'conversation_missing' },
              )
            }
            await studio.attachProjects(conversationId, {
              expectedConversationRevision: Number(current.revision),
              projectIds: [projectId],
              purpose: `答复角色请求 ${requestId}`,
            })
          }
        }
        const current = this.db
          .prepare('SELECT revision, state FROM work_conversations WHERE id = ?')
          .get(conversationId) as { revision: number; state: string } | undefined
        if (!current) {
          throw new ApiError(
            409,
            'INVALID_STATE_TRANSITION',
            `请求关联的会话 ${conversationId} 不存在，无法复用。`,
            `The conversation ${conversationId} referenced by the request no longer exists.`,
            { profileId, requestId, conversationId, reason: 'conversation_missing' },
          )
        }
        if (current.state !== 'active' && current.state !== 'paused') {
          throw new ApiError(
            409,
            'CONVERSATION_READ_ONLY',
            '请求关联的会话已取消或归档，只读，无法写入新的回复回合。',
            'The conversation linked to this request is read-only.',
            { profileId, requestId, conversationId, state: current.state },
          )
        }
        const submitted = await studio.submitInput(conversationId, {
          expectedConversationRevision: Number(current.revision),
          input: studioInput,
        })
        receipt = {
          conversationId: submitted.receipt.conversationId,
          turnId: submitted.receipt.turnId,
        }
      } else {
        const created = await studio.createConversation({
          title: `角色请求 · ${profile.name}`,
          ...(projectId ? { projectIds: [projectId] } : {}),
          input: studioInput,
        })
        if (!created.receipt || created.receipt.route !== 'reply') {
          throw new ApiError(
            500,
            'INTERNAL_ERROR',
            '角色请求未能创建回复回合。',
            'The profile request did not create a reply turn.',
            { profileId, requestId },
          )
        }
        conversationId = created.conversation.id
        receipt = {
          conversationId: created.conversation.id,
          turnId: created.receipt.turnId,
        }
      }
    } catch (error) {
      this.db
        .prepare(
          `UPDATE studio_profile_requests
           SET state = 'pending', updated_at = ?
           WHERE id = ? AND profile_id = ? AND version = ? AND state = 'answering'`,
        )
        .run(row.updated_at, requestId, profileId, currentVersion)
      throw error
    }

    const answeredAt = nowIso()
    const updated = this.db
      .prepare(
        `UPDATE studio_profile_requests
         SET state = 'answered', version = ?, conversation_id = ?, updated_at = ?
         WHERE id = ? AND profile_id = ? AND version = ? AND state = 'answering'`,
      )
      .run(currentVersion + 1, receipt.conversationId, answeredAt, requestId, profileId, currentVersion)
    if (Number(updated.changes) !== 1) {
      const latest = this.requireProfileRequestRow(profileId, requestId)
      if (Number(latest.version) !== currentVersion) versionConflict(Number(latest.version), { requestId })
      throw new ApiError(
        409,
        'INVALID_STATE_TRANSITION',
        '请求状态已变化，答复未登记；已创建的回合保留在会话中。',
        'The request changed before the answer was recorded; the created turn remains in the conversation.',
        { requestId, conversationId: receipt.conversationId, turnId: receipt.turnId },
      )
    }
    return {
      conversationId: receipt.conversationId,
      turnId: receipt.turnId,
      state: 'answered',
    }
  }
}

// -----------------------------------------------------------------------------
// HTTP routes
// -----------------------------------------------------------------------------

const ACTOR = 'local'

function requireIdempotencyKey(request: FastifyRequest): string {
  const raw = request.headers['idempotency-key']
  const value = Array.isArray(raw) ? raw[0]?.trim() : raw?.trim()
  if (!value || !/^[\x21-\x7e]{1,128}$/.test(value)) {
    throw new ApiError(
      400,
      'VALIDATION_ERROR',
      'Studio 写请求必须携带 1–128 个可见 ASCII 字符的 Idempotency-Key 请求头。',
      'Studio write requests require a 1–128 visible ASCII Idempotency-Key header.',
    )
  }
  return value
}

const catalogIdempotencyLocks = new Map<string, Promise<void>>()

async function withCatalogIdempotency<T>(
  request: FastifyRequest,
  reply: FastifyReply,
  services: RelayServices,
  statusCode: number,
  execute: () => Promise<T> | T,
): Promise<FastifyReply> {
  const key = requireIdempotencyKey(request)
  const method = request.method.toUpperCase()
  const path = request.url.split('?')[0] ?? request.url
  const digest = sha256(JSON.stringify(request.body ?? null))
  const db = services.db
  type StoredResponse = { request_digest: string; status: number; response_json: string }
  const findExisting = (): StoredResponse | undefined =>
    db
      .prepare(
        `SELECT request_digest, status, response_json FROM studio_requests
         WHERE actor = ? AND method = ? AND path = ? AND key = ?`,
      )
      .get(ACTOR, method, path, key) as StoredResponse | undefined
  const replay = (existing: StoredResponse): FastifyReply => {
    if (existing.request_digest !== digest) {
      throw new ApiError(
        409,
        'IDEMPOTENCY_KEY_REUSED',
        '同一个 Idempotency-Key 不能用于不同的请求体。',
        'The same Idempotency-Key cannot be reused with a different payload.',
        { key },
      )
    }
    return reply
      .code(Number(existing.status))
      .type('application/json; charset=utf-8')
      .send(JSON.parse(existing.response_json) as unknown)
  }
  const initial = findExisting()
  if (initial) return replay(initial)
  const lockKey = `${ACTOR}\u0000${method}\u0000${path}\u0000${key}`
  const previous = catalogIdempotencyLocks.get(lockKey) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>((resolve) => {
    release = resolve
  })
  catalogIdempotencyLocks.set(lockKey, current)
  await previous.catch(() => undefined)
  try {
    const existing = findExisting()
    if (existing) return replay(existing)
    const data = await execute()
    const envelope = ok(data)
    try {
      db.prepare(
        `INSERT INTO studio_requests(actor, method, path, key, request_digest, status, response_json, cid, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
      ).run(ACTOR, method, path, key, digest, statusCode, JSON.stringify(envelope), nowIso())
    } catch (error) {
      const raced = findExisting()
      if (raced && raced.request_digest === digest) return replay(raced)
      throw error
    }
    return reply.code(statusCode).type('application/json; charset=utf-8').send(envelope)
  } finally {
    release()
    if (catalogIdempotencyLocks.get(lockKey) === current) catalogIdempotencyLocks.delete(lockKey)
  }
}

const providerProtocolSchema = z.enum(PROVIDER_PROTOCOLS)
const reasoningEffortSchema = z
  .string()
  .trim()
  .min(1)
  .max(REASONING_EFFORT_MAX_LENGTH)
  .transform((value) => value.toLowerCase())
  .refine((value) => REASONING_EFFORT_PATTERN.test(value))
const reasoningOptionsSchema = z.array(reasoningEffortSchema).max(MAX_REASONING_OPTIONS)
const harnessSchema = z.enum(HARNESSES)
const botTemplateSchema = z.enum(BOT_TEMPLATES)
const agentPermissionSchema = z.enum(AGENT_PERMISSIONS)
const botToolSchema = z.enum(BOT_TOOLS)

const createProviderSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    protocol: providerProtocolSchema,
    endpoint: z.string().trim().min(1).max(2048),
    credentialRef: z.string().trim().max(256).nullable().optional(),
    enabled: z.boolean().optional(),
  })
  .strict()

const updateProviderSchema = z
  .object({
    expectedVersion: z.coerce.number().int().positive(),
    name: z.string().trim().min(1).max(80).optional(),
    protocol: providerProtocolSchema.optional(),
    endpoint: z.string().trim().min(1).max(2048).optional(),
    credentialRef: z.string().trim().max(256).nullable().optional(),
    enabled: z.boolean().optional(),
  })
  .strict()

const deleteBodySchema = z
  .object({
    expectedVersion: z.coerce.number().int().positive().optional(),
  })
  .strict()

const providerProbeSchema = z
  .object({
    expectedVersion: z.coerce.number().int().positive().optional(),
  })
  .strict()

const importModelsSchema = z
  .object({
    expectedVersion: z.coerce.number().int().positive(),
    probeId: z.string().trim().min(1).max(128),
    codes: z.array(z.string().trim().min(1).max(100)).min(1).max(100),
  })
  .strict()

const createModelSchema = z
  .object({
    providerId: z.string().trim().min(1).max(128),
    code: z.string().trim().min(1).max(100).regex(REMOTE_CODE_RE),
    name: z.string().trim().min(1).max(48),
    contextWindow: z.number().int().min(1).max(MAX_CONTEXT_WINDOW),
    vision: z.boolean(),
    reasoning: z.boolean(),
    reasoningOptions: reasoningOptionsSchema.nullable().optional(),
    reasoningEffort: reasoningEffortSchema.nullable().optional(),
    enabled: z.boolean().optional(),
  })
  .strict()

const updateModelSchema = z
  .object({
    expectedVersion: z.coerce.number().int().positive(),
    name: z.string().trim().min(1).max(48).optional(),
    enabled: z.boolean().optional(),
    contextWindow: z.number().int().min(1).max(MAX_CONTEXT_WINDOW).optional(),
    vision: z.boolean().optional(),
    reasoning: z.boolean().optional(),
    reasoningOptions: reasoningOptionsSchema.nullable().optional(),
    reasoningEffort: reasoningEffortSchema.nullable().optional(),
  })
  .strict()

const probeModelSchema = z
  .object({
    version: z.coerce.number().int().positive(),
  })
  .strict()

const profileFields = {
  kind: z.enum(['agent', 'bot']).optional(),
  name: z.string().trim().min(1).max(40).optional(),
  bio: z.string().trim().min(1).max(600).optional(),
  instructions: z.string().trim().max(MAX_ROLE_INSTRUCTIONS).nullable().optional(),
  glyph: z.string().trim().max(8).nullable().optional(),
  harness: harnessSchema.nullable().optional(),
  modelId: z.string().trim().max(128).nullable().optional(),
  reasoningEffort: reasoningEffortSchema.nullable().optional(),
  template: botTemplateSchema.nullable().optional(),
  enabled: z.boolean().optional(),
  command: z.string().trim().max(260).nullable().optional(),
  args: z.array(z.string().max(200)).max(50).optional(),
  cwd: z.string().trim().max(1024).nullable().optional(),
  permission: agentPermissionSchema.nullable().optional(),
  tools: z.array(botToolSchema).max(BOT_TOOLS.length).optional(),
  projectIds: z.array(z.string().trim().min(1).max(128)).max(20).optional(),
}

const createProfileSchema = z
  .object({
    ...profileFields,
    kind: z.enum(['agent', 'bot']),
    name: z.string().trim().min(1).max(40),
    bio: z.string().trim().min(1).max(600),
  })
  .strict()

const updateProfileSchema = z
  .object({
    ...profileFields,
    expectedVersion: z.coerce.number().int().positive(),
  })
  .strict()

const profileListQuerySchema = z
  .object({
    kind: z.enum(['agent', 'bot']).optional(),
    q: z.string().trim().max(100).optional(),
  })
  .strict()

const answerRequestSchema = z
  .object({
    expectedVersion: z.coerce.number().int().positive(),
    optionId: z.union([
      z.string().trim().min(1).max(200),
      z.number().int().min(0).max(19),
    ]),
  })
  .strict()

function deleteExpectedVersion(request: FastifyRequest): number | undefined {
  const rawBody =
    request.body && typeof request.body === 'object' && !Array.isArray(request.body)
      ? (request.body as Record<string, unknown>)
      : {}
  const body = parseWith(deleteBodySchema, rawBody)
  if (body.expectedVersion !== undefined) return body.expectedVersion
  const rawQuery =
    request.query && typeof request.query === 'object' && !Array.isArray(request.query)
      ? (request.query as Record<string, unknown>)
      : {}
  if (rawQuery.expectedVersion === undefined) return undefined
  const parsed = z.coerce.number().int().positive().safeParse(rawQuery.expectedVersion)
  if (!parsed.success) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'expectedVersion 必须是正整数。', 'expectedVersion must be a positive integer.', {
      field: 'expectedVersion',
    })
  }
  return parsed.data
}

export function registerStudioCatalogAdminRoutes(
  app: FastifyInstance,
  services: RelayServices,
  prefix: string,
): void {
  ensureCatalogAdminSchema(services.db)
  const admin = new StudioCatalogAdminService({
    db: services.db,
    events: services.events,
    studio: services.studio,
  })

  // Providers -----------------------------------------------------------------
  app.get(`${prefix}/studio/providers`, async (_request, reply) => {
    reply.header('Cache-Control', 'no-store')
    return ok(admin.listProviders())
  })

  app.get(`${prefix}/studio/providers/:pid`, async (request, reply) => {
    const { pid } = request.params as { pid: string }
    reply.header('Cache-Control', 'no-store')
    return ok(admin.getProvider(pid))
  })

  app.post(`${prefix}/studio/providers`, async (request, reply) => {
    return withCatalogIdempotency(request, reply, services, 201, () => {
      const body = parseWith(createProviderSchema, request.body)
      return admin.createProvider(body)
    })
  })

  app.patch(`${prefix}/studio/providers/:pid`, async (request, reply) => {
    const { pid } = request.params as { pid: string }
    return withCatalogIdempotency(request, reply, services, 200, () => {
      const body = parseWith(updateProviderSchema, request.body)
      return admin.updateProvider(pid, body)
    })
  })

  app.delete(`${prefix}/studio/providers/:pid`, async (request, reply) => {
    const { pid } = request.params as { pid: string }
    return withCatalogIdempotency(request, reply, services, 200, () => {
      const expectedVersion = deleteExpectedVersion(request)
      return admin.deleteProvider(pid, expectedVersion)
    })
  })

  app.post(`${prefix}/studio/providers/:pid/test`, async (request, reply) => {
    const { pid } = request.params as { pid: string }
    return withCatalogIdempotency(request, reply, services, 200, () => admin.testProvider(pid))
  })

  app.post(`${prefix}/studio/providers/:pid/probe`, async (request, reply) => {
    const { pid } = request.params as { pid: string }
    return withCatalogIdempotency(request, reply, services, 200, () => {
      const body = parseWith(providerProbeSchema, request.body ?? {})
      return admin.probeProvider(pid, body)
    })
  })

  app.post(`${prefix}/studio/providers/:pid/import`, async (request, reply) => {
    const { pid } = request.params as { pid: string }
    return withCatalogIdempotency(request, reply, services, 200, () => {
      const body = parseWith(importModelsSchema, request.body)
      return admin.importProviderModels(pid, body)
    })
  })

  // Models --------------------------------------------------------------------
  app.get(`${prefix}/studio/models`, async (_request, reply) => {
    reply.header('Cache-Control', 'no-store')
    return ok(admin.listModels())
  })

  app.get(`${prefix}/studio/models/:modelId`, async (request, reply) => {
    const { modelId } = request.params as { modelId: string }
    reply.header('Cache-Control', 'no-store')
    return ok(admin.getModel(modelId))
  })

  app.post(`${prefix}/studio/models`, async (request, reply) => {
    return withCatalogIdempotency(request, reply, services, 201, () => {
      const body = parseWith(createModelSchema, request.body)
      return admin.createModel(body)
    })
  })

  app.patch(`${prefix}/studio/models/:modelId`, async (request, reply) => {
    const { modelId } = request.params as { modelId: string }
    return withCatalogIdempotency(request, reply, services, 200, () => {
      const body = parseWith(updateModelSchema, request.body)
      return admin.updateModel(modelId, body)
    })
  })

  app.post(`${prefix}/studio/models/:modelId/probe`, async (request, reply) => {
    const { modelId } = request.params as { modelId: string }
    return withCatalogIdempotency(request, reply, services, 200, () => {
      const body = parseWith(probeModelSchema, request.body)
      return admin.probeModel(modelId, body)
    })
  })

  // Profiles ------------------------------------------------------------------
  app.get(`${prefix}/studio/profiles`, async (request, reply) => {
    const query = parseWith(profileListQuerySchema, request.query)
    reply.header('Cache-Control', 'no-store')
    return ok(admin.listProfiles(query))
  })

  app.get(`${prefix}/studio/profiles/:pid`, async (request, reply) => {
    const { pid } = request.params as { pid: string }
    reply.header('Cache-Control', 'no-store')
    return ok(admin.getProfile(pid))
  })

  app.post(`${prefix}/studio/profiles`, async (request, reply) => {
    return withCatalogIdempotency(request, reply, services, 201, () => {
      const body = parseWith(createProfileSchema, request.body)
      return admin.createProfile(body)
    })
  })

  app.patch(`${prefix}/studio/profiles/:pid`, async (request, reply) => {
    const { pid } = request.params as { pid: string }
    return withCatalogIdempotency(request, reply, services, 200, () => {
      const body = parseWith(updateProfileSchema, request.body)
      return admin.updateProfile(pid, body)
    })
  })

  app.delete(`${prefix}/studio/profiles/:pid`, async (request, reply) => {
    const { pid } = request.params as { pid: string }
    return withCatalogIdempotency(request, reply, services, 200, () => {
      const expectedVersion = deleteExpectedVersion(request)
      return admin.deleteProfile(pid, expectedVersion)
    })
  })

  app.get(`${prefix}/studio/profiles/:pid/requests`, async (request, reply) => {
    const { pid } = request.params as { pid: string }
    reply.header('Cache-Control', 'no-store')
    return ok(admin.listProfileRequests(pid))
  })

  app.post(`${prefix}/studio/profiles/:pid/requests/:rid/answer`, async (request, reply) => {
    const { pid, rid } = request.params as { pid: string; rid: string }
    return withCatalogIdempotency(request, reply, services, 200, () => {
      const body = parseWith(answerRequestSchema, request.body)
      return admin.answerProfileRequest(pid, rid, body)
    })
  })
}
