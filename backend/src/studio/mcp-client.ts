import { createHash } from 'node:crypto'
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
const MAX_RESOURCES = 200
const MAX_RESOURCE_PAGES = 20
const MAX_RESOURCE_URI_LENGTH = 2048
const MAX_RESOURCE_NAME_LENGTH = 128
const MAX_RESOURCE_DESCRIPTION_LENGTH = 2000
const MAX_RESOURCE_MIME_LENGTH = 128
const MAX_RESOURCE_CONTENTS = 20
const MAX_RESOURCE_TEXT_CHARS = 12_000
const MAX_RESOURCE_TOTAL_TEXT_CHARS = 32_000
const MAX_BLOB_PREVIEW_CHARS = 256
const MAX_PROMPTS = 200
const MAX_PROMPT_PAGES = 20
const MAX_PROMPT_NAME_LENGTH = 128
const MAX_PROMPT_ARGUMENTS = 20
const MAX_PROMPT_MESSAGES = 50
const MAX_PROMPT_CONTENT_PARTS = 20
const MAX_PROMPT_TEXT_CHARS = 4_000
const MAX_PROMPT_TOTAL_TEXT_CHARS = 24_000
const MAX_PROMPT_DESCRIPTION_CHARS = 2_000
const MAX_SESSION_ID_LENGTH = 512
const MAX_STDERR_BYTES = 64 * 1024
const MAX_RPC_MESSAGE_LENGTH = 4_000

export const MCP_SESSION_POOL_MAX = 8
export const MCP_SESSION_POOL_IDLE_TTL_MS = 60_000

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
  | 'MCP_METHOD_NOT_FOUND'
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
  /** Optional logical scope (for example the Studio MCP server id) used to invalidate pooled sessions. */
  poolScope?: string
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

export interface McpResourceDescriptor {
  uri: string
  name: string
  description: string
  mimeType?: string
}

export interface McpResourceListResult {
  resources: McpResourceDescriptor[]
  truncated: boolean
  protocolVersion: string
}

export interface McpResourceContent {
  uri: string
  mimeType?: string
  kind: 'text' | 'blob'
  text?: string
  blobPreview?: string
  blobBytes?: number
  truncated: boolean
}

export interface McpResourceReadResult {
  contents: McpResourceContent[]
  truncated: boolean
  protocolVersion: string
}

export interface McpPromptArgument {
  name: string
  description: string
  required: boolean
}

export interface McpPromptDescriptor {
  name: string
  description: string
  arguments: McpPromptArgument[]
}

export interface McpPromptListResult {
  prompts: McpPromptDescriptor[]
  truncated: boolean
  protocolVersion: string
}

export interface McpPromptContentPart {
  type: string
  text?: string
  uri?: string
  mimeType?: string
  truncated: boolean
  omitted?: boolean
}

export interface McpPromptMessage {
  role: string
  content: McpPromptContentPart[]
  truncated: boolean
}

export interface McpPromptGetResult {
  description: string
  messages: McpPromptMessage[]
  truncated: boolean
  protocolVersion: string
}

interface NormalizedOptions {
  timeoutMs: number
  maxLineBytes: number
  maxOutputBytes: number
  maxResponseBytes: number
  signal?: AbortSignal
  poolScope?: string
}

interface McpRequestOptions {
  timeoutMs: number
  signal?: AbortSignal
}

interface McpSessionHandle {
  request(method: string, params?: Record<string, unknown>): Promise<unknown>
  notify(method: string, params?: Record<string, unknown>): Promise<void>
  protocolVersion: string
}

interface McpConnection {
  request(
    method: string,
    params?: Record<string, unknown>,
    callOptions?: McpRequestOptions,
  ): Promise<unknown>
  notify(
    method: string,
    params?: Record<string, unknown>,
    callOptions?: McpRequestOptions,
  ): Promise<void>
  isAlive(): boolean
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
  const scope =
    typeof options.poolScope === 'string' && options.poolScope.trim()
      ? options.poolScope.trim().slice(0, 128)
      : undefined
  return {
    timeoutMs: positiveInt(options.timeoutMs, DEFAULT_TIMEOUT_MS, 25),
    maxLineBytes: positiveInt(options.maxLineBytes, DEFAULT_MAX_LINE_BYTES, 64),
    maxOutputBytes: positiveInt(options.maxOutputBytes, DEFAULT_MAX_OUTPUT_BYTES, 128),
    maxResponseBytes: positiveInt(options.maxResponseBytes, DEFAULT_MAX_RESPONSE_BYTES, 128),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(scope ? { poolScope: scope } : {}),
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

  isAlive(): boolean {
    return (
      !this.closed &&
      !this.failure &&
      !this.exited &&
      this.child.exitCode === null &&
      this.child.signalCode === null
    )
  }

  request(
    method: string,
    params?: Record<string, unknown>,
    callOptions?: McpRequestOptions,
  ): Promise<unknown> {
    if (this.failure) return Promise.reject(this.failure)
    if (callOptions?.signal?.aborted) {
      return Promise.reject(
        new McpClientError('MCP_ABORTED', 'MCP stdio operation was aborted.', {
          ambiguous: false,
        }),
      )
    }
    const id = this.nextId++
    const timeoutMs = callOptions?.timeoutMs ?? this.options.timeoutMs
    const signal = callOptions?.signal
    return new Promise<unknown>((resolve, reject) => {
      const onAbort = () => {
        this.fail(
          new McpClientError('MCP_ABORTED', 'MCP stdio operation was aborted.', {
            ambiguous: true,
          }),
          true,
        )
      }
      const timer = setTimeout(() => {
        this.fail(
          new McpClientError(
            'MCP_TIMEOUT',
            `MCP stdio request timed out after ${timeoutMs} ms.`,
            { ambiguous: true },
          ),
          true,
        )
      }, timeoutMs)
      timer.unref?.()
      signal?.addEventListener('abort', onAbort, { once: true })
      const finish = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
      }
      this.pending.set(id, {
        resolve: (value) => {
          finish()
          resolve(value)
        },
        reject: (error) => {
          finish()
          reject(error)
        },
        timer,
        method,
      })
      const message: Record<string, unknown> = {
        jsonrpc: '2.0',
        id,
        method,
        ...(params !== undefined ? { params } : {}),
      }
      void this.sendRaw(`${JSON.stringify(message)}\n`).catch((error: unknown) => {
        const pending = this.pending.get(id)
        if (!pending) return
        this.pending.delete(id)
        clearTimeout(pending.timer)
        pending.reject(
          error instanceof McpClientError
            ? error
            : new McpClientError('MCP_CONNECTION_CLOSED', 'Failed to write to MCP stdio server.', {
                ambiguous: true,
              }),
        )
        if (!this.failure) {
          this.fail(
            error instanceof McpClientError
              ? error
              : new McpClientError('MCP_CONNECTION_CLOSED', 'Failed to write to MCP stdio server.', {
                  ambiguous: true,
                }),
            true,
          )
        }
      })
    })
  }

  async notify(
    method: string,
    params?: Record<string, unknown>,
    callOptions?: McpRequestOptions,
  ): Promise<void> {
    if (this.failure) throw this.failure
    if (callOptions?.signal?.aborted) {
      throw new McpClientError('MCP_ABORTED', 'MCP stdio operation was aborted.', {
        ambiguous: false,
      })
    }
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
      return
    }
    // Bound only the partial line kept between chunks so a long-lived pooled
    // session does not accumulate output bytes across many responses.
    this.totalOutputBytes = this.buffer.length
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
  private closed = false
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

  async request(
    method: string,
    params?: Record<string, unknown>,
    callOptions?: McpRequestOptions,
  ): Promise<unknown> {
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
      callOptions,
    )
    if (method === 'initialize') {
      this.initialized = true
      if (isRecord(payload) && typeof payload.protocolVersion === 'string' && payload.protocolVersion) {
        this.protocolVersion = payload.protocolVersion
      }
    }
    return payload
  }

  async notify(
    method: string,
    params?: Record<string, unknown>,
    callOptions?: McpRequestOptions,
  ): Promise<void> {
    await this.post(
      {
        jsonrpc: '2.0',
        method,
        ...(params !== undefined ? { params } : {}),
      },
      null,
      false,
      callOptions,
    )
  }

  private async post(
    message: Record<string, unknown>,
    requestId: number | null,
    expectResponse: boolean,
    callOptions?: McpRequestOptions,
  ): Promise<unknown> {
    const signal = callOptions?.signal
    if (signal?.aborted) {
      throw new McpClientError('MCP_ABORTED', 'MCP HTTP operation was aborted.', {
        ambiguous: false,
      })
    }
    const timeoutMs = callOptions?.timeoutMs ?? this.options.timeoutMs
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeoutMs)
    timer.unref?.()
    const onAbort = () => controller.abort()
    signal?.addEventListener('abort', onAbort, { once: true })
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
          `MCP HTTP request timed out after ${timeoutMs} ms.`,
          { ambiguous: true },
        )
      }
      if (signal?.aborted) {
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
      signal?.removeEventListener('abort', onAbort)
    }
  }

  isAlive(): boolean {
    return !this.closed
  }

  async close(): Promise<void> {
    // HTTP sessions are stateless from this client's perspective; dropping the
    // connection object drops the cached Mcp-Session-Id without any extra I/O.
    this.closed = true
  }
}

/* -------------------------------------------------------------------------- */
/* Bounded session pool                                                       */
/* -------------------------------------------------------------------------- */

type PoolErrorStats = {
  hits: number
  misses: number
  reconnects: number
  evictions: number
  idleClosures: number
  closed: number
}

interface PoolEntry {
  key: string
  connection: McpConnection
  protocolVersion: string
  scopes: Set<string>
  lastUsedAt: number
  inFlight: number
  idleTimer: NodeJS.Timeout | null
  closing: boolean
  closePromise: Promise<void> | null
}

export interface McpSessionPoolStats extends PoolErrorStats {
  size: number
  pendingConnects: number
  maxSessions: number
  idleTtlMs: number
}

const poolLimits = {
  maxSessions: MCP_SESSION_POOL_MAX,
  idleTtlMs: MCP_SESSION_POOL_IDLE_TTL_MS,
}
const sessionPool = new Map<string, PoolEntry>()
const pendingConnects = new Map<string, Promise<PoolEntry>>()
const poolStats: PoolErrorStats = {
  hits: 0,
  misses: 0,
  reconnects: 0,
  evictions: 0,
  idleClosures: 0,
  closed: 0,
}
let poolEpoch = 0

function tokenFingerprint(token: string | undefined): string {
  const normalized = typeof token === 'string' && token.trim() ? token.trim() : ''
  if (!normalized) return 'none'
  return createHash('sha256').update(normalized).digest('hex')
}

function poolLimitsFingerprint(options: NormalizedOptions): string {
  return `${options.maxLineBytes}:${options.maxOutputBytes}:${options.maxResponseBytes}`
}

function buildSessionKey(config: McpTransportConfig, options: NormalizedOptions): string {
  if (config.transport === 'stdio') {
    const command = typeof config.command === 'string' ? config.command.trim() : ''
    const args = Array.isArray(config.args)
      ? config.args.filter((value): value is string => typeof value === 'string')
      : []
    return `stdio:${JSON.stringify([command, args])}:${poolLimitsFingerprint(options)}`
  }
  const url = typeof config.url === 'string' ? config.url.trim() : ''
  return `http:${JSON.stringify([url, tokenFingerprint(config.token ?? undefined)])}:${poolLimitsFingerprint(options)}`
}

function connectionOptions(options: NormalizedOptions): NormalizedOptions {
  return {
    timeoutMs: options.timeoutMs,
    maxLineBytes: options.maxLineBytes,
    maxOutputBytes: options.maxOutputBytes,
    maxResponseBytes: options.maxResponseBytes,
    ...(options.poolScope ? { poolScope: options.poolScope } : {}),
  }
}

function clearPoolIdleTimer(entry: PoolEntry): void {
  if (entry.idleTimer) {
    clearTimeout(entry.idleTimer)
    entry.idleTimer = null
  }
}

async function closePoolEntry(entry: PoolEntry): Promise<void> {
  clearPoolIdleTimer(entry)
  if (entry.closePromise) return entry.closePromise
  entry.closing = true
  entry.closePromise = (async () => {
    try {
      await entry.connection.close()
    } catch {
      // Closing is best-effort; the connection object is already unusable.
    }
    poolStats.closed += 1
  })()
  return entry.closePromise
}

function schedulePoolIdleClose(entry: PoolEntry): void {
  clearPoolIdleTimer(entry)
  if (entry.closing || entry.inFlight > 0) return
  const elapsed = Date.now() - entry.lastUsedAt
  const delay = Math.max(0, poolLimits.idleTtlMs - elapsed)
  entry.idleTimer = setTimeout(() => {
    entry.idleTimer = null
    void reapIdleEntry(entry)
  }, delay)
  entry.idleTimer.unref?.()
}

async function reapIdleEntry(entry: PoolEntry): Promise<void> {
  if (entry.closing || entry.inFlight > 0) return
  if (Date.now() - entry.lastUsedAt < poolLimits.idleTtlMs) {
    schedulePoolIdleClose(entry)
    return
  }
  if (sessionPool.get(entry.key) === entry) sessionPool.delete(entry.key)
  poolStats.idleClosures += 1
  await closePoolEntry(entry)
}

function findIdlePoolVictim(): PoolEntry | null {
  let victim: PoolEntry | null = null
  for (const entry of sessionPool.values()) {
    if (entry.closing || entry.inFlight > 0) continue
    if (!victim || entry.lastUsedAt < victim.lastUsedAt) victim = entry
  }
  return victim
}

function reservePoolCapacity(): boolean {
  while (sessionPool.size + pendingConnects.size >= poolLimits.maxSessions) {
    const victim = findIdlePoolVictim()
    if (!victim) return false
    sessionPool.delete(victim.key)
    poolStats.evictions += 1
    void closePoolEntry(victim)
  }
  return true
}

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

async function connectEntry(
  key: string,
  config: McpTransportConfig,
  normalized: NormalizedOptions,
): Promise<PoolEntry> {
  const connection = openConnection(config, connectionOptions(normalized))
  const callOptions: McpRequestOptions = {
    timeoutMs: normalized.timeoutMs,
    ...(normalized.signal ? { signal: normalized.signal } : {}),
  }
  try {
    const result = await connection.request(
      'initialize',
      {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: MCP_CLIENT_INFO,
      },
      callOptions,
    )
    if (!isRecord(result)) {
      throw new McpClientError('MCP_PROTOCOL_ERROR', 'MCP initialize result was not an object.', {
        ambiguous: true,
      })
    }
    const protocolVersion =
      typeof result.protocolVersion === 'string' && result.protocolVersion
        ? result.protocolVersion
        : MCP_PROTOCOL_VERSION
    await connection.notify('notifications/initialized', {}, callOptions)
    return {
      key,
      connection,
      protocolVersion,
      scopes: new Set<string>(),
      lastUsedAt: Date.now(),
      inFlight: 0,
      idleTimer: null,
      closing: false,
      closePromise: null,
    }
  } catch (error) {
    // Never pool a connection whose initialize handshake failed.
    await connection.close().catch(() => undefined)
    throw error
  }
}

interface AcquiredSession {
  entry: PoolEntry
  pooled: boolean
}

function trackPendingConnect(key: string, promise: Promise<PoolEntry>): Promise<PoolEntry> {
  const holder: { promise: Promise<PoolEntry> | null } = { promise: null }
  const tracked = promise.finally(() => {
    if (holder.promise && pendingConnects.get(key) === holder.promise) pendingConnects.delete(key)
  })
  holder.promise = tracked
  pendingConnects.set(key, tracked)
  return tracked
}

async function acquireSession(
  key: string,
  config: McpTransportConfig,
  normalized: NormalizedOptions,
): Promise<AcquiredSession> {
  const existing = sessionPool.get(key)
  if (existing) {
    const idleExpired =
      existing.inFlight === 0 && Date.now() - existing.lastUsedAt >= poolLimits.idleTtlMs
    if (!existing.closing && !idleExpired && existing.connection.isAlive()) {
      if (normalized.poolScope) existing.scopes.add(normalized.poolScope)
      poolStats.hits += 1
      return { entry: existing, pooled: true }
    }
    if (sessionPool.get(key) === existing) sessionPool.delete(key)
    if (idleExpired) poolStats.idleClosures += 1
    else poolStats.evictions += 1
    void closePoolEntry(existing)
  }
  const pending = pendingConnects.get(key)
  if (pending) {
    const entry = await pending
    if (normalized.poolScope) entry.scopes.add(normalized.poolScope)
    poolStats.hits += 1
    return { entry, pooled: true }
  }
  if (!reservePoolCapacity()) {
    // The pool is full of busy sessions; run this operation on an ephemeral
    // connection that is closed as soon as the operation settles.
    poolStats.misses += 1
    const entry = await connectEntry(key, config, normalized)
    if (normalized.poolScope) entry.scopes.add(normalized.poolScope)
    return { entry, pooled: false }
  }
  poolStats.misses += 1
  const epoch = poolEpoch
  const connectPromise = trackPendingConnect(
    key,
    (async () => {
      const entry = await connectEntry(key, config, normalized)
      if (epoch !== poolEpoch) {
        await closePoolEntry(entry)
        throw new McpClientError('MCP_ABORTED', 'MCP session pool was closed during connect.', {
          ambiguous: false,
        })
      }
      entry.lastUsedAt = Date.now()
      if (normalized.poolScope) {
        entry.scopes.add(normalized.poolScope)
        // A server's previous config/credential session is obsolete once a new
        // fingerprint for the same scope connects; close idle stale siblings.
        for (const [existingKey, existingEntry] of sessionPool) {
          if (existingKey === key || !existingEntry.scopes.has(normalized.poolScope)) continue
          if (existingEntry.inFlight > 0) continue
          sessionPool.delete(existingKey)
          poolStats.evictions += 1
          void closePoolEntry(existingEntry)
        }
      }
      sessionPool.set(key, entry)
      return entry
    })(),
  )
  const entry = await connectPromise
  return { entry, pooled: true }
}

function isReconnectableError(error: unknown): boolean {
  if (!(error instanceof McpClientError)) return false
  if (error.code === 'MCP_CONNECTION_CLOSED') return true
  return error.code === 'MCP_HTTP_ERROR' && error.status === 404
}

function shouldDiscardSession(error: unknown): boolean {
  if (!(error instanceof McpClientError)) return false
  if (error.code === 'MCP_RPC_ERROR' || error.code === 'MCP_METHOD_NOT_FOUND') return false
  if (error.code === 'MCP_HTTP_ERROR') return error.status === 404
  return true
}

async function runWithMcpSession<T>(
  config: McpTransportConfig,
  options: McpClientOptions,
  operation: (session: McpSessionHandle) => Promise<T>,
): Promise<T> {
  const normalized = normalizeOptions(options)
  if (normalized.signal?.aborted) {
    throw new McpClientError('MCP_ABORTED', 'MCP operation was aborted.', { ambiguous: false })
  }
  const key = buildSessionKey(config, normalized)
  const requestOptions: McpRequestOptions = {
    timeoutMs: normalized.timeoutMs,
    ...(normalized.signal ? { signal: normalized.signal } : {}),
  }
  let attempt = 0
  for (;;) {
    const acquired = await acquireSession(key, config, normalized)
    const entry = acquired.entry
    entry.inFlight += 1
    entry.lastUsedAt = Date.now()
    clearPoolIdleTimer(entry)
    const session: McpSessionHandle = {
      protocolVersion: entry.protocolVersion,
      request: (method, params) => entry.connection.request(method, params, requestOptions),
      notify: (method, params) => entry.connection.notify(method, params, requestOptions),
    }
    let succeeded = false
    let result: T | undefined
    let failure: unknown
    try {
      result = await operation(session)
      succeeded = true
    } catch (error) {
      failure = error
    }
    entry.inFlight = Math.max(0, entry.inFlight - 1)
    const alive = entry.connection.isAlive()
    const reconnectable =
      !succeeded &&
      attempt === 0 &&
      !normalized.signal?.aborted &&
      isReconnectableError(failure)
    const discard = !alive || (!succeeded && shouldDiscardSession(failure))
    if (acquired.pooled) {
      if (discard || reconnectable) {
        if (sessionPool.get(key) === entry) sessionPool.delete(key)
        if (reconnectable) poolStats.reconnects += 1
        else poolStats.evictions += 1
        await closePoolEntry(entry)
      } else if (sessionPool.get(key) === entry) {
        entry.lastUsedAt = Date.now()
        schedulePoolIdleClose(entry)
      }
    } else {
      await closePoolEntry(entry)
    }
    if (succeeded) return result as T
    if (reconnectable) {
      attempt += 1
      continue
    }
    throw failure
  }
}

export function getMcpSessionPoolStats(): McpSessionPoolStats {
  return {
    size: sessionPool.size,
    pendingConnects: pendingConnects.size,
    maxSessions: poolLimits.maxSessions,
    idleTtlMs: poolLimits.idleTtlMs,
    ...poolStats,
  }
}

/** Test/cleanup helper: closes every pooled session and invalidates in-flight connect handshakes. */
export async function closeMcpSessionPool(): Promise<void> {
  poolEpoch += 1
  const entries = Array.from(sessionPool.values())
  sessionPool.clear()
  const pending = Array.from(pendingConnects.values())
  pendingConnects.clear()
  await Promise.all(entries.map((entry) => closePoolEntry(entry)))
  await Promise.all(
    pending.map(async (promise) => {
      try {
        const entry = await promise
        await closePoolEntry(entry)
      } catch {
        // A failed connect closes its own connection.
      }
    }),
  )
}

/** Test helper: adjust pool bounds/TTL. Production uses the defaults above. */
export function configureMcpSessionPoolForTests(config: {
  maxSessions?: number
  idleTtlMs?: number
}): void {
  if (typeof config.maxSessions === 'number' && Number.isFinite(config.maxSessions)) {
    poolLimits.maxSessions = Math.min(Math.max(Math.trunc(config.maxSessions), 1), 64)
  }
  if (typeof config.idleTtlMs === 'number' && Number.isFinite(config.idleTtlMs)) {
    poolLimits.idleTtlMs = Math.min(Math.max(Math.trunc(config.idleTtlMs), 10), 600_000)
  }
  for (const entry of sessionPool.values()) {
    if (entry.inFlight === 0) schedulePoolIdleClose(entry)
  }
}

/** Test/cleanup helper: close all sessions, restore default limits and zero counters. */
export async function resetMcpSessionPoolForTests(): Promise<void> {
  await closeMcpSessionPool()
  poolLimits.maxSessions = MCP_SESSION_POOL_MAX
  poolLimits.idleTtlMs = MCP_SESSION_POOL_IDLE_TTL_MS
  poolStats.hits = 0
  poolStats.misses = 0
  poolStats.reconnects = 0
  poolStats.evictions = 0
  poolStats.idleClosures = 0
  poolStats.closed = 0
}

/** Closes pooled sessions associated with a logical scope (for example a Studio MCP server id). */
export async function invalidateMcpSessions(scope: string): Promise<void> {
  const normalized = typeof scope === 'string' ? scope.trim().slice(0, 128) : ''
  if (!normalized) return
  const victims: PoolEntry[] = []
  for (const [key, entry] of sessionPool) {
    if (entry.scopes.has(normalized)) {
      sessionPool.delete(key)
      victims.push(entry)
    }
  }
  for (const entry of victims) poolStats.evictions += 1
  await Promise.all(victims.map((entry) => closePoolEntry(entry)))
}

/* -------------------------------------------------------------------------- */
/* Session / tool operations                                                  */
/* -------------------------------------------------------------------------- */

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
  return runWithMcpSession(config, options, async (session) => {
    const tools: McpToolDescriptor[] = []
    const seen = new Set<string>()
    const seenCursors = new Set<string>()
    let cursor: string | undefined
    for (let page = 0; page < MAX_TOOL_PAGES; page += 1) {
      const result = await session.request('tools/list', cursor ? { cursor } : {})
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
  })
}

export async function invokeMcpTool(
  config: McpTransportConfig,
  toolName: string,
  args: Record<string, unknown>,
  options: McpClientOptions = {},
): Promise<McpToolCallResult> {
  return runWithMcpSession(config, options, async (session) => {
    const result = await session.request('tools/call', {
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
  })
}

/* -------------------------------------------------------------------------- */
/* Resources and prompts                                                      */
/* -------------------------------------------------------------------------- */

function boundedText(value: string, maxChars: number): { text: string; truncated: boolean } {
  if (value.length <= maxChars) return { text: value, truncated: false }
  return { text: value.slice(0, maxChars), truncated: true }
}

function base64DecodedBytes(value: string): number {
  const cleaned = value.replace(/\s+/g, '')
  if (!cleaned) return 0
  const padding = cleaned.endsWith('==') ? 2 : cleaned.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor((cleaned.length * 3) / 4) - padding)
}

async function requestCapabilityMethod(
  session: McpSessionHandle,
  method: string,
  params: Record<string, unknown>,
): Promise<unknown> {
  try {
    return await session.request(method, params)
  } catch (error) {
    if (error instanceof McpClientError && error.code === 'MCP_RPC_ERROR' && error.rpcCode === -32601) {
      throw new McpClientError('MCP_METHOD_NOT_FOUND', `MCP server does not support ${method}.`, {
        ambiguous: false,
        rpcCode: -32601,
      })
    }
    throw error
  }
}

function normalizeResourceEntry(entry: unknown): McpResourceDescriptor | null {
  if (!isRecord(entry)) return null
  const uri = typeof entry.uri === 'string' ? entry.uri.trim() : ''
  if (!uri || uri.length > MAX_RESOURCE_URI_LENGTH || /[\u0000-\u001f\u007f]/.test(uri)) return null
  const rawName = typeof entry.name === 'string' ? entry.name.trim() : ''
  const name = (rawName || uri).slice(0, MAX_RESOURCE_NAME_LENGTH)
  const description =
    typeof entry.description === 'string'
      ? entry.description.slice(0, MAX_RESOURCE_DESCRIPTION_LENGTH)
      : ''
  const rawMime = typeof entry.mimeType === 'string' ? entry.mimeType.trim() : ''
  const mimeType = rawMime ? rawMime.slice(0, MAX_RESOURCE_MIME_LENGTH) : undefined
  return { uri, name, description, ...(mimeType ? { mimeType } : {}) }
}

function normalizePromptArgument(entry: unknown): McpPromptArgument | null {
  if (!isRecord(entry)) return null
  const name = typeof entry.name === 'string' ? entry.name.trim() : ''
  if (!name || name.length > MAX_PROMPT_NAME_LENGTH) return null
  const description =
    typeof entry.description === 'string' ? entry.description.slice(0, MAX_PROMPT_DESCRIPTION_CHARS) : ''
  return { name, description, required: entry.required === true }
}

function normalizePromptEntry(entry: unknown): McpPromptDescriptor | null {
  if (!isRecord(entry)) return null
  const name = typeof entry.name === 'string' ? entry.name.trim() : ''
  if (!name || name.length > MAX_PROMPT_NAME_LENGTH) return null
  const description =
    typeof entry.description === 'string'
      ? entry.description.slice(0, MAX_PROMPT_DESCRIPTION_CHARS)
      : ''
  const promptArguments: McpPromptArgument[] = []
  const seen = new Set<string>()
  if (Array.isArray(entry.arguments)) {
    for (const raw of entry.arguments) {
      if (promptArguments.length >= MAX_PROMPT_ARGUMENTS) break
      const normalized = normalizePromptArgument(raw)
      if (!normalized || seen.has(normalized.name)) continue
      seen.add(normalized.name)
      promptArguments.push(normalized)
    }
  }
  return { name, description, arguments: promptArguments }
}

interface TextBudget {
  remaining: number
}

function boundedBudgetText(
  value: string,
  maxChars: number,
  budget: TextBudget,
): { text: string; truncated: boolean } {
  const allowance = Math.max(0, Math.min(maxChars, budget.remaining))
  const bounded = boundedText(value, allowance)
  budget.remaining = Math.max(0, budget.remaining - bounded.text.length)
  return {
    text: bounded.text,
    truncated: bounded.truncated || (value.length > 0 && allowance === 0),
  }
}

function normalizePromptContentPart(
  entry: unknown,
  budget: TextBudget,
): McpPromptContentPart | null {
  if (typeof entry === 'string') {
    const bounded = boundedBudgetText(entry, MAX_PROMPT_TEXT_CHARS, budget)
    return { type: 'text', text: bounded.text, truncated: bounded.truncated }
  }
  if (!isRecord(entry)) return null
  const rawType =
    typeof entry.type === 'string' && entry.type.trim() ? entry.type.trim().slice(0, 32) : 'unknown'
  const rawMime = typeof entry.mimeType === 'string' ? entry.mimeType.trim() : ''
  const mimeType = rawMime ? rawMime.slice(0, MAX_RESOURCE_MIME_LENGTH) : undefined
  if (rawType === 'text' && typeof entry.text === 'string') {
    const bounded = boundedBudgetText(entry.text, MAX_PROMPT_TEXT_CHARS, budget)
    return {
      type: 'text',
      ...(mimeType ? { mimeType } : {}),
      text: bounded.text,
      truncated: bounded.truncated,
    }
  }
  if (rawType === 'resource' && isRecord(entry.resource)) {
    const resource = entry.resource
    const uri =
      typeof resource.uri === 'string'
        ? resource.uri.trim().slice(0, MAX_RESOURCE_URI_LENGTH)
        : ''
    const rawResMime = typeof resource.mimeType === 'string' ? resource.mimeType.trim() : ''
    const resMime = rawResMime
      ? rawResMime.slice(0, MAX_RESOURCE_MIME_LENGTH)
      : mimeType
    if (typeof resource.text === 'string') {
      const bounded = boundedBudgetText(resource.text, MAX_PROMPT_TEXT_CHARS, budget)
      return {
        type: 'resource',
        ...(uri ? { uri } : {}),
        ...(resMime ? { mimeType: resMime } : {}),
        text: bounded.text,
        truncated: bounded.truncated,
      }
    }
    return {
      type: 'resource',
      ...(uri ? { uri } : {}),
      ...(resMime ? { mimeType: resMime } : {}),
      truncated: false,
      omitted: true,
    }
  }
  if (rawType === 'resource_link') {
    const uri =
      typeof entry.uri === 'string' ? entry.uri.trim().slice(0, MAX_RESOURCE_URI_LENGTH) : ''
    return {
      type: 'resource_link',
      ...(uri ? { uri } : {}),
      ...(mimeType ? { mimeType } : {}),
      truncated: false,
    }
  }
  if (typeof entry.text === 'string') {
    const bounded = boundedBudgetText(entry.text, MAX_PROMPT_TEXT_CHARS, budget)
    return {
      type: rawType,
      ...(mimeType ? { mimeType } : {}),
      text: bounded.text,
      truncated: bounded.truncated,
    }
  }
  const uri =
    typeof entry.uri === 'string' ? entry.uri.trim().slice(0, MAX_RESOURCE_URI_LENGTH) : ''
  return {
    type: rawType,
    ...(uri ? { uri } : {}),
    ...(mimeType ? { mimeType } : {}),
    truncated: false,
    omitted: true,
  }
}

function normalizePromptContent(
  content: unknown,
  budget: TextBudget,
): {
  parts: McpPromptContentPart[]
  truncated: boolean
} {
  const entries =
    Array.isArray(content) ? content : content === undefined || content === null ? [] : [content]
  const parts: McpPromptContentPart[] = []
  let truncated = false
  for (const entry of entries) {
    if (parts.length >= MAX_PROMPT_CONTENT_PARTS) {
      truncated = true
      break
    }
    const normalized = normalizePromptContentPart(entry, budget)
    if (normalized) parts.push(normalized)
  }
  return { parts, truncated }
}

export async function listMcpResources(
  config: McpTransportConfig,
  options: McpClientOptions = {},
): Promise<McpResourceListResult> {
  return runWithMcpSession(config, options, async (session) => {
    const resources: McpResourceDescriptor[] = []
    const seen = new Set<string>()
    const seenCursors = new Set<string>()
    let cursor: string | undefined
    let truncated = false
    for (let page = 1; page <= MAX_RESOURCE_PAGES; page += 1) {
      const result = await requestCapabilityMethod(
        session,
        'resources/list',
        cursor ? { cursor } : {},
      )
      if (!isRecord(result) || !Array.isArray(result.resources)) {
        throw new McpClientError('MCP_PROTOCOL_ERROR', 'MCP resources/list response was invalid.', {
          ambiguous: true,
        })
      }
      let full = false
      for (const entry of result.resources) {
        const normalized = normalizeResourceEntry(entry)
        if (!normalized || seen.has(normalized.uri)) continue
        if (resources.length >= MAX_RESOURCES) {
          truncated = true
          full = true
          break
        }
        seen.add(normalized.uri)
        resources.push(normalized)
      }
      if (full) break
      const nextCursor =
        typeof result.nextCursor === 'string' ? result.nextCursor.trim().slice(0, 512) : ''
      if (!nextCursor) break
      if (page >= MAX_RESOURCE_PAGES) {
        truncated = true
        break
      }
      if (seenCursors.has(nextCursor)) {
        throw new McpClientError(
          'MCP_PROTOCOL_ERROR',
          'MCP resources/list pagination cursor repeated.',
          { ambiguous: true },
        )
      }
      seenCursors.add(nextCursor)
      cursor = nextCursor
    }
    return { resources, truncated, protocolVersion: session.protocolVersion }
  })
}

export async function readMcpResource(
  config: McpTransportConfig,
  uri: string,
  options: McpClientOptions = {},
): Promise<McpResourceReadResult> {
  return runWithMcpSession(config, options, async (session) => {
    const result = await requestCapabilityMethod(session, 'resources/read', { uri })
    if (!isRecord(result) || !Array.isArray(result.contents)) {
      throw new McpClientError('MCP_PROTOCOL_ERROR', 'MCP resources/read response was invalid.', {
        ambiguous: true,
      })
    }
    let truncated = result.contents.length > MAX_RESOURCE_CONTENTS
    const contents: McpResourceContent[] = []
    const budget: TextBudget = { remaining: MAX_RESOURCE_TOTAL_TEXT_CHARS }
    for (const raw of result.contents.slice(0, MAX_RESOURCE_CONTENTS)) {
      if (!isRecord(raw)) continue
      if (budget.remaining <= 0) {
        truncated = true
        break
      }
      const entryUri =
        typeof raw.uri === 'string' && raw.uri.trim()
          ? raw.uri.trim().slice(0, MAX_RESOURCE_URI_LENGTH)
          : uri
      const rawMime = typeof raw.mimeType === 'string' ? raw.mimeType.trim() : ''
      const mimeType = rawMime ? rawMime.slice(0, MAX_RESOURCE_MIME_LENGTH) : undefined
      if (typeof raw.text === 'string') {
        const bounded = boundedBudgetText(raw.text, MAX_RESOURCE_TEXT_CHARS, budget)
        if (bounded.truncated) truncated = true
        contents.push({
          uri: entryUri,
          ...(mimeType ? { mimeType } : {}),
          kind: 'text',
          text: bounded.text,
          truncated: bounded.truncated,
        })
        continue
      }
      if (typeof raw.blob === 'string') {
        const bounded = boundedBudgetText(raw.blob, MAX_BLOB_PREVIEW_CHARS, budget)
        if (bounded.truncated) truncated = true
        contents.push({
          uri: entryUri,
          ...(mimeType ? { mimeType } : {}),
          kind: 'blob',
          blobPreview: bounded.text,
          blobBytes: base64DecodedBytes(raw.blob),
          truncated: bounded.truncated,
        })
      }
    }
    return { contents, truncated, protocolVersion: session.protocolVersion }
  })
}

export async function listMcpPrompts(
  config: McpTransportConfig,
  options: McpClientOptions = {},
): Promise<McpPromptListResult> {
  return runWithMcpSession(config, options, async (session) => {
    const prompts: McpPromptDescriptor[] = []
    const seen = new Set<string>()
    const seenCursors = new Set<string>()
    let cursor: string | undefined
    let truncated = false
    for (let page = 1; page <= MAX_PROMPT_PAGES; page += 1) {
      const result = await requestCapabilityMethod(
        session,
        'prompts/list',
        cursor ? { cursor } : {},
      )
      if (!isRecord(result) || !Array.isArray(result.prompts)) {
        throw new McpClientError('MCP_PROTOCOL_ERROR', 'MCP prompts/list response was invalid.', {
          ambiguous: true,
        })
      }
      let full = false
      for (const entry of result.prompts) {
        const normalized = normalizePromptEntry(entry)
        if (!normalized || seen.has(normalized.name)) continue
        if (prompts.length >= MAX_PROMPTS) {
          truncated = true
          full = true
          break
        }
        seen.add(normalized.name)
        prompts.push(normalized)
      }
      if (full) break
      const nextCursor =
        typeof result.nextCursor === 'string' ? result.nextCursor.trim().slice(0, 512) : ''
      if (!nextCursor) break
      if (page >= MAX_PROMPT_PAGES) {
        truncated = true
        break
      }
      if (seenCursors.has(nextCursor)) {
        throw new McpClientError(
          'MCP_PROTOCOL_ERROR',
          'MCP prompts/list pagination cursor repeated.',
          { ambiguous: true },
        )
      }
      seenCursors.add(nextCursor)
      cursor = nextCursor
    }
    return { prompts, truncated, protocolVersion: session.protocolVersion }
  })
}

export async function getMcpPrompt(
  config: McpTransportConfig,
  name: string,
  args: Record<string, string> = {},
  options: McpClientOptions = {},
): Promise<McpPromptGetResult> {
  return runWithMcpSession(config, options, async (session) => {
    const result = await requestCapabilityMethod(session, 'prompts/get', {
      name,
      arguments: args,
    })
    if (!isRecord(result) || !Array.isArray(result.messages)) {
      throw new McpClientError('MCP_PROTOCOL_ERROR', 'MCP prompts/get response was invalid.', {
        ambiguous: true,
      })
    }
    const description =
      typeof result.description === 'string'
        ? result.description.slice(0, MAX_PROMPT_DESCRIPTION_CHARS)
        : ''
    let truncated = result.messages.length > MAX_PROMPT_MESSAGES
    const messages: McpPromptMessage[] = []
    const budget: TextBudget = { remaining: MAX_PROMPT_TOTAL_TEXT_CHARS }
    for (const raw of result.messages.slice(0, MAX_PROMPT_MESSAGES)) {
      if (!isRecord(raw)) continue
      const rawRole = typeof raw.role === 'string' ? raw.role.trim() : ''
      const role = (rawRole || 'unknown').slice(0, 32)
      const normalized = normalizePromptContent(raw.content, budget)
      if (normalized.truncated) truncated = true
      messages.push({ role, content: normalized.parts, truncated: normalized.truncated })
    }
    return { description, messages, truncated, protocolVersion: session.protocolVersion }
  })
}
