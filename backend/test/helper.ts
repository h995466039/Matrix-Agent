import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { after } from 'node:test'
import { createRelayApp, type RelayAppInstance } from '../src/app.js'
import type { RuntimeEnvironment } from '../src/env.js'

// Existing deterministic suites exercise the opt-in demo/fixture catalog.
// Production installs leave RELAY_STUDIO_DEMO_CATALOG unset (clean catalog).
if (process.env.RELAY_STUDIO_DEMO_CATALOG === undefined) {
  process.env.RELAY_STUDIO_DEMO_CATALOG = '1'
}

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url))
const FIXTURES_DIR = path.join(THIS_DIR, 'fixtures')
const testRoots = new Set<string>()
let wrapperRoot: string | undefined

// Dispose only mkdtemp directories created by this test worker. Old directories
// or directories supplied by callers are never discovered or swept by prefix.
if (process.env.NODE_TEST_CONTEXT) {
  after(() => {
    const parent = fs.realpathSync.native(os.tmpdir())
    for (const root of testRoots) {
      if (!fs.existsSync(root)) continue
      if (path.dirname(root) !== parent || fs.realpathSync.native(root) !== root ||
          !path.basename(root).startsWith('relay-') || fs.lstatSync(root).isSymbolicLink()) {
        throw new Error(`Unexpected test scratch path: ${root}`)
      }
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 })
    }
  })
}

export function fixtureCommand(name: 'fake-pi' | 'fake-dsh' | 'fake-opencode' | 'case-pi'): string {
  const scriptPath = path.join(FIXTURES_DIR, `${name}.mjs`)
  if (process.platform === 'win32') {
    wrapperRoot ??= makeTempDir('relay-test-cli-')
    const cmdPath = path.join(wrapperRoot, `${name}.cmd`)
    const content = `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`
    if (!fs.existsSync(cmdPath) || fs.readFileSync(cmdPath, 'utf8') !== content) {
      fs.writeFileSync(cmdPath, content, 'utf8')
    }
    return cmdPath
  }
  fs.chmodSync(scriptPath, 0o755)
  return scriptPath
}

export function makeTempDir(prefix = 'relay-test-'): string {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
  if (process.env.NODE_TEST_CONTEXT) testRoots.add(root)
  return root
}

export function createTempGitRepo(rootDir: string, name = 'sample-repo'): string {
  const repoDir = path.join(rootDir, name)
  fs.mkdirSync(repoDir, { recursive: true })
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'pipe' })
  execFileSync('git', ['config', 'user.email', 'relay-test@example.com'], { cwd: repoDir, stdio: 'pipe' })
  execFileSync('git', ['config', 'user.name', 'Relay Test'], { cwd: repoDir, stdio: 'pipe' })
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Sample Repo\n', 'utf8')
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'pipe' })
  execFileSync('git', ['commit', '-m', 'chore: initial commit'], { cwd: repoDir, stdio: 'pipe' })
  return fs.realpathSync.native(repoDir)
}

export async function createTestApp(
  rootDir: string,
  overrides: Partial<RuntimeEnvironment> = {},
): Promise<RelayAppInstance> {
  const dataDir = path.join(rootDir, 'data')
  return createRelayApp({
    // Never allow a developer's RELAY_DB_PATH or CLI overrides into a test.
    env: {},
    dataDir,
    host: '127.0.0.1',
    port: 0,
    probeOnStart: false,
    probeIntervalSec: 0,
    probeTimeoutMs: 5_000,
    coordinatorEnabled: false,
    logger: false,
    commandOverrides: {
      PI: fixtureCommand('fake-pi'),
      DSH: fixtureCommand('fake-dsh'),
      OPENCODE: fixtureCommand('fake-opencode'),
    },
    ...overrides,
  })
}

export async function waitForRunState(
  app: RelayAppInstance['app'],
  runId: string,
  targetStates: string[],
  timeoutMs = 15_000,
): Promise<any> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const res = await app.inject({ method: 'GET', url: `/api/v1/runs/${runId}` })
    const body = res.json()
    if (res.statusCode === 200 && targetStates.includes(body.data.run.state)) {
      return body.data.run
    }
    await new Promise((resolve) => setTimeout(resolve, 60))
  }
  const latest = await app.inject({ method: 'GET', url: `/api/v1/runs/${runId}` })
  throw new Error(
    `Timed out waiting for run ${runId} to enter [${targetStates.join(', ')}]; latest=${latest.body}`,
  )
}
