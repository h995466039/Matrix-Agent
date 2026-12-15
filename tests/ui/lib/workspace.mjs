import assert from 'node:assert/strict'
import { ok, waitFor, waitRun } from './harness.mjs'

export const button = (scope, name) => scope.getByRole('button', { name, exact: true })
export const main = page => page.getByRole('main')

export async function register({ api, harness }, code, name, engine = 'PI', fixture) {
  const path = harness.repo(code.toLowerCase(), fixture)
  return ok(await api('POST', '/projects', {
    code, name, path, allowedHarnesses: [engine], autoCrossReview: false,
  }), `register ${code}`).project
}

export async function setConfig(api, changes) {
  const { config } = ok(await api('GET', '/config'), 'get config')
  return ok(await api('PUT', '/config', { config: { ...config, ...changes } }), 'save config').config
}

export async function snapshot(api, id) {
  return ok(await api('GET', `/missions/${id}/collaboration`), `collaboration ${id}`)
}

export async function waitSnapshot(api, id, predicate, what) {
  return waitFor(async () => {
    const current = await snapshot(api, id)
    return predicate(current) ? current : null
  }, `${id} ${what}`, 45_000)
}

// Manual handoffs and governance cases start with a mission rather than an
// automatically planned space task. Open it from the same task center as a user.
export async function seedMission(api, name, projects) {
  const mission = ok(await api('POST', '/missions', {
    name, owner: 'Relay Test', brief: name, projectIds: projects.map(p => p.id),
  }), 'create mission').mission
  const threads = Object.fromEntries(mission.threads.map(t => [t.projectCode, t.id]))
  assert.deepEqual(Object.keys(threads).sort(), projects.map(p => p.code).sort())
  return { mission, threads }
}

export async function openTask(page, mission) {
  await page.goto('/')
  await main(page).locator('.board-line').filter({ has: page.getByText(mission.name, { exact: true }) }).click()
  await main(page).getByRole('heading', { name: mission.name, exact: true }).waitFor()
}

export async function openRepository(page, project) {
  const progress = page.getByRole('region', { name: '仓库进度' })
  await progress.getByRole('button').filter({ has: page.getByText(project.code, { exact: true }) }).click()
  const dialog = page.getByRole('dialog', { name: project.name, exact: true })
  await dialog.getByRole('tab', { name: '实时流', selected: true }).waitFor()
  return dialog
}

export async function reviewEvidence({ api, page }, project, runId, filename) {
  await waitRun(api, runId, 'waiting')
  const drawer = await openRepository(page, project)
  await drawer.getByRole('heading', { name: '执行动态' }).waitFor()
  await drawer.getByText(/查看原始终端输出/).click()
  await drawer.getByText(/"type":\s*"(?:agent_settled|final)"/).waitFor()
  await drawer.getByRole('tab', { name: /代码变更/ }).click()
  await drawer.getByRole('tabpanel').getByText(filename, { exact: true }).first().waitFor()
  await drawer.getByRole('tab', { name: '实时流' }).click()
  await button(drawer, '验收通过').click()
  const passed = await waitRun(api, runId, 'passed')
  await button(drawer, '关闭').click()
  await drawer.waitFor({ state: 'hidden' })
  return passed
}
