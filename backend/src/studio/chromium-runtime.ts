import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { discoverBrowserExecutable } from './browser-runtime.js'

export interface BrowserRuntimeManifestEntry {
  version: string
  platform: string
  url: string
  sha256: string
  size: number
  executable?: string
  executableSha256?: string
}

export interface BrowserRuntimeManifest {
  version: string
  platforms: Record<string, BrowserRuntimeManifestEntry>
}

export interface BrowserRuntimeResolution {
  available: boolean
  kind: 'managed' | 'download' | 'system' | 'none'
  executablePath: string | null
  version: string | null
  source: 'env' | 'bundled' | 'cache' | 'system' | 'none'
  degraded: boolean
  reason: string | null
  remediation: string | null
  /** Platform key used for bundled/cache layout, e.g. win32-x64. */
  platform?: string
  executableName?: string | null
  manifest?: BrowserRuntimeManifestEntry | null
  /** Managed resolution failure details when a system fallback was used. */
  managedFailure?: string | null
}

export interface ResolveBrowserRuntimeInput {
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  arch?: string
  appResourcesDir?: string
  dataDir?: string
  allowSystemFallback?: boolean
  resourceCandidates?: readonly string[]
  /** Optional explicit manifest path (used for bundled layout validation/tests). */
  manifestPath?: string
}

export interface BrowserRuntimeStatus extends BrowserRuntimeResolution {
  checkedAt: string
  managed: boolean
}

export class BrowserRuntimeManifestError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BrowserRuntimeManifestError'
  }
}

export const BROWSER_RUNTIME_MANIFEST_FILENAME = 'browser-runtime-manifest.json'
export const PLACEHOLDER_SHA256 = '0'.repeat(64)

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isFile(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile()
  } catch {
    return false
  }
}

function isDirectory(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isDirectory()
  } catch {
    return false
  }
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

export function envFlag(value: string | undefined): boolean {
  if (value === undefined) return false
  return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase())
}

export function browserRuntimePlatformKey(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string {
  if (platform === 'win32') {
    const normalizedArch = arch === 'ia32' ? 'ia32' : arch === 'arm64' ? 'arm64' : 'x64'
    return `win32-${normalizedArch}`
  }
  if (platform === 'darwin') return `darwin-${arch === 'arm64' ? 'arm64' : 'x64'}`
  return `${platform}-${arch === 'arm64' ? 'arm64' : arch === 'ia32' ? 'ia32' : 'x64'}`
}

function platformAliasKeys(platform: NodeJS.Platform, arch: string, platformKey: string): string[] {
  const keys = [platformKey]
  if (platform === 'win32') keys.push('win32', 'win64', arch === 'ia32' ? 'win32-x86' : `win32-${arch}`)
  if (platform === 'darwin') keys.push('darwin', 'mac', arch === 'arm64' ? 'mac-arm64' : 'mac-x64')
  keys.push(platform)
  return [...new Set(keys)]
}

function validateRelativeExecutable(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string') {
    throw new BrowserRuntimeManifestError('manifest executable must be a relative path string')
  }
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (trimmed.length > 240) throw new BrowserRuntimeManifestError('manifest executable path is too long')
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new BrowserRuntimeManifestError('manifest executable contains control characters')
  }
  if (path.isAbsolute(trimmed) || /^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.startsWith('/') || trimmed.startsWith('\\')) {
    throw new BrowserRuntimeManifestError('manifest executable must be a relative path inside the runtime directory')
  }
  const segments = trimmed.split(/[\\/]+/).filter(Boolean)
  if (segments.length === 0 || segments.some((segment) => segment === '..' || segment === '.')) {
    throw new BrowserRuntimeManifestError('manifest executable must stay inside the runtime directory')
  }
  return segments.join('/')
}

/** Validate a single fixed-version Chromium manifest entry (url/sha256/size/platform). */
export function validateBrowserRuntimeManifestEntry(
  raw: unknown,
  expectedPlatform?: string,
): BrowserRuntimeManifestEntry {
  if (!isRecord(raw)) throw new BrowserRuntimeManifestError('manifest entry must be an object')
  const version = typeof raw.version === 'string' ? raw.version.trim() : ''
  if (!version || version.length > 100 || /[\u0000-\u001f\u007f]/.test(version)) {
    throw new BrowserRuntimeManifestError('manifest entry requires a bounded version string')
  }
  const platform = typeof raw.platform === 'string' ? raw.platform.trim() : ''
  if (!platform || platform.length > 64 || !/^[A-Za-z0-9._-]+$/.test(platform)) {
    throw new BrowserRuntimeManifestError('manifest entry requires a valid platform string')
  }
  if (expectedPlatform && platform !== expectedPlatform && !platform.startsWith(`${expectedPlatform}-`) && !expectedPlatform.startsWith(`${platform}-`) && platform !== expectedPlatform.split('-')[0]) {
    throw new BrowserRuntimeManifestError(
      `manifest entry platform ${platform} does not match expected platform ${expectedPlatform}`,
    )
  }
  const urlRaw = typeof raw.url === 'string' ? raw.url.trim() : ''
  if (!urlRaw || urlRaw.length > 2048) throw new BrowserRuntimeManifestError('manifest entry requires a bounded url')
  let parsed: URL
  try {
    parsed = new URL(urlRaw)
  } catch {
    throw new BrowserRuntimeManifestError('manifest entry url is not a valid URL')
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new BrowserRuntimeManifestError('manifest entry url must use http(s)')
  }
  if (parsed.username || parsed.password) {
    throw new BrowserRuntimeManifestError('manifest entry url must not embed credentials')
  }
  const sha256 = typeof raw.sha256 === 'string' ? raw.sha256.trim().toLowerCase() : ''
  if (!/^[a-f0-9]{64}$/.test(sha256)) {
    throw new BrowserRuntimeManifestError('manifest entry requires a 64-character hex sha256 checksum')
  }
  const size = typeof raw.size === 'number' ? raw.size : Number(raw.size)
  if (!Number.isFinite(size) || !Number.isInteger(size) || size <= 0 || size > 4 * 1024 * 1024 * 1024) {
    throw new BrowserRuntimeManifestError('manifest entry requires a positive integer size in bytes')
  }
  const executable = validateRelativeExecutable(raw.executable)
  let executableSha256: string | undefined
  if (raw.executableSha256 !== undefined && raw.executableSha256 !== null) {
    if (typeof raw.executableSha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(raw.executableSha256.trim())) {
      throw new BrowserRuntimeManifestError('manifest executableSha256 must be a 64-character hex checksum')
    }
    executableSha256 = raw.executableSha256.trim().toLowerCase()
  }
  return {
    version,
    platform,
    url: parsed.href,
    sha256,
    size,
    ...(executable ? { executable } : {}),
    ...(executableSha256 ? { executableSha256 } : {}),
  }
}

/**
 * Parse either the repository multi-platform manifest
 * `{version, platforms:{[platformKey]: entry}}` or a single-platform marker
 * `{version, platform, url, sha256, size}`.
 */
export function parseBrowserRuntimeManifest(raw: unknown): BrowserRuntimeManifest {
  if (!isRecord(raw)) throw new BrowserRuntimeManifestError('manifest must be a JSON object')
  if (isRecord(raw.platforms)) {
    const version = typeof raw.version === 'string' ? raw.version.trim() : ''
    if (!version) throw new BrowserRuntimeManifestError('manifest requires a version string')
    const platforms: Record<string, BrowserRuntimeManifestEntry> = {}
    for (const [key, value] of Object.entries(raw.platforms)) {
      const entry = validateBrowserRuntimeManifestEntry(value, key)
      if (entry.version !== version) {
        throw new BrowserRuntimeManifestError(
          `manifest platform ${key} version ${entry.version} does not match manifest version ${version}`,
        )
      }
      platforms[key] = entry
    }
    if (Object.keys(platforms).length === 0) {
      throw new BrowserRuntimeManifestError('manifest platforms must not be empty')
    }
    return { version, platforms }
  }
  if (raw.platform !== undefined) {
    const entry = validateBrowserRuntimeManifestEntry(raw)
    return { version: entry.version, platforms: { [entry.platform]: entry } }
  }
  throw new BrowserRuntimeManifestError('manifest requires a platforms map or a platform field')
}

export function readBrowserRuntimeManifest(filePath: string): BrowserRuntimeManifest {
  let text: string
  try {
    text = fs.readFileSync(filePath, 'utf8')
  } catch (error) {
    throw new BrowserRuntimeManifestError(
      `unable to read browser runtime manifest ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (error) {
    throw new BrowserRuntimeManifestError(
      `browser runtime manifest ${filePath} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  return parseBrowserRuntimeManifest(raw)
}

export function defaultBrowserRuntimeManifestPath(): string {
  return path.join(REPO_ROOT, BROWSER_RUNTIME_MANIFEST_FILENAME)
}

function selectManifestEntry(
  manifest: BrowserRuntimeManifest,
  platform: NodeJS.Platform,
  arch: string,
  platformKey: string,
): BrowserRuntimeManifestEntry | null {
  for (const key of platformAliasKeys(platform, arch, platformKey)) {
    const entry = manifest.platforms[key]
    if (entry) return entry
  }
  for (const entry of Object.values(manifest.platforms)) {
    if (entry.platform === platformKey) return entry
  }
  return null
}

const executableHashCache = new Map<string, string>()

function fileSha256Sync(filePath: string): string {
  const stat = fs.statSync(filePath)
  const cacheKey = `${filePath}:${stat.size}:${stat.mtimeMs}`
  const cached = executableHashCache.get(cacheKey)
  if (cached) return cached
  const hash = createHash('sha256')
  const fd = fs.openSync(filePath, 'r')
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024)
    let position = 0
    while (true) {
      const bytes = fs.readSync(fd, buffer, 0, buffer.length, position)
      if (bytes <= 0) break
      hash.update(buffer.subarray(0, bytes))
      position += bytes
    }
  } finally {
    fs.closeSync(fd)
  }
  const digest = hash.digest('hex')
  if (executableHashCache.size > 100) executableHashCache.clear()
  executableHashCache.set(cacheKey, digest)
  return digest
}

function executableCandidates(platform: NodeJS.Platform): string[] {
  if (platform === 'win32') {
    return ['chrome.exe', 'chromium.exe', 'chrome-headless-shell.exe', 'google chrome for testing.exe']
  }
  if (platform === 'darwin') {
    return [
      'google chrome for testing',
      'chromium',
      'chrome',
      'chrome-headless-shell',
      'Google Chrome for Testing',
      'Chromium',
      'Google Chrome',
    ]
  }
  return ['chrome', 'chromium', 'chrome-headless-shell', 'google-chrome', 'google-chrome-stable']
}

function realpathInside(root: string, candidate: string): string | null {
  try {
    const realRoot = fs.realpathSync.native(root)
    const realCandidate = fs.realpathSync.native(candidate)
    const relative = path.relative(realRoot, realCandidate)
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return null
    return realCandidate
  } catch {
    return null
  }
}

function findExecutableInDirectory(
  versionDir: string,
  entry: BrowserRuntimeManifestEntry,
  platform: NodeJS.Platform,
): string | null {
  const resolvedDir = path.resolve(versionDir)
  if (entry.executable) {
    const candidate = path.resolve(resolvedDir, entry.executable)
    if (!candidate.startsWith(resolvedDir + path.sep)) return null
    if (!isFile(candidate)) return null
    const real = realpathInside(resolvedDir, candidate)
    return real && isFile(real) ? real : null
  }
  const candidateNames = new Set(executableCandidates(platform).map((name) => name.toLowerCase()))
  const preferred = executableCandidates(platform).map((name) => name.toLowerCase())
  const queue: Array<{ dir: string; depth: number }> = [{ dir: resolvedDir, depth: 0 }]
  const found: Array<{ priority: number; path: string }> = []
  while (queue.length > 0 && found.length < 8) {
    const current = queue.shift()!
    if (current.depth > 4) continue
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(current.dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const dirent of entries) {
      if (dirent.isSymbolicLink()) continue
      const full = path.join(current.dir, dirent.name)
      if (dirent.isDirectory()) {
        queue.push({ dir: full, depth: current.depth + 1 })
        continue
      }
      if (!dirent.isFile()) continue
      const lower = dirent.name.toLowerCase()
      const priority = preferred.indexOf(lower)
      if (priority >= 0 && candidateNames.has(lower)) {
        const real = realpathInside(resolvedDir, full)
        if (real) found.push({ priority, path: real })
      }
    }
  }
  if (found.length === 0) return null
  found.sort((left, right) => left.priority - right.priority || left.path.length - right.path.length)
  return found[0]!.path
}

const MARKER_FILES = ['.ready.json', 'manifest.json', BROWSER_RUNTIME_MANIFEST_FILENAME, 'runtime-manifest.json']

function readMarkerEntry(
  versionDir: string,
  platform: NodeJS.Platform,
  arch: string,
  platformKey: string,
): BrowserRuntimeManifestEntry | null {
  for (const markerName of MARKER_FILES) {
    const markerPath = path.join(versionDir, markerName)
    if (!isFile(markerPath)) continue
    try {
      const raw = JSON.parse(fs.readFileSync(markerPath, 'utf8')) as unknown
      if (!isRecord(raw)) continue
      if (isRecord(raw.platforms)) {
        const manifest = parseBrowserRuntimeManifest(raw)
        const entry = selectManifestEntry(manifest, platform, arch, platformKey)
        if (entry) return entry
        continue
      }
      if (raw.platform === undefined) {
        throw new BrowserRuntimeManifestError(`marker ${markerPath} is missing platform/version/url/sha256/size fields`)
      }
      const entry = validateBrowserRuntimeManifestEntry(raw)
      const aliases = platformAliasKeys(platform, arch, platformKey)
      if (entry.platform === platformKey || aliases.includes(entry.platform) || entry.platform.split('-')[0] === platform) {
        return entry
      }
      // A single-platform marker without a matching platform is invalid for this host.
      throw new BrowserRuntimeManifestError(`marker platform ${entry.platform} does not match ${platformKey}`)
    } catch (error) {
      throw error instanceof BrowserRuntimeManifestError
        ? error
        : new BrowserRuntimeManifestError(error instanceof Error ? error.message : String(error))
    }
  }
  return null
}

interface VersionDirFailure {
  code: string
  message: string
}

function resolveVersionDirectory(
  versionDir: string,
  options: {
    platform: NodeJS.Platform
    arch: string
    platformKey: string
    source: 'bundled' | 'cache'
    requireExecutableSha: boolean
  },
): { resolution: BrowserRuntimeResolution } | { failure: VersionDirFailure } {
  const dirName = path.basename(versionDir)
  let entry: BrowserRuntimeManifestEntry | null
  try {
    entry = readMarkerEntry(versionDir, options.platform, options.arch, options.platformKey)
  } catch (error) {
    return {
      failure: {
        code: options.source === 'cache' ? 'cache-invalid-manifest' : 'bundled-invalid-manifest',
        message: `${dirName}: ${error instanceof Error ? error.message : String(error)}`,
      },
    }
  }
  if (!entry) {
    return {
      failure: {
        code: options.source === 'cache' ? 'cache-missing-manifest' : 'bundled-missing-manifest',
        message: `${dirName}: runtime manifest marker is missing`,
      },
    }
  }
  if (entry.version !== dirName) {
    return {
      failure: {
        code: options.source === 'cache' ? 'cache-version-mismatch' : 'bundled-version-mismatch',
        message: `${dirName}: manifest version ${entry.version} does not match directory name`,
      },
    }
  }
  const executablePath = findExecutableInDirectory(versionDir, entry, options.platform)
  if (!executablePath) {
    return {
      failure: {
        code: options.source === 'cache' ? 'cache-missing-executable' : 'bundled-missing-executable',
        message: `${dirName}: executable was not found inside the runtime directory`,
      },
    }
  }
  if (entry.executableSha256) {
    let actual: string
    try {
      actual = fileSha256Sync(executablePath)
    } catch (error) {
      return {
        failure: {
          code: options.source === 'cache' ? 'cache-hash-failed' : 'bundled-hash-failed',
          message: `${dirName}: unable to hash executable: ${error instanceof Error ? error.message : String(error)}`,
        },
      }
    }
    if (actual !== entry.executableSha256) {
      return {
        failure: {
          code: options.source === 'cache' ? 'cache-checksum-mismatch' : 'bundled-checksum-mismatch',
          message: `${dirName}: executable checksum mismatch (expected ${entry.executableSha256}, got ${actual})`,
        },
      }
    }
  } else if (options.source === 'cache') {
    // Also accept cache markers whose manifest sha256 is the executable digest,
    // or that retain an archive whose digest matches the manifest sha256.
    let actual: string
    try {
      actual = fileSha256Sync(executablePath)
    } catch (error) {
      return {
        failure: {
          code: 'cache-hash-failed',
          message: `${dirName}: unable to hash executable: ${error instanceof Error ? error.message : String(error)}`,
        },
      }
    }
    let verified = actual === entry.sha256
    if (!verified) {
      try {
        for (const name of fs.readdirSync(versionDir)) {
          if (!/\.(zip|tar\.gz|tgz)$/i.test(name)) continue
          const archivePath = path.join(versionDir, name)
          if (isFile(archivePath) && fileSha256Sync(archivePath) === entry.sha256) {
            verified = true
            break
          }
        }
      } catch {
        // ignore archive probe failures
      }
    }
    if (!verified) {
      return {
        failure: {
          code: 'cache-missing-checksum',
          message: `${dirName}: cache marker does not provide a verified executableSha256 (or matching executable/archive sha256)`,
        },
      }
    }
  }
  return {
    resolution: {
      available: true,
      kind: options.source === 'cache' ? 'download' : 'managed',
      executablePath,
      version: entry.version,
      source: options.source,
      degraded: false,
      reason: null,
      remediation: null,
      platform: options.platformKey,
      executableName: path.basename(executablePath),
      manifest: entry,
    },
  }
}

function versionSortDescending(left: string, right: string): number {
  const split = (value: string): number[] =>
    value
      .split(/[.-]/)
      .map((part) => Number.parseInt(part, 10))
      .map((part) => (Number.isFinite(part) ? part : 0))
  const a = split(left)
  const b = split(right)
  const length = Math.max(a.length, b.length)
  for (let index = 0; index < length; index += 1) {
    const diff = (b[index] ?? 0) - (a[index] ?? 0)
    if (diff !== 0) return diff
  }
  return right.localeCompare(left)
}

function listVersionDirs(root: string): string[] {
  if (!isDirectory(root)) return []
  try {
    return fs
      .readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
      .map((entry) => entry.name)
      .sort(versionSortDescending)
      .map((name) => path.join(root, name))
  } catch {
    return []
  }
}

function resourceRoots(input: ResolveBrowserRuntimeInput, env: NodeJS.ProcessEnv): string[] {
  const roots: string[] = []
  const add = (value: string | undefined | null) => {
    if (!value) return
    const resolved = path.resolve(value)
    if (!roots.includes(resolved)) roots.push(resolved)
  }
  if (input.appResourcesDir) add(input.appResourcesDir)
  for (const candidate of input.resourceCandidates ?? []) add(candidate)
  if (env.MATRIX_BROWSER_RESOURCES_DIR) add(env.MATRIX_BROWSER_RESOURCES_DIR)
  if (env.MATRIX_CHROMIUM_DIR) add(env.MATRIX_CHROMIUM_DIR)
  const resourcesPath = (process as unknown as { resourcesPath?: string }).resourcesPath
  if (typeof resourcesPath === 'string' && resourcesPath) add(resourcesPath)
  add(path.join(REPO_ROOT, 'resources'))
  add(path.join(REPO_ROOT, 'backend', 'resources'))
  add(path.join(REPO_ROOT))
  return roots
}

function chromiumRootsFor(resourceRoot: string): string[] {
  const roots: string[] = []
  const resolved = path.resolve(resourceRoot)
  if (path.basename(resolved).toLowerCase() === 'chromium') roots.push(resolved)
  roots.push(path.join(resolved, 'chromium'))
  return [...new Set(roots)]
}

function inferVersionFromPath(filePath: string): string | null {
  const normalized = filePath.replace(/\\/g, '/')
  const match = normalized.match(/(?:^|\/)(\d+\.\d+\.\d+(?:\.\d+)?)(?:\/|$)/)
  return match?.[1] ?? null
}

function unavailableResolution(
  platformKey: string,
  reason: string,
  failures: VersionDirFailure[],
  source: 'env' | 'bundled' | 'cache' | 'none' = 'none',
): BrowserRuntimeResolution {
  const failureText = failures.map((failure) => `${failure.code}: ${failure.message}`).join('; ')
  const installHint =
    '托管 Chromium 不可用。请运行 `node scripts/fetch-chromium.mjs` 下载并校验固定版本 Chromium，或设置 MATRIX_BROWSER_EXECUTABLE 指向绝对路径的可执行文件；不会静默回退到系统浏览器，除非显式设置 MATRIX_BROWSER_ALLOW_SYSTEM_FALLBACK=1。'
  const installHintEn =
    'Managed Chromium is unavailable. Run `node scripts/fetch-chromium.mjs` to download and verify the pinned Chromium, or set MATRIX_BROWSER_EXECUTABLE to an absolute executable. It never silently falls back to a system browser unless MATRIX_BROWSER_ALLOW_SYSTEM_FALLBACK=1 is explicitly set.'
  return {
    available: false,
    kind: 'none',
    executablePath: null,
    version: null,
    source,
    degraded: false,
    reason: failureText ? `${reason} (${failureText})` : reason,
    remediation: `${installHint} ${installHintEn}`,
    platform: platformKey,
    executableName: null,
    manifest: null,
    managedFailure: failureText || null,
  }
}

/**
 * Resolve the managed Chromium runtime in the documented priority order:
 * explicit env override -> bundled resources -> dataDir download cache ->
 * system fallback only when explicitly allowed. Invalid downloads/manifests
 * never silently fall back.
 */
export function resolveBrowserRuntime(input: ResolveBrowserRuntimeInput = {}): BrowserRuntimeResolution {
  const env = input.env ?? process.env
  const platform = input.platform ?? process.platform
  const arch = input.arch ?? process.arch
  const platformKey = browserRuntimePlatformKey(platform, arch)
  const failures: VersionDirFailure[] = []

  // 1. Explicit absolute override.
  const configuredRaw = env.MATRIX_BROWSER_EXECUTABLE
  if (configuredRaw !== undefined && configuredRaw.trim().length > 0) {
    const configured = unquote(configuredRaw)
    if (!configured || !path.isAbsolute(configured) || !/^[A-Za-z]:[\\/]|^\//.test(configured)) {
      return {
        ...unavailableResolution(platformKey, 'override-not-absolute', [], 'env'),
        source: 'env',
        reason: 'override-not-absolute: MATRIX_BROWSER_EXECUTABLE must be an absolute path to a browser executable.',
        remediation:
          '将 MATRIX_BROWSER_EXECUTABLE 设置为绝对路径的 Chromium/Chrome 可执行文件，或移除该变量以使用托管运行时（`node scripts/fetch-chromium.mjs`）。 Set MATRIX_BROWSER_EXECUTABLE to an absolute executable path, or remove it to use the managed runtime (run `node scripts/fetch-chromium.mjs`).',
        managedFailure: 'override-not-absolute',
      }
    }
    const resolved = path.resolve(configured)
    if (!isFile(resolved)) {
      return {
        ...unavailableResolution(platformKey, 'override-not-found', [], 'env'),
        source: 'env',
        reason: `override-not-found: MATRIX_BROWSER_EXECUTABLE does not exist or is not a file: ${resolved}`,
        remediation:
          '修正 MATRIX_BROWSER_EXECUTABLE 指向存在的绝对可执行文件，或移除该变量后运行 `node scripts/fetch-chromium.mjs` 安装托管 Chromium；设置错误时不会回退到其他浏览器。 Fix MATRIX_BROWSER_EXECUTABLE to an existing absolute executable, or remove it and run `node scripts/fetch-chromium.mjs`; a broken override never falls back.',
        managedFailure: 'override-not-found',
      }
    }
    return {
      available: true,
      kind: 'managed',
      executablePath: resolved,
      version: env.MATRIX_BROWSER_VERSION?.trim() || inferVersionFromPath(resolved),
      source: 'env',
      degraded: false,
      reason: null,
      remediation: null,
      platform: platformKey,
      executableName: path.basename(resolved),
      manifest: null,
      managedFailure: null,
    }
  }

  // 2. Bundled managed Chromium under <resources>/chromium/<platform>/<version>/.
  const roots = resourceRoots(input, env)
  for (const resourceRoot of roots) {
    for (const chromiumRoot of chromiumRootsFor(resourceRoot)) {
      if (!isDirectory(chromiumRoot)) continue
      const platformCandidates = [platformKey, ...platformAliasKeys(platform, arch, platformKey)].filter(
        (value, index, list) => list.indexOf(value) === index,
      )
      for (const platformDirName of platformCandidates) {
        const platformDir = path.join(chromiumRoot, platformDirName)
        if (!isDirectory(platformDir)) continue
        for (const versionDir of listVersionDirs(platformDir)) {
          const outcome = resolveVersionDirectory(versionDir, {
            platform,
            arch,
            platformKey,
            source: 'bundled',
            requireExecutableSha: false,
          })
          if ('resolution' in outcome) return outcome.resolution
          failures.push(outcome.failure)
        }
      }
      // A manifest-named root directly containing a version directory is also accepted.
      const directManifest = path.join(chromiumRoot, BROWSER_RUNTIME_MANIFEST_FILENAME)
      if (isFile(directManifest)) {
        try {
          const manifest = readBrowserRuntimeManifest(directManifest)
          const entry = selectManifestEntry(manifest, platform, arch, platformKey)
          if (!entry) {
            failures.push({
              code: 'bundled-platform-missing',
              message: `${directManifest}: no entry for ${platformKey}`,
            })
          }
        } catch (error) {
          failures.push({
            code: 'bundled-invalid-manifest',
            message: `${directManifest}: ${error instanceof Error ? error.message : String(error)}`,
          })
        }
      }
    }
  }

  // 3. Download cache under <dataDir>/browser-runtime/<platform>/<version>/.
  const dataDirRaw = input.dataDir ?? env.RELAY_DATA_DIR ?? env.MATRIX_BROWSER_CACHE_DIR
  if (dataDirRaw && dataDirRaw.trim()) {
    const cacheRoot = path.join(path.resolve(dataDirRaw), 'browser-runtime', platformKey)
    const platformDirs = [cacheRoot]
    for (const dir of platformDirs) {
      for (const versionDir of listVersionDirs(dir)) {
        const outcome = resolveVersionDirectory(versionDir, {
          platform,
          arch,
          platformKey,
          source: 'cache',
          requireExecutableSha: true,
        })
        if ('resolution' in outcome) return outcome.resolution
        failures.push(outcome.failure)
      }
    }
  }

  const allowSystemFallback =
    input.allowSystemFallback === true || envFlag(env.MATRIX_BROWSER_ALLOW_SYSTEM_FALLBACK)

  // 4. Optimistic but explicit system browser fallback.
  if (allowSystemFallback) {
    const envWithoutOverride: NodeJS.ProcessEnv = { ...env }
    delete envWithoutOverride.MATRIX_BROWSER_EXECUTABLE
    const discovery = discoverBrowserExecutable({ env: envWithoutOverride, platform })
    if (discovery.available) {
      const managedFailure = failures.length > 0 ? failures.map((failure) => failure.code).join(', ') : null
      return {
        available: true,
        kind: 'system',
        executablePath: discovery.executable.path,
        version: env.MATRIX_BROWSER_VERSION?.trim() || inferVersionFromPath(discovery.executable.path),
        source: 'system',
        degraded: true,
        reason: managedFailure ? `managed-runtime-unavailable (${managedFailure})` : 'system-fallback',
        remediation:
          '外部浏览器降级模式已启用：正在使用本机 Edge/Chrome，而非应用管理的 Chromium。安装托管 Chromium 后可去除该提示。 External browser fallback is active; install the managed Chromium to remove this warning.',
        platform: platformKey,
        executableName: discovery.executable.name,
        manifest: null,
        managedFailure,
      }
    }
    failures.push({ code: 'system-browser-not-found', message: 'no installed Edge/Chrome/Chromium was found' })
  } else if (failures.length === 0) {
    failures.push({ code: 'runtime-not-installed', message: 'no managed Chromium directory or cache entry was found' })
  }

  const firstInvalid = failures.find((failure) => !failure.code.startsWith('bundled-platform-missing'))
  const reasonCode = !allowSystemFallback && firstInvalid ? firstInvalid.code.replace(/-[^-]*$/, '') : allowSystemFallback ? 'system-fallback-unavailable' : 'runtime-not-installed'
  return unavailableResolution(platformKey, allowSystemFallback ? 'no-runtime-or-system-browser' : reasonCode, failures, 'none')
}

/** Serializable runtime status for GET /studio/browser-runtime. */
export function browserRuntimeStatus(resolution: BrowserRuntimeResolution, checkedAt = new Date().toISOString()): BrowserRuntimeStatus {
  return {
    ...resolution,
    checkedAt,
    managed: resolution.kind === 'managed' || resolution.kind === 'download',
  }
}
