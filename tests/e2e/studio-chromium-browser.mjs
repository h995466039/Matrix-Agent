// P0 E2E: workspace-scoped embedded Chromium browser (managed executable
// override), accessibility snapshot + @eN refs, fill/click/eval/get/screenshot/
// records/annotations, URL/SSRF policy and Agent Session sharing the browser.
// Auto-skips with an explicit reason when no local Chromium/Chrome is present.
//
// Run after `npm run build`:
//   node tests/e2e/studio-chromium-browser.mjs
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import {
  expectError,
  expectOk,
  findLocalBrowser,
  makeFakeAgentWrapper,
  makeRepo,
  makeTempRoot,
  removeTempRoot,
  startBackend,
  waitFor,
} from './studio-v31-helpers.mjs'

const PAGE_HTML = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>V31 Browser E2E</title></head>
<body>
  <label for="name">Full name</label>
  <input id="name" aria-label="Full name" />
  <button id="go">Apply</button>
  <div id="status">initial</div>
  <script>
    console.log('e2e-page-ready');
    document.getElementById('go').addEventListener('click', function () {
      document.getElementById('status').textContent = 'clicked:' + document.getElementById('name').value;
      console.log('e2e-clicked');
    });
  </script>
</body>
</html>`

function flattenNodes(nodes, out = []) {
  for (const node of nodes ?? []) {
    out.push(node)
    if (Array.isArray(node.children)) flattenNodes(node.children, out)
  }
  return out
}

const browserPath = findLocalBrowser()
if (!browserPath) {
  console.log('STUDIO_CHROMIUM_BROWSER_E2E_SKIP: no local Chromium/Chrome executable and no managed runtime installed')
  process.exit(0)
}

const root = makeTempRoot('relay-v31-browser-')
const dumpDir = path.join(root, 'agent-dumps')
const agentWrapper = makeFakeAgentWrapper(root)
let server
let pageServer
try {
  pageServer = http.createServer((request, response) => {
    if (request.url === '/' || request.url === '/index.html') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      response.end(PAGE_HTML)
      return
    }
    response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    response.end('not found')
  })
  await new Promise((resolve) => pageServer.listen(0, '127.0.0.1', resolve))
  const pagePort = pageServer.address().port
  const pageUrl = `http://127.0.0.1:${pagePort}/`

  server = await startBackend({
    root,
    env: {
      MATRIX_BROWSER_EXECUTABLE: browserPath,
      MATRIX_AGENT_EXECUTABLE_PI: agentWrapper,
      MATRIX_AGENT_IDLE_DEBOUNCE_MS: '180',
      MATRIX_AGENT_PROBE_TIMEOUT_MS: '4000',
      FAKE_AGENT_DUMP_DIR: dumpDir,
    },
  })
  const { api } = server

  const runtime = expectOk(await api('GET', '/studio/browser-runtime'), 'browser runtime').runtime
  assert.equal(runtime.available, true)
  assert.equal(runtime.executablePath, browserPath)

  const repo = makeRepo(root, 'browser-repo')
  const project = expectOk(
    await api('POST', '/projects', {
      code: 'BRW',
      name: 'Browser Repo',
      path: repo,
      allowedHarnesses: ['PI'],
    }),
    'create project',
  ).project
  const workspace = expectOk(
    await api('POST', '/studio/workspaces', {
      name: 'Browser E2E 工作区',
      repos: [{ projectId: project.id, worktree: 'new' }],
    }),
    'create workspace',
  ).workspace

  let browserCreateReply
  try {
    browserCreateReply = await api('POST', `/studio/workspaces/${workspace.id}/browsers`, {
      url: pageUrl,
      allowLocalPreview: true,
    })
  } catch (error) {
    console.error('BACKEND LOG TAIL:\n' + fs.readFileSync(server.logs, 'utf8').slice(-3000))
    throw error
  }
  if (!browserCreateReply.ok) {
    console.error('BACKEND LOG TAIL:\n' + fs.readFileSync(server.logs, 'utf8').slice(-3000))
  }
  const created = expectOk(browserCreateReply, 'create workspace browser')
  const browser = created.browser
  const bid = browser.browserId
  assert.equal(browser.state, 'open')
  assert.equal(browser.url, pageUrl)

  // Accessibility snapshot with @eN refs.
  const snapshot = expectOk(await api('GET', `/studio/browsers/${bid}/snapshot`), 'snapshot')
  assert.ok(snapshot.tabId)
  assert.ok(snapshot.snapshotRevision >= 1)
  const flat = flattenNodes(snapshot.nodes)
  const nameNode = flat.find((node) => node.role === 'textbox' && /Full name|name/i.test(String(node.name ?? '')))
  const buttonNode = flat.find((node) => node.role === 'button' && /Apply/.test(String(node.name ?? '')))
  assert.ok(nameNode?.ref?.startsWith('@e'), 'snapshot exposes textbox ref')
  assert.ok(buttonNode?.ref?.startsWith('@e'), 'snapshot exposes button ref')
  assert.ok('bounds' in nameNode)

  const action = (body) => api('POST', `/studio/browsers/${bid}/actions`, body)

  // Stale revision rejected with 409 ELEMENT_REF_STALE.
  expectError(
    await action({
      action: 'fill',
      elementRef: nameNode.ref,
      value: 'Ada',
      snapshotRevision: snapshot.snapshotRevision - 1,
    }),
    409,
    'ELEMENT_REF_STALE',
    'stale snapshot revision',
  )

  // fill + click via elementRef and get/read back.
  expectOk(
    await action({
      action: 'fill',
      elementRef: nameNode.ref,
      value: 'Ada Matrix',
      snapshotRevision: snapshot.snapshotRevision,
    }),
    'fill input',
  )
  const getValue = expectOk(
    await action({
      action: 'get',
      what: 'value',
      elementRef: nameNode.ref,
      snapshotRevision: snapshot.snapshotRevision,
    }),
    'get input value',
  )
  assert.deepEqual(getValue.result, { what: 'value', value: 'Ada Matrix' })
  expectOk(
    await action({
      action: 'click',
      elementRef: buttonNode.ref,
      snapshotRevision: snapshot.snapshotRevision,
    }),
    'click button',
  )
  await waitFor(async () => {
    const status = expectOk(
      await action({ action: 'get', what: 'text', selector: '#status' }),
      'get status text',
    )
    return status.result?.value === 'clicked:Ada Matrix'
  }, 'clicked status')

  // eval bounded to page JSON value.
  const evaluated = expectOk(
    await action({ action: 'eval', expression: "document.getElementById('status').textContent" }),
    'eval page',
  )
  assert.equal(evaluated.result?.value, 'clicked:Ada Matrix')
  const isVisible = expectOk(
    await action({ action: 'is', what: 'visible', selector: '#go' }),
    'is visible',
  )
  assert.equal(isVisible.result?.value, true)

  // Screenshot + live frame endpoints return binary without inline base64 in actions.
  const screenshotRes = await fetch(`${server.apiUrl}/studio/browsers/${bid}/screenshot`)
  assert.equal(screenshotRes.status, 200)
  assert.match(screenshotRes.headers.get('content-type') ?? '', /image\/png/)
  const screenshotBytes = Buffer.from(await screenshotRes.arrayBuffer())
  assert.ok(screenshotBytes.length > 100)
  const liveRes = await fetch(`${server.apiUrl}/studio/browsers/${bid}/live`)
  assert.ok([200, 204].includes(liveRes.status), `live frame status ${liveRes.status}`)

  // Console records include page logs.
  await waitFor(async () => {
    const records = expectOk(await api('GET', `/studio/browsers/${bid}/records?kind=console`), 'records')
    return JSON.stringify(records.records ?? []).includes('e2e-page-ready')
  }, 'console records')

  // Useful diagnostics about the page title.
  const freshSnapshot = expectOk(await api('GET', `/studio/browsers/${bid}/snapshot`), 'fresh snapshot')
  const freshFlat = flattenNodes(freshSnapshot.nodes)
  const freshRef = freshFlat.find((node) => node.role === 'textbox')?.ref ?? freshSnapshot.nodes?.[0]?.ref ?? '@e1'

  // Annotations CRUD on a tab (operator).
  const ann = expectOk(
    await api('POST', `/studio/browsers/${bid}/tabs/${snapshot.tabId}/annotations`, {
      body: 'Check the apply button state',
      selectedRef: freshRef,
      url: pageUrl,
    }),
    'create annotation',
  ).annotation
  assert.equal(ann.createdBy, 'operator')
  assert.equal(ann.selectedRef, freshRef)
  const anns = expectOk(
    await api('GET', `/studio/browsers/${bid}/tabs/${snapshot.tabId}/annotations`),
    'list annotations',
  )
  assert.ok(anns.items.some((item) => item.id === ann.id))

  // URL / SSRF policy blocks control-plane, file and metadata targets.
  expectError(
    await action({ action: 'navigate', url: 'file:///C:/Windows/win.ini' }),
    400,
    'VALIDATION_ERROR',
    'block file URL',
  )
  expectError(
    await action({ action: 'navigate', url: 'http://169.254.169.254/latest/meta-data/' }),
    400,
    'VALIDATION_ERROR',
    'block metadata URL',
  )
  expectError(
    await action({ action: 'navigate', url: 'http://127.0.0.1:4080/' }),
    400,
    'VALIDATION_ERROR',
    'block control plane port',
  )

  // Agent Session shares the same workspace browser via session control token.
  const session = expectOk(
    await api('POST', '/studio/agent-sessions', {
      spaceId: workspace.id,
      projectId: project.id,
      worktreePath: workspace.repos[0].worktreePath,
      agentId: 'pi',
      mode: 'terminal',
      title: 'Browser Agent',
    }),
    'create agent session in workspace',
  ).session
  const dumpFile = path.join(dumpDir, `${session.id}.json`)
  await waitFor(() => fs.existsSync(dumpFile), 'agent env dump')
  const sessionEnv = JSON.parse(fs.readFileSync(dumpFile, 'utf8'))
  const agentAuth = { authorization: `Bearer ${sessionEnv.token}` }
  const agentBrowsers = expectOk(
    await api('GET', '/studio/agent-control/browser', undefined, agentAuth),
    'agent-control browser list',
  )
  assert.ok(agentBrowsers.items.some((item) => item.browserId === bid))
  const agentEval = expectOk(
    await api(
      'POST',
      `/studio/agent-control/browser/${bid}/actions`,
      { action: 'eval', expression: 'document.title', snapshotRevision: undefined },
      agentAuth,
    ),
    'agent-control browser eval',
  )
  assert.equal(agentEval.result?.value, 'V31 Browser E2E')
  const agentAnn = expectOk(
    await api(
      'POST',
      `/studio/agent-control/browser/${bid}/tabs/${snapshot.tabId}/annotations`,
      { body: 'Agent note on same browser', selectedRef: freshRef },
      agentAuth,
    ),
    'agent annotation',
  ).annotation
  assert.equal(agentAnn.createdBy, `agent:${session.id}`)

  // Close browser and ensure it is marked closed.
  const closed = expectOk(await api('DELETE', `/studio/browsers/${bid}`), 'close browser')
  assert.equal(closed.closed, true)
  assert.equal(closed.browser.state, 'closed')
  // Stop the agent session.
  expectOk(await api('POST', `/studio/agent-sessions/${session.id}/actions`, { action: 'stop' }), 'stop agent session')

  console.log('STUDIO_CHROMIUM_BROWSER_E2E_PASS')
} finally {
  try {
    await server?.stop()
  } catch {
    // ignore
  }
  try {
    await new Promise((resolve) => (pageServer ? pageServer.close(resolve) : resolve()))
  } catch {
    // ignore
  }
  removeTempRoot(root)
}
