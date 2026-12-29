import type { RelayDatabase } from '../../db.js'
import { ApiError, type ErrorCode } from '../../errors.js'
import { makeId, nowIso, parseJson } from '../../util.js'
import {
  invokeMcpTool,
  McpClientError,
  resolveMcpCredential,
  type McpToolCallResult,
} from '../mcp-client.js'
import { ensureStudioSkillSchema, redactMcpExcerpt } from '../skills.js'
import type {
  SessionExternalToolDescriptor,
  SessionExternalToolRuntime,
  SessionToolScope,
  SessionToolTargetScope,
} from './contract.js'

const MAX_EXTERNAL_TOOLS = 64
const MAX_MODEL_OUTPUT_CHARS = 32_000
const MCP_PREVIEW_MAX_CHARS = 16_000
const MCP_ERROR_MAX_CHARS = 1_000
const MCP_DEFAULT_TIMEOUT_MS = 5_000
const MCP_MIN_TIMEOUT_MS = 50
const MCP_MAX_TIMEOUT_MS = 60_000
const REDACTED = '***'

interface McpServerRow {
  id: string
  version: number
  name: string
  transport: 'stdio' | 'http'
  command: string | null
  args_json: string
  url: string | null
  credential_ref: string | null
  enabled: number
  connection_revision: number
  tools_revision: number
  tools_json: string
  project_id: string | null
  target_json: string | null
  created_at: string
  updated_at: string
}

interface StoredTool {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  allowed: boolean
}

interface MountedTool {
  descriptor: SessionExternalToolDescriptor
  server: McpServerRow
}

interface MountedServer {
  server: McpServerRow
  serverKey: string
  tools: Array<{ exposedName: string; remoteName: string; descriptor: SessionExternalToolDescriptor }>
}

interface AuditRow {
  id: string
  serverId: string
  tool: string
  argumentsJson: string
  targetJson: string
  projectIdsJson: string
  expectedVersion: number
  toolsRevision: number
  connectionRevision: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function mcpTimeoutMs(): number {
  const raw = Number(process.env.MATRIX_STUDIO_MCP_TIMEOUT_MS)
  if (Number.isFinite(raw) && raw > 0) {
    return Math.min(Math.max(Math.trunc(raw), MCP_MIN_TIMEOUT_MS), MCP_MAX_TIMEOUT_MS)
  }
  return MCP_DEFAULT_TIMEOUT_MS
}

function sanitizeSlug(value: string, maxLength: number): string {
  const slug = String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '')
  if (!slug) return 'tool'
  return slug.slice(0, maxLength).replace(/[_-]+$/g, '') || 'tool'
}

function shortSuffix(serverId: string): string {
  return String(serverId ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .slice(-6) || 'srv'
}

function parseStoredTools(raw: string): StoredTool[] {
  const parsed = parseJson<unknown>(raw, [])
  if (!Array.isArray(parsed)) return []
  const tools: StoredTool[] = []
  for (const entry of parsed) {
    if (!isRecord(entry) || typeof entry.name !== 'string' || !entry.name.trim()) continue
    const inputSchema = isRecord(entry.inputSchema)
      ? entry.inputSchema
      : { type: 'object', properties: {} }
    tools.push({
      name: entry.name.trim(),
      description: typeof entry.description === 'string' ? entry.description : '',
      inputSchema,
      allowed: entry.allowed === true,
    })
  }
  return tools
}

function parseTargetScope(raw: string | null): SessionToolTargetScope | null {
  if (!raw) return null
  const parsed = parseJson<unknown>(raw, null)
  if (!isRecord(parsed)) return null
  if (typeof parsed.kind !== 'string' || typeof parsed.id !== 'string') return null
  if (!parsed.kind.trim() || !parsed.id.trim()) return null
  return {
    kind: parsed.kind.trim(),
    id: parsed.id.trim(),
    ...(typeof parsed.version === 'number' && Number.isFinite(parsed.version)
      ? { version: Math.trunc(parsed.version) }
      : {}),
  }
}

function sanitizeInline(value: string, maxChars: number): string {
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  return cleaned.length > maxChars ? `${cleaned.slice(0, Math.max(0, maxChars - 1))}…` : cleaned
}

function sanitizeDescription(value: string): string {
  const cleaned = value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g, ' ')
    .trim()
  return cleaned.length > 1024 ? `${cleaned.slice(0, 1023)}…` : cleaned
}

function boundedSchema(value: Record<string, unknown>): Record<string, unknown> {
  let serialized: string
  try {
    serialized = JSON.stringify(value)
  } catch {
    return { type: 'object', properties: {} }
  }
  if (typeof serialized !== 'string' || serialized.length > 16_000) {
    return { type: 'object', properties: {} }
  }
  if (!isRecord(value) || typeof value.type !== 'string') {
    return { type: 'object', properties: {} }
  }
  return value
}

function redactSensitiveArgs(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[DEPTH_LIMIT]'
  if (value === null || typeof value !== 'object') {
    return typeof value === 'string' ? redactMcpExcerpt(value) : value
  }
  if (Array.isArray(value)) return value.slice(0, 100).map((entry) => redactSensitiveArgs(entry, depth + 1))
  const output: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>).slice(0, 100)) {
    output[key] = /password|passwd|secret|token|authorization|api[_-]?key|private[_-]?key|credential/i.test(key)
      ? REDACTED
      : redactSensitiveArgs(entry, depth + 1)
  }
  return output
}

function sanitizeText(text: string, secrets: string[]): string {
  let output = text
  for (const secret of secrets) {
    if (typeof secret !== 'string' || secret.length < 4) continue
    output = output.split(secret).join(REDACTED)
  }
  return redactMcpExcerpt(output)
}

function formatMcpResult(result: McpToolCallResult): string {
  const parts: string[] = []
  const stringify = (value: unknown): string => {
    if (typeof value === 'string') return value
    try {
      const serialized = JSON.stringify(value)
      return typeof serialized === 'string' ? serialized : String(value)
    } catch {
      return String(value)
    }
  }
  if (Array.isArray(result.content)) {
    for (const item of result.content) {
      if (typeof item === 'string') {
        parts.push(item)
        continue
      }
      if (isRecord(item)) {
        if (item.type === 'text' && typeof item.text === 'string') {
          parts.push(item.text)
          continue
        }
        if (
          item.type === 'resource' &&
          isRecord(item.resource) &&
          typeof item.resource.text === 'string'
        ) {
          parts.push(item.resource.text)
          continue
        }
        if (typeof item.text === 'string') {
          parts.push(item.text)
          continue
        }
        parts.push(stringify(item))
        continue
      }
      if (item !== null && item !== undefined) parts.push(String(item))
    }
  } else if (typeof result.content === 'string') {
    parts.push(result.content)
  }
  if (parts.length === 0 && result.structuredContent !== undefined) {
    parts.push(stringify(result.structuredContent))
  }
  if (parts.length === 0) parts.push(stringify(result.raw ?? {}))
  return parts.join('\n')
}

function truncate(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars)}\n…`
}

/**
 * Mounts operator-authorized external MCP tools into the per-generation tool
 * gateway. Servers are filtered by enabled state, resolved credentials,
 * project scope and (when configured) Studio target scope. Tool names are
 * deterministically sanitized and prefixed `mcp__<server>__<tool>`; the bridge
 * exposes them to models as `studio_mcp__<server>__<tool>`.
 */
export class StudioExternalMcpToolRuntime implements SessionExternalToolRuntime {
  private readonly db: RelayDatabase
  private readonly timeoutMs: number

  constructor(db: RelayDatabase, options: { timeoutMs?: number } = {}) {
    this.db = db
    ensureStudioSkillSchema(db)
    this.timeoutMs =
      typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? Math.max(1, Math.trunc(options.timeoutMs))
        : mcpTimeoutMs()
  }

  private serverRows(): McpServerRow[] {
    return this.db
      .prepare(
        `SELECT * FROM studio_mcp_servers
         WHERE enabled = 1
         ORDER BY created_at ASC, id ASC`,
      )
      .all() as unknown as McpServerRow[]
  }

  private availableServers(scope: SessionToolScope): McpServerRow[] {
    const projectIds = new Set(scope.projectIds)
    const rows: McpServerRow[] = []
    for (const row of this.serverRows()) {
      if (Number(row.enabled) !== 1) continue
      if (row.project_id && !projectIds.has(row.project_id)) continue
      const target = parseTargetScope(row.target_json)
      if (target) {
        if (!scope.target) continue
        if (scope.target.kind !== target.kind || scope.target.id !== target.id) continue
      }
      const credential = resolveMcpCredential(row.credential_ref ?? null)
      if (credential.state === 'missing') continue
      const tools = parseStoredTools(row.tools_json).filter((tool) => tool.allowed)
      if (tools.length === 0) continue
      rows.push(row)
    }
    return rows
  }

  private mountedServers(scope: SessionToolScope): MountedServer[] {
    const mounted: MountedServer[] = []
    const usedServerKeys = new Set<string>()
    let total = 0
    for (const server of this.availableServers(scope)) {
      if (total >= MAX_EXTERNAL_TOOLS) break
      // Keep `studio_` + `mcp__<server>__<tool>` within OpenAI's 64-char limit.
      let serverKey = sanitizeSlug(server.name || server.id, 18)
      if (usedServerKeys.has(serverKey)) {
        const base = serverKey.slice(0, Math.max(2, 18 - 7)).replace(/[_-]+$/g, '') || 'srv'
        serverKey = `${base}_${shortSuffix(server.id)}`
      }
      let attempt = 2
      while (usedServerKeys.has(serverKey)) {
        const tail = `_${attempt}`
        serverKey = `${serverKey.slice(0, Math.max(2, 18 - tail.length))}${tail}`
        attempt += 1
      }
      usedServerKeys.add(serverKey)
      const usedToolNames = new Set<string>()
      const tools: MountedServer['tools'] = []
      for (const tool of parseStoredTools(server.tools_json)) {
        if (!tool.allowed) continue
        if (total + tools.length >= MAX_EXTERNAL_TOOLS) break
        let toolSlug = sanitizeSlug(tool.name, 30)
        let suffix = 2
        while (usedToolNames.has(toolSlug)) {
          const tail = `_${suffix}`
          toolSlug = `${toolSlug.slice(0, Math.max(2, 30 - tail.length))}${tail}`
          suffix += 1
        }
        usedToolNames.add(toolSlug)
        const exposedName = `mcp__${serverKey}__${toolSlug}`
        const descriptionText = tool.description.trim()
          ? `External MCP tool from "${server.name}" (${tool.name}). ${tool.description}`
          : `External MCP tool "${tool.name}" from server "${server.name}".`
        const descriptor: SessionExternalToolDescriptor = {
          name: exposedName,
          title: sanitizeInline(`${server.name} · ${tool.name}`, 120),
          description: sanitizeDescription(descriptionText),
          category: 'execute',
          inputSchema: boundedSchema(tool.inputSchema),
          summarize: () => sanitizeInline(`调用外部 MCP 工具 ${server.name} · ${tool.name}`, 300),
          serverId: server.id,
          serverName: sanitizeInline(server.name, 80),
          remoteName: tool.name,
        }
        tools.push({ exposedName, remoteName: tool.name, descriptor })
      }
      if (tools.length > 0) {
        mounted.push({ server, serverKey, tools })
        total += tools.length
      }
    }
    return mounted
  }

  private findMounted(scope: SessionToolScope, exposedName: string): MountedTool | null {
    for (const server of this.mountedServers(scope)) {
      for (const tool of server.tools) {
        if (tool.exposedName === exposedName) {
          return { descriptor: tool.descriptor, server: server.server }
        }
      }
    }
    return null
  }

  listTools(scope: SessionToolScope): SessionExternalToolDescriptor[] {
    const result: SessionExternalToolDescriptor[] = []
    for (const server of this.mountedServers(scope)) {
      for (const tool of server.tools) result.push(tool.descriptor)
    }
    return result
  }

  resolveTool(scope: SessionToolScope, exposedName: string): SessionExternalToolDescriptor | null {
    return this.findMounted(scope, exposedName)?.descriptor ?? null
  }

  private writeAuditStart(scope: SessionToolScope, input: AuditRow): void {
    try {
      const now = nowIso()
      this.db
        .prepare(
          `INSERT INTO studio_mcp_calls(
            id, cid, server_id, call_id, expected_server_version, tools_revision,
            connection_revision, tool, arguments_json, target_json, project_ids_json,
            state, revision, preview, error_json, created_at, updated_at, completed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', 1, NULL, NULL, ?, ?, NULL)`,
        )
        .run(
          input.id,
          scope.conversationId,
          input.serverId,
          input.id,
          input.expectedVersion,
          input.toolsRevision,
          input.connectionRevision,
          input.tool,
          input.argumentsJson,
          input.targetJson,
          input.projectIdsJson,
          now,
          now,
        )
    } catch {
      // The gateway's studio_tool_calls audit remains authoritative if the
      // shared MCP call table is unavailable in a minimal test database.
    }
  }

  private writeAuditEnd(
    callId: string,
    input: {
      state: 'completed' | 'failed' | 'unknown'
      preview: string | null
      error: Record<string, unknown> | null
    },
  ): void {
    try {
      const now = nowIso()
      this.db
        .prepare(
          `UPDATE studio_mcp_calls
           SET state = ?, preview = ?, error_json = ?, updated_at = ?, completed_at = ?
           WHERE id = ?`,
        )
        .run(
          input.state,
          input.preview,
          input.error ? JSON.stringify(input.error) : null,
          now,
          now,
          callId,
        )
    } catch {
      // Best-effort audit completion update.
    }
  }

  async callTool(
    scope: SessionToolScope,
    exposedName: string,
    args: Record<string, unknown>,
    meta: { toolCallId?: string } = {},
  ): Promise<unknown> {
    const mounted = this.findMounted(scope, exposedName)
    if (!mounted) {
      throw new ApiError(
        403,
        'MCP_TOOL_FORBIDDEN' as ErrorCode,
        `外部 MCP 工具 ${exposedName} 未授权、已停用或不在当前会话范围内。`,
        `External MCP tool ${exposedName} is not authorized, disabled, or outside the current session scope.`,
        { tool: exposedName },
      )
    }
    const { descriptor, server } = mounted
    const credential = resolveMcpCredential(server.credential_ref ?? null)
    if (credential.state === 'missing') {
      throw new ApiError(
        422,
        'MCP_CREDENTIAL_MISSING' as ErrorCode,
        `MCP 服务 ${server.id} 缺少可用凭据。`,
        `MCP server ${server.id} is missing a usable credential.`,
        { serverId: server.id },
      )
    }
    const token = credential.state === 'ready' ? credential.token : undefined
    const secrets = token ? [token] : []
    let config:
      | { transport: 'stdio'; command: string; args?: string[] }
      | { transport: 'http'; url: string; token?: string | null }
    if (server.transport === 'stdio') {
      const command = typeof server.command === 'string' ? server.command.trim() : ''
      if (!command) {
        throw new ApiError(
          409,
          'INVALID_STATE_TRANSITION' as ErrorCode,
          `MCP 服务 ${server.id} 缺少 stdio 启动命令。`,
          `MCP server ${server.id} is missing its stdio command.`,
          { serverId: server.id },
        )
      }
      const parsedArgs = parseJson<unknown>(server.args_json, [])
      const safeArgs = Array.isArray(parsedArgs)
        ? parsedArgs.filter((value): value is string => typeof value === 'string')
        : []
      config = { transport: 'stdio', command, args: safeArgs }
    } else {
      const url = typeof server.url === 'string' ? server.url.trim() : ''
      if (!url) {
        throw new ApiError(
          409,
          'INVALID_STATE_TRANSITION' as ErrorCode,
          `MCP 服务 ${server.id} 缺少 HTTP 地址。`,
          `MCP server ${server.id} is missing its HTTP URL.`,
          { serverId: server.id },
        )
      }
      config = { transport: 'http', url, ...(token ? { token } : {}) }
    }

    const callId = makeId('MCPCALL')
    this.writeAuditStart(scope, {
      id: callId,
      serverId: server.id,
      tool: descriptor.remoteName,
      argumentsJson: truncate(
        JSON.stringify(redactSensitiveArgs(args) ?? {}),
        20_000,
      ),
      targetJson: JSON.stringify(
        scope.target ?? { kind: 'conversation', id: scope.conversationId, version: 1 },
      ),
      projectIdsJson: JSON.stringify(scope.projectIds),
      expectedVersion: Number(server.version),
      toolsRevision: Number(server.tools_revision),
      connectionRevision: Number(server.connection_revision),
    })

    let state: 'completed' | 'failed' | 'unknown' = 'failed'
    let preview: string | null = null
    let errorPayload: Record<string, unknown> | null = null
    try {
      const result = await invokeMcpTool(config, descriptor.remoteName, args, {
        timeoutMs: this.timeoutMs,
        poolScope: server.id,
      })
      const safeText = truncate(
        sanitizeText(formatMcpResult(result), secrets),
        MCP_PREVIEW_MAX_CHARS,
      )
      preview = safeText.length > 0 ? safeText : null
      if (result.isError) {
        state = 'failed'
        errorPayload = {
          code: 'MCP_TOOL_ERROR',
          message: truncate(safeText || 'MCP tool returned an error.', MCP_ERROR_MAX_CHARS),
        }
        this.writeAuditEnd(callId, { state, preview, error: errorPayload })
        return {
          serverId: server.id,
          server: sanitizeInline(server.name, 80),
          tool: descriptor.remoteName,
          isError: true,
          output: truncate(safeText || 'MCP tool returned an error.', MAX_MODEL_OUTPUT_CHARS),
        }
      }
      state = 'completed'
      this.writeAuditEnd(callId, { state, preview, error: null })
      return {
        serverId: server.id,
        server: sanitizeInline(server.name, 80),
        tool: descriptor.remoteName,
        isError: false,
        output: truncate(safeText, MAX_MODEL_OUTPUT_CHARS),
      }
    } catch (error) {
      let code = 'MCP_CALL_FAILED'
      let message = 'MCP tool call failed.'
      if (error instanceof McpClientError) {
        code = error.code
        message = error.rpcMessage ?? error.message
        state = error.ambiguous ? 'unknown' : 'failed'
      }
      const safeMessage = truncate(sanitizeText(message, secrets), MCP_ERROR_MAX_CHARS)
      const safePreview = preview ?? (safeMessage || null)
      errorPayload = {
        code,
        message: safeMessage,
        ...(error instanceof McpClientError && typeof error.rpcCode === 'number'
          ? { rpcCode: error.rpcCode }
          : {}),
      }
      this.writeAuditEnd(callId, { state, preview: safePreview, error: errorPayload })
      throw new ApiError(
        502,
        (code as ErrorCode) || ('MCP_CALL_FAILED' as ErrorCode),
        safeMessage,
        safeMessage,
        { serverId: server.id, tool: descriptor.remoteName, callId },
      )
    }
  }
}
