#!/usr/bin/env node
import readline from 'node:readline'

/**
 * Stdio bridge for MCP clients that cannot speak Streamable HTTP.
 *
 * It forwards newline-delimited JSON-RPC to a running RELAY server and writes
 * responses back to stdout. All diagnostics go to stderr so the MCP channel
 * stays clean.
 *
 * Environment:
 *   RELAY_URL          http://127.0.0.1:4080
 *   RELAY_PORT         fallback port when RELAY_URL is unset
 *   RELAY_AUTH_TOKEN   optional bearer token
 *   RELAY_MCP_URL      full MCP endpoint override
 */
const baseUrl = (process.env.RELAY_URL ?? `http://127.0.0.1:${process.env.RELAY_PORT ?? '4080'}`).replace(
  /\/+$/,
  '',
)
const endpoint = process.env.RELAY_MCP_URL ?? `${baseUrl}/mcp`
const authToken = process.env.RELAY_AUTH_TOKEN ?? ''
let sessionId = ''

function writeMessage(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`)
}

function errorResponse(id: string | number | null, code: number, message: string, data?: unknown) {
  return {
    jsonrpc: '2.0',
    id,
    error: { code, message, ...(data === undefined ? {} : { data }) },
  }
}

function extractId(value: unknown): string | number | null {
  if (typeof value !== 'object' || value === null) return null
  const id = (value as { id?: unknown }).id
  return typeof id === 'string' || typeof id === 'number' ? id : null
}

function parseSse(text: string): unknown[] {
  const messages: unknown[] = []
  for (const block of text.split(/\r?\n\r?\n/)) {
    const data = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart())
      .join('\n')
    if (!data) continue
    try {
      messages.push(JSON.parse(data))
    } catch {
      // Ignore non-JSON keepalive payloads.
    }
  }
  return messages
}

async function forward(payload: unknown): Promise<unknown | null> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  }
  if (authToken) headers.authorization = `Bearer ${authToken}`
  if (sessionId) headers['mcp-session-id'] = sessionId

  const response = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  })
  const nextSession = response.headers.get('mcp-session-id')
  if (nextSession) sessionId = nextSession
  if (response.status === 202 || response.status === 204) return null

  const contentType = response.headers.get('content-type') ?? ''
  if (!response.ok && !contentType.includes('json') && !contentType.includes('event-stream')) {
    throw new Error(`RELAY MCP HTTP ${response.status}: ${await response.text()}`)
  }
  if (contentType.includes('text/event-stream')) {
    const messages = parseSse(await response.text())
    return messages.length === 1 ? messages[0] : messages
  }
  return response.json()
}

async function handleLine(line: string): Promise<void> {
  if (!line.trim()) return
  let payload: unknown
  try {
    payload = JSON.parse(line)
  } catch (error) {
    writeMessage(errorResponse(null, -32700, `Parse error: ${(error as Error).message}`))
    return
  }
  try {
    const result = await forward(payload)
    if (result === null) return
    if (Array.isArray(result)) {
      for (const message of result) writeMessage(message)
    } else {
      writeMessage(result)
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (Array.isArray(payload)) {
      for (const item of payload) writeMessage(errorResponse(extractId(item), -32603, message))
    } else {
      writeMessage(errorResponse(extractId(payload), -32603, message))
    }
  }
}

let queue: Promise<void> = Promise.resolve()
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  queue = queue.then(() => handleLine(line)).catch((error) => {
    process.stderr.write(`relay-mcp: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
  })
})
rl.on('close', () => {
  void queue.finally(() => process.exit(0))
})
process.on('SIGINT', () => process.exit(0))
process.on('SIGTERM', () => process.exit(0))
process.stderr.write(`relay-mcp: forwarding stdio to ${endpoint}\n`)
