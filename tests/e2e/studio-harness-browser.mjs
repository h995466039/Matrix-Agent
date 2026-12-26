// Deterministic harness E2E: a model-driven session calls studio_browser_open,
// studio_browser_action, studio_browser_read and studio_browser_close against
// the real embedded browser runtime and a local test page. The model transport
// is the deterministic fake OpenCode CLI used by studio-session-tools.mjs.
// No external network or real model is used.
//
// Run after `npm run build`:
//   node tests/e2e/studio-harness-browser.mjs
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import { createServer } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { makeRepo, makeRoot, repoRoot } from '../ui/lib/harness.mjs'

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url))
const FAKE_SCRIPT = path.join(THIS_DIR, '..', 'harness', 'studio-tool-fake-opencode.mjs')
const isWindows = process.platform === 'win32'
const PAGE_HTML = `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>Harness Browser Target</title>
  <style>
    html, body { margin: 0; padding: 0; font-family: sans-serif; }
    #hit { position: absolute; left: 20px; top: 20px; width: 200px; height: 60px; font-size: 18px; }
    #headline { position: absolute; left: 20px; top: 110px; font-size: 22px; }
  </style>
</head>
<body>
  <button id="hit">Click me</button>
  <div id="headline">INITIAL_STATE_91</div>
  <script>
    console.log('harness-page-ready');
    document.getElementById('hit').addEventListener('click', function () {
      document.getElementById('headline').textContent = 'CLICKED_STATE_42';
      console.log('clicked42');
    });
  </script>
</body>
</html>`

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

function createFakeOpencodeWrapper(binDir) {
  fs.mkdirSync(binDir, { recursive: true })
  const wrapper = path.join(binDir, isWindows ? 'opencode.cmd' : 'opencode')
  const contents = isWindows
    ? `@echo off\r\n"${process.execPath}" "${FAKE_SCRIPT}" %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "${FAKE_SCRIPT}" "$@"\n`
  fs.writeFileSync(wrapper, contents, { mode: 0o755 })
  return wrapper
}

async function startTargetPage() {
  const server = http.createServer((request, response) => {
    if (request.url === '/' || request.url === '/index.html') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      response.end(PAGE_HTML)
      return
    }
    response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    response.end('not found')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  return { server, origin: `http://127.0.0.1:${address.port}`, url: `http://127.0.0.1:${address.port}/` }
}

async function startTempBackend(root, binDir, tracePath) {
  const dataDir = path.join(root, 'data')
  const worktrees = path.join(dataDir, 'worktrees')
  fs.mkdirSync(worktrees, { recursive: true })
  const port = await freePort()
  const logs = path.join(root, 'backend.log')
  fs.writeFileSync(logs, '')
  // Keep the real browser/OS profile environment so the locally installed
  // Edge/Chrome can launch headless; isolate only Relay data and fake CLI path.
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !/^(RELAY_|MATRIX_|E2E_)/.test(key) && !/^path$/i.test(key),
    ),
  )
  const env = {
    ...inherited,
    PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
    RELAY_HOST: '127.0.0.1',
    RELAY_PORT: String(port),
    RELAY_DATA_DIR: dataDir,
    RELAY_WORKTREES_ROOT: worktrees,
    RELAY_ALLOWED_WORKTREE_ROOTS: worktrees,
    RELAY_WEB_DIR: path.join(repoRoot, 'frontend', 'dist'),
    RELAY_PROBE_ON_START: 'false',
    RELAY_PROBE_INTERVAL_SEC: '0',
    RELAY_COORDINATOR: 'off',
    // Deterministic fake OpenCode CLI path: keep the built-in Magpie HTTP
    // model out of this catalog so the legacy CLI target exercises the CLI.
    RELAY_STUDIO_DEMO_CATALOG: '1',
    E2E_FAKE_OPENCODE_TRACE: tracePath,
  }
  const child = spawn(process.execPath, [path.join(repoRoot, 'backend', 'dist', 'server.js')], {
    cwd: repoRoot,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.on('data', (chunk) => fs.appendFileSync(logs, chunk))
  child.stderr.on('data', (chunk) => fs.appendFileSync(logs, chunk))
  const baseUrl = `http://127.0.0.1:${port}`
  let seq = 0
  const api = async (method, apiPath, body, extraHeaders = {}) => {
    const response = await fetch(`${baseUrl}/api/v1${apiPath}`, {
      method,
      headers: {
        accept: 'application/json',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(method !== 'GET' ? { 'idempotency-key': `harness-browser-${++seq}` } : {}),
        ...extraHeaders,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    const text = await response.text()
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      parsed = text
    }
    return { status: response.status, body: parsed, data: parsed?.ok ? parsed.data : undefined }
  }
  try {
    for (let attempt = 0; attempt < 120; attempt += 1) {
      if (child.exitCode !== null) throw new Error(`backend exited early: ${fs.readFileSync(logs, 'utf8')}`)
      try {
        if ((await api('GET', '/health')).status === 200) break
      } catch {
        // still booting
      }
      await new Promise((resolve) => setTimeout(resolve, 150))
    }
    return { child, baseUrl, api, logs }
  } catch (error) {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
    throw error
  }
}

function ok(reply, what) {
  assert.ok(reply.status < 400 && reply.body?.ok, `${what}: ${reply.status} ${JSON.stringify(reply.body)?.slice(0, 800)}`)
  return reply.data
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitGeneration(api, cid, timeout = 90000) {
  const deadline = Date.now() + timeout
  let last = null
  while (Date.now() < deadline) {
    const projection = ok(await api('GET', `/conversations/${cid}`), 'projection')
    last = projection.studio
    if (
      !projection.studio.activeGeneration &&
      projection.studio.latestGeneration &&
      !['queued', 'streaming', 'stopping'].includes(projection.studio.latestGeneration.state)
    ) {
      return projection
    }
    await sleep(250)
  }
  throw new Error(`generation did not finish: ${JSON.stringify(last)}`)
}

const root = makeRoot()
const repo = makeRepo(root, 'harness-browser-repo')
const binDir = path.join(root, 'bin')
createFakeOpencodeWrapper(binDir)
const tracePath = path.join(root, 'fake-opencode-trace.jsonl')
const targetPage = await startTargetPage()
const backend = await startTempBackend(root, binDir, tracePath)
let backendPid = backend.child.pid
try {
  const project = ok(
    await backend.api('POST', '/projects', {
      code: 'HARNESS',
      name: 'Harness Browser Repo',
      path: repo,
      allowedHarnesses: ['PI', 'DSH'],
    }),
    'register project',
  ).project
  const conversation = ok(
    await backend.api('POST', '/studio/conversations', {
      title: 'Harness browser tool E2E',
      projectIds: [project.id],
    }),
    'create conversation',
  ).conversation
  const cid = conversation.id
  ok(
    await backend.api('PATCH', `/studio/conversations/${cid}/session-permission`, {
      mode: 'full_access',
    }),
    'set full_access',
  )
  const targets = ok(
    await backend.api('GET', `/studio/targets?conversationId=${cid}&limit=100`),
    'list targets',
  ).items
  const target = targets.find((item) => item.id === 'mdl-opencode-go-deepseek-v41-flash')
  assert.ok(target, 'OpenCode Go target must be available with fake CLI in PATH')

  const plan = [
    { name: 'browser_open', arguments: { url: targetPage.url, allowLocalPreview: true } },
    {
      name: 'browser_action',
      arguments: { browserId: '{{prev.browserId}}', action: 'click', x: 100, y: 50 },
    },
    {
      name: 'browser_read',
      arguments: { browserId: '{{prev.browserId}}', kind: 'all', limit: 20 },
    },
    { name: 'browser_close', arguments: { browserId: '{{prev.browserId}}' } },
  ]
  const prompt = `请打开并点击浏览器目标页面，然后读取结果并关闭。\nE2E_PLAN:${JSON.stringify(plan)}`
  const before = ok(await backend.api('GET', `/conversations/${cid}`), 'projection before submit')
  ok(
    await backend.api('POST', `/studio/conversations/${cid}/inputs`, {
      expectedConversationRevision: before.conversation.revision,
      input: {
        clientId: 'harness-browser-input-1',
        body: prompt,
        attachmentIds: [],
        target: { kind: target.kind, id: target.id, version: target.version },
        route: 'reply',
        intent: 'ask',
        projectIds: [],
      },
    }),
    'submit prompt',
  )
  const projection = await waitGeneration(backend.api, cid)
  assert.equal(projection.studio.latestGeneration.state, 'completed', JSON.stringify(projection.studio.latestGeneration.error))
  const reply = projection.items.filter((item) => item.sourceType === 'studio_reply').at(-1)?.body ?? ''
  assert.match(reply, /E2E_DONE/)
  assert.match(reply, /\[browser_open\] OK/)
  assert.match(reply, /\[browser_action\] OK/)
  assert.match(reply, /\[browser_read\] OK/)
  assert.match(reply, /\[browser_close\] OK/)
  assert.match(reply, /Harness Browser Target|CLICKED_STATE_42|clicked42/)
  assert.match(reply, /CLICKED_STATE_42|clicked42/)

  const tools = projection.items.filter((item) => item.sourceType === 'studio_tool')
  const toolNames = tools.map((item) => item.payload?.name)
  assert.ok(toolNames.includes('browser_open'))
  assert.ok(toolNames.includes('browser_action'))
  assert.ok(toolNames.includes('browser_read'))
  assert.ok(toolNames.includes('browser_close'))
  for (const name of ['browser_open', 'browser_action', 'browser_read', 'browser_close']) {
    const tool = tools.find((item) => item.payload?.name === name)
    assert.equal(tool?.payload?.state, 'completed', `${name} did not complete: ${JSON.stringify(tool?.payload)}`)
    assert.equal(tool?.payload?.decision, 'auto', `${name} was not auto in full_access`)
  }
  const openTool = tools.find((item) => item.payload?.name === 'browser_open')
  assert.match(String(openTool?.payload?.resultPreview ?? ''), /Harness Browser Target/)
  const readTool = tools.find((item) => item.payload?.name === 'browser_read')
  assert.match(String(readTool?.payload?.resultPreview ?? ''), /clicked42|CLICKED_STATE_42/)

  const trace = fs.readFileSync(tracePath, 'utf8')
  assert.match(trace, /"tool":"studio_browser_open"/)
  assert.match(trace, /"tool":"studio_browser_action"/)
  assert.match(trace, /"tool":"studio_browser_read"/)
  assert.match(trace, /"tool":"studio_browser_close"/)

  // Open-browser listing lets the embedded BrowserWorkbench adopt AI-opened sessions.
  const listedBrowser = ok(
    await backend.api('POST', `/studio/conversations/${cid}/browsers`, {
      url: targetPage.url,
      allowLocalPreview: true,
    }),
    'create browser for listing',
  )
  const openBrowsers = ok(
    await backend.api('GET', `/studio/conversations/${cid}/browsers`),
    'list open browsers',
  )
  assert.ok(
    openBrowsers.items.some((item) => item.browserId === listedBrowser.browserId && item.state === 'open'),
    'open browser list must include the live session',
  )
  ok(
    await backend.api('DELETE', `/studio/conversations/${cid}/browsers/${listedBrowser.browserId}`),
    'close listed browser',
  )
  const afterClose = ok(
    await backend.api('GET', `/studio/conversations/${cid}/browsers`),
    'list browsers after close',
  )
  assert.equal(afterClose.items.length, 0)

  console.log(
    'STUDIO HARNESS BROWSER E2E PASS',
    JSON.stringify({
      conversationId: cid,
      targetUrl: targetPage.url,
      tools: toolNames,
      replyTail: reply.slice(-500),
      root,
    }),
  )
} catch (error) {
  console.error('[harness-browser-e2e] FAIL', error)
  try {
    console.error('[harness-browser-e2e] backend log tail:', fs.readFileSync(backend.logs, 'utf8').slice(-4000))
  } catch {}
  process.exitCode = 1
} finally {
  await new Promise((resolve) => targetPage.server.close(() => resolve()))
  if (backendPid) {
    if (isWindows) spawnSync('taskkill', ['/pid', String(backendPid), '/T', '/F'], { stdio: 'ignore' })
    else {
      try {
        process.kill(-backendPid, 'SIGTERM')
      } catch {
        try {
          process.kill(backendPid, 'SIGTERM')
        } catch {}
      }
    }
    backendPid = null
  }
}
