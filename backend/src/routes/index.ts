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
import { registerStudioRoutes } from '../studio/routes.js'
import { registerSystemOneRoutes } from '../studio/system-one-routes.js'
import { registerStudioCatalogAdminRoutes } from '../studio/catalog-admin.js'
import { registerStudioSpaceRoutes } from '../studio/spaces.js'
import { registerStudioGroupRoutes } from '../studio/group-chat.js'
import { registerStudioToolsRoutes } from '../studio/tools.js'
import { registerStudioTerminalRoutes } from '../studio/terminal-routes.js'
import { registerStudioBrowserRoutes } from '../studio/browser-routes.js'
import { registerStudioSshRoutes } from '../studio/ssh-routes.js'
import { registerStudioWorkspaceRoutes } from '../studio/workspace-routes.js'
import { registerStudioSkillsRoutes } from '../studio/skills.js'
import { registerStudioScopeRoutes } from '../studio/scope.js'
import { registerStudioWorkflowRoutes } from '../studio/workflows.js'
import { registerStudioReviewNotesRoutes } from '../studio/review-notes.js'
import { registerStudioConversationBranchRoutes } from '../studio/conversation-branch.js'
import { registerStudioWorktreeRoutes } from '../studio/worktree-routes.js'
import { registerStudioSearchRoutes } from '../studio/search-routes.js'
import { registerStudioForgeRoutes } from '../studio/forge-routes.js'
import { registerStudioSessionToolRoutes } from '../studio/session-tool-routes.js'
import { registerStudioOrcaImportRoutes } from '../studio/orca-import.js'
import { registerStudioPluginRoutes } from '../studio/plugins.js'
import { registerStudioIdeRunRoutes } from '../studio/ide-run-routes.js'
import { registerStudioLspRoutes } from '../studio/lsp-routes.js'
import { registerStudioEventRoutes } from '../studio/events.js'
import { registerStudioAgentRuntimeRoutes } from '../studio/agent-runtime-routes.js'
import { registerStudioAgentRoutes } from '../studio/agent-routes.js'
import { registerStudioAgentControlRoutes } from '../studio/agent-control-routes.js'
import { registerStudioWorkspaceFleetRoutes } from '../studio/workspace-fleet-routes.js'
import { registerStudioCollabRoutes } from '../studio/collab-routes.js'
import { registerStudioBrowserV2Routes } from '../studio/browser-v2-routes.js'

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
  registerStudioRoutes(app, services, API_PREFIX)
  registerSystemOneRoutes(app, services, API_PREFIX)
  registerStudioCatalogAdminRoutes(app, services, API_PREFIX)
  registerStudioSpaceRoutes(app, services, API_PREFIX)
  registerStudioGroupRoutes(app, services, API_PREFIX)
  registerStudioToolsRoutes(app, services, API_PREFIX)
  registerStudioTerminalRoutes(app, services, API_PREFIX)
  registerStudioBrowserRoutes(app, services, API_PREFIX)
  registerStudioSshRoutes(app, services, API_PREFIX)
  registerStudioWorkspaceRoutes(app, services, API_PREFIX)
  registerStudioSkillsRoutes(app, services, API_PREFIX)
  registerStudioScopeRoutes(app, services, API_PREFIX)
  registerStudioWorkflowRoutes(app, services, API_PREFIX)
  registerStudioReviewNotesRoutes(app, services, API_PREFIX)
  registerStudioConversationBranchRoutes(app, services, API_PREFIX)
  registerStudioWorktreeRoutes(app, services, API_PREFIX)
  registerStudioSearchRoutes(app, services, API_PREFIX)
  registerStudioForgeRoutes(app, services, API_PREFIX)
  registerStudioSessionToolRoutes(app, services, API_PREFIX)
  registerStudioOrcaImportRoutes(app, services, API_PREFIX)
  registerStudioPluginRoutes(app, services, API_PREFIX)
  registerStudioIdeRunRoutes(app, services, API_PREFIX)
  registerStudioLspRoutes(app, services, API_PREFIX)
  registerStudioEventRoutes(app, services, API_PREFIX)
  registerStudioAgentRuntimeRoutes(app, services, API_PREFIX)
  registerStudioAgentRoutes(app, services, API_PREFIX)
  registerStudioAgentControlRoutes(app, services, API_PREFIX)
  registerStudioWorkspaceFleetRoutes(app, services, API_PREFIX)
  registerStudioCollabRoutes(app, services, API_PREFIX)
  registerStudioBrowserV2Routes(app, services, API_PREFIX)
}
