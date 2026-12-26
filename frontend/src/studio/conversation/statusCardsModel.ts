/**
 * Pure view-model helpers for conversation status cards (collapse / expand and
 * timeline locate targets). No runtime imports so unit tests can load this
 * file directly.
 */

export const COLLAPSED_CARD_LIMIT = 2

/** Card key -> timeline item kinds that card can jump to (latest match wins). */
const LOCATE_KINDS: Record<string, readonly string[]> = {
  plan: ['plan'],
  decisions: ['decision'],
  recovery: ['recovery'],
  'delivery-blockers': ['delivery'],
  'delivery-pending': ['delivery'],
  jobs: ['activity', 'test'],
}

export interface LocatableItem {
  id: string
  kind: string
  seq?: number
}

export function shouldCollapseCards(cardCount: number): boolean {
  return cardCount > COLLAPSED_CARD_LIMIT
}

export function hiddenCardCount(cardCount: number, expanded: boolean): number {
  if (expanded || !shouldCollapseCards(cardCount)) return 0
  return cardCount - COLLAPSED_CARD_LIMIT
}

/**
 * Number of cards visible while collapsed. Priority order is whatever order
 * the caller built the cards in, so the first two cards are always the
 * highest-priority ones.
 */
export function selectVisibleCards<T>(cards: readonly T[], expanded: boolean): readonly T[] {
  if (expanded || !shouldCollapseCards(cards.length)) return cards
  return cards.slice(0, COLLAPSED_CARD_LIMIT)
}

export function locateKindsForCard(cardKey: string): readonly string[] | null {
  return LOCATE_KINDS[cardKey] ?? null
}

/**
 * Pick the timeline item a status card should locate. Only cards with a
 * related item kind are locatable; replay/state/paused return null. Among
 * matches the latest item wins (highest `seq`, later array position on ties,
 * array order when items carry no `seq`).
 */
export function findLocateItem<T extends LocatableItem>(
  cardKey: string,
  items: readonly T[] | null | undefined,
): T | null {
  const kinds = locateKindsForCard(cardKey)
  if (!kinds || !items || !items.length) return null
  let best: T | null = null
  for (const item of items) {
    if (!kinds.includes(item.kind)) continue
    if (!best) {
      best = item
      continue
    }
    const bestSeq = typeof best.seq === 'number' ? best.seq : Number.NEGATIVE_INFINITY
    const itemSeq = typeof item.seq === 'number' ? item.seq : Number.NEGATIVE_INFINITY
    if (itemSeq >= bestSeq) best = item
  }
  return best
}
