/** Pure contextual send/steer affordance model for the composer. */

export interface SendMenuInput {
  readOnly: boolean
  route: 'reply' | 'task'
  taskCapable: boolean
  taskBlocked: boolean
  activeTaskAttemptId: string | null
}

export interface SendMenuState {
  showSteerMenu: boolean
  hint: string
  queueMode: boolean
}

export function sendMenuState(input: SendMenuInput & { replyQueueMode: boolean }): SendMenuState {
  const canSteerTask =
    !input.readOnly &&
    input.route === 'task' &&
    input.taskCapable &&
    !input.taskBlocked &&
    Boolean(input.activeTaskAttemptId)
  if (input.readOnly) {
    return { showSteerMenu: false, hint: '', queueMode: false }
  }
  if (canSteerTask) {
    return {
      showSteerMenu: true,
      hint: 'Enter 发送 · Ctrl/⌘ Enter 插话到当前任务 · Shift Enter 换行',
      queueMode: false,
    }
  }
  if (input.replyQueueMode) {
    return {
      showSteerMenu: false,
      hint: 'Enter 加入排队跟进 · Shift Enter 换行',
      queueMode: true,
    }
  }
  return {
    showSteerMenu: false,
    hint: 'Enter 发送 · Ctrl/⌘ Enter 插话 · Shift Enter 换行',
    queueMode: false,
  }
}

export function draftLimitNotice(length: number, limit = 40_000): string {
  if (length > limit) return `正文超出上限 ${length - limit} 字符（${length}/${limit}），请精简后再发送。`
  if (length >= Math.floor(limit * 0.8)) return `${length}/${limit} 字符`
  return ''
}
