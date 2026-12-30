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
import {
  checkWorkspaceLocation,
  conversationProject,
  requireMemberProject,
  type WorkspaceProject as ProjectRow,
} from './conversation-worktree.js'
import { StudioLockService } from './locks.js'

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
    expectedLocationId: z.string().trim().regex(/^[0-9a-f]{64}$/).optional(),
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

/**
 * The Studio deployment does not embed a controlled test/preview/write, PTY,
 * browser or SSH executor. Endpoints that need one must refuse instead of
 * synthesizing success; users are directed to controlled engineering tasks.
 */
function controlledExecutorUnavailable(
  capability: string,
  message: string,
  messageEn: string,
  details: Record<string, unknown> = {},
): ApiError {
  return new ApiError(409, 'ACTION_NOT_AVAILABLE', message, messageEn, {
    capability,
    executor: 'unavailable',
    guidance: 'Run this operation through a controlled engineering task.',
    ...details,
  })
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

function resolveProjectFile(projectPath: string, relativePath: string): string | null {
  try {
    const root = fs.realpathSync(projectPath)
    const fullPath = path.resolve(root, ...relativePath.split('/'))
    const relative = path.relative(root, fullPath)
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return null
    if (!fs.existsSync(fullPath)) return null
    const stat = fs.lstatSync(fullPath)
    if (stat.isSymbolicLink() || !stat.isFile()) return null
    const realPath = fs.realpathSync(fullPath)
    const realRelative = path.relative(root, realPath)
    if (!realRelative || realRelative.startsWith('..') || path.isAbsolute(realRelative)) return null
    return fullPath
  } catch {
    return null
  }
}

function readTextFile(projectPath: string, relativePath: string): string | null {
  try {
    const fullPath = resolveProjectFile(projectPath, relativePath)
    if (!fullPath) return null
    const stat = fs.statSync(fullPath)
    if (!stat.isFile() || stat.size > 256 * 1024) return null
    const content = fs.readFileSync(fullPath, 'utf8')
    if (content.includes('\0')) return null
    return content.slice(0, 4000)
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

// ---------------------------------------------------------------------------
// Read-only Git remote metadata (never fetches, pushes, or touches the network)
// ---------------------------------------------------------------------------

export type GitRemoteProvider = 'github' | 'gitlab' | 'gitea' | 'other'
export type GitRemoteScheme = 'https' | 'http' | 'ssh' | 'scp' | 'git' | 'local' | 'other'

export interface SafeGitRemoteUrl {
  url: string | null
  host: string | null
  path: string | null
  port: number | null
  provider: GitRemoteProvider
  scheme: GitRemoteScheme
}

function emptySafeRemote(scheme: GitRemoteScheme): SafeGitRemoteUrl {
  return { url: null, host: null, path: null, port: null, provider: 'other', scheme }
}

function isSafeRemoteHost(host: string): boolean {
  if (!host) return false
  if (/^\[[0-9A-Fa-f:]+\]$/.test(host)) return true
  if (host.length > 253) return false
  return /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i.test(host)
}

function normalizeRemoteRepoPath(raw: string, stripGitSuffix: boolean): string | null {
  let value = raw.split(/[?#]/)[0] ?? ''
  value = value.replace(/^\/+/, '').replace(/\/+$/, '')
  if (!value || value.length > 512) return null
  if (/[\0-\x1f\x7f\\]/.test(value)) return null
  if (value.startsWith('~')) return null
  let decoded = value
  try {
    decoded = decodeURIComponent(value)
  } catch {
    return null
  }
  if (/[\0-\x1f\x7f\\]/.test(decoded)) return null
  const segments = decoded.split('/')
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) return null
  if (stripGitSuffix) {
    const last = segments[segments.length - 1] ?? ''
    if (!last || /^\.git$/i.test(last)) return null
    segments[segments.length - 1] = last.replace(/\.git$/i, '')
    if (!segments[segments.length - 1]) return null
  }
  return segments.join('/')
}

function safeRemoteUserName(raw: string | null | undefined): string | null {
  if (!raw) return null
  let decoded: string
  try {
    decoded = decodeURIComponent(raw)
  } catch {
    return null
  }
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(decoded)) return null
  if (/^(?:gh[pousr]_|github_pat_|glpat-|glcbt-|gldt-|x-access-token$|oauth2$)/i.test(decoded)) {
    return null
  }
  if (/(?:password|passwd|secret|token)/i.test(decoded)) return null
  return decoded
}

export function guessGitRemoteProvider(host: string | null | undefined): GitRemoteProvider {
  const value = (host ?? '').trim().toLowerCase()
  if (!value) return 'other'
  const labels = value.split('.')
  if (value === 'github.com' || labels.includes('github')) return 'github'
  if (value === 'gitlab.com' || labels.includes('gitlab')) return 'gitlab'
  if (
    value === 'codeberg.org' ||
    value === 'gitea.io' ||
    labels.includes('gitea') ||
    labels.includes('forgejo')
  ) {
    return 'gitea'
  }
  return 'other'
}

/** Normalize a remote URL to a safe host/path-only form without credentials or query data. */
export function sanitizeGitRemoteUrl(raw: string): SafeGitRemoteUrl {
  const input = raw.trim()
  if (!input || input.length > 2048 || /[\0-\x1f\x7f]/.test(input)) {
    return emptySafeRemote('other')
  }
  const lower = input.toLowerCase()
  // Local paths, file URLs and git remote helpers are never exposed as web metadata.
  if (
    /^[a-z]:[\\/]/.test(input) ||
    /^[a-z]:$/.test(input) ||
    input.startsWith('/') ||
    input.startsWith('\\') ||
    input.startsWith('./') ||
    input.startsWith('../') ||
    lower.startsWith('file:') ||
    /^[a-z][a-z0-9+.-]*::/.test(input)
  ) {
    return emptySafeRemote('local')
  }

  if (!input.includes('://')) {
    // SCP-like syntax: [user@]host:path. Single-letter hosts are treated as drives.
    const match = /^(?:([^@\s/:]+)@)?([A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?):(.+)$/.exec(input)
    if (match) {
      const rawUser = match[1] ?? null
      const rawHost = (match[2] ?? '').toLowerCase()
      const rawPath = match[3] ?? ''
      if (rawHost.length === 1) return emptySafeRemote('local')
      if (!isSafeRemoteHost(rawHost)) return emptySafeRemote('other')
      const displayPath = normalizeRemoteRepoPath(rawPath, false)
      const repoPath = normalizeRemoteRepoPath(rawPath, true)
      if (!displayPath || !repoPath) return emptySafeRemote('other')
      const user = safeRemoteUserName(rawUser)
      return {
        url: `${user ? `${user}@` : ''}${rawHost}:${displayPath}`,
        host: rawHost,
        path: repoPath,
        port: null,
        provider: guessGitRemoteProvider(rawHost),
        scheme: 'scp',
      }
    }
    return emptySafeRemote('local')
  }

  let parsed: URL
  try {
    parsed = new URL(input)
  } catch {
    return emptySafeRemote('other')
  }
  const protocol = parsed.protocol.toLowerCase()
  if (protocol === 'file:') return emptySafeRemote('local')
  if (protocol !== 'https:' && protocol !== 'http:' && protocol !== 'ssh:' && protocol !== 'git:') {
    return emptySafeRemote('other')
  }
  const host = parsed.hostname.toLowerCase()
  if (!host || !isSafeRemoteHost(host)) return emptySafeRemote('other')
  const displayPath = normalizeRemoteRepoPath(parsed.pathname, false)
  const repoPath = normalizeRemoteRepoPath(parsed.pathname, true)
  if (!displayPath || !repoPath) return emptySafeRemote('other')
  const portNumber = parsed.port ? Number(parsed.port) : null
  const port =
    portNumber !== null && Number.isInteger(portNumber) && portNumber > 0 && portNumber <= 65535
      ? portNumber
      : null
  const authority = `${host}${port !== null ? `:${port}` : ''}`
  let url: string
  let scheme: GitRemoteScheme
  if (protocol === 'https:' || protocol === 'http:') {
    scheme = protocol === 'https:' ? 'https' : 'http'
    // Embedded username/password/token in HTTP(S) URLs is always discarded.
    url = `${scheme}://${authority}/${displayPath}`
  } else if (protocol === 'ssh:') {
    scheme = 'ssh'
    const user = safeRemoteUserName(parsed.username || null)
    // Password is always discarded; a safe non-secret username may remain.
    url = `ssh://${user ? `${user}@` : ''}${authority}/${displayPath}`
  } else {
    scheme = 'git'
    url = `git://${authority}/${displayPath}`
  }
  return {
    url,
    host,
    path: repoPath,
    port,
    provider: guessGitRemoteProvider(host),
    scheme,
  }
}

interface ParsedGitRemote {
  name: string
  rawUrl: string
}

function parseGitRemoteVerbose(stdout: string): ParsedGitRemote[] {
  const entries = new Map<string, { fetch?: string; push?: string; order: number }>()
  let order = 0
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue
    const match = /^(\S+)\t(.+) \((fetch|push)\)$/.exec(line.trimEnd())
    if (!match) continue
    const name = match[1] ?? ''
    const url = match[2] ?? ''
    if (!name || !url) continue
    const kind = match[3]
    let entry = entries.get(name)
    if (!entry) {
      entry = { order }
      order += 1
      entries.set(name, entry)
    }
    if (kind === 'fetch' && entry.fetch === undefined) entry.fetch = url
    if (kind === 'push' && entry.push === undefined) entry.push = url
  }
  return [...entries.entries()]
    .sort((left, right) => left[1].order - right[1].order)
    .map(([name, entry]) => ({ name, rawUrl: entry.fetch ?? entry.push ?? '' }))
    .filter((entry) => entry.rawUrl.length > 0)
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
  private readonly locks: StudioLockService

  constructor(private readonly deps: StudioToolsDeps) {
    ensureStudioToolSchema(deps.db)
    this.journal = new ConversationJournal(deps.db, deps.events)
    this.locks = new StudioLockService(deps.db)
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
    options: { requireProject?: boolean; local?: boolean } = {},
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
    if (options.local) return conversationProject(this.db, conversationId, scope.projectId)
    requireMemberProject(this.db, conversationId, scope.projectId)
    return null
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
    const project = this.resolveScope(conversationId, body.scope, { requireProject: true, local: true })!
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

    if (action === 'test' || action === 'preview' || action === 'edit' || action === 'undo') {
      const unavailable: Record<'test' | 'preview' | 'edit' | 'undo', [string, string]> = {
        test: [
          '当前部署未配置受控测试执行器，test 不可用；请在工程任务中运行受控检查。',
          'No controlled test executor is configured; test is unavailable. Run checks from an engineering task instead.',
        ],
        preview: [
          '当前部署未配置受控预览执行器，preview 不可用；请在工程任务中启动受控预览。',
          'No controlled preview executor is configured; preview is unavailable. Start previews from an engineering task instead.',
        ],
        edit: [
          '当前部署未配置受控写入执行器，edit 不可用；请通过工程任务提交受控修改。',
          'No controlled write executor is configured; edit is unavailable. Submit changes through an engineering task instead.',
        ],
        undo: [
          '当前部署未配置受控写入执行器，undo 不可用；请通过工程任务提交受控撤销。',
          'No controlled write executor is configured; undo is unavailable. Submit undo through an engineering task instead.',
        ],
      }
      const [message, messageEn] = unavailable[action]
      throw controlledExecutorUnavailable(action, message, messageEn, { action })
    }

    const actionId = makeId('ACT')
    const now = nowIso()
    const toolId = toolIdFor(actionId)
    const patchHash = sha256(
      JSON.stringify({
        action,
        path: body.path ?? null,
        expectedHead: body.expectedHead,
        change: body.change ?? null,
      }),
    )

    if (action === 'changes') {
      const info = this.gitStatusInfo(project)
      const diffResult = runGitSafe(project.path, [
        'diff',
        ...(info.head ? ['HEAD'] : []),
        '--no-color',
        '--no-ext-diff',
      ])
      const result = {
        kind: 'changes' as const,
        branch: info.branch,
        head: info.head,
        indexDigest: info.indexDigest,
        clean: info.clean,
        dirty: info.dirty,
        files: info.files,
        diff: diffResult.ok ? diffResult.stdout : '',
      }
      const summary = `查看项目改动（${info.branch}）`
      const resultEnvelope = { summary, toolId, branch: info.branch, result }
      this.db.transaction(() => {
        this.db
          .prepare(
            `INSERT INTO studio_project_actions(
              id, cid, actor_json, action, state, scope_json, path, expected_head, head_after,
              patch_hash, index_digest, diff, change_json, revision, authorization_id, result_json,
              created_at, updated_at, confirmed_at
            ) VALUES (?, ?, ?, ?, 'completed', ?, ?, ?, ?, ?, ?, '', NULL, 1, NULL, ?, ?, ?, ?)`,
          )
          .run(
            actionId,
            conversationId,
            JSON.stringify(body.actor),
            action,
            JSON.stringify(body.scope),
            body.path ?? null,
            body.expectedHead,
            info.head,
            patchHash,
            info.indexDigest,
            JSON.stringify(resultEnvelope),
            now,
            now,
            now,
          )
        this.appendProjectActionReceipt(conversationId, actionId, {
          action,
          actor: body.actor,
          scope: body.scope,
          branch: info.branch,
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
        branch: info.branch,
        summary,
        toolId,
        result,
      }
    }

    const path = body.path!
    const content = readTextFile(project.path, path)
    const result = { kind: 'read' as const, path, content }
    const summary = `读取文件 ${path}`
    const indexDigest = this.gitIndexDigest(project)
    const resultEnvelope = { summary, toolId, branch: project.branch, result }
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO studio_project_actions(
            id, cid, actor_json, action, state, scope_json, path, expected_head, head_after,
            patch_hash, index_digest, diff, change_json, revision, authorization_id, result_json,
            created_at, updated_at, confirmed_at
          ) VALUES (?, ?, ?, ?, 'completed', ?, ?, ?, ?, ?, ?, '', NULL, 1, NULL, ?, ?, ?, ?)`,
        )
        .run(
          actionId,
          conversationId,
          JSON.stringify(body.actor),
          action,
          JSON.stringify(body.scope),
          path,
          body.expectedHead,
          body.expectedHead,
          patchHash,
          indexDigest,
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
    const project = this.resolveScope(conversationId, scope, { requireProject: true, local: true })!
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

    throw controlledExecutorUnavailable(
      'project-write',
      '当前部署未配置受控写入执行器，不能确认项目修改或撤销；请通过工程任务提交受控修改。',
      'No controlled write executor is configured; project edits and undo cannot be confirmed. Submit them through an engineering task instead.',
      { actionId, action: row.action, path: row.path },
    )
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
    throw controlledExecutorUnavailable(
      'terminal',
      '当前部署未配置受控终端执行器（PTY/ConPTY），终端不可用；请在工程任务中运行受控命令。',
      'No controlled terminal executor (PTY/ConPTY) is configured; terminals are unavailable. Run commands through an engineering task instead.',
      { shell: body.shell ?? 'powershell', hostId: body.hostId ?? null },
    )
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
    if (body.action === 'input') {
      if (body.data === undefined) {
        throw validationError('input 动作需要 data。', 'The input action requires data.', { field: 'data' })
      }
    } else if (body.action === 'resize') {
      if (body.cols === undefined && body.rows === undefined) {
        throw validationError('resize 动作需要 cols 或 rows。', 'The resize action requires cols or rows.')
      }
    }
    throw controlledExecutorUnavailable(
      'terminal',
      '当前部署未配置受控终端执行器（PTY/ConPTY），不能向终端发送输入或调整终端；请在工程任务中运行受控命令。',
      'No controlled terminal executor (PTY/ConPTY) is configured; terminal input is unavailable. Run commands through an engineering task instead.',
      { terminalId, action: body.action },
    )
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
    throw controlledExecutorUnavailable(
      'ssh',
      '当前部署未配置受控 SSH 执行器，无法测试 SSH 主机连通性与指纹；请通过工程任务或系统 SSH 客户端处理。',
      'No controlled SSH executor is configured; host connectivity and fingerprint tests are unavailable. Use an engineering task or the system SSH client instead.',
      { hostId, operation: 'test' },
    )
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
    throw controlledExecutorUnavailable(
      'ssh',
      '当前部署未配置受控 SSH 执行器，无法建立 SSH 连接或隧道；请通过工程任务或系统 SSH 客户端处理。',
      'No controlled SSH executor is configured; SSH connections and tunnels are unavailable. Use an engineering task or the system SSH client instead.',
      { hostId: body.hostId, operation: 'connect' },
    )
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
    throw controlledExecutorUnavailable(
      'ssh',
      '当前部署未配置受控 SSH 执行器，无法建立本地端口转发；请通过工程任务或系统 SSH 客户端处理。',
      'No controlled SSH executor is configured; local port forwards are unavailable. Use an engineering task or the system SSH client instead.',
      { connectionId, localPort: body.localPort, remotePort: body.remotePort },
    )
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

  private gitIndexDigest(project: ProjectRow): string {
    const indexRes = runGitSafe(project.path, ['ls-files', '--stage', '-z'])
    if (!indexRes.ok) {
      throw new ApiError(
        409,
        'ACTION_NOT_READY',
        '读取 Git 索引失败，已中止操作。',
        'Failed to read the Git index; the operation was aborted.',
        {
          projectId: project.id,
          exitStatus: indexRes.status,
          stderr: indexRes.stderr.slice(0, 2000),
        },
      )
    }
    return sha256(`index:${project.id}${indexRes.stdout}`)
  }

  private gitStatusInfo(project: ProjectRow) {
    this.ensureGitRepo(project)
    const headRes = runGitSafe(project.path, ['rev-parse', '--verify', 'HEAD'])
    const head = headRes.ok ? headRes.stdout.trim() : ''
    const branchRes = runGitSafe(project.path, ['symbolic-ref', '--short', '-q', 'HEAD'])
    let branch = branchRes.ok ? branchRes.stdout.trim() : ''
    if (!branch) branch = head ? 'HEAD' : 'main'
    const statusRes = runGitSafe(project.path, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
    const indexDigest = this.gitIndexDigest(project)
    if (!statusRes.ok) {
      throw new ApiError(409, 'ACTION_NOT_READY', '读取 Git 工作树状态失败。',
        'Failed to read the Git worktree status.', { projectId: project.id, exitStatus: statusRes.status })
    }
    const files = parsePorcelainStatus(statusRes.stdout)
    return {
      worktreeId: project.worktreeId,
      rootKind: project.rootKind,
      locationId: project.locationId,
      branch,
      head,
      indexDigest,
      clean: files.length === 0,
      dirty: files.length > 0,
      files,
    }
  }

  private requireGitProject(conversationId: string, scope: StudioScope): ProjectRow {
    const project = this.resolveScope(conversationId, scope, { requireProject: true, local: true })!
    if (scope.worktreeId && scope.worktreeId !== project.worktreeId) {
      throw new ApiError(422, 'TARGET_SCOPE_MISMATCH',
        '所选工作树与当前会话不一致，请先核对会话的工作树。',
        'The requested worktree does not match the conversation checkout.',
        { projectId: project.id, requested: scope.worktreeId, current: project.worktreeId })
    }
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
      worktreeId: info.worktreeId,
      rootKind: info.rootKind,
      locationId: info.locationId,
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

  private gitRemoteInfo(project: ProjectRow) {
    const info = this.gitStatusInfo(project)
    const branchRes = runGitSafe(project.path, ['symbolic-ref', '--short', '-q', 'HEAD'])
    const localBranch = branchRes.ok ? branchRes.stdout.trim() : ''
    const remotesRes = runGitSafe(project.path, ['remote', '-v'])
    const remotes = (remotesRes.ok ? parseGitRemoteVerbose(remotesRes.stdout) : []).map((entry) => {
      const safe = sanitizeGitRemoteUrl(entry.rawUrl)
      return { name: entry.name, ...safe }
    })
    const primary = remotes.find((entry) => entry.name === 'origin') ?? remotes[0] ?? null

    // No configured upstream is a normal state: report null instead of failing.
    const upstreamRes = runGitSafe(project.path, [
      'rev-parse',
      '--abbrev-ref',
      '--symbolic-full-name',
      '@{upstream}',
    ])
    const upstreamValue = upstreamRes.ok ? upstreamRes.stdout.trim() : ''
    const upstream = upstreamValue && !upstreamValue.startsWith('fatal:') ? upstreamValue : null
    let ahead: number | null = null
    let behind: number | null = null
    if (upstream) {
      const countRes = runGitSafe(project.path, [
        'rev-list',
        '--left-right',
        '--count',
        '@{upstream}...HEAD',
      ])
      if (countRes.ok) {
        const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(countRes.stdout)
        if (match) {
          behind = Number(match[1])
          ahead = Number(match[2])
        }
      }
    }
    return {
      branch: localBranch || info.branch,
      localBranch: localBranch || null,
      detached: Boolean(info.head) && !localBranch,
      head: info.head,
      remote: primary,
      remotes,
      hasRemote: remotes.length > 0,
      upstream,
      hasUpstream: upstream !== null,
      ahead,
      behind,
    }
  }

  gitRemote(conversationId: string, scope: StudioScope) {
    this.requireConversation(conversationId, false)
    const project = this.requireGitProject(conversationId, scope)
    return this.gitRemoteInfo(project)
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

  private assertWorktreeCleanForCheckout(
    project: ProjectRow,
    info: { clean: boolean; files: Array<{ path: string; status: string }> },
    action: 'switch_branch' | 'switch_tree',
  ): void {
    if (info.clean && info.files.length === 0) return
    const listed = info.files
      .slice(0, 5)
      .map((file) => `${file.path}(${file.status})`)
      .join('、')
    const more = info.files.length > 5 ? ` 等 ${info.files.length} 项` : ''
    const label = action === 'switch_tree' ? '切换工作树' : '切换分支'
    throw new ApiError(
      409,
      'ACTION_NOT_READY',
      `工作区不干净（未提交改动：${listed}${more}），无法${label}；请先提交、暂存或清理未跟踪、已暂存或未暂存改动。`,
      `The working tree is not clean (uncommitted changes: ${listed}${more}); refusing to ${action === 'switch_tree' ? 'switch working tree' : 'switch branch'}. Commit, stage, or clean untracked, staged, and unstaged changes first.`,
      { action, projectId: project.id, dirty: true, files: info.files },
    )
  }

  gitAction(conversationId: string, body: z.infer<typeof gitActionSchema>) {
    this.requireConversation(conversationId, true)
    const project = this.requireGitProject(conversationId, body.scope)
    checkWorkspaceLocation(project, body.expectedLocationId)
    if (project.writer_lock) {
      throw new ApiError(
        409,
        'WRITER_LOCK_CONFLICT',
        `项目 ${project.code} 的写锁由 ${project.writer_lock} 持有。`,
        `Project ${project.code} is write-locked by ${project.writer_lock}.`,
        { projectId: project.id, writerLock: project.writer_lock },
      )
    }
    const holderId = makeId('GIT')
    this.locks.acquire({
      projectId: project.id,
      conversationId,
      holderKind: 'git-action',
      holderId,
    })
    try {
      const action = body.action
      let paths: string[] = []
      if (body.paths !== undefined) {
        paths = body.paths.map((entry) => safeRelativePath(entry, 'paths'))
      }
      if (body.branch !== undefined) safeGitRef(body.branch, 'branch', 120)

      const current = this.gitStatusInfo(project)
      if (
        (action === 'switch_branch' || action === 'switch_tree') &&
        typeof body.branch === 'string' &&
        body.branch.length > 0
      ) {
        this.assertWorktreeCleanForCheckout(project, current, action)
      }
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
    } finally {
      this.locks.release(project.id, holderId)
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

  createBrowser(conversationId: string, body: z.infer<typeof browserCreateSchema>) {
    this.requireConversation(conversationId, true)
    this.resolveScope(conversationId, body.scope)
    normalizeBrowserUrl(body.url)
    throw controlledExecutorUnavailable(
      'browser',
      '当前部署未配置隔离浏览器执行器，页面导航、元素选区、注释与 Console/Network 记录不可用；请在工程任务中执行受控网页验证。',
      'No isolated browser executor is configured; page navigation, selections, comments and Console/Network records are unavailable. Verify pages through an engineering task instead.',
      { url: body.url },
    )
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
    if (body.action === 'navigate') {
      if (!body.url) throw validationError('navigate 需要 url。', 'navigate requires url.', { field: 'url' })
      normalizeBrowserUrl(body.url)
    } else if (body.action === 'select') {
      if (!body.selector?.trim()) throw validationError('select 需要 selector。', 'select requires selector.', { field: 'selector' })
    } else if (body.action === 'comment') {
      if (!body.comment?.trim()) throw validationError('comment 需要 comment。', 'comment requires comment.', { field: 'comment' })
    }
    throw controlledExecutorUnavailable(
      'browser',
      '当前部署未配置隔离浏览器执行器，不能执行页面动作；请在工程任务中执行受控网页验证。',
      'No isolated browser executor is configured; browser actions are unavailable. Verify pages through an engineering task instead.',
      { browserId, action: body.action },
    )
  }

  browserRecords(
    conversationId: string,
    browserId: string,
    query: z.infer<typeof browserRecordsQuerySchema>,
  ) {
    this.requireConversation(conversationId, false)
    this.requireBrowser(conversationId, browserId)
    throw controlledExecutorUnavailable(
      'browser',
      '当前部署未配置隔离浏览器执行器，没有真实的页面记录可读；请在工程任务中执行受控网页验证。',
      'No isolated browser executor is configured; no real page records are available. Verify pages through an engineering task instead.',
      { browserId, ...(query.kind ? { kind: query.kind } : {}) },
    )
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

  // ----- B. tool excerpts --------------------------------------------------
  // Terminals are served by studio/terminal-routes.ts (registered separately).

  app.post(`${prefix}/studio/conversations/:id/tool-excerpts`, async (request, reply) => {
    const { id } = request.params as { id: string }
    return withStudioIdempotency(request, reply, db, 200, () => {
      const body = parseWith(toolExcerptSchema, request.body)
      return tools.createToolExcerpt(id, body)
    })
  })

  // ----- C. SSH hosts, connections & forwards -----------------------------
  // SSH hosts, tests, execs, interactive sessions and forwards are served by
  // studio/ssh-routes.ts (registered separately).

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

  app.get(`${prefix}/studio/conversations/:id/git/remote`, async (request, reply) => {
    const { id } = request.params as { id: string }
    const scope = parseGitScopeQuery(id, request.query)
    reply.header('Cache-Control', 'no-store')
    return ok(tools.gitRemote(id, scope))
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
  // Browsers are served by studio/browser-routes.ts (registered separately).
}
