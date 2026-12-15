import test from 'node:test'
import assert from 'node:assert/strict'
import { createRelayApp } from '../src/app.js'
import { SCHEMA_VERSION } from '../src/migrations.js'
import { createTempGitRepo, createTestApp, makeTempDir, waitForRunState } from './helper.js'

function outboxPrompt(json: unknown): string {
  return `Implement the requested change.\nRELAY_OUTBOX_JSON: ${Buffer.from(JSON.stringify(json), 'utf8').toString('base64')}`
}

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

test('Collaboration: threads, edges, pending turns, handoff freeze, auto-start, outbox messages and escalation', async () => {
  const root = makeTempDir('relay-collab-')
  const instance = await createTestApp(root)
  const { app } = instance
  try {
    const frontend = await createProject(app, root, 'WEB')
    const orders = await createProject(app, root, 'ORDERS')
    const payments = await createProject(app, root, 'PAY')

    const missionRes = await app.inject({
      method: 'POST',
      url: '/api/v1/missions',
      payload: {
        name: 'Guest checkout',
        owner: 'Ada',
        projectIds: [frontend.id, orders.id, payments.id],
        brief: 'Add guest checkout across web, orders and payments.',
      },
    })
    assert.equal(missionRes.statusCode, 201, missionRes.body)
    const mission = missionRes.json().data.mission
    assert.equal(mission.threads.length, 3)

    const snapshot = await app.inject({
      method: 'GET',
      url: `/api/v1/missions/${mission.id}/collaboration`,
    })
    assert.equal(snapshot.statusCode, 200)
    const threads = snapshot.json().data.threads
    const webThread = threads.find((thread: any) => thread.projectId === frontend.id)
    const ordersThread = threads.find((thread: any) => thread.projectId === orders.id)
    const payThread = threads.find((thread: any) => thread.projectId === payments.id)
    assert.ok(webThread && ordersThread && payThread)

    for (const target of [ordersThread, payThread]) {
      const edgeRes = await app.inject({
        method: 'POST',
        url: `/api/v1/missions/${mission.id}/edges`,
        payload: { fromThreadId: webThread.id, toThreadId: target.id },
      })
      assert.equal(edgeRes.statusCode, 201, edgeRes.body)
      assert.equal(edgeRes.json().data.edge.state, 'waiting')
    }

    // Downstream work turns wait without acquiring a worktree or a writer lock.
    const ordersTurnRes = await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${mission.id}/threads/${ordersThread.id}/turns`,
      payload: { kind: 'work', task: 'Build order API', prompt: 'Build order API' },
    })
    assert.equal(ordersTurnRes.statusCode, 201, ordersTurnRes.body)
    const ordersTurn = ordersTurnRes.json().data.run
    assert.equal(ordersTurn.turnState, 'pending_dependency')
    assert.equal(ordersTurn.state, 'queued')

    const payTurnRes = await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${mission.id}/threads/${payThread.id}/turns`,
      payload: { kind: 'work', task: 'Build payment API', prompt: 'Build payment API' },
    })
    assert.equal(payTurnRes.statusCode, 201, payTurnRes.body)
    const payTurn = payTurnRes.json().data.run
    assert.equal(payTurn.turnState, 'pending_dependency')

    // Upstream produces a handoff and a question.
    const webTurnRes = await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${mission.id}/threads/${webThread.id}/turns`,
      payload: {
        kind: 'work',
        task: 'Define checkout interface',
        prompt: outboxPrompt({
          schemaVersion: 1,
          status: 'completed',
          summary: 'Defined checkout API',
          handoff: {
            title: 'Checkout API v1',
            kind: 'interface',
            summary: 'POST /checkout and error codes',
            content: '# Checkout API v1\n\nPOST /checkout',
          },
          messages: [
            { to: '*', type: 'note', body: 'Contract v1 is ready.' },
          ],
        }),
      },
    })
    assert.equal(webTurnRes.statusCode, 201, webTurnRes.body)
    const webTurn = await waitForRunState(app, webTurnRes.json().data.run.id, ['waiting', 'failed'])
    assert.equal(webTurn.state, 'waiting')
    assert.equal(webTurn.turnState, 'review')

    const afterWeb = await app.inject({
      method: 'GET',
      url: `/api/v1/missions/${mission.id}/collaboration`,
    })
    const afterWebData = afterWeb.json().data
    assert.equal(afterWebData.edges.every((edge: any) => edge.state === 'waiting'), true)
    assert.equal(afterWebData.messages.some((message: any) => message.type === 'note'), true)
    const handoffArtifact = webTurn.evidence.artifacts.find((artifact: any) => artifact.kind === 'handoff')
    assert.ok(handoffArtifact)
    assert.ok(webTurn.handoffArtifactId)

    const handoffBefore = await app.inject({
      method: 'GET',
      url: `/api/v1/artifacts/${webTurn.handoffArtifactId}`,
    })
    assert.equal(handoffBefore.statusCode, 200)
    assert.match(handoffBefore.json().data.artifact.content, /Checkout API v1/)

    const handoffFilter = await app.inject({
      method: 'GET',
      url: '/api/v1/artifacts?kind=handoff',
    })
    assert.equal(handoffFilter.statusCode, 200, handoffFilter.body)
    assert.ok(handoffFilter.json().data.total >= 1)
    assert.ok(handoffFilter.json().data.kindCounts.handoff >= 1)

    const editHandoff = await app.inject({
      method: 'PATCH',
      url: `/api/v1/runs/${webTurn.id}/handoff`,
      payload: {
        title: 'Checkout API v1 (edited)',
        summary: 'Edited by the operator before freeze',
        content: '# Checkout API v1\n\nEdited by the operator before freeze.',
      },
    })
    assert.equal(editHandoff.statusCode, 200, editHandoff.body)
    const editedHandoffId = editHandoff.json().data.artifact.id
    assert.notEqual(editedHandoffId, webTurn.handoffArtifactId)
    const editedArtifact = await app.inject({
      method: 'GET',
      url: `/api/v1/artifacts/${editedHandoffId}`,
    })
    assert.match(editedArtifact.json().data.artifact.content, /Edited by the operator/)

    // Human acceptance freezes the handoff and starts downstream turns.
    const acceptRes = await app.inject({
      method: 'POST',
      url: `/api/v1/runs/${webTurn.id}/accept-evidence`,
      payload: { note: 'Handoff reviewed' },
    })
    assert.equal(acceptRes.statusCode, 200, acceptRes.body)

    const ordersSettled = await waitForRunState(app, ordersTurn.id, ['waiting', 'failed'], 20_000)
    const paySettled = await waitForRunState(app, payTurn.id, ['waiting', 'failed'], 20_000)
    assert.equal(ordersSettled.state, 'waiting')
    assert.equal(paySettled.state, 'waiting')
    assert.equal(ordersSettled.threadId, ordersThread.id)
    assert.equal(ordersSettled.turnIndex, 1)

    const frozen = await app.inject({
      method: 'GET',
      url: `/api/v1/missions/${mission.id}/collaboration`,
    })
    const frozenData = frozen.json().data
    assert.equal(frozenData.edges.every((edge: any) => edge.state === 'frozen' || edge.state === 'completed'), true)
    assert.equal(frozenData.edges.every((edge: any) => Boolean(edge.handoffArtifactId)), true)
    assert.equal(frozenData.edges.every((edge: any) => edge.handoffArtifactId === editedHandoffId), true)
    const missionWithEdges = await app.inject({
      method: 'GET',
      url: `/api/v1/missions/${mission.id}`,
    })
    const projected = missionWithEdges.json().data.mission.dependencies
    assert.equal(projected.length, 2)
    assert.equal(projected.every((dep: any) => dep.from === 'WEB'), true)
    assert.deepEqual(
      projected.map((dep: any) => dep.to).sort(),
      ['ORDERS', 'PAY'],
    )

    // A follow-up work turn can ask a downstream question.
    const questionTurnRes = await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${mission.id}/threads/${webThread.id}/turns`,
      payload: {
        kind: 'work',
        task: 'Ask checkout error contract',
        prompt: outboxPrompt({
          schemaVersion: 1,
          status: 'completed',
          summary: 'Asked a question',
          messages: [
            {
              to: 'ORDERS',
              type: 'question',
              topic: 'checkout-error',
              body: 'Which error code should checkout return?',
            },
          ],
        }),
      },
    })
    assert.equal(questionTurnRes.statusCode, 201, questionTurnRes.body)
    const questionTurn = await waitForRunState(app, questionTurnRes.json().data.run.id, ['waiting', 'failed'], 20_000)
    assert.equal(questionTurn.state, 'waiting')
    assert.equal(questionTurn.turnState, 'waiting_reply')
    const withQuestion = await app.inject({
      method: 'GET',
      url: `/api/v1/missions/${mission.id}/collaboration`,
    })
    assert.equal(
      withQuestion.json().data.messages.some((message: any) => message.type === 'question' && message.state === 'pending'),
      true,
    )

    for (const runId of [ordersSettled.id, paySettled.id]) {
      const accepted = await app.inject({
        method: 'POST',
        url: `/api/v1/runs/${runId}/accept-evidence`,
        payload: { note: 'downstream accepted' },
      })
      assert.equal(accepted.statusCode, 200, accepted.body)
    }

    // Escalation created from an outbox requiresHuman flag, then resolved from the inbox.
    const escalateTurnRes = await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${mission.id}/threads/${payThread.id}/turns`,
      payload: {
        kind: 'work',
        task: 'Resolve payment callback',
        prompt: outboxPrompt({
          schemaVersion: 1,
          status: 'escalate',
          summary: 'Need the public callback URL',
          messages: [
            {
              to: 'WEB',
              type: 'question',
              topic: 'callback-url',
              body: 'Who supplies the public callback URL?',
              requiresHuman: true,
            },
          ],
        }),
      },
    })
    assert.equal(escalateTurnRes.statusCode, 201, escalateTurnRes.body)
    const escalated = await waitForRunState(app, escalateTurnRes.json().data.run.id, ['blocked', 'failed'], 20_000)
    assert.equal(escalated.state, 'blocked')
    assert.equal(escalated.turnState, 'escalated')

    const inbox = await app.inject({ method: 'GET', url: '/api/v1/inbox?state=pending' })
    assert.equal(inbox.statusCode, 200)
    const pending = inbox.json().data.items
    assert.equal(pending.length, 1)
    const escalation = pending[0]

    const decideRes = await app.inject({
      method: 'POST',
      url: `/api/v1/inbox/${escalation.id}/decide`,
      payload: { decision: 'answer', body: 'The web app supplies /checkout/callback.' },
    })
    assert.equal(decideRes.statusCode, 200, decideRes.body)
    const afterDecide = await app.inject({ method: 'GET', url: '/api/v1/inbox?state=pending' })
    assert.equal(afterDecide.json().data.items.length, 0)

    // Schema migration and pagination are active.
    const version = instance.services.db.prepare('PRAGMA user_version').get() as { user_version: number }
    assert.equal(Number(version.user_version), SCHEMA_VERSION)
    const paged = await app.inject({ method: 'GET', url: '/api/v1/runs?limit=1&eventLimit=1' })
    assert.equal(paged.statusCode, 200)
    assert.equal(paged.json().data.items.length, 1)
    assert.ok(paged.json().data.total >= 3)
    assert.ok(paged.json().data.items[0].events.length <= 1)
  } finally {
    await instance.close()
  }
})

test('Mission completes and handoff-only turns can be accepted without tests', async () => {
  const root = makeTempDir('relay-complete-')
  const instance = await createTestApp(root)
  const { app } = instance
  try {
    const project = await createProject(app, root, 'SOLO')
    const missionRes = await app.inject({
      method: 'POST',
      url: '/api/v1/missions',
      payload: {
        name: 'Solo mission',
        owner: 'Ada',
        projectIds: [project.id],
        brief: 'Produce a design handoff.',
      },
    })
    const mission = missionRes.json().data.mission
    const thread = mission.threads[0]
    const turnRes = await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${mission.id}/threads/${thread.id}/turns`,
      payload: {
        kind: 'work',
        task: 'Write design handoff',
        prompt: `MODE:NO_TESTS\n${outboxPrompt({
          schemaVersion: 1,
          status: 'completed',
          summary: 'Design handoff complete',
          handoff: {
            title: 'Design v1',
            kind: 'design',
            summary: 'Design notes',
            content: '# Design v1\n\nNo code, handoff only.',
          },
          messages: [],
        })}`,
      },
    })
    assert.equal(turnRes.statusCode, 201, turnRes.body)
    const run = await waitForRunState(app, turnRes.json().data.run.id, ['waiting', 'failed'], 20_000)
    assert.equal(run.state, 'waiting')
    assert.equal(run.evidence.testsPassed, 0)
    assert.ok(run.evidence.artifacts.some((artifact: any) => artifact.kind === 'handoff'))

    const accept = await app.inject({
      method: 'POST',
      url: `/api/v1/runs/${run.id}/accept-evidence`,
      payload: { note: 'design handoff accepted' },
    })
    assert.equal(accept.statusCode, 200, accept.body)

    const missionAfter = await app.inject({ method: 'GET', url: `/api/v1/missions/${mission.id}` })
    assert.equal(missionAfter.json().data.mission.status, 'completed')
    const threadAfter = await app.inject({
      method: 'GET',
      url: `/api/v1/missions/${mission.id}/collaboration`,
    })
    assert.equal(threadAfter.json().data.threads[0].state, 'completed')

    // A following turn without a new outbox must not replay the previous handoff.
    const followUpRes = await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${mission.id}/threads/${thread.id}/turns`,
      payload: {
        kind: 'work',
        task: 'Follow-up without outbox',
        prompt: 'MODE:NO_TESTS write a follow-up change but do not create an outbox',
      },
    })
    assert.equal(followUpRes.statusCode, 201, followUpRes.body)
    const followUp = await waitForRunState(app, followUpRes.json().data.run.id, ['waiting', 'failed'], 20_000)
    assert.equal(followUp.state, 'waiting')
    assert.equal(
      followUp.evidence.artifacts.filter((artifact: any) => artifact.kind === 'handoff').length,
      0,
    )
    const missionWatching = await app.inject({
      method: 'GET',
      url: `/api/v1/missions/${mission.id}`,
    })
    assert.equal(missionWatching.json().data.mission.status, 'watching')
  } finally {
    await instance.close()
  }
})

test('Auto heterogeneous cross-review runs on a different harness after acceptance', async () => {
  const root = makeTempDir('relay-cross-review-')
  const instance = await createTestApp(root)
  const { app } = instance
  try {
    const repo = createTempGitRepo(root, 'cross-review-repo')
    const projectRes = await app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      payload: {
        code: 'CROSS',
        name: 'Cross Review Repo',
        path: repo,
        allowedHarnesses: ['PI', 'DSH'],
        autoCrossReview: true,
      },
    })
    assert.equal(projectRes.statusCode, 201, projectRes.body)
    const project = projectRes.json().data.project

    const missionRes = await app.inject({
      method: 'POST',
      url: '/api/v1/missions',
      payload: {
        name: 'Cross review mission',
        owner: 'Ada',
        projectIds: [project.id],
        brief: 'Verify heterogeneous review.',
      },
    })
    const mission = missionRes.json().data.mission
    const thread = mission.threads[0]

    const turnRes = await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${mission.id}/threads/${thread.id}/turns`,
      payload: {
        kind: 'work',
        task: 'Implement reviewed change',
        prompt: 'Implement the reviewed change and run tests.',
      },
    })
    assert.equal(turnRes.statusCode, 201, turnRes.body)
    const workRun = await waitForRunState(app, turnRes.json().data.run.id, ['waiting', 'failed'], 20_000)
    assert.equal(workRun.state, 'waiting')

    const accept = await app.inject({
      method: 'POST',
      url: `/api/v1/runs/${workRun.id}/accept-evidence`,
      payload: { note: 'accepted for cross-review' },
    })
    assert.equal(accept.statusCode, 200, accept.body)

    const deadline = Date.now() + 25_000
    let reviewRun: any = null
    while (Date.now() < deadline) {
      const snapshot = await app.inject({
        method: 'GET',
        url: `/api/v1/missions/${mission.id}/collaboration`,
      })
      const turns = snapshot.json().data.turns
      reviewRun = turns.find((run: any) => run.turnKind === 'review')
      if (reviewRun) break
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
    assert.ok(reviewRun, 'cross-review turn was not scheduled')
    assert.equal(reviewRun.harness, 'DSH')
    assert.equal(reviewRun.parentRunId, workRun.id)

    const settled = await waitForRunState(app, reviewRun.id, ['completed', 'failed', 'waiting'], 25_000)
    assert.equal(settled.state, 'completed')

    const reviewed = await waitForCrossReview(app, workRun.id, 'approved')
    assert.equal(reviewed.result.crossReview.reviewer, 'DSH')
    assert.equal(reviewed.result.crossReview.state, 'approved')
    assert.match(reviewed.result.crossReview.note, /fake DSH|approved/i)
  } finally {
    await instance.close()
  }
})

test('Manual adversarial review queues a heterogeneous reviewer and rejects self-review', async () => {
  const root = makeTempDir('relay-adversarial-review-')
  const instance = await createTestApp(root)
  const { app } = instance
  try {
    const repo = createTempGitRepo(root, 'adversarial-repo')
    const projectRes = await app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      payload: {
        code: 'ADV',
        name: 'Adversarial Repo',
        path: repo,
        allowedHarnesses: ['PI', 'DSH'],
        autoCrossReview: false,
      },
    })
    assert.equal(projectRes.statusCode, 201, projectRes.body)
    const project = projectRes.json().data.project

    const missionRes = await app.inject({
      method: 'POST',
      url: '/api/v1/missions',
      payload: {
        name: 'Adversarial review mission',
        owner: 'Ada',
        projectIds: [project.id],
        brief: 'Review a finished work run adversarially.',
      },
    })
    const mission = missionRes.json().data.mission
    const thread = mission.threads[0]

    const turnRes = await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${mission.id}/threads/${thread.id}/turns`,
      payload: {
        kind: 'work',
        task: 'Implement adversarial target',
        prompt: outboxPrompt({ status: 'completed', summary: 'Implemented target.' }),
      },
    })
    assert.equal(turnRes.statusCode, 201, turnRes.body)
    const workRun = await waitForRunState(app, turnRes.json().data.run.id, ['waiting', 'failed'], 20_000)
    assert.equal(workRun.state, 'waiting')

    const accept = await app.inject({
      method: 'POST',
      url: `/api/v1/runs/${workRun.id}/accept-evidence`,
      payload: { note: 'accepted before adversarial review' },
    })
    assert.equal(accept.statusCode, 200, accept.body)

    const selfReview = await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${mission.id}/runs/${workRun.id}/review`,
      payload: { reviewer: 'PI' },
    })
    assert.equal(selfReview.statusCode, 400, selfReview.body)

    const reviewRes = await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${mission.id}/runs/${workRun.id}/review`,
      payload: { reviewer: 'DSH' },
    })
    assert.equal(reviewRes.statusCode, 201, reviewRes.body)
    const review = reviewRes.json().data.review
    assert.equal(review.harness, 'DSH')
    assert.equal(review.parentRunId, workRun.id)
    assert.equal(review.turnKind, 'review')

    const settled = await waitForRunState(app, review.id, ['completed', 'failed', 'waiting'], 25_000)
    assert.equal(settled.state, 'completed')
    const reviewed = await waitForCrossReview(app, workRun.id, 'approved')
    assert.equal(reviewed.result.crossReview.reviewer, 'DSH')
  } finally {
    await instance.close()
  }
})

async function waitForCrossReview(app: any, runId: string, state: string, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const res = await app.inject({ method: 'GET', url: `/api/v1/runs/${runId}` })
    const run = res.json().data.run
    if (run.result?.crossReview?.state === state) return run
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  throw new Error(`cross-review did not reach ${state}`)
}

test('Contract-change approval gate holds a run until a human approves it', async () => {
  const root = makeTempDir('relay-contract-gate-')
  const instance = await createTestApp(root)
  const { app } = instance
  try {
    const repo = createTempGitRepo(root, 'contract-gate-repo')
    const projectRes = await app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      payload: {
        code: 'GATE',
        name: 'Contract Gate Repo',
        path: repo,
        allowedHarnesses: ['PI'],
        autoCrossReview: false,
      },
    })
    const project = projectRes.json().data.project

    const bootstrap = await app.inject({ method: 'GET', url: '/api/v1/bootstrap' })
    const config = bootstrap.json().data.config
    const putConfig = await app.inject({
      method: 'PUT',
      url: '/api/v1/config',
      payload: {
        config: {
          ...config,
          approvalTriggers: { ...config.approvalTriggers, contractChange: true },
        },
      },
    })
    assert.equal(putConfig.statusCode, 200, putConfig.body)

    const missionRes = await app.inject({
      method: 'POST',
      url: '/api/v1/missions',
      payload: {
        name: 'Contract gate mission',
        owner: 'Ada',
        projectIds: [project.id],
        brief: 'Validate contract approval.',
      },
    })
    const mission = missionRes.json().data.mission
    const thread = mission.threads[0]
    const turnRes = await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${mission.id}/threads/${thread.id}/turns`,
      payload: {
        kind: 'work',
        task: 'Change checkout contract',
        prompt: 'MODE:CONTRACT_CHANGE rewrite the checkout contract.',
      },
    })
    assert.equal(turnRes.statusCode, 201, turnRes.body)
    const gated = await waitForRunState(app, turnRes.json().data.run.id, ['blocked', 'failed'], 20_000)
    assert.equal(gated.state, 'blocked')
    assert.equal(gated.turnState, 'review')

    const pending = instance.services.db
      .prepare("SELECT id, trigger_type FROM approvals WHERE run_id = ? AND state = 'pending'")
      .get(gated.id) as { id: string; trigger_type: string } | undefined
    assert.ok(pending)
    assert.equal(pending.trigger_type, 'contractChange')

    const earlyAccept = await app.inject({
      method: 'POST',
      url: `/api/v1/runs/${gated.id}/accept-evidence`,
      payload: {},
    })
    assert.equal(earlyAccept.statusCode, 422)

    const approve = await app.inject({
      method: 'POST',
      url: `/api/v1/approvals/${pending.id}/decide`,
      payload: { decision: 'approved', note: 'contract reviewed' },
    })
    assert.equal(approve.statusCode, 200, approve.body)
    const reopened = await app.inject({
      method: 'GET',
      url: `/api/v1/runs/${gated.id}`,
    })
    assert.equal(reopened.json().data.run.state, 'waiting')

    const accept = await app.inject({
      method: 'POST',
      url: `/api/v1/runs/${gated.id}/accept-evidence`,
      payload: { note: 'accepted after approval' },
    })
    assert.equal(accept.statusCode, 200, accept.body)
    assert.equal(accept.json().data.run.state, 'passed')

    const bootstrap2 = await app.inject({ method: 'GET', url: '/api/v1/bootstrap' })
    const config2 = bootstrap2.json().data.config
    await app.inject({
      method: 'PUT',
      url: '/api/v1/config',
      payload: {
        config: {
          ...config2,
          approvalTriggers: { ...config2.approvalTriggers, contractChange: false, externalPush: true },
        },
      },
    })
    const pushTurnRes = await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${mission.id}/threads/${thread.id}/turns`,
      payload: {
        kind: 'work',
        task: 'Push to remote',
        prompt: 'MODE:EXTERNAL_PUSH push the branch.',
      },
    })
    assert.equal(pushTurnRes.statusCode, 201, pushTurnRes.body)
    const pushGated = await waitForRunState(
      app,
      pushTurnRes.json().data.run.id,
      ['blocked', 'failed'],
      20_000,
    )
    assert.equal(pushGated.state, 'blocked')
    const pushApproval = instance.services.db
      .prepare("SELECT id, trigger_type FROM approvals WHERE run_id = ? AND state = 'pending'")
      .get(pushGated.id) as { id: string; trigger_type: string } | undefined
    assert.ok(pushApproval)
    assert.equal(pushApproval.trigger_type, 'externalPush')

    const reject = await app.inject({
      method: 'POST',
      url: `/api/v1/approvals/${pushApproval.id}/decide`,
      payload: { decision: 'rejected', note: 'push not allowed' },
    })
    assert.equal(reject.statusCode, 200, reject.body)
    const rejectedRun = await app.inject({ method: 'GET', url: `/api/v1/runs/${pushGated.id}` })
    assert.equal(rejectedRun.json().data.run.state, 'canceled')
  } finally {
    await instance.close()
  }
})

test('Agent messages get a plain headline and long details are moved to the handoff', async () => {
  const root = makeTempDir('relay-message-style-')
  const instance = await createTestApp(root)
  const { app } = instance
  try {
    const project = await createProject(app, root, 'STYLE')
    const missionRes = await app.inject({
      method: 'POST',
      url: '/api/v1/missions',
      payload: {
        name: 'Message style',
        owner: 'Ada',
        projectIds: [project.id],
        brief: 'Keep collaboration messages short and plain.',
      },
    })
    const mission = missionRes.json().data.mission
    const thread = mission.threads[0]
    const longBody = `Checkout contract is ready. ${'Implementation detail. '.repeat(120)}`
    const turnRes = await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${mission.id}/threads/${thread.id}/turns`,
      payload: {
        kind: 'work',
        task: 'Publish a concise message',
        prompt: outboxPrompt({
          schemaVersion: 1,
          status: 'completed',
          summary: 'Message sent',
          messages: [{ to: '*', type: 'note', body: longBody }],
        }),
      },
    })
    assert.equal(turnRes.statusCode, 201, turnRes.body)
    await waitForRunState(app, turnRes.json().data.run.id, ['waiting', 'failed'], 20_000)

    const snapshot = await app.inject({
      method: 'GET',
      url: `/api/v1/missions/${mission.id}/collaboration`,
    })
    const message = snapshot.json().data.messages.find((item: any) => item.type === 'note')
    assert.ok(message)
    assert.equal(message.topic, 'Checkout contract is ready')
    assert.match(message.body, /……（详细技术内容已收进交接记录，点击节点可查看）/)
    assert.ok(message.body.length < longBody.length)
  } finally {
    await instance.close()
  }
})

test('Long discussions show latest messages, page backwards and retain unresolved escalations', async () => {
  const root = makeTempDir('relay-message-pages-')
  const instance = await createTestApp(root)
  const { app, services: { collaboration } } = instance
  try {
    const repo = await createProject(app, root, 'WEB')
    const created = await app.inject({ method: 'POST', url: '/api/v1/missions', payload: {
      name: 'History', owner: 'Ada', projectIds: [repo.id], brief: 'Review a long discussion.',
    } })
    assert.equal(created.statusCode, 201, created.body)
    const { mission } = created.json().data
    const escalation = collaboration.createHumanEscalation(mission.id, mission.threads[0].id, 'Outstanding decision')
    for (let i = 1; i <= 205; i++) collaboration.sendHumanMessage(mission.id, { body: `Note ${i}` })
    const snapshot = collaboration.getSnapshot(mission.id)
    assert.equal(snapshot.hasEarlierMessages, true)
    assert.equal(snapshot.messages.length, 200)
    assert.equal(snapshot.messages[0].body, 'Note 6')
    assert.equal(snapshot.messages.at(-1)?.body, 'Note 205')
    assert.ok(snapshot.escalations.some(item => item.id === escalation.id))
    const url = `/api/v1/missions/${mission.id}/messages`
    const cursor = snapshot.messages[0].seq
    const older = (await app.inject({ method: 'GET', url: `${url}?before=${cursor}&limit=2` })).json().data.items
    assert.deepEqual(older.map((item: { body: string }) => item.body), ['Note 4', 'Note 5'])
    const newer = (await app.inject({ method: 'GET', url: `${url}?after=${cursor}&limit=1` })).json().data.items
    assert.equal(newer[0].body, 'Note 7')
  } finally {
    await instance.close()
  }
})

test('Auth token protects the API while health stays public', async () => {
  const root = makeTempDir('relay-auth-')
  const app = await createRelayApp({
    env: {},
    dataDir: `${root}/data`,
    host: '127.0.0.1',
    port: 0,
    probeOnStart: false,
    probeIntervalSec: 0,
    logger: false,
    authToken: 'secret-token',
  })
  try {
    const health = await app.app.inject({ method: 'GET', url: '/api/v1/health' })
    assert.equal(health.statusCode, 200)
    const denied = await app.app.inject({ method: 'GET', url: '/api/v1/bootstrap' })
    assert.equal(denied.statusCode, 401)
    assert.equal(denied.json().error.code, 'UNAUTHORIZED')
    const allowed = await app.app.inject({
      method: 'GET',
      url: '/api/v1/bootstrap',
      headers: { authorization: 'Bearer secret-token' },
    })
    assert.equal(allowed.statusCode, 200)
  } finally {
    await app.close()
  }
})
