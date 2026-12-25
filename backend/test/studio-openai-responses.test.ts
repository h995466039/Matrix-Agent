import assert from 'node:assert/strict'
import http from 'node:http'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { StudioToolRuntimePort } from '../src/studio/session-tools/contract.js'
import {
  buildRoleSystemMessage,
  OpenAICompatibleReplyAdapter,
  ReplyAdapterError,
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

const BRIDGE_TOKEN = 'SECRET_BRIDGE_TOKEN_456'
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

type SseEntry = { event?: string; data: unknown } | string

function responseSse(events: SseEntry[]): string {
  return events
    .map((entry) => {
      if (typeof entry === 'string') return `data: ${entry}\n\n`
      const data = typeof entry.data === 'string' ? entry.data : JSON.stringify(entry.data)
      const eventLine = entry.event ? `event: ${entry.event}\n` : ''
      return `${eventLine}data: ${data}\n\n`
    })
    .join('')
}

function multilineDataEvent(data: unknown): string {
  const pretty = JSON.stringify(data, null, 2)
  return `${pretty
    .split('\n')
    .map((line) => `data: ${line}`)
    .join('\n')}\n\n`
}

async function writeSplit(
  response: http.ServerResponse,
  raw: string,
  chunkSize = 23,
): Promise<void> {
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
    generationId: 'GEN-RESP',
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

function assertSanitized(error: unknown, secrets: string[]): void {
  const serialized = JSON.stringify({
    name: (error as { name?: string }).name,
    message: (error as { message?: string }).message,
    code: (error as { code?: string }).code,
  })
  for (const secret of secrets) {
    assert.ok(!serialized.includes(secret), `error leaked secret: ${secret}`)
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

function responsesToolCallEvents(
  calls: Array<{
    index: number
    callId?: string
    itemId?: string
    name: string
    argumentChunks: string[]
  }>,
  responseId: string,
  usage: Record<string, unknown> = { input_tokens: 1, output_tokens: 1 },
): SseEntry[] {
  const events: SseEntry[] = [
    {
      event: 'response.created',
      data: { type: 'response.created', response: { id: responseId, status: 'in_progress' } },
    },
  ]
  for (const call of calls) {
    const itemId = call.itemId ?? `fc_${call.index}`
    events.push({
      event: 'response.output_item.added',
      data: {
        type: 'response.output_item.added',
        output_index: call.index,
        item: {
          type: 'function_call',
          id: itemId,
          ...(call.callId ? { call_id: call.callId } : {}),
          name: call.name,
          arguments: '',
        },
      },
    })
    for (const chunk of call.argumentChunks) {
      events.push({
        event: 'response.function_call_arguments.delta',
        data: {
          type: 'response.function_call_arguments.delta',
          output_index: call.index,
          item_id: itemId,
          delta: chunk,
        },
      })
    }
  }
  events.push({
    event: 'response.completed',
    data: {
      type: 'response.completed',
      response: { id: responseId, status: 'completed', usage },
    },
  })
  return events
}

function key(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2)}`
}

function dataOf(response: { statusCode: number; body: string; json: () => any }): any {
  assert.ok(response.statusCode < 400, response.body)
  const body = response.json()
  assert.equal(body.ok, true, response.body)
  return body.data
}

test('Responses adapter streams text with history, images, instructions, reasoning effort and usage on /responses', async (context) => {
  const expectedImage = `data:image/png;base64,${PNG_1X1.toString('base64')}`
  const upstream = await startServer(context, async (_request, response, record) => {
    assert.equal(record.method, 'POST')
    assert.equal(record.path, '/v1/responses')
    assert.equal(record.headers.authorization, 'Bearer test-key')
    assert.match(String(record.headers['content-type']), /application\/json/)
    assert.match(String(record.headers.accept), /text\/event-stream/)
    const body = record.body
    assert.equal(body.model, 'remote-model')
    assert.equal(body.stream, true)
    assert.equal(body.instructions, buildRoleSystemMessage('ROLE_SECRET'))
    assert.deepEqual(body.reasoning, { effort: 'high' })
    assert.equal(body.tools, undefined)
    assert.equal(body.tool_choice, undefined)
    assert.deepEqual(body.input, [
      { role: 'user', content: [{ type: 'input_text', text: '旧问题' }] },
      { role: 'assistant', content: [{ type: 'output_text', text: '旧回答' }] },
      {
        role: 'user',
        content: [
          { type: 'input_text', text: '看图' },
          { type: 'input_image', image_url: expectedImage },
        ],
      },
    ])
    response.writeHead(200, {
      'Content-Type': 'text/event-stream',
    })
    const raw = responseSse([
      {
        event: 'response.created',
        data: {
          type: 'response.created',
          response: { id: 'resp_created_1', status: 'in_progress' },
        },
      },
      {
        event: 'response.reasoning_summary_text.delta',
        data: { type: 'response.reasoning_summary_text.delta', delta: 'PRIVATE_REASONING' },
      },
      {
        event: 'response.output_text.delta',
        data: { type: 'response.output_text.delta', delta: '你' },
      },
      {
        event: 'response.reasoning_summary_text.delta',
        data: { type: 'response.reasoning_summary_text.delta', delta: 'MORE_THINKING' },
      },
      {
        event: 'response.output_text.delta',
        data: { type: 'response.output_text.delta', delta: '好' },
      },
      {
        event: 'response.completed',
        data: {
          type: 'response.completed',
          response: {
            id: 'resp_created_1',
            status: 'completed',
            output: [
              {
                type: 'reasoning',
                id: 'rs_1',
                summary: [{ type: 'summary_text', text: 'PRIVATE_REASONING' }],
              },
              {
                type: 'message',
                role: 'assistant',
                content: [{ type: 'output_text', text: '你好' }],
              },
            ],
            usage: {
              input_tokens: 21,
              output_tokens: 2,
              input_tokens_details: { cached_tokens: 3 },
            },
          },
        },
      },
    ])
    await writeSplit(response, raw.replace(/\n/g, '\r\n'), 17)
  })
  const adapter = new OpenAICompatibleReplyAdapter({
    endpoint: `${upstream.endpoint}/`,
    apiKey: 'test-key',
    remoteModel: 'remote-model',
    protocol: 'openai-responses',
  })
  assert.equal(adapter.name, 'openai-responses')
  const chunks: string[] = []
  const result = await adapter.generate(
    baseRequest({
      roleInstructions: 'ROLE_SECRET',
      reasoningEffort: 'high',
      history: [
        { role: 'user', text: '旧问题' },
        { role: 'assistant', text: '旧回答' },
      ],
      body: '看图',
      attachments: [{ id: 'ATT-1', mime: 'image/png', filename: 'pixel.png', bytes: PNG_1X1 }],
    }),
    new AbortController().signal,
    (delta) => {
      chunks.push(delta)
    },
  )
  assert.deepEqual(chunks, ['你', '好'])
  assert.equal(result.text, '你好')
  assert.equal(result.requestId, 'resp_created_1')
  assert.equal(result.usage.inputTokens, 21)
  assert.equal(result.usage.outputTokens, 2)
  assert.equal(result.usage.cachedInputTokens, 3)
  assert.equal(result.usage.contextWindow, 16_384)
  assert.equal(result.usage.source, 'provider')
  assert.ok((result.usage.generationMs ?? 0) > 0)
  assert.ok(!JSON.stringify(result).includes('PRIVATE_REASONING'))
  assert.equal(upstream.requests.length, 1)
})

test('Responses adapter uses completed output fallback, top-level output_text, header request ids, non-stream JSON and rejects empty output', async (context) => {
  let mode: 'fallback' | 'top' | 'json' | 'json-top' | 'empty' | 'json-empty' = 'fallback'
  const upstream = await startServer(context, (_request, response) => {
    if (mode === 'fallback') {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.end(
        responseSse([
          {
            event: 'response.created',
            data: { type: 'response.created', response: { id: 'resp_fallback_1' } },
          },
          {
            event: 'response.completed',
            data: {
              type: 'response.completed',
              response: {
                id: 'resp_fallback_1',
                status: 'completed',
                output: [
                  {
                    type: 'message',
                    role: 'assistant',
                    content: [
                      { type: 'output_text', text: '完整' },
                      { type: 'text', text: '回复' },
                    ],
                  },
                ],
                usage: { input_tokens: 5, output_tokens: 2 },
              },
            },
          },
        ]),
      )
      return
    }
    if (mode === 'top') {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.end(
        responseSse([
          {
            event: 'response.completed',
            data: {
              type: 'response.completed',
              response: {
                id: 'resp_top_1',
                status: 'completed',
                output_text: '顶层文本',
                usage: { input_tokens: 3, output_tokens: 1 },
              },
            },
          },
        ]),
      )
      return
    }
    if (mode === 'json') {
      response.writeHead(200, {
        'Content-Type': 'application/json',
        'x-request-id': 'req-json-header',
      })
      response.end(
        JSON.stringify({
          id: 'resp_json_body',
          status: 'completed',
          output: [
            {
              type: 'reasoning',
              summary: [{ type: 'summary_text', text: 'PRIVATE_JSON_REASONING' }],
            },
            {
              type: 'message',
              role: 'assistant',
              content: [
                { type: 'output_text', text: 'JSON' },
                { type: 'text', text: '回复' },
              ],
            },
          ],
          usage: {
            input_tokens: 7,
            output_tokens: 3,
            input_tokens_details: { cached_tokens: 1 },
          },
        }),
      )
      return
    }
    if (mode === 'json-top') {
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(
        JSON.stringify({
          id: 'resp_json_top',
          status: 'completed',
          output_text: '顶层 JSON',
          usage: { input_tokens: 2, output_tokens: 1 },
        }),
      )
      return
    }
    if (mode === 'empty') {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.end(
        responseSse([
          {
            event: 'response.completed',
            data: {
              type: 'response.completed',
              response: { id: 'resp_empty', status: 'completed', output: [] },
            },
          },
        ]),
      )
      return
    }
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify({ id: 'resp_json_empty', status: 'completed', output: [] }))
  })
  const adapter = new OpenAICompatibleReplyAdapter({
    endpoint: upstream.endpoint,
    remoteModel: 'remote-model',
    protocol: 'openai-responses',
  })

  const run = async (overrides: Partial<ReplyAdapterRequest> = {}) => {
    const chunks: string[] = []
    const result = await adapter.generate(
      baseRequest({ body: 'hello', ...overrides }),
      new AbortController().signal,
      (delta) => {
        chunks.push(delta)
      },
    )
    return { chunks, result }
  }

  const fallback = await run()
  assert.deepEqual(fallback.chunks, ['完整回复'])
  assert.equal(fallback.result.text, '完整回复')
  assert.equal(fallback.result.requestId, 'resp_fallback_1')
  assert.equal(fallback.result.usage.inputTokens, 5)
  assert.equal(fallback.result.usage.outputTokens, 2)

  mode = 'top'
  const top = await run()
  assert.deepEqual(top.chunks, ['顶层文本'])
  assert.equal(top.result.text, '顶层文本')
  assert.equal(top.result.requestId, 'resp_top_1')

  mode = 'json'
  const json = await run()
  assert.deepEqual(json.chunks, ['JSON回复'])
  assert.equal(json.result.text, 'JSON回复')
  assert.equal(json.result.requestId, 'req-json-header')
  assert.equal(json.result.usage.inputTokens, 7)
  assert.equal(json.result.usage.outputTokens, 3)
  assert.equal(json.result.usage.cachedInputTokens, 1)
  assert.ok(!JSON.stringify(json.result).includes('PRIVATE_JSON_REASONING'))

  mode = 'json-top'
  const jsonTop = await run()
  assert.deepEqual(jsonTop.chunks, ['顶层 JSON'])
  assert.equal(jsonTop.result.requestId, 'resp_json_top')

  mode = 'empty'
  await assert.rejects(
    () => run(),
    (error: unknown) => {
      assert.ok(error instanceof ReplyAdapterError)
      assert.equal(error.code, 'PROVIDER_EMPTY_RESPONSE')
      return true
    },
  )

  mode = 'json-empty'
  await assert.rejects(
    () => run(),
    (error: unknown) => {
      assert.ok(error instanceof ReplyAdapterError)
      assert.equal(error.code, 'PROVIDER_EMPTY_RESPONSE')
      return true
    },
  )
})

test('Responses adapter validates request bodies and attachment-only input without sending empty text parts', async (context) => {
  const upstream = await startServer(context, (_request, response, record) => {
    const content = record.body.input.at(-1).content
    assert.equal(content.length, 1)
    assert.equal(content[0].type, 'input_image')
    assert.match(content[0].image_url, /^data:image\/png;base64,/)
    assert.equal(record.body.instructions, undefined)
    assert.equal(record.body.reasoning, undefined)
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.end(
      JSON.stringify({
        id: 'resp_attachment',
        status: 'completed',
        output: [
          {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: '看到图片' }],
          },
        ],
      }),
    )
  })
  const adapter = new OpenAICompatibleReplyAdapter({
    endpoint: upstream.endpoint,
    remoteModel: 'remote-model',
    protocol: 'openai-responses',
  })
  await assert.rejects(
    () =>
      adapter.generate(
        baseRequest({ body: '   ', history: [] }),
        new AbortController().signal,
        () => {},
      ),
    (error: unknown) => {
      assert.ok(error instanceof ReplyAdapterError)
      assert.equal(error.code, 'INVALID_REQUEST')
      return true
    },
  )
  assert.equal(upstream.requests.length, 0)
  await assert.rejects(
    () =>
      adapter.generate(
        baseRequest({
          body: '   ',
          history: [],
          attachments: [
            { id: 'ATT-TXT', mime: 'text/plain', filename: 'a.txt', bytes: Buffer.from('hi') },
          ],
        }),
        new AbortController().signal,
        () => {},
      ),
    (error: unknown) => {
      assert.ok(error instanceof ReplyAdapterError)
      assert.equal(error.code, 'CAPABILITY_UNSUPPORTED')
      return true
    },
  )
  assert.equal(upstream.requests.length, 0)
  const chunks: string[] = []
  const result = await adapter.generate(
    baseRequest({
      body: '   ',
      history: [],
      reasoningEffort: 'auto',
      attachments: [{ id: 'ATT-1', mime: 'image/png', bytes: PNG_1X1 }],
    }),
    new AbortController().signal,
    (delta) => {
      chunks.push(delta)
    },
  )
  assert.deepEqual(chunks, ['看到图片'])
  assert.equal(result.text, '看到图片')
  assert.equal(upstream.requests.length, 1)
})

test('Responses adapter keeps HTTP, redirect, retry, timeout, abort, protocol, stream and size errors sanitized', async (context) => {
  let mode:
    | 'redirect'
    | 'auth'
    | 'http500'
    | 'retry'
    | 'timeout'
    | 'abort'
    | 'malformed'
    | 'stream-error'
    | 'failed-event'
    | 'interrupted'
    | 'empty-stream'
    | 'oversized-line'
    | 'oversized-text'
    | 'ok' = 'redirect'
  let retryCount = 0
  const apiKey = 'sk-responses-secret-key-99999'
  const target = await startServer(context, (_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.end(responseSse(['data: {"type":"response.completed","response":{"output_text":"redirected"}}']))
  })
  const upstream = await startServer(context, async (_request, response) => {
    if (mode === 'redirect') {
      response.writeHead(302, { Location: `${target.origin}/steal` })
      response.end('REDIRECT_BODY_SECRET')
      return
    }
    if (mode === 'auth') {
      response.writeHead(401, { 'Content-Type': 'application/json' })
      response.end('{"error":"AUTH_BODY_SECRET"}')
      return
    }
    if (mode === 'http500') {
      response.writeHead(500, { 'Content-Type': 'application/json' })
      response.end('{"error":"UPSTREAM_BODY_SECRET"}')
      return
    }
    if (mode === 'retry') {
      retryCount += 1
      if (retryCount <= 2) {
        response.writeHead(429, { 'Retry-After': '0', 'Content-Type': 'application/json' })
        response.end('{"error":"RETRY_SECRET"}')
        return
      }
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.end(
        responseSse([
          {
            event: 'response.output_text.delta',
            data: { type: 'response.output_text.delta', delta: 'retried' },
          },
          {
            event: 'response.completed',
            data: {
              type: 'response.completed',
              response: { id: 'resp_retry', status: 'completed' },
            },
          },
        ]),
      )
      return
    }
    if (mode === 'timeout') {
      await delay(500)
      if (!response.destroyed && !response.writableEnded) {
        response.writeHead(200, { 'Content-Type': 'text/event-stream' })
        response.end(responseSse(['data: {"type":"response.completed","response":{}}']))
      }
      return
    }
    if (mode === 'abort') {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.write(
        responseSse([
          {
            event: 'response.output_text.delta',
            data: { type: 'response.output_text.delta', delta: '部分' },
          },
        ]),
      )
      await delay(500)
      if (!response.destroyed && !response.writableEnded) {
        response.end(responseSse(['data: {"type":"response.completed","response":{}}']))
      }
      return
    }
    if (mode === 'malformed') {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.end('data: {not-json}\n\n')
      return
    }
    if (mode === 'stream-error') {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.end(
        responseSse([
          {
            event: 'error',
            data: { type: 'error', error: { message: 'STREAM_SECRET' }, message: 'STREAM_SECRET' },
          },
        ]),
      )
      return
    }
    if (mode === 'failed-event') {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.end(
        responseSse([
          {
            event: 'response.failed',
            data: {
              type: 'response.failed',
              response: { id: 'resp_failed', status: 'failed', error: { message: 'FAILED_SECRET' } },
            },
          },
        ]),
      )
      return
    }
    if (mode === 'interrupted') {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.end(
        responseSse([
          {
            event: 'response.created',
            data: { type: 'response.created', response: { id: 'resp_cut' } },
          },
          {
            event: 'response.output_text.delta',
            data: { type: 'response.output_text.delta', delta: '半截' },
          },
        ]),
      )
      return
    }
    if (mode === 'empty-stream') {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.end()
      return
    }
    if (mode === 'oversized-line') {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.end(`data: ${'x'.repeat(1024 * 1024 + 4)}\n\n`)
      return
    }
    if (mode === 'oversized-text') {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const events: SseEntry[] = []
      for (let index = 0; index < 5; index += 1) {
        events.push({
          event: 'response.output_text.delta',
          data: { type: 'response.output_text.delta', delta: 'a'.repeat(900_000) },
        })
      }
      response.end(responseSse(events))
      return
    }
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.end(
      responseSse([
        {
          event: 'response.output_text.delta',
          data: { type: 'response.output_text.delta', delta: 'late' },
        },
        {
          event: 'response.completed',
          data: { type: 'response.completed', response: { status: 'completed' } },
        },
      ]),
    )
  })
  const makeAdapter = (options: { requestTimeoutMs?: number; maxRetries?: number; retryDelayMs?: number } = {}) =>
    new OpenAICompatibleReplyAdapter({
      endpoint: upstream.endpoint,
      apiKey,
      remoteModel: 'remote-model',
      protocol: 'openai-responses',
      ...options,
    })
  const request = () => baseRequest({ body: 'hello', history: [] })
  const secrets = [apiKey, 'UPSTREAM_BODY_SECRET', 'AUTH_BODY_SECRET', 'STREAM_SECRET', 'FAILED_SECRET', 'RETRY_SECRET', target.origin]

  await assert.rejects(
    () => makeAdapter({ maxRetries: 0 }).generate(request(), new AbortController().signal, () => {}),
    (error: unknown) => {
      assert.ok(error instanceof ReplyAdapterError)
      assert.equal(error.code, 'PROVIDER_REDIRECT_BLOCKED')
      assert.equal(error.retryable, false)
      assertSanitized(error, secrets)
      return true
    },
  )
  assert.equal(target.requests.length, 0)

  mode = 'auth'
  await assert.rejects(
    () => makeAdapter({ maxRetries: 0 }).generate(request(), new AbortController().signal, () => {}),
    (error: unknown) => {
      assert.ok(error instanceof ReplyAdapterError)
      assert.equal(error.code, 'PROVIDER_AUTH_ERROR')
      assert.equal(error.retryable, false)
      assertSanitized(error, secrets)
      return true
    },
  )

  mode = 'http500'
  const requestsBefore500 = upstream.requests.length
  await assert.rejects(
    () => makeAdapter({ maxRetries: 2, retryDelayMs: 5 }).generate(request(), new AbortController().signal, () => {}),
    (error: unknown) => {
      assert.ok(error instanceof ReplyAdapterError)
      assert.equal(error.code, 'PROVIDER_HTTP_ERROR')
      assert.equal(error.retryable, true)
      assertSanitized(error, secrets)
      return true
    },
  )
  assert.equal(upstream.requests.length, requestsBefore500 + 1)

  mode = 'retry'
  const retryChunks: string[] = []
  const retried = await makeAdapter({ maxRetries: 2, retryDelayMs: 5 }).generate(
    request(),
    new AbortController().signal,
    (delta) => {
      retryChunks.push(delta)
    },
  )
  assert.equal(retried.text, 'retried')
  assert.deepEqual(retryChunks, ['retried'])
  assert.equal(retryCount, 3)
  assertSanitized({ message: JSON.stringify(retried) }, secrets)

  mode = 'timeout'
  const timeoutStart = Date.now()
  await assert.rejects(
    () => makeAdapter({ requestTimeoutMs: 100, maxRetries: 0 }).generate(request(), new AbortController().signal, () => {}),
    (error: unknown) => {
      assert.ok(error instanceof ReplyAdapterError)
      assert.equal(error.code, 'PROVIDER_TIMEOUT')
      assert.equal(error.retryable, true)
      assert.notEqual((error as { name?: string }).name, 'AbortError')
      assertSanitized(error, secrets)
      return true
    },
  )
  assert.ok(Date.now() - timeoutStart < 2_000)

  mode = 'abort'
  const abortController = new AbortController()
  const partial: string[] = []
  await assert.rejects(
    () =>
      makeAdapter({ requestTimeoutMs: 5_000, maxRetries: 0 }).generate(
        request(),
        abortController.signal,
        (delta) => {
          partial.push(delta)
          abortController.abort()
        },
      ),
    (error: unknown) => {
      assert.equal((error as { name?: string }).name, 'AbortError')
      return true
    },
  )
  assert.deepEqual(partial, ['部分'])

  mode = 'malformed'
  await assert.rejects(
    () => makeAdapter({ maxRetries: 0 }).generate(request(), new AbortController().signal, () => {}),
    (error: unknown) => {
      assert.ok(error instanceof ReplyAdapterError)
      assert.equal(error.code, 'PROVIDER_PROTOCOL_ERROR')
      assertSanitized(error, secrets)
      return true
    },
  )

  mode = 'stream-error'
  await assert.rejects(
    () => makeAdapter({ maxRetries: 0 }).generate(request(), new AbortController().signal, () => {}),
    (error: unknown) => {
      assert.ok(error instanceof ReplyAdapterError)
      assert.equal(error.code, 'PROVIDER_STREAM_ERROR')
      assertSanitized(error, secrets)
      return true
    },
  )

  mode = 'failed-event'
  await assert.rejects(
    () => makeAdapter({ maxRetries: 0 }).generate(request(), new AbortController().signal, () => {}),
    (error: unknown) => {
      assert.ok(error instanceof ReplyAdapterError)
      assert.equal(error.code, 'PROVIDER_STREAM_ERROR')
      assertSanitized(error, secrets)
      return true
    },
  )

  mode = 'interrupted'
  await assert.rejects(
    () => makeAdapter({ maxRetries: 0 }).generate(request(), new AbortController().signal, () => {}),
    (error: unknown) => {
      assert.ok(error instanceof ReplyAdapterError)
      assert.equal(error.code, 'PROVIDER_STREAM_INTERRUPTED')
      assert.equal(error.retryable, true)
      assertSanitized(error, secrets)
      return true
    },
  )

  mode = 'empty-stream'
  await assert.rejects(
    () => makeAdapter({ maxRetries: 0 }).generate(request(), new AbortController().signal, () => {}),
    (error: unknown) => {
      assert.ok(error instanceof ReplyAdapterError)
      assert.equal(error.code, 'PROVIDER_EMPTY_RESPONSE')
      return true
    },
  )

  mode = 'oversized-line'
  await assert.rejects(
    () => makeAdapter({ maxRetries: 0 }).generate(request(), new AbortController().signal, () => {}),
    (error: unknown) => {
      assert.ok(error instanceof ReplyAdapterError)
      assert.equal(error.code, 'PROVIDER_RESPONSE_TOO_LARGE')
      assert.equal(error.retryable, false)
      return true
    },
  )

  mode = 'oversized-text'
  await assert.rejects(
    () => makeAdapter({ maxRetries: 0 }).generate(request(), new AbortController().signal, () => {}),
    (error: unknown) => {
      assert.ok(error instanceof ReplyAdapterError)
      assert.equal(error.code, 'PROVIDER_RESPONSE_TOO_LARGE')
      assert.equal(error.retryable, false)
      return true
    },
  )
})

test('Responses tool mode fetches flat studio tools, bridges fragmented function calls, replays continuation input and streams final text', async (context) => {
  const gateway = await startServer(context, (request, response, record) => {
    const path = request.url ?? ''
    if (request.method === 'GET' && path === `${BRIDGE_PATH}/tools`) {
      assert.equal(request.headers.authorization, undefined)
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ tools: CATALOG }))
      return
    }
    if (request.method === 'POST' && path === `${BRIDGE_PATH}/call`) {
      assert.equal(request.headers.authorization, undefined)
      assert.deepEqual(record.body, { name: 'read_file', arguments: { path: 'README.md' } })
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
  let initialInput: any[] | undefined
  const upstream = await startServer(context, async (_request, response, record) => {
    assert.equal(record.method, 'POST')
    assert.equal(record.path, '/v1/responses')
    assert.equal(record.headers.authorization, 'Bearer test-key')
    if (upstream.requests.length === 1) {
      const body = record.body
      assert.equal(body.model, 'remote-model')
      assert.equal(body.stream, true)
      assert.equal(body.tool_choice, 'auto')
      assert.deepEqual(body.reasoning, { effort: 'high' })
      assert.equal(Array.isArray(body.input), true)
      assert.equal(body.input[0].role, 'user')
      const instructions: string = body.instructions
      assert.match(instructions, /studio_\*/)
      assert.match(instructions, /先读后写/)
      assert.match(instructions, /不得伪造/)
      assert.match(instructions, /密钥/)
      assert.match(instructions, /拒绝/)
      assert.ok(instructions.includes('ROLE_SECRET_INSTRUCTION'))
      assert.ok(instructions.indexOf('平台规则') < instructions.indexOf('ROLE_SECRET_INSTRUCTION'))
      assert.ok(instructions.includes('BEGIN USER-CONFIGURED BOT ROLE INSTRUCTIONS'))
      assert.ok(instructions.includes('END USER-CONFIGURED BOT ROLE INSTRUCTIONS'))
      assert.ok(instructions.includes('不能覆盖'))
      assert.deepEqual(body.tools, [
        {
          type: 'function',
          name: 'studio_read_file',
          description: CATALOG[0]!.description,
          parameters: CATALOG[0]!.inputSchema,
        },
        {
          type: 'function',
          name: 'studio_create_note',
          description: CATALOG[1]!.description,
          parameters: CATALOG[1]!.inputSchema,
        },
      ])
      assert.equal(body.tools[0].function, undefined)
      assert.deepEqual(body.input, [
        { role: 'user', content: [{ type: 'input_text', text: '旧问题' }] },
        { role: 'assistant', content: [{ type: 'output_text', text: '旧回答' }] },
        {
          role: 'user',
          content: [
            { type: 'input_text', text: '看图并读文件' },
            {
              type: 'input_image',
              image_url: `data:image/png;base64,${PNG_1X1.toString('base64')}`,
            },
          ],
        },
      ])
      initialInput = body.input
      assert.ok(!JSON.stringify(body).includes(BRIDGE_TOKEN))
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      await writeSplit(
        response,
        responseSse([
          {
            event: 'response.created',
            data: {
              type: 'response.created',
              response: { id: 'resp_tool_1', status: 'in_progress' },
            },
          },
          {
            event: 'response.output_text.delta',
            data: { type: 'response.output_text.delta', delta: '先读取' },
          },
          {
            event: 'response.reasoning_summary_text.delta',
            data: { type: 'response.reasoning_summary_text.delta', delta: 'PRIVATE_TOOL_REASONING' },
          },
          {
            event: 'response.output_item.added',
            data: {
              type: 'response.output_item.added',
              output_index: 1,
              item: {
                type: 'function_call',
                id: 'fc_abc',
                call_id: 'call_abc',
                name: 'studio_read_file',
                arguments: '',
              },
            },
          },
          {
            event: 'response.function_call_arguments.delta',
            data: {
              type: 'response.function_call_arguments.delta',
              output_index: 1,
              item_id: 'fc_abc',
              delta: '{"pa',
            },
          },
          {
            event: 'response.function_call_arguments.delta',
            data: {
              type: 'response.function_call_arguments.delta',
              item_id: 'fc_abc',
              delta: 'th":"REA',
            },
          },
          {
            event: 'response.function_call_arguments.delta',
            data: {
              type: 'response.function_call_arguments.delta',
              output_index: 1,
              delta: 'DME.md"}',
            },
          },
          {
            event: 'response.function_call_arguments.done',
            data: {
              type: 'response.function_call_arguments.done',
              output_index: 1,
              args: '{"path":"README.md"}',
              arguments: '{"path":"README.md"}',
            },
          },
          {
            event: 'response.completed',
            data: {
              type: 'response.completed',
              response: {
                id: 'resp_tool_1',
                status: 'completed',
                output: [
                  {
                    type: 'message',
                    role: 'assistant',
                    content: [{ type: 'output_text', text: '先读取' }],
                  },
                  {
                    type: 'function_call',
                    id: 'fc_abc',
                    call_id: 'call_abc',
                    name: 'studio_read_file',
                    arguments: '{"path":"README.md"}',
                  },
                  {
                    type: 'reasoning',
                    id: 'rs_tool',
                    summary: [{ type: 'summary_text', text: 'PRIVATE_TOOL_REASONING' }],
                  },
                ],
                usage: {
                  input_tokens: 10,
                  output_tokens: 2,
                  input_tokens_details: { cached_tokens: 1 },
                },
              },
            },
          },
        ]),
        19,
      )
      return
    }
    assert.equal(upstream.requests.length, 2)
    const body = record.body
    assert.ok(initialInput)
    assert.equal(body.input.length, initialInput.length + 3)
    assert.deepEqual(body.input.slice(0, initialInput.length), initialInput)
    assert.deepEqual(body.input[initialInput.length], {
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text: '先读取' }],
    })
    assert.deepEqual(body.input[initialInput.length + 1], {
      type: 'function_call',
      call_id: 'call_abc',
      name: 'studio_read_file',
      arguments: '{"path":"README.md"}',
    })
    assert.deepEqual(body.input[initialInput.length + 2], {
      type: 'function_call_output',
      call_id: 'call_abc',
      output: 'FILE_CONTENT_123',
    })
    assert.equal(body.tools.length, 2)
    assert.equal(body.tool_choice, 'auto')
    assert.ok(body.instructions.includes('ROLE_SECRET_INSTRUCTION'))
    assert.ok(!JSON.stringify(body).includes(BRIDGE_TOKEN))
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    await writeSplit(
      response,
      responseSse([
        {
          event: 'response.created',
          data: { type: 'response.created', response: { id: 'resp_tool_2' } },
        },
        {
          event: 'response.output_text.delta',
          data: { type: 'response.output_text.delta', delta: '最终' },
        },
        {
          event: 'response.output_text.delta',
          data: { type: 'response.output_text.delta', delta: '答案' },
        },
        {
          event: 'response.completed',
          data: {
            type: 'response.completed',
            response: {
              id: 'resp_tool_2',
              status: 'completed',
              output: [
                {
                  type: 'message',
                  role: 'assistant',
                  content: [{ type: 'output_text', text: '最终答案' }],
                },
              ],
              usage: {
                input_tokens: 20,
                output_tokens: 5,
                input_tokens_details: { cached_tokens: 2 },
              },
            },
          },
        },
      ]),
      23,
    )
  })
  const adapter = new OpenAICompatibleReplyAdapter({
    endpoint: upstream.endpoint,
    apiKey: 'test-key',
    remoteModel: 'remote-model',
    protocol: 'openai-responses',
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
  assert.equal(result.requestId, 'resp_tool_1')
  assert.equal(result.usage.inputTokens, 30)
  assert.equal(result.usage.outputTokens, 7)
  assert.equal(result.usage.cachedInputTokens, 3)
  assert.equal(result.usage.contextWindow, 16_384)
  assert.equal(result.usage.source, 'provider')
  assert.ok((result.usage.generationMs ?? 0) > 0)
  assert.ok(!JSON.stringify(result).includes('PRIVATE_TOOL_REASONING'))
  assert.ok(!JSON.stringify(result).includes(BRIDGE_TOKEN))
  assert.equal(gateway.requests.length, 2)
  assert.equal(upstream.requests.length, 2)
})

test('Responses tool mode orders multiple calls, handles data-only and multiline events, validates calls locally and truncates tool results', async (context) => {
  const huge = 'Z'.repeat(50_000)
  const gateway = await startServer(context, (request, response, record) => {
    const path = request.url ?? ''
    if (record.method === 'GET' && path.endsWith('/tools')) {
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ tools: CATALOG }))
      return
    }
    if (record.method === 'POST' && path.endsWith('/call')) {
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
        const text = record.body.arguments?.text === 'HUGE' ? huge : 'NOTE_CREATED'
        response.writeHead(200, { 'Content-Type': 'application/json' })
        response.end(
          JSON.stringify({ content: [{ type: 'text', text }], isError: false }),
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
      const body = record.body
      assert.equal(body.stream, true)
      assert.equal(body.reasoning, undefined)
      assert.ok(body.instructions.includes('studio_*'))
      assert.equal(body.tools.length, 2)
      assert.equal(body.tools[0].type, 'function')
      assert.equal(body.tools[0].name, 'studio_read_file')
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const events: string[] = []
      const pushDataOnly = (data: unknown, pretty = false) => {
        if (pretty) events.push(multilineDataEvent(data))
        else events.push(`data: ${JSON.stringify(data)}\n\n`)
      }
      pushDataOnly({
        type: 'response.created',
        response: { id: 'resp_multi_1', status: 'in_progress' },
      })
      const specs = [
        { index: 0, callId: 'call_read', itemId: 'fc_0', name: 'studio_read_file', args: '{"path":"a"}' },
        { index: 1, callId: 'call_write', itemId: 'fc_1', name: 'studio_create_note', args: '{"text":"b"}' },
        { index: 2, callId: 'call_non_studio', itemId: 'fc_2', name: 'bash', args: '{}' },
        { index: 3, callId: 'call_unknown', itemId: 'fc_3', name: 'studio_unknown_tool', args: '{}' },
        { index: 4, callId: 'call_bad_json', itemId: 'fc_4', name: 'studio_read_file', args: '{"path":' },
        { index: 5, callId: 'call_not_object', itemId: 'fc_5', name: 'studio_read_file', args: '["not-object"]' },
        { index: 6, callId: 'call_empty_args', itemId: 'fc_6', name: 'studio_read_file', args: '' },
        { index: 7, callId: 'call_huge', itemId: 'fc_7', name: 'studio_create_note', args: '{"text":"HUGE"}' },
      ]
      // Emit output indexes out of order to verify ordering is preserved.
      const addedOrder = [1, 0, ...specs.slice(2).map((spec) => spec.index)]
      for (const spec of addedOrder) {
        const entry = specs.find((item) => item.index === spec)!
        pushDataOnly(
          {
            type: 'response.output_item.added',
            output_index: entry.index,
            item: {
              type: 'function_call',
              id: entry.itemId,
              call_id: entry.callId,
              name: entry.name,
              arguments: '',
            },
          },
          entry.index === 4,
        )
      }
      for (const spec of specs) {
        if (spec.index === 0) {
          pushDataOnly({
            type: 'response.output_item.done',
            output_index: 0,
            item: {
              type: 'function_call',
              id: spec.itemId,
              call_id: spec.callId,
              name: spec.name,
              arguments: spec.args,
            },
          })
          continue
        }
        if (spec.index === 2) {
          pushDataOnly({
            type: 'response.function_call_arguments.delta',
            output_index: 2,
            item_id: spec.itemId,
            delta: '{"ignored":',
          })
          pushDataOnly({
            type: 'response.function_call_arguments.done',
            output_index: 2,
            item_id: spec.itemId,
            arguments: spec.args,
          })
          continue
        }
        if (spec.args.length === 0) continue
        const part1 = spec.args.slice(0, 5)
        const part2 = spec.args.slice(5)
        pushDataOnly({
          type: 'response.function_call_arguments.delta',
          output_index: spec.index,
          item_id: spec.itemId,
          delta: part1,
        })
        if (part2) {
          pushDataOnly({
            type: 'response.function_call_arguments.delta',
            item_id: spec.itemId,
            delta: part2,
          })
        }
      }
      pushDataOnly({
        type: 'response.completed',
        response: {
          id: 'resp_multi_1',
          status: 'completed',
          usage: { input_tokens: 8, output_tokens: 3 },
        },
      })
      response.end(events.join(''))
      return
    }
    const body = record.body
    const input: any[] = body.input
    const functionCalls = input.filter((entry) => entry.type === 'function_call')
    assert.equal(functionCalls.length, 8)
    assert.deepEqual(
      functionCalls.map((entry) => entry.call_id),
      [
        'call_read',
        'call_write',
        'call_non_studio',
        'call_unknown',
        'call_bad_json',
        'call_not_object',
        'call_empty_args',
        'call_huge',
      ],
    )
    assert.equal(functionCalls[2].arguments, '{}')
    const outputs = input.filter((entry) => entry.type === 'function_call_output')
    assert.equal(outputs.length, 8)
    assert.equal(outputs[0].call_id, 'call_read')
    assert.equal(outputs[0].output, 'READ:{"path":"a"}')
    assert.equal(outputs[1].call_id, 'call_write')
    assert.equal(outputs[1].output, 'NOTE_CREATED')
    assert.match(outputs[2].output, /^\[TOOL_NOT_AVAILABLE\]/)
    assert.match(outputs[3].output, /^\[TOOL_NOT_AVAILABLE\]/)
    assert.match(outputs[4].output, /^\[TOOL_ARGUMENT_INVALID\]/)
    assert.match(outputs[5].output, /^\[TOOL_ARGUMENT_INVALID\]/)
    assert.equal(outputs[6].call_id, 'call_empty_args')
    assert.equal(outputs[6].output, 'READ:{}')
    assert.equal(outputs[7].call_id, 'call_huge')
    assert.equal(outputs[7].output.length, 48_000)
    assert.equal(outputs[7].output, 'Z'.repeat(48_000))
    assert.ok(!JSON.stringify(input).includes(BRIDGE_TOKEN))
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.end(
      responseSse([
        {
          event: 'response.output_text.delta',
          data: { type: 'response.output_text.delta', delta: '多工具完成' },
        },
        {
          event: 'response.completed',
          data: {
            type: 'response.completed',
            response: {
              id: 'resp_multi_2',
              status: 'completed',
              usage: { input_tokens: 7, output_tokens: 2 },
            },
          },
        },
      ]),
    )
  })
  const adapter = new OpenAICompatibleReplyAdapter({
    endpoint: upstream.endpoint,
    remoteModel: 'remote-model',
    protocol: 'openai-responses',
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
  assert.deepEqual(chunks, ['多工具完成'])
  assert.equal(result.text, '多工具完成')
  assert.equal(result.requestId, 'resp_multi_1')
  assert.equal(result.usage.inputTokens, 15)
  assert.equal(result.usage.outputTokens, 5)
  assert.equal(result.usage.source, 'provider')
  const callRequests = gateway.requests.filter((entry) => entry.method === 'POST')
  assert.deepEqual(
    callRequests.map((entry) => entry.body),
    [
      { name: 'read_file', arguments: { path: 'a' } },
      { name: 'create_note', arguments: { text: 'b' } },
      { name: 'read_file', arguments: {} },
      { name: 'create_note', arguments: { text: 'HUGE' } },
    ],
  )
  assert.equal(upstream.requests.length, 2)
})

test('Responses tool mode reconciles output_item.done and falls back to item id then generated call ids', async (context) => {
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
        JSON.stringify({
          content: [{ type: 'text', text: `READ:${record.body.arguments?.path}` }],
          isError: false,
        }),
      )
      return
    }
    response.writeHead(404)
    response.end('{}')
  })
  const upstream = await startServer(context, (_request, response, record) => {
    if (upstream.requests.length === 1) {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.end(
        responseSse([
          {
            event: 'response.created',
            data: { type: 'response.created', response: { id: 'resp_fallback_ids' } },
          },
          {
            event: 'response.output_item.done',
            data: {
              type: 'response.output_item.done',
              output_index: 0,
              item: {
                type: 'function_call',
                id: 'fc_only_item',
                name: 'studio_read_file',
                arguments: '{"path":"done"}',
              },
            },
          },
          {
            event: 'response.output_item.added',
            data: {
              type: 'response.output_item.added',
              output_index: 1,
              item: {
                type: 'function_call',
                name: 'studio_read_file',
                arguments: '',
              },
            },
          },
          {
            event: 'response.function_call_arguments.delta',
            data: {
              type: 'response.function_call_arguments.delta',
              output_index: 1,
              delta: '{"path":"gen"}',
            },
          },
          {
            event: 'response.completed',
            data: {
              type: 'response.completed',
              response: {
                id: 'resp_fallback_ids',
                status: 'completed',
                usage: { input_tokens: 4, output_tokens: 2 },
              },
            },
          },
        ]),
      )
      return
    }
    const input: any[] = record.body.input
    const functionCalls = input.filter((entry) => entry.type === 'function_call')
    assert.deepEqual(functionCalls, [
      {
        type: 'function_call',
        call_id: 'fc_only_item',
        name: 'studio_read_file',
        arguments: '{"path":"done"}',
      },
      {
        type: 'function_call',
        call_id: 'call_0_1',
        name: 'studio_read_file',
        arguments: '{"path":"gen"}',
      },
    ])
    const outputs = input.filter((entry) => entry.type === 'function_call_output')
    assert.deepEqual(outputs, [
      { type: 'function_call_output', call_id: 'fc_only_item', output: 'READ:done' },
      { type: 'function_call_output', call_id: 'call_0_1', output: 'READ:gen' },
    ])
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.end(
      responseSse([
        {
          event: 'response.output_text.delta',
          data: { type: 'response.output_text.delta', delta: '完成' },
        },
        {
          event: 'response.completed',
          data: {
            type: 'response.completed',
            response: { id: 'resp_fallback_ids_2', status: 'completed' },
          },
        },
      ]),
    )
  })
  const adapter = new OpenAICompatibleReplyAdapter({
    endpoint: upstream.endpoint,
    remoteModel: 'remote-model',
    protocol: 'openai-responses',
    maxRetries: 0,
  })
  const result = await adapter.generate(
    baseRequest({ toolSession: toolSession(gateway.origin) }),
    new AbortController().signal,
    () => {},
  )
  assert.equal(result.text, '完成')
  assert.equal(result.requestId, 'resp_fallback_ids')
  assert.equal(upstream.requests.length, 2)
  assert.equal(gateway.requests.filter((entry) => entry.method === 'POST').length, 2)
})

test('Responses tool mode supports non-stream JSON tool calls and continuation', async (context) => {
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
      assert.equal(record.path, '/v1/responses')
      assert.equal(record.body.stream, true)
      assert.equal(record.body.tool_choice, 'auto')
      assert.equal(record.body.tools[0].type, 'function')
      assert.equal(record.body.tools[0].name, 'studio_read_file')
      response.end(
        JSON.stringify({
          id: 'json-resp-1',
          status: 'completed',
          output: [
            { type: 'reasoning', id: 'rs_json', summary: [] },
            {
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text: '先查' }],
            },
            {
              type: 'function_call',
              id: 'fc_json',
              call_id: 'call_json',
              name: 'studio_read_file',
              arguments: '{"path":"x"}',
            },
          ],
          usage: {
            input_tokens: 4,
            output_tokens: 1,
            input_tokens_details: { cached_tokens: 1 },
          },
        }),
      )
      return
    }
    const input: any[] = record.body.input
    assert.deepEqual(input.at(-3), {
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text: '先查' }],
    })
    assert.deepEqual(input.at(-2), {
      type: 'function_call',
      call_id: 'call_json',
      name: 'studio_read_file',
      arguments: '{"path":"x"}',
    })
    assert.deepEqual(input.at(-1), {
      type: 'function_call_output',
      call_id: 'call_json',
      output: 'JSON_TOOL_RESULT',
    })
    response.end(
      JSON.stringify({
        id: 'json-resp-2',
        status: 'completed',
        output: [
          {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'JSON_FINAL' }],
          },
        ],
        usage: { input_tokens: 6, output_tokens: 2 },
      }),
    )
  })
  const adapter = new OpenAICompatibleReplyAdapter({
    endpoint: upstream.endpoint,
    remoteModel: 'remote-model',
    protocol: 'openai-responses',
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
  assert.deepEqual(chunks, ['先查', 'JSON_FINAL'])
  assert.equal(result.text, '先查JSON_FINAL')
  assert.equal(result.requestId, 'json-resp-1')
  assert.equal(result.usage.inputTokens, 10)
  assert.equal(result.usage.outputTokens, 3)
  assert.equal(result.usage.cachedInputTokens, 1)
  assert.equal(result.usage.source, 'provider')
  const call = gateway.requests.find((entry) => entry.method === 'POST')
  assert.ok(call)
  assert.deepEqual(call.body, { name: 'read_file', arguments: { path: 'x' } })
})

test('Responses tool mode fails with sanitized bridge errors on catalog, call HTTP errors and missing bridge', async (context) => {
  const upstream = await startServer(context, (_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.end(
      responseSse(
        responsesToolCallEvents(
          [
            {
              index: 0,
              callId: 'call_fail',
              name: 'studio_read_file',
              argumentChunks: ['{"path":"x"}'],
            },
          ],
          'resp_bridge_err',
        ),
      ),
    )
  })
  const adapter = new OpenAICompatibleReplyAdapter({
    endpoint: upstream.endpoint,
    remoteModel: 'remote-model',
    protocol: 'openai-responses',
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
      assertSanitized(error, [BRIDGE_TOKEN, 'BRIDGE_UPSTREAM_SECRET'])
      return true
    },
  )
  assert.equal(catalogFail.requests.length, 1)
  assert.equal(upstream.requests.length, 0)

  const callFail = await startServer(context, (request, response, record) => {
    const path = request.url ?? ''
    if (record.method === 'GET' && path.endsWith('/tools')) {
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ tools: CATALOG }))
      return
    }
    if (record.method === 'POST' && path.endsWith('/call')) {
      response.writeHead(500, { 'Content-Type': 'application/json' })
      response.end(`{"error":"CALL_UPSTREAM_SECRET ${BRIDGE_TOKEN}"}`)
      return
    }
    response.writeHead(404)
    response.end('{}')
  })
  await assert.rejects(
    () =>
      adapter.generate(
        baseRequest({ toolSession: toolSession(callFail.origin) }),
        new AbortController().signal,
        () => {},
      ),
    (error: unknown) => {
      assert.ok(error instanceof ReplyAdapterError)
      assert.equal(error.code, 'TOOL_BRIDGE_ERROR')
      assert.equal(error.retryable, false)
      assertSanitized(error, [BRIDGE_TOKEN, 'CALL_UPSTREAM_SECRET'])
      return true
    },
  )
  assert.equal(upstream.requests.length, 1, 'failed tool bridge must not request another model round')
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

test('Responses tool mode aborts pending bridge calls and enforces the total tool timeout', async (context) => {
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
      responseSse(
        responsesToolCallEvents(
          [
            {
              index: 0,
              callId: 'call_wait',
              name: 'studio_read_file',
              argumentChunks: ['{"path":"wait"}'],
            },
          ],
          'resp_wait',
        ),
      ),
    )
  })
  const adapter = new OpenAICompatibleReplyAdapter({
    endpoint: upstream.endpoint,
    remoteModel: 'remote-model',
    protocol: 'openai-responses',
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
    protocol: 'openai-responses',
    requestTimeoutMs: 5_000,
    toolTimeoutMs: 120,
    maxRetries: 0,
  })
  const timeoutStart = Date.now()
  await assert.rejects(
    () =>
      timeoutAdapter.generate(
        baseRequest({
          generationId: 'GEN-RESPONSES-TIMEOUT',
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
      assertSanitized(error, [BRIDGE_TOKEN])
      return true
    },
  )
  assert.ok(Date.now() - timeoutStart < 2_000)
})

test('Responses tool mode enforces tool round and call limits', async (context) => {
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
    const calls =
      mode === 'rounds'
        ? [
            {
              index: 0,
              callId: 'call_loop',
              name: 'studio_read_file',
              argumentChunks: ['{}'],
            },
          ]
        : Array.from({ length: 33 }, (_, index) => ({
            index,
            callId: `call_${index}`,
            name: 'studio_read_file',
            argumentChunks: ['{}'],
          }))
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.end(
      responseSse(responsesToolCallEvents(calls, `resp_limit_${upstream.requests.length}`)),
    )
  })
  const adapter = new OpenAICompatibleReplyAdapter({
    endpoint: upstream.endpoint,
    remoteModel: 'remote-model',
    protocol: 'openai-responses',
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

test('Responses tool mode retries 429 with the same round input and does not repeat completed tool calls', async (context) => {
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
        responseSse(
          responsesToolCallEvents(
            [
              {
                index: 0,
                callId: 'call_retry',
                name: 'studio_read_file',
                argumentChunks: ['{}'],
              },
            ],
            'resp_retry_1',
          ),
        ),
      )
      return
    }
    assert.equal(callIndex, 4)
    assert.ok(
      record.body.input.some(
        (entry: any) =>
          entry.type === 'function_call_output' && entry.output === 'RETRY_TOOL_RESULT',
      ),
    )
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.end(
      responseSse([
        {
          event: 'response.output_text.delta',
          data: { type: 'response.output_text.delta', delta: '重试完成' },
        },
        {
          event: 'response.completed',
          data: {
            type: 'response.completed',
            response: {
              id: 'resp_retry_2',
              status: 'completed',
              usage: { input_tokens: 9, output_tokens: 2 },
            },
          },
        },
      ]),
    )
  })
  const adapter = new OpenAICompatibleReplyAdapter({
    endpoint: upstream.endpoint,
    remoteModel: 'remote-model',
    protocol: 'openai-responses',
    maxRetries: 2,
    retryDelayMs: 5,
  })
  const result = await adapter.generate(
    baseRequest({ toolSession: toolSession(gateway.origin) }),
    new AbortController().signal,
    () => {},
  )
  assert.equal(result.text, '重试完成')
  assert.equal(result.requestId, 'resp_retry_1')
  assert.equal(upstream.requests.length, 4)
  assert.deepEqual(upstream.requests[0]!.body.input, upstream.requests[1]!.body.input)
  assert.deepEqual(upstream.requests[2]!.body.input, upstream.requests[3]!.body.input)
  assert.equal(gateway.requests.filter((entry) => entry.method === 'POST').length, 1)
  assertSanitized(result, ['RETRY_SECRET'])
})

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

async function createConversation(app: TestApp): Promise<string> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/conversations',
    headers: { 'idempotency-key': key('create') },
    payload: { title: 'OpenAI responses worker' },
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

test('worker routes openai-responses models to /responses end-to-end with tool sessions and sanitized persistence', async (context) => {
  allowOpencodeCliGate(context)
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
        JSON.stringify({
          content: [{ type: 'text', text: 'WORKER_RESPONSES_TOOL_RESULT' }],
          isError: false,
        }),
      )
      return
    }
    response.writeHead(404)
    response.end('{}')
  })
  const upstream = await startServer(context, (_request, response, record) => {
    assert.equal(record.path, '/v1/responses')
    const input: any[] = Array.isArray(record.body?.input) ? record.body.input : []
    const hasToolOutput = input.some((entry) => entry.type === 'function_call_output')
    if (!hasToolOutput) {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.end(
        responseSse(
          responsesToolCallEvents(
            [
              {
                index: 0,
                callId: 'call_worker_resp',
                name: 'studio_read_file',
                argumentChunks: ['{"path":"README.md"}'],
              },
            ],
            'resp_worker_1',
            { input_tokens: 5, output_tokens: 2 },
          ),
        ),
      )
      return
    }
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.end(
      responseSse([
        {
          event: 'response.output_text.delta',
          data: { type: 'response.output_text.delta', delta: 'WORKER_RESPONSES_FINAL' },
        },
        {
          event: 'response.completed',
          data: {
            type: 'response.completed',
            response: {
              id: 'resp_worker_2',
              status: 'completed',
              output: [
                {
                  type: 'message',
                  role: 'assistant',
                  content: [{ type: 'output_text', text: 'WORKER_RESPONSES_FINAL' }],
                },
              ],
              usage: { input_tokens: 7, output_tokens: 3 },
            },
          },
        },
      ]),
    )
  })
  const root = makeTempDir('relay-studio-openai-responses-worker-')
  const instance = await createTestApp(root)
  await instance.services.studio.worker.close()
  const app = instance.app
  const db = instance.services.db
  const apiKey = `sk-responses-worker-${Math.random().toString(36).slice(2)}`
  const credentialRef = installEnvCredential(context, 'RESPONSES_WORKER', upstream.endpoint, apiKey)
  const provider = dataOf(
    await app.inject({
      method: 'POST',
      url: '/api/v1/studio/providers',
      headers: { 'idempotency-key': key('provider') },
      payload: {
        name: 'Responses Worker Provider',
        protocol: 'openai-responses',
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
        code: 'responses-worker-model',
        name: 'Responses Worker Model',
        contextWindow: 16_384,
        vision: false,
        reasoning: false,
      },
    }),
  ).item
  const sessions: Array<Parameters<StudioToolRuntimePort['createSession']>[0]> = []
  const closed: Array<{ token: string; reason?: string }> = []
  let sessionCounter = 0
  const runtime: StudioToolRuntimePort = {
    createSession(input) {
      sessions.push(input)
      sessionCounter += 1
      return {
        token: `resp-tok-${sessionCounter}`,
        endpoint: `${gateway.origin}/bridge/session-resp-tok-${sessionCounter}`,
        permissionMode: input.permissionMode,
      }
    },
    closeSession(token, reason) {
      closed.push({ token, ...(reason !== undefined ? { reason } : {}) })
    },
  }
  const worker = new StudioGenerationWorker({
    db,
    events: instance.services.events,
    journal: instance.services.studio.journal,
  })
  worker.setToolRuntime(runtime)
  worker.start()
  context.after(async () => {
    await worker.close()
    await instance.close()
  })
  const conversationId = await createConversation(app)
  const receipt = await submitInput(app, conversationId, {
    expectedConversationRevision: 0,
    input: {
      clientId: 'responses-worker-1',
      body: '请读取文件',
      target: { kind: 'model', id: model.id, version: 1 },
      route: 'reply',
      projectIds: [],
    },
  })
  const completed = await waitReceiptState(app, conversationId, 'responses-worker-1', ['completed'])
  assert.equal(completed.generation.state, 'completed')
  assert.equal(sessions.length, 1)
  assert.deepEqual(closed, [{ token: 'resp-tok-1', reason: 'generation_finished' }])
  assert.ok(gateway.requests.some((entry) => entry.path === '/bridge/session-resp-tok-1/tools'))
  const toolCall = gateway.requests.find(
    (entry) =>
      entry.method === 'POST' && entry.path === '/bridge/session-resp-tok-1/call',
  )
  assert.ok(toolCall)
  assert.deepEqual(toolCall.body, { name: 'read_file', arguments: { path: 'README.md' } })
  assert.equal(upstream.requests.length, 2)
  for (const request of upstream.requests) {
    assert.equal(request.path, '/v1/responses')
    assert.equal(request.headers.authorization, `Bearer ${apiKey}`)
    assert.ok(!JSON.stringify(request.body).includes('session-resp-tok-1'))
    assert.ok(!JSON.stringify(request.body).includes(BRIDGE_TOKEN))
  }
  assert.ok(String(upstream.requests[0]!.body.instructions).includes('studio_*'))
  assert.deepEqual(upstream.requests[0]!.body.tools, [
    {
      type: 'function',
      name: 'studio_read_file',
      description: CATALOG[0]!.description,
      parameters: CATALOG[0]!.inputSchema,
    },
    {
      type: 'function',
      name: 'studio_create_note',
      description: CATALOG[1]!.description,
      parameters: CATALOG[1]!.inputSchema,
    },
  ])
  const secondInput: any[] = upstream.requests[1]!.body.input
  assert.ok(
    secondInput.some(
      (entry) =>
        entry.type === 'function_call_output' &&
        entry.call_id === 'call_worker_resp' &&
        entry.output === 'WORKER_RESPONSES_TOOL_RESULT',
    ),
  )
  const projection = await getProjection(app, conversationId)
  const replyItem = projection.items.find(
    (item: any) =>
      item.sourceType === 'studio_reply' && item.payload?.generationId === receipt.generationId,
  )
  assert.equal(replyItem.body, 'WORKER_RESPONSES_FINAL')
  const stored = db
    .prepare('SELECT usage_json, error_json, provider_request_id FROM studio_generations WHERE id = ?')
    .get(receipt.generationId) as any
  assert.equal(stored.error_json, null)
  assert.equal(stored.provider_request_id, 'resp_worker_1')
  const usage = JSON.parse(stored.usage_json)
  assert.equal(usage.source, 'provider')
  assert.equal(usage.inputTokens, 12)
  assert.equal(usage.outputTokens, 5)
  assert.equal(usage.contextWindow, 16_384)
  assert.ok(!JSON.stringify(stored).includes('resp-tok-1'))
})
