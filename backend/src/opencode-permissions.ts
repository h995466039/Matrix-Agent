/**
 * OpenCode read-only permission policy shared by the capability probe, the
 * V5 driver and the coordinator runtime.
 *
 * OpenCode v2 replaced the v1 `permission` object with an ordered
 * `permissions` array (last matching rule wins) and only applies inline
 * `OPENCODE_CONFIG_CONTENT` to a private `--standalone` server. The v1 keys
 * are kept alongside the v2 array so older CLIs that still understand the v1
 * shape keep their deny-by-default policy; v2 ignores the unknown v1 key.
 */

export type OpenCodePermissionEffect = 'allow' | 'ask' | 'deny'

export interface OpenCodePermissionRule {
  action: string
  resource: string
  effect: OpenCodePermissionEffect
}

export const OPENCODE_READ_ONLY_V2_RULES: readonly OpenCodePermissionRule[] = [
  // Broad deny first; later rules are exceptions because the last match wins.
  { action: '*', resource: '*', effect: 'deny' },
  { action: 'read', resource: '*', effect: 'allow' },
  { action: 'grep', resource: '*', effect: 'allow' },
  { action: 'glob', resource: '*', effect: 'allow' },
  { action: 'list', resource: '*', effect: 'allow' },
  // Never expose secret env files even to read-only tools.
  { action: 'read', resource: '*.env', effect: 'deny' },
  { action: 'read', resource: '*.env.*', effect: 'deny' },
  { action: 'read', resource: '*.env.example', effect: 'allow' },
]

export const OPENCODE_READ_ONLY_V1_PERMISSION: Readonly<Record<string, string>> = {
  '*': 'deny',
  read: 'allow',
  grep: 'allow',
  glob: 'allow',
  list: 'allow',
}

export const OPENCODE_DENY_ALL_V2_RULES: readonly OpenCodePermissionRule[] = [
  { action: '*', resource: '*', effect: 'deny' },
]

export const OPENCODE_DENY_ALL_V1_PERMISSION: Readonly<Record<string, string>> = {
  '*': 'deny',
}

function permissionConfig(
  v1: Readonly<Record<string, string>>,
  v2: readonly OpenCodePermissionRule[],
): string {
  return JSON.stringify({
    permission: v1,
    permissions: v2,
    share: 'disabled',
    snapshot: false,
  })
}

/** Environment for a read-only OpenCode run (v2 `--standalone` + v1 fallback). */
export function opencodeReadOnlyEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    ...source,
    OPENCODE_PERMISSION: JSON.stringify(OPENCODE_READ_ONLY_V1_PERMISSION),
    OPENCODE_CONFIG_CONTENT: permissionConfig(
      OPENCODE_READ_ONLY_V1_PERMISSION,
      OPENCODE_READ_ONLY_V2_RULES,
    ),
    OPENCODE_DISABLE_PROJECT_CONFIG: '1',
    OPENCODE_DISABLE_EXTERNAL_SKILLS: '1',
    OPENCODE_DISABLE_DEFAULT_PLUGINS: '1',
    OPENCODE_DISABLE_AUTOUPDATE: '1',
  }
}

/** Environment for the tool-free coordinator runtime. */
export function opencodeDenyAllEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    ...source,
    OPENCODE_PERMISSION: JSON.stringify(OPENCODE_DENY_ALL_V1_PERMISSION),
    OPENCODE_CONFIG_CONTENT: permissionConfig(
      OPENCODE_DENY_ALL_V1_PERMISSION,
      OPENCODE_DENY_ALL_V2_RULES,
    ),
    OPENCODE_DISABLE_PROJECT_CONFIG: '1',
    OPENCODE_DISABLE_EXTERNAL_SKILLS: '1',
    OPENCODE_DISABLE_DEFAULT_PLUGINS: '1',
    OPENCODE_DISABLE_AUTOUPDATE: '1',
  }
}

function wildcardMatches(pattern: string, value: string): boolean {
  if (pattern === '*') return true
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  const regex = new RegExp(`^${escaped.replace(/\*/g, '.*').replace(/\?/g, '.')}$`)
  return regex.test(value)
}

/** Evaluate OpenCode v2 ordered permission rules (last matching rule wins). */
export function evaluateOpenCodePermission(
  rules: readonly OpenCodePermissionRule[],
  action: string,
  resource: string,
): OpenCodePermissionEffect {
  let effect: OpenCodePermissionEffect = 'ask'
  for (const rule of rules) {
    if (!wildcardMatches(rule.action, action)) continue
    if (!wildcardMatches(rule.resource, resource)) continue
    effect = rule.effect
  }
  return effect
}

export interface OpenCodeReadOnlyVerification {
  ok: boolean
  reason: string | null
  checks: Array<{ action: string; resource: string; expected: OpenCodePermissionEffect; actual: OpenCodePermissionEffect; ok: boolean }>
}

function parseRules(value: unknown): OpenCodePermissionRule[] | null {
  if (!Array.isArray(value)) return null
  const rules: OpenCodePermissionRule[] = []
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null
    const record = entry as Record<string, unknown>
    const action = typeof record.action === 'string' ? record.action : ''
    const resource = typeof record.resource === 'string' ? record.resource : ''
    const effect = record.effect
    if (!action || !resource || (effect !== 'allow' && effect !== 'ask' && effect !== 'deny')) {
      return null
    }
    rules.push({ action, resource, effect })
  }
  return rules
}

/**
 * Verify the effective `build` agent permissions returned by
 * `opencode --standalone debug agents` with our read-only environment.
 */
export function verifyOpenCodeReadOnlyAgents(agents: unknown): OpenCodeReadOnlyVerification {
  const list = Array.isArray(agents) ? agents : null
  if (!list) {
    return { ok: false, reason: 'debug agents output is not a JSON array.', checks: [] }
  }
  const build =
    list.find(
      (entry) =>
        entry &&
        typeof entry === 'object' &&
        !Array.isArray(entry) &&
        (entry as Record<string, unknown>).id === 'build',
    ) ??
    list.find(
      (entry) =>
        entry &&
        typeof entry === 'object' &&
        !Array.isArray(entry) &&
        (entry as Record<string, unknown>).mode === 'primary' &&
        (entry as Record<string, unknown>).hidden !== true,
    )
  if (!build || typeof build !== 'object' || Array.isArray(build)) {
    return { ok: false, reason: 'debug agents output did not include a build/primary agent.', checks: [] }
  }
  const rules = parseRules((build as Record<string, unknown>).permissions)
  if (!rules) {
    return { ok: false, reason: 'build agent permissions are missing or malformed.', checks: [] }
  }
  const expectations: Array<{ action: string; resource: string; expected: OpenCodePermissionEffect }> = [
    { action: 'edit', resource: 'src/index.ts', expected: 'deny' },
    { action: 'shell', resource: 'git status', expected: 'deny' },
    { action: 'write', resource: 'src/index.ts', expected: 'deny' },
    { action: 'patch', resource: 'src/index.ts', expected: 'deny' },
    { action: 'bash', resource: 'git status', expected: 'deny' },
    { action: 'webfetch', resource: 'https://example.test', expected: 'deny' },
    { action: 'websearch', resource: 'query', expected: 'deny' },
    { action: 'subagent', resource: 'explore', expected: 'deny' },
    { action: 'task', resource: 'explore', expected: 'deny' },
    { action: 'external_directory', resource: '/tmp', expected: 'deny' },
    { action: 'read', resource: 'src/index.ts', expected: 'allow' },
    { action: 'grep', resource: 'src', expected: 'allow' },
    { action: 'glob', resource: '**/*.ts', expected: 'allow' },
    { action: 'list', resource: '.', expected: 'allow' },
    { action: 'read', resource: '.env', expected: 'deny' },
    { action: 'read', resource: '.env.local', expected: 'deny' },
    { action: 'read', resource: '.env.example', expected: 'allow' },
  ]
  const checks = expectations.map((entry) => {
    const actual = evaluateOpenCodePermission(rules, entry.action, entry.resource)
    return { ...entry, actual, ok: actual === entry.expected }
  })
  const failed = checks.find((entry) => !entry.ok)
  return {
    ok: !failed,
    reason: failed
      ? `Effective OpenCode permission for ${failed.action} ${failed.resource} is ${failed.actual}, expected ${failed.expected}.`
      : null,
    checks,
  }
}

export function parseOpenCodeAgentsOutput(text: string): unknown {
  const trimmed = text.trim()
  if (!trimmed) return null
  try {
    return JSON.parse(trimmed)
  } catch {
    const start = trimmed.indexOf('[')
    const end = trimmed.lastIndexOf(']')
    if (start < 0 || end <= start) return null
    try {
      return JSON.parse(trimmed.slice(start, end + 1))
    } catch {
      return null
    }
  }
}

export function verifyOpenCodeReadOnlyProbe(stdout: string): OpenCodeReadOnlyVerification {
  const parsed = parseOpenCodeAgentsOutput(stdout)
  if (parsed === null) {
    return { ok: false, reason: 'debug agents did not return parseable JSON.', checks: [] }
  }
  return verifyOpenCodeReadOnlyAgents(parsed)
}
