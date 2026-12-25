import { randomBytes } from 'node:crypto'
import type { RelayDatabase } from '../db.js'
import { ApiError } from '../errors.js'
import { nowIso, sha256 } from '../util.js'

export interface SessionTokenRecord {
  token_hash: string
  session_id: string
  run_id: string | null
  scopes_json: string
  created_at: string
  expires_at: string | null
  revoked_at: string | null
}

/** Issue a per-session control token. Only its SHA-256 hash is persisted. */
export function issueSessionControlToken(
  db: RelayDatabase,
  input: { sessionId: string; runId?: string | null; scopes?: string[]; expiresAt?: string | null },
): { rawToken: string; tokenHash: string } {
  const rawToken = `mst_${randomBytes(32).toString('base64url')}`
  const tokenHash = sha256(rawToken)
  const now = nowIso()
  db.prepare(
    `INSERT INTO studio_agent_session_tokens(token_hash, session_id, run_id, scopes_json, created_at, expires_at, revoked_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL)`,
  ).run(
    tokenHash,
    input.sessionId,
    input.runId ?? null,
    JSON.stringify(input.scopes ?? ['self']),
    now,
    input.expiresAt ?? null,
  )
  db.prepare(
    'UPDATE studio_agent_sessions SET control_token_hash = ?, updated_at = ? WHERE id = ?',
  ).run(tokenHash, now, input.sessionId)
  return { rawToken, tokenHash }
}

export function lookupSessionToken(db: RelayDatabase, rawToken: string): SessionTokenRecord | undefined {
  if (!rawToken) return undefined
  const hash = sha256(rawToken.trim())
  const row = db
    .prepare('SELECT * FROM studio_agent_session_tokens WHERE token_hash = ?')
    .get(hash) as SessionTokenRecord | undefined
  if (!row) return undefined
  if (row.revoked_at) return undefined
  if (row.expires_at && Date.parse(row.expires_at) <= Date.now()) return undefined
  return row
}

/** True when the raw token has ever been issued as a session control token (even revoked). */
export function isKnownSessionToken(db: RelayDatabase, rawToken: string): boolean {
  if (!rawToken) return false
  const hash = sha256(rawToken.trim())
  const row = db
    .prepare('SELECT 1 AS ok FROM studio_agent_session_tokens WHERE token_hash = ?')
    .get(hash) as { ok: number } | undefined
  return Boolean(row)
}

export function revokeSessionTokens(db: RelayDatabase, sessionId: string, hashes?: string[]): void {
  const now = nowIso()
  if (hashes && hashes.length > 0) {
    const stmt = db.prepare(
      'UPDATE studio_agent_session_tokens SET revoked_at = ? WHERE session_id = ? AND token_hash = ? AND revoked_at IS NULL',
    )
    for (const hash of hashes) stmt.run(now, sessionId, hash)
    return
  }
  db.prepare(
    'UPDATE studio_agent_session_tokens SET revoked_at = ? WHERE session_id = ? AND revoked_at IS NULL',
  ).run(now, sessionId)
}

export function tokenScopes(row: SessionTokenRecord): string[] {
  try {
    const parsed = JSON.parse(row.scopes_json) as unknown
    if (Array.isArray(parsed)) return parsed.filter((entry): entry is string => typeof entry === 'string')
  } catch {
    // ignore malformed stored scopes
  }
  return ['self']
}

export function requireSessionToken(db: RelayDatabase, rawToken: string): SessionTokenRecord {
  const row = lookupSessionToken(db, rawToken)
  if (!row) {
    throw new ApiError(
      401,
      'UNAUTHORIZED',
      '缺少或无效的会话控制令牌。',
      'Missing or invalid session control token.',
    )
  }
  return row
}
