import type { FastifyInstance } from 'fastify'
import type { RelayServices } from '../../routes/types.js'
import type { SessionToolDefinition, SessionToolExecutor } from './contract.js'
import { createStudioToolExecutor } from './executor.js'
import { studioTools } from './handlers-studio.js'
import { gitExecTools } from './handlers-git-exec.js'
import { orchestrationTools } from './handlers-orchestration.js'

/**
 * Build the model-callable Studio workbench tool catalog.
 *
 * Every tool is executed by calling the existing REST routes through
 * `app.inject` so all existing validation, locking, scope, event and audit
 * behavior is reused. Tool names are MCP-internal (no `studio_` prefix);
 * OpenCode exposes them as `studio_<name>`.
 */
export function createStudioSessionToolCatalog({
  app,
  services,
}: {
  app: FastifyInstance
  services: RelayServices
}): { definitions: SessionToolDefinition[]; executor: SessionToolExecutor } {
  return createStudioToolExecutor(app, services, [
    ...studioTools,
    ...gitExecTools,
    ...orchestrationTools,
  ])
}
