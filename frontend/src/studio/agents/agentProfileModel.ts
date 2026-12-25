/* Pure helpers for the Agent profile management UI (SPEC §5.2). No React /
 * DOM / fetch imports so they can be unit-tested directly with node --test. */

import type { AgentProfile, AgentRuntime } from './agentModel'

export const AGENT_PROFILE_LABEL_MAX = 80
export const AGENT_PROFILE_ENV_REFS_MAX = 32

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
const FORBIDDEN_ENV_RE = /^(?:RELAY_|MATRIX_|MCP_)/i
const FORBIDDEN_ENV_EXACT = new Set([
  'RELAY_AUTH_TOKEN',
  'MATRIX_AGENT_TOKEN',
  'MATRIX_AGENT_SESSION_ID',
  'OPERATOR_TOKEN',
  'NODE_OPTIONS',
  'NODE_PATH',
  'INIT_CWD',
])
const CREDENTIAL_REF_RE = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,199}$/
const SECRET_LIKE_RE = /^(?:sk-|sk_|mst_|ghp_|gho_|xox[baprs]-|AKIA|AIza)/i

export interface ParsedEnvRefs {
  refs: string[]
  invalid: string[]
  error: string | null
}

export interface AgentProfileFormInput {
  agentId: string
  label: string
  homeMode: 'default' | 'isolated'
  homePath: string
  envRefsText: string
  credentialRef: string
}

export function isValidAgentEnvRefName(raw: string): boolean {
  const name = raw.trim()
  if (!name) return false
  if (!ENV_NAME_RE.test(name)) return false
  if (FORBIDDEN_ENV_EXACT.has(name.toUpperCase())) return false
  if (FORBIDDEN_ENV_RE.test(name)) return false
  return true
}

/** Parse a comma/space separated envRefs input, dedupe case-insensitively and validate names. */
export function parseAgentEnvRefsInput(text: string): ParsedEnvRefs {
  const tokens = text
    .split(/[\s,，;；]+/)
    .map((entry) => entry.trim())
    .filter(Boolean)
  const refs: string[] = []
  const invalid: string[] = []
  const seen = new Set<string>()
  for (const token of tokens) {
    const key = token.toUpperCase()
    if (seen.has(key)) continue
    seen.add(key)
    if (!isValidAgentEnvRefName(token)) {
      invalid.push(token)
    } else {
      refs.push(token)
    }
  }
  if (invalid.length > 0) {
    return {
      refs,
      invalid,
      error: `环境变量名不合法或属于保留名称：${invalid.join('、')}。 / Invalid or reserved environment variable name: ${invalid.join(', ')}.`,
    }
  }
  if (refs.length > AGENT_PROFILE_ENV_REFS_MAX) {
    return {
      refs,
      invalid,
      error: `envRefs 最多引用 ${AGENT_PROFILE_ENV_REFS_MAX} 个环境变量（当前 ${refs.length} 个）。 / envRefs can reference at most ${AGENT_PROFILE_ENV_REFS_MAX} environment variables.`,
    }
  }
  return { refs, invalid, error: null }
}

export function isAbsoluteHomePath(raw: string): boolean {
  const value = raw.trim()
  if (!value) return false
  if (value.startsWith('/')) return true
  if (/^[A-Za-z]:[\\/]/.test(value)) return true
  if (/^\\\\[^\\]+\\[^\\]+/.test(value)) return true
  return false
}

export function validateAgentCredentialRefInput(raw: string): string | null {
  const value = raw.trim()
  if (!value) return null
  if (!CREDENTIAL_REF_RE.test(value)) {
    return 'credentialRef 只能保存凭据引用标识（字母/数字开头，可含 _ . : / -，最多 200 字符），不能写入明文密钥。 / credentialRef may only store a reference identifier, never plaintext secrets.'
  }
  if (SECRET_LIKE_RE.test(value)) {
    return 'credentialRef 看起来像明文密钥；请改为环境变量或密钥链引用（例如 env:OPENAI_API_KEY 或 keychain:codex）。 / credentialRef looks like a plaintext secret; use an environment or keychain reference instead.'
  }
  return null
}

export function validateAgentProfileForm(input: AgentProfileFormInput): string | null {
  if (!input.agentId.trim()) return '请选择 Agent 运行时（agentId）。'
  const label = input.label.trim()
  if (!label) return '请输入 Profile 名称（label）。'
  if (label.length > AGENT_PROFILE_LABEL_MAX) {
    return `Profile 名称最多 ${AGENT_PROFILE_LABEL_MAX} 个字符（当前 ${label.length} 个）。`
  }
  if (label.includes('\n') || label.includes('\r')) {
    return 'Profile 名称不能包含换行符。'
  }
  if (input.homeMode !== 'default' && input.homeMode !== 'isolated') {
    return 'homeMode 仅支持 default / isolated。'
  }
  const homePath = input.homePath.trim()
  if (input.homeMode === 'isolated' && !homePath) {
    return '隔离 Profile 必须提供绝对路径 homePath。 / Isolated profiles require an absolute homePath.'
  }
  if (homePath) {
    if (homePath.length > 4096) return 'homePath 过长（最多 4096 个字符）。'
    if (!isAbsoluteHomePath(homePath)) {
      return 'homePath 必须是绝对路径（例如 /abs/path 或 C:\\path）。 / homePath must be an absolute path.'
    }
  }
  const envRefs = parseAgentEnvRefsInput(input.envRefsText)
  if (envRefs.error) return envRefs.error
  const credentialError = validateAgentCredentialRefInput(input.credentialRef)
  if (credentialError) return credentialError
  return null
}

export function agentProfileHomeSummary(profile: Pick<AgentProfile, 'homeMode' | 'homePath'>): string {
  if (profile.homeMode === 'isolated') {
    return profile.homePath ? `隔离主目录 · ${profile.homePath}` : '隔离主目录 · 未设置路径'
  }
  return profile.homePath ? `默认主目录 · ${profile.homePath}` : '默认主目录'
}

export function agentProfileCredentialSummary(
  profile: Pick<AgentProfile, 'credentialRef'>,
): { configured: boolean; label: string } {
  const configured = Boolean(profile.credentialRef?.trim())
  return {
    configured,
    label: configured ? '已配置凭据引用' : '未配置凭据引用',
  }
}

export interface AgentProfileGroup {
  agentId: string
  displayName: string
  profiles: AgentProfile[]
}

export interface AgentProfileFilterOption {
  agentId: string
  label: string
}

export function agentProfileFilterOptions(
  profiles: AgentProfile[],
  runtimes: AgentRuntime[],
): AgentProfileFilterOption[] {
  const options: AgentProfileFilterOption[] = []
  const seen = new Set<string>()
  for (const runtime of runtimes) {
    if (!runtime.agentId || seen.has(runtime.agentId)) continue
    seen.add(runtime.agentId)
    options.push({
      agentId: runtime.agentId,
      label: `${runtime.displayName || runtime.agentId} · ${runtime.agentId}`,
    })
  }
  const orphanIds = [
    ...new Set(
      profiles
        .map((profile) => profile.agentId)
        .filter((agentId) => Boolean(agentId) && !seen.has(agentId)),
    ),
  ].toSorted((left, right) => left.localeCompare(right))
  for (const agentId of orphanIds) {
    options.push({ agentId, label: agentId })
  }
  return options
}

/**
 * Group profiles by agent runtime in runtime order (unknown runtime ids appended
 * alphabetically). Within each group default profiles come first, then by
 * creation time/id so the list stays stable across refreshes.
 */
export function groupAgentProfiles(
  profiles: AgentProfile[],
  runtimes: AgentRuntime[],
  filterAgentId = '',
): AgentProfileGroup[] {
  const filter = filterAgentId.trim()
  const runtimeNames = new Map<string, string>()
  const order: string[] = []
  for (const runtime of runtimes) {
    if (!runtime.agentId) continue
    if (!runtimeNames.has(runtime.agentId)) order.push(runtime.agentId)
    runtimeNames.set(runtime.agentId, runtime.displayName || runtime.agentId)
  }
  const orphanIds = [
    ...new Set(
      profiles
        .map((profile) => profile.agentId)
        .filter((agentId) => Boolean(agentId) && !runtimeNames.has(agentId)),
    ),
  ].toSorted((left, right) => left.localeCompare(right))
  for (const agentId of orphanIds) order.push(agentId)

  const groups: AgentProfileGroup[] = []
  for (const agentId of order) {
    if (filter && agentId !== filter) continue
    const items = profiles
      .filter((profile) => profile.agentId === agentId)
      .toSorted((left, right) => {
        if (left.isDefault !== right.isDefault) return left.isDefault ? -1 : 1
        const createdLeft = left.createdAt ?? ''
        const createdRight = right.createdAt ?? ''
        if (createdLeft !== createdRight) return createdLeft.localeCompare(createdRight)
        return left.id.localeCompare(right.id)
      })
    if (items.length === 0) continue
    groups.push({
      agentId,
      displayName: runtimeNames.get(agentId) ?? agentId,
      profiles: items,
    })
  }
  return groups
}
