// The task workspace no longer has the old manual turn editor. Seed the
// AUTH -> API -> WEB chain over HTTP, then inspect and accept it in the UI.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { base64Json, outbox } from '../scenarios/cases.mjs'
import { ok, waitRun } from './lib/harness.mjs'
import { openTask, register, reviewEvidence, seedMission, snapshot } from './lib/workspace.mjs'

const fixtures = fileURLToPath(new URL('../e2e/fixtures/todo-pomodoro/', import.meta.url))
const deliveries = [
  {
    code: 'AUTH', name: '用户会话服务', task: '发布用户管理契约',
    files: {
      'app.py': 'def session(user):\n    return {"user": user["email"], "role": user["role"]}\n',
      'docs/auth-contract.md': '# 用户契约 v1\n\nGET /session returns email and role.\n',
    },
    handoff: { title: '用户管理契约 v1', kind: 'contract', summary: '用户和会话。', content: 'GET /session: email, role' },
  },
  {
    code: 'API', name: '任务和计时服务', task: '实现任务和番茄钟接口',
    files: {
      'app.py': 'def start_pomodoro(task_id, seconds=1500):\n    return {"task": task_id, "seconds": seconds}\n',
      'storage.py': 'def archive(tasks):\n    return [task for task in tasks if task["done"]]\n',
      'docs/api-contract.md': '# 番茄钟契约 v1\n\nPOST /pomodoros: task, seconds.\n',
    },
    handoff: { title: '番茄钟契约 v1', kind: 'contract', summary: '任务计时。', content: 'POST /pomodoros: task, seconds' },
  },
  {
    code: 'WEB', name: '番茄钟前端', task: '接入任务和计时界面',
    files: {
      'index.html': '<main><h1>Focus List</h1><output id="pomodoro">25:00</output></main>\n',
      'app.js': 'export function pomodoro(seconds = 1500) { return { seconds, endsAt: Date.now() + seconds * 1000 } }\n',
    },
  },
]

async function run(ctx) {
  const { api, page, reportDir, step } = ctx
  step('seed-real-git-repos')
  const projects = {}
  for (const { code, name } of deliveries) {
    projects[code] = await register(ctx, code, name, 'DSH', join(fixtures, code.toLowerCase()))
  }
  const { mission, threads } = await seedMission(api, 'TODO 与番茄钟联合开发', Object.values(projects))
  const path = `/missions/${mission.id}`
  for (const [from, to] of [['AUTH', 'API'], ['API', 'WEB']]) {
    ok(await api('POST', `${path}/edges`, { fromThreadId: threads[from], toThreadId: threads[to] }), `edge ${from} -> ${to}`)
  }
  const projected = ok(await api('GET', path), 'read projected dependencies').mission.dependencies
  assert.deepEqual(projected.map(d => `${d.from}->${d.to}`).sort(), ['API->WEB', 'AUTH->API'])

  step('park-downstream')
  const runs = {}
  for (const { code, task, files, handoff } of [...deliveries].reverse()) {
    const prompt = [
      task,
      `RELAY_E2E_FILES_JSON: ${base64Json(files)}`,
      outbox({ schemaVersion: 1, status: 'completed', summary: task, handoff }),
    ].join('\n')
    const { run } = ok(await api('POST', `${path}/threads/${threads[code]}/turns`, {
      task, prompt, kind: 'work', harness: 'DSH',
    }), `dispatch ${code}`)
    runs[code] = run.id
    if (code !== 'AUTH') assert.equal(run.turnState, 'pending_dependency')
  }
  await waitRun(api, runs.AUTH, 'waiting')
  await openTask(page, mission)
  await page.reload()
  await page.getByRole('heading', { name: mission.name, exact: true }).waitFor()
  const parked = await snapshot(api, mission.id)
  assert.deepEqual(parked.threads.filter(t => t.state === 'waiting_dependency').map(t => t.projectCode).sort(), ['API', 'WEB'])

  step('revise-handoff')
  const revised = ok(await api('PATCH', `/runs/${runs.AUTH}/handoff`, {
    title: '用户管理契约 v1（已复核）', summary: '复核过的会话权限。', content: 'GET /session: email, role (owner or member)',
  }), 'revise AUTH handoff').artifact
  assert.match(revised.checksum, /^[0-9a-f]{64}$/)

  const worktrees = new Set()
  for (const { code, files } of deliveries) {
    step(`accept-${code}`)
    const passed = await reviewEvidence(ctx, projects[code], runs[code], Object.keys(files)[0])
    assert.equal(passed.harness, 'DSH')
    assert.notEqual(passed.worktree, projects[code].path)
    worktrees.add(passed.worktree)
    for (const [file, content] of Object.entries(files)) {
      assert.equal(readFileSync(join(passed.worktree, file), 'utf8'), content)
    }
    const primary = Object.keys(files)[0]
    assert.equal(readFileSync(join(projects[code].path, primary), 'utf8'),
      readFileSync(join(fixtures, code.toLowerCase(), primary), 'utf8'), 'source repo must stay unchanged')
    if (code === 'AUTH') {
      const web = ok(await api('GET', `/runs/${runs.WEB}`), 'check WEB gate').run
      assert.equal(web.turnState, 'pending_dependency', 'WEB still needs the API handoff')
    }
  }
  assert.equal(worktrees.size, 3, 'deliveries must not share worktrees')
  const { edges } = await snapshot(api, mission.id)
  assert.equal(edges.length, 2)
  assert.ok(edges.every(edge => ['frozen', 'completed'].includes(edge.state)))
  const authEdge = edges.find(edge => edge.fromProjectCode === 'AUTH')
  assert.equal(authEdge.handoffChecksum, revised.checksum)
  assert.equal(authEdge.handoffTitle, revised.title)
  writeFileSync(join(reportDir, 'todo-pomodoro-report.json'), JSON.stringify({ mission: mission.id, runs, edges }, null, 2))
}

export const todoPomodoroCase = { id: 'todo-pomodoro-e2e', suite: 'demo', run }
