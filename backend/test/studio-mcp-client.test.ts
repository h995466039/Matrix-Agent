import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import test from 'node:test'
import type { AddressInfo } from 'node:net'
import { createTempGitRepo, createTestApp, makeTempDir } from './helper.js'
import { fetchMcpTools, invokeMcpTool, McpClientError } from '../src/studio/mcp-client.js'

type TestInstance = Awaited<ReturnType<typeof createTestApp>>
type TestApp = TestInstance['app']

const AGENT_TARGET = { kind: 'agent', id: 'ag-qh', version: 1 } as const

const FAKE_STDIO_SOURCE = `
const markerPath = process.argv[2]
if (markerPath) require('node:fs').writeFileSync(markerPath, 'started')
let buffer = ''
const tools = [
  {
    name: 'echo',
    description: 'Echo text',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  },
  { name: 'env_probe', description: '' },
  { name: 'error_tool', description: 'Returns an MCP tool error', inputSchema: { type: 'object', properties: {} } },
  { name: 'rpc_error', description: 'Returns a JSON-RPC error', inputSchema: { type: 'object', properties: {} } },
  { name: 'hang', description: 'Never answers tools/call', inputSchema: { type: 'object', properties: {} } },
]
function send(message) {
  process.stdout.write(JSON.stringify(message) + '\\n')
}
function handle(message) {
  if (!message || typeof message !== 'object') return
  if (message.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: message.id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'fake-stdio', version: '1.0.0' },
      },
    })
    return
  }
  if (message.method === 'notifications/initialized') return
  if (message.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: message.id, result: { tools } })
    return
  }
  if (message.method === 'tools/call') {
    const params = message.params || {}
    const name = params.name
    const args = params.arguments || {}
    if (name === 'echo') {
      send({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          content: [
            {
              type: 'text',
              text: 'echo:' + (args.text || '') + ' bearer=Bearer sk-test-secret-123456 token=supersecret',
            },
          ],
          isError: false,
        },
      })
      return
    }
    if (name === 'env_probe') {
      const data = {
        path: Boolean(process.env.PATH),
        home: Boolean(process.env.USERPROFILE || process.env.HOME),
        relayToken: process.env.RELAY_AUTH_TOKEN || null,
        studioKey: process.env.MATRIX_STUDIO_KEY_MCP_FAKE || null,
        mcpVar: process.env.MCP_SHOULD_NOT_LEAK || null,
      }
      send({
        jsonrpc: '2.0',
        id: message.id,
        result: { content: [{ type: 'text', text: JSON.stringify(data) }], isError: false },
      })
      return
    }
    if (name === 'error_tool') {
      send({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          content: [{ type: 'text', text: 'tool failed token=sk-tool-secret-abc' }],
          isError: true,
        },
      })
      return
    }
    if (name === 'rpc_error') {
      send({
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32602, message: 'bad args token=sk-rpc-secret-xyz' },
      })
      return
    }
    if (name === 'hang') return
    send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Unknown tool' } })
    return
  }
  if (message.id !== undefined) {
    send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } })
  }
}
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let index
  while ((index = buffer.indexOf('\\n')) !== -1) {
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    if (!line) continue
    try {
      handle(JSON.parse(line))
    } catch {}
  }
})
process.stdin.on('end', () => process.exit(0))
`

const HUGE_STDIO_SOURCE = `
let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let index
  while ((index = buffer.indexOf('\\n')) !== -1) {
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    if (!line) continue
    let message
    try { message = JSON.parse(line) } catch { continue }
    if (message.method === 'initialize') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: message.id,
        result: { protocolVersion: '2024-11-05', capabilities: {}, big: 'x'.repeat(4000) },
      }) + '\\n')
    }
  }
})
`

function idKey(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2)}`
}

async function inject(
  app: TestApp,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  url: string,
  payload?: unknown,
  keyValue?: string,
) {
  const headers: Record<string, string> = {}
  if (keyValue !== undefined) headers['idempotency-key'] = keyValue
  const options: Record<string, unknown> = { method, url, headers }
  if (payload !== undefined) options.payload = payload
  return app.inject(options as Parameters<TestApp['inject']>[0])
}

async function createConversation(app: TestApp): Promise<{ id: string; revision: number }> {
  const response = await inject(app, 'POST', '/api/v1/studio/conversations', {}, idKey('conv'))
  assert.equal(response.statusCode, 201, response.body)
  return response.json().data.conversation
}

async function registerRepo(app: TestApp, root: string, code: string): Promise<{ id: string; code: string }> {
  const repo = createTempGitRepo(root, code.toLowerCase())
  const response = await inject(app, 'POST', '/api/v1/projects', {
    code,
    name: `${code} Repo`,
    path: repo,
    allowedHarnesses: ['PI'],
  })
  assert.equal(response.statusCode, 201, response.body)
  return response.json().data.project
}

async function attachProjects(
  app: TestApp,
  conversationId: string,
  projectIds: string[],
  expectedConversationRevision: number,
) {
  const response = await inject(
    app,
    'POST',
    `/api/v1/studio/conversations/${conversationId}/projects`,
    {
      expectedConversationRevision,
      projectIds,
      purpose: 'MCP scope test conversation',
    },
    idKey('attach'),
  )
  assert.equal(response.statusCode, 200, response.body)
}

interface FakeTool {
  name: string
  description?: string
  inputSchema?: Record<string, unknown>
}

interface RecordedMcpRequest {
  method: string
  url: string
  headers: http.IncomingHttpHeaders
  body: Record<string, unknown> | null
}

async function startFakeMcpHttp(options: {
  sessionId?: string
  sse?: boolean
  tools?: FakeTool[]
  authToken?: string
  redirectTo?: string
  errorStatus?: number
  hang?: boolean
  callText?: (name: string, args: Record<string, unknown>) => string
} = {}) {
  const requests: RecordedMcpRequest[] = []
  let tools: FakeTool[] =
    options.tools ?? [
      {
        name: 'lookup',
        description: 'Lookup docs',
        inputSchema: {
          type: 'object',
          properties: { query: { type: 'string' } },
          required: ['query'],
        },
      },
    ]

  const server = http.createServer((request, response) => {
    if (options.hang) {
      requests.push({
        method: request.method ?? '',
        url: request.url ?? '',
        headers: request.headers,
        body: null,
      })
      return
    }
    if (options.redirectTo) {
      requests.push({
        method: request.method ?? '',
        url: request.url ?? '',
        headers: request.headers,
        body: null,
      })
      response.writeHead(302, { location: options.redirectTo })
      response.end()
      return
    }
    if (options.errorStatus) {
      requests.push({
        method: request.method ?? '',
        url: request.url ?? '',
        headers: request.headers,
        body: null,
      })
      response.writeHead(options.errorStatus, { 'content-type': 'application/json' })
      response.end('{"error":"server failure token=sk-http-body-secret"}')
      return
    }
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      let body: Record<string, unknown> | null = null
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
      } catch {
        body = null
      }
      requests.push({
        method: request.method ?? '',
        url: request.url ?? '',
        headers: request.headers,
        body,
      })
      if (!body) {
        response.writeHead(400, { 'content-type': 'application/json' })
        response.end('{"error":"bad json"}')
        return
      }
      const method = typeof body.method === 'string' ? body.method : ''
      if (options.authToken && request.headers.authorization !== `Bearer ${options.authToken}`) {
        response.writeHead(401, { 'content-type': 'application/json' })
        response.end('{"error":"unauthorized"}')
        return
      }
      if (
        options.sessionId &&
        method !== 'initialize' &&
        request.headers['mcp-session-id'] !== options.sessionId
      ) {
        response.writeHead(400, { 'content-type': 'application/json' })
        response.end('{"error":"missing session"}')
        return
      }
      const respond = (message: unknown) => {
        const headers: Record<string, string> = {}
        if (options.sessionId) headers['mcp-session-id'] = options.sessionId
        if (options.sse) {
          headers['content-type'] = 'text/event-stream; charset=utf-8'
          headers['cache-control'] = 'no-cache'
          response.writeHead(200, headers)
          const line = `data: ${JSON.stringify(message)}\n\n`
          response.write(': connected\n\n')
          response.write(line.slice(0, 12))
          response.write(line.slice(12))
          response.end()
        } else {
          headers['content-type'] = 'application/json; charset=utf-8'
          response.writeHead(200, headers)
          response.end(JSON.stringify(message))
        }
      }
      if (method === 'notifications/initialized' || body.id === undefined) {
        if (options.sessionId) response.setHeader('mcp-session-id', options.sessionId)
        response.writeHead(202)
        response.end()
        return
      }
      if (method === 'initialize') {
        respond({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'fake-http', version: '1.0.0' },
          },
        })
        return
      }
      if (method === 'tools/list') {
        respond({ jsonrpc: '2.0', id: body.id, result: { tools } })
        return
      }
      if (method === 'tools/call') {
        const params =
          body.params && typeof body.params === 'object'
            ? (body.params as Record<string, unknown>)
            : {}
        const name = typeof params.name === 'string' ? params.name : ''
        const args =
          params.arguments && typeof params.arguments === 'object'
            ? (params.arguments as Record<string, unknown>)
            : {}
        if (name === 'hang') return
        if (name === 'rpc_error') {
          respond({
            jsonrpc: '2.0',
            id: body.id,
            error: { code: -32602, message: 'rpc failure token=sk-rpc-secret-xyz' },
          })
          return
        }
        if (name === 'error_tool') {
          respond({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              content: [{ type: 'text', text: 'tool failed token=sk-tool-secret-abc' }],
              isError: true,
            },
          })
          return
        }
        const text = options.callText
          ? options.callText(name, args)
          : `result:${name}:${JSON.stringify(args)}`
        respond({
          jsonrpc: '2.0',
          id: body.id,
          result: { content: [{ type: 'text', text }], isError: false },
        })
        return
      }
      respond({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'Method not found' } })
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    requests,
    setTools(next: FakeTool[]) {
      tools = next
    },
    async close() {
      server.closeAllConnections?.()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

test('MCP client stdio: probe/sync roundtrip, tool calls, redaction, env isolation and timeout state', async () => {
  const root = makeTempDir('relay-studio-mcp-stdio-')
  const script = path.join(root, 'fake-stdio.cjs')
  const marker = path.join(root, 'stdio-marker.txt')
  fs.writeFileSync(script, FAKE_STDIO_SOURCE, 'utf8')
  const instance = await createTestApp(root)
  const previousEnv = {
    relay: process.env.RELAY_AUTH_TOKEN,
    studio: process.env.MATRIX_STUDIO_KEY_MCP_FAKE,
    mcp: process.env.MCP_SHOULD_NOT_LEAK,
    timeout: process.env.MATRIX_STUDIO_MCP_TIMEOUT_MS,
  }
  process.env.RELAY_AUTH_TOKEN = 'relay-auth-secret-should-not-leak'
  process.env.MATRIX_STUDIO_KEY_MCP_FAKE = 'studio-key-secret-should-not-leak'
  process.env.MCP_SHOULD_NOT_LEAK = 'mcp-env-secret-should-not-leak'
  delete process.env.MATRIX_STUDIO_MCP_TIMEOUT_MS
  const restoreEnv = () => {
    for (const [key, value] of [
      ['RELAY_AUTH_TOKEN', previousEnv.relay],
      ['MATRIX_STUDIO_KEY_MCP_FAKE', previousEnv.studio],
      ['MCP_SHOULD_NOT_LEAK', previousEnv.mcp],
      ['MATRIX_STUDIO_MCP_TIMEOUT_MS', previousEnv.timeout],
    ] as const) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  try {
    const { app, services } = instance
    const created = await inject(
      app,
      'POST',
      '/api/v1/studio/mcp-servers',
      {
        name: 'Fake stdio MCP',
        transport: 'stdio',
        command: process.execPath,
        args: [script, marker],
      },
      idKey('mcp-stdio-create'),
    )
    assert.equal(created.statusCode, 201, created.body)
    const server = created.json().data.item
    assert.equal(server.version, 1)

    const probe = await inject(
      app,
      'POST',
      `/api/v1/studio/mcp-servers/${server.id}/probe`,
      { expectedVersion: 1 },
      idKey('mcp-stdio-probe'),
    )
    assert.equal(probe.statusCode, 200, probe.body)
    const probeData = probe.json().data
    assert.equal(probeData.state, 'ok')
    assert.equal(probeData.connectionRevision, 1)
    assert.equal(probeData.toolsRevision, 1)
    assert.equal(typeof probeData.checkedAt, 'string')
    assert.equal(probeData.reason, null)
    assert.deepEqual(
      probeData.tools.map((tool: { name: string }) => tool.name).sort(),
      ['echo', 'env_probe', 'error_tool', 'hang', 'rpc_error'],
    )
    for (const tool of probeData.tools) {
      assert.equal(tool.allowed, false)
    }
    const envTool = probeData.tools.find((tool: { name: string }) => tool.name === 'env_probe')
    assert.equal(envTool.description, '')
    assert.deepEqual(envTool.inputSchema, { type: 'object', properties: {} })
    assert.equal(fs.existsSync(marker), true, 'stdio probe really spawned the configured command')

    const afterProbe = await inject(app, 'GET', `/api/v1/studio/mcp-servers/${server.id}`)
    assert.equal(afterProbe.statusCode, 200, afterProbe.body)
    assert.equal(afterProbe.json().data.item.version, 2)
    assert.equal(afterProbe.json().data.item.toolsRevision, 1)
    assert.equal(afterProbe.json().data.item.tools.length, 5)

    const sync = await inject(
      app,
      'POST',
      `/api/v1/studio/mcp-servers/${server.id}/sync`,
      { expectedVersion: 2 },
      idKey('mcp-stdio-sync'),
    )
    assert.equal(sync.statusCode, 200, sync.body)
    assert.equal(sync.json().data.state, 'ok')
    assert.equal(sync.json().data.toolsRevision, 2)
    assert.equal(sync.json().data.connectionRevision, 1)

    const authorized = await inject(
      app,
      'PATCH',
      `/api/v1/studio/mcp-servers/${server.id}`,
      {
        expectedVersion: 3,
        toolsRevision: 2,
        allowed: ['echo', 'env_probe', 'error_tool', 'hang', 'rpc_error'],
      },
      idKey('mcp-stdio-auth'),
    )
    assert.equal(authorized.statusCode, 200, authorized.body)
    assert.equal(authorized.json().data.item.version, 4)
    assert.equal(authorized.json().data.item.allowed, true)

    const conversation = await createConversation(app)
    const callUrl = `/api/v1/studio/conversations/${conversation.id}/mcp-calls`

    const echoCall = await inject(
      app,
      'POST',
      callUrl,
      {
        serverId: server.id,
        expectedVersion: 4,
        toolsRevision: 2,
        tool: 'echo',
        arguments: { text: 'hello' },
        target: AGENT_TARGET,
        projectIds: [],
      },
      idKey('mcp-call-echo'),
    )
    assert.equal(echoCall.statusCode, 202, echoCall.body)
    const echoData = echoCall.json().data
    assert.equal(echoData.state, 'completed')
    assert.equal(echoData.revision, 1)
    assert.equal(echoData.error, null)
    assert.match(echoData.preview, /echo:hello/)
    assert.equal(echoData.preview.includes('sk-test-secret-123456'), false)
    assert.equal(echoData.preview.includes('supersecret'), false)
    assert.equal(echoData.preview.includes('***'), true)

    const echoDetail = await inject(
      app,
      'GET',
      `/api/v1/studio/conversations/${conversation.id}/mcp-calls/${echoData.callId}`,
    )
    assert.equal(echoDetail.statusCode, 200, echoDetail.body)
    assert.equal(echoDetail.json().data.state, 'completed')
    assert.equal(echoDetail.json().data.preview, echoData.preview)
    assert.equal(echoDetail.json().data.revision, 1)

    const row = services.db
      .prepare('SELECT * FROM studio_mcp_calls WHERE id = ?')
      .get(echoData.callId) as Record<string, unknown>
    assert.equal(row.state, 'completed')
    assert.equal(row.server_id, server.id)
    assert.equal(row.tool, 'echo')
    assert.equal(Number(row.expected_server_version), 4)
    assert.equal(Number(row.tools_revision), 2)
    assert.equal(Number(row.connection_revision), 1)
    assert.equal(row.error_json, null)
    assert.equal(typeof row.created_at, 'string')
    assert.equal(typeof row.updated_at, 'string')
    assert.equal(typeof row.completed_at, 'string')
    assert.equal(row.completed_at, row.updated_at)

    const excerpt = await inject(
      app,
      'POST',
      `/api/v1/studio/conversations/${conversation.id}/mcp-calls/${echoData.callId}/excerpts`,
      { revision: 1, selection: { text: 'echo:hello' } },
      idKey('mcp-call-excerpt'),
    )
    assert.equal(excerpt.statusCode, 200, excerpt.body)
    assert.match(excerpt.json().data.excerptId, /^EX-/)
    assert.match(excerpt.json().data.preview, /echo:hello/)

    const envCall = await inject(
      app,
      'POST',
      callUrl,
      {
        serverId: server.id,
        expectedVersion: 4,
        toolsRevision: 2,
        tool: 'env_probe',
        arguments: {},
        target: AGENT_TARGET,
        projectIds: [],
      },
      idKey('mcp-call-env'),
    )
    assert.equal(envCall.statusCode, 202, envCall.body)
    assert.equal(envCall.json().data.state, 'completed')
    const envData = JSON.parse(envCall.json().data.preview) as Record<string, unknown>
    assert.equal(envData.path, true)
    assert.equal(envData.home, true)
    assert.equal(envData.relayToken, null)
    assert.equal(envData.studioKey, null)
    assert.equal(envData.mcpVar, null)

    const errorCall = await inject(
      app,
      'POST',
      callUrl,
      {
        serverId: server.id,
        expectedVersion: 4,
        toolsRevision: 2,
        tool: 'error_tool',
        arguments: {},
        target: AGENT_TARGET,
        projectIds: [],
      },
      idKey('mcp-call-tool-error'),
    )
    assert.equal(errorCall.statusCode, 202, errorCall.body)
    assert.equal(errorCall.json().data.state, 'failed')
    assert.equal(errorCall.json().data.preview.includes('sk-tool-secret-abc'), false)
    assert.equal(errorCall.json().data.error.code, 'MCP_TOOL_ERROR')
    assert.equal(errorCall.json().data.error.message.includes('sk-tool-secret-abc'), false)

    const rpcCall = await inject(
      app,
      'POST',
      callUrl,
      {
        serverId: server.id,
        expectedVersion: 4,
        toolsRevision: 2,
        tool: 'rpc_error',
        arguments: {},
        target: AGENT_TARGET,
        projectIds: [],
      },
      idKey('mcp-call-rpc-error'),
    )
    assert.equal(rpcCall.statusCode, 202, rpcCall.body)
    assert.equal(rpcCall.json().data.state, 'failed')
    assert.equal(rpcCall.json().data.error.code, 'MCP_RPC_ERROR')
    assert.equal(rpcCall.json().data.error.rpcCode, -32602)
    assert.equal(rpcCall.json().data.error.message.includes('sk-rpc-secret-xyz'), false)
    assert.equal(rpcCall.json().data.preview, null)

    process.env.MATRIX_STUDIO_MCP_TIMEOUT_MS = '120'
    let hangCall
    try {
      hangCall = await inject(
        app,
        'POST',
        callUrl,
        {
          serverId: server.id,
          expectedVersion: 4,
          toolsRevision: 2,
          tool: 'hang',
          arguments: {},
          target: AGENT_TARGET,
          projectIds: [],
        },
        idKey('mcp-call-hang'),
      )
    } finally {
      if (previousEnv.timeout === undefined) delete process.env.MATRIX_STUDIO_MCP_TIMEOUT_MS
      else process.env.MATRIX_STUDIO_MCP_TIMEOUT_MS = previousEnv.timeout
    }
    assert.equal(hangCall.statusCode, 202, hangCall.body)
    assert.equal(hangCall.json().data.state, 'unknown')
    assert.equal(hangCall.json().data.error.code, 'MCP_TIMEOUT')
    const hangRow = services.db
      .prepare('SELECT state, completed_at FROM studio_mcp_calls WHERE id = ?')
      .get(hangCall.json().data.callId) as { state: string; completed_at: string }
    assert.equal(hangRow.state, 'unknown')
    assert.equal(typeof hangRow.completed_at, 'string')
  } finally {
    restoreEnv()
    await instance.close()
  }
})

test('MCP client HTTP: JSON and SSE sessions, Bearer credentials, schema reauthorization and sanitized failures', async () => {
  const root = makeTempDir('relay-studio-mcp-http-')
  const instance = await createTestApp(root)
  const token = 'mcp-bearer-secret-token'
  const previousToken = process.env.MATRIX_STUDIO_KEY_MCP_TEST
  const previousTimeout = process.env.MATRIX_STUDIO_MCP_TIMEOUT_MS
  process.env.MATRIX_STUDIO_KEY_MCP_TEST = token
  delete process.env.MATRIX_STUDIO_MCP_TIMEOUT_MS

  const jsonServer = await startFakeMcpHttp({
    sessionId: 'sess-json-1',
    authToken: token,
    callText: (name, args) =>
      `docs:${String(args.query ?? '')} sk-http-secret-999 token=abc123 Bearer ${token}`,
  })
  const sseServer = await startFakeMcpHttp({
    sessionId: 'sess-sse-2',
    sse: true,
    tools: [{ name: 'sse_tool', description: 'SSE tool' }],
    callText: () => 'sse-ok',
  })
  const redirectServer = await startFakeMcpHttp({ redirectTo: 'https://evil.example/steal' })
  const errorServer = await startFakeMcpHttp({ errorStatus: 500 })
  const hangServer = await startFakeMcpHttp({ hang: true })
  try {
    const { app } = instance

    const jsonCreated = await inject(
      app,
      'POST',
      '/api/v1/studio/mcp-servers',
      {
        name: 'HTTP JSON MCP',
        transport: 'http',
        url: jsonServer.url,
        credentialRef: 'env:MATRIX_STUDIO_KEY_MCP_TEST',
      },
      idKey('mcp-http-json-create'),
    )
    assert.equal(jsonCreated.statusCode, 201, jsonCreated.body)
    assert.equal(jsonCreated.body.includes(token), false)
    const jsonMcp = jsonCreated.json().data.item

    const jsonProbe = await inject(
      app,
      'POST',
      `/api/v1/studio/mcp-servers/${jsonMcp.id}/probe`,
      { expectedVersion: 1 },
      idKey('mcp-http-json-probe'),
    )
    assert.equal(jsonProbe.statusCode, 200, jsonProbe.body)
    assert.equal(jsonProbe.json().data.state, 'ok')
    assert.equal(jsonProbe.json().data.toolsRevision, 1)
    assert.equal(jsonProbe.json().data.connectionRevision, 1)
    assert.equal(jsonProbe.json().data.tools.length, 1)
    assert.equal(jsonProbe.json().data.tools[0].name, 'lookup')
    assert.equal(jsonProbe.json().data.tools[0].allowed, false)
    assert.deepEqual(
      jsonServer.requests.map((request) => request.body?.method),
      ['initialize', 'notifications/initialized', 'tools/list'],
    )
    for (const request of jsonServer.requests) {
      const accept = String(request.headers.accept ?? '')
      assert.ok(accept.includes('application/json'))
      assert.ok(accept.includes('text/event-stream'))
      assert.equal(request.headers.authorization, `Bearer ${token}`)
    }
    assert.equal(jsonServer.requests[0]?.headers['mcp-session-id'], undefined)
    assert.equal(jsonServer.requests[1]?.headers['mcp-session-id'], 'sess-json-1')
    assert.equal(jsonServer.requests[2]?.headers['mcp-session-id'], 'sess-json-1')

    const jsonAuthorized = await inject(
      app,
      'PATCH',
      `/api/v1/studio/mcp-servers/${jsonMcp.id}`,
      { expectedVersion: 2, toolsRevision: 1, allowed: ['lookup'] },
      idKey('mcp-http-json-auth'),
    )
    assert.equal(jsonAuthorized.statusCode, 200, jsonAuthorized.body)
    assert.equal(jsonAuthorized.json().data.item.version, 3)
    assert.equal(jsonAuthorized.json().data.item.tools[0].allowed, true)

    const jsonSync = await inject(
      app,
      'POST',
      `/api/v1/studio/mcp-servers/${jsonMcp.id}/sync`,
      { expectedVersion: 3 },
      idKey('mcp-http-json-sync'),
    )
    assert.equal(jsonSync.statusCode, 200, jsonSync.body)
    assert.equal(jsonSync.json().data.toolsRevision, 2)
    assert.equal(jsonSync.json().data.tools[0].allowed, true, 'unchanged tool keeps authorization')
    assert.equal(jsonSync.json().data.connectionRevision, 1)

    jsonServer.setTools([
      {
        name: 'lookup',
        description: 'Lookup docs v2',
        inputSchema: {
          type: 'object',
          properties: { query: { type: 'string' }, limit: { type: 'integer' } },
          required: ['query'],
        },
      },
    ])
    const schemaSync = await inject(
      app,
      'POST',
      `/api/v1/studio/mcp-servers/${jsonMcp.id}/sync`,
      { expectedVersion: 4 },
      idKey('mcp-http-json-schema-sync'),
    )
    assert.equal(schemaSync.statusCode, 200, schemaSync.body)
    assert.equal(schemaSync.json().data.toolsRevision, 3)
    assert.equal(schemaSync.json().data.tools[0].allowed, false, 'schema change revokes authorization')
    assert.ok(schemaSync.json().data.tools[0].inputSchema.properties.limit)

    const reAuthorized = await inject(
      app,
      'PATCH',
      `/api/v1/studio/mcp-servers/${jsonMcp.id}`,
      { expectedVersion: 5, toolsRevision: 3, allowed: ['lookup'] },
      idKey('mcp-http-json-reauth'),
    )
    assert.equal(reAuthorized.statusCode, 200, reAuthorized.body)
    assert.equal(reAuthorized.json().data.item.version, 6)

    const conversation = await createConversation(app)
    const jsonCall = await inject(
      app,
      'POST',
      `/api/v1/studio/conversations/${conversation.id}/mcp-calls`,
      {
        serverId: jsonMcp.id,
        expectedVersion: 6,
        toolsRevision: 3,
        tool: 'lookup',
        arguments: { query: 'hello' },
        target: AGENT_TARGET,
        projectIds: [],
      },
      idKey('mcp-http-json-call'),
    )
    assert.equal(jsonCall.statusCode, 202, jsonCall.body)
    const jsonCallData = jsonCall.json().data
    assert.equal(jsonCallData.state, 'completed')
    assert.match(jsonCallData.preview, /docs:hello/)
    assert.equal(jsonCallData.preview.includes('sk-http-secret-999'), false)
    assert.equal(jsonCallData.preview.includes('abc123'), false)
    assert.equal(jsonCallData.preview.includes(token), false)
    assert.match(jsonCallData.preview, /token=\*\*\*/)
    const callRequest = jsonServer.requests.find((request) => request.body?.method === 'tools/call')
    assert.ok(callRequest)
    assert.equal(callRequest.headers.authorization, `Bearer ${token}`)
    assert.equal(callRequest.headers['mcp-session-id'], 'sess-json-1')

    const sseCreated = await inject(
      app,
      'POST',
      '/api/v1/studio/mcp-servers',
      { name: 'HTTP SSE MCP', transport: 'http', url: sseServer.url },
      idKey('mcp-http-sse-create'),
    )
    assert.equal(sseCreated.statusCode, 201, sseCreated.body)
    const sseMcp = sseCreated.json().data.item
    const sseProbe = await inject(
      app,
      'POST',
      `/api/v1/studio/mcp-servers/${sseMcp.id}/probe`,
      { expectedVersion: 1 },
      idKey('mcp-http-sse-probe'),
    )
    assert.equal(sseProbe.statusCode, 200, sseProbe.body)
    assert.equal(sseProbe.json().data.state, 'ok')
    assert.equal(sseProbe.json().data.toolsRevision, 1)
    assert.equal(sseProbe.json().data.tools[0].name, 'sse_tool')
    assert.deepEqual(sseProbe.json().data.tools[0].inputSchema, { type: 'object', properties: {} })
    for (const request of sseServer.requests) {
      const accept = String(request.headers.accept ?? '')
      assert.ok(accept.includes('application/json'))
      assert.ok(accept.includes('text/event-stream'))
      if (request.body?.method !== 'initialize') {
        assert.equal(request.headers['mcp-session-id'], 'sess-sse-2')
      }
    }
    assert.equal(sseServer.requests[0]?.headers['mcp-session-id'], undefined)

    const sseAuthorized = await inject(
      app,
      'PATCH',
      `/api/v1/studio/mcp-servers/${sseMcp.id}`,
      { expectedVersion: 2, toolsRevision: 1, allowed: ['sse_tool'] },
      idKey('mcp-http-sse-auth'),
    )
    assert.equal(sseAuthorized.statusCode, 200, sseAuthorized.body)
    assert.equal(sseAuthorized.json().data.item.version, 3)
    const sseCall = await inject(
      app,
      'POST',
      `/api/v1/studio/conversations/${conversation.id}/mcp-calls`,
      {
        serverId: sseMcp.id,
        expectedVersion: 3,
        toolsRevision: 1,
        tool: 'sse_tool',
        arguments: {},
        target: AGENT_TARGET,
        projectIds: [],
      },
      idKey('mcp-http-sse-call'),
    )
    assert.equal(sseCall.statusCode, 202, sseCall.body)
    assert.equal(sseCall.json().data.state, 'completed')
    assert.equal(sseCall.json().data.preview, 'sse-ok')
    const sseCallRequest = sseServer.requests.find((request) => request.body?.method === 'tools/call')
    assert.ok(sseCallRequest)
    assert.equal(sseCallRequest.headers['mcp-session-id'], 'sess-sse-2')

    const missingCred = await inject(
      app,
      'POST',
      '/api/v1/studio/mcp-servers',
      {
        name: 'HTTP missing env cred',
        transport: 'http',
        url: jsonServer.url,
        credentialRef: 'env:MATRIX_STUDIO_KEY_MCP_TEST_UNSET_XYZ',
      },
      idKey('mcp-http-missing-cred'),
    )
    assert.equal(missingCred.statusCode, 201, missingCred.body)
    const missingCredServer = missingCred.json().data.item
    const hitsBefore = jsonServer.requests.length
    const missingProbe = await inject(
      app,
      'POST',
      `/api/v1/studio/mcp-servers/${missingCredServer.id}/probe`,
      { expectedVersion: 1 },
      idKey('mcp-http-missing-probe'),
    )
    assert.equal(missingProbe.statusCode, 422, missingProbe.body)
    assert.equal(missingProbe.json().error.code, 'MCP_CREDENTIAL_MISSING')
    assert.equal(jsonServer.requests.length, hitsBefore)
    assert.equal(missingProbe.body.includes('MATRIX_STUDIO_KEY_MCP_TEST_UNSET_XYZ'), false)

    const redirectCreated = await inject(
      app,
      'POST',
      '/api/v1/studio/mcp-servers',
      { name: 'HTTP redirect MCP', transport: 'http', url: redirectServer.url },
      idKey('mcp-http-redirect-create'),
    )
    assert.equal(redirectCreated.statusCode, 201, redirectCreated.body)
    const redirectProbe = await inject(
      app,
      'POST',
      `/api/v1/studio/mcp-servers/${redirectCreated.json().data.item.id}/probe`,
      { expectedVersion: 1 },
      idKey('mcp-http-redirect-probe'),
    )
    assert.equal(redirectProbe.statusCode, 502, redirectProbe.body)
    assert.equal(redirectProbe.json().error.code, 'MCP_UNREACHABLE')
    assert.equal(redirectProbe.json().error.details.reason, 'MCP_HTTP_REDIRECT')
    assert.equal(redirectServer.requests.length, 1)

    const errorCreated = await inject(
      app,
      'POST',
      '/api/v1/studio/mcp-servers',
      { name: 'HTTP error MCP', transport: 'http', url: errorServer.url },
      idKey('mcp-http-error-create'),
    )
    assert.equal(errorCreated.statusCode, 201, errorCreated.body)
    const errorProbe = await inject(
      app,
      'POST',
      `/api/v1/studio/mcp-servers/${errorCreated.json().data.item.id}/probe`,
      { expectedVersion: 1 },
      idKey('mcp-http-error-probe'),
    )
    assert.equal(errorProbe.statusCode, 502, errorProbe.body)
    assert.equal(errorProbe.json().error.code, 'MCP_UNREACHABLE')
    assert.equal(errorProbe.json().error.details.reason, 'MCP_HTTP_ERROR')
    assert.equal(errorProbe.body.includes('sk-http-body-secret'), false)

    const hangCreated = await inject(
      app,
      'POST',
      '/api/v1/studio/mcp-servers',
      { name: 'HTTP hanging MCP', transport: 'http', url: hangServer.url },
      idKey('mcp-http-hang-create'),
    )
    assert.equal(hangCreated.statusCode, 201, hangCreated.body)
    process.env.MATRIX_STUDIO_MCP_TIMEOUT_MS = '150'
    let hangProbe
    try {
      hangProbe = await inject(
        app,
        'POST',
        `/api/v1/studio/mcp-servers/${hangCreated.json().data.item.id}/probe`,
        { expectedVersion: 1 },
        idKey('mcp-http-hang-probe'),
      )
    } finally {
      if (previousTimeout === undefined) delete process.env.MATRIX_STUDIO_MCP_TIMEOUT_MS
      else process.env.MATRIX_STUDIO_MCP_TIMEOUT_MS = previousTimeout
    }
    assert.equal(hangProbe.statusCode, 502, hangProbe.body)
    assert.equal(hangProbe.json().error.code, 'MCP_UNREACHABLE')
    assert.equal(hangProbe.json().error.details.reason, 'MCP_TIMEOUT')
  } finally {
    if (previousToken === undefined) delete process.env.MATRIX_STUDIO_KEY_MCP_TEST
    else process.env.MATRIX_STUDIO_KEY_MCP_TEST = previousToken
    if (previousTimeout === undefined) delete process.env.MATRIX_STUDIO_MCP_TIMEOUT_MS
    else process.env.MATRIX_STUDIO_MCP_TIMEOUT_MS = previousTimeout
    await Promise.all([
      jsonServer.close(),
      sseServer.close(),
      redirectServer.close(),
      errorServer.close(),
      hangServer.close(),
    ])
    await instance.close()
  }
})

test('MCP client limits: stdio/HTTP timeout, abort, line and response body limits', async () => {
  const root = makeTempDir('relay-studio-mcp-limits-')
  const fakeScript = path.join(root, 'fake-stdio.cjs')
  const hugeScript = path.join(root, 'huge-stdio.cjs')
  fs.writeFileSync(fakeScript, FAKE_STDIO_SOURCE, 'utf8')
  fs.writeFileSync(hugeScript, HUGE_STDIO_SOURCE, 'utf8')
  const stdioConfig = {
    transport: 'stdio' as const,
    command: process.execPath,
    args: [fakeScript],
  }

  await assert.rejects(
    () => invokeMcpTool(stdioConfig, 'hang', {}, { timeoutMs: 120 }),
    (error: unknown) => {
      assert.ok(error instanceof McpClientError)
      assert.equal(error.code, 'MCP_TIMEOUT')
      assert.equal(error.ambiguous, true)
      return true
    },
  )

  const controller = new AbortController()
  const abortTimer = setTimeout(() => controller.abort(), 40)
  try {
    await assert.rejects(
      () =>
        invokeMcpTool(stdioConfig, 'hang', {}, {
          timeoutMs: 5_000,
          signal: controller.signal,
        }),
      (error: unknown) => {
        assert.ok(error instanceof McpClientError)
        assert.equal(error.code, 'MCP_ABORTED')
        assert.equal(error.ambiguous, true)
        return true
      },
    )
  } finally {
    clearTimeout(abortTimer)
  }

  await assert.rejects(
    () =>
      fetchMcpTools(
        {
          transport: 'stdio',
          command: process.execPath,
          args: [hugeScript],
        },
        { timeoutMs: 2_000, maxLineBytes: 256 },
      ),
    (error: unknown) => {
      assert.ok(error instanceof McpClientError)
      assert.equal(error.code, 'MCP_OUTPUT_TOO_LARGE')
      assert.equal(error.ambiguous, true)
      return true
    },
  )

  const hangingHttp = http.createServer(() => undefined)
  await new Promise<void>((resolve) => hangingHttp.listen(0, '127.0.0.1', resolve))
  const hangingAddress = hangingHttp.address() as AddressInfo
  try {
    await assert.rejects(
      () =>
        fetchMcpTools(
          { transport: 'http', url: `http://127.0.0.1:${hangingAddress.port}/mcp` },
          { timeoutMs: 120 },
        ),
      (error: unknown) => {
        assert.ok(error instanceof McpClientError)
        assert.equal(error.code, 'MCP_TIMEOUT')
        assert.equal(error.ambiguous, true)
        return true
      },
    )
  } finally {
    hangingHttp.closeAllConnections?.()
    await new Promise<void>((resolve) => hangingHttp.close(() => resolve()))
  }

  const largeHttp = http.createServer((request, response) => {
    request.resume()
    request.on('end', () => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: { protocolVersion: '2024-11-05', big: 'x'.repeat(5000) },
        }),
      )
    })
  })
  await new Promise<void>((resolve) => largeHttp.listen(0, '127.0.0.1', resolve))
  const largeAddress = largeHttp.address() as AddressInfo
  try {
    await assert.rejects(
      () =>
        fetchMcpTools(
          { transport: 'http', url: `http://127.0.0.1:${largeAddress.port}/mcp` },
          { timeoutMs: 2_000, maxResponseBytes: 128 },
        ),
      (error: unknown) => {
        assert.ok(error instanceof McpClientError)
        assert.equal(error.code, 'MCP_OUTPUT_TOO_LARGE')
        assert.equal(error.ambiguous, true)
        return true
      },
    )
  } finally {
    largeHttp.closeAllConnections?.()
    await new Promise<void>((resolve) => largeHttp.close(() => resolve()))
  }
})

test('MCP calls still enforce tool authorization, project/target scope, schema arguments and versions', async () => {
  const root = makeTempDir('relay-studio-mcp-scope-')
  const instance = await createTestApp(root)
  const fake = await startFakeMcpHttp({
    sessionId: 'sess-scope-1',
    tools: [
      {
        name: 'lookup',
        description: 'Scoped lookup',
        inputSchema: {
          type: 'object',
          properties: { query: { type: 'string' } },
          required: ['query'],
        },
      },
      {
        name: 'other',
        description: 'Not authorized',
        inputSchema: { type: 'object', properties: {} },
      },
    ],
  })
  try {
    const { app, services } = instance
    const orders = await registerRepo(app, root, 'ORDERS')
    const conversation = await createConversation(app)
    await attachProjects(app, conversation.id, [orders.id], conversation.revision)

    const created = await inject(
      app,
      'POST',
      '/api/v1/studio/mcp-servers',
      {
        name: 'Scoped HTTP MCP',
        transport: 'http',
        url: fake.url,
        projectId: orders.id,
        target: AGENT_TARGET,
      },
      idKey('mcp-scope-create'),
    )
    assert.equal(created.statusCode, 201, created.body)
    const server = created.json().data.item
    assert.equal(server.projectId, orders.id)
    assert.deepEqual(server.target, AGENT_TARGET)

    const probe = await inject(
      app,
      'POST',
      `/api/v1/studio/mcp-servers/${server.id}/probe`,
      { expectedVersion: 1 },
      idKey('mcp-scope-probe'),
    )
    assert.equal(probe.statusCode, 200, probe.body)
    assert.equal(probe.json().data.toolsRevision, 1)
    assert.deepEqual(
      probe.json().data.tools.map((tool: { name: string }) => tool.name).sort(),
      ['lookup', 'other'],
    )
    const authorized = await inject(
      app,
      'PATCH',
      `/api/v1/studio/mcp-servers/${server.id}`,
      { expectedVersion: 2, toolsRevision: 1, allowed: ['lookup'] },
      idKey('mcp-scope-auth'),
    )
    assert.equal(authorized.statusCode, 200, authorized.body)
    assert.equal(authorized.json().data.item.version, 3)

    const callUrl = `/api/v1/studio/conversations/${conversation.id}/mcp-calls`
    const baseCall = {
      serverId: server.id,
      expectedVersion: 3,
      toolsRevision: 1,
      tool: 'lookup',
      arguments: { query: 'x' },
      target: AGENT_TARGET,
      projectIds: [orders.id],
    }

    const unauthorizedTool = await inject(
      app,
      'POST',
      callUrl,
      { ...baseCall, tool: 'other', arguments: {} },
      idKey('mcp-scope-unauth-tool'),
    )
    assert.equal(unauthorizedTool.statusCode, 403, unauthorizedTool.body)
    assert.equal(unauthorizedTool.json().error.code, 'MCP_TOOL_FORBIDDEN')

    const unknownTool = await inject(
      app,
      'POST',
      callUrl,
      { ...baseCall, tool: 'missing_tool' },
      idKey('mcp-scope-unknown-tool'),
    )
    assert.equal(unknownTool.statusCode, 403, unknownTool.body)
    assert.equal(unknownTool.json().error.code, 'MCP_TOOL_FORBIDDEN')

    const staleTools = await inject(
      app,
      'POST',
      callUrl,
      { ...baseCall, toolsRevision: 0 },
      idKey('mcp-scope-stale-tools'),
    )
    assert.equal(staleTools.statusCode, 409, staleTools.body)
    assert.equal(staleTools.json().error.code, 'VERSION_CONFLICT')

    const staleServer = await inject(
      app,
      'POST',
      callUrl,
      { ...baseCall, expectedVersion: 2 },
      idKey('mcp-scope-stale-server'),
    )
    assert.equal(staleServer.statusCode, 409, staleServer.body)
    assert.equal(staleServer.json().error.code, 'VERSION_CONFLICT')

    const missingArgs = await inject(
      app,
      'POST',
      callUrl,
      { ...baseCall, arguments: {} },
      idKey('mcp-scope-missing-args'),
    )
    assert.equal(missingArgs.statusCode, 400, missingArgs.body)
    assert.equal(missingArgs.json().error.code, 'VALIDATION_ERROR')
    assert.equal(missingArgs.json().error.details.field, 'arguments')

    const projectMismatch = await inject(
      app,
      'POST',
      callUrl,
      { ...baseCall, projectIds: [] },
      idKey('mcp-scope-project-mismatch'),
    )
    assert.equal(projectMismatch.statusCode, 403, projectMismatch.body)
    assert.equal(projectMismatch.json().error.code, 'MCP_TOOL_FORBIDDEN')
    assert.equal(projectMismatch.json().error.details.reason, 'project_scope')

    const targetMismatch = await inject(
      app,
      'POST',
      callUrl,
      { ...baseCall, target: { kind: 'bot', id: 'bot-release', version: 1 } },
      idKey('mcp-scope-target-mismatch'),
    )
    assert.equal(targetMismatch.statusCode, 403, targetMismatch.body)
    assert.equal(targetMismatch.json().error.code, 'MCP_TOOL_FORBIDDEN')
    assert.equal(targetMismatch.json().error.details.reason, 'target_scope')

    const outsideProject = await inject(
      app,
      'POST',
      callUrl,
      { ...baseCall, projectIds: [orders.id, 'PRJ-outside'] },
      idKey('mcp-scope-outside-project'),
    )
    assert.equal(outsideProject.statusCode, 400, outsideProject.body)
    assert.equal(outsideProject.json().error.code, 'VALIDATION_ERROR')
    assert.equal(outsideProject.json().error.details.field, 'projectIds')

    const callRowsBefore = services.db
      .prepare('SELECT COUNT(*) AS count FROM studio_mcp_calls')
      .get() as { count: number }
    assert.equal(Number(callRowsBefore.count), 0, 'rejected calls must not be persisted')

    const okCall = await inject(app, 'POST', callUrl, baseCall, idKey('mcp-scope-ok'))
    assert.equal(okCall.statusCode, 202, okCall.body)
    assert.equal(okCall.json().data.state, 'completed')
    assert.match(okCall.json().data.preview, /result:lookup/)
    const okRow = services.db
      .prepare('SELECT project_ids_json, target_json FROM studio_mcp_calls WHERE id = ?')
      .get(okCall.json().data.callId) as { project_ids_json: string; target_json: string }
    assert.deepEqual(JSON.parse(okRow.project_ids_json), [orders.id])
    assert.equal(JSON.parse(okRow.target_json).id, AGENT_TARGET.id)

    const disabled = await inject(
      app,
      'PATCH',
      `/api/v1/studio/mcp-servers/${server.id}`,
      { expectedVersion: 3, enabled: false },
      idKey('mcp-scope-disable'),
    )
    assert.equal(disabled.statusCode, 200, disabled.body)
    const disabledProbe = await inject(
      app,
      'POST',
      `/api/v1/studio/mcp-servers/${server.id}/probe`,
      { expectedVersion: 4 },
      idKey('mcp-scope-disabled-probe'),
    )
    assert.equal(disabledProbe.statusCode, 409, disabledProbe.body)
    assert.equal(disabledProbe.json().error.code, 'INVALID_STATE_TRANSITION')
    const disabledCall = await inject(
      app,
      'POST',
      callUrl,
      { ...baseCall, expectedVersion: 4 },
      idKey('mcp-scope-disabled-call'),
    )
    assert.equal(disabledCall.statusCode, 409, disabledCall.body)
    assert.equal(disabledCall.json().error.code, 'ACTION_NOT_READY')
    const callRowsAfter = services.db
      .prepare('SELECT COUNT(*) AS count FROM studio_mcp_calls')
      .get() as { count: number }
    assert.equal(Number(callRowsAfter.count), 1)
  } finally {
    await fake.close()
    await instance.close()
  }
})
