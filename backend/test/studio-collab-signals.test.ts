import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { RelayDatabase } from '../src/db.js'
import { collabAlerts, collabCandidates, collabProfiles, STALL_THRESHOLD_MS } from '../src/system-one/collab-signals.js'

const start = '2026-02-02T12:00:00.000Z'
const later = '2026-02-02T12:04:00.000Z'
const now = Date.parse(start) + STALL_THRESHOLD_MS

function fixture(t: TestContext) {
  const db = new RelayDatabase(':memory:')
  t.after(() => db.close())
  db.exec(`
    INSERT INTO studio_spaces(id, name, exchange_parent_dir, exchange_dir, created_at, updated_at)
    VALUES ('space','Space','root','dir','${start}','${start}');
    INSERT INTO studio_collab_runs(id, space_id, title, created_by, created_at, updated_at)
    VALUES ('run','space','A','operator','${start}','${start}'), ('other','space','B','operator','${start}','${start}');
    INSERT INTO studio_collab_tasks(id, run_id, title, created_by, created_at, updated_at)
    VALUES ('task','run','WEB 前端修复','operator','${start}','${start}'),
           ('second','run','Another task','operator','${start}','${start}'),
           ('foreign','other','Private','operator','${start}','${start}');
  `)
  function member(id: string, role = 'worker', state = 'idle') {
    db.prepare(`INSERT INTO studio_agent_sessions(id, space_id, agent_id, mode, title, state, model, created_at, updated_at)
      VALUES (?, 'space', 'pi', 'chat', ?, ?, 'test-model', ?, ?)`).run(id, id, state, start, start)
    db.prepare(`INSERT INTO studio_collab_participants(run_id, session_id, role, joined_at)
      VALUES ('run', ?, ?, ?)`).run(id, role, start)
  }
  function dispatch(id: string, state: string, session: string | null = 'agent', task: string | null = 'task') {
    db.prepare(`INSERT INTO studio_collab_dispatches(id, run_id, task_id, worker_session_id, state, created_at, settled_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, task === 'foreign' ? 'other' : 'run', task, session, state, start,
      ['settled','failed','canceled'].includes(state) ? start : null)
  }
  member('agent')
  return { db, member, dispatch }
}

test('profiles respect current membership, capabilities, project labels and run-local history', t => {
  const { db, member, dispatch } = fixture(t)
  member('web')
  member('left')
  member('foreign')
  db.exec(`
    INSERT INTO projects(id, code, name, name_en, path, branch, allowed_harnesses_json, worktree_root,
      last_commit, last_activity, created_at, updated_at)
    VALUES ('prj', 'WEB', 'Web', 'Web', '/web', 'main', '[]', '/wt', '', '', '${start}', '${start}');
    INSERT INTO studio_space_members(space_id, project_id, target_json, tree_mode) VALUES ('space','prj','{}','member');
    INSERT INTO studio_workspace_worktrees(id,space_id,project_id,path,branch,kind,labels_json,created_at)
    VALUES ('wt','space','prj','/wt','main','member','["前端"]','${start}');
    UPDATE studio_agent_sessions SET project_id='prj', worktree_id='wt', capabilities_json='{"terminal":true}' WHERE id='web';
    UPDATE studio_agent_sessions SET space_id='another' WHERE id='foreign';
    UPDATE studio_collab_participants SET left_at='${later}' WHERE session_id='left';
    UPDATE studio_collab_tasks SET state='done', labels_json='["React"]' WHERE id='second';
  `)
  dispatch('worked', 'settled', 'web', 'second')
  dispatch('outside', 'failed', 'web', 'foreign')
  const profiles = collabProfiles(db, 'run')
  assert.deepEqual(profiles.map((profile) => profile.sessionId), ['agent', 'web'])
  assert.deepEqual(profiles[1], {
    sessionId: 'web', agentId: 'pi', title: 'web', model: 'test-model', role: 'worker', state: 'idle',
    projectCode: 'WEB', skills: ['前端', '终端', 'React'], activeDispatches: 0, settled: 1, failed: 0, available: true,
  })
  const matches = collabCandidates(db, 'run', 'task', profiles)
  assert.equal(matches[0]?.sessionId, 'web')
  assert.match(matches[0]!.reasons.join(' '), /项目匹配 WEB.*能力匹配 前端/)
  assert.ok(matches[0]!.score > matches[1]!.score)
  db.prepare('UPDATE studio_collab_participants SET joined_at = ? WHERE session_id = ?').run(later, 'web')
  const rejoined = collabProfiles(db, 'run').find((profile) => profile.sessionId === 'web')!
  assert.equal(rejoined.settled, 0)
  assert.equal(rejoined.skills.includes('React'), false)
  db.exec("UPDATE studio_workspace_worktrees SET removed_at = 'removed'")
  assert.deepEqual(collabCandidates(db, 'run', 'task', profiles).map((row) => row.sessionId), ['agent'])
})

test('candidate snapshots honor eligibility, availability, assignee, task ownership and dispatch capacity', t => {
  const { db, member, dispatch } = fixture(t)
  member('observer', 'observer')
  member('busy', 'worker', 'running')
  member('offline', 'worker', 'failed')
  member('queued')
  member('pending-message')
  db.exec(`INSERT INTO studio_agent_messages(id,session_id,client_request_id,direction,body,state,created_at)
    VALUES ('later','pending-message','incoming','in','pending','queued','${start}')`)
  member('coord', 'coordinator')
  dispatch('load', 'queued', 'queued', 'second')
  const profiles = collabProfiles(db, 'run')
  assert.equal(profiles.find((agent) => agent.sessionId === 'queued')?.activeDispatches, 1)
  assert.deepEqual(profiles.filter((profile) => profile.available).map((row) => row.sessionId), ['agent', 'coord'])
  const candidates = () => collabCandidates(db, 'run', 'task', profiles).map((row) => row.sessionId)
  assert.deepEqual(candidates(), ['agent', 'coord'])
  assert.deepEqual(collabCandidates(db, 'run', 'second'), [])
  assert.deepEqual(collabCandidates(db, 'run', 'foreign'), [])
  db.exec(`UPDATE studio_collab_runs SET policy_json = '{"maxActiveDispatches":1}' WHERE id = 'run'`)
  assert.deepEqual(candidates(), [])
  db.exec("UPDATE studio_collab_runs SET policy_json = '{}' WHERE id = 'run'")
  db.exec("UPDATE studio_collab_tasks SET state='blocked', assignee_session_id='coord' WHERE id='task'")
  assert.deepEqual(candidates(), ['coord'])
  db.exec("UPDATE studio_agent_sessions SET state='running' WHERE id='coord'")
  assert.deepEqual(candidates(), [])
  db.exec("UPDATE studio_collab_tasks SET state='done', assignee_session_id=NULL WHERE id='task'")
  assert.deepEqual(candidates(), [])
  db.exec("UPDATE studio_collab_tasks SET state='in_progress' WHERE id='task'")
  assert.deepEqual(candidates(), ['agent'])
  db.exec("UPDATE studio_collab_runs SET state='paused' WHERE id='run'")
  assert.deepEqual(candidates(), [])
})

test('stall detection follows the latest attributable progress and suppresses deliberate waits', t => {
  const { db, dispatch } = fixture(t)
  dispatch('a', 'running')
  assert.deepEqual(collabAlerts(db, 'run', now - 1), [])
  assert.deepEqual(collabAlerts(db, 'run', now), [{
    kind: 'stalled', taskId: 'task', dispatchId: 'a', sessionId: 'agent', count: 1, lastActivityAt: start,
  }])
  db.prepare('UPDATE studio_agent_sessions SET last_activity_at = ?').run(later)
  assert.deepEqual(collabAlerts(db, 'run', now), [])
  // Other dispatches using this session cannot keep a stale assignment alive.
  dispatch('b', 'running', 'agent', 'foreign')
  assert.equal(collabAlerts(db, 'run', now).length, 1)
  db.exec(`INSERT INTO studio_collab_messages(id,run_id,from_kind,from_session_id,to_kind,kind,body,task_id,created_at)
    VALUES ('note','run','session','agent','broadcast','info','working','task','${later}')`)
  assert.deepEqual(collabAlerts(db, 'run', now), [])
  db.exec(`INSERT INTO studio_collab_gates(id,run_id,task_id,title,created_at) VALUES ('gate','run','task','wait','${start}')`)
  assert.deepEqual(collabAlerts(db, 'run', now + STALL_THRESHOLD_MS), [])
  db.exec("UPDATE studio_collab_gates SET state='resolved'")
  assert.equal(collabAlerts(db, 'run', now + STALL_THRESHOLD_MS)[0]?.lastActivityAt, later)
  db.exec("UPDATE studio_collab_tasks SET state = 'blocked' WHERE id = 'task'")
  assert.deepEqual(collabAlerts(db, 'run', now + STALL_THRESHOLD_MS), [])
})

test('only consecutive failed attempts for one task raise an alert, even across worker replacement', t => {
  const { db, dispatch, member } = fixture(t)
  member('other-worker')
  dispatch('a', 'failed')
  dispatch('b', 'failed', 'agent', 'second')
  dispatch('c', 'settled')
  dispatch('d', 'failed', null)
  assert.deepEqual(collabAlerts(db, 'run', now), [])
  dispatch('e', 'failed', 'other-worker')
  assert.deepEqual(collabAlerts(db, 'run', now), [{
    kind: 'repeated_failure', taskId: 'task', dispatchId: 'e', sessionId: 'other-worker', count: 2, lastActivityAt: start,
  }])
  dispatch('f', 'running')
  assert.deepEqual(collabAlerts(db, 'run', now - 1), [])
  db.exec("UPDATE studio_collab_dispatches SET state='settled' WHERE id='f'")
  db.prepare('UPDATE studio_collab_participants SET left_at = ? WHERE session_id = ?').run(later, 'agent')
  assert.deepEqual(collabAlerts(db, 'run', now), [])
  dispatch('g', 'failed', 'other-worker', null)
  dispatch('h', 'failed', 'other-worker', null)
  assert.deepEqual(collabAlerts(db, 'run', now), [])
})

test('only linked system settlement headers count as timeout failures and newer task state supersedes them', t => {
  const { db, dispatch } = fixture(t)
  dispatch('a', 'settled')
  db.exec(`
    INSERT INTO studio_collab_messages(id,run_id,from_kind,to_kind,kind,body,task_id,created_at)
      VALUES ('msg','run','session','coordinator','result','Dispatch a settled (timeout).','task','${start}');
    UPDATE studio_collab_dispatches SET result_message_id='msg' WHERE id='a';
  `)
  assert.deepEqual(collabAlerts(db, 'run', now), [])
  db.exec("UPDATE studio_collab_messages SET from_kind='system'")
  assert.equal(collabAlerts(db, 'run', now)[0]?.kind, 'timeout')
  const profile = collabProfiles(db, 'run')[0]!
  assert.equal(profile.settled, 0)
  assert.equal(profile.failed, 1)
  db.prepare('UPDATE studio_collab_tasks SET updated_at=? WHERE id=?').run(later, 'task')
  assert.deepEqual(collabAlerts(db, 'run', now), [])
})
