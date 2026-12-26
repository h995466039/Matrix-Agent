/**
 * Pure prompt-history navigation for the composer's ArrowUp/ArrowDown recall.
 * Chronological order: oldest prompt first, newest prompt last.
 */

export interface PromptHistoryItemLike {
  id?: string
  seq?: number
  kind?: string
  sourceType?: string | null
  authorRef?: string | null
  body?: string | null
}

export function promptHistoryEntries(
  items: ReadonlyArray<PromptHistoryItemLike> | null | undefined,
): string[] {
  if (!items?.length) return []
  const ordered = items
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => {
      if (item.kind && item.kind !== 'message') return false
      const isUser =
        item.sourceType === 'studio_user' ||
        item.sourceType === 'user_input' ||
        item.authorRef === 'user'
      return isUser && Boolean((item.body ?? '').trim())
    })
    .toSorted((left, right) => {
      const leftSeq = typeof left.item.seq === 'number' ? left.item.seq : left.index
      const rightSeq = typeof right.item.seq === 'number' ? right.item.seq : right.index
      return leftSeq - rightSeq || left.index - right.index
    })
  const entries: string[] = []
  for (const { item } of ordered) {
    const body = (item.body ?? '').trim()
    if (!body) continue
    if (entries[entries.length - 1] === body) continue
    entries.push(body)
  }
  return entries
}

export interface PromptHistoryCursor {
  /** Index into entries, or -1 when not browsing history. */
  index: number
  /** Draft the user had before starting to browse history. */
  draft: string
}

export interface PromptHistoryStep {
  cursor: PromptHistoryCursor
  body: string
  moved: boolean
}

export function stepPromptHistory(input: {
  entries: ReadonlyArray<string>
  cursor: PromptHistoryCursor
  currentValue: string
  direction: 'older' | 'newer'
}): PromptHistoryStep {
  const { entries, cursor, currentValue, direction } = input
  const browsing =
    cursor.index >= 0 &&
    cursor.index < entries.length &&
    currentValue === entries[cursor.index]

  if (direction === 'older') {
    if (!entries.length) return { cursor, body: currentValue, moved: false }
    if (!browsing && currentValue.trim().length > 0) {
      return { cursor, body: currentValue, moved: false }
    }
    const draft = browsing ? cursor.draft : currentValue
    const nextIndex = browsing
      ? Math.max(0, cursor.index - 1)
      : entries.length - 1
    return {
      cursor: { index: nextIndex, draft },
      body: entries[nextIndex] ?? '',
      moved: true,
    }
  }

  if (!browsing) return { cursor, body: currentValue, moved: false }
  if (cursor.index >= entries.length - 1) {
    return {
      cursor: { index: -1, draft: '' },
      body: cursor.draft,
      moved: true,
    }
  }
  const nextIndex = cursor.index + 1
  return {
    cursor: { index: nextIndex, draft: cursor.draft },
    body: entries[nextIndex] ?? '',
    moved: true,
  }
}
