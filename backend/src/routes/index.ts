import type { FastifyInstance } from 'fastify'
import type { RelayServices } from './types.js'
import { API_PREFIX } from './helpers.js'
import { registerSystemRoutes } from './system.js'
import { registerMissionsRoutes } from './missions.js'
import { registerSpacesRoutes } from './spaces.js'
import { registerPlansRoutes } from './plans.js'
import { registerRunsRoutes } from './runs.js'
import { registerCollaborationRoutes } from './collaboration.js'
import { registerArtifactsRoutes } from './artifacts.js'
import { registerApprovalsRoutes } from './approvals.js'
import { registerAgentsRoutes } from './agents.js'
import { registerProjectsRoutes } from './projects.js'
import { registerConfigRoutes } from './config.js'
import { registerAssignmentRoutes } from './assignments.js'
import { registerConversationRoutes } from './conversations.js'
import { registerAttachmentRoutes } from './attachments.js'

export type { RelayServices } from './types.js'
export { routeSchemas } from './schemas.js'
export { configView, effectiveHarness } from './types.js'

export async function registerRoutes(
  app: FastifyInstance,
  services: RelayServices,
): Promise<void> {
  registerSystemRoutes(app, services, API_PREFIX)
  registerMissionsRoutes(app, services, API_PREFIX)
  registerSpacesRoutes(app, services, API_PREFIX)
  registerAssignmentRoutes(app, services, API_PREFIX)
  registerPlansRoutes(app, services, API_PREFIX)
  registerRunsRoutes(app, services, API_PREFIX)
  registerCollaborationRoutes(app, services, API_PREFIX)
  registerArtifactsRoutes(app, services, API_PREFIX)
  registerApprovalsRoutes(app, services, API_PREFIX)
  registerAgentsRoutes(app, services, API_PREFIX)
  registerProjectsRoutes(app, services, API_PREFIX)
  registerConfigRoutes(app, services, API_PREFIX)
  registerConversationRoutes(app, services, API_PREFIX)
  registerAttachmentRoutes(app, services, API_PREFIX)
}
