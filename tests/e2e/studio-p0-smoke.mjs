// Browser E2E smoke for Matrix Studio P0a (project-less reply) and P0b (attach projects + queued task).
//
// Usage (from repo root):
//   node tests/e2e/studio-p0-smoke.mjs
//
// - Backend: started from TypeScript sources (backend/src/app.ts) through backend/node_modules tsx
//   in a child process with a temporary data dir, an isolated environment and deterministic fake
//   CLI fixtures. Developer data directories and inherited RELAY_* variables are never used.
// - Frontend: served from frontend/dist. If dist is missing the script runs
//   `npm --prefix frontend run build`. Set RELAY_STUDIO_E2E_BUILD=0 to fail instead, or
//   RELAY_STUDIO_E2E_BUILD=1 to force a rebuild before the smoke.
// - Browser: Playwright Chromium resolved from frontend/node_modules (see tests/ui/lib/harness.mjs).

import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isolatedEnv, launchBrowser } from '../ui/lib/harness.mjs'

const here = fileURLToPath(new URL('.', import.meta.url))
const repoRoot = resolve(here, '..', '..')
const frontendDir = join(repoRoot, 'frontend')
const backendDir = join(repoRoot, 'backend')
const webDir = join(frontendDir, 'dist')
const distIndex = join(webDir, 'index.html')

function ensureFrontendDist() {
  const mode = process.env.RELAY_STUDIO_E2E_BUILD
  const present = existsSync(distIndex)
  if (mode === '0') {
    if (!present) {
      throw new Error(
        'frontend/dist/index.html is missing. Run `npm --prefix frontend run build` first ' +
        '(RELAY_STUDIO_E2E_BUILD=0 forbids auto-building).',
      )
    }
    return
  }
  const needsBuild = !present || mode === '1'
  if (!needsBuild) return
  console.log(`[studio-e2e] ${present ? 'rebuilding' : 'building'} frontend/dist ...`)
  const result = spawnSync('npm', ['--prefix', 'frontend', 'run', 'build'], {
    cwd: repoRoot,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(
      `Frontend build failed (exit ${result.status}). Run \`npm --prefix frontend run build\` and retry.`,
    )
  }
  if (!existsSync(distIndex)) {
    throw new Error('Frontend build completed but frontend/dist/index.html is still missing.')
  }
}

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
}

async function withTimeout(promise, ms) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((resolveTimeout) => {
        timer = setTimeout(resolveTimeout, ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode) return
  const closed = new Promise((resolveClosed) => child.once('close', resolveClosed))
  // Ask the child to call instance.close() gracefully over its stdin pipe.
  if (child.stdin && !child.stdin.destroyed) {
    try {
      child.stdin.write('shutdown\n')
      child.stdin.end()
    } catch {
      // fall through to signal/force termination below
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

let keyCounter = 0
function nextKey(prefix) {
  keyCounter += 1
  return `studio-e2e-${prefix}-${Date.now().toString(36)}-${keyCounter}`
}

function waitForTimeline(page, { minTotal, minReplies = 0, includes = [] }) {
  return page.waitForFunction(
    ({ minTotal: total, minReplies: repliesNeeded, includes: needles }) => {
      const items = [...document.querySelectorAll('.studio-item')]
      if (items.length < total) return false
      const replies = items.filter(
        (item) => item.classList.contains('studio-item-reply') && item.getAttribute('data-state') === 'completed',
      )
      if (replies.length < repliesNeeded) return false
      if (!replies.every((item) => (item.textContent ?? '').trim().length > 0)) return false
      const text = items.map((item) => item.textContent ?? '').join('\n')
      return needles.every((needle) => text.includes(needle))
    },
    { minTotal, minReplies, includes },
    { timeout: 25_000 },
  )
}

async function main() {
  ensureFrontendDist()

  const scratchParent = (() => {
    const parent = resolve(process.env.RELAY_TEST_ROOT || tmpdir())
    mkdirSync(parent, { recursive: true })
    return realpathSync.native(parent)
  })()
  const root = mkdtempSync(join(scratchParent, 'relay-studio-e2e-'))

  const cleanupRoot = () => {
    try {
      if (!existsSync(root)) return
      if (dirname(root) !== scratchParent || !basename(root).startsWith('relay-studio-e2e-')) return
      if (realpathSync.native(root) !== root) return
      rmSync(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 200 })
    } catch {
      // Best effort cleanup of our own scratch root.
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
      throw new Error(`${method} ${path} expected HTTP ${expectStatus}, got ${response.status}: ${text.slice(0, 800)}`)
    }
    let payload
    try {
      payload = JSON.parse(text)
    } catch {
      throw new Error(`${method} ${path} returned non-JSON (HTTP ${response.status}): ${text.slice(0, 800)}`)
    }
    if (!payload || payload.ok !== true) {
      throw new Error(`${method} ${path} failed (HTTP ${response.status}): ${text.slice(0, 800)}`)
    }
    return payload.data
  }

  function fixtureWrapper(name) {
    const script = join(backendDir, 'test', 'fixtures', `${name}.mjs`)
    const binDir = join(root, 'bin')
    mkdirSync(binDir, { recursive: true })
    if (process.platform === 'win32') {
      const cmd = join(binDir, `${name}.cmd`)
      writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`, 'utf8')
      return cmd
    }
    const wrapper = join(binDir, `${name}.mjs`)
    writeFileSync(
      wrapper,
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`,
      { mode: 0o755 },
    )
    return wrapper
  }

  function makeRepo(name) {
    const repo = join(root, 'repos', name)
    mkdirSync(join(repo, 'src'), { recursive: true })
    writeFileSync(join(repo, 'README.md'), `# ${name}\n`, 'utf8')
    writeFileSync(join(repo, 'src', 'index.ts'), `export const repo = '${name}'\n`, 'utf8')
    const env = isolatedEnv(root)
    const git = (...args) =>
      execFileSync('git', args, { cwd: repo, env, stdio: 'pipe' })
    git('init', '-q', '-b', 'main')
    git('config', 'user.name', 'Studio E2E')
    git('config', 'user.email', 'studio-e2e@example.test')
    git('add', '.')
    git('commit', '-q', '-m', 'initial')
    return realpathSync.native(repo)
  }

  async function startServer() {
    const wrappers = {
      PI: fixtureWrapper('fake-pi'),
      DSH: fixtureWrapper('fake-dsh'),
      OPENCODE: fixtureWrapper('fake-opencode'),
    }
    const appUrl = pathToFileURL(join(backendDir, 'src', 'app.ts')).href
    const options = {
      env: {},
      dataDir: join(root, 'data'),
      host: '127.0.0.1',
      port: 0,
      probeOnStart: false,
      probeIntervalSec: 0,
      probeTimeoutMs: 5_000,
      coordinatorEnabled: false,
      logger: false,
      webDir,
      commandOverrides: wrappers,
    }
    const serverSource = `import { createRelayApp } from ${JSON.stringify(appUrl)}

const instance = await createRelayApp(${JSON.stringify(options, null, 2)})
try {
  const address = await instance.app.listen({ host: '127.0.0.1', port: 0 })
  process.stdout.write('STUDIO_E2E_SERVER_READY ' + JSON.stringify({ url: address }) + '\\n')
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
    const scriptPath = join(root, 'studio-e2e-server.mjs')
    writeFileSync(scriptPath, serverSource, 'utf8')
    const child = spawn(process.execPath, ['--import', 'tsx', scriptPath], {
      cwd: backendDir,
      // This legacy smoke intentionally exercises the deterministic demo
      // targets (mdl-chat, ag-qh and bot-release). Production starts without
      // those fixtures unless this flag is explicit.
      env: { ...isolatedEnv(root), RELAY_STUDIO_DEMO_CATALOG: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    const collectStdout = (chunk) => {
      stdout += chunk.toString('utf8')
    }
    const collectStderr = (chunk) => {
      stderr += chunk.toString('utf8')
    }
    child.stdout.on('data', collectStdout)
    child.stderr.on('data', collectStderr)
    const ready = new Promise((resolveReady, rejectReady) => {
      let settled = false
      let timer
      const finish = (fn, value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        fn(value)
      }
      timer = setTimeout(() => {
        finish(
          rejectReady,
          new Error(
            `Timed out starting backend.\nstdout: ${stdout.slice(-2000)}\nstderr: ${stderr.slice(-2000)}`,
          ),
        )
      }, 30_000)
      timer.unref?.()
      child.stdout.on('data', () => {
        const match = stdout.match(/STUDIO_E2E_SERVER_READY ([^\r\n]+)/)
        if (!match) return
        try {
          const parsed = JSON.parse(match[1])
          if (typeof parsed.url === 'string') finish(resolveReady, parsed.url)
        } catch {
          // Wait for the complete line.
        }
      })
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
      return {
        child,
        url,
        logs: () => ({ stdout, stderr }),
      }
    } catch (error) {
      await stopChild(child)
      throw error
    }
  }

  try {
    const server = await startServer()
    serverChild = server.child
    baseUrl = server.url
    getServerLogs = server.logs

    browser = await launchBrowser(false)
    context = await browser.newContext({
      baseURL: baseUrl,
      viewport: { width: 1360, height: 900 },
      reducedMotion: 'reduce',
      locale: 'en-US',
    })
    await context.addInitScript(() => {
      try {
        window.localStorage.setItem('relay.locale', 'en')
        window.localStorage.setItem('relay.ui', 'v5')
      } catch {
        // ignore storage failures
      }
    })
    const page = await context.newPage()
    page.setDefaultTimeout(20_000)
    page.on('pageerror', (error) => pageErrors.push(String(error)))
    page.on('console', (message) => {
      if (message.type() === 'error') consoleErrors.push(message.text())
    })

    // ---------------------------------------------------------------- P0a: project-less reply
    const homeQuestion = 'STUDIO_E2E_P0A_MODEL question'
    const followUp = 'STUDIO_E2E_P0A_AGENT follow-up'

    await page.goto('/#/conversations')
    const home = page.getByTestId('studio-home-entry')
    await home.waitFor({ state: 'visible' })
    const homeTarget = home.locator('select:has(option[value="model:mdl-chat:1"])')
    await page.waitForFunction(() => {
      const select = [...document.querySelectorAll('[data-testid="studio-home-entry"] select')]
        .find((candidate) => candidate.querySelector('option[value="model:mdl-chat:1"]'))
      return !!select && !select.disabled && select.options.length > 0
    })
    const homeOptionValues = await homeTarget
      .locator('option')
      .evaluateAll((options) => options.map((option) => option.value))
    for (const required of ['model:mdl-chat:1', 'agent:ag-qh:1', 'bot:bot-release:1', 'team:matrix:1']) {
      assert.ok(
        homeOptionValues.includes(required),
        `home Studio target options must include ${required}; got ${homeOptionValues.join(', ')}`,
      )
    }
    await homeTarget.selectOption('model:mdl-chat:1')
    await page.getByTestId('studio-home-input').fill(homeQuestion)
    await page.getByTestId('studio-home-send').click()
    await page.waitForURL(/#\/conversations\/CNV-/)
    const view = page.getByTestId('studio-conversation-view')
    await view.waitFor({ state: 'visible' })
    const conversationId = new URL(page.url()).hash.split('?')[0].split('/').pop()
    assert.ok(
      conversationId && conversationId.startsWith('CNV-'),
      `unexpected Studio conversation id: ${conversationId}`,
    )
    await waitForTimeline(page, { minTotal: 2, minReplies: 1, includes: [homeQuestion] })
    const completedReplyBubbles = page.locator('.studio-item-reply[data-state="completed"] .studio-bubble-reply')
    assert.equal(await completedReplyBubbles.count(), 1)
    const firstReplyText = await completedReplyBubbles.last().innerText()
    assert.ok(
      firstReplyText.includes(homeQuestion),
      `first reply should echo the question; got: ${firstReplyText}`,
    )

    const replyTargetSelect = page.locator(
      '.studio-composer-meta select:has(option[value="agent:ag-qh:1"])',
    )
    await page.waitForFunction(() => {
      const select = [...document.querySelectorAll('.studio-composer-meta select')]
        .find((candidate) => candidate.querySelector('option[value="agent:ag-qh:1"]'))
      return !!select && [...select.options].some((option) => option.value === 'agent:ag-qh:1')
    })
    await replyTargetSelect.selectOption('agent:ag-qh:1')
    await page.waitForFunction(() => {
      const select = [...document.querySelectorAll('.studio-composer-meta select')]
        .find((candidate) => candidate.querySelector('option[value="agent:ag-qh:1"]'))
      return select?.value === 'agent:ag-qh:1'
    })
    await page.getByTestId('studio-composer-input').fill(followUp)
    await page.getByTestId('studio-send-button').click()
    await waitForTimeline(page, { minTotal: 4, minReplies: 2, includes: [followUp] })
    assert.equal(await completedReplyBubbles.count(), 2)
    const secondReplyText = await completedReplyBubbles.last().innerText()
    assert.ok(
      secondReplyText.includes(followUp),
      `second reply should echo the follow-up; got: ${secondReplyText}`,
    )
    assert.notEqual(secondReplyText, firstReplyText)

    const afterReplies = await apiRequest('GET', `/conversations/${encodeURIComponent(conversationId)}`, {
      expectStatus: 200,
    })
    const replyUserItems = afterReplies.items.filter((item) => item.sourceType === 'studio_user')
    const firstUserItem = replyUserItems.find((item) => item.body === homeQuestion)
    const secondUserItem = replyUserItems.find((item) => item.body === followUp)
    assert.ok(firstUserItem && secondUserItem, 'both Studio user items should be persisted')
    assert.equal(firstUserItem.payload?.target?.kind, 'model')
    assert.equal(firstUserItem.payload?.target?.id, 'mdl-chat')
    assert.equal(secondUserItem.payload?.target?.kind, 'agent')
    assert.equal(secondUserItem.payload?.target?.id, 'ag-qh')
    assert.ok(
      afterReplies.items.filter((item) => item.sourceType === 'studio_reply').length >= 2,
      'two Studio reply items should be persisted',
    )
    assert.equal(afterReplies.studio?.latestGeneration?.state, 'completed')

    // ---------------------------------------------------------------- P0b: attach projects + queued task
    const ordersRepo = makeRepo('orders-repo')
    const payRepo = makeRepo('payments-repo')
    const orders = (
      await apiRequest('POST', '/projects', {
        expectStatus: 201,
        body: { code: 'ORDERS', name: 'Orders Repo', path: ordersRepo, allowedHarnesses: ['PI'] },
      })
    ).project
    const pay = (
      await apiRequest('POST', '/projects', {
        expectStatus: 201,
        body: { code: 'PAY', name: 'Payments Repo', path: payRepo, allowedHarnesses: ['PI'] },
      })
    ).project
    assert.ok(orders?.id && pay?.id, 'registered projects should have ids')

    // Reload so ConversationPage picks up the two newly registered projects and recovers the timeline.
    await page.reload({ waitUntil: 'domcontentloaded' })
    await view.waitFor({ state: 'visible' })
    await waitForTimeline(page, { minTotal: 4, minReplies: 2, includes: [homeQuestion, followUp] })

    const attachToggle = page.getByTestId('studio-attach-toggle')
    await attachToggle.waitFor({ state: 'visible' })
    await attachToggle.click()
    const attachPanel = page.getByTestId('studio-attach-panel')
    await attachPanel.waitFor({ state: 'visible' })
    assert.equal(
      await attachPanel.locator('.studio-attach-project-list input[type="checkbox"]').count(),
      2,
      'attach panel should list both registered projects',
    )
    const ordersBox = attachPanel
      .locator('label.studio-task-check')
      .filter({ hasText: 'ORDERS' })
      .locator('input[type="checkbox"]')
    const payBox = attachPanel
      .locator('label.studio-task-check')
      .filter({ hasText: 'PAY' })
      .locator('input[type="checkbox"]')
    assert.equal(await ordersBox.count(), 1)
    assert.equal(await payBox.count(), 1)
    await ordersBox.check()
    await attachPanel.locator('.studio-attach-purpose input').fill('E2E attach ORDERS for Studio P0b task')
    await page.getByTestId('studio-attach-confirm').click()
    await attachPanel.waitFor({ state: 'hidden' })
    await page.waitForFunction(() => {
      const button = document.querySelector('[data-testid="studio-route-task"]')
      return !!button && !button.disabled
    })

    let projection = await apiRequest('GET', `/conversations/${encodeURIComponent(conversationId)}`, {
      expectStatus: 200,
    })
    assert.equal(projection.studio?.canTask, true)
    assert.ok(
      projection.members.some((member) => member.projectId === orders.id),
      'UI attach should add the ORDERS member',
    )
    assert.ok(
      !projection.members.some((member) => member.projectId === pay.id),
      'PAY should not be attached before the API attach',
    )
    assert.equal(projection.conversation.kind, 'solo')
    const revisionBeforeApiAttach = projection.conversation.revision

    // Attach the second project directly through the Studio attach API (CAS revision + Idempotency-Key).
    const attachResponse = await page.request.post(
      `${baseUrl}/api/v1/studio/conversations/${encodeURIComponent(conversationId)}/projects`,
      {
        headers: { 'Idempotency-Key': nextKey('attach') },
        data: {
          expectedConversationRevision: revisionBeforeApiAttach,
          projectIds: [pay.id],
          purpose: 'E2E attach PAY for two-repo team task',
        },
      },
    )
    const attachText = await attachResponse.text()
    assert.equal(attachResponse.status(), 200, `API attach failed: ${attachText.slice(0, 800)}`)
    const attachBody = JSON.parse(attachText)
    assert.equal(attachBody.ok, true, attachText)
    assert.deepEqual(attachBody.data.addedProjectIds, [pay.id])
    assert.equal(attachBody.data.members.length, 2)
    assert.equal(attachBody.data.conversation.kind, 'team')
    assert.equal(attachBody.data.conversation.revision, revisionBeforeApiAttach + 1)

    // Pause dispatch so new task inputs stay in the queue.
    const pause = await apiRequest('POST', `/conversations/${encodeURIComponent(conversationId)}/actions`, {
      expectStatus: 200,
      headers: { 'Idempotency-Key': nextKey('pause') },
      body: {
        action: 'pause_dispatch',
        expectedConversationRevision: attachBody.data.conversation.revision,
        reason: 'Studio P0b E2E hold',
      },
    })
    assert.equal(pause.conversation?.state, 'paused')
    const pausedRevision = pause.conversation.revision

    // Refresh and verify the task route is enabled and the paused state is visible.
    await page.reload({ waitUntil: 'domcontentloaded' })
    await view.waitFor({ state: 'visible' })
    await waitForTimeline(page, { minTotal: 4, minReplies: 2, includes: [homeQuestion, followUp] })
    await page.waitForFunction(() => {
      const button = document.querySelector('[data-testid="studio-route-task"]')
      return !!button && !button.disabled
    })
    await page.waitForFunction(
      () => document.querySelector('.v5-state-tag')?.getAttribute('data-state') === 'paused',
    )
    const stateTag = page.locator('.v5-state-tag').first()
    assert.equal(await stateTag.getAttribute('data-state'), 'paused')

    await page.getByTestId('studio-route-task').click()
    await page.waitForFunction(
      () => document.querySelector('[data-testid="studio-route-task"]')?.getAttribute('aria-pressed') === 'true',
    )
    const taskTargetSelect = page.locator(
      '.studio-composer-meta select:has(option[value="team:matrix:1"])',
    )
    await page.waitForFunction(() => {
      const select = [...document.querySelectorAll('.studio-composer-meta select')]
        .find((candidate) => candidate.querySelector('option[value="team:matrix:1"]'))
      return !!select && [...select.options].some((option) => option.value === 'team:matrix:1')
    })
    await taskTargetSelect.selectOption('team:matrix:1')
    assert.equal(await taskTargetSelect.inputValue(), 'team:matrix:1')

    await page.locator('.studio-task-projects').waitFor({ state: 'visible' })
    const scopeChecks = page.locator('.studio-task-projects input[type="checkbox"]')
    assert.equal(await scopeChecks.count(), 2, 'team task scope should list both attached projects')
    await page.waitForFunction(() => {
      const checks = [...document.querySelectorAll('.studio-task-projects input[type="checkbox"]')]
      return checks.length >= 2 && checks.every((input) => input.checked)
    })
    // Exercise project-scope selection explicitly: uncheck then re-check the second project.
    await scopeChecks.nth(1).uncheck()
    await scopeChecks.nth(1).check()
    await page.waitForFunction(() => {
      const checks = [...document.querySelectorAll('.studio-task-projects input[type="checkbox"]')]
      return checks.length >= 2 && checks.every((input) => input.checked)
    })
    const taskOptionSelects = page.locator('.studio-task-options select')
    assert.equal(await taskOptionSelects.count(), 2, 'task intent and timing selects should render')
    await taskOptionSelects.nth(0).selectOption('inspect')

    const taskBody = 'STUDIO_E2E_P0B_TASK inspect both repositories'
    await page.getByTestId('studio-composer-input').fill(taskBody)
    await page.getByTestId('studio-send-button').click()

    const queue = page.getByTestId('studio-queue')
    await queue.waitFor({ state: 'visible' })
    const queueItem = queue.locator('.studio-queue-item').filter({ hasText: taskBody })
    await queueItem.waitFor({ state: 'visible' })
    assert.equal(await queueItem.getAttribute('data-state'), 'queued', 'task must be queued while paused')
    assert.ok((await queueItem.innerText()).includes(taskBody))
    await page
      .locator('.studio-item[data-source-type="user_input"]')
      .filter({ hasText: taskBody })
      .first()
      .waitFor({ state: 'visible' })
    await sleep(400)
    assert.equal(
      await queueItem.getAttribute('data-state'),
      'queued',
      'queued task must not dispatch while dispatch is paused',
    )

    const finalProjection = await apiRequest('GET', `/conversations/${encodeURIComponent(conversationId)}`, {
      expectStatus: 200,
    })
    assert.equal(finalProjection.conversation.state, 'paused')
    assert.equal(finalProjection.members.length, 2)
    assert.ok(finalProjection.members.some((member) => member.projectId === orders.id))
    assert.ok(finalProjection.members.some((member) => member.projectId === pay.id))
    assert.equal(finalProjection.studio?.canTask, true)
    const queuedInput = finalProjection.inputs.find((input) => input.body === taskBody)
    assert.ok(queuedInput, 'queued input should be present in projection.inputs')
    assert.equal(queuedInput.state, 'queued')
    const taskItem = finalProjection.items.find(
      (item) => item.sourceType === 'user_input' && item.body === taskBody,
    )
    assert.ok(taskItem, 'task input should appear as a user_input timeline item')
    assert.equal(taskItem.payload?.studio?.target?.kind, 'team')
    assert.equal(taskItem.payload?.studio?.target?.id, 'matrix')
    const scopedProjects = taskItem.payload?.studio?.projectIds ?? []
    assert.deepEqual([...scopedProjects].sort(), [orders.id, pay.id].sort())
    assert.ok(finalProjection.conversation.revision >= pausedRevision + 1)

    // P1/P2 advanced panels open and close without runtime errors.
    await page.getByTestId('studio-p1-toggle').click()
    const p1Dialog = page.getByRole('dialog', { name: /Matrix Studio (面板|panel)/ })
    await p1Dialog.waitFor({ state: 'visible' })
    await page.keyboard.press('Escape')
    await p1Dialog.waitFor({ state: 'hidden' })
    await page.getByTestId('studio-p2-toggle').click()
    const p2Dialog = page.getByTestId('studio-p2-panel')
    await p2Dialog.waitFor({ state: 'visible' })
    await page.getByTestId('studio-p2-tab-tools').click()
    await page.keyboard.press('Escape')
    await p2Dialog.waitFor({ state: 'hidden' })

    assert.deepEqual(pageErrors, [], `pageerror events: ${pageErrors.join('\n')}`)
    assert.deepEqual(consoleErrors, [], `console errors: ${consoleErrors.join('\n')}`)

    console.log(
      'STUDIO P0 SMOKE PASS ' +
      JSON.stringify({
        conversationId,
        replies: 2,
        members: finalProjection.members.map((member) => member.projectCode).sort(),
        queuedTask: queuedInput.state,
        queueState: await queueItem.getAttribute('data-state'),
      }),
    )
  } catch (error) {
    if (pageErrors.length) console.error('[studio-e2e] pageerrors:', pageErrors)
    if (consoleErrors.length) console.error('[studio-e2e] console errors:', consoleErrors)
    const logs = getServerLogs()
    if (logs.stdout || logs.stderr) {
      console.error('[studio-e2e] backend stdout tail:\n' + logs.stdout.slice(-2_000))
      console.error('[studio-e2e] backend stderr tail:\n' + logs.stderr.slice(-2_000))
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
