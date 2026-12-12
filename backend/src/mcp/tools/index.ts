import type { ToolDefinition } from '../types.js'
import type { RelayToolContext } from './shared.js'
import { systemTools } from './system.js'
import { projectsTools } from './projects.js'
import { agentsTools } from './agents.js'
import { spacesTools } from './spaces.js'
import { missionsTools } from './missions.js'
import { plansTools } from './plans.js'
import { collaborationTools } from './collaboration.js'
import { runsTools } from './runs.js'
import { approvalsTools } from './approvals.js'
import { artifactsTools } from './artifacts.js'
import { apiTools } from './api.js'

export type { RelayToolContext } from './shared.js'

/**
 * Every tool maps to an existing service method or REST route. The control
 * plane does not invent a second set of business rules: whatever the HTTP API
 * enforces (writer locks, approvals, capability ceilings) still applies here.
 */
export function createRelayTools(context: RelayToolContext): ToolDefinition[] {
  return [
    ...systemTools(context),
    ...projectsTools(context),
    ...agentsTools(context),
    ...spacesTools(context),
    ...missionsTools(context),
    ...plansTools(context),
    ...collaborationTools(context),
    ...runsTools(context),
    ...approvalsTools(context),
    ...artifactsTools(context),
    ...apiTools(context),
  ]
}
