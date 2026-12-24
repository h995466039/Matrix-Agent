export const ACTIVE_AUTOMATION_RUN_STATES = ['queued', 'running', 'dispatching'] as const

export function isAutomationRunActive(state: string): boolean {
  return (ACTIVE_AUTOMATION_RUN_STATES as readonly string[]).includes(state)
}

export function automationFormalRunBlockReason(input: {
  automationsEnabled: boolean
  itemEnabled: boolean
}): string | null {
  if (!input.automationsEnabled) return '当前后端未开启自动化能力。'
  if (!input.itemEnabled) {
    return '任务已停用，不能正式运行；请先启用任务或改用试运行。'
  }
  return null
}

export function automationActiveRunsNotice(activeRunCount: number): string | null {
  if (activeRunCount <= 0) return null
  return `存在 ${activeRunCount} 条活动运行，完成或停止前无法删除；超时会由后端停止并记录失败。`
}
