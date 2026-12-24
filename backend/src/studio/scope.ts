import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { RelayDatabase } from '../db.js'
import type { EventBus } from '../events.js'
import { ApiError, notFound, type ErrorCode } from '../errors.js'
import { isInside, makeId, nowIso, parseJson, sha256 } from '../util.js'
import { ok, parseWith } from '../routes/helpers.js'
import type { RelayServices } from '../routes/types.js'
import type { WorkConversation, WorkConversationItem } from '../types/work-conversation.js'
import type { WorkConversationService } from '../work-conversation/service.js'
import { requireStudioConversationRow, withStudioIdempotency } from './http.js'
import {
  ConversationJournal,
  latestActiveHold,
  mapConversation,
  type ConversationRow,
  type ItemRow,
} from '../work-conversation/store.js'

const EVIDENCE_MAX_BYTES = 256 * 1024
const EVIDENCE_FILES_DEFAULT_LIMIT = 50
const EVIDENCE_FILE_DEFAULT_LIMIT = 200
const DIFF_DEFAULT_LIMIT = 200
const RECORDS_DEFAULT_LIMIT = 100
// Recorded-attempt blob fallback is bounded so a huge object cannot exhaust
// memory; requested line slices still enforce EVIDENCE_MAX_BYTES separately.
const EVIDENCE_BLOB_READ_MAX_BYTES = 4 * 1024 * 1024
const EVIDENCE_GIT_TIMEOUT_MS = 10_000
const EVIDENCE_COMMIT_REF_PATTERN = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i

export interface StudioScopeServiceDeps {
  db: RelayDatabase
  events: EventBus
  conversations?: WorkConversationService
}

interface EvidenceRow {
  id: string
  cid: string
  project_id: string
  attempt_id: string | null
  kind: 'file' | 'diff' | 'records'
  commit_id: string
  path: string
  checksum: string
  storage_key: string
  metadata_json: string
  created_at: string
  expires_at: string | null
}

interface PlanRow {
  id: string
  mission_id: string
  version: number
  state: string
  summary: string
  created_by: string
  created_at: string
  updated_at: string
}

interface AuthorizationRow {
  id: string
  work_conversation_id: string
  mission_id: string
  plan_id: string
  plan_version: number
  digest: string
  scope_json: string
  authorized_at: string
}

interface AttemptRow {
  id: string
  run_id: string
  attempt_no: number
  work_conversation_id: string | null
  project_id: string
  outcome: string
  base_commit: string
  head_commit: string | null
  recovery_review_state: string
  run_conversation_id?: string | null
}

interface RunRow {
  id: string
  mission_id: string
  project_id: string
  step_id: string | null
  work_conversation_id: string | null
}

interface MissionStepRow {
  id: string
  mission_id: string
  plan_id: string
  project_id: string
  title: string
  state: string
  access: string | null
  acceptance_state: string
  run_id: string | null
}

interface ChangeItemRow {
  id: string
  seq: number
  source_type: string
  source_id: string | null
  source_key: string
  body: string | null
  payload_json: string
  created_at: string
}

interface ActivityItemRow {
  seq: number
  source_type: string
  source_id: string | null
  source_key: string
  body: string | null
  payload_json: string
  created_at: string
}

interface AttemptStepRow {
  step_index: number
  step_key: string
  label: string
  state: string
  summary: string
  started_at: string
  ended_at: string | null
}

interface EvidenceFileItem {
  path: string
  sizeBytes: number | null
  binary: boolean
  change: string | null
}

interface DiffPatchData {
  patch: string
  patchHash: string | null
  baseCommit: string | null
  commit: string | null
  projectId: string | null
}

interface RecordedEvidenceFile {
  attemptId: string
  deleted: boolean
  binary: boolean
}

export interface EvidenceFilesQuery {
  projectId: string
  commit: string
  attemptId?: string
  prefix?: string
  cursor?: number
  limit?: number
}

export interface EvidenceFileQuery {
  projectId: string
  commit: string
  path: string
  startLine?: number
  limit?: number
}

export interface AttemptDiffQuery {
  path: string
  patchHash: string
  cursor?: number
  limit?: number
}

export interface AttemptRecordsQuery {
  after?: number
  limit?: number
}

export interface PlanReturnBody {
  expectedConversationRevision: number
  planVersion: number
  digest: string
  reason: string
}

export interface AttemptRetryBody {
  expectedConversationRevision: number
  stepId: string
  planId: string
  planVersion: number
  digest: string
  reason: string
}

interface DiffRow {
  oldLine: number | null
  newLine: number | null
  kind: 'context' | 'add' | 'delete'
  text: string
}

interface AttemptRecord {
  seq: number
  at: string
  kind: 'tool' | 'log' | 'check'
  tool: string | null
  command: string | null
  stream: 'stdout' | 'stderr' | null
  text: string
  exitCode: number | null
  durationMs: number | null
}

interface RecordDraft extends Omit<AttemptRecord, 'seq'> {
  order: number
}

function evidenceExpired(details: Record<string, unknown>): ApiError {
  return new ApiError(
    410,
    'EVIDENCE_EXPIRED',
    '该证据快照已清理或不可用，请重新获取。',
    'This evidence snapshot has expired or is unavailable; fetch it again.',
    details,
  )
}

function evidenceTooLarge(maxBytes: number, actualBytes: number): ApiError {
  return new ApiError(
    413,
    'EVIDENCE_TOO_LARGE' as ErrorCode,
    '证据内容超过 256 KiB 上限，请缩小读取范围。',
    'Evidence content exceeds the 256 KiB limit; request a smaller range.',
    { maxBytes, actualBytes },
  )
}

function isRepoRelativePath(value: string): boolean {
  if (!value || value.length > 1024) return false
  if (value.includes('\0') || value.includes('\\')) return false
  if (value.startsWith('/')) return false
  if (/^[A-Za-z]:/.test(value)) return false
  if (value.startsWith('~')) return false
  const segments = value.split('/')
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..') return false
  }
  return true
}

function validateRepoRelativePath(raw: string): string {
  const value = raw.trim()
  if (isRepoRelativePath(value)) return value
  throw new ApiError(
    400,
    'VALIDATION_ERROR',
    '证据路径必须是仓库内的相对 POSIX 路径。',
    'Evidence paths must be repository-relative POSIX paths.',
    { path: raw },
  )
}

function splitFileLines(text: string): string[] {
  if (text.length === 0) return []
  const lines = text.split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

function stringValue(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null
}

function numberValue(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function integerValue(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : null
}

function stripPatchPath(raw: string): string {
  let value = raw.trim()
  const tabIndex = value.indexOf('\t')
  if (tabIndex >= 0) value = value.slice(0, tabIndex).trim()
  if (value.startsWith('"') && value.endsWith('"')) {
    value = value.slice(1, -1)
  }
  if (value === '/dev/null') return value
  if (value.startsWith('a/') || value.startsWith('b/')) value = value.slice(2)
  return value
}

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

export class StudioScopeService {
  private readonly db: RelayDatabase
  private readonly events: EventBus
  private readonly journal: ConversationJournal
  private readonly conversations?: WorkConversationService

  constructor(deps: StudioScopeServiceDeps) {
    this.db = deps.db
    this.events = deps.events
    this.journal = new ConversationJournal(deps.db, deps.events)
    this.conversations = deps.conversations
  }

  evidenceFiles(
    conversationId: string,
    query: EvidenceFilesQuery,
  ): {
    projectId: string
    commit: string
    items: EvidenceFileItem[]
    nextCursor: string | null
  } {
    requireStudioConversationRow(this.db, conversationId)
    this.requireProjectMember(conversationId, query.projectId)
    const projectPath = this.projectPathFor(query.projectId)
    let files = this.evidenceFilesFromEvidence(conversationId, query, projectPath)
    if (files.length === 0) files = this.evidenceFilesFromChanges(conversationId, query)
    if (query.prefix) files = files.filter((file) => file.path.startsWith(query.prefix!))
    files.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
    const limit = query.limit ?? EVIDENCE_FILES_DEFAULT_LIMIT
    const offset = query.cursor ?? 0
    const items = files.slice(offset, offset + limit)
    const nextCursor = offset + limit < files.length ? String(offset + limit) : null
    return { projectId: query.projectId, commit: query.commit, items, nextCursor }
  }

  evidenceFile(
    conversationId: string,
    query: EvidenceFileQuery,
  ): {
    projectId: string
    path: string
    commit: string
    lines: Array<{ number: number; text: string }>
    nextLine: number | null
    truncated: boolean
    checksumSha256: string
  } {
    requireStudioConversationRow(this.db, conversationId)
    this.requireProjectMember(conversationId, query.projectId)
    const normalizedPath = validateRepoRelativePath(query.path)
    const row = this.db
      .prepare(
        `SELECT * FROM studio_evidence
         WHERE cid = ? AND project_id = ? AND commit_id = ? AND path = ? AND kind IN ('file','diff')
         ORDER BY CASE kind WHEN 'file' THEN 0 ELSE 1 END, created_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get(conversationId, query.projectId, query.commit, normalizedPath) as unknown as
      | EvidenceRow
      | undefined
    if (!row) {
      return this.evidenceFileFromRecordedChange(conversationId, query, normalizedPath)
    }
    if (row.expires_at && row.expires_at < nowIso()) {
      throw evidenceExpired({
        evidenceId: row.id,
        projectId: query.projectId,
        commit: query.commit,
        path: normalizedPath,
        reason: 'expired',
      })
    }
    const projectPath = this.projectPathFor(query.projectId)
    const { buffer, checksumSha256 } = this.readEvidenceBuffer(row, projectPath)
    if (buffer.includes(0)) {
      throw new ApiError(
        422,
        'CAPABILITY_UNSUPPORTED',
        '二进制证据文件不能按文本读取。',
        'Binary evidence files cannot be read as text.',
        { evidenceId: row.id, path: normalizedPath },
      )
    }
    const normalizedText = buffer.toString('utf8').replace(/\r\n/g, '\n')
    const lines = splitFileLines(normalizedText)
    const startLine = query.startLine ?? 1
    const limit = query.limit ?? EVIDENCE_FILE_DEFAULT_LIMIT
    const startIndex = startLine - 1
    const endIndex = Math.min(lines.length, startIndex + limit)
    const slice = startIndex < lines.length && startIndex < endIndex ? lines.slice(startIndex, endIndex) : []
    const sliceBytes = Buffer.byteLength(slice.join('\n'), 'utf8')
    if (sliceBytes > EVIDENCE_MAX_BYTES) throw evidenceTooLarge(EVIDENCE_MAX_BYTES, sliceBytes)
    const truncated = endIndex < lines.length
    const nextLine = truncated ? endIndex + 1 : null
    return {
      projectId: query.projectId,
      path: normalizedPath,
      commit: query.commit,
      lines: slice.map((text, index) => ({ number: startLine + index, text })),
      nextLine,
      truncated,
      checksumSha256,
    }
  }

  /**
   * Delivered execute attempts persist changed paths in their `attempt_change`
   * item and the resulting commit in `run_attempts.head_commit`; no per-file
   * `studio_evidence` snapshot is written for them. Serve such files from the
   * recorded commit blob only, after checking this conversation/project owns
   * that attempt, commit and changed path. Never read the working tree or
   * bypass an existing (possibly expired) evidence row.
   */
  private evidenceFileFromRecordedChange(
    conversationId: string,
    query: EvidenceFileQuery,
    normalizedPath: string,
  ): {
    projectId: string
    path: string
    commit: string
    lines: Array<{ number: number; text: string }>
    nextLine: number | null
    truncated: boolean
    checksumSha256: string
  } {
    const recorded = this.recordedEvidenceFile(
      conversationId,
      query.projectId,
      query.commit,
      normalizedPath,
    )
    if (!recorded) {
      throw evidenceExpired({
        projectId: query.projectId,
        commit: query.commit,
        path: normalizedPath,
        reason: 'not_recorded_in_attempt',
      })
    }
    if (recorded.deleted) {
      throw evidenceExpired({
        projectId: query.projectId,
        commit: query.commit,
        path: normalizedPath,
        attemptId: recorded.attemptId,
        reason: 'deleted',
      })
    }
    const projectPath = this.projectPathFor(query.projectId)
    if (!projectPath || !EVIDENCE_COMMIT_REF_PATTERN.test(query.commit)) {
      throw evidenceExpired({
        projectId: query.projectId,
        commit: query.commit,
        path: normalizedPath,
        attemptId: recorded.attemptId,
        reason: 'commit_unavailable',
      })
    }
    const blob = this.readRecordedCommitBlob(projectPath, query.projectId, query.commit, normalizedPath)
    if (!blob) {
      throw evidenceExpired({
        projectId: query.projectId,
        commit: query.commit,
        path: normalizedPath,
        attemptId: recorded.attemptId,
        reason: 'blob_missing',
      })
    }
    if (recorded.binary || blob.buffer.includes(0)) {
      throw new ApiError(
        422,
        'CAPABILITY_UNSUPPORTED',
        '二进制证据文件不能按文本读取。',
        'Binary evidence files cannot be read as text.',
        { projectId: query.projectId, path: normalizedPath, commit: query.commit, attemptId: recorded.attemptId },
      )
    }
    const normalizedText = blob.buffer.toString('utf8').replace(/\r\n/g, '\n')
    const lines = splitFileLines(normalizedText)
    const startLine = query.startLine ?? 1
    const limit = query.limit ?? EVIDENCE_FILE_DEFAULT_LIMIT
    const startIndex = startLine - 1
    const endIndex = Math.min(lines.length, startIndex + limit)
    const slice = startIndex < lines.length && startIndex < endIndex ? lines.slice(startIndex, endIndex) : []
    const sliceBytes = Buffer.byteLength(slice.join('\n'), 'utf8')
    if (sliceBytes > EVIDENCE_MAX_BYTES) throw evidenceTooLarge(EVIDENCE_MAX_BYTES, sliceBytes)
    const truncated = endIndex < lines.length
    return {
      projectId: query.projectId,
      path: normalizedPath,
      commit: query.commit,
      lines: slice.map((text, index) => ({ number: startLine + index, text })),
      nextLine: truncated ? endIndex + 1 : null,
      truncated,
      checksumSha256: blob.checksumSha256,
    }
  }

  private recordedEvidenceFile(
    conversationId: string,
    projectId: string,
    commit: string,
    normalizedPath: string,
  ): RecordedEvidenceFile | null {
    if (!EVIDENCE_COMMIT_REF_PATTERN.test(commit)) return null
    const attempts = this.db
      .prepare(
        `SELECT a.*, r.work_conversation_id AS run_conversation_id
         FROM run_attempts a LEFT JOIN runs r ON r.id = a.run_id
         WHERE a.project_id = ? AND a.head_commit = ?
           AND (a.work_conversation_id = ? OR (a.work_conversation_id IS NULL AND r.work_conversation_id = ?))
         ORDER BY a.started_at DESC, a.rowid DESC`,
      )
      .all(projectId, commit, conversationId, conversationId) as unknown as AttemptRow[]
    if (attempts.length === 0) return null
    const attemptsById = new Map(attempts.map((attempt) => [attempt.id, attempt]))
    const items = this.db
      .prepare(
        `SELECT id, seq, source_type, source_id, source_key, body, payload_json, created_at
         FROM work_conversation_items
         WHERE work_conversation_id = ? AND kind = 'change' AND source_type = 'attempt_change'
         ORDER BY seq DESC, rowid DESC`,
      )
      .all(conversationId) as unknown as ChangeItemRow[]
    for (const item of items) {
      const payload = parseJson<Record<string, unknown>>(item.payload_json, {})
      const attemptId = this.payloadAttemptId(item, payload)
      if (!attemptId || !attemptsById.has(attemptId)) continue
      const payloadProjectId = nonEmptyString(payload.projectId)
      if (payloadProjectId && payloadProjectId !== projectId) continue
      const payloadCommit = nonEmptyString(payload.commit)
      if (payloadCommit && payloadCommit !== commit) continue
      const file = this.mapChangeFiles(payload.files).find((entry) => entry.path === normalizedPath)
      if (file) {
        const change = (file.change ?? '').toLowerCase()
        return {
          attemptId,
          deleted: change === 'deleted' || change === 'delete' || change === 'removed',
          binary: file.binary,
        }
      }
      // Older recorded change items may carry only the unified patch; a path
      // explicitly present in that recorded patch is also a changed path.
      if (
        typeof payload.patch === 'string' &&
        payload.patch.trim() &&
        parseUnifiedPatchRows(payload.patch, normalizedPath) !== null
      ) {
        return { attemptId, deleted: false, binary: false }
      }
    }
    return null
  }

  private readRecordedCommitBlob(
    projectPath: string,
    projectId: string,
    commit: string,
    normalizedPath: string,
  ): { buffer: Buffer; checksumSha256: string } | null {
    const spec = `${commit}:${normalizedPath}`
    const type = this.runEvidenceGit(projectPath, ['cat-file', '-t', spec])
    if (type.error) {
      throw evidenceExpired({ projectId, commit, path: normalizedPath, reason: 'git_unavailable' })
    }
    if (type.status !== 0) return null
    if (type.stdout.toString('utf8').trim() !== 'blob') {
      throw evidenceExpired({ projectId, commit, path: normalizedPath, reason: 'not_a_blob' })
    }
    const sizeResult = this.runEvidenceGit(projectPath, ['cat-file', '-s', spec])
    if (sizeResult.error) {
      throw evidenceExpired({ projectId, commit, path: normalizedPath, reason: 'git_unavailable' })
    }
    if (sizeResult.status !== 0) return null
    const size = Number.parseInt(sizeResult.stdout.toString('utf8').trim(), 10)
    if (!Number.isFinite(size) || size < 0) return null
    if (size > EVIDENCE_BLOB_READ_MAX_BYTES) throw evidenceTooLarge(EVIDENCE_MAX_BYTES, size)
    const content = this.runEvidenceGit(
      projectPath,
      ['cat-file', 'blob', spec],
      EVIDENCE_BLOB_READ_MAX_BYTES + 1024,
    )
    if (content.error) {
      if ((content.error as NodeJS.ErrnoException).code === 'ENOBUFS') {
        throw evidenceTooLarge(EVIDENCE_MAX_BYTES, size)
      }
      throw evidenceExpired({ projectId, commit, path: normalizedPath, reason: 'git_unavailable' })
    }
    if (content.status !== 0) return null
    const buffer = Buffer.isBuffer(content.stdout) ? content.stdout : Buffer.from(content.stdout ?? '')
    return { buffer, checksumSha256: sha256(buffer) }
  }

  private runEvidenceGit(projectPath: string, args: string[], maxBuffer = 64 * 1024) {
    const env: NodeJS.ProcessEnv = { ...process.env }
    for (const key of [
      'GIT_DIR',
      'GIT_WORK_TREE',
      'GIT_INDEX_FILE',
      'GIT_OBJECT_DIRECTORY',
      'GIT_ALTERNATE_OBJECT_DIRECTORIES',
      'GIT_COMMON_DIR',
      'GIT_PAGER',
    ]) {
      delete env[key]
    }
    Object.assign(env, {
      GIT_TERMINAL_PROMPT: '0',
      GIT_OPTIONAL_LOCKS: '0',
      LC_ALL: 'C',
    })
    return spawnSync('git', ['-C', projectPath, '--no-pager', ...args], {
      encoding: 'buffer',
      maxBuffer,
      timeout: EVIDENCE_GIT_TIMEOUT_MS,
      windowsHide: true,
      env,
    })
  }

  attemptDiff(
    conversationId: string,
    attemptId: string,
    query: AttemptDiffQuery,
  ): {
    attemptId: string
    projectId: string
    path: string
    baseCommit: string
    commit: string
    patchHash: string
    rows: DiffRow[]
    nextCursor: string | null
  } {
    requireStudioConversationRow(this.db, conversationId)
    const attempt = this.requireAttemptForConversation(conversationId, attemptId)
    const normalizedPath = validateRepoRelativePath(query.path)
    const change = this.diffPatchFromChangeItem(conversationId, attemptId)
    let patch = change?.patch ?? ''
    let baseCommit = change?.baseCommit ?? attempt.base_commit ?? ''
    let commit = change?.commit ?? attempt.head_commit ?? ''
    let projectId = change?.projectId ?? attempt.project_id
    const hashCandidates: string[] = []
    if (change?.patchHash) hashCandidates.push(change.patchHash)
    if (!change) {
      const evidence = this.db
        .prepare(
          `SELECT * FROM studio_evidence
           WHERE cid = ? AND attempt_id = ? AND kind = 'diff'
           ORDER BY CASE WHEN path = ? THEN 0 ELSE 1 END, created_at DESC, rowid DESC
           LIMIT 1`,
        )
        .get(conversationId, attemptId, normalizedPath) as unknown as EvidenceRow | undefined
      if (!evidence) {
        throw evidenceExpired({ attemptId, path: normalizedPath })
      }
      if (evidence.expires_at && evidence.expires_at < nowIso()) {
        throw evidenceExpired({ evidenceId: evidence.id, attemptId, path: normalizedPath, reason: 'expired' })
      }
      const metadata = parseJson<Record<string, unknown>>(evidence.metadata_json, {})
      if (typeof metadata.patch === 'string' && metadata.patch.trim()) {
        patch = metadata.patch
      } else {
        const projectPath = this.projectPathFor(evidence.project_id)
        patch = this.readEvidenceBuffer(evidence, projectPath).buffer.toString('utf8')
      }
      if (typeof metadata.baseCommit === 'string') baseCommit = metadata.baseCommit
      if (typeof metadata.commit === 'string') commit = metadata.commit
      if (evidence.checksum) hashCandidates.push(evidence.checksum)
      if (typeof metadata.patchHash === 'string') hashCandidates.push(metadata.patchHash)
      projectId = evidence.project_id || projectId
    }
    if (!patch.trim()) {
      throw evidenceExpired({ attemptId, path: normalizedPath, reason: 'patch_missing' })
    }
    hashCandidates.push(sha256(patch))
    if (!hashCandidates.some((candidate) => candidate === query.patchHash)) {
      throw new ApiError(
        409,
        'STALE_REFERENCE',
        '补丁摘要已变化，请重新读取 Diff。',
        'The patch hash is stale; reload the diff.',
        {
          attemptId,
          path: normalizedPath,
          patchHash: query.patchHash,
          currentPatchHash: hashCandidates[0] ?? null,
        },
      )
    }
    const rows = parseUnifiedPatchRows(patch, normalizedPath)
    if (rows === null) {
      throw evidenceExpired({
        attemptId,
        path: normalizedPath,
        reason: 'path_not_in_patch',
      })
    }
    const limit = query.limit ?? DIFF_DEFAULT_LIMIT
    const offset = query.cursor ?? 0
    const page = rows.slice(offset, offset + limit)
    const nextCursor = offset + limit < rows.length ? String(offset + limit) : null
    return {
      attemptId,
      projectId,
      path: normalizedPath,
      baseCommit,
      commit,
      patchHash: query.patchHash,
      rows: page,
      nextCursor,
    }
  }

  attemptRecords(
    conversationId: string,
    attemptId: string,
    query: AttemptRecordsQuery,
  ): {
    attemptId: string
    runId: string
    projectId: string
    records: AttemptRecord[]
    nextAfter: number
    hasMore: boolean
    complete: boolean
  } {
    requireStudioConversationRow(this.db, conversationId)
    const attempt = this.requireAttemptForConversation(conversationId, attemptId)
    const after = query.after ?? 0
    const limit = query.limit ?? RECORDS_DEFAULT_LIMIT
    const records = this.buildAttemptRecords(conversationId, attemptId)
    const filtered = records.filter((record) => record.seq > after)
    const page = filtered.slice(0, limit)
    const hasMore = filtered.length > limit
    const nextAfter = page.length > 0 ? page[page.length - 1]!.seq : after
    return {
      attemptId,
      runId: attempt.run_id,
      projectId: attempt.project_id,
      records: page,
      nextAfter,
      hasMore,
      complete: attempt.outcome !== 'pending',
    }
  }

  returnPlan(
    conversationId: string,
    planId: string,
    body: PlanReturnBody,
  ): { conversation: WorkConversation; returnedPlanId: string } {
    const now = nowIso()
    const emittedItems: WorkConversationItem[] = []
    const result = this.db.transaction(() => {
      const conversation = this.requireConversation(conversationId)
      this.requireWritableConversation(conversation)
      if (Number(conversation.revision) !== body.expectedConversationRevision) {
        throw this.versionConflict(conversationId, body.expectedConversationRevision, Number(conversation.revision))
      }
      const missionId = conversation.active_mission_id
      if (!missionId) throw notFound('计划', planId)
      const plan = this.db
        .prepare('SELECT * FROM mission_plans WHERE id = ?')
        .get(planId) as unknown as PlanRow | undefined
      if (!plan || plan.mission_id !== missionId) throw notFound('计划', planId)
      if (Number(plan.version) !== body.planVersion) {
        throw new ApiError(
          409,
          'VERSION_CONFLICT',
          '计划版本已变化，请刷新后再退回。',
          'The plan version is stale; refresh before returning it.',
          {
            conversationId,
            planId,
            expectedVersion: body.planVersion,
            currentVersion: Number(plan.version),
          },
        )
      }
      const latestPlan = this.db
        .prepare(
          `SELECT id, version, state FROM mission_plans
           WHERE mission_id = ? ORDER BY version DESC, rowid DESC LIMIT 1`,
        )
        .get(missionId) as { id: string; version: number; state: string } | undefined
      if (latestPlan && latestPlan.id !== planId) {
        throw new ApiError(
          409,
          'VERSION_CONFLICT',
          '该计划不是当前最新方案版本，不能退回。',
          'This plan is not the current plan version and cannot be returned.',
          { conversationId, planId, currentPlanId: latestPlan.id, currentPlanVersion: Number(latestPlan.version) },
        )
      }
      if (['authorized', 'executing', 'implemented', 'completed', 'superseded', 'done'].includes(plan.state)) {
        throw new ApiError(
          409,
          'VERSION_CONFLICT',
          '该计划已授权或已被取代，不能退回。',
          'This plan is already authorized or superseded and cannot be returned.',
          { conversationId, planId, state: plan.state },
        )
      }
      const existingAuth = this.db
        .prepare('SELECT id FROM conversation_plan_authorizations WHERE plan_id = ? LIMIT 1')
        .get(planId) as { id: string } | undefined
      if (existingAuth) {
        throw new ApiError(
          409,
          'VERSION_CONFLICT',
          '该计划已存在授权记录，不能退回。',
          'This plan already has an authorization and cannot be returned.',
          { conversationId, planId, authorizationId: existingAuth.id },
        )
      }
      // MVP: mission_plans has no digest column. If a scope row or plan timeline
      // item records a digest, the request must match it; otherwise the
      // validated 16-128 char digest is accepted as the current plan digest.
      const expectedDigests: string[] = []
      const scopeRow = this.db
        .prepare('SELECT version, digest FROM studio_plan_scopes WHERE plan_id = ?')
        .get(planId) as { version: number; digest: string } | undefined
      if (scopeRow?.digest) expectedDigests.push(scopeRow.digest)
      const planItemRow = this.db
        .prepare('SELECT * FROM work_conversation_items WHERE work_conversation_id = ? AND source_key = ?')
        .get(conversationId, `plan:${planId}`) as unknown as ItemRow | undefined
      const planItemPayload = planItemRow
        ? parseJson<Record<string, unknown>>(planItemRow.payload_json, {})
        : {}
      if (typeof planItemPayload.digest === 'string' && planItemPayload.digest.trim()) {
        expectedDigests.push(planItemPayload.digest)
      }
      for (const expected of expectedDigests) {
        if (body.digest !== expected) {
          throw new ApiError(
            409,
            'VERSION_CONFLICT',
            '计划内容摘要不匹配，请刷新后再退回。',
            'The plan digest does not match the current plan content; refresh before returning it.',
            {
              conversationId,
              planId,
              planVersion: Number(plan.version),
              digest: body.digest,
              currentDigest: expected,
            },
          )
        }
      }
      const updatedPlan = this.db
        .prepare(
          `UPDATE mission_plans SET state = 'superseded', updated_at = ?
           WHERE id = ? AND mission_id = ? AND version = ?`,
        )
        .run(now, planId, missionId, Number(plan.version))
      if (Number(updatedPlan.changes) !== 1) {
        throw new ApiError(
          409,
          'VERSION_CONFLICT',
          '计划状态已变化。',
          'The plan state changed concurrently.',
          { conversationId, planId },
        )
      }
      if (planItemRow) {
        const existingPayload = parseJson<Record<string, unknown>>(planItemRow.payload_json, {})
        emittedItems.push(
          this.journal.appendItem(conversationId, {
            kind: 'plan',
            sourceType: planItemRow.source_type || 'plan_proposal',
            sourceId: planId,
            sourceKey: `plan:${planId}`,
            authorRef: planItemRow.author_ref,
            body: planItemRow.body,
            payload: {
              ...existingPayload,
              state: 'superseded',
              digest: body.digest,
              returnedReason: body.reason,
              returnedAt: now,
              returnedPlanId: planId,
            },
            emit: false,
          }),
        )
      }
      emittedItems.push(
        this.journal.appendItem(conversationId, {
          kind: 'system',
          sourceType: 'plan_return',
          sourceId: planId,
          sourceKey: `plan:${planId}:returned`,
          authorRef: 'system',
          body: `方案 v${Number(plan.version)} 已退回只读调查：${body.reason}`,
          payload: {
            planId,
            planVersion: Number(plan.version),
            digest: body.digest,
            reason: body.reason,
            returnedPlanId: planId,
            state: 'superseded',
            source: 'studio',
          },
          emit: false,
        }),
      )
      const revisionResult = this.db
        .prepare(
          'UPDATE work_conversations SET revision = revision + 1, updated_at = ? WHERE id = ? AND revision = ?',
        )
        .run(now, conversationId, Number(conversation.revision))
      if (Number(revisionResult.changes) !== 1) {
        throw this.versionConflict(
          conversationId,
          body.expectedConversationRevision,
          Number(this.requireConversation(conversationId).revision),
        )
      }
      const updatedConversation = this.requireConversation(conversationId)
      return {
        conversation: mapConversation(updatedConversation),
        row: updatedConversation,
        returnedPlanId: planId,
      }
    })
    for (const item of emittedItems) {
      this.events.emit('item.updated', { conversationId, item }, { conversationId })
    }
    this.events.emit(
      'plan.updated',
      { conversationId, planId, state: 'superseded', digest: body.digest },
      { conversationId },
    )
    this.events.emit(
      'conversation.updated',
      { conversation: result.conversation },
      { conversationId },
    )
    return { conversation: result.conversation, returnedPlanId: result.returnedPlanId }
  }

  retryAttempt(
    conversationId: string,
    attemptId: string,
    body: AttemptRetryBody,
  ): {
    retryId: string
    stepId: string
    previousAttemptId: string
    state: 'queued'
    conversationRevision: number
  } {
    const now = nowIso()
    const retryId = makeId('RT')
    const emittedItems: WorkConversationItem[] = []
    const result = this.db.transaction(() => {
      const conversation = this.requireConversation(conversationId)
      if (conversation.state === 'archived' || conversation.state === 'canceled') {
        throw new ApiError(
          409,
          'CONVERSATION_READ_ONLY',
          '会话已取消或归档，只读。',
          'The conversation is read-only.',
          { conversationId, state: conversation.state },
        )
      }
      if (conversation.state !== 'active') {
        throw new ApiError(
          409,
          'ACTION_NOT_READY',
          '仅活动会话可以重试只读步骤。',
          'Only an active conversation can retry a read-only step.',
          {
            conversationId,
            blockers: [{ code: 'conversation_not_active', state: conversation.state }],
          },
        )
      }
      if (Number(conversation.revision) !== body.expectedConversationRevision) {
        throw this.versionConflict(conversationId, body.expectedConversationRevision, Number(conversation.revision))
      }
      const missionId = conversation.active_mission_id
      if (!missionId) {
        throw new ApiError(
          409,
          'ACTION_NOT_READY',
          '会话没有当前工作回合，不能重试。',
          'The conversation has no active mission.',
          { conversationId, blockers: [{ code: 'missing_active_mission' }] },
        )
      }
      const plan = this.db
        .prepare('SELECT * FROM mission_plans WHERE id = ?')
        .get(body.planId) as unknown as PlanRow | undefined
      if (!plan || plan.mission_id !== missionId) throw notFound('计划', body.planId)
      if (Number(plan.version) !== body.planVersion) {
        throw new ApiError(
          409,
          'VERSION_CONFLICT',
          '计划版本已变化。',
          'The plan version is stale.',
          {
            conversationId,
            planId: body.planId,
            expectedVersion: body.planVersion,
            currentVersion: Number(plan.version),
          },
        )
      }
      if (plan.state === 'superseded') {
        throw new ApiError(
          409,
          'VERSION_CONFLICT',
          '该计划已被取代。',
          'This plan was superseded.',
          { conversationId, planId: body.planId, state: plan.state },
        )
      }
      const auth = this.db
        .prepare(
          `SELECT * FROM conversation_plan_authorizations
           WHERE plan_id = ? ORDER BY authorized_at DESC, rowid DESC LIMIT 1`,
        )
        .get(body.planId) as unknown as AuthorizationRow | undefined
      if (!auth) {
        throw new ApiError(
          409,
          'ACTION_NOT_READY',
          '该计划尚未获得授权。',
          'The plan is not authorized.',
          { conversationId, planId: body.planId, blockers: [{ code: 'plan_not_authorized' }] },
        )
      }
      if (
        auth.work_conversation_id !== conversationId ||
        auth.mission_id !== missionId ||
        Number(auth.plan_version) !== body.planVersion
      ) {
        throw new ApiError(
          409,
          'ACTION_NOT_READY',
          '计划授权不适用于当前会话或版本。',
          'The plan authorization does not apply to this conversation or version.',
          { conversationId, planId: body.planId, blockers: [{ code: 'authorization_mismatch' }] },
        )
      }
      if (auth.digest !== body.digest) {
        throw new ApiError(
          409,
          'VERSION_CONFLICT',
          '计划摘要不匹配当前授权。',
          'The plan digest does not match the current authorization.',
          {
            conversationId,
            planId: body.planId,
            digest: body.digest,
            currentDigest: auth.digest,
          },
        )
      }
      const attempt = this.requireAttemptForConversation(conversationId, attemptId)
      if (attempt.outcome !== 'failed') {
        throw new ApiError(
          409,
          'ATTEMPT_STALE',
          '只有已失败的尝试可以重试。',
          'Only a failed attempt can be retried.',
          { attemptId, outcome: attempt.outcome },
        )
      }
      const step = this.db
        .prepare('SELECT * FROM mission_steps WHERE id = ?')
        .get(body.stepId) as unknown as MissionStepRow | undefined
      if (!step || step.plan_id !== body.planId || step.mission_id !== missionId) {
        throw new ApiError(
          409,
          'ATTEMPT_STALE',
          '步骤不属于当前计划或工作回合。',
          'The step does not belong to the current plan or mission.',
          { attemptId, stepId: body.stepId, planId: body.planId },
        )
      }
      if ((step.access ?? 'write') !== 'read') {
        throw new ApiError(
          409,
          'ATTEMPT_STALE',
          '仅只读步骤支持失败重试；写步骤需重新调查并授权。',
          'Only read-only steps can retry; write steps require a fresh investigation and authorization.',
          { attemptId, stepId: body.stepId, access: step.access ?? 'write' },
        )
      }
      if (attempt.project_id !== step.project_id) {
        throw new ApiError(
          409,
          'ATTEMPT_STALE',
          '该尝试与步骤的项目不一致。',
          'The attempt and step belong to different projects.',
          { attemptId, stepId: body.stepId },
        )
      }
      const run = this.db
        .prepare('SELECT * FROM runs WHERE id = ?')
        .get(attempt.run_id) as unknown as RunRow | undefined
      if (
        !run ||
        run.mission_id !== missionId ||
        run.project_id !== step.project_id ||
        (run.step_id && run.step_id !== step.id)
      ) {
        throw new ApiError(
          409,
          'ATTEMPT_STALE',
          '该尝试不属于当前工作回合的步骤运行。',
          'The attempt does not belong to the current step run.',
          { attemptId, stepId: body.stepId, runId: attempt.run_id },
        )
      }
      if (step.run_id !== null && step.run_id !== attempt.run_id) {
        throw new ApiError(
          409,
          'ATTEMPT_STALE',
          '该步骤已有新的运行，旧尝试已过期。',
          'The step has a newer run; this attempt was replaced.',
          { attemptId, stepId: body.stepId, currentRunId: step.run_id },
        )
      }
      if (step.run_id === null && run.step_id !== step.id) {
        throw new ApiError(
          409,
          'ATTEMPT_STALE',
          '该尝试不是该步骤当前关联的运行。',
          'The attempt is not linked to the current run for this step.',
          { attemptId, stepId: body.stepId, runId: attempt.run_id },
        )
      }
      const latest = this.db
        .prepare(
          `SELECT a.id FROM run_attempts a JOIN runs r ON r.id = a.run_id
           WHERE r.mission_id = ? AND (r.work_conversation_id = ? OR r.work_conversation_id IS NULL)
             AND (r.step_id = ? OR r.id = ?)
           ORDER BY a.attempt_no DESC, a.started_at DESC, a.rowid DESC LIMIT 1`,
        )
        .get(missionId, conversationId, step.id, step.run_id ?? '') as { id: string } | undefined
      if (!latest || latest.id !== attemptId) {
        throw new ApiError(
          409,
          'ATTEMPT_STALE',
          '该尝试不是该步骤的最新尝试。',
          'This attempt is no longer the latest attempt for the step.',
          { attemptId, stepId: step.id, latestAttemptId: latest?.id ?? null },
        )
      }
      const existingRetry = this.db
        .prepare('SELECT id FROM studio_step_retries WHERE previous_attempt_id = ?')
        .get(attemptId) as { id: string } | undefined
      if (existingRetry) {
        throw new ApiError(
          409,
          'ATTEMPT_STALE',
          '该失败尝试已被重试。',
          'This failed attempt has already been retried.',
          { attemptId, retryId: existingRetry.id },
        )
      }
      const blockers: Array<Record<string, unknown>> = []
      const hold = latestActiveHold(this.db, conversationId)
      if (hold) blockers.push({ code: 'dispatch_hold', holdId: hold.id, reason: hold.reason })
      const takeover = this.db
        .prepare(
          `SELECT id FROM conversation_project_takeovers
           WHERE work_conversation_id = ? AND project_id = ? AND ended_at IS NULL LIMIT 1`,
        )
        .get(conversationId, step.project_id) as { id: string } | undefined
      if (takeover) {
        blockers.push({ code: 'project_takeover', takeoverId: takeover.id, projectId: step.project_id })
      }
      const recovery = this.db
        .prepare(
          `SELECT id, recovery_review_state FROM run_attempts
           WHERE work_conversation_id = ? AND recovery_review_state IN ('unreviewed','cleanup_required')
           LIMIT 1`,
        )
        .get(conversationId) as { id: string; recovery_review_state: string } | undefined
      if (recovery) {
        blockers.push({
          code: 'recovery_review',
          attemptId: recovery.id,
          reviewState: recovery.recovery_review_state,
        })
      }
      if (blockers.length > 0) {
        throw new ApiError(
          409,
          'ACTION_NOT_READY',
          '当前存在暂缓、接管或待恢复事项，不能重试。',
          'The retry is blocked by a hold, takeover, or pending recovery review.',
          { conversationId, blockers },
        )
      }
      const link = this.db
        .prepare('SELECT episode FROM mission_links WHERE work_conversation_id = ? AND mission_id = ?')
        .get(conversationId, missionId) as { episode: number } | undefined
      const episode = Number(link?.episode ?? 1)
      try {
        this.db
          .prepare(
            `INSERT INTO studio_step_retries(
              id, cid, mission_id, episode, step_id, previous_attempt_id, attempt_id, generation,
              plan_id, plan_digest, state, reason, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, 'queued', ?, ?, ?)`,
          )
          .run(
            retryId,
            conversationId,
            missionId,
            episode,
            step.id,
            attemptId,
            body.planId,
            auth.digest,
            body.reason,
            now,
            now,
          )
      } catch (error) {
        const raced = this.db
          .prepare('SELECT id FROM studio_step_retries WHERE previous_attempt_id = ?')
          .get(attemptId) as { id: string } | undefined
        if (raced) {
          throw new ApiError(
            409,
            'ATTEMPT_STALE',
            '该失败尝试已被重试。',
            'This failed attempt has already been retried.',
            { attemptId, retryId: raced.id },
          )
        }
        throw error
      }
      const reset = this.db
        .prepare(
          `UPDATE mission_steps
           SET state = 'pending', acceptance_state = 'pending', progress = 0, run_id = NULL,
               acceptance_note = '', accepted_at = NULL, accepted_by = NULL, updated_at = ?
           WHERE id = ? AND mission_id = ? AND plan_id = ? AND (run_id = ? OR run_id IS NULL)`,
        )
        .run(now, step.id, missionId, body.planId, attempt.run_id)
      if (Number(reset.changes) !== 1) {
        throw new ApiError(
          409,
          'ATTEMPT_STALE',
          '步骤状态已变化，重试未登记。',
          'The step changed concurrently; the retry was not queued.',
          { attemptId, stepId: step.id },
        )
      }
      // Reset the plan to an active authorized state so the requeued step can
      // be picked up by the scheduler; operating states are preserved.
      this.db
        .prepare(
          `UPDATE mission_plans
           SET state = CASE WHEN state IN ('authorized','executing') THEN state ELSE 'authorized' END,
               updated_at = ?
           WHERE id = ? AND mission_id = ? AND state <> 'superseded'`,
        )
        .run(now, body.planId, missionId)
      const retryPlanRow = this.db
        .prepare('SELECT state FROM mission_plans WHERE id = ?')
        .get(body.planId) as { state: string } | undefined
      const retryPlanState = retryPlanRow?.state ?? plan.state
      const revisionResult = this.db
        .prepare(
          'UPDATE work_conversations SET revision = revision + 1, updated_at = ? WHERE id = ? AND revision = ?',
        )
        .run(now, conversationId, Number(conversation.revision))
      if (Number(revisionResult.changes) !== 1) {
        throw this.versionConflict(
          conversationId,
          body.expectedConversationRevision,
          Number(this.requireConversation(conversationId).revision),
        )
      }
      emittedItems.push(
        this.journal.appendItem(conversationId, {
          kind: 'system',
          sourceType: 'studio_step_retry',
          sourceId: retryId,
          sourceKey: `studio:retry:${retryId}`,
          authorRef: 'system',
          body: `已排入只读步骤重试（步骤 ${step.id}，前次尝试 ${attemptId}）：${body.reason}`,
          payload: {
            retryId,
            stepId: step.id,
            planId: body.planId,
            planVersion: body.planVersion,
            digest: auth.digest,
            previousAttemptId: attemptId,
            reason: body.reason,
            state: 'queued',
            source: 'studio',
          },
          emit: false,
        }),
      )
      const updatedConversation = this.requireConversation(conversationId)
      return {
        retryId,
        stepId: step.id,
        previousAttemptId: attemptId,
        state: 'queued' as const,
        conversationRevision: Number(updatedConversation.revision),
        conversationRow: updatedConversation,
        planState: retryPlanState,
      }
    })
    for (const item of emittedItems) {
      this.events.emit('item.updated', { conversationId, item }, { conversationId })
    }
    this.events.emit(
      'plan.updated',
      { conversationId, planId: body.planId, state: result.planState, digest: body.digest },
      { conversationId },
    )
    this.events.emit(
      'conversation.updated',
      { conversation: mapConversation(result.conversationRow) },
      { conversationId },
    )
    this.conversations?.kickDispatch(conversationId)
    return {
      retryId: result.retryId,
      stepId: result.stepId,
      previousAttemptId: result.previousAttemptId,
      state: result.state,
      conversationRevision: result.conversationRevision,
    }
  }

  private evidenceFilesFromEvidence(
    conversationId: string,
    query: EvidenceFilesQuery,
    projectPath: string | null,
  ): EvidenceFileItem[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM studio_evidence
         WHERE cid = ? AND project_id = ? AND commit_id = ? AND kind IN ('file','diff')
         ORDER BY path ASC, created_at DESC, rowid DESC`,
      )
      .all(conversationId, query.projectId, query.commit) as unknown as EvidenceRow[]
    if (rows.length === 0) return []
    const filtered = query.attemptId
      ? rows.filter((row) => row.attempt_id === null || row.attempt_id === query.attemptId)
      : rows
    const ordered = query.attemptId
      ? [...filtered].sort(
          (left, right) =>
            Number(right.attempt_id === query.attemptId) - Number(left.attempt_id === query.attemptId),
        )
      : filtered
    const byPath = new Map<string, EvidenceFileItem>()
    for (const row of ordered) {
      if (byPath.has(row.path)) continue
      if (!isRepoRelativePath(row.path)) continue
      const metadata = parseJson<Record<string, unknown>>(row.metadata_json, {})
      let sizeBytes = integerValue(metadata.sizeBytes ?? metadata.size ?? metadata.bytes)
      if (sizeBytes === null) {
        const resolved = this.resolveStoragePath(row.storage_key, projectPath)
        if (resolved) {
          try {
            const stat = fs.statSync(resolved)
            if (stat.isFile()) sizeBytes = stat.size
          } catch {
            sizeBytes = null
          }
        }
      }
      const changeRaw = metadata.change ?? metadata.status
      byPath.set(row.path, {
        path: row.path,
        sizeBytes,
        binary: metadata.binary === true || metadata.binary === 1 || metadata.isBinary === true,
        change: typeof changeRaw === 'string' ? changeRaw : null,
      })
    }
    return [...byPath.values()]
  }

  private evidenceFilesFromChanges(conversationId: string, query: EvidenceFilesQuery): EvidenceFileItem[] {
    const items = this.db
      .prepare(
        `SELECT id, seq, source_type, source_id, source_key, body, payload_json, created_at
         FROM work_conversation_items
         WHERE work_conversation_id = ? AND kind = 'change'
         ORDER BY seq DESC, rowid DESC`,
      )
      .all(conversationId) as unknown as ChangeItemRow[]
    const byPath = new Map<string, EvidenceFileItem>()
    for (const item of items) {
      const payload = parseJson<Record<string, unknown>>(item.payload_json, {})
      const payloadAttemptId = this.payloadAttemptId(item, payload)
      if (query.attemptId && payloadAttemptId && payloadAttemptId !== query.attemptId) continue
      const attempt = payloadAttemptId ? this.attemptRow(payloadAttemptId) : undefined
      if (query.attemptId && attempt && attempt.id !== query.attemptId) continue
      const payloadProjectId = typeof payload.projectId === 'string' ? payload.projectId : null
      const effectiveProjectId = payloadProjectId ?? attempt?.project_id ?? null
      if (effectiveProjectId !== query.projectId) continue
      const payloadCommit = typeof payload.commit === 'string' ? payload.commit : null
      const payloadBase = typeof payload.baseCommit === 'string' ? payload.baseCommit : null
      const attemptHead = attempt?.head_commit ?? null
      const attemptBase = attempt?.base_commit ?? null
      const commitMatches =
        payloadCommit === query.commit ||
        payloadBase === query.commit ||
        (!!attempt && (attemptHead === query.commit || attemptBase === query.commit))
      if (!commitMatches) continue
      if (query.attemptId && !payloadAttemptId && !attempt) continue
      for (const file of this.mapChangeFiles(payload.files)) {
        if (!byPath.has(file.path)) byPath.set(file.path, file)
      }
    }
    return [...byPath.values()]
  }

  private payloadAttemptId(item: ChangeItemRow, payload: Record<string, unknown>): string | null {
    const raw = payload.attemptId ?? payload.attempt_id
    if (typeof raw === 'string' && raw.trim()) return raw.trim()
    if (item.source_id && item.source_id.trim()) return item.source_id.trim()
    return null
  }

  private mapChangeFiles(rawFiles: unknown): EvidenceFileItem[] {
    const files: EvidenceFileItem[] = []
    const push = (filePath: unknown, info: Record<string, unknown>): void => {
      if (typeof filePath !== 'string') return
      const normalized = filePath.trim()
      if (!isRepoRelativePath(normalized)) return
      const statusRaw = info.change ?? info.status
      files.push({
        path: normalized,
        sizeBytes: integerValue(info.sizeBytes ?? info.size ?? info.bytes),
        binary: info.binary === true || info.binary === 1 || info.isBinary === true,
        change: typeof statusRaw === 'string' ? statusRaw : null,
      })
    }
    if (Array.isArray(rawFiles)) {
      for (const entry of rawFiles) {
        if (typeof entry === 'string') {
          push(entry, {})
          continue
        }
        if (!entry || typeof entry !== 'object') continue
        const info = entry as Record<string, unknown>
        push(info.path, info)
      }
    } else if (rawFiles && typeof rawFiles === 'object') {
      for (const [key, entry] of Object.entries(rawFiles as Record<string, unknown>)) {
        if (entry && typeof entry === 'object') {
          const info = entry as Record<string, unknown>
          push(typeof info.path === 'string' ? info.path : key, info)
        } else if (typeof entry === 'string') {
          push(key, { status: entry })
        }
      }
    }
    return files
  }

  private diffPatchFromChangeItem(conversationId: string, attemptId: string): DiffPatchData | null {
    const items = this.db
      .prepare(
        `SELECT id, seq, source_type, source_id, source_key, body, payload_json, created_at
         FROM work_conversation_items
         WHERE work_conversation_id = ? AND kind = 'change'
           AND (source_id = ? OR json_extract(payload_json, '$.attemptId') = ?)
         ORDER BY seq DESC, rowid DESC`,
      )
      .all(conversationId, attemptId, attemptId) as unknown as ChangeItemRow[]
    for (const item of items) {
      const payload = parseJson<Record<string, unknown>>(item.payload_json, {})
      if (typeof payload.patch !== 'string' || !payload.patch.trim()) continue
      return {
        patch: payload.patch,
        patchHash: typeof payload.patchHash === 'string' ? payload.patchHash : null,
        baseCommit: typeof payload.baseCommit === 'string' ? payload.baseCommit : null,
        commit: typeof payload.commit === 'string' ? payload.commit : null,
        projectId: typeof payload.projectId === 'string' ? payload.projectId : null,
      }
    }
    return null
  }

  private buildAttemptRecords(conversationId: string, attemptId: string): AttemptRecord[] {
    const stepRows = this.db
      .prepare(
        `SELECT step_index, step_key, label, state, summary, started_at, ended_at
         FROM run_attempt_steps WHERE attempt_id = ? ORDER BY step_index ASC, rowid ASC`,
      )
      .all(attemptId) as unknown as AttemptStepRow[]
    const activityRows = this.db
      .prepare(
        `SELECT seq, source_type, source_id, source_key, body, payload_json, created_at
         FROM work_conversation_items
         WHERE work_conversation_id = ? AND kind = 'activity'
           AND (source_id = ? OR json_extract(payload_json, '$.attemptId') = ?)
         ORDER BY seq ASC, rowid ASC`,
      )
      .all(conversationId, attemptId, attemptId) as unknown as ActivityItemRow[]
    const stepByIndex = new Map<number, AttemptStepRow>()
    for (const row of stepRows) stepByIndex.set(Number(row.step_index), row)
    const activityByStep = new Map<number, { item: ActivityItemRow; payload: Record<string, unknown> }>()
    const standalone: Array<{ item: ActivityItemRow; payload: Record<string, unknown> }> = []
    for (const item of activityRows) {
      const payload = parseJson<Record<string, unknown>>(item.payload_json, {})
      const stepIndex = this.activityStepIndex(item, payload)
      if (stepIndex !== null && stepByIndex.has(stepIndex)) {
        activityByStep.set(stepIndex, { item, payload })
      } else {
        standalone.push({ item, payload })
      }
    }
    const drafts: RecordDraft[] = []
    let order = 0
    for (const step of stepRows) {
      order += 1
      const enrichment = activityByStep.get(Number(step.step_index))
      const payload = enrichment?.payload ?? {}
      const item = enrichment?.item
      const kind = deriveRecordKind(payload, step)
      const tool =
        stringValue(payload.tool) ??
        stringValue(payload.toolName) ??
        (step.step_key || null)
      const command = stringValue(payload.command) ?? stringValue(payload.cmd)
      const streamValue = payload.stream
      const stream = streamValue === 'stdout' || streamValue === 'stderr' ? streamValue : null
      const text =
        nonEmptyString(payload.text) ??
        nonEmptyString(payload.summary) ??
        nonEmptyString(step.summary) ??
        nonEmptyString(item?.body) ??
        step.label ??
        ''
      const exitCode = integerValue(payload.exitCode ?? payload.exit_code)
      let durationMs = numberValue(payload.durationMs ?? payload.duration_ms)
      if (durationMs === null && step.started_at && step.ended_at) {
        const started = Date.parse(step.started_at)
        const ended = Date.parse(step.ended_at)
        if (Number.isFinite(started) && Number.isFinite(ended) && ended >= started) {
          durationMs = ended - started
        }
      }
      drafts.push({
        order,
        at: step.started_at || item?.created_at || nowIso(),
        kind,
        tool,
        command,
        stream,
        text,
        exitCode,
        durationMs,
      })
    }
    for (const { item, payload } of standalone) {
      order += 1
      const kind = deriveRecordKind(payload, null)
      const streamValue = payload.stream
      const stream = streamValue === 'stdout' || streamValue === 'stderr' ? streamValue : null
      drafts.push({
        order,
        at:
          stringValue(payload.at) ??
          stringValue(payload.time) ??
          item.created_at,
        kind,
        tool: stringValue(payload.tool) ?? stringValue(payload.toolName),
        command: stringValue(payload.command) ?? stringValue(payload.cmd),
        stream,
        text:
          nonEmptyString(payload.text) ??
          nonEmptyString(payload.summary) ??
          nonEmptyString(item.body) ??
          '',
        exitCode: integerValue(payload.exitCode ?? payload.exit_code),
        durationMs: numberValue(payload.durationMs ?? payload.duration_ms),
      })
    }
    drafts.sort((left, right) => {
      if (left.at !== right.at) return left.at < right.at ? -1 : 1
      return left.order - right.order
    })
    return drafts.map((draft, index) => ({
      seq: index + 1,
      at: draft.at,
      kind: draft.kind,
      tool: draft.tool,
      command: draft.command,
      stream: draft.stream,
      text: draft.text,
      exitCode: draft.exitCode,
      durationMs: draft.durationMs,
    }))
  }

  private activityStepIndex(item: ActivityItemRow, payload: Record<string, unknown>): number | null {
    const direct = payload.stepIndex ?? payload.step_index
    if (typeof direct === 'number' && Number.isInteger(direct)) return direct
    if (typeof direct === 'string' && /^\d+$/.test(direct)) return Number(direct)
    const match = /:activity:(\d+)$/.exec(item.source_key)
    if (match) return Number(match[1])
    return null
  }

  private readEvidenceBuffer(
    row: EvidenceRow,
    projectPath: string | null,
  ): { buffer: Buffer; checksumSha256: string } {
    const resolved = this.resolveStoragePath(row.storage_key, projectPath)
    if (!resolved) {
      throw evidenceExpired({ evidenceId: row.id, reason: 'storage_unavailable' })
    }
    let stat: fs.Stats
    try {
      stat = fs.lstatSync(resolved)
    } catch {
      throw evidenceExpired({ evidenceId: row.id, reason: 'storage_missing' })
    }
    if (stat.isSymbolicLink()) {
      throw new ApiError(
        403,
        'PATH_NOT_ALLOWED',
        '证据存储不能通过符号链接读取。',
        'Evidence storage cannot be read through a symbolic link.',
        { evidenceId: row.id },
      )
    }
    if (!stat.isFile()) {
      throw evidenceExpired({ evidenceId: row.id, reason: 'storage_not_file' })
    }
    let buffer: Buffer
    try {
      buffer = fs.readFileSync(resolved)
    } catch {
      throw evidenceExpired({ evidenceId: row.id, reason: 'storage_unreadable' })
    }
    const checksumSha256 = sha256(buffer)
    const stored = row.checksum?.trim() ?? ''
    if (/^[a-f0-9]{64}$/i.test(stored) && stored.toLowerCase() !== checksumSha256) {
      throw evidenceExpired({
        evidenceId: row.id,
        reason: 'checksum_mismatch',
        expected: stored,
        actual: checksumSha256,
      })
    }
    return { buffer, checksumSha256 }
  }

  private resolveStoragePath(storageKey: string, projectPath: string | null): string | null {
    const key = storageKey.trim()
    if (!key || key.includes('\0')) return null
    if (path.isAbsolute(key)) return path.resolve(key)
    if (!projectPath) return null
    const resolved = path.resolve(projectPath, key)
    return isInside(projectPath, resolved) ? resolved : null
  }

  private projectPathFor(projectId: string): string | null {
    const row = this.db
      .prepare('SELECT path FROM projects WHERE id = ?')
      .get(projectId) as { path: string } | undefined
    return row?.path ?? null
  }

  private requireProjectMember(conversationId: string, projectId: string): void {
    const row = this.db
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

  private requireConversation(conversationId: string): ConversationRow {
    requireStudioConversationRow(this.db, conversationId)
    const row = this.db
      .prepare('SELECT * FROM work_conversations WHERE id = ?')
      .get(conversationId) as unknown as ConversationRow | undefined
    if (!row) throw notFound('会话', conversationId)
    return row
  }

  private requireWritableConversation(row: ConversationRow): void {
    if (row.state === 'active' || row.state === 'paused') return
    throw new ApiError(
      409,
      'CONVERSATION_READ_ONLY',
      '会话已取消或归档，只读。',
      'The conversation is read-only.',
      { conversationId: row.id, state: row.state },
    )
  }

  private versionConflict(conversationId: string, expected: number, current: number): ApiError {
    return new ApiError(
      409,
      'VERSION_CONFLICT',
      `会话版本已变化（当前 ${current}）。`,
      'The conversation revision is stale.',
      { conversationId, expectedRevision: expected, currentRevision: current },
    )
  }

  private attemptRow(attemptId: string): AttemptRow | undefined {
    return this.db
      .prepare(
        `SELECT a.*, r.work_conversation_id AS run_conversation_id
         FROM run_attempts a LEFT JOIN runs r ON r.id = a.run_id
         WHERE a.id = ?`,
      )
      .get(attemptId) as unknown as AttemptRow | undefined
  }

  private requireAttemptForConversation(conversationId: string, attemptId: string): AttemptRow {
    const row = this.attemptRow(attemptId)
    if (!row) throw notFound('尝试', attemptId)
    if (row.work_conversation_id) {
      if (row.work_conversation_id !== conversationId) throw notFound('尝试', attemptId)
    } else if (row.run_conversation_id !== conversationId) {
      throw notFound('尝试', attemptId)
    }
    return row
  }
}

function deriveRecordKind(
  payload: Record<string, unknown>,
  step: AttemptStepRow | null,
): 'tool' | 'log' | 'check' {
  const explicit = payload.kind
  if (explicit === 'tool' || explicit === 'log' || explicit === 'check') return explicit
  const toolName = (stringValue(payload.tool) ?? stringValue(payload.toolName) ?? '').toLowerCase()
  if (toolName) {
    if (toolName === 'check' || toolName === 'test' || toolName.includes('check')) return 'check'
    return 'tool'
  }
  const stepKey = (step?.step_key ?? '').toLowerCase()
  const label = (step?.label ?? '').toLowerCase()
  if (stepKey.includes('log') || label.includes('log')) return 'log'
  if (
    stepKey.includes('check') ||
    stepKey.includes('test') ||
    label.includes('check') ||
    label.includes('test')
  ) {
    return 'check'
  }
  if (payload.stream === 'stdout' || payload.stream === 'stderr') return 'log'
  if (payload.checkId !== undefined || payload.testId !== undefined) return 'check'
  if (payload.exitCode !== undefined || payload.exit_code !== undefined) return 'check'
  return 'tool'
}

const evidenceFilesQuerySchema = z
  .object({
    projectId: z.string().trim().min(1).max(128),
    commit: z.string().trim().min(1).max(128),
    attemptId: z.string().trim().min(1).max(128).optional(),
    prefix: z.string().trim().min(1).max(512).optional(),
    cursor: z.coerce.number().int().nonnegative().optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
  })
  .strict()

const evidenceFileQuerySchema = z
  .object({
    projectId: z.string().trim().min(1).max(128),
    commit: z.string().trim().min(1).max(128),
    path: z.string().trim().min(1).max(1024),
    startLine: z.coerce.number().int().min(1).optional(),
    limit: z.coerce.number().int().min(1).max(500).optional(),
  })
  .strict()

const attemptDiffQuerySchema = z
  .object({
    path: z.string().trim().min(1).max(1024),
    patchHash: z.string().trim().min(1).max(128),
    cursor: z.coerce.number().int().nonnegative().optional(),
    limit: z.coerce.number().int().min(1).max(500).optional(),
  })
  .strict()

const attemptRecordsQuerySchema = z
  .object({
    after: z.coerce.number().int().nonnegative().optional(),
    limit: z.coerce.number().int().min(1).max(500).optional(),
  })
  .strict()

const planReturnBodySchema = z
  .object({
    expectedConversationRevision: z.coerce.number().int().nonnegative(),
    planVersion: z.coerce.number().int().positive(),
    digest: z.string().trim().min(16).max(128),
    reason: z.string().trim().min(1).max(2000),
  })
  .strict()

const attemptRetryBodySchema = z
  .object({
    expectedConversationRevision: z.coerce.number().int().nonnegative(),
    stepId: z.string().trim().min(1).max(128),
    planId: z.string().trim().min(1).max(128),
    planVersion: z.coerce.number().int().positive(),
    digest: z.string().trim().min(16).max(128),
    reason: z.string().trim().min(1).max(2000),
  })
  .strict()

export function registerStudioScopeRoutes(
  app: FastifyInstance,
  services: RelayServices,
  prefix: string,
): void {
  const scope = new StudioScopeService({
    db: services.db,
    events: services.events,
    conversations: services.conversations,
  })

  app.get(`${prefix}/studio/conversations/:id/evidence/files`, async (request, reply) => {
    const { id } = request.params as { id: string }
    const query = parseWith(evidenceFilesQuerySchema, request.query)
    reply.header('Cache-Control', 'no-store')
    return ok(scope.evidenceFiles(id, query))
  })

  app.get(`${prefix}/studio/conversations/:id/evidence/file`, async (request, reply) => {
    const { id } = request.params as { id: string }
    const query = parseWith(evidenceFileQuerySchema, request.query)
    reply.header('Cache-Control', 'no-store')
    return ok(scope.evidenceFile(id, query))
  })

  app.get(`${prefix}/studio/conversations/:id/attempts/:aid/diff`, async (request, reply) => {
    const { id, aid } = request.params as { id: string; aid: string }
    const query = parseWith(attemptDiffQuerySchema, request.query)
    reply.header('Cache-Control', 'no-store')
    return ok(scope.attemptDiff(id, aid, query))
  })

  app.get(`${prefix}/studio/conversations/:id/attempts/:aid/records`, async (request, reply) => {
    const { id, aid } = request.params as { id: string; aid: string }
    const query = parseWith(attemptRecordsQuerySchema, request.query)
    reply.header('Cache-Control', 'no-store')
    return ok(scope.attemptRecords(id, aid, query))
  })

  app.post(`${prefix}/studio/conversations/:id/plans/:planId/return`, async (request, reply) => {
    const { id, planId } = request.params as { id: string; planId: string }
    return withStudioIdempotency(request, reply, services.db, 200, () => {
      const body = parseWith(planReturnBodySchema, request.body)
      return scope.returnPlan(id, planId, body)
    })
  })

  app.post(`${prefix}/studio/conversations/:id/attempts/:aid/retry`, async (request, reply) => {
    const { id, aid } = request.params as { id: string; aid: string }
    return withStudioIdempotency(request, reply, services.db, 202, () => {
      const body = parseWith(attemptRetryBodySchema, request.body)
      return scope.retryAttempt(id, aid, body)
    })
  })
}
