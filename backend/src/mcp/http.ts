import { randomUUID } from 'node:crypto'
import type { ServerResponse } from 'node:http'
import type { FastifyInstance } from 'fastify'
import type { RelayMcpServer } from './server.js'
import { runWithAuthContext } from '../auth.js'

/**
 * MCP Streamable HTTP transport.
 *
 * POST /mcp accepts one JSON-RPC message or a batch and replies with JSON.
 * GET /mcp is an optional server-to-client SSE stream; RELAY has no
 * server-initiated MCP messages yet, so it only carries heartbeats. DELETE
 * closes a session for clients that ask for it.
 */
export async function registerMcpHttp(
  app: FastifyInstance,
  server: RelayMcpServer,
  options: { path?: string } = {},
): Promise<void> {
  const routePath = options.path ?? '/mcp'
  const eventStreams = new Set<ServerResponse>()
  // SSE streams never finish on their own; close them when the app shuts down
  // so a connected MCP client cannot keep the process alive.
  app.addHook('onClose', async () => {
    for (const raw of eventStreams) raw.end()
    eventStreams.clear()
  })

  app.post(routePath, async (request, reply) => {
    const auth = request.relayAuth ?? { role: 'operator' as const, token: '' }
    const result = await runWithAuthContext(auth, () => server.handleMessage(request.body))
    const existing = request.headers['mcp-session-id']
    const sessionId =
      typeof existing === 'string' && existing.trim() ? existing : randomUUID()
    reply.header('Mcp-Session-Id', sessionId)
    reply.header('Cache-Control', 'no-store')
    if (result === null) {
      return reply.code(202).send()
    }
    return reply.type('application/json; charset=utf-8').send(result)
  })

  app.get(routePath, (request, reply) => {
    reply.hijack()
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    reply.raw.write(': connected\n\n')
    eventStreams.add(reply.raw)
    const heartbeat = setInterval(() => {
      if (reply.raw.writableEnded || reply.raw.destroyed) return
      reply.raw.write(': ping\n\n')
    }, 25_000)
    heartbeat.unref?.()
    const cleanup = () => {
      clearInterval(heartbeat)
      eventStreams.delete(reply.raw)
    }
    request.raw.once('close', cleanup)
    reply.raw.once('close', cleanup)
    reply.raw.once('error', cleanup)
  })

  app.delete(routePath, async (_request, reply) => {
    reply.header('Cache-Control', 'no-store')
    return reply.code(200).send({ ok: true })
  })
}
