import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { RelayDatabase } from '../db.js'
import { sha256 } from '../util.js'

const MAX_PLUGIN_MANIFEST_BYTES = 512 * 1024
const MAX_PLUGIN_CONTRIBUTIONS = 64
const MAX_PLUGIN_MCP_SERVERS = 16
const MAX_SESSION_MESSAGES = 300
const MAX_SESSION_MESSAGE_CHARS = 20_000
const MAX_SESSION_TOTAL_CHARS = 1_200_000
const MAX_SESSION_CANDIDATES = 200

export interface OrcaImportPluginContribution {
  kind: string
  name: string
  detail?: string
}

export interface OrcaImportPluginMcpServer {
  name: string
  transport: 'stdio' | 'http'
  command: string | null
  args: string[]
  url: string | null
  envKeys: string[]
}

export interface OrcaImportPluginCandidate {
  id: string
  pluginKey: string
  orcaPluginKey: string
  name: string
  version: string
  publisher: string | null
  description: string | null
  execution: string | null
  hasCode: boolean
  sourcePath: string
  contributions: OrcaImportPluginContribution[]
  mcpServers: OrcaImportPluginMcpServer[]
  eligible: boolean
  reason: string | null
  existingPluginId: string | null
  existingPluginName: string | null
}

export interface OrcaImportSessionCandidate {
  id: string
  sourceKey: string
  sourcePath: string
  sessionId: string
  title: string
  provider: string | null
  workspacePath: string | null
  createdAt: string | null
  updatedAt: string | null
  messageCount: number
  importableMessageCount: number
  eligible: boolean
  reason: string | null
  existingConversationId: string | null
}

export interface OrcaSessionMessage {
  sequence: number
  role: 'user' | 'assistant'
  text: string
  redacted: boolean
  truncated: boolean
}

export interface OrcaSessionMessagesResult {
  messages: OrcaSessionMessage[]
  totalEligible: number
  redactedCount: number
  truncatedCount: number
  skippedCount: number
  truncatedByLimit: boolean
}

export interface ExistingStudioPlugin {
  id: string
  name: string
  pluginKey: string
}

interface JsonObject {
  [key: string]: unknown
}

function isRecord(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function firstString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return null
}

function firstDateIso(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      const ms = value > 100_000_000_000 ? value : value * 1000
      const parsed = new Date(ms)
      if (!Number.isNaN(parsed.getTime())) return parsed.toISOString()
    }
    if (typeof value === 'string' && value.trim()) {
      const parsed = Date.parse(value.trim())
      if (Number.isFinite(parsed)) return new Date(parsed).toISOString()
    }
  }
  return null
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, Math.max(0, max - 1))}…` : value
}

function shortHash(...parts: string[]): string {
  return sha256(parts.join('|')).slice(0, 16)
}

function sanitizeSlug(value: string, max = 48): string {
  const cleaned = value
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
  return cleaned.slice(0, max) || 'orca-plugin'
}

export function toStudioOrcaPluginKey(publisher: string | null, id: string): string {
  const raw = [publisher, id].filter((part) => part && part.trim()).join('.')
  return `orca-${sanitizeSlug(raw || id, 60)}`
}

function safeChildDirName(value: string): string | null {
  const trimmed = value.trim()
  if (!trimmed || trimmed === '.' || trimmed === '..') return null
  if (/[\\/]/.test(trimmed) || /[\u0000-\u001f\u007f]/.test(trimmed)) return null
  return trimmed
}

function resolvePluginContentDir(pluginDir: string): string | null {
  const currentPath = path.join(pluginDir, 'current')
  try {
    const raw = fs.readFileSync(currentPath, 'utf8').trim()
    const safe = safeChildDirName(raw)
    if (safe) {
      const candidate = path.join(pluginDir, safe)
      if (fs.existsSync(path.join(candidate, 'orca-plugin.json'))) return candidate
    }
  } catch {
    // Fall back to scanning immediate child directories.
  }
  let best: { dir: string; mtimeMs: number } | null = null
  try {
    for (const entry of fs.readdirSync(pluginDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const candidate = path.join(pluginDir, entry.name)
      const manifestPath = path.join(candidate, 'orca-plugin.json')
      try {
        const stat = fs.statSync(manifestPath)
        if (!stat.isFile()) continue
        if (!best || stat.mtimeMs > best.mtimeMs) best = { dir: candidate, mtimeMs: stat.mtimeMs }
      } catch {
        // Not a plugin content directory.
      }
    }
  } catch {
    return null
  }
  return best?.dir ?? null
}

const CONTRIBUTION_KINDS: Array<{
  key: string
  kind: string
  label: (item: JsonObject) => string | null
  detail?: (item: JsonObject) => string | undefined
}> = [
  { key: 'panels', kind: 'panels', label: (item) => firstString(item.title, item.id) },
  { key: 'commands', kind: 'commands', label: (item) => firstString(item.title, item.id) },
  { key: 'events', kind: 'events', label: (item) => firstString(item.on, item.id) },
  { key: 'hooks', kind: 'hooks', label: (item) => firstString(item.event, item.id) },
  { key: 'languagePacks', kind: 'languagePacks', label: (item) => firstString(item.locale) },
  { key: 'keybindings', kind: 'keybindings', label: (item) => firstString(item.key), detail: (item) => firstString(item.command) ?? undefined },
  { key: 'vmRecipes', kind: 'vmRecipes', label: (item) => firstString(item.path) },
  { key: 'themes', kind: 'themes', label: (item) => firstString(item.title, item.id) },
  { key: 'terminalThemes', kind: 'terminalThemes', label: (item) => firstString(item.title, item.id) },
  { key: 'iconThemes', kind: 'iconThemes', label: (item) => firstString(item.title, item.id) },
  { key: 'fonts', kind: 'fonts', label: (item) => firstString(item.family) },
  { key: 'syntaxes', kind: 'syntaxes', label: (item) => firstString(item.title, item.scopeName) },
  { key: 'customEditors', kind: 'customEditors', label: (item) => firstString(item.title, item.id) },
  { key: 'newFiles', kind: 'newFiles', label: (item) => firstString(item.title, item.extension) },
  { key: 'statusBarItems', kind: 'statusBarItems', label: (item) => firstString(item.text, item.id) },
  { key: 'mcpServers', kind: 'mcpServers', label: (item) => firstString(item.name) },
]

function parsePluginContributions(raw: unknown): {
  contributions: OrcaImportPluginContribution[]
  mcpServers: OrcaImportPluginMcpServer[]
} {
  const contributes = isRecord(raw) ? raw : {}
  const contributions: OrcaImportPluginContribution[] = []
  for (const entry of CONTRIBUTION_KINDS) {
    if (contributions.length >= MAX_PLUGIN_CONTRIBUTIONS) break
    const rawItems = contributes[entry.key]
    const items: unknown[] = Array.isArray(rawItems) ? rawItems : []
    for (const item of items) {
      if (contributions.length >= MAX_PLUGIN_CONTRIBUTIONS) break
      if (!isRecord(item)) continue
      const label = entry.label(item)
      if (!label) continue
      const detail = entry.detail?.(item)
      contributions.push({
        kind: entry.kind,
        name: truncate(label, 160),
        ...(detail ? { detail: truncate(detail, 160) } : {}),
      })
    }
  }
  const mcpServers: OrcaImportPluginMcpServer[] = []
  const rawServers = Array.isArray(contributes.mcpServers) ? contributes.mcpServers : []
  for (const item of rawServers) {
    if (mcpServers.length >= MAX_PLUGIN_MCP_SERVERS) break
    if (!isRecord(item)) continue
    const name = firstString(item.name)
    if (!name || !/^[A-Za-z0-9_-]{1,64}$/.test(name)) continue
    const rawUrl = firstString(item.url)
    const rawCommand = firstString(item.command)
    if (rawUrl) {
      let url: string | null = null
      try {
        const parsed = new URL(rawUrl)
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') url = parsed.toString()
      } catch {
        url = null
      }
      if (!url) continue
      mcpServers.push({
        name,
        transport: 'http',
        command: null,
        args: [],
        url,
        envKeys: [],
      })
      continue
    }
    if (!rawCommand) continue
    const args = Array.isArray(item.args)
      ? item.args
          .filter((value): value is string => typeof value === 'string')
          .slice(0, 64)
          .map((value) => value.slice(0, 4096))
      : []
    const envKeys = isRecord(item.env) ? Object.keys(item.env).slice(0, 32) : []
    mcpServers.push({
      name,
      transport: 'stdio',
      command: rawCommand.slice(0, 1024),
      args,
      url: null,
      envKeys,
    })
  }
  return { contributions, mcpServers }
}

export function discoverOrcaPluginDirs(appDataDir: string): string[] {
  const roots = [
    path.join(appDataDir, 'orca', 'plugins'),
    path.join(appDataDir, 'Orca', 'plugins'),
  ]
  const found: string[] = []
  for (const root of roots) {
    try {
      if (!fs.statSync(root).isDirectory()) continue
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        const dir = path.join(root, entry.name)
        if (fs.existsSync(path.join(dir, 'current')) || fs.existsSync(path.join(dir, 'orca-plugin.json'))) {
          found.push(dir)
        }
      }
    } catch {
      // Missing plugin directory is normal.
    }
  }
  return Array.from(new Set(found)).sort()
}

export function scanOrcaPlugins(
  appDataDir: string,
  existingPlugins: ExistingStudioPlugin[],
): { plugins: OrcaImportPluginCandidate[]; warnings: string[] } {
  const warnings: string[] = []
  const existingByKey = new Map(existingPlugins.map((plugin) => [plugin.pluginKey, plugin]))
  const plugins: OrcaImportPluginCandidate[] = []
  const seenKeys = new Set<string>()
  for (const pluginDir of discoverOrcaPluginDirs(appDataDir)) {
    const contentDir = resolvePluginContentDir(pluginDir)
    if (!contentDir) {
      warnings.push(`无法定位 Orca 插件内容目录：${pluginDir}`)
      continue
    }
    const manifestPath = path.join(contentDir, 'orca-plugin.json')
    let manifest: JsonObject
    try {
      const stat = fs.statSync(manifestPath)
      if (!stat.isFile() || stat.size > MAX_PLUGIN_MANIFEST_BYTES) {
        throw new Error('manifest too large')
      }
      const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as unknown
      if (!isRecord(parsed)) throw new Error('manifest is not an object')
      manifest = parsed
    } catch {
      warnings.push(`无法解析 Orca 插件清单：${manifestPath}`)
      continue
    }
    const id = firstString(manifest.id)
    const name = firstString(manifest.name)
    if (!id || !name) {
      warnings.push(`Orca 插件清单缺少 id 或 name：${manifestPath}`)
      continue
    }
    const publisher = firstString(manifest.publisher)
    const version = firstString(manifest.version) ?? '0.0.0'
    const execution = firstString(manifest.execution)
    const hasMain = typeof manifest.main === 'string' && manifest.main.trim().length > 0
    const hasCode = hasMain || (Boolean(execution) && execution !== 'data')
    const orcaPluginKey = [publisher, id].filter(Boolean).join('.') || id
    const pluginKey = toStudioOrcaPluginKey(publisher, id)
    if (seenKeys.has(pluginKey)) continue
    seenKeys.add(pluginKey)
    const existing = existingByKey.get(pluginKey) ?? null
    const { contributions, mcpServers } = parsePluginContributions(manifest.contributes)
    let reason: string | null = null
    if (existing) {
      reason = `已存在相同插件（${existing.name}）。`
    } else if (hasCode) {
      reason = 'Orca 插件包含可执行代码（main/非 data execution），Matrix 不会执行插件脚本；仅支持导入数据型插件。'
    }
    plugins.push({
      id: `orca-plugin-${shortHash(manifestPath, orcaPluginKey)}`,
      pluginKey,
      orcaPluginKey,
      name: truncate(name, 120),
      version: truncate(version, 40),
      publisher: publisher ? truncate(publisher, 80) : null,
      description: firstString(manifest.description) ? truncate(firstString(manifest.description)!, 600) : null,
      execution: execution ?? (hasMain ? 'code' : 'data'),
      hasCode,
      sourcePath: manifestPath,
      contributions,
      mcpServers,
      eligible: !existing && !hasCode,
      reason,
      existingPluginId: existing?.id ?? null,
      existingPluginName: existing?.name ?? null,
    })
  }
  return { plugins, warnings }
}

/* -------------------------------------------------------------------------- */
/* Historical Orca sessions                                                   */
/* -------------------------------------------------------------------------- */

export function ensureOrcaImportSessionSchema(db: RelayDatabase): void {
  db.exec(`
CREATE TABLE IF NOT EXISTS studio_orca_import_sessions (
  source_key TEXT PRIMARY KEY,
  source_path TEXT NOT NULL,
  source_session_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  message_count INTEGER NOT NULL DEFAULT 0,
  redacted_count INTEGER NOT NULL DEFAULT 0,
  truncated_count INTEGER NOT NULL DEFAULT 0,
  imported_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_studio_orca_import_sessions_conversation
  ON studio_orca_import_sessions(conversation_id);
`)
}

export function orcaSessionSourceKey(dbPath: string, sessionId: string): string {
  return sha256(`${path.resolve(dbPath)}|${sessionId}`)
}

export function discoverOrcaSessionDatabases(appDataDir: string): string[] {
  const candidates = [
    path.join(appDataDir, 'orca', 'agent-session-domain.db'),
    path.join(appDataDir, 'Orca', 'agent-session-domain.db'),
  ]
  for (const base of [
    path.join(appDataDir, 'orca', 'profiles'),
    path.join(appDataDir, 'Orca', 'profiles'),
  ]) {
    try {
      for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        candidates.push(path.join(base, entry.name, 'agent-session-domain.db'))
      }
    } catch {
      // Missing profiles directory.
    }
  }
  const found: string[] = []
  const seen = new Set<string>()
  for (const candidate of candidates) {
    try {
      if (!fs.statSync(candidate).isFile()) continue
      const resolved = path.resolve(candidate)
      const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved
      if (seen.has(key)) continue
      seen.add(key)
      found.push(resolved)
    } catch {
      // Missing database.
    }
  }
  return found.sort()
}

function parseWorkspacePath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const value = raw.trim()
  if (!value) return null
  const marker = value.indexOf('::')
  if (marker >= 0) {
    const candidate = value.slice(marker + 2).trim()
    if (candidate && !candidate.startsWith('folder:') && !candidate.startsWith('ssh:')) {
      return candidate
    }
    return null
  }
  if (/^[A-Za-z]:[\\/]/.test(value) || value.startsWith('/')) return value
  return null
}

export function scanOrcaSessions(
  appDataDir: string,
  existingBySourceKey: Map<string, string>,
): { sessions: OrcaImportSessionCandidate[]; warnings: string[] } {
  const warnings: string[] = []
  const sessions: OrcaImportSessionCandidate[] = []
  for (const dbPath of discoverOrcaSessionDatabases(appDataDir)) {
    let db: DatabaseSync | null = null
    try {
      db = new DatabaseSync(dbPath, { readOnly: true })
      const tables = new Set(
        (
          db
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
            .all() as Array<{ name: string }>
        ).map((row) => row.name),
      )
      if (!tables.has('agent_session_records') || !tables.has('journal_items')) {
        warnings.push(`Orca 会话数据库缺少预期表：${dbPath}`)
        continue
      }
      const counts = new Map<string, number>()
      const countRows = db
        .prepare(
          `SELECT session_id, COUNT(*) AS n
           FROM journal_items
           WHERE kind = 'message' AND message_role IN ('user', 'assistant')
             AND (hidden IS NULL OR hidden = 0)
           GROUP BY session_id`,
        )
        .all() as Array<{ session_id: string; n: number | bigint }>
      for (const row of countRows) counts.set(String(row.session_id), Number(row.n))
      const rows = db
        .prepare('SELECT session_id, record_json FROM agent_session_records')
        .all() as Array<{ session_id: string; record_json: string }>
      for (const row of rows) {
        if (sessions.length >= MAX_SESSION_CANDIDATES) break
        const sessionId = String(row.session_id ?? '').trim()
        if (!sessionId) continue
        let record: JsonObject = {}
        try {
          const parsed = JSON.parse(row.record_json) as unknown
          if (isRecord(parsed)) record = parsed
        } catch {
          record = {}
        }
        const titleSource =
          firstString(record.conversationName) ??
          (isRecord(record.providerConversationTitle)
            ? firstString(record.providerConversationTitle.title)
            : null) ??
          (isRecord(record.lastTurn) ? firstString(record.lastTurn.prompt) : null) ??
          'Orca 会话'
        const provider = firstString(record.provider)
        const workspacePath = isRecord(record.location)
          ? parseWorkspacePath(record.location.workspaceId)
          : null
        const createdAt = firstDateIso(record.createdAt)
        const updatedAt = firstDateIso(record.updatedAt)
        const messageCount = counts.get(sessionId) ?? 0
        const sourceKey = orcaSessionSourceKey(dbPath, sessionId)
        const existingConversationId = existingBySourceKey.get(sourceKey) ?? null
        const importableMessageCount = Math.min(messageCount, MAX_SESSION_MESSAGES)
        let reason: string | null = null
        if (existingConversationId) {
          reason = `该 Orca 会话已导入为 Matrix 会话 ${existingConversationId}。`
        } else if (messageCount <= 0) {
          reason = '该 Orca 会话没有可导入的用户/助手文本消息。'
        }
        sessions.push({
          id: `orca-session-${shortHash(dbPath, sessionId)}`,
          sourceKey,
          sourcePath: dbPath,
          sessionId,
          title: truncate(titleSource.replace(/\s+/g, ' '), 160),
          provider: provider ? truncate(provider, 60) : null,
          workspacePath: workspacePath ? truncate(workspacePath, 500) : null,
          createdAt,
          updatedAt,
          messageCount,
          importableMessageCount,
          eligible: !existingConversationId && messageCount > 0,
          reason,
          existingConversationId,
        })
      }
    } catch {
      warnings.push(`无法读取 Orca 会话数据库：${dbPath}`)
    } finally {
      try {
        db?.close()
      } catch {
        // ignore close errors
      }
    }
  }
  sessions.sort((left, right) => {
    const leftTime = left.updatedAt ? Date.parse(left.updatedAt) : 0
    const rightTime = right.updatedAt ? Date.parse(right.updatedAt) : 0
    return rightTime - leftTime || left.sessionId.localeCompare(right.sessionId)
  })
  return { sessions, warnings }
}

/* -------------------------------------------------------------------------- */
/* Session message extraction & secret redaction                              */
/* -------------------------------------------------------------------------- */

const REDACTED_SECRET = '[REDACTED_SECRET]'

export function redactImportedOrcaText(text: string): { text: string; redactions: number } {
  let output = text
  let redactions = 0
  const replace = (pattern: RegExp, replacement: string | ((...args: string[]) => string)) => {
    output = output.replace(pattern, (...args: unknown[]) => {
      redactions += 1
      if (typeof replacement === 'function') {
        const groups = args.slice(0, -2).map((value) => String(value ?? ''))
        return replacement(...groups)
      }
      return replacement
    })
  }
  replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    REDACTED_SECRET,
  )
  replace(/\bsk-[A-Za-z0-9_-]{10,}\b/g, REDACTED_SECRET)
  replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, REDACTED_SECRET)
  replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, REDACTED_SECRET)
  replace(/\bAKIA[0-9A-Z]{16}\b/g, REDACTED_SECRET)
  replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, REDACTED_SECRET)
  replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{12,}/gi, (_match: string, prefix: string) => `${prefix} ${REDACTED_SECRET}`)
  replace(
    /\b(password|passwd|secret|token|api[_-]?key|authorization|access[_-]?token|refresh[_-]?token)(["']?\s*[:=]\s*)(["']?)([^"'\s,;}]{6,})\3/gi,
    (
      _full: string,
      key: string,
      separator: string,
      quote: string,
    ) => `${key}${separator}${quote}${REDACTED_SECRET}${quote}`,
  )
  return { text: output, redactions }
}

function extractMessageText(payload: unknown): { role: 'user' | 'assistant'; text: string } | null {
  if (!isRecord(payload)) return null
  const body = payload.body
  if (!isRecord(body) || body.kind !== 'message') return null
  const role = body.role === 'user' || body.role === 'assistant' ? body.role : null
  if (!role) return null
  const parts: string[] = []
  if (Array.isArray(body.blocks)) {
    for (const block of body.blocks) {
      if (!isRecord(block)) continue
      if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    }
  } else if (typeof body.text === 'string') {
    parts.push(body.text)
  }
  const text = parts.join('\n').trim()
  if (!text) return null
  return { role, text }
}

export function readOrcaSessionMessages(
  dbPath: string,
  sessionId: string,
  options: {
    maxMessages?: number
    maxCharsPerMessage?: number
    maxTotalChars?: number
  } = {},
): OrcaSessionMessagesResult {
  const maxMessages = options.maxMessages ?? MAX_SESSION_MESSAGES
  const maxCharsPerMessage = options.maxCharsPerMessage ?? MAX_SESSION_MESSAGE_CHARS
  const maxTotalChars = options.maxTotalChars ?? MAX_SESSION_TOTAL_CHARS
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const rows = db
      .prepare(
        `SELECT sequence, message_role, payload_json
         FROM journal_items
         WHERE session_id = ? AND kind = 'message'
           AND message_role IN ('user', 'assistant')
           AND (hidden IS NULL OR hidden = 0)
         ORDER BY sequence DESC
         LIMIT ?`,
      )
      .all(sessionId, maxMessages * 3) as Array<{
      sequence: number | bigint
      message_role: string
      payload_json: string
    }>
    const totalRow = db
      .prepare(
        `SELECT COUNT(*) AS n FROM journal_items
         WHERE session_id = ? AND kind = 'message'
           AND message_role IN ('user', 'assistant')
           AND (hidden IS NULL OR hidden = 0)`,
      )
      .get(sessionId) as { n: number | bigint } | undefined
    const totalEligible = Number(totalRow?.n ?? 0)
    const picked: OrcaSessionMessage[] = []
    let redactedCount = 0
    let truncatedCount = 0
    let skippedCount = 0
    let totalChars = 0
    let truncatedByLimit = false
    for (const row of rows) {
      if (picked.length >= maxMessages) {
        truncatedByLimit = true
        break
      }
      let payload: unknown
      try {
        payload = JSON.parse(row.payload_json) as unknown
      } catch {
        skippedCount += 1
        continue
      }
      const extracted = extractMessageText(payload)
      if (!extracted) {
        skippedCount += 1
        continue
      }
      const redacted = redactImportedOrcaText(extracted.text)
      if (redacted.redactions > 0) redactedCount += 1
      let text = redacted.text
      let truncated = false
      if (text.length > maxCharsPerMessage) {
        text = `${text.slice(0, maxCharsPerMessage)}\n…[消息过长已截断]`
        truncated = true
      }
      if (totalChars + text.length > maxTotalChars) {
        if (picked.length === 0) {
          text = `${text.slice(0, Math.max(0, maxTotalChars - 32))}\n…[会话总量已截断]`
          truncated = true
        } else {
          truncatedByLimit = true
          break
        }
      }
      if (truncated) truncatedCount += 1
      totalChars += text.length
      picked.push({
        sequence: Number(row.sequence),
        role: extracted.role,
        text,
        redacted: redacted.redactions > 0,
        truncated,
      })
    }
    picked.reverse()
    return {
      messages: picked,
      totalEligible,
      redactedCount,
      truncatedCount,
      skippedCount,
      truncatedByLimit: truncatedByLimit || totalEligible > picked.length + skippedCount,
    }
  } finally {
    db.close()
  }
}
