/**
 * Shared cross-module contracts for the v31 multi-agent collaboration stack.
 * Concrete service classes implement these ports so modules can be developed
 * and tested independently without coupling to internal storage details.
 */

export type AgentSessionState =
  | 'starting'
  | 'running'
  | 'idle'
  | 'exited'
  | 'failed'
  | 'stopping'
  | 'stopped'
  | 'unknown'

export type AgentSessionMode = 'chat' | 'terminal'

export type CollabRole = 'coordinator' | 'worker' | 'observer'

export interface SessionStateChangeEvent {
  sessionId: string
  state: AgentSessionState | string
  previousState?: AgentSessionState | string | null
  exitCode?: number | null
  runId?: string | null
  at: string
}

/** Port used by CollabService to drive agent sessions. */
export interface AgentSessionPort {
  createSession(input: any): Promise<any>
  sendMessage(sessionId: string, input: any): Promise<any>
  action(sessionId: string, input: any): Promise<any>
  getSession(sessionId: string): Promise<any>
  getSessionRow(sessionId: string): any | null
  listSessions(query?: any): any
  onStateChange(listener: (event: SessionStateChangeEvent) => void): () => void
}

/** Port used by AgentSessionRuntime to resolve/create controlled worktrees. */
export interface AgentWorktreePort {
  prepareSessionWorktree(input: {
    spaceId?: string | null
    projectId?: string | null
    sessionId: string
    worktreePath?: string | null
    worktreeMode?: string
    branch?: string
    baseRef?: string
    dedicatedWorktree?: boolean
    title?: string
  }): Promise<{
    worktreePath: string | null
    worktreeId: string | null
    branch: string | null
    projectId: string | null
    created: boolean
  }>
}

export interface CollabActor {
  kind: 'operator' | 'session'
  sessionId?: string
  role?: CollabRole
  scopes?: string[]
}
