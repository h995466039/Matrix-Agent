import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { clampInt } from './util.js'
import { isLoopbackHost } from './auth.js'

export interface RuntimeEnvironment {
  backendRoot: string
  host: string
  port: number
  dataDir: string
  databasePath: string
  worktreesRoot: string
  allowedWorktreeRoots: string[]
  artifactsDir: string
  logsDir: string
  tempDir: string
  integrationRunner?: string
  integrationRequired: boolean
  mediatorCommand?: string
  attachmentMaxBytes: number
  attachmentMimeTypes: string[]
  attachmentRetentionDays: number
  attachmentMaxCount: number
  /** Retention window for unified studio events and finished agent transcripts. */
  studioRetentionDays: number
  webDir: string
  requestBodyLimitBytes: number
  artifactPreviewBytes: number
  maxProtocolLineBytes: number
  probeOnStart: boolean
  probeIntervalSec: number
  probeTimeoutMs: number
  coordinatorEnabled: boolean
  logLevel: string
  authToken: string
  allowedOrigins: string[]
  orcaAppDataDir: string
  orcaHomeDir: string
  commandOverrides: {
    PI?: string
    DSH?: string
    OPENCODE?: string
  }
}

function envBoolean(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback
  return !['0', 'false', 'no', 'off'].includes(value.trim().toLowerCase())
}

export function defaultBackendRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
}

export function loadEnvironment(
  overrides: Partial<RuntimeEnvironment> & { env?: NodeJS.ProcessEnv } = {},
): RuntimeEnvironment {
  const source = overrides.env ?? process.env
  const backendRoot = overrides.backendRoot ?? defaultBackendRoot()
  const dataDir = path.resolve(
    overrides.dataDir ?? source.RELAY_DATA_DIR ?? path.join(backendRoot, 'data'),
  )
  const worktreesRoot = path.resolve(
    overrides.worktreesRoot ?? source.RELAY_WORKTREES_ROOT ?? path.join(dataDir, 'worktrees'),
  )
  const configuredRoots = (source.RELAY_ALLOWED_WORKTREE_ROOTS ?? '')
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => path.resolve(entry))
  // The desktop console stores isolated worktrees under ~/.relay-worktrees by
  // default. Always allow that conventional home location so a restart without
  // extra environment variables does not reject an existing configuration.
  const homeWorktreesRoot = path.join(os.homedir(), '.relay-worktrees')
  const allowedWorktreeRoots = Array.from(
    new Set([
      worktreesRoot,
      homeWorktreesRoot,
      ...(overrides.allowedWorktreeRoots ?? []),
      ...configuredRoots,
    ]),
  )

  const orcaHomeDir = path.resolve(
    overrides.orcaHomeDir ?? source.RELAY_ORCA_HOME_DIR ?? os.homedir(),
  )
  const orcaAppDataDir = path.resolve(
    overrides.orcaAppDataDir ??
      source.RELAY_ORCA_APPDATA_DIR ??
      source.APPDATA ??
      path.join(orcaHomeDir, 'AppData', 'Roaming'),
  )

  const commandOverrides: RuntimeEnvironment['commandOverrides'] = {
    ...(overrides.commandOverrides ?? {}),
  }
  if (source.RELAY_PI_COMMAND) commandOverrides.PI = source.RELAY_PI_COMMAND
  if (source.RELAY_DSH_COMMAND) commandOverrides.DSH = source.RELAY_DSH_COMMAND
  if (source.RELAY_OPENCODE_COMMAND) commandOverrides.OPENCODE = source.RELAY_OPENCODE_COMMAND

  const configured = {
    backendRoot,
    host: overrides.host ?? source.RELAY_HOST ?? source.HOST ?? '127.0.0.1',
    port: clampInt(overrides.port ?? source.RELAY_PORT ?? source.PORT, 4080, 0, 65535),
    dataDir,
    databasePath: path.resolve(
      overrides.databasePath ?? source.RELAY_DB_PATH ?? path.join(dataDir, 'relay.db'),
    ),
    worktreesRoot,
    allowedWorktreeRoots,
    artifactsDir: path.resolve(
      overrides.artifactsDir ?? source.RELAY_ARTIFACTS_DIR ?? path.join(dataDir, 'artifacts'),
    ),
    logsDir: path.resolve(overrides.logsDir ?? source.RELAY_LOGS_DIR ?? path.join(dataDir, 'logs')),
    tempDir: path.resolve(overrides.tempDir ?? source.RELAY_TMP_DIR ?? path.join(dataDir, 'tmp')),
    integrationRunner: overrides.integrationRunner ?? source.RELAY_INTEGRATION_RUNNER?.trim(),
    integrationRequired: overrides.integrationRequired ?? envBoolean(source.RELAY_INTEGRATION_REQUIRED, false),
    mediatorCommand: overrides.mediatorCommand ?? source.RELAY_MEDIATOR_COMMAND?.trim(),
    attachmentMaxBytes: clampInt(
      overrides.attachmentMaxBytes ??
        source.MATRIX_ATTACHMENT_MAX_BYTES ??
        source.RELAY_ATTACHMENT_MAX_BYTES,
      10 * 1024 * 1024,
      1,
      100 * 1024 * 1024,
    ),
    attachmentMimeTypes: (
      overrides.attachmentMimeTypes ??
      (source.MATRIX_ATTACHMENT_MIME_TYPES ??
        source.RELAY_ATTACHMENT_MIME_TYPES ??
        'text/plain,text/markdown,application/json,image/png,image/jpeg,image/webp,application/pdf')
        .split(',')
    )
      .map((entry) => entry.trim().toLowerCase())
      .filter(Boolean),
    attachmentRetentionDays: clampInt(
      overrides.attachmentRetentionDays ??
        source.MATRIX_ATTACHMENT_RETENTION_DAYS ??
        source.RELAY_ATTACHMENT_RETENTION_DAYS,
      7,
      1,
      365,
    ),
    attachmentMaxCount: clampInt(
      overrides.attachmentMaxCount ??
        source.MATRIX_ATTACHMENT_MAX_COUNT ??
        source.RELAY_ATTACHMENT_MAX_COUNT,
      20,
      1,
      500,
    ),
    studioRetentionDays: clampInt(
      overrides.studioRetentionDays ?? source.MATRIX_STUDIO_RETENTION_DAYS,
      7,
      1,
      365,
    ),
    webDir: path.resolve(
      overrides.webDir ??
        source.RELAY_WEB_DIR ??
        path.join(backendRoot, '..', 'frontend', 'dist'),
    ),
    requestBodyLimitBytes: clampInt(
      overrides.requestBodyLimitBytes ?? source.RELAY_REQUEST_BODY_LIMIT_BYTES,
      1_048_576,
      1_024,
      16_777_216,
    ),
    artifactPreviewBytes: clampInt(
      overrides.artifactPreviewBytes ?? source.RELAY_ARTIFACT_PREVIEW_BYTES,
      2 * 1024 * 1024,
      1_024,
      64 * 1024 * 1024,
    ),
    maxProtocolLineBytes: clampInt(
      overrides.maxProtocolLineBytes ?? source.RELAY_MAX_PROTOCOL_LINE_BYTES,
      1024 * 1024,
      4_096,
      16 * 1024 * 1024,
    ),
    probeOnStart: overrides.probeOnStart ?? envBoolean(source.RELAY_PROBE_ON_START, true),
    probeIntervalSec: clampInt(
      overrides.probeIntervalSec ?? source.RELAY_PROBE_INTERVAL_SEC,
      60,
      0,
      86_400,
    ),
    probeTimeoutMs: clampInt(
      overrides.probeTimeoutMs ?? source.RELAY_PROBE_TIMEOUT_MS,
      10_000,
      500,
      120_000,
    ),
    coordinatorEnabled:
      overrides.coordinatorEnabled ??
      envBoolean(source.RELAY_COORDINATOR, true),
    logLevel: overrides.logLevel ?? source.RELAY_LOG_LEVEL ?? 'info',
    authToken: overrides.authToken ?? source.RELAY_AUTH_TOKEN ?? '',
    allowedOrigins: overrides.allowedOrigins ?? (source.RELAY_ALLOWED_ORIGINS ?? 'http://127.0.0.1:5173,http://localhost:5173')
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean),
    orcaAppDataDir,
    orcaHomeDir,
    commandOverrides,
  } satisfies RuntimeEnvironment
  if (!isLoopbackHost(configured.host) && !configured.authToken.trim()) {
    throw new Error(
      `RELAY_HOST=${configured.host} is not a loopback address; set RELAY_AUTH_TOKEN before exposing the control plane beyond 127.0.0.1/localhost.`,
    )
  }
  return configured
}
