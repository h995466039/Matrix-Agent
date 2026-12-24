import assert from 'node:assert/strict'
import test from 'node:test'
import type { RelayDatabase } from '../src/db.js'
import { deriveAgentToken } from '../src/auth.js'
import { sha256 } from '../src/util.js'
import { ensureReviewNotesSchema } from '../src/studio/review-notes.js'
import { createTempGitRepo, createTestApp, makeTempDir } from './helper.js'

type TestInstance = Awaited<ReturnType<typeof createTestApp>>
type TestApp = TestInstance['app']

function idempotencyKey(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2, 12)}`
}

const PATCH = [
  'diff --git a/src/orders.ts b/src/orders.ts',
  'index 1111111..2222222 100644',
  '--- a/src/orders.ts',
  '+++ b/src/orders.ts',
  '@@ -1,4 +1,5 @@',
  ' export function createOrder() {',
  '-  return 1',
  '+  return 2',
  '+  // idempotent',
  '   const total = 0',
  '   return total',
  ' }',
  'diff --git a/src/other.ts b/src/other.ts',
  '--- a/src/other.ts',
  '+++ b/src/other.ts',
  '@@ -1 +1 @@',
  '-old',
  '+new',
  '',
].join('\n')

const NEW_PATCH = [
  'diff --git a/src/orders.ts b/src/orders.ts',
  '--- a/src/orders.ts',
  '+++ b/src/orders.ts',
  '@@ -1,4 +1,6 @@',
  ' export function createOrder() {',
  '-  return 1',
  '+  return 2',
  '+  // idempotent',
  '+  // second revision',
  '   const total = 0',
  '   return total',
  ' }',
  '',
].join('\n')

function insertRun(
  db: RelayDatabase,
  input: { id: string; missionId: string; projectId: string; conversationId: string },
): void {
  const now = new Date().toISOString()
  db.prepare(
    `INSERT INTO runs(
      id, mission_id, project_id, task_id, task, task_en, prompt, harness, state, phase, phase_en,
      branch, worktree, started_at, base_commit, created_at, updated_at,
      work_conversation_id, current_attempt_id, step_id
    ) VALUES (?, ?, ?, ?, 'Task', 'Task', 'Prompt', 'PI', 'failed', 'failed', 'Failed',
      'main', '/tmp/worktree', ?, 'base-commit', ?, ?, ?, NULL, NULL)`,
  ).run(
    input.id,
    input.missionId,
    input.projectId,
    `TSK-${input.id}`,
    now,
    now,
    now,
    input.conversationId,
  )
}

function insertAttempt(
  db: RelayDatabase,
  input: {
    id: string
    runId: string
    attemptNo: number
    conversationId: string | null
    projectId: string
    baseCommit?: string
    headCommit?: string | null
  },
): void {
  const now = new Date().toISOString()
  db.prepare(
    `INSERT INTO run_attempts(
      id, run_id, attempt_no, work_conversation_id, member_id, project_id, binding_id, harness,
      protocol, engine_version, config_snapshot_json, worktree, base_commit, head_commit,
      outcome, recovery_state, recovery_review_state, recovery_revision, generation,
      started_at, ended_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, NULL, ?, NULL, 'PI', '', '', '{}', '/tmp/worktree', ?, ?,
      'failed', 'none', 'none', 0, 1, ?, ?, ?, ?)`,
  ).run(
    input.id,
    input.runId,
    input.attemptNo,
    input.conversationId,
    input.projectId,
    input.baseCommit ?? 'base-commit',
    input.headCommit ?? 'head-commit',
    now,
    now,
    now,
    now,
  )
}

function insertChangeItem(
  db: RelayDatabase,
  conversationId: string,
  payload: Record<string, unknown>,
): void {
  const now = new Date().toISOString()
  const seqRow = db
    .prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM work_conversation_items WHERE work_conversation_id = ?')
    .get(conversationId) as { seq: number | bigint }
  const id = `ITM-${Math.random().toString(36).slice(2, 10)}`
  db.prepare(
    `INSERT INTO work_conversation_items(
      id, work_conversation_id, seq, kind, source_type, source_id, source_key, author_ref, body,
      payload_json, item_revision, created_at, updated_at
    ) VALUES (?, ?, ?, 'change', 'attempt_change', ?, ?, 'system', NULL, ?, 0, ?, ?)`,
  ).run(
    id,
    conversationId,
    Number(seqRow.seq) + 1,
    String(payload.attemptId),
    `attempt:${String(payload.attemptId)}:change`,
    JSON.stringify(payload),
    now,
    now,
  )
}

interface Fixture {
  root: string
  app: TestApp
  db: RelayDatabase
  conversationId: string
  projectId: string
  attemptId: string
  patchHash: string
  headers: Record<string, string>
}

async function createFixture(
  t: { after: (fn: () => Promise<void> | void) => void },
  options: { authToken?: string } = {},
): Promise<Fixture> {
  const root = makeTempDir('relay-review-notes-')
  const instance = await createTestApp(root, options.authToken ? { authToken: options.authToken } : {})
  t.after(instance.close)
  const { app, services } = instance
  const headers: Record<string, string> = options.authToken
    ? { authorization: `Bearer ${options.authToken}` }
    : {}

  const repo = createTempGitRepo(root, 'orders')
  const projectRes = await app.inject({
    method: 'POST',
    url: '/api/v1/projects',
    headers,
    payload: { code: 'ORD', name: 'Orders Repo', path: repo, allowedHarnesses: ['PI'] },
  })
  assert.equal(projectRes.statusCode, 201, projectRes.body)
  const projectId = projectRes.json().data.project.id as string

  const convRes = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/conversations',
    headers: { ...headers, 'idempotency-key': idempotencyKey('create') },
    payload: {},
  })
  assert.equal(convRes.statusCode, 201, convRes.body)
  const created = convRes.json().data.conversation as { id: string; revision: number }

  const attachRes = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${created.id}/projects`,
    headers: { ...headers, 'idempotency-key': idempotencyKey('attach') },
    payload: {
      expectedConversationRevision: created.revision,
      projectIds: [projectId],
      purpose: 'Review diff notes in a temporary repository',
    },
  })
  assert.equal(attachRes.statusCode, 200, attachRes.body)
  const attached = attachRes.json().data.conversation as { id: string; activeMissionId: string }

  const attemptId = 'ATT-NOTES-1'
  insertRun(services.db, {
    id: 'RUN-NOTES-1',
    missionId: attached.activeMissionId,
    projectId,
    conversationId: created.id,
  })
  insertAttempt(services.db, {
    id: attemptId,
    runId: 'RUN-NOTES-1',
    attemptNo: 1,
    conversationId: created.id,
    projectId,
    baseCommit: 'base-notes',
    headCommit: 'head-notes',
  })
  const patchHash = sha256(PATCH)
  insertChangeItem(services.db, created.id, {
    attemptId,
    projectId,
    commit: 'head-notes',
    baseCommit: 'base-notes',
    patchHash,
    patch: PATCH,
    files: [
      { path: 'src/orders.ts', additions: 2, deletions: 1, status: 'modified' },
      { path: 'src/other.ts', additions: 1, deletions: 1, status: 'modified' },
    ],
  })
  return {
    root,
    app,
    db: services.db,
    conversationId: created.id,
    projectId,
    attemptId,
    patchHash,
    headers,
  }
}

function noteInput(fixture: Fixture, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    projectId: fixture.projectId,
    attemptId: fixture.attemptId,
    commit: 'head-notes',
    path: 'src/orders.ts',
    side: 'new',
    startLine: 2,
    endLine: 3,
    patchHash: fixture.patchHash,
    body: '  请保持幂等  ',
    ...overrides,
  }
}

test('schema: ensureReviewNotesSchema is idempotent and creates the notes table/indexes', async context => {
  const root = makeTempDir('relay-review-notes-schema-')
  const instance = await createTestApp(root)
  context.after(instance.close)
  const db = instance.services.db
  ensureReviewNotesSchema(db)
  ensureReviewNotesSchema(db)
  assert.ok(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'studio_diff_notes'").get(),
    'studio_diff_notes table exists',
  )
  for (const column of [
    'id',
    'conversation_id',
    'project_id',
    'attempt_id',
    'commit_id',
    'path',
    'side',
    'start_line',
    'end_line',
    'patch_hash',
    'body',
    'state',
    'created_at',
    'updated_at',
  ]) {
    assert.ok(
      db.prepare("SELECT 1 FROM pragma_table_info('studio_diff_notes') WHERE name = ?").get(column),
      `studio_diff_notes.${column} exists`,
    )
  }
  assert.ok(
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_studio_diff_notes_cid'")
      .get(),
    'conversation index exists',
  )
})

test('review notes: CRUD, scope/line/patchHash validation, stale preservation, idempotency and limits', async context => {
  const fixture = await createFixture(context)
  const { app, db, conversationId, projectId, attemptId, patchHash } = fixture
  const baseUrl = `/api/v1/studio/conversations/${conversationId}/review-notes`

  const emptyList = await app.inject({ method: 'GET', url: baseUrl })
  assert.equal(emptyList.statusCode, 200, emptyList.body)
  assert.deepEqual(emptyList.json().data.notes, [])
  assert.deepEqual(emptyList.json().data.summary, { total: 0, unresolved: 0, resolved: 0, stale: 0 })

  const missingConversation = await app.inject({
    method: 'GET',
    url: '/api/v1/studio/conversations/CNV-NOPE/review-notes',
  })
  assert.equal(missingConversation.statusCode, 404, missingConversation.body)

  const noKey = await app.inject({
    method: 'POST',
    url: baseUrl,
    payload: noteInput(fixture),
  })
  assert.equal(noKey.statusCode, 400, noKey.body)
  assert.equal(noKey.json().error.code, 'VALIDATION_ERROR')

  const createKey = idempotencyKey('note-create')
  const createPayload = noteInput(fixture)
  const createdRes = await app.inject({
    method: 'POST',
    url: baseUrl,
    headers: { 'idempotency-key': createKey },
    payload: createPayload,
  })
  assert.equal(createdRes.statusCode, 201, createdRes.body)
  const created = createdRes.json().data
  assert.match(created.id, /^RN-/)
  assert.equal(created.conversationId, conversationId)
  assert.equal(created.projectId, projectId)
  assert.equal(created.attemptId, attemptId)
  assert.equal(created.commit, 'head-notes')
  assert.equal(created.path, 'src/orders.ts')
  assert.equal(created.side, 'new')
  assert.equal(created.startLine, 2)
  assert.equal(created.endLine, 3)
  assert.equal(created.patchHash, patchHash)
  assert.equal(created.body, '请保持幂等')
  assert.equal(created.state, 'open')
  assert.equal(created.stale, false)
  assert.equal(created.currentPatchHash, patchHash)
  assert.equal(
    Number((db.prepare('SELECT COUNT(*) AS count FROM studio_diff_notes').get() as any).count),
    1,
  )

  const replay = await app.inject({
    method: 'POST',
    url: baseUrl,
    headers: { 'idempotency-key': createKey },
    payload: createPayload,
  })
  assert.equal(replay.statusCode, 201, replay.body)
  assert.equal(replay.json().data.id, created.id)
  assert.equal(
    Number((db.prepare('SELECT COUNT(*) AS count FROM studio_diff_notes').get() as any).count),
    1,
  )

  const reused = await app.inject({
    method: 'POST',
    url: baseUrl,
    headers: { 'idempotency-key': createKey },
    payload: noteInput(fixture, { body: '不同请求体' }),
  })
  assert.equal(reused.statusCode, 409, reused.body)
  assert.equal(reused.json().error.code, 'IDEMPOTENCY_KEY_REUSED')

  const oldSideRes = await app.inject({
    method: 'POST',
    url: baseUrl,
    headers: { 'idempotency-key': idempotencyKey('note-old') },
    payload: noteInput(fixture, { side: 'old', startLine: 2, endLine: 2, body: '旧行删除需要确认' }),
  })
  assert.equal(oldSideRes.statusCode, 201, oldSideRes.body)
  assert.equal(oldSideRes.json().data.side, 'old')

  const invalidCases: Array<{ name: string; input: Record<string, unknown>; status: number; code: string }> = [
    {
      name: 'traversal path',
      input: noteInput(fixture, { path: '../secret.ts' }),
      status: 400,
      code: 'VALIDATION_ERROR',
    },
    {
      name: 'path not in diff',
      input: noteInput(fixture, { path: 'src/not-there.ts' }),
      status: 422,
      code: 'TARGET_SCOPE_MISMATCH',
    },
    {
      name: 'line outside new side',
      input: noteInput(fixture, { side: 'new', startLine: 9, endLine: 9 }),
      status: 400,
      code: 'VALIDATION_ERROR',
    },
    {
      name: 'line range spans missing old line',
      input: noteInput(fixture, { side: 'old', startLine: 1, endLine: 6 }),
      status: 400,
      code: 'VALIDATION_ERROR',
    },
    {
      name: 'range too long',
      input: noteInput(fixture, { side: 'new', startLine: 1, endLine: 300 }),
      status: 400,
      code: 'VALIDATION_ERROR',
    },
    {
      name: 'body too long',
      input: noteInput(fixture, { body: 'x'.repeat(4001) }),
      status: 400,
      code: 'VALIDATION_ERROR',
    },
    {
      name: 'empty body',
      input: noteInput(fixture, { body: '   ' }),
      status: 400,
      code: 'VALIDATION_ERROR',
    },
    {
      name: 'wrong patchHash',
      input: noteInput(fixture, { patchHash: '0'.repeat(64) }),
      status: 409,
      code: 'STALE_REFERENCE',
    },
    {
      name: 'wrong commit',
      input: noteInput(fixture, { commit: 'other-commit' }),
      status: 409,
      code: 'STALE_REFERENCE',
    },
    {
      name: 'foreign project',
      input: noteInput(fixture, { projectId: 'PRJ-NOPE' }),
      status: 422,
      code: 'TARGET_SCOPE_MISMATCH',
    },
    {
      name: 'missing attempt',
      input: noteInput(fixture, { attemptId: 'ATT-NOPE' }),
      status: 404,
      code: 'RESOURCE_NOT_FOUND',
    },
  ]
  for (const invalid of invalidCases) {
    const res = await app.inject({
      method: 'POST',
      url: baseUrl,
      headers: { 'idempotency-key': idempotencyKey('note-invalid') },
      payload: invalid.input,
    })
    assert.equal(res.statusCode, invalid.status, `${invalid.name}: ${res.body}`)
    assert.equal(res.json().error.code, invalid.code, `${invalid.name}: ${res.body}`)
  }
  const staleDetail = await app.inject({
    method: 'POST',
    url: baseUrl,
    headers: { 'idempotency-key': idempotencyKey('note-stale-detail') },
    payload: noteInput(fixture, { patchHash: 'f'.repeat(64) }),
  })
  assert.equal(staleDetail.statusCode, 409, staleDetail.body)
  assert.equal(staleDetail.json().error.details.currentPatchHash, patchHash)

  assert.equal(
    Number((db.prepare('SELECT COUNT(*) AS count FROM studio_diff_notes').get() as any).count),
    2,
  )

  const allList = await app.inject({ method: 'GET', url: baseUrl })
  assert.equal(allList.statusCode, 200, allList.body)
  assert.equal(allList.json().data.notes.length, 2)
  assert.deepEqual(allList.json().data.summary, { total: 2, unresolved: 2, resolved: 0, stale: 0 })

  const filteredList = await app.inject({
    method: 'GET',
    url: `${baseUrl}?state=open&path=src%2Forders.ts&attemptId=${attemptId}&limit=1`,
  })
  assert.equal(filteredList.statusCode, 200, filteredList.body)
  assert.equal(filteredList.json().data.notes.length, 1)
  assert.equal(filteredList.json().data.summary.total, 2)

  const updateKey = idempotencyKey('note-resolve')
  const resolveRes = await app.inject({
    method: 'PATCH',
    url: `${baseUrl}/${created.id}`,
    headers: { 'idempotency-key': updateKey },
    payload: { state: 'resolved' },
  })
  assert.equal(resolveRes.statusCode, 200, resolveRes.body)
  assert.equal(resolveRes.json().data.state, 'resolved')
  assert.equal(resolveRes.json().data.body, '请保持幂等')
  const resolveReplay = await app.inject({
    method: 'PATCH',
    url: `${baseUrl}/${created.id}`,
    headers: { 'idempotency-key': updateKey },
    payload: { state: 'resolved' },
  })
  assert.equal(resolveReplay.statusCode, 200, resolveReplay.body)
  assert.equal(resolveReplay.json().data.state, 'resolved')

  const editRes = await app.inject({
    method: 'PATCH',
    url: `${baseUrl}/${created.id}`,
    headers: { 'idempotency-key': idempotencyKey('note-edit') },
    payload: { body: '  修改后的批注正文  ' },
  })
  assert.equal(editRes.statusCode, 200, editRes.body)
  assert.equal(editRes.json().data.body, '修改后的批注正文')
  assert.equal(editRes.json().data.state, 'resolved')

  const reopenRes = await app.inject({
    method: 'PATCH',
    url: `${baseUrl}/${created.id}`,
    headers: { 'idempotency-key': idempotencyKey('note-reopen') },
    payload: { state: 'open' },
  })
  assert.equal(reopenRes.statusCode, 200, reopenRes.body)
  assert.equal(reopenRes.json().data.state, 'open')

  const emptyUpdate = await app.inject({
    method: 'PATCH',
    url: `${baseUrl}/${created.id}`,
    headers: { 'idempotency-key': idempotencyKey('note-empty') },
    payload: {},
  })
  assert.equal(emptyUpdate.statusCode, 400, emptyUpdate.body)
  const missingUpdate = await app.inject({
    method: 'PATCH',
    url: `${baseUrl}/RN-NOPE`,
    headers: { 'idempotency-key': idempotencyKey('note-missing') },
    payload: { body: 'x' },
  })
  assert.equal(missingUpdate.statusCode, 404, missingUpdate.body)

  const deleteKey = idempotencyKey('note-delete')
  const deleteRes = await app.inject({
    method: 'DELETE',
    url: `${baseUrl}/${oldSideRes.json().data.id}`,
    headers: { 'idempotency-key': deleteKey },
    payload: {},
  })
  assert.equal(deleteRes.statusCode, 200, deleteRes.body)
  assert.equal(deleteRes.json().data.deleted, true)
  const deleteReplay = await app.inject({
    method: 'DELETE',
    url: `${baseUrl}/${oldSideRes.json().data.id}`,
    headers: { 'idempotency-key': deleteKey },
    payload: {},
  })
  assert.equal(deleteReplay.statusCode, 200, deleteReplay.body)
  assert.equal(
    Number((db.prepare('SELECT COUNT(*) AS count FROM studio_diff_notes').get() as any).count),
    1,
  )
  const deleteAgain = await app.inject({
    method: 'DELETE',
    url: `${baseUrl}/${oldSideRes.json().data.id}`,
    headers: { 'idempotency-key': idempotencyKey('note-delete-2') },
    payload: {},
  })
  assert.equal(deleteAgain.statusCode, 404, deleteAgain.body)

  // Patch changes on the same attempt: existing note becomes stale but keeps its text.
  const newPatchHash = sha256(NEW_PATCH)
  db.prepare(
    `UPDATE work_conversation_items
     SET payload_json = json_set(payload_json, '$.patch', ?, '$.patchHash', ?)
     WHERE work_conversation_id = ? AND source_id = ?`,
  ).run(NEW_PATCH, newPatchHash, conversationId, attemptId)

  const staleList = await app.inject({ method: 'GET', url: baseUrl })
  assert.equal(staleList.statusCode, 200, staleList.body)
  const staleData = staleList.json().data
  assert.deepEqual(staleData.summary, { total: 1, unresolved: 1, resolved: 0, stale: 1 })
  assert.equal(staleData.notes[0].id, created.id)
  assert.equal(staleData.notes[0].stale, true)
  assert.equal(staleData.notes[0].staleReason, 'patch_changed')
  assert.equal(staleData.notes[0].currentPatchHash, newPatchHash)
  assert.equal(staleData.notes[0].body, '修改后的批注正文')
  assert.equal(staleData.notes[0].patchHash, patchHash)

  const oldHashCreate = await app.inject({
    method: 'POST',
    url: baseUrl,
    headers: { 'idempotency-key': idempotencyKey('note-old-hash') },
    payload: noteInput(fixture),
  })
  assert.equal(oldHashCreate.statusCode, 409, oldHashCreate.body)
  assert.equal(oldHashCreate.json().error.details.currentPatchHash, newPatchHash)

  const newCreate = await app.inject({
    method: 'POST',
    url: baseUrl,
    headers: { 'idempotency-key': idempotencyKey('note-new-hash') },
    payload: noteInput(fixture, {
      patchHash: newPatchHash,
      startLine: 2,
      endLine: 4,
      commit: 'head-notes',
      body: '基于新版本的批注',
    }),
  })
  assert.equal(newCreate.statusCode, 201, newCreate.body)
  assert.equal(newCreate.json().data.stale, false)
  assert.equal(newCreate.json().data.currentPatchHash, newPatchHash)

  // Editing a stale note keeps it editable and flagged stale (original patchHash preserved).
  const editStale = await app.inject({
    method: 'PATCH',
    url: `${baseUrl}/${created.id}`,
    headers: { 'idempotency-key': idempotencyKey('note-stale-edit') },
    payload: { body: '过期但保留的原文' },
  })
  assert.equal(editStale.statusCode, 200, editStale.body)
  assert.equal(editStale.json().data.stale, true)
  assert.equal(editStale.json().data.patchHash, patchHash)
  assert.equal(editStale.json().data.body, '过期但保留的原文')

  // Count limit per conversation.
  const insert = db.prepare(
    `INSERT INTO studio_diff_notes(
      id, conversation_id, project_id, attempt_id, commit_id, path, side, start_line, end_line,
      patch_hash, body, state, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, 'new', 2, 2, ?, 'limit', 'open', ?, ?)`,
  )
  const existingCount = Number(
    (db.prepare('SELECT COUNT(*) AS count FROM studio_diff_notes WHERE conversation_id = ?').get(conversationId) as any).count,
  )
  const now = new Date().toISOString()
  for (let index = existingCount; index < 200; index += 1) {
    insert.run(`RN-LIMIT-${index}`, conversationId, projectId, attemptId, 'head-notes', 'src/orders.ts', newPatchHash, now, now)
  }
  const limitRes = await app.inject({
    method: 'POST',
    url: baseUrl,
    headers: { 'idempotency-key': idempotencyKey('note-limit') },
    payload: noteInput(fixture, {
      patchHash: newPatchHash,
      startLine: 2,
      endLine: 2,
      body: '超出数量上限',
    }),
  })
  assert.equal(limitRes.statusCode, 422, limitRes.body)
  assert.equal(limitRes.json().error.code, 'REQUEST_TOO_LARGE')
})

test('review notes auth: reads require a valid token/conversation, writes require operator', async context => {
  const OPERATOR_TOKEN = 'review-notes-operator-token'
  const fixture = await createFixture(context, { authToken: OPERATOR_TOKEN })
  const { app, conversationId } = fixture
  const agentToken = deriveAgentToken(OPERATOR_TOKEN)
  const baseUrl = `/api/v1/studio/conversations/${conversationId}/review-notes`

  const unauth = await app.inject({ method: 'GET', url: baseUrl })
  assert.equal(unauth.statusCode, 401, unauth.body)

  const agentRead = await app.inject({
    method: 'GET',
    url: baseUrl,
    headers: { authorization: `Bearer ${agentToken}` },
  })
  assert.equal(agentRead.statusCode, 200, agentRead.body)
  assert.equal(agentRead.json().data.summary.total, 0)

  const agentCreate = await app.inject({
    method: 'POST',
    url: baseUrl,
    headers: { authorization: `Bearer ${agentToken}`, 'idempotency-key': idempotencyKey('agent-create') },
    payload: noteInput(fixture),
  })
  assert.equal(agentCreate.statusCode, 403, agentCreate.body)

  const operatorCreate = await app.inject({
    method: 'POST',
    url: baseUrl,
    headers: {
      authorization: `Bearer ${OPERATOR_TOKEN}`,
      'idempotency-key': idempotencyKey('operator-create'),
    },
    payload: noteInput(fixture),
  })
  assert.equal(operatorCreate.statusCode, 201, operatorCreate.body)
  const noteId = operatorCreate.json().data.id as string

  const agentUpdate = await app.inject({
    method: 'PATCH',
    url: `${baseUrl}/${noteId}`,
    headers: { authorization: `Bearer ${agentToken}`, 'idempotency-key': idempotencyKey('agent-update') },
    payload: { state: 'resolved' },
  })
  assert.equal(agentUpdate.statusCode, 403, agentUpdate.body)

  const agentDelete = await app.inject({
    method: 'DELETE',
    url: `${baseUrl}/${noteId}`,
    headers: { authorization: `Bearer ${agentToken}`, 'idempotency-key': idempotencyKey('agent-delete') },
    payload: {},
  })
  assert.equal(agentDelete.statusCode, 403, agentDelete.body)

  const operatorUpdate = await app.inject({
    method: 'PATCH',
    url: `${baseUrl}/${noteId}`,
    headers: {
      authorization: `Bearer ${OPERATOR_TOKEN}`,
      'idempotency-key': idempotencyKey('operator-update'),
    },
    payload: { state: 'resolved' },
  })
  assert.equal(operatorUpdate.statusCode, 200, operatorUpdate.body)

  const missingConversation = await app.inject({
    method: 'GET',
    url: '/api/v1/studio/conversations/CNV-NOPE/review-notes',
    headers: { authorization: `Bearer ${OPERATOR_TOKEN}` },
  })
  assert.equal(missingConversation.statusCode, 404, missingConversation.body)
})
