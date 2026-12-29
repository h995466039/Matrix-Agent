// Sixth desktop polish pass: business-state receipts and truncation disclosure,
// duplicate workspace identity, browser close confirmation stability, Profile
// dirty-form guard + field errors, and Forge draft/freeze/focus details.
//
// Run after `npm run build`:
//   node tests/e2e/studio-polish-phase6.mjs
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  apiFactory,
  isolatedEnv,
  launchBrowser,
  makeRepo,
  makeRoot,
  ok,
  removeRoot,
  startRelay,
  stopRelay,
  waitFor,
} from '../ui/lib/harness.mjs'

const root = makeRoot('relay-ui')
const artifactDir = path.resolve('artifacts/desktop')
let server = null
let browser = null
let context = null
const errors = []

const png1x1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)

async function waitForAnimations(locator) {
  await locator.evaluate(async (node) => {
    await Promise.all(
      node.getAnimations({ subtree: true }).map((animation) => animation.finished.catch(() => undefined)),
    )
  })
}

function git(repo, args) {
  return execFileSync('git', args, {
    cwd: repo,
    env: isolatedEnv(root),
    encoding: 'utf8',
    stdio: 'pipe',
  }).trim()
}

function seedDelivery(dbPath, conversationId, projectId, projectCode, head, goal) {
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('PRAGMA busy_timeout = 5000;')
    const link = db
      .prepare('SELECT mission_id FROM mission_links WHERE work_conversation_id = ? LIMIT 1')
      .get(conversationId)
    const conversation = db
      .prepare('SELECT active_mission_id FROM work_conversations WHERE id = ?')
      .get(conversationId)
    const missionId = link?.mission_id ?? conversation?.active_mission_id
    assert.ok(missionId, 'attach should create a mission link')
    db.prepare(
      "UPDATE work_conversations SET active_mission_id = ? WHERE id = ? AND COALESCE(active_mission_id, '') = ''",
    ).run(missionId, conversationId)
    const now = '2026-12-28T10:00:00.000Z'
    const evidence = {
      version: 1,
      conversationId,
      missionId,
      episode: 1,
      revision: 1,
      planId: '',
      planVersion: 0,
      planDigest: '',
      planSummary: goal,
      goal,
      generatedAt: now,
      steps: [
        {
          stepId: 'step-phase6',
          projectId,
          projectCode,
          title: 'Phase 6 交付验证',
          description: goal,
          access: 'write',
          acceptance: ['测试通过'],
          acceptanceState: 'accepted',
          acceptanceNote: 'E2E 验收',
          attemptId: null,
          attemptOutcome: 'completed',
          harness: 'PI',
          commit: head,
          files: [{ path: 'README.md', additions: 1, deletions: 0, status: 'modified' }],
          tests: [{ passed: 1, failed: 0, total: 1, summary: 'phase6 e2e check' }],
          evidenceItemSeqs: [],
        },
      ],
      contracts: [],
      evidenceItems: [],
      verification: {
        passed: 1,
        failed: 0,
        checks: [{ name: 'Phase 6 验证', passed: true, detail: 'ok' }],
      },
      joint: {
        required: false,
        requiredReason: '',
        state: 'not_run',
        attemptId: null,
        attemptRevision: null,
        resultDigest: null,
      },
    }
    const deliveryId = `DEL-P6-${conversationId}`
    db.prepare(
      `INSERT INTO delivery_revisions (
         id, work_conversation_id, mission_id, episode, revision, plan_id, plan_version,
         state, digest, evidence_json, report_seq, action_id, created_at, updated_at
       ) VALUES (?, ?, ?, 1, 1, '', 0, 'pending', ?, ?, 1, ?, ?, ?)`,
    ).run(
      deliveryId,
      conversationId,
      missionId,
      'e'.repeat(64),
      JSON.stringify(evidence),
      `ACT-P6-${conversationId}`,
      now,
      now,
    )
  } finally {
    db.close()
  }
}

async function newAttachedConversation(api, projectId) {
  const created = ok(await api('POST', '/studio/conversations', {}), 'create conversation').conversation
  const attached = ok(
    await api('POST', `/studio/conversations/${created.id}/projects`, {
      expectedConversationRevision: created.revision,
      projectIds: [projectId],
      purpose: 'Phase 6 desktop polish verification',
    }),
    'attach project to conversation',
  )
  return attached.conversation
}

async function main() {
  fs.mkdirSync(artifactDir, { recursive: true })
  server = await startRelay({ root, fakeHarnesses: true })
  const api = apiFactory(server)

  // Shared repositories and projects ---------------------------------------
  const repoActions = makeRepo(root, 'phase6-actions-repo')
  const projectActions = ok(
    await api('POST', '/projects', {
      code: 'P6ACT',
      name: 'Phase 6 Actions',
      path: repoActions,
      allowedHarnesses: ['PI'],
    }),
    'create phase 6 actions project',
  ).project

  const repoForge = makeRepo(root, 'phase6-forge-repo')
  git(repoForge, ['remote', 'add', 'origin', 'https://github.com/Acme/Orders.git'])
  git(repoForge, ['checkout', '-q', '-b', 'feature/phase6'])
  const projectForge = ok(
    await api('POST', '/projects', {
      code: 'P6FORGE',
      name: 'Phase 6 Forge',
      path: repoForge,
      allowedHarnesses: ['PI'],
    }),
    'create phase 6 forge project',
  ).project

  const repoWorkspace = makeRepo(root, 'phase6-workspace-repo')
  const projectWorkspace = ok(
    await api('POST', '/projects', {
      code: 'P6WS',
      name: 'Phase 6 Workspace',
      path: repoWorkspace,
      allowedHarnesses: ['PI'],
    }),
    'create phase 6 workspace project',
  ).project

  ok(await api('GET', '/studio/agent-runtimes?refresh=1'), 'refresh agent runtimes')

  const profileAlpha = ok(
    await api('POST', '/studio/agent-profiles', {
      agentId: 'pi',
      label: 'Phase 6 Alpha',
      homeMode: 'default',
    }),
    'create phase 6 profile alpha',
  ).profile
  const profileBeta = ok(
    await api('POST', '/studio/agent-profiles', {
      agentId: 'pi',
      label: 'Phase 6 Beta',
      homeMode: 'default',
    }),
    'create phase 6 profile beta',
  ).profile

  // Conversations for project actions and Forge ----------------------------
  const actionsConversation = await newAttachedConversation(api, projectActions.id)
  seedDelivery(
    path.join(server.dataDir, 'relay.db'),
    actionsConversation.id,
    projectActions.id,
    projectActions.code,
    git(repoActions, ['rev-parse', 'HEAD']),
    '验证项目操作回执与截断展开',
  )
  const forgeConversation = await newAttachedConversation(api, projectForge.id)
  seedDelivery(
    path.join(server.dataDir, 'relay.db'),
    forgeConversation.id,
    projectForge.id,
    projectForge.code,
    git(repoForge, ['rev-parse', 'HEAD']),
    '验证 Forge PR 草稿恢复与提交冻结',
  )

  // Two real workspaces with the same name, plus a browser workspace --------
  const duplicateName = 'Phase 6 同名工作区'
  const duplicateA = ok(
    await api('POST', '/studio/workspaces', {
      name: duplicateName,
      repos: [{ projectId: projectWorkspace.id, worktree: 'main' }],
    }),
    'create duplicate workspace A',
  ).workspace
  const duplicateB = ok(
    await api('POST', '/studio/workspaces', {
      name: duplicateName,
      repos: [{ projectId: projectWorkspace.id, worktree: 'new', branchName: 'phase6/duplicate' }],
    }),
    'create duplicate workspace B',
  ).workspace
  const browserWorkspace = ok(
    await api('POST', '/studio/workspaces', {
      name: 'Phase 6 浏览器工作区',
      repos: [
        {
          projectId: projectWorkspace.id,
          worktree: 'new',
          branchName: 'phase6/browser',
        },
      ],
    }),
    'create phase 6 browser workspace',
  ).workspace

  browser = await launchBrowser(false)
  context = await browser.newContext({
    baseURL: server.baseUrl,
    viewport: { width: 1440, height: 900 },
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

  const newPage = async () => {
    const page = await context.newPage()
    page.setDefaultTimeout(30_000)
    page.on('pageerror', (error) => errors.push(`pageerror: ${error}`))
    page.on('console', (message) => {
      if (message.type() === 'error' && !/Failed to load resource/i.test(message.text())) {
        errors.push(`console: ${message.text()}`)
      }
    })
    return page
  }

  // -------------------------------------------------------------------------
  // 1. Project action receipts: failed state is red and offers retry; large
  //    file/diff results disclose the visible range and expand in place.
  // -------------------------------------------------------------------------
  {
    const page = await newPage()
    const now = new Date().toISOString()
    const longDiff = Array.from(
      { length: 420 },
      (_, index) => `diff --git a/src/file-${index}.ts b/src/file-${index}.ts\n+line ${index} ${'x'.repeat(24)}`,
    ).join('\n')
    const actionFiles = Array.from({ length: 23 }, (_, index) => ({
      path: `src/phase6/file-${String(index + 1).padStart(2, '0')}.ts`,
      status: index % 2 === 0 ? 'modified' : 'added',
    }))
    let actionCalls = 0

    await page.route(
      `**/api/v1/studio/conversations/${encodeURIComponent(actionsConversation.id)}/git/status**`,
      async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            data: {
              head: 'a'.repeat(40),
              branch: 'main',
              indexDigest: 'b'.repeat(40),
              files: [],
            },
          }),
        })
      },
    )
    await page.route(
      `**/api/v1/studio/conversations/${encodeURIComponent(actionsConversation.id)}/project-actions`,
      async (route) => {
        if (route.request().method() !== 'POST') {
          await route.continue()
          return
        }
        actionCalls += 1
        const base = {
          actionId: `ACT-P6-${actionCalls}`,
          revision: 6 + actionCalls,
          branch: 'feature/phase6',
          scope: { conversationId: actionsConversation.id, projectId: projectActions.id },
          actor: { kind: 'model', id: 'pi', version: 1 },
          createdAt: now,
          updatedAt: now,
        }
        const receipt =
          actionCalls === 1
            ? {
                ...base,
                state: 'failed',
                summary: '工作树被外部进程占用',
                error: { message: 'git diff 无法读取索引锁' },
                result: { kind: 'changes' },
              }
            : {
                ...base,
                state: 'completed',
                summary: '已读取 23 个改动文件',
                result: {
                  kind: 'changes',
                  branch: 'feature/phase6',
                  files: actionFiles,
                  diff: longDiff,
                },
              }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, data: receipt }),
        })
      },
    )

    await page.goto(`/#/conversations/${actionsConversation.id}`, { waitUntil: 'domcontentloaded' })
    await page.locator('.studio-app').waitFor({ state: 'visible' })
    const bench = page.locator('#hBench')
    if (!(await bench.isVisible())) {
      const toggle = page.locator('button.title-bench-toggle[aria-label="展开工作台"]')
      if (await toggle.isVisible().catch(() => false)) await toggle.click()
    }
    await bench.waitFor({ state: 'visible' })
    await bench.locator('[data-bench-tab="details"]').click()
    const actionsPanel = page.locator('.mt[aria-label="项目动作"]')
    await actionsPanel.waitFor({ state: 'visible' })
    const viewChanges = actionsPanel.getByRole('button', { name: '查看改动', exact: true })
    await viewChanges.waitFor({ state: 'visible' })
    await page.waitForFunction(
      () => {
        const panel = document.querySelector('.mt[aria-label="项目动作"]')
        const button = Array.from(panel?.querySelectorAll('button') ?? []).find(
          (node) => node.textContent?.trim() === '查看改动',
        )
        return button instanceof HTMLButtonElement && !button.disabled
      },
      null,
      { timeout: 20_000 },
    )
    await viewChanges.click()

    const failedReceipt = actionsPanel.locator('.mt-receipt[data-state="failed"]')
    await failedReceipt.waitFor({ state: 'visible' })
    assert.match(await failedReceipt.locator('.mt-receipt__title').innerText(), /查看改动失败/)
    assert.match(await failedReceipt.locator('.mt-receipt-summary').innerText(), /工作树被外部进程占用/)
    assert.ok((await failedReceipt.locator('.mt-note.is-error').count()) >= 1)
    assert.match(await failedReceipt.locator('.mt-note.is-error').first().innerText(), /git diff 无法读取索引锁/)
    assert.equal(
      await failedReceipt.locator('.mt-note.is-info').filter({ hasText: '已读取当前工作树改动' }).count(),
      0,
    )
    const retryButton = failedReceipt.getByRole('button', { name: '重试查看改动', exact: true })
    await retryButton.waitFor({ state: 'visible' })
    await waitForAnimations(actionsPanel)
    await page.screenshot({
      path: path.join(artifactDir, 'polish-phase6-project-action-failed-1440.png'),
    })

    await retryButton.click()
    const completedReceipt = actionsPanel.locator('.mt-receipt[data-state="completed"]')
    await completedReceipt.waitFor({ state: 'visible' })
    assert.match(await completedReceipt.locator('.mt-receipt__title').innerText(), /查看改动完成/)
    assert.match(
      await completedReceipt.locator('.mt-note.is-info').first().innerText(),
      /已读取当前工作树改动/,
    )
    const scopes = completedReceipt.locator('.mt-receipt-scope')
    assert.match(await scopes.nth(0).innerText(), /已列出 20 \/ 23 个文件/)
    assert.equal(await completedReceipt.locator('.mt-files .mt-file').count(), 20)
    await scopes.nth(0).getByRole('button', { name: /展开其余 3 个文件/ }).click()
    assert.match(await scopes.nth(0).innerText(), /已列出 23 \/ 23 个文件/)
    assert.equal(await completedReceipt.locator('.mt-files .mt-file').count(), 23)

    assert.match(await scopes.nth(1).innerText(), /已显示前 [\d,]+ \/ [\d,]+ 个字符/)
    const diffBefore = await completedReceipt.locator('pre.mt-pre').innerText()
    assert.ok(diffBefore.length < longDiff.length, 'truncated diff must be shorter than the full diff')
    await scopes.nth(1).getByRole('button', { name: '展开完整差异', exact: true }).click()
    const diffAfter = await completedReceipt.locator('pre.mt-pre').innerText()
    assert.equal(diffAfter, longDiff)
    assert.match(await scopes.nth(1).innerText(), /已显示全部 [\d,]+ 个字符/)
    await waitForAnimations(completedReceipt)
    await page.screenshot({
      path: path.join(artifactDir, 'polish-phase6-project-action-truncated-1440.png'),
    })
    await page.close()
  }

  // -------------------------------------------------------------------------
  // 2. Duplicate workspace names stay distinguishable in the list, detail,
  //    create hint, archive confirmation, and archive toast.
  // -------------------------------------------------------------------------
  {
    const page = await newPage()
    await page.goto('/#/workspaces', { waitUntil: 'domcontentloaded' })
    await page.locator('.cf-page').waitFor({ state: 'visible' })
    const listItems = page.locator('.cf-ws-list-item').filter({ hasText: duplicateName })
    await page.waitForFunction(
      (name) =>
        Array.from(document.querySelectorAll('.cf-ws-list-item')).filter((node) =>
          node.textContent?.includes(name),
        ).length >= 2,
      duplicateName,
    )
    assert.equal(await listItems.count(), 2)
    const dirs = await listItems.locator('.cf-ws-list-item-dir').allInnerTexts()
    assert.equal(dirs.length, 2)
    assert.notEqual(dirs[0], dirs[1])
    assert.ok(dirs.every((text) => text.startsWith('目录 ')))

    const targetB = listItems.filter({ hasText: duplicateB.id })
    await targetB.click()
    await page.waitForFunction(
      (id) => document.querySelector('.cf-ws-detail-head')?.textContent?.includes(id),
      duplicateB.id,
    )
    const detailDir = page.locator('.cf-ws-detail-head .cf-ws-detail-dir')
    await detailDir.waitFor({ state: 'visible' })
    assert.equal((await detailDir.getAttribute('title')) || '', duplicateB.exchangeDir)

    await page.locator('.cf-ws-detail-head').getByRole('button', { name: '归档', exact: true }).click()
    const archiveDialog = page.locator('dialog.cf-dialog[open]')
    await archiveDialog.waitFor({ state: 'visible' })
    const archiveIdentity = archiveDialog.locator('.cf-archive-identity')
    await archiveIdentity.waitFor({ state: 'visible' })
    const identityText = await archiveIdentity.innerText()
    assert.ok(identityText.includes(duplicateB.id), identityText)
    assert.ok(identityText.includes(duplicateB.exchangeDir), identityText)
    await waitForAnimations(archiveDialog)
    await page.screenshot({
      path: path.join(artifactDir, 'polish-phase6-workspace-duplicate-archive-1440.png'),
    })
    await archiveDialog.getByRole('button', { name: '取消', exact: true }).click()
    await archiveDialog.waitFor({ state: 'hidden' })

    await page.locator('.cf-topbar').getByRole('button', { name: '新建工作区', exact: true }).click()
    const createDialog = page.locator('dialog.cf-dialog[open]')
    await createDialog.waitFor({ state: 'visible' })
    await createDialog.locator('#cf-create-workspace-name').fill(duplicateName)
    const sameNameHint = createDialog.locator('.cf-same-name-hint')
    await sameNameHint.waitFor({ state: 'visible' })
    const sameNameText = await sameNameHint.innerText()
    assert.ok(sameNameText.includes(duplicateA.id), sameNameText)
    assert.ok(sameNameText.includes(duplicateB.id), sameNameText)
    assert.ok(sameNameText.includes(duplicateA.exchangeDir), sameNameText)
    assert.ok(sameNameText.includes(duplicateB.exchangeDir), sameNameText)
    await waitForAnimations(createDialog)
    await page.screenshot({
      path: path.join(artifactDir, 'polish-phase6-workspace-same-name-hint-1440.png'),
    })
    const openExisting = sameNameHint.locator('.cf-same-name-item').filter({ hasText: duplicateB.id })
    await openExisting.getByRole('button', { name: '打开已有', exact: true }).click()
    await createDialog.waitFor({ state: 'hidden' })
    await page.waitForFunction(
      (id) => document.querySelector('.cf-ws-detail-head')?.textContent?.includes(id),
      duplicateB.id,
    )
    await page.close()
  }

  // -------------------------------------------------------------------------
  // 3. Workspace browser close confirmation: retention choice is frozen across
  //    polling, cancel restores focus, failure retries in place, and success
  //    wording/requests match keep vs clear.
  // -------------------------------------------------------------------------
  {
    const page = await newPage()
    const now = new Date().toISOString()
    const browserId = 'BRW-PHASE6'
    const tabId = 'TAB-PHASE6'
    const browserBase = `/api/v1/studio/browsers/${browserId}`
    let browserGetCount = 0
    let mockClosed = false
    let mockKeepOnClose = true
    let mockRetained = false
    let deleteFailuresLeft = 1
    let lastDeleteKeep = null

    const currentBrowserView = () => ({
      browserId,
      pageRevision: 1,
      snapshotRevision: 1,
      title: 'Phase 6 Persistent Browser',
      url: 'https://example.test/phase6',
      loading: false,
      state: mockClosed ? 'closed' : 'open',
      canGoBack: false,
      canGoForward: false,
      viewport: { width: 1280, height: 800 },
      error: null,
      createdAt: now,
      updatedAt: now,
      closedAt: mockClosed ? now : null,
      tabs: [
        {
          tabId,
          title: 'Phase 6 Browser',
          url: 'https://example.test/phase6',
          loading: false,
          canGoBack: false,
          canGoForward: false,
          active: true,
          createdAt: now,
        },
      ],
      activeTabId: tabId,
      profile: {
        mode: 'persistent',
        scope: 'workspace',
        key: 'phase6-profile',
        persistent: true,
        keepOnClose: mockKeepOnClose,
        retained: mockRetained,
      },
      selectedElement: null,
      localPreviewOrigin: null,
      runtime: 'managed',
      runtimeVersion: '120.0.0.0',
      profileId: 'PROFILE-P6',
    })

    const workspaceDetail = {
      id: browserWorkspace.id,
      name: browserWorkspace.name,
      kind: 'workspace',
      version: 1,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
      exchangeDir: browserWorkspace.exchangeDir,
      exchangeParentDir: null,
      metadata: {},
      repos: [
        {
          projectId: projectWorkspace.id,
          projectCode: projectWorkspace.code,
          projectName: projectWorkspace.name,
          path: repoWorkspace,
          worktreeId: null,
          worktreePath: repoWorkspace,
          branch: 'main',
          baseRef: null,
          kind: 'main',
          dirty: false,
        },
      ],
      members: [
        {
          projectId: projectWorkspace.id,
          projectCode: projectWorkspace.code,
          projectName: projectWorkspace.name,
        },
      ],
      worktrees: [],
      agentSessions: [],
      browsers: [
        {
          browserId,
          title: 'Phase 6 Persistent Browser',
          url: 'https://example.test/phase6',
          state: 'open',
          runtime: 'managed',
          runtimeVersion: '120.0.0.0',
          profileId: 'PROFILE-P6',
          projectId: projectWorkspace.id,
          ownerSessionId: null,
          tabCount: 1,
          conversationId: null,
          createdAt: now,
          updatedAt: now,
        },
      ],
      collabRuns: [],
    }

    await page.route(
      `**/api/v1/studio/workspaces/${encodeURIComponent(browserWorkspace.id)}`,
      async (route) => {
        const url = new URL(route.request().url())
        if (
          route.request().method() === 'GET' &&
          url.pathname === `/api/v1/studio/workspaces/${browserWorkspace.id}`
        ) {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ ok: true, data: workspaceDetail }),
          })
          return
        }
        await route.continue()
      },
    )
    await page.route(`**${browserBase}**`, async (route) => {
      const request = route.request()
      const url = new URL(request.url())
      const suffix = url.pathname.slice(browserBase.length)
      if (request.method() === 'GET' && suffix === '') {
        browserGetCount += 1
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, data: currentBrowserView() }),
        })
        return
      }
      if (request.method() === 'DELETE' && suffix === '') {
        lastDeleteKeep = url.searchParams.get('keepProfile')
        if (deleteFailuresLeft > 0) {
          deleteFailuresLeft -= 1
          await route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({
              ok: false,
              error: { code: 'E2E_CLOSE_FAILED', message: '模拟浏览器关闭失败' },
            }),
          })
          return
        }
        mockKeepOnClose = lastDeleteKeep === '1'
        mockRetained = mockKeepOnClose
        mockClosed = true
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            data: { closed: true, browser: currentBrowserView() },
          }),
        })
        return
      }
      if (request.method() === 'GET' && suffix === '/snapshot') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            data: {
              tabId,
              snapshotRevision: 1,
              nodes: [],
              truncated: false,
              nextDepth: null,
              annotations: [],
            },
          }),
        })
        return
      }
      if (request.method() === 'GET' && suffix === '/records') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            data: { records: [], nextAfter: 0, latestSeq: 0, dropped: 0 },
          }),
        })
        return
      }
      if (request.method() === 'GET' && suffix === '/downloads') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, data: { items: [] } }),
        })
        return
      }
      if (
        request.method() === 'GET' &&
        suffix.startsWith('/tabs/') &&
        suffix.endsWith('/annotations')
      ) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, data: { items: [] } }),
        })
        return
      }
      if (request.method() === 'GET' && suffix === '/screenshot') {
        await route.fulfill({
          status: 200,
          contentType: 'image/png',
          headers: { 'x-browser-revision': '1' },
          body: png1x1,
        })
        return
      }
      if (request.method() === 'GET' && suffix === '/live') {
        await route.fulfill({
          status: 304,
          headers: {
            etag: '"phase6"',
            'x-browser-frame-sequence': '0',
            'x-browser-revision': '1',
          },
        })
        return
      }
      await route.continue()
    })
    await page.route('**/api/v1/studio/events**', async (route) => {
      const url = new URL(route.request().url())
      if (url.searchParams.get('browserId') === browserId) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, data: { items: [] } }),
        })
        return
      }
      await route.continue()
    })

    await page.goto('/#/workspaces', { waitUntil: 'domcontentloaded' })
    await page.locator('.cf-page').waitFor({ state: 'visible' })
    const wsItem = page.locator('.cf-ws-list-item').filter({ hasText: browserWorkspace.name })
    await wsItem.waitFor({ state: 'visible' })
    await wsItem.click()
    const browserRow = page.locator('.cf-browser-row').filter({ hasText: browserId })
    await browserRow.waitFor({ state: 'visible' })
    await browserRow.getByRole('button', { name: '打开', exact: true }).click()
    const browserDialog = page.locator('dialog.cf-dialog--browser[open]')
    await browserDialog.waitFor({ state: 'visible' })
    const workbench = browserDialog.locator('.wbw')
    await workbench.waitFor({ state: 'visible' })
    const closeBrowser = workbench.getByRole('button', { name: '关闭浏览器', exact: true })
    await closeBrowser.waitFor({ state: 'visible' })

    // Initial confirm reflects keepOnClose=true.
    await closeBrowser.click()
    const confirm = workbench.locator('.wbw-confirm')
    await confirm.waitFor({ state: 'visible' })
    const checkbox = confirm.locator('input[type="checkbox"]')
    assert.equal(await checkbox.isChecked(), true)
    assert.match(await confirm.locator('.wbw-confirm__title').innerText(), /将结束当前浏览器的 1 个标签页/)
    assert.match(await confirm.innerText(), /保留此 Profile 的 Cookies、localStorage 与登录状态/)

    // Uncheck, wait for multiple polls, and ensure the choice is not overwritten.
    await checkbox.uncheck()
    const beforePolls = browserGetCount
    await waitFor(() => browserGetCount >= beforePolls + 3, 'browser metadata polling', 12_000)
    assert.equal(await checkbox.isChecked(), false, 'polling must not overwrite keepProfile choice')
    await confirm.getByRole('button', { name: '结束并清除', exact: true }).waitFor({ state: 'visible' })
    await waitForAnimations(confirm)
    await page.screenshot({
      path: path.join(artifactDir, 'polish-phase6-browser-close-confirm-1440.png'),
    })

    // Cancel returns focus to the close trigger.
    await confirm.getByRole('button', { name: '取消', exact: true }).click()
    await confirm.waitFor({ state: 'hidden' })
    await page.waitForFunction(() => document.activeElement?.textContent?.includes('关闭浏览器'))

    // Reopen: initializes from server value again, then fails once and retries.
    await closeBrowser.click()
    await confirm.waitFor({ state: 'visible' })
    assert.equal(await checkbox.isChecked(), true)
    await confirm.getByRole('button', { name: '结束并保留', exact: true }).click()
    const confirmError = confirm.locator('.wbw-confirm__error')
    await confirmError.waitFor({ state: 'visible' })
    assert.match(await confirmError.innerText(), /关闭浏览器失败/)
    assert.match(await confirmError.innerText(), /模拟浏览器关闭失败/)
    const retryClose = confirm.getByRole('button', { name: '重试关闭', exact: true })
    await retryClose.waitFor({ state: 'visible' })
    await page.waitForFunction(() => document.activeElement?.textContent?.includes('重试关闭'))
    await waitForAnimations(confirm)
    await page.screenshot({
      path: path.join(artifactDir, 'polish-phase6-browser-close-error-1440.png'),
    })

    await retryClose.click()
    await confirm.waitFor({ state: 'hidden' })
    assert.equal(lastDeleteKeep, '1')
    const retainedNotice = workbench.locator('.wbw-notice').filter({ hasText: 'Profile 数据已保留' })
    await retainedNotice.waitFor({ state: 'visible' })
    assert.match(await retainedNotice.innerText(), /Profile 数据已保留/)

    // Reopen with a fresh open session: the retained choice is reflected.
    await browserDialog.getByRole('button', { name: '关闭', exact: true }).click()
    await browserDialog.waitFor({ state: 'hidden' })
    mockClosed = false
    await browserRow.getByRole('button', { name: '打开', exact: true }).click()
    await browserDialog.waitFor({ state: 'visible' })
    await workbench.waitFor({ state: 'visible' })
    await closeBrowser.click()
    await confirm.waitFor({ state: 'visible' })
    assert.equal(await checkbox.isChecked(), true)

    // Uncheck, wait for polling, then close with clear.
    await checkbox.uncheck()
    const beforeClearPolls = browserGetCount
    await waitFor(() => browserGetCount >= beforeClearPolls + 3, 'browser polling before clear', 12_000)
    assert.equal(await checkbox.isChecked(), false)
    await confirm.getByRole('button', { name: '结束并清除', exact: true }).click()
    await confirm.waitFor({ state: 'hidden' })
    assert.equal(lastDeleteKeep, '0')
    await page.waitForFunction(() => {
      const notices = Array.from(document.querySelectorAll('.wbw-notice'))
      return notices.some((notice) => notice.textContent?.includes('Profile 数据已清除'))
    })

    // Reopen again: cleared profile now starts unchecked.
    await browserDialog.getByRole('button', { name: '关闭', exact: true }).click()
    await browserDialog.waitFor({ state: 'hidden' })
    mockClosed = false
    await browserRow.getByRole('button', { name: '打开', exact: true }).click()
    await browserDialog.waitFor({ state: 'visible' })
    await workbench.waitFor({ state: 'visible' })
    await closeBrowser.click()
    await confirm.waitFor({ state: 'visible' })
    assert.equal(await checkbox.isChecked(), false)
    await page.close()
  }

  // -------------------------------------------------------------------------
  // 4. Agent Profile dirty-form guard: switching/closing asks first, Esc exits
  //    the guard layer, and validation attaches to + focuses the bad field.
  // -------------------------------------------------------------------------
  {
    const page = await newPage()
    await page.goto('/#/agents', { waitUntil: 'domcontentloaded' })
    await page.locator('.cf-page').waitFor({ state: 'visible' })
    await page.locator('.cf-topbar').getByRole('button', { name: '配置档案', exact: true }).click()
    const dialog = page.locator('dialog.cf-agent-profiles-dialog[open]')
    await dialog.waitFor({ state: 'visible' })
    const alphaCard = dialog.locator('article.ap-card').filter({ hasText: 'Phase 6 Alpha' })
    const betaCard = dialog.locator('article.ap-card').filter({ hasText: 'Phase 6 Beta' })
    await alphaCard.waitFor({ state: 'visible' })
    await betaCard.waitFor({ state: 'visible' })

    // Edit Alpha, make it dirty, then try to dismiss the form.
    await alphaCard.getByRole('button', { name: '编辑', exact: true }).click()
    const labelInput = dialog.locator('#ap-profile-label')
    await labelInput.waitFor({ state: 'visible' })
    await labelInput.fill('Phase 6 Alpha Edited')
    await dialog.getByRole('button', { name: '关闭 Profile 表单', exact: true }).click()
    const guard = dialog.locator('.ap-form-guard')
    await guard.waitFor({ state: 'visible' })
    assert.equal(await guard.getAttribute('role'), 'alertdialog')
    assert.match(await guard.innerText(), /当前 Profile 修改尚未保存/)
    const guardBox = await guard.boundingBox()
    const dialogBodyBox = await dialog.locator('.cf-dialog-body').boundingBox()
    assert.ok(
      guardBox &&
        dialogBodyBox &&
        guardBox.y >= dialogBodyBox.y - 1 &&
        guardBox.y + guardBox.height <= dialogBodyBox.y + dialogBodyBox.height + 1,
      'dirty-form guard must be visible inside the dialog scrollport',
    )
    await page.waitForFunction(() => document.activeElement?.textContent?.includes('继续编辑'))
    await waitForAnimations(guard)
    await page.screenshot({
      path: path.join(artifactDir, 'polish-phase6-profile-guard-1440.png'),
    })

    // Continue editing keeps the draft and closes the guard.
    await guard.getByRole('button', { name: '继续编辑', exact: true }).click()
    await guard.waitFor({ state: 'hidden' })
    assert.equal(await labelInput.inputValue(), 'Phase 6 Alpha Edited')

    // Field-level validation: isolated mode requires an absolute homePath.
    await dialog.locator('#ap-profile-home-mode').selectOption('isolated')
    await dialog.locator('#ap-profile-home-path').fill('')
    await dialog.getByRole('button', { name: '保存修改', exact: true }).click()
    const homeError = dialog.locator('#ap-profile-home-path-error')
    await homeError.waitFor({ state: 'visible' })
    assert.match(await homeError.innerText(), /隔离 Profile 必须提供绝对路径/)
    const homePathInput = dialog.locator('#ap-profile-home-path')
    assert.equal(await homePathInput.getAttribute('aria-invalid'), 'true')
    assert.equal(await homePathInput.getAttribute('aria-describedby'), 'ap-profile-home-path-error')
    await page.waitForFunction(() => document.activeElement?.id === 'ap-profile-home-path')
    await waitForAnimations(dialog)
    await page.screenshot({
      path: path.join(artifactDir, 'polish-phase6-profile-field-error-1440.png'),
    })
    await homePathInput.fill('/tmp/phase6-home')
    await homeError.waitFor({ state: 'hidden' })
    assert.equal(await homePathInput.getAttribute('aria-invalid'), 'false')

    // Switching profiles opens the guard; discard switches to Beta.
    await betaCard.getByRole('button', { name: '编辑', exact: true }).click()
    await guard.waitFor({ state: 'visible' })
    assert.match(await guard.innerText(), /Phase 6 Beta/)
    await guard.getByRole('button', { name: '放弃修改并继续', exact: true }).click()
    await guard.waitFor({ state: 'hidden' })
    await page.waitForFunction(
      () => document.querySelector('#ap-profile-label')?.value === 'Phase 6 Beta',
    )
    await page.waitForFunction(() => document.activeElement?.id === 'ap-profile-label')
    const alphaAfterDiscard = ok(
      await api('GET', '/studio/agent-profiles?agentId=pi'),
      'list profiles after discard',
    ).items.find((item) => item.id === profileAlpha.id)
    assert.equal(alphaAfterDiscard.label, 'Phase 6 Alpha')

    // Save-and-continue persists Beta before switching to Alpha.
    await labelInput.fill('Phase 6 Beta Saved')
    await dialog.locator('#ap-profile-home-mode').selectOption('default')
    await alphaCard.getByRole('button', { name: '编辑', exact: true }).click()
    await guard.waitFor({ state: 'visible' })
    await guard.getByRole('button', { name: '保存并继续', exact: true }).click()
    await guard.waitFor({ state: 'hidden' })
    await page.waitForFunction(
      () => document.querySelector('#ap-profile-label')?.value === 'Phase 6 Alpha',
    )
    await page.waitForFunction(() => document.activeElement?.id === 'ap-profile-label')
    const betaAfterSave = ok(
      await api('GET', '/studio/agent-profiles?agentId=pi'),
      'list profiles after save',
    ).items.find((item) => item.id === profileBeta.id)
    assert.equal(betaAfterSave.label, 'Phase 6 Beta Saved')

    // Dirty form + Esc: first Esc dismisses the guard, second opens it, and
    // discard closes the whole dialog.
    await labelInput.fill('Phase 6 Alpha Dirty')
    await page.keyboard.press('Escape')
    await guard.waitFor({ state: 'visible' })
    assert.match(await guard.innerText(), /关闭配置档案窗口/)
    await page.keyboard.press('Escape')
    await guard.waitFor({ state: 'hidden' })
    assert.equal(await dialog.isVisible(), true)
    await page.keyboard.press('Escape')
    await guard.waitFor({ state: 'visible' })
    await guard.getByRole('button', { name: '放弃修改并继续', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
    await page.waitForFunction(() => document.activeElement?.textContent?.includes('配置档案'))
    const alphaFinal = ok(
      await api('GET', '/studio/agent-profiles?agentId=pi'),
      'list profiles after dialog close',
    ).items.find((item) => item.id === profileAlpha.id)
    assert.equal(alphaFinal.label, 'Phase 6 Alpha')
    await page.close()
  }

  // -------------------------------------------------------------------------
  // 5. Forge PR modal: drafts survive close/reopen, auto content can be
  //    restored, Tab stays trapped, and in-flight submission is frozen while
  //    success reports the actually sent title/body/project.
  // -------------------------------------------------------------------------
  {
    const page = await newPage()
    const now = new Date().toISOString()
    let prCreateBody = null
    let releasePrCreate = null
    const prCreateGate = new Promise((resolve) => {
      releasePrCreate = resolve
    })
    const forgeStatus = {
      projectId: projectForge.id,
      provider: 'github',
      providerLabel: 'GitHub',
      remote: {
        name: 'origin',
        url: 'https://github.com/Acme/Orders.git',
        host: 'github.com',
        path: 'Acme/Orders',
        port: null,
        provider: 'github',
        scheme: 'https',
      },
      remotes: [
        {
          name: 'origin',
          url: 'https://github.com/Acme/Orders.git',
          host: 'github.com',
          path: 'Acme/Orders',
          port: null,
          provider: 'github',
          scheme: 'https',
        },
      ],
      clis: {
        gh: { available: true, version: '2.60.0', error: null },
        glab: { available: false, version: null, error: 'not installed' },
      },
      cli: 'gh',
      available: true,
      supportedProviders: ['github', 'gitlab'],
      authenticated: null,
      authChecked: false,
      note: '',
      checkedAt: now,
    }
    await page.route('**/api/v1/studio/forge/status**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, data: forgeStatus }),
      })
    })
    await page.route('**/api/v1/studio/forge/pr/create', async (route) => {
      if (route.request().method() !== 'POST') {
        await route.continue()
        return
      }
      prCreateBody = route.request().postDataJSON()
      await prCreateGate
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          data: {
            created: true,
            provider: 'github',
            cli: 'gh',
            url: 'https://github.com/Acme/Orders/pull/42',
            title: prCreateBody.title,
            base: prCreateBody.base || 'main',
            head: prCreateBody.head || 'feature/phase6',
            draft: Boolean(prCreateBody.draft),
            remoteName: 'origin',
            repository: 'Acme/Orders',
            outputSnippet: 'https://github.com/Acme/Orders/pull/42',
            warning: null,
            createdAt: now,
          },
        }),
      })
    })

    await page.goto(`/#/conversations/${forgeConversation.id}`, { waitUntil: 'domcontentloaded' })
    await page.locator('#doc').waitFor({ state: 'visible' })
    const reviewButton = page.locator('#doc .conv-switch-btn').filter({ hasText: '评审' }).first()
    await reviewButton.waitFor({ state: 'visible' })
    await reviewButton.click()
    const forgePanel = page.locator('.ev-forge-panel')
    await forgePanel.waitFor({ state: 'visible' })
    const createPr = forgePanel.getByRole('button', { name: '创建 PR / MR', exact: true })
    await page.waitForFunction(
      () => {
        const button = Array.from(document.querySelectorAll('.ev-forge-panel button')).find(
          (node) => node.textContent?.trim() === '创建 PR / MR',
        )
        return button instanceof HTMLButtonElement && !button.disabled
      },
      null,
      { timeout: 25_000 },
    )
    await createPr.click()
    const modal = page.locator('[data-testid="forge-pr-modal"]')
    await modal.waitFor({ state: 'visible' })
    const titleInput = modal.locator('input[aria-label="PR 或 MR 标题"]')
    const bodyInput = modal.locator('textarea[aria-label="PR 或 MR 正文"]')
    const baseInput = modal.locator('input[aria-label="基分支 base"]')
    const headInput = modal.locator('input[aria-label="头分支 head"]')
    const draftCheckbox = modal.locator('input[aria-label="创建为草稿 Draft"]')
    await page.waitForFunction(() => document.activeElement?.hasAttribute('data-initial-focus'))

    // Edit and close: draft is kept and restored with a notice.
    const customTitle = 'Phase 6 自定义 PR 标题'
    const customBody = 'Phase 6 自定义 PR 正文\n\n- 保留草稿\n- 冻结提交'
    await titleInput.fill(customTitle)
    await bodyInput.fill(customBody)
    await baseInput.fill('main')
    await headInput.fill('feature/phase6')
    await draftCheckbox.check()
    await page.keyboard.press('Escape')
    await modal.waitFor({ state: 'hidden' })
    await createPr.click()
    await modal.waitFor({ state: 'visible' })
    const draftNotice = modal.locator('.ev-forge-draft-notice')
    await draftNotice.waitFor({ state: 'visible' })
    assert.match(await draftNotice.innerText(), /已恢复上次未提交的 PR \/ MR 草稿/)
    assert.equal(await titleInput.inputValue(), customTitle)
    assert.equal(await bodyInput.inputValue(), customBody)
    assert.equal(await headInput.inputValue(), 'feature/phase6')
    assert.equal(await draftCheckbox.isChecked(), true)
    await waitForAnimations(modal)
    await page.screenshot({
      path: path.join(artifactDir, 'polish-phase6-forge-draft-restored-1440.png'),
    })

    // Discard the saved draft and verify reopening starts from automatic content.
    await draftNotice.getByRole('button', { name: '舍弃草稿并关闭', exact: true }).click()
    await modal.waitFor({ state: 'hidden' })
    await createPr.click()
    await modal.waitFor({ state: 'visible' })
    await draftNotice.waitFor({ state: 'hidden' })
    assert.notEqual(await titleInput.inputValue(), customTitle)

    // Edit again, close, reopen, then restore automatic content in place.
    await titleInput.fill(customTitle)
    await bodyInput.fill(customBody)
    await baseInput.fill('main')
    await headInput.fill('feature/phase6')
    await draftCheckbox.check()
    await page.keyboard.press('Escape')
    await modal.waitFor({ state: 'hidden' })
    await createPr.click()
    await modal.waitFor({ state: 'visible' })
    await draftNotice.waitFor({ state: 'visible' })
    await draftNotice.getByRole('button', { name: '还原自动生成内容', exact: true }).click()
    await draftNotice.waitFor({ state: 'hidden' })
    assert.notEqual(await titleInput.inputValue(), customTitle)
    await titleInput.fill(customTitle)
    await bodyInput.fill(customBody)
    await baseInput.fill('main')
    await headInput.fill('feature/phase6')
    await draftCheckbox.check()

    // Focus trap: Tab from last wraps to first; Shift+Tab from first wraps back.
    const focusables = modal.locator(
      'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])',
    )
    const focusableCount = await focusables.count()
    assert.ok(focusableCount > 3)
    await focusables.last().focus()
    await page.keyboard.press('Tab')
    assert.equal(
      await page.evaluate(() => document.activeElement?.getAttribute('aria-label')),
      '关闭创建确认弹层',
    )
    await page.keyboard.press('Shift+Tab')
    assert.equal(
      await page.evaluate(() => document.activeElement?.getAttribute('data-testid')),
      'forge-pr-confirm',
    )

    // Submit and hold the request: form becomes read-only and frozen.
    await modal.locator('[data-testid="forge-pr-confirm"]').click()
    await waitFor(() => prCreateBody !== null, 'forge PR create request', 10_000)
    assert.equal(prCreateBody.title, customTitle)
    assert.equal(prCreateBody.body, customBody)
    assert.equal(prCreateBody.base, 'main')
    assert.equal(prCreateBody.head, 'feature/phase6')
    assert.equal(prCreateBody.draft, true)
    assert.equal(prCreateBody.confirm, true)
    assert.equal(prCreateBody.projectId, projectForge.id)
    assert.equal(await titleInput.isEditable(), false)
    assert.equal(await bodyInput.isEditable(), false)
    assert.equal(await baseInput.isEditable(), false)
    assert.equal(await headInput.isEditable(), false)
    assert.equal(await draftCheckbox.isDisabled(), true)
    assert.equal(await modal.getAttribute('aria-busy'), 'true')
    assert.match(await modal.innerText(), /已冻结本次提交内容/)
    assert.equal(await modal.locator('[data-testid="forge-pr-confirm"]').isDisabled(), true)
    await waitForAnimations(modal)
    await page.screenshot({
      path: path.join(artifactDir, 'polish-phase6-forge-submitting-frozen-1440.png'),
    })

    releasePrCreate()
    const success = modal.locator('.ev-forge-success')
    await success.waitFor({ state: 'visible' })
    const successText = await success.innerText()
    assert.ok(successText.includes(`已创建 PR · ${customTitle}`), successText)
    assert.ok(successText.includes(projectForge.id), successText)
    assert.ok(successText.includes('https://github.com/Acme/Orders/pull/42'), successText)
    const submitted = success.locator('.ev-forge-submitted')
    await submitted.waitFor({ state: 'visible' })
    await submitted.locator('summary').click()
    assert.equal(await submitted.locator('pre').innerText(), customBody)
    await waitForAnimations(modal)
    await page.screenshot({
      path: path.join(artifactDir, 'polish-phase6-forge-success-1440.png'),
    })
    await page.close()
  }

  console.log('[studio-polish-phase6] browser verification passed')
}

try {
  await main()
} catch (error) {
  console.error('[studio-polish-phase6] FAILED:', error)
  if (errors.length > 0) console.error('page errors:', errors)
  process.exitCode = 1
} finally {
  await context?.close().catch(() => {})
  await browser?.close().catch(() => {})
  if (server) await stopRelay(server.child).catch(() => {})
  try {
    removeRoot(root)
  } catch (error) {
    console.error('[studio-polish-phase6] cleanup warning:', error)
  }
}
