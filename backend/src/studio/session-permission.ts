import type { RelayDatabase } from '../db.js'
import type {
  StudioDefaultSessionPermissionState,
  StudioSessionPermissionMode,
} from '../types/studio.js'
import { nowIso } from '../util.js'

export const STUDIO_SESSION_PERMISSION_MODES = [
  'ask',
  'accept_edits',
  'approve_for_me',
  'full_access',
] as const satisfies readonly StudioSessionPermissionMode[]

export interface StudioSessionPermissionRecord {
  mode: StudioSessionPermissionMode
  updatedAt: string | null
}

export function ensureStudioSessionPermissionSchema(db: RelayDatabase): void {
  db.exec(`
CREATE TABLE IF NOT EXISTS studio_session_permissions (
  cid TEXT PRIMARY KEY REFERENCES work_conversations(id) ON DELETE CASCADE,
  mode TEXT NOT NULL CHECK(mode IN ('ask','accept_edits','approve_for_me','full_access')),
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS studio_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`)
}

export function isStudioSessionPermissionMode(value: unknown): value is StudioSessionPermissionMode {
  return (
    typeof value === 'string' &&
    (STUDIO_SESSION_PERMISSION_MODES as readonly string[]).includes(value)
  )
}

export function getStudioSessionPermission(
  db: RelayDatabase,
  cid: string,
): StudioSessionPermissionRecord {
  const row = db
    .prepare('SELECT mode, updated_at FROM studio_session_permissions WHERE cid = ?')
    .get(cid) as { mode?: unknown; updated_at?: unknown } | undefined
  if (!row || !isStudioSessionPermissionMode(row.mode)) {
    return { mode: 'ask', updatedAt: null }
  }
  return {
    mode: row.mode,
    updatedAt: typeof row.updated_at === 'string' ? row.updated_at : null,
  }
}

export function setStudioSessionPermission(
  db: RelayDatabase,
  cid: string,
  mode: StudioSessionPermissionMode,
): StudioSessionPermissionRecord {
  if (!isStudioSessionPermissionMode(mode)) {
    throw new Error(`Invalid Studio session permission mode: ${String(mode)}`)
  }
  const updatedAt = nowIso()
  db.prepare(
    `INSERT INTO studio_session_permissions(cid, mode, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(cid) DO UPDATE SET
       mode = excluded.mode,
       updated_at = excluded.updated_at`,
  ).run(cid, mode, updatedAt)
  return { mode, updatedAt }
}

const DEFAULT_SESSION_PERMISSION_KEY = 'default_session_permission'

export function getStudioDefaultSessionPermission(
  db: RelayDatabase,
): StudioDefaultSessionPermissionState {
  const row = db
    .prepare('SELECT value, updated_at FROM studio_settings WHERE key = ?')
    .get(DEFAULT_SESSION_PERMISSION_KEY) as
    | { value?: unknown; updated_at?: unknown }
    | undefined
  if (!row || !isStudioSessionPermissionMode(row.value)) {
    return { mode: 'ask', updatedAt: null }
  }
  return {
    mode: row.value,
    updatedAt: typeof row.updated_at === 'string' ? row.updated_at : null,
  }
}

export function setStudioDefaultSessionPermission(
  db: RelayDatabase,
  mode: StudioSessionPermissionMode,
): StudioDefaultSessionPermissionState {
  if (!isStudioSessionPermissionMode(mode)) {
    throw new Error(`Invalid Studio default session permission mode: ${String(mode)}`)
  }
  const updatedAt = nowIso()
  db.prepare(
    `INSERT INTO studio_settings(key, value, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET
       value = excluded.value,
       updated_at = excluded.updated_at`,
  ).run(DEFAULT_SESSION_PERMISSION_KEY, mode, updatedAt)
  return { mode, updatedAt }
}
