// Real-browser verification for local Git worktrees (GitWorkbench card +
// TerminalWorkbench worktree selection). Runs against the built backend server
// and frontend dist with a temporary real Git repository.
//
// Usage (from repo root):
//   npm run build && node tests/e2e/studio-worktrees.mjs
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  isolatedEnv,
  launchBrowser,
  makeRepo,
  startRelay,
  stopRelay,
  waitFor,
} from '../ui/lib/harness.mjs'

const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'relay-studio-worktrees-e2e-')))
const env = isolatedEnv(root)

function git(repo, args) {
  return execFileSync('git', args, {
    cwd: repo,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  }).trim()
}

function gitStatus(repo, args) {
  try {
    execFileSync('git', args, {
      cwd: repo,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    return 0
  } catch (error) {
    return error?.status ?? 1
  }
}

let browser
let server
try {
  server = await startRelay({ root, fakeHarnesses: true })
  async function api(method, path, body) {
    const response = await fetch(`${server.apiUrl}${path}`, {
      method,
      headers: {
        accept: 'application/json',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(method === 'POST' || method === 'DELETE'
          ? { 'idempotency-key': `e2e-${Math.random().toString(36).slice(2, 12)}` }
          : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    const payload = await response.json()
    if (!response.ok || payload.ok !== true) {
      throw new Error(`${method} ${path} failed: ${response.status} ${JSON.stringify(payload).slice(0, 500)}`)
    }
    return payload.data
  }
  const repo = makeRepo(root, 'worktrees-ui')
  const project = (
    await api('POST', '/projects', {
      code: 'WTR',
      name: 'Worktrees UI',
      path: repo,
      allowedHarnesses: ['PI'],
    })
  ).project
  const project2 = (
    await api('POST', '/projects', {
      code: 'WTR2',
      name: 'Worktrees UI Other',
      path: makeRepo(root, 'worktrees-ui-other'),
      allowedHarnesses: ['PI'],
    })
  ).project

  async function newConversation(projectIds) {
    const created = await api('POST', '/studio/conversations', {})
    const conversation = created.conversation
    const attached = await api(
      'POST',
      `/studio/conversations/${conversation.id}/projects`,
      {
        expectedConversationRevision: conversation.revision,
        projectIds,
        purpose: 'E2E local worktree verification',
      },
    )
    return attached.conversation
  }

  const conversation = await newConversation([project.id, project2.id])

  browser = await launchBrowser(false)
  const context = await browser.newContext({
    baseURL: server.baseUrl,
    viewport: { width: 1400, height: 900 },
    reducedMotion: 'reduce',
  })
  await context.addInitScript(() => {
    window.__copiedText = ''
    try {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async (text) => {
            window.__copiedText = String(text)
          },
          readText: async () => window.__copiedText,
        },
      })
    } catch {
      // ignore clipboard override failures
    }
  })
  const page = await context.newPage()
  page.setDefaultTimeout(25_000)
  const pageErrors = []
  page.on('pageerror', (error) => pageErrors.push(String(error)))

  async function openGitTab() {
    await page.locator('#bar').waitFor({ state: 'visible' })
    const bench = page.locator('#hBench')
    if (!(await bench.isVisible().catch(() => false))) {
      const toggle = page
        .locator('#bar [data-action="bench"], #bar button[aria-controls="hBench"]')
        .first()
      if ((await toggle.count()) && (await toggle.isVisible().catch(() => false))) {
        await toggle.click()
      } else {
        await page.locator('#benchRail [data-rail-tab="diff"]').first().click()
      }
    }
    await bench.waitFor({ state: 'visible' })
    await page.locator('#hBench [data-bench-tab="git"]').click()
    await page.locator('section[aria-label="本地工作树"]').waitFor({ state: 'visible' })
  }

  await page.goto(`/#/conversations/${conversation.id}`, { waitUntil: 'domcontentloaded' })
  await page.locator('#doc').waitFor({ state: 'visible' })
  await openGitTab()

  const worktreeCard = page.locator('section[aria-label="本地工作树"]')
  await waitFor(
    async () =>
      (await worktreeCard.locator('.mt-wt-row').count()) >= 1 &&
      (await worktreeCard.innerText()).includes('主工作树'),
    'initial main worktree row',
  )
  const mainRow = worktreeCard.locator('.mt-wt-row[data-main="true"]').first()
  const mainText = await mainRow.innerText()
  assert.ok(mainText.includes('main'), mainText)
  assert.ok(mainText.includes(repo), mainText)
  assert.ok(mainText.includes('干净'), mainText)

  // Create linked worktree through the UI form.
  await worktreeCard.getByLabel('工作树新分支名称').fill('feature/ui-wt')
  await worktreeCard.getByLabel('工作树基准 base').fill('main')
  await worktreeCard.getByLabel('工作树名称').fill('ui-wt')
  await worktreeCard.getByRole('button', { name: '创建本地工作树' }).click()
  const linkedRow = worktreeCard
    .locator('.mt-wt-row')
    .filter({ hasText: 'feature/ui-wt' })
    .first()
  await linkedRow.waitFor({ state: 'visible' })
  const linkedText = await linkedRow.innerText()
  assert.ok(linkedText.includes('受控'), linkedText)
  assert.ok(linkedText.includes('干净'), linkedText)
  assert.ok(!(await linkedRow.getAttribute('data-main')), 'linked row must not be main')

  // Verify the real git worktree and checkout branch.
  const porcelain = git(repo, ['worktree', 'list', '--porcelain'])
  assert.ok(porcelain.replace(/\\/g, '/').includes('feature/ui-wt'))
  const linkedPath = porcelain
    .split(/\r?\n/)
    .find((line) => line.startsWith('worktree ') && line.includes('ui-wt'))
    ?.slice('worktree '.length)
  assert.ok(linkedPath, porcelain)
  const linkedReal = realpathSync.native(linkedPath)
  assert.equal(git(linkedReal, ['symbolic-ref', '--short', 'HEAD']), 'feature/ui-wt')
  assert.ok(linkedPath.replace(/\\/g, '/').startsWith(server.worktrees.replace(/\\/g, '/')))

  // Copy path action.
  await linkedRow.getByRole('button', { name: '复制路径' }).click()
  await waitFor(async () => (await page.evaluate(() => window.__copiedText)) === linkedReal, 'copied path')
  assert.equal(await page.evaluate(() => window.__copiedText), linkedReal)

  // Dirty worktree: refresh, then delete requires confirmation + explicit force.
  writeFileSync(join(linkedReal, 'dirty-ui.txt'), 'uncommitted\n', 'utf8')
  await page.locator('button[aria-label="刷新 Git 状态"]').click()
  await waitFor(
    async () => (await linkedRow.innerText()).includes('有未提交'),
    'dirty status in worktree card',
  )
  await linkedRow.locator('.mt-mini--danger').click()
  const confirm = linkedRow.locator('.mt-confirm')
  await confirm.waitFor({ state: 'visible' })
  assert.ok((await confirm.innerText()).includes('永久丢弃'), await confirm.innerText())
  await confirm.getByRole('button', { name: '确认删除' }).click()
  const actionError = page.locator('.mt-action-error')
  await actionError.waitFor({ state: 'visible' })
  const errorText = await actionError.innerText()
  assert.match(errorText, /未提交|force|强制/)
  assert.ok(existsSync(linkedReal), 'dirty worktree must remain after refused delete')
  await page.locator('button[aria-label="刷新 Git 状态"]').click()
  await linkedRow.waitFor({ state: 'visible' })

  // Explicit force delete succeeds and keeps the branch.
  await linkedRow.locator('.mt-mini--danger').click()
  const confirmForce = linkedRow.locator('.mt-confirm')
  await confirmForce.waitFor({ state: 'visible' })
  await confirmForce.locator('input[type="checkbox"]').check()
  await confirmForce.getByRole('button', { name: '确认删除' }).click()
  await waitFor(
    async () =>
      (await worktreeCard.locator('.mt-wt-row').filter({ hasText: 'feature/ui-wt' }).count()) === 0,
    'dirty worktree removed from list',
    20_000,
  )
  assert.equal(existsSync(linkedReal), false)
  assert.equal(
    gitStatus(repo, ['show-ref', '--verify', '--quiet', 'refs/heads/feature/ui-wt']),
    0,
    'branch must be retained after worktree delete',
  )

  // Creating a worktree with the retained branch surfaces the real backend error.
  await worktreeCard.getByLabel('工作树新分支名称').fill('feature/ui-wt')
  await worktreeCard.getByLabel('工作树名称').fill('ui-wt-dup')
  await worktreeCard.getByRole('button', { name: '创建本地工作树' }).click()
  await actionError.waitFor({ state: 'visible' })
  const duplicateError = await actionError.innerText()
  assert.match(duplicateError, /已存在/)

  // Create another linked worktree and open it in the terminal from GitWorkbench.
  await worktreeCard.getByLabel('工作树新分支名称').fill('feature/term-wt')
  await worktreeCard.getByLabel('工作树基准 base').fill('main')
  await worktreeCard.getByLabel('工作树名称').fill('term-wt')
  await worktreeCard.getByRole('button', { name: '创建本地工作树' }).click()
  const termRow = worktreeCard
    .locator('.mt-wt-row')
    .filter({ hasText: 'feature/term-wt' })
    .first()
  await termRow.waitFor({ state: 'visible' })
  const termPorcelain = git(repo, ['worktree', 'list', '--porcelain'])
  const termPathRaw = termPorcelain
    .split(/\r?\n/)
    .find((line) => line.startsWith('worktree ') && line.includes('term-wt'))
    ?.slice('worktree '.length)
  assert.ok(termPathRaw)
  const termPath = realpathSync.native(termPathRaw)
  await termRow.getByRole('button', { name: '打开终端' }).click()

  const tw = page.locator('.mt.tw[aria-label="终端工作台"]')
  await tw.waitFor({ state: 'visible' })
  const worktreeSelect = tw.getByLabel('终端工作树')
  await waitFor(async () => (await worktreeSelect.inputValue()).startsWith('wt-'), 'terminal worktree handoff')
  const selectedWorktreeId = await worktreeSelect.inputValue()
  const terminalContext = tw.locator('.tw-context')
  await waitFor(
    async () => (await terminalContext.innerText()).includes('feature/term-wt'),
    'terminal header branch',
  )
  const contextText = await terminalContext.innerText()
  assert.ok(contextText.includes('feature/term-wt'), contextText)
  assert.ok(contextText.includes('term-wt'), contextText)

  // Start real terminal and inspect the created snapshot + shell branch.
  const createResponse = page.waitForResponse(
    (response) =>
      response.url().includes(`/studio/conversations/${conversation.id}/terminals`) &&
      response.request().method() === 'POST',
  )
  await tw.getByRole('button', { name: '启动终端' }).click()
  const createPayload = await (await createResponse).json()
  assert.equal(createPayload.ok, true, JSON.stringify(createPayload))
  const terminal = createPayload.data
  assert.equal(terminal.worktreeId, selectedWorktreeId)
  assert.equal(terminal.cwd, termPath)

  const statusline = tw.locator('.tw-statusline')
  await statusline.waitFor({ state: 'visible' })
  const statusText = await statusline.innerText()
  assert.ok(statusText.includes('feature/term-wt'), statusText)
  assert.ok(statusText.includes('工作树'), statusText)

  await tw.locator('.tw-xterm-host').click()
  await page.keyboard.type('git rev-parse --abbrev-ref HEAD')
  await page.keyboard.press('Enter')
  await waitFor(async () => {
    const reply = await api(
      'GET',
      `/studio/conversations/${conversation.id}/terminals/${terminal.terminalId}?after=0`,
    )
    return String(reply.output ?? '').includes('feature/term-wt')
  }, 'real terminal branch output', 20_000)

  // Close terminal, then switch the terminal project selection: worktree resets to main.
  await tw.getByRole('button', { name: '关闭终端', exact: true }).click()
  await waitFor(async () => !(await tw.locator('.tw-statusline').isVisible().catch(() => false)), 'terminal closed')
  const projectSelect = tw.getByLabel('终端绑定项目')
  assert.ok(
    (await projectSelect.locator('option').first().innerText()).includes('本机主目录'),
    'terminal project selector defaults to the local home option',
  )

  // Local home terminal: no project binding is sent and the real shell starts in
  // the user's home directory.
  await projectSelect.selectOption('')
  await waitFor(async () => await worktreeSelect.isDisabled(), 'worktree disabled without project')
  await waitFor(async () => (await tw.locator('.tw-context').innerText()).includes('本机主目录'), 'local context label')
  const localCreateResponse = page.waitForResponse(
    (response) =>
      response.url().includes(`/studio/conversations/${conversation.id}/terminals`) &&
      response.request().method() === 'POST',
  )
  await tw.getByRole('button', { name: '启动终端' }).click()
  const localCreatePayload = await (await localCreateResponse).json()
  assert.equal(localCreatePayload.ok, true, JSON.stringify(localCreatePayload))
  assert.equal(localCreatePayload.data.projectId, null)
  assert.equal(localCreatePayload.data.scope.projectId, undefined)
  assert.equal(localCreatePayload.data.cwd, realpathSync.native(join(root, 'home')))
  await waitFor(
    async () => (await statusline.innerText()).includes('本机（不绑定项目）'),
    'local terminal statusline',
  )
  await tw.getByRole('button', { name: '关闭终端', exact: true }).click()
  await waitFor(async () => !(await tw.locator('.tw-statusline').isVisible().catch(() => false)), 'local terminal closed')

  // Switching to a member project restores project/worktree binding and resets
  // the worktree selection back to the main workspace.
  await projectSelect.selectOption(project2.id)
  await waitFor(async () => (await worktreeSelect.inputValue()) === '', 'worktree selection reset on project switch')
  assert.equal(await worktreeSelect.inputValue(), '')
  assert.ok((await worktreeSelect.locator('option').first().innerText()).includes('主工作区'))

  // Narrow 390px + reduced-motion: card remains visible and usable.
  const narrow = await browser.newContext({
    baseURL: server.baseUrl,
    viewport: { width: 390, height: 844 },
    reducedMotion: 'reduce',
  })
  const narrowPage = await narrow.newPage()
  narrowPage.setDefaultTimeout(25_000)
  const narrowErrors = []
  narrowPage.on('pageerror', (error) => narrowErrors.push(String(error)))
  await narrowPage.goto(`/#/conversations/${conversation.id}`, { waitUntil: 'domcontentloaded' })
  await narrowPage.locator('#doc').waitFor({ state: 'visible' })
  const narrowBench = narrowPage.locator('#hBench')
  if (!(await narrowBench.isVisible().catch(() => false))) {
    const toggle = narrowPage
      .locator('#bar [data-action="bench"], #bar button[aria-controls="hBench"]')
      .first()
    if ((await toggle.count()) && (await toggle.isVisible().catch(() => false))) {
      await toggle.click()
    } else {
      await narrowPage.locator('#benchRail [data-rail-tab="diff"]').first().click()
    }
  }
  await narrowBench.waitFor({ state: 'visible' })
  await narrowPage.locator('#hBench [data-bench-tab="git"]').click()
  const narrowCard = narrowPage.locator('section[aria-label="本地工作树"]')
  await narrowCard.waitFor({ state: 'visible' })
  await waitFor(async () => (await narrowCard.innerText()).includes('feature/term-wt'), 'narrow worktree row')
  assert.deepEqual(narrowErrors, [], 'narrow view must not throw page errors')
  await narrow.close()

  assert.deepEqual(pageErrors, [], 'no unexpected browser errors')
  console.log('studio-worktrees e2e passed')
} finally {
  await browser?.close().catch(() => undefined)
  if (server) await stopRelay(server.child)
  if (dirnameSafe(root)) rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 })
}

function dirnameSafe(value) {
  return typeof value === 'string' && value.startsWith(tmpdir())
}
