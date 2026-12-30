import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import Fastify, { type FastifyInstance } from 'fastify'
import { RelayDatabase } from '../src/db.js'
import { ApiError, sendError } from '../src/errors.js'
import type { RelayServices } from '../src/routes/types.js'
import { StudioLockService } from '../src/studio/locks.js'
import { registerStudioTerminalRoutes } from '../src/studio/terminal-routes.js'
import type {
  StudioTerminalRuntime,
  TerminalSnapshot,
} from '../src/studio/terminal-runtime.js'
import {
  registerStudioWorktreeRoutes,
  type StudioWorktreeItem,
  type WorktreeListResult,
} from '../src/studio/worktree-routes.js'
import { createTempGitRepo, createTestApp, makeTempDir } from './helper.js'

const BASE = '/api/v1'
const PROJECT_ID = 'PRJ-WT'
const PROJECT_CODE = 'WT'
const CONVERSATION_ID = 'CNV-WT'

interface Harness {
  app: FastifyInstance
  db: RelayDatabase
  runtime: StudioTerminalRuntime
  root: string
  repo: string
  worktreeRoot: string
  outsideRoot: string
  close: () => Promise<void>
}

function idempotencyKey(prefix = 'wt'): string {
  return `${prefix}-${Math.random().toString(36).slice(2, 12)}`
}

function git(repo: string, args: string[]): string {
  return execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  }).trim()
}

function gitStatus(repo: string, args: string[]): number | null {
  try {
    execFileSync('git', ['-C', repo, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    return 0
  } catch (error) {
    return (error as { status?: number | null }).status ?? 1
  }
}

function shellForPlatform(): 'cmd' | 'bash' {
  return process.platform === 'win32' ? 'cmd' : 'bash'
}

function enterKey(snapshot: TerminalSnapshot): string {
  return snapshot.pty ? '\r' : '\n'
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 10_000,
  label = 'condition',
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await delay(50)
  }
  assert.fail(`Timed out waiting for ${label}`)
}

async function createHarness(t: TestContext): Promise<Harness> {
  const root = makeTempDir('relay-worktree-')
  const repo = createTempGitRepo(root, 'project-repo')
  const worktreeRoot = path.join(root, 'worktrees')
  const outsideRoot = path.join(root, 'outside')
  fs.mkdirSync(worktreeRoot, { recursive: true })
  fs.mkdirSync(outsideRoot, { recursive: true })

  const db = new RelayDatabase(':memory:')
  const now = new Date().toISOString()
  db.prepare(
    `INSERT INTO projects(
      id, code, name, name_en, path, branch, writer_lock, allowed_harnesses_json,
      worktree_root, auto_cross_review, policy, policy_en, last_commit, last_activity, created_at, updated_at
    ) VALUES (?, ?, 'Worktree Project', 'Worktree Project', ?, 'main', NULL, '["PI"]', ?, 0, '', '', '', '', ?, ?)`,
  ).run(PROJECT_ID, PROJECT_CODE, repo, worktreeRoot, now, now)
  db.prepare(
    `INSERT INTO work_conversations(
      id, code, title, title_en, space_id, primary_project_id, kind, state, revision,
      active_mission_id, created_at, updated_at, archived_at, canceled_at
    ) VALUES (?, ?, 'Worktree Conversation', 'Worktree Conversation', NULL, ?, 'solo', 'active', 0, NULL, ?, ?, NULL, NULL)`,
  ).run(CONVERSATION_ID, CONVERSATION_ID, PROJECT_ID, now, now)
  db.prepare(
    'INSERT INTO studio_conversations(cid, protocol, created_at, upgraded_at) VALUES (?, 1, ?, NULL)',
  ).run(CONVERSATION_ID, now)
  db.prepare(
    `INSERT INTO work_conversation_members(
      id, work_conversation_id, project_id, custom_agent_id, display_name, role_label, state, created_at, updated_at
    ) VALUES ('MEM-WT', ?, ?, NULL, 'Worktree Project', '', 'active', ?, ?)`,
  ).run(CONVERSATION_ID, PROJECT_ID, now, now)

  const app = Fastify({ logger: false })
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof ApiError) return sendError(reply, error)
    const status = (error as { statusCode?: number }).statusCode
    if (status === 400) {
      return sendError(
        reply,
        new ApiError(400, 'VALIDATION_ERROR', '请求 JSON 格式无效。', 'Invalid JSON request payload.'),
      )
    }
    return sendError(
      reply,
      new ApiError(500, 'INTERNAL_ERROR', '控制平面内部错误。', 'Internal control-plane error.'),
    )
  })
  app.addHook('onRequest', async (request) => {
    const roleHeader = request.headers['x-test-role']
    const role = roleHeader === 'agent' ? 'agent' : 'operator'
    request.relayAuth = { role, token: '' }
  })
  const services = {
    db,
    env: {
      worktreesRoot: worktreeRoot,
      allowedWorktreeRoots: [worktreeRoot],
    },
    events: {
      emit: () => ({ type: 'noop', payload: {} }),
    },
  } as unknown as RelayServices
  registerStudioWorktreeRoutes(app, services, BASE)
  const runtime = registerStudioTerminalRoutes(app, services, BASE, { disablePty: true })
  await app.ready()

  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    await app.close()
    db.close()
  }
  t.after(async () => {
    await close()
  })

  return {
    app,
    db,
    runtime,
    root,
    repo,
    worktreeRoot: fs.realpathSync.native(worktreeRoot),
    outsideRoot: fs.realpathSync.native(outsideRoot),
    close,
  }
}

async function getWorktrees(
  app: FastifyInstance,
  conversationId?: string,
  projectId = PROJECT_ID,
): Promise<WorktreeListResult> {
  const query = conversationId ? `?conversationId=${encodeURIComponent(conversationId)}` : ''
  const response = await app.inject({
    method: 'GET',
    url: `${BASE}/studio/projects/${projectId}/worktrees${query}`,
  })
  assert.equal(response.statusCode, 200, response.body)
  return response.json().data as WorktreeListResult
}

async function createWorktree(
  app: FastifyInstance,
  body: Record<string, unknown>,
  key = idempotencyKey(),
  projectId = PROJECT_ID,
): Promise<StudioWorktreeItem> {
  const response = await app.inject({
    method: 'POST',
    url: `${BASE}/studio/projects/${projectId}/worktrees`,
    headers: { 'idempotency-key': key },
    payload: body,
  })
  assert.equal(response.statusCode, 201, response.body)
  return response.json().data.worktree as StudioWorktreeItem
}

async function deleteWorktree(
  app: FastifyInstance,
  id: string,
  body: Record<string, unknown>,
  key = idempotencyKey('del'),
  projectId = PROJECT_ID,
) {
  return app.inject({
    method: 'DELETE',
    url: `${BASE}/studio/projects/${projectId}/worktrees/${encodeURIComponent(id)}`,
    headers: { 'idempotency-key': key },
    payload: body,
  })
}

test('lists real main/linked worktrees with dirty state and managed boundary', async (t) => {
  const h = await createHarness(t)
  const head = git(h.repo, ['rev-parse', 'HEAD'])
  const initial = await getWorktrees(h.app, CONVERSATION_ID)
  assert.equal(initial.items.length, 1)
  const main = initial.items[0]!
  assert.equal(main.id, 'main')
  assert.equal(main.isMain, true)
  assert.equal(main.branch, 'main')
  assert.equal(main.head, head)
  assert.equal(main.path, fs.realpathSync.native(h.repo))
  assert.equal(main.managed, false)
  assert.equal(main.dirty, false)
  assert.equal(main.canDelete, false)
  assert.match(main.deleteBlockedReason ?? '', /主工作区/)

  const managedPath = path.join(h.worktreeRoot, 'manual-wt')
  git(h.repo, ['worktree', 'add', '-b', 'feature/manual', managedPath, 'main'])
  fs.writeFileSync(path.join(managedPath, 'dirty.txt'), 'uncommitted\n', 'utf8')

  const unmanagedPath = path.join(h.outsideRoot, 'outside-wt')
  git(h.repo, ['worktree', 'add', '-b', 'feature/outside', unmanagedPath, 'main'])

  const listed = await getWorktrees(h.app, CONVERSATION_ID)
  assert.equal(listed.items.length, 3)
  const managed = listed.items.find((item) => item.branch === 'feature/manual')
  assert.ok(managed, 'manual linked worktree must be listed')
  assert.equal(managed.isMain, false)
  assert.equal(managed.managed, true)
  assert.equal(managed.dirty, true)
  assert.equal(managed.clean, false)
  assert.equal(managed.requiresForce, true)
  assert.equal(managed.canDelete, true)
  assert.equal(managed.head, head)
  assert.equal(managed.path, fs.realpathSync.native(managedPath))
  assert.match(managed.id, /^wt-[0-9a-f]{16}$/)

  const unmanaged = listed.items.find((item) => item.branch === 'feature/outside')
  assert.ok(unmanaged, 'outside linked worktree must still be listed truthfully')
  assert.equal(unmanaged.isMain, false)
  assert.equal(unmanaged.managed, false)
  assert.equal(unmanaged.canDelete, false)
  assert.equal(unmanaged.dirty, false)
  assert.match(unmanaged.deleteBlockedReason ?? '', /worktree_root/)
})

test('creates controlled worktrees with validation, idempotency, lock and symlink safety', async (t) => {
  const h = await createHarness(t)
  const branch = 'feature/create-one'
  const baseHead = git(h.repo, ['rev-parse', 'HEAD'])

  const noKey = await h.app.inject({
    method: 'POST',
    url: `${BASE}/studio/projects/${PROJECT_ID}/worktrees`,
    payload: { branch },
  })
  assert.equal(noKey.statusCode, 400, noKey.body)

  const agent = await h.app.inject({
    method: 'POST',
    url: `${BASE}/studio/projects/${PROJECT_ID}/worktrees`,
    headers: { 'idempotency-key': idempotencyKey(), 'x-test-role': 'agent' },
    payload: { branch },
  })
  assert.equal(agent.statusCode, 403, agent.body)

  for (const invalid of [
    { branch: '../escape' },
    { branch: '-leading-dash' },
    { name: 'bad/name', branch: 'feature/x' },
    { branch: 'feature/nope', base: 'refs/does-not-exist' },
  ]) {
    const response = await h.app.inject({
      method: 'POST',
      url: `${BASE}/studio/projects/${PROJECT_ID}/worktrees`,
      headers: { 'idempotency-key': idempotencyKey() },
      payload: invalid,
    })
    assert.equal(response.statusCode, 400, `${JSON.stringify(invalid)} -> ${response.body}`)
  }

  const key = idempotencyKey('create')
  const payload = { name: 'create-one', branch, base: 'main', conversationId: CONVERSATION_ID }
  const first = await h.app.inject({
    method: 'POST',
    url: `${BASE}/studio/projects/${PROJECT_ID}/worktrees`,
    headers: { 'idempotency-key': key },
    payload,
  })
  assert.equal(first.statusCode, 201, first.body)
  const created = first.json().data.worktree as StudioWorktreeItem
  assert.equal(created.branch, branch)
  assert.equal(created.head, baseHead)
  assert.equal(created.isMain, false)
  assert.equal(created.managed, true)
  assert.equal(created.dirty, false)
  assert.ok(fs.statSync(created.path).isDirectory())
  assert.equal(git(created.path, ['symbolic-ref', '--short', 'HEAD']), branch)
  const porcelain = git(h.repo, ['worktree', 'list', '--porcelain']).replace(/\\/g, '/')
  assert.ok(porcelain.includes(fs.realpathSync.native(created.path).replace(/\\/g, '/')))

  const replay = await h.app.inject({
    method: 'POST',
    url: `${BASE}/studio/projects/${PROJECT_ID}/worktrees`,
    headers: { 'idempotency-key': key },
    payload,
  })
  assert.equal(replay.statusCode, 201, replay.body)
  assert.equal(replay.json().data.worktree.id, created.id)
  assert.equal(replay.json().data.worktree.path, created.path)

  const reusedKey = await h.app.inject({
    method: 'POST',
    url: `${BASE}/studio/projects/${PROJECT_ID}/worktrees`,
    headers: { 'idempotency-key': key },
    payload: { ...payload, branch: 'feature/other-body' },
  })
  assert.equal(reusedKey.statusCode, 409, reusedKey.body)
  assert.equal(reusedKey.json().error.code, 'IDEMPOTENCY_KEY_REUSED')

  const duplicateBranch = await h.app.inject({
    method: 'POST',
    url: `${BASE}/studio/projects/${PROJECT_ID}/worktrees`,
    headers: { 'idempotency-key': idempotencyKey() },
    payload: { name: 'different-name', branch },
  })
  assert.equal(duplicateBranch.statusCode, 409, duplicateBranch.body)
  assert.equal(duplicateBranch.json().error.code, 'RESOURCE_IN_USE')

  const duplicatePath = await h.app.inject({
    method: 'POST',
    url: `${BASE}/studio/projects/${PROJECT_ID}/worktrees`,
    headers: { 'idempotency-key': idempotencyKey() },
    payload: { name: 'create-one', branch: 'feature/create-two' },
  })
  assert.equal(duplicatePath.statusCode, 409, duplicatePath.body)
  assert.equal(duplicatePath.json().error.code, 'RESOURCE_IN_USE')
  assert.notEqual(gitStatus(h.repo, ['show-ref', '--verify', '--quiet', 'refs/heads/feature/create-two']), 0)

  const listed = await getWorktrees(h.app)
  assert.equal(listed.items.filter((item) => !item.isMain).length, 1)

  // Studio project lock conflicts with creation.
  const locks = new StudioLockService(h.db)
  const holderId = 'OTHER-HOLDER'
  locks.acquire({
    projectId: PROJECT_ID,
    conversationId: 'CNV-OTHER',
    holderKind: 'git-action',
    holderId,
  })
  const locked = await h.app.inject({
    method: 'POST',
    url: `${BASE}/studio/projects/${PROJECT_ID}/worktrees`,
    headers: { 'idempotency-key': idempotencyKey() },
    payload: { name: 'blocked', branch: 'feature/blocked' },
  })
  assert.equal(locked.statusCode, 409, locked.body)
  assert.equal(locked.json().error.code, 'WRITER_LOCK_CONFLICT')
  locks.release(PROJECT_ID, holderId)

  // Legacy run writer lock also blocks creation.
  h.db.prepare('UPDATE projects SET writer_lock = ? WHERE id = ?').run('RUN-LEGACY', PROJECT_ID)
  const writerLocked = await h.app.inject({
    method: 'POST',
    url: `${BASE}/studio/projects/${PROJECT_ID}/worktrees`,
    headers: { 'idempotency-key': idempotencyKey() },
    payload: { name: 'blocked2', branch: 'feature/blocked2' },
  })
  assert.equal(writerLocked.statusCode, 409, writerLocked.body)
  assert.equal(writerLocked.json().error.code, 'WRITER_LOCK_CONFLICT')
  h.db.prepare('UPDATE projects SET writer_lock = NULL WHERE id = ?').run(PROJECT_ID)

  // A symlink at the project segment inside worktree_root must not escape.
  const projectSegment = path.join(h.worktreeRoot, PROJECT_CODE)
  if (fs.existsSync(projectSegment)) fs.rmSync(projectSegment, { recursive: true, force: true })
  fs.symlinkSync(h.outsideRoot, projectSegment, process.platform === 'win32' ? 'junction' : 'dir')
  const escaped = await h.app.inject({
    method: 'POST',
    url: `${BASE}/studio/projects/${PROJECT_ID}/worktrees`,
    headers: { 'idempotency-key': idempotencyKey() },
    payload: { name: 'escape', branch: 'feature/escape' },
  })
  assert.equal(escaped.statusCode, 403, escaped.body)
  assert.equal(escaped.json().error.code, 'PATH_NOT_ALLOWED')
  assert.equal(fs.existsSync(path.join(h.outsideRoot, 'escape')), false)
  fs.unlinkSync(projectSegment)
})

test('deletes only clean controlled linked worktrees and protects main, dirty and active worktrees', async (t) => {
  const h = await createHarness(t)
  const mainHead = git(h.repo, ['rev-parse', 'HEAD'])

  const clean = await createWorktree(h.app, { name: 'clean-one', branch: 'feature/clean' })

  const noKey = await h.app.inject({
    method: 'DELETE',
    url: `${BASE}/studio/projects/${PROJECT_ID}/worktrees/${clean.id}`,
    payload: { expectedHead: clean.head, confirm: true },
  })
  assert.equal(noKey.statusCode, 400, noKey.body)

  const agent = await h.app.inject({
    method: 'DELETE',
    url: `${BASE}/studio/projects/${PROJECT_ID}/worktrees/${clean.id}`,
    headers: { 'idempotency-key': idempotencyKey('del'), 'x-test-role': 'agent' },
    payload: { expectedHead: clean.head, confirm: true },
  })
  assert.equal(agent.statusCode, 403, agent.body)

  const main = await deleteWorktree(h.app, 'main', { expectedHead: mainHead, confirm: true })
  assert.equal(main.statusCode, 409, main.body)
  assert.equal(main.json().error.code, 'INVALID_STATE_TRANSITION')
  assert.ok(fs.existsSync(h.repo))

  const missing = await deleteWorktree(h.app, 'wt-0000000000000000', {
    expectedHead: clean.head,
    confirm: true,
  })
  assert.equal(missing.statusCode, 404, missing.body)

  const unconfirmed = await deleteWorktree(h.app, clean.id, {
    expectedHead: clean.head,
    confirm: false,
  })
  assert.equal(unconfirmed.statusCode, 400, unconfirmed.body)
  assert.match(JSON.stringify(unconfirmed.json().error), /confirm/)

  const staleHead = await deleteWorktree(h.app, clean.id, {
    expectedHead: '0'.repeat(40),
    confirm: true,
  })
  assert.equal(staleHead.statusCode, 409, staleHead.body)
  assert.equal(staleHead.json().error.code, 'VERSION_CONFLICT')

  const outsidePath = path.join(h.outsideRoot, 'outside-delete')
  git(h.repo, ['worktree', 'add', '-b', 'feature/outside-del', outsidePath, 'main'])
  const listedOutside = await getWorktrees(h.app)
  const outsideItem = listedOutside.items.find((item) => item.branch === 'feature/outside-del')
  assert.ok(outsideItem)
  const outsideDelete = await deleteWorktree(h.app, outsideItem.id, {
    expectedHead: outsideItem.head,
    confirm: true,
  })
  assert.equal(outsideDelete.statusCode, 403, outsideDelete.body)
  assert.equal(outsideDelete.json().error.code, 'PATH_NOT_ALLOWED')
  assert.ok(fs.existsSync(outsidePath))

  // Dirty worktrees are refused unless force is explicitly provided.
  fs.writeFileSync(path.join(clean.path, 'dirty.txt'), 'dirty\n', 'utf8')
  const dirtyRefused = await deleteWorktree(h.app, clean.id, {
    expectedHead: clean.head,
    confirm: true,
  })
  assert.equal(dirtyRefused.statusCode, 409, dirtyRefused.body)
  assert.equal(dirtyRefused.json().error.code, 'INVALID_STATE_TRANSITION')
  assert.equal(dirtyRefused.json().error.details.requiresForce, true)
  assert.equal(dirtyRefused.json().error.details.risk, 'uncommitted_changes_lost')
  assert.ok(fs.existsSync(clean.path))

  const dirtyForced = await deleteWorktree(h.app, clean.id, {
    expectedHead: clean.head,
    confirm: true,
    force: true,
  })
  assert.equal(dirtyForced.statusCode, 200, dirtyForced.body)
  assert.equal(dirtyForced.json().data.removed, true)
  assert.equal(dirtyForced.json().data.branchRetained, true)
  assert.equal(fs.existsSync(clean.path), false)
  assert.equal(
    gitStatus(h.repo, ['show-ref', '--verify', '--quiet', 'refs/heads/feature/clean']),
    0,
    'branch must be retained after worktree deletion',
  )

  // Clean linked worktree deletes without force; branch stays.
  const cleanTwo = await createWorktree(h.app, { name: 'clean-two', branch: 'feature/clean-two' })
  const deleted = await deleteWorktree(h.app, cleanTwo.id, {
    expectedHead: cleanTwo.head,
    confirm: true,
  })
  assert.equal(deleted.statusCode, 200, deleted.body)
  assert.equal(fs.existsSync(cleanTwo.path), false)
  assert.equal(gitStatus(h.repo, ['show-ref', '--verify', '--quiet', 'refs/heads/feature/clean-two']), 0)

  // Active pending attempt on the worktree blocks deletion and marks it in use.
  const active = await createWorktree(h.app, { name: 'active-one', branch: 'feature/active' })
  const now = new Date().toISOString()
  h.db.prepare(
    `INSERT INTO missions(id, code, name, name_en, status, owner, updated_at, project_ids_json, created_at)
     VALUES ('MSN-WT', 'MSN-WT', 'Worktree Mission', 'Worktree Mission', 'active', 'local', ?, ?, ?)`,
  ).run(now, JSON.stringify([PROJECT_ID]), now)
  h.db.prepare(
    `INSERT INTO runs(
      id, mission_id, project_id, task_id, task, task_en, prompt, harness, state, phase, phase_en,
      branch, worktree, started_at, base_commit, created_at, updated_at,
      work_conversation_id, current_attempt_id, step_id
    ) VALUES ('RUN-WT', 'MSN-WT', ?, 'TSK-WT', 'Task', 'Task', 'Prompt', 'PI', 'running', 'Executing', 'Executing',
      'feature/active', ?, ?, ?, ?, ?, ?, NULL, NULL)`,
  ).run(PROJECT_ID, active.path, now, active.head, now, now, CONVERSATION_ID)
  h.db.prepare(
    `INSERT INTO run_attempts(
      id, run_id, attempt_no, work_conversation_id, member_id, project_id, binding_id, harness,
      protocol, engine_version, config_snapshot_json, worktree, base_commit, head_commit,
      outcome, recovery_state, recovery_review_state, recovery_revision, generation,
      started_at, ended_at, created_at, updated_at
    ) VALUES ('ATT-WT', 'RUN-WT', 1, ?, NULL, ?, NULL, 'PI', '', '', '{}', ?, ?, NULL,
      'pending', 'none', 'none', 0, 1, ?, NULL, ?, ?)`,
  ).run(CONVERSATION_ID, PROJECT_ID, active.path, active.head, now, now, now)

  const listedActive = await getWorktrees(h.app)
  const activeItem = listedActive.items.find((item) => item.id === active.id)
  assert.ok(activeItem)
  assert.equal(activeItem.inUse, true)
  assert.equal(activeItem.activeRuns, 1)
  assert.equal(activeItem.activeAttempts, 1)
  assert.equal(activeItem.canDelete, false)
  assert.match(activeItem.deleteBlockedReason ?? '', /活动/)

  const activeDelete = await deleteWorktree(h.app, active.id, {
    expectedHead: active.head,
    confirm: true,
  })
  assert.equal(activeDelete.statusCode, 409, activeDelete.body)
  assert.equal(activeDelete.json().error.code, 'RESOURCE_IN_USE')
  assert.equal(activeDelete.json().error.details.activeAttemptIds[0], 'ATT-WT')
  assert.ok(fs.existsSync(active.path))

  // Studio project lock blocks deletion of another clean worktree.
  const lockTarget = await createWorktree(h.app, { name: 'lock-one', branch: 'feature/lock' })
  const locks = new StudioLockService(h.db)
  locks.acquire({
    projectId: PROJECT_ID,
    conversationId: 'CNV-OTHER',
    holderKind: 'git-action',
    holderId: 'LOCK-HOLDER',
  })
  const lockedDelete = await deleteWorktree(h.app, lockTarget.id, {
    expectedHead: lockTarget.head,
    confirm: true,
  })
  assert.equal(lockedDelete.statusCode, 409, lockedDelete.body)
  assert.equal(lockedDelete.json().error.code, 'WRITER_LOCK_CONFLICT')
  assert.ok(fs.existsSync(lockTarget.path))
  locks.release(PROJECT_ID, 'LOCK-HOLDER')
})

test('terminal runtime starts inside a listed controlled linked worktree and preserves old main behavior', async (t) => {
  const h = await createHarness(t)
  const branch = 'feature/terminal-linked'
  const linked = await createWorktree(h.app, { name: 'term-linked', branch })

  const outsidePath = path.join(h.outsideRoot, 'terminal-outside')
  git(h.repo, ['worktree', 'add', '-b', 'feature/terminal-outside', outsidePath, 'main'])
  const listed = await getWorktrees(h.app)
  const outside = listed.items.find((item) => item.branch === 'feature/terminal-outside')
  assert.ok(outside)

  const createTerminal = async (worktreeId?: string) =>
    h.app.inject({
      method: 'POST',
      url: `${BASE}/studio/conversations/${CONVERSATION_ID}/terminals`,
      headers: { 'idempotency-key': idempotencyKey('term') },
      payload: {
        scope: {
          conversationId: CONVERSATION_ID,
          projectId: PROJECT_ID,
          ...(worktreeId ? { worktreeId } : {}),
        },
        shell: shellForPlatform(),
        cols: 100,
        rows: 30,
      },
    })

  const mainResponse = await createTerminal()
  assert.equal(mainResponse.statusCode, 201, mainResponse.body)
  const mainSnapshot = mainResponse.json().data as TerminalSnapshot
  assert.equal(mainSnapshot.worktreeId, null)
  assert.equal(mainSnapshot.cwd, fs.realpathSync.native(h.repo))
  await h.runtime.close(CONVERSATION_ID, mainSnapshot.terminalId)

  const linkedResponse = await createTerminal(linked.id)
  assert.equal(linkedResponse.statusCode, 201, linkedResponse.body)
  const linkedSnapshot = linkedResponse.json().data as TerminalSnapshot
  assert.equal(linkedSnapshot.projectId, PROJECT_ID)
  assert.equal(linkedSnapshot.worktreeId, linked.id)
  assert.equal(linkedSnapshot.cwd, fs.realpathSync.native(linked.path))
  assert.equal(linkedSnapshot.scope.worktreeId, linked.id)

  // Real shell workspace: ask git which branch it sees inside the linked worktree.
  const command = 'git rev-parse --abbrev-ref HEAD'
  await h.runtime.action(CONVERSATION_ID, linkedSnapshot.terminalId, {
    seq: 0,
    action: 'input',
    data: `${command}${enterKey(linkedSnapshot)}`,
  })
  await waitUntil(async () => {
    const current = h.runtime.get(CONVERSATION_ID, linkedSnapshot.terminalId, { after: 0 })
    return current.output.includes(branch)
  }, 12_000, 'linked worktree branch output')
  await h.runtime.close(CONVERSATION_ID, linkedSnapshot.terminalId)

  const outsideTerminal = await createTerminal(outside.id)
  assert.equal(outsideTerminal.statusCode, 403, outsideTerminal.body)
  assert.equal(outsideTerminal.json().error.code, 'PATH_NOT_ALLOWED')

  const mainAsLink = await createTerminal('main')
  assert.equal(mainAsLink.statusCode, 403, mainAsLink.body)
  assert.equal(mainAsLink.json().error.code, 'PATH_NOT_ALLOWED')

  const traversal = await createTerminal('../outside')
  assert.equal(traversal.statusCode, 403, traversal.body)
  assert.equal(traversal.json().error.code, 'PATH_NOT_ALLOWED')
})

test('starts worktree conversations with frozen location, replay and deletion guard', async (t) => {
  const root = makeTempDir('relay-worktree-conversation-')
  // A project can itself be registered from a linked checkout, with a .git file.
  const primary = createTempGitRepo(root, 'api-worktree-repo')
  const repo = path.join(root, 'registered worktree')
  git(primary, ['worktree', 'add', '-b', 'feature/registered', repo, 'HEAD'])
  const instance = await createTestApp(root)
  t.after(instance.close)
  const { app, services } = instance
  const projectResponse = await app.inject({
    method: 'POST',
    url: `${BASE}/projects`,
    payload: { code: 'WTA', name: 'Worktree API', path: repo, allowedHarnesses: ['PI'] },
  })
  assert.equal(projectResponse.statusCode, 201, projectResponse.body)
  const projectId = projectResponse.json().data.project.id as string
  const worktree = await createWorktree(app, {
    name: 'api-conv', branch: 'feature/api-conv',
  }, idempotencyKey(), projectId)
  const startUrl = `${BASE}/studio/projects/${projectId}/worktrees/${worktree.id}/conversations`
  const body = {
    expectedHead: worktree.head,
    expectedBranch: worktree.branch,
    initialPermission: 'full_access',
  }
  const stale = await app.inject({
    method: 'POST',
    url: startUrl,
    headers: { 'idempotency-key': idempotencyKey('start') },
    payload: { ...body, expectedHead: '0'.repeat(40) },
  })
  assert.equal(stale.statusCode, 409, stale.body)
  assert.equal(stale.json().error.code, 'VERSION_CONFLICT')
  const key = idempotencyKey('start')
  const started = await app.inject({ method: 'POST', url: startUrl, headers: { 'idempotency-key': key }, payload: body })
  assert.equal(started.statusCode, 201, started.body)
  const conversation = started.json().data.conversation as { id: string }
  const linked = services.db.prepare(
    'SELECT project_id, worktree_path, branch, base_commit FROM studio_conversation_worktrees WHERE conversation_id = ?',
  ).get(conversation.id) as { project_id: string; worktree_path: string; branch: string; base_commit: string }
  assert.deepEqual({ ...linked }, {
    project_id: projectId,
    worktree_path: worktree.path,
    branch: worktree.branch,
    base_commit: worktree.head,
  })
  const permission = services.db.prepare(
    'SELECT mode FROM studio_session_permissions WHERE cid = ?',
  ).get(conversation.id) as { mode: string }
  assert.equal(permission.mode, 'full_access')
  const frozen = await getWorktrees(app, conversation.id, projectId)
  assert.equal(frozen.conversationWorktreeId, worktree.id)
  assert.deepEqual(frozen.items.filter((entry) => entry.id === 'main').map((entry) => entry.path), [repo])
  const replay = await app.inject({ method: 'POST', url: startUrl, headers: { 'idempotency-key': key }, payload: body })
  assert.equal(replay.statusCode, 201, replay.body)
  assert.equal(replay.json().data.conversation.id, conversation.id)
  const listed = await getWorktrees(app, undefined, projectId)
  const item = listed.items.find((entry) => entry.id === worktree.id)
  assert.ok(item)
  assert.equal(item.linkedConversationId, conversation.id)
  assert.equal(item.canDelete, false)
  assert.match(item.deleteBlockedReason ?? '', /已关联会话/)
  const blocked = await deleteWorktree(app, worktree.id, { expectedHead: worktree.head, confirm: true }, idempotencyKey('del'), projectId)
  assert.equal(blocked.statusCode, 409, blocked.body)
  assert.equal(blocked.json().error.code, 'RESOURCE_IN_USE')
  assert.ok(fs.existsSync(worktree.path))

  const branchResponse = await app.inject({
    method: 'POST',
    url: `${BASE}/studio/conversations/${conversation.id}/branch`,
    headers: { 'idempotency-key': idempotencyKey('branch') },
    payload: {},
  })
  assert.equal(branchResponse.statusCode, 201, branchResponse.body)
  const branchConversation = branchResponse.json().data.conversation as { id: string }
  assert.notEqual(branchConversation.id, conversation.id)
  const branchLinked = services.db.prepare(
    'SELECT project_id, worktree_path, branch, base_commit FROM studio_conversation_worktrees WHERE conversation_id = ?',
  ).get(branchConversation.id) as { project_id: string; worktree_path: string; branch: string; base_commit: string }
  assert.deepEqual({ ...branchLinked }, {
    project_id: projectId,
    worktree_path: worktree.path,
    branch: worktree.branch,
    base_commit: worktree.head,
  })
  const sharedUsage = await getWorktrees(app, branchConversation.id, projectId)
  assert.equal(sharedUsage.conversationWorktreeId, worktree.id)
  const sharedItem = sharedUsage.items.find((entry) => entry.id === worktree.id)
  assert.ok(sharedItem)
  assert.deepEqual(
    [...sharedItem.conversationIds].sort(),
    [branchConversation.id, conversation.id].sort(),
  )
  assert.equal(sharedItem.canStartConversation, false)
  assert.equal(sharedUsage.items.filter((entry) => !entry.isMain).length, 1)
  const secondStart = await app.inject({
    method: 'POST',
    url: startUrl,
    headers: { 'idempotency-key': idempotencyKey('start-again') },
    payload: body,
  })
  assert.equal(secondStart.statusCode, 409, secondStart.body)
  assert.equal(secondStart.json().error.code, 'RESOURCE_IN_USE')

  const markerName = 'linked-worktree-marker.txt'
  const mainHead = git(repo, ['rev-parse', 'HEAD'])
  fs.writeFileSync(path.join(worktree.path, markerName), 'fixture-only marker\n', 'utf8')
  git(worktree.path, ['add', markerName])
  git(worktree.path, ['commit', '-m', 'test: local fixture-only marker'])
  const markerHead = git(worktree.path, ['rev-parse', 'HEAD'])
  assert.notEqual(markerHead, mainHead)
  const next = await createWorktree(app, {
    name: 'next-step', branch: 'feature/next-step', conversationId: conversation.id,
  }, idempotencyKey(), projectId)
  assert.equal(next.head, markerHead, 'a blank base resolves HEAD in the conversation checkout')

  const projectionResponse = await app.inject({
    method: 'GET',
    url: `${BASE}/conversations/${branchConversation.id}`,
  })
  assert.equal(projectionResponse.statusCode, 200, projectionResponse.body)
  const projection = projectionResponse.json().data as {
    conversation: { revision: number }
    items: Array<{ seq: number }>
  }
  const throughSeq = Math.max(...projection.items.map((entry) => Number(entry.seq)))
  assert.ok(throughSeq > 0)
  const forkResponse = await app.inject({
    method: 'POST',
    url: `${BASE}/studio/conversations/${branchConversation.id}/forks`,
    headers: { 'idempotency-key': idempotencyKey('fork') },
    payload: {
      expectedConversationRevision: projection.conversation.revision,
      throughSeq,
    },
  })
  assert.equal(forkResponse.statusCode, 201, forkResponse.body)
  const forkData = forkResponse.json().data as {
    conversation: { id: string }
    worktrees: Array<{
      projectId: string
      worktreePath: string
      baseCommit: string
      headCommit: string
    }>
  }
  assert.notEqual(forkData.conversation.id, branchConversation.id)
  const forkWorktree = forkData.worktrees.find((entry) => entry.projectId === projectId)
  assert.ok(forkWorktree)
  const forkPath = fs.realpathSync.native(forkWorktree.worktreePath)
  assert.notEqual(forkPath, fs.realpathSync.native(worktree.path))
  assert.notEqual(forkPath, fs.realpathSync.native(repo))
  assert.equal(forkWorktree.baseCommit, markerHead)
  assert.equal(forkWorktree.headCommit, markerHead)
  assert.equal(git(forkWorktree.worktreePath, ['rev-parse', 'HEAD']), markerHead)
  assert.equal(git(repo, ['rev-parse', 'HEAD']), mainHead)
  assert.equal(fs.existsSync(path.join(forkWorktree.worktreePath, markerName)), true)
})
