// Opt-in real-engine verification of the new Matrix Studio browser UI and
// engineering task chain. It registers a temporary Git repository through the
// Studio UI, selects it, sends a real PI or DSH engineering task, authorizes the
// real plan through the Plan view, waits for execution, and verifies the
// projected evidence and isolated worktree result.
//
//   RELAY_REAL_ENGINES=1 node tests/e2e/studio-real-engine.mjs
//   RELAY_REAL_ENGINES=1 RELAY_STUDIO_REAL_HARNESS=PI node tests/e2e/studio-real-engine.mjs
//
// Both PI and DSH are verified end-to-end on the default UI project policy:
//   RELAY_REAL_ENGINES=1 RELAY_STUDIO_REAL_HARNESS=DSH node tests/e2e/studio-real-engine.mjs
//   RELAY_REAL_ENGINES=1 RELAY_STUDIO_REAL_HARNESS=PI  node tests/e2e/studio-real-engine.mjs
//
// The test never builds into or rewrites the shared frontend/dist: it builds the
// current frontend sources into its own temporary webDir. Backend runs from
// TypeScript sources in a child process with isolated data/worktree/log roots.
// It never reads credential files itself and never touches the user's projects.
// The real engine uses its normal machine configuration and writes only inside
// the isolated worktree created by the backend. It runs at most once.

import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isolatedEnv, launchBrowser } from '../ui/lib/harness.mjs'

if (process.env.RELAY_REAL_ENGINES !== '1') {
  console.log(
    'SKIP studio-real-engine: set RELAY_REAL_ENGINES=1 to run a real PI/DSH engineering task',
  )
  process.exit(0)
}

const here = fileURLToPath(new URL('.', import.meta.url))
const repoRoot = resolve(here, '..', '..')
const frontendDir = join(repoRoot, 'frontend')
const backendDir = join(repoRoot, 'backend')
const sharedDistIndex = join(frontendDir, 'dist', 'index.html')

const harness = (process.env.RELAY_STUDIO_REAL_HARNESS ?? 'PI').trim().toUpperCase()
if (!['PI', 'DSH'].includes(harness)) {
  console.error('RELAY_STUDIO_REAL_HARNESS must be PI or DSH')
  process.exit(2)
}
const targetName = harness === 'PI' ? 'Pi' : 'DSH'
const targetKey = harness === 'PI' ? 'eng-pi' : 'eng-dsh'
const projectCode = 'OKREPO'
const projectName = 'Studio Real OK Repo'
const pointTimeoutMs = Number(process.env.RELAY_REAL_TIMEOUT_MS ?? 300_000)
const executionTimeoutMs = Number(
  process.env.RELAY_REAL_EXECUTION_TIMEOUT_MS ?? 10 * 60_000,
)

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
}

function withTimeout(promise, ms) {
  let timer
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((resolveTimeout) => {
      timer = setTimeout(resolveTimeout, ms)
    }),
  ])
}

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode) return
  const closed = new Promise((resolveClosed) => child.once('close', resolveClosed))
  if (child.stdin && !child.stdin.destroyed) {
    try {
      child.stdin.write('shutdown\n')
      child.stdin.end()
    } catch {
      // fall through to forced termination
    }
    if (await withTimeout(closed.then(() => true), 4_000)) return
  }
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
    await withTimeout(closed, 5_000)
    return
  }
  try {
    child.kill('SIGTERM')
  } catch {
    // already exited
  }
  if (await withTimeout(closed.then(() => true), 3_000)) return
  try {
    child.kill('SIGKILL')
  } catch {
    // already exited
  }
  await withTimeout(closed, 2_000)
}

function buildIsolatedFrontend(root) {
  const webDir = join(root, 'web')
  const viteBin = join(frontendDir, 'node_modules', 'vite', 'bin', 'vite.js')
  if (!existsSync(viteBin)) {
    throw new Error(`Vite is missing at ${viteBin}; run npm --prefix frontend install.`)
  }
  const sharedBefore = existsSync(sharedDistIndex) ? statSync(sharedDistIndex).mtimeMs : null
  console.log('[studio-real-engine] building isolated frontend into temp webDir ...')
  const result = spawnSync(
    process.execPath,
    [viteBin, 'build', '--outDir', webDir, '--emptyOutDir', '--logLevel', 'warn'],
    {
      cwd: frontendDir,
      env: process.env,
      stdio: 'inherit',
      windowsHide: true,
    },
  )
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(`Isolated frontend build failed with exit code ${result.status}`)
  }
  if (!existsSync(join(webDir, 'index.html'))) {
    throw new Error('Isolated frontend build did not produce index.html')
  }
  if (sharedBefore !== null) {
    const sharedAfter = existsSync(sharedDistIndex) ? statSync(sharedDistIndex).mtimeMs : null
    assert.equal(sharedAfter, sharedBefore, 'shared frontend/dist must not be overwritten')
  }
  return webDir
}

function makeTempRepo(root) {
  const repo = join(root, 'repos', 'studio-real-ok')
  mkdirSync(repo, { recursive: true })
  writeFileSync(join(repo, 'README.md'), '# Studio Real OK Repo\n\nTemporary repository.\n', 'utf8')
  writeFileSync(join(repo, 'baseline.txt'), 'baseline\n', 'utf8')
  const env = isolatedEnv(root)
  const git = (...args) =>
    execFileSync('git', args, { cwd: repo, env, encoding: 'utf8', stdio: 'pipe' }).trim()
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 'Studio Real E2E')
  git('config', 'user.email', 'studio-real-e2e@example.test')
  git('add', '.')
  git('commit', '-q', '-m', 'initial')
  return { repo: realpathSync.native(repo), head: git('rev-parse', 'HEAD') }
}

function childEnvironment() {
  const env = { ...process.env }
  for (const key of [
    'RELAY_DB_PATH',
    'RELAY_DATA_DIR',
    'RELAY_PORT',
    'RELAY_HOST',
    'RELAY_WEB_DIR',
    'RELAY_WORKTREES_ROOT',
    'RELAY_ALLOWED_WORKTREE_ROOTS',
    'RELAY_PI_COMMAND',
    'RELAY_DSH_COMMAND',
    'RELAY_OPENCODE_COMMAND',
    'RELAY_AUTH_TOKEN',
    'RELAY_COORDINATOR',
    'RELAY_MEDIATOR_COMMAND',
    'RELAY_INTEGRATION_RUNNER',
    'RELAY_INTEGRATION_REQUIRED',
    'RELAY_PROBE_ON_START',
    'RELAY_PROBE_INTERVAL_SEC',
    'DSH_PERMISSION_MODE',
  ]) {
    delete env[key]
  }
  return env
}

async function startServer(root, webDir) {
  const dataDir = join(root, 'data')
  const worktreesRoot = join(dataDir, 'worktrees')
  const appUrl = pathToFileURL(join(backendDir, 'src', 'app.ts')).href
  const options = {
    dataDir,
    worktreesRoot,
    allowedWorktreeRoots: [worktreesRoot],
    artifactsDir: join(dataDir, 'artifacts'),
    logsDir: join(dataDir, 'logs'),
    tempDir: join(dataDir, 'tmp'),
    host: '127.0.0.1',
    port: 0,
    probeOnStart: false,
    probeIntervalSec: 0,
    probeTimeoutMs: 5_000,
    coordinatorEnabled: false,
    logger: false,
    webDir,
  }
  const serverSource = `import { createRelayApp } from ${JSON.stringify(appUrl)}

const instance = await createRelayApp(${JSON.stringify(options, null, 2)})
try {
  const address = await instance.app.listen({ host: '127.0.0.1', port: 0 })
  process.stdout.write('STUDIO_REAL_SERVER_READY ' + JSON.stringify({ url: address }) + '\\n')
} catch (error) {
  console.error(error)
  process.exit(1)
}
let closing = false
const shutdown = async () => {
  if (closing) return
  closing = true
  try {
    await instance.close()
  } catch (error) {
    console.error(error)
  }
  process.exit(0)
}
process.on('SIGTERM', () => { void shutdown() })
process.on('SIGINT', () => { void shutdown() })
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  if (chunk.includes('shutdown')) void shutdown()
})
process.stdin.on('end', () => { void shutdown() })
`
  const scriptPath = join(root, 'studio-real-server.mjs')
  writeFileSync(scriptPath, serverSource, 'utf8')
  const child = spawn(process.execPath, ['--import', 'tsx', scriptPath], {
    cwd: backendDir,
    env: childEnvironment(),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => {
    stdout += chunk.toString('utf8')
  })
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8')
  })
  const ready = new Promise((resolveReady, rejectReady) => {
    let settled = false
    let timer
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn(value)
    }
    timer = setTimeout(
      () =>
        finish(
          rejectReady,
          new Error(
            `Timed out starting backend.\nstdout: ${stdout.slice(-2000)}\nstderr: ${stderr.slice(-2000)}`,
          ),
        ),
      30_000,
    )
    timer.unref?.()
    const scan = () => {
      const match = stdout.match(/STUDIO_REAL_SERVER_READY ([^\r\n]+)/)
      if (!match) return
      try {
        const parsed = JSON.parse(match[1])
        if (typeof parsed.url === 'string') finish(resolveReady, parsed.url)
      } catch {
        // wait for a complete line
      }
    }
    child.stdout.on('data', scan)
    child.once('error', (error) => finish(rejectReady, error))
    child.once('exit', (code, signal) => {
      finish(
        rejectReady,
        new Error(
          `Backend exited before ready (code=${code}, signal=${signal}).\n` +
            `stdout: ${stdout.slice(-2000)}\nstderr: ${stderr.slice(-2000)}`,
        ),
      )
    })
  })
  try {
    const url = await ready
    return { child, url, logs: () => ({ stdout, stderr }) }
  } catch (error) {
    await stopChild(child)
    throw error
  }
}

async function main() {
  const scratchParent = (() => {
    const parent = resolve(process.env.RELAY_TEST_ROOT || tmpdir())
    mkdirSync(parent, { recursive: true })
    return realpathSync.native(parent)
  })()
  const root = mkdtempSync(join(scratchParent, 'relay-studio-real-engine-'))
  const cleanupRoot = () => {
    try {
      if (!existsSync(root)) return
      if (dirname(root) !== scratchParent || !basename(root).startsWith('relay-studio-real-engine-')) return
      if (realpathSync.native(root) !== root) return
      rmSync(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 200 })
    } catch {
      // best-effort scratch cleanup
    }
  }

  let serverChild
  let browser
  let context
  let baseUrl = ''
  let getServerLogs = () => ({ stdout: '', stderr: '' })
  const pageErrors = []
  const consoleErrors = []

  async function apiRequest(method, path, { body, headers = {}, expectStatus } = {}) {
    const response = await fetch(`${baseUrl}/api/v1${path}`, {
      method,
      headers: {
        accept: 'application/json',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    const text = await response.text()
    if (expectStatus !== undefined && response.status !== expectStatus) {
      throw new Error(
        `${method} ${path} expected HTTP ${expectStatus}, got ${response.status}: ${text.slice(0, 1200)}`,
      )
    }
    let payload
    try {
      payload = JSON.parse(text)
    } catch {
      throw new Error(`${method} ${path} returned non-JSON (HTTP ${response.status}): ${text.slice(0, 800)}`)
    }
    if (!payload || payload.ok !== true) {
      throw new Error(`${method} ${path} failed (HTTP ${response.status}): ${text.slice(0, 1200)}`)
    }
    return payload.data
  }

  async function getView(conversationId) {
    return apiRequest('GET', `/conversations/${encodeURIComponent(conversationId)}`, {
      expectStatus: 200,
    })
  }

  async function waitForView(conversationId, predicate, label, timeoutMs) {
    const deadline = Date.now() + timeoutMs
    let last = null
    while (Date.now() < deadline) {
      last = await getView(conversationId)
      if (predicate(last)) return last
      await sleep(600)
    }
    throw new Error(
      `Timed out waiting for ${label}. Last projection: ${JSON.stringify(
        {
          conversation: last?.conversation
            ? { state: last.conversation.state, revision: last.conversation.revision }
            : null,
          plan: last?.plan
            ? { id: last.plan.id, state: last.plan.state, authorized: last.plan.authorized }
            : null,
          activeAttemptIds: last?.activeAttemptIds,
          attempts: (last?.attempts ?? []).map((attempt) => ({
            id: attempt.id,
            outcome: attempt.outcome,
            harness: attempt.harness,
            turnMode: attempt.configSnapshot?.turnMode,
          })),
          items: (last?.items ?? []).slice(-6).map((item) => ({
            sourceType: item.sourceType,
            body: String(item.body ?? '').slice(0, 500),
          })),
        },
        null,
        2,
      ).slice(0, 6000)}`,
    )
  }

  function buildTaskBody() {
    const plan = {
      summary: '在临时仓库创建内容为 OK 的 OK.txt',
      steps: [
        {
          key: 'write-ok-file',
          projectCode,
          access: 'write',
          dependsOn: [],
          title: '创建 OK.txt',
          description:
            '在隔离工作树根目录创建文件 OK.txt，内容为 OK（可带结尾换行）。只创建这个文件，不要修改其他文件。完成后读取 OK.txt 确认内容。',
          acceptance: ['OK.txt 存在且内容为 OK'],
        },
      ],
    }
    return [
      '请完成这个最小工程任务：在当前仓库根目录创建文件 OK.txt，内容恰好为 OK。不要修改其他文件。',
      '先只读检查当前仓库，然后按下面的 v5-plan 内容生成可授权方案，只输出一个 ```json v5-plan 代码块（步骤内容需与下面保持一致）：',
      '```json v5-plan',
      JSON.stringify(plan, null, 2),
      '```',
    ].join('\n')
  }

  try {
    const webDir = buildIsolatedFrontend(root)
    const { repo, head: sourceHeadBefore } = makeTempRepo(root)
    const server = await startServer(root, webDir)
    serverChild = server.child
    baseUrl = server.url
    getServerLogs = server.logs

    browser = await launchBrowser(false)
    context = await browser.newContext({
      baseURL: baseUrl,
      viewport: { width: 1440, height: 950 },
      reducedMotion: 'reduce',
      locale: 'zh-CN',
    })
    const page = await context.newPage()
    page.setDefaultTimeout(20_000)
    page.on('pageerror', (error) => pageErrors.push(String(error)))
    page.on('console', (message) => {
      if (message.type() === 'error') consoleErrors.push(message.text())
    })

    // 1. New Studio UI fresh session.
    await page.goto('/#/conversations', { waitUntil: 'domcontentloaded' })
    await page.locator('#bar').waitFor({ state: 'visible' })
    await page.locator('.new-thread').waitFor({ state: 'visible' })
    await page.getByRole('heading', { level: 1, name: '从哪里开始？' }).waitFor({ state: 'visible' })
    assert.equal(
      await page.evaluate(() => window.localStorage.getItem('relay.ui')),
      null,
      'new Studio UI must not request the legacy V5 fallback',
    )

    // 2. Register the temporary Git project through the Studio UI.
    let addProject = page.locator('#hNav [data-action="add-project"]').first()
    if (!(await addProject.isVisible().catch(() => false))) {
      addProject = page.locator('#navRail [data-action="add-project"]').first()
      if (!(await addProject.isVisible().catch(() => false))) {
        await page.locator('#bar [data-action="nav"]').first().click()
      }
      addProject = page.locator('#hNav [data-action="add-project"]').first()
    }
    await addProject.waitFor({ state: 'visible' })
    await addProject.click()
    const dialog = page.locator('dialog.project-create')
    await dialog.waitFor({ state: 'visible' })
    await dialog.locator('input[name="projectCode"]').fill(projectCode)
    await dialog.locator('input[name="projectName"]').fill(projectName)
    await dialog.locator('input[name="projectPath"]').fill(repo)
    await dialog.locator('button[type="submit"]').click()
    await dialog.waitFor({ state: 'hidden' })

    const projectRow = page.locator(`#hNav [data-action="filter"][data-name="${projectCode}"]`).first()
    await projectRow.waitFor({ state: 'visible' })
    const projects = await apiRequest('GET', '/projects', { expectStatus: 200 })
    const project = projects.items.find((entry) => entry.code === projectCode)
    assert.ok(project?.id, 'registered project should be readable through the API')

    // The project keeps the default policy registered by the Studio UI
    // (PI, DSH, OPENCODE). The explicit engine target must choose its harness
    // without any API-side project policy tweak.

    // 3. Select the project in the new-session composer.
    await page.locator('.conv-repo-pick').click()
    const projectPop = page.locator('.conv-pop--project')
    await projectPop.waitFor({ state: 'visible' })
    const projectChoice = projectPop
      .locator('.conv-pop-item--project')
      .filter({ hasText: projectCode })
      .first()
    await projectChoice.waitFor({ state: 'visible' })
    await projectChoice.click()
    await projectPop.locator('.conv-repo-apply').click()
    await page.waitForFunction(
      (code) => (document.querySelector('.conv-repo-pick')?.textContent ?? '').includes(code),
      projectCode,
    )

    // 4. Select the real engine target (Pi / DSH).
    await page.locator('.conv-recipient').click()
    const recipientPop = page.locator('.conv-pop--recipient')
    await recipientPop.waitFor({ state: 'visible' })
    // Engines are left-rail tabs; their models/task entries are selectable rows.
    const engineTab = recipientPop.getByRole('tab', { name: targetName, exact: true })
    await engineTab.waitFor({ state: 'visible' })
    await engineTab.click()
    const engineRow = recipientPop
      .locator('.conv-recipient-row')
      .filter({ hasText: '工程任务' })
      .first()
    await engineRow.waitFor({ state: 'visible' })
    await engineRow.click()
    await page.waitForFunction(
      (expected) => (document.querySelector('.conv-recipient')?.textContent ?? '').includes(expected),
      targetName,
    )

    // 5. Switch the task route to auto (modify -> plan -> authorize -> execute).
    await page.locator('.conv-mode').waitFor({ state: 'visible' })
    await page.locator('.conv-mode').click()
    const intentPop = page.locator('.conv-pop--intent')
    await intentPop.waitFor({ state: 'visible' })
    await intentPop.locator('.conv-pop-item').filter({ hasText: '按需审批' }).first().click()
    await page.waitForFunction(
      () => (document.querySelector('.conv-mode')?.textContent ?? '').includes('按需审批'),
    )

    const taskBody = buildTaskBody()
    await page.locator('#message').fill(taskBody)
    const sendButton = page.locator('.conv-sendbar .send').first()
    await sendButton.waitFor({ state: 'visible' })
    assert.equal(await sendButton.isDisabled(), false, 'task send button should be enabled')
    await sendButton.click()
    await page.waitForURL(/#\/conversations\/CNV-/, { timeout: 30_000 })
    const conversationId = new URL(page.url()).hash.split('?')[0].split('/').pop()
    assert.ok(conversationId?.startsWith('CNV-'), `unexpected conversation id: ${conversationId}`)

    // 6. Real engine plans first; the plan must reach proposed with no writes.
    let proposed = await waitForView(
      conversationId,
      (view) =>
        (view.plan?.state === 'proposed' && view.activeAttemptIds.length === 0) ||
        (view.items ?? []).some((item) => item.sourceType === 'plan_rejected') ||
        (view.attempts ?? []).some(
          (attempt) => attempt.outcome === 'failed' || attempt.outcome === 'canceled',
        ),
      'real engine proposed plan',
      pointTimeoutMs,
    )
    const rejected = proposed.items.find((item) => item.sourceType === 'plan_rejected')
    if (rejected) throw new Error(`Real ${harness} plan was rejected: ${rejected.body}`)
    if (proposed.plan?.state !== 'proposed') {
      throw new Error(
        `Real ${harness} task did not propose a plan: ${JSON.stringify(
          {
            plan: proposed.plan,
            attempts: proposed.attempts,
            items: proposed.items.slice(-4),
          },
        ).slice(0, 4000)}`,
      )
    }
    assert.equal(proposed.studio.pendingReasons.includes('authorize'), true)
    const planningAttempt = proposed.attempts.find(
      (attempt) => attempt.configSnapshot?.turnMode === 'plan',
    )
    assert.ok(planningAttempt, 'real engine should have a completed planning attempt')
    assert.equal(planningAttempt.harness, harness, 'planning must use the explicit target engine')
    assert.equal(planningAttempt.configSnapshot?.readOnly, true)
    assert.equal(proposed.studio.planScope?.planId, proposed.plan.id)
    assert.equal(proposed.studio.planScope?.steps.length, 1)
    assert.equal(proposed.studio.planScope?.steps[0].projectId, project.id)
    assert.equal(proposed.studio.planScope?.steps[0].access, 'write')
    assert.ok(
      proposed.studio.permissions.every((permission) => permission.access === 'read'),
      'before authorization every project permission must stay read-only',
    )
    assert.ok(
      proposed.items.some(
        (item) => item.sourceType === 'user_input' && String(item.body ?? '').includes('OK.txt'),
      ),
      'task input should be projected into the timeline',
    )
    const planningReply = proposed.items
      .filter((item) => item.sourceType === 'attempt_reply')
      .at(-1)
    assert.ok(planningReply?.body?.trim(), 'real engine should produce a planning reply')
    assert.equal(existsSync(join(repo, 'OK.txt')), false, 'planning must not write into the source repo')

    // 7. Authorize through the Plan view in the browser UI.
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.locator('#bar').waitFor({ state: 'visible' })
    const planSwitch = page.locator('.conv-switch-btn').filter({ hasText: '计划' }).first()
    await planSwitch.waitFor({ state: 'visible' })
    await planSwitch.click()
    const planRoot = page.locator('.ev-plan-root')
    await planRoot.waitFor({ state: 'visible' })
    await page.waitForFunction(
      (needle) => (document.querySelector('.ev-plan-root')?.textContent ?? '').includes(needle),
      projectCode,
      { timeout: 15_000 },
    )
    const authorizeButton = planRoot
      .locator('.ev-plan-actions button')
      .filter({ hasText: '审阅并授权' })
      .first()
    await authorizeButton.waitFor({ state: 'visible' })
    await page.waitForFunction(
      () => {
        const button = [...document.querySelectorAll('.ev-plan-actions button')].find((node) =>
          (node.textContent ?? '').includes('审阅并授权'),
        )
        return Boolean(button && !button.disabled)
      },
      null,
      { timeout: 15_000 },
    )
    await authorizeButton.click()
    await waitForView(
      conversationId,
      (view) => view.plan?.authorized === true,
      'plan authorization via Plan view',
      pointTimeoutMs,
    )
    await page.waitForFunction(
      () => (document.querySelector('.ev-plan-root')?.textContent ?? '').includes('已授权'),
      null,
      { timeout: 15_000 },
    )

    // 8. Wait for real authorized execution and delivery projection.
    const executed = await waitForView(
      conversationId,
      (view) =>
        view.plan?.state === 'implemented' &&
        Boolean(view.currentDelivery) &&
        view.activeAttemptIds.length === 0,
      'authorized real engine execution',
      executionTimeoutMs,
    )
    const executeAttempt = (executed.attempts ?? []).find(
      (attempt) => attempt.configSnapshot?.turnMode === 'execute',
    )
    assert.ok(executeAttempt, 'authorized execution should create an execute attempt')
    assert.equal(executeAttempt.outcome, 'completed')
    assert.equal(executeAttempt.harness, harness)
    assert.equal(executeAttempt.configSnapshot?.readOnly, false)
    assert.ok(executeAttempt.headCommit, 'execute attempt should commit a checkpoint')
    assert.notEqual(executeAttempt.headCommit, executeAttempt.baseCommit)
    assert.ok(executeAttempt.worktree, 'execute attempt should expose its isolated worktree')
    const okFile = join(executeAttempt.worktree, 'OK.txt')
    assert.ok(existsSync(okFile), `OK.txt should exist in isolated worktree ${executeAttempt.worktree}`)
    assert.equal(readFileSync(okFile, 'utf8').trim(), 'OK', 'OK.txt content should be OK')

    // Source repository must stay untouched.
    const sourceEnv = isolatedEnv(root)
    const git = (...args) =>
      execFileSync('git', args, { cwd: repo, env: sourceEnv, encoding: 'utf8', stdio: 'pipe' }).trim()
    assert.equal(git('status', '--porcelain'), '', 'temporary source repo must remain clean')
    assert.equal(git('rev-parse', 'HEAD'), sourceHeadBefore, 'temporary source repo HEAD must not move')
    assert.equal(existsSync(join(repo, 'OK.txt')), false, 'OK.txt must only exist in the isolated worktree')

    // Delivery evidence projection.
    const delivery = executed.currentDelivery
    assert.equal(delivery.state, 'pending')
    assert.equal(delivery.evidence?.steps?.length, 1)
    const deliveryStep = delivery.evidence.steps[0]
    assert.equal(deliveryStep.projectId, project.id)
    assert.equal(deliveryStep.projectCode, projectCode)
    assert.equal(deliveryStep.access, 'write')
    assert.equal(deliveryStep.attemptId, executeAttempt.id)
    assert.equal(deliveryStep.commit, executeAttempt.headCommit)
    assert.ok(
      deliveryStep.files.some((file) => file.path === 'OK.txt'),
      `delivery evidence files should include OK.txt: ${JSON.stringify(deliveryStep.files)}`,
    )
    assert.equal(delivery.evidence.verification?.failed, 0)

    // Studio projection reflects the real authorization record, not a fixed read-only grant.
    assert.equal(executed.studio.planScope?.planId, proposed.plan.id)
    assert.equal(executed.studio.planScope?.steps[0].baseCommit.length > 0, true)
    const writePermission = executed.studio.permissions.find(
      (permission) => permission.projectId === project.id,
    )
    assert.equal(writePermission?.access, 'write')
    assert.equal(writePermission?.planId, proposed.plan.id)
    assert.deepEqual(writePermission?.allowedPaths, [])
    assert.equal(executed.studio.pendingReasons.includes('authorize'), false)

    // Evidence API: real change files and patch are available for this attempt.
    const evidenceFiles = await apiRequest(
      'GET',
      `/studio/conversations/${encodeURIComponent(conversationId)}/evidence/files?projectId=${encodeURIComponent(project.id)}&commit=${encodeURIComponent(executeAttempt.headCommit)}&attemptId=${encodeURIComponent(executeAttempt.id)}`,
      { expectStatus: 200 },
    )
    assert.ok(
      evidenceFiles.items.some((item) => item.path === 'OK.txt'),
      `evidence files should include OK.txt: ${JSON.stringify(evidenceFiles)}`,
    )
    const changeItem = executed.items.find(
      (item) =>
        item.kind === 'change' &&
        (item.payload?.attemptId === executeAttempt.id || item.sourceId === executeAttempt.id),
    )
    assert.ok(changeItem, 'timeline should include the attempt change item')
    assert.ok(
      String(changeItem.payload?.patch ?? '').includes('OK.txt'),
      'change item patch should mention OK.txt',
    )
    if (changeItem.payload?.patchHash) {
      const diff = await apiRequest(
        'GET',
        `/studio/conversations/${encodeURIComponent(conversationId)}/attempts/${encodeURIComponent(executeAttempt.id)}/diff?path=OK.txt&patchHash=${encodeURIComponent(changeItem.payload.patchHash)}`,
        { expectStatus: 200 },
      )
      assert.ok(
        diff.rows.some((row) => row.kind === 'add' && String(row.text ?? '').includes('OK')),
        'attempt diff should show the added OK line',
      )
    }
    const records = await apiRequest(
      'GET',
      `/studio/conversations/${encodeURIComponent(conversationId)}/attempts/${encodeURIComponent(executeAttempt.id)}/records`,
      { expectStatus: 200 },
    )
    assert.ok(Array.isArray(records.records), 'attempt records should be queryable')
    assert.ok(
      (executed.items ?? []).some((item) => item.sourceType === 'attempt_reply'),
      'real engine output should be projected into the conversation timeline',
    )

    // 9. Reload the new UI once more and confirm the projected result renders.
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.locator('#bar').waitFor({ state: 'visible' })
    await page.waitForFunction(
      (needle) => (document.body.textContent ?? '').includes(needle),
      projectCode,
      { timeout: 20_000 },
    )
    assert.deepEqual(pageErrors, [], `pageerror events: ${pageErrors.join('\n')}`)
    assert.equal(
      consoleErrors.filter((text) => !/Failed to load resource/i.test(text)).length,
      0,
      `browser console errors: ${consoleErrors.join('\n')}`,
    )

    console.log(
      'STUDIO REAL ENGINE PASS ' +
        JSON.stringify(
          {
            harness,
            targetKey,
            conversationId,
            planId: proposed.plan.id,
            authorizationId: executed.plan.authorizationId ?? null,
            attemptId: executeAttempt.id,
            harnessVersion: executeAttempt.engineVersion ?? null,
            worktree: executeAttempt.worktree,
            commit: executeAttempt.headCommit,
            deliveryId: delivery.id,
            deliveryRevision: delivery.revision,
            files: deliveryStep.files.map((file) => file.path),
            sourceHead: sourceHeadBefore,
            sourceClean: true,
          },
          null,
          2,
        ),
    )
  } catch (error) {
    if (pageErrors.length) console.error('[studio-real-engine] pageerrors:', pageErrors)
    if (consoleErrors.length) console.error('[studio-real-engine] console errors:', consoleErrors)
    const logs = getServerLogs()
    if (logs.stdout || logs.stderr) {
      console.error('[studio-real-engine] backend stdout tail:\n' + logs.stdout.slice(-4000))
      console.error('[studio-real-engine] backend stderr tail:\n' + logs.stderr.slice(-4000))
    }
    throw error
  } finally {
    if (context) await context.close().catch(() => {})
    if (browser) await browser.close().catch(() => {})
    await stopChild(serverChild)
    cleanupRoot()
  }
}

await main()
