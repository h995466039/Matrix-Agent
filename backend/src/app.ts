import fs from 'node:fs'
import Fastify, { type FastifyInstance } from 'fastify'
import cors from '@fastify/cors'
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
import {
  ApprovalService,
  IdempotencyStore,
  MissionService,
  ProjectService,
} from './services.js'
import { registerRoutes, type RelayServices } from './routes.js'
import { ApiError, sendError } from './errors.js'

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

  await app.register(cors, {
    origin: (origin, callback) => {
      if (!origin) return callback(null, true)
      return callback(null, env.allowedOrigins.includes(origin))
    },
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  })

  app.addHook('onRequest', async (request, reply) => {
    if (!env.authToken) return
    if (!request.url.startsWith('/api/')) return
    if (request.method === 'OPTIONS') return
    if (request.url.startsWith('/api/v1/health')) return
    const authorization = request.headers.authorization
    const headerToken =
      typeof authorization === 'string' && authorization.toLowerCase().startsWith('bearer ')
        ? authorization.slice(7).trim()
        : typeof request.headers['x-relay-token'] === 'string'
          ? request.headers['x-relay-token']
          : ''
    let queryToken = ''
    try {
      queryToken = new URL(request.url, 'http://relay.local').searchParams.get('token') ?? ''
    } catch {
      queryToken = ''
    }
    if (headerToken !== env.authToken && queryToken !== env.authToken) {
      return reply.code(401).type('application/json; charset=utf-8').send({
        ok: false,
        error: {
          code: 'UNAUTHORIZED',
          message: '缺少或无效的访问令牌。',
          messageEn: 'Missing or invalid access token.',
        },
        serverTime: new Date().toISOString(),
      })
    }
  })

  const db = new RelayDatabase(env.databasePath)
  const config = new ConfigService(db, env)
  config.initialize()

  const pruneOperationalData = () => {
    const now = Date.now()
    const sseCutoff = new Date(now - 7 * 24 * 60 * 60 * 1000).toISOString()
    const tickerCutoff = new Date(now - 30 * 24 * 60 * 60 * 1000).toISOString()
    const idempotencyCutoff = new Date(now - 7 * 24 * 60 * 60 * 1000).toISOString()
    db.prepare('DELETE FROM sse_events WHERE created_at < ?').run(sseCutoff)
    db.prepare('DELETE FROM ticker_events WHERE time < ?').run(tickerCutoff)
    db.prepare('DELETE FROM idempotency_keys WHERE created_at < ?').run(idempotencyCutoff)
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
  const runs = new RunManager(
    db,
    env,
    config,
    events,
    workspace,
    artifacts,
    adapters,
    probes,
    {
      info: (obj, message) => app.log.info(obj, message),
      warn: (obj, message) => app.log.warn(obj, message),
      error: (obj, message) => app.log.error(obj, message),
    },
  )
  const projects = new ProjectService(db, env, config, events, runs)
  const missions = new MissionService(db, events, runs)
  const approvals = new ApprovalService(db, events, runs, missions, projects)
  const idempotency = new IdempotencyStore(db)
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
    {
      info: (obj, message) => app.log.info(obj, message),
      warn: (obj, message) => app.log.warn(obj, message),
      error: (obj, message) => app.log.error(obj, message),
    },
  )
  runs.setCollaborationHooks({
    onPrepareTurn: ({ run, worktree }) => collaboration.prepareTurn({ run, worktree }),
    onBeforeAccept: (run) => collaboration.beforeAccept(run),
    onRunAccepted: (run) => collaboration.afterAccept(run),
    onRunFinalized: (run) => collaboration.afterRunFinalized(run),
  })

  runs.recoverStaleRuns()
  probes.start()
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
    approvals,
    idempotency,
    collaboration,
    startedAtMs: Date.now(),
  }

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof ApiError) {
      return sendError(reply, error)
    }
    const fastifyError = error as { code?: string; statusCode?: number; message?: string }
    if (fastifyError.code === 'FST_ERR_CTP_BODY_TOO_LARGE' || fastifyError.statusCode === 413) {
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

  await registerRoutes(app, services)

  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    clearInterval(maintenanceTimer)
    probes.stop()
    await runs.shutdown()
    await app.close()
    db.close()
  }

  return { app, env, services, close }
}
