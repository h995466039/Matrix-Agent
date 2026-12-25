import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { RelayDatabase } from '../db.js'
import { ApiError } from '../errors.js'
import { makeId, nowIso, parseJson, sha256 } from '../util.js'
import { ok, parseWith } from '../routes/helpers.js'
import type { RelayServices } from '../routes/types.js'
import type { StudioTargetKey, StudioTargetKind } from '../types/studio.js'
import { requireStudioConversationRow, withStudioIdempotency } from './http.js'
import {
  closeMcpSessionPool,
  fetchMcpTools,
  getMcpPrompt as fetchMcpPromptMessages,
  invalidateMcpSessions,
  invokeMcpTool,
  listMcpPrompts as fetchMcpPromptList,
  listMcpResources as fetchMcpResourceList,
  McpClientError,
  readMcpResource as readMcpResourceContent,
  resolveMcpCredential,
  type McpPromptGetResult,
  type McpPromptListResult,
  type McpResourceListResult,
  type McpResourceReadResult,
  type McpToolCallResult,
  type McpToolDescriptor,
  type McpTransportConfig,
} from './mcp-client.js'

/* -------------------------------------------------------------------------- */
/* Schema                                                                     */
/* -------------------------------------------------------------------------- */

export function ensureStudioSkillSchema(db: RelayDatabase): void {
  db.exec(`
CREATE TABLE IF NOT EXISTS studio_skills (
  id TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  key TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  body TEXT NOT NULL,
  origin TEXT NOT NULL CHECK (origin IN ('builtin','local','import')),
  enabled INTEGER NOT NULL DEFAULT 1,
  project_id TEXT,
  target_json TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_studio_skills_origin ON studio_skills(origin, created_at);

CREATE TABLE IF NOT EXISTS studio_mcp_servers (
  id TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  name TEXT NOT NULL,
  transport TEXT NOT NULL CHECK (transport IN ('stdio','http')),
  command TEXT,
  args_json TEXT NOT NULL DEFAULT '[]',
  url TEXT,
  credential_ref TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  connection_revision INTEGER NOT NULL DEFAULT 1,
  tools_revision INTEGER NOT NULL DEFAULT 0,
  tools_json TEXT NOT NULL DEFAULT '[]',
  project_id TEXT,
  target_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  disabled_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_studio_mcp_servers_created ON studio_mcp_servers(created_at, id);

CREATE TABLE IF NOT EXISTS studio_mcp_calls (
  id TEXT PRIMARY KEY,
  cid TEXT NOT NULL,
  server_id TEXT NOT NULL,
  call_id TEXT,
  expected_server_version INTEGER NOT NULL,
  tools_revision INTEGER NOT NULL,
  connection_revision INTEGER NOT NULL DEFAULT 0,
  tool TEXT NOT NULL,
  arguments_json TEXT NOT NULL DEFAULT '{}',
  target_json TEXT NOT NULL,
  project_ids_json TEXT NOT NULL DEFAULT '[]',
  state TEXT NOT NULL CHECK (state IN ('queued','running','completed','failed','unknown','denied')),
  revision INTEGER NOT NULL DEFAULT 1,
  preview TEXT,
  error_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_studio_mcp_calls_cid ON studio_mcp_calls(cid, created_at, id);
CREATE INDEX IF NOT EXISTS idx_studio_mcp_calls_server ON studio_mcp_calls(server_id);

CREATE TABLE IF NOT EXISTS studio_mcp_excerpts (
  id TEXT PRIMARY KEY,
  cid TEXT NOT NULL,
  call_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  selection_json TEXT NOT NULL,
  preview TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_studio_mcp_excerpts_call ON studio_mcp_excerpts(call_id, revision);
`)

  const now = nowIso()
  db.transaction(() => {
    for (const skill of BUILTIN_SKILLS) {
      db.prepare(
        `INSERT OR IGNORE INTO studio_skills(
          id, version, key, name, description, body, origin, enabled,
          project_id, target_json, metadata_json, created_at, updated_at
        ) VALUES (?, 1, ?, ?, ?, ?, 'builtin', 1, NULL, NULL, '{}', ?, ?)`,
      ).run(skill.id, skill.key, skill.name, skill.description, skill.body, now, now)
    }
  })
}

/* -------------------------------------------------------------------------- */
/* Static builtins & approved catalog                                         */
/* -------------------------------------------------------------------------- */

interface BuiltinSkillDefinition {
  id: string
  key: string
  name: string
  description: string
  body: string
}

const BUILTIN_SKILLS: BuiltinSkillDefinition[] = [
  {
    id: 'SK-PLAN',
    key: 'plan',
    name: '规划 Plan',
    description: '把目标拆解为可验证步骤、风险与回滚方案。',
    body: [
      '# Plan',
      '',
      '1. Restate the goal, constraints, and acceptance criteria.',
      '2. Break the work into verifiable steps with owners and expected evidence.',
      '3. Call out risks, dependencies, and the rollback path.',
      '',
      '请先复述目标与约束，再列出可验证的步骤、风险、依赖与回滚方案。',
    ].join('\n'),
  },
  {
    id: 'SK-REVIEW',
    key: 'review',
    name: '审查 Review',
    description: '按正确性、兼容性与可维护性审查改动并给出证据。',
    body: [
      '# Review',
      '',
      '1. Inspect the change against the stated intent and repository conventions.',
      '2. Report correctness, compatibility, security, and maintainability findings first.',
      '3. Cite concrete files or evidence; separate blockers from suggestions.',
      '',
      '请优先指出正确性、兼容性、安全与可维护性问题，并给出具体文件与证据。',
    ].join('\n'),
  },
  {
    id: 'SK-TEST',
    key: 'test',
    name: '测试 Test',
    description: '设计覆盖正常、边界与回归路径的验证步骤与用例。',
    body: [
      '# Test',
      '',
      '1. List the behaviors and failure modes that must be verified.',
      '2. Cover happy paths, boundary inputs, permissions, and regressions.',
      '3. Record the exact commands and observed results as evidence.',
      '',
      '请覆盖正常路径、边界输入、权限与回归场景，记录实际执行的命令与结果。',
    ].join('\n'),
  },
  {
    id: 'SK-TRACE',
    key: 'trace',
    name: '追踪 Trace',
    description: '沿调用链与数据流追踪问题根因，区分事实与推测。',
    body: [
      '# Trace',
      '',
      '1. Follow the call chain and data flow from symptom to root cause.',
      '2. Separate observed facts from hypotheses and name missing evidence.',
      '3. Propose the smallest safe fix with a verification plan.',
      '',
      '请沿调用链与数据流定位根因，区分已观察事实与推测，并给出最小修复与验证方案。',
    ].join('\n'),
  },
]

const RESERVED_BUILTIN_KEYS = new Set(BUILTIN_SKILLS.map((skill) => skill.key))

interface CatalogSkillDefinition {
  candidateId: string
  key: string
  name: string
  description: string
  body: string
}

const CATALOG_SKILLS: CatalogSkillDefinition[] = [
  {
    candidateId: 'cat-api-contract',
    key: 'api-contract',
    name: 'API 契约检查',
    description: '核对接口契约、兼容性与错误约定的可安装技能。',
    body: [
      '# API Contract Check',
      '',
      '1. Compare request and response schemas against the documented contract.',
      '2. Flag breaking changes, missing error codes, and ambiguous status transitions.',
      '3. Summarize compatibility risks with concrete evidence.',
      '',
      '请对照文档核对请求与响应契约，标记破坏性变更、缺失错误码与模糊的状态转换。',
    ].join('\n'),
  },
  {
    candidateId: 'cat-release',
    key: 'release-notes',
    name: '发布说明',
    description: '整理面向用户的发布说明与升级注意事项的可安装技能。',
    body: [
      '# Release Notes',
      '',
      '1. Group changes into highlights, fixes, and upgrade notes.',
      '2. Describe user-visible impact without leaking internal secrets.',
      '3. List migration actions and rollback guidance.',
      '',
      '请按亮点、修复与升级事项整理变更，说明用户可见影响并列出迁移与回滚提示。',
    ].join('\n'),
  },
]

function catalogDigest(candidate: CatalogSkillDefinition): string {
  return sha256(candidate.body)
}

function publicCatalogItem(candidate: CatalogSkillDefinition) {
  return {
    candidateId: candidate.candidateId,
    key: candidate.key,
    name: candidate.name,
    description: candidate.description,
    digest: catalogDigest(candidate),
  }
}

/* -------------------------------------------------------------------------- */
/* Constants & small helpers                                                  */
/* -------------------------------------------------------------------------- */

const SKILL_KEY_RE = /^[a-z][a-z0-9-]{0,47}$/
const SKILL_NAME_MAX = 64
const SKILL_DESCRIPTION_MAX = 300
const SKILL_BODY_MAX = 32_768
const SKILL_SOURCE_MAX_BYTES = 64 * 1024
const TARGET_KINDS = ['model', 'engine', 'agent', 'bot', 'team'] as const

function validationError(
  field: string,
  message: string,
  messageEn: string,
  extra?: Record<string, unknown>,
): ApiError {
  return new ApiError(400, 'VALIDATION_ERROR', message, messageEn, {
    field,
    ...(extra ?? {}),
  })
}

function parseStrict<Output>(
  schema: z.ZodType<Output, z.ZodTypeDef, unknown>,
  input: unknown,
): Output {
  try {
    return parseWith(schema, input)
  } catch (error) {
    if (error instanceof ApiError && error.code === 'VALIDATION_ERROR') {
      const details =
        error.details && typeof error.details === 'object'
          ? (error.details as { issues?: Array<{ path?: Array<string | number> }> })
          : {}
      const firstIssue = Array.isArray(details.issues) ? details.issues[0] : undefined
      const path =
        firstIssue && Array.isArray(firstIssue.path) && firstIssue.path.length > 0
          ? firstIssue.path.map((part) => String(part)).join('.')
          : ''
      const field = path || 'body'
      throw new ApiError(400, 'VALIDATION_ERROR', error.message, error.messageEn, {
        ...details,
        field,
      })
    }
    throw error
  }
}

function versionConflict(
  resource: string,
  id: string,
  expectedVersion: number,
  currentVersion: number,
  extra?: Record<string, unknown>,
): ApiError {
  return new ApiError(
    409,
    'VERSION_CONFLICT',
    `${resource} ${id} 版本已变化（当前 ${currentVersion}）。`,
    `${resource} ${id} has changed (current version ${currentVersion}).`,
    { id, expectedVersion, currentVersion, ...(extra ?? {}) },
  )
}

function skillKeyConflict(key: string, reserved = false): ApiError {
  return new ApiError(
    409,
    'SKILL_KEY_CONFLICT',
    reserved ? `命令名 ${key} 为内置保留命令，不能占用。` : `技能命令名 ${key} 已存在。`,
    reserved
      ? `Skill key ${key} is reserved by a built-in skill.`
      : `Skill key ${key} is already in use.`,
    { key, reserved },
  )
}

function parseTargetQuery(raw: string): StudioTargetKey {
  const parts = raw.split(':')
  if (parts.length !== 3) {
    throw validationError(
      'target',
      'target 查询参数格式应为 kind:id:version。',
      'The target query parameter must be encoded as kind:id:version.',
      { value: raw },
    )
  }
  const [kind, id, versionRaw] = parts as [string, string, string]
  if (!(TARGET_KINDS as readonly string[]).includes(kind)) {
    throw validationError('target', 'target 类型不合法。', 'The target kind is invalid.', {
      value: raw,
      kind,
    })
  }
  if (!id.trim()) {
    throw validationError('target', 'target 缺少 ID。', 'The target id is missing.', { value: raw })
  }
  if (!/^\d+$/.test(versionRaw) || Number(versionRaw) < 1) {
    throw validationError('target', 'target 版本必须是正整数。', 'The target version must be a positive integer.', {
      value: raw,
    })
  }
  return { kind: kind as StudioTargetKind, id: id.trim(), version: Number(versionRaw) }
}

interface ScopeContext {
  projectIds: Set<string>
  target: StudioTargetKey | null
}

function targetMatches(scopeTarget: StudioTargetKey | null, contextTarget: StudioTargetKey | null): boolean {
  if (!scopeTarget) return true
  if (!contextTarget) return false
  return scopeTarget.kind === contextTarget.kind && scopeTarget.id === contextTarget.id
}

function availabilityFor(
  row: { enabled: number | boolean; projectId: string | null; target: StudioTargetKey | null },
  context: ScopeContext,
): { available: boolean; reason: string | null } {
  const enabled = typeof row.enabled === 'boolean' ? row.enabled : Number(row.enabled) === 1
  if (!enabled) return { available: false, reason: 'disabled' }
  if (row.projectId && !context.projectIds.has(row.projectId)) {
    return { available: false, reason: 'project_scope' }
  }
  if (row.target && !targetMatches(row.target, context.target)) {
    return { available: false, reason: 'target_scope' }
  }
  return { available: true, reason: null }
}

function matchesFilter(
  item: { available: boolean; enabled: boolean; projectId?: string | null; origin?: string },
  filter: string,
): boolean {
  switch (filter) {
    case 'all':
    case 'installed':
      return true
    case 'available':
      return item.available
    case 'unavailable':
      return !item.available
    case 'project':
      return item.projectId != null
    case 'global':
      return item.projectId == null
    case 'disabled':
      return !item.enabled
    case 'enabled':
      return item.enabled
    case 'builtin':
    case 'local':
    case 'import':
      return item.origin === filter
    default:
      return true
  }
}

/* -------------------------------------------------------------------------- */
/* Skill parsing & validation                                                 */
/* -------------------------------------------------------------------------- */

interface ParsedSkill {
  key: string
  name: string
  description: string
  body: string
}

interface ParsedSkillSource {
  parsed: ParsedSkill
  metadata: Record<string, string>
  preview: string
}

function validateSkillKey(value: unknown, field = 'key', extra?: Record<string, unknown>): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw validationError(field, '必须提供技能命令名 key。', 'A skill key is required.', extra)
  }
  const key = value.trim()
  if (!SKILL_KEY_RE.test(key)) {
    throw validationError(
      field,
      '技能命令名必须匹配 ^[a-z][a-z0-9-]{0,47}$。',
      'The skill key must match ^[a-z][a-z0-9-]{0,47}$.',
      { value: key, ...(extra ?? {}) },
    )
  }
  return key
}

function validateSkillDisplayName(value: unknown, field = 'name'): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw validationError(field, '必须提供技能名称。', 'A skill display name is required.')
  }
  const name = value.trim()
  if (name.length > SKILL_NAME_MAX) {
    throw validationError(field, `技能名称不能超过 ${SKILL_NAME_MAX} 个字符。`, `The skill name must be at most ${SKILL_NAME_MAX} characters.`, {
      max: SKILL_NAME_MAX,
    })
  }
  return name
}

function validateSkillDescription(value: unknown, field = 'description'): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw validationError(field, '必须提供技能描述 description。', 'A skill description is required.')
  }
  const description = value.trim()
  if (description.length > SKILL_DESCRIPTION_MAX) {
    throw validationError(
      field,
      `技能描述不能超过 ${SKILL_DESCRIPTION_MAX} 个字符。`,
      `The skill description must be at most ${SKILL_DESCRIPTION_MAX} characters.`,
      { max: SKILL_DESCRIPTION_MAX },
    )
  }
  return description
}

function validateSkillBody(value: unknown, field = 'body'): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw validationError(field, '技能正文不能为空。', 'Skill instructions must not be empty.')
  }
  const body = value.trim()
  if (body.length > SKILL_BODY_MAX) {
    throw validationError(
      field,
      `技能正文不能超过 ${SKILL_BODY_MAX} 个字符。`,
      `Skill instructions must be at most ${SKILL_BODY_MAX} characters.`,
      { max: SKILL_BODY_MAX },
    )
  }
  return body
}

function stripQuotes(value: string): string {
  if (value.length >= 2) {
    const first = value[0]
    const last = value[value.length - 1]
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return value.slice(1, -1)
    }
  }
  return value
}

function buildSkillPreview(parsed: ParsedSkill, metadata: Record<string, string>): string {
  const reserved = new Set(['name', 'title', 'description'])
  const lines = ['---', `name: ${parsed.key}`, `title: ${parsed.name}`, `description: ${parsed.description}`]
  for (const key of Object.keys(metadata).filter((key) => !reserved.has(key)).sort()) {
    lines.push(`${key}: ${metadata[key] ?? ''}`)
  }
  lines.push('---', '', parsed.body)
  return lines.join('\n')
}

function parseSkillSource(source: unknown, _fileName?: string): ParsedSkillSource {
  if (typeof source !== 'string') {
    throw validationError('source', 'source 必须是字符串。', 'source must be a string.')
  }
  if (Buffer.byteLength(source, 'utf8') > SKILL_SOURCE_MAX_BYTES) {
    throw validationError('source', '技能源码不能超过 64 KiB。', 'Skill source must not exceed 64 KiB.', {
      maxBytes: SKILL_SOURCE_MAX_BYTES,
    })
  }
  const normalized = source.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const lines = normalized.split('\n')
  if ((lines[0] ?? '').trim() !== '---') {
    throw validationError(
      'source',
      '技能源码必须以 --- 元数据行开始。',
      'Skill source must start with a --- frontmatter line.',
    )
  }
  let closingIndex = -1
  for (let index = 1; index < lines.length; index += 1) {
    if ((lines[index] ?? '').trim() === '---') {
      closingIndex = index
      break
    }
  }
  if (closingIndex === -1) {
    throw validationError(
      'source',
      '技能元数据块缺少结束的 --- 行。',
      'Skill frontmatter is missing its closing --- line.',
    )
  }
  const meta = new Map<string, string>()
  for (let index = 1; index < closingIndex; index += 1) {
    const line = lines[index] ?? ''
    if (line.trim() === '') continue
    const match = /^([A-Za-z][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(line)
    if (!match) {
      throw validationError(
        'source',
        `元数据行格式无效：${line}`,
        'Frontmatter lines must be single-line key: value pairs.',
        { line: index + 1 },
      )
    }
    const field = match[1] ?? ''
    const value = stripQuotes((match[2] ?? '').trim())
    if (meta.has(field)) {
      throw validationError(field, `元数据字段 ${field} 重复。`, `Frontmatter field ${field} is duplicated.`, {
        duplicateField: field,
        line: index + 1,
      })
    }
    meta.set(field, value)
  }
  const rawName = meta.get('name')
  if (rawName === undefined || rawName.trim().length === 0) {
    throw validationError('name', '元数据缺少必填字段 name。', 'Frontmatter field name is required.', {
      sourceField: 'name',
    })
  }
  const key = validateSkillKey(rawName, 'key', { sourceField: 'name' })
  const rawTitle = meta.get('title')
  const name =
    rawTitle !== undefined && rawTitle.trim().length > 0
      ? validateSkillDisplayName(rawTitle, 'name')
      : key
  const description = validateSkillDescription(meta.get('description'), 'description')
  const body = validateSkillBody(lines.slice(closingIndex + 1).join('\n'), 'body')
  const metadata: Record<string, string> = {}
  for (const [field, value] of meta) {
    if (field === 'name' || field === 'title' || field === 'description') continue
    metadata[field] = value
  }
  const parsed: ParsedSkill = { key, name, description, body }
  return { parsed, metadata, preview: buildSkillPreview(parsed, metadata) }
}

function validateSkillForm(raw: {
  key?: unknown
  name?: unknown
  description?: unknown
  body?: unknown
}): ParsedSkill {
  return {
    key: validateSkillKey(raw.key),
    name: validateSkillDisplayName(raw.name),
    description: validateSkillDescription(raw.description),
    body: validateSkillBody(raw.body),
  }
}

/* -------------------------------------------------------------------------- */
/* Row types & MCP helpers                                                    */
/* -------------------------------------------------------------------------- */

interface StudioSkillRow {
  id: string
  version: number
  key: string
  name: string
  description: string
  body: string
  origin: 'builtin' | 'local' | 'import'
  enabled: number
  project_id: string | null
  target_json: string | null
  metadata_json: string
  created_at: string
  updated_at: string
}

export interface StudioMcpTool {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  allowed: boolean
}

interface StudioMcpServerRow {
  id: string
  version: number
  name: string
  transport: 'stdio' | 'http'
  command: string | null
  args_json: string
  url: string | null
  credential_ref: string | null
  enabled: number
  connection_revision: number
  tools_revision: number
  tools_json: string
  project_id: string | null
  target_json: string | null
  created_at: string
  updated_at: string
  disabled_at: string | null
}

interface StudioMcpCallRow {
  id: string
  cid: string
  server_id: string
  call_id: string | null
  expected_server_version: number
  tools_revision: number
  connection_revision: number
  tool: string
  arguments_json: string
  target_json: string
  project_ids_json: string
  state: 'queued' | 'running' | 'completed' | 'failed' | 'unknown' | 'denied'
  revision: number
  preview: string | null
  error_json: string | null
  created_at: string
  updated_at: string
  completed_at: string | null
}

function parseTargetJson(raw: string | null): StudioTargetKey | null {
  if (!raw) return null
  const parsed = parseJson<StudioTargetKey | null>(raw, null)
  if (!parsed || typeof parsed !== 'object') return null
  return parsed
}

function parseTools(raw: string): StudioMcpTool[] {
  const parsed = parseJson<unknown>(raw, [])
  if (!Array.isArray(parsed)) return []
  const tools: StudioMcpTool[] = []
  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object') continue
    const value = entry as Record<string, unknown>
    if (typeof value.name !== 'string') continue
    const inputSchema =
      value.inputSchema && typeof value.inputSchema === 'object' && !Array.isArray(value.inputSchema)
        ? (value.inputSchema as Record<string, unknown>)
        : { type: 'object', properties: {} }
    tools.push({
      name: value.name,
      description: typeof value.description === 'string' ? value.description : '',
      inputSchema,
      allowed: value.allowed === true,
    })
  }
  return tools
}

function credentialStateOf(credentialRef: string | null): 'ready' | 'missing' | 'unneeded' {
  if (!credentialRef) return 'unneeded'
  if (credentialRef === 'missing') return 'missing'
  return 'ready'
}

function normalizeCredentialRef(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function validateHttpUrl(raw: string): string {
  const value = raw.trim()
  if (!value) {
    throw validationError('url', 'http 传输需要 http(s) URL。', 'HTTP transport requires an http(s) URL.')
  }
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw validationError('url', 'url 必须是有效的 HTTP(S) 地址。', 'url must be a valid HTTP(S) URL.', {
      value,
    })
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw validationError('url', 'url 仅支持 http 或 https 协议。', 'url must use the http or https protocol.', {
      value,
    })
  }
  if (parsed.username || parsed.password) {
    throw validationError('url', 'URL 不能包含明文用户名或密码。', 'URL must not embed plaintext credentials.', {
      value,
    })
  }
  return value
}

const REDACTED = '***'
const MCP_DEFAULT_TIMEOUT_MS = 5_000
const MCP_MIN_TIMEOUT_MS = 50
const MCP_MAX_TIMEOUT_MS = 60_000
const MCP_PREVIEW_MAX_CHARS = 16_000
const MCP_ERROR_MAX_CHARS = 1_000

function mcpTimeoutMs(): number {
  const raw = Number(process.env.MATRIX_STUDIO_MCP_TIMEOUT_MS)
  if (Number.isFinite(raw) && raw > 0) {
    return Math.min(Math.max(Math.trunc(raw), MCP_MIN_TIMEOUT_MS), MCP_MAX_TIMEOUT_MS)
  }
  return MCP_DEFAULT_TIMEOUT_MS
}

export function redactMcpExcerpt(text: string): string {
  let output = text.replace(/\bsk-[A-Za-z0-9][A-Za-z0-9_-]*/g, REDACTED)
  output = output.replace(/\b(cookie|set-cookie)(["']?\s*[:=]\s*["']?)([^"\r\n}]+)/gi, `$1$2${REDACTED}`)
  output = output.replace(/\b(bearer)\s+[A-Za-z0-9._~+/=-]+/gi, `$1 ${REDACTED}`)
  const secretKey =
    'token|access_token|refresh_token|id_token|api[_-]?key|secret|password|passwd|session(?:id)?|authorization'
  output = output.replace(
    new RegExp(`\\b(${secretKey})(["']?\\s*[:=]\\s*)(["'])([^"'\\r\\n]*)\\3`, 'gi'),
    `$1$2$3${REDACTED}$3`,
  )
  output = output.replace(
    new RegExp(`\\b(${secretKey})(["']?\\s*[:=]\\s*["']?)([^"'\\s,;}]+)`, 'gi'),
    `$1$2${REDACTED}`,
  )
  return output
}

function sanitizeMcpText(text: string, secrets: string[] = []): string {
  let output = text
  for (const secret of secrets) {
    if (typeof secret !== 'string' || secret.length < 4) continue
    output = output.split(secret).join(REDACTED)
  }
  return redactMcpExcerpt(output)
}

function truncateMcpText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  return `${text.slice(0, maxChars)}\n…`
}

function stringifyMcpValue(value: unknown): string {
  if (typeof value === 'string') return value
  try {
    const serialized = JSON.stringify(value)
    return typeof serialized === 'string' ? serialized : String(value)
  } catch {
    return String(value)
  }
}

function formatMcpToolResult(result: McpToolCallResult): string {
  const parts: string[] = []
  if (Array.isArray(result.content)) {
    for (const item of result.content) {
      if (typeof item === 'string') {
        parts.push(item)
        continue
      }
      if (item && typeof item === 'object') {
        const record = item as Record<string, unknown>
        if (record.type === 'text' && typeof record.text === 'string') {
          parts.push(record.text)
          continue
        }
        if (
          record.type === 'resource' &&
          record.resource &&
          typeof record.resource === 'object' &&
          typeof (record.resource as Record<string, unknown>).text === 'string'
        ) {
          parts.push((record.resource as Record<string, unknown>).text as string)
          continue
        }
        if (typeof record.text === 'string') {
          parts.push(record.text)
          continue
        }
        parts.push(stringifyMcpValue(record))
        continue
      }
      if (item !== null && item !== undefined) parts.push(String(item))
    }
  } else if (typeof result.content === 'string') {
    parts.push(result.content)
  }
  if (parts.length === 0 && result.structuredContent !== undefined) {
    parts.push(stringifyMcpValue(result.structuredContent))
  }
  if (parts.length === 0) {
    parts.push(stringifyMcpValue(result.raw ?? {}))
  }
  return parts.join('\n')
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((entry) => stableJson(entry)).join(',')}]`
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
      .join(',')}}`
  }
  const serialized = JSON.stringify(value)
  return typeof serialized === 'string' ? serialized : 'null'
}

function mergeMcpTools(previousTools: StudioMcpTool[], remoteTools: McpToolDescriptor[]): StudioMcpTool[] {
  const previousByName = new Map(previousTools.map((tool) => [tool.name, tool]))
  return remoteTools.map((tool) => {
    const previous = previousByName.get(tool.name)
    const allowed = Boolean(
      previous &&
        previous.allowed &&
        stableJson(previous.inputSchema) === stableJson(tool.inputSchema),
    )
    return {
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      allowed,
    }
  })
}

/* -------------------------------------------------------------------------- */
/* Zod route schemas                                                          */
/* -------------------------------------------------------------------------- */

const targetKeySchema = z
  .object({
    kind: z.enum(['model', 'engine', 'agent', 'bot', 'team']),
    id: z.string().trim().min(1).max(128),
    version: z.coerce.number().int().positive(),
  })
  .strict()

const FILTER_VALUES = [
  'all',
  'available',
  'unavailable',
  'installed',
  'builtin',
  'local',
  'import',
  'project',
  'global',
  'disabled',
  'enabled',
] as const

const filterSchema = z.union([z.literal(''), z.enum(FILTER_VALUES)]).optional()

const listQuerySchema = z
  .object({
    q: z.string().trim().max(100).optional(),
    filter: filterSchema,
    cursor: z.string().trim().max(80).optional(),
    conversationId: z.string().trim().min(1).max(128).optional(),
    target: z.string().trim().max(200).optional(),
    projectIds: z.string().trim().max(2000).optional(),
  })
  .strict()

const detailQuerySchema = z
  .object({
    conversationId: z.string().trim().min(1).max(128).optional(),
    target: z.string().trim().max(200).optional(),
    projectIds: z.string().trim().max(2000).optional(),
  })
  .strict()

const metadataSchema = z.record(z.string().max(4000))

const validateSkillSchema = z
  .object({
    source: z.string().optional(),
    fileName: z.string().trim().max(255).optional(),
    key: z.string().optional(),
    name: z.string().optional(),
    description: z.string().optional(),
    body: z.string().optional(),
  })
  .strict()

const createSkillSchema = z
  .object({
    source: z.string().optional(),
    fileName: z.string().trim().max(255).optional(),
    key: z.string().optional(),
    name: z.string().optional(),
    description: z.string().optional(),
    body: z.string().optional(),
    enabled: z.boolean().optional(),
    projectId: z.string().trim().min(1).max(128).nullable().optional(),
    target: targetKeySchema.nullable().optional(),
    metadata: metadataSchema.optional(),
  })
  .strict()

const installSkillSchema = z
  .object({
    candidateId: z.string().trim().min(1).max(128),
    digest: z.string().trim().min(1).max(256),
  })
  .strict()

const patchSkillSchema = z
  .object({
    expectedVersion: z.coerce.number().int().positive(),
    name: z.string().optional(),
    description: z.string().optional(),
    body: z.string().optional(),
    enabled: z.boolean().optional(),
    projectId: z.string().trim().min(1).max(128).nullable().optional(),
    target: targetKeySchema.nullable().optional(),
  })
  .strict()

const deleteBodySchema = z
  .object({
    expectedVersion: z.coerce.number().int().positive().optional(),
  })
  .strict()

const deleteQuerySchema = z
  .object({
    expectedVersion: z.coerce.number().int().positive().optional(),
  })
  .strict()

const createMcpServerSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    transport: z.enum(['stdio', 'http']),
    command: z.string().max(500).optional(),
    args: z.array(z.string().max(1000)).max(100).optional(),
    url: z.string().max(2000).optional(),
    credentialRef: z.string().max(200).nullable().optional(),
    enabled: z.boolean().optional(),
    projectId: z.string().trim().min(1).max(128).nullable().optional(),
    target: targetKeySchema.nullable().optional(),
  })
  .strict()

const patchMcpServerSchema = z
  .object({
    expectedVersion: z.coerce.number().int().positive(),
    name: z.string().trim().min(1).max(120).optional(),
    transport: z.enum(['stdio', 'http']).optional(),
    enabled: z.boolean().optional(),
    command: z.string().max(500).nullable().optional(),
    args: z.array(z.string().max(1000)).max(100).optional(),
    url: z.string().max(2000).nullable().optional(),
    credentialRef: z.string().max(200).nullable().optional(),
    projectId: z.string().trim().min(1).max(128).nullable().optional(),
    target: targetKeySchema.nullable().optional(),
    toolsRevision: z.coerce.number().int().nonnegative().optional(),
    allowed: z.array(z.string().trim().min(1).max(128)).max(200).optional(),
  })
  .strict()

const expectedVersionSchema = z
  .object({
    expectedVersion: z.coerce.number().int().positive(),
  })
  .strict()

const mcpResourceReadSchema = z
  .object({
    expectedVersion: z.coerce.number().int().positive(),
    uri: z
      .string()
      .trim()
      .min(1)
      .max(2048)
      .refine((value) => !/[\u0000-\u001f\u007f]/.test(value), {
        message: 'uri must not contain control characters',
      }),
  })
  .strict()

const mcpPromptArgumentsSchema = z
  .record(z.string().max(4000))
  .refine((value) => Object.keys(value).length <= 50, {
    message: 'Too many prompt arguments.',
  })
  .refine(
    (value) =>
      Object.keys(value).every((key) => key.trim().length > 0 && key.length <= 128),
    { message: 'Prompt argument names must be 1-128 characters.' },
  )

const mcpPromptGetSchema = z
  .object({
    expectedVersion: z.coerce.number().int().positive(),
    name: z.string().trim().min(1).max(128),
    arguments: mcpPromptArgumentsSchema.optional(),
  })
  .strict()

const createMcpCallSchema = z
  .object({
    serverId: z.string().trim().min(1).max(128),
    expectedVersion: z.coerce.number().int().positive(),
    toolsRevision: z.coerce.number().int().nonnegative(),
    tool: z.string().trim().min(1).max(128),
    arguments: z.record(z.unknown()),
    target: targetKeySchema,
    projectIds: z.array(z.string().trim().min(1).max(128)).max(20).default([]),
  })
  .strict()

const excerptSelectionSchema = z
  .object({
    start: z.coerce.number().int().nonnegative().optional(),
    end: z.coerce.number().int().nonnegative().optional(),
    text: z.string().max(65_536).optional(),
    kind: z.string().trim().max(40).optional(),
  })
  .strict()

const createMcpExcerptSchema = z
  .object({
    revision: z.coerce.number().int().nonnegative(),
    selection: excerptSelectionSchema,
  })
  .strict()

/* -------------------------------------------------------------------------- */
/* Service input types                                                        */
/* -------------------------------------------------------------------------- */

export interface SkillQuery {
  q?: string
  filter?: string
  cursor?: string
  conversationId?: string
  target?: string
  projectIds?: string
}

export interface CreateSkillInput {
  source?: string
  fileName?: string
  key?: string
  name?: string
  description?: string
  body?: string
  enabled?: boolean
  projectId?: string | null
  target?: StudioTargetKey | null
  metadata?: Record<string, string>
}

export interface UpdateSkillInput {
  expectedVersion: number
  name?: string
  description?: string
  body?: string
  enabled?: boolean
  projectId?: string | null
  target?: StudioTargetKey | null
}

export interface CreateMcpServerInput {
  name: string
  transport: 'stdio' | 'http'
  command?: string
  args?: string[]
  url?: string
  credentialRef?: string | null
  enabled?: boolean
  projectId?: string | null
  target?: StudioTargetKey | null
}

export interface UpdateMcpServerInput {
  expectedVersion: number
  name?: string
  transport?: 'stdio' | 'http'
  enabled?: boolean
  command?: string | null
  args?: string[]
  url?: string | null
  credentialRef?: string | null
  projectId?: string | null
  target?: StudioTargetKey | null
  toolsRevision?: number
  allowed?: string[]
}

export interface CreateMcpCallInput {
  serverId: string
  expectedVersion: number
  toolsRevision: number
  tool: string
  arguments: Record<string, unknown>
  target: StudioTargetKey
  projectIds: string[]
}

export interface ExcerptSelection {
  start?: number
  end?: number
  text?: string
  kind?: string
}

export interface CreateMcpExcerptInput {
  revision: number
  selection: ExcerptSelection
}

/* -------------------------------------------------------------------------- */
/* validateSkillBindings                                                      */
/* -------------------------------------------------------------------------- */

export interface SkillBindingLike {
  id: string
  key: string
  version: number
}

/**
 * Validate skill bindings attached to an outgoing Studio input. The legacy
 * built-in `skill` enum is handled by the caller; this helper covers the
 * versioned binding list and throws `409 SKILL_CHANGED` on the first stale
 * binding (missing, key/version mismatch, disabled, or out-of-scope project).
 */
export function validateSkillBindings(
  db: RelayDatabase,
  conversationId: string,
  bindings: SkillBindingLike[] | undefined | null,
): void {
  if (!bindings || bindings.length === 0) return
  ensureStudioSkillSchema(db)
  requireStudioConversationRow(db, conversationId)
  const memberRows = db
    .prepare('SELECT project_id FROM work_conversation_members WHERE work_conversation_id = ?')
    .all(conversationId) as Array<{ project_id: string }>
  const memberProjects = new Set(memberRows.map((row) => row.project_id))

  bindings.forEach((binding, index) => {
    const row = db
      .prepare('SELECT * FROM studio_skills WHERE id = ?')
      .get(binding.id) as unknown as StudioSkillRow | undefined
    let reason: string | null = null
    if (!row) {
      reason = 'missing'
    } else if (row.key !== binding.key) {
      reason = 'key_changed'
    } else if (Number(row.version) !== Number(binding.version)) {
      reason = 'version_changed'
    } else if (Number(row.enabled) !== 1) {
      reason = 'disabled'
    } else if (row.project_id && !memberProjects.has(row.project_id)) {
      reason = 'project_scope'
    }
    if (reason) {
      throw new ApiError(
        409,
        'SKILL_CHANGED',
        `技能绑定 ${binding.key || binding.id} 已失效（${reason}），请移除后重新选择。`,
        `Skill binding ${binding.key || binding.id} is stale (${reason}); remove it and choose again.`,
        {
          index,
          skillId: binding.id,
          key: binding.key,
          expectedVersion: binding.version,
          ...(row ? { currentVersion: Number(row.version), currentKey: row.key } : {}),
          reason,
        },
      )
    }
  })
}

/* -------------------------------------------------------------------------- */
/* Service                                                                    */
/* -------------------------------------------------------------------------- */

type StudioSkillsServiceSource = RelayDatabase | { db: RelayDatabase }

export class StudioSkillsService {
  private readonly database: RelayDatabase

  constructor(source: StudioSkillsServiceSource) {
    const candidate = source as Partial<RelayDatabase> & { db?: RelayDatabase }
    this.database = typeof candidate.prepare === 'function' ? (source as RelayDatabase) : (candidate.db as RelayDatabase)
    if (!this.database) throw new Error('StudioSkillsService requires a database.')
    ensureStudioSkillSchema(this.database)
  }

  get db(): RelayDatabase {
    return this.database
  }

  /* ----------------------------- scope helpers ---------------------------- */

  private resolveScope(query: {
    conversationId?: string
    target?: string
    projectIds?: string
  }): ScopeContext {
    const projectIds = new Set<string>()
    if (query.conversationId) {
      requireStudioConversationRow(this.database, query.conversationId)
      const members = this.database
        .prepare('SELECT project_id FROM work_conversation_members WHERE work_conversation_id = ?')
        .all(query.conversationId) as Array<{ project_id: string }>
      for (const member of members) projectIds.add(member.project_id)
    }
    if (query.projectIds) {
      for (const raw of query.projectIds.split(',')) {
        const id = raw.trim()
        if (id) projectIds.add(id)
      }
    }
    const target = query.target ? parseTargetQuery(query.target) : null
    return { projectIds, target }
  }

  private emptyScope(): ScopeContext {
    return { projectIds: new Set<string>(), target: null }
  }

  private conversationProjectIds(conversationId: string): Set<string> {
    const rows = this.database
      .prepare('SELECT project_id FROM work_conversation_members WHERE work_conversation_id = ?')
      .all(conversationId) as Array<{ project_id: string }>
    return new Set(rows.map((row) => row.project_id))
  }

  /* --------------------------------- skills ------------------------------- */

  private findSkillRow(skillId: string): StudioSkillRow | undefined {
    return this.database
      .prepare('SELECT * FROM studio_skills WHERE id = ?')
      .get(skillId) as unknown as StudioSkillRow | undefined
  }

  private requireSkillRow(skillId: string): StudioSkillRow {
    const row = this.findSkillRow(skillId)
    if (!row) {
      throw new ApiError(404, 'RESOURCE_NOT_FOUND', `技能 ${skillId} 不存在。`, `Skill ${skillId} was not found.`, {
        id: skillId,
      })
    }
    return row
  }

  private findSkillByKey(key: string): StudioSkillRow | undefined {
    return this.database
      .prepare('SELECT * FROM studio_skills WHERE key = ?')
      .get(key) as unknown as StudioSkillRow | undefined
  }

  private mapSkill(row: StudioSkillRow, context: ScopeContext, detail = false) {
    const target = parseTargetJson(row.target_json)
    const enabled = Number(row.enabled) === 1
    const availability = availabilityFor(
      { enabled, projectId: row.project_id ?? null, target },
      context,
    )
    const item: Record<string, unknown> = {
      id: row.id,
      version: Number(row.version),
      key: row.key,
      name: row.name,
      description: row.description,
      origin: row.origin,
      enabled,
      projectId: row.project_id ?? null,
      target,
      updatedAt: row.updated_at,
      available: availability.available,
      reason: availability.reason,
    }
    if (detail) {
      item.body = row.body
      item.metadata = parseJson<Record<string, unknown>>(row.metadata_json, {})
      item.createdAt = row.created_at
    }
    return item
  }

  listSkills(query: SkillQuery) {
    const context = this.resolveScope(query)
    const filter = query.filter && query.filter.length > 0 ? query.filter : 'all'
    const q = query.q?.trim().toLowerCase() ?? ''
    const rows = this.database
      .prepare(
        `SELECT * FROM studio_skills
         ORDER BY CASE origin WHEN 'builtin' THEN 0 WHEN 'local' THEN 1 ELSE 2 END,
                  created_at ASC, id ASC`,
      )
      .all() as unknown as StudioSkillRow[]
    const items = rows
      .map((row) => this.mapSkill(row, context))
      .filter((item) => {
        if (q) {
          const haystack = `${String(item.key)} ${String(item.name)} ${String(item.description)} ${String(item.id)}`.toLowerCase()
          if (!haystack.includes(q)) return false
        }
        return matchesFilter(
          {
            available: Boolean(item.available),
            enabled: Boolean(item.enabled),
            projectId: (item.projectId as string | null) ?? null,
            origin: String(item.origin),
          },
          filter,
        )
      })
    return { items, nextCursor: null }
  }

  discoverSkills() {
    const installed = new Set(
      (this.database.prepare('SELECT key FROM studio_skills').all() as Array<{ key: string }>).map(
        (row) => row.key,
      ),
    )
    return {
      items: CATALOG_SKILLS.filter((candidate) => !installed.has(candidate.key)).map(publicCatalogItem),
    }
  }

  validateSkill(body: {
    source?: string
    fileName?: string
    key?: string
    name?: string
    description?: string
    body?: string
  }) {
    const formFields = ['key', 'name', 'description', 'body'] as const
    const hasSource = body.source !== undefined
    const presentForm = formFields.filter((field) => body[field] !== undefined)
    if (hasSource) {
      if (presentForm.length > 0) {
        throw validationError(
          'source',
          'source 与表单字段 key,name,description,body 不能同时提供。',
          'Provide either source or the form fields, not both.',
          { fields: presentForm },
        )
      }
      const result = parseSkillSource(body.source, body.fileName)
      return {
        valid: true as const,
        parsed: result.parsed,
        preview: result.preview,
        metadata: result.metadata,
      }
    }
    if (presentForm.length === 0) {
      throw validationError(
        'key',
        '必须提供 source 或完整的表单字段 key,name,description,body。',
        'Provide source or the complete form fields key,name,description,body.',
      )
    }
    const missing = formFields.find((field) => body[field] === undefined)
    if (missing) {
      throw validationError(
        missing,
        `表单缺少必填字段 ${missing}。`,
        `Form field ${missing} is required.`,
      )
    }
    const parsed = validateSkillForm(body)
    const metadata: Record<string, string> = {}
    return {
      valid: true as const,
      parsed,
      preview: buildSkillPreview(parsed, metadata),
      metadata,
    }
  }

  installSkill(body: { candidateId: string; digest: string }) {
    const candidate = CATALOG_SKILLS.find((entry) => entry.candidateId === body.candidateId)
    if (!candidate) {
      throw new ApiError(
        404,
        'RESOURCE_NOT_FOUND',
        `目录候选 ${body.candidateId} 不存在。`,
        `Catalog candidate ${body.candidateId} was not found.`,
        { candidateId: body.candidateId },
      )
    }
    const expectedDigest = catalogDigest(candidate)
    if (body.digest !== expectedDigest) {
      throw new ApiError(
        409,
        'VERSION_CONFLICT',
        '目录条目摘要已变化，请重新发现后再安装。',
        'The catalog entry digest has changed; rediscover before installing.',
        { candidateId: candidate.candidateId, expectedDigest, actualDigest: body.digest },
      )
    }
    if (RESERVED_BUILTIN_KEYS.has(candidate.key)) throw skillKeyConflict(candidate.key, true)
    if (this.findSkillByKey(candidate.key)) throw skillKeyConflict(candidate.key)

    const id = makeId('SK')
    const now = nowIso()
    const metadata = { candidateId: candidate.candidateId, digest: expectedDigest }
    this.database
      .prepare(
        `INSERT INTO studio_skills(
          id, version, key, name, description, body, origin, enabled,
          project_id, target_json, metadata_json, created_at, updated_at
        ) VALUES (?, 1, ?, ?, ?, ?, 'import', 1, NULL, NULL, ?, ?, ?)`,
      )
      .run(
        id,
        candidate.key,
        candidate.name,
        candidate.description,
        candidate.body,
        JSON.stringify(metadata),
        now,
        now,
      )
    const row = this.requireSkillRow(id)
    return { item: this.mapSkill(row, this.emptyScope(), true) }
  }

  createSkill(body: CreateSkillInput) {
    const formFields = ['key', 'name', 'description', 'body'] as const
    const hasSource = body.source !== undefined
    let parsed: ParsedSkill
    let metadata: Record<string, string>
    if (hasSource) {
      const presentForm = formFields.filter((field) => body[field] !== undefined)
      if (presentForm.length > 0) {
        throw validationError(
          'source',
          'source 与表单字段 key,name,description,body 不能同时提供。',
          'Provide either source or the form fields, not both.',
          { fields: presentForm },
        )
      }
      const result = parseSkillSource(body.source, body.fileName)
      parsed = result.parsed
      metadata = { ...result.metadata, ...(body.metadata ?? {}) }
    } else {
      const presentForm = formFields.filter((field) => body[field] !== undefined)
      if (presentForm.length === 0) {
        throw validationError(
          'key',
          '必须提供 source 或完整的表单字段 key,name,description,body。',
          'Provide source or the complete form fields key,name,description,body.',
        )
      }
      const missing = formFields.find((field) => body[field] === undefined)
      if (missing) {
        throw validationError(missing, `表单缺少必填字段 ${missing}。`, `Form field ${missing} is required.`)
      }
      parsed = validateSkillForm(body)
      metadata = { ...(body.metadata ?? {}) }
    }
    if (RESERVED_BUILTIN_KEYS.has(parsed.key)) throw skillKeyConflict(parsed.key, true)
    if (this.findSkillByKey(parsed.key)) throw skillKeyConflict(parsed.key)

    const id = makeId('SK')
    const now = nowIso()
    const enabled = body.enabled ?? true
    const projectId = body.projectId ?? null
    const target = body.target ?? null
    const origin: 'local' | 'import' = hasSource ? 'import' : 'local'
    this.database
      .prepare(
        `INSERT INTO studio_skills(
          id, version, key, name, description, body, origin, enabled,
          project_id, target_json, metadata_json, created_at, updated_at
        ) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        parsed.key,
        parsed.name,
        parsed.description,
        parsed.body,
        origin,
        enabled ? 1 : 0,
        projectId,
        target ? JSON.stringify(target) : null,
        JSON.stringify(metadata),
        now,
        now,
      )
    const row = this.requireSkillRow(id)
    return { item: this.mapSkill(row, this.emptyScope(), true) }
  }

  getSkill(skillId: string, query: { conversationId?: string; target?: string; projectIds?: string } = {}) {
    const row = this.requireSkillRow(skillId)
    const context = this.resolveScope(query)
    return { item: this.mapSkill(row, context, true) }
  }

  updateSkill(skillId: string, body: UpdateSkillInput) {
    const row = this.requireSkillRow(skillId)
    if (Number(body.expectedVersion) !== Number(row.version)) {
      throw versionConflict('技能', skillId, Number(body.expectedVersion), Number(row.version))
    }
    const isBuiltin = row.origin === 'builtin'
    const contentFields = (['name', 'description', 'body'] as const).filter(
      (field) => body[field] !== undefined,
    )
    if (isBuiltin && contentFields.length > 0) {
      const field = contentFields[0] ?? 'body'
      throw validationError(
        field,
        '内置技能不可修改名称、描述或正文。',
        'Built-in skills cannot change their name, description, or instructions.',
        { builtin: true, field },
      )
    }
    const name = body.name !== undefined ? validateSkillDisplayName(body.name) : row.name
    const description =
      body.description !== undefined ? validateSkillDescription(body.description) : row.description
    const skillBody = body.body !== undefined ? validateSkillBody(body.body) : row.body
    const enabled = body.enabled !== undefined ? body.enabled : Number(row.enabled) === 1
    const projectId = body.projectId !== undefined ? body.projectId : row.project_id
    const target = body.target !== undefined ? body.target : parseTargetJson(row.target_json)
    const nextVersion = Number(row.version) + 1
    const now = nowIso()
    this.database
      .prepare(
        `UPDATE studio_skills
         SET version = ?, name = ?, description = ?, body = ?, enabled = ?,
             project_id = ?, target_json = ?, updated_at = ?
         WHERE id = ? AND version = ?`,
      )
      .run(
        nextVersion,
        name,
        description,
        skillBody,
        enabled ? 1 : 0,
        projectId,
        target ? JSON.stringify(target) : null,
        now,
        skillId,
        Number(row.version),
      )
    const updated = this.requireSkillRow(skillId)
    return { item: this.mapSkill(updated, this.emptyScope(), true) }
  }

  deleteSkill(skillId: string, expectedVersion?: number) {
    const row = this.requireSkillRow(skillId)
    if (row.origin === 'builtin') {
      throw new ApiError(
        409,
        'RESOURCE_IN_USE',
        '内置技能不能删除，只能停用。',
        'Built-in skills cannot be deleted; disable them instead.',
        { id: skillId, builtin: true },
      )
    }
    if (expectedVersion !== undefined && Number(expectedVersion) !== Number(row.version)) {
      throw versionConflict('技能', skillId, Number(expectedVersion), Number(row.version))
    }
    this.database.prepare('DELETE FROM studio_skills WHERE id = ? AND version = ?').run(skillId, Number(row.version))
    return { removed: true }
  }

  /* ------------------------------ MCP servers ----------------------------- */

  private findServerRow(serverId: string): StudioMcpServerRow | undefined {
    return this.database
      .prepare('SELECT * FROM studio_mcp_servers WHERE id = ?')
      .get(serverId) as unknown as StudioMcpServerRow | undefined
  }

  private requireServerRow(serverId: string): StudioMcpServerRow {
    const row = this.findServerRow(serverId)
    if (!row) {
      throw new ApiError(
        404,
        'RESOURCE_NOT_FOUND',
        `MCP 服务器 ${serverId} 不存在。`,
        `MCP server ${serverId} was not found.`,
        { id: serverId },
      )
    }
    return row
  }

  private mapServer(row: StudioMcpServerRow, context: ScopeContext, detail = false) {
    const tools = parseTools(row.tools_json)
    const target = parseTargetJson(row.target_json)
    const enabled = Number(row.enabled) === 1
    const availability = availabilityFor(
      { enabled, projectId: row.project_id ?? null, target },
      context,
    )
    const item: Record<string, unknown> = {
      id: row.id,
      version: Number(row.version),
      name: row.name,
      origin: 'local',
      transport: row.transport,
      command: row.command ?? null,
      args: parseJson<string[]>(row.args_json, []),
      url: row.url ?? null,
      credentialState: credentialStateOf(row.credential_ref ?? null),
      enabled,
      connectionRevision: Number(row.connection_revision),
      toolsRevision: Number(row.tools_revision),
      tools,
      allowed: tools.some((tool) => tool.allowed),
      projectId: row.project_id ?? null,
      target,
      available: availability.available,
      reason: availability.reason,
      updatedAt: row.updated_at,
      disabledAt: row.disabled_at ?? null,
    }
    if (detail) {
      item.createdAt = row.created_at
    }
    return item
  }

  private validateServerConfig(input: {
    transport: 'stdio' | 'http'
    command?: string | null
    args?: string[]
    url?: string | null
  }): { command: string | null; args: string[]; url: string | null } {
    if (input.transport === 'stdio') {
      if (input.url !== undefined && input.url !== null && input.url.trim() !== '') {
        throw validationError('url', 'stdio 传输不支持 url。', 'stdio transport does not accept a url.')
      }
      const command = typeof input.command === 'string' ? input.command.trim() : ''
      if (!command) {
        throw validationError('command', 'stdio 传输需要 command。', 'stdio transport requires a command.')
      }
      const args = (input.args ?? []).map((value) => value)
      for (const arg of args) {
        if (arg.length > 1000) {
          throw validationError('args', '单个参数不能超过 1000 个字符。', 'Each arg must be at most 1000 characters.')
        }
      }
      return { command, args, url: null }
    }
    if (input.command !== undefined && input.command !== null && input.command.trim() !== '') {
      throw validationError('command', 'http 传输不支持 command。', 'http transport does not accept a command.')
    }
    if (input.args !== undefined && input.args.length > 0) {
      throw validationError('args', 'http 传输不支持 args。', 'http transport does not accept args.')
    }
    const url = validateHttpUrl(input.url ?? '')
    return { command: null, args: [], url }
  }

  listMcpServers(query: SkillQuery) {
    const context = this.resolveScope(query)
    const filter = query.filter && query.filter.length > 0 ? query.filter : 'all'
    const q = query.q?.trim().toLowerCase() ?? ''
    const rows = this.database
      .prepare('SELECT * FROM studio_mcp_servers ORDER BY created_at ASC, id ASC')
      .all() as unknown as StudioMcpServerRow[]
    const items = rows
      .map((row) => this.mapServer(row, context))
      .filter((item) => {
        if (q) {
          const haystack = `${String(item.name)} ${String(item.id)} ${String(item.transport)} ${String(item.command ?? '')} ${String(item.url ?? '')}`.toLowerCase()
          if (!haystack.includes(q)) return false
        }
        return matchesFilter(
          {
            available: Boolean(item.available),
            enabled: Boolean(item.enabled),
            projectId: (item.projectId as string | null) ?? null,
            origin: String(item.origin),
          },
          filter,
        )
      })
    return { items, nextCursor: null }
  }

  createMcpServer(body: CreateMcpServerInput) {
    const config = this.validateServerConfig({
      transport: body.transport,
      ...(body.command !== undefined ? { command: body.command } : {}),
      ...(body.args !== undefined ? { args: body.args } : {}),
      ...(body.url !== undefined ? { url: body.url } : {}),
    })
    const id = makeId('MC')
    const now = nowIso()
    const enabled = body.enabled ?? true
    const projectId = body.projectId ?? null
    const target = body.target ?? null
    const credentialRef = normalizeCredentialRef(body.credentialRef)
    this.database
      .prepare(
        `INSERT INTO studio_mcp_servers(
          id, version, name, transport, command, args_json, url, credential_ref,
          enabled, connection_revision, tools_revision, tools_json,
          project_id, target_json, created_at, updated_at, disabled_at
        ) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, 1, 0, '[]', ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        body.name.trim(),
        body.transport,
        config.command,
        JSON.stringify(config.args),
        config.url,
        credentialRef,
        enabled ? 1 : 0,
        projectId,
        target ? JSON.stringify(target) : null,
        now,
        now,
        enabled ? null : now,
      )
    const row = this.requireServerRow(id)
    return { item: this.mapServer(row, this.emptyScope(), true) }
  }

  getMcpServer(serverId: string, query: { conversationId?: string; target?: string; projectIds?: string } = {}) {
    const row = this.requireServerRow(serverId)
    const context = this.resolveScope(query)
    return { item: this.mapServer(row, context, true) }
  }

  async updateMcpServer(serverId: string, body: UpdateMcpServerInput) {
    const row = this.requireServerRow(serverId)
    if (Number(body.expectedVersion) !== Number(row.version)) {
      throw versionConflict('MCP 服务器', serverId, Number(body.expectedVersion), Number(row.version))
    }
    if (body.toolsRevision !== undefined && Number(body.toolsRevision) !== Number(row.tools_revision)) {
      throw new ApiError(
        409,
        'VERSION_CONFLICT',
        `MCP 服务器 ${serverId} 的工具列表版本已变化（当前 ${row.tools_revision}）。`,
        `The MCP server ${serverId} tool list revision is stale (current ${row.tools_revision}).`,
        {
          id: serverId,
          expectedToolsRevision: Number(body.toolsRevision),
          currentToolsRevision: Number(row.tools_revision),
          currentVersion: Number(row.version),
        },
      )
    }
    const currentTransport = row.transport
    const currentCommand = row.command ?? null
    const currentArgs = parseJson<string[]>(row.args_json, [])
    const currentUrl = row.url ?? null
    const currentCredential = row.credential_ref ?? null
    const nextTransport = body.transport ?? currentTransport
    const nextCredential =
      body.credentialRef !== undefined ? normalizeCredentialRef(body.credentialRef) : currentCredential
    const nextName = body.name !== undefined ? body.name.trim() : row.name

    let nextCommand: string | null
    let nextArgs: string[]
    let nextUrl: string | null
    if (nextTransport === 'stdio') {
      if (body.url !== undefined && body.url !== null && body.url.trim() !== '') {
        throw validationError('url', 'stdio 传输不支持 url。', 'stdio transport does not accept a url.')
      }
      const commandCandidate =
        body.command !== undefined ? body.command : currentTransport === 'stdio' ? currentCommand : null
      if (typeof commandCandidate !== 'string' || commandCandidate.trim().length === 0) {
        throw validationError('command', 'stdio 传输需要 command。', 'stdio transport requires a command.')
      }
      const argsCandidate = body.args !== undefined ? body.args : currentTransport === 'stdio' ? currentArgs : []
      nextCommand = commandCandidate.trim()
      nextArgs = argsCandidate.map((value) => value)
      nextUrl = null
    } else {
      if (body.command !== undefined && body.command !== null && body.command.trim() !== '') {
        throw validationError('command', 'http 传输不支持 command。', 'http transport does not accept a command.')
      }
      if (body.args !== undefined && body.args.length > 0) {
        throw validationError('args', 'http 传输不支持 args。', 'http transport does not accept args.')
      }
      const urlCandidate = body.url !== undefined ? body.url : currentTransport === 'http' ? currentUrl : null
      if (typeof urlCandidate !== 'string' || urlCandidate.trim().length === 0) {
        throw validationError('url', 'http 传输需要 http(s) URL。', 'HTTP transport requires an http(s) URL.')
      }
      nextUrl = validateHttpUrl(urlCandidate)
      nextCommand = null
      nextArgs = []
    }

    const identityChanged =
      nextTransport !== currentTransport ||
      (nextCommand ?? null) !== (currentCommand ?? null) ||
      JSON.stringify(nextArgs) !== JSON.stringify(currentArgs) ||
      (nextUrl ?? null) !== (currentUrl ?? null) ||
      (nextCredential ?? null) !== (currentCredential ?? null)

    let tools = parseTools(row.tools_json).map((tool) => ({ ...tool }))
    if (body.allowed !== undefined) {
      const names = new Set(tools.map((tool) => tool.name))
      const requested = Array.from(new Set(body.allowed.map((name) => name.trim())))
      const unknown = requested.filter((name) => !names.has(name))
      if (unknown.length > 0) {
        throw validationError(
          'allowed',
          `未知工具：${unknown.join(', ')}。`,
          `Unknown tools: ${unknown.join(', ')}.`,
          { unknown },
        )
      }
      const allowedSet = new Set(requested)
      tools = tools.map((tool) => ({ ...tool, allowed: allowedSet.has(tool.name) }))
    }

    let connectionRevision = Number(row.connection_revision)
    const toolsRevision = Number(row.tools_revision)
    if (identityChanged) {
      connectionRevision += 1
      tools = tools.map((tool) => ({ ...tool, allowed: false }))
    }

    const enabled = body.enabled !== undefined ? body.enabled : Number(row.enabled) === 1
    let disabledAt = row.disabled_at ?? null
    if (body.enabled === false) disabledAt = disabledAt ?? nowIso()
    if (body.enabled === true) disabledAt = null
    const projectId = body.projectId !== undefined ? body.projectId : row.project_id
    const target = body.target !== undefined ? body.target : parseTargetJson(row.target_json)
    const nextVersion = Number(row.version) + 1
    const now = nowIso()
    this.database
      .prepare(
        `UPDATE studio_mcp_servers
         SET version = ?, name = ?, transport = ?, command = ?, args_json = ?, url = ?,
             credential_ref = ?, enabled = ?, connection_revision = ?, tools_revision = ?,
             tools_json = ?, project_id = ?, target_json = ?, updated_at = ?, disabled_at = ?
         WHERE id = ? AND version = ?`,
      )
      .run(
        nextVersion,
        nextName,
        nextTransport,
        nextCommand,
        JSON.stringify(nextArgs),
        nextUrl,
        nextCredential,
        enabled ? 1 : 0,
        connectionRevision,
        toolsRevision,
        JSON.stringify(tools),
        projectId,
        target ? JSON.stringify(target) : null,
        now,
        disabledAt,
        serverId,
        Number(row.version),
      )
    if (identityChanged || !enabled) {
      // Config/credential changes and disabling must not leave a live pooled
      // stdio process or HTTP session bound to the previous server identity.
      await invalidateMcpSessions(serverId)
    }
    const updated = this.requireServerRow(serverId)
    return { item: this.mapServer(updated, this.emptyScope(), true) }
  }

  async deleteMcpServer(serverId: string, expectedVersion?: number) {
    const row = this.requireServerRow(serverId)
    if (expectedVersion !== undefined && Number(expectedVersion) !== Number(row.version)) {
      versionConflict('MCP 服务器', serverId, Number(expectedVersion), Number(row.version))
    }
    this.database.prepare('DELETE FROM studio_mcp_servers WHERE id = ? AND version = ?').run(serverId, Number(row.version))
    await invalidateMcpSessions(serverId)
    return { removed: true }
  }

  private assertCredentialUsable(row: StudioMcpServerRow): string | undefined {
    const resolved = resolveMcpCredential(row.credential_ref ?? null)
    if (resolved.state === 'missing') {
      throw new ApiError(
        422,
        'MCP_CREDENTIAL_MISSING',
        `MCP 服务器 ${row.id} 缺少可用凭据。`,
        `MCP server ${row.id} is missing a usable credential.`,
        { serverId: row.id, credentialState: 'missing', reason: resolved.reason },
      )
    }
    return resolved.state === 'ready' ? resolved.token : undefined
  }

  private mcpTransportConfig(row: StudioMcpServerRow, token?: string): McpTransportConfig {
    if (row.transport === 'stdio') {
      const command = typeof row.command === 'string' ? row.command.trim() : ''
      if (!command) {
        throw new ApiError(
          409,
          'INVALID_STATE_TRANSITION',
          `MCP 服务器 ${row.id} 缺少 stdio 启动命令。`,
          `MCP server ${row.id} is missing its stdio command.`,
          { serverId: row.id, transport: row.transport },
        )
      }
      const args = parseJson<unknown>(row.args_json, [])
      const safeArgs = Array.isArray(args)
        ? args.filter((value): value is string => typeof value === 'string')
        : []
      return { transport: 'stdio', command, args: safeArgs }
    }
    const url = validateHttpUrl(row.url ?? '')
    return { transport: 'http', url, ...(token ? { token } : {}) }
  }

  private mcpUnreachableError(row: StudioMcpServerRow, error: unknown): ApiError {
    const reason = error instanceof McpClientError ? error.code : 'MCP_UNREACHABLE'
    return new ApiError(
      502,
      'MCP_UNREACHABLE',
      `MCP 服务器 ${row.id} 连接失败（${reason}）。`,
      `MCP server ${row.id} could not be reached (${reason}).`,
      {
        serverId: row.id,
        transport: row.transport,
        connected: false,
        reason,
        retryable: true,
      },
    )
  }

  async refreshMcpServer(serverId: string, expectedVersion: number) {
    const row = this.requireServerRow(serverId)
    if (Number(expectedVersion) !== Number(row.version)) {
      throw versionConflict('MCP 服务器', serverId, Number(expectedVersion), Number(row.version))
    }
    if (Number(row.enabled) !== 1) {
      throw new ApiError(
        409,
        'INVALID_STATE_TRANSITION',
        `MCP 服务器 ${serverId} 已停用，不能探测或同步。`,
        `MCP server ${serverId} is disabled and cannot be probed or synced.`,
        { serverId, state: 'disabled' },
      )
    }
    const token = this.assertCredentialUsable(row)
    const config = this.mcpTransportConfig(row, token)
    let remoteTools: McpToolDescriptor[]
    try {
      remoteTools = await fetchMcpTools(config, {
        timeoutMs: mcpTimeoutMs(),
        poolScope: serverId,
      })
    } catch (error) {
      throw this.mcpUnreachableError(row, error)
    }

    const current = this.requireServerRow(serverId)
    if (Number(expectedVersion) !== Number(current.version)) {
      throw versionConflict('MCP 服务器', serverId, Number(expectedVersion), Number(current.version))
    }
    if (Number(current.enabled) !== 1) {
      throw new ApiError(
        409,
        'INVALID_STATE_TRANSITION',
        `MCP 服务器 ${serverId} 已停用，不能探测或同步。`,
        `MCP server ${serverId} is disabled and cannot be probed or synced.`,
        { serverId, state: 'disabled' },
      )
    }

    const previousTools = parseTools(current.tools_json)
    const nextTools = mergeMcpTools(previousTools, remoteTools)
    const now = nowIso()
    const nextVersion = Number(current.version) + 1
    const nextToolsRevision = Number(current.tools_revision) + 1
    this.database
      .prepare(
        `UPDATE studio_mcp_servers
         SET version = ?, tools_revision = ?, tools_json = ?, updated_at = ?
         WHERE id = ? AND version = ?`,
      )
      .run(
        nextVersion,
        nextToolsRevision,
        JSON.stringify(nextTools),
        now,
        serverId,
        Number(current.version),
      )
    const updated = this.requireServerRow(serverId)
    return {
      state: 'ok' as const,
      checkedAt: now,
      reason: null,
      connectionRevision: Number(updated.connection_revision),
      toolsRevision: Number(updated.tools_revision),
      tools: parseTools(updated.tools_json),
    }
  }

  /* --------------------------- MCP resources/prompts ---------------------- */
  /*
   * Read-only server capabilities exposed to the local operator. These routes
   * use the same operator-only POST gate, server existence/version/enabled and
   * credential checks as probe/sync, but intentionally do not require per-tool
   * authorization because resources/list, resources/read, prompts/list and
   * prompts/get are not tool invocations and never execute a tool.
   */

  private prepareMcpRead(serverId: string, expectedVersion: number) {
    const row = this.requireServerRow(serverId)
    if (Number(expectedVersion) !== Number(row.version)) {
      throw versionConflict('MCP 服务器', serverId, Number(expectedVersion), Number(row.version))
    }
    if (Number(row.enabled) !== 1) {
      throw new ApiError(
        409,
        'INVALID_STATE_TRANSITION',
        `MCP 服务器 ${serverId} 已停用，不能读取资源或提示词。`,
        `MCP server ${serverId} is disabled and cannot read resources or prompts.`,
        { serverId, state: 'disabled' },
      )
    }
    const token = this.assertCredentialUsable(row)
    const config = this.mcpTransportConfig(row, token)
    return { row, config, secrets: token ? [token] : [] }
  }

  private mcpReadError(
    row: StudioMcpServerRow,
    capability: 'resources' | 'prompts',
    error: unknown,
    secrets: string[],
  ): ApiError {
    if (error instanceof McpClientError) {
      if (error.code === 'MCP_METHOD_NOT_FOUND') {
        return new ApiError(
          422,
          'CAPABILITY_UNSUPPORTED',
          `MCP 服务器 ${row.id} 不支持 ${capability}。`,
          `MCP server ${row.id} does not support ${capability}.`,
          { serverId: row.id, capability, reason: 'MCP_METHOD_NOT_FOUND' },
        )
      }
      if (error.code === 'MCP_RPC_ERROR') {
        const rpcMessage = truncateMcpText(
          sanitizeMcpText(error.rpcMessage ?? error.message, secrets),
          MCP_ERROR_MAX_CHARS,
        )
        const suffixZh = typeof error.rpcCode === 'number' ? `（${error.rpcCode}）` : ''
        const suffixEn = typeof error.rpcCode === 'number' ? ` (${error.rpcCode})` : ''
        return new ApiError(
          422,
          'ACTION_NOT_AVAILABLE',
          `MCP 服务器 ${row.id} 返回 JSON-RPC 错误${suffixZh}。`,
          `MCP server ${row.id} returned a JSON-RPC error${suffixEn}.`,
          {
            serverId: row.id,
            capability,
            reason: 'MCP_RPC_ERROR',
            ...(typeof error.rpcCode === 'number' ? { rpcCode: error.rpcCode } : {}),
            rpcMessage,
          },
        )
      }
    }
    return this.mcpUnreachableError(row, error)
  }

  async listMcpResources(serverId: string, expectedVersion: number) {
    const { row, config, secrets } = this.prepareMcpRead(serverId, expectedVersion)
    let result: McpResourceListResult
    try {
      result = await fetchMcpResourceList(config, {
        timeoutMs: mcpTimeoutMs(),
        poolScope: serverId,
      })
    } catch (error) {
      throw this.mcpReadError(row, 'resources', error, secrets)
    }
    return {
      protocolVersion: result.protocolVersion,
      truncated: result.truncated,
      resources: result.resources.map((resource) => ({
        uri: truncateMcpText(sanitizeMcpText(resource.uri, secrets), 2048),
        name: truncateMcpText(sanitizeMcpText(resource.name, secrets), 128),
        description: truncateMcpText(sanitizeMcpText(resource.description, secrets), 1000),
        ...(resource.mimeType
          ? { mimeType: truncateMcpText(sanitizeMcpText(resource.mimeType, secrets), 128) }
          : {}),
      })),
    }
  }

  async readMcpResource(serverId: string, body: { expectedVersion: number; uri: string }) {
    const { row, config, secrets } = this.prepareMcpRead(serverId, body.expectedVersion)
    let result: McpResourceReadResult
    try {
      result = await readMcpResourceContent(config, body.uri, {
        timeoutMs: mcpTimeoutMs(),
        poolScope: serverId,
      })
    } catch (error) {
      throw this.mcpReadError(row, 'resources', error, secrets)
    }
    return {
      protocolVersion: result.protocolVersion,
      truncated: result.truncated,
      contents: result.contents.map((item) => ({
        uri: truncateMcpText(sanitizeMcpText(item.uri, secrets), 2048),
        kind: item.kind,
        truncated: item.truncated,
        ...(item.mimeType
          ? { mimeType: truncateMcpText(sanitizeMcpText(item.mimeType, secrets), 128) }
          : {}),
        ...(item.text !== undefined
          ? {
              text: truncateMcpText(
                sanitizeMcpText(item.text, secrets),
                MCP_PREVIEW_MAX_CHARS,
              ),
            }
          : {}),
        ...(item.blobPreview !== undefined
          ? {
              blobPreview: truncateMcpText(
                sanitizeMcpText(item.blobPreview, secrets),
                512,
              ),
            }
          : {}),
        ...(item.blobBytes !== undefined ? { blobBytes: item.blobBytes } : {}),
      })),
    }
  }

  async listMcpPrompts(serverId: string, expectedVersion: number) {
    const { row, config, secrets } = this.prepareMcpRead(serverId, expectedVersion)
    let result: McpPromptListResult
    try {
      result = await fetchMcpPromptList(config, {
        timeoutMs: mcpTimeoutMs(),
        poolScope: serverId,
      })
    } catch (error) {
      throw this.mcpReadError(row, 'prompts', error, secrets)
    }
    return {
      protocolVersion: result.protocolVersion,
      truncated: result.truncated,
      prompts: result.prompts.map((prompt) => ({
        name: truncateMcpText(sanitizeMcpText(prompt.name, secrets), 128),
        description: truncateMcpText(sanitizeMcpText(prompt.description, secrets), 1000),
        arguments: prompt.arguments.map((arg) => ({
          name: truncateMcpText(sanitizeMcpText(arg.name, secrets), 128),
          description: truncateMcpText(sanitizeMcpText(arg.description, secrets), 1000),
          required: arg.required,
        })),
      })),
    }
  }

  async getMcpPrompt(
    serverId: string,
    body: { expectedVersion: number; name: string; arguments?: Record<string, string> },
  ) {
    const { row, config, secrets } = this.prepareMcpRead(serverId, body.expectedVersion)
    let result: McpPromptGetResult
    try {
      result = await fetchMcpPromptMessages(config, body.name, body.arguments ?? {}, {
        timeoutMs: mcpTimeoutMs(),
        poolScope: serverId,
      })
    } catch (error) {
      throw this.mcpReadError(row, 'prompts', error, secrets)
    }
    return {
      protocolVersion: result.protocolVersion,
      description: truncateMcpText(sanitizeMcpText(result.description, secrets), 2000),
      truncated: result.truncated,
      messages: result.messages.map((message) => ({
        role: truncateMcpText(sanitizeMcpText(message.role, secrets), 32),
        truncated: message.truncated,
        content: message.content.map((part) => ({
          type: part.type,
          truncated: part.truncated,
          ...(part.omitted ? { omitted: true } : {}),
          ...(part.uri
            ? { uri: truncateMcpText(sanitizeMcpText(part.uri, secrets), 2048) }
            : {}),
          ...(part.mimeType
            ? { mimeType: truncateMcpText(sanitizeMcpText(part.mimeType, secrets), 128) }
            : {}),
          ...(part.text !== undefined
            ? {
                text: truncateMcpText(
                  sanitizeMcpText(part.text, secrets),
                  MCP_PREVIEW_MAX_CHARS,
                ),
              }
            : {}),
        })),
      })),
    }
  }

  /* ------------------------------- MCP calls ------------------------------ */

  private requireCallRow(conversationId: string, callId: string): StudioMcpCallRow {
    const row = this.database
      .prepare('SELECT * FROM studio_mcp_calls WHERE id = ? AND cid = ?')
      .get(callId, conversationId) as unknown as StudioMcpCallRow | undefined
    if (!row) {
      throw new ApiError(
        404,
        'RESOURCE_NOT_FOUND',
        `MCP 调用 ${callId} 不存在。`,
        `MCP call ${callId} was not found.`,
        { id: callId, conversationId },
      )
    }
    return row
  }

  async createMcpCall(conversationId: string, body: CreateMcpCallInput) {
    const conversation = requireStudioConversationRow(this.database, conversationId)
    if (conversation.state !== 'active' && conversation.state !== 'paused') {
      throw new ApiError(
        409,
        'CONVERSATION_READ_ONLY',
        '会话已取消或归档，只读。',
        'The conversation is read-only.',
        { conversationId, state: conversation.state },
      )
    }
    const server = this.findServerRow(body.serverId)
    if (!server) {
      throw new ApiError(
        404,
        'RESOURCE_NOT_FOUND',
        `MCP 服务器 ${body.serverId} 不存在。`,
        `MCP server ${body.serverId} was not found.`,
        { id: body.serverId },
      )
    }
    if (Number(body.expectedVersion) !== Number(server.version)) {
      throw versionConflict('MCP 服务器', body.serverId, Number(body.expectedVersion), Number(server.version))
    }
    if (Number(server.enabled) !== 1) {
      throw new ApiError(
        409,
        'ACTION_NOT_READY',
        `MCP 服务器 ${body.serverId} 已停用。`,
        `MCP server ${body.serverId} is disabled.`,
        { serverId: body.serverId, state: 'disabled' },
      )
    }
    if (Number(body.toolsRevision) !== Number(server.tools_revision)) {
      throw new ApiError(
        409,
        'VERSION_CONFLICT',
        `MCP 服务器 ${body.serverId} 的工具列表版本已变化（当前 ${server.tools_revision}）。`,
        `The MCP server ${body.serverId} tool list revision is stale (current ${server.tools_revision}).`,
        {
          serverId: body.serverId,
          expectedToolsRevision: Number(body.toolsRevision),
          currentToolsRevision: Number(server.tools_revision),
          currentVersion: Number(server.version),
        },
      )
    }
    const tools = parseTools(server.tools_json)
    const tool = tools.find((entry) => entry.name === body.tool)
    if (!tool || !tool.allowed) {
      throw new ApiError(
        403,
        'MCP_TOOL_FORBIDDEN',
        `工具 ${body.tool} 未授权或不存在。`,
        `Tool ${body.tool} is not authorized or does not exist.`,
        { serverId: body.serverId, tool: body.tool },
      )
    }

    const projectIds = Array.from(new Set(body.projectIds))
    if (server.project_id && !projectIds.includes(server.project_id)) {
      throw new ApiError(
        403,
        'MCP_TOOL_FORBIDDEN',
        `MCP 服务器 ${body.serverId} 不在当前项目范围内。`,
        `MCP server ${body.serverId} is outside the requested project scope.`,
        { serverId: body.serverId, tool: body.tool, reason: 'project_scope' },
      )
    }
    const serverTarget = parseTargetJson(server.target_json)
    if (serverTarget && (serverTarget.kind !== body.target.kind || serverTarget.id !== body.target.id)) {
      throw new ApiError(
        403,
        'MCP_TOOL_FORBIDDEN',
        `MCP 服务器 ${body.serverId} 不适用于该目标。`,
        `MCP server ${body.serverId} does not apply to this target.`,
        { serverId: body.serverId, tool: body.tool, reason: 'target_scope' },
      )
    }

    const targetExists = this.database
      .prepare('SELECT 1 AS ok FROM studio_targets WHERE kind = ? AND id = ? AND version = ?')
      .get(body.target.kind, body.target.id, Number(body.target.version)) as { ok: number } | undefined
    if (!targetExists) {
      throw new ApiError(
        409,
        'TARGET_CHANGED',
        `目标 ${body.target.kind}:${body.target.id}@${body.target.version} 已变化或不可用。`,
        `Target ${body.target.kind}:${body.target.id}@${body.target.version} changed or is unavailable.`,
        { target: body.target },
      )
    }

    const memberProjects = this.conversationProjectIds(conversationId)
    const outside = projectIds.filter((projectId) => !memberProjects.has(projectId))
    if (outside.length > 0) {
      throw validationError(
        'projectIds',
        `项目不属于当前会话：${outside.join(', ')}。`,
        `Projects are not members of this conversation: ${outside.join(', ')}.`,
        { invalidProjectIds: outside },
      )
    }

    const requiredRaw = (tool.inputSchema as { required?: unknown }).required
    const required = Array.isArray(requiredRaw)
      ? requiredRaw.filter((value): value is string => typeof value === 'string')
      : []
    const missing = required.filter(
      (name) =>
        !Object.prototype.hasOwnProperty.call(body.arguments, name) ||
        body.arguments[name] === undefined ||
        body.arguments[name] === null,
    )
    if (missing.length > 0) {
      throw validationError(
        'arguments',
        `缺少必填参数：${missing.join(', ')}。`,
        `Missing required arguments: ${missing.join(', ')}.`,
        { missing },
      )
    }

    const token = this.assertCredentialUsable(server)
    const config = this.mcpTransportConfig(server, token)
    const callId = makeId('MCPCALL')
    const startedAt = nowIso()
    this.database
      .prepare(
        `INSERT INTO studio_mcp_calls(
          id, cid, server_id, call_id, expected_server_version, tools_revision,
          connection_revision, tool, arguments_json, target_json, project_ids_json,
          state, revision, preview, error_json, created_at, updated_at, completed_at
        ) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, 'running', 1, NULL, NULL, ?, ?, NULL)`,
      )
      .run(
        callId,
        conversationId,
        server.id,
        Number(server.version),
        Number(server.tools_revision),
        Number(server.connection_revision),
        body.tool,
        JSON.stringify(body.arguments),
        JSON.stringify(body.target),
        JSON.stringify(projectIds),
        startedAt,
        startedAt,
      )

    let state: 'completed' | 'failed' | 'unknown' = 'failed'
    let preview: string | null = null
    let errorPayload: Record<string, unknown> | null = null
    const secrets = token ? [token] : []
    try {
      const result = await invokeMcpTool(config, body.tool, body.arguments, {
        timeoutMs: mcpTimeoutMs(),
        poolScope: server.id,
      })
      const safeText = truncateMcpText(
        sanitizeMcpText(formatMcpToolResult(result), secrets),
        MCP_PREVIEW_MAX_CHARS,
      )
      const nextPreview = safeText.length > 0 ? safeText : null
      if (result.isError) {
        state = 'failed'
        preview = nextPreview
        errorPayload = {
          code: 'MCP_TOOL_ERROR',
          message: truncateMcpText(
            safeText || 'MCP tool returned an error.',
            MCP_ERROR_MAX_CHARS,
          ),
        }
      } else {
        state = 'completed'
        preview = nextPreview
      }
    } catch (error) {
      if (error instanceof McpClientError) {
        if (error.code === 'MCP_RPC_ERROR') {
          state = 'failed'
          const message = truncateMcpText(
            sanitizeMcpText(error.rpcMessage ?? error.message, secrets),
            MCP_ERROR_MAX_CHARS,
          )
          errorPayload = {
            code: 'MCP_RPC_ERROR',
            message,
            ...(typeof error.rpcCode === 'number' ? { rpcCode: error.rpcCode } : {}),
          }
        } else if (error.ambiguous) {
          state = 'unknown'
          errorPayload = {
            code: error.code,
            message: truncateMcpText(
              sanitizeMcpText(error.message, secrets),
              MCP_ERROR_MAX_CHARS,
            ),
          }
        } else {
          state = 'failed'
          errorPayload = {
            code: error.code,
            message: truncateMcpText(
              sanitizeMcpText(error.message, secrets),
              MCP_ERROR_MAX_CHARS,
            ),
          }
        }
      } else {
        state = 'failed'
        errorPayload = {
          code: 'MCP_CALL_FAILED',
          message: 'MCP tool call failed.',
        }
      }
    }

    const completedAt = nowIso()
    this.database
      .prepare(
        `UPDATE studio_mcp_calls
         SET state = ?, preview = ?, error_json = ?, updated_at = ?, completed_at = ?
         WHERE id = ?`,
      )
      .run(
        state,
        preview,
        errorPayload ? JSON.stringify(errorPayload) : null,
        completedAt,
        completedAt,
        callId,
      )
    return this.getMcpCall(conversationId, callId)
  }

  getMcpCall(conversationId: string, callId: string) {
    requireStudioConversationRow(this.database, conversationId)
    const row = this.requireCallRow(conversationId, callId)
    return {
      callId: row.id,
      state: row.state,
      revision: Number(row.revision),
      preview: row.preview ?? null,
      error: parseJson<Record<string, unknown> | null>(row.error_json, null),
    }
  }

  private staleReference(callId: string, reason: string, message: string, messageEn: string): ApiError {
    return new ApiError(409, 'STALE_REFERENCE', message, messageEn, { callId, reason })
  }

  createMcpExcerpt(conversationId: string, callId: string, body: CreateMcpExcerptInput) {
    requireStudioConversationRow(this.database, conversationId)
    const call = this.requireCallRow(conversationId, callId)
    if (call.state !== 'completed' || !call.preview) {
      throw this.staleReference(
        callId,
        'call_not_completed',
        `MCP 调用 ${callId} 没有可引用的完成结果。`,
        `MCP call ${callId} has no completed result to excerpt.`,
      )
    }
    if (Number(body.revision) !== Number(call.revision)) {
      throw this.staleReference(
        callId,
        'revision_mismatch',
        `MCP 调用 ${callId} 的结果修订已变化。`,
        `The result revision of MCP call ${callId} has changed.`,
      )
    }
    const server = this.findServerRow(call.server_id)
    if (!server) {
      throw this.staleReference(
        callId,
        'server_removed',
        '引用的 MCP 服务器已不存在。',
        'The referenced MCP server no longer exists.',
      )
    }
    if (Number(server.enabled) !== 1) {
      throw this.staleReference(
        callId,
        'server_disabled',
        '引用的 MCP 服务器已停用。',
        'The referenced MCP server is disabled.',
      )
    }
    if (Number(server.connection_revision) !== Number(call.connection_revision)) {
      throw this.staleReference(
        callId,
        'connection_changed',
        'MCP 服务器连接身份已变化，请重新调用并引用。',
        'The MCP server connection identity changed; call again before excerpting.',
      )
    }
    if (Number(server.tools_revision) !== Number(call.tools_revision)) {
      throw this.staleReference(
        callId,
        'tools_changed',
        'MCP 工具列表已变化，请重新同步、授权并调用。',
        'The MCP tool list changed; sync, authorize, and call again.',
      )
    }
    const tools = parseTools(server.tools_json)
    const tool = tools.find((entry) => entry.name === call.tool)
    if (!tool || !tool.allowed) {
      throw this.staleReference(
        callId,
        'tool_revoked',
        `MCP 工具 ${call.tool} 的授权已撤销。`,
        `Authorization for MCP tool ${call.tool} was revoked.`,
      )
    }
    const callProjects = parseJson<string[]>(call.project_ids_json, [])
    if (server.project_id && !callProjects.includes(server.project_id)) {
      throw this.staleReference(
        callId,
        'project_scope',
        'MCP 服务器不再适用于该调用的项目范围。',
        'The MCP server no longer applies to the call project scope.',
      )
    }
    const serverTarget = parseTargetJson(server.target_json)
    const callTarget = parseTargetJson(call.target_json)
    if (
      serverTarget &&
      (!callTarget || serverTarget.kind !== callTarget.kind || serverTarget.id !== callTarget.id)
    ) {
      throw this.staleReference(
        callId,
        'target_scope',
        'MCP 服务器不再适用于该调用的目标。',
        'The MCP server no longer applies to the call target.',
      )
    }

    const selection = body.selection
    const previewRaw = call.preview
    let selected: string
    if (selection.text !== undefined) {
      if (selection.text.length === 0) {
        throw validationError('selection.text', '选区文本不能为空。', 'Selection text must not be empty.')
      }
      if (!previewRaw.includes(selection.text)) {
        throw validationError(
          'selection.text',
          '所选文本不在当前工具结果中。',
          'The selected text is not part of the current tool result.',
        )
      }
      selected = selection.text
    } else if (selection.start !== undefined || selection.end !== undefined) {
      if (selection.start === undefined || selection.end === undefined) {
        throw validationError(
          'selection',
          '选区需要同时提供 start 与 end。',
          'A range selection requires both start and end.',
        )
      }
      if (
        !Number.isInteger(selection.start) ||
        !Number.isInteger(selection.end) ||
        selection.start < 0 ||
        selection.end <= selection.start ||
        selection.end > previewRaw.length
      ) {
        throw validationError(
          'selection',
          '选区超出工具结果范围。',
          'The selection range is outside the tool result preview.',
          { start: selection.start, end: selection.end, length: previewRaw.length },
        )
      }
      selected = previewRaw.slice(selection.start, selection.end)
    } else {
      throw validationError(
        'selection',
        '必须选择非空的结果片段。',
        'Select a non-empty slice of the result preview.',
      )
    }
    if (selected.trim().length === 0) {
      throw validationError('selection', '选区不能为空白。', 'The selection must not be whitespace only.')
    }
    const redacted = redactMcpExcerpt(selected)
    const excerptId = makeId('EX')
    const now = nowIso()
    this.database
      .prepare(
        `INSERT INTO studio_mcp_excerpts(id, cid, call_id, revision, selection_json, preview, created_at)
         VALUES (?, ?, ?, 1, ?, ?, ?)`,
      )
      .run(excerptId, conversationId, callId, JSON.stringify(selection), redacted, now)
    return { excerptId, revision: 1, preview: redacted }
  }
}

/* -------------------------------------------------------------------------- */
/* Routes                                                                     */
/* -------------------------------------------------------------------------- */

export function registerStudioSkillsRoutes(
  app: FastifyInstance,
  services: RelayServices,
  prefix: string,
): void {
  const service = new StudioSkillsService(services.db)

  // Close pooled MCP sessions (including stdio process trees) on app shutdown.
  app.addHook('onClose', async () => {
    await closeMcpSessionPool()
  })

  /* --------------------------------- skills -------------------------------- */

  app.get(`${prefix}/studio/skills`, async (request) => {
    const query = parseStrict(listQuerySchema, request.query)
    return ok(service.listSkills(query))
  })

  app.get(`${prefix}/studio/skills/discover`, async () => ok(service.discoverSkills()))

  app.post(`${prefix}/studio/skills/validate`, async (request) => {
    const body = parseStrict(validateSkillSchema, request.body ?? {})
    return ok(service.validateSkill(body))
  })

  app.post(`${prefix}/studio/skills/install`, async (request, reply) => {
    return withStudioIdempotency(request, reply, services.db, 201, () => {
      const body = parseStrict(installSkillSchema, request.body)
      return service.installSkill(body)
    })
  })

  app.post(`${prefix}/studio/skills`, async (request, reply) => {
    return withStudioIdempotency(request, reply, services.db, 201, () => {
      const body = parseStrict(createSkillSchema, request.body)
      return service.createSkill(body)
    })
  })

  app.get(`${prefix}/studio/skills/:skillId`, async (request) => {
    const { skillId } = request.params as { skillId: string }
    const query = parseStrict(detailQuerySchema, request.query)
    return ok(service.getSkill(skillId, query))
  })

  app.patch(`${prefix}/studio/skills/:skillId`, async (request, reply) => {
    const { skillId } = request.params as { skillId: string }
    return withStudioIdempotency(request, reply, services.db, 200, () => {
      const body = parseStrict(patchSkillSchema, request.body)
      return service.updateSkill(skillId, body)
    })
  })

  app.delete(`${prefix}/studio/skills/:skillId`, async (request, reply) => {
    const { skillId } = request.params as { skillId: string }
    return withStudioIdempotency(request, reply, services.db, 200, () => {
      const query = parseStrict(deleteQuerySchema, request.query)
      const body = parseStrict(deleteBodySchema, request.body ?? {})
      const expectedVersion = body.expectedVersion ?? query.expectedVersion
      return service.deleteSkill(skillId, expectedVersion)
    })
  })

  /* ------------------------------ MCP servers ------------------------------ */

  app.get(`${prefix}/studio/mcp-servers`, async (request) => {
    const query = parseStrict(listQuerySchema, request.query)
    return ok(service.listMcpServers(query))
  })

  app.post(`${prefix}/studio/mcp-servers`, async (request, reply) => {
    return withStudioIdempotency(request, reply, services.db, 201, () => {
      const body = parseStrict(createMcpServerSchema, request.body)
      return service.createMcpServer(body)
    })
  })

  app.get(`${prefix}/studio/mcp-servers/:sid`, async (request) => {
    const { sid } = request.params as { sid: string }
    const query = parseStrict(detailQuerySchema, request.query)
    return ok(service.getMcpServer(sid, query))
  })

  app.patch(`${prefix}/studio/mcp-servers/:sid`, async (request, reply) => {
    const { sid } = request.params as { sid: string }
    return withStudioIdempotency(request, reply, services.db, 200, () => {
      const body = parseStrict(patchMcpServerSchema, request.body)
      return service.updateMcpServer(sid, body)
    })
  })

  app.delete(`${prefix}/studio/mcp-servers/:sid`, async (request, reply) => {
    const { sid } = request.params as { sid: string }
    return withStudioIdempotency(request, reply, services.db, 200, () => {
      const query = parseStrict(deleteQuerySchema, request.query)
      const body = parseStrict(deleteBodySchema, request.body ?? {})
      const expectedVersion = body.expectedVersion ?? query.expectedVersion
      return service.deleteMcpServer(sid, expectedVersion)
    })
  })

  app.post(`${prefix}/studio/mcp-servers/:sid/probe`, async (request, reply) => {
    const { sid } = request.params as { sid: string }
    return withStudioIdempotency(request, reply, services.db, 200, () => {
      const body = parseStrict(expectedVersionSchema, request.body)
      return service.refreshMcpServer(sid, body.expectedVersion)
    })
  })

  app.post(`${prefix}/studio/mcp-servers/:sid/sync`, async (request, reply) => {
    const { sid } = request.params as { sid: string }
    return withStudioIdempotency(request, reply, services.db, 200, () => {
      const body = parseStrict(expectedVersionSchema, request.body)
      return service.refreshMcpServer(sid, body.expectedVersion)
    })
  })

  // Read-only server capabilities, operator-only like probe/sync (POST routes
  // are rejected for agent tokens by the global auth hook). Tool authorization
  // is not required because these routes never invoke a tool.
  app.post(`${prefix}/studio/mcp-servers/:sid/resources/list`, async (request, reply) => {
    const { sid } = request.params as { sid: string }
    return withStudioIdempotency(request, reply, services.db, 200, () => {
      const body = parseStrict(expectedVersionSchema, request.body)
      return service.listMcpResources(sid, body.expectedVersion)
    })
  })

  app.post(`${prefix}/studio/mcp-servers/:sid/resources/read`, async (request, reply) => {
    const { sid } = request.params as { sid: string }
    return withStudioIdempotency(request, reply, services.db, 200, () => {
      const body = parseStrict(mcpResourceReadSchema, request.body)
      return service.readMcpResource(sid, body)
    })
  })

  app.post(`${prefix}/studio/mcp-servers/:sid/prompts/list`, async (request, reply) => {
    const { sid } = request.params as { sid: string }
    return withStudioIdempotency(request, reply, services.db, 200, () => {
      const body = parseStrict(expectedVersionSchema, request.body)
      return service.listMcpPrompts(sid, body.expectedVersion)
    })
  })

  app.post(`${prefix}/studio/mcp-servers/:sid/prompts/get`, async (request, reply) => {
    const { sid } = request.params as { sid: string }
    return withStudioIdempotency(request, reply, services.db, 200, () => {
      const body = parseStrict(mcpPromptGetSchema, request.body)
      return service.getMcpPrompt(sid, body)
    })
  })

  /* ------------------------------- MCP calls ------------------------------- */

  app.post(`${prefix}/studio/conversations/:id/mcp-calls`, async (request, reply) => {
    const { id } = request.params as { id: string }
    return withStudioIdempotency(request, reply, services.db, 202, () => {
      const body = parseStrict(createMcpCallSchema, request.body)
      return service.createMcpCall(id, body)
    })
  })

  app.get(`${prefix}/studio/conversations/:id/mcp-calls/:callId`, async (request) => {
    const { id, callId } = request.params as { id: string; callId: string }
    return ok(service.getMcpCall(id, callId))
  })

  app.post(`${prefix}/studio/conversations/:id/mcp-calls/:callId/excerpts`, async (request, reply) => {
    const { id, callId } = request.params as { id: string; callId: string }
    return withStudioIdempotency(request, reply, services.db, 200, () => {
      const body = parseStrict(createMcpExcerptSchema, request.body)
      return service.createMcpExcerpt(id, callId, body)
    })
  })
}
