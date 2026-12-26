import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import Fastify, { type FastifyInstance } from 'fastify'
import { RelayDatabase } from '../src/db.js'
import { ApiError, sendError } from '../src/errors.js'
import type { RelayServices } from '../src/routes/types.js'
import { registerStudioTerminalRoutes } from '../src/studio/terminal-routes.js'
import type {
  StudioTerminalRuntime,
  TerminalRuntimeOptions,
  TerminalSnapshot,
} from '../src/studio/terminal-runtime.js'
import { makeTempDir } from './helper.js'

interface Harness {
  app: FastifyInstance
  db: RelayDatabase
  runtime: StudioTerminalRuntime
  root: string
  projectDir: string
  projectId: string
  worktreeRoot: string
  worktreeDir: string
  outsideDir: string
  conversationId: string
  otherConversationId: string
  events: Array<{ type: string; payload: unknown }>
  close: () => Promise<void>
}

const BASE = '/api/v1'

function idempotencyKey(prefix = 'term'): string {
  return `${prefix}-${Math.random().toString(36).slice(2, 12)}`
}

function shellForPlatform(): 'cmd' | 'bash' {
  return process.platform === 'win32' ? 'cmd' : 'bash'
}

function longRunningCommand(): string {
  return process.platform === 'win32' ? 'ping -n 30 127.0.0.1 >nul' : 'sleep 30'
}

function noiseCommand(): string {
  if (process.platform === 'win32') {
    return 'for /L %i in (1,1,90) do @echo AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
  }
  return 'i=0; while [ $i -lt 90 ]; do echo AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA; i=$((i+1)); done'
}

/** Enter key for the active backend: real PTYs expect CR, pipes use LF. */
function enterKey(snapshot: TerminalSnapshot): string {
  return snapshot.pty ? '\r' : '\n'
}

/** Print a marker without letting the shell echo of the command contain it verbatim. */
function printMarkerCommand(marker: string): string {
  const split = Math.max(1, Math.floor(marker.length / 2))
  return `node -e "console.log('${marker.slice(0, split)}'+'${marker.slice(split)}')"`
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 8000,
  label = 'condition',
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await delay(40)
  }
  assert.fail(`Timed out waiting for ${label}`)
}

async function createHarness(
  t: TestContext,
  options: TerminalRuntimeOptions = {},
): Promise<Harness> {
  const root = makeTempDir('relay-term-')
  const projectDir = path.join(root, 'project')
  const projectSub = path.join(projectDir, 'sub')
  const worktreeRoot = path.join(root, 'worktrees')
  const worktreeDir = path.join(worktreeRoot, 'wt-1')
  const outsideDir = path.join(root, 'outside')
  for (const dir of [projectSub, worktreeDir, outsideDir]) fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(projectDir, 'README.md'), '# terminal test\n', 'utf8')

  const db = new RelayDatabase(':memory:')
  const now = new Date().toISOString()
  const insertProject = db.prepare(
    `INSERT INTO projects(
      id, code, name, name_en, path, branch, writer_lock, allowed_harnesses_json,
      worktree_root, auto_cross_review, policy, policy_en, last_commit, last_activity, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, 'main', NULL, '["PI"]', ?, 0, '', '', '', '', ?, ?)`,
  )
  insertProject.run(
    'PRJ-A', 'ALP', 'Alpha', 'Alpha',
    fs.realpathSync.native(projectDir),
    fs.realpathSync.native(worktreeRoot),
    now, now,
  )
  insertProject.run(
    'PRJ-B', 'BET', 'Beta', 'Beta',
    fs.realpathSync.native(outsideDir),
    path.join(root, 'beta-worktrees'),
    now, now,
  )
  const insertConversation = db.prepare(
    `INSERT INTO work_conversations(
      id, code, title, title_en, space_id, primary_project_id, kind, state, revision,
      active_mission_id, created_at, updated_at, archived_at, canceled_at
    ) VALUES (?, ?, ?, ?, NULL, ?, 'solo', 'active', 0, NULL, ?, ?, NULL, NULL)`,
  )
  insertConversation.run('CNV-TERM-A', 'CNV-TERM-A', 'Terminal A', 'Terminal A', 'PRJ-A', now, now)
  insertConversation.run('CNV-TERM-B', 'CNV-TERM-B', 'Terminal B', 'Terminal B', 'PRJ-B', now, now)
  const insertStudioConversation = db.prepare(
    'INSERT INTO studio_conversations(cid, protocol, created_at, upgraded_at) VALUES (?, 1, ?, NULL)',
  )
  insertStudioConversation.run('CNV-TERM-A', now)
  insertStudioConversation.run('CNV-TERM-B', now)
  const insertMember = db.prepare(
    `INSERT INTO work_conversation_members(
      id, work_conversation_id, project_id, custom_agent_id, display_name, role_label, state, created_at, updated_at
    ) VALUES (?, ?, ?, NULL, ?, '', 'active', ?, ?)`,
  )
  insertMember.run('MEM-A', 'CNV-TERM-A', 'PRJ-A', 'Alpha', now, now)
  insertMember.run('MEM-B', 'CNV-TERM-B', 'PRJ-B', 'Beta', now, now)

  const events: Array<{ type: string; payload: unknown }> = []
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
  const services = {
    db,
    events: {
      emit: (type: string, payload: unknown) => {
        events.push({ type, payload })
        return { type, payload }
      },
    },
  } as unknown as RelayServices
  const runtime = registerStudioTerminalRoutes(app, services, BASE, options)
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
    projectDir: fs.realpathSync.native(projectDir),
    projectId: 'PRJ-A',
    worktreeRoot: fs.realpathSync.native(worktreeRoot),
    worktreeDir: fs.realpathSync.native(worktreeDir),
    outsideDir: fs.realpathSync.native(outsideDir),
    conversationId: 'CNV-TERM-A',
    otherConversationId: 'CNV-TERM-B',
    events,
    close,
  }
}

async function postJson(app: FastifyInstance, url: string, payload: unknown) {
  return app.inject({
    method: 'POST',
    url,
    headers: { 'idempotency-key': idempotencyKey() },
    payload: payload as Record<string, unknown>,
  })
}

async function readTerminal(
  app: FastifyInstance,
  conversationId: string,
  terminalId: string,
  after = 0,
): Promise<TerminalSnapshot> {
  const response = await app.inject({
    method: 'GET',
    url: `${BASE}/studio/conversations/${conversationId}/terminals/${terminalId}?after=${after}`,
  })
  assert.equal(response.statusCode, 200, response.body)
  const body = response.json()
  assert.equal(body.ok, true, response.body)
  return body.data as TerminalSnapshot
}

async function collectUntil(
  app: FastifyInstance,
  conversationId: string,
  terminalId: string,
  predicate: (accumulated: string, snapshot: TerminalSnapshot) => boolean,
  timeoutMs = 10_000,
): Promise<{ snapshot: TerminalSnapshot; output: string; cursor: number }> {
  let cursor = 0
  let output = ''
  let latest: TerminalSnapshot | null = null
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const snapshot = await readTerminal(app, conversationId, terminalId, cursor)
    latest = snapshot
    if (snapshot.output) output += snapshot.output
    cursor = snapshot.nextCursor
    if (predicate(output, snapshot)) return { snapshot, output, cursor }
    await delay(40)
  }
  assert.fail(
    `Timed out waiting for terminal output; latest state=${latest?.state} exit=${latest?.exitReason} output=${JSON.stringify(output.slice(-400))}`,
  )
}

test('real terminal: create, streaming stdin, cursor, resize, stale seq and close', async t => {
  const harness = await createHarness(t)
  const { app, conversationId, projectId } = harness
  const base = `${BASE}/studio/conversations/${conversationId}/terminals`
  const shell = shellForPlatform()

  const created = await postJson(app, base, {
    scope: { conversationId, projectId },
    shell,
    cols: 100,
    rows: 30,
  })
  assert.equal(created.statusCode, 201, created.body)
  const initial = created.json().data as TerminalSnapshot
  assert.match(initial.terminalId, /^TRM-/)
  assert.equal(initial.state, 'running')
  assert.equal(initial.seq, 0)
  assert.equal(initial.cwd, harness.projectDir)
  assert.equal(initial.cwdRelative, '')
  assert.equal(initial.capabilities.streaming, true)
  assert.equal(initial.capabilities.stdin, true)
  assert.equal(initial.capabilities.pty, initial.pty)
  if (initial.pty) {
    assert.equal(initial.capabilities.resize.supported, true)
    assert.deepEqual(initial.capabilities.resize.signals, ['SIGWINCH'])
  } else {
    assert.equal(initial.capabilities.resize.supported, false)
    assert.deepEqual(initial.capabilities.resize.signals, [])
    assert.ok(initial.capabilities.interrupt.signals.length > 0)
  }

  const inputOne = await postJson(app, `${base}/${initial.terminalId}/actions`, {
    seq: initial.seq,
    action: 'input',
    data: printMarkerCommand('RELAY_TERMINAL_READY') + enterKey(initial),
  })
  assert.equal(inputOne.statusCode, 200, inputOne.body)
  const afterInput = inputOne.json().data
  assert.equal(afterInput.applied, true)
  assert.equal(afterInput.seq, 1)
  assert.equal(afterInput.state, 'running')

  const ready = await collectUntil(app, conversationId, initial.terminalId, (output) =>
    output.includes('RELAY_TERMINAL_READY'),
  )
  assert.ok(ready.snapshot.nextCursor >= 1)
  assert.ok(ready.snapshot.chunks.length >= 1)
  const seqs = ready.snapshot.chunks.map((chunk) => chunk.seq)
  for (let index = 1; index < seqs.length; index += 1) {
    assert.ok(seqs[index]! > seqs[index - 1]!)
  }
  assert.equal(ready.snapshot.seq, 1)

  // Polling from the returned cursor must be empty/idempotent until new output arrives.
  const drained = await readTerminal(app, conversationId, initial.terminalId, ready.cursor)
  assert.equal(drained.output, '')
  assert.equal(drained.nextCursor, ready.cursor)
  assert.equal(drained.truncated, false)

  // Re-reading from 0 returns the bounded history again.
  const replay = await readTerminal(app, conversationId, initial.terminalId, 0)
  assert.ok(replay.output.includes('RELAY_TERMINAL_READY'))

  // Stale action sequence is rejected before applying input.
  const stale = await postJson(app, `${base}/${initial.terminalId}/actions`, {
    seq: 0,
    action: 'input',
    data: 'echo STALE_SHOULD_NOT_RUN\n',
  })
  assert.equal(stale.statusCode, 409, stale.body)
  assert.equal(stale.json().error.code, 'VERSION_CONFLICT')
  assert.equal(stale.json().error.details.currentSeq, 1)

  // Resize either passes through (PTY) or explicitly reports unsupported signals.
  const resized = await postJson(app, `${base}/${initial.terminalId}/actions`, {
    seq: 1,
    action: 'resize',
    cols: 120,
    rows: 40,
  })
  assert.equal(resized.statusCode, 200, resized.body)
  const resizeData = resized.json().data
  assert.equal(resizeData.seq, 2)
  assert.equal(resizeData.cols, 120)
  assert.equal(resizeData.rows, 40)
  assert.equal(resizeData.resize.supported, initial.pty)
  assert.equal(resizeData.resize.applied, initial.pty)
  assert.deepEqual(resizeData.resize.signals, initial.pty ? ['SIGWINCH'] : [])
  const afterResize = await readTerminal(app, conversationId, initial.terminalId, 0)
  assert.equal(afterResize.cols, 120)
  assert.equal(afterResize.rows, 40)

  // Close via action terminates the process and preserves bounded output.
  const closed = await postJson(app, `${base}/${initial.terminalId}/actions`, {
    seq: 2,
    action: 'close',
  })
  assert.equal(closed.statusCode, 200, closed.body)
  assert.equal(closed.json().data.state, 'closed')
  assert.equal(closed.json().data.applied, true)
  assert.equal(closed.json().data.seq, 3)

  const afterClose = await readTerminal(app, conversationId, initial.terminalId, 0)
  assert.equal(afterClose.state, 'closed')
  assert.equal(afterClose.exitReason, 'closed')
  assert.ok(afterClose.output.includes('RELAY_TERMINAL_READY'))
  assert.equal(afterClose.pid, initial.pid)

  const inputAfterClose = await postJson(app, `${base}/${initial.terminalId}/actions`, {
    seq: 3,
    action: 'input',
    data: 'echo NOPE\n',
  })
  assert.equal(inputAfterClose.statusCode, 422, inputAfterClose.body)
  assert.equal(inputAfterClose.json().error.code, 'INVALID_STATE_TRANSITION')

  // DELETE is idempotent and reports a closed terminal.
  const deleted = await app.inject({
    method: 'DELETE',
    url: `${base}/${initial.terminalId}`,
    headers: { 'idempotency-key': idempotencyKey() },
  })
  assert.equal(deleted.statusCode, 200, deleted.body)
  assert.equal(deleted.json().data.state, 'closed')
  assert.equal(deleted.json().data.applied, false)

  const toolEvents = harness.events.filter(
    (event) => event.type === 'studio.tool.updated' && String((event.payload as any).toolId).startsWith('TRM-'),
  )
  assert.ok(toolEvents.length >= 1)
})

test('stdin exit returns real exit status and keeps history; missing fields validate', async t => {
  const harness = await createHarness(t)
  const { app, conversationId, projectId } = harness
  const base = `${BASE}/studio/conversations/${conversationId}/terminals`
  const shell = shellForPlatform()

  const created = await postJson(app, base, {
    scope: { conversationId, projectId },
    shell,
  })
  assert.equal(created.statusCode, 201, created.body)
  const snapshot = created.json().data as TerminalSnapshot

  const missingData = await postJson(app, `${base}/${snapshot.terminalId}/actions`, {
    seq: snapshot.seq,
    action: 'input',
  })
  assert.equal(missingData.statusCode, 400, missingData.body)

  const resizedEmpty = await postJson(app, `${base}/${snapshot.terminalId}/actions`, {
    seq: snapshot.seq,
    action: 'resize',
  })
  assert.equal(resizedEmpty.statusCode, 400, resizedEmpty.body)

  const streamed = await postJson(app, `${base}/${snapshot.terminalId}/actions`, {
    seq: snapshot.seq,
    action: 'input',
    data: printMarkerCommand('LINE_ONE_FROM_REAL_SHELL') + enterKey(snapshot),
  })
  assert.equal(streamed.statusCode, 200, streamed.body)
  const first = await collectUntil(app, conversationId, snapshot.terminalId, (output) =>
    output.includes('LINE_ONE_FROM_REAL_SHELL'),
  )

  const exitAction = await postJson(app, `${base}/${snapshot.terminalId}/actions`, {
    seq: first.snapshot.seq,
    action: 'input',
    data: `exit${enterKey(snapshot)}`,
  })
  assert.equal(exitAction.statusCode, 200, exitAction.body)
  let exited: TerminalSnapshot | null = null
  await waitUntil(async () => {
    const latest = await readTerminal(app, conversationId, snapshot.terminalId, first.cursor)
    exited = latest
    return latest.state === 'exited' || latest.state === 'closed'
  }, 8000, 'shell exit')
  assert.ok(exited)
  assert.equal(exited.state, 'exited')
  assert.equal(exited.exitCode, 0)
  assert.equal(exited.exitReason, 'process_exit')

  const history = await readTerminal(app, conversationId, snapshot.terminalId, 0)
  assert.ok(history.output.includes('LINE_ONE_FROM_REAL_SHELL'))
  const drained = await readTerminal(app, conversationId, snapshot.terminalId, exited.nextCursor)
  assert.equal(drained.output, '')

  const deleted = await app.inject({
    method: 'DELETE',
    url: `${base}/${snapshot.terminalId}`,
    headers: { 'idempotency-key': idempotencyKey() },
  })
  assert.equal(deleted.statusCode, 200, deleted.body)
  assert.equal(deleted.json().data.state, 'closed')
  assert.equal(deleted.json().data.applied, true)
})

test('interrupt explicitly signals or kills the process tree', async t => {
  const harness = await createHarness(t)
  const { app, conversationId, projectId } = harness
  const base = `${BASE}/studio/conversations/${conversationId}/terminals`
  const created = await postJson(app, base, {
    scope: { conversationId, projectId },
    shell: shellForPlatform(),
  })
  assert.equal(created.statusCode, 201, created.body)
  const snapshot = created.json().data as TerminalSnapshot

  const started = await postJson(app, `${base}/${snapshot.terminalId}/actions`, {
    seq: snapshot.seq,
    action: 'input',
    data: `${longRunningCommand()}${enterKey(snapshot)}`,
  })
  assert.equal(started.statusCode, 200, started.body)
  await delay(350)

  const interrupted = await postJson(app, `${base}/${snapshot.terminalId}/actions`, {
    seq: started.json().data.seq,
    action: 'interrupt',
  })
  assert.equal(interrupted.statusCode, 200, interrupted.body)
  const result = interrupted.json().data
  assert.equal(result.applied, true)
  assert.equal(result.interrupt.mode, snapshot.pty ? 'ctrl-c' : 'process-tree-signal')
  assert.ok(result.interrupt.signals.length > 0)
  if (snapshot.pty) {
    assert.equal(result.interrupt.mode, 'ctrl-c')
    assert.equal(result.state, 'running')
    // Ctrl+C must cancel the long-running command while keeping the shell alive.
    const recovered = await postJson(app, `${base}/${snapshot.terminalId}/actions`, {
      seq: result.seq,
      action: 'input',
      data: printMarkerCommand('AFTER_PTY_CTRL_C') + enterKey(snapshot),
    })
    assert.equal(recovered.statusCode, 200, recovered.body)
    await collectUntil(app, conversationId, snapshot.terminalId, (output) =>
      output.includes('AFTER_PTY_CTRL_C') && output.includes('^C'),
    )
    await postJson(app, `${base}/${snapshot.terminalId}/actions`, {
      seq: recovered.json().data.seq,
      action: 'close',
    })
  } else {
    assert.equal(result.state, 'exited')
    assert.equal(result.exitReason, 'interrupted')
  }

  if (snapshot.pid) {
    await waitUntil(() => !isAlive(snapshot.pid!), 5000, 'interrupt cleanup')
  }
  const final = await readTerminal(app, conversationId, snapshot.terminalId, 0)
  assert.equal(final.state, snapshot.pty ? 'closed' : 'exited')
})

test('output ring buffer stays bounded and reports cursor truncation', async t => {
  const harness = await createHarness(t, { maxOutputBytes: 1024, maxChunks: 20 })
  const { app, conversationId, projectId } = harness
  const base = `${BASE}/studio/conversations/${conversationId}/terminals`
  const created = await postJson(app, base, {
    scope: { conversationId, projectId },
    shell: shellForPlatform(),
  })
  assert.equal(created.statusCode, 201, created.body)
  const snapshot = created.json().data as TerminalSnapshot

  const started = await postJson(app, `${base}/${snapshot.terminalId}/actions`, {
    seq: snapshot.seq,
    action: 'input',
    data: `${noiseCommand()}${enterKey(snapshot)}`,
  })
  assert.equal(started.statusCode, 200, started.body)

  let latest: TerminalSnapshot | null = null
  await waitUntil(async () => {
    latest = await readTerminal(app, conversationId, snapshot.terminalId, 0)
    return latest.cumulativeOutputBytes > 2048 || latest.state === 'exited'
  }, 10_000, 'bounded output production')

  assert.ok(latest)
  assert.ok(latest.cumulativeOutputBytes > 1024)
  assert.ok(latest.bufferBytes <= 1024, `bufferBytes=${latest.bufferBytes}`)
  assert.ok(Buffer.byteLength(latest.output, 'utf8') <= 1024)
  assert.ok(latest.droppedBefore >= 1)
  assert.equal(latest.truncated, true)
  assert.ok(latest.earliestSeq !== null && latest.earliestSeq > 1)
  assert.ok(latest.nextCursor >= latest.earliestSeq)
  assert.ok(latest.chunks.length <= 20)

  // Asking from the retained beginning is no longer truncated.
  const retainedFrom = latest.droppedBefore
  const retained = await readTerminal(app, conversationId, snapshot.terminalId, retainedFrom)
  assert.equal(retained.truncated, false)
  assert.ok(retained.output.length > 0)
  assert.ok(retained.nextCursor >= latest.nextCursor)
})

test('scope, cwd, worktree and host binding reject escapes and foreign projects', async t => {
  const harness = await createHarness(t)
  const { app, db, conversationId, otherConversationId, projectId, projectDir, worktreeDir, outsideDir } = harness
  const base = `${BASE}/studio/conversations/${conversationId}/terminals`

  const foreignProject = await postJson(app, base, {
    scope: { conversationId, projectId: 'PRJ-B' },
    shell: shellForPlatform(),
  })
  assert.equal(foreignProject.statusCode, 422, foreignProject.body)
  assert.equal(foreignProject.json().error.code, 'TARGET_SCOPE_MISMATCH')

  const mismatchedScope = await postJson(app, base, {
    scope: { conversationId: otherConversationId, projectId },
    shell: shellForPlatform(),
  })
  assert.equal(mismatchedScope.statusCode, 400, mismatchedScope.body)

  for (const cwd of ['..', '../outside', outsideDir, 'sub/../..', 'C:\\Windows']) {
    const escaped = await postJson(app, base, {
      scope: { conversationId, projectId },
      shell: shellForPlatform(),
      cwd,
    })
    assert.ok([400, 403].includes(escaped.statusCode), `cwd=${cwd} -> ${escaped.statusCode} ${escaped.body}`)
    assert.ok(['PATH_NOT_ALLOWED', 'VALIDATION_ERROR'].includes(escaped.json().error.code))
  }

  const fakeWorktree = await postJson(app, base, {
    scope: { conversationId, projectId, worktreeId: 'WT-NOPE' },
    shell: shellForPlatform(),
  })
  assert.equal(fakeWorktree.statusCode, 403, fakeWorktree.body)
  assert.equal(fakeWorktree.json().error.code, 'PATH_NOT_ALLOWED')

  // A controlled worktree owned by this conversation/project is accepted.
  const now = new Date().toISOString()
  db.prepare(
    `INSERT INTO harness_bindings(
      id, work_conversation_id, member_id, project_id, harness, native_session_id, protocol,
      engine_version, config_snapshot_json, last_attempt_id, worktree_path, branch, base_commit,
      head_commit, state, created_at, last_used_at
    ) VALUES ('BIND-WT-1', ?, 'MEM-A', ?, 'PI', NULL, '', '', '{}', NULL, ?, 'main', '', '', 'active', ?, ?)`,
  ).run(conversationId, projectId, worktreeDir, now, now)
  const worktreeCreate = await postJson(app, base, {
    scope: { conversationId, projectId, worktreeId: 'BIND-WT-1' },
    shell: shellForPlatform(),
  })
  assert.equal(worktreeCreate.statusCode, 201, worktreeCreate.body)
  const worktreeSnapshot = worktreeCreate.json().data as TerminalSnapshot
  assert.equal(worktreeSnapshot.worktreeId, 'BIND-WT-1')
  assert.equal(worktreeSnapshot.cwd, worktreeDir)
  await postJson(app, `${base}/${worktreeSnapshot.terminalId}/actions`, {
    seq: worktreeSnapshot.seq,
    action: 'close',
  })

  // The same binding id cannot be reused for a path outside worktree_root.
  db.prepare(
    `INSERT INTO harness_bindings(
      id, work_conversation_id, member_id, project_id, harness, native_session_id, protocol,
      engine_version, config_snapshot_json, last_attempt_id, worktree_path, branch, base_commit,
      head_commit, state, created_at, last_used_at
    ) VALUES ('BIND-WT-OUT', ?, 'MEM-A-OUT', ?, 'PI', NULL, '', '', '{}', NULL, ?, 'main', '', '', 'active', ?, ?)`,
  ).run(conversationId, projectId, outsideDir, now, now)
  const escapedWorktree = await postJson(app, base, {
    scope: { conversationId, projectId, worktreeId: 'BIND-WT-OUT' },
    shell: shellForPlatform(),
  })
  assert.equal(escapedWorktree.statusCode, 403, escapedWorktree.body)
  assert.equal(escapedWorktree.json().error.code, 'PATH_NOT_ALLOWED')

  // Relative subdirectory cwd is allowed and stays inside the project root.
  const subCreate = await postJson(app, base, {
    scope: { conversationId, projectId },
    shell: shellForPlatform(),
    cwd: 'sub',
  })
  assert.equal(subCreate.statusCode, 201, subCreate.body)
  const subSnapshot = subCreate.json().data as TerminalSnapshot
  assert.equal(subSnapshot.cwd, path.join(projectDir, 'sub'))
  assert.equal(subSnapshot.cwdRelative, 'sub')
  await postJson(app, `${base}/${subSnapshot.terminalId}/actions`, {
    seq: subSnapshot.seq,
    action: 'close',
  })

  // Symlink escape is rejected when the platform allows creating one.
  try {
    const linkPath = path.join(projectDir, 'escape-link')
    fs.symlinkSync(outsideDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
    const symlinkCreate = await postJson(app, base, {
      scope: { conversationId, projectId },
      shell: shellForPlatform(),
      cwd: 'escape-link',
    })
    assert.equal(symlinkCreate.statusCode, 403, symlinkCreate.body)
    assert.equal(symlinkCreate.json().error.code, 'PATH_NOT_ALLOWED')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM' && (error as NodeJS.ErrnoException).code !== 'EACCES') {
      throw error
    }
  }

  const unknownShell = await postJson(app, base, {
    scope: { conversationId, projectId },
    shell: 'definitely-not-a-shell',
  })
  assert.equal(unknownShell.statusCode, 400, unknownShell.body)
  if (process.platform === 'win32') {
    const posixOnWindows = await postJson(app, base, {
      scope: { conversationId, projectId },
      shell: 'bash',
    })
    assert.equal(posixOnWindows.statusCode, 422, posixOnWindows.body)
    assert.equal(posixOnWindows.json().error.code, 'CAPABILITY_UNSUPPORTED')
  } else {
    const cmdOnPosix = await postJson(app, base, {
      scope: { conversationId, projectId },
      shell: 'cmd',
    })
    assert.equal(cmdOnPosix.statusCode, 422, cmdOnPosix.body)
    assert.equal(cmdOnPosix.json().error.code, 'CAPABILITY_UNSUPPORTED')
  }

  const sshRefused = await postJson(app, base, {
    scope: { conversationId, projectId },
    shell: shellForPlatform(),
    hostId: 'HOST-REMOTE-1',
  })
  assert.equal(sshRefused.statusCode, 422, sshRefused.body)
  assert.equal(sshRefused.json().error.code, 'CAPABILITY_UNSUPPORTED')

  // Archived conversations cannot create terminals.
  db.prepare("UPDATE work_conversations SET state = 'archived' WHERE id = ?").run(conversationId)
  const archived = await postJson(app, base, {
    scope: { conversationId, projectId },
    shell: shellForPlatform(),
  })
  assert.equal(archived.statusCode, 409, archived.body)
  assert.equal(archived.json().error.code, 'CONVERSATION_READ_ONLY')
  db.prepare("UPDATE work_conversations SET state = 'active' WHERE id = ?").run(conversationId)

  // Other conversations cannot see or operate a terminal.
  const created = await postJson(app, base, {
    scope: { conversationId, projectId },
    shell: shellForPlatform(),
  })
  assert.equal(created.statusCode, 201, created.body)
  const tid = created.json().data.terminalId as string
  const otherBase = `${BASE}/studio/conversations/${otherConversationId}/terminals`
  const foreignRead = await app.inject({ method: 'GET', url: `${otherBase}/${tid}?after=0` })
  assert.equal(foreignRead.statusCode, 404, foreignRead.body)
  const foreignAction = await postJson(app, `${otherBase}/${tid}/actions`, {
    seq: 0,
    action: 'input',
    data: `echo NOPE${enterKey(created.json().data as TerminalSnapshot)}`,
  })
  assert.equal(foreignAction.statusCode, 404, foreignAction.body)
  const foreignDelete = await app.inject({ method: 'DELETE', url: `${otherBase}/${tid}` })
  assert.equal(foreignDelete.statusCode, 404, foreignDelete.body)
  await postJson(app, `${base}/${tid}/actions`, { seq: 0, action: 'close' })
})

test('idle and lifetime timeouts terminate the shell tree', async t => {
  const idleHarness = await createHarness(t, { idleTimeoutMs: 250, maxLifetimeMs: 10_000 })
  const idleBase = `${BASE}/studio/conversations/${idleHarness.conversationId}/terminals`
  const idleCreated = await postJson(idleHarness.app, idleBase, {
    scope: { conversationId: idleHarness.conversationId, projectId: idleHarness.projectId },
    shell: shellForPlatform(),
  })
  assert.equal(idleCreated.statusCode, 201, idleCreated.body)
  const idleSnapshot = idleCreated.json().data as TerminalSnapshot
  let idleFinal: TerminalSnapshot | null = null
  await waitUntil(async () => {
    idleFinal = await readTerminal(
      idleHarness.app,
      idleHarness.conversationId,
      idleSnapshot.terminalId,
      0,
    )
    return idleFinal.state === 'exited' || idleFinal.state === 'closed'
  }, 5000, 'idle timeout')
  assert.equal(idleFinal?.state, 'exited')
  assert.equal(idleFinal?.exitReason, 'idle_timeout')
  if (idleSnapshot.pid) await waitUntil(() => !isAlive(idleSnapshot.pid!), 5000, 'idle process cleanup')

  const lifeHarness = await createHarness(t, { idleTimeoutMs: 10_000, maxLifetimeMs: 250 })
  const lifeBase = `${BASE}/studio/conversations/${lifeHarness.conversationId}/terminals`
  const lifeCreated = await postJson(lifeHarness.app, lifeBase, {
    scope: { conversationId: lifeHarness.conversationId, projectId: lifeHarness.projectId },
    shell: shellForPlatform(),
  })
  assert.equal(lifeCreated.statusCode, 201, lifeCreated.body)
  const lifeSnapshot = lifeCreated.json().data as TerminalSnapshot
  let lifeFinal: TerminalSnapshot | null = null
  await waitUntil(async () => {
    lifeFinal = await readTerminal(
      lifeHarness.app,
      lifeHarness.conversationId,
      lifeSnapshot.terminalId,
      0,
    )
    return lifeFinal.state === 'exited' || lifeFinal.state === 'closed'
  }, 5000, 'lifetime timeout')
  assert.equal(lifeFinal?.state, 'exited')
  assert.equal(lifeFinal?.exitReason, 'max_lifetime')
  if (lifeSnapshot.pid) await waitUntil(() => !isAlive(lifeSnapshot.pid!), 5000, 'lifetime process cleanup')
})

test('close and server shutdown terminate child process trees', async t => {
  const harness = await createHarness(t)
  const { app, conversationId, projectId, projectDir } = harness
  const base = `${BASE}/studio/conversations/${conversationId}/terminals`
  const shell = process.platform === 'win32' ? 'powershell' : 'bash'
  const spawnChildCommand =
    process.platform === 'win32'
      ? `$p = Start-Process -FilePath node -ArgumentList @('-e','setInterval(()=>{},1000)') -PassThru -WindowStyle Hidden; Write-Output "CHILD_PID=$($p.Id)"`
      : `node -e 'setInterval(()=>{},1000)' & echo CHILD_PID=$!`

  const created = await postJson(app, base, {
    scope: { conversationId, projectId },
    shell,
    cwd: 'sub',
  })
  assert.equal(created.statusCode, 201, created.body)
  const snapshot = created.json().data as TerminalSnapshot
  assert.equal(snapshot.cwd, path.join(projectDir, 'sub'))
  assert.ok(snapshot.pid && snapshot.pid > 0)

  const started = await postJson(app, `${base}/${snapshot.terminalId}/actions`, {
    seq: snapshot.seq,
    action: 'input',
    data: `${spawnChildCommand}${enterKey(snapshot)}`,
  })
  assert.equal(started.statusCode, 200, started.body)
  const seen = await collectUntil(app, conversationId, snapshot.terminalId, (output) =>
    /CHILD_PID=(\d+)/.test(output),
  )
  const match = /CHILD_PID=(\d+)/.exec(seen.output)
  assert.ok(match)
  const childPid = Number(match[1])
  assert.ok(Number.isInteger(childPid) && childPid > 0)
  assert.equal(isAlive(childPid), true)
  assert.equal(isAlive(snapshot.pid!), true)

  const deleted = await app.inject({
    method: 'DELETE',
    url: `${base}/${snapshot.terminalId}`,
    headers: { 'idempotency-key': idempotencyKey() },
  })
  assert.equal(deleted.statusCode, 200, deleted.body)
  await waitUntil(() => !isAlive(snapshot.pid!) && !isAlive(childPid), 6000, 'process tree close')
  const closedSnapshot = await readTerminal(app, conversationId, snapshot.terminalId, 0)
  assert.equal(closedSnapshot.state, 'closed')
  assert.equal(closedSnapshot.exitReason, 'closed')
  assert.ok(closedSnapshot.output.includes('CHILD_PID='))

  // A second live terminal must be cleaned up by server close (onClose hook).
  const second = await postJson(app, base, {
    scope: { conversationId, projectId },
    shell,
  })
  assert.equal(second.statusCode, 201, second.body)
  const secondSnapshot = second.json().data as TerminalSnapshot
  assert.ok(secondSnapshot.pid && secondSnapshot.pid > 0)
  assert.equal(isAlive(secondSnapshot.pid!), true)
  await harness.close()
  await waitUntil(() => !isAlive(secondSnapshot.pid!), 6000, 'server shutdown cleanup')
})

test('real PTY: TTY state, ANSI colors, live resize and Ctrl+C without killing the shell', async t => {
  const harness = await createHarness(t)
  const { app, conversationId, projectId } = harness
  const base = `${BASE}/studio/conversations/${conversationId}/terminals`
  const created = await postJson(app, base, {
    scope: { conversationId, projectId },
    shell: shellForPlatform(),
    cols: 100,
    rows: 30,
  })
  assert.equal(created.statusCode, 201, created.body)
  const snapshot = created.json().data as TerminalSnapshot
  if (!snapshot.pty) {
    assert.ok(snapshot.capabilities.fallbackReason, 'pipe fallback must explain why node-pty is unavailable')
    t.skip(`node-pty unavailable on this host: ${snapshot.capabilities.fallbackReason}`)
    return
  }
  assert.equal(snapshot.backend, 'pty')
  assert.equal(snapshot.capabilities.fallbackReason, null)
  assert.equal(snapshot.capabilities.resize.mode, 'pty-resize')

  const ttyInput = await postJson(app, `${base}/${snapshot.terminalId}/actions`, {
    seq: snapshot.seq,
    action: 'input',
    data:
      `node -e "console.log('TTY='+process.stdout.isTTY+' DIM='+process.stdout.columns+'x'+process.stdout.rows)"` +
      '\r',
  })
  assert.equal(ttyInput.statusCode, 200, ttyInput.body)
  const ttySeen = await collectUntil(app, conversationId, snapshot.terminalId, (output) =>
    output.includes('TTY=true DIM=100x30'),
  )
  assert.equal(ttySeen.snapshot.pty, true)

  const colorInput = await postJson(app, `${base}/${snapshot.terminalId}/actions`, {
    seq: ttyInput.json().data.seq,
    action: 'input',
    data: `node -e "console.log('\\x1b[32mPTY_'+'COLOR_OK\\x1b[0m')"\r`,
  })
  assert.equal(colorInput.statusCode, 200, colorInput.body)
  const colored = await collectUntil(app, conversationId, snapshot.terminalId, (output) => {
    const markerAt = output.indexOf('PTY_COLOR_OK')
    return markerAt >= 0 && /\x1b\[32m/.test(output) && /\x1b\[(?:0)?m/.test(output.slice(markerAt))
  })
  assert.ok(colored.output.includes('\x1b[32m'), 'ANSI foreground color must pass through the PTY')
  const afterMarker = colored.output.slice(colored.output.indexOf('PTY_COLOR_OK'))
  assert.match(afterMarker, /\x1b\[(?:0)?m/, 'ANSI reset must pass through the PTY')

  const resized = await postJson(app, `${base}/${snapshot.terminalId}/actions`, {
    seq: colorInput.json().data.seq,
    action: 'resize',
    cols: 132,
    rows: 41,
  })
  assert.equal(resized.statusCode, 200, resized.body)
  assert.equal(resized.json().data.resize.applied, true)
  assert.equal(resized.json().data.capabilities.resize.mode, 'pty-resize')
  assert.equal(resized.json().data.cols, 132)
  assert.equal(resized.json().data.rows, 41)

  const dimsInput = await postJson(app, `${base}/${snapshot.terminalId}/actions`, {
    seq: resized.json().data.seq,
    action: 'input',
    data: `node -e "console.log('DIM2='+process.stdout.columns+'x'+process.stdout.rows)"\r`,
  })
  assert.equal(dimsInput.statusCode, 200, dimsInput.body)
  await collectUntil(app, conversationId, snapshot.terminalId, (output) => output.includes('DIM2=132x41'))

  const longRun = await postJson(app, `${base}/${snapshot.terminalId}/actions`, {
    seq: dimsInput.json().data.seq,
    action: 'input',
    data: `${longRunningCommand()}\r`,
  })
  assert.equal(longRun.statusCode, 200, longRun.body)
  await delay(350)
  const interrupted = await postJson(app, `${base}/${snapshot.terminalId}/actions`, {
    seq: longRun.json().data.seq,
    action: 'interrupt',
  })
  assert.equal(interrupted.statusCode, 200, interrupted.body)
  assert.equal(interrupted.json().data.interrupt.mode, 'ctrl-c')
  assert.equal(interrupted.json().data.state, 'running')

  const afterInterrupt = await postJson(app, `${base}/${snapshot.terminalId}/actions`, {
    seq: interrupted.json().data.seq,
    action: 'input',
    data: `${printMarkerCommand('SHELL_STILL_INTERACTIVE')}\r`,
  })
  assert.equal(afterInterrupt.statusCode, 200, afterInterrupt.body)
  await collectUntil(app, conversationId, snapshot.terminalId, (output) =>
    output.includes('SHELL_STILL_INTERACTIVE'),
  )
  // The PTY command line wraps the echoed input, but the marker must appear as
  // real program output while the shell remains running.
  const live = await readTerminal(app, conversationId, snapshot.terminalId, 0)
  assert.equal(live.state, 'running')

  const closed = await postJson(app, `${base}/${snapshot.terminalId}/actions`, {
    seq: afterInterrupt.json().data.seq,
    action: 'close',
  })
  assert.equal(closed.statusCode, 200, closed.body)
  assert.equal(closed.json().data.state, 'closed')
  if (snapshot.pid) await waitUntil(() => !isAlive(snapshot.pid!), 5000, 'PTY close cleanup')
})

test('disablePty falls back to pipes and reports an explicit reason without faking PTY', async t => {
  const harness = await createHarness(t, { disablePty: true })
  const { app, conversationId, projectId } = harness
  const base = `${BASE}/studio/conversations/${conversationId}/terminals`
  const created = await postJson(app, base, {
    scope: { conversationId, projectId },
    shell: shellForPlatform(),
  })
  assert.equal(created.statusCode, 201, created.body)
  const snapshot = created.json().data as TerminalSnapshot
  assert.equal(snapshot.pty, false)
  assert.equal(snapshot.backend, 'pipe')
  assert.equal(snapshot.capabilities.pty, false)
  assert.equal(snapshot.capabilities.resize.supported, false)
  assert.match(snapshot.capabilities.fallbackReason ?? '', /disablePty/)

  const input = await postJson(app, `${base}/${snapshot.terminalId}/actions`, {
    seq: snapshot.seq,
    action: 'input',
    data: printMarkerCommand('PIPE_FALLBACK_OK') + '\n',
  })
  assert.equal(input.statusCode, 200, input.body)
  await collectUntil(app, conversationId, snapshot.terminalId, (output) =>
    output.includes('PIPE_FALLBACK_OK'),
  )

  const resized = await postJson(app, `${base}/${snapshot.terminalId}/actions`, {
    seq: input.json().data.seq,
    action: 'resize',
    cols: 90,
    rows: 24,
  })
  assert.equal(resized.statusCode, 200, resized.body)
  assert.equal(resized.json().data.resize.applied, false)
  assert.equal(resized.json().data.resize.supported, false)
  assert.equal(resized.json().data.capabilities.fallbackReason, snapshot.capabilities.fallbackReason)

  const closed = await postJson(app, `${base}/${snapshot.terminalId}/actions`, {
    seq: resized.json().data.seq,
    action: 'close',
  })
  assert.equal(closed.statusCode, 200, closed.body)
  assert.equal(closed.json().data.state, 'closed')
})

test('legacy persisted terminal rows are not presented as running and keep no fake output', async t => {
  const harness = await createHarness(t)
  const { app, db, conversationId } = harness
  const now = new Date().toISOString()
  db.prepare(
    `INSERT INTO studio_terminals(
      id, cid, scope_json, shell, host_id, state, seq, cols, rows, buffer, created_at, updated_at, closed_at
    ) VALUES ('TRM-STALE-1', ?, ?, 'bash', NULL, 'running', 0, 80, 24, 'old buffer', ?, ?, NULL)`,
  ).run(conversationId, JSON.stringify({ conversationId, projectId: 'PRJ-A' }), now, now)

  const snapshot = await readTerminal(app, conversationId, 'TRM-STALE-1', 0)
  assert.equal(snapshot.state, 'closed')
  assert.equal(snapshot.stale, true)
  assert.equal(snapshot.exitReason, 'session_unavailable')
  assert.equal(snapshot.output, '')
  assert.equal(snapshot.seq, 0)

  const base = `${BASE}/studio/conversations/${conversationId}/terminals`
  const input = await postJson(app, `${base}/TRM-STALE-1/actions`, {
    seq: 0,
    action: 'input',
    data: 'echo NOPE\n',
  })
  assert.equal(input.statusCode, 422, input.body)
  assert.equal(input.json().error.code, 'INVALID_STATE_TRANSITION')

  const deleted = await app.inject({
    method: 'DELETE',
    url: `${base}/TRM-STALE-1`,
    headers: { 'idempotency-key': idempotencyKey() },
  })
  assert.equal(deleted.statusCode, 200, deleted.body)
  assert.equal(deleted.json().data.state, 'closed')
  assert.equal(deleted.json().data.applied, false)
})

test('terminal defaults to the local home directory without project binding and rejects bare worktree binding', async t => {
  const harness = await createHarness(t)
  const { app, db, conversationId, worktreeDir } = harness
  const base = `${BASE}/studio/conversations/${conversationId}/terminals`
  const home = fs.realpathSync.native(path.resolve(os.homedir()))

  const created = await postJson(app, base, {
    scope: { conversationId },
    shell: shellForPlatform(),
  })
  assert.equal(created.statusCode, 201, created.body)
  const snapshot = created.json().data as TerminalSnapshot
  assert.equal(snapshot.projectId, null)
  assert.equal(snapshot.worktreeId, null)
  assert.equal(snapshot.cwd, home)
  assert.equal(snapshot.cwdRelative, '')
  assert.equal(snapshot.scope.projectId, undefined)
  assert.equal(snapshot.scope.worktreeId, undefined)
  assert.equal(snapshot.scope.conversationId, conversationId)
  const stored = db
    .prepare('SELECT scope_json FROM studio_terminals WHERE id = ?')
    .get(snapshot.terminalId) as { scope_json: string }
  const storedScope = JSON.parse(stored.scope_json) as Record<string, unknown>
  assert.equal(storedScope.projectId, undefined)
  assert.equal(storedScope.conversationId, conversationId)

  const input = await postJson(app, `${base}/${snapshot.terminalId}/actions`, {
    seq: snapshot.seq,
    action: 'input',
    data: `${printMarkerCommand('HOME_TERMINAL_OK')}${enterKey(snapshot)}`,
  })
  assert.equal(input.statusCode, 200, input.body)
  await collectUntil(app, conversationId, snapshot.terminalId, (output) =>
    output.includes('HOME_TERMINAL_OK'),
  )
  const closed = await postJson(app, `${base}/${snapshot.terminalId}/actions`, {
    seq: input.json().data.seq,
    action: 'close',
  })
  assert.equal(closed.statusCode, 200, closed.body)

  // Omitting scope altogether also defaults to the local home directory.
  const noScope = await postJson(app, base, { shell: shellForPlatform() })
  assert.equal(noScope.statusCode, 201, noScope.body)
  const noScopeSnapshot = noScope.json().data as TerminalSnapshot
  assert.equal(noScopeSnapshot.projectId, null)
  assert.equal(noScopeSnapshot.cwd, home)
  await postJson(app, `${base}/${noScopeSnapshot.terminalId}/actions`, {
    seq: noScopeSnapshot.seq,
    action: 'close',
  })

  // Binding a worktree without a project is rejected, not silently downgraded.
  const bareWorktree = await postJson(app, base, {
    scope: { conversationId, worktreeId: 'WT-1' },
    shell: shellForPlatform(),
  })
  assert.equal(bareWorktree.statusCode, 400, bareWorktree.body)
  assert.equal(bareWorktree.json().error.code, 'VALIDATION_ERROR')

  // Relative cwd cannot escape the local home root.
  for (const cwd of ['..', worktreeDir]) {
    const escaped = await postJson(app, base, {
      scope: { conversationId },
      shell: shellForPlatform(),
      cwd,
    })
    assert.ok([400, 403].includes(escaped.statusCode), `cwd=${cwd} -> ${escaped.statusCode}`)
    assert.ok(['PATH_NOT_ALLOWED', 'VALIDATION_ERROR'].includes(escaped.json().error.code))
  }
})
