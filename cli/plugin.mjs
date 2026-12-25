import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CliError, UsageError } from './errors.mjs'
import { assertAllowedFlags, hasFlag, singleFlag } from './args.mjs'
import { requireNoExtra } from './studio-common.mjs'

/**
 * Declarative plugin toolchain CLI (SPEC §8.3 P2).
 *
 * Mirrors backend/src/studio/plugin-toolchain.ts without importing backend code
 * (the CLI is distributed standalone in the portable bundle). No plugin file is
 * ever imported, executed or sent over the network.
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

const PLUGIN_TEMPLATES = ['skill', 'mcp', 'bundle']
const PLUGIN_SUBCOMMANDS = ['create', 'validate', 'inspect', 'test', 'dev']

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex')
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function comparePaths(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function normalizePluginResourcePath(raw) {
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

function addIssue(issues, code, issuePath, message) {
  issues.push({ code, path: issuePath, message })
}

function walkPluginDirectory(root, relBase, depth, state) {
  const absDir = relBase ? path.join(root, ...relBase.split('/')) : root
  let dirents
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
    let stat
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
      addIssue(
        state.issues,
        'UNKNOWN_FILE_TYPE',
        relPath,
        '只允许 matrix-plugin.json、Markdown（.md）与 JSON（.json）文件',
      )
    }
    const isManifest = relPath === PLUGIN_MANIFEST_FILENAME
    if (isManifest && stat.size > PLUGIN_MAX_MANIFEST_BYTES) {
      addIssue(
        state.issues,
        'MANIFEST_TOO_LARGE',
        relPath,
        `插件清单超过 ${PLUGIN_MAX_MANIFEST_BYTES} 字节上限`,
      )
    }
    if (stat.size > PLUGIN_MAX_FILE_BYTES) {
      addIssue(state.issues, 'FILE_TOO_LARGE', relPath, `单个文件超过 ${PLUGIN_MAX_FILE_BYTES} 字节上限`)
    }
    if (state.totalBytes + stat.size > PLUGIN_MAX_TOTAL_BYTES) {
      if (!state.tooLargeReported) {
        addIssue(
          state.issues,
          'TOTAL_SIZE_EXCEEDED',
          relPath,
          `插件包总大小超过 ${PLUGIN_MAX_TOTAL_BYTES} 字节上限`,
        )
        state.tooLargeReported = true
      }
      continue
    }
    state.totalBytes += stat.size
    if (stat.size > PLUGIN_MAX_FILE_BYTES) continue
    let bytes
    try {
      bytes = fs.readFileSync(absPath)
    } catch (error) {
      addIssue(state.issues, 'FILE_UNREADABLE', relPath, `无法读取文件：${errorMessage(error)}`)
      continue
    }
    if (bytes.length >= 2 && bytes[0] === 0x23 && bytes[1] === 0x21) {
      addIssue(state.issues, 'EXECUTABLE_CONTENT', relPath, '禁止包含 shebang（#!）的脚本内容')
    }
    const entry = { path: relPath, size: bytes.length, sha256: sha256Hex(bytes) }
    state.files.set(relPath, { entry, bytes })
    state.entries.push(entry)
  }
}

function validateSkillMarkdown(text, relPath, issues) {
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

function validateMcpPresetJson(value, relPath, issues) {
  if (!isPlainObject(value)) {
    addIssue(issues, 'RESOURCE_INVALID', relPath, 'MCP 预设必须是 JSON 对象')
    return null
  }
  let ok = true
  for (const key of Object.keys(value)) {
    if (!MCP_PRESET_ALLOWED_KEYS.has(key)) {
      ok = false
      addIssue(
        issues,
        'RESOURCE_INVALID',
        relPath,
        `MCP 预设包含不支持的字段：${key}（仅允许声明式 HTTP/SSE 预设）`,
      )
    }
  }
  const name = typeof value.name === 'string' ? value.name.trim() : ''
  if (!name || name.length > 100) {
    ok = false
    addIssue(issues, 'RESOURCE_INVALID', relPath, 'MCP 预设需要非空 name（最多 100 字符）')
  }
  let key = null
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
      addIssue(
        issues,
        'RESOURCE_INVALID',
        relPath,
        'MCP 预设 description 必须是不超过 500 字符的字符串',
      )
    }
  }
  let transport = 'http'
  if (value.transport !== undefined) {
    if (value.transport !== 'http' && value.transport !== 'sse') {
      ok = false
      addIssue(
        issues,
        'RESOURCE_INVALID',
        relPath,
        'MCP 预设 transport 仅支持 http 或 sse（不允许 stdio/command）',
      )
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

function validateWorkflowJson(value, relPath, issues) {
  if (!isPlainObject(value)) {
    addIssue(issues, 'RESOURCE_INVALID', relPath, '工作流定义必须是 JSON 对象')
    return null
  }
  let ok = true
  for (const key of Object.keys(value)) {
    if (!WORKFLOW_ALLOWED_KEYS.has(key)) {
      ok = false
      addIssue(
        issues,
        'RESOURCE_INVALID',
        relPath,
        `工作流包含不支持的字段：${key}（仅允许声明式步骤）`,
      )
    }
  }
  const name = typeof value.name === 'string' ? value.name.trim() : ''
  if (!name || name.length > 100) {
    ok = false
    addIssue(issues, 'RESOURCE_INVALID', relPath, '工作流需要非空 name（最多 100 字符）')
  }
  let key = null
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
      addIssue(
        issues,
        'RESOURCE_INVALID',
        relPath,
        '工作流 description 必须是不超过 500 字符的字符串',
      )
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
        addIssue(
          issues,
          'RESOURCE_INVALID',
          relPath,
          `工作流 steps[${index}] 必须是非空字符串（最多 2000 字符）`,
        )
        break
      }
    }
  }
  if (!ok) return null
  return { path: relPath, key, name, steps: stepCount }
}

function validateManifestSchema(value, issues) {
  const field = (fieldPath, message) => {
    addIssue(issues, 'MANIFEST_SCHEMA', PLUGIN_MANIFEST_FILENAME, `${fieldPath}: ${message}`)
  }
  if (!isPlainObject(value)) {
    field('(root)', '清单必须是 JSON 对象')
    return null
  }
  const allowedTop = new Set(['id', 'name', 'version', 'description', 'resources'])
  for (const key of Object.keys(value)) {
    if (!allowedTop.has(key)) field(key, '不支持的字段')
  }
  const id = value.id
  if (typeof id !== 'string' || id.length < 1 || id.length > 64) {
    field('id', '需要 1–64 字符的字符串')
  } else if (!PLUGIN_ID_PATTERN.test(id) || id.includes('..')) {
    field('id', '必须为小写字母/数字开头与结尾，可包含 . _ -，且不能包含 ..')
  }
  let name = ''
  if (typeof value.name !== 'string') {
    field('name', '需要字符串')
  } else {
    name = value.name.trim()
    if (!name || name.length > 100) field('name', '需要去空白后 1–100 字符的字符串')
  }
  const version = value.version
  if (typeof version !== 'string' || version.length < 1 || version.length > 64) {
    field('version', '需要 1–64 字符的字符串')
  } else if (!SEMVER_PATTERN.test(version)) {
    field('version', '必须是 semver（例如 1.0.0）')
  }
  let description = ''
  if (typeof value.description !== 'string') {
    field('description', '需要字符串')
  } else {
    description = value.description.trim()
    if (!description || description.length > 500) {
      field('description', '需要去空白后 1–500 字符的字符串')
    }
  }
  const resourcesRaw = value.resources
  if (!isPlainObject(resourcesRaw)) {
    field('resources', '需要对象')
    return null
  }
  const allowedResource = new Set(['skills', 'mcpServers', 'workflows', 'permissions'])
  for (const key of Object.keys(resourcesRaw)) {
    if (!allowedResource.has(key)) field(`resources.${key}`, '不支持的字段')
  }
  const resourceLists = { skills: [], mcpServers: [], workflows: [] }
  let resourcesOk = true
  for (const kind of ['skills', 'mcpServers', 'workflows']) {
    const list = resourcesRaw[kind]
    if (list === undefined) continue
    if (!Array.isArray(list)) {
      field(`resources.${kind}`, '需要字符串数组')
      resourcesOk = false
      continue
    }
    if (list.length > PLUGIN_MAX_RESOURCE_ENTRIES) {
      field(`resources.${kind}`, `最多允许 ${PLUGIN_MAX_RESOURCE_ENTRIES} 项`)
      resourcesOk = false
    }
    const out = []
    for (let index = 0; index < list.length; index += 1) {
      const item = list[index]
      if (typeof item !== 'string' || item.length < 1 || item.length > 256) {
        field(`resources.${kind}[${index}]`, '需要 1–256 字符的字符串路径')
        resourcesOk = false
      } else {
        out.push(item)
      }
    }
    resourceLists[kind] = out
  }
  const permissions = []
  const permRaw = resourcesRaw.permissions
  if (permRaw !== undefined) {
    if (!Array.isArray(permRaw)) {
      field('resources.permissions', '需要字符串数组')
      resourcesOk = false
    } else {
      if (permRaw.length > PLUGIN_MAX_PERMISSIONS) {
        field('resources.permissions', `最多允许 ${PLUGIN_MAX_PERMISSIONS} 项`)
        resourcesOk = false
      }
      for (let index = 0; index < permRaw.length; index += 1) {
        const item = permRaw[index]
        if (
          typeof item !== 'string' ||
          item.length < 1 ||
          item.length > 64 ||
          !PERMISSION_PATTERN.test(item)
        ) {
          field(`resources.permissions[${index}]`, '需要合法权限标识（如 skills:install）')
          resourcesOk = false
        } else {
          permissions.push(item)
        }
      }
    }
  }
  const hasFieldErrors = issues.some((issue) => issue.code === 'MANIFEST_SCHEMA')
  if (hasFieldErrors || !resourcesOk) return null
  return {
    id,
    name,
    version,
    description,
    resources: {
      skills: resourceLists.skills,
      mcpServers: resourceLists.mcpServers,
      workflows: resourceLists.workflows,
      permissions,
    },
  }
}

function validateInternal(dirInput) {
  const dir = path.resolve(dirInput)
  const issues = []
  const emptySummary = { skills: [], mcpServers: [], workflows: [], permissions: [] }
  let dirStat
  try {
    dirStat = fs.lstatSync(dir)
  } catch {
    addIssue(issues, 'DIR_NOT_FOUND', '.', `插件目录不存在：${dirInput}`)
    return {
      result: {
        valid: false,
        dir,
        pluginId: null,
        manifestPath: PLUGIN_MANIFEST_FILENAME,
        manifest: null,
        issues,
        files: [],
        fingerprint: null,
      },
      summary: emptySummary,
    }
  }
  if (dirStat.isSymbolicLink()) {
    addIssue(issues, 'SYMLINK_NOT_ALLOWED', '.', '插件目录本身不能是符号链接')
    return {
      result: {
        valid: false,
        dir,
        pluginId: null,
        manifestPath: PLUGIN_MANIFEST_FILENAME,
        manifest: null,
        issues,
        files: [],
        fingerprint: null,
      },
      summary: emptySummary,
    }
  }
  if (!dirStat.isDirectory()) {
    addIssue(issues, 'DIR_NOT_DIRECTORY', '.', '插件路径必须是目录')
    return {
      result: {
        valid: false,
        dir,
        pluginId: null,
        manifestPath: PLUGIN_MANIFEST_FILENAME,
        manifest: null,
        issues,
        files: [],
        fingerprint: null,
      },
      summary: emptySummary,
    }
  }

  const state = {
    files: new Map(),
    entries: [],
    issues,
    totalBytes: 0,
    tooManyFilesReported: false,
    tooLargeReported: false,
  }
  walkPluginDirectory(dir, '', 0, state)

  const sortedFiles = [...state.entries].sort((a, b) => comparePaths(a.path, b.path))
  const fingerprintSource = sortedFiles
    .map((file) => `${file.path}:${file.size}:${file.sha256}`)
    .join('\n')
  const fingerprint = `sha256:${sha256Hex(fingerprintSource)}`

  let manifest = null
  const manifestEntry = state.files.get(PLUGIN_MANIFEST_FILENAME)
  if (!manifestEntry) {
    const alreadyReported = issues.some((issue) => issue.path === PLUGIN_MANIFEST_FILENAME)
    if (!alreadyReported) {
      addIssue(
        issues,
        'MANIFEST_MISSING',
        PLUGIN_MANIFEST_FILENAME,
        `缺少插件清单 ${PLUGIN_MANIFEST_FILENAME}`,
      )
    }
  } else if (manifestEntry.bytes === undefined) {
    addIssue(issues, 'MANIFEST_INVALID_JSON', PLUGIN_MANIFEST_FILENAME, '无法读取插件清单内容')
  } else if (manifestEntry.bytes.length <= PLUGIN_MAX_MANIFEST_BYTES) {
    let parsed
    try {
      parsed = JSON.parse(manifestEntry.bytes.toString('utf8').replace(/^\uFEFF/, ''))
    } catch (error) {
      addIssue(
        issues,
        'MANIFEST_INVALID_JSON',
        PLUGIN_MANIFEST_FILENAME,
        `清单不是有效 JSON：${errorMessage(error)}`,
      )
    }
    if (parsed !== undefined) {
      manifest = validateManifestSchema(parsed, issues)
    }
  }

  const summary = {
    skills: [],
    mcpServers: [],
    workflows: [],
    permissions: manifest ? [...manifest.resources.permissions] : [],
  }
  const referencedPaths = new Set()
  const jsonCache = new Map()
  const parseJsonFile = (relPath, file) => {
    if (jsonCache.has(relPath)) return jsonCache.get(relPath)
    let outcome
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
    const permissions = manifest.resources.permissions
    const seenPermissions = new Set()
    for (const permission of permissions) {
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
    const resourceLists = {
      skills: manifest.resources.skills,
      mcpServers: manifest.resources.mcpServers,
      workflows: manifest.resources.workflows,
    }
    for (const kind of ['skills', 'mcpServers', 'workflows']) {
      const seen = new Set()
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
          addIssue(
            issues,
            'RESOURCE_NOT_FOUND',
            fieldPath,
            `引用的资源不存在或不是普通文件：${relPath}`,
          )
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
          const skillSummary = validateSkillMarkdown(collected.bytes.toString('utf8'), relPath, issues)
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

  const result = {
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

export function validatePluginDirectory(dir) {
  return validateInternal(dir).result
}

export function inspectPluginDirectory(dir) {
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

export function createPluginScaffold(dirRaw, options = {}) {
  const template = options.template ?? 'skill'
  const force = options.force === true
  if (!PLUGIN_TEMPLATES.includes(template)) {
    throw new UsageError('--template 仅支持 skill、mcp、bundle')
  }
  const dir = path.resolve(dirRaw)
  if (dir === path.parse(dir).root) {
    throw new UsageError('不能把插件脚手架创建在文件系统根目录')
  }
  let exists = false
  try {
    const stat = fs.lstatSync(dir)
    exists = true
    if (stat.isSymbolicLink()) {
      throw new CliError(`目标目录不能是符号链接：${dir}`, {
        exitCode: 1,
        code: 'SYMLINK_NOT_ALLOWED',
      })
    }
    if (!stat.isDirectory()) {
      throw new CliError(`目标路径已存在且不是目录：${dir}`, {
        exitCode: 1,
        code: 'PLUGIN_DIR_NOT_DIRECTORY',
      })
    }
  } catch (error) {
    if (error instanceof CliError) throw error
    if (error?.code !== 'ENOENT') {
      throw new CliError(`无法检查目标目录：${errorMessage(error)}`, {
        exitCode: 1,
        code: 'PLUGIN_DIR_UNREADABLE',
      })
    }
  }
  if (exists) {
    let entries
    try {
      entries = fs.readdirSync(dir)
    } catch (error) {
      throw new CliError(`无法读取目标目录：${errorMessage(error)}`, {
        exitCode: 1,
        code: 'PLUGIN_DIR_UNREADABLE',
      })
    }
    if (entries.length > 0 && !force) {
      throw new CliError(`目标目录非空：${dir}（如需覆盖脚手架文件请使用 --force）`, {
        exitCode: 1,
        code: 'PLUGIN_DIR_NOT_EMPTY',
      })
    }
  }

  const baseName = path.basename(dir)
  const pluginId = sanitizePluginId(baseName)
  const displayName = baseName.trim() || pluginId
  const manifest = {
    id: pluginId,
    name: displayName,
    version: '1.0.0',
    description: `${displayName} 声明式插件（仅 Markdown/JSON，不包含可执行代码）。`,
    resources: {},
  }
  const files = {}
  if (template === 'skill' || template === 'bundle') {
    manifest.resources.skills = ['skills/demo-skill/SKILL.md']
    files['skills/demo-skill/SKILL.md'] = [
      `# ${displayName}`,
      '',
      '说明该技能何时使用，以及期望的输入与输出。',
      '',
      '## 步骤',
      '',
      '1. 明确目标与约束。',
      '2. 收集证据并给出可验证的结论。',
      '',
    ].join('\n')
  }
  if (template === 'mcp' || template === 'bundle') {
    manifest.resources.mcpServers = ['mcp/example.json']
    files['mcp/example.json'] = `${JSON.stringify(
      {
        key: 'example-http',
        name: `${displayName} MCP 预设`,
        description: '占位的 HTTP MCP 预设，安装后保持停用；请补全真实地址与凭据引用后再手动启用。',
        transport: 'http',
        url: 'https://mcp.example.invalid/mcp',
        enabled: false,
        requiresSetup: true,
      },
      null,
      2,
    )}\n`
  }
  if (template === 'bundle') {
    manifest.resources.workflows = ['workflows/example.json']
    manifest.resources.permissions = ['skills:install', 'mcp:preset', 'workflows:install']
    files['workflows/example.json'] = `${JSON.stringify(
      {
        key: 'example-workflow',
        name: `${displayName} 工作流`,
        description: '声明式工作流示例，步骤仅描述操作意图，不包含脚本或命令。',
        steps: ['明确输入与目标', '按步骤执行并记录证据', '汇总结果与后续建议'],
      },
      null,
      2,
    )}\n`
  } else if (template === 'skill') {
    manifest.resources.permissions = ['skills:install']
  } else {
    manifest.resources.permissions = ['mcp:preset']
  }
  files[PLUGIN_MANIFEST_FILENAME] = `${JSON.stringify(manifest, null, 2)}\n`
  files['README.md'] = [
    `# ${displayName}`,
    '',
    `声明式插件脚手架（模板：${template}）。仅包含 Markdown/JSON，不包含可执行文件。`,
    '',
    '使用 `matrix plugin validate <dir>` 校验，`matrix plugin test <dir>` 运行隔离 dry-run。',
    '',
  ].join('\n')

  fs.mkdirSync(dir, { recursive: true })
  const written = []
  for (const relPath of Object.keys(files).sort(comparePaths)) {
    const target = path.resolve(dir, ...relPath.split('/'))
    const relativeCheck = path.relative(dir, target)
    if (
      !relativeCheck ||
      relativeCheck.startsWith('..') ||
      path.isAbsolute(relativeCheck) ||
      relativeCheck.includes('\0')
    ) {
      throw new CliError(`脚手架文件路径越界：${relPath}`, {
        exitCode: 1,
        code: 'PATH_TRAVERSAL',
      })
    }
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, files[relPath], 'utf8')
    written.push(relPath)
  }
  return {
    created: true,
    dir,
    template,
    pluginId,
    manifest,
    files: written,
  }
}

function sanitizePluginId(raw) {
  let id = String(raw ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/[^a-z0-9]+$/, '')
    .replace(/\.{2,}/g, '.')
    .replace(/-{2,}/g, '-')
    .replace(/\.{2,}/g, '.')
    .slice(0, 64)
    .replace(/[^a-z0-9]+$/, '')
  if (!id || !PLUGIN_ID_PATTERN.test(id) || id.includes('..')) return 'my-plugin'
  return id
}

function collectResiduals(sandboxRoot, pluginId) {
  const dataDir = path.join(sandboxRoot, 'data')
  if (!fs.existsSync(dataDir)) return []
  const residuals = []
  const visit = (absDir, relBase) => {
    let dirents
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
          const state = JSON.parse(fs.readFileSync(absPath, 'utf8'))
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

export function dryRunPluginTest(dirInput) {
  const validation = validatePluginDirectory(dirInput)
  const base = {
    pluginId: validation.pluginId,
    fingerprint: validation.fingerprint,
    isolated: true,
    network: false,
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
  const steps = [{ step: 'validate', ok: true, detail: `校验通过：${validation.files.length} 个文件` }]
  let sandboxRoot = null
  let failure = null
  let residuals = []
  try {
    sandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'matrix-plugin-test-'))
    const dataDir = path.join(sandboxRoot, 'data')
    const pluginsDir = path.join(dataDir, 'plugins')
    const installedDir = path.join(pluginsDir, manifest.id)
    const statePath = path.join(dataDir, 'plugin-state.json')
    fs.mkdirSync(pluginsDir, { recursive: true })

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
      fs.writeFileSync(
        statePath,
        JSON.stringify(
          {
            installed: {
              [manifest.id]: {
                version: manifest.version,
                fingerprint: validation.fingerprint,
                enabled: false,
              },
            },
            enabled: [],
          },
          null,
          2,
        ),
      )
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
        const state = JSON.parse(fs.readFileSync(statePath, 'utf8'))
        const record = state.installed?.[manifest.id]
        if (!record) throw new Error('隔离状态缺少已安装插件记录')
        record.enabled = true
        state.enabled = [manifest.id]
        fs.writeFileSync(statePath, JSON.stringify(state, null, 2))
        const reread = JSON.parse(fs.readFileSync(statePath, 'utf8'))
        if (!reread.installed?.[manifest.id]?.enabled || !reread.enabled?.includes(manifest.id)) {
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
        fs.writeFileSync(statePath, JSON.stringify({ installed: {}, enabled: [] }, null, 2))
        if (fs.existsSync(installedDir)) throw new Error('卸载后安装目录仍存在')
        steps.push({ step: 'uninstall', ok: true, detail: '已卸载插件并移除隔离安装目录' })
      } catch (error) {
        failure = `uninstall: ${errorMessage(error)}`
        steps.push({ step: 'uninstall', ok: false, detail: failure })
      }
    } else {
      steps.push({ step: 'uninstall', ok: false, detail: '已跳过：前置步骤失败' })
    }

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

function resolveDirArg(ctx, args, label) {
  const dirFlag = singleFlag(ctx.flags, '--dir')
  const positional = args[0]
  if (dirFlag !== undefined && positional !== undefined) {
    throw new UsageError(`${label} 的目录只能通过位置参数或 --dir 提供一次`)
  }
  const raw = positional ?? dirFlag
  if (raw === undefined) throw new UsageError(`${label} 需要 <dir>（或 --dir <dir>）`)
  const value = String(raw).trim()
  if (!value) throw new UsageError(`${label} 的目录不能为空`)
  if (value.includes('\0')) throw new UsageError('目录不能包含 NUL 字符')
  requireNoExtra(args.slice(positional !== undefined ? 1 : 0), label)
  return path.resolve(value)
}

function formatIssuesLines(issues, limit = 8) {
  const lines = issues
    .slice(0, limit)
    .map((issue) => `- [${issue.code}] ${issue.path}: ${issue.message}`)
  if (issues.length > limit) lines.push(`… 其余 ${issues.length - limit} 项请使用 --json 查看`)
  return lines.join('\n')
}

function pluginInvalidError(result, label = '插件校验失败') {
  return new CliError(`${label}（${result.issues.length} 个问题）：\n${formatIssuesLines(result.issues)}`, {
    exitCode: 1,
    code: 'PLUGIN_INVALID',
    details: {
      dir: result.dir,
      pluginId: result.pluginId,
      fingerprint: result.fingerprint ?? null,
      issues: result.issues,
    },
  })
}

function formatSteps(steps) {
  return steps
    .map((step) => `${step.ok ? '✓' : '✗'} ${step.step} — ${step.detail}`)
    .join('\n')
}

function runDevCheck(dir) {
  const validation = validatePluginDirectory(dir)
  if (!validation.valid) {
    return {
      ok: false,
      valid: false,
      dir: validation.dir,
      pluginId: validation.pluginId,
      fingerprint: validation.fingerprint,
      issues: validation.issues,
      steps: [],
      residuals: [],
    }
  }
  const test = dryRunPluginTest(dir)
  return {
    ok: test.ok,
    valid: true,
    dir: validation.dir,
    pluginId: validation.pluginId,
    fingerprint: validation.fingerprint,
    issues: test.issues,
    steps: test.steps,
    residuals: test.residuals,
  }
}

function dirSnapshot(dir) {
  const items = []
  const visit = (absDir, relBase) => {
    let dirents
    try {
      dirents = fs.readdirSync(absDir, { withFileTypes: true })
    } catch {
      return
    }
    dirents.sort((a, b) => comparePaths(a.name, b.name))
    for (const dirent of dirents) {
      const relPath = relBase ? `${relBase}/${dirent.name}` : dirent.name
      const absPath = path.join(absDir, dirent.name)
      try {
        const stat = fs.lstatSync(absPath)
        if (stat.isDirectory() && !stat.isSymbolicLink()) {
          visit(absPath, relPath)
        } else {
          items.push(`${relPath}:${stat.size}:${stat.mtimeMs}`)
        }
      } catch {
        items.push(`${relPath}:unreadable`)
      }
    }
  }
  visit(dir, '')
  return items.join('\n')
}

async function watchPluginDev(ctx, dir) {
  const json = Boolean(ctx.json)
  let checks = 0
  let lastCheck = null
  let closed = false
  let running = false
  let pending = false
  let debounceTimer = null
  let pollTimer = null
  const watchers = []
  let resolveDone
  const done = new Promise((resolve) => {
    resolveDone = resolve
  })

  const writeLine = (line) => {
    if (typeof ctx.stdout?.write === 'function') ctx.stdout.write(`${line}\n`)
  }

  const emitCheck = (reason, check) => {
    const at = new Date().toISOString()
    if (json) {
      writeLine(
        JSON.stringify({
          event: 'plugin-dev',
          type: 'check',
          reason,
          at,
          ...check,
        }),
      )
      return
    }
    const time = at.slice(11, 19)
    if (check.valid && check.ok) {
      writeLine(
        `[${time}] ✓ 校验与 dry-run 通过 · ${check.pluginId} · ${check.fingerprint}`,
      )
      for (const step of check.steps) writeLine(`    ${step.ok ? '✓' : '✗'} ${step.step} — ${step.detail}`)
    } else if (!check.valid) {
      writeLine(`[${time}] ✗ 校验失败（${check.issues.length} 个问题）`)
      for (const issue of check.issues.slice(0, 8)) {
        writeLine(`    - [${issue.code}] ${issue.path}: ${issue.message}`)
      }
      if (check.issues.length > 8) writeLine(`    … 其余 ${check.issues.length - 8} 项`)
    } else {
      writeLine(`[${time}] ✗ dry-run 测试失败（${check.pluginId}）`)
      for (const step of check.steps.filter((item) => !item.ok)) {
        writeLine(`    ✗ ${step.step} — ${step.detail}`)
      }
    }
  }

  const schedule = (reason) => {
    if (closed) return
    if (debounceTimer) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(() => {
      debounceTimer = null
      void runCheck(reason)
    }, 150)
  }

  const startPolling = () => {
    if (pollTimer || closed) return
    let lastSnapshot = dirSnapshot(dir)
    pollTimer = setInterval(() => {
      const snapshot = dirSnapshot(dir)
      if (snapshot !== lastSnapshot) {
        lastSnapshot = snapshot
        schedule('change')
      }
    }, 600)
  }

  const runCheck = async (reason) => {
    if (closed) return
    if (running) {
      pending = true
      return
    }
    running = true
    try {
      const check = runDevCheck(dir)
      checks += 1
      lastCheck = check
      emitCheck(reason, check)
    } catch (error) {
      checks += 1
      lastCheck = {
        ok: false,
        valid: false,
        dir,
        pluginId: null,
        fingerprint: null,
        issues: [{ code: 'DEV_CHECK_FAILED', path: '.', message: errorMessage(error) }],
        steps: [],
        residuals: [],
      }
      emitCheck(reason, lastCheck)
    } finally {
      running = false
      if (pending && !closed) {
        pending = false
        schedule('change')
      }
    }
  }

  const stop = () => {
    if (closed) return
    closed = true
    if (debounceTimer) clearTimeout(debounceTimer)
    if (pollTimer) clearInterval(pollTimer)
    for (const watcher of watchers) {
      try {
        watcher.close()
      } catch {
        // ignore close failures
      }
    }
    ctx.signal?.removeEventListener('abort', stop)
    resolveDone()
  }

  if (ctx.signal?.aborted) {
    stop()
  } else {
    ctx.signal?.addEventListener('abort', stop, { once: true })
  }

  if (!closed) {
    if (json) writeLine(JSON.stringify({ event: 'plugin-dev', type: 'watching', dir }))
    else writeLine(`正在监听插件目录：${dir}（仅校验与隔离 dry-run，不启用/不执行插件；Ctrl+C 停止）`)
    try {
      const watcher = fs.watch(dir, { recursive: true }, () => schedule('change'))
      watcher.on('error', () => {
        try {
          watcher.close()
        } catch {
          // ignore
        }
        startPolling()
      })
      watchers.push(watcher)
    } catch {
      startPolling()
    }
    await runCheck('initial')
  }
  await done
  if (!json) writeLine(`已停止监听 ${dir}（共 ${checks} 次检查）`)
  return {
    mode: 'watch',
    watched: true,
    stopped: true,
    dir,
    iterations: checks,
    last: lastCheck,
  }
}

export async function cmdPlugin(ctx) {
  const sub = ctx.positionals[0]
  const args = ctx.positionals.slice(1)
  if (!sub) {
    throw new UsageError(
      `plugin 需要子命令：${PLUGIN_SUBCOMMANDS.join('|')}；运行 matrix plugin --help 查看用法`,
    )
  }
  if (!PLUGIN_SUBCOMMANDS.includes(sub)) {
    throw new UsageError(`未知 plugin 子命令：${sub}`)
  }

  if (sub === 'create') {
    assertAllowedFlags(ctx.flags, ['--template', '--force', '--dir'])
    const templateRaw = singleFlag(ctx.flags, '--template') ?? 'skill'
    const template = String(templateRaw).trim()
    if (!PLUGIN_TEMPLATES.includes(template)) {
      throw new UsageError('--template 仅支持 skill、mcp、bundle')
    }
    const force = hasFlag(ctx.flags, '--force')
    const dir = resolveDirArg(ctx, args, 'plugin create')
    const created = createPluginScaffold(dir, { template, force })
    const validation = validatePluginDirectory(created.dir)
    const data = {
      ...created,
      valid: validation.valid,
      fingerprint: validation.fingerprint,
      issues: validation.issues,
    }
    const lines = [
      `已创建插件脚手架：${created.dir}`,
      `模板：${template} · id：${created.pluginId}`,
      `文件：${created.files.join(', ')}`,
    ]
    if (validation.valid) {
      lines.push(`指纹：${validation.fingerprint}`)
    } else {
      lines.push(`提示：当前目录包含额外内容导致校验未通过（${validation.issues.length} 个问题），请运行 plugin validate 查看详情。`)
    }
    return { data, human: lines.join('\n') }
  }

  if (sub === 'validate') {
    assertAllowedFlags(ctx.flags, ['--dir'])
    const dir = resolveDirArg(ctx, args, 'plugin validate')
    const result = validatePluginDirectory(dir)
    if (!result.valid) throw pluginInvalidError(result)
    const data = {
      valid: true,
      dir: result.dir,
      pluginId: result.pluginId,
      manifestPath: result.manifestPath,
      manifest: result.manifest,
      issues: result.issues,
      files: result.files,
      fingerprint: result.fingerprint,
    }
    return {
      data,
      human: `插件校验通过：${result.pluginId}@${result.manifest?.version ?? '?'} · 文件 ${result.files.length} 个 · 指纹 ${result.fingerprint}`,
    }
  }

  if (sub === 'inspect') {
    assertAllowedFlags(ctx.flags, ['--dir'])
    const dir = resolveDirArg(ctx, args, 'plugin inspect')
    const inspected = inspectPluginDirectory(dir)
    if (!inspected.valid) throw pluginInvalidError(inspected)
    const manifest = inspected.manifest
    const data = {
      valid: true,
      dir: inspected.dir,
      pluginId: inspected.pluginId,
      manifest,
      resources: inspected.resources,
      permissions: inspected.permissions,
      counts: inspected.counts,
      files: inspected.files,
      fingerprint: inspected.fingerprint,
      issues: inspected.issues,
    }
    const lines = [
      `插件：${manifest?.name ?? inspected.pluginId} (${inspected.pluginId}) v${manifest?.version ?? '?'}`,
      `描述：${manifest?.description ?? ''}`,
      `指纹：${inspected.fingerprint}`,
      `权限：${inspected.permissions.length > 0 ? inspected.permissions.join(', ') : '（无）'}`,
      `资源：技能 ${inspected.counts.skills} · MCP 预设 ${inspected.counts.mcpServers} · 工作流 ${inspected.counts.workflows} · 文件 ${inspected.counts.files}`,
    ]
    if (inspected.resources.skills.length > 0) {
      lines.push('技能：')
      for (const skill of inspected.resources.skills) {
        lines.push(`  - ${skill.path}${skill.title ? ` (${skill.title})` : ''}`)
      }
    }
    if (inspected.resources.mcpServers.length > 0) {
      lines.push('MCP 预设：')
      for (const preset of inspected.resources.mcpServers) {
        lines.push(`  - ${preset.path} (${preset.name} · ${preset.transport} · ${preset.url})`)
      }
    }
    if (inspected.resources.workflows.length > 0) {
      lines.push('工作流：')
      for (const workflow of inspected.resources.workflows) {
        lines.push(`  - ${workflow.path} (${workflow.name} · ${workflow.steps} 步)`)
      }
    }
    lines.push('文件：')
    for (const file of inspected.files) {
      lines.push(`  - ${file.path} (${file.size} 字节 · ${file.sha256.slice(0, 12)})`)
    }
    return { data, human: lines.join('\n') }
  }

  if (sub === 'test') {
    assertAllowedFlags(ctx.flags, ['--dir'])
    const dir = resolveDirArg(ctx, args, 'plugin test')
    const result = dryRunPluginTest(dir)
    if (!result.ok) {
      if (result.issues.length > 0) {
        throw new CliError(
          `插件测试失败（${result.issues.length} 个问题）：\n${formatIssuesLines(result.issues)}`,
          {
            exitCode: 1,
            code: 'PLUGIN_INVALID',
            details: {
              pluginId: result.pluginId,
              fingerprint: result.fingerprint,
              issues: result.issues,
              steps: result.steps,
              residuals: result.residuals,
            },
          },
        )
      }
      const failedSteps = result.steps
        .filter((step) => !step.ok)
        .map((step) => `${step.step}: ${step.detail}`)
        .join('; ')
      throw new CliError(`插件 dry-run 测试失败：${failedSteps || '未知失败'}`, {
        exitCode: 1,
        code: 'PLUGIN_TEST_FAILED',
        details: result,
      })
    }
    const lines = [
      `插件 dry-run 测试通过：${result.pluginId}（隔离临时 dataDir，无网络）`,
      formatSteps(result.steps),
      `残留：${result.residuals.length === 0 ? '无' : result.residuals.join(', ')}`,
      `指纹：${result.fingerprint}`,
    ]
    return { data: result, human: lines.join('\n') }
  }

  // sub === 'dev'
  assertAllowedFlags(ctx.flags, ['--once', '--dir'])
  const once = hasFlag(ctx.flags, '--once')
  const dir = resolveDirArg(ctx, args, 'plugin dev')
  if (once) {
    const check = runDevCheck(dir)
    if (!check.ok) {
      if (!check.valid) {
        throw new CliError(
          `插件开发检查失败（${check.issues.length} 个问题）：\n${formatIssuesLines(check.issues)}`,
          {
            exitCode: 1,
            code: 'PLUGIN_INVALID',
            details: {
              dir: check.dir,
              pluginId: check.pluginId,
              fingerprint: check.fingerprint,
              issues: check.issues,
            },
          },
        )
      }
      const failedSteps = check.steps
        .filter((step) => !step.ok)
        .map((step) => `${step.step}: ${step.detail}`)
        .join('; ')
      throw new CliError(`插件开发 dry-run 测试失败：${failedSteps || '未知失败'}`, {
        exitCode: 1,
        code: 'PLUGIN_TEST_FAILED',
        details: check,
      })
    }
    const data = { mode: 'once', watched: false, ...check }
    const lines = [
      `插件开发检查通过（--once）：${check.pluginId} · ${check.fingerprint}`,
      formatSteps(check.steps),
      `残留：${check.residuals.length === 0 ? '无' : check.residuals.join(', ')}`,
    ]
    return { data, human: lines.join('\n') }
  }

  const watchResult = await watchPluginDev(ctx, dir)
  return { streamed: true, data: watchResult }
}
