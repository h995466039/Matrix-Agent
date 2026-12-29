import path from 'node:path'

export type DshTransport = 'dsh-direct' | 'dsh-tui'

export const DSH_READ_ONLY_PERMISSION_MODE = 'read-only' as const
export const DSH_DEFAULT_WRITE_PERMISSION_MODE = 'workspace-write' as const
export const DSH_WRITE_PERMISSION_MODES = ['workspace-write', 'danger-full-access'] as const
export type DshWritePermissionMode = (typeof DSH_WRITE_PERMISSION_MODES)[number]
export const DSH_APPROVAL_POLICY = 'never' as const
export const DSH_MANUAL_FULL_ACCESS_PATH = 'DSH_PERMISSION_MODE=danger-full-access'

export class DshPermissionModeError extends Error {
  readonly code = 'DSH_INVALID_PERMISSION_MODE'

  constructor(message: string) {
    super(message)
    this.name = 'DshPermissionModeError'
  }
}

const EXECUTABLE_EXTENSION = /\.(?:cmd|exe|bat|ps1|mjs|cjs|js)$/i
const WORKSPACE_ISOLATION_FAILURE =
  /(?:SANDBOX_UNAVAILABLE|SANDBOX_PREPARATION_FAILED|sandbox-local:\s*windows-acl|windows-acl\s+.*\bfailed\b|SetNamedSecurityInfoW failed|workspace grant failed|unknown preset\s+["']?(?:workspace-write|read-only)["']?|unknown option\s+["']?--permission-mode["']?|permission[^\n]*does not confine|workspace-write[^\n]{0,80}(?:unsupported|not supported|unavailable)|sandbox[^\n]{0,80}(?:unsupported|not supported|unavailable))/i

export function isDshTuiCommand(command: string): boolean {
  const trimmed = command.trim()
  if (!trimmed) return false
  const basename = path.win32.basename(trimmed).replace(EXECUTABLE_EXTENSION, '').toLowerCase()
  return basename === 'dsh-tui'
}

export function dshTransport(command: string): DshTransport {
  return isDshTuiCommand(command) ? 'dsh-tui' : 'dsh-direct'
}

export function dshVersionArgs(command: string, layer: 'launcher' | 'runtime' = 'runtime'): string[] {
  if (!isDshTuiCommand(command)) return ['--version']
  return layer === 'launcher' ? ['--version'] : ['dsh', '--version']
}

export function dshHelpArgs(command: string): string[] {
  return [...(isDshTuiCommand(command) ? ['dsh'] : []), '--profile', 'headless', '--help']
}

/**
 * Resolve and validate the sandbox mode for an authorized write turn.
 *
 * The safe default is DSH's workspace-write preset. Only an explicit operator
 * override may select danger-full-access; failures never escalate here.
 */
export function dshWritePermissionMode(
  options: { env?: NodeJS.ProcessEnv } = {},
): DshWritePermissionMode {
  const configured = options.env?.DSH_PERMISSION_MODE?.trim()
  if (!configured) return DSH_DEFAULT_WRITE_PERMISSION_MODE
  if ((DSH_WRITE_PERMISSION_MODES as readonly string[]).includes(configured)) {
    return configured as DshWritePermissionMode
  }
  const detail =
    configured === DSH_READ_ONLY_PERMISSION_MODE
      ? 'read-only is reserved for planning turns and cannot configure an authorized write turn'
      : `unsupported value ${JSON.stringify(configured)}`
  throw new DshPermissionModeError(
    `Invalid DSH_PERMISSION_MODE: ${detail}. Supported write modes: ${DSH_WRITE_PERMISSION_MODES.join(', ')} ` +
      `(default ${DSH_DEFAULT_WRITE_PERMISSION_MODE}). To run without a file sandbox, an operator must explicitly set ` +
      `${DSH_MANUAL_FULL_ACCESS_PATH}; Relay will not elevate permissions automatically after a failure.`,
  )
}

/**
 * Whether a DSH/runtime diagnostic indicates that workspace isolation could
 * not be established (rather than an ordinary in-workspace policy denial).
 */
export function isDshWorkspaceIsolationFailure(message: string): boolean {
  return WORKSPACE_ISOLATION_FAILURE.test(message)
}

export function dshWorkspaceIsolationGuidance(writeMode = true): string {
  const manual = writeMode
    ? `Manual configuration path (explicit operator opt-in, no file sandbox): set ${DSH_MANUAL_FULL_ACCESS_PATH} and restart Relay. Relay never switches to it automatically on failure.`
    : 'Relay keeps planning read-only and never escalates to a writable or full-access mode on failure.'
  return (
    'DSH workspace isolation is unavailable on this runtime: the configured workspace-write/read-only sandbox could not be established. ' +
    '当前 Windows runtime 未能建立 DSH 工作区隔离（workspace-write/read-only）；Relay 已 fail-closed，不会静默或自动提升权限。' +
    ` ${manual} 请修复 DSH runtime 的 Windows ACL/沙箱能力，或改用支持工作区隔离的平台。详见 docs/DSH_RUNTIME.md。`
  )
}

/** Add a fail-closed remediation message for workspace-isolation failures. */
export function formatDshFailureReason(
  reason: string,
  options: { writeMode?: boolean } = {},
): string {
  if (!reason || !isDshWorkspaceIsolationFailure(reason)) return reason
  if (reason.includes('docs/DSH_RUNTIME.md')) return reason
  return `${reason}\n${dshWorkspaceIsolationGuidance(options.writeMode ?? true)}`
}

export function dshRunArgs(
  command: string,
  options: {
    readOnly?: boolean
    permissionMode?: string
    env?: NodeJS.ProcessEnv
    patch?: string
    nativeSession?: boolean
    sessionId?: string
  } = {},
): string[] {
  const args = [...(isDshTuiCommand(command) ? ['dsh'] : []), '--profile', 'headless']
  if (options.patch) args.push('--patch', options.patch)
  if (options.readOnly) {
    args.push('--permission-mode', DSH_READ_ONLY_PERMISSION_MODE, '--approval-policy', DSH_APPROVAL_POLICY)
  } else {
    const explicit = options.permissionMode?.trim()
    const writeMode = explicit
      ? dshWritePermissionMode({ env: { DSH_PERMISSION_MODE: explicit } })
      : dshWritePermissionMode({ env: options.env ?? process.env })
    args.push('--permission-mode', writeMode, '--approval-policy', DSH_APPROVAL_POLICY)
  }
  if (options.nativeSession && options.sessionId) args.push('--session-id', options.sessionId)
  args.push('--json', '-')
  return args
}
