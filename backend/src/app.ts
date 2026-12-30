import fs from 'node:fs'
import path from 'node:path'
import Fastify, { type FastifyInstance } from 'fastify'
import cors from '@fastify/cors'
import fastifyStatic from '@fastify/static'
import { loadEnvironment, type RuntimeEnvironment } from './env.js'
import { RelayDatabase } from './db.js'
import { ConfigService } from './config-service.js'
import { EventBus } from './events.js'
import { AdapterRegistry } from './adapters.js'
import { ProbeService } from './probe-service.js'
import { WorktreeManager } from './git.js'
import { ArtifactService } from './artifact-service.js'
import { RunManager } from './run-manager.js'
import { CollaborationService } from './collaboration-service.js'
import { startConversationSync } from './conversation/sync.js'
import { startCoordinatorRuntime } from './coordinator-runtime/runtime.js'
import { startSpaceSession } from './coordinator-runtime/space.js'
import { CoordinatorService } from './coordinator.js'
import { AgentService } from './agent-service.js'
import { SpaceService } from './space-service.js'
import {
  ApprovalService,
  IdempotencyStore,
  MissionService,
  ProjectService,
} from './services.js'
import { registerRoutes, type RelayServices } from './routes/index.js'
import { RelayMcpServer } from './mcp/server.js'
import { registerMcpHttp } from './mcp/http.js'
import { ApiError, sendError } from './errors.js'
import {
  agentScopeDeniedMessage,
  authorizeAgentRequest,
  resolveAuthRole,
  type RelayAuthContext,
} from './auth.js'
import { HarnessHandshake } from './harnesses/probe.js'
import { WorkConversationService } from './work-conversation/service.js'
import { StudioService } from './studio/service.js'
import { StudioEventStore } from './studio/events.js'
import { SystemOneService } from './system-one/service.js'
import { AgentRuntimeService } from './studio/agent-runtime.js'
import { AgentSessionRuntime } from './studio/agent-session.js'
import { WorkspaceFleetService } from './studio/workspace-fleet.js'
import { CollabService } from './studio/collab.js'
import { StudioBrowserService } from './studio/browser-service.js'
import { isKnownSessionToken } from './studio/agent-token.js'

export interface RelayAppInstance {
  app: FastifyInstance
  env: RuntimeEnvironment
  services: RelayServices
  close: () => Promise<void>
}

export async function createRelayApp(
  overrides: Partial<RuntimeEnvironment> & { env?: NodeJS.ProcessEnv; logger?: boolean } = {},
): Promise<RelayAppInstance> {
  const env = loadEnvironment(overrides)
  fs.mkdirSync(env.dataDir, { recursive: true })
  fs.mkdirSync(env.worktreesRoot, { recursive: true })
  fs.mkdirSync(env.artifactsDir, { recursive: true })
  fs.mkdirSync(env.logsDir, { recursive: true })
  fs.mkdirSync(env.tempDir, { recursive: true })

  const app = Fastify({
    logger:
      overrides.logger === false
        ? false
        : {
            level: env.logLevel,
          },
    bodyLimit: env.requestBodyLimitBytes,
  })

  app.addContentTypeParser('multipart/form-data', { parseAs: 'buffer' }, (_request, body, done) => {
    done(null, body)
  })

  await app.register(cors, {
    origin: (origin, callback) => {
      if (!origin) return callback(null, true)
      return callback(null, env.allowedOrigins.includes(origin))
    },
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  })

  let authDb: RelayDatabase | null = null
  app.addHook('onRequest', async (request, reply) => {
    const pathname = request.url.split('?')[0] ?? request.url
    const isAgentControl =
      pathname === '/api/v1/studio/agent-control' ||
      pathname.startsWith('/api/v1/studio/agent-control/')
    const authorization = request.headers.authorization
    const headerToken =
      typeof authorization === 'string' && authorization.toLowerCase().startsWith('bearer ')
        ? authorization.slice(7).trim()
        : typeof request.headers['x-relay-token'] === 'string'
          ? request.headers['x-relay-token'].trim()
          : ''

    if (!env.authToken) {
      // Session control tokens are never operator credentials, even in the
      // default local no-auth mode.
      if (isAgentControl) {
        request.relayAuth = { role: 'agent', token: headerToken }
        return
      }
      if (headerToken && authDb && isKnownSessionToken(authDb, headerToken)) {
        request.relayAuth = { role: 'agent', token: headerToken }
        return reply.code(403).type('application/json; charset=utf-8').send({
          ok: false,
          error: {
            code: 'FORBIDDEN',
            message: '会话控制令牌不能调用操作员管理接口。',
            messageEn: 'Session control tokens cannot call operator management APIs.',
          },
          serverTime: new Date().toISOString(),
        })
      }
      request.relayAuth = { role: 'operator', token: '' }
      return
    }
    // The MCP endpoint is a first-class control surface, not a static asset.
    // Protect it with the same bearer token as the REST API.
    if (!request.url.startsWith('/api/') && !request.url.startsWith('/mcp')) return
    if (request.method === 'OPTIONS') return
    if (request.url.startsWith('/api/v1/health')) return
    // The local MCP stdio bridge authenticates with an ephemeral, per-generation
    // session token in the path (validated by the session tool gateway). It never
    // receives the operator token and cannot reach any other API route.
    const bridgePathname = pathname
    if (
      (request.method === 'GET' || request.method === 'POST') &&
      /^\/api\/v1\/studio\/tool-bridge\/[A-Za-z0-9_-]{16,}\/(tools|call)$/.test(bridgePathname)
    ) {
      request.relayAuth = { role: 'agent', token: '' }
      return
    }
    if (isAgentControl) {
      // Agent-control routes validate the per-session token themselves and
      // always reject operator/agent-HMAC tokens instead of falling back.
      request.relayAuth = { role: 'agent', token: headerToken }
      return
    }
    let queryToken = ''
    try {
      queryToken = new URL(request.url, 'http://relay.local').searchParams.get('token') ?? ''
    } catch {
      queryToken = ''
    }
    const resolvedToken =
      headerToken && resolveAuthRole(headerToken, env.authToken)
        ? headerToken
        : queryToken && resolveAuthRole(queryToken, env.authToken)
          ? queryToken
          : ''
    const role = resolvedToken ? resolveAuthRole(resolvedToken, env.authToken) : null
    if (!role) {
      const candidate = headerToken || queryToken
      if (candidate && authDb && isKnownSessionToken(authDb, candidate)) {
        return reply.code(403).type('application/json; charset=utf-8').send({
          ok: false,
          error: {
            code: 'FORBIDDEN',
            message: '会话控制令牌不能调用操作员管理接口。',
            messageEn: 'Session control tokens cannot call operator management APIs.',
          },
          serverTime: new Date().toISOString(),
        })
      }
      return reply.code(401).type('application/json; charset=utf-8').send({
        ok: false,
        error: {
          code: 'UNAUTHORIZED',
          message: '缺少或无效的 Bearer Token（unauthorized）。',
          messageEn: 'Missing or invalid bearer token (unauthorized).',
        },
        serverTime: new Date().toISOString(),
      })
    }
    const auth: RelayAuthContext = { role, token: resolvedToken }
    request.relayAuth = auth
    if (role === 'agent' && request.url.startsWith('/api/')) {
      const decision = authorizeAgentRequest(request.method, pathname)
      if (!decision.allowed) {
        return reply.code(403).type('application/json; charset=utf-8').send({
          ok: false,
          error: {
            code: 'FORBIDDEN',
            message: `受限的 Agent Token 不能执行 ${request.method} ${pathname}。审批、授权、配置写入与维护接口仅允许本地操作员 Token。`,
            messageEn: agentScopeDeniedMessage(`${request.method} ${pathname}`),
          },
          serverTime: new Date().toISOString(),
        })
      }
    }
  })

  if (fs.existsSync(env.webDir)) {
    await app.register(fastifyStatic, {
      root: env.webDir,
      index: ['index.html'],
      // Keep a wildcard route instead of snapshotting the files that existed at
      // boot: `npm run build` may replace hashed assets while the server is
      // still running, and those new filenames must be served without a restart.
      wildcard: true,
      setHeaders: (reply, filePath) => {
        if (filePath.endsWith('index.html')) {
          reply.header('Cache-Control', 'no-cache')
        } else if (filePath.includes(`${path.sep}assets${path.sep}`)) {
          reply.header('Cache-Control', 'public, max-age=31536000, immutable')
        }
      },
    })
  }

  const db = new RelayDatabase(env.databasePath)
  authDb = db
  const config = new ConfigService(db, env)
  config.initialize()

  const pruneOperationalData = () => {
    const now = Date.now()
    const sseCutoff = new Date(now - 7 * 24 * 60 * 60 * 1000).toISOString()
    const tickerCutoff = new Date(now - 30 * 24 * 60 * 60 * 1000).toISOString()
    const idempotencyCutoff = new Date(now - 7 * 24 * 60 * 60 * 1000).toISOString()
    const studioCutoff = new Date(now - env.studioRetentionDays * 24 * 60 * 60 * 1000).toISOString()
    db.prepare('DELETE FROM sse_events WHERE created_at < ?').run(sseCutoff)
    db.prepare('DELETE FROM ticker_events WHERE time < ?').run(tickerCutoff)
    db.prepare('DELETE FROM idempotency_keys WHERE created_at < ?').run(idempotencyCutoff)
    // v31 unified events and finished agent transcripts share the configurable
    // retention window (default 7 days). Active sessions keep their history.
    db.prepare('DELETE FROM studio_events WHERE created_at < ?').run(studioCutoff)
    const terminalSessionClause =
      "session_id IN (SELECT id FROM studio_agent_sessions WHERE state IN ('exited','failed','stopped','unknown'))"
    db.prepare(`DELETE FROM studio_agent_session_events WHERE created_at < ? AND ${terminalSessionClause}`).run(
      studioCutoff,
    )
    db.prepare(`DELETE FROM studio_agent_messages WHERE created_at < ? AND ${terminalSessionClause}`).run(
      studioCutoff,
    )
    db.prepare(
      `DELETE FROM studio_agent_session_tokens
       WHERE created_at < ? AND (revoked_at IS NOT NULL OR (expires_at IS NOT NULL AND expires_at < ?))`,
    ).run(studioCutoff, new Date(now).toISOString())
  }
  try {
    pruneOperationalData()
  } catch (error) {
    app.log.warn({ err: error }, 'Operational data pruning failed at startup')
  }
  const maintenanceTimer = setInterval(() => {
    try {
      pruneOperationalData()
    } catch (error) {
      app.log.warn({ err: error }, 'Operational data pruning failed')
    }
  }, 6 * 60 * 60 * 1000)
  maintenanceTimer.unref?.()

  const events = new EventBus(db)
  const adapters = new AdapterRegistry(env)
  const probes = new ProbeService(db, env, config, events, adapters)
  const workspace = new WorktreeManager(env.worktreesRoot, env.allowedWorktreeRoots)
  const artifacts = new ArtifactService(db, events, env)
  const managerLogger = {
    info: (obj: unknown, message?: string) => app.log.info(obj, message),
    warn: (obj: unknown, message?: string) => app.log.warn(obj, message),
    error: (obj: unknown, message?: string) => app.log.error(obj, message),
  }
  const runs = new RunManager(
    db,
    env,
    config,
    events,
    workspace,
    artifacts,
    adapters,
    probes,
    managerLogger,
  )
  const projects = new ProjectService(db, env, config, events, runs)
  const missions = new MissionService(db, events, runs)
  const spaces = new SpaceService(db, events, missions, env)
  const approvals = new ApprovalService(db, events, runs, missions, projects)
  const agents = new AgentService(db, events)
  const idempotency = new IdempotencyStore(db)
  const coordinator = new CoordinatorService(
    db,
    env,
    config,
    events,
    artifacts,
    adapters,
    runs,
    managerLogger,
  )
  const collaboration = new CollaborationService(
    db,
    env,
    config,
    events,
    artifacts,
    runs,
    missions,
    approvals,
    workspace,
    coordinator,
    managerLogger,
  )
  const harnessHandshake = new HarnessHandshake(env, config, db)
  const studioEvents = new StudioEventStore(db)
  const systemOne = new SystemOneService(db, env, studioEvents, overrides.env ?? process.env)
  const conversations = new WorkConversationService({
    systemOne,
    db,
    env,
    config,
    events,
    workspace,
    handshake: harnessHandshake,
    runs,
    approvals,
    logger: managerLogger,
  })
  const studio = new StudioService({
    db,
    events,
    config,
    conversations,
    logger: managerLogger,
    dataDir: env.dataDir,
  })
  const studioWorkspaces = new WorkspaceFleetService({ db, env, events: studioEvents })
  const studioAgentRuntime = new AgentRuntimeService({ db, env, events: studioEvents })
  const studioAgentSessions = new AgentSessionRuntime({
    db,
    env,
    events: studioEvents,
    runtime: studioAgentRuntime,
    workspaces: studioWorkspaces,
    logger: managerLogger,
  })
  const studioCollab = new CollabService({
    db,
    env,
    events: studioEvents,
    sessions: studioAgentSessions,
    advisor: systemOne.collab,
  })
  const studioBrowser = new StudioBrowserService({ db, env, events: studioEvents })
  coordinator.setDependencySync((missionId) =>
    collaboration.syncMissionDependencies(missionId),
  )
  runs.setCollaborationHooks({
    onPrepareTurn: ({ run, worktree }) => collaboration.prepareTurn({ run, worktree }),
    onBeforeAccept: (run) => collaboration.beforeAccept(run),
    onRunAccepted: (run) => collaboration.afterAccept(run),
    onRunFinalized: (run) => collaboration.afterRunFinalized(run),
    onRunWaiting: (run) => coordinator.reviewRun(run.id),
  })

  runs.recoverStaleRuns()
  probes.start()
  void collaboration.reconcileMissions().catch((error) => {
    app.log.warn({ err: error }, 'Task-level reconciliation failed at startup')
  })
  // Queued runs from a previous process are kicked only after recoverStaleRuns
  // has cleared dead writer locks. Pending-dependency turns stay parked.
  runs.notifyCapacityReleased()

  const services: RelayServices = {
    db,
    env,
    config,
    events,
    probes,
    artifacts,
    runs,
    projects,
    missions,
    spaces,
    approvals,
    agents,
    idempotency,
    collaboration,
    coordinator,
    conversations,
    studio,
    systemOne,
    studioEvents,
    studioAgentRuntime,
    studioAgentSessions,
    studioWorkspaces,
    studioCollab,
    studioBrowser,
    startedAtMs: Date.now(),
  }
  conversations.start()
  studio.start()
  studioAgentSessions.start()
  studioEvents.prune(7)

  // Once a legacy Mission is explicitly claimed by a V5 conversation it has a
  // single owner. Legacy write endpoints reject changes instead of writing a
  // second source of truth; legacy reads and deep links remain available.
  app.addHook('onRequest', async (request, reply) => {
    const method = request.method.toUpperCase()
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return
    const pathname = (request.url.split('?')[0] ?? '').replace(/\/+$/, '')
    let missionId: string | undefined
    const missionMatch = /^\/api\/v1\/missions\/([^/]+)(?:\/|$)/.exec(pathname)
    const commandMatch = /^\/api\/v1\/conversations\/([^/]+)\/commands$/.exec(pathname)
    if (missionMatch) {
      try { missionId = decodeURIComponent(missionMatch[1]!) } catch { missionId = missionMatch[1] }
    } else if (commandMatch) {
      try { missionId = decodeURIComponent(commandMatch[1]!) } catch { missionId = commandMatch[1] }
    } else {
      const runMatch = /^\/api\/v1\/runs\/([^/]+)(?:\/|$)/.exec(pathname)
      if (runMatch) {
        let runId = runMatch[1]!
        try { runId = decodeURIComponent(runId) } catch { /* keep raw */ }
        const row = db
          .prepare(
            `SELECT link.work_conversation_id FROM runs run
             JOIN mission_links link ON link.mission_id = run.mission_id AND link.owner = 'v5'
             WHERE run.id = ?`,
          )
          .get(runId) as { work_conversation_id: string } | undefined
        if (row) {
          return sendError(
            reply,
            new ApiError(
              409,
              'INVALID_STATE_TRANSITION',
              `该旧任务的写接口已冻结，请通过会话 ${row.work_conversation_id} 操作。`,
              `Legacy mission writes are frozen after claim; use conversation ${row.work_conversation_id}.`,
              { runId, conversationId: row.work_conversation_id },
            ),
          )
        }
        return
      }
    }
    if (!missionId) return
    const link = db
      .prepare("SELECT work_conversation_id FROM mission_links WHERE mission_id = ? AND owner = 'v5'")
      .get(missionId) as { work_conversation_id: string } | undefined
    if (!link) return
    return sendError(
      reply,
      new ApiError(
        409,
        'INVALID_STATE_TRANSITION',
        `该旧任务已由会话 ${link.work_conversation_id} 接手，旧写接口已冻结。`,
        `This legacy mission is owned by conversation ${link.work_conversation_id}; legacy writes are frozen.`,
        { missionId, conversationId: link.work_conversation_id },
      ),
    )
  })

  // Studio conversations must use the Studio protocol for speech and
  // dispatch-changing writes. Legacy reads remain available.
  app.addHook('onRequest', async (request, reply) => {
    const method = request.method.toUpperCase()
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return
    const pathname = request.url.split('?')[0] ?? request.url
    const conversationWrite = /^\/api\/v1\/conversations\/([^/]+)\/inputs$/.exec(pathname)
    if (conversationWrite) {
      let conversationId = conversationWrite[1]!
      try {
        conversationId = decodeURIComponent(conversationId)
      } catch {
        // keep raw
      }
      try {
        studio.assertLegacyWriteAllowed(conversationId, 'POST inputs')
      } catch (error) {
        if (error instanceof ApiError) return sendError(reply, error)
        throw error
      }
    }
  })

  app.addHook('preHandler', async (request, reply) => {
    if (request.method.toUpperCase() !== 'POST') return
    const pathname = request.url.split('?')[0] ?? request.url
    const actionMatch = /^\/api\/v1\/conversations\/([^/]+)\/actions$/.exec(pathname)
    if (!actionMatch) return
    let conversationId = actionMatch[1]!
    try {
      conversationId = decodeURIComponent(conversationId)
    } catch {
      // keep raw
    }
    const body = request.body && typeof request.body === 'object' ? (request.body as Record<string, unknown>) : {}
    if (typeof body.action !== 'string') return
    try {
      studio.assertStudioActionAllowed(conversationId, body.action)
    } catch (error) {
      if (error instanceof ApiError) return sendError(reply, error)
      throw error
    }
  })

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ApiError) {
      return sendError(reply, error)
    }
    const fastifyError = error as { code?: string; statusCode?: number; message?: string }
    if (
      request.url.startsWith('/mcp') &&
      (fastifyError.code === 'FST_ERR_CTP_INVALID_JSON_BODY' ||
        fastifyError.code === 'FST_ERR_CTP_EMPTY_JSON_BODY')
    ) {
      // MCP JSON-RPC clients expect a JSON-RPC error envelope, not the REST
      // envelope, when the request body cannot be parsed.
      return reply
        .code(400)
        .type('application/json; charset=utf-8')
        .send({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error: invalid JSON body.' },
        })
    }
    if (fastifyError.code === 'FST_ERR_CTP_BODY_TOO_LARGE' || fastifyError.statusCode === 413) {
      if (request.url.startsWith('/mcp')) {
        return reply
          .code(413)
          .type('application/json; charset=utf-8')
          .send({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32600, message: 'Request body exceeds the MCP body limit.' },
          })
      }
      return sendError(
        reply,
        new ApiError(
          413,
          'REQUEST_TOO_LARGE',
          '请求体超过允许大小限制。',
          'Request payload exceeds the maximum allowed size.',
        ),
      )
    }
    if (
      fastifyError.code === 'FST_ERR_CTP_INVALID_JSON_BODY' ||
      fastifyError.code === 'FST_ERR_CTP_EMPTY_JSON_BODY' ||
      fastifyError.statusCode === 400
    ) {
      return sendError(
        reply,
        new ApiError(
          400,
          'VALIDATION_ERROR',
          '请求 JSON 格式无效。',
          fastifyError.message || 'Invalid JSON request payload.',
        ),
      )
    }
    app.log.error({ err: error }, 'Unhandled request error')
    return sendError(
      reply,
      new ApiError(
        500,
        'INTERNAL_ERROR',
        '控制平面内部错误。',
        'Internal control-plane error.',
      ),
    )
  })

  app.setNotFoundHandler((request, reply) => {
    // The built SPA is served from the same origin as the API. Deep links such
    // as /missions/... must return index.html instead of a JSON 404, while a
    // missing asset with an extension stays a JSON 404.
    const pathname = request.url.split('?')[0] ?? request.url
    const hasExtension = /\/[^/]+\.[^/]+$/.test(pathname)
    if (
      request.method === 'GET' &&
      !pathname.startsWith('/api/') &&
      !hasExtension &&
      'sendFile' in reply
    ) {
      return reply.type('text/html; charset=utf-8').sendFile('index.html')
    }
    return sendError(
      reply,
      new ApiError(
        404,
        'RESOURCE_NOT_FOUND',
        `接口 ${request.method} ${request.url} 不存在。`,
        `Route ${request.method} ${request.url} was not found.`,
      ),
    )
  })

  app.addHook('onClose', async () => {
    await systemOne.close()
    await studio.close()
  })

  await registerRoutes(app, services)
  const mcp = new RelayMcpServer({ services, app, authToken: env.authToken })
  await registerMcpHttp(app, mcp)
  const stopCoordinator = startCoordinatorRuntime(services, managerLogger)
  const stopSpaceSession = startSpaceSession(services, managerLogger)
  const stopConversationSync = startConversationSync(db, env, events, managerLogger)

  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    clearInterval(maintenanceTimer)
    probes.stop()
    await Promise.all([stopCoordinator(), stopSpaceSession()])
    studioCollab.close()
    await systemOne.close()
    await Promise.allSettled([studioAgentSessions.close(), studioBrowser.close()])
    await studio.close()
    await conversations.close()
    await runs.shutdown()
    collaboration.close()
    await app.close()
    try {
      await stopConversationSync()
    } finally {
      db.close()
    }
  }

  return { app, env, services, close }
}
