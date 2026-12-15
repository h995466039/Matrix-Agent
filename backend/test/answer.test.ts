import assert from 'node:assert/strict'
import test from 'node:test'
import { createTempGitRepo, createTestApp, makeTempDir } from './helper.js'

async function createProject(app: any, root: string, code: string) {
  const repo = createTempGitRepo(root, code.toLowerCase())
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/projects',
    payload: {
      code,
      name: `${code} Service`,
      path: repo,
      allowedHarnesses: ['PI'],
      autoCrossReview: false,
    },
  })
  assert.equal(res.statusCode, 201, res.body)
  return res.json().data.project
}

async function waitFor(
  fn: () => Promise<boolean>,
  label = 'answer round',
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await fn()) return
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

test('Research intent stops after read-only analysis without a plan', async () => {
  const root = makeTempDir('relay-research-')
  const instance = await createTestApp(root)
  const { app } = instance
  try {
    const api = await createProject(app, root, 'API')
    const web = await createProject(app, root, 'WEB')
    const spaceRes = await app.inject({
      method: 'POST',
      url: '/api/v1/spaces',
      payload: {
        name: 'Research space',
        brief: 'Investigate without implementing.',
        projectIds: [api.id, web.id],
      },
    })
    assert.equal(spaceRes.statusCode, 201, spaceRes.body)
    const space = spaceRes.json().data.space
    const taskRes = await app.inject({
      method: 'POST',
      url: `/api/v1/spaces/${space.id}/tasks`,
      payload: {
        name: 'Investigate checkout',
        brief: '调研 checkout 链路，只读，不要写代码。',
        intent: 'research',
      },
    })
    assert.equal(taskRes.statusCode, 201, taskRes.body)
    const mission = taskRes.json().data.mission
    assert.equal(mission.intent, 'research')

    await waitFor(async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/missions/${mission.id}/collaboration`,
      })
      const snapshot = res.json().data
      return (
        snapshot.mission.phase === 'completed' &&
        snapshot.mission.analysis.state === 'complete'
      )
    })

    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/missions/${mission.id}/collaboration`,
    })
    const snapshot = res.json().data
    assert.equal(snapshot.plan, undefined)
    assert.equal(snapshot.mission.intent, 'research')
    assert.equal(snapshot.delivery, undefined)
    assert.equal(snapshot.mission.deliveryState, undefined)
    assert.ok(!snapshot.actions.some((action: any) => action.kind.endsWith('_delivery')))
    assert.equal(
      snapshot.turns.filter((run: any) =>
        ['work', 'align', 'verify'].includes(run.turnKind),
      ).length,
      0,
    )
    assert.ok(snapshot.turns.some((run: any) => run.turnKind === 'analysis'))
  } finally {
    await instance.close()
  }
})

test('Local answer mode replies without starting an engine', async () => {
  const root = makeTempDir('relay-local-answer-')
  const instance = await createTestApp(root)
  const { app } = instance
  try {
    const config = instance.services.config.get()
    instance.services.config.replace({ ...config, answerMode: 'local' })
    const api = await createProject(app, root, 'API')
    const spaceRes = await app.inject({
      method: 'POST',
      url: '/api/v1/spaces',
      payload: {
        name: 'Local answers',
        brief: 'Use local persona replies.',
        projectIds: [api.id],
      },
    })
    const space = spaceRes.json().data.space
    const taskRes = await app.inject({
      method: 'POST',
      url: `/api/v1/spaces/${space.id}/tasks`,
      payload: {
        name: 'Say halo locally',
        brief: '请回复我一句 halo',
        intent: 'ask',
      },
    })
    const mission = taskRes.json().data.mission
    await waitFor(async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/missions/${mission.id}/collaboration`,
      })
      return res.json().data.mission.phase === 'completed'
    })
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/missions/${mission.id}/collaboration`,
    })
    const snapshot = res.json().data
    const answer = snapshot.turns.find((run: any) => run.turnKind === 'answer')
    assert.ok(answer)
    assert.match(answer.result.summary, /halo —/)
    assert.ok(
      snapshot.messages.some(
        (message: any) =>
          message.authorType === 'agent' && /halo —/.test(message.body),
      ),
    )
  } finally {
    await instance.close()
  }
})

test('Test and review intents stay read-only', async () => {
  const root = makeTempDir('relay-readonly-intents-')
  const instance = await createTestApp(root)
  const { app } = instance
  try {
    const api = await createProject(app, root, 'API')
    const spaceRes = await app.inject({
      method: 'POST',
      url: '/api/v1/spaces',
      payload: {
        name: 'Read-only intents',
        brief: 'Test and review without implementation.',
        projectIds: [api.id],
      },
    })
    const space = spaceRes.json().data.space
    for (const intent of ['test', 'review']) {
      const taskRes = await app.inject({
        method: 'POST',
        url: `/api/v1/spaces/${space.id}/tasks`,
        payload: {
          name: `${intent} only`,
          brief: `${intent} 只读，不要实现`,
          intent,
        },
      })
      const mission = taskRes.json().data.mission
      await waitFor(async () => {
        const res = await app.inject({
          method: 'GET',
          url: `/api/v1/missions/${mission.id}/collaboration`,
        })
        return res.json().data.mission.phase === 'completed'
      }, `${intent} mission completed`)
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/missions/${mission.id}/collaboration`,
      })
      const snapshot = res.json().data
      assert.equal(snapshot.mission.intent, intent)
      assert.equal(snapshot.plan, undefined)
      assert.equal(
        snapshot.turns.filter((run: any) =>
          ['work', 'align'].includes(run.turnKind),
        ).length,
        0,
      )
    }
  } finally {
    await instance.close()
  }
})

test('Ask intent replies without scanning code or creating worktrees', async () => {
  const root = makeTempDir('relay-answer-')
  const instance = await createTestApp(root)
  const { app } = instance
  try {
    const api = await createProject(app, root, 'API')
    const web = await createProject(app, root, 'WEB')

    const spaceRes = await app.inject({
      method: 'POST',
      url: '/api/v1/spaces',
      payload: {
        name: 'Quick questions',
        brief: 'Ask repositories simple questions.',
        projectIds: [api.id, web.id],
      },
    })
    assert.equal(spaceRes.statusCode, 201, spaceRes.body)
    const space = spaceRes.json().data.space

    const taskRes = await app.inject({
      method: 'POST',
      url: `/api/v1/spaces/${space.id}/tasks`,
      payload: {
        name: 'Say halo',
        brief: '请每个仓库回复我一句 halo，不要读代码。',
        intent: 'ask',
      },
    })
    assert.equal(taskRes.statusCode, 201, taskRes.body)
    const mission = taskRes.json().data.mission
    assert.equal(mission.intent, 'ask')
    assert.equal(mission.phase, 'draft')

    await waitFor(async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/missions/${mission.id}/collaboration`,
      })
      const snapshot = res.json().data
      const answers = snapshot.turns.filter((run: any) => run.turnKind === 'answer')
      return (
        answers.length === 2 &&
        answers.every((run: any) => run.state === 'completed' || run.state === 'failed') &&
        snapshot.mission.phase === 'completed'
      )
    })

    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/missions/${mission.id}/collaboration`,
    })
    const snapshot = res.json().data
    assert.equal(snapshot.mission.intent, 'ask')
    assert.equal(snapshot.mission.phase, 'completed')
    assert.equal(snapshot.turns.filter((run: any) => run.turnKind === 'analysis').length, 0)
    const answers = snapshot.turns.filter((run: any) => run.turnKind === 'answer')
    assert.equal(answers.length, 2)
    for (const answer of answers) {
      assert.equal(answer.state, 'completed')
      assert.equal(answer.worktree, '')
      assert.equal(answer.evidence.filesTouched, 0)
      assert.equal(answer.evidence.insertions, 0)
      assert.equal(answer.evidence.deletions, 0)
    }
    const agentMessages = snapshot.messages.filter(
      (message: any) => message.authorType === 'agent',
    )
    assert.ok(agentMessages.length >= 2, 'each repository should reply')
    assert.ok(
      agentMessages.some((message: any) => /Completed fake PI run/.test(message.body)),
      agentMessages.map((message: any) => message.body).join('\n'),
    )
    assert.ok(
      snapshot.actions.some((action: any) => action.kind === 'open_messages'),
      JSON.stringify(snapshot.actions),
    )
    assert.ok(
      snapshot.actions.some((action: any) => action.kind === 'start_research'),
      JSON.stringify(snapshot.actions),
    )
    const openMessages = snapshot.actions.find(
      (action: any) => action.kind === 'open_messages',
    )
    const actionRes = await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${mission.id}/actions/${openMessages.id}`,
      payload: { kind: 'open_messages' },
    })
    assert.equal(actionRes.statusCode, 200, actionRes.body)
    assert.equal(actionRes.json().data.log.status, 'completed')
    const loggedRes = await app.inject({
      method: 'GET',
      url: `/api/v1/missions/${mission.id}/collaboration`,
    })
    assert.ok(
      loggedRes
        .json()
        .data.actionLog.some((entry: any) => entry.kind === 'open_messages'),
    )
    const summaryRes = await app.inject({
      method: 'GET',
      url: `/api/v1/missions/${mission.id}/collaboration?view=summary`,
    })
    assert.equal(summaryRes.statusCode, 200)
    const summary = summaryRes.json().data
    assert.equal(summary.turns.length, 0)
    assert.equal(summary.messages.length, 0)
    assert.equal(summary.threads.length, 2)
    assert.ok(summary.actions.length > 0)

    const apiThread = snapshot.threads.find(
      (thread: any) => thread.projectCode === 'API',
    )
    assert.ok(apiThread)
    const before = snapshot.messages.length
    const chatRes = await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${mission.id}/threads/${apiThread.id}/ask`,
      payload: { question: '再回复一句 halo' },
    })
    assert.equal(chatRes.statusCode, 201, chatRes.body)
    const chatRun = chatRes.json().data.run
    await waitFor(async () => {
      const latest = await app.inject({
        method: 'GET',
        url: `/api/v1/missions/${mission.id}/collaboration`,
      })
      const run = latest
        .json()
        .data.turns.find((turn: any) => turn.id === chatRun.id)
      return run?.state === 'completed'
    })
    const latestRes = await app.inject({
      method: 'GET',
      url: `/api/v1/missions/${mission.id}/collaboration`,
    })
    const latest = latestRes.json().data
    assert.ok(latest.messages.length > before)
    assert.ok(
      latest.messages.some(
        (message: any) =>
          message.threadId === apiThread.id && /Completed fake PI run/.test(message.body),
      ),
    )
  } finally {
    await instance.close()
  }
})
