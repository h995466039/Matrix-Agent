import assert from 'node:assert/strict'
import test from 'node:test'
import { createTempGitRepo, createTestApp, makeTempDir } from './helper.js'

type TestInstance = Awaited<ReturnType<typeof createTestApp>>
type TestApp = TestInstance['app']

function hasPendingWork(run: any): boolean {
  return ['queued', 'running', 'waiting', 'paused', 'blocked'].includes(run.state) ||
    Boolean(run.finalization && run.finalization.state !== 'completed')
}

function answerRuns(value: any) {
  return value.turns.filter((run: any) => run.turnKind === 'answer')
}

function answerTarget(value: any, projectCode: string) {
  const target = value.answerRound?.targets.find(
    (item: any) => item.projectCode === projectCode,
  )
  assert.ok(target, `missing answer target ${projectCode}`)
  return target
}

function isCompletedAsk(value: any, count: number): boolean {
  return value.mission.phase === 'completed' &&
    value.mission.status === 'completed' &&
    value.answerRound?.targets.every((target: any) => target.state === 'answered') &&
    answerRuns(value).length === count
}

function assertTargetsUnchanged(after: any, before: any): void {
  for (const expected of before.answerRound.targets) {
    const actual = answerTarget(after, expected.projectCode)
    assert.equal(actual.runId, expected.runId)
    assert.equal(actual.state, expected.state)
  }
}

function useLocalAnswers(instance: TestInstance): void {
  const config = instance.services.config.get()
  instance.services.config.replace({ ...config, answerMode: 'local' })
}

async function createProject(
  app: TestApp,
  root: string,
  code: string,
  allowedHarnesses = ['PI'],
) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/projects',
    payload: {
      code,
      name: `${code} Service`,
      path: createTempGitRepo(root, code.toLowerCase()),
      allowedHarnesses,
      autoCrossReview: false,
    },
  })
  assert.equal(response.statusCode, 201, response.body)
  return response.json().data.project
}

async function createSpace(app: TestApp, projectIds: string[], name: string) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/spaces',
    payload: { name, brief: 'Recover incomplete rounds.', projectIds },
  })
  assert.equal(response.statusCode, 201, response.body)
  return response.json().data.space
}

async function createAskSpaceTask(
  app: TestApp,
  projectIds: string[],
  brief: string,
  name = 'Ask recovery',
) {
  const space = await createSpace(app, projectIds, `${name} space`)
  const response = await app.inject({
    method: 'POST',
    url: `/api/v1/spaces/${space.id}/tasks`,
    payload: { name, brief, intent: 'ask' },
  })
  assert.equal(response.statusCode, 201, response.body)
  return response.json().data.mission
}

async function snapshot(app: TestApp, missionId: string) {
  const response = await app.inject({
    method: 'GET',
    url: `/api/v1/missions/${missionId}/collaboration`,
  })
  assert.equal(response.statusCode, 200, response.body)
  return response.json().data
}

async function waitForSnapshot(
  app: TestApp,
  missionId: string,
  check: (value: any) => boolean,
  label: string,
  timeoutMs = 20_000,
) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const current = await snapshot(app, missionId)
    if (check(current)) return current
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

async function retryAnswers(app: TestApp, missionId: string) {
  return await app.inject({
    method: 'POST',
    url: `/api/v1/missions/${missionId}/actions/ask-retry-answers`,
    payload: { kind: 'retry_answers' },
  })
}

async function createBlockedAnalysis(
  instance: TestInstance,
  spaceId: string,
  name: string,
) {
  const mission = instance.services.spaces.createTask(spaceId, {
    name,
    brief: 'Analyze both repositories.',
    intent: 'research',
  })
  const threads = instance.services.collaboration.ensureThreadsForMission(mission.id)
  const webThread = threads.find((thread) => thread.projectCode === 'WEB')
  assert.ok(webThread)
  instance.services.db.prepare("UPDATE mission_threads SET state = 'escalated' WHERE id = ?")
    .run(webThread.id)
  await instance.services.collaboration.startAnalysis(mission.id)
  const partial = await waitForSnapshot(
    instance.app,
    mission.id,
    (value) =>
      value.mission.phase === 'analyzing' &&
      value.mission.status === 'blocked' &&
      value.mission.analysis.state === 'blocked' &&
      typeof value.mission.analysis.reason === 'string' &&
      value.mission.analysis.reason.includes('WEB') &&
      value.mission.analysis.reports.some((report: any) => report.projectCode === 'API') &&
      !value.mission.analysis.reports.some((report: any) => report.projectCode === 'WEB') &&
      value.turns.some((run: any) =>
        run.turnKind === 'analysis' &&
        run.projectCode === 'API' &&
        run.state === 'completed' &&
        run.finalization?.state === 'completed',
      ) &&
      !value.turns.some(hasPendingWork) &&
      value.actions.some((action: any) => action.kind === 'resume_analysis'),
    `blocked partial analysis for ${name}`,
  )
  return { mission, webThread, partial }
}

test('a single repository failure retries only that repository and completes the round', async () => {
  const root = makeTempDir('relay-ask-round-recovery-')
  const instance = await createTestApp(root)
  const { app } = instance
  try {
    const api = await createProject(app, root, 'API', ['PI'])
    const web = await createProject(app, root, 'WEB', ['DSH'])
    const mission = await createAskSpaceTask(
      app,
      [api.id, web.id],
      'MODE:FAIL answer and recover',
    )
    const failed = await waitForSnapshot(
      app,
      mission.id,
      (value) =>
        value.mission.status === 'blocked' &&
        answerTarget(value, 'API').state === 'failed' &&
        answerTarget(value, 'WEB').state === 'answered' &&
        value.actions.some((action: any) => action.kind === 'retry_answers'),
      'blocked answer round after one repository failure',
    )

    useLocalAnswers(instance)
    const retry = await retryAnswers(app, mission.id)
    assert.equal(retry.statusCode, 200, retry.body)
    assert.equal(retry.json().data.runs.length, 1, retry.body)
    assert.equal(retry.json().data.runs[0].projectCode, 'API')
    assert.equal(retry.json().data.runs[0].triggerMessageId, failed.answerRound.questionId)

    const completed = await waitForSnapshot(
      app,
      mission.id,
      (value) => isCompletedAsk(value, 3),
      'completed partially failed ask round',
    )
    const answers = answerRuns(completed)
    assert.equal(answers.filter((run: any) => run.projectCode === 'API').length, 2)
    assert.equal(answers.filter((run: any) => run.projectCode === 'WEB').length, 1)
    assert.notEqual(answerTarget(completed, 'API').runId, answerTarget(failed, 'API').runId)
    assert.equal(answerTarget(completed, 'WEB').runId, answerTarget(failed, 'WEB').runId)
  } finally {
    await instance.close()
  }
})

test('a partial answer dispatch retries only the repository with no answer run', async () => {
  const root = makeTempDir('relay-answer-dispatch-recovery-')
  const instance = await createTestApp(root)
  const { app, services } = instance
  try {
    const api = await createProject(app, root, 'API')
    const web = await createProject(app, root, 'WEB')
    const missionResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/missions',
      payload: {
        name: 'Partial answer dispatch',
        owner: 'Operator',
        projectIds: [api.id, web.id],
        brief: 'Collect one answer from each repository.',
        intent: 'ask',
      },
    })
    assert.equal(missionResponse.statusCode, 201, missionResponse.body)
    const mission = missionResponse.json().data.mission
    const webThread = mission.threads.find((thread: any) => thread.projectCode === 'WEB')
    services.db.prepare("UPDATE mission_threads SET state = 'escalated' WHERE id = ?")
      .run(webThread.id)

    const initialRuns = await services.collaboration.startAnswerRound(mission.id)
    assert.equal(initialRuns.length, 1)
    assert.equal(initialRuns[0].projectCode, 'API')

    const partial = await waitForSnapshot(
      app,
      mission.id,
      (value) =>
        value.mission.status === 'blocked' &&
        answerTarget(value, 'API').state === 'answered' &&
        answerTarget(value, 'WEB').state === 'missing' &&
        Boolean(answerTarget(value, 'WEB').reason) &&
        value.actions.some((action: any) => action.kind === 'retry_answers') &&
        !value.turns.some(hasPendingWork),
      'partially dispatched answer round',
    )

    services.db.prepare("UPDATE mission_threads SET state = 'idle' WHERE id = ?")
      .run(webThread.id)
    const retry = await retryAnswers(app, mission.id)
    assert.equal(retry.statusCode, 200, retry.body)
    assert.equal(retry.json().data.runs.length, 1, retry.body)
    assert.equal(retry.json().data.runs[0].projectCode, 'WEB')
    assert.equal(retry.json().data.runs[0].triggerMessageId, partial.answerRound.questionId)

    const completed = await waitForSnapshot(
      app,
      mission.id,
      (value) => isCompletedAsk(value, 2),
      'completed partially dispatched ask round',
    )
    assert.equal(answerTarget(completed, 'API').runId, answerTarget(partial, 'API').runId)
    assert.ok(answerTarget(completed, 'WEB').runId)
    assert.equal(answerRuns(completed).filter((run: any) => run.projectCode === 'API').length, 1)
    assert.equal(answerRuns(completed).filter((run: any) => run.projectCode === 'WEB').length, 1)
  } finally {
    await instance.close()
  }
})

test('a follow-up thread question leaves the first answerRound targets unchanged', async () => {
  const root = makeTempDir('relay-followup-answer-')
  const instance = await createTestApp(root)
  const { app } = instance
  try {
    const api = await createProject(app, root, 'API')
    const web = await createProject(app, root, 'WEB', ['DSH'])
    const mission = await createAskSpaceTask(app, [api.id, web.id], 'Answer the first round.')
    const initial = await waitForSnapshot(
      app,
      mission.id,
      (value) => isCompletedAsk(value, 2),
      'initial ask round completion',
    )
    const firstQuestion = initial.messages.find((message: any) =>
      message.authorType === 'human' && message.type === 'question' && !message.threadId,
    )
    assert.ok(firstQuestion)
    const firstReplies = initial.messages.filter((message: any) => message.authorType === 'agent')
    assert.equal(firstReplies.length, 2)
    const apiThread = initial.threads.find((thread: any) => thread.projectCode === 'API')

    const followUp = await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${mission.id}/threads/${apiThread.id}/ask`,
      payload: { question: 'MODE:FAIL follow-up' },
    })
    assert.equal(followUp.statusCode, 201, followUp.body)
    const followUpRun = followUp.json().data.run
    assert.notEqual(followUpRun.triggerMessageId, initial.answerRound.questionId)

    const after = await waitForSnapshot(
      app,
      mission.id,
      (value) => value.turns.some((run: any) =>
        run.id === followUpRun.id &&
        run.state === 'failed' &&
        run.finalization?.state === 'completed',
      ),
      'failed follow-up finalization',
    )
    assert.equal(after.mission.phase, 'completed')
    assert.equal(after.mission.status, 'completed')
    assert.equal(after.answerRound.questionId, initial.answerRound.questionId)
    assertTargetsUnchanged(after, initial)
    assert.equal(
      after.messages.find((message: any) => message.id === firstQuestion.id)?.state,
      'resolved',
    )
    for (const reply of firstReplies) {
      assert.ok(after.messages.some((message: any) => message.id === reply.id))
    }
    assert.ok(!after.actions.some((action: any) => action.kind === 'retry_answers'))
  } finally {
    await instance.close()
  }
})

test('restart keeps paid work stopped, retries only on request, and repairs a stuck completed phase', async () => {
  const root = makeTempDir('relay-ask-restart-')
  const first = await createTestApp(root)
  let failedMissionId = ''
  let failedBefore: any
  let stuckMissionId = ''
  let stuckBefore: any
  let analysisMissionId = ''
  let analysisBefore: any
  let webThreadId = ''

  try {
    const api = await createProject(first.app, root, 'API', ['PI'])
    const web = await createProject(first.app, root, 'WEB', ['DSH'])

    const failedMission = await createAskSpaceTask(
      first.app,
      [api.id, web.id],
      'MODE:FAIL answer and recover',
      'Failed ask',
    )
    failedMissionId = failedMission.id
    failedBefore = await waitForSnapshot(
      first.app,
      failedMissionId,
      (value) =>
        value.mission.status === 'blocked' &&
        answerTarget(value, 'API').state === 'failed' &&
        answerTarget(value, 'WEB').state === 'answered' &&
        value.actions.some((action: any) => action.kind === 'retry_answers'),
      'failed ask before restart',
    )

    const stuckMission = await createAskSpaceTask(
      first.app,
      [api.id, web.id],
      'Answer cleanly before restart',
      'Stuck ask',
    )
    stuckMissionId = stuckMission.id
    stuckBefore = await waitForSnapshot(
      first.app,
      stuckMissionId,
      (value) => isCompletedAsk(value, 2),
      'completed ask before simulated stuck phase',
    )
    first.services.db.prepare("UPDATE missions SET phase = 'analyzing', status = 'watching' WHERE id = ?")
      .run(stuckMissionId)

    const analysisSpace = await createSpace(first.app, [api.id, web.id], 'Blocked analysis space')
    const blocked = await createBlockedAnalysis(first, analysisSpace.id, 'Blocked analysis')
    analysisMissionId = blocked.mission.id
    analysisBefore = blocked.partial
    webThreadId = blocked.webThread.id
    first.services.db.prepare("UPDATE mission_threads SET state = 'idle' WHERE id = ?")
      .run(webThreadId)
  } finally {
    await first.close()
  }

  const second = await createTestApp(root)
  try {
    await waitForSnapshot(
      second.app,
      stuckMissionId,
      (value) => isCompletedAsk(value, 2),
      'stuck ask phase recovery after restart',
    )
    await second.services.collaboration.reconcileMissions()

    const failedAfter = await snapshot(second.app, failedMissionId)
    assert.equal(failedAfter.mission.phase, 'analyzing')
    assert.equal(failedAfter.mission.status, 'blocked')
    assert.equal(failedAfter.answerRound.questionId, failedBefore.answerRound.questionId)
    assertTargetsUnchanged(failedAfter, failedBefore)
    assert.ok(failedAfter.actions.some((action: any) => action.kind === 'retry_answers'))
    assert.equal(answerRuns(failedAfter).length, 2)
    assert.equal(failedAfter.turns.filter((run: any) => run.turnKind === 'analysis').length, 0)

    const stuckAfter = await snapshot(second.app, stuckMissionId)
    assert.ok(isCompletedAsk(stuckAfter, 2))
    assertTargetsUnchanged(stuckAfter, stuckBefore)

    const analysisAfter = await snapshot(second.app, analysisMissionId)
    assert.equal(analysisAfter.mission.phase, 'analyzing')
    assert.equal(analysisAfter.mission.status, 'blocked')
    assert.equal(analysisAfter.mission.analysis.state, 'blocked')
    assert.match(analysisAfter.mission.analysis.reason, /WEB/)
    const analysisRuns = analysisAfter.turns.filter((run: any) => run.turnKind === 'analysis')
    assert.deepEqual(
      analysisRuns.map((run: any) => run.id),
      analysisBefore.turns
        .filter((run: any) => run.turnKind === 'analysis')
        .map((run: any) => run.id),
    )
    assert.equal(answerRuns(analysisAfter).length, 0)
    assert.ok(analysisAfter.actions.some((action: any) => action.kind === 'resume_analysis'))

    useLocalAnswers(second)
    const retry = await retryAnswers(second.app, failedMissionId)
    assert.equal(retry.statusCode, 200, retry.body)
    assert.equal(retry.json().data.runs.length, 1, retry.body)
    assert.equal(retry.json().data.runs[0].projectCode, 'API')
    assert.equal(retry.json().data.runs[0].triggerMessageId, failedBefore.answerRound.questionId)

    const completed = await waitForSnapshot(
      second.app,
      failedMissionId,
      (value) => isCompletedAsk(value, 3),
      'explicit ask retry after restart',
    )
    assert.equal(answerRuns(completed).filter((run: any) => run.projectCode === 'API').length, 2)
    assert.equal(answerRuns(completed).filter((run: any) => run.projectCode === 'WEB').length, 1)
    assert.notEqual(answerTarget(completed, 'API').runId, answerTarget(failedBefore, 'API').runId)
    assert.equal(answerTarget(completed, 'WEB').runId, answerTarget(failedBefore, 'WEB').runId)
  } finally {
    await second.close()
  }
})

test('partial analysis dispatch stays blocked until its resume action returns the missing run', async () => {
  const root = makeTempDir('relay-analysis-dispatch-recovery-')
  const instance = await createTestApp(root)
  const { app } = instance
  try {
    const api = await createProject(app, root, 'API')
    const web = await createProject(app, root, 'WEB')
    const space = await createSpace(app, [api.id, web.id], 'Partial analysis space')
    const { mission, webThread } = await createBlockedAnalysis(instance, space.id, 'Partial analysis')

    instance.services.db.prepare("UPDATE mission_threads SET state = 'idle' WHERE id = ?")
      .run(webThread.id)
    const resume = await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${mission.id}/actions/resume-analysis`,
      payload: { kind: 'resume_analysis' },
    })
    assert.equal(resume.statusCode, 200, resume.body)
    assert.equal(resume.json().data.runs.length, 1, resume.body)
    assert.equal(resume.json().data.runs[0].projectCode, 'WEB')

    const completed = await waitForSnapshot(
      app,
      mission.id,
      (value) =>
        value.mission.phase === 'completed' &&
        value.mission.analysis.state === 'complete' &&
        value.mission.analysis.reports.some((report: any) => report.projectCode === 'API') &&
        value.mission.analysis.reports.some((report: any) => report.projectCode === 'WEB'),
      'completed resumed analysis round',
    )
    const analysisRuns = completed.turns.filter((run: any) => run.turnKind === 'analysis')
    assert.equal(analysisRuns.filter((run: any) => run.projectCode === 'API').length, 1)
    assert.equal(analysisRuns.filter((run: any) => run.projectCode === 'WEB').length, 1)
  } finally {
    await instance.close()
  }
})
