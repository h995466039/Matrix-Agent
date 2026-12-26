export const OPENCODE_GO_LOGIN_GUIDE =
  '请确认本机已安装 OpenCode CLI 并已连接 OpenCode Go：在终端运行 `opencode` 后使用 `/connect` 连接 OpenCode Go（或运行 `opencode auth login`），再用 `opencode models` 确认包含 `opencode-go/deepseek-v4.1-flash`，然后重试。Matrix Studio 不代填凭据，也不会把未验证的登录状态显示为已验证。'

export const OPENCODE_GO_TEMP_GUIDE =
  '请检查应用数据目录/临时目录的写入权限或磁盘空间后重试。'

export type OpenCodeFailureKind = 'login' | 'temp' | 'other'

const LOGIN_CODES = new Set([
  'OPENCODE_CLI_NOT_FOUND',
  'OPENCODE_CLI_START_FAILED',
  'OPENCODE_CLI_AUTH_REQUIRED',
  'OPENCODE_CLI_AUTH_FAILED',
  'OPENCODE_CLI_NOT_LOGGED_IN',
  'OPENCODE_CLI_UNAUTHORIZED',
  'OPENCODE_CLI_MODEL_UNAVAILABLE',
])

const TEMP_CODES = new Set(['OPENCODE_TEMP_UNAVAILABLE'])

const TEMP_PATTERNS: RegExp[] = [
  /OPENCODE_TEMP_UNAVAILABLE/i,
  /无法创建\s*OpenCode\s*临时(?:工作)?目录/i,
  /临时(?:工作)?目录[^\n。]*(?:写入权限|权限|磁盘空间)/i,
]

const LOGIN_PATTERNS: RegExp[] = [
  /(?:未安装|未找到|找不到|缺少|没有找到|未检测到)[^\n。]*OpenCode[^\n。]*CLI/i,
  /OpenCode[^\n。]*CLI[^\n。]*(?:未安装|未找到|缺失|不可用)/i,
  /(?:未登录|尚未登录|登录已失效|登录过期|登录失败|认证失败|鉴权失败)[^\n。]*OpenCode/i,
  /OpenCode[^\n。]*(?:未登录|尚未登录|登录已失效|登录过期|登录失败|认证失败|鉴权失败)/i,
  /(?:请先|需要先|请重新)[^\n。]*(?:登录|认证|连接)[^\n。]*OpenCode/i,
  /(?:尚未|未|没有)连接[^\n。]*OpenCode\s*Go/i,
  /OpenCode\s*(?:登录已失效|找不到模型)/i,
  /无法启动[^\n。]*OpenCode/i,
  /opencode(?:[\s-]*(?:cli|go))?[^\n。]*(?:not installed|not found|enoent|not logged in|unauthenticated|unauthorized|authentication|login required|auth required)/i,
  /(?:not installed|not found|enoent|not logged in|unauthenticated|unauthorized)[^\n。]*opencode(?:\s*cli|\s*go)?/i,
]

interface FailureFields {
  code: string
  message: string
}

function failureFields(input: unknown): FailureFields {
  if (typeof input === 'string') return { code: '', message: input.trim() }
  if (input && typeof input === 'object') {
    const record = input as Record<string, unknown>
    const data =
      record.data && typeof record.data === 'object'
        ? (record.data as Record<string, unknown>)
        : null
    const code =
      typeof record.code === 'string'
        ? record.code.trim()
        : data && typeof data.code === 'string'
          ? data.code.trim()
          : ''
    const message =
      typeof record.message === 'string'
        ? record.message.trim()
        : data && typeof data.message === 'string'
          ? data.message.trim()
          : ''
    if (message || code) return { code, message }
    if (record.cause && record.cause !== input) return failureFields(record.cause)
    if (record.error && record.error !== input) return failureFields(record.error)
  }
  return { code: '', message: '' }
}

export function classifyOpenCodeFailure(input: unknown): OpenCodeFailureKind {
  const { code, message } = failureFields(input)
  const normalizedCode = code.toUpperCase()
  if (
    TEMP_CODES.has(normalizedCode) ||
    TEMP_PATTERNS.some((pattern) => pattern.test(message) || pattern.test(code))
  ) {
    return 'temp'
  }
  if (
    LOGIN_CODES.has(normalizedCode) ||
    LOGIN_PATTERNS.some((pattern) => pattern.test(message) || pattern.test(code))
  ) {
    return 'login'
  }
  return 'other'
}

export function openCodeFailureGuide(input: unknown): string | null {
  const kind = classifyOpenCodeFailure(input)
  if (kind === 'temp') return OPENCODE_GO_TEMP_GUIDE
  if (kind === 'login') return OPENCODE_GO_LOGIN_GUIDE
  return null
}

export function appendOpenCodeFailureGuide(message: string, input: unknown): string {
  const base = typeof message === 'string' ? message.trim() : ''
  const guide = openCodeFailureGuide(input)
  if (!guide) return base
  if (base.includes(guide)) return base
  return base ? `${base} · ${guide}` : guide
}
