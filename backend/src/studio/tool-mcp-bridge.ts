import * as readline from 'node:readline'

/**
 * Matrix Studio session-tool MCP stdio bridge.
 *
 * This file is intentionally standalone: it imports only Node built-ins and
 * can be launched directly by node (including the TypeScript source on modern
 * Node versions). It speaks newline-delimited JSON-RPC 2.0 on stdin/stdout and
 * forwards tool listing/calls to the loopback gateway encoded in
 * MATRIX_STUDIO_TOOL_ENDPOINT. The endpoint contains an ephemeral token, so it
 * is never printed to stdout/stderr or included in error messages.
 */

interface JsonRecord {
  [key: string]: unknown
}

const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
  '2025-11-25',
])
const DEFAULT_PROTOCOL_VERSION = '2025-06-18'
const ENDPOINT = (process.env.MATRIX_STUDIO_TOOL_ENDPOINT ?? '').trim().replace(/\/+$/, '')
const inflight = new Set<AbortController>()
let shuttingDown = false
let rl: readline.Interface | undefined

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function writeMessage(message: JsonRecord): void {
  if (shuttingDown) return
  try {
    process.stdout.write(`${JSON.stringify(message)}\n`)
  } catch {
    // stdout closed; nothing more can be delivered.
  }
}

function sendResult(id: unknown, result: unknown): void {
  if (id === undefined) return
  writeMessage({ jsonrpc: '2.0', id, result })
}

function sendError(id: unknown, code: number, message: string): void {
  if (id === undefined) return
  writeMessage({ jsonrpc: '2.0', id, error: { code, message } })
}

type GatewayFetchResult =
  | { ok: true; data: unknown }
  | { ok: false; status: number | null; reason: 'network' | 'http' | 'invalid' }

async function fetchGateway(
  pathName: string,
  init: { method: 'GET' | 'POST'; body?: string },
): Promise<GatewayFetchResult> {
  if (!ENDPOINT || shuttingDown) {
    return { ok: false, status: null, reason: 'network' }
  }
  const controller = new AbortController()
  inflight.add(controller)
  try {
    const headers: Record<string, string> = { Accept: 'application/json' }
    if (init.body !== undefined) headers['Content-Type'] = 'application/json'
    const response = await fetch(`${ENDPOINT}${pathName}`, {
      method: init.method,
      headers,
      ...(init.body !== undefined ? { body: init.body } : {}),
      redirect: 'error',
      signal: controller.signal,
    })
    if (!response.ok) {
      try {
        await response.body?.cancel()
      } catch {
        // Ignore body discard failures.
      }
      return { ok: false, status: response.status, reason: 'http' }
    }
    let data: unknown
    try {
      data = (await response.json()) as unknown
    } catch {
      return { ok: false, status: response.status, reason: 'invalid' }
    }
    return { ok: true, data }
  } catch {
    return { ok: false, status: null, reason: 'network' }
  } finally {
    inflight.delete(controller)
  }
}

function transportMessage(result: GatewayFetchResult, subject: string): string {
  if (!result.ok && result.reason === 'http' && result.status !== null) {
    return `${subject} failed (HTTP ${result.status}).`
  }
  return `${subject} failed.`
}

async function handleListTools(id: unknown): Promise<void> {
  if (!ENDPOINT) {
    sendError(id, -32000, 'Studio tool list unavailable.')
    return
  }
  const fetched = await fetchGateway('/tools', { method: 'GET' })
  if (shuttingDown) return
  if (!fetched.ok) {
    sendError(id, -32000, transportMessage(fetched, 'Studio tool list'))
    return
  }
  if (!isRecord(fetched.data) || !Array.isArray(fetched.data.tools)) {
    sendError(id, -32000, 'Studio tool list response is invalid.')
    return
  }
  const tools: JsonRecord[] = []
  for (const entry of fetched.data.tools) {
    if (!isRecord(entry) || typeof entry.name !== 'string' || !entry.name.trim()) continue
    const inputSchema = isRecord(entry.inputSchema)
      ? entry.inputSchema
      : { type: 'object', properties: {} }
    tools.push({
      name: entry.name,
      title: typeof entry.title === 'string' && entry.title ? entry.title : entry.name,
      description: typeof entry.description === 'string' ? entry.description : '',
      inputSchema,
    })
  }
  sendResult(id, { tools })
}

async function handleCallTool(id: unknown, params: unknown): Promise<void> {
  if (!isRecord(params) || typeof params.name !== 'string' || !params.name.trim()) {
    sendError(id, -32602, 'Invalid params: tool name is required.')
    return
  }
  let args: JsonRecord = {}
  if (params.arguments !== undefined && params.arguments !== null) {
    if (!isRecord(params.arguments)) {
      sendError(id, -32602, 'Invalid params: arguments must be an object.')
      return
    }
    args = params.arguments
  }
  if (!ENDPOINT || shuttingDown) {
    sendError(id, -32000, 'Studio tool call failed.')
    return
  }
  const fetched = await fetchGateway('/call', {
    method: 'POST',
    body: JSON.stringify({ name: params.name, arguments: args }),
  })
  if (shuttingDown) return
  if (!fetched.ok) {
    sendError(id, -32000, transportMessage(fetched, 'Studio tool call'))
    return
  }
  if (!isRecord(fetched.data)) {
    sendError(id, -32000, 'Studio tool call response is invalid.')
    return
  }
  // The gateway already returns the MCP result shape; pass it through as-is.
  sendResult(id, fetched.data)
}

async function handleMessage(rawLine: string): Promise<void> {
  const line = rawLine.trim()
  if (!line) return
  let parsed: unknown
  try {
    parsed = JSON.parse(line) as unknown
  } catch {
    writeMessage({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: 'Parse error' },
    })
    return
  }
  if (!isRecord(parsed)) {
    writeMessage({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'Invalid Request' },
    })
    return
  }
  const hasId = Object.prototype.hasOwnProperty.call(parsed, 'id')
  const id = hasId ? parsed.id : undefined
  const method = typeof parsed.method === 'string' ? parsed.method : ''
  if (!method) {
    // Client responses to server-initiated requests (none are sent today) are
    // ignored; malformed requests receive Invalid Request.
    if (hasId && !('result' in parsed) && !('error' in parsed)) {
      sendError(id, -32600, 'Invalid Request')
    }
    return
  }
  if (method.startsWith('notifications/')) return
  if (method === 'initialize') {
    const params = isRecord(parsed.params) ? parsed.params : {}
    const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : ''
    const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested)
      ? requested
      : DEFAULT_PROTOCOL_VERSION
    sendResult(id, {
      protocolVersion,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'matrix-studio-session-tools', version: '1.0.0' },
      instructions:
        'Matrix Studio session tools bridge. Use studio_* tools to inspect and operate on the current Studio conversation; report tool approval and failure results honestly.',
    })
    return
  }
  if (method === 'ping') {
    sendResult(id, {})
    return
  }
  if (method === 'tools/list') {
    await handleListTools(id)
    return
  }
  if (method === 'tools/call') {
    await handleCallTool(id, parsed.params)
    return
  }
  if (!hasId) return
  sendError(id, -32601, 'Method not found')
}

function shutdownNow(): void {
  if (shuttingDown) return
  shuttingDown = true
  for (const controller of inflight) {
    try {
      controller.abort()
    } catch {
      // Ignore abort errors from already-settled requests.
    }
  }
  inflight.clear()
  try {
    rl?.close()
  } catch {
    // Ignore readline close errors during shutdown.
  }
  process.exitCode = 0
  // Normal exit happens as soon as aborted transports settle; force an exit if
  // an implementation-specific handle lingers.
  const fallback = setTimeout(() => process.exit(0), 250)
  fallback.unref?.()
}

process.stdout.on('error', () => {
  process.exit(0)
})

rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  if (shuttingDown) return
  void handleMessage(line).catch(() => {})
})
rl.on('close', () => {
  shutdownNow()
})
process.on('SIGTERM', () => shutdownNow())
process.on('SIGINT', () => shutdownNow())
