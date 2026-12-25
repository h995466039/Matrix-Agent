import crossSpawn from 'cross-spawn'
import type { ChildProcess } from 'node:child_process'
import { sanitizeChildProcessEnv, terminateProcessTree } from '../process.js'
import { isValidStudioCredentialRef } from './provider-runtime.js'

/**
 * Controlled outbound MCP client for Studio external servers.
 *
 * Supported transports:
 * - stdio: spawns the configured command with shell:false and a sanitized
 *   child environment, then speaks newline-delimited JSON-RPC 2.0.
 * - http: POSTs JSON-RPC 2.0 to the configured HTTP(S) URL, accepts plain JSON
 *   or SSE responses, and reuses the Mcp-Session-Id returned by initialize.
 *
 * Error messages are fixed/sanitized strings and never include URLs with
 * credentials, HTTP response bodies, environment values or child stderr.
 */

export const MCP_PROTOCOL_VERSION = '2024-11-05'
export const MCP_CLIENT_INFO = { name: 'matrix-studio', version: '0.2.0' } as const

const DEFAULT_TIMEOUT_MS = 5_000
const DEFAULT_MAX_LINE_BYTES = 2 * 1024 * 1024
const DEFAULT_MAX_OUTPUT_BYTES = 8 * 1024 * 1024
const DEFAULT_MAX_RESPONSE_BYTES = 4 * 1024 * 1024
const MAX_TOOLS = 500
const MAX_TOOL_PAGES = 20
const MAX_TOOL_NAME_LENGTH = 128
const MAX_SESSION_ID_LENGTH = 512
const MAX_STDERR_BYTES = 64 * 1024
const MAX_RPC_MESSAGE_LENGTH = 4_000

const ENV_CREDENTIAL_RE = /^env:MATRIX_STUDIO_KEY_([A-Z0-9_]+)$/

export type McpClientErrorCode =
  | 'MCP_TIMEOUT'
  | 'MCP_ABORTED'
  | 'MCP_SPAWN_FAILED'
  | 'MCP_CONNECTION_CLOSED'
  | 'MCP_OUTPUT_TOO_LARGE'
  | 'MCP_HTTP_ERROR'
  | 'MCP_HTTP_REDIRECT'
  | 'MCP_INVALID_RESPONSE'
  | 'MCP_PROTOCOL_ERROR'
  | 'MCP_RPC_ERROR'
  | 'MCP_UNREACHABLE'
  | 'MCP_CREDENTIAL_MISSING'

export class McpClientError extends Error {
  readonly code: McpClientErrorCode
  /** True when the request may have reached the server and the outcome is unknown. */
  readonly ambiguous: boolean
  readonly status?: number
  readonly rpcCode?: number
  readonly rpcMessage?: string

  constructor(
    code: McpClientErrorCode,
    message: string,
    options: {
      ambiguous?: boolean
      status?: number
      rpcCode?: number
      rpcMessage?: string
    } = {},
  ) {
    super(message)
    this.name = 'McpClientError'
    this.code = code
    this.ambiguous = options.ambiguous === true
    if (options.status !== undefined) this.status = options.status
    if (options.rpcCode !== undefined) this.rpcCode = options.rpcCode
    if (options.rpcMessage !== undefined) this.rpcMessage = options.rpcMessage
  }
}

export type McpCredentialResolution =
  | { state: 'unneeded' }
  | { state: 'ready'; token: string; envName: string }
  | { state: 'missing'; reason: string }

/**
 * Resolve an MCP credential reference. Only the same env-based references
 * accepted by Studio provider credentials are usable; the referenced
 * MATRIX_STUDIO_KEY_<NAME> environment variable is read at call time.
 */
export function resolveMcpCredential(
  credentialRef: string | null | undefined,
): McpCredentialResolution {
  const ref = typeof credentialRef === 'string' ? credentialRef.trim() : ''
  if (!ref) return { state: 'unneeded' }
  if (!isValidStudioCredentialRef(ref)) {
    return { state: 'missing', reason: 'unsupported_credential_ref' }
  }
  const match = ENV_CREDENTIAL_RE.exec(ref)
  const name = match?.[1]
  if (!name) return { state: 'missing', reason: 'unsupported_credential_ref' }
  const envName = `MATRIX_STUDIO_KEY_${name}`
  const raw = process.env[envName]
  if (typeof raw !== 'string' || !raw.trim()) {
    return { state: 'missing', reason: 'credential_env_missing' }
  }
  const token = raw.trim()
  if (token.length > 4096 || /[\u0000-\u001f\u007f]/.test(token)) {
    return { state: 'missing', reason: 'credential_env_invalid' }
  }
  return { state: 'ready', token, envName }
}

export type McpTransportConfig =
  | {
      transport: 'stdio'
      command: string
      args?: string[]
    }
  | {
      transport: 'http'
      url: string
      token?: string | null
    }

export interface McpClientOptions {
  timeoutMs?: number
  maxLineBytes?: number
  maxOutputBytes?: number
  maxResponseBytes?: number
  signal?: AbortSignal
}

export interface McpToolDescriptor {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export interface McpToolCallResult {
  content: unknown
  structuredContent?: unknown
  isError: boolean
  raw: Record<string, unknown>
}

interface NormalizedOptions {
  timeoutMs: number
  maxLineBytes: number
  maxOutputBytes: number
  maxResponseBytes: number
  signal?: AbortSignal
}

interface McpConnection {
  request(method: string, params?: Record<string, unknown>): Promise<unknown>
  notify(method: string, params?: Record<string, unknown>): Promise<void>
  close(): Promise<void>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function positiveInt(value: number | undefined, fallback: number, min: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(min, Math.trunc(value))
}

function normalizeOptions(options: McpClientOptions): NormalizedOptions {
  return {
    timeoutMs: positiveInt(options.timeoutMs, DEFAULT_TIMEOUT_MS, 25),
    maxLineBytes: positiveInt(options.maxLineBytes, DEFAULT_MAX_LINE_BYTES, 64),
    maxOutputBytes: positiveInt(options.maxOutputBytes, DEFAULT_MAX_OUTPUT_BYTES, 128),
    maxResponseBytes: positiveInt(options.maxResponseBytes, DEFAULT_MAX_RESPONSE_BYTES, 128),
    ...(options.signal ? { signal: options.signal } : {}),
  }
}

function rpcErrorFromMessage(error: unknown): McpClientError {
  const record = isRecord(error) ? error : {}
  const rpcCode = typeof record.code === 'number' ? record.code : undefined
  const rawMessage = typeof record.message === 'string' ? record.message : ''
  const rpcMessage = rawMessage.slice(0, MAX_RPC_MESSAGE_LENGTH)
  return new McpClientError(
    'MCP_RPC_ERROR',
    `MCP server returned JSON-RPC error${rpcCode !== undefined ? ` ${rpcCode}` : ''}.`,
    {
      ambiguous: false,
      ...(rpcCode !== undefined ? { rpcCode } : {}),
      ...(rpcMessage ? { rpcMessage } : {}),
    },
  )
}

function idsEqual(left: unknown, right: unknown): boolean {
  if (typeof left === 'number' || typeof left === 'string') {
    return String(left) === String(right)
  }
  return false
}

function messageForId(payload: unknown, id: number | string): Record<string, unknown> | null {
  if (Array.isArray(payload)) {
    for (const entry of payload) {
      const match = messageForId(entry, id)
      if (match) return match
    }
    return null
  }
  if (!isRecord(payload)) return null
  if ('id' in payload && idsEqual(payload.id, id)) return payload
  return null
}

function resolveRpcMessage(message: Record<string, unknown>): unknown {
  if (isRecord(message.error)) {
    throw rpcErrorFromMessage(message.error)
  }
  if (Object.prototype.hasOwnProperty.call(message, 'result')) {
    return message.result
  }
  throw new McpClientError('MCP_INVALID_RESPONSE', 'MCP response was missing result and error.', {
    ambiguous: true,
  })
}

/* -------------------------------------------------------------------------- */
/* stdio transport                                                            */
/* -------------------------------------------------------------------------- */

interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (error: McpClientError) => void
  timer: NodeJS.Timeout
  method: string
}

class StdioMcpConnection implements McpConnection {
  private readonly child: ChildProcess
  private readonly options: NormalizedOptions
  private readonly pending = new Map<number, PendingRequest>()
  private readonly abortListener?: () => void
  private nextId = 1
  private buffer: Buffer = Buffer.alloc(0)
  private totalOutputBytes = 0
  private stderrBytes = 0
  private closed = false
  private closing = false
  private exited = false
  private failure: McpClientError | null = null
  private terminatePromise: Promise<void> | null = null

  constructor(command: string, args: string[], options: NormalizedOptions) {
    this.options = options
    const env = sanitizeChildProcessEnv(process.env)
    const child = crossSpawn(command, args, {
      env,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    })
    this.child = child
    if (options.signal) {
      this.abortListener = () => {
        this.fail(
          new McpClientError('MCP_ABORTED', 'MCP stdio operation was aborted.', {
            ambiguous: true,
          }),
          true,
        )
      }
      options.signal.addEventListener('abort', this.abortListener, { once: true })
    }
    child.stdin?.on('error', () => {
      // The pending request is rejected by the write callback or exit handler.
    })
    child.stdout?.on('data', (chunk: Buffer) => this.onStdout(chunk))
    child.stderr?.on('data', (chunk: Buffer) => {
      const remaining = MAX_STDERR_BYTES - this.stderrBytes
      if (remaining <= 0) return
      this.stderrBytes += Math.min(chunk.length, remaining)
    })
    child.once('error', (error: NodeJS.ErrnoException) => {
      const code = typeof error.code === 'string' ? error.code : 'spawn_error'
      this.fail(
        new McpClientError(
          'MCP_SPAWN_FAILED',
          `Failed to start MCP stdio server (${code}).`,
          { ambiguous: false },
        ),
        false,
      )
    })
    child.once('close', () => {
      this.exited = true
      if (!this.closing) {
        this.fail(
          new McpClientError(
            'MCP_CONNECTION_CLOSED',
            'MCP stdio server closed before responding.',
            { ambiguous: true },
          ),
          false,
        )
      }
    })
  }

  private fail(error: McpClientError, killProcess: boolean): void {
    if (this.failure) return
    this.failure = error
    this.closed = true
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()
    if (killProcess) void this.terminate()
  }

  private terminate(): Promise<void> {
    if (this.terminatePromise) return this.terminatePromise
    this.terminatePromise = (async () => {
      const child = this.child
      const pid = child.pid
      try {
        child.stdin?.end()
      } catch {
        // Ignore stdin already closed.
      }
      try {
        child.stdin?.destroy()
      } catch {
        // Ignore stdin destroy failures.
      }
      if (pid && !this.exited && child.exitCode === null && child.signalCode === null) {
        await terminateProcessTree(pid, {
          platform: process.platform,
          processGroup: process.platform !== 'win32',
          graceMs: 100,
        }).catch(() => undefined)
      }
      try {
        child.stdout?.destroy()
        child.stderr?.destroy()
      } catch {
        // Ignore stream destroy failures.
      }
    })()
    return this.terminatePromise
  }

  private sendRaw(payload: string): Promise<void> {
    if (this.failure) return Promise.reject(this.failure)
    if (this.closed || !this.child.stdin) {
      return Promise.reject(
        new McpClientError('MCP_CONNECTION_CLOSED', 'MCP stdio connection is closed.', {
          ambiguous: true,
        }),
      )
    }
    return new Promise<void>((resolve, reject) => {
      try {
        this.child.stdin?.write(payload, (error?: Error | null) => {
          if (error) {
            reject(
              this.failure ??
                new McpClientError('MCP_CONNECTION_CLOSED', 'Failed to write to MCP stdio server.', {
                  ambiguous: true,
                }),
            )
          } else {
            resolve()
          }
        })
      } catch {
        reject(
          new McpClientError('MCP_CONNECTION_CLOSED', 'Failed to write to MCP stdio server.', {
            ambiguous: true,
          }),
        )
      }
    })
  }

  request(method: string, params?: Record<string, unknown>): Promise<unknown> {
    if (this.failure) return Promise.reject(this.failure)
    const id = this.nextId++
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.fail(
          new McpClientError(
            'MCP_TIMEOUT',
            `MCP stdio request timed out after ${this.options.timeoutMs} ms.`,
            { ambiguous: true },
          ),
          true,
        )
      }, this.options.timeoutMs)
      timer.unref?.()
      this.pending.set(id, { resolve, reject, timer, method })
      const message: Record<string, unknown> = {
        jsonrpc: '2.0',
        id,
        method,
        ...(params !== undefined ? { params } : {}),
      }
      void this.sendRaw(`${JSON.stringify(message)}\n`).catch((error: McpClientError) => {
        const pending = this.pending.get(id)
        if (!pending) return
        this.pending.delete(id)
        clearTimeout(pending.timer)
        pending.reject(error)
      })
    })
  }

  async notify(method: string, params?: Record<string, unknown>): Promise<void> {
    if (this.failure) throw this.failure
    const message: Record<string, unknown> = {
      jsonrpc: '2.0',
      method,
      ...(params !== undefined ? { params } : {}),
    }
    await this.sendRaw(`${JSON.stringify(message)}\n`)
  }

  private onStdout(chunk: Buffer): void {
    if (this.closed) return
    this.totalOutputBytes += chunk.length
    if (this.totalOutputBytes > this.options.maxOutputBytes) {
      this.fail(
        new McpClientError('MCP_OUTPUT_TOO_LARGE', 'MCP stdio output exceeded the size limit.', {
          ambiguous: true,
        }),
        true,
      )
      return
    }
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk])
    let newline = this.buffer.indexOf(0x0a)
    while (newline !== -1) {
      let lineBuffer = this.buffer.subarray(0, newline)
      if (lineBuffer.length > this.options.maxLineBytes) {
        this.fail(
          new McpClientError('MCP_OUTPUT_TOO_LARGE', 'MCP stdio response line exceeded the size limit.', {
            ambiguous: true,
          }),
          true,
        )
        return
      }
      if (lineBuffer.length > 0 && lineBuffer[lineBuffer.length - 1] === 0x0d) {
        lineBuffer = lineBuffer.subarray(0, lineBuffer.length - 1)
      }
      this.buffer = this.buffer.subarray(newline + 1)
      this.handleLine(lineBuffer.toString('utf8'))
      if (this.closed) return
      newline = this.buffer.indexOf(0x0a)
    }
    if (this.buffer.length > this.options.maxLineBytes) {
      this.fail(
        new McpClientError('MCP_OUTPUT_TOO_LARGE', 'MCP stdio response line exceeded the size limit.', {
          ambiguous: true,
        }),
        true,
      )
    }
  }

  private handleLine(rawLine: string): void {
    const line = rawLine.trim()
    if (!line) return
    let parsed: unknown
    try {
      parsed = JSON.parse(line) as unknown
    } catch {
      // Non-JSON stdout lines are ignored like server logs.
      return
    }
    const messages = Array.isArray(parsed) ? parsed : [parsed]
    for (const message of messages) {
      if (!isRecord(message)) continue
      if ('id' in message && message.id !== null && message.id !== undefined) {
        const numericId =
          typeof message.id === 'number'
            ? message.id
            : typeof message.id === 'string' && /^\d+$/.test(message.id)
              ? Number(message.id)
              : null
        if (numericId !== null) {
          const pending = this.pending.get(numericId)
          if (pending) {
            this.pending.delete(numericId)
            clearTimeout(pending.timer)
            if (isRecord(message.error)) {
              pending.reject(rpcErrorFromMessage(message.error))
            } else if (Object.prototype.hasOwnProperty.call(message, 'result')) {
              pending.resolve(message.result)
            } else {
              pending.reject(
                new McpClientError('MCP_INVALID_RESPONSE', 'MCP response was missing result and error.', {
                  ambiguous: true,
                }),
              )
            }
            continue
          }
        }
        if (typeof message.method === 'string') {
          // Server-initiated request: respond with method-not-found so the server
          // is not left waiting, but never execute arbitrary callbacks.
          const payload = `${JSON.stringify({
            jsonrpc: '2.0',
            id: message.id,
            error: { code: -32601, message: 'Method not found' },
          })}\n`
          void this.sendRaw(payload).catch(() => undefined)
        }
      }
    }
  }

  async close(): Promise<void> {
    this.closing = true
    this.closed = true
    if (this.abortListener && this.options.signal) {
      this.options.signal.removeEventListener('abort', this.abortListener)
    }
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(
        new McpClientError('MCP_CONNECTION_CLOSED', 'MCP stdio connection was closed.', {
          ambiguous: true,
        }),
      )
    }
    this.pending.clear()
    await this.terminate()
  }
}

/* -------------------------------------------------------------------------- */
/* HTTP transport                                                             */
/* -------------------------------------------------------------------------- */

function parseSseDataPayloads(block: string): unknown[] {
  const dataLines: string[] = []
  for (const rawLine of block.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (line.startsWith(':')) continue
    if (!line.startsWith('data:')) continue
    dataLines.push(line.slice(5).replace(/^ /, ''))
  }
  if (dataLines.length === 0) return []
  const candidates = [dataLines.join('\n').trim(), ...dataLines.map((line) => line.trim())]
  const payloads: unknown[] = []
  for (const candidate of candidates) {
    if (!candidate || candidate === '[DONE]') continue
    try {
      payloads.push(JSON.parse(candidate) as unknown)
      break
    } catch {
      // Try the next representation (for example one JSON object per data line).
    }
  }
  return payloads
}

async function cancelResponseBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel()
  } catch {
    // Ignore body cancellation failures.
  }
}

async function readLimitedBody(response: Response, maxBytes: number): Promise<string> {
  const contentLengthRaw = response.headers.get('content-length')
  if (contentLengthRaw) {
    const length = Number(contentLengthRaw)
    if (Number.isFinite(length) && length > maxBytes) {
      await cancelResponseBody(response)
      throw new McpClientError('MCP_OUTPUT_TOO_LARGE', 'MCP HTTP response exceeded the size limit.', {
        ambiguous: true,
      })
    }
  }
  const reader = response.body?.getReader()
  if (!reader) return ''
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        try {
          await reader.cancel()
        } catch {
          // Ignore cancel failures.
        }
        throw new McpClientError('MCP_OUTPUT_TOO_LARGE', 'MCP HTTP response exceeded the size limit.', {
          ambiguous: true,
        })
      }
      chunks.push(value)
    }
  } finally {
    try {
      reader.releaseLock()
    } catch {
      // Ignore release failures.
    }
  }
  if (chunks.length === 0) return ''
  return new TextDecoder().decode(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))))
}

function extractFromPayload(
  payload: unknown,
  requestId: number | string,
): { found: boolean; value?: unknown; error?: McpClientError } {
  const message = messageForId(payload, requestId)
  if (!message) return { found: false }
  try {
    return { found: true, value: resolveRpcMessage(message) }
  } catch (error) {
    if (error instanceof McpClientError) return { found: true, error }
    throw error
  }
}

async function readSseResponse(
  response: Response,
  requestId: number | string,
  maxBytes: number,
): Promise<unknown> {
  const reader = response.body?.getReader()
  if (!reader) {
    throw new McpClientError('MCP_INVALID_RESPONSE', 'MCP SSE response had no body.', {
      ambiguous: true,
    })
  }
  const decoder = new TextDecoder()
  let buffer = ''
  let total = 0
  let matchedMessage: Record<string, unknown> | null = null
  const consumeEvents = (): void => {
    let index = buffer.indexOf('\n\n')
    while (index !== -1) {
      const block = buffer.slice(0, index)
      buffer = buffer.slice(index + 2)
      for (const payload of parseSseDataPayloads(block)) {
        const message = messageForId(payload, requestId)
        if (message) {
          matchedMessage = message
          return
        }
      }
      index = buffer.indexOf('\n\n')
    }
  }
  try {
    while (matchedMessage === null) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        try {
          await reader.cancel()
        } catch {
          // Ignore cancel failures.
        }
        throw new McpClientError('MCP_OUTPUT_TOO_LARGE', 'MCP SSE response exceeded the size limit.', {
          ambiguous: true,
        })
      }
      buffer = `${buffer}${decoder.decode(value, { stream: true })}`.replace(/\r\n/g, '\n')
      consumeEvents()
    }
    if (matchedMessage === null) {
      buffer = `${buffer}${decoder.decode()}`.replace(/\r\n/g, '\n')
      consumeEvents()
    }
    if (matchedMessage === null && buffer.trim()) {
      for (const payload of parseSseDataPayloads(buffer)) {
        const message = messageForId(payload, requestId)
        if (message) {
          matchedMessage = message
          break
        }
      }
    }
    if (matchedMessage === null) {
      throw new McpClientError('MCP_INVALID_RESPONSE', 'MCP SSE stream ended without a response.', {
        ambiguous: true,
      })
    }
    const message: Record<string, unknown> = matchedMessage
    try {
      await reader.cancel()
    } catch {
      // Ignore cancel failures.
    }
    return resolveRpcMessage(message)
  } finally {
    try {
      reader.releaseLock()
    } catch {
      // Ignore release failures.
    }
  }
}

class HttpMcpConnection implements McpConnection {
  private readonly url: string
  private readonly token: string | undefined
  private readonly options: NormalizedOptions
  private sessionId: string | null = null
  private protocolVersion = MCP_PROTOCOL_VERSION
  private initialized = false
  private nextId = 1

  constructor(url: string, token: string | undefined, options: NormalizedOptions) {
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      throw new McpClientError('MCP_UNREACHABLE', 'MCP HTTP URL is invalid.', { ambiguous: false })
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new McpClientError('MCP_UNREACHABLE', 'MCP HTTP URL must use http or https.', {
        ambiguous: false,
      })
    }
    if (parsed.username || parsed.password) {
      throw new McpClientError('MCP_UNREACHABLE', 'MCP HTTP URL must not embed credentials.', {
        ambiguous: false,
      })
    }
    this.url = parsed.toString()
    this.token = typeof token === 'string' && token.trim() ? token.trim() : undefined
    this.options = options
  }

  async request(method: string, params?: Record<string, unknown>): Promise<unknown> {
    const id = this.nextId++
    const payload = await this.post(
      {
        jsonrpc: '2.0',
        id,
        method,
        ...(params !== undefined ? { params } : {}),
      },
      id,
      true,
    )
    if (method === 'initialize') {
      this.initialized = true
      if (isRecord(payload) && typeof payload.protocolVersion === 'string' && payload.protocolVersion) {
        this.protocolVersion = payload.protocolVersion
      }
    }
    return payload
  }

  async notify(method: string, params?: Record<string, unknown>): Promise<void> {
    await this.post(
      {
        jsonrpc: '2.0',
        method,
        ...(params !== undefined ? { params } : {}),
      },
      null,
      false,
    )
  }

  private async post(
    message: Record<string, unknown>,
    requestId: number | null,
    expectResponse: boolean,
  ): Promise<unknown> {
    if (this.options.signal?.aborted) {
      throw new McpClientError('MCP_ABORTED', 'MCP HTTP operation was aborted.', {
        ambiguous: false,
      })
    }
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, this.options.timeoutMs)
    timer.unref?.()
    const onAbort = () => controller.abort()
    this.options.signal?.addEventListener('abort', onAbort, { once: true })
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      }
      if (this.token) headers.Authorization = `Bearer ${this.token}`
      if (this.sessionId) headers['Mcp-Session-Id'] = this.sessionId
      if (this.initialized) headers['MCP-Protocol-Version'] = this.protocolVersion
      const response = await fetch(this.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(message),
        redirect: 'manual',
        signal: controller.signal,
      })
      if (
        response.type === 'opaqueredirect' ||
        response.redirected ||
        (response.status >= 300 && response.status < 400)
      ) {
        await cancelResponseBody(response)
        throw new McpClientError('MCP_HTTP_REDIRECT', 'MCP HTTP server returned a redirect, which was rejected.', {
          ambiguous: false,
          status: response.status,
        })
      }
      const sessionHeader = response.headers.get('mcp-session-id')
      if (sessionHeader) {
        const trimmed = sessionHeader.trim()
        if (trimmed && trimmed.length <= MAX_SESSION_ID_LENGTH && !/[\u0000-\u001f\u007f]/.test(trimmed)) {
          this.sessionId = trimmed
        }
      }
      if (!response.ok) {
        await cancelResponseBody(response)
        throw new McpClientError(
          'MCP_HTTP_ERROR',
          `MCP HTTP request failed with status ${response.status}.`,
          { ambiguous: false, status: response.status },
        )
      }
      if (!expectResponse || requestId === null) {
        await cancelResponseBody(response)
        return null
      }
      const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
      if (contentType.includes('text/event-stream')) {
        return await readSseResponse(response, requestId, this.options.maxResponseBytes)
      }
      const text = await readLimitedBody(response, this.options.maxResponseBytes)
      let parsed: unknown
      let parsedOk = false
      try {
        parsed = JSON.parse(text) as unknown
        parsedOk = true
      } catch {
        parsedOk = false
      }
      if (!parsedOk) {
        const normalizedText = text.replace(/\r\n/g, '\n')
        const payloads: unknown[] = []
        for (const block of normalizedText.split('\n\n')) {
          for (const payload of parseSseDataPayloads(block)) payloads.push(payload)
        }
        if (payloads.length === 0) {
          for (const payload of parseSseDataPayloads(normalizedText)) payloads.push(payload)
        }
        for (const payload of payloads) {
          const extracted = extractFromPayload(payload, requestId)
          if (extracted.found) {
            if (extracted.error) throw extracted.error
            return extracted.value
          }
        }
        throw new McpClientError('MCP_INVALID_RESPONSE', 'MCP HTTP server returned invalid JSON.', {
          ambiguous: true,
        })
      }
      const extracted = extractFromPayload(parsed, requestId)
      if (!extracted.found) {
        throw new McpClientError('MCP_INVALID_RESPONSE', 'MCP HTTP response did not match the request.', {
          ambiguous: true,
        })
      }
      if (extracted.error) throw extracted.error
      return extracted.value
    } catch (error) {
      if (error instanceof McpClientError) throw error
      if (timedOut) {
        throw new McpClientError(
          'MCP_TIMEOUT',
          `MCP HTTP request timed out after ${this.options.timeoutMs} ms.`,
          { ambiguous: true },
        )
      }
      if (this.options.signal?.aborted) {
        throw new McpClientError('MCP_ABORTED', 'MCP HTTP operation was aborted.', {
          ambiguous: true,
        })
      }
      const causeCode =
        isRecord(error) && isRecord(error.cause) && typeof error.cause.code === 'string'
          ? error.cause.code
          : ''
      const definitiveUnreachable = causeCode === 'ECONNREFUSED' || causeCode === 'ENOTFOUND'
      throw new McpClientError(
        'MCP_UNREACHABLE',
        `Unable to reach MCP HTTP server${causeCode ? ` (${causeCode})` : ''}.`,
        { ambiguous: !definitiveUnreachable },
      )
    } finally {
      clearTimeout(timer)
      this.options.signal?.removeEventListener('abort', onAbort)
    }
  }

  async close(): Promise<void> {
    // HTTP sessions are stateless from this client's perspective; each
    // operation starts a fresh initialize handshake.
  }
}

/* -------------------------------------------------------------------------- */
/* Session / tool operations                                                  */
/* -------------------------------------------------------------------------- */

function openConnection(config: McpTransportConfig, options: NormalizedOptions): McpConnection {
  if (options.signal?.aborted) {
    throw new McpClientError('MCP_ABORTED', 'MCP operation was aborted.', { ambiguous: false })
  }
  if (config.transport === 'stdio') {
    const command = typeof config.command === 'string' ? config.command.trim() : ''
    if (!command) {
      throw new McpClientError('MCP_SPAWN_FAILED', 'MCP stdio command is empty.', {
        ambiguous: false,
      })
    }
    const args = Array.isArray(config.args)
      ? config.args.filter((value): value is string => typeof value === 'string')
      : []
    return new StdioMcpConnection(command, args, options)
  }
  return new HttpMcpConnection(config.url, config.token ?? undefined, options)
}

async function openSession(
  config: McpTransportConfig,
  options: McpClientOptions,
): Promise<McpConnection> {
  const normalized = normalizeOptions(options)
  const connection = openConnection(config, normalized)
  try {
    const result = await connection.request('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: MCP_CLIENT_INFO,
    })
    if (!isRecord(result)) {
      throw new McpClientError('MCP_PROTOCOL_ERROR', 'MCP initialize result was not an object.', {
        ambiguous: true,
      })
    }
    await connection.notify('notifications/initialized', {})
    return connection
  } catch (error) {
    await connection.close().catch(() => undefined)
    throw error
  }
}

function normalizeToolEntry(entry: unknown): McpToolDescriptor | null {
  if (!isRecord(entry)) return null
  const name = typeof entry.name === 'string' ? entry.name.trim() : ''
  if (!name || name.length > MAX_TOOL_NAME_LENGTH) return null
  const description = typeof entry.description === 'string' ? entry.description : ''
  const inputSchema = isRecord(entry.inputSchema)
    ? entry.inputSchema
    : { type: 'object', properties: {} }
  return { name, description, inputSchema }
}

export async function fetchMcpTools(
  config: McpTransportConfig,
  options: McpClientOptions = {},
): Promise<McpToolDescriptor[]> {
  const connection = await openSession(config, options)
  try {
    const tools: McpToolDescriptor[] = []
    const seen = new Set<string>()
    const seenCursors = new Set<string>()
    let cursor: string | undefined
    for (let page = 0; page < MAX_TOOL_PAGES; page += 1) {
      const result = await connection.request('tools/list', cursor ? { cursor } : {})
      if (!isRecord(result) || !Array.isArray(result.tools)) {
        throw new McpClientError('MCP_PROTOCOL_ERROR', 'MCP tools/list response was invalid.', {
          ambiguous: true,
        })
      }
      for (const entry of result.tools) {
        const normalized = normalizeToolEntry(entry)
        if (!normalized || seen.has(normalized.name)) continue
        seen.add(normalized.name)
        tools.push(normalized)
        if (tools.length >= MAX_TOOLS) return tools
      }
      const nextCursor = typeof result.nextCursor === 'string' ? result.nextCursor.trim() : ''
      if (!nextCursor) break
      if (seenCursors.has(nextCursor)) {
        throw new McpClientError('MCP_PROTOCOL_ERROR', 'MCP tools/list pagination cursor repeated.', {
          ambiguous: true,
        })
      }
      seenCursors.add(nextCursor)
      cursor = nextCursor
    }
    return tools
  } finally {
    await connection.close()
  }
}

export async function invokeMcpTool(
  config: McpTransportConfig,
  toolName: string,
  args: Record<string, unknown>,
  options: McpClientOptions = {},
): Promise<McpToolCallResult> {
  const connection = await openSession(config, options)
  try {
    const result = await connection.request('tools/call', {
      name: toolName,
      arguments: args,
    })
    if (!isRecord(result)) {
      throw new McpClientError('MCP_PROTOCOL_ERROR', 'MCP tools/call result was not an object.', {
        ambiguous: true,
      })
    }
    return {
      content: result.content,
      ...(Object.prototype.hasOwnProperty.call(result, 'structuredContent')
        ? { structuredContent: result.structuredContent }
        : {}),
      isError: result.isError === true,
      raw: result,
    }
  } finally {
    await connection.close()
  }
}
