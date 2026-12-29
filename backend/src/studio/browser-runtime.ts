/**
 * Real embedded browser runtime for Matrix Studio.
 *
 * Launches a locally installed headless Edge/Chrome/Chromium with an isolated
 * temporary profile per session and talks to it through the Chrome DevTools
 * Protocol over Node's built-in WebSocket/fetch. No page state, screenshot or
 * Console/Network record in this module is synthesized: everything comes from
 * the live browser.
 */
import { spawn, execFileSync, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { RelayDatabase } from '../db.js'
import { isInside, makeId, nowIso, sha256 } from '../util.js'

export const BROWSER_MAX_URL_LENGTH = 2048
export const BROWSER_MAX_TEXT_LENGTH = 4_000
export const BROWSER_MAX_RECORDS = 500
export const BROWSER_DEFAULT_VIEWPORT = { width: 1280, height: 800 } as const
export const BROWSER_MAX_TABS = 12
export const BROWSER_MAX_PROFILE_BYTES = 128 * 1024 * 1024
export const BROWSER_MAX_PROFILE_KEY_LENGTH = 128
export const BROWSER_MAX_ELEMENT_TEXT = 500
export const BROWSER_MAX_ELEMENT_HTML = 1_200
export const BROWSER_MAX_ELEMENT_ATTRIBUTES = 20
export const BROWSER_CONTROL_PLANE_PORT = 4080
export const BROWSER_MAX_FRAME_BYTES = 8 * 1024 * 1024
export const BROWSER_MAX_TABS_DEFAULT = 20
export const BROWSER_SNAPSHOT_DEFAULT_MAX_NODES = 1_000
export const BROWSER_SNAPSHOT_DEFAULT_DEPTH = 20
export const BROWSER_SNAPSHOT_MAX_BYTES = 256 * 1024
export const BROWSER_EVAL_TIMEOUT_MS = 5_000
export const BROWSER_EVAL_MAX_RESULT_BYTES = 32 * 1024
export const BROWSER_EVAL_MAX_EXPRESSION = 16_384
export const BROWSER_MAX_SELECTOR_LENGTH = 1_000
export const BROWSER_MAX_STORAGE_KEY = 512
export const BROWSER_MAX_STORAGE_BYTES = 32 * 1024
export const BROWSER_MAX_HEADERS = 50
export const BROWSER_MAX_DIALOG_QUEUE = 20
export const BROWSER_MAX_UPLOAD_FILES = 10
export const BROWSER_MAX_UPLOAD_FILE_BYTES = 64 * 1024 * 1024
const BROWSER_MAX_TRACKED_DOWNLOADS = 50
const BROWSER_SCREENCAST_FORMAT = 'jpeg'
const BROWSER_SCREENCAST_QUALITY = 70
const BROWSER_SCREENCAST_EVERY_NTH_FRAME = 2

export type BrowserRuntimeErrorCode =
  | 'VALIDATION_ERROR'
  | 'RESOURCE_NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'INVALID_STATE_TRANSITION'
  | 'ACTION_NOT_AVAILABLE'
  | 'RESOURCE_IN_USE'
  | 'REQUEST_TOO_LARGE'
  | 'ELEMENT_REF_STALE'
  | 'CAPABILITY_UNSUPPORTED'
  | 'BROWSER_PROFILE_IN_USE'
  | 'PATH_NOT_ALLOWED'
  | 'INTERNAL_ERROR'

export class BrowserRuntimeError extends Error {
  readonly statusCode: number
  readonly code: BrowserRuntimeErrorCode
  readonly messageEn: string
  readonly details?: Record<string, unknown>

  constructor(
    statusCode: number,
    code: BrowserRuntimeErrorCode,
    message: string,
    messageEn: string,
    details?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'BrowserRuntimeError'
    this.statusCode = statusCode
    this.code = code
    this.messageEn = messageEn
    this.details = details
  }
}

// ---------------------------------------------------------------------------
// URL policy
// ---------------------------------------------------------------------------

export interface BrowserUrlPolicy {
  /**
   * Exact http/https origins explicitly permitted for local integration tests
   * or operator-approved local pages. Metadata endpoints, private networks
   * and the control plane remain blocked even when an origin is listed.
   */
  allowLocalOrigins?: readonly string[]
  /** Actual control-plane port to keep blocked in addition to 4080. */
  controlPlanePort?: number
}

const LOCAL_PREVIEW_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

const METADATA_HOSTNAMES = new Set([
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
  'metadata',
  'metadata.aws.internal',
])

function stripIpv6Brackets(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname
}

function parseIpv4(hostname: string): [number, number, number, number] | null {
  const parts = hostname.split('.')
  if (parts.length !== 4) return null
  const numbers: number[] = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const value = Number(part)
    if (!Number.isInteger(value) || value < 0 || value > 255) return null
    numbers.push(value)
  }
  return numbers as [number, number, number, number]
}

function ipv4FromHexGroups(highHex: string, lowHex: string): [number, number, number, number] | null {
  const high = Number.parseInt(highHex, 16)
  const low = Number.parseInt(lowHex, 16)
  if (!Number.isFinite(high) || !Number.isFinite(low) || high < 0 || high > 0xffff || low < 0 || low > 0xffff) {
    return null
  }
  return [(high >> 8) & 0xff, high & 0xff, (low >> 8) & 0xff, low & 0xff]
}

function isPrivateIpv4(parts: [number, number, number, number]): boolean {
  const [a, b] = parts
  if (a === 0) return true // "this" network / unspecified
  if (a === 10) return true // RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true // CGNAT (incl. Alibaba metadata 100.100.100.200)
  if (a === 127) return true // loopback
  if (a === 169 && b === 254) return true // link-local + cloud metadata 169.254.169.254
  if (a === 172 && b >= 16 && b <= 31) return true // RFC1918
  if (a === 192 && b === 0 && parts[2] === 0) return true // IETF protocol assignments
  if (a === 192 && b === 168) return true // RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true // benchmarking
  if (a >= 224) return true // multicast/reserved/broadcast
  return false
}

function isMetadataIpv4(parts: [number, number, number, number]): boolean {
  const [a, b, c, d] = parts
  if (a === 169 && b === 254 && c === 169 && d === 254) return true
  if (a === 100 && b === 100 && c === 100 && d === 200) return true
  return false
}

function isLoopbackIpv4(parts: [number, number, number, number]): boolean {
  return parts[0] === 127
}

function isLoopbackHostname(hostname: string): boolean {
  const host = stripIpv6Brackets(hostname.toLowerCase()).replace(/\.$/, '')
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  const v4 = parseIpv4(host)
  if (v4) return isLoopbackIpv4(v4)
  if (host === '::1' || host === '0:0:0:0:0:0:0:1') return true
  if (host.startsWith('::ffff:')) {
    const tail = host.slice(7)
    if (tail.includes('.')) {
      const mapped = parseIpv4(tail)
      if (mapped) return isLoopbackIpv4(mapped)
    } else {
      const [high, low] = tail.split(':')
      if (high && low) {
        const mapped = ipv4FromHexGroups(high, low)
        if (mapped) return isLoopbackIpv4(mapped)
      }
    }
  }
  return false
}

function isPrivateOrMetadataHostname(hostname: string): { blocked: boolean; reason: 'metadata' | 'private' | null } {
  const rawHost = hostname.toLowerCase()
  const host = stripIpv6Brackets(rawHost).replace(/\.$/, '')
  if (!host) return { blocked: true, reason: 'private' }
  if (METADATA_HOSTNAMES.has(host) || host.endsWith('.metadata.google.internal')) {
    return { blocked: true, reason: 'metadata' }
  }
  const v4 = parseIpv4(host)
  if (v4) {
    if (isMetadataIpv4(v4)) return { blocked: true, reason: 'metadata' }
    if (isPrivateIpv4(v4)) return { blocked: true, reason: 'private' }
    return { blocked: false, reason: null }
  }
  if (host.includes(':')) {
    if (host === '::' || host === '::1' || host === '0:0:0:0:0:0:0:1') return { blocked: true, reason: 'private' }
    if (host === 'fd00:ec2::254') return { blocked: true, reason: 'metadata' }
    if (/^f[cd][0-9a-f]{2}:/.test(host)) return { blocked: true, reason: 'private' } // fc00::/7 unique local
    if (/^fe[89ab][0-9a-f]:/.test(host)) return { blocked: true, reason: 'private' } // fe80::/10 link-local
    if (/^ff[0-9a-f]{2}:/.test(host)) return { blocked: true, reason: 'private' } // multicast
    if (host.startsWith('::ffff:')) {
      const tail = host.slice(7)
      if (tail.includes('.')) {
        const mapped = parseIpv4(tail)
        if (mapped && (isMetadataIpv4(mapped) || isPrivateIpv4(mapped))) {
          return { blocked: true, reason: isMetadataIpv4(mapped) ? 'metadata' : 'private' }
        }
      } else {
        const [high, low] = tail.split(':')
        if (high && low) {
          const mapped = ipv4FromHexGroups(high, low)
          if (mapped && (isMetadataIpv4(mapped) || isPrivateIpv4(mapped))) {
            return { blocked: true, reason: isMetadataIpv4(mapped) ? 'metadata' : 'private' }
          }
        }
      }
    }
    return { blocked: false, reason: null }
  }
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.lan') ||
    host.endsWith('.home.arpa')
  ) {
    return { blocked: true, reason: 'private' }
  }
  return { blocked: false, reason: null }
}

function isControlPlaneEndpoint(parsed: URL, policy: BrowserUrlPolicy = {}): boolean {
  const protocol = parsed.protocol.toLowerCase()
  if (protocol !== 'http:' && protocol !== 'https:') return false
  const port = parsed.port ? Number(parsed.port) : protocol === 'https:' ? 443 : 80
  const configuredPort =
    typeof policy.controlPlanePort === 'number' &&
    Number.isInteger(policy.controlPlanePort) &&
    policy.controlPlanePort > 0
      ? policy.controlPlanePort
      : BROWSER_CONTROL_PLANE_PORT
  if (port !== BROWSER_CONTROL_PLANE_PORT && port !== configuredPort) return false
  return isLoopbackHostname(parsed.hostname)
}

function parseLocalPreviewOrigin(parsed: URL, policy: BrowserUrlPolicy): string | null {
  const protocol = parsed.protocol.toLowerCase()
  if (protocol !== 'http:' && protocol !== 'https:') return null
  if (parsed.username || parsed.password) return null
  const host = parsed.hostname.toLowerCase()
  if (!LOCAL_PREVIEW_HOSTS.has(host)) return null
  if (isControlPlaneEndpoint(parsed, policy)) return null
  const port = parsed.port ? Number(parsed.port) : protocol === 'https:' ? 443 : 80
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) return null
  return parsed.origin
}

/** Returns the exact loopback preview origin for a raw URL, or null if ineligible. */
export function resolveLocalPreviewOrigin(raw: string, policy: BrowserUrlPolicy = {}): string | null {
  try {
    const parsed = new URL(typeof raw === 'string' ? raw.trim() : '')
    return parseLocalPreviewOrigin(parsed, policy)
  } catch {
    return null
  }
}

export function resolveBrowserNavigationUrl(
  raw: string,
  policy: BrowserUrlPolicy = {},
  allowLocalPreview = false,
  approvedLocalPreviewOrigin: string | null = null,
): { url: string; previewOrigin: string | null } {
  if (allowLocalPreview) {
    let parsed: URL | null = null
    try {
      parsed = new URL(typeof raw === 'string' ? raw.trim() : '')
    } catch {
      parsed = null
    }
    if (parsed) {
      const protocol = parsed.protocol.toLowerCase()
      if (protocol === 'http:' || protocol === 'https:') {
        if (isControlPlaneEndpoint(parsed, policy)) {
          // Let the standard policy error report the blocked control plane.
          normalizeBrowserUrl(raw, policy)
        }
        const previewOrigin = parseLocalPreviewOrigin(parsed, policy)
        if (previewOrigin) {
          const scopedPolicy: BrowserUrlPolicy = {
            ...policy,
            allowLocalOrigins: [...(policy.allowLocalOrigins ?? []), previewOrigin],
          }
          return { url: normalizeBrowserUrl(raw, scopedPolicy), previewOrigin }
        }
      }
    }
    // For metadata/private/sensitive schemes, surface the precise policy error first.
    normalizeBrowserUrl(raw, policy)
    throw new BrowserRuntimeError(
      400,
      'VALIDATION_ERROR',
      '仅允许为 localhost、127.0.0.1 或 [::1] 的本地 http(s) 来源启用本地预览。',
      'Local preview can only be enabled for an exact localhost, 127.0.0.1 or [::1] http(s) origin.',
      { field: 'allowLocalPreview', url: capText(typeof raw === 'string' ? raw : '', 300) },
    )
  }
  const effectivePolicy: BrowserUrlPolicy = approvedLocalPreviewOrigin
    ? {
        ...policy,
        allowLocalOrigins: [...(policy.allowLocalOrigins ?? []), approvedLocalPreviewOrigin],
      }
    : policy
  return { url: normalizeBrowserUrl(raw, effectivePolicy), previewOrigin: null }
}

function normalizedAllowedOrigins(policy: BrowserUrlPolicy): Set<string> {
  const origins = new Set<string>()
  for (const entry of policy.allowLocalOrigins ?? []) {
    const trimmed = typeof entry === 'string' ? entry.trim() : ''
    if (!trimmed) continue
    try {
      const parsed = new URL(trimmed)
      const protocol = parsed.protocol.toLowerCase()
      if (protocol !== 'http:' && protocol !== 'https:') continue
      if (parsed.username || parsed.password) continue
      if (isControlPlaneEndpoint(parsed, policy)) continue
      const metadata = isPrivateOrMetadataHostname(parsed.hostname)
      if (metadata.reason === 'metadata') continue
      origins.add(parsed.origin)
    } catch {
      // Ignore malformed allow-list entries; default policy stays restrictive.
    }
  }
  return origins
}

export function normalizeBrowserUrl(raw: string, policy: BrowserUrlPolicy = {}): string {
  const value = typeof raw === 'string' ? raw.trim() : ''
  if (!value) {
    throw new BrowserRuntimeError(400, 'VALIDATION_ERROR', 'URL 不能为空。', 'URL must not be empty.', {
      field: 'url',
    })
  }
  if (value.length > BROWSER_MAX_URL_LENGTH) {
    throw new BrowserRuntimeError(
      400,
      'VALIDATION_ERROR',
      `URL 过长，最多允许 ${BROWSER_MAX_URL_LENGTH} 个字符。`,
      `URL is too long; the maximum is ${BROWSER_MAX_URL_LENGTH} characters.`,
      { field: 'url', maxLength: BROWSER_MAX_URL_LENGTH },
    )
  }
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    throw new BrowserRuntimeError(400, 'VALIDATION_ERROR', 'URL 包含控制字符。', 'URL contains control characters.', {
      field: 'url',
    })
  }
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw new BrowserRuntimeError(400, 'VALIDATION_ERROR', 'URL 格式不合法。', 'URL is not valid.', {
      field: 'url',
    })
  }
  const protocol = parsed.protocol.toLowerCase()
  if (protocol === 'about:') {
    if (parsed.href.toLowerCase() !== 'about:blank') {
      throw new BrowserRuntimeError(
        400,
        'VALIDATION_ERROR',
        'about: 仅允许 about:blank。',
        'Only about:blank is allowed for the about: scheme.',
        { field: 'url', protocol },
      )
    }
    return 'about:blank'
  }
  if (protocol !== 'http:' && protocol !== 'https:') {
    throw new BrowserRuntimeError(
      400,
      'VALIDATION_ERROR',
      `不支持的 URL 协议 ${protocol}；仅允许 http、https 和 about:blank。`,
      `Unsupported URL scheme ${protocol}; only http, https and about:blank are allowed.`,
      { field: 'url', protocol },
    )
  }
  if (parsed.username || parsed.password) {
    throw new BrowserRuntimeError(
      400,
      'VALIDATION_ERROR',
      'URL 不允许内嵌用户名或密码。',
      'URLs with embedded credentials are not allowed.',
      { field: 'url' },
    )
  }
  if (!parsed.hostname) {
    throw new BrowserRuntimeError(400, 'VALIDATION_ERROR', 'URL 缺少主机名。', 'URL is missing a hostname.', {
      field: 'url',
    })
  }
  if (isControlPlaneEndpoint(parsed, policy)) {
    const port = parsed.port ? Number(parsed.port) : protocol === 'https:' ? 443 : 80
    throw new BrowserRuntimeError(
      400,
      'VALIDATION_ERROR',
      `禁止访问控制面地址 ${parsed.hostname}:${port}。`,
      `Access to the control plane endpoint ${parsed.hostname}:${port} is blocked.`,
      { field: 'url', reason: 'control-plane' },
    )
  }
  const hostCheck = isPrivateOrMetadataHostname(parsed.hostname)
  if (hostCheck.blocked) {
    const allowed = normalizedAllowedOrigins(policy).has(parsed.origin)
    if (!allowed) {
      const metadata = hostCheck.reason === 'metadata'
      const localPreviewEligible =
        !metadata &&
        (protocol === 'http:' || protocol === 'https:') &&
        LOCAL_PREVIEW_HOSTS.has(parsed.hostname.toLowerCase()) &&
        !parsed.username &&
        !parsed.password
      throw new BrowserRuntimeError(
        400,
        'VALIDATION_ERROR',
        metadata
          ? '禁止访问云元数据或链路本地地址。'
          : localPreviewEligible
            ? '该本地预览来源未获允许；请显式勾选/确认“允许本地预览此来源”（仅精确放行该 localhost/127.0.0.1/[::1] 来源）。'
            : '禁止访问本地回环、私网或内部主机地址。',
        metadata
          ? 'Cloud metadata and link-local addresses are blocked.'
          : localPreviewEligible
            ? 'This local preview origin is not allowed; explicitly confirm local preview for this exact localhost/127.0.0.1/[::1] origin.'
            : 'Loopback, private-network and internal host addresses are blocked.',
        {
          field: 'url',
          reason: metadata ? 'metadata' : localPreviewEligible ? 'local-preview-required' : 'private-network',
        },
      )
    }
  }
  const normalized = parsed.href
  if (normalized.length > BROWSER_MAX_URL_LENGTH) {
    throw new BrowserRuntimeError(
      400,
      'VALIDATION_ERROR',
      `URL 过长，最多允许 ${BROWSER_MAX_URL_LENGTH} 个字符。`,
      `URL is too long; the maximum is ${BROWSER_MAX_URL_LENGTH} characters.`,
      { field: 'url', maxLength: BROWSER_MAX_URL_LENGTH },
    )
  }
  return normalized
}

function parsePolicyUrl(value: string): URL | null {
  try {
    return new URL(value)
  } catch {
    return null
  }
}

function isUrlAllowedByPolicy(parsed: URL, policy: BrowserUrlPolicy): boolean {
  const protocol = parsed.protocol.toLowerCase()
  if (protocol !== 'http:' && protocol !== 'https:') return false
  if (!parsed.hostname || parsed.username || parsed.password) return false
  if (isControlPlaneEndpoint(parsed, policy)) return false
  const hostCheck = isPrivateOrMetadataHostname(parsed.hostname)
  if (hostCheck.blocked) {
    if (hostCheck.reason === 'metadata') return false
    if (!normalizedAllowedOrigins(policy).has(parsed.origin)) return false
  }
  return true
}

function isAllowedRuntimeUrl(value: string, policy: BrowserUrlPolicy = {}): boolean {
  const normalized = value.trim().toLowerCase()
  if (normalized === 'about:blank') return true
  const parsed = parsePolicyUrl(value)
  if (!parsed) return false
  return isUrlAllowedByPolicy(parsed, policy)
}

function isAllowedSubresourceUrl(value: string, policy: BrowserUrlPolicy): boolean {
  const parsed = parsePolicyUrl(value)
  if (!parsed) return false
  const protocol = parsed.protocol.toLowerCase()
  if (protocol === 'http:' || protocol === 'https:') return isUrlAllowedByPolicy(parsed, policy)
  if (protocol === 'data:' || protocol === 'blob:' || protocol === 'about:') return true
  return false
}

// ---------------------------------------------------------------------------
// Executable discovery
// ---------------------------------------------------------------------------

export type BrowserExecutableName = 'edge' | 'chrome' | 'chromium' | 'browser'

export interface BrowserExecutable {
  path: string
  name: BrowserExecutableName
  explicit: boolean
}

export type BrowserDiscovery =
  | { available: true; executable: BrowserExecutable }
  | { available: false; reason: 'override-not-found' | 'not-found'; configuredPath?: string }

function isFile(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile()
  } catch {
    return false
  }
}

function inferExecutableName(filePath: string): BrowserExecutableName {
  const base = path.basename(filePath).toLowerCase()
  if (base.includes('msedge') || base.includes('edge')) return 'edge'
  if (base.includes('chrome')) return 'chrome'
  if (base.includes('chromium')) return 'chromium'
  return 'browser'
}

function unquote(value: string): string {
  const trimmed = value.trim()
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

function registryAppPath(exeName: string): string | null {
  if (process.platform !== 'win32') return null
  const keys = [
    `HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exeName}`,
    `HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exeName}`,
  ]
  for (const key of keys) {
    try {
      const output = execFileSync('reg', ['query', key, '/ve'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
        timeout: 1500,
      })
      const match = output.match(/REG_SZ\s+(.+)$/m)
      if (match?.[1]) {
        const candidate = unquote(match[1])
        if (candidate && isFile(candidate)) return candidate
      }
    } catch {
      // Key missing or reg.exe unavailable; continue with other candidates.
    }
  }
  return null
}

function pathCandidates(names: string[], env: NodeJS.ProcessEnv): string[] {
  const rawPath = env.PATH ?? env.Path ?? process.env.PATH ?? process.env.Path ?? ''
  const dirs = rawPath.split(path.delimiter).filter(Boolean)
  const results: string[] = []
  const extensions =
    process.platform === 'win32'
      ? (env.PATHEXT ?? process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM')
          .split(';')
          .filter(Boolean)
          .map((ext) => (ext.startsWith('.') ? ext : `.${ext}`))
      : ['']
  for (const name of names) {
    for (const dir of dirs) {
      results.push(path.join(dir, name))
      if (process.platform === 'win32' && !path.extname(name)) {
        for (const ext of extensions) results.push(path.join(dir, `${name}${ext}`))
      }
    }
  }
  return results
}

function candidatePaths(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): Array<{ path: string; name: BrowserExecutableName }> {
  const out: Array<{ path: string; name: BrowserExecutableName }> = []
  if (platform === 'win32') {
    const pf = env.ProgramFiles ?? process.env.ProgramFiles ?? 'C:\\Program Files'
    const pf86 = env['ProgramFiles(x86)'] ?? process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'
    const local = env.LOCALAPPDATA ?? process.env.LOCALAPPDATA ?? ''
    // Windows priority: installed Edge first, then Chrome, then Chromium.
    out.push(
      { path: path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), name: 'edge' },
      { path: path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), name: 'edge' },
      ...(local ? [{ path: path.join(local, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), name: 'edge' as const }] : []),
    )
    const edgeFromRegistry = registryAppPath('msedge.exe')
    if (edgeFromRegistry) out.push({ path: edgeFromRegistry, name: 'edge' })

    out.push(
      { path: path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'), name: 'chrome' },
      { path: path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'), name: 'chrome' },
      ...(local ? [{ path: path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'), name: 'chrome' as const }] : []),
    )
    const chromeFromRegistry = registryAppPath('chrome.exe')
    if (chromeFromRegistry) out.push({ path: chromeFromRegistry, name: 'chrome' })

    if (local) out.push({ path: path.join(local, 'Chromium', 'Application', 'chrome.exe'), name: 'chromium' })
    return out
  }
  if (platform === 'darwin') {
    const home = env.HOME ?? os.homedir()
    const apps = ['/Applications', path.join(home, 'Applications')]
    for (const root of apps) {
      out.push(
        { path: path.join(root, 'Microsoft Edge.app', 'Contents', 'MacOS', 'Microsoft Edge'), name: 'edge' },
        { path: path.join(root, 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'), name: 'chrome' },
        { path: path.join(root, 'Chromium.app', 'Contents', 'MacOS', 'Chromium'), name: 'chromium' },
      )
    }
    return out
  }
  // Linux / other POSIX.
  const fixed: Array<{ path: string; name: BrowserExecutableName }> = [
    { path: '/usr/bin/microsoft-edge', name: 'edge' },
    { path: '/usr/bin/microsoft-edge-stable', name: 'edge' },
    { path: '/usr/bin/google-chrome', name: 'chrome' },
    { path: '/usr/bin/google-chrome-stable', name: 'chrome' },
    { path: '/usr/bin/chromium', name: 'chromium' },
    { path: '/usr/bin/chromium-browser', name: 'chromium' },
    { path: '/snap/bin/chromium', name: 'chromium' },
  ]
  for (const item of fixed) if (isFile(item.path)) out.push(item)
  for (const candidate of pathCandidates(
    ['microsoft-edge', 'microsoft-edge-stable', 'google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'],
    env,
  )) {
    out.push({ path: candidate, name: inferExecutableName(candidate) })
  }
  return out
}

export function discoverBrowserExecutable(
  options: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform } = {},
): BrowserDiscovery {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const configured = env.MATRIX_BROWSER_EXECUTABLE?.trim()
  if (configured) {
    const executablePath = unquote(configured)
    if (isFile(executablePath)) {
      return {
        available: true,
        executable: {
          path: path.resolve(executablePath),
          name: inferExecutableName(executablePath),
          explicit: true,
        },
      }
    }
    return { available: false, reason: 'override-not-found', configuredPath: executablePath }
  }
  const seen = new Set<string>()
  for (const candidate of candidatePaths(env, platform)) {
    const key = platform === 'win32' ? candidate.path.toLowerCase() : candidate.path
    if (seen.has(key)) continue
    seen.add(key)
    if (isFile(candidate.path)) {
      return {
        available: true,
        executable: { path: path.resolve(candidate.path), name: candidate.name, explicit: false },
      }
    }
  }
  return { available: false, reason: 'not-found' }
}

// ---------------------------------------------------------------------------
// Public data shapes
// ---------------------------------------------------------------------------

export interface BrowserViewport {
  width: number
  height: number
}

export type BrowserSessionState = 'open' | 'closed'
export type BrowserProfileMode = 'ephemeral' | 'persistent'
export type BrowserProfileScope = 'workspace' | 'project' | 'conversation' | 'session'

export const BROWSER_PROFILE_SCOPES: readonly BrowserProfileScope[] = [
  'workspace',
  'project',
  'conversation',
  'session',
]

function normalizeProfileScope(value: unknown, fallback: BrowserProfileScope = 'conversation'): BrowserProfileScope {
  return value === 'workspace' || value === 'project' || value === 'conversation' || value === 'session'
    ? value
    : fallback
}

export interface BrowserProfileView {
  mode: BrowserProfileMode
  scope: BrowserProfileScope
  key: string | null
  persistent: boolean
  keepOnClose: boolean
  retained: boolean
}

export interface BrowserTabView {
  tabId: string
  title: string
  url: string
  loading: boolean
  canGoBack: boolean
  canGoForward: boolean
  active: boolean
  createdAt: string
  profileId: string | null
  annotationsCount: number
}

export interface BrowserDeviceState {
  name: string | null
  width: number
  height: number
  deviceScaleFactor: number
  isMobile: boolean
  hasTouch: boolean
  userAgent: string | null
}

export interface BrowserDownloadRecord {
  id: string
  browserId: string
  tabId: string | null
  url: string
  suggestedFilename: string | null
  targetPath: string | null
  state: 'pending' | 'approved' | 'completed' | 'canceled' | 'failed'
  bytes: number | null
  createdAt: string
  updatedAt: string
}

export interface BrowserDownloadEvent {
  browserId: string
  guid: string
  phase: 'begin' | 'progress' | 'completed' | 'canceled' | 'failed'
  url: string
  suggestedFilename: string
  tabId: string | null
  receivedBytes?: number
  totalBytes?: number
  bytes?: number
  filePath?: string | null
}

export interface BrowserActionExecutionOptions {
  /** Canonical/absolute roots allowed for upload actions (computed by StudioBrowserService). */
  allowedUploadRoots?: readonly string[]
}

export interface BrowserAnnotationView {
  id: string
  browserId: string
  tabId: string
  body: string
  url: string | null
  selectedRef: string | null
  createdBy: string
  createdAt: string
  resolvedAt: string | null
}

export interface BrowserSnapshotBounds {
  x: number
  y: number
  width: number
  height: number
}

export interface BrowserSnapshotNode {
  ref: string
  role: string
  name: string
  value: string | null
  description: string | null
  bounds: BrowserSnapshotBounds | null
  disabled: boolean
  checked: boolean | 'mixed' | null
  focused: boolean
  children: BrowserSnapshotNode[]
}

export interface BrowserSnapshotView {
  tabId: string
  snapshotRevision: number
  nodes: BrowserSnapshotNode[]
  truncated: boolean
  nextDepth: number | null
  annotations?: BrowserAnnotationView[]
}

export interface BrowserActionResult {
  view: BrowserView
  result?: unknown
  snapshot?: BrowserSnapshotView
}

export interface BrowserSnapshotQuery {
  tabId?: string
  depth?: number
  maxNodes?: number
}

export interface BrowserElementBox {
  x: number
  y: number
  width: number
  height: number
}

export interface BrowserElementSnapshot {
  tabId: string
  url: string
  title: string
  tag: string
  text: string
  outerHTML: string
  attributes: Record<string, string>
  boundingBox: BrowserElementBox
  capturedAt: string
}

export interface BrowserFrameMetadata {
  timestamp: number
  offsetTop: number
  pageScaleFactor: number
  deviceWidth: number
  deviceHeight: number
  scrollOffsetX: number
  scrollOffsetY: number
}

export interface BrowserLiveFrame {
  data: Buffer
  sequence: number
  revision: number
  mimeType: string
  etag: string
  tabId: string
  capturedAt: string
  metadata: BrowserFrameMetadata
}

export interface BrowserLiveFrameResult {
  frame: BrowserLiveFrame | null
  pageRevision: number
}

export interface BrowserView {
  browserId: string
  pageRevision: number
  title: string
  url: string
  loading: boolean
  state: BrowserSessionState
  canGoBack: boolean
  canGoForward: boolean
  viewport: BrowserViewport
  error: string | null
  createdAt: string
  updatedAt: string
  closedAt: string | null
  tabs: BrowserTabView[]
  activeTabId: string | null
  profile: BrowserProfileView
  selectedElement: BrowserElementSnapshot | null
  /** Exact loopback origin approved for this live session only (never persisted). */
  localPreviewOrigin: string | null
  workspaceId: string | null
  spaceId: string | null
  projectId: string | null
  worktreePath: string | null
  ownerSessionId: string | null
  runtime: 'managed' | 'system'
  runtimeKind: 'managed' | 'system'
  runtimeVersion: string | null
  profileId: string | null
  snapshotRevision: number
  lastActor: string | null
  annotations?: BrowserAnnotationView[]
  annotationsCount?: number
  device?: BrowserDeviceState | null
}

export type BrowserConsoleLevel = 'debug' | 'log' | 'info' | 'warning' | 'error'

export interface BrowserConsoleRecord {
  seq: number
  kind: 'console'
  pageRevision: number
  tabId?: string
  level: BrowserConsoleLevel
  text: string
  url: string | null
  lineNumber: number | null
  source: 'console' | 'exception' | 'log'
  timestamp: string
}

export interface BrowserNetworkRecord {
  seq: number
  kind: 'network'
  pageRevision: number
  tabId?: string
  url: string
  method: string
  resourceType: string | null
  status: number | null
  statusText: string | null
  mimeType: string | null
  durationMs: number | null
  failed: boolean
  errorText: string | null
  redirected: boolean
  timestamp: string
}

export type BrowserRecord = BrowserConsoleRecord | BrowserNetworkRecord

export interface BrowserRecordsQuery {
  after?: number
  kind?: 'all' | 'console' | 'network'
  limit?: number
}

export interface BrowserRecordsResult {
  records: BrowserRecord[]
  nextAfter: number
  latestSeq: number
  dropped: number
}

export interface BrowserCreateOptions {
  profileMode?: BrowserProfileMode
  profileScope?: BrowserProfileScope
  /** Scope key when profileScope is not 'conversation'. */
  profileKey?: string
  keepProfileOnClose?: boolean
  /** Operator explicitly confirms local preview for the initial exact loopback origin. */
  allowLocalPreview?: boolean
  /** Explicit executable resolved by managed runtime policy (or null for legacy discovery). */
  executable?: BrowserExecutable
  /** Explicit persistent profile directory under the controlled profile root. */
  persistentProfileDir?: string | null
  viewport?: BrowserViewport
  /** Allow downloads into the controlled session download directory (default false/legacy deny). */
  allowDownloads?: boolean
}

export type BrowserSessionAction = Exclude<
  BrowserActionInput,
  { action: 'close' } | { action: 'clearData' }
>

export interface BrowserElementActionTarget {
  elementRef?: string
  selector?: string
}

export type BrowserActionInput =
  | { action: 'navigate'; url: string; allowLocalPreview?: boolean; pageRevision?: number }
  | { action: 'back'; pageRevision?: number }
  | { action: 'forward'; pageRevision?: number }
  | { action: 'reload'; pageRevision?: number }
  | {
      action: 'click'
      x?: number
      y?: number
      elementRef?: string
      selector?: string
      button?: 'left' | 'right' | 'middle'
      pageRevision?: number
      snapshotRevision?: number
    }
  | {
      action: 'dblclick'
      x?: number
      y?: number
      elementRef?: string
      selector?: string
      button?: 'left' | 'right' | 'middle'
      pageRevision?: number
      snapshotRevision?: number
    }
  | {
      action: 'hover'
      x?: number
      y?: number
      elementRef?: string
      selector?: string
      button?: 'left' | 'right' | 'middle'
      pageRevision?: number
      snapshotRevision?: number
    }
  | { action: 'drag'; x: number; y: number; toX: number; toY: number; button?: 'left' | 'right' | 'middle'; pageRevision?: number }
  | {
      action: 'type'
      text: string
      elementRef?: string
      selector?: string
      pageRevision?: number
      snapshotRevision?: number
    }
  | { action: 'key'; key: string; modifiers?: string[]; pageRevision?: number }
  | { action: 'shortcut'; key: string; modifiers?: string[]; pageRevision?: number }
  | {
      action: 'scroll'
      x?: number
      y?: number
      deltaX?: number
      deltaY?: number
      elementRef?: string
      selector?: string
      pageRevision?: number
      snapshotRevision?: number
    }
  | { action: 'inspect'; x: number; y: number; pageRevision?: number }
  | { action: 'newTab'; url?: string; allowLocalPreview?: boolean; pageRevision?: number }
  | { action: 'switchTab'; tabId: string; pageRevision?: number }
  | { action: 'closeTab'; tabId?: string; pageRevision?: number }
  | { action: 'close'; keepProfile?: boolean; pageRevision?: number }
  | { action: 'clearData'; pageRevision?: number }
  | { action: 'fill'; elementRef?: string; selector?: string; value: string; pageRevision?: number; snapshotRevision?: number }
  | { action: 'select'; elementRef?: string; selector?: string; value: string; pageRevision?: number; snapshotRevision?: number }
  | { action: 'check'; elementRef?: string; selector?: string; pageRevision?: number; snapshotRevision?: number }
  | { action: 'uncheck'; elementRef?: string; selector?: string; pageRevision?: number; snapshotRevision?: number }
  | { action: 'focus'; elementRef?: string; selector?: string; pageRevision?: number; snapshotRevision?: number }
  | { action: 'clear'; elementRef?: string; selector?: string; pageRevision?: number; snapshotRevision?: number }
  | { action: 'scrollIntoView'; elementRef?: string; selector?: string; pageRevision?: number; snapshotRevision?: number }
  | { action: 'mouseMove'; x: number; y: number; button?: 'left' | 'right' | 'middle'; pageRevision?: number }
  | { action: 'mouseDown'; x: number; y: number; button?: 'left' | 'right' | 'middle'; pageRevision?: number }
  | { action: 'mouseUp'; x: number; y: number; button?: 'left' | 'right' | 'middle'; pageRevision?: number }
  | { action: 'wheel'; x?: number; y?: number; deltaX?: number; deltaY?: number; pageRevision?: number }
  | { action: 'snapshot'; tabId?: string; depth?: number; maxNodes?: number; pageRevision?: number }
  | {
      action: 'get'
      what: 'text' | 'html' | 'value' | 'url' | 'title' | 'attr'
      elementRef?: string
      selector?: string
      attr?: string
      pageRevision?: number
      snapshotRevision?: number
    }
  | {
      action: 'is'
      what: 'visible' | 'enabled' | 'checked'
      elementRef?: string
      selector?: string
      pageRevision?: number
      snapshotRevision?: number
    }
  | { action: 'eval'; expression: string; awaitPromise?: boolean; pageRevision?: number }
  | { action: 'setViewport'; width: number; height: number; deviceScaleFactor?: number; pageRevision?: number }
  | { action: 'screenshot'; format?: 'png' | 'jpeg'; pageRevision?: number }
  | {
      action: 'setDevice'
      name?: string
      width?: number
      height?: number
      userAgent?: string
      isMobile?: boolean
      hasTouch?: boolean
      deviceScaleFactor?: number
      pageRevision?: number
    }
  | { action: 'setOffline'; offline: boolean; pageRevision?: number }
  | { action: 'setHeaders'; headers: Record<string, string>; pageRevision?: number }
  | {
      action: 'setMedia'
      colorScheme?: 'light' | 'dark' | 'no-preference'
      reducedMotion?: 'reduce' | 'no-preference'
      pageRevision?: number
    }
  | { action: 'storageLocalGet'; key: string; pageRevision?: number }
  | { action: 'storageLocalSet'; key: string; value: unknown; pageRevision?: number }
  | { action: 'storageLocalClear'; pageRevision?: number }
  | { action: 'storageSessionGet'; key: string; pageRevision?: number }
  | { action: 'storageSessionSet'; key: string; value: unknown; pageRevision?: number }
  | { action: 'storageSessionClear'; pageRevision?: number }
  | { action: 'dialogRespond'; accept: boolean; promptText?: string; pageRevision?: number }
  | {
      action: 'upload'
      elementRef?: string
      selector?: string
      paths: string[]
      pageRevision?: number
      snapshotRevision?: number
    }
  | { action: 'download'; pageRevision?: number }

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

function capText(value: string, max = BROWSER_MAX_TEXT_LENGTH): string {
  return value.length > max ? `${value.slice(0, max)}…` : value
}

function isoFromTimestamp(timestamp: unknown): string {
  if (typeof timestamp === 'number' && Number.isFinite(timestamp) && timestamp > 0) {
    // Runtime.Timestamp is milliseconds since epoch; Network timestamps are seconds.
    const ms = timestamp > 1e11 ? timestamp : timestamp * 1000
    const date = new Date(ms)
    if (!Number.isNaN(date.getTime())) return date.toISOString()
  }
  return nowIso()
}

function remoteObjectText(raw: unknown): string {
  if (raw === null) return 'null'
  if (typeof raw !== 'object') return String(raw)
  const obj = raw as Record<string, unknown>
  if ('value' in obj) {
    const value = obj.value
    if (typeof value === 'string') return value
    if (value === undefined) return 'undefined'
    if (value === null) return 'null'
    try {
      return typeof value === 'object' ? JSON.stringify(value) : String(value)
    } catch {
      return String(value)
    }
  }
  if (typeof obj.unserializableValue === 'string') return obj.unserializableValue
  if (typeof obj.description === 'string' && obj.description) return obj.description
  if (obj.type === 'undefined') return 'undefined'
  return typeof obj.type === 'string' ? obj.type : ''
}

function normalizeFrameMetadata(raw: unknown): BrowserFrameMetadata {
  const source = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const numberValue = (value: unknown, fallback = 0): number =>
    typeof value === 'number' && Number.isFinite(value) ? value : fallback
  return {
    timestamp: numberValue(source.timestamp),
    offsetTop: numberValue(source.offsetTop),
    pageScaleFactor: numberValue(source.pageScaleFactor, 1),
    deviceWidth: numberValue(source.deviceWidth),
    deviceHeight: numberValue(source.deviceHeight),
    scrollOffsetX: numberValue(source.scrollOffsetX),
    scrollOffsetY: numberValue(source.scrollOffsetY),
  }
}

function processAlive(child: ChildProcess | null): boolean {
  if (!child) return false
  return child.exitCode === null && child.signalCode === null
}

async function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (!processAlive(child)) return true
  return new Promise<boolean>((resolve) => {
    let settled = false
    const finish = (value: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.off('exit', onExit)
      resolve(value)
    }
    const onExit = () => finish(true)
    const timer = setTimeout(() => finish(!processAlive(child)), timeoutMs)
    child.once('exit', onExit)
  })
}

/** Forcefully kills the browser process and every child renderer/GPU process. */
export async function killBrowserProcessTree(child: ChildProcess | null): Promise<void> {
  if (!child || !child.pid || !processAlive(child)) return
  const pid = child.pid
  if (process.platform === 'win32') {
    await new Promise<void>((resolve) => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(finish, 4_000)
      try {
        const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
        })
        killer.once('error', () => {
          try {
            child.kill('SIGKILL')
          } catch {
            // ignore
          }
          finish()
        })
        killer.once('exit', finish)
      } catch {
        try {
          child.kill('SIGKILL')
        } catch {
          // ignore
        }
        finish()
      }
    })
  } else {
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {
      try {
        child.kill('SIGKILL')
      } catch {
        // ignore
      }
    }
  }
  const exited = await waitForExit(child, 4_000)
  if (!exited) {
    try {
      child.kill('SIGKILL')
    } catch {
      // ignore
    }
    await waitForExit(child, 1_500)
  }
}

async function removeProfileDirectory(dir: string | null): Promise<void> {
  if (!dir) return
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      await fs.promises.rm(dir, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 120,
      })
    } catch {
      // Retry below; Windows can hold profile locks for a moment after exit.
    }
    if (!fs.existsSync(dir)) return
    await delay(180)
  }
}

// ---------------------------------------------------------------------------
// Controlled profile paths (data-dir friendly, never the system profile)
// ---------------------------------------------------------------------------

function systemBrowserProfileRoots(): string[] {
  const home = os.homedir()
  const local = process.env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local')
  const roots =
    process.platform === 'win32'
      ? [
          path.join(local, 'Microsoft', 'Edge', 'User Data'),
          path.join(local, 'Google', 'Chrome', 'User Data'),
          path.join(local, 'Chromium', 'User Data'),
        ]
      : process.platform === 'darwin'
        ? [
            path.join(home, 'Library', 'Application Support', 'Google', 'Chrome'),
            path.join(home, 'Library', 'Application Support', 'Microsoft Edge'),
            path.join(home, 'Library', 'Application Support', 'Chromium'),
          ]
        : [
            path.join(home, '.config', 'google-chrome'),
            path.join(home, '.config', 'chromium'),
            path.join(home, '.config', 'microsoft-edge'),
          ]
  return roots.map((entry) => path.resolve(entry))
}

function assertSafeBrowserProfileRoot(profileRoot: string): string {
  const resolved = path.resolve(profileRoot)
  const root = path.parse(resolved).root
  if (!profileRoot || !profileRoot.trim() || resolved === root) {
    throw new BrowserRuntimeError(
      400,
      'VALIDATION_ERROR',
      '浏览器 profile 根目录不合法。',
      'The browser profile root is not valid.',
      { field: 'profileRoot' },
    )
  }
  if (resolved === path.resolve(os.homedir())) {
    throw new BrowserRuntimeError(
      400,
      'VALIDATION_ERROR',
      '浏览器 profile 不能直接使用用户主目录。',
      'The browser profile root must not be the user home directory.',
      { field: 'profileRoot' },
    )
  }
  const candidates = new Set<string>([resolved])
  try {
    if (fs.existsSync(resolved)) candidates.add(path.resolve(fs.realpathSync.native(resolved)))
  } catch {
    // ignore realpath failures; the path may not exist yet
  }
  for (const candidate of candidates) {
    for (const forbidden of systemBrowserProfileRoots()) {
      if (isInside(forbidden, candidate)) {
        throw new BrowserRuntimeError(
          400,
          'VALIDATION_ERROR',
          '禁止使用系统浏览器 profile 目录；请使用数据目录下的受控 profile 路径。',
          'The system browser profile directory is forbidden; use a controlled profile path under the data directory.',
          { field: 'profileRoot', reason: 'system-profile' },
        )
      }
    }
  }
  return resolved
}

export function resolveBrowserProfileDir(
  profileRoot: string,
  scope: BrowserProfileScope,
  key: string,
): string {
  const root = assertSafeBrowserProfileRoot(profileRoot)
  if (scope !== 'conversation' && scope !== 'project' && scope !== 'workspace' && scope !== 'session') {
    throw new BrowserRuntimeError(400, 'VALIDATION_ERROR', '不支持的 profile 作用域。', 'Unsupported profile scope.', {
      field: 'profileScope',
    })
  }
  const trimmed = typeof key === 'string' ? key.trim() : ''
  if (!trimmed || trimmed.length > BROWSER_MAX_PROFILE_KEY_LENGTH || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new BrowserRuntimeError(
      400,
      'VALIDATION_ERROR',
      'profile 标识不合法或过长。',
      'The profile key is invalid or too long.',
      { field: 'profileKey', maxLength: BROWSER_MAX_PROFILE_KEY_LENGTH },
    )
  }
  const digest = sha256(`${scope}:${trimmed}`).slice(0, 32)
  const target = path.resolve(root, 'persistent', scope, digest)
  if (target === root || !isInside(root, target)) {
    throw new BrowserRuntimeError(
      400,
      'VALIDATION_ERROR',
      'profile 路径不在受控根目录内。',
      'The profile path escapes the controlled root.',
      { field: 'profileRoot' },
    )
  }
  return target
}

async function ensureControlledProfileDirectory(root: string, target: string): Promise<void> {
  const resolvedRoot = assertSafeBrowserProfileRoot(root)
  const resolvedTarget = path.resolve(target)
  if (resolvedTarget === resolvedRoot || !isInside(resolvedRoot, resolvedTarget)) {
    throw new BrowserRuntimeError(
      400,
      'VALIDATION_ERROR',
      'profile 路径不在受控根目录内。',
      'The profile path escapes the controlled root.',
      { field: 'profileRoot' },
    )
  }
  await fs.promises.mkdir(resolvedRoot, { recursive: true })
  const rootStat = await fs.promises.lstat(resolvedRoot).catch(() => null)
  if (rootStat?.isSymbolicLink()) {
    throw new BrowserRuntimeError(
      400,
      'VALIDATION_ERROR',
      'profile 根目录不能是符号链接。',
      'The profile root must not be a symbolic link.',
      { field: 'profileRoot' },
    )
  }
  const realRoot = await fs.promises.realpath(resolvedRoot)
  const relative = path.relative(resolvedRoot, resolvedTarget)
  let cursor = resolvedRoot
  for (const part of relative.split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, part)
    const stat = await fs.promises.lstat(cursor).catch(() => null)
    if (!stat) {
      await fs.promises.mkdir(cursor)
      continue
    }
    if (stat.isSymbolicLink()) {
      throw new BrowserRuntimeError(
        400,
        'VALIDATION_ERROR',
        'profile 路径不能包含符号链接。',
        'The profile path must not contain symbolic links.',
        { field: 'profileRoot' },
      )
    }
    if (!stat.isDirectory()) {
      throw new BrowserRuntimeError(
        400,
        'VALIDATION_ERROR',
        'profile 路径被普通文件占用。',
        'The profile path is occupied by a regular file.',
        { field: 'profileRoot' },
      )
    }
  }
  const realTarget = await fs.promises.realpath(resolvedTarget)
  if (realTarget === realRoot || !isInside(realRoot, realTarget)) {
    throw new BrowserRuntimeError(
      400,
      'VALIDATION_ERROR',
      'profile 路径越过了受控根目录。',
      'The profile path escapes the controlled root after resolving links.',
      { field: 'profileRoot' },
    )
  }
}

async function removeControlledProfileDirectory(root: string, directory: string | null): Promise<void> {
  if (!directory) return
  const resolvedRoot = path.resolve(root)
  const resolvedDir = path.resolve(directory)
  if (resolvedDir === resolvedRoot || !isInside(resolvedRoot, resolvedDir)) return
  try {
    const stat = await fs.promises.lstat(resolvedDir)
    if (stat.isSymbolicLink()) {
      await fs.promises.unlink(resolvedDir).catch(() => undefined)
      return
    }
    const realRoot = await fs.promises.realpath(resolvedRoot).catch(() => resolvedRoot)
    const realDir = await fs.promises.realpath(resolvedDir).catch(() => null)
    if (realDir && (realDir === realRoot || !isInside(realRoot, realDir))) return
  } catch {
    // Missing directory: nothing to clean.
    return
  }
  await removeProfileDirectory(resolvedDir)
  // Prune empty persistent/<scope> parents, but never the configured root.
  let parent = path.dirname(resolvedDir)
  while (parent !== resolvedRoot && isInside(resolvedRoot, parent)) {
    try {
      const remaining = await fs.promises.readdir(parent)
      if (remaining.length > 0) break
      await fs.promises.rmdir(parent)
    } catch {
      break
    }
    parent = path.dirname(parent)
  }
}

async function directorySizeUpTo(
  directory: string,
  limitBytes: number,
  budget: { remaining: number },
): Promise<number> {
  if (budget.remaining <= 0) return limitBytes + 1
  let entries: fs.Dirent[]
  try {
    entries = await fs.promises.readdir(directory, { withFileTypes: true })
  } catch {
    return 0
  }
  let total = 0
  for (const entry of entries) {
    if (budget.remaining <= 0) return total
    const full = path.join(directory, entry.name)
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) {
      total += await directorySizeUpTo(full, limitBytes, budget)
    } else if (entry.isFile()) {
      try {
        const stat = await fs.promises.lstat(full)
        total += stat.size
      } catch {
        // File may disappear while Chromium updates its profile.
      }
    }
    budget.remaining = limitBytes - total
    if (total > limitBytes) return total
  }
  return total
}

async function assertProfileSizeWithinLimit(directory: string, maxBytes: number): Promise<void> {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return
  const budget = { remaining: maxBytes }
  const size = await directorySizeUpTo(directory, maxBytes, budget)
  if (size > maxBytes) {
    throw new BrowserRuntimeError(
      413,
      'REQUEST_TOO_LARGE',
      `浏览器 profile 数据超过上限（${maxBytes} 字节），请清除会话数据后重试。`,
      `The browser profile exceeds the size limit (${maxBytes} bytes); clear the session data and try again.`,
      { field: 'profileData', maxBytes, observedBytes: size },
    )
  }
}

// ---------------------------------------------------------------------------
// Element snapshot sanitization
// ---------------------------------------------------------------------------

const SENSITIVE_ATTRIBUTE_NAME =
  /(?:^|[_-])(?:pass(?:word|wd)?|pwd|secret|token|auth(?:orization)?|cookie|session|otp|api[_-]?key|access[_-]?key|private[_-]?key|credential)s?(?:$|[_-])/i

function redactSensitiveText(input: string): string {
  let text = input
  text = text.replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, '$1••••')
  text = text.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g, '••••')
  text = text.replace(
    /\b(password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|authorization|cookie|session(?:id)?)\b(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/gi,
    (_match, name: string, separator: string) => `${name}${separator}••••`,
  )
  text = text.replace(
    /\b([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g,
    '$1***@$2',
  )
  return text
}

function maskValue(): string {
  return '••••••'
}

function sanitizeAttribute(
  name: string,
  value: string,
  tag: string,
  attributes: Record<string, string>,
): string {
  const lower = name.toLowerCase()
  if (SENSITIVE_ATTRIBUTE_NAME.test(lower)) return maskValue()
  if (lower === 'value') {
    const type = (attributes.type ?? '').toLowerCase()
    const classAndName = `${attributes.name ?? ''} ${attributes.id ?? ''} ${attributes.autocomplete ?? ''}`
    if (tag === 'input' && (type === 'password' || /pass|secret|token/i.test(classAndName))) return maskValue()
  }
  if (lower === 'style') return capText(redactSensitiveText(value), 200)
  return capText(redactSensitiveText(value), 200)
}

function sanitizeOuterHtml(
  rawHtml: string,
  tag: string,
  attributes: Record<string, string>,
): string {
  const passwordContext =
    tag === 'input' &&
    ((attributes.type ?? '').toLowerCase() === 'password' ||
      /pass|secret|token/i.test(`${attributes.name ?? ''} ${attributes.id ?? ''}`))
  let html = rawHtml
  html = html.replace(
    /(\s)([a-zA-Z_:][-a-zA-Z0-9_:.]*)(\s*=\s*)(["'])([\s\S]*?)\4/g,
    (match, space: string, name: string, equals: string, quote: string, value: string) => {
      const lowerName = name.toLowerCase()
      if (SENSITIVE_ATTRIBUTE_NAME.test(lowerName) || (lowerName === 'value' && passwordContext)) {
        return `${space}${name}${equals}${quote}${maskValue()}${quote}`
      }
      return `${space}${name}${equals}${quote}${capText(redactSensitiveText(value), 200)}${quote}`
    },
  )
  html = redactSensitiveText(html)
  // Drop script/style bodies from the summary so page code cannot bloat the excerpt.
  html = html.replace(/<(script|style)\b([^>]*)>[\s\S]*?<\/\1>/gi, '<$1$2>[…]</$1>')
  return capText(html.replace(/\s+/g, ' ').trim(), BROWSER_MAX_ELEMENT_HTML)
}

// ---------------------------------------------------------------------------
// Minimal Chrome DevTools Protocol client (Node built-in WebSocket)
// ---------------------------------------------------------------------------

interface CdpPending {
  resolve: (value: any) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
  method: string
}

class CdpClient {
  private readonly pending = new Map<number, CdpPending>()
  private readonly listeners = new Map<string, Set<(params: any) => void>>()
  private readonly closeListeners = new Set<() => void>()
  private nextId = 1
  private closed = false
  private readonly ws: WebSocket

  private constructor(ws: WebSocket) {
    this.ws = ws
  }

  static connect(url: string, timeoutMs = 10_000): Promise<CdpClient> {
    return new Promise<CdpClient>((resolve, reject) => {
      let socket: WebSocket
      try {
        socket = new WebSocket(url)
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)))
        return
      }
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        try {
          socket.close()
        } catch {
          // ignore
        }
        reject(new Error(`连接浏览器 DevTools 超时（${timeoutMs}ms）。`))
      }, timeoutMs)
      const onOpen = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        socket.removeEventListener('error', onError)
        resolve(new CdpClient(socket))
      }
      const onError = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(new Error('无法连接浏览器 DevTools WebSocket。'))
      }
      socket.addEventListener('open', onOpen)
      socket.addEventListener('error', onError)
    })
  }

  attach(): void {
    this.ws.addEventListener('message', (event) => {
      const raw =
        typeof event.data === 'string'
          ? event.data
          : event.data instanceof ArrayBuffer
            ? Buffer.from(event.data).toString('utf8')
            : Buffer.from(event.data as ArrayBufferLike).toString('utf8')
      let message: any
      try {
        message = JSON.parse(raw)
      } catch {
        return
      }
      if (typeof message.id === 'number') {
        const pending = this.pending.get(message.id)
        if (!pending) return
        this.pending.delete(message.id)
        clearTimeout(pending.timer)
        if (message.error) {
          const detail = message.error.message ?? 'unknown CDP error'
          pending.reject(new Error(`CDP ${pending.method} 失败：${detail}`))
        } else {
          pending.resolve(message.result ?? {})
        }
        return
      }
      if (typeof message.method === 'string') {
        const handlers = this.listeners.get(message.method)
        if (handlers) {
          for (const handler of [...handlers]) {
            try {
              handler(message.params ?? {})
            } catch {
              // Handler failures must never take down the CDP reader.
            }
          }
        }
      }
    })
    this.ws.addEventListener('close', () => {
      this.closed = true
      for (const [, pending] of this.pending) {
        clearTimeout(pending.timer)
        pending.reject(new Error(`CDP 连接已关闭（${pending.method}）。`))
      }
      this.pending.clear()
      for (const listener of [...this.closeListeners]) {
        try {
          listener()
        } catch {
          // ignore
        }
      }
    })
    this.ws.addEventListener('error', () => {
      // The close event that follows performs the cleanup.
    })
  }

  send<T = any>(method: string, params: Record<string, unknown> = {}, timeoutMs = 10_000): Promise<T> {
    if (this.closed || this.ws.readyState !== 1) {
      return Promise.reject(new Error(`CDP 连接不可用（${method}）。`))
    }
    const id = this.nextId
    this.nextId += 1
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP ${method} 超时（${timeoutMs}ms）。`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer, method })
      try {
        this.ws.send(JSON.stringify({ id, method, params }))
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  on(method: string, handler: (params: any) => void): () => void {
    let set = this.listeners.get(method)
    if (!set) {
      set = new Set()
      this.listeners.set(method, set)
    }
    set.add(handler)
    return () => {
      set?.delete(handler)
    }
  }

  onClose(handler: () => void): void {
    this.closeListeners.add(handler)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    try {
      this.ws.close()
    } catch {
      // ignore
    }
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer)
      pending.reject(new Error(`CDP 连接已关闭（${pending.method}）。`))
    }
    this.pending.clear()
  }
}

// ---------------------------------------------------------------------------
// Keyboard shortcuts
// ---------------------------------------------------------------------------

interface KeyDefinition {
  key: string
  code: string
  vk: number
  text?: string
}

const NAMED_KEYS: Record<string, KeyDefinition> = {
  enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  return: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  tab: { key: 'Tab', code: 'Tab', vk: 9 },
  escape: { key: 'Escape', code: 'Escape', vk: 27 },
  esc: { key: 'Escape', code: 'Escape', vk: 27 },
  backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  delete: { key: 'Delete', code: 'Delete', vk: 46 },
  insert: { key: 'Insert', code: 'Insert', vk: 45 },
  space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
  spacebar: { key: ' ', code: 'Space', vk: 32, text: ' ' },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  up: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  down: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  left: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  right: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  home: { key: 'Home', code: 'Home', vk: 36 },
  end: { key: 'End', code: 'End', vk: 35 },
  pageup: { key: 'PageUp', code: 'PageUp', vk: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', vk: 34 },
}

for (let index = 1; index <= 12; index += 1) {
  NAMED_KEYS[`f${index}`] = { key: `F${index}`, code: `F${index}`, vk: 111 + index }
}

const SHIFTED_SYMBOLS: Record<string, string> = {
  '1': '!',
  '2': '@',
  '3': '#',
  '4': '$',
  '5': '%',
  '6': '^',
  '7': '&',
  '8': '*',
  '9': '(',
  '0': ')',
  '-': '_',
  '=': '+',
  '[': '{',
  ']': '}',
  '\\': '|',
  ';': ':',
  "'": '"',
  ',': '<',
  '.': '>',
  '/': '?',
  '`': '~',
}

const MODIFIER_BITS = { alt: 1, ctrl: 2, meta: 4, shift: 8 } as const

const MODIFIER_ALIASES: Record<string, keyof typeof MODIFIER_BITS> = {
  alt: 'alt',
  option: 'alt',
  control: 'ctrl',
  ctrl: 'ctrl',
  meta: 'meta',
  cmd: 'meta',
  command: 'meta',
  super: 'meta',
  win: 'meta',
  shift: 'shift',
}

interface ParsedShortcut {
  key: string
  code: string
  vk: number
  text?: string
  modifiers: number
}

export function parseKeyboardShortcut(expression: string): ParsedShortcut {
  const raw = typeof expression === 'string' ? expression.trim() : ''
  if (!raw) {
    throw new BrowserRuntimeError(400, 'VALIDATION_ERROR', '快捷键不能为空。', 'Shortcut must not be empty.', {
      field: 'key',
    })
  }
  if (raw.length > 100) {
    throw new BrowserRuntimeError(400, 'VALIDATION_ERROR', '快捷键过长。', 'Shortcut is too long.', {
      field: 'key',
    })
  }
  let modifiers = 0
  let keyToken = raw
  if (raw.length > 1) {
    const parts = raw.split('+')
    if (parts.some((part) => part.length === 0)) {
      // Allow a trailing literal "+" (e.g. "Ctrl++") by trimming the last empty part once.
      if (raw.endsWith('++') && parts.length >= 2) {
        parts.pop()
        parts[parts.length - 1] = '+'
      } else {
        throw new BrowserRuntimeError(
          400,
          'VALIDATION_ERROR',
          `无法解析快捷键 ${raw}。`,
          `Unable to parse shortcut ${raw}.`,
          { field: 'key', value: raw },
        )
      }
    }
    if (parts.length > 1) {
      const last = parts[parts.length - 1] ?? ''
      keyToken = last
      for (const token of parts.slice(0, -1)) {
        const mod = MODIFIER_ALIASES[token.toLowerCase()]
        if (!mod) {
          throw new BrowserRuntimeError(
            400,
            'VALIDATION_ERROR',
            `不支持的修饰键 ${token}。`,
            `Unsupported modifier key ${token}.`,
            { field: 'key', value: raw },
          )
        }
        modifiers |= MODIFIER_BITS[mod]
      }
      if (modifiers === 0) {
        throw new BrowserRuntimeError(
          400,
          'VALIDATION_ERROR',
          `无法解析快捷键 ${raw}。`,
          `Unable to parse shortcut ${raw}.`,
          { field: 'key', value: raw },
        )
      }
    }
  }
  const lower = keyToken.toLowerCase()
  const named = NAMED_KEYS[lower]
  const ctrlLike = (modifiers & (MODIFIER_BITS.ctrl | MODIFIER_BITS.meta | MODIFIER_BITS.alt)) !== 0
  if (named) {
    const def: ParsedShortcut = {
      key: named.key,
      code: named.code,
      vk: named.vk,
      modifiers,
    }
    if (named.text !== undefined && !ctrlLike) def.text = named.text
    return def
  }
  if ([...keyToken].length === 1) {
    const shift = (modifiers & MODIFIER_BITS.shift) !== 0
    let char = keyToken
    let code = ''
    let vk = 0
    if (/[a-z]/i.test(char)) {
      const upper = char.toUpperCase()
      code = `Key${upper}`
      vk = upper.charCodeAt(0)
      char = shift ? upper : char.toLowerCase()
    } else if (/[0-9]/.test(char)) {
      code = `Digit${char}`
      vk = char.charCodeAt(0)
      if (shift) {
        const shiftedDigit = SHIFTED_SYMBOLS[char]
        if (typeof shiftedDigit === 'string') char = shiftedDigit
      }
    } else {
      const shifted = shift ? SHIFTED_SYMBOLS[char] : undefined
      if (typeof shifted === 'string') char = shifted
    }
    const def: ParsedShortcut = { key: char, code, vk, modifiers }
    if (!ctrlLike) def.text = char
    return def
  }
  throw new BrowserRuntimeError(
    400,
    'VALIDATION_ERROR',
    `不支持的按键 ${raw}。`,
    `Unsupported key ${raw}.`,
    { field: 'key', value: raw },
  )
}

function composeKeyExpression(key: string, modifiers?: string[]): string {
  const trimmed = typeof key === 'string' ? key.trim() : ''
  if (!modifiers || modifiers.length === 0) return key
  if (!trimmed) {
    throw new BrowserRuntimeError(400, 'VALIDATION_ERROR', '快捷键不能为空。', 'Shortcut must not be empty.', { field: 'key' })
  }
  if (trimmed.includes('+')) {
    throw new BrowserRuntimeError(
      400,
      'VALIDATION_ERROR',
      'key 已包含修饰键时不能再单独提供 modifiers。',
      'Do not pass modifiers when key already contains a chord.',
      { field: 'modifiers' },
    )
  }
  const cleaned = modifiers.map((entry) => (typeof entry === 'string' ? entry.trim() : '')).filter(Boolean)
  if (cleaned.length === 0) return trimmed
  if (cleaned.length > 4) {
    throw new BrowserRuntimeError(400, 'VALIDATION_ERROR', 'modifiers 最多允许 4 个修饰键。', 'At most 4 modifiers are allowed.', {
      field: 'modifiers',
    })
  }
  return `${cleaned.join('+')}+${trimmed}`
}

// ---------------------------------------------------------------------------
// Browser session
// ---------------------------------------------------------------------------

export interface BrowserSessionOptions {
  id: string
  conversationId: string
  executable: BrowserExecutable
  profileRoot: string
  viewport?: BrowserViewport
  launchTimeoutMs?: number
  actionTimeoutMs?: number
  loadWaitTimeoutMs?: number
  profileMode?: BrowserProfileMode
  profileScope?: BrowserProfileScope
  profileKey?: string | null
  persistentProfileDir?: string | null
  keepProfileOnClose?: boolean
  urlPolicy?: BrowserUrlPolicy
  maxProfileBytes?: number
  initialLocalPreviewOrigin?: string | null
  allowDownloads?: boolean
  downloadDir?: string | null
  disableSandbox?: boolean
  onDownload?: (event: BrowserDownloadEvent) => void
  onUpdate?: (session: BrowserSession) => void
  onUnexpectedClose?: (session: BrowserSession) => void
}

interface PendingDialog {
  tabId: string
  type: string
  message: string
  defaultPrompt: string
  url: string | null
  openedAt: string
}

interface PendingNetwork {
  record: BrowserNetworkRecord
  startedAt: number
}

interface BrowserTab {
  tabId: string
  targetId: string
  cdp: CdpClient
  url: string
  title: string
  loading: boolean
  canGoBack: boolean
  canGoForward: boolean
  mainFrameId: string | null
  loadStartedCounter: number
  createdAt: string
  updatedAt: string
  closing: boolean
  error: string | null
  pendingNetwork: Map<string, PendingNetwork>
  screencastActive: boolean
  screencastStarting: boolean
  screencastToken: number
}

export interface BrowserSessionSnapshot {
  view: BrowserView
  records: BrowserRecord[]
  nextSeq: number
  droppedRecords: number
}

const CLICK_BUTTONS: Record<'left' | 'right' | 'middle', number> = { left: 1, right: 2, middle: 4 }

export class BrowserSession {
  readonly id: string
  readonly conversationId: string
  readonly executable: BrowserExecutable
  viewport: BrowserViewport
  readonly createdAt: string
  readonly profileDir: string | null = null
  readonly profileRoot: string

  private readonly launchTimeoutMs: number
  private readonly actionTimeoutMs: number
  private readonly loadWaitTimeoutMs: number
  private readonly urlPolicy: BrowserUrlPolicy
  private readonly maxProfileBytes: number
  private readonly profileMode: BrowserProfileMode
  private readonly profileScope: BrowserProfileScope
  private readonly profileKey: string | null
  private readonly persistentProfileDir: string | null
  private readonly allowDownloads: boolean
  private readonly downloadDir: string | null
  private readonly disableSandbox: boolean
  private readonly onDownload?: (event: BrowserDownloadEvent) => void
  private readonly onUpdate?: (session: BrowserSession) => void
  private readonly onUnexpectedClose?: (session: BrowserSession) => void

  private profileDirectory: string | null = null
  private persistentProfileExisted = false
  private keepProfileFlag: boolean
  private profileRetained = false
  private child: ChildProcess | null = null
  private browserCdp: CdpClient | null = null
  private browserWsUrl: string | null = null
  private state: BrowserSessionState = 'closed'
  private pageRevision = 1
  private error: string | null = null
  private updatedAt: string
  private closedAt: string | null = null
  private closing = false
  private closePromise: Promise<void> | null = null
  private actionQueue: Promise<void> = Promise.resolve()

  private tabs = new Map<string, BrowserTab>()
  private tabOrder: string[] = []
  private activeTabId: string | null = null
  private selectedElement: BrowserElementSnapshot | null = null
  private approvedLocalPreviewOrigin: string | null = null
  private creatingTabs = 0
  private readonly adoptingTargets = new Set<string>()
  private readonly popupTimers = new Set<NodeJS.Timeout>()
  private readonly screencastTimers = new Set<NodeJS.Timeout>()

  private logRecords: BrowserRecord[] = []
  private nextSeq = 1
  private droppedRecords = 0
  private frameSequence = 0
  private latestFrame: BrowserLiveFrame | null = null
  private snapshotRevision = 1
  private nextRefNumber = 1
  private elementRefs = new Map<string, { backendNodeId: number; tabId: string; revision: number }>()
  private dialogQueue: PendingDialog[] = []
  private dialogOpen = false
  private readonly dialogOpenWaiters = new Set<() => void>()
  private extraHeaders: Record<string, string> = {}
  private emulatedMedia: { colorScheme?: 'light' | 'dark' | 'no-preference'; reducedMotion?: 'reduce' | 'no-preference' } = {}
  private deviceState: BrowserDeviceState | null = null
  private offlineState = false
  private readonly downloadsInFlight = new Map<
    string,
    { url: string; suggestedFilename: string; tabId: string | null }
  >()
  private readonly downloadProgressAt = new Map<string, number>()
  private downloadAttemptCount = 0

  constructor(options: BrowserSessionOptions) {
    this.id = options.id
    this.conversationId = options.conversationId
    this.executable = options.executable
    this.profileRoot = options.profileRoot
    this.viewport = options.viewport ?? { ...BROWSER_DEFAULT_VIEWPORT }
    this.launchTimeoutMs = options.launchTimeoutMs ?? 15_000
    this.actionTimeoutMs = options.actionTimeoutMs ?? 10_000
    this.loadWaitTimeoutMs = options.loadWaitTimeoutMs ?? 12_000
    this.urlPolicy = options.urlPolicy ?? {}
    this.maxProfileBytes = options.maxProfileBytes ?? BROWSER_MAX_PROFILE_BYTES
    this.profileMode = options.profileMode === 'persistent' ? 'persistent' : 'ephemeral'
    this.profileScope = normalizeProfileScope(options.profileScope, 'conversation')
    this.profileKey = options.profileKey ?? null
    this.persistentProfileDir = options.persistentProfileDir ?? null
    this.allowDownloads = options.allowDownloads === true && Boolean(options.downloadDir)
    this.downloadDir = options.downloadDir ? path.resolve(options.downloadDir) : null
    this.disableSandbox = process.platform === 'linux' && options.disableSandbox === true
    this.onDownload = options.onDownload
    this.keepProfileFlag =
      this.profileMode === 'persistent' ? Boolean(options.keepProfileOnClose) : false
    this.approvedLocalPreviewOrigin = options.initialLocalPreviewOrigin ?? null
    this.onUpdate = options.onUpdate
    this.onUnexpectedClose = options.onUnexpectedClose
    this.createdAt = nowIso()
    this.updatedAt = this.createdAt
  }

  get isOpen(): boolean {
    return this.state === 'open' && !this.closing
  }

  get isClosed(): boolean {
    return this.state === 'closed'
  }

  /** Started browser process id (exposed for cleanup diagnostics/tests). */
  get pid(): number | null {
    return this.child?.pid ?? null
  }

  get activeProfileDirectory(): string | null {
    return this.profileDirectory
  }

  get configuredPersistentProfileDirectory(): string | null {
    return this.persistentProfileDir
  }

  get debugPort(): number | null {
    if (!this.browserWsUrl) return null
    try {
      const parsed = new URL(this.browserWsUrl)
      return parsed.port ? Number(parsed.port) : null
    } catch {
      return null
    }
  }

  // ----- launch ------------------------------------------------------------

  async start(): Promise<void> {
    if (this.state === 'open') return
    let directory: string | null = null
    try {
      assertSafeBrowserProfileRoot(this.profileRoot)
      await fs.promises.mkdir(this.profileRoot, { recursive: true })
      if (this.profileMode === 'persistent') {
        if (!this.persistentProfileDir) {
          throw new BrowserRuntimeError(
            400,
            'VALIDATION_ERROR',
            '缺少持久 profile 目录。',
            'The persistent profile directory is missing.',
          )
        }
        this.persistentProfileExisted = fs.existsSync(this.persistentProfileDir)
        await ensureControlledProfileDirectory(this.profileRoot, this.persistentProfileDir)
        await assertProfileSizeWithinLimit(this.persistentProfileDir, this.maxProfileBytes)
        directory = this.persistentProfileDir
      } else {
        directory = await fs.promises.mkdtemp(path.join(this.profileRoot, 'matrix-browser-'))
      }
      this.profileDirectory = directory
      await this.launch()
      this.state = 'open'
      this.error = null
      this.updatedAt = nowIso()
      const active = this.activeTab()
      if (active) await this.startScreencast(active)
      this.notifyUpdate()
    } catch (error) {
      await this.disposeResources()
      this.closing = true
      this.state = 'closed'
      this.closedAt = nowIso()
      if (error instanceof BrowserRuntimeError) throw error
      throw new BrowserRuntimeError(
        500,
        'INTERNAL_ERROR',
        `浏览器启动失败：${error instanceof Error ? error.message : String(error)}`,
        `Browser launch failed: ${error instanceof Error ? error.message : String(error)}`,
        { stage: 'launch', executable: this.executable.name },
      )
    }
  }

  private buildArgs(userDataDir: string): string[] {
    const args = [
      '--headless=new',
      '--disable-gpu',
      '--hide-scrollbars',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--disable-extensions',
      '--disable-default-apps',
      '--disable-notifications',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-features=Translate,MediaRouter,OptimizationHints,msEdgeTranslate',
      '--metrics-recording-only',
      '--mute-audio',
      '--password-store=basic',
      '--use-mock-keychain',
      `--window-size=${this.viewport.width},${this.viewport.height}`,
      `--user-data-dir=${userDataDir}`,
      // Port 0 asks Chromium for a random free DevTools port. The actual URL
      // is printed on stderr and parsed before any connection is made.
      '--remote-debugging-port=0',
      '--remote-allow-origins=*',
      'about:blank',
    ]
    if (process.platform === 'linux') {
      args.unshift('--disable-dev-shm-usage')
      if (this.disableSandbox) args.unshift('--no-sandbox')
    }
    return args
  }

  private async launch(): Promise<void> {
    if (!this.profileDirectory) throw new Error('缺少隔离 profile 目录。')
    const args = this.buildArgs(this.profileDirectory)
    const child = spawn(this.executable.path, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
      env: { ...process.env },
    })
    this.child = child
    child.stdout?.resume()

    const browserWsUrl = await new Promise<string>((resolve, reject) => {
      let settled = false
      let stderr = ''
      let stdout = ''
      const finish = (error: Error | null, value?: string) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        child.stderr?.off('data', onStderr)
        child.stdout?.off('data', onStdout)
        child.off('error', onError)
        child.off('exit', onExit)
        if (error) reject(error)
        else resolve(value ?? '')
      }
      const scan = () => {
        const combined = `${stderr}\n${stdout}`
        const match = combined.match(/DevTools listening on (ws:\/\/[^\s]+)/)
        if (match?.[1]) finish(null, match[1])
      }
      const onStderr = (chunk: Buffer) => {
        stderr = `${stderr}${chunk.toString('utf8')}`.slice(-16_000)
        scan()
      }
      const onStdout = (chunk: Buffer) => {
        stdout = `${stdout}${chunk.toString('utf8')}`.slice(-8_000)
        scan()
      }
      const onError = (error: Error) => {
        finish(new Error(`无法启动浏览器进程 ${this.executable.path}：${error.message}`))
      }
      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        const tail = stderr.trim().split(/\r?\n/).slice(-3).join(' | ')
        finish(
          new Error(
            `浏览器进程在 DevTools 就绪前退出（code=${code ?? 'null'}, signal=${signal ?? 'null'}）。${tail ? `输出：${capText(tail, 600)}` : ''}`,
          ),
        )
      }
      const timer = setTimeout(() => {
        finish(new Error(`浏览器启动超时（${this.launchTimeoutMs}ms）。`))
      }, this.launchTimeoutMs)
      child.stderr?.on('data', onStderr)
      if (child.stdout) child.stdout.on('data', onStdout)
      child.once('error', onError)
      child.once('exit', onExit)
    })
    this.browserWsUrl = browserWsUrl

    const endpoint = new URL(browserWsUrl)
    const debugPort = Number(endpoint.port)
    if (!Number.isFinite(debugPort) || debugPort <= 0) {
      throw new Error('浏览器 DevTools 地址缺少端口。')
    }
    const httpBase = `http://127.0.0.1:${debugPort}`
    const browserCdp = await CdpClient.connect(browserWsUrl, 10_000)
    browserCdp.attach()
    this.browserCdp = browserCdp
    this.registerBrowserEvents(browserCdp)
    try {
      await browserCdp.send('Target.setDiscoverTargets', { discover: true }, this.actionTimeoutMs)
    } catch {
      // Target discovery is a defense-in-depth layer; tab creation still works.
    }
    try {
      await browserCdp.send(
        'Browser.setDownloadBehavior',
        this.allowDownloads && this.downloadDir
          ? { behavior: 'allow', downloadPath: this.downloadDir, eventsEnabled: true }
          : { behavior: 'deny', eventsEnabled: false },
        this.actionTimeoutMs,
      )
    } catch {
      // Page-level download behavior below is the fallback for older Chromium builds.
    }
    const target = await this.findPageTarget(httpBase, debugPort)
    await this.adoptPageTarget(target.id, target.webSocketDebuggerUrl)
    this.loadResetMetadata()
    this.notifyUpdate()
  }

  private loadResetMetadata(): void {
    for (const tab of this.tabs.values()) {
      tab.loading = false
      tab.updatedAt = nowIso()
    }
  }

  private async findPageTarget(
    httpBase: string,
    port: number,
  ): Promise<{ id: string; webSocketDebuggerUrl: string }> {
    const deadline = Date.now() + 8_000
    while (Date.now() < deadline) {
      try {
        const response = await fetch(`${httpBase}/json/list`, { signal: AbortSignal.timeout(1_500) })
        if (response.ok) {
          const list = (await response.json()) as Array<{
            id?: string
            type?: string
            url?: string
            webSocketDebuggerUrl?: string
          }>
          const page = list.find(
            (entry) =>
              entry.type === 'page' &&
              typeof entry.id === 'string' &&
              entry.id.length > 0 &&
              typeof entry.webSocketDebuggerUrl === 'string',
          )
          if (page?.id && page.webSocketDebuggerUrl) {
            return { id: page.id, webSocketDebuggerUrl: page.webSocketDebuggerUrl }
          }
        }
      } catch {
        // Browser HTTP endpoint may not be ready for a few milliseconds.
      }
      await delay(60)
    }
    throw new Error(`浏览器 DevTools 页面目标未就绪（端口 ${port}）。`)
  }

  private async findTargetWs(httpBase: string, targetId: string): Promise<string> {
    const deadline = Date.now() + 6_000
    while (Date.now() < deadline) {
      try {
        const response = await fetch(`${httpBase}/json/list`, { signal: AbortSignal.timeout(1_500) })
        if (response.ok) {
          const list = (await response.json()) as Array<{ id?: string; webSocketDebuggerUrl?: string }>
          const entry = list.find((item) => item.id === targetId && typeof item.webSocketDebuggerUrl === 'string')
          if (entry?.webSocketDebuggerUrl) return entry.webSocketDebuggerUrl
        }
      } catch {
        // retry until timeout
      }
      await delay(50)
    }
    throw new Error(`无法找到新建标签页的 DevTools 目标（${targetId}）。`)
  }

  // ----- browser-level events ----------------------------------------------

  private registerBrowserEvents(browserCdp: CdpClient): void {
    browserCdp.onClose(() => {
      if (this.closing || this.closePromise) return
      void this.close('浏览器连接意外断开。').then(() => {
        this.onUnexpectedClose?.(this)
      })
    })
    browserCdp.on('Target.targetCreated', (params: any) => {
      const info = params?.targetInfo
      if (!info || info.type !== 'page') return
      const targetId = typeof info.targetId === 'string' ? info.targetId : ''
      if (!targetId) return
      this.schedulePopupCheck(targetId, typeof info.url === 'string' ? info.url : '')
    })
    browserCdp.on('Target.targetDestroyed', (params: any) => {
      const targetId = typeof params?.targetId === 'string' ? params.targetId : ''
      if (targetId) this.handleTargetDestroyed(targetId)
    })
    browserCdp.on('Browser.downloadWillBegin', (params: any) => {
      this.handleDownloadBegin(params)
    })
    browserCdp.on('Browser.downloadProgress', (params: any) => {
      this.handleDownloadProgress(params)
    })
  }

  private notifyDownload(event: BrowserDownloadEvent): void {
    try {
      this.onDownload?.(event)
    } catch {
      // Download observers must never break the browser session.
    }
  }

  private handleDownloadBegin(params: any): void {
    if (!this.allowDownloads || !this.downloadDir) return
    const guid = typeof params?.guid === 'string' ? params.guid : ''
    if (!guid) return
    if (this.downloadsInFlight.has(guid)) return
    const rawUrl = typeof params?.url === 'string' ? params.url : ''
    const rawName = typeof params?.suggestedFilename === 'string' ? params.suggestedFilename : ''
    const url = capText(redactSensitiveText(rawUrl), BROWSER_MAX_URL_LENGTH)
    const suggestedFilename = capText(redactSensitiveText(rawName), 255)
    if (this.downloadsInFlight.size >= BROWSER_MAX_TRACKED_DOWNLOADS) {
      const oldest = this.downloadsInFlight.keys().next().value as string | undefined
      if (oldest) {
        this.downloadsInFlight.delete(oldest)
        this.downloadProgressAt.delete(oldest)
      }
    }
    this.downloadsInFlight.set(guid, { url, suggestedFilename, tabId: this.activeTabId })
    this.downloadAttemptCount += 1
    this.notifyDownload({
      browserId: this.id,
      guid,
      phase: 'begin',
      url,
      suggestedFilename,
      tabId: this.activeTabId,
    })
  }

  private handleDownloadProgress(params: any): void {
    if (!this.allowDownloads || !this.downloadDir) return
    const guid = typeof params?.guid === 'string' ? params.guid : ''
    if (!guid) return
    const info = this.downloadsInFlight.get(guid)
    if (!info) return
    const state = typeof params?.state === 'string' ? params.state : ''
    const receivedBytes =
      typeof params?.receivedBytes === 'number' && Number.isFinite(params.receivedBytes)
        ? Math.max(0, Math.trunc(params.receivedBytes))
        : undefined
    const totalBytes =
      typeof params?.totalBytes === 'number' && Number.isFinite(params.totalBytes)
        ? Math.max(0, Math.trunc(params.totalBytes))
        : undefined
    const filePath = typeof params?.filePath === 'string' && params.filePath ? params.filePath : null
    if (state === 'completed') {
      this.downloadsInFlight.delete(guid)
      this.downloadProgressAt.delete(guid)
      this.notifyDownload({
        browserId: this.id,
        guid,
        phase: 'completed',
        url: info.url,
        suggestedFilename: info.suggestedFilename,
        tabId: info.tabId,
        ...(receivedBytes === undefined ? {} : { receivedBytes }),
        ...(totalBytes === undefined ? {} : { totalBytes }),
        ...(receivedBytes !== undefined || totalBytes !== undefined
          ? { bytes: receivedBytes ?? totalBytes }
          : {}),
        filePath,
      })
      return
    }
    if (state === 'canceled') {
      this.downloadsInFlight.delete(guid)
      this.downloadProgressAt.delete(guid)
      this.notifyDownload({
        browserId: this.id,
        guid,
        phase: 'canceled',
        url: info.url,
        suggestedFilename: info.suggestedFilename,
        tabId: info.tabId,
        ...(receivedBytes === undefined ? {} : { receivedBytes }),
        ...(totalBytes === undefined ? {} : { totalBytes }),
        filePath,
      })
      return
    }
    if (state !== 'inProgress') return
    const now = Date.now()
    const last = this.downloadProgressAt.get(guid) ?? 0
    if (now - last < 100) return
    this.downloadProgressAt.set(guid, now)
    this.notifyDownload({
      browserId: this.id,
      guid,
      phase: 'progress',
      url: info.url,
      suggestedFilename: info.suggestedFilename,
      tabId: info.tabId,
      ...(receivedBytes === undefined ? {} : { receivedBytes }),
      ...(totalBytes === undefined ? {} : { totalBytes }),
    })
  }

  private cancelPendingDownloads(): void {
    if (this.downloadsInFlight.size === 0) return
    const entries = [...this.downloadsInFlight.entries()]
    this.downloadsInFlight.clear()
    this.downloadProgressAt.clear()
    for (const [guid, info] of entries) {
      this.notifyDownload({
        browserId: this.id,
        guid,
        phase: 'canceled',
        url: info.url,
        suggestedFilename: info.suggestedFilename,
        tabId: info.tabId,
        filePath: null,
      })
    }
  }

  private schedulePopupCheck(targetId: string, url: string, attempt = 0): void {
    if (this.closing || this.tabs.has(targetId) || this.adoptingTargets.has(targetId)) return
    if (attempt > 5) return
    const timer = setTimeout(() => {
      this.popupTimers.delete(timer)
      if (this.closing || this.tabs.has(targetId) || this.adoptingTargets.has(targetId)) return
      if (this.creatingTabs > 0 && attempt < 5) {
        this.schedulePopupCheck(targetId, url, attempt + 1)
        return
      }
      void this.blockPopupTarget(targetId, url)
    }, 250)
    timer.unref?.()
    this.popupTimers.add(timer)
  }

  private async blockPopupTarget(targetId: string, url: string): Promise<void> {
    if (this.closing) return
    const safeUrl = redactSensitiveText(capText(url || 'about:blank', 300))
    this.error = `已拦截弹窗：${safeUrl}`
    const record: BrowserConsoleRecord = {
      seq: this.nextSeq++,
      kind: 'console',
      pageRevision: this.pageRevision,
      tabId: this.activeTabId ?? undefined,
      level: 'warning',
      text: `已拦截弹窗：${safeUrl}`,
      url: null,
      lineNumber: null,
      source: 'log',
      timestamp: nowIso(),
    }
    this.pushRecord(record)
    try {
      await this.browserCdp?.send('Target.closeTarget', { targetId }, 5_000)
    } catch {
      // The popup may already be gone.
    }
    const active = this.activeTab()
    if (active) await this.activateTabTarget(active)
    this.touch()
  }

  private handleTargetDestroyed(targetId: string): void {
    const tab = this.tabs.get(targetId)
    if (!tab || tab.closing) return
    this.removeTabReference(tab)
    if (this.tabs.size === 0) {
      if (!this.closing && !this.closePromise) {
        void this.close('所有标签页已关闭。').then(() => {
          this.onUnexpectedClose?.(this)
        })
      }
      return
    }
    if (this.selectedElement?.tabId === targetId) this.selectedElement = null
    if (!this.activeTabId || !this.tabs.has(this.activeTabId)) {
      const next = this.tabs.get(this.tabOrder[0] ?? '') ?? [...this.tabs.values()][0]
      if (next) {
        this.activeTabId = next.tabId
        void this.activateTabTarget(next).then(async () => {
          await this.refreshMetadata(next)
          await this.startScreencast(next)
        })
      }
    }
    this.pageRevision += 1
    this.invalidateElementRefs()
    this.touch()
  }

  private removeTabReference(tab: BrowserTab): void {
    tab.closing = true
    tab.loading = false
    tab.screencastToken += 1
    tab.screencastActive = false
    tab.screencastStarting = false
    if (this.latestFrame?.tabId === tab.tabId) this.latestFrame = null
    this.tabs.delete(tab.tabId)
    this.tabOrder = this.tabOrder.filter((id) => id !== tab.tabId)
    this.dialogQueue = this.dialogQueue.filter((entry) => entry.tabId !== tab.tabId)
    this.dialogOpen = this.dialogQueue.length > 0
    tab.pendingNetwork.clear()
    try {
      tab.cdp.close()
    } catch {
      // ignore
    }
    if (this.activeTabId === tab.tabId) this.activeTabId = null
  }

  // ----- tab lifecycle ------------------------------------------------------

  private activeTab(): BrowserTab | null {
    if (!this.activeTabId) return null
    return this.tabs.get(this.activeTabId) ?? null
  }

  private requireActiveTab(): BrowserTab {
    const tab = this.activeTab()
    if (!tab) {
      throw new BrowserRuntimeError(
        409,
        'INVALID_STATE_TRANSITION',
        '当前没有可操作的标签页。',
        'There is no active tab to operate on.',
        { browserId: this.id },
      )
    }
    return tab
  }

  private requireTab(tabId: string): BrowserTab {
    const tab = this.tabs.get(tabId)
    if (!tab) {
      throw new BrowserRuntimeError(404, 'RESOURCE_NOT_FOUND', `标签页 ${tabId} 不存在。`, `Tab ${tabId} was not found.`, {
        browserId: this.id,
        tabId,
      })
    }
    return tab
  }

  private async activateTabTarget(tab: BrowserTab): Promise<void> {
    try {
      await this.browserCdp?.send('Target.activateTarget', { targetId: tab.targetId }, 3_000)
    } catch {
      // Activation is best-effort in headless mode.
    }
    try {
      await tab.cdp.send('Page.bringToFront', {}, 2_000)
    } catch {
      // ignore
    }
  }

  // ----- live screencast ----------------------------------------------------

  private async startScreencast(tab: BrowserTab): Promise<void> {
    if (!this.isOpen || this.closing || tab.closing) return
    if (this.activeTabId !== tab.tabId) return
    if (tab.screencastActive || tab.screencastStarting) return
    const token = tab.screencastToken + 1
    tab.screencastToken = token
    tab.screencastStarting = true
    try {
      await tab.cdp.send(
        'Page.startScreencast',
        {
          format: BROWSER_SCREENCAST_FORMAT,
          quality: BROWSER_SCREENCAST_QUALITY,
          maxWidth: this.viewport.width,
          maxHeight: this.viewport.height,
          everyNthFrame: BROWSER_SCREENCAST_EVERY_NTH_FRAME,
        },
        Math.min(this.actionTimeoutMs, 3_500),
      )
      if (
        token !== tab.screencastToken ||
        !this.isOpen ||
        this.closing ||
        tab.closing ||
        this.activeTabId !== tab.tabId
      ) {
        if (this.latestFrame?.tabId === tab.tabId) this.latestFrame = null
        try {
          await tab.cdp.send('Page.stopScreencast', {}, 1_000)
        } catch {
          // The tab or connection may already be gone.
        }
        return
      }
      tab.screencastActive = true
      this.schedulePrimedFrame(tab, token)
    } catch {
      if (token === tab.screencastToken) {
        tab.screencastActive = false
        if (this.latestFrame?.tabId === tab.tabId) this.latestFrame = null
      }
    } finally {
      if (token === tab.screencastToken) tab.screencastStarting = false
    }
  }

  /**
   * Page.startScreencast only emits on subsequent compositor frames. For a
   * freshly activated static tab, take one bounded fallback capture so the
   * live endpoint has an initial frame; continuous updates still come from
   * the screencast and polling never calls captureScreenshot.
   */
  private schedulePrimedFrame(tab: BrowserTab, token: number): void {
    const timer = setTimeout(() => {
      this.screencastTimers.delete(timer)
      if (token !== tab.screencastToken) return
      if (!this.isOpen || this.closing || tab.closing) return
      if (this.activeTabId !== tab.tabId) return
      if (this.latestFrame?.tabId === tab.tabId) return
      void tab.cdp
        .send<{ data?: string }>(
          'Page.captureScreenshot',
          { format: BROWSER_SCREENCAST_FORMAT, quality: BROWSER_SCREENCAST_QUALITY, fromSurface: true, captureBeyondViewport: false },
          Math.min(this.actionTimeoutMs, 4_000),
        )
        .then((result) => {
          if (token !== tab.screencastToken) return
          if (!this.isOpen || this.closing || tab.closing) return
          if (this.activeTabId !== tab.tabId) return
          if (this.latestFrame?.tabId === tab.tabId) return
          if (typeof result.data !== 'string' || result.data.length === 0) return
          const data = Buffer.from(result.data, 'base64')
          if (data.length <= 0 || data.length > BROWSER_MAX_FRAME_BYTES) return
          const sequence = this.frameSequence + 1
          this.frameSequence = sequence
          this.latestFrame = {
            data,
            sequence,
            revision: this.pageRevision,
            mimeType: 'image/jpeg',
            etag: `"bw-frame-${sequence}-${sha256(data).slice(0, 16)}"`,
            tabId: tab.tabId,
            capturedAt: nowIso(),
            metadata: normalizeFrameMetadata({
              timestamp: Date.now() / 1000,
              pageScaleFactor: 1,
              deviceWidth: this.viewport.width,
              deviceHeight: this.viewport.height,
            }),
          }
        })
        .catch(() => undefined)
    }, 120)
    timer.unref?.()
    this.screencastTimers.add(timer)
  }

  private async stopScreencast(tab: BrowserTab): Promise<void> {
    const shouldStop = tab.screencastActive || tab.screencastStarting
    tab.screencastToken += 1
    tab.screencastActive = false
    tab.screencastStarting = false
    for (const timer of this.screencastTimers) clearTimeout(timer)
    this.screencastTimers.clear()
    if (this.latestFrame?.tabId === tab.tabId) this.latestFrame = null
    if (!shouldStop || tab.closing) return
    try {
      await tab.cdp.send('Page.stopScreencast', {}, 1_200)
    } catch {
      // ignore; the tab may have navigated or closed already
    }
  }

  private handleScreencastFrame(tab: BrowserTab, params: any): void {
    const sessionId = typeof params?.sessionId === 'number' ? params.sessionId : null
    if (sessionId !== null) {
      void tab.cdp.send('Page.screencastFrameAck', { sessionId }, 2_000).catch(() => undefined)
    }
    if (!this.isOpen || this.closing || tab.closing) return
    if (this.activeTabId !== tab.tabId) return
    if (!tab.screencastActive && !tab.screencastStarting) return
    const encoded = typeof params?.data === 'string' ? params.data : ''
    if (!encoded) return
    let data: Buffer
    try {
      data = Buffer.from(encoded, 'base64')
    } catch {
      return
    }
    if (data.length <= 0 || data.length > BROWSER_MAX_FRAME_BYTES) return
    const sequence = this.frameSequence + 1
    this.frameSequence = sequence
    const etag = `"bw-frame-${sequence}-${sha256(data).slice(0, 16)}"`
    this.latestFrame = {
      data,
      sequence,
      revision: this.pageRevision,
      mimeType: 'image/jpeg',
      etag,
      tabId: tab.tabId,
      capturedAt: nowIso(),
      metadata: normalizeFrameMetadata(params?.metadata),
    }
  }

  latestFrameSnapshot(): BrowserLiveFrame | null {
    return this.latestFrame
  }

  currentPageRevision(): number {
    return this.pageRevision
  }

  frameDiagnostics(): { active: boolean; activeTabs: number; sequence: number; bytes: number; tabId: string | null } {
    let activeTabs = 0
    for (const tab of this.tabs.values()) if (tab.screencastActive) activeTabs += 1
    const active = this.activeTab()
    return {
      active: Boolean(active?.screencastActive),
      activeTabs,
      sequence: this.frameSequence,
      bytes: this.latestFrame?.data.length ?? 0,
      tabId: this.latestFrame?.tabId ?? null,
    }
  }

  private async adoptPageTarget(targetId: string, wsUrl: string): Promise<BrowserTab> {
    const cdp = await CdpClient.connect(wsUrl, 10_000)
    cdp.attach()
    const now = nowIso()
    const tab: BrowserTab = {
      tabId: targetId,
      targetId,
      cdp,
      url: 'about:blank',
      title: '',
      loading: false,
      canGoBack: false,
      canGoForward: false,
      mainFrameId: null,
      loadStartedCounter: 0,
      createdAt: now,
      updatedAt: now,
      closing: false,
      error: null,
      pendingNetwork: new Map(),
      screencastActive: false,
      screencastStarting: false,
      screencastToken: 0,
    }
    this.adoptingTargets.add(targetId)
    this.tabs.set(targetId, tab)
    this.tabOrder.push(targetId)
    try {
      this.registerPageEvents(tab)
      await this.initializePage(tab)
      if (!this.activeTabId) this.activeTabId = targetId
      this.adoptingTargets.delete(targetId)
      return tab
    } catch (error) {
      this.adoptingTargets.delete(targetId)
      const index = this.tabOrder.indexOf(tab.tabId)
      this.removeTabReference(tab)
      if (this.activeTabId === tab.tabId) this.activeTabId = null
      if (this.tabOrder[index]) this.activeTabId = this.tabOrder[index]!
      throw error
    }
  }

  private async initializePage(tab: BrowserTab): Promise<void> {
    const cdp = tab.cdp
    await cdp.send('Page.enable', {}, this.actionTimeoutMs)
    await cdp.send('Runtime.enable', {}, this.actionTimeoutMs)
    await cdp.send('Log.enable', {}, this.actionTimeoutMs)
    await cdp.send('Network.enable', {}, this.actionTimeoutMs)
    try {
      await cdp.send('DOM.enable', {}, this.actionTimeoutMs)
    } catch {
      // DOM domain is available on Chromium; ignore unexpected builds.
    }
    try {
      await cdp.send(
        'Fetch.enable',
        { patterns: [{ urlPattern: '*', requestStage: 'Request' }] },
        this.actionTimeoutMs,
      )
    } catch {
      // Network policy is still enforced on API/URL metadata level.
    }
    try {
      if (this.allowDownloads && this.downloadDir) {
        await cdp.send(
          'Page.setDownloadBehavior',
          { behavior: 'allow', downloadPath: this.downloadDir },
          2_000,
        )
      } else {
        await cdp.send('Page.setDownloadBehavior', { behavior: 'deny' }, 2_000)
      }
    } catch {
      // Browser-level download behavior is already configured.
    }
    if (Object.keys(this.extraHeaders).length > 0) {
      try {
        await cdp.send('Network.setExtraHTTPHeaders', { headers: this.extraHeaders }, 2_000)
      } catch {
        // Extra headers are re-applied from session state on next action.
      }
    }
    if (this.emulatedMedia.colorScheme !== undefined || this.emulatedMedia.reducedMotion !== undefined) {
      try {
        await cdp.send('Emulation.setEmulatedMedia', { features: this.mediaFeatures() }, 2_000)
      } catch {
        // Best effort for new tabs.
      }
    }
    if (this.offlineState) {
      try {
        await cdp.send(
          'Network.emulateNetworkConditions',
          { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 },
          2_000,
        )
      } catch {
        // Best effort for new tabs.
      }
    }
    if (this.deviceState) {
      try {
        await cdp.send(
          'Emulation.setDeviceMetricsOverride',
          {
            width: this.deviceState.width,
            height: this.deviceState.height,
            deviceScaleFactor: this.deviceState.deviceScaleFactor,
            mobile: this.deviceState.isMobile,
            screenWidth: this.deviceState.width,
            screenHeight: this.deviceState.height,
          },
          2_000,
        )
        await cdp.send(
          'Emulation.setTouchEmulationEnabled',
          { enabled: this.deviceState.hasTouch, ...(this.deviceState.hasTouch ? { maxTouchPoints: 1 } : {}) },
          2_000,
        )
        if (this.deviceState.userAgent) {
          await cdp.send('Emulation.setUserAgentOverride', { userAgent: this.deviceState.userAgent }, 2_000)
        }
      } catch {
        // Best effort for new tabs.
      }
    }
    await cdp.send(
      'Emulation.setDeviceMetricsOverride',
      {
        width: this.viewport.width,
        height: this.viewport.height,
        deviceScaleFactor: this.deviceState?.deviceScaleFactor ?? 1,
        mobile: this.deviceState?.isMobile ?? false,
        ...(this.deviceState
          ? { screenWidth: this.viewport.width, screenHeight: this.viewport.height }
          : {}),
      },
      this.actionTimeoutMs,
    )
    try {
      await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }, 2_000)
    } catch {
      // Older Chromium builds may not support focus emulation; inputs still work.
    }
    const frameTree = await cdp.send<{ frameTree?: { frame?: { id?: string; url?: string } } }>(
      'Page.getFrameTree',
      {},
      this.actionTimeoutMs,
    )
    tab.mainFrameId = frameTree.frameTree?.frame?.id ?? null
    tab.url = 'about:blank'
    tab.title = ''
    tab.loading = false
    tab.loadStartedCounter = 0
  }

  private async createNewTab(): Promise<BrowserTab> {
    if (!this.browserCdp) throw new Error('浏览器控制连接尚未就绪。')
    const port = this.debugPort
    if (!port) throw new Error('浏览器 DevTools 端口不可用。')
    this.creatingTabs += 1
    try {
      const created = await this.browserCdp.send<{ targetId?: string }>(
        'Target.createTarget',
        { url: 'about:blank', newWindow: false, background: true },
        this.actionTimeoutMs,
      )
      const targetId = created.targetId
      if (!targetId) throw new Error('浏览器没有返回新标签页目标。')
      this.adoptingTargets.add(targetId)
      try {
        const wsUrl = await this.findTargetWs(`http://127.0.0.1:${port}`, targetId)
        const tab = await this.adoptPageTarget(targetId, wsUrl)
        this.adoptingTargets.delete(targetId)
        return tab
      } catch (error) {
        this.adoptingTargets.delete(targetId)
        try {
          await this.browserCdp.send('Target.closeTarget', { targetId }, 3_000)
        } catch {
          // ignore
        }
        throw error
      }
    } finally {
      this.creatingTabs = Math.max(0, this.creatingTabs - 1)
    }
  }

  // ----- page-level events --------------------------------------------------

  private registerPageEvents(tab: BrowserTab): void {
    const cdp = tab.cdp
    cdp.onClose(() => {
      if (tab.closing || this.closing || this.closePromise) return
      this.handleTargetDestroyed(tab.tabId)
    })
    cdp.on('Runtime.consoleAPICalled', (params: any) => this.handleConsoleApi(tab, params))
    cdp.on('Runtime.exceptionThrown', (params: any) => this.handleException(tab, params))
    cdp.on('Log.entryAdded', (params: any) => this.handleLogEntry(tab, params))
    cdp.on('Network.requestWillBeSent', (params: any) => this.handleRequestWillBeSent(tab, params))
    cdp.on('Network.responseReceived', (params: any) => this.handleResponseReceived(tab, params))
    cdp.on('Network.loadingFinished', (params: any) => this.handleLoadingFinished(tab, params))
    cdp.on('Network.loadingFailed', (params: any) => this.handleLoadingFailed(tab, params))
    cdp.on('Fetch.requestPaused', (params: any) => {
      void this.handleFetchPaused(tab, params)
    })
    cdp.on('Page.screencastFrame', (params: any) => this.handleScreencastFrame(tab, params))
    cdp.on('Page.frameStartedLoading', (params: any) => {
      if (params?.frameId && tab.mainFrameId && params.frameId === tab.mainFrameId) {
        tab.loadStartedCounter += 1
        tab.loading = true
        this.touch(tab)
      }
    })
    cdp.on('Page.frameStoppedLoading', (params: any) => {
      if (params?.frameId && tab.mainFrameId && params.frameId === tab.mainFrameId) {
        if (tab.loading) {
          tab.loading = false
          this.touch(tab)
        }
      }
    })
    cdp.on('Page.loadEventFired', () => {
      if (tab.loading) {
        tab.loading = false
        this.touch(tab)
      }
    })
    cdp.on('Page.frameNavigated', (params: any) => {
      const frame = params?.frame
      if (!frame || frame.parentId) return
      this.invalidateElementRefs()
      if (typeof frame.url === 'string' && isAllowedRuntimeUrl(frame.url, this.effectiveUrlPolicy())) {
        tab.url = frame.url
        this.syncLocalPreviewApproval(tab.url, tab)
        this.touch(tab)
      }
    })
    cdp.on('Page.navigatedWithinDocument', (params: any) => {
      if (params?.frameId !== tab.mainFrameId) return
      this.invalidateElementRefs()
      if (typeof params.url === 'string' && isAllowedRuntimeUrl(params.url, this.effectiveUrlPolicy())) {
        tab.url = params.url
        this.syncLocalPreviewApproval(tab.url, tab)
      }
      if (tab.loading) tab.loading = false
      this.touch(tab)
    })
    cdp.on('Runtime.executionContextsCleared', () => {
      this.invalidateElementRefs()
    })
    cdp.on('DOM.documentUpdated', () => {
      this.invalidateElementRefs()
    })
    cdp.on('Page.javascriptDialogOpening', (params: any) => {
      this.handleDialogOpening(tab, params)
    })
    cdp.on('Page.javascriptDialogClosed', () => {
      if (this.activeTabId === tab.tabId) this.dialogOpen = this.dialogQueue.length > 0
    })
    cdp.on('Page.downloadWillBegin', (params: any) => {
      if (this.allowDownloads) {
        this.handleDownloadBegin(params)
        return
      }
      const suggested = typeof params?.suggestedFilename === 'string' ? params.suggestedFilename : ''
      const safe = redactSensitiveText(capText(suggested, 160))
      const record: BrowserConsoleRecord = {
        seq: this.nextSeq++,
        kind: 'console',
        pageRevision: this.pageRevision,
        tabId: tab.tabId,
        level: 'warning',
        text: `已拦截下载${safe ? `：${safe}` : ''}`,
        url: null,
        lineNumber: null,
        source: 'log',
        timestamp: nowIso(),
      }
      this.pushRecord(record)
      if (tab.tabId === this.activeTabId) this.error = record.text
      this.touch(tab)
    })
    cdp.on('Page.downloadProgress', (params: any) => {
      this.handleDownloadProgress(params)
    })
    cdp.on('Inspector.targetCrashed', () => {
      if (this.closing || this.closePromise) return
      void this.close('页面进程已崩溃。').then(() => {
        this.onUnexpectedClose?.(this)
      })
    })
  }

  private async handleFetchPaused(tab: BrowserTab, params: any): Promise<void> {
    const requestId = typeof params?.requestId === 'string' ? params.requestId : ''
    const url = typeof params?.request?.url === 'string' ? params.request.url : ''
    if (!requestId) return
    const allowed = isAllowedSubresourceUrl(url, this.effectiveUrlPolicy())
    if (allowed) {
      try {
        await tab.cdp.send('Fetch.continueRequest', { requestId }, 5_000)
      } catch {
        // Request may have been cancelled by the page while pausing.
      }
      return
    }
    try {
      await tab.cdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, 5_000)
    } catch {
      // ignore
    }
    if (tab.closing || this.closing) return
    const safeUrl = redactSensitiveText(capText(url, 300))
    const record: BrowserConsoleRecord = {
      seq: this.nextSeq++,
      kind: 'console',
      pageRevision: this.pageRevision,
      tabId: tab.tabId,
      level: 'warning',
      text: `已阻止请求：${safeUrl}`,
      url: null,
      lineNumber: null,
      source: 'log',
      timestamp: nowIso(),
    }
    this.pushRecord(record)
    const resourceType = typeof params?.resourceType === 'string' ? params.resourceType : ''
    const frameId = typeof params?.frameId === 'string' ? params.frameId : null
    const isMainDocument =
      resourceType === 'Document' && (!frameId || !tab.mainFrameId || frameId === tab.mainFrameId)
    if (isMainDocument) {
      const blockedMessage = `已阻止访问受限制地址：${safeUrl}`
      tab.error = blockedMessage
      this.error = blockedMessage
      tab.loading = false
      if (this.selectedElement?.tabId === tab.tabId) this.selectedElement = null
      const timer = setTimeout(() => {
        this.popupTimers.delete(timer)
        if (tab.closing || this.closing) return
        // A newer navigation/action may have cleared the block state already.
        if (tab.error !== blockedMessage) return
        void tab.cdp
          .send('Page.navigate', { url: 'about:blank' }, this.actionTimeoutMs)
          .then(() => {
            if (tab.closing || tab.error !== blockedMessage) return
            tab.url = 'about:blank'
            tab.title = ''
            tab.loading = false
            tab.updatedAt = nowIso()
            this.touch(tab)
          })
          .catch(() => undefined)
      }, 80)
      timer.unref?.()
      this.popupTimers.add(timer)
      this.touch(tab)
    }
  }

  private touch(tab?: BrowserTab): void {
    if (tab) tab.updatedAt = nowIso()
    this.updatedAt = nowIso()
    this.notifyUpdate()
  }

  private notifyUpdate(): void {
    try {
      this.onUpdate?.(this)
    } catch {
      // Persistence/observer failures must not affect the live browser.
    }
  }

  private pushRecord(record: BrowserRecord): BrowserRecord {
    this.logRecords.push(record)
    if (this.logRecords.length > BROWSER_MAX_RECORDS) {
      const removed = this.logRecords.splice(0, this.logRecords.length - BROWSER_MAX_RECORDS)
      this.droppedRecords += removed.length
    }
    this.touch()
    return record
  }

  private handleConsoleApi(tab: BrowserTab, params: any): void {
    const type = typeof params?.type === 'string' ? params.type : 'log'
    const levelMap: Record<string, BrowserConsoleLevel> = {
      log: 'log',
      debug: 'debug',
      info: 'info',
      warning: 'warning',
      warn: 'warning',
      error: 'error',
      assert: 'error',
      trace: 'debug',
      dir: 'log',
      dirxml: 'log',
      table: 'log',
      clear: 'log',
      count: 'log',
      timeEnd: 'log',
      group: 'log',
      groupCollapsed: 'log',
      groupEnd: 'log',
    }
    const args: unknown[] = Array.isArray(params?.args) ? params.args : []
    const text = capText(args.map((arg) => remoteObjectText(arg)).join(' '))
    const frame = params?.stackTrace?.callFrames?.[0]
    const record: BrowserConsoleRecord = {
      seq: this.nextSeq++,
      kind: 'console',
      pageRevision: this.pageRevision,
      tabId: tab.tabId,
      level: levelMap[type] ?? 'log',
      text,
      url: typeof frame?.url === 'string' ? capText(frame.url, BROWSER_MAX_URL_LENGTH) : null,
      lineNumber: typeof frame?.lineNumber === 'number' ? frame.lineNumber + 1 : null,
      source: 'console',
      timestamp: isoFromTimestamp(params?.timestamp),
    }
    this.pushRecord(record)
  }

  private handleException(tab: BrowserTab, params: any): void {
    const details = params?.exceptionDetails ?? {}
    const exception = details.exception ?? {}
    const text = capText(
      remoteObjectText(exception) || String(details.text ?? 'Uncaught exception'),
    )
    const record: BrowserConsoleRecord = {
      seq: this.nextSeq++,
      kind: 'console',
      pageRevision: this.pageRevision,
      tabId: tab.tabId,
      level: 'error',
      text,
      url: typeof details.url === 'string' ? capText(details.url, BROWSER_MAX_URL_LENGTH) : null,
      lineNumber: typeof details.lineNumber === 'number' ? details.lineNumber + 1 : null,
      source: 'exception',
      timestamp: isoFromTimestamp(params?.timestamp ?? details.timestamp),
    }
    this.pushRecord(record)
  }

  private handleLogEntry(tab: BrowserTab, params: any): void {
    const entry = params?.entry ?? {}
    const levelMap: Record<string, BrowserConsoleLevel> = {
      verbose: 'debug',
      info: 'info',
      warning: 'warning',
      error: 'error',
    }
    const level = levelMap[String(entry.level ?? 'info')] ?? 'info'
    const record: BrowserConsoleRecord = {
      seq: this.nextSeq++,
      kind: 'console',
      pageRevision: this.pageRevision,
      tabId: tab.tabId,
      level,
      text: capText(String(entry.text ?? '')),
      url: typeof entry.url === 'string' ? capText(entry.url, BROWSER_MAX_URL_LENGTH) : null,
      lineNumber: typeof entry.lineNumber === 'number' ? entry.lineNumber + 1 : null,
      source: 'log',
      timestamp: isoFromTimestamp(entry.timestamp),
    }
    this.pushRecord(record)
  }

  private handleRequestWillBeSent(tab: BrowserTab, params: any): void {
    const request = params?.request
    const requestId = typeof params?.requestId === 'string' ? params.requestId : ''
    if (!request || !requestId || typeof request.url !== 'string') return
    const startedAt = typeof params.timestamp === 'number' ? params.timestamp : Date.now() / 1000
    const existing = tab.pendingNetwork.get(requestId)
    if (existing) {
      const redirect = params.redirectResponse
      if (redirect && typeof redirect === 'object') {
        if (typeof redirect.status === 'number') existing.record.status = redirect.status
        if (typeof redirect.statusText === 'string') existing.record.statusText = redirect.statusText
        if (typeof redirect.mimeType === 'string') existing.record.mimeType = redirect.mimeType
        existing.record.redirected = true
        existing.record.durationMs = Math.max(0, Math.round((startedAt - existing.startedAt) * 1000))
      } else {
        existing.record.durationMs = Math.max(0, Math.round((startedAt - existing.startedAt) * 1000))
      }
    }
    const record: BrowserNetworkRecord = {
      seq: this.nextSeq++,
      kind: 'network',
      pageRevision: this.pageRevision,
      tabId: tab.tabId,
      url: capText(String(request.url), BROWSER_MAX_URL_LENGTH),
      method: typeof request.method === 'string' ? request.method : 'GET',
      resourceType: typeof params.type === 'string' ? params.type : null,
      status: null,
      statusText: null,
      mimeType: null,
      durationMs: null,
      failed: false,
      errorText: null,
      redirected: false,
      timestamp: isoFromTimestamp(typeof params.wallTime === 'number' ? params.wallTime : startedAt),
    }
    tab.pendingNetwork.set(requestId, { record, startedAt })
    this.pushRecord(record)
  }

  private handleResponseReceived(tab: BrowserTab, params: any): void {
    const pending = tab.pendingNetwork.get(String(params?.requestId ?? ''))
    const response = params?.response
    if (!pending || !response) return
    if (typeof response.status === 'number') pending.record.status = response.status
    if (typeof response.statusText === 'string') pending.record.statusText = response.statusText
    if (typeof response.mimeType === 'string') pending.record.mimeType = response.mimeType
    if (typeof params?.type === 'string') pending.record.resourceType = params.type
    this.touch(tab)
  }

  private handleLoadingFinished(tab: BrowserTab, params: any): void {
    const requestId = String(params?.requestId ?? '')
    const pending = tab.pendingNetwork.get(requestId)
    if (!pending) return
    const finishedAt = typeof params?.timestamp === 'number' ? params.timestamp : Date.now() / 1000
    pending.record.durationMs = Math.max(0, Math.round((finishedAt - pending.startedAt) * 1000))
    tab.pendingNetwork.delete(requestId)
    this.touch(tab)
  }

  private handleLoadingFailed(tab: BrowserTab, params: any): void {
    const requestId = String(params?.requestId ?? '')
    const pending = tab.pendingNetwork.get(requestId)
    if (!pending) return
    const finishedAt = typeof params?.timestamp === 'number' ? params.timestamp : Date.now() / 1000
    pending.record.failed = true
    pending.record.errorText = capText(String(params?.errorText ?? '网络请求失败'), 500)
    pending.record.durationMs = Math.max(0, Math.round((finishedAt - pending.startedAt) * 1000))
    tab.pendingNetwork.delete(requestId)
    this.touch(tab)
  }

  // ----- views & metadata --------------------------------------------------

  private profileView(): BrowserProfileView {
    const persistent = this.profileMode === 'persistent'
    return {
      mode: this.profileMode,
      scope: this.profileScope,
      key: this.profileKey,
      persistent,
      keepOnClose: persistent ? this.keepProfileFlag : false,
      retained: persistent ? this.profileRetained : false,
    }
  }

  private tabViews(): BrowserTabView[] {
    const views: BrowserTabView[] = []
    for (const id of this.tabOrder) {
      const tab = this.tabs.get(id)
      if (!tab) continue
      views.push({
        tabId: tab.tabId,
        title: tab.title,
        url: tab.url,
        loading: tab.loading,
        canGoBack: tab.canGoBack,
        canGoForward: tab.canGoForward,
        active: tab.tabId === this.activeTabId,
        createdAt: tab.createdAt,
        profileId: null,
        annotationsCount: 0,
      })
    }
    return views
  }

  publicView(): BrowserView {
    const active = this.activeTab()
    const runtimeKind: 'managed' | 'system' = this.executable.explicit ? 'managed' : 'system'
    return {
      browserId: this.id,
      pageRevision: this.pageRevision,
      snapshotRevision: this.snapshotRevision,
      title: active?.title ?? '',
      url: active?.url ?? 'about:blank',
      loading: active?.loading ?? false,
      state: this.state,
      canGoBack: active?.canGoBack ?? false,
      canGoForward: active?.canGoForward ?? false,
      viewport: { ...this.viewport },
      error: this.error ?? active?.error ?? null,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      closedAt: this.closedAt,
      tabs: this.tabViews(),
      activeTabId: this.activeTabId,
      profile: this.profileView(),
      selectedElement: this.selectedElement
        ? {
            ...this.selectedElement,
            attributes: { ...this.selectedElement.attributes },
            boundingBox: { ...this.selectedElement.boundingBox },
          }
        : null,
      localPreviewOrigin: this.approvedLocalPreviewOrigin,
      workspaceId: null,
      spaceId: null,
      projectId: null,
      worktreePath: null,
      ownerSessionId: null,
      runtime: runtimeKind,
      runtimeKind,
      runtimeVersion: null,
      profileId: null,
      lastActor: null,
      annotations: [],
      annotationsCount: 0,
      device: this.deviceState ? { ...this.deviceState } : null,
    }
  }

  private effectiveUrlPolicy(): BrowserUrlPolicy {
    const approved = this.approvedLocalPreviewOrigin
    if (!approved) return this.urlPolicy
    return {
      ...this.urlPolicy,
      allowLocalOrigins: [...(this.urlPolicy.allowLocalOrigins ?? []), approved],
    }
  }

  private syncLocalPreviewApproval(url: string, tab?: BrowserTab): void {
    if (!this.approvedLocalPreviewOrigin) return
    if (tab && this.activeTabId !== tab.tabId) return
    let origin: string | null = null
    try {
      const parsed = new URL(url)
      const protocol = parsed.protocol.toLowerCase()
      if ((protocol === 'http:' || protocol === 'https:') && !parsed.username && !parsed.password) {
        origin = parsed.origin
      }
    } catch {
      origin = null
    }
    // about:blank is not a different origin; opening a blank tab must not
    // revoke approval for an existing local preview tab.
    if (origin === null && url.trim().toLowerCase() === 'about:blank') return
    if (origin !== this.approvedLocalPreviewOrigin) {
      this.approvedLocalPreviewOrigin = null
    }
  }

  private applyNavigationLocalPreviewApproval(previewOrigin: string | null, destinationUrl: string): void {
    if (previewOrigin) {
      this.approvedLocalPreviewOrigin = previewOrigin
      return
    }
    if (!this.approvedLocalPreviewOrigin) return
    if (destinationUrl.trim().toLowerCase() === 'about:blank') return
    let destinationOrigin: string | null = null
    try {
      const parsed = new URL(destinationUrl)
      const protocol = parsed.protocol.toLowerCase()
      if ((protocol === 'http:' || protocol === 'https:') && !parsed.username && !parsed.password) {
        destinationOrigin = parsed.origin
      }
    } catch {
      destinationOrigin = null
    }
    if (destinationOrigin !== this.approvedLocalPreviewOrigin) {
      this.approvedLocalPreviewOrigin = null
    }
  }

  snapshot(): BrowserSessionSnapshot {
    return {
      view: this.publicView(),
      records: this.logRecords.map((record) => ({ ...record })),
      nextSeq: this.nextSeq,
      droppedRecords: this.droppedRecords,
    }
  }

  private async refreshMetadata(tab: BrowserTab | null = this.activeTab()): Promise<void> {
    if (!tab || tab.closing) return
    if (!this.browserCdp || this.closing || this.state !== 'open') return
    // A pending JS dialog blocks the renderer's runtime; skip metadata probes
    // until dialogRespond handles the queued dialog.
    if (this.dialogOpen || this.dialogQueue.length > 0) return
    const previousUrl = tab.url
    const cdp = tab.cdp
    try {
      const evaluation = await cdp.send<{
        result?: { value?: { url?: unknown; title?: unknown } | string }
      }>(
        'Runtime.evaluate',
        {
          expression: '({ url: location.href, title: document.title })',
          returnByValue: true,
        },
        2_500,
      )
      let value = evaluation.result?.value
      if (typeof value === 'string') {
        try {
          value = JSON.parse(value) as { url?: unknown; title?: unknown }
        } catch {
          value = undefined
        }
      }
      if (value && typeof value === 'object') {
        const rawUrl = typeof value.url === 'string' ? value.url : null
        const rawTitle = typeof value.title === 'string' ? value.title : null
        if (rawUrl !== null && isAllowedRuntimeUrl(rawUrl, this.effectiveUrlPolicy())) {
          tab.url = rawUrl
          if (rawTitle !== null) tab.title = capText(rawTitle, 500)
        } else if (rawUrl !== null) {
          tab.url = 'about:blank'
          tab.title = ''
          tab.loading = false
          tab.error = '已阻止不受支持的页面协议，仅允许 http、https 与 about:blank。'
          if (tab.tabId === this.activeTabId) this.error = tab.error
          if (this.selectedElement?.tabId === tab.tabId) this.selectedElement = null
          try {
            await cdp.send('Page.navigate', { url: 'about:blank' }, 2_000)
          } catch {
            // ignore reset failure
          }
        } else if (rawTitle !== null) {
          tab.title = capText(rawTitle, 500)
        }
        this.syncLocalPreviewApproval(tab.url, tab)
      }
    } catch {
      // A context can disappear during navigation; the next refresh will catch up.
    }
    try {
      const history = await cdp.send<{ currentIndex?: number; entries?: unknown[] }>(
        'Page.getNavigationHistory',
        {},
        2_500,
      )
      const index = typeof history.currentIndex === 'number' ? history.currentIndex : 0
      const count = Array.isArray(history.entries) ? history.entries.length : 0
      tab.canGoBack = index > 0
      tab.canGoForward = index >= 0 && index < count - 1
    } catch {
      // Keep previous history affordances if the history call fails transiently.
    }
    if (tab.url !== previousUrl) this.invalidateElementRefs()
  }

  async view(refresh = true): Promise<BrowserView> {
    if (refresh && this.isOpen) await this.refreshMetadata(this.activeTab())
    return this.publicView()
  }

  getRecords(query: BrowserRecordsQuery = {}): BrowserRecordsResult {
    const after = typeof query.after === 'number' && Number.isFinite(query.after) ? Math.max(0, Math.trunc(query.after)) : 0
    const kind = query.kind ?? 'all'
    const limit =
      typeof query.limit === 'number' && Number.isFinite(query.limit)
        ? Math.min(BROWSER_MAX_RECORDS, Math.max(1, Math.trunc(query.limit)))
        : BROWSER_MAX_RECORDS
    const filtered = this.logRecords.filter(
      (record) => record.seq > after && (kind === 'all' || record.kind === kind),
    )
    const page = filtered.slice(0, limit)
    return {
      records: page.map((record) => ({ ...record })),
      nextAfter: page.length > 0 ? page[page.length - 1]!.seq : after,
      latestSeq: this.nextSeq - 1,
      dropped: this.droppedRecords,
    }
  }

  // ----- actions -----------------------------------------------------------

  async act(input: BrowserSessionAction, options: BrowserActionExecutionOptions = {}): Promise<BrowserView> {
    const outcome = await this.actDetailed(input, options)
    return outcome.view
  }

  async actDetailed(
    input: BrowserSessionAction,
    options: BrowserActionExecutionOptions = {},
  ): Promise<BrowserActionResult> {
    const run = this.actionQueue.then(
      () => this.runAction(input, options),
      () => this.runAction(input, options),
    )
    this.actionQueue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  private invalidateElementRefs(bump = true): void {
    if (bump) this.snapshotRevision += 1
    this.elementRefs.clear()
  }

  private throwElementRefStale(details: Record<string, unknown>): BrowserRuntimeError {
    return new BrowserRuntimeError(
      409,
      'ELEMENT_REF_STALE',
      `元素引用已失效（snapshotRevision=${this.snapshotRevision}），请重新获取页面快照后再试。`,
      'The element reference is stale; refresh the page snapshot and try again.',
      { browserId: this.id, snapshotRevision: this.snapshotRevision, ...details },
    )
  }

  private checkSnapshotRevision(snapshotRevision: number | undefined): void {
    if (snapshotRevision === undefined) return
    if (!Number.isInteger(snapshotRevision) || snapshotRevision !== this.snapshotRevision) {
      throw this.throwElementRefStale({
        expectedSnapshotRevision: snapshotRevision,
        currentSnapshotRevision: this.snapshotRevision,
      })
    }
  }

  private ensureOpen(): void {
    if (!this.isOpen) {
      throw new BrowserRuntimeError(
        409,
        'INVALID_STATE_TRANSITION',
        '浏览器已关闭，不能继续操作。',
        'The browser is closed and cannot perform this action.',
        { browserId: this.id },
      )
    }
    if (!this.browserCdp) {
      throw new BrowserRuntimeError(
        503,
        'ACTION_NOT_AVAILABLE',
        '浏览器连接尚未就绪。',
        'The browser connection is not ready.',
        { browserId: this.id },
      )
    }
  }

  private checkRevision(pageRevision: number | undefined): void {
    if (pageRevision === undefined) return
    if (!Number.isInteger(pageRevision) || pageRevision !== this.pageRevision) {
      throw new BrowserRuntimeError(
        409,
        'VERSION_CONFLICT',
        '浏览器页面修订已过期，请刷新后重试。',
        'The browser page revision is stale; refresh and try again.',
        {
          browserId: this.id,
          expectedPageRevision: pageRevision,
          currentPageRevision: this.pageRevision,
        },
      )
    }
  }

  private wrapCdpError(error: unknown, stage: string): BrowserRuntimeError {
    if (error instanceof BrowserRuntimeError) return error
    const message = error instanceof Error ? error.message : String(error)
    const timedOut = /超时|timed out|timeout/i.test(message)
    return new BrowserRuntimeError(
      timedOut ? 504 : 502,
      'INTERNAL_ERROR',
      `浏览器${stage}失败：${capText(message, 600)}`,
      `Browser ${stage} failed: ${capText(message, 600)}`,
      { browserId: this.id, stage },
    )
  }

  private async resetTabToBlank(tab: BrowserTab): Promise<void> {
    tab.url = 'about:blank'
    tab.title = ''
    tab.loading = false
    if (this.selectedElement?.tabId === tab.tabId) this.selectedElement = null
    try {
      await tab.cdp.send('Page.navigate', { url: 'about:blank' }, this.actionTimeoutMs)
    } catch {
      // ignore reset failure
    }
    await this.refreshMetadata(tab)
  }

  private async throwIfBlocked(tab: BrowserTab): Promise<void> {
    if (tab.error?.startsWith('已阻止')) {
      const message = tab.error
      await this.resetTabToBlank(tab)
      this.touch(tab)
      throw new BrowserRuntimeError(
        400,
        'VALIDATION_ERROR',
        message,
        'Blocked navigation to a restricted address.',
        { browserId: this.id, tabId: tab.tabId, reason: 'blocked-navigation' },
      )
    }
  }

  private async navigateTab(tab: BrowserTab, url: string): Promise<void> {
    const startCounter = tab.loadStartedCounter
    const downloadsBefore = this.downloadAttemptCount
    const result = await tab.cdp.send<{ errorText?: string }>(
      'Page.navigate',
      { url },
      this.actionTimeoutMs,
    )
    if (typeof result.errorText === 'string' && result.errorText.length > 0) {
      if (this.allowDownloads) {
        const deadline = Date.now() + 350
        while (this.downloadAttemptCount === downloadsBefore && Date.now() < deadline) {
          await delay(20)
        }
        if (this.downloadAttemptCount > downloadsBefore) {
          // Chromium reports net::ERR_ABORTED when navigation turns into a
          // download; the Browser.download* events record it honestly.
          tab.loading = false
          tab.error = null
          this.touch(tab)
          return
        }
      }
      tab.loading = false
      const blocked = tab.error?.startsWith('已阻止') || /ERR_BLOCKED_BY_CLIENT/i.test(result.errorText)
      await this.resetTabToBlank(tab)
      this.touch(tab)
      if (blocked) {
        throw new BrowserRuntimeError(
          400,
          'VALIDATION_ERROR',
          tab.error ?? '已阻止访问受限制地址。',
          'Blocked navigation to a restricted address.',
          { browserId: this.id, tabId: tab.tabId, reason: 'blocked-navigation' },
        )
      }
      throw new BrowserRuntimeError(
        502,
        'INTERNAL_ERROR',
        `页面导航失败：${result.errorText}`,
        `Page navigation failed: ${result.errorText}`,
        { browserId: this.id, stage: 'navigate', navError: result.errorText },
      )
    }
    await this.waitForLoadCycle(tab, startCounter)
    await this.refreshMetadata(tab)
    await this.throwIfBlocked(tab)
    this.touch(tab)
  }

  private async runAction(
    input: BrowserSessionAction,
    options: BrowserActionExecutionOptions = {},
  ): Promise<BrowserActionResult> {
    this.ensureOpen()
    this.checkRevision(input.pageRevision)
    this.checkSnapshotRevision('snapshotRevision' in input ? input.snapshotRevision : undefined)
    const tab = this.requireActiveTab()
    const client = tab.cdp
    let resultValue: unknown
    let hasResult = false
    let snapshotValue: BrowserSnapshotView | undefined
    const setResult = (value: unknown): void => {
      resultValue = value
      hasResult = true
    }
    try {
      switch (input.action) {
        case 'navigate': {
          const resolved = resolveBrowserNavigationUrl(
            input.url,
            this.urlPolicy,
            input.allowLocalPreview === true,
            this.approvedLocalPreviewOrigin,
          )
          this.applyNavigationLocalPreviewApproval(resolved.previewOrigin, resolved.url)
          this.pageRevision += 1
          this.invalidateElementRefs()
          this.error = null
          tab.error = null
          this.selectedElement = null
          this.touch(tab)
          await this.navigateTab(tab, resolved.url)
          break
        }
        case 'back':
        case 'forward': {
          const history = await client.send<{
            currentIndex?: number
            entries?: Array<{ id?: number; url?: string }>
          }>('Page.getNavigationHistory', {}, this.actionTimeoutMs)
          const index = typeof history.currentIndex === 'number' ? history.currentIndex : 0
          const entries = Array.isArray(history.entries) ? history.entries : []
          if (input.action === 'back' && index <= 0) {
            throw new BrowserRuntimeError(
              409,
              'INVALID_STATE_TRANSITION',
              '没有可后退的历史记录。',
              'There is no history entry to go back to.',
              { browserId: this.id },
            )
          }
          if (input.action === 'forward' && index >= entries.length - 1) {
            throw new BrowserRuntimeError(
              409,
              'INVALID_STATE_TRANSITION',
              '没有可前进的历史记录。',
              'There is no history entry to go forward to.',
              { browserId: this.id },
            )
          }
          const startCounter = tab.loadStartedCounter
          this.pageRevision += 1
          this.invalidateElementRefs()
          this.error = null
          tab.error = null
          this.selectedElement = null
          this.touch(tab)
          await client.send(
            'Runtime.evaluate',
            {
              expression: input.action === 'back' ? 'history.back()' : 'history.forward()',
              userGesture: true,
            },
            this.actionTimeoutMs,
          )
          await this.waitForLoadCycle(tab, startCounter)
          await this.refreshMetadata(tab)
          await this.throwIfBlocked(tab)
          this.touch(tab)
          break
        }
        case 'reload': {
          const startCounter = tab.loadStartedCounter
          this.pageRevision += 1
          this.invalidateElementRefs()
          this.error = null
          tab.error = null
          this.selectedElement = null
          this.touch(tab)
          await client.send('Page.reload', {}, this.actionTimeoutMs)
          await this.waitForLoadCycle(tab, startCounter)
          await this.refreshMetadata(tab)
          await this.throwIfBlocked(tab)
          this.touch(tab)
          break
        }
        case 'click':
        case 'dblclick': {
          const point = await this.resolveActionPoint(tab, input, { requireTarget: false })
          this.validatePoint(point.x, point.y)
          const button = input.button ?? 'left'
          const mask = CLICK_BUTTONS[button]
          this.pageRevision += 1
          this.error = null
          await this.sendInputWithDialogRace(tab, 'Input.dispatchMouseEvent', {
            type: 'mouseMoved',
            x: point.x,
            y: point.y,
            button: 'none',
            buttons: 0,
          })
          const counts = input.action === 'dblclick' ? [1, 2] : [1]
          for (const count of counts) {
            if (this.dialogOpen) break
            await this.sendInputWithDialogRace(tab, 'Input.dispatchMouseEvent', {
              type: 'mousePressed',
              x: point.x,
              y: point.y,
              button,
              buttons: mask,
              clickCount: count,
            })
            if (this.dialogOpen) break
            await this.sendInputWithDialogRace(tab, 'Input.dispatchMouseEvent', {
              type: 'mouseReleased',
              x: point.x,
              y: point.y,
              button,
              buttons: 0,
              clickCount: count,
            })
          }
          await delay(60)
          await this.refreshMetadata(tab)
          this.touch(tab)
          break
        }
        case 'drag': {
          this.validatePoint(input.x, input.y)
          this.validatePoint(input.toX, input.toY)
          const button = input.button ?? 'left'
          const mask = CLICK_BUTTONS[button]
          this.pageRevision += 1
          this.error = null
          await client.send('Input.dispatchMouseEvent', {
            type: 'mouseMoved',
            x: input.x,
            y: input.y,
            button: 'none',
            buttons: 0,
          })
          await client.send('Input.dispatchMouseEvent', {
            type: 'mousePressed',
            x: input.x,
            y: input.y,
            button,
            buttons: mask,
            clickCount: 1,
          })
          const steps = 8
          for (let step = 1; step <= steps; step += 1) {
            const ratio = step / steps
            await client.send('Input.dispatchMouseEvent', {
              type: 'mouseMoved',
              x: Math.round((input.x + (input.toX - input.x) * ratio) * 100) / 100,
              y: Math.round((input.y + (input.toY - input.y) * ratio) * 100) / 100,
              button,
              buttons: mask,
            })
            await delay(12)
          }
          await client.send('Input.dispatchMouseEvent', {
            type: 'mouseReleased',
            x: input.toX,
            y: input.toY,
            button,
            buttons: 0,
            clickCount: 1,
          })
          await delay(60)
          await this.refreshMetadata(tab)
          this.touch(tab)
          break
        }
        case 'type': {
          const text = typeof input.text === 'string' ? input.text : ''
          if (!text) {
            throw new BrowserRuntimeError(400, 'VALIDATION_ERROR', '输入文本不能为空。', 'Text must not be empty.', {
              field: 'text',
            })
          }
          if (text.length > BROWSER_MAX_TEXT_LENGTH) {
            throw new BrowserRuntimeError(
              413,
              'REQUEST_TOO_LARGE',
              `输入文本过长，最多允许 ${BROWSER_MAX_TEXT_LENGTH} 个字符。`,
              `Text is too long; the maximum is ${BROWSER_MAX_TEXT_LENGTH} characters.`,
              { field: 'text', maxLength: BROWSER_MAX_TEXT_LENGTH },
            )
          }
          if (input.elementRef !== undefined || input.selector !== undefined) {
            await this.callElementFunction(
              tab,
              { elementRef: input.elementRef, selector: input.selector },
              `function() {
                if (!this || this.nodeType !== 1) throw new Error('target is not an element');
                if (typeof this.focus === 'function') this.focus();
                return true;
              }`,
            )
          }
          this.pageRevision += 1
          this.error = null
          await this.sendInputWithDialogRace(tab, 'Input.insertText', { text }, this.actionTimeoutMs)
          await delay(60)
          await this.refreshMetadata(tab)
          this.touch(tab)
          break
        }
        case 'key':
        case 'shortcut': {
          const parsed = parseKeyboardShortcut(composeKeyExpression(input.key, input.modifiers))
          this.pageRevision += 1
          this.error = null
          const common = {
            modifiers: parsed.modifiers,
            key: parsed.key,
            code: parsed.code,
            windowsVirtualKeyCode: parsed.vk,
            nativeVirtualKeyCode: parsed.vk,
          }
          if (parsed.text !== undefined) {
            await this.sendInputWithDialogRace(
              tab,
              'Input.dispatchKeyEvent',
              {
                type: 'keyDown',
                ...common,
                text: parsed.text,
                unmodifiedText: parsed.text,
              },
              this.actionTimeoutMs,
            )
          } else {
            await this.sendInputWithDialogRace(
              tab,
              'Input.dispatchKeyEvent',
              { type: 'rawKeyDown', ...common },
              this.actionTimeoutMs,
            )
          }
          if (!this.dialogOpen) {
            await this.sendInputWithDialogRace(
              tab,
              'Input.dispatchKeyEvent',
              { type: 'keyUp', ...common },
              this.actionTimeoutMs,
            )
          }
          await delay(60)
          await this.refreshMetadata(tab)
          this.touch(tab)
          break
        }
        case 'scroll': {
          const deltaX = input.deltaX ?? 0
          const deltaY = input.deltaY ?? 0
          if (!Number.isFinite(deltaX) || !Number.isFinite(deltaY)) {
            throw new BrowserRuntimeError(400, 'VALIDATION_ERROR', '滚动增量必须是数字。', 'Scroll deltas must be finite numbers.', {
              field: 'deltaX',
            })
          }
          const hasTarget = input.elementRef !== undefined || input.selector !== undefined
          if (hasTarget && deltaX === 0 && deltaY === 0) {
            await this.callElementFunction(
              tab,
              { elementRef: input.elementRef, selector: input.selector },
              `function() {
                if (!this || this.nodeType !== 1) throw new Error('target is not an element');
                this.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
                return true;
              }`,
            )
            this.pageRevision += 1
            this.error = null
            await delay(40)
            await this.refreshMetadata(tab)
            this.touch(tab)
            break
          }
          if (deltaX === 0 && deltaY === 0) {
            throw new BrowserRuntimeError(400, 'VALIDATION_ERROR', '滚动增量不能同时为 0。', 'Scroll deltas must not both be zero.', {
              field: 'deltaY',
            })
          }
          let x: number
          let y: number
          if (hasTarget) {
            const point = await this.resolveActionPoint(tab, input, { requireTarget: true })
            x = point.x
            y = point.y
          } else {
            x = input.x ?? Math.round(this.viewport.width / 2)
            y = input.y ?? Math.round(this.viewport.height / 2)
          }
          this.validatePoint(x, y)
          this.pageRevision += 1
          this.error = null
          await client.send('Input.dispatchMouseEvent', {
            type: 'mouseWheel',
            x,
            y,
            deltaX,
            deltaY,
            modifiers: 0,
            pointerType: 'mouse',
          })
          await delay(80)
          await this.refreshMetadata(tab)
          this.touch(tab)
          break
        }
        case 'inspect': {
          this.validatePoint(input.x, input.y)
          this.pageRevision += 1
          this.error = null
          tab.error = null
          this.touch(tab)
          const snapshot = await this.captureElementSnapshot(tab, input.x, input.y)
          this.selectedElement = snapshot
          this.touch(tab)
          break
        }
        case 'newTab': {
          const resolved =
            input.url === undefined
              ? { url: 'about:blank', previewOrigin: null }
              : resolveBrowserNavigationUrl(
                  input.url,
                  this.urlPolicy,
                  input.allowLocalPreview === true,
                  this.approvedLocalPreviewOrigin,
                )
          const url = resolved.url
          if (this.tabs.size >= BROWSER_MAX_TABS) {
            throw new BrowserRuntimeError(
              409,
              'RESOURCE_IN_USE',
              `标签页数量已达上限（${BROWSER_MAX_TABS} 个）。`,
              `The maximum number of tabs (${BROWSER_MAX_TABS}) has been reached.`,
              { maxTabs: BROWSER_MAX_TABS },
            )
          }
          this.applyNavigationLocalPreviewApproval(resolved.previewOrigin, url)
          this.pageRevision += 1
          this.invalidateElementRefs()
          this.error = null
          this.selectedElement = null
          this.touch(tab)
          const previousTab = this.activeTab()
          const created = await this.createNewTab()
          if (previousTab) await this.stopScreencast(previousTab)
          this.activeTabId = created.tabId
          await this.activateTabTarget(created)
          await this.startScreencast(created)
          if (url !== 'about:blank') {
            created.error = null
            try {
              await this.navigateTab(created, url)
            } catch (error) {
              this.touch(created)
              throw error
            }
          } else {
            await this.refreshMetadata(created)
          }
          this.touch(created)
          break
        }
        case 'switchTab': {
          const target = this.requireTab(input.tabId)
          if (this.activeTabId !== target.tabId) {
            const previousTab = this.activeTab()
            if (previousTab) await this.stopScreencast(previousTab)
            this.activeTabId = target.tabId
            this.pageRevision += 1
            this.invalidateElementRefs()
            this.error = null
            this.selectedElement = null
            await this.activateTabTarget(target)
            await this.refreshMetadata(target)
            await this.startScreencast(target)
            this.touch(target)
          } else {
            await this.refreshMetadata(target)
          }
          break
        }
        case 'closeTab': {
          const targetId = input.tabId ?? this.activeTabId ?? ''
          const target = this.requireTab(targetId)
          if (this.tabs.size <= 1) {
            throw new BrowserRuntimeError(
              409,
              'INVALID_STATE_TRANSITION',
              '至少需要保留一个标签页。',
              'At least one tab must remain open.',
              { browserId: this.id },
            )
          }
          const wasActive = this.activeTabId === target.tabId
          const index = this.tabOrder.indexOf(target.tabId)
          const neighborId = this.tabOrder[index + 1] ?? this.tabOrder[index - 1] ?? null
          await this.stopScreencast(target)
          target.closing = true
          target.loading = false
          this.tabs.delete(target.tabId)
          this.tabOrder = this.tabOrder.filter((id) => id !== target.tabId)
          target.pendingNetwork.clear()
          try {
            target.cdp.close()
          } catch {
            // ignore
          }
          try {
            await this.browserCdp?.send('Target.closeTarget', { targetId: target.targetId }, this.actionTimeoutMs)
          } catch {
            // Tab target may already be closed.
          }
          if (this.selectedElement?.tabId === target.tabId) this.selectedElement = null
          if (wasActive || !this.activeTabId || !this.tabs.has(this.activeTabId)) {
            const next =
              (neighborId ? this.tabs.get(neighborId) : undefined) ??
              (this.tabOrder[0] ? this.tabs.get(this.tabOrder[0]) : undefined) ??
              [...this.tabs.values()][0] ??
              null
            this.activeTabId = next?.tabId ?? null
            if (next) {
              await this.activateTabTarget(next)
              await this.refreshMetadata(next)
              await this.startScreencast(next)
            }
          }
          this.pageRevision += 1
          this.invalidateElementRefs()
          this.error = null
          this.touch(tab)
          break
        }
        case 'hover': {
          const point = await this.resolveActionPoint(tab, input, { requireTarget: false })
          this.validatePoint(point.x, point.y)
          this.pageRevision += 1
          this.error = null
          await client.send('Input.dispatchMouseEvent', {
            type: 'mouseMoved',
            x: point.x,
            y: point.y,
            button: 'none',
            buttons: 0,
          })
          await delay(30)
          await this.refreshMetadata(tab)
          this.touch(tab)
          break
        }
        case 'mouseMove': {
          this.validatePoint(input.x, input.y)
          this.pageRevision += 1
          this.error = null
          await client.send('Input.dispatchMouseEvent', {
            type: 'mouseMoved',
            x: input.x,
            y: input.y,
            button: 'none',
            buttons: 0,
          })
          await delay(20)
          await this.refreshMetadata(tab)
          this.touch(tab)
          break
        }
        case 'mouseDown':
        case 'mouseUp': {
          this.validatePoint(input.x, input.y)
          const button = input.button ?? 'left'
          const mask = CLICK_BUTTONS[button]
          this.pageRevision += 1
          this.error = null
          if (input.action === 'mouseDown') {
            await client.send('Input.dispatchMouseEvent', {
              type: 'mousePressed',
              x: input.x,
              y: input.y,
              button,
              buttons: mask,
              clickCount: 1,
            })
          } else {
            await client.send('Input.dispatchMouseEvent', {
              type: 'mouseReleased',
              x: input.x,
              y: input.y,
              button,
              buttons: 0,
              clickCount: 1,
            })
          }
          await delay(30)
          await this.refreshMetadata(tab)
          this.touch(tab)
          break
        }
        case 'wheel': {
          const deltaX = input.deltaX ?? 0
          const deltaY = input.deltaY ?? 0
          if (!Number.isFinite(deltaX) || !Number.isFinite(deltaY)) {
            throw new BrowserRuntimeError(400, 'VALIDATION_ERROR', '滚动增量必须是数字。', 'Wheel deltas must be finite numbers.', {
              field: 'deltaX',
            })
          }
          if (deltaX === 0 && deltaY === 0) {
            throw new BrowserRuntimeError(400, 'VALIDATION_ERROR', '滚动增量不能同时为 0。', 'Wheel deltas must not both be zero.', {
              field: 'deltaY',
            })
          }
          const x = input.x ?? Math.round(this.viewport.width / 2)
          const y = input.y ?? Math.round(this.viewport.height / 2)
          this.validatePoint(x, y)
          this.pageRevision += 1
          this.error = null
          await client.send('Input.dispatchMouseEvent', {
            type: 'mouseWheel',
            x,
            y,
            deltaX,
            deltaY,
            modifiers: 0,
            pointerType: 'mouse',
          })
          await delay(60)
          await this.refreshMetadata(tab)
          this.touch(tab)
          break
        }
        case 'fill': {
          await this.callElementFunction(
            tab,
            { elementRef: input.elementRef, selector: input.selector },
            `function(value) {
              var el = this;
              if (!el || el.nodeType !== 1) throw new Error('target is not an element');
              if (typeof el.focus === 'function') el.focus();
              var text = String(value == null ? '' : value);
              if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') {
                var proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : (el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype);
                var descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
                if (descriptor && descriptor.set) descriptor.set.call(el, text); else el.value = text;
                el.dispatchEvent(new Event('input', { bubbles: true }));
                el.dispatchEvent(new Event('change', { bubbles: true }));
                return { ok: true };
              }
              if (el.isContentEditable) {
                el.textContent = text;
                el.dispatchEvent(new Event('input', { bubbles: true }));
                return { ok: true };
              }
              throw new Error('element does not accept text input');
            }`,
            [input.value],
          )
          this.pageRevision += 1
          this.error = null
          await delay(30)
          await this.refreshMetadata(tab)
          this.touch(tab)
          break
        }
        case 'clear': {
          await this.callElementFunction(
            tab,
            { elementRef: input.elementRef, selector: input.selector },
            `function() {
              var el = this;
              if (!el || el.nodeType !== 1) throw new Error('target is not an element');
              if (typeof el.focus === 'function') el.focus();
              if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') {
                var proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : (el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype);
                var descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
                if (descriptor && descriptor.set) descriptor.set.call(el, ''); else el.value = '';
                if (el.tagName === 'SELECT') el.selectedIndex = -1;
                el.dispatchEvent(new Event('input', { bubbles: true }));
                el.dispatchEvent(new Event('change', { bubbles: true }));
                return { ok: true };
              }
              if (el.isContentEditable) {
                el.textContent = '';
                el.dispatchEvent(new Event('input', { bubbles: true }));
                return { ok: true };
              }
              throw new Error('element cannot be cleared');
            }`,
          )
          this.pageRevision += 1
          this.error = null
          await delay(30)
          await this.refreshMetadata(tab)
          this.touch(tab)
          break
        }
        case 'select': {
          await this.callElementFunction(
            tab,
            { elementRef: input.elementRef, selector: input.selector },
            `function(value) {
              var el = this;
              if (!el || el.nodeType !== 1 || el.tagName !== 'SELECT') throw new Error('target is not a select element');
              if (typeof el.focus === 'function') el.focus();
              var text = String(value == null ? '' : value);
              var descriptor = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
              if (descriptor && descriptor.set) descriptor.set.call(el, text); else el.value = text;
              if (el.value !== text) {
                var matched = false;
                for (var i = 0; i < el.options.length; i += 1) {
                  var option = el.options[i];
                  if (String(option.value) === text || String(option.text) === text) {
                    el.selectedIndex = i;
                    matched = true;
                    break;
                  }
                }
                if (!matched) throw new Error('select option not found: ' + text);
              }
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
              return { ok: true, value: el.value };
            }`,
            [input.value],
          )
          this.pageRevision += 1
          this.error = null
          await delay(30)
          await this.refreshMetadata(tab)
          this.touch(tab)
          break
        }
        case 'check':
        case 'uncheck': {
          const wanted = input.action === 'check'
          await this.callElementFunction(
            tab,
            { elementRef: input.elementRef, selector: input.selector },
            `function(wanted) {
              var el = this;
              if (!el || el.nodeType !== 1) throw new Error('target is not an element');
              var type = String(el.tagName === 'INPUT' ? el.type : '').toLowerCase();
              if (type !== 'checkbox' && type !== 'radio') throw new Error('target is not a checkbox or radio input');
              if (typeof el.focus === 'function') el.focus();
              if (el.checked !== Boolean(wanted)) {
                el.checked = Boolean(wanted);
                el.dispatchEvent(new Event('input', { bubbles: true }));
                el.dispatchEvent(new Event('change', { bubbles: true }));
              }
              return { ok: true, checked: Boolean(el.checked) };
            }`,
            [wanted],
          )
          this.pageRevision += 1
          this.error = null
          await delay(30)
          await this.refreshMetadata(tab)
          this.touch(tab)
          break
        }
        case 'focus': {
          await this.callElementFunction(
            tab,
            { elementRef: input.elementRef, selector: input.selector },
            `function() {
              var el = this;
              if (!el || el.nodeType !== 1) throw new Error('target is not an element');
              if (typeof el.focus !== 'function') throw new Error('target cannot be focused');
              el.focus();
              return { ok: true, focused: document.activeElement === el };
            }`,
          )
          this.pageRevision += 1
          this.error = null
          await delay(20)
          await this.refreshMetadata(tab)
          this.touch(tab)
          break
        }
        case 'scrollIntoView': {
          await this.callElementFunction(
            tab,
            { elementRef: input.elementRef, selector: input.selector },
            `function() {
              var el = this;
              if (!el || el.nodeType !== 1) throw new Error('target is not an element');
              el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
              return true;
            }`,
          )
          this.pageRevision += 1
          this.error = null
          await delay(40)
          await this.refreshMetadata(tab)
          this.touch(tab)
          break
        }
        case 'snapshot': {
          let snapshotTab = tab
          if (input.tabId !== undefined) {
            const requested = this.requireTab(input.tabId)
            snapshotTab = requested
          }
          snapshotValue = await this.buildAccessibilitySnapshot(snapshotTab, {
            ...(input.depth === undefined ? {} : { depth: input.depth }),
            ...(input.maxNodes === undefined ? {} : { maxNodes: input.maxNodes }),
          })
          this.updatedAt = nowIso()
          break
        }
        case 'get': {
          const what = input.what
          if (what === 'url' || what === 'title') {
            await this.refreshMetadata(tab)
            setResult({ what, value: what === 'url' ? tab.url : tab.title })
            break
          }
          const target = { elementRef: input.elementRef, selector: input.selector }
          if (input.elementRef === undefined && input.selector === undefined) {
            throw new BrowserRuntimeError(400, 'VALIDATION_ERROR', `get(${what}) 需要 elementRef 或 selector。`, `get(${what}) requires elementRef or selector.`, {
              field: 'elementRef',
            })
          }
          const valueRaw = await this.callElementFunction(
            tab,
            target,
            `function(what, attr) {
              var el = this;
              if (!el || el.nodeType !== 1) throw new Error('target is not an element');
              if (what === 'text') {
                var text = typeof el.innerText === 'string' && el.innerText.length > 0 ? el.innerText : String(el.textContent || '');
                return { ok: true, value: String(text) };
              }
              if (what === 'html') return { ok: true, value: String(el.outerHTML || '') };
              if (what === 'value') {
                var tag = String(el.tagName || '').toUpperCase();
                var type = String(el.type || '').toLowerCase();
                var identity = String(el.name || '') + ' ' + String(el.id || '');
                if ((tag === 'INPUT' && type === 'password') || /pass|secret|token/i.test(identity)) {
                  return { ok: true, value: '••••••' };
                }
                var v = 'value' in el ? el.value : (el.getAttribute('value') || '');
                return { ok: true, value: String(v == null ? '' : v) };
              }
              if (what === 'attr') {
                var name = String(attr || '');
                var raw = el.getAttribute(name);
                if (raw === null) return { ok: true, value: null };
                if (/(?:pass(?:word|wd)?|pwd|secret|token|auth(?:orization)?|cookie|session|api[_-]?key|access[_-]?key|credential)/i.test(name)) {
                  return { ok: true, value: '••••••' };
                }
                return { ok: true, value: String(raw) };
              }
              throw new Error('unsupported get target: ' + String(what));
            }`,
            [what, input.attr ?? ''],
          )
          if (input.attr !== undefined && input.attr.length > 0) {
            // no-op: attr name already validated in schema/runtime helper
          }
          const record = valueRaw && typeof valueRaw === 'object' ? (valueRaw as { value?: unknown }) : null
          let value = record && 'value' in record ? record.value : valueRaw
          if (what === 'value' && input.attr !== undefined) {
            throw new BrowserRuntimeError(400, 'VALIDATION_ERROR', 'get(value) 不接受 attr 参数。', 'get(value) does not accept attr.', {
              field: 'attr',
            })
          }
          if (what === 'attr' && (!input.attr || !/^[A-Za-z_:][A-Za-z0-9_:.-]{0,99}$/.test(input.attr))) {
            throw new BrowserRuntimeError(400, 'VALIDATION_ERROR', 'get(attr) 需要合法的属性名。', 'get(attr) requires a valid attribute name.', {
              field: 'attr',
            })
          }
          if (typeof value === 'string') {
            value = what === 'text' || what === 'value' || what === 'attr' ? redactSensitiveText(value) : redactSensitiveText(value)
            if (typeof value === 'string') value = capText(value, what === 'html' ? BROWSER_MAX_TEXT_LENGTH * 3 : BROWSER_MAX_TEXT_LENGTH)
          }
          setResult({ what, value: value === undefined ? null : value })
          break
        }
        case 'is': {
          const target = { elementRef: input.elementRef, selector: input.selector }
          if (input.elementRef === undefined && input.selector === undefined) {
            throw new BrowserRuntimeError(400, 'VALIDATION_ERROR', 'is 动作需要 elementRef 或 selector。', 'is action requires elementRef or selector.', {
              field: 'elementRef',
            })
          }
          const valueRaw = await this.callElementFunction(
            tab,
            target,
            `function(what) {
              var el = this;
              if (!el || el.nodeType !== 1) return false;
              if (what === 'visible') {
                if (typeof el.getBoundingClientRect !== 'function') return false;
                var rect = el.getBoundingClientRect();
                var style = typeof window !== 'undefined' && window.getComputedStyle ? window.getComputedStyle(el) : null;
                if (!rect || rect.width <= 0 || rect.height <= 0) return false;
                if (rect.bottom < 0 || rect.right < 0) return false;
                if (style && (style.visibility === 'hidden' || style.visibility === 'collapse' || style.display === 'none' || style.opacity === '0')) return false;
                return true;
              }
              if (what === 'enabled') {
                if (el.disabled === true) return false;
                if (el.getAttribute && el.getAttribute('aria-disabled') === 'true') return false;
                var parent = el.parentElement;
                while (parent) {
                  if (parent.disabled === true) return false;
                  parent = parent.parentElement;
                }
                return true;
              }
              if (what === 'checked') {
                if (typeof el.checked === 'boolean') return el.checked;
                if (el.getAttribute) {
                  var aria = el.getAttribute('aria-checked');
                  if (aria === 'true') return true;
                  if (aria === 'false') return false;
                }
                return false;
              }
              throw new Error('unsupported is target: ' + String(what));
            }`,
            [input.what],
          )
          let boolValue = Boolean(valueRaw)
          if (valueRaw && typeof valueRaw === 'object' && 'value' in (valueRaw as Record<string, unknown>)) {
            boolValue = Boolean((valueRaw as { value?: unknown }).value)
          }
          setResult({ what: input.what, value: boolValue })
          break
        }
        case 'eval': {
          const expression = typeof input.expression === 'string' ? input.expression : ''
          if (!expression.trim()) {
            throw new BrowserRuntimeError(400, 'VALIDATION_ERROR', 'eval 表达式不能为空。', 'eval expression must not be empty.', {
              field: 'expression',
            })
          }
          if (expression.length > BROWSER_EVAL_MAX_EXPRESSION) {
            throw new BrowserRuntimeError(413, 'REQUEST_TOO_LARGE', `eval 表达式过长（最多 ${BROWSER_EVAL_MAX_EXPRESSION} 字符）。`, `eval expression is too long (maximum ${BROWSER_EVAL_MAX_EXPRESSION} characters).`, {
              field: 'expression',
              maxLength: BROWSER_EVAL_MAX_EXPRESSION,
            })
          }
          this.assertScriptableTab(tab)
          let dialogPending = false
          let evaluation: { result?: Record<string, unknown>; exceptionDetails?: Record<string, unknown> } = {}
          try {
            const raced = await this.sendCommandWithDialogRace<{
              result?: Record<string, unknown>
              exceptionDetails?: Record<string, unknown>
            }>(
              tab,
              'Runtime.evaluate',
              {
                expression,
                awaitPromise: input.awaitPromise === true,
                returnByValue: true,
                userGesture: true,
                silent: true,
              },
              BROWSER_EVAL_TIMEOUT_MS,
            )
            if (raced.kind === 'dialog') {
              dialogPending = true
            } else {
              evaluation = raced.value
            }
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            if (/超时|timeout|timed out/i.test(message)) {
              throw new BrowserRuntimeError(504, 'INTERNAL_ERROR', `eval 执行超时（${BROWSER_EVAL_TIMEOUT_MS}ms）。`, `eval timed out after ${BROWSER_EVAL_TIMEOUT_MS}ms.`, {
                field: 'expression',
                timeoutMs: BROWSER_EVAL_TIMEOUT_MS,
              })
            }
            throw this.wrapCdpError(error, '求值')
          }
          if (dialogPending) {
            this.pageRevision += 1
            this.error = null
            setResult({ value: null, type: 'undefined', dialogPending: true })
            this.touch(tab)
            break
          }
          if (evaluation.exceptionDetails) {
            const exception = evaluation.exceptionDetails.exception as Record<string, unknown> | undefined
            const description =
              typeof exception?.description === 'string'
                ? exception.description
                : typeof evaluation.exceptionDetails.text === 'string'
                  ? evaluation.exceptionDetails.text
                  : 'evaluation exception'
            throw new BrowserRuntimeError(
              400,
              'VALIDATION_ERROR',
              `页面求值异常：${capText(redactSensitiveText(description), 500)}`,
              `Page evaluation threw: ${capText(redactSensitiveText(description), 500)}`,
              { field: 'expression', stage: 'eval' },
            )
          }
          const remote = evaluation.result ?? {}
          const remoteType = typeof remote.type === 'string' ? remote.type : 'undefined'
          let value: unknown
          if ('value' in remote && remote.value !== undefined) value = remote.value
          else if (typeof remote.unserializableValue === 'string') value = null
          else if (remoteType === 'undefined') value = null
          else if (typeof remote.description === 'string') value = null
          else value = null
          let serializedBytes = 0
          try {
            serializedBytes = Buffer.byteLength(JSON.stringify({ value }), 'utf8')
          } catch {
            throw new BrowserRuntimeError(400, 'VALIDATION_ERROR', 'eval 结果无法序列化为 JSON。', 'eval result is not JSON-serializable.', {
              field: 'expression',
            })
          }
          if (serializedBytes > BROWSER_EVAL_MAX_RESULT_BYTES) {
            throw new BrowserRuntimeError(
              413,
              'REQUEST_TOO_LARGE',
              `eval 结果超过 ${BROWSER_EVAL_MAX_RESULT_BYTES} 字节上限。`,
              `eval result exceeds the ${BROWSER_EVAL_MAX_RESULT_BYTES}-byte limit.`,
              { maxBytes: BROWSER_EVAL_MAX_RESULT_BYTES, observedBytes: serializedBytes },
            )
          }
          this.pageRevision += 1
          this.error = null
          setResult({
            value,
            type: remoteType,
            ...(typeof remote.unserializableValue === 'string' ? { unserializableValue: remote.unserializableValue } : {}),
          })
          await delay(20)
          await this.refreshMetadata(tab)
          this.touch(tab)
          break
        }
        case 'setViewport': {
          const width = input.width
          const height = input.height
          const scale = input.deviceScaleFactor ?? 1
          if (!Number.isInteger(width) || !Number.isInteger(height) || width < 50 || height < 50 || width > 8192 || height > 8192) {
            throw new BrowserRuntimeError(400, 'VALIDATION_ERROR', '视口尺寸不合法（允许 50–8192 的整数）。', 'Viewport dimensions are invalid (integers 50–8192 are allowed).', {
              field: 'width',
            })
          }
          if (!Number.isFinite(scale) || scale < 0.1 || scale > 5) {
            throw new BrowserRuntimeError(400, 'VALIDATION_ERROR', 'deviceScaleFactor 必须在 0.1–5 之间。', 'deviceScaleFactor must be between 0.1 and 5.', {
              field: 'deviceScaleFactor',
            })
          }
          await client.send(
            'Emulation.setDeviceMetricsOverride',
            { width, height, deviceScaleFactor: scale, mobile: false },
            this.actionTimeoutMs,
          )
          try {
            await client.send('Emulation.setTouchEmulationEnabled', { enabled: false }, 2_000)
          } catch {
            // ignore touch reset failures on older builds
          }
          this.viewport = { width, height }
          this.deviceState = null
          this.pageRevision += 1
          this.error = null
          await delay(40)
          await this.refreshMetadata(tab)
          this.touch(tab)
          break
        }
        case 'screenshot': {
          setResult({
            mimeType: 'image/png',
            revision: this.pageRevision,
            note: 'Use GET /api/v1/studio/browsers/:bid/screenshot for binary PNG bytes; actions never return inline image data.',
          })
          break
        }
        case 'setDevice': {
          const width = input.width ?? this.viewport.width
          const height = input.height ?? this.viewport.height
          const scale = input.deviceScaleFactor ?? 1
          if (!Number.isInteger(width) || !Number.isInteger(height) || width < 50 || height < 50 || width > 8192 || height > 8192) {
            throw new BrowserRuntimeError(400, 'VALIDATION_ERROR', '设备尺寸不合法（允许 50–8192 的整数）。', 'Device dimensions are invalid (integers 50–8192 are allowed).', {
              field: 'width',
            })
          }
          if (!Number.isFinite(scale) || scale < 0.1 || scale > 5) {
            throw new BrowserRuntimeError(400, 'VALIDATION_ERROR', 'deviceScaleFactor 必须在 0.1–5 之间。', 'deviceScaleFactor must be between 0.1 and 5.', {
              field: 'deviceScaleFactor',
            })
          }
          if (input.name !== undefined && (input.name.length > 100 || /[\u0000-\u001f\u007f]/.test(input.name))) {
            throw new BrowserRuntimeError(400, 'VALIDATION_ERROR', '设备名称不合法。', 'Device name is invalid.', { field: 'name' })
          }
          if (input.userAgent !== undefined && (input.userAgent.length > 1_000 || /[\u0000-\u001f\u007f]/.test(input.userAgent))) {
            throw new BrowserRuntimeError(400, 'VALIDATION_ERROR', 'userAgent 不合法。', 'userAgent is invalid.', { field: 'userAgent' })
          }
          const isMobile = input.isMobile === true
          const hasTouch = input.hasTouch === true
          try {
            for (const targetTab of [...this.tabs.values()]) {
              if (targetTab.closing) continue
              await targetTab.cdp.send(
                'Emulation.setDeviceMetricsOverride',
                {
                  width,
                  height,
                  deviceScaleFactor: scale,
                  mobile: isMobile,
                  screenWidth: width,
                  screenHeight: height,
                },
                this.actionTimeoutMs,
              )
              await targetTab.cdp.send(
                'Emulation.setTouchEmulationEnabled',
                { enabled: hasTouch, ...(hasTouch ? { maxTouchPoints: 1 } : {}) },
                this.actionTimeoutMs,
              )
              if (input.userAgent !== undefined) {
                await targetTab.cdp.send(
                  'Emulation.setUserAgentOverride',
                  { userAgent: input.userAgent },
                  this.actionTimeoutMs,
                )
              }
            }
          } catch (error) {
            throw this.wrapCdpError(error, '设备模拟')
          }
          this.viewport = { width, height }
          this.deviceState = {
            name: input.name !== undefined && input.name.trim() ? input.name.trim() : null,
            width,
            height,
            deviceScaleFactor: scale,
            isMobile,
            hasTouch,
            userAgent:
              input.userAgent !== undefined
                ? input.userAgent.trim()
                  ? input.userAgent
                  : null
                : this.deviceState?.userAgent ?? null,
          }
          this.pageRevision += 1
          this.error = null
          await delay(50)
          await this.refreshMetadata(tab)
          this.touch(tab)
          break
        }
        case 'setOffline': {
          if (typeof input.offline !== 'boolean') {
            throw new BrowserRuntimeError(400, 'VALIDATION_ERROR', 'setOffline 需要布尔值 offline。', 'setOffline requires a boolean offline flag.', {
              field: 'offline',
            })
          }
          const offline = input.offline
          try {
            for (const targetTab of [...this.tabs.values()]) {
              if (targetTab.closing) continue
              await targetTab.cdp.send(
                'Network.emulateNetworkConditions',
                {
                  offline,
                  latency: 0,
                  downloadThroughput: offline ? 0 : -1,
                  uploadThroughput: offline ? 0 : -1,
                },
                this.actionTimeoutMs,
              )
            }
          } catch (error) {
            throw this.wrapCdpError(error, '网络模拟')
          }
          this.offlineState = offline
          this.pageRevision += 1
          this.error = null
          await delay(40)
          await this.refreshMetadata(tab)
          this.touch(tab)
          break
        }
        case 'setHeaders': {
          if (!input.headers || typeof input.headers !== 'object' || Array.isArray(input.headers)) {
            throw new BrowserRuntimeError(400, 'VALIDATION_ERROR', 'setHeaders 需要字符串映射 headers。', 'setHeaders requires a string map of headers.', {
              field: 'headers',
            })
          }
          const entries = Object.entries(input.headers)
          if (entries.length > BROWSER_MAX_HEADERS) {
            throw new BrowserRuntimeError(
              400,
              'VALIDATION_ERROR',
              `请求头数量最多 ${BROWSER_MAX_HEADERS} 个。`,
              `At most ${BROWSER_MAX_HEADERS} request headers are allowed.`,
              { field: 'headers', maxHeaders: BROWSER_MAX_HEADERS },
            )
          }
          const sanitizedHeaders: Record<string, string> = {}
          const headerNamePattern = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
          for (const [name, value] of entries) {
            if (
              typeof name !== 'string' ||
              name.length === 0 ||
              name.length > 200 ||
              !headerNamePattern.test(name) ||
              typeof value !== 'string' ||
              value.length > 2_000 ||
              /[\r\n\u0000]/.test(value)
            ) {
              throw new BrowserRuntimeError(
                400,
                'VALIDATION_ERROR',
                '请求头名称或值不合法（禁止换行/控制字符）。',
                'A header name or value is invalid (CR/LF and control characters are forbidden).',
                { field: 'headers' },
              )
            }
            sanitizedHeaders[name] = value
          }
          try {
            for (const targetTab of [...this.tabs.values()]) {
              if (targetTab.closing) continue
              await targetTab.cdp.send(
                'Network.setExtraHTTPHeaders',
                { headers: sanitizedHeaders },
                this.actionTimeoutMs,
              )
            }
          } catch {
            // Do not echo header values in error details.
            throw new BrowserRuntimeError(
              400,
              'VALIDATION_ERROR',
              '请求头设置失败：请检查头名称与值是否合法。',
              'Failed to set extra HTTP headers; check the header names and values.',
              { browserId: this.id, stage: 'headers' },
            )
          }
          this.extraHeaders = sanitizedHeaders
          this.pageRevision += 1
          this.error = null
          await delay(20)
          this.touch(tab)
          break
        }
        case 'setMedia': {
          const colorScheme = input.colorScheme
          const reducedMotion = input.reducedMotion
          if (
            colorScheme !== undefined &&
            colorScheme !== 'light' &&
            colorScheme !== 'dark' &&
            colorScheme !== 'no-preference'
          ) {
            throw new BrowserRuntimeError(400, 'VALIDATION_ERROR', 'colorScheme 不合法。', 'colorScheme is invalid.', {
              field: 'colorScheme',
            })
          }
          if (
            reducedMotion !== undefined &&
            reducedMotion !== 'reduce' &&
            reducedMotion !== 'no-preference'
          ) {
            throw new BrowserRuntimeError(400, 'VALIDATION_ERROR', 'reducedMotion 不合法。', 'reducedMotion is invalid.', {
              field: 'reducedMotion',
            })
          }
          this.emulatedMedia = {
            ...(colorScheme === undefined ? {} : { colorScheme }),
            ...(reducedMotion === undefined ? {} : { reducedMotion }),
          }
          try {
            for (const targetTab of [...this.tabs.values()]) {
              if (targetTab.closing) continue
              await targetTab.cdp.send(
                'Emulation.setEmulatedMedia',
                { features: this.mediaFeatures() },
                this.actionTimeoutMs,
              )
            }
          } catch (error) {
            throw this.wrapCdpError(error, '媒体模拟')
          }
          this.pageRevision += 1
          this.error = null
          await delay(30)
          await this.refreshMetadata(tab)
          this.touch(tab)
          break
        }
        case 'storageLocalGet': {
          setResult(await this.storageAction(tab, 'local', 'get', input.key))
          break
        }
        case 'storageLocalSet': {
          const stored = await this.storageAction(tab, 'local', 'set', input.key, input.value)
          this.pageRevision += 1
          this.error = null
          setResult(stored)
          this.touch(tab)
          break
        }
        case 'storageLocalClear': {
          const cleared = await this.storageAction(tab, 'local', 'clear')
          this.pageRevision += 1
          this.error = null
          setResult(cleared)
          this.touch(tab)
          break
        }
        case 'storageSessionGet': {
          setResult(await this.storageAction(tab, 'session', 'get', input.key))
          break
        }
        case 'storageSessionSet': {
          const stored = await this.storageAction(tab, 'session', 'set', input.key, input.value)
          this.pageRevision += 1
          this.error = null
          setResult(stored)
          this.touch(tab)
          break
        }
        case 'storageSessionClear': {
          const cleared = await this.storageAction(tab, 'session', 'clear')
          this.pageRevision += 1
          this.error = null
          setResult(cleared)
          this.touch(tab)
          break
        }
        case 'dialogRespond': {
          if (typeof input.accept !== 'boolean') {
            throw new BrowserRuntimeError(400, 'VALIDATION_ERROR', 'dialogRespond 需要布尔值 accept。', 'dialogRespond requires a boolean accept.', {
              field: 'accept',
            })
          }
          if (
            input.promptText !== undefined &&
            (typeof input.promptText !== 'string' || input.promptText.length > 4_000)
          ) {
            throw new BrowserRuntimeError(400, 'VALIDATION_ERROR', 'promptText 不合法。', 'promptText is invalid.', {
              field: 'promptText',
            })
          }
          let index = this.dialogQueue.findIndex((entry) => entry.tabId === tab.tabId)
          if (index < 0) {
            await delay(60)
            index = this.dialogQueue.findIndex((entry) => entry.tabId === tab.tabId)
          }
          if (index < 0) {
            setResult({ handled: false, accept: input.accept, reason: 'no-dialog' })
            break
          }
          const entry = this.dialogQueue[index]!
          try {
            await client.send(
              'Page.handleJavaScriptDialog',
              {
                accept: input.accept,
                ...(input.accept && input.promptText !== undefined ? { promptText: input.promptText } : {}),
              },
              this.actionTimeoutMs,
            )
          } catch {
            this.dialogQueue.splice(index, 1)
            this.dialogOpen = this.dialogQueue.length > 0
            throw new BrowserRuntimeError(
              409,
              'INVALID_STATE_TRANSITION',
              '对话框已关闭或无法响应。',
              'The dialog was already closed or could not be handled.',
              { browserId: this.id, tabId: tab.tabId },
            )
          }
          this.dialogQueue.splice(index, 1)
          this.dialogOpen = this.dialogQueue.length > 0
          this.pageRevision += 1
          this.error = null
          setResult({
            handled: true,
            accept: input.accept,
            dialogType: entry.type,
            message: entry.message,
          })
          await delay(50)
          await this.refreshMetadata(tab)
          this.touch(tab)
          break
        }
        case 'upload': {
          const target = { elementRef: input.elementRef, selector: input.selector }
          this.validateElementTarget(target)
          const validated = this.validateUploadPaths(input.paths, options.allowedUploadRoots)
          const backendNodeId = await this.resolveElementBackendNodeId(tab, target)
          try {
            await client.send(
              'DOM.setFileInputFiles',
              { files: validated.paths, backendNodeId },
              this.actionTimeoutMs,
            )
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            const notFileInput = /file input|not.*input|Node is not/i.test(message)
            throw new BrowserRuntimeError(
              notFileInput ? 400 : 502,
              notFileInput ? 'VALIDATION_ERROR' : 'INTERNAL_ERROR',
              notFileInput ? '目标元素不是文件输入框。' : '上传文件设置失败。',
              notFileInput ? 'The target element is not a file input.' : 'Failed to attach files to the target element.',
              { browserId: this.id, tabId: tab.tabId, stage: 'upload' },
            )
          }
          this.pageRevision += 1
          this.error = null
          await delay(60)
          await this.refreshMetadata(tab)
          this.touch(tab)
          setResult({ uploaded: validated.paths.length, names: validated.names, bytes: validated.totalBytes })
          break
        }
        case 'download': {
          const enabled = this.allowDownloads && Boolean(this.downloadDir)
          setResult({
            enabled,
            policy: enabled ? 'controlled-directory' : 'deny',
            ...(enabled
              ? {
                  listEndpoint: 'GET /api/v1/studio/browsers/:bid/downloads',
                  note: 'Downloads are saved to the app-controlled download directory and are never auto-opened.',
                }
              : { note: 'Downloads are blocked for this session.' }),
          })
          break
        }
        default: {
          const exhaustive: never = input
          void exhaustive
          throw new BrowserRuntimeError(400, 'VALIDATION_ERROR', '不支持的浏览器动作。', 'Unsupported browser action.')
        }
      }
    } catch (error) {
      if (error instanceof BrowserRuntimeError) throw error
      throw this.wrapCdpError(error, '操作')
    }
    return {
      view: this.publicView(),
      ...(hasResult ? { result: resultValue } : {}),
      ...(snapshotValue ? { snapshot: snapshotValue } : {}),
    }
  }

  private validateElementTarget(
    target: { elementRef?: string; selector?: string },
  ): { kind: 'ref'; elementRef: string } | { kind: 'selector'; selector: string } {
    const hasRef = target.elementRef !== undefined
    const hasSelector = target.selector !== undefined
    if (hasRef && hasSelector) {
      throw new BrowserRuntimeError(
        400,
        'VALIDATION_ERROR',
        'elementRef 与 selector 不能同时提供。',
        'elementRef and selector cannot both be provided.',
        { field: 'selector' },
      )
    }
    if (!hasRef && !hasSelector) {
      throw new BrowserRuntimeError(
        400,
        'VALIDATION_ERROR',
        '该动作需要 elementRef 或 selector。',
        'This action requires elementRef or selector.',
        { field: 'elementRef' },
      )
    }
    if (hasRef) {
      const ref = typeof target.elementRef === 'string' ? target.elementRef.trim() : ''
      if (!/^@e\d{1,7}$/.test(ref)) {
        throw this.throwElementRefStale({ elementRef: target.elementRef ?? null, reason: 'malformed-element-ref' })
      }
      return { kind: 'ref', elementRef: ref }
    }
    const selector = typeof target.selector === 'string' ? target.selector.trim() : ''
    if (!selector || selector.length > BROWSER_MAX_SELECTOR_LENGTH || /[\u0000-\u001f\u007f]/.test(selector)) {
      throw new BrowserRuntimeError(
        400,
        'VALIDATION_ERROR',
        `selector 必须为 1–${BROWSER_MAX_SELECTOR_LENGTH} 个非控制字符。`,
        `selector must be 1–${BROWSER_MAX_SELECTOR_LENGTH} characters without control characters.`,
        { field: 'selector' },
      )
    }
    return { kind: 'selector', selector }
  }

  private assertScriptableTab(tab: BrowserTab): void {
    if (tab.closing || this.closing) {
      throw new BrowserRuntimeError(
        409,
        'INVALID_STATE_TRANSITION',
        '浏览器页面正在关闭，无法执行元素或脚本操作。',
        'The browser page is closing and cannot run element or script operations.',
        { browserId: this.id, tabId: tab.tabId },
      )
    }
    const lower = tab.url.trim().toLowerCase()
    if (lower === 'about:blank') return
    if (!isAllowedRuntimeUrl(tab.url, this.effectiveUrlPolicy())) {
      throw new BrowserRuntimeError(
        409,
        'INVALID_STATE_TRANSITION',
        '当前页面来源不允许执行元素操作或脚本求值（仅允许受策略许可的 http/https 页面与 about:blank）。',
        'The current page origin does not allow element operations or script evaluation (only policy-approved http/https pages and about:blank are allowed).',
        { browserId: this.id, tabId: tab.tabId, url: capText(tab.url, 300) },
      )
    }
  }

  private async releaseElementObject(tab: BrowserTab, objectId: string): Promise<void> {
    try {
      await tab.cdp.send('Runtime.releaseObject', { objectId }, 1_500)
    } catch {
      // ignore release failures; the connection closes with the tab
    }
  }

  private async resolveElementObjectId(
    tab: BrowserTab,
    target: { elementRef?: string; selector?: string },
  ): Promise<string> {
    const spec = this.validateElementTarget(target)
    this.assertScriptableTab(tab)
    const cdp = tab.cdp
    if (spec.kind === 'ref') {
      const info = this.elementRefs.get(spec.elementRef)
      if (!info || info.revision !== this.snapshotRevision || info.tabId !== tab.tabId) {
        throw this.throwElementRefStale({
          elementRef: spec.elementRef,
          hint: 'Call snapshot / GET /snapshot again, then retry using refs from the new snapshotRevision.',
        })
      }
      let resolved: { object?: { objectId?: string } }
      try {
        resolved = await cdp.send<{ object?: { objectId?: string } }>(
          'DOM.resolveNode',
          { backendNodeId: info.backendNodeId },
          this.actionTimeoutMs,
        )
      } catch {
        throw this.throwElementRefStale({
          elementRef: spec.elementRef,
          reason: 'backend-node-missing',
          hint: 'Call snapshot / GET /snapshot again, then retry using refs from the new snapshotRevision.',
        })
      }
      const objectId = resolved.object?.objectId
      if (!objectId) {
        throw this.throwElementRefStale({
          elementRef: spec.elementRef,
          reason: 'element-not-found',
          hint: 'Call snapshot / GET /snapshot again, then retry using refs from the new snapshotRevision.',
        })
      }
      return objectId
    }
    let doc: { root?: { nodeId?: number } }
    try {
      doc = await cdp.send<{ root?: { nodeId?: number } }>(
        'DOM.getDocument',
        { depth: 0, pierce: false },
        this.actionTimeoutMs,
      )
    } catch (error) {
      throw this.wrapCdpError(error, '元素定位')
    }
    const rootId = doc.root?.nodeId
    if (!rootId) {
      throw new BrowserRuntimeError(
        409,
        'INVALID_STATE_TRANSITION',
        '当前页面文档尚未就绪，无法使用 selector。',
        'The current page document is not ready for selector queries.',
        { browserId: this.id, tabId: tab.tabId },
      )
    }
    let found: { nodeId?: number }
    try {
      found = await cdp.send<{ nodeId?: number }>(
        'DOM.querySelector',
        { nodeId: rootId, selector: spec.selector },
        this.actionTimeoutMs,
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new BrowserRuntimeError(
        400,
        'VALIDATION_ERROR',
        `selector 不合法：${capText(message, 300)}`,
        `Invalid selector: ${capText(message, 300)}`,
        { field: 'selector', selector: capText(spec.selector, 200) },
      )
    }
    const nodeId = found.nodeId
    if (!nodeId) {
      throw new BrowserRuntimeError(
        404,
        'RESOURCE_NOT_FOUND',
        `selector 未匹配到任何元素：${capText(spec.selector, 200)}`,
        'The selector did not match any element.',
        { field: 'selector', selector: capText(spec.selector, 200) },
      )
    }
    const resolved = await cdp.send<{ object?: { objectId?: string } }>(
      'DOM.resolveNode',
      { nodeId },
      this.actionTimeoutMs,
    )
    const objectId = resolved.object?.objectId
    if (!objectId) {
      throw new BrowserRuntimeError(
        409,
        'INVALID_STATE_TRANSITION',
        '无法解析 selector 匹配到的元素。',
        'The selector matched an element that could not be resolved.',
        { field: 'selector' },
      )
    }
    return objectId
  }

  private async callElementFunction(
    tab: BrowserTab,
    target: { elementRef?: string; selector?: string },
    functionDeclaration: string,
    args: unknown[] = [],
  ): Promise<unknown> {
    const objectId = await this.resolveElementObjectId(tab, target)
    try {
      let response: {
        result?: { value?: unknown }
        exceptionDetails?: { text?: string; exception?: { description?: string } }
      }
      try {
        response = await tab.cdp.send<{
          result?: { value?: unknown }
          exceptionDetails?: { text?: string; exception?: { description?: string } }
        }>(
          'Runtime.callFunctionOn',
          {
            objectId,
            functionDeclaration,
            arguments: args.map((value) => ({ value: value === undefined ? null : value })),
            returnByValue: true,
            userGesture: true,
            silent: true,
          },
          this.actionTimeoutMs,
        )
      } catch (error) {
        throw this.wrapCdpError(error, '元素操作')
      }
      if (response.exceptionDetails) {
        const rawDescription =
          typeof response.exceptionDetails.exception?.description === 'string'
            ? response.exceptionDetails.exception.description
            : typeof response.exceptionDetails.text === 'string'
              ? response.exceptionDetails.text
              : 'element operation failed'
        const description = capText(redactSensitiveText(rawDescription), 400)
        throw new BrowserRuntimeError(
          400,
          'VALIDATION_ERROR',
          `元素操作失败：${description}`,
          `Element operation failed: ${description}`,
          { browserId: this.id, tabId: tab.tabId, stage: 'element' },
        )
      }
      return response.result?.value
    } finally {
      await this.releaseElementObject(tab, objectId)
    }
  }

  private async resolveElementBackendNodeId(
    tab: BrowserTab,
    target: { elementRef?: string; selector?: string },
  ): Promise<number> {
    const spec = this.validateElementTarget(target)
    this.assertScriptableTab(tab)
    if (spec.kind === 'ref') {
      const info = this.elementRefs.get(spec.elementRef)
      if (!info || info.revision !== this.snapshotRevision || info.tabId !== tab.tabId) {
        throw this.throwElementRefStale({
          elementRef: spec.elementRef,
          hint: 'Call snapshot / GET /snapshot again, then retry using refs from the new snapshotRevision.',
        })
      }
      return info.backendNodeId
    }
    const objectId = await this.resolveElementObjectId(tab, target)
    try {
      const described = await tab.cdp.send<{ node?: { backendNodeId?: number } }>(
        'DOM.describeNode',
        { objectId, depth: 0 },
        this.actionTimeoutMs,
      )
      const backendNodeId = described.node?.backendNodeId
      if (typeof backendNodeId !== 'number' || backendNodeId <= 0) {
        throw new BrowserRuntimeError(
          409,
          'INVALID_STATE_TRANSITION',
          '无法解析 selector 匹配元素的节点标识。',
          'Unable to resolve a backend node id for the selector target.',
          { field: 'selector' },
        )
      }
      return backendNodeId
    } catch (error) {
      if (error instanceof BrowserRuntimeError) throw error
      throw this.wrapCdpError(error, '元素定位')
    } finally {
      await this.releaseElementObject(tab, objectId)
    }
  }

  private async backendNodeCenter(tab: BrowserTab, backendNodeId: number): Promise<{ x: number; y: number }> {
    const cdp = tab.cdp
    try {
      await cdp.send('DOM.scrollIntoViewIfNeeded', { backendNodeId }, Math.min(this.actionTimeoutMs, 2_000))
    } catch {
      // best effort; some nodes may already be visible
    }
    await delay(25)
    let box: { x: number; y: number; width: number; height: number } | null = null
    try {
      const model = await cdp.send<{ model?: { border?: number[]; content?: number[]; padding?: number[] } }>(
        'DOM.getBoxModel',
        { backendNodeId },
        Math.min(this.actionTimeoutMs, 3_000),
      )
      const quad = model.model?.border ?? model.model?.content ?? model.model?.padding
      if (Array.isArray(quad) && quad.length >= 8) {
        const xs = [quad[0], quad[2], quad[4], quad[6]].map((value) => Number(value)).filter((value) => Number.isFinite(value))
        const ys = [quad[1], quad[3], quad[5], quad[7]].map((value) => Number(value)).filter((value) => Number.isFinite(value))
        if (xs.length >= 4 && ys.length >= 4) {
          const minX = Math.min(...xs)
          const maxX = Math.max(...xs)
          const minY = Math.min(...ys)
          const maxY = Math.max(...ys)
          box = { x: minX, y: minY, width: maxX - minX, height: maxY - minY }
        }
      }
    } catch {
      // fall back to Runtime.callFunctionOn rect measurement below
    }
    if (!box) {
      try {
        const resolved = await cdp.send<{ object?: { objectId?: string } }>(
          'DOM.resolveNode',
          { backendNodeId },
          this.actionTimeoutMs,
        )
        const objectId = resolved.object?.objectId
        if (objectId) {
          try {
            const measured = await cdp.send<{ result?: { value?: unknown } }>(
              'Runtime.callFunctionOn',
              {
                objectId,
                returnByValue: true,
                silent: true,
                functionDeclaration: `function() {
                  if (!this || this.nodeType !== 1) return null;
                  this.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
                  var rect = this.getBoundingClientRect();
                  return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
                }`,
              },
              this.actionTimeoutMs,
            )
            const value = measured.result?.value as Record<string, unknown> | null
            if (value && typeof value === 'object') {
              const x = Number(value.x)
              const y = Number(value.y)
              const width = Number(value.width)
              const height = Number(value.height)
              if ([x, y, width, height].every((entry) => Number.isFinite(entry))) {
                box = { x, y, width, height }
              }
            }
          } finally {
            await this.releaseElementObject(tab, objectId)
          }
        }
      } catch {
        // box remains null and surfaces as not interactable
      }
    }
    if (
      box &&
      (box.x >= this.viewport.width ||
        box.y >= this.viewport.height ||
        box.x + box.width <= 0 ||
        box.y + box.height <= 0)
    ) {
      // The box model says the element is fully outside the current viewport;
      // try an in-page scrollIntoView to bring it into view, then remeasure.
      try {
        const resolved = await cdp.send<{ object?: { objectId?: string } }>(
          'DOM.resolveNode',
          { backendNodeId },
          this.actionTimeoutMs,
        )
        const objectId = resolved.object?.objectId
        if (objectId) {
          try {
            const measured = await cdp.send<{ result?: { value?: unknown } }>(
              'Runtime.callFunctionOn',
              {
                objectId,
                returnByValue: true,
                silent: true,
                functionDeclaration: `function() {
                  if (!this || this.nodeType !== 1) return null;
                  this.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
                  var rect = this.getBoundingClientRect();
                  return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
                }`,
              },
              this.actionTimeoutMs,
            )
            const value = measured.result?.value as Record<string, unknown> | null
            if (value && typeof value === 'object') {
              const x = Number(value.x)
              const y = Number(value.y)
              const width = Number(value.width)
              const height = Number(value.height)
              if ([x, y, width, height].every((entry) => Number.isFinite(entry))) {
                box = { x, y, width, height }
              }
            }
          } finally {
            await this.releaseElementObject(tab, objectId)
          }
        }
      } catch {
        // keep the original box; it will surface as outside the viewport
      }
      await delay(25)
    }
    if (!box || !(box.width > 0) || !(box.height > 0)) {
      throw new BrowserRuntimeError(
        409,
        'INVALID_STATE_TRANSITION',
        '元素不可见或尺寸为 0，无法计算交互坐标。',
        'The element is not visible or has zero size, so no interaction point can be computed.',
        { browserId: this.id, tabId: tab.tabId },
      )
    }
    const left = Math.max(0, box.x)
    const right = Math.min(this.viewport.width, box.x + box.width)
    const top = Math.max(0, box.y)
    const bottom = Math.min(this.viewport.height, box.y + box.height)
    if (right <= left || bottom <= top) {
      throw new BrowserRuntimeError(
        409,
        'INVALID_STATE_TRANSITION',
        '元素不在当前视口内，无法计算交互坐标。',
        'The element is outside the current viewport.',
        { browserId: this.id, tabId: tab.tabId, bounds: box, viewport: this.viewport },
      )
    }
    const center = {
      x: Math.round(((left + right) / 2) * 100) / 100,
      y: Math.round(((top + bottom) / 2) * 100) / 100,
    }
    try {
      this.validatePoint(center.x, center.y)
    } catch {
      throw new BrowserRuntimeError(
        409,
        'INVALID_STATE_TRANSITION',
        '元素不在当前视口内，无法计算交互坐标。',
        'The element is outside the current viewport.',
        { browserId: this.id, tabId: tab.tabId, bounds: box, viewport: this.viewport },
      )
    }
    return center
  }

  private async resolveActionPoint(
    tab: BrowserTab,
    input: { x?: number; y?: number; elementRef?: string; selector?: string },
    options: { requireTarget?: boolean } = {},
  ): Promise<{ x: number; y: number }> {
    const hasTarget = input.elementRef !== undefined || input.selector !== undefined
    if (hasTarget) {
      if (input.x !== undefined || input.y !== undefined) {
        throw new BrowserRuntimeError(
          400,
          'VALIDATION_ERROR',
          'elementRef/selector 不能与 x,y 坐标同时提供。',
          'elementRef/selector cannot be combined with x/y coordinates.',
          { field: 'elementRef' },
        )
      }
      const backendNodeId = await this.resolveElementBackendNodeId(tab, {
        elementRef: input.elementRef,
        selector: input.selector,
      })
      return this.backendNodeCenter(tab, backendNodeId)
    }
    if (input.x === undefined || input.y === undefined) {
      throw new BrowserRuntimeError(
        400,
        'VALIDATION_ERROR',
        options.requireTarget ? '需要提供 elementRef/selector 或 x,y 坐标。' : '需要提供 x 与 y 坐标。',
        options.requireTarget ? 'Provide elementRef/selector or x/y coordinates.' : 'Both x and y coordinates are required.',
        { field: 'x' },
      )
    }
    if (typeof input.x !== 'number' || typeof input.y !== 'number' || !Number.isFinite(input.x) || !Number.isFinite(input.y)) {
      throw new BrowserRuntimeError(400, 'VALIDATION_ERROR', '坐标必须是有限数字。', 'Coordinates must be finite numbers.', {
        field: 'x',
      })
    }
    return { x: input.x, y: input.y }
  }

  private collectTreeRefs(nodes: BrowserSnapshotNode[], out: Set<string>): void {
    for (const node of nodes) {
      out.add(node.ref)
      this.collectTreeRefs(node.children, out)
    }
  }

  private trimLastSnapshotNode(nodes: BrowserSnapshotNode[]): boolean {
    for (let index = nodes.length - 1; index >= 0; index -= 1) {
      const node = nodes[index]!
      if (node.children.length > 0 && this.trimLastSnapshotNode(node.children)) return true
      nodes.splice(index, 1)
      return true
    }
    return false
  }

  private async buildAccessibilitySnapshot(
    tab: BrowserTab,
    options: { depth?: number; maxNodes?: number } = {},
  ): Promise<BrowserSnapshotView> {
    this.assertScriptableTab(tab)
    const depthLimit =
      typeof options.depth === 'number' && Number.isFinite(options.depth)
        ? Math.max(1, Math.min(BROWSER_SNAPSHOT_DEFAULT_DEPTH, Math.trunc(options.depth)))
        : BROWSER_SNAPSHOT_DEFAULT_DEPTH
    const maxNodes =
      typeof options.maxNodes === 'number' && Number.isFinite(options.maxNodes)
        ? Math.max(1, Math.min(BROWSER_SNAPSHOT_DEFAULT_MAX_NODES, Math.trunc(options.maxNodes)))
        : BROWSER_SNAPSHOT_DEFAULT_MAX_NODES
    const cdp = tab.cdp
    try {
      await cdp.send('Accessibility.enable', {}, Math.min(this.actionTimeoutMs, 2_000))
    } catch {
      // getFullAXTree works without explicit enable in many Chromium builds.
    }
    let response: { nodes?: unknown[] }
    try {
      response = await cdp.send<{ nodes?: unknown[] }>('Accessibility.getFullAXTree', {}, this.actionTimeoutMs)
    } catch (error) {
      throw this.wrapCdpError(error, '获取可访问性树')
    }
    const rawNodes = Array.isArray(response.nodes) ? response.nodes : []
    const byId = new Map<string, any>()
    const hasParent = new Set<string>()
    for (const raw of rawNodes) {
      if (!raw || typeof raw !== 'object') continue
      const node = raw as Record<string, any>
      if (typeof node.nodeId !== 'string') continue
      byId.set(node.nodeId, node)
      if (Array.isArray(node.childIds)) {
        for (const childId of node.childIds) {
          if (typeof childId === 'string') hasParent.add(childId)
        }
      }
    }
    const roots = rawNodes
      .filter((raw): raw is Record<string, any> => Boolean(raw) && typeof raw === 'object')
      .filter((node) => typeof node.nodeId === 'string' && !hasParent.has(node.nodeId))

    const newRevision = this.snapshotRevision + 1
    let nodeCount = 0
    // Refs are monotonic across snapshots within a session, so a ref from an
    // older snapshot can never accidentally alias a new element after DOM
    // changes (even when the caller did not pass snapshotRevision).
    let refCounter = this.nextRefNumber - 1
    let truncated = false
    let depthTruncated = false
    const includedRefInfo = new Map<string, { backendNodeId: number }>()

    const buildChildrenOf = (rawNode: Record<string, any>, childDepth: number, out: BrowserSnapshotNode[]): void => {
      const childIds: unknown[] = Array.isArray(rawNode.childIds) ? rawNode.childIds : []
      for (const childId of childIds) {
        if (nodeCount >= maxNodes) {
          truncated = true
          return
        }
        if (typeof childId !== 'string') continue
        const child = byId.get(childId)
        if (!child) continue
        if (child.ignored === true) {
          buildChildrenOf(child, childDepth, out)
          continue
        }
        if (childDepth > depthLimit) {
          depthTruncated = true
          truncated = true
          continue
        }
        const built = buildNode(child, childDepth)
        if (built) out.push(built)
      }
    }

    const buildNode = (raw: Record<string, any>, depth: number): BrowserSnapshotNode | null => {
      if (nodeCount >= maxNodes) {
        truncated = true
        return null
      }
      const roleValue = typeof raw.role?.value === 'string' ? raw.role.value.trim() : ''
      const role = roleValue ? roleValue.slice(0, 64) : 'generic'
      nodeCount += 1
      refCounter += 1
      const ref = `@e${refCounter}`
      const props = new Map<string, unknown>()
      if (Array.isArray(raw.properties)) {
        for (const property of raw.properties) {
          if (property && typeof property.name === 'string') {
            props.set(property.name, property.value?.value)
          }
        }
      }
      const nameValue = typeof raw.name?.value === 'string' ? raw.name.value : ''
      const descriptionValue = typeof raw.description?.value === 'string' ? raw.description.value : ''
      const rawValue = raw.value?.value
      let checked: boolean | 'mixed' | null = null
      const checkedProp = props.get('checked')
      if (checkedProp === true || checkedProp === 'true') checked = true
      else if (checkedProp === 'mixed') checked = 'mixed'
      else if (checkedProp === false || checkedProp === 'false') checked = false
      const backendNodeId =
        typeof raw.backendDOMNodeId === 'number' && Number.isInteger(raw.backendDOMNodeId) && raw.backendDOMNodeId > 0
          ? raw.backendDOMNodeId
          : null
      const node: BrowserSnapshotNode = {
        ref,
        role,
        name: capText(nameValue, 500),
        value: rawValue === undefined || rawValue === null ? null : capText(String(rawValue), 500),
        description: descriptionValue ? capText(descriptionValue, 500) : null,
        bounds: null,
        disabled: props.get('disabled') === true,
        checked,
        focused: props.get('focused') === true,
        children: [],
      }
      if (backendNodeId) includedRefInfo.set(ref, { backendNodeId })
      buildChildrenOf(raw, depth + 1, node.children)
      return node
    }

    const rootNodes: BrowserSnapshotNode[] = []
    for (const raw of roots) {
      if (nodeCount >= maxNodes) {
        truncated = true
        break
      }
      if (raw.ignored === true) {
        buildChildrenOf(raw, 0, rootNodes)
        continue
      }
      const built = buildNode(raw, 0)
      if (built) rootNodes.push(built)
    }

    // Resolve viewport bounds for included DOM-backed nodes (bounded lookup).
    if (rootNodes.length > 0) {
      const boundsByBackend = new Map<number, BrowserSnapshotBounds>()
      const backendIds = [...new Set([...includedRefInfo.values()].map((entry) => entry.backendNodeId))].slice(0, 300)
      const fetchBounds = async (backendNodeId: number): Promise<void> => {
        try {
          const model = await cdp.send<{ model?: { border?: number[]; content?: number[]; padding?: number[] } }>(
            'DOM.getBoxModel',
            { backendNodeId },
            Math.min(this.actionTimeoutMs, 1_200),
          )
          const quad = model.model?.border ?? model.model?.content ?? model.model?.padding
          if (!Array.isArray(quad) || quad.length < 8) return
          const xs = [quad[0], quad[2], quad[4], quad[6]].map((value) => Number(value)).filter((value) => Number.isFinite(value))
          const ys = [quad[1], quad[3], quad[5], quad[7]].map((value) => Number(value)).filter((value) => Number.isFinite(value))
          if (xs.length < 4 || ys.length < 4) return
          const minX = Math.min(...xs)
          const maxX = Math.max(...xs)
          const minY = Math.min(...ys)
          const maxY = Math.max(...ys)
          boundsByBackend.set(backendNodeId, {
            x: Math.round(minX * 100) / 100,
            y: Math.round(minY * 100) / 100,
            width: Math.max(0, Math.round((maxX - minX) * 100) / 100),
            height: Math.max(0, Math.round((maxY - minY) * 100) / 100),
          })
        } catch {
          // Nodes without layout boxes (detached / display:none) keep null bounds.
        }
      }
      for (let offset = 0; offset < backendIds.length; offset += 12) {
        await Promise.all(backendIds.slice(offset, offset + 12).map((id) => fetchBounds(id)))
      }
      const applyBounds = (nodes: BrowserSnapshotNode[]): void => {
        for (const node of nodes) {
          const refInfo = includedRefInfo.get(node.ref)
          if (refInfo) node.bounds = boundsByBackend.get(refInfo.backendNodeId) ?? null
          applyBounds(node.children)
        }
      }
      applyBounds(rootNodes)
    }

    // Enforce the 256 KiB response cap by trimming nodes from the end.
    while (
      rootNodes.length > 0 &&
      Buffer.byteLength(JSON.stringify({ nodes: rootNodes }), 'utf8') > BROWSER_SNAPSHOT_MAX_BYTES
    ) {
      if (!this.trimLastSnapshotNode(rootNodes)) break
      truncated = true
    }

    const finalRefs = new Set<string>()
    this.collectTreeRefs(rootNodes, finalRefs)
    const nextRefs = new Map<string, { backendNodeId: number; tabId: string; revision: number }>()
    for (const [ref, info] of includedRefInfo) {
      if (!finalRefs.has(ref)) continue
      nextRefs.set(ref, { backendNodeId: info.backendNodeId, tabId: tab.tabId, revision: newRevision })
    }
    this.snapshotRevision = newRevision
    this.nextRefNumber = refCounter + 1
    this.elementRefs = nextRefs
    return {
      tabId: tab.tabId,
      snapshotRevision: newRevision,
      nodes: rootNodes,
      truncated,
      nextDepth: depthTruncated ? depthLimit + 1 : null,
    }
  }

  private async sendCommandWithDialogRace<T>(
    tab: BrowserTab,
    method: string,
    params: Record<string, unknown>,
    timeoutMs = this.actionTimeoutMs,
  ): Promise<{ kind: 'sent'; value: T } | { kind: 'dialog' }> {
    const send = tab.cdp.send<T>(method, params, timeoutMs)
    // The command may stay pending while a JS dialog blocks the renderer; the
    // dialogRespond action will unblock it, so swallow its eventual result.
    send.catch(() => undefined)
    let waiter: (() => void) | null = null
    const dialog = new Promise<{ kind: 'dialog' }>((resolve) => {
      waiter = () => resolve({ kind: 'dialog' })
      this.dialogOpenWaiters.add(waiter)
    })
    try {
      return await Promise.race([send.then((value) => ({ kind: 'sent' as const, value })), dialog])
    } finally {
      if (waiter) this.dialogOpenWaiters.delete(waiter)
    }
  }

  private async sendInputWithDialogRace(
    tab: BrowserTab,
    method: string,
    params: Record<string, unknown>,
    timeoutMs = this.actionTimeoutMs,
  ): Promise<'sent' | 'dialog'> {
    const outcome = await this.sendCommandWithDialogRace<unknown>(tab, method, params, timeoutMs)
    return outcome.kind
  }

  private mediaFeatures(): Array<{ name: string; value: string }> {
    const features: Array<{ name: string; value: string }> = []
    if (this.emulatedMedia.colorScheme !== undefined) {
      features.push({ name: 'prefers-color-scheme', value: this.emulatedMedia.colorScheme })
    }
    if (this.emulatedMedia.reducedMotion !== undefined) {
      features.push({ name: 'prefers-reduced-motion', value: this.emulatedMedia.reducedMotion })
    }
    return features
  }

  private handleDialogOpening(tab: BrowserTab, params: any): void {
    if (this.closing) return
    const type = typeof params?.type === 'string' && params.type ? params.type : 'alert'
    const rawMessage = typeof params?.message === 'string' ? params.message : ''
    const rawDefaultPrompt = typeof params?.defaultPrompt === 'string' ? params.defaultPrompt : ''
    const url = typeof params?.url === 'string' ? capText(redactSensitiveText(params.url), 300) : null
    this.dialogOpen = true
    for (const waiter of [...this.dialogOpenWaiters]) {
      try {
        waiter()
      } catch {
        // ignore waiter failures
      }
    }
    if (type === 'beforeunload') {
      // Safe auto-accept for beforeunload so navigation/close is not blocked.
      void tab.cdp
        .send('Page.handleJavaScriptDialog', { accept: true }, 2_000)
        .catch(() => undefined)
        .finally(() => {
          this.dialogOpen = this.dialogQueue.length > 0
        })
      return
    }
    if (this.dialogQueue.length >= BROWSER_MAX_DIALOG_QUEUE) {
      this.dialogQueue.shift()
    }
    this.dialogQueue.push({
      tabId: tab.tabId,
      type: capText(type, 64),
      message: capText(redactSensitiveText(rawMessage), 500),
      defaultPrompt: capText(redactSensitiveText(rawDefaultPrompt), 500),
      url,
      openedAt: nowIso(),
    })
  }

  private async runtimeEvaluateValue(
    tab: BrowserTab,
    expression: string,
    timeoutMs: number,
    stage: string,
  ): Promise<unknown> {
    let evaluation: {
      result?: { value?: unknown }
      exceptionDetails?: { text?: string; exception?: { description?: string } }
    }
    try {
      evaluation = await tab.cdp.send<{
        result?: { value?: unknown }
        exceptionDetails?: { text?: string; exception?: { description?: string } }
      }>(
        'Runtime.evaluate',
        {
          expression,
          returnByValue: true,
          silent: true,
          userGesture: true,
        },
        timeoutMs,
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (/超时|timed out|timeout/i.test(message)) {
        throw new BrowserRuntimeError(504, 'INTERNAL_ERROR', `${stage} 执行超时。`, `${stage} timed out.`, {
          browserId: this.id,
          tabId: tab.tabId,
          stage,
        })
      }
      throw this.wrapCdpError(error, stage)
    }
    if (evaluation.exceptionDetails) {
      const description =
        typeof evaluation.exceptionDetails.exception?.description === 'string'
          ? evaluation.exceptionDetails.exception.description
          : typeof evaluation.exceptionDetails.text === 'string'
            ? evaluation.exceptionDetails.text
            : `${stage} failed`
      throw new BrowserRuntimeError(
        400,
        'VALIDATION_ERROR',
        `${stage} 失败：${capText(redactSensitiveText(description), 300)}`,
        `${stage} failed: ${capText(redactSensitiveText(description), 300)}`,
        { browserId: this.id, tabId: tab.tabId, stage },
      )
    }
    return evaluation.result?.value
  }

  private validateStorageKey(key: unknown): string {
    if (
      typeof key !== 'string' ||
      key.length === 0 ||
      key.length > BROWSER_MAX_STORAGE_KEY ||
      /[\u0000-\u001f\u007f]/.test(key)
    ) {
      throw new BrowserRuntimeError(
        400,
        'VALIDATION_ERROR',
        `存储键必须为 1–${BROWSER_MAX_STORAGE_KEY} 个非控制字符。`,
        `Storage key must be 1–${BROWSER_MAX_STORAGE_KEY} characters without control characters.`,
        { field: 'key' },
      )
    }
    return key
  }

  private async storageAction(
    tab: BrowserTab,
    area: 'local' | 'session',
    operation: 'get' | 'set' | 'clear',
    key?: unknown,
    value?: unknown,
  ): Promise<Record<string, unknown>> {
    this.assertScriptableTab(tab)
    const storageName = area === 'local' ? 'localStorage' : 'sessionStorage'
    const safeKey = operation === 'clear' ? undefined : this.validateStorageKey(key)
    let serialized: string | undefined
    if (operation === 'set') {
      if (value === undefined) {
        throw new BrowserRuntimeError(400, 'VALIDATION_ERROR', '存储值不能为 undefined。', 'Storage value must not be undefined.', {
          field: 'value',
        })
      }
      if (typeof value === 'string') {
        serialized = value
      } else {
        try {
          const json = JSON.stringify(value)
          if (typeof json !== 'string') throw new Error('not serializable')
          serialized = json
        } catch {
          throw new BrowserRuntimeError(400, 'VALIDATION_ERROR', '存储值必须可 JSON 序列化。', 'Storage value must be JSON-serializable.', {
            field: 'value',
          })
        }
      }
      if (Buffer.byteLength(serialized, 'utf8') > BROWSER_MAX_STORAGE_BYTES) {
        throw new BrowserRuntimeError(
          413,
          'REQUEST_TOO_LARGE',
          `存储值超过 ${BROWSER_MAX_STORAGE_BYTES} 字节上限。`,
          `Storage value exceeds the ${BROWSER_MAX_STORAGE_BYTES}-byte limit.`,
          { field: 'value', maxBytes: BROWSER_MAX_STORAGE_BYTES },
        )
      }
    }
    let expression: string
    if (operation === 'set') {
      expression = `(() => { try { ${storageName}.setItem(${JSON.stringify(safeKey)}, ${JSON.stringify(serialized)}); return { ok: true }; } catch (e) { return { ok: false }; } })()`
    } else if (operation === 'get') {
      expression = `(() => { try { const raw = ${storageName}.getItem(${JSON.stringify(safeKey)}); if (raw === null) return { ok: true, found: false, value: null, clipped: false }; const clipped = raw.length > 32768; const value = clipped ? raw.slice(0, 32768) : raw; return { ok: true, found: true, value, clipped }; } catch (e) { return { ok: false }; } })()`
    } else {
      expression = `(() => { try { ${storageName}.clear(); return { ok: true }; } catch (e) { return { ok: false }; } })()`
    }
    const raw = await this.runtimeEvaluateValue(tab, expression, this.actionTimeoutMs, 'storage')
    const parsed = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null
    if (!parsed || parsed.ok !== true) {
      throw new BrowserRuntimeError(
        400,
        'VALIDATION_ERROR',
        '当前页面来源无法访问浏览器存储（localStorage/sessionStorage）。',
        'Browser storage is not accessible on the current page origin.',
        { browserId: this.id, tabId: tab.tabId, area, operation },
      )
    }
    if (operation === 'clear') return { area, cleared: true }
    if (operation === 'set') {
      return {
        area,
        key: safeKey,
        stored: true,
        bytes: Buffer.byteLength(serialized ?? '', 'utf8'),
      }
    }
    const found = parsed.found === true
    let text = typeof parsed.value === 'string' ? parsed.value : null
    let truncated = parsed.clipped === true
    if (text !== null) {
      const buffer = Buffer.from(text, 'utf8')
      if (buffer.length > BROWSER_MAX_STORAGE_BYTES) {
        text = buffer.subarray(0, BROWSER_MAX_STORAGE_BYTES).toString('utf8')
        while (Buffer.byteLength(text, 'utf8') > BROWSER_MAX_STORAGE_BYTES) text = text.slice(0, -1)
        truncated = true
      }
    }
    return {
      area,
      key: safeKey,
      found,
      value: found ? text : null,
      truncated,
    }
  }

  private validateUploadPaths(
    paths: readonly string[] | undefined,
    allowedRoots: readonly string[] | undefined,
  ): { paths: string[]; names: string[]; totalBytes: number } {
    if (!Array.isArray(paths) || paths.length === 0) {
      throw new BrowserRuntimeError(400, 'VALIDATION_ERROR', 'upload 需要至少一个文件路径。', 'upload requires at least one file path.', {
        field: 'paths',
      })
    }
    if (paths.length > BROWSER_MAX_UPLOAD_FILES) {
      throw new BrowserRuntimeError(
        400,
        'VALIDATION_ERROR',
        `upload 最多允许 ${BROWSER_MAX_UPLOAD_FILES} 个文件。`,
        `upload allows at most ${BROWSER_MAX_UPLOAD_FILES} files.`,
        { field: 'paths', maxFiles: BROWSER_MAX_UPLOAD_FILES },
      )
    }
    const roots: string[] = []
    for (const root of allowedRoots ?? []) {
      if (typeof root !== 'string' || !root.trim()) continue
      try {
        const real = fs.realpathSync.native(path.resolve(root))
        if (fs.statSync(real).isDirectory()) roots.push(real)
      } catch {
        // Skip roots that do not exist.
      }
    }
    if (roots.length === 0) {
      throw new BrowserRuntimeError(
        403,
        'PATH_NOT_ALLOWED',
        '当前工作区未配置允许上传的受控目录。',
        'No controlled upload roots are configured for this workspace browser.',
        { field: 'paths', allowedRoots: 0 },
      )
    }
    const resolvedPaths: string[] = []
    const names: string[] = []
    let totalBytes = 0
    for (const raw of paths) {
      if (
        typeof raw !== 'string' ||
        !raw.trim() ||
        raw.length > 2048 ||
        /[\u0000-\u001f\u007f]/.test(raw)
      ) {
        throw new BrowserRuntimeError(400, 'VALIDATION_ERROR', '上传文件路径不合法。', 'Upload path is invalid.', {
          field: 'paths',
        })
      }
      if (!path.isAbsolute(raw)) {
        throw new BrowserRuntimeError(403, 'PATH_NOT_ALLOWED', '上传文件必须使用绝对路径。', 'Upload paths must be absolute.', {
          field: 'paths',
        })
      }
      let real: string
      try {
        real = fs.realpathSync.native(path.resolve(raw))
      } catch {
        throw new BrowserRuntimeError(403, 'PATH_NOT_ALLOWED', '上传文件不存在或不可读取。', 'The upload file does not exist or is not readable.', {
          field: 'paths',
        })
      }
      let stat: fs.Stats
      try {
        stat = fs.statSync(real)
      } catch {
        throw new BrowserRuntimeError(403, 'PATH_NOT_ALLOWED', '上传文件不存在或不可读取。', 'The upload file does not exist or is not readable.', {
          field: 'paths',
        })
      }
      if (!stat.isFile()) {
        throw new BrowserRuntimeError(403, 'PATH_NOT_ALLOWED', '上传路径必须是普通文件。', 'Upload paths must point to regular files.', {
          field: 'paths',
        })
      }
      const allowed = roots.some((root) => real !== root && isInside(root, real))
      if (!allowed) {
        throw new BrowserRuntimeError(
          403,
          'PATH_NOT_ALLOWED',
          '上传文件不在工作区允许的目录内。',
          'The upload file is outside the workspace-controlled allowed roots.',
          { field: 'paths' },
        )
      }
      if (stat.size > BROWSER_MAX_UPLOAD_FILE_BYTES) {
        throw new BrowserRuntimeError(
          413,
          'REQUEST_TOO_LARGE',
          `单个上传文件不能超过 ${BROWSER_MAX_UPLOAD_FILE_BYTES} 字节。`,
          `Each upload file is limited to ${BROWSER_MAX_UPLOAD_FILE_BYTES} bytes.`,
          { field: 'paths', maxBytes: BROWSER_MAX_UPLOAD_FILE_BYTES },
        )
      }
      totalBytes += stat.size
      if (totalBytes > BROWSER_MAX_UPLOAD_FILE_BYTES) {
        throw new BrowserRuntimeError(
          413,
          'REQUEST_TOO_LARGE',
          `上传文件总大小不能超过 ${BROWSER_MAX_UPLOAD_FILE_BYTES} 字节。`,
          `Total upload size is limited to ${BROWSER_MAX_UPLOAD_FILE_BYTES} bytes.`,
          { field: 'paths', maxBytes: BROWSER_MAX_UPLOAD_FILE_BYTES },
        )
      }
      resolvedPaths.push(real)
      names.push(path.basename(real))
    }
    return { paths: resolvedPaths, names, totalBytes }
  }

  private validatePoint(x: unknown, y: unknown): void {
    if (
      typeof x !== 'number' ||
      typeof y !== 'number' ||
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      x < 0 ||
      y < 0 ||
      x >= this.viewport.width ||
      y >= this.viewport.height
    ) {
      throw new BrowserRuntimeError(
        400,
        'VALIDATION_ERROR',
        `坐标超出页面视口（${this.viewport.width}×${this.viewport.height}）。`,
        `Coordinates are outside the page viewport (${this.viewport.width}×${this.viewport.height}).`,
        { field: 'x', viewport: this.viewport },
      )
    }
  }

  private async waitForLoadCycle(tab: BrowserTab, startCounter: number): Promise<void> {
    // Wait briefly for a main-frame load to start (same-document navigations do
    // not start one), then wait for it to finish or until the timeout elapses.
    const startDeadline = Date.now() + 350
    while (
      tab.loadStartedCounter === startCounter &&
      !tab.loading &&
      Date.now() < startDeadline &&
      this.isOpen &&
      !tab.closing
    ) {
      await delay(20)
    }
    if (tab.loadStartedCounter === startCounter && !tab.loading) return
    const deadline = Date.now() + this.loadWaitTimeoutMs
    while (tab.loading && this.isOpen && !tab.closing && Date.now() < deadline) {
      await delay(30)
    }
  }

  // ----- element inspection ------------------------------------------------

  private async captureElementSnapshot(
    tab: BrowserTab,
    x: number,
    y: number,
  ): Promise<BrowserElementSnapshot> {
    const cdp = tab.cdp
    // The CDP DOM.getNodeForLocation parameters are integer viewport pixels;
    // the UI sends fractional screenshot-mapped coordinates, so round/clamp.
    const pointX = Math.max(0, Math.min(this.viewport.width - 1, Math.round(x)))
    const pointY = Math.max(0, Math.min(this.viewport.height - 1, Math.round(y)))
    try {
      await cdp.send('DOM.getDocument', { depth: 0, pierce: false }, this.actionTimeoutMs)
      const location = await cdp.send<{ backendNodeId?: number; nodeId?: number }>(
        'DOM.getNodeForLocation',
        { x: pointX, y: pointY, includeUserAgentShadowDOM: false, ignorePointerEventsNone: false },
        this.actionTimeoutMs,
      )
      const backendNodeId = location.backendNodeId
      if (!backendNodeId || backendNodeId <= 0) {
        throw new BrowserRuntimeError(
          409,
          'INVALID_STATE_TRANSITION',
          '该位置没有可选取的页面元素。',
          'No selectable page element exists at that position.',
          { browserId: this.id, x, y },
        )
      }
      const described = await cdp.send<{ node?: { nodeName?: string; attributes?: string[] } }>(
        'DOM.describeNode',
        { backendNodeId, depth: 0 },
        this.actionTimeoutMs,
      )
      const rawAttributes: Record<string, string> = {}
      const attributeList = described.node?.attributes
      if (Array.isArray(attributeList)) {
        for (let index = 0; index + 1 < attributeList.length; index += 2) {
          if (Object.keys(rawAttributes).length >= BROWSER_MAX_ELEMENT_ATTRIBUTES) break
          const name = String(attributeList[index] ?? '').slice(0, 64)
          if (!name) continue
          rawAttributes[name] = String(attributeList[index + 1] ?? '')
        }
      }
      const resolved = await cdp.send<{ object?: { objectId?: string } }>(
        'DOM.resolveNode',
        { backendNodeId },
        this.actionTimeoutMs,
      )
      const objectId = resolved.object?.objectId
      if (!objectId) {
        throw new BrowserRuntimeError(
          502,
          'INTERNAL_ERROR',
          '无法解析所选页面元素。',
          'The selected page element could not be resolved.',
          { browserId: this.id, stage: 'inspect' },
        )
      }
      let evaluated: { result?: { value?: unknown } }
      try {
        evaluated = await cdp.send<{ result?: { value?: unknown } }>(
          'Runtime.callFunctionOn',
          {
            objectId,
            returnByValue: true,
            silent: true,
            functionDeclaration: `function() {
              var el = this && this.nodeType === 1 ? this : (this && this.parentElement ? this.parentElement : null);
              if (!el) return null;
              var rect = el.getBoundingClientRect();
              var text = typeof el.innerText === 'string' && el.innerText.trim().length > 0 ? el.innerText : (el.textContent || '');
              var html = '';
              try { html = el.outerHTML ? String(el.outerHTML) : ''; } catch (e) { html = ''; }
              return {
                tag: el.tagName ? String(el.tagName).toLowerCase() : '',
                text: String(text || '').slice(0, 8000),
                outerHTML: html.slice(0, 12000),
                rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
              };
            }`,
          },
          this.actionTimeoutMs,
        )
      } finally {
        try {
          await cdp.send('Runtime.releaseObject', { objectId }, 2_000)
        } catch {
          // ignore
        }
      }
      const rawValue = evaluated.result?.value
      if (!rawValue || typeof rawValue !== 'object') {
        throw new BrowserRuntimeError(
          502,
          'INTERNAL_ERROR',
          '浏览器没有返回元素快照。',
          'The browser returned no element snapshot.',
          { browserId: this.id, stage: 'inspect' },
        )
      }
      const data = rawValue as {
        tag?: unknown
        text?: unknown
        outerHTML?: unknown
        rect?: { x?: unknown; y?: unknown; width?: unknown; height?: unknown }
      }
      const rawTag = typeof data.tag === 'string' ? data.tag.toLowerCase() : ''
      const fallbackTag =
        typeof described.node?.nodeName === 'string'
          ? described.node.nodeName.toLowerCase().slice(0, 64)
          : 'element'
      const tag = /^[a-z][a-z0-9-]{0,63}$/.test(rawTag) ? rawTag : fallbackTag
      const attributes: Record<string, string> = {}
      for (const [name, value] of Object.entries(rawAttributes).slice(0, BROWSER_MAX_ELEMENT_ATTRIBUTES)) {
        attributes[name] = sanitizeAttribute(name, value, tag, rawAttributes)
      }
      const rawText = typeof data.text === 'string' ? data.text : ''
      const redactedText = redactSensitiveText(rawText.replace(/\s+/g, ' ').trim())
      const rawHtml = typeof data.outerHTML === 'string' ? data.outerHTML : ''
      const rect = data.rect ?? {}
      const numberValue = (value: unknown): number => {
        if (typeof value !== 'number' || !Number.isFinite(value)) return 0
        return Math.round(value * 100) / 100
      }
      return {
        tabId: tab.tabId,
        url: tab.url,
        title: tab.title,
        tag,
        text: capText(redactedText, BROWSER_MAX_ELEMENT_TEXT),
        outerHTML: sanitizeOuterHtml(rawHtml, tag, attributes),
        attributes,
        boundingBox: {
          x: numberValue(rect.x),
          y: numberValue(rect.y),
          width: Math.max(0, numberValue(rect.width)),
          height: Math.max(0, numberValue(rect.height)),
        },
        capturedAt: nowIso(),
      }
    } catch (error) {
      if (error instanceof BrowserRuntimeError) throw error
      throw this.wrapCdpError(error, '元素选取')
    }
  }

  // ----- screenshot --------------------------------------------------------

  async screenshot(): Promise<{ data: Buffer; revision: number }> {
    const run = this.actionQueue.then(
      () => this.capture(),
      () => this.capture(),
    )
    this.actionQueue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  private async capture(): Promise<{ data: Buffer; revision: number }> {
    this.ensureOpen()
    const active = this.activeTab()
    if (!active) {
      throw new BrowserRuntimeError(
        409,
        'INVALID_STATE_TRANSITION',
        '当前没有可截图的标签页。',
        'There is no active tab to capture.',
        { browserId: this.id },
      )
    }
    const client = active.cdp
    try {
      const result = await client.send<{ data?: string }>(
        'Page.captureScreenshot',
        { format: 'png', fromSurface: true, captureBeyondViewport: false },
        this.actionTimeoutMs,
      )
      if (!result.data) {
        throw new BrowserRuntimeError(
          502,
          'INTERNAL_ERROR',
          '浏览器没有返回截图数据。',
          'The browser returned no screenshot data.',
          { browserId: this.id, stage: 'screenshot' },
        )
      }
      return { data: Buffer.from(result.data, 'base64'), revision: this.pageRevision }
    } catch (error) {
      throw this.wrapCdpError(error, '截图')
    }
  }

  // ----- teardown ----------------------------------------------------------

  /** Clears the retained-profile flags after the profile directory was removed. */
  forgetProfileData(): void {
    this.keepProfileFlag = false
    this.profileRetained = false
    this.approvedLocalPreviewOrigin = null
    this.updatedAt = nowIso()
    this.notifyUpdate()
  }

  /**
   * Closes the browser process tree. For persistent profiles the cookies and
   * localStorage directory is kept only when keepProfile resolves to true.
   * Already-captured records and tab metadata stay available for inspection.
   */
  close(errorMessage: string | null = null, options: { keepProfile?: boolean } = {}): Promise<void> {
    if (this.closePromise) return this.closePromise
    this.closing = true
    if (errorMessage) this.error = errorMessage
    this.approvedLocalPreviewOrigin = null
    this.dialogQueue = []
    this.dialogOpen = false
    this.cancelPendingDownloads()
    for (const timer of this.popupTimers) clearTimeout(timer)
    this.popupTimers.clear()
    for (const timer of this.screencastTimers) clearTimeout(timer)
    this.screencastTimers.clear()
    for (const tab of this.tabs.values()) tab.loading = false
    const keep =
      this.profileMode === 'persistent' && (options.keepProfile ?? this.keepProfileFlag)
    if (this.profileMode === 'persistent') {
      this.keepProfileFlag = keep
      this.profileRetained = keep && Boolean(this.profileDirectory)
    } else {
      this.profileRetained = false
    }
    this.state = 'closed'
    this.closedAt = this.closedAt ?? nowIso()
    this.updatedAt = nowIso()
    this.latestFrame = null
    for (const tab of this.tabs.values()) {
      tab.screencastToken += 1
      tab.screencastActive = false
      tab.screencastStarting = false
    }
    const directory = this.profileDirectory
    this.closePromise = (async () => {
      try {
        for (const tab of this.tabs.values()) {
          tab.closing = true
          tab.pendingNetwork.clear()
        }
        const browserCdp = this.browserCdp
        // Stop live capture before closing the page targets/process.
        await Promise.allSettled(
          [...this.tabs.values()].map((tab) =>
            tab.cdp.send('Page.stopScreencast', {}, 800).catch(() => undefined),
          ),
        )
        // Ask Chromium to shut down cleanly first so cookies/localStorage are
        // flushed to the persistent profile before the process-tree fallback.
        if (browserCdp) {
          try {
            await browserCdp.send('Browser.close', {}, 1_500)
          } catch {
            // ignore; kill the process tree below
          }
          if (this.child && processAlive(this.child)) {
            await waitForExit(this.child, 2_000)
          }
        }
        try {
          browserCdp?.close()
        } catch {
          // ignore
        }
        this.browserCdp = null
        for (const tab of this.tabs.values()) {
          try {
            tab.cdp.close()
          } catch {
            // ignore
          }
        }
        try {
          await killBrowserProcessTree(this.child)
        } finally {
          this.child = null
          if (!keep) {
            await removeControlledProfileDirectory(this.profileRoot, directory)
            this.profileRetained = false
          }
          this.profileDirectory = null
          this.updatedAt = nowIso()
          this.notifyUpdate()
        }
      } finally {
        this.closing = false
      }
    })()
    return this.closePromise
  }

  private async disposeResources(): Promise<void> {
    this.dialogQueue = []
    this.dialogOpen = false
    this.dialogOpenWaiters.clear()
    this.cancelPendingDownloads()
    for (const timer of this.popupTimers) clearTimeout(timer)
    this.popupTimers.clear()
    for (const timer of this.screencastTimers) clearTimeout(timer)
    this.screencastTimers.clear()
    this.latestFrame = null
    for (const tab of this.tabs.values()) {
      tab.screencastToken += 1
      tab.screencastActive = false
      tab.screencastStarting = false
    }
    try {
      this.browserCdp?.close()
    } catch {
      // ignore
    }
    this.browserCdp = null
    for (const tab of this.tabs.values()) {
      tab.closing = true
      tab.pendingNetwork.clear()
      try {
        tab.cdp.close()
      } catch {
        // ignore
      }
    }
    try {
      await killBrowserProcessTree(this.child)
    } finally {
      this.child = null
      const keep =
        this.profileMode === 'persistent' && this.persistentProfileExisted && Boolean(this.profileDirectory)
      if (!keep) {
        await removeControlledProfileDirectory(this.profileRoot, this.profileDirectory)
      } else {
        this.profileRetained = true
      }
      this.profileDirectory = null
    }
  }
}

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

interface BrowserSessionRow {
  id: string
  cid: string
  state: string
  url: string
  title: string
  loading: number
  page_revision: number
  can_go_back: number
  can_go_forward: number
  width: number
  height: number
  error: string | null
  records_json: string
  next_seq: number
  dropped_records: number
  created_at: string
  updated_at: string
  closed_at: string | null
  tabs_json?: string | null
  active_tab_id?: string | null
  selected_element_json?: string | null
  profile_mode?: string | null
  profile_scope?: string | null
  profile_key?: string | null
  keep_profile?: number | null
  space_id?: string | null
  project_id?: string | null
  worktree_path?: string | null
  owner_session_id?: string | null
  runtime_kind?: string | null
  runtime_version?: string | null
  profile_id?: string | null
  last_actor?: string | null
}

export function ensureStudioBrowserSchema(db: RelayDatabase): void {
  db.exec(`
CREATE TABLE IF NOT EXISTS studio_browser_sessions (
  id TEXT PRIMARY KEY,
  cid TEXT NOT NULL,
  state TEXT NOT NULL,
  url TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  loading INTEGER NOT NULL DEFAULT 0,
  page_revision INTEGER NOT NULL DEFAULT 1,
  can_go_back INTEGER NOT NULL DEFAULT 0,
  can_go_forward INTEGER NOT NULL DEFAULT 0,
  width INTEGER NOT NULL DEFAULT 1280,
  height INTEGER NOT NULL DEFAULT 800,
  error TEXT,
  records_json TEXT NOT NULL DEFAULT '[]',
  next_seq INTEGER NOT NULL DEFAULT 1,
  dropped_records INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  closed_at TEXT,
  tabs_json TEXT NOT NULL DEFAULT '[]',
  active_tab_id TEXT,
  selected_element_json TEXT,
  profile_mode TEXT NOT NULL DEFAULT 'ephemeral',
  profile_scope TEXT NOT NULL DEFAULT 'conversation',
  profile_key TEXT,
  keep_profile INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_studio_browser_sessions_cid
  ON studio_browser_sessions(cid, created_at, id);
`)
  const columns = db
    .prepare('PRAGMA table_info(studio_browser_sessions)')
    .all() as Array<{ name?: string }>
  const existing = new Set(columns.map((column) => String(column.name ?? '')))
  const additions: Array<[string, string]> = [
    ['tabs_json', "TEXT NOT NULL DEFAULT '[]'"],
    ['active_tab_id', 'TEXT'],
    ['selected_element_json', 'TEXT'],
    ['profile_mode', "TEXT NOT NULL DEFAULT 'ephemeral'"],
    ['profile_scope', "TEXT NOT NULL DEFAULT 'conversation'"],
    ['profile_key', 'TEXT'],
    ['keep_profile', 'INTEGER NOT NULL DEFAULT 0'],
    // Service-level metadata (workspace scope is created by schema v31; the
    // actor is additive so legacy/workspace sessions can both record it).
    ['last_actor', 'TEXT'],
  ]
  for (const [name, ddl] of additions) {
    if (!existing.has(name)) {
      db.exec(`ALTER TABLE studio_browser_sessions ADD COLUMN ${name} ${ddl}`)
    }
  }
}

function parseStoredTabs(raw: string | null | undefined): BrowserTabView[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
      .map((item) => ({
        tabId: String(item.tabId ?? ''),
        title: typeof item.title === 'string' ? item.title : '',
        url: typeof item.url === 'string' ? item.url : 'about:blank',
        loading: Boolean(item.loading),
        canGoBack: Boolean(item.canGoBack),
        canGoForward: Boolean(item.canGoForward),
        active: Boolean(item.active),
        createdAt: typeof item.createdAt === 'string' ? item.createdAt : nowIso(),
        profileId: null,
        annotationsCount: 0,
      }))
      .filter((tab) => tab.tabId.length > 0)
  } catch {
    return []
  }
}

function parseStoredSelection(raw: string | null | undefined): BrowserElementSnapshot | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object') return null
    const item = parsed as Record<string, unknown>
    const box = item.boundingBox as Record<string, unknown> | undefined
    if (!box || typeof box !== 'object') return null
    const numberValue = (value: unknown): number =>
      typeof value === 'number' && Number.isFinite(value) ? value : 0
    const attributes: Record<string, string> = {}
    if (item.attributes && typeof item.attributes === 'object') {
      for (const [name, value] of Object.entries(item.attributes as Record<string, unknown>)) {
        attributes[name] = String(value ?? '')
      }
    }
    return {
      tabId: String(item.tabId ?? ''),
      url: String(item.url ?? 'about:blank'),
      title: String(item.title ?? ''),
      tag: String(item.tag ?? ''),
      text: String(item.text ?? ''),
      outerHTML: String(item.outerHTML ?? ''),
      attributes,
      boundingBox: {
        x: numberValue(box.x),
        y: numberValue(box.y),
        width: numberValue(box.width),
        height: numberValue(box.height),
      },
      capturedAt: typeof item.capturedAt === 'string' ? item.capturedAt : nowIso(),
    }
  } catch {
    return null
  }
}

function rowToView(row: BrowserSessionRow): BrowserView {
  const profileMode: BrowserProfileMode = row.profile_mode === 'persistent' ? 'persistent' : 'ephemeral'
  const profileScope: BrowserProfileScope = normalizeProfileScope(row.profile_scope, 'conversation')
  const state: BrowserSessionState = row.state === 'open' ? 'open' : 'closed'
  const tabs = parseStoredTabs(row.tabs_json)
  const activeTabId = row.active_tab_id ?? null
  const keepOnClose = Boolean(row.keep_profile) && profileMode === 'persistent'
  const runtimeKind: 'managed' | 'system' = row.runtime_kind === 'managed' ? 'managed' : 'system'
  return {
    browserId: row.id,
    pageRevision: Number(row.page_revision),
    snapshotRevision: 1,
    title: row.title ?? '',
    url: row.url,
    loading: Boolean(row.loading),
    state,
    canGoBack: Boolean(row.can_go_back),
    canGoForward: Boolean(row.can_go_forward),
    viewport: { width: Number(row.width) || BROWSER_DEFAULT_VIEWPORT.width, height: Number(row.height) || BROWSER_DEFAULT_VIEWPORT.height },
    error: row.error ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    closedAt: row.closed_at ?? null,
    tabs,
    activeTabId,
    profile: {
      mode: profileMode,
      scope: profileScope,
      key: row.profile_key ?? null,
      persistent: profileMode === 'persistent',
      keepOnClose,
      retained: state === 'closed' && keepOnClose,
    },
    selectedElement: parseStoredSelection(row.selected_element_json),
    localPreviewOrigin: null,
    workspaceId: row.space_id ?? null,
    spaceId: row.space_id ?? null,
    projectId: row.project_id ?? null,
    worktreePath: row.worktree_path ?? null,
    ownerSessionId: row.owner_session_id ?? null,
    runtime: runtimeKind,
    runtimeKind,
    runtimeVersion: row.runtime_version ?? null,
    profileId: row.profile_id ?? null,
    lastActor: row.last_actor ?? null,
    annotations: [],
    annotationsCount: 0,
    device: null,
  }
}

function parseStoredRecords(raw: string): BrowserRecord[] {
  try {
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? (parsed as BrowserRecord[]) : []
  } catch {
    return []
  }
}

// ---------------------------------------------------------------------------
// Runtime manager
// ---------------------------------------------------------------------------

export interface BrowserRuntimeOptions {
  db?: RelayDatabase | null
  env?: NodeJS.ProcessEnv
  executable?: string | null
  profileRoot?: string
  maxSessions?: number
  viewport?: BrowserViewport
  launchTimeoutMs?: number
  actionTimeoutMs?: number
  loadWaitTimeoutMs?: number
  persistDelayMs?: number
  allowLocalOrigins?: readonly string[]
  maxProfileBytes?: number
  controlPlanePort?: number
  disableSandbox?: boolean
  /** Root directory for controlled download folders (<downloadRoot>/<browserId>/). */
  downloadRoot?: string
  onDownload?: (event: BrowserDownloadEvent) => void
}

export class BrowserRuntime {
  private readonly db: RelayDatabase | null
  private readonly discovery: BrowserDiscovery
  private readonly profileRoot: string
  private readonly maxSessions: number
  private readonly viewport: BrowserViewport
  private readonly launchTimeoutMs: number
  private readonly actionTimeoutMs: number
  private readonly loadWaitTimeoutMs: number
  private readonly persistDelayMs: number
  private readonly urlPolicy: BrowserUrlPolicy
  private readonly maxProfileBytes: number
  private readonly disableSandbox: boolean
  private readonly downloadRoot: string | null
  private readonly onDownload?: (event: BrowserDownloadEvent) => void
  private readonly sessions = new Map<string, BrowserSession>()
  private readonly persistTimers = new Map<string, NodeJS.Timeout>()
  private readonly reservedProfiles = new Set<string>()
  private readonly sessionProfileReservations = new Map<string, string>()
  private closingRuntime = false
  private closePromise: Promise<void> | null = null

  constructor(options: BrowserRuntimeOptions = {}) {
    this.db = options.db ?? null
    if (options.executable) {
      const configured = options.executable.trim()
      if (configured && fs.existsSync(configured) && isFile(configured)) {
        this.discovery = {
          available: true,
          executable: {
            path: path.resolve(unquote(configured)),
            name: inferExecutableName(configured),
            explicit: true,
          },
        }
      } else {
        this.discovery = { available: false, reason: 'override-not-found', configuredPath: configured }
      }
    } else {
      this.discovery = discoverBrowserExecutable({ env: options.env ?? process.env })
    }
    this.profileRoot = options.profileRoot ?? os.tmpdir()
    this.maxSessions = options.maxSessions ?? 6
    this.viewport = options.viewport ?? { ...BROWSER_DEFAULT_VIEWPORT }
    this.launchTimeoutMs = options.launchTimeoutMs ?? 15_000
    this.actionTimeoutMs = options.actionTimeoutMs ?? 10_000
    this.loadWaitTimeoutMs = options.loadWaitTimeoutMs ?? 12_000
    this.persistDelayMs = options.persistDelayMs ?? 300
    this.maxProfileBytes = options.maxProfileBytes ?? BROWSER_MAX_PROFILE_BYTES
    this.downloadRoot = options.downloadRoot ? path.resolve(options.downloadRoot) : null
    this.onDownload = options.onDownload
    const sourceEnv = options.env ?? process.env
    this.disableSandbox =
      process.platform === 'linux' &&
      (options.disableSandbox ?? sourceEnv.MATRIX_BROWSER_DISABLE_SANDBOX === '1')
    const envOrigins = (sourceEnv.MATRIX_BROWSER_ALLOW_LOCAL_ORIGINS ?? '')
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean)
    const controlPlanePort =
      typeof options.controlPlanePort === 'number' &&
      Number.isInteger(options.controlPlanePort) &&
      options.controlPlanePort > 0
        ? options.controlPlanePort
        : BROWSER_CONTROL_PLANE_PORT
    this.urlPolicy = {
      allowLocalOrigins: [...(options.allowLocalOrigins ?? []), ...envOrigins],
      controlPlanePort,
    }
    if (this.db) {
      ensureStudioBrowserSchema(this.db)
      // Any session recorded as open belongs to a previous process; browsers do
      // not survive a control-plane restart, so mark those rows closed honestly.
      const now = nowIso()
      this.db
        .prepare(
          `UPDATE studio_browser_sessions
           SET state = 'closed', loading = 0,
               error = COALESCE(error, '浏览器运行时已重启，先前会话已关闭。'),
               closed_at = COALESCE(closed_at, ?), updated_at = ?
           WHERE state != 'closed'`,
        )
        .run(now, now)
    }
  }

  get available(): boolean {
    return this.discovery.available
  }

  get executableName(): string | null {
    return this.discovery.available ? this.discovery.executable.name : null
  }

  /** Number of sessions with a live browser process. */
  get activeCount(): number {
    let count = 0
    for (const session of this.sessions.values()) if (session.isOpen) count += 1
    return count
  }

  get discoveryInfo(): BrowserDiscovery {
    return this.discovery
  }

  private requireExecutable(): BrowserExecutable {
    if (this.discovery.available) return this.discovery.executable
    if (this.discovery.reason === 'override-not-found') {
      throw new BrowserRuntimeError(
        409,
        'ACTION_NOT_AVAILABLE',
        `环境变量 MATRIX_BROWSER_EXECUTABLE 指向的浏览器不存在：${this.discovery.configuredPath ?? ''}`,
        'MATRIX_BROWSER_EXECUTABLE points to a browser executable that does not exist.',
        {
          capability: 'browser',
          executor: 'unavailable',
          reason: 'override-not-found',
          configuredPath: this.discovery.configuredPath ?? null,
        },
      )
    }
    throw new BrowserRuntimeError(
      409,
      'ACTION_NOT_AVAILABLE',
      '未找到可用的 Microsoft Edge 或 Google Chrome；请安装浏览器或设置 MATRIX_BROWSER_EXECUTABLE。',
      'No installed Microsoft Edge or Google Chrome was found; install one or set MATRIX_BROWSER_EXECUTABLE.',
      { capability: 'browser', executor: 'unavailable', reason: 'executable-not-found' },
    )
  }

  private releaseReservation(session: BrowserSession): void {
    const dir = this.sessionProfileReservations.get(session.id)
    if (!dir) return
    this.sessionProfileReservations.delete(session.id)
    this.reservedProfiles.delete(dir)
  }

  private ensureControlledProfileDataDir(session: BrowserSession): string | null {
    const profile = session.publicView().profile
    if (!profile.persistent || !profile.key) return null
    try {
      return resolveBrowserProfileDir(this.profileRoot, profile.scope, profile.key)
    } catch {
      return null
    }
  }

  async create(
    conversationId: string,
    rawUrl: string,
    options: BrowserCreateOptions = {},
  ): Promise<BrowserView> {
    if (this.closingRuntime) {
      throw new BrowserRuntimeError(
        503,
        'ACTION_NOT_AVAILABLE',
        '浏览器运行时正在关闭。',
        'The browser runtime is shutting down.',
      )
    }
    const initialResolution = resolveBrowserNavigationUrl(
      rawUrl,
      this.urlPolicy,
      options.allowLocalPreview === true,
      null,
    )
    const initialUrl = initialResolution.url
    const profileMode: BrowserProfileMode = options.profileMode === 'persistent' ? 'persistent' : 'ephemeral'
    const profileScope: BrowserProfileScope = normalizeProfileScope(options.profileScope, 'conversation')
    const profileKey =
      profileScope === 'conversation'
        ? (options.profileKey ?? conversationId).trim()
        : (options.profileKey ?? '').trim()
    if (!profileKey || profileKey.length > BROWSER_MAX_PROFILE_KEY_LENGTH) {
      throw new BrowserRuntimeError(
        400,
        'VALIDATION_ERROR',
        profileScope === 'project'
          ? '项目 profile 需要有效的 projectId。'
          : `profile 作用域 ${profileScope} 需要有效的 profileKey。`,
        profileScope === 'project'
          ? 'A valid projectId is required for project-scoped profiles.'
          : `A valid profileKey is required for ${profileScope}-scoped profiles.`,
        { field: 'profileKey', maxLength: BROWSER_MAX_PROFILE_KEY_LENGTH },
      )
    }
    let executable: BrowserExecutable
    if (options.executable) {
      const configuredPath = path.resolve(options.executable.path)
      if (!isFile(configuredPath)) {
        throw new BrowserRuntimeError(
          409,
          'ACTION_NOT_AVAILABLE',
          `指定的浏览器可执行文件不存在：${configuredPath}`,
          'The configured browser executable does not exist.',
          { capability: 'browser', executor: 'unavailable', reason: 'executable-not-found' },
        )
      }
      executable = {
        path: configuredPath,
        name: options.executable.name,
        explicit: options.executable.explicit !== false,
      }
    } else {
      executable = this.requireExecutable()
    }
    if (this.activeCount >= this.maxSessions) {
      throw new BrowserRuntimeError(
        409,
        'RESOURCE_IN_USE',
        `同时运行的浏览器会话已达上限（${this.maxSessions} 个），请先关闭不用的会话。`,
        `The maximum number of concurrent browser sessions (${this.maxSessions}) has been reached; close unused sessions first.`,
        { maxSessions: this.maxSessions },
      )
    }
    const id = makeId('BRW')
    let downloadDir: string | null = null
    if (options.allowDownloads === true) {
      if (!this.downloadRoot) {
        throw new BrowserRuntimeError(
          400,
          'VALIDATION_ERROR',
          '未配置受控下载目录，无法启用浏览器下载。',
          'No controlled download root is configured, so browser downloads cannot be enabled.',
          { field: 'downloadRoot' },
        )
      }
      const resolvedRoot = path.resolve(this.downloadRoot)
      const candidate = path.resolve(resolvedRoot, id)
      if (!isInside(resolvedRoot, candidate) || candidate === resolvedRoot) {
        throw new BrowserRuntimeError(
          400,
          'VALIDATION_ERROR',
          '下载目录不在受控根目录内。',
          'The download directory escapes the controlled root.',
          { field: 'downloadRoot' },
        )
      }
      try {
        fs.mkdirSync(candidate, { recursive: true })
      } catch {
        throw new BrowserRuntimeError(
          500,
          'INTERNAL_ERROR',
          '无法创建受控下载目录。',
          'Unable to create the controlled download directory.',
          { field: 'downloadRoot' },
        )
      }
      downloadDir = candidate
    }
    let persistentProfileDir: string | null = null
    if (profileMode === 'persistent') {
      if (options.persistentProfileDir) {
        const resolvedRoot = assertSafeBrowserProfileRoot(this.profileRoot)
        const resolvedDir = path.resolve(options.persistentProfileDir)
        if (resolvedDir === resolvedRoot || !isInside(resolvedRoot, resolvedDir)) {
          throw new BrowserRuntimeError(
            400,
            'VALIDATION_ERROR',
            '持久 profile 目录必须位于受控 profile 根目录内。',
            'The persistent profile directory must stay inside the controlled profile root.',
            { field: 'persistentProfileDir' },
          )
        }
        persistentProfileDir = resolvedDir
      } else {
        persistentProfileDir = resolveBrowserProfileDir(this.profileRoot, profileScope, profileKey)
      }
      if (this.reservedProfiles.has(persistentProfileDir)) {
        throw new BrowserRuntimeError(
          409,
          'RESOURCE_IN_USE',
          '该持久 profile 正在被另一个浏览器会话使用，请先关闭占用它的会话。',
          'This persistent profile is already in use by another browser session; close that session first.',
          { scope: profileScope },
        )
      }
      this.reservedProfiles.add(persistentProfileDir)
      this.sessionProfileReservations.set(id, persistentProfileDir)
    }
    const session = new BrowserSession({
      id,
      conversationId,
      executable,
      profileRoot: this.profileRoot,
      viewport: options.viewport ?? this.viewport,
      launchTimeoutMs: this.launchTimeoutMs,
      actionTimeoutMs: this.actionTimeoutMs,
      loadWaitTimeoutMs: this.loadWaitTimeoutMs,
      profileMode,
      profileScope,
      profileKey,
      persistentProfileDir,
      keepProfileOnClose: options.keepProfileOnClose === true,
      urlPolicy: this.urlPolicy,
      maxProfileBytes: this.maxProfileBytes,
      disableSandbox: this.disableSandbox,
      initialLocalPreviewOrigin: initialResolution.previewOrigin,
      allowDownloads: options.allowDownloads === true,
      downloadDir,
      ...(this.onDownload ? { onDownload: this.onDownload } : {}),
      onUpdate: (changed) => {
        // Only persisted sessions enter the map; ignore callbacks fired while a
        // brand-new session is still starting or rolling back.
        if (this.sessions.get(changed.id) === changed) this.schedulePersist(changed)
      },
      onUnexpectedClose: (closed) => {
        this.releaseReservation(closed)
        this.handleUnexpectedClose(closed)
      },
    })
    try {
      await session.start()
      if (this.closingRuntime) {
        await session.close(null, { keepProfile: false })
        throw new BrowserRuntimeError(
          503,
          'ACTION_NOT_AVAILABLE',
          '浏览器运行时正在关闭。',
          'The browser runtime is shutting down.',
        )
      }
      if (initialUrl !== 'about:blank') {
        try {
          await session.act({ action: 'navigate', url: initialUrl })
        } catch (error) {
          // The create request failed, so tear the new browser down to avoid an
          // orphan. A persistent profile explicitly marked keep-on-close is
          // preserved rather than wiping existing cookies/localStorage.
          await session.close(error instanceof Error ? error.message : '初始页面加载失败。')
          throw error
        }
      }
      if (this.closingRuntime) {
        await session.close(null, { keepProfile: false })
        throw new BrowserRuntimeError(
          503,
          'ACTION_NOT_AVAILABLE',
          '浏览器运行时正在关闭。',
          'The browser runtime is shutting down.',
        )
      }
    } catch (error) {
      if (!session.isClosed) await session.close(null, { keepProfile: false })
      this.releaseReservation(session)
      if (downloadDir) {
        try {
          fs.rmSync(downloadDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
        } catch {
          // controlled download directory cleanup is best effort
        }
      }
      if (error instanceof BrowserRuntimeError) throw error
      throw new BrowserRuntimeError(
        500,
        'INTERNAL_ERROR',
        `浏览器启动失败：${error instanceof Error ? error.message : String(error)}`,
        `Browser launch failed: ${error instanceof Error ? error.message : String(error)}`,
        { capability: 'browser', stage: 'launch' },
      )
    }
    this.sessions.set(id, session)
    this.flushPersist(session)
    return session.publicView()
  }

  private findSession(conversationId: string, browserId: string): BrowserSession | null {
    const session = this.sessions.get(browserId)
    if (!session) return null
    if (session.conversationId !== conversationId) {
      throw new BrowserRuntimeError(
        404,
        'RESOURCE_NOT_FOUND',
        `浏览器 ${browserId} 不存在。`,
        `Browser ${browserId} was not found.`,
        { id: browserId },
      )
    }
    return session
  }

  private selectRow(browserId: string): BrowserSessionRow | undefined {
    if (!this.db) return undefined
    return this.db
      .prepare('SELECT * FROM studio_browser_sessions WHERE id = ?')
      .get(browserId) as unknown as BrowserSessionRow | undefined
  }

  private requireRowForConversation(conversationId: string, browserId: string): BrowserSessionRow {
    const row = this.selectRow(browserId)
    if (!row || row.cid !== conversationId) {
      throw new BrowserRuntimeError(
        404,
        'RESOURCE_NOT_FOUND',
        `浏览器 ${browserId} 不存在。`,
        `Browser ${browserId} was not found.`,
        { id: browserId },
      )
    }
    return row
  }

  /** Diagnostics for tests/health checks; never exposed as an HTTP payload. */
  diagnostics(browserId: string): {
    pid: number | null
    debugPort: number | null
    profileDir: string | null
    open: boolean
    frame: { active: boolean; activeTabs: number; sequence: number; bytes: number; tabId: string | null }
  } | null {
    const session = this.sessions.get(browserId)
    if (!session) return null
    return {
      pid: session.pid,
      debugPort: session.debugPort,
      profileDir: session.activeProfileDirectory,
      open: session.isOpen,
      frame: session.frameDiagnostics(),
    }
  }

  async get(conversationId: string, browserId: string): Promise<BrowserView> {
    const session = this.findSession(conversationId, browserId)
    if (session) return session.view(true)
    const row = this.requireRowForConversation(conversationId, browserId)
    return rowToView(row)
  }

  /** Open live browser sessions for a conversation, newest first. */
  listOpen(conversationId: string): BrowserView[] {
    return [...this.sessions.values()]
      .filter((session) => session.conversationId === conversationId && session.isOpen)
      .sort((left, right) => right.publicView().createdAt.localeCompare(left.publicView().createdAt))
      .map((session) => session.publicView())
  }

  async act(
    conversationId: string,
    browserId: string,
    input: BrowserActionInput,
    options: BrowserActionExecutionOptions = {},
  ): Promise<BrowserView> {
    const outcome = await this.actDetailed(conversationId, browserId, input, options)
    return outcome.view
  }

  async actDetailed(
    conversationId: string,
    browserId: string,
    input: BrowserActionInput,
    options: BrowserActionExecutionOptions = {},
  ): Promise<BrowserActionResult> {
    if (input.action === 'close') {
      return { view: await this.closeSession(conversationId, browserId, { keepProfile: input.keepProfile }) }
    }
    if (input.action === 'clearData') {
      return { view: await this.clearProfileData(conversationId, browserId) }
    }
    const session = this.findSession(conversationId, browserId)
    if (!session) {
      // Ensure 404 for unknown ids and a real state error for persisted closed sessions.
      this.requireRowForConversation(conversationId, browserId)
      throw new BrowserRuntimeError(
        409,
        'INVALID_STATE_TRANSITION',
        '浏览器已关闭，不能继续操作。',
        'The browser is closed and cannot perform this action.',
        { browserId },
      )
    }
    try {
      const outcome = await session.actDetailed(input, options)
      this.flushPersist(session)
      return outcome
    } catch (error) {
      this.flushPersist(session)
      throw error
    }
  }

  async snapshotDetail(
    conversationId: string,
    browserId: string,
    query: BrowserSnapshotQuery = {},
  ): Promise<BrowserSnapshotView> {
    const outcome = await this.actDetailed(conversationId, browserId, {
      action: 'snapshot',
      ...(query.tabId === undefined ? {} : { tabId: query.tabId }),
      ...(query.depth === undefined ? {} : { depth: query.depth }),
      ...(query.maxNodes === undefined ? {} : { maxNodes: query.maxNodes }),
    })
    if (!outcome.snapshot) {
      throw new BrowserRuntimeError(
        502,
        'INTERNAL_ERROR',
        '浏览器没有返回可访问性快照。',
        'The browser did not return an accessibility snapshot.',
        { browserId },
      )
    }
    return outcome.snapshot
  }

  async screenshot(conversationId: string, browserId: string): Promise<{ data: Buffer; revision: number }> {
    const session = this.findSession(conversationId, browserId)
    if (!session) {
      this.requireRowForConversation(conversationId, browserId)
      throw new BrowserRuntimeError(
        409,
        'INVALID_STATE_TRANSITION',
        '浏览器已关闭，无法截图。',
        'The browser is closed and cannot capture a screenshot.',
        { browserId },
      )
    }
    try {
      return await session.screenshot()
    } catch (error) {
      this.flushPersist(session)
      throw error
    }
  }

  liveFrame(conversationId: string, browserId: string): BrowserLiveFrameResult {
    const session = this.findSession(conversationId, browserId)
    if (!session) {
      this.requireRowForConversation(conversationId, browserId)
      throw new BrowserRuntimeError(
        409,
        'INVALID_STATE_TRANSITION',
        '浏览器已关闭，无法获取实时画面。',
        'The browser is closed and cannot stream live frames.',
        { browserId },
      )
    }
    if (!session.isOpen) {
      throw new BrowserRuntimeError(
        409,
        'INVALID_STATE_TRANSITION',
        '浏览器已关闭，无法获取实时画面。',
        'The browser is closed and cannot stream live frames.',
        { browserId },
      )
    }
    return {
      frame: session.latestFrameSnapshot(),
      pageRevision: session.currentPageRevision(),
    }
  }

  records(conversationId: string, browserId: string, query: BrowserRecordsQuery = {}): BrowserRecordsResult {
    const session = this.findSession(conversationId, browserId)
    if (session) return session.getRecords(query)
    const row = this.requireRowForConversation(conversationId, browserId)
    const all = parseStoredRecords(row.records_json)
    const after = typeof query.after === 'number' && Number.isFinite(query.after) ? Math.max(0, Math.trunc(query.after)) : 0
    const kind = query.kind ?? 'all'
    const limit =
      typeof query.limit === 'number' && Number.isFinite(query.limit)
        ? Math.min(BROWSER_MAX_RECORDS, Math.max(1, Math.trunc(query.limit)))
        : BROWSER_MAX_RECORDS
    const filtered = all.filter((record) => record.seq > after && (kind === 'all' || record.kind === kind))
    const page = filtered.slice(0, limit)
    const latestSeq = all.reduce((max, record) => Math.max(max, record.seq), 0)
    return {
      records: page,
      nextAfter: page.length > 0 ? page[page.length - 1]!.seq : after,
      latestSeq: Math.max(latestSeq, Number(row.next_seq) - 1),
      dropped: Number(row.dropped_records) || 0,
    }
  }

  async closeSession(
    conversationId: string,
    browserId: string,
    options: { keepProfile?: boolean } = {},
  ): Promise<BrowserView> {
    const session = this.findSession(conversationId, browserId)
    if (!session) {
      const row = this.requireRowForConversation(conversationId, browserId)
      return rowToView(row)
    }
    await session.close(null, options)
    this.releaseReservation(session)
    this.flushPersist(session)
    return session.publicView()
  }

  async clearProfileData(conversationId: string, browserId: string): Promise<BrowserView> {
    const session = this.findSession(conversationId, browserId)
    if (session) {
      const profileBefore = session.publicView().profile
      const configuredDir = session.configuredPersistentProfileDirectory
      if (session.isOpen) {
        await session.close(null, { keepProfile: false })
      }
      const dir = configuredDir ?? this.ensureControlledProfileDataDir(session)
      if (dir) await removeControlledProfileDirectory(this.profileRoot, dir)
      if (profileBefore.persistent && profileBefore.key && !configuredDir) {
        try {
          const computed = resolveBrowserProfileDir(this.profileRoot, profileBefore.scope, profileBefore.key)
          await removeControlledProfileDirectory(this.profileRoot, computed)
        } catch {
          // Invalid / forbidden path: never delete anything outside the controlled root.
        }
      }
      session.forgetProfileData()
      this.releaseReservation(session)
      this.flushPersist(session)
      return session.publicView()
    }
    const row = this.requireRowForConversation(conversationId, browserId)
    if (row.profile_mode === 'persistent' && typeof row.profile_key === 'string' && row.profile_key.length > 0) {
      const scope: BrowserProfileScope = normalizeProfileScope(row.profile_scope, 'conversation')
      try {
        const dir = resolveBrowserProfileDir(this.profileRoot, scope, row.profile_key)
        await removeControlledProfileDirectory(this.profileRoot, dir)
      } catch {
        // ignore invalid persisted keys
      }
    }
    if (this.db) {
      this.db
        .prepare('UPDATE studio_browser_sessions SET keep_profile = 0, updated_at = ? WHERE id = ?')
        .run(nowIso(), browserId)
      const updated = this.selectRow(browserId)
      if (updated) return rowToView(updated)
    }
    return rowToView(row)
  }

  // ----- persistence -------------------------------------------------------

  private schedulePersist(session: BrowserSession): void {
    if (!this.db) return
    if (this.persistTimers.has(session.id)) return
    const timer = setTimeout(() => {
      this.persistTimers.delete(session.id)
      this.writeSession(session)
    }, this.persistDelayMs)
    timer.unref?.()
    this.persistTimers.set(session.id, timer)
  }

  private flushPersist(session: BrowserSession): void {
    if (!this.db) return
    const timer = this.persistTimers.get(session.id)
    if (timer) {
      clearTimeout(timer)
      this.persistTimers.delete(session.id)
    }
    this.writeSession(session)
  }

  private writeSession(session: BrowserSession): void {
    if (!this.db) return
    try {
      const snapshot = session.snapshot()
      const view = snapshot.view
      this.db
        .prepare(
          `INSERT INTO studio_browser_sessions(
             id, cid, state, url, title, loading, page_revision, can_go_back, can_go_forward,
             width, height, error, records_json, next_seq, dropped_records, created_at, updated_at, closed_at,
             tabs_json, active_tab_id, selected_element_json, profile_mode, profile_scope, profile_key, keep_profile
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             state = excluded.state, url = excluded.url, title = excluded.title,
             loading = excluded.loading, page_revision = excluded.page_revision,
             can_go_back = excluded.can_go_back, can_go_forward = excluded.can_go_forward,
             width = excluded.width, height = excluded.height,
             error = excluded.error, records_json = excluded.records_json,
             next_seq = excluded.next_seq, dropped_records = excluded.dropped_records,
             updated_at = excluded.updated_at, closed_at = excluded.closed_at,
             tabs_json = excluded.tabs_json, active_tab_id = excluded.active_tab_id,
             selected_element_json = excluded.selected_element_json,
             profile_mode = excluded.profile_mode, profile_scope = excluded.profile_scope,
             profile_key = excluded.profile_key, keep_profile = excluded.keep_profile`,
        )
        .run(
          view.browserId,
          session.conversationId,
          view.state,
          view.url,
          view.title,
          view.loading ? 1 : 0,
          view.pageRevision,
          view.canGoBack ? 1 : 0,
          view.canGoForward ? 1 : 0,
          view.viewport.width,
          view.viewport.height,
          view.error,
          JSON.stringify(snapshot.records),
          snapshot.nextSeq,
          snapshot.droppedRecords,
          view.createdAt,
          view.updatedAt,
          view.closedAt,
          JSON.stringify(view.tabs),
          view.activeTabId,
          view.selectedElement ? JSON.stringify(view.selectedElement) : null,
          view.profile.mode,
          view.profile.scope,
          view.profile.key,
          view.profile.keepOnClose ? 1 : 0,
        )
    } catch {
      // Never fail a live browser action because metadata persistence failed.
    }
  }

  private handleUnexpectedClose(session: BrowserSession): void {
    if (this.sessions.get(session.id) === session) {
      this.flushPersist(session)
      // Keep the closed session inspectable; release memory for oldest closed sessions.
      this.pruneClosedSessions()
    }
  }

  private pruneClosedSessions(limit = 50): void {
    const closed = [...this.sessions.values()].filter((session) => session.isClosed)
    while (closed.length > limit) {
      const oldest = closed.shift()
      if (oldest) {
        this.releaseReservation(oldest)
        this.sessions.delete(oldest.id)
      }
    }
  }

  // ----- shutdown ----------------------------------------------------------

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise
    this.closingRuntime = true
    this.closePromise = (async () => {
      const open = [...this.sessions.values()].filter((session) => !session.isClosed)
      await Promise.allSettled(
        open.map(async (session) => {
          await session.close(null)
          this.releaseReservation(session)
          this.flushPersist(session)
        }),
      )
      for (const session of this.sessions.values()) {
        this.releaseReservation(session)
        this.flushPersist(session)
      }
    })()
    return this.closePromise
  }
}
