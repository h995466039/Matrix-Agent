import test from 'node:test'
import assert from 'node:assert/strict'
import { createTempGitRepo, createTestApp, makeTempDir } from './helper.js'
import type { RelayAppInstance } from '../src/app.js'

async function rpc(
  app: RelayAppInstance['app'],
  method: string,
  params: unknown,
  id: number | string = 1,
) {
  const response = await app.inject({
    method: 'POST',
    url: '/mcp',
    headers: { accept: 'application/json, text/event-stream' },
    payload: { jsonrpc: '2.0', id, method, params },
  })
  assert.equal(response.statusCode, 200, response.body)
  const body = response.json()
  assert.equal(body.jsonrpc, '2.0')
  return body
}

async function callTool(
  app: RelayAppInstance['app'],
  name: string,
  args: Record<string, unknown> = {},
) {
  const body = await rpc(app, 'tools/call', { name, arguments: args })
  assert.equal(
    body.result.isError,
    false,
    body.result.content?.[0]?.text ?? JSON.stringify(body.result),
  )
  return JSON.parse(body.result.content[0].text) as any
}

test('MCP handshake, catalog, resources, prompts, and the full control loop', async () => {
  const root = makeTempDir('relay-mcp-')
  const repoDir = createTempGitRepo(root, 'mcp-repo')
  const instance = await createTestApp(root)
  const { app } = instance
  try {
    const initialized = await rpc(app, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'relay-test', version: '1.0.0' },
    })
    assert.equal(initialized.result.protocolVersion, '2025-06-18')
    assert.equal(initialized.result.serverInfo.name, 'relay-control-plane')
    assert.equal(initialized.result.capabilities.tools.listChanged, false)
    assert.match(initialized.result.instructions, /RELAY/)

    const tools = await rpc(app, 'tools/list', {}, 2)
    const names = tools.result.tools.map((tool: any) => tool.name)
    for (const required of [
      'status',
      'bootstrap',
      'get_config',
      'update_config',
      'register_project',
      'create_space',
      'create_space_task',
      'get_collaboration',
      'get_mission_summary',
      'run_mission_action',
      'run_action',
      'request_adversarial_review',
      'ask_repo_thread',
      'decide_approval',
      'api_request',
    ]) {
      assert.ok(names.includes(required), `missing tool ${required}`)
    }
    for (const tool of tools.result.tools) {
      assert.equal(tool.inputSchema.type, 'object')
    }

    const status = await callTool(app, 'status')
    assert.equal(status.counts.projects, 0)
    assert.equal(status.harnesses.length, 3)

    const snapshot = await callTool(app, 'bootstrap')
    assert.equal(snapshot.projects.length, 0)
    assert.equal(snapshot.config.harnesses.length, 3)
    assert.ok(Array.isArray(snapshot.spaces))

    const project = await callTool(app, 'register_project', {
      code: 'MCP',
      name: 'MCP Repo',
      path: repoDir,
      allowedHarnesses: ['PI', 'DSH'],
    })
    assert.equal(project.project.code, 'MCP')

    const space = await callTool(app, 'create_space', {
      name: 'MCP Space',
      projectIds: [project.project.id],
    })
    assert.equal(space.space.projectIds.length, 1)

    const task = await callTool(app, 'create_space_task', {
      spaceId: space.space.id,
      name: 'MCP Task',
      brief: 'Verify the MCP control loop.',
      startAnalysis: false,
    })
    assert.equal(task.mission.spaceId, space.space.id)
    assert.equal(task.analysisStarted, false)

    const missions = await callTool(app, 'list_missions', { spaceId: space.space.id })
    assert.equal(missions.items.length, 1)
    assert.equal(missions.items[0].id, task.mission.id)

    const mission = await callTool(app, 'get_mission', { missionId: task.mission.id })
    assert.equal(mission.mission.id, task.mission.id)

    const analysis = await callTool(app, 'start_analysis', { missionId: task.mission.id })
    assert.ok(Array.isArray(analysis.runs))
    assert.equal(analysis.analysis.state !== 'idle', true)

    const updated = await callTool(app, 'update_config', {
      autonomyLevel: 'autonomous-audited',
      harnesses: [{ harness: 'PI', maxConcurrency: 2 }],
    })
    assert.equal(updated.config.autonomyLevel, 'autonomous-audited')
    assert.equal(updated.config.harnesses.length, 3)
    const pi = updated.config.harnesses.find((item: any) => item.harness === 'PI')
    assert.equal(pi.maxConcurrency, 2)
    assert.equal(updated.config.liveSimulation, false)

    const agent = await callTool(app, 'create_agent', {
      name: 'MCP Agent',
      role: 'Verifier',
      systemPrompt: 'Verify the control plane.',
      harness: 'PI',
    })
    assert.equal(agent.agent.harness, 'PI')
    const patchedAgent = await callTool(app, 'update_agent', {
      agentId: agent.agent.id,
      model: 'fake-model',
    })
    assert.equal(patchedAgent.agent.model, 'fake-model')
    const removedAgent = await callTool(app, 'delete_agent', { agentId: agent.agent.id })
    assert.equal(removedAgent.removed, true)

    const health = await callTool(app, 'api_request', {
      method: 'GET',
      path: '/api/v1/health',
    })
    assert.equal(health.statusCode, 200)
    assert.equal(health.body.ok, true)

    const resources = await rpc(app, 'resources/list', {}, 3)
    const uris = resources.result.resources.map((resource: any) => resource.uri)
    assert.ok(uris.includes('relay://system/config'))
    assert.ok(uris.includes('relay://skill/relay-control'))
    const configResource = await rpc(
      app,
      'resources/read',
      { uri: 'relay://system/config' },
      4,
    )
    assert.equal(configResource.result.contents[0].mimeType, 'application/json')
    const parsed = JSON.parse(configResource.result.contents[0].text)
    assert.equal(parsed.config.harnesses.length, 3)

    const templates = await rpc(app, 'resources/templates/list', {}, 5)
    assert.ok(
      templates.result.resourceTemplates.some(
        (template: any) => template.uriTemplate === 'relay://missions/{missionId}/collaboration',
      ),
    )

    const prompts = await rpc(app, 'prompts/list', {}, 6)
    assert.ok(prompts.result.prompts.some((prompt: any) => prompt.name === 'self_modify'))
    const selfModify = await rpc(
      app,
      'prompts/get',
      { name: 'self_modify', arguments: { change: 'Add a tool' } },
      7,
    )
    assert.match(selfModify.result.messages[0].content.text, /Add a tool/)

    const unknown = await rpc(
      app,
      'tools/call',
      { name: 'not_a_tool', arguments: {} },
      8,
    )
    assert.equal(unknown.result.isError, true)

    const badPath = await rpc(
      app,
      'tools/call',
      { name: 'api_request', arguments: { method: 'GET', path: '/health' } },
      9,
    )
    assert.equal(badPath.result.isError, true)
  } finally {
    await instance.close()
  }
})

test('MCP endpoint uses the same bearer-token boundary as the REST API', async () => {
  const root = makeTempDir('relay-mcp-auth-')
  const instance = await createTestApp(root, { authToken: 'mcp-secret' })
  const { app } = instance
  try {
    const unauthorized = await app.inject({
      method: 'POST',
      url: '/mcp',
      payload: {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {} },
      },
    })
    assert.equal(unauthorized.statusCode, 401)

    const authorized = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: 'Bearer mcp-secret' },
      payload: {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {} },
      },
    })
    assert.equal(authorized.statusCode, 200)
    assert.equal(authorized.json().result.serverInfo.name, 'relay-control-plane')
  } finally {
    await instance.close()
  }
})
