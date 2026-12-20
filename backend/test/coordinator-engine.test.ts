import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { after, before, type TestContext } from 'node:test'
import { defaultCoordinator } from '../src/coordinator-defaults.js'
import { CoordinatorBusyError, CoordinatorEngine } from '../src/coordinator-runtime/engine.js'
import { createTempGitRepo, createTestApp, makeTempDir } from './helper.js'

const home = makeTempDir('relay-pm-home-')
const isolated = {
  PI_CODING_AGENT_DIR: home,
  DSH_HOME: home,
  OPENCODE_CONFIG: path.join(home, 'opencode.json'),
  RELAY_AUTH_TOKEN: 'test-control-value',
  MCP_FAKE_PATH: home,
  INIT_CWD: home,
}
const previous = Object.keys(isolated).map(key => [key, process.env[key]] as const)
before(() => Object.assign(process.env, isolated))
after(() => {
  for (const [key, value] of previous) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

async function setup(context: TestContext) {
  const root = makeTempDir('relay-pm-run-')
  const fixture = path.join(root, 'fake-coordinator.mjs')
  fs.copyFileSync(path.join(import.meta.dirname, 'fixtures', 'fake-coordinator.mjs'), fixture)
  let command = fixture
  if (process.platform === 'win32') {
    command = path.join(root, 'fake-coordinator.cmd')
    fs.writeFileSync(command, `@echo off\r\n"${process.execPath}" "${fixture}" %*\r\n`)
  } else fs.chmodSync(command, 0o755)
  const instance = await createTestApp(root, {
    coordinatorEnabled: true,
    authToken: isolated.RELAY_AUTH_TOKEN,
    commandOverrides: { PI: command, DSH: command, OPENCODE: command },
  })
  context.after(() => instance.close())
  return { instance, engine: new CoordinatorEngine(instance.services), root }
}

test('coordinator adapters use a clean disposable directory and only the last public answer', async context => {
  const { instance, engine } = await setup(context)
  const directories = new Set<string>()
  for (const harness of ['PI', 'DSH', 'OPENCODE'] as const) {
    const result = await engine.run({
      ...defaultCoordinator(), harness, provider: 'provider', model: 'model', reasoningEffort: 'high',
    }, `任务\n${isolated.RELAY_AUTH_TOKEN}`, new AbortController().signal)
    assert.doesNotMatch(result, /superseded|private|sensitive|test-control-value/)
    const observed = JSON.parse(result)
    assert.equal(observed.harness, harness)
    assert.equal(observed.prompt, '任务\n[REDACTED]')
    assert.deepEqual(observed.leaked, [])
    assert.equal(path.dirname(observed.directory), fs.realpathSync.native(os.tmpdir()))
    assert.equal(fs.existsSync(observed.directory), false)
    directories.add(observed.directory)
    const args = observed.args as string[]
    assert.ok(!args.includes('--auto') && !args.includes('--approve'))
    if (harness === 'PI') {
      for (const flag of ['--no-tools', '--no-mcp', '--no-extensions', '--no-context-files', '--no-session']) {
        assert.ok(args.includes(flag), flag)
      }
      assert.equal(args[args.indexOf('--thinking') + 1], 'high')
    } else if (harness === 'DSH') {
      assert.equal(args[args.indexOf('--permission-mode') + 1], 'read-only')
      assert.equal(args[args.indexOf('--approval-policy') + 1], 'never')
      assert.ok(observed.overlay.some((row: { id: string; disabled: boolean }) => row.id === 'tool-fs' && row.disabled))
      assert.deepEqual(observed.overlay.at(-1).config, { provider: 'provider', model: 'model', reasoningEffort: 'high' })
    } else {
      assert.equal(args[args.indexOf('--model') + 1], 'provider/model#high')
      assert.deepEqual(JSON.parse(observed.permission), { '*': 'deny' })
      assert.equal(JSON.parse(observed.config).share, 'disabled')
    }
    assert.equal(instance.services.runs.coordinatorRunning(harness), 0)
  }
  assert.equal(directories.size, 3)
  assert.equal(instance.services.runs.listRuns({}).total, 0)
})

test('coordinator fails closed on tools, bad exits, missing completion, disabled settings and cancellation', async context => {
  const { instance, engine } = await setup(context)
  const config = defaultCoordinator()
  const signal = new AbortController().signal
  for (const harness of ['PI', 'DSH', 'OPENCODE'] as const) {
    await assert.rejects(engine.run({ ...config, harness }, 'tool', signal), /不得直接使用工具/)
    await assert.rejects(engine.run({ ...config, harness }, 'bad exit', signal), /未正常完成/)
    assert.equal(instance.services.runs.coordinatorRunning(harness), 0)
  }
  await assert.rejects(engine.run(config, 'no final', signal), /未正常完成/)
  await assert.rejects(engine.run(config, 'proposed tool', signal), /不得直接使用工具/)
  await assert.rejects(engine.run(config, 'truncated', signal), /未正常完成/)
  await assert.rejects(engine.run({ ...config, harness: 'OPENCODE' }, 'truncated', signal), /未正常完成/)
  await assert.rejects(engine.run({ ...config, enabled: false }, 'sleep', signal), /未启用/)
  await assert.rejects(engine.run(config, 'sleep', AbortSignal.abort()), /取消/)
  instance.services.config.updateHarness('PI', { enabled: false })
  await assert.rejects(engine.run(config, 'sleep', signal), /已停用/)
  assert.equal(instance.services.config.harness('PI').queue, 0)
})

test('a temporary root inside a registered project is rejected before invoking the CLI', async context => {
  const { instance, engine, root } = await setup(context)
  const repository = createTempGitRepo(root)
  await instance.services.projects.register({ code: 'API', name: 'API', path: repository, allowedHarnesses: ['PI'] })
  context.mock.method(os, 'tmpdir', () => repository)
  await assert.rejects(engine.run(defaultCoordinator(), 'test', new AbortController().signal), /临时目录不能位于项目/)
  assert.equal(instance.services.runs.coordinatorRunning('PI'), 0)
})

test('one engine limit covers project and coordinator work without acquiring a writer lock for the coordinator', async context => {
  const root = makeTempDir('relay-pm-capacity-')
  const instance = await createTestApp(root, { coordinatorEnabled: true })
  context.after(() => instance.close())
  const { config, projects, missions, runs, events } = instance.services
  const engine = new CoordinatorEngine(instance.services)
  const project = await projects.register({ code: 'API', name: 'API', path: createTempGitRepo(root), allowedHarnesses: ['PI'] })
  const mission = missions.create({ name: 'Build', brief: 'Test', owner: 'Tester', projectIds: [project.id] })
  config.updateHarness('PI', { maxConcurrency: 1 })
  const usage: unknown[] = []
  context.after(events.subscribe(event => {
    if (event.type === 'coordinator.capacity') usage.push(event.payload)
  }))
  const controller = new AbortController()
  const running = assert.rejects(engine.run(defaultCoordinator(), 'MODE:SLEEP', controller.signal), /取消/)
  assert.equal(runs.coordinatorRunning('PI'), 1)
  await assert.rejects(engine.run(defaultCoordinator(), 'MODE:NOOP', controller.signal), CoordinatorBusyError)
  const { run } = await runs.createRun({
    projectId: project.id, missionId: mission.id, baseCommit: project.lastCommit,
    task: 'Project', prompt: 'MODE:SLEEP', harness: 'PI',
  })
  await context.waitFor(() => assert.match(runs.getRunView(run.id).currentActivity, /1\/1/))
  assert.equal(projects.get(project.id).writerLock, null)
  assert.equal(config.harness('PI').queue, 2)
  const cockpit = (await instance.app.inject({ method: 'GET', url: '/api/v1/cockpit' })).json().data
  const bootstrap = (await instance.app.inject({ method: 'GET', url: '/api/v1/bootstrap' })).json().data
  assert.equal(cockpit.runs[0].gate.kind, 'capacity')
  assert.equal(cockpit.summary.running, 0)
  for (const entries of [cockpit.resources.engines, bootstrap.capacity]) {
    const entry = entries.find((item: { harness: string }) => item.harness === 'PI')
    assert.equal(entry.running, 1)
    assert.equal(entry.coordinatorRunning, 1)
    assert.equal(entry.queued, 1)
  }
  controller.abort()
  await running
  assert.deepEqual(usage, [{ harness: 'PI', coordinatorRunning: 1 }, { harness: 'PI', coordinatorRunning: 0 }])
  await context.waitFor(() => assert.ok(runs.getRunView(run.id).pid), { timeout: 15_000 })
  assert.equal(projects.get(project.id).writerLock, run.id)
  await assert.rejects(engine.run(defaultCoordinator(), 'MODE:NOOP', new AbortController().signal), CoordinatorBusyError)
  await runs.cancelRun(run.id, 'test complete')
  await assert.rejects(engine.run(defaultCoordinator(), 'MODE:NOOP', new AbortController().signal), /公开答复/)
})

test('shutdown interrupts an actual running coordinator and cleans up before returning', async context => {
  const { instance, engine, root } = await setup(context)
  const running = assert.rejects(engine.run(defaultCoordinator(), 'sleep', new AbortController().signal), /取消/)
  const marker = path.join(root, 'started.json')
  const directory = await context.waitFor(() => JSON.parse(fs.readFileSync(marker, 'utf8')).directory, { timeout: 10_000 })
  assert.ok(fs.existsSync(directory))
  await instance.close()
  await running
  assert.equal(instance.services.runs.coordinatorRunning('PI'), 0)
  assert.equal(fs.existsSync(directory), false)
})
