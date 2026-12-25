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
