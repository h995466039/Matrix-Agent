import { randomUUID } from 'node:crypto'
import type { FastifyInstance, HTTPMethods } from 'fastify'
import type { RelayServices } from '../../routes/types.js'
import type { StudioToolCallCategory } from '../../types/studio.js'
import { ApiError } from '../../errors.js'
import { redactRuntimeText } from '../../logs.js'
import { parseJson } from '../../util.js'
import type {
  SessionToolCallContext,
  SessionToolDefinition,
  SessionToolExecutor,
} from './contract.js'

export const STUDIO_API_PREFIX = '/api/v1'

export type JsonSchema = Record<string, unknown>

export interface StudioToolErrorOptions {
  messageEn?: string
  details?: unknown
}

/**
 * Error thrown by the Studio session tool executor. The message always starts
 * with `[CODE]` so the gateway and the model can recover the machine code even
 * when only `error.message` is forwarded.
 */
export class StudioToolError extends Error {
  readonly code: string
  readonly statusCode: number
  readonly messageEn?: string
  readonly details?: unknown
  readonly rawMessage: string

  constructor(statusCode: number, code: string, message: string, options: StudioToolErrorOptions = {}) {
    super(`[${code}] ${message}`)
    this.name = 'StudioToolError'
    this.rawMessage = message
    this.statusCode = statusCode
    this.code = code
    if (options.messageEn !== undefined) this.messageEn = options.messageEn
    if (options.details !== undefined) this.details = options.details
  }
}

// ---------------------------------------------------------------------------
// JSON Schema builders (all tool definitions are plain JSON Schema objects)
// ---------------------------------------------------------------------------

export interface StringSchemaOptions {
  minLength?: number
  maxLength?: number
  pattern?: string
  default?: string
}

export function S(description: string, options: StringSchemaOptions = {}): JsonSchema {
  return {
    type: 'string',
    description,
    ...(options.minLength !== undefined ? { minLength: options.minLength } : {}),
    ...(options.maxLength !== undefined ? { maxLength: options.maxLength } : {}),
    ...(options.pattern !== undefined ? { pattern: options.pattern } : {}),
    ...(options.default !== undefined ? { default: options.default } : {}),
  }
}

export function E(values: readonly string[], description: string, options: StringSchemaOptions = {}): JsonSchema {
  return {
    ...S(description, options),
    enum: [...values],
  }
}

export interface NumberSchemaOptions {
  minimum?: number
  maximum?: number
  default?: number
}

export function I(description: string, options: NumberSchemaOptions = {}): JsonSchema {
  return {
    type: 'integer',
    description,
    ...(options.minimum !== undefined ? { minimum: options.minimum } : {}),
    ...(options.maximum !== undefined ? { maximum: options.maximum } : {}),
    ...(options.default !== undefined ? { default: options.default } : {}),
  }
}

export function Num(description: string, options: NumberSchemaOptions = {}): JsonSchema {
  return {
    type: 'number',
    description,
    ...(options.minimum !== undefined ? { minimum: options.minimum } : {}),
    ...(options.maximum !== undefined ? { maximum: options.maximum } : {}),
    ...(options.default !== undefined ? { default: options.default } : {}),
  }
}

export function B(description: string, options: { default?: boolean } = {}): JsonSchema {
  return {
    type: 'boolean',
    description,
    ...(options.default !== undefined ? { default: options.default } : {}),
  }
}

export function A(
  items: JsonSchema,
  description: string,
  options: { minItems?: number; maxItems?: number; default?: unknown } = {},
): JsonSchema {
  return {
    type: 'array',
    description,
    items,
    ...(options.minItems !== undefined ? { minItems: options.minItems } : {}),
    ...(options.maxItems !== undefined ? { maxItems: options.maxItems } : {}),
    ...(options.default !== undefined ? { default: options.default } : {}),
  }
}

export function O(
  description: string,
  properties: Record<string, JsonSchema>,
  required: readonly string[] = [],
): JsonSchema {
  return {
    type: 'object',
    description,
    properties,
    required: [...required],
    additionalProperties: false,
  }
}

export function nullable(schema: JsonSchema): JsonSchema {
  return {
    ...(typeof schema.description === 'string' ? { description: schema.description } : {}),
    anyOf: [schema, { type: 'null' }],
  }
}

export const TARGET_KINDS = ['model', 'engine', 'agent', 'bot', 'team'] as const
export const HARNESSES = ['PI', 'DSH', 'OPENCODE'] as const
export const TREE_MODES = ['base', 'space'] as const

export function targetKeySchema(description = '目标引用：kind + id + version。'): JsonSchema {
  return O(
    description,
    {
      kind: E(TARGET_KINDS, '目标类型：model / engine / agent / bot / team。'),
      id: S('目标 ID。', { minLength: 1, maxLength: 128 }),
      version: I('目标版本号（正整数）。', { minimum: 1 }),
    },
    ['kind', 'id', 'version'],
  )
}

export function optionalTargetKeySchema(description: string): JsonSchema {
  return targetKeySchema(description)
}

// ---------------------------------------------------------------------------
// Strict runtime argument validation against the declared JSON Schema
// ---------------------------------------------------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function checkSchema(schema: JsonSchema, value: unknown, path: string): string | null {
  if (Array.isArray(schema.anyOf)) {
    for (const candidate of schema.anyOf) {
      if (isPlainObject(candidate) && checkSchema(candidate, value, path) === null) return null
    }
    return '取值不符合允许的类型'
  }
  const type = schema.type
  if (type === 'null') {
    return value === null ? null : '必须是 null'
  }
  if (type === 'string') {
    if (typeof value !== 'string') return '必须是字符串'
    if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
      return `必须是以下之一：${schema.enum.join(', ')}`
    }
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      return `长度不能少于 ${schema.minLength}`
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      return `长度不能超过 ${schema.maxLength}`
    }
    if (typeof schema.pattern === 'string') {
      try {
        if (!new RegExp(schema.pattern).test(value)) return `格式不匹配 ${schema.pattern}`
      } catch {
        // Invalid pattern in schema definition is ignored at runtime.
      }
    }
    return null
  }
  if (type === 'integer' || type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) return '必须是数字'
    if (type === 'integer' && !Number.isInteger(value)) return '必须是整数'
    if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
      return `必须是以下之一：${schema.enum.join(', ')}`
    }
    if (typeof schema.minimum === 'number' && value < schema.minimum) return `不能小于 ${schema.minimum}`
    if (typeof schema.maximum === 'number' && value > schema.maximum) return `不能大于 ${schema.maximum}`
    return null
  }
  if (type === 'boolean') {
    if (typeof value !== 'boolean') return '必须是布尔值'
    return null
  }
  if (type === 'array') {
    if (!Array.isArray(value)) return '必须是数组'
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      return `至少需要 ${schema.minItems} 项`
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      return `最多允许 ${schema.maxItems} 项`
    }
    const items = isPlainObject(schema.items) ? (schema.items as JsonSchema) : undefined
    if (items) {
      for (let index = 0; index < value.length; index += 1) {
        const issue = checkSchema(items, value[index], `${path}[${index}]`)
        if (issue) return `第 ${index} 项无效：${issue}`
      }
    }
    return null
  }
  if (type === 'object') {
    if (!isPlainObject(value)) return '必须是对象'
    const properties = isPlainObject(schema.properties)
      ? (schema.properties as Record<string, JsonSchema>)
      : {}
    const required = Array.isArray(schema.required) ? (schema.required as string[]) : []
    for (const key of required) {
      if (!Object.prototype.hasOwnProperty.call(value, key) || value[key] === undefined) {
        return `缺少必填字段 ${key}`
      }
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!Object.prototype.hasOwnProperty.call(properties, key)) return `不支持的参数 ${key}`
      }
    }
    for (const [key, subSchema] of Object.entries(properties)) {
      if (!Object.prototype.hasOwnProperty.call(value, key) || value[key] === undefined) continue
      const issue = checkSchema(subSchema, value[key], `${path}.${key}`)
      if (issue) return `${key}: ${issue}`
    }
    return null
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    return `必须是以下之一：${schema.enum.join(', ')}`
  }
  return null
}

export function validateSchema(schema: JsonSchema, value: unknown, path = 'args'): void {
  const issue = checkSchema(schema, value, path)
  if (issue) {
    throw new StudioToolError(400, 'TOOL_ARGUMENT_INVALID', `参数 ${path} 无效：${issue}`, {
      details: { path, reason: issue },
    })
  }
}

// ---------------------------------------------------------------------------
// Tool definition helpers
// ---------------------------------------------------------------------------

export function sanitizeSummaryText(value: unknown, maxLength = 120): string {
  const flat = String(value ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (flat.length <= maxLength) return flat
  return `${flat.slice(0, Math.max(1, maxLength - 1))}…`
}

export function summarizeArgs(args: Record<string, unknown>, keys: string[], maxLength = 160): string {
  const parts: string[] = []
  for (const key of keys) {
    const value = args[key]
    if (value === undefined || value === null || value === '') continue
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      parts.push(`${key}=${sanitizeSummaryText(value, 60)}`)
    } else if (Array.isArray(value)) {
      parts.push(`${key}[${value.length}]`)
    } else if (typeof value === 'object') {
      parts.push(`${key}={…}`)
    }
    if (parts.join(' ').length > maxLength) break
  }
  return sanitizeSummaryText(parts.join(' '), maxLength)
}

export type ToolArgs = Record<string, unknown>
export type ToolHandler = (args: ToolArgs, rt: ToolRuntime) => Promise<unknown> | unknown

export interface StudioToolSpec {
  definition: SessionToolDefinition
  handler: ToolHandler
}

export interface DefineToolInput {
  name: string
  title: string
  description: string
  category: StudioToolCallCategory
  properties?: Record<string, JsonSchema>
  required?: readonly string[]
  summarize?: (args: Record<string, unknown>) => string
  handler: ToolHandler
}

export function defineTool(input: DefineToolInput): StudioToolSpec {
  const inputSchema: Record<string, unknown> = {
    type: 'object',
    properties: input.properties ?? {},
    required: [...(input.required ?? [])],
    additionalProperties: false,
  }
  const definition: SessionToolDefinition = {
    name: input.name,
    title: input.title,
    description: input.description,
    category: input.category,
    inputSchema,
    ...(input.summarize ? { summarize: input.summarize } : {}),
  }
  return { definition, handler: input.handler }
}

// ---------------------------------------------------------------------------
// Shared text helpers
// ---------------------------------------------------------------------------

export function capText(value: unknown, maxLength: number): { text: string; truncated: boolean } {
  const text = typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value)
  if (text.length <= maxLength) return { text, truncated: false }
  return { text: text.slice(0, maxLength), truncated: true }
}

export function capRedactedText(
  value: unknown,
  maxLength: number,
  authToken: string,
): { text: string; truncated: boolean } {
  const raw = typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value)
  const redacted = redactRuntimeText(raw, authToken)
  if (redacted.length <= maxLength) return { text: redacted, truncated: false }
  return { text: redacted.slice(0, maxLength), truncated: true }
}

export function optionalStringArg(args: ToolArgs, key: string): string | undefined {
  const value = args[key]
  if (typeof value !== 'string') return undefined
  return value
}

export function trimmedStringArg(args: ToolArgs, key: string): string {
  const value = args[key]
  return typeof value === 'string' ? value.trim() : ''
}

export function hasArg(args: ToolArgs, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(args, key) && args[key] !== undefined
}

// ---------------------------------------------------------------------------
// Runtime passed to every handler
// ---------------------------------------------------------------------------

export interface MemberProjectRow {
  projectId: string
  code: string
  name: string
  path: string
  branch: string
  worktreeRoot: string | null
  allowedHarnesses: string[]
  defaultAgentId: string | null
  writerLock: string | null
}

interface RawMemberProjectRow {
  projectId: string
  code: string
  name: string
  path: string
  branch: string | null
  worktree_root: string | null
  allowed_harnesses_json: string | null
  default_agent_id: string | null
  writer_lock: string | null
}

export interface RequestOptions {
  query?: Record<string, string | number | boolean | null | undefined>
  body?: unknown
  idempotencyKey?: string
}

export class ToolRuntime {
  constructor(
    readonly app: FastifyInstance,
    readonly services: RelayServices,
    readonly context: SessionToolCallContext,
  ) {}

  get db() {
    return this.services.db
  }

  get authToken(): string {
    return this.services.env.authToken
  }

  get conversationId(): string {
    return this.context.conversationId
  }

  expectedLocationId(args: ToolArgs): string | undefined {
    const supplied = trimmedStringArg(args, 'expectedLocationId')
    const approved = this.context.approvedLocationId
    if (supplied && approved && supplied !== approved) {
      throw new StudioToolError(409, 'VERSION_CONFLICT', '请求与审批对应的工作树不一致，请重新核对。')
    }
    return approved || supplied || undefined
  }

  async request<T>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
    const upper = method.toUpperCase()
    const queryEntries = Object.entries(options.query ?? {}).filter(
      ([, value]) => value !== undefined && value !== null && value !== '',
    )
    const query = new URLSearchParams()
    for (const [key, value] of queryEntries) query.set(key, String(value))
    const queryString = query.toString()
    const url = `${STUDIO_API_PREFIX}${path}${queryString ? `?${queryString}` : ''}`
    const headers: Record<string, string> = {}
    if (this.services.env.authToken) {
      headers.authorization = `Bearer ${this.services.env.authToken}`
    }
    if (upper !== 'GET' && upper !== 'HEAD') {
      headers['idempotency-key'] = options.idempotencyKey ?? `tool-${randomUUID()}`
    }
    let response
    try {
      response = await this.app.inject({
        method: upper as HTTPMethods,
        url,
        headers,
        ...(options.body !== undefined ? { payload: options.body as never } : {}),
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new StudioToolError(
        502,
        'TOOL_REQUEST_FAILED',
        `内部请求 ${upper} ${path} 失败：${redactRuntimeText(message, this.authToken)}`,
      )
    }
    let parsed: unknown
    try {
      parsed = response.body ? JSON.parse(response.body) : undefined
    } catch {
      parsed = undefined
    }
    const envelope = isPlainObject(parsed) ? parsed : undefined
    if (response.statusCode >= 200 && response.statusCode < 300 && envelope?.ok === true) {
      return envelope.data as T
    }
    if (envelope && isPlainObject(envelope.error)) {
      const rawError = envelope.error
      const code =
        typeof rawError.code === 'string' && rawError.code.trim()
          ? rawError.code.trim()
          : `HTTP_${response.statusCode}`
      const message =
        typeof rawError.message === 'string' && rawError.message.trim()
          ? rawError.message
          : typeof rawError.messageEn === 'string' && rawError.messageEn.trim()
            ? rawError.messageEn
            : `请求失败（HTTP ${response.statusCode}）`
      throw new StudioToolError(response.statusCode, code, message, {
        ...(typeof rawError.messageEn === 'string' ? { messageEn: rawError.messageEn } : {}),
        ...(rawError.details !== undefined ? { details: rawError.details } : {}),
      })
    }
    throw new StudioToolError(
      response.statusCode || 502,
      `HTTP_${response.statusCode || 502}`,
      `内部请求 ${upper} ${path} 失败（HTTP ${response.statusCode}）。`,
      { details: { bodyPreview: capText(response.body, 800).text } },
    )
  }

  memberProjects(): MemberProjectRow[] {
    let rows: RawMemberProjectRow[]
    try {
      rows = this.db
        .prepare(
          `SELECT m.project_id AS projectId, p.code AS code, p.name AS name, p.path AS path,
                  p.branch AS branch, p.worktree_root AS worktree_root,
                  p.allowed_harnesses_json AS allowed_harnesses_json,
                  p.default_agent_id AS default_agent_id, p.writer_lock AS writer_lock
           FROM work_conversation_members m
           JOIN projects p ON p.id = m.project_id
           WHERE m.work_conversation_id = ? AND m.state = 'active'
           ORDER BY m.created_at ASC, m.rowid ASC`,
        )
        .all(this.conversationId) as unknown as RawMemberProjectRow[]
    } catch {
      return []
    }
    return rows.map((row) => ({
      projectId: row.projectId,
      code: row.code,
      name: row.name,
      path: row.path,
      branch: row.branch ?? '',
      worktreeRoot: row.worktree_root,
      allowedHarnesses: parseJson<string[]>(row.allowed_harnesses_json, []),
      defaultAgentId: row.default_agent_id,
      writerLock: row.writer_lock,
    }))
  }

  memberProjectIds(): string[] {
    return this.memberProjects().map((project) => project.projectId)
  }

  requireMemberProject(projectId: string): MemberProjectRow {
    const wanted = projectId.trim()
    const member = this.memberProjects().find((project) => project.projectId === wanted)
    if (!member) {
      const allowedProjectIds = this.memberProjectIds()
      throw new StudioToolError(
        403,
        'TOOL_SCOPE_DENIED',
        `项目 ${wanted} 不在当前会话 ${this.conversationId} 的成员项目中。`,
        {
          messageEn: `Project ${wanted} is not a member project of conversation ${this.conversationId}.`,
          details: { conversationId: this.conversationId, projectId: wanted, allowedProjectIds },
        },
      )
    }
    return member
  }

  /**
   * Resolve an optional projectId. Explicit IDs must be active members of the
   * current conversation; omitted IDs are only auto-filled when the
   * conversation has exactly one member project.
   */
  resolveProjectId(raw: unknown, options: { auto?: boolean } = {}): string {
    if (typeof raw === 'string' && raw.trim()) {
      return this.requireMemberProject(raw.trim()).projectId
    }
    if (raw !== undefined && raw !== null && typeof raw !== 'string') {
      throw new StudioToolError(400, 'TOOL_ARGUMENT_INVALID', 'projectId 必须是字符串。')
    }
    if (options.auto === false) {
      throw new StudioToolError(400, 'TOOL_ARGUMENT_INVALID', 'projectId 必填。')
    }
    const members = this.memberProjects()
    if (members.length === 0) {
      throw new StudioToolError(
        422,
        'TOOL_SCOPE_DENIED',
        `当前会话 ${this.conversationId} 未关联任何项目，无法自动确定 projectId。`,
        {
          messageEn: 'The conversation has no member projects; projectId cannot be auto-resolved.',
          details: { conversationId: this.conversationId },
        },
      )
    }
    if (members.length > 1) {
      throw new StudioToolError(
        400,
        'TOOL_ARGUMENT_INVALID',
        `projectId 必填：当前会话有 ${members.length} 个成员项目。`,
        { details: { conversationId: this.conversationId, allowedProjectIds: members.map((m) => m.projectId) } },
      )
    }
    return members[0]!.projectId
  }

  async getConversationRevision(conversationId = this.conversationId): Promise<number> {
    const data = await this.request<{ conversation?: { revision?: number } }>(
      'GET',
      `/conversations/${encodeURIComponent(conversationId)}`,
    )
    const revision = data?.conversation?.revision
    if (typeof revision !== 'number') {
      throw new StudioToolError(502, 'TOOL_UNEXPECTED_RESPONSE', '读取会话版本失败：响应缺少 conversation.revision。')
    }
    return revision
  }

  async getSpaceItem(spaceId: string): Promise<Record<string, unknown>> {
    const data = await this.request<{ item: Record<string, unknown> }>(
      'GET',
      `/studio/spaces/${encodeURIComponent(spaceId)}`,
    )
    return data.item
  }

  async getWorkflowItem(workflowId: string): Promise<Record<string, unknown>> {
    const data = await this.request<{ item: Record<string, unknown> }>(
      'GET',
      `/studio/workflows/${encodeURIComponent(workflowId)}`,
    )
    return data.item
  }

  async getAutomationItem(automationId: string): Promise<Record<string, unknown>> {
    const data = await this.request<{ item: Record<string, unknown> }>(
      'GET',
      `/studio/automations/${encodeURIComponent(automationId)}`,
    )
    return data.item
  }
}

// ---------------------------------------------------------------------------
// Executor creation
// ---------------------------------------------------------------------------

function redactDetails(value: unknown, token: string, depth = 0): unknown {
  if (depth > 5) return '[truncated]'
  if (typeof value === 'string') return redactRuntimeText(value, token)
  if (Array.isArray(value)) {
    return value.slice(0, 60).map((entry) => redactDetails(entry, token, depth + 1))
  }
  if (isPlainObject(value)) {
    const output: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value).slice(0, 60)) {
      output[key] = redactDetails(entry, token, depth + 1)
    }
    return output
  }
  return value
}

function redactToolError(error: StudioToolError, token: string): StudioToolError {
  const message = redactRuntimeText(error.rawMessage, token)
  const messageEn = error.messageEn === undefined ? undefined : redactRuntimeText(error.messageEn, token)
  const details = error.details === undefined ? undefined : redactDetails(error.details, token)
  return new StudioToolError(error.statusCode, error.code, message, {
    ...(messageEn !== undefined ? { messageEn } : {}),
    ...(details !== undefined ? { details } : {}),
  })
}

export function createStudioToolExecutor(
  app: FastifyInstance,
  services: RelayServices,
  specs: StudioToolSpec[],
): { definitions: SessionToolDefinition[]; executor: SessionToolExecutor } {
  const byName = new Map<string, StudioToolSpec>()
  const definitions: SessionToolDefinition[] = []
  for (const spec of specs) {
    if (byName.has(spec.definition.name)) {
      throw new Error(`Duplicate Studio session tool definition: ${spec.definition.name}`)
    }
    byName.set(spec.definition.name, spec)
    definitions.push(spec.definition)
  }
  const executor: SessionToolExecutor = {
    async execute(toolName, args, context) {
      const spec = byName.get(toolName)
      if (!spec) {
        throw new StudioToolError(404, 'TOOL_NOT_FOUND', `未知的 Studio 会话工具：${toolName}`, {
          details: { toolName, available: [...byName.keys()].sort() },
        })
      }
      try {
        validateSchema(spec.definition.inputSchema, args, 'args')
        const runtime = new ToolRuntime(app, services, context)
        return await spec.handler(args ?? {}, runtime)
      } catch (error) {
        if (error instanceof StudioToolError) {
          throw redactToolError(error, services.env.authToken)
        }
        if (error instanceof ApiError) {
          const translated = new StudioToolError(error.statusCode, error.code, error.message, {
            messageEn: error.messageEn,
            details: error.details,
          })
          throw redactToolError(translated, services.env.authToken)
        }
        const message = error instanceof Error ? error.message : String(error)
        throw new StudioToolError(500, 'TOOL_EXECUTION_FAILED', redactRuntimeText(message, services.env.authToken), {
          details: { toolName },
        })
      }
    },
  }
  return { definitions, executor }
}
