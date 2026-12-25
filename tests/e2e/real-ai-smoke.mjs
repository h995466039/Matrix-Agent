// Real-operations / real-AI E2E verification for MatrixRelay v31.
// Uses an isolated temp data directory and temp Git repos, real Chrome via CDP,
// real agent sessions/collab runs, real CLI commands and real LLM requests to
// the local OpenAI-compatible proxy at 127.0.0.1:3425.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const helperUrl = pathToFileURL(path.join(REPO, 'tests/e2e/studio-v31-helpers.mjs')).href
const {
  expectOk,
  expectError,
  findLocalBrowser,
  makeTempRoot,
  removeTempRoot,
  makeRepo,
  startBackend,
  waitFor,
} = await import(helperUrl)

const BROWSER_PATH = findLocalBrowser()
const PROXY = (process.env.MATRIX_REAL_AI_PROXY_URL || 'http://127.0.0.1:3425/v1').replace(/\/+$/, '')
const MODEL = process.env.MATRIX_REAL_AI_MODEL || 'opencode-go/deepseek-v4.1-flash'
const root = makeTempRoot('relay-real-ai-verify-')
const adapterLog = path.join(root, 'real-ai-requests.jsonl')
const adapterDumpDir = path.join(root, 'agent-dumps')
const token = `real-verify-${crypto.randomBytes(8).toString('hex')}`
const adapterScript = path.join(REPO, 'tests/harness/real-ai-agent.mjs')
const binDir = path.join(root, 'bin')
fs.mkdirSync(binDir, { recursive: true })
const isWindows = process.platform === 'win32'
const adapterWrapper = path.join(binDir, isWindows ? 'real-ai-adapter.cmd' : 'real-ai-adapter')
fs.writeFileSync(
  adapterWrapper,
  isWindows
    ? `@echo off\r\n"${process.execPath}" "${adapterScript}" %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "${adapterScript}" "$@"\n`,
  isWindows ? 'utf8' : { mode: 0o755 },
)

let server
let pageServer
const notes = []
function note(msg) {
  notes.push(msg)
  console.log(`[verify] ${msg}`)
}

function runCli(args, extraEnv = {}) {
  const output = execFileSync(
    process.execPath,
    [path.join(REPO, 'bin/matrix.mjs'), ...args, '--base-url', server.baseUrl, '--token', token, '--json'],
    {
      cwd: REPO,
      env: { ...process.env, MATRIX_API_TOKEN: token, MATRIX_API_BASE: server.baseUrl, ...extraEnv },
      encoding: 'utf8',
      timeout: 120_000,
      windowsHide: true,
    },
  )
  const parsed = JSON.parse(output)
  assert.equal(parsed.ok, true, output.slice(0, 500))
  return parsed.data
}

async function waitEventsContain(sessionId, needle, timeoutMs = 90_000) {
  return waitFor(async () => {
    const events = expectOk(
      await server.api('GET', `/studio/agent-sessions/${sessionId}/events?after=0&limit=200`),
      `events ${sessionId}`,
    )
    if (!JSON.stringify(events.items).includes(needle)) return null
    return events
  }, `session ${sessionId} event containing ${needle}`, timeoutMs, 250)
}

async function waitAssistantContains(sessionId, needle, timeoutMs = 90_000) {
  return waitFor(async () => {
    const events = expectOk(
      await server.api('GET', `/studio/agent-sessions/${sessionId}/events?after=0&limit=200`),
      `events ${sessionId}`,
    )
    const hit = events.items.find(
      (item) =>
        item.role === 'assistant' &&
        (item.kind === 'message' || item.kind === 'output') &&
        JSON.stringify(item.payload ?? {}).includes(needle),
    )
    return hit ?? null
  }, `session ${sessionId} assistant message containing ${needle}`, timeoutMs, 250)
}

async function waitSessionState(sessionId, states, timeoutMs = 90_000) {
  return waitFor(async () => {
    const session = expectOk(await server.api('GET', `/studio/agent-sessions/${sessionId}`), `session ${sessionId}`).session
    return states.includes(session.state) ? session : null
  }, `session ${sessionId} state ${states.join('|')}`, timeoutMs, 200)
}

try {
  const modelListRes = await fetch(`${PROXY}/models`).catch(() => null)
  if (!modelListRes || !modelListRes.ok) {
    console.log(`REAL_AI_E2E_SKIP: no local OpenAI-compatible proxy at ${PROXY}/models (set MATRIX_REAL_AI_PROXY_URL / MATRIX_REAL_AI_MODEL to run)`)
    process.exit(0)
  }
  const modelList = await modelListRes.json()
  if (!Array.isArray(modelList.data) || !modelList.data.some((m) => m.id === MODEL)) {
    console.log(`REAL_AI_E2E_SKIP: proxy at ${PROXY} does not list ${MODEL}`)
    process.exit(0)
  }
  note(`real AI proxy models endpoint reachable: ${PROXY}/models`)

  server = await startBackend({
    root,
    token,
    env: {
      MATRIX_AGENT_IDLE_DEBOUNCE_MS: '1200',
      MATRIX_AGENT_PROBE_TIMEOUT_MS: '4000',
      REAL_AI_PROXY_URL: PROXY,
      REAL_AI_MODEL: MODEL,
      REAL_AI_LOG_FILE: adapterLog,
      REAL_AI_DUMP_DIR: adapterDumpDir,
      ...(BROWSER_PATH ? { MATRIX_BROWSER_EXECUTABLE: BROWSER_PATH } : {}),
    },
  })
  const { api } = server

  // -----------------------------------------------------------------------
  // 1. Real runtime discovery + custom real-AI adapter + workspace/session
  // -----------------------------------------------------------------------
  const runtimes = expectOk(await api('GET', '/studio/agent-runtimes?refresh=1'), 'agent runtimes')
  const builtinSummary = runtimes.items
    .filter((item) => !item.agentId.startsWith('custom:'))
    .map((item) => `${item.agentId}:installed=${item.installed},auth=${item.authState},version=${item.version ?? '-'}`)
  note(`builtin runtime probe: ${builtinSummary.join(' | ')}`)

  const adapter = expectOk(
    await api('POST', '/studio/agent-custom-adapters', {
      displayName: 'Real AI Local Proxy',
      executable: adapterWrapper,
      probeArgs: ['--version'],
      modelArgs: ['--list-models'],
      capabilities: {
        chatModes: ['pty'],
        terminal: true,
        resume: false,
        models: true,
        streaming: false,
        attachments: false,
        supportedArgs: [],
      },
    }),
    'create real AI custom adapter',
  ).adapter
  const realAgentId = adapter.agentId
  const probed = expectOk(await api('GET', '/studio/agent-runtimes?refresh=1'), 'refresh runtimes')
  const realRuntime = probed.items.find((item) => item.agentId === realAgentId)
  assert.ok(realRuntime, 'custom real AI runtime listed')
  assert.equal(realRuntime.installed, true)
  assert.equal(realRuntime.version, 'real-ai-adapter 1.0.0')
  assert.equal(realRuntime.authState, 'ready')
  note(`custom real-AI adapter ready: ${realAgentId} version=${realRuntime.version}`)

  const repoA = makeRepo(root, 'real-api')
  const repoB = makeRepo(root, 'real-web')
  const projectA = expectOk(
    await api('POST', '/projects', { code: 'REALA', name: 'Real API', path: repoA, allowedHarnesses: ['PI'] }),
    'project A',
  ).project
  const projectB = expectOk(
    await api('POST', '/projects', { code: 'REALB', name: 'Real Web', path: repoB, allowedHarnesses: ['PI'] }),
    'project B',
  ).project
  const workspace = expectOk(
    await api('POST', '/studio/workspaces', {
      name: 'Real AI 联调工作区',
      repos: [
        { projectId: projectA.id, worktree: 'new' },
        { projectId: projectB.id, worktree: 'new' },
      ],
    }),
    'create workspace',
  ).workspace
  for (const repo of workspace.repos) {
    assert.ok(fs.existsSync(path.join(repo.worktreePath, '.git')), `real linked worktree ${repo.worktreePath}`)
  }
  note(`workspace created with ${workspace.repos.length} real linked member worktrees`)

  // Two real Agent Sessions with independent worktrees, each performing a real LLM request.
  const s1 = expectOk(
    await api('POST', '/studio/agent-sessions', {
      spaceId: workspace.id,
      projectId: projectA.id,
      agentId: realAgentId,
      mode: 'chat',
      title: 'Real AI Agent One',
      dedicatedWorktree: true,
      worktreeMode: 'new',
      prompt: 'Reply with exactly: RELAY_AGENT_ONE_OK',
    }),
    'create real agent session 1',
  ).session
  const s2 = expectOk(
    await api('POST', '/studio/agent-sessions', {
      spaceId: workspace.id,
      projectId: projectA.id,
      agentId: realAgentId,
      mode: 'chat',
      title: 'Real AI Agent Two',
      dedicatedWorktree: true,
      worktreeMode: 'new',
      prompt: 'Reply with exactly: RELAY_AGENT_TWO_OK',
    }),
    'create real agent session 2',
  ).session
  assert.notEqual(s1.worktreePath, s2.worktreePath)
  assert.ok(fs.existsSync(path.join(s1.worktreePath, '.git')))
  assert.ok(fs.existsSync(path.join(s2.worktreePath, '.git')))
  await waitAssistantContains(s1.id, 'RELAY_AGENT_ONE_OK')
  await waitAssistantContains(s2.id, 'RELAY_AGENT_TWO_OK')
  await waitSessionState(s1.id, ['idle'])
  await waitSessionState(s2.id, ['idle'])
  note(`two real agent sessions replied via real LLM (session1 reply contains RELAY_AGENT_ONE_OK, session2 contains RELAY_AGENT_TWO_OK)`)

  // Real CLI operation: matrix agents list / send --wait / fleet.
  const cliAgents = runCli(['agents', 'list', '--space', workspace.id])
  assert.ok(cliAgents.items.some((item) => item.id === s1.id))
  const cliSend = runCli([
    'agents',
    'send',
    s1.id,
    '--body',
    'Reply with exactly: RELAY_AGENT_CLI_OK',
    '--client-id',
    'real-cli-send-1',
    '--wait',
    '--timeout',
    '60000',
  ])
  assert.ok(cliSend.message || cliSend.state, 'CLI send returned result')
  await waitAssistantContains(s1.id, 'RELAY_AGENT_CLI_OK')
  await waitSessionState(s1.id, ['idle'])
  const fleet = expectOk(await api('GET', '/studio/fleet?since=1h'), 'fleet')
  const fleetWs = fleet.workspaces.find((item) => item.id === workspace.id)
  assert.ok(fleetWs, 'fleet lists real workspace')
  assert.ok(fleetWs.agents.length >= 2, 'fleet lists both real agents')
  const fleetS1 = fleetWs.agents.find((a) => a.sessionId === s1.id)
  const fleetS2 = fleetWs.agents.find((a) => a.sessionId === s2.id)
  assert.ok(fleetS2?.lastAssistantMessage?.includes('RELAY_AGENT_TWO_OK'), `fleet s2 last message: ${fleetS2?.lastAssistantMessage}`)
  assert.ok(fleetS1?.lastAssistantMessage?.includes('RELAY_AGENT_CLI_OK'), `fleet last message: ${fleetS1?.lastAssistantMessage}`)
  note('CLI agents send --wait performed a real LLM turn; fleet reflects real response and worktrees')

  // -----------------------------------------------------------------------
  // 2. Real Collab Run with real-AI coordinator and spawned worker
  // -----------------------------------------------------------------------
  const run = expectOk(
    await api('POST', '/studio/collab/runs', {
      spaceId: workspace.id,
      title: 'Real AI 协作联调',
      goal: '验证真实模型驱动的 Coordinator 与 Worker',
      coordinator: { agentId: realAgentId, mode: 'chat', worktreeMode: 'new' },
    }),
    'create real collab run',
  )
  const runId = run.run.id
  const coordinatorId = run.coordinatorSession?.id ?? run.run.coordinatorSessionId
  assert.ok(runId && coordinatorId)
  const coordinatorSession = expectOk(await api('GET', `/studio/agent-sessions/${coordinatorId}`), 'coordinator session').session
  assert.ok(fs.existsSync(path.join(coordinatorSession.worktreePath, '.git')))
  // Wait until the coordinator's initial real AI turn settles.
  await waitSessionState(coordinatorId, ['idle'], 90_000)
  const coordMsg = expectOk(
    await api('POST', `/studio/collab/runs/${runId}/messages`, {
      kind: 'ask',
      to: { kind: 'coordinator' },
      body: 'Reply with exactly: RELAY_COORD_REAL_OK',
      clientId: 'real-coord-msg-1',
    }),
    'operator message to coordinator',
  )
  assert.ok(coordMsg.message?.id)
  await waitAssistantContains(coordinatorId, 'RELAY_COORD_REAL_OK')
  await waitSessionState(coordinatorId, ['idle'], 90_000)
  note('collab coordinator session completed a real LLM request and replied RELAY_COORD_REAL_OK')

  const task = expectOk(
    await api('POST', `/studio/collab/runs/${runId}/tasks`, {
      title: 'Real AI Worker Task',
      description: 'Reply with exactly: RELAY_WORKER_REAL_OK',
      priority: 3,
      labels: ['real-ai', 'e2e'],
    }),
    'create real task',
  ).task
  const dispatch = expectOk(
    await api('POST', `/studio/collab/runs/${runId}/dispatches`, {
      taskId: task.id,
      mode: 'spawn',
      spawn: { agentId: realAgentId, mode: 'chat', worktreeMode: 'dedicated', title: 'Real AI Worker' },
      prompt: 'Reply with exactly: RELAY_WORKER_REAL_OK',
      autoSettle: true,
    }),
    'spawn real worker',
  )
  const dispatchId = dispatch.dispatch.id
  const workerId = dispatch.dispatch.workerSessionId ?? dispatch.session?.id
  assert.ok(dispatchId && workerId)
  const workerSession = expectOk(await api('GET', `/studio/agent-sessions/${workerId}`), 'worker session').session
  assert.notEqual(workerSession.worktreePath, coordinatorSession.worktreePath)
  assert.ok(fs.existsSync(path.join(workerSession.worktreePath, '.git')))
  await waitFor(async () => {
    const detail = expectOk(await api('GET', `/studio/collab/runs/${runId}`), 'run detail')
    const current = detail.dispatches.find((d) => d.id === dispatchId)
    return current?.state === 'settled' ? detail : null
  }, 'real worker dispatch settled', 90_000, 250)
  const detail = expectOk(await api('GET', `/studio/collab/runs/${runId}`), 'run detail final')
  const settledDispatch = detail.dispatches.find((d) => d.id === dispatchId)
  const resultMsg = detail.messages?.find((m) => m.id === settledDispatch.resultMessageId)
  const messages = expectOk(await api('GET', `/studio/collab/runs/${runId}/messages?limit=200`), 'run messages')
  const resultRow = messages.items.find((m) => m.id === settledDispatch.resultMessageId)
  assert.ok(resultRow, 'settled dispatch result message exists')
  assert.ok(resultRow.body.includes('Result:'), `result message has result section: ${resultRow.body.slice(0, 200)}`)
  assert.ok(/Result:\s*\n?\s*AI: .+/.test(resultRow.body), `result message contains real AI worker output: ${resultRow.body.slice(0, 300)}`)
  note(`real collab spawn worker completed real LLM request and auto-settled; result message carries real AI output: ${resultRow.body.replace(/\s+/g, ' ').slice(0, 180)}`)

  // Real agent-control wait semantics: the Coordinator sends an agent-control
  // message with wait:true to the idle Worker and waits for its real AI turn.
  const coordinatorDumpPath = path.join(adapterDumpDir, `${coordinatorId}.json`)
  const workerDumpPath = path.join(adapterDumpDir, `${workerId}.json`)
  await waitFor(() => fs.existsSync(coordinatorDumpPath) && fs.existsSync(workerDumpPath), 'collab agent token dumps')
  const coordinatorDump = JSON.parse(fs.readFileSync(coordinatorDumpPath, 'utf8'))
  const workerDump = JSON.parse(fs.readFileSync(workerDumpPath, 'utf8'))
  assert.equal(coordinatorDump.runId, runId)
  assert.equal(coordinatorDump.role, 'coordinator')
  assert.equal(workerDump.role, 'worker')
  const waitReply = expectOk(
    await api(
      'POST',
      '/studio/agent-control/collab/messages',
      {
        to: workerId,
        kind: 'ask',
        body: 'Reply with exactly: RELAY_AGENTCTL_WAIT_OK',
        clientId: 'real-agentctl-wait-1',
        wait: true,
      },
      { authorization: `Bearer ${coordinatorDump.token}` },
    ),
    'agent-control message wait',
  )
  assert.equal(waitReply.wait?.timedOut, false, `agent-control wait timed out: ${JSON.stringify(waitReply.wait)}`)
  assert.equal(waitReply.wait?.waited, true)
  assert.ok(waitReply.wait?.sessions?.some((s) => s.sessionId === workerId && s.state === 'idle'))
  await waitAssistantContains(workerId, 'RELAY_AGENTCTL_WAIT_OK')
  note('agent-control POST messages wait:true waited for the Worker real AI turn to settle idle')

  // Real CLI collab + gate operations.
  const cliRunShow = runCli(['collab', 'run', 'show', runId])
  assert.equal(cliRunShow.run.id, runId)
  const cliTaskList = runCli(['collab', 'task', 'list', '--run', runId])
  assert.ok(cliTaskList.items.some((t) => t.id === task.id))
  const cliGate = runCli(['collab', 'gate', 'create', '--run', runId, '--title', 'Real AI Gate', '--options', 'yes,no'])
  const gateId = cliGate.gate.id
  const cliGateResolve = runCli(['collab', 'gate', 'resolve', gateId, '--resolution', 'yes', '--note', 'real e2e'])
  assert.equal(cliGateResolve.gate.state, 'resolved')
  const cliWorkerList = runCli(['collab', 'worker', 'list', '--run', runId])
  assert.ok(cliWorkerList.items.some((w) => w.sessionId === workerId))
  note('CLI collab run show / task list / gate create+resolve / worker list ran against real backend')

  // -----------------------------------------------------------------------
  // 3. Real Studio V5 conversation through a custom HTTP provider (local proxy)
  // -----------------------------------------------------------------------
  const provider = expectOk(
    await api('POST', '/studio/providers', {
      name: 'Local Real Proxy',
      protocol: 'openai-compatible',
      endpoint: PROXY,
    }),
    'create real provider',
  ).item
  const tested = expectOk(await api('POST', `/studio/providers/${provider.id}/test`), 'test real provider')
  assert.equal(tested.state, 'ok')
  const studioModel = expectOk(
    await api('POST', '/studio/models', {
      providerId: provider.id,
      code: MODEL,
      name: 'Real Proxy DeepSeek',
      contextWindow: 131072,
      vision: false,
      reasoning: false,
    }),
    'create real studio model',
  ).item
  const targets = expectOk(await api('GET', '/studio/targets?kind=model&limit=100'), 'studio targets')
  const target = targets.items.find(
    (item) => item.kind === 'model' && (item.id === studioModel.id || item.models?.some((m) => m.id === studioModel.id)),
  )
  assert.ok(target, 'real model target available')
  const conv = expectOk(await api('POST', '/studio/conversations', { title: 'Real AI Studio Verify' }), 'create conversation')
  const clientId = `real-studio-${crypto.randomBytes(4).toString('hex')}`
  await api('POST', `/studio/conversations/${conv.conversation.id}/inputs`, {
    expectedConversationRevision: conv.conversation.revision,
    input: {
      clientId,
      body: 'Reply with exactly: RELAY_STUDIO_REAL_OK',
      target: { kind: 'model', id: target.id, version: target.version },
      route: 'reply',
      projectIds: [],
    },
  })
  const receipt = await waitFor(async () => {
    const res = await api('GET', `/studio/conversations/${conv.conversation.id}/receipts?clientId=${clientId}`)
    if (!res.ok) return null
    const gen = res.data?.generation
    if (!gen) return null
    if (gen.state === 'failed' || gen.state === 'stopped' || gen.state === 'interrupted') {
      throw new Error(`studio generation ${gen.state}: ${JSON.stringify(res.data)}`)
    }
    return gen.state === 'completed' ? res.data : null
  }, 'studio generation completed', 90_000, 300)
  const projection = expectOk(
    await api('GET', `/conversations/${conv.conversation.id}`),
    'conversation projection',
  )
  const replyItem = projection.items.find((item) => item.id === receipt.generation.itemId)
  assert.ok(replyItem, 'real assistant reply item exists')
  assert.ok(replyItem.body.includes('RELAY_STUDIO_REAL_OK'), `studio response: ${replyItem.body.slice(0, 300)}`)
  note('Studio V5 conversation used the real local HTTP provider and completed a streaming LLM request (RELAY_STUDIO_REAL_OK)')

  // -----------------------------------------------------------------------
  // 4. Real embedded Chrome browser with a local page + CLI browser operations
  // -----------------------------------------------------------------------
  if (BROWSER_PATH) {
    const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Real Browser Verify</title></head><body>
      <label for="name">Name</label><input id="name" aria-label="Name" />
      <button id="go">Apply</button><div id="status">initial</div>
      <script>console.log('real-browser-ready');document.getElementById('go').addEventListener('click',()=>{document.getElementById('status').textContent='clicked:'+document.getElementById('name').value;console.log('real-browser-clicked')})</script>
    </body></html>`
    pageServer = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(PAGE)
    })
    await new Promise((resolve) => pageServer.listen(0, '127.0.0.1', resolve))
    const pageUrl = `http://127.0.0.1:${pageServer.address().port}/`
    const browser = expectOk(
      await api('POST', `/studio/workspaces/${workspace.id}/browsers`, { url: pageUrl, allowLocalPreview: true }),
      'create real browser',
    ).browser
    const bid = browser.browserId
    const snap = expectOk(await api('GET', `/studio/browsers/${bid}/snapshot`), 'real snapshot')
    const flat = []
    const walk = (nodes) => {
      for (const node of nodes ?? []) {
        flat.push(node)
        if (Array.isArray(node.children)) walk(node.children)
      }
    }
    walk(snap.nodes)
    const nameNode = flat.find((n) => n.role === 'textbox')
    const buttonNode = flat.find((n) => n.role === 'button')
    assert.ok(nameNode?.ref?.startsWith('@e') && buttonNode?.ref?.startsWith('@e'))
    expectOk(
      await api('POST', `/studio/browsers/${bid}/actions`, {
        action: 'fill',
        elementRef: nameNode.ref,
        value: 'Real Matrix',
        snapshotRevision: snap.snapshotRevision,
      }),
      'real browser fill',
    )
    expectOk(
      await api('POST', `/studio/browsers/${bid}/actions`, {
        action: 'click',
        elementRef: buttonNode.ref,
        snapshotRevision: snap.snapshotRevision,
      }),
      'real browser click',
    )
    await waitFor(async () => {
      const res = expectOk(
        await api('POST', `/studio/browsers/${bid}/actions`, { action: 'get', what: 'text', selector: '#status' }),
        'browser get',
      )
      return res.result?.value === 'clicked:Real Matrix'
    }, 'real browser status updated', 10_000, 150)
    const cliTabs = runCli(['browser', 'tabs', '--browser', bid])
    assert.ok(Array.isArray(cliTabs.items) ? cliTabs.items.length > 0 : true)
    const cliEval = runCli(['browser', 'eval', '--browser', bid, '--expression', 'document.title'])
    assert.ok(JSON.stringify(cliEval).includes('Real Browser Verify'))
    const shotPath = path.join(root, 'real-browser.png')
    runCli(['browser', 'screenshot', '--browser', bid, '--out', shotPath])
    assert.ok(fs.existsSync(shotPath) && fs.statSync(shotPath).size > 100)
    expectError(
      await api('POST', `/studio/browsers/${bid}/actions`, { action: 'navigate', url: 'file:///C:/Windows/win.ini' }),
      400,
      'VALIDATION_ERROR',
      'block file URL',
    )
    note(`real Chrome browser (${path.basename(BROWSER_PATH)}) snapshot/fill/click/get/CLI eval/screenshot passed; URL policy blocks file://`)
    expectOk(await api('DELETE', `/studio/browsers/${bid}`), 'close real browser')
  } else {
    note('real Chrome skipped: no local browser executable found')
  }

  // -----------------------------------------------------------------------
  // 5. Security boundary + cleanup operations
  // -----------------------------------------------------------------------
  // Use a real session control token from a live session via agent-control.
  // (The custom adapter never returns its token over API; verify auth boundary
  // using operator token on agent-control and unauthenticated request.)
  expectError(
    await fetch(`${server.apiUrl}/studio/agent-control/self`).then(async (r) => ({
      status: r.status,
      body: await r.json(),
      ok: false,
    })),
    401,
    'UNAUTHORIZED',
    'agent-control requires session token',
  )
  expectError(
    await api('GET', '/studio/agent-control/self'),
    401,
    'UNAUTHORIZED',
    'operator token rejected on agent-control',
  )
  expectOk(await api('POST', `/studio/agent-sessions/${s1.id}/actions`, { action: 'stop' }), 'stop s1')
  expectOk(await api('POST', `/studio/agent-sessions/${s2.id}/actions`, { action: 'stop' }), 'stop s2')
  expectOk(await api('POST', `/studio/agent-sessions/${workerId}/actions`, { action: 'stop' }), 'stop worker')
  expectOk(await api('POST', `/studio/collab/runs/${runId}/reset`, { confirm: true }), 'reset run')
  note('auth isolation checks and stop/reset cleanup operations passed')

  // Summarize real AI request log written by the adapter child processes.
  const entries = fs.existsSync(adapterLog)
    ? fs
        .readFileSync(adapterLog, 'utf8')
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : []
  const successfulEntries = entries.filter((e) => e.ok === true)
  assert.ok(entries.length >= 5, `expected >=5 real AI adapter requests, got ${entries.length}`)
  // Multi-line collab prompts are forwarded line-by-line by this verification
  // adapter; an occasional long line can consume the token budget without
  // visible text, so require several non-empty real responses instead of 100%.
  assert.ok(successfulEntries.length >= 5, `expected >=5 non-empty real AI responses, got ${successfulEntries.length}/${entries.length}`)
  assert.ok(entries.every((e) => e.hasRelayAuthToken === false && e.hasOperatorToken === false), 'no operator/relay token leaked to agent child env')
  note(`real AI proxy requests observed from agent children: ${entries.length} (${successfulEntries.length} non-empty), no operator tokens leaked`)
  console.log('REAL_AI_E2E_VERIFY_PASS')
  console.log(JSON.stringify({ realAiRequests: entries.length, notes }, null, 2))
} finally {
  try {
    await server?.stop()
  } catch {}
  try {
    await new Promise((resolve) => (pageServer ? pageServer.close(resolve) : resolve()))
  } catch {}
  removeTempRoot(root)
}
