import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { ApiError } from '../errors.js'
import { inspectProjectRepository } from '../git.js'
import { ok, parseWith } from '../routes/helpers.js'
import type { RelayServices } from '../routes/types.js'
import type { ProjectService } from '../services.js'
import { sha256 } from '../util.js'
import { StudioCatalogAdminService } from './catalog-admin.js'
import { withStudioIdempotency } from './http.js'
import {
  inspectProviderCredential,
  isSupportedOpenAIProtocol,
  isValidStudioCredentialRef,
  validateProviderEndpoint,
  type SupportedOpenAIProtocol,
} from './provider-runtime.js'

interface JsonObject {
  [key: string]: unknown
}

export interface OrcaImportProfileSource {
  path: string
  profileId: string
  readable: boolean
  projectCount: number
  error: string | null
}

export interface OrcaImportConfigSource {
  path: string
  readable: boolean
  providerCount: number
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

export interface OrcaImportDetection {
  detected: boolean
  sources: {
    orcaProfiles: OrcaImportProfileSource[]
    opencodeConfigs: OrcaImportConfigSource[]
  }
  warnings: string[]
  projects: OrcaImportProjectCandidate[]
  providers: OrcaImportProviderCandidate[]
}

export interface OrcaImportResultItem {
  kind: 'project' | 'provider'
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
}

export interface OrcaImportSelection {
  projects?: Array<{ id: string; code?: string; name?: string }>
  providers?: Array<{ id: string; name?: string; credentialRef?: string | null }>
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

function readProfileProjectEntries(
  dbPath: string,
): { projects: RawProjectEntry[]; projectCount: number } {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const rows = db
      .prepare(
        `SELECT domain, payload FROM profile_state_documents
         WHERE domain IN ('projectHostSetups', 'repos', 'projects')`,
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
    return { projects: raw, projectCount: raw.length }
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

function readConfigProviders(
  configPath: string,
): { providers: RawProviderEntry[]; providerCount: number } {
  const text = fs.readFileSync(configPath, 'utf8')
  const parsed = parseJsonc(text)
  if (!isRecord(parsed)) return { providers: [], providerCount: 0 }
  const providerMap = parsed.providers
  if (!isRecord(providerMap)) return { providers: [], providerCount: 0 }
  const topModel = typeof parsed.model === 'string' ? parsed.model.trim() : ''
  const smallModel = typeof parsed.small_model === 'string' ? parsed.small_model.trim() : ''
  const entries: RawProviderEntry[] = []
  let providerCount = 0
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
  return { providers: entries, providerCount }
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

interface OrcaImportServiceDeps {
  env: Pick<RelayServices['env'], 'orcaAppDataDir' | 'orcaHomeDir'>
  projects: ProjectService
  admin: StudioCatalogAdminService
}

class OrcaImportService {
  constructor(private readonly deps: OrcaImportServiceDeps) {}

  async detect(): Promise<OrcaImportDetection> {
    const warnings: string[] = []
    const profileSources: OrcaImportProfileSource[] = []
    const configSources: OrcaImportConfigSource[] = []
    const rawProjects: RawProjectEntry[] = []
    const rawProviders: RawProviderEntry[] = []

    for (const profile of discoverProfileDatabases(this.deps.env.orcaAppDataDir)) {
      try {
        const result = readProfileProjectEntries(profile.dbPath)
        profileSources.push({
          path: profile.dbPath,
          profileId: profile.profileId,
          readable: true,
          projectCount: result.projectCount,
          error: null,
        })
        rawProjects.push(...result.projects)
      } catch {
        profileSources.push({
          path: profile.dbPath,
          profileId: profile.profileId,
          readable: false,
          projectCount: 0,
          error: '无法读取该 Orca 配置数据库',
        })
        warnings.push(`无法读取 Orca 配置：${profile.dbPath}`)
      }
    }

    for (const configPath of discoverOpencodeConfigFiles(this.deps.env.orcaHomeDir)) {
      try {
        const result = readConfigProviders(configPath)
        configSources.push({
          path: configPath,
          readable: true,
          providerCount: result.providerCount,
          error: null,
        })
        rawProviders.push(...result.providers)
      } catch {
        configSources.push({
          path: configPath,
          readable: false,
          providerCount: 0,
          error: '配置文件不是有效的 JSON/JSONC',
        })
        warnings.push(`无法解析 OpenCode 配置：${configPath}`)
      }
    }

    const existingProjects = await this.deps.projects.list(false)
    const existingByPath = new Map<string, { id: string; code: string }>()
    const takenCodes = new Set<string>()
    for (const project of existingProjects) {
      existingByPath.set(pathKey(project.path), { id: project.id, code: project.code })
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

    return {
      detected: profileSources.length > 0 || configSources.length > 0,
      sources: { orcaProfiles: profileSources, opencodeConfigs: configSources },
      warnings,
      projects,
      providers,
    }
  }

  async importSelection(selection: OrcaImportSelection): Promise<{ results: OrcaImportResultItem[] }> {
    const selectedProjects = selection.projects ?? []
    const selectedProviders = selection.providers ?? []
    if (selectedProjects.length === 0 && selectedProviders.length === 0) {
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
            ? `已导入供应商，但凭据尚未就绪。请设置 ${candidate.credential.urlEnvName ?? 'MATRIX_STUDIO_URL_<NAME>'} 与 ${candidate.credential.keyEnvName ?? 'MATRIX_STUDIO_KEY_<NAME>'} 并重启应用后测试连接${modelHint}。`
            : `已导入供应商；可测试连接后在供应商页探测并导入模型${modelHint}。`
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

    return { results }
  }
}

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
  const service = new OrcaImportService({
    env: services.env,
    projects: services.projects,
    admin,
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
