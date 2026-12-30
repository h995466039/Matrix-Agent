import type {
  StudioSessionPermissionMode,
  StudioToolCallCategory,
} from '../../types/studio.js'

/**
 * Session tool contract shared by the backend gateway, catalog/executor and
 * the OpenCode worker. Tool names are MCP server-local names (without the
 * `studio_` prefix); OpenCode exposes them as `studio_<name>`.
 */
export interface SessionToolDefinition {
  name: string
  title: string
  description: string
  category: StudioToolCallCategory
  inputSchema: Record<string, unknown>
  /** Optional human-readable summary for the approval card. */
  summarize?: (args: Record<string, unknown>) => string
}

export interface SessionToolTargetScope {
  kind: string
  id: string
  version?: number
}

export interface SessionToolScope {
  conversationId: string
  projectIds: string[]
  target: SessionToolTargetScope | null
}

export interface SessionExternalToolDescriptor extends SessionToolDefinition {
  serverId: string
  serverName: string
  remoteName: string
}

/**
 * Dynamic external MCP tools mounted for one generation scope. The gateway
 * applies the same approval, audit and result limits as built-in studio_*
 * tools; authorization is derived from operator-approved per-tool allow flags.
 */
export interface SessionExternalToolRuntime {
  listTools(scope: SessionToolScope): SessionExternalToolDescriptor[]
  resolveTool(scope: SessionToolScope, exposedName: string): SessionExternalToolDescriptor | null
  callTool(
    scope: SessionToolScope,
    exposedName: string,
    args: Record<string, unknown>,
    meta: { toolCallId?: string },
  ): Promise<unknown>
}

export interface SessionToolCallContext {
  conversationId: string
  generationId: string
  turnId: string
  projectIds: string[]
  permissionMode: StudioSessionPermissionMode
  callId: string
  toolName: string
  /** Current conversation's bound space, when known. */
  spaceId: string | null
  /** Captured by the approval card, never supplied by the model. */
  approvedLocationId?: string
}

export interface SessionToolExecutor {
  execute(
    toolName: string,
    args: Record<string, unknown>,
    context: SessionToolCallContext,
  ): Promise<unknown>
}

export interface SessionToolSessionInfo {
  token: string
  /** Full loopback bridge URL including the opaque session token. */
  endpoint: string
  permissionMode: StudioSessionPermissionMode
}

export interface StudioToolRuntimePort {
  createSession(input: {
    generationId: string
    conversationId: string
    turnId: string
    projectIds: string[]
    permissionMode: StudioSessionPermissionMode
    target?: SessionToolTargetScope | null
  }): SessionToolSessionInfo
  closeSession(token: string, reason?: string): void
}

export interface SessionToolCatalogEntry {
  definition: SessionToolDefinition
  executor: SessionToolExecutor
}

export type SessionToolDecisionResult = {
  toolCall: {
    id: string
    state: string
    decision: 'approved' | 'denied'
  }
}

export const SESSION_TOOL_BRIDGE_PREFIX = '/api/v1/studio/tool-bridge'
