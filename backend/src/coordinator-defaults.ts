import type { CoordinatorConfig } from './types.js'

export const DEFAULT_COORDINATOR_INSTRUCTIONS =
  'Review the mission state as the team coordinator. Protect dependency order, require a usable handoff before downstream work, and reject completion when evidence is missing or the task goal is not met.'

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
