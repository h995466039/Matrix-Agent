import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { ApiError, notFound } from '../errors.js'
import type { RelayDatabase } from '../db.js'
import { nowIso, sha256 } from '../util.js'
import { ok, parseWith } from '../routes/helpers.js'
import type { RelayServices } from '../routes/types.js'
import { requireStudioConversationRow, withStudioIdempotency } from './http.js'

export const REVIEW_NOTE_MAX_BODY = 4_000
export const REVIEW_NOTE_MAX_PER_CONVERSATION = 200
export const REVIEW_NOTE_MAX_RANGE_LINES = 200
const REVIEW_NOTE_DEFAULT_LIMIT = 200
const REVIEW_NOTE_MAX_LIMIT = 500

type NoteSide = 'old' | 'new'
type NoteState = 'open' | 'resolved'

interface DiffRow {
  oldLine: number | null
  newLine: number | null
  kind: 'context' | 'add' | 'delete'
  text: string
}

interface NoteRow {
  id: string
  conversation_id: string
  project_id: string
  attempt_id: string
  commit_id: string
  path: string
  side: NoteSide
  start_line: number
  end_line: number
  patch_hash: string
  body: string
  state: NoteState
  created_at: string
  updated_at: string
}

interface AttemptRow {
  id: string
  project_id: string
  base_commit: string | null
  head_commit: string | null
  work_conversation_id: string | null
  run_conversation_id: string | null
}

interface ResolvedDiff {
  projectId: string
  commit: string
  baseCommit: string
  patch: string
  hashCandidates: string[]
}

/**
 * Idempotent additive schema for inline Diff review notes. Kept local to the
 * review-notes feature so existing schema versions and business tables are not
 * touched; CREATE ... IF NOT EXISTS makes startup and repeated calls safe.
 */
export function ensureReviewNotesSchema(db: RelayDatabase): void {
  db.exec(`
CREATE TABLE IF NOT EXISTS studio_diff_notes (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES work_conversations(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  commit_id TEXT NOT NULL DEFAULT '',
  path TEXT NOT NULL,
  side TEXT NOT NULL CHECK (side IN ('old','new')),
  start_line INTEGER NOT NULL CHECK (start_line >= 1),
  end_line INTEGER NOT NULL CHECK (end_line >= start_line),
  patch_hash TEXT NOT NULL,
  body TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','resolved')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_studio_diff_notes_cid
  ON studio_diff_notes(conversation_id, created_at, id);
CREATE INDEX IF NOT EXISTS idx_studio_diff_notes_attempt_path
  ON studio_diff_notes(conversation_id, attempt_id, path);
`)
}

function isRepoRelativePath(value: string): boolean {
  if (!value || value.length > 1024) return false
  if (value.includes('\0') || value.includes('\\')) return false
  if (value.startsWith('/')) return false
  if (/^[A-Za-z]:/.test(value)) return false
  if (value.startsWith('~')) return false
  for (const segment of value.split('/')) {
    if (!segment || segment === '.' || segment === '..') return false
  }
  return true
}

function validateNotePath(raw: string): string {
  const value = raw.trim()
  if (isRepoRelativePath(value)) return value
  throw new ApiError(
    400,
    'VALIDATION_ERROR',
    '批注路径必须是仓库内的相对 POSIX 路径。',
    'Review note paths must be repository-relative POSIX paths.',
    { path: raw },
  )
}

function stripPatchPath(raw: string): string {
  let value = raw.trim()
  const tabIndex = value.indexOf('\t')
  if (tabIndex >= 0) value = value.slice(0, tabIndex).trim()
  if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1)
  if (value === '/dev/null') return value
  if (value.startsWith('a/') || value.startsWith('b/')) value = value.slice(2)
  return value
}

/** Same per-file unified diff parser used by the attempt diff endpoint. */
function parseUnifiedPatchRows(patch: string, requestedPath: string): DiffRow[] | null {
  const lines = patch.replace(/\r\n/g, '\n').split('\n')
  const starts: number[] = []
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index]!.startsWith('diff --git ')) starts.push(index)
  }
  const sections: Array<{ lines: string[]; diffLine: string | null }> = []
  if (starts.length > 0) {
    for (let index = 0; index < starts.length; index += 1) {
      const start = starts[index]!
      const end = index + 1 < starts.length ? starts[index + 1]! : lines.length
      sections.push({ lines: lines.slice(start, end), diffLine: lines[start] ?? null })
    }
  } else {
    sections.push({ lines, diffLine: null })
  }
  for (const section of sections) {
    let oldPath: string | null = null
    let newPath: string | null = null
    let headerDiffPath: string | null = null
    if (section.diffLine) {
      const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(section.diffLine)
      if (match) headerDiffPath = stripPatchPath(match[2] ?? '')
    }
    let firstHunk = -1
    for (let index = 0; index < section.lines.length; index += 1) {
      const line = section.lines[index]!
      if (line.startsWith('@@ ')) {
        firstHunk = index
        break
      }
      if (line.startsWith('--- ')) oldPath = stripPatchPath(line.slice(4))
      else if (line.startsWith('+++ ')) newPath = stripPatchPath(line.slice(4))
    }
    const matches =
      oldPath === requestedPath ||
      newPath === requestedPath ||
      headerDiffPath === requestedPath
    if (!matches) continue
    if (firstHunk < 0) return []
    const rows: DiffRow[] = []
    let oldLine = 0
    let newLine = 0
    for (let index = firstHunk; index < section.lines.length; index += 1) {
      const line = section.lines[index]!
      if (line.startsWith('@@ ')) {
        const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line)
        if (match) {
          oldLine = Number(match[1])
          newLine = Number(match[3])
        }
        continue
      }
      if (line.startsWith('\\')) continue
      if (line.startsWith('+')) {
        rows.push({ oldLine: null, newLine, kind: 'add', text: line.slice(1) })
        newLine += 1
      } else if (line.startsWith('-')) {
        rows.push({ oldLine, newLine: null, kind: 'delete', text: line.slice(1) })
        oldLine += 1
      } else if (line.startsWith(' ')) {
        rows.push({ oldLine, newLine, kind: 'context', text: line.slice(1) })
        oldLine += 1
        newLine += 1
      }
    }
    return rows
  }
  return null
}

function requireAttemptForConversation(
  db: RelayDatabase,
  conversationId: string,
  attemptId: string,
): AttemptRow {
  const row = db
    .prepare(
      `SELECT a.id, a.project_id, a.base_commit, a.head_commit, a.work_conversation_id,
              r.work_conversation_id AS run_conversation_id
       FROM run_attempts a LEFT JOIN runs r ON r.id = a.run_id
       WHERE a.id = ?`,
    )
    .get(attemptId) as AttemptRow | undefined
  if (!row) throw notFound('尝试', attemptId)
  if (row.work_conversation_id) {
    if (row.work_conversation_id !== conversationId) throw notFound('尝试', attemptId)
  } else if (row.run_conversation_id !== conversationId) {
    throw notFound('尝试', attemptId)
  }
  return row
}

function requireProjectMember(db: RelayDatabase, conversationId: string, projectId: string): void {
  const row = db
    .prepare(
      'SELECT 1 AS ok FROM work_conversation_members WHERE work_conversation_id = ? AND project_id = ?',
    )
    .get(conversationId, projectId) as { ok: number } | undefined
  if (!row) {
    throw new ApiError(
      422,
      'TARGET_SCOPE_MISMATCH',
      `项目 ${projectId} 不属于当前会话。`,
      `Project ${projectId} is not linked to this conversation.`,
      { conversationId, projectId },
    )
  }
}

function projectPathFor(db: RelayDatabase, projectId: string): string | null {
  const row = db.prepare('SELECT path FROM projects WHERE id = ?').get(projectId) as
    | { path: string }
    | undefined
  return row?.path ?? null
}

function readEvidencePatch(
  db: RelayDatabase,
  conversationId: string,
  attempt: AttemptRow,
  requestedPath: string,
): { patch: string; patchHash: string | null; checksum: string | null; commit: string | null; baseCommit: string | null; projectId: string | null } | null {
  const evidence = db
    .prepare(
      `SELECT * FROM studio_evidence
       WHERE cid = ? AND attempt_id = ? AND kind = 'diff'
       ORDER BY CASE WHEN path = ? THEN 0 ELSE 1 END, created_at DESC, rowid DESC
       LIMIT 1`,
    )
    .get(conversationId, attempt.id, requestedPath) as
    | {
        project_id: string
        commit_id: string
        checksum: string
        storage_key: string
        metadata_json: string
        expires_at: string | null
      }
    | undefined
  if (!evidence) return null
  if (evidence.expires_at && evidence.expires_at < nowIso()) return null
  let metadata: Record<string, unknown> = {}
  try {
    const parsed = JSON.parse(evidence.metadata_json) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      metadata = parsed as Record<string, unknown>
    }
  } catch {
    metadata = {}
  }
  let patch = typeof metadata.patch === 'string' ? metadata.patch : ''
  if (!patch.trim()) {
    const rawKey = evidence.storage_key.trim()
    if (!rawKey || rawKey.includes('\0')) return null
    let resolved: string | null = null
    if (path.isAbsolute(rawKey)) {
      resolved = path.resolve(rawKey)
    } else {
      const projectPath = projectPathFor(db, evidence.project_id)
      if (projectPath) {
        const candidate = path.resolve(projectPath, rawKey)
        const relative = path.relative(projectPath, candidate)
        if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) {
          resolved = candidate
        }
      }
    }
    if (!resolved) return null
    try {
      const stat = fs.lstatSync(resolved)
      if (stat.isSymbolicLink() || !stat.isFile()) return null
      patch = fs.readFileSync(resolved, 'utf8')
    } catch {
      return null
    }
  }
  if (!patch.trim()) return null
  return {
    patch,
    patchHash: typeof metadata.patchHash === 'string' ? metadata.patchHash : null,
    checksum: evidence.checksum || null,
    commit:
      typeof metadata.commit === 'string'
        ? metadata.commit
        : evidence.commit_id || null,
    baseCommit: typeof metadata.baseCommit === 'string' ? metadata.baseCommit : null,
    projectId: evidence.project_id || null,
  }
}

function resolveDiff(
  db: RelayDatabase,
  conversationId: string,
  attempt: AttemptRow,
  requestedPath: string,
): ResolvedDiff | null {
  const items = db
    .prepare(
      `SELECT id, seq, source_type, source_id, source_key, body, payload_json, created_at
       FROM work_conversation_items
       WHERE work_conversation_id = ? AND kind = 'change'
         AND (source_id = ? OR json_extract(payload_json, '$.attemptId') = ?)
       ORDER BY seq DESC, rowid DESC`,
    )
    .all(conversationId, attempt.id, attempt.id) as Array<{ payload_json: string }>

  for (const item of items) {
    let payload: Record<string, unknown> = {}
    try {
      const parsed = JSON.parse(item.payload_json) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        payload = parsed as Record<string, unknown>
      }
    } catch {
      payload = {}
    }
    if (typeof payload.patch !== 'string' || !payload.patch.trim()) continue
    const patch = payload.patch
    const candidates: string[] = []
    if (typeof payload.patchHash === 'string' && payload.patchHash) candidates.push(payload.patchHash)
    candidates.push(sha256(patch))
    return {
      projectId:
        (typeof payload.projectId === 'string' && payload.projectId) || attempt.project_id,
      commit:
        (typeof payload.commit === 'string' && payload.commit) ||
        attempt.head_commit ||
        '',
      baseCommit:
        (typeof payload.baseCommit === 'string' && payload.baseCommit) ||
        attempt.base_commit ||
        '',
      patch,
      hashCandidates: [...new Set(candidates)],
    }
  }

  const evidence = readEvidencePatch(db, conversationId, attempt, requestedPath)
  if (!evidence) return null
  const candidates: string[] = []
  if (evidence.checksum) candidates.push(evidence.checksum)
  if (evidence.patchHash) candidates.push(evidence.patchHash)
  candidates.push(sha256(evidence.patch))
  return {
    projectId: evidence.projectId || attempt.project_id,
    commit: evidence.commit || attempt.head_commit || '',
    baseCommit: evidence.baseCommit || attempt.base_commit || '',
    patch: evidence.patch,
    hashCandidates: [...new Set(candidates)],
  }
}

function lineAvailable(rows: DiffRow[], side: NoteSide, line: number): boolean {
  for (const row of rows) {
    const value = side === 'old' ? row.oldLine : row.newLine
    if (value === line) return true
  }
  return false
}

function validateLineRange(
  rows: DiffRow[],
  side: NoteSide,
  startLine: number,
  endLine: number,
  pathValue: string,
): void {
  if (startLine < 1 || endLine < startLine) {
    throw new ApiError(
      400,
      'VALIDATION_ERROR',
      '批注行范围无效：起始行必须大于等于 1 且不大于结束行。',
      'Invalid note line range: startLine must be >= 1 and <= endLine.',
      { path: pathValue, side, startLine, endLine },
    )
  }
  if (endLine - startLine + 1 > REVIEW_NOTE_MAX_RANGE_LINES) {
    throw new ApiError(
      400,
      'VALIDATION_ERROR',
      `批注行范围最多 ${REVIEW_NOTE_MAX_RANGE_LINES} 行。`,
      `A review note can cover at most ${REVIEW_NOTE_MAX_RANGE_LINES} lines.`,
      { path: pathValue, side, startLine, endLine, maxLines: REVIEW_NOTE_MAX_RANGE_LINES },
    )
  }
  for (let line = startLine; line <= endLine; line += 1) {
    if (!lineAvailable(rows, side, line)) {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        `批注行号 ${line} 不在该文件 Diff 的${side === 'old' ? '旧' : '新'}行范围内。`,
        `Review note line ${line} is not present on the ${side} side of this file diff.`,
        { path: pathValue, side, line, startLine, endLine },
      )
    }
  }
}

function rangeStillValid(rows: DiffRow[], side: NoteSide, startLine: number, endLine: number): boolean {
  if (startLine < 1 || endLine < startLine) return false
  if (endLine - startLine + 1 > REVIEW_NOTE_MAX_RANGE_LINES) return false
  for (let line = startLine; line <= endLine; line += 1) {
    if (!lineAvailable(rows, side, line)) return false
  }
  return true
}

interface SerializedNote {
  id: string
  conversationId: string
  projectId: string
  attemptId: string
  commit: string
  path: string
  side: NoteSide
  startLine: number
  endLine: number
  patchHash: string
  body: string
  state: NoteState
  createdAt: string
  updatedAt: string
  currentPatchHash: string | null
  stale: boolean
  staleReason: string | null
}

interface StaleInfo {
  currentPatchHash: string | null
  stale: boolean
  staleReason: string | null
}

interface DiffLookup {
  diff: ResolvedDiff | null
  rows: DiffRow[] | null
}

function computeStale(db: RelayDatabase, conversationId: string, note: NoteRow, cache: Map<string, DiffLookup>): StaleInfo {
  const key = `${note.attempt_id}|${note.path}`
  let lookup = cache.get(key)
  if (!lookup) {
    let attempt: AttemptRow | null = null
    try {
      attempt = requireAttemptForConversation(db, conversationId, note.attempt_id)
    } catch {
      attempt = null
    }
    if (!attempt) {
      lookup = { diff: null, rows: null }
    } else {
      const diff = resolveDiff(db, conversationId, attempt, note.path)
      const rows = diff ? parseUnifiedPatchRows(diff.patch, note.path) : null
      lookup = { diff, rows }
    }
    cache.set(key, lookup)
  }
  if (!lookup.diff) {
    return { currentPatchHash: null, stale: true, staleReason: 'diff_unavailable' }
  }
  const currentPatchHash = lookup.diff.hashCandidates[0] ?? null
  if (!lookup.diff.hashCandidates.includes(note.patch_hash)) {
    return { currentPatchHash, stale: true, staleReason: 'patch_changed' }
  }
  if (lookup.rows === null) {
    return { currentPatchHash, stale: true, staleReason: 'path_missing' }
  }
  if (!rangeStillValid(lookup.rows, note.side, note.start_line, note.end_line)) {
    return { currentPatchHash, stale: true, staleReason: 'lines_missing' }
  }
  return { currentPatchHash, stale: false, staleReason: null }
}

function serializeNote(note: NoteRow, stale: StaleInfo): SerializedNote {
  return {
    id: note.id,
    conversationId: note.conversation_id,
    projectId: note.project_id,
    attemptId: note.attempt_id,
    commit: note.commit_id,
    path: note.path,
    side: note.side,
    startLine: Number(note.start_line),
    endLine: Number(note.end_line),
    patchHash: note.patch_hash,
    body: note.body,
    state: note.state,
    createdAt: note.created_at,
    updatedAt: note.updated_at,
    currentPatchHash: stale.currentPatchHash,
    stale: stale.stale,
    staleReason: stale.staleReason,
  }
}

const noteSideSchema = z.enum(['old', 'new'])
const noteStateSchema = z.enum(['open', 'resolved'])

const createNoteSchema = z
  .object({
    projectId: z.string().trim().min(1).max(128),
    attemptId: z.string().trim().min(1).max(128),
    commit: z.string().trim().max(128).optional(),
    path: z.string().trim().min(1).max(1024),
    side: noteSideSchema,
    startLine: z.coerce.number().int().min(1).max(2_000_000),
    endLine: z.coerce.number().int().min(1).max(2_000_000),
    patchHash: z.string().trim().min(1).max(128),
    body: z.string().trim().min(1).max(REVIEW_NOTE_MAX_BODY),
  })
  .strict()

const updateNoteSchema = z
  .object({
    body: z.string().trim().min(1).max(REVIEW_NOTE_MAX_BODY).optional(),
    state: noteStateSchema.optional(),
  })
  .strict()
  .refine((value) => value.body !== undefined || value.state !== undefined, {
    message: 'At least one of body or state is required.',
  })

const listNotesQuerySchema = z
  .object({
    attemptId: z.string().trim().min(1).max(128).optional(),
    projectId: z.string().trim().min(1).max(128).optional(),
    path: z.string().trim().min(1).max(1024).optional(),
    state: noteStateSchema.optional(),
    limit: z.coerce.number().int().min(1).max(REVIEW_NOTE_MAX_LIMIT).optional(),
  })
  .strict()

type CreateNoteInput = z.infer<typeof createNoteSchema>
type UpdateNoteInput = z.infer<typeof updateNoteSchema>
type ListNotesQuery = z.infer<typeof listNotesQuerySchema>

export interface ReviewNotesSummary {
  total: number
  unresolved: number
  resolved: number
  stale: number
}

export class StudioReviewNotesService {
  private readonly db: RelayDatabase

  constructor(db: RelayDatabase) {
    this.db = db
    ensureReviewNotesSchema(db)
  }

  list(
    conversationId: string,
    query: ListNotesQuery,
  ): {
    conversationId: string
    notes: SerializedNote[]
    summary: ReviewNotesSummary
  } {
    requireStudioConversationRow(this.db, conversationId)
    const rows = this.db
      .prepare(
        `SELECT * FROM studio_diff_notes
         WHERE conversation_id = ?
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(conversationId) as unknown as NoteRow[]
    const cache = new Map<string, DiffLookup>()
    const all = rows.map((row) => serializeNote(row, computeStale(this.db, conversationId, row, cache)))
    const summary: ReviewNotesSummary = {
      total: all.length,
      unresolved: all.filter((note) => note.state === 'open').length,
      resolved: all.filter((note) => note.state === 'resolved').length,
      stale: all.filter((note) => note.stale).length,
    }
    const limit = query.limit ?? REVIEW_NOTE_DEFAULT_LIMIT
    const filtered = all.filter((note) => {
      if (query.attemptId && note.attemptId !== query.attemptId) return false
      if (query.projectId && note.projectId !== query.projectId) return false
      if (query.path && note.path !== query.path) return false
      if (query.state && note.state !== query.state) return false
      return true
    })
    return { conversationId, notes: filtered.slice(0, limit), summary }
  }

  create(conversationId: string, input: CreateNoteInput): SerializedNote {
    requireStudioConversationRow(this.db, conversationId)
    const attempt = requireAttemptForConversation(this.db, conversationId, input.attemptId)
    const projectId = input.projectId
    requireProjectMember(this.db, conversationId, projectId)
    const diff = resolveDiff(this.db, conversationId, attempt, input.path)
    if (!diff) {
      throw new ApiError(
        422,
        'EVIDENCE_NOT_READY',
        '该尝试没有可用的 Diff 证据，无法添加批注。',
        'This attempt has no usable diff evidence to annotate.',
        { conversationId, attemptId: input.attemptId, path: input.path },
      )
    }
    if (diff.projectId !== projectId || attempt.project_id !== projectId) {
      throw new ApiError(
        422,
        'TARGET_SCOPE_MISMATCH',
        `项目 ${projectId} 与尝试或 Diff 所属项目不一致。`,
        `Project ${projectId} does not match the attempt or diff project.`,
        { conversationId, attemptId: input.attemptId, projectId, resolvedProjectId: diff.projectId },
      )
    }
    if (input.commit && diff.commit && input.commit !== diff.commit) {
      throw new ApiError(
        409,
        'STALE_REFERENCE',
        '提交已变化，请重新加载 Diff 后再添加批注。',
        'The commit changed; reload the diff before adding a note.',
        {
          attemptId: input.attemptId,
          path: input.path,
          commit: input.commit,
          currentCommit: diff.commit,
        },
      )
    }
    const normalizedPath = validateNotePath(input.path)
    const rows = parseUnifiedPatchRows(diff.patch, normalizedPath)
    if (rows === null) {
      throw new ApiError(
        422,
        'TARGET_SCOPE_MISMATCH',
        `路径 ${normalizedPath} 不在该尝试的 Diff 中。`,
        `Path ${normalizedPath} is not part of this attempt diff.`,
        { conversationId, attemptId: input.attemptId, path: normalizedPath },
      )
    }
    if (!diff.hashCandidates.includes(input.patchHash)) {
      throw new ApiError(
        409,
        'STALE_REFERENCE',
        '补丁摘要已变化，请重新加载 Diff 后再添加批注。',
        'The patch hash is stale; reload the diff before adding a note.',
        {
          attemptId: input.attemptId,
          path: normalizedPath,
          patchHash: input.patchHash,
          currentPatchHash: diff.hashCandidates[0] ?? null,
        },
      )
    }
    validateLineRange(rows, input.side, input.startLine, input.endLine, normalizedPath)
    const count = this.db
      .prepare('SELECT COUNT(*) AS count FROM studio_diff_notes WHERE conversation_id = ?')
      .get(conversationId) as { count: number | bigint }
    if (Number(count.count) >= REVIEW_NOTE_MAX_PER_CONVERSATION) {
      throw new ApiError(
        422,
        'REQUEST_TOO_LARGE',
        `每个会话最多保存 ${REVIEW_NOTE_MAX_PER_CONVERSATION} 条批注。`,
        `At most ${REVIEW_NOTE_MAX_PER_CONVERSATION} review notes can be stored per conversation.`,
        { conversationId, limit: REVIEW_NOTE_MAX_PER_CONVERSATION },
      )
    }
    const now = nowIso()
    const id = `RN-${randomUUID()}`
    this.db
      .prepare(
        `INSERT INTO studio_diff_notes(
           id, conversation_id, project_id, attempt_id, commit_id, path, side,
           start_line, end_line, patch_hash, body, state, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
      )
      .run(
        id,
        conversationId,
        projectId,
        input.attemptId,
        diff.commit,
        normalizedPath,
        input.side,
        input.startLine,
        input.endLine,
        input.patchHash,
        input.body.trim(),
        now,
        now,
      )
    const row = this.db.prepare('SELECT * FROM studio_diff_notes WHERE id = ?').get(id) as unknown as NoteRow
    const stale = computeStale(this.db, conversationId, row, new Map())
    return serializeNote(row, stale)
  }

  update(conversationId: string, noteId: string, input: UpdateNoteInput): SerializedNote {
    requireStudioConversationRow(this.db, conversationId)
    const existing = this.requireNote(conversationId, noteId)
    const body = input.body !== undefined ? input.body.trim() : existing.body
    const state = input.state ?? existing.state
    const now = nowIso()
    this.db
      .prepare(
        `UPDATE studio_diff_notes
         SET body = ?, state = ?, updated_at = ?
         WHERE id = ? AND conversation_id = ?`,
      )
      .run(body, state, now, noteId, conversationId)
    const row = this.db.prepare('SELECT * FROM studio_diff_notes WHERE id = ?').get(noteId) as unknown as NoteRow
    const stale = computeStale(this.db, conversationId, row, new Map())
    return serializeNote(row, stale)
  }

  remove(conversationId: string, noteId: string): { id: string; deleted: true } {
    requireStudioConversationRow(this.db, conversationId)
    this.requireNote(conversationId, noteId)
    this.db
      .prepare('DELETE FROM studio_diff_notes WHERE id = ? AND conversation_id = ?')
      .run(noteId, conversationId)
    return { id: noteId, deleted: true }
  }

  private requireNote(conversationId: string, noteId: string): NoteRow {
    const row = this.db
      .prepare('SELECT * FROM studio_diff_notes WHERE id = ? AND conversation_id = ?')
      .get(noteId, conversationId) as unknown as NoteRow | undefined
    if (!row) throw notFound('批注', noteId)
    return row
  }
}

function requireOperator(request: FastifyRequest): void {
  const role = request.relayAuth?.role
  if (role === 'operator') return
  throw new ApiError(
    403,
    'PATH_NOT_ALLOWED',
    '仅本地操作员可以写入或删除 Diff 批注。',
    'Only the local operator can create, update or delete diff review notes.',
  )
}

export function registerStudioReviewNotesRoutes(
  app: FastifyInstance,
  services: RelayServices,
  prefix: string,
): void {
  ensureReviewNotesSchema(services.db)
  const service = new StudioReviewNotesService(services.db)

  app.get(`${prefix}/studio/conversations/:id/review-notes`, async (request, reply) => {
    const { id } = request.params as { id: string }
    const query = parseWith(listNotesQuerySchema, request.query)
    reply.header('Cache-Control', 'no-store')
    return ok(service.list(id, query))
  })

  app.post(`${prefix}/studio/conversations/:id/review-notes`, async (request, reply) => {
    requireOperator(request)
    const { id } = request.params as { id: string }
    return withStudioIdempotency(request, reply, services.db, 201, () => {
      const body = parseWith(createNoteSchema, request.body)
      return service.create(id, body)
    })
  })

  app.patch(`${prefix}/studio/conversations/:id/review-notes/:noteId`, async (request, reply) => {
    requireOperator(request)
    const { id, noteId } = request.params as { id: string; noteId: string }
    return withStudioIdempotency(request, reply, services.db, 200, () => {
      const body = parseWith(updateNoteSchema, request.body)
      return service.update(id, noteId, body)
    })
  })

  app.delete(`${prefix}/studio/conversations/:id/review-notes/:noteId`, async (request, reply) => {
    requireOperator(request)
    const { id, noteId } = request.params as { id: string; noteId: string }
    return withStudioIdempotency(request, reply, services.db, 200, () => {
      return service.remove(id, noteId)
    })
  })
}
