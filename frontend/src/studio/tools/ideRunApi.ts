/* Human-only Studio IDE test/debug runner API helper.
 * Uses the shared P2 request/write helpers so auth and Idempotency-Key match
 * the rest of the Studio workbench. Never call these from model tools. */

import { newIdempotencyKey, request, write } from '../../features/studio/p2/p2Api'

export type IdeRunKind = 'test' | 'debug'
export type IdeRunStatus = 'queued' | 'running' | 'passed' | 'failed' | 'canceled' | 'timed_out'

export interface IdeTestCandidate {
  id: string
  source: string
  label: string
  command: string
  args: string[]
  scriptName?: string
}

export interface IdeDebugCandidate {
  id: string
  source: string
  label: string
  runtime: 'node-inspector'
  entry: string
  argsPreview: string[]
}

export interface IdeCustomCommand {
  id: string
  name: string
  command: string
  args: string[]
}

export interface IdeCustomCommandInput {
  name: string
  command: string
  args: string[]
}

export interface IdeRootView {
  kind: 'project' | 'worktree'
  worktreeId: string | null
  label: string
}

export interface IdeProjectConfig {
  projectId: string
  root: IdeRootView
  testCandidates: IdeTestCandidate[]
  debugCandidates: IdeDebugCandidate[]
  customCommands: IdeCustomCommand[]
  detection: {
    languages: string[]
    files: string[]
  }
  limits: {
    defaultTimeoutMs: number
    debugDefaultTimeoutMs: number
    maxTimeoutMs: number
    maxOutputBytes: number
  }
  debug: {
    runtime: 'node-inspector'
    limitations: string[]
  }
}

export interface IdeTestSummary {
  passed: number
  failed: number
  skipped: number
  total: number
  source: 'cases' | 'summary'
}

export interface IdeInspectorInfo {
  host: string
  port: number
  url: string
  protocol: 'inspector'
}

export interface IdeRunSnapshot {
  id: string
  projectId: string
  conversationId: string | null
  worktreeId: string | null
  root: IdeRootView
  kind: IdeRunKind
  source: string
  candidateId: string | null
  label: string
  command: string
  args: string[]
  displayCommand: string
  status: IdeRunStatus
  exitCode: number | null
  signal: string | null
  durationMs: number | null
  timeoutMs: number
  createdAt: string
  startedAt: string | null
  endedAt: string | null
  /** Full capped output, or the delta after `after` when that was supplied. */
  output: string
  nextOffset: number
  reset: boolean
  truncated: boolean
  outputTotalChars: number
  summary: IdeTestSummary | null
  inspector: IdeInspectorInfo | null
  errorMessage: string | null
  limitations: string[]
}

export interface StartIdeRunBody {
  kind: IdeRunKind
  candidateId: string
  conversationId?: string
  worktreeId?: string
  timeoutMs?: number
  inspectorPort?: number
}

export interface UpdateIdeConfigBody {
  customCommands: IdeCustomCommandInput[]
}

export interface UpdateIdeConfigResult {
  projectId: string
  customCommands: IdeCustomCommand[]
}

export interface IdeRunList {
  projectId: string
  items: IdeRunSnapshot[]
}

export interface IdeConfigQuery {
  conversationId?: string
  worktreeId?: string
}

export interface IdeRunListQuery {
  limit?: number
  kind?: IdeRunKind
  conversationId?: string
}

const enc = encodeURIComponent

function ideBase(projectId: string): string {
  return `/studio/projects/${enc(projectId)}/ide`
}

function queryString(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === '') continue
    search.set(key, String(value))
  }
  const text = search.toString()
  return text ? `?${text}` : ''
}

export function getIdeConfig(projectId: string, query: IdeConfigQuery = {}): Promise<IdeProjectConfig> {
  return request<IdeProjectConfig>(
    `${ideBase(projectId)}/config${queryString({
      conversationId: query.conversationId,
      worktreeId: query.worktreeId,
    })}`,
  )
}

export function updateIdeConfig(
  projectId: string,
  body: UpdateIdeConfigBody,
): Promise<UpdateIdeConfigResult> {
  return request<UpdateIdeConfigResult>(`${ideBase(projectId)}/config`, {
    method: 'PUT',
    headers: { 'Idempotency-Key': newIdempotencyKey('ide') },
    body: JSON.stringify(body),
  })
}

export function startIdeRun(projectId: string, body: StartIdeRunBody): Promise<IdeRunSnapshot> {
  return write<IdeRunSnapshot>('POST', `${ideBase(projectId)}/runs`, body)
}

export function listIdeRuns(projectId: string, query: IdeRunListQuery = {}): Promise<IdeRunList> {
  return request<IdeRunList>(
    `${ideBase(projectId)}/runs${queryString({
      limit: query.limit,
      kind: query.kind,
      conversationId: query.conversationId,
    })}`,
  )
}

export function getIdeRun(projectId: string, runId: string, after?: number): Promise<IdeRunSnapshot> {
  const suffix = after === undefined ? '' : `?after=${encodeURIComponent(String(after))}`
  return request<IdeRunSnapshot>(`${ideBase(projectId)}/runs/${enc(runId)}${suffix}`)
}

export function cancelIdeRun(projectId: string, runId: string): Promise<IdeRunSnapshot> {
  return write<IdeRunSnapshot>('POST', `${ideBase(projectId)}/runs/${enc(runId)}/cancel`)
}

/* -------------------------------------------------------------------------- */
/* Embedded Node Inspector / CDP debugger                                     */
/* -------------------------------------------------------------------------- */

export interface IdeDebugVariable {
  name: string
  type: string
  value: string
  redacted?: boolean
}

export interface IdeDebugScope {
  type: string
  name: string
  variables: IdeDebugVariable[]
  variablesTruncated?: boolean
}

export interface IdeDebugCallFrame {
  functionName: string
  url: string
  file: string | null
  /** 1-based line number. */
  lineNumber: number
  /** 1-based column number. */
  columnNumber: number
  scopes: IdeDebugScope[]
}

export interface IdeDebugBreakpointLocation {
  scriptId: string
  /** 1-based line number. */
  lineNumber: number
  /** 1-based column number. */
  columnNumber: number
}

export interface IdeDebugBreakpoint {
  breakpointId: string
  url: string
  file: string | null
  /** Requested 1-based line number. */
  lineNumber: number
  columnNumber: number | null
  locations: IdeDebugBreakpointLocation[]
  createdAt: string
}

export interface IdeDebugOutputEntry {
  kind: 'console' | 'evaluation' | 'exception' | 'debugger'
  level: string
  text: string
  at: string
}

export interface IdeDebugSnapshot {
  runId: string
  projectId: string
  runStatus: IdeRunStatus
  runActive: boolean
  kind: 'debug'
  inspector: IdeInspectorInfo | null
  connected: boolean
  connecting: boolean
  paused: boolean
  /** Pause reason reported by `Debugger.paused` while paused, else null. */
  reason: string | null
  pauseReason: string | null
  callFrames: IdeDebugCallFrame[]
  breakpoints: IdeDebugBreakpoint[]
  recentOutput: IdeDebugOutputEntry[]
  error: string | null
  limitations: string[]
}

export type IdeDebugActionInput =
  | { action: 'connect' }
  | { action: 'pause' }
  | { action: 'resume' }
  | { action: 'step_over' }
  | { action: 'step_into' }
  | { action: 'step_out' }
  | { action: 'set_breakpoint'; path?: string; url?: string; lineNumber: number }
  | { action: 'remove_breakpoint'; breakpointId: string }
  | { action: 'evaluate'; expression: string }

export function getIdeDebugSnapshot(projectId: string, runId: string): Promise<IdeDebugSnapshot> {
  return request<IdeDebugSnapshot>(`${ideBase(projectId)}/runs/${enc(runId)}/debug`)
}

export function runIdeDebugAction(
  projectId: string,
  runId: string,
  action: IdeDebugActionInput,
): Promise<IdeDebugSnapshot> {
  return request<IdeDebugSnapshot>(`${ideBase(projectId)}/runs/${enc(runId)}/debug/actions`, {
    method: 'POST',
    headers: { 'Idempotency-Key': newIdempotencyKey('ide-debug') },
    body: JSON.stringify(action),
  })
}
