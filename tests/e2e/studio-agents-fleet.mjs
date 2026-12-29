// P0 E2E: multi-repo workspace + two fake Agent sessions with independent
// worktrees, Fleet aggregation, message reply, stop, restart recovery and UI.
//
// Run after `npm run build`:
//   node tests/e2e/studio-agents-fleet.mjs
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {
  expectError,
  expectOk,
  makeFakeAgentWrapper,
  makeRepo,
  makeTempRoot,
  removeTempRoot,
  startBackend,
  waitFor,
} from './studio-v31-helpers.mjs'
import { launchBrowser } from '../ui/lib/harness.mjs'

const root = makeTempRoot('relay-v31-agents-fleet-')
const dumpDir = path.join(root, 'agent-dumps')
const wrapper = makeFakeAgentWrapper(root)
const env = {
  MATRIX_AGENT_EXECUTABLE_PI: wrapper,
  MATRIX_AGENT_DISABLE_PRINT: '1',
  MATRIX_AGENT_IDLE_DEBOUNCE_MS: '180',
  MATRIX_AGENT_PROBE_TIMEOUT_MS: '4000',
  FAKE_AGENT_DUMP_DIR: dumpDir,
}
let server
let browser
try {
  server = await startBackend({ root, env })
  const { api } = server

  const repoA = makeRepo(root, 'api-repo')
  const repoB = makeRepo(root, 'web-repo')
  const projectA = expectOk(
    await api('POST', '/projects', {
      code: 'E2EA',
      name: 'E2E API',
      path: repoA,
      allowedHarnesses: ['PI'],
    }),
    'create project A',
  ).project
  const projectB = expectOk(
    await api('POST', '/projects', {
      code: 'E2EB',
      name: 'E2E Web',
      path: repoB,
      allowedHarnesses: ['PI'],
    }),
    'create project B',
  ).project

  // Agent runtime discovery finds the fake pi CLI via env override.
  const runtimes = expectOk(await api('GET', '/studio/agent-runtimes?refresh=1'), 'agent runtimes')
  const pi = runtimes.items.find((item) => item.agentId === 'pi')
  assert.ok(pi, 'pi runtime is listed')
  assert.equal(pi.installed, true)
  assert.equal(pi.executablePath, wrapper)

  // Create a workspace with one main and one new linked member worktree.
  const workspace = expectOk(
    await api('POST', '/studio/workspaces', {
      name: 'E2E 支付重构',
      repos: [
        { projectId: projectA.id, worktree: 'new' },
        { projectId: projectB.id, worktree: 'new' },
      ],
    }),
    'create workspace',
  ).workspace
  assert.equal(workspace.kind, 'workspace')
  assert.equal(workspace.repos.length, 2)
  for (const repo of workspace.repos) {
    assert.ok(repo.worktreePath, `worktree path for ${repo.projectId}`)
    assert.ok(fs.existsSync(path.join(repo.worktreePath, '.git')), `linked worktree exists: ${repo.worktreePath}`)
  }

  // Two agent sessions on the same repository get independent agent worktrees.
  const created1 = expectOk(
    await api('POST', '/studio/agent-sessions', {
      spaceId: workspace.id,
      projectId: projectA.id,
      agentId: 'pi',
      mode: 'chat',
      title: '修复支付回调',
      dedicatedWorktree: true,
      worktreeMode: 'new',
    }),
    'create agent session 1',
  )
  const created2 = expectOk(
    await api('POST', '/studio/agent-sessions', {
      spaceId: workspace.id,
      projectId: projectA.id,
      agentId: 'pi',
      mode: 'chat',
      title: '检查幂等逻辑',
      dedicatedWorktree: true,
      worktreeMode: 'new',
    }),
    'create agent session 2',
  )
  const s1 = created1.session
  const s2 = created2.session
  assert.ok(s1.worktreePath && s2.worktreePath)
  assert.notEqual(s1.worktreePath, s2.worktreePath)
  assert.notEqual(s1.worktreePath, repoA)
  assert.notEqual(s2.worktreePath, repoA)
  assert.ok(fs.existsSync(path.join(s1.worktreePath, '.git')))
  assert.ok(fs.existsSync(path.join(s2.worktreePath, '.git')))

  // Session token env isolation: raw token only in child env, never DB.
  const dump1 = path.join(dumpDir, `${s1.id}.json`)
  const dump2 = path.join(dumpDir, `${s2.id}.json`)
  await waitFor(() => fs.existsSync(dump1) && fs.existsSync(dump2), 'agent env dumps')
  const dumpJson = JSON.parse(fs.readFileSync(dump1, 'utf8'))
  assert.ok(dumpJson.token && String(dumpJson.token).startsWith('mst_'))
  assert.equal(dumpJson.sessionId, s1.id)
  assert.equal(dumpJson.hasRelayToken, false)
  const dbRow = expectOk(await api('GET', `/studio/agent-sessions/${s1.id}`), 'get session 1').session
  assert.equal(JSON.stringify(dbRow).includes(dumpJson.token), false, 'raw session token must not be exposed by API')

  // Wait until both settle to idle.
  await waitFor(async () => {
    const a = expectOk(await api('GET', `/studio/agent-sessions/${s1.id}`), 'poll s1').session
    const b = expectOk(await api('GET', `/studio/agent-sessions/${s2.id}`), 'poll s2').session
    return a.state === 'idle' && b.state === 'idle'
  }, 'both sessions idle')

  // Send a message to session 1 and observe the assistant reply.
  const sent = expectOk(
    await api('POST', `/studio/agent-sessions/${s1.id}/messages`, {
      clientId: 'e2e-hello-1',
      body: 'hello-fleet',
    }),
    'send message',
  )
  assert.ok(sent.message?.id)
  await waitFor(async () => {
    const events = expectOk(
      await api('GET', `/studio/agent-sessions/${s1.id}/events?after=0&limit=200`),
      'session events',
    )
    return JSON.stringify(events.items).includes('echo:hello-fleet')
  }, 'assistant reply event')
  await waitFor(async () => {
    const s = expectOk(await api('GET', `/studio/agent-sessions/${s1.id}`), 'poll s1 idle').session
    return s.state === 'idle'
  }, 'session 1 idle after reply')

  // Fleet read model shows workspace, repos, both agents, worktrees and summary.
  const fleet = await waitFor(async () => {
    const data = expectOk(await api('GET', '/studio/fleet?since=1h'), 'fleet')
    const ws = data.workspaces.find((item) => item.id === workspace.id)
    if (!ws || ws.agents.length < 2) return null
    const agent1 = ws.agents.find((a) => a.sessionId === s1.id)
    if (!agent1?.lastAssistantMessage?.includes('echo:hello-fleet')) return null
    return data
  }, 'fleet shows agents and last message')
  const fleetWs = fleet.workspaces.find((item) => item.id === workspace.id)
  // Fleet repos list covers workspace member worktrees plus per-agent worktrees.
  assert.ok(fleetWs.repos.length >= 4, `fleet repos length: ${fleetWs.repos.length}`)
  const repoPaths = new Set(fleetWs.repos.map((repo) => repo.worktreePath))
  assert.ok(repoPaths.has(s1.worktreePath), 'fleet repos include agent 1 worktree')
  assert.ok(repoPaths.has(s2.worktreePath), 'fleet repos include agent 2 worktree')
  for (const member of workspace.repos) {
    assert.ok(repoPaths.has(member.worktreePath), 'fleet repos include member worktree')
  }
  assert.equal(fleetWs.agents.length, 2)
  const fleetAgent1 = fleetWs.agents.find((a) => a.sessionId === s1.id)
  const fleetAgent2 = fleetWs.agents.find((a) => a.sessionId === s2.id)
  assert.equal(fleetAgent1.worktreePath, s1.worktreePath)
  assert.equal(fleetAgent2.worktreePath, s2.worktreePath)
  assert.ok(fleet.totals.activeAgents >= 2)
  assert.ok(fleet.totals.workspaces >= 1)

  // Session token cannot call operator management APIs.
  await expectError(
    await api('GET', '/studio/fleet', undefined, { authorization: `Bearer ${dumpJson.token}` }),
    403,
    'FORBIDDEN',
    'session token on operator API',
  )
  const self = expectOk(
    await api('GET', '/studio/agent-control/self', undefined, { authorization: `Bearer ${dumpJson.token}` }),
    'agent-control self',
  )
  assert.equal(self.session.id, s1.id)
  assert.equal(self.workspaceId, workspace.id)

  // A send response that arrives after switching sessions must stay isolated:
  // it may not leak into B, and returning to A must show it once as delivered.
  browser = await launchBrowser(false)
  const lateContext = await browser.newContext({
    baseURL: server.baseUrl,
    viewport: { width: 1400, height: 900 },
    reducedMotion: 'reduce',
  })
  const latePage = await lateContext.newPage()
  const lateText = 'late-reply-isolation-A'
  let releaseLateResponse
  let markLateRequestSeen
  const lateResponseGate = new Promise((resolve) => {
    releaseLateResponse = resolve
  })
  const lateRequestSeen = new Promise((resolve) => {
    markLateRequestSeen = resolve
  })
  await latePage.route(
    `**/api/v1/studio/agent-sessions/${encodeURIComponent(s1.id)}/messages`,
    async (route) => {
      markLateRequestSeen()
      const response = await route.fetch()
      await lateResponseGate
      await route.fulfill({ response })
    },
  )
  await latePage.goto(`/#/agents/sessions/${encodeURIComponent(s1.id)}`)
  const lateComposer = latePage.locator('textarea[aria-label="消息内容"]')
  await lateComposer.waitFor({ state: 'visible', timeout: 15_000 })
  await latePage.waitForFunction(
    () => !document.querySelector('textarea[aria-label="消息内容"]')?.disabled,
  )
  await lateComposer.fill(lateText)
  await latePage.locator('.cf-send-btn').click()
  await Promise.race([
    lateRequestSeen,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error('timed out waiting for delayed A message')), 10_000),
    ),
  ])
  await latePage.locator('.cf-session-topline').getByRole('button', { name: 'Agents' }).click()
  const secondSessionCard = latePage
    .locator('.cf-session-card')
    .filter({ hasText: '检查幂等逻辑' })
  await secondSessionCard.waitFor({ state: 'visible', timeout: 15_000 })
  await secondSessionCard.getByRole('button', { name: '打开' }).click()
  await latePage.waitForSelector('textarea[aria-label="消息内容"]', { timeout: 15_000 })
  await latePage.waitForFunction(
    () => !document.body.textContent?.includes('late-reply-isolation-A'),
  )
  releaseLateResponse()
  await latePage.waitForTimeout(500)
  const secondTimelineText = await latePage.locator('.cf-timeline').innerText()
  assert.ok(
    !secondTimelineText.includes(lateText),
    'a delayed response from A must never leak into session B',
  )

  await latePage.locator('.cf-session-topline').getByRole('button', { name: 'Agents' }).click()
  const firstSessionCard = latePage
    .locator('.cf-session-card')
    .filter({ hasText: '修复支付回调' })
  await firstSessionCard.waitFor({ state: 'visible', timeout: 15_000 })
  await firstSessionCard.getByRole('button', { name: '打开' }).click()
  await latePage.waitForSelector('textarea[aria-label="消息内容"]', { timeout: 15_000 })
  await latePage.waitForFunction(
    (text) =>
      Array.from(
        document.querySelectorAll('.cf-timeline-row--user .cf-bubble-body'),
      ).filter((node) => node.textContent?.includes(text)).length === 1,
    lateText,
    { timeout: 15_000 },
  )
  await latePage.waitForTimeout(400)
  const lateBubble = latePage
    .locator('.cf-timeline-row--user .cf-bubble-body')
    .filter({ hasText: lateText })
  assert.equal(await lateBubble.count(), 1, 'late A message must be merged exactly once')
  const lateBubbleRowText = await lateBubble
    .locator('xpath=ancestor::article[1]')
    .innerText()
  assert.ok(
    !lateBubbleRowText.includes('排队中'),
    `delivered late message must not remain queued: ${lateBubbleRowText}`,
  )
  await lateContext.close()
  await browser.close()
  browser = undefined

  // Stop session 1, then restart backend: recovery marks active rows unknown without replay.
  const stopped = expectOk(
    await api('POST', `/studio/agent-sessions/${s1.id}/actions`, { action: 'stop' }),
    'stop session 1',
  )
  assert.ok(['stopped', 'exited'].includes(stopped.session.state))
  const beforeRestartEvents = expectOk(
    await api('GET', `/studio/agent-sessions/${s2.id}/events?after=0&limit=200`),
    'session 2 events before restart',
  )
  const assistantCountBefore = beforeRestartEvents.items.filter((item) =>
    JSON.stringify(item.payload ?? {}).includes('echo:hello-fleet'),
  ).length

  await server.stop()
  server = await startBackend({ root, env })
  const after1 = expectOk(await server.api('GET', `/studio/agent-sessions/${s1.id}`), 's1 after restart').session
  assert.ok(['stopped', 'exited'].includes(after1.state), `stopped session stays terminal: ${after1.state}`)
  const after2 = expectOk(await server.api('GET', `/studio/agent-sessions/${s2.id}`), 's2 after restart').session
  assert.equal(after2.state, 'unknown', 'stale active session is marked unknown on boot')
  const afterEvents = expectOk(
    await server.api('GET', `/studio/agent-sessions/${s2.id}/events?after=0&limit=200`),
    'session 2 events after restart',
  )
  const assistantCountAfter = afterEvents.items.filter((item) =>
    JSON.stringify(item.payload ?? {}).includes('echo:hello-fleet'),
  ).length
  assert.equal(assistantCountAfter, assistantCountBefore, 'prompt/output must not be replayed after restart')
  // Stopping/restart recovery revokes the old session control token; it must not be reused.
  expectError(
    await server.api('GET', '/studio/agent-control/self', undefined, {
      authorization: `Bearer ${dumpJson.token}`,
    }),
    401,
    'UNAUTHORIZED',
    'revoked session token after stop/restart',
  )

  // UI smoke: Fleet shows the workspace and agents; Agents page loads at 390px without overflow.
  browser = await launchBrowser(false)
  const context = await browser.newContext({
    baseURL: server.baseUrl,
    viewport: { width: 1400, height: 900 },
    reducedMotion: 'reduce',
  })
  const page = await context.newPage()
  await page.goto('/#/fleet')
  await page.waitForSelector('[data-page="fleet"]', { timeout: 15_000 })
  await page.getByText('E2E 支付重构').first().waitFor({ timeout: 15_000 })
  await page.getByText('修复支付回调').first().waitFor({ timeout: 15_000 })
  await page.goto('/#/agents')
  await page.waitForSelector('[data-page="agents"]', { timeout: 15_000 })
  await page.setViewportSize({ width: 390, height: 844 })
  await page.waitForTimeout(300)
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
  assert.ok(overflow <= 1, `agents page must not overflow horizontally at 390px (overflow=${overflow})`)
  await context.close()
  console.log('STUDIO_AGENTS_FLEET_E2E_PASS')
} finally {
  try {
    await browser?.close()
  } catch {
    // ignore
  }
  try {
    await server?.stop()
  } catch {
    // ignore
  }
  removeTempRoot(root)
}
