import type { ConversationEntry, Locale, MissionReplay } from '../../types'

const cases: Record<string, [string, string]> = {
  case_requested: ['提出请求', 'Requested'], case_sent: ['已发送', 'Sent'], case_merged: ['合并重复请求', 'Merged'],
  case_reused: ['沿用已有答复', 'Reused'], case_answered: ['已答复', 'Answered'], case_escalated: ['提交决策', 'Escalated'],
  case_decided: ['已决策', 'Decided'], case_rejected: ['已拒绝', 'Rejected'], case_resolved: ['已落实', 'Resolved'],
}

export function caseEventName(state: string | undefined, locale: Locale) {
  if (!state?.startsWith('case_')) return undefined
  return cases[state]?.[locale === 'zh' ? 0 : 1] ?? state
}

export function replayRowEnds(entries: ConversationEntry[], rows: ConversationEntry[]) {
  const ends = new Map<number, number>()
  let row = 0
  for (const entry of entries) {
    if (rows[row + 1]?.seq === entry.seq) row++
    if (rows[row]) ends.set(rows[row].seq, entry.seq)
  }
  return ends
}

export function validReplay(snapshot: MissionReplay, missionId: string, at: number) {
  return snapshot.missionId === missionId && snapshot.at === at && snapshot.anchor.seq === at &&
    [snapshot.goal, snapshot.phase, snapshot.report, snapshot.delivery, ...snapshot.timeline, ...snapshot.projects,
      ...snapshot.relations.flatMap(relation => relation.records)].every(item => !item || item.seq <= at)
}

/** Real records available in one historical snapshot, deduped and bounded by the anchor. */
export function replayTicks(snapshot: MissionReplay | undefined, at: number): ConversationEntry[] {
  if (!snapshot || snapshot.at !== at) return []
  const bySeq = new Map<number, ConversationEntry>()
  const add = (entry?: ConversationEntry) => {
    if (entry && entry.seq <= at && !bySeq.has(entry.seq)) bySeq.set(entry.seq, entry)
  }
  add(snapshot.anchor); add(snapshot.goal); add(snapshot.phase); add(snapshot.report); add(snapshot.delivery)
  for (const entry of [...snapshot.projects, ...snapshot.timeline, ...snapshot.relations.flatMap(relation => relation.records)]) add(entry)
  return [...bySeq.values()].toSorted((left, right) => left.seq - right.seq)
}
