import assert from 'node:assert/strict'
import test from 'node:test'
import {
  draftLimitNotice,
  sendMenuState,
} from '../src/studio/conversation/sendActionModel.ts'

const base = {
  readOnly: false,
  route: 'task',
  taskCapable: true,
  taskBlocked: false,
  activeTaskAttemptId: 'ATT-1',
  replyQueueMode: false,
}

test('contextual steer menu appears only for active available task attempts', () => {
  const active = sendMenuState(base)
  assert.equal(active.showSteerMenu, true)
  assert.match(active.hint, /插话/)
  assert.equal(sendMenuState({ ...base, readOnly: true }).showSteerMenu, false)
  assert.equal(sendMenuState({ ...base, route: 'reply' }).showSteerMenu, false)
  assert.equal(sendMenuState({ ...base, taskCapable: false }).showSteerMenu, false)
  assert.equal(sendMenuState({ ...base, taskBlocked: true }).showSteerMenu, false)
  assert.equal(sendMenuState({ ...base, activeTaskAttemptId: null }).showSteerMenu, false)
})

test('queue reply mode and read-only hints stay explicit', () => {
  const queue = sendMenuState({
    ...base,
    route: 'reply',
    activeTaskAttemptId: null,
    replyQueueMode: true,
  })
  assert.equal(queue.queueMode, true)
  assert.match(queue.hint, /加入排队/)
  assert.equal(sendMenuState({ ...base, readOnly: true }).hint, '')
  const normal = sendMenuState({
    ...base,
    activeTaskAttemptId: null,
    replyQueueMode: false,
  })
  assert.equal(normal.showSteerMenu, false)
  assert.match(normal.hint, /^Enter 发送/)
})

test('draft length notices stay quiet until near the backend 40k limit', () => {
  assert.equal(draftLimitNotice(0), '')
  assert.equal(draftLimitNotice(31_999), '')
  assert.equal(draftLimitNotice(32_000), '32000/40000 字符')
  assert.match(draftLimitNotice(40_050), /超出上限 50 字符/)
})
