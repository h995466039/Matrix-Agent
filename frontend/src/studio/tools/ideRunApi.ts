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
