import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import test from 'node:test'
import type { AddressInfo } from 'node:net'
import { createTempGitRepo, createTestApp, makeTempDir } from './helper.js'
import { validateSkillBindings } from '../src/studio/skills.js'

type TestInstance = Awaited<ReturnType<typeof createTestApp>>
type TestApp = TestInstance['app']

const AGENT_TARGET = { kind: 'agent', id: 'ag-qh', version: 1 } as const

function idKey(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2)}`
}

async function inject(
  app: TestApp,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  url: string,
  payload?: unknown,
  keyValue?: string,
) {
  const headers: Record<string, string> = {}
  if (keyValue !== undefined) headers['idempotency-key'] = keyValue
  const options: Record<string, unknown> = { method, url, headers }
  if (payload !== undefined) options.payload = payload
  return app.inject(options as Parameters<TestApp['inject']>[0])
}

async function registerRepo(app: TestApp, root: string, code: string): Promise<{ id: string; code: string }> {
  const repo = createTempGitRepo(root, code.toLowerCase())
  const response = await inject(app, 'POST', '/api/v1/projects', {
    code,
    name: `${code} Repo`,
    path: repo,
    allowedHarnesses: ['PI'],
  })
  assert.equal(response.statusCode, 201, response.body)
  return response.json().data.project
}

async function createConversation(app: TestApp): Promise<{ id: string; revision: number }> {
  const response = await inject(app, 'POST', '/api/v1/studio/conversations', {}, idKey('conv'))
  assert.equal(response.statusCode, 201, response.body)
  return response.json().data.conversation
}

async function attachProjects(
  app: TestApp,
  conversationId: string,
  projectIds: string[],
  expectedConversationRevision: number,
) {
  const response = await inject(
    app,
    'POST',
    `/api/v1/studio/conversations/${conversationId}/projects`,
    {
      expectedConversationRevision,
      projectIds,
      purpose: 'Contract test conversation scope',
    },
    idKey('attach'),
  )
  assert.equal(response.statusCode, 200, response.body)
}

test('Studio skills contract: discovery, source import, bindings and restarts persist in a temp environment', async () => {
  const root = makeTempDir('relay-studio-skills-contract-')
  const first = await createTestApp(root)
  let second: TestInstance | null = null
  try {
    const orders = await registerRepo(first.app, root, 'ORDERS')
    const conversation = await createConversation(first.app)
    await attachProjects(first.app, conversation.id, [orders.id], 0)

    const source = [
      '---',
      'name: contract-import',
      'title: Contract Import',
      'description: Imported skill contract',
      'owner: qa',
      '---',
      'Check the contract and report evidence.',
    ].join('\n')
    const validated = await inject(first.app, 'POST', '/api/v1/studio/skills/validate', {
      source,
      fileName: 'SKILL.md',
    })
    assert.equal(validated.statusCode, 200, validated.body)
    assert.deepEqual(validated.json().data.metadata, { owner: 'qa' })
    assert.equal(validated.json().data.parsed.key, 'contract-import')

    const importedRes = await inject(
      first.app,
      'POST',
      '/api/v1/studio/skills',
      { source, fileName: 'SKILL.md', metadata: { tier: 'core' } },
      idKey('skill-import'),
    )
    assert.equal(importedRes.statusCode, 201, importedRes.body)
    const imported = importedRes.json().data.item
    assert.equal(imported.origin, 'import')
    assert.equal(imported.key, 'contract-import')
    assert.equal(imported.name, 'Contract Import')
    assert.equal(imported.body, 'Check the contract and report evidence.')
    assert.deepEqual(imported.metadata, { owner: 'qa', tier: 'core' })

    const localRes = await inject(
      first.app,
      'POST',
      '/api/v1/studio/skills',
      {
        key: 'contract-local',
        name: 'Contract Local',
        description: 'Project-scoped local skill',
        body: 'Local persisted instructions.',
        projectId: orders.id,
      },
      idKey('skill-local'),
    )
    assert.equal(localRes.statusCode, 201, localRes.body)
    const local = localRes.json().data.item
    assert.equal(local.origin, 'local')
    assert.equal(local.projectId, orders.id)

    const installRes = await inject(
      first.app,
      'POST',
      '/api/v1/studio/skills/install',
      { candidateId: 'cat-api-contract', digest: (
        await inject(first.app, 'GET', '/api/v1/studio/skills/discover')
      ).json().data.items.find((item: { candidateId: string }) => item.candidateId === 'cat-api-contract').digest },
      idKey('skill-install'),
    )
    assert.equal(installRes.statusCode, 201, installRes.body)
    const installed = installRes.json().data.item
    assert.equal(installed.origin, 'import')
    assert.equal(installed.key, 'api-contract')

    const discover = await inject(first.app, 'GET', '/api/v1/studio/skills/discover')
    assert.equal(discover.statusCode, 200, discover.body)
    assert.deepEqual(
      discover.json().data.items.map((item: { key: string }) => item.key),
      ['release-notes'],
    )

    const scoped = await inject(
      first.app,
      'GET',
      `/api/v1/studio/skills?conversationId=${conversation.id}&q=contract`,
    )
    assert.equal(scoped.statusCode, 200, scoped.body)
    const scopedByKey = new Map(
      scoped.json().data.items.map((item: { key: string }) => [item.key, item]),
    ) as Map<string, { available: boolean; reason: string | null }>
    assert.equal(scopedByKey.get('contract-import')?.available, true)
    assert.equal(scopedByKey.get('contract-local')?.available, true)

    const globalOnly = await inject(first.app, 'GET', '/api/v1/studio/skills?q=contract')
    assert.equal(globalOnly.statusCode, 200, globalOnly.body)
    const globalByKey = new Map(
      globalOnly.json().data.items.map((item: { key: string }) => [item.key, item]),
    ) as Map<string, { available: boolean; reason: string | null }>
    assert.equal(globalByKey.get('contract-import')?.available, true)
    assert.equal(globalByKey.get('contract-local')?.available, false)
    assert.equal(globalByKey.get('contract-local')?.reason, 'project_scope')

    assert.doesNotThrow(() =>
      validateSkillBindings(first.services.db, conversation.id, [
        { id: imported.id, key: imported.key, version: imported.version },
        { id: local.id, key: local.key, version: local.version },
      ]),
    )

    await first.close()
    second = await createTestApp(root)

    const persistedList = await inject(second.app, 'GET', '/api/v1/studio/skills')
    assert.equal(persistedList.statusCode, 200, persistedList.body)
    const persistedByKey = new Map(
      persistedList.json().data.items.map((item: { key: string }) => [item.key, item]),
    ) as Map<string, any>
    assert.equal(persistedByKey.get('contract-import')?.origin, 'import')
    assert.equal(persistedByKey.get('contract-local')?.projectId, orders.id)
    assert.equal(persistedByKey.get('api-contract')?.origin, 'import')

    const persistedDetailRes = await inject(
      second.app,
      'GET',
      `/api/v1/studio/skills/${persistedByKey.get('contract-import').id}`,
    )
    assert.equal(persistedDetailRes.statusCode, 200, persistedDetailRes.body)
    const persistedDetail = persistedDetailRes.json().data.item
    assert.equal(persistedDetail.body, 'Check the contract and report evidence.')
    assert.deepEqual(persistedDetail.metadata, { owner: 'qa', tier: 'core' })
    assert.equal(persistedDetail.origin, 'import')

    const persistedDiscover = await inject(second.app, 'GET', '/api/v1/studio/skills/discover')
    assert.equal(persistedDiscover.statusCode, 200, persistedDiscover.body)
    assert.deepEqual(
      persistedDiscover.json().data.items.map((item: { key: string }) => item.key),
      ['release-notes'],
    )
  } finally {
    if (second) await second.close()
    else await first.close().catch(() => undefined)
  }
})

test('Studio MCP contract: configured servers roundtrip real probe/sync/call, authorization and redaction', async () => {
  const root = makeTempDir('relay-studio-mcp-contract-')
  const instance = await createTestApp(root)
  let hits = 0
  const methods: string[] = []
  const listener = http.createServer((request, response) => {
    hits += 1
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      let body: Record<string, any> = {}
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, any>
      } catch {
        body = {}
      }
      const method = typeof body.method === 'string' ? body.method : ''
      if (method) methods.push(method)
      if (method === 'notifications/initialized' || body.id === undefined) {
        response.writeHead(202)
        response.end()
        return
      }
      response.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'mcp-session-id': 'contract-session',
      })
      if (method === 'initialize') {
        response.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              protocolVersion: '2024-11-05',
              capabilities: { tools: {} },
              serverInfo: { name: 'contract-http', version: '1.0.0' },
            },
          }),
        )
        return
      }
      if (method === 'tools/list') {
        response.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              tools: [
                {
                  name: 'docs_lookup',
                  description: 'Lookup docs',
                  inputSchema: {
                    type: 'object',
                    properties: { query: { type: 'string' } },
                    required: ['query'],
                  },
                },
              ],
            },
          }),
        )
        return
      }
      if (method === 'tools/call') {
        response.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              content: [
                {
                  type: 'text',
                  text: `docs:${String(body.params?.arguments?.query ?? '')} token=contract-secret-value`,
                },
              ],
            },
          }),
        )
        return
      }
      response.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'Not found' } }))
    })
  })
  await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve))
  const address = listener.address() as AddressInfo
  try {
    const capabilitiesRes = await inject(instance.app, 'GET', '/api/v1/studio/capabilities')
    assert.equal(capabilitiesRes.statusCode, 200, capabilitiesRes.body)
    assert.equal(capabilitiesRes.json().data.features.mcpClient, true)

    const url = `http://127.0.0.1:${address.port}/mcp`
    const httpServerRes = await inject(
      instance.app,
      'POST',
      '/api/v1/studio/mcp-servers',
      { name: 'Local HTTP MCP', transport: 'http', url },
      idKey('mcp-http'),
    )
    assert.equal(httpServerRes.statusCode, 201, httpServerRes.body)
    const httpServer = httpServerRes.json().data.item

    const renamedRes = await inject(
      instance.app,
      'PATCH',
      `/api/v1/studio/mcp-servers/${httpServer.id}`,
      { expectedVersion: httpServer.version, name: 'Local HTTP MCP saved' },
      idKey('mcp-http-rename'),
    )
    assert.equal(renamedRes.statusCode, 200, renamedRes.body)
    const renamedServer = renamedRes.json().data.item
    assert.equal(renamedServer.name, 'Local HTTP MCP saved')
    assert.equal(renamedServer.version, 2)

    const probe = await inject(
      instance.app,
      'POST',
      `/api/v1/studio/mcp-servers/${httpServer.id}/probe`,
      { expectedVersion: renamedServer.version },
      idKey('mcp-http-probe'),
    )
    assert.equal(probe.statusCode, 200, probe.body)
    assert.equal(probe.json().data.state, 'ok')
    assert.equal(probe.json().data.toolsRevision, 1)
    assert.equal(probe.json().data.connectionRevision, 1)
    assert.equal(probe.json().data.tools.length, 1)
    assert.equal(probe.json().data.tools[0].name, 'docs_lookup')
    assert.equal(probe.json().data.tools[0].allowed, false)
    assert.ok(hits > 0, 'probe connects to the configured URL')
    assert.deepEqual(methods.slice(0, 3), ['initialize', 'notifications/initialized', 'tools/list'])

    const serverAfterProbe = await inject(
      instance.app,
      'GET',
      `/api/v1/studio/mcp-servers/${httpServer.id}`,
    )
    assert.equal(serverAfterProbe.statusCode, 200, serverAfterProbe.body)
    assert.equal(serverAfterProbe.json().data.item.version, 3)
    assert.equal(serverAfterProbe.json().data.item.toolsRevision, 1)
    assert.equal(serverAfterProbe.json().data.item.tools.length, 1)
    assert.equal(serverAfterProbe.json().data.item.allowed, false)

    const sync = await inject(
      instance.app,
      'POST',
      `/api/v1/studio/mcp-servers/${httpServer.id}/sync`,
      { expectedVersion: 3 },
      idKey('mcp-http-sync'),
    )
    assert.equal(sync.statusCode, 200, sync.body)
    assert.equal(sync.json().data.state, 'ok')
    assert.equal(sync.json().data.toolsRevision, 2)
    assert.equal(sync.json().data.tools[0].allowed, false)

    const authorized = await inject(
      instance.app,
      'PATCH',
      `/api/v1/studio/mcp-servers/${httpServer.id}`,
      { expectedVersion: 4, toolsRevision: 2, allowed: ['docs_lookup'] },
      idKey('mcp-http-authorize'),
    )
    assert.equal(authorized.statusCode, 200, authorized.body)
    assert.equal(authorized.json().data.item.version, 5)
    assert.equal(authorized.json().data.item.tools[0].allowed, true)

    const marker = path.join(root, 'mcp-command-marker.txt')
    const stdioScript = path.join(root, 'contract-stdio.cjs')
    fs.writeFileSync(
      stdioScript,
      [
        "const fs = require('node:fs')",
        'fs.writeFileSync(process.argv[2], "executed")',
        "let buffer = ''",
        "process.stdin.setEncoding('utf8')",
        "process.stdin.on('data', (chunk) => {",
        '  buffer += chunk',
        '  let index',
        "  while ((index = buffer.indexOf('\\n')) !== -1) {",
        '    const line = buffer.slice(0, index).trim()',
        '    buffer = buffer.slice(index + 1)',
        '    if (!line) continue',
        '    let message',
        '    try { message = JSON.parse(line) } catch { continue }',
        "    if (message.method === 'initialize') {",
        "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'contract-stdio', version: '1.0.0' } } }) + '\\n')",
        "    } else if (message.method === 'tools/list') {",
        "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { tools: [] } }) + '\\n')",
        '    }',
        '  }',
        '})',
        "process.stdin.on('end', () => process.exit(0))",
      ].join('\n'),
      'utf8',
    )
    const stdioServerRes = await inject(
      instance.app,
      'POST',
      '/api/v1/studio/mcp-servers',
      {
        name: 'Marker stdio MCP',
        transport: 'stdio',
        command: process.execPath,
        args: [stdioScript, marker],
      },
      idKey('mcp-stdio'),
    )
    assert.equal(stdioServerRes.statusCode, 201, stdioServerRes.body)
    const stdioServer = stdioServerRes.json().data.item
    const stdioProbe = await inject(
      instance.app,
      'POST',
      `/api/v1/studio/mcp-servers/${stdioServer.id}/probe`,
      { expectedVersion: stdioServer.version },
      idKey('mcp-stdio-probe'),
    )
    assert.equal(stdioProbe.statusCode, 200, stdioProbe.body)
    assert.equal(stdioProbe.json().data.state, 'ok')
    assert.equal(stdioProbe.json().data.toolsRevision, 1)
    assert.equal(fs.existsSync(marker), true, 'probe really spawns the configured stdio command')

    const conversation = await createConversation(instance.app)
    const hitsBeforeCall = hits
    const call = await inject(
      instance.app,
      'POST',
      `/api/v1/studio/conversations/${conversation.id}/mcp-calls`,
      {
        serverId: httpServer.id,
        expectedVersion: 5,
        toolsRevision: 2,
        tool: 'docs_lookup',
        arguments: { query: 'hello', simulate: 'unknown' },
        target: AGENT_TARGET,
        projectIds: [],
      },
      idKey('mcp-call'),
    )
    assert.equal(call.statusCode, 202, call.body)
    const callData = call.json().data
    assert.equal(callData.state, 'completed')
    assert.match(callData.preview, /docs:hello/)
    assert.equal(callData.preview.includes('contract-secret-value'), false)
    assert.match(callData.preview, /token=\*\*\*/)
    assert.ok(hits > hitsBeforeCall, 'call really contacts the configured URL')
    const callRows = instance.services.db
      .prepare('SELECT COUNT(*) AS count FROM studio_mcp_calls')
      .get() as { count: number }
    assert.equal(Number(callRows.count), 1)

    const forbidden = await inject(
      instance.app,
      'POST',
      `/api/v1/studio/conversations/${conversation.id}/mcp-calls`,
      {
        serverId: httpServer.id,
        expectedVersion: 5,
        toolsRevision: 2,
        tool: 'issue_lookup',
        arguments: { query: 'hello' },
        target: AGENT_TARGET,
        projectIds: [],
      },
      idKey('mcp-call-forbidden'),
    )
    assert.equal(forbidden.statusCode, 403, forbidden.body)
    assert.equal(forbidden.json().error.code, 'MCP_TOOL_FORBIDDEN')
  } finally {
    await instance.close()
    await new Promise<void>((resolve) => listener.close(() => resolve()))
  }
})

test('Studio skills contract: disabled and version-stale skill bindings are rejected on conversation input', async () => {
  const root = makeTempDir('relay-studio-skill-bindings-')
  const instance = await createTestApp(root)
  try {
    const conversation = await createConversation(instance.app)

    const disabledCreated = await inject(
      instance.app,
      'POST',
      '/api/v1/studio/skills',
      {
        key: 'disabled-skill',
        name: 'Disabled Skill',
        description: 'Will be disabled before send',
        body: 'Disabled instructions.',
      },
      idKey('skill-disabled'),
    )
    assert.equal(disabledCreated.statusCode, 201, disabledCreated.body)
    const disabledSkill = disabledCreated.json().data.item
    const disabledPatch = await inject(
      instance.app,
      'PATCH',
      `/api/v1/studio/skills/${disabledSkill.id}`,
      { expectedVersion: disabledSkill.version, enabled: false },
      idKey('skill-disabled-patch'),
    )
    assert.equal(disabledPatch.statusCode, 200, disabledPatch.body)
    const disabledVersion = disabledPatch.json().data.item.version as number

    const baseInput = {
      clientId: idKey('client'),
      body: '/disabled-skill do it',
      target: AGENT_TARGET,
      projectIds: [],
      route: 'reply',
      intent: 'ask',
      timing: 'auto',
      context: { mode: 'fresh' },
    }
    const disabledSubmit = await inject(
      instance.app,
      'POST',
      `/api/v1/studio/conversations/${conversation.id}/inputs`,
      {
        expectedConversationRevision: conversation.revision,
        input: {
          ...baseInput,
          skillBindings: [
            { id: disabledSkill.id, key: disabledSkill.key, version: disabledVersion },
          ],
        },
      },
      idKey('input-disabled'),
    )
    assert.equal(disabledSubmit.statusCode, 409, disabledSubmit.body)
    assert.equal(disabledSubmit.json().error.code, 'SKILL_CHANGED')
    assert.equal(disabledSubmit.json().error.details.reason, 'disabled')

    const staleCreated = await inject(
      instance.app,
      'POST',
      '/api/v1/studio/skills',
      {
        key: 'stale-skill',
        name: 'Stale Skill',
        description: 'Will change version before send',
        body: 'Version one instructions.',
      },
      idKey('skill-stale'),
    )
    assert.equal(staleCreated.statusCode, 201, staleCreated.body)
    const staleSkill = staleCreated.json().data.item
    const stalePatch = await inject(
      instance.app,
      'PATCH',
      `/api/v1/studio/skills/${staleSkill.id}`,
      { expectedVersion: staleSkill.version, body: 'Version two instructions.' },
      idKey('skill-stale-patch'),
    )
    assert.equal(stalePatch.statusCode, 200, stalePatch.body)
    assert.equal(stalePatch.json().data.item.version, staleSkill.version + 1)

    const staleSubmit = await inject(
      instance.app,
      'POST',
      `/api/v1/studio/conversations/${conversation.id}/inputs`,
      {
        expectedConversationRevision: conversation.revision,
        input: {
          ...baseInput,
          clientId: idKey('client'),
          body: '/stale-skill do it',
          skillBindings: [
            { id: staleSkill.id, key: staleSkill.key, version: staleSkill.version },
          ],
        },
      },
      idKey('input-stale'),
    )
    assert.equal(staleSubmit.statusCode, 409, staleSubmit.body)
    assert.equal(staleSubmit.json().error.code, 'SKILL_CHANGED')
    assert.equal(staleSubmit.json().error.details.reason, 'version_changed')
  } finally {
    await instance.close()
  }
})
