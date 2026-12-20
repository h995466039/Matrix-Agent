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
const requested = (process.env.RELAY_REAL_HARNESSES ?? 'PI,DSH,OPENCODE')
  .split(',').map(item => item.trim().toUpperCase()).filter(Boolean)
const harnesses = requested.filter(item => ['PI', 'DSH', 'OPENCODE'].includes(item))
if (!harnesses.length) {
  console.error('RELAY_REAL_HARNESSES must include at least one of PI, DSH, OPENCODE')
  process.exit(2)
}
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
  const harnessConfig = ok(await api('GET', '/config'), 'config').config.harnesses
  for (const harness of harnesses) {
    console.log(`REAL ${harness} command: ${harnessConfig.find(item => item.harness === harness)?.resolvedCommand ?? 'unknown'}`)
    const run = ok(
      await api('POST', `/missions/${mission.id}/threads/${thread.id}/turns`, {
        kind: 'work',
        task: `${harness} real smoke`,
        prompt: `Create a file named engine-${harness.toLowerCase()}.txt containing OK. Only do that.`,
        harness,
      }),
      `${harness} turn`,
    ).run
    const startedAt = Date.now()
    const settled = await waitFor(async () => {
      const current = ok(await api('GET', `/runs/${run.id}`), `run ${run.id}`).run
      return ['waiting', 'failed', 'completed', 'canceled'].includes(current.state)
        ? current
        : null
    }, `${harness} settled`, Number(process.env.RELAY_REAL_TIMEOUT_MS ?? 300_000))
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
      outputBytes: Buffer.byteLength(String(settled.lastOutput ?? ''), 'utf8'),
      elapsedSeconds: settled.elapsedSeconds ?? Math.round((Date.now() - startedAt) / 1000),
      protocol: settled.protocol ?? settled.result?.protocol ?? null,
      worktreeState: settled.worktreeState ?? null,
    })
    if (settled.state === 'failed') console.error(`${harness} failed: ${settled.result?.summary ?? JSON.stringify(settled.result)}`)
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
  writeFileSync(reportPath, JSON.stringify({ repo, harnesses, root, results }, null, 2), 'utf8')
  console.log(JSON.stringify(results, null, 2))
  console.log(`report: ${reportPath}`)
  const failed = results.filter(result => result.state === 'failed')
  if (failed.length) throw new Error(`Real engine failures: ${failed.map(item => `${item.harness}: ${item.result}`).join('; ')}`)
  for (const item of results) {
    if (!['waiting', 'completed'].includes(item.state)) throw new Error(`${item.harness} ended in ${item.state}: ${item.result}`)
    if ((item.file ?? '').trim() !== 'OK') throw new Error(`${item.harness} did not create engine-${item.harness.toLowerCase()}.txt with OK`)
    if (!item.steps) throw new Error(`${item.harness} produced no engine-derived steps`)
    if (!item.outputBytes) throw new Error(`${item.harness} produced no recorded output`)
  }
} finally {
  await stopRelay(server.child)
}
