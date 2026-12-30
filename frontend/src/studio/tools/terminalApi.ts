/* Human-only Studio terminal API helper.
 * Uses the shared P2 request/write helpers so auth and Idempotency-Key match
 * the rest of the Studio workbench. Never call these from model tools. */

import { request, write } from '../../features/studio/p2/p2Api'

export type TerminalState = 'starting' | 'running' | 'exiting' | 'exited' | 'closed'
export type TerminalActionName = 'input' | 'resize' | 'interrupt' | 'close'
export type TerminalBackend = 'pty' | 'pipe'

export interface TerminalCapabilities {
  pty: boolean
  backend: TerminalBackend
  fallbackReason: string | null
  streaming: boolean
  stdin: boolean
  resize: {
    supported: boolean
    mode: 'pty-resize' | 'unsupported' | string
    signals: string[]
    signal: string
    note: string
  }
  interrupt: {
    supported: boolean
    mode: 'ctrl-c' | 'process-tree-signal' | string
    signals: string[]
    note: string
  }
}

export interface TerminalScopePayload {
  conversationId: string
  spaceId?: string
  /** Omitted when the terminal runs in the local home directory without a project binding. */
  projectId?: string
  worktreeId?: string
}

export interface TerminalCreateBody {
  useProjectRoot?: boolean
  expectedLocationId?: string
  scope: TerminalScopePayload
  shell?: string
  cols?: number
  rows?: number
  cwd?: string
}

export interface TerminalActionBody {
  seq: number
  action: TerminalActionName
  data?: string
  cols?: number
  rows?: number
}

export interface TerminalOutputChunk {
  seq: number
  data: string
}

export interface TerminalSnapshot {
  terminalId: string
  conversationId: string
  projectId: string | null
  worktreeId: string | null
  scope: TerminalScopePayload
  shell: string
  backend: TerminalBackend
  pty: boolean
  state: TerminalState
  seq: number
  cursor: number
  nextCursor: number
  after: number
  output: string
  chunks: TerminalOutputChunk[]
  truncated: boolean
  reset: boolean
  droppedBefore: number
  earliestSeq: number | null
  bufferBytes: number
  cumulativeOutputBytes: number
  cols: number
  rows: number
  cwd: string
  cwdRelative: string
  pid: number | null
  createdAt: string
  startedAt: string
  updatedAt: string
  lastActivityAt: string
  exitedAt: string | null
  closedAt: string | null
  exitCode: number | null
  signal: string | null
  exitReason: string | null
  errorMessage: string | null
  stale: boolean
  capabilities: TerminalCapabilities
}

export interface TerminalActionResult {
  terminalId: string
  conversationId: string
  action: TerminalActionName
  applied: boolean
  state: TerminalState
  seq: number
  cursor: number
  nextCursor: number
  cols: number
  rows: number
  pty: boolean
  capabilities: TerminalCapabilities
  exitCode: number | null
  signal: string | null
  exitReason: string | null
  closedAt: string | null
  resize?: {
    applied: boolean
    supported: boolean
    signals: string[]
    note: string
  }
  interrupt?: {
    applied: boolean
    mode: string
    signal: string | null
    signals: string[]
    note: string
  }
}

const enc = encodeURIComponent

function terminalBase(conversationId: string): string {
  return `/studio/conversations/${enc(conversationId)}/terminals`
}

export function createStudioTerminal(
  conversationId: string,
  body: TerminalCreateBody,
): Promise<TerminalSnapshot> {
  return write<TerminalSnapshot>('POST', terminalBase(conversationId), body)
}

export function getStudioTerminal(
  conversationId: string,
  terminalId: string,
  after: number,
): Promise<TerminalSnapshot> {
  return request<TerminalSnapshot>(
    `${terminalBase(conversationId)}/${enc(terminalId)}?after=${encodeURIComponent(String(after))}`,
  )
}

export function sendStudioTerminalAction(
  conversationId: string,
  terminalId: string,
  body: TerminalActionBody,
): Promise<TerminalActionResult> {
  return write<TerminalActionResult>(
    'POST',
    `${terminalBase(conversationId)}/${enc(terminalId)}/actions`,
    body,
  )
}

export function closeStudioTerminal(
  conversationId: string,
  terminalId: string,
): Promise<TerminalActionResult> {
  return write<TerminalActionResult>(
    'DELETE',
    `${terminalBase(conversationId)}/${enc(terminalId)}`,
  )
}
