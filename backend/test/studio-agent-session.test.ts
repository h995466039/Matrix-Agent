import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { RelayDatabase } from '../src/db.js'
import { loadEnvironment } from '../src/env.js'
import { ApiError } from '../src/errors.js'
import { sha256 } from '../src/util.js'
import { StudioEventStore } from '../src/studio/events.js'
import { AgentRuntimeService } from '../src/studio/agent-runtime.js'
import { AgentSessionRuntime } from '../src/studio/agent-session.js'
import { registerStudioAgentRoutes } from '../src/studio/agent-routes.js'
import { issueSessionControlToken } from '../src/studio/agent-token.js'
import { makeTempDir } from './helper.js'
import {
  ECHO_AGENT_SCRIPT,
  PRINT_AGENT_SCRIPT,
  PROBE_AGENT_SCRIPT,
  createMiniApp,
  makeCommandWrapper,
  waitFor,
  withEnv,
} from './fixtures/agents/test-support.js'

const OPERATOR_TOKEN = 'operator-token-secret-for-agent-session-tests'

function baseSessionEnv(): Record<string, string | undefined> {
  return {
    MATRIX_AGENT_IDLE_DEBOUNCE_MS: '80',
    MATRIX_AGENT_STOP_GRACE_MS: '120',
    MATRIX_AGENT_PROBE_TIMEOUT_MS: '1000',
    MATRIX_AGENT_PROBE_TTL_MS: '60000',
    MATRIX_AGENT_DISABLE_PTY: undefined,
    RELAY_AUTH_TOKEN: OPERATOR_TOKEN,
    OPERATOR_TOKEN,
    FAKE_API_KEY: 'profile-api-key-value',
    UNLISTED_API_KEY: 'unlisted-secret-value',
    FAKE_PROFILE_ENV: 'profile-env-value',
  }
}

function makeFakeWorkspaces(root: string) {
  const calls: any[] = []
  const reuseDir = path.join(root, 'reuse')
  fs.mkdirSync(reuseDir, { recursive: true })
  return {
    calls,
    reuseDir,
    failNextWith: null as ApiError | null,
    async prepareSessionWorktree(input: any) {
      calls.push(input)
      if (this.failNextWith) {
        const error = this.failNextWith
        this.failNextWith = null
        throw error
      }
      if (input.dedicatedWorktree || input.worktreeMode === 'new') {
        const dir = path.join(root, 'worktrees', `wt-${input.sessionId}`)
        fs.mkdirSync(dir, { recursive: true })
        return {
          worktreePath: dir,
          worktreeId: `WT-${input.sessionId}`,
          branch: `matrix/agent/${input.sessionId}`,
          projectId: input.projectId ?? 'PRJ-1',
          created: true,
        }
      }
      return {
        worktreePath: input.worktreePath ?? reuseDir,
        worktreeId: null,
        branch: null,
        projectId: input.projectId ?? 'PRJ-1',
        created: false,
      }
    },
  }
}

function setup(root: string) {
  const dataDir = path.join(root, 'data')
  fs.mkdirSync(dataDir, { recursive: true })
  const worktreesRoot = path.join(dataDir, 'worktrees')
  const env = loadEnvironment({
    env: {},
    dataDir,
    databasePath: path.join(dataDir, 'relay.db'),
    worktreesRoot,
    allowedWorktreeRoots: [worktreesRoot],
    host: '127.0.0.1',
    port: 0,
    authToken: OPERATOR_TOKEN,
    commandOverrides: {},
  })
  const db = new RelayDatabase(env.databasePath)
  const events = new StudioEventStore(db)
  const runtimeService = new AgentRuntimeService({ db, env, events })
  const workspaces = makeFakeWorkspaces(root)
  const runtime = new AgentSessionRuntime({
    db,
    env,
    events,
    runtime: runtimeService,
    workspaces: workspaces as any,
  })
  return { root, dataDir, env, db, events, runtimeService, workspaces, runtime }
}

async function prepareEcho(root: string) {
  const ctx = setup(root)
  const adapter = ctx.runtimeService.createCustomAdapter({
    displayName: 'Echo Fixture',
    executable: process.execPath,
    probeArgs: [PROBE_AGENT_SCRIPT, '--version', '--mode', 'version'],
    launchArgs: [ECHO_AGENT_SCRIPT],
    modelArgs: [],
    envRefs: [],
    capabilities: {
      chatModes: ['pty'],
      terminal: true,
      resume: true,
      models: false,
      streaming: true,
      attachments: false,
      supportedArgs: ['--model', '--effort'],
    },
  })
  await ctx.runtimeService.resolveRuntime(adapter.agentId)
  const profile = ctx.runtimeService.createProfile({
    agentId: adapter.agentId,
    label: 'Default Echo',
    envRefs: ['FAKE_API_KEY'],
  })
  return { ...ctx, adapter, profile }
}

function printWrapper(root: string, kind: string): string {
  return makeCommandWrapper(path.join(root, `bin-${kind}`), PRINT_AGENT_SCRIPT, kind, {
    env: {
      FAKE_PRINT_KIND: kind,
      FAKE_PRINT_STATE_DIR: path.join(root, 'print-state'),
    },
  })
}

function outMessages(ctx: ReturnType<typeof setup>, sessionId: string): Array<Record<string, any>> {
  return ctx.db
    .prepare("SELECT * FROM studio_agent_messages WHERE session_id = ? AND direction = 'out' ORDER BY created_at ASC, rowid ASC")
    .all(sessionId) as Array<Record<string, any>>
}

async function spawnWithDump(
  ctx: Awaited<ReturnType<typeof prepareEcho>>,
  input: Record<string, unknown>,
  dumpPath: string,
) {
  const restore = withEnv({ FAKE_AGENT_ENV_DUMP_FILE: dumpPath })
  try {
    return await ctx.runtime.createSession(input)
  } finally {
    restore()
  }
}

async function waitSessionState(
  ctx: { runtime: AgentSessionRuntime },
  sessionId: string,
  states: string[],
  timeoutMs = 8000,
) {
  return waitFor(
    async () => {
      const { session } = await ctx.runtime.getSession(sessionId)
      return states.includes(session.state) ? session : null
    },
    { timeoutMs, intervalMs: 20, message: `Timed out waiting for session ${sessionId} in [${states.join(', ')}]` },
  )
}

function readDump(dumpPath: string): { pid?: number; env: Record<string, string | undefined> } | null {
  try {
    return JSON.parse(fs.readFileSync(dumpPath, 'utf8'))
  } catch {
    return null
  }
}

test('creates chat session with dedicated worktree, isolated env and hashed control token', async () => {
  const root = makeTempDir('relay-agent-session-')
  const restore = withEnv(baseSessionEnv())
  const ctx = await prepareEcho(root)
  try {
    const dumpPath = path.join(root, 'env-dump.json')
    const basePath = path.join(root, 'base')
    fs.mkdirSync(basePath, { recursive: true })
    const created = await spawnWithDump(
      ctx,
      {
        spaceId: 'SPC-1',
        projectId: 'PRJ-1',
        worktreePath: basePath,
        dedicatedWorktree: true,
        agentId: ctx.adapter.agentId,
        profileId: ctx.profile.id,
        mode: 'chat',
        model: 'model-x',
        effort: 'high',
        title: 'Chat Test',
        prompt: 'hello initial',
        cols: 100,
        rows: 30,
      },
      dumpPath,
    )
    const session = created.session
    assert.match(session.id, /^AGS-/)
    assert.equal(created.worktreeCreated, true)
    assert.equal(session.worktreePath, path.join(root, 'worktrees', `wt-${session.id}`))
    assert.equal(session.worktreeId, `WT-${session.id}`)
    assert.equal(session.spaceId, 'SPC-1')
    assert.equal(session.projectId, 'PRJ-1')
    assert.equal(session.title, 'Chat Test')
    assert.equal(session.mode, 'chat')
    assert.equal(session.model, 'model-x')
    assert.equal(session.effort, 'high')
    assert.equal(session.state, 'running')
    assert.equal(typeof session.pid, 'number')
    assert.ok(session.pid! > 0)
    assert.equal(session.live, true)
    assert.equal(session.cols, 100)
    assert.equal(session.rows, 30)
    assert.ok(session.launchArgv.includes('--model'))
    assert.ok(session.launchArgv.includes('model-x'))
    assert.ok(session.launchArgv.includes('--effort'))
    assert.equal(ctx.workspaces.calls.length, 1)
    assert.equal(ctx.workspaces.calls[0].sessionId, session.id)
    assert.equal(ctx.workspaces.calls[0].dedicatedWorktree, true)
    assert.equal(ctx.workspaces.calls[0].title, 'Chat Test')

    const dump = await waitFor(() => readDump(dumpPath), { timeoutMs: 4000 })
    const rawToken = dump.env.MATRIX_AGENT_TOKEN!
    assert.match(rawToken, /^mst_/)
    assert.equal(dump.env.MATRIX_AGENT_SESSION_ID, session.id)
    assert.equal(dump.env.MATRIX_STUDIO_URL, 'http://127.0.0.1:4080')
    assert.equal(dump.env.FAKE_API_KEY, 'profile-api-key-value')
    assert.equal(dump.env.RELAY_AUTH_TOKEN, undefined)
    assert.equal(dump.env.OPERATOR_TOKEN, undefined)
    assert.equal(dump.env.UNLISTED_API_KEY, undefined)
    assert.equal(dump.env.MATRIX_COLLAB_RUN_ID, undefined)

    const row = ctx.db
      .prepare('SELECT * FROM studio_agent_sessions WHERE id = ?')
      .get(session.id) as Record<string, any>
    assert.equal(row.worktree_path, session.worktreePath)
    assert.equal(row.worktree_id, session.worktreeId)
    assert.equal(row.control_token_hash, sha256(rawToken))
    assert.notEqual(row.control_token_hash, rawToken)
    assert.equal(JSON.stringify(row).includes(rawToken), false)
    const tokenRow = ctx.db
      .prepare('SELECT * FROM studio_agent_session_tokens WHERE session_id = ?')
      .get(session.id) as Record<string, any>
    assert.equal(tokenRow.token_hash, sha256(rawToken))
    assert.equal(tokenRow.revoked_at, null)
    assert.equal(tokenRow.run_id, null)
    const eventsJson = JSON.stringify(ctx.runtime.getEvents(session.id, { limit: 200 }))
    assert.equal(eventsJson.includes(rawToken), false)

    await waitSessionState(ctx, session.id, ['idle'])
    const events = ctx.runtime.getEvents(session.id, { after: 0, limit: 200 })
    const assistantEvent = events.items.find(
      (event) => event.kind === 'message' && event.role === 'assistant',
    )
    assert.ok(assistantEvent, 'expected assistant turn event after initial prompt')
    assert.equal(assistantEvent!.payload.source, 'pty')
    assert.equal(assistantEvent!.payload.raw, true)
    assert.match(String(assistantEvent!.payload.body), /echo:hello initial/)
    const userInitial = events.items.find(
      (event) => event.kind === 'message' && event.role === 'user' && event.payload.source === 'initial',
    )
    assert.ok(userInitial)
    assert.equal(userInitial!.payload.body, 'hello initial')
    const outRow = ctx.db
      .prepare("SELECT * FROM studio_agent_messages WHERE session_id = ? AND direction = 'out'")
      .get(session.id) as Record<string, any> | undefined
    assert.ok(outRow)
    assert.match(outRow!.body, /echo:hello initial/)
    const terminal = ctx.runtime.getTerminal(session.id, { after: 0 })
    assert.match(terminal.output, /echo:hello initial/)
    assert.equal(terminal.state, 'idle')

    const closed = await ctx.runtime.closeSession(session.id)
    assert.equal(closed.closed, true)
    assert.equal(closed.session.state, 'stopped')
    const revoked = ctx.db
      .prepare('SELECT revoked_at FROM studio_agent_session_tokens WHERE session_id = ?')
      .get(session.id) as { revoked_at: string | null }
    assert.ok(revoked.revoked_at)
  } finally {
    await ctx.runtime.close()
    ctx.db.close()
    restore()
  }
})

test('queues messages while running, delivers at idle, supports steer and idempotent replay', async () => {
  const root = makeTempDir('relay-agent-session-')
  const restore = withEnv(baseSessionEnv())
  const ctx = await prepareEcho(root)
  try {
    const dumpPath = path.join(root, 'env-dump.json')
    const created = await spawnWithDump(
      ctx,
      {
        spaceId: 'SPC-1',
        projectId: 'PRJ-1',
        worktreePath: ctx.workspaces.reuseDir,
        agentId: ctx.adapter.agentId,
        mode: 'chat',
        title: 'Queue Test',
      },
      dumpPath,
    )
    const sid = created.session.id
    await waitSessionState(ctx, sid, ['idle'])

    const first = await ctx.runtime.sendMessage(sid, { clientId: 'c1', body: 'sleep:300' })
    assert.equal(first.state, 'delivered')
    assert.equal(first.sessionState, 'running')
    assert.equal(first.message.direction, 'in')
    assert.equal(first.idempotentReplay, false)
    assert.equal((await ctx.runtime.getSession(sid)).session.state, 'running')

    const second = await ctx.runtime.sendMessage(sid, { clientId: 'c2', body: 'second', timing: 'auto' })
    assert.equal(second.state, 'queued')
    assert.equal(second.sessionState, 'running')
    assert.equal(second.idempotentReplay, false)
    const queuedRow = ctx.db
      .prepare('SELECT * FROM studio_agent_messages WHERE id = ?')
      .get(second.message.id) as Record<string, any>
    assert.equal(queuedRow.state, 'queued')
    assert.equal(queuedRow.delivered_at, null)

    const replay = await ctx.runtime.sendMessage(sid, { clientId: 'c1', body: 'sleep:300' })
    assert.equal(replay.idempotentReplay, true)
    assert.equal(replay.message.id, first.message.id)
    assert.equal(replay.state, 'delivered')
    const c1Rows = ctx.db
      .prepare('SELECT COUNT(*) AS count FROM studio_agent_messages WHERE session_id = ? AND client_request_id = ?')
      .get(sid, 'c1') as { count: number | bigint }
    assert.equal(Number(c1Rows.count), 1)

    const steer = await ctx.runtime.sendMessage(sid, {
      clientId: 'c3',
      body: 'steer-now',
      timing: 'steer',
    })
    assert.equal(steer.state, 'delivered')
    assert.equal(steer.steering, true)
    assert.equal(steer.sessionState, 'running')

    await waitFor(
      () => {
        const row = ctx.db
          .prepare('SELECT state, delivered_at FROM studio_agent_messages WHERE id = ?')
          .get(second.message.id) as { state: string; delivered_at: string | null }
        return row.state === 'delivered' && row.delivered_at ? row : null
      },
      { timeoutMs: 8000, intervalMs: 20, message: 'queued message was not delivered at idle' },
    )

    const events = ctx.runtime.getEvents(sid, { after: 0, limit: 200 }).items
    const queuedEvent = events.find(
      (event) => event.kind === 'message' && event.role === 'user' && event.payload.clientId === 'c2',
    )
    assert.ok(queuedEvent)
    assert.equal(queuedEvent!.payload.state, 'delivered')
    const steerEvent = events.find(
      (event) => event.kind === 'message' && event.role === 'user' && event.payload.clientId === 'c3',
    )
    assert.ok(steerEvent)
    assert.equal(steerEvent!.payload.steer, true)
    const outEvents = events.filter((event) => event.kind === 'message' && event.role === 'assistant')
    assert.ok(outEvents.length >= 1)
    assert.ok(outEvents.every((event) => event.payload.source === 'pty' && event.payload.raw === true))
    await waitFor(
      () => {
        const terminal = ctx.runtime.getTerminal(sid, { after: 0 })
        return terminal.output.includes('echo:second') && terminal.output.includes('echo:steer-now')
          ? terminal
          : null
      },
      { timeoutMs: 5000, intervalMs: 20, message: 'expected echoed queued and steered messages' },
    )
    const terminal = ctx.runtime.getTerminal(sid, { after: 0 })
    assert.match(terminal.output, /echo:second/)
    assert.match(terminal.output, /echo:steer-now/)

    await assert.rejects(
      () => ctx.runtime.sendMessage(sid, { clientId: 'bad-body', body: 'x'.repeat(40_001) }),
      (error: unknown) => error instanceof ApiError && error.statusCode === 400,
    )
    await assert.rejects(
      () => ctx.runtime.sendMessage(sid, { clientId: 'bad-timing', body: 'x', timing: 'later' as any }),
      (error: unknown) => error instanceof ApiError && error.statusCode === 400,
    )
    await assert.rejects(
      () => ctx.runtime.sendMessage(sid, { clientId: '', body: 'x' }),
      (error: unknown) => error instanceof ApiError && error.statusCode === 400,
    )

    await ctx.runtime.closeSession(sid)
    const replayAfterClose = await ctx.runtime.sendMessage(sid, { clientId: 'c1', body: 'sleep:300' })
    assert.equal(replayAfterClose.idempotentReplay, true)
    await assert.rejects(
      () => ctx.runtime.sendMessage(sid, { clientId: 'c4', body: 'too late' }),
      (error: unknown) =>
        error instanceof ApiError && error.statusCode === 409 && error.code === 'AGENT_SESSION_NOT_RUNNING',
    )
  } finally {
    await ctx.runtime.close()
    ctx.db.close()
    restore()
  }
})

test('terminal mode paginates output, handles input/resize and truncates oversized buffers', async () => {
  const root = makeTempDir('relay-agent-session-')
  const restore = withEnv({ ...baseSessionEnv(), MATRIX_AGENT_MAX_OUTPUT_BYTES: '1500' })
  const ctx = await prepareEcho(root)
  try {
    const dumpPath = path.join(root, 'env-dump.json')
    const created = await spawnWithDump(
      ctx,
      {
        spaceId: 'SPC-1',
        projectId: 'PRJ-1',
        worktreePath: ctx.workspaces.reuseDir,
        agentId: ctx.adapter.agentId,
        mode: 'terminal',
        title: 'Terminal Test',
        cols: 100,
        rows: 30,
      },
      dumpPath,
    )
    const sid = created.session.id
    await waitSessionState(ctx, sid, ['idle'])
    assert.ok(['pty', 'pipe'].includes(created.session.backend ?? ''))

    const input = await ctx.runtime.action(sid, { action: 'input', data: 'terminal-hello\r' })
    assert.equal(input.applied, true)
    assert.equal(input.action, 'input')
    const afterInput = await ctx.runtime.getSession(sid)
    assert.ok(afterInput.session.state === 'running' || afterInput.session.state === 'idle')
    await waitSessionState(ctx, sid, ['idle'])
    const statusEvent = ctx.runtime
      .getEvents(sid, { after: 0, limit: 200 })
      .items.find((event) => event.kind === 'status' && event.payload.action === 'input')
    assert.ok(statusEvent)

    const firstPage = ctx.runtime.getTerminal(sid, { after: 0 })
    assert.match(firstPage.output, /echo:terminal-hello/)
    assert.ok(firstPage.chunks.length > 0)
    for (let index = 1; index < firstPage.chunks.length; index += 1) {
      assert.ok(firstPage.chunks[index]!.seq > firstPage.chunks[index - 1]!.seq)
    }
    assert.equal(firstPage.cursor, firstPage.chunks[firstPage.chunks.length - 1]!.seq)
    assert.equal(firstPage.nextCursor, firstPage.cursor)
    assert.equal(firstPage.state, 'idle')
    assert.equal(firstPage.cols, 100)
    assert.equal(firstPage.rows, 30)
    assert.equal(firstPage.backend, created.session.backend)

    const incremental = ctx.runtime.getTerminal(sid, { after: firstPage.cursor })
    assert.equal(incremental.output, '')
    assert.deepEqual(incremental.chunks, [])
    assert.equal(incremental.reset, false)
    assert.equal(incremental.nextCursor, firstPage.cursor)
    const partial = ctx.runtime.getTerminal(sid, { cursor: firstPage.chunks[0]!.seq })
    assert.ok(partial.chunks.every((chunk) => chunk.seq > firstPage.chunks[0]!.seq))
    const resetPage = ctx.runtime.getTerminal(sid, { after: firstPage.cursor + 50 })
    assert.equal(resetPage.reset, true)
    assert.deepEqual(resetPage.chunks, [])
    assert.throws(
      () => ctx.runtime.getTerminal(sid, { after: 1, cursor: 2 }),
      (error: unknown) => error instanceof ApiError && error.statusCode === 400,
    )
    await assert.rejects(
      async () => {
        await ctx.runtime.getTerminal('AGS-missing')
      },
      (error: unknown) => error instanceof ApiError && error.statusCode === 404,
    )

    const resize = await ctx.runtime.action(sid, { action: 'resize', cols: 120, rows: 40 })
    assert.equal(resize.applied, true)
    assert.equal((resize.session as any).cols, 120)
    assert.equal((resize.session as any).rows, 40)
    const resized = ctx.runtime.getTerminal(sid, { after: firstPage.cursor })
    assert.equal(resized.cols, 120)
    assert.equal(resized.rows, 40)

    await ctx.runtime.action(sid, { action: 'input', data: 'bulk:5000\r' })
    await waitFor(
      () => {
        const snapshot = ctx.runtime.getTerminal(sid, { after: 0 })
        return snapshot.output.includes('BBBBBBBB') && snapshot.truncated ? snapshot : null
      },
      { timeoutMs: 5000, intervalMs: 20, message: 'expected truncated terminal output' },
    )
    await waitSessionState(ctx, sid, ['idle'])
    const truncated = ctx.runtime.getTerminal(sid, { after: 0 })
    assert.equal(truncated.truncated, true)
    assert.ok(truncated.droppedBefore > 0)
    assert.ok(truncated.bufferBytes <= 1500)
    assert.ok(Buffer.byteLength(truncated.output, 'utf8') <= 1500)

    const page1 = ctx.runtime.getEvents(sid, { after: 0, limit: 2 })
    assert.equal(page1.items.length, 2)
    assert.equal(page1.hasMore, true)
    const page2 = ctx.runtime.getEvents(sid, { after: page1.nextAfter, limit: 2 })
    assert.ok(page2.items.every((event) => event.seq > page1.nextAfter))
    assert.throws(
      () => ctx.runtime.getEvents(sid, { limit: 0 }),
      (error: unknown) => error instanceof ApiError && error.statusCode === 400,
    )
    const clamped = ctx.runtime.getEvents(sid, { after: 0, limit: 1000 })
    assert.ok(clamped.items.length <= 200)

    await ctx.runtime.closeSession(sid)
  } finally {
    await ctx.runtime.close()
    ctx.db.close()
    restore()
  }
})

test('exit states, stop/interrupt, restart without prompt replay, and close cleanup', async () => {
  const root = makeTempDir('relay-agent-session-')
  const restore = withEnv(baseSessionEnv())
  const ctx = await prepareEcho(root)
  try {
    const baseInput = {
      spaceId: 'SPC-1',
      projectId: 'PRJ-1',
      worktreePath: ctx.workspaces.reuseDir,
      agentId: ctx.adapter.agentId,
      mode: 'chat',
    } as const

    // exit 0 -> exited, token revoked, further messages rejected.
    const exitZero = await spawnWithDump(ctx, { ...baseInput, title: 'Exit Zero' }, path.join(root, 'dump-zero.json'))
    await waitSessionState(ctx, exitZero.session.id, ['idle'])
    await ctx.runtime.sendMessage(exitZero.session.id, { clientId: 'exit0', body: 'exit:0' })
    const exited = await waitSessionState(ctx, exitZero.session.id, ['exited', 'failed'])
    assert.equal(exited.state, 'exited')
    assert.equal(exited.exitCode, 0)
    assert.equal(exited.error, null)
    assert.equal(exited.live, false)
    assert.ok(exited.endedAt)
    const exitZeroTokens = ctx.db
      .prepare('SELECT revoked_at FROM studio_agent_session_tokens WHERE session_id = ?')
      .all(exitZero.session.id) as Array<{ revoked_at: string | null }>
    assert.ok(exitZeroTokens.length >= 1)
    assert.ok(exitZeroTokens.every((row) => row.revoked_at))
    assert.equal(ctx.runtime.getTerminal(exitZero.session.id).state, 'exited')
    await assert.rejects(
      () => ctx.runtime.sendMessage(exitZero.session.id, { clientId: 'after-exit', body: 'no' }),
      (error: unknown) =>
        error instanceof ApiError && error.statusCode === 409 && error.code === 'AGENT_SESSION_NOT_RUNNING',
    )

    // exit non-zero -> failed with error metadata.
    const exitFail = await spawnWithDump(ctx, { ...baseInput, title: 'Exit Fail' }, path.join(root, 'dump-fail.json'))
    await waitSessionState(ctx, exitFail.session.id, ['idle'])
    await ctx.runtime.sendMessage(exitFail.session.id, { clientId: 'exit7', body: 'exit:7' })
    const failed = await waitSessionState(ctx, exitFail.session.id, ['failed', 'exited'])
    assert.equal(failed.state, 'failed')
    assert.equal(failed.exitCode, 7)
    assert.equal((failed.error as any)?.kind, 'process_exit')
    assert.equal(failed.live, false)

    // worktree failure: row marked failed and no process spawned.
    ctx.workspaces.failNextWith = new ApiError(403, 'PATH_NOT_ALLOWED', '工作树路径不允许。', 'Path is not allowed.')
    const dumpFail = path.join(root, 'dump-wt-fail.json')
    const restoreDump = withEnv({ FAKE_AGENT_ENV_DUMP_FILE: dumpFail })
    await assert.rejects(
      () =>
        ctx.runtime.createSession({
          ...baseInput,
          worktreePath: '/outside/repo',
          dedicatedWorktree: true,
          title: 'Worktree Fail',
        }),
      (error: unknown) => error instanceof ApiError && error.statusCode === 403 && error.code === 'PATH_NOT_ALLOWED',
    )
    restoreDump()
    const failedRow = ctx.db
      .prepare("SELECT * FROM studio_agent_sessions WHERE title = 'Worktree Fail' ORDER BY created_at DESC LIMIT 1")
      .get() as Record<string, any>
    assert.ok(failedRow)
    assert.equal(failedRow.state, 'failed')
    assert.match(String(failedRow.error_json), /PATH_NOT_ALLOWED|工作树|not allowed/i)
    assert.equal(fs.existsSync(dumpFail), false, 'worktree failure must not spawn the agent')

    // stop/interrupt/close on live sessions.
    const stoppable = await spawnWithDump(ctx, { ...baseInput, title: 'Stoppable' }, path.join(root, 'dump-stop.json'))
    await waitSessionState(ctx, stoppable.session.id, ['idle'])
    const stopped = await ctx.runtime.action(stoppable.session.id, { action: 'stop' })
    assert.equal(stopped.action, 'stop')
    assert.equal(stopped.applied, true)
    assert.equal((stopped.session as any).state, 'stopped')
    assert.equal((stopped.session as any).live, false)
    assert.ok((stopped.session as any).endedAt)
    const stoppedTokens = ctx.db
      .prepare('SELECT revoked_at FROM studio_agent_session_tokens WHERE session_id = ?')
      .all(stoppable.session.id) as Array<{ revoked_at: string | null }>
    assert.ok(stoppedTokens.every((row) => row.revoked_at))
    const stopAgain = await ctx.runtime.action(stoppable.session.id, { action: 'stop' })
    assert.equal(stopAgain.applied, false)
    const closedAgain = await ctx.runtime.closeSession(stoppable.session.id)
    assert.equal(closedAgain.closed, true)
    assert.equal(closedAgain.session.state, 'stopped')

    const interruptible = await spawnWithDump(
      ctx,
      { ...baseInput, title: 'Interruptible' },
      path.join(root, 'dump-interrupt.json'),
    )
    await waitSessionState(ctx, interruptible.session.id, ['idle'])
    const interrupted = await ctx.runtime.action(interruptible.session.id, { action: 'interrupt' })
    assert.equal(interrupted.action, 'interrupt')
    assert.equal(interrupted.applied, true)
    assert.ok(['ctrl-c', 'process-tree-signal'].includes(String(interrupted.mode)))
    await ctx.runtime.closeSession(interruptible.session.id)

    // restart reuses the session row, issues a new token and never replays prompt.
    const dumpRestart = path.join(root, 'dump-restart.json')
    const restartable = await spawnWithDump(
      ctx,
      { ...baseInput, title: 'Restartable', prompt: 'seed prompt' },
      dumpRestart,
    )
    const sid = restartable.session.id
    await waitSessionState(ctx, sid, ['idle'])
    const beforeDump = await waitFor(() => readDump(dumpRestart), { timeoutMs: 4000 })
    const oldToken = beforeDump.env.MATRIX_AGENT_TOKEN!
    const outCountBefore = Number(
      (
        ctx.db
          .prepare("SELECT COUNT(*) AS count FROM studio_agent_messages WHERE session_id = ? AND direction = 'out'")
          .get(sid) as { count: number | bigint }
      ).count,
    )
    assert.ok(outCountBefore >= 1)

    const restoreRestartDump = withEnv({ FAKE_AGENT_ENV_DUMP_FILE: dumpRestart })
    let restarted: Record<string, any>
    try {
      restarted = await ctx.runtime.action(sid, { action: 'restart' })
    } finally {
      restoreRestartDump()
    }
    assert.equal(restarted.action, 'restart')
    assert.equal(restarted.applied, true)
    assert.equal((restarted.session as any).id, sid)
    assert.ok(['running', 'idle'].includes((restarted.session as any).state))
    const sessionCount = Number(
      (
        ctx.db
          .prepare('SELECT COUNT(*) AS count FROM studio_agent_sessions WHERE id = ?')
          .get(sid) as { count: number | bigint }
      ).count,
    )
    assert.equal(sessionCount, 1)
    const tokens = ctx.db
      .prepare('SELECT token_hash, revoked_at FROM studio_agent_session_tokens WHERE session_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(sid) as Array<{ token_hash: string; revoked_at: string | null }>
    assert.ok(tokens.length >= 2)
    const oldHash = sha256(oldToken)
    const oldTokenRow = tokens.find((row) => row.token_hash === oldHash)
    assert.ok(oldTokenRow?.revoked_at)
    const newDump = await waitFor(
      () => {
        const dump = readDump(dumpRestart)
        return dump && dump.env.MATRIX_AGENT_TOKEN && dump.env.MATRIX_AGENT_TOKEN !== oldToken ? dump : null
      },
      { timeoutMs: 4000 },
    )
    const newToken = newDump.env.MATRIX_AGENT_TOKEN!
    assert.notEqual(newToken, oldToken)
    const newTokenRow = tokens.find((row) => row.token_hash === sha256(newToken))
    assert.ok(newTokenRow)
    assert.equal(newTokenRow!.revoked_at, null)

    await waitSessionState(ctx, sid, ['idle'])
    const postRestartTerminal = ctx.runtime.getTerminal(sid, { after: 0 })
    assert.equal(postRestartTerminal.output.includes('echo:seed prompt'), false)
    const outCountAfter = Number(
      (
        ctx.db
          .prepare("SELECT COUNT(*) AS count FROM studio_agent_messages WHERE session_id = ? AND direction = 'out'")
          .get(sid) as { count: number | bigint }
      ).count,
    )
    assert.equal(outCountAfter, outCountBefore)

    const closed = await ctx.runtime.action(sid, { action: 'close' })
    assert.equal(closed.action, 'close')
    assert.equal(closed.closed, true)
    assert.equal((closed.session as any).state, 'stopped')
    const closeAgain = await ctx.runtime.action(sid, { action: 'close' })
    assert.equal(closeAgain.closed, true)
    assert.equal(closeAgain.applied, false)

    await assert.rejects(
      () => ctx.runtime.action(sid, { action: 'bogus' as any }),
      (error: unknown) => error instanceof ApiError && error.statusCode === 400,
    )
  } finally {
    await ctx.runtime.close()
    ctx.db.close()
    restore()
  }
})

test('boot recovery marks stale active rows unknown without replaying prompts', async () => {
  const root = makeTempDir('relay-agent-session-')
  const restore = withEnv(baseSessionEnv())
  const ctx = await prepareEcho(root)
  try {
    const now = new Date().toISOString()
    const insert = ctx.db.prepare(
      `INSERT INTO studio_agent_sessions(
        id, space_id, project_id, worktree_path, worktree_id, conversation_id, agent_id, profile_id,
        mode, title, state, external_session_id, model, effort, pid, launch_argv_json, env_keys_json,
        capabilities_json, control_token_hash, last_activity_at, last_read_seq, created_at, updated_at,
        ended_at, exit_code, error_json
      ) VALUES (?, NULL, NULL, ?, NULL, NULL, ?, NULL, ?, ?, ?, NULL, NULL, NULL, ?, '[]', '[]', '{}', NULL, ?, 0, ?, ?, ?, NULL, NULL)`,
    )
    const states = ['starting', 'running', 'idle', 'stopping', 'exited']
    for (const state of states) {
      insert.run(
        `AGS-STALE-${state}`,
        path.join(root, 'stale'),
        ctx.adapter.agentId,
        'chat',
        `Stale ${state}`,
        state,
        4242,
        now,
        now,
        now,
        state === 'exited' ? now : null,
      )
    }
    const staleToken = issueSessionControlToken(ctx.db, { sessionId: 'AGS-STALE-running', scopes: ['self'] })
    const exitedEventsBefore = Number(
      (
        ctx.db
          .prepare("SELECT COUNT(*) AS count FROM studio_agent_session_events WHERE session_id = 'AGS-STALE-exited'")
          .get() as { count: number | bigint }
      ).count,
    )

    ctx.runtime.start()
    for (const state of ['starting', 'running', 'idle', 'stopping']) {
      const row = ctx.db
        .prepare('SELECT * FROM studio_agent_sessions WHERE id = ?')
        .get(`AGS-STALE-${state}`) as Record<string, any>
      assert.equal(row.state, 'unknown', `stale ${state} should become unknown`)
      assert.ok(row.error_json)
      assert.equal(JSON.parse(row.error_json).kind, 'recovery')
      const stateEvents = ctx.db
        .prepare("SELECT * FROM studio_agent_session_events WHERE session_id = ? AND kind = 'state' ORDER BY id ASC")
        .all(`AGS-STALE-${state}`) as Array<Record<string, any>>
      const last = stateEvents[stateEvents.length - 1]!
      const payload = JSON.parse(last.payload_json)
      assert.equal(payload.state, 'unknown')
      assert.equal(payload.reason, 'server_restart_recovery')
      const studioEvent = ctx.db
        .prepare(
          "SELECT * FROM studio_events WHERE type = 'studio.agent.session' AND session_id = ? ORDER BY id DESC LIMIT 1",
        )
        .get(`AGS-STALE-${state}`) as Record<string, any> | undefined
      assert.ok(studioEvent && JSON.parse(studioEvent.payload_json).state === 'unknown')
      const view = ctx.runtime.getSessionRow(`AGS-STALE-${state}`)!
      assert.equal(view.live, false)
    }
    const exitedRow = ctx.db
      .prepare("SELECT * FROM studio_agent_sessions WHERE id = 'AGS-STALE-exited'")
      .get() as Record<string, any>
    assert.equal(exitedRow.state, 'exited')
    const exitedEventsAfter = Number(
      (
        ctx.db
          .prepare("SELECT COUNT(*) AS count FROM studio_agent_session_events WHERE session_id = 'AGS-STALE-exited'")
          .get() as { count: number | bigint }
      ).count,
    )
    assert.equal(exitedEventsAfter, exitedEventsBefore)
    const staleTokenRow = ctx.db
      .prepare('SELECT revoked_at FROM studio_agent_session_tokens WHERE token_hash = ?')
      .get(staleToken.tokenHash) as { revoked_at: string | null }
    assert.ok(staleTokenRow.revoked_at)
    const assistantMessages = ctx.db
      .prepare(
        "SELECT COUNT(*) AS count FROM studio_agent_messages WHERE session_id LIKE 'AGS-STALE-%' AND direction = 'out'",
      )
      .get() as { count: number | bigint }
    assert.equal(Number(assistantMessages.count), 0)
    const beforeCount = Number(
      (ctx.db.prepare('SELECT COUNT(*) AS count FROM studio_agent_session_events').get() as { count: number | bigint }).count,
    )
    ctx.runtime.start()
    const afterCount = Number(
      (ctx.db.prepare('SELECT COUNT(*) AS count FROM studio_agent_session_events').get() as { count: number | bigint }).count,
    )
    assert.equal(afterCount, beforeCount)

    // list filters, cursor pagination, search and state listener.
    const sessionA = await spawnWithDump(
      ctx,
      {
        spaceId: 'SPC-A',
        projectId: 'PRJ-A',
        worktreePath: ctx.workspaces.reuseDir,
        agentId: ctx.adapter.agentId,
        mode: 'chat',
        title: 'Alpha Needle',
      },
      path.join(root, 'dump-a.json'),
    )
    const sessionB = await spawnWithDump(
      ctx,
      {
        spaceId: 'SPC-B',
        projectId: 'PRJ-B',
        worktreePath: ctx.workspaces.reuseDir,
        agentId: ctx.adapter.agentId,
        mode: 'terminal',
        title: 'Beta Run Worker',
        runId: 'RUN-1',
        role: 'worker',
      },
      path.join(root, 'dump-b.json'),
    )
    const sessionC = await spawnWithDump(
      ctx,
      {
        spaceId: 'SPC-A',
        projectId: 'PRJ-A',
        worktreePath: ctx.workspaces.reuseDir,
        agentId: ctx.adapter.agentId,
        mode: 'chat',
        title: 'Gamma',
      },
      path.join(root, 'dump-c.json'),
    )
    assert.equal(sessionB.session.runId, 'RUN-1')
    assert.equal(sessionB.session.role, 'worker')
    const bySpace = ctx.runtime.listSessions({ spaceId: 'SPC-A' })
    const spaceIds = bySpace.items.map((item) => item.id).sort()
    assert.deepEqual(spaceIds, [sessionA.session.id, sessionC.session.id].sort())
    const byRun = ctx.runtime.listSessions({ runId: 'RUN-1' })
    assert.ok(byRun.items.some((item) => item.id === sessionB.session.id))
    assert.equal(byRun.items.some((item) => item.id === sessionA.session.id), false)
    const unknownList = ctx.runtime.listSessions({ state: 'unknown' })
    assert.ok(unknownList.items.length >= 4)
    assert.ok(unknownList.items.every((item) => item.state === 'unknown'))
    const byTitle = ctx.runtime.listSessions({ q: 'needle' })
    assert.ok(byTitle.items.some((item) => item.id === sessionA.session.id))

    const collected: string[] = []
    let cursor: string | null = null
    for (let page = 0; page < 10; page += 1) {
      const result = ctx.runtime.listSessions({ limit: 2, ...(cursor ? { cursor } : {}) })
      assert.ok(result.items.length <= 2)
      collected.push(...result.items.map((item) => item.id))
      cursor = result.nextCursor
      if (!cursor) break
    }
    assert.equal(new Set(collected).size, collected.length)
    assert.ok(collected.includes(sessionA.session.id))
    assert.ok(collected.includes(sessionB.session.id))
    assert.ok(collected.includes(sessionC.session.id))
    assert.ok(collected.includes('AGS-STALE-running'))

    await ctx.runtime.sendMessage(sessionA.session.id, {
      clientId: 'needle-msg',
      body: 'unique-needle-body',
    })
    await ctx.runtime.sendMessage(sessionC.session.id, {
      clientId: 'seed-msg',
      body: 'searchable event text needle-event',
    })
    const searchTitle = ctx.runtime.searchSessions({ q: 'Alpha Needle' })
    assert.ok(searchTitle.items.some((item) => item.id === sessionA.session.id))
    const searchMessage = ctx.runtime.searchSessions({ q: 'unique-needle-body' })
    assert.ok(searchMessage.items.some((item) => item.id === sessionA.session.id))
    const searchEvent = ctx.runtime.searchSessions({ q: 'needle-event' })
    assert.ok(searchEvent.items.some((item) => item.id === sessionC.session.id))
    assert.deepEqual(ctx.runtime.searchSessions({ q: 'nothing-matches-xyz' }).items, [])
    assert.equal(ctx.runtime.getSessionRow('AGS-does-not-exist'), null)
    await assert.rejects(
      () => ctx.runtime.getSession('AGS-does-not-exist'),
      (error: unknown) => error instanceof ApiError && error.statusCode === 404,
    )

    const observed: Array<{ sessionId: string; state: string }> = []
    const unsubscribe = ctx.runtime.onStateChange((event) => {
      observed.push({ sessionId: event.sessionId, state: String(event.state) })
    })
    const listenerSession = await spawnWithDump(
      ctx,
      {
        spaceId: 'SPC-L',
        projectId: 'PRJ-L',
        worktreePath: ctx.workspaces.reuseDir,
        agentId: ctx.adapter.agentId,
        mode: 'chat',
        title: 'Listener Session',
        prompt: 'listener prompt',
      },
      path.join(root, 'dump-listener.json'),
    )
    await waitSessionState(ctx, listenerSession.session.id, ['idle'])
    await ctx.runtime.sendMessage(listenerSession.session.id, { clientId: 'listener-exit', body: 'exit:0' })
    await waitSessionState(ctx, listenerSession.session.id, ['exited', 'failed'])
    const sessionStates = observed
      .filter((entry) => entry.sessionId === listenerSession.session.id)
      .map((entry) => entry.state)
    assert.ok(sessionStates.includes('starting'))
    assert.ok(sessionStates.includes('running'))
    assert.ok(sessionStates.includes('idle'))
    assert.ok(sessionStates.includes('exited'))
    unsubscribe()
    const observedCount = observed.length
    await ctx.runtime.closeSession(sessionA.session.id)
    await ctx.runtime.closeSession(sessionB.session.id)
    await ctx.runtime.closeSession(sessionC.session.id)
    assert.equal(observed.length, observedCount)
  } finally {
    await ctx.runtime.close()
    ctx.db.close()
    restore()
  }
})

test('print chat runs bounded CLI turns, persists external session and sanitizes env', async () => {
  const root = makeTempDir('relay-agent-session-')
  const piWrapper = printWrapper(root, 'pi')
  const dumpPath = path.join(root, 'print-dump.json')
  const restore = withEnv({
    ...baseSessionEnv(),
    MATRIX_AGENT_EXECUTABLE_PI: piWrapper,
    FAKE_PRINT_DUMP_FILE: dumpPath,
  })
  const ctx = setup(root)
  try {
    const profile = ctx.runtimeService.createProfile({
      agentId: 'pi',
      label: 'Print Pi',
      envRefs: ['FAKE_API_KEY'],
    })
    const created = await ctx.runtime.createSession({
      spaceId: 'SPC-1',
      projectId: 'PRJ-1',
      worktreePath: ctx.workspaces.reuseDir,
      agentId: 'pi',
      profileId: profile.id,
      mode: 'chat',
      title: 'Print Pi Chat',
    })
    const sid = created.session.id
    assert.equal(created.session.state, 'idle')
    assert.equal(created.session.live, true)
    assert.equal(created.session.pid, null)
    assert.equal(created.session.backend, 'pipe')
    assert.match(created.session.externalSessionId ?? '', /^[0-9a-f-]{36}$/)
    const externalBefore = created.session.externalSessionId!
    assert.ok(created.session.launchArgv.includes('-p'))
    assert.ok(created.session.launchArgv.includes('--mode'))
    const originalTokenRow = ctx.db
      .prepare('SELECT revoked_at FROM studio_agent_session_tokens WHERE session_id = ?')
      .get(sid) as { revoked_at: string | null }
    assert.equal(originalTokenRow.revoked_at, null)

    const first = await ctx.runtime.sendMessage(sid, { clientId: 'p1', body: 'first hello' })
    assert.equal(first.state, 'delivered')
    assert.equal(first.sessionState, 'running')
    assert.equal((await ctx.runtime.getSession(sid)).session.state, 'running')
    await waitSessionState(ctx, sid, ['idle'])

    const dump = await waitFor(() => readDump(dumpPath), { timeoutMs: 4000 })
    assert.match(dump.env.MATRIX_AGENT_TOKEN!, /^mst_/)
    assert.equal(dump.env.MATRIX_AGENT_SESSION_ID, sid)
    assert.equal(dump.env.FAKE_API_KEY, 'profile-api-key-value')
    assert.equal(dump.env.RELAY_AUTH_TOKEN, undefined)
    assert.equal(dump.env.OPERATOR_TOKEN, undefined)
    assert.equal(dump.env.UNLISTED_API_KEY, undefined)
    assert.equal(dump.env.MATRIX_COLLAB_RUN_ID, undefined)

    let events = ctx.runtime.getEvents(sid, { after: 0, limit: 200 }).items
    let assistants = events.filter((event) => event.kind === 'message' && event.role === 'assistant')
    assert.equal(assistants.length, 1)
    assert.equal(assistants[0]!.payload.source, 'print')
    assert.equal(assistants[0]!.payload.strategy, 'print')
    assert.match(
      String(assistants[0]!.payload.body),
      new RegExp(`pi-reply session=${externalBefore} turns=1`),
    )
    assert.match(String(assistants[0]!.payload.body), /prompt=first hello/)
    assert.ok(events.some((event) => event.kind === 'output' && event.payload.stream === 'stdout'))
    assert.equal(outMessages(ctx, sid).length, 1)

    const second = await ctx.runtime.sendMessage(sid, { clientId: 'p2', body: 'second hello' })
    assert.equal(second.state, 'delivered')
    await waitSessionState(ctx, sid, ['idle'])
    events = ctx.runtime.getEvents(sid, { after: 0, limit: 200 }).items
    assistants = events.filter((event) => event.kind === 'message' && event.role === 'assistant')
    assert.equal(assistants.length, 2)
    assert.match(String(assistants[1]!.payload.body), /turns=2/)
    assert.match(String(assistants[1]!.payload.body), /history=first hello/)
    assert.equal((await ctx.runtime.getSession(sid)).session.externalSessionId, externalBefore)
    const terminal = ctx.runtime.getTerminal(sid, { after: 0 })
    assert.match(terminal.output, /pi-reply/)
    assert.match(terminal.output, /first hello/)
    assert.match(terminal.output, /second hello/)
    assert.equal(terminal.backend, 'pipe')

    const replay = await ctx.runtime.sendMessage(sid, { clientId: 'p2', body: 'second hello' })
    assert.equal(replay.idempotentReplay, true)
    assert.equal(replay.message.id, second.message.id)
    assert.equal(outMessages(ctx, sid).length, 2)

    const failedTurn = await ctx.runtime.sendMessage(sid, { clientId: 'p3', body: 'exit:7' })
    assert.equal(failedTurn.state, 'delivered')
    await waitSessionState(ctx, sid, ['idle'])
    const afterFail = await ctx.runtime.getSession(sid)
    assert.equal(afterFail.session.state, 'idle')
    assert.equal(afterFail.session.live, true)
    const failEvents = ctx.runtime.getEvents(sid, { after: 0, limit: 200 }).items
    const errorEvent = failEvents.find(
      (event) => event.kind === 'error' && event.payload.code === 'TURN_FAILED',
    )
    assert.ok(errorEvent)
    assert.equal(errorEvent!.payload.exitCode, 7)
    assert.match(String(errorEvent!.payload.stderr), /agent-error/)

    const recovered = await ctx.runtime.sendMessage(sid, { clientId: 'p4', body: 'after failure' })
    assert.equal(recovered.state, 'delivered')
    await waitSessionState(ctx, sid, ['idle'])
    const recoveredAssistants = ctx.runtime
      .getEvents(sid, { after: 0, limit: 200 })
      .items.filter((event) => event.kind === 'message' && event.role === 'assistant')
    assert.equal(recoveredAssistants.length, 3)
    assert.match(String(recoveredAssistants[2]!.payload.body), /after failure/)
  } finally {
    await ctx.runtime.close()
    ctx.db.close()
    restore()
  }
})

test('print chat parses structured JSON output and resumes claude/opencode sessions', async () => {
  const root = makeTempDir('relay-agent-session-')
  const claudeWrapper = printWrapper(root, 'claude')
  const opencodeWrapper = printWrapper(root, 'opencode')
  const dshWrapper = printWrapper(root, 'dsh')
  const geminiWrapper = printWrapper(root, 'gemini')
  const restore = withEnv({
    ...baseSessionEnv(),
    MATRIX_AGENT_EXECUTABLE_CLAUDE: claudeWrapper,
    MATRIX_AGENT_EXECUTABLE_OPENCODE: opencodeWrapper,
    MATRIX_AGENT_EXECUTABLE_DSH: dshWrapper,
    MATRIX_AGENT_EXECUTABLE_GEMINI: geminiWrapper,
  })
  const ctx = setup(root)
  try {
    const claudeCreated = await ctx.runtime.createSession({
      spaceId: 'SPC-2',
      projectId: 'PRJ-2',
      worktreePath: ctx.workspaces.reuseDir,
      agentId: 'claude',
      mode: 'chat',
      title: 'Claude Print',
    })
    const claudeSid = claudeCreated.session.id
    assert.equal(claudeCreated.session.state, 'idle')
    const claudeExternal = claudeCreated.session.externalSessionId!
    assert.match(claudeExternal, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)

    await ctx.runtime.sendMessage(claudeSid, { clientId: 'c1', body: 'claude first' })
    await waitSessionState(ctx, claudeSid, ['idle'])
    let claudeAssistants = ctx.runtime
      .getEvents(claudeSid, { after: 0, limit: 200 })
      .items.filter((event) => event.kind === 'message' && event.role === 'assistant')
    assert.equal(claudeAssistants.length, 1)
    assert.equal(claudeAssistants[0]!.payload.source, 'structured')
    assert.equal(claudeAssistants[0]!.payload.format, 'json')
    assert.match(String(claudeAssistants[0]!.payload.body), new RegExp(`^claude-reply session=${claudeExternal} turns=1`))
    assert.equal(String(claudeAssistants[0]!.payload.body).includes('"type"'), false)

    await ctx.runtime.sendMessage(claudeSid, { clientId: 'c2', body: 'claude second' })
    await waitSessionState(ctx, claudeSid, ['idle'])
    claudeAssistants = ctx.runtime
      .getEvents(claudeSid, { after: 0, limit: 200 })
      .items.filter((event) => event.kind === 'message' && event.role === 'assistant')
    assert.equal(claudeAssistants.length, 2)
    assert.match(String(claudeAssistants[1]!.payload.body), /turns=2/)
    assert.match(String(claudeAssistants[1]!.payload.body), /history=claude first/)
    assert.equal((await ctx.runtime.getSession(claudeSid)).session.externalSessionId, claudeExternal)

    const opencodeCreated = await ctx.runtime.createSession({
      spaceId: 'SPC-2',
      projectId: 'PRJ-2',
      worktreePath: ctx.workspaces.reuseDir,
      agentId: 'opencode',
      mode: 'chat',
      title: 'Opencode Print',
    })
    const opencodeSid = opencodeCreated.session.id
    assert.equal(opencodeCreated.session.state, 'idle')
    assert.equal(opencodeCreated.session.externalSessionId, null)

    await ctx.runtime.sendMessage(opencodeSid, { clientId: 'o1', body: 'oc first' })
    await waitSessionState(ctx, opencodeSid, ['idle'])
    let opencodeAssistants = ctx.runtime
      .getEvents(opencodeSid, { after: 0, limit: 200 })
      .items.filter((event) => event.kind === 'message' && event.role === 'assistant')
    assert.equal(opencodeAssistants.length, 1)
    assert.equal(opencodeAssistants[0]!.payload.source, 'structured')
    assert.match(String(opencodeAssistants[0]!.payload.body), /^opencode-reply session=ses_fake_1 turns=1/)
    assert.equal((await ctx.runtime.getSession(opencodeSid)).session.externalSessionId, 'ses_fake_1')

    await ctx.runtime.sendMessage(opencodeSid, { clientId: 'o2', body: 'oc second' })
    await waitSessionState(ctx, opencodeSid, ['idle'])
    opencodeAssistants = ctx.runtime
      .getEvents(opencodeSid, { after: 0, limit: 200 })
      .items.filter((event) => event.kind === 'message' && event.role === 'assistant')
    assert.equal(opencodeAssistants.length, 2)
    assert.match(String(opencodeAssistants[1]!.payload.body), /session=ses_fake_1 turns=2/)
    assert.match(String(opencodeAssistants[1]!.payload.body), /history=oc first/)

    for (const [agentId, body, expected] of [
      ['dsh', 'dsh stateless task', /dsh-reply prompt=dsh stateless task/],
      ['gemini', 'gemini-single-arg', /gemini-reply prompt=gemini-single-arg/],
    ] as const) {
      const createdStateless = await ctx.runtime.createSession({
        spaceId: 'SPC-2',
        projectId: 'PRJ-2',
        worktreePath: ctx.workspaces.reuseDir,
        agentId,
        mode: 'chat',
        title: `Stateless ${agentId}`,
      })
      const statelessSid = createdStateless.session.id
      assert.equal(createdStateless.session.externalSessionId, null)
      await ctx.runtime.sendMessage(statelessSid, { clientId: `${agentId}-1`, body })
      await waitSessionState(ctx, statelessSid, ['idle'])
      const statelessAssistant = ctx.runtime
        .getEvents(statelessSid, { after: 0, limit: 200 })
        .items.find((event) => event.kind === 'message' && event.role === 'assistant')
      assert.ok(statelessAssistant)
      assert.equal(statelessAssistant!.payload.source, 'print')
      assert.match(String(statelessAssistant!.payload.body), expected)
      assert.equal((await ctx.runtime.getSession(statelessSid)).session.externalSessionId, null)
    }
  } finally {
    await ctx.runtime.close()
    ctx.db.close()
    restore()
  }
})

test('print chat queues messages while a turn runs and drains them after idle', async () => {
  const root = makeTempDir('relay-agent-session-')
  const piWrapper = printWrapper(root, 'pi')
  const restore = withEnv({
    ...baseSessionEnv(),
    MATRIX_AGENT_EXECUTABLE_PI: piWrapper,
  })
  const ctx = setup(root)
  try {
    const created = await ctx.runtime.createSession({
      spaceId: 'SPC-Q',
      projectId: 'PRJ-Q',
      worktreePath: ctx.workspaces.reuseDir,
      agentId: 'pi',
      mode: 'chat',
      title: 'Print Queue',
    })
    const sid = created.session.id
    assert.equal(created.session.state, 'idle')

    const first = await ctx.runtime.sendMessage(sid, { clientId: 'q1', body: 'sleep:250' })
    assert.equal(first.state, 'delivered')
    assert.equal(first.sessionState, 'running')
    assert.equal((await ctx.runtime.getSession(sid)).session.state, 'running')

    const second = await ctx.runtime.sendMessage(sid, { clientId: 'q2', body: 'second' })
    assert.equal(second.state, 'queued')
    assert.equal(second.sessionState, 'running')
    const steer = await ctx.runtime.sendMessage(sid, {
      clientId: 'q3',
      body: 'steer now',
      timing: 'steer',
    })
    assert.equal(steer.state, 'queued')
    assert.equal(steer.sessionState, 'running')

    const replay = await ctx.runtime.sendMessage(sid, { clientId: 'q1', body: 'sleep:250' })
    assert.equal(replay.idempotentReplay, true)
    assert.equal(replay.message.id, first.message.id)
    const firstCount = ctx.db
      .prepare('SELECT COUNT(*) AS count FROM studio_agent_messages WHERE session_id = ? AND client_request_id = ?')
      .get(sid, 'q1') as { count: number | bigint }
    assert.equal(Number(firstCount.count), 1)

    await waitFor(
      () => {
        const messages = outMessages(ctx, sid)
        return messages.length >= 3 ? messages : null
      },
      { timeoutMs: 12000, intervalMs: 30, message: 'print queue did not drain' },
    )
    await waitSessionState(ctx, sid, ['idle'])
    const q2 = ctx.db
      .prepare('SELECT state, delivered_at FROM studio_agent_messages WHERE id = ?')
      .get(second.message.id) as { state: string; delivered_at: string | null }
    assert.equal(q2.state, 'delivered')
    assert.ok(q2.delivered_at)
    const q3 = ctx.db
      .prepare('SELECT state, delivered_at FROM studio_agent_messages WHERE id = ?')
      .get(steer.message.id) as { state: string; delivered_at: string | null }
    assert.equal(q3.state, 'delivered')
    assert.ok(q3.delivered_at)

    const messages = outMessages(ctx, sid)
    assert.equal(messages.length, 3)
    assert.match(messages[0]!.body, /sleep:250/)
    assert.match(messages[1]!.body, /second/)
    assert.match(messages[2]!.body, /steer now/)
    const events = ctx.runtime.getEvents(sid, { after: 0, limit: 300 }).items
    const q2Event = events.find(
      (event) => event.kind === 'message' && event.role === 'user' && event.payload.clientId === 'q2',
    )
    assert.equal(q2Event?.payload.state, 'delivered')
    const q3Event = events.find(
      (event) => event.kind === 'message' && event.role === 'user' && event.payload.clientId === 'q3',
    )
    assert.equal(q3Event?.payload.state, 'delivered')
  } finally {
    await ctx.runtime.close()
    ctx.db.close()
    restore()
  }
})

test('print chat interrupt/stop/close terminate active turn trees and keep sessions recoverable', async () => {
  const root = makeTempDir('relay-agent-session-')
  const piWrapper = printWrapper(root, 'pi')
  const restore = withEnv({
    ...baseSessionEnv(),
    MATRIX_AGENT_EXECUTABLE_PI: piWrapper,
  })
  const ctx = setup(root)
  try {
    const created = await ctx.runtime.createSession({
      spaceId: 'SPC-S',
      projectId: 'PRJ-S',
      worktreePath: ctx.workspaces.reuseDir,
      agentId: 'pi',
      mode: 'chat',
      title: 'Print Interrupt',
    })
    const sid = created.session.id
    await ctx.runtime.sendMessage(sid, { clientId: 'i1', body: 'interrupt:5000' })
    await waitFor(
      async () => {
        const { session } = await ctx.runtime.getSession(sid)
        return session.state === 'running' && session.pid ? session : null
      },
      { timeoutMs: 4000, intervalMs: 20, message: 'expected active print turn pid' },
    )

    const interrupted = await ctx.runtime.action(sid, { action: 'interrupt' })
    assert.equal(interrupted.action, 'interrupt')
    assert.equal(interrupted.applied, true)
    assert.equal(interrupted.mode, 'process-tree-signal')
    const idle = await waitSessionState(ctx, sid, ['idle'])
    assert.equal(idle.live, true)
    const interruptEvents = ctx.runtime.getEvents(sid, { after: 0, limit: 200 }).items
    const interruptedEvent = interruptEvents.find(
      (event) => event.kind === 'error' && event.payload.code === 'TURN_INTERRUPTED',
    )
    assert.ok(interruptedEvent)
    assert.equal(interruptedEvent!.payload.interrupted, true)

    await ctx.runtime.sendMessage(sid, { clientId: 'i2', body: 'after interrupt' })
    await waitSessionState(ctx, sid, ['idle'])
    const afterInterrupt = outMessages(ctx, sid)
    assert.equal(afterInterrupt.length, 1)
    assert.match(afterInterrupt[0]!.body, /after interrupt/)

    await ctx.runtime.sendMessage(sid, { clientId: 'i3', body: 'interrupt:5000' })
    await waitFor(
      async () => {
        const { session } = await ctx.runtime.getSession(sid)
        return session.state === 'running' && session.pid ? session : null
      },
      { timeoutMs: 4000, intervalMs: 20, message: 'expected active print turn before stop' },
    )
    const stopped = await ctx.runtime.action(sid, { action: 'stop' })
    assert.equal(stopped.action, 'stop')
    assert.equal(stopped.applied, true)
    assert.equal((stopped.session as any).state, 'stopped')
    assert.equal((stopped.session as any).live, false)
    const revoked = ctx.db
      .prepare('SELECT revoked_at FROM studio_agent_session_tokens WHERE session_id = ?')
      .all(sid) as Array<{ revoked_at: string | null }>
    assert.ok(revoked.length >= 1)
    assert.ok(revoked.every((row) => row.revoked_at))
    await assert.rejects(
      () => ctx.runtime.sendMessage(sid, { clientId: 'i4', body: 'too late' }),
      (error: unknown) =>
        error instanceof ApiError && error.statusCode === 409 && error.code === 'AGENT_SESSION_NOT_RUNNING',
    )

    const closeTarget = await ctx.runtime.createSession({
      spaceId: 'SPC-S',
      projectId: 'PRJ-S',
      worktreePath: ctx.workspaces.reuseDir,
      agentId: 'pi',
      mode: 'chat',
      title: 'Print Close Active',
    })
    const closeSid = closeTarget.session.id
    await ctx.runtime.sendMessage(closeSid, { clientId: 'cl1', body: 'interrupt:5000' })
    await waitFor(
      async () => {
        const { session } = await ctx.runtime.getSession(closeSid)
        return session.state === 'running' && session.pid ? session : null
      },
      { timeoutMs: 4000, intervalMs: 20, message: 'expected active print turn before close' },
    )
    const closed = await ctx.runtime.action(closeSid, { action: 'close' })
    assert.equal(closed.action, 'close')
    assert.equal(closed.closed, true)
    assert.equal((closed.session as any).state, 'stopped')
    assert.equal((closed.session as any).live, false)
    const closeTokens = ctx.db
      .prepare('SELECT revoked_at FROM studio_agent_session_tokens WHERE session_id = ?')
      .all(closeSid) as Array<{ revoked_at: string | null }>
    assert.ok(closeTokens.length >= 1)
    assert.ok(closeTokens.every((row) => row.revoked_at))
  } finally {
    await ctx.runtime.close()
    ctx.db.close()
    restore()
  }
})

test('print chat restart rotates token and external session without replaying prompts', async () => {
  const root = makeTempDir('relay-agent-session-')
  const piWrapper = printWrapper(root, 'pi')
  const dumpPath = path.join(root, 'restart-print-dump.json')
  const restore = withEnv({
    ...baseSessionEnv(),
    MATRIX_AGENT_EXECUTABLE_PI: piWrapper,
    FAKE_PRINT_DUMP_FILE: dumpPath,
  })
  const ctx = setup(root)
  try {
    const created = await ctx.runtime.createSession({
      spaceId: 'SPC-R',
      projectId: 'PRJ-R',
      worktreePath: ctx.workspaces.reuseDir,
      agentId: 'pi',
      mode: 'chat',
      title: 'Print Restart',
      prompt: 'seed print',
    })
    const sid = created.session.id
    await waitSessionState(ctx, sid, ['idle'])
    const initialMessages = outMessages(ctx, sid)
    assert.equal(initialMessages.length, 1)
    assert.match(initialMessages[0]!.body, /seed print/)
    const oldSession = (await ctx.runtime.getSession(sid)).session
    const oldExternal = oldSession.externalSessionId!
    assert.match(oldExternal, /^[0-9a-f-]{36}$/)
    const beforeDump = await waitFor(() => readDump(dumpPath), { timeoutMs: 4000 })
    const oldToken = beforeDump.env.MATRIX_AGENT_TOKEN!

    const restarted = await ctx.runtime.action(sid, { action: 'restart' })
    assert.equal(restarted.action, 'restart')
    assert.equal(restarted.applied, true)
    assert.equal((restarted.session as any).id, sid)
    assert.ok(['idle', 'running'].includes((restarted.session as any).state))
    const afterRestart = (await ctx.runtime.getSession(sid)).session
    assert.notEqual(afterRestart.externalSessionId, oldExternal)
    assert.match(afterRestart.externalSessionId ?? '', /^[0-9a-f-]{36}$/)
    assert.equal(outMessages(ctx, sid).length, 1)
    await waitSessionState(ctx, sid, ['idle'])

    const afterRestartTokenRows = ctx.db
      .prepare('SELECT token_hash, revoked_at FROM studio_agent_session_tokens WHERE session_id = ?')
      .all(sid) as Array<{ token_hash: string; revoked_at: string | null }>
    const oldHash = sha256(oldToken)
    assert.ok(afterRestartTokenRows.find((row) => row.token_hash === oldHash)?.revoked_at)

    await ctx.runtime.sendMessage(sid, { clientId: 'r1', body: 'fresh context' })
    await waitSessionState(ctx, sid, ['idle'])
    const freshMessages = outMessages(ctx, sid)
    assert.equal(freshMessages.length, 2)
    assert.match(freshMessages[1]!.body, new RegExp(`session=${afterRestart.externalSessionId} turns=1`))
    const newDump = await waitFor(
      () => {
        const dump = readDump(dumpPath)
        return dump && dump.env.MATRIX_AGENT_TOKEN && dump.env.MATRIX_AGENT_TOKEN !== oldToken ? dump : null
      },
      { timeoutMs: 4000, message: 'expected rotated control token in print env dump' },
    )
    const newToken = newDump.env.MATRIX_AGENT_TOKEN!
    const tokens = ctx.db
      .prepare(
        'SELECT token_hash, revoked_at FROM studio_agent_session_tokens WHERE session_id = ? ORDER BY created_at ASC, rowid ASC',
      )
      .all(sid) as Array<{ token_hash: string; revoked_at: string | null }>
    const oldRow = tokens.find((row) => row.token_hash === oldHash)
    const newRow = tokens.find((row) => row.token_hash === sha256(newToken))
    assert.ok(oldRow?.revoked_at)
    assert.ok(newRow)
    assert.equal(newRow!.revoked_at, null)

    const closed = await ctx.runtime.action(sid, { action: 'close' })
    assert.equal(closed.closed, true)
    assert.equal((closed.session as any).state, 'stopped')
    const closeAgain = await ctx.runtime.action(sid, { action: 'close' })
    assert.equal(closeAgain.closed, true)
    assert.equal(closeAgain.applied, false)
    const finalTokens = ctx.db
      .prepare('SELECT revoked_at FROM studio_agent_session_tokens WHERE session_id = ?')
      .all(sid) as Array<{ revoked_at: string | null }>
    assert.ok(finalTokens.every((row) => row.revoked_at))
  } finally {
    await ctx.runtime.close()
    ctx.db.close()
    restore()
  }
})

test('agent session HTTP routes validate, replay idempotency and enforce operator role', async () => {
  const root = makeTempDir('relay-agent-session-')
  const restore = withEnv(baseSessionEnv())
  const ctx = await prepareEcho(root)
  const services = {
    db: ctx.db,
    env: ctx.env,
    studioAgentSessions: ctx.runtime,
    studioAgentRuntime: ctx.runtimeService,
  }
  const app = createMiniApp(registerStudioAgentRoutes, services)
  const agentApp = createMiniApp(registerStudioAgentRoutes, services, { relayAuthRole: 'agent' })
  try {
    const dumpPath = path.join(root, 'dump-route.json')
    const restoreDump = withEnv({ FAKE_AGENT_ENV_DUMP_FILE: dumpPath })
    let createPayload: Record<string, unknown>
    try {
      createPayload = {
        spaceId: 'SPC-R',
        projectId: 'PRJ-R',
        worktreePath: path.join(root, 'base-route'),
        dedicatedWorktree: true,
        agentId: ctx.adapter.agentId,
        mode: 'chat',
        title: 'Route Chat',
      }
      fs.mkdirSync(createPayload.worktreePath as string, { recursive: true })
      const created = await app.inject({
        method: 'POST',
        url: '/api/v1/studio/agent-sessions',
        headers: { 'idempotency-key': 'create-1' },
        payload: createPayload,
      })
      assert.equal(created.statusCode, 201, created.body)
      const sid = created.json().data.session.id as string
      assert.match(sid, /^AGS-/)
      assert.equal(created.json().data.worktreeCreated, true)

      const replayCreate = await app.inject({
        method: 'POST',
        url: '/api/v1/studio/agent-sessions',
        headers: { 'idempotency-key': 'create-1' },
        payload: createPayload,
      })
      assert.equal(replayCreate.statusCode, 201)
      assert.equal(replayCreate.json().data.session.id, sid)
      const count = Number(
        (
          ctx.db
            .prepare('SELECT COUNT(*) AS count FROM studio_agent_sessions WHERE title = ?')
            .get('Route Chat') as { count: number | bigint }
        ).count,
      )
      assert.equal(count, 1)

      const unauthorized = await app.inject({
        method: 'POST',
        url: '/api/v1/studio/agent-sessions',
        payload: createPayload,
      })
      assert.equal(unauthorized.statusCode, 400)
      assert.equal(unauthorized.json().error.code, 'VALIDATION_ERROR')

      const rejectedAgent = await agentApp.inject({
        method: 'GET',
        url: '/api/v1/studio/agent-sessions',
      })
      assert.equal(rejectedAgent.statusCode, 403)
      assert.equal(rejectedAgent.json().error.code, 'FORBIDDEN')
      const rejectedAgentWrite = await agentApp.inject({
        method: 'POST',
        url: '/api/v1/studio/agent-sessions',
        headers: { 'idempotency-key': 'agent-write' },
        payload: createPayload,
      })
      assert.equal(rejectedAgentWrite.statusCode, 403)

      const badCreate = await app.inject({
        method: 'POST',
        url: '/api/v1/studio/agent-sessions',
        headers: { 'idempotency-key': 'create-bad' },
        payload: { ...createPayload, unknownField: true },
      })
      assert.equal(badCreate.statusCode, 400)

      const list = await app.inject({
        method: 'GET',
        url: `/api/v1/studio/agent-sessions?agentId=${encodeURIComponent(ctx.adapter.agentId)}`,
      })
      assert.equal(list.statusCode, 200, list.body)
      assert.equal(list.headers['cache-control'], 'no-store')
      assert.ok(list.json().data.items.some((item: any) => item.id === sid))

      const search = await app.inject({
        method: 'GET',
        url: '/api/v1/studio/agent-sessions/search?q=Route',
      })
      assert.equal(search.statusCode, 200, search.body)
      assert.ok(search.json().data.items.some((item: any) => item.id === sid))
      assert.equal(search.json().data.nextCursor, null)

      const detail = await app.inject({ method: 'GET', url: `/api/v1/studio/agent-sessions/${sid}` })
      assert.equal(detail.statusCode, 200, detail.body)
      assert.equal(detail.headers['cache-control'], 'no-store')
      assert.equal(detail.json().data.session.id, sid)

      const missing = await app.inject({ method: 'GET', url: '/api/v1/studio/agent-sessions/AGS-missing' })
      assert.equal(missing.statusCode, 404)

      await waitSessionState(ctx, sid, ['idle'])
      const message = await app.inject({
        method: 'POST',
        url: `/api/v1/studio/agent-sessions/${sid}/messages`,
        headers: { 'idempotency-key': 'msg-1' },
        payload: { clientId: 'http-c1', body: 'hi route' },
      })
      assert.equal(message.statusCode, 200, message.body)
      assert.equal(message.json().data.state, 'delivered')
      const messageId = message.json().data.message.id
      const messageReplay = await app.inject({
        method: 'POST',
        url: `/api/v1/studio/agent-sessions/${sid}/messages`,
        headers: { 'idempotency-key': 'msg-1' },
        payload: { clientId: 'http-c1', body: 'hi route' },
      })
      assert.equal(messageReplay.statusCode, 200)
      assert.equal(messageReplay.json().data.message.id, messageId)
      const messageNoKey = await app.inject({
        method: 'POST',
        url: `/api/v1/studio/agent-sessions/${sid}/messages`,
        payload: { clientId: 'http-c2', body: 'no key' },
      })
      assert.equal(messageNoKey.statusCode, 400)

      const resize = await app.inject({
        method: 'POST',
        url: `/api/v1/studio/agent-sessions/${sid}/actions`,
        headers: { 'idempotency-key': 'act-resize' },
        payload: { action: 'resize', cols: 110, rows: 36 },
      })
      assert.equal(resize.statusCode, 200, resize.body)
      assert.equal(resize.json().data.action, 'resize')
      assert.equal(resize.json().data.session.cols, 110)
      assert.equal(resize.json().data.session.rows, 36)

      const badAction = await app.inject({
        method: 'POST',
        url: `/api/v1/studio/agent-sessions/${sid}/actions`,
        headers: { 'idempotency-key': 'act-bad' },
        payload: { action: 'resize' },
      })
      assert.equal(badAction.statusCode, 400)

      const events = await app.inject({
        method: 'GET',
        url: `/api/v1/studio/agent-sessions/${sid}/events?after=0&limit=10`,
      })
      assert.equal(events.statusCode, 200, events.body)
      assert.ok(Array.isArray(events.json().data.items))
      assert.equal(typeof events.json().data.nextAfter, 'number')
      assert.equal(typeof events.json().data.hasMore, 'boolean')

      const terminal = await app.inject({
        method: 'GET',
        url: `/api/v1/studio/agent-sessions/${sid}/terminal?after=0`,
      })
      assert.equal(terminal.statusCode, 200, terminal.body)
      assert.equal(terminal.json().data.sessionId, sid)

      const closed = await app.inject({
        method: 'DELETE',
        url: `/api/v1/studio/agent-sessions/${sid}`,
        headers: { 'idempotency-key': 'close-1' },
      })
      assert.equal(closed.statusCode, 200, closed.body)
      assert.equal(closed.json().data.closed, true)
      assert.equal(closed.json().data.session.state, 'stopped')
      const closedReplay = await app.inject({
        method: 'DELETE',
        url: `/api/v1/studio/agent-sessions/${sid}`,
        headers: { 'idempotency-key': 'close-1' },
      })
      assert.equal(closedReplay.statusCode, 200)
      assert.equal(closedReplay.json().data.closed, true)
    } finally {
      restoreDump()
    }
  } finally {
    await app.close()
    await agentApp.close()
    await ctx.runtime.close()
    ctx.db.close()
    restore()
  }
})
