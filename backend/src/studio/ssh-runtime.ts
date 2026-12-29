import fs from 'node:fs'
import os from 'node:os'
import net from 'node:net'
import path from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
import type { ChildProcess, StdioOptions } from 'node:child_process'
import crossSpawn from 'cross-spawn'
import type { RelayDatabase } from '../db.js'
import { ApiError, notFound } from '../errors.js'
import { isInside, makeId, nowIso, parseJson, sleep } from '../util.js'
import { terminateProcessTree } from '../process.js'

const AUTH_MODES = ['agent', 'key'] as const
export type SshAuthMode = (typeof AUTH_MODES)[number]

const DEFAULT_TEST_TIMEOUT_MS = 8_000
const DEFAULT_EXEC_TIMEOUT_MS = 30_000
const DEFAULT_FORWARD_STARTUP_MS = 350
const DEFAULT_SHELL_BUFFER_CHARS = 256 * 1024
const DEFAULT_EXEC_OUTPUT_BYTES = 256 * 1024
const MAX_COMMAND_CHARS = 16_000
const DEFAULT_MAX_FILE_BYTES = 256 * 1024
const DEFAULT_MAX_LIST_ENTRIES = 500
const FILE_WRITE_CHUNK_BYTES = 12 * 1024
const SESSION_OUTPUT_LIMITATION =
  '基于系统 OpenSSH 客户端的无 PTY 管道模式：仅支持行输入与文本流输出，不支持全屏交互程序、窗口尺寸调整或本地回显。'

const TERMINAL_SESSION_STATES = new Set(['exited', 'canceled', 'closed', 'failed'])
const TERMINAL_FORWARD_STATES = new Set(['stopped', 'failed'])
const TERMINAL_TASK_STATES = new Set(['completed', 'failed', 'canceled', 'closed', 'lost'])

export const SSH_TASK_ENGINES = ['pi', 'dsh', 'opencode', 'git', 'shell'] as const
export type SshTaskEngine = (typeof SSH_TASK_ENGINES)[number]
export type SshTaskState = 'starting' | 'running' | 'completed' | 'failed' | 'canceled' | 'closed' | 'lost'
const DEFAULT_TASK_TIMEOUT_MS = 300_000
const MAX_TASK_TIMEOUT_MS = 600_000
const MAX_TASK_PROMPT_CHARS = 8_000
const MAX_TASK_PROMPT_BYTES = 24_000
const MAX_TASK_ARGS = 16
const MAX_TASK_ARG_CHARS = 200
const TASK_PERSIST_INTERVAL_MS = 120

export interface SshHostRow {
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

export interface SshHostView {
  hostId: string
  id: string
  name: string
  address: string
  port: number
  user: string
  auth: string
  credentialRef: 'configured' | null
  credentialConfigured: boolean
  dir: string | null
  jump: unknown
  version: number
  fingerprint: string | null
  supported: boolean
  authSupported: boolean
  createdAt: string
  updatedAt: string
}

export interface SshHostCreateInput {
  name: string
  address: string
  port?: number
  user: string
  auth: string
  credentialRef?: string | null
  dir?: string | null
}

export interface SshHostPatchInput {
  expectedVersion: number
  name?: string
  address?: string
  port?: number
  user?: string
  auth?: string
  credentialRef?: string | null
  dir?: string | null
}

export interface SshTestResult {
  hostId: string
  state: 'ok' | 'failed' | 'blocked'
  fingerprint: string | null
  expectedFingerprint: string | null
  observedFingerprint: string | null
  latencyMs: number
  reason: string | null
  checkedAt: string
}

export interface SshExecInput {
  command: string
  cwd?: string
  timeoutMs?: number
}

export interface SshExecResult {
  hostId: string
  state: 'completed' | 'exited' | 'timed_out'
  exitCode: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
  durationMs: number
  timedOut: boolean
  truncated: boolean
}

export interface SshFsListInput {
  root?: string | null
  path?: string | null
  projectId?: string | null
}

export interface SshFsEntry {
  name: string
  path: string
  type: 'file' | 'dir' | 'symlink' | 'other'
  size: number | null
}

export interface SshFsListResult {
  hostId: string
  root: string
  path: string
  entries: SshFsEntry[]
  truncated: boolean
  durationMs: number
}

export interface SshFsReadInput {
  root?: string | null
  path: string
  projectId?: string | null
}

export interface SshFsReadResult {
  hostId: string
  root: string
  path: string
  content: string
  sha256: string
  size: number
  encoding: 'utf8'
  durationMs: number
}

export interface SshFsWriteInput {
  root?: string | null
  path: string
  content: string
  expectedSha256?: string | null
  projectId?: string | null
}

export interface SshFsWriteResult {
  hostId: string
  root: string
  path: string
  sha256: string
  size: number
  encoding: 'utf8'
  durationMs: number
}

export type SshGitState = 'completed' | 'failed' | 'timed_out'

export interface SshGitStatusChange {
  status: string
  path: string
}

export interface SshGitStatusResult {
  hostId: string
  root: string
  path: string
  ok: boolean
  state: SshGitState
  exitCode: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
  durationMs: number
  truncated: boolean
  branch: string | null
  detached: boolean
  upstream: string | null
  ahead: number
  behind: number
  clean: boolean
  changes: SshGitStatusChange[]
}

export interface SshGitBranchesResult {
  hostId: string
  root: string
  path: string
  ok: boolean
  state: SshGitState
  exitCode: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
  durationMs: number
  truncated: boolean
  current: string | null
  branches: string[]
}

export interface SshGitWorktree {
  path: string
  head: string | null
  branch: string | null
  bare: boolean
  detached: boolean
  locked: boolean
  prunable: boolean
}

export interface SshGitWorktreeListResult {
  hostId: string
  root: string
  path: string
  ok: boolean
  state: SshGitState
  exitCode: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
  durationMs: number
  truncated: boolean
  items: SshGitWorktree[]
}

export interface SshGitWorktreeAddInput {
  root?: string | null
  path: string
  mode?: 'existing' | 'new' | 'detached'
  branch?: string | null
  startPoint?: string | null
  projectId?: string | null
}

export interface SshGitWorktreeRemoveInput {
  root?: string | null
  path: string
  confirm: boolean
  projectId?: string | null
}

export interface SshGitWorktreeActionResult {
  hostId: string
  root: string
  path: string
  ok: boolean
  state: SshGitState
  exitCode: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
  durationMs: number
  truncated: boolean
  removed?: boolean
}

export type SshForwardMode = 'local' | 'remote'

export interface SshForwardInput {
  mode?: SshForwardMode
  localPort: number
  remotePort: number
  remoteHost?: string
  localHost?: string
}

export interface SshForwardView {
  forwardId: string
  hostId: string
  mode: SshForwardMode
  state: 'starting' | 'active' | 'stopped' | 'failed'
  localHost: string
  localPort: number
  remoteHost: string
  remotePort: number
  bindHost: string
  pid: number | null
  startedAt: string
  endedAt: string | null
  exitCode: number | null
  signal: NodeJS.Signals | null
  reason: string | null
}

export interface SshRemoteProjectRow {
  id: string
  host_id: string
  name: string
  code: string
  remote_path: string
  default_branch: string | null
  enabled: number
  status_json: string
  version: number
  created_at: string
  updated_at: string
}

export interface SshRemoteProjectStatusSummary {
  ok: boolean
  branch: string | null
  detached: boolean
  upstream: string | null
  ahead: number
  behind: number
  clean: boolean
  changes: SshGitStatusChange[]
}

export interface SshRemoteProjectView {
  projectId: string
  id: string
  hostId: string
  name: string
  code: string
  remotePath: string
  defaultBranch: string | null
  enabled: boolean
  status: SshRemoteProjectStatusSummary | null
  version: number
  createdAt: string
  updatedAt: string
}

export interface SshRemoteProjectCreateInput {
  name: string
  code: string
  remotePath: string
  enabled?: boolean
}

export interface SshRemoteProjectPatchInput {
  expectedVersion?: number
  name?: string
  code?: string
  remotePath?: string
  enabled?: boolean
}

export interface SshTaskRow {
  id: string
  host_id: string
  project_id: string
  worktree_id: string | null
  remote_path: string
  engine: string
  args_json: string
  state: string
  exit_code: number | null
  signal: string | null
  reason: string | null
  timed_out: number
  output: string
  seq: number
  truncated: number
  started_by: string
  started_at: string
  ended_at: string | null
  updated_at: string
  timeout_ms: number
}

export interface SshTaskView {
  taskId: string
  hostId: string
  hostName: string
  projectId: string
  projectName: string
  worktreeId: string | null
  remotePath: string
  engine: SshTaskEngine
  args: string[]
  state: SshTaskState
  startedBy: string
  startedAt: string
  endedAt: string | null
  exitCode: number | null
  signal: NodeJS.Signals | null
  reason: string | null
  timedOut: boolean
  timeoutMs: number
  durationMs: number | null
  seq: number
  next: number
  after: number
  output: string
  truncated: boolean
}

export interface SshTaskCreateInput {
  worktreeId?: string | null
  remotePath?: string | null
  engine: string
  prompt?: string | null
  args?: string[] | null
  timeoutMs?: number
  /** Internal attribution (for example automation:<id>); route callers stay "operator". */
  startedBy?: string
}

export interface SshSessionView {
  sessionId: string
  hostId: string
  hostName: string
  projectId: string | null
  state: 'starting' | 'running' | 'exited' | 'canceled' | 'closed' | 'failed'
  pty: false
  limitation: string
  pid: number | null
  startedAt: string
  endedAt: string | null
  exitCode: number | null
  signal: NodeJS.Signals | null
  reason: string | null
  seq: number
  next: number
  after: number
  output: string
  truncated: boolean
}

export interface StudioSshRuntimeOptions {
  db: RelayDatabase
  sshBinary?: string
  knownHostsFile?: string
  allowedKeyDirs?: string[]
  /** Extra environment variables for the child ssh process (never a secret store). */
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  testTimeoutMs?: number
  execTimeoutMs?: number
  forwardStartupMs?: number
  maxOutputBytes?: number
  maxBufferChars?: number
  maxFileBytes?: number
  maxListEntries?: number
  taskTimeoutMs?: number
}

export interface SshInvocationContext {
  knownHostsFile: string
  connectTimeoutMs: number
  keyPath?: string | null
  platform?: NodeJS.Platform
  keepalive?: boolean
}

/** Additive, compatible schema for standalone SSH runtime use. */
export function ensureStudioSshSchema(db: RelayDatabase): void {
  db.exec(`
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
CREATE TABLE IF NOT EXISTS studio_remote_projects (
  id TEXT PRIMARY KEY,
  host_id TEXT NOT NULL,
  name TEXT NOT NULL,
  code TEXT NOT NULL,
  remote_path TEXT NOT NULL,
  default_branch TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  status_json TEXT NOT NULL DEFAULT '{}',
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_studio_remote_projects_host
  ON studio_remote_projects(host_id, name COLLATE NOCASE);
CREATE UNIQUE INDEX IF NOT EXISTS idx_studio_remote_projects_host_code
  ON studio_remote_projects(host_id, code COLLATE NOCASE);
CREATE UNIQUE INDEX IF NOT EXISTS idx_studio_remote_projects_host_name
  ON studio_remote_projects(host_id, name COLLATE NOCASE);
CREATE TABLE IF NOT EXISTS studio_ssh_tasks (
  id TEXT PRIMARY KEY,
  host_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  worktree_id TEXT,
  remote_path TEXT NOT NULL,
  engine TEXT NOT NULL,
  args_json TEXT NOT NULL DEFAULT '[]',
  state TEXT NOT NULL,
  exit_code INTEGER,
  signal TEXT,
  reason TEXT,
  timed_out INTEGER NOT NULL DEFAULT 0,
  output TEXT NOT NULL DEFAULT '',
  seq INTEGER NOT NULL DEFAULT 0,
  truncated INTEGER NOT NULL DEFAULT 0,
  started_by TEXT NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  updated_at TEXT NOT NULL,
  timeout_ms INTEGER NOT NULL DEFAULT 300000
);
CREATE INDEX IF NOT EXISTS idx_studio_ssh_tasks_project
  ON studio_ssh_tasks(project_id, started_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_studio_ssh_tasks_host
  ON studio_ssh_tasks(host_id, state);
`)
}

function validationError(message: string, messageEn: string, details?: unknown): ApiError {
  return new ApiError(400, 'VALIDATION_ERROR', message, messageEn, details)
}

function versionConflict(message: string, messageEn: string, details?: unknown): ApiError {
  return new ApiError(409, 'VERSION_CONFLICT', message, messageEn, details)
}

function unavailable(message: string, messageEn: string, details?: unknown): ApiError {
  return new ApiError(422, 'ACTION_NOT_AVAILABLE', message, messageEn, details)
}

function hasControlChars(value: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(value)
}

export function expandHome(input: string): string {
  if (input === '~') return os.homedir()
  if (input.startsWith('~/') || input.startsWith('~\\')) {
    return path.join(os.homedir(), input.slice(2))
  }
  return input
}

function validateName(raw: string): string {
  const value = raw.trim()
  if (!value) throw validationError('名称不能为空。', 'name is required.', { field: 'name' })
  if (value.length > 100) throw validationError('名称不能超过 100 个字符。', 'name must be at most 100 characters.', { field: 'name' })
  if (hasControlChars(value)) throw validationError('名称不能包含控制字符。', 'name must not contain control characters.', { field: 'name' })
  return value
}

export function validateSshAddress(raw: string): string {
  const value = raw.trim()
  if (!value) throw validationError('地址不能为空。', 'address is required.', { field: 'address' })
  if (value.length > 255) throw validationError('地址不能超过 255 个字符。', 'address must be at most 255 characters.', { field: 'address' })
  if (hasControlChars(value) || /\s/.test(value)) {
    throw validationError('地址不能包含空白或控制字符。', 'address must not contain whitespace or control characters.', { field: 'address' })
  }
  if (value.startsWith('-')) {
    throw validationError('地址不能以 - 开头。', 'address must not start with a dash.', { field: 'address' })
  }
  if (/[@/\\?#%]/.test(value)) {
    throw validationError('地址只能是主机名或 IP，不能包含 @ / \\ ? # % 等字符。', 'address must be a plain hostname or IP address.', { field: 'address' })
  }
  if (net.isIP(value) === 0) {
    const hostname = value.endsWith('.') ? value.slice(0, -1) : value
    const label = '[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?'
    if (hostname.length === 0 || hostname.length > 253 || !new RegExp(`^${label}(?:\\.${label})*$`).test(hostname)) {
      throw validationError('地址必须是有效的 IPv4、IPv6 或主机名。', 'address must be a valid IPv4, IPv6 or hostname.', { field: 'address' })
    }
  }
  return value
}

function validatePort(raw: unknown): number {
  const port = typeof raw === 'number' ? raw : Number(raw)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw validationError('端口必须是 1–65535 之间的整数。', 'port must be an integer between 1 and 65535.', { field: 'port' })
  }
  return port
}

export function validateSshUser(raw: string): string {
  const value = raw.trim()
  if (!value) throw validationError('用户不能为空。', 'user is required.', { field: 'user' })
  if (value.length > 128) throw validationError('用户不能超过 128 个字符。', 'user must be at most 128 characters.', { field: 'user' })
  if (hasControlChars(value) || /\s/.test(value)) {
    throw validationError('用户不能包含空白或控制字符。', 'user must not contain whitespace or control characters.', { field: 'user' })
  }
  if (!/^[A-Za-z0-9_][A-Za-z0-9._\\-]{0,127}$/.test(value)) {
    throw validationError('用户格式无效（不能以 - 开头，不能包含 @ : / 等字符）。', 'user has an invalid format.', { field: 'user' })
  }
  return value
}

export function validateRemoteDir(raw: string): string {
  const value = raw.trim()
  if (!value) throw validationError('目录不能为空。', 'dir must not be empty.', { field: 'dir' })
  if (value.length > 500) throw validationError('目录不能超过 500 个字符。', 'dir must be at most 500 characters.', { field: 'dir' })
  if (hasControlChars(value)) throw validationError('目录不能包含换行或控制字符。', 'dir must not contain control characters.', { field: 'dir' })
  if (!/^(?:\/|~(?:\/|\\|$)|[A-Za-z]:[\\/])/.test(value)) {
    throw validationError('目录必须是绝对路径（/、~/ 或盘符开头）。', 'dir must be an absolute or ~/ path.', { field: 'dir' })
  }
  return value
}

export function validateSshRemoteRoot(raw: string): string {
  const value = raw.trim()
  if (!value) throw validationError('远程根目录不能为空。', 'The remote root must not be empty.', { field: 'root' })
  if (value.length > 500) throw validationError('远程根目录不能超过 500 个字符。', 'The remote root must be at most 500 characters.', { field: 'root' })
  if (hasControlChars(value)) throw validationError('远程根目录不能包含控制字符。', 'The remote root must not contain control characters.', { field: 'root' })
  if (!/^(?:\/|~(?:\/|$)|[A-Za-z]:[\\/])/.test(value)) {
    throw validationError('远程根目录必须是绝对路径（/ 或 ~/ 开头）。', 'The remote root must be an absolute POSIX path or start with ~/.', { field: 'root' })
  }
  if (value.includes('\\') && !/^[A-Za-z]:[\\/]/.test(value)) {
    throw validationError('远程根目录不能包含反斜杠。', 'The remote root must not contain backslashes.', { field: 'root' })
  }
  const segments = value.split('/')
  if (segments.some((segment) => segment === '.' || segment === '..')) {
    throw validationError('远程根目录不能包含 . 或 .. 路径段。', 'The remote root must not contain . or .. segments.', { field: 'root' })
  }
  if (/^[A-Za-z]:[\\/]/.test(value)) {
    throw validationError('远程文件与工作树命令需要 POSIX 路径（/ 或 ~/ 开头）。', 'Remote file and worktree operations require a POSIX path.', { field: 'root' })
  }
  return value
}

export function validateSshRemoteProjectPath(raw: string): string {
  const value = raw.trim()
  if (!value) throw validationError('远程项目路径不能为空。', 'The remote project path must not be empty.', { field: 'remotePath' })
  if (value.length > 500) {
    throw validationError('远程项目路径不能超过 500 个字符。', 'The remote project path must be at most 500 characters.', { field: 'remotePath' })
  }
  if (hasControlChars(value)) {
    throw validationError('远程项目路径不能包含控制字符。', 'The remote project path must not contain control characters.', { field: 'remotePath' })
  }
  if (!value.startsWith('/') || value.includes('\\')) {
    throw validationError('远程项目路径必须是绝对的 POSIX 路径（以 / 开头且不能包含反斜杠）。', 'The remote project path must be an absolute POSIX path.', {
      field: 'remotePath',
    })
  }
  const normalized = value.length > 1 ? value.replace(/\/+$/, '') : value
  if (!normalized || normalized === '/') {
    throw validationError('远程项目路径不能是根目录 /。', 'The remote project path must not be the filesystem root.', { field: 'remotePath' })
  }
  const segments = normalized.slice(1).split('/')
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    throw validationError('远程项目路径不能包含 .、.. 或空路径段。', 'The remote project path must not contain . or .. or empty segments.', {
      field: 'remotePath',
    })
  }
  return normalized
}

function validateRemoteProjectName(raw: string): string {
  const value = validateName(raw)
  if (value.length > 100) throw validationError('项目名称不能超过 100 个字符。', 'The project name must be at most 100 characters.', { field: 'name' })
  return value
}

function validateRemoteProjectCode(raw: string): string {
  const value = raw.trim()
  if (!value) throw validationError('项目代码不能为空。', 'The project code must not be empty.', { field: 'code' })
  if (value.length > 64) throw validationError('项目代码不能超过 64 个字符。', 'The project code must be at most 64 characters.', { field: 'code' })
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)) {
    throw validationError('项目代码只能包含字母、数字、点、下划线和连字符，且不能以符号开头。', 'The project code may only contain letters, digits, dots, underscores and dashes.', {
      field: 'code',
    })
  }
  return value
}

function parseGitStatusOutput(stdout: string): {
  branch: string | null
  detached: boolean
  upstream: string | null
  ahead: number
  behind: number
  clean: boolean
  changes: SshGitStatusChange[]
} {
  let branch: string | null = null
  let detached = false
  let upstream: string | null = null
  let ahead = 0
  let behind = 0
  const changes: SshGitStatusChange[] = []
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine) continue
    if (rawLine.startsWith('## ')) {
      let header = rawLine.slice(3).trim()
      if (header.startsWith('HEAD (no branch)')) {
        detached = true
        continue
      }
      if (header.startsWith('No commits yet on ')) {
        branch = header.slice('No commits yet on '.length).trim() || null
        continue
      }
      if (header.startsWith('Initial commit on ')) {
        branch = header.slice('Initial commit on '.length).trim() || null
        continue
      }
      const bracket = header.indexOf(' [')
      if (bracket >= 0) {
        const meta = header.slice(bracket + 2).replace(/\]$/, '')
        header = header.slice(0, bracket)
        const aheadMatch = /ahead (\d+)/.exec(meta)
        if (aheadMatch) ahead = Number(aheadMatch[1])
        const behindMatch = /behind (\d+)/.exec(meta)
        if (behindMatch) behind = Number(behindMatch[1])
      }
      const dots = header.indexOf('...')
      if (dots >= 0) {
        branch = header.slice(0, dots).trim() || null
        upstream = header.slice(dots + 3).trim() || null
      } else {
        branch = header.trim() || null
      }
      continue
    }
    if (rawLine.length >= 3) {
      changes.push({ status: rawLine.slice(0, 2), path: rawLine.slice(3) })
    }
  }
  return { branch, detached, upstream, ahead, behind, clean: changes.length === 0, changes }
}

export function validateSshRelativePath(raw: string, options: { allowEmpty?: boolean; field?: string } = {}): string {
  const field = options.field ?? 'path'
  const value = raw.trim()
  if (!value) {
    if (options.allowEmpty) return ''
    throw validationError('文件路径不能为空。', 'path must not be empty.', { field })
  }
  if (value.length > 500) throw validationError('文件路径不能超过 500 个字符。', 'path must be at most 500 characters.', { field })
  if (hasControlChars(value)) throw validationError('文件路径不能包含控制字符。', 'path must not contain control characters.', { field })
  if (value.startsWith('/') || /^[A-Za-z]:/.test(value)) {
    throw validationError('文件路径必须是相对于远程根目录的路径。', 'path must be relative to the remote root.', { field })
  }
  if (value.includes('\\')) {
    throw validationError('文件路径不能包含反斜杠。', 'path must not contain backslashes.', { field })
  }
  const segments = value.split('/')
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..') {
      throw validationError('文件路径不能包含空路径段、. 或 ..。', 'path must not contain empty, . or .. segments.', { field })
    }
  }
  return segments.join('/')
}

const REMOTE_SH_PRELUDE: string[] = [
  'set -u',
  'fail() { printf "%s\\n" "$1" >&2; exit "${2:-1}"; }',
  'is_in() { [ "$2" = "$1" ] && return 0; case "$1" in /) case "$2" in /*) return 0 ;; esac ;; *) case "$2" in "$1"/*) return 0 ;; esac ;; esac; return 1; }',
  'b64d() { _bo=$(printf "%s" "$1" | base64 -d 2>/dev/null) || _bo=$(printf "%s" "$1" | base64 -D 2>/dev/null) || fail "base64 decode failed" 41; printf "%s" "$_bo"; }',
  'rd() { IFS= read -r IN || fail "missing input field" 41; }',
  'joinp() { if [ "$1" = "/" ]; then JP="/$2"; else JP="$1/$2"; fi; }',
  'check_rel() { if [ -z "$1" ]; then return 0; fi; case "$1" in /*) fail "relative path must not be absolute" 41 ;; *\\\\*) fail "backslash not allowed" 41 ;; esac; case "/$1/" in *"/../"*|*"/./"*|*"//"*) fail "path must not contain . .. or empty segment" 41 ;; esac; }',
  'load_root() { case "$R" in "~/"*) R="$HOME/${R#~/}" ;; "~") R="$HOME" ;; esac; case "$R" in /*) ;; *) fail "root must be absolute" 41 ;; esac; case "/$R/" in *"/../"*|*"/./"*) fail "root must not contain . or .." 41 ;; esac; [ -d "$R" ] || fail "root directory not found" 44; ROOT=$(CDPATH= cd -P "$R" 2>/dev/null && pwd -P) || fail "root not accessible" 44; }',
  'parent_of() { case "$2" in */*) _pp="${2%/*}"; _pb="${2##*/}" ;; *) _pp=""; _pb="$2" ;; esac; [ -n "$_pb" ] && [ "$_pb" != "." ] && [ "$_pb" != ".." ] || fail "invalid file name" 41; if [ -n "$_pp" ]; then joinp "$1" "$_pp"; _pq="$JP"; else _pq="$1"; fi; [ -d "$_pq" ] || fail "parent directory not found" 44; PDIR=$(CDPATH= cd -P "$_pq" 2>/dev/null && pwd -P) || fail "parent not accessible" 44; is_in "$1" "$PDIR" || fail "path escapes controlled root" 43; joinp "$PDIR" "$_pb"; TARGET="$JP"; }',
  'sha_file() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d " " -f 1; elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | cut -d " " -f 1; elif command -v openssl >/dev/null 2>&1; then openssl dgst -sha256 "$1" | sed "s/^.*= //"; else return 1; fi; }',
  'resolve_potential() { _rp="$1"; _rs=""; while [ ! -e "$_rp" ] && [ ! -L "$_rp" ]; do _rb=$(basename "$_rp"); _rd=$(dirname "$_rp"); [ "$_rd" = "$_rp" ] && fail "cannot resolve path" 44; _rs="/$_rb$_rs"; _rp="$_rd"; done; [ -d "$_rp" ] || fail "parent not accessible" 44; _rc=$(CDPATH= cd -P "$_rp" 2>/dev/null && pwd -P) || fail "parent not accessible" 44; if [ "$_rc" = "/" ]; then POT="$_rs"; else POT="$_rc$_rs"; fi; }',
]

const REMOTE_DIR_PREFIX: string[] = [
  'rd',
  'R=$(b64d "$IN")',
  'load_root',
  'rd',
  'REL=$(b64d "$IN")',
  'check_rel "$REL"',
  'if [ -z "$REL" ]; then DIR="$ROOT"; else joinp "$ROOT" "$REL"; [ -d "$JP" ] || fail "directory not found" 44; DIR=$(CDPATH= cd -P "$JP" 2>/dev/null && pwd -P) || fail "directory not accessible" 44; is_in "$ROOT" "$DIR" || fail "path escapes controlled root" 43; fi',
]

const REMOTE_TASK_PATH_HELPERS: string[] = [
  ...REMOTE_SH_PRELUDE,
  'check_abs_path() { case "$1" in /*) ;; *) fail "path must be absolute" 41 ;; esac; case "$1" in *\\\\*) fail "path must not contain backslashes" 41 ;; esac; case "$1/" in *"/../"*|*"/./"*|*"//"*) fail "path must not contain . .. or empty segments" 41 ;; esac; [ "$1" != "/" ] || fail "path must not be root" 41; [ -d "$1" ] || fail "directory not found" 44; }',
]

const REMOTE_TASK_VALIDATE_BODY: string[] = [
  ...REMOTE_TASK_PATH_HELPERS,
  'rd', 'TARGET_RAW=$(b64d "$IN")',
  'rd', 'PROJ_RAW=$(b64d "$IN")',
  'rd', 'HOST_RAW=$(b64d "$IN")',
  'check_abs_path "$PROJ_RAW"',
  'PROJ=$(CDPATH= cd -P "$PROJ_RAW" 2>/dev/null && pwd -P) || fail "project path not accessible" 44',
  'if [ -n "$HOST_RAW" ]; then case "$HOST_RAW" in "~/"*) HOST_RAW="$HOME/${HOST_RAW#~/}" ;; "~") HOST_RAW="$HOME" ;; esac; check_abs_path "$HOST_RAW"; HOSTREAL=$(CDPATH= cd -P "$HOST_RAW" 2>/dev/null && pwd -P) || fail "host directory not accessible" 44; is_in "$HOSTREAL" "$PROJ" || fail "project path escapes host directory" 43; else HOSTREAL=""; fi',
  'check_abs_path "$TARGET_RAW"',
  '[ -L "$TARGET_RAW" ] && fail "task path must not be a symlink" 43',
  'TARGET=$(CDPATH= cd -P "$TARGET_RAW" 2>/dev/null && pwd -P) || fail "task directory not accessible" 44',
  'is_in "$PROJ" "$TARGET" || fail "task path escapes project root" 43',
  'if [ -n "$HOSTREAL" ]; then is_in "$HOSTREAL" "$TARGET" || fail "task path escapes host directory" 43; fi',
  'GITTOP=""; GITFLAG=0; if TOP_RAW=$(git -C "$TARGET" rev-parse --show-toplevel 2>/dev/null); then if TOP_REAL=$(CDPATH= cd -P "$TOP_RAW" 2>/dev/null && pwd -P) && [ "$TOP_REAL" = "$TARGET" ]; then GITFLAG=1; GITTOP="$TOP_REAL"; fi; fi',
  'printf "OK\\t%s\\t%s\\t%s\\t%s\\n" "$(printf "%s" "$TARGET" | base64 | tr -d "\\n")" "$(printf "%s" "$PROJ" | base64 | tr -d "\\n")" "$(printf "%s" "$GITTOP" | base64 | tr -d "\\n")" "$GITFLAG"',
]

function remoteTaskRunBody(extraReads: string[], engineLaunch: string[]): string[] {
  return [
    ...REMOTE_TASK_PATH_HELPERS,
    'rd', 'DIR_RAW=$(b64d "$IN")',
    'rd', 'PROJ_RAW=$(b64d "$IN")',
    'rd', 'HOST_RAW=$(b64d "$IN")',
    'rd', 'PROMPT_B64="$IN"',
    'check_abs_path "$PROJ_RAW"',
    'PROJ=$(CDPATH= cd -P "$PROJ_RAW" 2>/dev/null && pwd -P) || fail "project path not accessible" 44',
    'if [ -n "$HOST_RAW" ]; then case "$HOST_RAW" in "~/"*) HOST_RAW="$HOME/${HOST_RAW#~/}" ;; "~") HOST_RAW="$HOME" ;; esac; check_abs_path "$HOST_RAW"; HOSTREAL=$(CDPATH= cd -P "$HOST_RAW" 2>/dev/null && pwd -P) || fail "host directory not accessible" 44; is_in "$HOSTREAL" "$PROJ" || fail "project path escapes host directory" 43; else HOSTREAL=""; fi',
    'check_abs_path "$DIR_RAW"',
    '[ -L "$DIR_RAW" ] && fail "task path must not be a symlink" 43',
    'DIR=$(CDPATH= cd -P "$DIR_RAW" 2>/dev/null && pwd -P) || fail "task directory not accessible" 44',
    'is_in "$PROJ" "$DIR" || fail "task path escapes project root" 43',
    'if [ -n "$HOSTREAL" ]; then is_in "$HOSTREAL" "$DIR" || fail "task path escapes host directory" 43; fi',
    'cd -- "$DIR" || fail "cannot enter task directory" 44',
    'umask 077',
    'TMPBASE=$(mktemp -d "${TMPDIR:-/tmp}/studio-ssh-task.XXXXXX") || fail "cannot create temp dir" 45',
    'cleanup() { trap - EXIT HUP INT TERM; rm -rf -- "$TMPBASE" 2>/dev/null || true; }',
    'trap cleanup EXIT',
    'CHILD_PID=""; CHILD_GROUP=0',
    'stop_child() { [ -n "$CHILD_PID" ] || return 0; if [ "$CHILD_GROUP" = 1 ]; then kill -TERM "-$CHILD_PID" 2>/dev/null || kill -TERM "$CHILD_PID" 2>/dev/null || true; else if command -v pkill >/dev/null 2>&1; then pkill -TERM -P "$CHILD_PID" 2>/dev/null || true; fi; kill -TERM "$CHILD_PID" 2>/dev/null || true; fi; sleep 0.1 2>/dev/null || true; if [ "$CHILD_GROUP" = 1 ]; then kill -KILL "-$CHILD_PID" 2>/dev/null || kill -KILL "$CHILD_PID" 2>/dev/null || true; else if command -v pkill >/dev/null 2>&1; then pkill -KILL -P "$CHILD_PID" 2>/dev/null || true; fi; kill -KILL "$CHILD_PID" 2>/dev/null || true; fi; }',
    'on_signal() { trap - HUP INT TERM; stop_child; if [ -n "$CHILD_PID" ]; then wait "$CHILD_PID" 2>/dev/null || true; fi; exit 130; }',
    'trap on_signal HUP INT TERM',
    'PROMPT_FILE="$TMPBASE/prompt"; printf "%s" "$PROMPT_B64" | base64 -d > "$PROMPT_FILE" 2>/dev/null || printf "%s" "$PROMPT_B64" | base64 -D > "$PROMPT_FILE" 2>/dev/null || fail "prompt decode failed" 41',
    ...extraReads,
    ...engineLaunch,
    'wait "$CHILD_PID"; RC=$?; CHILD_PID=""; exit "$RC"',
  ]
}

function taskLaunchLine(command: string): string[] {
  return [
    `if command -v setsid >/dev/null 2>&1; then setsid ${command} & CHILD_PID=$!; CHILD_GROUP=1; else ${command} & CHILD_PID=$!; fi`,
  ]
}

const REMOTE_TASK_GIT_ARG_READS: string[] = [
  'ARGS_FILE="$TMPBASE/args"; : > "$ARGS_FILE"',
  'while IFS= read -r ALINE; do [ -n "$ALINE" ] || continue; ADEC=$(b64d "$ALINE") || exit 41; printf "%s\\n" "$ADEC" >> "$ARGS_FILE"; done',
  'set --',
  'while IFS= read -r ALINE; do set -- "$@" "$ALINE"; done < "$ARGS_FILE"',
]

const REMOTE_TASK_BODIES: Record<SshTaskEngine, string[]> = {
  pi: remoteTaskRunBody([], taskLaunchLine('pi --mode json --no-session -p "@$PROMPT_FILE"')),
  dsh: remoteTaskRunBody([], taskLaunchLine('dsh --profile headless --permission-mode workspace-write --approval-policy never --json - < "$PROMPT_FILE"')),
  opencode: remoteTaskRunBody([], taskLaunchLine('opencode run --format json --auto "$PROMPT_FILE"')),
  git: remoteTaskRunBody(REMOTE_TASK_GIT_ARG_READS, taskLaunchLine('git --no-pager -C "$DIR" "$@"')),
  shell: remoteTaskRunBody([], taskLaunchLine('sh "$PROMPT_FILE"')),
}

const REMOTE_OP_SCRIPTS: Record<string, string[]> = {
  'task-validate': REMOTE_TASK_VALIDATE_BODY,
  'task-run-pi': REMOTE_TASK_BODIES.pi,
  'task-run-dsh': REMOTE_TASK_BODIES.dsh,
  'task-run-opencode': REMOTE_TASK_BODIES.opencode,
  'task-run-git': REMOTE_TASK_BODIES.git,
  'task-run-shell': REMOTE_TASK_BODIES.shell,
  'fs-list': [
    ...REMOTE_SH_PRELUDE,
    'rd', 'R=$(b64d "$IN")', 'load_root',
    'rd', 'REL=$(b64d "$IN")', 'check_rel "$REL"',
    'rd', 'LIMIT="$IN"', 'case "$LIMIT" in ""|*[!0-9]*) fail "invalid limit" 41 ;; esac',
    'if [ -z "$REL" ]; then DIR="$ROOT"; else joinp "$ROOT" "$REL"; [ -d "$JP" ] || fail "directory not found" 44; DIR=$(CDPATH= cd -P "$JP" 2>/dev/null && pwd -P) || fail "directory not accessible" 44; is_in "$ROOT" "$DIR" || fail "path escapes controlled root" 43; fi',
    'N=0', 'MORE=0',
    'for E in "$DIR"/* "$DIR"/.[!.]* "$DIR"/..?*; do [ -e "$E" ] || [ -L "$E" ] || continue; if [ "$N" -ge "$LIMIT" ]; then MORE=1; break; fi; B="${E##*/}"; if [ -L "$E" ]; then T=L; S=0; elif [ -d "$E" ]; then T=D; S=0; elif [ -f "$E" ]; then T=F; S=$(wc -c < "$E" | tr -d " "); else T=O; S=0; fi; NB=$(printf "%s" "$B" | base64 | tr -d "\\n"); printf "%s\\t%s\\t%s\\n" "$T" "$S" "$NB"; N=$((N+1)); done',
    'printf "OK\\t%s\\t%s\\n" "$N" "$MORE"',
  ],
  'fs-read': [
    ...REMOTE_SH_PRELUDE,
    'rd', 'R=$(b64d "$IN")', 'load_root',
    'rd', 'REL=$(b64d "$IN")', 'check_rel "$REL"', '[ -n "$REL" ] || fail "file path required" 41',
    'rd', 'LIMIT="$IN"', 'case "$LIMIT" in ""|*[!0-9]*) fail "invalid limit" 41 ;; esac',
    'parent_of "$ROOT" "$REL"',
    '[ -L "$TARGET" ] && fail "symbolic links are not allowed" 43',
    '[ -f "$TARGET" ] || fail "file not found" 44',
    'SIZE=$(wc -c < "$TARGET" | tr -d " ")',
    '[ "$SIZE" -le "$LIMIT" ] || fail "file exceeds size limit" 47',
    'SHA=$(sha_file "$TARGET") || fail "sha256 unavailable" 45',
    'printf "OK\\t%s\\t%s\\n" "$SHA" "$SIZE"',
    'base64 < "$TARGET"',
  ],
  'fs-write': [
    ...REMOTE_SH_PRELUDE,
    'rd', 'R=$(b64d "$IN")', 'load_root',
    'rd', 'REL=$(b64d "$IN")', 'check_rel "$REL"', '[ -n "$REL" ] || fail "file path required" 41',
    'rd', 'EXP="$IN"',
    'rd', 'LIMIT="$IN"', 'case "$LIMIT" in ""|*[!0-9]*) fail "invalid limit" 41 ;; esac',
    'parent_of "$ROOT" "$REL"',
    '[ -L "$TARGET" ] && fail "symbolic links are not allowed" 43',
    'case "$EXP" in any|absent) ;; *[!0-9a-f]*) fail "invalid expected sha" 41 ;; esac',
    'if [ "$EXP" != any ] && [ "$EXP" != absent ]; then [ ${#EXP} -eq 64 ] || fail "invalid expected sha" 41; fi',
    'if [ "$EXP" = absent ]; then if [ -e "$TARGET" ] || [ -L "$TARGET" ]; then fail "WRITE_CONFLICT target already exists" 42; fi; elif [ "$EXP" != any ]; then if [ ! -f "$TARGET" ] || [ -L "$TARGET" ]; then fail "WRITE_CONFLICT file missing" 42; fi; CUR=$(sha_file "$TARGET") || fail "sha256 unavailable" 45; [ "$CUR" = "$EXP" ] || fail "WRITE_CONFLICT sha mismatch" 42; fi',
    'TMP=$(mktemp "$PDIR/.studio-tmp.XXXXXX") || fail "cannot create temp file" 45',
    'trap \'rm -f "$TMP"\' 0 HUP INT TERM',
    'while IFS= read -r LINE || [ -n "$LINE" ]; do [ -n "$LINE" ] || continue; printf "%s" "$LINE" | base64 -d >> "$TMP" 2>/dev/null || fail "decode failed" 45; done',
    'SIZE=$(wc -c < "$TMP" | tr -d " ")',
    '[ "$SIZE" -le "$LIMIT" ] || fail "content exceeds size limit" 47',
    'NEWSHA=$(sha_file "$TMP") || fail "sha256 unavailable" 45',
    'mv -f "$TMP" "$TARGET" || fail "atomic replace failed" 45',
    'trap - 0 HUP INT TERM',
    'printf "OK\\t%s\\t%s\\n" "$NEWSHA" "$SIZE"',
  ],
  'git-status': [...REMOTE_SH_PRELUDE, ...REMOTE_DIR_PREFIX, 'exec git -C "$DIR" status --porcelain=v1 --branch --untracked-files=normal'],
  'git-branches': [...REMOTE_SH_PRELUDE, ...REMOTE_DIR_PREFIX, 'exec git -C "$DIR" branch --no-color --list'],
  'git-worktree-list': [...REMOTE_SH_PRELUDE, ...REMOTE_DIR_PREFIX, 'exec git -C "$DIR" worktree list --porcelain'],
  'git-worktree-add': [
    ...REMOTE_SH_PRELUDE,
    'rd', 'R=$(b64d "$IN")', 'load_root',
    'rd', 'REL=$(b64d "$IN")', 'check_rel "$REL"', '[ -n "$REL" ] || fail "worktree path required" 41',
    'rd', 'MODE="$IN"',
    'rd', 'BR=$(b64d "$IN")',
    'rd', 'ST=$(b64d "$IN")',
    'joinp "$ROOT" "$REL"', 'WANT="$JP"',
    'resolve_potential "$WANT"',
    'is_in "$ROOT" "$POT" || fail "worktree path escapes controlled root" 43',
    '[ "$POT" = "$WANT" ] || fail "worktree path must not traverse symlinks" 43',
    '[ "$POT" != "$ROOT" ] || fail "worktree path must differ from root" 41',
    'if [ -e "$POT" ] || [ -L "$POT" ]; then fail "worktree path already exists" 46; fi',
    'case "$MODE" in existing) [ -n "$BR" ] || fail "branch required" 41; case "$BR" in -*) fail "invalid branch" 41 ;; esac; git -C "$ROOT" worktree add "$POT" "$BR" ;; new) [ -n "$BR" ] || fail "branch required" 41; case "$BR" in -*) fail "invalid branch" 41 ;; esac; if [ -n "$ST" ]; then git -C "$ROOT" worktree add -b "$BR" "$POT" "$ST"; else git -C "$ROOT" worktree add -b "$BR" "$POT"; fi ;; detached) if [ -n "$ST" ]; then git -C "$ROOT" worktree add --detach "$POT" "$ST"; else git -C "$ROOT" worktree add --detach "$POT"; fi ;; *) fail "invalid worktree mode" 41 ;; esac',
  ],
  'git-worktree-remove': [
    ...REMOTE_SH_PRELUDE,
    'rd', 'R=$(b64d "$IN")', 'load_root',
    'rd', 'REL=$(b64d "$IN")', 'check_rel "$REL"', '[ -n "$REL" ] || fail "worktree path required" 41',
    'joinp "$ROOT" "$REL"', 'WANT="$JP"',
    '[ -d "$WANT" ] || fail "worktree directory not found" 44',
    '[ -L "$WANT" ] && fail "worktree path must not be a symlink" 43',
    'resolve_potential "$WANT"',
    'is_in "$ROOT" "$POT" || fail "worktree path escapes controlled root" 43',
    '[ "$POT" = "$WANT" ] || fail "worktree path must not traverse symlinks" 43',
    '[ "$POT" != "$ROOT" ] || fail "cannot remove root worktree" 41',
    'git -C "$ROOT" worktree remove "$WANT"',
  ],
  'project-validate': [
    ...REMOTE_SH_PRELUDE,
    'rd', 'R=$(b64d "$IN")',
    'rd', 'BASE_RAW=$(b64d "$IN")',
    'case "$R" in /*) ;; *) fail "project path must be absolute" 41 ;; esac',
    'case "$R" in *\\\\*) fail "project path must not contain backslashes" 41 ;; esac',
    'case "/$R/" in *"/../"*|*"/./"*|*"//"*) fail "project path must not contain . .. or empty segments" 41 ;; esac',
    '[ "$R" != "/" ] || fail "project path must not be root" 41',
    '[ -d "$R" ] || fail "project path not found" 44',
    'PROJ=$(CDPATH= cd -P "$R" 2>/dev/null && pwd -P) || fail "project path not accessible" 44',
    '[ "$PROJ" != "/" ] || fail "project path must not be root" 41',
    'if [ -n "$BASE_RAW" ]; then R="$BASE_RAW"; load_root; BASE="$ROOT"; is_in "$BASE" "$PROJ" || fail "project path escapes host directory" 43; fi',
    'if RAW=$(git -C "$PROJ" rev-parse --show-toplevel --abbrev-ref HEAD 2>/dev/null); then TOP=$(printf "%s\\n" "$RAW" | sed -n "1p"); BR=$(printf "%s\\n" "$RAW" | sed -n "2p"); else TOP=$(git -C "$PROJ" rev-parse --show-toplevel 2>/dev/null) || fail "project path is not a git repository" 48; BR=$(git -C "$PROJ" rev-parse --abbrev-ref HEAD 2>/dev/null || printf "HEAD"); fi',
    'TOP_REAL=$(CDPATH= cd -P "$TOP" 2>/dev/null && pwd -P) || fail "project path is not a git repository" 48',
    '[ "$TOP_REAL" = "$PROJ" ] || fail "project path is not a git repository root" 48',
    'STATUS=$(git -C "$PROJ" status --porcelain=v1 --branch --untracked-files=normal 2>/dev/null) || fail "git status failed" 48',
    'printf "OK\\t%s\\t%s\\n" "$(printf "%s" "$PROJ" | base64 | tr -d "\\n")" "$(printf "%s" "$BR" | base64 | tr -d "\\n")"',
    'printf "%s\\n" "$STATUS" | while IFS= read -r L || [ -n "$L" ]; do printf "S\\t%s\\n" "$(printf "%s" "$L" | base64 | tr -d "\\n")"; done',
  ],
}

export function buildRemoteWorkspaceScript(op: keyof typeof REMOTE_OP_SCRIPTS): string {
  const body = REMOTE_OP_SCRIPTS[op]
  if (!body) throw new Error(`Unknown SSH remote workspace operation: ${op}`)
  const parts = [`STUDIO_SSH_OP=${op}`, ...body]
  // Windows cmd wrappers cap argv at 8191 chars; keep the fixed script on one line.
  return parts.join('; ')
}

export function buildRemoteTaskScript(engine: SshTaskEngine): string {
  const op = `task-run-${engine}`
  const body = REMOTE_OP_SCRIPTS[op]
  if (!body) throw new Error(`Unknown SSH remote task engine: ${engine}`)
  return [`STUDIO_SSH_OP=${op}`, ...body].join('; ')
}

function validateAuth(raw: string): SshAuthMode {
  if (raw === 'password') {
    throw validationError(
      '不支持保存或使用明文密码认证；仅支持系统 ssh-agent 或受控私钥路径。',
      'Plaintext password authentication is not supported; use the system ssh-agent or a controlled key path.',
      { field: 'auth' },
    )
  }
  if (raw !== 'agent' && raw !== 'key') {
    throw validationError('认证方式只能是 agent（系统 ssh-agent）或 key（受控私钥路径）。', 'auth must be agent or key.', { field: 'auth' })
  }
  return raw
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function b64Field(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64')
}

function quoteSshOptionValue(value: string): string {
  if (!/[\s"]/.test(value)) return value
  return `"${value.replace(/"/g, '\\"')}"`
}

export function resolveSshBinary(override?: string, platform: NodeJS.Platform = process.platform): string {
  const explicit = override?.trim() || process.env.STUDIO_SSH_BIN?.trim() || process.env.RELAY_SSH_BIN?.trim()
  if (explicit) return explicit
  if (platform === 'win32') {
    const systemRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows'
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files'
    const candidates = [
      path.join(systemRoot, 'System32', 'OpenSSH', 'ssh.exe'),
      path.join(programFiles, 'OpenSSH', 'ssh.exe'),
      path.join(programFiles, 'Git', 'usr', 'bin', 'ssh.exe'),
    ]
    for (const candidate of candidates) {
      try {
        if (fs.existsSync(candidate)) return candidate
      } catch {
        // ignore inaccessible candidate
      }
    }
  }
  return 'ssh'
}

const ENV_ALLOWLIST = [
  'PATH',
  'PATHEXT',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'USERNAME',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'TEMP',
  'TMP',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'SSH_AUTH_SOCK',
  'SSH_AGENT_PID',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
]

/**
 * Minimal child environment for OpenSSH: never forwards unrelated parent
 * secrets, password helpers or askpass variables.
 */
export function buildSshEnv(
  extra: NodeJS.ProcessEnv = {},
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  const byLower = new Map<string, string>()
  for (const key of Object.keys(base)) byLower.set(key.toLowerCase(), key)
  for (const wanted of ENV_ALLOWLIST) {
    const actual = byLower.get(wanted.toLowerCase())
    if (!actual) continue
    const value = base[actual]
    if (value !== undefined) env[wanted] = value
  }
  env.SSH_ASKPASS_REQUIRE = 'never'
  for (const [key, value] of Object.entries(extra)) {
    if (value !== undefined && !/^(SSH_ASKPASS|SSH_ASKPASS_REQUIRE|DISPLAY)$/i.test(key)) {
      env[key] = value
    }
  }
  return env
}

export function sshTarget(host: Pick<SshHostRow, 'address' | 'user'>): string {
  const address = net.isIP(host.address) === 6 ? `[${host.address}]` : host.address
  return `${host.user}@${address}`
}

export function buildSshCommonArgs(ctx: SshInvocationContext): string[] {
  const platform = ctx.platform ?? process.platform
  const devNull = platform === 'win32' ? 'NUL' : '/dev/null'
  const args: string[] = ['-F', devNull]
  const opt = (key: string, value: string) => {
    args.push('-o', `${key}=${value}`)
  }
  opt('BatchMode', 'yes')
  opt('StrictHostKeyChecking', 'yes')
  opt('UserKnownHostsFile', quoteSshOptionValue(ctx.knownHostsFile))
  // Only the controlled known_hosts file is trusted; the global file is disabled.
  opt('GlobalKnownHostsFile', devNull)
  opt('ConnectTimeout', String(Math.max(1, Math.min(600, Math.ceil(ctx.connectTimeoutMs / 1000)))))
  opt('NumberOfPasswordPrompts', '0')
  opt('PasswordAuthentication', 'no')
  opt('KbdInteractiveAuthentication', 'no')
  opt('PubkeyAuthentication', 'yes')
  opt('PreferredAuthentications', 'publickey')
  opt('ForwardAgent', 'no')
  opt('PermitLocalCommand', 'no')
  opt('LogLevel', 'ERROR')
  if (ctx.keepalive) {
    opt('ServerAliveInterval', '30')
    opt('ServerAliveCountMax', '3')
  }
  if (ctx.keyPath) {
    opt('IdentitiesOnly', 'yes')
    args.push('-i', ctx.keyPath)
  }
  return args
}

function destinationArgs(host: Pick<SshHostRow, 'address' | 'user' | 'port'>): string[] {
  return ['-p', String(host.port), '--', sshTarget(host)]
}

export function buildSshTestArgs(
  host: Pick<SshHostRow, 'address' | 'user' | 'port'>,
  ctx: SshInvocationContext,
  marker: string,
): string[] {
  return ['-T', ...buildSshCommonArgs(ctx), ...destinationArgs(host), `echo ${marker}`]
}

export function buildSshExecArgs(
  host: Pick<SshHostRow, 'address' | 'user' | 'port'>,
  ctx: SshInvocationContext,
  remoteCommand: string,
): string[] {
  return ['-T', ...buildSshCommonArgs(ctx), ...destinationArgs(host), remoteCommand]
}

export function buildSshTaskArgs(
  host: Pick<SshHostRow, 'address' | 'user' | 'port'>,
  ctx: SshInvocationContext,
  remoteCommand: string,
): string[] {
  return ['-T', ...buildSshCommonArgs({ ...ctx, keepalive: true }), ...destinationArgs(host), remoteCommand]
}

export function buildSshShellArgs(
  host: Pick<SshHostRow, 'address' | 'user' | 'port'>,
  ctx: SshInvocationContext,
  cwd?: string | null,
): string[] {
  const args = ['-T', ...buildSshCommonArgs({ ...ctx, keepalive: true }), ...destinationArgs(host)]
  if (cwd) args.push(`cd -- ${shellQuote(cwd)} && exec "\${SHELL:-/bin/sh}"`)
  return args
}

export function buildSshForwardArgs(
  host: Pick<SshHostRow, 'address' | 'user' | 'port'>,
  ctx: SshInvocationContext,
  forward: { mode: SshForwardMode; localHost: string; localPort: number; remoteHost: string; remotePort: number },
): string[] {
  const spec =
    forward.mode === 'local'
      ? `127.0.0.1:${forward.localPort}:${forward.remoteHost}:${forward.remotePort}`
      : `127.0.0.1:${forward.remotePort}:${forward.localHost}:${forward.localPort}`
  return [
    '-N',
    '-T',
    ...buildSshCommonArgs({ ...ctx, keepalive: true }),
    '-o',
    'ExitOnForwardFailure=yes',
    forward.mode === 'local' ? '-L' : '-R',
    spec,
    ...destinationArgs(host),
  ]
}

export interface KnownHostsMatch {
  fingerprints: string[]
  revoked: boolean
  hasHashedEntry: boolean
}

function hostPatternMatches(pattern: string, address: string, port: number): boolean {
  if (pattern.startsWith('|')) return false
  if (pattern.startsWith('!')) return false
  const lower = pattern.toLowerCase()
  const host = address.toLowerCase()
  const candidates = new Set<string>([host, `[${host}]:${port}`])
  if (port === 22) candidates.add(`[${host}]:22`)
  if (!/[*?]/.test(lower)) {
    for (const candidate of candidates) if (candidate === lower) return true
    return false
  }
  const escaped = lower.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')
  const regex = new RegExp(`^${escaped}$`)
  for (const candidate of candidates) if (regex.test(candidate)) return true
  return false
}

export function fingerprintKeyBlob(blob: Buffer): string {
  return `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/g, '')}`
}

export function readKnownHostsMatch(file: string, address: string, port: number): KnownHostsMatch {
  const result: KnownHostsMatch = { fingerprints: [], revoked: false, hasHashedEntry: false }
  let content: string
  try {
    content = fs.readFileSync(expandHome(file), 'utf8')
  } catch {
    return result
  }
  const seen = new Set<string>()
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const parts = line.split(/\s+/)
    let marker = ''
    if (parts[0]?.startsWith('@')) marker = parts.shift() ?? ''
    if (parts.length < 3) continue
    const hostField = parts[0] ?? ''
    const keyType = parts[1] ?? ''
    const keyData = parts[2] ?? ''
    if (!hostField || !keyType || !keyData) continue
    const patterns = hostField.split(',')
    if (patterns.some((pattern) => pattern.startsWith('|'))) {
      if (patterns.some((pattern) => hostPatternMatches(pattern, address, port))) result.hasHashedEntry = true
      // Hashed entries cannot be matched without the host hash salt; ssh still verifies them.
      if (patterns.every((pattern) => pattern.startsWith('|'))) {
        result.hasHashedEntry = true
        continue
      }
    }
    if (!patterns.some((pattern) => hostPatternMatches(pattern, address, port))) continue
    if (marker === '@cert-authority') continue
    let blob: Buffer
    try {
      blob = Buffer.from(keyData, 'base64')
    } catch {
      continue
    }
    if (blob.length === 0) continue
    const fingerprint = fingerprintKeyBlob(blob)
    if (marker === '@revoked') {
      result.revoked = true
      if (!seen.has(fingerprint)) {
        seen.add(fingerprint)
        result.fingerprints.push(fingerprint)
      }
      continue
    }
    if (!seen.has(fingerprint)) {
      seen.add(fingerprint)
      result.fingerprints.push(fingerprint)
    }
  }
  return result
}

/** Remove PEM private-key blocks, explicit secrets and local home paths from errors. */
export function sanitizeSshText(raw: string, secrets: Array<string | null | undefined> = []): string {
  if (!raw) return ''
  let text = raw.replace(
    /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g,
    '[redacted-private-key]',
  )
  for (const secret of secrets) {
    if (!secret) continue
    const trimmed = secret.trim()
    if (trimmed.length >= 3) {
      text = text.split(secret).join('<redacted>')
      if (trimmed !== secret) text = text.split(trimmed).join('<redacted>')
    }
  }
  try {
    const home = os.homedir()
    if (home) text = text.split(home).join('~')
  } catch {
    // ignore
  }
  text = text.replace(/\r/g, '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
  text = text.trim()
  if (text.length > 600) text = `${text.slice(0, 600)}…`
  return text
}

export function friendlySshFailure(raw: string): string {
  const lower = raw.toLowerCase()
  if (/host key verification failed|remote host identification has changed|host key.*changed/.test(lower)) {
    return '主机密钥校验失败：该主机未在受控 known_hosts 中确认，或密钥已变化（StrictHostKeyChecking=yes，不会自动接受新密钥）。'
  }
  if (/permission denied|authentication failed|no supported authentication/.test(lower)) {
    return 'SSH 认证失败：请确认系统 ssh-agent 已加载可用密钥，或受控私钥路径与权限正确。'
  }
  if (/operation timed out|connection timed out|timed out/.test(lower)) {
    return 'SSH 连接超时。'
  }
  if (/connection refused/.test(lower)) {
    return 'SSH 连接被拒绝：请检查地址、端口和远端 sshd。'
  }
  if (/could not resolve hostname|name or service not known/.test(lower)) {
    return '无法解析 SSH 主机地址。'
  }
  if (/no such file or directory|not accessible|bad permissions/.test(lower)) {
    return 'SSH 客户端无法访问所需文件（请检查受控私钥路径和权限）。'
  }
  if (/cannot listen|forwarding|channel_setup_fwd/.test(lower)) {
    return 'SSH 端口转发启动失败（端口可能已被占用或远端拒绝转发）。'
  }
  return 'SSH 命令执行失败。'
}

function describeSshFailure(raw: string, keyPath?: string | null): string {
  const sanitized = sanitizeSshText(raw, [keyPath])
  const friendly = friendlySshFailure(sanitized)
  if (!sanitized) return friendly
  const compact = sanitized.replace(/\s+/g, ' ')
  return `${friendly}（${compact}）`
}

interface CaptureResult {
  exitCode: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
  timedOut: boolean
  truncated: boolean
  spawnError: NodeJS.ErrnoException | null
  durationMs: number
}

export class SshShellSession {
  readonly id: string
  readonly hostId: string
  readonly hostName: string
  readonly projectId: string | null
  readonly startedAt: string
  readonly pty = false as const
  readonly limitation = SESSION_OUTPUT_LIMITATION
  state: SshSessionView['state'] = 'starting'
  exitCode: number | null = null
  signal: NodeJS.Signals | null = null
  reason: string | null = null
  endedAt: string | null = null
  private readonly child: ChildProcess
  private readonly decoderOut = new StringDecoder('utf8')
  private readonly decoderErr = new StringDecoder('utf8')
  private output = ''
  private bufferStart = 0
  private totalChars = 0
  private intent: 'cancel' | 'close' | null = null
  private settled = false
  private resolveClosed!: () => void
  private readonly closedPromise: Promise<void>
  private resolveReady!: () => void
  private readonly readyPromise: Promise<void>
  private readonly maxBufferChars: number
  private readonly sanitizeSecrets: Array<string | null | undefined>

  constructor(params: {
    id: string
    hostId: string
    hostName: string
    projectId?: string | null
    child: ChildProcess
    maxBufferChars: number
    sanitizeSecrets?: Array<string | null | undefined>
  }) {
    this.id = params.id
    this.hostId = params.hostId
    this.hostName = params.hostName
    this.projectId = params.projectId ?? null
    this.child = params.child
    this.startedAt = nowIso()
    this.maxBufferChars = params.maxBufferChars
    this.sanitizeSecrets = params.sanitizeSecrets ?? []
    this.closedPromise = new Promise((resolve) => {
      this.resolveClosed = resolve
    })
    this.readyPromise = new Promise((resolve) => {
      this.resolveReady = resolve
    })

    this.child.stdout?.on('data', (chunk: Buffer | string) => {
      this.append(this.decoderOut.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
    })
    this.child.stderr?.on('data', (chunk: Buffer | string) => {
      this.append(this.decoderErr.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
    })
    this.child.stdin?.on('error', () => {
      // EPIPE after the remote side exits is expected; close handling reports state.
    })
    this.child.once('spawn', () => {
      if (this.state === 'starting') this.state = 'running'
      this.resolveReady()
    })
    this.child.once('error', (error) => {
      this.reason = sanitizeSshText(`SSH 子进程启动失败：${error.message}`, this.sanitizeSecrets) || 'SSH 子进程启动失败。'
      this.state = 'failed'
      this.endedAt = nowIso()
      this.resolveReady()
      this.finishClosed()
    })
    this.child.once('close', (code, signal) => {
      this.append(this.decoderOut.end())
      this.append(this.decoderErr.end())
      this.exitCode = code
      this.signal = signal
      this.endedAt = nowIso()
      if (this.intent === 'cancel') this.state = 'canceled'
      else if (this.intent === 'close') this.state = 'closed'
      else if (this.state !== 'failed') this.state = 'exited'
      this.finishClosed()
    })
  }

  private finishClosed(): void {
    if (this.settled) return
    this.settled = true
    this.resolveClosed()
  }

  private append(text: string): void {
    if (!text) return
    this.totalChars += text.length
    this.output += text
    if (this.output.length > this.maxBufferChars) {
      const drop = this.output.length - this.maxBufferChars
      this.output = this.output.slice(drop)
      this.bufferStart += drop
    }
  }

  get pid(): number | null {
    return typeof this.child.pid === 'number' ? this.child.pid : null
  }

  async waitReady(): Promise<void> {
    await this.readyPromise
  }

  async waitSpawn(): Promise<void> {
    await this.readyPromise
  }

  isActive(): boolean {
    return this.state === 'starting' || this.state === 'running'
  }

  isTerminal(): boolean {
    return TERMINAL_SESSION_STATES.has(this.state)
  }

  snapshot(after = 0): SshSessionView {
    const cursor = Number.isFinite(after) && after > 0 ? Math.floor(after) : 0
    const truncated = cursor < this.bufferStart
    const start = Math.max(cursor, this.bufferStart)
    const relative = Math.min(this.output.length, Math.max(0, start - this.bufferStart))
    return {
      sessionId: this.id,
      hostId: this.hostId,
      hostName: this.hostName,
      projectId: this.projectId,
      state: this.state,
      pty: false,
      limitation: this.limitation,
      pid: this.pid,
      startedAt: this.startedAt,
      endedAt: this.endedAt,
      exitCode: this.exitCode,
      signal: this.signal,
      reason: this.reason,
      seq: this.totalChars,
      next: this.totalChars,
      after: cursor,
      output: this.output.slice(relative),
      truncated,
    }
  }

  input(data: string): { sessionId: string; state: string; accepted: boolean; bytes: number; seq: number; next: number } {
    if (!this.isActive()) {
      throw new ApiError(422, 'INVALID_STATE_TRANSITION', 'SSH 会话已结束，不能继续写入输入。', 'The SSH session has ended and no longer accepts input.', {
        sessionId: this.id,
        state: this.state,
      })
    }
    const stdin = this.child.stdin
    if (!stdin || stdin.destroyed || stdin.writableEnded) {
      throw new ApiError(422, 'INVALID_STATE_TRANSITION', 'SSH 会话标准输入不可用。', 'The SSH session stdin is not writable.', {
        sessionId: this.id,
        state: this.state,
      })
    }
    try {
      stdin.write(data, 'utf8')
    } catch (error) {
      throw new ApiError(422, 'INVALID_STATE_TRANSITION', `写入 SSH 会话失败：${sanitizeSshText((error as Error).message, this.sanitizeSecrets)}`, 'Failed to write to the SSH session.', {
        sessionId: this.id,
      })
    }
    return {
      sessionId: this.id,
      state: this.state,
      accepted: true,
      bytes: Buffer.byteLength(data, 'utf8'),
      seq: this.totalChars,
      next: this.totalChars,
    }
  }

  private async terminate(graceMs: number): Promise<void> {
    const pid = this.child.pid
    if (pid) {
      await terminateProcessTree(pid, { processGroup: false, graceMs })
    } else {
      try {
        this.child.kill()
      } catch {
        // ignore
      }
    }
  }

  async close(): Promise<SshSessionView> {
    if (this.isTerminal()) return this.snapshot()
    this.intent = 'close'
    if (this.state !== 'starting') this.state = 'running'
    try {
      this.child.stdin?.end()
    } catch {
      // ignore
    }
    const exited = await Promise.race([
      this.closedPromise.then(() => true),
      sleep(250).then(() => false),
    ])
    if (!exited) {
      await this.terminate(100)
      await Promise.race([this.closedPromise, sleep(1500)])
    }
    if (!TERMINAL_SESSION_STATES.has(this.state)) {
      this.state = 'closed'
      this.endedAt = this.endedAt ?? nowIso()
    }
    return this.snapshot()
  }

  async cancel(reason = '用户取消会话'): Promise<SshSessionView> {
    if (this.isTerminal()) return this.snapshot()
    this.intent = 'cancel'
    this.reason = reason
    this.state = 'canceled'
    try {
      this.child.stdin?.end()
    } catch {
      // ignore
    }
    await this.terminate(100)
    await Promise.race([this.closedPromise, sleep(1500)])
    return this.snapshot()
  }
}

export class SshForwardProcess {
  readonly id: string
  readonly hostId: string
  readonly mode: SshForwardMode
  readonly localHost: string
  readonly localPort: number
  readonly remoteHost: string
  readonly remotePort: number
  readonly startedAt: string
  state: SshForwardView['state'] = 'starting'
  exitCode: number | null = null
  signal: NodeJS.Signals | null = null
  endedAt: string | null = null
  reason: string | null = null
  private readonly child: ChildProcess
  private stderrBuffer = ''
  private intent: 'stop' | null = null
  private settled = false
  private resolveClosed!: () => void
  private readonly closedPromise: Promise<void>
  private resolveReady!: () => void
  private readonly readyPromise: Promise<void>
  private readonly sanitizeSecrets: Array<string | null | undefined>

  constructor(params: {
    id: string
    hostId: string
    mode: SshForwardMode
    localHost: string
    localPort: number
    remoteHost: string
    remotePort: number
    child: ChildProcess
    sanitizeSecrets?: Array<string | null | undefined>
  }) {
    this.id = params.id
    this.hostId = params.hostId
    this.mode = params.mode
    this.localHost = params.localHost
    this.localPort = params.localPort
    this.remoteHost = params.remoteHost
    this.remotePort = params.remotePort
    this.child = params.child
    this.startedAt = nowIso()
    this.sanitizeSecrets = params.sanitizeSecrets ?? []
    this.closedPromise = new Promise((resolve) => {
      this.resolveClosed = resolve
    })
    this.readyPromise = new Promise((resolve) => {
      this.resolveReady = resolve
    })
    this.child.stdout?.on('data', () => {
      // Forwarding mode has no stdout protocol; consume to avoid blocking.
    })
    this.child.stderr?.on('data', (chunk: Buffer | string) => {
      const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk
      this.stderrBuffer = `${this.stderrBuffer}${text}`.slice(-4096)
    })
    this.child.once('spawn', () => {
      this.resolveReady()
    })
    this.child.once('error', (error) => {
      this.reason = sanitizeSshText(`SSH 端口转发子进程启动失败：${error.message}`, this.sanitizeSecrets) || 'SSH 端口转发子进程启动失败。'
      this.state = 'failed'
      this.endedAt = nowIso()
      this.resolveReady()
      this.finishClosed()
    })
    this.child.once('close', (code, signal) => {
      this.exitCode = code
      this.signal = signal
      this.endedAt = nowIso()
      if (this.intent === 'stop') {
        this.state = 'stopped'
      } else if (code === 0) {
        this.state = 'stopped'
      } else {
        this.state = 'failed'
        this.reason = describeSshFailure(this.stderrBuffer || `ssh exited with code ${String(code ?? 'unknown')}`, this.sanitizeSecrets[0])
      }
      this.finishClosed()
    })
  }

  private finishClosed(): void {
    if (this.settled) return
    this.settled = true
    this.resolveClosed()
  }

  get pid(): number | null {
    return typeof this.child.pid === 'number' ? this.child.pid : null
  }

  async waitSpawn(): Promise<void> {
    await this.readyPromise
  }

  activate(): void {
    if (this.state === 'starting') this.state = 'active'
  }

  isActive(): boolean {
    return this.state === 'starting' || this.state === 'active'
  }

  isTerminal(): boolean {
    return TERMINAL_FORWARD_STATES.has(this.state)
  }

  snapshot(): SshForwardView {
    return {
      forwardId: this.id,
      hostId: this.hostId,
      mode: this.mode,
      state: this.state,
      localHost: this.localHost,
      localPort: this.localPort,
      remoteHost: this.remoteHost,
      remotePort: this.remotePort,
      bindHost: '127.0.0.1',
      pid: this.pid,
      startedAt: this.startedAt,
      endedAt: this.endedAt,
      exitCode: this.exitCode,
      signal: this.signal,
      reason: this.reason,
    }
  }

  async stop(): Promise<SshForwardView> {
    if (this.isTerminal()) return this.snapshot()
    this.intent = 'stop'
    const pid = this.child.pid
    if (pid) {
      await terminateProcessTree(pid, { processGroup: false, graceMs: 100 })
    } else {
      try {
        this.child.kill()
      } catch {
        // ignore
      }
    }
    await Promise.race([this.closedPromise, sleep(1500)])
    if (!TERMINAL_FORWARD_STATES.has(this.state)) {
      this.state = 'stopped'
      this.endedAt = this.endedAt ?? nowIso()
    }
    return this.snapshot()
  }
}

const GIT_TASK_DEFAULT_ARGS = ['status', '--porcelain=v1', '--branch', '--untracked-files=normal'] as const

const GIT_TASK_FLAG_ALLOWLIST: Record<string, Set<string>> = {
  status: new Set([
    '--porcelain=v1',
    '--porcelain=v2',
    '--short',
    '--branch',
    '--untracked-files=normal',
    '--untracked-files=all',
    '--untracked-files=no',
    '--show-stash',
    '--ahead-behind',
    '--no-ahead-behind',
  ]),
  log: new Set([
    '--oneline',
    '--decorate',
    '--decorate=short',
    '--decorate=full',
    '--stat',
    '--name-only',
    '--name-status',
    '--graph',
    '--all',
    '--no-color',
    '--abbrev-commit',
    '--pretty=oneline',
    '--pretty=short',
    '--pretty=medium',
    '-n',
  ]),
  diff: new Set([
    '--stat',
    '--name-only',
    '--name-status',
    '--cached',
    '--staged',
    '--check',
    '--no-color',
    '--color=never',
    '--shortstat',
    '--numstat',
    '--summary',
    '--word-diff',
    '--',
  ]),
  show: new Set(['--stat', '--name-only', '--name-status', '--no-patch', '--oneline', '--no-color']),
  branch: new Set(['--list', '--show-current', '--all', '--remotes', '--verbose', '--no-color', '--no-abbrev', '-a', '-r', '-v', '-vv']),
  'rev-parse': new Set([
    '--show-toplevel',
    '--abbrev-ref',
    '--git-dir',
    '--is-inside-work-tree',
    '--short',
    '--verify',
    '--absolute-git-dir',
    '--show-prefix',
  ]),
  'ls-files': new Set(['-m', '--modified', '--deleted', '--others', '--exclude-standard', '--cached', '--stage', '--short', '-o']),
  'ls-tree': new Set(['-r', '--name-only', '--full-name', '-d', '--name-status']),
}

const GIT_TASK_TOKEN_RE = /^[A-Za-z0-9_.,:=@%+^~/-]+$/

function validateGitTaskArgs(rawArgs: string[]): string[] {
  const args = rawArgs.length === 0 ? [...GIT_TASK_DEFAULT_ARGS] : rawArgs
  if (args.length > MAX_TASK_ARGS) {
    throw validationError(`git args 不能超过 ${MAX_TASK_ARGS} 项。`, `git args must have at most ${MAX_TASK_ARGS} entries.`, { field: 'args' })
  }
  const totalChars = args.reduce((sum, token) => sum + token.length, 0)
  if (totalChars > 1024) {
    throw validationError('git args 总长度不能超过 1024 个字符。', 'git args must be at most 1024 characters in total.', { field: 'args' })
  }
  const subcommand = args[0] ?? ''
  const allowedFlags = GIT_TASK_FLAG_ALLOWLIST[subcommand]
  if (!allowedFlags) {
    throw validationError(
      `git 只读引擎仅允许子命令：${Object.keys(GIT_TASK_FLAG_ALLOWLIST).join(', ')}。`,
      'The read-only git engine only allows an explicit read-only subcommand allowlist.',
      { field: 'args', subcommand },
    )
  }
  let previousWasCountFlag = false
  for (let index = 1; index < args.length; index += 1) {
    const token = args[index] ?? ''
    if (!token) {
      throw validationError('git args 不能包含空字符串。', 'git args must not contain empty values.', { field: 'args' })
    }
    if (token.startsWith('-')) {
      const numericFlag = subcommand === 'log' && (/^-n\d{1,4}$/.test(token) || /^--max-count=\d{1,4}$/.test(token))
      if (!allowedFlags.has(token) && !numericFlag) {
        throw validationError(`git args 包含不允许的选项：${token}。`, `git args contains a disallowed option: ${token}.`, { field: 'args', token })
      }
      previousWasCountFlag = subcommand === 'log' && token === '-n'
      continue
    }
    if (!GIT_TASK_TOKEN_RE.test(token)) {
      throw validationError('git args 包含不允许的字符。', 'git args contains disallowed characters.', { field: 'args', token })
    }
    if (previousWasCountFlag) {
      if (!/^\d{1,4}$/.test(token)) {
        throw validationError('git log -n 后必须是 1–4 位数字。', 'git log -n must be followed by a 1-4 digit count.', { field: 'args' })
      }
      previousWasCountFlag = false
      continue
    }
    previousWasCountFlag = false
    if (subcommand === 'branch') {
      throw validationError('git branch 只读引擎不接受位置参数。', 'The read-only git branch engine does not accept positional arguments.', { field: 'args' })
    }
  }
  if (previousWasCountFlag) {
    throw validationError('git log -n 后缺少数量。', 'git log -n is missing its count argument.', { field: 'args' })
  }
  return args
}

function validateTaskEngine(raw: unknown): SshTaskEngine {
  const value = typeof raw === 'string' ? raw.trim() : ''
  if (!(SSH_TASK_ENGINES as readonly string[]).includes(value)) {
    throw validationError(
      `engine 必须是以下之一：${SSH_TASK_ENGINES.join(', ')}。`,
      `engine must be one of: ${SSH_TASK_ENGINES.join(', ')}.`,
      { field: 'engine' },
    )
  }
  return value as SshTaskEngine
}

function validateTaskPromptText(raw: unknown): string {
  if (raw === undefined || raw === null) return ''
  if (typeof raw !== 'string') {
    throw validationError('prompt 必须是字符串。', 'prompt must be a string.', { field: 'prompt' })
  }
  if (raw.length > MAX_TASK_PROMPT_CHARS) {
    throw validationError(`prompt 不能超过 ${MAX_TASK_PROMPT_CHARS} 个字符。`, `prompt must be at most ${MAX_TASK_PROMPT_CHARS} characters.`, { field: 'prompt' })
  }
  if (Buffer.byteLength(raw, 'utf8') > MAX_TASK_PROMPT_BYTES) {
    throw validationError('prompt 的 UTF-8 字节数超过限制。', 'prompt exceeds the UTF-8 byte limit.', { field: 'prompt' })
  }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(raw)) {
    throw validationError('prompt 不能包含控制字符（换行和制表符除外）。', 'prompt must not contain control characters other than newlines and tabs.', { field: 'prompt' })
  }
  return raw
}

function validateTaskArgs(raw: unknown): string[] {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) {
    throw validationError('args 必须是字符串数组。', 'args must be an array of strings.', { field: 'args' })
  }
  if (raw.length > MAX_TASK_ARGS) {
    throw validationError(`args 不能超过 ${MAX_TASK_ARGS} 项。`, `args must have at most ${MAX_TASK_ARGS} entries.`, { field: 'args' })
  }
  const args: string[] = []
  for (const entry of raw) {
    if (typeof entry !== 'string') {
      throw validationError('args 必须是字符串数组。', 'args must be an array of strings.', { field: 'args' })
    }
    if (!entry || entry.length > MAX_TASK_ARG_CHARS) {
      throw validationError(`每个 arg 必须为 1–${MAX_TASK_ARG_CHARS} 个字符。`, `Each arg must be 1-${MAX_TASK_ARG_CHARS} characters.`, { field: 'args' })
    }
    if (/[\u0000-\u001f\u007f]/.test(entry)) {
      throw validationError('args 不能包含控制字符。', 'args must not contain control characters.', { field: 'args' })
    }
    args.push(entry)
  }
  return args
}

function validateTaskWorktreeId(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null
  if (typeof raw !== 'string') {
    throw validationError('worktreeId 必须是字符串。', 'worktreeId must be a string.', { field: 'worktreeId' })
  }
  const value = raw.trim()
  if (!value) return null
  if (value.length > 500) {
    throw validationError('worktreeId 不能超过 500 个字符。', 'worktreeId must be at most 500 characters.', { field: 'worktreeId' })
  }
  if (hasControlChars(value)) {
    throw validationError('worktreeId 不能包含控制字符。', 'worktreeId must not contain control characters.', { field: 'worktreeId' })
  }
  return value
}

function validateTaskTimeoutMs(raw: unknown, defaultTimeoutMs: number): number {
  if (raw === undefined || raw === null) return defaultTimeoutMs
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 100 || value > MAX_TASK_TIMEOUT_MS) {
    throw validationError(`timeoutMs 必须是 100–${MAX_TASK_TIMEOUT_MS} 之间的整数。`, `timeoutMs must be an integer between 100 and ${MAX_TASK_TIMEOUT_MS}.`, {
      field: 'timeoutMs',
    })
  }
  return value
}

function redactTaskSecrets(text: string, secrets: Array<string | null | undefined>): string {
  if (!text) return ''
  let value = text
  for (const secret of secrets) {
    if (!secret) continue
    const trimmed = secret.trim()
    if (trimmed.length >= 3) {
      value = value.split(secret).join('<redacted>')
      if (trimmed !== secret) value = value.split(trimmed).join('<redacted>')
    }
  }
  return value
}

const PEM_BEGIN_RE = /-----BEGIN [^-]*PRIVATE KEY-----/
const PEM_END_RE = /-----END [^-]*PRIVATE KEY-----/

function partialPemTailLength(text: string): number {
  const markers = ['-----BEGIN ', '-----END ', 'PRIVATE KEY-----']
  let best = 0
  for (const marker of markers) {
    const max = Math.min(marker.length - 1, text.length)
    for (let length = max; length > 0; length -= 1) {
      if (text.endsWith(marker.slice(0, length))) {
        if (length > best) best = length
        break
      }
    }
  }
  return best
}

/** Streaming redactor for private key blocks (without buffering ordinary output). */
class TaskOutputRedactor {
  private inKeyBlock = false
  private carrying = ''
  constructor(private readonly secrets: Array<string | null | undefined>) {}

  push(chunk: string): string {
    if (!chunk) return ''
    let text = this.carrying + chunk
    this.carrying = ''
    let out = ''
    while (text.length > 0) {
      if (this.inKeyBlock) {
        const endIndex = text.search(PEM_END_RE)
        if (endIndex < 0) {
          // Keep only a short tail so a split END marker can still be recognized.
          this.carrying = text.slice(-40)
          return redactTaskSecrets(out, this.secrets)
        }
        const match = PEM_END_RE.exec(text.slice(endIndex))
        text = text.slice(endIndex + (match?.[0].length ?? 0))
        this.inKeyBlock = false
        continue
      }
      const beginIndex = text.search(PEM_BEGIN_RE)
      if (beginIndex >= 0) {
        const match = PEM_BEGIN_RE.exec(text.slice(beginIndex))
        out += `${text.slice(0, beginIndex)}[redacted-private-key]`
        text = text.slice(beginIndex + (match?.[0].length ?? 0))
        this.inKeyBlock = true
        continue
      }
      const keep = partialPemTailLength(text)
      if (keep > 0) {
        out += text.slice(0, text.length - keep)
        this.carrying = text.slice(text.length - keep)
      } else {
        out += text
      }
      text = ''
    }
    return redactTaskSecrets(out, this.secrets)
  }

  flush(): string {
    if (this.inKeyBlock) {
      this.carrying = ''
      return ''
    }
    const trailing = redactTaskSecrets(this.carrying, this.secrets)
    this.carrying = ''
    return trailing
  }
}

export class SshTaskProcess {
  readonly id: string
  readonly hostId: string
  readonly hostName: string
  readonly projectId: string
  readonly projectName: string
  readonly worktreeId: string | null
  readonly remotePath: string
  readonly engine: SshTaskEngine
  readonly args: string[]
  readonly startedBy: string
  readonly timeoutMs: number
  readonly startedAt: string
  state: SshTaskState = 'starting'
  exitCode: number | null = null
  signal: NodeJS.Signals | null = null
  reason: string | null = null
  timedOut = false
  endedAt: string | null = null
  spawnError: NodeJS.ErrnoException | null = null

  private readonly child: ChildProcess
  private readonly decoderOut = new StringDecoder('utf8')
  private readonly decoderErr = new StringDecoder('utf8')
  private readonly redactorOut: TaskOutputRedactor
  private readonly redactorErr: TaskOutputRedactor
  private readonly maxBufferChars: number
  private readonly sanitizeSecrets: Array<string | null | undefined>
  private readonly onPersist: (task: SshTaskProcess) => void
  private output = ''
  private bufferStart = 0
  private totalChars = 0
  private dropped = false
  private intent: 'cancel' | 'close' | 'timeout' | 'lost' | null = null
  private settled = false
  private disposed = false
  private readyResolved = false
  private resolveClosed!: () => void
  private readonly closedPromise: Promise<void>
  private resolveReady!: () => void
  private readonly readyPromise: Promise<void>
  private timeoutTimer: NodeJS.Timeout | null = null
  private persistTimer: NodeJS.Timeout | null = null

  constructor(params: {
    id: string
    hostId: string
    hostName: string
    projectId: string
    projectName: string
    worktreeId: string | null
    remotePath: string
    engine: SshTaskEngine
    args: string[]
    startedBy: string
    timeoutMs: number
    child: ChildProcess
    maxBufferChars: number
    sanitizeSecrets?: Array<string | null | undefined>
    onPersist: (task: SshTaskProcess) => void
  }) {
    this.id = params.id
    this.hostId = params.hostId
    this.hostName = params.hostName
    this.projectId = params.projectId
    this.projectName = params.projectName
    this.worktreeId = params.worktreeId
    this.remotePath = params.remotePath
    this.engine = params.engine
    this.args = [...params.args]
    this.startedBy = params.startedBy
    this.timeoutMs = params.timeoutMs
    this.child = params.child
    this.maxBufferChars = params.maxBufferChars
    this.sanitizeSecrets = params.sanitizeSecrets ?? []
    this.onPersist = params.onPersist
    this.redactorOut = new TaskOutputRedactor(this.sanitizeSecrets)
    this.redactorErr = new TaskOutputRedactor(this.sanitizeSecrets)
    this.startedAt = nowIso()
    this.closedPromise = new Promise((resolve) => {
      this.resolveClosed = resolve
    })
    this.readyPromise = new Promise((resolve) => {
      this.resolveReady = resolve
    })

    this.child.stdout?.on('data', (chunk: Buffer | string) => {
      this.append(this.redactorOut.push(this.decoderOut.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))))
    })
    this.child.stderr?.on('data', (chunk: Buffer | string) => {
      this.append(this.redactorErr.push(this.decoderErr.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))))
    })
    this.child.stdout?.on('error', () => undefined)
    this.child.stderr?.on('error', () => undefined)
    this.child.stdin?.on('error', () => {
      // EPIPE after the remote command exits is expected; close handling reports state.
    })
    this.child.once('spawn', () => {
      if (this.state === 'starting') this.state = 'running'
      this.resolveReadyOnce()
      this.persistNow()
    })
    this.child.once('error', (error) => {
      this.spawnError = error as NodeJS.ErrnoException
      this.clearTimers()
      this.reason = sanitizeSshText(`SSH 任务子进程启动失败：${error.message}`, this.sanitizeSecrets) || 'SSH 任务子进程启动失败。'
      if (!this.intent) this.state = 'failed'
      this.endedAt = this.endedAt ?? nowIso()
      this.resolveReadyOnce()
      this.persistNow()
      this.finishClosed()
    })
    this.child.once('close', (code, signal) => {
      this.flushDecoders()
      this.clearTimeoutTimer()
      if (this.persistTimer) {
        clearTimeout(this.persistTimer)
        this.persistTimer = null
      }
      this.exitCode = code
      this.signal = signal
      this.endedAt = this.endedAt ?? nowIso()
      if (this.intent === 'cancel') this.state = 'canceled'
      else if (this.intent === 'close') this.state = 'closed'
      else if (this.intent === 'lost') this.state = 'lost'
      else if (this.intent === 'timeout') {
        this.timedOut = true
        this.state = 'failed'
      } else if (this.state !== 'failed') {
        if (code === 0) {
          this.state = 'completed'
        } else {
          this.state = 'failed'
          if (!this.reason) this.reason = this.buildExitReason()
        }
      }
      if (this.state === 'failed' && !this.reason) this.reason = this.buildExitReason()
      this.resolveReadyOnce()
      this.persistNow()
      this.finishClosed()
    })

    this.timeoutTimer = setTimeout(() => {
      if (this.isTerminal() || this.settled || this.intent) return
      this.timedOut = true
      const seconds = Math.max(1, Math.round(this.timeoutMs / 1000))
      const reason = `远程任务执行超时（${seconds}s），已终止 SSH 通道并请求终止远端进程组。`
      void this.terminate('timeout', reason)
    }, Math.max(100, this.timeoutMs))
    this.timeoutTimer.unref?.()
  }

  private clearTimeoutTimer(): void {
    if (this.timeoutTimer) {
      clearTimeout(this.timeoutTimer)
      this.timeoutTimer = null
    }
  }

  private clearTimers(): void {
    this.clearTimeoutTimer()
    if (this.persistTimer) {
      clearTimeout(this.persistTimer)
      this.persistTimer = null
    }
  }

  private resolveReadyOnce(): void {
    if (this.readyResolved) return
    this.readyResolved = true
    this.resolveReady()
  }

  private finishClosed(): void {
    if (this.settled) return
    this.settled = true
    this.resolveClosed()
  }

  private flushDecoders(): void {
    this.append(this.redactorOut.push(this.decoderOut.end()))
    this.append(this.redactorOut.flush())
    this.append(this.redactorErr.push(this.decoderErr.end()))
    this.append(this.redactorErr.flush())
  }

  private append(text: string): void {
    if (!text) return
    this.totalChars += text.length
    this.output += text
    if (this.output.length > this.maxBufferChars) {
      const drop = this.output.length - this.maxBufferChars
      this.output = this.output.slice(drop)
      this.bufferStart += drop
      this.dropped = true
    }
    this.schedulePersist()
  }

  private schedulePersist(): void {
    if (this.settled || this.disposed || this.persistTimer) return
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null
      this.persistNow()
    }, TASK_PERSIST_INTERVAL_MS)
    this.persistTimer.unref?.()
  }

  persistNow(): void {
    if (this.disposed) return
    try {
      this.onPersist(this)
    } catch {
      // Persistence must not crash the task stream.
    }
  }

  /** Stop all late persistence/cleanup callbacks after the runtime removes this task row. */
  dispose(): void {
    this.disposed = true
    this.clearTimers()
  }

  private buildExitReason(): string {
    const tail = sanitizeSshText(this.output.slice(-1600), this.sanitizeSecrets)
    const lastLine = tail
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .at(-1)
    const detail = lastLine ? `：${lastLine}` : ''
    const raw = `远程任务失败（退出码 ${this.exitCode ?? 'unknown'}${this.signal ? `，信号 ${this.signal}` : ''}）${detail}`
    return sanitizeSshText(raw, this.sanitizeSecrets)
  }

  get pid(): number | null {
    return typeof this.child.pid === 'number' ? this.child.pid : null
  }

  async waitSpawn(): Promise<void> {
    await this.readyPromise
  }

  isActive(): boolean {
    return this.state === 'starting' || this.state === 'running'
  }

  isTerminal(): boolean {
    return TERMINAL_TASK_STATES.has(this.state)
  }

  writeConfig(payload: string): void {
    try {
      this.child.stdin?.end(payload, 'utf8')
    } catch {
      // The ssh child may have exited before consuming the fixed stdin payload.
    }
  }

  snapshot(after = 0): SshTaskView {
    const cursor = Number.isFinite(after) && after > 0 ? Math.floor(after) : 0
    const truncated = cursor < this.bufferStart
    const start = Math.max(cursor, this.bufferStart)
    const relative = Math.min(this.output.length, Math.max(0, start - this.bufferStart))
    let durationMs: number | null = null
    if (this.endedAt) {
      const started = Date.parse(this.startedAt)
      const ended = Date.parse(this.endedAt)
      if (Number.isFinite(started) && Number.isFinite(ended) && ended >= started) durationMs = ended - started
    }
    return {
      taskId: this.id,
      hostId: this.hostId,
      hostName: this.hostName,
      projectId: this.projectId,
      projectName: this.projectName,
      worktreeId: this.worktreeId,
      remotePath: this.remotePath,
      engine: this.engine,
      args: [...this.args],
      state: this.state,
      startedBy: this.startedBy,
      startedAt: this.startedAt,
      endedAt: this.endedAt,
      exitCode: this.exitCode,
      signal: this.signal,
      reason: this.reason,
      timedOut: this.timedOut,
      timeoutMs: this.timeoutMs,
      durationMs,
      seq: this.totalChars,
      next: this.totalChars,
      after: cursor,
      output: redactTaskSecrets(this.output.slice(relative), this.sanitizeSecrets),
      truncated,
    }
  }

  persistRow(): SshTaskRow {
    return {
      id: this.id,
      host_id: this.hostId,
      project_id: this.projectId,
      worktree_id: this.worktreeId,
      remote_path: this.remotePath,
      engine: this.engine,
      args_json: JSON.stringify(this.args),
      state: this.state,
      exit_code: this.exitCode,
      signal: this.signal,
      reason: this.reason,
      timed_out: this.timedOut ? 1 : 0,
      output: this.output,
      seq: this.totalChars,
      truncated: this.dropped ? 1 : 0,
      started_by: this.startedBy,
      started_at: this.startedAt,
      ended_at: this.endedAt,
      updated_at: nowIso(),
      timeout_ms: this.timeoutMs,
    }
  }

  private async terminate(intent: 'cancel' | 'close' | 'timeout' | 'lost', reason?: string): Promise<void> {
    if (this.settled) return
    if (this.intent && intent !== 'timeout' && intent !== 'lost') return
    this.intent = intent
    if (reason) this.reason = sanitizeSshText(reason, this.sanitizeSecrets)
    if (intent === 'cancel') this.state = 'canceled'
    else if (intent === 'close') this.state = 'closed'
    else if (intent === 'timeout') {
      this.timedOut = true
      this.state = 'failed'
      if (!this.reason) this.reason = `远程任务执行超时（${this.timeoutMs}ms），已终止 SSH 通道。`
    } else if (intent === 'lost') {
      this.state = 'lost'
      if (!this.reason) this.reason = '服务或所属项目已关闭，远程任务状态未知。'
    }
    this.endedAt = this.endedAt ?? nowIso()
    this.clearTimers()
    try {
      this.child.stdin?.end()
    } catch {
      // ignore
    }
    const pid = this.pid
    if (pid) {
      await terminateProcessTree(pid, { processGroup: false, graceMs: 100 })
    } else {
      try {
        this.child.kill('SIGKILL')
      } catch {
        // ignore
      }
    }
    await Promise.race([this.closedPromise, sleep(1500)])
    if (!this.settled) {
      try {
        this.child.kill('SIGKILL')
      } catch {
        // ignore
      }
    }
    this.persistNow()
  }

  async cancel(reason = '用户取消远程任务'): Promise<SshTaskView> {
    if (this.isTerminal()) return this.snapshot()
    await this.terminate('cancel', reason)
    return this.snapshot()
  }

  async close(reason = '用户关闭远程任务'): Promise<SshTaskView> {
    if (this.isTerminal()) return this.snapshot()
    await this.terminate('close', reason)
    return this.snapshot()
  }

  async shutdown(reason = '服务正在关闭，远程任务被中断，远端进程状态未知。'): Promise<SshTaskView> {
    if (this.isTerminal()) return this.snapshot()
    await this.terminate('lost', reason)
    return this.snapshot()
  }
}

export class StudioSshRuntime {
  readonly db: RelayDatabase
  readonly sshBinary: string
  readonly knownHostsFile: string
  readonly platform: NodeJS.Platform
  private readonly allowedKeyDirs: string[]
  private readonly extraEnv: NodeJS.ProcessEnv
  private readonly testTimeoutMs: number
  private readonly execTimeoutMs: number
  private readonly forwardStartupMs: number
  private readonly maxOutputBytes: number
  private readonly maxBufferChars: number
  private readonly maxFileBytes: number
  private readonly maxListEntries: number
  private readonly taskTimeoutMs: number
  private readonly sessions = new Map<string, SshShellSession>()
  private readonly forwards = new Map<string, SshForwardProcess>()
  private readonly tasks = new Map<string, SshTaskProcess>()

  constructor(options: StudioSshRuntimeOptions) {
    this.db = options.db
    this.platform = options.platform ?? process.platform
    this.sshBinary = resolveSshBinary(options.sshBinary, this.platform)
    const configuredKnownHosts =
      options.knownHostsFile?.trim() ||
      process.env.STUDIO_SSH_KNOWN_HOSTS?.trim() ||
      path.join(os.homedir(), '.ssh', 'known_hosts')
    this.knownHostsFile = path.resolve(expandHome(configuredKnownHosts))
    const envKeyDirs = (process.env.STUDIO_SSH_KEY_DIRS ?? '')
      .split(path.delimiter)
      .map((entry) => entry.trim())
      .filter(Boolean)
    this.allowedKeyDirs = [
      path.join(os.homedir(), '.ssh'),
      ...envKeyDirs,
      ...(options.allowedKeyDirs ?? []),
    ].map((entry) => path.resolve(expandHome(entry)))
    this.extraEnv = options.env ?? {}
    this.testTimeoutMs = Math.max(100, Math.floor(options.testTimeoutMs ?? DEFAULT_TEST_TIMEOUT_MS))
    this.execTimeoutMs = Math.max(100, Math.floor(options.execTimeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS))
    this.forwardStartupMs = Math.max(20, Math.floor(options.forwardStartupMs ?? DEFAULT_FORWARD_STARTUP_MS))
    this.maxOutputBytes = Math.max(1024, Math.floor(options.maxOutputBytes ?? DEFAULT_EXEC_OUTPUT_BYTES))
    this.maxBufferChars = Math.max(4096, Math.floor(options.maxBufferChars ?? DEFAULT_SHELL_BUFFER_CHARS))
    this.maxFileBytes = Math.max(1024, Math.floor(options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES))
    this.maxListEntries = Math.max(1, Math.min(2000, Math.floor(options.maxListEntries ?? DEFAULT_MAX_LIST_ENTRIES)))
    this.taskTimeoutMs = Math.max(
      100,
      Math.min(MAX_TASK_TIMEOUT_MS, Math.floor(options.taskTimeoutMs ?? DEFAULT_TASK_TIMEOUT_MS)),
    )
    ensureStudioSshSchema(this.db)
    this.markOrphanTasks()
  }

  private markOrphanTasks(): void {
    const now = nowIso()
    this.db
      .prepare(
        `UPDATE studio_ssh_tasks
         SET state = 'lost',
             reason = CASE WHEN reason IS NULL OR reason = '' THEN ? ELSE reason END,
             ended_at = COALESCE(ended_at, ?),
             updated_at = ?
         WHERE state IN ('starting', 'running')`,
      )
      .run('服务重启后遗留任务状态未知（原远程进程可能仍在运行，未伪装为运行中）。', now, now)
  }

  private connectTimeoutMs(): number {
    // ssh ConnectTimeout is in whole seconds; allow at least one second to connect.
    return Math.max(1000, Math.min(this.testTimeoutMs, this.execTimeoutMs, 30_000))
  }

  private invocation(host: SshHostRow, keyPath: string | null): SshInvocationContext {
    return {
      knownHostsFile: this.knownHostsFile,
      connectTimeoutMs: this.connectTimeoutMs(),
      keyPath,
      platform: this.platform,
    }
  }

  private validateKeyPath(raw: string): string {
    const trimmed = raw.trim()
    if (!trimmed) {
      throw validationError('私钥认证必须提供受控 key 路径。', 'Key authentication requires a controlled key path.', { field: 'credentialRef' })
    }
    if (trimmed.length > 512) {
      throw validationError('受控 key 路径过长。', 'The controlled key path is too long.', { field: 'credentialRef' })
    }
    if (hasControlChars(trimmed)) {
      throw validationError('受控 key 路径不能包含控制字符。', 'The controlled key path must not contain control characters.', { field: 'credentialRef' })
    }
    const expanded = expandHome(trimmed)
    if (!path.isAbsolute(expanded)) {
      throw validationError('受控 key 路径必须是绝对路径或以 ~/ 开头。', 'The controlled key path must be absolute or start with ~/.', { field: 'credentialRef' })
    }
    const resolved = path.resolve(expanded)
    const allowed = this.allowedKeyDirs.some((root) => {
      if (!isInside(root, resolved)) return false
      try {
        const realRoot = fs.existsSync(root) ? fs.realpathSync.native(root) : root
        const realCandidate = fs.existsSync(resolved) ? fs.realpathSync.native(resolved) : resolved
        return isInside(realRoot, realCandidate)
      } catch {
        return false
      }
    })
    if (!allowed) {
      throw validationError(
        '受控 key 路径必须位于允许目录内（默认 ~/.ssh，或通过 STUDIO_SSH_KEY_DIRS 配置）。',
        'The controlled key path must be inside an allowed directory (default ~/.ssh or STUDIO_SSH_KEY_DIRS).',
        { field: 'credentialRef' },
      )
    }
    let stat: fs.Stats
    try {
      stat = fs.statSync(resolved)
    } catch {
      throw validationError('受控私钥文件不存在或不可访问。', 'The controlled private key file does not exist or is inaccessible.', { field: 'credentialRef' })
    }
    if (!stat.isFile()) {
      throw validationError('受控 key 路径必须指向文件。', 'The controlled key path must point to a file.', { field: 'credentialRef' })
    }
    return resolved
  }

  private validateCredential(auth: SshAuthMode, raw: string | null | undefined, existingKeyPath?: string | null): string | null {
    if (auth === 'agent') return null
    const provided = typeof raw === 'string' ? raw.trim() : ''
    if (provided) return this.validateKeyPath(provided)
    if (existingKeyPath) return this.validateKeyPath(existingKeyPath)
    throw validationError('私钥认证必须提供受控 key 路径。', 'Key authentication requires a controlled key path.', { field: 'credentialRef' })
  }

  private mapHost(row: SshHostRow): SshHostView {
    const supported = row.auth === 'agent' || row.auth === 'key'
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
      jump: parseJson<unknown>(row.jump_json, null),
      version: Number(row.version),
      fingerprint: row.fingerprint,
      supported,
      authSupported: supported,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  private requireHost(hostId: string): SshHostRow {
    const row = this.db.prepare('SELECT * FROM studio_ssh_hosts WHERE id = ?').get(hostId) as unknown as
      | SshHostRow
      | undefined
    if (!row) throw notFound('SSH 主机', hostId)
    return row
  }

  private assertVersion(row: SshHostRow, expectedVersion: number | undefined): void {
    if (expectedVersion !== undefined && Number(row.version) !== Number(expectedVersion)) {
      throw versionConflict('SSH 主机版本已变化。', 'The SSH host version is stale.', {
        hostId: row.id,
        expectedVersion,
        currentVersion: Number(row.version),
      })
    }
  }

  private assertUniqueHost(excludeId: string | null, name: string, address: string, port: number, user: string): void {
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

  listHosts(): { items: SshHostView[] } {
    const rows = this.db
      .prepare('SELECT * FROM studio_ssh_hosts ORDER BY lower(name) ASC, id ASC')
      .all() as unknown as SshHostRow[]
    return { items: rows.map((row) => this.mapHost(row)) }
  }

  getHost(hostId: string): SshHostView {
    return this.mapHost(this.requireHost(hostId))
  }

  createHost(input: SshHostCreateInput): SshHostView {
    const name = validateName(input.name)
    const address = validateSshAddress(input.address)
    const port = validatePort(input.port ?? 22)
    const user = validateSshUser(input.user)
    const auth = validateAuth(input.auth)
    if (input.credentialRef !== undefined && input.credentialRef !== null && typeof input.credentialRef !== 'string') {
      throw validationError('credentialRef 必须是受控 key 路径字符串。', 'credentialRef must be a string key path.', { field: 'credentialRef' })
    }
    const credentialRef = this.validateCredential(auth, input.credentialRef ?? null)
    const dir = input.dir === undefined || input.dir === null || input.dir === '' ? null : validateRemoteDir(input.dir)
    this.assertUniqueHost(null, name, address, port, user)
    const hostId = makeId('HOST')
    const now = nowIso()
    this.db
      .prepare(
        `INSERT INTO studio_ssh_hosts(
          id, name, address, port, "user", auth, credential_ref, dir, jump_json, version, fingerprint, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 1, NULL, ?, ?)`,
      )
      .run(hostId, name, address, port, user, auth, credentialRef, dir, now, now)
    return this.getHost(hostId)
  }

  updateHost(hostId: string, input: SshHostPatchInput): SshHostView {
    const row = this.requireHost(hostId)
    this.assertVersion(row, input.expectedVersion)
    const name = input.name === undefined ? row.name : validateName(input.name)
    const address = input.address === undefined ? row.address : validateSshAddress(input.address)
    const port = input.port === undefined ? Number(row.port) : validatePort(input.port)
    const user = input.user === undefined ? row.user : validateSshUser(input.user)
    const auth = input.auth === undefined ? validateAuth(row.auth) : validateAuth(input.auth)
    const existingKeyPath = row.auth === 'key' ? row.credential_ref : null
    let credentialRef: string | null
    if (auth === 'agent') {
      credentialRef = null
    } else if (input.credentialRef === undefined || input.credentialRef === null || input.credentialRef === '') {
      if (!existingKeyPath) {
        throw validationError('私钥认证必须提供受控 key 路径。', 'Key authentication requires a controlled key path.', { field: 'credentialRef' })
      }
      credentialRef = this.validateKeyPath(existingKeyPath)
    } else {
      credentialRef = this.validateKeyPath(input.credentialRef)
    }
    const dir =
      input.dir === undefined
        ? row.dir
        : input.dir === null || input.dir === ''
          ? null
          : validateRemoteDir(input.dir)
    this.assertUniqueHost(hostId, name, address, port, user)
    const targetChanged = address !== row.address || port !== Number(row.port) || user !== row.user
    const fingerprint = targetChanged ? null : row.fingerprint
    const nextVersion = Number(row.version) + 1
    const now = nowIso()
    this.db
      .prepare(
        `UPDATE studio_ssh_hosts
         SET name = ?, address = ?, port = ?, "user" = ?, auth = ?, credential_ref = ?, dir = ?,
             version = ?, fingerprint = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(name, address, port, user, auth, credentialRef, dir, nextVersion, fingerprint, now, hostId)
    return this.getHost(hostId)
  }

  async deleteHost(hostId: string, expectedVersion?: number): Promise<{ removed: boolean }> {
    const row = this.requireHost(hostId)
    this.assertVersion(row, expectedVersion)
    const active = this.hasActiveWork(hostId)
    if (active) {
      throw new ApiError(
        409,
        'RESOURCE_IN_USE',
        '该 SSH 主机仍有活动的会话或端口转发。',
        'This SSH host still has active sessions or port forwards.',
        { hostId, active },
      )
    }
    try {
      const legacy = this.db
        .prepare(
          "SELECT id FROM studio_ssh_connections WHERE host_id = ? AND state NOT IN ('closed','disconnected') LIMIT 1",
        )
        .get(hostId) as { id: string } | undefined
      if (legacy) {
        throw new ApiError(
          409,
          'RESOURCE_IN_USE',
          '该 SSH 主机仍被活动连接使用。',
          'This SSH host is still used by an active connection.',
          { hostId, connectionId: legacy.id },
        )
      }
    } catch (error) {
      if (error instanceof ApiError) throw error
      // Older databases may not have created the legacy connections table.
    }
    await this.stopTasksForHost(hostId, 'SSH 主机已删除，远程任务被终止。')
    this.db.prepare('DELETE FROM studio_remote_projects WHERE host_id = ?').run(hostId)
    this.db.prepare('DELETE FROM studio_ssh_hosts WHERE id = ?').run(hostId)
    return { removed: true }
  }

  private hasActiveWork(hostId: string): { sessions: number; forwards: number } | null {
    let sessions = 0
    let forwards = 0
    for (const session of this.sessions.values()) {
      if (session.hostId === hostId && session.isActive()) sessions += 1
    }
    for (const forward of this.forwards.values()) {
      if (forward.hostId === hostId && forward.isActive()) forwards += 1
    }
    return sessions + forwards > 0 ? { sessions, forwards } : null
  }

  private validateHostForOperation(row: SshHostRow): string | null {
    if (row.auth === 'password' || !AUTH_MODES.includes(row.auth as SshAuthMode)) {
      throw unavailable(
        '该 SSH 主机使用了不受支持的认证方式；不支持保存明文密码，请编辑为 ssh-agent 或受控私钥路径。',
        'This SSH host uses an unsupported auth mode; plaintext passwords are not supported. Edit it to use ssh-agent or a controlled key path.',
        { hostId: row.id, auth: row.auth },
      )
    }
    if (row.auth === 'key') {
      return this.validateKeyPath(row.credential_ref ?? '')
    }
    return null
  }

  private spawn(lookup: string[], stdio: StdioOptions): ChildProcess {
    return crossSpawn(this.sshBinary, lookup, {
      env: buildSshEnv(this.extraEnv),
      stdio,
      windowsHide: true,
      shell: false,
    })
  }

  private spawnFailure(error: unknown, keyPath?: string | null): ApiError {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    const message = error instanceof Error ? error.message : String(error)
    const sanitized = sanitizeSshText(message, [keyPath])
    if (code === 'ENOENT') {
      return new ApiError(
        422,
        'CAPABILITY_UNSUPPORTED',
        '系统 OpenSSH 客户端不可用：未找到 ssh 可执行文件（Windows OpenSSH 或 PATH 中的 ssh）。',
        'System OpenSSH client is unavailable: ssh executable was not found.',
        { operation: 'spawn' },
      )
    }
    return new ApiError(
      502,
      'ACTION_NOT_READY',
      `无法启动系统 OpenSSH 客户端：${sanitized || message}`,
      'Failed to start the system OpenSSH client.',
      { operation: 'spawn' },
    )
  }

  private runCapture(
    args: string[],
    options: { timeoutMs: number; keyPath?: string | null; stdin?: string | Buffer; maxOutputBytes?: number },
  ): Promise<CaptureResult> {
    return new Promise((resolve) => {
      const startedAt = Date.now()
      const outputLimit = Math.max(1024, Math.floor(options.maxOutputBytes ?? this.maxOutputBytes))
      const stdoutChunks: Buffer[] = []
      const stderrChunks: Buffer[] = []
      let stdoutBytes = 0
      let stderrBytes = 0
      let truncated = false
      let timedOut = false
      let settled = false
      let spawnError: NodeJS.ErrnoException | null = null
      let child: ChildProcess
      try {
        child = crossSpawn(this.sshBinary, args, {
          env: buildSshEnv(this.extraEnv),
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          shell: false,
        })
      } catch (error) {
        resolve({
          exitCode: null,
          signal: null,
          stdout: '',
          stderr: '',
          timedOut: false,
          truncated: false,
          spawnError: error as NodeJS.ErrnoException,
          durationMs: Date.now() - startedAt,
        })
        return
      }
      child.stdin?.on('error', () => undefined)
      try {
        if (options.stdin !== undefined) child.stdin?.end(options.stdin)
        else child.stdin?.end()
      } catch {
        // stdin may already be closed when ssh exits early
      }
      const killTimer = setTimeout(() => {
        timedOut = true
        const pid = child.pid
        if (pid) void terminateProcessTree(pid, { processGroup: false, graceMs: 100 })
        else {
          try {
            child.kill('SIGKILL')
          } catch {
            // ignore
          }
        }
      }, Math.max(100, options.timeoutMs))
      killTimer.unref?.()
      const hardStopTimer = setTimeout(() => {
        if (settled) return
        try {
          child.kill('SIGKILL')
        } catch {
          // ignore
        }
        finish(null, null)
      }, Math.max(100, options.timeoutMs) + 3000)
      hardStopTimer.unref?.()

      const finish = (exitCode: number | null, signal: NodeJS.Signals | null) => {
        if (settled) return
        settled = true
        clearTimeout(killTimer)
        clearTimeout(hardStopTimer)
        resolve({
          exitCode,
          signal,
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
          timedOut,
          truncated,
          spawnError,
          durationMs: Date.now() - startedAt,
        })
      }
      const append = (chunks: Buffer[], currentBytes: number, chunk: Buffer | string) => {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        const remaining = outputLimit - currentBytes
        if (remaining > 0) chunks.push(remaining >= buffer.length ? buffer : buffer.subarray(0, remaining))
        if (buffer.length > remaining) truncated = true
        return currentBytes + buffer.length
      }
      child.stdout?.on('data', (chunk: Buffer | string) => {
        stdoutBytes = append(stdoutChunks, stdoutBytes, chunk)
      })
      child.stderr?.on('data', (chunk: Buffer | string) => {
        stderrBytes = append(stderrChunks, stderrBytes, chunk)
      })
      child.once('error', (error) => {
        spawnError = error as NodeJS.ErrnoException
        if (!child.pid || child.exitCode !== null) finish(null, null)
      })
      child.once('close', (code, signal) => {
        finish(code, signal)
      })
      child.once('exit', (code, signal) => {
        // Some wrappers close streams slightly later; close normally follows. Keep a small fallback.
        setTimeout(() => {
          if (child.stdout?.readableEnded !== false && child.stderr?.readableEnded !== false) finish(code, signal)
        }, 100).unref?.()
      })
      child.stdin?.on('error', () => undefined)
      child.stdout?.on('error', () => undefined)
      child.stderr?.on('error', () => undefined)
    })
  }

  private updateFingerprint(hostId: string, fingerprint: string): void {
    this.db.prepare('UPDATE studio_ssh_hosts SET fingerprint = ? WHERE id = ?').run(fingerprint, hostId)
  }

  async testHost(hostId: string, expectedVersion: number): Promise<SshTestResult> {
    const row = this.requireHost(hostId)
    this.assertVersion(row, expectedVersion)
    const checkedAt = nowIso()
    const failed = (reason: string, extra: Partial<SshTestResult> = {}): SshTestResult => ({
      hostId,
      state: 'failed',
      fingerprint: row.fingerprint,
      expectedFingerprint: row.fingerprint,
      observedFingerprint: null,
      latencyMs: 0,
      reason,
      checkedAt,
      ...extra,
    })
    if (row.auth !== 'agent' && row.auth !== 'key') {
      return failed('该主机使用了不受支持的认证方式；不支持保存明文密码，请编辑为 ssh-agent 或受控私钥路径。')
    }
    let keyPath: string | null = null
    if (row.auth === 'key') {
      try {
        keyPath = this.validateKeyPath(row.credential_ref ?? '')
      } catch (error) {
        return failed(error instanceof Error ? error.message : '受控私钥路径无效。')
      }
    }
    const match = readKnownHostsMatch(this.knownHostsFile, row.address, Number(row.port))
    const observed = match.fingerprints.length > 0 ? match.fingerprints[0]! : null
    const pinned = row.fingerprint
    if (match.revoked) {
      return {
        ...failed('known_hosts 中该主机密钥已被标记为 @revoked，已阻断连接。', { observedFingerprint: observed }),
        state: 'blocked',
      }
    }
    if (pinned && match.fingerprints.length > 0 && !match.fingerprints.includes(pinned)) {
      return {
        ...failed(
          `SSH 主机指纹已变化，已阻断连接（期望 ${pinned}，受控 known_hosts 观察到 ${match.fingerprints.join(', ')}）。`,
          { observedFingerprint: observed },
        ),
        state: 'blocked',
      }
    }
    if (!pinned && match.fingerprints.length > 1) {
      return {
        ...failed(
          `受控 known_hosts 中该主机存在多个主机密钥（${match.fingerprints.join(', ')}），无法唯一确认指纹，已阻断连接。`,
          { observedFingerprint: null },
        ),
        state: 'blocked',
      }
    }
    const marker = `studio-ssh-probe-${randomBytes(6).toString('hex')}`
    const args = buildSshTestArgs(
      { address: row.address, user: row.user, port: Number(row.port) },
      this.invocation(row, keyPath),
      marker,
    )
    const result = await this.runCapture(args, { timeoutMs: this.testTimeoutMs, keyPath })
    const latencyMs = result.durationMs
    if (result.spawnError) {
      const apiError = this.spawnFailure(result.spawnError, keyPath)
      return failed(apiError.message, { latencyMs })
    }
    if (result.timedOut) {
      return failed(`连接测试超时（${this.testTimeoutMs}ms），已终止 ssh 进程。`, { latencyMs })
    }
    if (result.exitCode === 0 && result.stdout.includes(marker)) {
      let fingerprint = pinned
      if (!fingerprint && match.fingerprints.length === 1) fingerprint = match.fingerprints[0]!
      if (fingerprint && fingerprint !== pinned) this.updateFingerprint(hostId, fingerprint)
      return {
        hostId,
        state: 'ok',
        fingerprint,
        expectedFingerprint: pinned,
        observedFingerprint: observed,
        latencyMs,
        reason:
          fingerprint === null
            ? '连接成功，但未能从受控 known_hosts 解析唯一主机指纹（可能使用了哈希主机名）；ssh 仍强制 StrictHostKeyChecking=yes。'
            : null,
        checkedAt,
      }
    }
    const rawDetail = [result.stderr, result.stdout].filter((part) => part.trim().length > 0).join('\n')
    const detail =
      rawDetail.trim().length > 0
        ? rawDetail
        : `ssh 退出码 ${String(result.exitCode ?? 'unknown')}${result.signal ? `，信号 ${result.signal}` : ''}`
    const reason = describeSshFailure(detail, keyPath)
    return {
      hostId,
      state: 'failed',
      fingerprint: pinned,
      expectedFingerprint: pinned,
      observedFingerprint: observed,
      latencyMs,
      reason,
      checkedAt,
    }
  }

  async execHost(hostId: string, input: SshExecInput): Promise<SshExecResult> {
    const row = this.requireHost(hostId)
    const keyPath = this.validateHostForOperation(row)
    const command = String(input.command ?? '').trim()
    if (!command) {
      throw validationError('远程命令不能为空。', 'command must not be empty.', { field: 'command' })
    }
    if (command.length > MAX_COMMAND_CHARS) {
      throw validationError(`远程命令不能超过 ${MAX_COMMAND_CHARS} 个字符。`, `command must be at most ${MAX_COMMAND_CHARS} characters.`, { field: 'command' })
    }
    if (command.includes('\u0000')) {
      throw validationError('远程命令不能包含 NUL 字符。', 'command must not contain NUL bytes.', { field: 'command' })
    }
    const cwd = input.cwd === undefined || input.cwd === null || input.cwd === '' ? null : validateRemoteDir(input.cwd)
    const timeoutMs =
      input.timeoutMs === undefined
        ? this.execTimeoutMs
        : Math.max(100, Math.min(600_000, Math.floor(Number(input.timeoutMs))))
    if (!Number.isFinite(timeoutMs)) {
      throw validationError('timeoutMs 无效。', 'timeoutMs is invalid.', { field: 'timeoutMs' })
    }
    const remoteCommand = cwd ? `cd -- ${shellQuote(cwd)} && ${command}` : command
    const args = buildSshExecArgs(
      { address: row.address, user: row.user, port: Number(row.port) },
      this.invocation(row, keyPath),
      remoteCommand,
    )
    const result = await this.runCapture(args, { timeoutMs, keyPath })
    if (result.spawnError) throw this.spawnFailure(result.spawnError, keyPath)
    const stderr = sanitizeSshText(result.stderr, [keyPath])
    return {
      hostId,
      state: result.timedOut ? 'timed_out' : result.exitCode === 0 ? 'completed' : 'exited',
      exitCode: result.exitCode,
      signal: result.signal,
      stdout: result.stdout,
      stderr,
      durationMs: result.durationMs,
      timedOut: result.timedOut,
      truncated: result.truncated,
    }
  }

  // ----- Remote workspace filesystem & git worktrees ----------------------

  private validateProjectVersion(row: SshRemoteProjectRow, expectedVersion: number | undefined): void {
    if (expectedVersion !== undefined && Number(row.version) !== Number(expectedVersion)) {
      throw versionConflict('远程项目版本已变化。', 'The remote project version is stale.', {
        projectId: row.id,
        expectedVersion,
        currentVersion: Number(row.version),
      })
    }
  }

  private requireRemoteProject(projectId: string): SshRemoteProjectRow {
    const row = this.db.prepare('SELECT * FROM studio_remote_projects WHERE id = ?').get(projectId) as unknown as
      | SshRemoteProjectRow
      | undefined
    if (!row) throw notFound('远程项目', projectId)
    return row
  }

  private requireProjectForHost(hostId: string, projectId: string): SshRemoteProjectRow {
    const project = this.requireRemoteProject(projectId)
    if (project.host_id !== hostId) {
      throw new ApiError(
        403,
        'PATH_NOT_ALLOWED',
        '该远程项目不属于当前 SSH 主机。',
        'The remote project does not belong to this SSH host.',
        { projectId, hostId },
      )
    }
    return project
  }

  private optionalProjectForHost(hostId: string, projectId: string | null | undefined): SshRemoteProjectRow | null {
    const value = typeof projectId === 'string' ? projectId.trim() : ''
    if (!value) return null
    return this.requireProjectForHost(hostId, value)
  }

  private mapProject(row: SshRemoteProjectRow): SshRemoteProjectView {
    const parsedStatus = parseJson<SshRemoteProjectStatusSummary | null>(row.status_json, null)
    const status =
      parsedStatus && typeof parsedStatus === 'object' && typeof parsedStatus.ok === 'boolean'
        ? {
            ok: parsedStatus.ok,
            branch: parsedStatus.branch ?? null,
            detached: Boolean(parsedStatus.detached),
            upstream: parsedStatus.upstream ?? null,
            ahead: Number(parsedStatus.ahead) || 0,
            behind: Number(parsedStatus.behind) || 0,
            clean: Boolean(parsedStatus.clean),
            changes: Array.isArray(parsedStatus.changes) ? parsedStatus.changes : [],
          }
        : null
    return {
      projectId: row.id,
      id: row.id,
      hostId: row.host_id,
      name: row.name,
      code: row.code,
      remotePath: row.remote_path,
      defaultBranch: row.default_branch,
      enabled: Boolean(row.enabled),
      status,
      version: Number(row.version),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  private assertUniqueRemoteProject(
    hostId: string,
    excludeId: string | null,
    name: string,
    code: string,
  ): void {
    const duplicate = this.db
      .prepare(
        `SELECT id FROM studio_remote_projects
         WHERE host_id = ? AND id != ?
           AND (lower(name) = lower(?) OR lower(code) = lower(?))
         LIMIT 1`,
      )
      .get(hostId, excludeId ?? '', name, code) as { id: string } | undefined
    if (duplicate) {
      throw new ApiError(
        409,
        'RESOURCE_IN_USE',
        `远程项目 ${name} / ${code} 与已有项目重复。`,
        `Remote project ${name} / ${code} duplicates an existing project.`,
        { hostId, projectId: duplicate.id },
      )
    }
  }

  listRemoteProjects(hostId: string): { items: SshRemoteProjectView[] } {
    this.requireHost(hostId)
    const rows = this.db
      .prepare('SELECT * FROM studio_remote_projects WHERE host_id = ? ORDER BY lower(name) ASC, id ASC')
      .all(hostId) as unknown as SshRemoteProjectRow[]
    return { items: rows.map((row) => this.mapProject(row)) }
  }

  getRemoteProject(projectId: string): SshRemoteProjectView {
    return this.mapProject(this.requireRemoteProject(projectId))
  }

  private async validateRemoteProject(
    row: SshHostRow,
    keyPath: string | null,
    projectPath: string,
    hostDir: string | null,
  ): Promise<{ remotePath: string; branch: string | null; status: SshRemoteProjectStatusSummary }> {
    const result = await this.runRemoteWorkspaceOp(
      row,
      keyPath,
      'project-validate',
      [b64Field(projectPath), b64Field(hostDir?.trim() ?? '')],
      { maxOutputBytes: Math.max(this.maxOutputBytes, 128 * 1024) },
    )
    if (result.timedOut || result.exitCode !== 0) throw this.remoteFailure(result, keyPath, '项目校验')
    if (result.truncated) {
      throw new ApiError(502, 'ACTION_NOT_READY', '远程项目状态输出超过限制。', 'Remote project validation output exceeded the limit.')
    }
    const lines = result.stdout.split(/\r?\n/)
    const header = (lines[0] ?? '').split('\t')
    if (header.length < 3 || header[0] !== 'OK') {
      throw new ApiError(502, 'ACTION_NOT_READY', '远程项目校验响应格式无效。', 'Malformed remote project validation response.')
    }
    let decodedPath: string
    let decodedBranch: string
    try {
      decodedPath = Buffer.from(header[1] ?? '', 'base64').toString('utf8')
      decodedBranch = Buffer.from(header[2] ?? '', 'base64').toString('utf8').trim()
    } catch {
      throw new ApiError(502, 'ACTION_NOT_READY', '远程项目校验响应解码失败。', 'Failed to decode remote project validation response.')
    }
    const remotePath = validateSshRemoteProjectPath(decodedPath)
    const statusLines: string[] = []
    for (const line of lines.slice(1)) {
      if (!line) continue
      const parts = line.split('\t')
      if (parts[0] !== 'S' || !parts[1]) continue
      statusLines.push(Buffer.from(parts[1], 'base64').toString('utf8'))
    }
    const parsed = parseGitStatusOutput(statusLines.join('\n'))
    const detached = parsed.detached || (decodedBranch === 'HEAD' && !parsed.branch)
    const branch = detached ? null : parsed.branch ?? (decodedBranch || null)
    const status: SshRemoteProjectStatusSummary = {
      ok: true,
      branch,
      detached,
      upstream: parsed.upstream,
      ahead: parsed.ahead,
      behind: parsed.behind,
      clean: parsed.clean,
      changes: parsed.changes,
    }
    return { remotePath, branch, status }
  }

  async createRemoteProject(hostId: string, input: SshRemoteProjectCreateInput): Promise<SshRemoteProjectView> {
    const row = this.requireHost(hostId)
    const keyPath = this.validateHostForOperation(row)
    const name = validateRemoteProjectName(input.name)
    const code = validateRemoteProjectCode(input.code)
    const remotePath = validateSshRemoteProjectPath(input.remotePath)
    if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
      throw validationError('enabled 必须是布尔值。', 'enabled must be a boolean.', { field: 'enabled' })
    }
    this.assertUniqueRemoteProject(hostId, null, name, code)
    const validation = await this.validateRemoteProject(row, keyPath, remotePath, row.dir)
    const projectId = makeId('RPROJ')
    const now = nowIso()
    const enabled = input.enabled === false ? 0 : 1
    try {
      this.db
        .prepare(
          `INSERT INTO studio_remote_projects(
            id, host_id, name, code, remote_path, default_branch, enabled, status_json, version, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        )
        .run(
          projectId,
          hostId,
          name,
          code,
          validation.remotePath,
          validation.branch,
          enabled,
          JSON.stringify(validation.status),
          now,
          now,
        )
    } catch (error) {
      this.assertUniqueRemoteProject(hostId, null, name, code)
      throw error
    }
    return this.getRemoteProject(projectId)
  }

  async updateRemoteProject(
    projectId: string,
    input: SshRemoteProjectPatchInput,
  ): Promise<SshRemoteProjectView> {
    const row = this.requireRemoteProject(projectId)
    this.validateProjectVersion(row, input.expectedVersion)
    const host = this.requireHost(row.host_id)
    const name = input.name === undefined ? row.name : validateRemoteProjectName(input.name)
    const code = input.code === undefined ? row.code : validateRemoteProjectCode(input.code)
    if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
      throw validationError('enabled 必须是布尔值。', 'enabled must be a boolean.', { field: 'enabled' })
    }
    const enabled = input.enabled === undefined ? Number(row.enabled) : input.enabled ? 1 : 0
    this.assertUniqueRemoteProject(row.host_id, projectId, name, code)
    let remotePath = row.remote_path
    let defaultBranch = row.default_branch
    let statusJson = row.status_json
    if (input.remotePath !== undefined) {
      const requestedPath = validateSshRemoteProjectPath(input.remotePath)
      if (requestedPath !== row.remote_path) {
        const keyPath = this.validateHostForOperation(host)
        const validation = await this.validateRemoteProject(host, keyPath, requestedPath, host.dir)
        remotePath = validation.remotePath
        defaultBranch = validation.branch
        statusJson = JSON.stringify(validation.status)
      }
    }
    const nextVersion = Number(row.version) + 1
    const now = nowIso()
    this.db
      .prepare(
        `UPDATE studio_remote_projects
         SET name = ?, code = ?, remote_path = ?, default_branch = ?, enabled = ?, status_json = ?,
             version = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(name, code, remotePath, defaultBranch, enabled, statusJson, nextVersion, now, projectId)
    return this.getRemoteProject(projectId)
  }

  async deleteRemoteProject(
    projectId: string,
    expectedVersion?: number,
  ): Promise<{ removed: boolean; projectId: string }> {
    const row = this.requireRemoteProject(projectId)
    this.validateProjectVersion(row, expectedVersion)
    const closing: Array<Promise<unknown>> = []
    for (const session of this.sessions.values()) {
      if (session.projectId === projectId && !session.isTerminal()) {
        closing.push(session.close().catch(() => undefined))
      }
    }
    await Promise.all(closing)
    await this.stopTasksForProject(projectId, '远程项目已删除，远程任务被终止。')
    this.db.prepare('DELETE FROM studio_remote_projects WHERE id = ?').run(projectId)
    return { removed: true, projectId }
  }

  private resolveWorkspaceRoot(row: SshHostRow, requested: string | null | undefined, projectId?: string | null): string {
    const project = this.optionalProjectForHost(row.id, projectId)
    if (project) return validateSshRemoteProjectPath(project.remote_path)
    const explicit = typeof requested === 'string' ? requested.trim() : ''
    const configured = row.dir?.trim() ?? ''
    const raw = explicit || configured
    if (!raw) {
      throw validationError(
        '必须提供远程根目录，或先为该主机配置默认目录。',
        'A remote root is required: configure the host default dir or provide an explicit project root.',
        { field: 'root' },
      )
    }
    return validateSshRemoteRoot(raw)
  }

  private validateGitRef(raw: string, field: string, options: { branch: boolean }): string {
    const value = raw.trim()
    if (!value) throw validationError(`${field} 不能为空。`, `${field} must not be empty.`, { field })
    if (value.length > 200) throw validationError(`${field} 不能超过 200 个字符。`, `${field} must be at most 200 characters.`, { field })
    if (hasControlChars(value) || /\s/.test(value)) {
      throw validationError(`${field} 不能包含空白或控制字符。`, `${field} must not contain whitespace or control characters.`, { field })
    }
    if (value.startsWith('-')) throw validationError(`${field} 不能以 - 开头。`, `${field} must not start with a dash.`, { field })
    if (options.branch) {
      if (
        value.startsWith('/') ||
        value.endsWith('/') ||
        value.endsWith('.') ||
        value.endsWith('.lock') ||
        value.includes('..') ||
        value.includes('//') ||
        value.includes('@{') ||
        /[~^:?*[\\]/.test(value)
      ) {
        throw validationError(`${field} 不是有效的 Git 分支名。`, `${field} is not a valid Git branch name.`, { field })
      }
    }
    return value
  }

  private assertWorkspacePreflight(result: CaptureResult, keyPath: string | null, label: string): void {
    if (result.spawnError) throw this.spawnFailure(result.spawnError, keyPath)
    if (result.timedOut) return
    const code = result.exitCode
    if (code !== 0 && code !== null && [41, 42, 43, 44, 46, 47].includes(code)) {
      throw this.remoteFailure(result, keyPath, label)
    }
  }

  private remoteFailure(result: CaptureResult, keyPath: string | null, label: string): ApiError {
    const detail = sanitizeSshText([result.stderr, result.stdout].filter((part) => part.trim().length > 0).join('\n'), [keyPath])
    if (result.timedOut) {
      return new ApiError(504, 'ACTION_NOT_READY', `远程${label}超时，已终止 ssh 进程。`, `Remote ${label} timed out.`, {
        operation: label,
      })
    }
    switch (result.exitCode) {
      case 42:
        return new ApiError(
          409,
          'TARGET_CHANGED',
          `写入冲突：${detail || '远端文件与期望的 SHA-256 不一致。'}`,
          'Write conflict: the remote file does not match the expected SHA-256.',
          { exitCode: result.exitCode },
        )
      case 43:
        return new ApiError(
          403,
          'PATH_NOT_ALLOWED',
          `路径校验未通过：${detail || '路径超出受控远程根目录或经过符号链接。'}`,
          'The remote path failed confinement validation.',
          { exitCode: result.exitCode },
        )
      case 44:
        return new ApiError(
          404,
          'RESOURCE_NOT_FOUND',
          detail || '远端路径不存在。',
          'The remote path was not found.',
          { exitCode: result.exitCode },
        )
      case 46:
        return new ApiError(
          409,
          'RESOURCE_IN_USE',
          detail || '远端目标路径已存在。',
          'The remote target path already exists.',
          { exitCode: result.exitCode },
        )
      case 47:
        return new ApiError(
          413,
          'REQUEST_TOO_LARGE',
          detail || '远端文件超过大小限制。',
          'The remote file exceeds the size limit.',
          { exitCode: result.exitCode },
        )
      case 48:
        return new ApiError(
          422,
          'NOT_A_GIT_REPO',
          detail || '远程路径不是有效的 Git 仓库。',
          'The remote path is not a valid Git repository.',
          { exitCode: result.exitCode },
        )
      case 41:
        return new ApiError(
          400,
          'VALIDATION_ERROR',
          detail || '远程输入字段无效。',
          'Invalid remote input field.',
          { exitCode: result.exitCode },
        )
      default:
        return new ApiError(
          502,
          'ACTION_NOT_READY',
          `远程${label}失败：${detail || `ssh 退出码 ${String(result.exitCode ?? 'unknown')}`}`,
          `Remote ${label} failed.`,
          { exitCode: result.exitCode },
        )
    }
  }

  private async runRemoteWorkspaceOp(
    row: SshHostRow,
    keyPath: string | null,
    op: string,
    lines: string[],
    options: { maxOutputBytes?: number; timeoutMs?: number } = {},
  ): Promise<CaptureResult> {
    const script = buildRemoteWorkspaceScript(op)
    const args = buildSshExecArgs(
      { address: row.address, user: row.user, port: Number(row.port) },
      this.invocation(row, keyPath),
      script,
    )
    const stdin = `${lines.join('\n')}\n`
    return this.runCapture(args, {
      timeoutMs: options.timeoutMs ?? this.execTimeoutMs,
      keyPath,
      stdin,
      maxOutputBytes: options.maxOutputBytes,
    })
  }

  private gitResultBase(
    result: CaptureResult,
    hostId: string,
    root: string,
    relPath: string,
  ) {
    const ok = !result.timedOut && result.exitCode === 0
    const state: SshGitState = result.timedOut ? 'timed_out' : ok ? 'completed' : 'failed'
    return {
      hostId,
      root,
      path: relPath,
      ok,
      state,
      exitCode: result.exitCode,
      signal: result.signal,
      stdout: result.stdout,
      stderr: sanitizeSshText(result.stderr),
      durationMs: result.durationMs,
      truncated: result.truncated,
    }
  }

  async listFiles(hostId: string, input: SshFsListInput): Promise<SshFsListResult> {
    const row = this.requireHost(hostId)
    const keyPath = this.validateHostForOperation(row)
    const root = this.resolveWorkspaceRoot(row, input.root, input.projectId)
    const relPath = validateSshRelativePath(input.path ?? '', { allowEmpty: true })
    const result = await this.runRemoteWorkspaceOp(
      row,
      keyPath,
      'fs-list',
      [b64Field(root), b64Field(relPath), String(this.maxListEntries)],
      { maxOutputBytes: Math.max(this.maxOutputBytes, 512 * 1024) },
    )
    if (result.timedOut || result.exitCode !== 0) throw this.remoteFailure(result, keyPath, '目录列出')
    let more = false
    const entries: SshFsEntry[] = []
    for (const line of result.stdout.split(/\r?\n/)) {
      if (!line) continue
      const parts = line.split('\t')
      if (parts[0] === 'OK') {
        more = parts[2] === '1'
        continue
      }
      if (parts.length < 3) continue
      let name: string
      try {
        name = Buffer.from(parts[2] ?? '', 'base64').toString('utf8')
      } catch {
        continue
      }
      if (!name || name === '.' || name === '..' || name.includes('/') || hasControlChars(name)) continue
      const typeCode = parts[0]
      const type: SshFsEntry['type'] =
        typeCode === 'D' ? 'dir' : typeCode === 'F' ? 'file' : typeCode === 'L' ? 'symlink' : 'other'
      const rawSize = Number(parts[1] ?? 0)
      const size = type === 'file' && Number.isFinite(rawSize) && rawSize >= 0 ? rawSize : null
      entries.push({
        name,
        path: relPath ? `${relPath}/${name}` : name,
        type,
        size,
      })
    }
    entries.sort((left, right) => {
      const dirRank = (entry: SshFsEntry) => (entry.type === 'dir' ? 0 : 1)
      const rankDiff = dirRank(left) - dirRank(right)
      if (rankDiff !== 0) return rankDiff
      return left.name.localeCompare(right.name)
    })
    return {
      hostId,
      root,
      path: relPath,
      entries,
      truncated: more || result.truncated,
      durationMs: result.durationMs,
    }
  }

  async readFile(hostId: string, input: SshFsReadInput): Promise<SshFsReadResult> {
    const row = this.requireHost(hostId)
    const keyPath = this.validateHostForOperation(row)
    const root = this.resolveWorkspaceRoot(row, input.root, input.projectId)
    const relPath = validateSshRelativePath(input.path, { field: 'path' })
    const result = await this.runRemoteWorkspaceOp(
      row,
      keyPath,
      'fs-read',
      [b64Field(root), b64Field(relPath), String(this.maxFileBytes)],
      { maxOutputBytes: Math.ceil(this.maxFileBytes * 1.45) + 8192 },
    )
    if (result.timedOut || result.exitCode !== 0) throw this.remoteFailure(result, keyPath, '文件读取')
    if (result.truncated) {
      throw new ApiError(413, 'REQUEST_TOO_LARGE', '远程文件输出超过限制。', 'Remote file output exceeded the size limit.')
    }
    const newline = result.stdout.indexOf('\n')
    const header = (newline >= 0 ? result.stdout.slice(0, newline) : result.stdout).trim().split('\t')
    if (header.length !== 3 || header[0] !== 'OK') {
      throw new ApiError(502, 'ACTION_NOT_READY', '远程读取响应格式无效。', 'Malformed remote read response.')
    }
    const expectedSha = header[1] ?? ''
    const expectedSize = Number(header[2])
    const body = newline >= 0 ? result.stdout.slice(newline + 1) : ''
    let buffer: Buffer
    try {
      buffer = Buffer.from(body.replace(/\s+/g, ''), 'base64')
    } catch {
      throw new ApiError(502, 'ACTION_NOT_READY', '远程文件内容解码失败。', 'Failed to decode remote file content.')
    }
    if (!/^[0-9a-f]{64}$/i.test(expectedSha) || !Number.isInteger(expectedSize) || buffer.length !== expectedSize) {
      throw new ApiError(502, 'ACTION_NOT_READY', '远程文件内容不完整或格式无效。', 'Remote file content is incomplete or malformed.')
    }
    const actualSha = createHash('sha256').update(buffer).digest('hex')
    if (actualSha !== expectedSha.toLowerCase()) {
      throw new ApiError(502, 'ACTION_NOT_READY', '远程文件内容校验失败（SHA-256 不一致）。', 'Remote file content checksum mismatch.')
    }
    let content: string
    try {
      content = new TextDecoder('utf-8', { fatal: true }).decode(buffer)
    } catch {
      throw new ApiError(
        422,
        'ACTION_NOT_AVAILABLE',
        '该远程文件不是有效的 UTF-8 文本，无法在文本预览中打开。',
        'The remote file is not valid UTF-8 text and cannot be previewed.',
        { path: relPath },
      )
    }
    if (content.includes('\u0000')) {
      throw new ApiError(
        422,
        'ACTION_NOT_AVAILABLE',
        '该远程文件包含 NUL/二进制内容，无法在文本预览中打开。',
        'The remote file contains binary content and cannot be previewed as text.',
        { path: relPath },
      )
    }
    return {
      hostId,
      root,
      path: relPath,
      content,
      sha256: actualSha,
      size: buffer.length,
      encoding: 'utf8',
      durationMs: result.durationMs,
    }
  }

  async writeFile(hostId: string, input: SshFsWriteInput): Promise<SshFsWriteResult> {
    const row = this.requireHost(hostId)
    const keyPath = this.validateHostForOperation(row)
    const root = this.resolveWorkspaceRoot(row, input.root, input.projectId)
    const relPath = validateSshRelativePath(input.path, { field: 'path' })
    if (typeof input.content !== 'string') {
      throw validationError('文件内容必须是 UTF-8 字符串。', 'content must be a UTF-8 string.', { field: 'content' })
    }
    const buffer = Buffer.from(input.content, 'utf8')
    if (buffer.toString('utf8') !== input.content) {
      throw validationError('文件内容包含无效的 UTF-8 代理字符。', 'content must be valid UTF-8 without lone surrogates.', { field: 'content' })
    }
    if (buffer.includes(0)) {
      throw validationError('文件内容不能包含 NUL 字节（仅支持 UTF-8 文本）。', 'content must not contain NUL bytes.', { field: 'content' })
    }
    if (buffer.length > this.maxFileBytes) {
      throw validationError(
        `文件内容超过大小限制（最大 ${this.maxFileBytes} 字节）。`,
        `content exceeds the maximum size of ${this.maxFileBytes} bytes.`,
        { field: 'content', maxFileBytes: this.maxFileBytes },
      )
    }
    let expected: string
    if (input.expectedSha256 === undefined) expected = 'any'
    else if (input.expectedSha256 === null) expected = 'absent'
    else if (typeof input.expectedSha256 === 'string') {
      const candidate = input.expectedSha256.trim().toLowerCase()
      if (!/^[0-9a-f]{64}$/.test(candidate)) {
        throw validationError('expectedSha256 必须是 64 位十六进制 SHA-256。', 'expectedSha256 must be a 64-character hex SHA-256.', {
          field: 'expectedSha256',
        })
      }
      expected = candidate
    } else {
      throw validationError('expectedSha256 必须是字符串或 null。', 'expectedSha256 must be a string or null.', {
        field: 'expectedSha256',
      })
    }
    const chunks: string[] = []
    for (let offset = 0; offset < buffer.length; offset += FILE_WRITE_CHUNK_BYTES) {
      chunks.push(buffer.subarray(offset, offset + FILE_WRITE_CHUNK_BYTES).toString('base64'))
    }
    const result = await this.runRemoteWorkspaceOp(row, keyPath, 'fs-write', [
      b64Field(root),
      b64Field(relPath),
      expected,
      String(this.maxFileBytes),
      ...chunks,
    ])
    if (result.timedOut || result.exitCode !== 0) throw this.remoteFailure(result, keyPath, '文件写入')
    const newline = result.stdout.indexOf('\n')
    const header = (newline >= 0 ? result.stdout.slice(0, newline) : result.stdout).trim().split('\t')
    const localSha = createHash('sha256').update(buffer).digest('hex')
    if (header.length !== 3 || header[0] !== 'OK' || header[1]?.toLowerCase() !== localSha || Number(header[2]) !== buffer.length) {
      throw new ApiError(502, 'ACTION_NOT_READY', '远程写入确认不匹配。', 'Remote write acknowledgement did not match the local content.')
    }
    return {
      hostId,
      root,
      path: relPath,
      sha256: localSha,
      size: buffer.length,
      encoding: 'utf8',
      durationMs: result.durationMs,
    }
  }

  async gitStatus(hostId: string, input: SshFsListInput): Promise<SshGitStatusResult> {
    const row = this.requireHost(hostId)
    const keyPath = this.validateHostForOperation(row)
    const root = this.resolveWorkspaceRoot(row, input.root, input.projectId)
    const relPath = validateSshRelativePath(input.path ?? '', { allowEmpty: true })
    const result = await this.runRemoteWorkspaceOp(row, keyPath, 'git-status', [b64Field(root), b64Field(relPath)])
    this.assertWorkspacePreflight(result, keyPath, 'git status')
    const base = this.gitResultBase(result, hostId, root, relPath)
    const parsed = base.ok ? parseGitStatusOutput(result.stdout) : parseGitStatusOutput('')
    return {
      ...base,
      branch: parsed.branch,
      detached: parsed.detached,
      upstream: parsed.upstream,
      ahead: parsed.ahead,
      behind: parsed.behind,
      clean: base.ok && parsed.clean,
      changes: parsed.changes,
    }
  }

  async gitBranches(hostId: string, input: SshFsListInput): Promise<SshGitBranchesResult> {
    const row = this.requireHost(hostId)
    const keyPath = this.validateHostForOperation(row)
    const root = this.resolveWorkspaceRoot(row, input.root, input.projectId)
    const relPath = validateSshRelativePath(input.path ?? '', { allowEmpty: true })
    const result = await this.runRemoteWorkspaceOp(row, keyPath, 'git-branches', [b64Field(root), b64Field(relPath)])
    this.assertWorkspacePreflight(result, keyPath, 'git branch')
    const base = this.gitResultBase(result, hostId, root, relPath)
    const branches: string[] = []
    let current: string | null = null
    if (base.ok) {
      for (const rawLine of result.stdout.split(/\r?\n/)) {
        if (!rawLine.trim()) continue
        const name = rawLine.slice(2).trim()
        if (!name || name.startsWith('(')) continue
        if (rawLine.startsWith('* ')) {
          current = name
          branches.push(name)
        } else if (rawLine.startsWith('  ') || rawLine.startsWith('+ ')) {
          branches.push(name)
        }
      }
    }
    return { ...base, current, branches }
  }

  async listWorktrees(hostId: string, input: SshFsListInput): Promise<SshGitWorktreeListResult> {
    const row = this.requireHost(hostId)
    const keyPath = this.validateHostForOperation(row)
    const root = this.resolveWorkspaceRoot(row, input.root, input.projectId)
    const relPath = validateSshRelativePath(input.path ?? '', { allowEmpty: true })
    const result = await this.runRemoteWorkspaceOp(row, keyPath, 'git-worktree-list', [b64Field(root), b64Field(relPath)])
    this.assertWorkspacePreflight(result, keyPath, 'git worktree list')
    const base = this.gitResultBase(result, hostId, root, relPath)
    const items: SshGitWorktree[] = []
    if (base.ok) {
      let current: Partial<SshGitWorktree> | null = null
      const flush = () => {
        if (current && current.path) {
          items.push({
            path: current.path,
            head: current.head ?? null,
            branch: current.branch ?? null,
            bare: Boolean(current.bare),
            detached: Boolean(current.detached),
            locked: Boolean(current.locked),
            prunable: Boolean(current.prunable),
          })
        }
        current = null
      }
      for (const rawLine of result.stdout.split(/\r?\n/)) {
        if (!rawLine.trim()) {
          flush()
          continue
        }
        if (!current) current = {}
        const space = rawLine.indexOf(' ')
        const key = space >= 0 ? rawLine.slice(0, space) : rawLine
        const value = space >= 0 ? rawLine.slice(space + 1) : ''
        switch (key) {
          case 'worktree':
            current.path = value
            break
          case 'HEAD':
            current.head = value
            break
          case 'branch':
            current.branch = value.startsWith('refs/heads/') ? value.slice('refs/heads/'.length) : value
            break
          case 'bare':
            current.bare = true
            break
          case 'detached':
            current.detached = true
            break
          case 'locked':
            current.locked = true
            break
          case 'prunable':
            current.prunable = true
            break
          default:
            break
        }
      }
      flush()
    }
    return { ...base, items }
  }

  async addWorktree(hostId: string, input: SshGitWorktreeAddInput): Promise<SshGitWorktreeActionResult> {
    const row = this.requireHost(hostId)
    const keyPath = this.validateHostForOperation(row)
    const root = this.resolveWorkspaceRoot(row, input.root, input.projectId)
    const relPath = validateSshRelativePath(input.path, { field: 'path' })
    const rawBranch = typeof input.branch === 'string' ? input.branch.trim() : ''
    const mode = input.mode ?? (rawBranch ? 'existing' : 'detached')
    if (mode !== 'existing' && mode !== 'new' && mode !== 'detached') {
      throw validationError('工作树模式只能是 existing、new 或 detached。', 'mode must be existing, new or detached.', { field: 'mode' })
    }
    let branch = ''
    if (mode === 'existing' || mode === 'new') {
      if (!rawBranch) throw validationError('该模式必须提供 branch。', 'branch is required for this mode.', { field: 'branch' })
      branch = this.validateGitRef(rawBranch, 'branch', { branch: true })
    } else if (rawBranch) {
      throw validationError('detached 模式不能同时提供 branch。', 'detached mode must not include a branch.', { field: 'branch' })
    }
    const rawStart = typeof input.startPoint === 'string' ? input.startPoint.trim() : ''
    const startPoint = rawStart ? this.validateGitRef(rawStart, 'startPoint', { branch: false }) : ''
    const result = await this.runRemoteWorkspaceOp(row, keyPath, 'git-worktree-add', [
      b64Field(root),
      b64Field(relPath),
      mode,
      b64Field(branch),
      b64Field(startPoint),
    ])
    this.assertWorkspacePreflight(result, keyPath, 'git worktree add')
    const base = this.gitResultBase(result, hostId, root, relPath)
    return base
  }

  async removeWorktree(hostId: string, input: SshGitWorktreeRemoveInput): Promise<SshGitWorktreeActionResult> {
    const row = this.requireHost(hostId)
    const keyPath = this.validateHostForOperation(row)
    if (input.confirm !== true) {
      throw validationError(
        '移除远程工作树需要显式确认（confirm: true）；不会自动删除或强制清理。',
        'Removing a remote worktree requires explicit confirmation (confirm: true); no automatic or forced removal is performed.',
        { field: 'confirm' },
      )
    }
    const root = this.resolveWorkspaceRoot(row, input.root, input.projectId)
    const relPath = validateSshRelativePath(input.path, { field: 'path' })
    const result = await this.runRemoteWorkspaceOp(row, keyPath, 'git-worktree-remove', [b64Field(root), b64Field(relPath)])
    this.assertWorkspacePreflight(result, keyPath, 'git worktree remove')
    const base = this.gitResultBase(result, hostId, root, relPath)
    return { ...base, removed: base.ok }
  }

  async createShell(hostId: string, projectId?: string | null): Promise<SshSessionView> {
    const row = this.requireHost(hostId)
    const keyPath = this.validateHostForOperation(row)
    const project = this.optionalProjectForHost(hostId, projectId)
    const cwd = project ? validateSshRemoteProjectPath(project.remote_path) : null
    const args = buildSshShellArgs(
      { address: row.address, user: row.user, port: Number(row.port) },
      this.invocation(row, keyPath),
      cwd,
    )
    const child = this.spawn(args, ['pipe', 'pipe', 'pipe'])
    const sessionId = makeId('SESS')
    const session = new SshShellSession({
      id: sessionId,
      hostId,
      hostName: row.name,
      projectId: project?.id ?? null,
      child,
      maxBufferChars: this.maxBufferChars,
      sanitizeSecrets: [keyPath],
    })
    this.sessions.set(sessionId, session)
    this.pruneSessions()
    await session.waitSpawn()
    if (session.state === 'failed') {
      this.sessions.delete(sessionId)
      const message = session.reason ?? '无法启动 SSH 会话。'
      throw new ApiError(422, 'CAPABILITY_UNSUPPORTED', message, 'Failed to start the SSH shell session.', {
        hostId,
        operation: 'shell',
      })
    }
    return session.snapshot(0)
  }

  getSession(sessionId: string, after = 0): SshSessionView {
    const session = this.sessions.get(sessionId)
    if (!session) throw notFound('SSH 会话', sessionId)
    return session.snapshot(after)
  }

  listSessions(hostId: string): { items: SshSessionView[] } {
    this.requireHost(hostId)
    const items: SshSessionView[] = []
    for (const session of this.sessions.values()) {
      if (session.hostId === hostId) items.push(session.snapshot(0))
    }
    items.sort((left, right) => left.startedAt.localeCompare(right.startedAt))
    return { items }
  }

  inputSession(sessionId: string, data: string) {
    const session = this.sessions.get(sessionId)
    if (!session) throw notFound('SSH 会话', sessionId)
    return session.input(data)
  }

  async cancelSession(sessionId: string): Promise<SshSessionView> {
    const session = this.sessions.get(sessionId)
    if (!session) throw notFound('SSH 会话', sessionId)
    return session.cancel()
  }

  async closeSession(sessionId: string): Promise<SshSessionView> {
    const session = this.sessions.get(sessionId)
    if (!session) throw notFound('SSH 会话', sessionId)
    return session.close()
  }

  private pruneSessions(): void {
    if (this.sessions.size <= 100) return
    for (const [id, session] of this.sessions) {
      if (this.sessions.size <= 80) break
      if (session.isTerminal()) this.sessions.delete(id)
    }
  }

  private validateForwardHost(raw: string | undefined, fallback: string, field: string): string {
    const value = (raw ?? fallback).trim()
    if (!value) throw validationError(`${field} 不能为空。`, `${field} is required.`, { field })
    if (value.length > 255) throw validationError(`${field} 过长。`, `${field} is too long.`, { field })
    if (hasControlChars(value) || /\s/.test(value)) {
      throw validationError(`${field} 不能包含空白或控制字符。`, `${field} must not contain whitespace or control characters.`, { field })
    }
    if (value.startsWith('-') || /[:\/\\@?#%]/.test(value)) {
      throw validationError(`${field} 格式无效。`, `${field} has an invalid format.`, { field })
    }
    if (net.isIP(value) === 0) {
      const label = '[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?'
      if (value.length > 253 || !new RegExp(`^${label}(?:\\.${label})*$`).test(value)) {
        throw validationError(`${field} 必须是主机名或 IP。`, `${field} must be a hostname or IP address.`, { field })
      }
    }
    return value
  }

  private assertForwardPortFree(localPort: number): void {
    for (const forward of this.forwards.values()) {
      if (forward.isActive() && forward.localPort === localPort) {
        throw new ApiError(
          409,
          'RESOURCE_IN_USE',
          `本地端口 ${localPort} 已被活动转发 ${forward.id} 占用。`,
          `Local port ${localPort} is already used by active forward ${forward.id}.`,
          { localPort, forwardId: forward.id },
        )
      }
    }
  }

  async createForward(hostId: string, input: SshForwardInput): Promise<SshForwardView> {
    const row = this.requireHost(hostId)
    const keyPath = this.validateHostForOperation(row)
    const mode: SshForwardMode = input.mode === 'remote' ? 'remote' : 'local'
    const localPort = validatePort(input.localPort)
    const remotePort = validatePort(input.remotePort)
    const remoteHost = this.validateForwardHost(input.remoteHost, '127.0.0.1', 'remoteHost')
    const localHost = this.validateForwardHost(input.localHost, '127.0.0.1', 'localHost')
    this.assertForwardPortFree(localPort)
    const args = buildSshForwardArgs(
      { address: row.address, user: row.user, port: Number(row.port) },
      this.invocation(row, keyPath),
      { mode, localHost, localPort, remoteHost, remotePort },
    )
    const child = this.spawn(args, ['ignore', 'pipe', 'pipe'])
    const forwardId = makeId('FWD')
    const forward = new SshForwardProcess({
      id: forwardId,
      hostId,
      mode,
      localHost,
      localPort,
      remoteHost,
      remotePort,
      child,
      sanitizeSecrets: [keyPath],
    })
    this.forwards.set(forwardId, forward)
    await forward.waitSpawn()
    if (forward.state === 'failed') {
      this.forwards.delete(forwardId)
      throw new ApiError(
        502,
        'ACTION_NOT_READY',
        `SSH 端口转发启动失败：${forward.reason ?? 'ssh 子进程启动失败。'}`,
        'Failed to start the SSH port forward.',
        { hostId, operation: 'forward' },
      )
    }
    await sleep(this.forwardStartupMs)
    if (forward.isTerminal()) {
      const snapshot = forward.snapshot()
      this.forwards.delete(forwardId)
      throw new ApiError(
        502,
        'ACTION_NOT_READY',
        `SSH 端口转发启动失败：${snapshot.reason ?? 'ssh 提前退出。'}`,
        'Failed to start the SSH port forward.',
        { hostId, operation: 'forward', exitCode: snapshot.exitCode },
      )
    }
    forward.activate()
    this.pruneForwards()
    return forward.snapshot()
  }

  getForward(forwardId: string): SshForwardView {
    const forward = this.forwards.get(forwardId)
    if (!forward) throw notFound('SSH 转发', forwardId)
    return forward.snapshot()
  }

  listForwards(hostId?: string): { items: SshForwardView[] } {
    if (hostId !== undefined) this.requireHost(hostId)
    const items: SshForwardView[] = []
    for (const forward of this.forwards.values()) {
      if (hostId === undefined || forward.hostId === hostId) items.push(forward.snapshot())
    }
    items.sort((left, right) => left.startedAt.localeCompare(right.startedAt))
    return { items }
  }

  async stopForward(forwardId: string): Promise<SshForwardView & { removed: boolean }> {
    const forward = this.forwards.get(forwardId)
    if (!forward) throw notFound('SSH 转发', forwardId)
    const snapshot = await forward.stop()
    return { ...snapshot, removed: true }
  }

  private pruneForwards(): void {
    if (this.forwards.size <= 100) return
    for (const [id, forward] of this.forwards) {
      if (this.forwards.size <= 80) break
      if (forward.isTerminal()) this.forwards.delete(id)
    }
  }

  // ----- Controlled remote tasks (one-shot real remote CLI execution) ------

  private taskHostDir(row: SshHostRow): string {
    const raw = row.dir?.trim() ?? ''
    if (!raw) return ''
    let value = raw.replace(/\/+$/, '')
    if (!value) value = '/'
    // Host root '/' imposes no additional restriction beyond absolute confinement.
    return value === '/' ? '' : value
  }

  private persistTask(task: SshTaskProcess): void {
    const row = task.persistRow()
    this.db
      .prepare(
        `INSERT INTO studio_ssh_tasks(
          id, host_id, project_id, worktree_id, remote_path, engine, args_json, state,
          exit_code, signal, reason, timed_out, output, seq, truncated, started_by,
          started_at, ended_at, updated_at, timeout_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          state = excluded.state,
          exit_code = excluded.exit_code,
          signal = excluded.signal,
          reason = excluded.reason,
          timed_out = excluded.timed_out,
          output = excluded.output,
          seq = excluded.seq,
          truncated = excluded.truncated,
          ended_at = excluded.ended_at,
          updated_at = excluded.updated_at,
          timeout_ms = excluded.timeout_ms`,
      )
      .run(
        row.id,
        row.host_id,
        row.project_id,
        row.worktree_id,
        row.remote_path,
        row.engine,
        row.args_json,
        row.state,
        row.exit_code,
        row.signal,
        row.reason,
        row.timed_out,
        row.output,
        row.seq,
        row.truncated,
        row.started_by,
        row.started_at,
        row.ended_at,
        row.updated_at,
        row.timeout_ms,
      )
  }

  private mapTaskRow(row: SshTaskRow, after = 0): SshTaskView {
    const host = this.db
      .prepare('SELECT name FROM studio_ssh_hosts WHERE id = ?')
      .get(row.host_id) as { name: string } | undefined
    const project = this.db
      .prepare('SELECT name FROM studio_remote_projects WHERE id = ?')
      .get(row.project_id) as { name: string } | undefined
    const parsedArgs = parseJson<unknown>(row.args_json, [])
    const args = Array.isArray(parsedArgs)
      ? parsedArgs.filter((entry): entry is string => typeof entry === 'string')
      : []
    const storedOutput = typeof row.output === 'string' ? row.output : ''
    const seq = Math.max(0, Number(row.seq) || 0)
    const cursor = Number.isFinite(after) && after > 0 ? Math.floor(after) : 0
    const bufferStart = Math.max(0, seq - storedOutput.length)
    const truncated = cursor < bufferStart
    const start = Math.max(cursor, bufferStart)
    const relative = Math.min(storedOutput.length, Math.max(0, start - bufferStart))
    const engine = (SSH_TASK_ENGINES as readonly string[]).includes(row.engine)
      ? (row.engine as SshTaskEngine)
      : 'shell'
    const validStates: SshTaskState[] = ['starting', 'running', 'completed', 'failed', 'canceled', 'closed', 'lost']
    const state = validStates.includes(row.state as SshTaskState) ? (row.state as SshTaskState) : 'lost'
    let durationMs: number | null = null
    if (row.ended_at) {
      const started = Date.parse(row.started_at)
      const ended = Date.parse(row.ended_at)
      if (Number.isFinite(started) && Number.isFinite(ended) && ended >= started) durationMs = ended - started
    }
    return {
      taskId: row.id,
      hostId: row.host_id,
      hostName: host?.name ?? row.host_id,
      projectId: row.project_id,
      projectName: project?.name ?? row.project_id,
      worktreeId: row.worktree_id ?? null,
      remotePath: row.remote_path,
      engine,
      args,
      state,
      startedBy: row.started_by,
      startedAt: row.started_at,
      endedAt: row.ended_at ?? null,
      exitCode: row.exit_code === null || row.exit_code === undefined ? null : Number(row.exit_code),
      signal: (row.signal as NodeJS.Signals | null) ?? null,
      reason: row.reason ?? null,
      timedOut: Boolean(row.timed_out),
      timeoutMs: Number(row.timeout_ms) || DEFAULT_TASK_TIMEOUT_MS,
      durationMs,
      seq,
      next: seq,
      after: cursor,
      output: storedOutput.slice(relative),
      truncated,
    }
  }

  private requireTaskRow(taskId: string): SshTaskRow {
    const row = this.db.prepare('SELECT * FROM studio_ssh_tasks WHERE id = ?').get(taskId) as unknown as
      | SshTaskRow
      | undefined
    if (!row) throw notFound('SSH 任务', taskId)
    return row
  }

  private async validateTaskTarget(
    row: SshHostRow,
    keyPath: string | null,
    projectPath: string,
    targetPath: string,
  ): Promise<string> {
    const result = await this.runRemoteWorkspaceOp(
      row,
      keyPath,
      'task-validate',
      [b64Field(targetPath), b64Field(projectPath), b64Field(this.taskHostDir(row))],
      { maxOutputBytes: Math.max(this.maxOutputBytes, 16 * 1024) },
    )
    if (result.spawnError) throw this.spawnFailure(result.spawnError, keyPath)
    if (result.timedOut || result.exitCode !== 0) throw this.remoteFailure(result, keyPath, '任务路径校验')
    if (result.truncated) {
      throw new ApiError(502, 'ACTION_NOT_READY', '远程任务路径校验输出超过限制。', 'Remote task path validation output exceeded the limit.')
    }
    const header = (result.stdout.split(/\r?\n/)[0] ?? '').split('\t')
    if (header.length < 5 || header[0] !== 'OK') {
      throw new ApiError(502, 'ACTION_NOT_READY', '远程任务路径校验响应格式无效。', 'Malformed remote task path validation response.')
    }
    let resolvedTarget: string
    let resolvedProject: string
    try {
      resolvedTarget = validateSshRemoteProjectPath(Buffer.from(header[1] ?? '', 'base64').toString('utf8'))
      resolvedProject = validateSshRemoteProjectPath(Buffer.from(header[2] ?? '', 'base64').toString('utf8'))
    } catch {
      throw new ApiError(502, 'ACTION_NOT_READY', '远程任务路径校验响应解码失败。', 'Failed to decode remote task path validation response.')
    }
    const inside = resolvedTarget === resolvedProject || resolvedTarget.startsWith(`${resolvedProject}/`)
    if (!inside) {
      throw new ApiError(403, 'PATH_NOT_ALLOWED', '远程任务路径必须位于所选远程项目根目录内。', 'The remote task path must stay inside the selected remote project root.', {
        projectPath: resolvedProject,
      })
    }
    return resolvedTarget
  }

  async createTask(projectId: string, input: SshTaskCreateInput): Promise<SshTaskView> {
    const project = this.requireRemoteProject(projectId)
    const host = this.requireHost(project.host_id)
    const keyPath = this.validateHostForOperation(host)
    const projectPath = validateSshRemoteProjectPath(project.remote_path)
    const worktreeId = validateTaskWorktreeId(input.worktreeId)
    const engine = validateTaskEngine(input.engine)
    const prompt = validateTaskPromptText(input.prompt)
    let args = validateTaskArgs(input.args)
    const timeoutMs = validateTaskTimeoutMs(input.timeoutMs, this.taskTimeoutMs)

    if (engine === 'git') {
      if (prompt.trim()) {
        throw validationError('只读 Git 引擎不接受 prompt，请通过 args 选择只读子命令。', 'The read-only git engine does not accept a prompt; use args.', {
          field: 'prompt',
        })
      }
      args = validateGitTaskArgs(args)
    } else if (engine === 'shell') {
      if (!prompt.trim()) {
        throw validationError('Shell 引擎需要非空命令文本（prompt）。', 'The shell engine requires a non-empty command in prompt.', { field: 'prompt' })
      }
      if (args.length > 0) {
        throw validationError('Shell 引擎使用固定调用模板，不接受 args。', 'The shell engine uses a fixed invocation template and does not accept args.', {
          field: 'args',
        })
      }
    } else {
      if (!prompt.trim()) {
        throw validationError(`${engine} 引擎需要非空 prompt。`, `The ${engine} engine requires a non-empty prompt.`, { field: 'prompt' })
      }
      if (args.length > 0) {
        throw validationError(`${engine} 引擎使用固定调用模板，不接受自定义 args。`, `The ${engine} engine uses a fixed invocation template and does not accept custom args.`, {
          field: 'args',
        })
      }
    }

    let targetPath = projectPath
    const rawRemotePath = input.remotePath
    if (rawRemotePath !== undefined && rawRemotePath !== null) {
      if (typeof rawRemotePath !== 'string') {
        throw validationError('remotePath 必须是字符串。', 'remotePath must be a string.', { field: 'remotePath' })
      }
      const trimmed = rawRemotePath.trim()
      if (trimmed) targetPath = validateSshRemoteProjectPath(trimmed)
    }
    if ((rawRemotePath === undefined || rawRemotePath === null || !rawRemotePath.trim()) && worktreeId) {
      if (worktreeId.startsWith('/')) {
        targetPath = validateSshRemoteProjectPath(worktreeId)
      } else {
        const relative = validateSshRelativePath(worktreeId, { field: 'worktreeId' })
        targetPath = `${projectPath === '/' ? '' : projectPath}/${relative}`
      }
    }
    const resolvedTarget = await this.validateTaskTarget(host, keyPath, projectPath, targetPath)

    const script = buildRemoteTaskScript(engine)
    const sshArgs = buildSshTaskArgs(
      { address: host.address, user: host.user, port: Number(host.port) },
      this.invocation(host, keyPath),
      script,
    )
    const child = this.spawn(sshArgs, ['pipe', 'pipe', 'pipe'])
    const taskId = makeId('TASK')
    const startedBy =
      typeof input.startedBy === 'string' && input.startedBy.trim()
        ? input.startedBy.trim().replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, 120)
        : 'operator'
    const task = new SshTaskProcess({
      id: taskId,
      hostId: host.id,
      hostName: host.name,
      projectId: project.id,
      projectName: project.name,
      worktreeId,
      remotePath: resolvedTarget,
      engine,
      args,
      startedBy,
      timeoutMs,
      child,
      maxBufferChars: this.maxBufferChars,
      sanitizeSecrets: [keyPath],
      onPersist: (current) => this.persistTask(current),
    })
    this.tasks.set(taskId, task)
    this.persistTask(task)
    await task.waitSpawn()
    if (task.spawnError) {
      task.dispose()
      this.tasks.delete(taskId)
      this.db.prepare('DELETE FROM studio_ssh_tasks WHERE id = ?').run(taskId)
      throw this.spawnFailure(task.spawnError, keyPath)
    }
    const configLines = [b64Field(resolvedTarget), b64Field(projectPath), b64Field(this.taskHostDir(host)), b64Field(prompt)]
    if (engine === 'git') {
      for (const arg of args) configLines.push(b64Field(arg))
    }
    task.writeConfig(`${configLines.join('\n')}\n`)
    this.pruneTasks()
    return task.snapshot(0)
  }

  getTask(taskId: string, after = 0): SshTaskView {
    const task = this.tasks.get(taskId)
    if (task) return task.snapshot(after)
    return this.mapTaskRow(this.requireTaskRow(taskId), after)
  }

  listTasks(projectId: string): { items: SshTaskView[] } {
    this.requireRemoteProject(projectId)
    const rows = this.db
      .prepare('SELECT * FROM studio_ssh_tasks WHERE project_id = ? ORDER BY started_at DESC, id DESC LIMIT 50')
      .all(projectId) as unknown as SshTaskRow[]
    return { items: rows.map((row) => ({ ...this.mapTaskRow(row, 0), output: '' })) }
  }

  inputTask(taskId: string, _data: string): never {
    const live = this.tasks.get(taskId)
    if (!live) this.requireTaskRow(taskId)
    throw new ApiError(
      422,
      'INVALID_STATE_TRANSITION',
      '远程 SSH 任务为一次性非交互执行，不接受追加输入；请取消或重新开始任务。',
      'Remote SSH tasks are one-shot non-interactive runs and do not accept additional input.',
      { taskId },
    )
  }

  async cancelTask(taskId: string): Promise<SshTaskView> {
    const live = this.tasks.get(taskId)
    if (live) return live.cancel()
    return this.mapTaskRow(this.requireTaskRow(taskId), 0)
  }

  async closeTask(taskId: string): Promise<SshTaskView> {
    const live = this.tasks.get(taskId)
    if (live) return live.close()
    return this.mapTaskRow(this.requireTaskRow(taskId), 0)
  }

  private async stopTasksForProject(projectId: string, reason: string): Promise<void> {
    const pending: Array<Promise<unknown>> = []
    for (const task of this.tasks.values()) {
      if (task.projectId === projectId && !task.isTerminal()) pending.push(task.shutdown(reason).catch(() => undefined))
    }
    await Promise.allSettled(pending)
    for (const [id, task] of [...this.tasks.entries()]) {
      if (task.projectId === projectId) {
        task.dispose()
        this.tasks.delete(id)
      }
    }
    this.db.prepare('DELETE FROM studio_ssh_tasks WHERE project_id = ?').run(projectId)
  }

  private async stopTasksForHost(hostId: string, reason: string): Promise<void> {
    const pending: Array<Promise<unknown>> = []
    for (const task of this.tasks.values()) {
      if (task.hostId === hostId && !task.isTerminal()) pending.push(task.shutdown(reason).catch(() => undefined))
    }
    await Promise.allSettled(pending)
    for (const [id, task] of [...this.tasks.entries()]) {
      if (task.hostId === hostId) {
        task.dispose()
        this.tasks.delete(id)
      }
    }
    this.db.prepare('DELETE FROM studio_ssh_tasks WHERE host_id = ?').run(hostId)
  }

  private pruneTasks(): void {
    if (this.tasks.size <= 100) return
    for (const [id, task] of this.tasks) {
      if (this.tasks.size <= 80) break
      if (task.isTerminal()) this.tasks.delete(id)
    }
  }

  async closeAll(): Promise<void> {
    const pending: Array<Promise<unknown>> = []
    for (const session of this.sessions.values()) {
      if (!session.isTerminal()) pending.push(session.close().catch(() => undefined))
    }
    for (const forward of this.forwards.values()) {
      if (!forward.isTerminal()) pending.push(forward.stop().catch(() => undefined))
    }
    for (const task of this.tasks.values()) {
      if (!task.isTerminal()) pending.push(task.shutdown().catch(() => undefined))
    }
    await Promise.allSettled(pending)
  }
}
