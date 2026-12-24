import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildFileReferenceToken,
  detectComposerTrigger,
  referenceInsertText,
  referenceQueryForProject,
  sanitizeWorkspaceReferenceHits,
} from '../src/studio/conversation/references.ts'

const project = { id: 'P1', code: 'ORDERS', name: 'Orders Repo' }

test('@ trigger detection preserves existing slash/mention behavior', () => {
  assert.deepEqual(detectComposerTrigger('hello @app', 10), {
    type: 'mention',
    query: 'app',
    start: 6,
    end: 10,
  })
  assert.deepEqual(detectComposerTrigger('/ski', 4), {
    type: 'slash',
    query: 'ski',
    start: 0,
    end: 4,
  })
  assert.equal(detectComposerTrigger('mail@example', 12), null)
  assert.equal(detectComposerTrigger('@a/b ', 5), null)
})

test('@ file reference token uses real project code and real relative path only', () => {
  assert.equal(
    buildFileReferenceToken(project, { path: 'src/app.ts' }),
    '@ORDERS/src/app.ts',
  )
  assert.equal(
    buildFileReferenceToken(project, { path: '/src/nested' }),
    '@ORDERS/src/nested',
  )
  assert.equal(referenceInsertText('@ORDERS/src/app.ts'), '@ORDERS/src/app.ts ')
  // Missing or unsafe paths never become fabricated tokens.
  assert.equal(buildFileReferenceToken(project, { path: '' }), null)
  assert.equal(buildFileReferenceToken(project, { path: '../secret.ts' }), null)
  assert.equal(buildFileReferenceToken(project, { path: 'src//app.ts' }), null)
  assert.equal(buildFileReferenceToken({ id: 'P2', code: '', name: '' }, { path: 'src/app.ts' }), null)
})

test('project-prefixed queries search only the matching remainder and server hits are sanitized', () => {
  assert.equal(referenceQueryForProject('ORDERS/src/app', project), 'src/app')
  assert.equal(referenceQueryForProject('orders', project), 'orders')
  assert.equal(referenceQueryForProject('ORDERS/', project), null)
  assert.equal(referenceQueryForProject('   ', project), null)

  const hits = sanitizeWorkspaceReferenceHits(
    [
      { path: 'src/app.ts', name: 'app.ts', kind: 'file', size: 123 },
      { path: 'src', name: 'src', kind: 'directory' },
      { path: 'src/app.ts', name: 'dup.ts', kind: 'file', size: 99 },
      { path: '../escape.ts', name: 'escape.ts', kind: 'file' },
      { path: '/abs/path.ts', name: 'path.ts', kind: 'file' },
      { path: 'bad.bin' },
      { path: 'x.png', name: 'x.png', kind: 'image' },
      null,
      {},
    ],
    10,
  )
  assert.deepEqual(hits, [
    { path: 'src/app.ts', name: 'app.ts', kind: 'file', size: 123 },
    { path: 'src', name: 'src', kind: 'directory' },
    { path: 'abs/path.ts', name: 'path.ts', kind: 'file' },
  ])
  const limited = sanitizeWorkspaceReferenceHits(
    [
      { path: 'a.ts', name: 'a.ts', kind: 'file' },
      { path: 'b.ts', name: 'b.ts', kind: 'file' },
    ],
    1,
  )
  assert.equal(limited.length, 1)
  assert.deepEqual(sanitizeWorkspaceReferenceHits(null), [])
})
