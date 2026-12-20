import assert from 'node:assert/strict'
import test from 'node:test'
import { readConversation } from '../src/conversation/reader.js'
import { RelayDatabase } from '../src/db.js'

test('ten thousand public entries paginate by sequence with the mission index and no gaps', () => {
  const db = new RelayDatabase(':memory:')
  try {
    db.exec(`
      INSERT INTO projects(id, code, name, name_en, path, branch, allowed_harnesses_json, worktree_root,
        last_commit, last_activity, created_at, updated_at)
        VALUES ('P-LONG', 'WEB', 'Web', 'Web', 'web', 'main', '["PI"]', 'wt', 'abc', 'now', 'now', 'now');
      INSERT INTO missions(id, code, name, name_en, brief, status, phase, intent, owner, created_at, updated_at, project_ids_json)
        VALUES ('M-LONG', 'M-LONG', '长历史', 'Long history', '核对长历史分页', 'live', 'implementing', 'build', 'Operator',
          'now', 'now', '["P-LONG"]');
      WITH RECURSIVE history(num) AS (SELECT 1 UNION ALL SELECT num + 1 FROM history WHERE num < 10000)
      INSERT INTO conversation_entries(mission_id, kind, created_at, actor, author, body, metadata, source_key)
        SELECT 'M-LONG', 'message', '2026-01-01T00:00:00.000Z', 'system', 'Relay', '进展-' || num, '{}', NULL FROM history;
    `)
    const highWater = Number((db.prepare('SELECT high_water FROM conversations WHERE mission_id = ?').get('M-LONG') as
      { high_water: number }).high_water)
    assert.ok(highWater >= 10_000)
    const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT * FROM conversation_entries WHERE mission_id = ? AND seq <= ?
      AND seq < ? ORDER BY seq DESC LIMIT ?`).all('M-LONG', highWater, highWater + 1, 61) as Array<{ detail: string }>
    assert.ok(plan.some(row => row.detail.includes('idx_conversation_entries')), JSON.stringify(plan))
    let before: number | undefined
    let pages = 0
    const seen = new Set<number>()
    for (;;) {
      const page = readConversation(db, 'M-LONG', before === undefined ? { limit: 60 } : { before, limit: 60 })
      assert.equal(page.highWater, highWater)
      assert.ok(page.entries.length <= 60)
      assert.ok(page.entries.every((entry, index) => index === 0 || entry.seq > page.entries[index - 1]!.seq))
      assert.ok(page.entries.every(entry => entry.seq <= highWater))
      for (const entry of page.entries) {
        assert.ok(!seen.has(entry.seq))
        seen.add(entry.seq)
      }
      pages += 1
      if (!page.hasMore) break
      before = page.entries[0]!.seq
      assert.ok(before > 0)
    }
    assert.equal(seen.size, highWater)
    assert.ok(pages > 150)
    const latest = readConversation(db, 'M-LONG', { limit: 60 })
    assert.equal(latest.entries.at(-1)?.seq, highWater)
    assert.equal(latest.hasMore, true)
  } finally {
    db.close()
  }
})
