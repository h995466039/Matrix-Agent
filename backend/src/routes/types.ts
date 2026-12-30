import type { PlatformConfigRuntime } from '../types.js'
import type { RelayDatabase } from '../db.js'
import type { RuntimeEnvironment } from '../env.js'
import type { ConfigService } from '../config-service.js'
import type { EventBus } from '../events.js'
import type { ProbeService } from '../probe-service.js'
import type { ArtifactService } from '../artifact-service.js'
import type { RunManager } from '../run-manager.js'
import type { CollaborationService } from '../collaboration-service.js'
import type { CoordinatorService } from '../coordinator.js'
import type { AgentService } from '../agent-service.js'
import type { SpaceService } from '../space-service.js'
import type {
  ApprovalService,
  IdempotencyStore,
  MissionService,
  ProjectService,
} from '../services.js'
import { nativeDefaults } from '../engine-config.js'
import type { WorkConversationService } from '../work-conversation/service.js'
import type { StudioService } from '../studio/service.js'
import type { StudioEventStore } from '../studio/events.js'
import type { AgentRuntimeService } from '../studio/agent-runtime.js'
import type { AgentSessionRuntime } from '../studio/agent-session.js'
import type { WorkspaceFleetService } from '../studio/workspace-fleet.js'
import type { CollabService } from '../studio/collab.js'
import type { StudioBrowserService } from '../studio/browser-service.js'
import type { SystemOneService } from '../system-one/service.js'

export interface RelayServices {
  db: RelayDatabase
  env: RuntimeEnvironment
  config: ConfigService
  events: EventBus
  probes: ProbeService
  artifacts: ArtifactService
  runs: RunManager
  projects: ProjectService
  missions: MissionService
  spaces: SpaceService
  approvals: ApprovalService
  agents: AgentService
  idempotency: IdempotencyStore
  collaboration: CollaborationService
  coordinator: CoordinatorService
  conversations: WorkConversationService
  studio: StudioService
  systemOne: SystemOneService
  studioEvents: StudioEventStore
  studioAgentRuntime: AgentRuntimeService
  studioAgentSessions: AgentSessionRuntime
  studioWorkspaces: WorkspaceFleetService
  studioCollab: CollabService
  studioBrowser: StudioBrowserService
  startedAtMs: number
}

/**
 * HTTP-facing config view: persisted overrides win, otherwise the engine's
 * native selection is shown. Persisted config itself stays override-only so a
 * queue/probe update can never pin native values as explicit overrides.
 */
export function effectiveHarness(
  harness: PlatformConfigRuntime['harnesses'][number],
): PlatformConfigRuntime['harnesses'][number] {
  const native = nativeDefaults(harness.harness)
  return {
    ...harness,
    provider: harness.provider || native.provider,
    defaultModel: harness.defaultModel || native.model,
    reasoningEffort: harness.reasoningEffort || native.reasoning,
  }
}

export function configView(config: PlatformConfigRuntime): PlatformConfigRuntime {
  return {
    ...config,
    harnesses: config.harnesses.map(effectiveHarness),
  }
}
