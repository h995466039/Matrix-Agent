import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { deriveAgentToken } from '../src/auth.js'
import {
  STUDIO_LSP_LIMITS,
  StudioLspManager,
  lspLanguageForPath,
  parseLspCommandLine,
} from '../src/studio/lsp-runtime.js'
import { createTempGitRepo, createTestApp, makeTempDir } from './helper.js'
import type { RuntimeEnvironment } from '../src/env.js'

type TestInstance = Awaited<ReturnType<typeof createTestApp>>
type TestApp = TestInstance['app']

const BASE = '/api/v1'
const OPERATOR_TOKEN = 'operator-studio-lsp-token'

const LSP_ENV_KEYS = [
  'MATRIX_STUDIO_LSP_PYTHON_COMMAND',
  'MATRIX_STUDIO_LSP_JAVA_COMMAND',
  'MATRIX_STUDIO_LSP_GO_COMMAND',
  'MATRIX_STUDIO_LSP_RUST_COMMAND',
  'MATRIX_STUDIO_LSP_TS_COMMAND',
] as const

const FAKE_LSP_SOURCE = String.raw`import fs from 'node:fs'

const argv = process.argv.slice(2)
let pidFile = null
let slowMs = 0
let mode = 'normal'
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i] === '--pid-file' && argv[i + 1]) {
    pidFile = argv[i + 1]
    i += 1
  } else if (argv[i] === '--slow-ms' && argv[i + 1]) {
    slowMs = Number(argv[i + 1]) || 0
    i += 1
  } else if (argv[i] === '--mode' && argv[i + 1]) {
    mode = argv[i + 1]
    i += 1
  }
}
if (pidFile) fs.writeFileSync(pidFile, String(process.pid), 'utf8')

let buffer = Buffer.alloc(0)
const docs = new Map()
const timers = new Map()

function send(message) {
  const body = Buffer.from(JSON.stringify(message), 'utf8')
  const header = Buffer.from('Content-Length: ' + body.length + '\r\n\r\n', 'utf8')
  process.stdout.write(Buffer.concat([header, body]))
}

function diagnosticsFor(text) {
  const out = []
  const lines = text.split(/\r?\n/)
  for (let line = 0; line < lines.length; line += 1) {
    const value = lines[line]
    const bad = value.indexOf('BAD')
    if (bad >= 0) {
      out.push({
        range: { start: { line, character: bad }, end: { line, character: bad + 3 } },
        severity: 1,
        code: 'E001',
        source: 'fake-lsp',
        message: 'Found BAD token',
      })
    }
    const warn = value.indexOf('WARN')
    if (warn >= 0) {
      out.push({
        range: { start: { line, character: warn }, end: { line, character: warn + 4 } },
        severity: 2,
        code: 'W001',
        source: 'fake-lsp',
        message: 'Found WARN token',
      })
    }
  }
  return out
}

function publish(uri, doc) {
  const existingTimer = timers.get(uri)
  if (existingTimer) clearTimeout(existingTimer)
  const version = doc.version
  const fire = () => {
    timers.delete(uri)
    const current = docs.get(uri)
    if (!current || current.version !== version) return
    // Emit a normalized drive-letter URI like real servers (e.g. pyright):
    // file:///c%3A/... instead of the file:///C:/... URI sent in didOpen.
    const publishedUri = uri.replace(/^file:\/\/\/([A-Za-z]):/, (_match, drive) => {
      return 'file:///' + String(drive).toLowerCase() + '%3A'
    })
    send({
      jsonrpc: '2.0',
      method: 'textDocument/publishDiagnostics',
      params: { uri: publishedUri, version, diagnostics: diagnosticsFor(current.text) },
    })
  }
  timers.set(uri, setTimeout(fire, slowMs > 0 ? slowMs : 5))
}

function handleMessage(message) {
  if (!message || typeof message !== 'object') return
  const id = message.id
  const method = message.method
  const params = message.params || {}
  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        capabilities: {
          textDocumentSync: 1,
          completionProvider: { triggerCharacters: ['.'] },
          hoverProvider: true,
          definitionProvider: true,
        },
        serverInfo: { name: 'fake-lsp', version: '1.2.3' },
      },
    })
    return
  }
  if (method === 'initialized') return
  if (method === 'shutdown') {
    send({ jsonrpc: '2.0', id, result: null })
    return
  }
  if (method === 'exit') {
    process.exit(0)
  }
  if (method === 'textDocument/didOpen') {
    const doc = params.textDocument
    docs.set(doc.uri, { version: doc.version, text: doc.text, languageId: doc.languageId })
    publish(doc.uri, docs.get(doc.uri))
    return
  }
  if (method === 'textDocument/didChange') {
    const uri = params.textDocument.uri
    const existing = docs.get(uri)
    const change = params.contentChanges && params.contentChanges[0]
    const text = change && typeof change.text === 'string' ? change.text : existing ? existing.text : ''
    const next = {
      version: params.textDocument.version,
      text,
      languageId: existing ? existing.languageId : 'plaintext',
    }
    docs.set(uri, next)
    publish(uri, next)
    return
  }
  if (method === 'textDocument/didClose') {
    docs.delete(params.textDocument.uri)
    return
  }
  if (method === 'textDocument/completion') {
    if (mode === 'hang') return
    send({
      jsonrpc: '2.0',
      id,
      result: {
        isIncomplete: false,
        items: [
          {
            label: 'BAD_TOKEN',
            kind: 6,
            detail: 'fake variable',
            documentation: { kind: 'markdown', value: 'Docs for BAD_TOKEN' },
            insertText: 'BAD_TOKEN',
          },
          { label: 'print', kind: 3, detail: 'builtin', insertText: 'print()' },
        ],
      },
    })
    return
  }
  if (method === 'textDocument/hover') {
    if (mode === 'crash') process.exit(1)
    send({
      jsonrpc: '2.0',
      id,
      result: {
        contents: { kind: 'markdown', value: '**fake hover**' },
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
      },
    })
    return
  }
  if (method === 'textDocument/definition') {
    const doc = docs.get(params.textDocument.uri)
    if (!doc) {
      send({ jsonrpc: '2.0', id, result: null })
      return
    }
    send({
      jsonrpc: '2.0',
      id,
      result: [
        {
          uri: params.textDocument.uri,
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
        },
      ],
    })
    return
  }
  if (id !== undefined) {
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } })
  }
}

process.stdin.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk])
  while (true) {
    const headerEnd = buffer.indexOf('\r\n\r\n')
    if (headerEnd < 0) return
    const header = buffer.subarray(0, headerEnd).toString('utf8')
    let length = -1
    for (const line of header.split('\r\n')) {
      const match = /^content-length\s*:\s*(\d+)\s*$/i.exec(line)
      if (match) length = Number(match[1])
    }
    if (length < 0) return
    const total = headerEnd + 4 + length
    if (buffer.length < total) return
    const body = buffer.subarray(headerEnd + 4, total).toString('utf8')
    buffer = buffer.subarray(total)
    try {
      handleMessage(JSON.parse(body))
    } catch {
      // Ignore malformed frames in the fixture.
    }
  }
})
process.stdin.on('end', () => process.exit(0))
`

function key(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2, 12)}`
}

function snapshotEnv(): Record<string, string | undefined> {
  const snapshot: Record<string, string | undefined> = {}
  for (const name of LSP_ENV_KEYS) snapshot[name] = process.env[name]
  return snapshot
}

function restoreEnv(snapshot: Record<string, string | undefined>): void {
  for (const name of LSP_ENV_KEYS) {
    const value = snapshot[name]
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
}

function quoteArg(value: string): string {
  if (!/[\s"']/.test(value)) return value
  return `"${value.replace(/"/g, '\\"')}"`
}

function fakeCommand(scriptPath: string, pidFile: string | null, extraArgs: string[] = []): string {
  const parts = [quoteArg(process.execPath), quoteArg(scriptPath)]
  if (pidFile) parts.push('--pid-file', quoteArg(pidFile))
  for (const arg of extraArgs) parts.push(quoteArg(arg))
  return parts.join(' ')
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
  timeoutMs = 6_000,
  label = 'condition',
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await delay(30)
  }
  assert.fail(`Timed out waiting for ${label}`)
}

async function waitForPid(pidFile: string, timeoutMs = 6_000): Promise<number> {
  let pid = 0
  await waitUntil(
    () => {
      try {
        const value = Number(fs.readFileSync(pidFile, 'utf8').trim())
        if (Number.isInteger(value) && value > 0) {
          pid = value
          return true
        }
      } catch {
        // Not written yet.
      }
      return false
    },
    timeoutMs,
    `pid file ${pidFile}`,
  )
  return pid
}

async function registerRepo(app: TestApp, root: string, code: string, token?: string) {
  const repo = createTempGitRepo(root, code.toLowerCase())
  const response = await app.inject({
    method: 'POST',
    url: `${BASE}/projects`,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    payload: { code, name: `${code} Repo`, path: repo, allowedHarnesses: ['PI'] },
  })
  assert.equal(response.statusCode, 201, response.body)
  return {
    repo,
    project: response.json().data.project as { id: string; code: string; path: string },
  }
}

async function createConversation(app: TestApp, projectIds: string[], token?: string) {
  const authHeaders = token ? { authorization: `Bearer ${token}` } : {}
  const created = await app.inject({
    method: 'POST',
    url: `${BASE}/studio/conversations`,
    headers: { ...authHeaders, 'idempotency-key': key('create') },
    payload: {},
  })
  assert.equal(created.statusCode, 201, created.body)
  const conversation = created.json().data.conversation as { id: string; revision: number }
  if (projectIds.length > 0) {
    const attached = await app.inject({
      method: 'POST',
      url: `${BASE}/studio/conversations/${conversation.id}/projects`,
      headers: { ...authHeaders, 'idempotency-key': key('attach') },
      payload: {
        expectedConversationRevision: conversation.revision,
        projectIds,
        purpose: 'Workspace LSP tests',
      },
    })
    assert.equal(attached.statusCode, 200, attached.body)
  }
  return conversation.id
}

interface SetupOptions {
  overrides?: Partial<RuntimeEnvironment>
  authToken?: string
  autoClose?: boolean
  withJunction?: boolean
  prepare?: (root: string, repo: string) => void
}

async function setup(context: TestContext, options: SetupOptions = {}) {
  const envSnapshot = snapshotEnv()
  context.after(() => restoreEnv(envSnapshot))
  for (const name of LSP_ENV_KEYS) delete process.env[name]

  const root = makeTempDir('relay-studio-lsp-')
  const binDir = path.join(root, 'fake-bin')
  fs.mkdirSync(binDir, { recursive: true })
  const scriptPath = path.join(binDir, 'fake-lsp.mjs')
  fs.writeFileSync(scriptPath, FAKE_LSP_SOURCE, 'utf8')

  const instance = await createTestApp(root, {
    ...(options.overrides ?? {}),
    ...(options.authToken ? { authToken: options.authToken } : {}),
  })
  if (options.autoClose !== false) context.after(instance.close)
  const { app, services } = instance
  const token = options.authToken

  const { repo, project } = await registerRepo(app, root, 'LSP', token)
  const { project: foreignProject } = await registerRepo(app, root, 'FOREIGN', token)
  await app.ready()

  const srcDir = path.join(repo, 'src')
  fs.mkdirSync(srcDir, { recursive: true })
  fs.writeFileSync(path.join(srcDir, 'app.py'), 'BAD = 1\n', 'utf8')
  fs.writeFileSync(path.join(srcDir, 'app.ts'), 'const value = 1\n', 'utf8')
  fs.writeFileSync(path.join(srcDir, 'app.go'), 'package main\n', 'utf8')
  fs.writeFileSync(path.join(srcDir, 'app.rs'), 'fn main() {}\n', 'utf8')

  let hasJunction = false
  if (options.withJunction) {
    const outsideDir = path.join(root, 'outside')
    fs.mkdirSync(outsideDir, { recursive: true })
    fs.writeFileSync(path.join(outsideDir, 'secret.py'), 'BAD = 99\n', 'utf8')
    try {
      fs.symlinkSync(
        outsideDir,
        path.join(repo, 'escape-dir'),
        process.platform === 'win32' ? 'junction' : 'dir',
      )
      hasJunction = true
    } catch {
      hasJunction = false
    }
  }
  options.prepare?.(root, repo)

  const conversationId = await createConversation(app, [project.id], token)
  const base = `${BASE}/studio/conversations/${conversationId}/workspace/lsp`
  return {
    root,
    binDir,
    scriptPath,
    instance,
    app,
    services,
    repo,
    project,
    foreignProject,
    conversationId,
    base,
    hasJunction,
    token,
  }
}

function pidFileIn(root: string, name: string): string {
  return path.join(root, `lsp-${name}-${Math.random().toString(36).slice(2, 8)}.pid`)
}

async function pollJson(app: TestApp, method: 'GET' | 'POST', url: string, payload?: unknown, token?: string) {
  const response = await app.inject({
    method,
    url,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}),
  })
  let body: any = null
  try {
    body = response.json()
  } catch {
    body = null
  }
  return { status: response.statusCode, body, raw: response.body, headers: response.headers }
}

test('LSP status reports real local detection, env overrides and honest unavailable states', async context => {
  const env = await setup(context)
  const { app, base, project, root, scriptPath } = env
  const pidFile = pidFileIn(root, 'status')

  process.env.MATRIX_STUDIO_LSP_PYTHON_COMMAND = fakeCommand(scriptPath, pidFile)
  process.env.MATRIX_STUDIO_LSP_JAVA_COMMAND = fakeCommand(scriptPath, null)
  process.env.MATRIX_STUDIO_LSP_TS_COMMAND = fakeCommand(scriptPath, null)
  process.env.MATRIX_STUDIO_LSP_GO_COMMAND = path.join(root, 'missing-gopls-binary')
  process.env.MATRIX_STUDIO_LSP_RUST_COMMAND = '"unterminated'
  process.env.MATRIX_STUDIO_KEY_LSP_TEST = 'studio-secret-do-not-leak'

  const response = await pollJson(app, 'GET', `${base}/status?projectId=${encodeURIComponent(project.id)}`)
  assert.equal(response.status, 200, response.raw)
  assert.equal(response.headers['cache-control'], 'no-store')
  assert.equal(response.raw.includes('studio-secret-do-not-leak'), false)
  const data = response.body.data
  assert.equal(data.projectId, project.id)
  assert.equal(data.workspace.projectCode, 'LSP')
  assert.equal(data.workspace.rootKind, 'project_root')
  assert.equal(data.workspace.rootLabel, 'lsp')

  assert.equal(data.languages.python.language, 'python')
  assert.equal(data.languages.python.available, true)
  assert.equal(data.languages.python.reason, null)
  assert.equal(data.languages.python.override, true)
  assert.equal(data.languages.python.command, process.execPath)
  assert.equal(data.languages.python.args[0], scriptPath)
  assert.equal(data.languages.python.serverName, null)
  assert.equal(data.languages.python.version, null)
  assert.equal(data.languages.python.session, null)

  assert.equal(data.languages.java.available, true)
  assert.equal(data.languages.java.override, true)
  assert.equal(data.languages.java.language, 'java')
  assert.equal(data.languages.java.serverLanguage, 'java')
  assert.equal(data.languages.java.reason, null)
  assert.equal(data.languages.java.serverName, null)
  assert.equal(data.languages.java.session, null)

  assert.equal(data.languages.typescript.available, true)
  assert.equal(data.languages.typescript.override, true)
  assert.equal(data.languages.javascript.available, true)
  assert.equal(data.languages.javascript.serverLanguage, 'typescript')
  assert.equal(data.languages.javascript.override, true)

  assert.equal(lspLanguageForPath('src/Main.java'), 'java')
  assert.equal(lspLanguageForPath('src/app.py'), 'python')
  assert.equal(lspLanguageForPath('src/app.tsx'), 'typescript')
  assert.equal(lspLanguageForPath('src/app.mjs'), 'javascript')
  assert.equal(lspLanguageForPath('README.md'), null)

  assert.equal(data.languages.go.available, false)
  assert.equal(data.languages.go.reason, 'not_installed')
  assert.equal(data.languages.go.override, true)
  assert.equal(data.languages.rust.available, false)
  assert.equal(data.languages.rust.reason, 'invalid_override')
  assert.equal(data.languages.rust.command, null)
  assert.equal(data.languages.rust.spec, undefined)

  assert.equal(data.sessions.active, 0)
  assert.equal(data.sessions.max, STUDIO_LSP_LIMITS.maxSessions)
  assert.equal(data.sessions.idleTtlMs, STUDIO_LSP_LIMITS.idleTtlMs)
  assert.deepEqual(data.sessions.items, [])
  assert.equal(fs.existsSync(pidFile), false, 'status detection must not spawn a server')

  const badQuery = await pollJson(app, 'GET', `${base}/status?projectId=${project.id}&extra=1`)
  assert.equal(badQuery.status, 400, badQuery.raw)
  assert.equal(badQuery.body.error.code, 'VALIDATION_ERROR')

  // Tokenizer is pure: quotes/escapes are parsed, never executed.
  assert.deepEqual(parseLspCommandLine('"C:\\Program Files\\node.exe" --flag "a b" c\\ d'), {
    command: 'C:\\Program Files\\node.exe',
    args: ['--flag', 'a b', 'c d'],
  })
  assert.equal(parseLspCommandLine('node "unclosed'), null)
  assert.equal(parseLspCommandLine('node --x\nwhoami'), null)
})

test('LSP Java sources use an independent Java language-server session', async context => {
  const env = await setup(context)
  const { app, base, project, root, scriptPath } = env
  process.env.MATRIX_STUDIO_LSP_JAVA_COMMAND = fakeCommand(scriptPath, pidFileIn(root, 'java'))

  const diagnostics = await pollJson(app, 'POST', `${base}/diagnostics`, {
    projectId: project.id,
    path: 'src/Main.java',
    content: 'class Main { BAD token }\n',
  })
  assert.equal(diagnostics.status, 200, diagnostics.raw)
  assert.equal(diagnostics.body.data.language, 'java')
  assert.equal(diagnostics.body.data.server, 'fake-lsp')
  assert.equal(diagnostics.body.data.count, 1)
  assert.equal(diagnostics.body.data.diagnostics[0].message, 'Found BAD token')

  const hover = await pollJson(app, 'POST', `${base}/request`, {
    projectId: project.id,
    path: 'src/Main.java',
    content: 'class Main {}\n',
    method: 'hover',
    position: { line: 0, character: 6 },
  })
  assert.equal(hover.status, 200, hover.raw)
  assert.equal(hover.body.data.language, 'java')
  assert.equal(hover.body.data.hover.contents, '**fake hover**')

  const status = await pollJson(app, 'GET', `${base}/status?projectId=${encodeURIComponent(project.id)}`)
  assert.equal(status.status, 200, status.raw)
  assert.equal(status.body.data.languages.java.available, true)
  assert.equal(status.body.data.languages.java.session.language, 'java')
  assert.equal(status.body.data.languages.java.session.server, 'fake-lsp')
})

test('LSP diagnostics synced from editor content publishes real diagnostics and updates via didChange', async context => {
  const env = await setup(context)
  const { app, base, project, root, scriptPath, services, conversationId } = env
  const pidFile = pidFileIn(root, 'diag')
  process.env.MATRIX_STUDIO_LSP_PYTHON_COMMAND = fakeCommand(scriptPath, pidFile)

  const first = await pollJson(app, 'POST', `${base}/diagnostics`, {
    projectId: project.id,
    path: 'src/app.py',
    content: 'BAD = 1\n',
  })
  assert.equal(first.status, 200, first.raw)
  assert.equal(first.headers['cache-control'], 'no-store')
  const firstData = first.body.data
  assert.equal(firstData.language, 'python')
  assert.equal(firstData.server, 'fake-lsp')
  assert.equal(firstData.timedOut, false)
  assert.equal(firstData.documentVersion, 1)
  assert.equal(firstData.count, 1)
  assert.deepEqual(firstData.diagnostics, [
    {
      line: 1,
      column: 1,
      endLine: 1,
      endColumn: 4,
      severity: 'error',
      message: 'Found BAD token',
      source: 'fake-lsp',
      code: 'E001',
    },
  ])

  // Same content returns the cached publish for the same document version.
  const cached = await pollJson(app, 'POST', `${base}/diagnostics`, {
    projectId: project.id,
    path: 'src/app.py',
    content: 'BAD = 1\n',
  })
  assert.equal(cached.status, 200, cached.raw)
  assert.equal(cached.body.data.documentVersion, 1)
  assert.equal(cached.body.data.count, 1)

  // New content increments version and triggers didChange.
  const second = await pollJson(app, 'POST', `${base}/diagnostics`, {
    projectId: project.id,
    path: 'src/app.py',
    content: 'ok = 1\nWARN = 2\n',
  })
  assert.equal(second.status, 200, second.raw)
  assert.equal(second.body.data.documentVersion, 2)
  assert.equal(second.body.data.timedOut, false)
  assert.deepEqual(second.body.data.diagnostics, [
    {
      line: 2,
      column: 1,
      endLine: 2,
      endColumn: 5,
      severity: 'warning',
      message: 'Found WARN token',
      source: 'fake-lsp',
      code: 'W001',
    },
  ])

  const cleaned = await pollJson(app, 'POST', `${base}/diagnostics`, {
    projectId: project.id,
    path: 'src/app.py',
    content: 'ok = 1\n',
  })
  assert.equal(cleaned.status, 200, cleaned.raw)
  assert.equal(cleaned.body.data.documentVersion, 3)
  assert.equal(cleaned.body.data.timedOut, false)
  assert.deepEqual(cleaned.body.data.diagnostics, [])

  const pid = await waitForPid(pidFile)
  assert.ok(isAlive(pid), 'fake LSP server should be running')
  const status = await pollJson(app, 'GET', `${base}/status?projectId=${encodeURIComponent(project.id)}`)
  assert.equal(status.status, 200, status.raw)
  const statusData = status.body.data
  assert.equal(statusData.sessions.active, 1)
  assert.equal(statusData.sessions.items.length, 1)
  assert.equal(statusData.languages.python.available, true)
  assert.equal(statusData.languages.python.serverName, 'fake-lsp')
  assert.equal(statusData.languages.python.version, '1.2.3')
  assert.equal(statusData.languages.python.session.pid, pid)
  assert.equal(statusData.languages.python.session.documents, 1)
  assert.equal(statusData.languages.python.session.server, 'fake-lsp')
  assert.equal(statusData.languages.python.session.version, '1.2.3')
  assert.equal(typeof statusData.languages.python.session.startedAt, 'string')
  assert.equal(typeof statusData.languages.python.session.lastUsedAt, 'string')
  assert.equal(statusData.languages.python.session.idleTtlMs, STUDIO_LSP_LIMITS.idleTtlMs)

  // Slow server: diagnostics waits briefly, then returns empty + timedOut honestly.
  const slowPidFile = pidFileIn(root, 'slow')
  process.env.MATRIX_STUDIO_LSP_PYTHON_COMMAND = fakeCommand(scriptPath, slowPidFile, [
    '--slow-ms',
    '1500',
  ])
  const slowManager = new StudioLspManager(services.db, {
    diagnosticsTimeoutMs: 60,
    idleTtlMs: 60_000,
    enableIdleTimer: false,
    env: process.env,
  })
  try {
    const slow = await slowManager.diagnostics(conversationId, {
      projectId: project.id,
      path: 'src/slow.py',
      content: 'BAD = 1\n',
    })
    assert.equal(slow.timedOut, true)
    assert.deepEqual(slow.diagnostics, [])
    assert.equal(slow.count, 0)
    assert.equal(slow.server, 'fake-lsp')
    assert.equal(fs.existsSync(slowPidFile), true)
  } finally {
    await slowManager.closeAll()
  }
})

test('LSP completion, hover and definition return normalized JSON-RPC results', async context => {
  const env = await setup(context)
  const { app, base, project, root, scriptPath, repo } = env
  process.env.MATRIX_STUDIO_LSP_PYTHON_COMMAND = fakeCommand(scriptPath, pidFileIn(root, 'req'))

  const content = 'BAD = 1\n'
  const completion = await pollJson(app, 'POST', `${base}/request`, {
    projectId: project.id,
    path: 'src/app.py',
    content,
    method: 'completion',
    position: { line: 0, character: 2 },
  })
  assert.equal(completion.status, 200, completion.raw)
  const completionData = completion.body.data
  assert.equal(completionData.language, 'python')
  assert.equal(completionData.server, 'fake-lsp')
  assert.equal(completionData.method, 'completion')
  assert.equal(completionData.isIncomplete, false)
  assert.equal(completionData.truncated, false)
  assert.deepEqual(completionData.items, [
    {
      label: 'BAD_TOKEN',
      kind: 'variable',
      kindNumber: 6,
      detail: 'fake variable',
      documentation: 'Docs for BAD_TOKEN',
      insertText: 'BAD_TOKEN',
    },
    {
      label: 'print',
      kind: 'function',
      kindNumber: 3,
      detail: 'builtin',
      documentation: null,
      insertText: 'print()',
    },
  ])

  const hover = await pollJson(app, 'POST', `${base}/request`, {
    projectId: project.id,
    path: 'src/app.py',
    content,
    method: 'hover',
    position: { line: 0, character: 1 },
  })
  assert.equal(hover.status, 200, hover.raw)
  assert.deepEqual(hover.body.data, {
    language: 'python',
    server: 'fake-lsp',
    method: 'hover',
    hover: {
      contents: '**fake hover**',
      range: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 4 },
    },
  })

  const definition = await pollJson(app, 'POST', `${base}/request`, {
    projectId: project.id,
    path: 'src/app.py',
    content,
    method: 'definition',
    position: { line: 0, character: 1 },
  })
  assert.equal(definition.status, 200, definition.raw)
  assert.deepEqual(definition.body.data, {
    language: 'python',
    server: 'fake-lsp',
    method: 'definition',
    truncated: false,
    locations: [
      {
        uri: pathToFileURL(path.join(repo, 'src', 'app.py')).toString(),
        path: 'src/app.py',
        line: 1,
        column: 1,
        endLine: 1,
        endColumn: 4,
      },
    ],
  })

  const badMethod = await pollJson(app, 'POST', `${base}/request`, {
    projectId: project.id,
    path: 'src/app.py',
    content,
    method: 'references',
    position: { line: 0, character: 0 },
  })
  assert.equal(badMethod.status, 400, badMethod.raw)
  assert.equal(badMethod.body.error.code, 'VALIDATION_ERROR')

  const badPosition = await pollJson(app, 'POST', `${base}/request`, {
    projectId: project.id,
    path: 'src/app.py',
    content,
    method: 'hover',
    position: { line: -1, character: 0 },
  })
  assert.equal(badPosition.status, 400, badPosition.raw)
  assert.equal(badPosition.body.error.code, 'VALIDATION_ERROR')

  const extraField = await pollJson(app, 'POST', `${base}/request`, {
    projectId: project.id,
    path: 'src/app.py',
    content,
    method: 'hover',
    position: { line: 0, character: 0 },
    extra: true,
  })
  assert.equal(extraField.status, 400, extraField.raw)
  assert.equal(extraField.body.error.code, 'VALIDATION_ERROR')

  // Explicit language selects the requested server without relying on extension.
  const explicitLanguage = await pollJson(app, 'POST', `${base}/request`, {
    projectId: project.id,
    path: 'src/script.txt',
    content,
    language: 'python',
    method: 'hover',
    position: { line: 0, character: 0 },
  })
  assert.equal(explicitLanguage.status, 200, explicitLanguage.raw)
  assert.equal(explicitLanguage.body.data.language, 'python')
  assert.equal(explicitLanguage.body.data.hover.contents, '**fake hover**')
})

test('LSP routes enforce operator auth, conversation membership, path safety and bounds', async context => {
  const env = await setup(context, { authToken: OPERATOR_TOKEN, withJunction: true })
  const { app, base, project, foreignProject, repo, conversationId, scriptPath, root, hasJunction } = env
  process.env.MATRIX_STUDIO_LSP_PYTHON_COMMAND = fakeCommand(scriptPath, pidFileIn(root, 'auth'))
  const agentToken = deriveAgentToken(OPERATOR_TOKEN)

  const noToken = await pollJson(app, 'GET', `${base}/status?projectId=${encodeURIComponent(project.id)}`)
  assert.equal(noToken.status, 401, noToken.raw)
  assert.equal(noToken.body.error.code, 'UNAUTHORIZED')

  const agentStatus = await pollJson(
    app,
    'GET',
    `${base}/status?projectId=${encodeURIComponent(project.id)}`,
    undefined,
    agentToken,
  )
  assert.equal(agentStatus.status, 403, agentStatus.raw)
  assert.equal(agentStatus.body.error.code, 'PATH_NOT_ALLOWED')

  const agentDiag = await pollJson(
    app,
    'POST',
    `${base}/diagnostics`,
    { projectId: project.id, path: 'src/app.py', content: 'BAD = 1\n' },
    agentToken,
  )
  assert.equal(agentDiag.status, 403, agentDiag.raw)
  assert.ok(
    agentDiag.body.error.code === 'FORBIDDEN' || agentDiag.body.error.code === 'PATH_NOT_ALLOWED',
    agentDiag.raw,
  )

  const operatorStatus = await pollJson(
    app,
    'GET',
    `${base}/status?projectId=${encodeURIComponent(project.id)}`,
    undefined,
    OPERATOR_TOKEN,
  )
  assert.equal(operatorStatus.status, 200, operatorStatus.raw)

  const foreign = await pollJson(
    app,
    'POST',
    `${base}/diagnostics`,
    { projectId: foreignProject.id, path: 'src/app.py', content: 'BAD = 1\n' },
    OPERATOR_TOKEN,
  )
  assert.equal(foreign.status, 422, foreign.raw)
  assert.equal(foreign.body.error.code, 'TARGET_SCOPE_MISMATCH')

  const missingProject = await pollJson(
    app,
    'POST',
    `${base}/diagnostics`,
    { projectId: 'PRJ-MISSING', path: 'src/app.py', content: 'BAD = 1\n' },
    OPERATOR_TOKEN,
  )
  assert.equal(missingProject.status, 404, missingProject.raw)
  assert.equal(missingProject.body.error.code, 'RESOURCE_NOT_FOUND')

  const missingConversation = await pollJson(
    app,
    'POST',
    `${BASE}/studio/conversations/CNV-MISSING/workspace/lsp/diagnostics`,
    { projectId: project.id, path: 'src/app.py', content: 'BAD = 1\n' },
    OPERATOR_TOKEN,
  )
  assert.equal(missingConversation.status, 404, missingConversation.raw)

  const pathCases: Array<{ path: string; reason?: string }> = [
    { path: '../outside.py', reason: 'path_traversal' },
    { path: path.join(repo, 'src', 'app.py'), reason: 'path_escape' },
    { path: 'src\\app.py', reason: 'path_escape' },
    { path: '.git/config', reason: 'protected_path' },
    { path: '.env', reason: 'protected_path' },
    { path: 'credentials.json', reason: 'protected_path' },
    { path: 'src/../../outside/secret.py', reason: 'path_traversal' },
  ]
  for (const testCase of pathCases) {
    const response = await pollJson(
      app,
      'POST',
      `${base}/diagnostics`,
      { projectId: project.id, path: testCase.path, content: 'BAD = 1\n' },
      OPERATOR_TOKEN,
    )
    assert.equal(response.status, 403, `${testCase.path}: ${response.raw}`)
    assert.equal(response.body.error.code, 'PATH_NOT_ALLOWED', `${testCase.path}: ${response.raw}`)
    if (testCase.reason) {
      assert.equal(response.body.error.details.reason, testCase.reason, testCase.path)
    }
  }

  if (hasJunction) {
    const escaped = await pollJson(
      app,
      'POST',
      `${base}/diagnostics`,
      { projectId: project.id, path: 'escape-dir/secret.py', content: 'BAD = 1\n' },
      OPERATOR_TOKEN,
    )
    assert.equal(escaped.status, 403, escaped.raw)
    assert.equal(escaped.body.error.code, 'PATH_NOT_ALLOWED')
    assert.ok(
      escaped.body.error.details.reason === 'symlink' ||
        escaped.body.error.details.reason === 'outside_workspace',
      escaped.raw,
    )
  }

  const unsupported = await pollJson(
    app,
    'POST',
    `${base}/diagnostics`,
    { projectId: project.id, path: 'README.md', content: '# hello\n' },
    OPERATOR_TOKEN,
  )
  assert.equal(unsupported.status, 422, unsupported.raw)
  assert.equal(unsupported.body.error.code, 'LSP_UNSUPPORTED_LANGUAGE')

  const tooLarge = await pollJson(
    app,
    'POST',
    `${base}/diagnostics`,
    {
      projectId: project.id,
      path: 'src/app.py',
      content: 'a'.repeat(STUDIO_LSP_LIMITS.maxContentBytes + 1),
    },
    OPERATOR_TOKEN,
  )
  assert.equal(tooLarge.status, 413, tooLarge.raw)
  assert.equal(tooLarge.body.error.code, 'REQUEST_TOO_LARGE')
  assert.equal(tooLarge.body.error.details.reason, 'content_too_large')

  const nulContent = await pollJson(
    app,
    'POST',
    `${base}/diagnostics`,
    { projectId: project.id, path: 'src/app.py', content: 'BAD\0 = 1\n' },
    OPERATOR_TOKEN,
  )
  assert.equal(nulContent.status, 415, nulContent.raw)
  assert.equal(nulContent.body.error.code, 'VALIDATION_ERROR')

  const badBody = await pollJson(
    app,
    'POST',
    `${base}/diagnostics`,
    { projectId: project.id, path: 'src/app.py', content: 'BAD = 1\n', extra: 1 },
    OPERATOR_TOKEN,
  )
  assert.equal(badBody.status, 400, badBody.raw)
  assert.equal(badBody.body.error.code, 'VALIDATION_ERROR')

  // None of the rejected requests may have spawned a language server session.
  const status = await pollJson(
    app,
    'GET',
    `${base}/status?projectId=${encodeURIComponent(project.id)}`,
    undefined,
    OPERATOR_TOKEN,
  )
  assert.equal(status.status, 200, status.raw)
  assert.equal(status.body.data.sessions.active, 0)
})

test('LSP unavailable server returns 422 LSP_UNAVAILABLE and never fabricates results', async context => {
  const env = await setup(context)
  const { app, base, project, root } = env
  process.env.MATRIX_STUDIO_LSP_GO_COMMAND = path.join(root, 'definitely-missing-gopls')

  const diagnostics = await pollJson(app, 'POST', `${base}/diagnostics`, {
    projectId: project.id,
    path: 'src/app.go',
    content: 'package main\n// BAD\n',
  })
  assert.equal(diagnostics.status, 422, diagnostics.raw)
  assert.equal(diagnostics.body.ok, false)
  assert.equal(diagnostics.body.error.code, 'LSP_UNAVAILABLE')
  assert.equal(diagnostics.body.error.details.language, 'go')
  assert.equal(diagnostics.body.error.details.serverLanguage, 'go')
  assert.equal(diagnostics.body.error.details.reason, 'not_installed')
  assert.equal(diagnostics.body.error.details.override, true)
  assert.equal(diagnostics.body.data, undefined)

  const completion = await pollJson(app, 'POST', `${base}/request`, {
    projectId: project.id,
    path: 'src/app.go',
    content: 'package main\n',
    method: 'completion',
    position: { line: 0, character: 0 },
  })
  assert.equal(completion.status, 422, completion.raw)
  assert.equal(completion.body.error.code, 'LSP_UNAVAILABLE')
  assert.equal(completion.body.data, undefined)

  const status = await pollJson(app, 'GET', `${base}/status?projectId=${encodeURIComponent(project.id)}`)
  assert.equal(status.status, 200, status.raw)
  assert.equal(status.body.data.languages.go.available, false)
  assert.equal(status.body.data.languages.go.reason, 'not_installed')
  assert.equal(status.body.data.sessions.active, 0)
})

test('LSP manager bounds sessions, closes idle servers and terminates child trees', async context => {
  const env = await setup(context, { autoClose: false })
  const { app, base, project, scriptPath, root, services, conversationId, instance } = env
  const pythonPidFile = pidFileIn(root, 'idle-py')
  const tsPidFile = pidFileIn(root, 'idle-ts')
  const appPidFile = pidFileIn(root, 'appclose-py')
  process.env.MATRIX_STUDIO_LSP_PYTHON_COMMAND = fakeCommand(scriptPath, pythonPidFile)
  process.env.MATRIX_STUDIO_LSP_TS_COMMAND = fakeCommand(scriptPath, tsPidFile)

  const manager = new StudioLspManager(services.db, {
    idleTtlMs: 120,
    maxSessions: 1,
    diagnosticsTimeoutMs: 1_000,
    enableIdleTimer: true,
    env: process.env,
  })
  try {
    const py = await manager.diagnostics(conversationId, {
      projectId: project.id,
      path: 'src/app.py',
      content: 'BAD = 1\n',
    })
    assert.equal(py.count, 1)
    assert.equal(manager.activeSessionCount(), 1)
    const pyPid = await waitForPid(pythonPidFile)
    assert.ok(isAlive(pyPid), 'python fake server should be alive')

    // maxSessions=1 evicts the python session when a TypeScript session starts.
    const ts = await manager.request(conversationId, {
      projectId: project.id,
      path: 'src/app.ts',
      content: 'const value = 1\n',
      method: 'hover',
      position: { line: 0, character: 1 },
    })
    assert.equal(ts.method, 'hover')
    assert.equal(manager.activeSessionCount(), 1)
    const tsPid = await waitForPid(tsPidFile)
    assert.ok(isAlive(tsPid), 'typescript fake server should be alive')
    await waitUntil(() => !isAlive(pyPid), 6_000, 'evicted python server exit')

    // Idle TTL sweep closes the remaining session and kills its process.
    await waitUntil(
      async () => {
        await manager.sweepIdle()
        return manager.activeSessionCount() === 0 && !isAlive(tsPid)
      },
      6_000,
      'idle server cleanup',
    )
  } finally {
    await manager.closeAll()
  }

  // App close hook terminates sessions created through the HTTP routes.
  process.env.MATRIX_STUDIO_LSP_PYTHON_COMMAND = fakeCommand(scriptPath, appPidFile)
  const response = await pollJson(app, 'POST', `${base}/diagnostics`, {
    projectId: project.id,
    path: 'src/app.py',
    content: 'BAD = 1\n',
  })
  assert.equal(response.status, 200, response.raw)
  const appPid = await waitForPid(appPidFile)
  assert.ok(isAlive(appPid), 'app route fake server should be alive')
  await instance.close()
  await waitUntil(() => !isAlive(appPid), 6_000, 'app close server cleanup')
  // Let Windows release the child's cwd handle before the test temp dir is removed.
  await delay(150)
})
