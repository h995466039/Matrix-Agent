/**
 * Backend-only types. Nothing here is part of the HTTP/MCP wire contract, so it
 * is deliberately not re-exported to the web console.
 */

export interface AdapterCompletion {
  exitCode: number | null
  signal: NodeJS.Signals | null
  outcome: 'success' | 'failure'
  reason: string
  protocolFinal: boolean
  sessionId?: string
}