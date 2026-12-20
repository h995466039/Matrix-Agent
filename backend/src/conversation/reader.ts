import { setImmediate } from 'node:timers/promises'
import type { RelayDatabase } from '../db.js'
import { notFound } from '../errors.js'
import type { ConversationEntry, ConversationPage } from '../types/conversation.js'
import { nowIso } from '../util.js'
import { redactPublicText } from './public-text.js'

export type { ConversationEntry, ConversationPage } from '../types/conversation.js'

interface EntryRow {
  seq: number
  kind: ConversationEntry['kind']
  created_at: string
  actor: ConversationEntry['actor']
  author: string
  body: string
  metadata: string
}

export function publicEntry(row: EntryRow, authToken?: string): ConversationEntry {
  const metadata = JSON.parse(row.metadata)
  const entry: ConversationEntry = {
    seq: row.seq,
    kind: row.kind,
    createdAt: row.created_at,
    actor: row.actor,
    author: redactPublicText(row.author, authToken),
    body: redactPublicText(row.body, authToken),
  }
  for (const field of ['state', 'topic', 'originalBody', 'projectCode', 'toProjectCode', 'sourceId', 'parentId', 'runId'] as const) {
    if (typeof metadata[field] === 'string') entry[field] = redactPublicText(metadata[field], authToken)
  }
  if (Number.isSafeInteger(metadata.attempt)) entry.attempt = metadata.attempt
  if (Number.isSafeInteger(metadata.outputGroup)) entry.outputGroup = metadata.outputGroup
  if (Array.isArray(metadata.evidenceSeqs)) entry.evidenceSeqs = metadata.evidenceSeqs.filter(Number.isSafeInteger)
  return entry
}

export function appendPublicOutput(
  db: RelayDatabase, runId: string, attempt: number, part: number, body: string, state: 'partial' | 'final',
  outputGroup = 1,
): void {
  if (!body && state !== 'final') return
  db.prepare(`INSERT INTO conversation_entries(mission_id, kind, created_at, actor, author, body, metadata, source_key)
    SELECT run.mission_id, 'output', ?, 'agent', COALESCE(NULLIF(run.agent_name, ''), run.harness), ?,
      json_object('runId', run.id, 'attempt', run.attempt, 'state', ?, 'outputGroup', ?, 'projectCode', project.code), ?
    FROM runs run JOIN projects project ON project.id = run.project_id WHERE run.id = ? AND run.attempt = ?
    ON CONFLICT(source_key) DO NOTHING`).run(nowIso(), redactPublicText(body), state, outputGroup, `output:${runId}:${attempt}:${part}`, runId, attempt)
}

export async function* readEntries(db: RelayDatabase, missionId: string, highWater: number, authToken?: string) {
  const page = db.prepare(`SELECT * FROM conversation_entries
    WHERE mission_id = ? AND seq > ? AND seq <= ? ORDER BY seq LIMIT 96`)
  let cursor = 0
  while (cursor < highWater) {
    const rows = page.all(missionId, cursor, highWater) as unknown as EntryRow[]
    if (!rows.length) throw new Error('无法确认会话水位。')
    for (const row of rows) yield publicEntry(row, authToken)
    cursor = rows.at(-1)!.seq
    if (cursor < highWater) await setImmediate()
  }
}

export function readConversation(
  db: RelayDatabase, missionId: string, options: { after?: number; before?: number; limit: number }, authToken?: string,
): ConversationPage {
  const snapshot = db.prepare(`SELECT conversation.high_water, conversation.coverage, archive.through_seq,
      archive.synced_at, archive.failures FROM conversations conversation
    JOIN archive_checkpoints archive ON archive.mission_id = conversation.mission_id
    WHERE conversation.mission_id = ?`).get(missionId)
  if (!snapshot) throw notFound('Mission', missionId)
  const highWater = Number(snapshot.high_water)
  const forward = options.after !== undefined
  const records = db.prepare(`SELECT * FROM conversation_entries WHERE mission_id = ? AND seq <= ?
    AND seq ${forward ? '>' : '<'} ? ORDER BY seq ${forward ? 'ASC' : 'DESC'} LIMIT ?`)
    .all(missionId, highWater, options.after ?? options.before ?? Number.MAX_SAFE_INTEGER, options.limit + 1) as unknown as EntryRow[]
  const hasMore = records.length > options.limit
  if (hasMore) records.pop()
  if (!forward) records.reverse()
  const throughSeq = Number(snapshot.through_seq)
  return {
    missionId, highWater, hasMore,
    coverage: snapshot.coverage === 'complete' ? 'complete' : 'partial',
    entries: records.map(row => publicEntry(row, authToken)),
    archive: {
      throughSeq,
      syncedAt: snapshot.synced_at ? String(snapshot.synced_at) : undefined,
      state: throughSeq === highWater ? 'current' : snapshot.failures ? 'retrying' : 'pending',
    },
  }
}
