// Eighth desktop polish pass: replay/archive card hierarchy, direct recovery
// review focus, resolved recovery truthfulness, and single-primary generation
// progress feedback.
//
// Run after `npm run build`:
//   node tests/e2e/studio-polish-phase8.mjs
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {
  apiFactory,
  launchBrowser,
  makeRepo,
  makeRoot,
  ok,
  removeRoot,
  startRelay,
  stopRelay,
} from '../ui/lib/harness.mjs'

const root = makeRoot('relay-ui')
const artifactDir = path.resolve('artifacts/desktop')
let server = null
let browser = null
let context = null
const errors = []

const CONVERSATION_ID = 'CONV-PHASE8'
const ATTEMPT_ID = 'ATT-PHASE8-RECOVERY'
const GENERATION_ID = 'GEN-PHASE8'
const REPLY_ITEM_ID = 'ITEM-PHASE8-REPLY'
const DELIVERY_ID = 'DEL-PHASE8'
const REVIEW_NOTE_ID = 'NOTE-PHASE8'

function buildAttempt(projectId, conversationId, resolved = false) {
  return {
    id: ATTEMPT_ID,
    conversationId,
    runId: 'RUN-PHASE8',
    attemptNo: 3,
    projectId,
    outcome: 'failed',
    baseCommit: 'a'.repeat(40),
    headCommit: 'b'.repeat(40),
    harness: 'PI',
    recoveryState: 'unknown',
    recoveryReviewState: resolved ? 'resolved' : 'unreviewed',
    recoveryRevision: resolved ? 3 : 2,
    startedAt: '2026-12-28T10:00:00.000Z',
    endedAt: '2026-12-28T10:04:00.000Z',
  }
}

function buildPlan(project, conversationId, resolved = false) {
  const attempt = buildAttempt(project.id, conversationId, resolved)
  return {
    id: 'PLN-PHASE8',
    version: 2,
    state: 'executing',
    summary: '修复入口并核对中断的执行尝试',
    digest: '8'.repeat(64),
    createdAt: '2026-12-28T09:30:00.000Z',
    authorized: true,
    authorizationId: 'AUTH-PHASE8',
    authorizedAt: '2026-12-28T09:35:00.000Z',
    steps: [
      {
        id: 'STEP-PHASE8',
        projectId: project.id,
        projectCode: project.code,
        title: '修复入口并核对恢复状态',
        description: '核对中断前保留的改动，再继续执行。',
        acceptance: ['确认中断前改动是否保留'],
        access: 'write',
        state: resolved ? 'completed' : 'blocked',
        acceptanceState: resolved ? 'accepted' : 'pending',
        acceptanceNote: '',
        orderIndex: 0,
        dependsOn: [],
        attemptId: attempt.id,
        blockedBy: resolved
          ? []
          : [
              {
                reason: '执行结果未知，需先核对恢复状态。',
                sourceId: attempt.id,
                resolveWhen: '在评审页完成恢复核对。',
              },
            ],
      },
    ],
  }
}

function decorateRecoveryProjection(payload, project, resolved) {
  const data = payload.data
  const conversationId = data.conversation?.id ?? CONVERSATION_ID
  const attempt = buildAttempt(project.id, conversationId, resolved)
  data.plan = buildPlan(project, conversationId, resolved)
  data.phase = 'execute'
  data.phaseLabel = resolved ? '验收' : '执行'
  data.attempts = [attempt]
  data.activeAttemptIds = []
  data.activeHoldId = null
  data.dispatchControl = null
  data.decisions = []
  data.currentDelivery = null
  data.deliveries = []
  data.deliveryDecisions = []
  data.deliveryGate = {
    enabled: false,
    blockers: [],
    reportSeq: 0,
    actionId: null,
  }
  data.recovery = [
    {
      attempt,
      records: resolved
        ? [
            {
              id: 'REC-PHASE8',
              conversationId,
              kind: 'attempt_recovery',
              subjectId: ATTEMPT_ID,
              subjectRevision: 3,
              result: 'changes_preserved',
              note: '已检查工作树，保留了中断前产生的改动。',
              evidenceRefs: [],
              actor: 'user',
              createdAt: '2026-12-28T10:08:00.000Z',
            },
          ]
        : [],
    },
  ]
}

function decorateStatusProjection(payload, project, mode) {
  const data = payload.data
  const archived = mode === 'archived'
  const replaying = mode === 'replay'
  const conversationId = data.conversation?.id ?? CONVERSATION_ID
  const attempt = buildAttempt(project.id, conversationId)
  data.conversation.state = archived ? 'archived' : 'active'
  data.plan = null
  data.currentDelivery = null
  data.deliveries = []
  data.deliveryDecisions = []
  data.deliveryGate = {
    enabled: false,
    blockers: [],
    reportSeq: 0,
    actionId: null,
  }
  data.retryableJobs = []
  data.activeHoldId = null
  data.dispatchControl = null
  data.decisions = replaying
    ? [
        {
          id: 'DEC-PHASE8',
          kind: 'approval',
          targetId: 'TARGET-PHASE8',
          title: '确认发布策略',
          projectCode: project.code,
          blocking: true,
          state: 'pending',
        },
      ]
    : []
  data.recovery = replaying
    ? [
        {
          attempt,
          records: [],
        },
      ]
    : []
  data.items = []
  data.replay = replaying
    ? {
        mode: 'replay',
        cursor: 7,
        asOf: '2026-12-28T10:30:00.000Z',
        coverage: 'complete',
        latestCursor: 9,
        snapshots: [
          {
            cursor: 7,
            label: '执行前快照',
            createdAt: '2026-12-28T10:30:00.000Z',
          },
        ],
      }
    : {
        mode: 'live',
        cursor: null,
        asOf: '2026-12-28T10:40:00.000Z',
        coverage: 'complete',
        latestCursor: null,
        snapshots: [],
      }
  data.capabilities = {
    ...(data.capabilities ?? {}),
    canEdit: false,
    canSend: false,
    canStop: false,
    canPause: false,
    canResume: false,
    canCancel: false,
  }
  if (archived) {
    delete data.capabilities.reason
  } else {
    data.capabilities.reason = '历史回放 · 只读'
  }
}

function decorateGenerationProjection(payload, project, mode) {
  const data = payload.data
  const conversationId = data.conversation?.id ?? CONVERSATION_ID
  const state = mode === 'stopping' ? 'stopping' : 'streaming'
  const body = mode === 'streaming' || mode === 'stopping' ? '这是一段正在生成的回答。' : ''
  const reasoning = mode === 'thinking' ? '正在分析任务约束与恢复路径。' : ''
  const generation = {
    id: GENERATION_ID,
    turnId: 'TURN-PHASE8',
    itemId: REPLY_ITEM_ID,
    retryOf: null,
    revision: 2,
    state,
    startedAt: '2026-12-28T10:50:00.000Z',
    endedAt: null,
    usage: {
      inputTokens: null,
      outputTokens: null,
      cachedInputTokens: null,
      generationMs: null,
      contextWindow: null,
      source: 'unknown',
    },
    error: null,
  }
  data.conversation.state = 'active'
  data.plan = null
  data.decisions = []
  data.recovery = []
  data.currentDelivery = null
  data.deliveries = []
  data.deliveryDecisions = []
  data.deliveryGate = {
    enabled: false,
    blockers: [],
    reportSeq: 0,
    actionId: null,
  }
  data.replay = {
    mode: 'live',
    cursor: null,
    asOf: '2026-12-28T10:50:00.000Z',
    coverage: 'complete',
    latestCursor: null,
    snapshots: [],
  }
  data.capabilities = {
    ...(data.capabilities ?? {}),
    canEdit: true,
    canSend: true,
    canStop: true,
    canPause: true,
    canResume: true,
    canCancel: true,
    reason: '',
  }
  data.studio = {
    ...(data.studio ?? {}),
    protocol: 1,
    activeGeneration: generation,
    latestGeneration: generation,
    latestTurnId: 'TURN-PHASE8',
    canReply: true,
    canTask: true,
    canAttachProjects: true,
    canRegenerate: false,
    canStopGeneration: true,
    pendingReasons: [],
    permissions: [],
    planScope: null,
  }
  data.items = [
    {
      id: REPLY_ITEM_ID,
      conversationId,
      seq: 2,
      kind: 'message',
      sourceType: 'studio_reply',
      sourceId: GENERATION_ID,
      sourceKey: `reply:${GENERATION_ID}`,
      authorRef: 'target:model:mdl-chat',
      body,
      payload: {
        generationId: GENERATION_ID,
        state,
        ...(reasoning ? { reasoning } : {}),
      },
      itemRevision: 1,
      createdAt: '2026-12-28T10:50:01.000Z',
      updatedAt: '2026-12-28T10:50:01.000Z',
    },
  ]
  data.itemHighWater = 2
  data.itemsHasMore = false
  data.activeAttemptIds = []
  data.members = data.members?.length
    ? data.members
    : [
        {
          id: 'MEMBER-PHASE8',
          projectId: project.id,
          projectCode: project.code,
        },
      ]
}

function decorateReviewProjection(payload, project) {
  const data = payload.data
  const conversationId = data.conversation?.id ?? CONVERSATION_ID
  const attempt = buildAttempt(project.id, conversationId, true)
  const delivery = {
    id: DELIVERY_ID,
    conversationId,
    episode: 1,
    revision: 1,
    planId: 'PLN-PHASE8',
    planVersion: 2,
    state: 'pending',
    digest: 'd'.repeat(64),
    reportSeq: 7,
    actionId: 'ACT-PHASE8',
    createdAt: '2026-12-28T11:10:00.000Z',
    updatedAt: '2026-12-28T11:10:00.000Z',
    evidence: {
      goal: '验证评审页能够先呈现阻塞项，并让用户直达对应证据。',
      planSummary: '整理交付评审的优先处理顺序',
      verification: {
        passed: 2,
        failed: 1,
        checks: [
          { name: '类型检查', passed: true, detail: 'tsc --noEmit' },
          { name: '构建', passed: true, detail: 'vite build' },
          { name: '交互回归', passed: false, detail: '批注跳转尚未确认' },
        ],
      },
      steps: [
        {
          stepId: 'STEP-PHASE8',
          projectId: project.id,
          projectCode: project.code,
          attemptId: attempt.id,
          title: '整理交付评审的优先处理顺序',
          description: '将门禁、批注和验证失败放在同一处摘要中。',
          access: 'write',
          acceptanceState: 'accepted',
          files: [
            {
              path: 'frontend/src/studio/views/ReviewView.tsx',
              status: 'modified',
              additions: 42,
              deletions: 8,
            },
          ],
          tests: [{ summary: '前端单元测试', passed: 18, failed: 1, total: 19 }],
        },
      ],
      contracts: [],
    },
  }

  data.conversation.state = 'active'
  data.plan = buildPlan(project, conversationId, true)
  data.phase = 'review'
  data.phaseLabel = '交付评审'
  data.attempts = [attempt]
  data.activeAttemptIds = []
  data.activeHoldId = null
  data.dispatchControl = null
  data.decisions = []
  data.recovery = []
  data.currentDelivery = delivery
  data.deliveries = [delivery]
  data.deliveryDecisions = []
  data.deliveryGate = {
    enabled: true,
    blockers: ['验证仍有 1 项失败，需先核对失败原因。'],
    reportSeq: 7,
    actionId: 'ACT-PHASE8',
  }
  delete data.jointTest
  data.capabilities = {
    ...(data.capabilities ?? {}),
    canEdit: true,
    canSend: true,
    canStop: true,
    canPause: true,
    canResume: true,
    canCancel: true,
    reason: '',
  }
}

async function newPage() {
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

async function closePage(page) {
  await page.unrouteAll({ behavior: 'ignoreErrors' })
  await page.close()
}

async function openConversation(page, conversationId) {
  await page.goto(`/#/conversations/${encodeURIComponent(conversationId)}`, {
    waitUntil: 'domcontentloaded',
  })
  await page.locator('.conv-doc').waitFor({ state: 'visible' })
}

async function installProjectionRoute(page, conversationId, mutate) {
  await page.route(
    `**/api/v1/conversations/${encodeURIComponent(conversationId)}`,
    async (route) => {
      if (route.request().method() !== 'GET') {
        await route.continue()
        return
      }
      const response = await route.fetch()
      const payload = await response.json()
      mutate(payload)
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(payload),
      })
    },
  )
}

async function installReviewNotesRoute(page, conversationId, project) {
  const note = {
    id: REVIEW_NOTE_ID,
    conversationId,
    projectId: project.id,
    attemptId: ATTEMPT_ID,
    commit: 'b'.repeat(40),
    path: 'frontend/src/studio/views/ReviewView.tsx',
    side: 'new',
    startLine: 12,
    endLine: 12,
    patchHash: 'e'.repeat(64),
    body: '请让“先处理”里的批注数量与当前未解决项保持一致。',
    state: 'open',
    createdAt: '2026-12-28T11:05:00.000Z',
    updatedAt: '2026-12-28T11:05:00.000Z',
    currentPatchHash: 'f'.repeat(64),
    stale: true,
    staleReason: '文件在上次批注后发生了变化',
  }
  await page.route(
    `**/api/v1/studio/conversations/${encodeURIComponent(conversationId)}/review-notes*`,
    async (route) => {
      if (route.request().method() !== 'GET') {
        await route.continue()
        return
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          data: {
            conversationId,
            notes: [note],
            summary: {
              total: 1,
              unresolved: 1,
              resolved: 0,
              stale: 1,
            },
          },
        }),
      })
    },
  )
}

async function main() {
  fs.mkdirSync(artifactDir, { recursive: true })
  server = await startRelay({ root, fakeHarnesses: true })
  const api = apiFactory(server)

  const repo = makeRepo(root, 'phase8-web-repo')
  const project = ok(
    await api('POST', '/projects', {
      code: 'WEB',
      name: 'Phase 8 Web',
      path: repo,
      allowedHarnesses: ['PI'],
    }),
    'create phase 8 project',
  ).project

  const created = ok(
    await api('POST', '/studio/conversations', {}),
    'create phase 8 conversation',
  ).conversation
  const attached = ok(
    await api('POST', `/studio/conversations/${created.id}/projects`, {
      expectedConversationRevision: created.revision,
      projectIds: [project.id],
      purpose: 'Phase 8 recovery and replay verification',
    }),
    'attach phase 8 project',
  ).conversation
  const conversationId = attached.id

  browser = await launchBrowser(false)
  context = await browser.newContext({
    baseURL: server.baseUrl,
    viewport: { width: 1440, height: 900 },
  })

  // -------------------------------------------------------------------------
  // 1. Blocked plan step jumps directly to and focuses its recovery form.
  // -------------------------------------------------------------------------
  {
    const page = await newPage()
    await installProjectionRoute(page, conversationId, (payload) => {
      decorateRecoveryProjection(payload, project, false)
    })

    await openConversation(page, conversationId)
    await page.getByRole('button', { name: '计划 · 步骤与授权' }).click()
    const step = page.locator('.ev-step--blocked')
    await step.waitFor({ state: 'visible' })
    assert.match(await step.innerText(), /恢复核对 · 待核对/)
    assert.doesNotMatch(await step.innerText(), /恢复 · unknown/)

    const recoveryJump = step.getByRole('button', { name: '核对 WEB #3' })
    assert.equal(await recoveryJump.count(), 1)
    await recoveryJump.click()

    const review = page.locator('[data-view="review"]')
    await review.waitFor({ state: 'visible' })
    const recoveryItem = page.locator(
      `[data-recovery-attempt-id="${ATTEMPT_ID}"]`,
    )
    await recoveryItem.waitFor({ state: 'visible' })
    await page.waitForFunction(
      (attemptId) => {
        const item = document.querySelector(`[data-recovery-attempt-id="${attemptId}"]`)
        return item?.contains(document.activeElement) ?? false
      },
      ATTEMPT_ID,
    )

    assert.equal(
      await review.evaluate((node) => node.firstElementChild?.classList.contains('ev-review-todos')),
      true,
    )
    assert.equal(
      await page.evaluate(
        () => document.activeElement?.tagName.toLowerCase(),
      ),
      'select',
    )
    assert.equal(await recoveryItem.evaluate((node) => node.classList.contains('is-focus-target')), true)
    assert.match(
      await recoveryItem.evaluate((node) => getComputedStyle(node).animationName),
      /ev-recovery-focus/,
    )
    const box = await recoveryItem.boundingBox()
    assert.ok(box)
    assert.ok(box.y >= 70 && box.y + box.height <= 820, JSON.stringify(box))
    await page.screenshot({
      path: path.join(artifactDir, 'polish-phase8-plan-recovery-focus-1440.png'),
    })
    await closePage(page)
  }

  // -------------------------------------------------------------------------
  // 2. A resolved recovery has one truthful primary status. The original
  //    incident remains as history, not as a competing warning badge.
  // -------------------------------------------------------------------------
  {
    const page = await newPage()
    await installProjectionRoute(page, conversationId, (payload) => {
      decorateRecoveryProjection(payload, project, true)
    })

    await openConversation(page, conversationId)
    await page.getByRole('button', { name: '评审 · 交付与签收' }).click()
    await page.locator('[data-view="review"]').waitFor({ state: 'visible' })
    const recoveryItem = page.locator(
      `[data-recovery-attempt-id="${ATTEMPT_ID}"]`,
    )
    await recoveryItem.waitFor({ state: 'visible' })
    assert.match(await recoveryItem.getAttribute('class'), /is-resolved/)
    assert.equal(await recoveryItem.locator('.ev-recovery-head .ev-badge').count(), 1)
    assert.equal(
      await recoveryItem.locator('.ev-recovery-head .ev-badge').textContent(),
      '已核对 · 已保留改动',
    )
    const itemText = await recoveryItem.innerText()
    assert.match(itemText, /状态未知发生于恢复前/)
    assert.match(itemText, /保留改动/)
    assert.doesNotMatch(
      await recoveryItem.locator('.ev-recovery-head').innerText(),
      /状态未知/,
    )
    await page.screenshot({
      path: path.join(artifactDir, 'polish-phase8-recovery-resolved-1440.png'),
    })
    await closePage(page)
  }

  // -------------------------------------------------------------------------
  // 3. Review work puts blockers in a compact priority strip. Jumping to a
  //    Diff note focuses the target card, keeps notes ahead of handoff details,
  //    and switches to instant scrolling when reduced motion is requested.
  // -------------------------------------------------------------------------
  {
    const page = await newPage()
    await installProjectionRoute(page, conversationId, (payload) => {
      decorateReviewProjection(payload, project)
    })
    await installReviewNotesRoute(page, conversationId, project)

    await openConversation(page, conversationId)
    await page.getByRole('button', { name: '评审 · 交付与签收' }).click()
    await page.locator('[data-view="review"]').waitFor({ state: 'visible' })

    const priority = page.locator('.ev-review-priority')
    await priority.waitFor({ state: 'visible' })
    const priorityButtons = priority.locator('.ev-review-priority-list button')
    await priority.getByRole('button', { name: /Diff 批注/ }).waitFor({ state: 'visible' })
    assert.equal(await priorityButtons.count(), 3)
    assert.match(await priorityButtons.nth(0).innerText(), /交付门禁\s*1 项阻塞/)
    assert.match(
      await priorityButtons.nth(1).innerText(),
      /Diff 批注\s*1 条未解决 · 1 条已过期/,
    )
    assert.match(await priorityButtons.nth(2).innerText(), /验证结果\s*1 项失败/)

    const notesAnchor = page
      .locator('.ev-review-anchor')
      .filter({ has: page.locator('.ev-notes-card') })
    const handoff = page.locator('.ev-handoff-card')
    await notesAnchor.waitFor({ state: 'visible' })
    await handoff.waitFor({ state: 'visible' })
    assert.equal(
      await notesAnchor.evaluate(
        (node, selector) => {
          const next = document.querySelector(selector)
          return Boolean(
            next && node.compareDocumentPosition(next) & Node.DOCUMENT_POSITION_FOLLOWING,
          )
        },
        '.ev-handoff-card',
      ),
      true,
    )
    assert.equal(await page.locator('.ev-review-todos').count(), 0)
    assert.equal(await page.locator('.ev-review-quiet-line').count(), 1)

    await page.evaluate(() => {
      const original = Element.prototype.scrollIntoView
      Element.prototype.scrollIntoView = function (options) {
        window.__phase8ScrollOptions = options
        return original.call(this, options)
      }
      window.__phase8ScrollOptions = null
    })

    await priorityButtons.nth(1).click()
    await page.waitForFunction(
      () => window.__phase8ScrollOptions?.behavior === 'smooth',
    )
    assert.equal(
      await notesAnchor.evaluate(
        (node) => node === document.activeElement || node.contains(document.activeElement),
      ),
      true,
    )
    assert.equal(
      await notesAnchor.evaluate((node) => getComputedStyle(node).outlineStyle),
      'solid',
    )
    await page.screenshot({
      path: path.join(artifactDir, 'polish-phase8-review-priority-1440.png'),
    })

    await page.evaluate(() => {
      document.documentElement.setAttribute('data-reduce-motion', '')
      window.__phase8ScrollOptions = null
    })
    await priorityButtons.nth(1).click()
    await page.waitForFunction(
      () => window.__phase8ScrollOptions?.behavior === 'auto',
    )
    assert.equal(
      await priorityButtons
        .nth(1)
        .locator('svg')
        .last()
        .evaluate((node) => getComputedStyle(node).transitionProperty),
      'none',
    )
    await priorityButtons.nth(1).hover()
    assert.equal(
      await priorityButtons
        .nth(1)
        .locator('svg')
        .last()
        .evaluate((node) => getComputedStyle(node).transform),
      'none',
    )
    await closePage(page)
  }

  // -------------------------------------------------------------------------
  // 4. Replay cards keep time first, fold technical cursor/coverage details,
  //    and use read-only action labels. Archived cards expose a direct new
  //    draft action with explicit history-copy expectations.
  // -------------------------------------------------------------------------
  {
    const page = await newPage()
    let mode = 'replay'
    await installProjectionRoute(page, conversationId, (payload) => {
      decorateStatusProjection(payload, project, mode)
    })

    await openConversation(page, conversationId)
    const replayCard = page.locator('.conv-card').filter({ hasText: '历史回放 · 只读' })
    await replayCard.waitFor({ state: 'visible' })
    const replayMain = await replayCard.innerText()
    assert.match(replayMain, /快照时间/)
    assert.doesNotMatch(replayMain, /游标 7|覆盖完整|回放期间关闭输入/)
    await replayCard.locator('.conv-card-tech > summary').click()
    const replayDetail = await replayCard.locator('.conv-card-tech').innerText()
    assert.match(replayDetail, /回放游标\s*7/)
    assert.match(replayDetail, /覆盖范围\s*完整/)

    const toggle = page.locator('.conv-cards-toggle')
    if ((await toggle.count()) > 0) await toggle.click()
    assert.equal(await page.getByRole('button', { name: '查看当时的决定' }).count(), 1)
    assert.equal(await page.getByRole('button', { name: '查看当时的核对记录' }).count(), 1)
    assert.equal(await page.getByRole('button', { name: '前往评审处理' }).count(), 0)
    assert.equal(await page.getByRole('button', { name: '前往评审核对' }).count(), 0)
    await page.screenshot({
      path: path.join(artifactDir, 'polish-phase8-replay-cards-1440.png'),
    })

    mode = 'archived'
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.locator('.conv-doc').waitFor({ state: 'visible' })
    const archivedCard = page.locator('.conv-card').filter({ hasText: '会话已归档 · 只读' })
    await archivedCard.waitFor({ state: 'visible' })
    const archivedText = await archivedCard.innerText()
    assert.match(archivedText, /不会自动带入当前内容/)
    const newDraftButton = archivedCard.getByRole('button', { name: '新建会话继续' })
    assert.equal(await newDraftButton.count(), 1)
    await page.screenshot({
      path: path.join(artifactDir, 'polish-phase8-archived-card-1440.png'),
    })
    await newDraftButton.click()
    await page.locator('#message').waitFor({ state: 'visible' })
    assert.match(page.url(), /#\/conversations\/?$/)
    assert.equal(await page.locator('.conv-card').filter({ hasText: '会话已归档' }).count(), 0)
    await closePage(page)
  }

  // -------------------------------------------------------------------------
  // 5. Generation has one primary spinner in the generation bar. Inline
  //    waiting/stopping copy stays, while duplicate spinners and the stopping
  //    caret are removed. Reduced motion freezes the remaining animations.
  // -------------------------------------------------------------------------
  {
    const page = await newPage()
    let mode = 'streaming'
    await installProjectionRoute(page, conversationId, (payload) => {
      decorateGenerationProjection(payload, project, mode)
    })

    await openConversation(page, conversationId)
    await page.locator('.conv-genbar--active').waitFor({ state: 'visible' })
    const reply = page.locator('.conv-reply')
    await reply.waitFor({ state: 'visible' })
    assert.equal(await page.locator('.conv-genbar .spinner').count(), 1)
    assert.equal(await reply.locator('.spinner').count(), 0)
    assert.equal(await reply.locator('.conv-caret').count(), 1)
    assert.match(
      await reply.locator('.conv-caret').evaluate((node) => getComputedStyle(node).animationName),
      /conv-blink/,
    )
    await page.evaluate(() =>
      document.documentElement.setAttribute('data-reduce-motion', ''),
    )
    assert.equal(
      await reply.locator('.conv-caret').evaluate((node) => getComputedStyle(node).animationName),
      'none',
    )
    assert.equal(
      await page.locator('.conv-genbar .spinner').evaluate(
        (node) => getComputedStyle(node).animationName,
      ),
      'none',
    )
    await page.evaluate(() =>
      document.documentElement.removeAttribute('data-reduce-motion'),
    )

    mode = 'stopping'
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.locator('.conv-genbar--active').waitFor({ state: 'visible' })
    await reply.waitFor({ state: 'visible' })
    assert.equal(await page.locator('.conv-genbar .spinner').count(), 1)
    assert.equal(await reply.locator('.spinner').count(), 0)
    assert.equal(await reply.locator('.conv-caret').count(), 0)
    assert.match(await reply.locator('.conv-stream-note').innerText(), /正在停止/)

    mode = 'empty'
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.locator('.conv-genbar--active').waitFor({ state: 'visible' })
    await reply.waitFor({ state: 'visible' })
    assert.equal(await page.locator('.conv-genbar .spinner').count(), 1)
    assert.equal(await reply.locator('.spinner').count(), 0)
    assert.match(await reply.locator('.conv-stream-note').innerText(), /正在思考/)

    mode = 'thinking'
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.locator('.conv-genbar--active').waitFor({ state: 'visible' })
    await reply.waitFor({ state: 'visible' })
    const thinking = reply.locator('.conv-thinking.is-active')
    await thinking.waitFor({ state: 'visible' })
    assert.equal(await page.locator('.conv-genbar .spinner').count(), 1)
    assert.equal(await thinking.locator('.spinner').count(), 0)
    await page.screenshot({
      path: path.join(artifactDir, 'polish-phase8-generation-thinking-1440.png'),
    })
    await closePage(page)
  }

  assert.deepEqual(errors, [])
  console.log('[studio-polish-phase8] browser verification passed')
}

main()
  .catch((error) => {
    console.error('[studio-polish-phase8] FAILED:', error)
    if (errors.length) {
      console.error('[studio-polish-phase8] page errors:', JSON.stringify(errors))
    }
    process.exitCode = 1
  })
  .finally(async () => {
    try {
      await context?.close()
    } catch {
      // ignore cleanup failures
    }
    try {
      await browser?.close()
    } catch {
      // ignore cleanup failures
    }
    try {
      if (server) await stopRelay(server.child)
    } catch (error) {
      console.error('[studio-polish-phase8] cleanup warning:', error)
    }
    try {
      await removeRoot(root)
    } catch (error) {
      console.error('[studio-polish-phase8] cleanup warning:', error)
    }
  })
