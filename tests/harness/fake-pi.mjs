#!/usr/bin/env node
// Share the coordinator, analysis, self-check and verification protocol with backend tests.
import './watch-parent.mjs'
import { existsSync, readFileSync, appendFileSync, writeFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'

// A peer exchange that requires the same on-disk protocol as an actual local CLI.
const file = '.relay/context.json'
const ctx = !process.argv.includes('--version') && existsSync(file)
  ? JSON.parse(readFileSync(file, 'utf8'))
  : null
if (ctx?.mission?.name === '核对结算失败时的处理方式' && ['analysis', 'align'].includes(ctx.turn.kind)) {
  const web = ctx.project.code === 'WEB'
  const other = web ? 'API' : 'WEB'
  const messages = []
  const outbox = { schemaVersion: 1, status: 'completed', messages }
  const post = (topic, body) => appendFileSync(ctx.live.send, JSON.stringify({ to: other, topic, body }) + '\n')
  if (ctx.turn.kind === 'analysis') {
    if (web) {
      post('失败提示', '我在核对失败时的页面提示，请确认订单是否保留。')
      const until = Date.now() + 30000
      while (!readFileSync(ctx.live.receive, 'utf8').includes('先保留购物车，不自动重试')) {
        if (Date.now() > until) throw new Error('No live operator direction received')
        await delay(100)
      }
      post('已收到调整', '我会保留购物车，去掉自动重试。')
      messages.push({ to: 'API', type: 'question', topic: '订单状态', body: '扣款失败后会生成订单吗？' },
        { to: 'API', type: 'question', topic: '下一步', body: '是否提供手动重试入口？' })
    } else {
      writeFileSync(`${ctx.exchange.publishDir}/checkout.md`, '扣款失败时不创建订单，购物车保持不变。')
    }
    outbox.analysis = { involved: true, confidence: 'high', summary: web ? '更新付款失败提示。' : '确认扣款失败时的订单状态。',
      scope: ['结算'], steps: [{ title: web ? '更新页面提示' : '确认失败响应', acceptance: ['Tests pass'] }] }
  } else {
    if (web) {
      const document = ctx.exchange.files.find(item => item.name === 'checkout.md' && item.projectCode === 'API')
      if (!document || !readFileSync(document.path, 'utf8').includes('不创建订单')) throw new Error('Missing peer file')
      messages.push({ to: 'API', type: 'note', topic: '确认资料', body: '收到了结算说明，我会保留购物车。' })
    } else {
      const question = ctx.messages.find(item => item.type === 'question' && item.topic === '订单状态' && item.from === 'WEB')
      if (!question) throw new Error('Missing WEB question in alignment')
      messages.push({ to: 'WEB', type: 'answer', topic: '订单状态', parentId: question.id, body: '不会。扣款成功后才会创建订单。' })
    }
    outbox.planAck = { state: 'accepted', note: '可以按此方案执行。' }
    if (web && ctx.directions?.length) {
      outbox.directionAck = ctx.directions.map(({ id }) => ({ id, note: '已核对页面方案：失败后保留购物车。' }))
    }
  }
  writeFileSync('.relay/outbox.json', JSON.stringify(outbox))
  for (const event of [{ type: 'agent_start' }, { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '已同步结算方案。' }] } }, { type: 'agent_settled', aborted: false }]) console.log(JSON.stringify(event))
} else if (ctx?.mission?.brief?.includes('CASE_REUSE')) {
  if (ctx?.project?.code === 'WEB' && ctx?.turn?.kind === 'work') {
    const outbox = {
      schemaVersion: 1,
      status: 'completed',
      messages: [{
        to: 'API', type: 'question', topic: 'checkout-api', body: 'checkout-api',
        reason: 'The checkout response shape must follow the active contract.',
        expectedResult: 'The existing contract already answers the field shape.',
      }],
    }
    writeFileSync('.relay/outbox.json', JSON.stringify(outbox))
    for (const event of [{ type: 'agent_start' },
      { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '已按现有契约核对接口。' }] } },
      { type: 'agent_settled', aborted: false }]) console.log(JSON.stringify(event))
  } else {
    await import('../../backend/test/fixtures/fake-pi.mjs')
  }
} else if (ctx?.mission?.brief?.includes('CASE_ESCALATE') || ctx?.mission?.brief?.includes('CASE_DIRECT')) {
  await import('../../backend/test/fixtures/case-pi.mjs')
} else {
  await import('../../backend/test/fixtures/fake-pi.mjs')
}
