/**
 * Matrix Studio external LSP bridge runtime.
 *
 * Spawns real, locally installed language servers (bare command + args,
 * shell: false, sanitized env, cwd = project root) and speaks JSON-RPC 2.0
 * over stdio using Content-Length framing. No results are ever synthesized:
 * when a server is missing, the caller receives LSP_UNAVAILABLE with a reason.
 *
 * Sessions are scoped per conversation + project + server language, bounded
 * by maxSessions and idleTtlMs, and always terminated as a process tree.
 */
import crossSpawn from 'cross-spawn'
import type { ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { RelayDatabase } from '../db.js'
import { ApiError, type ErrorCode } from '../errors.js'
import { sanitizeChildProcessEnv, terminateProcessTree } from '../process.js'
import { requireStudioConversationRow } from './http.js'

export const STUDIO_LSP_LIMITS = {
  maxContentBytes: 512 * 1024,
  maxDiagnostics: 200,
  maxDiagnosticMessageLength: 2_000,
  maxCompletionItems: 100,
  maxHoverChars: 8_000,
  maxDefinitionLocations: 50,
  maxFrameBytes: 4 * 1024 * 1024,
  maxHeaderBytes: 16 * 1024,
  maxSessions: 8,
  idleTtlMs: 180_000,
  initializeTimeoutMs: 8_000,
  requestTimeoutMs: 8_000,
  diagnosticsTimeoutMs: 1_500,
} as const

export const STUDIO_LSP_LANGUAGES = ['python', 'java', 'go', 'rust', 'typescript', 'javascript'] as const
export type StudioLspLanguage = (typeof STUDIO_LSP_LANGUAGES)[number]
export type StudioLspServerLanguage = 'python' | 'java' | 'go' | 'rust' | 'typescript'
export type StudioLspRequestMethod = 'completion' | 'hover' | 'definition'

const EXTENSION_LSP_LANGUAGE: Record<string, StudioLspLanguage> = {
  py: 'python',
  pyi: 'python',
  java: 'java',
  go: 'go',
  rs: 'rust',
  ts: 'typescript',
  tsx: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
}

const LANGUAGE_DISPLAY_NAME: Record<StudioLspLanguage, string> = {
  python: 'Python',
  java: 'Java',
  go: 'Go',
  rust: 'Rust',
  typescript: 'TypeScript',
  javascript: 'JavaScript',
}

export function isStudioLspLanguage(value: unknown): value is StudioLspLanguage {
  return typeof value === 'string' && (STUDIO_LSP_LANGUAGES as readonly string[]).includes(value)
}

export function serverLanguageFor(language: StudioLspLanguage): StudioLspServerLanguage {
  return language === 'javascript' ? 'typescript' : language
}

export function lspLanguageForPath(rawPath: string): StudioLspLanguage | null {
  const normalized = rawPath.replace(/\\/g, '/')
  const base = normalized.slice(normalized.lastIndexOf('/') + 1).toLowerCase()
  const dot = base.lastIndexOf('.')
  if (dot <= 0) return null
  return EXTENSION_LSP_LANGUAGE[base.slice(dot + 1)] ?? null
}

function lspApiError(
  statusCode: number,
  code: string,
  message: string,
  messageEn: string,
  details?: unknown,
): ApiError {
  return new ApiError(statusCode, code as ErrorCode, message, messageEn, details)
}

// ---------------------------------------------------------------------------
// Workspace scope and path safety
// ---------------------------------------------------------------------------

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
const MAX_PATH_LENGTH = 1_024
const MAX_PATH_DEPTH = 32

function isSensitiveName(lowerName: string): boolean {
  return (
    SENSITIVE_BASENAMES.has(lowerName) ||
    SENSITIVE_EXTENSIONS.has(path.posix.extname(lowerName)) ||
    SENSITIVE_KEY_PATTERN.test(lowerName) ||
    ENV_FILE_PATTERN.test(lowerName)
  )
}

function lspPathAllowed(reason: string, relativePath: string, message: string, messageEn: string): ApiError {
  return lspApiError(403, 'PATH_NOT_ALLOWED', message, messageEn, { reason, path: relativePath })
}

function lspValidationError(message: string, messageEn: string, details?: unknown): ApiError {
  return lspApiError(400, 'VALIDATION_ERROR', message, messageEn, details)
}

function parseLspRelativePath(raw: string): { path: string; segments: string[] } {
  if (raw === '') {
    throw lspValidationError('path 不能为空。', 'path must not be empty.', { field: 'path' })
  }
  if (raw.length > MAX_PATH_LENGTH) {
    throw lspValidationError(
      `路径长度超过 ${MAX_PATH_LENGTH} 个字符。`,
      `The path exceeds ${MAX_PATH_LENGTH} characters.`,
      { field: 'path', maxLength: MAX_PATH_LENGTH },
    )
  }
  if (raw.includes('\0')) {
    throw lspValidationError('路径包含非法字符。', 'The path contains an illegal character.', { field: 'path' })
  }
  if (
    raw.startsWith('/') ||
    raw.startsWith('\\') ||
    raw.includes('\\') ||
    /^[A-Za-z]:/.test(raw) ||
    raw.startsWith('~')
  ) {
    throw lspPathAllowed(
      'path_escape',
      raw,
      '只允许项目工作树内的相对路径。',
      'Only relative paths inside the project working tree are allowed.',
    )
  }
  const segments = raw.split('/')
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw lspPathAllowed(
        'path_traversal',
        raw,
        '路径不得包含空段、. 或 ..。',
        'The path must not contain empty, "." or ".." segments.',
      )
    }
    if (segment.length > 255) {
      throw lspValidationError('路径段过长。', 'A path segment is too long.', { field: 'path' })
    }
    if (/[\x00-\x1f]/.test(segment) || segment.endsWith('.') || segment.endsWith(' ')) {
      throw lspValidationError(
        '路径段包含非法字符或以点/空格结尾。',
        'A path segment contains illegal characters or ends with a dot/space.',
        { field: 'path' },
      )
    }
    if (PROTECTED_DIRS.has(segment.toLowerCase())) {
      throw lspPathAllowed(
        'protected_path',
        raw,
        `不允许访问受保护目录 ${segment}。`,
        `Access to the protected directory ${segment} is not allowed.`,
      )
    }
    if (isSensitiveName(segment.toLowerCase())) {
      throw lspPathAllowed(
        'protected_path',
        raw,
        `不允许访问敏感或受保护条目 ${segment}。`,
        `Access to the sensitive or protected entry ${segment} is not allowed.`,
      )
    }
  }
  if (segments.length > MAX_PATH_DEPTH) {
    throw lspValidationError(
      `路径深度超过 ${MAX_PATH_DEPTH} 层。`,
      `The path is deeper than ${MAX_PATH_DEPTH} levels.`,
      { field: 'path', maxDepth: MAX_PATH_DEPTH },
    )
  }
  return { path: segments.join('/'), segments }
}

export interface ResolvedLspDocumentPath {
  path: string
  segments: string[]
  absolutePath: string
  exists: boolean
}

/**
 * Resolve a workspace-relative path to an absolute path inside the canonical
 * project root. Existing segments are lstat'ed and realpath-checked so a
 * symlink/junction cannot redirect the language server document outside the
 * project; non-existent tails (new unsaved files) are still allowed.
 */
export function resolveLspDocumentPath(rootReal: string, rawPath: string): ResolvedLspDocumentPath {
  const parsed = parseLspRelativePath(rawPath)
  let current = rootReal
  let existing = true
  for (let index = 0; index < parsed.segments.length; index += 1) {
    const segment = parsed.segments[index]!
    current = path.join(current, segment)
    if (!existing) continue
    let stat: fs.Stats
    try {
      stat = fs.lstatSync(current)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        existing = false
        continue
      }
      throw lspPathAllowed(
        'unreadable_path',
        parsed.path,
        `无法访问路径：${parsed.path}`,
        `Unable to access path: ${parsed.path}`,
      )
    }
    if (stat.isSymbolicLink()) {
      throw lspPathAllowed(
        'symlink',
        parsed.path,
        `不允许通过符号链接或目录联接访问：${parsed.path}`,
        `Symlinks and directory junctions are not allowed: ${parsed.path}`,
      )
    }
    let realSegment: string
    try {
      realSegment = fs.realpathSync.native(current)
    } catch {
      throw lspPathAllowed(
        'unresolvable_path',
        parsed.path,
        `无法解析路径：${parsed.path}`,
        `Unable to resolve path: ${parsed.path}`,
      )
    }
    const relativeReal = path.relative(rootReal, realSegment)
    if (relativeReal.startsWith('..') || path.isAbsolute(relativeReal)) {
      throw lspPathAllowed(
        'outside_workspace',
        parsed.path,
        '路径越出项目工作树范围。',
        'The path escapes the project working tree.',
      )
    }
    if (index < parsed.segments.length - 1 && !stat.isDirectory()) {
      throw lspApiError(
        404,
        'RESOURCE_NOT_FOUND',
        `目录不存在：${parsed.path}`,
        `Directory was not found: ${parsed.path}`,
        { path: parsed.path },
      )
    }
    if (index === parsed.segments.length - 1 && !stat.isFile()) {
      throw lspValidationError(
        `不是普通文件：${parsed.path}`,
        `Not a regular file: ${parsed.path}`,
        { path: parsed.path, reason: 'not_a_file' },
      )
    }
  }
  const absolutePath = path.resolve(rootReal, ...parsed.segments)
  const relativeResolved = path.relative(rootReal, absolutePath)
  if (
    !relativeResolved ||
    relativeResolved.startsWith('..') ||
    path.isAbsolute(relativeResolved)
  ) {
    throw lspPathAllowed(
      'outside_workspace',
      parsed.path,
      '路径越出项目工作树范围。',
      'The path escapes the project working tree.',
    )
  }
  return { path: parsed.path, segments: parsed.segments, absolutePath, exists: existing }
}

export interface StudioLspScope {
  conversationId: string
  projectId: string
  projectCode: string
  projectName: string
  branch: string
  rootReal: string
  rootLabel: string
}

interface LspProjectRow {
  id: string
  code: string
  name: string
  path: string
  branch: string
}

export function loadStudioLspScope(
  db: RelayDatabase,
  conversationId: string,
  projectId: string,
): StudioLspScope {
  requireStudioConversationRow(db, conversationId)
  const project = db
    .prepare('SELECT id, code, name, path, branch FROM projects WHERE id = ?')
    .get(projectId) as unknown as LspProjectRow | undefined
  if (!project) {
    throw lspApiError(
      404,
      'RESOURCE_NOT_FOUND',
      `项目 ${projectId} 不存在。`,
      `Project ${projectId} was not found.`,
      { projectId },
    )
  }
  const member = db
    .prepare(
      'SELECT 1 AS ok FROM work_conversation_members WHERE work_conversation_id = ? AND project_id = ?',
    )
    .get(conversationId, projectId) as { ok: number } | undefined
  if (!member) {
    throw lspApiError(
      422,
      'TARGET_SCOPE_MISMATCH',
      `项目 ${projectId} 不在会话 ${conversationId} 的范围内。`,
      `Project ${projectId} is outside conversation ${conversationId}.`,
      { conversationId, projectId },
    )
  }
  const rawPath = project.path?.trim()
  if (!rawPath) {
    throw lspApiError(
      404,
      'RESOURCE_NOT_FOUND',
      `项目 ${project.code} 未配置本地路径。`,
      `Project ${project.code} has no local path configured.`,
      { projectId: project.id },
    )
  }
  let stat: fs.Stats
  try {
    stat = fs.statSync(rawPath)
  } catch {
    throw lspApiError(
      404,
      'RESOURCE_NOT_FOUND',
      `项目工作树不存在：${rawPath}`,
      `The project working tree does not exist: ${rawPath}`,
      { projectId: project.id },
    )
  }
  if (!stat.isDirectory()) {
    throw lspApiError(
      403,
      'PATH_NOT_ALLOWED',
      `项目路径不是目录：${rawPath}`,
      `The project path is not a directory: ${rawPath}`,
      { projectId: project.id, reason: 'not_a_directory' },
    )
  }
  let rootReal: string
  try {
    rootReal = fs.realpathSync.native(rawPath)
  } catch {
    throw lspApiError(
      403,
      'PATH_NOT_ALLOWED',
      `无法解析项目工作树：${rawPath}`,
      `Unable to resolve the project working tree: ${rawPath}`,
      { projectId: project.id, reason: 'unresolvable_root' },
    )
  }
  return {
    conversationId,
    projectId: project.id,
    projectCode: project.code,
    projectName: project.name,
    branch: project.branch ?? '',
    rootReal,
    rootLabel: path.basename(rootReal),
  }
}

// ---------------------------------------------------------------------------
// Server detection and env override parsing
// ---------------------------------------------------------------------------

const OVERRIDE_ENV: Record<StudioLspServerLanguage, string> = {
  python: 'MATRIX_STUDIO_LSP_PYTHON_COMMAND',
  java: 'MATRIX_STUDIO_LSP_JAVA_COMMAND',
  go: 'MATRIX_STUDIO_LSP_GO_COMMAND',
  rust: 'MATRIX_STUDIO_LSP_RUST_COMMAND',
  typescript: 'MATRIX_STUDIO_LSP_TS_COMMAND',
}

const DEFAULT_COMMANDS: Record<StudioLspServerLanguage, Array<{ command: string; args: string[] }>> = {
  python: [
    { command: 'pyright-langserver', args: ['--stdio'] },
    { command: 'basedpyright-langserver', args: ['--stdio'] },
    { command: 'pylsp', args: [] },
  ],
  java: [
    { command: 'jdtls', args: [] },
    { command: 'jdt-language-server', args: [] },
  ],
  go: [{ command: 'gopls', args: [] }],
  rust: [{ command: 'rust-analyzer', args: [] }],
  typescript: [{ command: 'typescript-language-server', args: ['--stdio'] }],
}

export interface LspCommandSpec {
  command: string
  args: string[]
  override: boolean
  envName: string | null
}

export type LspUnavailableReason = 'not_installed' | 'invalid_override'

export interface LspDetection {
  language: StudioLspLanguage
  serverLanguage: StudioLspServerLanguage
  available: boolean
  reason: LspUnavailableReason | null
  command: string | null
  args: string[]
  override: boolean
  spec: LspCommandSpec | null
}

/**
 * Tokenize an env override into command + args without invoking a shell.
 * Quotes group whitespace; backslash escapes quote/space/backslash; no
 * variable expansion or shell operators are interpreted. Returns null on
 * malformed input.
 */
export function parseLspCommandLine(raw: string): { command: string; args: string[] } | null {
  const input = raw.trim()
  if (!input) return null
  const tokens: string[] = []
  let current = ''
  let hasToken = false
  let quote: '"' | "'" | null = null
  for (let index = 0; index < input.length; index += 1) {
    const ch = input[index]!
    if (ch === '\0' || ch === '\r' || ch === '\n') return null
    if (quote) {
      if (ch === quote) {
        quote = null
        continue
      }
      if (ch === '\\' && quote === '"' && index + 1 < input.length) {
        const next = input[index + 1]!
        if (next === '"' || next === '\\') {
          current += next
          index += 1
          hasToken = true
          continue
        }
      }
      current += ch
      hasToken = true
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      hasToken = true
      continue
    }
    if (ch === '\\' && index + 1 < input.length) {
      const next = input[index + 1]!
      if (/\s/.test(next) || next === '"' || next === "'" || next === '\\') {
        current += next
        index += 1
        hasToken = true
        continue
      }
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current)
        current = ''
        hasToken = false
      }
      continue
    }
    current += ch
    hasToken = true
  }
  if (quote) return null
  if (hasToken) tokens.push(current)
  if (tokens.length === 0 || !tokens[0]) return null
  if (tokens.length > 24) return null
  if (tokens.some((token) => token.length > 1_024)) return null
  return { command: tokens[0], args: tokens.slice(1) }
}

function isExecutableFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath)
    if (!stat.isFile()) return false
    if (process.platform !== 'win32') {
      fs.accessSync(filePath, fs.constants.X_OK)
    }
    return true
  } catch {
    return false
  }
}

function commandVariants(base: string, env: NodeJS.ProcessEnv): string[] {
  if (process.platform !== 'win32') return [base]
  const rawExt = env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD'
  const extensions = rawExt
    .split(';')
    .map((ext) => ext.trim())
    .filter((ext) => ext.length > 0)
  if (path.extname(base)) return [base]
  // Prefer real Windows executables/shims (.cmd/.exe/.bat) over the
  // extensionless POSIX shell shims that npm/pip also place next to them.
  const variants: string[] = []
  for (const ext of extensions) variants.push(`${base}${ext}`)
  variants.push(base)
  return variants
}

export function findLspExecutable(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): string | null {
  if (!command) return null
  const hasSeparator = command.includes('/') || command.includes('\\') || /^[A-Za-z]:/.test(command)
  if (hasSeparator || command.startsWith('.')) {
    const base = path.isAbsolute(command) ? command : path.resolve(cwd, command)
    for (const candidate of commandVariants(base, env)) {
      if (isExecutableFile(candidate)) return path.normalize(candidate)
    }
    return null
  }
  const pathValue = env.PATH ?? env.Path ?? env.path ?? process.env.PATH ?? ''
  const dirs = pathValue
    .split(path.delimiter)
    .map((dir) => dir.trim().replace(/^"(.*)"$/, '$1'))
    .filter((dir) => dir.length > 0)
  for (const dir of dirs) {
    for (const candidate of commandVariants(path.join(dir, command), env)) {
      if (isExecutableFile(candidate)) return path.normalize(candidate)
    }
  }
  return null
}

export function resolveLspDetection(
  language: StudioLspLanguage,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): LspDetection {
  const serverLanguage = serverLanguageFor(language)
  const envName = OVERRIDE_ENV[serverLanguage]
  const rawOverride = env[envName]
  const base = {
    language,
    serverLanguage,
    override: typeof rawOverride === 'string' && rawOverride.trim().length > 0,
  }
  if (base.override) {
    const parsed = parseLspCommandLine(rawOverride ?? '')
    if (!parsed) {
      return {
        ...base,
        available: false,
        reason: 'invalid_override',
        command: null,
        args: [],
        spec: null,
      }
    }
    const resolved = findLspExecutable(parsed.command, env, cwd)
    if (!resolved) {
      return {
        ...base,
        available: false,
        reason: 'not_installed',
        command: parsed.command.length > 260 ? null : parsed.command,
        args: parsed.args.map((arg) => (arg.length > 200 ? `${arg.slice(0, 197)}...` : arg)),
        spec: null,
      }
    }
    return {
      ...base,
      available: true,
      reason: null,
      command: resolved,
      args: parsed.args,
      spec: { command: resolved, args: parsed.args, override: true, envName },
    }
  }
  for (const candidate of DEFAULT_COMMANDS[serverLanguage]) {
    const resolved = findLspExecutable(candidate.command, env, cwd)
    if (resolved) {
      return {
        ...base,
        available: true,
        reason: null,
        command: resolved,
        args: candidate.args,
        spec: { command: resolved, args: candidate.args, override: false, envName },
      }
    }
  }
  return {
    ...base,
    available: false,
    reason: 'not_installed',
    command: null,
    args: [],
    spec: null,
  }
}

function unavailableError(language: StudioLspLanguage, detection: LspDetection): ApiError {
  const display = LANGUAGE_DISPLAY_NAME[language]
  const reason = detection.reason ?? 'not_installed'
  const reasonZh =
    reason === 'invalid_override'
      ? '环境变量覆盖的命令格式无效'
      : detection.override
        ? '覆盖的命令不存在或不可执行'
        : '未在 PATH 中检测到可执行文件'
  const reasonEn =
    reason === 'invalid_override'
      ? 'the override command is malformed'
      : detection.override
        ? 'the override command is missing or not executable'
        : 'no executable was found on PATH'
  return lspApiError(
    422,
    'LSP_UNAVAILABLE',
    `${display} 语言服务器不可用：${reasonZh}。`,
    `The ${display} language server is unavailable: ${reasonEn}.`,
    {
      language,
      serverLanguage: detection.serverLanguage,
      reason,
      command: detection.command,
      override: detection.override,
    },
  )
}

function unsupportedLanguageError(relativePath: string): ApiError {
  return lspApiError(
    422,
    'LSP_UNSUPPORTED_LANGUAGE',
    `无法为 ${relativePath} 识别受支持的语言服务器（支持 Python、Java、Go、Rust、TypeScript/JavaScript）。`,
    `No supported language server is available for ${relativePath} (supported: Python, Java, Go, Rust, TypeScript/JavaScript).`,
    { path: relativePath },
  )
}

function resolveRequestLanguage(
  relativePath: string,
  explicit: StudioLspLanguage | undefined,
): StudioLspLanguage {
  const inferred = lspLanguageForPath(relativePath)
  const language = explicit ?? inferred
  if (!language) throw unsupportedLanguageError(relativePath)
  if (!isStudioLspLanguage(language)) throw unsupportedLanguageError(relativePath)
  return language
}

export function assertLspContent(relativePath: string, content: string): void {
  if (content.includes('\0')) {
    throw lspApiError(
      415,
      'VALIDATION_ERROR',
      `内容包含 NUL 字节，无法同步到语言服务器：${relativePath}`,
      `The content contains a NUL byte and cannot be synced to the language server: ${relativePath}`,
      { reason: 'binary_file', path: relativePath },
    )
  }
  const bytes = Buffer.byteLength(content, 'utf8')
  if (bytes > STUDIO_LSP_LIMITS.maxContentBytes) {
    throw lspApiError(
      413,
      'REQUEST_TOO_LARGE',
      `内容 ${relativePath} 大小为 ${bytes} 字节，超过语言服务器上限 ${STUDIO_LSP_LIMITS.maxContentBytes} 字节。`,
      `The content for ${relativePath} is ${bytes} bytes, above the language server limit of ${STUDIO_LSP_LIMITS.maxContentBytes} bytes.`,
      {
        reason: 'content_too_large',
        path: relativePath,
        size: bytes,
        maxBytes: STUDIO_LSP_LIMITS.maxContentBytes,
      },
    )
  }
}

// ---------------------------------------------------------------------------
// JSON-RPC transport (Content-Length framing)
// ---------------------------------------------------------------------------

class LspTransportError extends Error {
  constructor(readonly code: string) {
    super(code)
    this.name = 'LspTransportError'
  }
}

class LspTimeoutError extends Error {
  constructor(readonly method: string) {
    super('timeout')
    this.name = 'LspTimeoutError'
  }
}

class LspResponseError extends Error {
  constructor(
    readonly method: string,
    readonly rpcCode: number | null,
  ) {
    super('rpc_error')
    this.name = 'LspResponseError'
  }
}

function isSessionFailure(error: unknown): boolean {
  return error instanceof LspTransportError || error instanceof LspTimeoutError
}

interface PendingRequest {
  method: string
  resolve: (value: unknown) => void
  reject: (error: unknown) => void
  timer: NodeJS.Timeout
}

interface TransportOptions {
  command: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  workspaceFolders: Array<{ uri: string; name: string }>
  onNotification: (method: string, params: unknown) => void
  onUnexpectedClose: (error: LspTransportError) => void
}

class LspTransport {
  readonly pid: number | undefined
  private readonly child: ChildProcess
  private readonly pending = new Map<number, PendingRequest>()
  private nextId = 1
  private buffer: Buffer = Buffer.alloc(0)
  private closing = false
  private failed = false
  private failure: LspTransportError | null = null
  private closed = false
  private exited = false
  private resolveExit!: () => void
  private readonly exitPromise: Promise<void>
  private closePromise: Promise<void> | null = null

  constructor(private readonly options: TransportOptions) {
    this.exitPromise = new Promise((resolve) => {
      this.resolveExit = resolve
    })
    this.child = crossSpawn(options.command, options.args, {
      cwd: options.cwd,
      env: sanitizeChildProcessEnv(options.env),
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: 'pipe',
    })
    this.pid = this.child.pid
    this.child.stdout?.on('data', (chunk: Buffer) => this.handleChunk(chunk))
    // Stderr is intentionally drained and discarded: servers may echo source
    // text or secrets there and none of it is surfaced to API callers.
    this.child.stderr?.on('data', () => undefined)
    this.child.stdin?.on('error', () => {
      this.fail(new LspTransportError('stdio_error'))
    })
    this.child.once('error', (error: NodeJS.ErrnoException) => {
      this.fail(new LspTransportError(error.code === 'ENOENT' ? 'spawn_failed' : 'spawn_error'))
      if (!this.exited) {
        this.exited = true
        this.resolveExit()
      }
    })
    this.child.once('close', (code) => {
      if (!this.exited) {
        this.exited = true
        this.resolveExit()
      }
      if (!this.closing) {
        this.fail(
          new LspTransportError(code === 0 || code === null ? 'server_closed' : `server_exited`),
        )
      }
    })
  }

  get failureError(): LspTransportError | null {
    return this.failure
  }

  sendRequest(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    if (this.closing || this.closed || this.failed) {
      return Promise.reject(this.failure ?? new LspTransportError('closed'))
    }
    const id = this.nextId
    this.nextId += 1
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const pending = this.pending.get(id)
        if (!pending) return
        this.pending.delete(id)
        reject(new LspTimeoutError(method))
      }, Math.max(25, timeoutMs))
      timer.unref?.()
      this.pending.set(id, { method, resolve, reject, timer })
      try {
        this.writeMessage({
          jsonrpc: '2.0',
          id,
          method,
          ...(params === undefined ? {} : { params }),
        })
      } catch {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(new LspTransportError('write_failed'))
      }
    })
  }

  sendNotification(method: string, params: unknown): void {
    if (this.closing || this.closed || this.failed) return
    try {
      this.writeMessage({
        jsonrpc: '2.0',
        method,
        ...(params === undefined ? {} : { params }),
      })
    } catch {
      this.fail(new LspTransportError('write_failed'))
    }
  }

  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise
    this.closing = true
    this.closePromise = (async () => {
      this.rejectAll(new LspTransportError('closed'))
      try {
        this.child.stdin?.end()
      } catch {
        // stdin may already be destroyed
      }
      if (this.pid && !this.exited) {
        await terminateProcessTree(this.pid, {
          platform: process.platform,
          processGroup: process.platform !== 'win32',
          graceMs: 300,
        })
      }
      await Promise.race([
        this.exitPromise,
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 900)
          timer.unref?.()
        }),
      ])
      this.closed = true
      this.buffer = Buffer.alloc(0)
    })()
    return this.closePromise
  }

  private writeMessage(message: unknown): void {
    if (!this.child.stdin || this.child.stdin.destroyed || !this.child.stdin.writable) {
      throw new LspTransportError('stdin_unavailable')
    }
    const body = Buffer.from(JSON.stringify(message), 'utf8')
    if (body.length > STUDIO_LSP_LIMITS.maxFrameBytes) {
      throw new LspTransportError('frame_too_large')
    }
    const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'utf8')
    this.child.stdin.write(Buffer.concat([header, body]))
  }

  private fail(error: LspTransportError): void {
    if (this.closing || this.failed) return
    this.failed = true
    this.failure = error
    this.rejectAll(error)
    this.buffer = Buffer.alloc(0)
    this.options.onUnexpectedClose(error)
  }

  private rejectAll(error: LspTransportError): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()
  }

  private findHeaderEnd(): { index: number; delimiterLength: number } | null {
    const crlf = this.buffer.indexOf('\r\n\r\n')
    const lf = this.buffer.indexOf('\n\n')
    if (crlf === -1 && lf === -1) return null
    if (crlf !== -1 && (lf === -1 || crlf <= lf)) {
      return { index: crlf, delimiterLength: 4 }
    }
    return { index: lf, delimiterLength: 2 }
  }

  private handleChunk(chunk: Buffer): void {
    if (this.closing || this.failed) return
    if (this.buffer.length + chunk.length > STUDIO_LSP_LIMITS.maxFrameBytes + STUDIO_LSP_LIMITS.maxHeaderBytes) {
      this.fail(new LspTransportError('frame_too_large'))
      return
    }
    this.buffer = this.buffer.length > 0 ? Buffer.concat([this.buffer, chunk]) : chunk
    while (!this.closing && !this.failed) {
      const headerEnd = this.findHeaderEnd()
      if (!headerEnd) {
        if (this.buffer.length > STUDIO_LSP_LIMITS.maxHeaderBytes) {
          this.fail(new LspTransportError('header_too_large'))
        }
        return
      }
      if (headerEnd.index > STUDIO_LSP_LIMITS.maxHeaderBytes) {
        this.fail(new LspTransportError('header_too_large'))
        return
      }
      const headerText = this.buffer.subarray(0, headerEnd.index).toString('utf8')
      let contentLength = -1
      for (const rawLine of headerText.split(/\r?\n/)) {
        const match = /^content-length\s*:\s*(\d+)\s*$/i.exec(rawLine.trim())
        if (!match) continue
        if (contentLength >= 0) {
          this.fail(new LspTransportError('duplicate_content_length'))
          return
        }
        contentLength = Number(match[1])
      }
      if (!Number.isSafeInteger(contentLength) || contentLength < 0) {
        this.fail(new LspTransportError('invalid_content_length'))
        return
      }
      if (contentLength > STUDIO_LSP_LIMITS.maxFrameBytes) {
        this.fail(new LspTransportError('frame_too_large'))
        return
      }
      const bodyStart = headerEnd.index + headerEnd.delimiterLength
      const total = bodyStart + contentLength
      if (this.buffer.length < total) return
      const body = this.buffer.subarray(bodyStart, total)
      this.buffer = this.buffer.subarray(total)
      let message: unknown
      try {
        message = JSON.parse(body.toString('utf8'))
      } catch {
        this.fail(new LspTransportError('invalid_json'))
        return
      }
      this.dispatch(message)
    }
  }

  private dispatch(message: unknown): void {
    if (!message || typeof message !== 'object' || Array.isArray(message)) return
    const record = message as Record<string, unknown>
    if (typeof record.method === 'string') {
      if (typeof record.id === 'number' || typeof record.id === 'string') {
        this.answerServerRequest(record.id, record.method, record.params)
      } else {
        this.options.onNotification(record.method, record.params)
      }
      return
    }
    if (typeof record.id !== 'number') return
    const pending = this.pending.get(record.id)
    if (!pending) return
    this.pending.delete(record.id)
    clearTimeout(pending.timer)
    if (record.error !== undefined) {
      const rpcCode =
        record.error &&
        typeof record.error === 'object' &&
        typeof (record.error as { code?: unknown }).code === 'number'
          ? (record.error as { code: number }).code
          : null
      pending.reject(new LspResponseError(pending.method, rpcCode))
      return
    }
    pending.resolve(record.result)
  }

  private answerServerRequest(id: number | string, method: string, params: unknown): void {
    const respond = (result: unknown) => {
      if (this.closing || this.failed) return
      try {
        this.writeMessage({ jsonrpc: '2.0', id, result })
      } catch {
        this.fail(new LspTransportError('write_failed'))
      }
    }
    const respondError = (code: number) => {
      if (this.closing || this.failed) return
      try {
        this.writeMessage({ jsonrpc: '2.0', id, error: { code, message: 'Method not found' } })
      } catch {
        this.fail(new LspTransportError('write_failed'))
      }
    }
    if (method === 'workspace/configuration') {
      const items =
        params && typeof params === 'object' && Array.isArray((params as { items?: unknown }).items)
          ? ((params as { items: unknown[] }).items)
          : []
      respond(items.map(() => null))
      return
    }
    if (method === 'workspace/workspaceFolders') {
      respond(this.options.workspaceFolders)
      return
    }
    if (
      method === 'client/registerCapability' ||
      method === 'client/unregisterCapability' ||
      method === 'window/workDoneProgress/create' ||
      method === 'window/showMessageRequest'
    ) {
      respond(null)
      return
    }
    respondError(-32601)
  }
}

// ---------------------------------------------------------------------------
// Normalization helpers
// ---------------------------------------------------------------------------

export interface StudioLspDiagnostic {
  line: number
  column: number
  endLine: number
  endColumn: number
  severity: 'error' | 'warning' | 'info' | 'hint'
  message: string
  source: string | null
  code: string | number | null
}

export interface StudioLspCompletionItem {
  label: string
  kind: string | null
  kindNumber: number | null
  detail: string | null
  documentation: string | null
  insertText: string | null
}

export interface StudioLspHover {
  contents: string
  range: { startLine: number; startColumn: number; endLine: number; endColumn: number } | null
}

export interface StudioLspDefinitionLocation {
  uri: string
  path: string | null
  line: number
  column: number
  endLine: number
  endColumn: number
}

function boundedText(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!text) return null
  return text.length > maxLength ? `${text.slice(0, Math.max(1, maxLength - 1))}…` : text
}

function nonNegativeInt(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(1_000_000, Math.max(0, Math.trunc(value)))
}

function normalizeRange1Based(raw: unknown): {
  startLine: number
  startColumn: number
  endLine: number
  endColumn: number
} | null {
  if (!raw || typeof raw !== 'object') return null
  const range = raw as { start?: unknown; end?: unknown }
  if (!range.start || typeof range.start !== 'object' || !range.end || typeof range.end !== 'object') {
    return null
  }
  const start = range.start as { line?: unknown; character?: unknown }
  const end = range.end as { line?: unknown; character?: unknown }
  const startLine = nonNegativeInt(start.line, 0) + 1
  const startColumn = nonNegativeInt(start.character, 0) + 1
  const endLineRaw = nonNegativeInt(end.line, startLine - 1) + 1
  const endColumnRaw = nonNegativeInt(end.character, startColumn - 1) + 1
  const endLine = Math.max(startLine, endLineRaw)
  const endColumn =
    endLine === startLine ? Math.max(startColumn, endColumnRaw) : Math.max(1, endColumnRaw)
  return { startLine, startColumn, endLine, endColumn }
}

function severityFromNumber(value: unknown): StudioLspDiagnostic['severity'] {
  if (value === 1) return 'error'
  if (value === 2) return 'warning'
  if (value === 3) return 'info'
  if (value === 4) return 'hint'
  return 'info'
}

function normalizeDiagnostics(raw: unknown): StudioLspDiagnostic[] {
  if (!Array.isArray(raw)) return []
  const diagnostics: StudioLspDiagnostic[] = []
  for (const entry of raw) {
    if (diagnostics.length >= STUDIO_LSP_LIMITS.maxDiagnostics) break
    if (!entry || typeof entry !== 'object') continue
    const record = entry as Record<string, unknown>
    const range = normalizeRange1Based(record.range)
    if (!range) continue
    const message = boundedText(record.message, STUDIO_LSP_LIMITS.maxDiagnosticMessageLength)
    if (!message) continue
    let code: string | number | null = null
    if (typeof record.code === 'string') code = boundedText(record.code, 200)
    else if (typeof record.code === 'number' && Number.isFinite(record.code)) code = record.code
    diagnostics.push({
      line: range.startLine,
      column: range.startColumn,
      endLine: range.endLine,
      endColumn: range.endColumn,
      severity: severityFromNumber(record.severity),
      message,
      source: boundedText(record.source, 200),
      code,
    })
  }
  return diagnostics
}

const COMPLETION_KIND_NAMES: Record<number, string> = {
  1: 'text',
  2: 'method',
  3: 'function',
  4: 'constructor',
  5: 'field',
  6: 'variable',
  7: 'class',
  8: 'interface',
  9: 'module',
  10: 'property',
  11: 'unit',
  12: 'value',
  13: 'enum',
  14: 'keyword',
  15: 'snippet',
  16: 'color',
  17: 'file',
  18: 'reference',
  19: 'folder',
  20: 'enumMember',
  21: 'constant',
  22: 'struct',
  23: 'event',
  24: 'operator',
  25: 'typeParameter',
}

function markupToString(value: unknown, maxLength: number, depth = 0): string | null {
  if (value === null || value === undefined || depth > 4) return null
  if (typeof value === 'string') return boundedText(value, maxLength)
  if (Array.isArray(value)) {
    const parts: string[] = []
    for (const item of value) {
      const text = markupToString(item, maxLength, depth + 1)
      if (text) parts.push(text)
      if (parts.join('\n\n').length >= maxLength) break
    }
    return parts.length > 0 ? boundedText(parts.join('\n\n'), maxLength) : null
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    if (typeof record.language === 'string' && typeof record.value === 'string') {
      return boundedText(`\`\`\`${record.language}\n${record.value}\n\`\`\``, maxLength)
    }
    if (typeof record.value === 'string') return boundedText(record.value, maxLength)
  }
  return null
}

function normalizeCompletion(raw: unknown): {
  items: StudioLspCompletionItem[]
  isIncomplete: boolean
  truncated: boolean
} {
  const record = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null
  const rawItems = Array.isArray(raw)
    ? raw
    : record && Array.isArray(record.items)
      ? (record.items as unknown[])
      : []
  const isIncomplete = Boolean(record && record.isIncomplete === true)
  const items: StudioLspCompletionItem[] = []
  let truncated = false
  for (const entry of rawItems) {
    if (items.length >= STUDIO_LSP_LIMITS.maxCompletionItems) {
      truncated = true
      break
    }
    if (!entry || typeof entry !== 'object') continue
    const item = entry as Record<string, unknown>
    const label = boundedText(item.label, 500)
    if (!label) continue
    const kindNumber =
      typeof item.kind === 'number' && Number.isInteger(item.kind) && item.kind > 0 ? item.kind : null
    const documentation = markupToString(item.documentation, 4_000)
    let insertText: string | null = null
    if (typeof item.insertText === 'string') insertText = boundedText(item.insertText, 1_000)
    else if (
      item.textEdit &&
      typeof item.textEdit === 'object' &&
      typeof (item.textEdit as { newText?: unknown }).newText === 'string'
    ) {
      insertText = boundedText((item.textEdit as { newText: string }).newText, 1_000)
    }
    items.push({
      label,
      kind: kindNumber !== null ? COMPLETION_KIND_NAMES[kindNumber] ?? null : null,
      kindNumber,
      detail: boundedText(item.detail, 500),
      documentation,
      insertText,
    })
  }
  return { items, isIncomplete, truncated }
}

function normalizeHover(raw: unknown): StudioLspHover | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  const contents = markupToString(record.contents, STUDIO_LSP_LIMITS.maxHoverChars)
  if (!contents) return null
  return { contents, range: normalizeRange1Based(record.range) }
}

function documentUriIdentity(uri: string): string {
  try {
    if (uri.startsWith('file://')) {
      const resolved = path.resolve(fileURLToPath(uri))
      return process.platform === 'win32' ? resolved.toLowerCase() : resolved
    }
  } catch {
    // Fall back to the raw URI when it is not a valid file URL.
  }
  return uri
}

function normalizeDefinitions(
  raw: unknown,
  rootReal: string,
): { locations: StudioLspDefinitionLocation[]; truncated: boolean } {
  const entries = Array.isArray(raw) ? raw : raw ? [raw] : []
  const locations: StudioLspDefinitionLocation[] = []
  let truncated = false
  for (const entry of entries) {
    if (locations.length >= STUDIO_LSP_LIMITS.maxDefinitionLocations) {
      truncated = true
      break
    }
    if (!entry || typeof entry !== 'object') continue
    const record = entry as Record<string, unknown>
    let uri: string | null = null
    let rangeRaw: unknown = null
    if (typeof record.targetUri === 'string') {
      uri = record.targetUri
      rangeRaw = record.targetSelectionRange ?? record.targetRange
    } else if (typeof record.uri === 'string') {
      uri = record.uri
      rangeRaw = record.range
    }
    if (!uri) continue
    const range = normalizeRange1Based(rangeRaw)
    if (!range) continue
    let relativePath: string | null = null
    try {
      if (uri.startsWith('file://')) {
        const absolute = path.resolve(fileURLToPath(uri))
        let canonical = absolute
        try {
          canonical = fs.realpathSync.native(absolute)
        } catch {
          canonical = absolute
        }
        const relative = path.relative(rootReal, canonical)
        if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) {
          relativePath = relative.split(path.sep).join('/')
        }
      }
    } catch {
      relativePath = null
    }
    locations.push({
      uri: uri.length > 2_000 ? uri.slice(0, 2_000) : uri,
      path: relativePath,
      line: range.startLine,
      column: range.startColumn,
      endLine: range.endLine,
      endColumn: range.endColumn,
    })
  }
  return { locations, truncated }
}

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

interface LspDocumentState {
  uri: string
  path: string
  languageId: StudioLspLanguage
  version: number
  content: string
  publishedVersion: number | null
  diagnostics: StudioLspDiagnostic[]
}

interface DiagnosticsWaiter {
  uri: string
  minVersion: number
  resolve: (result: { diagnostics: StudioLspDiagnostic[]; timedOut: boolean }) => void
  reject: (error: unknown) => void
  timer: NodeJS.Timeout
}

export interface StudioLspSessionInfo {
  language: StudioLspServerLanguage
  serverLanguage: StudioLspServerLanguage
  projectId: string
  pid: number | null
  server: string
  version: string | null
  documents: number
  startedAt: string
  lastUsedAt: string
  idleTtlMs: number
}

interface SessionStartOptions {
  key: string
  scope: StudioLspScope
  language: StudioLspLanguage
  spec: LspCommandSpec
  env: NodeJS.ProcessEnv
  initializeTimeoutMs: number
  idleTtlMs: number
  onDead: (session: StudioLspSession) => void
}

class StudioLspSession {
  private readonly transport: LspTransport
  private readonly docs = new Map<string, LspDocumentState>()
  private waiters: DiagnosticsWaiter[] = []
  private startedAtMs = Date.now()
  private lastUsedAtMs = Date.now()
  private closed = false
  private closePromise: Promise<void> | null = null
  readonly serverName: string | null
  readonly serverVersion: string | null
  inflight = 0

  private constructor(
    readonly key: string,
    readonly conversationId: string,
    readonly projectId: string,
    readonly rootReal: string,
    readonly language: StudioLspLanguage,
    readonly serverLanguage: StudioLspServerLanguage,
    private readonly options: SessionStartOptions,
    transport: LspTransport,
    serverInfo: { name: string | null; version: string | null },
  ) {
    this.transport = transport
    this.serverName = serverInfo.name
    this.serverVersion = serverInfo.version
  }

  static async start(options: SessionStartOptions): Promise<StudioLspSession> {
    const rootUri = pathToFileURL(options.scope.rootReal).toString()
    const workspaceFolders = [{ uri: rootUri, name: options.scope.rootLabel }]
    let sessionRef: StudioLspSession | null = null
    const transport = new LspTransport({
      command: options.spec.command,
      args: options.spec.args,
      cwd: options.scope.rootReal,
      env: options.env,
      workspaceFolders,
      onNotification: (method, params) => {
        sessionRef?.handleNotification(method, params)
      },
      onUnexpectedClose: () => {
        sessionRef?.handleUnexpectedClose()
      },
    })
    try {
      const initializeResult = await transport.sendRequest(
        'initialize',
        {
          processId: process.pid,
          clientInfo: { name: 'matrix-studio', version: '0.2.0' },
          rootPath: options.scope.rootReal,
          rootUri,
          workspaceFolders,
          capabilities: {
            workspace: {
              configuration: true,
              workspaceFolders: true,
              applyEdit: false,
            },
            textDocument: {
              synchronization: {
                dynamicRegistration: false,
                willSave: false,
                willSaveWaitUntil: false,
                didSave: false,
              },
              publishDiagnostics: {
                relatedInformation: true,
                versionSupport: true,
                tagSupport: { valueSet: [1, 2] },
              },
              completion: {
                dynamicRegistration: false,
                completionItem: {
                  snippetSupport: false,
                  documentationFormat: ['markdown', 'plaintext'],
                  insertReplaceSupport: false,
                },
              },
              hover: {
                dynamicRegistration: false,
                contentFormat: ['markdown', 'plaintext'],
              },
              definition: {
                dynamicRegistration: false,
                linkSupport: true,
              },
            },
          },
        },
        options.initializeTimeoutMs,
      )
      const record =
        initializeResult && typeof initializeResult === 'object'
          ? (initializeResult as Record<string, unknown>)
          : {}
      const info =
        record.serverInfo && typeof record.serverInfo === 'object'
          ? (record.serverInfo as Record<string, unknown>)
          : {}
      const serverInfo = {
        name: boundedText(info.name, 200),
        version: boundedText(info.version, 100),
      }
      const session = new StudioLspSession(
        options.key,
        options.scope.conversationId,
        options.scope.projectId,
        options.scope.rootReal,
        options.language,
        serverLanguageFor(options.language),
        options,
        transport,
        serverInfo,
      )
      sessionRef = session
      if (transport.failureError) throw transport.failureError
      transport.sendNotification('initialized', {})
      return session
    } catch (error) {
      sessionRef = null
      await transport.close()
      if (error instanceof LspTimeoutError) {
        throw lspApiError(
          504,
          'LSP_TIMEOUT',
          `${LANGUAGE_DISPLAY_NAME[options.language]} 语言服务器初始化超时。`,
          `The ${LANGUAGE_DISPLAY_NAME[options.language]} language server timed out during initialization.`,
          {
            language: options.language,
            serverLanguage: serverLanguageFor(options.language),
            phase: 'initialize',
          },
        )
      }
      if (error instanceof LspTransportError && error.code === 'spawn_failed') {
        throw lspApiError(
          422,
          'LSP_UNAVAILABLE',
          `${LANGUAGE_DISPLAY_NAME[options.language]} 语言服务器无法启动（可执行文件缺失）。`,
          `The ${LANGUAGE_DISPLAY_NAME[options.language]} language server could not start (executable missing).`,
          {
            language: options.language,
            serverLanguage: serverLanguageFor(options.language),
            reason: 'spawn_failed',
            override: options.spec.override,
          },
        )
      }
      throw lspApiError(
        502,
        'LSP_START_FAILED',
        `${LANGUAGE_DISPLAY_NAME[options.language]} 语言服务器初始化失败。`,
        `The ${LANGUAGE_DISPLAY_NAME[options.language]} language server failed to initialize.`,
        {
          language: options.language,
          serverLanguage: serverLanguageFor(options.language),
          reason: error instanceof LspTransportError ? error.code : 'initialize_failed',
        },
      )
    }
  }

  get isClosed(): boolean {
    return this.closed
  }

  get serverLabel(): string {
    return this.serverName ?? path.basename(this.options.spec.command)
  }

  get lastUsedAt(): number {
    return this.lastUsedAtMs
  }

  touch(): void {
    this.lastUsedAtMs = Date.now()
  }

  beginOperation(): void {
    this.inflight += 1
    this.touch()
  }

  endOperation(): void {
    if (this.inflight > 0) this.inflight -= 1
    this.touch()
  }

  info(): StudioLspSessionInfo {
    return {
      language: this.serverLanguage,
      serverLanguage: this.serverLanguage,
      projectId: this.projectId,
      pid: this.transport.pid ?? null,
      server: this.serverLabel,
      version: this.serverVersion,
      documents: this.docs.size,
      startedAt: new Date(this.startedAtMs).toISOString(),
      lastUsedAt: new Date(this.lastUsedAtMs).toISOString(),
      idleTtlMs: this.options.idleTtlMs,
    }
  }

  peekDocument(uri: string): LspDocumentState | undefined {
    return this.docs.get(uri)
  }

  syncDocument(
    absolutePath: string,
    relativePath: string,
    language: StudioLspLanguage,
    content: string,
    options: { forceNotify?: boolean } = {},
  ): { uri: string; doc: LspDocumentState } {
    const uri = pathToFileURL(absolutePath).toString()
    const existing = this.docs.get(uri)
    if (existing && existing.content === content && !options.forceNotify) {
      existing.path = relativePath
      return { uri, doc: existing }
    }
    if (!existing) {
      const doc: LspDocumentState = {
        uri,
        path: relativePath,
        languageId: language,
        version: 1,
        content,
        publishedVersion: null,
        diagnostics: [],
      }
      this.docs.set(uri, doc)
      this.transport.sendNotification('textDocument/didOpen', {
        textDocument: { uri, languageId: language, version: doc.version, text: content },
      })
      return { uri, doc }
    }
    existing.version += 1
    existing.content = content
    existing.path = relativePath
    existing.languageId = language
    this.transport.sendNotification('textDocument/didChange', {
      textDocument: { uri, version: existing.version },
      contentChanges: [{ text: content }],
    })
    return { uri, doc: existing }
  }

  waitForDiagnostics(
    doc: LspDocumentState,
    timeoutMs: number,
  ): Promise<{ diagnostics: StudioLspDiagnostic[]; timedOut: boolean }> {
    if (doc.publishedVersion !== null && doc.publishedVersion >= doc.version) {
      return Promise.resolve({ diagnostics: doc.diagnostics, timedOut: false })
    }
    return new Promise((resolve, reject) => {
      const waiter: DiagnosticsWaiter = {
        uri: doc.uri,
        minVersion: doc.version,
        resolve,
        reject,
        timer: setTimeout(() => {
          this.waiters = this.waiters.filter((entry) => entry !== waiter)
          resolve({ diagnostics: [], timedOut: true })
        }, Math.max(10, timeoutMs)),
      }
      waiter.timer.unref?.()
      this.waiters.push(waiter)
    })
  }

  sendRequest(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    return this.transport.sendRequest(method, params, timeoutMs)
  }

  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise
    this.closed = true
    this.closePromise = (async () => {
      for (const waiter of this.waiters.splice(0)) {
        clearTimeout(waiter.timer)
        waiter.reject(new LspTransportError('session_closed'))
      }
      await this.transport.close()
    })()
    return this.closePromise
  }

  private handleUnexpectedClose(): void {
    if (this.closed) return
    this.closed = true
    for (const waiter of this.waiters.splice(0)) {
      clearTimeout(waiter.timer)
      waiter.reject(new LspTransportError('server_closed'))
    }
    this.options.onDead(this)
  }

  private handleNotification(method: string, params: unknown): void {
    if (method !== 'textDocument/publishDiagnostics') return
    if (!params || typeof params !== 'object') return
    const record = params as Record<string, unknown>
    if (typeof record.uri !== 'string') return
    const recordIdentity = documentUriIdentity(record.uri)
    const doc =
      this.docs.get(record.uri) ??
      [...this.docs.values()].find((entry) => documentUriIdentity(entry.uri) === recordIdentity)
    if (!doc) return
    const rawVersion = record.version
    const version =
      typeof rawVersion === 'number' && Number.isInteger(rawVersion) && rawVersion >= 0
        ? rawVersion
        : doc.version
    if (doc.publishedVersion !== null && version < doc.publishedVersion) return
    const diagnostics = normalizeDiagnostics(record.diagnostics)
    doc.publishedVersion = version
    doc.diagnostics = diagnostics
    for (const waiter of [...this.waiters]) {
      if (documentUriIdentity(waiter.uri) !== recordIdentity || waiter.minVersion > version) continue
      clearTimeout(waiter.timer)
      this.waiters = this.waiters.filter((entry) => entry !== waiter)
      waiter.resolve({ diagnostics, timedOut: false })
    }
  }
}

// ---------------------------------------------------------------------------
// Manager
// ---------------------------------------------------------------------------

export interface StudioLspManagerOptions {
  idleTtlMs?: number
  maxSessions?: number
  initializeTimeoutMs?: number
  requestTimeoutMs?: number
  diagnosticsTimeoutMs?: number
  env?: NodeJS.ProcessEnv
  enableIdleTimer?: boolean
}

export interface StudioLspLanguageStatus {
  language: StudioLspLanguage
  serverLanguage: StudioLspServerLanguage
  available: boolean
  reason: LspUnavailableReason | null
  command: string | null
  args: string[]
  override: boolean
  serverName: string | null
  version: string | null
  session: StudioLspSessionInfo | null
}

export interface StudioLspStatusResult {
  conversationId: string
  projectId: string
  workspace: {
    projectId: string
    projectCode: string
    projectName: string
    branch: string
    rootLabel: string
    rootKind: 'project_root'
  }
  languages: Record<StudioLspLanguage, StudioLspLanguageStatus>
  sessions: {
    active: number
    total: number
    max: number
    idleTtlMs: number
    items: StudioLspSessionInfo[]
  }
}

export interface StudioLspDiagnosticsInput {
  projectId: string
  path: string
  content: string
  language?: StudioLspLanguage
}

export interface StudioLspDiagnosticsResult {
  language: StudioLspLanguage
  server: string
  diagnostics: StudioLspDiagnostic[]
  timedOut: boolean
  documentVersion: number
  count: number
}

export interface StudioLspRequestInput extends StudioLspDiagnosticsInput {
  method: StudioLspRequestMethod
  position: { line: number; character: number }
}

export interface StudioLspCompletionResult {
  language: StudioLspLanguage
  server: string
  method: 'completion'
  items: StudioLspCompletionItem[]
  isIncomplete: boolean
  truncated: boolean
}

export interface StudioLspHoverResult {
  language: StudioLspLanguage
  server: string
  method: 'hover'
  hover: StudioLspHover | null
}

export interface StudioLspDefinitionResult {
  language: StudioLspLanguage
  server: string
  method: 'definition'
  locations: StudioLspDefinitionLocation[]
  truncated: boolean
}

export type StudioLspRequestResult =
  | StudioLspCompletionResult
  | StudioLspHoverResult
  | StudioLspDefinitionResult

function sessionFailureToApiError(
  error: unknown,
  language: StudioLspLanguage,
  method: string,
): ApiError {
  const display = LANGUAGE_DISPLAY_NAME[language]
  const serverLanguage = serverLanguageFor(language)
  if (error instanceof ApiError) return error
  if (error instanceof LspTimeoutError) {
    return lspApiError(
      504,
      'LSP_TIMEOUT',
      `${display} 语言服务器响应超时（${method}）。`,
      `The ${display} language server timed out (${method}).`,
      { language, serverLanguage, method },
    )
  }
  if (error instanceof LspResponseError) {
    return lspApiError(
      502,
      'LSP_REQUEST_FAILED',
      `${display} 语言服务器返回错误（${method}）。`,
      `The ${display} language server returned an error (${method}).`,
      { language, serverLanguage, method, rpcCode: error.rpcCode },
    )
  }
  const reason = error instanceof LspTransportError ? error.code : 'request_failed'
  return lspApiError(
    502,
    'LSP_REQUEST_FAILED',
    `${display} 语言服务器请求失败（${method}）。`,
    `The ${display} language server request failed (${method}).`,
    { language, serverLanguage, method, reason },
  )
}

export class StudioLspManager {
  private readonly sessions = new Map<string, StudioLspSession>()
  private readonly creating = new Map<string, Promise<StudioLspSession>>()
  private readonly env: NodeJS.ProcessEnv
  readonly idleTtlMs: number
  readonly maxSessions: number
  private readonly initializeTimeoutMs: number
  private readonly requestTimeoutMs: number
  private readonly diagnosticsTimeoutMs: number
  private idleTimer: NodeJS.Timeout | null = null
  private closed = false

  constructor(
    private readonly db: RelayDatabase,
    options: StudioLspManagerOptions = {},
  ) {
    this.env = options.env ?? process.env
    this.idleTtlMs = Math.max(25, options.idleTtlMs ?? STUDIO_LSP_LIMITS.idleTtlMs)
    this.maxSessions = Math.max(1, options.maxSessions ?? STUDIO_LSP_LIMITS.maxSessions)
    this.initializeTimeoutMs = options.initializeTimeoutMs ?? STUDIO_LSP_LIMITS.initializeTimeoutMs
    this.requestTimeoutMs = options.requestTimeoutMs ?? STUDIO_LSP_LIMITS.requestTimeoutMs
    this.diagnosticsTimeoutMs = options.diagnosticsTimeoutMs ?? STUDIO_LSP_LIMITS.diagnosticsTimeoutMs
    if (options.enableIdleTimer !== false) {
      const interval = Math.max(25, Math.min(30_000, Math.floor(this.idleTtlMs / 2)))
      this.idleTimer = setInterval(() => {
        void this.sweepIdle()
      }, interval)
      this.idleTimer.unref?.()
    }
  }

  activeSessionCount(): number {
    return this.sessions.size
  }

  private sessionKey(conversationId: string, projectId: string, serverLanguage: StudioLspServerLanguage): string {
    return `${conversationId}\u0000${projectId}\u0000${serverLanguage}`
  }

  async sweepIdle(now = Date.now()): Promise<number> {
    const victims: StudioLspSession[] = []
    for (const [key, session] of this.sessions) {
      if (session.inflight > 0) continue
      if (now - session.lastUsedAt < this.idleTtlMs) continue
      this.sessions.delete(key)
      victims.push(session)
    }
    if (victims.length === 0) return 0
    await Promise.allSettled(victims.map((session) => session.close()))
    return victims.length
  }

  async closeAll(): Promise<void> {
    this.closed = true
    if (this.idleTimer) {
      clearInterval(this.idleTimer)
      this.idleTimer = null
    }
    const pending = [...this.creating.values()].map((promise) => promise.catch(() => null))
    await Promise.allSettled(pending)
    const active = [...this.sessions.values()]
    this.sessions.clear()
    await Promise.allSettled(active.map((session) => session.close()))
  }

  status(conversationId: string, projectId: string): StudioLspStatusResult {
    const scope = loadStudioLspScope(this.db, conversationId, projectId)
    const languages = {} as Record<StudioLspLanguage, StudioLspLanguageStatus>
    for (const language of STUDIO_LSP_LANGUAGES) {
      const serverLanguage = serverLanguageFor(language)
      const detection = resolveLspDetection(language, this.env, scope.rootReal)
      const session = this.sessions.get(this.sessionKey(conversationId, projectId, serverLanguage))
      languages[language] = {
        language,
        serverLanguage,
        available: detection.available,
        reason: detection.reason,
        command: detection.command,
        args: detection.args,
        override: detection.override,
        serverName: session?.serverName ?? null,
        version: session?.serverVersion ?? null,
        session: session && !session.isClosed ? session.info() : null,
      }
    }
    const scopedSessions = [...this.sessions.values()]
      .filter((session) => session.conversationId === conversationId && session.projectId === projectId)
      .map((session) => session.info())
    return {
      conversationId,
      projectId,
      workspace: {
        projectId: scope.projectId,
        projectCode: scope.projectCode,
        projectName: scope.projectName,
        branch: scope.branch,
        rootLabel: scope.rootLabel,
        rootKind: 'project_root',
      },
      languages,
      sessions: {
        active: scopedSessions.length,
        total: this.sessions.size,
        max: this.maxSessions,
        idleTtlMs: this.idleTtlMs,
        items: scopedSessions,
      },
    }
  }

  async diagnostics(
    conversationId: string,
    input: StudioLspDiagnosticsInput,
  ): Promise<StudioLspDiagnosticsResult> {
    const scope = loadStudioLspScope(this.db, conversationId, input.projectId)
    const resolved = resolveLspDocumentPath(scope.rootReal, input.path)
    const language = resolveRequestLanguage(resolved.path, input.language)
    assertLspContent(resolved.path, input.content)
    const session = await this.getSession(scope, language)
    session.beginOperation()
    try {
      const absoluteUri = pathToFileURL(resolved.absolutePath).toString()
      const existing = session.peekDocument(absoluteUri)
      if (
        existing &&
        existing.content === input.content &&
        existing.publishedVersion !== null &&
        existing.publishedVersion >= existing.version
      ) {
        return {
          language,
          server: session.serverLabel,
          diagnostics: existing.diagnostics,
          timedOut: false,
          documentVersion: existing.version,
          count: existing.diagnostics.length,
        }
      }
      const { doc } = session.syncDocument(
        resolved.absolutePath,
        resolved.path,
        language,
        input.content,
        { forceNotify: Boolean(existing && existing.content === input.content) },
      )
      const waited = await session.waitForDiagnostics(doc, this.diagnosticsTimeoutMs)
      return {
        language,
        server: session.serverLabel,
        diagnostics: waited.diagnostics,
        timedOut: waited.timedOut,
        documentVersion: doc.version,
        count: waited.diagnostics.length,
      }
    } catch (error) {
      if (isSessionFailure(error)) await this.dropSession(session)
      throw sessionFailureToApiError(error, language, 'textDocument/publishDiagnostics')
    } finally {
      session.endOperation()
    }
  }

  async request(
    conversationId: string,
    input: StudioLspRequestInput,
  ): Promise<StudioLspRequestResult> {
    const scope = loadStudioLspScope(this.db, conversationId, input.projectId)
    const resolved = resolveLspDocumentPath(scope.rootReal, input.path)
    const language = resolveRequestLanguage(resolved.path, input.language)
    assertLspContent(resolved.path, input.content)
    const position = {
      line: input.position.line,
      character: input.position.character,
    }
    const session = await this.getSession(scope, language)
    session.beginOperation()
    try {
      const { uri } = session.syncDocument(resolved.absolutePath, resolved.path, language, input.content)
      const params = { textDocument: { uri }, position }
      if (input.method === 'completion') {
        const raw = await session.sendRequest('textDocument/completion', params, this.requestTimeoutMs)
        const normalized = normalizeCompletion(raw)
        return {
          language,
          server: session.serverLabel,
          method: 'completion',
          ...normalized,
        }
      }
      if (input.method === 'hover') {
        const raw = await session.sendRequest('textDocument/hover', params, this.requestTimeoutMs)
        return {
          language,
          server: session.serverLabel,
          method: 'hover',
          hover: normalizeHover(raw),
        }
      }
      const raw = await session.sendRequest('textDocument/definition', params, this.requestTimeoutMs)
      const normalized = normalizeDefinitions(raw, scope.rootReal)
      return {
        language,
        server: session.serverLabel,
        method: 'definition',
        ...normalized,
      }
    } catch (error) {
      if (isSessionFailure(error)) await this.dropSession(session)
      throw sessionFailureToApiError(error, language, input.method)
    } finally {
      session.endOperation()
    }
  }

  private async getSession(
    scope: StudioLspScope,
    language: StudioLspLanguage,
  ): Promise<StudioLspSession> {
    if (this.closed) {
      throw lspApiError(
        503,
        'SERVICE_SHUTTING_DOWN',
        'Studio LSP 服务正在关闭。',
        'The Studio LSP service is shutting down.',
      )
    }
    const serverLanguage = serverLanguageFor(language)
    const key = this.sessionKey(scope.conversationId, scope.projectId, serverLanguage)
    const existing = this.sessions.get(key)
    if (existing) {
      if (!existing.isClosed && existing.rootReal === scope.rootReal) {
        existing.touch()
        return existing
      }
      this.sessions.delete(key)
      await existing.close()
    }
    const pending = this.creating.get(key)
    if (pending) {
      const session = await pending
      session.touch()
      return session
    }
    const create = this.createSession(key, scope, language).finally(() => {
      this.creating.delete(key)
    })
    this.creating.set(key, create)
    const session = await create
    session.touch()
    return session
  }

  private async ensureCapacity(): Promise<void> {
    while (this.sessions.size + this.creating.size >= this.maxSessions) {
      let victimKey: string | null = null
      let victim: StudioLspSession | null = null
      for (const [key, session] of this.sessions) {
        if (session.inflight > 0) continue
        if (!victim || session.lastUsedAt < victim.lastUsedAt) {
          victim = session
          victimKey = key
        }
      }
      if (!victimKey) {
        for (const [key, session] of this.sessions) {
          if (!victim || session.lastUsedAt < victim.lastUsedAt) {
            victim = session
            victimKey = key
          }
        }
      }
      if (!victimKey || !victim) break
      this.sessions.delete(victimKey)
      await victim.close()
    }
  }

  private async createSession(
    key: string,
    scope: StudioLspScope,
    language: StudioLspLanguage,
  ): Promise<StudioLspSession> {
    const detection = resolveLspDetection(language, this.env, scope.rootReal)
    if (!detection.available || !detection.spec) {
      throw unavailableError(language, detection)
    }
    await this.ensureCapacity()
    const session = await StudioLspSession.start({
      key,
      scope,
      language,
      spec: detection.spec,
      env: this.env,
      initializeTimeoutMs: this.initializeTimeoutMs,
      idleTtlMs: this.idleTtlMs,
      onDead: (dead) => {
        if (this.sessions.get(dead.key) === dead) this.sessions.delete(dead.key)
        void dead.close()
      },
    })
    if (this.closed) {
      await session.close()
      throw lspApiError(
        503,
        'SERVICE_SHUTTING_DOWN',
        'Studio LSP 服务正在关闭。',
        'The Studio LSP service is shutting down.',
      )
    }
    // A concurrent create for the same key may have won while we initialized.
    const raced = this.sessions.get(key)
    if (raced && raced !== session && !raced.isClosed) {
      await session.close()
      return raced
    }
    this.sessions.set(key, session)
    if (this.sessions.size > this.maxSessions) {
      let victimKey: string | null = null
      let victim: StudioLspSession | null = null
      for (const [candidateKey, candidate] of this.sessions) {
        if (candidateKey === key) continue
        if (!victim || candidate.lastUsedAt < victim.lastUsedAt) {
          victim = candidate
          victimKey = candidateKey
        }
      }
      if (victimKey && victim) {
        const closing = victim
        this.sessions.delete(victimKey)
        await closing.close()
      }
    }
    return session
  }

  private async dropSession(session: StudioLspSession): Promise<void> {
    if (this.sessions.get(session.key) === session) this.sessions.delete(session.key)
    await session.close()
  }
}
