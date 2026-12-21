#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tauriDir = path.join(root, 'src-tauri')
const resourcesDir = path.join(tauriDir, 'resources')
const outputRoot = path.join(root, 'artifacts', 'desktop')

function fail(message) {
  console.error(`[portable] ${message}`)
  process.exit(1)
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

function createZip(folderName, zipPath) {
  rmSync(zipPath, { force: true })
  const folderPath = path.join(outputRoot, folderName)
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

const stagingDir = path.join(outputRoot, folderName)
if (!stagingDir.startsWith(outputRoot + path.sep)) fail('unsafe staging directory')

rmSync(stagingDir, { recursive: true, force: true })
mkdirSync(stagingDir, { recursive: true })

const stagedExe = path.join(stagingDir, exeName)
cpSync(sourceExe, stagedExe)

const relayOut = path.join(stagingDir, 'relay')
mkdirSync(relayOut, { recursive: true })
for (const name of ['backend', 'frontend', 'node']) {
  cpSync(path.join(resourcesDir, name), path.join(relayOut, name), { recursive: true })
}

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
  '网络与限制',
  '- 仅监听本机 127.0.0.1:4080。若 4080 已有健康的 Matrix Relay/Agent，将复用该实例及其数据；被其它程序占用时会提示并退出。',
  '- 当前构建未做代码签名；Windows SmartScreen 可能提示，请核对来源和 SHA-256 后选择“更多信息 -> 仍要运行”。',
  '- 本版本不含自动更新；升级时退出应用，用新版目录替换旧版程序，并保留需要的数据。',
  '',
].join('\r\n')
writeFileSync(path.join(stagingDir, 'README.txt'), readme, 'utf8')

for (const relative of [
  exeName,
  'portable.json',
  'README.txt',
  'relay/backend/dist/server.js',
  'relay/backend/scripts/start-local.mjs',
  'relay/backend/node_modules',
  'relay/frontend/dist/index.html',
  'relay/node/node.exe',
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

mkdirSync(outputRoot, { recursive: true })
const zipPath = path.join(outputRoot, zipName)
const zipTool = createZip(folderName, zipPath)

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
  },
  payload: {
    files: relayStats.files,
    bytes: relayStats.bytes,
  },
  package: {
    files: packageStats.files,
    bytes: packageStats.bytes,
  },
}
writeFileSync(
  path.join(outputRoot, manifestName),
  `${JSON.stringify(manifest, null, 2)}\n`,
  'utf8',
)
writeFileSync(
  path.join(outputRoot, checksumName),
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
