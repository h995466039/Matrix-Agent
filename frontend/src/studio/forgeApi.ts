/* Matrix Studio Forge integration API client (GitHub `gh` / GitLab `glab`).
 * Read-only helpers live here; write creation always requires explicit confirm. */
import { P2ApiError, newIdempotencyKey, request } from '../features/studio/p2/p2Api'
import { validateIssueUrl } from './views/handoffModel'

export type ForgeCli = 'gh' | 'glab'
export type ForgeProvider = 'github' | 'gitlab'

export interface ForgeCliInfo {
  available: boolean
  version: string | null
  error: string | null
}

export interface ForgeRemoteInfo {
  name: string
  url: string | null
  host: string | null
  path: string | null
  port: number | null
  provider: string
  scheme: string
}

export interface ForgeStatus {
  projectId: string | null
  provider: string | null
  providerLabel: string
  remote: ForgeRemoteInfo | null
  remotes: ForgeRemoteInfo[]
  clis: { gh: ForgeCliInfo; glab: ForgeCliInfo }
  cli: ForgeCli | null
  available: boolean
  supportedProviders: ForgeProvider[]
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

export interface ForgeChecks {
  provider: ForgeProvider | null
  cli: ForgeCli | null
  available: boolean
  state: ForgeChecksState
  reason: string | null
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
  confirm: true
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

export const FORGE_TITLE_MAX = 256
export const FORGE_BODY_MAX = 20_000
export const FORGE_BRANCH_MAX = 200

export function forgeErrorText(error: unknown): string {
  if (error instanceof P2ApiError) {
    const head = `HTTP ${error.status} · ${error.code}`
    const human = error.message || error.messageEn || ''
    return human ? `${head} · ${human}` : head
  }
  if (error instanceof Error) return error.message || error.name
  return '请求失败'
}

export function getForgeStatus(projectId?: string): Promise<ForgeStatus> {
  const params = new URLSearchParams()
  if (projectId) params.set('projectId', projectId)
  const suffix = params.toString()
  return request<ForgeStatus>(`/studio/forge/status${suffix ? `?${suffix}` : ''}`)
}

export function readForgeIssue(input: { url: string; projectId?: string }): Promise<ForgeIssue> {
  return request<ForgeIssue>('/studio/forge/issues/read', {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

export function createForgePr(
  input: ForgePrCreateInput,
  idempotencyKey?: string,
): Promise<ForgePrCreateResult> {
  return request<ForgePrCreateResult>('/studio/forge/pr/create', {
    method: 'POST',
    headers: {
      'Idempotency-Key': idempotencyKey || newIdempotencyKey('forge-pr'),
    },
    body: JSON.stringify(input),
  })
}

export function getForgeChecks(input: { projectId?: string; url?: string }): Promise<ForgeChecks> {
  return request<ForgeChecks>('/studio/forge/checks', {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

export interface ForgeIssueLinkCheck {
  ok: boolean
  /** Canonical credential-free URL when ok. */
  url: string | null
  provider: ForgeProvider | null
  error: string | null
}

function forgeProviderForHost(host: string): ForgeProvider | null {
  const labels = host.toLowerCase().split('.')
  if (host === 'github.com' || labels.includes('github')) return 'github'
  if (host === 'gitlab.com' || labels.includes('gitlab')) return 'gitlab'
  return null
}

function isRepoPathSegment(segment: string): boolean {
  return segment.length > 0 && segment !== '-' && segment !== '.' && segment !== '..' && !segment.endsWith('.git')
}

/**
 * Validate a GitHub/GitLab Issue link for the "读取 Issue" button. Only absolute
 * http/https URLs without embedded credentials are accepted.
 */
export function inspectForgeIssueLink(raw: string): ForgeIssueLinkCheck {
  const base = validateIssueUrl(raw)
  if (!base.ok) {
    return { ok: false, url: null, provider: null, error: base.error ?? '链接无效。' }
  }
  if (!base.url) {
    return { ok: false, url: null, provider: null, error: '请先填写 GitHub / GitLab Issue 链接。' }
  }
  let parsed: URL
  try {
    parsed = new URL(base.url)
  } catch {
    return { ok: false, url: null, provider: null, error: '链接格式无效。' }
  }
  if (parsed.username || parsed.password) {
    return { ok: false, url: null, provider: null, error: '链接不能包含内嵌用户名或凭据。' }
  }
  const host = parsed.hostname.toLowerCase()
  const provider = forgeProviderForHost(host)
  if (!provider) {
    return { ok: false, url: null, provider: null, error: '仅支持 GitHub / GitLab 的 Issue 链接。' }
  }
  const segments = parsed.pathname.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean)
  let repository: string
  let number: string
  if (provider === 'github') {
    if (
      segments.length !== 4 ||
      segments[2] !== 'issues' ||
      !isRepoPathSegment(segments[0] ?? '') ||
      !isRepoPathSegment(segments[1] ?? '')
    ) {
      return {
        ok: false,
        url: null,
        provider,
        error: 'GitHub Issue 链接应形如 https://github.com/<owner>/<repo>/issues/<number>。',
      }
    }
    repository = `${segments[0]}/${segments[1]}`
    number = segments[3] ?? ''
  } else {
    if (
      segments.length < 4 ||
      segments[segments.length - 2] !== 'issues' ||
      segments[segments.length - 3] !== '-'
    ) {
      return {
        ok: false,
        url: null,
        provider,
        error: 'GitLab Issue 链接应形如 https://gitlab.com/<group>/<project>/-/issues/<number>。',
      }
    }
    const repoParts = segments.slice(0, -3)
    if (repoParts.length === 0 || repoParts.some((segment) => !isRepoPathSegment(segment))) {
      return { ok: false, url: null, provider, error: 'GitLab Issue 链接的仓库路径不合法。' }
    }
    repository = repoParts.join('/')
    number = segments[segments.length - 1] ?? ''
  }
  if (!/^[1-9][0-9]{0,9}$/.test(number)) {
    return { ok: false, url: null, provider, error: 'Issue 编号不合法。' }
  }
  const authority = `${host}${parsed.port ? `:${parsed.port}` : ''}`
  const suffix = provider === 'github' ? `issues/${number}` : `-/issues/${number}`
  return {
    ok: true,
    url: `${parsed.protocol}//${authority}/${repository}/${suffix}`,
    provider,
    error: null,
  }
}

/** Client-side mirror of the backend branch validation for inline feedback. */
export function validateForgeBranchInput(raw: string): string | null {
  const value = raw.trim()
  if (!value) return null
  if (value.length > FORGE_BRANCH_MAX) return `分支名过长（最多 ${FORGE_BRANCH_MAX} 个字符）。`
  if (value === '@' || value.startsWith('/') || value.endsWith('/')) return '分支名不能以 / 开头或结尾。'
  if (value.includes('..') || value.includes('//') || value.includes('@{') || value.includes('\\')) {
    return '分支名包含不合法的片段（..、//、@{ 或反斜杠）。'
  }
  if (!/^[A-Za-z0-9._/-]+$/.test(value)) return '分支名只能包含字母、数字、点、下划线、斜杠和连字符。'
  if (value.endsWith('.') || value.endsWith('.lock')) return '分支名不能以 . 或 .lock 结尾。'
  for (const segment of value.split('/')) {
    if (!segment || segment === '.' || segment === '..') return '分支名片段不合法。'
    if (segment.startsWith('.') || segment.startsWith('-')) return '分支名片段不能以 . 或 - 开头。'
    if (segment.endsWith('.') || segment.endsWith('.lock')) return '分支名片段不能以 . 或 .lock 结尾。'
  }
  return null
}

export function safeForgeRemoteName(raw: string | null | undefined): string | null {
  const value = (raw ?? '').trim()
  if (!value || value.length > 64) return null
  if (value === '.' || value === '..') return null
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) ? value : null
}

/** Derive editable PR/MR title/body from the locally generated handoff Markdown. */
export function buildForgePrDraft(
  markdown: string,
  fallbackTitle: string,
): { title: string; body: string } {
  const source = markdown ?? ''
  const headingLine =
    source
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => /^#\s+/.test(line)) ?? ''
  const heading = headingLine.replace(/^#\s+/, '').trim()
  const simplified = heading
    .replace(/^交接包：\s*/, '')
    .replace(/\s*·\s*交付\s*v\d+\s*$/, '')
    .trim()
  let title = (simplified || heading || fallbackTitle || '交付变更')
    .replace(/\s+/g, ' ')
    .trim()
  if (title.length > FORGE_TITLE_MAX) title = title.slice(0, FORGE_TITLE_MAX).trimEnd()
  const trimmedBody = source.trim()
  let body = trimmedBody
  if (body.length > FORGE_BODY_MAX) {
    const suffix = '\n\n…（内容过长已截断，完整交接见 Markdown）'
    body = `${trimmedBody.slice(0, Math.max(0, FORGE_BODY_MAX - suffix.length)).trimEnd()}${suffix}`
  }
  return { title, body }
}

export function forgeIssueStateLabel(state: string): string {
  switch (state.toLowerCase()) {
    case 'open':
    case 'opened':
      return '打开'
    case 'closed':
      return '已关闭'
    case 'merged':
      return '已合并'
    case 'locked':
      return '已锁定'
    default:
      return state || '未知'
  }
}

export function forgeCheckStateLabel(state: string): string {
  switch (state) {
    case 'pass':
      return '通过'
    case 'fail':
    case 'cancel':
      return '失败'
    case 'pending':
      return '等待中'
    case 'skipping':
      return '跳过'
    case 'none':
      return '无 Checks'
    default:
      return '不可用'
  }
}

export function forgeCheckStateTone(state: string): 'ok' | 'error' | 'warn' | 'idle' | 'info' {
  switch (state) {
    case 'pass':
      return 'ok'
    case 'fail':
    case 'cancel':
      return 'error'
    case 'pending':
      return 'warn'
    case 'skipping':
    case 'none':
      return 'idle'
    default:
      return 'idle'
  }
}

export function forgeChecksStateLabel(state: ForgeChecksState): string {
  switch (state) {
    case 'pass':
      return '全部通过'
    case 'fail':
      return '存在失败'
    case 'pending':
      return '等待中'
    case 'none':
      return '无 Checks'
    default:
      return '不可用 / 未知'
  }
}

export function forgeChecksStateTone(state: ForgeChecksState): 'ok' | 'error' | 'warn' | 'idle' {
  switch (state) {
    case 'pass':
      return 'ok'
    case 'fail':
      return 'error'
    case 'pending':
      return 'warn'
    default:
      return 'idle'
  }
}
