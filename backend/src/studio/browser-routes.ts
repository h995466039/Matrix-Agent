/**
 * HTTP routes for the real embedded browser runtime.
 *
 * Mounted separately from studio/tools.ts so the browser executor can be wired
 * into the control plane without changing the existing tool placeholders.
 */
import path from 'node:path'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { ApiError, type ErrorCode } from '../errors.js'
import { ok, parseWith } from '../routes/helpers.js'
import type { RelayServices } from '../routes/types.js'
import { requireStudioConversationRow, withStudioIdempotency } from './http.js'
import {
  BROWSER_CONTROL_PLANE_PORT,
  BrowserRuntime,
  BrowserRuntimeError,
  type BrowserActionInput,
  type BrowserRecordsQuery,
} from './browser-runtime.js'

const browserScopeSchema = z
  .object({
    conversationId: z.string().trim().min(1).max(128),
    spaceId: z.string().trim().min(1).max(128).optional(),
    projectId: z.string().trim().min(1).max(128).optional(),
    worktreeId: z.string().trim().min(1).max(128).optional(),
  })
  .strict()

const browserCreateSchema = z
  .object({
    // `scope` is accepted for compatibility with the existing Studio P2 client.
    scope: browserScopeSchema.optional(),
    url: z.string().trim().min(1).max(2048),
    profileMode: z.enum(['ephemeral', 'persistent']).optional(),
    profileScope: z.enum(['conversation', 'project']).optional(),
    keepProfileOnClose: z.boolean().optional(),
    allowLocalPreview: z.boolean().optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.profileScope === 'project' && !value.scope?.projectId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['profileScope'],
        message: 'project profile scope requires scope.projectId',
      })
    }
  })

const finiteNumber = z.number().finite()

const browserActionSchema = z
  .object({
    pageRevision: z.coerce.number().int().nonnegative().optional(),
    action: z.enum([
      'navigate',
      'back',
      'forward',
      'reload',
      'refresh',
      'click',
      'dblclick',
      'type',
      'key',
      'shortcut',
      'scroll',
      'inspect',
      'newTab',
      'switchTab',
      'closeTab',
      'close',
      'clearData',
    ]),
    url: z.string().trim().min(1).max(2048).optional(),
    tabId: z.string().trim().min(1).max(160).optional(),
    x: finiteNumber.optional(),
    y: finiteNumber.optional(),
    button: z.enum(['left', 'right', 'middle']).optional(),
    text: z.string().min(1).max(4_000).optional(),
    key: z.string().trim().min(1).max(100).optional(),
    deltaX: finiteNumber.min(-100_000).max(100_000).optional(),
    deltaY: finiteNumber.min(-100_000).max(100_000).optional(),
    keepProfile: z.boolean().optional(),
    allowLocalPreview: z.boolean().optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const issue = (pathName: string, message: string) =>
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [pathName], message })
    if (value.allowLocalPreview !== undefined && value.action !== 'navigate' && value.action !== 'newTab') {
      issue('allowLocalPreview', 'allowLocalPreview is only supported for navigate or newTab')
    }
    switch (value.action) {
      case 'navigate':
        if (!value.url) issue('url', 'navigate requires url')
        break
      case 'click':
      case 'dblclick':
        if (value.x === undefined) issue('x', `${value.action} requires x`)
        if (value.y === undefined) issue('y', `${value.action} requires y`)
        break
      case 'inspect':
        if (value.x === undefined) issue('x', 'inspect requires x')
        if (value.y === undefined) issue('y', 'inspect requires y')
        break
      case 'type':
        if (!value.text) issue('text', 'type requires text')
        break
      case 'key':
      case 'shortcut':
        if (!value.key) issue('key', `${value.action} requires key`)
        break
      case 'switchTab':
        if (!value.tabId) issue('tabId', 'switchTab requires tabId')
        break
      default:
        break
    }
  })

const browserRecordsQuerySchema = z
  .object({
    // pageRevision is accepted for compatibility with the P2 client; records
    // themselves are never filtered or fabricated by revision.
    pageRevision: z.coerce.number().int().positive().optional(),
    kind: z.enum(['all', 'console', 'network']).optional(),
    after: z.coerce.number().int().nonnegative().optional(),
    limit: z.coerce.number().int().min(1).max(500).optional(),
  })
  .strict()

const browserCloseQuerySchema = z
  .object({
    keepProfile: z.enum(['1', '0', 'true', 'false']).optional(),
  })
  .strict()

type BrowserActionBody = z.infer<typeof browserActionSchema>

function toRuntimeAction(body: BrowserActionBody): BrowserActionInput {
  const revision = body.pageRevision === undefined ? {} : { pageRevision: body.pageRevision }
  switch (body.action) {
    case 'navigate':
      return {
        action: 'navigate',
        url: body.url as string,
        ...(body.allowLocalPreview === undefined ? {} : { allowLocalPreview: body.allowLocalPreview }),
        ...revision,
      }
    case 'back':
      return { action: 'back', ...revision }
    case 'forward':
      return { action: 'forward', ...revision }
    case 'reload':
    case 'refresh':
      return { action: 'reload', ...revision }
    case 'click':
      return {
        action: 'click',
        x: body.x as number,
        y: body.y as number,
        ...(body.button ? { button: body.button } : {}),
        ...revision,
      }
    case 'dblclick':
      return {
        action: 'dblclick',
        x: body.x as number,
        y: body.y as number,
        ...(body.button ? { button: body.button } : {}),
        ...revision,
      }
    case 'type':
      return { action: 'type', text: body.text as string, ...revision }
    case 'key':
    case 'shortcut':
      return { action: 'key', key: body.key as string, ...revision }
    case 'scroll':
      return {
        action: 'scroll',
        ...(body.x === undefined ? {} : { x: body.x }),
        ...(body.y === undefined ? {} : { y: body.y }),
        ...(body.deltaX === undefined ? {} : { deltaX: body.deltaX }),
        ...(body.deltaY === undefined ? {} : { deltaY: body.deltaY }),
        ...revision,
      }
    case 'inspect':
      return {
        action: 'inspect',
        x: body.x as number,
        y: body.y as number,
        ...revision,
      }
    case 'newTab':
      return {
        action: 'newTab',
        ...(body.url ? { url: body.url } : {}),
        ...(body.allowLocalPreview === undefined ? {} : { allowLocalPreview: body.allowLocalPreview }),
        ...revision,
      }
    case 'switchTab':
      return { action: 'switchTab', tabId: body.tabId as string, ...revision }
    case 'closeTab':
      return {
        action: 'closeTab',
        ...(body.tabId ? { tabId: body.tabId } : {}),
        ...revision,
      }
    case 'close':
      return {
        action: 'close',
        ...(body.keepProfile === undefined ? {} : { keepProfile: body.keepProfile }),
        ...revision,
      }
    case 'clearData':
      return { action: 'clearData', ...revision }
  }
}

async function runBrowser<T>(operation: () => Promise<T> | T): Promise<T> {
  try {
    return await operation()
  } catch (error) {
    if (error instanceof BrowserRuntimeError) {
      throw new ApiError(
        error.statusCode,
        error.code as ErrorCode,
        error.message,
        error.messageEn,
        error.details,
      )
    }
    throw error
  }
}

export interface RegisterStudioBrowserRoutesOptions {
  /** Injectable runtime (tests or custom composition). */
  runtime?: BrowserRuntime
  env?: NodeJS.ProcessEnv
  profileRoot?: string
  maxSessions?: number
  /** Explicit executable override; defaults to MATRIX_BROWSER_EXECUTABLE / installed Edge/Chrome discovery. */
  executable?: string | null
  allowLocalOrigins?: readonly string[]
  maxProfileBytes?: number
  controlPlanePort?: number
}

export function registerStudioBrowserRoutes(
  app: FastifyInstance,
  services: RelayServices,
  prefix: string,
  options: RegisterStudioBrowserRoutesOptions = {},
): BrowserRuntime {
  // Production profiles live under the data directory, never the OS user's
  // browser profile. Tests may inject an isolated temp root explicitly.
  const profileRoot = options.profileRoot ?? path.join(services.env.dataDir, 'browser-profiles')
  const runtime =
    options.runtime ??
    new BrowserRuntime({
      db: services.db,
      env: options.env ?? process.env,
      profileRoot,
      ...(options.maxSessions !== undefined ? { maxSessions: options.maxSessions } : {}),
      ...(options.executable !== undefined ? { executable: options.executable } : {}),
      ...(options.allowLocalOrigins !== undefined ? { allowLocalOrigins: options.allowLocalOrigins } : {}),
      ...(options.maxProfileBytes !== undefined ? { maxProfileBytes: options.maxProfileBytes } : {}),
      controlPlanePort:
        options.controlPlanePort ??
        (services.env.port > 0 ? services.env.port : BROWSER_CONTROL_PLANE_PORT),
    })

  // Registered before routes; Fastify runs onClose hooks while the database is
  // still open, so closed sessions are flushed and browser trees are killed.
  app.addHook('onClose', async () => {
    await runtime.close()
  })

  const writableConversation = (conversationId: string) => {
    const row = requireStudioConversationRow(services.db, conversationId)
    if (row.state !== 'active' && row.state !== 'paused') {
      throw new ApiError(
        409,
        'CONVERSATION_READ_ONLY',
        `会话 ${conversationId} 当前状态为 ${row.state}，只读时不能操作浏览器。`,
        `Conversation ${conversationId} is ${row.state} and its browser cannot be modified.`,
        { conversationId, state: row.state },
      )
    }
    return row
  }

  app.post(`${prefix}/studio/conversations/:id/browsers`, async (request, reply) => {
    const { id } = request.params as { id: string }
    return withStudioIdempotency(request, reply, services.db, 201, async () => {
      writableConversation(id)
      const body = parseWith(browserCreateSchema, request.body)
      if (body.scope && body.scope.conversationId !== id) {
        throw new ApiError(
          400,
          'VALIDATION_ERROR',
          'scope.conversationId 与请求路径中的会话不一致。',
          'scope.conversationId does not match the conversation in the request path.',
          { conversationId: id, scopeConversationId: body.scope.conversationId },
        )
      }
      return runBrowser(() =>
        runtime.create(id, body.url, {
          ...(body.profileMode ? { profileMode: body.profileMode } : {}),
          ...(body.profileScope ? { profileScope: body.profileScope } : {}),
          ...(body.profileScope === 'project' && body.scope?.projectId
            ? { profileKey: body.scope.projectId }
            : {}),
          ...(body.keepProfileOnClose !== undefined ? { keepProfileOnClose: body.keepProfileOnClose } : {}),
          ...(body.allowLocalPreview !== undefined ? { allowLocalPreview: body.allowLocalPreview } : {}),
        }),
      )
    })
  })

  app.get(`${prefix}/studio/conversations/:id/browsers/:bid`, async (request, reply) => {
    const { id, bid } = request.params as { id: string; bid: string }
    reply.header('Cache-Control', 'no-store')
    requireStudioConversationRow(services.db, id)
    return ok(await runBrowser(() => runtime.get(id, bid)))
  })

  app.delete(`${prefix}/studio/conversations/:id/browsers/:bid`, async (request, reply) => {
    const { id, bid } = request.params as { id: string; bid: string }
    return withStudioIdempotency(request, reply, services.db, 200, () => {
      writableConversation(id)
      const query = parseWith(browserCloseQuerySchema, request.query)
      const keepProfile =
        query.keepProfile === undefined ? undefined : query.keepProfile === '1' || query.keepProfile === 'true'
      return runBrowser(() => runtime.closeSession(id, bid, { keepProfile }))
    })
  })

  app.delete(`${prefix}/studio/conversations/:id/browsers/:bid/profile`, async (request, reply) => {
    const { id, bid } = request.params as { id: string; bid: string }
    return withStudioIdempotency(request, reply, services.db, 200, () => {
      writableConversation(id)
      return runBrowser(() => runtime.clearProfileData(id, bid))
    })
  })

  app.post(`${prefix}/studio/conversations/:id/browsers/:bid/actions`, async (request, reply) => {
    const { id, bid } = request.params as { id: string; bid: string }
    return withStudioIdempotency(request, reply, services.db, 200, () => {
      writableConversation(id)
      const body = parseWith(browserActionSchema, request.body)
      return runBrowser(() => runtime.act(id, bid, toRuntimeAction(body)))
    })
  })

  app.get(`${prefix}/studio/conversations/:id/browsers/:bid/screenshot`, async (request, reply) => {
    const { id, bid } = request.params as { id: string; bid: string }
    requireStudioConversationRow(services.db, id)
    const shot = await runBrowser(() => runtime.screenshot(id, bid))
    reply
      .header('Cache-Control', 'no-store')
      .header('X-Content-Type-Options', 'nosniff')
      .header('X-Browser-Revision', String(shot.revision))
      .type('image/png')
    return reply.send(shot.data)
  })

  app.get(`${prefix}/studio/conversations/:id/browsers/:bid/records`, async (request, reply) => {
    const { id, bid } = request.params as { id: string; bid: string }
    requireStudioConversationRow(services.db, id)
    const query = parseWith(browserRecordsQuerySchema, request.query)
    reply.header('Cache-Control', 'no-store')
    const runtimeQuery: BrowserRecordsQuery = {
      ...(query.kind === undefined ? {} : { kind: query.kind }),
      ...(query.after === undefined ? {} : { after: query.after }),
      ...(query.limit === undefined ? {} : { limit: query.limit }),
    }
    return ok(await runBrowser(() => runtime.records(id, bid, runtimeQuery)))
  })

  return runtime
}
