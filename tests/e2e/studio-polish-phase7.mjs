// Seventh desktop polish pass: plan scope disclosure, authorization feedback,
// return receipts, progress truthfulness, and terminal run-state presentation.
//
// Run after `npm run build`:
//   node tests/e2e/studio-polish-phase7.mjs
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

const PLAN_ID = 'PLN-PHASE7-01'
const PLAN_VERSION = 3
const PLAN_DIGEST = '7'.repeat(64)
const RETURN_REASON = '请补充退款回调的幂等边界调查。'
const ALPHA_PATHS = Array.from(
  { length: 8 },
  (_, index) => `src/alpha-${String(index + 1).padStart(2, '0')}.ts`,
)
const BETA_PATHS = ['src/beta-entry.ts', 'src/beta-policy.ts']

function buildPlan(projects, mode = 'pending') {
  const [alpha, beta, readOnly] = projects
  const authorized = mode === 'authorized' || mode === 'empty-running'
  const state =
    mode === 'returned'
      ? 'superseded'
      : mode === 'authorized'
        ? 'authorized'
        : mode === 'empty-running'
          ? 'executing'
          : 'proposed'
  const running = mode !== 'empty-running'
  const steps = [
    {
      id: 'STEP-P7-1',
      projectId: alpha.id,
      projectCode: alpha.code,
      title: '核对并更新入口',
      description: '读取现有入口，再按已声明范围更新实现。',
      acceptance: ['只改动已列出的 Alpha 文件'],
      access: 'write',
      state: running ? 'completed' : 'pending',
      acceptanceState: running ? 'accepted' : 'pending',
      acceptanceNote: running ? '已核对改动范围。' : '',
      orderIndex: 0,
      dependsOn: [],
      attemptId: null,
      blockedBy: [],
    },
    {
      id: 'STEP-P7-2',
      projectId: beta.id,
      projectCode: beta.code,
      title: '同步策略实现',
      description: '让策略层与入口变更保持一致。',
      acceptance: ['策略文件通过类型检查', '保留现有错误返回'],
      access: 'write',
      state: running ? 'running' : 'pending',
      acceptanceState: 'pending',
      acceptanceNote: '',
      orderIndex: 1,
      dependsOn: ['STEP-P7-1'],
      attemptId: null,
      blockedBy: [],
    },
    {
      id: 'STEP-P7-3',
      projectId: readOnly.id,
      projectCode: readOnly.code,
      title: '核对只读依赖',
      description: '确认共享协议和只读依赖未受影响。',
      acceptance: ['记录核对结论'],
      access: 'read',
      state: 'pending',
      acceptanceState: 'pending',
      acceptanceNote: '',
      orderIndex: 2,
      dependsOn: ['STEP-P7-2'],
      attemptId: null,
      blockedBy: [],
    },
    {
      id: 'STEP-P7-4',
      projectId: alpha.id,
      projectCode: alpha.code,
      title: '执行回归检查',
      description: '运行只读回归并保留结果。',
      acceptance: ['回归结果可定位'],
      access: 'read',
      state: 'pending',
      acceptanceState: 'pending',
      acceptanceNote: '',
      orderIndex: 3,
      dependsOn: ['STEP-P7-2'],
      attemptId: null,
      blockedBy: [],
    },
  ]
  return {
    id: PLAN_ID,
    version: PLAN_VERSION,
    state,
    summary: '统一入口与策略层的权限核对流程',
    digest: PLAN_DIGEST,
    createdAt: '2026-12-28T10:00:00.000Z',
    authorized,
    ...(authorized
      ? {
          authorizationId: 'AUTH-PHASE7-001',
          authorizedAt: '2026-12-28T10:06:00.000Z',
        }
      : {}),
    steps,
  }
}

function decoratePlanProjection(payload, projects, mode) {
  const data = payload.data
  const [alpha, beta, readOnly] = projects
  data.plan = buildPlan(projects, mode)
  data.phase = 'plan'
  data.phaseLabel = '方案待审'
  data.studio = {
    ...data.studio,
    permissions: [
      {
        projectId: alpha.id,
        access: 'write',
        planId: PLAN_ID,
        allowedPaths: ALPHA_PATHS,
        reason: '仅允许修改方案中列出的 Alpha 文件',
      },
      {
        projectId: beta.id,
        access: 'write',
        planId: PLAN_ID,
        allowedPaths: BETA_PATHS,
        reason: '仅允许修改方案中列出的 Beta 文件',
      },
      {
        projectId: readOnly.id,
        access: 'read',
        planId: PLAN_ID,
        allowedPaths: [],
        reason: '只读核对，不写入文件',
      },
    ],
  }
  if (mode === 'returned') {
    const returnedAt = '2026-12-28T10:12:00.000Z'
    data.items = [
      ...(Array.isArray(data.items) ? data.items : []).filter(
        (item) => item?.payload?.returnedPlanId !== PLAN_ID,
      ),
      {
        id: 'ITEM-P7-PLAN-RETURNED',
        conversationId: data.conversation?.id ?? '',
        seq: 99,
        kind: 'plan',
        sourceType: 'plan_proposal',
        sourceId: PLAN_ID,
        sourceKey: `plan:${PLAN_ID}`,
        authorRef: 'system',
        body: `方案 v${PLAN_VERSION} 已退回只读调查：${RETURN_REASON}`,
        payload: {
          state: 'superseded',
          digest: PLAN_DIGEST,
          returnedReason: RETURN_REASON,
          returnedAt,
          returnedPlanId: PLAN_ID,
        },
        itemRevision: 1,
        createdAt: returnedAt,
        updatedAt: returnedAt,
      },
    ]
  }
}

function decorateRunProjection(payload, projects, mode) {
  const data = payload.data
  data.plan = null
  data.phase = 'execute'
  data.phaseLabel = '执行'
  if (mode === 'canceled') {
    data.conversation.state = 'canceled'
    data.attempts = []
    data.activeAttemptIds = []
    data.activeHoldId = null
    data.dispatchControl = null
    return
  }
  const attempt = {
    id: 'ATT-P7-ACTIVE',
    runId: 'RUN-P7',
    attemptNo: 1,
    projectId: projects[0].id,
    outcome: 'pending',
    baseCommit: 'a'.repeat(40),
    headCommit: null,
    harness: 'PI',
    startedAt: '2026-12-28T10:20:00.000Z',
    endedAt: null,
  }
  data.conversation.state = 'paused'
  data.attempts = [attempt]
  data.activeAttemptIds = [attempt.id]
  data.activeHoldId = 'HOLD-P7'
  data.dispatchControl = {
    id: 'HOLD-P7',
    action: 'hold',
    reason: '用户暂缓后续调度',
  }
}

function parseCssColor(value) {
  const rgb = value.match(
    /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?\s*\)$/i,
  )
  if (rgb) {
    return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3]), rgb[4] == null ? 1 : Number(rgb[4])]
  }
  const srgb = value.match(
    /^color\(\s*srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\s*\)$/i,
  )
  if (srgb) {
    return [
      Number(srgb[1]) * 255,
      Number(srgb[2]) * 255,
      Number(srgb[3]) * 255,
      srgb[4] == null ? 1 : Number(srgb[4]),
    ]
  }
  throw new Error(`Unsupported CSS color: ${value}`)
}

function luminance([red, green, blue]) {
  const channel = (value) => {
    const normalized = value / 255
    return normalized <= 0.03928
      ? normalized / 12.92
      : ((normalized + 0.055) / 1.055) ** 2.4
  }
  return channel(red) * 0.2126 + channel(green) * 0.7152 + channel(blue) * 0.0722
}

function contrastRatio(foreground, background) {
  const first = luminance(foreground)
  const second = luminance(background)
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05)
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

async function openPlan(page) {
  await page.getByRole('button', { name: '计划 · 步骤与授权' }).click()
  await page.locator('[data-view="plan"]').waitFor({ state: 'visible' })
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

async function main() {
  fs.mkdirSync(artifactDir, { recursive: true })
  server = await startRelay({ root, fakeHarnesses: true })
  const api = apiFactory(server)
  const projectSpecs = [
    ['P7A', 'Phase 7 Alpha', 'phase7-alpha'],
    ['P7B', 'Phase 7 Beta', 'phase7-beta'],
    ['P7R', 'Phase 7 Read', 'phase7-read'],
  ]
  const projects = []
  for (const [code, name, repoName] of projectSpecs) {
    const repo = makeRepo(root, repoName)
    const project = ok(
      await api('POST', '/projects', {
        code,
        name,
        path: repo,
        allowedHarnesses: ['PI'],
      }),
      `create ${code}`,
    ).project
    projects.push(project)
  }

  const created = ok(
    await api('POST', '/studio/conversations', {}),
    'create phase 7 conversation',
  ).conversation
  const attached = ok(
    await api('POST', `/studio/conversations/${created.id}/projects`, {
      expectedConversationRevision: created.revision,
      projectIds: projects.map((project) => project.id),
      purpose: 'Phase 7 plan and run-state verification',
    }),
    'attach phase 7 projects',
  ).conversation
  const conversationId = attached.id

  browser = await launchBrowser(false)
  context = await browser.newContext({
    baseURL: server.baseUrl,
    viewport: { width: 1440, height: 900 },
  })

  // -------------------------------------------------------------------------
  // 1-2. Scope disclosure, plan metadata, progress, contrast, keyboard focus,
  // authorization busy state, one inline error, and retry.
  // -------------------------------------------------------------------------
  {
    const page = await newPage()
    let planMode = 'pending'
    let authorizeCalls = 0
    let releaseFirstAuthorize
    let markFirstAuthorizeStarted
    const firstAuthorizeHold = new Promise((resolve) => {
      releaseFirstAuthorize = resolve
    })
    const firstAuthorizeStarted = new Promise((resolve) => {
      markFirstAuthorizeStarted = resolve
    })

    await installProjectionRoute(page, conversationId, (payload) => {
      decoratePlanProjection(payload, projects, planMode)
    })
    await page.route(
      `**/api/v1/conversations/${encodeURIComponent(conversationId)}/actions`,
      async (route) => {
        if (route.request().method() !== 'POST') {
          await route.continue()
          return
        }
        authorizeCalls += 1
        if (authorizeCalls === 1) {
          markFirstAuthorizeStarted()
          await firstAuthorizeHold
          await route.fulfill({
            status: 503,
            contentType: 'application/json',
            body: JSON.stringify({
              ok: false,
              error: {
                code: 'PLAN_LOCKED',
                message: '授权服务暂时不可用，请稍后重试。',
                messageEn: 'Authorization service is temporarily unavailable.',
              },
            }),
          })
          return
        }
        planMode = 'authorized'
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, data: { authorized: true } }),
        })
      },
    )

    await openConversation(page, conversationId)
    await openPlan(page)

    const scopeSummary = page.locator('.ev-plan-scope-summary strong')
    await scopeSummary.waitFor({ state: 'visible' })
    assert.equal(await scopeSummary.textContent(), '允许 2 个项目写入 10 个文件')
    assert.match(
      await page.locator('.ev-plan-scope-summary small').textContent(),
      /另有 1 个只读项目/,
    )
    assert.equal(await page.locator('.ev-plan-badges .ev-badge').count(), 1)
    assert.equal(await page.locator('.ev-plan-badges .ev-badge').textContent(), '待授权')
    assert.equal(await page.locator('.ev-grant').count(), 3)

    const alphaGrant = page.locator('.ev-grant').nth(0)
    assert.equal(await alphaGrant.locator('.ev-path-chips code').count(), 6)
    const pathToggle = alphaGrant.locator('.ev-path-toggle')
    await pathToggle.waitFor({ state: 'visible' })
    assert.equal(await pathToggle.textContent(), '查看其余 2 个文件')
    await pathToggle.focus()
    await page.keyboard.press('Enter')
    assert.equal(await pathToggle.getAttribute('aria-expanded'), 'true')
    assert.equal(await alphaGrant.locator('.ev-path-chips code').count(), 8)
    assert.match(await alphaGrant.textContent(), /src\/alpha-08\.ts/)
    assert.equal(await alphaGrant.getByRole('button', { name: '收起文件清单' }).count(), 1)

    const progress = page.locator('.ev-plan-progress .ev-progress')
    assert.equal(await progress.getAttribute('aria-valuenow'), '25')
    const progressState = await progress.locator('i').evaluate((node) => {
      const matrix = new DOMMatrix(getComputedStyle(node).transform)
      return {
        scale: matrix.a,
        animationName: getComputedStyle(node).animationName,
      }
    })
    assert.ok(Math.abs(progressState.scale - 0.25) < 0.01)
    assert.match(progressState.animationName, /ev-stripes/)

    const authorizeButton = page.locator('.ev-plan-actions .ev-btn--primary')
    const colors = await authorizeButton.evaluate((node) => {
      const style = getComputedStyle(node)
      return { foreground: style.color, background: style.backgroundColor }
    })
    assert.ok(
      contrastRatio(parseCssColor(colors.foreground), parseCssColor(colors.background)) >= 4.5,
      `primary authorization contrast: ${JSON.stringify(colors)}`,
    )
    const badgeFont = await page.locator('.ev-plan-badges .ev-badge').evaluate(
      (node) => getComputedStyle(node).fontSize,
    )
    assert.equal(badgeFont, '12px')
    const boundaryFont = await page.locator('.ev-grant-boundary.is-write').first().evaluate(
      (node) => getComputedStyle(node).fontSize,
    )
    assert.equal(boundaryFont, '12px')

    await page.locator('.ev-plan-meta > summary').click()
    const primaryMeta = await page.locator('.ev-plan-meta-primary').innerText()
    assert.match(primaryMeta, /方案版本/)
    assert.match(primaryMeta, /创建时间/)
    assert.ok(!primaryMeta.includes(PLAN_ID))
    assert.ok(!primaryMeta.includes(PLAN_DIGEST))
    await page.locator('.ev-plan-technical > summary').click()
    const technicalMeta = await page.locator('.ev-plan-technical').innerText()
    assert.match(technicalMeta, new RegExp(PLAN_ID))
    assert.match(technicalMeta, new RegExp(PLAN_DIGEST))
    await page.locator('.ev-plan-meta > summary').click()

    await page.locator('.ev-scope-link').click()
    await page.waitForFunction(
      () => document.activeElement?.classList.contains('ev-btn--primary'),
    )
    await page.keyboard.press('Shift+Tab')
    await page.keyboard.press('Tab')
    const focusRing = await authorizeButton.evaluate((node) => {
      const style = getComputedStyle(node)
      return {
        active: document.activeElement === node,
        width: style.outlineWidth,
        style: style.outlineStyle,
      }
    })
    assert.equal(focusRing.active, true)
    assert.equal(focusRing.width, '2px')
    assert.equal(focusRing.style, 'solid')

    await page.evaluate(() => window.scrollTo(0, 0))
    await page.waitForTimeout(220)
    await page.screenshot({
      path: path.join(artifactDir, 'polish-phase7-plan-scope-1440.png'),
    })

    await page.evaluate(() => document.documentElement.setAttribute('data-reduce-motion', ''))
    const reduced = await progress.locator('i').evaluate((node) => ({
      animationName: getComputedStyle(node).animationName,
    }))
    assert.equal(reduced.animationName, 'none')
    const reducedTransition = await authorizeButton.evaluate(
      (node) => getComputedStyle(node).transitionDuration,
    )
    assert.equal(reducedTransition, '0s')
    await page.evaluate(() => document.documentElement.removeAttribute('data-reduce-motion'))

    await authorizeButton.click()
    await firstAuthorizeStarted
    assert.equal(await authorizeButton.getAttribute('aria-busy'), 'true')
    assert.match(await authorizeButton.textContent(), /正在授权/)
    assert.equal(await authorizeButton.isDisabled(), true)
    assert.equal(
      await page.getByRole('button', { name: '退回补充调查' }).isDisabled(),
      true,
    )
    assert.match(await page.locator('.ev-plan-hint').textContent(), /正在授权方案 v3/)
    releaseFirstAuthorize()

    const planError = page.locator('.ev-plan-error')
    await planError.waitFor({ state: 'visible' })
    await page.waitForFunction(
      () => document.activeElement?.hasAttribute('data-plan-action-error'),
    )
    assert.match(await planError.textContent(), /未能授权方案/)
    assert.equal(
      await page.locator('.ev-plan-error__body > p').textContent(),
      '授权服务暂时不可用，请稍后重试。',
    )
    assert.equal(await planError.locator('details').evaluate((node) => node.open), false)
    assert.equal(await page.locator('.studio-toast').count(), 0)
    assert.equal(
      await page.getByRole('button', { name: '重新提交授权' }).count(),
      1,
    )
    await page.waitForFunction(() => {
      const error = document.querySelector('[data-plan-action-error]')
      const retry = Array.from(document.querySelectorAll('button')).find(
        (button) => button.textContent?.trim() === '重新提交授权',
      )
      if (!error || !retry) return false
      const errorRect = error.getBoundingClientRect()
      const retryRect = retry.getBoundingClientRect()
      return errorRect.top >= 88 && retryRect.bottom <= window.innerHeight - 140
    })
    await page.waitForTimeout(220)
    await page.screenshot({
      path: path.join(artifactDir, 'polish-phase7-plan-authorization-error-1440.png'),
    })

    await page.getByRole('button', { name: '重新提交授权' }).click()
    await page.getByText('已授权', { exact: true }).first().waitFor({ state: 'visible' })
    assert.equal(authorizeCalls, 2)
    assert.equal(await page.locator('.ev-plan-actions .ev-btn--primary').isDisabled(), true)
    assert.match(await page.locator('.studio-toast').textContent(), /方案已授权/)
    await closePage(page)
  }

  // -------------------------------------------------------------------------
  // 3. Return receipt replaces the action group and keeps the reason visible.
  // -------------------------------------------------------------------------
  {
    const page = await newPage()
    let planMode = 'pending'
    let returnCalls = 0
    let returnBody = null
    await installProjectionRoute(page, conversationId, (payload) => {
      decoratePlanProjection(payload, projects, planMode)
    })
    await page.route(
      `**/api/v1/studio/conversations/${encodeURIComponent(conversationId)}/plans/${encodeURIComponent(PLAN_ID)}/return`,
      async (route) => {
        if (route.request().method() !== 'POST') {
          await route.continue()
          return
        }
        returnCalls += 1
        returnBody = route.request().postDataJSON()
        planMode = 'returned'
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            data: {
              conversation: { id: conversationId, revision: 8 },
              returnedPlanId: PLAN_ID,
            },
          }),
        })
      },
    )

    await openConversation(page, conversationId)
    await openPlan(page)
    await page.getByRole('button', { name: '退回补充调查' }).click()
    const returnReason = RETURN_REASON
    await page.locator('.ev-return-form textarea').fill(returnReason)
    await page.getByRole('button', { name: '确认退回' }).click()

    const receipt = page.locator('.ev-plan-return-receipt')
    await receipt.waitFor({ state: 'visible' })
    assert.equal(returnCalls, 1)
    assert.equal(returnBody.reason, returnReason)
    assert.equal(returnBody.planVersion, PLAN_VERSION)
    assert.equal(returnBody.digest, PLAN_DIGEST)
    assert.match(await receipt.textContent(), /已退回，等待新版本/)
    assert.match(await receipt.textContent(), new RegExp(returnReason))
    assert.equal(
      await page.locator('.ev-plan-actions .ev-btn--primary').count(),
      0,
    )
    await page.waitForFunction(
      () => document.activeElement?.hasAttribute('data-plan-return-receipt'),
    )
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.locator('.conv-doc').waitFor({ state: 'visible' })
    await openPlan(page)
    await page.getByRole('button', { name: '查看退回记录' }).click()
    await page.waitForFunction(
      () => document.activeElement?.hasAttribute('data-plan-return-receipt'),
    )
    await receipt.waitFor({ state: 'visible' })
    assert.match(await receipt.textContent(), new RegExp(RETURN_REASON))
    assert.equal(await page.locator('.ev-plan-actions .ev-btn--primary').count(), 0)
    await page.waitForFunction(() => {
      const receiptNode = document.querySelector('[data-plan-return-receipt]')
      if (!receiptNode) return false
      const rect = receiptNode.getBoundingClientRect()
      return rect.top >= 88 && rect.bottom <= window.innerHeight - 140
    })
    await page.waitForTimeout(220)
    await page.screenshot({
      path: path.join(artifactDir, 'polish-phase7-plan-returned-1440.png'),
    })
    await closePage(page)
  }

  // -------------------------------------------------------------------------
  // 4. Direct-answer empty state drafts a plan and focuses the composer.
  // -------------------------------------------------------------------------
  {
    const page = await newPage()
    await installProjectionRoute(page, conversationId, (payload) => {
      const data = payload.data
      data.plan = null
      data.phase = 'direct-answer'
      data.phaseLabel = '直接回答'
    })
    await openConversation(page, conversationId)
    await openPlan(page)
    await page.getByText('当前是直接对话', { exact: true }).waitFor({ state: 'visible' })
    await page.getByRole('button', { name: '起草计划' }).click()
    const composer = page.locator('#message')
    await composer.waitFor({ state: 'visible' })
    assert.match(
      await composer.inputValue(),
      /请先调查当前项目，制定实施计划，列出改动范围、验证步骤和验收标准。/,
    )
    assert.equal(await composer.evaluate((node) => document.activeElement === node), true)
    assert.equal(
      await page.getByRole('button', { name: '对话 · 时间线' }).getAttribute('aria-pressed'),
      'true',
    )
    const activeSwitch = page.getByRole('button', { name: '对话 · 时间线' })
    const activeSwitchStyle = await activeSwitch.evaluate((node) => {
      const style = getComputedStyle(node)
      return { fontWeight: style.fontWeight, boxShadow: style.boxShadow }
    })
    assert.equal(activeSwitchStyle.fontWeight, '600')
    assert.notEqual(activeSwitchStyle.boxShadow, 'none')
    await closePage(page)
  }

  // -------------------------------------------------------------------------
  // 5. Terminal and paused run states no longer contradict the phase label.
  // -------------------------------------------------------------------------
  {
    const page = await newPage()
    let runMode = 'canceled'
    await installProjectionRoute(page, conversationId, (payload) => {
      decorateRunProjection(payload, projects, runMode)
    })

    await openConversation(page, conversationId)
    await page.getByRole('button', { name: '星图 · 协作关系' }).click()
    const controls = page.locator('#thread .ev-run-controls:visible')
    await controls.waitFor({ state: 'visible' })
    assert.equal(await controls.getAttribute('data-run-state'), 'canceled')
    assert.equal(await controls.locator('.ev-run-status strong').textContent(), '已取消')
    assert.match(await controls.textContent(), /0 项运行中/)
    assert.match(await controls.textContent(), /取消前阶段 · 执行/)
    assert.equal(
      await controls.locator('.ev-run-status strong').filter({ hasText: /^执行$/ }).count(),
      0,
    )
    await controls.evaluate((node) => {
      node.scrollIntoView({ block: 'center', inline: 'nearest' })
    })
    await page.waitForTimeout(180)
    await page.screenshot({
      path: path.join(artifactDir, 'polish-phase7-run-canceled-1440.png'),
    })

    runMode = 'paused'
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.locator('.conv-doc').waitFor({ state: 'visible' })
    await page.getByRole('button', { name: '星图 · 协作关系' }).click()
    await controls.waitFor({ state: 'visible' })
    assert.equal(await controls.getAttribute('data-run-state'), 'paused')
    assert.equal(
      await controls.locator('.ev-run-status strong').textContent(),
      '已暂停新任务',
    )
    assert.match(await controls.textContent(), /1 项继续执行/)
    assert.match(await controls.textContent(), /当前阶段 · 执行/)
    await controls.evaluate((node) => {
      node.scrollIntoView({ block: 'center', inline: 'nearest' })
    })
    await page.waitForTimeout(180)
    await page.screenshot({
      path: path.join(artifactDir, 'polish-phase7-run-paused-1440.png'),
    })
    await closePage(page)
  }

  // -------------------------------------------------------------------------
  // 6. A running plan with 0% progress keeps the track empty and shows a
  // separate activity dot; reduced motion freezes that dot.
  // -------------------------------------------------------------------------
  {
    const page = await newPage()
    await installProjectionRoute(page, conversationId, (payload) => {
      decoratePlanProjection(payload, projects, 'empty-running')
    })
    await openConversation(page, conversationId)
    await openPlan(page)
    const progress = page.locator('.ev-plan-progress .ev-progress')
    assert.equal(await progress.getAttribute('aria-valuenow'), '0')
    assert.match(await progress.getAttribute('class'), /ev-progress--empty/)
    const scale = await progress.locator('i').evaluate((node) => {
      return new DOMMatrix(getComputedStyle(node).transform).a
    })
    assert.equal(scale, 0)
    const dot = progress.locator('.ev-progress__activity-dot')
    await dot.waitFor({ state: 'visible' })
    assert.match(
      await dot.evaluate((node) => getComputedStyle(node).animationName),
      /ev-progress-pulse/,
    )
    await page.evaluate(() => document.documentElement.setAttribute('data-reduce-motion', ''))
    assert.equal(
      await dot.evaluate((node) => getComputedStyle(node).animationName),
      'none',
    )
    await closePage(page)
  }

  assert.deepEqual(errors, [])
  console.log('[studio-polish-phase7] browser verification passed')
}

main()
  .catch((error) => {
    console.error('[studio-polish-phase7] FAILED:', error)
    if (errors.length) console.error('[studio-polish-phase7] page errors:', JSON.stringify(errors))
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
      console.error('[studio-polish-phase7] cleanup warning:', error)
    }
    try {
      await removeRoot(root)
    } catch (error) {
      console.error('[studio-polish-phase7] cleanup warning:', error)
    }
  })
