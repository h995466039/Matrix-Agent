// Browser automation cases for the shipped React console.
//
// Each case is independent: the runner starts a fresh SQLite database and a
// fresh Git-worktree root, then drives the real console with Playwright. The
// cases assert both the visible UI and the persisted backend state through the
// same HTTP API the browser uses.
import { strict as assert } from 'node:assert'
import {
  ok,
  waitFor,
  waitRun,
  outbox,
  sleep,
} from './lib/harness.mjs'
import { todoPomodoroCase } from './todo-pomodoro.mjs'

const routeLabels = {
  Overview: 'overview',
  Agents: 'agents',
  Spaces: 'spaces',
  Missions: 'missions',
  Collab: 'collaboration',
  Runs: 'runs',
  Artifacts: 'artifacts',
  Approvals: 'approvals',
  Inbox: 'inbox',
  Projects: 'projects',
  Settings: 'settings',
}

const routeGroups = {
  overview: 'workspace',
  agents: 'workspace',
  spaces: 'workspace',
  missions: 'workspace',
  collaboration: 'workspace',
  runs: 'workspace',
  artifacts: 'workspace',
  approvals: 'decisions',
  inbox: 'decisions',
  projects: 'platform',
  settings: 'platform',
}

async function nav(page, label) {
  const route = routeLabels[label]
  if (!route) {
    await page
      .locator('.primary-nav .nav-link', { hasText: label })
      .first()
      .click()
    await page.locator('.app-main').waitFor({ state: 'visible' })
    return
  }

  const group = routeGroups[route]
  const groupButton = page.locator(`.primary-nav [data-nav-group="${group}"]`).first()
  const activeGroup = page.locator(
    `.primary-nav [data-nav-group="${group}"].is-active`,
  )
  if (!(await activeGroup.count())) {
    await groupButton.click()
    await page.locator('.app-main').waitFor({ state: 'visible' })
  }
  const tab = page.locator(`.page-tabs [data-route="${route}"]`).first()
  if (!(await tab.count())) {
    await groupButton.click()
    await page.locator('.app-main').waitFor({ state: 'visible' })
    return
  }
  const activeTab = page.locator(
    `.page-tabs [data-route="${route}"].is-active`,
  )
  if (!(await activeTab.count())) {
    await tab.click()
  }
  await page.locator('.app-main').waitFor({ state: 'visible' })
  await page
    .locator('[data-testid="page-loading"]')
    .waitFor({ state: 'hidden', timeout: 15_000 })
    .catch(() => undefined)
}

async function waitToast(page, text) {
  const toast = page.locator('.toast', { hasText: text }).first()
  await toast.waitFor({ state: 'visible', timeout: 15_000 })
  return toast
}

async function waitNotice(page, text) {
  const notice = page.locator('.inline-alert.is-success', { hasText: text }).first()
  await notice.waitFor({ state: 'visible', timeout: 15_000 })
  return notice
}

// The desktop shell replaces every native <select> with the in-app Picker.
// Tests drive the same visible affordance an operator uses.
async function pickOption(page, picker, label) {
  await picker.locator('.picker__trigger').click()
  const popover = page.locator('.picker-popover').last()
  await popover.waitFor({ state: 'visible', timeout: 10_000 })
  const option = popover
    .locator('.picker-option', { hasText: new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`) })
    .first()
  await option.click()
}

async function seedProject(ctx, code, name, repoName) {
  const path = ctx.harness.repo(repoName)
  const project = ok(
    await ctx.api('POST', '/projects', { code, name, path, allowedHarnesses: ['PI', 'DSH', 'OPENCODE'] }),
    `seed project ${code}`,
  ).project
  return project
}

async function seedMission(ctx, details = {}) {
  const web = await seedProject(ctx, 'WEB', 'Web console', 'web')
  const service = await seedProject(ctx, 'SVC', 'Order service', 'service')
  const mission = ok(
    await ctx.api('POST', '/missions', {
      name: details.name ?? 'Guest checkout',
      owner: 'Ada',
      brief: details.brief ?? 'Ship guest checkout across the web console and order service.',
      projectIds: [web.id, service.id],
    }),
    'seed mission',
  ).mission
  const threads = Object.fromEntries(mission.threads.map((thread) => [thread.projectCode, thread]))
  return { web, service, mission, threads }
}

export const cases = []

function uiCase(id, description, steps, options = {}) {
  cases.push({ id, description, steps, ...options })
}

// --------------------------------------------------------------------- shell

uiCase(
  'shell-navigation',
  'the console loads bootstrap data, navigates every page and opens the command palette',
  [
    {
      id: 'load',
      async fn({ page }) {
        await page.goto('/', { waitUntil: 'networkidle' })
        await page.locator('.app-shell').waitFor({ state: 'visible' })
        await page.locator('.breadcrumb-current', { hasText: 'Overview' }).waitFor({ timeout: 10_000 })
        assert.equal(
          await page.locator('.primary-nav .nav-link').count(),
          3,
          'primary navigation is consolidated into three surfaces',
        )
        for (const group of ['workspace', 'decisions', 'platform']) {
          assert.equal(
            await page.locator(`.primary-nav [data-nav-group="${group}"]`).count(),
            1,
            `sidebar has the ${group} group`,
          )
        }
        assert.equal(
          await page.locator('.page-tabs [data-route]').count(),
          7,
          'workspace exposes its seven mission tabs',
        )
        for (const route of ['overview', 'agents', 'spaces', 'missions', 'collaboration', 'runs', 'artifacts']) {
          assert.equal(
            await page.locator(`.page-tabs [data-route="${route}"]`).count(),
            1,
            `workspace has the ${route} tab`,
          )
        }
      },
    },
    {
      id: 'routes',
      async fn({ page }) {
        const routes = [
          ['Agents', 'Agents'],
          ['Spaces', 'Spaces'],
          ['Missions', 'Missions'],
          ['Collab', 'Collab room'],
          ['Runs', 'Runs'],
          ['Artifacts', 'Artifacts'],
          ['Approvals', 'Approvals'],
          ['Inbox', 'Decision inbox'],
          ['Projects', 'Projects'],
          ['Settings', 'Settings'],
          ['Overview', 'Overview'],
        ]
        for (const [navLabel, title] of routes) {
          await nav(page, navLabel)
          await page.locator('.breadcrumb-current', { hasText: title }).waitFor({ timeout: 10_000 })
        }
      },
    },
    {
      id: 'palette',
      async fn({ page }) {
        await page.keyboard.press('Control+K')
        const palette = page.locator('dialog[open].command-palette')
        await palette.waitFor({ state: 'visible' })
        const search = palette.getByRole('combobox')
        await search.fill('Projects')
        const option = palette.getByRole('option', { name: /Go to Projects/i }).first()
        await option.waitFor({ state: 'visible' })
        await option.click()
        await page.locator('dialog[open].command-palette').waitFor({ state: 'hidden' })
        await page.locator('.breadcrumb-current', { hasText: 'Projects' }).waitFor({ timeout: 10_000 })
      },
    },
  ],
)

// -------------------------------------------------------------------- agents

uiCase(
  'agent-profiles',
  'custom agents are created, bound to a collaboration thread, edited, disabled and deleted',
  [
    {
      id: 'create',
      async fn({ page, api, state }) {
        await page.goto('/', { waitUntil: 'networkidle' })
        await nav(page, 'Agents')
        await page.locator('.agent-studio').waitFor({ state: 'visible' })
        assert.equal(
          await page.locator('.agent-card').count(),
          4,
          'four built-in agent profiles are seeded',
        )
        await page.getByRole('button', { name: /New shared agent/i }).click()
        const dialog = page.locator('dialog[open]')
        await dialog.waitFor({ state: 'visible' })
        await dialog.getByLabel(/Name \(Chinese\)/i).fill('契约守卫')
        await dialog.getByLabel(/Name \(English\)/i).fill('Contract Guard')
        await dialog.getByLabel(/Role \(Chinese\)/i).fill('契约审查')
        await dialog.getByLabel(/Role \(English\)/i).fill('Contract reviewer')
        await dialog
          .getByLabel(/System prompt/i)
          .fill('Review API and protobuf contracts. Block breaking changes.')
        const engineField = dialog
          .locator('.new-mission__field', { hasText: /Default engine/i })
          .first()
        await engineField.locator('.picker__trigger').click()
        await page
          .locator('.picker-popover')
          .last()
          .locator('.picker-option', { hasText: /^DSH$/ })
          .first()
          .click()
        await dialog.getByRole('button', { name: /Create shared agent/i }).click()
        await page.locator('dialog[open]').waitFor({ state: 'hidden' })
        await waitToast(page, /created/i)
        const card = page.locator('.agent-card', { hasText: 'Contract Guard' }).first()
        await card.waitFor({ state: 'visible' })
        const agents = ok(await api('GET', '/agents'), 'agents').items
        const created = agents.find((agent) => agent.nameEn === 'Contract Guard')
        assert.ok(created, 'agent profile persisted')
        assert.equal(created.enabled, true)
        state.agentId = created.id
      },
    },
    {
      id: 'bind-thread',
      async fn({ page, api, state, harness }) {
        const seeded = await seedMission({ api, state, harness })
        state.mission = seeded.mission
        assert.ok(state.agentId, 'agent id from the create step')
        await page.reload({ waitUntil: 'networkidle' })
        await nav(page, 'Collab')
        await page
          .locator('.collaboration-aside')
          .getByRole('button', { name: /Thread settings \(advanced\)/i })
          .click()
        const agentField = page
          .locator('.thread-editor__field', { hasText: /Agent binding/i })
          .first()
        await agentField.locator('.picker__trigger').click()
        const popover = page.locator('.picker-popover').last()
        await popover
          .locator('.picker-option', { hasText: 'Contract Guard' })
          .first()
          .click()
        await page.getByRole('button', { name: /Save thread settings/i }).click()
        await page
          .locator('.inline-alert.is-success', { hasText: /Thread settings saved/i })
          .waitFor({ state: 'visible', timeout: 15_000 })
        const snapshot = ok(
          await api('GET', `/missions/${seeded.mission.id}/collaboration`),
          'collaboration',
        )
        assert.ok(
          snapshot.threads.some((thread) => thread.agentId === state.agentId),
          'thread bound to the custom agent',
        )
        const threadCard = page.locator('.thread-card', { hasText: 'Contract Guard' }).first()
        await threadCard.waitFor({ state: 'visible' })
      },
    },
    {
      id: 'dispatch-selector',
      async fn({ page }) {
        await nav(page, 'Overview')
        await page
          .locator('.command-hero__actions')
          .getByRole('button', { name: /^Dispatch run$/i })
          .click()
        const dialog = page.locator('dialog[open]')
        await dialog.waitFor({ state: 'visible' })
        const agentPicker = dialog.locator('.dispatch-agent-field .picker').first()
        await agentPicker.locator('.picker__trigger').click()
        await page
          .locator('.picker-popover')
          .last()
          .locator('.picker-option', { hasText: 'Contract Guard' })
          .first()
          .click()
        const preview = dialog.locator('.dispatch-agent-preview')
        await preview.waitFor({ state: 'visible' })
        assert.match(await preview.innerText(), /Contract Guard/i)
        assert.match(await preview.innerText(), /DSH/i)
        await dialog.getByRole('button', { name: /^Cancel$/i }).click()
        await page.locator('dialog[open]').waitFor({ state: 'hidden' })
      },
    },
    {
      id: 'lifecycle',
      async fn({ page, api, state }) {
        await nav(page, 'Agents')
        const card = () =>
          page.locator('.agent-card', { hasText: /Contract Guard/i }).first()
        await card().getByRole('button', { name: /Edit/i }).click()
        const dialog = page.locator('dialog[open]')
        await dialog.waitFor({ state: 'visible' })
        await dialog.getByLabel(/Name \(English\)/i).fill('Contract Guardian')
        await dialog.getByRole('button', { name: /Save changes/i }).click()
        await page.locator('dialog[open]').waitFor({ state: 'hidden' })
        await page
          .locator('.agent-card', { hasText: 'Contract Guardian' })
          .first()
          .waitFor({ state: 'visible', timeout: 15_000 })

        await card().getByRole('button', { name: /^Disable$/i }).click()
        await card()
          .locator('.agent-card__state', { hasText: /Disabled/i })
          .waitFor({ state: 'visible', timeout: 15_000 })
        const disabled = ok(await api('GET', `/agents/${state.agentId}`), 'agent').agent
        assert.equal(disabled.enabled, false, 'agent disabled through the UI')

        await card().getByRole('button', { name: /^Delete$/i }).click()
        await page.getByRole('button', { name: /Delete profile/i }).click()
        await waitFor(
          async () => !(await page.locator('.agent-card', { hasText: 'Contract Guardian' }).count()),
          'deleted agent card to disappear',
          15_000,
        )
        const missing = await api('GET', `/agents/${state.agentId}`)
        assert.equal(missing.status, 404, 'deleted profile is gone from the API')
      },
    },
  ],
)

// ------------------------------------------------------------------ projects

uiCase(
  'register-project',
  'a repository is validated and registered through the project dialog',
  [
    {
      id: 'dialog',
      async fn({ page, state, api, harness }) {
        state.repo = harness.repo('alpha')
        await page.goto('/', { waitUntil: 'networkidle' })
        await nav(page, 'Projects')
        await page.getByRole('button', { name: /Register repository/i }).first().click()
        const dialog = page.locator('dialog[open]')
        await dialog.waitFor({ state: 'visible' })
        await dialog.getByLabel(/Repository code/i).fill('A')
        await dialog.getByLabel(/Display name/i).fill('Alpha service')
        await dialog.getByLabel(/Local absolute path/i).fill('relative/path')
        await dialog.locator('button[type="submit"]').click()
        const validity = dialog.locator('.new-mission__validity')
        await validity.waitFor({ state: 'visible' })
        assert.match(await validity.innerText(), /uppercase|absolute|display name/i)
        await dialog.getByLabel(/Repository code/i).fill('ALPHA')
        const repoName = state.repo.split(/[\\/]/).pop()
        await dialog.getByRole('button', { name: /Browse/i }).first().click()
        const picker = page.getByRole('dialog', { name: /Choose a repository folder/i })
        await picker.waitFor({ state: 'visible' })
        await picker.getByLabel(/Directory path/i).fill(state.repo)
        await picker.getByLabel(/Directory path/i).press('Enter')
        await picker
          .locator('.directory-picker__selection')
          .filter({ hasText: repoName })
          .waitFor({ state: 'visible' })
        await picker.getByRole('button', { name: /Select this folder/i }).click()
        await picker.waitFor({ state: 'hidden' })
        assert.ok(
          (await dialog.getByLabel(/Local absolute path/i).inputValue())
            .toLowerCase()
            .endsWith(repoName.toLowerCase()),
        )
        await dialog.locator('button[type="submit"]').click()
        await page.locator('dialog[open]').waitFor({ state: 'hidden' })
        await waitToast(page, 'Repository registered')
        const projects = ok(await api('GET', '/projects'), 'projects').items
        state.project = projects.find((item) => item.code === 'ALPHA')
        assert.ok(state.project, 'project persisted')
        assert.equal(state.project.path.toLowerCase(), state.repo.toLowerCase())
      },
    },
    {
      id: 'table',
      async fn({ page, state }) {
        await nav(page, 'Projects')
        const row = page.locator('.project-table tbody tr', { hasText: 'ALPHA' }).first()
        await row.waitFor({ state: 'visible' })
        assert.match(await row.innerText(), /Alpha service/i)
        assert.match(await row.innerText(), /Pi|OpenCode|Dsh/i)
        assert.match(await row.innerText(), new RegExp(state.repo.split(/[\\/]/).pop(), 'i'))
      },
    },
  ],
)

// ------------------------------------------------------------------ missions

uiCase(
  'create-mission',
  'a cross-repository mission is created from the mission dialog with one thread per repo',
  [
    {
      id: 'seed',
      async fn(ctx) {
        ctx.state.web = await seedProject(ctx, 'WEB', 'Web console', 'web')
        ctx.state.service = await seedProject(ctx, 'SVC', 'Order service', 'service')
      },
    },
    {
      id: 'create',
      async fn({ page, state, api }) {
        await page.goto('/', { waitUntil: 'networkidle' })
        await nav(page, 'Missions')
        await page.getByRole('button', { name: /New mission/i }).first().click()
        const dialog = page.locator('dialog[open]')
        await dialog.waitFor({ state: 'visible' })
        const inputs = dialog.locator('input')
        await inputs.nth(0).fill('Guest checkout')
        await inputs.nth(1).fill('Ada')
        await dialog.locator('.new-mission__project', { hasText: 'WEB' }).click()
        await dialog.locator('.new-mission__project', { hasText: 'SVC' }).click()
        await dialog.locator('textarea').fill('Implement and verify guest checkout across both services.')
        await dialog.locator('button[type="submit"]').click()
        await page.locator('dialog[open]').waitFor({ state: 'hidden' })
        await waitToast(page, 'Mission created')
        const missions = ok(await api('GET', '/missions'), 'missions').items
        state.mission = missions.find((item) => item.name === 'Guest checkout')
        assert.ok(state.mission, 'mission persisted')
        assert.equal(state.mission.projectIds.length, 2)
        assert.equal(state.mission.threads.length, 2)
      },
    },
    {
      id: 'dossier',
      async fn({ page, state }) {
        await nav(page, 'Missions')
        const dossier = page.locator('.mission-dossier')
        await dossier.waitFor({ state: 'visible' })
        assert.match(await dossier.innerText(), /Guest checkout/i)
        assert.match(await dossier.innerText(), /Ada/)
        assert.match(await dossier.innerText(), /WEB/)
        assert.match(await dossier.innerText(), /SVC/)
        assert.ok(
          (await page.locator('.mission-project-row').count()) >= 2,
          'mission lists both repositories',
        )
      },
    },
  ],
)

// ------------------------------------------------------------ route health

uiCase(
  'route-health',
  'every primary route renders without a page-level error boundary or browser error',
  [
    {
      id: 'seed',
      async fn(ctx) {
        const seeded = await seedMission(ctx, {
          name: 'Route health',
          brief: 'Render every workspace surface with a live mission present.',
        })
        ctx.state.mission = seeded.mission
      },
    },
    {
      id: 'routes',
      async fn({ page }) {
        await page.goto('/', { waitUntil: 'networkidle' })
        for (const label of [
          'Overview',
          'Agents',
          'Spaces',
          'Missions',
          'Collab',
          'Runs',
          'Artifacts',
          'Approvals',
          'Inbox',
          'Projects',
          'Settings',
        ]) {
          await nav(page, label)
          assert.equal(
            await page.locator('.page-error').count(),
            0,
            `${label} did not render an error boundary`,
          )
        }
      },
    },
  ],
)

// ------------------------------------------------------- multi-repo dispatch

uiCase(
  'multi-repo-dispatch',
  'the dispatch dialog targets every linked repository at once and creates one turn per repository',
  [
    {
      id: 'seed',
      async fn(ctx) {
        const seeded = await seedMission(ctx, {
          name: 'Multi dispatch',
          brief: 'Dispatch a coordination turn to both repositories.',
        })
        ctx.state.mission = seeded.mission
        ctx.state.web = seeded.web
        ctx.state.service = seeded.service
      },
    },
    {
      id: 'dispatch',
      async fn({ page, state, api }) {
        await page.goto('/', { waitUntil: 'networkidle' })
        await nav(page, 'Overview')
        await page
          .locator('.command-hero__actions')
          .getByRole('button', { name: /^Dispatch run$/i })
          .click()
        const dialog = page.locator('dialog[open]')
        await dialog.waitFor({ state: 'visible' })
        assert.ok(
          (await dialog.locator('.new-mission__project').count()) >= 2,
          'dialog lists every mission repository',
        )
        await waitFor(
          async () =>
            (await dialog.locator('.new-mission__project.is-selected').count()) === 2,
          'all linked repositories become selected',
          5_000,
        )
        await dialog.locator('input.input').first().fill('Dual-repo analysis')
        await dialog
          .locator('textarea')
          .fill('MODE:NOOP')
        await dialog
          .getByRole('button', { name: /Dispatch and start|派发并启动/i })
          .click()
        await page
          .locator('dialog.new-mission[open]')
          .waitFor({ state: 'hidden' })
        const deadline = Date.now() + 20_000
        let runs = []
        while (Date.now() < deadline) {
          const list = ok(
            await api('GET', `/runs?missionId=${state.mission.id}&detail=false`),
            'runs',
          )
          runs = list.items
          if (runs.length >= 2) break
          await sleep(200)
        }
        assert.equal(runs.length, 2)
        assert.deepEqual(
          runs.map((run) => run.projectCode).sort(),
          ['SVC', 'WEB'],
        )
        for (const run of runs) {
          await waitRun(api, run.id, ['completed', 'failed', 'canceled'], 20_000)
        }
      },
    },
  ],
)

// -------------------------------------------------------------------- spaces

uiCase(
  'space-analysis',
  'a space task fans out repository analysis, repositories self-declare involvement and interfaces, then implementation starts',
  [
    {
      id: 'seed',
      async fn(ctx) {
        ctx.state.web = await seedProject(ctx, 'WEB', 'Web console', 'web')
        ctx.state.api = await seedProject(ctx, 'API', 'Checkout API', 'api')
        ctx.state.skip = await seedProject(ctx, 'SKIP', 'Reporting', 'skip')
      },
    },
    {
      id: 'create-space',
      async fn({ page, state, api }) {
        await page.goto('/', { waitUntil: 'networkidle' })
        await nav(page, 'Spaces')
        await page.getByRole('button', { name: /New space/i }).first().click()
        const dialog = page.locator('dialog[open]')
        await dialog.waitFor({ state: 'visible' })
        await dialog.locator('input').first().fill('Commerce')
        for (const code of ['WEB', 'API', 'SKIP']) {
          await dialog.locator('.new-mission__project', { hasText: code }).click()
        }
        await dialog.locator('textarea').fill('Web and API collaborate on checkout; reporting is independent.')
        await dialog.locator('button[type="submit"]').click()
        await page.locator('dialog[open]').waitFor({ state: 'hidden' })
        await waitToast(page, 'Space')
        const spaces = ok(await api('GET', '/spaces'), 'spaces').items
        state.space = spaces.find((item) => item.name === 'Commerce')
        assert.ok(state.space, 'space persisted')
        assert.equal(state.space.projectIds.length, 3)
        assert.match(await page.locator('.space-detail').innerText(), /Commerce/)
      },
    },
    {
      id: 'create-task',
      async fn({ page, state, api }) {
        await nav(page, 'Spaces')
        await page.getByRole('button', { name: /New task & analyze/i }).first().click()
        const dialog = page.locator('dialog[open]')
        await dialog.waitFor({ state: 'visible' })
        const inputs = dialog.locator('input')
        await inputs.nth(0).fill('Guest checkout')
        await inputs.nth(1).fill('Ada')
        await dialog.locator('textarea').fill('Add a guest checkout flow across web and API.')
        await dialog.locator('button[type="submit"]').click()
        await page.locator('dialog[open]').waitFor({ state: 'hidden' })
        await waitToast(page, 'Task')
        const missions = ok(await api('GET', '/missions'), 'missions').items
        state.mission = missions.find((item) => item.name === 'Guest checkout')
        assert.ok(state.mission, 'task persisted')
        assert.equal(state.mission.spaceId, state.space.id)

        const deadline = Date.now() + 30_000
        let analysis = state.mission.analysis
        while (Date.now() < deadline) {
          const res = ok(await api('GET', `/missions/${state.mission.id}/analysis`), 'analysis')
          analysis = res.analysis
          if (analysis.state === 'complete' || analysis.state === 'blocked') break
          await sleep(300)
        }
        assert.equal(analysis.state, 'complete', JSON.stringify(analysis))
        const byCode = Object.fromEntries(
          analysis.reports.map((report) => [report.projectCode, report]),
        )
        assert.equal(byCode.WEB.involved, true)
        assert.equal(byCode.API.involved, true)
        assert.equal(byCode.SKIP.involved, false)
        assert.deepEqual(analysis.plan.participants.sort(), ['API', 'WEB'])

        const planDeadline = Date.now() + 30_000
        while (Date.now() < planDeadline) {
          const snapshot = ok(
            await api('GET', `/missions/${state.mission.id}/collaboration`),
            'collaboration',
          )
          if (snapshot.plan?.state === 'aligned') break
          if (snapshot.plan?.state === 'proposed' || snapshot.plan?.state === 'aligning') {
            await api('POST', `/missions/${state.mission.id}/plan/approve`)
          }
          await sleep(200)
        }
        const aligned = ok(
          await api('GET', `/missions/${state.mission.id}/collaboration`),
          'collaboration',
        )
        assert.equal(aligned.plan.state, 'aligned')
        assert.ok(aligned.steps.length >= 2)
      },
    },
    {
      id: 'review-and-implement',
      async fn({ page, state, api }) {
        await page.goto('/', { waitUntil: 'networkidle' })
        await nav(page, 'Collab')
        const panel = page.locator('.analysis-panel')
        await panel.waitFor({ state: 'visible' })
        assert.match(await panel.innerText(), /WEB/)
        assert.match(await panel.innerText(), /API/)
        assert.match(await panel.innerText(), /Not involved|不参与/)
        const cockpit = page.locator('.collaboration-cockpit')
        await cockpit.waitFor({ state: 'visible' })
        assert.match(await cockpit.innerText(), /Collaboration plan|协作计划/i)
        assert.match(await cockpit.innerText(), /Steps|步骤/i)
        assert.ok(
          (await page.locator('.step-group').count()) >= 2,
          'cockpit shows steps for each participant',
        )
        assert.match(await cockpit.innerText(), /Coordinator decisions|协调员决策/i)
        const implement = page
          .getByRole('button', { name: /Start implementation|启动实现/i })
          .first()
        await implement.click()
        const deadline = Date.now() + 20_000
        let runs = []
        while (Date.now() < deadline) {
          const snapshot = ok(
            await api('GET', `/missions/${state.mission.id}/collaboration`),
            'collaboration',
          )
          runs = snapshot.turns.filter((run) => run.turnKind === 'work')
          if (runs.length >= 2) break
          await sleep(200)
        }
        assert.equal(runs.length, 2)
        assert.deepEqual(
          runs.map((run) => run.projectCode).sort(),
          ['API', 'WEB'],
        )
      },
    },
  ],
)

// ------------------------------------------------------------- collaboration

uiCase(
  'collaboration-handoff',
  'an edge and upstream turn are created in the collaboration room, the handoff is accepted and frozen',
  [
    {
      id: 'seed',
      async fn(ctx) {
        const seeded = await seedMission(ctx)
        ctx.state.web = seeded.web
        ctx.state.service = seeded.service
        ctx.state.mission = seeded.mission
        ctx.state.threads = seeded.threads
      },
    },
    {
      id: 'edge',
      async fn({ page, state, api }) {
        await page.goto('/', { waitUntil: 'networkidle' })
        await nav(page, 'Collab')
        await page.locator('.thread-card', { hasText: 'WEB' }).first().waitFor({ state: 'visible' })
        const edgeForm = page.locator('.edge-form')
        await pickOption(page, edgeForm.locator('.picker').nth(0), 'WEB')
        await pickOption(page, edgeForm.locator('.picker').nth(1), 'SVC')
        await edgeForm.getByRole('button', { name: /Add edge/i }).click()
        await waitNotice(page, 'Edge added')
        const snapshot = ok(
          await api('GET', `/missions/${state.mission.id}/collaboration`),
          'snapshot',
        )
        const edge = snapshot.edges.find(
          (item) => item.fromProjectCode === 'WEB' && item.toProjectCode === 'SVC',
        )
        assert.ok(edge, 'edge persisted')
        state.edgeId = edge.id
      },
    },
    {
      id: 'dispatch',
      async fn({ page, state, api }) {
        await page.locator('.thread-card', { hasText: 'WEB' }).first().click()
        const form = page.locator('.dispatch-form')
        const handoff = {
          schemaVersion: 1,
          status: 'completed',
          summary: 'Published the checkout interface',
          handoff: {
            title: 'Checkout API v1',
            kind: 'interface',
            summary: 'POST /orders and POST /payments',
            content: '# Checkout API v1\n\nPOST /orders then POST /payments.',
          },
          messages: [
            { to: '*', type: 'note', body: 'Checkout contract v1 is frozen.' },
            { to: 'SVC', type: 'note', body: 'Downstream consumer should use POST /orders.' },
          ],
        }
        await form.locator('input').fill('Publish checkout contract')
        await form.locator('textarea').fill(`Publish the interface handoff.\n${outbox(handoff)}`)
        await form.getByRole('button', { name: /Dispatch turn/i }).click()
        await waitNotice(page, 'Turn dispatched')
        const snapshot = ok(
          await api('GET', `/missions/${state.mission.id}/collaboration`),
          'snapshot',
        )
        const run = snapshot.turns.find((item) => item.projectCode === 'WEB')
        assert.ok(run, 'turn persisted')
        state.runId = run.id
        const waiting = await waitRun(api, run.id, 'waiting')
        assert.equal(waiting.state, 'waiting')
      },
    },
    {
      id: 'parked',
      async fn({ page, state, api }) {
        await page.locator('.thread-card', { hasText: 'SVC' }).first().click()
        const form = page.locator('.dispatch-form')
        await form.locator('input').fill('Downstream consumer')
        await form.locator('textarea').fill('Wait for the frozen checkout contract. MODE:NO_TESTS')
        await form.getByRole('button', { name: /Dispatch turn/i }).click()
        await waitNotice(page, 'Turn dispatched')
        const parked = await waitFor(async () => {
          const snapshot = ok(
            await api('GET', `/missions/${state.mission.id}/collaboration`),
            'snapshot',
          )
          const turn = snapshot.turns.find((item) => item.projectCode === 'SVC')
          return turn?.turnState === 'pending_dependency' ? turn : null
        }, 'downstream turn parked on the dependency')
        state.downstreamRunId = parked.id
        await page
          .locator('.thread-card', { hasText: 'SVC' })
          .filter({ hasText: /Waiting upstream/i })
          .first()
          .waitFor({ state: 'visible', timeout: 15_000 })
        await page.reload({ waitUntil: 'networkidle' })
        await nav(page, 'Collab')
        await page.locator('.thread-card', { hasText: 'SVC' }).first().waitFor({
          state: 'visible',
        })
        assert.match(
          await page.locator('.thread-card', { hasText: 'SVC' }).first().innerText(),
          /Waiting upstream/i,
        )
        await page.locator('.collaboration-dispatch').waitFor({ state: 'visible' })
      },
    },
    {
      id: 'flow',
      async fn({ page }) {
        const summary = page.locator('[data-testid="relay-summary"]')
        await summary.waitFor({ state: 'visible' })
        assert.ok(
          Number(
            await page
              .locator('[data-testid="relay-summary-messages"] .relay-summary__value')
              .innerText(),
          ) > 0,
          'summary counts the collaboration messages',
        )
        const arrows = page.locator('[data-testid="relay-arrow"]')
        assert.ok((await arrows.count()) > 0, 'sequence diagram renders message arrows')
        assert.ok(
          (await page.locator('[data-testid="relay-exchange-counts"] .relay-pair').count()) > 0,
          'project-pair communication counts are shown',
        )
        await arrows.first().click()
        const detail = page.locator('[data-testid="relay-detail"]')
        await detail.waitFor({ state: 'visible' })
        await detail.press('Escape')
        await detail.waitFor({ state: 'hidden' })
        assert.ok(
          (await page.locator('[data-testid="relay-log-item"]').count()) > 0,
          'compact chronological log is present',
        )
      },
    },
    {
      id: 'accept',
      async fn({ page, state, api }) {
        const turnButton = page
          .locator('.turn-mini-list button', { hasText: 'WEB' })
          .first()
        await turnButton.waitFor({ state: 'visible' })
        await turnButton.click()
        const drawer = page.locator('dialog[open].drawer')
        await drawer.waitFor({ state: 'visible' })
        const handoffEditor = drawer.locator('.drawer-handoff')
        if (await handoffEditor.count()) {
          await handoffEditor.locator('.collapsible__trigger').click()
          await handoffEditor.locator('textarea').fill('# Checkout API v1\n\nEdited by the browser test.')
          await handoffEditor.getByRole('button', { name: /Save handoff/i }).click()
          await drawer.locator('.drawer-handoff .muted', { hasText: /saved/i }).waitFor({ timeout: 10_000 })
        }
        const beforeAccept = ok(await api('GET', `/runs/${state.runId}`), 'run').run
        assert.ok(beforeAccept.handoffArtifactId, 'handoff artifact recorded before acceptance')
        await drawer.getByRole('tab', { name: /Controls/i }).click()
        const accept = drawer.getByRole('button', { name: /Accept evidence/i })
        await accept.waitFor({ state: 'visible' })
        assert.equal(await accept.isDisabled(), false, 'accept evidence is available')
        await accept.click()
        const failureToast = page
          .locator('.toast')
          .filter({ hasText: /failed|rejected|required|error/i })
        await Promise.race([
          waitFor(async () => {
            const run = ok(await api('GET', `/runs/${state.runId}`), 'run').run
            return run.state === 'passed' ? run : null
          }, 'run passed after evidence acceptance'),
          failureToast
            .waitFor({ state: 'visible', timeout: 30_000 })
            .then(async () => {
              throw new Error(`accept evidence rejected: ${await failureToast.innerText()}`)
            }),
        ])
        const snapshot = ok(
          await api('GET', `/missions/${state.mission.id}/collaboration`),
          'snapshot',
        )
        const edge = snapshot.edges.find((item) => item.id === state.edgeId)
        assert.ok(['frozen', 'completed'].includes(edge.state), `edge is ${edge.state}`)
      },
    },
  ],
)

// --------------------------------------------------------------------- inbox

uiCase(
  'inbox-escalation',
  'a manual escalation blocks the thread, appears in the inbox and is answered by the operator',
  [
    {
      id: 'seed',
      async fn(ctx) {
        const seeded = await seedMission(ctx)
        ctx.state.mission = seeded.mission
        ctx.state.threads = seeded.threads
      },
    },
    {
      id: 'escalate',
      async fn({ page, state, api }) {
        await page.goto('/', { waitUntil: 'networkidle' })
        await nav(page, 'Collab')
        await page.locator('.thread-card', { hasText: 'WEB' }).first().click()
        await page
          .locator('.aside-thread-settings .collapsible__trigger')
          .click()
        const editor = page.locator('.thread-editor')
        await editor.getByLabel(/Manual escalation/i).fill('Does the migration need to ship first?')
        await editor.getByRole('button', { name: /Escalate to human/i }).click()
        await waitNotice(page, 'Escalated to the human inbox')
        const badge = page.locator('.topbar-inbox__count')
        await badge.waitFor({ state: 'visible' })
        assert.equal((await badge.innerText()).trim(), '1')
        const inbox = ok(await api('GET', '/inbox?state=pending'), 'inbox').items
        assert.equal(inbox.length, 1)
        state.escalationId = inbox[0].id
        assert.match(inbox[0].body, /migration/i)
      },
    },
    {
      id: 'decide',
      async fn({ page, state, api }) {
        await page.locator('.topbar-inbox').click()
        await page.locator('.breadcrumb-current', { hasText: 'Decision inbox' }).waitFor()
        const card = page.locator('.inbox-card').first()
        await card.waitFor({ state: 'visible' })
        assert.match(await card.innerText(), /migration/i)
        await card.locator('textarea').fill('No. Sequence the migration after this release.')
        await card.getByRole('button', { name: /Submit decision/i }).click()
        await page.locator('.inbox-state', { hasText: /Nothing to decide/i }).waitFor({ timeout: 15_000 })
        await waitFor(async () => {
          const pending = ok(await api('GET', '/inbox?state=pending'), 'inbox').items
          return pending.length === 0
        }, 'pending inbox empty')
        const resolved = ok(await api('GET', '/inbox?state=resolved'), 'inbox').items
        assert.ok(resolved.some((item) => item.id === state.escalationId))
      },
    },
  ],
)

// ----------------------------------------------------------------- approvals

uiCase(
  'approval-decision',
  'a force-unlock approval appears in the approvals workbench and can be approved',
  [
    {
      id: 'seed',
      async fn(ctx) {
        const seeded = await seedMission(ctx)
        ctx.state.web = seeded.web
        ctx.state.mission = seeded.mission
        ctx.state.threads = seeded.threads
        const run = ok(
          await ctx.api('POST', `/missions/${seeded.mission.id}/runs`, {
            projectId: seeded.web.id,
            task: 'Sleeping writer',
            prompt: 'MODE:SLEEP hold the lock',
          }),
          'dispatch',
        ).run
        ctx.state.runId = run.id
        await waitRun(ctx.api, run.id, 'running')
        const unlocked = ok(
          await ctx.api('POST', `/projects/${seeded.web.id}/unlock`, {
            force: true,
            reason: 'Operator rotated the writer.',
          }),
          'force unlock',
        )
        ctx.state.approvalId = unlocked.approvalCreated.id
      },
    },
    {
      id: 'approve',
      async fn({ page, state, api }) {
        await page.goto('/', { waitUntil: 'networkidle' })
        await nav(page, 'Approvals')
        const row = page.locator('.approval-row', { hasText: state.approvalId }).first()
        await row.waitFor({ state: 'visible' })
        await row.click()
        const detail = page.locator('.approval-detail')
        await detail.waitFor({ state: 'visible' })
        assert.match(await detail.innerText(), /lockRelease|lock release|release writer lock/i)
        await detail.getByRole('button', { name: /Approve/i }).click()
        await waitToast(page, 'approved')
        const approvals = ok(await api('GET', '/approvals'), 'approvals').items
        const approval = approvals.find((item) => item.id === state.approvalId)
        assert.equal(approval.state, 'approved')
        const cleanup = await api('POST', `/runs/${state.runId}/cancel`, {})
        assert.ok(cleanup.ok || cleanup.status === 409, 'cleanup cancel')
      },
    },
  ],
)

// ---------------------------------------------------------------------- runs

uiCase(
  'runs-and-drawer',
  'the runs register filters a run, opens the drawer and accepts evidence from the controls tab',
  [
    {
      id: 'seed',
      async fn(ctx) {
        const seeded = await seedMission(ctx)
        ctx.state.mission = seeded.mission
        ctx.state.threads = seeded.threads
        const run = ok(
          await ctx.api('POST', `/missions/${seeded.mission.id}/threads/${seeded.threads.WEB.id}/turns`, {
            task: 'Guest checkout UI',
            prompt: 'MODE:DEFAULT build the checkout screen',
          }),
          'turn',
        ).run
        ctx.state.runId = run.id
        await waitRun(ctx.api, run.id, 'waiting')
      },
    },
    {
      id: 'filter',
      async fn({ page, state }) {
        await page.goto('/', { waitUntil: 'networkidle' })
        await nav(page, 'Runs')
        const row = page.locator('tr', { hasText: state.runId }).first()
        await row.waitFor({ state: 'visible' })
        // Filter pickers: harness, state, mission, then sort.
        await pickOption(page, page.locator('.runs-filter-bar .picker').nth(1), 'Waiting')
        await page.locator('.runs-filter-count').waitFor({ state: 'visible' })
        assert.match(await page.locator('.runs-filter-count').innerText(), /^0?1 \/ /)
        await page.getByRole('searchbox').fill(state.runId)
        await row.waitFor({ state: 'visible' })
      },
    },
    {
      id: 'drawer',
      async fn({ page, state, api }) {
        await page.locator('tr', { hasText: state.runId }).first().click()
        const drawer = page.locator('dialog[open].drawer')
        await drawer.waitFor({ state: 'visible' })
        assert.match(await drawer.innerText(), /Guest checkout UI/)
        for (const tab of [/Steps/i, /Results/i, /Code diff/i, /Artifacts/i, /Activity/i]) {
          await drawer.getByRole('tab', { name: tab }).click()
        }
        const activity = drawer.getByRole('tab', { name: /Activity/i })
        await activity.click()
        await drawer.getByRole('button', { name: /Raw PTY logs|Raw logs/i }).click()
        await drawer.locator('.drawer-raw-logs').waitFor({ state: 'visible', timeout: 15_000 })
        assert.ok((await drawer.locator('.drawer-raw-logs li').count()) > 0, 'raw logs rendered')
        await drawer.getByRole('tab', { name: /Controls/i }).click()
        const accept = drawer.getByRole('button', { name: /Accept evidence/i })
        assert.equal(await accept.isDisabled(), false, 'accept evidence enabled')
        await accept.click()
        await waitFor(async () => {
          const run = ok(await api('GET', `/runs/${state.runId}`), 'run').run
          return run.state === 'passed'
        }, 'run passes after acceptance')
      },
    },
  ],
)

// -------------------------------------------------------------------- settings

uiCase(
  'settings-persistence',
  'config edits survive a reload, harness probing works and reset restores defaults',
  [
    {
      id: 'edit',
      async fn({ page, api }) {
        await page.goto('/', { waitUntil: 'networkidle' })
        await nav(page, 'Settings')
        const dshSwitch = page.getByRole('switch', { name: /DSH/i }).first()
        await dshSwitch.click()
        const piPanel = page
          .locator('.harness-panel')
          .filter({ has: page.locator('.harness-name-row .harness-tag', { hasText: /^PI$/ }) })
          .first()
        const piMax = piPanel.locator('.number-stepper__input').first()
        await piMax.fill('3')
        await piMax.press('Enter')
        await page.locator('.settings-save-button').click()
        await page.locator('.settings-save-state', { hasText: /Saved and applied/i }).waitFor()
        const config = ok(await api('GET', '/config'), 'config').config
        assert.equal(config.harnesses.find((item) => item.harness === 'DSH').enabled, false)
        assert.equal(config.harnesses.find((item) => item.harness === 'PI').maxConcurrency, 3)
      },
    },
    {
      id: 'reload',
      async fn({ page, api }) {
        await page.reload({ waitUntil: 'networkidle' })
        await nav(page, 'Settings')
        const dshSwitch = page.getByRole('switch', { name: /DSH/i }).first()
        assert.equal(await dshSwitch.getAttribute('aria-checked'), 'false')
        const config = ok(await api('GET', '/config'), 'config').config
        assert.equal(config.harnesses.find((item) => item.harness === 'DSH').enabled, false)
      },
    },
    {
      id: 'probe-reset',
      async fn({ page, api }) {
        await page.getByRole('button', { name: /Probe all/i }).click()
        await waitToast(page, /probe/i)
        await page.locator('.settings-savebar-actions button').first().click()
        await waitToast(page, /default/i)
        const config = ok(await api('GET', '/config'), 'config').config
        assert.equal(config.harnesses.find((item) => item.harness === 'DSH').enabled, true)
        assert.equal(config.harnesses.find((item) => item.harness === 'PI').maxConcurrency, 1)
      },
    },
  ],
)

// ----------------------------------------------------------------- desktop

uiCase(
  'desktop-shell',
  'the de-webified shell uses in-app pickers, confirmations and a desktop context menu',
  [
    {
      id: 'seed',
      async fn(ctx) {
        const seeded = await seedMission(ctx)
        ctx.state.mission = seeded.mission
        ctx.state.threads = seeded.threads
        const edge = ok(
          await ctx.api('POST', `/missions/${seeded.mission.id}/edges`, {
            fromThreadId: seeded.threads.WEB.id,
            toThreadId: seeded.threads.SVC.id,
          }),
          'seed edge',
        ).edge
        ctx.state.edgeId = edge.id
      },
    },
    {
      id: 'pickers',
      async fn({ page }) {
        await page.goto('/', { waitUntil: 'networkidle' })
        await page.locator('.desktop-titlebar').waitFor({ state: 'visible' })
        await page.locator('.desktop-titlebar__preview', { hasText: /Browser preview/i }).waitFor()
        assert.equal(await page.locator('select').count(), 0, 'no native selects on shell pages')
        assert.equal(await page.locator('details').count(), 0, 'no native details on shell pages')
        assert.equal(await page.locator('.primary-nav .nav-link').count(), 3)
        assert.equal(await page.locator('.page-tabs [data-route]').count(), 7)
        const nextStep = page
          .locator('.command-focus, .overview-next-action, .overview-start-guide')
          .first()
        await nextStep.waitFor({ state: 'visible' })
        assert.ok(
          await nextStep.evaluate(
            (element) =>
              element.tagName === 'BUTTON' || Boolean(element.querySelector('button')),
          ),
        )

        await nav(page, 'Runs')
        const statePicker = page.locator('.runs-filter-bar .picker').nth(1)
        await statePicker.locator('.picker__trigger').click()
        const popover = page.locator('.picker-popover').last()
        await popover.waitFor({ state: 'visible' })
        assert.ok((await popover.locator('.picker-option').count()) >= 10)
        await page.keyboard.press('Escape')
        await popover.waitFor({ state: 'hidden' })

        await pickOption(page, statePicker, 'Running')
        assert.equal(
          (await statePicker.locator('.picker__value').innerText()).trim(),
          'Running',
          'picker shows the chosen filter',
        )

        const search = page.locator('.runs-filter--search input')
        await search.click({ button: 'right' })
        const menu = page.locator('.app-context-menu')
        await menu.waitFor({ state: 'visible' })
        assert.equal(await menu.getAttribute('role'), 'menu')
        assert.ok(await menu.getByRole('menuitem', { name: /Paste/i }).count())
        await page.keyboard.press('Escape')
        await menu.waitFor({ state: 'hidden' })
      },
    },
    {
      id: 'confirmation',
      async fn({ page, api, state }) {
        await nav(page, 'Collab')
        const row = page.locator('.edge-list li', { hasText: /WEB.*SVC/ }).first()
        await row.waitFor({ state: 'visible', timeout: 15_000 })
        await row.getByRole('button', { name: /Delete edge/i }).click()
        const dialog = page.locator('.app-confirm')
        await dialog.waitFor({ state: 'visible' })
        assert.equal(await dialog.getAttribute('role'), 'alertdialog')
        await dialog.getByRole('button', { name: /Keep edge/i }).click()
        await dialog.waitFor({ state: 'hidden' })
        let snapshot = ok(
          await api('GET', `/missions/${state.mission.id}/collaboration`),
          'snapshot',
        )
        assert.ok(snapshot.edges.some((edge) => edge.id === state.edgeId), 'cancel keeps the edge')

        await row.getByRole('button', { name: /Delete edge/i }).click()
        await dialog.waitFor({ state: 'visible' })
        await dialog.getByRole('button', { name: /Delete edge/i }).click()
        await waitNotice(page, 'Edge deleted')
        snapshot = ok(
          await api('GET', `/missions/${state.mission.id}/collaboration`),
          'snapshot',
        )
        assert.ok(!snapshot.edges.some((edge) => edge.id === state.edgeId), 'confirm deletes the edge')
      },
    },
    {
      id: 'settings-tabs',
      async fn({ page }) {
        await nav(page, 'Settings')
        assert.equal(await page.locator('select').count(), 0, 'settings has no native selects')
        assert.equal(await page.locator('datalist').count(), 0, 'settings has no native datalists')
        assert.equal(
          await page.locator('.engine-config .picker').count(),
          9,
          'provider, model and reasoning use the shared Picker in every engine panel',
        )
        assert.equal(await page.locator('details').count(), 0, 'settings has no native details')
        assert.equal(
          await page.locator('input[type="number"]').count(),
          0,
          'numeric config uses the stepper',
        )
        assert.ok(await page.locator('.number-stepper').count(), 'stepper rendered')
        await page.locator('#settings-harnesses').waitFor({ state: 'visible' })
        await page
          .locator('.settings-index-link', { hasText: /Project routing/i })
          .click()
        await page.locator('#settings-routing').waitFor({ state: 'visible' })
        await page.locator('#settings-harnesses').waitFor({ state: 'hidden' })
      },
    },
  ],
)

// ------------------------------------------------------------------------ auth

uiCase(
  'auth-token',
  'the console sends the stored bearer token and surfaces an unauthorized backend',
  [
    {
      id: 'authorized',
      async fn({ page, state }) {
        await page.goto('/', { waitUntil: 'networkidle' })
        await page.locator('.app-shell').waitFor({ state: 'visible' })
        assert.equal(await page.locator('.control-banner--error').count(), 0)
        state.loaded = true
      },
    },
    {
      id: 'rejects-missing-token',
      async fn({ page }) {
        await page.evaluate(() => window.localStorage.removeItem('relay.token'))
        await page.reload({ waitUntil: 'networkidle' })
        const alert = page.locator('.control-banner--error')
        await alert.waitFor({ state: 'visible', timeout: 15_000 })
        assert.match(await alert.innerText(), /bearer token|unauthorized/i)
      },
    },
    {
      id: 'recovers',
      async fn({ page, state }) {
        await page.evaluate((token) => window.localStorage.setItem('relay.token', token), state.token)
        await page.reload({ waitUntil: 'networkidle' })
        await page.locator('.app-shell').waitFor({ state: 'visible' })
        assert.equal(await page.locator('.control-banner--error').count(), 0)
      },
    },
  ],
  { authToken: 'relay-ui-test-token' },
)

cases.push(todoPomodoroCase)

