import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { createRelayApp, type RelayAppInstance } from '../src/app.js'
import type { RuntimeEnvironment } from '../src/env.js'

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url))
const FIXTURES_DIR = path.join(THIS_DIR, 'fixtures')

export function fixtureCommand(name: 'fake-pi' | 'fake-dsh' | 'fake-opencode'): string {
  const scriptPath = path.join(FIXTURES_DIR, `${name}.mjs`)
  if (process.platform === 'win32') {
    const cmdPath = path.join(FIXTURES_DIR, `${name}.cmd`)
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
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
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
