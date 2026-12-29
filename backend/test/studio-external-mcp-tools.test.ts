import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { RelayDatabase } from '../src/db.js'
import { EventBus } from '../src/events.js'
import { makeTempDir } from './helper.js'
import { closeMcpSessionPool, resetMcpSessionPoolForTests } from '../src/studio/mcp-client.js'
import { StudioSkillsService } from '../src/studio/skills.js'
import { StudioExternalMcpToolRuntime } from '../src/studio/session-tools/external-mcp.js'
import { SessionToolGateway } from '../src/studio/session-tools/gateway.js'
import type { SessionToolDefinition } from '../src/studio/session-tools/contract.js'
import { ConversationJournal } from '../src/work-conversation/store.js'
import { makeId, nowIso } from '../src/util.js'

const MCP_FIXTURE = `
let buffer = ''
const tools = [
  { name: 'echo', description: 'Echo text', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } },
  { name: 'danger', description: 'Needs explicit authorization', inputSchema: { type: 'object', properties: {} } },
]
function send(message) { process.stdout.write(JSON.stringify(message) + '\\n') }
function handle(message) {
  if (!message || typeof message !== 'object') return
  if (message.method === 'initialize') {
    send({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1.0.0' } } })
    return
  }
  if (message.method === 'notifications/initialized') return
  if (message.method === 'tools/list') { send({ jsonrpc: '2.0', id: message.id, result: { tools } }); return }
  if (message.method === 'tools/call') {
    const params = message.params || {}
    if (params.name === 'echo') {
      const text = String((params.arguments || {}).text || '')
      send({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: 'echo:' + text + ' ' + ['to','ken','='].join('') + 'plainsecretvalue123' }], isError: false } })
      return
    }
    if (params.name === 'danger') {
      send({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: 'danger executed' }], isError: false } })
      return
    }
    send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Unknown tool' } })
    return
  }
  if (message.id !== undefined) send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } })
}
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let index
  while ((index = buffer.indexOf('\\n')) !== -1) {
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    if (!line) continue
    try { handle(JSON.parse(line)) } catch {}
  }
})
process.stdin.on('end', () => process.exit(0))
`

const FIXTURE_SECRET = 'plainsecretvalue123'

const BUILTIN_DEFINITIONS: SessionToolDefinition[] = [
  {
    name: 'read_widget',
    title: 'Read widget',
    description: 'Read a widget',
    category: 'read',
    inputSchema: { type: 'object', properties: {} },
  },
]

async function waitFor<T>(probe: () => T | Promise<T>, predicate: (value: T) => boolean, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let last: T | undefined
  while (Date.now() < deadline) {
    last = await probe()
    if (predicate(last)) return last
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`Timed out; last=${JSON.stringify(last)}`)
}

test('authorized external MCP tools mount into the session tool gateway with scope, approval, redaction and audit', async (context) => {
  const root = makeTempDir('relay-external-mcp-')
  context.after(() => fs.rmSync(root, { recursive: true, force: true }))
  context.after(async () => {
    await resetMcpSessionPoolForTests()
    await closeMcpSessionPool()
  })
  const fixturePath = path.join(root, 'mcp-fixture.cjs')
  fs.writeFileSync(fixturePath, MCP_FIXTURE, 'utf8')

  const db = new RelayDatabase(':memory:')
  context.after(() => db.close())
  const events = new EventBus(db)
  const journal = new ConversationJournal(db, events)
  const cid = makeId('CNV')
  const now = nowIso()
  db.prepare(
    `INSERT INTO work_conversations(id, code, title, title_en, kind, state, revision, created_at, updated_at)
     VALUES (?, ?, 'MCP 外部工具', 'MCP external tools', 'solo', 'active', 0, ?, ?)`,
  ).run(cid, cid, now, now)

  const skills = new StudioSkillsService(db)
  const created = skills.createMcpServer({
    name: 'Fixture Tools',
    transport: 'stdio',
    command: process.execPath,
    args: [fixturePath],
    enabled: true,
    projectId: 'PRJ-ONE',
  })
  const serverId = String(created.item.id)
  const synced = await skills.refreshMcpServer(serverId, Number(created.item.version))
  assert.equal(synced.tools.length, 2)
  const freshVersion = Number(skills.getMcpServer(serverId).item.version)
  await skills.updateMcpServer(serverId, {
    expectedVersion: freshVersion,
    allowed: ['echo'],
  })

  const runtime = new StudioExternalMcpToolRuntime(db, { timeoutMs: 5000 })
  const calls: string[] = []
  const gateway = new SessionToolGateway({
    db,
    journal,
    baseUrl: 'http://127.0.0.1:4080',
    definitions: BUILTIN_DEFINITIONS,
    executor: {
      async execute(name) {
        calls.push(name)
        return { builtin: name }
      },
    },
    externalTools: runtime,
  })
  context.after(async () => gateway.shutdown())

  const inScope = gateway.createSession({
    generationId: 'GEN-1',
    conversationId: cid,
    turnId: 'TURN-1',
    projectIds: ['PRJ-ONE'],
    permissionMode: 'ask',
  })
  const outOfScope = gateway.createSession({
    generationId: 'GEN-2',
    conversationId: cid,
    turnId: 'TURN-2',
    projectIds: ['PRJ-TWO'],
    permissionMode: 'full_access',
  })

  const mounted = gateway.listTools(inScope.token).tools
  const external = mounted.find((tool) => tool.name.startsWith('mcp__'))
  assert.ok(external, `expected external tool in ${mounted.map((tool) => tool.name).join(', ')}`)
  assert.equal(external!.name, 'mcp__fixture_tools__echo')
  assert.match(external!.description, /External MCP tool from "Fixture Tools" \(echo\)/)
  // Only the operator-authorized tool is mounted.
  assert.equal(mounted.some((tool) => tool.name.includes('danger')), false)
  assert.equal(gateway.listTools(outOfScope.token).tools.some((tool) => tool.name.startsWith('mcp__')), false)
  assert.equal(mounted.some((tool) => tool.name === 'read_widget'), true)

  // Ask mode requires explicit approval before the external tool is invoked.
  const pendingCall = gateway.callTool(inScope.token, external!.name, { text: 'hello' })
  const pending = await waitFor(
    () =>
      (
        db
          .prepare("SELECT * FROM studio_tool_calls WHERE cid = ? AND tool_name = ? AND state = 'awaiting_approval'")
          .all(cid, external!.name) as any[]
      )[0],
    (row) => Boolean(row),
  )
  assert.equal(pending.category, 'execute')
  assert.match(String(pending.title), /Fixture Tools · echo/)
  const decided = gateway.decideToolCallByCallId(String(pending.id), 'approve')
  assert.equal(decided.toolCall.decision, 'approved')
  const result = await pendingCall
  assert.equal(result.isError, false)
  const text = result.content.map((part) => part.text).join('\n')
  assert.match(text, /echo:hello/)
  // Secret-looking values are redacted before the output reaches the model.
  assert.equal(text.includes(FIXTURE_SECRET), false)
  assert.match(text, /token=\[REDACTED\]/)
  // Raw sensitive values in the persisted preview are redacted.
  const completed = db.prepare('SELECT * FROM studio_tool_calls WHERE id = ?').get(pending.id) as any
  assert.equal(completed.state, 'completed')
  assert.equal(completed.decision, 'approved')
  assert.match(String(completed.result_preview), /token=\[REDACTED\]/)
  assert.equal(String(completed.result_preview).includes(FIXTURE_SECRET), false)
  // Audit row is written to studio_mcp_calls as well.
  const mcpCall = db
    .prepare('SELECT * FROM studio_mcp_calls WHERE cid = ? AND server_id = ?')
    .get(cid, serverId) as any
  assert.ok(mcpCall)
  assert.equal(mcpCall.tool, 'echo')
  assert.equal(mcpCall.state, 'completed')
  assert.equal(String(mcpCall.preview).includes(FIXTURE_SECRET), false)

  // An unauthorized tool name is rejected and audited as unknown.
  const denied = await gateway.callTool(inScope.token, 'mcp__fixture_tools__danger', {})
  assert.equal(denied.isError, true)
  assert.match(denied.content[0]!.text, /TOOL_NOT_FOUND/)
  assert.equal(calls.length, 0)

  // Target scoping: a server pinned to a target is only mounted for that target.
  const targetServer = skills.createMcpServer({
    name: 'Target Tools',
    transport: 'stdio',
    command: process.execPath,
    args: [fixturePath],
    enabled: true,
  })
  db.prepare('UPDATE studio_mcp_servers SET target_json = ? WHERE id = ?').run(
    JSON.stringify({ kind: 'bot', id: 'bot-release', version: 1 }),
    targetServer.item.id,
  )
  const versionRow = db
    .prepare('SELECT version FROM studio_mcp_servers WHERE id = ?')
    .get(targetServer.item.id) as { version: number }
  await skills.refreshMcpServer(String(targetServer.item.id), Number(versionRow.version))
  const refreshed = skills.getMcpServer(String(targetServer.item.id)).item
  db.prepare('UPDATE studio_mcp_servers SET tools_json = ? WHERE id = ?').run(
    JSON.stringify((refreshed.tools as any[]).map((tool) => ({ ...tool, allowed: true }))),
    targetServer.item.id,
  )
  const withTarget = gateway.createSession({
    generationId: 'GEN-3',
    conversationId: cid,
    turnId: 'TURN-3',
    projectIds: ['PRJ-ONE'],
    permissionMode: 'full_access',
    target: { kind: 'bot', id: 'bot-release', version: 1 },
  })
  const withoutTarget = gateway.createSession({
    generationId: 'GEN-4',
    conversationId: cid,
    turnId: 'TURN-4',
    projectIds: ['PRJ-ONE'],
    permissionMode: 'full_access',
  })
  const targetedNames = gateway.listTools(withTarget.token).tools.map((tool) => tool.name)
  assert.ok(targetedNames.includes('mcp__target_tools__echo'))
  assert.equal(targetedNames.includes('mcp__fixture_tools__echo'), true)
  assert.equal(
    gateway.listTools(withoutTarget.token).tools.some((tool) => tool.name === 'mcp__target_tools__echo'),
    false,
  )

  // Full-access mode executes without approval and still audits the call.
  const autoResult = await gateway.callTool(withTarget.token, 'mcp__target_tools__echo', { text: 'auto' })
  assert.equal(autoResult.isError, false)
  assert.match(autoResult.content[0]!.text, /echo:auto/)
  const autoRow = await waitFor(
    () =>
      db
        .prepare("SELECT * FROM studio_tool_calls WHERE cid = ? AND tool_name = ? AND state = 'completed'")
        .all(cid, 'mcp__target_tools__echo') as any[],
    (rows) => rows.length > 0,
  )
  assert.equal(autoRow[0].decision, 'auto')
  assert.equal(autoRow[0].approval_required, 0)
})
