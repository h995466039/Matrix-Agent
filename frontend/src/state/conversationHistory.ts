import type { ConversationEntry, ConversationPage } from '../types'

export type ConversationDirection = 'earlier' | 'latest'

export function conversationCursor(history: ConversationPage | undefined, direction: ConversationDirection) {
  if (!history?.entries.length) return undefined
  return direction === 'earlier'
    ? { before: history.entries[0].seq }
    : { after: history.entries[history.entries.length - 1].seq }
}

export function mergeConversationPage(
  missionId: string,
  history: ConversationPage | undefined,
  page: ConversationPage,
  direction: ConversationDirection,
): ConversationPage {
  if (page.missionId !== missionId || (history && history.missionId !== missionId)) throw new Error('Wrong conversation')
  if (!history?.entries.length) return page
  const first = history.entries[0].seq
  const last = history.entries[history.entries.length - 1].seq
  const earlier = direction === 'earlier'
  const added = page.entries.filter(entry => earlier ? entry.seq < first : entry.seq > last)
  if (page.hasMore && !added.length) throw new Error('Conversation cursor stalled')
  return {
    ...page,
    entries: !added.length ? history.entries : earlier ? [...added, ...history.entries] : [...history.entries, ...added],
    hasMore: earlier ? page.hasMore : history.hasMore,
  }
}

export function conversationRows(entries: ConversationEntry[]) {
  const rows: ConversationEntry[] = []
  for (const entry of entries) {
    const prior = rows[rows.length - 1]
    if (entry.kind === 'output' && entry.runId && entry.attempt && prior?.kind === 'output' &&
        prior.state === 'partial' && prior.runId === entry.runId && prior.attempt === entry.attempt &&
        prior.actor === entry.actor && prior.projectCode === entry.projectCode && prior.outputGroup === entry.outputGroup) {
      rows[rows.length - 1] = { ...entry, seq: prior.seq, body: prior.body + entry.body }
    } else {
      rows.push(entry)
    }
  }
  return rows
}
