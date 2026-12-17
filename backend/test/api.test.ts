import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { createRelayApp } from '../src/app.js'
import { createTempGitRepo, createTestApp, makeTempDir, waitForRunState } from './helper.js'

test('Core REST lifecycle: health, bootstrap, config, probe, project, mission, PI/DSH/OPENCODE runs, diff, artifacts, evidence acceptance', async () => {
  const root = makeTempDir('relay-api-')
  const repoDir = createTempGitRepo(root, 'checkout-web')
  const instance = await createTestApp(root)
  const { app } = instance

  try {
    const health = await app.inject({ method: 'GET', url: '/api/v1/health' })
    assert.equal(health.statusCode, 200)
    const healthBody = health.json()
    assert.equal(healthBody.ok, true)
    assert.equal(healthBody.data.dbOk, true)
    assert.equal(typeof healthBody.serverTime, 'string')

    const bootstrap = await app.inject({ method: 'GET', url: '/api/v1/bootstrap' })
    assert.equal(bootstrap.statusCode, 200)
    const bootBody = bootstrap.json()
    assert.equal(bootBody.ok, true)
    assert.equal(Array.isArray(bootBody.data.missions), true)
    assert.equal(bootBody.data.config.harnesses.length, 3)

    const probeAll = await app.inject({ method: 'POST', url: '/api/v1/harnesses/probe' })
    assert.equal(probeAll.statusCode, 200)
    const probeBody = probeAll.json()
    assert.equal(probeBody.data.harnesses.length, 3)
    for (const h of probeBody.data.harnesses) {
      assert.equal(h.status, 'online')
      assert.equal(h.capabilities.midRunInput, false)
      assert.equal(h.capabilities.pause, false)
    }

    const probeOne = await app.inject({ method: 'POST', url: '/api/v1/harnesses/PI/probe' })
    assert.equal(probeOne.statusCode, 200)
    assert.equal(probeOne.json().data.harness.version, '1.7.0-fake')

    // Config rejects liveSimulation=true and preserves hard capability ceilings
    const badCfg = structuredClone(bootBody.data.config)
    badCfg.liveSimulation = true
    const badCfgRes = await app.inject({
      method: 'PUT',
      url: '/api/v1/config',
      payload: { config: badCfg },
    })
    assert.equal(badCfgRes.statusCode, 422)
    assert.equal(badCfgRes.json().error.code, 'CAPABILITY_UNSUPPORTED')

    // Register project + idempotency check
    const projPayload = {
      code: 'CHK',
      name: 'Checkout Web',
      path: repoDir,
      allowedHarnesses: ['PI', 'DSH', 'OPENCODE'],
      autoCrossReview: false,
    }
    const p1 = await app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: { 'idempotency-key': 'reg-proj-1' },
      payload: projPayload,
    })
    assert.equal(p1.statusCode, 201)
    const project = p1.json().data.project
    assert.equal(project.code, 'CHK')
    assert.equal(project.branch, 'main')

    const p1Replay = await app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: { 'idempotency-key': 'reg-proj-1' },
      payload: projPayload,
    })
    assert.equal(p1Replay.statusCode, 201)
    assert.equal(p1Replay.json().data.project.id, project.id)

    const p1Conflict = await app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: { 'idempotency-key': 'reg-proj-1' },
      payload: { ...projPayload, name: 'Different Name' },
    })
    assert.equal(p1Conflict.statusCode, 409)
    assert.equal(p1Conflict.json().error.code, 'IDEMPOTENCY_KEY_REUSED')

    const duplicatePath = await app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      payload: {
        code: 'CHK2',
        name: 'Checkout Duplicate',
        path: repoDir,
        allowedHarnesses: ['PI'],
      },
    })
    assert.equal(duplicatePath.statusCode, 409)
    assert.equal(duplicatePath.json().error.code, 'RESOURCE_IN_USE')

    const ordRepoDir = createTempGitRepo(root, 'order-api')
    const ordProject = (
      await app.inject({
        method: 'POST',
        url: '/api/v1/projects',
        payload: {
          code: 'ORD',
          name: 'Order API',
          path: ordRepoDir,
          allowedHarnesses: ['PI', 'DSH'],
        },
      })
    ).json().data.project

    // Reject emptying allowedHarnesses
    const badProjPatch = await app.inject({
      method: 'PATCH',
      url: `/api/v1/projects/${project.id}`,
      payload: { allowedHarnesses: [] },
    })
    assert.equal(badProjPatch.statusCode, 400)

    // Create mission & update dependencies
    const mRes = await app.inject({
      method: 'POST',
      url: '/api/v1/missions',
      payload: {
        name: 'Tax Presentment Rollout',
        owner: 'Ada',
        projectIds: [project.id, ordProject.id],
        brief: 'Implement tax presentment across checkout.',
      },
    })
    assert.equal(mRes.statusCode, 201)
    const mission = mRes.json().data.mission
    assert.equal(mission.status, 'planned')

    // Each legacy dispatch now becomes a collaboration work turn. Use one
    // mission/thread per independent adapter scenario so the one-active-turn
    // invariant does not force unrelated runs to queue.
    const createRunMission = async (name: string) => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/missions',
        payload: {
          name,
          owner: 'Ada',
          projectIds: [project.id],
          brief: `Fixture mission for ${name}.`,
        },
      })
      assert.equal(res.statusCode, 201, res.body)
      return res.json().data.mission
    }
    const dshMission = await createRunMission('DSH success')
    const dshBadMission = await createRunMission('DSH bad reason')
    const ocMission = await createRunMission('OpenCode success')
    const ocPlainMission = await createRunMission('OpenCode plain log')
    const noTestMission = await createRunMission('PI no tests')
    const abortedMission = await createRunMission('PI aborted')

    const mPatch = await app.inject({
      method: 'PATCH',
      url: `/api/v1/missions/${mission.id}`,
      payload: {
        dependencies: [
          {
            id: 'dep-1',
            label: '税额契约冻结',
            labelEn: 'Tax contract frozen',
            from: 'CHK',
            to: 'ORD',
            state: 'active',
            detail: 'v1',
            detailEn: 'v1',
          },
        ],
      },
    })
    assert.equal(mPatch.statusCode, 200)
    assert.equal(mPatch.json().data.mission.dependencies.length, 1)
    const edgeAfterPatch = await app.inject({
      method: 'GET',
      url: `/api/v1/missions/${mission.id}/collaboration`,
    })
    assert.equal(edgeAfterPatch.json().data.edges.length, 1)
    const clearDeps = await app.inject({
      method: 'PATCH',
      url: `/api/v1/missions/${mission.id}`,
      payload: { dependencies: [] },
    })
    assert.equal(clearDeps.statusCode, 200)
    assert.equal(clearDeps.json().data.mission.dependencies.length, 0)
    const edgesAfterClear = await app.inject({
      method: 'GET',
      url: `/api/v1/missions/${mission.id}/collaboration`,
    })
    assert.equal(edgesAfterClear.json().data.edges.length, 0)

    // 1) PI run with tests -> waiting -> accept evidence -> passed
    const piRunRes = await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${mission.id}/runs`,
      payload: {
        projectId: project.id,
        task: 'Implement PI tax helper',
        harness: 'PI',
        prompt: 'MODE:SUCCESS add pi helper and run tests',
      },
    })
    assert.equal(piRunRes.statusCode, 201)
    const piRunId = piRunRes.json().data.run.id
    const piSettled = await waitForRunState(app, piRunId, ['waiting', 'failed'])
    assert.equal(piSettled.state, 'waiting')
    assert.ok(piSettled.threadId, 'legacy dispatch must create a collaboration turn')
    assert.equal(piSettled.turnKind, 'work')
    assert.equal(piSettled.turnIndex, 1)
    assert.ok(piSettled.evidence.filesTouched >= 1)
    assert.equal(piSettled.evidence.testsPassed, 3)
    assert.equal(piSettled.evidence.testsFailed, 0)
    assert.ok(piSettled.result.testCases.length >= 3)
    assert.equal(piSettled.result.testCases[0].status, 'passed')
    assert.match(piSettled.result.contractImpact, /未检测到/)

    // Guide/Pause/Resume must return 422 CAPABILITY_UNSUPPORTED
    for (const action of ['guide', 'pause', 'resume'] as const) {
      const ctrl = await app.inject({
        method: 'POST',
        url: `/api/v1/runs/${piRunId}/${action}`,
        payload: action === 'guide' ? { message: 'focus on tax' } : {},
      })
      assert.equal(ctrl.statusCode, 422)
      assert.equal(ctrl.json().error.code, 'CAPABILITY_UNSUPPORTED')
    }

    // Real git diff + logs + events + capsule + artifact download SHA-256 verification
    const diffRes = await app.inject({ method: 'GET', url: `/api/v1/runs/${piRunId}/diff` })
    assert.equal(diffRes.statusCode, 200)
    assert.ok(diffRes.json().data.filesTouched >= 1)

    const logsRes = await app.inject({ method: 'GET', url: `/api/v1/runs/${piRunId}/logs?offset=0&limit=50` })
    assert.equal(logsRes.statusCode, 200)
    assert.ok(logsRes.json().data.lines.length > 0)

    const eventsRes = await app.inject({ method: 'GET', url: `/api/v1/runs/${piRunId}/events?limit=2` })
    assert.equal(eventsRes.statusCode, 200)
    assert.ok(eventsRes.json().data.items.length > 0)

    const capsuleRes = await app.inject({ method: 'POST', url: `/api/v1/runs/${piRunId}/capsule` })
    assert.equal(capsuleRes.statusCode, 201)
    const capsuleArt = capsuleRes.json().data.artifact
    assert.equal(capsuleArt.kind, 'capsule')

    const artList = await app.inject({ method: 'GET', url: `/api/v1/artifacts?runId=${piRunId}` })
    assert.equal(artList.statusCode, 200)
    assert.ok(artList.json().data.total >= 3)
    assert.ok(artList.json().data.kindCounts.patch >= 1)
    assert.ok(artList.json().data.kindCounts.log >= 1)
    assert.ok(artList.json().data.kindCounts.contract >= 1)

    const artDetail = await app.inject({ method: 'GET', url: `/api/v1/artifacts/${capsuleArt.id}` })
    assert.equal(artDetail.statusCode, 200)
    assert.ok(artDetail.json().data.artifact.content.includes(piRunId))

    const dlRes = await app.inject({ method: 'GET', url: `/api/v1/artifacts/${capsuleArt.id}/download` })
    assert.equal(dlRes.statusCode, 200)
    const expectedSha = dlRes.headers['x-content-sha256']
    assert.equal(typeof expectedSha, 'string')
    assert.ok(String(dlRes.headers['content-disposition']).includes('attachment; filename='))
    const actualSha = createHash('sha256').update(dlRes.rawPayload).digest('hex')
    assert.equal(actualSha, expectedSha)

    const acceptRes = await app.inject({
      method: 'POST',
      url: `/api/v1/runs/${piRunId}/accept-evidence`,
      payload: { note: 'Verified diff and tests.' },
    })
    assert.equal(acceptRes.statusCode, 200, acceptRes.body)
    assert.equal(acceptRes.json().data.run.state, 'passed')

    // 2) DSH run (completed) + DSH bad final.reason must fail
    const dshOkRes = await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${dshMission.id}/runs`,
      payload: {
        projectId: project.id,
        task: 'DSH headless update',
        harness: 'DSH',
        prompt: 'MODE:SUCCESS update dsh file',
      },
    })
    assert.equal(dshOkRes.statusCode, 201)
    const dshSettled = await waitForRunState(app, dshOkRes.json().data.run.id, ['waiting', 'failed'])
    assert.equal(dshSettled.state, 'waiting')
    assert.equal(dshSettled.sessionId, 'session-dsh-fake-001')
    assert.equal(dshSettled.evidence.testsPassed, 2)

    const dshBadRes = await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${dshBadMission.id}/runs`,
      payload: {
        projectId: project.id,
        task: 'DSH aborted reason',
        harness: 'DSH',
        prompt: 'MODE:BAD_REASON should fail even on exit 0',
      },
    })
    const dshBadSettled = await waitForRunState(app, dshBadRes.json().data.run.id, ['failed', 'waiting'])
    assert.equal(dshBadSettled.state, 'failed')

    // 3) OPENCODE run (completed) + plain non-JSON log must fail
    const ocOkRes = await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${ocMission.id}/runs`,
      payload: {
        projectId: project.id,
        task: 'OpenCode json run',
        harness: 'OPENCODE',
        prompt: 'MODE:SUCCESS opencode change',
      },
    })
    const ocSettled = await waitForRunState(app, ocOkRes.json().data.run.id, ['waiting', 'failed'])
    assert.equal(ocSettled.state, 'waiting')
    assert.equal(ocSettled.evidence.testsPassed, 4)

    const ocPlainRes = await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${ocPlainMission.id}/runs`,
      payload: {
        projectId: project.id,
        task: 'OpenCode non-json log',
        harness: 'OPENCODE',
        prompt: 'MODE:PLAIN_LOG must not guess success',
      },
    })
    const ocPlainSettled = await waitForRunState(app, ocPlainRes.json().data.run.id, ['failed', 'waiting'])
    assert.equal(ocPlainSettled.state, 'failed')

    // 4) PI run without tests cannot be accepted (422 EVIDENCE_NOT_READY)
    const noTestRes = await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${noTestMission.id}/runs`,
      payload: {
        projectId: project.id,
        task: 'No tests output',
        harness: 'PI',
        prompt: 'MODE:NO_TESTS edit only',
      },
    })
    const noTestRun = await waitForRunState(app, noTestRes.json().data.run.id, ['waiting', 'failed'])
    assert.equal(noTestRun.state, 'waiting')
    const badAccept = await app.inject({
      method: 'POST',
      url: `/api/v1/runs/${noTestRun.id}/accept-evidence`,
      payload: {},
    })
    assert.equal(badAccept.statusCode, 422)
    assert.equal(badAccept.json().error.code, 'EVIDENCE_NOT_READY')

    // Reassign failed DSH run to PI with capsule generation
    const reassignRes = await app.inject({
      method: 'POST',
      url: `/api/v1/runs/${dshBadSettled.id}/reassign`,
      payload: { harness: 'PI', generateCapsule: true },
    })
    assert.equal(reassignRes.statusCode, 200)
    assert.equal(reassignRes.json().data.run.harness, 'PI')
    assert.equal(reassignRes.json().data.capsuleArtifact.kind, 'capsule')
    await waitForRunState(app, dshBadSettled.id, ['waiting', 'failed'])

    // PI aborted agent_settled must be marked failed and support retry preserving history
    const abortedRes = await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${abortedMission.id}/runs`,
      payload: {
        projectId: project.id,
        task: 'PI aborted run',
        harness: 'PI',
        prompt: 'MODE:ABORTED test',
      },
    })
    const abortedId = abortedRes.json().data.run.id
    const abortedRun = await waitForRunState(app, abortedId, ['failed', 'waiting'])
    assert.equal(abortedRun.state, 'failed')
    const beforeCount = abortedRun.events.length
    const retryRes = await app.inject({
      method: 'POST',
      url: `/api/v1/runs/${abortedId}/retry`,
      payload: { preserveHistory: true },
    })
    assert.equal(retryRes.statusCode, 200)
    const retriedRun = await waitForRunState(app, abortedId, ['failed', 'waiting'])
    assert.ok(retriedRun.attempt >= 2)
    assert.ok(retriedRun.events.length > beforeCount)
    assert.ok(abortedRun.evidence.artifacts.length && abortedRun.evidence.artifacts.every((artifact: { attempt: number }) => artifact.attempt === 1))
    assert.ok(retriedRun.evidence.artifacts.length && retriedRun.evidence.artifacts.every((artifact: { attempt: number }) => artifact.attempt === 2))
    const archive = await app.inject({ method: 'GET', url: `/api/v1/artifacts?runId=${abortedId}` })
    assert.deepEqual(new Set(archive.json().data.items.map((artifact: { attempt: number }) => artifact.attempt)), new Set([1, 2]))
  } finally {
    await instance.close()
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 })
  }
})

test('One-writer lock queuing, cancel release, force-unlock approval transaction, and SSE Last-Event-ID replay', async () => {
  const root = makeTempDir('relay-lock-sse-')
  const repoDir = createTempGitRepo(root, 'order-api')
  const instance = await createTestApp(root)
  const { app } = instance

  try {
    await app.inject({ method: 'POST', url: '/api/v1/harnesses/probe' })
    const project = (
      await app.inject({
        method: 'POST',
        url: '/api/v1/projects',
        payload: {
          code: 'ORD',
          name: 'Order API',
          path: repoDir,
          allowedHarnesses: ['PI', 'DSH'],
        },
      })
    ).json().data.project
    const mission = (
      await app.inject({
        method: 'POST',
        url: '/api/v1/missions',
        payload: {
          name: 'Order Lock Test',
          owner: 'Lin',
          projectIds: [project.id],
          brief: 'Test one-writer lock and approvals.',
        },
      })
    ).json().data.mission

    const mission2 = (
      await app.inject({
        method: 'POST',
        url: '/api/v1/missions',
        payload: {
          name: 'Order Lock Test Queue',
          owner: 'Lin',
          projectIds: [project.id],
          brief: 'Second thread for writer lock queueing.',
        },
      })
    ).json().data.mission
    const mission3 = (
      await app.inject({
        method: 'POST',
        url: '/api/v1/missions',
        payload: {
          name: 'Order Lock Test Cancel',
          owner: 'Lin',
          projectIds: [project.id],
          brief: 'Third thread for cancel coverage.',
        },
      })
    ).json().data.mission

    // Start a long-running PI run that holds the writer lock
    const r1Res = await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${mission.id}/runs`,
      payload: {
        projectId: project.id,
        task: 'Long sleeping run',
        harness: 'PI',
        prompt: 'MODE:SLEEP hold lock',
      },
    })
    assert.equal(r1Res.statusCode, 201)
    assert.equal(r1Res.json().data.lockAcquired, false)
    const r1Id = r1Res.json().data.run.id

    // A thread can only own one unfinished turn; a second turn in the same
    // mission thread is rejected rather than silently racing.
    const sameThread = await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${mission.id}/runs`,
      payload: {
        projectId: project.id,
        task: 'Same thread follow-up',
        harness: 'PI',
        prompt: 'MODE:SUCCESS should be rejected',
      },
    })
    assert.equal(sameThread.statusCode, 409)

    // A second mission thread on the same repo must queue without the lock.
    const r2Res = await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${mission2.id}/runs`,
      payload: {
        projectId: project.id,
        task: 'Queued follow-up run',
        harness: 'DSH',
        prompt: 'MODE:SUCCESS run after lock release',
      },
    })
    assert.equal(r2Res.statusCode, 201)
    assert.equal(r2Res.json().data.lockAcquired, false)
    assert.equal(r2Res.json().data.run.state, 'queued')
    const r2Id = r2Res.json().data.run.id

    // Non-force unlock fails with 409 WRITER_LOCK_CONFLICT
    const softUnlock = await app.inject({
      method: 'POST',
      url: `/api/v1/projects/${project.id}/unlock`,
      payload: { force: false },
    })
    assert.equal(softUnlock.statusCode, 409)
    assert.equal(softUnlock.json().error.code, 'WRITER_LOCK_CONFLICT')

    // Force unlock creates pending approval and suspends r1 while preserving lock

    const forceUnlock = await app.inject({
      method: 'POST',
      url: `/api/v1/projects/${project.id}/unlock`,
      payload: { force: true, reason: 'Operator needs lock for hotfix' },
    })

    assert.equal(forceUnlock.statusCode, 200)
    const approval = forceUnlock.json().data.approvalCreated
    assert.ok(approval)
    assert.equal(approval.state, 'pending')
    assert.equal(forceUnlock.json().data.project.writerLock, r1Id)

    // Approve lock release -> releases lock, allows r2 to execute and settle
    const decide = await app.inject({
      method: 'POST',
      url: `/api/v1/approvals/${approval.id}/decide`,
      payload: { decision: 'approved', note: 'Proceed with hotfix' },
    })
    assert.equal(decide.statusCode, 200)
    assert.equal(decide.json().data.approval.state, 'approved')

    // Double decision returns 409 APPROVAL_ALREADY_RESOLVED
    const duplicateDecide = await app.inject({
      method: 'POST',
      url: `/api/v1/approvals/${approval.id}/decide`,
      payload: { decision: 'rejected' },
    })
    assert.equal(duplicateDecide.statusCode, 409)
    assert.equal(duplicateDecide.json().error.code, 'APPROVAL_ALREADY_RESOLVED')

    const r2Settled = await waitForRunState(app, r2Id, ['waiting', 'failed'])
    assert.equal(r2Settled.state, 'waiting')

    // Start another sleeping run and verify cancel releases lock & preserves logs
    const r3Res = await app.inject({
      method: 'POST',
      url: `/api/v1/missions/${mission3.id}/runs`,
      payload: {
        projectId: project.id,
        task: 'Cancel test run',
        harness: 'PI',
        prompt: 'MODE:SLEEP cancel me',
      },
    })
    const r3Id = r3Res.json().data.run.id
    const cancelRes = await app.inject({
      method: 'POST',
      url: `/api/v1/runs/${r3Id}/cancel`,
      payload: { reason: 'User canceled' },
    })
    assert.equal(cancelRes.statusCode, 200)
    assert.equal(cancelRes.json().data.run.state, 'canceled')
    assert.equal(cancelRes.json().data.releasedProjectId, project.id)

    // Verify real SSE stream + Last-Event-ID replay over loopback HTTP
    const address = await app.listen({ host: '127.0.0.1', port: 0 })
    const sseChunk = await new Promise<string>((resolve, reject) => {
      const req = http.get(
        `${address}/api/v1/events/stream?missionId=${mission.id}`,
        { headers: { 'Last-Event-ID': '0' } },
        (res) => {
          assert.equal(res.statusCode, 200)
          assert.match(String(res.headers['content-type']), /text\/event-stream/)
          let collected = ''
          res.on('data', (chunk) => {
            collected += chunk.toString('utf8')
            if (collected.includes('event: approval.decided')) {
              req.destroy()
              resolve(collected)
            }
          })
          res.on('error', reject)
        },
      )
      req.on('error', (err) => {
        if ((err as NodeJS.ErrnoException).code !== 'ECONNRESET') reject(err)
      })
      setTimeout(() => {
        req.destroy()
        reject(new Error('Timed out waiting for SSE replay frames'))
      }, 5_000)
    })
    assert.ok(sseChunk.includes('event: approval.created'))
    assert.ok(sseChunk.includes('event: approval.decided'))
    assert.ok(sseChunk.includes('event: project.lock.changed'))
  } finally {
    // Let the last background finalizer settle before tearing down SQLite and
    // Windows worktree handles.
    await new Promise((resolve) => setTimeout(resolve, 500))
    await instance.close()
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 })
  }
})

test('Restart recovery marks orphaned running/waiting runs and clears stale writer locks', async () => {
  const root = makeTempDir('relay-recover-')
  const repoDir = createTempGitRepo(root, 'payments-core')
  const dataDir = path.join(root, 'data')

  const first = await createTestApp(root, { dataDir })
  let projectId = ''
  let runId = ''
  try {
    const project = (
      await first.app.inject({
        method: 'POST',
        url: '/api/v1/projects',
        payload: {
          code: 'PAY',
          name: 'Payments Core',
          path: repoDir,
          allowedHarnesses: ['PI'],
        },
      })
    ).json().data.project
    projectId = project.id
    const mission = (
      await first.app.inject({
        method: 'POST',
        url: '/api/v1/missions',
        payload: {
          name: 'Recovery Test',
          owner: 'Sam',
          projectIds: [projectId],
          brief: 'Simulate hard crash leaving stale running row.',
        },
      })
    ).json().data.mission
    const now = new Date().toISOString()
    runId = 'RUN-ORPHAN-1'
    first.services.db
      .prepare(
        `INSERT INTO runs(
          id, mission_id, project_id, task_id, task, task_en, prompt, harness, state,
          phase, phase_en, branch, worktree, elapsed_seconds, started_at, base_commit,
          capabilities_json, current_activity, current_activity_en, last_event, last_event_en,
          evidence_json, result_json, attempt, pid, created_at, updated_at
        ) VALUES (?, ?, ?, 'TSK-1', 'Crash test', 'Crash test', 'p', 'PI', 'running',
          '执行中', 'Running', 'relay/crash', '', 5, ?, 'abc', '[]', 'running', 'running',
          'start', 'start', '{}', '{}', 1, 999999, ?, ?)`,
      )
      .run(runId, mission.id, projectId, now, now, now)
    first.services.db
      .prepare('UPDATE projects SET writer_lock = ? WHERE id = ?')
      .run(runId, projectId)
  } finally {
    // Close DB directly without graceful RunManager shutdown to simulate abrupt crash
    first.services.probes.stop()
    await first.app.close()
    first.services.db.close()
  }

  const second = await createRelayApp({
    env: {},
    dataDir,
    host: '127.0.0.1',
    port: 0,
    probeOnStart: false,
    probeIntervalSec: 0,
    logger: false,
  })
  try {
    const run = (await second.app.inject({ method: 'GET', url: `/api/v1/runs/${runId}` })).json().data.run
    assert.equal(run.state, 'failed')
    const projects = (await second.app.inject({ method: 'GET', url: '/api/v1/projects' })).json().data.items
    assert.equal(projects[0].writerLock, null)
  } finally {
    await second.close()
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 })
  }
})
