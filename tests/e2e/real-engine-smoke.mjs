// Optional real-engine smoke test.
//
// This is intentionally opt-in: it launches the installed PI / DSH / OPENCODE
// CLIs, which may consume provider quota. Run it when validating a real host:
//
//   RELAY_REAL_ENGINES=1 node tests/e2e/real-engine-smoke.mjs
//
// It is not part of the default acceptance suite because CI has no provider
// credentials and should stay deterministic.
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  apiFactory,
  makeRepo,
  makeRoot,
  ok,
  startRelay,
  stopRelay,
  waitFor,
} from '../ui/lib/harness.mjs'

if (process.env.RELAY_REAL_ENGINES !== '1') {
  console.log('SKIP real-engine-smoke: set RELAY_REAL_ENGINES=1 to run real CLIs')
  process.exit(0)
}

const here = dirname(fileURLToPath(import.meta.url))
const root = makeRoot('relay-real-engines')
const repo = makeRepo(root, 'real-engine-smoke')
rmSync(join(repo, 'README.md'), { force: true })
writeFileSync(join(repo, 'baseline.py'), 'VALUE = 1\n', 'utf8')
execFileSync('git', ['-C', repo, 'add', '.'], { stdio: 'ignore' })
execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'real smoke baseline'], {
  stdio: 'ignore',
})

const server = await startRelay({ root, fakeHarnesses: false })
const api = apiFactory(server)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

try {
  const project = ok(
    await api('POST', '/projects', {
      code: 'REAL',
      name: 'Real engine smoke',
      path: repo,
      allowedHarnesses: ['PI', 'DSH', 'OPENCODE'],
    }),
    'project',
  ).project
  const mission = ok(
    await api('POST', '/missions', {
      name: 'Real engine smoke',
      owner: 'Operator',
      brief: 'Ask each installed harness to create a tiny file.',
      projectIds: [project.id],
    }),
    'mission',
  ).mission
  const thread = mission.threads[0]
  const results = []
  for (const harness of ['PI', 'DSH', 'OPENCODE']) {
    const run = ok(
      await api('POST', `/missions/${mission.id}/threads/${thread.id}/turns`, {
        kind: 'work',
        task: `${harness} real smoke`,
        prompt: `Create a file named engine-${harness.toLowerCase()}.txt containing OK. Only do that.`,
        harness,
      }),
      `${harness} turn`,
    ).run
    const settled = await waitFor(async () => {
      const current = ok(await api('GET', `/runs/${run.id}`), `run ${run.id}`).run
      return ['waiting', 'failed', 'completed', 'canceled'].includes(current.state)
        ? current
        : null
    }, `${harness} settled`, 180_000)
    let file = null
    if (settled.worktree) {
      try {
        file = readFileSync(join(settled.worktree, `engine-${harness.toLowerCase()}.txt`), 'utf8')
      } catch {
        file = null
      }
    }
    results.push({
      harness,
      runId: run.id,
      state: settled.state,
      result: settled.result?.summary ?? settled.result ?? '',
      file,
      steps: settled.steps?.length ?? 0,
      lastOutput: settled.lastOutput ?? '',
      elapsedSeconds: settled.elapsedSeconds ?? 0,
    })
    if (harness === 'PI') {
      if (settled.state === 'failed') {
        throw new Error(`PI failed: ${settled.result?.summary ?? settled.result}`)
      }
      if (!settled.steps?.length) {
        throw new Error('PI produced no engine-derived steps')
      }
      if (!settled.lastOutput) {
        throw new Error('PI produced no streamed output')
      }
    }
    if (settled.state === 'waiting') {
      await api('PATCH', `/runs/${run.id}/handoff`, {
        title: `${harness} real smoke`,
        summary: `${harness} completed the smoke task.`,
        content: `# ${harness} real smoke\n`,
      })
      await api('POST', `/runs/${run.id}/accept-evidence`)
    }
    await sleep(250)
  }
  const reportDir = process.env.RELAY_REPORT_DIR ?? join(process.env.TEMP ?? '.', 'relay-ui-reports')
  mkdirSync(reportDir, { recursive: true })
  const reportPath = join(reportDir, 'real-engine-smoke.json')
  writeFileSync(reportPath, JSON.stringify({ repo, results }, null, 2), 'utf8')
  console.log(JSON.stringify(results, null, 2))
  console.log(`report: ${reportPath}`)
  if (results[0]?.state === 'failed') {
    throw new Error(`PI failed: ${results[0].result}`)
  }
} finally {
  await stopRelay(server.child)
}
