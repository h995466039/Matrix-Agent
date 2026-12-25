import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { z } from 'zod'

/**
 * Declarative plugin toolchain (SPEC §8.3 P2).
 *
 * This module only validates and dry-runs declarative plugin packages
 * (`matrix-plugin.json` + Markdown/JSON resources). It never imports, spawns,
 * evaluates or executes plugin files and never opens network connections.
 */

export const PLUGIN_MANIFEST_FILENAME = 'matrix-plugin.json'
export const PLUGIN_MAX_FILES = 100
export const PLUGIN_MAX_TOTAL_BYTES = 1024 * 1024
export const PLUGIN_MAX_FILE_BYTES = 256 * 1024
export const PLUGIN_MAX_MANIFEST_BYTES = 64 * 1024
export const PLUGIN_MAX_RESOURCE_ENTRIES = 32
export const PLUGIN_MAX_PERMISSIONS = 16
export const PLUGIN_MAX_DEPTH = 8

const PLUGIN_ID_PATTERN = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/
const SEMVER_PATTERN = /^\d{1,5}\.\d{1,5}\.\d{1,5}(?:-[0-9A-Za-z.-]{1,32})?(?:\+[0-9A-Za-z.-]{1,32})?$/
const PERMISSION_PATTERN = /^[a-z][a-z0-9_-]*(?::[a-z0-9_-]+)?$/
const MCP_PRESET_KEY_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/

const ALLOWED_EXTENSIONS = new Set(['.md', '.json'])
const EXECUTABLE_EXTENSIONS = new Set([
  '.js',
  '.mjs',
  '.cjs',
  '.jsx',
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.py',
  '.rb',
  '.pl',
  '.php',
  '.sh',
  '.bash',
  '.zsh',
  '.ps1',
  '.bat',
  '.cmd',
  '.com',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.jar',
  '.class',
  '.msi',
  '.scr',
  '.lnk',
  '.vbs',
  '.go',
  '.rs',
])

/** Permissions that would imply executable/code-plugin capabilities are rejected. */
const FORBIDDEN_PERMISSION_PREFIXES = new Set([
  'fs',
  'net',
  'network',
  'commands',
  'command',
  'shell',
  'exec',
  'process',
  'browser',
  'code',
])

const MCP_PRESET_ALLOWED_KEYS = new Set([
  'key',
  'name',
  'description',
  'transport',
  'url',
  'enabled',
  'requiresSetup',
])
const WORKFLOW_ALLOWED_KEYS = new Set(['key', 'name', 'description', 'steps'])

export const pluginManifestSchema = z
  .object({
    id: z
      .string()
      .min(1)
      .max(64)
      .regex(PLUGIN_ID_PATTERN, 'id 必须为小写字母/数字开头与结尾，可包含 . _ -')
      .refine((value) => !value.includes('..'), 'id 不能包含 ..'),
    name: z.string().trim().min(1).max(100),
    version: z.string().min(1).max(64).regex(SEMVER_PATTERN, 'version 必须是 semver（例如 1.0.0）'),
    description: z.string().trim().min(1).max(500),
    resources: z
      .object({
        skills: z.array(z.string().min(1).max(256)).max(PLUGIN_MAX_RESOURCE_ENTRIES).optional(),
        mcpServers: z.array(z.string().min(1).max(256)).max(PLUGIN_MAX_RESOURCE_ENTRIES).optional(),
        workflows: z.array(z.string().min(1).max(256)).max(PLUGIN_MAX_RESOURCE_ENTRIES).optional(),
        permissions: z
          .array(z.string().min(1).max(64).regex(PERMISSION_PATTERN))
          .max(PLUGIN_MAX_PERMISSIONS)
          .optional(),
      })
      .strict(),
  })
  .strict()

export type PluginManifest = z.infer<typeof pluginManifestSchema>

export interface PluginValidationIssue {
  code: string
  path: string
  message: string
}

export interface PluginFileEntry {
  path: string
  size: number
  sha256: string
}

export interface PluginValidationResult {
  valid: boolean
  dir: string
  pluginId: string | null
  manifestPath: string
  manifest: PluginManifest | null
  issues: PluginValidationIssue[]
  files: PluginFileEntry[]
  fingerprint: string | null
}

export interface PluginSkillSummary {
  path: string
  title: string
}

export interface PluginMcpPresetSummary {
  path: string
  key: string | null
  name: string
  transport: 'http' | 'sse'
  url: string
}

export interface PluginWorkflowSummary {
  path: string
  key: string | null
  name: string
  steps: number
}

export interface PluginResourceSummary {
  skills: PluginSkillSummary[]
  mcpServers: PluginMcpPresetSummary[]
  workflows: PluginWorkflowSummary[]
  permissions: string[]
}

export interface PluginInspectResult extends PluginValidationResult {
  resources: PluginResourceSummary
  permissions: string[]
  counts: {
    skills: number
    mcpServers: number
    workflows: number
    files: number
  }
}

export type PluginDryRunStepName = 'validate' | 'install' | 'enable' | 'uninstall' | 'rollback'

export interface PluginDryRunStep {
  step: PluginDryRunStepName
  ok: boolean
  detail: string
}

export interface PluginDryRunResult {
  ok: boolean
  pluginId: string | null
  fingerprint: string | null
  isolated: true
  network: false
  steps: PluginDryRunStep[]
  residuals: string[]
  issues: PluginValidationIssue[]
}

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function comparePaths(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export type NormalizedPluginResourcePath =
  | { ok: true; path: string }
  | { ok: false; reason: string }

/** Normalizes a manifest resource path and rejects absolute/traversal/Windows-unsafe forms. */
export function normalizePluginResourcePath(raw: string): NormalizedPluginResourcePath {
  if (typeof raw !== 'string' || raw.trim() === '') return { ok: false, reason: '资源路径不能为空' }
  if (raw.length > 256) return { ok: false, reason: '资源路径超过 256 字符' }
  if (raw.includes('\0')) return { ok: false, reason: '资源路径不能包含 NUL 字符' }
  const normalized = raw.replace(/\\/g, '/')
  if (normalized.startsWith('/')) return { ok: false, reason: '资源路径必须是插件目录内的相对路径' }
  if (normalized.includes(':')) return { ok: false, reason: '资源路径不能包含盘符或冒号' }
  const segments = normalized.split('/')
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return { ok: false, reason: '资源路径不能包含空段、. 或 ..' }
  }
  return { ok: true, path: segments.join('/') }
}

interface CollectedFile {
  entry: PluginFileEntry
  bytes?: Buffer
}

interface WalkState {
  files: Map<string, CollectedFile>
  entries: PluginFileEntry[]
  issues: PluginValidationIssue[]
  totalBytes: number
  tooManyFilesReported: boolean
  tooLargeReported: boolean
}

function addIssue(issues: PluginValidationIssue[], code: string, issuePath: string, message: string): void {
  issues.push({ code, path: issuePath, message })
}

function walkPluginDirectory(root: string, relBase: string, depth: number, state: WalkState): void {
  const absDir = relBase ? path.join(root, ...relBase.split('/')) : root
  let dirents: fs.Dirent[]
  try {
    dirents = fs.readdirSync(absDir, { withFileTypes: true })
  } catch (error) {
    addIssue(state.issues, 'FILE_UNREADABLE', relBase || '.', `无法读取目录：${errorMessage(error)}`)
    return
  }
  dirents.sort((a, b) => comparePaths(a.name, b.name))
  for (const dirent of dirents) {
    const relPath = relBase ? `${relBase}/${dirent.name}` : dirent.name
    const absPath = path.join(absDir, dirent.name)
    let stat: fs.Stats
    try {
      stat = fs.lstatSync(absPath)
    } catch (error) {
      addIssue(state.issues, 'FILE_UNREADABLE', relPath, `无法读取文件状态：${errorMessage(error)}`)
      continue
    }
    if (stat.isSymbolicLink()) {
      addIssue(state.issues, 'SYMLINK_NOT_ALLOWED', relPath, '插件包内不允许符号链接或目录联接')
      continue
    }
    if (stat.isDirectory()) {
      if (depth >= PLUGIN_MAX_DEPTH) {
        addIssue(state.issues, 'PATH_TOO_DEEP', relPath, `目录层级超过 ${PLUGIN_MAX_DEPTH} 层上限`)
        continue
      }
      walkPluginDirectory(root, relPath, depth + 1, state)
      continue
    }
    if (!stat.isFile()) {
      addIssue(state.issues, 'UNKNOWN_FILE_TYPE', relPath, '只允许普通声明式文件（Markdown/JSON）')
      continue
    }
    if (state.entries.length >= PLUGIN_MAX_FILES) {
      if (!state.tooManyFilesReported) {
        addIssue(state.issues, 'TOO_MANY_FILES', relPath, `插件包最多允许 ${PLUGIN_MAX_FILES} 个文件`)
        state.tooManyFilesReported = true
      }
      continue
    }
    const ext = path.posix.extname(relPath).toLowerCase()
    if (EXECUTABLE_EXTENSIONS.has(ext)) {
      addIssue(state.issues, 'EXECUTABLE_FILE', relPath, `禁止可执行/脚本文件（${ext}）`)
    } else if (!ALLOWED_EXTENSIONS.has(ext)) {
      addIssue(state.issues, 'UNKNOWN_FILE_TYPE', relPath, '只允许 matrix-plugin.json、Markdown（.md）与 JSON（.json）文件')
    }
    const isManifest = relPath === PLUGIN_MANIFEST_FILENAME
    if (isManifest && stat.size > PLUGIN_MAX_MANIFEST_BYTES) {
      addIssue(state.issues, 'MANIFEST_TOO_LARGE', relPath, `插件清单超过 ${PLUGIN_MAX_MANIFEST_BYTES} 字节上限`)
    }
    if (stat.size > PLUGIN_MAX_FILE_BYTES) {
      addIssue(state.issues, 'FILE_TOO_LARGE', relPath, `单个文件超过 ${PLUGIN_MAX_FILE_BYTES} 字节上限`)
    }
    if (state.totalBytes + stat.size > PLUGIN_MAX_TOTAL_BYTES) {
      if (!state.tooLargeReported) {
        addIssue(state.issues, 'TOTAL_SIZE_EXCEEDED', relPath, `插件包总大小超过 ${PLUGIN_MAX_TOTAL_BYTES} 字节上限`)
        state.tooLargeReported = true
      }
      continue
    }
    state.totalBytes += stat.size
    if (stat.size > PLUGIN_MAX_FILE_BYTES) continue
    let bytes: Buffer
    try {
      bytes = fs.readFileSync(absPath)
    } catch (error) {
      addIssue(state.issues, 'FILE_UNREADABLE', relPath, `无法读取文件：${errorMessage(error)}`)
      continue
    }
    if (bytes.length >= 2 && bytes[0] === 0x23 && bytes[1] === 0x21) {
      addIssue(state.issues, 'EXECUTABLE_CONTENT', relPath, '禁止包含 shebang（#!）的脚本内容')
    }
    const entry: PluginFileEntry = {
      path: relPath,
      size: bytes.length,
      sha256: sha256Hex(bytes),
    }
    state.files.set(relPath, { entry, bytes })
    state.entries.push(entry)
  }
}

type JsonParseOutcome = { ok: true; value: unknown } | { ok: false; error: string }

function validateSkillMarkdown(
  text: string,
  relPath: string,
  issues: PluginValidationIssue[],
): PluginSkillSummary {
  const normalized = text.replace(/^\uFEFF/, '').trim()
  if (!normalized) {
    addIssue(issues, 'RESOURCE_INVALID', relPath, '技能 Markdown 不能为空')
    return { path: relPath, title: '' }
  }
  const titleMatch = /^#\s+(.+)$/m.exec(normalized)
  if (!titleMatch) {
    addIssue(issues, 'RESOURCE_INVALID', relPath, '技能 Markdown 需要包含一级标题（# 标题）')
  }
  return {
    path: relPath,
    title: titleMatch?.[1]?.trim() || path.posix.basename(relPath, '.md'),
  }
}

function validateMcpPresetJson(
  value: unknown,
  relPath: string,
  issues: PluginValidationIssue[],
): PluginMcpPresetSummary | null {
  if (!isPlainObject(value)) {
    addIssue(issues, 'RESOURCE_INVALID', relPath, 'MCP 预设必须是 JSON 对象')
    return null
  }
  let ok = true
  for (const key of Object.keys(value)) {
    if (!MCP_PRESET_ALLOWED_KEYS.has(key)) {
      ok = false
      addIssue(issues, 'RESOURCE_INVALID', relPath, `MCP 预设包含不支持的字段：${key}（仅允许声明式 HTTP/SSE 预设）`)
    }
  }
  const name = typeof value.name === 'string' ? value.name.trim() : ''
  if (!name || name.length > 100) {
    ok = false
    addIssue(issues, 'RESOURCE_INVALID', relPath, 'MCP 预设需要非空 name（最多 100 字符）')
  }
  let key: string | null = null
  if (value.key !== undefined) {
    if (typeof value.key !== 'string' || !MCP_PRESET_KEY_PATTERN.test(value.key)) {
      ok = false
      addIssue(issues, 'RESOURCE_INVALID', relPath, 'MCP 预设 key 必须是小写字母/数字开头的短标识')
    } else {
      key = value.key
    }
  }
  if (value.description !== undefined) {
    if (typeof value.description !== 'string' || value.description.length > 500) {
      ok = false
      addIssue(issues, 'RESOURCE_INVALID', relPath, 'MCP 预设 description 必须是不超过 500 字符的字符串')
    }
  }
  let transport: 'http' | 'sse' = 'http'
  if (value.transport !== undefined) {
    if (value.transport !== 'http' && value.transport !== 'sse') {
      ok = false
      addIssue(issues, 'RESOURCE_INVALID', relPath, 'MCP 预设 transport 仅支持 http 或 sse（不允许 stdio/command）')
    } else {
      transport = value.transport
    }
  }
  let url = ''
  if (typeof value.url !== 'string' || value.url.trim() === '' || value.url.length > 2048) {
    ok = false
    addIssue(issues, 'RESOURCE_INVALID', relPath, 'MCP 预设需要有效的 url（最多 2048 字符）')
  } else {
    url = value.url.trim()
    try {
      const parsed = new URL(url)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        ok = false
        addIssue(issues, 'RESOURCE_INVALID', relPath, 'MCP 预设 url 仅支持 http/https')
      } else if (parsed.username || parsed.password) {
        ok = false
        addIssue(issues, 'RESOURCE_INVALID', relPath, 'MCP 预设 url 不能内嵌用户名或口令')
      }
    } catch {
      ok = false
      addIssue(issues, 'RESOURCE_INVALID', relPath, 'MCP 预设 url 不是有效 URL')
    }
  }
  if (value.enabled !== undefined) {
    if (typeof value.enabled !== 'boolean') {
      ok = false
      addIssue(issues, 'RESOURCE_INVALID', relPath, 'MCP 预设 enabled 必须是布尔值')
    } else if (value.enabled === true) {
      ok = false
      addIssue(issues, 'RESOURCE_INVALID', relPath, 'MCP 预设必须以停用状态声明（enabled 不能为 true）')
    }
  }
  if (value.requiresSetup !== undefined && typeof value.requiresSetup !== 'boolean') {
    ok = false
    addIssue(issues, 'RESOURCE_INVALID', relPath, 'MCP 预设 requiresSetup 必须是布尔值')
  }
  if (!ok) return null
  return { path: relPath, key, name, transport, url }
}

function validateWorkflowJson(
  value: unknown,
  relPath: string,
  issues: PluginValidationIssue[],
): PluginWorkflowSummary | null {
  if (!isPlainObject(value)) {
    addIssue(issues, 'RESOURCE_INVALID', relPath, '工作流定义必须是 JSON 对象')
    return null
  }
  let ok = true
  for (const key of Object.keys(value)) {
    if (!WORKFLOW_ALLOWED_KEYS.has(key)) {
      ok = false
      addIssue(issues, 'RESOURCE_INVALID', relPath, `工作流包含不支持的字段：${key}（仅允许声明式步骤）`)
    }
  }
  const name = typeof value.name === 'string' ? value.name.trim() : ''
  if (!name || name.length > 100) {
    ok = false
    addIssue(issues, 'RESOURCE_INVALID', relPath, '工作流需要非空 name（最多 100 字符）')
  }
  let key: string | null = null
  if (value.key !== undefined) {
    if (typeof value.key !== 'string' || !MCP_PRESET_KEY_PATTERN.test(value.key)) {
      ok = false
      addIssue(issues, 'RESOURCE_INVALID', relPath, '工作流 key 必须是小写字母/数字开头的短标识')
    } else {
      key = value.key
    }
  }
  if (value.description !== undefined) {
    if (typeof value.description !== 'string' || value.description.length > 500) {
      ok = false
      addIssue(issues, 'RESOURCE_INVALID', relPath, '工作流 description 必须是不超过 500 字符的字符串')
    }
  }
  let stepCount = 0
  if (!Array.isArray(value.steps) || value.steps.length === 0 || value.steps.length > 50) {
    ok = false
    addIssue(issues, 'RESOURCE_INVALID', relPath, '工作流需要 1–50 个声明式步骤（steps 字符串数组）')
  } else {
    stepCount = value.steps.length
    for (let index = 0; index < value.steps.length; index += 1) {
      const step = value.steps[index]
      if (typeof step !== 'string' || step.trim() === '' || step.length > 2000) {
        ok = false
        addIssue(issues, 'RESOURCE_INVALID', relPath, `工作流 steps[${index}] 必须是非空字符串（最多 2000 字符）`)
        break
      }
    }
  }
  if (!ok) return null
  return { path: relPath, key, name, steps: stepCount }
}

interface ValidationDetails {
  result: PluginValidationResult
  summary: PluginResourceSummary
}

function validateInternal(dirInput: string): ValidationDetails {
  const dir = path.resolve(dirInput)
  const issues: PluginValidationIssue[] = []
  const emptySummary: PluginResourceSummary = {
    skills: [],
    mcpServers: [],
    workflows: [],
    permissions: [],
  }
  const baseResult = (overrides: Partial<PluginValidationResult>): PluginValidationResult => ({
    valid: false,
    dir,
    pluginId: null,
    manifestPath: PLUGIN_MANIFEST_FILENAME,
    manifest: null,
    issues,
    files: [],
    fingerprint: null,
    ...overrides,
  })

  let dirStat: fs.Stats
  try {
    dirStat = fs.lstatSync(dir)
  } catch {
    addIssue(issues, 'DIR_NOT_FOUND', '.', `插件目录不存在：${dirInput}`)
    return { result: baseResult({}), summary: emptySummary }
  }
  if (dirStat.isSymbolicLink()) {
    addIssue(issues, 'SYMLINK_NOT_ALLOWED', '.', '插件目录本身不能是符号链接')
    return { result: baseResult({}), summary: emptySummary }
  }
  if (!dirStat.isDirectory()) {
    addIssue(issues, 'DIR_NOT_DIRECTORY', '.', '插件路径必须是目录')
    return { result: baseResult({}), summary: emptySummary }
  }

  const state: WalkState = {
    files: new Map(),
    entries: [],
    issues,
    totalBytes: 0,
    tooManyFilesReported: false,
    tooLargeReported: false,
  }
  walkPluginDirectory(dir, '', 0, state)

  const sortedFiles = [...state.entries].sort((a, b) => comparePaths(a.path, b.path))
  const fingerprintSource = sortedFiles.map((file) => `${file.path}:${file.size}:${file.sha256}`).join('\n')
  const fingerprint = `sha256:${sha256Hex(fingerprintSource)}`

  let manifest: PluginManifest | null = null
  const manifestEntry = state.files.get(PLUGIN_MANIFEST_FILENAME)
  if (!manifestEntry) {
    const alreadyReported = issues.some((issue) => issue.path === PLUGIN_MANIFEST_FILENAME)
    if (!alreadyReported) {
      addIssue(issues, 'MANIFEST_MISSING', PLUGIN_MANIFEST_FILENAME, `缺少插件清单 ${PLUGIN_MANIFEST_FILENAME}`)
    }
  } else if (manifestEntry.bytes === undefined) {
    addIssue(issues, 'MANIFEST_INVALID_JSON', PLUGIN_MANIFEST_FILENAME, '无法读取插件清单内容')
  } else if (manifestEntry.bytes.length > PLUGIN_MAX_MANIFEST_BYTES) {
    // MANIFEST_TOO_LARGE already recorded during walk.
  } else {
    let parsed: unknown
    try {
      parsed = JSON.parse(manifestEntry.bytes.toString('utf8').replace(/^\uFEFF/, ''))
    } catch (error) {
      addIssue(issues, 'MANIFEST_INVALID_JSON', PLUGIN_MANIFEST_FILENAME, `清单不是有效 JSON：${errorMessage(error)}`)
      parsed = undefined
    }
    if (parsed !== undefined) {
      const schemaResult = pluginManifestSchema.safeParse(parsed)
      if (!schemaResult.success) {
        for (const zodIssue of schemaResult.error.issues) {
          const field = zodIssue.path.length > 0 ? zodIssue.path.join('.') : '(root)'
          addIssue(issues, 'MANIFEST_SCHEMA', PLUGIN_MANIFEST_FILENAME, `${field}: ${zodIssue.message}`)
        }
      } else {
        manifest = schemaResult.data
      }
    }
  }

  const summary: PluginResourceSummary = {
    skills: [],
    mcpServers: [],
    workflows: [],
    permissions: manifest?.resources.permissions ? [...manifest.resources.permissions] : [],
  }
  const referencedPaths = new Set<string>()
  const jsonCache = new Map<string, JsonParseOutcome>()

  const parseJsonFile = (relPath: string, file: CollectedFile): JsonParseOutcome => {
    const cached = jsonCache.get(relPath)
    if (cached) return cached
    let outcome: JsonParseOutcome
    if (file.bytes === undefined) {
      outcome = { ok: false, error: '文件不可读或过大' }
    } else {
      try {
        outcome = { ok: true, value: JSON.parse(file.bytes.toString('utf8').replace(/^\uFEFF/, '')) }
      } catch (error) {
        outcome = { ok: false, error: errorMessage(error) }
      }
    }
    jsonCache.set(relPath, outcome)
    return outcome
  }

  if (manifest) {
    if (manifest.resources.permissions) {
      const seenPermissions = new Set<string>()
      for (const permission of manifest.resources.permissions) {
        if (seenPermissions.has(permission)) {
          addIssue(issues, 'RESOURCE_DUPLICATE', 'resources.permissions', `权限重复声明：${permission}`)
        }
        seenPermissions.add(permission)
        const prefix = permission.split(':')[0] ?? permission
        if (FORBIDDEN_PERMISSION_PREFIXES.has(prefix)) {
          addIssue(
            issues,
            'UNSAFE_PERMISSION',
            'resources.permissions',
            `权限 ${permission} 暗示代码执行能力；声明式插件不允许 fs/net/commands/browser 等权限`,
          )
        }
      }
    }

    type ResourceKind = 'skills' | 'mcpServers' | 'workflows'
    const resourceLists: Record<ResourceKind, string[]> = {
      skills: manifest.resources.skills ?? [],
      mcpServers: manifest.resources.mcpServers ?? [],
      workflows: manifest.resources.workflows ?? [],
    }
    for (const kind of ['skills', 'mcpServers', 'workflows'] as const) {
      const seen = new Set<string>()
      const list = resourceLists[kind]
      for (let index = 0; index < list.length; index += 1) {
        const raw = list[index] ?? ''
        const fieldPath = `resources.${kind}[${index}]`
        const normalized = normalizePluginResourcePath(raw)
        if (!normalized.ok) {
          addIssue(issues, 'PATH_TRAVERSAL', fieldPath, `${raw}: ${normalized.reason}`)
          continue
        }
        const relPath = normalized.path
        if (relPath === PLUGIN_MANIFEST_FILENAME) {
          addIssue(issues, 'RESOURCE_INVALID', fieldPath, '资源列表不能引用插件清单本身')
          continue
        }
        if (seen.has(relPath)) {
          addIssue(issues, 'RESOURCE_DUPLICATE', fieldPath, `资源路径重复：${relPath}`)
          continue
        }
        seen.add(relPath)
        referencedPaths.add(relPath)
        const collected = state.files.get(relPath)
        if (!collected) {
          addIssue(issues, 'RESOURCE_NOT_FOUND', fieldPath, `引用的资源不存在或不是普通文件：${relPath}`)
          continue
        }
        const ext = path.posix.extname(relPath).toLowerCase()
        if (kind === 'skills' && ext !== '.md') {
          addIssue(issues, 'RESOURCE_TYPE_MISMATCH', relPath, '技能资源必须是 Markdown（.md）文件')
          continue
        }
        if (kind !== 'skills' && ext !== '.json') {
          addIssue(issues, 'RESOURCE_TYPE_MISMATCH', relPath, '该资源必须是 JSON（.json）文件')
          continue
        }
        if (collected.bytes === undefined) {
          addIssue(issues, 'RESOURCE_INVALID', relPath, '资源文件不可读或超过大小上限')
          continue
        }
        if (kind === 'skills') {
          const text = collected.bytes.toString('utf8')
          const skillSummary = validateSkillMarkdown(text, relPath, issues)
          summary.skills.push(skillSummary)
        } else {
          const parsed = parseJsonFile(relPath, collected)
          if (!parsed.ok) {
            addIssue(issues, 'RESOURCE_INVALID', relPath, `JSON 解析失败：${parsed.error}`)
            continue
          }
          if (kind === 'mcpServers') {
            const presetSummary = validateMcpPresetJson(parsed.value, relPath, issues)
            if (presetSummary) summary.mcpServers.push(presetSummary)
          } else {
            const workflowSummary = validateWorkflowJson(parsed.value, relPath, issues)
            if (workflowSummary) summary.workflows.push(workflowSummary)
          }
        }
      }
    }
  }

  // Unreferenced declarative JSON files must still be valid JSON.
  for (const entry of sortedFiles) {
    if (entry.path === PLUGIN_MANIFEST_FILENAME) continue
    if (referencedPaths.has(entry.path)) continue
    if (path.posix.extname(entry.path).toLowerCase() !== '.json') continue
    const collected = state.files.get(entry.path)
    if (!collected || collected.bytes === undefined) continue
    const parsed = parseJsonFile(entry.path, collected)
    if (!parsed.ok) {
      addIssue(issues, 'RESOURCE_INVALID', entry.path, `JSON 解析失败：${parsed.error}`)
    }
  }

  const result: PluginValidationResult = {
    valid: issues.length === 0 && manifest !== null,
    dir,
    pluginId: manifest?.id ?? null,
    manifestPath: PLUGIN_MANIFEST_FILENAME,
    manifest,
    issues,
    files: sortedFiles,
    fingerprint,
  }
  return { result, summary }
}

export function validatePluginDirectory(dir: string): PluginValidationResult {
  return validateInternal(dir).result
}

export function inspectPluginDirectory(dir: string): PluginInspectResult {
  const { result, summary } = validateInternal(dir)
  return {
    ...result,
    resources: summary,
    permissions: summary.permissions,
    counts: {
      skills: summary.skills.length,
      mcpServers: summary.mcpServers.length,
      workflows: summary.workflows.length,
      files: result.files.length,
    },
  }
}

function collectResiduals(sandboxRoot: string, pluginId: string): string[] {
  const dataDir = path.join(sandboxRoot, 'data')
  if (!fs.existsSync(dataDir)) return []
  const residuals: string[] = []
  const visit = (absDir: string, relBase: string): void => {
    let dirents: fs.Dirent[]
    try {
      dirents = fs.readdirSync(absDir, { withFileTypes: true })
    } catch {
      residuals.push(relBase || '.')
      return
    }
    dirents.sort((a, b) => comparePaths(a.name, b.name))
    for (const dirent of dirents) {
      const relPath = relBase ? `${relBase}/${dirent.name}` : dirent.name
      const absPath = path.join(absDir, dirent.name)
      if (dirent.isDirectory()) {
        visit(absPath, relPath)
        continue
      }
      if (relPath === 'plugin-state.json') {
        try {
          const state = JSON.parse(fs.readFileSync(absPath, 'utf8')) as {
            installed?: Record<string, unknown>
            enabled?: unknown[]
          }
          const installedCount = isPlainObject(state.installed) ? Object.keys(state.installed).length : 0
          const enabledCount = Array.isArray(state.enabled) ? state.enabled.length : 0
          if (installedCount > 0 || enabledCount > 0) residuals.push(relPath)
        } catch {
          residuals.push(relPath)
        }
        continue
      }
      residuals.push(relPath)
    }
  }
  visit(dataDir, '')
  if (fs.existsSync(path.join(dataDir, 'plugins', pluginId))) {
    residuals.push(`plugins/${pluginId}`)
  }
  return [...new Set(residuals)].sort(comparePaths)
}

/**
 * Dry-run install → enable → uninstall → rollback verification inside an
 * isolated temporary dataDir under os.tmpdir(). No network and no real DB.
 */
export function dryRunPluginTest(dirInput: string): PluginDryRunResult {
  const validation = validatePluginDirectory(dirInput)
  const base = {
    pluginId: validation.pluginId,
    fingerprint: validation.fingerprint,
    isolated: true as const,
    network: false as const,
  }
  if (!validation.valid || !validation.manifest) {
    return {
      ok: false,
      ...base,
      steps: [
        {
          step: 'validate',
          ok: false,
          detail: `校验失败：${validation.issues.length} 个问题`,
        },
      ],
      residuals: [],
      issues: validation.issues,
    }
  }

  const manifest = validation.manifest
  const steps: PluginDryRunStep[] = [
    { step: 'validate', ok: true, detail: `校验通过：${validation.files.length} 个文件` },
  ]
  let sandboxRoot: string | null = null
  let failure: string | null = null
  let residuals: string[] = []
  try {
    sandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'matrix-plugin-test-'))
    const dataDir = path.join(sandboxRoot, 'data')
    const pluginsDir = path.join(dataDir, 'plugins')
    const installedDir = path.join(pluginsDir, manifest.id)
    const statePath = path.join(dataDir, 'plugin-state.json')
    fs.mkdirSync(pluginsDir, { recursive: true })

    // Step: install (copy declarative files only into the isolated dataDir).
    try {
      for (const file of validation.files) {
        const sourcePath = path.join(validation.dir, ...file.path.split('/'))
        const destPath = path.join(installedDir, ...file.path.split('/'))
        const bytes = fs.readFileSync(sourcePath)
        if (sha256Hex(bytes) !== file.sha256) {
          throw new Error(`源文件在 dry-run 期间发生变化：${file.path}`)
        }
        fs.mkdirSync(path.dirname(destPath), { recursive: true })
        fs.writeFileSync(destPath, bytes)
      }
      for (const file of validation.files) {
        const destPath = path.join(installedDir, ...file.path.split('/'))
        if (!fs.existsSync(destPath) || sha256Hex(fs.readFileSync(destPath)) !== file.sha256) {
          throw new Error(`安装后文件校验失败：${file.path}`)
        }
      }
      const state = {
        installed: {
          [manifest.id]: {
            version: manifest.version,
            fingerprint: validation.fingerprint,
            enabled: false,
          },
        },
        enabled: [] as string[],
      }
      fs.writeFileSync(statePath, JSON.stringify(state, null, 2))
      steps.push({
        step: 'install',
        ok: true,
        detail: `已安装 ${validation.files.length} 个声明式文件到隔离 dataDir`,
      })
    } catch (error) {
      failure = `install: ${errorMessage(error)}`
      steps.push({ step: 'install', ok: false, detail: failure })
    }

    if (!failure) {
      try {
        const state = JSON.parse(fs.readFileSync(statePath, 'utf8')) as {
          installed: Record<string, { enabled: boolean }>
          enabled: string[]
        }
        const record = state.installed[manifest.id]
        if (!record) throw new Error('隔离状态缺少已安装插件记录')
        record.enabled = true
        state.enabled = [manifest.id]
        fs.writeFileSync(statePath, JSON.stringify(state, null, 2))
        const reread = JSON.parse(fs.readFileSync(statePath, 'utf8')) as {
          installed: Record<string, { enabled: boolean }>
          enabled: string[]
        }
        if (!reread.installed[manifest.id]?.enabled || !reread.enabled.includes(manifest.id)) {
          throw new Error('启用状态写入后校验失败')
        }
        steps.push({ step: 'enable', ok: true, detail: '已在隔离 dataDir 中标记启用（不启动任何进程）' })
      } catch (error) {
        failure = `enable: ${errorMessage(error)}`
        steps.push({ step: 'enable', ok: false, detail: failure })
      }
    } else {
      steps.push({ step: 'enable', ok: false, detail: '已跳过：前置步骤失败' })
    }

    if (!failure) {
      try {
        fs.rmSync(installedDir, { recursive: true, force: true })
        fs.writeFileSync(
          statePath,
          JSON.stringify({ installed: {}, enabled: [] }, null, 2),
        )
        if (fs.existsSync(installedDir)) throw new Error('卸载后安装目录仍存在')
        steps.push({ step: 'uninstall', ok: true, detail: '已卸载插件并移除隔离安装目录' })
      } catch (error) {
        failure = `uninstall: ${errorMessage(error)}`
        steps.push({ step: 'uninstall', ok: false, detail: failure })
      }
    } else {
      steps.push({ step: 'uninstall', ok: false, detail: '已跳过：前置步骤失败' })
    }

    // Step: rollback — clean any partial state and verify no residuals/source mutation.
    try {
      if (failure && sandboxRoot) {
        fs.rmSync(path.join(sandboxRoot, 'data'), { recursive: true, force: true })
      }
      residuals = collectResiduals(sandboxRoot, manifest.id)
      const sourceAfter = validatePluginDirectory(validation.dir)
      const sourceUnchanged = sourceAfter.fingerprint === validation.fingerprint
      const rollbackOk = residuals.length === 0 && sourceUnchanged && validation.fingerprint !== null
      const detail = rollbackOk
        ? '卸载/回滚后无残留资源，源插件目录内容指纹未变化'
        : !sourceUnchanged
          ? '回滚校验失败：源插件目录内容在测试期间发生变化'
          : `回滚校验失败：发现残留 ${residuals.join(', ') || '(未知)'}`
      steps.push({ step: 'rollback', ok: rollbackOk, detail })
      if (!rollbackOk && !failure) failure = `rollback: ${detail}`
    } catch (error) {
      const detail = `rollback: ${errorMessage(error)}`
      steps.push({ step: 'rollback', ok: false, detail })
      if (!failure) failure = detail
    }
  } catch (error) {
    const detail = `sandbox: ${errorMessage(error)}`
    if (sandboxRoot) {
      try {
        fs.rmSync(sandboxRoot, { recursive: true, force: true })
      } catch {
        // best-effort cleanup
      }
    }
    steps.push({ step: 'rollback', ok: false, detail })
    failure = failure ?? detail
  } finally {
    if (sandboxRoot) {
      try {
        fs.rmSync(sandboxRoot, { recursive: true, force: true })
      } catch {
        // best-effort cleanup
      }
    }
  }

  const ok = failure === null && steps.every((step) => step.ok) && residuals.length === 0
  return {
    ok,
    ...base,
    steps,
    residuals,
    issues: validation.issues,
  }
}
