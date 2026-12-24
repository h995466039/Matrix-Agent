import crossSpawn from 'cross-spawn'
import type { RelayDatabase } from '../db.js'
import { ApiError } from '../errors.js'
import { sanitizeChildProcessEnv, terminateProcessTree } from '../process.js'
import { nowIso } from '../util.js'
import { requireStudioConversationRow } from './http.js'
import {
  guessGitRemoteProvider,
  sanitizeGitRemoteUrl,
  type GitRemoteProvider,
  type SafeGitRemoteUrl,
} from './tools.js'

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type ForgeCli = 'gh' | 'glab'
export type ForgeProvider = 'github' | 'gitlab'

export type ForgeFailureReason =
  | 'cli_missing'
  | 'timeout'
  | 'auth_required'
  | 'cli_failed'
  | 'bad_output'
  | 'no_pr'
  | 'no_remote'
  | 'unsupported_provider'
  | 'no_branch'

export interface ForgeCliInfo {
  available: boolean
  version: string | null
  error: string | null
}

export interface ForgeRemoteInfo extends SafeGitRemoteUrl {
  name: string
}

export interface ForgeStatus {
  projectId: string | null
  provider: GitRemoteProvider | null
  providerLabel: string
  remote: ForgeRemoteInfo | null
  remotes: ForgeRemoteInfo[]
  clis: { gh: ForgeCliInfo; glab: ForgeCliInfo }
  cli: ForgeCli | null
  available: boolean
  supportedProviders: ForgeProvider[]
  /** Never probed: status only checks CLI installation/version without network.
   *  Login state is reported truthfully when the CLI is actually invoked. */
  authenticated: null
  authChecked: false
  note: string
  checkedAt: string
}

export interface ForgeIssue {
  provider: ForgeProvider
  cli: ForgeCli
  url: string
  host: string
  repository: string
  number: number
  title: string
  bodySummary: string
  state: string
  labels: string[]
  truncated: boolean
  fetchedAt: string
}

export interface ForgeCheckItem {
  name: string
  state: string
  description: string | null
  link: string | null
  workflow: string | null
}

export type ForgeChecksState = 'pass' | 'fail' | 'pending' | 'none' | 'unknown'

export interface ForgeChecksResult {
  provider: ForgeProvider | null
  cli: ForgeCli | null
  available: boolean
  state: ForgeChecksState
  reason: ForgeFailureReason | 'ok' | null
  error: string | null
  checks: ForgeCheckItem[]
  summary: { total: number; passed: number; failed: number; pending: number; skipped: number }
  target: { branch: string | null; url: string | null; repository: string | null }
  outputSnippet: string | null
  checkedAt: string
}

export interface ForgePrCreateInput {
  projectId: string
  conversationId?: string
  title: string
  body: string
  base?: string
  head?: string
  draft?: boolean
  confirm?: boolean
  remoteName?: string
}

export interface ForgePrCreateResult {
  created: true
  provider: ForgeProvider
  cli: ForgeCli
  url: string | null
  title: string
  base: string | null
  head: string
  draft: boolean
  remoteName: string
  repository: string
  outputSnippet: string | null
  warning: string | null
  createdAt: string
}

export interface StudioForgeOptions {
  env?: NodeJS.ProcessEnv
  versionTimeoutMs?: number
  gitTimeoutMs?: number
  issueTimeoutMs?: number
  checksTimeoutMs?: number
  createTimeoutMs?: number
  maxOutputBytes?: number
}

interface ProjectRow {
  id: string
  code: string
  name: string
  path: string
  branch: string
  writer_lock: string | null
}

// ---------------------------------------------------------------------------
// Limits / constants
// ---------------------------------------------------------------------------

export const FORGE_SUPPORTED_PROVIDERS: ForgeProvider[] = ['github', 'gitlab']

export const FORGE_LIMITS = {
  url: 2048,
  title: 256,
  body: 20_000,
  branch: 200,
  remoteName: 64,
  issueTitle: 200,
  issueBodySummary: 600,
  issueLabels: 20,
  issueLabel: 60,
  checkName: 160,
  checkDescription: 240,
  errorSnippet: 800,
  outputSnippet: 500,
} as const

const GH_CHECKS_FIELDS = 'bucket,state,name,link,description,workflow'

// ---------------------------------------------------------------------------
// Sanitization (no tokens, env values, ANSI or embedded credentials leak)
// ---------------------------------------------------------------------------

const ANSI_ESCAPE =
  /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\u001b\\)|[@-_])/g
const SECRET_ENV_KEY =
  /(?:^|_)(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|CREDENTIALS?|AUTHORIZATION|COOKIE)(?:_|$)/i

const TOKEN_SHAPES: RegExp[] = [
  /\b(?:gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,})\b/g,
  /\b(?:glpat|glcbt|gldt|glrt|glsoat|glagent|glft|glsw|glimt|glptt)-[A-Za-z0-9_-]{8,}\b/gi,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,
]

function secretEnvValues(envs: NodeJS.ProcessEnv[]): string[] {
  const values = new Set<string>()
  for (const env of envs) {
    for (const [key, value] of Object.entries(env)) {
      if (!value || value.length < 4) continue
      if (!SECRET_ENV_KEY.test(key)) continue
      values.add(value)
    }
  }
  return [...values].sort((left, right) => right.length - left.length)
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Bound, de-ANSI and redact CLI/user text. Redacts token shapes, URL userinfo,
 * query secrets, Authorization-like headers and literal values of secret env
 * variables from the process environment.
 */
export function sanitizeForgeText(
  raw: unknown,
  maxLength = 2000,
  extraSecretValues: readonly string[] = [],
): string {
  const limit = Math.max(1, Math.trunc(maxLength))
  let text = String(raw ?? '')
  text = text.replace(/\r\n?/g, '\n').replace(ANSI_ESCAPE, '')
  // Control characters (keep newlines/tabs so multi-line errors stay readable).
  text = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
  // Embedded credentials in any URL: scheme://userinfo@host -> scheme://host
  text = text.replace(/\b([a-z][a-z0-9+.-]*:\/\/)([^\s/@]+)@/gi, '$1')
  // Query-string secrets: ?token=... / &private_token=...
  text = text.replace(
    /([?&](?:token|access_token|private_token|refresh_token|api_key|apikey|key|secret|password|passwd|auth|signature|sig|x-amz-signature)=)[^&\s#"'<>]+/gi,
    '$1[REDACTED]',
  )
  // Authorization headers and bearer/basic credentials.
  text = text.replace(
    /\b((?:proxy-)?authorization\s*[:=]\s*)(?:(?:bearer|basic|token)\s+)?[^\s,;]+/gi,
    '$1[REDACTED]',
  )
  text = text.replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [REDACTED]')
  // key=value / key: value secrets.
  text = text.replace(
    /\b((?:gh|github|glab|gitlab|private|access|refresh|id|api|ci_job|job)[_-]?token|password|passwd|secret|api[_-]?key)\s*([:=])\s*[^\s,;]+/gi,
    '$1$2[REDACTED]',
  )
  for (const envValue of secretEnvValues([process.env])) {
    text = text.replace(new RegExp(escapeRegExp(envValue), 'g'), '[REDACTED]')
  }
  for (const extra of extraSecretValues) {
    if (!extra || extra.length < 4) continue
    text = text.replace(new RegExp(escapeRegExp(extra), 'g'), '[REDACTED]')
  }
  for (const pattern of TOKEN_SHAPES) {
    text = text.replace(pattern, '[REDACTED]')
  }
  // Any leftover token-ish query key with an "=" and long opaque value.
  text = text.replace(/([?&][A-Za-z0-9_.-]*(?:token|secret|password|key|auth)[A-Za-z0-9_.-]*=)[^&\s#"'<>]+/gi, '$1[REDACTED]')
  text = text.trim()
  if (text.length > limit) {
    if (limit === 1) return '…'
    return `${text.slice(0, limit - 1).trimEnd()}…`
  }
  return text
}

/** Single-line variant for titles, names and version strings. */
export function sanitizeForgeLine(raw: unknown, maxLength = 200): string {
  const flat = String(raw ?? '')
    .replace(/\r\n?|\n/g, ' ')
    .replace(/\s+/g, ' ')
  return sanitizeForgeText(flat, maxLength)
}

// ---------------------------------------------------------------------------
// URL / branch validation
// ---------------------------------------------------------------------------

function isSafeForgeHost(host: string): boolean {
  if (!host) return false
  if (/^\[[0-9A-Fa-f:]+\]$/.test(host)) return true
  if (host.length > 253) return false
  return /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i.test(host)
}

export interface ForgeUrlRef {
  /** Canonical, credential-free http/https URL. */
  url: string
  provider: ForgeProvider
  protocol: 'http:' | 'https:'
  host: string
  port: number | null
  repository: string
  number: number
  kind: 'issue' | 'pr'
}

type ForgeUrlParseResult = { ok: true; ref: ForgeUrlRef } | { ok: false; error: string }

function parseForgeBaseUrl(
  raw: string,
): { ok: true; parsed: URL; provider: ForgeProvider; protocol: 'http:' | 'https:'; host: string; port: number | null } | { ok: false; error: string } {
  const trimmed = (raw ?? '').trim()
  if (!trimmed) return { ok: false, error: '缺少链接。' }
  if (trimmed.length > FORGE_LIMITS.url) {
    return { ok: false, error: `链接过长（最多 ${FORGE_LIMITS.url} 个字符）。` }
  }
  if (/[\s\u0000-\u001f\u007f]/.test(trimmed)) {
    return { ok: false, error: '链接不能包含空白或控制字符。' }
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { ok: false, error: '链接格式无效。' }
  }
  const protocol = parsed.protocol.toLowerCase()
  if (protocol !== 'http:' && protocol !== 'https:') {
    return { ok: false, error: '仅支持 http 或 https 链接。' }
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: '链接不能包含内嵌用户名、密码或凭据。' }
  }
  const host = parsed.hostname.toLowerCase()
  if (!host || !isSafeForgeHost(host)) return { ok: false, error: '链接主机名不合法。' }
  let port: number | null = null
  if (parsed.port) {
    const parsedPort = Number(parsed.port)
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      return { ok: false, error: '链接端口不合法。' }
    }
    port = parsedPort
  }
  const provider = guessGitRemoteProvider(host)
  if (provider !== 'github' && provider !== 'gitlab') {
    return { ok: false, error: '仅支持 GitHub / GitLab 的 Issue / PR / MR 链接。' }
  }
  return { ok: true, parsed, provider, protocol: protocol as 'http:' | 'https:', host, port }
}

function splitRepositoryPath(pathname: string): string[] | null {
  const value = pathname.replace(/^\/+/, '').replace(/\/+$/, '')
  if (!value || value.length > 512) return null
  if (!value.includes('/')) return null
  const segments = value.split('/')
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..') return null
    // GitLab uses a literal "-" separator, but no other segment may look like a flag.
    if (segment !== '-' && segment.startsWith('-')) return null
    if (segment.endsWith('.git')) return null
    if (!/^[A-Za-z0-9_.-]{1,100}$/.test(segment)) return null
  }
  return segments
}

function isRepositorySegment(segment: string): boolean {
  return segment !== '-' && segment !== '.' && segment !== '..' && !segment.endsWith('.git')
}

function parseIssueNumber(raw: string | undefined): number | null {
  if (!raw || !/^[1-9][0-9]{0,9}$/.test(raw)) return null
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 1 || value > 1_000_000_000) return null
  return value
}

/** Accept only real GitHub/GitLab issue URLs (http/https, no credentials). */
export function parseForgeIssueUrl(raw: string): ForgeUrlParseResult {
  const base = parseForgeBaseUrl(raw)
  if (!base.ok) return base
  const segments = splitRepositoryPath(base.parsed.pathname)
  if (!segments) return { ok: false, error: '链接不是有效的 Issue 路径。' }
  let repository: string
  let numberRaw: string | undefined
  if (base.provider === 'github') {
    if (
      segments.length !== 4 ||
      segments[2] !== 'issues' ||
      !isRepositorySegment(segments[0]!) ||
      !isRepositorySegment(segments[1]!)
    ) {
      return { ok: false, error: 'GitHub Issue 链接应形如 https://github.com/<owner>/<repo>/issues/<number>。' }
    }
    repository = `${segments[0]}/${segments[1]}`
    numberRaw = segments[3]
  } else {
    if (segments.length < 4 || segments[segments.length - 2] !== 'issues' || segments[segments.length - 3] !== '-') {
      return { ok: false, error: 'GitLab Issue 链接应形如 https://gitlab.com/<group>/<project>/-/issues/<number>。' }
    }
    const repoParts = segments.slice(0, -3)
    if (repoParts.length === 0 || repoParts.some((segment) => !isRepositorySegment(segment))) {
      return { ok: false, error: 'GitLab Issue 链接的仓库路径不合法。' }
    }
    repository = repoParts.join('/')
    numberRaw = segments[segments.length - 1]
  }
  const number = parseIssueNumber(numberRaw)
  if (number === null) return { ok: false, error: 'Issue 编号不合法。' }
  const authority = `${base.host}${base.port !== null ? `:${base.port}` : ''}`
  const suffix = base.provider === 'github' ? `issues/${number}` : `-/issues/${number}`
  return {
    ok: true,
    ref: {
      url: `${base.protocol}//${authority}/${repository}/${suffix}`,
      provider: base.provider,
      protocol: base.protocol,
      host: base.host,
      port: base.port,
      repository,
      number,
      kind: 'issue',
    },
  }
}

/** Accept only GitHub PR or GitLab MR URLs for read-only checks queries. */
export function parseForgeMergeUrl(raw: string): ForgeUrlParseResult {
  const base = parseForgeBaseUrl(raw)
  if (!base.ok) return base
  const segments = splitRepositoryPath(base.parsed.pathname)
  if (!segments) return { ok: false, error: '链接不是有效的 PR/MR 路径。' }
  let repository: string
  let numberRaw: string | undefined
  if (base.provider === 'github') {
    if (
      segments.length !== 4 ||
      segments[2] !== 'pull' ||
      !isRepositorySegment(segments[0]!) ||
      !isRepositorySegment(segments[1]!)
    ) {
      return { ok: false, error: 'GitHub PR 链接应形如 https://github.com/<owner>/<repo>/pull/<number>。' }
    }
    repository = `${segments[0]}/${segments[1]}`
    numberRaw = segments[3]
  } else {
    if (
      segments.length < 4 ||
      segments[segments.length - 2] !== 'merge_requests' ||
      segments[segments.length - 3] !== '-'
    ) {
      return { ok: false, error: 'GitLab MR 链接应形如 https://gitlab.com/<group>/<project>/-/merge_requests/<number>。' }
    }
    const repoParts = segments.slice(0, -3)
    if (repoParts.length === 0 || repoParts.some((segment) => !isRepositorySegment(segment))) {
      return { ok: false, error: 'GitLab MR 链接的仓库路径不合法。' }
    }
    repository = repoParts.join('/')
    numberRaw = segments[segments.length - 1]
  }
  const number = parseIssueNumber(numberRaw)
  if (number === null) return { ok: false, error: 'PR/MR 编号不合法。' }
  const authority = `${base.host}${base.port !== null ? `:${base.port}` : ''}`
  const suffix = base.provider === 'github' ? `pull/${number}` : `-/merge_requests/${number}`
  return {
    ok: true,
    ref: {
      url: `${base.protocol}//${authority}/${repository}/${suffix}`,
      provider: base.provider,
      protocol: base.protocol,
      host: base.host,
      port: base.port,
      repository,
      number,
      kind: 'pr',
    },
  }
}

/** Git-safe branch ref that can never be interpreted as a CLI flag. */
export function isSafeBranchName(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false
  const name = raw
  if (name.length < 1 || name.length > FORGE_LIMITS.branch) return false
  if (name === '@' || name.startsWith('/') || name.endsWith('/')) return false
  if (name.includes('..') || name.includes('//') || name.includes('@{') || name.includes('\\')) return false
  if (!/^[A-Za-z0-9._/-]+$/.test(name)) return false
  if (name.endsWith('.') || name.endsWith('.lock')) return false
  for (const segment of name.split('/')) {
    if (!segment || segment === '.' || segment === '..') return false
    if (segment.startsWith('.') || segment.startsWith('-')) return false
    if (segment.endsWith('.') || segment.endsWith('.lock')) return false
  }
  return true
}

export function isSafeRemoteName(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false
  if (raw.length < 1 || raw.length > FORGE_LIMITS.remoteName) return false
  if (raw === '.' || raw === '..') return false
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(raw)
}

// ---------------------------------------------------------------------------
// Provider helpers
// ---------------------------------------------------------------------------

export function forgeProviderLabel(provider: string | null | undefined): string {
  switch (provider) {
    case 'github':
      return 'GitHub'
    case 'gitlab':
      return 'GitLab'
    case 'gitea':
      return 'Gitea / Forgejo'
    default:
      return '其他 / 未配置'
  }
}

export function forgeCliForProvider(provider: ForgeProvider): ForgeCli {
  return provider === 'github' ? 'gh' : 'glab'
}

// ---------------------------------------------------------------------------
// Bounded CLI runner (shell:false, timeout kills process tree, bounded output)
// ---------------------------------------------------------------------------

interface ForgeRunResult {
  exitCode: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
  timedOut: boolean
  truncated: boolean
  spawnErrorCode: string | null
  spawnErrorMessage: string | null
  durationMs: number
}

const DEFAULT_MAX_OUTPUT_BYTES = 256 * 1024

function forgeChildEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = sanitizeChildProcessEnv(source)
  return {
    ...env,
    NO_COLOR: '1',
    CLICOLOR: '0',
    CLICOLOR_FORCE: '0',
    GH_PROMPT_DISABLED: '1',
    GH_NO_UPDATE_NOTIFIER: '1',
    GH_SPINNER_DISABLED: '1',
    GLAB_NO_PROMPT: '1',
    GLAB_CHECK_UPDATE: 'false',
    GIT_TERMINAL_PROMPT: '0',
  }
}

function runBoundedCommand(
  binary: string,
  args: string[],
  options: {
    cwd?: string
    stdin?: string
    timeoutMs: number
    maxOutputBytes: number
    env: NodeJS.ProcessEnv
  },
): Promise<ForgeRunResult> {
  return new Promise((resolve) => {
    const startedAt = Date.now()
    const maxBytes = Math.max(1024, options.maxOutputBytes)
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let truncated = false
    let timedOut = false
    let settled = false
    let spawnErrorCode: string | null = null
    let spawnErrorMessage: string | null = null
    let timer: NodeJS.Timeout | undefined
    let hardTimer: NodeJS.Timeout | undefined

    const child = crossSpawn(binary, args, {
      ...(options.cwd ? { cwd: options.cwd } : {}),
      env: options.env,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    const finish = (exitCode: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (hardTimer) clearTimeout(hardTimer)
      resolve({
        exitCode,
        signal,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        timedOut,
        truncated,
        spawnErrorCode,
        spawnErrorMessage,
        durationMs: Date.now() - startedAt,
      })
    }

    const collect = (chunk: Buffer, which: 'stdout' | 'stderr') => {
      const used = which === 'stdout' ? stdoutBytes : stderrBytes
      const remaining = maxBytes - used
      if (remaining <= 0) {
        truncated = true
        return
      }
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk
      if (slice.length < chunk.length) truncated = true
      if (which === 'stdout') {
        stdoutChunks.push(slice)
        stdoutBytes += slice.length
      } else {
        stderrChunks.push(slice)
        stderrBytes += slice.length
      }
    }

    child.stdout?.on('data', (chunk: Buffer) => collect(chunk, 'stdout'))
    child.stderr?.on('data', (chunk: Buffer) => collect(chunk, 'stderr'))
    child.once('error', (error: NodeJS.ErrnoException) => {
      spawnErrorCode = error.code ?? 'SPAWN_ERROR'
      spawnErrorMessage = error.message ?? 'spawn failed'
      finish(null, null)
    })
    child.once('close', (code, signal) => finish(code, signal as NodeJS.Signals | null))
    child.stdin?.on('error', () => undefined)
    try {
      child.stdin?.end(options.stdin ?? '')
    } catch {
      // stdin already closed by a fast-exiting process.
    }

    timer = setTimeout(() => {
      timedOut = true
      const pid = child.pid
      void terminateProcessTree(pid, { processGroup: false, graceMs: 150 }).catch(() => undefined)
      hardTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // already gone
        }
        finish(null, 'SIGKILL')
      }, 3500)
      hardTimer.unref?.()
    }, Math.max(25, options.timeoutMs))
    timer.unref?.()
  })
}

function classifyForgeFailure(result: ForgeRunResult): ForgeFailureReason {
  if (result.timedOut) return 'timeout'
  if (result.spawnErrorCode === 'ENOENT' || result.spawnErrorCode === 'ENOTDIR') return 'cli_missing'
  if (result.spawnErrorCode) return 'cli_failed'
  const combined = `${result.stderr}\n${result.stdout}`
  const compactStderr = result.stderr.trim()
  if (
    (result.exitCode === 127 || (process.platform === 'win32' && result.exitCode === 1)) &&
    !result.stdout.trim() &&
    compactStderr.length < 300 &&
    /(?:not recognized as an internal or external command|command not found|is not recognized|No such file or directory)/i.test(
      compactStderr,
    )
  ) {
    return 'cli_missing'
  }
  if (
    /(?:not logged in|not authenticated|authentication (?:failed|required)|gh auth login|glab auth login|no oauth token|bad credentials|unauthorized|http 401|http 403|401 unauthorized|403 forbidden|invalid token|token (?:is )?(?:invalid|expired)|requires authentication|must be authenticated|login required|no gitlab token|could not resolve to a user)/i.test(
      combined,
    )
  ) {
    return 'auth_required'
  }
  if (
    /(?:no (?:pull requests?|checks|merge requests?|pipelines?|open pull requests?)(?: found| reported| for| on)?\b|no pipeline\b|no merge request\b)/i.test(
      combined,
    )
  ) {
    return 'no_pr'
  }
  return 'cli_failed'
}

function failureActionText(reason: ForgeFailureReason, cli: ForgeCli, action: string): string {
  switch (reason) {
    case 'cli_missing':
      return `未找到 ${cli} CLI（未安装或不在 PATH 中），无法${action}。请先安装 ${cli} 并完成本机登录。`
    case 'timeout':
      return `${cli} 调用超时，已终止进程，无法${action}。`
    case 'auth_required':
      return `${cli} 未登录或认证失败，无法${action}。请在终端运行 ${cli === 'gh' ? 'gh auth login' : 'glab auth login'}。`
    case 'no_pr':
      return `未找到对应的 PR/MR 或流水线（${cli} 未返回结果），无法${action}。`
    case 'bad_output':
      return `${cli} 返回了无法解析的数据，无法${action}。`
    default:
      return `${cli} 执行失败，无法${action}。`
  }
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

interface ParsedRemotes {
  name: string
  rawUrl: string
}

function dedupeRemotes(stdout: string): ParsedRemotes[] {
  const entries = new Map<string, { fetch?: string; push?: string; order: number }>()
  let order = 0
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue
    const match = /^(\S+)\t(.+) \((fetch|push)\)$/.exec(line.trimEnd())
    if (!match) continue
    const name = match[1] ?? ''
    const url = match[2] ?? ''
    const kind = match[3]
    if (!isSafeRemoteName(name) || !url) continue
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

function parseCliVersion(stdout: string, stderr: string): string | null {
  const source = sanitizeForgeText(stdout || stderr, 400)
  const line = source.split('\n').map((entry) => entry.trim()).find((entry) => entry.length > 0) ?? ''
  if (!line) return null
  const versionMatch =
    /(?:version|v)\s*([0-9]+\.[0-9]+(?:\.[0-9]+)?(?:[-+][A-Za-z0-9.-]+)?)/i.exec(line) ??
    /\b([0-9]+\.[0-9]+(?:\.[0-9]+)?(?:[-+][A-Za-z0-9.-]+)?)\b/.exec(line)
  if (versionMatch?.[1]) return versionMatch[1]
  return line.slice(0, 80)
}

function parseJsonLoose(text: string): unknown {
  const trimmed = text.replace(/^\uFEFF/, '').trim()
  if (!trimmed) throw new Error('empty output')
  try {
    return JSON.parse(trimmed) as unknown
  } catch {
    // Allow leading/trailing CLI noise around a JSON object/array.
    const starts = [trimmed.indexOf('{'), trimmed.indexOf('[')].filter((index) => index >= 0)
    if (starts.length === 0) throw new Error('no json')
    const start = Math.min(...starts)
    const open = trimmed[start]
    const close = open === '{' ? '}' : ']'
    const end = trimmed.lastIndexOf(close)
    if (end <= start) throw new Error('unbalanced json')
    return JSON.parse(trimmed.slice(start, end + 1)) as unknown
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function summarizeForgeBody(raw: unknown, maxLength: number): { summary: string; truncated: boolean } {
  const source = typeof raw === 'string' ? raw : ''
  const normalized = source.replace(/\s+/g, ' ').trim()
  const cleaned = sanitizeForgeText(normalized, maxLength + 1000).replace(/\s+/g, ' ').trim()
  if (cleaned.length > maxLength) {
    return {
      summary: `${cleaned.slice(0, maxLength - 1).trimEnd()}…`,
      truncated: true,
    }
  }
  return { summary: cleaned, truncated: normalized.length > maxLength }
}

function safeHttpUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > FORGE_LIMITS.url) return null
  if (/[\s\u0000-\u001f\u007f]/.test(trimmed)) return null
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  if (parsed.username || parsed.password) return null
  const host = parsed.hostname.toLowerCase()
  if (!host || !isSafeForgeHost(host)) return null
  return `${parsed.protocol}//${parsed.host}${parsed.pathname}${parsed.search}${parsed.hash}`
}

function extractForgeUrl(raw: string, provider: ForgeProvider, expectedHost: string | null): string | null {
  const matches = raw.match(/https?:\/\/[^\s<>"'`]+/gi) ?? []
  let fallback: string | null = null
  for (const match of matches) {
    const candidate = match.replace(/[),.;:!?]+$/g, '')
    let parsed: URL
    try {
      parsed = new URL(candidate)
    } catch {
      continue
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue
    if (parsed.username || parsed.password) continue
    const host = parsed.hostname.toLowerCase()
    if (!host || !isSafeForgeHost(host)) continue
    if (guessGitRemoteProvider(host) !== provider) continue
    const hasPrPath =
      provider === 'github'
        ? /\/pull\/[1-9][0-9]*/.test(parsed.pathname)
        : /\/-\/merge_requests\/[1-9][0-9]*/.test(parsed.pathname)
    if (!hasPrPath) continue
    const normalized = `${parsed.protocol}//${parsed.host}${parsed.pathname}${parsed.search}${parsed.hash}`
    if (expectedHost && host === expectedHost) return normalized
    if (!fallback) fallback = normalized
  }
  return fallback
}

function validationFieldError(field: string, message: string, extra: Record<string, unknown> = {}): ApiError {
  return new ApiError(400, 'VALIDATION_ERROR', message, message, { field, ...extra })
}

export class StudioForgeService {
  private readonly db: RelayDatabase
  private readonly env?: NodeJS.ProcessEnv
  private readonly versionTimeoutMs: number
  private readonly gitTimeoutMs: number
  private readonly issueTimeoutMs: number
  private readonly checksTimeoutMs: number
  private readonly createTimeoutMs: number
  private readonly maxOutputBytes: number

  constructor(deps: { db: RelayDatabase; env?: NodeJS.ProcessEnv } & StudioForgeOptions) {
    this.db = deps.db
    this.env = deps.env
    this.versionTimeoutMs = deps.versionTimeoutMs ?? 4_000
    this.gitTimeoutMs = deps.gitTimeoutMs ?? 4_000
    this.issueTimeoutMs = deps.issueTimeoutMs ?? 20_000
    this.checksTimeoutMs = deps.checksTimeoutMs ?? 25_000
    this.createTimeoutMs = deps.createTimeoutMs ?? 60_000
    this.maxOutputBytes = deps.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES
  }

  private sourceEnv(): NodeJS.ProcessEnv {
    return this.env ?? process.env
  }

  private timeouts(): { version: number; git: number; issue: number; checks: number; create: number } {
    const raw = this.sourceEnv().STUDIO_FORGE_TIMEOUT_MS
    const parsed = raw ? Number(raw) : Number.NaN
    // Optional test/ops knob for slow CLI operations (never shortens below 100ms).
    const slow =
      Number.isFinite(parsed) && parsed >= 100 ? Math.min(Math.trunc(parsed), 120_000) : null
    return {
      version: this.versionTimeoutMs,
      git: this.gitTimeoutMs,
      issue: slow ?? this.issueTimeoutMs,
      checks: slow ?? this.checksTimeoutMs,
      create: slow ?? this.createTimeoutMs,
    }
  }

  private resolveBinary(cli: ForgeCli): string {
    const env = this.sourceEnv()
    const raw = cli === 'gh' ? env.STUDIO_GH_BIN : env.STUDIO_GLAB_BIN
    const trimmed = (raw ?? '').trim()
    if (trimmed && trimmed.length <= 1024 && !trimmed.includes('\0')) return trimmed
    return cli
  }

  private async runCli(
    cli: ForgeCli,
    args: string[],
    options: { cwd?: string; stdin?: string; timeoutMs: number },
  ): Promise<ForgeRunResult> {
    return runBoundedCommand(this.resolveBinary(cli), args, {
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(options.stdin !== undefined ? { stdin: options.stdin } : {}),
      timeoutMs: options.timeoutMs,
      maxOutputBytes: this.maxOutputBytes,
      env: forgeChildEnv(this.sourceEnv()),
    })
  }

  private async runGit(
    args: string[],
    cwd: string,
    timeoutMs: number,
  ): Promise<ForgeRunResult> {
    return runBoundedCommand('git', args, {
      cwd,
      timeoutMs,
      maxOutputBytes: this.maxOutputBytes,
      env: forgeChildEnv(this.sourceEnv()),
    })
  }

  private requireProject(projectId: string): ProjectRow {
    const project = this.db
      .prepare('SELECT id, code, name, path, branch, writer_lock FROM projects WHERE id = ?')
      .get(projectId) as unknown as ProjectRow | undefined
    if (!project) {
      throw new ApiError(404, 'RESOURCE_NOT_FOUND', `项目 ${projectId} 不存在。`, `Project ${projectId} was not found.`, {
        id: projectId,
      })
    }
    return project
  }

  private async readRemotes(projectPath: string): Promise<ForgeRemoteInfo[]> {
    const result = await this.runGit(['remote', '-v'], projectPath, this.timeouts().git)
    if (result.timedOut || result.spawnErrorCode || result.exitCode !== 0) return []
    return dedupeRemotes(result.stdout).map((entry) => ({
      name: entry.name,
      ...sanitizeGitRemoteUrl(entry.rawUrl),
    }))
  }

  private async readCurrentBranch(projectPath: string): Promise<string | null> {
    const result = await this.runGit(
      ['symbolic-ref', '--short', '-q', 'HEAD'],
      projectPath,
      this.timeouts().git,
    )
    if (result.timedOut || result.spawnErrorCode || result.exitCode !== 0) return null
    const branch = result.stdout.trim()
    return isSafeBranchName(branch) ? branch : null
  }

  private async detectCli(cli: ForgeCli): Promise<ForgeCliInfo> {
    const result = await this.runCli(cli, ['--version'], { timeoutMs: this.timeouts().version })
    const ok = !result.timedOut && !result.spawnErrorCode && result.exitCode === 0
    if (ok) {
      const version = parseCliVersion(result.stdout, result.stderr)
      if (version) return { available: true, version, error: null }
      return {
        available: true,
        version: sanitizeForgeLine(result.stdout || result.stderr, 80) || 'unknown',
        error: null,
      }
    }
    const reason = classifyForgeFailure(result)
    if (reason === 'cli_missing') {
      return { available: false, version: null, error: `未检测到 ${cli} CLI（未安装或不在 PATH 中）。` }
    }
    if (reason === 'timeout') {
      return { available: false, version: null, error: `${cli} --version 超时，已终止进程。` }
    }
    const detail = sanitizeForgeText(
      result.stderr || result.stdout || result.spawnErrorMessage || '',
      300,
    )
    return {
      available: false,
      version: null,
      error: detail || `${cli} --version 失败（退出码 ${result.exitCode ?? 'null'}）。`,
    }
  }

  private cliFailureDetails(
    cli: ForgeCli,
    provider: ForgeProvider,
    result: ForgeRunResult,
    reason: ForgeFailureReason,
    action: string,
  ): { message: string; details: Record<string, unknown> } {
    const snippet = sanitizeForgeText(
      [result.stderr, result.stdout].filter((entry) => entry.trim().length > 0).join('\n'),
      FORGE_LIMITS.errorSnippet,
    )
    const base = failureActionText(reason, cli, action)
    const message =
      reason === 'auth_required' || reason === 'bad_output' || reason === 'cli_failed' || reason === 'no_pr'
        ? snippet
          ? `${base} CLI 输出：${snippet}`
          : base
        : base
    const details: Record<string, unknown> = {
      provider,
      cli,
      reason,
      ...(result.exitCode !== null ? { exitCode: result.exitCode } : {}),
      ...(result.timedOut ? { timedOut: true } : {}),
      ...(snippet ? { detail: snippet } : {}),
    }
    return { message, details }
  }

  private cliError(
    cli: ForgeCli,
    provider: ForgeProvider,
    result: ForgeRunResult,
    reason: ForgeFailureReason,
    action: string,
  ): ApiError {
    const { message, details } = this.cliFailureDetails(cli, provider, result, reason, action)
    const [zh, en] = this.bilingualError(reason, cli, result, action, message)
    const status = reason === 'cli_missing' ? 503 : reason === 'timeout' ? 504 : 409
    const code = reason === 'cli_missing' ? 'ACTION_NOT_AVAILABLE' : reason === 'timeout' ? 'RETRY_LATER' : 'ACTION_NOT_READY'
    return new ApiError(status, code, zh, en, details)
  }

  private bilingualError(
    reason: ForgeFailureReason,
    cli: ForgeCli,
    result: ForgeRunResult,
    action: string,
    zhMessage: string,
  ): [string, string] {
    const enAction =
      action.includes('Issue')
        ? 'read the issue'
        : action.includes('PR')
          ? 'create the pull/merge request'
          : action.includes('checks')
            ? 'read pull request checks'
            : 'run the forge command'
    if (reason === 'cli_missing') {
      return [zhMessage, `${cli} CLI was not found (not installed or not on PATH); cannot ${enAction}. Install and log in to ${cli} first.`]
    }
    if (reason === 'timeout') {
      return [zhMessage, `${cli} timed out and the process was terminated; cannot ${enAction}.`]
    }
    if (reason === 'auth_required') {
      return [zhMessage, `${cli} is not logged in or authentication failed; cannot ${enAction}. Run "${cli === 'gh' ? 'gh auth login' : 'glab auth login'}" in a terminal.`]
    }
    if (reason === 'no_pr') {
      return [zhMessage, `No matching pull/merge request or pipeline was found; cannot ${enAction}.`]
    }
    if (reason === 'bad_output') {
      return [zhMessage, `${cli} returned unparseable output; cannot ${enAction}.`]
    }
    return [zhMessage, `${cli} exited with code ${result.exitCode ?? 'null'}; cannot ${enAction}.`]
  }

  // ----- status ------------------------------------------------------------

  async status(projectId?: string): Promise<ForgeStatus> {
    const project = projectId ? this.requireProject(projectId) : null
    const [gh, glab, remotes] = await Promise.all([
      this.detectCli('gh'),
      this.detectCli('glab'),
      project ? this.readRemotes(project.path) : Promise.resolve<ForgeRemoteInfo[]>([]),
    ])
    const primary = remotes.find((entry) => entry.name === 'origin') ?? remotes[0] ?? null
    const provider: GitRemoteProvider | null = primary ? primary.provider : null
    const cli: ForgeCli | null =
      provider === 'github' ? 'gh' : provider === 'gitlab' ? 'glab' : null
    const clis = { gh, glab }
    const available = Boolean(cli && clis[cli].available)
    return {
      projectId: project?.id ?? null,
      provider,
      providerLabel: projectId
        ? primary
          ? forgeProviderLabel(provider)
          : '未配置远端'
        : forgeProviderLabel(null),
      remote: primary,
      remotes,
      clis,
      cli,
      available,
      supportedProviders: [...FORGE_SUPPORTED_PROVIDERS],
      authenticated: null,
      authChecked: false,
      note: '仅检测 CLI 安装与版本，未联网探测登录状态；读取 Issue、创建 PR/MR 和查询 Checks 时会由 CLI 真实返回结果或错误。',
      checkedAt: nowIso(),
    }
  }

  // ----- issue read --------------------------------------------------------

  async readIssue(input: { url: string; projectId?: string }): Promise<ForgeIssue> {
    if (input.projectId) this.requireProject(input.projectId)
    const parsed = parseForgeIssueUrl(input.url)
    if (!parsed.ok) throw validationFieldError('url', parsed.error)
    const ref = parsed.ref
    const cli = forgeCliForProvider(ref.provider)
    const args =
      ref.provider === 'github'
        ? ['issue', 'view', ref.url, '--json', 'title,body,state,labels,url']
        : ['issue', 'view', ref.url, '--output', 'json']
    const action = `读取 ${forgeProviderLabel(ref.provider)} Issue`
    const result = await this.runCli(cli, args, { timeoutMs: this.timeouts().issue })
    if (result.timedOut || result.spawnErrorCode || result.exitCode !== 0) {
      throw this.cliError(cli, ref.provider, result, classifyForgeFailure(result), action)
    }
    let decoded: unknown
    try {
      decoded = parseJsonLoose(result.stdout)
    } catch {
      const empty: ForgeRunResult = { ...result, exitCode: 0 }
      throw this.cliError(cli, ref.provider, empty, 'bad_output', action)
    }
    const record = asRecord(decoded)
    if (!record) {
      throw this.cliError(cli, ref.provider, { ...result, exitCode: 0 }, 'bad_output', action)
    }
    const titleRaw = typeof record.title === 'string' ? record.title : ''
    if (!titleRaw.trim()) {
      throw this.cliError(cli, ref.provider, { ...result, exitCode: 0 }, 'bad_output', action)
    }
    const bodyRaw =
      typeof record.body === 'string'
        ? record.body
        : typeof record.description === 'string'
          ? record.description
          : ''
    const { summary, truncated } = summarizeForgeBody(bodyRaw, FORGE_LIMITS.issueBodySummary)
    const stateRaw = typeof record.state === 'string' ? record.state : ''
    const state = sanitizeForgeLine(stateRaw.toLowerCase(), 40) || 'unknown'
    const labels: string[] = []
    if (Array.isArray(record.labels)) {
      for (const entry of record.labels) {
        const label =
          typeof entry === 'string'
            ? entry
            : asRecord(entry) && typeof asRecord(entry)?.name === 'string'
              ? (asRecord(entry)?.name as string)
              : ''
        const cleaned = sanitizeForgeLine(label, FORGE_LIMITS.issueLabel)
        if (!cleaned) continue
        if (!labels.includes(cleaned)) labels.push(cleaned)
        if (labels.length >= FORGE_LIMITS.issueLabels) break
      }
    }
    return {
      provider: ref.provider,
      cli,
      url: ref.url,
      host: ref.host,
      repository: ref.repository,
      number: ref.number,
      title: sanitizeForgeLine(titleRaw, FORGE_LIMITS.issueTitle) || '（无标题）',
      bodySummary: summary,
      state,
      labels,
      truncated,
      fetchedAt: nowIso(),
    }
  }

  // ----- PR / MR create ----------------------------------------------------

  async createPr(input: ForgePrCreateInput): Promise<ForgePrCreateResult> {
    if (input.confirm !== true) {
      throw validationFieldError(
        'confirm',
        '创建 PR/MR 需要显式确认：请求体必须包含 confirm: true。未确认前不会调用 gh/glab。',
        { reason: 'confirmation_required' },
      )
    }
    const title = input.title.trim()
    if (!title) throw validationFieldError('title', 'PR/MR 标题不能为空。')
    if (title.length > FORGE_LIMITS.title) {
      throw validationFieldError('title', `PR/MR 标题过长（最多 ${FORGE_LIMITS.title} 个字符）。`, {
        maxLength: FORGE_LIMITS.title,
      })
    }
    if (/[\u0000-\u001f\u007f]/.test(title)) {
      throw validationFieldError('title', 'PR/MR 标题不能包含换行或控制字符。')
    }
    const rawBody = typeof input.body === 'string' ? input.body : ''
    const body = rawBody.replace(/\r\n?/g, '\n')
    if (body.length > FORGE_LIMITS.body) {
      throw validationFieldError('body', `PR/MR 正文过长（最多 ${FORGE_LIMITS.body} 个字符）。`, {
        maxLength: FORGE_LIMITS.body,
      })
    }
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(body)) {
      throw validationFieldError('body', 'PR/MR 正文包含不允许的控制字符。')
    }
    const baseRaw = input.base?.trim()
    if (baseRaw !== undefined && baseRaw.length > 0 && !isSafeBranchName(baseRaw)) {
      throw validationFieldError('base', 'base 分支名不合法或不受支持。', { reason: 'invalid_branch' })
    }
    const headRaw = input.head?.trim()
    if (headRaw !== undefined && headRaw.length > 0 && !isSafeBranchName(headRaw)) {
      throw validationFieldError('head', 'head 分支名不合法或不受支持。', { reason: 'invalid_branch' })
    }
    const remoteNameRaw = input.remoteName?.trim()
    if (remoteNameRaw !== undefined && remoteNameRaw.length > 0 && !isSafeRemoteName(remoteNameRaw)) {
      throw validationFieldError('remoteName', 'remoteName 不合法。', { reason: 'invalid_remote_name' })
    }

    const project = this.requireProject(input.projectId)
    if (input.conversationId) {
      requireStudioConversationRow(this.db, input.conversationId)
      const member = this.db
        .prepare(
          'SELECT 1 AS ok FROM work_conversation_members WHERE work_conversation_id = ? AND project_id = ?',
        )
        .get(input.conversationId, project.id) as { ok: number } | undefined
      if (!member) {
        throw new ApiError(
          422,
          'TARGET_SCOPE_MISMATCH',
          `项目 ${project.id} 不在会话 ${input.conversationId} 的范围内，不能代为创建 PR/MR。`,
          `Project ${project.id} is outside conversation ${input.conversationId}; refusing to create a PR/MR for it.`,
          { conversationId: input.conversationId, projectId: project.id },
        )
      }
    }

    const remotes = await this.readRemotes(project.path)
    let remote: ForgeRemoteInfo | undefined
    if (remoteNameRaw) {
      remote = remotes.find((entry) => entry.name === remoteNameRaw)
      if (!remote) {
        throw validationFieldError('remoteName', `未找到名为 ${remoteNameRaw} 的 git remote。`, {
          availableRemotes: remotes.map((entry) => entry.name),
        })
      }
    } else {
      remote = remotes.find((entry) => entry.name === 'origin') ?? remotes[0]
    }
    if (!remote) {
      throw new ApiError(
        409,
        'ACTION_NOT_READY',
        '项目没有配置 git remote，无法创建 PR/MR；不会自动 push。',
        'The project has no git remote configured; cannot create a PR/MR and will not push automatically.',
        { projectId: project.id, reason: 'no_remote' },
      )
    }
    const providerRaw = remote.provider
    if (providerRaw !== 'github' && providerRaw !== 'gitlab') {
      throw new ApiError(
        409,
        'ACTION_NOT_AVAILABLE',
        `仅支持 GitHub / GitLab 远端，当前远端 ${remote.name} 类型为 ${forgeProviderLabel(providerRaw)}。`,
        `Only GitHub / GitLab remotes are supported; remote ${remote.name} is ${forgeProviderLabel(providerRaw)}.`,
        { projectId: project.id, remoteName: remote.name, provider: providerRaw, reason: 'unsupported_provider' },
      )
    }
    const provider: ForgeProvider = providerRaw
    if (!remote.host || !remote.path) {
      throw new ApiError(
        409,
        'ACTION_NOT_READY',
        '远端 URL 无法安全解析为主机与仓库路径，已拒绝创建。',
        'The remote URL could not be safely parsed into host/repository; refusing to create.',
        { projectId: project.id, remoteName: remote.name, reason: 'unsupported_provider' },
      )
    }
    const host = remote.host
    const repoPath = remote.path

    let head = headRaw && headRaw.length > 0 ? headRaw : null
    if (!head) {
      const current = await this.readCurrentBranch(project.path)
      if (!current) {
        throw validationFieldError(
          'head',
          '当前仓库处于 detached HEAD 或无法读取分支名，请显式提供 head 分支。',
          { reason: 'head_required' },
        )
      }
      head = current
    }
    const base = baseRaw && baseRaw.length > 0 ? baseRaw : undefined
    if (base && base === head) {
      throw validationFieldError('head', 'head 分支不能与 base 分支相同。', { reason: 'head_equals_base' })
    }
    const draft = input.draft === true
    const cli = forgeCliForProvider(provider)
    const authority = `${host}${remote.port !== null && (remote.scheme === 'http' || remote.scheme === 'https') ? `:${remote.port}` : ''}`
    const ghRepoTarget = `${authority}/${repoPath}`
    const webTarget = `${remote.scheme === 'http' ? 'http' : 'https'}://${authority}/${repoPath}`
    const args =
      provider === 'github'
        ? [
            'pr',
            'create',
            '--repo',
            ghRepoTarget,
            '--title',
            title,
            '--body-file',
            '-',
            // Always pass --head so gh never prompts to push/fork the branch.
            '--head',
            head,
            ...(base ? ['--base', base] : []),
            ...(draft ? ['--draft'] : []),
          ]
        : [
            'mr',
            'create',
            '--repo',
            webTarget,
            '--title',
            title,
            // Body travels via stdin, never through a shell or argv.
            '--description-file',
            '-',
            '--source-branch',
            head,
            ...(base ? ['--target-branch', base] : []),
            ...(draft ? ['--draft'] : []),
            '--yes',
            '--no-editor',
            // Explicitly disable glab's push-on-create behaviour.
            '--push=false',
          ]
    const action = `创建 ${forgeProviderLabel(provider)} ${provider === 'github' ? 'PR' : 'MR'}`
    const result = await this.runCli(cli, args, {
      cwd: project.path,
      stdin: body,
      timeoutMs: this.timeouts().create,
    })
    if (result.timedOut || result.spawnErrorCode || result.exitCode !== 0) {
      throw this.cliError(cli, provider, result, classifyForgeFailure(result), action)
    }
    const url =
      extractForgeUrl(result.stdout, provider, host) ??
      extractForgeUrl(result.stderr, provider, host)
    const outputSnippet =
      sanitizeForgeText(result.stdout || result.stderr, FORGE_LIMITS.outputSnippet) || null
    return {
      created: true,
      provider,
      cli,
      url,
      title,
      base: base ?? null,
      head,
      draft,
      remoteName: remote.name,
      repository: `${host}/${repoPath}`,
      outputSnippet,
      warning: url
        ? null
        : 'CLI 已成功退出，但未在输出中找到 PR/MR 链接，请到远端确认创建结果。',
      createdAt: nowIso(),
    }
  }

  // ----- read-only checks --------------------------------------------------

  private emptyChecks(input: {
    provider: ForgeProvider | null
    cli: ForgeCli | null
    reason: ForgeFailureReason | 'ok' | null
    error: string | null
    state?: ForgeChecksState
    target?: { branch: string | null; url: string | null; repository: string | null }
    outputSnippet?: string | null
    available?: boolean
    checks?: ForgeCheckItem[]
    summary?: ForgeChecksResult['summary']
  }): ForgeChecksResult {
    return {
      provider: input.provider,
      cli: input.cli,
      available: input.available ?? false,
      state: input.state ?? 'unknown',
      reason: input.reason,
      error: input.error,
      checks: input.checks ?? [],
      summary:
        input.summary ?? { total: 0, passed: 0, failed: 0, pending: 0, skipped: 0 },
      target: input.target ?? { branch: null, url: null, repository: null },
      outputSnippet: input.outputSnippet ?? null,
      checkedAt: nowIso(),
    }
  }

  private summarizeChecks(checks: ForgeCheckItem[]): {
    state: ForgeChecksState
    summary: ForgeChecksResult['summary']
  } {
    let passed = 0
    let failed = 0
    let pending = 0
    let skipped = 0
    for (const check of checks) {
      if (check.state === 'pass') passed += 1
      else if (check.state === 'fail' || check.state === 'cancel') failed += 1
      else if (check.state === 'skipping') skipped += 1
      else pending += 1
    }
    const total = checks.length
    const state: ForgeChecksState =
      total === 0 ? 'none' : failed > 0 ? 'fail' : pending > 0 ? 'pending' : 'pass'
    return { state, summary: { total, passed, failed, pending, skipped } }
  }

  private mapGithubChecks(items: unknown[]): ForgeCheckItem[] {
    const checks: ForgeCheckItem[] = []
    for (const item of items) {
      const record = asRecord(item)
      if (!record) continue
      const rawBucket =
        typeof record.bucket === 'string'
          ? record.bucket
          : typeof record.state === 'string'
            ? record.state
            : ''
      const state = this.normalizeGithubBucket(rawBucket)
      const name =
        sanitizeForgeLine(typeof record.name === 'string' ? record.name : '', FORGE_LIMITS.checkName) ||
        'check'
      const description =
        sanitizeForgeText(
          typeof record.description === 'string' ? record.description : '',
          FORGE_LIMITS.checkDescription,
        ) || null
      const link = safeHttpUrl(record.link)
      const workflow =
        sanitizeForgeLine(typeof record.workflow === 'string' ? record.workflow : '', 120) || null
      checks.push({ name, state, description, link, workflow })
      if (checks.length >= 200) break
    }
    return checks
  }

  private normalizeGithubBucket(raw: string): string {
    const value = raw.trim().toLowerCase()
    if (value === 'pass' || value === 'fail' || value === 'pending' || value === 'skipping' || value === 'cancel') {
      return value
    }
    if (value === 'success' || value === 'neutral') return 'pass'
    if (value === 'failure' || value === 'error' || value === 'timed_out' || value === 'action_required') {
      return 'fail'
    }
    if (value === 'cancelled' || value === 'canceled') return 'cancel'
    if (value === 'skipped' || value === 'stale') return 'skipping'
    return 'pending'
  }

  private mapGitlabJob(rawStatus: string, allowFailure: boolean): string {
    const status = rawStatus.trim().toLowerCase()
    if (status === 'success') return 'pass'
    if (status === 'failed') return allowFailure ? 'skipping' : 'fail'
    if (status === 'canceled' || status === 'cancelled') return 'cancel'
    if (status === 'skipped') return 'skipping'
    return 'pending'
  }

  private gitlabPipelineState(status: string): ForgeChecksState {
    switch (status.trim().toLowerCase()) {
      case 'success':
        return 'pass'
      case 'failed':
      case 'canceled':
      case 'cancelled':
        return 'fail'
      case 'skipped':
        return 'none'
      case 'running':
      case 'pending':
      case 'created':
      case 'waiting_for_resource':
      case 'preparing':
      case 'scheduled':
      case 'manual':
        return 'pending'
      default:
        return 'unknown'
    }
  }

  private async runGitlabChecks(input: {
    cwd?: string
    branch: string | null
    webTarget: string
    mergeUrl: string | null
    repository: string | null
    projectId: string | null
  }): Promise<ForgeChecksResult> {
    const timeoutMs = this.timeouts().checks
    let branch = input.branch
    if (!branch && input.mergeUrl) {
      const view = await this.runCli('glab', ['mr', 'view', input.mergeUrl, '--output', 'json'], {
        ...(input.cwd ? { cwd: input.cwd } : {}),
        timeoutMs,
      })
      if (view.timedOut || view.spawnErrorCode || view.exitCode !== 0) {
        const reason = classifyForgeFailure(view)
        const { message } = this.cliFailureDetails('glab', 'gitlab', view, reason, '读取 Merge Request')
        return this.emptyChecks({
          provider: 'gitlab',
          cli: 'glab',
          reason,
          error: message,
          target: { branch: null, url: input.mergeUrl, repository: input.repository },
          outputSnippet: sanitizeForgeText(view.stdout, FORGE_LIMITS.outputSnippet) || null,
        })
      }
      try {
        const record = asRecord(parseJsonLoose(view.stdout))
        const rawSource =
          typeof record?.source_branch === 'string'
            ? record.source_branch
            : typeof record?.sourceBranch === 'string'
              ? record.sourceBranch
              : ''
        if (!isSafeBranchName(rawSource)) {
          return this.emptyChecks({
            provider: 'gitlab',
            cli: 'glab',
            reason: 'bad_output',
            error: 'glab 返回的 Merge Request 源分支名不合法或缺失。',
            target: { branch: null, url: input.mergeUrl, repository: input.repository },
          })
        }
        branch = rawSource
      } catch {
        return this.emptyChecks({
          provider: 'gitlab',
          cli: 'glab',
          reason: 'bad_output',
          error: 'glab 返回了无法解析的 Merge Request 数据。',
          target: { branch: null, url: input.mergeUrl, repository: input.repository },
          outputSnippet: sanitizeForgeText(view.stdout, FORGE_LIMITS.outputSnippet) || null,
        })
      }
    }
    if (!branch) {
      return this.emptyChecks({
        provider: 'gitlab',
        cli: 'glab',
        reason: 'no_branch',
        error: '当前仓库处于 detached HEAD 或无法读取分支名；请提供 MR URL 或先切到分支。',
        target: { branch: null, url: input.mergeUrl, repository: input.repository },
      })
    }
    const target = { branch, url: input.mergeUrl, repository: input.repository }
    const result = await this.runCli(
      'glab',
      ['ci', 'status', '--output', 'json', '--branch', branch, '--repo', input.webTarget],
      { ...(input.cwd ? { cwd: input.cwd } : {}), timeoutMs },
    )
    if (result.timedOut || result.spawnErrorCode || result.exitCode !== 0) {
      const reason = classifyForgeFailure(result)
      const { message } = this.cliFailureDetails('glab', 'gitlab', result, reason, '查询 Checks')
      return this.emptyChecks({
        provider: 'gitlab',
        cli: 'glab',
        reason,
        error: message,
        target,
        outputSnippet: sanitizeForgeText(result.stdout, FORGE_LIMITS.outputSnippet) || null,
      })
    }
    let decoded: unknown
    try {
      decoded = parseJsonLoose(result.stdout)
    } catch {
      return this.emptyChecks({
        provider: 'gitlab',
        cli: 'glab',
        reason: 'bad_output',
        error: 'glab ci status 返回了无法解析的数据。',
        target,
        outputSnippet: sanitizeForgeText(result.stdout, FORGE_LIMITS.outputSnippet) || null,
      })
    }
    let jobsRaw: unknown[] = []
    let pipelineStatus = ''
    if (Array.isArray(decoded)) {
      jobsRaw = decoded
    } else {
      const record = asRecord(decoded)
      if (!record) {
        return this.emptyChecks({
          provider: 'gitlab',
          cli: 'glab',
          reason: 'bad_output',
          error: 'glab ci status 返回了无法解析的数据。',
          target,
          outputSnippet: sanitizeForgeText(result.stdout, FORGE_LIMITS.outputSnippet) || null,
        })
      }
      if (typeof record.error === 'string' && record.error.trim()) {
        return this.emptyChecks({
          provider: 'gitlab',
          cli: 'glab',
          reason: 'cli_failed',
          error: `glab ci status 返回错误：${sanitizeForgeText(record.error, FORGE_LIMITS.errorSnippet)}`,
          target,
          outputSnippet: sanitizeForgeText(result.stdout, FORGE_LIMITS.outputSnippet) || null,
        })
      }
      if (Array.isArray(record.jobs)) jobsRaw = record.jobs
      const pipeline = asRecord(record.pipeline)
      if (pipeline && typeof pipeline.status === 'string') pipelineStatus = pipeline.status
    }
    const checks: ForgeCheckItem[] = []
    for (const item of jobsRaw) {
      const record = asRecord(item)
      if (!record) continue
      const name =
        sanitizeForgeLine(typeof record.name === 'string' ? record.name : '', FORGE_LIMITS.checkName) ||
        'job'
      const state = this.mapGitlabJob(
        typeof record.status === 'string' ? record.status : '',
        record.allow_failure === true,
      )
      const description =
        sanitizeForgeText(
          typeof record.stage === 'string' ? record.stage : typeof record.status === 'string' ? record.status : '',
          FORGE_LIMITS.checkDescription,
        ) || null
      const link = safeHttpUrl(record.web_url ?? record.webUrl ?? record.url)
      const workflow =
        sanitizeForgeLine(typeof record.stage === 'string' ? record.stage : '', 120) || null
      checks.push({ name, state, description, link, workflow })
      if (checks.length >= 200) break
    }
    if (checks.length === 0) {
      const pipelineState = pipelineStatus ? this.gitlabPipelineState(pipelineStatus) : 'none'
      return this.emptyChecks({
        provider: 'gitlab',
        cli: 'glab',
        available: true,
        state: pipelineState,
        reason: 'ok',
        error: null,
        target,
        outputSnippet: sanitizeForgeText(result.stdout, FORGE_LIMITS.outputSnippet) || null,
      })
    }
    const { state, summary } = this.summarizeChecks(checks)
    return this.emptyChecks({
      provider: 'gitlab',
      cli: 'glab',
      available: true,
      state,
      reason: 'ok',
      error: null,
      target,
      checks,
      summary,
      outputSnippet: sanitizeForgeText(result.stdout, FORGE_LIMITS.outputSnippet) || null,
    })
  }

  async checks(input: { projectId?: string; url?: string }): Promise<ForgeChecksResult> {
    const project = input.projectId ? this.requireProject(input.projectId) : null
    let webRef: ForgeUrlRef | null = null
    if (input.url !== undefined) {
      const parsed = parseForgeMergeUrl(input.url)
      if (!parsed.ok) throw validationFieldError('url', parsed.error)
      webRef = parsed.ref
    }
    if (!project && !webRef) {
      throw validationFieldError('url', '需要提供 projectId 或 PR/MR URL。')
    }
    const cwd = project?.path
    if (webRef) {
      const provider = webRef.provider
      const cli = forgeCliForProvider(provider)
      const authority = `${webRef.host}${webRef.port !== null ? `:${webRef.port}` : ''}`
      const webTarget = `${webRef.protocol}//${authority}/${webRef.repository}`
      const target = { branch: null as string | null, url: webRef.url, repository: webRef.repository }
      if (provider === 'github') {
        const result = await this.runCli(
          'gh',
          ['pr', 'checks', webRef.url, '--json', GH_CHECKS_FIELDS],
          { ...(cwd ? { cwd } : {}), timeoutMs: this.timeouts().checks },
        )
        return this.finishGithubChecks(result, target)
      }
      return this.runGitlabChecks({
        cwd,
        branch: null,
        webTarget,
        mergeUrl: webRef.url,
        repository: webRef.repository,
        projectId: project?.id ?? null,
      })
    }
    // project-backed query (project is guaranteed by the check above)
    const activeProject = project as ProjectRow
    const remotes = await this.readRemotes(activeProject.path)
    const remote = remotes.find((entry) => entry.name === 'origin') ?? remotes[0] ?? null
    if (!remote) {
      return this.emptyChecks({
        provider: null,
        cli: null,
        reason: 'no_remote',
        error: '项目没有配置 git remote，无法查询 PR checks。',
      })
    }
    const providerRaw = remote.provider
    if (providerRaw !== 'github' && providerRaw !== 'gitlab') {
      return this.emptyChecks({
        provider: null,
        cli: null,
        reason: 'unsupported_provider',
        error: `仅支持 GitHub / GitLab 远端，当前远端类型为 ${forgeProviderLabel(providerRaw)}。`,
        target: { branch: null, url: null, repository: null },
      })
    }
    const provider: ForgeProvider = providerRaw
    if (!remote.host || !remote.path) {
      return this.emptyChecks({
        provider,
        cli: forgeCliForProvider(provider),
        reason: 'unsupported_provider',
        error: '远端 URL 无法安全解析为主机与仓库路径。',
      })
    }
    const host = remote.host
    const authority = `${host}${remote.port !== null && (remote.scheme === 'http' || remote.scheme === 'https') ? `:${remote.port}` : ''}`
    const repository = `${host}/${remote.path}`
    const ghRepoTarget = `${authority}/${remote.path}`
    const webTarget = `${remote.scheme === 'http' ? 'http' : 'https'}://${authority}/${remote.path}`
    const cli = forgeCliForProvider(provider)
    const branch = await this.readCurrentBranch(activeProject.path)
    if (!branch) {
      return this.emptyChecks({
        provider,
        cli,
        reason: 'no_branch',
        error: '当前仓库处于 detached HEAD 或无法读取分支名；请提供 PR/MR URL 或先切到分支。',
        target: { branch: null, url: null, repository },
      })
    }
    const target = { branch, url: null as string | null, repository }
    if (provider === 'github') {
      const result = await this.runCli(
        'gh',
        ['pr', 'checks', branch, '--repo', ghRepoTarget, '--json', GH_CHECKS_FIELDS],
        { cwd: activeProject.path, timeoutMs: this.timeouts().checks },
      )
      return this.finishGithubChecks(result, target)
    }
    return this.runGitlabChecks({
      cwd: activeProject.path,
      branch,
      webTarget,
      mergeUrl: null,
      repository,
      projectId: activeProject.id,
    })
  }

  private finishGithubChecks(
    result: ForgeRunResult,
    target: { branch: string | null; url: string | null; repository: string | null },
  ): ForgeChecksResult {
    const outputSnippet = sanitizeForgeText(result.stdout, FORGE_LIMITS.outputSnippet) || null
    const fail = (reason: ForgeFailureReason, message: string, snippet: string | null = outputSnippet) =>
      this.emptyChecks({
        provider: 'github',
        cli: 'gh',
        reason,
        error: message,
        target,
        outputSnippet: snippet,
      })
    if (result.timedOut || result.spawnErrorCode) {
      const reason = classifyForgeFailure(result)
      const { message } = this.cliFailureDetails('gh', 'github', result, reason, '查询 Checks')
      return fail(reason, message)
    }
    let decoded: unknown = null
    let parsedJson = false
    try {
      decoded = parseJsonLoose(result.stdout)
      parsedJson = Array.isArray(decoded)
    } catch {
      parsedJson = false
    }
    if (parsedJson && Array.isArray(decoded)) {
      const checks = this.mapGithubChecks(decoded)
      const { state, summary } = this.summarizeChecks(checks)
      return this.emptyChecks({
        provider: 'github',
        cli: 'gh',
        available: true,
        state,
        reason: 'ok',
        error: null,
        target,
        checks,
        summary,
        outputSnippet,
      })
    }
    // gh pr checks exits 8 for pending and 1 for failing checks, but only when
    // JSON was printed. Without JSON the exit is a real failure.
    if (result.exitCode === 0) {
      const { message } = this.cliFailureDetails(
        'gh',
        'github',
        { ...result, exitCode: 0 },
        'bad_output',
        '查询 Checks',
      )
      return fail('bad_output', message)
    }
    const reason = classifyForgeFailure(result)
    const { message } = this.cliFailureDetails('gh', 'github', result, reason, '查询 Checks')
    const stderrSnippet = sanitizeForgeText(result.stderr || result.stdout, FORGE_LIMITS.outputSnippet) || null
    return fail(reason, message, stderrSnippet)
  }
}
