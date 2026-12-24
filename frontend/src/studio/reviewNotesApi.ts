import { newIdempotencyKey, request } from '../features/studio/p1/p1Api'

export type ReviewNoteSide = 'old' | 'new'
export type ReviewNoteState = 'open' | 'resolved'

export interface ReviewNote {
  id: string
  conversationId: string
  projectId: string
  attemptId: string
  commit: string
  path: string
  side: ReviewNoteSide
  startLine: number
  endLine: number
  patchHash: string
  body: string
  state: ReviewNoteState
  createdAt: string
  updatedAt: string
  currentPatchHash: string | null
  stale: boolean
  staleReason: string | null
}

export interface ReviewNotesSummary {
  total: number
  unresolved: number
  resolved: number
  stale: number
}

export interface ReviewNotesList {
  conversationId: string
  notes: ReviewNote[]
  summary: ReviewNotesSummary
}

export interface CreateReviewNoteInput {
  projectId: string
  attemptId: string
  commit?: string
  path: string
  side: ReviewNoteSide
  startLine: number
  endLine: number
  patchHash: string
  body: string
}

export interface UpdateReviewNoteInput {
  body?: string
  state?: ReviewNoteState
}

export interface ReviewNotesQuery {
  attemptId?: string
  projectId?: string
  path?: string
  state?: ReviewNoteState
  limit?: number
}

function notesPath(conversationId: string, suffix = ''): string {
  return `/studio/conversations/${encodeURIComponent(conversationId)}/review-notes${suffix}`
}

function writeReviewNote<T>(method: 'POST' | 'PATCH' | 'DELETE', path: string, body: unknown, key?: string): Promise<T> {
  return request<T>(path, {
    method,
    headers: { 'Idempotency-Key': key ?? newIdempotencyKey('diff-note') },
    body: JSON.stringify(body ?? {}),
  })
}

export function listReviewNotes(conversationId: string, query: ReviewNotesQuery = {}): Promise<ReviewNotesList> {
  const params = new URLSearchParams()
  if (query.attemptId) params.set('attemptId', query.attemptId)
  if (query.projectId) params.set('projectId', query.projectId)
  if (query.path) params.set('path', query.path)
  if (query.state) params.set('state', query.state)
  if (query.limit) params.set('limit', String(query.limit))
  const suffix = params.toString()
  return request<ReviewNotesList>(notesPath(conversationId, suffix ? `?${suffix}` : ''))
}

export function createReviewNote(
  conversationId: string,
  input: CreateReviewNoteInput,
  idempotencyKey?: string,
): Promise<ReviewNote> {
  return writeReviewNote<ReviewNote>('POST', notesPath(conversationId), input, idempotencyKey)
}

export function updateReviewNote(
  conversationId: string,
  noteId: string,
  input: UpdateReviewNoteInput,
  idempotencyKey?: string,
): Promise<ReviewNote> {
  return writeReviewNote<ReviewNote>(
    'PATCH',
    notesPath(conversationId, `/${encodeURIComponent(noteId)}`),
    input,
    idempotencyKey,
  )
}

export function deleteReviewNote(
  conversationId: string,
  noteId: string,
  idempotencyKey?: string,
): Promise<{ id: string; deleted: boolean }> {
  return writeReviewNote<{ id: string; deleted: boolean }>(
    'DELETE',
    notesPath(conversationId, `/${encodeURIComponent(noteId)}`),
    {},
    idempotencyKey,
  )
}

export function reviewNoteSideLabel(side: ReviewNoteSide): string {
  return side === 'old' ? '旧行' : '新行'
}

export function reviewNoteRangeLabel(note: Pick<ReviewNote, 'startLine' | 'endLine'>): string {
  return note.startLine === note.endLine
    ? `L${note.startLine}`
    : `L${note.startLine}–L${note.endLine}`
}

export function reviewNoteLocation(note: Pick<ReviewNote, 'path' | 'side' | 'startLine' | 'endLine'>): string {
  return `${note.path} · ${reviewNoteSideLabel(note.side)} ${reviewNoteRangeLabel(note)}`
}

/** Single-note draft quote: keeps the real path, side, line range and body. */
export function buildReviewNoteDraftText(note: ReviewNote): string {
  const staleSuffix = note.stale ? ' · 已过期，基于旧版本' : ''
  return [
    `> 【Diff 批注】${reviewNoteLocation(note)}${staleSuffix}`,
    `> ${note.body.split(/\r?\n/).join('\n> ')}`,
  ].join('\n')
}

/** Batch rework/review text for all unresolved notes, never auto-sent. */
export function buildReviewNotesDraftText(notes: ReviewNote[]): string {
  if (notes.length === 0) return ''
  const lines: string[] = [
    `【Diff 行内批注 · ${notes.length} 条未解决】`,
    '请逐条核对并处理以下批注；完成后说明对应修改或结论：',
  ]
  notes.forEach((note, index) => {
    lines.push('')
    lines.push(
      `${index + 1}. ${reviewNoteLocation(note)}${note.stale ? '（已过期，基于旧版本，请重新核对）' : ''}`,
    )
    for (const line of note.body.split(/\r?\n/)) {
      lines.push(`   批注：${line}`)
    }
  })
  return lines.join('\n')
}

export function unresolvedReviewNotes(notes: ReviewNote[]): ReviewNote[] {
  return notes.filter((note) => note.state === 'open')
}

export interface DiffFocusTarget {
  conversationId: string
  attemptId?: string | null
  projectId?: string | null
  path?: string | null
}

let pendingDiffFocus: DiffFocusTarget | null = null
const diffFocusListeners = new Set<(target: DiffFocusTarget) => void>()

/** Ask the Diff tab to open a specific attempt/project/file for the conversation. */
export function requestDiffFocus(target: DiffFocusTarget): void {
  pendingDiffFocus = { ...target }
  for (const listener of diffFocusListeners) listener(pendingDiffFocus)
}

export function consumeDiffFocus(conversationId: string): DiffFocusTarget | null {
  if (!pendingDiffFocus || pendingDiffFocus.conversationId !== conversationId) return null
  const target = pendingDiffFocus
  pendingDiffFocus = null
  return target
}

export function subscribeDiffFocus(listener: (target: DiffFocusTarget) => void): () => void {
  diffFocusListeners.add(listener)
  return () => {
    diffFocusListeners.delete(listener)
  }
}
