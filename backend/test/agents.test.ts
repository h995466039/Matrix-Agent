import test from 'node:test'
import assert from 'node:assert/strict'
import { createTempGitRepo, createTestApp, makeTempDir, waitForRunState } from './helper.js'

test('Agent profiles: seeded built-ins, CRUD, dispatch snapshots and thread binding', async () => {
  const root = makeTempDir('relay-agents-')
  const repoDir = createTempGitRepo(root, 'agent-repo')
  const instance = await createTestApp(root)
  const { app } = instance

  try {
    const bootstrap = await app.inject({ method: 'GET', url: '/api/v1/bootstrap' })
    assert.equal(bootstrap.statusCode, 200)
    const seeded = bootstrap.json().data.agents
    assert.equal(seeded.length, 4)
    assert.ok(seeded.every((agent: any) => agent.builtin === true && agent.enabled === true))
    assert.ok(seeded.some((agent: any) => agent.id === 'AGT-ATLAS'))

    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/agents',
      payload: {
        name: '测试工程师',
        nameEn: 'Test Smith',
        role: '验证者',
        roleEn: 'Verifier',
        description: '补齐测试并验证回归。',
        descriptionEn: 'Adds tests and verifies regressions.',
        systemPrompt: 'You are Test Smith. Always run the full suite before reporting success.',
        harness: 'PI',
        model: 'fixture-model',
        reasoningEffort: 'high',
        accent: 'mint',
        icon: 'code',
        tags: ['tests', 'Tests', 'quality'],
      },
    })
    assert.equal(created.statusCode, 201, created.body)
    const agent = created.json().data.agent
    assert.match(agent.id, /^AGT-/)
    assert.deepEqual(agent.tags, ['tests', 'quality'])
    assert.equal(agent.model, 'fixture-model')

    const listed = await app.inject({ method: 'GET', url: '/api/v1/agents' })
    assert.equal(listed.statusCode, 200)
    assert.equal(listed.json().data.items.length, 5)

    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/v1/agents/${agent.id}`,
      payload: { role: '回归负责人', reasoningEffort: 'medium' },
    })
    assert.equal(patched.statusCode, 200, patched.body)
    assert.equal(patched.json().data.agent.role, '回归负责人')
    assert.equal(patched.json().data.agent.reasoningEffort, 'medium')

    const projectRes = await app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      payload: {
        code: 'AGT',
        name: 'Agent Repo',
        path: repoDir,
        allowedHarnesses: ['PI', 'DSH'],
        autoCrossReview: false,
      },
    })
    assert.equal(projectRes.statusCode, 201, projectRes.body)
    const project = projectRes.json().data.project

    const bindRepoAgent = await app.inject({
      method: 'PATCH',
      url: `/api/v1/projects/${project.id}`,
      payload: { agentId: agent.id },
    })
    assert.equal(bindRepoAgent.statusCode, 200, bindRepoAgent.body)
    assert.equal(bindRepoAgent.json().data.project.agentId, agent.id)

    const missionRes = await app.inject({
      method: 'POST',
      url: '/api/v1/missions',
      payload: {
        name: 'Agent dispatch',
        owner: 'Ada',
        projectIds: [project.id],
        brief: 'Exercise agent-backed dispatch.',
      },
    })
    assert.equal(missionRes.statusCode, 201, missionRes.body)
    const mission = missionRes.json().data.mission

    const dispatch = await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${mission.id}/runs`,
      payload: {
        projectId: project.id,
        task: 'Agent backed run',
        prompt: 'MODE:SUCCESS implement the agent feature',
        agentId: agent.id,
      },
    })
    assert.equal(dispatch.statusCode, 201, dispatch.body)
    const dispatched = dispatch.json().data.run
    assert.equal(dispatched.agentId, agent.id)
    assert.equal(dispatched.agentName, '测试工程师')
    assert.equal(dispatched.agentAccent, 'mint')
    assert.equal(dispatched.agentIcon, 'code')
    assert.equal(dispatched.model, 'fixture-model')
    assert.match(dispatched.prompt, /You are Test Smith/)

    const settled = await waitForRunState(app, dispatched.id, ['waiting', 'failed', 'passed'])
    assert.ok(['waiting', 'passed'].includes(settled.state), settled.state)

    const collab = await app.inject({
      method: 'GET',
      url: `/api/v1/missions/${mission.id}/collaboration`,
    })
    assert.equal(collab.statusCode, 200)
    const snapshot = collab.json().data
    assert.equal(snapshot.threads.length, 1)
    assert.equal(snapshot.threads[0].agentId, agent.id)

    const agentUsage = await app.inject({ method: 'GET', url: `/api/v1/agents/${agent.id}` })
    assert.equal(agentUsage.statusCode, 200)
    assert.ok(
      agentUsage.json().data.agent.repoCount >= 1,
      'shared agent reports the repositories it served',
    )
    assert.ok(
      typeof agentUsage.json().data.agent.activeInvocations === 'number',
      'shared agent exposes isolated active invocations',
    )

    const atlas = seeded.find((candidate: any) => candidate.id === 'AGT-ATLAS')
    const rebind = await app.inject({
      method: 'PATCH',
      url: `/api/v1/missions/${mission.id}/threads/${snapshot.threads[0].id}`,
      payload: { agentId: atlas.id },
    })
    assert.equal(rebind.statusCode, 200, rebind.body)
    assert.equal(rebind.json().data.thread.agentId, atlas.id)
    assert.equal(rebind.json().data.thread.harness, 'PI')

    const disabled = await app.inject({
      method: 'PATCH',
      url: `/api/v1/agents/${agent.id}`,
      payload: { enabled: false },
    })
    assert.equal(disabled.statusCode, 200)
    assert.equal(disabled.json().data.agent.enabled, false)

    const rejected = await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${mission.id}/runs`,
      payload: {
        projectId: project.id,
        task: 'Disabled agent',
        prompt: 'should not dispatch',
        agentId: agent.id,
      },
    })
    assert.equal(rejected.statusCode, 409)
    assert.equal(rejected.json().error.code, 'AGENT_DISABLED')

    const removed = await app.inject({ method: 'DELETE', url: `/api/v1/agents/${agent.id}` })
    assert.equal(removed.statusCode, 200, removed.body)
    const missing = await app.inject({ method: 'GET', url: `/api/v1/agents/${agent.id}` })
    assert.equal(missing.statusCode, 404)
  } finally {
    await instance.close()
  }
})
