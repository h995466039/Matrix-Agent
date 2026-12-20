import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { writeMissionArchive } from '../src/archive/mission.js'
import { readEntries } from '../src/conversation/reader.js'
import { RelayDatabase } from '../src/db.js'
import { makeTempDir } from './helper.js'

function fixture(context: TestContext) {
  const root = makeTempDir('relay-mission-archive-')
  const db = new RelayDatabase(':memory:')
  context.after(() => db.close())
  db.exec(`
    INSERT INTO projects(id, code, name, name_en, path, branch, allowed_harnesses_json, worktree_root, last_commit, last_activity, created_at, updated_at)
      VALUES ('PRJ-A', 'WEB', 'Web', 'Web', 'web', 'main', '["PI"]', 'worktrees', 'abc', 'now', 'now', 'now');
    INSERT INTO missions(id, code, name, name_en, brief, status, phase, owner, updated_at, created_at, project_ids_json)
      VALUES ('MSN-1', 'MSN-1', '统一登录', 'Login', '保留会话，RELAY_AUTH_TOKEN=sample-secret',
        'blocked', 'implementing', 'operator', 'now', 'now', '["PRJ-A"]');
  `)
  const folder = path.join(root, 'archives', 'spaces', 'unscoped', 'missions', 'MSN-1')
  const readFile = (name: string) => fs.readFileSync(path.join(folder, name), 'utf8')
  const water = () => Number(db.prepare('SELECT high_water FROM conversations WHERE mission_id = ?').get('MSN-1')?.high_water)
  const archive = (cursor = water()) => writeMissionArchive(db, root, 'MSN-1', cursor, 'known-platform-token')
  return { db, root, folder, readFile, water, archive }
}

test('offline archive is a redacted public record with per-attempt artifact references, not a copy of logs or prompts', async context => {
  const { db, root, readFile, archive, water } = fixture(context)
  db.exec(`
    INSERT INTO runs(id, mission_id, project_id, task_id, task, task_en, prompt, harness, state, phase, phase_en,
      branch, worktree, started_at, base_commit, created_at, updated_at, blocked_reason)
      VALUES ('RUN-W', 'MSN-1', 'PRJ-A', 'TSK-1', '实现登录', 'Login', 'private-harness-prompt', 'PI', 'failed',
        '停止', 'Stopped', 'work', 'worktree', 'now', 'abc', 'now', 'now', '进程中断');
    INSERT INTO run_events(id, run_id, time, kind, text, text_en)
      VALUES ('LOG-1', 'RUN-W', 'now', 'tool', 'private-tool-output', 'private-tool-output');
    INSERT INTO approvals(id, run_id, mission_id, project_code, requested_by, risk, state, title, title_en,
      requested_action, requested_action_en, rationale, rationale_en, trigger_type, requested_at)
      VALUES ('APP-1', 'RUN-W', 'MSN-1', 'WEB', 'User', 'high', 'pending', '申请解除写锁', 'Unlock',
        'unlock', 'unlock', '', '', 'lockRelease', 'now');
    INSERT INTO mission_messages(id, mission_id, author_type, author_name, type, body, created_at)
      VALUES ('MSG-1', 'MSN-1', 'human', 'User', 'decision', '保留登录记录 known-platform-token

![外部图片](https://example.invalid/test)
<img src="https://example.invalid/test">
Bearer other-secret', 'now');
    UPDATE conversations SET coverage = 'partial' WHERE mission_id = 'MSN-1';
  `)
  db.prepare(`INSERT INTO artifacts(id, run_id, mission_id, project_code, harness, name, kind, size_bytes,
    checksum_sha256, storage_path, summary, created_at, attempt)
    VALUES ('ART-1', 'RUN-W', 'MSN-1', 'WEB', 'PI', 'login.patch', 'patch', 3, 'abc', ?, 'private-summary', 'now', 1)`)
    .run(path.join(root, 'artifacts', 'RUN-W', 'ART-1-login.patch'))
  await archive()
  const status = readFile('STATUS.md')
  assert.match(status, /历史记录可能不完整/)
  assert.match(status, /受阻/)
  assert.match(status, /未确认可签收的交付/)
  const decisions = readFile('DECISIONS.md')
  assert.match(decisions, /保留登录记录/)
  assert.match(decisions, /审批 · pending[\s\S]*申请解除写锁/)
  assert.doesNotMatch(decisions, /^\s{0,3}(?:!\[|<img)/m)
  assert.match(readFile('projects/WEB.md'), /RUN-W \/ 尝试 1/)
  assert.match(readFile('DELIVERY.md'), /login\.patch/)
  assert.match(readFile('DELIVERY.md'), /校验和：abc/)
  const index = JSON.parse(readFile('artifacts.json'))
  assert.equal(index.highWater, water())
  assert.equal(index.artifacts[0].relativePath, 'RUN-W/ART-1-login.patch')
  assert.equal(index.artifacts[0].attempt, 1)
  for (const name of ['STATUS.md', 'CONVERSATION.md', 'DECISIONS.md', 'DELIVERY.md', 'artifacts.json', 'projects/WEB.md']) {
    const body = readFile(name)
    assert.ok(!body.includes(root))
    assert.doesNotMatch(body, /sample-secret|known-platform-token|other-secret|private-(tool|harness|summary)/)
  }
  db.exec(`UPDATE approvals SET state = 'rejected', decided_at = 'later' WHERE id = 'APP-1';
    UPDATE runs SET state = 'running', attempt = 2, blocked_reason = NULL WHERE id = 'RUN-W'`)
  await archive()
  assert.match(readFile('DECISIONS.md'), /审批 · pending[\s\S]*审批 · rejected/)
  assert.match(readFile('projects/WEB.md'), /RUN-W \/ 尝试 1[\s\S]*RUN-W \/ 尝试 2/)
  assert.equal(JSON.parse(readFile('artifacts.json')).artifacts[0].attempt, 1)
})

test('offline archive advances STATUS last, rejects stale watermarks and supports retry after partial write', async context => {
  const { db, folder, archive, water, readFile } = fixture(context)
  const before = water()
  await archive(before)
  const original = readFile('STATUS.md')
  db.exec("UPDATE missions SET status = 'completed', phase = 'completed' WHERE id = 'MSN-1'")
  assert.ok(water() > before)
  await assert.rejects(archive(before), /水位/)
  const delivery = path.join(folder, 'DELIVERY.md')
  fs.renameSync(delivery, `${delivery}.previous`)
  fs.mkdirSync(delivery)
  await assert.rejects(archive(), /普通文件/)
  assert.equal(readFile('STATUS.md'), original)
  fs.rmdirSync(delivery)
  await archive()
  assert.match(readFile('STATUS.md'), /执行已结束，不代表已通过验收/)
  assert.match(readFile('STATUS.md'), new RegExp(`记录 #${water()} `))
  assert.ok(!fs.readdirSync(folder).some(file => file.endsWith('.tmp')))
})

test('offline archive refuses to traverse a linked directory beneath application data', async context => {
  const { root, archive } = fixture(context)
  const outside = makeTempDir('relay-archive-outside-')
  fs.symlinkSync(outside, path.join(root, 'archives'), 'junction')
  await assert.rejects(archive(), /独立的本地目录/)
  assert.deepEqual(fs.readdirSync(outside), [])
})

test('long conversation export yields between pages and excludes writes after the snapshot', async context => {
  const { db, water, archive, readFile } = fixture(context)
  db.exec(`WITH RECURSIVE history(num) AS (SELECT 1 UNION ALL SELECT num + 1 FROM history WHERE num < 10000)
    INSERT INTO mission_messages(id, mission_id, author_type, author_name, type, body, created_at)
    SELECT 'MSG-' || num, 'MSN-1', 'agent', 'Web', 'note', '进展-' || num, 'now' FROM history`)
  const highWater = water()
  const writing = archive(highWater)
  let count = 0
  let countAtYield = 0
  setImmediate(() => {
    countAtYield = count
    db.exec("UPDATE missions SET status = 'completed', phase = 'completed' WHERE id = 'MSN-1'")
  })
  for await (const entry of readEntries(db, 'MSN-1', highWater)) {
    assert.ok(entry.seq <= highWater)
    if (entry.kind === 'message') assert.equal(entry.body, `进展-${++count}`)
  }
  await writing
  assert.ok(countAtYield > 0 && countAtYield < count)
  assert.equal(count, 10000)
  assert.ok(water() > highWater)
  assert.equal(readFile('CONVERSATION.md').match(/进展-\d+/g)?.length, count)
  assert.match(readFile('STATUS.md'), /受阻/)
  assert.doesNotMatch(readFile('CONVERSATION.md'), /completed/)
})

test('both project archives show the original exchange, while delivery remains pending until explicitly accepted', async context => {
  const { db, readFile, archive } = fixture(context)
  db.exec(`
    INSERT INTO projects(id, code, name, name_en, path, branch, allowed_harnesses_json, worktree_root, last_commit, last_activity, created_at, updated_at)
      VALUES ('PRJ-B', 'AUTH', 'Auth', 'Auth', 'auth', 'main', '["PI"]', 'worktrees', 'abc', 'now', 'now', 'now');
    INSERT INTO mission_threads(id, mission_id, project_id, harness, created_at, updated_at)
      VALUES ('T-WEB', 'MSN-1', 'PRJ-A', 'PI', 'now', 'now'), ('T-AUTH', 'MSN-1', 'PRJ-B', 'PI', 'now', 'now');
    INSERT INTO mission_messages(id, mission_id, thread_id, to_thread_id, author_type, author_name, type, body, state, parent_id, created_at)
      VALUES ('MSG-Q', 'MSN-1', 'T-WEB', 'T-AUTH', 'agent', 'Web', 'question', '多久过期？', 'resolved', NULL, 'now'),
        ('MSG-A', 'MSN-1', 'T-AUTH', 'T-WEB', 'agent', 'Auth', 'answer', '两小时。', 'resolved', 'MSG-Q', 'now');
    INSERT INTO mission_plans(id, mission_id, state, created_at, updated_at) VALUES ('PLAN-1', 'MSN-1', 'aligned', 'now', 'now');
    INSERT INTO mission_steps(id, mission_id, plan_id, project_id, title, state, acceptance_state, created_at, updated_at)
      VALUES ('STEP-1', 'MSN-1', 'PLAN-1', 'PRJ-A', '接入登录', 'done', 'accepted', 'now', 'now');
    INSERT INTO mission_verifications(id, mission_id, plan_id, scope, subject, state, created_at, updated_at)
      VALUES ('VER-1', 'MSN-1', 'PLAN-1', 'repo', 'WEB', 'passed', 'now', 'now');
    UPDATE missions SET status = 'completed', phase = 'completed' WHERE id = 'MSN-1';
  `)
  const writing = archive()
  db.exec(`INSERT INTO mission_messages(id, mission_id, author_type, author_name, type, body, created_at)
    VALUES ('MSG-NEW', 'MSN-1', 'human', 'User', 'note', '仅下一次同步可见', 'later')`)
  await writing
  assert.match(readFile('CONVERSATION.md'), /计划步骤[\s\S]*接入登录/)
  assert.doesNotMatch(readFile('CONVERSATION.md'), /仅下一次同步可见/)
  for (const code of ['WEB', 'AUTH']) {
    const exchange = readFile(`projects/${code}.md`)
    assert.match(exchange, /WEB · → AUTH[\s\S]*多久过期？/)
    assert.match(exchange, /AUTH · → WEB[\s\S]*回复 MSG-Q[\s\S]*两小时。/)
  }
  assert.match(readFile('STATUS.md'), /交付：待签收/)
  db.exec(`INSERT INTO mission_decisions(id, mission_id, category, subject_type, subject_id, decision, reason, source, evidence_json, created_at)
    VALUES ('DEC-1', 'MSN-1', 'verification', 'delivery', 'PLAN-1', 'accepted', '人工确认', 'human', '{"deliveryRevision":"revision-1"}', 'now')`)
  await archive()
  assert.match(readFile('CONVERSATION.md'), /仅下一次同步可见/)
  assert.match(readFile('STATUS.md'), /交付：已签收/)
  assert.match(readFile('DELIVERY.md'), /revision-1[\s\S]*人工确认/)
})

test('managed archive records delivery revision, report, original criteria coverage and checksums', async context => {
  const { db, folder, archive, readFile } = fixture(context)
  db.exec(`
    UPDATE missions SET brief = '统一登录
验收条件：保留会话；补齐审计日志' WHERE id = 'MSN-1';
    INSERT INTO coordinator_sessions(mission_id, roster_json, route_json)
      VALUES ('MSN-1', '[]', '{"summary":"登录","candidates":[]}');
    INSERT INTO mission_plans(id, mission_id, version, state, summary, created_by, created_at, updated_at)
      VALUES ('PLN-1', 'MSN-1', 1, 'aligned', '统一登录计划', 'coordinator', 'now', 'now');
    UPDATE missions SET plan_id = 'PLN-1' WHERE id = 'MSN-1';
    INSERT INTO mission_steps(id, mission_id, plan_id, project_id, thread_id, title, description, state,
      depends_on_json, acceptance_json, acceptance_state, acceptance_checks_json, order_index, progress, created_at, updated_at)
      VALUES ('STP-1', 'MSN-1', 'PLN-1', 'PRJ-A', NULL, '保留会话', '', 'done', '[]', '["保留会话"]', 'accepted',
        '[{"label":"保留会话","kind":"manual","required":true,"state":"passed","detail":"ok"}]', 0, 100, 'now', 'now');
    INSERT INTO mission_decisions(id, mission_id, category, subject_type, subject_id, decision, state, source,
      reason, evidence_json, created_at)
      VALUES ('DEC-1', 'MSN-1', 'delivery', 'delivery', 'PLN-1', 'accepted', 'resolved', 'human',
        '用户核对后签收', '{"deliveryRevision":"rev123"}', 'now');
    INSERT INTO conversation_entries(mission_id, kind, created_at, actor, author, body, metadata, source_key)
      VALUES ('MSN-1', 'message', 'now', 'coordinator', 'Coordinator', '协调员交付报告：保留会话已通过，审计日志尚未拆分。',
        '{"state":"report","deliveryRevision":"rev123","sourceId":"JOB-1"}', NULL);
  `)
  await archive()
  const delivery = readFile('DELIVERY.md')
  assert.match(delivery, /交付修订：rev123/)
  assert.match(delivery, /协调员交付报告 #\d+/)
  assert.match(delivery, /最近人工决定：已签收/)
  assert.match(delivery, /原始验收条件覆盖/)
  assert.match(delivery, /通过 · 保留会话/)
  assert.match(delivery, /未验证 · 补齐审计日志/)
  assert.match(delivery, /原始验收条件未拆分为工作包或步骤/)
  assert.match(delivery, /按步骤验收矩阵/)
  assert.equal(JSON.parse(readFile('artifacts.json')).deliveryRevision, 'rev123')
  assert.ok(fs.existsSync(path.join(folder, 'COORDINATOR.md')))
  assert.ok(fs.existsSync(path.join(folder, 'COLLABORATION.md')))
})
