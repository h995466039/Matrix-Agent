import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import type { RelayDatabase } from '../src/db.js'
import { sha256 } from '../src/util.js'
import { createTempGitRepo, createTestApp, makeTempDir } from './helper.js'

type TestInstance = Awaited<ReturnType<typeof createTestApp>>
type TestApp = TestInstance['app']

const BASE_TIME = Date.parse('2026-01-01T00:00:00.000Z')

function idempotencyKey(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2, 12)}`
}

function iso(offsetMs = 0): string {
  return new Date(BASE_TIME + offsetMs).toISOString()
}

function randomId(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2, 10)}`
}

async function createScopeTestApp(rootDir: string): Promise<TestInstance> {
  const instance = await createTestApp(rootDir)
  return instance
}

async function createEmptyStudio(app: TestApp): Promise<{ id: string; revision: number }> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/conversations',
    headers: { 'idempotency-key': idempotencyKey('create') },
    payload: {},
  })
  assert.equal(response.statusCode, 201, response.body)
  return response.json().data.conversation as { id: string; revision: number }
}

async function registerRepo(app: TestApp, root: string, code: string) {
  const repo = createTempGitRepo(root, code.toLowerCase())
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/projects',
    payload: { code, name: `${code} Repo`, path: repo, allowedHarnesses: ['PI'] },
  })
  assert.equal(response.statusCode, 201, response.body)
  return { ...(response.json().data.project as { id: string; code: string }), path: repo }
}

async function attachProjects(
  app: TestApp,
  conversationId: string,
  projectIds: string[],
  expectedConversationRevision: number,
) {
  const response = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversationId}/projects`,
    headers: { 'idempotency-key': idempotencyKey('attach') },
    payload: {
      expectedConversationRevision,
      projectIds,
      purpose: 'Investigate evidence and scoped plan behavior',
    },
  })
  assert.equal(response.statusCode, 200, response.body)
  return response.json().data.conversation as {
    id: string
    revision: number
    activeMissionId: string
    primaryProjectId: string
  }
}

async function createStudioWithProjects(app: TestApp, root: string, projectCodes: string[]) {
  const projects: Array<{ id: string; code: string; path: string }> = []
  for (const code of projectCodes) {
    projects.push(await registerRepo(app, root, code))
  }
  const created = await createEmptyStudio(app)
  const conversation = await attachProjects(
    app,
    created.id,
    projects.map((project) => project.id),
    0,
  )
  return { projects, conversation }
}

function insertConversationItem(
  db: RelayDatabase,
  conversationId: string,
  input: {
    kind: string
    sourceType: string
    sourceId?: string | null
    sourceKey?: string
    authorRef?: string | null
    body?: string | null
    payload?: Record<string, unknown>
    createdAt?: string
  },
): string {
  const seqRow = db
    .prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM work_conversation_items WHERE work_conversation_id = ?')
    .get(conversationId) as { seq: number | bigint }
  const id = randomId('ITM')
  const createdAt = input.createdAt ?? iso()
  db.prepare(
    `INSERT INTO work_conversation_items(
      id, work_conversation_id, seq, kind, source_type, source_id, source_key, author_ref, body,
      payload_json, item_revision, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
  ).run(
    id,
    conversationId,
    Number(seqRow.seq) + 1,
    input.kind,
    input.sourceType,
    input.sourceId ?? null,
    input.sourceKey ?? `test:${id}`,
    input.authorRef ?? 'system',
    input.body ?? null,
    JSON.stringify(input.payload ?? {}),
    createdAt,
    createdAt,
  )
  return id
}

function insertPlan(
  db: RelayDatabase,
  input: { id: string; missionId: string; version?: number; state?: string; summary?: string },
): void {
  const now = iso()
  db.prepare(
    `INSERT INTO mission_plans(id, mission_id, version, state, summary, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'test', ?, ?)`,
  ).run(
    input.id,
    input.missionId,
    input.version ?? 1,
    input.state ?? 'proposed',
    input.summary ?? 'Test plan',
    now,
    now,
  )
}

function insertStep(
  db: RelayDatabase,
  input: {
    id: string
    missionId: string
    planId: string
    projectId: string
    access?: 'read' | 'write'
    state?: string
    acceptanceState?: string
    runId?: string | null
    orderIndex?: number
    title?: string
    acceptanceNote?: string
    progress?: number
  },
): void {
  const now = iso()
  db.prepare(
    `INSERT INTO mission_steps(
      id, mission_id, plan_id, project_id, title, description, state, depends_on_json, acceptance_json,
      order_index, progress, run_id, created_at, updated_at, access, acceptance_state, acceptance_note
    ) VALUES (?, ?, ?, ?, ?, '', ?, '[]', '[]', ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.id,
    input.missionId,
    input.planId,
    input.projectId,
    input.title ?? `Step ${input.id}`,
    input.state ?? 'pending',
    input.orderIndex ?? 0,
    input.progress ?? 0,
    input.runId ?? null,
    now,
    now,
    input.access ?? 'read',
    input.acceptanceState ?? 'pending',
    input.acceptanceNote ?? '',
  )
}

function insertRun(
  db: RelayDatabase,
  input: {
    id: string
    missionId: string
    projectId: string
    conversationId: string
    stepId?: string | null
    currentAttemptId?: string | null
  },
): void {
  const now = iso()
  db.prepare(
    `INSERT INTO runs(
      id, mission_id, project_id, task_id, task, task_en, prompt, harness, state, phase, phase_en,
      branch, worktree, started_at, base_commit, created_at, updated_at,
      work_conversation_id, current_attempt_id, step_id
    ) VALUES (?, ?, ?, ?, 'Task', 'Task', 'Prompt', 'PI', 'failed', 'failed', 'Failed',
      'main', '/tmp/worktree', ?, 'base-commit', ?, ?, ?, ?, ?)`,
  ).run(
    input.id,
    input.missionId,
    input.projectId,
    `TSK-${input.id}`,
    now,
    now,
    now,
    input.conversationId,
    input.currentAttemptId ?? null,
    input.stepId ?? null,
  )
}

function insertAttempt(
  db: RelayDatabase,
  input: {
    id: string
    runId: string
    attemptNo?: number
    conversationId: string | null
    projectId: string
    outcome?: string
    recoveryReviewState?: string
    baseCommit?: string
    headCommit?: string | null
    startedAt?: string
    generation?: number
  },
): void {
  const startedAt = input.startedAt ?? iso()
  const outcome = input.outcome ?? 'failed'
  const endedAt = outcome === 'pending' ? null : startedAt
  db.prepare(
    `INSERT INTO run_attempts(
      id, run_id, attempt_no, work_conversation_id, member_id, project_id, binding_id, harness,
      protocol, engine_version, config_snapshot_json, worktree, base_commit, head_commit,
      outcome, recovery_state, recovery_review_state, recovery_revision, generation,
      started_at, ended_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, NULL, ?, NULL, 'PI', '', '', '{}', '/tmp/worktree', ?, ?,
      ?, 'none', ?, 0, ?, ?, ?, ?, ?)`,
  ).run(
    input.id,
    input.runId,
    input.attemptNo ?? 1,
    input.conversationId,
    input.projectId,
    input.baseCommit ?? 'base-commit',
    input.headCommit ?? null,
    outcome,
    input.recoveryReviewState ?? 'none',
    input.generation ?? 1,
    startedAt,
    endedAt,
    startedAt,
    startedAt,
  )
}

function insertAuthorization(
  db: RelayDatabase,
  input: {
    id?: string
    conversationId: string
    missionId: string
    planId: string
    planVersion: number
    digest: string
  },
): string {
  const id = input.id ?? randomId('AUT')
  db.prepare(
    `INSERT INTO conversation_plan_authorizations(
      id, work_conversation_id, mission_id, plan_id, plan_version, digest, scope_json, authorized_at
    ) VALUES (?, ?, ?, ?, ?, ?, '{}', ?)`,
  ).run(
    id,
    input.conversationId,
    input.missionId,
    input.planId,
    input.planVersion,
    input.digest,
    iso(),
  )
  return id
}

function insertEvidence(
  db: RelayDatabase,
  input: {
    id?: string
    conversationId: string
    projectId: string
    attemptId?: string | null
    kind: 'file' | 'diff' | 'records'
    commitId: string
    path: string
    checksum: string
    storageKey: string
    metadata?: Record<string, unknown>
    expiresAt?: string | null
  },
): string {
  const id = input.id ?? randomId('EV')
  db.prepare(
    `INSERT INTO studio_evidence(
      id, cid, project_id, attempt_id, kind, commit_id, path, checksum, storage_key,
      metadata_json, created_at, expires_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.conversationId,
    input.projectId,
    input.attemptId ?? null,
    input.kind,
    input.commitId,
    input.path,
    input.checksum,
    input.storageKey,
    JSON.stringify(input.metadata ?? {}),
    iso(),
    input.expiresAt ?? null,
  )
  return id
}

function createLegacyConversation(db: RelayDatabase, id: string): void {
  const now = iso()
  db.prepare(
    `INSERT INTO work_conversations(
      id, code, title, title_en, kind, state, revision, created_at, updated_at
    ) VALUES (?, ?, 'Legacy', 'Legacy', 'solo', 'active', 0, ?, ?)`,
  ).run(id, id, now, now)
}

test('GET evidence/files derives files from change payloads, filters, paginates and validates scope', async context => {
  const root = makeTempDir('relay-studio-scope-files-')
  const instance = await createScopeTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const { projects, conversation } = await createStudioWithProjects(app, root, ['ORDERS', 'PAY'])
  const orders = projects[0]!
  const pay = projects[1]!

  insertConversationItem(services.db, conversation.id, {
    kind: 'change',
    sourceType: 'attempt_change',
    sourceId: 'ATT-F1',
    sourceKey: 'attempt:ATT-F1:change',
    payload: {
      attemptId: 'ATT-F1',
      projectId: orders.id,
      commit: 'c1',
      baseCommit: 'b0',
      patchHash: 'hash-f1',
      files: [
        { path: 'src/a.ts', additions: 1, deletions: 0, status: 'modified', sizeBytes: 120 },
        { path: 'src/b.ts', additions: 0, deletions: 2, status: 'deleted' },
        { path: 'docs/readme.md', additions: 3, deletions: 0, status: 'added', binary: false },
      ],
    },
  })

  const all = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/${conversation.id}/evidence/files?projectId=${orders.id}&commit=c1`,
  })
  assert.equal(all.statusCode, 200, all.body)
  const allData = all.json().data
  assert.equal(allData.projectId, orders.id)
  assert.equal(allData.commit, 'c1')
  assert.equal(allData.nextCursor, null)
  assert.deepEqual(allData.items, [
    { path: 'docs/readme.md', sizeBytes: null, binary: false, change: 'added' },
    { path: 'src/a.ts', sizeBytes: 120, binary: false, change: 'modified' },
    { path: 'src/b.ts', sizeBytes: null, binary: false, change: 'deleted' },
  ])

  const page1 = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/${conversation.id}/evidence/files?projectId=${orders.id}&commit=c1&prefix=src&limit=1`,
  })
  assert.equal(page1.statusCode, 200, page1.body)
  const page1Data = page1.json().data
  assert.deepEqual(page1Data.items.map((item: any) => item.path), ['src/a.ts'])
  assert.equal(page1Data.nextCursor, '1')

  const page2 = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/${conversation.id}/evidence/files?projectId=${orders.id}&commit=c1&prefix=src&limit=1&cursor=${page1Data.nextCursor}`,
  })
  assert.equal(page2.statusCode, 200, page2.body)
  const page2Data = page2.json().data
  assert.deepEqual(page2Data.items.map((item: any) => item.path), ['src/b.ts'])
  assert.equal(page2Data.nextCursor, null)

  const byAttempt = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/${conversation.id}/evidence/files?projectId=${orders.id}&commit=c1&attemptId=ATT-F1`,
  })
  assert.equal(byAttempt.statusCode, 200, byAttempt.body)
  assert.equal(byAttempt.json().data.items.length, 3)

  const otherAttempt = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/${conversation.id}/evidence/files?projectId=${orders.id}&commit=c1&attemptId=ATT-OTHER`,
  })
  assert.equal(otherAttempt.statusCode, 200, otherAttempt.body)
  assert.deepEqual(otherAttempt.json().data.items, [])

  const empty = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/${conversation.id}/evidence/files?projectId=${pay.id}&commit=c1`,
  })
  assert.equal(empty.statusCode, 200, empty.body)
  assert.deepEqual(empty.json().data.items, [])
  assert.equal(empty.json().data.nextCursor, null)

  const wrongProject = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/${conversation.id}/evidence/files?projectId=PRJ-NOPE&commit=c1`,
  })
  assert.equal(wrongProject.statusCode, 422, wrongProject.body)
  assert.equal(wrongProject.json().error.code, 'TARGET_SCOPE_MISMATCH')

  const missingCommit = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/${conversation.id}/evidence/files?projectId=${orders.id}`,
  })
  assert.equal(missingCommit.statusCode, 400, missingCommit.body)
  assert.equal(missingCommit.json().error.code, 'VALIDATION_ERROR')

  const longCommit = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/${conversation.id}/evidence/files?projectId=${orders.id}&commit=${'a'.repeat(129)}`,
  })
  assert.equal(longCommit.statusCode, 400, longCommit.body)

  const badLimit = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/${conversation.id}/evidence/files?projectId=${orders.id}&commit=c1&limit=101`,
  })
  assert.equal(badLimit.statusCode, 400, badLimit.body)

  const badCursor = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/${conversation.id}/evidence/files?projectId=${orders.id}&commit=c1&cursor=abc`,
  })
  assert.equal(badCursor.statusCode, 400, badCursor.body)

  const unknownQuery = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/${conversation.id}/evidence/files?projectId=${orders.id}&commit=c1&extra=1`,
  })
  assert.equal(unknownQuery.statusCode, 400, unknownQuery.body)

  const missingConversation = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/CNV-NOPE/evidence/files?projectId=${orders.id}&commit=c1`,
  })
  assert.equal(missingConversation.statusCode, 404, missingConversation.body)
  assert.equal(missingConversation.json().error.code, 'RESOURCE_NOT_FOUND')

  createLegacyConversation(services.db, 'CNV-LEGACY-FILES')
  const legacy = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/CNV-LEGACY-FILES/evidence/files?projectId=${orders.id}&commit=c1`,
  })
  assert.equal(legacy.statusCode, 409, legacy.body)
  assert.equal(legacy.json().error.code, 'CONVERSATION_MODE_MISMATCH')

  insertEvidence(services.db, {
    conversationId: conversation.id,
    projectId: orders.id,
    kind: 'file',
    commitId: 'c2',
    path: 'src/from-evidence.ts',
    checksum: 'not-a-hex-checksum',
    storageKey: '',
    metadata: { sizeBytes: 42, change: 'added' },
  })
  insertEvidence(services.db, {
    conversationId: conversation.id,
    projectId: orders.id,
    kind: 'file',
    commitId: 'c2',
    path: 'src/z.ts',
    checksum: 'not-a-hex-checksum',
    storageKey: '',
    metadata: { sizeBytes: 7, change: 'modified', binary: true },
  })
  const fromEvidence = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/${conversation.id}/evidence/files?projectId=${orders.id}&commit=c2`,
  })
  assert.equal(fromEvidence.statusCode, 200, fromEvidence.body)
  assert.deepEqual(fromEvidence.json().data.items, [
    { path: 'src/from-evidence.ts', sizeBytes: 42, binary: false, change: 'added' },
    { path: 'src/z.ts', sizeBytes: 7, binary: true, change: 'modified' },
  ])
})

test('GET evidence/file slices registered snapshots, validates paths/checksum/size and expires missing rows', async context => {
  const root = makeTempDir('relay-studio-scope-file-')
  const instance = await createScopeTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const { projects, conversation } = await createStudioWithProjects(app, root, ['ORDERS'])
  const orders = projects[0]!

  const evidenceDir = path.join(root, 'evidence-store')
  fs.mkdirSync(evidenceDir, { recursive: true })
  const content = 'line1\nline2\nline3\nline4\nline5\n'
  const filePath = path.join(evidenceDir, 'file.txt')
  fs.writeFileSync(filePath, content, 'utf8')
  const checksum = sha256(content)
  insertEvidence(services.db, {
    id: 'EV-FILE-1',
    conversationId: conversation.id,
    projectId: orders.id,
    kind: 'file',
    commitId: 'commit-file',
    path: 'src/file.ts',
    checksum,
    storageKey: filePath,
  })

  const first = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/${conversation.id}/evidence/file?projectId=${orders.id}&commit=commit-file&path=src%2Ffile.ts&startLine=2&limit=2`,
  })
  assert.equal(first.statusCode, 200, first.body)
  assert.deepEqual(first.json().data, {
    projectId: orders.id,
    path: 'src/file.ts',
    commit: 'commit-file',
    lines: [
      { number: 2, text: 'line2' },
      { number: 3, text: 'line3' },
    ],
    nextLine: 4,
    truncated: true,
    checksumSha256: checksum,
  })

  const last = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/${conversation.id}/evidence/file?projectId=${orders.id}&commit=commit-file&path=src%2Ffile.ts&startLine=4&limit=10`,
  })
  assert.equal(last.statusCode, 200, last.body)
  assert.deepEqual(last.json().data.lines, [
    { number: 4, text: 'line4' },
    { number: 5, text: 'line5' },
  ])
  assert.equal(last.json().data.nextLine, null)
  assert.equal(last.json().data.truncated, false)

  const beyondEof = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/${conversation.id}/evidence/file?projectId=${orders.id}&commit=commit-file&path=src%2Ffile.ts&startLine=99`,
  })
  assert.equal(beyondEof.statusCode, 200, beyondEof.body)
  assert.deepEqual(beyondEof.json().data.lines, [])
  assert.equal(beyondEof.json().data.nextLine, null)
  assert.equal(beyondEof.json().data.truncated, false)

  for (const badPath of [
    '%2Fetc%2Fpasswd',
    '..%2Fsecret.txt',
    'src%2F..%2Fsecret.txt',
    'C%3A%2FWindows%2Fwin.ini',
    'src%5Cfile.ts',
    'src%2F%2Ffile.ts',
  ]) {
    const response = await app.inject({
      method: 'GET',
      url: `/api/v1/studio/conversations/${conversation.id}/evidence/file?projectId=${orders.id}&commit=commit-file&path=${badPath}`,
    })
    assert.equal(response.statusCode, 400, `${badPath}: ${response.body}`)
    assert.equal(response.json().error.code, 'VALIDATION_ERROR')
  }

  const missing = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/${conversation.id}/evidence/file?projectId=${orders.id}&commit=commit-file&path=src%2Fmissing.ts`,
  })
  assert.equal(missing.statusCode, 410, missing.body)
  assert.equal(missing.json().error.code, 'EVIDENCE_EXPIRED')

  insertEvidence(services.db, {
    conversationId: conversation.id,
    projectId: orders.id,
    kind: 'file',
    commitId: 'commit-file',
    path: 'src/expired.ts',
    checksum,
    storageKey: filePath,
    expiresAt: '2000-01-01T00:00:00.000Z',
  })
  const expired = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/${conversation.id}/evidence/file?projectId=${orders.id}&commit=commit-file&path=src%2Fexpired.ts`,
  })
  assert.equal(expired.statusCode, 410, expired.body)
  assert.equal(expired.json().error.code, 'EVIDENCE_EXPIRED')

  insertEvidence(services.db, {
    conversationId: conversation.id,
    projectId: orders.id,
    kind: 'file',
    commitId: 'commit-file',
    path: 'src/bad-checksum.ts',
    checksum: '0'.repeat(64),
    storageKey: filePath,
  })
  const badChecksum = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/${conversation.id}/evidence/file?projectId=${orders.id}&commit=commit-file&path=src%2Fbad-checksum.ts`,
  })
  assert.equal(badChecksum.statusCode, 410, badChecksum.body)
  assert.equal(badChecksum.json().error.code, 'EVIDENCE_EXPIRED')

  insertEvidence(services.db, {
    conversationId: conversation.id,
    projectId: orders.id,
    kind: 'file',
    commitId: 'commit-file',
    path: 'src/gone.ts',
    checksum: 'not-hex',
    storageKey: path.join(root, 'does-not-exist.txt'),
  })
  const gone = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/${conversation.id}/evidence/file?projectId=${orders.id}&commit=commit-file&path=src%2Fgone.ts`,
  })
  assert.equal(gone.statusCode, 410, gone.body)

  const bigContent = `${'a'.repeat(300 * 1024)}\n`
  const bigPath = path.join(evidenceDir, 'big.txt')
  fs.writeFileSync(bigPath, bigContent, 'utf8')
  insertEvidence(services.db, {
    conversationId: conversation.id,
    projectId: orders.id,
    kind: 'file',
    commitId: 'commit-file',
    path: 'src/big.txt',
    checksum: sha256(bigContent),
    storageKey: bigPath,
  })
  const tooLarge = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/${conversation.id}/evidence/file?projectId=${orders.id}&commit=commit-file&path=src%2Fbig.txt&startLine=1&limit=1`,
  })
  assert.equal(tooLarge.statusCode, 413, tooLarge.body)
  assert.equal(tooLarge.json().error.code, 'EVIDENCE_TOO_LARGE')

  const binaryPath = path.join(evidenceDir, 'binary.bin')
  fs.writeFileSync(binaryPath, Buffer.from([0, 1, 2, 3]))
  insertEvidence(services.db, {
    conversationId: conversation.id,
    projectId: orders.id,
    kind: 'file',
    commitId: 'commit-file',
    path: 'src/binary.bin',
    checksum: sha256(Buffer.from([0, 1, 2, 3])),
    storageKey: binaryPath,
  })
  const binary = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/${conversation.id}/evidence/file?projectId=${orders.id}&commit=commit-file&path=src%2Fbinary.bin`,
  })
  assert.equal(binary.statusCode, 422, binary.body)
  assert.equal(binary.json().error.code, 'CAPABILITY_UNSUPPORTED')

  const relDir = path.join(orders.path, 'nested')
  fs.mkdirSync(relDir, { recursive: true })
  const relContent = 'relative line\n'
  fs.writeFileSync(path.join(relDir, 'evidence.txt'), relContent, 'utf8')
  insertEvidence(services.db, {
    conversationId: conversation.id,
    projectId: orders.id,
    kind: 'file',
    commitId: 'commit-file',
    path: 'nested/evidence.txt',
    checksum: sha256(relContent),
    storageKey: 'nested/evidence.txt',
  })
  const relative = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/${conversation.id}/evidence/file?projectId=${orders.id}&commit=commit-file&path=nested%2Fevidence.txt`,
  })
  assert.equal(relative.statusCode, 200, relative.body)
  assert.deepEqual(relative.json().data.lines, [{ number: 1, text: 'relative line' }])

  const wrongProject = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/${conversation.id}/evidence/file?projectId=PRJ-NOPE&commit=commit-file&path=src%2Ffile.ts`,
  })
  assert.equal(wrongProject.statusCode, 422, wrongProject.body)
  assert.equal(wrongProject.json().error.code, 'TARGET_SCOPE_MISMATCH')
})

test('GET attempts/:aid/diff parses unified diffs with pagination, hash validation and evidence fallback', async context => {
  const root = makeTempDir('relay-studio-scope-diff-')
  const instance = await createScopeTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const { projects, conversation } = await createStudioWithProjects(app, root, ['ORDERS'])
  const orders = projects[0]!
  const missionId = conversation.activeMissionId

  insertRun(services.db, {
    id: 'RUN-D1',
    missionId,
    projectId: orders.id,
    conversationId: conversation.id,
  })
  insertAttempt(services.db, {
    id: 'ATT-D1',
    runId: 'RUN-D1',
    conversationId: conversation.id,
    projectId: orders.id,
    outcome: 'failed',
    baseCommit: 'base-d1',
    headCommit: 'head-d1',
  })
  const patch = [
    'diff --git a/src/orders.ts b/src/orders.ts',
    'index 1111111..2222222 100644',
    '--- a/src/orders.ts',
    '+++ b/src/orders.ts',
    '@@ -1,3 +1,4 @@',
    ' export function createOrder() {',
    '-  return 1',
    '+  return 2',
    '+  // idempotent',
    ' }',
    'diff --git a/src/other.ts b/src/other.ts',
    '--- a/src/other.ts',
    '+++ b/src/other.ts',
    '@@ -1 +1 @@',
    '-old',
    '+new',
    '',
  ].join('\n')
  const patchHash = sha256(patch)
  insertConversationItem(services.db, conversation.id, {
    kind: 'change',
    sourceType: 'attempt_change',
    sourceId: 'ATT-D1',
    sourceKey: 'attempt:ATT-D1:change',
    payload: {
      attemptId: 'ATT-D1',
      projectId: orders.id,
      commit: 'head-d1',
      baseCommit: 'base-d1',
      patchHash,
      patch,
      files: [
        { path: 'src/orders.ts', additions: 2, deletions: 1, status: 'modified' },
        { path: 'src/other.ts', additions: 1, deletions: 1, status: 'modified' },
      ],
    },
  })

  const full = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/${conversation.id}/attempts/ATT-D1/diff?path=src%2Forders.ts&patchHash=${patchHash}`,
  })
  assert.equal(full.statusCode, 200, full.body)
  const fullData = full.json().data
  assert.equal(fullData.attemptId, 'ATT-D1')
  assert.equal(fullData.projectId, orders.id)
  assert.equal(fullData.path, 'src/orders.ts')
  assert.equal(fullData.baseCommit, 'base-d1')
  assert.equal(fullData.commit, 'head-d1')
  assert.equal(fullData.patchHash, patchHash)
  assert.equal(fullData.nextCursor, null)
  assert.deepEqual(fullData.rows, [
    { oldLine: 1, newLine: 1, kind: 'context', text: 'export function createOrder() {' },
    { oldLine: 2, newLine: null, kind: 'delete', text: '  return 1' },
    { oldLine: null, newLine: 2, kind: 'add', text: '  return 2' },
    { oldLine: null, newLine: 3, kind: 'add', text: '  // idempotent' },
    { oldLine: 3, newLine: 4, kind: 'context', text: '}' },
  ])

  const page1 = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/${conversation.id}/attempts/ATT-D1/diff?path=src%2Forders.ts&patchHash=${patchHash}&limit=2`,
  })
  assert.equal(page1.statusCode, 200, page1.body)
  const page1Data = page1.json().data
  assert.equal(page1Data.rows.length, 2)
  assert.equal(page1Data.nextCursor, '2')

  const page2 = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/${conversation.id}/attempts/ATT-D1/diff?path=src%2Forders.ts&patchHash=${patchHash}&cursor=${page1Data.nextCursor}&limit=10`,
  })
  assert.equal(page2.statusCode, 200, page2.body)
  assert.equal(page2.json().data.rows.length, 3)
  assert.equal(page2.json().data.nextCursor, null)

  const stale = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/${conversation.id}/attempts/ATT-D1/diff?path=src%2Forders.ts&patchHash=${'0'.repeat(64)}`,
  })
  assert.equal(stale.statusCode, 409, stale.body)
  assert.equal(stale.json().error.code, 'STALE_REFERENCE')

  const badPath = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/${conversation.id}/attempts/ATT-D1/diff?path=..%2Fx.ts&patchHash=${patchHash}`,
  })
  assert.equal(badPath.statusCode, 400, badPath.body)
  assert.equal(badPath.json().error.code, 'VALIDATION_ERROR')

  const missingAttempt = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/${conversation.id}/attempts/ATT-NOPE/diff?path=src%2Forders.ts&patchHash=${patchHash}`,
  })
  assert.equal(missingAttempt.statusCode, 404, missingAttempt.body)
  assert.equal(missingAttempt.json().error.code, 'RESOURCE_NOT_FOUND')

  const otherConversation = await createEmptyStudio(app)
  insertAttempt(services.db, {
    id: 'ATT-OTHER-CONV',
    runId: 'RUN-D1',
    attemptNo: 2,
    conversationId: otherConversation.id,
    projectId: orders.id,
    outcome: 'failed',
  })
  const wrongConversation = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/${conversation.id}/attempts/ATT-OTHER-CONV/diff?path=src%2Forders.ts&patchHash=${patchHash}`,
  })
  assert.equal(wrongConversation.statusCode, 404, wrongConversation.body)

  insertAttempt(services.db, {
    id: 'ATT-EV',
    runId: 'RUN-D1',
    attemptNo: 3,
    conversationId: conversation.id,
    projectId: orders.id,
    outcome: 'failed',
    baseCommit: 'base-ev',
    headCommit: 'head-ev',
  })
  const noEvidence = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/${conversation.id}/attempts/ATT-EV/diff?path=src%2Forders.ts&patchHash=${patchHash}`,
  })
  assert.equal(noEvidence.statusCode, 410, noEvidence.body)
  assert.equal(noEvidence.json().error.code, 'EVIDENCE_EXPIRED')

  const otherPatch = [
    'diff --git a/src/other.ts b/src/other.ts',
    '--- a/src/other.ts',
    '+++ b/src/other.ts',
    '@@ -1 +1 @@',
    '-old',
    '+new',
    '',
  ].join('\n')
  const otherPatchHash = sha256(otherPatch)
  const diffDir = path.join(root, 'diff-evidence')
  fs.mkdirSync(diffDir, { recursive: true })
  const diffFile = path.join(diffDir, 'other.patch')
  fs.writeFileSync(diffFile, otherPatch, 'utf8')
  insertEvidence(services.db, {
    conversationId: conversation.id,
    projectId: orders.id,
    attemptId: 'ATT-EV',
    kind: 'diff',
    commitId: 'head-ev',
    path: 'src/other.ts',
    checksum: otherPatchHash,
    storageKey: diffFile,
    metadata: { baseCommit: 'base-ev', commit: 'head-ev', patchHash: otherPatchHash },
  })
  const fromEvidence = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/${conversation.id}/attempts/ATT-EV/diff?path=src%2Fother.ts&patchHash=${otherPatchHash}`,
  })
  assert.equal(fromEvidence.statusCode, 200, fromEvidence.body)
  const evidenceData = fromEvidence.json().data
  assert.equal(evidenceData.baseCommit, 'base-ev')
  assert.equal(evidenceData.commit, 'head-ev')
  assert.equal(evidenceData.projectId, orders.id)
  assert.deepEqual(evidenceData.rows, [
    { oldLine: 1, newLine: null, kind: 'delete', text: 'old' },
    { oldLine: null, newLine: 1, kind: 'add', text: 'new' },
  ])

  const pathNotInPatch = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/${conversation.id}/attempts/ATT-EV/diff?path=src%2Fmissing.ts&patchHash=${otherPatchHash}`,
  })
  assert.equal(pathNotInPatch.statusCode, 410, pathNotInPatch.body)
  assert.equal(pathNotInPatch.json().error.code, 'EVIDENCE_EXPIRED')
})

test('GET attempts/:aid/records merges ledger steps and activity items with pagination and completeness', async context => {
  const root = makeTempDir('relay-studio-scope-records-')
  const instance = await createScopeTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const { projects, conversation } = await createStudioWithProjects(app, root, ['ORDERS'])
  const orders = projects[0]!
  const missionId = conversation.activeMissionId

  insertRun(services.db, {
    id: 'RUN-R1',
    missionId,
    projectId: orders.id,
    conversationId: conversation.id,
    currentAttemptId: 'ATT-R1',
  })
  insertAttempt(services.db, {
    id: 'ATT-R1',
    runId: 'RUN-R1',
    conversationId: conversation.id,
    projectId: orders.id,
    outcome: 'failed',
    startedAt: iso(500),
  })
  const insertStepRow = services.db.prepare(
    `INSERT INTO run_attempt_steps(attempt_id, step_index, step_key, label, state, summary, started_at, ended_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  insertStepRow.run('ATT-R1', 1, 'bash', 'Run tests', 'completed', 'exit 0', iso(1000), iso(3500))
  insertStepRow.run('ATT-R1', 2, 'check', 'Verify output', 'failed', 'mismatch', iso(4000), iso(5000))

  insertConversationItem(services.db, conversation.id, {
    kind: 'activity',
    sourceType: 'attempt_activity',
    sourceId: 'ATT-R1',
    sourceKey: 'attempt:ATT-R1:activity:1',
    payload: {
      attemptId: 'ATT-R1',
      stepIndex: 1,
      tool: 'bash',
      command: 'npm test',
      stream: 'stdout',
      text: 'tests passed',
      exitCode: 0,
      durationMs: 1234,
    },
    createdAt: iso(1500),
  })
  insertConversationItem(services.db, conversation.id, {
    kind: 'activity',
    sourceType: 'activity',
    sourceId: 'ATT-R1',
    sourceKey: `test:att-r1-log:${Math.random()}`,
    payload: {
      attemptId: 'ATT-R1',
      kind: 'log',
      stream: 'stderr',
      text: 'warning line',
      durationMs: 5,
    },
    createdAt: iso(6000),
  })

  const response = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/${conversation.id}/attempts/ATT-R1/records`,
  })
  assert.equal(response.statusCode, 200, response.body)
  const data = response.json().data
  assert.equal(data.attemptId, 'ATT-R1')
  assert.equal(data.runId, 'RUN-R1')
  assert.equal(data.projectId, orders.id)
  assert.equal(data.hasMore, false)
  assert.equal(data.complete, true)
  assert.equal(data.nextAfter, 3)
  assert.deepEqual(data.records, [
    {
      seq: 1,
      at: iso(1000),
      kind: 'tool',
      tool: 'bash',
      command: 'npm test',
      stream: 'stdout',
      text: 'tests passed',
      exitCode: 0,
      durationMs: 1234,
    },
    {
      seq: 2,
      at: iso(4000),
      kind: 'check',
      tool: 'check',
      command: null,
      stream: null,
      text: 'mismatch',
      exitCode: null,
      durationMs: 1000,
    },
    {
      seq: 3,
      at: iso(6000),
      kind: 'log',
      tool: null,
      command: null,
      stream: 'stderr',
      text: 'warning line',
      exitCode: null,
      durationMs: 5,
    },
  ])

  const page1 = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/${conversation.id}/attempts/ATT-R1/records?after=0&limit=1`,
  })
  assert.equal(page1.statusCode, 200, page1.body)
  const page1Data = page1.json().data
  assert.equal(page1Data.records.length, 1)
  assert.equal(page1Data.records[0].seq, 1)
  assert.equal(page1Data.hasMore, true)
  assert.equal(page1Data.nextAfter, 1)
  assert.equal(page1Data.complete, true)

  const page2 = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/${conversation.id}/attempts/ATT-R1/records?after=${page1Data.nextAfter}&limit=1`,
  })
  assert.equal(page2.statusCode, 200, page2.body)
  assert.equal(page2.json().data.records[0].seq, 2)
  assert.equal(page2.json().data.hasMore, true)
  assert.equal(page2.json().data.nextAfter, 2)

  const page3 = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/${conversation.id}/attempts/ATT-R1/records?after=${page2.json().data.nextAfter}&limit=10`,
  })
  assert.equal(page3.statusCode, 200, page3.body)
  assert.equal(page3.json().data.records.length, 1)
  assert.equal(page3.json().data.records[0].seq, 3)
  assert.equal(page3.json().data.hasMore, false)
  assert.equal(page3.json().data.nextAfter, 3)

  const afterAll = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/${conversation.id}/attempts/ATT-R1/records?after=99`,
  })
  assert.equal(afterAll.statusCode, 200, afterAll.body)
  assert.deepEqual(afterAll.json().data.records, [])
  assert.equal(afterAll.json().data.nextAfter, 99)
  assert.equal(afterAll.json().data.hasMore, false)

  insertAttempt(services.db, {
    id: 'ATT-R2',
    runId: 'RUN-R1',
    attemptNo: 2,
    conversationId: conversation.id,
    projectId: orders.id,
    outcome: 'pending',
    startedAt: iso(7000),
  })
  const pending = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/${conversation.id}/attempts/ATT-R2/records`,
  })
  assert.equal(pending.statusCode, 200, pending.body)
  assert.equal(pending.json().data.complete, false)
  assert.deepEqual(pending.json().data.records, [])

  const badAfter = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/${conversation.id}/attempts/ATT-R1/records?after=-1`,
  })
  assert.equal(badAfter.statusCode, 400, badAfter.body)
  const badLimit = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/${conversation.id}/attempts/ATT-R1/records?limit=501`,
  })
  assert.equal(badLimit.statusCode, 400, badLimit.body)
  const unknown = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/${conversation.id}/attempts/ATT-R1/records?extra=1`,
  })
  assert.equal(unknown.statusCode, 400, unknown.body)
  const missing = await app.inject({
    method: 'GET',
    url: `/api/v1/studio/conversations/${conversation.id}/attempts/ATT-NOPE/records`,
  })
  assert.equal(missing.statusCode, 404, missing.body)
  assert.equal(missing.json().error.code, 'RESOURCE_NOT_FOUND')
})

test('POST plans/:planId/return supersedes unauthorized current plans atomically with idempotency and events', async context => {
  const root = makeTempDir('relay-studio-scope-return-')
  const instance = await createScopeTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const { projects, conversation } = await createStudioWithProjects(app, root, ['ORDERS'])
  const orders = projects[0]!
  const missionId = conversation.activeMissionId
  const digest1 = 'a'.repeat(64)
  const digest2 = 'b'.repeat(64)

  insertPlan(services.db, { id: 'PLN-1', missionId, version: 1, state: 'proposed' })
  insertConversationItem(services.db, conversation.id, {
    kind: 'plan',
    sourceType: 'plan_proposal',
    sourceId: 'PLN-1',
    sourceKey: 'plan:PLN-1',
    authorRef: 'system',
    body: 'Plan v1',
    payload: { planId: 'PLN-1', version: 1, state: 'proposed', digest: digest1, steps: [] },
  })
  const seen: string[] = []
  const unsubscribe = services.events.subscribe((event) => {
    if (event.conversationId === conversation.id) seen.push(event.type)
  })
  const returnKey = idempotencyKey('return')
  const body = {
    expectedConversationRevision: 1,
    planVersion: 1,
    digest: digest1,
    reason: '需要补充只读调查',
  }
  const returned = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversation.id}/plans/PLN-1/return`,
    headers: { 'idempotency-key': returnKey },
    payload: body,
  })
  unsubscribe()
  assert.equal(returned.statusCode, 200, returned.body)
  const returnedData = returned.json().data
  assert.equal(returnedData.returnedPlanId, 'PLN-1')
  assert.equal(returnedData.conversation.id, conversation.id)
  assert.equal(returnedData.conversation.revision, 2)
  assert.ok(seen.includes('item.updated'))
  assert.ok(seen.includes('plan.updated'))
  assert.ok(seen.includes('conversation.updated'))

  const planRow = services.db.prepare('SELECT * FROM mission_plans WHERE id = ?').get('PLN-1') as {
    state: string
    updated_at: string
  }
  assert.equal(planRow.state, 'superseded')
  const convRow = services.db.prepare('SELECT * FROM work_conversations WHERE id = ?').get(conversation.id) as {
    revision: number
  }
  assert.equal(Number(convRow.revision), 2)
  const planItem = services.db
    .prepare("SELECT payload_json FROM work_conversation_items WHERE work_conversation_id = ? AND source_key = 'plan:PLN-1'")
    .get(conversation.id) as { payload_json: string }
  const planItemPayload = JSON.parse(planItem.payload_json) as Record<string, unknown>
  assert.equal(planItemPayload.state, 'superseded')
  assert.equal(planItemPayload.returnedReason, body.reason)
  const systemItem = services.db
    .prepare(
      "SELECT * FROM work_conversation_items WHERE work_conversation_id = ? AND source_type = 'plan_return' AND source_id = 'PLN-1'",
    )
    .get(conversation.id) as { kind: string; payload_json: string } | undefined
  assert.ok(systemItem)
  assert.equal(systemItem.kind, 'system')
  const systemPayload = JSON.parse(systemItem.payload_json) as Record<string, unknown>
  assert.equal(systemPayload.returnedPlanId, 'PLN-1')
  assert.equal(systemPayload.reason, body.reason)

  const replay = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversation.id}/plans/PLN-1/return`,
    headers: { 'idempotency-key': returnKey },
    payload: body,
  })
  assert.equal(replay.statusCode, 200, replay.body)
  assert.equal(replay.json().data.returnedPlanId, 'PLN-1')
  assert.equal(replay.json().data.conversation.revision, 2)
  const convAfterReplay = services.db.prepare('SELECT revision FROM work_conversations WHERE id = ?').get(conversation.id) as {
    revision: number
  }
  assert.equal(Number(convAfterReplay.revision), 2)

  const keyReused = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversation.id}/plans/PLN-1/return`,
    headers: { 'idempotency-key': returnKey },
    payload: { ...body, reason: '不同的请求体' },
  })
  assert.equal(keyReused.statusCode, 409, keyReused.body)
  assert.equal(keyReused.json().error.code, 'IDEMPOTENCY_KEY_REUSED')

  const missingKey = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversation.id}/plans/PLN-1/return`,
    payload: body,
  })
  assert.equal(missingKey.statusCode, 400, missingKey.body)
  assert.equal(missingKey.json().error.code, 'VALIDATION_ERROR')

  const staleRevision = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversation.id}/plans/PLN-1/return`,
    headers: { 'idempotency-key': idempotencyKey('return') },
    payload: body,
  })
  assert.equal(staleRevision.statusCode, 409, staleRevision.body)
  assert.equal(staleRevision.json().error.code, 'VERSION_CONFLICT')

  const invalidBodies = [
    { ...body, reason: '' },
    { ...body, reason: 'x'.repeat(2001) },
    { ...body, digest: 'short' },
    { ...body, extra: true },
    { ...body, planVersion: 0 },
  ]
  for (const payload of invalidBodies) {
    const response = await app.inject({
      method: 'POST',
      url: `/api/v1/studio/conversations/${conversation.id}/plans/PLN-2/return`,
      headers: { 'idempotency-key': idempotencyKey('return-invalid') },
      payload,
    })
    assert.equal(response.statusCode, 400, response.body)
    assert.equal(response.json().error.code, 'VALIDATION_ERROR')
  }

  insertPlan(services.db, { id: 'PLN-2', missionId, version: 2, state: 'proposed' })
  insertConversationItem(services.db, conversation.id, {
    kind: 'plan',
    sourceType: 'plan_proposal',
    sourceId: 'PLN-2',
    sourceKey: 'plan:PLN-2',
    payload: { planId: 'PLN-2', version: 2, state: 'proposed', digest: digest2 },
  })
  const wrongDigest = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversation.id}/plans/PLN-2/return`,
    headers: { 'idempotency-key': idempotencyKey('return') },
    payload: { expectedConversationRevision: 2, planVersion: 2, digest: digest1, reason: '摘要不匹配' },
  })
  assert.equal(wrongDigest.statusCode, 409, wrongDigest.body)
  assert.equal(wrongDigest.json().error.code, 'VERSION_CONFLICT')

  const wrongVersion = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversation.id}/plans/PLN-2/return`,
    headers: { 'idempotency-key': idempotencyKey('return') },
    payload: { expectedConversationRevision: 2, planVersion: 1, digest: digest2, reason: '版本过期' },
  })
  assert.equal(wrongVersion.statusCode, 409, wrongVersion.body)
  assert.equal(wrongVersion.json().error.code, 'VERSION_CONFLICT')

  const olderPlan = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversation.id}/plans/PLN-1/return`,
    headers: { 'idempotency-key': idempotencyKey('return') },
    payload: { expectedConversationRevision: 2, planVersion: 1, digest: digest1, reason: '旧计划不能退回' },
  })
  assert.equal(olderPlan.statusCode, 409, olderPlan.body)
  assert.equal(olderPlan.json().error.code, 'VERSION_CONFLICT')

  const okPlan2 = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversation.id}/plans/PLN-2/return`,
    headers: { 'idempotency-key': idempotencyKey('return') },
    payload: { expectedConversationRevision: 2, planVersion: 2, digest: digest2, reason: '补充 PAY 只读证据' },
  })
  assert.equal(okPlan2.statusCode, 200, okPlan2.body)
  assert.equal(okPlan2.json().data.conversation.revision, 3)

  insertPlan(services.db, { id: 'PLN-3', missionId, version: 3, state: 'authorized' })
  const authorized = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversation.id}/plans/PLN-3/return`,
    headers: { 'idempotency-key': idempotencyKey('return') },
    payload: { expectedConversationRevision: 3, planVersion: 3, digest: digest1, reason: '已授权不可退回' },
  })
  assert.equal(authorized.statusCode, 409, authorized.body)
  assert.equal(authorized.json().error.code, 'VERSION_CONFLICT')

  insertPlan(services.db, { id: 'PLN-4', missionId, version: 4, state: 'proposed' })
  insertAuthorization(services.db, {
    conversationId: conversation.id,
    missionId,
    planId: 'PLN-4',
    planVersion: 4,
    digest: digest1,
  })
  const hasAuth = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversation.id}/plans/PLN-4/return`,
    headers: { 'idempotency-key': idempotencyKey('return') },
    payload: { expectedConversationRevision: 3, planVersion: 4, digest: digest1, reason: '已有授权不可退回' },
  })
  assert.equal(hasAuth.statusCode, 409, hasAuth.body)
  assert.equal(hasAuth.json().error.code, 'VERSION_CONFLICT')

  // Without a scope row or plan timeline digest, the validated digest is accepted.
  insertPlan(services.db, { id: 'PLN-5', missionId, version: 5, state: 'proposed' })
  const fallbackDigest = 'f'.repeat(64)
  const accepted = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversation.id}/plans/PLN-5/return`,
    headers: { 'idempotency-key': idempotencyKey('return') },
    payload: {
      expectedConversationRevision: 3,
      planVersion: 5,
      digest: fallbackDigest,
      reason: '没有登记摘要时接受已校验的摘要',
    },
  })
  assert.equal(accepted.statusCode, 200, accepted.body)
  assert.equal(accepted.json().data.conversation.revision, 4)

  const missingPlan = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversation.id}/plans/PLN-NOPE/return`,
    headers: { 'idempotency-key': idempotencyKey('return') },
    payload: { expectedConversationRevision: 4, planVersion: 1, digest: digest1, reason: '不存在' },
  })
  assert.equal(missingPlan.statusCode, 404, missingPlan.body)
  assert.equal(missingPlan.json().error.code, 'RESOURCE_NOT_FOUND')

  createLegacyConversation(services.db, 'CNV-LEGACY-RETURN')
  const legacy = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/conversations/CNV-LEGACY-RETURN/plans/PLN-1/return',
    headers: { 'idempotency-key': idempotencyKey('return') },
    payload: { expectedConversationRevision: 0, planVersion: 1, digest: digest1, reason: '旧会话' },
  })
  assert.equal(legacy.statusCode, 409, legacy.body)
  assert.equal(legacy.json().error.code, 'CONVERSATION_MODE_MISMATCH')
})

async function setupRetryFixture(
  app: TestApp,
  db: RelayDatabase,
  root: string,
  codes: [string, string],
  ids: {
    planId: string
    stepId: string
    runId: string
    attemptId: string
    digest: string
    planVersion?: number
    access?: 'read' | 'write'
    attemptOutcome?: string
  },
) {
  const { projects, conversation } = await createStudioWithProjects(app, root, codes)
  const orders = projects[0]!
  const pay = projects[1]!
  const missionId = conversation.activeMissionId
  const planVersion = ids.planVersion ?? 1
  insertPlan(db, {
    id: ids.planId,
    missionId,
    version: planVersion,
    state: 'authorized',
  })
  insertRun(db, {
    id: ids.runId,
    missionId,
    projectId: pay.id,
    conversationId: conversation.id,
    stepId: ids.stepId,
    currentAttemptId: ids.attemptId,
  })
  insertStep(db, {
    id: ids.stepId,
    missionId,
    planId: ids.planId,
    projectId: pay.id,
    access: ids.access ?? 'read',
    state: 'failed',
    acceptanceState: 'rework',
    runId: ids.runId,
    progress: 80,
    acceptanceNote: 'failed once',
  })
  insertAttempt(db, {
    id: ids.attemptId,
    runId: ids.runId,
    conversationId: conversation.id,
    projectId: pay.id,
    outcome: ids.attemptOutcome ?? 'failed',
    baseCommit: 'base-pay',
    headCommit: 'head-pay',
    startedAt: iso(1000),
  })
  insertAuthorization(db, {
    conversationId: conversation.id,
    missionId,
    planId: ids.planId,
    planVersion,
    digest: ids.digest,
  })
  return { conversation, orders, pay, missionId }
}

test('POST attempts/:aid/retry queues a read-only retry atomically with idempotency and events', async context => {
  const root = makeTempDir('relay-studio-scope-retry-')
  const instance = await createScopeTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const digest = 'c'.repeat(64)
  const { conversation, pay, missionId } = await setupRetryFixture(app, services.db, root, ['ORDERS', 'PAY'], {
    planId: 'PLN-R1',
    stepId: 'S-P',
    runId: 'RUN-R1',
    attemptId: 'ATT-P1',
    digest,
  })

  const seen: string[] = []
  const unsubscribe = services.events.subscribe((event) => {
    if (event.conversationId === conversation.id) seen.push(event.type)
  })
  const retryKey = idempotencyKey('retry')
  const body = {
    expectedConversationRevision: 1,
    stepId: 'S-P',
    planId: 'PLN-R1',
    planVersion: 1,
    digest,
    reason: '首次回放超时，保留原订单证据，重新采集网关调用次数',
  }
  const response = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversation.id}/attempts/ATT-P1/retry`,
    headers: { 'idempotency-key': retryKey },
    payload: body,
  })
  unsubscribe()
  assert.equal(response.statusCode, 202, response.body)
  const data = response.json().data
  assert.match(data.retryId, /^RT-/)
  assert.equal(data.stepId, 'S-P')
  assert.equal(data.previousAttemptId, 'ATT-P1')
  assert.equal(data.state, 'queued')
  assert.equal(data.conversationRevision, 2)
  assert.ok(seen.includes('item.updated'))
  assert.ok(seen.includes('conversation.updated'))

  const retryRow = services.db
    .prepare('SELECT * FROM studio_step_retries WHERE id = ?')
    .get(data.retryId) as Record<string, unknown>
  assert.equal(retryRow.cid, conversation.id)
  assert.equal(retryRow.mission_id, missionId)
  assert.equal(Number(retryRow.episode), 1)
  assert.equal(retryRow.step_id, 'S-P')
  assert.equal(retryRow.previous_attempt_id, 'ATT-P1')
  assert.equal(retryRow.attempt_id, null)
  assert.equal(retryRow.generation, null)
  assert.equal(retryRow.plan_id, 'PLN-R1')
  assert.equal(retryRow.plan_digest, digest)
  assert.equal(retryRow.state, 'queued')
  assert.equal(retryRow.reason, body.reason)

  const stepRow = services.db.prepare('SELECT * FROM mission_steps WHERE id = ?').get('S-P') as Record<string, unknown>
  assert.equal(stepRow.state, 'pending')
  assert.equal(stepRow.acceptance_state, 'pending')
  assert.equal(Number(stepRow.progress), 0)
  assert.equal(stepRow.run_id, null)
  assert.equal(stepRow.acceptance_note, '')
  assert.equal(stepRow.accepted_at, null)
  assert.equal(stepRow.accepted_by, null)

  const convRow = services.db
    .prepare('SELECT * FROM work_conversations WHERE id = ?')
    .get(conversation.id) as Record<string, unknown>
  assert.equal(Number(convRow.revision), 2)
  assert.ok(String(convRow.updated_at).length > 0)

  const itemRow = services.db
    .prepare(
      "SELECT * FROM work_conversation_items WHERE work_conversation_id = ? AND source_type = 'studio_step_retry' AND source_id = ?",
    )
    .get(conversation.id, data.retryId) as { kind: string; payload_json: string; body: string } | undefined
  assert.ok(itemRow)
  assert.equal(itemRow.kind, 'system')
  const payload = JSON.parse(itemRow.payload_json) as Record<string, unknown>
  assert.equal(payload.retryId, data.retryId)
  assert.equal(payload.stepId, 'S-P')
  assert.equal(payload.previousAttemptId, 'ATT-P1')
  assert.equal(payload.state, 'queued')
  assert.equal(payload.reason, body.reason)

  const replay = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversation.id}/attempts/ATT-P1/retry`,
    headers: { 'idempotency-key': retryKey },
    payload: body,
  })
  assert.equal(replay.statusCode, 202, replay.body)
  assert.deepEqual(replay.json().data, data)
  const retries = services.db
    .prepare('SELECT COUNT(*) AS count FROM studio_step_retries WHERE previous_attempt_id = ?')
    .get('ATT-P1') as { count: number }
  assert.equal(Number(retries.count), 1)
  const convAfterReplay = services.db
    .prepare('SELECT revision FROM work_conversations WHERE id = ?')
    .get(conversation.id) as { revision: number }
  assert.equal(Number(convAfterReplay.revision), 2)

  const keyReused = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversation.id}/attempts/ATT-P1/retry`,
    headers: { 'idempotency-key': retryKey },
    payload: { ...body, reason: '不同的原因' },
  })
  assert.equal(keyReused.statusCode, 409, keyReused.body)
  assert.equal(keyReused.json().error.code, 'IDEMPOTENCY_KEY_REUSED')

  const duplicate = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversation.id}/attempts/ATT-P1/retry`,
    headers: { 'idempotency-key': idempotencyKey('retry') },
    payload: { ...body, expectedConversationRevision: data.conversationRevision },
  })
  assert.equal(duplicate.statusCode, 409, duplicate.body)
  assert.equal(duplicate.json().error.code, 'ATTEMPT_STALE')

  const missingKey = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversation.id}/attempts/ATT-P1/retry`,
    payload: body,
  })
  assert.equal(missingKey.statusCode, 400, missingKey.body)

  // The step's project remains attached and untouched by retry bookkeeping.
  const member = services.db
    .prepare('SELECT 1 AS ok FROM work_conversation_members WHERE work_conversation_id = ? AND project_id = ?')
    .get(conversation.id, pay.id)
  assert.ok(member)
})

test('POST attempts/:aid/retry enforces attempt eligibility and hold, takeover and recovery gates', async context => {
  const root = makeTempDir('relay-studio-scope-retry-gates-')
  const instance = await createScopeTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const digest = 'd'.repeat(64)
  const { conversation, pay, orders, missionId } = await setupRetryFixture(
    app,
    services.db,
    root,
    ['ORDERS', 'PAY'],
    {
      planId: 'PLN-G1',
      stepId: 'S-READ',
      runId: 'RUN-G1',
      attemptId: 'ATT-READ',
      digest,
    },
  )
  const url = `/api/v1/studio/conversations/${conversation.id}/attempts/ATT-READ/retry`
  const validBody = {
    expectedConversationRevision: 1,
    stepId: 'S-READ',
    planId: 'PLN-G1',
    planVersion: 1,
    digest,
    reason: '重新执行只读检查',
  }

  // Write-step attempts cannot be retried through the read-only retry path.
  insertRun(services.db, {
    id: 'RUN-W1',
    missionId,
    projectId: pay.id,
    conversationId: conversation.id,
    stepId: 'S-WRITE',
  })
  insertStep(services.db, {
    id: 'S-WRITE',
    missionId,
    planId: 'PLN-G1',
    projectId: pay.id,
    access: 'write',
    state: 'failed',
    acceptanceState: 'rework',
    runId: 'RUN-W1',
  })
  insertAttempt(services.db, {
    id: 'ATT-W',
    runId: 'RUN-W1',
    conversationId: conversation.id,
    projectId: pay.id,
    outcome: 'failed',
  })
  const writeRetry = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversation.id}/attempts/ATT-W/retry`,
    headers: { 'idempotency-key': idempotencyKey('retry') },
    payload: { ...validBody, stepId: 'S-WRITE' },
  })
  assert.equal(writeRetry.statusCode, 409, writeRetry.body)
  assert.equal(writeRetry.json().error.code, 'ATTEMPT_STALE')

  const wrongDigest = await app.inject({
    method: 'POST',
    url,
    headers: { 'idempotency-key': idempotencyKey('retry') },
    payload: { ...validBody, digest: 'e'.repeat(64) },
  })
  assert.equal(wrongDigest.statusCode, 409, wrongDigest.body)
  assert.equal(wrongDigest.json().error.code, 'VERSION_CONFLICT')

  const wrongRevision = await app.inject({
    method: 'POST',
    url,
    headers: { 'idempotency-key': idempotencyKey('retry') },
    payload: { ...validBody, expectedConversationRevision: 99 },
  })
  assert.equal(wrongRevision.statusCode, 409, wrongRevision.body)
  assert.equal(wrongRevision.json().error.code, 'VERSION_CONFLICT')

  const wrongPlanVersion = await app.inject({
    method: 'POST',
    url,
    headers: { 'idempotency-key': idempotencyKey('retry') },
    payload: { ...validBody, planVersion: 2 },
  })
  assert.equal(wrongPlanVersion.statusCode, 409, wrongPlanVersion.body)
  assert.equal(wrongPlanVersion.json().error.code, 'VERSION_CONFLICT')

  const missingAttempt = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversation.id}/attempts/ATT-NOPE/retry`,
    headers: { 'idempotency-key': idempotencyKey('retry') },
    payload: validBody,
  })
  assert.equal(missingAttempt.statusCode, 404, missingAttempt.body)
  assert.equal(missingAttempt.json().error.code, 'RESOURCE_NOT_FOUND')

  const invalidBody = await app.inject({
    method: 'POST',
    url,
    headers: { 'idempotency-key': idempotencyKey('retry') },
    payload: { ...validBody, reason: '' },
  })
  assert.equal(invalidBody.statusCode, 400, invalidBody.body)
  assert.equal(invalidBody.json().error.code, 'VALIDATION_ERROR')

  insertPlan(services.db, { id: 'PLN-NOAUTH', missionId, version: 2, state: 'authorized' })
  const unauthorized = await app.inject({
    method: 'POST',
    url,
    headers: { 'idempotency-key': idempotencyKey('retry') },
    payload: { ...validBody, planId: 'PLN-NOAUTH', planVersion: 2 },
  })
  assert.equal(unauthorized.statusCode, 409, unauthorized.body)
  assert.equal(unauthorized.json().error.code, 'ACTION_NOT_READY')
  assert.equal(unauthorized.json().error.details.blockers[0].code, 'plan_not_authorized')

  // An older attempt that was replaced by a newer attempt on the same run is stale.
  insertRun(services.db, {
    id: 'RUN-OLD',
    missionId,
    projectId: pay.id,
    conversationId: conversation.id,
    stepId: 'S-OLD',
  })
  insertStep(services.db, {
    id: 'S-OLD',
    missionId,
    planId: 'PLN-G1',
    projectId: pay.id,
    access: 'read',
    state: 'failed',
    acceptanceState: 'rework',
    runId: 'RUN-OLD',
  })
  insertAttempt(services.db, {
    id: 'ATT-OLD1',
    runId: 'RUN-OLD',
    attemptNo: 1,
    conversationId: conversation.id,
    projectId: pay.id,
    outcome: 'failed',
    startedAt: iso(1000),
  })
  insertAttempt(services.db, {
    id: 'ATT-OLD2',
    runId: 'RUN-OLD',
    attemptNo: 2,
    conversationId: conversation.id,
    projectId: pay.id,
    outcome: 'pending',
    startedAt: iso(2000),
  })
  const replaced = await app.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${conversation.id}/attempts/ATT-OLD1/retry`,
    headers: { 'idempotency-key': idempotencyKey('retry') },
    payload: { ...validBody, stepId: 'S-OLD' },
  })
  assert.equal(replaced.statusCode, 409, replaced.body)
  assert.equal(replaced.json().error.code, 'ATTEMPT_STALE')

  // Dispatch hold blocks retry.
  const holdId = randomId('HLD')
  services.db
    .prepare(
      `INSERT INTO conversation_dispatch_controls(id, work_conversation_id, action, target_hold_id, reason, actor, created_at)
       VALUES (?, ?, 'hold', NULL, 'pause', 'user', ?)`,
    )
    .run(holdId, conversation.id, iso(1000))
  const held = await app.inject({
    method: 'POST',
    url,
    headers: { 'idempotency-key': idempotencyKey('retry') },
    payload: validBody,
  })
  assert.equal(held.statusCode, 409, held.body)
  assert.equal(held.json().error.code, 'ACTION_NOT_READY')
  assert.equal(held.json().error.details.blockers[0].code, 'dispatch_hold')

  services.db
    .prepare(
      `INSERT INTO conversation_dispatch_controls(id, work_conversation_id, action, target_hold_id, reason, actor, created_at)
       VALUES (?, ?, 'resume', ?, 'resume', 'user', ?)`,
    )
    .run(randomId('HLD'), conversation.id, holdId, iso(2000))

  // Active takeover blocks retry for the step's project.
  const takeoverId = randomId('TKO')
  services.db
    .prepare(
      `INSERT INTO conversation_project_takeovers(
        id, work_conversation_id, mission_id, project_id, token, initial_revision, started_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'rev-1', ?, ?, ?)`,
    )
    .run(takeoverId, conversation.id, missionId, pay.id, randomId('TOK'), iso(2000), iso(2000), iso(2000))
  const takenOver = await app.inject({
    method: 'POST',
    url,
    headers: { 'idempotency-key': idempotencyKey('retry') },
    payload: validBody,
  })
  assert.equal(takenOver.statusCode, 409, takenOver.body)
  assert.equal(takenOver.json().error.code, 'ACTION_NOT_READY')
  assert.equal(takenOver.json().error.details.blockers[0].code, 'project_takeover')

  services.db
    .prepare('UPDATE conversation_project_takeovers SET ended_at = ?, updated_at = ? WHERE id = ?')
    .run(iso(2500), iso(2500), takeoverId)

  // Unreviewed recovery blocks retry until resolved.
  insertRun(services.db, {
    id: 'RUN-REC',
    missionId,
    projectId: orders.id,
    conversationId: conversation.id,
  })
  insertAttempt(services.db, {
    id: 'ATT-REC',
    runId: 'RUN-REC',
    conversationId: conversation.id,
    projectId: orders.id,
    outcome: 'pending',
    recoveryReviewState: 'unreviewed',
  })
  const recoveryBlocked = await app.inject({
    method: 'POST',
    url,
    headers: { 'idempotency-key': idempotencyKey('retry') },
    payload: validBody,
  })
  assert.equal(recoveryBlocked.statusCode, 409, recoveryBlocked.body)
  assert.equal(recoveryBlocked.json().error.code, 'ACTION_NOT_READY')
  assert.equal(recoveryBlocked.json().error.details.blockers[0].code, 'recovery_review')

  services.db
    .prepare("UPDATE run_attempts SET recovery_review_state = 'resolved' WHERE id = 'ATT-REC'")
    .run()
  const accepted = await app.inject({
    method: 'POST',
    url,
    headers: { 'idempotency-key': idempotencyKey('retry') },
    payload: validBody,
  })
  assert.equal(accepted.statusCode, 202, accepted.body)
  assert.equal(accepted.json().data.stepId, 'S-READ')
  assert.equal(accepted.json().data.previousAttemptId, 'ATT-READ')
  assert.equal(accepted.json().data.conversationRevision, 2)
})

test('POST attempts/:aid/retry validates conversation state and rejects legacy conversations', async context => {
  const root = makeTempDir('relay-studio-scope-retry-state-')
  const instance = await createScopeTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const digest = 'a'.repeat(64)
  const { conversation } = await setupRetryFixture(app, services.db, root, ['ORDERS', 'PAY'], {
    planId: 'PLN-S1',
    stepId: 'S-P',
    runId: 'RUN-S1',
    attemptId: 'ATT-S1',
    digest,
  })
  const url = `/api/v1/studio/conversations/${conversation.id}/attempts/ATT-S1/retry`
  const body = {
    expectedConversationRevision: 1,
    stepId: 'S-P',
    planId: 'PLN-S1',
    planVersion: 1,
    digest,
    reason: '检查会话状态门禁',
  }

  services.db.prepare("UPDATE work_conversations SET state = 'paused' WHERE id = ?").run(conversation.id)
  const paused = await app.inject({
    method: 'POST',
    url,
    headers: { 'idempotency-key': idempotencyKey('retry') },
    payload: body,
  })
  assert.equal(paused.statusCode, 409, paused.body)
  assert.equal(paused.json().error.code, 'ACTION_NOT_READY')
  assert.equal(paused.json().error.details.blockers[0].code, 'conversation_not_active')

  services.db.prepare("UPDATE work_conversations SET state = 'archived' WHERE id = ?").run(conversation.id)
  const archived = await app.inject({
    method: 'POST',
    url,
    headers: { 'idempotency-key': idempotencyKey('retry') },
    payload: body,
  })
  assert.equal(archived.statusCode, 409, archived.body)
  assert.equal(archived.json().error.code, 'CONVERSATION_READ_ONLY')

  createLegacyConversation(services.db, 'CNV-LEGACY-RETRY')
  const legacy = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/conversations/CNV-LEGACY-RETRY/attempts/ATT-S1/retry',
    headers: { 'idempotency-key': idempotencyKey('retry') },
    payload: body,
  })
  assert.equal(legacy.statusCode, 409, legacy.body)
  assert.equal(legacy.json().error.code, 'CONVERSATION_MODE_MISMATCH')

  const missingConversation = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/conversations/CNV-NOPE/attempts/ATT-S1/retry',
    headers: { 'idempotency-key': idempotencyKey('retry') },
    payload: body,
  })
  assert.equal(missingConversation.statusCode, 404, missingConversation.body)
  assert.equal(missingConversation.json().error.code, 'RESOURCE_NOT_FOUND')
})

test('GET evidence/file reads only recorded attempt commit blobs inside conversation and project scope', async context => {
  const root = makeTempDir('relay-studio-evidence-recorded-')
  const instance = await createScopeTestApp(root)
  context.after(instance.close)
  const { app, services } = instance
  const { projects, conversation } = await createStudioWithProjects(app, root, ['ORDERS', 'PAY'])
  const orders = projects[0]!
  const pay = projects[1]!

  const git = (cwd: string, args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim()
  const writeRepoFile = (repo: string, relative: string, data: string | Buffer) => {
    const target = path.join(repo, relative)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, data)
  }
  for (const repo of [orders.path, pay.path]) {
    git(repo, ['config', 'core.autocrlf', 'false'])
    git(repo, ['config', 'core.safecrlf', 'false'])
  }

  const fileText = 'alpha\nbeta\ngamma\ndelta\nepsilon\n'
  const addedText = 'export const added = true\n'
  const binary = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03, 0xff])
  const bigLine = `${'x'.repeat(300 * 1024)}\n`
  const pagedLines = Array.from(
    { length: 120 },
    (_, index) => `paged-${String(index + 1).padStart(3, '0')}-${'z'.repeat(3000)}`,
  )
  const pagedText = `${pagedLines.join('\n')}\n`
  const expiredText = 'recorded in commit but evidence row expired\n'
  const clearedText = 'recorded in commit but evidence storage missing\n'

  // Prepare a deletion, then make the delivered commit which adds/modifies files.
  writeRepoFile(orders.path, 'src/deleted.ts', 'to be deleted\n')
  git(orders.path, ['add', '-A'])
  git(orders.path, ['commit', '-m', 'prepare deletion'])
  const baseCommit = git(orders.path, ['rev-parse', 'HEAD'])

  writeRepoFile(orders.path, 'src/file.ts', fileText)
  writeRepoFile(orders.path, 'src/added.ts', addedText)
  writeRepoFile(orders.path, 'src/binary.bin', binary)
  writeRepoFile(orders.path, 'src/big-line.txt', bigLine)
  writeRepoFile(orders.path, 'src/paged.txt', pagedText)
  writeRepoFile(orders.path, 'src/expired-recorded.ts', expiredText)
  writeRepoFile(orders.path, 'src/cleared-recorded.ts', clearedText)
  fs.rmSync(path.join(orders.path, 'src', 'deleted.ts'))
  git(orders.path, ['add', '-A'])
  git(orders.path, ['commit', '-m', 'delivered changes'])
  const head = git(orders.path, ['rev-parse', 'HEAD'])

  // A later commit for a second conversation, and an unrelated project commit.
  writeRepoFile(orders.path, 'src/second.ts', 'second conversation only\n')
  git(orders.path, ['add', '-A'])
  git(orders.path, ['commit', '-m', 'second conversation change'])
  const secondHead = git(orders.path, ['rev-parse', 'HEAD'])

  writeRepoFile(pay.path, 'src/pay.ts', 'export const pay = true\n')
  git(pay.path, ['add', '-A'])
  git(pay.path, ['commit', '-m', 'pay project change'])
  const payHead = git(pay.path, ['rev-parse', 'HEAD'])

  insertRun(services.db, {
    id: 'RUN-EV-ORD',
    missionId: conversation.activeMissionId,
    projectId: orders.id,
    conversationId: conversation.id,
  })
  insertAttempt(services.db, {
    id: 'ATT-EV-ORD',
    runId: 'RUN-EV-ORD',
    conversationId: conversation.id,
    projectId: orders.id,
    outcome: 'completed',
    baseCommit,
    headCommit: head,
  })
  insertConversationItem(services.db, conversation.id, {
    kind: 'change',
    sourceType: 'attempt_change',
    sourceId: 'ATT-EV-ORD',
    sourceKey: 'attempt:ATT-EV-ORD:change',
    payload: {
      attemptId: 'ATT-EV-ORD',
      projectId: orders.id,
      commit: head,
      baseCommit,
      patchHash: sha256('delivered-patch'),
      patch: [
        'diff --git a/src/file.ts b/src/file.ts',
        '--- a/src/file.ts',
        '+++ b/src/file.ts',
        '@@ -1,4 +1,4 @@',
        '-old',
        '+alpha',
        '',
      ].join('\n'),
      files: [
        { path: 'src/file.ts', additions: 1, deletions: 1, status: 'modified' },
        { path: 'src/added.ts', additions: 1, deletions: 0, status: 'added' },
        { path: 'src/binary.bin', additions: 0, deletions: 0, status: 'added' },
        { path: 'src/big-line.txt', additions: 1, deletions: 0, status: 'added' },
        { path: 'src/paged.txt', additions: 120, deletions: 0, status: 'added' },
        { path: 'src/deleted.ts', additions: 0, deletions: 1, status: 'deleted' },
        { path: 'src/ghost.ts', additions: 1, deletions: 0, status: 'modified' },
        { path: 'src/expired-recorded.ts', additions: 1, deletions: 0, status: 'added' },
        { path: 'src/cleared-recorded.ts', additions: 1, deletions: 0, status: 'added' },
      ],
    },
  })

  // A recorded attempt in ANOTHER conversation for the same project.
  const secondConversation = await createEmptyStudio(app)
  const attachedSecond = await attachProjects(app, secondConversation.id, [orders.id], 0)
  insertRun(services.db, {
    id: 'RUN-EV-SECOND',
    missionId: attachedSecond.activeMissionId,
    projectId: orders.id,
    conversationId: secondConversation.id,
  })
  insertAttempt(services.db, {
    id: 'ATT-EV-SECOND',
    runId: 'RUN-EV-SECOND',
    conversationId: secondConversation.id,
    projectId: orders.id,
    outcome: 'completed',
    baseCommit: head,
    headCommit: secondHead,
  })
  insertConversationItem(services.db, secondConversation.id, {
    kind: 'change',
    sourceType: 'attempt_change',
    sourceId: 'ATT-EV-SECOND',
    sourceKey: 'attempt:ATT-EV-SECOND:change',
    payload: {
      attemptId: 'ATT-EV-SECOND',
      projectId: orders.id,
      commit: secondHead,
      baseCommit: head,
      files: [{ path: 'src/second.ts', additions: 1, deletions: 0, status: 'added' }],
    },
  })

  // A recorded attempt for the other project member in THIS conversation.
  insertRun(services.db, {
    id: 'RUN-EV-PAY',
    missionId: conversation.activeMissionId,
    projectId: pay.id,
    conversationId: conversation.id,
  })
  insertAttempt(services.db, {
    id: 'ATT-EV-PAY',
    runId: 'RUN-EV-PAY',
    conversationId: conversation.id,
    projectId: pay.id,
    outcome: 'completed',
    baseCommit: payHead,
    headCommit: payHead,
  })
  insertConversationItem(services.db, conversation.id, {
    kind: 'change',
    sourceType: 'attempt_change',
    sourceId: 'ATT-EV-PAY',
    sourceKey: 'attempt:ATT-EV-PAY:change',
    payload: {
      attemptId: 'ATT-EV-PAY',
      projectId: pay.id,
      commit: payHead,
      baseCommit: payHead,
      files: [{ path: 'src/pay.ts', additions: 1, deletions: 0, status: 'added' }],
    },
  })

  // Existing evidence rows that expired or lost storage must not fall back to git.
  const expiredStore = path.join(root, 'expired-recorded.txt')
  fs.writeFileSync(expiredStore, expiredText, 'utf8')
  insertEvidence(services.db, {
    id: 'EV-REC-EXPIRED',
    conversationId: conversation.id,
    projectId: orders.id,
    attemptId: 'ATT-EV-ORD',
    kind: 'file',
    commitId: head,
    path: 'src/expired-recorded.ts',
    checksum: sha256(expiredText),
    storageKey: expiredStore,
    expiresAt: '2000-01-01T00:00:00.000Z',
  })
  insertEvidence(services.db, {
    id: 'EV-REC-CLEARED',
    conversationId: conversation.id,
    projectId: orders.id,
    attemptId: 'ATT-EV-ORD',
    kind: 'file',
    commitId: head,
    path: 'src/cleared-recorded.ts',
    checksum: sha256(clearedText),
    storageKey: path.join(root, 'cleared-storage-does-not-exist.txt'),
  })

  // Dirty the live working tree after the recorded commit. Fallback must still
  // read the commit object, never these current/untracked files.
  writeRepoFile(orders.path, 'src/file.ts', 'UNCOMMITTED WORKTREE CONTENT\n')
  writeRepoFile(orders.path, 'src/untracked.ts', 'untracked file\n')

  const getFile = (conversationId: string, projectId: string, commit: string, filePath: string, query = '') =>
    app.inject({
      method: 'GET',
      url: `/api/v1/studio/conversations/${conversationId}/evidence/file?projectId=${encodeURIComponent(projectId)}&commit=${encodeURIComponent(commit)}&path=${encodeURIComponent(filePath)}${query}`,
    })

  // Full file from the recorded commit blob, not the dirty working tree.
  const full = await getFile(conversation.id, orders.id, head, 'src/file.ts')
  assert.equal(full.statusCode, 200, full.body)
  assert.deepEqual(full.json().data, {
    projectId: orders.id,
    path: 'src/file.ts',
    commit: head,
    lines: fileText
      .split('\n')
      .slice(0, -1)
      .map((text, index) => ({ number: index + 1, text })),
    nextLine: null,
    truncated: false,
    checksumSha256: sha256(fileText),
  })

  const added = await getFile(conversation.id, orders.id, head, 'src/added.ts')
  assert.equal(added.statusCode, 200, added.body)
  assert.deepEqual(added.json().data.lines, [{ number: 1, text: 'export const added = true' }])

  const page = await getFile(conversation.id, orders.id, head, 'src/file.ts', '&startLine=2&limit=2')
  assert.equal(page.statusCode, 200, page.body)
  assert.deepEqual(page.json().data.lines, [
    { number: 2, text: 'beta' },
    { number: 3, text: 'gamma' },
  ])
  assert.equal(page.json().data.nextLine, 4)
  assert.equal(page.json().data.truncated, true)
  assert.equal(page.json().data.checksumSha256, sha256(fileText))

  const lastPage = await getFile(conversation.id, orders.id, head, 'src/file.ts', '&startLine=4&limit=10')
  assert.equal(lastPage.statusCode, 200, lastPage.body)
  assert.deepEqual(lastPage.json().data.lines, [
    { number: 4, text: 'delta' },
    { number: 5, text: 'epsilon' },
  ])
  assert.equal(lastPage.json().data.nextLine, null)
  assert.equal(lastPage.json().data.truncated, false)

  // Large multi-line file truncates by requested lines; a >256 KiB slice is rejected.
  const paged = await getFile(conversation.id, orders.id, head, 'src/paged.txt', '&startLine=3&limit=2')
  assert.equal(paged.statusCode, 200, paged.body)
  assert.deepEqual(paged.json().data.lines, [
    { number: 3, text: pagedLines[2] },
    { number: 4, text: pagedLines[3] },
  ])
  assert.equal(paged.json().data.nextLine, 5)
  assert.equal(paged.json().data.truncated, true)
  const pagedTooLarge = await getFile(conversation.id, orders.id, head, 'src/paged.txt', '&limit=120')
  assert.equal(pagedTooLarge.statusCode, 413, pagedTooLarge.body)
  assert.equal(pagedTooLarge.json().error.code, 'EVIDENCE_TOO_LARGE')

  const tooLarge = await getFile(conversation.id, orders.id, head, 'src/big-line.txt', '&limit=1')
  assert.equal(tooLarge.statusCode, 413, tooLarge.body)
  assert.equal(tooLarge.json().error.code, 'EVIDENCE_TOO_LARGE')

  const binaryResult = await getFile(conversation.id, orders.id, head, 'src/binary.bin')
  assert.equal(binaryResult.statusCode, 422, binaryResult.body)
  assert.equal(binaryResult.json().error.code, 'CAPABILITY_UNSUPPORTED')

  const deleted = await getFile(conversation.id, orders.id, head, 'src/deleted.ts')
  assert.equal(deleted.statusCode, 410, deleted.body)
  assert.equal(deleted.json().error.code, 'EVIDENCE_EXPIRED')
  assert.equal(deleted.json().error.details.reason, 'deleted')

  const ghost = await getFile(conversation.id, orders.id, head, 'src/ghost.ts')
  assert.equal(ghost.statusCode, 410, ghost.body)
  assert.equal(ghost.json().error.code, 'EVIDENCE_EXPIRED')

  // Unchanged path and untracked working-tree path are not recorded changes.
  for (const deniedPath of ['README.md', 'src/untracked.ts']) {
    const denied = await getFile(conversation.id, orders.id, head, deniedPath)
    assert.equal(denied.statusCode, 410, `${deniedPath}: ${denied.body}`)
    assert.equal(denied.json().error.code, 'EVIDENCE_EXPIRED')
  }

  // Existing expired or cleared evidence rows win over the blob fallback.
  const expired = await getFile(conversation.id, orders.id, head, 'src/expired-recorded.ts')
  assert.equal(expired.statusCode, 410, expired.body)
  assert.equal(expired.json().error.code, 'EVIDENCE_EXPIRED')
  assert.equal(expired.json().error.details.reason, 'expired')
  const cleared = await getFile(conversation.id, orders.id, head, 'src/cleared-recorded.ts')
  assert.equal(cleared.statusCode, 410, cleared.body)
  assert.equal(cleared.json().error.code, 'EVIDENCE_EXPIRED')

  // Another conversation's attempt/commit is rejected in this conversation.
  const crossConversation = await getFile(conversation.id, orders.id, secondHead, 'src/second.ts')
  assert.equal(crossConversation.statusCode, 410, crossConversation.body)
  assert.equal(crossConversation.json().error.code, 'EVIDENCE_EXPIRED')
  const ownSecondConversation = await getFile(secondConversation.id, orders.id, secondHead, 'src/second.ts')
  assert.equal(ownSecondConversation.statusCode, 200, ownSecondConversation.body)
  assert.deepEqual(ownSecondConversation.json().data.lines, [{ number: 1, text: 'second conversation only' }])

  // Cross-project commit/path combinations are rejected; matching project works.
  const ownPay = await getFile(conversation.id, pay.id, payHead, 'src/pay.ts')
  assert.equal(ownPay.statusCode, 200, ownPay.body)
  assert.deepEqual(ownPay.json().data.lines, [{ number: 1, text: 'export const pay = true' }])
  for (const [projectId, commit, filePath] of [
    [orders.id, payHead, 'src/pay.ts'],
    [pay.id, head, 'src/file.ts'],
    [pay.id, payHead, 'src/file.ts'],
    [orders.id, head, 'src/pay.ts'],
  ] as const) {
    const rejected = await getFile(conversation.id, projectId, commit, filePath)
    assert.equal(rejected.statusCode, 410, `${projectId} ${commit} ${filePath}: ${rejected.body}`)
    assert.equal(rejected.json().error.code, 'EVIDENCE_EXPIRED')
  }
})
