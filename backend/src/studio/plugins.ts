import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { RelayDatabase } from '../db.js'
import { ApiError } from '../errors.js'
import { makeId, nowIso, parseJson, sha256 } from '../util.js'
import { ok, parseWith } from '../routes/helpers.js'
import type { RelayServices } from '../routes/types.js'
import { ensureStudioSkillSchema } from './skills.js'
import { withStudioIdempotency } from './http.js'

/* -------------------------------------------------------------------------- */
/* Declarative built-in catalog                                               */
/* -------------------------------------------------------------------------- */

export type PluginCategoryId = 'development' | 'quality' | 'release' | 'docs'

export const PLUGIN_CATEGORIES: ReadonlyArray<{ id: PluginCategoryId; label: string }> = [
  { id: 'development', label: '研发协作' },
  { id: 'quality', label: '测试质量' },
  { id: 'release', label: '发布运维' },
  { id: 'docs', label: '文档写作' },
]

export interface PluginSkillDefinition {
  key: string
  name: string
  description: string
  body: string
}

export interface PluginMcpPresetDefinition {
  /** Stable key inside the plugin; the MCP row itself gets a generated MC-… id. */
  key: string
  name: string
  transport: 'http'
  /** Placeholder URL under the reserved .invalid TLD; the preset is always created disabled. */
  url: string
  description: string
  requiresSetup: true
}

export interface StudioPluginDefinition {
  pluginKey: string
  name: string
  description: string
  category: PluginCategoryId
  tags: string[]
  version: string
  author: string
  icon: string
  permissions: string[]
  skills: PluginSkillDefinition[]
  mcpPresets: PluginMcpPresetDefinition[]
}

/** Human-readable guarantee surfaced by the catalog endpoint and the UI. */
const PLUGIN_EXECUTION_MODE = '只安装声明式资源，不执行任意代码'

/**
 * Curated, deterministic plugin catalog. Entries are static and local: a plugin
 * can only contribute Studio skill prompts and disabled MCP server presets.
 * Nothing here spawns processes, opens network connections or runs third-party
 * code at install/enable time.
 */
export const STUDIO_PLUGIN_CATALOG: ReadonlyArray<StudioPluginDefinition> = [
  {
    pluginKey: 'code-review-suite',
    name: '代码审查专家包',
    description:
      '为日常代码审查准备两套可直接调用的技能：逐块审查差异，以及从输入校验、权限与注入风险入手的轻量安全审查。',
    category: 'development',
    tags: ['代码审查', '安全', '质量'],
    version: '1.0.0',
    author: 'Matrix Studio',
    icon: 'shield',
    permissions: ['skills:install'],
    skills: [
      {
        key: 'diff-review',
        name: '差异审查',
        description: '按正确性、边界与可维护性逐项审查代码差异，并给出可定位的证据。',
        body: [
          '# Diff Review',
          '',
          '1. Restate the change intent and the behavior that must not regress.',
          '2. Walk the diff hunk by hunk; flag correctness, boundary, concurrency, and compatibility risks first.',
          '3. Cite file paths and concrete evidence for every finding, then list smaller suggestions separately.',
          '',
          '请先说明本次改动意图与不能回归的行为，再逐块审查差异；优先指出正确性、边界、并发与兼容性问题，并为每条结论附上文件与证据。',
        ].join('\n'),
      },
      {
        key: 'security-audit',
        name: '安全审查',
        description: '从输入校验、权限边界、密钥管理与注入风险审查改动。',
        body: [
          '# Security Audit',
          '',
          '1. Trace every new input from entry point to sink; check validation, encoding, and authorization.',
          '2. Look for leaked secrets, unsafe defaults, path traversal, SSRF, and injection risks.',
          '3. Rank findings by exploitability and propose the smallest safe remediation.',
          '',
          '请从入口到落点追踪每个新增输入，检查校验、编码与授权；重点排查密钥泄露、不安全默认值、路径穿越、SSRF 与注入风险，并按可利用性排序给出最小修复建议。',
        ].join('\n'),
      },
    ],
    mcpPresets: [],
  },
  {
    pluginKey: 'api-contract-kit',
    name: 'API 契约工具包',
    description:
      '围绕接口设计与契约一致性提供 OpenAPI 评审技能，并附带一个停用的 API 文档 MCP 预设占位配置，补全地址后可手动启用。',
    category: 'development',
    tags: ['API', 'OpenAPI', '契约'],
    version: '1.0.0',
    author: 'Matrix Studio',
    icon: 'braces',
    permissions: ['skills:install', 'mcp:preset'],
    skills: [
      {
        key: 'openapi-review',
        name: 'OpenAPI 契约评审',
        description: '对照 OpenAPI 描述检查请求响应模式、错误码与破坏性变更。',
        body: [
          '# OpenAPI Contract Review',
          '',
          '1. Compare every changed path and schema against the previous contract.',
          '2. Flag breaking changes: removed fields, narrowed enums, new required inputs, changed status codes.',
          '3. Check that error responses use a consistent envelope and list migration notes.',
          '',
          '请逐项对照变更前后的 OpenAPI 契约，标记删除字段、收窄枚举、新增必填项与状态码变化等破坏性变更，并核对错误响应结构与迁移说明。',
        ].join('\n'),
      },
    ],
    mcpPresets: [
      {
        key: 'api-docs',
        name: 'API 文档 MCP 预设',
        transport: 'http',
        url: 'https://mcp.example.invalid/api-docs',
        description: '占位的 HTTP MCP 预设，安装后保持停用；请在 MCP 服务器页补全真实地址与凭据引用后再手动启用。',
        requiresSetup: true,
      },
    ],
  },
  {
    pluginKey: 'test-craft-kit',
    name: '测试设计工具包',
    description:
      '帮助把需求与改动转化为可执行的验证方案：一套技能负责拆解测试计划，另一套专门寻找容易被遗漏的边界与失败路径。',
    category: 'quality',
    tags: ['测试', '边界', '用例'],
    version: '1.0.0',
    author: 'Matrix Studio',
    icon: 'flask',
    permissions: ['skills:install'],
    skills: [
      {
        key: 'test-plan-designer',
        name: '测试计划设计',
        description: '把需求或改动转化为覆盖正常、边界、异常与回归路径的测试计划。',
        body: [
          '# Test Plan Designer',
          '',
          '1. List the behaviors that must hold and the failure modes that must not ship.',
          '2. For each behavior, define happy-path, boundary, permission, and regression checks.',
          '3. Give exact commands or steps and the evidence each check must record.',
          '',
          '请先列出必须成立的行为与不能上线的失败模式，再为每项行为设计正常、边界、权限与回归检查，并写明具体命令或步骤以及需要记录的证据。',
        ].join('\n'),
      },
      {
        key: 'edge-case-finder',
        name: '边界用例发现',
        description: '系统枚举空值、极值、并发、权限与失败恢复等边界场景。',
        body: [
          '# Edge Case Finder',
          '',
          '1. Probe empty, missing, duplicated, oversized, and malformed inputs.',
          '2. Probe ordering, retries, concurrent updates, partial failures, and rollback paths.',
          '3. Present each case with expected behavior and the smallest reproduction.',
          '',
          '请从空值、缺失、重复、超限与格式错误输入开始，继续检查顺序、重试、并发更新、部分失败与回滚路径，并为每个用例给出预期行为与最小复现步骤。',
        ].join('\n'),
      },
    ],
    mcpPresets: [],
  },
  {
    pluginKey: 'release-toolkit',
    name: '发布与变更工具包',
    description:
      '把提交记录、差异与发布流程串起来：自动整理面向用户的变更日志，并生成覆盖构建、验证、回滚与通知的发布检查清单。',
    category: 'release',
    tags: ['发布', '变更日志', '回滚'],
    version: '1.0.0',
    author: 'Matrix Studio',
    icon: 'rocket',
    permissions: ['skills:install'],
    skills: [
      {
        key: 'changelog-writer',
        name: '变更日志整理',
        description: '从提交记录和差异中提炼面向用户的分类变更说明。',
        body: [
          '# Changelog Writer',
          '',
          '1. Group changes into highlights, fixes, performance, and upgrade notes.',
          '2. Describe user-visible impact and omit internal-only churn.',
          '3. Call out breaking changes with migration and rollback steps.',
          '',
          '请按亮点、修复、性能与升级事项整理变更，只描述用户可见影响并省略纯内部改动；对破坏性变更写明迁移与回滚步骤。',
        ].join('\n'),
      },
      {
        key: 'release-checklist',
        name: '发布检查清单',
        description: '生成覆盖构建、验证、回滚与通知的发布前检查清单。',
        body: [
          '# Release Checklist',
          '',
          '1. Confirm version, changelog, and migration scripts are reviewed.',
          '2. Verify build, type checks, targeted tests, and smoke checks with recorded results.',
          '3. Prepare rollback trigger, owner, and announcement before shipping.',
          '',
          '请在发布前确认版本号、变更日志与迁移脚本已评审，记录构建、类型检查、定向测试与冒烟结果，并提前准备回滚触发条件、负责人与通知口径。',
        ].join('\n'),
      },
    ],
    mcpPresets: [],
  },
  {
    pluginKey: 'incident-response-kit',
    name: '故障响应工具包',
    description:
      '面向线上故障的两套技能：先按影响面、时间线与最近变更快速收敛假设，再整理无责复盘；附带一个停用的指标查询 MCP 预设占位配置。',
    category: 'release',
    tags: ['故障', '复盘', '应急'],
    version: '1.0.0',
    author: 'Matrix Studio',
    icon: 'siren',
    permissions: ['skills:install', 'mcp:preset'],
    skills: [
      {
        key: 'incident-triage',
        name: '故障初筛',
        description: '按影响面、时间线与最近变更快速收敛故障假设并列出验证动作。',
        body: [
          '# Incident Triage',
          '',
          '1. State user impact, start time, and blast radius in one paragraph.',
          '2. Build a timeline from symptoms, alerts, deploys, and configuration changes.',
          '3. Rank hypotheses and name the quickest read-only check for each.',
          '',
          '请先用一段话说明用户影响、开始时间与影响范围，再根据症状、告警、发布与配置变更排出时间线，最后按可能性列出假设以及最快的只读验证动作。',
        ].join('\n'),
      },
      {
        key: 'postmortem-writer',
        name: '故障复盘撰写',
        description: '整理无责复盘：时间线、根因、影响、处置与可跟踪的改进项。',
        body: [
          '# Blameless Postmortem',
          '',
          '1. Summarize impact, duration, detection, and response timeline with evidence.',
          '2. Separate contributing factors from the trigger and avoid blaming individuals.',
          '3. List follow-up actions with owner, due date, and verification method.',
          '',
          '请基于证据总结影响、持续时间、发现与响应时间线，区分触发因素与促成因素并保持对事不对人，最后列出带负责人、截止时间与验证方式的改进项。',
        ].join('\n'),
      },
    ],
    mcpPresets: [
      {
        key: 'metrics-bridge',
        name: '指标查询 MCP 预设',
        transport: 'http',
        url: 'https://mcp.example.invalid/metrics-bridge',
        description: '占位的 HTTP MCP 预设，安装后保持停用；请在 MCP 服务器页补全真实地址与凭据引用后再手动启用。',
        requiresSetup: true,
      },
    ],
  },
  {
    pluginKey: 'docs-studio-pack',
    name: '技术文档写作包',
    description:
      '让项目说明与架构决策保持一致：一套技能根据仓库结构与使用方式撰写 README，另一套把技术取舍整理为可追溯的 ADR。',
    category: 'docs',
    tags: ['文档', 'README', 'ADR'],
    version: '1.0.0',
    author: 'Matrix Studio',
    icon: 'book',
    permissions: ['skills:install'],
    skills: [
      {
        key: 'readme-writer',
        name: 'README 撰写',
        description: '根据仓库结构与使用方式生成清晰、可验证的 README 草稿。',
        body: [
          '# README Writer',
          '',
          '1. Read package scripts and entry points before writing usage steps.',
          '2. Cover purpose, quick start, configuration, and verification commands.',
          '3. Mark anything unverified as TODO instead of inventing behavior.',
          '',
          '请先阅读包脚本与入口文件再编写使用步骤，覆盖用途、快速开始、配置说明与验证命令；无法核实的细节请标记为待确认，不要编造行为。',
        ].join('\n'),
      },
      {
        key: 'adr-writer',
        name: '架构决策记录',
        description: '把技术决策的背景、选项、取舍与后果整理为 ADR。',
        body: [
          '# Architecture Decision Record',
          '',
          '1. State the context, constraints, and decision drivers.',
          '2. Compare considered options with pros, cons, and risks.',
          '3. Record the decision, consequences, and how it will be revisited.',
          '',
          '请说明背景、约束与决策驱动因素，对比备选方案的优缺点与风险，记录最终决策、带来的后果以及未来重新评估的条件。',
        ].join('\n'),
      },
    ],
    mcpPresets: [],
  },
]

/* -------------------------------------------------------------------------- */
/* Schema                                                                     */
/* -------------------------------------------------------------------------- */

export function ensureStudioPluginSchema(db: RelayDatabase): void {
  // Plugins write into studio_skills / studio_mcp_servers, so make sure both
  // tables (and the built-in skill rows) exist even when this module is used
  // without registering the skills routes first.
  ensureStudioSkillSchema(db)
  db.exec(`
CREATE TABLE IF NOT EXISTS studio_plugins (
  id TEXT PRIMARY KEY,
  plugin_key TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  version TEXT NOT NULL,
  description TEXT NOT NULL,
  category TEXT NOT NULL,
  manifest_json TEXT NOT NULL DEFAULT '{}',
  enabled INTEGER NOT NULL DEFAULT 1,
  revision INTEGER NOT NULL DEFAULT 1,
  installed_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_studio_plugins_installed ON studio_plugins(installed_at, id);

CREATE TABLE IF NOT EXISTS studio_plugin_resources (
  id TEXT PRIMARY KEY,
  plugin_id TEXT NOT NULL REFERENCES studio_plugins(id) ON DELETE CASCADE,
  resource_type TEXT NOT NULL CHECK (resource_type IN ('skill','mcp_server')),
  resource_id TEXT NOT NULL,
  resource_key TEXT NOT NULL,
  resource_name TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (resource_type, resource_id),
  UNIQUE (plugin_id, resource_type, resource_key)
);
CREATE INDEX IF NOT EXISTS idx_studio_plugin_resources_plugin ON studio_plugin_resources(plugin_id, resource_type);
`)
}

/* -------------------------------------------------------------------------- */
/* Row types & helpers                                                        */
/* -------------------------------------------------------------------------- */

interface StudioPluginRow {
  id: string
  plugin_key: string
  name: string
  version: string
  description: string
  category: string
  manifest_json: string
  enabled: number
  revision: number
  installed_at: string
  updated_at: string
}

type PluginResourceType = 'skill' | 'mcp_server'

interface StudioPluginResourceRow {
  id: string
  plugin_id: string
  resource_type: PluginResourceType
  resource_id: string
  resource_key: string
  resource_name: string
  fingerprint: string
  created_at: string
  updated_at: string
}

interface PluginSkillRow {
  id: string
  version: number
  key: string
  name: string
  description: string
  body: string
  origin: string
  enabled: number
  metadata_json: string
  updated_at: string
}

interface PluginMcpRow {
  id: string
  version: number
  name: string
  transport: 'stdio' | 'http'
  command: string | null
  args_json: string
  url: string | null
  credential_ref: string | null
  enabled: number
  updated_at: string
}

export type PluginResourceStatus = 'active' | 'disabled' | 'modified' | 'missing'

interface PublicSkillCapability {
  key: string
  name: string
  description: string
}

interface PublicMcpPresetCapability {
  key: string
  name: string
  transport: 'http'
  url: string
  description: string
  requiresSetup: true
}

export interface PluginContributionSummary {
  kind: string
  name: string
  detail?: string
}

export interface ExternalPluginSource {
  kind: 'orca'
  pluginId: string | null
  publisher: string | null
  execution: string | null
  sourcePath: string
  manifestVersion: number | null
  importedAt: string
}

interface PluginManifest {
  schemaVersion: 1
  pluginKey: string
  version: string
  tags: string[]
  author: string
  icon: string
  permissions: string[]
  capabilities: {
    skills: PublicSkillCapability[]
    mcpPresets: PublicMcpPresetCapability[]
  }
  source?: 'catalog' | 'orca'
  external?: ExternalPluginSource
  contributions?: PluginContributionSummary[]
}

export interface ImportExternalPluginInput {
  pluginKey: string
  name: string
  version: string
  description: string
  category: PluginCategoryId
  author: string
  tags?: string[]
  permissions?: string[]
  external: Omit<ExternalPluginSource, 'kind' | 'importedAt'>
  contributions?: PluginContributionSummary[]
  mcpServers?: Array<{
    name: string
    transport: 'stdio' | 'http'
    command?: string | null
    args?: string[]
    url?: string | null
  }>
}

const PLUGIN_KEY_RE = /^[a-z][a-z0-9-]{0,63}$/
const PLUGIN_DEFAULT_ICON = 'package'
const PLUGIN_DEFAULT_AUTHOR = 'Matrix Studio'

function categoryLabelOf(category: string): string {
  return PLUGIN_CATEGORIES.find((entry) => entry.id === category)?.label ?? '其他'
}

function findDefinition(pluginKey: string): StudioPluginDefinition | undefined {
  return STUDIO_PLUGIN_CATALOG.find((entry) => entry.pluginKey === pluginKey)
}

function buildManifest(def: StudioPluginDefinition): PluginManifest {
  return {
    schemaVersion: 1,
    pluginKey: def.pluginKey,
    version: def.version,
    tags: [...def.tags],
    author: def.author,
    icon: def.icon,
    permissions: [...def.permissions],
    source: 'catalog',
    capabilities: {
      skills: def.skills.map((skill) => ({
        key: skill.key,
        name: skill.name,
        description: skill.description,
      })),
      mcpPresets: def.mcpPresets.map((preset) => ({
        key: preset.key,
        name: preset.name,
        transport: preset.transport,
        url: preset.url,
        description: preset.description,
        requiresSetup: true,
      })),
    },
  }
}

function parseManifest(raw: string): PluginManifest {
  const parsed = parseJson<Partial<PluginManifest> | null>(raw, null)
  const skills = Array.isArray(parsed?.capabilities?.skills)
    ? parsed.capabilities.skills
        .filter((item): item is PublicSkillCapability => Boolean(item) && typeof item.key === 'string')
        .map((item) => ({
          key: String(item.key),
          name: String(item.name ?? item.key),
          description: String(item.description ?? ''),
        }))
    : []
  const mcpPresets = Array.isArray(parsed?.capabilities?.mcpPresets)
    ? parsed.capabilities.mcpPresets
        .filter((item): item is PublicMcpPresetCapability => Boolean(item) && typeof item.key === 'string')
        .map((item) => ({
          key: String(item.key),
          name: String(item.name ?? item.key),
          transport: 'http' as const,
          url: String(item.url ?? ''),
          description: String(item.description ?? ''),
          requiresSetup: true as const,
        }))
    : []
  const source: 'catalog' | 'orca' = parsed?.source === 'orca' ? 'orca' : 'catalog'
  let external: ExternalPluginSource | undefined
  const rawExternal = parsed?.external
  if (
    source === 'orca' &&
    rawExternal &&
    typeof rawExternal === 'object' &&
    rawExternal.kind === 'orca'
  ) {
    external = {
      kind: 'orca',
      pluginId: typeof rawExternal.pluginId === 'string' ? rawExternal.pluginId : null,
      publisher: typeof rawExternal.publisher === 'string' ? rawExternal.publisher : null,
      execution: typeof rawExternal.execution === 'string' ? rawExternal.execution : null,
      sourcePath: typeof rawExternal.sourcePath === 'string' ? rawExternal.sourcePath : '',
      manifestVersion:
        typeof rawExternal.manifestVersion === 'number' && Number.isFinite(rawExternal.manifestVersion)
          ? Math.trunc(rawExternal.manifestVersion)
          : null,
      importedAt: typeof rawExternal.importedAt === 'string' ? rawExternal.importedAt : '',
    }
  }
  const contributions = Array.isArray(parsed?.contributions)
    ? parsed.contributions
        .filter(
          (item): item is PluginContributionSummary =>
            Boolean(item) &&
            typeof item === 'object' &&
            typeof (item as PluginContributionSummary).kind === 'string' &&
            typeof (item as PluginContributionSummary).name === 'string',
        )
        .slice(0, 64)
        .map((item) => ({
          kind: String(item.kind).slice(0, 40),
          name: String(item.name).slice(0, 160),
          ...(typeof item.detail === 'string' && item.detail
            ? { detail: item.detail.slice(0, 160) }
            : {}),
        }))
    : []
  return {
    schemaVersion: 1,
    pluginKey: String(parsed?.pluginKey ?? ''),
    version: String(parsed?.version ?? ''),
    tags: Array.isArray(parsed?.tags) ? parsed.tags.filter((tag): tag is string => typeof tag === 'string') : [],
    author: typeof parsed?.author === 'string' ? parsed.author : PLUGIN_DEFAULT_AUTHOR,
    icon: typeof parsed?.icon === 'string' && parsed.icon ? parsed.icon : PLUGIN_DEFAULT_ICON,
    permissions: Array.isArray(parsed?.permissions)
      ? parsed.permissions.filter((item): item is string => typeof item === 'string')
      : [],
    capabilities: { skills, mcpPresets },
    source,
    ...(external ? { external } : {}),
    ...(contributions.length > 0 ? { contributions } : {}),
  }
}

function skillFingerprint(skill: { key: string; name: string; description: string; body: string }): string {
  return sha256(JSON.stringify(['skill', skill.key, skill.name, skill.description, skill.body]))
}

function mcpFingerprint(server: {
  name: string
  transport: string
  command: string | null
  args: string[]
  url: string | null
  credentialRef: string | null
}): string {
  return sha256(
    JSON.stringify([
      'mcp_server',
      server.name,
      server.transport,
      server.command ?? null,
      server.args,
      server.url ?? null,
      server.credentialRef ?? null,
    ]),
  )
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
  pluginId: string,
  expectedVersion: number,
  currentRevision: number,
): ApiError {
  return new ApiError(
    409,
    'VERSION_CONFLICT',
    `插件 ${pluginId} 修订已变化（当前修订 ${currentRevision}）。`,
    `Plugin ${pluginId} has changed (current revision ${currentRevision}).`,
    { id: pluginId, expectedVersion, currentVersion: currentRevision, currentRevision },
  )
}

const installPluginSchema = z
  .object({
    pluginKey: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .regex(PLUGIN_KEY_RE, 'pluginKey must match ^[a-z][a-z0-9-]{0,63}$'),
  })
  .strict()

const patchPluginSchema = z
  .object({
    expectedVersion: z.coerce.number().int().positive(),
    enabled: z.boolean(),
  })
  .strict()

const deletePluginBodySchema = z
  .object({
    expectedVersion: z.coerce.number().int().positive().optional(),
  })
  .strict()

const deletePluginQuerySchema = z
  .object({
    expectedVersion: z.coerce.number().int().positive().optional(),
  })
  .strict()

/* -------------------------------------------------------------------------- */
/* Service input types                                                        */
/* -------------------------------------------------------------------------- */

export interface UpdatePluginInput {
  expectedVersion: number
  enabled: boolean
}

export interface PluginResourceView {
  type: PluginResourceType
  id: string
  key: string
  name: string
  status: PluginResourceStatus
  enabled: boolean
  version: number | null
}

export interface RemovedPluginResource {
  type: PluginResourceType
  id: string
  key: string
  name: string
}

export interface PreservedPluginResource extends RemovedPluginResource {
  reason: 'modified'
}

/* -------------------------------------------------------------------------- */
/* Service                                                                    */
/* -------------------------------------------------------------------------- */

type StudioPluginsServiceSource = RelayDatabase | { db: RelayDatabase }

export class StudioPluginsService {
  private readonly database: RelayDatabase

  constructor(source: StudioPluginsServiceSource) {
    const candidate = source as Partial<RelayDatabase> & { db?: RelayDatabase }
    this.database =
      typeof candidate.prepare === 'function' ? (source as RelayDatabase) : (candidate.db as RelayDatabase)
    if (!this.database) throw new Error('StudioPluginsService requires a database.')
    ensureStudioPluginSchema(this.database)
  }

  get db(): RelayDatabase {
    return this.database
  }

  /* ------------------------------ lookups -------------------------------- */

  private findPluginRow(pluginId: string): StudioPluginRow | undefined {
    return this.database
      .prepare('SELECT * FROM studio_plugins WHERE id = ?')
      .get(pluginId) as unknown as StudioPluginRow | undefined
  }

  private requirePluginRow(pluginId: string): StudioPluginRow {
    const row = this.findPluginRow(pluginId)
    if (!row) {
      throw new ApiError(
        404,
        'RESOURCE_NOT_FOUND',
        `插件 ${pluginId} 未安装或不存在。`,
        `Plugin ${pluginId} is not installed or was not found.`,
        { id: pluginId },
      )
    }
    return row
  }

  private findPluginRowByKey(pluginKey: string): StudioPluginRow | undefined {
    return this.database
      .prepare('SELECT * FROM studio_plugins WHERE plugin_key = ?')
      .get(pluginKey) as unknown as StudioPluginRow | undefined
  }

  private findSkillRow(skillId: string): PluginSkillRow | undefined {
    return this.database
      .prepare('SELECT * FROM studio_skills WHERE id = ?')
      .get(skillId) as unknown as PluginSkillRow | undefined
  }

  private findMcpRow(serverId: string): PluginMcpRow | undefined {
    return this.database
      .prepare('SELECT * FROM studio_mcp_servers WHERE id = ?')
      .get(serverId) as unknown as PluginMcpRow | undefined
  }

  private resourceLinks(pluginId: string): StudioPluginResourceRow[] {
    return this.database
      .prepare(
        `SELECT * FROM studio_plugin_resources
         WHERE plugin_id = ?
         ORDER BY CASE resource_type WHEN 'skill' THEN 0 ELSE 1 END, resource_key ASC`,
      )
      .all(pluginId) as unknown as StudioPluginResourceRow[]
  }

  private mapResource(link: StudioPluginResourceRow): PluginResourceView {
    if (link.resource_type === 'skill') {
      const row = this.findSkillRow(link.resource_id)
      if (!row) {
        return {
          type: 'skill',
          id: link.resource_id,
          key: link.resource_key,
          name: link.resource_name,
          status: 'missing',
          enabled: false,
          version: null,
        }
      }
      const enabled = Number(row.enabled) === 1
      const modified =
        skillFingerprint({
          key: row.key,
          name: row.name,
          description: row.description,
          body: row.body,
        }) !== link.fingerprint
      return {
        type: 'skill',
        id: row.id,
        key: row.key,
        name: row.name,
        status: modified ? 'modified' : enabled ? 'active' : 'disabled',
        enabled,
        version: Number(row.version),
      }
    }
    const row = this.findMcpRow(link.resource_id)
    if (!row) {
      return {
        type: 'mcp_server',
        id: link.resource_id,
        key: link.resource_key,
        name: link.resource_name,
        status: 'missing',
        enabled: false,
        version: null,
      }
    }
    const enabled = Number(row.enabled) === 1
    const modified =
      mcpFingerprint({
        name: row.name,
        transport: row.transport,
        command: row.command ?? null,
        args: parseJson<string[]>(row.args_json, []),
        url: row.url ?? null,
        credentialRef: row.credential_ref ?? null,
      }) !== link.fingerprint
    return {
      type: 'mcp_server',
      id: row.id,
      key: link.resource_key,
      name: row.name,
      status: modified ? 'modified' : enabled ? 'active' : 'disabled',
      enabled,
      version: Number(row.version),
    }
  }

  private mapInstalled(row: StudioPluginRow) {
    const manifest = parseManifest(row.manifest_json)
    const def = findDefinition(row.plugin_key)
    const latestVersion = def?.version ?? row.version
    return {
      id: row.id,
      pluginKey: row.plugin_key,
      name: row.name,
      description: row.description,
      category: row.category,
      categoryLabel: categoryLabelOf(row.category),
      tags: manifest.tags,
      version: row.version,
      author: manifest.author,
      icon: manifest.icon,
      permissions: manifest.permissions,
      capabilities: manifest.capabilities,
      skillCount: manifest.capabilities.skills.length,
      mcpPresetCount: manifest.capabilities.mcpPresets.length,
      source: manifest.source ?? 'catalog',
      external: manifest.external ?? null,
      contributions: manifest.contributions ?? [],
      enabled: Number(row.enabled) === 1,
      revision: Number(row.revision),
      installedAt: row.installed_at,
      updatedAt: row.updated_at,
      installedVersion: row.version,
      latestVersion,
      updateAvailable: latestVersion !== row.version,
      resources: this.resourceLinks(row.id).map((link) => this.mapResource(link)),
    }
  }

  /* ------------------------------- queries -------------------------------- */

  catalog() {
    const catalogItems = STUDIO_PLUGIN_CATALOG.map((def) => {
      const installedRow = this.findPluginRowByKey(def.pluginKey)
      const installedState = installedRow ? this.mapInstalled(installedRow) : null
      return {
        pluginKey: def.pluginKey,
        name: def.name,
        description: def.description,
        category: def.category,
        categoryLabel: categoryLabelOf(def.category),
        tags: [...def.tags],
        version: def.version,
        author: def.author,
        icon: def.icon,
        permissions: [...def.permissions],
        capabilities: buildManifest(def).capabilities,
        skillCount: def.skills.length,
        mcpPresetCount: def.mcpPresets.length,
        installed: Boolean(installedState),
        enabled: installedState ? installedState.enabled : null,
        installedState,
        source: 'catalog' as const,
        external: null,
        contributions: [] as PluginContributionSummary[],
      }
    })
    const catalogKeys = new Set(STUDIO_PLUGIN_CATALOG.map((def) => def.pluginKey))
    const externalRows = (
      this.database
        .prepare('SELECT * FROM studio_plugins ORDER BY installed_at ASC, id ASC')
        .all() as unknown as StudioPluginRow[]
    ).filter((row) => !catalogKeys.has(row.plugin_key))
    const externalItems = externalRows.map((row) => {
      const installedState = this.mapInstalled(row)
      const manifest = parseManifest(row.manifest_json)
      const isOrca = manifest.source === 'orca'
      const placeholderCount = installedState.resources.filter(
        (resource) => resource.type === 'mcp_server',
      ).length
      return {
        pluginKey: row.plugin_key,
        name: row.name,
        description: isOrca
          ? `[Orca 导入 · 仅元数据参考，不执行插件代码] ${row.description}${placeholderCount > 0 ? `（含 ${placeholderCount} 个停用的 MCP 占位服务器）` : ''}`
          : row.description,
        category: row.category,
        categoryLabel: categoryLabelOf(row.category),
        tags: manifest.tags,
        version: row.version,
        author: manifest.author,
        icon: manifest.icon,
        permissions: manifest.permissions,
        capabilities: manifest.capabilities,
        skillCount: 0,
        mcpPresetCount: placeholderCount,
        installed: true,
        enabled: Number(row.enabled) === 1,
        installedState,
        source: manifest.source ?? 'catalog',
        external: manifest.external ?? null,
        contributions: manifest.contributions ?? [],
      }
    })
    const items = [...catalogItems, ...externalItems]
    return {
      items,
      categories: [{ id: 'all', label: '全部' }, ...PLUGIN_CATEGORIES.map((entry) => ({ ...entry }))],
      total: items.length,
      installedCount: items.filter((item) => item.installed).length,
      mode: 'declarative-local' as const,
      execution: PLUGIN_EXECUTION_MODE,
    }
  }

  listInstalled() {
    const rows = this.database
      .prepare('SELECT * FROM studio_plugins ORDER BY installed_at ASC, id ASC')
      .all() as unknown as StudioPluginRow[]
    return { items: rows.map((row) => this.mapInstalled(row)) }
  }

  /* ------------------------------- install -------------------------------- */

  installPlugin(pluginKey: string) {
    const key = pluginKey.trim()
    const def = findDefinition(key)
    if (!def) {
      throw new ApiError(
        404,
        'RESOURCE_NOT_FOUND',
        `插件 ${key} 不在本地插件目录中。`,
        `Plugin ${key} was not found in the local plugin catalog.`,
        { pluginKey: key },
      )
    }
    const existing = this.findPluginRowByKey(def.pluginKey)
    if (existing) {
      throw new ApiError(
        409,
        'RESOURCE_IN_USE',
        `插件「${def.name}」已安装（当前版本 ${existing.version}，目录版本 ${def.version}）。`,
        `Plugin "${def.name}" is already installed (installed version ${existing.version}, catalog version ${def.version}).`,
        {
          pluginKey: def.pluginKey,
          installedId: existing.id,
          installedVersion: existing.version,
          catalogVersion: def.version,
          currentRevision: Number(existing.revision),
          reason: 'already_installed',
          versionConflict: existing.version !== def.version,
        },
      )
    }

    const skillKeys = def.skills.map((skill) => skill.key)
    const conflicts: Array<{ type: 'skill'; key: string }> = []
    if (skillKeys.length > 0) {
      const placeholders = skillKeys.map(() => '?').join(', ')
      const rows = this.database
        .prepare(`SELECT key FROM studio_skills WHERE key IN (${placeholders})`)
        .all(...skillKeys) as Array<{ key: string }>
      for (const row of rows) conflicts.push({ type: 'skill', key: row.key })
    }
    if (conflicts.length > 0) {
      throw new ApiError(
        409,
        'SKILL_KEY_CONFLICT',
        `插件「${def.name}」携带的技能命令名已被占用：${conflicts.map((item) => item.key).join(', ')}。`,
        `Skill keys bundled with plugin "${def.name}" are already in use: ${conflicts.map((item) => item.key).join(', ')}.`,
        { pluginKey: def.pluginKey, conflicts },
      )
    }

    const pluginId = makeId('PLG')
    const now = nowIso()
    const manifest = buildManifest(def)
    const mcpFullName = (preset: PluginMcpPresetDefinition) => `${def.name} · ${preset.name}`

    this.database.transaction(() => {
      this.database
        .prepare(
          `INSERT INTO studio_plugins(
            id, plugin_key, name, version, description, category, manifest_json,
            enabled, revision, installed_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?)`,
        )
        .run(
          pluginId,
          def.pluginKey,
          def.name,
          def.version,
          def.description,
          def.category,
          JSON.stringify(manifest),
          now,
          now,
        )

      for (const skill of def.skills) {
        const skillId = makeId('SK')
        const metadata = {
          pluginKey: def.pluginKey,
          pluginVersion: def.version,
          resourceKey: skill.key,
        }
        this.database
          .prepare(
            `INSERT INTO studio_skills(
              id, version, key, name, description, body, origin, enabled,
              project_id, target_json, metadata_json, created_at, updated_at
            ) VALUES (?, 1, ?, ?, ?, ?, 'import', 1, NULL, NULL, ?, ?, ?)`,
          )
          .run(
            skillId,
            skill.key,
            skill.name,
            skill.description,
            skill.body,
            JSON.stringify(metadata),
            now,
            now,
          )
        this.database
          .prepare(
            `INSERT INTO studio_plugin_resources(
              id, plugin_id, resource_type, resource_id, resource_key, resource_name,
              fingerprint, created_at, updated_at
            ) VALUES (?, ?, 'skill', ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            makeId('PLR'),
            pluginId,
            skillId,
            skill.key,
            skill.name,
            skillFingerprint(skill),
            now,
            now,
          )
      }

      for (const preset of def.mcpPresets) {
        // MCP presets are declarative placeholders: always created disabled so
        // installing/enabling a plugin never connects, spawns or probes.
        const serverId = makeId('MC')
        const name = mcpFullName(preset)
        this.database
          .prepare(
            `INSERT INTO studio_mcp_servers(
              id, version, name, transport, command, args_json, url, credential_ref,
              enabled, connection_revision, tools_revision, tools_json,
              project_id, target_json, created_at, updated_at, disabled_at
            ) VALUES (?, 1, ?, ?, NULL, '[]', ?, NULL, 0, 1, 0, '[]', NULL, NULL, ?, ?, ?)`,
          )
          .run(serverId, name, preset.transport, preset.url, now, now, now)
        this.database
          .prepare(
            `INSERT INTO studio_plugin_resources(
              id, plugin_id, resource_type, resource_id, resource_key, resource_name,
              fingerprint, created_at, updated_at
            ) VALUES (?, ?, 'mcp_server', ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            makeId('PLR'),
            pluginId,
            serverId,
            preset.key,
            name,
            mcpFingerprint({
              name,
              transport: preset.transport,
              command: null,
              args: [],
              url: preset.url,
              credentialRef: null,
            }),
            now,
            now,
          )
      }
    })

    return { item: this.mapInstalled(this.requirePluginRow(pluginId)) }
  }

  /* ------------------------- external Orca import ------------------------- */

  importExternalPlugin(input: ImportExternalPluginInput): { item: ReturnType<StudioPluginsService['mapInstalled']> } {
    const pluginKey = input.pluginKey.trim().slice(0, 80)
    if (!pluginKey) {
      throw new ApiError(400, 'VALIDATION_ERROR', '插件标识不能为空。', 'Plugin key is required.')
    }
    const existing = this.findPluginRowByKey(pluginKey)
    if (existing) {
      throw new ApiError(
        409,
        'RESOURCE_IN_USE',
        `插件「${existing.name}」已存在（${existing.plugin_key}）。`,
        `Plugin "${existing.name}" already exists (${existing.plugin_key}).`,
        {
          pluginKey,
          installedId: existing.id,
          existingPluginId: existing.id,
          existingPluginName: existing.name,
          reason: 'already_installed',
          currentRevision: Number(existing.revision),
        },
      )
    }
    const servers = (input.mcpServers ?? []).slice(0, 16).map((server, index) => {
      const name = server.name.trim().slice(0, 100) || `MCP ${index + 1}`
      const transport = server.transport === 'http' ? 'http' : 'stdio'
      if (transport === 'http') {
        const url = typeof server.url === 'string' ? server.url.trim() : ''
        let valid = false
        try {
          const parsed = new URL(url)
          valid = parsed.protocol === 'http:' || parsed.protocol === 'https:'
        } catch {
          valid = false
        }
        if (!valid) {
          throw new ApiError(
            400,
            'VALIDATION_ERROR',
            `MCP 服务器 ${name} 缺少有效的 HTTP(S) 地址。`,
            `MCP server ${name} is missing a valid HTTP(S) URL.`,
            { server: name },
          )
        }
        return {
          name,
          transport: 'http' as const,
          command: null,
          args: [] as string[],
          url,
        }
      }
      const command = typeof server.command === 'string' ? server.command.trim() : ''
      if (!command) {
        throw new ApiError(
          400,
          'VALIDATION_ERROR',
          `MCP 服务器 ${name} 缺少启动命令。`,
          `MCP server ${name} is missing its stdio command.`,
          { server: name },
        )
      }
      const args = (server.args ?? []).filter(
        (value): value is string => typeof value === 'string',
      )
      return {
        name,
        transport: 'stdio' as const,
        command,
        args,
        url: null,
      }
    })
    const pluginId = makeId('PLG')
    const now = nowIso()
    const manifest: PluginManifest = {
      schemaVersion: 1,
      pluginKey,
      version: input.version.trim().slice(0, 40) || '0.0.0',
      tags: (input.tags ?? []).slice(0, 12).map((tag) => tag.trim().slice(0, 40)).filter(Boolean),
      author: input.author.trim().slice(0, 80) || PLUGIN_DEFAULT_AUTHOR,
      icon: 'package',
      permissions: (input.permissions ?? []).slice(0, 32).map((item) => item.trim().slice(0, 120)).filter(Boolean),
      capabilities: { skills: [], mcpPresets: [] },
      source: 'orca',
      external: {
        kind: 'orca',
        ...input.external,
        importedAt: now,
      },
      contributions: (input.contributions ?? []).slice(0, 64).map((item) => ({
        kind: item.kind.slice(0, 40),
        name: item.name.slice(0, 160),
        ...(item.detail ? { detail: item.detail.slice(0, 160) } : {}),
      })),
    }
    this.database.transaction(() => {
      this.database
        .prepare(
          `INSERT INTO studio_plugins(
            id, plugin_key, name, version, description, category, manifest_json,
            enabled, revision, installed_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 1, ?, ?)`,
        )
        .run(
          pluginId,
          pluginKey,
          input.name.trim().slice(0, 120) || pluginKey,
          manifest.version,
          (input.description ?? '').trim().slice(0, 1000),
          input.category,
          JSON.stringify(manifest),
          now,
          now,
        )
      for (const server of servers) {
        const serverId = makeId('MC')
        this.database
          .prepare(
            `INSERT INTO studio_mcp_servers(
              id, version, name, transport, command, args_json, url, credential_ref,
              enabled, connection_revision, tools_revision, tools_json,
              project_id, target_json, created_at, updated_at, disabled_at
            ) VALUES (?, 1, ?, ?, ?, ?, ?, NULL, 0, 1, 0, '[]', NULL, NULL, ?, ?, ?)`,
          )
          .run(
            serverId,
            server.name,
            server.transport,
            server.command,
            JSON.stringify(server.args),
            server.url,
            now,
            now,
            now,
          )
        this.database
          .prepare(
            `INSERT INTO studio_plugin_resources(
              id, plugin_id, resource_type, resource_id, resource_key, resource_name,
              fingerprint, created_at, updated_at
            ) VALUES (?, ?, 'mcp_server', ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            makeId('PLR'),
            pluginId,
            serverId,
            `mcp-${server.name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').slice(0, 60) || 'server'}`,
            server.name,
            mcpFingerprint({
              name: server.name,
              transport: server.transport,
              command: server.command,
              args: server.args,
              url: server.url,
              credentialRef: null,
            }),
            now,
            now,
          )
      }
    })
    return { item: this.mapInstalled(this.requirePluginRow(pluginId)) }
  }

  /* ----------------------------- enable/disable --------------------------- */

  updatePlugin(pluginId: string, body: UpdatePluginInput) {
    const row = this.requirePluginRow(pluginId)
    const expectedVersion = Number(body.expectedVersion)
    if (expectedVersion !== Number(row.revision)) {
      throw versionConflict(pluginId, expectedVersion, Number(row.revision))
    }
    const enabled = body.enabled === true
    const now = nowIso()

    this.database.transaction(() => {
      this.database
        .prepare(
          `UPDATE studio_plugins
           SET enabled = ?, revision = revision + 1, updated_at = ?
           WHERE id = ? AND revision = ?`,
        )
        .run(enabled ? 1 : 0, now, pluginId, expectedVersion)

      for (const link of this.resourceLinks(pluginId)) {
        if (link.resource_type === 'skill') {
          const skill = this.findSkillRow(link.resource_id)
          if (!skill) {
            this.database.prepare('DELETE FROM studio_plugin_resources WHERE id = ?').run(link.id)
            continue
          }
          // Toggling ownership only flips `enabled`; content and fingerprint
          // stay untouched so a user-edited skill is never rewritten.
          this.database
            .prepare(
              `UPDATE studio_skills
               SET enabled = ?, version = version + 1, updated_at = ?
               WHERE id = ?`,
            )
            .run(enabled ? 1 : 0, now, skill.id)
          this.database
            .prepare('UPDATE studio_plugin_resources SET updated_at = ? WHERE id = ?')
            .run(now, link.id)
          continue
        }

        const server = this.findMcpRow(link.resource_id)
        if (!server) {
          this.database.prepare('DELETE FROM studio_plugin_resources WHERE id = ?').run(link.id)
          continue
        }
        if (!enabled && Number(server.enabled) === 1) {
          // Disabling a plugin always forces owned MCP presets off.
          this.database
            .prepare(
              `UPDATE studio_mcp_servers
               SET enabled = 0, version = version + 1, updated_at = ?, disabled_at = COALESCE(disabled_at, ?)
               WHERE id = ?`,
            )
            .run(now, now, server.id)
          this.database
            .prepare('UPDATE studio_plugin_resources SET updated_at = ? WHERE id = ?')
            .run(now, link.id)
        }
        // Re-enabling a plugin never re-enables MCP presets: presets require
        // the operator to complete the placeholder config and enable explicitly.
      }
    })

    return { item: this.mapInstalled(this.requirePluginRow(pluginId)) }
  }

  /* ------------------------------- uninstall ------------------------------ */

  uninstallPlugin(pluginId: string, expectedVersion?: number) {
    const row = this.requirePluginRow(pluginId)
    if (expectedVersion !== undefined && Number(expectedVersion) !== Number(row.revision)) {
      throw versionConflict(pluginId, Number(expectedVersion), Number(row.revision))
    }
    const removedResources: RemovedPluginResource[] = []
    const preservedResources: PreservedPluginResource[] = []
    const now = nowIso()

    this.database.transaction(() => {
      for (const link of this.resourceLinks(pluginId)) {
        if (link.resource_type === 'skill') {
          const skill = this.findSkillRow(link.resource_id)
          if (!skill) continue
          const modified =
            skillFingerprint({
              key: skill.key,
              name: skill.name,
              description: skill.description,
              body: skill.body,
            }) !== link.fingerprint
          if (modified) {
            preservedResources.push({
              type: 'skill',
              id: skill.id,
              key: skill.key,
              name: skill.name,
              reason: 'modified',
            })
            continue
          }
          this.database.prepare('DELETE FROM studio_skills WHERE id = ?').run(skill.id)
          removedResources.push({ type: 'skill', id: skill.id, key: skill.key, name: skill.name })
          continue
        }

        const server = this.findMcpRow(link.resource_id)
        if (!server) continue
        const modified =
          mcpFingerprint({
            name: server.name,
            transport: server.transport,
            command: server.command ?? null,
            args: parseJson<string[]>(server.args_json, []),
            url: server.url ?? null,
            credentialRef: server.credential_ref ?? null,
          }) !== link.fingerprint
        if (modified) {
          preservedResources.push({
            type: 'mcp_server',
            id: server.id,
            key: link.resource_key,
            name: server.name,
            reason: 'modified',
          })
          continue
        }
        this.database.prepare('DELETE FROM studio_mcp_servers WHERE id = ?').run(server.id)
        removedResources.push({
          type: 'mcp_server',
          id: server.id,
          key: link.resource_key,
          name: server.name,
        })
      }

      this.database.prepare('DELETE FROM studio_plugin_resources WHERE plugin_id = ?').run(pluginId)
      this.database
        .prepare('DELETE FROM studio_plugins WHERE id = ? AND revision = ?')
        .run(pluginId, Number(row.revision))
    })

    return {
      removed: true as const,
      pluginId,
      pluginKey: row.plugin_key,
      removedAt: now,
      removedResources,
      preservedResources,
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Routes                                                                     */
/* -------------------------------------------------------------------------- */

export function registerStudioPluginRoutes(
  app: FastifyInstance,
  services: RelayServices,
  prefix: string,
): void {
  const service = new StudioPluginsService(services.db)

  app.get(`${prefix}/studio/plugins/catalog`, async () => ok(service.catalog()))

  app.get(`${prefix}/studio/plugins/installed`, async () => ok(service.listInstalled()))

  app.post(`${prefix}/studio/plugins/install`, async (request, reply) => {
    return withStudioIdempotency(request, reply, services.db, 201, () => {
      const body = parseStrict(installPluginSchema, request.body ?? {})
      return service.installPlugin(body.pluginKey)
    })
  })

  app.patch(`${prefix}/studio/plugins/:pluginId`, async (request, reply) => {
    const { pluginId } = request.params as { pluginId: string }
    return withStudioIdempotency(request, reply, services.db, 200, () => {
      const body = parseStrict(patchPluginSchema, request.body ?? {})
      return service.updatePlugin(pluginId, body)
    })
  })

  app.delete(`${prefix}/studio/plugins/:pluginId`, async (request, reply) => {
    const { pluginId } = request.params as { pluginId: string }
    return withStudioIdempotency(request, reply, services.db, 200, () => {
      const query = parseStrict(deletePluginQuerySchema, request.query ?? {})
      const body = parseStrict(deletePluginBodySchema, request.body ?? {})
      return service.uninstallPlugin(pluginId, body.expectedVersion ?? query.expectedVersion)
    })
  })
}
