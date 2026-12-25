import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { ApiError, type ErrorCode } from '../errors.js'
import { ok, parseWith } from '../routes/helpers.js'
import type { RelayServices } from '../routes/types.js'
import { withStudioIdempotency } from './http.js'
import { requireAgentControlContext, requireOperatorRole } from './agent-control-auth.js'
import {
  BrowserRuntimeError,
  type BrowserActionInput,
  type BrowserCreateOptions,
  type BrowserRecordsQuery,
} from './browser-runtime.js'
import { workspaceBrowserUseEnabled } from './browser-service.js'

const UNIMPLEMENTED_ACTIONS = new Set<string>([
  'setProfile',
  'clipboardRead',
  'clipboardWrite',
  'extensionList',
  'extensionReload',
  'extensionInstall',
  'extensionUninstall',
  'extensionEnable',
  'extensionDisable',
])

const ACTION_NAMES = [
  // Existing / P0 actions
  'navigate',
  'back',
  'forward',
  'reload',
  'refresh',
  'click',
  'dblclick',
  'hover',
  'drag',
  'type',
  'fill',
  'clear',
  'select',
  'check',
  'uncheck',
  'focus',
  'key',
  'shortcut',
  'scroll',
  'scrollIntoView',
  'inspect',
  'newTab',
  'switchTab',
  'closeTab',
  'close',
  'clearData',
  'mouseMove',
  'mouseDown',
  'mouseUp',
  'wheel',
  'snapshot',
  'get',
  'is',
  'eval',
  'setViewport',
  'screenshot',
  // P1 / P2 actions: accepted by validation and answered with 422 CAPABILITY_UNSUPPORTED
  'setDevice',
  'setOffline',
  'setHeaders',
  'setMedia',
  'storageLocalGet',
  'storageLocalSet',
  'storageLocalClear',
  'storageSessionGet',
  'storageSessionSet',
  'storageSessionClear',
  'dialogRespond',
  'upload',
  'download',
  'setProfile',
  'clipboardRead',
  'clipboardWrite',
  'extensionList',
  'extensionReload',
  'extensionInstall',
  'extensionUninstall',
  'extensionEnable',
  'extensionDisable',
] as const

const finiteNumber = z.number().finite()

const browserActionSchema = z
  .object({
    action: z.enum(ACTION_NAMES),
    pageRevision: z.coerce.number().int().nonnegative().optional(),
    snapshotRevision: z.coerce.number().int().nonnegative().optional(),
    url: z.string().trim().min(1).max(2048).optional(),
    tabId: z.string().trim().min(1).max(160).optional(),
    x: finiteNumber.optional(),
    y: finiteNumber.optional(),
    toX: finiteNumber.optional(),
    toY: finiteNumber.optional(),
    button: z.enum(['left', 'right', 'middle']).optional(),
    text: z.string().min(1).max(4_000).optional(),
    key: z.string().trim().min(1).max(512).optional(),
    modifiers: z.array(z.string().trim().min(1).max(24)).max(4).optional(),
    deltaX: finiteNumber.min(-100_000).max(100_000).optional(),
    deltaY: finiteNumber.min(-100_000).max(100_000).optional(),
    elementRef: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .regex(/^@e\d{1,7}$/, 'elementRef must look like @e12')
      .optional(),
    selector: z.string().trim().min(1).max(1_000).optional(),
    value: z
      .union([
        z.string().max(32_768),
        z.number().finite(),
        z.boolean(),
        z.null(),
        z.array(z.unknown()),
        z.record(z.unknown()),
      ])
      .optional(),
    what: z.enum(['text', 'html', 'value', 'url', 'title', 'attr', 'visible', 'enabled', 'checked']).optional(),
    attr: z.string().trim().min(1).max(100).optional(),
    expression: z.string().min(1).max(16_000).optional(),
    awaitPromise: z.boolean().optional(),
    width: z.coerce.number().int().min(50).max(8_192).optional(),
    height: z.coerce.number().int().min(50).max(8_192).optional(),
    deviceScaleFactor: finiteNumber.min(0.1).max(5).optional(),
    depth: z.coerce.number().int().min(1).max(20).optional(),
    maxNodes: z.coerce.number().int().min(1).max(1_000).optional(),
    format: z.enum(['png', 'jpeg']).optional(),
    keepProfile: z.boolean().optional(),
    allowLocalPreview: z.boolean().optional(),
    // P1 / P2 action parameters
    offline: z.boolean().optional(),
    headers: z.record(z.string().max(200), z.string().max(2_000)).optional(),
    colorScheme: z.enum(['light', 'dark', 'no-preference']).optional(),
    reducedMotion: z.enum(['reduce', 'no-preference']).optional(),
    accept: z.boolean().optional(),
    promptText: z.string().max(4_000).optional(),
    paths: z.array(z.string().trim().min(1).max(2_048)).min(1).max(10).optional(),
    profileId: z.string().trim().min(1).max(128).optional(),
    userAgent: z.string().max(1_000).optional(),
    name: z.string().trim().min(1).max(100).optional(),
    isMobile: z.boolean().optional(),
    hasTouch: z.boolean().optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const issue = (pathName: string, message: string) =>
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [pathName], message })
    const hasTarget = value.elementRef !== undefined || value.selector !== undefined
    if (value.elementRef !== undefined && value.selector !== undefined) {
      issue('selector', 'elementRef and selector cannot both be provided')
    }
    const requireTarget = () => {
      if (!hasTarget) issue('elementRef', `${value.action} requires elementRef or selector`)
    }
    const requireXY = () => {
      if (value.x === undefined) issue('x', `${value.action} requires x`)
      if (value.y === undefined) issue('y', `${value.action} requires y`)
    }
    const checkClickTarget = () => {
      const hasCoords = value.x !== undefined || value.y !== undefined
      if (hasTarget && hasCoords) {
        issue('elementRef', `${value.action} accepts either elementRef/selector or x/y, not both`)
        return
      }
      if (hasCoords) {
        requireXY()
        return
      }
      if (!hasTarget) issue('elementRef', `${value.action} requires elementRef/selector or x,y`)
    }
    if (value.allowLocalPreview !== undefined && value.action !== 'navigate' && value.action !== 'newTab') {
      issue('allowLocalPreview', 'allowLocalPreview is only supported for navigate or newTab')
    }
    if (UNIMPLEMENTED_ACTIONS.has(value.action)) return
    switch (value.action) {
      case 'navigate':
        if (!value.url) issue('url', 'navigate requires url')
        break
      case 'back':
      case 'forward':
      case 'reload':
      case 'refresh':
      case 'close':
      case 'clearData':
      case 'newTab':
      case 'screenshot':
        break
      case 'click':
      case 'dblclick':
        checkClickTarget()
        break
      case 'hover':
        checkClickTarget()
        break
      case 'drag':
        if (value.x === undefined) issue('x', 'drag requires x')
        if (value.y === undefined) issue('y', 'drag requires y')
        if (value.toX === undefined) issue('toX', 'drag requires toX')
        if (value.toY === undefined) issue('toY', 'drag requires toY')
        if (value.x !== undefined && value.y !== undefined && value.toX !== undefined && value.toY !== undefined) {
          // all required fields present
        }
        break
      case 'inspect':
        requireXY()
        break
      case 'type':
        if (!value.text) issue('text', 'type requires text')
        break
      case 'key':
      case 'shortcut':
        if (!value.key) issue('key', `${value.action} requires key`)
        break
      case 'scroll':
        if (!hasTarget && value.deltaX === undefined && value.deltaY === undefined) {
          issue('deltaY', 'scroll requires deltaX/deltaY or elementRef/selector')
        }
        break
      case 'switchTab':
        if (!value.tabId) issue('tabId', 'switchTab requires tabId')
        break
      case 'closeTab':
        break
      case 'fill':
      case 'select':
        requireTarget()
        if (value.value === undefined) issue('value', `${value.action} requires value`)
        else if (typeof value.value !== 'string') issue('value', `${value.action} requires a string value`)
        else if (value.value.length > 4_000) issue('value', `${value.action} value exceeds 4000 characters`)
        break
      case 'check':
      case 'uncheck':
      case 'focus':
      case 'clear':
      case 'scrollIntoView':
        requireTarget()
        break
      case 'mouseMove':
      case 'mouseDown':
      case 'mouseUp':
        requireXY()
        break
      case 'wheel':
        if (value.deltaX === undefined && value.deltaY === undefined) {
          issue('deltaY', 'wheel requires deltaX or deltaY')
        }
        break
      case 'snapshot':
        break
      case 'get':
        if (!value.what || !['text', 'html', 'value', 'url', 'title', 'attr'].includes(value.what)) {
          issue('what', 'get requires what in text|html|value|url|title|attr')
          break
        }
        if (value.what === 'attr' && !value.attr) issue('attr', 'get(attr) requires attr')
        if (value.what !== 'url' && value.what !== 'title') requireTarget()
        break
      case 'is':
        if (!value.what || !['visible', 'enabled', 'checked'].includes(value.what)) {
          issue('what', 'is requires what in visible|enabled|checked')
          break
        }
        requireTarget()
        break
      case 'eval':
        if (!value.expression) issue('expression', 'eval requires expression')
        break
      case 'setViewport':
        if (value.width === undefined) issue('width', 'setViewport requires width')
        if (value.height === undefined) issue('height', 'setViewport requires height')
        break
      case 'setDevice':
        if (
          value.name === undefined &&
          value.width === undefined &&
          value.height === undefined &&
          value.userAgent === undefined &&
          value.isMobile === undefined &&
          value.hasTouch === undefined &&
          value.deviceScaleFactor === undefined
        ) {
          issue('width', 'setDevice requires at least one device parameter')
        }
        break
      case 'setOffline':
        if (value.offline === undefined) issue('offline', 'setOffline requires offline boolean')
        break
      case 'setHeaders': {
        if (value.headers === undefined) {
          issue('headers', 'setHeaders requires headers')
          break
        }
        const entries = Object.entries(value.headers)
        if (entries.length > 50) issue('headers', 'setHeaders allows at most 50 headers')
        const namePattern = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
        for (const [name, headerValue] of entries) {
          if (!namePattern.test(name)) issue('headers', 'setHeaders contains an invalid header name')
          if (/[\r\n\u0000]/.test(headerValue)) issue('headers', 'setHeaders header values must not contain CR/LF/NUL')
        }
        break
      }
      case 'setMedia':
        break
      case 'storageLocalGet':
      case 'storageSessionGet':
      case 'storageLocalSet':
      case 'storageSessionSet':
        if (value.key === undefined || !value.key.trim()) issue('key', `${value.action} requires key`)
        if (value.action.endsWith('Set')) {
          if (value.value === undefined) {
            issue('value', `${value.action} requires value`)
          } else {
            let size = 0
            try {
              size = Buffer.byteLength(
                typeof value.value === 'string' ? value.value : JSON.stringify(value.value),
                'utf8',
              )
            } catch {
              size = Number.POSITIVE_INFINITY
            }
            if (!Number.isFinite(size)) issue('value', `${value.action} value must be JSON-serializable`)
            else if (size > 32_768) issue('value', `${value.action} value exceeds 32 KiB`)
          }
        }
        break
      case 'storageLocalClear':
      case 'storageSessionClear':
        break
      case 'dialogRespond':
        if (typeof value.accept !== 'boolean') issue('accept', 'dialogRespond requires accept boolean')
        break
      case 'upload':
        requireTarget()
        if (!value.paths || value.paths.length === 0) issue('paths', 'upload requires paths')
        break
      case 'download':
        break
      default:
        break
    }
  })

const createBrowserSchema = z
  .object({
    url: z.string().trim().min(1).max(2_048).optional(),
    projectId: z.string().trim().min(1).max(128).optional(),
    worktreePath: z.string().trim().min(1).max(2_048).optional(),
    conversationId: z.string().trim().min(1).max(128).optional(),
    ownerSessionId: z.string().trim().min(1).max(128).optional(),
    profileMode: z.enum(['ephemeral', 'persistent']).optional(),
    profileScope: z.enum(['workspace', 'project', 'conversation', 'session']).optional(),
    profileId: z.string().trim().min(1).max(128).optional(),
    keepProfileOnClose: z.boolean().optional(),
    keepOnClose: z.boolean().optional(),
    allowLocalPreview: z.boolean().optional(),
    allowSystemFallback: z.boolean().optional(),
    viewport: z
      .object({
        width: z.coerce.number().int().min(50).max(8_192),
        height: z.coerce.number().int().min(50).max(8_192),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.profileMode === 'ephemeral' && value.profileId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['profileId'],
        message: 'profileId requires persistent profileMode',
      })
    }
  })

const includeClosedQuerySchema = z
  .object({
    includeClosed: z.enum(['1', '0', 'true', 'false']).optional(),
  })
  .strict()

const closeBrowserQuerySchema = z
  .object({
    keepProfile: z.enum(['1', '0', 'true', 'false']).optional(),
  })
  .strict()

const snapshotQuerySchema = z
  .object({
    tabId: z.string().trim().min(1).max(160).optional(),
    depth: z.coerce.number().int().min(1).max(20).optional(),
    maxNodes: z.coerce.number().int().min(1).max(1_000).optional(),
  })
  .strict()

const browserRecordsQuerySchema = z
  .object({
    pageRevision: z.coerce.number().int().positive().optional(),
    kind: z.enum(['all', 'console', 'network']).optional(),
    after: z.coerce.number().int().nonnegative().optional(),
    limit: z.coerce.number().int().min(1).max(500).optional(),
  })
  .strict()

const browserLiveQuerySchema = z
  .object({
    since: z.coerce.number().int().nonnegative().optional(),
  })
  .strict()

const profileListQuerySchema = z
  .object({
    workspaceId: z.string().trim().min(1).max(128).optional(),
    projectId: z.string().trim().min(1).max(128).optional(),
    scope: z.enum(['workspace', 'project', 'conversation', 'session']).optional(),
    scopeId: z.string().trim().min(1).max(128).optional(),
  })
  .strict()

const profileCreateSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    scope: z.enum(['workspace', 'project', 'conversation', 'session']),
    scopeId: z.string().trim().min(1).max(128).optional(),
    persistent: z.boolean().optional(),
  })
  .strict()

const profileCloneSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
  })
  .strict()

const operatorAnnotationSchema = z
  .object({
    body: z.string().trim().min(1).max(4_000),
    url: z.string().trim().min(1).max(2_048).optional(),
    selectedRef: z.string().trim().min(1).max(64).optional(),
    createdBy: z.string().trim().min(1).max(128).optional(),
  })
  .strict()

const agentAnnotationSchema = z
  .object({
    body: z.string().trim().min(1).max(4_000),
    url: z.string().trim().min(1).max(2_048).optional(),
    selectedRef: z.string().trim().min(1).max(64).optional(),
    // Accepted for forward compatibility but ignored: agent annotations always
    // record created_by as agent:<sessionId> on the server.
    createdBy: z.string().trim().min(1).max(128).optional(),
  })
  .strict()

function parseBooleanFlag(value: '1' | '0' | 'true' | 'false' | undefined): boolean | undefined {
  if (value === undefined) return undefined
  return value === '1' || value === 'true'
}

async function runBrowser<T>(operation: () => Promise<T> | T): Promise<T> {
  try {
    return await operation()
  } catch (error) {
    if (error instanceof ApiError) throw error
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

function etagMatches(headerValue: string | string[] | undefined, etag: string | null): boolean {
  if (!etag || !headerValue) return false
  const raw = Array.isArray(headerValue) ? headerValue.join(',') : headerValue
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .some((entry) => entry === '*' || entry === etag || entry === `W/${etag}`)
}

function applyLiveHeaders(
  reply: FastifyReply,
  result: {
    revision: number
    sequence: number
    etag?: string | null
    tabId?: string | null
    capturedAt?: string | null
    mimeType?: string | null
  },
): void {
  reply.header('Cache-Control', 'no-store')
  reply.header('X-Content-Type-Options', 'nosniff')
  reply.header('X-Browser-Revision', String(result.revision))
  reply.header('X-Browser-Frame-Sequence', String(result.sequence))
  if (result.etag) reply.header('ETag', result.etag)
  if (result.tabId) reply.header('X-Browser-Frame-Tab', result.tabId)
  if (result.capturedAt) reply.header('X-Browser-Frame-Timestamp', result.capturedAt)
  if (result.mimeType) reply.header('X-Browser-Frame-Type', result.mimeType)
}

async function sendScreenshot(
  reply: FastifyReply,
  services: RelayServices,
  browserId: string,
): Promise<FastifyReply> {
  const shot = await runBrowser(() => services.studioBrowser.screenshot(browserId))
  reply
    .header('Cache-Control', 'no-store')
    .header('X-Content-Type-Options', 'nosniff')
    .header('X-Browser-Revision', String(shot.revision))
    .type('image/png')
  return reply.send(shot.data)
}

async function sendLiveFrame(
  request: FastifyRequest,
  reply: FastifyReply,
  services: RelayServices,
  browserId: string,
): Promise<FastifyReply> {
  const query = parseWith(browserLiveQuerySchema, request.query ?? {})
  const result = await runBrowser(() => services.studioBrowser.liveFrame(browserId))
  const frame = result.frame
  if (!frame) {
    applyLiveHeaders(reply, {
      revision: result.pageRevision,
      sequence: 0,
      tabId: null,
      etag: null,
      capturedAt: null,
      mimeType: null,
    })
    return reply.code(204).send()
  }
  applyLiveHeaders(reply, {
    revision: result.pageRevision,
    sequence: frame.sequence,
    etag: frame.etag,
    tabId: frame.tabId,
    capturedAt: frame.capturedAt,
    mimeType: frame.mimeType,
  })
  reply.header('X-Browser-Frame-Revision', String(frame.revision))
  if (etagMatches(request.headers['if-none-match'], frame.etag)) return reply.code(304).send()
  if (query.since !== undefined && query.since >= frame.sequence) return reply.code(304).send()
  reply.header('Content-Length', String(frame.data.length)).type(frame.mimeType)
  return reply.send(frame.data)
}

function parseBrowserActionBody(body: unknown): {
  body: z.infer<typeof browserActionSchema>
  runtimeInput: BrowserActionInput
} {
  const parsed = parseWith(browserActionSchema, body)
  if (UNIMPLEMENTED_ACTIONS.has(parsed.action)) {
    throw new ApiError(
      422,
      'CAPABILITY_UNSUPPORTED',
      `浏览器动作 ${parsed.action} 属于 P1/P2，当前尚未实现。`,
      `Browser action ${parsed.action} is P1/P2 and is not implemented yet.`,
      { action: parsed.action, capability: 'browser' },
    )
  }
  return { body: parsed, runtimeInput: toRuntimeAction(parsed) }
}

function toRuntimeAction(body: z.infer<typeof browserActionSchema>): BrowserActionInput {
  const revision = body.pageRevision === undefined ? {} : { pageRevision: body.pageRevision }
  const snapshotRevision = body.snapshotRevision === undefined ? {} : { snapshotRevision: body.snapshotRevision }
  const target = {
    ...(body.elementRef !== undefined ? { elementRef: body.elementRef } : {}),
    ...(body.selector !== undefined ? { selector: body.selector } : {}),
  }
  const coords = {
    ...(body.x !== undefined ? { x: body.x } : {}),
    ...(body.y !== undefined ? { y: body.y } : {}),
  }
  const button = body.button ? { button: body.button } : {}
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
    case 'dblclick':
    case 'hover':
      return {
        action: body.action,
        ...coords,
        ...target,
        ...button,
        ...revision,
        ...snapshotRevision,
      }
    case 'drag':
      return {
        action: 'drag',
        x: body.x as number,
        y: body.y as number,
        toX: body.toX as number,
        toY: body.toY as number,
        ...button,
        ...revision,
      }
    case 'type':
      return {
        action: 'type',
        text: body.text as string,
        ...target,
        ...revision,
        ...snapshotRevision,
      }
    case 'key':
    case 'shortcut':
      return {
        action: body.action,
        key: body.key as string,
        ...(body.modifiers === undefined ? {} : { modifiers: body.modifiers }),
        ...revision,
      }
    case 'scroll':
      return {
        action: 'scroll',
        ...coords,
        ...target,
        ...(body.deltaX === undefined ? {} : { deltaX: body.deltaX }),
        ...(body.deltaY === undefined ? {} : { deltaY: body.deltaY }),
        ...revision,
        ...snapshotRevision,
      }
    case 'inspect':
      return { action: 'inspect', x: body.x as number, y: body.y as number, ...revision }
    case 'newTab':
      return {
        action: 'newTab',
        ...(body.url === undefined ? {} : { url: body.url }),
        ...(body.allowLocalPreview === undefined ? {} : { allowLocalPreview: body.allowLocalPreview }),
        ...revision,
      }
    case 'switchTab':
      return { action: 'switchTab', tabId: body.tabId as string, ...revision }
    case 'closeTab':
      return { action: 'closeTab', ...(body.tabId === undefined ? {} : { tabId: body.tabId }), ...revision }
    case 'close':
      return {
        action: 'close',
        ...(body.keepProfile === undefined ? {} : { keepProfile: body.keepProfile }),
        ...revision,
      }
    case 'clearData':
      return { action: 'clearData', ...revision }
    case 'fill':
    case 'select':
      return {
        action: body.action,
        ...target,
        value: body.value as string,
        ...revision,
        ...snapshotRevision,
      }
    case 'check':
    case 'uncheck':
    case 'focus':
    case 'clear':
    case 'scrollIntoView':
      return { action: body.action, ...target, ...revision, ...snapshotRevision }
    case 'mouseMove':
    case 'mouseDown':
    case 'mouseUp':
      return {
        action: body.action,
        x: body.x as number,
        y: body.y as number,
        ...button,
        ...revision,
      }
    case 'wheel':
      return {
        action: 'wheel',
        ...coords,
        ...(body.deltaX === undefined ? {} : { deltaX: body.deltaX }),
        ...(body.deltaY === undefined ? {} : { deltaY: body.deltaY }),
        ...revision,
      }
    case 'snapshot':
      return {
        action: 'snapshot',
        ...(body.tabId === undefined ? {} : { tabId: body.tabId }),
        ...(body.depth === undefined ? {} : { depth: body.depth }),
        ...(body.maxNodes === undefined ? {} : { maxNodes: body.maxNodes }),
        ...revision,
      }
    case 'get':
      return {
        action: 'get',
        what: body.what as 'text' | 'html' | 'value' | 'url' | 'title' | 'attr',
        ...target,
        ...(body.attr === undefined ? {} : { attr: body.attr }),
        ...revision,
        ...snapshotRevision,
      }
    case 'is':
      return {
        action: 'is',
        what: body.what as 'visible' | 'enabled' | 'checked',
        ...target,
        ...revision,
        ...snapshotRevision,
      }
    case 'eval':
      return {
        action: 'eval',
        expression: body.expression as string,
        ...(body.awaitPromise === undefined ? {} : { awaitPromise: body.awaitPromise }),
        ...revision,
      }
    case 'setViewport':
      return {
        action: 'setViewport',
        width: body.width as number,
        height: body.height as number,
        ...(body.deviceScaleFactor === undefined ? {} : { deviceScaleFactor: body.deviceScaleFactor }),
        ...revision,
      }
    case 'screenshot':
      return {
        action: 'screenshot',
        ...(body.format === undefined ? {} : { format: body.format }),
        ...revision,
      }
    case 'setDevice':
      return {
        action: 'setDevice',
        ...(body.name === undefined ? {} : { name: body.name }),
        ...(body.width === undefined ? {} : { width: body.width }),
        ...(body.height === undefined ? {} : { height: body.height }),
        ...(body.userAgent === undefined ? {} : { userAgent: body.userAgent }),
        ...(body.isMobile === undefined ? {} : { isMobile: body.isMobile }),
        ...(body.hasTouch === undefined ? {} : { hasTouch: body.hasTouch }),
        ...(body.deviceScaleFactor === undefined ? {} : { deviceScaleFactor: body.deviceScaleFactor }),
        ...revision,
      }
    case 'setOffline':
      return { action: 'setOffline', offline: body.offline as boolean, ...revision }
    case 'setHeaders':
      return { action: 'setHeaders', headers: body.headers as Record<string, string>, ...revision }
    case 'setMedia':
      return {
        action: 'setMedia',
        ...(body.colorScheme === undefined ? {} : { colorScheme: body.colorScheme }),
        ...(body.reducedMotion === undefined ? {} : { reducedMotion: body.reducedMotion }),
        ...revision,
      }
    case 'storageLocalGet':
    case 'storageSessionGet':
      return { action: body.action, key: body.key as string, ...revision }
    case 'storageLocalSet':
    case 'storageSessionSet':
      return { action: body.action, key: body.key as string, value: body.value as unknown, ...revision }
    case 'storageLocalClear':
    case 'storageSessionClear':
      return { action: body.action, ...revision }
    case 'dialogRespond':
      return {
        action: 'dialogRespond',
        accept: body.accept as boolean,
        ...(body.promptText === undefined ? {} : { promptText: body.promptText }),
        ...revision,
      }
    case 'upload':
      return {
        action: 'upload',
        ...target,
        paths: body.paths as string[],
        ...revision,
        ...snapshotRevision,
      }
    case 'download':
      return { action: 'download', ...revision }
    default: {
      // Unreachable: unsupported P1/P2 actions are rejected before mapping.
      throw new ApiError(422, 'CAPABILITY_UNSUPPORTED', `浏览器动作 ${String(body.action)} 尚未实现。`, `Browser action ${String(body.action)} is not implemented.`, {
        action: body.action,
        capability: 'browser',
      })
    }
  }
}

interface AgentWorkspaceContext {
  sessionId: string
  workspaceId: string
}

function requireAgentWorkspace(request: FastifyRequest, services: RelayServices): AgentWorkspaceContext {
  const context = requireAgentControlContext(request, services.db)
  const rawSpaceId = typeof context.session.space_id === 'string' ? context.session.space_id.trim() : ''
  if (!rawSpaceId) {
    throw new ApiError(
      403,
      'FORBIDDEN',
      '当前 Agent 会话未绑定工作区，不能使用工作区浏览器。',
      'This agent session is not bound to a workspace and cannot use workspace browsers.',
      { sessionId: context.sessionId },
    )
  }
  const workspace = services.studioBrowser.getWorkspaceRow(rawSpaceId)
  if (!workspace) {
    throw new ApiError(
      403,
      'FORBIDDEN',
      '当前 Agent 会话绑定的工作区不存在。',
      'The workspace bound to this agent session does not exist.',
      { sessionId: context.sessionId, workspaceId: rawSpaceId },
    )
  }
  if (!workspaceBrowserUseEnabled(workspace.metadata_json)) {
    throw new ApiError(
      403,
      'FORBIDDEN',
      '该工作区已关闭 Agent 浏览器使用策略（browser.use=false）。',
      'Agent browser use is disabled for this workspace (browser.use=false).',
      { workspaceId: rawSpaceId, reason: 'browser-use-disabled' },
    )
  }
  return { sessionId: context.sessionId, workspaceId: rawSpaceId }
}

function requireAgentBrowser(
  request: FastifyRequest,
  services: RelayServices,
): AgentWorkspaceContext & { browserId: string } {
  const context = requireAgentWorkspace(request, services)
  const { bid } = request.params as { bid: string }
  const row = services.studioBrowser.getBrowserRowRaw(bid)
  if (!row) {
    throw new ApiError(404, 'RESOURCE_NOT_FOUND', `浏览器 ${bid} 不存在。`, `Browser ${bid} was not found.`, {
      id: bid,
    })
  }
  if (row.space_id !== context.workspaceId) {
    throw new ApiError(
      403,
      'FORBIDDEN',
      '该浏览器不属于当前 Agent 会话绑定的工作区。',
      'This browser does not belong to the workspace bound to this agent session.',
      { browserId: bid, sessionId: context.sessionId, workspaceId: context.workspaceId },
    )
  }
  return { ...context, browserId: bid }
}

/** Routes for /studio/workspaces/:wid/browsers, /studio/browsers/*, /studio/browser-profiles*, /studio/browser-runtime and agent-control browser routes. */
export function registerStudioBrowserV2Routes(
  app: FastifyInstance,
  services: RelayServices,
  prefix: string,
): void {
  const actionOutcomePayload = (outcome: {
    view: unknown
    result?: unknown
    snapshot?: unknown
  }) => ({
    browser: outcome.view,
    ...(outcome.result !== undefined ? { result: outcome.result } : {}),
    ...(outcome.snapshot !== undefined ? { snapshot: outcome.snapshot } : {}),
  })

  // ----- runtime status ---------------------------------------------------
  app.get(`${prefix}/studio/browser-runtime`, async (request) => {
    requireOperatorRole(request)
    return ok({ runtime: services.studioBrowser.getRuntimeStatus(false) })
  })

  app.post(`${prefix}/studio/browser-runtime/probe`, async (request, reply) => {
    requireOperatorRole(request)
    return withStudioIdempotency(request, reply, services.db, 200, () => ({
      runtime: services.studioBrowser.getRuntimeStatus(true),
    }))
  })

  // ----- browser profiles (operator) -------------------------------------
  app.get(`${prefix}/studio/browser-profiles`, async (request, reply) => {
    requireOperatorRole(request)
    reply.header('Cache-Control', 'no-store')
    const query = parseWith(profileListQuerySchema, request.query ?? {})
    return ok({ items: services.studioBrowser.listProfiles(query) })
  })

  app.post(`${prefix}/studio/browser-profiles`, async (request, reply) => {
    requireOperatorRole(request)
    return withStudioIdempotency(request, reply, services.db, 201, () => {
      const body = parseWith(profileCreateSchema, request.body ?? {})
      return { profile: services.studioBrowser.createProfile(body) }
    })
  })

  app.get(`${prefix}/studio/browser-profiles/:pid`, async (request, reply) => {
    requireOperatorRole(request)
    reply.header('Cache-Control', 'no-store')
    const { pid } = request.params as { pid: string }
    return ok({ profile: services.studioBrowser.getProfile(pid) })
  })

  app.delete(`${prefix}/studio/browser-profiles/:pid`, async (request, reply) => {
    requireOperatorRole(request)
    const { pid } = request.params as { pid: string }
    return withStudioIdempotency(request, reply, services.db, 200, () => {
      services.studioBrowser.deleteProfile(pid)
      return { deleted: true }
    })
  })

  app.post(`${prefix}/studio/browser-profiles/:pid/clone`, async (request, reply) => {
    requireOperatorRole(request)
    const { pid } = request.params as { pid: string }
    return withStudioIdempotency(request, reply, services.db, 201, () => {
      const body = parseWith(profileCloneSchema, request.body ?? {})
      return { profile: services.studioBrowser.cloneProfile(pid, body) }
    })
  })

  // ----- workspace browsers (operator) -----------------------------------
  app.post(`${prefix}/studio/workspaces/:wid/browsers`, async (request, reply) => {
    requireOperatorRole(request)
    const { wid } = request.params as { wid: string }
    return withStudioIdempotency(request, reply, services.db, 201, async () => {
      const body = parseWith(createBrowserSchema, request.body ?? {})
      const browser = await runBrowser(() =>
        services.studioBrowser.createBrowser(wid, {
          ...(body.url === undefined ? {} : { url: body.url }),
          ...(body.projectId === undefined ? {} : { projectId: body.projectId }),
          ...(body.worktreePath === undefined ? {} : { worktreePath: body.worktreePath }),
          ...(body.conversationId === undefined ? {} : { conversationId: body.conversationId }),
          ...(body.ownerSessionId === undefined ? {} : { ownerSessionId: body.ownerSessionId }),
          ...(body.profileMode === undefined ? {} : { profileMode: body.profileMode }),
          ...(body.profileScope === undefined ? {} : { profileScope: body.profileScope }),
          ...(body.profileId === undefined ? {} : { profileId: body.profileId }),
          ...(body.keepProfileOnClose !== undefined
            ? { keepProfileOnClose: body.keepProfileOnClose }
            : body.keepOnClose !== undefined
              ? { keepProfileOnClose: body.keepOnClose }
              : {}),
          ...(body.allowLocalPreview === undefined ? {} : { allowLocalPreview: body.allowLocalPreview }),
          ...(body.allowSystemFallback === undefined ? {} : { allowSystemFallback: body.allowSystemFallback }),
          ...(body.viewport === undefined ? {} : { viewport: body.viewport }),
        }),
      )
      return { browser }
    })
  })

  app.get(`${prefix}/studio/workspaces/:wid/browsers`, async (request, reply) => {
    requireOperatorRole(request)
    reply.header('Cache-Control', 'no-store')
    const { wid } = request.params as { wid: string }
    const query = parseWith(includeClosedQuerySchema, request.query ?? {})
    const items = await runBrowser(() =>
      services.studioBrowser.listBrowsers(wid, { includeClosed: parseBooleanFlag(query.includeClosed) === true }),
    )
    return ok({ items })
  })

  app.get(`${prefix}/studio/browsers/:bid`, async (request, reply) => {
    requireOperatorRole(request)
    reply.header('Cache-Control', 'no-store')
    const { bid } = request.params as { bid: string }
    const browser = await runBrowser(() => services.studioBrowser.getBrowser(bid))
    return ok({ browser })
  })

  app.delete(`${prefix}/studio/browsers/:bid`, async (request, reply) => {
    requireOperatorRole(request)
    const { bid } = request.params as { bid: string }
    return withStudioIdempotency(request, reply, services.db, 200, async () => {
      const query = parseWith(closeBrowserQuerySchema, request.query ?? {})
      const browser = await runBrowser(() =>
        services.studioBrowser.closeBrowser(bid, { keepProfile: parseBooleanFlag(query.keepProfile) }),
      )
      return { browser, closed: true }
    })
  })

  app.delete(`${prefix}/studio/browsers/:bid/profile`, async (request, reply) => {
    requireOperatorRole(request)
    const { bid } = request.params as { bid: string }
    return withStudioIdempotency(request, reply, services.db, 200, async () => {
      await runBrowser(() => services.studioBrowser.clearBrowserProfile(bid))
      return { cleared: true }
    })
  })

  app.post(`${prefix}/studio/browsers/:bid/actions`, async (request, reply) => {
    requireOperatorRole(request)
    const { bid } = request.params as { bid: string }
    return withStudioIdempotency(request, reply, services.db, 200, async () => {
      const { runtimeInput } = parseBrowserActionBody(request.body ?? {})
      const outcome = await runBrowser(() => services.studioBrowser.act(bid, runtimeInput, 'operator'))
      return actionOutcomePayload(outcome)
    })
  })

  app.get(`${prefix}/studio/browsers/:bid/snapshot`, async (request, reply) => {
    requireOperatorRole(request)
    reply.header('Cache-Control', 'no-store')
    const { bid } = request.params as { bid: string }
    const query = parseWith(snapshotQuerySchema, request.query ?? {})
    const snapshot = await runBrowser(() => services.studioBrowser.snapshotBrowser(bid, query))
    return ok(snapshot)
  })

  app.get(`${prefix}/studio/browsers/:bid/screenshot`, async (request, reply) => {
    requireOperatorRole(request)
    const { bid } = request.params as { bid: string }
    return sendScreenshot(reply, services, bid)
  })

  app.get(`${prefix}/studio/browsers/:bid/live`, async (request, reply) => {
    requireOperatorRole(request)
    const { bid } = request.params as { bid: string }
    return sendLiveFrame(request, reply, services, bid)
  })

  app.get(`${prefix}/studio/browsers/:bid/records`, async (request, reply) => {
    requireOperatorRole(request)
    reply.header('Cache-Control', 'no-store')
    const { bid } = request.params as { bid: string }
    const query = parseWith(browserRecordsQuerySchema, request.query ?? {})
    const runtimeQuery: BrowserRecordsQuery = {
      ...(query.kind === undefined ? {} : { kind: query.kind }),
      ...(query.after === undefined ? {} : { after: query.after }),
      ...(query.limit === undefined ? {} : { limit: query.limit }),
    }
    return ok(await runBrowser(() => services.studioBrowser.records(bid, runtimeQuery)))
  })

  app.get(`${prefix}/studio/browsers/:bid/downloads`, async (request, reply) => {
    requireOperatorRole(request)
    reply.header('Cache-Control', 'no-store')
    const { bid } = request.params as { bid: string }
    const items = await runBrowser(() => services.studioBrowser.listDownloads(bid))
    return ok({ items })
  })

  app.get(`${prefix}/studio/browsers/:bid/tabs/:tabId/annotations`, async (request, reply) => {
    requireOperatorRole(request)
    reply.header('Cache-Control', 'no-store')
    const { bid, tabId } = request.params as { bid: string; tabId: string }
    const items = await runBrowser(() => services.studioBrowser.listAnnotations(bid, tabId))
    return ok({ items })
  })

  app.post(`${prefix}/studio/browsers/:bid/tabs/:tabId/annotations`, async (request, reply) => {
    requireOperatorRole(request)
    const { bid, tabId } = request.params as { bid: string; tabId: string }
    return withStudioIdempotency(request, reply, services.db, 201, async () => {
      const body = parseWith(operatorAnnotationSchema, request.body ?? {})
      const annotation = await runBrowser(() =>
        services.studioBrowser.createAnnotation(bid, tabId, body, 'operator'),
      )
      return { annotation }
    })
  })

  app.delete(`${prefix}/studio/browsers/:bid/annotations/:aid`, async (request, reply) => {
    requireOperatorRole(request)
    const { bid, aid } = request.params as { bid: string; aid: string }
    return withStudioIdempotency(request, reply, services.db, 200, async () => {
      await runBrowser(() => services.studioBrowser.deleteAnnotation(bid, aid, 'operator'))
      return { deleted: true }
    })
  })

  // ----- agent-control browser routes ------------------------------------
  app.get(`${prefix}/studio/agent-control/browser`, async (request, reply) => {
    const context = requireAgentWorkspace(request, services)
    reply.header('Cache-Control', 'no-store')
    const query = parseWith(includeClosedQuerySchema, request.query ?? {})
    const items = await runBrowser(() =>
      services.studioBrowser.listBrowsers(context.workspaceId, {
        includeClosed: parseBooleanFlag(query.includeClosed) === true,
      }),
    )
    return ok({ items })
  })

  app.get(`${prefix}/studio/agent-control/browser/:bid`, async (request, reply) => {
    const context = requireAgentBrowser(request, services)
    reply.header('Cache-Control', 'no-store')
    const browser = await runBrowser(() => services.studioBrowser.getBrowser(context.browserId))
    return ok({ browser })
  })

  app.post(`${prefix}/studio/agent-control/browser/:bid/actions`, async (request, reply) => {
    const context = requireAgentBrowser(request, services)
    return withStudioIdempotency(request, reply, services.db, 200, async () => {
      const { runtimeInput } = parseBrowserActionBody(request.body ?? {})
      const outcome = await runBrowser(() =>
        services.studioBrowser.act(context.browserId, runtimeInput, `agent:${context.sessionId}`),
      )
      return actionOutcomePayload(outcome)
    })
  })

  app.get(`${prefix}/studio/agent-control/browser/:bid/snapshot`, async (request, reply) => {
    const context = requireAgentBrowser(request, services)
    reply.header('Cache-Control', 'no-store')
    const query = parseWith(snapshotQuerySchema, request.query ?? {})
    const snapshot = await runBrowser(() => services.studioBrowser.snapshotBrowser(context.browserId, query))
    return ok(snapshot)
  })

  app.get(`${prefix}/studio/agent-control/browser/:bid/screenshot`, async (request, reply) => {
    const context = requireAgentBrowser(request, services)
    return sendScreenshot(reply, services, context.browserId)
  })

  app.get(`${prefix}/studio/agent-control/browser/:bid/live`, async (request, reply) => {
    const context = requireAgentBrowser(request, services)
    return sendLiveFrame(request, reply, services, context.browserId)
  })

  app.get(`${prefix}/studio/agent-control/browser/:bid/records`, async (request, reply) => {
    const context = requireAgentBrowser(request, services)
    reply.header('Cache-Control', 'no-store')
    const query = parseWith(browserRecordsQuerySchema, request.query ?? {})
    const runtimeQuery: BrowserRecordsQuery = {
      ...(query.kind === undefined ? {} : { kind: query.kind }),
      ...(query.after === undefined ? {} : { after: query.after }),
      ...(query.limit === undefined ? {} : { limit: query.limit }),
    }
    return ok(await runBrowser(() => services.studioBrowser.records(context.browserId, runtimeQuery)))
  })

  app.get(`${prefix}/studio/agent-control/browser/:bid/downloads`, async (request, reply) => {
    const context = requireAgentBrowser(request, services)
    reply.header('Cache-Control', 'no-store')
    const items = await runBrowser(() => services.studioBrowser.listDownloads(context.browserId))
    return ok({ items })
  })

  app.get(`${prefix}/studio/agent-control/browser/:bid/tabs/:tabId/annotations`, async (request, reply) => {
    const context = requireAgentBrowser(request, services)
    reply.header('Cache-Control', 'no-store')
    const { tabId } = request.params as { tabId: string }
    const items = await runBrowser(() => services.studioBrowser.listAnnotations(context.browserId, tabId))
    return ok({ items })
  })

  app.post(`${prefix}/studio/agent-control/browser/:bid/tabs/:tabId/annotations`, async (request, reply) => {
    const context = requireAgentBrowser(request, services)
    const { tabId } = request.params as { tabId: string }
    return withStudioIdempotency(request, reply, services.db, 201, async () => {
      const body = parseWith(agentAnnotationSchema, request.body ?? {})
      const annotation = await runBrowser(() =>
        services.studioBrowser.createAnnotation(
          context.browserId,
          tabId,
          body,
          `agent:${context.sessionId}`,
        ),
      )
      return { annotation }
    })
  })
}

// Keep unused import types referenced for clarity when extending the schema.
export type _BrowserV2RouteOptionTypes = {
  create?: BrowserCreateOptions
}
