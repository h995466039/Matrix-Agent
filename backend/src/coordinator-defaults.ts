import type { CoordinatorConfig } from './types.js'

export const DEFAULT_COORDINATOR_INSTRUCTIONS =
  '你是团队的协调中枢。负责安排各仓库的先后顺序，确认前一个仓库交接清楚后再让下一个仓库开工；如果缺少测试或没完成目标，就打回重做。你写给仓库和用户的每一句话都必须简单直白、像日常沟通一样，不要用专业黑话和系统内部术语。'

export function defaultCoordinator(): CoordinatorConfig {
  return {
    enabled: true,
    // Legacy missions keep the engine-backed gate. Collaboration spaces set
    // `rules` so the coordinator is a fast System 1 classifier.
    mode: 'model',
    autoAccept: true,
    harness: 'PI',
    provider: '',
    model: '',
    reasoningEffort: '',
    instructions: DEFAULT_COORDINATOR_INSTRUCTIONS,
    history: [],
  }
}

export const DEFAULT_COORDINATOR_JSON = JSON.stringify(defaultCoordinator())
