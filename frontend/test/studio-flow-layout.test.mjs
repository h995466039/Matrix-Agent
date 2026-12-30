import assert from 'node:assert/strict'
import test from 'node:test'
import { layoutFlow, planDependencies } from '../src/studio/bench/flowLayout.ts'

test('parallel plan branches follow step IDs and converge only at their actual consumers', () => {
  const { entries, leaves } = planDependencies([
    { id: 'pay', projectId: 'P', orderIndex: 0, dependsOn: ['api'] },
    { id: 'web', projectId: 'W', orderIndex: 2, dependsOn: [] },
    { id: 'api', projectId: 'A', orderIndex: 1, dependsOn: [] },
  ])
  const nodes = [
    { id: 'plan', kind: 'plan', parents: [] },
    ...entries.map(({ id, parents }) => ({ id, kind: 'step', parents })),
    { id: 'delivery', kind: 'delivery', parents: leaves },
  ]
  const { boxes, edges } = layoutFlow(nodes, 390)
  const byId = Object.fromEntries(boxes.map((box) => [box.node.id, box]))
  assert.equal(byId['step:api'].row, byId['step:web'].row)
  assert.ok(byId['step:api'].x + byId['step:api'].width <= byId['step:web'].x)
  assert.ok(byId['step:pay'].row > byId['step:api'].row)
  assert.deepEqual(edges.map(({ from, to }) => [from.id, to.id]), [
    ['plan', 'step:api'], ['plan', 'step:web'], ['step:api', 'step:pay'],
    ['step:pay', 'delivery'], ['step:web', 'delivery'],
  ])
})

test('only legacy steps without dependency data infer per-project ordering', () => {
  const { entries, leaves } = planDependencies([
    { id: 'third', projectId: 'A', orderIndex: 3, dependsOn: [] },
    { id: 'second', projectId: 'A', orderIndex: 2 },
    { id: 'first', projectId: 'A', orderIndex: 1 },
  ])
  assert.deepEqual(entries.map(({ parents }) => parents), [['plan'], ['step:first'], ['plan']])
  assert.deepEqual(leaves, ['step:second', 'step:third'])
})

test('an incomplete or cyclic projection still renders each node once without reverse links', () => {
  const { boxes, edges } = layoutFlow([
    { id: 'a', kind: 'step', parents: ['b'] },
    { id: 'b', kind: 'step', parents: ['a'] },
    { id: 'c', kind: 'step', parents: ['missing'] },
  ], 280)
  assert.equal(boxes.length, 3)
  assert.equal(edges.length, 0)
})
