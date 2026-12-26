import assert from 'node:assert/strict'
import test from 'node:test'
import {
  COLLAPSED_CARD_LIMIT,
  findLocateItem,
  hiddenCardCount,
  locateKindsForCard,
  selectVisibleCards,
  shouldCollapseCards,
} from '../src/studio/conversation/statusCardsModel.ts'

const cards = [
  { key: 'replay' },
  { key: 'paused' },
  { key: 'plan' },
  { key: 'decisions' },
  { key: 'recovery' },
  { key: 'delivery-blockers' },
  { key: 'jobs' },
]

test('collapse only applies when there are more than two cards', () => {
  assert.equal(COLLAPSED_CARD_LIMIT, 2)
  assert.equal(shouldCollapseCards(0), false)
  assert.equal(shouldCollapseCards(1), false)
  assert.equal(shouldCollapseCards(2), false)
  assert.equal(shouldCollapseCards(3), true)
  assert.equal(shouldCollapseCards(7), true)
})

test('collapsed view shows the first two priority cards in order', () => {
  assert.deepEqual(
    selectVisibleCards(cards, false).map((card) => card.key),
    ['replay', 'paused'],
  )
  assert.equal(hiddenCardCount(cards.length, false), 5)
})

test('expanded view shows every card in order and zero hidden', () => {
  assert.deepEqual(selectVisibleCards(cards, true), cards)
  assert.equal(hiddenCardCount(cards.length, true), 0)
})

test('two or fewer cards always show all and never report hidden cards', () => {
  const pair = cards.slice(0, 2)
  assert.deepEqual(selectVisibleCards(pair, false), pair)
  assert.equal(hiddenCardCount(2, false), 0)
  assert.equal(hiddenCardCount(1, false), 0)
  assert.equal(hiddenCardCount(0, false), 0)
})

test('selectVisibleCards does not mutate the input list', () => {
  const input = cards.slice()
  const visible = selectVisibleCards(input, false)
  assert.equal(visible.length, 2)
  assert.equal(input.length, 7)
  assert.notEqual(visible, input)
})

test('only cards with related item kinds are locatable', () => {
  assert.deepEqual(locateKindsForCard('plan'), ['plan'])
  assert.deepEqual(locateKindsForCard('decisions'), ['decision'])
  assert.deepEqual(locateKindsForCard('recovery'), ['recovery'])
  assert.deepEqual(locateKindsForCard('delivery-blockers'), ['delivery'])
  assert.deepEqual(locateKindsForCard('delivery-pending'), ['delivery'])
  assert.deepEqual(locateKindsForCard('jobs'), ['activity', 'test'])
  assert.equal(locateKindsForCard('replay'), null)
  assert.equal(locateKindsForCard('state'), null)
  assert.equal(locateKindsForCard('paused'), null)
})

test('findLocateItem picks the latest matching timeline item', () => {
  const items = [
    { id: 'i1', kind: 'message', seq: 1 },
    { id: 'i2', kind: 'plan', seq: 2 },
    { id: 'i3', kind: 'plan', seq: 5 },
    { id: 'i4', kind: 'decision', seq: 3 },
    { id: 'i5', kind: 'decision', seq: 6 },
    { id: 'i6', kind: 'recovery', seq: 4 },
    { id: 'i7', kind: 'delivery', seq: 7 },
    { id: 'i8', kind: 'delivery', seq: 8 },
    { id: 'i9', kind: 'test', seq: 9 },
    { id: 'i10', kind: 'activity', seq: 10 },
  ]
  assert.equal(findLocateItem('plan', items)?.id, 'i3')
  assert.equal(findLocateItem('decisions', items)?.id, 'i5')
  assert.equal(findLocateItem('recovery', items)?.id, 'i6')
  assert.equal(findLocateItem('delivery-blockers', items)?.id, 'i8')
  assert.equal(findLocateItem('delivery-pending', items)?.id, 'i8')
  // Latest across both jobs kinds wins, regardless of which kind it is.
  assert.equal(findLocateItem('jobs', items)?.id, 'i10')
  assert.equal(findLocateItem('jobs', items.slice(0, 9))?.id, 'i9')
  // Cards without a related item kind never locate anything.
  assert.equal(findLocateItem('replay', items), null)
  assert.equal(findLocateItem('state', items), null)
  assert.equal(findLocateItem('paused', items), null)
})

test('findLocateItem tolerates missing items and unpresent kinds', () => {
  assert.equal(findLocateItem('plan', []), null)
  assert.equal(findLocateItem('plan', null), null)
  assert.equal(findLocateItem('plan', undefined), null)
  assert.equal(findLocateItem('plan', [{ id: 'a', kind: 'message', seq: 1 }]), null)

  // Items without seq fall back to timeline (array) order, later wins.
  const ordered = [
    { id: 'a', kind: 'plan' },
    { id: 'b', kind: 'plan' },
    { id: 'c', kind: 'message' },
  ]
  assert.equal(findLocateItem('plan', ordered)?.id, 'b')
})
