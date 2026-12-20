import type { GateResult } from './cockpit-types.js'
import type { Harness, TurnKind, TurnState } from './types/domain.js'

interface DispatchFacts {
  id: string
  projectId: string
  harness: Harness
  turnState?: TurnState | null
  turnKind?: TurnKind | null
  canceled: boolean
  holdId?: string
  takeover?: boolean
  assignmentBlocked?: boolean
  enabled: boolean
  running: number
  maxConcurrency: number
  oneWriterPerRepo: boolean
  holderRunId?: string | null
  holderBlocked?: boolean
  holderAttempt?: number
}

export function dispatchBlocker(facts: DispatchFacts, checkedAt: string) {
  const blocked = (kind: GateResult['kind'], message: string, reason: string, refs: Partial<GateResult> = {}) => ({
    ok: false as const, message, reason, gate: { kind, checkedAt, hard: true, ...refs },
  })
  if (facts.turnState === 'pending_dependency') {
    return blocked('upstream', '等待上游依赖完成。', 'Waiting for upstream dependencies.')
  }
  if (facts.turnState === 'escalated') {
    return blocked('escalation', '已升级，等待人工裁决。', 'Turn is escalated and needs a human decision.')
  }
  if (facts.canceled) {
    return blocked('mission_canceled', '任务已取消，等待停止。', 'Mission canceled; waiting to stop.')
  }
  if (!facts.turnKind || facts.turnKind === 'work' || facts.turnKind === 'verify') {
    const holdId = facts.holdId
    if (holdId) return blocked('dispatch_hold', '操作者已暂缓执行与验证，等待恢复。', 'Mission dispatch is on hold.', { holdId })
  }
  if (facts.takeover) {
    return blocked('takeover', '项目已由操作者接管，等待交还协调员。', 'Project is under operator takeover; waiting for handback.')
  }
  if (facts.assignmentBlocked) return blocked('assignment', '分工已变更，等待重新确认并开工。', 'Review and authorize the changed assignment.')
  if (!facts.enabled) {
    return blocked('engine_disabled', `${facts.harness} 已停用，等待启用。`, `${facts.harness} is disabled.`, { resourceId: facts.harness })
  }
  const running = facts.running
  if (running >= facts.maxConcurrency) {
    const usage = `${running}/${facts.maxConcurrency}`
    return blocked('capacity', `${facts.harness} 已达并发上限（${usage}），等待空位。`,
      `${facts.harness} concurrency limit reached (${usage} running).`, { resourceId: facts.harness })
  }
  if (facts.turnKind !== 'answer') {
    const holderRunId = facts.holderRunId
    if (holderRunId && holderRunId !== facts.id && (facts.oneWriterPerRepo || facts.holderBlocked)) {
      return blocked('writer_lock', '等待仓库写锁释放。', 'Repository writer lock is held.', {
        resourceId: facts.projectId, holderRunId, holderAttempt: facts.holderAttempt,
      })
    }
  }
  return undefined
}
