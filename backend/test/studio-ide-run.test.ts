import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import Fastify, { type FastifyInstance } from 'fastify'
import { deriveAgentToken } from '../src/auth.js'
import { RelayDatabase } from '../src/db.js'
import { ApiError, sendError } from '../src/errors.js'
import type { RelayServices } from '../src/routes/types.js'
import {
  detectProjectIdeConfig,
  registerStudioIdeRunRoutes,
  type IdeProjectConfigView,
  type IdeRunManagerOptions,
  type IdeRunSnapshot,
  type StudioIdeRunManager,
} from '../src/studio/ide-run-routes.js'
import type { IdeDebugSnapshot } from '../src/studio/ide-debug.js'
import { worktreeIdForPath } from '../src/studio/worktree-routes.js'
import { createTempGitRepo, createTestApp, makeTempDir } from './helper.js'

const BASE = '/api/v1'
const PROJECT_ID = 'PRJ-IDE'
const PROJECT_CODE = 'IDE'
const CONVERSATION_ID = 'CNV-IDE'
const OTHER_PROJECT_ID = 'PRJ-IDE-OTHER'
const OTHER_CONVERSATION_ID = 'CNV-IDE-OTHER'
const TERMINAL_STATUSES = new Set(['passed', 'failed', 'canceled', 'timed_out'])

interface Harness {
  app: FastifyInstance
  db: RelayDatabase
  manager: StudioIdeRunManager
  root: string
  repo: string
  worktreeRoot: string
  outsideRoot: string
  close: () => Promise<void>
}

interface InjectOptions {
  body?: unknown
  key?: string | null
  role?: 'operator' | 'agent'
}

function idempotencyKey(prefix = 'ide'): string {
  return `${prefix}-${Math.random().toString(36).slice(2, 12)}`
}

function git(repo: string, args: string[]): string {
  return execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  }).trim()
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 15_000,
  label = 'condition',
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await delay(40)
  }
  assert.fail(`Timed out waiting for ${label}`)
}

async function api(
  app: FastifyInstance,
  method: 'GET' | 'POST' | 'PUT',
  url: string,
  options: InjectOptions = {},
): Promise<{ status: number; body: any; raw: string }> {
  const headers: Record<string, string> = {}
  if (options.role === 'agent') headers['x-test-role'] = 'agent'
  if (method === 'POST' || method === 'PUT') {
    if (options.key !== null) headers['idempotency-key'] = options.key ?? idempotencyKey()
  }
  const response = await app.inject({
    method,
    url: `${BASE}${url}`,
    headers,
    ...(options.body !== undefined ? { payload: options.body as Record<string, unknown> } : {}),
  })
  let body: any = null
  try {
    body = response.json()
  } catch {
    body = null
  }
  return { status: response.statusCode, body, raw: response.body }
}

const TEST_RUNNER_SOURCE = `import fs from 'node:fs'
import path from 'node:path'

const mode = process.argv[2] ?? 'pass'

function writePid(name) {
  fs.writeFileSync(path.join(process.cwd(), name), String(process.pid), 'utf8')
}

if (mode === 'pass') {
  console.log('PASS-MARKER cwd=' + process.cwd())
  console.log('ok 1 - adds numbers')
  console.log('ok 2 - handles strings')
  console.log('# tests 2')
  console.log('# pass 2')
  console.log('# fail 0')
  process.exit(0)
} else if (mode === 'fail') {
  console.log('FAIL-MARKER cwd=' + process.cwd())
  console.log('ok 1 - works')
  console.log('not ok 2 - broken thing')
  console.log('# tests 2')
  console.log('# pass 1')
  console.log('# fail 1')
  process.exit(1)
} else if (mode === 'hang-cancel') {
  writePid('.ide-pid-cancel')
  console.log('HANG-CANCEL-READY')
  setInterval(() => {}, 1000)
} else if (mode === 'env') {
  const keys = [
    'RELAY_AUTH_TOKEN',
    'MATRIX_STUDIO_KEY_TEST',
    'OPENAI_API_KEY',
    'MY_SERVICE_TOKEN',
    'NODE_OPTIONS',
    'NODE_PATH',
    'CI',
    'RELAY_SAFE_VALUE',
    'IDE_SAFE_VALUE',
    'RELAY_FAKE_PROBE',
  ]
  for (const key of keys) console.log('ENV ' + key + '=' + (process.env[key] ?? '<unset>'))
  console.log('ENV-SANITIZED-DONE')
  process.exit(0)
} else if (mode === 'incremental') {
  process.stdout.write('FIRST-CHUNK\\n')
  setTimeout(() => {
    process.stdout.write('SECOND-CHUNK\\n')
    process.exit(0)
  }, 900)
} else {
  process.exit(2)
}
`

const SERVER_ENTRY_SOURCE = `console.log('SERVER-ENTRY-LOADED')
setInterval(() => {}, 1000)
`

// Line numbers matter for the breakpoint integration test:
//  4: const total = 40 + 2
// 12: console.log('RESULT ' + result.total)
const DEBUG_TARGET_SOURCE = `function compute(label, apiKey, retries) {
  const password = 'DEBUG-PASSWORD-VALUE-NEVER-LEAK'
  const accessToken = 'DEBUG-ACCESS-TOKEN-NEVER-LEAK'
  const total = 40 + 2
  const items = ['alpha', 'beta']
  console.log('DEBUG-TARGET-CONSOLE ' + label)
  return { total, label, retries, password, accessToken, items }
}
console.log('BEFORE-BREAKPOINT')
setTimeout(() => {
  const result = compute('demo', 'sk-test-key-should-redact-1234567890', 3)
  console.log('RESULT ' + result.total)
}, 150)
setInterval(() => {
  globalThis.__ideDebugTicks = (globalThis.__ideDebugTicks || 0) + 1
}, 100)
`

const DEBUG_EXIT_SOURCE = `const label = 'exit'
console.log('DEBUG-EXIT ' + label)
`

const PACKAGE_JSON = {
  name: 'ide-fixture',
  version: '1.0.0',
  private: true,
  main: 'server.js',
  scripts: {
    test: 'node test-runner.mjs pass',
    'test:fail': 'node test-runner.mjs fail',
    'test:hang': 'node test-runner.mjs hang-cancel',
    'test:env': 'node test-runner.mjs env',
    'test:incremental': 'node test-runner.mjs incremental',
    'debug:target': 'node debug-target.js',
    'debug:exit': 'node debug-exit.js',
    build: 'node test-runner.mjs pass',
    dev: 'node server.js',
  },
}

function writeFixtureProject(repo: string): void {
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify(PACKAGE_JSON, null, 2) + '\n', 'utf8')
  fs.writeFileSync(path.join(repo, 'test-runner.mjs'), TEST_RUNNER_SOURCE, 'utf8')
  fs.writeFileSync(path.join(repo, 'server.js'), SERVER_ENTRY_SOURCE, 'utf8')
  fs.writeFileSync(path.join(repo, 'debug-target.js'), DEBUG_TARGET_SOURCE, 'utf8')
  fs.writeFileSync(path.join(repo, 'debug-exit.js'), DEBUG_EXIT_SOURCE, 'utf8')
  fs.writeFileSync(path.join(repo, 'pyproject.toml'), '[project]\nname = "ide-fixture"\n', 'utf8')
  fs.writeFileSync(path.join(repo, 'pytest.ini'), '[pytest]\n', 'utf8')
  fs.writeFileSync(path.join(repo, 'go.mod'), 'module example.com/ide-fixture\n\ngo 1.22\n', 'utf8')
  fs.writeFileSync(path.join(repo, 'Cargo.toml'), '[package]\nname = "ide-fixture"\nversion = "0.1.0"\n', 'utf8')
  fs.mkdirSync(path.join(repo, 'tests'), { recursive: true })
  fs.writeFileSync(path.join(repo, 'tests', 'test_sample.py'), 'def test_ok():\n    assert True\n', 'utf8')
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true })
  fs.writeFileSync(path.join(repo, 'src', 'index.js'), "console.log('SRC-INDEX')\n", 'utf8')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'test: add IDE fixture project'])
}

async function createHarness(
  t: TestContext,
  options: IdeRunManagerOptions = { maxOutputBytes: 4096 },
): Promise<Harness> {
  const root = makeTempDir('relay-ide-')
  const repo = createTempGitRepo(root, 'project-repo')
  writeFixtureProject(repo)
  const worktreeRoot = path.join(root, 'worktrees')
  const outsideRoot = path.join(root, 'outside')
  fs.mkdirSync(worktreeRoot, { recursive: true })
  fs.mkdirSync(outsideRoot, { recursive: true })
  const otherRepo = createTempGitRepo(root, 'other-repo')

  const db = new RelayDatabase(':memory:')
  const now = new Date().toISOString()
  const insertProject = db.prepare(
    `INSERT INTO projects(
      id, code, name, name_en, path, branch, writer_lock, allowed_harnesses_json,
      worktree_root, auto_cross_review, policy, policy_en, last_commit, last_activity, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, 'main', NULL, '["PI"]', ?, 0, '', '', '', '', ?, ?)`,
  )
  insertProject.run(PROJECT_ID, PROJECT_CODE, 'IDE Project', 'IDE Project', repo, worktreeRoot, now, now)
  insertProject.run(
    OTHER_PROJECT_ID,
    'OTH',
    'Other Project',
    'Other Project',
    otherRepo,
    path.join(root, 'other-worktrees'),
    now,
    now,
  )
  const insertConversation = db.prepare(
    `INSERT INTO work_conversations(
      id, code, title, title_en, space_id, primary_project_id, kind, state, revision,
      active_mission_id, created_at, updated_at, archived_at, canceled_at
    ) VALUES (?, ?, ?, ?, NULL, ?, 'solo', 'active', 0, NULL, ?, ?, NULL, NULL)`,
  )
  insertConversation.run(CONVERSATION_ID, CONVERSATION_ID, 'IDE A', 'IDE A', PROJECT_ID, now, now)
  insertConversation.run(OTHER_CONVERSATION_ID, OTHER_CONVERSATION_ID, 'IDE B', 'IDE B', OTHER_PROJECT_ID, now, now)
  const insertStudio = db.prepare(
    'INSERT INTO studio_conversations(cid, protocol, created_at, upgraded_at) VALUES (?, 1, ?, NULL)',
  )
  insertStudio.run(CONVERSATION_ID, now)
  insertStudio.run(OTHER_CONVERSATION_ID, now)
  const insertMember = db.prepare(
    `INSERT INTO work_conversation_members(
      id, work_conversation_id, project_id, custom_agent_id, display_name, role_label, state, created_at, updated_at
    ) VALUES (?, ?, ?, NULL, ?, '', 'active', ?, ?)`,
  )
  insertMember.run('MEM-IDE-A', CONVERSATION_ID, PROJECT_ID, 'IDE Project', now, now)
  insertMember.run('MEM-IDE-B', OTHER_CONVERSATION_ID, OTHER_PROJECT_ID, 'Other Project', now, now)

  const app = Fastify({ logger: false })
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof ApiError) return sendError(reply, error)
    const status = (error as { statusCode?: number }).statusCode
    if (status === 400) {
      return sendError(
        reply,
        new ApiError(400, 'VALIDATION_ERROR', '请求 JSON 格式无效。', 'Invalid JSON request payload.'),
      )
    }
    return sendError(
      reply,
      new ApiError(500, 'INTERNAL_ERROR', '控制平面内部错误。', 'Internal control-plane error.'),
    )
  })
  app.addHook('onRequest', async (request) => {
    const roleHeader = request.headers['x-test-role']
    const role = roleHeader === 'agent' ? 'agent' : 'operator'
    request.relayAuth = { role, token: '' }
  })
  const services = {
    db,
    env: {
      worktreesRoot: worktreeRoot,
      allowedWorktreeRoots: [worktreeRoot],
    },
    events: {
      emit: () => ({ type: 'noop', payload: {} }),
    },
  } as unknown as RelayServices
  const manager = registerStudioIdeRunRoutes(app, services, BASE, options)
  await app.ready()

  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    await app.close()
    db.close()
  }
  t.after(async () => {
    await close()
  })
  return { app, db, manager, root, repo, worktreeRoot, outsideRoot, close }
}

async function startRun(
  app: FastifyInstance,
  body: Record<string, unknown>,
  options: InjectOptions = {},
): Promise<IdeRunSnapshot> {
  const response = await api(app, 'POST', `/studio/projects/${PROJECT_ID}/ide/runs`, { ...options, body })
  assert.equal(response.status, 201, response.raw)
  assert.equal(response.body.ok, true)
  return response.body.data as IdeRunSnapshot
}

async function getRun(
  app: FastifyInstance,
  runId: string,
  after?: number,
  projectId = PROJECT_ID,
): Promise<IdeRunSnapshot> {
  const suffix = after === undefined ? '' : `?after=${after}`
  const response = await api(app, 'GET', `/studio/projects/${projectId}/ide/runs/${runId}${suffix}`)
  assert.equal(response.status, 200, response.raw)
  return response.body.data as IdeRunSnapshot
}

async function waitForTerminal(
  app: FastifyInstance,
  runId: string,
  timeoutMs = 20_000,
): Promise<IdeRunSnapshot> {
  let latest: IdeRunSnapshot | null = null
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    latest = await getRun(app, runId)
    if (TERMINAL_STATUSES.has(latest.status)) return latest
    await delay(60)
  }
  assert.fail(`Timed out waiting for run ${runId}; latest=${JSON.stringify(latest)}`)
}

async function readConfig(
  app: FastifyInstance,
  query = '',
): Promise<IdeProjectConfigView> {
  const response = await api(app, 'GET', `/studio/projects/${PROJECT_ID}/ide/config${query}`)
  assert.equal(response.status, 200, response.raw)
  return response.body.data as IdeProjectConfigView
}

async function debugAction(
  app: FastifyInstance,
  runId: string,
  body: Record<string, unknown>,
  options: InjectOptions = {},
  projectId = PROJECT_ID,
): Promise<{ status: number; body: any; raw: string }> {
  return api(app, 'POST', `/studio/projects/${projectId}/ide/runs/${runId}/debug/actions`, {
    ...options,
    body,
  })
}

async function waitForDebug(
  app: FastifyInstance,
  runId: string,
  predicate: (snapshot: IdeDebugSnapshot) => boolean,
  timeoutMs = 15_000,
  label = 'debug snapshot',
): Promise<IdeDebugSnapshot> {
  let latest: IdeDebugSnapshot | null = null
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const response = await api(app, 'GET', `/studio/projects/${PROJECT_ID}/ide/runs/${runId}/debug`)
    assert.equal(response.status, 200, response.raw)
    latest = response.body.data as IdeDebugSnapshot
    if (predicate(latest)) return latest
    await delay(60)
  }
  assert.fail(`Timed out waiting for ${label}; latest=${JSON.stringify(latest)}`)
}

// ---------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------

test('detectProjectIdeConfig detects real project files without executing anything', () => {
  const root = makeTempDir('relay-ide-detect-')

  const goOnly = path.join(root, 'go-only')
  fs.mkdirSync(goOnly)
  fs.writeFileSync(path.join(goOnly, 'go.mod'), 'module example.com/x\n')
  const goDetected = detectProjectIdeConfig(goOnly)
  assert.deepEqual(
    goDetected.testCandidates.map((item) => [item.id, item.command, item.args]),
    [['go:test', 'go', ['test', './...']]],
  )
  assert.deepEqual(goDetected.debugCandidates, [])

  const cargoOnly = path.join(root, 'cargo-only')
  fs.mkdirSync(cargoOnly)
  fs.writeFileSync(path.join(cargoOnly, 'Cargo.toml'), '[package]\nname = "x"\n')
  assert.deepEqual(
    detectProjectIdeConfig(cargoOnly).testCandidates.map((item) => [item.command, item.args]),
    [['cargo', ['test']]],
  )

  const pyTestsDirOnly = path.join(root, 'py-tests')
  fs.mkdirSync(path.join(pyTestsDirOnly, 'tests'), { recursive: true })
  fs.writeFileSync(path.join(pyTestsDirOnly, 'tests', 'test_math.py'), 'def test_ok():\n    pass\n')
  assert.deepEqual(
    detectProjectIdeConfig(pyTestsDirOnly).testCandidates.map((item) => [item.id, item.command, item.args, item.source]),
    [['pytest', 'python', ['-m', 'pytest'], 'tests/']],
  )

  const pyNoTests = path.join(root, 'py-empty')
  fs.mkdirSync(path.join(pyNoTests, 'tests'), { recursive: true })
  fs.writeFileSync(path.join(pyNoTests, 'tests', 'helpers.py'), 'x = 1\n')
  assert.equal(detectProjectIdeConfig(pyNoTests).testCandidates.length, 0, 'tests/ without test files is not a Python test project')

  const pyprojectOnly = path.join(root, 'py-project')
  fs.mkdirSync(pyprojectOnly)
  fs.writeFileSync(path.join(pyprojectOnly, 'pyproject.toml'), '[tool.pytest.ini_options]\n')
  assert.deepEqual(
    detectProjectIdeConfig(pyprojectOnly).testCandidates.map((item) => [item.id, item.source]),
    [['pytest', 'pyproject.toml']],
  )

  const brokenPkg = path.join(root, 'broken-pkg')
  fs.mkdirSync(brokenPkg)
  fs.writeFileSync(path.join(brokenPkg, 'package.json'), '{ not json')
  assert.equal(detectProjectIdeConfig(brokenPkg).testCandidates.length, 0)

  const pkgOnly = path.join(root, 'pkg-only')
  fs.mkdirSync(pkgOnly)
  fs.writeFileSync(
    path.join(pkgOnly, 'package.json'),
    JSON.stringify({
      scripts: {
        test: 'echo test',
        'test:unit': 'echo unit',
        'test:e2e': 'echo e2e',
        build: 'echo build',
        '-evil': 'echo nope',
      },
    }),
  )
  const detected = detectProjectIdeConfig(pkgOnly)
  assert.deepEqual(
    detected.testCandidates.map((item) => item.id),
    ['npm:test', 'npm:test:e2e', 'npm:test:unit'],
  )
  assert.deepEqual(detected.testCandidates[0]?.args, ['run', 'test'])
  assert.ok(!detected.testCandidates.some((item) => item.id === 'npm:build'))
})

test('GET config lists detected npm, python, go, cargo and debug candidates', async (t) => {
  const harness = await createHarness(t)
  const { app } = harness
  const config = await readConfig(app, `?conversationId=${CONVERSATION_ID}`)
  assert.equal(config.projectId, PROJECT_ID)
  assert.equal(config.root.kind, 'project')
  assert.equal(config.root.worktreeId, null)
  const ids = config.testCandidates.map((item) => item.id)
  assert.ok(ids.includes('npm:test'))
  assert.ok(ids.includes('npm:test:fail'))
  assert.ok(!ids.includes('npm:build'), 'non-test scripts are not exposed as test commands')
  assert.ok(ids.includes('pytest'))
  assert.ok(ids.includes('go:test'))
  assert.ok(ids.includes('cargo:test'))
  assert.equal(config.testCandidates.find((item) => item.id === 'npm:test')?.command, 'npm')
  assert.deepEqual(config.testCandidates.find((item) => item.id === 'npm:test')?.args, ['run', 'test'])
  assert.deepEqual(config.testCandidates.find((item) => item.id === 'pytest')?.args, ['-m', 'pytest'])
  assert.ok(config.detection.files.includes('package.json'))
  assert.ok(config.detection.languages.includes('node'))
  assert.ok(config.detection.languages.includes('python'))
  assert.ok(config.detection.languages.includes('go'))
  assert.ok(config.detection.languages.includes('rust'))

  const debugEntries = config.debugCandidates.map((item) => item.entry)
  assert.ok(debugEntries.includes('server.js'), 'package.json scripts.dev/main server.js is a debug entry')
  assert.ok(debugEntries.includes('src/index.js'), 'detected common JS entry is a debug candidate')
  const serverDebug = config.debugCandidates.find((item) => item.entry === 'server.js')
  assert.equal(serverDebug?.runtime, 'node-inspector')
  assert.deepEqual(serverDebug?.argsPreview, ['--inspect-brk=127.0.0.1:<port>', 'server.js'])
  assert.ok(config.debug.limitations.length >= 2)

  // GET responses must not expose host paths or environment values.
  assert.ok(!JSON.stringify(config).includes(harness.repo))
  assert.equal(JSON.stringify(config).includes(process.env.RELAY_AUTH_TOKEN ?? '\u0000'), false)
})

// ---------------------------------------------------------------------------
// Real runs
// ---------------------------------------------------------------------------

test('runs a detected npm test script, parses summary, persists history and honors idempotency', async (t) => {
  const harness = await createHarness(t)
  const { app, db } = harness
  const key = 'ide-pass-key'
  const started = await api(app, 'POST', `/studio/projects/${PROJECT_ID}/ide/runs`, {
    key,
    body: { kind: 'test', candidateId: 'npm:test', conversationId: CONVERSATION_ID },
  })
  assert.equal(started.status, 201, started.raw)
  const run = started.body.data as IdeRunSnapshot
  assert.match(run.id, /^IRUN-/)
  assert.equal(run.kind, 'test')
  assert.equal(run.command, 'npm')
  assert.deepEqual(run.args, ['run', 'test'])
  assert.equal(run.displayCommand, 'npm run test')

  // Same key + same body replays the stored response and does not spawn again.
  const replay = await api(app, 'POST', `/studio/projects/${PROJECT_ID}/ide/runs`, {
    key,
    body: { kind: 'test', candidateId: 'npm:test', conversationId: CONVERSATION_ID },
  })
  assert.equal(replay.status, 201, replay.raw)
  assert.equal(replay.body.data.id, run.id)
  const count = db
    .prepare('SELECT COUNT(*) AS n FROM studio_ide_test_runs WHERE project_id = ?')
    .get(PROJECT_ID) as { n: number }
  assert.equal(count.n, 1)

  // Same key + different body is rejected.
  const reused = await api(app, 'POST', `/studio/projects/${PROJECT_ID}/ide/runs`, {
    key,
    body: { kind: 'test', candidateId: 'npm:test:fail', conversationId: CONVERSATION_ID },
  })
  assert.equal(reused.status, 409, reused.raw)
  assert.equal(reused.body.error.code, 'IDEMPOTENCY_KEY_REUSED')

  // Missing Idempotency-Key is rejected.
  const noKey = await api(app, 'POST', `/studio/projects/${PROJECT_ID}/ide/runs`, {
    key: null,
    body: { kind: 'test', candidateId: 'npm:test', conversationId: CONVERSATION_ID },
  })
  assert.equal(noKey.status, 400, noKey.raw)

  const final = await waitForTerminal(app, run.id)
  assert.equal(final.status, 'passed', JSON.stringify(final))
  assert.equal(final.exitCode, 0)
  assert.equal(final.signal, null)
  assert.ok((final.durationMs ?? -1) >= 0)
  assert.deepEqual(final.summary, { passed: 2, failed: 0, skipped: 0, total: 2, source: 'summary' })
  assert.ok(final.output.includes('PASS-MARKER'), final.output)
  const cwdMatch = /PASS-MARKER cwd=([^\r\n]+)/.exec(final.output)
  assert.ok(cwdMatch, 'test output records the child cwd')
  assert.equal(fs.realpathSync.native(cwdMatch[1]!.trim()), harness.repo)
  assert.equal(final.root.kind, 'project')
  assert.equal(final.limitations.length, 0)
  assert.equal(final.inspector, null)
  assert.equal(final.truncated, false)

  // Persisted row + history listing (list omits output bodies).
  const row = db.prepare('SELECT * FROM studio_ide_test_runs WHERE id = ?').get(run.id) as any
  assert.equal(row.status, 'passed')
  assert.equal(row.exit_code, 0)
  assert.equal(row.project_id, PROJECT_ID)
  assert.equal(row.conversation_id, CONVERSATION_ID)
  const history = await api(app, 'GET', `/studio/projects/${PROJECT_ID}/ide/runs?limit=5`)
  assert.equal(history.status, 200, history.raw)
  const items = history.body.data.items as IdeRunSnapshot[]
  assert.equal(items.length, 1)
  assert.equal(items[0]?.id, run.id)
  assert.equal(items[0]?.output, '')
  assert.equal(items[0]?.status, 'passed')

  // Scoped reads: another project cannot see this run.
  const foreign = await api(app, 'GET', `/studio/projects/${OTHER_PROJECT_ID}/ide/runs/${run.id}`)
  assert.equal(foreign.status, 404, foreign.raw)
})

test('failing test script exits nonzero with parsed failure counts', async (t) => {
  const harness = await createHarness(t)
  const started = await startRun(harness.app, {
    kind: 'test',
    candidateId: 'npm:test:fail',
    conversationId: CONVERSATION_ID,
  })
  const final = await waitForTerminal(harness.app, started.id)
  assert.equal(final.status, 'failed', JSON.stringify(final))
  assert.equal(final.exitCode, 1)
  assert.equal(final.errorMessage, null)
  assert.deepEqual(final.summary, { passed: 1, failed: 1, skipped: 0, total: 2, source: 'summary' })
  assert.ok(final.output.includes('FAIL-MARKER'))
  assert.ok(final.output.includes('not ok 2 - broken thing'))
})

test('polls incremental output with after offsets', async (t) => {
  const harness = await createHarness(t)
  const { app } = harness
  const started = await startRun(app, {
    kind: 'test',
    candidateId: 'npm:test:incremental',
    conversationId: CONVERSATION_ID,
  })
  assert.equal(started.output, '')
  assert.equal(started.nextOffset, 0)
  let offset = started.nextOffset
  let combined = started.output
  let sawDelta = false
  let final = started
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    const next = await getRun(app, started.id, offset)
    assert.equal(next.reset, false)
    assert.ok(next.nextOffset >= offset)
    if (next.output) sawDelta = true
    combined += next.output
    offset = next.nextOffset
    final = next
    if (TERMINAL_STATUSES.has(next.status)) break
    await delay(60)
  }
  assert.equal(final.status, 'passed', JSON.stringify(final))
  assert.ok(sawDelta, 'at least one poll returned incremental output')
  assert.equal(combined.split('FIRST-CHUNK').length - 1, 1, combined)
  assert.equal(combined.split('SECOND-CHUNK').length - 1, 1, combined)
  // Polling after the final offset yields an empty delta, not a reset.
  const idle = await getRun(app, started.id, final.nextOffset)
  assert.equal(idle.reset, false)
  assert.equal(idle.output, '')
})

test('caps output and reports reset semantics for old offsets', async (t) => {
  const harness = await createHarness(t, { maxOutputBytes: 1024 })
  const { app } = harness
  const put = await api(app, 'PUT', `/studio/projects/${PROJECT_ID}/ide/config`, {
    body: {
      customCommands: [
        { name: 'loud', command: 'node', args: ['-e', "process.stdout.write('L'.repeat(50000))"] },
      ],
    },
  })
  assert.equal(put.status, 200, put.raw)
  const customId = put.body.data.customCommands[0].id as string
  const started = await startRun(app, {
    kind: 'test',
    candidateId: `custom:${customId}`,
    conversationId: CONVERSATION_ID,
  })
  const final = await waitForTerminal(app, started.id)
  assert.equal(final.status, 'passed', JSON.stringify(final))
  assert.equal(final.truncated, true)
  assert.ok(Buffer.byteLength(final.output, 'utf8') <= 1024)
  assert.equal(final.output, 'L'.repeat(1024))
  assert.equal(final.outputTotalChars, 50_000)
  assert.equal(final.nextOffset, 50_000)

  // Old offset: server asks the client to replace its buffer.
  const resetView = await getRun(app, started.id, 0)
  assert.equal(resetView.reset, true)
  assert.equal(resetView.output, 'L'.repeat(1024))
  assert.equal(resetView.nextOffset, 50_000)
  const midReset = await getRun(app, started.id, 25_000)
  assert.equal(midReset.reset, true)
  // Latest offset: nothing new, no reset.
  const atEnd = await getRun(app, started.id, 50_000)
  assert.equal(atEnd.reset, false)
  assert.equal(atEnd.output, '')
  // Offset inside the retained tail slices correctly.
  const inTail = await getRun(app, started.id, 49_999)
  assert.equal(inTail.reset, false)
  assert.equal(inTail.output, 'L')
  // Persisted row keeps the capped tail and truncation counters.
  const row = harness.db.prepare('SELECT * FROM studio_ide_test_runs WHERE id = ?').get(started.id) as any
  assert.equal(row.output_truncated, 1)
  assert.equal(row.output_total_chars, 50_000)
  assert.equal(row.output.length, 1024)
})

test('custom test commands are validated, persisted and runnable', async (t) => {
  const harness = await createHarness(t)
  const { app, db } = harness

  for (const bad of [
    { name: 'shell', command: 'cmd', args: ['/c', 'echo hi'] },
    { name: 'powershell', command: 'powershell.exe', args: ['-Command', 'echo hi'] },
    { name: 'path', command: 'C:\\Windows\\System32\\node.exe', args: [] },
    { name: 'newline', command: 'node', args: ['-e', 'console.log(1)\nprocess.exit(0)'] },
    { name: '   ', command: 'node', args: [] },
    { name: 'relative-path', command: './node', args: [] },
  ]) {
    const rejected = await api(app, 'PUT', `/studio/projects/${PROJECT_ID}/ide/config`, {
      body: { customCommands: [bad] },
    })
    assert.equal(rejected.status, 400, `${bad.name}: ${rejected.raw}`)
  }
  const noKey = await api(app, 'PUT', `/studio/projects/${PROJECT_ID}/ide/config`, {
    key: null,
    body: { customCommands: [] },
  })
  assert.equal(noKey.status, 400, noKey.raw)

  const saved = await api(app, 'PUT', `/studio/projects/${PROJECT_ID}/ide/config`, {
    body: {
      customCommands: [
        { name: '回声测试', command: 'node', args: ['-e', "console.log('CUSTOM-COMMAND-OK')"] },
      ],
    },
  })
  assert.equal(saved.status, 200, saved.raw)
  const stored = saved.body.data.customCommands as Array<{ id: string; name: string; command: string; args: string[] }>
  assert.equal(stored.length, 1)
  assert.equal(stored[0]?.command, 'node')
  assert.deepEqual(stored[0]?.args, ['-e', "console.log('CUSTOM-COMMAND-OK')"])
  const config = await readConfig(app, `?conversationId=${CONVERSATION_ID}`)
  const candidate = config.testCandidates.find((item) => item.id === `custom:${stored[0]!.id}`)
  assert.ok(candidate, 'custom command appears as a test candidate')
  assert.equal(candidate?.source, 'custom')
  assert.equal(config.customCommands.length, 1)
  const configRow = db
    .prepare('SELECT * FROM studio_ide_project_configs WHERE project_id = ?')
    .get(PROJECT_ID) as any
  assert.ok(configRow, 'custom command persisted in sqlite')

  const started = await startRun(app, {
    kind: 'test',
    candidateId: `custom:${stored[0]!.id}`,
    conversationId: CONVERSATION_ID,
  })
  const final = await waitForTerminal(app, started.id)
  assert.equal(final.status, 'passed', JSON.stringify(final))
  assert.equal(final.source, 'custom')
  assert.ok(final.output.includes('CUSTOM-COMMAND-OK'))

  // Arbitrary commands cannot be smuggled through the run request body.
  const smuggled = await api(app, 'POST', `/studio/projects/${PROJECT_ID}/ide/runs`, {
    body: { kind: 'test', candidateId: 'npm:test', command: 'node', args: ['-e', 'evil'] },
  })
  assert.equal(smuggled.status, 400, smuggled.raw)
  const unknown = await api(app, 'POST', `/studio/projects/${PROJECT_ID}/ide/runs`, {
    body: { kind: 'test', candidateId: 'custom:nope' },
  })
  assert.equal(unknown.status, 400, unknown.raw)
})

test('sanitizes child environment so tokens and secrets never leak to tests', async (t) => {
  const harness = await createHarness(t)
  const { app } = harness
  const secrets: Record<string, string> = {
    RELAY_AUTH_TOKEN: ['ide', 'relay', 'value', '001'].join('-'),
    MATRIX_STUDIO_KEY_TEST: ['ide', 'studio', 'value', '002'].join('-'),
    OPENAI_API_KEY: ['ide', 'openai', 'value', '003'].join('-'),
    MY_SERVICE_TOKEN: ['ide', 'service', 'value', '004'].join('-'),
  }
  const extra: Record<string, string> = {
    NODE_OPTIONS: '--max-old-space-size=128',
    NODE_PATH: path.join(harness.root, 'evil-node-path'),
    RELAY_SAFE_VALUE: 'relay-prefixed-dropped',
    IDE_SAFE_VALUE: 'safe-value-keep',
    RELAY_FAKE_PROBE: 'fake-probe-keep',
  }
  const previous = new Map<string, string | undefined>()
  for (const key of [...Object.keys(secrets), ...Object.keys(extra)]) {
    previous.set(key, process.env[key])
    process.env[key] = secrets[key] ?? extra[key]
  }
  try {
    const started = await startRun(app, {
      kind: 'test',
      candidateId: 'npm:test:env',
      conversationId: CONVERSATION_ID,
    })
    const final = await waitForTerminal(app, started.id)
    assert.equal(final.status, 'passed', JSON.stringify(final))
    const output = final.output
    for (const secret of Object.values(secrets)) {
      assert.equal(output.includes(secret), false, `output leaked secret ${secret}`)
    }
    for (const key of Object.keys(secrets)) {
      assert.ok(output.includes(`ENV ${key}=<unset>`), `${key} should be unset in child env: ${output}`)
    }
    assert.ok(output.includes('ENV NODE_OPTIONS=<unset>'), output)
    assert.ok(output.includes('ENV NODE_PATH=<unset>'), output)
    assert.ok(output.includes('ENV CI=1'), output)
    // RELAY_* control-plane variables are dropped; ordinary non-secret values stay.
    assert.ok(output.includes('ENV RELAY_SAFE_VALUE=<unset>'), output)
    assert.ok(output.includes('ENV IDE_SAFE_VALUE=safe-value-keep'), output)
    assert.ok(output.includes('ENV RELAY_FAKE_PROBE=fake-probe-keep'), output)
    assert.ok(output.includes('ENV-SANITIZED-DONE'), output)
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('cancels a running npm test process tree and marks the run canceled', async (t) => {
  const harness = await createHarness(t)
  const { app } = harness
  const started = await startRun(app, {
    kind: 'test',
    candidateId: 'npm:test:hang',
    conversationId: CONVERSATION_ID,
    timeoutMs: 60_000,
  })
  const pidFile = path.join(harness.repo, '.ide-pid-cancel')
  await waitUntil(() => fs.existsSync(pidFile), 20_000, 'hanging test pid file')
  const childPid = Number(fs.readFileSync(pidFile, 'utf8').trim())
  assert.ok(Number.isInteger(childPid) && childPid > 0)
  assert.equal(isAlive(childPid), true, 'hanging test child should be alive before cancel')

  const canceled = await api(app, 'POST', `/studio/projects/${PROJECT_ID}/ide/runs/${started.id}/cancel`)
  assert.equal(canceled.status, 200, canceled.raw)
  const snapshot = canceled.body.data as IdeRunSnapshot
  assert.equal(snapshot.status, 'canceled', JSON.stringify(snapshot))
  assert.notEqual(snapshot.exitCode, 0, 'a canceled process must not report success')
  assert.ok(snapshot.endedAt)
  await waitUntil(() => !isAlive(childPid), 6000, 'child process exit after cancel')

  // Canceling again is an idempotent no-op.
  const again = await api(app, 'POST', `/studio/projects/${PROJECT_ID}/ide/runs/${started.id}/cancel`)
  assert.equal(again.status, 200, again.raw)
  assert.equal(again.body.data.status, 'canceled')
  const persisted = await getRun(app, started.id)
  assert.equal(persisted.status, 'canceled')
  assert.ok(persisted.endedAt)
})

test('times out a running command, kills its process tree and records timed_out', async (t) => {
  const harness = await createHarness(t)
  const { app } = harness
  const put = await api(app, 'PUT', `/studio/projects/${PROJECT_ID}/ide/config`, {
    body: {
      customCommands: [
        {
          name: 'hang-node',
          command: 'node',
          args: [
            '-e',
            "require('fs').writeFileSync('.ide-pid-timeout', String(process.pid)); console.log('TIMEOUT-HANG-READY'); setInterval(() => {}, 1000)",
          ],
        },
      ],
    },
  })
  assert.equal(put.status, 200, put.raw)
  const customId = put.body.data.customCommands[0].id as string
  const started = await startRun(app, {
    kind: 'test',
    candidateId: `custom:${customId}`,
    timeoutMs: 1500,
  })
  assert.equal(started.timeoutMs, 1500)
  const pidFile = path.join(harness.repo, '.ide-pid-timeout')
  await waitUntil(() => fs.existsSync(pidFile), 8000, 'timeout hang pid file')
  const childPid = Number(fs.readFileSync(pidFile, 'utf8').trim())
  assert.equal(isAlive(childPid), true)

  const final = await waitForTerminal(app, started.id, 15_000)
  assert.equal(final.status, 'timed_out', JSON.stringify(final))
  assert.notEqual(final.exitCode, 0, 'a timed-out process must not report success')
  assert.ok(final.errorMessage?.includes('timeout_after_1500ms'), final.errorMessage ?? '')
  assert.ok((final.durationMs ?? 0) >= 1400, `duration ${final.durationMs}`)
  await waitUntil(() => !isAlive(childPid), 6000, 'timed-out child exit')
  assert.ok(final.output.includes('TIMEOUT-HANG-READY'))

  // Timeout bounds are enforced.
  const tooLong = await api(app, 'POST', `/studio/projects/${PROJECT_ID}/ide/runs`, {
    body: { kind: 'test', candidateId: 'npm:test', timeoutMs: 3_600_001 },
  })
  assert.equal(tooLong.status, 400, tooLong.raw)
  const tooShort = await api(app, 'POST', `/studio/projects/${PROJECT_ID}/ide/runs`, {
    body: { kind: 'test', candidateId: 'npm:test', timeoutMs: 10 },
  })
  assert.equal(tooShort.status, 400, tooShort.raw)
})

test('starts a real Node inspector debug session, exposes ws endpoint and cancels it', async (t) => {
  const harness = await createHarness(t)
  const { app } = harness
  const config = await readConfig(app, `?conversationId=${CONVERSATION_ID}`)
  const debugCandidate = config.debugCandidates.find((item) => item.entry === 'server.js')
  assert.ok(debugCandidate)

  // inspectorPort is a debug-only option.
  const badTest = await api(app, 'POST', `/studio/projects/${PROJECT_ID}/ide/runs`, {
    body: { kind: 'test', candidateId: 'npm:test', inspectorPort: 9333 },
  })
  assert.equal(badTest.status, 400, badTest.raw)

  const started = await startRun(app, {
    kind: 'debug',
    candidateId: debugCandidate!.id,
    conversationId: CONVERSATION_ID,
    timeoutMs: 30_000,
  })
  assert.equal(started.kind, 'debug')
  assert.equal(started.command, 'node')
  assert.equal(started.args[0], '--inspect-brk=127.0.0.1:0')
  assert.equal(started.args[1], 'server.js')
  assert.ok(started.limitations.length >= 2)

  let running = started
  await waitUntil(async () => {
    running = await getRun(app, started.id)
    return running.inspector !== null || TERMINAL_STATUSES.has(running.status)
  }, 15_000, 'debug inspector endpoint')
  assert.equal(running.status, 'running', JSON.stringify(running))
  assert.ok(running.inspector, `stderr should expose inspector endpoint: ${running.output}`)
  assert.equal(running.inspector?.protocol, 'inspector')
  assert.equal(running.inspector?.host, '127.0.0.1')
  assert.ok((running.inspector?.port ?? 0) >= 1024)
  assert.ok(running.inspector!.url.startsWith(`ws://127.0.0.1:${running.inspector!.port}/`), running.inspector!.url)
  assert.ok(running.output.includes('Debugger listening on ws://127.0.0.1:'), running.output)
  // --inspect-brk pauses before the entry module runs, so the server body has
  // not executed yet: this is a real paused inspector session, not a fake log.
  assert.equal(running.output.includes('SERVER-ENTRY-LOADED'), false)

  const canceled = await api(app, 'POST', `/studio/projects/${PROJECT_ID}/ide/runs/${started.id}/cancel`)
  assert.equal(canceled.status, 200, canceled.raw)
  const final = canceled.body.data as IdeRunSnapshot
  assert.equal(final.status, 'canceled', JSON.stringify(final))
  assert.ok(final.inspector, 'inspector metadata survives cancellation')
  const history = await api(app, 'GET', `/studio/projects/${PROJECT_ID}/ide/runs?kind=debug`)
  assert.equal(history.status, 200, history.raw)
  assert.equal(history.body.data.items.length, 1)
  assert.equal(history.body.data.items[0].inspector.port, running.inspector!.port)
})

test('embedded CDP debugger connects, sets/removes breakpoints, evaluates, steps, pauses and resumes a real Node inspector run', async (t) => {
  const harness = await createHarness(t)
  const { app } = harness
  const config = await readConfig(app, `?conversationId=${CONVERSATION_ID}`)
  const debugCandidate = config.debugCandidates.find((item) => item.entry === 'debug-target.js')
  assert.ok(debugCandidate, 'debug:target script should be detected as a debug candidate')

  const started = await startRun(app, {
    kind: 'debug',
    candidateId: debugCandidate!.id,
    conversationId: CONVERSATION_ID,
    timeoutMs: 30_000,
  })
  let running = started
  await waitUntil(async () => {
    running = await getRun(app, started.id)
    return running.inspector !== null || TERMINAL_STATUSES.has(running.status)
  }, 15_000, 'debug-target inspector endpoint')
  assert.equal(running.status, 'running', JSON.stringify(running))
  assert.ok(running.inspector, running.output)

  // Operator-only auth, required Idempotency-Key and project scoping.
  const agentSnap = await api(app, 'GET', `/studio/projects/${PROJECT_ID}/ide/runs/${started.id}/debug`, { role: 'agent' })
  assert.equal(agentSnap.status, 403, agentSnap.raw)
  const agentAction = await debugAction(app, started.id, { action: 'connect' }, { role: 'agent' })
  assert.equal(agentAction.status, 403, agentAction.raw)
  const noKey = await debugAction(app, started.id, { action: 'connect' }, { key: null })
  assert.equal(noKey.status, 400, noKey.raw)
  const foreignSnap = await api(app, 'GET', `/studio/projects/${OTHER_PROJECT_ID}/ide/runs/${started.id}/debug`)
  assert.equal(foreignSnap.status, 404, foreignSnap.raw)
  const foreignAction = await debugAction(app, started.id, { action: 'connect' }, {}, OTHER_PROJECT_ID)
  assert.equal(foreignAction.status, 404, foreignAction.raw)

  const beforeRes = await api(app, 'GET', `/studio/projects/${PROJECT_ID}/ide/runs/${started.id}/debug`)
  assert.equal(beforeRes.status, 200, beforeRes.raw)
  const before = beforeRes.body.data as IdeDebugSnapshot
  assert.equal(before.connected, false)
  assert.equal(before.connecting, false)
  assert.equal(before.paused, false)
  assert.equal(before.runActive, true)
  assert.equal(before.kind, 'debug')
  assert.equal(before.inspector?.url, running.inspector!.url)
  assert.deepEqual(before.callFrames, [])
  assert.deepEqual(before.breakpoints, [])
  assert.ok(before.limitations.length >= 3)
  assert.ok(before.limitations.some((line) => line.includes('CDP')))

  // Connect and replay with the same Idempotency-Key.
  const connectKey = idempotencyKey('debug-connect')
  const connectRes = await debugAction(app, started.id, { action: 'connect' }, { key: connectKey })
  assert.equal(connectRes.status, 200, connectRes.raw)
  let snap = connectRes.body.data as IdeDebugSnapshot
  assert.equal(snap.connected, true)
  assert.equal(snap.paused, true, JSON.stringify(snap))
  assert.ok(snap.pauseReason, JSON.stringify(snap))
  assert.ok(snap.callFrames.length >= 1, JSON.stringify(snap))
  const entryFrame = snap.callFrames[0]!
  assert.equal(entryFrame.file, 'debug-target.js')
  assert.ok(entryFrame.lineNumber >= 1)
  assert.ok(entryFrame.columnNumber >= 1)
  assert.ok(entryFrame.url.startsWith('file://'))
  assert.ok(entryFrame.scopes.some((scope) => scope.variables.length > 0), JSON.stringify(entryFrame))

  const replay = await debugAction(app, started.id, { action: 'connect' }, { key: connectKey })
  assert.equal(replay.status, 200, replay.raw)
  assert.equal(replay.body.data.connected, true)
  assert.equal(replay.body.data.paused, true)
  const reusedKey = await debugAction(app, started.id, { action: 'pause' }, { key: connectKey })
  assert.equal(reusedKey.status, 409, reusedKey.raw)
  assert.equal(reusedKey.body.error.code, 'IDEMPOTENCY_KEY_REUSED')

  // Strict zod validation: unknown actions, extra fields, malformed payloads.
  for (const bad of [
    { action: 'nope' },
    { action: 'connect', extra: 1 },
    { action: 'set_breakpoint', path: 'debug-target.js', lineNumber: 4, extra: true },
    { action: 'set_breakpoint', path: 'debug-target.js', lineNumber: 0 },
    { action: 'set_breakpoint', lineNumber: 4 },
    { action: 'set_breakpoint', path: 'debug-target.js', url: 'file:///x.js', lineNumber: 4 },
    { action: 'remove_breakpoint', breakpointId: '' },
    { action: 'evaluate', expression: '   ' },
    { action: 'evaluate', expression: 'x'.repeat(2001) },
    { action: 'set_breakpoint', path: '../outside.js', lineNumber: 1 },
    { action: 'set_breakpoint', path: 'C:\\Windows\\system32\\x.js', lineNumber: 1 },
  ]) {
    const rejected = await debugAction(app, started.id, bad)
    assert.equal(rejected.status, 400, `${JSON.stringify(bad)}: ${rejected.raw}`)
  }
  const outsideUrl = pathToFileURL(path.join(harness.root, 'outside-breakpoint.js')).href
  const outsideBp = await debugAction(app, started.id, { action: 'set_breakpoint', url: outsideUrl, lineNumber: 1 })
  assert.equal(outsideBp.status, 403, outsideBp.raw)
  assert.equal(outsideBp.body.error.code, 'PATH_NOT_ALLOWED')

  // Evaluate in the paused frame/global scope.
  const evalRes = await debugAction(app, started.id, { action: 'evaluate', expression: '1 + 2' })
  assert.equal(evalRes.status, 200, evalRes.raw)
  snap = evalRes.body.data as IdeDebugSnapshot
  assert.ok(
    snap.recentOutput.some((entry) => entry.kind === 'evaluation' && entry.text.includes('=> 3')),
    JSON.stringify(snap.recentOutput),
  )

  // Set a real breakpoint by project-relative path; the script is already
  // loaded so Node returns a concrete location.
  const bpRes = await debugAction(app, started.id, {
    action: 'set_breakpoint',
    path: 'debug-target.js',
    lineNumber: 4,
  })
  assert.equal(bpRes.status, 200, bpRes.raw)
  snap = bpRes.body.data as IdeDebugSnapshot
  assert.equal(snap.breakpoints.length, 1, JSON.stringify(snap.breakpoints))
  const bp = snap.breakpoints[0]!
  assert.ok(bp.breakpointId.length > 0)
  assert.equal(bp.file, 'debug-target.js')
  assert.equal(bp.lineNumber, 4)
  assert.ok(bp.url.startsWith('file://') && bp.url.endsWith('/debug-target.js'), bp.url)
  assert.ok(bp.locations.length >= 1, JSON.stringify(bp))
  assert.equal(bp.locations[0]!.lineNumber, 4)

  // Also accept a file:// URL and remove it again.
  const urlBpRes = await debugAction(app, started.id, {
    action: 'set_breakpoint',
    url: bp.url,
    lineNumber: 12,
  })
  assert.equal(urlBpRes.status, 200, urlBpRes.raw)
  snap = urlBpRes.body.data as IdeDebugSnapshot
  assert.equal(snap.breakpoints.length, 2)
  const urlBp = snap.breakpoints.find((item) => item.breakpointId !== bp.breakpointId)!
  assert.equal(urlBp.file, 'debug-target.js')
  assert.equal(urlBp.lineNumber, 12)
  assert.equal(urlBp.locations[0]?.lineNumber, 12)
  const removed = await debugAction(app, started.id, { action: 'remove_breakpoint', breakpointId: urlBp.breakpointId })
  assert.equal(removed.status, 200, removed.raw)
  assert.equal((removed.body.data as IdeDebugSnapshot).breakpoints.length, 1)
  const removedAgain = await debugAction(app, started.id, { action: 'remove_breakpoint', breakpointId: urlBp.breakpointId })
  assert.equal(removedAgain.status, 404, removedAgain.raw)

  // Resume from the initial entry pause -> should hit the line 4 breakpoint.
  const resume1 = await debugAction(app, started.id, { action: 'resume' })
  assert.equal(resume1.status, 200, resume1.raw)
  assert.equal((resume1.body.data as IdeDebugSnapshot).paused, false)

  const hit = await waitForDebug(
    app,
    started.id,
    (s) =>
      s.paused &&
      s.callFrames[0]?.file === 'debug-target.js' &&
      s.callFrames[0]?.lineNumber === 4 &&
      s.callFrames[0]?.scopes.some((scope) => scope.variables.length > 0),
    15_000,
    'breakpoint pause inside compute()',
  )
  const computeFrame = hit.callFrames[0]!
  assert.equal(computeFrame.functionName, 'compute')
  assert.equal(computeFrame.lineNumber, 4)
  assert.match(computeFrame.url, /^file:\/\/\/.*debug-target\.js$/)
  assert.ok((computeFrame.columnNumber ?? 0) >= 1)
  const variables = new Map<string, { value: string; redacted?: boolean; type: string }>()
  for (const scope of computeFrame.scopes) {
    for (const variable of scope.variables) variables.set(variable.name, variable)
  }
  assert.equal(variables.get('label')?.value, 'demo', JSON.stringify(computeFrame.scopes))
  assert.equal(variables.get('retries')?.value, '3', JSON.stringify(computeFrame.scopes))
  for (const secretName of ['apiKey', 'password', 'accessToken']) {
    const variable = variables.get(secretName)
    assert.ok(variable, `expected ${secretName} in scopes: ${JSON.stringify(computeFrame.scopes)}`)
    assert.equal(variable!.value, '[REDACTED]', `${secretName} must be redacted`)
    assert.equal(variable!.redacted, true)
  }
  const hitJson = JSON.stringify(hit)
  for (const secret of [
    'DEBUG-PASSWORD-VALUE-NEVER-LEAK',
    'DEBUG-ACCESS-TOKEN-NEVER-LEAK',
    'sk-test-key-should-redact-1234567890',
  ]) {
    assert.equal(hitJson.includes(secret), false, `debug snapshot leaked ${secret}`)
  }
  assert.ok(
    hit.recentOutput.some((entry) => entry.kind === 'console' && entry.text.includes('BEFORE-BREAKPOINT')),
    JSON.stringify(hit.recentOutput),
  )

  // Evaluate using paused-call-frame locals; secret-looking names are redacted.
  const localEval = await debugAction(app, started.id, {
    action: 'evaluate',
    expression: "label + ':' + retries",
  })
  assert.equal(localEval.status, 200, localEval.raw)
  snap = localEval.body.data as IdeDebugSnapshot
  assert.ok(
    snap.recentOutput.some((entry) => entry.kind === 'evaluation' && entry.text.includes('=> demo:3')),
    JSON.stringify(snap.recentOutput),
  )
  const secretEval = await debugAction(app, started.id, { action: 'evaluate', expression: 'password' })
  assert.equal(secretEval.status, 200, secretEval.raw)
  snap = secretEval.body.data as IdeDebugSnapshot
  const lastEval = [...snap.recentOutput].reverse().find((entry) => entry.kind === 'evaluation')
  assert.ok(lastEval && lastEval.text.includes('=> [REDACTED]'), JSON.stringify(snap.recentOutput))
  assert.equal(JSON.stringify(snap).includes('DEBUG-PASSWORD-VALUE-NEVER-LEAK'), false)

  // Step over line 4 -> pause on line 5.
  const step = await debugAction(app, started.id, { action: 'step_over' })
  assert.equal(step.status, 200, step.raw)
  const stepped = await waitForDebug(
    app,
    started.id,
    (s) => s.paused && s.callFrames[0]?.functionName === 'compute' && s.callFrames[0]?.lineNumber === 5,
    10_000,
    'step over to line 5',
  )
  assert.equal(stepped.callFrames[0]!.lineNumber, 5)

  // Resume to completion of compute(); the process keeps running on its interval.
  const resume2 = await debugAction(app, started.id, { action: 'resume' })
  assert.equal(resume2.status, 200, resume2.raw)
  assert.equal((resume2.body.data as IdeDebugSnapshot).paused, false)
  await waitUntil(async () => {
    const run = await getRun(app, started.id)
    return run.output.includes('RESULT 42')
  }, 10_000, 'debug-target completion output')
  const afterRun = await waitForDebug(
    app,
    started.id,
    (s) => s.connected && !s.paused && s.recentOutput.some((entry) => entry.text.includes('DEBUG-TARGET-CONSOLE demo')),
    10_000,
    'console output captured over CDP',
  )
  assert.ok(afterRun.runActive)

  // Stepping while running is rejected; pausing an idle interval loop works.
  const notPaused = await debugAction(app, started.id, { action: 'step_over' })
  assert.equal(notPaused.status, 409, notPaused.raw)
  assert.equal(notPaused.body.error.code, 'ACTION_NOT_AVAILABLE')
  const pauseRes = await debugAction(app, started.id, { action: 'pause' })
  assert.equal(pauseRes.status, 200, pauseRes.raw)
  snap = pauseRes.body.data as IdeDebugSnapshot
  assert.equal(snap.paused, true, JSON.stringify(snap))
  assert.ok(snap.callFrames.length >= 1, JSON.stringify(snap))
  for (const frame of snap.callFrames) {
    assert.ok(frame.lineNumber >= 1 && frame.columnNumber >= 1, JSON.stringify(frame))
    assert.ok(frame.url.length > 0, `paused call frame should recover its script URL: ${JSON.stringify(frame)}`)
  }
  const resume3 = await debugAction(app, started.id, { action: 'resume' })
  assert.equal(resume3.status, 200, resume3.raw)
  assert.equal((resume3.body.data as IdeDebugSnapshot).paused, false)

  // Cancel closes the inspector WebSocket and clears live debugger state.
  const canceled = await api(app, 'POST', `/studio/projects/${PROJECT_ID}/ide/runs/${started.id}/cancel`)
  assert.equal(canceled.status, 200, canceled.raw)
  assert.equal(canceled.body.data.status, 'canceled')
  const afterCancelRes = await api(app, 'GET', `/studio/projects/${PROJECT_ID}/ide/runs/${started.id}/debug`)
  assert.equal(afterCancelRes.status, 200, afterCancelRes.raw)
  const afterCancel = afterCancelRes.body.data as IdeDebugSnapshot
  assert.equal(afterCancel.runActive, false)
  assert.equal(afterCancel.runStatus, 'canceled')
  assert.equal(afterCancel.connected, false)
  assert.equal(afterCancel.connecting, false)
  assert.equal(afterCancel.paused, false)
  assert.deepEqual(afterCancel.callFrames, [])
  assert.deepEqual(afterCancel.breakpoints, [])
  const connectAfterCancel = await debugAction(app, started.id, { action: 'connect' })
  assert.equal(connectAfterCancel.status, 409, connectAfterCancel.raw)
  assert.equal(connectAfterCancel.body.error.code, 'INVALID_STATE_TRANSITION')
})

test('embedded debugger closes cleanly when a debug run exits and rejects non-debug runs', async (t) => {
  const harness = await createHarness(t)
  const { app } = harness
  const config = await readConfig(app, `?conversationId=${CONVERSATION_ID}`)
  const exitCandidate = config.debugCandidates.find((item) => item.entry === 'debug-exit.js')
  assert.ok(exitCandidate)

  const started = await startRun(app, {
    kind: 'debug',
    candidateId: exitCandidate!.id,
    conversationId: CONVERSATION_ID,
    timeoutMs: 20_000,
  })
  let running = started
  await waitUntil(async () => {
    running = await getRun(app, started.id)
    return running.inspector !== null || TERMINAL_STATUSES.has(running.status)
  }, 15_000, 'debug-exit inspector endpoint')
  assert.equal(running.status, 'running', JSON.stringify(running))
  assert.ok(running.inspector, running.output)

  const connected = await debugAction(app, started.id, { action: 'connect' })
  assert.equal(connected.status, 200, connected.raw)
  assert.equal((connected.body.data as IdeDebugSnapshot).connected, true)
  assert.equal((connected.body.data as IdeDebugSnapshot).paused, true, connected.raw)

  const resumed = await debugAction(app, started.id, { action: 'resume' })
  assert.equal(resumed.status, 200, resumed.raw)
  const final = await waitForTerminal(app, started.id)
  assert.equal(final.status, 'passed', JSON.stringify(final))
  assert.ok(final.output.includes('DEBUG-EXIT exit'), final.output)

  const afterRes = await api(app, 'GET', `/studio/projects/${PROJECT_ID}/ide/runs/${started.id}/debug`)
  assert.equal(afterRes.status, 200, afterRes.raw)
  const after = afterRes.body.data as IdeDebugSnapshot
  assert.equal(after.runActive, false)
  assert.equal(after.runStatus, 'passed')
  assert.equal(after.connected, false)
  assert.equal(after.connecting, false)
  assert.equal(after.paused, false)
  assert.deepEqual(after.callFrames, [])
  assert.deepEqual(after.breakpoints, [])

  const connectAfterEnd = await debugAction(app, started.id, { action: 'connect' })
  assert.equal(connectAfterEnd.status, 409, connectAfterEnd.raw)
  assert.equal(connectAfterEnd.body.error.code, 'INVALID_STATE_TRANSITION')

  // Non-debug runs do not expose the debugger surface.
  const testRun = await startRun(app, {
    kind: 'test',
    candidateId: 'npm:test',
    conversationId: CONVERSATION_ID,
  })
  const testFinal = await waitForTerminal(app, testRun.id)
  assert.equal(testFinal.status, 'passed', JSON.stringify(testFinal))
  const testDebug = await api(app, 'GET', `/studio/projects/${PROJECT_ID}/ide/runs/${testRun.id}/debug`)
  assert.equal(testDebug.status, 400, testDebug.raw)
  assert.equal(testDebug.body.error.code, 'VALIDATION_ERROR')
  const testAction = await debugAction(app, testRun.id, { action: 'connect' })
  assert.equal(testAction.status, 400, testAction.raw)
  assert.equal(testAction.body.error.code, 'VALIDATION_ERROR')
})

// ---------------------------------------------------------------------------
// Scope, membership, worktrees and roles
// ---------------------------------------------------------------------------

test('enforces conversation membership and worktree containment; runs inside a linked worktree', async (t) => {
  const harness = await createHarness(t)
  const { app } = harness

  // Conversation membership: CNV-IDE-OTHER does not include PRJ-IDE.
  const foreignConfig = await api(
    app,
    'GET',
    `/studio/projects/${PROJECT_ID}/ide/config?conversationId=${OTHER_CONVERSATION_ID}`,
  )
  assert.equal(foreignConfig.status, 422, foreignConfig.raw)
  assert.equal(foreignConfig.body.error.code, 'TARGET_SCOPE_MISMATCH')
  const foreignRun = await api(app, 'POST', `/studio/projects/${PROJECT_ID}/ide/runs`, {
    body: { kind: 'test', candidateId: 'npm:test', conversationId: OTHER_CONVERSATION_ID },
  })
  assert.equal(foreignRun.status, 422, foreignRun.raw)
  const foreignList = await api(
    app,
    'GET',
    `/studio/projects/${PROJECT_ID}/ide/runs?conversationId=${OTHER_CONVERSATION_ID}`,
  )
  assert.equal(foreignList.status, 422, foreignList.raw)

  // Worktree id traversal / unknown ids are rejected.
  for (const badId of ['../outside', '..', 'C:\\Windows', 'wt-missing']) {
    const bad = await api(
      app,
      'GET',
      `/studio/projects/${PROJECT_ID}/ide/config?conversationId=${CONVERSATION_ID}&worktreeId=${encodeURIComponent(badId)}`,
    )
    assert.equal(bad.status, 403, `${badId}: ${bad.raw}`)
    assert.equal(bad.body.error.code, 'PATH_NOT_ALLOWED')
  }

  // Create one controlled linked worktree inside worktree_root.
  const worktreeDir = path.join(harness.worktreeRoot, 'wt-ide')
  git(harness.repo, ['worktree', 'add', worktreeDir, '-b', 'wt-ide-test'])
  const worktreeReal = fs.realpathSync.native(worktreeDir)
  const worktreeId = worktreeIdForPath(worktreeReal)
  fs.writeFileSync(
    path.join(worktreeReal, 'package.json'),
    JSON.stringify(
      {
        name: 'ide-fixture-worktree',
        version: '1.0.0',
        private: true,
        scripts: { 'test:wt': 'node wt-runner.mjs' },
      },
      null,
      2,
    ),
    'utf8',
  )
  fs.writeFileSync(
    path.join(worktreeReal, 'wt-runner.mjs'),
    "console.log('WT-ONLY-MARKER cwd=' + process.cwd())\nconsole.log('# tests 1')\nconsole.log('# pass 1')\nconsole.log('# fail 0')\n",
    'utf8',
  )

  // Project root config does not see worktree-only scripts.
  const rootConfig = await readConfig(app, `?conversationId=${CONVERSATION_ID}`)
  assert.ok(!rootConfig.testCandidates.some((item) => item.id === 'npm:test:wt'))

  const wtConfig = await readConfig(
    app,
    `?conversationId=${CONVERSATION_ID}&worktreeId=${encodeURIComponent(worktreeId)}`,
  )
  assert.equal(wtConfig.root.kind, 'worktree')
  assert.equal(wtConfig.root.worktreeId, worktreeId)
  assert.ok(wtConfig.testCandidates.some((item) => item.id === 'npm:test:wt'))

  const started = await startRun(app, {
    kind: 'test',
    candidateId: 'npm:test:wt',
    conversationId: CONVERSATION_ID,
    worktreeId,
  })
  assert.equal(started.root.kind, 'worktree')
  assert.equal(started.worktreeId, worktreeId)
  const final = await waitForTerminal(app, started.id)
  assert.equal(final.status, 'passed', JSON.stringify(final))
  assert.ok(final.output.includes('WT-ONLY-MARKER'), final.output)
  const cwdMatch = /cwd=([^\r\n]+)/.exec(final.output)
  assert.ok(cwdMatch)
  assert.equal(fs.realpathSync.native(cwdMatch[1]!.trim()), worktreeReal)
  assert.notEqual(fs.realpathSync.native(cwdMatch[1]!.trim()), harness.repo)

  // The 'main' alias explicitly binds the project root.
  const mainConfig = await readConfig(app, `?conversationId=${CONVERSATION_ID}&worktreeId=main`)
  assert.equal(mainConfig.root.kind, 'project')
  assert.ok(mainConfig.testCandidates.some((item) => item.id === 'npm:test'))

  // A real linked worktree created outside worktree_root is out of scope even
  // though Git knows about it.
  const outsideDir = path.join(harness.outsideRoot, 'wt-outside')
  git(harness.repo, ['worktree', 'add', outsideDir, '-b', 'wt-outside-test'])
  const outsideId = worktreeIdForPath(fs.realpathSync.native(outsideDir))
  const outsideConfig = await api(
    app,
    'GET',
    `/studio/projects/${PROJECT_ID}/ide/config?conversationId=${CONVERSATION_ID}&worktreeId=${encodeURIComponent(outsideId)}`,
  )
  assert.equal(outsideConfig.status, 403, outsideConfig.raw)
  assert.equal(outsideConfig.body.error.code, 'PATH_NOT_ALLOWED')
  const outsideRun = await api(app, 'POST', `/studio/projects/${PROJECT_ID}/ide/runs`, {
    body: {
      kind: 'test',
      candidateId: 'npm:test',
      conversationId: CONVERSATION_ID,
      worktreeId: outsideId,
    },
  })
  assert.equal(outsideRun.status, 403, outsideRun.raw)
})

test('agent role cannot start, cancel or configure runs but can read config and history', async (t) => {
  const harness = await createHarness(t)
  const { app } = harness

  const agentConfig = await api(app, 'GET', `/studio/projects/${PROJECT_ID}/ide/config`, { role: 'agent' })
  assert.equal(agentConfig.status, 200, agentConfig.raw)
  const agentList = await api(app, 'GET', `/studio/projects/${PROJECT_ID}/ide/runs`, { role: 'agent' })
  assert.equal(agentList.status, 200, agentList.raw)

  const agentStart = await api(app, 'POST', `/studio/projects/${PROJECT_ID}/ide/runs`, {
    role: 'agent',
    body: { kind: 'test', candidateId: 'npm:test', conversationId: CONVERSATION_ID },
  })
  assert.equal(agentStart.status, 403, agentStart.raw)
  const agentPut = await api(app, 'PUT', `/studio/projects/${PROJECT_ID}/ide/config`, {
    role: 'agent',
    body: { customCommands: [] },
  })
  assert.equal(agentPut.status, 403, agentPut.raw)

  const started = await startRun(app, {
    kind: 'test',
    candidateId: 'npm:test',
    conversationId: CONVERSATION_ID,
  })
  const agentCancel = await api(app, 'POST', `/studio/projects/${PROJECT_ID}/ide/runs/${started.id}/cancel`, {
    role: 'agent',
  })
  assert.equal(agentCancel.status, 403, agentCancel.raw)
  const agentRead = await api(app, 'GET', `/studio/projects/${PROJECT_ID}/ide/runs/${started.id}`, {
    role: 'agent',
  })
  assert.equal(agentRead.status, 200, agentRead.raw)
  const final = await waitForTerminal(app, started.id)
  assert.equal(final.status, 'passed')
})

test('full app auth blocks agent token writes, allows operator runs and keeps secrets out of responses', async (t) => {
  const root = makeTempDir('relay-ide-app-')
  const repo = createTempGitRepo(root, 'app-project')
  writeFixtureProject(repo)
  const operatorToken = 'operator-ide-app-token-value'
  const studioSecret = 'studio-ide-app-secret-value'
  const instance = await createTestApp(root, { authToken: operatorToken })
  t.after(instance.close)
  await instance.app.ready()

  const db = instance.services.db
  const now = new Date().toISOString()
  db.prepare(
    `INSERT INTO projects(
      id, code, name, name_en, path, branch, writer_lock, allowed_harnesses_json,
      worktree_root, auto_cross_review, policy, policy_en, last_commit, last_activity, created_at, updated_at
    ) VALUES ('PRJ-APP-IDE', 'AID', 'App IDE', 'App IDE', ?, 'main', NULL, '["PI"]', ?, 0, '', '', '', '', ?, ?)`,
  ).run(repo, instance.env.worktreesRoot, now, now)
  db.prepare(
    `INSERT INTO work_conversations(
      id, code, title, title_en, space_id, primary_project_id, kind, state, revision,
      active_mission_id, created_at, updated_at, archived_at, canceled_at
    ) VALUES ('CNV-APP-IDE', 'CNV-APP-IDE', 'App IDE', 'App IDE', NULL, 'PRJ-APP-IDE', 'solo', 'active', 0, NULL, ?, ?, NULL, NULL)`,
  ).run(now, now)
  db.prepare(
    'INSERT INTO studio_conversations(cid, protocol, created_at, upgraded_at) VALUES (?, 1, ?, NULL)',
  ).run('CNV-APP-IDE', now)
  db.prepare(
    `INSERT INTO work_conversation_members(
      id, work_conversation_id, project_id, custom_agent_id, display_name, role_label, state, created_at, updated_at
    ) VALUES ('MEM-APP-IDE', 'CNV-APP-IDE', 'PRJ-APP-IDE', NULL, 'App IDE', '', 'active', ?, ?)`,
  ).run(now, now)

  const agentToken = deriveAgentToken(operatorToken)
  const injectWith = (token: string, method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown, key = true) =>
    instance.app.inject({
      method,
      url: `${BASE}${url}`,
      headers: {
        authorization: `Bearer ${token}`,
        ...(key && (method === 'POST' || method === 'PUT') ? { 'idempotency-key': idempotencyKey('app') } : {}),
      },
      ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}),
    })
  const runUrl = '/studio/projects/PRJ-APP-IDE/ide/runs'
  const startBody = { kind: 'test', candidateId: 'npm:test:env', conversationId: 'CNV-APP-IDE' }

  const noToken = await instance.app.inject({ method: 'GET', url: `${BASE}/studio/projects/PRJ-APP-IDE/ide/config` })
  assert.equal(noToken.statusCode, 401, noToken.body)

  const agentConfig = await injectWith(agentToken, 'GET', '/studio/projects/PRJ-APP-IDE/ide/config?conversationId=CNV-APP-IDE')
  assert.equal(agentConfig.statusCode, 200, agentConfig.body)
  assert.equal(agentConfig.body.includes(operatorToken), false)

  const agentStart = await injectWith(agentToken, 'POST', runUrl, startBody)
  assert.equal(agentStart.statusCode, 403, agentStart.body)
  assert.equal(agentStart.json().error.code, 'FORBIDDEN')
  const agentPut = await injectWith(agentToken, 'PUT', '/studio/projects/PRJ-APP-IDE/ide/config', { customCommands: [] })
  assert.equal(agentPut.statusCode, 403, agentPut.body)

  // Start with the operator token while a control-plane token is present in
  // the host environment; the child must not inherit it.
  const previousToken = process.env.RELAY_AUTH_TOKEN
  const previousStudioKey = process.env.MATRIX_STUDIO_KEY_TEST
  process.env.RELAY_AUTH_TOKEN = operatorToken
  process.env.MATRIX_STUDIO_KEY_TEST = studioSecret
  try {
    const started = await injectWith(operatorToken, 'POST', runUrl, startBody)
    assert.equal(started.statusCode, 201, started.body)
    const runId = started.json().data.id as string
    let latest: any = null
    const deadline = Date.now() + 20_000
    while (Date.now() < deadline) {
      const read = await injectWith(agentToken, 'GET', `${runUrl}/${runId}`)
      assert.equal(read.statusCode, 200, read.body)
      latest = read.json().data
      if (TERMINAL_STATUSES.has(latest.status)) break
      await delay(60)
    }
    assert.equal(latest.status, 'passed', JSON.stringify(latest))
    assert.ok(latest.output.includes('ENV-SANITIZED-DONE'), latest.output)
    assert.ok(latest.output.includes('ENV RELAY_AUTH_TOKEN=<unset>'), latest.output)
    assert.ok(latest.output.includes('ENV MATRIX_STUDIO_KEY_TEST=<unset>'), latest.output)
    assert.equal(latest.output.includes(operatorToken), false)
    assert.equal(latest.output.includes(studioSecret), false)
    const readText = JSON.stringify(latest)
    assert.equal(readText.includes(operatorToken), false)
    assert.equal(readText.includes(studioSecret), false)

    const agentCancel = await injectWith(agentToken, 'POST', `${runUrl}/${runId}/cancel`)
    assert.equal(agentCancel.statusCode, 403, agentCancel.body)
    const operatorCancel = await injectWith(operatorToken, 'POST', `${runUrl}/${runId}/cancel`)
    assert.equal(operatorCancel.statusCode, 200, operatorCancel.body)
    assert.equal(operatorCancel.json().data.status, 'passed')
  } finally {
    if (previousToken === undefined) delete process.env.RELAY_AUTH_TOKEN
    else process.env.RELAY_AUTH_TOKEN = previousToken
    if (previousStudioKey === undefined) delete process.env.MATRIX_STUDIO_KEY_TEST
    else process.env.MATRIX_STUDIO_KEY_TEST = previousStudioKey
  }
})
