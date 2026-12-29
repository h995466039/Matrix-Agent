import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import type { SpawnOptions } from 'node:child_process'
import {
  STUDIO_DAEMON_ENV,
  STUDIO_DAEMON_PORT_ENV,
  StudioAutomationDaemonController,
} from '../src/studio/automation-daemon.js'
import { createTestApp, makeTempDir } from './helper.js'

function makeControllerOptions(root: string) {
  const dataDir = path.join(root, 'data')
  const logsDir = path.join(root, 'logs')
  const backendRoot = path.join(root, 'backend')
  fs.mkdirSync(path.join(backendRoot, 'src'), { recursive: true })
  fs.writeFileSync(path.join(backendRoot, 'src', 'server.ts'), '// fixture entry\n', 'utf8')
  return {
    env: {
      backendRoot,
      dataDir,
      databasePath: path.join(dataDir, 'relay.db'),
      logsDir,
      worktreesRoot: path.join(dataDir, 'worktrees'),
      artifactsDir: path.join(dataDir, 'artifacts'),
      tempDir: path.join(dataDir, 'tmp'),
      webDir: path.join(root, 'web'),
      authToken: 'daemon-test-token',
    },
    stateFile: path.join(dataDir, 'studio-automation-daemon.json'),
  }
}

test('automation daemon controller starts a detached headless backend, reports status and stops it', async (context) => {
  const root = makeTempDir('relay-daemon-controller-')
  const options = makeControllerOptions(root)
  const alive = new Set<number>()
  const spawns: Array<{ command: string; args: string[]; options: SpawnOptions }> = []
  const killed: Array<{ pid: number; signal: NodeJS.Signals }> = []
  const previousPort = process.env[STUDIO_DAEMON_PORT_ENV]
  process.env[STUDIO_DAEMON_PORT_ENV] = '4191'
  context.after(() => {
    if (previousPort === undefined) delete process.env[STUDIO_DAEMON_PORT_ENV]
    else process.env[STUDIO_DAEMON_PORT_ENV] = previousPort
  })
  const controller = new StudioAutomationDaemonController({
    env: options.env,
    spawnProcess(command, args, spawnOptions) {
      spawns.push({ command, args, options: spawnOptions })
      alive.add(4242)
      return {
        pid: 4242,
        unref() {},
        once() {},
      }
    },
    isAlive: (pid) => alive.has(pid),
    killProcess: (pid, signal) => {
      killed.push({ pid, signal })
      if (signal === 'SIGTERM' || signal === 'SIGKILL') alive.delete(pid)
    },
    healthCheck: async (port) => port === 4191 && alive.has(4242),
    startupWaitMs: 500,
    pollIntervalMs: 10,
  })

  const initial = controller.status(true)
  assert.equal(initial.running, false)
  assert.equal(initial.enabled, true)
  assert.equal(initial.pid, null)
  assert.equal(initial.isDaemonProcess, false)

  const started = await controller.start(true)
  assert.equal(started.running, true)
  assert.equal(started.pid, 4242)
  assert.equal(started.port, 4191)
  assert.ok(started.startedAt)
  assert.equal(spawns.length, 1)
  assert.deepEqual(spawns[0]!.args, ['--import', 'tsx', path.join(options.env.backendRoot, 'src', 'server.ts')])
  assert.equal(spawns[0]!.options.detached, true)
  const childEnv = spawns[0]!.options.env as NodeJS.ProcessEnv
  assert.equal(childEnv[STUDIO_DAEMON_ENV], '1')
  assert.equal(childEnv[STUDIO_DAEMON_PORT_ENV], '4191')
  assert.equal(childEnv.RELAY_PORT, '4191')
  assert.equal(childEnv.RELAY_HOST, '127.0.0.1')
  assert.equal(childEnv.RELAY_DATA_DIR, options.env.dataDir)
  assert.equal(childEnv.RELAY_DB_PATH, options.env.databasePath)
  assert.equal(childEnv.RELAY_WORKTREES_ROOT, options.env.worktreesRoot)
  assert.equal(childEnv.RELAY_AUTH_TOKEN, 'daemon-test-token')
  assert.ok(fs.existsSync(options.stateFile))

  // Starting again reuses the live process instead of spawning a second copy.
  const again = await controller.start(true)
  assert.equal(again.running, true)
  assert.equal(spawns.length, 1)

  const stopped = await controller.stop(false)
  assert.equal(stopped.running, false)
  assert.equal(stopped.pid, null)
  assert.equal(stopped.enabled, false)
  assert.deepEqual(killed, [{ pid: 4242, signal: 'SIGTERM' }])
  assert.equal(fs.existsSync(options.stateFile), false)

  // Stale state files are cleaned and never reported as running.
  fs.mkdirSync(options.env.dataDir, { recursive: true })
  fs.writeFileSync(
    options.stateFile,
    JSON.stringify({ pid: 9999, port: 4191, startedAt: new Date().toISOString() }),
    'utf8',
  )
  const stale = controller.status(false)
  assert.equal(stale.running, false)
  assert.equal(fs.existsSync(options.stateFile), false)
})

test('automation daemon controller reports failures and never spawns from inside the daemon process', async (context) => {
  const root = makeTempDir('relay-daemon-failure-')
  const options = makeControllerOptions(root)
  let spawnCount = 0
  const controller = new StudioAutomationDaemonController({
    env: options.env,
    spawnProcess() {
      spawnCount += 1
      return { pid: 5151, unref() {}, once() {} }
    },
    isAlive: () => true,
    killProcess: () => {},
    healthCheck: async () => false,
    startupWaitMs: 40,
    pollIntervalMs: 10,
  })
  const failed = await controller.start(true)
  assert.equal(failed.running, false)
  assert.equal(failed.pid, null)
  assert.match(String(failed.lastError), /就绪|状态文件/)
  assert.equal(spawnCount, 1)
  assert.equal(fs.existsSync(options.stateFile), false)

  const previousPort = process.env[STUDIO_DAEMON_PORT_ENV]
  process.env[STUDIO_DAEMON_PORT_ENV] = '4192'
  const previousDaemon = process.env[STUDIO_DAEMON_ENV]
  process.env[STUDIO_DAEMON_ENV] = '1'
  context.after(() => {
    if (previousPort === undefined) delete process.env[STUDIO_DAEMON_PORT_ENV]
    else process.env[STUDIO_DAEMON_PORT_ENV] = previousPort
    if (previousDaemon === undefined) delete process.env[STUDIO_DAEMON_ENV]
    else process.env[STUDIO_DAEMON_ENV] = previousDaemon
  })
  const inside = await controller.start(true)
  assert.equal(inside.isDaemonProcess, true)
  assert.equal(inside.running, false)
  assert.equal(spawnCount, 1, 'daemon process must never recursively spawn another daemon')
  assert.equal((await controller.stop(false)).isDaemonProcess, true)
})

test('automation runtime endpoint persists the resident daemon toggle', async (context) => {
  const root = makeTempDir('relay-daemon-toggle-')
  const previousDaemon = process.env[STUDIO_DAEMON_ENV]
  // Pretend to be the daemon process so the route never spawns a real backend
  // during tests; the persisted setting and response shape are still exercised.
  process.env[STUDIO_DAEMON_ENV] = '1'
  context.after(() => {
    if (previousDaemon === undefined) delete process.env[STUDIO_DAEMON_ENV]
    else process.env[STUDIO_DAEMON_ENV] = previousDaemon
  })
  const instance = await createTestApp(root)
  context.after(instance.close)
  const patchResponse = await instance.app.inject({
    method: 'PATCH',
    url: '/api/v1/studio/automations/runtime',
    headers: { 'idempotency-key': 'daemon-toggle-1' },
    payload: { residentDaemonEnabled: true },
  })
  assert.equal(patchResponse.statusCode, 200, patchResponse.body)
  const runtime = patchResponse.json().data.runtime
  assert.equal(runtime.residentDaemon.enabled, true)
  assert.equal(runtime.residentDaemon.isDaemonProcess, true)
  assert.equal(runtime.residentDaemon.running, false)
  const service = (
    instance.app as unknown as {
      studioWorkflowService: { residentDaemonSetting(): boolean }
    }
  ).studioWorkflowService
  assert.equal(service.residentDaemonSetting(), true)

  const disableResponse = await instance.app.inject({
    method: 'PATCH',
    url: '/api/v1/studio/automations/runtime',
    headers: { 'idempotency-key': 'daemon-toggle-2' },
    payload: { residentDaemonEnabled: false, scheduleEnabled: false },
  })
  assert.equal(disableResponse.statusCode, 200, disableResponse.body)
  const disabled = disableResponse.json().data.runtime
  assert.equal(disabled.residentDaemon.enabled, false)
  assert.equal(disabled.scheduleEnabled, false)
  assert.equal(service.residentDaemonSetting(), false)
})
