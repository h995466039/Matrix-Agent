/**
 * Matrix Studio workspace file API (real editor vertical slice).
 *
 * Routes (all under the API prefix, membership-scoped to the conversation):
 *   GET  /studio/conversations/:id/workspace/tree?projectId=&path=
 *   GET  /studio/conversations/:id/workspace/file?projectId=&path=
 *   GET  /studio/conversations/:id/workspace/search?projectId=&q=&limit=
 *   PUT  /studio/conversations/:id/workspace/file
 *        body { projectId, path, content, expectedSha256 } + Idempotency-Key
 *   POST /studio/conversations/:id/workspace/entries
 *        body { projectId, path, kind: 'file'|'directory', content? } + Idempotency-Key
 *   PATCH /studio/conversations/:id/workspace/entries
 *        body { projectId, path, newPath, expectedSha256? } + Idempotency-Key
 *   DELETE /studio/conversations/:id/workspace/entries
 *        body { projectId, path, expectedSha256?, recursive? } + Idempotency-Key
 *
 * This endpoint is operator/UI initiated only. It is never registered as a
 * model/MCP tool, so agents cannot use it to write workspace files.
 */
import { randomBytes, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { RelayDatabase } from '../db.js'
import { ApiError, notFound } from '../errors.js'
import { ok, parseWith } from '../routes/helpers.js'
import type { RelayServices } from '../routes/types.js'
import { nowIso, sha256 } from '../util.js'
import { requireStudioConversationRow, withStudioIdempotency } from './http.js'
import { StudioLockService } from './locks.js'

export const WORKSPACE_LIMITS = {
  maxFileBytes: 512 * 1024,
  maxTreeEntries: 400,
  maxSearchEntries: 4_000,
  maxSearchResults: 50,
  maxSearchDepth: 12,
  maxPathLength: 1_024,
  maxPathDepth: 32,
} as const

const EDITOR_EXTENSIONS = new Set([
  '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs',
  '.json', '.jsonc', '.md', '.mdx', '.txt', '.csv', '.tsv',
  '.css', '.scss', '.sass', '.less',
  '.html', '.htm', '.xml', '.yml', '.yaml', '.toml',
  '.ini', '.cfg', '.conf', '.properties', '.graphql', '.gql',
  '.py', '.pyi', '.rb', '.php', '.go', '.rs', '.java', '.kt', '.kts',
  '.scala', '.c', '.h', '.cc', '.cpp', '.cxx', '.hpp', '.hh',
  '.cs', '.fs', '.swift', '.lua', '.pl', '.r', '.dart',
  '.ex', '.exs', '.erl', '.clj', '.sql', '.vue', '.svelte', '.astro',
  '.sh', '.bash', '.zsh', '.fish', '.ps1', '.psm1', '.bat', '.cmd',
])

const EDITOR_FILENAMES = new Set([
  'dockerfile',
  'containerfile',
  'makefile',
  'gnumakefile',
  'license',
  'licence',
  'readme',
  'changelog',
  'authors',
  'notice',
  'procfile',
  'gemfile',
  'rakefile',
  'vagrantfile',
  'jenkinsfile',
  '.gitignore',
  '.gitattributes',
  '.editorconfig',
  '.prettierignore',
  '.eslintignore',
  '.dockerignore',
])

/** Directories and credential basenames that are never listed or edited. */
const PROTECTED_DIRS = new Set(['.git', '.relay', '.ssh', '.gnupg'])
const SENSITIVE_BASENAMES = new Set([
  '.npmrc',
  '.netrc',
  '.pypirc',
  '.git-credentials',
  '.htpasswd',
  'credentials',
  'credentials.json',
  'secrets.json',
  'service-account.json',
])
const SENSITIVE_EXTENSIONS = new Set(['.pem', '.key', '.p12', '.pfx', '.jks', '.keystore', '.ppk'])
const SENSITIVE_KEY_PATTERN = /^id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?$/i
const ENV_FILE_PATTERN = /^\.env(?:\.[a-z0-9_-]+)?$/i

const SEARCH_SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.relay',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.turbo',
  '.cache',
  '.venv',
  'venv',
  '__pycache__',
  'dist',
  'build',
  'coverage',
  'target',
  'vendor',
])

function baseNameOf(relativePath: string): string {
  const normalized = relativePath.replace(/\\/g, '/')
  const index = normalized.lastIndexOf('/')
  return (index >= 0 ? normalized.slice(index + 1) : normalized).toLowerCase()
}

function isSensitiveBasename(lowerBase: string): boolean {
  return (
    SENSITIVE_BASENAMES.has(lowerBase) ||
    SENSITIVE_EXTENSIONS.has(path.posix.extname(lowerBase)) ||
    SENSITIVE_KEY_PATTERN.test(lowerBase) ||
    ENV_FILE_PATTERN.test(lowerBase)
  )
}

/** Explicit editor allowlist: known text/code extensions and well-known text filenames only. */
export function isSupportedEditorFile(relativePath: string): boolean {
  const base = baseNameOf(relativePath)
  if (!base || base === '.' || base === '..') return false
  if (isSensitiveBasename(base)) return false
  if (EDITOR_FILENAMES.has(base)) return true
  const ext = path.posix.extname(base)
  return ext !== '' && EDITOR_EXTENSIONS.has(ext)
}

interface WorkspaceInfo {
  projectId: string
  projectCode: string
  projectName: string
  branch: string
  rootLabel: string
  rootKind: 'project_root'
}

interface ProjectRow {
  id: string
  code: string
  name: string
  path: string
  branch: string
  writer_lock: string | null
}

interface ResolvedNode {
  fullPath: string
  realPath: string
  stat: fs.Stats
  path: string
  segments: string[]
}

interface WorkspaceEntry {
  name: string
  path: string
  kind: 'directory' | 'file'
  size?: number
  supported?: boolean
}

function validationError(message: string, messageEn: string, details?: unknown): ApiError {
  return new ApiError(400, 'VALIDATION_ERROR', message, messageEn, details)
}

function forbiddenPath(reason: string, relativePath: string, message: string, messageEn: string): ApiError {
  return new ApiError(403, 'PATH_NOT_ALLOWED', message, messageEn, {
    reason,
    path: relativePath,
  })
}

function unsupportedFile(
  reason: 'extension_not_allowed' | 'binary_file',
  relativePath: string,
  message: string,
  messageEn: string,
): ApiError {
  return new ApiError(415, 'VALIDATION_ERROR', message, messageEn, {
    reason,
    path: relativePath,
  })
}

function fileTooLarge(relativePath: string, size: number): ApiError {
  return new ApiError(
    413,
    'REQUEST_TOO_LARGE',
    `文件 ${relativePath} 大小为 ${size} 字节，超过编辑器上限 ${WORKSPACE_LIMITS.maxFileBytes} 字节。`,
    `File ${relativePath} is ${size} bytes, above the editor limit of ${WORKSPACE_LIMITS.maxFileBytes} bytes.`,
    { reason: 'file_too_large', path: relativePath, size, maxBytes: WORKSPACE_LIMITS.maxFileBytes },
  )
}

/**
 * Parse a workspace-relative POSIX path. Absolute paths, drive letters, UNC
 * prefixes, backslashes, `..`, `.`, empty segments, protected directories and
 * over-long/deep paths are rejected before touching the filesystem.
 */
function parseWorkspacePath(
  raw: string,
  options: { allowEmpty?: boolean } = {},
): { path: string; segments: string[] } {
  if (raw === '') {
    if (options.allowEmpty) return { path: '', segments: [] }
    throw validationError('path 不能为空。', 'path must not be empty.', { field: 'path' })
  }
  if (raw.length > WORKSPACE_LIMITS.maxPathLength) {
    throw validationError(
      `路径长度超过 ${WORKSPACE_LIMITS.maxPathLength} 个字符。`,
      `The path exceeds ${WORKSPACE_LIMITS.maxPathLength} characters.`,
      { field: 'path', maxLength: WORKSPACE_LIMITS.maxPathLength },
    )
  }
  if (raw.includes('\0')) {
    throw validationError('路径包含非法字符。', 'The path contains an illegal character.', { field: 'path' })
  }
  if (
    raw.startsWith('/') ||
    raw.startsWith('\\') ||
    raw.includes('\\') ||
    /^[A-Za-z]:/.test(raw) ||
    raw.startsWith('~')
  ) {
    throw forbiddenPath(
      'path_escape',
      raw,
      '只允许项目工作树内的相对路径。',
      'Only relative paths inside the project working tree are allowed.',
    )
  }
  const segments = raw.split('/')
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw forbiddenPath(
        'path_traversal',
        raw,
        '路径不得包含空段、. 或 ..。',
        'The path must not contain empty, "." or ".." segments.',
      )
    }
    if (segment.length > 255) {
      throw validationError('路径段过长。', 'A path segment is too long.', { field: 'path' })
    }
    if (/[\x00-\x1f]/.test(segment) || segment.endsWith('.') || segment.endsWith(' ')) {
      throw validationError(
        '路径段包含非法字符或以点/空格结尾。',
        'A path segment contains illegal characters or ends with a dot/space.',
        { field: 'path' },
      )
    }
    if (PROTECTED_DIRS.has(segment.toLowerCase())) {
      throw forbiddenPath(
        'protected_path',
        raw,
        `不允许访问受保护目录 ${segment}。`,
        `Access to the protected directory ${segment} is not allowed.`,
      )
    }
  }
  if (segments.length > WORKSPACE_LIMITS.maxPathDepth) {
    throw validationError(
      `路径深度超过 ${WORKSPACE_LIMITS.maxPathDepth} 层。`,
      `The path is deeper than ${WORKSPACE_LIMITS.maxPathDepth} levels.`,
      { field: 'path', maxDepth: WORKSPACE_LIMITS.maxPathDepth },
    )
  }
  return { path: segments.join('/'), segments }
}

function decodeUtf8Text(data: Buffer, relativePath: string): string {
  if (data.includes(0)) {
    throw unsupportedFile(
      'binary_file',
      relativePath,
      `文件 ${relativePath} 包含二进制内容，无法作为文本打开。`,
      `File ${relativePath} contains binary data and cannot be opened as text.`,
    )
  }
  const hasBom = data.length >= 3 && data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf
  const body = hasBom ? data.subarray(3) : data
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(body)
  } catch {
    throw unsupportedFile(
      'binary_file',
      relativePath,
      `文件 ${relativePath} 不是有效的 UTF-8 文本。`,
      `File ${relativePath} is not valid UTF-8 text.`,
    )
  }
  // Keep a BOM as U+FEFF so an unmodified save round-trips the exact bytes.
  return hasBom ? `\uFEFF${text}` : text
}

const projectIdSchema = z.string().trim().min(1).max(128)

const treeQuerySchema = z
  .object({
    projectId: projectIdSchema,
    path: z.string().max(WORKSPACE_LIMITS.maxPathLength).optional(),
  })
  .strict()

const fileQuerySchema = z
  .object({
    projectId: projectIdSchema,
    path: z.string().min(1).max(WORKSPACE_LIMITS.maxPathLength),
  })
  .strict()

const searchQuerySchema = z
  .object({
    projectId: projectIdSchema,
    q: z.string().trim().min(1).max(120),
    limit: z.coerce.number().int().min(1).max(WORKSPACE_LIMITS.maxSearchResults).optional(),
  })
  .strict()

const projectSearchQuerySchema = z
  .object({
    q: z.string().trim().min(1).max(120),
    limit: z.coerce.number().int().min(1).max(WORKSPACE_LIMITS.maxSearchResults).optional(),
  })
  .strict()

const saveFileSchema = z
  .object({
    projectId: projectIdSchema,
    path: z.string().min(1).max(WORKSPACE_LIMITS.maxPathLength),
    content: z.string(),
    expectedSha256: z
      .string()
      .trim()
      .regex(/^[0-9a-fA-F]{64}$/, 'expectedSha256 must be a 64-character hex SHA-256 digest.'),
  })
  .strict()

const sha256Schema = z
  .string()
  .trim()
  .regex(/^[0-9a-fA-F]{64}$/, 'expectedSha256 must be a 64-character hex SHA-256 digest.')

const createEntrySchema = z
  .object({
    projectId: projectIdSchema,
    path: z.string().min(1).max(WORKSPACE_LIMITS.maxPathLength),
    kind: z.enum(['file', 'directory']),
    content: z.string().optional(),
  })
  .strict()

const renameEntrySchema = z
  .object({
    projectId: projectIdSchema,
    path: z.string().min(1).max(WORKSPACE_LIMITS.maxPathLength),
    newPath: z.string().min(1).max(WORKSPACE_LIMITS.maxPathLength),
    expectedSha256: sha256Schema.optional(),
  })
  .strict()

const deleteEntrySchema = z
  .object({
    projectId: projectIdSchema,
    path: z.string().min(1).max(WORKSPACE_LIMITS.maxPathLength),
    expectedSha256: sha256Schema.optional(),
    recursive: z.boolean().optional(),
  })
  .strict()

export type SaveWorkspaceFileInput = z.infer<typeof saveFileSchema>
export type CreateWorkspaceEntryInput = z.infer<typeof createEntrySchema>
export type RenameWorkspaceEntryInput = z.infer<typeof renameEntrySchema>
export type DeleteWorkspaceEntryInput = z.infer<typeof deleteEntrySchema>

export class StudioWorkspaceService {
  private readonly locks: StudioLockService
  private readonly queues = new Map<string, Promise<void>>()

  constructor(private readonly db: RelayDatabase) {
    this.locks = new StudioLockService(db)
  }

  private findProject(projectId: string): ProjectRow {
    const project = this.db
      .prepare('SELECT id, code, name, path, branch, writer_lock FROM projects WHERE id = ?')
      .get(projectId) as unknown as ProjectRow | undefined
    if (!project) throw notFound('项目', projectId)
    return project
  }

  private requireProject(conversationId: string, projectId: string): ProjectRow {
    requireStudioConversationRow(this.db, conversationId)
    const project = this.findProject(projectId)
    const member = this.db
      .prepare(
        'SELECT 1 AS ok FROM work_conversation_members WHERE work_conversation_id = ? AND project_id = ?',
      )
      .get(conversationId, projectId) as { ok: number } | undefined
    if (!member) {
      throw new ApiError(
        422,
        'TARGET_SCOPE_MISMATCH',
        `项目 ${projectId} 不在会话 ${conversationId} 的范围内。`,
        `Project ${projectId} is outside conversation ${conversationId}.`,
        { conversationId, projectId },
      )
    }
    return project
  }

  private resolveRoot(project: ProjectRow): string {
    const raw = project.path?.trim()
    if (!raw) {
      throw new ApiError(
        404,
        'RESOURCE_NOT_FOUND',
        `项目 ${project.code} 未配置本地路径。`,
        `Project ${project.code} has no local path configured.`,
        { projectId: project.id },
      )
    }
    let stat: fs.Stats
    try {
      stat = fs.statSync(raw)
    } catch {
      throw new ApiError(
        404,
        'RESOURCE_NOT_FOUND',
        `项目工作树不存在：${raw}`,
        `The project working tree does not exist: ${raw}`,
        { projectId: project.id },
      )
    }
    if (!stat.isDirectory()) {
      throw new ApiError(
        403,
        'PATH_NOT_ALLOWED',
        `项目路径不是目录：${raw}`,
        `The project path is not a directory: ${raw}`,
        { projectId: project.id, reason: 'not_a_directory' },
      )
    }
    try {
      return fs.realpathSync.native(raw)
    } catch {
      throw new ApiError(
        403,
        'PATH_NOT_ALLOWED',
        `无法解析项目工作树：${raw}`,
        `Unable to resolve the project working tree: ${raw}`,
        { projectId: project.id, reason: 'unresolvable_root' },
      )
    }
  }

  private workspaceInfo(project: ProjectRow, rootReal: string): WorkspaceInfo {
    return {
      projectId: project.id,
      projectCode: project.code,
      projectName: project.name,
      branch: project.branch ?? '',
      rootLabel: path.basename(rootReal),
      rootKind: 'project_root',
    }
  }

  /**
   * Walk every segment with lstat so a symlink/junction cannot redirect a
   * lookup outside the canonical project root. The final realpath is also
   * required to remain inside that root.
   */
  private resolveNode(
    rootReal: string,
    relativePath: string,
    kind: 'file' | 'directory' | 'entry',
  ): ResolvedNode {
    const parsed = parseWorkspacePath(relativePath, { allowEmpty: kind === 'directory' })
    let current = rootReal
    let stat: fs.Stats | undefined
    for (let index = 0; index < parsed.segments.length; index += 1) {
      const segment = parsed.segments[index]!
      current = path.join(current, segment)
      let entryStat: fs.Stats
      try {
        entryStat = fs.lstatSync(current)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          throw new ApiError(
            404,
            'RESOURCE_NOT_FOUND',
            `文件或目录不存在：${parsed.path}`,
            `File or directory was not found: ${parsed.path}`,
            { path: parsed.path },
          )
        }
        throw forbiddenPath(
          'unreadable_path',
          parsed.path,
          `无法访问路径：${parsed.path}`,
          `Unable to access path: ${parsed.path}`,
        )
      }
      if (entryStat.isSymbolicLink()) {
        throw forbiddenPath(
          'symlink',
          parsed.path,
          `不允许通过符号链接或目录联接访问：${parsed.path}`,
          `Symlinks and directory junctions are not allowed: ${parsed.path}`,
        )
      }
      if (index < parsed.segments.length - 1 && !entryStat.isDirectory()) {
        throw new ApiError(
          404,
          'RESOURCE_NOT_FOUND',
          `目录不存在：${parsed.path}`,
          `Directory was not found: ${parsed.path}`,
          { path: parsed.path },
        )
      }
      stat = entryStat
    }
    if (!stat) {
      stat = fs.lstatSync(rootReal)
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw forbiddenPath(
          'not_a_directory',
          '',
          '项目工作树根目录无效。',
          'The project working tree root is not a valid directory.',
        )
      }
    }
    if (kind === 'file' && !stat.isFile()) {
      throw validationError(
        `不是普通文件：${parsed.path}`,
        `Not a regular file: ${parsed.path}`,
        { path: parsed.path },
      )
    }
    if (kind === 'directory' && !stat.isDirectory()) {
      throw validationError(
        `不是目录：${parsed.path}`,
        `Not a directory: ${parsed.path}`,
        { path: parsed.path },
      )
    }
    if (kind === 'entry' && !stat.isFile() && !stat.isDirectory()) {
      throw validationError(
        `不是普通文件或目录：${parsed.path}`,
        `Not a regular file or directory: ${parsed.path}`,
        { path: parsed.path },
      )
    }
    let realPath: string
    try {
      realPath = fs.realpathSync.native(current)
    } catch {
      throw forbiddenPath(
        'unresolvable_path',
        parsed.path,
        `无法解析路径：${parsed.path}`,
        `Unable to resolve path: ${parsed.path}`,
      )
    }
    const relativeReal = path.relative(rootReal, realPath)
    if (relativeReal.startsWith('..') || path.isAbsolute(relativeReal)) {
      throw forbiddenPath(
        'outside_workspace',
        parsed.path,
        '路径越出项目工作树范围。',
        'The path escapes the project working tree.',
      )
    }
    return {
      fullPath: current,
      realPath,
      stat,
      path: parsed.path,
      segments: parsed.segments,
    }
  }

  private readBounded(node: ResolvedNode): Buffer {
    if (node.stat.size > WORKSPACE_LIMITS.maxFileBytes) {
      throw fileTooLarge(node.path, node.stat.size)
    }
    let data: Buffer
    try {
      data = fs.readFileSync(node.fullPath)
    } catch {
      throw new ApiError(
        404,
        'RESOURCE_NOT_FOUND',
        `无法读取文件：${node.path}`,
        `Unable to read file: ${node.path}`,
        { path: node.path },
      )
    }
    if (data.length > WORKSPACE_LIMITS.maxFileBytes) {
      throw fileTooLarge(node.path, data.length)
    }
    return data
  }

  private assertEditablePath(relativePath: string): void {
    if (!isSupportedEditorFile(relativePath)) {
      throw unsupportedFile(
        'extension_not_allowed',
        relativePath,
        `文件 ${relativePath} 不在允许编辑的文本/代码文件类型列表中。`,
        `File ${relativePath} is not in the allowed text/code file types.`,
      )
    }
  }

  listTree(conversationId: string, projectId: string, rawPath = '') {
    const project = this.requireProject(conversationId, projectId)
    const rootReal = this.resolveRoot(project)
    const node = this.resolveNode(rootReal, rawPath, 'directory')
    let dirents: fs.Dirent[]
    try {
      dirents = fs.readdirSync(node.fullPath, { withFileTypes: true })
    } catch {
      throw forbiddenPath(
        'unreadable_directory',
        node.path,
        `无法读取目录：${node.path || '.'}`,
        `Unable to read directory: ${node.path || '.'}`,
      )
    }
    const entries: WorkspaceEntry[] = []
    for (const dirent of dirents) {
      const name = dirent.name
      const lowerName = name.toLowerCase()
      if (dirent.isSymbolicLink()) continue
      if (dirent.isDirectory() && PROTECTED_DIRS.has(lowerName)) continue
      if (dirent.isFile() && isSensitiveBasename(lowerName)) continue
      const childFull = path.join(node.fullPath, name)
      let entryStat: fs.Stats
      try {
        // lstat also filters Windows junctions/reparse points that may not be
        // flagged by every Dirent implementation.
        entryStat = fs.lstatSync(childFull)
      } catch {
        continue
      }
      if (entryStat.isSymbolicLink()) continue
      const childPath = node.path ? `${node.path}/${name}` : name
      if (entryStat.isDirectory()) {
        entries.push({ name, path: childPath, kind: 'directory' })
      } else if (entryStat.isFile()) {
        entries.push({
          name,
          path: childPath,
          kind: 'file',
          size: entryStat.size,
          supported: isSupportedEditorFile(childPath),
        })
      }
    }
    entries.sort((left, right) => {
      if (left.kind !== right.kind) return left.kind === 'directory' ? -1 : 1
      return left.name.localeCompare(right.name, undefined, { numeric: true, sensitivity: 'base' })
    })
    const truncated = entries.length > WORKSPACE_LIMITS.maxTreeEntries
    return {
      workspace: this.workspaceInfo(project, rootReal),
      path: node.path,
      entries: truncated ? entries.slice(0, WORKSPACE_LIMITS.maxTreeEntries) : entries,
      truncated,
    }
  }

  readFile(conversationId: string, projectId: string, rawPath: string) {
    const project = this.requireProject(conversationId, projectId)
    const rootReal = this.resolveRoot(project)
    const parsed = parseWorkspacePath(rawPath)
    const node = this.resolveNode(rootReal, parsed.path, 'file')
    this.assertEditablePath(parsed.path)
    const data = this.readBounded(node)
    const content = decodeUtf8Text(data, parsed.path)
    const crlf = (content.match(/\r\n/g) ?? []).length
    const lf = (content.match(/(?<!\r)\n/g) ?? []).length
    return {
      workspace: this.workspaceInfo(project, rootReal),
      path: node.path,
      content,
      encoding: 'utf8' as const,
      eol: crlf > lf ? ('crlf' as const) : ('lf' as const),
      sha256: sha256(data),
      size: data.length,
      bytes: data.length,
      modifiedAt: node.stat.mtime.toISOString(),
    }
  }

  private scanWorkspaceMatches(
    project: ProjectRow,
    rootReal: string,
    query: string,
    rawLimit: number | undefined,
    options: { includeDirectories: boolean; defaultLimit: number },
  ) {
    const needle = query.trim().toLowerCase()
    if (!needle) {
      throw validationError('搜索关键词不能为空。', 'The search query must not be empty.', { field: 'q' })
    }
    const limit = rawLimit ?? options.defaultLimit
    interface Match {
      path: string
      name: string
      kind: 'file' | 'directory'
      size: number
      rank: number
    }
    const rankOf = (baseLower: string): number =>
      baseLower === needle ? 0 : baseLower.startsWith(needle) ? 1 : baseLower.includes(needle) ? 2 : 3
    const matches: Match[] = []
    let scanned = 0
    let truncated = false
    const stack: Array<{ dir: string; rel: string; depth: number }> = [
      { dir: rootReal, rel: '', depth: 0 },
    ]
    while (stack.length > 0) {
      const current = stack.pop()!
      let dirents: fs.Dirent[]
      try {
        dirents = fs.readdirSync(current.dir, { withFileTypes: true })
      } catch {
        continue
      }
      dirents.sort((left, right) =>
        left.name.localeCompare(right.name, undefined, { numeric: true, sensitivity: 'base' }),
      )
      const childDirs: Array<{ dir: string; rel: string; depth: number }> = []
      for (const dirent of dirents) {
        if (scanned >= WORKSPACE_LIMITS.maxSearchEntries) {
          truncated = true
          break
        }
        scanned += 1
        const name = dirent.name
        const lowerName = name.toLowerCase()
        if (dirent.isSymbolicLink()) continue
        if (PROTECTED_DIRS.has(lowerName) || SEARCH_SKIP_DIRS.has(lowerName)) continue
        const childRel = current.rel ? `${current.rel}/${name}` : name
        if (dirent.isDirectory()) {
          const childFull = path.join(current.dir, name)
          let dirStat: fs.Stats
          try {
            // lstat also filters Windows junctions/reparse points.
            dirStat = fs.lstatSync(childFull)
          } catch {
            continue
          }
          if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue
          if (options.includeDirectories && childRel.toLowerCase().includes(needle)) {
            matches.push({
              path: childRel,
              name,
              kind: 'directory',
              size: 0,
              rank: rankOf(lowerName),
            })
          }
          if (current.depth + 1 <= WORKSPACE_LIMITS.maxSearchDepth) {
            childDirs.push({ dir: childFull, rel: childRel, depth: current.depth + 1 })
          } else {
            truncated = true
          }
          continue
        }
        if (!dirent.isFile() || !isSupportedEditorFile(childRel)) continue
        if (!childRel.toLowerCase().includes(needle)) continue
        let size = 0
        try {
          const entryStat = fs.lstatSync(path.join(current.dir, name))
          if (entryStat.isSymbolicLink() || !entryStat.isFile()) continue
          size = entryStat.size
        } catch {
          continue
        }
        matches.push({
          path: childRel,
          name,
          kind: 'file',
          size,
          rank: rankOf(lowerName),
        })
      }
      for (let index = childDirs.length - 1; index >= 0; index -= 1) {
        stack.push(childDirs[index]!)
      }
    }
    matches.sort(
      (left, right) =>
        left.rank - right.rank ||
        left.path.length - right.path.length ||
        left.path.localeCompare(right.path),
    )
    return {
      workspace: this.workspaceInfo(project, rootReal),
      query,
      matches: matches.slice(0, limit),
      total: matches.length,
      truncated: truncated || matches.length > limit,
      scanned,
    }
  }

  searchFiles(conversationId: string, projectId: string, query: string, rawLimit?: number) {
    const project = this.requireProject(conversationId, projectId)
    const rootReal = this.resolveRoot(project)
    const result = this.scanWorkspaceMatches(project, rootReal, query, rawLimit, {
      includeDirectories: false,
      defaultLimit: 30,
    })
    return {
      workspace: result.workspace,
      query: result.query,
      items: result.matches.map(({ path: itemPath, name, size }) => ({
        path: itemPath,
        name,
        size,
      })),
      truncated: result.truncated,
      scanned: result.scanned,
    }
  }

  /**
   * Project-level search used by the Composer `@` menu before a conversation
   * exists. It reuses the same safety scanner (skipped directories, sensitive
   * names, symlink/junction refusal) and additionally returns matching
   * directories alongside supported text/code files.
   */
  searchProjectFiles(projectId: string, query: string, rawLimit?: number) {
    const project = this.findProject(projectId)
    const rootReal = this.resolveRoot(project)
    const result = this.scanWorkspaceMatches(project, rootReal, query, rawLimit, {
      includeDirectories: true,
      defaultLimit: 12,
    })
    return {
      workspace: result.workspace,
      query: result.query,
      items: result.matches.map(({ path: itemPath, name, kind, size }) => ({
        path: itemPath,
        name,
        kind,
        ...(kind === 'file' ? { size } : {}),
      })),
      truncated: result.truncated,
      scanned: result.scanned,
    }
  }

  private async serializePerProject<T>(projectId: string, task: () => T | Promise<T>): Promise<T> {
    const previous = this.queues.get(projectId) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = previous.catch(() => undefined).then(() => gate)
    this.queues.set(projectId, tail)
    await previous.catch(() => undefined)
    try {
      return await task()
    } finally {
      release()
      if (this.queues.get(projectId) === tail) this.queues.delete(projectId)
    }
  }

  private conflictError(
    relativePath: string,
    expectedSha256: string,
    actualSha256: string | null,
    reason: 'sha256_mismatch' | 'target_changed',
  ): ApiError {
    return new ApiError(
      409,
      'VERSION_CONFLICT',
      reason === 'target_changed'
        ? `文件 ${relativePath} 在保存过程中发生变化，已取消写入，请重新加载后再保存。`
        : `文件 ${relativePath} 已被其他操作修改（期望 ${expectedSha256.slice(0, 12)}…，实际 ${actualSha256?.slice(0, 12) ?? '不存在'}…）。请重新加载后再保存。`,
      reason === 'target_changed'
        ? `File ${relativePath} changed during save; reload before saving again.`
        : `File ${relativePath} was modified elsewhere; reload before saving again.`,
      {
        reason,
        path: relativePath,
        expectedSha256,
        actualSha256,
      },
    )
  }

  private atomicWrite(
    rootReal: string,
    node: ResolvedNode,
    data: Buffer,
    expectedCurrentSha256: string,
    originalStat: fs.Stats,
  ): void {
    const directory = path.dirname(node.fullPath)
    const temporaryPath = path.join(
      directory,
      `.${path.basename(node.fullPath)}.relay-save-${process.pid}-${randomBytes(6).toString('hex')}.tmp`,
    )
    let fd: number | undefined
    try {
      fd = fs.openSync(temporaryPath, 'wx', 0o600)
      fs.writeFileSync(fd, data)
      fs.fsyncSync(fd)
      fs.closeSync(fd)
      fd = undefined
      const mode = originalStat.mode & 0o777
      if (mode) {
        try {
          fs.chmodSync(temporaryPath, mode)
        } catch {
          // chmod is best-effort on platforms that do not expose POSIX modes.
        }
      }
      // Re-check immediately before replacing the target so a swapped symlink
      // or an out-of-band edit cannot be overwritten silently.
      let latestStat: fs.Stats
      try {
        latestStat = fs.lstatSync(node.fullPath)
      } catch {
        throw this.conflictError(node.path, expectedCurrentSha256, null, 'target_changed')
      }
      if (latestStat.isSymbolicLink() || !latestStat.isFile()) {
        throw forbiddenPath(
          'symlink',
          node.path,
          `保存前目标不再是普通文件：${node.path}`,
          `The save target is no longer a regular file: ${node.path}`,
        )
      }
      if (latestStat.dev !== originalStat.dev || latestStat.ino !== originalStat.ino) {
        throw this.conflictError(node.path, expectedCurrentSha256, null, 'target_changed')
      }
      const latestReal = fs.realpathSync.native(node.fullPath)
      const relativeReal = path.relative(rootReal, latestReal)
      if (relativeReal.startsWith('..') || path.isAbsolute(relativeReal)) {
        throw forbiddenPath(
          'outside_workspace',
          node.path,
          '路径越出项目工作树范围。',
          'The path escapes the project working tree.',
        )
      }
      let latestData: Buffer
      try {
        latestData = fs.readFileSync(node.fullPath)
      } catch {
        throw this.conflictError(node.path, expectedCurrentSha256, null, 'target_changed')
      }
      if (latestData.length > WORKSPACE_LIMITS.maxFileBytes) {
        throw fileTooLarge(node.path, latestData.length)
      }
      const latestSha = sha256(latestData)
      if (latestSha !== expectedCurrentSha256) {
        throw this.conflictError(node.path, expectedCurrentSha256, latestSha, 'sha256_mismatch')
      }
      fs.renameSync(temporaryPath, node.fullPath)
    } catch (error) {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd)
        } catch {
          // ignore close failure while unwinding
        }
      }
      try {
        if (fs.existsSync(temporaryPath)) fs.unlinkSync(temporaryPath)
      } catch {
        // best-effort temp cleanup
      }
      throw error
    }
  }

  private async withWritableWorkspace<T>(
    conversationId: string,
    projectId: string,
    task: (project: ProjectRow, rootReal: string) => T | Promise<T>,
  ): Promise<T> {
    const conversation = requireStudioConversationRow(this.db, conversationId)
    if (conversation.state !== 'active' && conversation.state !== 'paused') {
      throw new ApiError(
        409,
        'CONVERSATION_READ_ONLY',
        `会话 ${conversationId} 当前状态为 ${conversation.state}，只读时不能修改工作树文件。`,
        `Conversation ${conversationId} is ${conversation.state} and cannot modify workspace entries.`,
        { conversationId, state: conversation.state },
      )
    }
    const project = this.requireProject(conversationId, projectId)
    const rootReal = this.resolveRoot(project)
    return this.serializePerProject(project.id, async () => {
      const holderId = `editor-${randomUUID()}`
      let locked = false
      try {
        this.locks.acquire({
          projectId: project.id,
          conversationId,
          holderKind: 'editor',
          holderId,
          leaseMs: 15_000,
        })
        locked = true
        return await task(project, rootReal)
      } finally {
        if (locked) {
          try {
            this.locks.release(project.id, holderId)
          } catch {
            // lease expiry will clean the row up; never mask the operation result
          }
        }
      }
    })
  }

  private entryConflict(
    relativePath: string,
    reason: 'target_exists' | 'directory_not_empty' | 'target_changed',
    message: string,
    messageEn: string,
    extra: Record<string, unknown> = {},
  ): ApiError {
    return new ApiError(409, 'VERSION_CONFLICT', message, messageEn, {
      reason,
      path: relativePath,
      ...extra,
    })
  }

  private assertNonSensitiveEntryPath(relativePath: string, segments: string[]): void {
    for (const segment of segments) {
      const lower = segment.toLowerCase()
      if (PROTECTED_DIRS.has(lower) || isSensitiveBasename(lower)) {
        throw forbiddenPath(
          'protected_path',
          relativePath,
          `不允许操作受保护或敏感的文件/目录：${relativePath}`,
          `Protected or sensitive entries cannot be modified: ${relativePath}`,
        )
      }
    }
  }

  private encodeWorkspaceText(relativePath: string, content: string): Buffer {
    if (content.includes('\0')) {
      throw unsupportedFile(
        'binary_file',
        relativePath,
        '文件内容包含 NUL 字节，编辑器只接受文本文件。',
        'The content contains a NUL byte; only text files are accepted.',
      )
    }
    const data = Buffer.from(content, 'utf8')
    if (data.length > WORKSPACE_LIMITS.maxFileBytes) {
      throw fileTooLarge(relativePath, data.length)
    }
    return data
  }

  private assertDestinationAbsent(rootReal: string, parsed: { path: string; segments: string[] }): string {
    const fullPath = path.join(rootReal, ...parsed.segments)
    let existing: fs.Stats | null = null
    try {
      existing = fs.lstatSync(fullPath)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw forbiddenPath(
          'unreadable_path',
          parsed.path,
          `无法访问目标路径：${parsed.path}`,
          `Unable to access the target path: ${parsed.path}`,
        )
      }
    }
    if (existing) {
      if (existing.isSymbolicLink()) {
        throw forbiddenPath(
          'symlink',
          parsed.path,
          `目标路径是符号链接或目录联接：${parsed.path}`,
          `The target path is a symlink or junction: ${parsed.path}`,
        )
      }
      throw this.entryConflict(
        parsed.path,
        'target_exists',
        `目标 ${parsed.path} 已存在，未执行写入。`,
        `The target ${parsed.path} already exists; nothing was written.`,
      )
    }
    return fullPath
  }

  private assertCurrentFileHash(
    node: ResolvedNode,
    expectedSha256: string | undefined,
    requireExpected: boolean,
  ): string | null {
    if (requireExpected && !expectedSha256) {
      throw validationError(
        `修改文件 ${node.path} 需要提供当前文件的 expectedSha256。`,
        `The current expectedSha256 is required to modify file ${node.path}.`,
        { field: 'expectedSha256', path: node.path },
      )
    }
    if (!expectedSha256) return null
    const currentData = this.readBounded(node)
    const actualSha = sha256(currentData)
    if (actualSha !== expectedSha256.toLowerCase()) {
      throw this.conflictError(node.path, expectedSha256.toLowerCase(), actualSha, 'sha256_mismatch')
    }
    return actualSha
  }

  private verifyFileStillSame(node: ResolvedNode): void {
    let latest: fs.Stats
    try {
      latest = fs.lstatSync(node.fullPath)
    } catch {
      throw this.entryConflict(
        node.path,
        'target_changed',
        `文件 ${node.path} 在操作过程中发生变化，请刷新后重试。`,
        `File ${node.path} changed during the operation; refresh and retry.`,
      )
    }
    if (
      latest.isSymbolicLink() ||
      !latest.isFile() ||
      latest.dev !== node.stat.dev ||
      latest.ino !== node.stat.ino
    ) {
      throw this.entryConflict(
        node.path,
        'target_changed',
        `文件 ${node.path} 在操作过程中发生变化，请刷新后重试。`,
        `File ${node.path} changed during the operation; refresh and retry.`,
      )
    }
  }

  private tempSiblingPath(fullPath: string, tag: string): string {
    const directory = path.dirname(fullPath)
    const base = path.basename(fullPath)
    return path.join(directory, `.${base}.relay-${tag}-${process.pid}-${randomBytes(6).toString('hex')}.tmp`)
  }

  private inspectDirectoryForRemoval(rootReal: string, node: ResolvedNode): { files: number; directories: number } {
    let files = 0
    let directories = 0
    const stack = [node.fullPath]
    while (stack.length > 0) {
      const dir = stack.pop()!
      let dirents: fs.Dirent[]
      try {
        dirents = fs.readdirSync(dir, { withFileTypes: true })
      } catch {
        throw forbiddenPath(
          'unreadable_directory',
          node.path,
          `无法读取目录：${node.path}`,
          `Unable to read directory: ${node.path}`,
        )
      }
      for (const dirent of dirents) {
        const childFull = path.join(dir, dirent.name)
        let childStat: fs.Stats
        try {
          childStat = fs.lstatSync(childFull)
        } catch {
          throw forbiddenPath(
            'unreadable_path',
            node.path,
            `无法访问目录内容：${node.path}`,
            `Unable to inspect directory contents: ${node.path}`,
          )
        }
        const lower = dirent.name.toLowerCase()
        if (childStat.isSymbolicLink() || dirent.isSymbolicLink()) {
          throw forbiddenPath(
            'symlink',
            node.path,
            `目录 ${node.path} 内含符号链接或目录联接，拒绝递归删除。`,
            `Directory ${node.path} contains a symlink or junction; recursive deletion was refused.`,
          )
        }
        if (PROTECTED_DIRS.has(lower) || isSensitiveBasename(lower)) {
          throw forbiddenPath(
            'protected_path',
            node.path,
            `目录 ${node.path} 内含受保护或敏感条目 ${dirent.name}，拒绝递归删除。`,
            `Directory ${node.path} contains protected or sensitive entry ${dirent.name}; recursive deletion was refused.`,
          )
        }
        const relativeChild = path.relative(rootReal, childFull)
        if (relativeChild.startsWith('..') || path.isAbsolute(relativeChild)) {
          throw forbiddenPath(
            'outside_workspace',
            node.path,
            '目录内容越出项目工作树范围。',
            'The directory contents escape the project working tree.',
          )
        }
        if (childStat.isDirectory()) {
          directories += 1
          stack.push(childFull)
        } else if (childStat.isFile()) {
          files += 1
        } else {
          throw validationError(
            `目录 ${node.path} 内含不支持删除的特殊条目。`,
            `Directory ${node.path} contains a special entry that cannot be deleted.`,
            { path: node.path },
          )
        }
      }
    }
    return { files, directories }
  }

  async createEntry(conversationId: string, input: CreateWorkspaceEntryInput) {
    const parsed = parseWorkspacePath(input.path)
    this.assertNonSensitiveEntryPath(parsed.path, parsed.segments)
    if (input.kind === 'file') this.assertEditablePath(parsed.path)
    if (input.kind === 'directory' && input.content !== undefined && input.content !== '') {
      throw validationError(
        '创建文件夹时不能附带文件内容。',
        'A directory cannot be created with file content.',
        { field: 'content' },
      )
    }
    const fileData =
      input.kind === 'file' ? this.encodeWorkspaceText(parsed.path, input.content ?? '') : null

    return this.withWritableWorkspace(conversationId, input.projectId, (project, rootReal) => {
      const parentSegments = parsed.segments.slice(0, -1)
      const parentPath = parentSegments.join('/')
      const parentNode = this.resolveNode(rootReal, parentPath, 'directory')
      const targetFullPath = this.assertDestinationAbsent(rootReal, parsed)
      if (parentNode.fullPath !== path.dirname(targetFullPath)) {
        throw forbiddenPath(
          'outside_workspace',
          parsed.path,
          '目标路径越出项目工作树范围。',
          'The target path escapes the project working tree.',
        )
      }
      const createdAt = nowIso()
      if (input.kind === 'directory') {
        try {
          fs.mkdirSync(targetFullPath)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
            throw this.entryConflict(
              parsed.path,
              'target_exists',
              `目标 ${parsed.path} 已存在，未创建文件夹。`,
              `The target ${parsed.path} already exists; the directory was not created.`,
            )
          }
          throw error
        }
        return {
          workspace: this.workspaceInfo(project, rootReal),
          path: parsed.path,
          kind: 'directory' as const,
          size: 0,
          sha256: null as string | null,
          createdAt,
        }
      }
      const data = fileData ?? Buffer.alloc(0)
      let fd: number | undefined
      let created = false
      try {
        fd = fs.openSync(targetFullPath, 'wx', 0o666)
        created = true
        if (data.length > 0) fs.writeFileSync(fd, data)
        fs.fsyncSync(fd)
        fs.closeSync(fd)
        fd = undefined
      } catch (error) {
        if (fd !== undefined) {
          try {
            fs.closeSync(fd)
          } catch {
            // ignore close failure while unwinding
          }
        }
        if (created) {
          try {
            fs.unlinkSync(targetFullPath)
          } catch {
            // best-effort rollback of the partially created file
          }
        }
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          throw this.entryConflict(
            parsed.path,
            'target_exists',
            `目标 ${parsed.path} 已存在，未创建文件。`,
            `The target ${parsed.path} already exists; the file was not created.`,
          )
        }
        throw error
      }
      return {
        workspace: this.workspaceInfo(project, rootReal),
        path: parsed.path,
        kind: 'file' as const,
        size: data.length,
        sha256: sha256(data),
        createdAt,
      }
    })
  }

  async renameEntry(conversationId: string, input: RenameWorkspaceEntryInput) {
    const parsedSource = parseWorkspacePath(input.path)
    const parsedTarget = parseWorkspacePath(input.newPath)
    if (parsedSource.path === parsedTarget.path) {
      throw validationError(
        '新路径不能与原路径相同。',
        'The new path must differ from the current path.',
        { field: 'newPath' },
      )
    }
    this.assertNonSensitiveEntryPath(parsedSource.path, parsedSource.segments)
    this.assertNonSensitiveEntryPath(parsedTarget.path, parsedTarget.segments)
    const expectedSha256 = input.expectedSha256?.toLowerCase()

    return this.withWritableWorkspace(conversationId, input.projectId, (project, rootReal) => {
      const source = this.resolveNode(rootReal, parsedSource.path, 'entry')
      const sourceIsDirectory = source.stat.isDirectory()
      if (sourceIsDirectory) {
        if (parsedTarget.path === source.path || parsedTarget.path.startsWith(`${source.path}/`)) {
          throw validationError(
            '不能把文件夹移动到自身或其子目录中。',
            'A directory cannot be moved into itself or one of its descendants.',
            { field: 'newPath' },
          )
        }
      } else {
        this.assertEditablePath(parsedTarget.path)
      }
      const sourceSha = sourceIsDirectory
        ? null
        : this.assertCurrentFileHash(source, expectedSha256, false)
      if (!sourceIsDirectory) this.verifyFileStillSame(source)

      const targetParentSegments = parsedTarget.segments.slice(0, -1)
      const targetParentPath = targetParentSegments.join('/')
      this.resolveNode(rootReal, targetParentPath, 'directory')
      const targetFullPath = this.assertDestinationAbsent(rootReal, parsedTarget)
      if (path.dirname(targetFullPath) !== path.join(rootReal, ...targetParentSegments)) {
        throw forbiddenPath(
          'outside_workspace',
          parsedTarget.path,
          '目标路径越出项目工作树范围。',
          'The target path escapes the project working tree.',
        )
      }
      try {
        fs.renameSync(source.fullPath, targetFullPath)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'EEXIST' || code === 'ENOTEMPTY' || code === 'EPERM') {
          const stillAtSource = fs.existsSync(source.fullPath)
          const targetNowExists = fs.existsSync(targetFullPath)
          if (stillAtSource && targetNowExists) {
            throw this.entryConflict(
              parsedTarget.path,
              'target_exists',
              `目标 ${parsedTarget.path} 已存在，未执行重命名。`,
              `The target ${parsedTarget.path} already exists; the rename was cancelled.`,
            )
          }
        }
        throw error
      }
      return {
        workspace: this.workspaceInfo(project, rootReal),
        path: parsedTarget.path,
        previousPath: source.path,
        kind: sourceIsDirectory ? ('directory' as const) : ('file' as const),
        size: source.stat.size,
        sha256: sourceSha,
        renamedAt: nowIso(),
      }
    })
  }

  async deleteEntry(conversationId: string, input: DeleteWorkspaceEntryInput) {
    const parsed = parseWorkspacePath(input.path)
    this.assertNonSensitiveEntryPath(parsed.path, parsed.segments)
    const expectedSha256 = input.expectedSha256?.toLowerCase()

    return this.withWritableWorkspace(conversationId, input.projectId, (project, rootReal) => {
      const node = this.resolveNode(rootReal, parsed.path, 'entry')
      const isDirectory = node.stat.isDirectory()
      const deletedAt = nowIso()
      if (!isDirectory) {
        const fileSha = this.assertCurrentFileHash(node, expectedSha256, false)
        this.verifyFileStillSame(node)
        const tombstone = this.tempSiblingPath(node.fullPath, 'delete')
        fs.renameSync(node.fullPath, tombstone)
        try {
          fs.unlinkSync(tombstone)
        } catch (error) {
          try {
            if (fs.existsSync(tombstone) && !fs.existsSync(node.fullPath)) {
              fs.renameSync(tombstone, node.fullPath)
            }
          } catch {
            // best-effort rollback; surface the original unlink failure
          }
          throw error
        }
        return {
          workspace: this.workspaceInfo(project, rootReal),
          path: node.path,
          kind: 'file' as const,
          deleted: true as const,
          deletedFiles: 1,
          deletedDirectories: 0,
          sha256: fileSha,
          deletedAt,
        }
      }
      const counts = this.inspectDirectoryForRemoval(rootReal, node)
      const entryCount = counts.files + counts.directories
      if (entryCount > 0 && input.recursive !== true) {
        throw this.entryConflict(
          node.path,
          'directory_not_empty',
          `目录 ${node.path} 非空（${counts.files} 个文件、${counts.directories} 个子目录），需显式选择递归删除。`,
          `Directory ${node.path} is not empty (${counts.files} files, ${counts.directories} subdirectories); recursive deletion must be requested explicitly.`,
          { fileCount: counts.files, directoryCount: counts.directories },
        )
      }
      const tombstone = this.tempSiblingPath(node.fullPath, 'delete')
      fs.renameSync(node.fullPath, tombstone)
      try {
        fs.rmSync(tombstone, { recursive: true, force: false })
      } catch (error) {
        try {
          if (fs.existsSync(tombstone) && !fs.existsSync(node.fullPath)) {
            fs.renameSync(tombstone, node.fullPath)
          }
        } catch {
          // best-effort rollback; surface the original removal failure
        }
        throw error
      }
      return {
        workspace: this.workspaceInfo(project, rootReal),
        path: node.path,
        kind: 'directory' as const,
        deleted: true as const,
        deletedFiles: counts.files,
        deletedDirectories: counts.directories + 1,
        sha256: null as string | null,
        deletedAt,
      }
    })
  }

  async saveFile(conversationId: string, input: SaveWorkspaceFileInput) {
    const conversation = requireStudioConversationRow(this.db, conversationId)
    if (conversation.state !== 'active' && conversation.state !== 'paused') {
      throw new ApiError(
        409,
        'CONVERSATION_READ_ONLY',
        `会话 ${conversationId} 当前状态为 ${conversation.state}，只读时不能保存文件。`,
        `Conversation ${conversationId} is ${conversation.state} and cannot save files.`,
        { conversationId, state: conversation.state },
      )
    }
    const project = this.requireProject(conversationId, input.projectId)
    const parsed = parseWorkspacePath(input.path)
    this.assertEditablePath(parsed.path)
    if (input.content.includes('\0')) {
      throw unsupportedFile(
        'binary_file',
        parsed.path,
        '保存内容包含 NUL 字节，编辑器只接受文本文件。',
        'The saved content contains a NUL byte; only text files are accepted.',
      )
    }
    const data = Buffer.from(input.content, 'utf8')
    if (data.length > WORKSPACE_LIMITS.maxFileBytes) {
      throw fileTooLarge(parsed.path, data.length)
    }
    const expectedSha256 = input.expectedSha256.toLowerCase()
    const rootReal = this.resolveRoot(project)

    return this.serializePerProject(project.id, () => {
      const holderId = `editor-${randomUUID()}`
      let locked = false
      try {
        // Shared project write lock: conflicts with active agent/run/Git
        // writers and other conversations editing the same project.
        this.locks.acquire({
          projectId: project.id,
          conversationId,
          holderKind: 'editor',
          holderId,
          leaseMs: 15_000,
        })
        locked = true
        const node = this.resolveNode(rootReal, parsed.path, 'file')
        const currentData = this.readBounded(node)
        const currentSha = sha256(currentData)
        if (currentSha !== expectedSha256) {
          throw this.conflictError(node.path, expectedSha256, currentSha, 'sha256_mismatch')
        }
        this.atomicWrite(rootReal, node, data, expectedSha256, node.stat)
        const savedAt = nowIso()
        const savedSha = sha256(data)
        return {
          workspace: this.workspaceInfo(project, rootReal),
          path: node.path,
          encoding: 'utf8' as const,
          sha256: savedSha,
          size: data.length,
          bytes: data.length,
          modifiedAt: savedAt,
          savedAt,
        }
      } finally {
        if (locked) {
          try {
            this.locks.release(project.id, holderId)
          } catch {
            // lease expiry will clean the row up; never mask the save result
          }
        }
      }
    })
  }
}

export function registerStudioWorkspaceRoutes(
  app: FastifyInstance,
  services: RelayServices,
  prefix: string,
): void {
  const workspace = new StudioWorkspaceService(services.db)
  const db = services.db

  app.get(`${prefix}/studio/conversations/:id/workspace/tree`, async (request, reply) => {
    const { id } = request.params as { id: string }
    const query = parseWith(treeQuerySchema, request.query)
    reply.header('Cache-Control', 'no-store')
    return ok(workspace.listTree(id, query.projectId, query.path ?? ''))
  })

  app.get(`${prefix}/studio/conversations/:id/workspace/file`, async (request, reply) => {
    const { id } = request.params as { id: string }
    const query = parseWith(fileQuerySchema, request.query)
    reply.header('Cache-Control', 'no-store')
    return ok(workspace.readFile(id, query.projectId, query.path))
  })

  app.get(`${prefix}/studio/conversations/:id/workspace/search`, async (request, reply) => {
    const { id } = request.params as { id: string }
    const query = parseWith(searchQuerySchema, request.query)
    reply.header('Cache-Control', 'no-store')
    return ok(workspace.searchFiles(id, query.projectId, query.q, query.limit))
  })

  // No-conversation project search for the new-session Composer `@` menu. It
  // is read-only, bounded by the same safe scanner, and never lists protected
  // or sensitive entries.
  app.get(`${prefix}/studio/projects/:projectId/workspace/search`, async (request, reply) => {
    const { projectId } = request.params as { projectId: string }
    const query = parseWith(projectSearchQuerySchema, request.query)
    reply.header('Cache-Control', 'no-store')
    return ok(workspace.searchProjectFiles(projectId, query.q, query.limit))
  })

  app.put(`${prefix}/studio/conversations/:id/workspace/file`, async (request, reply) => {
    const { id } = request.params as { id: string }
    reply.header('Cache-Control', 'no-store')
    return withStudioIdempotency(request, reply, db, 200, () => {
      const body = parseWith(saveFileSchema, request.body)
      return workspace.saveFile(id, body)
    })
  })

  app.post(`${prefix}/studio/conversations/:id/workspace/entries`, async (request, reply) => {
    const { id } = request.params as { id: string }
    reply.header('Cache-Control', 'no-store')
    return withStudioIdempotency(request, reply, db, 201, () => {
      const body = parseWith(createEntrySchema, request.body)
      return workspace.createEntry(id, body)
    })
  })

  app.patch(`${prefix}/studio/conversations/:id/workspace/entries`, async (request, reply) => {
    const { id } = request.params as { id: string }
    reply.header('Cache-Control', 'no-store')
    return withStudioIdempotency(request, reply, db, 200, () => {
      const body = parseWith(renameEntrySchema, request.body)
      return workspace.renameEntry(id, body)
    })
  })

  app.delete(`${prefix}/studio/conversations/:id/workspace/entries`, async (request, reply) => {
    const { id } = request.params as { id: string }
    reply.header('Cache-Control', 'no-store')
    return withStudioIdempotency(request, reply, db, 200, () => {
      const body = parseWith(deleteEntrySchema, request.body)
      return workspace.deleteEntry(id, body)
    })
  })
}
