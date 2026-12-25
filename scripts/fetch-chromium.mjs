#!/usr/bin/env node
/**
 * Download, verify (SHA-256 + size) and cache the pinned managed Chromium
 * runtime described by browser-runtime-manifest.json.
 *
 * Security: artifacts are always verified against the manifest checksum and
 * exact byte size before extraction; archives are extracted with a bounded,
 * path-traversal-safe ZIP reader (no shell, no external unzip). A failed
 * download/checksum leaves no runtime marker behind and never falls back to a
 * system browser.
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import zlib from 'node:zlib'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..')
const MANIFEST_PATH = path.join(REPO_ROOT, 'browser-runtime-manifest.json')
const DEFAULT_DATA_DIR = process.env.RELAY_DATA_DIR
  ? path.resolve(process.env.RELAY_DATA_DIR)
  : path.join(REPO_ROOT, 'backend', 'data')
const MAX_ARCHIVE_BYTES = 1024 * 1024 * 1024
const MAX_TOTAL_UNCOMPRESSED_BYTES = 3 * 1024 * 1024 * 1024

export function platformKeyFor(platform = process.platform, arch = process.arch) {
  if (platform === 'win32') return `win32-${arch === 'ia32' ? 'ia32' : arch === 'arm64' ? 'arm64' : 'x64'}`
  if (platform === 'darwin') return `darwin-${arch === 'arm64' ? 'arm64' : 'x64'}`
  return `${platform}-${arch === 'arm64' ? 'arm64' : arch === 'ia32' ? 'ia32' : 'x64'}`
}

function fail(message) {
  throw new Error(message)
}

export function validateManifestEntry(entry, expectedPlatform) {
  if (!entry || typeof entry !== 'object') fail('manifest entry must be an object')
  const version = typeof entry.version === 'string' ? entry.version.trim() : ''
  if (!version) fail('manifest entry requires version')
  const platform = typeof entry.platform === 'string' ? entry.platform.trim() : ''
  if (!platform) fail('manifest entry requires platform')
  if (expectedPlatform && platform !== expectedPlatform) {
    fail(`manifest platform ${platform} does not match requested platform ${expectedPlatform}`)
  }
  const urlRaw = typeof entry.url === 'string' ? entry.url.trim() : ''
  let parsed
  try {
    parsed = new URL(urlRaw)
  } catch {
    fail('manifest entry requires a valid url')
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') fail('manifest entry url must use http(s)')
  if (parsed.username || parsed.password) fail('manifest entry url must not embed credentials')
  const sha256 = typeof entry.sha256 === 'string' ? entry.sha256.trim().toLowerCase() : ''
  if (!/^[a-f0-9]{64}$/.test(sha256)) fail('manifest entry requires a 64-character hex sha256')
  const size = typeof entry.size === 'number' ? entry.size : Number(entry.size)
  if (!Number.isInteger(size) || size <= 0 || size > MAX_ARCHIVE_BYTES) {
    fail('manifest entry requires a positive integer size')
  }
  let executable
  if (entry.executable !== undefined) {
    if (typeof entry.executable !== 'string' || !entry.executable.trim()) fail('manifest executable must be a relative path')
    const normalized = entry.executable.trim().replace(/\\/g, '/')
    if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) fail('manifest executable must be relative')
    if (normalized.split('/').some((segment) => segment === '..' || segment === '.')) {
      fail('manifest executable must stay inside the runtime directory')
    }
    executable = normalized
  }
  return { version, platform, url: parsed.href, sha256, size, ...(executable ? { executable } : {}) }
}

export function readManifest(manifestPath = MANIFEST_PATH) {
  let raw
  try {
    raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  } catch (error) {
    fail(`unable to read manifest ${manifestPath}: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!raw || typeof raw !== 'object') fail('manifest must be a JSON object')
  if (raw.platforms && typeof raw.platforms === 'object' && !Array.isArray(raw.platforms)) {
    return { version: typeof raw.version === 'string' ? raw.version.trim() : '', platforms: raw.platforms }
  }
  if (raw.platform) {
    return { version: typeof raw.version === 'string' ? raw.version.trim() : '', platforms: { [raw.platform]: raw } }
  }
  fail('manifest requires a platforms map or a platform field')
}

export function selectManifestEntry(manifest, platformKey) {
  if (!manifest || !manifest.platforms) fail('manifest is missing platforms')
  const candidates = [platformKey]
  if (platformKey === 'win32-x64') candidates.push('win64', 'win32')
  if (platformKey === 'win32-ia32') candidates.push('win32')
  if (platformKey === 'darwin-x64') candidates.push('mac-x64')
  if (platformKey === 'darwin-arm64') candidates.push('mac-arm64')
  if (platformKey === 'linux-x64') candidates.push('linux64')
  for (const key of candidates) {
    if (manifest.platforms[key]) return validateManifestEntry(manifest.platforms[key], manifest.platforms[key].platform)
  }
  for (const entry of Object.values(manifest.platforms)) {
    if (entry && typeof entry === 'object' && entry.platform === platformKey) {
      return validateManifestEntry(entry, platformKey)
    }
  }
  fail(`manifest has no entry for platform ${platformKey}`)
}

export function sha256Buffer(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

export function sha256File(filePath) {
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
  return hash.digest('hex')
}

function decodeName(buffer) {
  return buffer.toString('utf8')
}

function assertSafeZipPath(name) {
  const normalized = name.replace(/\\/g, '/')
  if (!normalized || normalized.includes('\u0000')) fail('zip entry has an invalid name')
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) fail(`zip entry uses an absolute path: ${normalized}`)
  const segments = normalized.split('/').filter((segment) => segment.length > 0)
  if (segments.length === 0) fail('zip entry has an empty path')
  for (const segment of segments) {
    if (segment === '..' || segment === '.') fail(`zip entry escapes extraction root: ${normalized}`)
  }
  return segments.join(path.sep)
}

/**
 * Bounded, path-traversal-safe ZIP extraction using only Node built-ins.
 * Supports stored (0) and deflate (8) entries; rejects symlinks, encryption,
 * zip64, and oversized payloads.
 */
export function extractZipSafely(zipBuffer, destDir) {
  if (!Buffer.isBuffer(zipBuffer) || zipBuffer.length < 22) fail('archive is not a valid zip file')
  let eocd = -1
  const scanStart = Math.max(0, zipBuffer.length - 65_557)
  for (let offset = zipBuffer.length - 22; offset >= scanStart; offset -= 1) {
    if (zipBuffer.readUInt32LE(offset) === 0x06054b50) {
      eocd = offset
      break
    }
  }
  if (eocd < 0) fail('archive is missing the zip end-of-central-directory record')
  const totalEntries = zipBuffer.readUInt16LE(eocd + 10)
  const centralDirSize = zipBuffer.readUInt32LE(eocd + 12)
  const centralDirOffset = zipBuffer.readUInt32LE(eocd + 16)
  if (totalEntries === 0xffff || centralDirSize === 0xffffffff || centralDirOffset === 0xffffffff) {
    fail('zip64 archives are not supported')
  }
  if (centralDirOffset + centralDirSize > zipBuffer.length) fail('zip central directory is out of bounds')
  const root = path.resolve(destDir)
  fs.mkdirSync(root, { recursive: true })
  let totalUncompressed = 0
  let cursor = centralDirOffset
  for (let index = 0; index < totalEntries; index += 1) {
    if (cursor + 46 > zipBuffer.length || zipBuffer.readUInt32LE(cursor) !== 0x02014b50) {
      fail('zip central directory entry is invalid')
    }
    const flags = zipBuffer.readUInt16LE(cursor + 8)
    if ((flags & 0x1) !== 0) fail('encrypted zip entries are not supported')
    const method = zipBuffer.readUInt16LE(cursor + 10)
    const compressedSize = zipBuffer.readUInt32LE(cursor + 20)
    const uncompressedSize = zipBuffer.readUInt32LE(cursor + 24)
    const nameLength = zipBuffer.readUInt16LE(cursor + 28)
    const extraLength = zipBuffer.readUInt16LE(cursor + 30)
    const commentLength = zipBuffer.readUInt16LE(cursor + 32)
    const externalAttributes = zipBuffer.readUInt32LE(cursor + 38)
    const localHeaderOffset = zipBuffer.readUInt32LE(cursor + 42)
    if (cursor + 46 + nameLength > zipBuffer.length) fail('zip entry name is out of bounds')
    const rawName = decodeName(zipBuffer.subarray(cursor + 46, cursor + 46 + nameLength))
    cursor += 46 + nameLength + extraLength + commentLength
    const isDirectory = rawName.endsWith('/') || rawName.endsWith('\\')
    if (isDirectory) {
      const relative = assertSafeZipPath(rawName.replace(/[\\/]+$/, ''))
      fs.mkdirSync(path.join(root, relative), { recursive: true })
      continue
    }
    const mode = (externalAttributes >>> 16) & 0o170000
    if (mode === 0o120000) fail(`zip entry is a symbolic link: ${rawName}`)
    const relative = assertSafeZipPath(rawName)
    const target = path.resolve(root, relative)
    const relativeCheck = path.relative(root, target)
    if (!relativeCheck || relativeCheck.startsWith('..') || path.isAbsolute(relativeCheck)) {
      fail(`zip entry would escape extraction root: ${rawName}`)
    }
    if (uncompressedSize > MAX_ARCHIVE_BYTES) fail(`zip entry is too large: ${rawName}`)
    totalUncompressed += uncompressedSize
    if (totalUncompressed > MAX_TOTAL_UNCOMPRESSED_BYTES) fail('zip archive expands beyond the allowed limit')
    if (localHeaderOffset + 30 > zipBuffer.length || zipBuffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      fail('zip local file header is invalid')
    }
    const localNameLength = zipBuffer.readUInt16LE(localHeaderOffset + 26)
    const localExtraLength = zipBuffer.readUInt16LE(localHeaderOffset + 28)
    const dataStart = localHeaderOffset + 30 + localNameLength + localExtraLength
    if (dataStart + compressedSize > zipBuffer.length) fail('zip entry data is out of bounds')
    const compressed = zipBuffer.subarray(dataStart, dataStart + compressedSize)
    let data
    if (method === 0) {
      data = Buffer.from(compressed)
    } else if (method === 8) {
      data = zlib.inflateRawSync(compressed, { maxOutputLength: Math.max(uncompressedSize + 1, 1) })
    } else {
      fail(`unsupported zip compression method ${method} for ${rawName}`)
    }
    if (data.length !== uncompressedSize) fail(`zip entry size mismatch for ${rawName}`)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, data)
    const permissions = (externalAttributes >>> 16) & 0o777
    if (process.platform !== 'win32' && permissions !== 0) {
      try {
        fs.chmodSync(target, permissions)
      } catch {
        // best effort permission restoration
      }
    }
  }
}

function normalizeInstallPlatformKey(raw) {
  const key = String(raw ?? '').trim().toLowerCase()
  const aliases = {
    win64: 'win32-x64',
    'win32-x64': 'win32-x64',
    win32: 'win32-ia32',
    'win32-x86': 'win32-ia32',
    'win32-ia32': 'win32-ia32',
    linux64: 'linux-x64',
    'linux-x64': 'linux-x64',
    'linux-arm64': 'linux-arm64',
    mac: 'darwin-x64',
    'mac-x64': 'darwin-x64',
    'darwin-x64': 'darwin-x64',
    'mac-arm64': 'darwin-arm64',
    'darwin-arm64': 'darwin-arm64',
  }
  return aliases[key] ?? key
}

function executableCandidates(platform) {
  if (platform === 'win32') return ['chrome.exe', 'chromium.exe', 'chrome-headless-shell.exe']
  if (platform === 'darwin') {
    return ['Google Chrome for Testing', 'Chromium', 'chrome', 'chromium', 'chrome-headless-shell']
  }
  return ['chrome', 'chromium', 'chrome-headless-shell', 'google-chrome']
}

function findExecutable(rootDir, entry, platform) {
  const root = path.resolve(rootDir)
  if (entry.executable) {
    const explicit = path.resolve(root, entry.executable)
    if (!explicit.startsWith(root + path.sep) || !fs.existsSync(explicit) || !fs.statSync(explicit).isFile()) {
      fail(`extracted runtime is missing the manifest executable ${entry.executable}`)
    }
    return explicit
  }
  const names = new Set(executableCandidates(platform).map((name) => name.toLowerCase()))
  const queue = [{ dir: root, depth: 0 }]
  while (queue.length > 0) {
    const current = queue.shift()
    if (current.depth > 4) continue
    let entries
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
      } else if (dirent.isFile() && names.has(dirent.name.toLowerCase())) {
        return full
      }
    }
  }
  fail('extracted runtime archive did not contain a Chromium executable')
}

async function downloadAndVerify(entry, tempZipPath) {
  const response = await fetch(entry.url, { signal: AbortSignal.timeout(600_000) })
  if (!response.ok || !response.body) {
    fail(`download failed with HTTP ${response.status} for ${entry.url}`)
  }
  const declaredLength = Number(response.headers.get('content-length') ?? '0')
  if (declaredLength > 0 && declaredLength !== entry.size) {
    fail(`remote content-length ${declaredLength} does not match manifest size ${entry.size}`)
  }
  const hash = createHash('sha256')
  const fd = fs.openSync(tempZipPath, 'w')
  let bytes = 0
  try {
    for await (const chunk of response.body) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      bytes += buffer.length
      if (bytes > entry.size) fail(`download exceeds manifest size ${entry.size} bytes`)
      hash.update(buffer)
      fs.writeSync(fd, buffer)
    }
  } finally {
    fs.closeSync(fd)
  }
  if (bytes !== entry.size) fail(`downloaded size ${bytes} does not match manifest size ${entry.size}`)
  const digest = hash.digest('hex')
  if (digest !== entry.sha256) {
    fail(`sha256 mismatch: expected ${entry.sha256}, got ${digest}`)
  }
  return digest
}

function moveDirectoryRobust(sourceDir, targetDir) {
  let lastError = null
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      if (fs.existsSync(targetDir)) fs.rmSync(targetDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      fs.renameSync(sourceDir, targetDir)
      return
    } catch (error) {
      lastError = error
      // Windows can briefly hold directory handles after extraction (AV scanner / indexer).
      try {
        fs.rmSync(targetDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
      } catch {
        // ignore cleanup race
      }
      const waitUntil = Date.now() + 150 * (attempt + 1)
      while (Date.now() < waitUntil) {
        // brief synchronous backoff without adding dependencies
      }
    }
  }
  try {
    fs.cpSync(sourceDir, targetDir, { recursive: true, force: true })
    fs.rmSync(sourceDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    return
  } catch (copyError) {
    throw lastError ?? copyError
  }
}

function writeReadyMarkers(targetDir, entry, executableRelative, executableSha256, markerPlatform = entry.platform) {
  const payload = {
    version: entry.version,
    platform: markerPlatform,
    url: entry.url,
    sha256: entry.sha256,
    size: entry.size,
    executable: executableRelative.split(path.sep).join('/'),
    archiveSha256: entry.sha256,
    executableSha256,
  }
  const text = `${JSON.stringify(payload, null, 2)}\n`
  fs.writeFileSync(path.join(targetDir, '.ready.json'), text, 'utf8')
  fs.writeFileSync(path.join(targetDir, 'manifest.json'), text, 'utf8')
}

export async function installFromManifest(options) {
  const {
    manifestPath = MANIFEST_PATH,
    platformKey = platformKeyFor(),
    dataDir = DEFAULT_DATA_DIR,
    resourcesDir = null,
    force = false,
    dryRun = false,
    archivePath = null,
    mirrorBase = null,
    log = (message) => process.stdout.write(`${message}\n`),
  } = options ?? {}
  const manifest = readManifest(manifestPath)
  const entry = selectManifestEntry(manifest, platformKey)
  const installPlatformKey = normalizeInstallPlatformKey(platformKey)
  const targetRoot = resourcesDir
    ? path.join(path.resolve(resourcesDir), 'chromium', installPlatformKey)
    : path.join(path.resolve(dataDir), 'browser-runtime', installPlatformKey)
  const targetDir = path.join(targetRoot, entry.version)
  const placeholderChecksum = /^0+$/.test(entry.sha256)
  log(`[chromium] platform=${entry.platform} version=${entry.version}`)
  log(`[chromium] url=${entry.url}`)
  log(`[chromium] target=${targetDir}`)
  if (dryRun) {
    if (placeholderChecksum) {
      log('[chromium] warning: manifest sha256 is a placeholder; dry-run only (refresh it from a verified artifact before downloading)')
    }
    log(`[chromium] dry-run: sha256=${entry.sha256} size=${entry.size}`)
    return { entry, targetDir, dryRun: true }
  }
  if (placeholderChecksum) {
    fail('manifest entry sha256 is a placeholder; refresh it from a verified artifact before downloading')
  }
  if (!force && fs.existsSync(targetDir)) {
    try {
      const marker = JSON.parse(fs.readFileSync(path.join(targetDir, '.ready.json'), 'utf8'))
      if (marker && marker.archiveSha256 === entry.sha256 && typeof marker.executable === 'string') {
        const executablePath = path.join(targetDir, marker.executable)
        if (fs.existsSync(executablePath) && sha256File(executablePath) === marker.executableSha256) {
          log('[chromium] already installed and verified')
          return { entry, targetDir, alreadyInstalled: true }
        }
      }
    } catch {
      // invalid marker -> reinstall
    }
  }
  const parent = path.dirname(targetDir)
  fs.mkdirSync(parent, { recursive: true })
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`
  const tempZip = path.join(parent, `.download-${token}.zip`)
  const tempExtract = path.join(parent, `.extract-${token}`)
  const staging = path.join(parent, `.stage-${token}`)
  try {
    if (archivePath) {
      const sourceArchive = path.resolve(archivePath)
      if (!fs.existsSync(sourceArchive) || !fs.statSync(sourceArchive).isFile()) {
        fail(`archive not found: ${sourceArchive}`)
      }
      const archiveSize = fs.statSync(sourceArchive).size
      if (archiveSize !== entry.size) {
        fail(`archive size ${archiveSize} does not match manifest size ${entry.size}`)
      }
      const archiveHash = sha256File(sourceArchive)
      if (archiveHash !== entry.sha256) {
        fail(`archive sha256 mismatch: expected ${entry.sha256}, got ${archiveHash}`)
      }
      fs.copyFileSync(sourceArchive, tempZip)
      log('[chromium] local archive checksum and size verified; extracting...')
    } else {
      let downloadEntry = entry
      if (mirrorBase && typeof mirrorBase === 'string' && mirrorBase.trim()) {
        const officialPrefix = 'https://storage.googleapis.com/chrome-for-testing-public/'
        if (entry.url.startsWith(officialPrefix)) {
          const base = mirrorBase.trim().replace(/\/+$/, '')
          downloadEntry = {
            ...entry,
            url: `${base}/${entry.url.slice(officialPrefix.length)}`,
          }
          log(`[chromium] mirror=${downloadEntry.url}`)
        }
      }
      log('[chromium] downloading...')
      await downloadAndVerify(downloadEntry, tempZip)
      log('[chromium] checksum and size verified; extracting...')
    }
    const zipBuffer = fs.readFileSync(tempZip)
    extractZipSafely(zipBuffer, tempExtract)
    const executablePath = findExecutable(tempExtract, entry, entry.platform.split('-')[0])
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(executablePath, 0o755)
      } catch {
        // best effort
      }
    }
    const executableSha256 = sha256File(executablePath)
    const executableRelative = path.relative(tempExtract, executablePath)
    writeReadyMarkers(tempExtract, entry, executableRelative, executableSha256, installPlatformKey)
    if (fs.existsSync(targetDir)) fs.rmSync(targetDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    moveDirectoryRobust(tempExtract, targetDir)
    log(`[chromium] installed executable=${executableRelative.split(path.sep).join('/')} sha256=${executableSha256}`)
    return { entry, targetDir, executableRelative, executableSha256 }
  } finally {
    try {
      fs.rmSync(tempZip, { force: true })
    } catch {
      // ignore cleanup
    }
    try {
      fs.rmSync(tempExtract, { recursive: true, force: true })
    } catch {
      // ignore cleanup
    }
    try {
      fs.rmSync(staging, { recursive: true, force: true })
    } catch {
      // ignore cleanup
    }
  }
}

function parseArgs(argv) {
  const options = {}
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') {
      options.help = true
      continue
    }
    if (arg === '--force') {
      options.force = true
      continue
    }
    if (arg === '--dry-run') {
      options.dryRun = true
      continue
    }
    const valueFlags = {
      '--manifest': 'manifestPath',
      '--platform': 'platformKey',
      '--data-dir': 'dataDir',
      '--bundled': 'resourcesDir',
      '--resources-dir': 'resourcesDir',
      '--archive': 'archivePath',
      '--mirror': 'mirrorBase',
    }
    if (valueFlags[arg]) {
      const value = argv[index + 1]
      if (!value || value.startsWith('--')) fail(`${arg} requires a value`)
      options[valueFlags[arg]] = value
      index += 1
      continue
    }
    fail(`unknown option: ${arg}`)
  }
  return options
}

function helpText() {
  return [
    'Usage: node scripts/fetch-chromium.mjs [options]',
    '',
    'Downloads, checks SHA-256/size and caches the pinned managed Chromium runtime.',
    '',
    'Options:',
    '  --manifest <path>      Manifest file (default: browser-runtime-manifest.json)',
    '  --platform <key>       Platform key (default: current host, e.g. win32-x64)',
    '  --data-dir <dir>       Data dir for cache layout <dataDir>/browser-runtime/<platform>/<version>',
    '  --bundled <dir>        Install bundled layout <dir>/chromium/<platform>/<version>',
    '  --archive <zip>        Install from an already downloaded local archive (size/sha256 still verified)',
    '  --mirror <base>        Rewrite official storage.googleapis.com download URLs to a mirror base (checksum still verified)',
    '  --dry-run              Validate manifest entry and print target without downloading',
    '  --force                Reinstall even if a verified runtime already exists',
    '  --help                 Show this help',
    '',
    'The manifest sha256 must be updated from a verified artifact before real downloads; placeholder checksums fail closed.',
  ].join('\n')
}

async function main() {
  try {
    const options = parseArgs(process.argv.slice(2))
    if (options.help) {
      process.stdout.write(`${helpText()}\n`)
      return
    }
    await installFromManifest(options)
  } catch (error) {
    process.stderr.write(`[chromium] error: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await main()
}
