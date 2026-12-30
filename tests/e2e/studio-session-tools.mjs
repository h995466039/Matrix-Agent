// End-to-end browser verification for per-conversation permissions and AI tool
// calls: real backend + real gateway/bridge + real browser + deterministic fake
// OpenCode CLI that drives real studio_* tools through MATRIX_STUDIO_TOOL_ENDPOINT.
// Run after `npm run build`: node tests/e2e/studio-session-tools.mjs
import assert from 'node:assert/strict'
import { spawn, spawnSync, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { createServer } from 'node:net'
import { fileURLToPath } from 'node:url'
import { launchBrowser, repoRoot, isolatedEnv, makeRoot } from '../ui/lib/harness.mjs'

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url))
const FAKE_SCRIPT = path.join(THIS_DIR, '..', 'harness', 'studio-tool-fake-opencode.mjs')
const isWindows = process.platform === 'win32'
const WAVE_SELECTOR = '.conv-perm-chip'

function git(repo, ...args) {
  execFileSync('git', args, { cwd: repo, stdio: 'pipe' })
}

function makeRepo(root, name) {
  const repo = path.join(root, 'repos', name)
  fs.mkdirSync(repo, { recursive: true })
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'config', 'user.name', 'Relay Test')
  git(repo, 'config', 'user.email', 'relay-test@example.test')
  fs.writeFileSync(path.join(repo, 'README.md'), `# ${name}\n`)
  git(repo, 'add', '.')
  git(repo, 'commit', '-q', '-m', 'initial')
  return fs.realpathSync.native(repo)
}

function createFakeOpencodeWrapper(binDir) {
  fs.mkdirSync(binDir, { recursive: true })
  const wrapper = path.join(binDir, isWindows ? 'opencode.cmd' : 'opencode')
  const contents = isWindows
    ? `@echo off\r\n"${process.execPath}" "${FAKE_SCRIPT}" %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "${FAKE_SCRIPT}" "$@"\n`
  fs.writeFileSync(wrapper, contents, { mode: 0o755 })
  return wrapper
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

async function startTempBackend({ root, binDir }) {
  const dataDir = path.join(root, 'data')
  const worktrees = path.join(dataDir, 'worktrees')
  fs.mkdirSync(worktrees, { recursive: true })
  const port = await freePort()
  const logs = path.join(root, 'backend.log')
  fs.writeFileSync(logs, '')
  const isolated = isolatedEnv(root)
  const pathKey = Object.keys(isolated).find((key) => /^PATH$/i.test(key)) ?? 'PATH'
  const env = {
    ...isolated,
    [pathKey]: `${binDir}${path.delimiter}${isolated[pathKey] ?? process.env.PATH ?? ''}`,
    RELAY_HOST: '127.0.0.1',
    RELAY_PORT: String(port),
    RELAY_DATA_DIR: dataDir,
    RELAY_WORKTREES_ROOT: worktrees,
    RELAY_ALLOWED_WORKTREE_ROOTS: worktrees,
    RELAY_WEB_DIR: path.join(repoRoot, 'frontend', 'dist'),
    RELAY_PROBE_ON_START: 'false',
    RELAY_PROBE_INTERVAL_SEC: '0',
    RELAY_COORDINATOR: 'off',
    // Deterministic fake OpenCode CLI path: keep the built-in Magpie HTTP
    // model out of this catalog so the legacy CLI target exercises the CLI.
    RELAY_STUDIO_DEMO_CATALOG: '1',
    E2E_FAKE_OPENCODE_TRACE: tracePath,
  }
  const child = spawn(process.execPath, [path.join(repoRoot, 'backend', 'dist', 'server.js')], {
    cwd: repoRoot,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.on('data', (chunk) => fs.appendFileSync(logs, chunk))
  child.stderr.on('data', (chunk) => fs.appendFileSync(logs, chunk))
  const baseUrl = `http://127.0.0.1:${port}`
  const api = async (method, apiPath, body, extraHeaders = {}) => {
    const response = await fetch(`${baseUrl}/api/v1${apiPath}`, {
      method,
      headers: {
        accept: 'application/json',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...extraHeaders,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    const text = await response.text()
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      parsed = text
    }
    return { status: response.status, body: parsed, data: parsed?.ok ? parsed.data : undefined }
  }
  try {
    for (let attempt = 0; attempt < 120; attempt += 1) {
      if (child.exitCode !== null) throw new Error(`backend exited early: ${fs.readFileSync(logs, 'utf8')}`)
      try {
        const health = await api('GET', '/health')
        if (health.status === 200) break
      } catch {
        // still booting
      }
      await new Promise((resolve) => setTimeout(resolve, 150))
    }
    return { child, baseUrl, api, logs, dataDir }
  } catch (error) {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
    throw error
  }
}

function stopBackend(child) {
  if (!child?.pid) return
  if (isWindows) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
  else {
    try {
      process.kill(-child.pid, 'SIGTERM')
    } catch {
      child.kill('SIGTERM')
    }
  }
}

function ok(reply, what) {
  assert.ok(reply.status < 400 && reply.body?.ok, `${what}: ${reply.status} ${JSON.stringify(reply.body)?.slice(0, 800)}`)
  return reply.data
}

function planLine(steps) {
  return `E2E_PLAN:${JSON.stringify(steps)}`
}

async function sendPrompt(page, text) {
  const input = page.locator('#message')
  await input.waitFor({ state: 'visible' })
  await input.fill(text)
  const send = page.locator('.sendbar button.send, .conv-sendbar button.send').last()
  await send.waitFor({ state: 'visible' })
  await send.click()
}

async function waitReplyContains(page, text, timeout = 45_000) {
  await page.waitForFunction(
    (needle) => {
      const replies = Array.from(document.querySelectorAll('.conv-reply .conv-answer-body'))
      const last = replies[replies.length - 1]
      return Boolean(last && (last.textContent ?? '').includes(needle))
    },
    text,
    { timeout },
  )
}

async function waitGenerationIdle(api, cid, timeout = 30_000) {
  const deadline = Date.now() + timeout
  let last = null
  while (Date.now() < deadline) {
    const projection = ok(await api('GET', `/conversations/${cid}`), 'projection while idle')
    last = projection.studio
    if (!projection.studio.activeGeneration) return projection
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
  throw new Error(`generation did not become idle: ${JSON.stringify(last)}`)
}

async function choosePermission(page, mode) {
  await page.locator('.conv-perm-chip').click()
  const option = page.locator(`.conv-pop--permission .conv-pop-item[data-permission-mode="${mode}"]`)
  await option.waitFor({ state: 'visible' })
  await option.click()
  await page.waitForFunction(
    (expected) => document.querySelector('.conv-perm-chip')?.getAttribute('data-permission-mode') === expected,
    mode,
    { timeout: 20_000 },
  )
}

async function setTheme(page, theme) {
  await page.evaluate((value) => {
    window.localStorage.setItem('matrix.studio.themeChoice', value)
  }, theme)
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.locator('#doc').waitFor({ state: 'visible' })
  await page.waitForFunction((expected) => document.documentElement.dataset.theme === expected, theme)
}

const root = makeRoot('relay-ui')
const binDir = path.join(root, 'bin')
const fakeWrapper = createFakeOpencodeWrapper(binDir)
const tracePath = path.join(root, 'fake-opencode-trace.jsonl')
process.env.E2E_FAKE_OPENCODE_TRACE = tracePath

const repoMain = makeRepo(root, 'main-repo')
const repoNew = makeRepo(root, 'new-repo')
const backend = await startTempBackend({ root, binDir })
let browser
let page
const pageErrors = []
const shotsDir = path.join(root, 'shots')
fs.mkdirSync(shotsDir, { recursive: true })

try {
  // Make sure the OpenCode CLI gate sees the deterministic wrapper.
  const health = await backend.api('GET', '/health')
  ok(health, 'health')
  const project = ok(
    await backend.api('POST', '/projects', { code: 'MAIN', name: 'Main Repo', path: repoMain }),
    'register main project',
  ).project
  assert.ok(project?.id)
  const conversation = ok(
    await backend.api('POST', '/studio/conversations', {
      title: 'E2E 权限与工具',
      projectIds: [project.id],
    }, { 'idempotency-key': `create-${Date.now()}` }),
    'create conversation',
  ).conversation
  const cid = conversation.id
  assert.ok(cid)
  const projection0 = ok(await backend.api('GET', `/conversations/${cid}`), 'projection')
  assert.equal(projection0.studio.sessionPermission.mode, 'ask')
  assert.equal(projection0.studio.sessionPermission.activeMode, null)
  // Ensure the catalog knows the fake opencode CLI exists (it is first in PATH).
  const targets = ok(await backend.api('GET', `/studio/targets?conversationId=${cid}&limit=100`), 'targets')
  assert.ok(targets.items.some((item) => item.id === 'mdl-opencode-go-deepseek-v41-flash'), 'OpenCode Go target must be visible with fake CLI in PATH')

  browser = await launchBrowser(false)
  page = await browser.newPage({ viewport: { width: 1440, height: 960 } })
  page.setDefaultTimeout(30_000)
  page.on('pageerror', (error) => pageErrors.push(String(error)))
  await page.goto(`${backend.baseUrl}/#/conversations/${cid}`, { waitUntil: 'domcontentloaded' })
  await page.locator('#doc').waitFor({ state: 'visible' })
  await page.locator(WAVE_SELECTOR).waitFor({ state: 'visible' })
  assert.equal(await page.locator('.conv-perm-chip').getAttribute('data-permission-mode'), 'ask')
  const chipText = await page.locator('.conv-perm-chip').innerText()
  assert.match(chipText, /询问批准/)
  // Verify the target defaults to the fixed OpenCode Go model.
  const targetButton = page.locator('.conv-dd--target button').first()
  const targetText = (await targetButton.innerText()).trim()
  if (!targetText.includes('DeepSeek V4.1 Flash')) {
    await targetButton.click()
    const picker = page.locator('.conv-pop--recipient')
    await picker.waitFor({ state: 'visible' })
    await picker.locator('input[type="search"]').fill('DeepSeek V4.1 Flash')
    const option = picker.locator('.conv-recipient-row').filter({ hasText: 'DeepSeek V4.1 Flash' }).first()
    await option.waitFor({ state: 'visible' })
    await option.click()
  }

  // Permission menu: four modes, warning styling for full access, keyboard Esc.
  await page.locator('.conv-perm-chip').click()
  const menu = page.locator('.conv-pop--permission')
  await menu.waitFor({ state: 'visible' })
  assert.equal(await menu.locator('.conv-pop-item[data-permission-mode]').count(), 4)
  assert.match(await menu.innerText(), /询问批准/)
  assert.match(await menu.innerText(), /接受编辑/)
  assert.match(await menu.innerText(), /替我批准/)
  assert.match(await menu.innerText(), /完全访问/)
  const fullOption = menu.locator('.conv-pop-item[data-permission-mode="full_access"]')
  assert.ok(await fullOption.evaluate((node) => node.classList.contains('is-full')))
  assert.match(await fullOption.innerText(), /高风险/)
  await page.waitForTimeout(280)
  await page.screenshot({ path: path.join(shotsDir, '01-permission-menu-dark-1440.png') })
  await page.keyboard.press('Escape')
  await menu.waitFor({ state: 'hidden' })

  // 1) Ask mode: create_space waits for approval; changing permission mid-run
  // applies to next turn only, so the pending call still needs approval.
  const spaceName = `AI 协作空间 ${Date.now().toString(36)}`
  await sendPrompt(page, `请创建协作空间\n${planLine([{ name: 'create_space', arguments: { name: spaceName } }])}`)
  const awaiting = page.locator('.conv-toolcall[data-tool-state="awaiting_approval"]').first()
  await awaiting.waitFor({ state: 'visible', timeout: 30_000 })
  assert.match(await awaiting.innerText(), /等待批准/)
  assert.match(await awaiting.innerText(), new RegExp(spaceName))
  assert.ok(await awaiting.locator('.conv-toolcall-approve').isVisible())
  assert.ok(await awaiting.locator('.conv-toolcall-deny').isVisible())
  await page.screenshot({ path: path.join(shotsDir, '02-awaiting-approval-dark-1440.png') })
  const beforeSpaces = ok(await backend.api('GET', '/studio/spaces'), 'spaces before approval').items
  assert.ok(!beforeSpaces.some((space) => space.name === spaceName), 'space must not exist before approval')

  await choosePermission(page, 'full_access')
  assert.ok(await page.locator('.conv-perm-chip').evaluate((node) => node.classList.contains('is-full')))
  // Still awaiting approval because the running turn was frozen in ask mode.
  await awaiting.waitFor({ state: 'visible' })
  await page.locator('.conv-perm-chip').click()
  const note = await page.locator('.conv-pop--permission .conv-pop-perm-note').innerText()
  assert.match(note, /当前运行中的回复继续使用「询问批准」/)
  assert.match(note, /下一条消息生效/)
  await page.waitForTimeout(280)
  await page.screenshot({ path: path.join(shotsDir, '03-permission-next-turn-note-dark-1440.png') })
  await page.keyboard.press('Escape')

  await awaiting.locator('.conv-toolcall-approve').click()
  await page.waitForFunction(
    () => document.querySelector('.conv-toolcall')?.getAttribute('data-tool-state') === 'completed',
    null,
    { timeout: 45_000 },
  )
  const waitingGone = page.locator('.conv-toolcall[data-tool-state="awaiting_approval"]')
  await waitingGone.waitFor({ state: 'detached', timeout: 45_000 }).catch(async () => {
    if (await waitingGone.count()) {
      await page.waitForFunction(
        () => !document.querySelector('.conv-toolcall[data-tool-state="awaiting_approval"]'),
        null,
        { timeout: 45_000 },
      )
    }
  })
  await waitReplyContains(page, 'E2E_DONE')
  const spacesAfter = ok(await backend.api('GET', '/studio/spaces'), 'spaces after approval').items
  const createdSpace = spacesAfter.find((space) => space.name === spaceName)
  assert.ok(createdSpace, 'approved create_space must really create a space')
  const reply1 = await page.locator('.conv-reply .conv-answer-body').last().innerText()
  assert.match(reply1, /create_space\] OK/)
  assert.match(reply1, new RegExp(createdSpace.id))
  const projection1 = await waitGenerationIdle(backend.api, cid)
  await page.waitForFunction(
    () => document.querySelector('.conv-perm-chip')?.getAttribute('data-active-diff') === null,
    null,
    { timeout: 15_000 },
  )
  assert.equal(projection1.studio.sessionPermission.mode, 'full_access')
  assert.equal(projection1.studio.sessionPermission.activeMode, null)
  assert.equal(projection1.studio.sessionPermission.appliesToNextTurn, false)
  const tool1 = projection1.items.find((item) => item.sourceType === 'studio_tool')
  assert.equal(tool1.payload.decision, 'approved')
  assert.equal(tool1.payload.state, 'completed')

  // 2) Full access: run_command + create_project execute automatically, attach
  // the created project to the conversation.
  const cmd = `node -e "console.log('E2E_CMD_OK')"`
  const fullSteps = [
    { name: 'run_command', arguments: { projectId: project.id, command: cmd } },
    { name: 'create_project', arguments: { code: 'AIPROJ', name: 'AI Project', path: repoNew } },
  ]
  await sendPrompt(page, `请自动执行并创建项目\n${planLine(fullSteps)}`)
  await page.waitForFunction(
    () => document.querySelectorAll('.conv-toolcall[data-tool-state="completed"]').length >= 3,
    null,
    { timeout: 45_000 },
  )
  await waitReplyContains(page, 'E2E_CMD_OK')
  await page.waitForFunction(
    () => {
      const replies = Array.from(document.querySelectorAll('.conv-reply .conv-answer-body'))
      return (replies[replies.length - 1]?.textContent ?? '').includes('[create_project] OK')
    },
    null,
    { timeout: 45_000 },
  )
  const awaitingCount = await page.locator('.conv-toolcall[data-tool-state="awaiting_approval"]').count()
  assert.equal(awaitingCount, 0, 'full_access must not leave approval cards for create/execute tools')
  const projectsNow = ok(await backend.api('GET', '/projects'), 'projects').items
  const aiProject = projectsNow.find((entry) => entry.code === 'AIPROJ')
  assert.ok(aiProject, 'full_access create_project must register the project')
  const projection2 = await waitGenerationIdle(backend.api, cid)
  assert.ok(projection2.members.some((member) => member.projectId === aiProject.id), 'created project must be attached to the conversation')
  const autoTools = projection2.items.filter((item) => item.sourceType === 'studio_tool')
  const runTool = autoTools.find((item) => item.payload.name === 'run_command')
  assert.ok(runTool && runTool.payload.state === 'completed' && runTool.payload.decision === 'auto')
  const createProjectTool = autoTools.find((item) => item.payload.name === 'create_project')
  assert.ok(createProjectTool && createProjectTool.payload.state === 'completed' && createProjectTool.payload.decision === 'auto')
  assert.match(createProjectTool.payload.resultPreview ?? '', /AIPROJ/)
  const reply2 = await page.locator('.conv-reply .conv-answer-body').last().innerText()
  assert.match(reply2, /E2E_CMD_OK/)
  // Persisted permission survives reload and warning style remains visible.
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.locator('#doc').waitFor({ state: 'visible' })
  await page.waitForFunction(
    () => document.querySelector('.conv-perm-chip')?.getAttribute('data-permission-mode') === 'full_access',
  )
  assert.ok(await page.locator('.conv-perm-chip').evaluate((node) => node.classList.contains('is-full')))

  // 3) Ask mode again -> deny an edit/creation; verify no real side effect.
  await choosePermission(page, 'ask')
  const deniedFile = path.join(repoMain, 'ai-denied.txt')
  assert.equal(fs.existsSync(deniedFile), false)
  await sendPrompt(
    page,
    `请创建文件\n${planLine([
      {
        name: 'create_entry',
        arguments: { projectId: project.id, path: 'ai-denied.txt', kind: 'file', content: 'must not exist' },
      },
    ])}`,
  )
  const awaitingDeny = page.locator('.conv-toolcall[data-tool-state="awaiting_approval"]').last()
  await awaitingDeny.waitFor({ state: 'visible', timeout: 30_000 })
  await awaitingDeny.locator('.conv-toolcall-deny').click()
  const deniedCard = page.locator('.conv-toolcall[data-tool-state="denied"]').last()
  await deniedCard.waitFor({ state: 'visible', timeout: 30_000 })
  await waitReplyContains(page, '[create_entry] ERROR')
  assert.match(await deniedCard.innerText(), /已拒绝/)
  assert.equal(fs.existsSync(deniedFile), false, 'denied tool must not create the file')
  const projection3 = await waitGenerationIdle(backend.api, cid)
  const deniedTool = projection3.items.filter((item) => item.sourceType === 'studio_tool').at(-1)
  assert.equal(deniedTool.payload.state, 'denied')
  assert.equal(deniedTool.payload.decision, 'denied')

  // 4) 390px + light/dark: pending approval persists across reload, menu/card
  // fit without horizontal overflow.
  const pendingFile = path.join(repoMain, 'ai-390.txt')
  await sendPrompt(
    page,
    `请创建文件\n${planLine([
      {
        name: 'create_entry',
        arguments: { projectId: project.id, path: 'ai-390.txt', kind: 'file', content: 'must not exist' },
      },
    ])}`,
  )
  const pending390 = page.locator('.conv-toolcall[data-tool-state="awaiting_approval"]').last()
  await pending390.waitFor({ state: 'visible', timeout: 30_000 })
  assert.match(await pending390.locator('.approval-file-preview').innerText(), /MAIN · main/)

  await page.setViewportSize({ width: 390, height: 844 })
  await setTheme(page, 'light')
  await page.locator('.conv-toolcall[data-tool-state="awaiting_approval"]').last().waitFor({ state: 'visible', timeout: 30_000 })
  assert.equal(await page.locator('#doc').evaluate((node) => node.scrollWidth <= window.innerWidth + 1), true)
  const lightCard = page.locator('.conv-toolcall[data-tool-state="awaiting_approval"]').last()
  const lightBox = await lightCard.boundingBox()
  assert.ok(lightBox && lightBox.x >= -1 && lightBox.x + lightBox.width <= 391, 'approval card must fit 390px')
  await page.screenshot({ path: path.join(shotsDir, '04-awaiting-approval-light-390.png'), fullPage: false })
  await page.locator('.conv-perm-chip').click()
  const narrowMenu = page.locator('.conv-pop--permission')
  await narrowMenu.waitFor({ state: 'visible' })
  await page.waitForTimeout(280)
  const narrowMenuBox = await narrowMenu.boundingBox()
  assert.ok(narrowMenuBox && narrowMenuBox.x >= -1 && narrowMenuBox.x + narrowMenuBox.width <= 391, 'permission menu must fit 390px')
  assert.ok(narrowMenuBox && narrowMenuBox.y >= -1 && narrowMenuBox.y + narrowMenuBox.height <= 845, 'permission menu must fit vertically at 390px')
  const menuOnTop = await narrowMenu.evaluate((node) => {
    const rect = node.getBoundingClientRect()
    const probe = document.elementFromPoint(rect.left + rect.width / 2, rect.top + Math.min(rect.height / 2, 80))
    return Boolean(probe && node.contains(probe))
  })
  assert.equal(menuOnTop, true, 'permission menu must be painted above the composer at 390px')
  const absentNarrowDiff = await page.locator('.conv-pop--permission .conv-pop-perm-note').count()
  assert.equal(absentNarrowDiff, 0, 'no stale frozen-mode notice when ask mode matches stored mode')
  await page.screenshot({ path: path.join(shotsDir, '05-permission-menu-light-390.png') })
  await page.keyboard.press('Escape')

  await setTheme(page, 'dark')
  await page.locator('.conv-toolcall[data-tool-state="awaiting_approval"]').last().waitFor({ state: 'visible', timeout: 30_000 })
  assert.equal(await page.locator('#doc').evaluate((node) => node.scrollWidth <= window.innerWidth + 1), true)
  await page.screenshot({ path: path.join(shotsDir, '06-awaiting-approval-dark-390.png') })
  await page.locator('.conv-perm-chip').click()
  await page.locator('.conv-pop--permission').waitFor({ state: 'visible' })
  await page.waitForTimeout(280)
  await page.screenshot({ path: path.join(shotsDir, '07-permission-menu-dark-390.png') })
  await page.keyboard.press('Escape')

  // Keyboard focus visibility on the pending approval action.
  const approveButton = page.locator('.conv-toolcall[data-tool-state="awaiting_approval"] .conv-toolcall-approve').last()
  await approveButton.evaluate((node) => node.focus({ focusVisible: true }))
  await page.waitForTimeout(60)
  const focusStyle = await approveButton.evaluate((node) => {
    const style = getComputedStyle(node)
    return { outline: style.outlineStyle, shadow: style.boxShadow, focusVisible: node.matches(':focus-visible') }
  })
  assert.ok(
    focusStyle.focusVisible || focusStyle.outline !== 'none' || focusStyle.shadow !== 'none',
    `primary approval button must show visible focus: ${JSON.stringify(focusStyle)}`,
  )

  // Reload at 390 dark still shows pending approval; approve it and verify file.
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.locator('#doc').waitFor({ state: 'visible' })
  const pendingAfterReload = page.locator('.conv-toolcall[data-tool-state="awaiting_approval"]').last()
  await pendingAfterReload.waitFor({ state: 'visible', timeout: 30_000 })
  await pendingAfterReload.locator('.conv-toolcall-approve').click()
  await page.waitForFunction(
    () => !document.querySelector('.conv-toolcall[data-tool-state="awaiting_approval"]'),
    null,
    { timeout: 45_000 },
  )
  await waitReplyContains(page, '[create_entry] OK')
  await waitGenerationIdle(backend.api, cid)
  assert.equal(fs.existsSync(pendingFile), true, 'approved create_entry must really create the file')
  assert.match(fs.readFileSync(pendingFile, 'utf8'), /must not exist/)
  await setTheme(page, 'light')
  await page.screenshot({ path: path.join(shotsDir, '08-completed-tool-light-390.png') })

  // Reduced motion: no spinners/animations remain on settled cards and menu.
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.locator('#doc').evaluate((node) => node.setAttribute('data-reduce-motion', 'false'))
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.locator('#doc').waitFor({ state: 'visible' })
  const motion = await page.evaluate(() => {
    const card = document.querySelector('.conv-toolcall')
    const style = card ? getComputedStyle(card) : null
    return {
      animationDuration: style?.animationDuration ?? '',
      transitionDuration: style?.transitionDuration ?? '',
    }
  })
  assert.ok(['0s', '1e-05s', '0.00001s'].includes(motion.animationDuration) || motion.animationDuration === '0s', `reduced motion should disable animation: ${motion.animationDuration}`)

  assert.deepEqual(pageErrors, [], `page errors: ${pageErrors.join('\n')}`)
  const trace = fs.existsSync(tracePath) ? fs.readFileSync(tracePath, 'utf8') : ''
  assert.match(trace, /"tool":"studio_create_space"/)
  assert.match(trace, /"tool":"studio_run_command"/)
  assert.match(trace, /"tool":"studio_create_project"/)
  console.log('STUDIO SESSION TOOLS E2E PASS', JSON.stringify({ cid, spaceId: createdSpace.id, projectId: aiProject.id, shotsDir }))
} catch (error) {
  console.error('STUDIO SESSION TOOLS E2E FAIL', error)
  try {
    console.error('backend log tail:', fs.readFileSync(backend.logs, 'utf8').slice(-4000))
    if (page) {
      console.error('url:', page.url())
      console.error('body text:', (await page.locator('body').innerText()).slice(-4000))
      await page.screenshot({ path: path.join(shotsDir, 'failure.png') }).catch(() => {})
    }
  } catch {
    // best-effort diagnostics
  }
  process.exitCode = 1
} finally {
  await browser?.close().catch(() => {})
  stopBackend(backend.child)
}
