// Scenario specification for the RELAY control plane.
//
// Every file in `tests/scenarios/` is one automation case per product
// capability. The same cases run against two surfaces:
//
//   * `npm --prefix backend test` — in-process server over a scratch SQLite DB,
//                                   scratch Git repos and fake harness CLIs;
//   * `node tests/ui/run-all.mjs` — a spawned backend over HTTP plus the real
//                                   React console driven by Playwright.
//
// Pure JS so the API and UI runners can reuse the same cases unchanged.
import { strict as assert } from 'node:assert'
import fs from 'node:fs'
import path from 'node:path'

/// The `outbox` helper turns an agent outbox document into the protocol marker
/// the fake PI harness understands (`RELAY_OUTBOX_JSON:<base64>`).
export const outbox = (doc) => `RELAY_OUTBOX_JSON: ${base64Json(doc)}`

// ---------------------------------------------------------------- helpers

export function ok(result, what) {
  if (!result) throw new Error(`${what}: no result`)
  if (!result.ok) {
    throw new Error(`${what}: ${result.error?.code} ${result.error?.message}`)
  }
  return result.data
}

export function expectError(result, code, what) {
  if (!result || result.ok) {
    throw new Error(`${what}: expected ${code}, got success ${JSON.stringify(result)?.slice(0, 300)}`)
  }
  assert.equal(result.error.code, code, `${what}: ${JSON.stringify(result.error)}`)
  return result.error
}

export function expectStatus(result, status, what) {
  if (result.status !== status) {
    throw new Error(`${what}: expected HTTP ${status}, got ${result.status} ${JSON.stringify(result.body)?.slice(0, 300)}`)
  }
  return result.body
}

export function base64Json(value) {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64')
}

const isTerminal = (state) =>
  ['waiting', 'passed', 'failed', 'canceled', 'completed', 'blocked'].includes(state)

export async function waitRun(ctx, runId, states, timeoutMs = 30_000) {
  const wanted = Array.isArray(states) ? states : [states]
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    last = ok(await ctx.api('GET', `/runs/${runId}`), `GET run ${runId}`).run
    if (wanted.includes(last.state)) return last
    await ctx.sleep(50)
  }
  throw new Error(
    `run ${runId} never reached ${wanted.join('|')}; last=${last?.state} phase=${last?.phase} result=${JSON.stringify(last?.result)}`,
  )
}

export const terminal = isTerminal

// -------------------------------------------------------------- capabilities
//
// `steps` is an explicit list so the UI runner can show progress; each step
// receives `(ctx, caseState)` where `ctx` exposes:
//   ctx.api(method, path, body?)  -> { ok, status, data|error }
//   ctx.harness                   -> { repo(name), dataDir, root }
//   ctx.sleep(ms)
// `caseState` is a mutable object shared between steps of one case.

export const cases = []

function single(id, capability, description, fn, tags = []) {
  cases.push({
    id,
    capability,
    description,
    tags,
    steps: [{ id: 'run', description, fn }],
  })
}

function scenario(id, capability, description, steps, tags = []) {
  cases.push({ id, capability, description, tags, steps })
}

const CODE_TIMEOUT = 60_000

// ------------------------------------------------------------------ system

single(
  'health-probe',
  'system',
  'health endpoint reports the SQLite database as reachable',
  async (ctx) => {
    const body = await ctx.api('GET', '/health')
    const data = ok(body, 'health')
    assert.equal(data.status, 'nominal')
    assert.equal(data.dbOk, true)
    assert.equal(typeof data.activeRuns, 'number')
  },
)

single(
  'bootstrap-shape',
  'system',
  'bootstrap returns every console collection with the default config',
  async (ctx) => {
    const data = ok(await ctx.api('GET', '/bootstrap'), 'bootstrap')
    for (const key of ['missions', 'runs', 'approvals', 'projects', 'ticker', 'inbox']) {
      assert.ok(Array.isArray(data[key]), `bootstrap.${key} is a list`)
    }
    assert.equal(typeof data.config, 'object', 'bootstrap.config is an object')
    assert.ok(data.config.harnesses.length >= 3)
    for (const harness of data.config.harnesses) {
      assert.ok(['PI', 'DSH', 'OPENCODE'].includes(harness.harness))
      assert.equal(typeof harness.maxConcurrency, 'number')
    }
  },
)

single(
  'unknown-route-404',
  'system',
  'an unknown API route answers 404 with a typed error body',
  async (ctx) => {
    const body = await ctx.api('GET', '/os/definitely-not-a-route/asset.css')
    expectStatus({ status: body.status, body: body.body }, 404, 'unknown route')
    assert.equal(body.body.ok, false)
    assert.equal(body.body.error.code, 'RESOURCE_NOT_FOUND')
  },
)

single(
  'static-console',
  'system',
  'the console index and unknown console routes are served from frontend/dist',
  async (ctx) => {
    const body = await ctx.api('GET', '/console-placeholder-tab', undefined, {
      headers: { accept: 'text/html' },
    })
    assert.equal(body.status, 200, `console route: ${JSON.stringify(body.body)}`)
    assert.match(String(body.body?.text ?? body.body ?? ''), /<div id="root">/)
  },
)

// ------------------------------------------------------------------ config

scenario(
  'config-roundtrip',
  'governance',
  'config edits persist across a reload and reset restores defaults',
  [
    {
      id: 'edit',
      description: 'disable DSH, raise PI concurrency, flip a trigger',
      fn: async (ctx, state) => {
        const before = ok(await ctx.api('GET', '/config'), 'config before').config
        const engines = ok(
          await ctx.api('GET', '/engines/config'),
          'engine catalogs',
        )
        assert.equal(engines.engines.length, before.harnesses.length)
        for (const engine of engines.engines) {
          assert.ok(engine.harness, 'engine has a harness id')
          assert.ok(engine.native, 'engine exposes native config metadata')
          assert.ok(Array.isArray(engine.providers), 'engine exposes providers')
        }
        const harnesses = before.harnesses.map((item) =>
          item.harness === 'PI'
            ? { ...item, maxConcurrency: 3 }
            : item.harness === 'DSH'
              ? { ...item, enabled: false }
              : item,
        )
        const saved = ok(
          await ctx.api('PUT', '/config', {
            config: {
              ...before,
              harnesses,
              approvalTriggers: { ...before.approvalTriggers, contractChange: true },
            },
          }),
          'save config',
        )
        const pi = saved.config.harnesses.find((item) => item.harness === 'PI')
        assert.equal(pi.maxConcurrency, 3)
        const dsh = saved.config.harnesses.find((item) => item.harness === 'DSH')
        assert.equal(dsh.enabled, false)
        assert.equal(saved.config.approvalTriggers.contractChange, true)
        // Only the implemented transport is accepted.
        assert.equal(dsh.mode, 'cli-stream')
      },
    },
    {
      id: 'persisted',
      description: 'the saved values are what GET returns next',
      fn: async (ctx) => {
        const config = ok(await ctx.api('GET', '/config'), 'config after').config
        assert.equal(
          config.harnesses.find((item) => item.harness === 'PI').maxConcurrency,
          3,
        )
        assert.equal(config.approvalTriggers.contractChange, true)
      },
    },
    {
      id: 'reset',
      description: 'reset restores the shipped defaults',
      fn: async (ctx) => {
        const reset = ok(await ctx.api('POST', '/config/reset', {}), 'reset')
        assert.equal(
          reset.config.harnesses.find((item) => item.harness === 'PI').heartbeatSec,
          15,
        )
        assert.equal(reset.config.harnesses.find((item) => item.harness === 'DSH').enabled, true)
      },
    },
  ],
)

// ---------------------------------------------------------------- projects

scenario(
  'project-registry',
  'projects',
  'registering Git repositories validates path, duplicates and worktree allowlist',
  [
    {
      id: 'register',
      description: 'two Git repositories register and expose their commit',
      fn: async (ctx, state) => {
        state.alpha = await ctx.harness.repo('alpha')
        state.beta = await ctx.harness.repo('beta')
        const first = ok(
          await ctx.api('POST', '/projects', {
            code: 'ALPHA',
            name: 'Alpha service',
            path: state.alpha,
            allowedHarnesses: ['PI', 'DSH'],
          }),
          'register alpha',
        ).project
        const second = ok(
          await ctx.api('POST', '/projects', {
            code: 'BETA',
            name: 'Beta web',
            path: state.beta,
            allowedHarnesses: ['OPENCODE', 'PI'],
          }),
          'register beta',
        ).project
        state.alphaId = first.id
        state.betaId = second.id
        state.alphaCommit = first.lastCommit
        assert.match(first.lastCommit, /^[0-9a-f]{40}$/)
        assert.deepEqual(first.allowedHarnesses, ['PI', 'DSH'])
      },
    },
    {
      id: 'duplicate',
      description: 'the same repository or code cannot be registered twice',
      fn: async (ctx, state) => {
        const samePath = await ctx.api('POST', '/projects', {
          code: 'ALPHA2',
          path: state.alpha,
        })
        assert.equal(samePath.status, 409)
        assert.equal(samePath.body.error.code, 'RESOURCE_IN_USE')
        const sameCode = await ctx.api('POST', '/projects', {
          code: 'ALPHA',
          path: state.beta,
        })
        assert.equal(sameCode.status, 409)
      },
    },
    {
      id: 'rejects',
      description: 'missing paths and outside worktree roots are rejected',
      fn: async (ctx, state) => {
        const missing = await ctx.api('POST', '/projects', {
          code: 'GHOST',
          path: `${state.alpha}-does-not-exist`,
        })
        assert.equal(missing.status, 400)
        const outside = await ctx.api('POST', '/projects', {
          code: 'OUTSIDE',
          path: state.alpha,
          worktreeRoot: ctx.outsideWorktreeRoot(),
        })
        assert.equal(outside.status, 400)
        const notGit = await ctx.api('POST', '/projects', {
          code: 'PLAIN',
          path: ctx.harness.root,
        })
        assert.equal(notGit.body.error.code, 'NOT_A_GIT_REPO')
      },
    },
    {
      id: 'patch',
      description: 'routing policy can be patched',
      fn: async (ctx, state) => {
        const updated = ok(
          await ctx.api('PATCH', `/projects/${state.alphaId}`, {
            allowedHarnesses: ['PI', 'DSH', 'OPENCODE'],
            autoCrossReview: true,
          }),
          'patch project',
        ).project
        assert.deepEqual(updated.allowedHarnesses, ['PI', 'DSH', 'OPENCODE'])
        assert.equal(updated.autoCrossReview, true)
      },
    },
    {
      id: 'probe',
      description: 'probing a project reports the fake harness online',
      fn: async (ctx, state) => {
        const probed = ok(await ctx.api('POST', `/projects/${state.alphaId}/probe`, {}), 'probe')
        assert.equal(probed.status, 'online')
        assert.match(probed.version, /fake/)
      },
    },
  ],
)

scenario(
  'project-unlock',
  'projects',
  'a writer lock can only be force-released through an approval',
  [
    {
      id: 'lock',
      description: 'a running turn takes the writer lock',
      fn: async (ctx, state) => {
        await ctx.seed.standard(state)
        const dispatched = ok(
          await ctx.api('POST', `/missions/${state.missionId}/runs`, {
            projectId: state.alphaId,
            task: 'Sleeping writer',
            prompt: 'MODE:SLEEP please hold the lock',
          }),
          'dispatch sleeping run',
        )
        state.sleepRun = dispatched.run.id
        await waitRun(ctx, state.sleepRun, 'running')
        const projects = ok(await ctx.api('GET', '/projects'), 'projects').items
        assert.equal(
          projects.find((project) => project.id === state.alphaId).writerLock,
          state.sleepRun,
        )
      },
    },
    {
      id: 'force',
      description: 'force unlock blocks the holder and creates a lockRelease approval',
      fn: async (ctx, state) => {
        const unlocked = ok(
          await ctx.api('POST', `/projects/${state.alphaId}/unlock`, {
            force: true,
            reason: 'operator rotation',
          }),
          'force unlock',
        )
        assert.ok(unlocked.approvalCreated, 'approval created')
        assert.equal(unlocked.approvalCreated.triggerType, 'lockRelease')
        assert.equal(unlocked.approvalCreated.state, 'pending')
        state.approvalId = unlocked.approvalCreated.id
        await ctx.api('POST', `/runs/${state.sleepRun}/cancel`, {})
        const run = await waitRun(ctx, state.sleepRun, ['canceled', 'failed', 'blocked'])
        assert.ok(['canceled', 'failed', 'blocked'].includes(run.state))
      },
    },
    {
      id: 'decide',
      description: 'approving the unlock releases the lock',
      fn: async (ctx, state) => {
        const decided = ok(
          await ctx.api('POST', `/approvals/${state.approvalId}/decide`, { decision: 'approved' }),
          'decide approval',
        )
        assert.equal(decided.approval.state, 'approved')
        const projects = ok(await ctx.api('GET', '/projects'), 'projects').items
        assert.equal(projects.find((project) => project.id === state.alphaId).writerLock, null)
        const again = await ctx.api('POST', '/inbox/MSG-NOPE/decide', { body: 'x' })
        assert.equal(again.body.error.code, 'RESOURCE_NOT_FOUND')
      },
    },
  ],
)

// ---------------------------------------------------------------- missions

scenario(
  'mission-lifecycle',
  'missions',
  'a mission creates one thread per repository and supports threads, edges and completion',
  [
    {
      id: 'create',
      description: 'creating a mission spawns one thread for each repository',
      fn: async (ctx, state) => {
        await ctx.seed.projects(state)
        const mission = ok(
          await ctx.api('POST', '/missions', {
            name: 'Checkout split',
            owner: 'Ada',
            brief: 'Split the checkout flow',
            projectIds: [state.alphaId, state.betaId],
          }),
          'create mission',
        ).mission
        state.missionId = mission.id
        assert.equal(mission.name, 'Checkout split')
        assert.equal(mission.threads.length, 2)
        assert.deepEqual(
          mission.threads.map((thread) => thread.projectCode).sort(),
          ['ALPHA', 'BETA'],
        )
        state.alphaThread = mission.threads.find((thread) => thread.projectCode === 'ALPHA').id
        state.betaThread = mission.threads.find((thread) => thread.projectCode === 'BETA').id
        assert.equal(mission.dependencies.length, 0)
      },
    },
    {
      id: 'validation',
      description: 'unknown projects, empty project lists and duplicates are rejected',
      fn: async (ctx, state) => {
        const unknown = await ctx.api('POST', '/missions', { name: 'x', projectIds: ['PRJ-NOPE'] })
        assert.equal(unknown.status, 400)
        const empty = await ctx.api('POST', '/missions', { name: 'x', projectIds: [] })
        assert.equal(empty.status, 400)
        const twice = await ctx.api('POST', '/missions', {
          name: 'x',
          projectIds: [state.alphaId, state.alphaId],
        })
        assert.equal(twice.status, 400)
        const missing = await ctx.api('GET', '/missions/MSN-NOPE')
        assert.equal(missing.status, 404)
      },
    },
    {
      id: 'threads',
      description: 'thread settings patch and completion toggles goal state',
      fn: async (ctx, state) => {
        const patched = ok(
          await ctx.api('PATCH', `/missions/${state.missionId}/threads/${state.alphaThread}`, {
            role: 'API owner',
            currentGoal: 'Publish the order contract',
            harness: 'DSH',
          }),
          'patch thread',
        ).thread
        assert.equal(patched.role, 'API owner')
        assert.equal(patched.currentGoal, 'Publish the order contract')
        assert.equal(patched.harness, 'DSH')
        const completed = ok(
          await ctx.api('POST', `/missions/${state.missionId}/threads/${state.alphaThread}/complete`),
          'complete thread',
        ).thread
        assert.equal(completed.state, 'completed')
        assert.equal(completed.goalCompleted, true)
        const reopened = ok(
          await ctx.api('POST', `/missions/${state.missionId}/threads/${state.alphaThread}/reopen`),
          'reopen thread',
        ).thread
        assert.equal(reopened.state, 'idle')
        assert.equal(reopened.goalCompleted, false)
      },
    },
    {
      id: 'edges',
      description: 'dependency edges validate endpoints and keep downstream turns waiting',
      fn: async (ctx, state) => {
        const edge = ok(
          await ctx.api('POST', `/missions/${state.missionId}/edges`, {
            fromThreadId: state.alphaThread,
            toThreadId: state.betaThread,
          }),
          'create edge',
        ).edge
        state.edgeId = edge.id
        assert.equal(edge.state, 'waiting')
        assert.equal(edge.fromProjectCode, 'ALPHA')
        // The overview DAG is derived from the edge table, not a stale copy.
        const mission = ok(await ctx.api('GET', `/missions/${state.missionId}`), 'mission').mission
        const dependency = mission.dependencies.find((item) => item.id === edge.id)
        assert.ok(dependency, 'rail-map dependency is derived from the created edge')
        assert.equal(dependency.from, 'ALPHA')
        assert.equal(dependency.to, 'BETA')
        const self = await ctx.api('POST', `/missions/${state.missionId}/edges`, {
          fromThreadId: state.alphaThread,
          toThreadId: state.alphaThread,
        })
        assert.equal(self.status, 400)
        // Downstream work is queued but parked behind the dependency.
        const parked = ok(
          await ctx.api('POST', `/missions/${state.missionId}/threads/${state.betaThread}/turns`, {
            task: 'Beta follow-up',
            prompt: 'MODE:NO_TESTS dependent work',
          }),
          'downstream turn',
        ).run
        state.parkedRun = parked.id
        assert.equal(parked.turnState, 'pending_dependency')
        // A thread keeps at most one unfinished turn; the parked downstream
        // turn already holds this thread.
        const blocked = await ctx.api('POST', `/missions/${state.missionId}/threads/${state.betaThread}/turns`, {
          task: 'Beta again',
          prompt: 'x',
        })
        assert.equal(blocked.status, 409)
        assert.equal(blocked.body.error.code, 'TURN_CONFLICT')
      },
    },
    {
      id: 'dependencies',
      description: 'PATCH dependencies reconciles the edge table',
      fn: async (ctx, state) => {
        const patched = ok(
          await ctx.api('PATCH', `/missions/${state.missionId}`, {
            dependencies: [{ from: 'ALPHA', to: 'BETA' }],
          }),
          'patch dependencies',
        ).mission
        assert.equal(patched.dependencies.length, 1)
        assert.equal(patched.dependencies[0].from, 'ALPHA')
        assert.equal(patched.dependencies[0].to, 'BETA')
        const invalid = await ctx.api('PATCH', `/missions/${state.missionId}`, {
          dependencies: [{ from: 'ALPHA', to: 'GHOST' }],
        })
        assert.equal(invalid.status, 400)
        // Removing the edge releases the parked run.
        const removed = ok(
          await ctx.api('POST', `/missions/${state.missionId}/edges`, {
            fromThreadId: state.betaThread,
            toThreadId: state.alphaThread,
          }),
          'reverse edge',
        ).edge
        ok(
          await ctx.api('DELETE', `/missions/${state.missionId}/edges/${removed.id}`),
          'delete reverse edge',
        )
        const still = await ctx.api('DELETE', `/missions/${state.missionId}/edges/EDG-NOPE`)
        assert.equal(still.status, 404)
      },
    },
    {
      id: 'snapshot',
      description: 'the collaboration snapshot carries threads, edges and messages',
      fn: async (ctx, state) => {
        const snapshot = ok(
          await ctx.api('GET', `/missions/${state.missionId}/collaboration`),
          'snapshot',
        )
        assert.equal(snapshot.mission.id, state.missionId)
        assert.equal(snapshot.threads.length, 2)
        assert.ok(snapshot.edges.length >= 1)
        assert.equal(snapshot.budget.maxTurnsPerThread, 20)
      },
    },
  ],
)

// -------------------------------------------------------------------- runs

scenario(
  'run-happy-path',
  'runs',
  'a dispatched turn runs in an isolated worktree, records evidence and waits for acceptance',
  [
    {
      id: 'dispatch',
      description: 'dispatch queues a turn for the repository thread',
      fn: async (ctx, state) => {
        await ctx.seed.standard(state)
        const dispatched = ok(
          await ctx.api('POST', `/missions/${state.missionId}/runs`, {
            projectId: state.alphaId,
            task: 'Add tax rounding',
            prompt: 'MODE:DEFAULT implement tax rounding',
            harness: 'PI',
          }),
          'dispatch',
        )
        state.runId = dispatched.run.id
        assert.equal(dispatched.run.state, 'queued')
        assert.equal(dispatched.run.turnIndex, 1)
        assert.equal(dispatched.run.harness, 'PI')
        assert.equal(
          dispatched.run.prompt,
          'MODE:DEFAULT implement tax rounding',
          'the dispatched prompt is returned for node diagnostics',
        )
        assert.equal(dispatched.lockAcquired, false)
      },
    },
    {
      id: 'evidence',
      description: 'the fake harness writes a file and 3 passing tests are parsed',
      fn: async (ctx, state) => {
        const run = await waitRun(ctx, state.runId, 'waiting')
        assert.equal(run.turnState, 'review')
        assert.equal(run.evidence.filesTouched, 1)
        assert.equal(run.evidence.testsPassed, 3)
        assert.equal(run.evidence.testsFailed, 0)
        assert.deepEqual(run.evidence.diffFiles.map((file) => file.path), ['pi-change.txt'])
        assert.match(run.evidence.commit.sha, /^[0-9a-f]{40}$/)
        assert.ok(run.branch.startsWith('relay/'), `branch ${run.branch}`)
        assert.ok(run.worktree.includes(run.id), 'worktree per run')
        assert.ok(run.steps.length > 0, 'engine steps are derived from the event stream')
        assert.ok(
          run.steps.some((step) => step.toolCalls > 0),
          'tool calls appear in the derived steps',
        )
        assert.ok(run.lastOutput, 'latest engine output is retained')
        assert.match(run.engineResult, /Completed fake PI run/, 'engine result is persisted')
        assert.ok(run.elapsedSeconds >= 0, 'elapsed time is computed')
        const promptPath = path.join(run.worktree, '.relay', 'prompt.md')
        assert.ok(fs.existsSync(promptPath), 'the effective prompt is inspectable')
        assert.match(fs.readFileSync(promptPath, 'utf8'), /MODE:DEFAULT/)
        assert.ok(
          run.evidence.artifacts.some((artifact) => artifact.kind === 'patch'),
          'patch artifact recorded',
        )
        assert.ok(
          run.evidence.artifacts.some((artifact) => artifact.kind === 'test-report'),
          'test-report artifact recorded',
        )
        // The original repository is untouched.
        const diff = await ctx.api('GET', `/runs/${state.runId}/diff`)
        assert.equal(ok(diff, 'diff').filesTouched, 1)
      },
    },
    {
      id: 'logs',
      description: 'the run log is retrievable with pagination',
      fn: async (ctx, state) => {
        const first = ok(await ctx.api('GET', `/runs/${state.runId}/logs?limit=1`), 'logs')
        assert.equal(first.lines.length, 1)
        assert.equal(first.nextOffset, 1)
        const rest = ok(
          await ctx.api('GET', `/runs/${state.runId}/logs?offset=1&limit=500`),
          'logs page 2',
        )
        assert.ok(rest.lines.some((line) => line.includes('agent_settled')), 'protocol lines logged')
      },
    },
    {
      id: 'accept',
      description: 'accepting the evidence passes the run and frees the thread',
      fn: async (ctx, state) => {
        const accepted = ok(
          await ctx.api('POST', `/runs/${state.runId}/accept-evidence`),
          'accept evidence',
        ).run
        assert.equal(accepted.state, 'passed')
        assert.equal(accepted.turnState, 'completed')
        const thread = await ctx.thread(state.missionId, state.alphaThread)
        assert.equal(thread.state, 'idle')
      },
    },
    {
      id: 'reaccept',
      description: 'evidence can only be accepted once',
      fn: async (ctx, state) => {
        const again = await ctx.api('POST', `/runs/${state.runId}/accept-evidence`)
        assert.equal(again.status, 422)
        assert.ok(
          ['EVIDENCE_NOT_READY', 'INVALID_STATE_TRANSITION'].includes(
            again.body.error.code,
          ),
        )
      },
    },
  ],
)

scenario(
  'run-live-stream',
  'runs',
  'engine stdout is streamed as log chunks and parsed into real steps',
  [
    {
      id: 'stream',
      description: 'log chunks arrive before the run finishes and steps are persisted',
      fn: async (ctx, state) => {
        await ctx.seed.standard(state)
        const stream = ctx.stream('/events/stream')
        const collecting = ctx.collectStream(stream, ['run.log.chunk'], 20_000)
        const run = ok(
          await ctx.api('POST', `/missions/${state.missionId}/threads/${state.alphaThread}/turns`, {
            task: 'Stream engine output',
            prompt: 'MODE:DEFAULT stream output',
          }),
          'turn',
        ).run
        state.runId = run.id
        const types = await collecting
        assert.ok(types.includes('run.log.chunk'), 'run.log.chunk event received')
        const finished = await waitRun(ctx, state.runId, ['waiting', 'completed'])
        assert.ok(finished.steps.length > 0, 'engine steps parsed')
        assert.ok(finished.lastOutput, 'last output retained')
        assert.ok(finished.elapsedSeconds >= 0, 'elapsed seconds computed')
      },
    },
  ],
)

scenario(
  'run-failure',
  'runs',
  'a failing harness exits non-zero and the turn can be retried with a higher attempt count',
  [
    {
      id: 'fail',
      description: 'MODE:FAIL fails the run and records the reason',
      fn: async (ctx, state) => {
        await ctx.seed.standard(state)
        const run = ok(
          await ctx.api('POST', `/missions/${state.missionId}/threads/${state.alphaThread}/turns`, {
            task: 'Broken turn',
            prompt: 'MODE:FAIL',
          }),
          'turn',
        ).run
        state.runId = run.id
        const failed = await waitRun(ctx, state.runId, 'failed')
        assert.match(failed.result.summary, /exited non-zero|error/i)
        const thread = await ctx.thread(state.missionId, state.alphaThread)
        assert.equal(thread.state, 'failed')
      },
    },
    {
      id: 'retry',
      description: 'retry re-queues the run with attempt 2',
      fn: async (ctx, state) => {
        const retried = ok(await ctx.api('POST', `/runs/${state.runId}/retry`, {}), 'retry').run
        assert.equal(retried.attempt, 2)
        assert.ok(['queued', 'running', 'failed'].includes(retried.state))
        const finished = await waitRun(ctx, state.runId, ['failed', 'waiting'], 45_000)
        assert.equal(finished.attempt, 2)
      },
    },
    {
      id: 'guard',
      description: 'a queued or running run cannot be retried',
      fn: async (ctx, state) => {
        const run = ok(
          await ctx.api('POST', `/missions/${state.missionId}/runs`, {
            projectId: state.alphaId,
            task: 'Long',
            prompt: 'MODE:SLEEP',
          }),
          'dispatch sleeper',
        ).run
        await waitRun(ctx, run.id, 'running')
        const active = await ctx.api('POST', `/runs/${run.id}/retry`, {})
        assert.equal(active.status, 409)
        ok(await ctx.api('POST', `/runs/${run.id}/cancel`, {}), 'cancel')
        await waitRun(ctx, run.id, ['canceled', 'failed'])
      },
    },
  ],
)

single(
  'turn-conflicts',
  'runs',
  'a thread rejects a second unfinished turn and escalated threads',
  async (ctx, state) => {
    await ctx.seed.standard(state)
    const first = ok(
      await ctx.api('POST', `/missions/${state.missionId}/threads/${state.alphaThread}/turns`, {
        task: 'Holding',
        prompt: 'MODE:SLEEP',
      }),
      'first turn',
    ).run
    await waitRun(ctx, first.id, 'running')
    const second = await ctx.api('POST', `/missions/${state.missionId}/threads/${state.alphaThread}/turns`, {
      task: 'Second',
      prompt: 'x',
    })
    expectStatus(second, 409, 'second turn')
    assert.equal(second.body.error.code, 'TURN_CONFLICT')
    const missingPrompt = await ctx.api('POST', `/missions/${state.missionId}/threads/${state.alphaThread}/turns`, {})
    assert.equal(missingPrompt.status, 400)
    ok(await ctx.api('POST', `/runs/${first.id}/cancel`, {}), 'cancel')
    await waitRun(ctx, first.id, ['canceled', 'failed', 'waiting'])
    // Escalation freezes the thread until a human answers.
    ok(
      await ctx.api('POST', `/missions/${state.missionId}/escalations`, {
        threadId: state.betaThread,
        body: 'Need a human decision',
      }),
      'escalate',
    )
    const escalated = await ctx.api('POST', `/missions/${state.missionId}/threads/${state.betaThread}/turns`, {
      task: 'x',
      prompt: 'x',
    })
    expectStatus(escalated, 409, 'escalated turn')
  },
)

single(
  'cancel-running',
  'runs',
  'canceling a running turn stops the harness process and keeps the artifacts',
  async (ctx, state) => {
    await ctx.seed.standard(state)
    const run = ok(
      await ctx.api('POST', `/missions/${state.missionId}/runs`, {
        projectId: state.alphaId,
        task: 'Sleeper',
        prompt: 'MODE:SLEEP until canceled',
      }),
      'dispatch',
    ).run
    let running = await waitRun(ctx, run.id, 'running')
    const pidDeadline = Date.now() + 10_000
    while (running.pid === undefined && Date.now() < pidDeadline) {
      await ctx.sleep(50)
      running = ok(await ctx.api('GET', `/runs/${run.id}`), 'run').run
    }
    assert.ok(Number(running.pid) >= 0, 'pid recorded')
    const canceled = ok(await ctx.api('POST', `/runs/${run.id}/cancel`, {}), 'cancel')
    assert.equal(canceled.run.cancelRequested, true)
    const finished = await waitRun(ctx, run.id, ['canceled', 'failed'], 30_000)
    assert.ok(['canceled', 'failed'].includes(finished.state))
    const artifacts = ok(await ctx.api('GET', '/artifacts'), 'artifacts')
    assert.ok(artifacts.items.some((artifact) => artifact.runId === run.id && artifact.kind === 'log'))
    const again = await ctx.api('POST', `/runs/${run.id}/cancel`, {})
    assert.equal(again.status, 409)
  },
)

single(
  'harness-protocols',
  'runs',
  'DSH reads its prompt from stdin and OPENCODE receives the prompt file',
  async (ctx, state) => {
    await ctx.seed.standard(state)
    const dsh = ok(
      await ctx.api('POST', `/missions/${state.missionId}/runs`, {
        projectId: state.alphaId,
        task: 'DSH turn',
        prompt: 'MODE:DEFAULT dsh work',
        harness: 'DSH',
      }),
      'dsh dispatch',
    ).run
    const dshDone = await waitRun(ctx, dsh.id, ['waiting', 'failed'])
    assert.equal(dshDone.state, 'waiting')
    assert.deepEqual(dshDone.evidence.diffFiles.map((file) => file.path), ['dsh-change.txt'])
    assert.equal(dshDone.evidence.testsPassed, 2)
    ok(await ctx.api('POST', `/runs/${dsh.id}/accept-evidence`), 'accept dsh')
    const oc = ok(
      await ctx.api('POST', `/missions/${state.missionId}/runs`, {
        projectId: state.betaId,
        task: 'OpenCode turn',
        prompt: 'MODE:DEFAULT opencode work',
        harness: 'OPENCODE',
      }),
      'opencode dispatch',
    ).run
    const ocDone = await waitRun(ctx, oc.id, ['waiting', 'failed'])
    assert.equal(ocDone.state, 'waiting')
    assert.deepEqual(ocDone.evidence.diffFiles.map((file) => file.path), ['opencode-change.txt'])
    assert.equal(ocDone.evidence.testsPassed, 4)
  },
)

// ----------------------------------------------------------------- evidence

scenario(
  'handoff-dependency',
  'collaboration',
  'a downstream turn only starts after the upstream handoff is frozen',
  [
    {
      id: 'produce',
      description: 'the upstream run waits for acceptance',
      fn: async (ctx, state) => {
        await ctx.seed.standard(state)
        const edge = ok(
          await ctx.api('POST', `/missions/${state.missionId}/edges`, {
            fromThreadId: state.alphaThread,
            toThreadId: state.betaThread,
          }),
          'edge',
        ).edge
        state.edgeId = edge.id
        const run = ok(
          await ctx.api('POST', `/missions/${state.missionId}/threads/${state.alphaThread}/turns`, {
            task: 'Upstream contract',
            prompt: 'MODE:DEFAULT',
          }),
          'upstream run',
        ).run
        state.runId = run.id
        await waitRun(ctx, state.runId, 'waiting')
      },
    },
    {
      id: 'requires-handoff',
      description: 'acceptance without a handoff is refused while an edge is open',
      fn: async (ctx, state) => {
        const refused = await ctx.api('POST', `/runs/${state.runId}/accept-evidence`)
        assert.equal(refused.status, 422)
        assert.match(refused.body.error.message, /handoff/i)
      },
    },
    {
      id: 'handoff',
      description: 'saving a handoff stores a checksummed artifact',
      fn: async (ctx, state) => {
        const artifact = ok(
          await ctx.api('PATCH', `/runs/${state.runId}/handoff`, {
            content: '# Handoff\n\n- contract v1 frozen\n',
            title: 'Contract v1',
            summary: 'Frozen order API',
          }),
          'handoff',
        ).artifact
        state.handoffId = artifact.id
        assert.equal(artifact.kind, 'handoff')
        assert.equal(artifact.title, 'Contract v1')
        assert.equal(artifact.summary, 'Frozen order API')
        assert.match(artifact.checksum, /^[0-9a-f]{64}$/)
        const read = ok(await ctx.api('GET', `/artifacts/${artifact.id}`), 'handoff read').artifact
        assert.equal(read.content, '# Handoff\n\n- contract v1 frozen\n')
        assert.equal(read.title, 'Contract v1')
        assert.equal(read.summary, 'Frozen order API')
      },
    },
    {
      id: 'release',
      description: 'accepting freezes the edge and queues the dependent turn',
      fn: async (ctx, state) => {
        const dependent = ok(
          await ctx.api('POST', `/missions/${state.missionId}/threads/${state.betaThread}/turns`, {
            task: 'Downstream consumer',
            prompt: 'MODE:NO_TESTS',
          }),
          'dependent run',
        ).run
        state.dependentRun = dependent.id
        assert.equal(dependent.turnState, 'pending_dependency')
        const parked = ok(
          await ctx.api('GET', `/missions/${state.missionId}/collaboration`),
          'parked snapshot',
        )
        assert.equal(
          parked.threads.find((item) => item.projectCode === 'BETA').state,
          'waiting_dependency',
        )
        const accepted = ok(
          await ctx.api('POST', `/runs/${state.runId}/accept-evidence`),
          'accept upstream',
        ).run
        assert.equal(accepted.state, 'passed')
        const snapshot = ok(
          await ctx.api('GET', `/missions/${state.missionId}/collaboration`),
          'snapshot',
        )
        const edge = snapshot.edges.find((item) => item.id === state.edgeId)
        assert.equal(edge.state, 'frozen')
        assert.equal(edge.handoffArtifactId, state.handoffId)
        assert.equal(edge.handoffTitle, 'Contract v1')
        assert.match(edge.handoffChecksum, /^[0-9a-f]{64}$/)
        await waitRun(ctx, state.dependentRun, ['completed', 'waiting', 'failed'])
      },
    },
  ],
)

scenario(
  'artifacts',
  'artifacts',
  'run artifacts are listed, filtered, downloadable and a context capsule can be exported',
  [
    {
      id: 'produce',
      description: 'one run yields patch, test-report, log and manifest artifacts',
      fn: async (ctx, state) => {
        await ctx.seed.standard(state)
        const run = ok(
          await ctx.api('POST', `/missions/${state.missionId}/runs`, {
            projectId: state.alphaId,
            task: 'Artifact producer',
            prompt: 'MODE:DEFAULT',
          }),
          'dispatch',
        ).run
        state.runId = run.id
        await waitRun(ctx, state.runId, 'waiting')
      },
    },
    {
      id: 'list',
      description: 'artifacts list with kind counts and a kind filter',
      fn: async (ctx, state) => {
        const all = ok(await ctx.api('GET', '/artifacts'), 'all artifacts')
        const mine = all.items.filter((item) => item.runId === state.runId)
        const kinds = mine.map((item) => item.kind)
        for (const kind of ['log', 'manifest', 'patch', 'test-report']) {
          assert.ok(kinds.includes(kind), `missing ${kind} artifact; got ${kinds.join(', ')}`)
        }
        assert.equal(typeof all.kindCounts.patch, 'number')
        const patches = ok(await ctx.api('GET', '/artifacts?kind=patch'), 'patch artifacts')
        assert.ok(patches.items.every((item) => item.kind === 'patch'))
        state.patchId = mine.find((item) => item.kind === 'patch').id
      },
    },
    {
      id: 'download',
      description: 'artifact download returns the stored bytes as an attachment',
      fn: async (ctx, state) => {
        const artifact = ok(await ctx.api('GET', `/artifacts/${state.patchId}`), 'artifact').artifact
        const body = await ctx.api('GET', `/artifacts/${state.patchId}/download`)
        assert.equal(body.status, 200)
        assert.match(String(body.headers?.['content-disposition'] ?? ''), /attachment/)
        assert.equal(String(body.body), artifact.content)
      },
    },
    {
      id: 'capsule',
      description: 'a context capsule captures the run summary',
      fn: async (ctx, state) => {
        const capsule = ok(await ctx.api('POST', `/runs/${state.runId}/capsule`, {}), 'capsule')
          .artifact
        assert.equal(capsule.kind, 'capsule')
        assert.match(capsule.content, new RegExp(state.runId))
        assert.match(capsule.content, /Tests: 3 passed/)
        assert.match(capsule.content, /Context Capsule/)
      },
    },
  ],
)

// --------------------------------------------------------------- approvals

scenario(
  'approval-gate',
  'governance',
  'a contract change under an approval trigger blocks the run until decided',
  [
    {
      id: 'gate',
      description: 'contractChange trigger blocks a run touching contracts/',
      fn: async (ctx, state) => {
        await ctx.seed.standard(state)
        const config = ok(await ctx.api('GET', '/config'), 'config').config
        ok(
          await ctx.api('PUT', '/config', {
            config: {
              ...config,
              approvalTriggers: { ...config.approvalTriggers, contractChange: true },
            },
          }),
          'enable trigger',
        )
        const run = ok(
          await ctx.api('POST', `/missions/${state.missionId}/runs`, {
            projectId: state.alphaId,
            task: 'Contract change',
            prompt: 'MODE:CONTRACT_CHANGE',
          }),
          'dispatch',
        ).run
        state.runId = run.id
        const blocked = await waitRun(ctx, state.runId, 'blocked')
        assert.match(blocked.blockedReason, /approval/i)
        const approvals = ok(await ctx.api('GET', '/approvals'), 'approvals').items
        const approval = approvals.find((item) => item.runId === state.runId)
        assert.ok(approval, 'approval exists')
        assert.equal(approval.triggerType, 'contractChange')
        state.approvalId = approval.id
      },
    },
    {
      id: 'reject',
      description: 'rejecting cancels the run',
      fn: async (ctx, state) => {
        const decided = ok(
          await ctx.api('POST', `/approvals/${state.approvalId}/decide`, { decision: 'rejected' }),
          'reject',
        ).approval
        assert.equal(decided.state, 'rejected')
        const run = await waitRun(ctx, state.runId, 'canceled')
        assert.equal(run.state, 'canceled')
        const again = await ctx.api('POST', `/approvals/${state.approvalId}/decide`, {
          decision: 'approved',
        })
        assert.equal(again.status, 409)
        const bogus = await ctx.api('POST', `/approvals/${state.approvalId}/decide`, {
          decision: 'maybe',
        })
        assert.equal(bogus.status, 400)
      },
    },
  ],
)

scenario(
  'approval-approve',
  'governance',
  'approving a gated run moves it to evidence review',
  [
    {
      id: 'approve',
      description: 'approve moves blocked to waiting, reject cancels',
      fn: async (ctx, state) => {
        await ctx.seed.standard(state)
        const config = ok(await ctx.api('GET', '/config'), 'config').config
        ok(
          await ctx.api('PUT', '/config', {
            config: {
              ...config,
              approvalTriggers: { ...config.approvalTriggers, contractChange: true },
            },
          }),
          'enable trigger',
        )
        const run = ok(
          await ctx.api('POST', `/missions/${state.missionId}/runs`, {
            projectId: state.alphaId,
            task: 'Contract change',
            prompt: 'MODE:CONTRACT_CHANGE',
          }),
          'dispatch',
        ).run
        await waitRun(ctx, run.id, 'blocked')
        const approvals = ok(await ctx.api('GET', '/approvals'), 'approvals').items
        const approval = approvals.find((item) => item.runId === run.id)
        ok(
          await ctx.api('POST', `/approvals/${approval.id}/decide`, { decision: 'approved' }),
          'approve',
        )
        const after = await waitRun(ctx, run.id, ['waiting', 'completed', 'passed'])
        assert.equal(after.state, 'waiting')
      },
    },
  ],
)

// ------------------------------------------------------------ collaboration

single(
  'collaboration-messages',
  'collaboration',
  'human messages, questions and replies flow through the mission room',
  async (ctx, state) => {
    await ctx.seed.standard(state)
    const note = ok(
      await ctx.api('POST', `/missions/${state.missionId}/messages`, {
        body: 'Kick-off note',
        type: 'note',
      }),
      'note',
    ).message
    assert.equal(note.state, 'resolved')
    assert.equal(note.authorType, 'human')
    const question = ok(
      await ctx.api('POST', `/missions/${state.missionId}/messages`, {
        toThreadId: state.betaThread,
        type: 'question',
        body: 'Which repo owns the cookie?',
      }),
      'question',
    ).message
    assert.equal(question.state, 'pending')
    assert.equal(question.toProjectCode, 'BETA')
    const reply = ok(await ctx.api('POST', `/messages/${question.id}/reply`, { body: 'Beta does.' }), 'reply')
      .message
    assert.equal(reply.parentId, question.id)
    const snapshot = ok(await ctx.api('GET', `/missions/${state.missionId}/collaboration`), 'snapshot')
    const bodyById = Object.fromEntries(snapshot.messages.map((item) => [item.id, item]))
    assert.equal(bodyById[question.id].state, 'resolved')
    assert.equal(bodyById[reply.id].body, 'Beta does.')
    const missing = await ctx.api('POST', '/missions/MSN-NOPE/messages', { body: 'x' })
    assert.equal(missing.status, 404)
  },
)

scenario(
  'escalation-inbox',
  'governance',
  'an escalation lands in the inbox, blocks the turn and a decision resumes it',
  [
    {
      id: 'escalate',
      description: 'escalating a busy thread blocks its run and shows in the inbox',
      fn: async (ctx, state) => {
        await ctx.seed.standard(state)
        const run = ok(
          await ctx.api('POST', `/missions/${state.missionId}/threads/${state.alphaThread}/turns`, {
            task: 'Needs a decision',
            prompt: 'MODE:SLEEP',
          }),
          'turn',
        ).run
        state.runId = run.id
        await waitRun(ctx, state.runId, 'running')
        const escalation = ok(
          await ctx.api('POST', `/missions/${state.missionId}/escalations`, {
            threadId: state.alphaThread,
            body: 'Ship without the migration?',
          }),
          'escalation',
        ).escalation
        state.escalationId = escalation.id
        assert.equal(escalation.requiresHuman, true)
        const inbox = ok(await ctx.api('GET', '/inbox?state=pending'), 'inbox').items
        const item = inbox.find((entry) => entry.id === escalation.id)
        assert.ok(item, 'escalation in inbox')
        assert.equal(item.missionId, state.missionId)
        assert.ok(item.threadRole)
        const run2 = ok(await ctx.api('GET', `/runs/${state.runId}`), 'run').run
        assert.equal(run2.state, 'blocked')
        ok(await ctx.api('POST', `/runs/${state.runId}/cancel`, {}), 'cancel blocked holder')
      },
    },
    {
      id: 'decide',
      description: 'answering the inbox item resolves it and releases the thread',
      fn: async (ctx, state) => {
        const decided = ok(
          await ctx.api('POST', `/inbox/${state.escalationId}/decide`, { body: 'No, sequence it.' }),
          'decide',
        )
        assert.equal(decided.escalation.state, 'resolved')
        assert.equal(decided.messages[0].body, 'No, sequence it.')
        const pending = ok(await ctx.api('GET', '/inbox'), 'pending inbox').items
        assert.ok(!pending.some((item) => item.id === state.escalationId))
        const resolved = ok(await ctx.api('GET', '/inbox?state=resolved'), 'resolved inbox').items
        assert.ok(resolved.some((item) => item.id === state.escalationId))
        const snapshot = ok(
          await ctx.api('GET', `/missions/${state.missionId}/collaboration`),
          'snapshot',
        )
        const thread = snapshot.threads.find((item) => item.id === state.alphaThread)
        assert.notEqual(thread.state, 'escalated')
        const twice = await ctx.api('POST', `/inbox/${state.escalationId}/decide`, { body: 'again' })
        assert.equal(twice.status, 409)
      },
    },
  ],
)

// ------------------------------------------------------------------- events

single(
  'event-stream',
  'events',
  'the SSE stream replays stored events and pushes live ones',
  async (ctx) => {
    const since = Date.now()
    const stream = ctx.stream('/events/stream')
    const project = ok(
      await ctx.api('POST', '/projects', {
        code: 'EVT',
        path: await ctx.harness.repo('events'),
      }),
      'register',
    ).project
    const types = await ctx.collectStream(stream, ['project.created'], 15_000)
    assert.ok(types.includes('project.created'), `events seen: ${types.join(',')} after ${since}`)
    const data = ok(await ctx.api('GET', '/bootstrap'), 'bootstrap')
    assert.ok(data.projects.some((item) => item.id === project.id))
  },
)

// ---------------------------------------------------------------- security

single(
  'harness-allowlist',
  'projects',
  'dispatch and reassignment refuse harnesses the repository does not allow',
  async (ctx, state) => {
    await ctx.seed.standard(state)
    const denied = await ctx.api('POST', `/missions/${state.missionId}/runs`, {
      projectId: state.alphaId,
      task: 'Denied',
      prompt: 'x',
      harness: 'OPENCODE',
    })
    assert.equal(denied.status, 400)
    assert.equal(denied.body.error.code, 'HARNESS_NOT_ALLOWED')
    const run = ok(
      await ctx.api('POST', `/missions/${state.missionId}/runs`, {
        projectId: state.alphaId,
        task: 'Running',
        prompt: 'MODE:SLEEP',
      }),
      'dispatch',
    ).run
    await waitRun(ctx, run.id, 'running')
    const reassignActive = await ctx.api('POST', `/runs/${run.id}/reassign`, { harness: 'DSH' })
    assert.equal(reassignActive.status, 409)
    ok(await ctx.api('POST', `/runs/${run.id}/cancel`, {}), 'cancel')
    await waitRun(ctx, run.id, ['canceled', 'failed'])
    const reassigned = ok(
      await ctx.api('POST', `/runs/${run.id}/reassign`, { harness: 'DSH' }),
      'reassign',
    ).run
    assert.equal(reassigned.harness, 'DSH')
    const disallowed = await ctx.api('POST', `/runs/${run.id}/reassign`, { harness: 'OPENCODE' })
    assert.equal(disallowed.status, 409)
  },
)

single(
  'unsupported-control',
  'runs',
  'mid-run guide/pause/resume answer 422 CAPABILITY_UNSUPPORTED',
  async (ctx, state) => {
    await ctx.seed.standard(state)
    const run = ok(
      await ctx.api('POST', `/missions/${state.missionId}/runs`, {
        projectId: state.alphaId,
        task: 'x',
        prompt: 'MODE:SLEEP',
      }),
      'dispatch',
    ).run
    for (const action of ['guide', 'pause', 'resume']) {
      const body = await ctx.api('POST', `/runs/${run.id}/${action}`, { message: 'go left' })
      assert.equal(body.status, 422, `${action} status`)
      assert.equal(body.body.error.code, 'CAPABILITY_UNSUPPORTED')
    }
    ok(await ctx.api('POST', `/runs/${run.id}/cancel`, {}), 'cancel')
    await waitRun(ctx, run.id, ['canceled', 'failed'])
  },
)
