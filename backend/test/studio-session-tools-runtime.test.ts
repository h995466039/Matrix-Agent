import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import Fastify from 'fastify'
import { RelayDatabase } from '../src/db.js'
import { ApiError } from '../src/errors.js'
import { EventBus } from '../src/events.js'
import { createTestApp, makeTempDir } from './helper.js'
import { registerStudioSessionToolRoutes } from '../src/studio/session-tool-routes.js'
import type {
  SessionToolCallContext,
  SessionToolDefinition,
  SessionToolExecutor,
  StudioToolRuntimePort,
} from '../src/studio/session-tools/contract.js'
import {
  MAX_TOOL_ARGS_PREVIEW_CHARS,
  MAX_TOOL_MODEL_OUTPUT_CHARS,
  MAX_TOOL_RESULT_PREVIEW_CHARS,
  SessionToolGateway,
  requiresApproval,
} from '../src/studio/session-tools/gateway.js'
import { OPENCODE_GO_MODEL_ID } from '../src/studio/opencode-go-adapter.js'
import { StudioGenerationWorker } from '../src/studio/worker.js'
import type { ReplyAdapter, ReplyAdapterRequest } from '../src/studio/reply-adapter.js'
import type {
  StudioSessionPermissionMode,
  StudioToolCallCategory,
} from '../src/types/studio.js'
import { makeId, nowIso, sha256 } from '../src/util.js'
import { ConversationJournal } from '../src/work-conversation/store.js'

const BRIDGE_SOURCE = fileURLToPath(new URL('../src/studio/tool-mcp-bridge.ts', import.meta.url))

const ALL_CATEGORIES: StudioToolCallCategory[] = [
  'read',
  'edit',
  'create',
  'execute',
  'destructive',
]

function toolDefinitions(): SessionToolDefinition[] {
  return ALL_CATEGORIES.map((category) => ({
    name: `tool_${category}`,
    title: `Tool ${category}`,
    description: `Exercise the ${category} tool`,
    category,
    inputSchema: { type: 'object', properties: {} },
    ...(category === 'execute'
      ? {
          summarize: (args: Record<string, unknown>) =>
            `Run ${typeof args.cmd === 'string' ? args.cmd : 'cmd'}`,
        }
      : {}),
  }))
}

interface GatewayHarness {
  db: RelayDatabase
  journal: ConversationJournal
  cid: string
  gateway: SessionToolGateway
  calls: Array<{ name: string; args: Record<string, unknown>; context: SessionToolCallContext }>
  createSession: (
    mode?: StudioSessionPermissionMode,
    overrides?: Partial<{
      generationId: string
      conversationId: string
      turnId: string
      projectIds: string[]
    }>,
  ) => ReturnType<SessionToolGateway['createSession']>
  rows: () => any[]
  items: () => any[]
  close: () => Promise<void>
}

function setupGateway(
  context: { after: (fn: () => unknown) => void },
  options: {
    approvalTimeoutMs?: number
    toolTimeoutMs?: number
    execute?: (
      name: string,
      args: Record<string, unknown>,
      callContext: SessionToolCallContext,
    ) => unknown | Promise<unknown>
    definitions?: SessionToolDefinition[]
  } = {},
): GatewayHarness {
  const db = new RelayDatabase(':memory:')
  const events = new EventBus(db)
  const journal = new ConversationJournal(db, events)
  const cid = makeId('CNV')
  const now = nowIso()
  db.prepare(
    `INSERT INTO work_conversations(id, code, title, title_en, kind, state, revision, created_at, updated_at)
     VALUES (?, ?, '工具测试', 'Tool test', 'solo', 'active', 0, ?, ?)`,
  ).run(cid, cid, now, now)
  const calls: GatewayHarness['calls'] = []
  const definitions = options.definitions ?? toolDefinitions()
  const executor: SessionToolExecutor = {
    async execute(name, args, callContext) {
      calls.push({ name, args, context: callContext })
      if (options.execute) return await options.execute(name, args, callContext)
      return { ok: true, tool: name, args }
    },
  }
  const gateway = new SessionToolGateway({
    db,
    journal,
    baseUrl: 'http://127.0.0.1:4080',
    definitions,
    executor,
    ...(options.approvalTimeoutMs !== undefined
      ? { approvalTimeoutMs: options.approvalTimeoutMs }
      : {}),
    ...(options.toolTimeoutMs !== undefined ? { toolTimeoutMs: options.toolTimeoutMs } : {}),
  })
  const createSession: GatewayHarness['createSession'] = (mode = 'ask', overrides = {}) =>
    gateway.createSession({
      generationId: 'GEN-TEST',
      conversationId: cid,
      turnId: 'TURN-TEST',
      projectIds: ['PRJ-1'],
      permissionMode: mode,
      ...overrides,
    })
  const rows = () =>
    db.prepare('SELECT * FROM studio_tool_calls ORDER BY created_at ASC, rowid ASC').all() as any[]
  const items = () => journal.listItems(cid, { limit: 200 }).items
  const close = async () => {
    await gateway.shutdown()
    db.close()
  }
  context.after(async () => {
    await close()
  })
  return { db, journal, cid, gateway, calls, createSession, rows, items, close }
}

async function waitFor<T>(
  probe: () => T | undefined | null | false,
  timeoutMs = 2_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = probe()
    if (value) return value
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition')
    await delay(5)
  }
}

function canonicalJson(value: unknown): string {
  if (value === null) return 'null'
  const type = typeof value
  if (type === 'string' || type === 'number' || type === 'boolean') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (type === 'object') {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(',')}}`
  }
  return 'null'
}

function toolItemFor(items: any[], callId: string): any {
  const item = items.find((entry) => entry.sourceKey === `studio:tool-call:${callId}`)
  assert.ok(item, `timeline item for ${callId} was not found`)
  return item
}

test('permission policy matrix matches ask/accept_edits/approve_for_me/full_access', () => {
  const matrix: Record<StudioSessionPermissionMode, Record<StudioToolCallCategory, boolean>> = {
    ask: { read: false, edit: true, create: true, execute: true, destructive: true },
    accept_edits: { read: false, edit: false, create: true, execute: true, destructive: true },
    approve_for_me: { read: false, edit: false, create: false, execute: false, destructive: true },
    full_access: { read: false, edit: false, create: false, execute: false, destructive: false },
  }
  for (const mode of Object.keys(matrix) as StudioSessionPermissionMode[]) {
    for (const category of ALL_CATEGORIES) {
      assert.equal(
        requiresApproval(mode, category),
        matrix[mode][category],
        `${mode}/${category}`,
      )
    }
  }
  assert.equal(requiresApproval('ask', 'read'), false)
  assert.equal(requiresApproval('unknown-mode', 'read'), false)
  assert.equal(requiresApproval('unknown-mode', 'edit'), true)
  assert.equal(requiresApproval('full_access', 'destructive'), false)
})

test('gateway auto-executes read tools in ask mode, full_access tools, and records audit/timeline payloads', async (context) => {
  const harness = setupGateway(context)
  const askSession = harness.createSession('ask')
  assert.equal(askSession.permissionMode, 'ask')
  assert.match(
    askSession.endpoint,
    /^http:\/\/127\.0\.0\.1:4080\/api\/v1\/studio\/tool-bridge\/[A-Za-z0-9_-]{43}$/,
  )
  assert.ok(askSession.endpoint.endsWith(askSession.token))
  const listed = harness.gateway.listTools(askSession.token)
  assert.deepEqual(
    listed.tools.map((tool) => tool.name),
    ALL_CATEGORIES.map((category) => `tool_${category}`),
  )
  assert.deepEqual(Object.keys(listed.tools[0]!).sort(), [
    'description',
    'inputSchema',
    'name',
    'title',
  ])

  const readResult = await harness.gateway.callTool(askSession.token, 'tool_read', {
    path: 'README.md',
  })
  assert.equal(readResult.isError, false)
  const readContent = readResult.content[0]!.text
  assert.match(readContent, /"ok":true/)
  assert.equal(harness.calls.length, 1)
  const firstCall = harness.calls[0]!
  assert.equal(firstCall.name, 'tool_read')
  assert.deepEqual(firstCall.args, { path: 'README.md' })
  assert.equal(firstCall.context.conversationId, harness.cid)
  assert.equal(firstCall.context.generationId, 'GEN-TEST')
  assert.equal(firstCall.context.turnId, 'TURN-TEST')
  assert.deepEqual(firstCall.context.projectIds, ['PRJ-1'])
  assert.equal(firstCall.context.permissionMode, 'ask')
  assert.equal(firstCall.context.toolName, 'tool_read')
  assert.equal(firstCall.context.spaceId, null)
  assert.equal(firstCall.context.callId, harness.rows()[0]!.id)

  const readRow = harness.rows()[0]!
  assert.equal(readRow.state, 'completed')
  assert.equal(readRow.decision, 'auto')
  assert.equal(readRow.approval_required, 0)
  assert.equal(readRow.permission_mode, 'ask')
  assert.equal(readRow.tool_name, 'tool_read')
  assert.equal(readRow.category, 'read')
  assert.equal(readRow.error_json, null)
  assert.ok(Number.isFinite(readRow.duration_ms) && readRow.duration_ms >= 0)
  assert.ok(readRow.started_at === undefined)
  assert.ok(readRow.finished_at)
  assert.equal(readRow.args_sha256, sha256(canonicalJson({ path: 'README.md' })))

  const item = toolItemFor(harness.items(), readRow.id)
  assert.equal(item.kind, 'activity')
  assert.equal(item.sourceType, 'studio_tool')
  assert.equal(item.sourceId, readRow.id)
  assert.equal(item.authorRef, 'system')
  assert.equal(item.payload.callId, readRow.id)
  assert.equal(item.payload.name, 'tool_read')
  assert.equal(item.payload.tool, 'studio_tool_read')
  assert.equal(item.payload.title, 'Tool read')
  assert.equal(item.payload.category, 'read')
  assert.equal(item.payload.state, 'completed')
  assert.equal(item.payload.permissionMode, 'ask')
  assert.equal(item.payload.approvalRequired, false)
  assert.equal(item.payload.decision, 'auto')
  assert.equal(item.payload.summary, 'Tool read')
  assert.equal(item.payload.argsPreview, JSON.stringify({ path: 'README.md' }))
  assert.match(item.payload.resultPreview, /"ok":true/)
  assert.equal(typeof item.payload.durationMs, 'number')
  assert.ok(item.payload.finishedAt)
  assert.equal(item.body, item.payload.resultPreview)

  // Space lookup is optional (table may not exist yet) and then honored.
  assert.equal(firstCall.context.spaceId, null)
  harness.db.exec(
    `CREATE TABLE IF NOT EXISTS studio_conversation_spaces (
      conversation_id TEXT PRIMARY KEY,
      space_id TEXT NOT NULL
    )`,
  )
  harness.db
    .prepare('INSERT INTO studio_conversation_spaces(conversation_id, space_id) VALUES (?, ?)')
    .run(harness.cid, 'SPC-1')

  const fullSession = harness.createSession('full_access')
  for (const category of ALL_CATEGORIES) {
    const result = await harness.gateway.callTool(fullSession.token, `tool_${category}`, {
      category,
    })
    assert.equal(result.isError, false, `${category}: ${JSON.stringify(result)}`)
  }
  assert.equal(harness.calls.length, 6)
  assert.equal(harness.calls[5]!.context.spaceId, 'SPC-1')
  const fullRows = harness.rows().slice(1)
  assert.equal(fullRows.length, 5)
  for (const row of fullRows) {
    assert.equal(row.state, 'completed')
    assert.equal(row.decision, 'auto')
    assert.equal(row.approval_required, 0)
    const fullItem = toolItemFor(harness.items(), row.id)
    assert.equal(fullItem.payload.state, 'completed')
    assert.equal(fullItem.payload.decision, 'auto')
    assert.equal(fullItem.payload.approvalRequired, false)
  }
})

test('gateway requires approval, executes only after approve, and rejects duplicate/mismatched decisions', async (context) => {
  const harness = setupGateway(context, { approvalTimeoutMs: 3_000 })
  const session = harness.createSession('ask')
  const pendingCall = harness.gateway.callTool(session.token, 'tool_edit', {
    path: 'src/app.ts',
  })
  const waitingRow = await waitFor(() => harness.rows()[0]?.state === 'awaiting_approval' && harness.rows()[0])
  const callId = waitingRow.id
  assert.equal(harness.calls.length, 0)
  assert.equal(waitingRow.state, 'awaiting_approval')
  assert.equal(waitingRow.decision, null)
  assert.equal(waitingRow.approval_required, 1)
  assert.equal(waitingRow.permission_mode, 'ask')
  const waitingItem = toolItemFor(harness.items(), callId)
  assert.equal(waitingItem.payload.state, 'awaiting_approval')
  assert.equal(waitingItem.payload.approvalRequired, true)
  assert.equal(waitingItem.payload.decision, null)
  assert.equal(waitingItem.payload.summary, 'Tool edit')
  assert.equal(waitingItem.payload.argsPreview, JSON.stringify({ path: 'src/app.ts' }))

  await assert.rejects(
    async () => harness.gateway.decideToolCall('CNV-other', callId, 'approve'),
    (error: unknown) => {
      assert.ok(error instanceof ApiError)
      assert.equal(error.statusCode, 404)
      assert.equal(error.code, 'RESOURCE_NOT_FOUND')
      return true
    },
  )
  assert.equal(harness.rows()[0]!.state, 'awaiting_approval')
  assert.equal(harness.calls.length, 0)

  const approved = harness.gateway.decideToolCall(harness.cid, callId, 'approve')
  assert.deepEqual(approved, {
    toolCall: { id: callId, state: 'running', decision: 'approved' },
  })
  const result = await pendingCall
  assert.equal(result.isError, false)
  assert.equal(harness.calls.length, 1)
  assert.equal(harness.calls[0]!.name, 'tool_edit')
  const completedRow = harness.rows()[0]!
  assert.equal(completedRow.state, 'completed')
  assert.equal(completedRow.decision, 'approved')
  assert.ok(completedRow.decided_at)
  assert.ok(completedRow.finished_at)
  const completedItem = toolItemFor(harness.items(), callId)
  assert.equal(completedItem.payload.state, 'completed')
  assert.equal(completedItem.payload.decision, 'approved')
  assert.ok(completedItem.payload.decidedAt)
  assert.ok(completedItem.payload.finishedAt)
  assert.equal(typeof completedItem.payload.durationMs, 'number')

  for (const decision of ['approve', 'deny'] as const) {
    await assert.rejects(
      async () => harness.gateway.decideToolCall(harness.cid, callId, decision),
      (error: unknown) => {
        assert.ok(error instanceof ApiError)
        assert.equal(error.statusCode, 409)
        assert.equal(error.code, 'TOOL_CALL_NOT_PENDING')
        return true
      },
    )
  }
  await assert.rejects(
    async () => harness.gateway.decideToolCall(harness.cid, 'TOOL-missing', 'approve'),
    (error: unknown) => {
      assert.ok(error instanceof ApiError)
      assert.equal(error.statusCode, 404)
      return true
    },
  )
  assert.equal(harness.calls.length, 1)
})

test('gateway deny records denied state without executing the tool', async (context) => {
  const harness = setupGateway(context, { approvalTimeoutMs: 3_000 })
  const session = harness.createSession('ask')
  const pendingCall = harness.gateway.callTool(session.token, 'tool_edit', {
    path: 'README.md',
  })
  const waitingRow = await waitFor(() => harness.rows()[0]?.state === 'awaiting_approval' && harness.rows()[0])
  const denied = harness.gateway.decideToolCall(
    harness.cid,
    waitingRow.id,
    'deny',
    '不要改，authorization=Bearer SUPERSECRET',
  )
  assert.deepEqual(denied, {
    toolCall: { id: waitingRow.id, state: 'denied', decision: 'denied' },
  })
  const result = await pendingCall
  assert.equal(result.isError, true)
  assert.match(result.content[0]!.text, /^\[TOOL_DENIED\] 用户拒绝了工具调用/)
  assert.ok(!result.content[0]!.text.includes('SUPERSECRET'))
  assert.equal(harness.calls.length, 0)
  const row = harness.rows()[0]!
  assert.equal(row.state, 'denied')
  assert.equal(row.decision, 'denied')
  assert.ok(row.decided_at)
  assert.ok(row.finished_at)
  assert.match(row.reason, /\[REDACTED\]/)
  assert.ok(!row.reason.includes('SUPERSECRET'))
  assert.match(row.result_preview, /^已拒绝工具调用/)
  const item = toolItemFor(harness.items(), waitingRow.id)
  assert.equal(item.payload.state, 'denied')
  assert.equal(item.payload.decision, 'denied')
  assert.match(item.payload.resultPreview, /^已拒绝/)
  assert.match(item.body, /^已拒绝/)
  assert.ok(item.payload.decidedAt)
  assert.ok(item.payload.finishedAt)
  await assert.rejects(
    async () => harness.gateway.decideToolCall(harness.cid, waitingRow.id, 'deny'),
    (error: unknown) => {
      assert.ok(error instanceof ApiError)
      assert.equal(error.statusCode, 409)
      assert.equal(error.code, 'TOOL_CALL_NOT_PENDING')
      return true
    },
  )
})

test('gateway cancels pending approvals on closeSession/timeout and rejects closed tokens', async (context) => {
  const harness = setupGateway(context, { approvalTimeoutMs: 3_000 })
  const session = harness.createSession('ask')
  const pendingCall = harness.gateway.callTool(session.token, 'tool_create', { name: 'x' })
  const waitingRow = await waitFor(() => harness.rows()[0]?.state === 'awaiting_approval' && harness.rows()[0])
  harness.gateway.closeSession(session.token, 'generation_finished')
  const result = await pendingCall
  assert.equal(result.isError, true)
  assert.match(result.content[0]!.text, /^\[TOOL_SESSION_CLOSED\]/)
  assert.equal(harness.calls.length, 0)
  const canceledRow = harness.rows()[0]!
  assert.equal(canceledRow.state, 'canceled')
  assert.equal(JSON.parse(canceledRow.error_json).code, 'TOOL_SESSION_CLOSED')
  assert.equal(canceledRow.reason, 'generation_finished')
  assert.ok(canceledRow.finished_at)
  const canceledItem = toolItemFor(harness.items(), waitingRow.id)
  assert.equal(canceledItem.payload.state, 'canceled')
  assert.equal(canceledItem.payload.error.code, 'TOOL_SESSION_CLOSED')
  assert.ok(canceledItem.payload.finishedAt)
  assert.ok(canceledItem.payload.resultPreview.includes('TOOL_SESSION_CLOSED'))
  harness.gateway.closeSession(session.token, 'again')
  assert.throws(
    () => harness.gateway.listTools(session.token),
    (error: unknown) => error instanceof ApiError && error.statusCode === 404,
  )
  await assert.rejects(
    async () => harness.gateway.callTool(session.token, 'tool_read', {}),
    (error: unknown) => error instanceof ApiError && error.statusCode === 404,
  )
  await assert.rejects(
    async () => harness.gateway.callTool('invalid-token', 'tool_read', {}),
    (error: unknown) => error instanceof ApiError && error.statusCode === 404,
  )

  const timedHarness = setupGateway(context, { approvalTimeoutMs: 30 })
  const timedSession = timedHarness.createSession('ask')
  const timedResult = await timedHarness.gateway.callTool(timedSession.token, 'tool_edit', {})
  assert.equal(timedResult.isError, true)
  assert.match(timedResult.content[0]!.text, /^\[TOOL_APPROVAL_TIMEOUT\]/)
  assert.equal(timedHarness.calls.length, 0)
  const timedRow = timedHarness.rows()[0]!
  assert.equal(timedRow.state, 'canceled')
  assert.equal(JSON.parse(timedRow.error_json).code, 'TOOL_APPROVAL_TIMEOUT')
  const timedItem = toolItemFor(timedHarness.items(), timedRow.id)
  assert.equal(timedItem.payload.state, 'canceled')
  assert.equal(timedItem.payload.error.code, 'TOOL_APPROVAL_TIMEOUT')
  await assert.rejects(
    async () => timedHarness.gateway.decideToolCall(timedHarness.cid, timedRow.id, 'approve'),
    (error: unknown) => error instanceof ApiError && error.statusCode === 409,
  )
  assert.throws(
    () => harness.gateway.listTools(''),
    (error: unknown) => error instanceof ApiError && error.statusCode === 404,
  )
})

test('gateway closeSession leaves an already executing call to finish and record its result', async (context) => {
  let release: ((value: unknown) => void) | undefined
  const harness = setupGateway(context, {
    execute: () =>
      new Promise((resolve) => {
        release = resolve
      }),
  })
  const session = harness.createSession('full_access')
  const callPromise = harness.gateway.callTool(session.token, 'tool_execute', { cmd: 'echo hi' })
  await waitFor(() => harness.calls.length === 1)
  harness.gateway.closeSession(session.token, 'generation_finished')
  release!({ ok: true, output: 'hi' })
  const result = await callPromise
  assert.equal(result.isError, false)
  assert.match(result.content[0]!.text, /"output":"hi"/)
  const row = harness.rows()[0]!
  assert.equal(row.state, 'completed')
  assert.equal(row.decision, 'auto')
  assert.ok(row.finished_at)
  const item = toolItemFor(harness.items(), row.id)
  assert.equal(item.payload.state, 'completed')
})

test('gateway execution timeout returns an MCP error and audits a failed call', async (context) => {
  const harness = setupGateway(context, {
    toolTimeoutMs: 30,
    execute: () => new Promise(() => {}),
  })
  const session = harness.createSession('full_access')
  const result = await harness.gateway.callTool(session.token, 'tool_execute', { cmd: 'sleep' })
  assert.equal(result.isError, true)
  assert.match(result.content[0]!.text, /^\[TOOL_TIMEOUT\]/)
  assert.equal(harness.calls.length, 1)
  const row = harness.rows()[0]!
  assert.equal(row.state, 'failed')
  assert.equal(JSON.parse(row.error_json).code, 'TOOL_TIMEOUT')
  assert.ok(row.finished_at)
  const item = toolItemFor(harness.items(), row.id)
  assert.equal(item.payload.state, 'failed')
  assert.equal(item.payload.error.code, 'TOOL_TIMEOUT')
  assert.equal(typeof item.payload.durationMs, 'number')
  assert.ok(item.payload.finishedAt)
})

test('gateway unknown tools fail honestly with audit and timeline records', async (context) => {
  const harness = setupGateway(context)
  const session = harness.createSession('ask')
  const result = await harness.gateway.callTool(session.token, 'missing_tool', {
    secret: 'SECRET_ARG_VALUE',
  })
  assert.equal(result.isError, true)
  assert.match(result.content[0]!.text, /^\[TOOL_NOT_FOUND\]/)
  assert.equal(harness.calls.length, 0)
  const row = harness.rows()[0]!
  assert.equal(row.state, 'failed')
  assert.equal(row.tool_name, 'missing_tool')
  assert.equal(row.category, 'execute')
  assert.equal(row.approval_required, 0)
  assert.equal(row.decision, null)
  assert.equal(JSON.parse(row.error_json).code, 'TOOL_NOT_FOUND')
  assert.equal(row.duration_ms, 0)
  assert.ok(!row.args_json.includes('SECRET_ARG_VALUE'))
  assert.match(row.args_json, /\[REDACTED\]/)
  assert.equal(row.args_sha256, sha256(canonicalJson({ secret: 'SECRET_ARG_VALUE' })))
  const item = toolItemFor(harness.items(), row.id)
  assert.equal(item.payload.state, 'failed')
  assert.equal(item.payload.tool, 'studio_missing_tool')
  assert.equal(item.payload.category, 'execute')
  assert.equal(item.payload.approvalRequired, false)
  assert.equal(item.payload.decision, null)
  assert.equal(item.payload.error.code, 'TOOL_NOT_FOUND')
  assert.equal(item.payload.durationMs, 0)
  assert.ok(item.payload.finishedAt)
})

test('gateway redacts/truncates args, summary, results and errors while keeping raw args for execution', async (context) => {
  const largeResult = {
    ok: true,
    authorization: 'Bearer RESULT_SECRET',
    nested: { apiKey: 'RESULT_API_KEY', privateKey: 'RESULT_PRIVATE_KEY' },
    data: 'D'.repeat(60_000),
  }
  let mode: 'large' | 'api-error' | 'generic-error' | 'string-error' = 'large'
  const harness = setupGateway(context, {
    execute: async () => {
      if (mode === 'large') return largeResult
      if (mode === 'api-error') {
        throw new ApiError(
          403,
          'PATH_NOT_ALLOWED',
          `失败 authorization=Bearer ERR_SECRET ${'e'.repeat(2_000)}`,
          'english',
        )
      }
      if (mode === 'string-error') throw 'raw authorization=Bearer STRING_SECRET'
      throw new Error(`boom token=GENERIC_SECRET ${'g'.repeat(1_500)}`)
    },
  })
  const session = harness.createSession('full_access')
  const argsA = {
    password: 'PASSWORD_VALUE',
    passwd: 'PASSWD_VALUE',
    nested: {
      apiKey: 'API_KEY_VALUE',
      Authorization: 'Bearer ARG_SECRET',
      privateKey: 'PRIVATE_KEY_VALUE',
      credential: 'CREDENTIAL_VALUE',
      token: 'TOKEN_VALUE',
      safe: 'keep-me',
      list: [{ secret: 'LIST_SECRET' }, 'plain'],
    },
    cmd: `Bearer SUMMARY_SECRET ${'s'.repeat(400)}`,
  }
  const argsB = {
    cmd: argsA.cmd,
    nested: {
      list: [{ secret: 'LIST_SECRET' }, 'plain'],
      safe: 'keep-me',
      token: 'TOKEN_VALUE',
      credential: 'CREDENTIAL_VALUE',
      privateKey: 'PRIVATE_KEY_VALUE',
      Authorization: 'Bearer ARG_SECRET',
      apiKey: 'API_KEY_VALUE',
    },
    passwd: 'PASSWD_VALUE',
    password: 'PASSWORD_VALUE',
  }
  const resultA = await harness.gateway.callTool(session.token, 'tool_execute', argsA)
  assert.equal(resultA.isError, false)
  assert.equal(harness.calls[0]!.args.password, 'PASSWORD_VALUE')
  assert.equal(harness.calls[0]!.args.cmd, argsA.cmd)
  const rowA = harness.rows()[0]!
  for (const secret of [
    'PASSWORD_VALUE',
    'PASSWD_VALUE',
    'API_KEY_VALUE',
    'ARG_SECRET',
    'PRIVATE_KEY_VALUE',
    'CREDENTIAL_VALUE',
    'TOKEN_VALUE',
    'LIST_SECRET',
    'SUMMARY_SECRET',
  ]) {
    assert.ok(!rowA.args_json.includes(secret), `args_json leaked ${secret}`)
  }
  assert.ok(rowA.args_json.length <= MAX_TOOL_ARGS_PREVIEW_CHARS)
  const parsedArgs = JSON.parse(rowA.args_json) as Record<string, any>
  assert.equal(parsedArgs.password, '[REDACTED]')
  assert.equal(parsedArgs.passwd, '[REDACTED]')
  assert.equal(parsedArgs.nested.apiKey, '[REDACTED]')
  assert.equal(parsedArgs.nested.Authorization, '[REDACTED]')
  assert.equal(parsedArgs.nested.privateKey, '[REDACTED]')
  assert.equal(parsedArgs.nested.credential, '[REDACTED]')
  assert.equal(parsedArgs.nested.token, '[REDACTED]')
  assert.equal(parsedArgs.nested.safe, 'keep-me')
  assert.equal(parsedArgs.nested.list[0].secret, '[REDACTED]')
  assert.equal(parsedArgs.nested.list[1], 'plain')
  assert.equal(rowA.args_sha256, sha256(canonicalJson(argsA)))

  const hugeArgs = { ...argsA, big: 'A'.repeat(9_000), token: 'HUGE_TOKEN_SECRET' }
  const hugeResult = await harness.gateway.callTool(session.token, 'tool_execute', hugeArgs)
  assert.equal(hugeResult.isError, false)
  const rowHuge = harness.rows()[1]!
  assert.ok(rowHuge.args_json.length <= MAX_TOOL_ARGS_PREVIEW_CHARS)
  assert.ok(rowHuge.args_json.endsWith('…'))
  assert.ok(!rowHuge.args_json.includes('HUGE_TOKEN_SECRET'))
  assert.ok(!rowHuge.args_json.includes('PASSWORD_VALUE'))
  assert.equal(rowHuge.args_sha256, sha256(canonicalJson(hugeArgs)))

  const itemA = toolItemFor(harness.items(), rowA.id)
  assert.ok(itemA.payload.summary.length <= 300)
  assert.ok(itemA.payload.summary.includes('[REDACTED]'))
  assert.ok(!itemA.payload.summary.includes('SUMMARY_SECRET'))
  assert.ok(itemA.payload.argsPreview.length <= MAX_TOOL_ARGS_PREVIEW_CHARS)
  const textA = resultA.content[0]!.text
  assert.ok(textA.length <= MAX_TOOL_MODEL_OUTPUT_CHARS + '\n…[输出已截断]'.length)
  assert.ok(textA.endsWith('\n…[输出已截断]'))
  assert.ok(!textA.includes('RESULT_SECRET'))
  assert.ok(!textA.includes('RESULT_API_KEY'))
  assert.ok(!textA.includes('RESULT_PRIVATE_KEY'))
  assert.match(textA, /\[REDACTED\]/)
  assert.ok(rowA.result_preview.length <= MAX_TOOL_RESULT_PREVIEW_CHARS)
  assert.ok(!rowA.result_preview.includes('RESULT_SECRET'))
  assert.ok(itemA.payload.resultPreview.length <= MAX_TOOL_RESULT_PREVIEW_CHARS)
  assert.ok(!itemA.payload.resultPreview.includes('RESULT_SECRET'))

  // Key order must not change the original-args digest.
  const resultB = await harness.gateway.callTool(session.token, 'tool_execute', argsB)
  assert.equal(resultB.isError, false)
  assert.equal(harness.rows()[2]!.args_sha256, rowA.args_sha256)

  mode = 'api-error'
  const apiFailure = await harness.gateway.callTool(session.token, 'tool_execute', {})
  assert.equal(apiFailure.isError, true)
  const apiText = apiFailure.content[0]!.text
  assert.match(apiText, /^\[PATH_NOT_ALLOWED\] /)
  assert.ok(apiText.length <= 1_000)
  assert.ok(!apiText.includes('ERR_SECRET'))
  assert.match(apiText, /\[REDACTED\]/)
  const rowError = harness.rows()[3]!
  assert.equal(rowError.state, 'failed')
  const storedError = JSON.parse(rowError.error_json) as { code: string; message: string }
  assert.equal(storedError.code, 'PATH_NOT_ALLOWED')
  assert.ok(storedError.message.length <= 1_000)
  assert.ok(!storedError.message.includes('ERR_SECRET'))
  const itemError = toolItemFor(harness.items(), rowError.id)
  assert.equal(itemError.payload.state, 'failed')
  assert.equal(itemError.payload.error.code, 'PATH_NOT_ALLOWED')
  assert.ok(!itemError.payload.error.message.includes('ERR_SECRET'))
  assert.ok(!itemError.body.includes('ERR_SECRET'))
  assert.ok(itemError.payload.finishedAt)

  mode = 'generic-error'
  const genericFailure = await harness.gateway.callTool(session.token, 'tool_execute', {})
  assert.equal(genericFailure.isError, true)
  assert.match(genericFailure.content[0]!.text, /^\[TOOL_FAILED\] /)
  assert.ok(!genericFailure.content[0]!.text.includes('GENERIC_SECRET'))
  assert.ok(genericFailure.content[0]!.text.length <= 1_000)

  mode = 'string-error'
  const stringFailure = await harness.gateway.callTool(session.token, 'tool_execute', {})
  assert.equal(stringFailure.isError, true)
  assert.match(stringFailure.content[0]!.text, /^\[TOOL_FAILED\] /)
  assert.ok(!stringFailure.content[0]!.text.includes('STRING_SECRET'))
})

test('gateway recoverStaleToolCalls marks leftover awaiting/running rows canceled with INTERRUPTED and syncs items', async (context) => {
  const db = new RelayDatabase(':memory:')
  context.after(() => db.close())
  const events = new EventBus(db)
  const journal = new ConversationJournal(db, events)
  const cid = makeId('CNV')
  const now = nowIso()
  db.prepare(
    `INSERT INTO work_conversations(id, code, title, title_en, kind, state, revision, created_at, updated_at)
     VALUES (?, ?, '恢复测试', 'Recovery test', 'solo', 'active', 0, ?, ?)`,
  ).run(cid, cid, now, now)
  const createGateway = () =>
    new SessionToolGateway({
      db,
      journal,
      baseUrl: 'http://127.0.0.1:4080',
      definitions: toolDefinitions(),
      executor: { execute: async () => ({ ok: true }) },
    })
  // First instance ensures the additive schema exists, simulating a previous
  // process that left rows behind.
  const schemaGateway = createGateway()
  const insert = db.prepare(
    `INSERT INTO studio_tool_calls(
      id, cid, generation_id, turn_id, item_id, tool_name, title, category, state,
      permission_mode, approval_required, decision, reason, args_json, args_sha256,
      result_preview, error_json, duration_ms, created_at, updated_at, decided_at, finished_at
    ) VALUES (?, ?, 'GEN-OLD', 'TURN-OLD', ?, ?, ?, 'edit', ?, 'ask', ?, ?, NULL, ?, ?, NULL, NULL, NULL, ?, ?, NULL, NULL)`,
  )
  const awaitingId = 'TOOL-awaiting'
  const runningId = 'TOOL-running'
  const completedId = 'TOOL-completed'
  insert.run(
    awaitingId,
    cid,
    null,
    'tool_edit',
    'Edit file',
    'awaiting_approval',
    1,
    null,
    '{"path":"a.ts"}',
    'sha-a',
    now,
    now,
  )
  insert.run(
    runningId,
    cid,
    null,
    'tool_execute',
    'Run command',
    'running',
    0,
    'auto',
    '{"cmd":"npm test"}',
    'sha-b',
    now,
    now,
  )
  insert.run(
    completedId,
    cid,
    null,
    'tool_read',
    'Read file',
    'completed',
    0,
    'auto',
    '{"path":"README.md"}',
    'sha-c',
    now,
    now,
  )
  db.prepare(
    `UPDATE studio_tool_calls SET result_preview = 'done', finished_at = ? WHERE id = ?`,
  ).run(now, completedId)
  const oldItem = journal.appendItem(cid, {
    kind: 'activity',
    sourceType: 'studio_tool',
    sourceId: awaitingId,
    sourceKey: `studio:tool-call:${awaitingId}`,
    authorRef: 'system',
    body: 'Edit file',
    payload: {
      callId: awaitingId,
      name: 'tool_edit',
      tool: 'studio_tool_edit',
      title: 'Edit file',
      category: 'edit',
      state: 'awaiting_approval',
      permissionMode: 'ask',
      approvalRequired: true,
      decision: null,
      summary: 'Edit file',
      argsPreview: '{"path":"a.ts"}',
    },
    emit: false,
  })
  db.prepare('UPDATE studio_tool_calls SET item_id = ? WHERE id = ?').run(oldItem.id, awaitingId)

  try {
    // Constructing the gateway runs stale recovery at initialization.
    const gateway = createGateway()
    try {
      const rowA = db.prepare('SELECT * FROM studio_tool_calls WHERE id = ?').get(awaitingId) as any
      const rowB = db.prepare('SELECT * FROM studio_tool_calls WHERE id = ?').get(runningId) as any
      const rowC = db.prepare('SELECT * FROM studio_tool_calls WHERE id = ?').get(completedId) as any
      for (const row of [rowA, rowB]) {
        assert.equal(row.state, 'canceled')
        assert.equal(JSON.parse(row.error_json).code, 'INTERRUPTED')
        assert.ok(row.finished_at)
        assert.ok(Number.isFinite(row.duration_ms) && row.duration_ms >= 0)
        assert.match(row.result_preview, /INTERRUPTED/)
      }
      assert.equal(rowC.state, 'completed')
      assert.equal(rowC.error_json, null)
      assert.equal(rowC.result_preview, 'done')

      const items = journal.listItems(cid, { limit: 50 }).items
      const awaitingItem = items.find((item) => item.sourceKey === `studio:tool-call:${awaitingId}`)!
      assert.equal(awaitingItem.payload.state, 'canceled')
      assert.equal((awaitingItem.payload.error as any).code, 'INTERRUPTED')
      assert.ok(awaitingItem.payload.finishedAt)
      assert.ok((awaitingItem.payload.resultPreview as string).includes('INTERRUPTED'))
      assert.equal(awaitingItem.payload.callId, awaitingId)
      assert.equal(awaitingItem.payload.permissionMode, 'ask')
      assert.equal(awaitingItem.payload.approvalRequired, true)
      assert.equal(items.some((item) => item.sourceKey === `studio:tool-call:${runningId}`), false)
      assert.equal(gateway.recoverStaleToolCalls(), 0)
    } finally {
      await gateway.shutdown()
    }
  } finally {
    await schemaGateway.shutdown()
  }
})

interface BridgeClient {
  child: ChildProcess
  send: (message: unknown) => void
  request: (id: number, method: string, params?: unknown) => Promise<any>
  waitMessage: (predicate: (msg: any) => boolean, timeoutMs?: number) => Promise<any>
  waitExit: (timeoutMs?: number) => Promise<{ code: number | null; signal: NodeJS.Signals | null }>
  endInput: () => void
  kill: () => void
  stdoutRaw: () => string
  stderrRaw: () => string
  invalidLines: () => string[]
}

function createBridgeClient(
  endpoint: string | undefined,
  extraEnv: Record<string, string | undefined> = {},
): BridgeClient {
  const env: NodeJS.ProcessEnv = { ...process.env }
  if (endpoint === undefined) delete env.MATRIX_STUDIO_TOOL_ENDPOINT
  else env.MATRIX_STUDIO_TOOL_ENDPOINT = endpoint
  for (const [name, value] of Object.entries(extraEnv)) {
    if (value === undefined) delete env[name]
    else env[name] = value
  }
  const child = spawn(process.execPath, [BRIDGE_SOURCE], {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  let stdoutRaw = ''
  let stderrRaw = ''
  let buffer = ''
  const messages: any[] = []
  const invalidLines: string[] = []
  const waiters: Array<{
    predicate: (message: any) => boolean
    resolve: (message: any) => void
    reject: (error: Error) => void
    timer: NodeJS.Timeout
  }> = []
  const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve) => {
      child.once('exit', (code, signal) => resolve({ code, signal }))
    },
  )
  const dispatch = (message: any) => {
    for (let index = 0; index < waiters.length; index += 1) {
      const waiter = waiters[index]!
      if (waiter.predicate(message)) {
        waiters.splice(index, 1)
        clearTimeout(waiter.timer)
        waiter.resolve(message)
        index -= 1
      }
    }
  }
  child.stdout!.setEncoding('utf8')
  child.stdout!.on('data', (chunk: string) => {
    stdoutRaw += chunk
    buffer += chunk
    for (;;) {
      const newline = buffer.indexOf('\n')
      if (newline < 0) break
      const line = buffer.slice(0, newline)
      buffer = buffer.slice(newline + 1)
      if (!line.trim()) continue
      try {
        const parsed = JSON.parse(line)
        messages.push(parsed)
        dispatch(parsed)
      } catch {
        invalidLines.push(line)
      }
    }
  })
  child.stderr!.setEncoding('utf8')
  child.stderr!.on('data', (chunk: string) => {
    stderrRaw += chunk
  })
  child.stdin!.on('error', () => {})
  const send = (message: unknown) => {
    child.stdin!.write(`${JSON.stringify(message)}\n`)
  }
  const waitMessage = (predicate: (message: any) => boolean, timeoutMs = 5_000): Promise<any> => {
    const existingIndex = messages.findIndex(predicate)
    if (existingIndex >= 0) {
      const [existing] = messages.splice(existingIndex, 1)
      return Promise.resolve(existing)
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = waiters.findIndex((entry) => entry.timer === timer)
        if (index >= 0) waiters.splice(index, 1)
        reject(new Error(`Timed out waiting for bridge response; stderr=${stderrRaw}`))
      }, timeoutMs)
      waiters.push({ predicate, resolve, reject, timer })
    })
  }
  const request = (id: number, method: string, params?: unknown) => {
    send({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) })
    return waitMessage((message) => message.id === id)
  }
  const waitExit = async (timeoutMs = 4_000) => {
    let timer: NodeJS.Timeout | undefined
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // ignore
        }
        reject(new Error(`Bridge did not exit; stderr=${stderrRaw}`))
      }, timeoutMs)
    })
    try {
      return await Promise.race([exitPromise, timeout])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
  return {
    child,
    send,
    request,
    waitMessage,
    waitExit,
    endInput: () => child.stdin!.end(),
    kill: () => {
      try {
        child.kill()
      } catch {
        // ignore
      }
    },
    stdoutRaw: () => stdoutRaw,
    stderrRaw: () => stderrRaw,
    invalidLines: () => invalidLines,
  }
}

async function readRequestBody(request: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  return Buffer.concat(chunks).toString('utf8')
}

test('tool-mcp-bridge subprocess speaks JSON-RPC over stdio, proxies HTTP without leaking secrets, and exits on stdin close', async (context) => {
  const token = 'BRIDGE_SECRET_TOKEN_789'
  const requests: Array<{ method: string; url: string; body: any }> = []
  let hangRequestSeen: (() => void) | undefined
  let hangRequestClosed: (() => void) | undefined
  const hangSeen = new Promise<void>((resolve) => {
    hangRequestSeen = resolve
  })
  const hangClosed = new Promise<void>((resolve) => {
    hangRequestClosed = resolve
  })
  let hungClosed = false
  const server = http.createServer(async (request, response) => {
    const url = request.url ?? ''
    const rawBody = await readRequestBody(request).catch(() => '')
    let parsedBody: any = null
    try {
      parsedBody = rawBody ? JSON.parse(rawBody) : null
    } catch {
      parsedBody = rawBody
    }
    requests.push({ method: request.method ?? '', url, body: parsedBody })
    const prefix = `/api/v1/studio/tool-bridge/${token}`
    if (request.method === 'GET' && url === `${prefix}/tools`) {
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(
        JSON.stringify({
          tools: [
            {
              name: 'get_overview',
              title: '概览',
              description: '读取当前会话概览',
              inputSchema: { type: 'object', properties: {} },
            },
            { name: '', title: 'invalid' },
          ],
        }),
      )
      return
    }
    if (request.method === 'POST' && url === `${prefix}/call`) {
      if (parsedBody?.name === 'get_overview') {
        response.writeHead(200, { 'Content-Type': 'application/json' })
        response.end(
          JSON.stringify({
            content: [{ type: 'text', text: JSON.stringify({ ok: true, echo: parsedBody }) }],
            isError: false,
          }),
        )
        return
      }
      if (parsedBody?.name === 'fail_tool') {
        response.writeHead(200, { 'Content-Type': 'application/json' })
        response.end(
          JSON.stringify({
            content: [{ type: 'text', text: '[DENIED] 用户拒绝' }],
            isError: true,
          }),
        )
        return
      }
      if (parsedBody?.name === 'http_error') {
        response.writeHead(503, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({ ok: false }))
        return
      }
      if (parsedBody?.name === 'hang') {
        hangRequestSeen?.()
        request.on('close', () => {
          hungClosed = true
          hangRequestClosed?.()
        })
        response.on('close', () => {
          hungClosed = true
          hangRequestClosed?.()
        })
        // Intentionally never respond.
        return
      }
    }
    response.writeHead(404, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify({ ok: false }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  context.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  const port = (server.address() as AddressInfo).port
  const base = `http://127.0.0.1:${port}`
  const endpoint = `${base}/api/v1/studio/tool-bridge/${token}`
  const client = createBridgeClient(endpoint)
  context.after(() => client.kill())

  const init = await client.request(1, 'initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'bridge-test', version: '1.0.0' },
  })
  assert.equal(init.result.protocolVersion, '2025-03-26')
  assert.deepEqual(init.result.capabilities, { tools: { listChanged: false } })
  assert.equal(init.result.serverInfo.name, 'matrix-studio-session-tools')
  assert.equal(typeof init.result.serverInfo.version, 'string')
  assert.equal(typeof init.result.instructions, 'string')
  assert.ok(!JSON.stringify(init).includes(token))

  const fallbackInit = await client.request(2, 'initialize', {
    protocolVersion: '1999-01-01',
  })
  assert.equal(fallbackInit.result.protocolVersion, '2025-06-18')

  client.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
  const ping = await client.request(3, 'ping')
  assert.deepEqual(ping.result, {})

  const listed = await client.request(4, 'tools/list')
  assert.deepEqual(listed.result.tools, [
    {
      name: 'get_overview',
      title: '概览',
      description: '读取当前会话概览',
      inputSchema: { type: 'object', properties: {} },
    },
  ])

  const called = await client.request(5, 'tools/call', {
    name: 'get_overview',
    arguments: { path: 'x' },
  })
  assert.deepEqual(called.result, {
    content: [
      {
        type: 'text',
        text: JSON.stringify({ ok: true, echo: { name: 'get_overview', arguments: { path: 'x' } } }),
      },
    ],
    isError: false,
  })
  assert.deepEqual(requests.at(-1), {
    method: 'POST',
    url: `/api/v1/studio/tool-bridge/${token}/call`,
    body: { name: 'get_overview', arguments: { path: 'x' } },
  })
  assert.equal(
    requests.find((entry) => entry.method === 'GET' && entry.url.endsWith('/tools'))?.method,
    'GET',
  )

  const failed = await client.request(6, 'tools/call', { name: 'fail_tool', arguments: {} })
  assert.deepEqual(failed.result, {
    content: [{ type: 'text', text: '[DENIED] 用户拒绝' }],
    isError: true,
  })

  const httpError = await client.request(7, 'tools/call', { name: 'http_error', arguments: {} })
  assert.ok(httpError.error)
  assert.equal(httpError.error.code, -32000)
  assert.match(httpError.error.message, /HTTP 503/)
  assert.ok(!JSON.stringify(httpError).includes(token))
  assert.ok(!JSON.stringify(httpError).includes(String(port)))

  const badName = await client.request(8, 'tools/call', { arguments: {} })
  assert.equal(badName.error.code, -32602)
  const badArgs = await client.request(9, 'tools/call', { name: 'get_overview', arguments: [] })
  assert.equal(badArgs.error.code, -32602)
  const unknown = await client.request(10, 'unknown/method')
  assert.equal(unknown.error.code, -32601)

  client.child.stdin!.write('not-json\n')
  const parseError = await client.waitMessage((message) => message?.error?.code === -32700)
  assert.equal(parseError.id, null)

  // In-flight call aborts when stdin closes and the child exits cleanly.
  client.send({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'hang', arguments: {} } })
  await hangSeen
  client.endInput()
  const exit = await client.waitExit(3_000)
  assert.equal(exit.code, 0)
  await Promise.race([hangClosed, delay(1_500)])
  assert.equal(hungClosed, true)
  assert.ok(!client.stdoutRaw().includes(token))
  assert.ok(!client.stdoutRaw().includes(base))
  assert.ok(!client.stderrRaw().includes(token))
  assert.ok(!client.stderrRaw().includes(base))
  assert.deepEqual(client.invalidLines(), [])
  const stdoutLines = client
    .stdoutRaw()
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  for (const line of stdoutLines) {
    assert.doesNotThrow(() => JSON.parse(line), `stdout must contain only JSON-RPC lines: ${line}`)
  }
})

test('tool-mcp-bridge reports missing endpoint gracefully without printing secrets', async (context) => {
  const client = createBridgeClient(undefined, {
    MATRIX_STUDIO_KEY_INHERITED: 'inherited-secret',
  })
  context.after(() => client.kill())
  const init = await client.request(1, 'initialize', { protocolVersion: '2024-11-05' })
  assert.equal(init.result.protocolVersion, '2024-11-05')
  const list = await client.request(2, 'tools/list')
  assert.ok(list.error)
  assert.equal(list.error.code, -32000)
  assert.ok(!JSON.stringify(list).includes('inherited-secret'))
  client.endInput()
  const exit = await client.waitExit(3_000)
  assert.equal(exit.code, 0)
})

test('session tool routes serve tools/call, enforce token/body validation and operator idempotent decisions', async (context) => {
  const root = makeTempDir('relay-studio-tool-routes-')
  const instance = await createTestApp(root)
  const bridgeApp = Fastify({ logger: false })
  // The real catalog executes tools by injecting internal REST requests; stub
  // the read routes get_overview calls so the route test stays self-contained.
  bridgeApp.get('/api/v1/projects', async () => ({ ok: true, data: { items: [] } }))
  bridgeApp.get('/api/v1/studio/spaces', async () => ({
    ok: true,
    data: { items: [], nextCursor: null },
  }))
  bridgeApp.get('/api/v1/studio/targets', async () => ({
    ok: true,
    data: { items: [], nextCursor: null, catalogRevision: 1 },
  }))
  bridgeApp.get('/api/v1/studio/workflows', async () => ({
    ok: true,
    data: { items: [], nextCursor: null },
  }))
  bridgeApp.get('/api/v1/studio/automations', async () => ({
    ok: true,
    data: { items: [], nextCursor: null },
  }))
  bridgeApp.addHook('onRequest', async (request) => {
    const role = request.headers['x-test-role']
    if (role === 'agent' || role === 'operator') {
      request.relayAuth = { role, token: '' }
    }
  })
  bridgeApp.setErrorHandler((error, _request, reply) => {
    if (error instanceof ApiError) {
      return reply.code(error.statusCode).send({
        ok: false,
        error: {
          code: error.code,
          message: error.message,
          messageEn: error.messageEn,
          ...(error.details !== undefined ? { details: error.details } : {}),
        },
      })
    }
    return reply.code(500).send({
      ok: false,
      error: { code: 'INTERNAL_ERROR', message: error instanceof Error ? error.message : String(error) },
    })
  })
  const gateway = registerStudioSessionToolRoutes(bridgeApp, instance.services, '/api/v1', {
    baseUrl: 'http://127.0.0.1:4080',
    approvalTimeoutMs: 5_000,
  })
  context.after(async () => {
    await bridgeApp.close()
    await instance.close()
  })
  await bridgeApp.ready()
  const conversation = await instance.services.studio.createConversation({ title: '工具路由测试' })
  const cid = conversation.conversation.id
  const session = gateway.createSession({
    generationId: 'GEN-ROUTE',
    conversationId: cid,
    turnId: 'TURN-ROUTE',
    projectIds: [],
    permissionMode: 'ask',
  })
  const token = session.token
  assert.equal(
    session.endpoint,
    `http://127.0.0.1:4080/api/v1/studio/tool-bridge/${token}`,
  )
  assert.ok(instance.services.studio.journal)

  const invalidTokenList = await bridgeApp.inject({
    method: 'GET',
    url: '/api/v1/studio/tool-bridge/not-a-valid-token/tools',
  })
  assert.equal(invalidTokenList.statusCode, 404)
  const invalidTokenCall = await bridgeApp.inject({
    method: 'POST',
    url: '/api/v1/studio/tool-bridge/not-a-valid-token/call',
    payload: { name: 'get_overview', arguments: {} },
  })
  assert.equal(invalidTokenCall.statusCode, 404)
  assert.ok(!invalidTokenCall.body.includes('not-a-valid-token'))

  const listed = await bridgeApp.inject({
    method: 'GET',
    url: `/api/v1/studio/tool-bridge/${token}/tools`,
  })
  assert.equal(listed.statusCode, 200, listed.body)
  const bodyList = listed.json() as { tools: Array<Record<string, unknown>> }
  assert.ok(Array.isArray(bodyList.tools) && bodyList.tools.length > 0)
  const overviewDefinition = bodyList.tools.find((tool) => tool.name === 'get_overview')
  assert.ok(overviewDefinition)
  assert.deepEqual(Object.keys(overviewDefinition).sort(), [
    'description',
    'inputSchema',
    'name',
    'title',
  ])
  assert.equal(overviewDefinition.category, undefined)

  const invalidBodies: unknown[] = [
    {},
    { name: '' },
    { name: 'get_overview', arguments: [] },
    { name: 'get_overview', arguments: null },
    { name: 'get_overview', extra: true },
    [],
  ]
  for (const payload of invalidBodies) {
    const response = await bridgeApp.inject({
      method: 'POST',
      url: `/api/v1/studio/tool-bridge/${token}/call`,
      payload: payload as any,
    })
    assert.equal(response.statusCode, 400, `payload ${JSON.stringify(payload)}: ${response.body}`)
  }

  const readCall = await bridgeApp.inject({
    method: 'POST',
    url: `/api/v1/studio/tool-bridge/${token}/call`,
    payload: { name: 'get_overview', arguments: {} },
  })
  assert.equal(readCall.statusCode, 200, readCall.body)
  const readResult = readCall.json() as any
  assert.equal(readResult.isError, false, readCall.body)
  assert.equal(readResult.content[0].type, 'text')
  assert.ok(readResult.content[0].text.length > 2)
  const overviewRow = instance.services.db
    .prepare("SELECT * FROM studio_tool_calls WHERE cid = ? AND tool_name = 'get_overview'")
    .get(cid) as any
  assert.equal(overviewRow.state, 'completed')
  assert.equal(overviewRow.decision, 'auto')

  const unknownCall = await bridgeApp.inject({
    method: 'POST',
    url: `/api/v1/studio/tool-bridge/${token}/call`,
    payload: { name: 'unknown_route_tool', arguments: { password: 'ROUTE_SECRET' } },
  })
  assert.equal(unknownCall.statusCode, 200)
  const unknownResult = unknownCall.json() as any
  assert.equal(unknownResult.isError, true)
  assert.match(unknownResult.content[0].text, /^\[TOOL_NOT_FOUND\]/)
  const unknownRow = instance.services.db
    .prepare("SELECT * FROM studio_tool_calls WHERE cid = ? AND tool_name = 'unknown_route_tool'")
    .get(cid) as any
  assert.equal(unknownRow.state, 'failed')
  assert.ok(!unknownRow.args_json.includes('ROUTE_SECRET'))

  const pendingCall = bridgeApp.inject({
    method: 'POST',
    url: `/api/v1/studio/tool-bridge/${token}/call`,
    payload: {
      name: 'write_file',
      arguments: { path: 'a.txt', content: 'hello', expectedSha256: '0'.repeat(64) },
    },
  })
  const pendingRow = await waitFor(() => {
    const row = instance.services.db
      .prepare("SELECT * FROM studio_tool_calls WHERE cid = ? AND tool_name = 'write_file'")
      .get(cid) as any
    return row && row.state === 'awaiting_approval' && row
  })
  const decisionUrl = `/api/v1/studio/conversations/${cid}/tool-calls/${pendingRow.id}/decision`
  const agentDenied = await bridgeApp.inject({
    method: 'POST',
    url: decisionUrl,
    headers: { 'idempotency-key': 'route-agent-denied-1', 'x-test-role': 'agent' },
    payload: { decision: 'approve' },
  })
  assert.equal(agentDenied.statusCode, 403, agentDenied.body)
  const missingKey = await bridgeApp.inject({
    method: 'POST',
    url: decisionUrl,
    headers: { 'x-test-role': 'operator' },
    payload: { decision: 'approve' },
  })
  assert.equal(missingKey.statusCode, 400)
  const badDecision = await bridgeApp.inject({
    method: 'POST',
    url: decisionUrl,
    headers: { 'idempotency-key': 'route-bad-decision-1', 'x-test-role': 'operator' },
    payload: { decision: 'maybe' },
  })
  assert.equal(badDecision.statusCode, 400)
  const extraDecisionField = await bridgeApp.inject({
    method: 'POST',
    url: decisionUrl,
    headers: { 'idempotency-key': 'route-extra-field-1', 'x-test-role': 'operator' },
    payload: { decision: 'approve', extra: true },
  })
  assert.equal(extraDecisionField.statusCode, 400)
  const wrongConversation = await bridgeApp.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/CNV-other/tool-calls/${pendingRow.id}/decision`,
    headers: { 'idempotency-key': 'route-wrong-cid-1', 'x-test-role': 'operator' },
    payload: { decision: 'approve' },
  })
  assert.equal(wrongConversation.statusCode, 404)
  assert.equal(
    (
      instance.services.db
        .prepare('SELECT state FROM studio_tool_calls WHERE id = ?')
        .get(pendingRow.id) as any
    ).state,
    'awaiting_approval',
  )

  const approvePayload = { decision: 'approve', reason: '允许写入该文件' }
  const approveHeaders = { 'idempotency-key': 'route-approve-1', 'x-test-role': 'operator' }
  const approved = await bridgeApp.inject({
    method: 'POST',
    url: decisionUrl,
    headers: approveHeaders,
    payload: approvePayload,
  })
  assert.equal(approved.statusCode, 200, approved.body)
  const approvedBody = approved.json()
  assert.equal(approvedBody.ok, true)
  assert.deepEqual(approvedBody.data.toolCall, {
    id: pendingRow.id,
    state: 'running',
    decision: 'approved',
  })
  const replayed = await bridgeApp.inject({
    method: 'POST',
    url: decisionUrl,
    headers: approveHeaders,
    payload: approvePayload,
  })
  assert.equal(replayed.statusCode, 200)
  assert.deepEqual(replayed.json(), approvedBody)
  const reusedKey = await bridgeApp.inject({
    method: 'POST',
    url: decisionUrl,
    headers: approveHeaders,
    payload: { decision: 'deny' },
  })
  assert.equal(reusedKey.statusCode, 409)
  assert.equal(reusedKey.json().error.code, 'IDEMPOTENCY_KEY_REUSED')

  const writeResponse = await pendingCall
  assert.equal(writeResponse.statusCode, 200, writeResponse.body)
  const writeResult = writeResponse.json() as any
  assert.ok(Array.isArray(writeResult.content))
  assert.equal(typeof writeResult.isError, 'boolean')
  const terminalRow = await waitFor(() => {
    const row = instance.services.db
      .prepare('SELECT * FROM studio_tool_calls WHERE id = ?')
      .get(pendingRow.id) as any
    return row && (row.state === 'completed' || row.state === 'failed') && row
  })
  assert.equal(terminalRow.decision, 'approved')
  assert.ok(terminalRow.decided_at)
  assert.ok(terminalRow.finished_at)

  const duplicateDecision = await bridgeApp.inject({
    method: 'POST',
    url: decisionUrl,
    headers: { 'idempotency-key': 'route-approve-2', 'x-test-role': 'operator' },
    payload: { decision: 'approve' },
  })
  assert.equal(duplicateDecision.statusCode, 409)
  assert.equal(duplicateDecision.json().error.code, 'TOOL_CALL_NOT_PENDING')

  const denyCall = bridgeApp.inject({
    method: 'POST',
    url: `/api/v1/studio/tool-bridge/${token}/call`,
    payload: { name: 'delete_entry', arguments: { path: 'missing.txt' } },
  })
  const denyRow = await waitFor(() => {
    const row = instance.services.db
      .prepare("SELECT * FROM studio_tool_calls WHERE cid = ? AND tool_name = 'delete_entry'")
      .get(cid) as any
    return row && row.state === 'awaiting_approval' && row
  })
  const denied = await bridgeApp.inject({
    method: 'POST',
    url: `/api/v1/studio/conversations/${cid}/tool-calls/${denyRow.id}/decision`,
    headers: { 'idempotency-key': 'route-deny-1', 'x-test-role': 'operator' },
    payload: { decision: 'deny', reason: '不需要删除' },
  })
  assert.equal(denied.statusCode, 200, denied.body)
  assert.deepEqual(denied.json().data.toolCall, {
    id: denyRow.id,
    state: 'denied',
    decision: 'denied',
  })
  const deniedResult = await denyCall
  assert.equal(deniedResult.statusCode, 200)
  const deniedBody = deniedResult.json() as any
  assert.equal(deniedBody.isError, true)
  assert.match(deniedBody.content[0].text, /^\[TOOL_DENIED\]/)
})

function allowOpencodeCliGate(context: { after: (fn: () => unknown) => void }): void {
  const previous = process.env.RELAY_OPENCODE_COMMAND
  process.env.RELAY_OPENCODE_COMMAND = process.execPath
  context.after(() => {
    if (previous === undefined) delete process.env.RELAY_OPENCODE_COMMAND
    else process.env.RELAY_OPENCODE_COMMAND = previous
  })
}

function routeKey(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2)}`
}

test('worker creates a frozen tool session for OpenCode Go, passes toolSession to adapter, closes it on success/failure, and maps init errors', async (context) => {
  allowOpencodeCliGate(context)
  const root = makeTempDir('relay-studio-tool-worker-')
  const instance = await createTestApp(root)
  await instance.services.studio.worker.close()
  context.after(async () => {
    await instance.close()
  })
  const app = instance.app
  const db = instance.services.db
  const sessions: Array<Parameters<StudioToolRuntimePort['createSession']>[0]> = []
  const closed: Array<{ token: string; reason?: string }> = []
  let sessionCounter = 0
  let failCreate = false
  const runtime: StudioToolRuntimePort = {
    createSession(input) {
      if (failCreate) throw new Error('runtime bootstrap failed')
      sessions.push(input)
      sessionCounter += 1
      return {
        token: `tok-${sessionCounter}`,
        endpoint: `http://127.0.0.1:9/api/v1/studio/tool-bridge/tok-${sessionCounter}`,
        permissionMode: input.permissionMode,
      }
    },
    closeSession(token, reason) {
      closed.push({ token, ...(reason !== undefined ? { reason } : {}) })
    },
  }
  const requests: ReplyAdapterRequest[] = []
  let adapterCalls = 0
  let failAdapter = false
  const spy: ReplyAdapter = {
    name: 'opencode-go-tool-spy',
    async generate(request, _signal, onDelta) {
      requests.push(request)
      adapterCalls += 1
      if (failAdapter) {
        throw new ReplyAdapterError('OPENCODE_CLI_FAILED', '本机 OpenCode 生成失败。', false)
      }
      const text = `TOOL-REPLY-${adapterCalls}`
      await onDelta(text)
      return {
        text,
        requestId: `spy-${adapterCalls}`,
        usage: {
          inputTokens: 10,
          outputTokens: 3,
          cachedInputTokens: 0,
          generationMs: 1,
          contextWindow: request.model.contextWindow ?? null,
          source: 'provider',
        },
      }
    },
  }
  const worker = new StudioGenerationWorker({
    db,
    events: instance.services.events,
    journal: instance.services.studio.journal,
    opencodeGoAdapter: spy,
  })
  worker.setToolRuntime(runtime)
  worker.start()
  context.after(async () => {
    await worker.close()
  })

  const created = await app.inject({
    method: 'POST',
    url: '/api/v1/studio/conversations',
    headers: { 'idempotency-key': routeKey('create') },
    payload: { title: '工具会话测试' },
  })
  assert.equal(created.statusCode, 201, created.body)
  const cid = created.json().data.conversation.id as string
  db.prepare(
    `INSERT INTO studio_session_permissions(cid, mode, updated_at)
     VALUES (?, 'full_access', ?)
     ON CONFLICT(cid) DO UPDATE SET mode = excluded.mode, updated_at = excluded.updated_at`,
  ).run(cid, nowIso())

  const submit = async (clientId: string, revision: number, target: Record<string, unknown>, body: string) => {
    const response = await app.inject({
      method: 'POST',
      url: `/api/v1/studio/conversations/${cid}/inputs`,
      headers: { 'idempotency-key': routeKey('input') },
      payload: {
        expectedConversationRevision: revision,
        input: { clientId, body, target, route: 'reply', projectIds: [] },
      },
    })
    assert.ok(response.statusCode < 400, response.body)
    return response.json().data.receipt
  }
  const waitGeneration = async (clientId: string, states: string[], timeoutMs = 15_000) => {
    const deadline = Date.now() + timeoutMs
    let body = ''
    while (Date.now() < deadline) {
      const response = await app.inject({
        method: 'GET',
        url: `/api/v1/studio/conversations/${cid}/receipts?clientId=${encodeURIComponent(clientId)}`,
      })
      body = response.body
      if (response.statusCode === 200) {
        const data = response.json().data
        if (data.generation && states.includes(data.generation.state)) return data
      }
      await delay(20)
    }
    assert.fail(`Timed out waiting for ${clientId} -> ${states.join('/')}; last=${body}`)
  }
  const fixedTarget = { kind: 'model', id: OPENCODE_GO_MODEL_ID, version: 1 }

  const firstReceipt = await submit('tool-1', 0, fixedTarget, '请调用工具完成任务')
  const first = await waitGeneration('tool-1', ['completed'])
  assert.equal(first.generation.state, 'completed')
  assert.equal(requests.length, 1)
  assert.deepEqual(requests[0]!.toolSession, {
    endpoint: 'http://127.0.0.1:9/api/v1/studio/tool-bridge/tok-1',
    permissionMode: 'full_access',
  })
  assert.equal(sessions.length, 1)
  assert.deepEqual(sessions[0], {
    generationId: firstReceipt.generationId,
    conversationId: cid,
    turnId: firstReceipt.turnId,
    projectIds: [],
    permissionMode: 'full_access',
    target: fixedTarget,
  })
  assert.deepEqual(closed, [{ token: 'tok-1', reason: 'generation_finished' }])
  // The tool endpoint must never be persisted in generation state/items.
  const storedGeneration = db
    .prepare('SELECT usage_json, error_json, provider_request_id FROM studio_generations WHERE id = ?')
    .get(firstReceipt.generationId) as any
  assert.ok(!JSON.stringify(storedGeneration).includes('tok-1'))
  const toolItems = instance.services.db
    .prepare("SELECT payload_json FROM work_conversation_items WHERE work_conversation_id = ? AND source_type = 'studio_tool'")
    .all(cid)
  assert.equal(toolItems.length, 0)

  failAdapter = true
  const secondReceipt = await submit('tool-2', 1, fixedTarget, '第二次会失败')
  const second = await waitGeneration('tool-2', ['failed'])
  assert.equal(second.generation.state, 'failed')
  assert.equal(requests.length, 2)
  assert.deepEqual(requests[1]!.toolSession, {
    endpoint: 'http://127.0.0.1:9/api/v1/studio/tool-bridge/tok-2',
    permissionMode: 'full_access',
  })
  assert.deepEqual(closed, [
    { token: 'tok-1', reason: 'generation_finished' },
    { token: 'tok-2', reason: 'generation_finished' },
  ])

  // Other models (fixture) never create tool sessions even when a runtime exists.
  failAdapter = false
  await submit('tool-fixture', 2, { kind: 'model', id: 'mdl-chat', version: 1 }, '普通演示')
  const fixture = await waitGeneration('tool-fixture', ['completed'])
  assert.equal(fixture.generation.state, 'completed')
  assert.equal(sessions.length, 2)
  assert.equal(closed.length, 2)

  // A createSession failure surfaces as a real failed generation.
  failCreate = true
  const callsBefore = adapterCalls
  await submit('tool-init-fail', 3, fixedTarget, '初始化失败')
  const initFailed = await waitGeneration('tool-init-fail', ['failed'])
  assert.equal(initFailed.generation.error.code, 'TOOL_SESSION_FAILED')
  assert.match(initFailed.generation.error.message, /runtime bootstrap failed/)
  assert.equal(initFailed.generation.error.retryable, false)
  assert.equal(adapterCalls, callsBefore)
  assert.equal(sessions.length, 2)
  assert.equal(closed.length, 2)
})
