#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const backendEntry = path.join(root, 'backend', 'dist', 'server.js')
const frontendEntry = path.join(root, 'frontend', 'dist', 'index.html')
const skipBuild = process.env.RELAY_SKIP_BUILD === '1'
const forceBuild = process.env.RELAY_FORCE_BUILD === '1'

function walkMtime(target) {
  let stat
  try {
    stat = statSync(target)
  } catch {
    return 0
  }
  if (!stat.isDirectory()) return stat.mtimeMs
  let newest = stat.mtimeMs
  for (const entry of readdirSync(target, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'data') continue
    newest = Math.max(newest, walkMtime(path.join(target, entry.name)))
  }
  return newest
}

function newestMtime(targets) {
  return Math.max(0, ...targets.map(walkMtime))
}

function artifactMtime(target) {
  try {
    return statSync(target).mtimeMs
  } catch {
    return 0
  }
}

function runBuild(reason) {
  console.log(`[relay] ${reason} — building backend and frontend once…`)
  return new Promise((resolve, reject) => {
    const child = spawn('npm run build', {
      cwd: root,
      stdio: 'inherit',
      shell: true,
    })
    child.on('error', reject)
    child.on('exit', (code, signal) => {
      if (signal) reject(new Error(`build stopped by ${signal}`))
      else if (code === 0) resolve()
      else reject(new Error(`build exited with code ${code}`))
    })
  })
}

const backendSources = [
  path.join(root, 'backend', 'src'),
  path.join(root, 'backend', 'package.json'),
  path.join(root, 'backend', 'tsconfig.json'),
]
const frontendSources = [
  path.join(root, 'frontend', 'src'),
  path.join(root, 'frontend', 'public'),
  path.join(root, 'frontend', 'tsconfig.app.json'),
  path.join(root, 'frontend', 'tsconfig.node.json'),
  path.join(root, 'frontend', 'index.html'),
  path.join(root, 'frontend', 'vite.config.ts'),
  path.join(root, 'frontend', 'package.json'),
  path.join(root, 'frontend', 'tsconfig.json'),
]

const missing = []
if (!existsSync(backendEntry)) missing.push('backend/dist')
if (!existsSync(frontendEntry)) missing.push('frontend/dist')

const backendStale =
  existsSync(backendEntry) &&
  newestMtime(backendSources) > artifactMtime(backendEntry) + 1000
const frontendStale =
  existsSync(frontendEntry) &&
  newestMtime(frontendSources) > artifactMtime(frontendEntry) + 1000

const reasons = []
if (missing.length > 0) reasons.push(`missing ${missing.join(' and ')}`)
if (backendStale) reasons.push('backend sources changed')
if (frontendStale) reasons.push('frontend sources changed')
if (forceBuild) reasons.push('RELAY_FORCE_BUILD=1')

if (skipBuild) {
  if (!existsSync(backendEntry) || !existsSync(frontendEntry)) {
    console.error(
      '[relay] build artifacts are missing and RELAY_SKIP_BUILD=1 is set. Run `npm run build` first.',
    )
    process.exit(1)
  }
} else if (reasons.length > 0) {
  try {
    await runBuild(reasons.join(', '))
  } catch (error) {
    console.error(`[relay] build failed: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
}

const host = process.env.RELAY_HOST ?? '127.0.0.1'
const port = process.env.RELAY_PORT ?? '4080'
console.log(`[relay] UI + API on http://${host}:${port}/`)

const child = spawn(process.execPath, [path.join(root, 'backend', 'scripts', 'start-local.mjs')], {
  cwd: root,
  stdio: 'inherit',
  env: process.env,
})

let stopping = false
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    if (stopping) return
    stopping = true
    child.kill(signal)
  })
}

child.on('error', (error) => {
  console.error('[relay] failed to start the backend:', error)
  process.exit(1)
})
child.on('exit', (code, signal) => {
  if (signal) process.exit(0)
  process.exit(code ?? 0)
})
