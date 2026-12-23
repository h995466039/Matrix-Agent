import assert from 'node:assert/strict'
import test from 'node:test'
import { RelayDatabase } from '../src/db.js'
import { ApiError } from '../src/errors.js'
import { StudioLockService } from '../src/studio/locks.js'

function setup() {
  const db = new RelayDatabase(':memory:')
  const now = new Date().toISOString()
  db.prepare(
    `INSERT INTO projects(id, code, name, name_en, path, branch, writer_lock, allowed_harnesses_json,
      worktree_root, auto_cross_review, policy, policy_en, last_commit, last_activity, created_at, updated_at)
     VALUES ('PRJ-1','ORD','Orders','Orders','C:/repo/orders','main',NULL,'["PI"]','C:/wt',0,'','','abc','','',?)`,
  ).run(now)
  const locks = new StudioLockService(db)
  return { db, locks }
}

test('Studio project lock serializes writers across conversations', () => {
  const { db, locks } = setup()
  try {
    const lock = locks.acquire({
      projectId: 'PRJ-1',
      conversationId: 'CNV-1',
      holderKind: 'attempt',
      holderId: 'ATT-1',
    })
    assert.equal(lock.holderId, 'ATT-1')
    assert.equal(locks.inspect('PRJ-1').active, true)

    assert.throws(
      () =>
        locks.acquire({
          projectId: 'PRJ-1',
          conversationId: 'CNV-2',
          holderKind: 'attempt',
          holderId: 'ATT-2',
        }),
      (error: unknown) =>
        error instanceof ApiError &&
        error.statusCode === 409 &&
        error.code === 'WRITER_LOCK_CONFLICT' &&
        (error.details as any).holderConversationId === 'CNV-1',
    )

    // Re-acquiring by the same holder renews the lease without conflict.
    const renewed = locks.acquire({
      projectId: 'PRJ-1',
      conversationId: 'CNV-1',
      holderKind: 'attempt',
      holderId: 'ATT-1',
    })
    assert.equal(renewed.holderId, 'ATT-1')

    assert.equal(locks.release('PRJ-1', 'ATT-2'), false)
    assert.equal(locks.release('PRJ-1', 'ATT-1'), true)
    const second = locks.acquire({
      projectId: 'PRJ-1',
      conversationId: 'CNV-2',
      holderKind: 'action',
      holderId: 'ACT-2',
    })
    assert.equal(second.holderId, 'ACT-2')
  } finally {
    db.close()
  }
})

test('Studio project lock respects legacy writer locks and expired leases', async () => {
  const { db, locks } = setup()
  try {
    db.prepare('UPDATE projects SET writer_lock = ? WHERE id = ?').run('RUN-LEGACY', 'PRJ-1')
    assert.throws(
      () =>
        locks.acquire({
          projectId: 'PRJ-1',
          conversationId: 'CNV-1',
          holderKind: 'attempt',
          holderId: 'ATT-1',
        }),
      (error: unknown) => error instanceof ApiError && error.code === 'WRITER_LOCK_CONFLICT',
    )
    db.prepare('UPDATE projects SET writer_lock = NULL WHERE id = ?').run('PRJ-1')
    locks.acquire({
      projectId: 'PRJ-1',
      conversationId: 'CNV-1',
      holderKind: 'attempt',
      holderId: 'ATT-1',
      leaseMs: 5_000,
    })
    db.prepare('UPDATE studio_project_locks SET lease_until = ? WHERE project_id = ?').run(
      new Date(Date.now() - 1_000).toISOString(),
      'PRJ-1',
    )
    assert.equal(locks.inspect('PRJ-1').active, false)
    const lock = locks.acquire({
      projectId: 'PRJ-1',
      conversationId: 'CNV-2',
      holderKind: 'action',
      holderId: 'ACT-2',
    })
    assert.equal(lock.holderId, 'ACT-2')
    assert.equal(locks.releaseConversation('CNV-2'), 1)
    assert.equal(locks.inspect('PRJ-1').active, false)
  } finally {
    db.close()
  }
})
