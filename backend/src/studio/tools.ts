import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { RelayDatabase } from '../db.js'
import type { EventBus } from '../events.js'
import { ApiError, notFound } from '../errors.js'
import { makeId, nowIso, parseJson, sha256 } from '../util.js'
import { ok, parseWith } from '../routes/helpers.js'
import type { RelayServices } from '../routes/types.js'
import { ConversationJournal } from '../work-conversation/store.js'
import { requireTarget } from './catalog.js'
import { requireStudioConversationRow, withStudioIdempotency } from './http.js'

/** Additive tables for Matrix Studio project actions and docked tools (P1/P2). */
export function ensureStudioToolSchema(db: RelayDatabase): void {
  db.exec(`
CREATE TABLE IF NOT EXISTS studio_project_actions (
  id TEXT PRIMARY KEY,
  cid TEXT NOT NULL,
  actor_json TEXT NOT NULL,
  action TEXT NOT NULL,
  state TEXT NOT NULL,
  scope_json TEXT NOT NULL,
  path TEXT,
  expected_head TEXT NOT NULL,
  head_after TEXT,
  patch_hash TEXT NOT NULL,
  index_digest TEXT NOT NULL,
  diff TEXT NOT NULL DEFAULT '',
  change_json TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  authorization_id TEXT,
  result_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  confirmed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_studio_project_actions_cid
  ON studio_project_actions(cid, created_at, id);

CREATE TABLE IF NOT EXISTS studio_ssh_hosts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  address TEXT NOT NULL,
  port INTEGER NOT NULL,
  "user" TEXT NOT NULL,
  auth TEXT NOT NULL,
  credential_ref TEXT,
  dir TEXT,
  jump_json TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  fingerprint TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS studio_ssh_connections (
  id TEXT PRIMARY KEY,
  cid TEXT NOT NULL,
  host_id TEXT NOT NULL,
  scope_json TEXT NOT NULL,
  state TEXT NOT NULL,
  fingerprint TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_studio_ssh_connections_cid
  ON studio_ssh_connections(cid, created_at, id);

CREATE TABLE IF NOT EXISTS studio_ssh_forwards (
  id TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL,
  local_port INTEGER NOT NULL,
  remote_port INTEGER NOT NULL,
  state TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_studio_ssh_forwards_connection
  ON studio_ssh_forwards(connection_id, state);
CREATE INDEX IF NOT EXISTS idx_studio_ssh_forwards_local_port
  ON studio_ssh_forwards(local_port, state);

CREATE TABLE IF NOT EXISTS studio_terminals (
  id TEXT PRIMARY KEY,
  cid TEXT NOT NULL,
  scope_json TEXT NOT NULL,
  shell TEXT NOT NULL,
  host_id TEXT,
  state TEXT NOT NULL,
  seq INTEGER NOT NULL DEFAULT 0,
  cols INTEGER NOT NULL DEFAULT 80,
  rows INTEGER NOT NULL DEFAULT 24,
  buffer TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  closed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_studio_terminals_cid
  ON studio_terminals(cid, created_at, id);

CREATE TABLE IF NOT EXISTS studio_browsers (
  id TEXT PRIMARY KEY,
  cid TEXT NOT NULL,
  scope_json TEXT NOT NULL,
  url TEXT NOT NULL,
  title TEXT NOT NULL,
  page_revision INTEGER NOT NULL DEFAULT 1,
  state TEXT NOT NULL,
  records_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_studio_browsers_cid
  ON studio_browsers(cid, created_at, id);

CREATE TABLE IF NOT EXISTS studio_tool_excerpts (
  id TEXT PRIMARY KEY,
  cid TEXT NOT NULL,
  scope_json TEXT NOT NULL,
  tool_id TEXT NOT NULL,
  tool_revision INTEGER NOT NULL,
  selection_json TEXT NOT NULL,
  preview TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  state TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_studio_tool_excerpts_cid
  ON studio_tool_excerpts(cid, created_at, id);
`)
}

// ---------------------------------------------------------------------------
// Validation schemas
// ---------------------------------------------------------------------------

const scopeBaseSchema = z
  .object({
    conversationId: z.string().trim().min(1).max(128),
    spaceId: z.string().trim().min(1).max(128).optional(),
    projectId: z.string().trim().min(1).max(128).optional(),
    worktreeId: z.string().trim().min(1).max(128).optional(),
  })
  .strict()

const projectScopeSchema = scopeBaseSchema
  .extend({ projectId: z.string().trim().min(1).max(128) })
  .strict()

type StudioScope = z.infer<typeof scopeBaseSchema>

const targetKeySchema = z
  .object({
    kind: z.enum(['model', 'engine', 'agent', 'bot', 'team']),
    id: z.string().trim().min(1).max(128),
    version: z.coerce.number().int().positive(),
  })
  .strict()

type TargetKey = z.infer<typeof targetKeySchema>

const changeSchema = z
  .object({
    key: z.string().trim().min(1).max(128),
    value: z.union([z.string().max(4000), z.boolean(), z.number()]).optional(),
  })
  .strict()

const projectActionSchema = z
  .object({
    scope: projectScopeSchema,
    actor: targetKeySchema,
    action: z.enum(['changes', 'read', 'test', 'preview', 'edit', 'undo']),
    expectedHead: z.string().trim().min(1).max(128),
    path: z.string().max(500).optional(),
    checkId: z.string().trim().min(1).max(128).optional(),
    change: changeSchema.optional(),
  })
  .strict()

const projectActionConfirmSchema = z
  .object({
    revision: z.coerce.number().int().nonnegative(),
    patchHash: z.string().trim().min(1).max(128),
    indexDigest: z.string().trim().min(1).max(128),
    authorizationId: z.string().trim().min(1).max(128),
  })
  .strict()

const terminalCreateSchema = z
  .object({
    scope: scopeBaseSchema,
    shell: z.string().trim().min(1).max(64).optional(),
    hostId: z.string().trim().min(1).max(128).optional(),
    cols: z.coerce.number().int().min(1).max(500).optional(),
    rows: z.coerce.number().int().min(1).max(200).optional(),
  })
  .strict()

const terminalActionSchema = z
  .object({
    seq: z.coerce.number().int().nonnegative(),
    action: z.enum(['input', 'resize', 'close']),
    data: z.string().max(8192).optional(),
    cols: z.coerce.number().int().min(1).max(500).optional(),
    rows: z.coerce.number().int().min(1).max(200).optional(),
  })
  .strict()

const terminalQuerySchema = z
  .object({
    after: z.coerce.number().int().nonnegative().optional(),
  })
  .strict()

const selectionSchema = z
  .object({
    kind: z.string().trim().min(1).max(64).optional(),
    startLine: z.coerce.number().int().nonnegative().optional(),
    endLine: z.coerce.number().int().nonnegative().optional(),
    text: z.string().max(8000).optional(),
    path: z.string().max(500).optional(),
    line: z.coerce.number().int().nonnegative().optional(),
    comment: z.string().max(2000).optional(),
    selector: z.string().max(500).optional(),
    side: z.enum(['old', 'new']).optional(),
    patchHash: z.string().max(128).optional(),
    hunkId: z.string().max(128).optional(),
  })
  .strict()

type ToolSelection = z.infer<typeof selectionSchema>

const toolExcerptSchema = z
  .object({
    scope: scopeBaseSchema,
    toolId: z.string().trim().min(1).max(128),
    revision: z.coerce.number().int().nonnegative(),
    selection: selectionSchema,
  })
  .strict()

const sshHostCreateSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    address: z.string().trim().min(1).max(255),
    port: z.coerce.number().int().min(1).max(65535).optional(),
    user: z.string().trim().min(1).max(128),
    auth: z.enum(['agent', 'key', 'password']),
    credentialRef: z.string().trim().max(256).nullable().optional(),
    dir: z.string().trim().max(500).nullable().optional(),
    jump: z.record(z.unknown()).nullable().optional(),
  })
  .strict()

const sshHostPatchSchema = z
  .object({
    expectedVersion: z.coerce.number().int().positive(),
    name: z.string().trim().min(1).max(100).optional(),
    address: z.string().trim().min(1).max(255).optional(),
    port: z.coerce.number().int().min(1).max(65535).optional(),
    user: z.string().trim().min(1).max(128).optional(),
    auth: z.enum(['agent', 'key', 'password']).optional(),
    credentialRef: z.string().trim().max(256).nullable().optional(),
    dir: z.string().trim().max(500).nullable().optional(),
    jump: z.record(z.unknown()).nullable().optional(),
  })
  .strict()

const sshHostVersionBodySchema = z
  .object({
    expectedVersion: z.coerce.number().int().positive().optional(),
  })
  .strict()

const sshHostTestSchema = z
  .object({
    expectedVersion: z.coerce.number().int().positive(),
  })
  .strict()

const sshConnectSchema = z
  .object({
    scope: projectScopeSchema,
    hostId: z.string().trim().min(1).max(128),
    expectedVersion: z.coerce.number().int().positive(),
    fingerprint: z.string().trim().min(1).max(128),
  })
  .strict()

const sshForwardSchema = z
  .object({
    localPort: z.coerce.number().int().min(1).max(65535),
    remotePort: z.coerce.number().int().min(1).max(65535),
  })
  .strict()

const gitActionSchema = z
  .object({
    scope: projectScopeSchema,
    action: z.enum(['create_branch', 'stage', 'unstage', 'commit', 'switch_tree', 'switch_branch']),
    expectedHead: z.string().trim().min(1).max(128),
    indexDigest: z.string().trim().min(1).max(128),
    paths: z.array(z.string().trim().min(1).max(500)).max(100).optional(),
    patchHash: z.string().trim().min(1).max(128).optional(),
    hunkIds: z.array(z.string().trim().min(1).max(128)).max(100).optional(),
    branch: z.string().trim().min(1).max(120).optional(),
    message: z.string().trim().min(1).max(4000).optional(),
  })
  .strict()

const browserCreateSchema = z
  .object({
    scope: scopeBaseSchema,
    url: z.string().trim().min(1).max(2048),
  })
  .strict()

const browserActionSchema = z
  .object({
    pageRevision: z.coerce.number().int().nonnegative(),
    action: z.enum(['navigate', 'back', 'forward', 'refresh', 'select', 'comment', 'close']),
    url: z.string().trim().min(1).max(2048).optional(),
    selector: z.string().max(500).optional(),
    comment: z.string().max(2000).optional(),
  })
  .strict()

const browserRecordsQuerySchema = z
  .object({
    pageRevision: z.coerce.number().int().positive().optional(),
    kind: z.enum(['console', 'network', 'selection', 'comment']).optional(),
    after: z.coerce.number().int().nonnegative().optional(),
  })
  .strict()

// ---------------------------------------------------------------------------
// Row shapes
// ---------------------------------------------------------------------------

interface ProjectRow {
  id: string
  code: string
  name: string
  path: string
  branch: string
  writer_lock: string | null
}

interface ProjectActionRow {
  id: string
  cid: string
  actor_json: string
  action: string
  state: string
  scope_json: string
  path: string | null
  expected_head: string
  head_after: string | null
  patch_hash: string
  index_digest: string
  diff: string
  change_json: string | null
  revision: number
  authorization_id: string | null
  result_json: string | null
  created_at: string
  updated_at: string
  confirmed_at: string | null
}

interface SshHostRow {
  id: string
  name: string
  address: string
  port: number
  user: string
  auth: string
  credential_ref: string | null
  dir: string | null
  jump_json: string | null
  version: number
  fingerprint: string | null
  created_at: string
  updated_at: string
}

interface SshConnectionRow {
  id: string
  cid: string
  host_id: string
  scope_json: string
  state: string
  fingerprint: string | null
  version: number
  created_at: string
  updated_at: string
}

interface SshForwardRow {
  id: string
  connection_id: string
  local_port: number
  remote_port: number
  state: string
  created_at: string
  updated_at: string
}

interface TerminalRow {
  id: string
  cid: string
  scope_json: string
  shell: string
  host_id: string | null
  state: string
  seq: number
  cols: number
  rows: number
  buffer: string
  created_at: string
  updated_at: string
  closed_at: string | null
}

interface BrowserRow {
  id: string
  cid: string
  scope_json: string
  url: string
  title: string
  page_revision: number
  state: string
  records_json: string
  created_at: string
  updated_at: string
}

interface BrowserRecord {
  seq: number
  kind: 'console' | 'network' | 'selection' | 'comment'
  pageRevision: number
  url?: string
  level?: string
  text?: string
  method?: string
  status?: number
  durationMs?: number
  selector?: string | null
  comment?: string
  [key: string]: unknown
}

interface BrowserHistory {
  entries: string[]
  index: number
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function validationError(message: string, messageEn: string, details?: unknown): ApiError {
  return new ApiError(400, 'VALIDATION_ERROR', message, messageEn, details)
}

function versionConflict(message: string, messageEn: string, details?: unknown): ApiError {
  return new ApiError(409, 'VERSION_CONFLICT', message, messageEn, details)
}

function invalidState(message: string, messageEn: string, details?: unknown): ApiError {
  return new ApiError(409, 'INVALID_STATE_TRANSITION', message, messageEn, details)
}

function safeRelativePath(value: string, field = 'path'): string {
  if (
    !value ||
    value.length > 500 ||
    value.includes('\\') ||
    value.includes('\0') ||
    value.startsWith('/') ||
    /^[A-Za-z]:/.test(value)
  ) {
    throw validationError(`${field} 必须是安全的相对路径。`, `${field} must be a safe relative path.`, { field })
  }
  const segments = value.split('/')
  if (segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..')) {
    throw validationError(`${field} 必须是安全的相对路径。`, `${field} must be a safe relative path.`, { field })
  }
  return value
}

function safeGitRef(value: string, field: string, maxLength = 128): string {
  const valid =
    value.length <= maxLength &&
    /^[A-Za-z0-9._/-]+$/.test(value) &&
    !value.startsWith('-') &&
    !value.startsWith('/') &&
    !value.endsWith('/') &&
    !value.includes('..') &&
    !value.includes('//') &&
    !value.endsWith('.lock') &&
    !value.endsWith('.')
  if (!valid) {
    throw validationError(`${field} 不是安全的 Git 引用。`, `${field} is not a safe Git ref.`, { field, value })
  }
  return value
}

function toolIdFor(actionId: string): string {
  return `TLS-${actionId.slice(4)}`
}

function parseValueText(value: unknown): string {
  if (value === undefined) return 'null'
  try {
    return JSON.stringify(value) ?? 'null'
  } catch {
    return 'null'
  }
}

function readJsonKey(projectPath: string, relativePath: string, key: string): unknown {
  if (!projectPath) return undefined
  try {
    const fullPath = path.resolve(projectPath, ...relativePath.split('/'))
    const relative = path.relative(path.resolve(projectPath), fullPath)
    if (relative.startsWith('..') || path.isAbsolute(relative)) return undefined
    if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) return undefined
    if (fs.statSync(fullPath).size > 1024 * 1024) return undefined
    const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8')) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>
      if (Object.prototype.hasOwnProperty.call(record, key)) return record[key]
    }
    return undefined
  } catch {
    return undefined
  }
}

function readTextFile(projectPath: string, relativePath: string): string | null {
  try {
    const fullPath = path.resolve(projectPath, ...relativePath.split('/'))
    const relative = path.relative(path.resolve(projectPath), fullPath)
    if (relative.startsWith('..') || path.isAbsolute(relative)) return null
    if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) return null
    if (fs.statSync(fullPath).size > 256 * 1024) return null
    return fs.readFileSync(fullPath, 'utf8').slice(0, 4000)
  } catch {
    return null
  }
}

function redactExcerpt(text: string): string {
  return text
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+\/-]+=*/gi, '$1[redacted]')
    .replace(
      /\b(password|passwd|secret|token|api[_-]?key|cookie|authorization)\s*[:=]\s*[^\s,;]+/gi,
      '$1=[redacted]',
    )
}

function buildExcerptPreview(toolId: string, selection: ToolSelection): string {
  let raw: string
  if (selection.text !== undefined && selection.text.length > 0) {
    raw = selection.text
    if (selection.comment && !raw.includes(selection.comment)) raw = `${raw} — ${selection.comment}`
  } else if (selection.comment !== undefined && selection.comment.length > 0) {
    const location = [
      selection.path,
      selection.line !== undefined ? String(selection.line) : selection.selector,
    ].filter((part) => part !== undefined && part !== '')
    raw = location.length ? `${location.join(':')} ${selection.comment}` : selection.comment
  } else if (selection.selector !== undefined && selection.selector.length > 0) {
    raw = typeof selection.kind === 'string' ? `${selection.kind} ${selection.selector}` : selection.selector
  } else {
    raw = `${toolId} selection`
  }
  const redacted = redactExcerpt(raw)
  return redacted.length > 1000 ? `${redacted.slice(0, 1000)}…` : redacted
}

function validateJump(jump: Record<string, unknown> | null | undefined): void {
  if (!jump) return
  const proxyCommand = typeof jump.proxyCommand === 'string' ? jump.proxyCommand.trim() : ''
  const hostId = typeof jump.hostId === 'string' ? jump.hostId.trim() : ''
  const address = typeof jump.address === 'string' ? jump.address.trim() : ''
  if (proxyCommand && (hostId || address)) {
    throw validationError(
      '跳板主机与代理命令不能同时配置。',
      'A jump host and a ProxyCommand are mutually exclusive.',
    )
  }
}

function demoFingerprint(host: Pick<SshHostRow, 'address' | 'port' | 'user'>): string {
  return `SHA256:demo-${sha256(`ssh:${host.address}:${host.port}:${host.user}`).slice(0, 24)}`
}

function normalizeBrowserUrl(raw: string): { url: string; hostname: string } {
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw validationError('url 必须是有效的 HTTP(S) 地址。', 'url must be a valid HTTP(S) URL.', { url: raw })
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw validationError('浏览器只允许 http/https 地址。', 'The browser only allows http/https URLs.', { url: raw })
  }
  if (!parsed.hostname) {
    throw validationError('url 必须包含主机名。', 'url must include a hostname.', { url: raw })
  }
  return { url: raw, hostname: parsed.hostname }
}

function maxRecordSeq(records: BrowserRecord[]): number {
  let max = 0
  for (const record of records) {
    const seq = Number(record.seq)
    if (Number.isFinite(seq) && seq > max) max = seq
  }
  return max
}

function pageLoadRecords(
  url: string,
  pageRevision: number,
  startSeq: number,
  consoleText: string,
): BrowserRecord[] {
  return [
    {
      seq: startSeq,
      kind: 'console',
      level: 'info',
      text: consoleText,
      url,
      pageRevision,
    },
    {
      seq: startSeq + 1,
      kind: 'network',
      method: 'GET',
      url,
      status: 200,
      durationMs: 42,
      pageRevision,
    },
  ]
}

function parseGitLog(stdout: string): Array<{ hash: string; author: string; time: string; subject: string }> {
  return stdout
    .split(/\r?\n/)
    .filter((line) => line.length > 0)
    .map((line) => {
      const parts = line.split('\x1f')
      return {
        hash: parts[0] ?? '',
        author: parts[1] ?? '',
        time: parts[2] ?? '',
        subject: parts.slice(3).join('\x1f'),
      }
    })
    .filter((commit) => commit.hash.length > 0)
}

function parsePorcelainStatus(raw: string): Array<{ path: string; status: 'modified' | 'added' | 'deleted' | 'untracked' }> {
  const entries = raw.split('\0')
  const files: Array<{ path: string; status: 'modified' | 'added' | 'deleted' | 'untracked' }> = []
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]
    if (!entry || entry.length < 4) continue
    const code = entry.slice(0, 2)
    const filePath = entry.slice(3)
    const x = code[0] ?? ' '
    const y = code[1] ?? ' '
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      // Rename/copy entries carry the original path in the next NUL field.
      index += 1
    }
    let status: 'modified' | 'added' | 'deleted' | 'untracked'
    if (code === '??') status = 'untracked'
    else if (x === 'A' || y === 'A' || x === 'C') status = 'added'
    else if (x === 'D' || y === 'D') status = 'deleted'
    else status = 'modified'
    if (filePath) files.push({ path: filePath, status })
  }
  return files.sort((left, right) => left.path.localeCompare(right.path))
}

function parseNameStatus(stdout: string): Array<{ path: string; status: string; oldPath?: string }> {
  const files: Array<{ path: string; status: string; oldPath?: string }> = []
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue
    const parts = line.split('\t')
    const rawStatus = parts[0] ?? ''
    const code = rawStatus[0] ?? 'M'
    let status = 'modified'
    if (code === 'A' || code === 'C') status = 'added'
    else if (code === 'D') status = 'deleted'
    else if (code === 'R') status = 'renamed'
    if ((code === 'R' || code === 'C') && parts.length >= 3) {
      files.push({ path: parts[2] ?? '', status, oldPath: parts[1] ?? '' })
    } else if (parts[1]) {
      files.push({ path: parts[1], status })
    }
  }
  return files
}

type GitRunResult = { ok: boolean; stdout: string; stderr: string; status: number | null }

function runGitSafe(projectPath: string, args: string[]): GitRunResult {
  try {
    const stdout = execFileSync('git', args, {
      cwd: projectPath,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
    })
    return { ok: true, stdout, stderr: '', status: 0 }
  } catch (error) {
    const failure = error as {
      status?: number | null
      stdout?: string | Buffer
      stderr?: string | Buffer
      message?: string
    }
    const stdout =
      typeof failure.stdout === 'string'
        ? failure.stdout
        : failure.stdout
          ? failure.stdout.toString('utf8')
          : ''
    const stderr =
      typeof failure.stderr === 'string'
        ? failure.stderr
        : failure.stderr
          ? failure.stderr.toString('utf8')
          : ''
    return {
      ok: false,
      stdout,
      stderr: stderr || failure.message || 'git command failed',
      status: typeof failure.status === 'number' ? failure.status : null,
    }
  }
}

function parseGitScopeQuery(conversationId: string, rawQuery: unknown): StudioScope {
  const query = (rawQuery ?? {}) as Record<string, unknown>
  let base: Record<string, unknown> = {}
  const rawScope = Array.isArray(query.scope) ? query.scope[0] : query.scope
  if (typeof rawScope === 'string' && rawScope.trim()) {
    const text = rawScope.trim()
    if (text.startsWith('{')) {
      try {
        const parsed = JSON.parse(text) as unknown
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object')
        base = parsed as Record<string, unknown>
      } catch {
        throw validationError(
          'scope 查询参数不是有效的 JSON 对象。',
          'The scope query parameter is not a valid JSON object.',
        )
      }
    } else {
      base = { projectId: text }
    }
  } else if (rawScope && typeof rawScope === 'object' && !Array.isArray(rawScope)) {
    base = rawScope as Record<string, unknown>
  }
  for (const key of ['conversationId', 'spaceId', 'projectId', 'worktreeId'] as const) {
    const value = Array.isArray(query[key]) ? query[key][0] : query[key]
    if (typeof value === 'string' && value.trim()) base[key] = value.trim()
  }
  if (base.conversationId === undefined) base.conversationId = conversationId
  return parseWith(scopeBaseSchema, base)
}

function queryString(rawQuery: unknown, key: string): string | undefined {
  const query = (rawQuery ?? {}) as Record<string, unknown>
  const value = Array.isArray(query[key]) ? query[key][0] : query[key]
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export interface StudioToolsDeps {
  db: RelayDatabase
  events: EventBus
}

export class StudioToolsService {
  private readonly journal: ConversationJournal
  private readonly browserHistory = new Map<string, BrowserHistory>()

  constructor(private readonly deps: StudioToolsDeps) {
    ensureStudioToolSchema(deps.db)
    this.journal = new ConversationJournal(deps.db, deps.events)
  }

  private get db(): RelayDatabase {
    return this.deps.db
  }

  private get events(): EventBus {
    return this.deps.events
  }

  // ----- shared helpers ----------------------------------------------------

  private requireConversation(conversationId: string, write: boolean): { id: string; revision: number; state: string } {
    const row = requireStudioConversationRow(this.db, conversationId)
    if (write && row.state !== 'active' && row.state !== 'paused') {
      throw new ApiError(
        409,
        'CONVERSATION_READ_ONLY',
        `会话 ${conversationId} 当前状态为 ${row.state}，只读时不能写操作。`,
        `Conversation ${conversationId} is ${row.state} and cannot be modified.`,
        { conversationId, state: row.state },
      )
    }
    return row
  }

  private resolveScope(
    conversationId: string,
    scope: StudioScope,
    options: { requireProject?: boolean } = {},
  ): ProjectRow | null {
    if (scope.conversationId !== conversationId) {
      throw validationError(
        'scope.conversationId 与请求路径中的会话不一致。',
        'scope.conversationId does not match the conversation in the request path.',
        { conversationId, scopeConversationId: scope.conversationId },
      )
    }
    if (options.requireProject && !scope.projectId) {
      throw validationError('scope.projectId 必填。', 'scope.projectId is required.', { field: 'scope.projectId' })
    }
    if (!scope.projectId) return null
    const project = this.db
      .prepare('SELECT id, code, name, path, branch, writer_lock FROM projects WHERE id = ?')
      .get(scope.projectId) as unknown as ProjectRow | undefined
    if (!project) throw notFound('项目', scope.projectId)
    const member = this.db
      .prepare('SELECT 1 AS ok FROM work_conversation_members WHERE work_conversation_id = ? AND project_id = ?')
      .get(conversationId, scope.projectId) as { ok: number } | undefined
    if (!member) {
      throw new ApiError(
        422,
        'TARGET_SCOPE_MISMATCH',
        `项目 ${scope.projectId} 不在会话 ${conversationId} 的范围内。`,
        `Project ${scope.projectId} is outside conversation ${conversationId}.`,
        { conversationId, projectId: scope.projectId },
      )
    }
    return project
  }

  private emitToolUpdated(conversationId: string, toolId: string, state: string, revision: number): void {
    this.events.emit(
      'studio.tool.updated',
      { conversationId, toolId, state, revision },
      { conversationId },
    )
  }

  private appendProjectActionReceipt(
    conversationId: string,
    actionId: string,
    input: {
      action: string
      actor: TargetKey
      scope: StudioScope
      branch: string
      state: string
      summary: string
      toolId: string
      revision: number
      result?: unknown
    },
  ): void {
    this.journal.appendItem(conversationId, {
      kind: 'activity',
      sourceType: 'project_action',
      sourceId: actionId,
      sourceKey: `project-action:${actionId}`,
      authorRef: input.actor.id,
      body: input.summary,
      payload: {
        actionId,
        action: input.action,
        actor: input.actor,
        scope: input.scope,
        branch: input.branch,
        state: input.state,
        summary: input.summary,
        toolId: input.toolId,
        revision: input.revision,
        ...(input.result !== undefined ? { result: input.result } : {}),
      },
      emit: true,
    })
  }

  // ----- A. project actions ------------------------------------------------

  createProjectAction(conversationId: string, body: z.infer<typeof projectActionSchema>) {
    this.requireConversation(conversationId, true)
    const project = this.resolveScope(conversationId, body.scope, { requireProject: true })!
    requireTarget(
      this.db,
      { kind: body.actor.kind, id: body.actor.id, version: body.actor.version },
      conversationId,
    )

    const action = body.action
    if (body.path !== undefined) safeRelativePath(body.path, 'path')
    if ((action === 'edit' || action === 'undo' || action === 'read') && !body.path) {
      throw validationError(`${action} 需要提供 path。`, `${action} requires path.`, { field: 'path' })
    }
    if (action !== 'edit' && action !== 'undo' && body.change !== undefined) {
      throw validationError('只有 edit 或 undo 可以携带 change。', 'Only edit or undo may carry change.')
    }
    if (action === 'edit' && (!body.change || body.change.value === undefined)) {
      throw validationError('edit 需要 change.key 与 change.value。', 'edit requires change.key and change.value.')
    }
    if (action === 'undo' && !body.change) {
      throw validationError('undo 需要 change.key。', 'undo requires change.key.')
    }

    const change = body.change
      ? { key: body.change.key, ...(body.change.value !== undefined ? { value: body.change.value } : {}) }
      : undefined
    const actionId = makeId('ACT')
    const now = nowIso()
    const indexDigest = sha256(`index:${body.scope.projectId}${body.expectedHead}`)

    if (action === 'edit' || action === 'undo') {
      const filePath = body.path!
      const key = change!.key
      const existing = readJsonKey(project.path, filePath, key)
      const before = existing === undefined ? 'null' : parseValueText(existing)
      const after = action === 'edit' ? parseValueText(change!.value) : 'null'
      const diff = {
        path: filePath,
        before,
        after,
        rows: [
          { kind: 'delete' as const, text: `  ${JSON.stringify(key)}: ${before}` },
          { kind: 'add' as const, text: `  ${JSON.stringify(key)}: ${after}` },
        ],
      }
      const patchHash = sha256(
        JSON.stringify({ action, path: body.path, expectedHead: body.expectedHead, change }),
      )
      this.db
        .prepare(
          `INSERT INTO studio_project_actions(
            id, cid, actor_json, action, state, scope_json, path, expected_head, head_after,
            patch_hash, index_digest, diff, change_json, revision, authorization_id, result_json,
            created_at, updated_at, confirmed_at
          ) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, NULL, ?, ?, ?, ?, 1, NULL, NULL, ?, ?, NULL)`,
        )
        .run(
          actionId,
          conversationId,
          JSON.stringify(body.actor),
          action,
          JSON.stringify(body.scope),
          body.path ?? null,
          body.expectedHead,
          patchHash,
          indexDigest,
          JSON.stringify(diff),
          JSON.stringify(change),
          now,
          now,
        )
      return {
        actionId,
        state: 'pending',
        revision: 1,
        patchHash,
        indexDigest,
        diff,
      }
    }

    const summary =
      action === 'changes'
        ? `查看项目改动（${project.branch}）`
        : action === 'read'
          ? `读取文件 ${body.path}`
          : action === 'test'
            ? `运行检查 ${body.checkId ?? 'test'}：通过`
            : `启动预览（${project.branch}）`
    const toolId = toolIdFor(actionId)
    const result =
      action === 'changes'
        ? { kind: 'changes', branch: project.branch, head: body.expectedHead, files: [] }
        : action === 'read'
          ? {
              kind: 'read',
              path: body.path,
              content: body.path ? readTextFile(project.path, body.path) : null,
            }
          : action === 'test'
            ? {
                kind: 'test',
                simulated: true,
                passed: true,
                checkId: body.checkId ?? 'test',
                checks: [{ id: body.checkId ?? 'test', state: 'passed' }],
              }
            : {
                kind: 'preview',
                simulated: true,
                branch: project.branch,
                head: body.expectedHead,
              }
    const patchHash = sha256(
      JSON.stringify({ action, path: body.path ?? null, expectedHead: body.expectedHead, change: change ?? null }),
    )
    const resultEnvelope = { summary, toolId, branch: project.branch, result }
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO studio_project_actions(
            id, cid, actor_json, action, state, scope_json, path, expected_head, head_after,
            patch_hash, index_digest, diff, change_json, revision, authorization_id, result_json,
            created_at, updated_at, confirmed_at
          ) VALUES (?, ?, ?, ?, 'completed', ?, ?, ?, ?, ?, ?, '', ?, 1, NULL, ?, ?, ?, ?)`,
        )
        .run(
          actionId,
          conversationId,
          JSON.stringify(body.actor),
          action,
          JSON.stringify(body.scope),
          body.path ?? null,
          body.expectedHead,
          body.expectedHead,
          patchHash,
          indexDigest,
          change ? JSON.stringify(change) : null,
          JSON.stringify(resultEnvelope),
          now,
          now,
          now,
        )
      this.appendProjectActionReceipt(conversationId, actionId, {
        action,
        actor: body.actor,
        scope: body.scope,
        branch: project.branch,
        state: 'completed',
        summary,
        toolId,
        revision: 1,
        result,
      })
    })
    this.emitToolUpdated(conversationId, toolId, 'completed', 1)
    return {
      actionId,
      state: 'completed',
      revision: 1,
      scope: body.scope,
      actor: body.actor,
      branch: project.branch,
      summary,
      toolId,
      result,
    }
  }

  confirmProjectAction(
    conversationId: string,
    actionId: string,
    body: z.infer<typeof projectActionConfirmSchema>,
  ) {
    this.requireConversation(conversationId, true)
    const row = this.db
      .prepare('SELECT * FROM studio_project_actions WHERE id = ? AND cid = ?')
      .get(actionId, conversationId) as unknown as ProjectActionRow | undefined
    if (!row) throw notFound('项目动作', actionId)
    if (row.state !== 'pending') {
      throw versionConflict('项目动作已不在待确认状态。', 'The project action is no longer pending.', {
        actionId,
        state: row.state,
      })
    }
    if (
      Number(row.revision) !== Number(body.revision) ||
      row.patch_hash !== body.patchHash ||
      row.index_digest !== body.indexDigest
    ) {
      throw versionConflict(
        '项目动作预览已变化，请重新预览。',
        'The project action preview is stale; preview again.',
        {
          actionId,
          expectedRevision: body.revision,
          currentRevision: Number(row.revision),
          patchHashMatches: row.patch_hash === body.patchHash,
          indexDigestMatches: row.index_digest === body.indexDigest,
        },
      )
    }

    const scope = parseJson<StudioScope>(row.scope_json, { conversationId })
    const actor = parseJson<TargetKey>(row.actor_json, { kind: 'agent', id: '', version: 1 })
    if (scope.conversationId !== conversationId) {
      throw versionConflict('项目动作作用域已失效。', 'The project action scope is no longer valid.', { actionId })
    }
    const project = this.resolveScope(conversationId, scope, { requireProject: true })!
    requireTarget(
      this.db,
      { kind: actor.kind, id: actor.id, version: actor.version },
      conversationId,
    )
    if (project.writer_lock) {
      throw new ApiError(
        409,
        'WRITER_LOCK_CONFLICT',
        `项目 ${project.code} 的写锁由 ${project.writer_lock} 持有。`,
        `Project ${project.code} is write-locked by ${project.writer_lock}.`,
        { projectId: project.id, writerLock: project.writer_lock },
      )
    }

    const nextRevision = Number(row.revision) + 1
    const toolId = toolIdFor(actionId)
    const change = parseJson<{ key: string; value?: unknown } | null>(row.change_json, null)
    const summary = row.action === 'edit' ? `修改 ${row.path ?? ''}`.trim() : `撤销修改 ${row.path ?? ''}`.trim()
    const result = {
      kind: row.action,
      path: row.path,
      change,
      simulated: true,
      applied: true,
    }
    const resultEnvelope = { summary, toolId, branch: project.branch, result }
    const now = nowIso()
    this.db.transaction(() => {
      const updated = this.db
        .prepare(
          `UPDATE studio_project_actions
           SET state = 'completed', revision = ?, head_after = ?, authorization_id = ?, result_json = ?,
               updated_at = ?, confirmed_at = ?
           WHERE id = ? AND cid = ? AND state = 'pending' AND revision = ?`,
        )
        .run(
          nextRevision,
          row.expected_head,
          body.authorizationId,
          JSON.stringify(resultEnvelope),
          now,
          now,
          actionId,
          conversationId,
          Number(row.revision),
        )
      if (Number(updated.changes) !== 1) {
        throw versionConflict('项目动作已被其他请求确认。', 'The project action was confirmed concurrently.', {
          actionId,
        })
      }
      this.appendProjectActionReceipt(conversationId, actionId, {
        action: row.action,
        actor,
        scope,
        branch: project.branch,
        state: 'completed',
        summary,
        toolId,
        revision: nextRevision,
        result,
      })
    })
    this.emitToolUpdated(conversationId, toolId, 'completed', nextRevision)
    return {
      actionId,
      state: 'completed',
      scope,
      actor,
      branch: project.branch,
      revision: nextRevision,
      summary,
      toolId,
    }
  }

  getProjectAction(conversationId: string, actionId: string) {
    this.requireConversation(conversationId, false)
    const row = this.db
      .prepare('SELECT * FROM studio_project_actions WHERE id = ? AND cid = ?')
      .get(actionId, conversationId) as unknown as ProjectActionRow | undefined
    if (!row) throw notFound('项目动作', actionId)
    const scope = parseJson<StudioScope>(row.scope_json, { conversationId })
    const actor = parseJson<TargetKey>(row.actor_json, { kind: 'agent', id: '', version: 1 })
    const envelope = parseJson<{
      summary?: string
      toolId?: string
      branch?: string
      result?: unknown
    } | null>(row.result_json, null)
    const project = scope.projectId
      ? (this.db.prepare('SELECT branch FROM projects WHERE id = ?').get(scope.projectId) as
          | { branch: string }
          | undefined)
      : undefined
    return {
      actionId: row.id,
      conversationId: row.cid,
      action: row.action,
      state: row.state,
      revision: Number(row.revision),
      scope,
      actor,
      path: row.path,
      expectedHead: row.expected_head,
      headAfter: row.head_after,
      patchHash: row.patch_hash,
      indexDigest: row.index_digest,
      diff: row.diff ? parseJson<unknown>(row.diff, null) : null,
      change: parseJson<unknown>(row.change_json, null),
      authorizationId: row.authorization_id,
      branch: envelope?.branch ?? project?.branch ?? null,
      summary: envelope?.summary ?? null,
      toolId: envelope?.toolId ?? null,
      result: envelope?.result ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      confirmedAt: row.confirmed_at,
    }
  }

  // ----- B. terminals & tool excerpts -------------------------------------

  createTerminal(conversationId: string, body: z.infer<typeof terminalCreateSchema>) {
    this.requireConversation(conversationId, true)
    this.resolveScope(conversationId, body.scope)
    if (body.hostId) {
      const host = this.db.prepare('SELECT id FROM studio_ssh_hosts WHERE id = ?').get(body.hostId) as
        | { id: string }
        | undefined
      if (!host) throw notFound('SSH 主机', body.hostId)
    }
    const terminalId = makeId('TRM')
    const now = nowIso()
    const shell = body.shell ?? 'powershell'
    const cols = body.cols ?? 80
    const rows = body.rows ?? 24
    this.db
      .prepare(
        `INSERT INTO studio_terminals(
          id, cid, scope_json, shell, host_id, state, seq, cols, rows, buffer, created_at, updated_at, closed_at
        ) VALUES (?, ?, ?, ?, ?, 'running', 0, ?, ?, '', ?, ?, NULL)`,
      )
      .run(
        terminalId,
        conversationId,
        JSON.stringify(body.scope),
        shell,
        body.hostId ?? null,
        cols,
        rows,
        now,
        now,
      )
    this.emitToolUpdated(conversationId, terminalId, 'running', 1)
    return { terminalId, state: 'running', seq: 0 }
  }

  getTerminal(conversationId: string, terminalId: string, query: z.infer<typeof terminalQuerySchema>) {
    this.requireConversation(conversationId, false)
    const row = this.db
      .prepare('SELECT * FROM studio_terminals WHERE id = ? AND cid = ?')
      .get(terminalId, conversationId) as unknown as TerminalRow | undefined
    if (!row) throw notFound('终端', terminalId)
    const after = query.after ?? 0
    const buffer = row.buffer ?? ''
    const output = after <= 0 ? buffer : buffer.slice(after)
    return {
      terminalId: row.id,
      state: row.state,
      seq: Number(row.seq),
      output,
    }
  }

  terminalAction(conversationId: string, terminalId: string, body: z.infer<typeof terminalActionSchema>) {
    this.requireConversation(conversationId, true)
    const row = this.db
      .prepare('SELECT * FROM studio_terminals WHERE id = ? AND cid = ?')
      .get(terminalId, conversationId) as unknown as TerminalRow | undefined
    if (!row) throw notFound('终端', terminalId)
    const currentSeq = Number(row.seq)
    if (Number(body.seq) !== currentSeq) {
      throw versionConflict('终端输入序号已过期。', 'The terminal sequence is stale.', {
        terminalId,
        expectedSeq: body.seq,
        currentSeq,
      })
    }
    if (row.state === 'closed' && body.action !== 'close') {
      throw invalidState('终端已关闭。', 'The terminal is closed.', { terminalId })
    }
    const now = nowIso()
    const nextSeq = currentSeq + 1
    let nextState = row.state
    if (body.action === 'input') {
      if (body.data === undefined) {
        throw validationError('input 动作需要 data。', 'The input action requires data.', { field: 'data' })
      }
      this.db
        .prepare('UPDATE studio_terminals SET buffer = ?, seq = ?, updated_at = ? WHERE id = ?')
        .run(`${row.buffer ?? ''}${body.data}`, nextSeq, now, terminalId)
    } else if (body.action === 'resize') {
      if (body.cols === undefined && body.rows === undefined) {
        throw validationError('resize 动作需要 cols 或 rows。', 'The resize action requires cols or rows.')
      }
      const cols = body.cols ?? Number(row.cols)
      const rows = body.rows ?? Number(row.rows)
      this.db
        .prepare('UPDATE studio_terminals SET cols = ?, rows = ?, seq = ?, updated_at = ? WHERE id = ?')
        .run(cols, rows, nextSeq, now, terminalId)
    } else {
      nextState = 'closed'
      this.db
        .prepare(
          `UPDATE studio_terminals
           SET state = 'closed', seq = ?, updated_at = ?, closed_at = COALESCE(closed_at, ?)
           WHERE id = ?`,
        )
        .run(nextSeq, now, now, terminalId)
    }
    this.emitToolUpdated(conversationId, terminalId, nextState, nextSeq)
    return { terminalId, state: nextState, seq: nextSeq }
  }

  createToolExcerpt(conversationId: string, body: z.infer<typeof toolExcerptSchema>) {
    this.requireConversation(conversationId, true)
    this.resolveScope(conversationId, body.scope)
    const preview = buildExcerptPreview(body.toolId, body.selection)
    const excerptId = makeId('EX')
    const now = nowIso()
    this.db
      .prepare(
        `INSERT INTO studio_tool_excerpts(
          id, cid, scope_json, tool_id, tool_revision, selection_json, preview, revision, state, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'active', ?, ?)`,
      )
      .run(
        excerptId,
        conversationId,
        JSON.stringify(body.scope),
        body.toolId,
        body.revision,
        JSON.stringify(body.selection),
        preview,
        now,
        now,
      )
    return { excerptId, revision: 1, preview }
  }

  // ----- C. SSH hosts, connections & forwards -----------------------------

  private requireSshHost(hostId: string): SshHostRow {
    const row = this.db.prepare('SELECT * FROM studio_ssh_hosts WHERE id = ?').get(hostId) as unknown as
      | SshHostRow
      | undefined
    if (!row) throw notFound('SSH 主机', hostId)
    return row
  }

  private mapSshHost(row: SshHostRow) {
    return {
      hostId: row.id,
      id: row.id,
      name: row.name,
      address: row.address,
      port: Number(row.port),
      user: row.user,
      auth: row.auth,
      credentialRef: row.credential_ref ? 'configured' : null,
      credentialConfigured: Boolean(row.credential_ref),
      dir: row.dir,
      jump: parseJson<Record<string, unknown> | null>(row.jump_json, null),
      version: Number(row.version),
      fingerprint: row.fingerprint,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  private assertSshHostUnique(
    excludeId: string | null,
    name: string,
    address: string,
    port: number,
    user: string,
  ): void {
    const duplicate = this.db
      .prepare(
        `SELECT id FROM studio_ssh_hosts
         WHERE id != ?
           AND (lower(name) = lower(?) OR (lower(address) = lower(?) AND port = ? AND lower("user") = lower(?)))
         LIMIT 1`,
      )
      .get(excludeId ?? '', name, address, port, user) as { id: string } | undefined
    if (duplicate) {
      throw new ApiError(
        409,
        'RESOURCE_IN_USE',
        `SSH 主机 ${name} 与已有主机重复。`,
        `SSH host ${name} duplicates an existing host.`,
        { hostId: duplicate.id },
      )
    }
  }

  listSshHosts() {
    const rows = this.db
      .prepare('SELECT * FROM studio_ssh_hosts ORDER BY lower(name) ASC, id ASC')
      .all() as unknown as SshHostRow[]
    return { items: rows.map((row) => this.mapSshHost(row)) }
  }

  getSshHost(hostId: string) {
    return this.mapSshHost(this.requireSshHost(hostId))
  }

  createSshHost(body: z.infer<typeof sshHostCreateSchema>) {
    const port = body.port ?? 22
    if (/\s/.test(body.address)) {
      throw validationError('address 不能包含空白字符。', 'address must not contain whitespace.', {
        field: 'address',
      })
    }
    validateJump(body.jump)
    this.assertSshHostUnique(null, body.name, body.address, port, body.user)
    const hostId = makeId('HOST')
    const now = nowIso()
    const credentialRef =
      body.credentialRef === undefined || body.credentialRef === null || body.credentialRef === ''
        ? null
        : body.credentialRef
    this.db
      .prepare(
        `INSERT INTO studio_ssh_hosts(
          id, name, address, port, "user", auth, credential_ref, dir, jump_json, version, fingerprint, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NULL, ?, ?)`,
      )
      .run(
        hostId,
        body.name,
        body.address,
        port,
        body.user,
        body.auth,
        credentialRef,
        body.dir ?? null,
        body.jump ? JSON.stringify(body.jump) : null,
        now,
        now,
      )
    return this.getSshHost(hostId)
  }

  updateSshHost(hostId: string, body: z.infer<typeof sshHostPatchSchema>) {
    const row = this.requireSshHost(hostId)
    if (Number(row.version) !== Number(body.expectedVersion)) {
      throw versionConflict('SSH 主机版本已变化。', 'The SSH host version is stale.', {
        hostId,
        expectedVersion: body.expectedVersion,
        currentVersion: Number(row.version),
      })
    }
    const name = body.name ?? row.name
    const address = body.address ?? row.address
    if (/\s/.test(address)) {
      throw validationError('address 不能包含空白字符。', 'address must not contain whitespace.', {
        field: 'address',
      })
    }
    const port = body.port ?? Number(row.port)
    const user = body.user ?? row.user
    const auth = body.auth ?? row.auth
    if (body.jump !== undefined) validateJump(body.jump)
    this.assertSshHostUnique(hostId, name, address, port, user)
    let credentialRef = row.credential_ref
    if (body.credentialRef !== undefined) {
      if (body.credentialRef === null || body.credentialRef === '') credentialRef = null
      else if (body.credentialRef !== 'configured') credentialRef = body.credentialRef
    }
    const dir = body.dir === undefined ? row.dir : body.dir
    const jumpJson =
      body.jump === undefined ? row.jump_json : body.jump === null ? null : JSON.stringify(body.jump)
    const targetChanged =
      address !== row.address || port !== Number(row.port) || user !== row.user
    const fingerprint = targetChanged ? null : row.fingerprint
    const nextVersion = Number(row.version) + 1
    const now = nowIso()
    this.db
      .prepare(
        `UPDATE studio_ssh_hosts
         SET name = ?, address = ?, port = ?, "user" = ?, auth = ?, credential_ref = ?, dir = ?,
             jump_json = ?, version = ?, fingerprint = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        name,
        address,
        port,
        user,
        auth,
        credentialRef,
        dir,
        jumpJson,
        nextVersion,
        fingerprint,
        now,
        hostId,
      )
    return this.getSshHost(hostId)
  }

  deleteSshHost(hostId: string, expectedVersion?: number) {
    const row = this.requireSshHost(hostId)
    if (expectedVersion !== undefined && Number(expectedVersion) !== Number(row.version)) {
      throw versionConflict('SSH 主机版本已变化。', 'The SSH host version is stale.', {
        hostId,
        expectedVersion,
        currentVersion: Number(row.version),
      })
    }
    const active = this.db
      .prepare(
        "SELECT id FROM studio_ssh_connections WHERE host_id = ? AND state NOT IN ('closed','disconnected') LIMIT 1",
      )
      .get(hostId) as { id: string } | undefined
    if (active) {
      throw new ApiError(
        409,
        'RESOURCE_IN_USE',
        '该 SSH 主机仍被活动连接使用。',
        'This SSH host is still used by an active connection.',
        { hostId, connectionId: active.id },
      )
    }
    this.db.prepare('DELETE FROM studio_ssh_hosts WHERE id = ?').run(hostId)
    return { removed: true }
  }

  testSshHost(hostId: string, body: z.infer<typeof sshHostTestSchema>) {
    const row = this.requireSshHost(hostId)
    if (Number(row.version) !== Number(body.expectedVersion)) {
      throw versionConflict('SSH 主机版本已变化。', 'The SSH host version is stale.', {
        hostId,
        expectedVersion: body.expectedVersion,
        currentVersion: Number(row.version),
      })
    }
    const computed = demoFingerprint(row)
    const fingerprint = row.fingerprint ?? computed
    if (!row.fingerprint) {
      this.db
        .prepare('UPDATE studio_ssh_hosts SET fingerprint = ?, updated_at = ? WHERE id = ?')
        .run(fingerprint, nowIso(), hostId)
    }
    return { state: 'ok', fingerprint, latencyMs: 12, reason: null }
  }

  createSshConnection(conversationId: string, body: z.infer<typeof sshConnectSchema>) {
    this.requireConversation(conversationId, true)
    this.resolveScope(conversationId, body.scope, { requireProject: true })
    const host = this.requireSshHost(body.hostId)
    if (Number(host.version) !== Number(body.expectedVersion)) {
      throw versionConflict('SSH 主机版本已变化。', 'The SSH host version is stale.', {
        hostId: body.hostId,
        expectedVersion: body.expectedVersion,
        currentVersion: Number(host.version),
      })
    }
    if (host.fingerprint && host.fingerprint !== body.fingerprint) {
      throw versionConflict('SSH 主机指纹已变化，已阻断连接。', 'The SSH host fingerprint changed; connection blocked.', {
        hostId: body.hostId,
        expectedFingerprint: host.fingerprint,
        providedFingerprint: body.fingerprint,
      })
    }
    if (!host.fingerprint) {
      this.db
        .prepare('UPDATE studio_ssh_hosts SET fingerprint = ?, updated_at = ? WHERE id = ?')
        .run(body.fingerprint, nowIso(), body.hostId)
    }
    const connectionId = makeId('SSH')
    const now = nowIso()
    this.db
      .prepare(
        `INSERT INTO studio_ssh_connections(
          id, cid, host_id, scope_json, state, fingerprint, version, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'connected', ?, 1, ?, ?)`,
      )
      .run(
        connectionId,
        conversationId,
        body.hostId,
        JSON.stringify(body.scope),
        body.fingerprint,
        now,
        now,
      )
    this.emitToolUpdated(conversationId, connectionId, 'connected', 1)
    return { connectionId, state: 'connected' }
  }

  private requireSshConnection(conversationId: string, connectionId: string): SshConnectionRow {
    const row = this.db
      .prepare('SELECT * FROM studio_ssh_connections WHERE id = ? AND cid = ?')
      .get(connectionId, conversationId) as unknown as SshConnectionRow | undefined
    if (!row) throw notFound('SSH 连接', connectionId)
    return row
  }

  getSshConnection(conversationId: string, connectionId: string) {
    this.requireConversation(conversationId, false)
    const row = this.requireSshConnection(conversationId, connectionId)
    const forwards = this.db
      .prepare('SELECT * FROM studio_ssh_forwards WHERE connection_id = ? ORDER BY created_at ASC, id ASC')
      .all(connectionId) as unknown as SshForwardRow[]
    return {
      connectionId: row.id,
      hostId: row.host_id,
      scope: parseJson<StudioScope>(row.scope_json, { conversationId }),
      state: row.state,
      fingerprint: row.fingerprint,
      version: Number(row.version),
      forwards: forwards.map((forward) => ({
        forwardId: forward.id,
        localPort: Number(forward.local_port),
        remotePort: Number(forward.remote_port),
        state: forward.state,
      })),
    }
  }

  deleteSshConnection(conversationId: string, connectionId: string) {
    this.requireConversation(conversationId, true)
    const row = this.requireSshConnection(conversationId, connectionId)
    const now = nowIso()
    const nextVersion = row.state === 'closed' ? Number(row.version) : Number(row.version) + 1
    this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE studio_ssh_connections
           SET state = 'closed', version = ?, updated_at = ?
           WHERE id = ? AND cid = ?`,
        )
        .run(nextVersion, now, connectionId, conversationId)
      this.db
        .prepare(
          `UPDATE studio_ssh_forwards
           SET state = 'stopped', updated_at = ?
           WHERE connection_id = ? AND state = 'active'`,
        )
        .run(now, connectionId)
    })
    this.emitToolUpdated(conversationId, connectionId, 'closed', nextVersion)
    return { removed: true }
  }

  createSshForward(conversationId: string, connectionId: string, body: z.infer<typeof sshForwardSchema>) {
    this.requireConversation(conversationId, true)
    const connection = this.requireSshConnection(conversationId, connectionId)
    if (connection.state !== 'connected') {
      throw invalidState('SSH 连接已关闭，不能新增转发。', 'The SSH connection is closed.', {
        connectionId,
        state: connection.state,
      })
    }
    const conflict = this.db
      .prepare("SELECT id FROM studio_ssh_forwards WHERE local_port = ? AND state = 'active' LIMIT 1")
      .get(body.localPort) as { id: string } | undefined
    if (conflict) {
      throw new ApiError(
        409,
        'RESOURCE_IN_USE',
        `本地端口 ${body.localPort} 已被占用。`,
        `Local port ${body.localPort} is already in use.`,
        { localPort: body.localPort, forwardId: conflict.id },
      )
    }
    const forwardId = makeId('FWD')
    const now = nowIso()
    this.db
      .prepare(
        `INSERT INTO studio_ssh_forwards(
          id, connection_id, local_port, remote_port, state, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'active', ?, ?)`,
      )
      .run(forwardId, connectionId, body.localPort, body.remotePort, now, now)
    this.emitToolUpdated(conversationId, forwardId, 'active', 1)
    return { forwardId, state: 'active', localHost: '127.0.0.1' }
  }

  deleteSshForward(conversationId: string, connectionId: string, forwardId: string) {
    this.requireConversation(conversationId, true)
    this.requireSshConnection(conversationId, connectionId)
    const row = this.db
      .prepare('SELECT * FROM studio_ssh_forwards WHERE id = ? AND connection_id = ?')
      .get(forwardId, connectionId) as unknown as SshForwardRow | undefined
    if (!row) throw notFound('SSH 转发', forwardId)
    if (row.state === 'active') {
      this.db
        .prepare("UPDATE studio_ssh_forwards SET state = 'stopped', updated_at = ? WHERE id = ?")
        .run(nowIso(), forwardId)
    }
    this.emitToolUpdated(conversationId, forwardId, 'stopped', 2)
    return { removed: true, state: 'stopped' }
  }

  // ----- D. Git ------------------------------------------------------------

  private ensureGitRepo(project: ProjectRow): void {
    if (!fs.existsSync(project.path)) {
      throw new ApiError(
        409,
        'NOT_A_GIT_REPO',
        `项目 ${project.code} 的路径不存在。`,
        `Project ${project.code} path does not exist.`,
        { projectId: project.id, path: project.path },
      )
    }
    const probe = runGitSafe(project.path, ['rev-parse', '--is-inside-work-tree'])
    if (!probe.ok || probe.stdout.trim() !== 'true') {
      throw new ApiError(
        409,
        'NOT_A_GIT_REPO',
        `项目 ${project.code} 不是 Git 仓库。`,
        `Project ${project.code} is not a Git repository.`,
        { projectId: project.id, path: project.path },
      )
    }
  }

  private gitStatusInfo(project: ProjectRow) {
    this.ensureGitRepo(project)
    const headRes = runGitSafe(project.path, ['rev-parse', '--verify', 'HEAD'])
    const head = headRes.ok ? headRes.stdout.trim() : ''
    const branchRes = runGitSafe(project.path, ['symbolic-ref', '--short', '-q', 'HEAD'])
    let branch = branchRes.ok ? branchRes.stdout.trim() : ''
    if (!branch) branch = head ? 'HEAD' : 'main'
    const statusRes = runGitSafe(project.path, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
    const files = parsePorcelainStatus(statusRes.ok ? statusRes.stdout : '')
    const indexDigest = sha256(`index:${project.id}${head}`)
    return {
      branch,
      head,
      indexDigest,
      clean: files.length === 0,
      dirty: files.length > 0,
      files,
    }
  }

  private requireGitProject(conversationId: string, scope: StudioScope): ProjectRow {
    const project = this.resolveScope(conversationId, scope, { requireProject: true })!
    this.ensureGitRepo(project)
    return project
  }

  gitStatus(conversationId: string, scope: StudioScope) {
    this.requireConversation(conversationId, false)
    const project = this.requireGitProject(conversationId, scope)
    return this.gitStatusInfo(project)
  }

  gitDiff(conversationId: string, scope: StudioScope, filePath?: string) {
    this.requireConversation(conversationId, false)
    const project = this.requireGitProject(conversationId, scope)
    const targetPath = filePath !== undefined ? safeRelativePath(filePath, 'path') : undefined
    const info = this.gitStatusInfo(project)
    const pathArgs = targetPath ? ['--', targetPath] : []
    const diffArgs = info.head
      ? ['diff', 'HEAD', '--no-color', ...pathArgs]
      : ['diff', '--no-color', ...pathArgs]
    let diffRes = runGitSafe(project.path, diffArgs)
    if (!diffRes.ok && info.head) {
      diffRes = runGitSafe(project.path, ['diff', '--no-color', ...pathArgs])
    }
    if (!diffRes.ok) {
      throw new ApiError(
        409,
        'ACTION_NOT_READY',
        '读取 Git 补丁失败。',
        'Failed to read the Git diff.',
        { stderr: diffRes.stderr.slice(0, 2000) },
      )
    }
    const numstatArgs = info.head
      ? ['diff', 'HEAD', '--numstat', '--no-color', ...pathArgs]
      : ['diff', '--numstat', '--no-color', ...pathArgs]
    const numstatRes = runGitSafe(project.path, numstatArgs)
    const stats = new Map<string, { additions?: number; deletions?: number }>()
    if (numstatRes.ok) {
      for (const line of numstatRes.stdout.split(/\r?\n/)) {
        if (!line.trim()) continue
        const parts = line.split('\t')
        if (parts.length < 3) continue
        const additions = parts[0] === '-' ? undefined : Number(parts[0])
        const deletions = parts[1] === '-' ? undefined : Number(parts[1])
        const name = parts.slice(2).join('\t')
        stats.set(name, {
          ...(additions !== undefined && Number.isFinite(additions) ? { additions } : {}),
          ...(deletions !== undefined && Number.isFinite(deletions) ? { deletions } : {}),
        })
      }
    }
    const files = info.files
      .filter(
        (file) =>
          !targetPath || file.path === targetPath || file.path.startsWith(`${targetPath.replace(/\/+$/, '')}/`),
      )
      .map((file) => ({ ...file, ...(stats.get(file.path) ?? {}) }))
    return {
      branch: info.branch,
      head: info.head,
      indexDigest: info.indexDigest,
      diff: diffRes.stdout,
      files,
    }
  }

  gitHistory(conversationId: string, scope: StudioScope, limit: number) {
    this.requireConversation(conversationId, false)
    const project = this.requireGitProject(conversationId, scope)
    const info = this.gitStatusInfo(project)
    let commits: Array<{ hash: string; author: string; time: string; subject: string }> = []
    if (info.head) {
      const logRes = runGitSafe(project.path, [
        'log',
        `-n`,
        String(limit),
        '--pretty=format:%H%x1f%an%x1f%aI%x1f%s',
      ])
      if (logRes.ok) commits = parseGitLog(logRes.stdout)
    }
    return {
      branch: info.branch,
      head: info.head,
      indexDigest: info.indexDigest,
      commits,
    }
  }

  private assertGitActionOk(result: GitRunResult, message: string, details: Record<string, unknown> = {}): void {
    if (result.ok) return
    throw new ApiError(
      409,
      'ACTION_NOT_READY',
      message,
      message,
      { ...details, stderr: result.stderr.slice(0, 2000) },
    )
  }

  private checkoutBranch(project: ProjectRow, branch: string): void {
    safeGitRef(branch, 'branch', 120)
    const exists = runGitSafe(project.path, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])
    if (!exists.ok) {
      throw new ApiError(
        409,
        'ACTION_NOT_READY',
        `分支 ${branch} 不存在。`,
        `Branch ${branch} does not exist.`,
        { branch },
      )
    }
    const checkout = runGitSafe(project.path, ['checkout', branch])
    this.assertGitActionOk(checkout, `切换到分支 ${branch} 失败。`, { branch })
  }

  gitAction(conversationId: string, body: z.infer<typeof gitActionSchema>) {
    this.requireConversation(conversationId, true)
    const project = this.requireGitProject(conversationId, body.scope)
    if (project.writer_lock) {
      throw new ApiError(
        409,
        'WRITER_LOCK_CONFLICT',
        `项目 ${project.code} 的写锁由 ${project.writer_lock} 持有。`,
        `Project ${project.code} is write-locked by ${project.writer_lock}.`,
        { projectId: project.id, writerLock: project.writer_lock },
      )
    }
    const action = body.action
    let paths: string[] = []
    if (body.paths !== undefined) {
      paths = body.paths.map((entry) => safeRelativePath(entry, 'paths'))
    }
    if (body.branch !== undefined) safeGitRef(body.branch, 'branch', 120)

    const current = this.gitStatusInfo(project)
    if (body.expectedHead !== current.head) {
      throw versionConflict('Git HEAD 已变化，请重新读取状态。', 'Git HEAD changed; reload the status.', {
        expectedHead: body.expectedHead,
        currentHead: current.head,
      })
    }
    if (body.indexDigest !== current.indexDigest) {
      throw versionConflict('Git 索引摘要已变化，请重新读取状态。', 'The Git index digest is stale; reload the status.', {
        expectedIndexDigest: body.indexDigest,
        currentIndexDigest: current.indexDigest,
      })
    }

    if (action === 'create_branch') {
      if (!body.branch) throw validationError('create_branch 需要 branch。', 'create_branch requires branch.')
      const branch = body.branch
      const exists = runGitSafe(project.path, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])
      if (exists.ok) {
        throw new ApiError(
          409,
          'RESOURCE_IN_USE',
          `分支 ${branch} 已存在。`,
          `Branch ${branch} already exists.`,
          { branch },
        )
      }
      const created = runGitSafe(project.path, ['branch', '--', branch])
      this.assertGitActionOk(created, `创建分支 ${branch} 失败。`, { branch })
      const info = this.gitStatusInfo(project)
      return {
        branch: info.branch,
        head: info.head,
        indexDigest: info.indexDigest,
        summary: `创建分支 ${branch}`,
        createdBranch: branch,
      }
    }

    if (action === 'stage' || action === 'unstage') {
      if (paths.length === 0) {
        throw validationError(`${action} 需要提供 paths。`, `${action} requires paths.`, { field: 'paths' })
      }
      const result =
        action === 'stage'
          ? runGitSafe(project.path, ['add', '--', ...paths])
          : runGitSafe(project.path, ['reset', '-q', 'HEAD', '--', ...paths])
      this.assertGitActionOk(
        result,
        action === 'stage' ? '暂存文件失败。' : '取消暂存失败。',
        { paths },
      )
      const info = this.gitStatusInfo(project)
      return {
        branch: info.branch,
        head: info.head,
        indexDigest: info.indexDigest,
        summary: action === 'stage' ? `暂存 ${paths.length} 个文件` : `取消暂存 ${paths.length} 个文件`,
        paths,
      }
    }

    if (action === 'commit') {
      const message = body.message?.trim() ?? ''
      if (!message) throw validationError('commit 需要 message。', 'commit requires message.', { field: 'message' })
      const stagedDiff = runGitSafe(project.path, ['diff', '--cached', '--quiet'])
      if (stagedDiff.ok) {
        throw new ApiError(
          409,
          'ACTION_NOT_READY',
          '没有已暂存的改动可以提交。',
          'There are no staged changes to commit.',
          { action },
        )
      }
      if (stagedDiff.status !== 1) {
        throw new ApiError(
          409,
          'ACTION_NOT_READY',
          '检查暂存区失败。',
          'Failed to inspect the index.',
          { stderr: stagedDiff.stderr.slice(0, 2000) },
        )
      }
      const committed = runGitSafe(project.path, ['commit', '-m', message])
      this.assertGitActionOk(committed, '提交失败。', { action })
      const info = this.gitStatusInfo(project)
      return {
        branch: info.branch,
        head: info.head,
        indexDigest: info.indexDigest,
        summary: `提交 ${message}`,
        commit: info.head,
      }
    }

    if (action === 'switch_branch') {
      if (!body.branch) throw validationError('switch_branch 需要 branch。', 'switch_branch requires branch.')
      this.checkoutBranch(project, body.branch)
      const info = this.gitStatusInfo(project)
      return {
        branch: info.branch,
        head: info.head,
        indexDigest: info.indexDigest,
        summary: `切换到分支 ${body.branch}`,
      }
    }

    // switch_tree: optionally switch to the requested branch, otherwise report the current tree.
    if (body.branch) {
      this.checkoutBranch(project, body.branch)
    }
    const info = this.gitStatusInfo(project)
    return {
      branch: info.branch,
      head: info.head,
      indexDigest: info.indexDigest,
      summary: body.branch ? `切换工作树到 ${body.branch}` : '切换工作树',
    }
  }

  gitCompare(conversationId: string, scope: StudioScope, base: string, head: string) {
    this.requireConversation(conversationId, false)
    const project = this.requireGitProject(conversationId, scope)
    const baseRef = safeGitRef(base, 'base')
    const headRef = safeGitRef(head, 'head')
    const resolveCommit = (ref: string): string => {
      const resolved = runGitSafe(project.path, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])
      if (!resolved.ok || !resolved.stdout.trim()) {
        throw notFound('Git 提交或分支', ref)
      }
      return resolved.stdout.trim()
    }
    const baseCommit = resolveCommit(baseRef)
    const headCommit = resolveCommit(headRef)
    let commits: Array<{ hash: string; author: string; time: string; subject: string }> = []
    if (baseCommit !== headCommit) {
      const logRes = runGitSafe(project.path, [
        'log',
        '--pretty=format:%H%x1f%an%x1f%aI%x1f%s',
        `${baseCommit}..${headCommit}`,
      ])
      if (logRes.ok) commits = parseGitLog(logRes.stdout)
    }
    let files: Array<{ path: string; status: string; oldPath?: string }> = []
    if (baseCommit !== headCommit) {
      const diffRes = runGitSafe(project.path, [
        'diff',
        '--name-status',
        '--no-color',
        `${baseCommit}...${headCommit}`,
      ])
      if (diffRes.ok) files = parseNameStatus(diffRes.stdout)
    }
    return { baseCommit, headCommit, commits, files }
  }

  // ----- E. Browsers -------------------------------------------------------

  private requireBrowser(conversationId: string, browserId: string): BrowserRow {
    const row = this.db
      .prepare('SELECT * FROM studio_browsers WHERE id = ? AND cid = ?')
      .get(browserId, conversationId) as unknown as BrowserRow | undefined
    if (!row) throw notFound('浏览器', browserId)
    return row
  }

  private browserView(row: BrowserRow) {
    return {
      browserId: row.id,
      pageRevision: Number(row.page_revision),
      title: row.title,
      url: row.url,
      state: row.state,
    }
  }

  private browserRecordsList(row: BrowserRow): BrowserRecord[] {
    return parseJson<BrowserRecord[]>(row.records_json, [])
  }

  private getBrowserHistory(browserId: string, currentUrl: string): BrowserHistory {
    const existing = this.browserHistory.get(browserId)
    if (existing) return existing
    const fresh = { entries: [currentUrl], index: 0 }
    this.browserHistory.set(browserId, fresh)
    return fresh
  }

  createBrowser(conversationId: string, body: z.infer<typeof browserCreateSchema>) {
    this.requireConversation(conversationId, true)
    this.resolveScope(conversationId, body.scope)
    const normalized = normalizeBrowserUrl(body.url)
    const browserId = makeId('BRW')
    const now = nowIso()
    const records = pageLoadRecords(normalized.url, 1, 1, 'page loaded')
    this.db
      .prepare(
        `INSERT INTO studio_browsers(
          id, cid, scope_json, url, title, page_revision, state, records_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 1, 'open', ?, ?, ?)`,
      )
      .run(
        browserId,
        conversationId,
        JSON.stringify(body.scope),
        normalized.url,
        normalized.hostname,
        JSON.stringify(records),
        now,
        now,
      )
    this.browserHistory.set(browserId, { entries: [normalized.url], index: 0 })
    this.emitToolUpdated(conversationId, browserId, 'open', 1)
    return {
      browserId,
      pageRevision: 1,
      title: normalized.hostname,
      url: normalized.url,
    }
  }

  getBrowser(conversationId: string, browserId: string) {
    this.requireConversation(conversationId, false)
    return this.browserView(this.requireBrowser(conversationId, browserId))
  }

  browserAction(conversationId: string, browserId: string, body: z.infer<typeof browserActionSchema>) {
    this.requireConversation(conversationId, true)
    const row = this.requireBrowser(conversationId, browserId)
    const currentRevision = Number(row.page_revision)
    if (Number(body.pageRevision) !== currentRevision) {
      throw versionConflict('浏览器页面修订已过期，请重新选取。', 'The browser page revision is stale; reselect.', {
        browserId,
        expectedPageRevision: body.pageRevision,
        currentPageRevision: currentRevision,
      })
    }
    if (row.state === 'closed' && body.action !== 'close') {
      throw invalidState('浏览器已关闭。', 'The browser is closed.', { browserId })
    }

    const now = nowIso()
    let url = row.url
    let title = row.title
    let state = row.state
    let pageRevision = currentRevision
    let records = this.browserRecordsList(row)
    let selection: { selector?: string | null; comment?: string; pageRevision: number } | undefined

    const loadPage = (nextUrl: string, consoleText: string) => {
      url = nextUrl
      title = new URL(nextUrl).hostname
      pageRevision = currentRevision + 1
      records = [
        ...records,
        ...pageLoadRecords(nextUrl, pageRevision, maxRecordSeq(records) + 1, consoleText),
      ]
    }

    if (body.action === 'navigate') {
      if (!body.url) throw validationError('navigate 需要 url。', 'navigate requires url.', { field: 'url' })
      const normalized = normalizeBrowserUrl(body.url)
      const history = this.getBrowserHistory(browserId, row.url)
      history.entries = [...history.entries.slice(0, history.index + 1), normalized.url]
      history.index = history.entries.length - 1
      loadPage(normalized.url, 'page loaded')
    } else if (body.action === 'refresh') {
      loadPage(row.url, 'page reloaded')
    } else if (body.action === 'back' || body.action === 'forward') {
      const history = this.getBrowserHistory(browserId, row.url)
      if (body.action === 'back' && history.index > 0) history.index -= 1
      if (body.action === 'forward' && history.index < history.entries.length - 1) history.index += 1
      const nextUrl = history.entries[history.index] ?? row.url
      loadPage(nextUrl, body.action === 'back' ? 'history back' : 'history forward')
    } else if (body.action === 'select') {
      const selector = body.selector?.trim() ?? ''
      if (!selector) throw validationError('select 需要 selector。', 'select requires selector.', { field: 'selector' })
      records = [
        ...records,
        {
          seq: maxRecordSeq(records) + 1,
          kind: 'selection',
          selector,
          pageRevision,
          url: row.url,
        },
      ]
      selection = { selector, pageRevision }
    } else if (body.action === 'comment') {
      const comment = body.comment?.trim() ?? ''
      if (!comment) throw validationError('comment 需要 comment。', 'comment requires comment.', { field: 'comment' })
      const selector = body.selector?.trim() ? body.selector.trim() : null
      records = [
        ...records,
        {
          seq: maxRecordSeq(records) + 1,
          kind: 'comment',
          selector,
          comment,
          pageRevision,
          url: row.url,
        },
      ]
      selection = { selector, comment, pageRevision }
    } else {
      state = 'closed'
    }

    this.db
      .prepare(
        `UPDATE studio_browsers
         SET url = ?, title = ?, page_revision = ?, state = ?, records_json = ?, updated_at = ?
         WHERE id = ? AND cid = ?`,
      )
      .run(url, title, pageRevision, state, JSON.stringify(records), now, browserId, conversationId)
    this.emitToolUpdated(conversationId, browserId, state, pageRevision)
    return {
      ...this.browserView({
        ...row,
        url,
        title,
        page_revision: pageRevision,
        state,
        records_json: JSON.stringify(records),
      }),
      ...(selection ? { selection } : {}),
    }
  }

  browserRecords(
    conversationId: string,
    browserId: string,
    query: z.infer<typeof browserRecordsQuerySchema>,
  ) {
    this.requireConversation(conversationId, false)
    const row = this.requireBrowser(conversationId, browserId)
    const after = query.after ?? 0
    const records = this.browserRecordsList(row)
      .filter((record) => Number(record.seq) > after)
      .filter((record) => query.kind === undefined || record.kind === query.kind)
      .filter(
        (record) => query.pageRevision === undefined || Number(record.pageRevision) === Number(query.pageRevision),
      )
      .sort((left, right) => Number(left.seq) - Number(right.seq))
    const last = records.length > 0 ? records[records.length - 1] : undefined
    const nextAfter = last ? Number(last.seq) : after
    return { records, nextAfter }
  }
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export function registerStudioToolsRoutes(
  app: FastifyInstance,
  services: RelayServices,
  prefix: string,
): void {
  ensureStudioToolSchema(services.db)
  const tools = new StudioToolsService(services)
  const db = services.db

  // ----- A. project actions ------------------------------------------------

  app.post(`${prefix}/studio/conversations/:id/project-actions`, async (request, reply) => {
    const { id } = request.params as { id: string }
    return withStudioIdempotency(request, reply, db, 200, () => {
      const body = parseWith(projectActionSchema, request.body)
      return tools.createProjectAction(id, body)
    })
  })

  app.post(`${prefix}/studio/conversations/:id/project-actions/:actionId/confirm`, async (request, reply) => {
    const { id, actionId } = request.params as { id: string; actionId: string }
    return withStudioIdempotency(request, reply, db, 200, () => {
      const body = parseWith(projectActionConfirmSchema, request.body)
      return tools.confirmProjectAction(id, actionId, body)
    })
  })

  app.get(`${prefix}/studio/conversations/:id/project-actions/:actionId`, async (request, reply) => {
    const { id, actionId } = request.params as { id: string; actionId: string }
    reply.header('Cache-Control', 'no-store')
    return ok(tools.getProjectAction(id, actionId))
  })

  // ----- B. terminals & tool excerpts -------------------------------------

  app.post(`${prefix}/studio/conversations/:id/terminals`, async (request, reply) => {
    const { id } = request.params as { id: string }
    return withStudioIdempotency(request, reply, db, 201, () => {
      const body = parseWith(terminalCreateSchema, request.body)
      return tools.createTerminal(id, body)
    })
  })

  app.get(`${prefix}/studio/conversations/:id/terminals/:tid`, async (request, reply) => {
    const { id, tid } = request.params as { id: string; tid: string }
    const query = parseWith(terminalQuerySchema, request.query)
    reply.header('Cache-Control', 'no-store')
    return ok(tools.getTerminal(id, tid, query))
  })

  app.post(`${prefix}/studio/conversations/:id/terminals/:tid/actions`, async (request, reply) => {
    const { id, tid } = request.params as { id: string; tid: string }
    return withStudioIdempotency(request, reply, db, 200, () => {
      const body = parseWith(terminalActionSchema, request.body)
      return tools.terminalAction(id, tid, body)
    })
  })

  app.post(`${prefix}/studio/conversations/:id/tool-excerpts`, async (request, reply) => {
    const { id } = request.params as { id: string }
    return withStudioIdempotency(request, reply, db, 200, () => {
      const body = parseWith(toolExcerptSchema, request.body)
      return tools.createToolExcerpt(id, body)
    })
  })

  // ----- C. SSH hosts, connections & forwards -----------------------------

  app.get(`${prefix}/studio/ssh-hosts`, async (_request, reply) => {
    reply.header('Cache-Control', 'no-store')
    return ok(tools.listSshHosts())
  })

  app.post(`${prefix}/studio/ssh-hosts`, async (request, reply) => {
    return withStudioIdempotency(request, reply, db, 201, () => {
      const body = parseWith(sshHostCreateSchema, request.body)
      return tools.createSshHost(body)
    })
  })

  app.get(`${prefix}/studio/ssh-hosts/:hid`, async (request, reply) => {
    const { hid } = request.params as { hid: string }
    reply.header('Cache-Control', 'no-store')
    return ok(tools.getSshHost(hid))
  })

  app.patch(`${prefix}/studio/ssh-hosts/:hid`, async (request, reply) => {
    const { hid } = request.params as { hid: string }
    return withStudioIdempotency(request, reply, db, 200, () => {
      const body = parseWith(sshHostPatchSchema, request.body)
      return tools.updateSshHost(hid, body)
    })
  })

  app.delete(`${prefix}/studio/ssh-hosts/:hid`, async (request, reply) => {
    const { hid } = request.params as { hid: string }
    return withStudioIdempotency(request, reply, db, 200, () => {
      const body = parseWith(sshHostVersionBodySchema, request.body ?? {})
      const query = parseWith(sshHostVersionBodySchema, request.query ?? {})
      const expectedVersion = body.expectedVersion ?? query.expectedVersion
      return tools.deleteSshHost(hid, expectedVersion)
    })
  })

  app.post(`${prefix}/studio/ssh-hosts/:hid/test`, async (request, reply) => {
    const { hid } = request.params as { hid: string }
    return withStudioIdempotency(request, reply, db, 200, () => {
      const body = parseWith(sshHostTestSchema, request.body)
      return tools.testSshHost(hid, body)
    })
  })

  app.post(`${prefix}/studio/conversations/:id/ssh-connections`, async (request, reply) => {
    const { id } = request.params as { id: string }
    return withStudioIdempotency(request, reply, db, 201, () => {
      const body = parseWith(sshConnectSchema, request.body)
      return tools.createSshConnection(id, body)
    })
  })

  app.get(`${prefix}/studio/conversations/:id/ssh-connections/:cid`, async (request, reply) => {
    const { id, cid } = request.params as { id: string; cid: string }
    reply.header('Cache-Control', 'no-store')
    return ok(tools.getSshConnection(id, cid))
  })

  app.delete(`${prefix}/studio/conversations/:id/ssh-connections/:cid`, async (request, reply) => {
    const { id, cid } = request.params as { id: string; cid: string }
    return withStudioIdempotency(request, reply, db, 200, () => tools.deleteSshConnection(id, cid))
  })

  app.post(`${prefix}/studio/conversations/:id/ssh-connections/:cid/forwards`, async (request, reply) => {
    const { id, cid } = request.params as { id: string; cid: string }
    return withStudioIdempotency(request, reply, db, 201, () => {
      const body = parseWith(sshForwardSchema, request.body)
      return tools.createSshForward(id, cid, body)
    })
  })

  app.delete(
    `${prefix}/studio/conversations/:id/ssh-connections/:cid/forwards/:fid`,
    async (request, reply) => {
      const { id, cid, fid } = request.params as { id: string; cid: string; fid: string }
      return withStudioIdempotency(request, reply, db, 200, () => tools.deleteSshForward(id, cid, fid))
    },
  )

  // ----- D. Git ------------------------------------------------------------

  app.get(`${prefix}/studio/conversations/:id/git/status`, async (request, reply) => {
    const { id } = request.params as { id: string }
    const scope = parseGitScopeQuery(id, request.query)
    reply.header('Cache-Control', 'no-store')
    return ok(tools.gitStatus(id, scope))
  })

  app.get(`${prefix}/studio/conversations/:id/git/diff`, async (request, reply) => {
    const { id } = request.params as { id: string }
    const scope = parseGitScopeQuery(id, request.query)
    const filePath = queryString(request.query, 'path')
    reply.header('Cache-Control', 'no-store')
    return ok(tools.gitDiff(id, scope, filePath))
  })

  app.get(`${prefix}/studio/conversations/:id/git/history`, async (request, reply) => {
    const { id } = request.params as { id: string }
    const scope = parseGitScopeQuery(id, request.query)
    const rawLimit = queryString(request.query, 'limit')
    const limit = rawLimit === undefined ? 20 : Number(rawLimit)
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw validationError('limit 必须是 1–100 的整数。', 'limit must be an integer between 1 and 100.')
    }
    reply.header('Cache-Control', 'no-store')
    return ok(tools.gitHistory(id, scope, limit))
  })

  app.post(`${prefix}/studio/conversations/:id/git/actions`, async (request, reply) => {
    const { id } = request.params as { id: string }
    return withStudioIdempotency(request, reply, db, 200, () => {
      const body = parseWith(gitActionSchema, request.body)
      return tools.gitAction(id, body)
    })
  })

  app.get(`${prefix}/studio/conversations/:id/git/compare`, async (request, reply) => {
    const { id } = request.params as { id: string }
    const scope = parseGitScopeQuery(id, request.query)
    const base = queryString(request.query, 'base')
    const head = queryString(request.query, 'head')
    if (!base || !head) {
      throw validationError('git compare 需要 base 与 head 查询参数。', 'git compare requires base and head query parameters.')
    }
    reply.header('Cache-Control', 'no-store')
    return ok(tools.gitCompare(id, scope, base, head))
  })

  // ----- E. Browsers -------------------------------------------------------

  app.post(`${prefix}/studio/conversations/:id/browsers`, async (request, reply) => {
    const { id } = request.params as { id: string }
    return withStudioIdempotency(request, reply, db, 201, () => {
      const body = parseWith(browserCreateSchema, request.body)
      return tools.createBrowser(id, body)
    })
  })

  app.get(`${prefix}/studio/conversations/:id/browsers/:bid`, async (request, reply) => {
    const { id, bid } = request.params as { id: string; bid: string }
    reply.header('Cache-Control', 'no-store')
    return ok(tools.getBrowser(id, bid))
  })

  app.post(`${prefix}/studio/conversations/:id/browsers/:bid/actions`, async (request, reply) => {
    const { id, bid } = request.params as { id: string; bid: string }
    return withStudioIdempotency(request, reply, db, 200, () => {
      const body = parseWith(browserActionSchema, request.body)
      return tools.browserAction(id, bid, body)
    })
  })

  app.get(`${prefix}/studio/conversations/:id/browsers/:bid/records`, async (request, reply) => {
    const { id, bid } = request.params as { id: string; bid: string }
    const query = parseWith(browserRecordsQuerySchema, request.query)
    reply.header('Cache-Control', 'no-store')
    return ok(tools.browserRecords(id, bid, query))
  })
}
