import path from 'node:path'

export type DshTransport = 'dsh-direct' | 'dsh-tui'

const EXECUTABLE_EXTENSION = /\.(?:cmd|exe|bat|ps1|mjs|cjs|js)$/i

export function isDshTuiCommand(command: string): boolean {
  const trimmed = command.trim()
  if (!trimmed) return false
  const basename = path.basename(trimmed).replace(EXECUTABLE_EXTENSION, '').toLowerCase()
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

export function dshWritePermissionMode(
  options: { env?: NodeJS.ProcessEnv } = {},
): string {
  const configured = options.env?.DSH_PERMISSION_MODE?.trim()
  if (configured) return configured
  return 'danger-full-access'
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
    args.push('--permission-mode', 'read-only', '--approval-policy', 'never')
  } else {
    const writeMode = options.permissionMode?.trim() || dshWritePermissionMode({ env: options.env ?? process.env })
    args.push('--permission-mode', writeMode, '--approval-policy', 'never')
  }
  if (options.nativeSession && options.sessionId) args.push('--session-id', options.sessionId)
  args.push('--json', '-')
  return args
}
