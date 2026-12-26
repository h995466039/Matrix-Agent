#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  assertStagedCliResources,
  PORTABLE_CLI_DOC,
  PORTABLE_CLI_LAUNCHER,
  writeMatrixCmd,
} from './portable-cli-layout.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tauriDir = path.join(root, 'src-tauri')
const resourcesDir = path.join(tauriDir, 'resources')
const outputRoot = path.join(root, 'artifacts', 'desktop')
const runtimeEntries = ['data', 'logs', 'webview']
const channelPattern = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,62}[A-Za-z0-9])?$/
const reservedWindowsNames = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i

function fail(message) {
  console.error(`[portable] ${message}`)
  process.exit(1)
}

function lstatIfExists(target) {
  try {
    return lstatSync(target)
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null
    fail(`cannot inspect ${path.relative(root, target)}: ${error?.message || error}`)
  }
}

function assertNoLinksInOutputPath(directory) {
  const relative = path.relative(root, directory)
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    fail('unsafe output directory')
  }
  let current = root
  for (const segment of relative.split(path.sep)) {
    current = path.join(current, segment)
    const info = lstatIfExists(current)
    if (!info) break
    if (info.isSymbolicLink()) {
      fail(`refusing to use symlinked or junction output path: ${path.relative(root, current)}`)
    }
    if (!info.isDirectory()) {
      fail(`output path component is not a directory: ${path.relative(root, current)}`)
    }
  }
}

function resolveOutputDir() {
  const channel = process.env.MATRIX_PORTABLE_CHANNEL
  if (channel === undefined || channel === '') {
    return outputRoot
  }
  if (
    channel === '.' ||
    channel === '..' ||
    channel.includes('..') ||
    !channelPattern.test(channel) ||
    reservedWindowsNames.test(channel)
  ) {
    fail(
      'MATRIX_PORTABLE_CHANNEL must be a single safe directory name (letters, digits, ".", "_", "-"; no path separators or traversal)',
    )
  }
  const outputDir = path.resolve(outputRoot, channel)
  if (path.dirname(outputDir) !== path.resolve(outputRoot) || path.basename(outputDir) !== channel) {
    fail('MATRIX_PORTABLE_CHANNEL escapes the portable output root')
  }
  return outputDir
}

function assertSafeOutputFile(file, label) {
  const info = lstatIfExists(file)
  if (!info) return
  if (info.isSymbolicLink()) {
    fail(`refusing to write ${label} through a symlink or junction: ${path.relative(root, file)}`)
  }
  if (!info.isFile()) {
    fail(`${label} output path is not a regular file: ${path.relative(root, file)}`)
  }
}

function requireFile(file, label) {
  if (!existsSync(file) || !statSync(file).isFile()) {
    fail(`${label} is missing: ${path.relative(root, file)}. Run \`npm run desktop:portable\`.`)
  }
}

function requireDirectory(directory, label) {
  if (!existsSync(directory) || !statSync(directory).isDirectory()) {
    fail(`${label} is missing: ${path.relative(root, directory)}. Run \`npm run desktop:portable\`.`)
  }
}

function directoryStats(directory) {
  let bytes = 0
  let files = 0
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const entryPath = path.join(directory, entry.name)
    if (entry.isDirectory()) {
      const nested = directoryStats(entryPath)
      bytes += nested.bytes
      files += nested.files
    } else if (entry.isFile()) {
      bytes += statSync(entryPath).size
      files += 1
    }
  }
  return { bytes, files }
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(file)
    stream.on('error', reject)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

function powershellLiteral(value) {
  return `'${value.replaceAll("'", "''")}'`
}

function createZip(folderPath, zipPath) {
  assertSafeOutputFile(zipPath, 'archive')
  rmSync(zipPath, { force: true })
  const script = [
    "$ProgressPreference = 'SilentlyContinue';",
    "$ErrorActionPreference = 'Stop';",
    'Compress-Archive',
    `-LiteralPath ${powershellLiteral(folderPath)}`,
    `-DestinationPath ${powershellLiteral(zipPath)}`,
    '-CompressionLevel Optimal',
    '-Force',
  ].join(' ')
  const fallback = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', script],
    { encoding: 'utf8', windowsHide: true },
  )
  if (fallback.status !== 0 || !existsSync(zipPath)) {
    fail(
      `zip creation failed (${fallback.error?.message || fallback.stderr?.trim() || fallback.status})`,
    )
  }
  return 'Compress-Archive'
}

if (process.platform !== 'win32') {
  fail('portable packaging currently targets Windows only')
}

const configPath = path.join(tauriDir, 'tauri.conf.json')
requireFile(configPath, 'Tauri configuration')
const config = JSON.parse(readFileSync(configPath, 'utf8'))
const version = String(config.version || '').trim()
if (!version) fail('src-tauri/tauri.conf.json is missing a version')

const productName = String(config.productName || 'Matrix Agent')
const arch = process.arch === 'x64' ? 'x64' : process.arch
const folderName = `Matrix-Agent_${version}_${arch}-portable`
const exeName = 'Matrix Agent.exe'
const zipName = `${folderName}.zip`
const manifestName = `${folderName}.manifest.json`
const checksumName = `${folderName}.sha256`

const sourceExe = path.join(tauriDir, 'target', 'release', 'matrix-agent.exe')
requireFile(sourceExe, 'Release executable')
requireFile(path.join(resourcesDir, 'backend', 'dist', 'server.js'), 'Bundled backend')
requireFile(path.join(resourcesDir, 'backend', 'scripts', 'start-local.mjs'), 'Backend launcher')
requireFile(path.join(resourcesDir, 'backend', 'package.json'), 'Backend manifest')
requireDirectory(path.join(resourcesDir, 'backend', 'node_modules'), 'Backend production dependencies')
requireFile(path.join(resourcesDir, 'frontend', 'dist', 'index.html'), 'Bundled frontend')
requireFile(path.join(resourcesDir, 'node', 'node.exe'), 'Bundled Node runtime')
try {
  assertStagedCliResources(resourcesDir)
} catch (error) {
  fail(
    `${error instanceof Error ? error.message : String(error)}. Run \`npm run desktop:prepare\`.`,
  )
}

const outputDir = resolveOutputDir()
const stagingDir = path.join(outputDir, folderName)
assertNoLinksInOutputPath(outputDir)

const zipPath = path.join(outputDir, zipName)
const manifestPath = path.join(outputDir, manifestName)
const checksumPath = path.join(outputDir, checksumName)
assertSafeOutputFile(zipPath, 'archive')
assertSafeOutputFile(manifestPath, 'manifest')
assertSafeOutputFile(checksumPath, 'checksum')

const existingStaging = lstatIfExists(stagingDir)
if (existingStaging) {
  if (existingStaging.isSymbolicLink()) {
    fail(`refusing to delete symlinked or junction staging directory: ${path.relative(root, stagingDir)}`)
  }
  if (!existingStaging.isDirectory()) {
    fail(`staging path exists but is not a directory: ${path.relative(root, stagingDir)}`)
  }
  const runtimeData = runtimeEntries.filter((name) =>
    Boolean(lstatIfExists(path.join(stagingDir, name))),
  )
  if (runtimeData.length > 0) {
    fail(
      `refusing to delete staging directory containing runtime data (${runtimeData.join(', ')}): ${path.relative(root, stagingDir)}. Move the portable build or set MATRIX_PORTABLE_CHANNEL to a new single-segment directory name.`,
    )
  }
}

rmSync(stagingDir, { recursive: true, force: true })
mkdirSync(stagingDir, { recursive: true })

const stagedExe = path.join(stagingDir, exeName)
cpSync(sourceExe, stagedExe)

function findSignTool() {
  const explicit = process.env.SIGNTOOL_PATH?.trim()
  if (explicit) {
    if (!existsSync(explicit)) fail(`SIGNTOOL_PATH does not exist: ${explicit}`)
    return explicit
  }
  const probe = spawnSync('where.exe', ['signtool.exe'], { encoding: 'utf8', windowsHide: true })
  if (probe.status === 0) {
    const first = probe.stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean)
    if (first) return first
  }
  const kitsRoot = 'C:\\Program Files (x86)\\Windows Kits\\10\\bin'
  if (existsSync(kitsRoot)) {
    const versions = readdirSync(kitsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
      .reverse()
    for (const version of versions) {
      const candidate = path.join(kitsRoot, version, 'x64', 'signtool.exe')
      if (existsSync(candidate)) return candidate
    }
  }
  return null
}

/**
 * Optional Authenticode signing. Without MATRIX_SIGN_CERT_THUMBPRINT or
 * MATRIX_SIGN_PFX_PATH the build stays unsigned (and docs/README say so).
 */
function signStagedExecutable(file) {
  const thumbprint = process.env.MATRIX_SIGN_CERT_THUMBPRINT?.trim() || ''
  const pfxPath = process.env.MATRIX_SIGN_PFX_PATH?.trim() || ''
  if (!thumbprint && !pfxPath) return { signed: false, method: null, sha256: null }
  const signTool = findSignTool()
  if (!signTool) fail('Authenticode signing requested but signtool.exe was not found; set SIGNTOOL_PATH')
  const timestampUrl = process.env.MATRIX_SIGN_TIMESTAMP_URL?.trim() || 'http://timestamp.digicert.com'
  const args = ['sign', '/fd', 'SHA256', '/tr', timestampUrl, '/td', 'SHA256']
  if (pfxPath) {
    if (!existsSync(pfxPath)) fail(`MATRIX_SIGN_PFX_PATH does not exist: ${pfxPath}`)
    args.push('/f', pfxPath)
    const password = process.env.MATRIX_SIGN_PFX_PASSWORD ?? ''
    if (password) args.push('/p', password)
  } else {
    args.push('/sha1', thumbprint)
  }
  args.push(file)
  const result = spawnSync(signTool, args, { encoding: 'utf8', windowsHide: true })
  if (result.status !== 0) {
    fail(
      `Authenticode signing failed (${result.error?.message || result.stderr?.trim() || result.stdout?.trim() || result.status})`,
    )
  }
  return { signed: true, method: pfxPath ? 'pfx' : 'cert-store', sha256: null }
}

const signing = signStagedExecutable(stagedExe)
if (signing.signed) {
  console.log(`[portable] Authenticode signed ${exeName} (${signing.method})`)
} else {
  console.log('[portable] Authenticode signing skipped (no MATRIX_SIGN_CERT_THUMBPRINT/MATRIX_SIGN_PFX_PATH)')
}

const relayOut = path.join(stagingDir, 'relay')
mkdirSync(relayOut, { recursive: true })
for (const name of ['backend', 'frontend', 'node', 'cli']) {
  cpSync(path.join(resourcesDir, name), path.join(relayOut, name), { recursive: true })
}
// Optional bundled managed Chromium runtime (prepared under resources/chromium).
// This is additive: packages without a bundled runtime keep the explicit
// cache/download/system-fallback workflow, while bundled packages carry a
// verifiable runtime manifest entry (size + checksums).
const chromiumSource = path.join(resourcesDir, 'chromium')
let bundledChromium = null
if (existsSync(chromiumSource)) {
  const chromiumOut = path.join(relayOut, 'chromium')
  cpSync(chromiumSource, chromiumOut, { recursive: true })
  const runtimeEntries = []
  for (const platformDir of readdirSync(chromiumOut, { withFileTypes: true })) {
    if (!platformDir.isDirectory()) continue
    for (const versionDir of readdirSync(path.join(chromiumOut, platformDir.name), { withFileTypes: true })) {
      if (!versionDir.isDirectory()) continue
      const markerPath = path.join(chromiumOut, platformDir.name, versionDir.name, '.ready.json')
      if (!existsSync(markerPath)) {
        fail(`bundled Chromium runtime is missing .ready.json: ${path.relative(root, markerPath)}`)
      }
      let marker
      try {
        marker = JSON.parse(readFileSync(markerPath, 'utf8'))
      } catch (error) {
        fail(`invalid bundled Chromium marker ${path.relative(root, markerPath)}: ${error instanceof Error ? error.message : String(error)}`)
      }
      if (!marker || typeof marker.archiveSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(marker.archiveSha256)) {
        fail(`bundled Chromium marker has no verified archive sha256: ${path.relative(root, markerPath)}`)
      }
      runtimeEntries.push({
        platformDir: platformDir.name,
        version: versionDir.name,
        versionMarker: marker.version ?? versionDir.name,
        platform: marker.platform ?? platformDir.name,
        archiveSha256: marker.archiveSha256,
        executableSha256: marker.executableSha256 ?? null,
        executable: marker.executable ?? null,
        url: marker.url ?? null,
      })
    }
  }
  if (runtimeEntries.length === 0) {
    fail('resources/chromium exists but contains no platform/version runtime directories')
  }
  const chromiumStats = directoryStats(chromiumOut)
  bundledChromium = {
    files: chromiumStats.files,
    bytes: chromiumStats.bytes,
    runtimes: runtimeEntries,
  }
}
writeMatrixCmd(stagingDir)

const marker = {
  schemaVersion: 1,
  productName,
  version,
  platform: 'windows',
  arch,
  portable: true,
}
writeFileSync(path.join(stagingDir, 'portable.json'), `${JSON.stringify(marker, null, 2)}\n`, 'utf8')

const readme = [
  `${productName} ${version} 免安装版（Windows ${arch}）`,
  '',
  '运行',
  `- 将压缩包完整解压到可写目录（例如 D:\\Apps\\${productName}），然后双击 “${exeName}”。无需安装，也不需要系统预装 Node.js。`,
  '- 程序需要 WebView2 Runtime（Windows 11 自带；Windows 10 可安装 Evergreen Runtime）以及本机 Git。',
  '',
  '数据与日志',
  '- 首次启动后，本目录下的 data\\ 保存数据库、产物与任务数据，logs\\desktop-backend.log 保存后端日志，webview\\ 保存 WebView2 浏览器缓存。',
  '- Worktree 默认位于 %USERPROFILE%\\.relay-worktrees，可在应用设置中调整；它不在本目录内。',
  '- 退出应用后再移动或删除本目录。删除本目录可清理便携版数据、日志与浏览器缓存，但不会删除你的仓库或 Worktree 目录。',
  '- 也可通过环境变量 RELAY_DESKTOP_DATA_DIR / RELAY_DESKTOP_LOG_DIR / RELAY_DESKTOP_WEBVIEW_DIR 覆盖数据、日志与浏览器缓存位置。',
  '',
  '命令行 CLI（matrix）',
  '- 本目录提供 matrix.cmd 启动器：使用随包 relay\\node\\node.exe 运行 relay\\cli\\bin\\matrix.mjs 并转发全部参数，不需要系统 Node.js，也不会写入或修改全局 PATH。',
  '- 在解压目录打开终端运行 matrix --help（cmd.exe）或 .\\matrix.cmd --help（PowerShell）查看用法；matrix --version 查看版本；也可直接运行 relay\\node\\node.exe relay\\cli\\bin\\matrix.mjs --help。',
  '- 默认连接本机控制面 http://127.0.0.1:4080（请先启动本应用，或用 --base-url / 环境变量 MATRIX_API_BASE 指向其它地址）。',
  '- 鉴权使用 --token 或环境变量 MATRIX_API_TOKEN（其次 RELAY_AUTH_TOKEN）；Token 只随请求头发送，CLI 不会打印或保存，请勿写入共享脚本或日志。',
  `- 详细说明见 ${`relay/cli/${PORTABLE_CLI_DOC}`.replaceAll('/', '\\')}。`,
  '',
  '模型与外部引擎',
  '- 本安装包不内置任何模型、云端账号或额度，也不附带 OpenCode、PI、DSH 等外部 CLI/引擎。',
  '- 首次启动为干净的正式环境：不预置演示模型、演示回复或演示角色。默认内置真实 HTTP 模型 DeepSeek V4.1 Flash（Magpie）：本地 Magpie 代理 http://127.0.0.1:3425/v1、远端模型 opencode-go/deepseek-v4.1-flash，新会话自动选中，本机 Magpie 运行时可立即对话；也可在设置中编辑或改用其它 OpenAI 协议服务。',
  '- 接入/使用真实模型需自行准备并遵守相应账号、计费与数据边界：',
  '  · OpenCode Go：默认 HTTP 路由复用本机 Magpie 代理；也可另行安装 OpenCode v2 并完成本机登录（例如在终端登录 OpenCode Go），且 opencode CLI 位于 PATH 中供应用检测，此时可在会话中显式选择本机 CLI 版 DeepSeek V4.1 Flash。Matrix Studio 不读取、不验证登录状态或额度，实际可用性取决于你的安装、代理、登录与额度。',
  '  · PI / DSH 本地工程引擎：需分别另行安装对应本机引擎/CLI 并完成各自配置；本包不提供引擎、模型或凭据，缺少引擎时相关任务会失败并提示，不会伪造成功。',
  '  · HTTP 供应商：可在“设置 → 智能与模型 → 供应商”配置 OpenAI 兼容协议服务地址；本机无密钥回环服务可留空凭据引用，外部 HTTPS 密钥仅通过后端环境变量引用 env:MATRIX_STUDIO_KEY_<NAME> 与 MATRIX_STUDIO_URL_<NAME> 提供，页面不接收、不保存明文密钥。保存后按“测试连接 → 探测模型 → 导入所选”接入，并在新会话中显式选择真实模型。',
  '- 只有显式选择真实模型/引擎并发送后才会调用对应服务或消耗账号额度；模型能力、配额与计费由相应提供方决定。',
  '',
  '网络与限制',
  '- 仅监听本机 127.0.0.1:4080。同一解压目录和版本的 Matrix Agent 再次启动时，会还原并激活已运行的主窗口后正常退出，不会创建第二个后端或 WebView；不同目录或不同版本的副本互不复用窗口和数据。若 4080 已被其它程序或其它副本占用，会显示中文提示并正常退出，不会复用其数据。',
  signing.signed
    ? '- 当前构建已执行 Authenticode 签名（时间戳由发布环境配置）。请仅从可信来源获取本包，并在运行前向发布方核对 SHA-256；无法确认来源可信时请勿运行。'
    : '- 当前构建未做代码签名，Windows SmartScreen 可能提示。请仅从可信来源获取本包，并在运行前向发布方核对 SHA-256；无法确认来源可信时请勿运行。',
  '- 本版本不含自动更新；升级时退出应用，用新版目录替换旧版程序，并保留需要的数据。',
  '',
].join('\r\n')
writeFileSync(path.join(stagingDir, 'README.txt'), readme, 'utf8')

for (const relative of [
  exeName,
  'portable.json',
  'README.txt',
  PORTABLE_CLI_LAUNCHER,
  'relay/backend/dist/server.js',
  'relay/backend/scripts/start-local.mjs',
  'relay/backend/node_modules',
  'relay/frontend/dist/index.html',
  'relay/node/node.exe',
  'relay/cli/bin/matrix.mjs',
  'relay/cli/cli/main.mjs',
  'relay/cli/package.json',
  `relay/cli/${PORTABLE_CLI_DOC}`,
]) {
  if (!existsSync(path.join(stagingDir, relative))) {
    fail(`staged payload is incomplete: ${relative}`)
  }
}
for (const forbidden of ['data', 'logs']) {
  if (existsSync(path.join(stagingDir, forbidden))) {
    fail(`staged payload must not contain runtime ${forbidden}`)
  }
}

mkdirSync(outputDir, { recursive: true })
const zipTool = createZip(stagingDir, zipPath)

const exeStats = statSync(stagedExe)
const relayStats = directoryStats(path.join(stagingDir, 'relay'))
const packageStats = directoryStats(stagingDir)
const archiveStats = statSync(zipPath)
const archiveSha256 = await sha256File(zipPath)
const exeSha256 = await sha256File(stagedExe)

const manifest = {
  schemaVersion: 1,
  productName,
  version,
  target: `windows-${arch}`,
  mode: 'portable',
  generatedAt: new Date().toISOString(),
  folder: folderName,
  archive: {
    file: zipName,
    bytes: archiveStats.size,
    sha256: archiveSha256,
    zipTool,
  },
  executable: {
    file: exeName,
    bytes: exeStats.size,
    sha256: exeSha256,
    ...(signing.signed
      ? { authenticode: { signed: true, method: signing.method } }
      : { authenticode: { signed: false, method: null } }),
  },
  payload: {
    files: relayStats.files,
    bytes: relayStats.bytes,
    ...(bundledChromium
      ? {
          chromium: {
            bundled: true,
            files: bundledChromium.files,
            bytes: bundledChromium.bytes,
            runtimes: bundledChromium.runtimes,
          },
        }
      : { chromium: { bundled: false } }),
  },
  package: {
    files: packageStats.files,
    bytes: packageStats.bytes,
  },
}
writeFileSync(
  manifestPath,
  `${JSON.stringify(manifest, null, 2)}\n`,
  'utf8',
)
writeFileSync(
  checksumPath,
  `${archiveSha256}  ${zipName}\n`,
  'utf8',
)

const mib = (bytes) => `${(bytes / 1048576).toFixed(2)} MiB`
console.log(`[portable] packaged ${productName} ${version} (windows-${arch})`)
console.log(`[portable] folder: ${path.relative(root, stagingDir)} (${mib(packageStats.bytes)})`)
console.log(
  `[portable] archive: ${path.relative(root, zipPath)} (${mib(archiveStats.size)}, ${zipTool})`,
)
console.log(`[portable] exe: ${exeName} (${mib(exeStats.size)})`)
console.log(`[portable] payload: ${relayStats.files} files, ${mib(relayStats.bytes)}`)
console.log(`[portable] SHA-256: ${archiveSha256}`)
