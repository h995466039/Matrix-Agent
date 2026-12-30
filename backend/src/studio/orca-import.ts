import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { ApiError } from '../errors.js'
import { inspectProjectRepository } from '../git.js'
import { ok, parseWith } from '../routes/helpers.js'
import type { RelayServices } from '../routes/types.js'
import type { ProjectService } from '../services.js'
import { isInside, nowIso, sha256 } from '../util.js'
import { StudioCatalogAdminService } from './catalog-admin.js'
import { withStudioIdempotency } from './http.js'
import {
  inspectProviderCredential,
  isSupportedOpenAIProtocol,
  isValidStudioCredentialRef,
  validateProviderEndpoint,
  type SupportedOpenAIProtocol,
} from './provider-runtime.js'
import { StudioPluginsService } from './plugins.js'
import { StudioSkillsService } from './skills.js'
import {
  expandHome,
  StudioSshRuntime,
  validateSshAddress,
  validateSshUser,
} from './ssh-runtime.js'
import { StudioWorkflowService } from './workflows.js'
import { parseRruleText } from './schedule-rrule.js'
import {
  ensureOrcaImportSessionSchema,
  readOrcaSessionMessages,
  scanOrcaPlugins,
  scanOrcaSessions,
  type OrcaImportPluginCandidate,
  type OrcaImportSessionCandidate,
} from './orca-plugins-sessions.js'

export type {
  OrcaImportPluginCandidate,
  OrcaImportPluginContribution,
  OrcaImportPluginMcpServer,
  OrcaImportSessionCandidate,
} from './orca-plugins-sessions.js'

interface JsonObject {
  [key: string]: unknown
}

export interface OrcaImportProfileSource {
  path: string
  profileId: string
  readable: boolean
  projectCount: number
  sshTargetCount: number
  botCount: number
  automationCount: number
  error: string | null
}

export interface OrcaImportConfigSource {
  path: string
  readable: boolean
  providerCount: number
  mcpServerCount: number
  error: string | null
}

export interface OrcaImportSkillSource {
  path: string
  readable: boolean
  skillCount: number
  error: string | null
}

export interface OrcaImportProjectCandidate {
  id: string
  name: string
  path: string
  kind: string
  exists: boolean
  gitRepo: boolean
  branch: string | null
  eligible: boolean
  reason: string | null
  suggestedCode: string
  existingProjectId: string | null
  existingCode: string | null
}

export interface OrcaImportCredentialCandidate {
  kind: 'inline' | 'env' | 'none'
  sourceEnvVar: string | null
  suggestedCredentialRef: string | null
  keyEnvName: string | null
  urlEnvName: string | null
  requiresEnvSetup: boolean
  envReady: boolean
  credentialState: string
}

export interface OrcaImportProviderCandidate {
  id: string
  sourceKey: string
  name: string
  protocol: string
  endpoint: string | null
  supported: boolean
  eligible: boolean
  reason: string | null
  credential: OrcaImportCredentialCandidate
  suggestedModels: string[]
  existingProviderId: string | null
  existingProviderName: string | null
}

export interface OrcaImportMcpServerCandidate {
  id: string
  sourceKey: string
  name: string
  transport: 'stdio' | 'http' | 'unsupported'
  supported: boolean
  command: string | null
  args: string[]
  url: string | null
  credentialRef: string | null
  sourceEnvVar: string | null
  keyEnvName: string | null
  envReady: boolean
  requiresEnvSetup: boolean
  hasRedactedSecrets: boolean
  enabledOnImport: false
  eligible: boolean
  reason: string | null
  existingServerId: string | null
  existingServerName: string | null
}

export interface OrcaImportSshHostCandidate {
  id: string
  sourceId: string | null
  name: string
  address: string
  port: number
  user: string
  auth: 'key' | 'agent'
  identityFile: string | null
  credentialRef: string | null
  eligible: boolean
  reason: string | null
  existingHostId: string | null
  existingHostName: string | null
}

export interface OrcaImportSkillCandidate {
  id: string
  sourcePath: string
  sourceKind: 'bot' | 'global'
  botId: string | null
  key: string | null
  name: string
  description: string | null
  eligible: boolean
  reason: string | null
  existingSkillId: string | null
  existingSkillName: string | null
}

export interface OrcaImportBotCandidate {
  id: string
  sourceId: string | null
  name: string
  agent: string | null
  folder: string | null
  paused: boolean | null
  bio: string
  eligible: boolean
  reason: string | null
  existingBotId: string | null
  existingBotName: string | null
}

export type OrcaImportAutomationSchedule = 'daily' | 'weekdays' | 'weekly' | 'hourly' | 'custom'

export interface OrcaImportAutomationCandidate {
  id: string
  sourceId: string | null
  name: string
  agentId: string | null
  instruction: string | null
  schedule: OrcaImportAutomationSchedule | null
  at: string | null
  weekday: number | null
  dtstart: string | null
  timeZone: string | null
  precheckCommand: string | null
  rrule: string | null
  sourceEnabled: boolean | null
  orcaProjectId: string | null
  projectPath: string | null
  projectId: string | null
  projectName: string | null
  ownerId: string | null
  ownerVersion: number | null
  ownerName: string | null
  eligible: boolean
  reason: string | null
  existingAutomationId: string | null
  existingAutomationName: string | null
}

export interface OrcaImportDetection {
  detected: boolean
  sources: {
    orcaProfiles: OrcaImportProfileSource[]
    opencodeConfigs: OrcaImportConfigSource[]
  }
  skillSources: OrcaImportSkillSource[]
  warnings: string[]
  projects: OrcaImportProjectCandidate[]
  providers: OrcaImportProviderCandidate[]
  mcpServers: OrcaImportMcpServerCandidate[]
  sshHosts: OrcaImportSshHostCandidate[]
  skills: OrcaImportSkillCandidate[]
  bots: OrcaImportBotCandidate[]
  automations: OrcaImportAutomationCandidate[]
  plugins: OrcaImportPluginCandidate[]
  sessions: OrcaImportSessionCandidate[]
}

export type OrcaImportResultKind =
  | 'project'
  | 'provider'
  | 'mcp_server'
  | 'ssh_host'
  | 'skill'
  | 'bot'
  | 'automation'
  | 'plugin'
  | 'session'

export interface OrcaImportResultItem {
  kind: OrcaImportResultKind
  id: string
  name: string
  status: 'imported' | 'skipped' | 'failed'
  code: string | null
  message: string | null
  projectId: string | null
  providerId: string | null
  credentialState: string | null
  credentialReason: string | null
  keyEnvName: string | null
  urlEnvName: string | null
  suggestedModels: string[]
  mcpServerId: string | null
  sshHostId: string | null
  skillId: string | null
  botId: string | null
  automationId: string | null
  pluginId: string | null
  conversationId: string | null
}

export interface OrcaImportSelection {
  projects?: Array<{ id: string; code?: string; name?: string }>
  providers?: Array<{ id: string; name?: string; credentialRef?: string | null }>
  mcpServers?: Array<{ id: string; name?: string }>
  sshHosts?: Array<{ id: string; name?: string }>
  skills?: Array<{ id: string; name?: string }>
  bots?: Array<{ id: string; name?: string }>
  automations?: Array<{ id: string; name?: string }>
  plugins?: Array<{ id: string; name?: string }>
  sessions?: Array<{ id: string; name?: string }>
}

interface RawProjectEntry {
  profilePath: string
  sourceId: string
  name: string
  path: string
  kind: string
}

interface RawProviderEntry {
  sourceKey: string
  configPath: string
  name: string
  protocol: SupportedOpenAIProtocol | null
  endpoint: string | null
  endpointProblem: string | null
  credentialKind: 'inline' | 'env' | 'none'
  sourceEnvVar: string | null
  suggestedModels: string[]
}

interface RawMcpServerEntry {
  configPath: string
  sourceKey: string
  transport: 'stdio' | 'http' | null
  transportProblem: string | null
  command: string | null
  args: string[]
  commandProblem: string | null
  url: string | null
  urlProblem: string | null
  sourceEnvVar: string | null
  hasRedactedSecrets: boolean
}

interface RawSshTargetEntry {
  profilePath: string
  sourceId: string | null
  label: string | null
  configHost: string | null
  host: string | null
  portRaw: unknown
  username: string | null
  identityFile: string | null
}

interface RawBotEntry {
  profilePath: string
  sourceId: string | null
  name: string | null
  agent: string | null
  folder: string | null
  paused: boolean | null
}

interface RawAutomationEntry {
  profilePath: string
  sourceId: string | null
  name: string | null
  prompt: string | null
  agentId: string | null
  botId: string | null
  botName: string | null
  projectId: string | null
  repoId: string | null
  hostId: string | null
  projectPath: string | null
  rrule: string | null
  dtstart: string | null
  timezone: string | null
  enabled: boolean | null
  precheckCommand: string | null
}

interface RawSkillEntry {
  sourcePath: string
  skillDirName: string
  sourceKind: 'bot' | 'global'
  botId: string | null
  source: string | null
  readError: string | null
}

interface ProfileStateData {
  projects: RawProjectEntry[]
  projectCount: number
  sshTargets: RawSshTargetEntry[]
  bots: RawBotEntry[]
  automations: RawAutomationEntry[]
}

const REMOTE_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,99}$/
const ENV_SUFFIX_RE = /[^A-Z0-9]+/g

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
      const trimmed = value.trim()
      const numeric = /^\d+$/.test(trimmed) ? Number(trimmed) : null
      if (numeric !== null && Number.isFinite(numeric) && numeric > 0) {
        const ms = numeric > 100_000_000_000 ? numeric : numeric * 1000
        const parsed = new Date(ms)
        if (!Number.isNaN(parsed.getTime())) return parsed.toISOString()
      }
      const parsed = Date.parse(trimmed)
      if (Number.isFinite(parsed)) return new Date(parsed).toISOString()
    }
  }
  return null
}

function pathKey(value: string): string {
  const resolved = path.resolve(value)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function shortHash(...parts: string[]): string {
  return sha256(parts.join('|')).slice(0, 16)
}

function truncateText(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value
}

function stripJsonComments(input: string): string {
  let out = ''
  let i = 0
  let inString = false
  let escaped = false
  while (i < input.length) {
    const ch = input[i]!
    const next = input[i + 1]
    if (inString) {
      out += ch
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      i += 1
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      i += 1
      continue
    }
    if (ch === '/' && next === '/') {
      i += 2
      while (i < input.length && input[i] !== '\n' && input[i] !== '\r') i += 1
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < input.length && !(input[i] === '*' && input[i + 1] === '/')) {
        if (input[i] === '\n' || input[i] === '\r') out += input[i]
        i += 1
      }
      i += 2
      continue
    }
    out += ch
    i += 1
  }
  return out
}

function removeTrailingCommas(input: string): string {
  let out = ''
  let inString = false
  let escaped = false
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!
    if (inString) {
      out += ch
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      continue
    }
    if (ch === ',') {
      let j = i + 1
      while (j < input.length && /\s/.test(input[j]!)) j += 1
      if (input[j] === '}' || input[j] === ']') continue
    }
    out += ch
  }
  return out
}

function parseJsonc(text: string): unknown {
  const withoutBom = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  return JSON.parse(removeTrailingCommas(stripJsonComments(withoutBom)))
}

function suggestProjectCode(rawName: string, rawPath: string, index: number, taken: Set<string>): string {
  const source = path.basename(rawPath) || rawName
  let base = source
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase()
    .slice(0, 32)
  if (base.length < 2) base = `ORCA_${index + 1}`
  base = base.slice(0, 32)
  let code = base
  let suffix = 2
  while (taken.has(code)) {
    const tail = `_${suffix}`
    code = `${base.slice(0, Math.max(2, 32 - tail.length))}${tail}`
    suffix += 1
  }
  taken.add(code)
  return code
}

function envSuffix(raw: string): string {
  const normalized = raw
    .toUpperCase()
    .replace(ENV_SUFFIX_RE, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40)
  return normalized || 'ORCA'
}

function resolveOpenAiProtocol(
  rawPackage: string | null,
  sourceKey: string,
  explicitProtocol: unknown,
): SupportedOpenAIProtocol | null {
  if (isSupportedOpenAIProtocol(explicitProtocol)) return explicitProtocol
  const pkg = (rawPackage ?? '').toLowerCase()
  if (pkg.includes('openai-compatible')) return 'openai-compatible'
  if (pkg === '@ai-sdk/openai' || pkg.endsWith('/openai') || pkg.endsWith('@ai-sdk/openai')) {
    return 'openai-responses'
  }
  if (!pkg && sourceKey.toLowerCase() === 'openai') return 'openai-responses'
  return null
}

function endpointProblemText(problem: string): string {
  switch (problem) {
    case 'whitespace':
      return 'endpoint 包含空白字符'
    case 'scheme':
      return 'endpoint 仅支持 http 或 https'
    case 'credentials':
      return 'endpoint 不能包含用户名或密码'
    case 'query':
      return 'endpoint 不能包含查询串或片段'
    case 'hostname':
      return 'endpoint 缺少主机名'
    case 'external_http':
      return '外部地址必须使用 HTTPS'
    default:
      return 'endpoint 格式无效'
  }
}

function parseCredential(
  raw: unknown,
): { kind: 'inline' | 'env' | 'none'; sourceEnvVar: string | null } {
  if (isRecord(raw)) {
    const envName = firstString(raw.env)
    if (envName) return { kind: 'env', sourceEnvVar: envName }
    return { kind: 'none', sourceEnvVar: null }
  }
  if (typeof raw !== 'string' || !raw.trim()) return { kind: 'none', sourceEnvVar: null }
  const value = raw.trim()
  const envMatch = /^(?:env:|\{env:)([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(value)
  if (envMatch) return { kind: 'env', sourceEnvVar: envMatch[1]! }
  return { kind: 'inline', sourceEnvVar: null }
}

function discoverProfileDatabases(appDataDir: string): Array<{ dbPath: string; profileId: string }> {
  const candidates = [
    path.join(appDataDir, 'orca', 'profiles'),
    path.join(appDataDir, 'Orca', 'profiles'),
  ]
  const found = new Map<string, { dbPath: string; profileId: string }>()
  for (const base of candidates) {
    let entries: fs.Dirent[] = []
    try {
      if (!fs.statSync(base).isDirectory()) continue
      entries = fs.readdirSync(base, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const dbPath = path.join(base, entry.name, 'profile-state.db')
      try {
        if (!fs.statSync(dbPath).isFile()) continue
      } catch {
        continue
      }
      const key = pathKey(dbPath)
      if (!found.has(key)) found.set(key, { dbPath, profileId: entry.name })
    }
  }
  return [...found.values()].sort((left, right) => left.dbPath.localeCompare(right.dbPath))
}

function recordItems(value: unknown): JsonObject[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is JsonObject => isRecord(item))
}

function readProfileState(dbPath: string): ProfileStateData {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const rows = db
      .prepare(
        `SELECT domain, payload FROM profile_state_documents
         WHERE domain IN ('projectHostSetups', 'repos', 'projects', 'sshTargets', 'bots', 'automations')`,
      )
      .all() as Array<{ domain: string; payload: string }>
    const documents = new Map<string, unknown>()
    for (const row of rows) {
      try {
        documents.set(row.domain, JSON.parse(row.payload))
      } catch {
        // Ignore a malformed Orca domain and keep the other readable documents.
      }
    }
    const setups = documents.get('projectHostSetups')
    const repos = documents.get('repos')
    const projects = documents.get('projects')
    const repoById = new Map<string, JsonObject>()
    const projectById = new Map<string, JsonObject>()
    if (Array.isArray(repos)) {
      for (const item of repos) {
        if (isRecord(item) && typeof item.id === 'string') repoById.set(item.id, item)
      }
    }
    if (Array.isArray(projects)) {
      for (const item of projects) {
        if (isRecord(item) && typeof item.id === 'string') projectById.set(item.id, item)
      }
    }
    const projectIdToPath = new Map<string, string>()
    const repoIdToPath = new Map<string, string>()
    const localProjectIds = new Set<string>()
    const localRepoIds = new Set<string>()
    const preferMap = (
      map: Map<string, string>,
      localSet: Set<string>,
      key: string,
      value: string,
      local: boolean,
    ) => {
      if (!key || !value) return
      const existing = map.get(key)
      if (!existing || (local && !localSet.has(key))) {
        map.set(key, value)
        if (local) localSet.add(key)
      }
    }
    for (const repo of repoById.values()) {
      const repoPath = firstString(repo.path)
      if (repoPath && typeof repo.id === 'string') {
        const absolute = path.resolve(repoPath)
        preferMap(repoIdToPath, localRepoIds, repo.id, absolute, true)
        preferMap(projectIdToPath, localProjectIds, repo.id, absolute, false)
      }
    }
    for (const project of projectById.values()) {
      const sourceRepoIds = Array.isArray(project.sourceRepoIds) ? project.sourceRepoIds : []
      const firstRepoId = firstString(sourceRepoIds[0])
      const repoPath = firstRepoId ? firstString(repoById.get(firstRepoId)?.path) : null
      if (typeof project.id === 'string' && repoPath) {
        const absolute = path.resolve(repoPath)
        preferMap(projectIdToPath, localProjectIds, project.id, absolute, true)
      }
    }
    if (Array.isArray(setups)) {
      for (const item of setups) {
        if (!isRecord(item)) continue
        const hostId = item.hostId === undefined || item.hostId === null ? 'local' : String(item.hostId)
        const local = hostId === 'local'
        const repoId = typeof item.repoId === 'string' ? item.repoId : ''
        const projectId = typeof item.projectId === 'string' ? item.projectId : ''
        const repo = repoId ? repoById.get(repoId) : undefined
        const rawPath = firstString(item.path, repo?.path)
        if (!rawPath) continue
        const absolute = path.resolve(rawPath)
        if (repoId) preferMap(repoIdToPath, localRepoIds, repoId, absolute, local)
        if (projectId) preferMap(projectIdToPath, localProjectIds, projectId, absolute, local)
      }
    }

    const raw: RawProjectEntry[] = []
    const seenPaths = new Set<string>()
    const addEntry = (entry: Omit<RawProjectEntry, 'profilePath'>) => {
      const key = pathKey(entry.path)
      if (seenPaths.has(key)) return
      seenPaths.add(key)
      raw.push({ ...entry, profilePath: dbPath })
    }
    if (Array.isArray(setups) && setups.length > 0) {
      for (const item of setups) {
        if (!isRecord(item)) continue
        if (item.hostId !== undefined && item.hostId !== null && String(item.hostId) !== 'local') {
          continue
        }
        const repoId = typeof item.repoId === 'string' ? item.repoId : ''
        const projectId = typeof item.projectId === 'string' ? item.projectId : ''
        const repo = repoId ? repoById.get(repoId) : undefined
        const project = projectId ? projectById.get(projectId) : undefined
        const rawPath = firstString(item.path, repo?.path)
        if (!rawPath) continue
        const absolute = path.resolve(rawPath)
        const name = truncateText(
          firstString(item.displayName, repo?.displayName, project?.displayName) ||
            path.basename(absolute) ||
            'Orca 项目',
          80,
        )
        addEntry({
          sourceId: firstString(item.id, repoId, projectId) || absolute,
          name,
          path: absolute,
          kind: firstString(item.kind, repo?.kind, project?.kind) || 'git',
        })
      }
    } else {
      for (const repo of repoById.values()) {
        const rawPath = firstString(repo.path)
        if (!rawPath) continue
        const absolute = path.resolve(rawPath)
        addEntry({
          sourceId: String(repo.id ?? absolute),
          name: truncateText(firstString(repo.displayName) || path.basename(absolute) || 'Orca 项目', 80),
          path: absolute,
          kind: firstString(repo.kind) || 'git',
        })
      }
    }

    const sshTargets: RawSshTargetEntry[] = []
    for (const item of recordItems(documents.get('sshTargets'))) {
      sshTargets.push({
        profilePath: dbPath,
        sourceId: firstString(item.id),
        label: firstString(item.label),
        configHost: firstString(item.configHost),
        host: firstString(item.host),
        portRaw: item.port,
        username: firstString(item.username),
        identityFile: firstString(item.identityFile),
      })
    }

    const bots: RawBotEntry[] = []
    for (const item of recordItems(documents.get('bots'))) {
      bots.push({
        profilePath: dbPath,
        sourceId: firstString(item.id),
        name: firstString(item.name),
        agent: firstString(item.agent),
        folder: firstString(item.folder),
        paused: typeof item.paused === 'boolean' ? item.paused : null,
      })
    }

    const automations: RawAutomationEntry[] = []
    for (const item of recordItems(documents.get('automations'))) {
      const runContext = isRecord(item.runContext) ? item.runContext : {}
      const precheck = isRecord(item.precheck) ? item.precheck : null
      const projectId = firstString(item.projectId, runContext.projectId)
      const repoId = firstString(runContext.repoId, item.repoId)
      const mappedRawPath =
        (projectId ? projectIdToPath.get(projectId) : null) ??
        (repoId ? repoIdToPath.get(repoId) : null) ??
        null
      automations.push({
        profilePath: dbPath,
        sourceId: firstString(item.id),
        name: firstString(item.name),
        prompt: firstString(item.prompt, item.instruction),
        agentId: firstString(item.agentId, item.agent),
        botId: firstString(item.botId),
        botName: firstString(item.botName),
        projectId,
        repoId,
        hostId: firstString(runContext.hostId, item.hostId),
        projectPath: mappedRawPath ? path.resolve(mappedRawPath) : null,
        rrule: firstString(item.rrule, item.rruleString, item.recurrence),
        dtstart: firstDateIso(item.nextRunAt, item.dtstart, item.startAt, item.createdAt),
        timezone: firstString(item.timezone, item.timeZone),
        enabled: typeof item.enabled === 'boolean' ? item.enabled : null,
        precheckCommand: precheck ? firstString(precheck.command) : null,
      })
    }

    return {
      projects: raw,
      projectCount: raw.length,
      sshTargets,
      bots,
      automations,
    }
  } finally {
    db.close()
  }
}

function discoverOpencodeConfigFiles(homeDir: string): string[] {
  const candidates = [
    path.join(homeDir, '.config', 'opencode', 'opencode.json'),
    path.join(homeDir, '.config', 'opencode', 'opencode.jsonc'),
    path.join(homeDir, '.opencode', 'opencode.json'),
    path.join(homeDir, '.opencode', 'opencode.jsonc'),
  ]
  const found: string[] = []
  const seen = new Set<string>()
  for (const candidate of candidates) {
    try {
      if (!fs.statSync(candidate).isFile()) continue
    } catch {
      continue
    }
    const key = pathKey(candidate)
    if (!seen.has(key)) {
      seen.add(key)
      found.push(candidate)
    }
  }
  return found
}

const ENV_REF_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

function extractEnvVarRef(value: unknown): string | null {
  if (isRecord(value)) {
    const envName = firstString(value.env)
    if (envName && ENV_REF_NAME_RE.test(envName)) return envName
    return null
  }
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!text) return null
  const brace = /\{env:([A-Za-z_][A-Za-z0-9_]*)\}/i.exec(text)
  if (brace?.[1]) return brace[1]
  const plain = /(?:^|[\s:])env:([A-Za-z_][A-Za-z0-9_]*)\s*$/i.exec(text)
  return plain?.[1] ?? null
}

function splitCommandLine(raw: string): string[] {
  const tokens: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  for (const ch of raw) {
    if (quote) {
      if (ch === quote) quote = null
      else current += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current)
        current = ''
      }
      continue
    }
    current += ch
  }
  if (current) tokens.push(current)
  return tokens
}

function validateMcpUrl(
  raw: string,
): { ok: true; url: string } | { ok: false; problem: string } {
  const value = raw.trim()
  if (!value) return { ok: false, problem: '缺少 MCP 服务地址 url' }
  if (value.length > 2000) return { ok: false, problem: 'MCP 服务地址超过 2000 个字符' }
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    return { ok: false, problem: 'MCP 服务地址不是有效的 HTTP(S) 地址' }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, problem: 'MCP 服务地址仅支持 http 或 https 协议' }
  }
  if (parsed.username || parsed.password) {
    return { ok: false, problem: 'MCP 服务地址不能包含用户名或密码' }
  }
  return { ok: true, url: value }
}

function parseMcpEntry(
  configPath: string,
  sourceKey: string,
  rawEntry: JsonObject,
): RawMcpServerEntry {
  const rawType = typeof rawEntry.type === 'string' ? rawEntry.type.trim().toLowerCase() : ''
  const rawCommand = rawEntry.command
  const rawArgs = rawEntry.args
  const rawUrl = firstString(rawEntry.url)
  let transport: 'stdio' | 'http' | null = null
  let transportProblem: string | null = null
  if (rawType === 'local' || rawType === 'stdio') {
    transport = 'stdio'
  } else if (rawType === 'remote' || rawType === 'http') {
    transport = 'http'
  } else if (!rawType && (rawCommand !== undefined || rawUrl)) {
    transport = rawCommand !== undefined && rawCommand !== null ? 'stdio' : 'http'
  } else if (!rawType) {
    transportProblem = '缺少 MCP 传输类型（type）'
  } else if (rawType === 'sse') {
    transportProblem = '暂不支持 MCP 传输类型 sse（仅支持 stdio 与 http）'
  } else {
    transportProblem = `不支持的 MCP 传输类型：${truncateText(rawType, 40)}`
  }

  let command: string | null = null
  let args: string[] = []
  let commandProblem: string | null = null
  let url: string | null = null
  let urlProblem: string | null = null
  if (transport === 'stdio') {
    const explicitArgs = Array.isArray(rawArgs)
      ? rawArgs.filter((value): value is string => typeof value === 'string')
      : []
    if (rawArgs !== undefined && rawArgs !== null && !Array.isArray(rawArgs)) {
      commandProblem = 'args 必须是字符串数组'
    }
    if (Array.isArray(rawCommand)) {
      const parts = rawCommand.filter((value): value is string => typeof value === 'string')
      if (parts.length === 0) {
        commandProblem ??= 'command 数组不能为空'
      } else {
        command = parts[0]!.trim()
        args = [...parts.slice(1), ...explicitArgs]
      }
    } else if (typeof rawCommand === 'string') {
      const trimmed = rawCommand.trim()
      if (!trimmed) {
        commandProblem ??= '缺少启动命令 command'
      } else if (rawArgs !== undefined && rawArgs !== null) {
        command = trimmed
        args = explicitArgs
      } else {
        const tokens = splitCommandLine(trimmed)
        command = tokens[0] ?? null
        args = tokens.slice(1)
        if (!command) commandProblem ??= '缺少启动命令 command'
      }
    } else if (rawCommand === undefined || rawCommand === null) {
      commandProblem ??= '缺少启动命令 command'
    } else {
      commandProblem ??= 'command 必须是字符串或字符串数组'
    }
    if (command && command.length > 500) {
      commandProblem ??= 'command 超过 500 个字符'
    }
    if (args.length > 100) {
      commandProblem ??= 'args 超过 100 项'
    } else if (args.some((arg) => arg.length > 1000)) {
      commandProblem ??= '单个 args 参数超过 1000 个字符'
    }
  } else if (transport === 'http') {
    if (!rawUrl) {
      urlProblem = '缺少 MCP 服务地址 url'
    } else {
      const checked = validateMcpUrl(rawUrl)
      if (checked.ok) url = checked.url
      else urlProblem = checked.problem
    }
  }

  let sourceEnvVar: string | null = null
  let hasRedactedSecrets = false
  const rawHeaders = isRecord(rawEntry.headers)
    ? rawEntry.headers
    : isRecord(rawEntry.requestHeaders)
      ? rawEntry.requestHeaders
      : null
  if (rawHeaders) {
    for (const [headerName, headerValue] of Object.entries(rawHeaders)) {
      const isEmpty =
        headerValue === undefined ||
        headerValue === null ||
        (typeof headerValue === 'string' && headerValue.trim() === '')
      if (isEmpty) continue
      if (headerName.trim().toLowerCase() === 'authorization' && transport === 'http') {
        const envName = extractEnvVarRef(headerValue)
        if (envName && !sourceEnvVar) sourceEnvVar = envName
        else if (!envName) hasRedactedSecrets = true
        continue
      }
      hasRedactedSecrets = true
    }
  }
  const envMap = isRecord(rawEntry.environment)
    ? rawEntry.environment
    : isRecord(rawEntry.env)
      ? rawEntry.env
      : null
  if (envMap) {
    for (const value of Object.values(envMap)) {
      const isEmpty =
        value === undefined ||
        value === null ||
        (typeof value === 'string' && value.trim() === '')
      if (!isEmpty) {
        hasRedactedSecrets = true
        break
      }
    }
  }

  return {
    configPath,
    sourceKey,
    transport,
    transportProblem,
    command,
    args,
    commandProblem,
    url,
    urlProblem,
    sourceEnvVar,
    hasRedactedSecrets,
  }
}

function readOpencodeConfig(configPath: string): {
  providers: RawProviderEntry[]
  providerCount: number
  mcpServers: RawMcpServerEntry[]
  mcpServerCount: number
} {
  const text = fs.readFileSync(configPath, 'utf8')
  const parsed = parseJsonc(text)
  if (!isRecord(parsed)) {
    return { providers: [], providerCount: 0, mcpServers: [], mcpServerCount: 0 }
  }
  const entries: RawProviderEntry[] = []
  let providerCount = 0
  const providerMap = parsed.providers
  if (isRecord(providerMap)) {
    const topModel = typeof parsed.model === 'string' ? parsed.model.trim() : ''
    const smallModel = typeof parsed.small_model === 'string' ? parsed.small_model.trim() : ''
    for (const [sourceKey, rawEntry] of Object.entries(providerMap)) {
      if (!isRecord(rawEntry)) continue
      providerCount += 1
      const settings = isRecord(rawEntry.settings) ? rawEntry.settings : {}
      const options = isRecord(rawEntry.options) ? rawEntry.options : {}
      const rawPackage = firstString(rawEntry.package, rawEntry.npm)
      const protocol = resolveOpenAiProtocol(rawPackage, sourceKey, rawEntry.protocol)
      const name = truncateText(firstString(rawEntry.name, sourceKey) || sourceKey, 80)
      const rawEndpoint = firstString(
        settings.baseURL,
        settings.baseUrl,
        options.baseURL,
        options.baseUrl,
        rawEntry.baseURL,
        rawEntry.baseUrl,
      )
      let endpoint: string | null = null
      let endpointProblem: string | null = null
      if (!rawEndpoint) {
        endpointProblem = '缺少 baseURL'
      } else {
        const checked = validateProviderEndpoint(rawEndpoint)
        if (checked.ok) endpoint = checked.endpoint
        else endpointProblem = endpointProblemText(checked.problem)
      }
      const credential = parseCredential(settings.apiKey ?? options.apiKey ?? rawEntry.apiKey)
      const suggestedModels: string[] = []
      const addModel = (value: string | null) => {
        if (!value || suggestedModels.includes(value) || suggestedModels.length >= 12) return
        if (REMOTE_MODEL_RE.test(value)) suggestedModels.push(value)
      }
      for (const reference of [topModel, smallModel]) {
        if (!reference) continue
        const prefix = `${sourceKey}/`
        if (reference.startsWith(prefix)) addModel(reference.slice(prefix.length))
      }
      const modelMap = isRecord(rawEntry.models) ? rawEntry.models : null
      if (modelMap) {
        for (const modelId of Object.keys(modelMap)) addModel(modelId.trim())
      }
      entries.push({
        sourceKey,
        configPath,
        name,
        protocol,
        endpoint,
        endpointProblem,
        credentialKind: credential.kind,
        sourceEnvVar: credential.sourceEnvVar,
        suggestedModels,
      })
    }
  }

  const mcpServers: RawMcpServerEntry[] = []
  let mcpServerCount = 0
  if (isRecord(parsed.mcp)) {
    const mcp = parsed.mcp
    let mcpMap: JsonObject | null = null
    if (isRecord(mcp.servers)) {
      mcpMap = mcp.servers
    } else if (mcp.type === undefined && mcp.command === undefined && mcp.url === undefined) {
      mcpMap = mcp
    }
    if (mcpMap) {
      for (const [sourceKey, rawEntry] of Object.entries(mcpMap)) {
        if (!isRecord(rawEntry)) continue
        mcpServerCount += 1
        mcpServers.push(parseMcpEntry(configPath, sourceKey, rawEntry))
      }
    }
  }
  return { providers: entries, providerCount, mcpServers, mcpServerCount }
}

function projectFailureReason(error: unknown, exists: boolean): string {
  if (!exists) return '路径不存在或不是目录'
  if (error instanceof ApiError) {
    if (error.code === 'NOT_A_GIT_REPO') return '不是 Git 仓库根目录'
    if (error.code === 'PATH_NOT_ALLOWED') return '路径是符号链接，不能注册为项目'
    return error.message
  }
  return '无法读取 Git 仓库状态'
}

function nameKey(value: string): string {
  return value.trim().toLowerCase()
}

function isValidTimeZoneName(value: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value }).format(new Date())
    return true
  } catch {
    return false
  }
}

type ParsedAutomationSchedule =
  | {
      ok: true
      schedule: OrcaImportAutomationSchedule
      at: string
      weekday: number | null
      rrule?: string | null
    }
  | { ok: false; reason: string }

function parseAutomationSchedule(raw: string | null): ParsedAutomationSchedule {
  const simple = parseSimpleAutomationSchedule(raw)
  if (simple.ok) return simple
  const custom = parseRruleText(raw ?? '')
  if (custom.ok) {
    const fallbackAt = /(?:^|;)\s*FREQ=HOURLY(?:;|$)/i.test(raw ?? '') ? '00:00' : '09:00'
    return {
      ok: true,
      schedule: 'custom',
      at: custom.value.displayAt ?? fallbackAt,
      weekday: null,
      rrule: custom.value.rrule,
    }
  }
  return { ok: false, reason: custom.reason || simple.reason }
}

function parseSimpleAutomationSchedule(raw: string | null): ParsedAutomationSchedule {
  const text = (raw ?? '').trim()
  if (!text) return { ok: false, reason: '缺少 rrule 调度规则' }
  const body = text.replace(/^RRULE\s*:/i, '').trim()
  const parts = new Map<string, string>()
  for (const token of body.split(';')) {
    const trimmed = token.trim()
    if (!trimmed) continue
    const separator = trimmed.indexOf('=')
    if (separator <= 0) {
      return { ok: false, reason: `无法解析 rrule 字段：${truncateText(trimmed, 40)}` }
    }
    const key = trimmed.slice(0, separator).trim().toUpperCase()
    const value = trimmed.slice(separator + 1).trim()
    if (!key || !value) {
      return { ok: false, reason: `无法解析 rrule 字段：${truncateText(trimmed, 40)}` }
    }
    parts.set(key, value.toUpperCase())
  }
  const dayNumbers: Record<string, number> = {
    SU: 0,
    MO: 1,
    TU: 2,
    WE: 3,
    TH: 4,
    FR: 5,
    SA: 6,
  }
  const supportedKeys = new Set(['FREQ', 'INTERVAL', 'BYDAY', 'BYHOUR', 'BYMINUTE', 'WKST'])
  for (const key of parts.keys()) {
    if (!supportedKeys.has(key)) {
      return {
        ok: false,
        reason: `暂不支持 RRULE 字段 ${truncateText(key, 30)}（仅支持 FREQ、INTERVAL、BYDAY、BYHOUR、BYMINUTE、WKST）`,
      }
    }
  }
  const freq = parts.get('FREQ')
  if (!freq) return { ok: false, reason: 'rrule 缺少 FREQ 频率' }
  if (freq !== 'DAILY' && freq !== 'WEEKLY' && freq !== 'HOURLY') {
    return { ok: false, reason: `不支持的 RRULE 频率：${truncateText(freq, 30)}` }
  }
  const interval = parts.get('INTERVAL')
  if (interval !== undefined && interval !== '1') {
    return { ok: false, reason: `暂不支持 RRULE 间隔（INTERVAL=${truncateText(interval, 20)}）` }
  }
  const wkst = parts.get('WKST')
  if (wkst !== undefined && !(wkst in dayNumbers)) {
    return { ok: false, reason: `不支持的 WKST 值：${truncateText(wkst, 20)}` }
  }
  const parseSingleNumber = (
    key: string,
    min: number,
    max: number,
  ): { ok: true; value: number | null } | { ok: false; reason: string } => {
    const rawValue = parts.get(key)
    if (rawValue === undefined) return { ok: true, value: null }
    const values = rawValue.split(',').map((item) => item.trim()).filter(Boolean)
    if (values.length !== 1) {
      return {
        ok: false,
        reason: `暂不支持多个 ${key} 值（${truncateText(rawValue, 40)}）`,
      }
    }
    const single = values[0]!
    if (!/^\d+$/.test(single)) {
      return { ok: false, reason: `${key} 值无效（${truncateText(rawValue, 40)}）` }
    }
    const numeric = Number(single)
    if (!Number.isInteger(numeric) || numeric < min || numeric > max) {
      return { ok: false, reason: `${key} 超出范围（${min}–${max}）：${truncateText(rawValue, 40)}` }
    }
    return { ok: true, value: numeric }
  }
  const hourParsed = parseSingleNumber('BYHOUR', 0, 23)
  if (!hourParsed.ok) return hourParsed
  if (freq === 'HOURLY' && hourParsed.value !== null) {
    return {
      ok: false,
      reason: '暂不支持 HOURLY 规则使用 BYHOUR（Matrix 每小时调度仅支持单分钟）',
    }
  }
  const minuteParsed = parseSingleNumber('BYMINUTE', 0, 59)
  if (!minuteParsed.ok) return minuteParsed

  const parseByday = (): { ok: true; days: string[] } | { ok: false; reason: string } => {
    const rawByday = parts.get('BYDAY')
    if (!rawByday) return { ok: true, days: [] }
    const days = rawByday
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean)
    if (days.length === 0 || days.some((day) => !(day in dayNumbers))) {
      return {
        ok: false,
        reason: `不支持的 BYDAY 值：${truncateText(rawByday, 40)}（仅支持 MO–SU 单日或工作日）`,
      }
    }
    return { ok: true, days: Array.from(new Set(days)) }
  }
  const weekdayOrder = ['MO', 'TU', 'WE', 'TH', 'FR']
  const isWeekdayList = (days: string[]) =>
    days.length === weekdayOrder.length && weekdayOrder.every((day) => days.includes(day))

  let schedule: OrcaImportAutomationSchedule
  let weekday: number | null = null
  if (freq === 'DAILY') {
    const rawByday = parts.get('BYDAY')
    if (rawByday === undefined) {
      schedule = 'daily'
    } else {
      const byday = parseByday()
      if (!byday.ok) return byday
      if (!isWeekdayList(byday.days)) {
        return {
          ok: false,
          reason: `暂不支持 DAILY 与 BYDAY=${truncateText(rawByday, 40)} 的组合（仅支持工作日 MO–FR）`,
        }
      }
      schedule = 'weekdays'
    }
  } else if (freq === 'HOURLY') {
    const rawByday = parts.get('BYDAY')
    if (rawByday !== undefined) {
      return {
        ok: false,
        reason: `暂不支持 HOURLY 与 BYDAY=${truncateText(rawByday, 40)} 的组合`,
      }
    }
    schedule = 'hourly'
  } else {
    const rawByday = parts.get('BYDAY')
    if (!rawByday) return { ok: false, reason: 'WEEKLY 规则缺少 BYDAY' }
    const byday = parseByday()
    if (!byday.ok) return byday
    const uniqueDays = byday.days
    if (uniqueDays.length === 1) {
      schedule = 'weekly'
      weekday = dayNumbers[uniqueDays[0]!]!
    } else if (isWeekdayList(uniqueDays)) {
      schedule = 'weekdays'
    } else {
      return {
        ok: false,
        reason: `暂不支持每周多日规则（BYDAY=${truncateText(rawByday, 40)}），仅支持工作日（MO–FR）或单日`,
      }
    }
  }

  const hour = schedule === 'hourly' ? 0 : (hourParsed.value ?? 9)
  const minute = minuteParsed.value ?? 0
  return {
    ok: true,
    schedule,
    at: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
    weekday,
  }
}

function scanOrcaSkills(appDataDir: string): {
  rawSkills: RawSkillEntry[]
  sources: OrcaImportSkillSource[]
} {
  const rawSkills: RawSkillEntry[] = []
  const sources: OrcaImportSkillSource[] = []
  const seenFiles = new Set<string>()
  const seenDirs = new Set<string>()
  const seenBases = new Set<string>()

  const addSkillsDir = (dirPath: string, sourceKind: 'bot' | 'global', botId: string | null) => {
    const dirKey = pathKey(dirPath)
    if (seenDirs.has(dirKey)) return
    let stat: fs.Stats
    try {
      stat = fs.statSync(dirPath)
    } catch {
      return
    }
    if (!stat.isDirectory()) return
    seenDirs.add(dirKey)
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true })
    } catch {
      sources.push({ path: dirPath, readable: false, skillCount: 0, error: '无法读取技能目录' })
      return
    }
    let skillCount = 0
    let readError: string | null = null
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const skillPath = path.join(dirPath, entry.name, 'SKILL.md')
      let isFile = false
      try {
        isFile = fs.statSync(skillPath).isFile()
      } catch {
        isFile = false
      }
      if (!isFile) continue
      const fileKey = pathKey(skillPath)
      if (seenFiles.has(fileKey)) continue
      seenFiles.add(fileKey)
      skillCount += 1
      let source: string | null = null
      let fileError: string | null = null
      try {
        source = fs.readFileSync(skillPath, 'utf8')
      } catch {
        fileError = '无法读取 SKILL.md'
        readError = readError ?? fileError
      }
      rawSkills.push({
        sourcePath: skillPath,
        skillDirName: entry.name,
        sourceKind,
        botId,
        source,
        readError: fileError,
      })
    }
    sources.push({ path: dirPath, readable: true, skillCount, error: readError })
  }

  for (const baseName of ['orca', 'Orca']) {
    const baseDir = path.join(appDataDir, baseName)
    const baseKey = pathKey(baseDir)
    if (seenBases.has(baseKey)) continue
    seenBases.add(baseKey)
    let baseExists = false
    try {
      baseExists = fs.statSync(baseDir).isDirectory()
    } catch {
      baseExists = false
    }
    if (!baseExists) continue

    const botLinkedDir = path.join(baseDir, 'bot-linked-skills')
    try {
      if (fs.statSync(botLinkedDir).isDirectory()) {
        const botEntries = fs.readdirSync(botLinkedDir, { withFileTypes: true })
        for (const botEntry of botEntries) {
          if (!botEntry.isDirectory()) continue
          addSkillsDir(path.join(botLinkedDir, botEntry.name, 'skills'), 'bot', botEntry.name)
        }
      }
    } catch {
      // Ignore an unreadable bot-linked-skills directory.
    }
    addSkillsDir(path.join(baseDir, 'skills'), 'global', null)
  }

  return { rawSkills, sources }
}

function resolveAllowedKeyPath(
  raw: string,
  allowedDirs: string[],
): { ok: true; path: string } | { ok: false; reason: string } {
  const trimmed = raw.trim()
  if (!trimmed) return { ok: false, reason: 'identityFile 为空' }
  if (trimmed.length > 512) return { ok: false, reason: 'identityFile 路径过长' }
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
    return { ok: false, reason: 'identityFile 包含控制字符' }
  }
  const expanded = expandHome(trimmed)
  if (!path.isAbsolute(expanded)) {
    return { ok: false, reason: 'identityFile 必须是绝对路径或以 ~/ 开头' }
  }
  const resolved = path.resolve(expanded)
  const allowed = allowedDirs.some((root) => {
    if (!isInside(root, resolved)) return false
    try {
      const realRoot = fs.existsSync(root) ? fs.realpathSync.native(root) : root
      const realCandidate = fs.existsSync(resolved)
        ? fs.realpathSync.native(resolved)
        : resolved
      return isInside(realRoot, realCandidate)
    } catch {
      return false
    }
  })
  if (!allowed) {
    return {
      ok: false,
      reason:
        'identityFile 不在允许的私钥目录内（仅允许 ~/.ssh、STUDIO_SSH_KEY_DIRS 或 Orca 主目录的 .ssh）',
    }
  }
  let stat: fs.Stats
  try {
    stat = fs.statSync(resolved)
  } catch {
    return { ok: false, reason: 'identityFile 指定的私钥文件不存在或不可访问' }
  }
  if (!stat.isFile()) return { ok: false, reason: 'identityFile 必须指向私钥文件' }
  return { ok: true, path: resolved }
}

function buildOrcaBotBio(
  agent: string | null,
  folder: string | null,
  paused: boolean | null,
): string {
  const text = `从 Orca 导入的 Bot（原 agent：${agent ?? '未知'}；原 folder：${folder ?? '未指定'}${paused === true ? '；原状态：已暂停' : paused === false ? '；原状态：运行中' : ''}）。Orca 的 agent/模型映射与 Matrix 不完全一致，导入后默认停用，请核对模型与工具后再启用。`
  return truncateText(text, 600)
}

function formatScheduleLabel(
  schedule: OrcaImportAutomationSchedule | null,
  at: string | null,
  weekday: number | null,
  rrule?: string | null,
): string {
  if (!schedule) return '未识别调度'
  if (schedule === 'daily') return `每日 ${at ?? ''}`.trim()
  if (schedule === 'weekdays') return `工作日 ${at ?? ''}`.trim()
  if (schedule === 'hourly') return `每小时第 ${at?.slice(3) ?? '00'} 分`
  if (schedule === 'custom') return `RRULE ${truncateText(rrule ?? '', 80)}`.trim()
  const names = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
  return `每${names[weekday ?? 0] ?? '周'} ${at ?? ''}`.trim()
}

interface OrcaImportServiceDeps {
  env: Pick<RelayServices['env'], 'orcaAppDataDir' | 'orcaHomeDir'>
  db: RelayServices['db']
  projects: ProjectService
  admin: StudioCatalogAdminService
  skills: StudioSkillsService
  ssh: StudioSshRuntime
  workflows: StudioWorkflowService
  plugins: StudioPluginsService
  studio: RelayServices['studio']
}

interface ExistingBotProfileInfo {
  id: string
  name: string
  version: number
  enabled: boolean
  bio: string
}

interface ExistingBotTargetInfo {
  id: string
  name: string
  version: number
}

function sameStringArray(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

class OrcaImportService {
  constructor(private readonly deps: OrcaImportServiceDeps) {}

  private sshAllowedKeyDirs(): string[] {
    const envKeyDirs = (process.env.STUDIO_SSH_KEY_DIRS ?? '')
      .split(path.delimiter)
      .map((entry) => entry.trim())
      .filter(Boolean)
    return [
      path.join(os.homedir(), '.ssh'),
      ...envKeyDirs,
      path.join(this.deps.env.orcaHomeDir, '.ssh'),
    ].map((entry) => path.resolve(expandHome(entry)))
  }

  private findEnabledBotTarget(profileId: string): ExistingBotTargetInfo | null {
    const row = this.deps.db
      .prepare(
        `SELECT id, name, version, enabled FROM studio_targets
         WHERE kind = 'bot' AND id = ?
         ORDER BY version DESC LIMIT 1`,
      )
      .get(profileId) as
      | { id: string; name: string; version: number; enabled: number }
      | undefined
    if (!row || Number(row.enabled) !== 1) return null
    return { id: row.id, name: row.name, version: Number(row.version) }
  }

  private listEnabledBotTargets(): ExistingBotTargetInfo[] {
    const rows = this.deps.db
      .prepare(
        `SELECT t.id, t.name, t.version, t.enabled FROM studio_targets t
         WHERE t.kind = 'bot'
           AND t.version = (
             SELECT MAX(t2.version) FROM studio_targets t2
             WHERE t2.kind = 'bot' AND t2.id = t.id
           )
         ORDER BY t.id ASC`,
      )
      .all() as Array<{ id: string; name: string; version: number; enabled: number }>
    return rows
      .filter((row) => Number(row.enabled) === 1)
      .map((row) => ({ id: row.id, name: row.name, version: Number(row.version) }))
  }

  private resolveAutomationOwner(
    raw: RawAutomationEntry,
    rawBots: RawBotEntry[],
    existingBotByName: Map<string, ExistingBotProfileInfo>,
    existingBotInfos: ExistingBotProfileInfo[],
    enabledTargets: ExistingBotTargetInfo[],
  ): {
    ownerId: string | null
    ownerVersion: number | null
    ownerName: string | null
    reason: string | null
  } {
    const lookupName = (name: string) => {
      const trimmed = truncateText(name.trim(), 40)
      if (!trimmed) {
        return {
          ownerId: null,
          ownerVersion: null,
          ownerName: null,
          reason: '关联的 Orca Bot 缺少名称，无法映射到 Matrix Bot。',
        }
      }
      const existing = existingBotByName.get(nameKey(trimmed))
      if (existing) {
        const target = this.findEnabledBotTarget(existing.id)
        if (target) {
          return {
            ownerId: target.id,
            ownerVersion: target.version,
            ownerName: target.name,
            reason: null,
          }
        }
        return {
          ownerId: null,
          ownerVersion: null,
          ownerName: existing.name,
          reason: `关联 Bot「${existing.name}」已在 Matrix 中但处于停用状态，请先启用该 Bot 后再导入此自动化。`,
        }
      }
      return {
        ownerId: null,
        ownerVersion: null,
        ownerName: trimmed,
        reason: `关联的 Orca Bot「${trimmed}」尚未导入或未启用；请先导入并在 Bot 设置中启用后再导入此自动化。`,
      }
    }

    const matches: RawBotEntry[] = []
    if (raw.botId) {
      const wanted = nameKey(raw.botId)
      for (const bot of rawBots) {
        if (bot.sourceId && nameKey(bot.sourceId) === wanted) matches.push(bot)
      }
    }
    if (raw.botName) {
      const wanted = nameKey(raw.botName)
      for (const bot of rawBots) {
        if (bot.name && nameKey(bot.name) === wanted && !matches.includes(bot)) matches.push(bot)
      }
    }
    const agentLookup = raw.agentId?.trim() ?? ''
    if (matches.length === 0 && agentLookup) {
      const wanted = nameKey(agentLookup)
      for (const bot of rawBots) {
        if (
          (bot.agent && nameKey(bot.agent) === wanted) ||
          (bot.sourceId && nameKey(bot.sourceId) === wanted) ||
          (bot.name && nameKey(bot.name) === wanted)
        ) {
          matches.push(bot)
        }
      }
    }
    if (matches.length > 0) {
      const names = new Map<string, string>()
      for (const bot of matches) {
        const name = truncateText(bot.name?.trim() ?? '', 40)
        if (name) names.set(nameKey(name), name)
      }
      if (names.size === 0) {
        return {
          ownerId: null,
          ownerVersion: null,
          ownerName: null,
          reason: '匹配到 Orca Bot 但缺少可用名称，无法映射到 Matrix Bot。',
        }
      }
      if (names.size > 1) {
        return {
          ownerId: null,
          ownerVersion: null,
          ownerName: null,
          reason: `多个 Orca Bot 匹配 agentId ${truncateText(agentLookup || raw.botName || raw.botId || '', 60)}，无法唯一确定关联 Bot。`,
        }
      }
      return lookupName([...names.values()][0]!)
    }

    if (agentLookup) {
      const lowerAgent = agentLookup.toLowerCase()
      const bioMatched = existingBotInfos.filter((bot) => {
        const bio = bot.bio.toLowerCase()
        return (
          bio.includes(`原 agent：${lowerAgent}`) ||
          bio.includes(`原 agent: ${lowerAgent}`)
        )
      })
      if (bioMatched.length === 1) {
        const bot = bioMatched[0]!
        return lookupName(bot.name)
      }
      if (bioMatched.length > 1) {
        return {
          ownerId: null,
          ownerVersion: null,
          ownerName: null,
          reason: `多个已导入的 Matrix Bot 对应 agentId ${truncateText(agentLookup, 60)}，无法唯一确定关联 Bot。`,
        }
      }
      const directMatched = existingBotInfos.filter(
        (bot) =>
          nameKey(bot.name) === nameKey(agentLookup) || nameKey(bot.id) === nameKey(agentLookup),
      )
      if (directMatched.length === 1) return lookupName(directMatched[0]!.name)
      if (directMatched.length > 1) {
        return {
          ownerId: null,
          ownerVersion: null,
          ownerName: null,
          reason: `多个已有 Bot 匹配 ${truncateText(agentLookup, 60)}，无法唯一确定关联 Bot。`,
        }
      }
    }

    const builtinBotIds = new Set(['bot-release', 'bot-review'])
    const fallbackTargets = enabledTargets.filter((target) => !builtinBotIds.has(target.id))
    if (fallbackTargets.length === 1) {
      const only = fallbackTargets[0]!
      return {
        ownerId: only.id,
        ownerVersion: only.version,
        ownerName: only.name,
        reason: null,
      }
    }
    return {
      ownerId: null,
      ownerVersion: null,
      ownerName: null,
      reason:
        enabledTargets.length === 0
          ? '未找到可用的 Matrix Bot 目标，请先导入并启用对应 Bot。'
          : `无法唯一确定关联的 Matrix Bot${agentLookup ? `（Orca agentId：${truncateText(agentLookup, 60)}）` : ''}，请先导入并启用对应 Bot。`,
    }
  }

  async detect(): Promise<OrcaImportDetection> {
    const warnings: string[] = []
    const profileSources: OrcaImportProfileSource[] = []
    const configSources: OrcaImportConfigSource[] = []
    const rawProjects: RawProjectEntry[] = []
    const rawProviders: RawProviderEntry[] = []
    const rawMcpServers: RawMcpServerEntry[] = []
    const rawSshTargets: RawSshTargetEntry[] = []
    const rawBots: RawBotEntry[] = []
    const rawAutomations: RawAutomationEntry[] = []

    for (const profile of discoverProfileDatabases(this.deps.env.orcaAppDataDir)) {
      try {
        const result = readProfileState(profile.dbPath)
        profileSources.push({
          path: profile.dbPath,
          profileId: profile.profileId,
          readable: true,
          projectCount: result.projectCount,
          sshTargetCount: result.sshTargets.length,
          botCount: result.bots.length,
          automationCount: result.automations.length,
          error: null,
        })
        rawProjects.push(...result.projects)
        rawSshTargets.push(...result.sshTargets)
        rawBots.push(...result.bots)
        rawAutomations.push(...result.automations)
      } catch {
        profileSources.push({
          path: profile.dbPath,
          profileId: profile.profileId,
          readable: false,
          projectCount: 0,
          sshTargetCount: 0,
          botCount: 0,
          automationCount: 0,
          error: '无法读取该 Orca 配置数据库',
        })
        warnings.push(`无法读取 Orca 配置：${profile.dbPath}`)
      }
    }

    for (const configPath of discoverOpencodeConfigFiles(this.deps.env.orcaHomeDir)) {
      try {
        const result = readOpencodeConfig(configPath)
        configSources.push({
          path: configPath,
          readable: true,
          providerCount: result.providerCount,
          mcpServerCount: result.mcpServerCount,
          error: null,
        })
        rawProviders.push(...result.providers)
        rawMcpServers.push(...result.mcpServers)
      } catch {
        configSources.push({
          path: configPath,
          readable: false,
          providerCount: 0,
          mcpServerCount: 0,
          error: '配置文件不是有效的 JSON/JSONC',
        })
        warnings.push(`无法解析 OpenCode 配置：${configPath}`)
      }
    }

    const { rawSkills, sources: skillSources } = scanOrcaSkills(this.deps.env.orcaAppDataDir)

    const existingProjects = await this.deps.projects.list(false)
    const existingByPath = new Map<string, { id: string; code: string }>()
    const existingProjectInfoByPath = new Map<string, { id: string; name: string }>()
    const takenCodes = new Set<string>()
    for (const project of existingProjects) {
      existingByPath.set(pathKey(project.path), { id: project.id, code: project.code })
      existingProjectInfoByPath.set(pathKey(project.path), { id: project.id, name: project.name })
      takenCodes.add(project.code.toUpperCase())
    }

    const projects: OrcaImportProjectCandidate[] = []
    const seenRawPaths = new Set<string>()
    let projectIndex = 0
    for (const raw of rawProjects) {
      const key = pathKey(raw.path)
      if (seenRawPaths.has(key)) continue
      seenRawPaths.add(key)
      let exists = false
      try {
        exists = fs.statSync(raw.path).isDirectory()
      } catch {
        exists = false
      }
      let gitRepo = false
      let branch: string | null = null
      let inspectError: unknown = null
      let canonicalPath = raw.path
      if (exists) {
        try {
          const info = await inspectProjectRepository(raw.path)
          gitRepo = true
          canonicalPath = info.path
          branch = info.branch
        } catch (error) {
          inspectError = error
        }
      }
      const existing = existingByPath.get(pathKey(canonicalPath)) ?? null
      const eligible = exists && gitRepo && !existing
      let reason: string | null = null
      if (!exists) reason = projectFailureReason(inspectError, exists)
      else if (!gitRepo) reason = projectFailureReason(inspectError, exists)
      else if (existing) reason = `已在 Matrix 中注册为 ${existing.code}`
      const suggestedCode = suggestProjectCode(raw.name, raw.path, projectIndex, takenCodes)
      projectIndex += 1
      projects.push({
        id: `orca-project-${shortHash(raw.profilePath, raw.path, raw.sourceId)}`,
        name: raw.name,
        path: canonicalPath,
        kind: raw.kind,
        exists,
        gitRepo,
        branch,
        eligible,
        reason,
        suggestedCode,
        existingProjectId: existing?.id ?? null,
        existingCode: existing?.code ?? null,
      })
    }
    const projectCandidateByPath = new Map<string, OrcaImportProjectCandidate>()
    for (const project of projects) {
      const key = pathKey(project.path)
      if (!projectCandidateByPath.has(key)) projectCandidateByPath.set(key, project)
    }

    const existingProviders = this.deps.admin.listProviders().items
    const providers: OrcaImportProviderCandidate[] = []
    const seenProviderIds = new Set<string>()
    for (const raw of rawProviders) {
      const id = `orca-provider-${shortHash(raw.configPath, raw.sourceKey)}`
      if (seenProviderIds.has(id)) continue
      seenProviderIds.add(id)
      const supported = raw.protocol !== null
      const suffix = envSuffix(raw.sourceKey)
      const keyEnvName = `MATRIX_STUDIO_KEY_${suffix}`
      const urlEnvName = `MATRIX_STUDIO_URL_${suffix}`
      const checkedEndpoint = raw.endpoint ? validateProviderEndpoint(raw.endpoint) : null
      const loopback = checkedEndpoint?.ok ? checkedEndpoint.loopback : false
      const needsCredentialRef = raw.credentialKind !== 'none' || !loopback
      const suggestedCredentialRef = needsCredentialRef ? `env:${keyEnvName}` : null
      let credentialState = 'missing'
      if (raw.protocol && raw.endpoint) {
        credentialState = inspectProviderCredential(
          raw.protocol,
          raw.endpoint,
          suggestedCredentialRef,
        ).state
      }
      const envReady = credentialState === 'ready'
      const requiresEnvSetup = needsCredentialRef && !envReady
      const existing =
        raw.endpoint && raw.protocol
          ? (existingProviders.find(
              (item) => item.protocol === raw.protocol && item.endpoint === raw.endpoint,
            ) ?? null)
          : null
      let reason: string | null = null
      if (!supported) reason = '协议暂不支持（当前仅支持 openai-compatible / openai-responses）'
      else if (raw.endpointProblem) reason = raw.endpointProblem
      else if (!raw.endpoint) reason = '缺少有效的服务地址'
      else if (existing) reason = `已存在相同协议与地址的供应商：${existing.name}`
      providers.push({
        id,
        sourceKey: raw.sourceKey,
        name: raw.name,
        protocol: raw.protocol ?? 'unsupported',
        endpoint: raw.endpoint,
        supported,
        eligible: supported && !!raw.endpoint && !existing,
        reason,
        credential: {
          kind: raw.credentialKind,
          sourceEnvVar: raw.sourceEnvVar,
          suggestedCredentialRef,
          keyEnvName: needsCredentialRef ? keyEnvName : null,
          urlEnvName: needsCredentialRef ? urlEnvName : null,
          requiresEnvSetup,
          envReady,
          credentialState,
        },
        suggestedModels: raw.suggestedModels,
        existingProviderId: existing?.id ?? null,
        existingProviderName: existing?.name ?? null,
      })
    }

    const existingServers = this.deps.skills
      .listMcpServers({})
      .items.map((item) => {
        const record = item as Record<string, unknown>
        return {
          id: typeof record.id === 'string' ? record.id : '',
          name: typeof record.name === 'string' ? record.name : '',
          transport: typeof record.transport === 'string' ? record.transport : '',
          command: typeof record.command === 'string' ? record.command : null,
          args: Array.isArray(record.args)
            ? record.args.filter((value): value is string => typeof value === 'string')
            : [],
          url: typeof record.url === 'string' ? record.url : null,
        }
      })
    const mcpServers: OrcaImportMcpServerCandidate[] = []
    const seenMcpIds = new Set<string>()
    const seenMcpKeys = new Set<string>()
    for (const raw of rawMcpServers) {
      const id = `orca-mcp-${shortHash(raw.configPath, raw.sourceKey)}`
      if (seenMcpIds.has(id)) continue
      seenMcpIds.add(id)
      const supported = raw.transport !== null
      const transport: OrcaImportMcpServerCandidate['transport'] = raw.transport ?? 'unsupported'
      const keyEnvName = raw.sourceEnvVar
        ? `MATRIX_STUDIO_KEY_${envSuffix(raw.sourceKey)}`
        : null
      const derivedCredentialRef = keyEnvName ? `env:${keyEnvName}` : null
      const credentialRef =
        derivedCredentialRef && isValidStudioCredentialRef(derivedCredentialRef)
          ? derivedCredentialRef
          : null
      const envReady =
        credentialRef && keyEnvName ? Boolean(process.env[keyEnvName]?.trim()) : false
      const redactedSecrets =
        raw.hasRedactedSecrets || (Boolean(raw.sourceEnvVar) && !credentialRef)
      const requiresEnvSetup = credentialRef ? !envReady : redactedSecrets
      const dedupKey =
        raw.transport === 'stdio'
          ? `stdio|${raw.command ?? ''}|${JSON.stringify(raw.args)}`
          : raw.transport === 'http'
            ? `http|${raw.url ?? ''}`
            : null
      let existing: (typeof existingServers)[number] | null = null
      if (raw.transport === 'stdio' && raw.command) {
        existing =
          existingServers.find(
            (item) =>
              item.transport === 'stdio' &&
              item.command === raw.command &&
              sameStringArray(item.args, raw.args),
          ) ?? null
      } else if (raw.transport === 'http' && raw.url) {
        existing =
          existingServers.find(
            (item) => item.transport === 'http' && item.url === raw.url,
          ) ?? null
      }
      let duplicate = false
      if (dedupKey) {
        if (seenMcpKeys.has(dedupKey)) duplicate = true
        else seenMcpKeys.add(dedupKey)
      }
      let reason: string | null = null
      if (raw.transportProblem) reason = raw.transportProblem
      else if (raw.commandProblem) reason = raw.commandProblem
      else if (raw.urlProblem) reason = raw.urlProblem
      else if (existing) reason = `已存在相同的 MCP 服务：${existing.name || existing.id}`
      else if (duplicate) reason = '与其他 Orca/OpenCode 配置中的 MCP 服务重复'
      const eligible =
        supported && !raw.transportProblem && !raw.commandProblem && !raw.urlProblem && !existing && !duplicate
      mcpServers.push({
        id,
        sourceKey: truncateText(raw.sourceKey, 120),
        name: truncateText(raw.sourceKey || 'MCP 服务', 80),
        transport,
        supported,
        command: raw.transport === 'stdio' ? raw.command : null,
        args: raw.transport === 'stdio' ? raw.args : [],
        url: raw.transport === 'http' ? raw.url : null,
        credentialRef,
        sourceEnvVar: raw.sourceEnvVar,
        keyEnvName: credentialRef ? keyEnvName : null,
        envReady,
        requiresEnvSetup,
        hasRedactedSecrets: redactedSecrets,
        enabledOnImport: false,
        eligible,
        reason,
        existingServerId: existing?.id ?? null,
        existingServerName: existing?.name || null,
      })
    }

    const existingHosts = this.deps.ssh.listHosts().items
    const allowedKeyDirs = this.sshAllowedKeyDirs()
    const sshHosts: OrcaImportSshHostCandidate[] = []
    const seenSshIds = new Set<string>()
    const seenSshNames = new Set<string>()
    const seenSshAddresses = new Set<string>()
    for (const raw of rawSshTargets) {
      const rawHost = firstString(raw.host, raw.configHost)
      const idBase = shortHash(
        raw.profilePath,
        raw.sourceId ?? '',
        rawHost ?? '',
        String(raw.portRaw ?? ''),
        raw.username ?? '',
      )
      const id = `orca-ssh-${idBase}`
      if (seenSshIds.has(id)) continue
      seenSshIds.add(id)
      const rawName = firstString(raw.label, raw.configHost, raw.host, raw.sourceId) || 'Orca SSH'
      const name = truncateText(rawName, 100)
      let port = 22
      if (raw.portRaw !== undefined && raw.portRaw !== null && String(raw.portRaw).trim() !== '') {
        const numeric =
          typeof raw.portRaw === 'number' ? raw.portRaw : Number(String(raw.portRaw).trim())
        port = Number.isInteger(numeric) ? numeric : Number.NaN
      }
      let address = ''
      let user = ''
      let addressProblem: string | null = null
      let userProblem: string | null = null
      let portProblem: string | null = null
      let nameProblem: string | null = null
      if (!rawHost) addressProblem = '缺少 SSH 主机地址'
      else {
        try {
          address = validateSshAddress(rawHost)
        } catch (error) {
          addressProblem = error instanceof Error ? error.message : 'SSH 主机地址无效'
        }
      }
      if (!raw.username) userProblem = '缺少 SSH 用户名 username'
      else {
        try {
          user = validateSshUser(raw.username)
        } catch (error) {
          userProblem = error instanceof Error ? error.message : 'SSH 用户名无效'
        }
      }
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        portProblem = 'SSH 端口无效（必须为 1–65535 的整数）'
      }
      if (!name) nameProblem = '缺少 SSH 名称'
      else if (/[\u0000-\u001f\u007f]/.test(name)) nameProblem = 'SSH 名称包含控制字符'
      const identityFile = firstString(raw.identityFile)
      const auth: 'key' | 'agent' = identityFile ? 'key' : 'agent'
      let credentialRef: string | null = null
      let keyProblem: string | null = null
      if (auth === 'key' && identityFile) {
        const resolved = resolveAllowedKeyPath(identityFile, allowedKeyDirs)
        if (resolved.ok) credentialRef = resolved.path
        else keyProblem = resolved.reason
      }
      const validTarget = Boolean(address) && Boolean(user) && port >= 1 && port <= 65535
      const existingHost =
        existingHosts.find(
          (host) =>
            nameKey(host.name) === nameKey(name) ||
            (validTarget &&
              host.address.toLowerCase() === address.toLowerCase() &&
              Number(host.port) === port &&
              nameKey(host.user) === nameKey(user)),
        ) ?? null
      const nameK = nameKey(name)
      const addressK = `${address.toLowerCase()}|${port}|${user.toLowerCase()}`
      let duplicate = false
      if (seenSshNames.has(nameK) || (validTarget && seenSshAddresses.has(addressK))) {
        duplicate = true
      } else {
        seenSshNames.add(nameK)
        if (validTarget) seenSshAddresses.add(addressK)
      }
      let reason: string | null = null
      if (addressProblem) reason = addressProblem
      else if (userProblem) reason = userProblem
      else if (portProblem) reason = portProblem
      else if (nameProblem) reason = nameProblem
      else if (existingHost) reason = `已存在同名或同地址的 SSH 主机：${existingHost.name}`
      else if (keyProblem) reason = keyProblem
      else if (duplicate) reason = '与其他 Orca SSH 目标重复'
      const eligible =
        !addressProblem &&
        !userProblem &&
        !portProblem &&
        !nameProblem &&
        !existingHost &&
        !keyProblem &&
        !duplicate
      sshHosts.push({
        id,
        sourceId: raw.sourceId,
        name,
        address: address || rawHost || '',
        port: Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 22,
        user: user || raw.username || '',
        auth,
        identityFile,
        credentialRef,
        eligible,
        reason,
        existingHostId: existingHost?.hostId ?? null,
        existingHostName: existingHost?.name ?? null,
      })
    }

    const existingSkills = this.deps.skills.listSkills({}).items as Array<Record<string, unknown>>
    const existingSkillByKey = new Map<string, { id: string; name: string }>()
    for (const item of existingSkills) {
      if (typeof item.key === 'string' && typeof item.id === 'string') {
        existingSkillByKey.set(item.key, {
          id: item.id,
          name: typeof item.name === 'string' ? item.name : item.key,
        })
      }
    }
    const skills: OrcaImportSkillCandidate[] = []
    const seenSkillIds = new Set<string>()
    const seenSkillKeys = new Set<string>()
    for (const raw of rawSkills) {
      const id = `orca-skill-${shortHash(raw.sourcePath)}`
      if (seenSkillIds.has(id)) continue
      seenSkillIds.add(id)
      let key: string | null = null
      let name = raw.skillDirName || 'SKILL'
      let description: string | null = null
      let parsedError: string | null = null
      if (raw.readError || raw.source === null) {
        parsedError = raw.readError ?? '无法读取 SKILL.md'
      } else {
        try {
          const validated = this.deps.skills.validateSkill({
            source: raw.source,
            fileName: 'SKILL.md',
          })
          key = validated.parsed.key
          name = validated.parsed.name
          description = truncateText(validated.parsed.description, 300)
        } catch (error) {
          const detail = error instanceof Error ? error.message : '无法解析 SKILL.md'
          parsedError = truncateText(`技能格式无效：${detail}`, 300)
        }
      }
      const existingSkill = key ? (existingSkillByKey.get(key) ?? null) : null
      let duplicate = false
      if (key) {
        if (seenSkillKeys.has(key)) duplicate = true
        else seenSkillKeys.add(key)
      }
      let reason: string | null = null
      if (parsedError) reason = parsedError
      else if (existingSkill) reason = `已存在同名技能 key：${key}（${existingSkill.name}）`
      else if (duplicate) reason = `与其他 Orca 技能 key 重复：${key}`
      const eligible = !parsedError && !existingSkill && !duplicate && Boolean(key)
      skills.push({
        id,
        sourcePath: raw.sourcePath,
        sourceKind: raw.sourceKind,
        botId: raw.botId,
        key,
        name: truncateText(name || raw.skillDirName || 'SKILL', 64),
        description,
        eligible,
        reason,
        existingSkillId: existingSkill?.id ?? null,
        existingSkillName: existingSkill?.name ?? null,
      })
    }

    const existingBotProfiles = this.deps.admin.listProfiles({ kind: 'bot' }).items
    const existingBotInfos: ExistingBotProfileInfo[] = existingBotProfiles.map((item) => ({
      id: item.id,
      name: item.name,
      version: item.version,
      enabled: item.enabled,
      bio: item.bio,
    }))
    const existingBotByName = new Map<string, ExistingBotProfileInfo>()
    for (const bot of existingBotInfos) {
      if (!existingBotByName.has(nameKey(bot.name))) existingBotByName.set(nameKey(bot.name), bot)
    }
    const enabledBotTargets = this.listEnabledBotTargets()

    const bots: OrcaImportBotCandidate[] = []
    const seenBotIds = new Set<string>()
    const seenBotNames = new Set<string>()
    for (const raw of rawBots) {
      const id = `orca-bot-${shortHash(raw.profilePath, raw.sourceId ?? '', raw.name ?? '')}`
      if (seenBotIds.has(id)) continue
      seenBotIds.add(id)
      const rawName = raw.name?.trim() ?? ''
      const name = truncateText(rawName || raw.sourceId || 'Orca Bot', 40)
      const existingBot = rawName ? (existingBotByName.get(nameKey(name)) ?? null) : null
      const duplicate = seenBotNames.has(nameKey(name))
      if (!duplicate) seenBotNames.add(nameKey(name))
      let reason: string | null = null
      if (!rawName) reason = '缺少 Bot 名称'
      else if (existingBot) reason = `已存在同名 Bot：${existingBot.name}`
      else if (duplicate) reason = '与其他 Orca Bot 名称重复'
      const bio = buildOrcaBotBio(raw.agent, raw.folder, raw.paused)
      bots.push({
        id,
        sourceId: raw.sourceId,
        name,
        agent: raw.agent,
        folder: raw.folder,
        paused: raw.paused,
        bio,
        eligible: !reason,
        reason,
        existingBotId: existingBot?.id ?? null,
        existingBotName: existingBot?.name ?? null,
      })
    }

    const existingAutomations = this.deps.workflows.listAutomations({}).items
    const existingAutomationByName = new Map<string, { id: string; name: string }>()
    for (const item of existingAutomations) {
      const key = nameKey(item.name)
      if (!existingAutomationByName.has(key)) {
        existingAutomationByName.set(key, { id: item.id, name: item.name })
      }
    }
    const automations: OrcaImportAutomationCandidate[] = []
    const seenAutomationIds = new Set<string>()
    const seenAutomationNames = new Set<string>()
    for (const raw of rawAutomations) {
      const id = `orca-automation-${shortHash(raw.profilePath, raw.sourceId ?? '', raw.name ?? '')}`
      if (seenAutomationIds.has(id)) continue
      seenAutomationIds.add(id)
      const rawName = raw.name?.trim() ?? ''
      const name = truncateText(rawName || 'Orca 自动化', 120)
      const existingAutomation = existingAutomationByName.get(nameKey(name)) ?? null
      const duplicate = seenAutomationNames.has(nameKey(name))
      if (!duplicate) seenAutomationNames.add(nameKey(name))
      const scheduleParsed = parseAutomationSchedule(raw.rrule)
      const schedule = scheduleParsed.ok ? scheduleParsed.schedule : null
      const at = scheduleParsed.ok ? scheduleParsed.at : null
      const weekday = scheduleParsed.ok ? scheduleParsed.weekday : null
      const normalizedRrule = scheduleParsed.ok ? (scheduleParsed.rrule ?? null) : null
      let timeZone: string | null = null
      let timeZoneProblem: string | null = null
      const rawTimeZone = raw.timezone?.trim() ?? ''
      if (!rawTimeZone) timeZone = 'UTC'
      else if (!isValidTimeZoneName(rawTimeZone)) {
        timeZoneProblem = `无效的 IANA 时区：${truncateText(rawTimeZone, 40)}`
      } else timeZone = rawTimeZone
      const instruction = raw.prompt?.trim() ?? ''
      let instructionProblem: string | null = null
      if (!instruction) instructionProblem = '缺少自动化指令 prompt'
      else if (instruction.length > 4000) instructionProblem = '自动化指令 prompt 超过 4000 个字符'
      const precheckCommand = raw.precheckCommand?.trim() || null
      const precheckProblem =
        precheckCommand && precheckCommand.length > 1000
          ? 'precheck.command 超过 1000 个字符'
          : null
      const rawHostId = raw.hostId?.trim() ?? ''
      const hostProblem =
        rawHostId && rawHostId.toLowerCase() !== 'local'
          ? `暂不支持导入运行在远程主机上的 Orca 自动化（hostId：${truncateText(rawHostId, 60)}）`
          : null
      let projectId: string | null = null
      let projectName: string | null = null
      let projectPath: string | null = raw.projectPath
      let projectProblem: string | null = null
      if (!raw.projectPath) {
        projectProblem = '无法映射 Orca 自动化关联的项目（缺少 projectId / runContext.repoId 或对应项目路径）'
      } else {
        const existingProject = existingProjectInfoByPath.get(pathKey(raw.projectPath))
        if (existingProject) {
          projectId = existingProject.id
          projectName = existingProject.name
        } else {
          const candidateProject = projectCandidateByPath.get(pathKey(raw.projectPath))
          if (candidateProject && candidateProject.eligible) {
            projectName = candidateProject.name
            projectPath = candidateProject.path
          } else if (candidateProject) {
            projectProblem = `关联的 Orca 项目当前不可导入：${candidateProject.reason ?? '不可导入'}`
          } else {
            projectProblem = `未找到关联的 Matrix 项目：${truncateText(raw.projectPath, 120)}`
          }
        }
      }
      const owner = this.resolveAutomationOwner(
        raw,
        rawBots,
        existingBotByName,
        existingBotInfos,
        enabledBotTargets,
      )
      let reason: string | null = null
      if (existingAutomation) reason = `已存在同名自动化：${existingAutomation.name}`
      else if (duplicate) reason = '与其他 Orca 自动化名称重复'
      else if (hostProblem) reason = hostProblem
      else if (instructionProblem) reason = instructionProblem
      else if (!scheduleParsed.ok) reason = scheduleParsed.reason
      else if (timeZoneProblem) reason = timeZoneProblem
      else if (precheckProblem) reason = precheckProblem
      else if (projectProblem) reason = projectProblem
      else if (owner.reason) reason = owner.reason
      const eligible =
        !existingAutomation &&
        !duplicate &&
        !hostProblem &&
        !instructionProblem &&
        scheduleParsed.ok &&
        !timeZoneProblem &&
        !precheckProblem &&
        !projectProblem &&
        !owner.reason
      automations.push({
        id,
        sourceId: raw.sourceId,
        name,
        agentId: raw.agentId,
        instruction: truncateText(instruction, 4000) || null,
        schedule,
        at,
        weekday,
        dtstart: raw.dtstart,
        timeZone,
        precheckCommand,
        rrule: normalizedRrule ?? raw.rrule,
        sourceEnabled: raw.enabled,
        orcaProjectId: raw.projectId,
        projectPath,
        projectId,
        projectName,
        ownerId: owner.ownerId,
        ownerVersion: owner.ownerVersion,
        ownerName: owner.ownerName,
        eligible,
        reason,
        existingAutomationId: existingAutomation?.id ?? null,
        existingAutomationName: existingAutomation?.name ?? null,
      })
    }

    ensureOrcaImportSessionSchema(this.deps.db)
    const existingPluginItems = this.deps.plugins.listInstalled().items as Array<
      Record<string, unknown>
    >
    const existingPlugins = existingPluginItems
      .map((item) => ({
        id: String(item.id ?? ''),
        name: String(item.name ?? ''),
        pluginKey: String(item.pluginKey ?? ''),
      }))
      .filter((item) => item.id && item.pluginKey)
    const pluginScan = scanOrcaPlugins(this.deps.env.orcaAppDataDir, existingPlugins)
    warnings.push(...pluginScan.warnings)
    const existingSessions = new Map<string, string>()
    try {
      const rows = this.deps.db
        .prepare('SELECT source_key, conversation_id FROM studio_orca_import_sessions')
        .all() as Array<{ source_key: string; conversation_id: string }>
      for (const row of rows) existingSessions.set(row.source_key, row.conversation_id)
    } catch {
      // Existing mapping table may be unreadable on a damaged database.
    }
    const sessionScan = scanOrcaSessions(this.deps.env.orcaAppDataDir, existingSessions)
    warnings.push(...sessionScan.warnings)

    return {
      detected:
        profileSources.length > 0 ||
        configSources.length > 0 ||
        skillSources.length > 0 ||
        pluginScan.plugins.length > 0 ||
        sessionScan.sessions.length > 0,
      sources: { orcaProfiles: profileSources, opencodeConfigs: configSources },
      skillSources,
      warnings,
      projects,
      providers,
      mcpServers,
      sshHosts,
      skills,
      bots,
      automations,
      plugins: pluginScan.plugins,
      sessions: sessionScan.sessions,
    }
  }

  async importSelection(selection: OrcaImportSelection): Promise<{ results: OrcaImportResultItem[] }> {
    const selectedProjects = selection.projects ?? []
    const selectedProviders = selection.providers ?? []
    const selectedMcpServers = selection.mcpServers ?? []
    const selectedSshHosts = selection.sshHosts ?? []
    const selectedSkills = selection.skills ?? []
    const selectedBots = selection.bots ?? []
    const selectedAutomations = selection.automations ?? []
    const selectedPlugins = selection.plugins ?? []
    const selectedSessions = selection.sessions ?? []
    const selectionCount =
      selectedProjects.length +
      selectedProviders.length +
      selectedMcpServers.length +
      selectedSshHosts.length +
      selectedSkills.length +
      selectedBots.length +
      selectedAutomations.length +
      selectedPlugins.length +
      selectedSessions.length
    if (selectionCount === 0) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        '至少选择一项要导入的 Orca 配置。',
        'Select at least one Orca configuration item to import.',
      )
    }
    const detection = await this.detect()
    const projectById = new Map(detection.projects.map((item) => [item.id, item]))
    const providerById = new Map(detection.providers.map((item) => [item.id, item]))
    const mcpById = new Map(detection.mcpServers.map((item) => [item.id, item]))
    const sshById = new Map(detection.sshHosts.map((item) => [item.id, item]))
    const skillById = new Map(detection.skills.map((item) => [item.id, item]))
    const botById = new Map(detection.bots.map((item) => [item.id, item]))
    const automationById = new Map(detection.automations.map((item) => [item.id, item]))
    const pluginById = new Map((detection.plugins ?? []).map((item) => [item.id, item]))
    const sessionById = new Map((detection.sessions ?? []).map((item) => [item.id, item]))
    const results: OrcaImportResultItem[] = []

    const baseResult = (
      kind: OrcaImportResultItem['kind'],
      id: string,
      name: string,
    ): OrcaImportResultItem => ({
      kind,
      id,
      name,
      status: 'failed',
      code: null,
      message: null,
      projectId: null,
      providerId: null,
      credentialState: null,
      credentialReason: null,
      keyEnvName: null,
      urlEnvName: null,
      suggestedModels: [],
      mcpServerId: null,
      sshHostId: null,
      skillId: null,
      botId: null,
      automationId: null,
      pluginId: null,
      conversationId: null,
    })

    const seenProjects = new Set<string>()
    for (const choice of selectedProjects) {
      if (seenProjects.has(choice.id)) continue
      seenProjects.add(choice.id)
      const candidate = projectById.get(choice.id)
      if (!candidate) {
        results.push({
          ...baseResult('project', choice.id, choice.name ?? ''),
          message: '候选项目不存在或 Orca 配置已变化，请重新扫描。',
        })
        continue
      }
      const name = truncateText(firstString(choice.name, candidate.name) || candidate.name, 80)
      if (candidate.existingProjectId) {
        results.push({
          ...baseResult('project', candidate.id, name),
          status: 'skipped',
          code: candidate.existingCode,
          projectId: candidate.existingProjectId,
          message: `已在 Matrix 中注册为 ${candidate.existingCode}，已跳过。`,
        })
        continue
      }
      if (!candidate.eligible) {
        results.push({
          ...baseResult('project', candidate.id, name),
          message: candidate.reason || '该项目当前不可导入。',
        })
        continue
      }
      const code = truncateText(
        (choice.code?.trim() || candidate.suggestedCode).toUpperCase(),
        32,
      )
      try {
        const project = await this.deps.projects.register({
          code,
          name,
          path: candidate.path,
          allowedHarnesses: ['PI', 'DSH', 'OPENCODE'],
        })
        results.push({
          ...baseResult('project', candidate.id, project.name),
          status: 'imported',
          code: project.code,
          projectId: project.id,
        })
      } catch (error) {
        results.push({
          ...baseResult('project', candidate.id, name),
          code,
          message: error instanceof Error ? error.message : '项目导入失败。',
        })
      }
    }

    const seenProviders = new Set<string>()
    for (const choice of selectedProviders) {
      if (seenProviders.has(choice.id)) continue
      seenProviders.add(choice.id)
      const candidate = providerById.get(choice.id)
      if (!candidate) {
        results.push({
          ...baseResult('provider', choice.id, choice.name ?? ''),
          message: '候选供应商不存在或 Orca 配置已变化，请重新扫描。',
        })
        continue
      }
      const name = truncateText(firstString(choice.name, candidate.name) || candidate.name, 80)
      const base: OrcaImportResultItem = {
        ...baseResult('provider', candidate.id, name),
        keyEnvName: candidate.credential.keyEnvName,
        urlEnvName: candidate.credential.urlEnvName,
        suggestedModels: candidate.suggestedModels,
      }
      if (candidate.existingProviderId) {
        results.push({
          ...base,
          status: 'skipped',
          providerId: candidate.existingProviderId,
          message: `已存在相同协议与地址的供应商 ${candidate.existingProviderName ?? candidate.existingProviderId}，已跳过。`,
        })
        continue
      }
      if (!candidate.eligible || !candidate.supported || !candidate.endpoint) {
        results.push({ ...base, message: candidate.reason || '该供应商当前不可导入。' })
        continue
      }
      let credentialRef: string | null
      if (choice.credentialRef === undefined) {
        credentialRef = candidate.credential.suggestedCredentialRef
      } else {
        credentialRef = choice.credentialRef?.trim() || null
      }
      if (credentialRef && !isValidStudioCredentialRef(credentialRef)) {
        results.push({
          ...base,
          message: '凭据引用必须是 env:MATRIX_STUDIO_KEY_<NAME> 形式，不能导入明文密钥。',
        })
        continue
      }
      try {
        const created = this.deps.admin.createProvider({
          name,
          protocol: candidate.protocol as SupportedOpenAIProtocol,
          endpoint: candidate.endpoint,
          credentialRef,
          enabled: true,
        })
        const credentialState = created.item.credentialState
        const modelHint =
          candidate.suggestedModels.length > 0
            ? `；可探测并导入模型（建议 ${candidate.suggestedModels.join('、')}）`
            : ''
        const message =
          credentialState === 'missing'
            ? `已导入供应商，但凭据尚未就绪。请设置 ${candidate.credential.urlEnvName ?? 'MATRIX_STUDIO_URL_<NAME>'} 与 ${candidate.credential.keyEnvName ?? 'MATRIX_STUDIO_KEY_<NAME>'} 并重启应用后检查连接${modelHint}。`
            : `已导入供应商；可检查连接后在供应商页探测并导入模型${modelHint}。`
        results.push({
          ...base,
          status: 'imported',
          providerId: created.item.id,
          credentialState,
          credentialReason: created.item.credentialReason,
          message,
        })
      } catch (error) {
        results.push({
          ...base,
          message: error instanceof Error ? error.message : '供应商导入失败。',
        })
      }
    }

    const seenMcp = new Set<string>()
    for (const choice of selectedMcpServers) {
      if (seenMcp.has(choice.id)) continue
      seenMcp.add(choice.id)
      const candidate = mcpById.get(choice.id)
      if (!candidate) {
        results.push({
          ...baseResult('mcp_server', choice.id, choice.name ?? ''),
          message: '候选 MCP 服务不存在或 Orca 配置已变化，请重新扫描。',
        })
        continue
      }
      const base = baseResult('mcp_server', candidate.id, candidate.name)
      if (candidate.existingServerId) {
        results.push({
          ...base,
          status: 'skipped',
          mcpServerId: candidate.existingServerId,
          message: `已存在相同的 MCP 服务 ${candidate.existingServerName ?? candidate.existingServerId}，已跳过。`,
        })
        continue
      }
      if (!candidate.eligible || candidate.transport === 'unsupported') {
        results.push({
          ...base,
          message: candidate.reason || '该 MCP 服务当前不可导入。',
        })
        continue
      }
      try {
        const created = this.deps.skills.createMcpServer({
          name: candidate.name,
          transport: candidate.transport,
          ...(candidate.transport === 'stdio'
            ? { command: candidate.command ?? undefined, args: candidate.args }
            : { url: candidate.url ?? undefined }),
          ...(candidate.credentialRef ? { credentialRef: candidate.credentialRef } : {}),
          enabled: false,
        })
        const credentialState = candidate.credentialRef
          ? candidate.envReady
            ? 'ready'
            : 'missing'
          : candidate.hasRedactedSecrets
            ? 'missing'
            : 'unneeded'
        let message = '已导入 MCP 服务但默认停用；请核对命令/地址后手动启用并探测工具。'
        if (candidate.credentialRef && !candidate.envReady) {
          message = `已导入 MCP 服务但默认停用；请设置环境变量 ${candidate.keyEnvName} 并重启应用，核对配置后手动启用并探测工具。`
        } else if (candidate.hasRedactedSecrets) {
          message = candidate.credentialRef
            ? '已导入 MCP 服务但默认停用；来源的其他环境变量或请求头值不会复制，请手动补齐凭据并核对后启用、探测工具。'
            : '已导入 MCP 服务但默认停用；来源的环境变量或请求头值不会复制，请手动配置凭据并核对后启用、探测工具。'
        }
        results.push({
          ...base,
          status: 'imported',
          mcpServerId: String(created.item.id ?? ''),
          credentialState,
          keyEnvName: candidate.keyEnvName,
          message,
        })
      } catch (error) {
        results.push({
          ...base,
          message: error instanceof Error ? error.message : 'MCP 服务导入失败。',
        })
      }
    }

    const seenSsh = new Set<string>()
    for (const choice of selectedSshHosts) {
      if (seenSsh.has(choice.id)) continue
      seenSsh.add(choice.id)
      const candidate = sshById.get(choice.id)
      if (!candidate) {
        results.push({
          ...baseResult('ssh_host', choice.id, choice.name ?? ''),
          message: '候选 SSH 主机不存在或 Orca 配置已变化，请重新扫描。',
        })
        continue
      }
      const base = baseResult('ssh_host', candidate.id, candidate.name)
      if (candidate.existingHostId) {
        results.push({
          ...base,
          status: 'skipped',
          sshHostId: candidate.existingHostId,
          message: `已存在同名或同地址的 SSH 主机 ${candidate.existingHostName ?? candidate.existingHostId}，已跳过。`,
        })
        continue
      }
      if (!candidate.eligible) {
        results.push({
          ...base,
          message: candidate.reason || '该 SSH 主机当前不可导入。',
        })
        continue
      }
      try {
        const created = this.deps.ssh.createHost({
          name: candidate.name,
          address: candidate.address,
          port: candidate.port,
          user: candidate.user,
          auth: candidate.auth,
          credentialRef: candidate.auth === 'key' ? candidate.credentialRef : null,
        })
        results.push({
          ...base,
          status: 'imported',
          sshHostId: created.id,
          message:
            candidate.auth === 'key'
              ? '已导入 SSH 主机（私钥认证，使用受控私钥路径）；请检查连接并核对主机指纹。'
              : '已导入 SSH 主机（系统 ssh-agent 认证）；请检查连接并核对主机指纹。',
        })
      } catch (error) {
        results.push({
          ...base,
          message: error instanceof Error ? error.message : 'SSH 主机导入失败。',
        })
      }
    }

    const seenSkills = new Set<string>()
    for (const choice of selectedSkills) {
      if (seenSkills.has(choice.id)) continue
      seenSkills.add(choice.id)
      const candidate = skillById.get(choice.id)
      if (!candidate) {
        results.push({
          ...baseResult('skill', choice.id, choice.name ?? ''),
          message: '候选技能不存在或 Orca 配置已变化，请重新扫描。',
        })
        continue
      }
      const base = baseResult('skill', candidate.id, candidate.name)
      if (candidate.existingSkillId) {
        results.push({
          ...base,
          status: 'skipped',
          skillId: candidate.existingSkillId,
          message: `已存在同名技能 key ${candidate.key ?? ''}（${candidate.existingSkillName ?? candidate.existingSkillId}），已跳过。`,
        })
        continue
      }
      if (!candidate.eligible) {
        results.push({
          ...base,
          message: candidate.reason || '该技能当前不可导入。',
        })
        continue
      }
      try {
        const source = fs.readFileSync(candidate.sourcePath, 'utf8')
        const created = this.deps.skills.createSkill({
          source,
          fileName: 'SKILL.md',
          enabled: true,
        })
        results.push({
          ...base,
          status: 'imported',
          skillId: String(created.item.id ?? ''),
          message: '已导入技能（仅提示词正文，不包含脚本）；可在技能页查看。',
        })
      } catch (error) {
        results.push({
          ...base,
          message: error instanceof Error ? error.message : '技能导入失败。',
        })
      }
    }

    const seenBots = new Set<string>()
    for (const choice of selectedBots) {
      if (seenBots.has(choice.id)) continue
      seenBots.add(choice.id)
      const candidate = botById.get(choice.id)
      if (!candidate) {
        results.push({
          ...baseResult('bot', choice.id, choice.name ?? ''),
          message: '候选 Bot 不存在或 Orca 配置已变化，请重新扫描。',
        })
        continue
      }
      const base = baseResult('bot', candidate.id, candidate.name)
      if (candidate.existingBotId) {
        results.push({
          ...base,
          status: 'skipped',
          botId: candidate.existingBotId,
          message: `已存在同名 Bot ${candidate.existingBotName ?? candidate.existingBotId}，已跳过。`,
        })
        continue
      }
      if (!candidate.eligible) {
        results.push({
          ...base,
          message: candidate.reason || '该 Bot 当前不可导入。',
        })
        continue
      }
      try {
        const created = this.deps.admin.createProfile({
          kind: 'bot',
          name: candidate.name,
          bio: candidate.bio,
          enabled: false,
        })
        results.push({
          ...base,
          status: 'imported',
          botId: created.item.id,
          message: '已导入 Bot 配置并默认停用；请核对模型、工具与项目范围后按需启用。',
        })
      } catch (error) {
        results.push({
          ...base,
          message: error instanceof Error ? error.message : 'Bot 导入失败。',
        })
      }
    }

    const currentProjectByPath = new Map<string, { id: string; name: string }>()
    try {
      for (const project of await this.deps.projects.list(false)) {
        currentProjectByPath.set(pathKey(project.path), { id: project.id, name: project.name })
      }
    } catch {
      // Fall back to candidates below when the project list cannot be read.
    }

    const seenAutomations = new Set<string>()
    for (const choice of selectedAutomations) {
      if (seenAutomations.has(choice.id)) continue
      seenAutomations.add(choice.id)
      const candidate = automationById.get(choice.id)
      if (!candidate) {
        results.push({
          ...baseResult('automation', choice.id, choice.name ?? ''),
          message: '候选自动化不存在或 Orca 配置已变化，请重新扫描。',
        })
        continue
      }
      const base: OrcaImportResultItem = {
        ...baseResult('automation', candidate.id, candidate.name),
        projectId: candidate.projectId,
        botId: candidate.ownerId,
      }
      if (candidate.existingAutomationId) {
        results.push({
          ...base,
          status: 'skipped',
          automationId: candidate.existingAutomationId,
          message: `已存在同名自动化 ${candidate.existingAutomationName ?? candidate.existingAutomationId}，已跳过。`,
        })
        continue
      }
      if (
        !candidate.eligible ||
        !candidate.schedule ||
        !candidate.at ||
        !candidate.timeZone ||
        !candidate.instruction ||
        !candidate.ownerId ||
        candidate.ownerVersion === null
      ) {
        results.push({
          ...base,
          message: candidate.reason || '该自动化当前不可导入。',
        })
        continue
      }
      const mappedProject = candidate.projectPath
        ? currentProjectByPath.get(pathKey(candidate.projectPath))
        : undefined
      const projectId = mappedProject?.id ?? candidate.projectId
      if (!projectId) {
        results.push({
          ...base,
          message: '关联项目尚未导入，请先导入对应项目后再重试此自动化。',
        })
        continue
      }
      try {
        const created = this.deps.workflows.createAutomation({
          name: candidate.name,
          owner: { kind: 'bot', id: candidate.ownerId, version: candidate.ownerVersion },
          projectIds: [projectId],
          instruction: candidate.instruction,
          schedule: candidate.schedule,
          at: candidate.at,
          weekday: candidate.weekday,
          ...(candidate.schedule === 'custom' && candidate.rrule ? { rrule: candidate.rrule } : {}),
          ...(candidate.schedule === 'custom' && candidate.dtstart ? { dtstart: candidate.dtstart } : {}),
          timeZone: candidate.timeZone,
          enabled: false,
          ...(candidate.precheckCommand
            ? { precheck: { command: candidate.precheckCommand } }
            : {}),
        })
        results.push({
          ...base,
          status: 'imported',
          automationId: created.item.id,
          projectId,
          message: `已导入自动化（${formatScheduleLabel(candidate.schedule, candidate.at, candidate.weekday, candidate.rrule)}），默认停用；请核对关联 Bot、项目与触发时间后手动启用。`,
        })
      } catch (error) {
        results.push({
          ...base,
          projectId,
          message: error instanceof Error ? error.message : '自动化导入失败。',
        })
      }
    }

    const seenPlugins = new Set<string>()
    for (const choice of selectedPlugins) {
      if (seenPlugins.has(choice.id)) continue
      seenPlugins.add(choice.id)
      const candidate = pluginById.get(choice.id)
      if (!candidate) {
        results.push({
          ...baseResult('plugin', choice.id, choice.name ?? ''),
          message: '候选插件不存在或 Orca 配置已变化，请重新扫描。',
        })
        continue
      }
      const base = baseResult('plugin', candidate.id, candidate.name)
      if (candidate.existingPluginId) {
        results.push({
          ...base,
          status: 'skipped',
          pluginId: candidate.existingPluginId,
          message: `已存在相同插件 ${candidate.existingPluginName ?? candidate.existingPluginId}，已跳过。`,
        })
        continue
      }
      if (!candidate.eligible) {
        results.push({ ...base, message: candidate.reason || '该插件当前不可导入。' })
        continue
      }
      try {
        const imported = this.deps.plugins.importExternalPlugin({
          pluginKey: candidate.pluginKey,
          name: candidate.name,
          version: candidate.version,
          description: candidate.description ?? '',
          category: candidate.mcpServers.length > 0 ? 'development' : 'docs',
          author: candidate.publisher ?? 'Orca',
          tags: ['orca-import', 'metadata-only'],
          permissions: [],
          external: {
            pluginId: candidate.orcaPluginKey,
            publisher: candidate.publisher,
            execution: candidate.execution,
            sourcePath: candidate.sourcePath,
            manifestVersion: null,
          },
          contributions: candidate.contributions,
          mcpServers: candidate.mcpServers.map((server) => ({
            name: server.name,
            transport: server.transport,
            command: server.command,
            args: server.args,
            url: server.url,
          })),
        })
        const envNote = candidate.mcpServers.some((server) => server.envKeys.length > 0)
          ? ' 来源声明的 MCP 环境变量值不会复制，请手动配置。'
          : ''
        results.push({
          ...base,
          status: 'imported',
          pluginId: String((imported.item as Record<string, unknown>).id ?? ''),
          message: `已导入 Orca 数据插件元数据（默认停用；主题/命令/Hook 等运行时贡献不会在 Matrix 执行）。${candidate.mcpServers.length > 0 ? `已创建 ${candidate.mcpServers.length} 个未启用的 MCP 服务器，请核对后手动启用。` : ''}${envNote}`,
        })
      } catch (error) {
        results.push({
          ...base,
          message: error instanceof Error ? error.message : '插件导入失败。',
        })
      }
    }

    const seenSessions = new Set<string>()
    for (const choice of selectedSessions) {
      if (seenSessions.has(choice.id)) continue
      seenSessions.add(choice.id)
      const candidate = sessionById.get(choice.id)
      if (!candidate) {
        results.push({
          ...baseResult('session', choice.id, choice.name ?? ''),
          message: '候选历史会话不存在或 Orca 数据已变化，请重新扫描。',
        })
        continue
      }
      const base = baseResult('session', candidate.id, candidate.title)
      if (candidate.existingConversationId) {
        results.push({
          ...base,
          status: 'skipped',
          conversationId: candidate.existingConversationId,
          message: `该 Orca 会话已导入为 Matrix 会话 ${candidate.existingConversationId}，已跳过。`,
        })
        continue
      }
      if (!candidate.eligible) {
        results.push({ ...base, message: candidate.reason || '该历史会话当前不可导入。' })
        continue
      }
      try {
        const extracted = readOrcaSessionMessages(candidate.sourcePath, candidate.sessionId)
        if (extracted.messages.length === 0) {
          results.push({ ...base, message: '该 Orca 会话没有可导入的文本消息。' })
          continue
        }
        const matchedProject = candidate.workspacePath
          ? currentProjectByPath.get(pathKey(candidate.workspacePath))
          : undefined
        const created = await this.deps.studio.createConversation({
          title: candidate.title.slice(0, 200),
          projectIds: matchedProject ? [matchedProject.id] : [],
        })
        const conversationId = created.conversation.id
        const importedAt = nowIso()
        for (const message of extracted.messages) {
          const isUser = message.role === 'user'
          this.deps.studio.journal.appendItem(conversationId, {
            kind: 'message',
            sourceType: isUser ? 'studio_user' : 'orca_import_assistant',
            sourceId: `orca:${candidate.sessionId}`,
            sourceKey: `orca:${candidate.sessionId}:${message.sequence}`,
            authorRef: isUser ? 'user:local' : 'assistant',
            body: message.text,
            payload: {
              importedFrom: 'orca',
              orcaSessionId: candidate.sessionId,
              orcaSequence: message.sequence,
              orcaRole: message.role,
              redacted: message.redacted,
              truncated: message.truncated,
              importedAt,
            },
            emit: false,
          })
        }
        this.deps.db
          .prepare(
            `INSERT INTO studio_orca_import_sessions(
              source_key, source_path, source_session_id, conversation_id,
              message_count, redacted_count, truncated_count, imported_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            candidate.sourceKey,
            candidate.sourcePath,
            candidate.sessionId,
            conversationId,
            extracted.messages.length,
            extracted.redactedCount,
            extracted.truncatedCount,
            importedAt,
          )
        this.deps.studio.journal.emit(
          'conversation.updated',
          { conversationId },
          conversationId,
        )
        results.push({
          ...base,
          status: 'imported',
          conversationId,
          message: `已导入 Orca 历史会话（${extracted.messages.length}/${candidate.messageCount} 条文本消息${extracted.redactedCount > 0 ? `，已脱敏 ${extracted.redactedCount} 条` : ''}${extracted.truncatedCount > 0 || extracted.truncatedByLimit ? '，超长/超量部分已截断' : ''}${matchedProject ? `，已关联项目 ${matchedProject.name}` : ''}）。原始 Orca 数据库未被修改。`,
        })
      } catch (error) {
        results.push({
          ...base,
          message: error instanceof Error ? error.message : '历史会话导入失败。',
        })
      }
    }

    return { results }
  }
}

const orcaImportItemChoiceSchema = z.object({
  id: z.string().trim().min(1).max(160),
  name: z.string().trim().max(120).optional(),
})

const orcaImportSelectionSchema = z.object({
  projects: z
    .array(
      z.object({
        id: z.string().trim().min(1).max(160),
        code: z.string().trim().max(40).optional(),
        name: z.string().trim().max(120).optional(),
      }),
    )
    .max(200)
    .optional(),
  providers: z
    .array(
      z.object({
        id: z.string().trim().min(1).max(160),
        name: z.string().trim().max(120).optional(),
        credentialRef: z.string().trim().max(256).nullable().optional(),
      }),
    )
    .max(200)
    .optional(),
  mcpServers: z.array(orcaImportItemChoiceSchema).max(200).optional(),
  sshHosts: z.array(orcaImportItemChoiceSchema).max(200).optional(),
  skills: z.array(orcaImportItemChoiceSchema).max(200).optional(),
  bots: z.array(orcaImportItemChoiceSchema).max(200).optional(),
  automations: z.array(orcaImportItemChoiceSchema).max(200).optional(),
  plugins: z.array(orcaImportItemChoiceSchema).max(200).optional(),
  sessions: z.array(orcaImportItemChoiceSchema).max(200).optional(),
})

export function registerStudioOrcaImportRoutes(
  app: FastifyInstance,
  services: RelayServices,
  prefix: string,
): void {
  const admin = new StudioCatalogAdminService({
    db: services.db,
    events: services.events,
    studio: services.studio,
  })
  const skills = new StudioSkillsService(services.db)
  const ssh = new StudioSshRuntime({
    db: services.db,
    allowedKeyDirs: [path.join(services.env.orcaHomeDir, '.ssh')],
  })
  const plugins = new StudioPluginsService(services.db)
  const workflows = new StudioWorkflowService({
    db: services.db,
    events: services.events,
    studio: services.studio,
    conversations: services.conversations,
  })
  const service = new OrcaImportService({
    env: services.env,
    db: services.db,
    projects: services.projects,
    admin,
    skills,
    ssh,
    workflows,
    plugins,
    studio: services.studio,
  })

  app.get(`${prefix}/studio/import/orca`, async (_request, reply) => {
    reply.header('Cache-Control', 'no-store')
    return ok(await service.detect())
  })

  app.post(`${prefix}/studio/import/orca`, async (request, reply) => {
    return withStudioIdempotency(request, reply, services.db, 200, () => {
      const body = parseWith(orcaImportSelectionSchema, request.body ?? {})
      return service.importSelection(body)
    })
  })
}
