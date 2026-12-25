import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { RelayDatabase } from '../db.js'
import type { RuntimeEnvironment } from '../env.js'
import { ApiError, notFound } from '../errors.js'
import { isInside, makeId, nowIso, parseJson } from '../util.js'
import { runCommandCapture } from '../process.js'
import type { StudioEventStore } from './events.js'

export interface AgentRuntimeServiceDeps {
  db: RelayDatabase
  env: RuntimeEnvironment
  events: StudioEventStore
}

export interface AgentCapabilities {
  chatModes: Array<'structured' | 'pty'>
  terminal: boolean
  resume: boolean
  models: boolean
  streaming: boolean
  attachments: boolean
  supportedArgs: string[]
}

export interface AgentRuntimeView {
  agentId: string
  displayName: string
  source: 'builtin' | 'custom'
  installed: boolean
  executablePath: string | null
  version: string | null
  authState: 'ready' | 'needs_login' | 'unknown' | 'error'
  capabilities: AgentCapabilities
  models: string[]
  defaultModel: string | null
  enabled: boolean
  error: { code: string; message: string; exitCode?: number } | null
  remediation: string | null
  detectedAt: string
  updatedAt: string
}

export interface AgentProfileView {
  id: string
  agentId: string
  label: string
  homeMode: 'default' | 'isolated'
  homePath: string | null
  envRefs: string[]
  credentialRef: string | null
  isDefault: boolean
  createdAt: string
  updatedAt: string
}

export interface CustomAdapterView {
  id: string
  agentId: string
  displayName: string
  executable: string
  probeArgs: string[]
  launchArgs: string[]
  modelArgs: string[]
  envRefs: string[]
  capabilities: AgentCapabilities
  createdAt: string
  updatedAt: string
}

export type AgentChatStrategy = 'pty' | 'print'

export type AgentPrintOutputFormat = 'text' | 'claude-json' | 'opencode-json'

export interface AgentPrintTurnSpec {
  outputFormat: AgentPrintOutputFormat
  resumeMode: 'session-id' | 'resume' | 'session' | 'none'
  promptTransport: 'stdin' | 'arg'
  /** Exact stdin payload for this turn when promptTransport is `stdin`. */
  stdin: string | null
  /** External CLI session id to persist/reuse, when the adapter supports it. */
  externalSessionId: string | null
  resumeExternalSession: boolean
}

export interface AgentLaunchSpec {
  agentId: string
  executable: string
  args: string[]
  argv: string[]
  cwd: string
  env: Record<string, string>
  envKeys: string[]
  initialInput?: string
  capabilities: AgentCapabilities
  mode: 'chat' | 'terminal'
  chatStrategy: AgentChatStrategy
  print?: AgentPrintTurnSpec
  model: string | null
  effort: string | null
  isolatedHome: string | null
}

interface RuntimeRow {
  host_id: string
  agent_id: string
  display_name: string
  source: string
  executable_path: string | null
  version: string | null
  auth_state: string
  capabilities_json: string
  models_json: string
  default_model: string | null
  enabled: number | bigint
  error_json: string | null
  detected_at: string
  updated_at: string
}

interface ProfileRow {
  id: string
  agent_id: string
  label: string
  home_mode: string
  home_path: string | null
  env_refs_json: string
  credential_ref: string | null
  is_default: number | bigint
  created_at: string
  updated_at: string
}

interface CustomAdapterRow {
  id: string
  display_name: string
  executable: string
  probe_args_json: string
  launch_args_json: string
  model_args_json: string
  env_refs_json: string
  capabilities_json: string
  created_at: string
  updated_at: string
}

interface StoredErrorMeta {
  installed?: boolean
  remediation?: string | null
  error?: { code: string; message: string; exitCode?: number } | null
  modelsProbedAt?: string
  modelError?: { code: string; message: string; exitCode?: number } | null
}

interface BuiltinPrintDef {
  format: AgentPrintOutputFormat
  resumeMode: AgentPrintTurnSpec['resumeMode']
  promptTransport: AgentPrintTurnSpec['promptTransport']
  modelFlag?: '--model'
  effortFlag?: '--thinking' | '--effort'
}

interface BuiltinDef {
  id: string
  displayName: string
  binaries: string[]
  commandOverrideKey?: 'PI' | 'DSH' | 'OPENCODE'
  probeArgs: string[]
  modelArgs: string[]
  capabilities: AgentCapabilities
  print?: BuiltinPrintDef
  terminalModelFlag?: string
  terminalEffortFlag?: string
}

interface ResolvedAdapter {
  agentId: string
  displayName: string
  source: 'builtin' | 'custom'
  binaries: string[]
  commandOverrideKey?: 'PI' | 'DSH' | 'OPENCODE'
  executable?: string
  probeArgs: string[]
  modelArgs: string[]
  launchArgs: string[]
  envRefs: string[]
  capabilities: AgentCapabilities
  print?: BuiltinPrintDef
  terminalModelFlag?: string
  terminalEffortFlag?: string
  customRowId?: string
}

const BUILTIN_CAPABILITIES: AgentCapabilities = {
  chatModes: ['pty'],
  terminal: true,
  resume: true,
  models: true,
  streaming: true,
  attachments: false,
  supportedArgs: ['--model', '--effort'],
}

const BUILTIN_DEFS: BuiltinDef[] = [
  {
    id: 'pi',
    displayName: 'Pi',
    binaries: ['pi'],
    commandOverrideKey: 'PI',
    probeArgs: ['--version'],
    modelArgs: ['--list-models'],
    capabilities: {
      ...BUILTIN_CAPABILITIES,
      chatModes: ['structured', 'pty'],
      supportedArgs: ['--model', '--thinking'],
    },
    print: {
      format: 'text',
      resumeMode: 'session-id',
      promptTransport: 'stdin',
      modelFlag: '--model',
      effortFlag: '--thinking',
    },
    terminalModelFlag: '--model',
    terminalEffortFlag: '--thinking',
  },
  {
    id: 'dsh',
    displayName: 'DeepSeek Harness',
    binaries: ['dsh', 'dsh-tui'],
    commandOverrideKey: 'DSH',
    probeArgs: ['--version'],
    modelArgs: ['--list-models'],
    capabilities: {
      ...BUILTIN_CAPABILITIES,
      chatModes: ['structured', 'pty'],
      resume: false,
      supportedArgs: [],
    },
    print: { format: 'text', resumeMode: 'none', promptTransport: 'stdin' },
  },
  {
    id: 'opencode',
    displayName: 'OpenCode',
    binaries: ['opencode'],
    commandOverrideKey: 'OPENCODE',
    probeArgs: ['--version'],
    modelArgs: ['--list-models'],
    capabilities: {
      ...BUILTIN_CAPABILITIES,
      chatModes: ['structured', 'pty'],
      supportedArgs: ['--model'],
    },
    print: {
      format: 'opencode-json',
      resumeMode: 'session',
      promptTransport: 'arg',
      modelFlag: '--model',
    },
  },
  {
    id: 'claude',
    displayName: 'Claude Code',
    binaries: ['claude'],
    probeArgs: ['--version'],
    modelArgs: ['--list-models'],
    capabilities: {
      ...BUILTIN_CAPABILITIES,
      chatModes: ['structured', 'pty'],
      supportedArgs: ['--model', '--effort'],
    },
    print: {
      format: 'claude-json',
      resumeMode: 'resume',
      promptTransport: 'stdin',
      modelFlag: '--model',
      effortFlag: '--effort',
    },
    terminalModelFlag: '--model',
    terminalEffortFlag: '--effort',
  },
  {
    id: 'codex',
    displayName: 'Codex',
    binaries: ['codex'],
    probeArgs: ['--version'],
    modelArgs: ['--list-models'],
    capabilities: { ...BUILTIN_CAPABILITIES, chatModes: ['pty'], supportedArgs: ['--model'] },
    terminalModelFlag: '--model',
  },
  {
    id: 'gemini',
    displayName: 'Gemini CLI',
    binaries: ['gemini'],
    probeArgs: ['--version'],
    modelArgs: ['--list-models'],
    capabilities: {
      ...BUILTIN_CAPABILITIES,
      chatModes: ['structured', 'pty'],
      resume: false,
      supportedArgs: ['--model'],
    },
    print: {
      format: 'text',
      resumeMode: 'none',
      promptTransport: 'arg',
      modelFlag: '--model',
    },
    terminalModelFlag: '--model',
  },
]

const BUILTIN_MAP = new Map(BUILTIN_DEFS.map((def) => [def.id, def] as const))

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
const FORBIDDEN_ENV_RE = /^(?:RELAY_|MATRIX_|MCP_|NODE_OPTIONS$|NODE_PATH$|INIT_CWD$|OPERATOR_TOKEN$)/i
const FORBIDDEN_ENV_EXACT = new Set([
  'RELAY_AUTH_TOKEN',
  'MATRIX_AGENT_TOKEN',
  'MATRIX_AGENT_SESSION_ID',
  'OPERATOR_TOKEN',
  'NODE_OPTIONS',
  'NODE_PATH',
  'INIT_CWD',
])

const SUPPORTED_ARG_RE = /^-{1,2}[A-Za-z0-9][A-Za-z0-9-]{0,40}$/
const CREDENTIAL_REF_RE = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,199}$/
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const AUTH_HINT_RE =
  /not logged in|login required|please log in|please run .*login|run .* login|unauthorized|authentication required|invalid api key|no credentials|auth token|未登录|请先登录/i

function validationError(message: string, messageEn: string, details?: unknown): ApiError {
  return new ApiError(400, 'VALIDATION_ERROR', message, messageEn, details)
}

function envInt(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return fallback
  const value = Number.parseInt(raw, 10)
  if (!Number.isFinite(value)) return fallback
  return Math.max(min, Math.min(max, value))
}

function probeTtlMs(): number {
  return envInt('MATRIX_AGENT_PROBE_TTL_MS', 5 * 60_000, 0, 24 * 60 * 60_000)
}

function probeTimeoutMs(): number {
  return envInt('MATRIX_AGENT_PROBE_TIMEOUT_MS', 3000, 25, 30_000)
}

function readStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  return raw.filter((entry): entry is string => typeof entry === 'string')
}

function normalizeStringArray(
  input: unknown,
  field: string,
  options: { maxItems: number; maxLength: number; pattern?: RegExp } = { maxItems: 64, maxLength: 500 },
): string[] {
  if (!Array.isArray(input)) {
    throw validationError(`${field} 必须是字符串数组。`, `${field} must be an array of strings.`, { field })
  }
  if (input.length > options.maxItems) {
    throw validationError(`${field} 最多包含 ${options.maxItems} 项。`, `${field} can contain at most ${options.maxItems} entries.`, {
      field,
    })
  }
  const result: string[] = []
  for (const entry of input) {
    if (typeof entry !== 'string') {
      throw validationError(`${field} 只能包含字符串。`, `${field} must only contain strings.`, { field })
    }
    if (entry.length > options.maxLength) {
      throw validationError(`${field} 单项长度不能超过 ${options.maxLength} 字符。`, `${field} entries cannot exceed ${options.maxLength} characters.`, {
        field,
      })
    }
    if (entry.includes('\0') || entry.includes('\r') || entry.includes('\n')) {
      throw validationError(`${field} 不能包含控制字符。`, `${field} must not contain control characters.`, { field })
    }
    if (options.pattern && !options.pattern.test(entry)) {
      throw validationError(`${field} 包含不合法的参数：${entry}。`, `${field} contains an invalid argument: ${entry}.`, {
        field,
        value: entry,
      })
    }
    result.push(entry)
  }
  return result
}

export function validateEnvRefName(raw: unknown, field = 'envRefs'): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw validationError(`${field} 只能包含环境变量名。`, `${field} must only contain environment variable names.`, {
      field,
    })
  }
  const name = raw.trim()
  if (!ENV_NAME_RE.test(name) || FORBIDDEN_ENV_EXACT.has(name.toUpperCase()) || FORBIDDEN_ENV_RE.test(name)) {
    throw validationError(
      `${field} 中的环境变量名不合法或属于保留名称：${name}。`,
      `${field} contains an invalid or reserved environment variable name: ${name}.`,
      { field, value: name },
    )
  }
  return name
}

function validateEnvRefs(input: unknown, field = 'envRefs'): string[] {
  if (input === undefined) return []
  if (!Array.isArray(input)) {
    throw validationError(`${field} 必须是环境变量名数组。`, `${field} must be an array of environment variable names.`, {
      field,
    })
  }
  if (input.length > 32) {
    throw validationError(`${field} 最多引用 32 个环境变量。`, `${field} can reference at most 32 environment variables.`, {
      field,
    })
  }
  const names: string[] = []
  const seen = new Set<string>()
  for (const entry of input) {
    const name = validateEnvRefName(entry, field)
    const key = name.toUpperCase()
    if (seen.has(key)) continue
    seen.add(key)
    names.push(name)
  }
  return names
}

function validateSupportedArgs(input: unknown): string[] {
  const args = normalizeStringArray(input, 'supportedArgs', {
    maxItems: 32,
    maxLength: 64,
    pattern: SUPPORTED_ARG_RE,
  })
  return Array.from(new Set(args))
}

export function normalizeCapabilities(
  input: unknown,
  defaults: Partial<AgentCapabilities> = {},
  options: { strict?: boolean } = {},
): AgentCapabilities {
  const fallback: AgentCapabilities = {
    chatModes: ['pty'],
    terminal: true,
    resume: false,
    models: false,
    streaming: true,
    attachments: false,
    supportedArgs: [],
    ...defaults,
  }
  if (input === undefined || input === null) return fallback
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw validationError('capabilities 必须是对象。', 'capabilities must be an object.', { field: 'capabilities' })
  }
  const record = input as Record<string, unknown>
  const allowed = new Set([
    'chatModes',
    'terminal',
    'resume',
    'models',
    'streaming',
    'attachments',
    'supportedArgs',
  ])
  if (options.strict) {
    for (const key of Object.keys(record)) {
      if (!allowed.has(key)) {
        throw validationError(`capabilities 包含未知字段：${key}。`, `capabilities contains an unknown field: ${key}.`, {
          field: key,
        })
      }
    }
  }
  const result: AgentCapabilities = { ...fallback }
  if (record.chatModes !== undefined) {
    if (!Array.isArray(record.chatModes)) {
      throw validationError('capabilities.chatModes 必须是数组。', 'capabilities.chatModes must be an array.', {
        field: 'chatModes',
      })
    }
    const modes: Array<'structured' | 'pty'> = []
    for (const mode of record.chatModes) {
      if (mode !== 'structured' && mode !== 'pty') {
        throw validationError(
          'capabilities.chatModes 仅支持 structured / pty。',
          'capabilities.chatModes only supports structured / pty.',
          { field: 'chatModes', value: mode },
        )
      }
      if (!modes.includes(mode)) modes.push(mode)
    }
    result.chatModes = modes.length > 0 ? modes : ['pty']
  }
  for (const key of ['terminal', 'resume', 'models', 'streaming', 'attachments'] as const) {
    if (record[key] !== undefined) {
      if (typeof record[key] !== 'boolean') {
        throw validationError(`capabilities.${key} 必须是布尔值。`, `capabilities.${key} must be a boolean.`, {
          field: key,
        })
      }
      result[key] = record[key] as boolean
    }
  }
  if (record.supportedArgs !== undefined) {
    result.supportedArgs = validateSupportedArgs(record.supportedArgs)
  }
  return result
}

function parseMeta(row: RuntimeRow | undefined): StoredErrorMeta {
  if (!row?.error_json) return {}
  const parsed = parseJson<unknown>(row.error_json, null)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
  const record = parsed as Record<string, unknown>
  const looksLikeMeta =
    'installed' in record || 'remediation' in record || 'modelsProbedAt' in record || 'modelError' in record
  if (!looksLikeMeta && (typeof record.code === 'string' || typeof record.message === 'string')) {
    return { error: { code: String(record.code ?? 'PROBE_FAILED'), message: String(record.message ?? '') } }
  }
  const meta: StoredErrorMeta = {}
  if (typeof record.installed === 'boolean') meta.installed = record.installed
  if (record.remediation === null || typeof record.remediation === 'string') {
    meta.remediation = record.remediation as string | null
  }
  if (record.error === null || (record.error && typeof record.error === 'object')) {
    const error = record.error as Record<string, unknown> | null
    meta.error = error
      ? {
          code: String(error.code ?? 'PROBE_FAILED'),
          message: String(error.message ?? ''),
          ...(typeof error.exitCode === 'number' ? { exitCode: error.exitCode } : {}),
        }
      : null
  }
  if (typeof record.modelsProbedAt === 'string') meta.modelsProbedAt = record.modelsProbedAt
  if (record.modelError === null || (record.modelError && typeof record.modelError === 'object')) {
    const error = record.modelError as Record<string, unknown> | null
    meta.modelError = error
      ? {
          code: String(error.code ?? 'MODEL_LIST_FAILED'),
          message: String(error.message ?? ''),
          ...(typeof error.exitCode === 'number' ? { exitCode: error.exitCode } : {}),
        }
      : null
  }
  return meta
}

function normalizeAuthState(raw: unknown): AgentRuntimeView['authState'] {
  return raw === 'ready' || raw === 'needs_login' || raw === 'error' || raw === 'unknown' ? raw : 'unknown'
}

function firstLine(text: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed) return trimmed.slice(0, 200)
  }
  return null
}

function isPathInside(parent: string, candidate: string): boolean {
  if (process.platform === 'win32') {
    return isInside(parent.toLowerCase(), candidate.toLowerCase())
  }
  return isInside(parent, candidate)
}

function validateExecutablePath(raw: unknown, field = 'executable'): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw validationError(`${field} 必须是非空字符串。`, `${field} must be a non-empty string.`, { field })
  }
  const value = raw.trim()
  if (value.length > 4096 || value.includes('\0')) {
    throw validationError(`${field} 不是有效路径。`, `${field} is not a valid path.`, { field })
  }
  if (!path.isAbsolute(value)) {
    throw validationError(`${field} 必须是绝对路径。`, `${field} must be an absolute path.`, { field, value })
  }
  const normalized = path.normalize(value)
  let stat: fs.Stats
  try {
    stat = fs.statSync(normalized)
  } catch {
    throw validationError(`${field} 指向的文件不存在。`, `${field} does not point to an existing file.`, {
      field,
      value: normalized,
    })
  }
  if (!stat.isFile()) {
    throw validationError(`${field} 必须指向普通文件。`, `${field} must point to a regular file.`, {
      field,
      value: normalized,
    })
  }
  return normalized
}

function validateCredentialRef(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === '') return null
  if (typeof raw !== 'string') {
    throw validationError('credentialRef 必须是字符串引用。', 'credentialRef must be a string reference.', {
      field: 'credentialRef',
    })
  }
  const value = raw.trim()
  if (!value) return null
  if (!CREDENTIAL_REF_RE.test(value)) {
    throw validationError(
      'credentialRef 只能保存凭据引用标识，不能写入明文密钥。',
      'credentialRef may only store a credential reference identifier, never plaintext secrets.',
      { field: 'credentialRef' },
    )
  }
  if (/^(?:sk-|sk_|mst_|ghp_|gho_|xox[baprs]-|AKIA|AIza)/i.test(value)) {
    throw validationError(
      'credentialRef 看起来像明文密钥；请改为环境变量或密钥链引用。',
      'credentialRef looks like a plaintext secret; use an environment or keychain reference instead.',
      { field: 'credentialRef' },
    )
  }
  return value
}

function validateModelOrEffort(raw: unknown, field: 'model' | 'effort'): string | null {
  if (raw === undefined || raw === null) return null
  if (typeof raw !== 'string') {
    throw validationError(`${field} 必须是字符串。`, `${field} must be a string.`, { field })
  }
  const value = raw.trim()
  if (!value) return null
  if (value.length > 200 || /[\0\r\n]/.test(value)) {
    throw validationError(`${field} 格式无效。`, `${field} has an invalid format.`, { field })
  }
  if (field === 'effort' && !['low', 'medium', 'high'].includes(value)) {
    throw validationError('effort 仅支持 low / medium / high。', 'effort only supports low / medium / high.', {
      field,
      value,
    })
  }
  return value
}

function envOverrideKey(agentId: string): string {
  return `MATRIX_AGENT_EXECUTABLE_${agentId.toUpperCase().replace(/[^A-Za-z0-9]/g, '_')}`
}

function validateAbsoluteEnvOverride(name: string, value: string): { executable: string | null; error: StoredErrorMeta['error']; remediation: string | null } {
  const trimmed = value.trim()
  if (!path.isAbsolute(trimmed) || trimmed.includes('\0')) {
    return {
      executable: null,
      error: { code: 'EXECUTABLE_INVALID', message: `环境变量 ${name} 必须是绝对路径。` },
      remediation: `请将 ${name} 设置为已安装 CLI 的绝对可执行文件路径。`,
    }
  }
  const normalized = path.normalize(trimmed)
  try {
    const stat = fs.statSync(normalized)
    if (!stat.isFile()) {
      return {
        executable: null,
        error: { code: 'EXECUTABLE_INVALID', message: `环境变量 ${name} 指向的不是文件。` },
        remediation: `请将 ${name} 设置为普通可执行文件。`,
      }
    }
  } catch {
    return {
      executable: null,
      error: { code: 'EXECUTABLE_MISSING', message: `环境变量 ${name} 指向的文件不存在：${normalized}` },
      remediation: `请安装 CLI 或修正 ${name} 的路径，或取消该环境变量以自动探测 PATH。`,
    }
  }
  try {
    fs.accessSync(normalized, fs.constants.X_OK)
  } catch {
    // On Windows X_OK is effectively F_OK; on POSIX this still lets us report a
    // precise remediation instead of spawning an unusable file.
    if (process.platform !== 'win32') {
      return {
        executable: null,
        error: { code: 'EXECUTABLE_NOT_EXECUTABLE', message: `环境变量 ${name} 指向的文件不可执行：${normalized}` },
        remediation: `请为 ${normalized} 添加可执行权限或修正 ${name}。`,
      }
    }
  }
  return { executable: normalized, error: null, remediation: null }
}

function runtimeCapabilitiesDefaults(_adapter: { modelArgs: string[] }): Partial<AgentCapabilities> {
  return {}
}

function customAdapterRowToView(row: CustomAdapterRow): CustomAdapterView {
  const modelArgs = readStringArray(parseJson<unknown>(row.model_args_json, []))
  const capabilities = normalizeCapabilities(
    parseJson<unknown>(row.capabilities_json, {}),
    runtimeCapabilitiesDefaults({ modelArgs }),
  )
  return {
    id: row.id,
    agentId: `custom:${row.id}`,
    displayName: row.display_name,
    executable: row.executable,
    probeArgs: readStringArray(parseJson<unknown>(row.probe_args_json, [])),
    launchArgs: readStringArray(parseJson<unknown>(row.launch_args_json, [])),
    modelArgs,
    envRefs: readStringArray(parseJson<unknown>(row.env_refs_json, [])),
    capabilities,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function customAdapterRowToResolved(row: CustomAdapterRow): ResolvedAdapter {
  const view = customAdapterRowToView(row)
  return {
    agentId: view.agentId,
    displayName: view.displayName,
    source: 'custom',
    binaries: [],
    executable: view.executable,
    probeArgs: view.probeArgs,
    modelArgs: view.modelArgs,
    launchArgs: view.launchArgs,
    envRefs: view.envRefs,
    capabilities: view.capabilities,
    customRowId: view.id,
  }
}

/** Built-in/custom agent adapter registry, discovery cache and profiles. */
export class AgentRuntimeService {
  private readonly repoRoot: string

  constructor(readonly deps: AgentRuntimeServiceDeps) {
    this.repoRoot = path.resolve(deps.env.backendRoot, '..')
  }

  private get db(): RelayDatabase {
    return this.deps.db
  }

  private readRuntimeRow(agentId: string): RuntimeRow | undefined {
    return this.db
      .prepare("SELECT * FROM studio_agent_runtimes WHERE host_id = 'local' AND agent_id = ?")
      .get(agentId) as RuntimeRow | undefined
  }

  private readProfileRow(id: string): ProfileRow | undefined {
    return this.db.prepare('SELECT * FROM studio_agent_profiles WHERE id = ?').get(id) as ProfileRow | undefined
  }

  private readCustomAdapterRow(id: string): CustomAdapterRow | undefined {
    const normalized = this.normalizeCustomId(id)
    return this.db
      .prepare('SELECT * FROM studio_agent_custom_adapters WHERE id = ?')
      .get(normalized) as CustomAdapterRow | undefined
  }

  private normalizeCustomId(raw: string): string {
    const value = raw.trim()
    return value.toLowerCase().startsWith('custom:') ? value.slice(7) : value
  }

  private listCustomAdapterRows(): CustomAdapterRow[] {
    return this.db
      .prepare('SELECT * FROM studio_agent_custom_adapters ORDER BY created_at ASC, id ASC')
      .all() as unknown as CustomAdapterRow[]
  }

  private builtinToResolved(def: BuiltinDef): ResolvedAdapter {
    return {
      agentId: def.id,
      displayName: def.displayName,
      source: 'builtin',
      binaries: [...def.binaries],
      ...(def.commandOverrideKey ? { commandOverrideKey: def.commandOverrideKey } : {}),
      probeArgs: [...def.probeArgs],
      modelArgs: [...def.modelArgs],
      launchArgs: [],
      envRefs: [],
      capabilities: { ...def.capabilities },
      ...(def.print ? { print: { ...def.print } } : {}),
      ...(def.terminalModelFlag ? { terminalModelFlag: def.terminalModelFlag } : {}),
      ...(def.terminalEffortFlag ? { terminalEffortFlag: def.terminalEffortFlag } : {}),
    }
  }

  private collectAdapters(): ResolvedAdapter[] {
    const adapters: ResolvedAdapter[] = BUILTIN_DEFS.map((def) => this.builtinToResolved(def))
    for (const row of this.listCustomAdapterRows()) adapters.push(customAdapterRowToResolved(row))
    return adapters
  }

  private findAdapter(agentIdRaw: string): ResolvedAdapter | null {
    const raw = String(agentIdRaw ?? '').trim()
    if (!raw) return null
    if (raw.toLowerCase().startsWith('custom:')) {
      const row = this.readCustomAdapterRow(raw)
      return row ? customAdapterRowToResolved(row) : null
    }
    const def = BUILTIN_MAP.get(raw.toLowerCase())
    return def ? this.builtinToResolved(def) : null
  }

  private requireAdapter(agentIdRaw: string): ResolvedAdapter {
    const adapter = this.findAdapter(agentIdRaw)
    if (!adapter) throw notFound('Agent runtime', agentIdRaw)
    return adapter
  }

  private discoveryDirectories(): string[] {
    const dirs: string[] = []
    const rawPath = process.env.PATH ?? process.env.Path ?? ''
    for (const entry of rawPath.split(path.delimiter)) {
      const trimmed = entry.trim().replace(/^"|"$/g, '')
      if (!trimmed || !path.isAbsolute(trimmed)) continue
      dirs.push(path.normalize(trimmed))
    }
    const home = os.homedir()
    const candidates: string[] = []
    if (process.platform === 'win32') {
      const appData = process.env.APPDATA
      const localAppData = process.env.LOCALAPPDATA
      const userProfile = process.env.USERPROFILE ?? home
      if (appData) candidates.push(path.join(appData, 'npm'))
      if (localAppData) candidates.push(path.join(localAppData, 'Programs'))
      candidates.push(path.join(userProfile, '.local', 'bin'))
      candidates.push(path.join(userProfile, '.bun', 'bin'))
      candidates.push(path.join(userProfile, 'scoop', 'shims'))
    } else {
      candidates.push('/usr/local/bin', '/usr/bin', '/bin', '/opt/homebrew/bin')
      candidates.push(path.join(home, '.local', 'bin'))
      candidates.push(path.join(home, '.npm-global', 'bin'))
      candidates.push(path.join(home, '.bun', 'bin'))
    }
    dirs.push(...candidates)
    const seen = new Set<string>()
    const result: string[] = []
    for (const dir of dirs) {
      const normalized = process.platform === 'win32' ? dir.toLowerCase() : dir
      if (seen.has(normalized)) continue
      seen.add(normalized)
      // Never discover or execute binaries from inside the repository, current
      // working directory, or backend source tree.
      if (
        isPathInside(this.repoRoot, dir) ||
        isPathInside(this.deps.env.backendRoot, dir) ||
        isPathInside(dir, this.repoRoot)
      ) {
        continue
      }
      result.push(dir)
    }
    return result
  }

  private findOnPath(binary: string): string | null {
    if (!binary || binary.includes('\0')) return null
    if (!/^[A-Za-z0-9._+-]+$/.test(binary)) return null
    const extensions: string[] = []
    if (process.platform === 'win32') {
      const pathExt = (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD')
        .split(';')
        .map((entry) => entry.trim().toLowerCase())
        .filter(Boolean)
      const ordered = ['.exe', '.cmd', '.bat', '.com', ...pathExt.filter((ext) => !['.exe', '.cmd', '.bat', '.com'].includes(ext))]
      if (path.extname(binary)) {
        extensions.push('')
      } else {
        extensions.push(...Array.from(new Set(ordered)))
      }
    } else {
      extensions.push('')
    }
    for (const dir of this.discoveryDirectories()) {
      for (const ext of extensions) {
        const candidate = path.join(dir, process.platform === 'win32' ? `${binary}${ext}` : binary)
        try {
          const stat = fs.statSync(candidate)
          if (stat.isFile()) return path.normalize(candidate)
        } catch {
          // keep looking
        }
      }
    }
    return null
  }

  private resolveExecutable(
    adapter: ResolvedAdapter,
  ): { executable: string | null; error: StoredErrorMeta['error']; remediation: string | null } {
    if (adapter.source === 'custom') {
      if (!adapter.executable) {
        return {
          executable: null,
          error: { code: 'EXECUTABLE_MISSING', message: '自定义适配器未配置可执行文件。' },
          remediation: '请在自定义适配器设置中配置绝对可执行文件路径。',
        }
      }
      try {
        const executable = validateExecutablePath(adapter.executable, 'executable')
        return { executable, error: null, remediation: null }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return {
          executable: null,
          error: { code: 'EXECUTABLE_MISSING', message },
          remediation: `自定义适配器的可执行文件不可用：${adapter.executable}。请修正后重试。`,
        }
      }
    }

    const overrideName = envOverrideKey(adapter.agentId)
    const envOverride = process.env[overrideName]
    if (envOverride !== undefined && envOverride.trim() !== '') {
      return validateAbsoluteEnvOverride(overrideName, envOverride)
    }

    const configured = adapter.commandOverrideKey
      ? this.deps.env.commandOverrides[adapter.commandOverrideKey]
      : undefined
    if (configured !== undefined && configured.trim() !== '') {
      const value = configured.trim()
      if (path.isAbsolute(value)) {
        return validateAbsoluteEnvOverride(`RELAY_${adapter.commandOverrideKey}_COMMAND`, value)
      }
      if (value.includes('/') || value.includes('\\') || value === '.' || value === '..') {
        return {
          executable: null,
          error: { code: 'EXECUTABLE_INVALID', message: `命令覆盖值必须是绝对路径或 PATH 中的命令名：${value}` },
          remediation: `请将 ${adapter.displayName} 的命令覆盖值设置为绝对路径或 PATH 中的命令名。`,
        }
      }
      const found = this.findOnPath(value)
      if (found) return { executable: found, error: null, remediation: null }
      return {
        executable: null,
        error: null,
        remediation: `未在 PATH 中找到命令 ${value}。请安装 ${adapter.displayName} CLI，或修正命令覆盖值。`,
      }
    }

    for (const binary of adapter.binaries) {
      const found = this.findOnPath(binary)
      if (found) return { executable: found, error: null, remediation: null }
    }
    return {
      executable: null,
      error: null,
      remediation: `未检测到 ${adapter.displayName} 可执行文件（尝试：${adapter.binaries.join(', ')}）。请安装 CLI，或设置 ${overrideName} 为绝对路径后重试。`,
    }
  }

  private isStale(row: RuntimeRow | undefined, ttlMs: number): boolean {
    if (!row) return true
    if (ttlMs <= 0) return true
    const detected = Date.parse(row.detected_at)
    if (!Number.isFinite(detected)) return true
    return Date.now() - detected >= ttlMs
  }

  private rowToRuntimeView(row: RuntimeRow): AgentRuntimeView {
    const meta = parseMeta(row)
    const installed = typeof meta.installed === 'boolean' ? meta.installed : Boolean(row.executable_path)
    const models = parseJson<unknown>(row.models_json, [])
    return {
      agentId: row.agent_id,
      displayName: row.display_name,
      source: row.source === 'custom' ? 'custom' : 'builtin',
      installed,
      executablePath: row.executable_path ?? null,
      version: row.version ?? null,
      authState: normalizeAuthState(row.auth_state),
      capabilities: normalizeCapabilities(parseJson<unknown>(row.capabilities_json, {})),
      models: Array.isArray(models) ? models.filter((entry): entry is string => typeof entry === 'string') : [],
      defaultModel: row.default_model ?? null,
      enabled: Number(row.enabled) !== 0,
      error: meta.error ?? null,
      remediation: meta.remediation ?? null,
      detectedAt: row.detected_at,
      updatedAt: row.updated_at,
    }
  }

  private async probeAdapter(adapter: ResolvedAdapter): Promise<RuntimeRow> {
    const now = nowIso()
    const existingRow = this.readRuntimeRow(adapter.agentId)
    const existingMeta = parseMeta(existingRow)
    const resolved = this.resolveExecutable(adapter)
    const capabilities = normalizeCapabilities(adapter.capabilities)

    let installed = false
    let executablePath: string | null = null
    let version: string | null = null
    let authState: AgentRuntimeView['authState'] = 'unknown'
    let error: StoredErrorMeta['error'] = null
    let remediation: string | null = null

    if (!resolved.executable) {
      installed = false
      executablePath = null
      error = resolved.error
      remediation = resolved.remediation
    } else if (adapter.source === 'custom' && adapter.probeArgs.length === 0) {
      installed = true
      executablePath = resolved.executable
      authState = 'ready'
    } else {
      try {
        fs.mkdirSync(this.deps.env.dataDir, { recursive: true })
      } catch {
        // Probe still attempts to run in the configured directory below.
      }
      const timeoutMs = probeTimeoutMs()
      const result = await runCommandCapture(resolved.executable, adapter.probeArgs, {
        cwd: this.deps.env.dataDir,
        timeoutMs,
        maxOutputBytes: 64 * 1024,
        env: process.env,
      })
      const stdout = result.stdout ?? ''
      const stderr = result.stderr ?? ''
      const combined = `${stdout}\n${stderr}`.trim()
      const authHint = AUTH_HINT_RE.test(combined)
      if (result.errorCode) {
        installed = false
        executablePath = resolved.executable
        error = {
          code: 'PROBE_SPAWN_FAILED',
          message: `${result.errorCode}: ${result.errorMessage ?? 'spawn failed'}`.slice(0, 300),
        }
        remediation = `无法执行 ${adapter.displayName} CLI，请检查文件权限或重新安装。`
      } else if (result.timedOut) {
        installed = true
        executablePath = resolved.executable
        authState = 'unknown'
        error = { code: 'PROBE_TIMEOUT', message: `探测 ${adapter.displayName} 超时（${timeoutMs}ms）。` }
        remediation = `请检查 ${adapter.displayName} CLI 是否卡住，或稍后重试。`
      } else if (result.exitCode === 0) {
        installed = true
        executablePath = resolved.executable
        version = firstLine(stdout)
        if (authHint) {
          authState = 'needs_login'
          remediation = `请先运行 ${adapter.displayName} CLI 完成登录。`
        } else {
          authState = version ? 'ready' : 'unknown'
        }
        error = null
      } else {
        installed = true
        executablePath = resolved.executable
        version = firstLine(stdout)
        authState = authHint ? 'needs_login' : 'error'
        const exitCode = typeof result.exitCode === 'number' ? result.exitCode : undefined
        error = {
          code: 'PROBE_FAILED',
          message: (combined || `进程退出码 ${String(result.exitCode)}`).slice(0, 300),
          ...(exitCode !== undefined ? { exitCode } : {}),
        }
        remediation = authHint
          ? `请运行 ${adapter.displayName} CLI 并完成登录后重试。`
          : `运行 ${adapter.displayName} --version 失败，请检查 CLI 安装。`
      }
    }

    const executableChanged = (existingRow?.executable_path ?? null) !== executablePath
    const preservedModels = !executableChanged && existingRow ? parseJson<unknown>(existingRow.models_json, []) : []
    const models = Array.isArray(preservedModels)
      ? preservedModels.filter((entry): entry is string => typeof entry === 'string')
      : []
    const defaultModel = !executableChanged && existingRow ? existingRow.default_model ?? null : null
    const meta: StoredErrorMeta = {
      installed,
      remediation,
      error,
    }
    if (!executableChanged && existingMeta.modelsProbedAt) meta.modelsProbedAt = existingMeta.modelsProbedAt
    if (!executableChanged && existingMeta.modelError !== undefined) meta.modelError = existingMeta.modelError

    const enabled = existingRow ? Number(existingRow.enabled) : 1
    this.db
      .prepare(
        `INSERT INTO studio_agent_runtimes(
          host_id, agent_id, display_name, source, executable_path, version, auth_state,
          capabilities_json, models_json, default_model, enabled, error_json, detected_at, updated_at
        ) VALUES ('local', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(host_id, agent_id) DO UPDATE SET
          display_name = excluded.display_name,
          source = excluded.source,
          executable_path = excluded.executable_path,
          version = excluded.version,
          auth_state = excluded.auth_state,
          capabilities_json = excluded.capabilities_json,
          models_json = excluded.models_json,
          default_model = excluded.default_model,
          error_json = excluded.error_json,
          detected_at = excluded.detected_at,
          updated_at = excluded.updated_at`,
      )
      .run(
        adapter.agentId,
        adapter.displayName,
        adapter.source,
        executablePath,
        version,
        authState,
        JSON.stringify(capabilities),
        JSON.stringify(models),
        defaultModel,
        enabled,
        JSON.stringify(meta),
        now,
        now,
      )
    return this.readRuntimeRow(adapter.agentId)!
  }

  async listRuntimes(options: { refresh?: boolean; includeDisabled?: boolean } = {}): Promise<{
    items: AgentRuntimeView[]
    refreshedAt: string
  }> {
    const adapters = this.collectAdapters()
    const ttlMs = probeTtlMs()
    const probed = await Promise.all(
      adapters.map(async (adapter) => {
        let row = this.readRuntimeRow(adapter.agentId)
        if (options.refresh || this.isStale(row, ttlMs)) {
          row = await this.probeAdapter(adapter)
        }
        return row ?? null
      }),
    )
    const items: AgentRuntimeView[] = []
    for (const row of probed) {
      if (!row) continue
      const view = this.rowToRuntimeView(row)
      if (!view.enabled && !options.includeDisabled) continue
      items.push(view)
    }
    return { items, refreshedAt: nowIso() }
  }

  async probe(input: { agentId?: string } = {}): Promise<{ items: AgentRuntimeView[]; refreshedAt: string }> {
    const adapters = this.collectAdapters()
    if (input.agentId) {
      const adapter = this.requireAdapter(input.agentId)
      await this.probeAdapter(adapter)
    } else {
      await Promise.all(adapters.map((adapter) => this.probeAdapter(adapter)))
    }
    return this.listRuntimes({ refresh: false, includeDisabled: false })
  }

  async resolveRuntime(agentIdRaw: string): Promise<AgentRuntimeView> {
    const adapter = this.requireAdapter(agentIdRaw)
    let row = this.readRuntimeRow(adapter.agentId)
    if (this.isStale(row, probeTtlMs())) {
      row = await this.probeAdapter(adapter)
    }
    return this.rowToRuntimeView(row!)
  }

  async listModels(agentIdRaw: string): Promise<{
    agentId: string
    models: string[]
    defaultModel: string | null
  }> {
    const adapter = this.requireAdapter(agentIdRaw)
    const view = await this.resolveRuntime(adapter.agentId)
    const row = this.readRuntimeRow(adapter.agentId)!
    const meta = parseMeta(row)
    if (!view.installed || !view.executablePath || !view.capabilities.models) {
      return { agentId: adapter.agentId, models: view.models, defaultModel: view.defaultModel }
    }
    if (view.models.length > 0) {
      return { agentId: adapter.agentId, models: view.models, defaultModel: view.defaultModel }
    }
    const ttlMs = probeTtlMs()
    if (meta.modelsProbedAt) {
      const probedAt = Date.parse(meta.modelsProbedAt)
      if (Number.isFinite(probedAt) && ttlMs > 0 && Date.now() - probedAt < ttlMs) {
        return { agentId: adapter.agentId, models: [], defaultModel: view.defaultModel }
      }
    }
    const usesListModelArgs =
      adapter.source === 'custom' && adapter.modelArgs.some((arg) => arg.includes('--list-models'))
    const modelArgs = usesListModelArgs ? adapter.modelArgs : ['--list-models']
    const result = await runCommandCapture(view.executablePath, modelArgs, {
      cwd: this.deps.env.dataDir,
      timeoutMs: probeTimeoutMs(),
      maxOutputBytes: 64 * 1024,
      env: process.env,
    })
    let models: string[] = []
    let modelError: StoredErrorMeta['modelError'] = null
    if (result.errorCode || result.timedOut || result.exitCode !== 0) {
      const exitCode = typeof result.exitCode === 'number' ? result.exitCode : undefined
      modelError = {
        code: result.timedOut ? 'MODEL_LIST_TIMEOUT' : result.errorCode ? 'MODEL_LIST_SPAWN_FAILED' : 'MODEL_LIST_FAILED',
        message: (
          result.timedOut
            ? `列出模型超时（${probeTimeoutMs()}ms）。`
            : result.errorMessage || result.stderr || result.stdout || `exit ${String(result.exitCode)}`
        ).slice(0, 300),
        ...(exitCode !== undefined ? { exitCode } : {}),
      }
    } else {
      models = this.parseModelOutput(result.stdout)
    }
    const now = nowIso()
    const nextMeta: StoredErrorMeta = { ...meta, modelError, modelsProbedAt: now }
    const defaultModel = models[0] ?? view.defaultModel ?? null
    this.db
      .prepare(
        `UPDATE studio_agent_runtimes
         SET models_json = ?, default_model = ?, error_json = ?, updated_at = ?
         WHERE host_id = 'local' AND agent_id = ?`,
      )
      .run(JSON.stringify(models), defaultModel, JSON.stringify(nextMeta), now, adapter.agentId)
    return { agentId: adapter.agentId, models, defaultModel }
  }

  private parseModelOutput(stdout: string): string[] {
    const text = stdout.trim()
    if (!text) return []
    const models: string[] = []
    const push = (value: string) => {
      const cleaned = value.trim().replace(/^[*\-]\s+/, '').slice(0, 200)
      if (!cleaned) return
      if (!models.includes(cleaned)) models.push(cleaned)
    }
    if (text.startsWith('[')) {
      const parsed = parseJson<unknown>(text, null)
      if (Array.isArray(parsed)) {
        for (const entry of parsed) {
          if (typeof entry === 'string') push(entry)
          else if (entry && typeof entry === 'object') {
            const record = entry as Record<string, unknown>
            if (typeof record.id === 'string') push(record.id)
            else if (typeof record.name === 'string') push(record.name)
            else if (typeof record.model === 'string') push(record.model)
          }
        }
      }
      return models.slice(0, 100)
    }
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed) continue
      if (trimmed.startsWith('{')) {
        const parsed = parseJson<unknown>(trimmed, null)
        if (parsed && typeof parsed === 'object') {
          const record = parsed as Record<string, unknown>
          if (typeof record.id === 'string') push(record.id)
          else if (typeof record.name === 'string') push(record.name)
          else if (typeof record.model === 'string') push(record.model)
        }
        continue
      }
      push(trimmed)
      if (models.length >= 100) break
    }
    return models.slice(0, 100)
  }

  getRuntime(agentIdRaw: string): AgentRuntimeView | undefined {
    const adapter = this.findAdapter(agentIdRaw)
    if (!adapter) return undefined
    const row = this.readRuntimeRow(adapter.agentId)
    return row ? this.rowToRuntimeView(row) : undefined
  }

  // ---- Profiles -----------------------------------------------------------

  private profileRowToView(row: ProfileRow): AgentProfileView {
    return {
      id: row.id,
      agentId: row.agent_id,
      label: row.label,
      homeMode: row.home_mode === 'isolated' ? 'isolated' : 'default',
      homePath: row.home_path ?? null,
      envRefs: readStringArray(parseJson<unknown>(row.env_refs_json, [])),
      credentialRef: row.credential_ref ?? null,
      isDefault: Number(row.is_default) !== 0,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  listProfiles(agentId?: string): AgentProfileView[] {
    let rows: ProfileRow[]
    if (agentId) {
      const adapter = this.findAdapter(agentId)
      const canonical = adapter?.agentId ?? agentId
      rows = this.db
        .prepare(
          'SELECT * FROM studio_agent_profiles WHERE agent_id = ? ORDER BY is_default DESC, created_at ASC, id ASC',
        )
        .all(canonical) as unknown as ProfileRow[]
    } else {
      rows = this.db
        .prepare('SELECT * FROM studio_agent_profiles ORDER BY agent_id ASC, is_default DESC, created_at ASC, id ASC')
        .all() as unknown as ProfileRow[]
    }
    return rows.map((row) => this.profileRowToView(row))
  }

  getProfile(profileId: string): AgentProfileView | undefined {
    const row = this.readProfileRow(profileId)
    return row ? this.profileRowToView(row) : undefined
  }

  createProfile(input: {
    agentId: string
    label: string
    homeMode?: 'default' | 'isolated'
    homePath?: string | null
    envRefs?: string[]
    credentialRef?: string | null
    isDefault?: boolean
  }): AgentProfileView {
    const adapter = this.requireAdapter(input.agentId)
    const label = this.validateProfileLabel(input.label)
    const homeMode = this.validateHomeMode(input.homeMode)
    const homePath = this.validateHomePath(input.homePath, homeMode)
    const envRefs = validateEnvRefs(input.envRefs)
    const credentialRef = validateCredentialRef(input.credentialRef)
    const existingCount = (
      this.db
        .prepare('SELECT COUNT(*) AS count FROM studio_agent_profiles WHERE agent_id = ?')
        .get(adapter.agentId) as { count: number | bigint }
    ).count
    const duplicate = this.db
      .prepare('SELECT 1 AS ok FROM studio_agent_profiles WHERE agent_id = ? AND label = ?')
      .get(adapter.agentId, label) as { ok: number } | undefined
    if (duplicate?.ok) {
      throw new ApiError(409, 'RESOURCE_IN_USE', `该 Agent 已存在同名 Profile：${label}。`, `A profile with this label already exists: ${label}.`, {
        agentId: adapter.agentId,
        label,
      })
    }
    const makeDefault = input.isDefault === true || Number(existingCount) === 0
    const now = nowIso()
    const id = makeId('PRF')
    this.db.transaction(() => {
      if (makeDefault) {
        this.db
          .prepare('UPDATE studio_agent_profiles SET is_default = 0, updated_at = ? WHERE agent_id = ? AND is_default = 1')
          .run(now, adapter.agentId)
      }
      this.db
        .prepare(
          `INSERT INTO studio_agent_profiles(
            id, agent_id, label, home_mode, home_path, env_refs_json, credential_ref, is_default, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          adapter.agentId,
          label,
          homeMode,
          homePath,
          JSON.stringify(envRefs),
          credentialRef,
          makeDefault ? 1 : 0,
          now,
          now,
        )
    })
    return this.profileRowToView(this.readProfileRow(id)!)
  }

  updateProfile(
    profileId: string,
    input: {
      label?: string
      homeMode?: 'default' | 'isolated'
      homePath?: string | null
      envRefs?: string[]
      credentialRef?: string | null
      isDefault?: boolean
    },
  ): AgentProfileView {
    const row = this.readProfileRow(profileId)
    if (!row) throw notFound('Agent profile', profileId)
    const label = input.label !== undefined ? this.validateProfileLabel(input.label) : row.label
    const homeMode = input.homeMode !== undefined ? this.validateHomeMode(input.homeMode) : row.home_mode === 'isolated' ? 'isolated' : 'default'
    const homePath =
      input.homePath !== undefined
        ? this.validateHomePath(input.homePath, homeMode)
        : this.validateHomePath(row.home_path, homeMode)
    const envRefs = input.envRefs !== undefined ? validateEnvRefs(input.envRefs) : readStringArray(parseJson<unknown>(row.env_refs_json, []))
    const credentialRef =
      input.credentialRef !== undefined ? validateCredentialRef(input.credentialRef) : row.credential_ref ?? null
    if (label !== row.label) {
      const duplicate = this.db
        .prepare('SELECT 1 AS ok FROM studio_agent_profiles WHERE agent_id = ? AND label = ? AND id <> ?')
        .get(row.agent_id, label, profileId) as { ok: number } | undefined
      if (duplicate?.ok) {
        throw new ApiError(409, 'RESOURCE_IN_USE', `该 Agent 已存在同名 Profile：${label}。`, `A profile with this label already exists: ${label}.`, {
          agentId: row.agent_id,
          label,
        })
      }
    }
    const wasDefault = Number(row.is_default) !== 0
    if (input.isDefault === false && wasDefault) {
      const other = this.db
        .prepare('SELECT 1 AS ok FROM studio_agent_profiles WHERE agent_id = ? AND id <> ? LIMIT 1')
        .get(row.agent_id, profileId) as { ok: number } | undefined
      if (other?.ok) {
        throw new ApiError(
          409,
          'RESOURCE_IN_USE',
          '不能直接取消默认 Profile，请先将另一个 Profile 设为默认。',
          'Cannot unset the default profile directly; switch another profile to default first.',
          { profileId },
        )
      }
    }
    const makeDefault = input.isDefault === true ? true : wasDefault
    const now = nowIso()
    this.db.transaction(() => {
      if (makeDefault && !wasDefault) {
        this.db
          .prepare('UPDATE studio_agent_profiles SET is_default = 0, updated_at = ? WHERE agent_id = ? AND is_default = 1')
          .run(now, row.agent_id)
      }
      const isDefault = input.isDefault === false && wasDefault ? 1 : makeDefault ? 1 : 0
      this.db
        .prepare(
          `UPDATE studio_agent_profiles
           SET label = ?, home_mode = ?, home_path = ?, env_refs_json = ?, credential_ref = ?, is_default = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(label, homeMode, homePath, JSON.stringify(envRefs), credentialRef, isDefault, now, profileId)
    })
    return this.profileRowToView(this.readProfileRow(profileId)!)
  }

  deleteProfile(profileId: string): { deleted: true; id: string } {
    const row = this.readProfileRow(profileId)
    if (!row) throw notFound('Agent profile', profileId)
    if (Number(row.is_default) !== 0) {
      throw new ApiError(
        409,
        'RESOURCE_IN_USE',
        '默认 Profile 不能直接删除，请先将其他 Profile 设为默认。',
        'The default profile cannot be deleted; switch another profile to default first.',
        { profileId, agentId: row.agent_id },
      )
    }
    this.db.prepare('DELETE FROM studio_agent_profiles WHERE id = ?').run(profileId)
    return { deleted: true, id: profileId }
  }

  private validateProfileLabel(raw: unknown): string {
    if (typeof raw !== 'string') {
      throw validationError('label 必须是非空字符串。', 'label must be a non-empty string.', { field: 'label' })
    }
    const label = raw.trim()
    if (!label || label.length > 80 || /[\0\r\n]/.test(label)) {
      throw validationError('label 长度必须为 1–80 个字符。', 'label must be 1–80 characters.', { field: 'label' })
    }
    return label
  }

  private validateHomeMode(raw: unknown): 'default' | 'isolated' {
    if (raw === undefined || raw === null || raw === '') return 'default'
    if (raw !== 'default' && raw !== 'isolated') {
      throw validationError('homeMode 仅支持 default / isolated。', 'homeMode only supports default / isolated.', {
        field: 'homeMode',
      })
    }
    return raw
  }

  private validateHomePath(raw: unknown, homeMode: 'default' | 'isolated'): string | null {
    if (raw === undefined || raw === null || raw === '') {
      if (homeMode === 'isolated') {
        throw validationError(
          '隔离 Profile 必须提供绝对路径 homePath。',
          'Isolated profiles require an absolute homePath.',
          { field: 'homePath' },
        )
      }
      return null
    }
    if (typeof raw !== 'string') {
      throw validationError('homePath 必须是字符串。', 'homePath must be a string.', { field: 'homePath' })
    }
    const value = raw.trim()
    if (!value) {
      if (homeMode === 'isolated') {
        throw validationError('隔离 Profile 必须提供绝对路径 homePath。', 'Isolated profiles require an absolute homePath.', {
          field: 'homePath',
        })
      }
      return null
    }
    if (value.length > 4096 || value.includes('\0') || !path.isAbsolute(value)) {
      throw validationError('homePath 必须是绝对路径。', 'homePath must be an absolute path.', {
        field: 'homePath',
        value,
      })
    }
    return path.normalize(value)
  }

  // ---- Custom adapters ----------------------------------------------------

  listCustomAdapters(): CustomAdapterView[] {
    return this.listCustomAdapterRows().map((row) => customAdapterRowToView(row))
  }

  getCustomAdapter(idRaw: string): CustomAdapterView | undefined {
    const row = this.readCustomAdapterRow(idRaw)
    return row ? customAdapterRowToView(row) : undefined
  }

  createCustomAdapter(input: {
    displayName: string
    executable: string
    probeArgs?: string[]
    launchArgs?: string[]
    modelArgs?: string[]
    envRefs?: string[]
    capabilities?: unknown
  }): CustomAdapterView {
    const displayName = this.validateDisplayName(input.displayName)
    const executable = validateExecutablePath(input.executable, 'executable')
    const probeArgs = validateArgsArray(input.probeArgs, 'probeArgs')
    const launchArgs = validateArgsArray(input.launchArgs, 'launchArgs')
    const modelArgs = validateArgsArray(input.modelArgs, 'modelArgs')
    const envRefs = validateEnvRefs(input.envRefs)
    const capabilities = normalizeCapabilities(
      input.capabilities,
      runtimeCapabilitiesDefaults({ modelArgs }),
      { strict: true },
    )
    const id = makeId('CAG')
    const now = nowIso()
    this.db
      .prepare(
        `INSERT INTO studio_agent_custom_adapters(
          id, display_name, executable, probe_args_json, launch_args_json, model_args_json,
          env_refs_json, capabilities_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        displayName,
        executable,
        JSON.stringify(probeArgs),
        JSON.stringify(launchArgs),
        JSON.stringify(modelArgs),
        JSON.stringify(envRefs),
        JSON.stringify(capabilities),
        now,
        now,
      )
    this.db
      .prepare("DELETE FROM studio_agent_runtimes WHERE host_id = 'local' AND agent_id = ?")
      .run(`custom:${id}`)
    return customAdapterRowToView(this.readCustomAdapterRow(id)!)
  }

  updateCustomAdapter(
    idRaw: string,
    input: {
      displayName?: string
      executable?: string
      probeArgs?: string[]
      launchArgs?: string[]
      modelArgs?: string[]
      envRefs?: string[]
      capabilities?: unknown
    },
  ): CustomAdapterView {
    const row = this.readCustomAdapterRow(idRaw)
    if (!row) throw notFound('Custom adapter', idRaw)
    const displayName = input.displayName !== undefined ? this.validateDisplayName(input.displayName) : row.display_name
    const executable = input.executable !== undefined ? validateExecutablePath(input.executable, 'executable') : validateExecutablePath(row.executable, 'executable')
    const probeArgs =
      input.probeArgs !== undefined ? validateArgsArray(input.probeArgs, 'probeArgs') : readStringArray(parseJson<unknown>(row.probe_args_json, []))
    const launchArgs =
      input.launchArgs !== undefined ? validateArgsArray(input.launchArgs, 'launchArgs') : readStringArray(parseJson<unknown>(row.launch_args_json, []))
    const modelArgs =
      input.modelArgs !== undefined ? validateArgsArray(input.modelArgs, 'modelArgs') : readStringArray(parseJson<unknown>(row.model_args_json, []))
    const envRefs = input.envRefs !== undefined ? validateEnvRefs(input.envRefs) : readStringArray(parseJson<unknown>(row.env_refs_json, []))
    const capabilities =
      input.capabilities !== undefined
        ? normalizeCapabilities(input.capabilities, runtimeCapabilitiesDefaults({ modelArgs }), { strict: true })
        : normalizeCapabilities(parseJson<unknown>(row.capabilities_json, {}), runtimeCapabilitiesDefaults({ modelArgs }))
    const now = nowIso()
    this.db
      .prepare(
        `UPDATE studio_agent_custom_adapters
         SET display_name = ?, executable = ?, probe_args_json = ?, launch_args_json = ?, model_args_json = ?,
             env_refs_json = ?, capabilities_json = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        displayName,
        executable,
        JSON.stringify(probeArgs),
        JSON.stringify(launchArgs),
        JSON.stringify(modelArgs),
        JSON.stringify(envRefs),
        JSON.stringify(capabilities),
        now,
        row.id,
      )
    this.db
      .prepare("DELETE FROM studio_agent_runtimes WHERE host_id = 'local' AND agent_id = ?")
      .run(`custom:${row.id}`)
    return customAdapterRowToView(this.readCustomAdapterRow(row.id)!)
  }

  deleteCustomAdapter(idRaw: string): { deleted: true; id: string } {
    const row = this.readCustomAdapterRow(idRaw)
    if (!row) throw notFound('Custom adapter', idRaw)
    this.db.prepare('DELETE FROM studio_agent_custom_adapters WHERE id = ?').run(row.id)
    this.db
      .prepare("DELETE FROM studio_agent_runtimes WHERE host_id = 'local' AND agent_id = ?")
      .run(`custom:${row.id}`)
    return { deleted: true, id: row.id }
  }

  private validateDisplayName(raw: unknown): string {
    if (typeof raw !== 'string') {
      throw validationError('displayName 必须是非空字符串。', 'displayName must be a non-empty string.', {
        field: 'displayName',
      })
    }
    const value = raw.trim()
    if (!value || value.length > 120 || /[\0\r\n]/.test(value)) {
      throw validationError('displayName 长度必须为 1–120 个字符。', 'displayName must be 1–120 characters.', {
        field: 'displayName',
      })
    }
    return value
  }

  // ---- Launch plan --------------------------------------------------------

  buildLaunch(
    agentIdRaw: string,
    input: {
      mode?: 'chat' | 'terminal'
      model?: string | null
      effort?: string | null
      prompt?: string
      profile?: AgentProfileView | null
      profileId?: string | null
      cwd?: string | null
      externalSessionId?: string | null
      resumeExternalSession?: boolean
    } = {},
  ): AgentLaunchSpec {
    const adapter = this.requireAdapter(agentIdRaw)
    const row = this.readRuntimeRow(adapter.agentId)
    if (!row) {
      throw new ApiError(
        422,
        'CAPABILITY_UNSUPPORTED',
        `Agent ${adapter.displayName} 尚未探测，无法构建启动参数。`,
        `Agent ${adapter.displayName} has not been probed yet.`,
        { agentId: adapter.agentId },
      )
    }
    const runtime = this.rowToRuntimeView(row)
    if (!runtime.enabled) {
      throw new ApiError(409, 'AGENT_DISABLED', `Agent ${adapter.displayName} 已被禁用。`, `Agent ${adapter.displayName} is disabled.`, {
        agentId: adapter.agentId,
      })
    }
    if (!runtime.installed || !runtime.executablePath) {
      throw new ApiError(
        422,
        'CAPABILITY_UNSUPPORTED',
        `Agent ${adapter.displayName} 未安装或不可用。`,
        `Agent ${adapter.displayName} is not installed or unavailable.`,
        { agentId: adapter.agentId, remediation: runtime.remediation, error: runtime.error },
      )
    }
    const mode = input.mode ?? 'chat'
    if (mode !== 'chat' && mode !== 'terminal') {
      throw validationError('mode 仅支持 chat / terminal。', 'mode only supports chat / terminal.', { field: 'mode' })
    }
    if (mode === 'terminal' && !runtime.capabilities.terminal) {
      throw new ApiError(
        422,
        'CAPABILITY_UNSUPPORTED',
        `Agent ${adapter.displayName} 不支持 terminal 模式。`,
        `Agent ${adapter.displayName} does not support terminal mode.`,
        { agentId: adapter.agentId, mode },
      )
    }
    if (mode === 'chat' && runtime.capabilities.chatModes.length === 0) {
      throw new ApiError(
        422,
        'CAPABILITY_UNSUPPORTED',
        `Agent ${adapter.displayName} 不支持 chat 模式。`,
        `Agent ${adapter.displayName} does not support chat mode.`,
        { agentId: adapter.agentId, mode },
      )
    }
    const model = validateModelOrEffort(input.model, 'model')
    const effort = validateModelOrEffort(input.effort, 'effort')
    const prompt = input.prompt ?? ''
    if (typeof prompt !== 'string' || prompt.length > 40_000 || prompt.includes('\0')) {
      throw validationError('prompt 长度不能超过 40000 字符。', 'prompt cannot exceed 40000 characters.', {
        field: 'prompt',
      })
    }

    let profile = input.profile ?? null
    if (!profile && input.profileId) {
      const found = this.getProfile(input.profileId)
      if (!found) throw notFound('Agent profile', input.profileId)
      profile = found
    }
    if (profile && profile.agentId !== adapter.agentId) {
      throw validationError(
        `Profile ${profile.id} 不属于 Agent ${adapter.agentId}。`,
        `Profile ${profile.id} does not belong to agent ${adapter.agentId}.`,
        { field: 'profileId', profileId: profile.id, agentId: adapter.agentId },
      )
    }

    const envKeysRaw = [...(profile?.envRefs ?? []), ...adapter.envRefs]
    const envKeys: string[] = []
    for (const key of envKeysRaw) {
      const validated = validateEnvRefName(key)
      if (!envKeys.includes(validated)) envKeys.push(validated)
    }
    const env: Record<string, string> = {}
    for (const key of envKeys) {
      const value = process.env[key]
      if (typeof value === 'string') env[key] = value
    }
    let isolatedHome: string | null = null
    if (profile?.homeMode === 'isolated') {
      const homePath = this.validateHomePath(profile.homePath, 'isolated')
      if (!homePath) {
        throw validationError('隔离 Profile 缺少 homePath。', 'Isolated profile is missing homePath.', {
          field: 'homePath',
        })
      }
      try {
        fs.mkdirSync(homePath, { recursive: true, mode: 0o700 })
      } catch (error) {
        throw new ApiError(
          422,
          'CAPABILITY_UNSUPPORTED',
          `无法创建隔离 HOME 目录：${(error as Error).message}`,
          `Failed to create isolated HOME directory: ${(error as Error).message}`,
          { homePath },
        )
      }
      isolatedHome = homePath
      env.HOME = homePath
      env.USERPROFILE = homePath
    }

    let cwd = this.deps.env.dataDir
    if (input.cwd !== undefined && input.cwd !== null && String(input.cwd).trim() !== '') {
      if (typeof input.cwd !== 'string' || !path.isAbsolute(input.cwd) || input.cwd.includes('\0')) {
        throw validationError('cwd 必须是绝对路径。', 'cwd must be an absolute path.', { field: 'cwd' })
      }
      cwd = path.normalize(input.cwd)
      let stat: fs.Stats
      try {
        stat = fs.statSync(cwd)
      } catch {
        throw validationError('cwd 目录不存在。', 'cwd directory does not exist.', { field: 'cwd', value: cwd })
      }
      if (!stat.isDirectory()) {
        throw validationError('cwd 必须是目录。', 'cwd must be a directory.', { field: 'cwd', value: cwd })
      }
    }

    const printStrategyDisabled =
      process.env.MATRIX_AGENT_DISABLE_PRINT === '1' || process.env.MATRIX_AGENT_CHAT_STRATEGY === 'pty'
    const usePrint = mode === 'chat' && Boolean(adapter.print) && !printStrategyDisabled
    const executable = runtime.executablePath
    const args: string[] = []
    let printSpec: AgentPrintTurnSpec | undefined
    let chatStrategy: AgentChatStrategy = 'pty'

    if (usePrint && adapter.print) {
      chatStrategy = 'print'
      const print = adapter.print
      const rawExternal = typeof input.externalSessionId === 'string' ? input.externalSessionId.trim() : ''
      const resumeExternal = input.resumeExternalSession === true
      let externalSessionId: string | null = null
      if (adapter.agentId === 'claude') {
        externalSessionId = UUID_RE.test(rawExternal) ? rawExternal : randomUUID()
      } else if (adapter.agentId === 'pi') {
        externalSessionId = SAFE_SESSION_ID_RE.test(rawExternal) ? rawExternal : randomUUID()
      } else if (adapter.agentId === 'opencode') {
        externalSessionId = SAFE_SESSION_ID_RE.test(rawExternal) ? rawExternal : null
      }

      if (adapter.agentId === 'pi') {
        args.push('-p', '--mode', 'text')
        const sessionDir = path.join(this.deps.env.dataDir, 'agent-sessions', 'pi')
        try {
          fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 })
        } catch {
          // The CLI reports a clear error if its session directory cannot be created.
        }
        args.push('--session-id', externalSessionId!, '--session-dir', sessionDir)
        if (model !== null) args.push('--model', model)
        if (effort !== null) args.push('--thinking', effort)
      } else if (adapter.agentId === 'claude') {
        args.push('-p', '--output-format', 'json')
        if (resumeExternal && externalSessionId && UUID_RE.test(rawExternal)) {
          args.push('--resume', externalSessionId)
        } else {
          args.push('--session-id', externalSessionId!)
        }
        if (model !== null) args.push('--model', model)
        if (effort !== null) args.push('--effort', effort)
      } else if (adapter.agentId === 'opencode') {
        args.push('run', '--format', 'json')
        if (externalSessionId) args.push('--session', externalSessionId)
        if (model !== null) args.push('--model', model)
        if (prompt.length > 0) args.push('--', prompt)
      } else if (adapter.agentId === 'dsh') {
        args.push('--profile', 'headless', '-')
      } else if (adapter.agentId === 'gemini') {
        if (prompt.length > 0) args.push('-p', prompt)
        if (model !== null) args.push('--model', model)
      }
      printSpec = {
        outputFormat: print.format,
        resumeMode: print.resumeMode,
        promptTransport: print.promptTransport,
        stdin: print.promptTransport === 'stdin' ? prompt : null,
        externalSessionId,
        resumeExternalSession: resumeExternal,
      }
    } else {
      const substitute = (arg: string): string =>
        arg.replace(/\{model\}/g, model ?? '').replace(/\{effort\}/g, effort ?? '')
      for (const arg of adapter.launchArgs) args.push(substitute(arg))
      if (adapter.source === 'custom') {
        // Custom adapters use modelArgs as launch-time model/effort templates
        // unless they explicitly declare --list-models (then it is the listing command).
        const launchModelArgs = adapter.modelArgs.some((arg) => arg.includes('--list-models')) ? [] : adapter.modelArgs
        const modelArgsHaveModel = launchModelArgs.some((arg) => arg.includes('{model}'))
        const modelArgsHaveEffort = launchModelArgs.some((arg) => arg.includes('{effort}'))
        if ((model !== null || effort !== null) && launchModelArgs.length > 0) {
          for (const arg of launchModelArgs) args.push(substitute(arg))
          if (model !== null && !modelArgsHaveModel) args.push(model)
        } else if (model !== null && runtime.capabilities.supportedArgs.includes('--model')) {
          args.push('--model', model)
        }
        if (effort !== null && !modelArgsHaveEffort && runtime.capabilities.supportedArgs.includes('--effort')) {
          args.push('--effort', effort)
        }
      } else {
        if (model !== null && adapter.terminalModelFlag) args.push(adapter.terminalModelFlag, model)
        if (effort !== null && adapter.terminalEffortFlag) args.push(adapter.terminalEffortFlag, effort)
      }
    }

    const argv = [executable, ...args]
    const initialInput =
      chatStrategy === 'pty' && prompt.length > 0 ? (prompt.endsWith('\n') ? prompt : `${prompt}\n`) : undefined
    return {
      agentId: adapter.agentId,
      executable,
      args,
      argv,
      cwd,
      env,
      envKeys,
      ...(initialInput !== undefined ? { initialInput } : {}),
      capabilities: runtime.capabilities,
      mode,
      chatStrategy,
      ...(printSpec ? { print: printSpec } : {}),
      model,
      effort,
      isolatedHome,
    }
  }
}

function validateArgsArray(input: unknown, field: string): string[] {
  if (input === undefined) return []
  return normalizeStringArray(input, field, { maxItems: 32, maxLength: 500 })
}
