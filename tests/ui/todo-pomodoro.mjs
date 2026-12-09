// End-to-end "human user" scenario for the shipped console.
//
// The test builds three real Git repositories (one web frontend, two Python
// backends), registers them as RELAY projects, creates one joint mission and
// drives the collaboration from the browser: edges, parked downstream turns,
// auth-contract handoff, API handoff and frontend delivery.
//
// It deliberately uses the same UI affordances an operator would use, then
// inspects the resulting worktrees and DAG projection through the API.
import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ok,
  outbox,
  waitFor,
  waitRun,
} from './lib/harness.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const fixtures = resolve(here, '../e2e/fixtures/todo-pomodoro')

const routeGroups = {
  overview: 'workspace',
  agents: 'workspace',
  missions: 'workspace',
  collaboration: 'workspace',
  runs: 'workspace',
  artifacts: 'workspace',
  approvals: 'decisions',
  inbox: 'decisions',
  projects: 'platform',
  settings: 'platform',
}
const routeLabels = {
  Overview: 'overview',
  Agents: 'agents',
  Missions: 'missions',
  Collab: 'collaboration',
  Runs: 'runs',
  Artifacts: 'artifacts',
  Approvals: 'approvals',
  Inbox: 'inbox',
  Projects: 'projects',
  Settings: 'settings',
}

async function nav(page, label) {
  const route = routeLabels[label]
  assert.ok(route, `unknown navigation label ${label}`)
  const group = routeGroups[route]
  const groupButton = page.locator(`.primary-nav [data-nav-group="${group}"]`).first()
  if (!(await groupButton.evaluate((el) => el.classList.contains('is-active')))) {
    await groupButton.click()
    await page.locator('.app-main').waitFor({ state: 'visible' })
  }
  const tab = page.locator(`.page-tabs [data-route="${route}"]`).first()
  if (await tab.count()) {
    if (!(await tab.evaluate((el) => el.classList.contains('is-active')))) {
      await tab.click()
    }
  }
  await page.locator('.app-main').waitFor({ state: 'visible' })
  await page
    .locator('[data-testid="page-loading"]')
    .waitFor({ state: 'hidden', timeout: 15_000 })
    .catch(() => undefined)
}

async function pickOption(page, picker, label) {
  await picker.locator('.picker__trigger').click()
  const popover = page.locator('.picker-popover').last()
  await popover.waitFor({ state: 'visible', timeout: 10_000 })
  await popover
    .locator('.picker-option', { hasText: new RegExp(`^${label}`) })
    .first()
    .click()
}

async function waitToast(page, text) {
  const toast = page.locator('.toast', { hasText: text }).first()
  await toast.waitFor({ state: 'visible', timeout: 15_000 })
}

async function waitNotice(page, text) {
  const notice = page.locator('.inline-alert.is-success', { hasText: text }).first()
  await notice.waitFor({ state: 'visible', timeout: 20_000 })
}

function seedRepo(harness, fixture, name) {
  // The UI runner reuses RELAY_TEST_ROOT between invocations; start each
  // scenario repository from a clean baseline.
  const existing = harness.repo(name)
  rmSync(existing, { recursive: true, force: true })
  const repo = harness.repo(name)
  cpSync(join(fixtures, fixture), repo, { recursive: true })
  execFileSync('git', ['-C', repo, '-c', 'core.autocrlf=false', 'add', '.'], {
    stdio: 'ignore',
  })
  execFileSync(
    'git',
    ['-C', repo, '-c', 'core.autocrlf=false', 'commit', '-q', '-m', 'baseline'],
    { stdio: 'ignore' },
  )
  return repo
}

const b64 = (value) => Buffer.from(JSON.stringify(value), 'utf8').toString('base64')
export const filesMarker = (files) => `RELAY_E2E_FILES_JSON: ${b64(files)}`

export const authFiles = {
  'app.py': `"""User management and session service delivered by the AUTH turn."""
AUTH_FINAL_MARKER = "user-management-v1"
USERS = {"demo@focus.local": {"password_hash": "scrypt:demo", "role": "owner"}}

def register(email, password, role="member"):
    USERS[email] = {"password_hash": f"scrypt:{password}", "role": role}
    return {"email": email, "role": role}

def login(email, password):
    user = USERS.get(email)
    if not user or user["password_hash"] != f"scrypt:{password}":
        raise PermissionError("invalid credentials")
    return {"token": f"session:{email}", "role": user["role"]}
`,
  'docs/auth-contract.md': `# 用户管理契约 v1

- POST /register: email, password, role
- POST /login: email, password -> bearer session token, role
- GET /session: bearer token -> email, role
- 存档权限: owner/admin 可归档，member 只能归档自己的任务
`,
  'tests/test_auth.py': `from app import login, register

def test_owner_login():
    register("demo@focus.local", "secret", "owner")
    assert login("demo@focus.local", "secret")["role"] == "owner"
`,
}

export const apiFiles = {
  'app.py': `"""TODO + Pomodoro API delivered by the API turn."""
API_FINAL_MARKER = "todo-pomodoro-v1"

def create_task(title):
    return {"id": 1, "title": title, "done": False}

def start_pomodoro(task_id, seconds=1500):
    return {"task_id": task_id, "seconds": seconds, "state": "running"}

def archive_completed():
    return {"archived": True, "path": "data/archive.json"}
`,
  'storage.py': `"""Persist tasks, pomodoro sessions and archived data."""
from pathlib import Path
import json

DATA = Path(__file__).with_name("tasks.json")
ARCHIVE = Path(__file__).with_name("archive.json")

def load_tasks():
    return json.loads(DATA.read_text("utf-8")) if DATA.exists() else []

def archive(tasks):
    ARCHIVE.write_text(json.dumps(tasks, ensure_ascii=False, indent=2), "utf-8")
    return {"archived": len(tasks), "path": str(ARCHIVE)}
`,
  'docs/api-contract.md': `# TODO 与番茄钟契约 v1

- POST /tasks: title -> task id, title, done
- GET /tasks: task list
- POST /pomodoros: taskId, seconds -> pomodoro session
- POST /archive: archive completed tasks to data/archive.json
- 所有请求使用 AUTH 的 bearer token；member 只能访问自己的任务
`,
  'tests/test_api.py': `from app import archive_completed, create_task, start_pomodoro

def test_todo_and_pomodoro():
    task = create_task("Write the plan")
    assert start_pomodoro(task["id"])["seconds"] == 1500
    assert archive_completed()["archived"] is True
`,
}

export const webFiles = {
  'index.html': `<!doctype html>
<html lang="zh-CN">
  <head><meta charset="utf-8"><title>Focus List · TODO & Pomodoro</title><link rel="stylesheet" href="styles.css"></head>
  <body>
    <!-- TODO_POMODORO_FINAL_MARKER -->
    <main class="shell">
      <h1>Focus List</h1>
      <form id="login"><input name="email" placeholder="邮箱"><input name="password" type="password"><button>登录</button></form>
      <ul id="tasks"></ul>
      <p id="pomodoro">25:00</p>
      <button id="archive">归档完成任务</button>
    </main>
    <script src="app.js"></script>
  </body>
</html>
`,
  'app.js': `const AUTH = "http://127.0.0.1:8100"
const API = "http://127.0.0.1:8101"
// TODO_POMODORO_FINAL_MARKER
async function login(email, password) {
  return fetch(AUTH + "/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password }) }).then((r) => r.json())
}
async function tasks(token) {
  return fetch(API + "/tasks", { headers: { authorization: "Bearer " + token } }).then((r) => r.json())
}
export function pomodoro(seconds = 1500) {
  const endsAt = Date.now() + seconds * 1000
  return { seconds, endsAt }
}
`,
  'styles.css': `:root { color-scheme: dark; font-family: ui-sans-serif, system-ui, sans-serif; }
body { margin: 0; padding: 32px; background: #101412; color: #f2efe6; }
.shell { max-width: 760px; margin: 0 auto; display: grid; gap: 20px; }
#pomodoro { font: 600 42px ui-monospace, monospace; }
`,
}

export const authOutbox = outbox({
  schemaVersion: 1,
  status: 'completed',
  summary: '用户管理契约 v1 已发布：注册、登录、会话与存档权限已定义。',
  handoff: {
    title: '用户管理契约 v1',
    kind: 'contract',
    summary: '用户、会话与存档权限的最小契约。',
    content: '# 用户管理契约 v1\n\n- POST /register\n- POST /login\n- GET /session\n- 存档权限：owner/admin/member\n',
  },
  messages: [
    {
      to: 'API',
      type: 'note',
      body: 'AUTH 契约 v1 已发布：API 可用 bearer token 校验用户与存档权限。',
    },
  ],
})

export const apiOutbox = outbox({
  schemaVersion: 1,
  status: 'completed',
  summary: 'TODO、番茄钟与归档 API 契约 v1 已发布。',
  handoff: {
    title: 'TODO 与番茄钟 API 契约 v1',
    kind: 'contract',
    summary: '任务、番茄钟和归档接口。',
    content: '# TODO 与番茄钟契约 v1\n\n- POST /tasks\n- GET /tasks\n- POST /pomodoros\n- POST /archive\n',
  },
  messages: [
    {
      to: 'WEB',
      type: 'note',
      body: 'API 契约 v1 已发布：前端可接入 /tasks、/pomodoros、/archive。',
    },
  ],
})

export const webOutbox = outbox({
  schemaVersion: 1,
  status: 'completed',
  summary: 'TODO + 番茄钟前端已交付，登录、任务、计时与归档入口已接好。',
  messages: [
    {
      to: '*',
      type: 'note',
      body: '前端已按 API 契约接好任务、番茄钟和归档入口。',
    },
  ],
})

export function dispatchPrompt(files, handoff, extra) {
  return [
    extra,
    filesMarker(files),
    handoff,
  ].join('\n\n')
}

export const todoPomodoroCase = {
  id: 'todo-pomodoro-e2e',
  description:
    'a human drives a three-repo TODO + Pomodoro mission from the console and verifies the delivered code',
  steps: [
    {
      id: 'seed',
      async fn({ state, harness, api }) {
        state.paths = {
          WEB: seedRepo(harness, 'web', 'todo-web'),
          API: seedRepo(harness, 'api', 'todo-api'),
          AUTH: seedRepo(harness, 'auth', 'todo-auth'),
        }
        state.projects = {}
        for (const [code, name] of [
          ['WEB', 'Focus List Web'],
          ['API', 'TODO API'],
          ['AUTH', 'Auth Service'],
        ]) {
          state.projects[code] = ok(
            await api('POST', '/projects', {
              code,
              name,
              path: state.paths[code],
              allowedHarnesses: ['DSH'],
            }),
            `seed ${code}`,
          ).project
        }
      },
    },
    {
      id: 'mission',
      async fn({ page, state, api }) {
        await page.goto('/', { waitUntil: 'networkidle' })
        await nav(page, 'Missions')
        await page.getByRole('button', { name: /New mission/i }).first().click()
        const dialog = page.locator('dialog[open]')
        await dialog.waitFor({ state: 'visible' })
        const inputs = dialog.locator('input')
        await inputs.nth(0).fill('TODO 与番茄钟联合开发')
        await inputs.nth(1).fill('林若云')
        for (const code of ['WEB', 'API', 'AUTH']) {
          await dialog.locator('.new-mission__project', { hasText: code }).click()
        }
        await dialog.locator('textarea').fill(
          '联合开发 TODO + 番茄钟系统：支持用户管理、任务、计时与数据存档；AUTH 先发布用户契约，API 再发布任务契约，WEB 最后接入界面。',
        )
        await dialog.locator('button[type="submit"]').click()
        await page.locator('dialog[open]').waitFor({ state: 'hidden' })
        await waitToast(page, 'Mission created')
        const missions = ok(await api('GET', '/missions'), 'missions').items
        state.mission = missions.find((item) => item.name === 'TODO 与番茄钟联合开发')
        assert.ok(state.mission, 'mission persisted')
        assert.equal(state.mission.projectIds.length, 3)
        assert.equal(state.mission.threads.length, 3)
        state.threads = Object.fromEntries(
          state.mission.threads.map((thread) => [thread.projectCode, thread]),
        )
        assert.equal(await page.locator('.primary-nav .nav-link').count(), 3)
        assert.equal(await page.locator('.page-tabs [data-route]').count(), 7)
      },
    },
    {
      id: 'edges',
      async fn({ page, state, api }) {
        await nav(page, 'Collab')
        await page.locator('.thread-card', { hasText: 'AUTH' }).first().waitFor({ state: 'visible' })
        const edgeForm = page.locator('.edge-form')
        for (const [from, to] of [
          ['AUTH', 'API'],
          ['API', 'WEB'],
        ]) {
          await pickOption(page, edgeForm.locator('.picker').nth(0), from)
          await pickOption(page, edgeForm.locator('.picker').nth(1), to)
          await edgeForm.getByRole('button', { name: /Add edge/i }).click()
          await waitNotice(page, 'Edge added')
        }
        const snapshot = ok(
          await api('GET', `/missions/${state.mission.id}/collaboration`),
          'collaboration',
        )
        assert.deepEqual(
          snapshot.edges.map((edge) => `${edge.fromProjectCode}->${edge.toProjectCode}`).sort(),
          ['API->WEB', 'AUTH->API'],
        )
        const mission = ok(
          await api('GET', `/missions/${state.mission.id}`),
          'mission',
        ).mission
        assert.equal(mission.dependencies.length, 2, 'overview DAG sees both edges')
        await page.locator('.collaboration-dispatch').waitFor({ state: 'visible' })
      },
    },
    {
      id: 'parked',
      async fn({ page, state, api }) {
        // A human dispatches downstream work first; the dependency gate keeps
        // it parked until the upstream contract is accepted.
        for (const [code, task, prompt] of [
          [
            'API',
            '实现 TODO 与番茄钟 API',
            dispatchPrompt(apiFiles, apiOutbox, '按用户契约实现任务、番茄钟与归档 API。'),
          ],
          [
            'WEB',
            '实现 TODO 与番茄钟前端',
            dispatchPrompt(webFiles, webOutbox, '按 API 契约实现 TODO、番茄钟和归档界面。'),
          ],
        ]) {
          await page.locator('.thread-card', { hasText: code }).first().click()
          const form = page.locator('.dispatch-form')
          await form.locator('input').fill(task)
          await form.locator('textarea').fill(prompt)
          await form.getByRole('button', { name: /Dispatch turn/i }).click()
          await waitNotice(page, 'Turn dispatched')
        }
        await waitFor(async () => {
          const snapshot = ok(
            await api('GET', `/missions/${state.mission.id}/collaboration`),
            'collaboration',
          )
          const parked = snapshot.turns.filter(
            (turn) => turn.turnState === 'pending_dependency',
          )
          return parked.length === 2 ? parked : null
        }, 'downstream turns parked', 30_000)
        assert.match(
          await page.locator('.thread-card', { hasText: 'API' }).first().innerText(),
          /Waiting upstream/i,
        )
        await page.reload({ waitUntil: 'networkidle' })
        await nav(page, 'Collab')
        await page.locator('.thread-card', { hasText: 'API' }).first().waitFor({ state: 'visible' })
        assert.match(
          await page.locator('.thread-card', { hasText: 'API' }).first().innerText(),
          /Waiting upstream/i,
        )
      },
    },
    {
      id: 'auth-handoff',
      async fn({ page, state, api }) {
        await page.locator('.thread-card', { hasText: 'AUTH' }).first().click()
        const form = page.locator('.dispatch-form')
        await form.locator('input').fill('发布用户管理契约 v1')
        await form
          .locator('textarea')
          .fill(dispatchPrompt(authFiles, authOutbox, '发布用户管理契约，供 API 与 WEB 接入。'))
        await form.getByRole('button', { name: /Dispatch turn/i }).click()
        await waitNotice(page, 'Turn dispatched')
        const authRun = await waitFor(async () => {
          const runs = ok(await api('GET', '/runs'), 'runs').items
          return runs.find(
            (run) => run.task === '发布用户管理契约 v1' && run.state === 'waiting',
          )
        }, 'AUTH waiting for acceptance')
        state.authRunId = authRun.id
        const drawer = await openRun(page, authRun.id)
        const editor = drawer.locator('.drawer-handoff')
        await editor.waitFor({ state: 'visible' })
        await editor.locator('.collapsible__trigger').click()
        const handoffInputs = editor.locator('input')
        await handoffInputs.nth(0).fill('用户管理契约 v1（已复核）')
        await handoffInputs.nth(1).fill('用户、会话与存档权限契约，已由人类复核。')
        await editor.locator('textarea').fill(
          '# 用户管理契约 v1（已复核）\n\n- 注册 / 登录 / 会话\n- owner 可归档全部任务\n- member 只能归档自己的任务\n',
        )
        await editor.getByRole('button', { name: /Save handoff/i }).click()
        await editor.locator('.muted', { hasText: /saved/i }).waitFor({ timeout: 15_000 })
        await acceptInDrawer(page, drawer)
        await waitRun(api, authRun.id, 'passed')
        await closeDrawer(page)
        const mission = ok(
          await api('GET', `/missions/${state.mission.id}`),
          'mission',
        ).mission
        const authEdge = mission.dependencies.find(
          (dependency) => dependency.from === 'AUTH' && dependency.to === 'API',
        )
        assert.ok(authEdge, 'AUTH dependency projected to the DAG')
        assert.equal(authEdge.state, 'active')
      },
    },
    {
      id: 'downstream',
      async fn({ page, state, api }) {
        const apiRun = await waitFor(async () => {
          const runs = ok(await api('GET', '/runs'), 'runs').items
          return runs.find(
            (run) => run.task === '实现 TODO 与番茄钟 API' && run.state === 'waiting',
          )
        }, 'API auto-started after AUTH acceptance')
        state.apiRunId = apiRun.id
        let drawer = await openRun(page, apiRun.id)
        await acceptInDrawer(page, drawer)
        await waitRun(api, apiRun.id, 'passed')
        await closeDrawer(page)

        const webRun = await waitFor(async () => {
          const runs = ok(await api('GET', '/runs'), 'runs').items
          return runs.find(
            (run) => run.task === '实现 TODO 与番茄钟前端' && run.state === 'waiting',
          )
        }, 'WEB auto-started after API acceptance')
        state.webRunId = webRun.id
        drawer = await openRun(page, webRun.id)
        await acceptInDrawer(page, drawer)
        await waitRun(api, webRun.id, 'passed')
        await closeDrawer(page)

        const snapshot = ok(
          await api('GET', `/missions/${state.mission.id}/collaboration`),
          'collaboration',
        )
        assert.equal(snapshot.edges.length, 2)
        assert.ok(
          snapshot.edges.every((edge) => ['frozen', 'completed'].includes(edge.state)),
          `unexpected edge states: ${snapshot.edges.map((edge) => edge.state).join(', ')}`,
        )
      },
    },
    {
      id: 'delivery',
      async fn({ api, state }) {
        const runs = ok(await api('GET', '/runs'), 'runs').items
        const byTask = Object.fromEntries(runs.map((run) => [run.task, run]))
        assert.equal(byTask['发布用户管理契约 v1'].state, 'passed')
        assert.equal(byTask['实现 TODO 与番茄钟 API'].state, 'passed')
        assert.equal(byTask['实现 TODO 与番茄钟前端'].state, 'passed')

        const auth = ok(await api('GET', `/runs/${state.authRunId}`), 'auth run').run
        const apiRun = ok(await api('GET', `/runs/${state.apiRunId}`), 'api run').run
        const web = ok(await api('GET', `/runs/${state.webRunId}`), 'web run').run

        assert.match(
          readFileSync(join(auth.worktree, 'app.py'), 'utf8'),
          /AUTH_FINAL_MARKER/,
        )
        assert.match(
          readFileSync(join(apiRun.worktree, 'app.py'), 'utf8'),
          /API_FINAL_MARKER/,
        )
        assert.match(
          readFileSync(join(apiRun.worktree, 'storage.py'), 'utf8'),
          /archive/,
        )
        assert.match(
          readFileSync(join(web.worktree, 'index.html'), 'utf8'),
          /TODO_POMODORO_FINAL_MARKER/,
        )
        assert.match(
          readFileSync(join(web.worktree, 'app.js'), 'utf8'),
          /pomodoro/,
        )

        const report = {
          mission: state.mission.name,
          projects: Object.fromEntries(
            Object.entries(state.projects).map(([code, project]) => [code, project.path]),
          ),
          runs: {
            auth: state.authRunId,
            api: state.apiRunId,
            web: state.webRunId,
          },
          artifacts: {
            auth: auth.artifacts?.map((artifact) => artifact.name),
            api: apiRun.artifacts?.map((artifact) => artifact.name),
            web: web.artifacts?.map((artifact) => artifact.name),
          },
          handoff: {
            auth: auth.handoffArtifactId,
            api: apiRun.handoffArtifactId,
          },
        }
        const reportDir = process.env.RELAY_REPORT_DIR ?? join(process.env.TEMP ?? '.', 'relay-ui-reports')
        mkdirSync(reportDir, { recursive: true })
        writeFileSync(
          join(reportDir, 'todo-pomodoro-report.json'),
          JSON.stringify(report, null, 2),
          'utf8',
        )
        console.log(`     TODO/Pomodoro report: ${join(reportDir, 'todo-pomodoro-report.json')}`)
      },
    },
    {
      id: 'usability',
      async fn({ page, state }) {
        await nav(page, 'Collab')
        assert.equal(await page.locator('.primary-nav .nav-link').count(), 3)
        assert.equal(await page.locator('.page-tabs [data-route]').count(), 7)
        assert.ok(await page.locator('.sidebar-mission-picker').count(), 'mission switcher available')
        assert.ok(await page.locator('.collaboration-grid').isVisible())
        const dispatch = page.locator('.collaboration-dispatch')
        await dispatch.scrollIntoViewIfNeeded()
        assert.ok(await dispatch.isVisible(), 'dispatch form is reachable by scrolling')
        const overflow = await page.evaluate(
          () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
        )
        assert.equal(overflow, false, 'workspace has no horizontal overflow')
        console.log(`     usability: mission ${state.mission.code} runs ${state.authRunId}, ${state.apiRunId}, ${state.webRunId}`)
      },
    },
  ],
}

async function openRun(page, runId) {
  await nav(page, 'Runs')
  const search = page.getByRole('searchbox').first()
  await search.fill(runId)
  const row = page.locator('tr', { hasText: runId }).first()
  await row.waitFor({ state: 'visible', timeout: 20_000 })
  await row.click()
  const drawer = page.locator('dialog[open].drawer')
  await drawer.waitFor({ state: 'visible' })
  return drawer
}

async function acceptInDrawer(page, drawer) {
  await drawer.getByRole('tab', { name: /Controls/i }).click()
  const accept = drawer.getByRole('button', { name: /Accept evidence/i })
  await accept.waitFor({ state: 'visible' })
  assert.equal(await accept.isDisabled(), false, 'accept evidence is enabled')
  await accept.click()
}

async function closeDrawer(page) {
  const drawer = page.locator('dialog[open].drawer')
  if (await drawer.count()) {
    await drawer.locator('.drawer__close').click()
    await drawer.waitFor({ state: 'hidden' })
  }
}
