/**
 * Pure handoff model + Markdown generator for the Review view's
 * "交接 PR / 发布下一步" card. No runtime imports so Node unit tests can load
 * this file directly; every value comes from existing delivery evidence,
 * conversation projections, project metadata or a locally stored URL.
 */

import type {
  ConversationProjection,
  DeliveryRevision,
  V5DeliveryStepEvidence,
} from '../../types'

export interface HandoffProjectLike {
  id: string
  code?: string | null
  name?: string | null
  nameEn?: string | null
  path?: string | null
  branch?: string | null
}

export type HandoffCommitSource = 'delivery' | 'attempt'

export interface HandoffFileEntry {
  path: string
  status: string
  additions: number
  deletions: number
}

export interface HandoffTestEntry {
  passed: number
  failed: number
  total: number
  summary: string
}

export interface HandoffStepEntry {
  stepId: string
  title: string
  description: string
  access: string
  acceptanceState: string
  acceptanceNote: string
  attemptId: string | null
  attemptNo: number | null
  harness: string | null
  outcome: string | null
  worktree: string | null
  baseCommit: string | null
  commit: string | null
  commitSource: HandoffCommitSource | null
  attemptBranch: string | null
  files: HandoffFileEntry[]
  fileCount: number
  additions: number
  deletions: number
  tests: HandoffTestEntry[]
  testPassed: number
  testFailed: number
  testTotal: number
}

export interface HandoffProjectEntry {
  projectId: string
  code: string
  name: string
  repoName: string
  path: string | null
  projectBranch: string | null
  remote: HandoffProjectRemote | null
  remoteInspected: boolean
  steps: HandoffStepEntry[]
  fileCount: number
  additions: number
  deletions: number
}

export type HandoffRemoteProvider = 'github' | 'gitlab' | 'gitea' | 'other'
export type HandoffRemoteScheme = 'https' | 'http' | 'ssh' | 'scp' | 'git' | 'local' | 'other'

export interface HandoffRemoteInfoInput {
  name?: string | null
  url?: string | null
  host?: string | null
  path?: string | null
  port?: number | null
  provider?: string | null
  scheme?: string | null
}

export interface HandoffRemoteContext {
  remote?: HandoffRemoteInfoInput | null
  branch?: string | null
  localBranch?: string | null
  detached?: boolean
  head?: string | null
  upstream?: string | null
  hasUpstream?: boolean
  ahead?: number | null
  behind?: number | null
  hasRemote?: boolean
}

export interface HandoffProjectRemote {
  name: string
  url: string | null
  host: string | null
  path: string | null
  port: number | null
  provider: HandoffRemoteProvider
  scheme: HandoffRemoteScheme
  branch: string | null
  head: string | null
  upstream: string | null
  ahead: number | null
  behind: number | null
  compareBase: string | null
  compareUrl: string | null
  newPrUrl: string | null
}

export interface HandoffCheck {
  name: string
  passed: boolean
  detail: string
}

export interface HandoffVerification {
  passed: number
  failed: number
  checks: HandoffCheck[]
}

export interface HandoffGate {
  enabled: boolean
  blockers: string[]
  reportSeq: number | null
  actionId: string | null
}

export interface HandoffJoint {
  required: boolean
  requiredReason: string
  state: string
  summary: string | null
  latestAttempt: number | null
  checks: HandoffCheck[]
}

export interface HandoffDecisionEntry {
  id: string
  action: string
  actor: string
  reason: string
  reportSeq: number | null
  revisionDigest: string
  createdAt: string
  stepId: string | null
}

export interface HandoffContractEntry {
  id: string
  topic: string
  fromProjectCode: string
  toProjectCode: string
  state: string
  version: number
}

export interface HandoffModel {
  conversationId: string
  conversationCode: string | null
  conversationTitle: string
  deliveryId: string
  deliveryRevision: number
  deliveryState: string
  deliveryDigest: string
  deliveryCreatedAt: string
  deliveryDecidedAt: string | null
  deliveryDecidedBy: string | null
  deliveryAcceptedAt: string | null
  reportSeq: number | null
  planVersion: number | null
  planSummary: string | null
  goal: string | null
  projects: HandoffProjectEntry[]
  fileCount: number
  additions: number
  deletions: number
  verification: HandoffVerification | null
  gate: HandoffGate
  joint: HandoffJoint | null
  decisions: HandoffDecisionEntry[]
  contracts: HandoffContractEntry[]
  issueUrl: string | null
}

// ------------------------------------------------------------------ helpers

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function trimText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function toNumber(value: unknown, fallback = 0): number {
  const num = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(num) ? num : fallback
}

function nonNegative(value: unknown): number {
  return Math.max(0, toNumber(value, 0))
}

export function handoffShortId(value: string | null | undefined, length = 8): string {
  if (!value) return '—'
  const trimmed = String(value)
  return trimmed.length <= length ? trimmed : trimmed.slice(0, length)
}

function repoBasename(path: string | null | undefined): string {
  const cleaned = (path ?? '').replace(/[\\/]+$/, '')
  if (!cleaned) return ''
  const parts = cleaned.split(/[\\/]/)
  return parts[parts.length - 1] ?? ''
}

function formatHandoffTime(value: string | null | undefined): string {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}

export function handoffDeliveryStateLabel(state: string | null | undefined): string {
  switch (state) {
    case 'draft':
      return '草稿'
    case 'pending':
      return '待签收'
    case 'accepted':
      return '已签收'
    case 'rework_requested':
      return '已请求返工'
    case 'superseded':
      return '已被取代'
    default:
      return state || '无交付'
  }
}

export function handoffDecisionLabel(action: string | null | undefined): string {
  switch (action) {
    case 'accepted':
      return '签收交付'
    case 'rework':
      return '请求返工'
    case 'continue_revision':
      return '继续修订'
    default:
      return action || '决定'
  }
}

export function handoffAcceptanceLabel(state: string | null | undefined): string {
  switch (state) {
    case 'accepted':
      return '已验收'
    case 'passed':
      return '已通过'
    case 'pending':
    case 'not_started':
      return '待验证'
    case 'failed':
      return '未通过'
    case 'rejected':
    case 'rework':
      return '需返工'
    case 'partial':
      return '部分通过'
    case 'waived':
      return '已豁免'
    case 'blocked':
      return '受阻'
    default:
      return state || '待验证'
  }
}

export function handoffJointStateLabel(state: string | null | undefined): string {
  switch (state) {
    case 'not_run':
      return '未运行'
    case 'queued':
      return '排队中'
    case 'running':
      return '运行中'
    case 'passed':
      return '已通过'
    case 'failed':
      return '未通过'
    case 'interrupted':
      return '已中断'
    case 'unknown':
      return '未知'
    case 'unconfigured':
      return '未配置'
    case 'not_ready':
      return '未就绪'
    case 'stale':
      return '已过期'
    default:
      return state || '未运行'
  }
}

// ------------------------------------------------------------- local URL

export const HANDOFF_ISSUE_STORAGE_PREFIX = 'matrixrelay.studio.handoff.issue.'

export interface IssueUrlValidation {
  ok: boolean
  url: string | null
  error: string | null
}

export interface HandoffStorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

export function issueUrlStorageKey(deliveryId: string): string {
  return `${HANDOFF_ISSUE_STORAGE_PREFIX}${deliveryId}`
}

/** Only absolute http/https URLs are accepted; an empty value means "clear". */
export function validateIssueUrl(raw: string): IssueUrlValidation {
  const trimmed = (raw ?? '').trim()
  if (!trimmed) return { ok: true, url: null, error: null }
  if (trimmed.length > 2048) {
    return { ok: false, url: null, error: '链接过长（最多 2048 个字符）。' }
  }
  if (/\s/.test(trimmed)) {
    return { ok: false, url: null, error: '链接不能包含空格或换行。' }
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { ok: false, url: null, error: '请输入完整的 http/https 链接。' }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, url: null, error: '仅支持 http 或 https 链接。' }
  }
  if (!parsed.hostname) {
    return { ok: false, url: null, error: '链接缺少主机名。' }
  }
  return { ok: true, url: parsed.href, error: null }
}

function defaultStorage(): HandoffStorageLike | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null
    return window.localStorage
  } catch {
    return null
  }
}

export function loadSavedIssueUrl(
  deliveryId: string,
  storage?: HandoffStorageLike | null,
): string | null {
  if (!deliveryId) return null
  const store = storage === undefined ? defaultStorage() : storage
  if (!store) return null
  try {
    const raw = store.getItem(issueUrlStorageKey(deliveryId))
    if (!raw) return null
    const validation = validateIssueUrl(raw)
    return validation.ok ? validation.url : null
  } catch {
    return null
  }
}

export function saveIssueUrlForDelivery(
  deliveryId: string,
  raw: string,
  storage?: HandoffStorageLike | null,
): IssueUrlValidation {
  if (!deliveryId) {
    return { ok: false, url: null, error: '缺少交付 ID，链接未保存。' }
  }
  const validation = validateIssueUrl(raw)
  if (!validation.ok) return validation
  const store = storage === undefined ? defaultStorage() : storage
  if (!store) {
    return { ok: false, url: null, error: '当前环境不支持本地存储，链接未保存。' }
  }
  try {
    const key = issueUrlStorageKey(deliveryId)
    if (validation.url) store.setItem(key, validation.url)
    else store.removeItem(key)
    return validation
  } catch {
    return { ok: false, url: null, error: '无法写入本地存储，链接未保存。' }
  }
}

// ------------------------------------------------------------- model build

function parseFiles(value: unknown): HandoffFileEntry[] {
  if (!Array.isArray(value)) return []
  const files: HandoffFileEntry[] = []
  for (const entry of value) {
    const record = asRecord(entry)
    if (!record) continue
    const path = trimText(record.path)
    if (!path) continue
    files.push({
      path,
      status: trimText(record.status) || 'modified',
      additions: nonNegative(record.additions),
      deletions: nonNegative(record.deletions),
    })
  }
  return files
}

/**
 * Exact-attempt change item fallback: never borrows files or commits from a
 * different attempt in the same conversation.
 */
function changePayloadForAttempt(
  projection: ConversationProjection,
  attemptId: string | null,
): Record<string, unknown> | null {
  if (!attemptId) return null
  const items = projection.items ?? []
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]
    if (!item || item.kind !== 'change') continue
    const payload = asRecord(item.payload)
    if (!payload) continue
    const payloadAttemptId =
      trimText(payload.attemptId) ||
      (item.sourceType === 'attempt_change' ? trimText(item.sourceId) : '')
    if (payloadAttemptId !== attemptId) continue
    return payload
  }
  return null
}

function branchForAttempt(
  projection: ConversationProjection,
  attempt: ConversationProjection['attempts'][number] | null,
): string | null {
  if (!attempt) return null
  const bindings = projection.bindings ?? []
  const binding =
    (attempt.bindingId ? bindings.find((entry) => entry.id === attempt.bindingId) : undefined) ??
    bindings.find(
      (entry) => entry.projectId === attempt.projectId && entry.lastAttemptId === attempt.id,
    ) ??
    bindings.find(
      (entry) =>
        entry.projectId === attempt.projectId &&
        Boolean(attempt.worktree) &&
        entry.worktreePath === attempt.worktree,
    )
  const branch = trimText(binding?.branch)
  return branch || null
}

function checksFrom(value: unknown): HandoffCheck[] {
  if (!Array.isArray(value)) return []
  const checks: HandoffCheck[] = []
  value.forEach((entry, index) => {
    const record = asRecord(entry)
    if (!record) return
    checks.push({
      name: trimText(record.name) || `检查 ${index + 1}`,
      passed: record.passed === true,
      detail: trimText(record.detail),
    })
  })
  return checks
}

// --------------------------------------------------------- remote context

interface SanitizedRemoteUrl {
  url: string | null
  host: string | null
  path: string | null
  port: number | null
  provider: HandoffRemoteProvider
  scheme: HandoffRemoteScheme
}

function emptySanitizedRemote(scheme: HandoffRemoteScheme): SanitizedRemoteUrl {
  return { url: null, host: null, path: null, port: null, provider: 'other', scheme }
}

function isSafeRemoteHost(host: string): boolean {
  if (!host) return false
  if (/^\[[0-9A-Fa-f:]+\]$/.test(host)) return true
  if (host.length > 253) return false
  return /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i.test(host)
}

function hasUnsafeRemoteChars(value: string, includeBackslash: boolean): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code <= 0x1f || code === 0x7f || (includeBackslash && code === 0x5c)) return true
  }
  return false
}

function normalizeRemoteRepoPath(raw: string, stripGitSuffix: boolean): string | null {
  let value = raw.split(/[?#]/)[0] ?? ''
  value = value.replace(/^\/+/, '').replace(/\/+$/, '')
  if (!value || value.length > 512) return null
  if (hasUnsafeRemoteChars(value, true)) return null
  if (value.startsWith('~')) return null
  let decoded = value
  try {
    decoded = decodeURIComponent(value)
  } catch {
    return null
  }
  if (hasUnsafeRemoteChars(decoded, true)) return null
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

export function guessHandoffRemoteProvider(host: string | null | undefined): HandoffRemoteProvider {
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

export function sanitizeHandoffRemoteUrl(raw: string): SanitizedRemoteUrl {
  const input = raw.trim()
  if (!input || input.length > 2048 || hasUnsafeRemoteChars(input, false)) {
    return emptySanitizedRemote('other')
  }
  const lower = input.toLowerCase()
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
    return emptySanitizedRemote('local')
  }

  if (!input.includes('://')) {
    const match = /^(?:([^@\s/:]+)@)?([A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?):(.+)$/.exec(input)
    if (match) {
      const rawUser = match[1] ?? null
      const rawHost = (match[2] ?? '').toLowerCase()
      const rawPath = match[3] ?? ''
      if (rawHost.length === 1) return emptySanitizedRemote('local')
      if (!isSafeRemoteHost(rawHost)) return emptySanitizedRemote('other')
      const displayPath = normalizeRemoteRepoPath(rawPath, false)
      const repoPath = normalizeRemoteRepoPath(rawPath, true)
      if (!displayPath || !repoPath) return emptySanitizedRemote('other')
      const user = safeRemoteUserName(rawUser)
      return {
        url: `${user ? `${user}@` : ''}${rawHost}:${displayPath}`,
        host: rawHost,
        path: repoPath,
        port: null,
        provider: guessHandoffRemoteProvider(rawHost),
        scheme: 'scp',
      }
    }
    return emptySanitizedRemote('local')
  }

  let parsed: URL
  try {
    parsed = new URL(input)
  } catch {
    return emptySanitizedRemote('other')
  }
  const protocol = parsed.protocol.toLowerCase()
  if (protocol === 'file:') return emptySanitizedRemote('local')
  if (protocol !== 'https:' && protocol !== 'http:' && protocol !== 'ssh:' && protocol !== 'git:') {
    return emptySanitizedRemote('other')
  }
  const host = parsed.hostname.toLowerCase()
  if (!host || !isSafeRemoteHost(host)) return emptySanitizedRemote('other')
  const displayPath = normalizeRemoteRepoPath(parsed.pathname, false)
  const repoPath = normalizeRemoteRepoPath(parsed.pathname, true)
  if (!displayPath || !repoPath) return emptySanitizedRemote('other')
  const portNumber = parsed.port ? Number(parsed.port) : null
  const port =
    portNumber !== null && Number.isInteger(portNumber) && portNumber > 0 && portNumber <= 65535
      ? portNumber
      : null
  const authority = `${host}${port !== null ? `:${port}` : ''}`
  if (protocol === 'https:' || protocol === 'http:') {
    const scheme: HandoffRemoteScheme = protocol === 'https:' ? 'https' : 'http'
    return {
      url: `${scheme}://${authority}/${displayPath}`,
      host,
      path: repoPath,
      port,
      provider: guessHandoffRemoteProvider(host),
      scheme,
    }
  }
  if (protocol === 'ssh:') {
    const user = safeRemoteUserName(parsed.username || null)
    return {
      url: `ssh://${user ? `${user}@` : ''}${authority}/${displayPath}`,
      host,
      path: repoPath,
      port,
      provider: guessHandoffRemoteProvider(host),
      scheme: 'ssh',
    }
  }
  return {
    url: `git://${authority}/${displayPath}`,
    host,
    path: repoPath,
    port,
    provider: guessHandoffRemoteProvider(host),
    scheme: 'git',
  }
}

function upstreamBranchName(upstream: string | null): string | null {
  if (!upstream) return null
  if (upstream.startsWith('refs/heads/')) return upstream.slice('refs/heads/'.length) || null
  const slash = upstream.indexOf('/')
  return slash > 0 && slash < upstream.length - 1 ? upstream.slice(slash + 1) : null
}

interface RemoteWebLinks {
  compareBase: string | null
  compareUrl: string | null
  newPrUrl: string | null
}

function buildRemoteWebLinks(
  remote: Pick<SanitizedRemoteUrl, 'host' | 'path' | 'port' | 'provider' | 'scheme'>,
  branch: string | null,
  upstream: string | null,
): RemoteWebLinks {
  const empty: RemoteWebLinks = { compareBase: null, compareUrl: null, newPrUrl: null }
  const head = (branch ?? '').trim()
  if (!head || head === 'HEAD') return empty
  const host = remote.host
  const repoPath = remote.path
  if (!host || !repoPath || !isSafeRemoteHost(host)) return empty
  const provider = guessHandoffRemoteProvider(host)
  if (provider === 'other') return empty
  if (remote.scheme !== 'https' && remote.scheme !== 'http' && remote.scheme !== 'ssh' && remote.scheme !== 'scp' && remote.scheme !== 'git') {
    return empty
  }
  const segments = repoPath.split('/')
  if (provider === 'github' || provider === 'gitea') {
    if (segments.length !== 2) return empty
  } else if (segments.length < 2) {
    return empty
  }
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) return empty
  const encodedPath = segments.map((segment) => encodeURIComponent(segment)).join('/')
  const webScheme = remote.scheme === 'http' ? 'http' : 'https'
  const usePort = remote.scheme === 'http' || remote.scheme === 'https'
  const authority = `${host}${usePort && remote.port !== null ? `:${remote.port}` : ''}`
  const upstreamBase = upstreamBranchName(upstream)
  const base = upstreamBase && upstreamBase !== head ? upstreamBase : 'main'
  const encodedBase = encodeURIComponent(base)
  const encodedHead = encodeURIComponent(head)
  const root = `${webScheme}://${authority}/${encodedPath}`
  if (provider === 'github') {
    const compareUrl = `${root}/compare/${encodedBase}...${encodedHead}`
    return {
      compareBase: base,
      compareUrl,
      newPrUrl: `${compareUrl}?expand=1`,
    }
  }
  if (provider === 'gitlab') {
    const compareUrl = `${root}/-/compare/${encodedBase}...${encodedHead}`
    const newPrUrl =
      `${root}/-/merge_requests/new?` +
      `merge_request%5Bsource_branch%5D=${encodedHead}` +
      `&merge_request%5Btarget_branch%5D=${encodedBase}`
    return { compareBase: base, compareUrl, newPrUrl }
  }
  const compareUrl = `${root}/compare/${encodedBase}...${encodedHead}`
  return { compareBase: base, compareUrl, newPrUrl: compareUrl }
}

/** Resolve API/param remote context into safe display fields and provider web links. */
export function resolveGitRemoteContext(
  input: HandoffRemoteInfoInput | null | undefined,
  options: { branch?: string | null; upstream?: string | null } = {},
): HandoffProjectRemote | null {
  if (!input) return null
  const name = trimText(input.name) || 'origin'
  const rawUrl = trimText(input.url)
  const sanitized = rawUrl ? sanitizeHandoffRemoteUrl(rawUrl) : emptySanitizedRemote('other')
  const branch = trimText(options.branch) || null
  const upstream = trimText(options.upstream) || null
  const links =
    sanitized.url !== null
      ? buildRemoteWebLinks(sanitized, branch, upstream)
      : { compareBase: null, compareUrl: null, newPrUrl: null }
  return {
    name,
    url: sanitized.url,
    host: sanitized.host,
    path: sanitized.path,
    port: sanitized.port,
    provider: sanitized.provider,
    scheme: sanitized.scheme,
    branch,
    head: null,
    upstream,
    ahead: null,
    behind: null,
    compareBase: links.compareBase,
    compareUrl: links.compareUrl,
    newPrUrl: links.newPrUrl,
  }
}

function buildProjectRemote(
  context: HandoffRemoteContext | null | undefined,
  fallbackBranch: string | null,
): { remote: HandoffProjectRemote | null; inspected: boolean } {
  if (!context) return { remote: null, inspected: false }
  const remoteInput = context.remote ?? null
  const branch = trimText(context.localBranch) || trimText(context.branch) || fallbackBranch
  const upstream = trimText(context.upstream) || null
  const ahead =
    typeof context.ahead === 'number' && Number.isFinite(context.ahead)
      ? Math.max(0, Math.trunc(context.ahead))
      : null
  const behind =
    typeof context.behind === 'number' && Number.isFinite(context.behind)
      ? Math.max(0, Math.trunc(context.behind))
      : null
  const head = trimText(context.head) || null
  if (!remoteInput) {
    // Context explicitly reported "no remote" (hasRemote false) or an absent remote.
    return { remote: null, inspected: true }
  }
  const resolved = resolveGitRemoteContext(remoteInput, { branch, upstream })
  if (!resolved) return { remote: null, inspected: true }
  return {
    remote: {
      ...resolved,
      branch: trimText(context.branch) || resolved.branch,
      head,
      upstream,
      ahead,
      behind,
    },
    inspected: true,
  }
}

export function handoffRemoteProviderLabel(provider: string | null | undefined): string {
  switch (provider) {
    case 'github':
      return 'GitHub'
    case 'gitlab':
      return 'GitLab'
    case 'gitea':
      return 'Gitea'
    case 'other':
      return '其他远端'
    default:
      return '未知远端'
  }
}

export function buildHandoffModel(
  projection: ConversationProjection | null | undefined,
  delivery: DeliveryRevision | null | undefined,
  projects: readonly HandoffProjectLike[] | null | undefined,
  issueUrl?: string | null,
  remoteContexts?: Readonly<Record<string, HandoffRemoteContext | null | undefined>> | null,
): HandoffModel | null {
  if (!projection || !delivery) return null

  const projectList = projects ?? []
  const attempts = projection.attempts ?? []
  const attemptById = new Map(attempts.map((attempt) => [attempt.id, attempt]))
  const projectMap = new Map<string, HandoffProjectEntry>()
  const evidenceSteps = (delivery.evidence?.steps ?? []) as V5DeliveryStepEvidence[]

  evidenceSteps.forEach((step, stepIndex) => {
    const projectId = trimText(step.projectId)
    const projectKey = projectId || `code:${trimText(step.projectCode) || stepIndex}`
    const attemptId = trimText(step.attemptId) || null
    const attempt = attemptId ? attemptById.get(attemptId) ?? null : null
    const payload = changePayloadForAttempt(projection, attemptId)

    const stepFiles = parseFiles(step.files)
    const files = stepFiles.length ? stepFiles : parseFiles(payload?.files)

    const evidenceCommit = trimText(step.commit)
    const changeCommit = trimText(payload?.commit)
    const attemptHead = attempt && attempt.id === attemptId ? trimText(attempt.headCommit) : ''
    let commit: string | null = null
    let commitSource: HandoffCommitSource | null = null
    if (evidenceCommit) {
      commit = evidenceCommit
      commitSource = 'delivery'
    } else if (changeCommit) {
      commit = changeCommit
      commitSource = 'delivery'
    } else if (attemptHead) {
      commit = attemptHead
      commitSource = 'attempt'
    }

    const baseCommit =
      trimText(step.baseCommit) ||
      trimText(payload?.baseCommit) ||
      (attempt && attempt.id === attemptId ? trimText(attempt.baseCommit) : '') ||
      null

    const tests = (step.tests ?? []).map((test) => {
      const passed = nonNegative(test.passed)
      const failed = nonNegative(test.failed)
      return {
        passed,
        failed,
        total: Math.max(0, toNumber(test.total, passed + failed)),
        summary: trimText(test.summary),
      }
    })
    const testPassed = tests.reduce((sum, test) => sum + test.passed, 0)
    const testFailed = tests.reduce((sum, test) => sum + test.failed, 0)
    const testTotal = tests.reduce((sum, test) => sum + test.total, 0)
    const additions = files.reduce((sum, file) => sum + file.additions, 0)
    const deletions = files.reduce((sum, file) => sum + file.deletions, 0)

    let project = projectMap.get(projectKey)
    if (!project) {
      const lookup = projectList.find((entry) => entry.id === projectId)
      const member = (projection.members ?? []).find((entry) => entry.projectId === projectId)
      const code =
        trimText(step.projectCode) ||
        trimText(member?.projectCode) ||
        trimText(lookup?.code) ||
        handoffShortId(projectId, 6)
      const name =
        trimText(lookup?.name) ||
        trimText(lookup?.nameEn) ||
        trimText(member?.projectName) ||
        code
      const path = trimText(lookup?.path) || null
      const projectBranch = trimText(lookup?.branch) || null
      const remoteContext = remoteContexts?.[projectId] ?? null
      const builtRemote = buildProjectRemote(remoteContext, projectBranch)
      project = {
        projectId,
        code,
        name,
        repoName: repoBasename(path) || name,
        path,
        projectBranch,
        remote: builtRemote.remote,
        remoteInspected: builtRemote.inspected,
        steps: [],
        fileCount: 0,
        additions: 0,
        deletions: 0,
      }
      projectMap.set(projectKey, project)
    }

    project.steps.push({
      stepId: trimText(step.stepId) || `step-${stepIndex + 1}`,
      title: trimText(step.title),
      description: trimText(step.description),
      access: trimText(step.access),
      acceptanceState: trimText(step.acceptanceState),
      acceptanceNote: trimText(step.acceptanceNote),
      attemptId,
      attemptNo: attempt ? attempt.attemptNo : null,
      harness: trimText(step.harness) || trimText(attempt?.harness) || null,
      outcome: trimText(step.attemptOutcome) || trimText(attempt?.outcome) || null,
      worktree: trimText(attempt?.worktree) || null,
      baseCommit,
      commit,
      commitSource,
      attemptBranch: branchForAttempt(projection, attempt),
      files,
      fileCount: files.length,
      additions,
      deletions,
      tests,
      testPassed,
      testFailed,
      testTotal,
    })
    project.fileCount += files.length
    project.additions += additions
    project.deletions += deletions
  })

  const handoffProjects = [...projectMap.values()]
  const fileCount = handoffProjects.reduce((sum, project) => sum + project.fileCount, 0)
  const additions = handoffProjects.reduce((sum, project) => sum + project.additions, 0)
  const deletions = handoffProjects.reduce((sum, project) => sum + project.deletions, 0)

  const rawVerification = delivery.evidence?.verification
  const verification: HandoffVerification | null =
    rawVerification && typeof rawVerification === 'object'
      ? {
          passed: nonNegative(rawVerification.passed),
          failed: nonNegative(rawVerification.failed),
          checks: checksFrom(rawVerification.checks),
        }
      : null

  const gate = projection.deliveryGate
  const gateEnabled = gate?.enabled === true
  const gateBlockers = gateEnabled
    ? (gate?.blockers ?? []).filter(
        (blocker): blocker is string => typeof blocker === 'string' && blocker.trim().length > 0,
      )
    : []

  const jointRaw = projection.jointTest
  const joint: HandoffJoint | null = jointRaw
    ? {
        required: jointRaw.required === true,
        requiredReason: trimText(jointRaw.requiredReason),
        state: trimText(jointRaw.state) || 'unknown',
        summary:
          trimText(jointRaw.latest?.result?.summary) || trimText(jointRaw.latest?.error) || null,
        latestAttempt:
          typeof jointRaw.latest?.attempt === 'number' ? jointRaw.latest.attempt : null,
        checks: checksFrom(jointRaw.latest?.result?.checks),
      }
    : null

  const decisions = (projection.deliveryDecisions ?? [])
    .filter((decision) => decision.deliveryRevisionId === delivery.id)
    .toSorted((left, right) => {
      const lt = Date.parse(left.createdAt)
      const rt = Date.parse(right.createdAt)
      if (Number.isFinite(lt) && Number.isFinite(rt) && lt !== rt) return lt - rt
      return left.createdAt < right.createdAt ? -1 : left.createdAt > right.createdAt ? 1 : 0
    })
    .map((decision) => ({
      id: decision.id,
      action: trimText(decision.action) || 'decision',
      actor: trimText(decision.actor) || 'user',
      reason: trimText(decision.reason),
      reportSeq: typeof decision.reportSeq === 'number' ? decision.reportSeq : null,
      revisionDigest: trimText(decision.revisionDigest),
      createdAt: trimText(decision.createdAt),
      stepId: decision.stepId ?? null,
    }))

  const contracts = (delivery.evidence?.contracts ?? []).map((contract) => ({
    id: trimText(contract.id),
    topic: trimText(contract.topic),
    fromProjectCode: trimText(contract.fromProjectCode),
    toProjectCode: trimText(contract.toProjectCode),
    state: trimText(contract.state),
    version: toNumber(contract.version, 0),
  }))

  const planSummary =
    trimText(delivery.evidence?.planSummary) || trimText(projection.plan?.summary) || null
  const goal = trimText(delivery.evidence?.goal) || null
  const validatedIssue = issueUrl ? validateIssueUrl(issueUrl) : null
  const safeIssueUrl = validatedIssue?.ok ? validatedIssue.url : null

  return {
    conversationId: trimText(projection.conversation?.id) || delivery.conversationId || '',
    conversationCode: trimText(projection.conversation?.code) || null,
    conversationTitle:
      trimText(projection.conversation?.title) || trimText(projection.conversation?.code) || '未命名会话',
    deliveryId: delivery.id,
    deliveryRevision: delivery.revision,
    deliveryState: trimText(delivery.state) || 'draft',
    deliveryDigest: trimText(delivery.digest),
    deliveryCreatedAt: trimText(delivery.createdAt),
    deliveryDecidedAt: trimText(delivery.decidedAt) || null,
    deliveryDecidedBy: trimText(delivery.decidedBy) || null,
    deliveryAcceptedAt: trimText(delivery.acceptedAt) || null,
    reportSeq:
      typeof delivery.reportSeq === 'number'
        ? delivery.reportSeq
        : typeof gate?.reportSeq === 'number'
          ? gate.reportSeq
          : null,
    planVersion:
      typeof delivery.planVersion === 'number'
        ? delivery.planVersion
        : typeof delivery.evidence?.planVersion === 'number'
          ? delivery.evidence.planVersion
          : null,
    planSummary,
    goal,
    projects: handoffProjects,
    fileCount,
    additions,
    deletions,
    verification,
    gate: {
      enabled: gateEnabled,
      blockers: gateBlockers,
      reportSeq: typeof gate?.reportSeq === 'number' ? gate.reportSeq : null,
      actionId: trimText(delivery.actionId) || trimText(gate?.actionId) || null,
    },
    joint,
    decisions,
    contracts,
    issueUrl: safeIssueUrl,
  }
}

// ------------------------------------------------------------- markdown

function oneLine(value: string | null | undefined, fallback = ''): string {
  const cleaned = (value ?? '').replace(/\s+/g, ' ').trim()
  return cleaned || fallback
}

function inlineCode(value: string): string {
  const cleaned = value.replace(/\s+/g, ' ').replace(/`/g, "'").trim()
  return `\`${cleaned}\``
}

export function buildHandoffFileName(
  model: Pick<HandoffModel, 'conversationCode' | 'deliveryId' | 'deliveryRevision'>,
): string {
  const base =
    (model.conversationCode || model.deliveryId || 'handoff')
      .replace(/[^A-Za-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'handoff'
  return `handoff-${base}-v${model.deliveryRevision}.md`
}

/** Deterministic Markdown from real evidence; missing data is stated honestly. */
export function buildHandoffMarkdown(model: HandoffModel): string {
  const lines: string[] = []
  const title = oneLine(model.conversationTitle, '未命名会话')

  lines.push(`# 交接包：${title} · 交付 v${model.deliveryRevision}`)
  lines.push('')
  lines.push(
    '> 由 MatrixRelay Review 视图根据当前交付证据在本地生成；不会联网、推送、合并或创建 PR/Issue。',
  )
  lines.push('')

  lines.push('## 摘要')
  lines.push('')
  lines.push(`- 会话：${title}${model.conversationCode ? `（${model.conversationCode}）` : ''}`)
  if (model.goal) lines.push(`- 交付目标：${oneLine(model.goal)}`)
  if (model.planSummary && model.planSummary !== model.goal) {
    lines.push(`- 方案摘要：${oneLine(model.planSummary)}`)
  }
  if (!model.goal && !model.planSummary) {
    lines.push('- 交付摘要：交付证据未记录目标或方案摘要。')
  }
  lines.push(
    `- 交付修订：v${model.deliveryRevision} · 签收状态：${handoffDeliveryStateLabel(model.deliveryState)}（${model.deliveryState}）`,
  )
  lines.push(`- 交付内容摘要：${model.deliveryDigest ? inlineCode(model.deliveryDigest) : '未记录'}`)
  lines.push(`- 变更规模：${model.fileCount} 个文件 · +${model.additions} −${model.deletions}`)
  lines.push(
    `- 验证结果：${
      model.verification
        ? `${model.verification.passed} 通过、${model.verification.failed} 失败`
        : '交付证据未附带验证结果汇总'
    }`,
  )
  lines.push('')

  const hasInspectedRemote = model.projects.some((project) => project.remoteInspected)
  const hasConfiguredRemote = model.projects.some((project) => project.remote !== null)

  lines.push('## 源项目、分支与提交')
  lines.push('')
  if (!hasInspectedRemote) {
    lines.push(
      '> 当前会话未提供远端 remote、PR 或 Issue 记录；以下仅列出来自交付证据与本地绑定的项目、分支、worktree 与提交，不代表已推送到远端。',
    )
  } else if (!hasConfiguredRemote) {
    lines.push(
      '> 当前仓库为仅本地仓库，未配置远端 remote；以下仅列出来自交付证据与本地绑定的项目、分支、worktree 与提交，不代表已推送到远端。',
    )
  } else {
    lines.push(
      '> 以下远端信息读取自本地 git remote 配置与本地跟踪引用；未联网 fetch/push，未创建或推送 PR；ahead/behind 仅相对本地跟踪引用，不代表远端实时状态。',
    )
  }
  lines.push('')
  if (model.projects.length === 0) {
    lines.push('交付证据没有记录项目或步骤。')
    lines.push('')
  } else {
    for (const project of model.projects) {
      lines.push(`### ${project.code} · ${project.name}`)
      lines.push('')
      lines.push(`- 仓库名：${oneLine(project.repoName, '未记录')}`)
      lines.push(`- 仓库目录：${project.path ? inlineCode(project.path) : '未记录'}`)
      lines.push(`- 项目分支：${project.projectBranch ? inlineCode(project.projectBranch) : '未记录'}`)
      if (project.remote) {
        lines.push(
          `- 远端：${inlineCode(project.remote.name)} · ${project.remote.url ? project.remote.url : '地址已隐藏（非主机或本地路径，不泄露凭据/本地路径）'} · 类型：${handoffRemoteProviderLabel(project.remote.provider)}`,
        )
      } else if (project.remoteInspected) {
        lines.push('- 远端：仅本地仓库，未配置远端')
      }
      lines.push(
        `- 变更文件：${project.fileCount} 个 · +${project.additions} −${project.deletions}`,
      )
      for (const step of project.steps) {
        lines.push(`- 步骤：${oneLine(step.title, step.stepId || '未命名步骤')}`)
        lines.push(
          `  - 执行尝试：${
            step.attemptId
              ? `${step.attemptNo != null ? `#${step.attemptNo} · ` : ''}${inlineCode(step.attemptId)}`
              : '未记录'
          }`,
        )
        lines.push(
          `  - 尝试分支：${
            step.attemptBranch
              ? `${inlineCode(step.attemptBranch)}（尝试绑定记录）`
              : '未在尝试绑定中记录'
          }`,
        )
        lines.push(`  - worktree：${step.worktree ? inlineCode(step.worktree) : '未记录'}`)
        lines.push(`  - 基线提交：${step.baseCommit ? inlineCode(step.baseCommit) : '未记录'}`)
        lines.push(
          `  - 当前尝试提交：${
            step.commit
              ? `${inlineCode(step.commit)}（来源：${
                  step.commitSource === 'attempt' ? '执行尝试 head' : '交付/变更证据'
                }）`
              : '未记录'
          }`,
        )
        lines.push(
          `  - 验收状态：${handoffAcceptanceLabel(step.acceptanceState)}${
            step.acceptanceNote ? ` · ${oneLine(step.acceptanceNote)}` : ''
          }`,
        )
        if (step.tests.length) {
          for (const test of step.tests) {
            lines.push(
              `  - 测试：${oneLine(test.summary, '测试')} · ${test.passed} 通过 / ${test.failed} 失败 / 共 ${test.total}`,
            )
          }
        } else {
          lines.push('  - 测试：未记录测试结果')
        }
      }
      lines.push('')
    }
  }

  if (hasInspectedRemote) {
    lines.push('## 远端与 PR 就绪（只读）')
    lines.push('')
    lines.push(
      '- 签收不推送：签收只冻结当前交付修订与证据；本交接包不会自动执行 git push、合并、创建 PR/Issue 或联网请求。',
    )
    lines.push(
      '- 以下信息来自本地 git remote 配置、本地分支与本地跟踪引用；ahead/behind 未经过 fetch，PR 链接仅为人工打开准备，不表示 PR 已存在，也未记录任何 PR 编号。',
    )
    for (const project of model.projects) {
      if (!project.remoteInspected) continue
      lines.push(`### ${project.code} · ${project.name}`)
      lines.push('')
      const remote = project.remote
      if (!remote) {
        lines.push('- 远端：未配置（仅本地仓库，未配置远端）')
        lines.push('- PR 链接：未生成（无远端 remote）')
        lines.push('')
        continue
      }
      lines.push(`- 远端名：${inlineCode(remote.name)} · 类型：${handoffRemoteProviderLabel(remote.provider)}${remote.scheme ? ` · 协议：${remote.scheme}` : ''}`)
      lines.push(`- 安全远端地址：${remote.url ?? '未返回（地址非主机 URL 或为本地路径，已隐藏）'}`)
      lines.push(`- 本地分支：${remote.branch ? inlineCode(remote.branch) : '未记录（可能处于 detached HEAD）'}`)
      if (remote.head) lines.push(`- HEAD：${inlineCode(remote.head)}`)
      lines.push(`- 上游分支：${remote.upstream ? inlineCode(remote.upstream) : '未设置上游'}`)
      if (remote.upstream && remote.ahead !== null && remote.behind !== null) {
        lines.push(
          `- 与上游差异：领先 ${remote.ahead} 个提交 · 落后 ${remote.behind} 个提交（基于本地跟踪引用，未联网 fetch）`,
        )
      } else {
        lines.push('- 与上游差异：未设置上游或无法读取，ahead/behind 未记录')
      }
      if (remote.compareUrl) {
        lines.push(`- 比较链接（compare，基准 ${oneLine(remote.compareBase, 'main')}）：${remote.compareUrl}`)
      }
      if (remote.newPrUrl) {
        lines.push(`- 新建 PR 网页链接（需人工打开确认，未自动创建）：${remote.newPrUrl}`)
      }
      if (!remote.compareUrl && !remote.newPrUrl) {
        lines.push('- PR 链接：未生成（远端类型或 host/path 不满足安全链接条件）')
      }
      lines.push('')
    }
  }

  lines.push('## 变更列表')
  lines.push('')
  lines.push(`- 合计：${model.fileCount} 个文件 · +${model.additions} −${model.deletions}`)
  lines.push('')
  if (model.fileCount === 0) {
    lines.push(
      '交付证据未记录变更文件（diff 文件清单为空）；这不代表没有代码改动，请以 worktree 与提交为准核对。',
    )
    lines.push('')
  } else {
    for (const project of model.projects) {
      for (const step of project.steps) {
        if (step.files.length === 0) continue
        const attemptLabel = step.attemptId
          ? ` · 尝试 ${handoffShortId(step.attemptId, 10)}`
          : ''
        const commitLabel = step.commit ? ` · commit ${handoffShortId(step.commit, 10)}` : ''
        lines.push(
          `### ${project.code} · ${oneLine(step.title, step.stepId || '步骤')}${attemptLabel}${commitLabel}`,
        )
        lines.push('')
        for (const file of step.files) {
          lines.push(
            `- ${inlineCode(file.path)} · ${file.status || 'modified'} · +${file.additions} −${file.deletions}`,
          )
        }
        lines.push('')
      }
    }
  }

  lines.push('## 测试与验证证据')
  lines.push('')
  if (model.verification) {
    lines.push(
      `- 验证汇总：${model.verification.passed} 通过、${model.verification.failed} 失败`,
    )
    if (model.verification.checks.length) {
      for (const check of model.verification.checks) {
        lines.push(
          `  - [${check.passed ? 'x' : ' '}] ${oneLine(check.name, '检查')}${
            check.detail ? ` · ${oneLine(check.detail)}` : ''
          }`,
        )
      }
    } else {
      lines.push('  - 验证汇总没有逐项检查明细。')
    }
  } else {
    lines.push('- 验证汇总：交付证据未附带验证结果汇总。')
  }
  lines.push(
    `- 交付门禁：${
      model.gate.enabled
        ? model.gate.blockers.length
          ? `已启用 · ${model.gate.blockers.length} 项阻塞`
          : '已启用 · 无阻塞'
        : '未启用'
    }`,
  )
  if (model.gate.enabled && model.gate.blockers.length) {
    for (const blocker of model.gate.blockers) {
      lines.push(`  - 阻塞：${oneLine(blocker)}`)
    }
  }
  if (model.joint) {
    lines.push(
      `- 联调测试：${handoffJointStateLabel(model.joint.state)}（${model.joint.state}）· ${
        model.joint.required ? '必需' : '非必需'
      }${model.joint.requiredReason ? ` · ${oneLine(model.joint.requiredReason)}` : ''}`,
    )
    if (model.joint.summary) lines.push(`  - 最新结果：${oneLine(model.joint.summary)}`)
    for (const check of model.joint.checks) {
      lines.push(
        `  - [${check.passed ? 'x' : ' '}] ${oneLine(check.name, '联调检查')}${
          check.detail ? ` · ${oneLine(check.detail)}` : ''
        }`,
      )
    }
  } else {
    lines.push('- 联调测试：当前会话未配置联调测试。')
  }
  lines.push('')
  if (model.contracts.length) {
    lines.push('### 契约交接')
    lines.push('')
    for (const contract of model.contracts) {
      lines.push(
        `- ${oneLine(contract.topic, contract.id)} · ${contract.fromProjectCode} → ${contract.toProjectCode} · v${contract.version} · ${contract.state || '未记录状态'}`,
      )
    }
    lines.push('')
  }

  lines.push('## 签收记录')
  lines.push('')
  lines.push(`- 交付修订：v${model.deliveryRevision}`)
  lines.push(
    `- 签收状态：${handoffDeliveryStateLabel(model.deliveryState)}（${model.deliveryState}）`,
  )
  lines.push(`- 报告序号：${model.reportSeq != null ? `#${model.reportSeq}` : '未记录'}`)
  lines.push(`- 生成时间：${formatHandoffTime(model.deliveryCreatedAt) || '未记录'}`)
  if (model.deliveryDecidedAt) {
    lines.push(
      `- 决定时间：${formatHandoffTime(model.deliveryDecidedAt)}${
        model.deliveryDecidedBy ? ` · ${model.deliveryDecidedBy}` : ''
      }`,
    )
  }
  if (model.deliveryAcceptedAt) {
    lines.push(`- 签收时间：${formatHandoffTime(model.deliveryAcceptedAt)}`)
  } else {
    lines.push('- 签收时间：尚未签收')
  }
  if (model.decisions.length) {
    lines.push('- 决定记录：')
    for (const decision of model.decisions) {
      lines.push(
        `  - ${handoffDecisionLabel(decision.action)} · ${decision.actor} · ${
          formatHandoffTime(decision.createdAt) || decision.createdAt || '时间未记录'
        } · 报告 #${decision.reportSeq ?? '—'}`,
      )
      if (decision.reason) lines.push(`    - 说明：${oneLine(decision.reason)}`)
    }
  } else {
    lines.push('- 决定记录：尚无交付决定记录。')
  }
  lines.push('')

  lines.push('## 关联链接（本机填写）')
  lines.push('')
  if (model.issueUrl) {
    lines.push(`- Issue / PR：${model.issueUrl}`)
    lines.push(
      '- 说明：该链接由用户在本机填写，仅保存在当前浏览器 localStorage（按交付 ID 区分），未自动联网校验或上传。',
    )
  } else {
    lines.push('未填写关联 Issue / PR 链接。')
  }
  lines.push('')

  lines.push('## 注意事项')
  lines.push('')
  lines.push(
    '- 签收不等于合并或推送：签收只冻结当前交付修订与证据，不会自动合并分支、推送远端或创建 PR/Issue。',
  )
  lines.push(
    '- 变更仍在隔离 worktree / 本地分支中；请按上述分支与提交在目标仓库核对后，再人工执行合并、推送或发布。',
  )
  if (!hasInspectedRemote) {
    lines.push(
      '- 当前会话未记录远端 remote、PR 或 Issue 数据；本交接包未编造、未联网查询，也未创建任何远端对象。',
    )
  } else if (!hasConfiguredRemote) {
    lines.push(
      '- 当前项目仅本地仓库，未配置远端 remote；本交接包未编造 PR、未联网查询，也未创建任何远端对象。',
    )
  } else {
    lines.push(
      '- 远端、ahead/behind 与 compare/新建 PR 链接来自真实 remote 配置与本地跟踪引用；未编造 PR 编号，未联网 fetch/push，也未创建任何远端对象。',
    )
  }
  lines.push(
    '- 签收不推送：交接包生成与签收流程不会执行 git push、merge 或远端平台 API 调用；请人工核对后操作。',
  )
  lines.push(
    '- 本交接包仅基于当前交付证据、会话摘要与本地填写内容生成；如证据缺失，请以实际 worktree 与仓库状态为准。',
  )
  lines.push('')
  return lines.join('\n')
}
