import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { ok, waitRun } from './lib/harness.mjs'
import {
  button, main, openRepository, openTask, register, reviewEvidence, seedMission,
  setConfig, snapshot, waitSnapshot,
} from './lib/workspace.mjs'

async function ordersSpace(ctx) {
  const apiRepo = await register(ctx, 'API', '订单接口服务')
  const webRepo = await register(ctx, 'WEB', '订单网页端')
  const { space } = ok(await ctx.api('POST', '/spaces', {
    name: '订单空间', projectIds: [apiRepo.id, webRepo.id],
  }), 'create space')
  await ctx.page.goto('/')
  return { space, apiRepo, webRepo }
}

async function startTask(page, space, label, intent, brief) {
  const workspace = main(page)
  await button(workspace, '新建任务').click()
  await button(workspace.getByRole('group', { name: '任务类型' }), label).click()
  await workspace.getByRole('textbox', { name: '任务描述' }).fill(brief)
  const [response] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith(`/spaces/${space.id}/tasks`)),
    button(workspace, '发起任务').click(),
  ])
  assert.equal(response.status(), 201)
  const { data: { mission } } = await response.json()
  assert.equal(mission.intent, intent)
  assert.equal(mission.brief, brief)
  assert.equal(mission.spaceId, space.id)
  await workspace.getByRole('heading', { name: brief, exact: true }).waitFor()
  return mission.id
}

async function quickAnswers(ctx) {
  const { page, api, step } = ctx
  // Contrast the workspace smoke's engine answers with the no-CLI persona path.
  await setConfig(api, { answerMode: 'local' })
  const { space, apiRepo } = await ordersSpace(ctx)
  step('local-answers')
  const id = await startTask(page, space, '问答', 'ask', '每个仓库回复一句 halo')
  const before = await waitSnapshot(api, id, s => s.mission.phase === 'completed', 'two local replies')
  assert.deepEqual(before.turns.map(turn => turn.projectCode).sort(), ['API', 'WEB'])
  assert.ok(before.turns.every(turn => turn.turnKind === 'answer' && !turn.worktree))
  const replies = before.messages.filter(m => m.authorType === 'agent')
  assert.equal(replies.length, 2)
  for (const code of ['API', 'WEB']) {
    await main(page).getByText(`halo — 我是 ${code} 仓库`).waitFor()
  }

  step('private-reply')
  const node = await openRepository(page, apiRepo)
  await button(node, '单独对话').click()
  const chat = page.getByRole('dialog', { name: '和 API 对话' })
  const question = '订单回调由谁负责？'
  await chat.getByRole('textbox', { name: /单独问 API/ }).fill(question)
  await button(chat, '发送').click()
  await chat.getByText(/本轮使用本地快速回复/).waitFor()
  const after = await snapshot(api, id)
  const target = after.threads.find(thread => thread.projectCode === 'API')
  const added = after.messages.filter(m => !before.messages.some(previous => previous.id === m.id))
  assert.ok(added.some(m => m.body === question && m.toThreadId === target.id))
  assert.deepEqual(added.filter(m => m.authorType === 'agent').map(m => m.threadId), [target.id])
  assert.equal(after.turns.filter(turn => turn.projectCode === 'WEB').length, 1)
  await page.keyboard.press('Escape')

  step('cinema')
  const views = page.getByRole('group', { name: '任务视图' })
  await button(views, '轨道').click()
  const cinema = button(views, '沉浸')
  const beforeToggle = await cinema.getAttribute('aria-pressed')
  assert.ok(['true', 'false'].includes(beforeToggle))
  await cinema.click()
  await views.getByRole('button', { name: '沉浸', pressed: beforeToggle === 'false' }).waitFor()
  await button(views, '概览').click()
  await views.getByRole('button', { name: '概览', pressed: true }).waitFor()
}

async function spaceAnalysis(ctx) {
  const { page, api, step } = ctx
  const { space, apiRepo, webRepo } = await ordersSpace(ctx)
  step('read-only-research')
  const research = '调研订单链路，只读检查接口'
  const researchId = await startTask(page, space, '调研', 'research', research)
  const readOnly = await waitSnapshot(api, researchId,
    s => s.mission.phase === 'completed' && s.mission.analysis.state === 'complete', 'research finished')
  assert.deepEqual(readOnly.mission.analysis.reports.map(r => r.projectCode).sort(), ['API', 'WEB'])
  assert.ok(!readOnly.plan && !readOnly.steps.length)
  assert.ok(readOnly.turns.every(turn => turn.turnKind === 'analysis'))

  step('review-plan')
  const brief = '实现订单结算接口并补测试'
  const id = await startTask(page, space, '开发', 'build', brief)
  const aligned = await waitSnapshot(api, id, s => s.plan?.state === 'aligned', 'aligned plan')
  assert.deepEqual(aligned.steps.map(s => s.projectCode).sort(), ['API', 'WEB'])
  assert.ok(aligned.interfaces.some(iface => iface.contractChecksum))
  assert.ok(!aligned.turns.some(t => t.turnKind === 'work'), 'implementation must wait for confirmation')
  await button(page, '计划与详情').click()
  const plan = page.getByRole('dialog')
  await plan.getByRole('heading', { name: /执行步骤/ }).waitFor()
  for (const item of aligned.steps) await plan.getByText(item.title, { exact: true }).waitFor()
  await button(plan, '关闭').click()

  step('pc-phase-navigation')
  const phases = main(page).locator('.mission-phases')
  const phaseButtons = phases.locator('.mission-phase-strip button')
  assert.equal(await phaseButtons.count(), 5)
  await phaseButtons.first().focus()
  await phaseButtons.first().press('End')
  assert.ok(await phaseButtons.last().evaluate(element => element === document.activeElement))
  await phaseButtons.last().press('ArrowLeft')
  assert.ok(await phaseButtons.nth(3).evaluate(element => element === document.activeElement))
  await phaseButtons.nth(3).press('Enter')
  assert.equal(await phaseButtons.nth(3).getAttribute('aria-expanded'), 'true')
  await page.keyboard.press('Escape')
  assert.equal(await phaseButtons.nth(3).getAttribute('aria-expanded'), 'false')
  assert.ok(await phaseButtons.nth(3).evaluate(element => element === document.activeElement))

  step('start-and-verify')
  await button(main(page), '确认计划并开始执行').click()
  const completed = await waitSnapshot(api, id, s => s.delivery?.state === 'pending', 'pending sign-off')
  assert.equal(completed.mission.phase, 'completed')
  assert.ok(completed.steps.every(s => s.state === 'done'))
  assert.ok(completed.verifications.some(v => v.scope === 'interface'))
  assert.ok(completed.verifications.every(v => v.state === 'passed'))
  assert.ok(completed.actionLog.some(a => ['approve_plan', 'start_implementation'].includes(a.kind) && a.status === 'completed'))
  assert.deepEqual(completed.turns.filter(t => t.turnKind === 'work').map(t => t.projectCode).sort(), ['API', 'WEB'])

  step('inspect-work-and-artifacts')
  const work = completed.turns.find(turn => turn.turnKind === 'work' && turn.projectCode === 'WEB')
  await main(page).getByRole('heading', { name: '执行时间线' }).waitFor()
  await main(page).getByRole('heading', { name: '待确认交付', exact: true }).waitFor()
  const drawer = await openRepository(page, webRepo)
  await drawer.getByRole('tab', { name: /产物/ }).click()
  assert.equal(await drawer.getByLabel('选择执行回合').inputValue(), work.id, 'The artifact tab pins the delivered work turn')
  const artifact = work.evidence.artifacts[0]
  await drawer.getByRole('combobox', { name: '选择产物' }).selectOption(artifact.id)
  await drawer.getByText(artifact.checksum, { exact: true }).waitFor()
  const [download] = await Promise.all([page.waitForEvent('download'), button(drawer, '导出文件').click()])
  assert.equal(createHash('sha256').update(readFileSync(await download.path())).digest('hex'), artifact.checksum)
  await button(drawer, '关闭').click()

  step('rework-and-redeliver')
  const review = page.getByRole('region', { name: '待确认交付' })
  await button(review, '退回返工').click()
  const sendBack = button(review, '确认退回并重新执行')
  assert.ok(await sendBack.isDisabled(), 'rework requires a step and reason')
  const returned = completed.steps.find(s => !completed.steps.some(other => other.dependsOn.includes(s.id)))
  await review.getByRole('combobox', { name: '返工步骤' }).selectOption(returned.id)
  await review.getByRole('textbox', { name: '返工原因' }).fill('补上边界条件')
  assert.ok(await sendBack.isEnabled())
  await sendBack.click()
  const second = await waitSnapshot(api, id, s => s.delivery?.state === 'pending' &&
    s.steps.some(item => item.id === returned.id && item.runId !== returned.runId), 'redelivered')
  assert.ok(second.actionLog.some(a => a.kind === 'rework_delivery' && a.reason === '补上边界条件'))
  step('accept-delivery')
  await button(review, '接受交付').click()
  const accepted = await waitSnapshot(api, id, s => s.delivery?.state === 'accepted', 'accepted delivery')
  assert.ok(accepted.actionLog.some(a => a.kind === 'accept_delivery' && a.status === 'completed'))
  assert.ok(!accepted.actions.some(a => a.kind === 'accept_delivery'))
  for (const project of [apiRepo, webRepo]) {
    assert.ok(!existsSync(join(project.path, 'pi-change.txt')), 'acceptance must not merge into the source repository')
  }
  await page.reload()
  await main(page).getByText('已接受交付', { exact: true }).waitFor()

  step('find-accepted-task')
  await button(main(page), '工作台').click()
  const board = main(page)
  await board.getByRole('searchbox', { name: '搜索任务或仓库' }).fill('结算')
  await board.getByRole('group', { name: '筛选任务状态' }).getByRole('button', { name: /^已完成/ }).click()
  await board.getByRole('button', { name: /实现订单结算接口并补测试.*已接受/ }).waitFor()
  assert.equal(await board.getByText(research, { exact: true }).count(), 0)
}

async function decisions(ctx) {
  const { api, page, step } = ctx
  const apiRepo = await register(ctx, 'API', '接口服务')
  const webRepo = await register(ctx, 'WEB', '商店前端')
  const { mission, threads } = await seedMission(api, '接口变更裁决', [apiRepo, webRepo])
  const { config } = ok(await api('GET', '/config'), 'configuration')
  await setConfig(api, { approvalTriggers: { ...config.approvalTriggers, contractChange: true } })
  const { run } = ok(await api('POST', `/missions/${mission.id}/runs`, {
    projectId: apiRepo.id, task: '变更结算契约', prompt: 'MODE:CONTRACT_CHANGE',
  }), 'trigger contract approval')
  await waitRun(api, run.id, 'blocked')
  const { escalation } = ok(await api('POST', `/missions/${mission.id}/escalations`, {
    threadId: threads.WEB, body: '需要等迁移完成后再部署吗？',
  }), 'request decision')

  step('approve-contract')
  await openTask(page, mission)
  await button(page, '查看待处理事项').click()
  const inbox = page.getByRole('dialog')
  await inbox.getByText(escalation.body, { exact: true }).waitFor()
  step('focus-request-and-restore-reply')
  const answer = inbox.getByRole('textbox', { name: /输入答复/ })
  const decision = '先迁移，再部署。'
  await button(inbox.locator('.ins-request').filter({ hasText: escalation.body }), '聚焦此项').click()
  await button(inbox, '全部待办').waitFor()
  await answer.fill(decision)
  const link = page.url()
  assert.equal(new URL(link).hash, `#/missions?mission=${mission.id}&inbox=escalation&request=${escalation.id}`)
  assert.equal(await button(inbox, '批准').count(), 0)
  await page.reload()
  assert.equal(await answer.inputValue(), decision)
  await page.goto(link.replace('inbox=escalation', 'inbox=approval'))
  await inbox.getByText('这条待办已处理或不再可用。').waitFor()
  assert.equal(await answer.count(), 0)
  assert.equal(await button(inbox, '批准').count(), 0)
  await page.goBack()
  assert.equal(await answer.inputValue(), decision)
  await button(inbox, '全部待办').click()
  await button(inbox, '批准').click()
  await waitRun(api, run.id, 'waiting')
  const approvals = ok(await api('GET', '/approvals'), 'approvals').items
  assert.equal(approvals.find(a => a.runId === run.id).state, 'approved')

  step('answer-escalation')
  assert.equal(await answer.inputValue(), decision)
  await button(inbox, '回复').click()
  await inbox.getByText('当前没有待处理事项。').waitFor()
  assert.equal(ok(await api('GET', '/inbox?state=pending'), 'pending inbox').items.length, 0)
  const resolved = ok(await api('GET', '/inbox?state=resolved'), 'resolved inbox').items
  assert.ok(resolved.some(item => item.id === escalation.id))
  assert.ok((await snapshot(api, mission.id)).messages.some(m => m.body === decision))
  await page.goto(link)
  await inbox.getByText('这条待办已处理或不再可用。').waitFor()
  assert.equal(await inbox.getByText(decision, { exact: true }).count(), 0)
  await button(inbox, '关闭').click()
  await inbox.waitFor({ state: 'hidden' })
  const trigger = button(page, '查看待处理事项')
  await trigger.click()
  await button(inbox, '关闭').waitFor()
  await page.keyboard.press('Escape')
  await inbox.waitFor({ state: 'hidden' })
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '查看待处理事项')

  step('inspect-diff-and-accept')
  await reviewEvidence(ctx, apiRepo, run.id, 'contracts/checkout-api.yaml')
}

async function portfolioHistory(ctx) {
  const { api, page, step } = ctx
  await setConfig(api, { answerMode: 'local' })
  const a = await register(ctx, 'STORE', '商品目录')
  const b = await register(ctx, 'DOCS', '知识库')
  const makeTask = async (name, project, brief) => {
    const { space } = ok(await api('POST', '/spaces', { name, projectIds: [project.id] }), 'space')
    const { mission } = ok(await api('POST', `/spaces/${space.id}/tasks`, { name: brief, brief, intent: 'ask' }), 'ask')
    return waitSnapshot(api, mission.id, s => s.mission.phase === 'completed', 'local answer')
  }
  const first = await makeTask('商城', a, '商品目录结构')
  const other = await makeTask('文档站', b, '接口文档格式')
  const path = `/missions/${first.mission.id}`
  const { escalation } = ok(await api('POST', `${path}/escalations`, {
    threadId: first.threads[0].id, body: '需要确认新目录的名字',
  }), 'old escalation')
  for (let i = 1; i <= 201; i++) {
    ok(await api('POST', `${path}/messages`, { type: 'note', body: `history-${String(i).padStart(3, '0')}` }), 'history')
  }
  step('space-and-repo-scopes')
  await page.goto('/')
  const board = main(page)
  const task = title => board.getByRole('region', { name: '任务中心' }).getByText(title, { exact: true })
  await task(first.mission.name).waitFor()
  await task(other.mission.name).waitFor()
  await board.getByLabel('按仓库筛选').selectOption(b.id)
  assert.equal(await task(first.mission.name).count(), 0)
  await board.getByLabel('按空间筛选').selectOption(first.mission.spaceId)
  await task(first.mission.name).waitFor()
  assert.equal(await task(other.mission.name).count(), 0)
  await button(board, '新建任务').click()
  await page.getByRole('dialog', { name: '选择任务空间' }).getByRole('button', { name: /文档站/ }).click()
  await board.getByText(b.name, { exact: true }).waitFor()
  assert.equal(await board.getByText(a.name, { exact: true }).count(), 0)
  step('global-inbox-and-older-pages')
  await button(page, '查看待处理事项').click()
  const inbox = page.getByRole('dialog')
  await inbox.getByText(escalation.body).waitFor()
  await button(inbox, first.mission.name).click()
  await button(board, '全部消息').click()
  const messages = page.getByRole('dialog')
  await messages.getByText('history-201', { exact: true }).waitFor()
  await messages.getByRole('searchbox').fill('history-001')
  await button(messages, '从服务器加载更早消息').click()
  await messages.getByText('history-001', { exact: true }).waitFor()
  await page.keyboard.press('Escape')
  await button(page, '查看待处理事项').click()
  await page.getByRole('dialog').getByText(escalation.body, { exact: true }).waitFor()
}

async function liveCollaboration(ctx) {
  const { page, api, step, reportDir } = ctx
  const { space, apiRepo, webRepo } = await ordersSpace(ctx)
  const board = main(page)
  const id = await startTask(page, space, '开发', 'build', '核对结算失败时的处理方式')
  step('public-update-during-analysis')
  await button(board, '协作现场').click()
  await board.getByText('我在核对失败时的页面提示，请确认订单是否保留。', { exact: true }).waitFor()
  const during = await snapshot(api, id)
  const live = during.messages.find(item => item.context?.origin === 'live')
  assert.equal(live.toProjectCode, 'API')
  assert.ok(during.turns.some(turn => turn.id === live.context.runId && turn.state === 'running'))
  await button(board, '暂缓新执行').click()
  await button(board, '恢复调度').waitFor()
  const workspace = board.getByRole('region', { name: '任务工作区' })
  const intervention = workspace.getByRole('textbox', { name: '介入内容' })
  const note = workspace.getByRole('textbox', { name: '发送消息' })
  const checkEditor = async (value, back) => {
    await button(workspace, back).click()
    assert.equal(await intervention.inputValue(), value)
    assert.equal(await workspace.getByRole('textbox').count(), 1)
    assert.equal(await note.count(), 0)
    assert.equal(await button(workspace, '发送').count(), 0)
  }
  await button(board, '调整方向').click()
  const guidance = '先保留购物车，不自动重试'
  await intervention.fill(guidance)
  await button(workspace, '关闭编辑').click()
  await button(workspace, '继续调整方向').click()
  await checkEditor(guidance, '回到方向')
  await button(board, '确认并同步').click()
  await board.getByText('我会保留购物车，去掉自动重试。', { exact: true }).waitFor()
  step('check-exchange-and-question-routing')
  const aligned = await waitSnapshot(api, id, s => s.plan?.state === 'aligned', 'peer alignment')
  const question = aligned.messages.find(m => m.topic === '订单状态' && m.type === 'question')
  assert.equal(question.state, 'resolved')
  assert.ok(aligned.messages.some(m => m.type === 'answer' && m.parentId === question.id && m.toProjectCode === 'WEB'))
  assert.equal(aligned.pendingQuestions.length, 1)
  assert.equal(aligned.mission.openQuestions, 1)
  assert.ok(aligned.mission.dispatchHold)
  const direction = aligned.directions[0]
  assert.ok(direction.receipts.find(row => row.projectCode === 'WEB').acknowledgedAt)
  assert.ok(!direction.receipts.find(row => row.projectCode === 'API').acknowledgedAt)
  await board.getByText(/1\/2 仓已确认/).waitFor()
  assert.ok(aligned.memory.some(m => m.pinned && m.body === '先保留购物车，不自动重试'))
  assert.equal((await api('POST', `/missions/${id}/implement`, {})).ok, false)
  const turns = aligned.turns.filter(t => t.turnKind === 'align')
  assert.equal(new Set(turns.map(t => t.worktree)).size, 2)
  for (const repo of [webRepo, apiRepo]) {
    assert.ok(!existsSync(join(repo.path, '.relay')))
    const turn = turns.find(t => t.projectId === repo.id)
    const context = JSON.parse(readFileSync(join(turn.worktree, '.relay', 'context.json'), 'utf8'))
    assert.equal(context.project.code, repo.code)
    assert.ok(context.memory.some(entry => entry.body === '先保留购物车，不自动重试'))
    if (repo.code === 'WEB') assert.equal(context.exchange.files[0].projectId, apiRepo.id)
  }
  assert.ok(existsSync(join(space.exchangeDir, id, apiRepo.id, 'checkout.md')))
  await board.getByRole('button', { name: /^仓库对话/ }).click()
  await board.getByText('不会。扣款成功后才会创建订单。', { exact: true }).waitFor()
  await page.screenshot({ path: join(reportDir, 'live-room.png'), animations: 'disabled' })
  await button(board, '资料').click()
  await board.getByRole('button', { name: /checkout\.md/ }).click()
  await board.getByText('扣款失败时不创建订单，购物车保持不变。', { exact: true }).waitFor()
  await page.screenshot({ path: join(reportDir, 'exchange.png'), animations: 'disabled' })
  step('broadcast-does-not-answer')
  const pending = aligned.pendingQuestions[0]
  assert.equal(pending.requiresHuman, false)
  assert.equal(pending.toProjectCode, 'API')
  assert.equal(ok(await api('GET', '/inbox?state=pending'), 'pending escalations').items.length, 0)
  const reply = '保留手动重试入口，由用户主动发起。'
  await board.getByRole('button', { name: /^待答复/ }).click()
  const audience = workspace.getByLabel('选择接收方')
  const targetedText = '请核对扣款失败时的接口返回值。'
  await note.fill(reply)
  await audience.selectOption('API')
  assert.equal(await note.inputValue(), '')
  await note.fill(targetedText)
  await audience.selectOption('ALL')
  assert.equal(await note.inputValue(), reply)
  await button(board, '发送').click()
  const broadcast = await waitSnapshot(api, id, state => state.messages.some(message =>
    message.authorType === 'human' && message.type === 'note' && message.body === reply && !message.parentId && !message.toThreadId
  ), 'unlinked broadcast')
  assert.deepEqual(broadcast.pendingQuestions.map(message => message.id), [pending.id])
  step('targeted-note-does-not-answer')
  await audience.selectOption('API')
  assert.equal(await note.inputValue(), targetedText)
  await button(board, '发送').click()
  const targeted = await waitSnapshot(api, id, state => state.messages.some(message =>
    message.authorType === 'human' && message.type === 'note' && message.body === targetedText &&
    message.toProjectCode === 'API' && !message.parentId
  ), 'targeted note')
  assert.deepEqual(targeted.pendingQuestions.map(message => message.id), [pending.id])
  assert.deepEqual(targeted.turns.map(turn => turn.id).sort(), aligned.turns.map(turn => turn.id).sort())
  step('restore-reply-after-reload')
  await page.setViewportSize({ width: 390, height: 844 })
  await button(board, '我来答复').click()
  await intervention.fill(reply)
  await button(workspace, '关闭编辑').click()
  await note.waitFor()
  assert.equal(await note.inputValue(), '')
  await page.reload()
  await button(board, '协作现场').click()
  await workspace.getByRole('button', { name: /^继续答复/ }).filter({ hasText: pending.id }).click()
  await checkEditor(reply, '回到答复')
  await workspace.getByText(`原问题 · ${pending.id}`, { exact: true }).waitFor()
  await workspace.getByText('答复提问仓库 · WEB', { exact: true }).waitFor()
  await page.screenshot({ path: join(reportDir, 'reply-phone.png'), animations: 'disabled' })
  step('human-answer-does-not-resume')
  await button(board, '发送答复').click()
  const answered = await waitSnapshot(api, id, state => !state.pendingQuestions.length && state.messages.some(message =>
    message.authorType === 'human' && message.parentId === pending.id && message.body === reply &&
    message.type === 'answer' && message.toProjectCode === 'WEB'
  ), 'operator reply')
  assert.equal(answered.mission.dispatchHold?.id, aligned.mission.dispatchHold.id)
  assert.ok(!answered.turns.some(turn => turn.turnKind === 'work'))
  const dispatch = workspace.getByRole('region', { name: '调度控制' })
  await button(dispatch, '恢复调度').waitFor()
  assert.equal(await workspace.getByRole('button', { name: /^继续答复/ }).count(), 0)
  assert.equal(await button(dispatch, '确认计划并开始执行').count(), 0)
  step('resume-does-not-start-work')
  await button(dispatch, '恢复调度').click()
  await button(dispatch, '暂缓新执行').waitFor()
  const resumed = await waitSnapshot(api, id, state => !state.mission.dispatchHold, 'dispatch resumed')
  assert.equal(resumed.mission.phase, 'planned')
  assert.ok(resumed.actions.some(action => action.kind === 'start_implementation' && action.enabled))
  assert.ok(!resumed.turns.some(turn => turn.turnKind === 'work'))
  await page.screenshot({ path: join(reportDir, 'room-phone.png'), animations: 'disabled' })
  assert.ok(await board.locator('.room-scroll').evaluate(el => el.scrollWidth <= el.clientWidth + 1))
  step('explicit-implementation-in-live-room')
  assert.equal(await button(workspace, '协作现场').getAttribute('aria-pressed'), 'true')
  await button(dispatch, '确认计划并开始执行').click()
  const delivered = await waitSnapshot(api, id, state => state.delivery?.state === 'pending', 'work and verification finished')
  const workRepos = delivered.turns.filter(turn => turn.turnKind === 'work').map(turn => turn.projectCode).sort()
  assert.deepEqual(workRepos, ['API', 'WEB'])
}

async function sharedRepoContention(ctx) {
  const { api, page, step, reportDir, result } = ctx
  const repo = await register(ctx, 'API', '交易接口服务')
  const post = async (path, body) => ok(await api('POST', path, body), path)
  const prepare = async (spaceName, name, agentName) => {
    const { agent } = await post('/agents', { name: agentName, role: '开发', systemPrompt: '仅限本次隔离测试。', harness: 'PI',
      accent: spaceName === '订单空间' ? 'sky' : 'amber', icon: spaceName === '订单空间' ? 'code' : 'bot' })
    const { space } = await post('/spaces', { name: spaceName, projectIds: [repo.id] })
    const { mission } = await post(`/spaces/${space.id}/tasks`, { name, brief: `${name} MODE:SLEEP`, intent: 'build' })
    const state = await waitSnapshot(api, mission.id, current => current.plan?.state === 'aligned', `align ${name}`)
    ok(await api('PATCH', `/missions/${mission.id}/threads/${state.threads[0].id}`, { agentId: agent.id }), 'assign agent')
    return { mission, agent }
  }
  const start = async ({ mission, agent }, target) => {
    await post(`/missions/${mission.id}/implement`, {})
    const matches = turn => turn.turnKind === 'work' && turn.state === target && (target !== 'running' || turn.pid)
    const state = await waitSnapshot(api, mission.id, current => current.turns.some(matches), `${mission.name} ${target}`)
    const run = state.turns.find(matches)
    assert.equal(run.agentId, agent.id)
    return run
  }
  step('one-writer-two-spaces')
  const orders = await prepare('订单空间', '统一订单状态码', '订单工程师')
  const refunds = await prepare('售后空间', '修复退款重试', '退款工程师')
  const holder = await start(orders, 'running')
  const waiter = await start(refunds, 'queued')
  const bootstrap = async () => ok(await api('GET', '/bootstrap'), 'bootstrap')
  const lockOwner = data => data.projects.find(project => project.id === repo.id).writerLock
  const before = await bootstrap()
  assert.equal(lockOwner(before), holder.id)
  const usage = before.capacity.find(engine => engine.harness === 'PI')
  assert.equal(usage.running, 1)
  assert.equal(usage.queued, 1)
  assert.ok(usage.running < before.config.harnesses.find(engine => engine.harness === 'PI').maxConcurrency)
  result.invocations = [orders, refunds].map(({ agent }) => ({
    agent: agent.name,
    activeInvocations: before.agents.find(item => item.id === agent.id).activeInvocations,
    state: [holder, waiter].find(run => run.agentId === agent.id).state,
  }))

  step('compare-board-space-and-task')
  await page.setViewportSize({ width: 1360, height: 900 })
  await page.goto('/')
  const board = main(page)
  const row = task => board.locator('.board-line').filter({ has: page.getByText(task.mission.name, { exact: true }) })
  await row(orders).getByText('执行中', { exact: true }).waitFor()
  await row(refunds).getByText('排队中', { exact: true }).waitFor()
  const hud = board.getByRole('group', { name: '回合与待办' })
  const stage = board.getByRole('region', { name: '协作现场' })
  const detail = board.getByRole('region', { name: '回合详情' })
  const list = board.getByRole('region', { name: '在途回合' })
  const inspect = button(detail, '查看持锁回合')
  await inspect.waitFor()
  assert.match(await hud.innerText(), /运行中\s*1\s*排队中\s*1/)
  assert.match(await detail.innerText(), /退款工程师/)
  assert.match(await detail.innerText(), /排队时长\s*\d+:\d+/)
  assert.ok((await detail.innerText()).includes(holder.id))
  assert.equal(await stage.locator('.turn-edge').count(), 1)
  assert.equal(await list.locator('.turn-row').count(), 2)
  assert.equal(await board.locator('.orbit-hero').count(), 0)
  step('pc-turn-locator-preview')
  const locator = stage.locator('.turn-locator')
  const locatorTimeline = locator.locator('input[type="range"]')
  const selectedBeforePreview = list.locator('.turn-row[aria-pressed="true"]')
  const selectedTurn = await selectedBeforePreview.getAttribute('data-turn')
  const selectedDetails = await detail.innerText()
  const previewKey = Number(await locatorTimeline.inputValue()) === 0 ? 'End' : 'Home'
  await locatorTimeline.press(previewKey)
  await page.waitForFunction(() => document.querySelector('.turn-locator')?.getAttribute('data-preview') === 'true')
  assert.equal(await selectedBeforePreview.getAttribute('data-turn'), selectedTurn)
  assert.equal(await detail.innerText(), selectedDetails)
  assert.ok(await stage.locator('.turn-optics:not([hidden])').count())
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => document.querySelector('.turn-locator')?.getAttribute('data-preview') === 'false')
  assert.equal(await selectedBeforePreview.getAttribute('data-turn'), selectedTurn)
  await locatorTimeline.press(previewKey)
  await locatorTimeline.press('Enter')
  await list.locator('.turn-row[aria-pressed="true"]').waitFor({ state: 'attached' })
  assert.notEqual(await list.locator('.turn-row[aria-pressed="true"]').getAttribute('data-turn'), selectedTurn)
  await list.locator(`[data-turn="${selectedTurn}"]`).press('Enter')
  assert.equal(await list.locator('.turn-row[aria-pressed="true"]').getAttribute('data-turn'), selectedTurn)
  await page.screenshot({ path: join(reportDir, 'contention-home.png'), animations: 'disabled' })
  for (const width of [1440, 1024, 768, 390, 320]) {
    await page.setViewportSize({ width, height: 844 })
    await page.waitForFunction(() => document.querySelector('.relay-rail')?.getAttribute('data-hidden') === String(innerWidth <= 900))
    if (width === 390) {
      await page.screenshot({ path: join(reportDir, 'contention-phone.png'), animations: 'disabled' })
      const box = await inspect.boundingBox()
      const dock = await page.locator('.station-dock').boundingBox()
      assert.ok(box && box.y >= 0 && box.y + box.height <= (dock?.y ?? 844), 'first action visible above phone navigation')
    }
    const overflow = await board.locator('.cockpit-scroll, .desk-header, .turn-graph, .turn-table, .turn-inspector, .cockpit-heading')
      .evaluateAll(elements => elements.filter(element => element.scrollWidth > element.clientWidth + 1).map(element => element.className))
    assert.deepEqual(overflow, [], `horizontal overflow at ${width}`)
  }
  await page.setViewportSize({ width: 1360, height: 900 })
  const orbit = board.getByRole('region', { name: '全局引擎轨道' })
  await orbit.getByRole('button', { name: /^PI/ }).click()
  assert.equal(await orbit.locator('.orbit-calls button').count(), 2)
  await button(orbit, '调度回溯').click()
  assert.equal(await orbit.locator('.orbit-calls button:enabled').count(), 0)
  await button(orbit, '返回实时').click()
  await orbit.getByRole('button', { name: /^PI/ }).click()
  await board.locator('.signal-links > button').click()
  await board.locator('.signal-trace').getByText('线程和当前计划的记录，不归因于单次尝试。').waitFor()
  await board.locator('.signal-links > button').click()
  await board.getByLabel('按空间筛选').selectOption(refunds.mission.spaceId)
  assert.match(await hud.innerText(), /运行中\s*0\s*排队中\s*1/)
  assert.equal(await list.locator('.turn-row').count(), 1)
  await stage.getByText(/筛选外持有者/).waitFor()
  await inspect.click()
  const pinned = page.getByRole('dialog', { name: repo.name })
  await pinned.getByText(new RegExp(holder.id)).first().waitFor()
  assert.equal(await pinned.getByLabel('选择执行回合').inputValue(), holder.id)
  await button(pinned, '关闭').click()
  await button(board, '工作台').click()
  assert.equal(await board.getByLabel('按空间筛选').inputValue(), refunds.mission.spaceId)
  await button(board, '列表').click()
  assert.equal(await stage.count(), 0)
  await page.reload()
  await board.getByRole('button', { name: '列表', pressed: true }).waitFor()
  assert.equal(await board.getByLabel('按空间筛选').inputValue(), refunds.mission.spaceId)
  assert.ok((await detail.innerText()).includes(waiter.id))
  await hud.getByRole('button', { name: /^运行中/ }).click()
  await button(board, '清除回合筛选').click()
  await button(board, '关系图').click()
  await inspect.waitFor()
  step('failed-sync-keeps-turns-not-lock-actions')
  const unavailable = route => route.fulfill({ json: { ok: false, error: { code: 'UNAVAILABLE', message: '测试调度快照中断' } } })
  await page.route('**/api/v1/cockpit', unavailable)
  await board.getByRole('alert').filter({ hasText: '调度同步失败' }).waitFor()
  assert.equal(await stage.locator('.turn-edge').count(), 0)
  assert.equal(await list.locator('.turn-row').count(), 2)
  await button(page, '仓库管理').click()
  const staleLocks = page.getByRole('dialog', { name: '本机仓库管理' })
  await button(staleLocks, '释放写锁').click()
  assert.ok(await button(staleLocks, '停止并申请解锁').isDisabled())
  await page.keyboard.press('Escape')
  await staleLocks.waitFor({ state: 'hidden' })
  await page.unroute('**/api/v1/cockpit', unavailable)
  await button(board, '重新同步').click()
  await inspect.waitFor()
  await button(page, '空间全景').click()
  const map = page.getByRole('dialog', { name: '空间全景' })
  await map.getByRole('button').filter({ has: page.getByText('售后空间', { exact: true }) }).click()
  await map.getByRole('heading', { name: '售后空间' }).waitFor()
  result.queuedSpaceInspector = await map.locator('aside').innerText()
  assert.match(result.queuedSpaceInspector, /运行 0 · 排队 1/)
  await page.screenshot({ path: join(reportDir, 'contention-space.png'), animations: 'disabled' })
  await page.keyboard.press('Escape')
  await map.locator('aside').waitFor({ state: 'hidden' })
  await page.keyboard.press('Escape')
  await map.waitFor({ state: 'hidden' })
  await row(refunds).click()
  await board.getByRole('region', { name: '仓库进度' }).getByText('排队中', { exact: true }).waitFor()
  await board.getByRole('heading', { name: '执行计划' }).waitFor()
  await page.screenshot({ path: join(reportDir, 'contention-waiting.png'), animations: 'disabled' })
  await button(board, '工作台').click()
  await row(refunds).getByText('排队中', { exact: true }).waitFor()

  step('same-run-takes-over-without-reload')
  await post(`/runs/${holder.id}/cancel`, { reason: '结束模拟长任务，验证自动补位' })
  await waitSnapshot(api, refunds.mission.id, state => state.turns.some(turn =>
    turn.id === waiter.id && turn.state === 'running' && turn.pid
  ), 'queued run promoted')
  assert.equal(lockOwner(await bootstrap()), waiter.id)
  await row(refunds).getByText('执行中', { exact: true }).waitFor()
  await detail.getByText('持有 API 写锁', { exact: true }).waitFor()
  await page.getByText('原回合已补位', { exact: true }).waitFor()
  assert.equal(await stage.locator('.turn-edge').count(), 0)
  assert.equal(await list.locator(`[data-turn="${waiter.id}"][data-state="running"]`).count(), 1)
  await button(orbit, '调度回溯').click()
  const timeline = orbit.getByRole('slider', { name: '调度时间轴' })
  await timeline.press('Home')
  await orbit.locator('.orbit-calls button').filter({ hasText: waiter.id }).getByText('排队中').waitFor()
  await timeline.press('End')
  await orbit.locator('.orbit-calls button').filter({ hasText: waiter.id }).getByText('执行中').waitFor()
  await button(orbit, '返回实时').click()
  await page.screenshot({ path: join(reportDir, 'contention-after.png'), animations: 'disabled' })

  step('unlock-request-is-not-a-release')
  await button(page, '仓库管理').click()
  const management = page.getByRole('dialog', { name: '本机仓库管理' })
  await button(management, '释放写锁').click()
  const confirm = button(management, '停止并申请解锁')
  await management.getByText(waiter.id, { exact: true }).waitFor()
  await management.locator('dd').filter({ hasText: '退款工程师' }).waitFor()
  const [response] = await Promise.all([
    page.waitForResponse(reply => reply.request().method() === 'POST' && reply.url().endsWith(`/projects/${repo.id}/unlock`)),
    confirm.click(),
  ])
  const { data: { approvalCreated, project } } = await response.json()
  assert.equal(approvalCreated.state, 'pending')
  assert.equal(approvalCreated.runId, waiter.id)
  assert.equal(project.writerLock, waiter.id)
  await waitRun(api, waiter.id, 'blocked')
  await confirm.waitFor({ state: 'hidden' })
  await management.getByText('已申请解锁，仍持锁，等待审批。', { exact: true }).waitFor()
  assert.equal(await page.getByText('写锁已释放', { exact: true }).count(), 0)
  result.pendingUnlock = {
    approval: approvalCreated.state, holder: project.writerLock,
    feedback: await page.getByRole('status', { includeHidden: true }).filter({ hasText: /写锁|审批/ }).allTextContents(),
  }
  await page.screenshot({ path: join(reportDir, 'unlock-pending.png'), animations: 'disabled' })
  await button(management, '查看审批').click()
  await management.waitFor({ state: 'hidden' })
  const inbox = page.getByRole('dialog')
  await inbox.getByText(approvalCreated.title, { exact: true }).waitFor()
  await page.screenshot({ path: join(reportDir, 'unlock-inbox.png'), animations: 'disabled' })
  await button(inbox, '批准').click()
  const verify = page.getByRole('alertdialog')
  await verify.getByText(new RegExp(waiter.id)).waitFor()
  await button(verify, '批准解锁').click()
  await waitRun(api, waiter.id, 'canceled')
  const after = await bootstrap()
  assert.equal(after.approvals.find(item => item.id === approvalCreated.id).state, 'approved')
  assert.equal(lockOwner(after), null)
}

async function directionAndJoint(ctx) {
  const { api, page, step, reportDir } = ctx
  const fixtures = fileURLToPath(new URL('../e2e/fixtures/checkout/', import.meta.url))
  const web = await register(ctx, 'WEB', '结算前端', 'PI', join(fixtures, 'web'))
  const backend = await register(ctx, 'API', '订单接口', 'PI', join(fixtures, ctx.item.incomplete ? 'api-incomplete' : 'api'))
  const { space } = ok(await api('POST', '/spaces', { name: '结算验收', projectIds: [web.id, backend.id] }), 'create')
  await page.goto('/')
  const board = main(page)
  const id = await startTask(page, space, '开发', 'build', '确认结算页需要的订单字段')
  await waitSnapshot(api, id, s => s.plan?.state === 'aligned', 'alignment')
  await button(board, '确认计划并开始执行').click()
  const first = await waitSnapshot(api, id, s => s.delivery?.state === 'pending', 'initial delivery')
  const endpoint = `/missions/${id}/joint-tests`
  step('joint-test-current-commits')
  const initial = ok(await api('GET', endpoint), 'joint status')
  assert.ok(initial.ready, JSON.stringify(initial))
  assert.equal((await api('POST', endpoint, { revision: initial.revision, command: 'unexpected' })).status, 400)
  await button(board, '运行联调').click()
  if (ctx.item.incomplete) {
    await board.getByText('联调失败', { exact: true }).waitFor()
    const failed = ok(await api('GET', endpoint), 'negative report')
    assert.equal(failed.report.state, 'failed')
    assert.ok(failed.report.checks.some(c => c.name.includes('页面所需字段') && !c.passed))
    await page.reload()
    await board.getByText('联调失败', { exact: true }).waitFor()
    assert.equal(await board.getByText('联调通过', { exact: true }).count(), 0)
    return
  }
  await board.getByText('联调通过', { exact: true }).waitFor()
  const tested = ok(await api('GET', endpoint), 'current joint report')
  assert.equal(tested.report.state, 'passed')
  assert.equal(tested.report.checks.length, 3)
  assert.ok(tested.report.checks.every(check => check.passed))
  for (const repo of [web, backend]) {
    assert.ok(!existsSync(join(repo.path, 'isolated-test-output.txt')))
    const thread = first.threads.find(item => item.projectId === repo.id)
    assert.ok(!existsSync(join(thread.worktree, 'isolated-test-output.txt')))
  }
  await page.screenshot({ path: join(reportDir, 'joint-checks.png'), animations: 'disabled' })
  step('preview-direction-before-revalidation')
  await button(board, '协作现场').click()
  await button(board, '调整方向').click()
  const editor = board.getByRole('region', { name: '方向变更' })
  await editor.getByLabel('介入内容').fill('新增金额单位校验，前端仍用原有订单编号。')
  await editor.getByRole('checkbox', { name: 'WEB' }).uncheck()
  await button(editor, '预览影响').click()
  const scope = editor.getByRole('region', { name: '影响范围' })
  await scope.waitFor()
  await button(editor, '确认并重验').waitFor()
  await page.screenshot({ path: join(reportDir, 'direction-impact.png'), animations: 'disabled' })
  await editor.getByLabel('介入内容').fill('检查金额单位，保持订单编号不变。')
  assert.equal(await scope.count(), 0)
  await button(editor, '预览影响').click()
  await button(editor, '确认并重验').click()
  const second = await waitSnapshot(api, id, s => s.delivery?.state === 'pending' && s.directions?.[0]?.mode === 'revalidate', 'revalidated delivery')
  assert.ok(second.steps.some(s => s.projectCode === 'API' && s.runId !== first.steps.find(a => a.id === s.id).runId))
  assert.ok(second.directions[0].receipts.some(r => r.runId))
  const stale = ok(await api('GET', endpoint), 'old joint report')
  assert.equal(stale.stale, true)
  assert.equal((await api('POST', endpoint, { revision: initial.revision })).status, 409)
  await page.reload()
  await board.getByRole('button', { name: '协作现场', pressed: true }).waitFor()
  await button(board, '概览').click()
  await board.getByText('旧报告已失效', { exact: true }).waitFor()
  await button(board, '协作现场').click()
  const receipts = board.getByRole('region', { name: '方向回执' })
  await receipts.getByText('执行记录', { exact: true }).first().waitFor()
  await page.screenshot({ path: join(reportDir, 'direction-receipts.png'), animations: 'disabled' })
  await page.setViewportSize({ width: 390, height: 844 })
  assert.ok(await receipts.evaluate(el => el.scrollWidth <= el.clientWidth + 1))
  await page.screenshot({ path: join(reportDir, 'direction-phone.png'), animations: 'disabled' })
}

export const warroomCases = [
  { id: 'direction-joint', suite: 'warroom', run: directionAndJoint, jointRunner: fileURLToPath(new URL('../harness/checkout-joint.mjs', import.meta.url)) },
  { id: 'joint-missing-field', suite: 'warroom', run: directionAndJoint, incomplete: true, jointRunner: fileURLToPath(new URL('../harness/checkout-joint.mjs', import.meta.url)) },
  { id: 'live-collaboration', suite: 'warroom', run: liveCollaboration },
  { id: 'shared-repo-contention', suite: 'warroom', run: sharedRepoContention },
  { id: 'portfolio-history', suite: 'warroom', run: portfolioHistory },
  { id: 'quick-answers', suite: 'warroom', run: quickAnswers },
  { id: 'space-analysis', suite: 'warroom', run: spaceAnalysis },
  { id: 'approval-decision', suite: 'warroom', run: decisions },
]
