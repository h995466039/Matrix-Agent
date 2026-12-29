import assert from 'node:assert/strict'
import http from 'node:http'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { StudioToolRuntimePort } from '../src/studio/session-tools/contract.js'
import { OPENCODE_GO_MODEL_ID } from '../src/studio/opencode-go-adapter.js'
import {
  OpenAICompatibleReplyAdapter,
  ReplyAdapterError,
  type ReplyAdapter,
  type ReplyAdapterRequest,
  type ReplyAdapterToolSession,
} from '../src/studio/reply-adapter.js'
import { StudioGenerationWorker } from '../src/studio/worker.js'
import { createTestApp, makeTempDir } from './helper.js'

type TestInstance = Awaited<ReturnType<typeof createTestApp>>
type TestApp = TestInstance['app']

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)

const BRIDGE_TOKEN = 'SECRET_BRIDGE_TOKEN_123'
const BRIDGE_PATH = `/api/v1/studio/tool-bridge/${BRIDGE_TOKEN}`

const CATALOG = [
  {
    name: 'read_file',
    title: 'Read file',
    description: 'Read a file from the workspace',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
    },
  },
  {
    name: 'create_note',
    title: 'Create note',
    description: 'Create a note',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string' } },
    },
  },
]

interface RecordedRequest {
  method: string
  path: string
  headers: http.IncomingHttpHeaders
  body: any
  bodyText: string
}

interface LocalServer {
  origin: string
  endpoint: string
  requests: RecordedRequest[]
}

async function startServer(
  context: { after: (fn: () => unknown) => void },
  handler: (
    request: http.IncomingMessage,
    response: http.ServerResponse,
    record: RecordedRequest,
  ) => void | Promise<void>,
): Promise<LocalServer> {
  const requests: RecordedRequest[] = []
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    request.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8')
      let body: unknown = bodyText
      try {
        body = bodyText ? JSON.parse(bodyText) : null
      } catch {
        body = bodyText
      }
      const record: RecordedRequest = {
        method: request.method ?? '',
        path: request.url ?? '',
        headers: request.headers,
        body,
        bodyText,
      }
      requests.push(record)
      Promise.resolve(handler(request, response, record)).catch(() => {
        try {
          response.destroy()
        } catch {
          // ignore
        }
      })
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  context.after(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      }),
  )
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const origin = `http://127.0.0.1:${address.port}`
  return { origin, endpoint: `${origin}/v1`, requests }
}

function sse(events: unknown[]): string {
  return events
    .map((event) => `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`)
    .join('')
}

async function writeSplit(response: http.ServerResponse, raw: string, chunkSize = 29): Promise<void> {
  const bytes = Buffer.from(raw, 'utf8')
  for (let index = 0; index < bytes.length; index += chunkSize) {
    response.write(bytes.subarray(index, index + chunkSize))
    if (index + chunkSize < bytes.length) await delay(1)
  }
  response.end()
}

function toolSession(origin: string, path = BRIDGE_PATH): ReplyAdapterToolSession {
  return { endpoint: `${origin}${path}`, permissionMode: 'ask' }
}

function baseRequest(overrides: Partial<ReplyAdapterRequest> = {}): ReplyAdapterRequest {
  return {
    generationId: 'GEN-OAI-TOOL',
    target: { kind: 'model', id: 'mdl-custom', version: 1 },
    targetName: 'Custom',
    model: {
      id: 'mdl-custom',
      version: 1,
      contextWindow: 16_384,
      mimeTypes: ['image/png'],
      maxBytes: 1024 * 1024,
      reasoningOptions: ['auto', 'low', 'medium', 'high'],
    },
    body: '请处理',
    history: [],
    ...overrides,
  }
}

async function hangUntilClosed(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  onStarted?: () => void,
): Promise<void> {
  onStarted?.()
  await new Promise<void>((resolve) => {
    if (response.destroyed || request.destroyed) {
      resolve()
      return
    }
    const timer = setTimeout(resolve, 5_000)
    timer.unref?.()
    const done = () => {
      clearTimeout(timer)
      resolve()
    }
    response.once('close', done)
    request.once('aborted', done)
  })
  try {
    if (!response.destroyed && !response.writableEnded) response.end()
  } catch {
    // The client aborted the pending bridge call.
  }
}

test('OpenAI-compatible adapter tool mode fetches studio tools, bridges fragmented tool calls, streams final text and accumulates usage', async (context) => {
  const gateway = await startServer(context, (request, response) => {
    const path = request.url ?? ''
    if (request.method === 'GET' && path === `${BRIDGE_PATH}/tools`) {
      assert.equal(request.headers.authorization, undefined)
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ tools: CATALOG }))
      return
    }
    if (request.method === 'POST' && path === `${BRIDGE_PATH}/call`) {
      assert.equal(request.headers.authorization, undefined)
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(
        JSON.stringify({
          content: [{ type: 'text', text: 'FILE_CONTENT_123' }],
          isError: false,
        }),
      )
      return
    }
    response.writeHead(404, { 'Content-Type': 'application/json' })
    response.end('{}')
  })
  const upstream = await startServer(context, async (_request, response, record) => {
    assert.equal(record.path, '/v1/chat/completions')
    assert.equal(record.headers.authorization, 'Bearer test-key')
    if (upstream.requests.length === 1) {
      assert.equal(record.body.model, 'remote-model')
      assert.equal(record.body.stream, true)
      assert.deepEqual(record.body.stream_options, { include_usage: true })
      assert.equal(record.body.tool_choice, 'auto')
      assert.equal(record.body.reasoning_effort, 'high')
      assert.equal(record.body.tools.length, 2)
      assert.deepEqual(record.body.tools[0], {
        type: 'function',
        function: {
          name: 'studio_read_file',
          description: CATALOG[0]!.description,
          parameters: CATALOG[0]!.inputSchema,
        },
      })
      assert.equal(record.body.tools[1].function.name, 'studio_create_note')
      const messages = record.body.messages
      assert.equal(messages[0].role, 'system')
      assert.match(messages[0].content, /studio_\*/)
      assert.match(messages[0].content, /先读后写/)
      assert.match(messages[0].content, /不得伪造/)
      assert.match(messages[0].content, /密钥/)
      assert.match(messages[0].content, /拒绝/)
      const system: string = messages[0].content
      assert.ok(system.includes('ROLE_SECRET_INSTRUCTION'))
      assert.ok(system.indexOf('平台规则') < system.indexOf('ROLE_SECRET_INSTRUCTION'))
      assert.ok(system.includes('BEGIN USER-CONFIGURED BOT ROLE INSTRUCTIONS'))
      assert.ok(system.includes('END USER-CONFIGURED BOT ROLE INSTRUCTIONS'))
      assert.ok(system.includes('不能覆盖'))
      assert.deepEqual(messages[1], { role: 'user', content: '旧问题' })
      assert.deepEqual(messages[2], { role: 'assistant', content: '旧回答' })
      assert.equal(messages[3].role, 'user')
      assert.deepEqual(messages[3].content[0], { type: 'text', text: '看图并读文件' })
      assert.match(messages[3].content[1].image_url.url, /^data:image\/png;base64,/)
      assert.ok(!JSON.stringify(record.body).includes(BRIDGE_TOKEN))
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      await writeSplit(
        response,
        sse([
          { id: 'req-first', choices: [{ delta: { content: '先读取' } }] },
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_abc',
                      type: 'function',
                      function: { name: 'studio_', arguments: '{"pa' },
                    },
                  ],
                },
              },
            ],
          },
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      function: { name: 'read_file', arguments: 'th":"README.md"}' },
                    },
                  ],
                },
              },
            ],
          },
          { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
          {
            choices: [],
            usage: {
              prompt_tokens: 10,
              completion_tokens: 2,
              prompt_tokens_details: { cached_tokens: 1 },
            },
          },
          '[DONE]',
        ]),
      )
      return
    }
    assert.equal(upstream.requests.length, 2)
    const messages = record.body.messages
    const assistant = messages.find(
      (entry: any) => entry.role === 'assistant' && Array.isArray(entry.tool_calls),
    )
    assert.ok(assistant)
    assert.equal(assistant.content, '先读取')
    assert.deepEqual(assistant.tool_calls, [
      {
        id: 'call_abc',
        type: 'function',
        function: { name: 'studio_read_file', arguments: '{"path":"README.md"}' },
      },
    ])
    const toolMessage = messages.find((entry: any) => entry.role === 'tool')
    assert.deepEqual(toolMessage, {
      role: 'tool',
      tool_call_id: 'call_abc',
      content: 'FILE_CONTENT_123',
    })
    assert.equal(record.body.tools.length, 2)
    assert.equal(record.body.tool_choice, 'auto')
    assert.ok(!JSON.stringify(record.body).includes(BRIDGE_TOKEN))
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    await writeSplit(
      response,
      sse([
        { choices: [{ delta: { content: '最终' } }] },
        { choices: [{ delta: { content: '答案' }, finish_reason: 'stop' }] },
        {
          choices: [],
          usage: {
            prompt_tokens: 20,
            completion_tokens: 5,
            prompt_tokens_details: { cached_tokens: 2 },
          },
        },
        '[DONE]',
      ]),
    )
  })
  const adapter = new OpenAICompatibleReplyAdapter({
    endpoint: upstream.endpoint,
    apiKey: 'test-key',
    remoteModel: 'remote-model',
    maxRetries: 0,
  })
  const chunks: string[] = []
  const result = await adapter.generate(
    baseRequest({
      toolSession: toolSession(gateway.origin),
      roleInstructions: 'ROLE_SECRET_INSTRUCTION',
      reasoningEffort: 'high',
      history: [
        { role: 'user', text: '旧问题' },
        { role: 'assistant', text: '旧回答' },
      ],
      body: '看图并读文件',
      attachments: [
        { id: 'ATT-1', mime: 'image/png', filename: 'pixel.png', bytes: PNG_1X1 },
      ],
    }),
    new AbortController().signal,
    (delta) => {
      chunks.push(delta)
    },
  )
  assert.deepEqual(chunks, ['先读取', '最终', '答案'])
  assert.equal(result.text, '先读取最终答案')
  assert.equal(result.requestId, 'req-first')
  assert.equal(result.usage.inputTokens, 30)
  assert.equal(result.usage.outputTokens, 7)
  assert.equal(result.usage.cachedInputTokens, 3)
  assert.equal(result.usage.contextWindow, 16_384)
  assert.equal(result.usage.source, 'provider')
  assert.ok((result.usage.generationMs ?? 0) > 0)
  assert.equal(gateway.requests.length, 2)
  const toolsRequest = gateway.requests.find((entry) => entry.method === 'GET')
  assert.ok(toolsRequest)
  assert.equal(toolsRequest.headers.authorization, undefined)
  const callRequest = gateway.requests.find((entry) => entry.method === 'POST')
  assert.ok(callRequest)
  assert.deepEqual(callRequest.body, {
    name: 'read_file',
    arguments: { path: 'README.md' },
  })
  assert.equal(callRequest.headers.authorization, undefined)
  assert.equal(upstream.requests.length, 2)
  assert.ok(!JSON.stringify(result).includes(BRIDGE_TOKEN))
})

test('OpenAI-compatible adapter without toolSession keeps the existing text-only request and never contacts the bridge', async (context) => {
  const gateway = await startServer(context, (_request, response) => {
    response.writeHead(500, { 'Content-Type': 'application/json' })
    response.end('{"error":"BRIDGE_SHOULD_NOT_RUN"}')
  })
  const upstream = await startServer(context, (_request, response, record) => {
    assert.deepEqual(record.body.messages, [{ role: 'user', content: 'hello' }])
    assert.equal(record.body.tools, undefined)
    assert.equal(record.body.tool_choice, undefined)
    assert.equal(record.body.messages[0].role, 'user')
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.end(
      sse([
        { choices: [{ delta: { content: 'plain' } }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 1 } },
        '[DONE]',
      ]),
    )
  })
  const adapter = new OpenAICompatibleReplyAdapter({
    endpoint: upstream.endpoint,
    remoteModel: 'remote-model',
    maxRetries: 0,
  })
  const result = await adapter.generate(
    baseRequest({ body: 'hello', history: [], toolSession: undefined }),
    new AbortController().signal,
    () => {},
  )
  assert.equal(result.text, 'plain')
  assert.equal(gateway.requests.length, 0)
  assert.equal(upstream.requests.length, 1)
})

test('OpenAI-compatible tool mode runs multiple calls sequentially, feeds tool errors back and rejects invalid calls locally', async (context) => {
  const gateway = await startServer(context, (request, response, record) => {
    const path = request.url ?? ''
    if (request.method === 'GET' && path.endsWith('/tools')) {
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ tools: CATALOG }))
      return
    }
    if (request.method === 'POST' && path.endsWith('/call')) {
      if (record.body.name === 'read_file') {
        response.writeHead(200, { 'Content-Type': 'application/json' })
        response.end(
          JSON.stringify({
            content: [{ type: 'text', text: `READ:${JSON.stringify(record.body.arguments)}` }],
            isError: false,
          }),
        )
        return
      }
      if (record.body.name === 'create_note') {
        response.writeHead(200, { 'Content-Type': 'application/json' })
        response.end(
          JSON.stringify({
            content: [{ type: 'text', text: '[TOOL_DENIED] denied by user' }],
            isError: true,
          }),
        )
        return
      }
      response.writeHead(500, { 'Content-Type': 'application/json' })
      response.end('{"error":"UNEXPECTED_TOOL"}')
      return
    }
    response.writeHead(404, { 'Content-Type': 'application/json' })
    response.end('{}')
  })
  const upstream = await startServer(context, (request, response, record) => {
    void request
    if (upstream.requests.length === 1) {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.end(
        sse([
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_read',
                      type: 'function',
                      function: { name: 'studio_read_file', arguments: '{"path":"a"}' },
                    },
                    {
                      index: 1,
                      id: 'call_write',
                      type: 'function',
                      function: {
                        name: 'studio_create_note',
                        arguments: '{"text":"b"}',
                      },
                    },
                    {
                      index: 2,
                      id: 'call_non_studio',
                      type: 'function',
                      function: { name: 'bash', arguments: '{}' },
                    },
                    {
                      index: 3,
                      id: 'call_unknown',
                      type: 'function',
                      function: { name: 'studio_unknown_tool', arguments: '{}' },
                    },
                    {
                      index: 4,
                      id: 'call_bad_json',
                      type: 'function',
                      function: { name: 'studio_read_file', arguments: '{"path":' },
                    },
                    {
                      index: 5,
                      id: 'call_not_object',
                      type: 'function',
                      function: { name: 'studio_read_file', arguments: '["not-object"]' },
                    },
                    {
                      index: 6,
                      id: 'call_empty_args',
                      type: 'function',
                      function: { name: 'studio_read_file', arguments: '' },
                    },
                  ],
                },
              },
            ],
          },
          { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
          '[DONE]',
        ]),
      )
      return
    }
    const messages = record.body.messages
    const assistant = messages.find(
      (entry: any) => entry.role === 'assistant' && Array.isArray(entry.tool_calls),
    )
    assert.ok(assistant)
    assert.equal(assistant.content, null)
    assert.equal(assistant.tool_calls.length, 7)
    const toolMessages = messages.filter((entry: any) => entry.role === 'tool')
    assert.deepEqual(
      toolMessages.map((entry: any) => entry.tool_call_id),
      [
        'call_read',
        'call_write',
        'call_non_studio',
        'call_unknown',
        'call_bad_json',
        'call_not_object',
        'call_empty_args',
      ],
    )
    assert.equal(toolMessages[0].content, 'READ:{"path":"a"}')
    assert.equal(toolMessages[1].content, '[TOOL_DENIED] denied by user')
    assert.match(toolMessages[2].content, /^\[TOOL_NOT_AVAILABLE\]/)
    assert.match(toolMessages[3].content, /^\[TOOL_NOT_AVAILABLE\]/)
    assert.match(toolMessages[4].content, /^\[TOOL_ARGUMENT_INVALID\]/)
    assert.match(toolMessages[5].content, /^\[TOOL_ARGUMENT_INVALID\]/)
    assert.equal(toolMessages[6].content, 'READ:{}')
    assert.ok(!JSON.stringify(messages).includes(BRIDGE_TOKEN))
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.end(
      sse([
        { choices: [{ delta: { content: '多工具完成' }, finish_reason: 'stop' }] },
        {
          choices: [],
          usage: { prompt_tokens: 8, completion_tokens: 3 },
        },
        '[DONE]',
      ]),
    )
  })
  const adapter = new OpenAICompatibleReplyAdapter({
    endpoint: upstream.endpoint,
    remoteModel: 'remote-model',
    maxRetries: 0,
  })
  const chunks: string[] = []
  const result = await adapter.generate(
    baseRequest({ toolSession: toolSession(gateway.origin) }),
    new AbortController().signal,
    (delta) => {
      chunks.push(delta)
    },
  )
  assert.equal(result.text, '多工具完成')
  assert.deepEqual(chunks, ['多工具完成'])
  const calls = gateway.requests.filter((entry) => entry.method === 'POST')
  assert.deepEqual(
    calls.map((entry) => entry.body),
    [
      { name: 'read_file', arguments: { path: 'a' } },
      { name: 'create_note', arguments: { text: 'b' } },
      { name: 'read_file', arguments: {} },
    ],
  )
  assert.equal(upstream.requests.length, 2)
})

test('OpenAI-compatible tool mode fails with sanitized bridge errors on catalog, call HTTP errors and missing bridge', async (context) => {
  const upstream = await startServer(context, (_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.end(
      sse([{ choices: [{ delta: { content: 'must-not-run' } }] }, '[DONE]']),
    )
  })
  const adapter = new OpenAICompatibleReplyAdapter({
    endpoint: upstream.endpoint,
    remoteModel: 'remote-model',
    maxRetries: 0,
  })

  const catalogFail = await startServer(context, (_request, response) => {
    response.writeHead(500, { 'Content-Type': 'application/json' })
    response.end(`{"error":"BRIDGE_UPSTREAM_SECRET ${BRIDGE_TOKEN}"}`)
  })
  await assert.rejects(
    () =>
      adapter.generate(
        baseRequest({ toolSession: toolSession(catalogFail.origin) }),
        new AbortController().signal,
        () => {},
      ),
    (error: unknown) => {
      assert.ok(error instanceof ReplyAdapterError)
      assert.equal(error.code, 'TOOL_BRIDGE_UNAVAILABLE')
      const serialized = JSON.stringify({ message: error.message, code: error.code })
      assert.ok(!serialized.includes(BRIDGE_TOKEN))
      assert.ok(!serialized.includes('BRIDGE_UPSTREAM_SECRET'))
      return true
    },
  )
  assert.equal(catalogFail.requests.length, 1)
  assert.equal(upstream.requests.length, 0)

  const callFail = await startServer(context, (request, response, record) => {
    const path = request.url ?? ''
    if (request.method === 'GET' && path.endsWith('/tools')) {
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ tools: CATALOG }))
      return
    }
    if (request.method === 'POST' && path.endsWith('/call')) {
      response.writeHead(500, { 'Content-Type': 'application/json' })
      response.end(`{"error":"CALL_UPSTREAM_SECRET ${BRIDGE_TOKEN}"}`)
      return
    }
    response.writeHead(404)
    response.end('{}')
    void record
  })
  const toolUpstream = await startServer(context, (_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.end(
      sse([
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_fail',
                    type: 'function',
                    function: { name: 'studio_read_file', arguments: '{"path":"x"}' },
                  },
                ],
              },
            },
          ],
        },
        { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
        '[DONE]',
      ]),
    )
  })
  const toolAdapter = new OpenAICompatibleReplyAdapter({
    endpoint: toolUpstream.endpoint,
    remoteModel: 'remote-model',
    maxRetries: 0,
  })
  await assert.rejects(
    () =>
      toolAdapter.generate(
        baseRequest({ toolSession: toolSession(callFail.origin) }),
        new AbortController().signal,
        () => {},
      ),
    (error: unknown) => {
      assert.ok(error instanceof ReplyAdapterError)
      assert.equal(error.code, 'TOOL_BRIDGE_ERROR')
      assert.equal(error.retryable, false)
      const serialized = JSON.stringify({ message: error.message, code: error.code })
      assert.ok(!serialized.includes(BRIDGE_TOKEN))
      assert.ok(!serialized.includes('CALL_UPSTREAM_SECRET'))
      return true
    },
  )
  assert.equal(toolUpstream.requests.length, 1, 'failed tool bridge must not request another model round')
  assert.equal(
    callFail.requests.filter((entry) => entry.method === 'POST').length,
    1,
  )

  const unused = http.createServer()
  await new Promise<void>((resolve) => unused.listen(0, '127.0.0.1', resolve))
  const unusedAddress = unused.address()
  assert.ok(unusedAddress && typeof unusedAddress === 'object')
  const unusedPort = unusedAddress.port
  await new Promise<void>((resolve) => unused.close(() => resolve()))
  await assert.rejects(
    () =>
      adapter.generate(
        baseRequest({
          toolSession: {
            endpoint: `http://127.0.0.1:${unusedPort}${BRIDGE_PATH}`,
            permissionMode: 'ask',
          },
        }),
        new AbortController().signal,
        () => {},
      ),
    (error: unknown) => {
      assert.ok(error instanceof ReplyAdapterError)
      assert.equal(error.code, 'TOOL_BRIDGE_UNAVAILABLE')
      assert.ok(!error.message.includes(BRIDGE_TOKEN))
      return true
    },
  )
})

test('OpenAI-compatible tool mode aborts pending approval calls and enforces total tool timeout', async (context) => {
  let callStartedResolve: (() => void) | undefined
  let callStarted = new Promise<void>((resolve) => {
    callStartedResolve = resolve
  })
  const gateway = await startServer(context, async (request, response, record) => {
    const path = request.url ?? ''
    if (record.method === 'GET' && path.endsWith('/tools')) {
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ tools: CATALOG }))
      return
    }
    if (record.method === 'POST' && path.endsWith('/call')) {
      await hangUntilClosed(request, response, () => callStartedResolve?.())
      return
    }
    response.writeHead(404)
    response.end('{}')
  })
  const upstream = await startServer(context, (_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.end(
      sse([
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_wait',
                    type: 'function',
                    function: { name: 'studio_read_file', arguments: '{"path":"wait"}' },
                  },
                ],
              },
            },
          ],
        },
        { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
        '[DONE]',
      ]),
    )
  })
  const adapter = new OpenAICompatibleReplyAdapter({
    endpoint: upstream.endpoint,
    remoteModel: 'remote-model',
    requestTimeoutMs: 5_000,
    toolTimeoutMs: 5_000,
    maxRetries: 0,
  })
  const controller = new AbortController()
  const pending = assert.rejects(
    () =>
      adapter.generate(
        baseRequest({ toolSession: toolSession(gateway.origin) }),
        controller.signal,
        () => {},
      ),
    (error: unknown) => {
      assert.equal((error as { name?: string }).name, 'AbortError')
      return true
    },
  )
  await callStarted
  controller.abort()
  const abortStart = Date.now()
  await pending
  assert.ok(Date.now() - abortStart < 2_000)

  callStarted = new Promise<void>((resolve) => {
    callStartedResolve = resolve
  })
  const timeoutAdapter = new OpenAICompatibleReplyAdapter({
    endpoint: upstream.endpoint,
    remoteModel: 'remote-model',
    requestTimeoutMs: 5_000,
    toolTimeoutMs: 120,
    maxRetries: 0,
  })
  const timeoutStart = Date.now()
  await assert.rejects(
    () =>
      timeoutAdapter.generate(
        baseRequest({
          generationId: 'GEN-TIMEOUT',
          toolSession: toolSession(gateway.origin),
        }),
        new AbortController().signal,
        () => {},
      ),
    (error: unknown) => {
      assert.ok(error instanceof ReplyAdapterError)
      assert.equal(error.code, 'PROVIDER_TIMEOUT')
      assert.equal(error.retryable, true)
      assert.notEqual((error as { name?: string }).name, 'AbortError')
      assert.ok(!error.message.includes(BRIDGE_TOKEN))
      return true
    },
  )
  assert.ok(Date.now() - timeoutStart < 2_000)
})

test('OpenAI-compatible tool mode enforces tool round and tool call limits', async (context) => {
  let mode: 'rounds' | 'calls' = 'rounds'
  const gateway = await startServer(context, (request, response, record) => {
    const path = request.url ?? ''
    if (record.method === 'GET' && path.endsWith('/tools')) {
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ tools: CATALOG }))
      return
    }
    if (record.method === 'POST' && path.endsWith('/call')) {
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(
        JSON.stringify({ content: [{ type: 'text', text: 'OK' }], isError: false }),
      )
      return
    }
    response.writeHead(404)
    response.end('{}')
  })
  const upstream = await startServer(context, (_request, response) => {
    let toolCalls: unknown[]
    if (mode === 'rounds') {
      toolCalls = [
        {
          index: 0,
          id: 'call_loop',
          type: 'function',
          function: { name: 'studio_read_file', arguments: '{}' },
        },
      ]
    } else {
      toolCalls = Array.from({ length: 33 }, (_, index) => ({
        index,
        id: `call_${index}`,
        type: 'function',
        function: { name: 'studio_read_file', arguments: '{}' },
      }))
    }
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.end(
      sse([
        { choices: [{ delta: { tool_calls: toolCalls } }] },
        { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
        '[DONE]',
      ]),
    )
  })
  const adapter = new OpenAICompatibleReplyAdapter({
    endpoint: upstream.endpoint,
    remoteModel: 'remote-model',
    maxRetries: 0,
  })
  await assert.rejects(
    () =>
      adapter.generate(
        baseRequest({ toolSession: toolSession(gateway.origin) }),
        new AbortController().signal,
        () => {},
      ),
    (error: unknown) => {
      assert.ok(error instanceof ReplyAdapterError)
      assert.equal(error.code, 'PROVIDER_TOOL_LOOP_LIMIT')
      assert.equal(error.retryable, false)
      return true
    },
  )
  assert.equal(upstream.requests.length, 12)
  assert.equal(gateway.requests.filter((entry) => entry.method === 'POST').length, 11)

  const callsBefore = upstream.requests.length
  const gatewayPostsBefore = gateway.requests.filter((entry) => entry.method === 'POST').length
  mode = 'calls'
  await assert.rejects(
    () =>
      adapter.generate(
        baseRequest({ toolSession: toolSession(gateway.origin) }),
        new AbortController().signal,
        () => {},
      ),
    (error: unknown) => {
      assert.ok(error instanceof ReplyAdapterError)
      assert.equal(error.code, 'PROVIDER_TOOL_LOOP_LIMIT')
      assert.equal(error.retryable, false)
      return true
    },
  )
  assert.equal(upstream.requests.length, callsBefore + 1)
  assert.equal(
    gateway.requests.filter((entry) => entry.method === 'POST').length,
    gatewayPostsBefore,
    'over-limit batch must not execute any tool calls',
  )
})

test('OpenAI-compatible tool mode supports non-stream JSON tool_calls responses', async (context) => {
  const gateway = await startServer(context, (request, response, record) => {
    const path = request.url ?? ''
    if (record.method === 'GET' && path.endsWith('/tools')) {
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ tools: CATALOG }))
      return
    }
    if (record.method === 'POST' && path.endsWith('/call')) {
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(
        JSON.stringify({ content: [{ type: 'text', text: 'JSON_TOOL_RESULT' }], isError: false }),
      )
      return
    }
    response.writeHead(404)
    response.end('{}')
  })
  const upstream = await startServer(context, (_request, response, record) => {
    response.writeHead(200, { 'Content-Type': 'application/json' })
    if (upstream.requests.length === 1) {
      assert.equal(record.body.stream, true)
      assert.equal(record.body.tool_choice, 'auto')
      response.end(
        JSON.stringify({
          id: 'json-req-1',
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'call_json',
                    type: 'function',
                    function: { name: 'studio_read_file', arguments: '{"path":"x"}' },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 4, completion_tokens: 1 },
        }),
      )
      return
    }
    const messages = record.body.messages
    const toolMessage = messages.find((entry: any) => entry.role === 'tool')
    assert.deepEqual(toolMessage, {
      role: 'tool',
      tool_call_id: 'call_json',
      content: 'JSON_TOOL_RESULT',
    })
    response.end(
      JSON.stringify({
        id: 'json-req-2',
        choices: [
          {
            finish_reason: 'stop',
            message: { role: 'assistant', content: 'JSON_FINAL' },
          },
        ],
        usage: { prompt_tokens: 6, completion_tokens: 2 },
      }),
    )
  })
  const adapter = new OpenAICompatibleReplyAdapter({
    endpoint: upstream.endpoint,
    remoteModel: 'remote-model',
    maxRetries: 0,
  })
  const chunks: string[] = []
  const result = await adapter.generate(
    baseRequest({ toolSession: toolSession(gateway.origin) }),
    new AbortController().signal,
    (delta) => {
      chunks.push(delta)
    },
  )
  assert.deepEqual(chunks, ['JSON_FINAL'])
  assert.equal(result.text, 'JSON_FINAL')
  assert.equal(result.requestId, 'json-req-1')
  assert.equal(result.usage.inputTokens, 10)
  assert.equal(result.usage.outputTokens, 3)
  assert.equal(result.usage.source, 'provider')
  const call = gateway.requests.find((entry) => entry.method === 'POST')
  assert.ok(call)
  assert.deepEqual(call.body, { name: 'read_file', arguments: { path: 'x' } })
})

test('OpenAI-compatible tool mode retries 429 with the same round messages and does not repeat completed tool calls', async (context) => {
  const gateway = await startServer(context, (request, response, record) => {
    const path = request.url ?? ''
    if (record.method === 'GET' && path.endsWith('/tools')) {
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ tools: CATALOG }))
      return
    }
    if (record.method === 'POST' && path.endsWith('/call')) {
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(
        JSON.stringify({ content: [{ type: 'text', text: 'RETRY_TOOL_RESULT' }], isError: false }),
      )
      return
    }
    response.writeHead(404)
    response.end('{}')
  })
  const upstream = await startServer(context, (_request, response, record) => {
    const callIndex = upstream.requests.length
    if (callIndex === 1 || callIndex === 3) {
      response.writeHead(429, { 'Retry-After': '0', 'Content-Type': 'application/json' })
      response.end('{"error":"RETRY_SECRET"}')
      return
    }
    if (callIndex === 2) {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.end(
        sse([
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_retry',
                      type: 'function',
                      function: { name: 'studio_read_file', arguments: '{}' },
                    },
                  ],
                },
              },
            ],
          },
          { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
          '[DONE]',
        ]),
      )
      return
    }
    assert.equal(callIndex, 4)
    assert.ok(
      record.body.messages.some(
        (entry: any) => entry.role === 'tool' && entry.content === 'RETRY_TOOL_RESULT',
      ),
    )
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.end(
      sse([
        { choices: [{ delta: { content: '重试完成' }, finish_reason: 'stop' }] },
        { choices: [], usage: { prompt_tokens: 9, completion_tokens: 2 } },
        '[DONE]',
      ]),
    )
  })
  const adapter = new OpenAICompatibleReplyAdapter({
    endpoint: upstream.endpoint,
    remoteModel: 'remote-model',
    maxRetries: 2,
    retryDelayMs: 5,
  })
  const result = await adapter.generate(
    baseRequest({ toolSession: toolSession(gateway.origin) }),
    new AbortController().signal,
    () => {},
  )
  assert.equal(result.text, '重试完成')
  assert.equal(upstream.requests.length, 4)
  assert.deepEqual(upstream.requests[0]!.body.messages, upstream.requests[1]!.body.messages)
  assert.deepEqual(upstream.requests[2]!.body.messages, upstream.requests[3]!.body.messages)
  assert.equal(gateway.requests.filter((entry) => entry.method === 'POST').length, 1)
  assert.ok(!JSON.stringify(result).includes('RETRY_SECRET'))
})

function key(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2)}`
}

function dataOf(response: { statusCode: number; body: string; json: () => any }): any {
  assert.ok(response.statusCode < 400, response.body)
  const body = response.json()
  assert.equal(body.ok, true, response.body)
  return body.data
}

function allowOpencodeCliGate(context: { after: (fn: () => unknown) => void }): void {
  const previous = process.env.RELAY_OPENCODE_COMMAND
  process.env.RELAY_OPENCODE_COMMAND = process.execPath
  context.after(() => {
    if (previous === undefined) delete process.env.RELAY_OPENCODE_COMMAND
    else process.env.RELAY_OPENCODE_COMMAND = previous
  })
}

function installEnvCredential(
  context: { after: (fn: () => unknown) => void },
  prefix: string,
  endpointUrl: string,
  keyValue: string,
): string {
  const suffix = `${prefix}_${Math.random().toString(36).slice(2).toUpperCase()}`
  const keyEnv = `MATRIX_STUDIO_KEY_${suffix}`
  const urlEnv = `MATRIX_STUDIO_URL_${suffix}`
  process.env[urlEnv] = endpointUrl
  process.env[keyEnv] = keyValue
  context.after(() => {
    delete process.env[keyEnv]
    delete process.env[urlEnv]
  })
  return `env:${keyEnv}`
}

async function setupProviderModel(
  app: TestApp,
  context: { after: (fn: () => unknown) => void },
  upstream: LocalServer,
  code: string,
): Promise<{ modelId: string; apiKey: string }> {
  const apiKey = `sk-local-secret-${Math.random().toString(36).slice(2)}`
  const credentialRef = installEnvCredential(context, 'OPENAI_TOOL', upstream.endpoint, apiKey)
  const provider = dataOf(
    await app.inject({
      method: 'POST',
      url: '/api/v1/studio/providers',
      headers: { 'idempotency-key': key('provider') },
      payload: {
        name: `本地供应商 ${code}`,
        protocol: 'openai-compatible',
        endpoint: upstream.endpoint,
        credentialRef,
      },
    }),
  ).item
  const model = dataOf(
    await app.inject({
      method: 'POST',
      url: '/api/v1/studio/models',
      headers: { 'idempotency-key': key('model') },
      payload: {
        providerId: provider.id,
        code,
        name: code,
        contextWindow: 16_384,
        vision: false,
        reasoning: false,
      },
    }),
  ).item
  return { modelId: model.id as string, apiKey }
}

async function createConversation(app: TestApp): Promise<string> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/conversations',
    headers: { 'idempotency-key': key('create') },
    payload: { title: 'OpenAI tool session' },
  })
  return dataOf(response).conversation.id as string
}

async function submitInput(
  app: TestApp,
  conversationId: string,
  payload: Record<string, unknown>,
): Promise<any> {
  const response = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversationId}/inputs`,
    headers: { 'idempotency-key': key('input') },
    payload,
  })
  return dataOf(response).receipt
}

async function waitReceiptState(
  app: TestApp,
  conversationId: string,
  clientId: string,
  states: string[],
  timeoutMs = 15_000,
): Promise<any> {
  const deadline = Date.now() + timeoutMs
  let last = ''
  while (Date.now() < deadline) {
    const response = await app.inject({
      method: 'GET',
      url: `/api/v1/studio/conversations/${conversationId}/receipts?clientId=${encodeURIComponent(clientId)}`,
    })
    last = response.body
    if (response.statusCode === 200) {
      const generation = response.json().data.generation
      if (generation && states.includes(generation.state)) return response.json().data
    }
    await delay(20)
  }
  assert.fail(`Timed out waiting for generation state ${states.join('/')}; last=${last}`)
}

async function getProjection(app: TestApp, conversationId: string): Promise<any> {
  const response = await app.inject({
    method: 'GET',
    url: `/api/v1/conversations/${conversationId}`,
  })
  return dataOf(response)
}

test('worker enables tool sessions for non-fixture HTTP models and OpenCode Go while fixtures stay local and sessions always close', async (context) => {
  allowOpencodeCliGate(context)
  let failBridgeCall = false
  const gateway = await startServer(context, async (request, response, record) => {
    const path = request.url ?? ''
    if (record.method === 'GET' && path.endsWith('/tools')) {
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ tools: CATALOG }))
      return
    }
    if (record.method === 'POST' && path.endsWith('/call')) {
      if (failBridgeCall) {
        response.writeHead(500, { 'Content-Type': 'application/json' })
        response.end(`{"error":"WORKER_BRIDGE_SECRET ${BRIDGE_TOKEN}"}`)
        return
      }
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(
        JSON.stringify({ content: [{ type: 'text', text: 'WORKER_TOOL_RESULT' }], isError: false }),
      )
      return
    }
    response.writeHead(404)
    response.end('{}')
  })
  let finalCounter = 0
  const upstream = await startServer(context, (_request, response, record) => {
    const messages = Array.isArray(record.body?.messages) ? record.body.messages : []
    const hasToolMessage = messages.some((entry: any) => entry.role === 'tool')
    if (!hasToolMessage) {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.end(
        sse([
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: `call_worker_${upstream.requests.length}`,
                      type: 'function',
                      function: { name: 'studio_read_file', arguments: '{"path":"README.md"}' },
                    },
                  ],
                },
              },
            ],
          },
          { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
          '[DONE]',
        ]),
      )
      return
    }
    finalCounter += 1
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.end(
      sse([
        {
          choices: [
            { delta: { content: `WORKER_FINAL_${finalCounter}` }, finish_reason: 'stop' },
          ],
        },
        { choices: [], usage: { prompt_tokens: 7, completion_tokens: 2 } },
        '[DONE]',
      ]),
    )
  })
  const root = makeTempDir('relay-studio-openai-tool-worker-')
  const instance = await createTestApp(root)
  await instance.services.studio.worker.close()
  const { modelId, apiKey } = await setupProviderModel(instance.app, context, upstream, 'tool-http-model')
  const app = instance.app
  const db = instance.services.db
  const sessions: Array<Parameters<StudioToolRuntimePort['createSession']>[0]> = []
  const closed: Array<{ token: string; reason?: string }> = []
  let sessionCounter = 0
  const runtime: StudioToolRuntimePort = {
    createSession(input) {
      sessions.push(input)
      sessionCounter += 1
      return {
        token: `tok-${sessionCounter}`,
        endpoint: `${gateway.origin}/bridge/session-tok-${sessionCounter}`,
        permissionMode: input.permissionMode,
      }
    },
    closeSession(token, reason) {
      closed.push({ token, ...(reason !== undefined ? { reason } : {}) })
    },
  }
  const goRequests: ReplyAdapterRequest[] = []
  const goAdapter: ReplyAdapter = {
    name: 'opencode-go-tool-spy',
    async generate(request, _signal, onDelta) {
      goRequests.push(request)
      const text = 'GO_TOOL_REPLY'
      await onDelta(text)
      return {
        text,
        requestId: 'go-req-1',
        usage: {
          inputTokens: 5,
          outputTokens: 2,
          cachedInputTokens: 0,
          generationMs: 1,
          contextWindow: request.model.contextWindow ?? null,
          source: 'provider',
        },
      }
    },
  }
  const worker = new StudioGenerationWorker({
    db,
    events: instance.services.events,
    journal: instance.services.studio.journal,
    opencodeGoAdapter: goAdapter,
  })
  worker.setToolRuntime(runtime)
  worker.start()
  context.after(async () => {
    await worker.close()
    await instance.close()
  })

  const conversationId = await createConversation(app)
  db.prepare(
    `INSERT INTO studio_session_permissions(cid, mode, updated_at)
     VALUES (?, 'full_access', ?)
     ON CONFLICT(cid) DO UPDATE SET mode = excluded.mode, updated_at = excluded.updated_at`,
  ).run(conversationId, new Date().toISOString())
  const modelTarget = { kind: 'model', id: modelId, version: 1 }

  const firstReceipt = await submitInput(app, conversationId, {
    expectedConversationRevision: 0,
    input: {
      clientId: 'http-tool-1',
      body: '请读取文件',
      target: modelTarget,
      route: 'reply',
      projectIds: [],
    },
  })
  const first = await waitReceiptState(app, conversationId, 'http-tool-1', ['completed'])
  assert.equal(first.generation.state, 'completed')
  assert.equal(sessions.length, 1)
  assert.deepEqual(sessions[0], {
    generationId: firstReceipt.generationId,
    conversationId,
    turnId: firstReceipt.turnId,
    projectIds: [],
    permissionMode: 'full_access',
    target: modelTarget,
  })
  assert.deepEqual(closed, [{ token: 'tok-1', reason: 'generation_finished' }])
  assert.ok(gateway.requests.some((entry) => entry.path === '/bridge/session-tok-1/tools'))
  assert.ok(gateway.requests.some((entry) => entry.path === '/bridge/session-tok-1/call'))
  const firstCall = gateway.requests.find(
    (entry) => entry.method === 'POST' && entry.path === '/bridge/session-tok-1/call',
  )
  assert.ok(firstCall)
  assert.deepEqual(firstCall.body, { name: 'read_file', arguments: { path: 'README.md' } })
  assert.ok(upstream.requests.length >= 2)
  assert.equal(upstream.requests[0]!.body.messages[0].role, 'system')
  assert.equal(upstream.requests[0]!.body.tools[0].function.name, 'studio_read_file')
  assert.equal(upstream.requests[0]!.headers.authorization, `Bearer ${apiKey}`)
  assert.equal(
    upstream.requests.some((entry) => JSON.stringify(entry.body).includes('session-tok-1')),
    false,
  )
  const projectionAfterFirst = await getProjection(app, conversationId)
  const firstReply = projectionAfterFirst.items.find(
    (item: any) => item.id === first.generation.itemId,
  )
  assert.equal(firstReply.body, 'WORKER_FINAL_1')
  const storedFirst = db
    .prepare('SELECT usage_json, error_json, provider_request_id FROM studio_generations WHERE id = ?')
    .get(firstReceipt.generationId) as any
  assert.ok(!JSON.stringify(storedFirst).includes('tok-1'))
  assert.equal(storedFirst.error_json, null)

  const fixtureReceipt = await submitInput(app, conversationId, {
    expectedConversationRevision: firstReceipt.conversationRevision,
    input: {
      clientId: 'fixture-tool',
      body: '演示',
      target: { kind: 'model', id: 'mdl-chat', version: 1 },
      route: 'reply',
      projectIds: [],
    },
  })
  const fixture = await waitReceiptState(app, conversationId, 'fixture-tool', ['completed'])
  assert.equal(fixture.generation.state, 'completed')
  assert.equal(sessions.length, 1, 'fixture models must not create tool sessions')
  assert.equal(closed.length, 1)

  const goReceipt = await submitInput(app, conversationId, {
    expectedConversationRevision: fixtureReceipt.conversationRevision,
    input: {
      clientId: 'go-tool',
      body: 'Go 调用工具',
      target: { kind: 'model', id: OPENCODE_GO_MODEL_ID, version: 1 },
      route: 'reply',
      projectIds: [],
    },
  })
  const go = await waitReceiptState(app, conversationId, 'go-tool', ['completed'])
  assert.equal(go.generation.state, 'completed')
  assert.equal(sessions.length, 2)
  assert.equal(sessions[1]!.generationId, goReceipt.generationId)
  assert.equal(sessions[1]!.permissionMode, 'full_access')
  assert.deepEqual(closed, [
    { token: 'tok-1', reason: 'generation_finished' },
    { token: 'tok-2', reason: 'generation_finished' },
  ])
  assert.equal(goRequests.length, 1)
  assert.deepEqual(goRequests[0]!.toolSession, {
    endpoint: `${gateway.origin}/bridge/session-tok-2`,
    permissionMode: 'full_access',
  })

  failBridgeCall = true
  const failedReceipt = await submitInput(app, conversationId, {
    expectedConversationRevision: goReceipt.conversationRevision,
    input: {
      clientId: 'http-tool-fail',
      body: '会失败的调用',
      target: modelTarget,
      route: 'reply',
      projectIds: [],
    },
  })
  const failed = await waitReceiptState(app, conversationId, 'http-tool-fail', ['failed'])
  assert.equal(failed.generation.error.code, 'TOOL_BRIDGE_ERROR')
  assert.equal(failed.generation.error.retryable, false)
  const failedSerialized = JSON.stringify(failed)
  assert.ok(!failedSerialized.includes(BRIDGE_TOKEN))
  assert.ok(!failedSerialized.includes('WORKER_BRIDGE_SECRET'))
  assert.ok(!failedSerialized.includes('session-tok-3'))
  assert.equal(sessions.length, 3)
  assert.equal(closed.length, 3)
  assert.deepEqual(closed[2], { token: 'tok-3', reason: 'generation_finished' })
  const failedGenerationRow = db
    .prepare('SELECT error_json, usage_json FROM studio_generations WHERE id = ?')
    .get(failedReceipt.generationId) as any
  assert.ok(!JSON.stringify(failedGenerationRow).includes('session-tok-3'))
})
