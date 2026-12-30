// Real-browser verification for the read-only Git remote/PR card and the
// Review handoff pack. Runs against the built backend server + frontend dist.
//
// Usage (from repo root):
//   npm run build && node tests/e2e/studio-git-remote-handoff.mjs
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  isolatedEnv,
  launchBrowser,
  startRelay,
  stopRelay,
} from '../ui/lib/harness.mjs'

const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'relay-studio-git-e2e-')))
const env = isolatedEnv(root)

function git(repo, args) {
  return execFileSync('git', args, { cwd: repo, env, encoding: 'utf8', stdio: 'pipe' }).trim()
}

function makeRepo(name) {
  const repo = join(root, 'repos', name)
  mkdirSync(repo, { recursive: true })
  writeFileSync(join(repo, 'README.md'), `# ${name}\n`, 'utf8')
  git(repo, ['init', '-q', '-b', 'main'])
  git(repo, ['config', 'user.name', 'Studio E2E'])
  git(repo, ['config', 'user.email', 'studio-e2e@example.test'])
  git(repo, ['add', 'README.md'])
  git(repo, ['commit', '-q', '-m', 'initial commit'])
  return realpathSync.native(repo)
}

function makeRemoteRepo() {
  const repo = makeRepo('orders')
  const initialHead = git(repo, ['rev-parse', 'HEAD'])
  git(repo, [
    'remote',
    'add',
    'origin',
    'https://alice:ghp_browser_secret@github.com/Acme/Orders.git?token=browserSecret',
  ])
  git(repo, ['update-ref', 'refs/remotes/origin/main', initialHead])
  git(repo, ['checkout', '-q', '-b', 'feature/remote-card'])
  for (const suffix of ['one', 'two']) {
    writeFileSync(join(repo, `local-${suffix}.txt`), `${suffix}\n`, 'utf8')
    git(repo, ['add', `local-${suffix}.txt`])
    git(repo, ['commit', '-q', '-m', `local ${suffix}`])
  }
  const tree = git(repo, ['rev-parse', `${initialHead}^{tree}`])
  const remoteCommit = git(repo, [
    'commit-tree',
    tree,
    '-p',
    initialHead,
    '-m',
    'remote only commit',
  ])
  git(repo, ['update-ref', 'refs/remotes/origin/main', remoteCommit])
  git(repo, ['branch', '--set-upstream-to=origin/main', 'feature/remote-card'])
  return { repo, head: git(repo, ['rev-parse', 'HEAD']) }
}

function seedDelivery(dbPath, conversationId, projectId, head) {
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
    const now = '2026-12-24T10:00:00.000Z'
    const evidence = {
      version: 1,
      conversationId,
      missionId,
      episode: 1,
      revision: 1,
      planId: '',
      planVersion: 0,
      planDigest: '',
      planSummary: '验证 Git remote 与交接包',
      goal: '在真实浏览器中验证只读远端信息不自动推送',
      generatedAt: now,
      steps: [
        {
          stepId: 'step-remote',
          projectId,
          projectCode: 'ORDERS',
          title: '展示真实远端信息',
          description: '只读读取 git remote 配置与上游差异',
          access: 'write',
          acceptance: ['测试通过'],
          acceptanceState: 'accepted',
          acceptanceNote: 'E2E 验收',
          attemptId: null,
          attemptOutcome: 'completed',
          harness: 'PI',
          commit: head,
          files: [
            { path: 'README.md', additions: 1, deletions: 0, status: 'modified' },
          ],
          tests: [{ passed: 1, failed: 0, total: 1, summary: 'e2e check' }],
          evidenceItemSeqs: [],
        },
      ],
      contracts: [],
      evidenceItems: [],
      verification: {
        passed: 1,
        failed: 0,
        checks: [{ name: '远端只读检查', passed: true, detail: 'ok' }],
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
    const deliveryId = `DEL-E2E-${conversationId}`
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
      `ACT-E2E-${conversationId}`,
      now,
      now,
    )
  } finally {
    db.close()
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
        ...(method === 'POST' ? { 'idempotency-key': `e2e-${Math.random().toString(36).slice(2)}` } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    const payload = await response.json()
    if (!response.ok || payload.ok !== true) {
      throw new Error(`${method} ${path} failed: ${response.status} ${JSON.stringify(payload).slice(0, 500)}`)
    }
    return payload.data
  }

  const remote = makeRemoteRepo()
  const localRepo = makeRepo('local-only')
  const project = (
    await api('POST', '/projects', {
      code: 'ORDERS',
      name: 'Orders Repo',
      path: remote.repo,
      allowedHarnesses: ['PI'],
    })
  ).project
  const localProject = (
    await api('POST', '/projects', {
      code: 'LOCAL',
      name: 'Local Only',
      path: localRepo,
      allowedHarnesses: ['PI'],
    })
  ).project

  async function newConversation(projectId, title) {
    const created = await api('POST', '/studio/conversations', {})
    const conversation = created.conversation
    const attached = await api(
      'POST',
      `/studio/conversations/${conversation.id}/projects`,
      {
        expectedConversationRevision: conversation.revision,
        projectIds: [projectId],
        purpose: 'E2E Git remote read-only verification',
      },
    )
    return attached.conversation
  }

  const remoteConversation = await newConversation(project.id, '远端交接验证')
  const localConversation = await newConversation(localProject.id, '本地仓库验证')
  seedDelivery(join(server.dataDir, 'relay.db'), remoteConversation.id, project.id, remote.head)
  seedDelivery(
    join(server.dataDir, 'relay.db'),
    localConversation.id,
    localProject.id,
    git(localRepo, ['rev-parse', 'HEAD']),
  )

  browser = await launchBrowser(false)
  const context = await browser.newContext({
    baseURL: server.baseUrl,
    viewport: { width: 1360, height: 900 },
    reducedMotion: 'reduce',
  })
  await context.addInitScript(() => {
    window.__copiedText = ''
    window.__openedUrls = []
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
    window.open = (url, target, features) => {
      window.__openedUrls.push({ url: String(url), target: String(target), features: String(features) })
      return { closed: false }
    }
  })

  const page = await context.newPage()
  page.setDefaultTimeout(25_000)
  const pageErrors = []
  const githubRequests = []
  page.on('pageerror', (error) => pageErrors.push(String(error)))
  page.on('request', (request) => {
    if (request.url().includes('github.com')) githubRequests.push(request.url())
  })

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
    await page.locator('.mt[aria-label="Git 工作台"], [aria-label="Git 工作台"]').first().waitFor({
      state: 'visible',
    })
  }

  // ---- 1. Git workbench remote/PR card with real remote, ahead/behind.
  await page.goto(`/#/conversations/${remoteConversation.id}`, { waitUntil: 'domcontentloaded' })
  await page.locator('#doc').waitFor({ state: 'visible' })
  await openGitTab()
  const remoteCard = page.locator('section[aria-label="远端与 PR"]')
  await remoteCard.waitFor({ state: 'visible' })
  await page.waitForFunction(
    () => {
      const card = document.querySelector('section[aria-label="远端与 PR"]')
      return Boolean(card?.textContent?.includes('https://github.com/Acme/Orders.git'))
    },
    null,
    { timeout: 25_000 },
  )
  const remoteCardText = await remoteCard.innerText()
  assert.ok(remoteCardText.includes('GitHub'), remoteCardText)
  assert.ok(remoteCardText.includes('feature/remote-card'), remoteCardText)
  assert.ok(remoteCardText.includes('origin/main'), remoteCardText)
  assert.ok(remoteCardText.includes('领先 2'), remoteCardText)
  assert.ok(remoteCardText.includes('落后 1'), remoteCardText)
  assert.ok(remoteCardText.includes('远端信息只读'), remoteCardText)
  assert.ok(!remoteCardText.includes('ghp_browser_secret'), remoteCardText)
  assert.ok(!remoteCardText.includes('browserSecret'), remoteCardText)
  assert.ok(!remoteCardText.includes('alice'), remoteCardText)
  const compareUrl = 'https://github.com/Acme/Orders/compare/main...feature%2Fremote-card'
  const newPrUrl = `${compareUrl}?expand=1`
  assert.ok(remoteCardText.includes(compareUrl), remoteCardText)
  assert.ok(remoteCardText.includes(newPrUrl), remoteCardText)
  assert.equal(githubRequests.length, 0, 'Git card must not contact GitHub automatically')

  const linkBlocks = remoteCard.locator('.mt-remote-link')
  assert.equal(await linkBlocks.count(), 2, 'compare and new PR link blocks should render')
  await linkBlocks.nth(0).getByRole('button', { name: '复制链接' }).click()
  await page.waitForFunction(() => window.__copiedText.length > 0)
  assert.equal(await page.evaluate(() => window.__copiedText), compareUrl)
  assert.equal(githubRequests.length, 0, 'copying a link must not contact GitHub')

  await linkBlocks.nth(0).getByRole('button', { name: '打开页面' }).click()
  const opened = await page.evaluate(() => window.__openedUrls)
  assert.equal(opened.length, 1)
  assert.equal(opened[0].url, compareUrl)
  assert.equal(opened[0].target, '_blank')
  assert.equal(githubRequests.length, 0, 'opening via window.open stub must not hit network')

  // ---- 2. Git workbench local-only card when no remote exists.
  await page.goto(`/#/conversations/${localConversation.id}`, { waitUntil: 'domcontentloaded' })
  await page.locator('#doc').waitFor({ state: 'visible' })
  await openGitTab()
  const localCard = page.locator('section[aria-label="远端与 PR"]')
  await localCard.waitFor({ state: 'visible' })
  await page.waitForFunction(
    () => {
      const card = document.querySelector('section[aria-label="远端与 PR"]')
      return Boolean(card?.textContent?.includes('仅本地仓库，未配置远端'))
    },
    null,
    { timeout: 25_000 },
  )
  const localText = await localCard.innerText()
  assert.ok(localText.includes('仅本地仓库，未配置远端'), localText)
  assert.equal(await localCard.locator('.mt-remote-link').count(), 0, 'no PR links without remote')

  // ---- 3. Review handoff card/pack pulls the same real remote info.
  await page.goto(`/#/conversations/${remoteConversation.id}`, { waitUntil: 'domcontentloaded' })
  await page.locator('#doc').waitFor({ state: 'visible' })
  const reviewButton = page.locator('#doc .conv-switch-btn').filter({ hasText: '评审' }).first()
  await reviewButton.waitFor({ state: 'visible' })
  await reviewButton.click()
  const handoffCard = page.locator('.ev-handoff-card')
  await handoffCard.waitFor({ state: 'visible' })
  await page.waitForFunction(
    () => {
      const card = document.querySelector('.ev-handoff-card')
      return Boolean(card?.querySelector('.ev-handoff-remote'))
    },
    null,
    { timeout: 25_000 },
  )
  const handoffRemote = handoffCard.locator('.ev-handoff-remote')
  const handoffRemoteText = await handoffRemote.innerText()
  assert.ok(handoffRemoteText.includes('https://github.com/Acme/Orders.git'), handoffRemoteText)
  assert.ok(handoffRemoteText.includes('GitHub'), handoffRemoteText)
  assert.ok(handoffRemoteText.includes('origin/main'), handoffRemoteText)
  assert.ok(handoffRemoteText.includes('领先 2'), handoffRemoteText)
  assert.ok(handoffRemoteText.includes('落后 1'), handoffRemoteText)
  assert.ok(!handoffRemoteText.includes('ghp_browser_secret'), handoffRemoteText)
  assert.ok(!handoffRemoteText.includes('browserSecret'), handoffRemoteText)
  assert.ok(!handoffRemoteText.includes('alice'), handoffRemoteText)
  const handoffLinks = await handoffRemote.locator('a').evaluateAll((nodes) =>
    nodes.map((node) => node.getAttribute('href')),
  )
  assert.ok(handoffLinks.includes(compareUrl), handoffLinks.join(','))
  assert.ok(handoffLinks.includes(newPrUrl), handoffLinks.join(','))
  assert.equal(githubRequests.length, 0, 'Handoff card must not fetch GitHub on render')

  const preview = handoffCard.locator('.ev-handoff-preview')
  await preview.locator('summary').click()
  const markdown = await preview.locator('pre').textContent()
  assert.ok(markdown.includes('https://github.com/Acme/Orders.git'))
  assert.ok(markdown.includes(compareUrl))
  assert.ok(markdown.includes(newPrUrl))
  assert.ok(markdown.includes('签收不推送'))
  assert.ok(markdown.includes('未联网 fetch'))
  assert.ok(markdown.includes('不代表 PR 已存在'))
  assert.ok(!markdown.includes('ghp_browser_secret'))
  assert.ok(!markdown.includes('browserSecret'))
  assert.ok(!markdown.includes('alice'))
  assert.ok(!/pull\/\d+/.test(markdown), 'markdown must not invent PR numbers')
  assert.equal(githubRequests.length, 0, 'expanding the handoff preview must not contact GitHub')

  // ---- 4. Local-only handoff card states there is no remote.
  await page.goto(`/#/conversations/${localConversation.id}`, { waitUntil: 'domcontentloaded' })
  await page.locator('#doc').waitFor({ state: 'visible' })
  const localReview = page.locator('#doc .conv-switch-btn').filter({ hasText: '评审' }).first()
  await localReview.waitFor({ state: 'visible' })
  await localReview.click()
  const localHandoff = page.locator('.ev-handoff-card')
  await localHandoff.waitFor({ state: 'visible' })
  await page.waitForFunction(
    () => {
      const card = document.querySelector('.ev-handoff-card')
      return Boolean(card?.textContent?.includes('仅本地仓库，未配置远端'))
    },
    null,
    { timeout: 25_000 },
  )
  const localHandoffText = await localHandoff.innerText()
  assert.ok(localHandoffText.includes('仅本地仓库，未配置远端'), localHandoffText)
  assert.ok(!localHandoffText.includes('compare/main...'), localHandoffText)

  // ---- 5. Narrow 390px + reduced-motion context still shows the card cleanly.
  const narrow = await browser.newContext({
    baseURL: server.baseUrl,
    viewport: { width: 390, height: 844 },
    reducedMotion: 'reduce',
  })
  const narrowPage = await narrow.newPage()
  narrowPage.setDefaultTimeout(25_000)
  await narrowPage.goto(`/#/conversations/${remoteConversation.id}`, {
    waitUntil: 'domcontentloaded',
  })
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
  const narrowCard = narrowPage.locator('section[aria-label="远端与 PR"]')
  await narrowCard.waitFor({ state: 'visible' })
  await narrowPage.waitForFunction(
    () => {
      const card = document.querySelector('section[aria-label="远端与 PR"]')
      return Boolean(card?.textContent?.includes('https://github.com/Acme/Orders.git'))
    },
    null,
    { timeout: 25_000 },
  )
  const overflow = await narrowPage.evaluate(() => ({
    doc: document.documentElement.scrollWidth,
    width: window.innerWidth,
    reduced: window.matchMedia('(prefers-reduced-motion: reduce)').matches,
  }))
  assert.equal(overflow.reduced, true, 'narrow context must honor reduced motion')
  assert.ok(
    overflow.doc <= overflow.width + 2,
    `remote card causes horizontal overflow: ${JSON.stringify(overflow)}`,
  )
  await narrow.close()

  assert.deepEqual(pageErrors, [], `page errors: ${pageErrors.join('\n')}`)
  console.log('[studio-git-remote-handoff] browser verification passed')
} finally {
  await browser?.close().catch(() => {})
  if (server?.child) await stopRelay(server.child).catch(() => {})
  try {
    if (existsSync(root) && root.startsWith(realpathSync.native(tmpdir()))) {
      rmSync(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 })
    }
  } catch {
    // Best-effort cleanup of the test scratch directory.
  }
}
