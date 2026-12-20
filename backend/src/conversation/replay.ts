import type { RelayDatabase } from '../db.js'
import { notFound } from '../errors.js'
import type { ConversationEntry, MissionReplay, ReplayRelation } from '../types/conversation.js'
import { publicEntry } from './reader.js'

type EntryRow = Parameters<typeof publicEntry>[0]
const PROJECT_LIMIT = 64
const MESSAGE_LIMIT = 96
const TIMELINE_LIMIT = 20

function relationships(messages: ConversationEntry[]): ReplayRelation[] {
  const groups = new Map<string, ReplayRelation>()
  const roots = new Map<string, string>()
  for (const item of messages) {
    const isCase = item.state?.startsWith('case_') && !!item.sourceId
    const parent = !isCase && item.parentId ? roots.get(item.parentId) : undefined
    if (!isCase && !parent && !(item.projectCode && item.toProjectCode)) continue
    const id = isCase ? `case:${item.sourceId}` : parent ?? `message:${item.seq}`
    if (!isCase && item.sourceId) roots.set(item.sourceId, id)
    const group = groups.get(id) ?? { id, kind: isCase ? 'case' : 'message', records: [] as ConversationEntry[] }
    group.records.push(item)
    groups.set(id, group)
  }
  return [...groups.values()].sort((left, right) => right.records.at(-1)!.seq - left.records.at(-1)!.seq)
}

export function readMissionReplay(db: RelayDatabase, missionId: string, at: number, token: string): MissionReplay {
  const anchor = db.prepare(`SELECT entry.*, conversation.coverage FROM conversation_entries entry
    JOIN conversations conversation ON conversation.mission_id = entry.mission_id
    WHERE entry.mission_id = ? AND entry.seq = ?`).get(missionId, at) as (EntryRow & { coverage: MissionReplay['coverage'] }) | undefined
  if (!anchor) throw notFound('会话记录', String(at))
  let limited = false
  const read = (row: EntryRow, limit = 420): ConversationEntry => {
    const entry = publicEntry(row, token)
    if (entry.body.length > limit) entry.body = `${entry.body.slice(0, limit)}…`
    if (entry.originalBody && entry.originalBody.length > limit) entry.originalBody = `${entry.originalBody.slice(0, limit)}…`
    if (entry.evidenceSeqs) {
      const refs = db.prepare(`SELECT seq FROM conversation_entries WHERE mission_id = ? AND seq < ?
        AND seq IN (SELECT value FROM json_each(?)) ORDER BY seq LIMIT 12`).all(missionId, entry.seq, JSON.stringify(entry.evidenceSeqs))
      entry.evidenceSeqs = refs.map(item => Number(item.seq))
    }
    return entry
  }
  const latest = (kind: string, condition = '1') => {
    const row = db.prepare(`SELECT * FROM conversation_entries WHERE mission_id = ? AND kind = ? AND seq <= ?
      AND ${condition} ORDER BY seq DESC LIMIT 1`).get(missionId, kind, at) as EntryRow | undefined
    return row ? read(row, 2400) : undefined
  }
  const projectRows = db.prepare(`SELECT * FROM conversation_entries WHERE seq IN (
      SELECT max(seq) FROM conversation_entries WHERE mission_id = ? AND kind = 'run' AND seq <= ?
        AND json_extract(metadata, '$.projectCode') <> '' AND json_extract(metadata, '$.runId') <> ''
      GROUP BY json_extract(metadata, '$.projectCode') ORDER BY max(seq) DESC LIMIT ?)
    ORDER BY seq DESC`).all(missionId, at, PROJECT_LIMIT + 1) as unknown as EntryRow[]
  const messages = db.prepare(`SELECT * FROM conversation_entries WHERE mission_id = ? AND kind = 'message' AND seq <= ?
    AND (json_extract(metadata, '$.state') GLOB 'case_*' OR json_extract(metadata, '$.parentId') IS NOT NULL OR
      (json_extract(metadata, '$.projectCode') <> '' AND json_extract(metadata, '$.toProjectCode') <> ''))
    ORDER BY seq DESC LIMIT ?`).all(missionId, at, MESSAGE_LIMIT + 1) as unknown as EntryRow[]
  limited = projectRows.length > PROJECT_LIMIT || messages.length > MESSAGE_LIMIT
  const recent = db.prepare(`SELECT * FROM conversation_entries WHERE mission_id = ? AND seq < ?
    ORDER BY seq DESC LIMIT ?`).all(missionId, at, TIMELINE_LIMIT) as unknown as EntryRow[]
  return {
    missionId, at, anchor: read(anchor, 8000), previous: recent[0]?.seq,
    coverage: anchor.coverage, limited,
    goal: latest('goal'), phase: latest('mission'),
    delivery: latest('delivery', `actor = 'human' AND json_extract(metadata, '$.state') IN ('accepted','rework')`),
    report: latest('message', `actor = 'coordinator' AND json_extract(metadata, '$.state') = 'report'`),
    projects: projectRows.slice(0, PROJECT_LIMIT).map(row => read(row)),
    relations: relationships(messages.slice(0, MESSAGE_LIMIT).reverse().map(row => read(row))),
    timeline: recent.map(row => read(row, 120)),
  }
}
