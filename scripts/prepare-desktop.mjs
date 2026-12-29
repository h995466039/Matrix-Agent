#!/usr/bin/env node
// Stages the existing Node backend, built React console and a Node runtime for
// the Tauri bundle. Development runs read straight from the repository, so
// this script only matters for `npm run desktop:build`.
import { execSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { stageCliResources } from './portable-cli-layout.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tauriDir = path.join(root, 'src-tauri')
const resourcesDir = path.join(tauriDir, 'resources')
const backendDir = path.join(root, 'backend')
const frontendDir = path.join(root, 'frontend')
const force = process.argv.includes('--force')

function fail(message) {
  console.error(`[desktop] ${message}`)
  process.exit(1)
}

if (!existsSync(path.join(backendDir, 'dist', 'server.js'))) {
  fail('backend/dist is missing. Run `npm run build` first.')
}
if (!existsSync(path.join(frontendDir, 'dist', 'index.html'))) {
  fail('frontend/dist is missing. Run `npm run build` first.')
}

const backendOut = path.join(resourcesDir, 'backend')
const frontendOut = path.join(resourcesDir, 'frontend')
const nodeOut = path.join(resourcesDir, 'node')

// Built JS changes on every build: always refresh the small dist trees.
rmSync(path.join(backendOut, 'dist'), { recursive: true, force: true })
mkdirSync(path.join(backendOut, 'dist'), { recursive: true })
cpSync(path.join(backendDir, 'dist'), path.join(backendOut, 'dist'), { recursive: true })
cpSync(path.join(backendDir, 'package.json'), path.join(backendOut, 'package.json'))
cpSync(
  path.join(backendDir, 'scripts', 'start-local.mjs'),
  path.join(backendOut, 'scripts', 'start-local.mjs'),
)

rmSync(frontendOut, { recursive: true, force: true })
mkdirSync(frontendOut, { recursive: true })
cpSync(path.join(frontendDir, 'dist'), path.join(frontendOut, 'dist'), { recursive: true })

// Stage the standalone matrix CLI (zero runtime dependencies) with its
// generated manifest and documentation. The staged tree runs with the bundled
// Node runtime and does not rely on repository node_modules or package.json.
try {
  stageCliResources({ root, resourcesDir })
} catch (error) {
  fail(error instanceof Error ? error.message : String(error))
}

// Production dependencies only. `npm ls --omit=dev` lists the hoisted paths,
// which keeps TypeScript/tsx/esbuild (40+ MB of dev tooling) out of the app.
// Always rebuild this tree from the current lockfile state: reusing an older
// staged node_modules silently drops newly added native/runtime dependencies.
const modulesOut = path.join(backendOut, 'node_modules')
{
  rmSync(modulesOut, { recursive: true, force: true })
  mkdirSync(modulesOut, { recursive: true })
  const listed = new Set()
  try {
    const stdout = execSync('npm ls --omit=dev --parseable --all', {
      cwd: backendDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    for (const line of stdout.split(/\r?\n/)) {
      const absolute = line.trim()
      if (!absolute) continue
      const relative = path.relative(backendDir, absolute)
      if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) continue
      if (!relative.split(path.sep).includes('node_modules')) continue
      listed.add(relative)
    }
  } catch (error) {
    const stdout = typeof error?.stdout === 'string' ? error.stdout : ''
    for (const line of stdout.split(/\r?\n/)) {
      const absolute = line.trim()
      if (!absolute) continue
      const relative = path.relative(backendDir, absolute)
      if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) continue
      if (!relative.split(path.sep).includes('node_modules')) continue
      listed.add(relative)
    }
  }
  if (listed.size === 0) {
    console.warn('[desktop] npm ls produced no production dependency list; copying backend/node_modules')
    rmSync(modulesOut, { recursive: true, force: true })
    cpSync(path.join(backendDir, 'node_modules'), modulesOut, { recursive: true })
  } else {
    // Copy shallower package trees first; nested node_modules come along with
    // their parent package and do not need a second copy.
    const ordered = [...listed].sort((a, b) => a.length - b.length)
    const copied = []
    for (const relative of ordered) {
      if (copied.some((parent) => relative === parent || relative.startsWith(parent + path.sep))) continue
      const source = path.join(backendDir, relative)
      if (!existsSync(source)) continue
      const destination = path.join(backendOut, relative)
      mkdirSync(path.dirname(destination), { recursive: true })
      cpSync(source, destination, { recursive: true })
      copied.push(relative)
    }
  }
}

// Bundle a Node runtime so the installed desktop app does not depend on a
// machine-wide Node installation.
mkdirSync(nodeOut, { recursive: true })
const nodeSource = process.env.RELAY_NODE_BIN || process.execPath
const nodeName = process.platform === 'win32' ? 'node.exe' : 'node'
const nodeDestination = path.join(nodeOut, nodeName)
const needsNode =
  force ||
  !existsSync(nodeDestination) ||
  statSync(nodeDestination).size !== statSync(nodeSource).size
if (needsNode) {
  copyFileSync(nodeSource, nodeDestination)
}
if (process.platform !== 'win32') {
  chmodSync(nodeDestination, 0o755)
}

function sizeOf(target) {
  let total = 0
  for (const entry of readdirSync(target, { withFileTypes: true })) {
    const full = path.join(target, entry.name)
    total += entry.isDirectory() ? sizeOf(full) : statSync(full).size
  }
  return total
}

console.log(`[desktop] staged resources in ${path.relative(root, resourcesDir)} (${(sizeOf(resourcesDir) / 1048576).toFixed(1)} MB)`)
